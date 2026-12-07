import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  and,
  asc,
  eq,
  isNotNull,
  isNull,
  isRetryableContention,
  memoryReviewOwnerRetirements,
  memoryReviewTurns,
  MEMORY_REVIEW_OWNER_RETIRED,
  sql,
  users,
  type DirectDatabase,
} from "@nautilo/db";
import { readMemoryReviewSourceRevisionSnapshot } from "@nautilo/runtime";
import {
  memoryOwnerRetirementCommitmentSchema,
  memoryOwnerRetirementPreviewTokenSchema,
} from "@nautilo/types";
import { requirePushTokenEncryptionKey } from "../push/push-token-crypto";

type Tx = Parameters<Parameters<DirectDatabase["transaction"]>[0]>[0];
type Turn = typeof memoryReviewTurns.$inferSelect;
const policyVersion = 1;
// Match the ten-minute review window for other server confirmation previews.
const previewLifetimeMs = 10 * 60 * 1000;
const previewKeyDomain = "nautilo/memory-owner-retirement/preview-key/v1";
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export class StaleOwnerRetirementPreview extends Error {}

function signPreview(
  instanceKey: Uint8Array,
  actor: string,
  expiresAt: string,
  nonce: string,
  evidence: string,
) {
  const key = createHmac("sha256", instanceKey).update(previewKeyDomain).digest();
  return createHmac("sha256", key)
    .update(JSON.stringify([policyVersion, actor, expiresAt, nonce, evidence]))
    .digest();
}

function assertPreviewFresh(expiresAt: string, now: number) {
  const expiry = Number(expiresAt);
  if (!Number.isSafeInteger(expiry) || !Number.isSafeInteger(now)
    || now >= expiry || now < expiry - previewLifetimeMs) {
    throw new StaleOwnerRetirementPreview();
  }
}

function parsePreview(token: string) {
  if (!memoryOwnerRetirementPreviewTokenSchema.safeParse(token).success) return null;
  const [, expiresAt, nonce, signature] = token.split(".") as [string, string, string, string];
  return { expiresAt, nonce, signature: Buffer.from(signature, "hex") };
}

/** Only unbound, isolated, ordinary reviews with intact, historically attributable sources qualify. */
async function sourceProof(tx: Tx, turn: Turn, restoring: boolean) {
  if (
    !turn.attemptId ||
    turn.accessScope !== "namespace" ||
    turn.leaseUntil ||
    turn.retryAt ||
    turn.acceptedModelBinding ||
    turn.receiptId ||
    !turn.sourceIds.length
  )
    return null;
  const sources = await readMemoryReviewSourceRevisionSnapshot(tx, {
    head: turn,
    turns: [turn],
  });
  if (
    !sources ||
    sources.predecessorTurnId !== null ||
    sources.sourceIds.length !== turn.sourceIds.length
  )
    return null;
  const rows = await tx.execute<{
    id: number;
    disabled: string | null;
    owner_updated_at: string;
    owner_xmin: string;
    human_join: string;
    agent_join: string;
  }>(sql`
    SELECT m.id, u.disabled_at::text AS disabled, u.updated_at::text AS owner_updated_at,
      u.xmin::text AS owner_xmin, human_member.joined_at::text AS human_join,
      agent_member.joined_at::text AS agent_join
    FROM session_messages m JOIN sessions s ON s.id=m.session_id
    JOIN rooms r ON r.id=s.room_id JOIN users u ON u.id=s.owner_id
    JOIN actors h ON h.id::text=${turn.actorId} AND h.owner_id=u.id AND h.kind='user'
    JOIN room_members human_member ON human_member.actor_id=h.id AND human_member.room_id=r.id
    JOIN actors a ON a.agent_id=s.agent_id AND a.kind='agent'
    JOIN room_members agent_member ON agent_member.actor_id=a.id AND agent_member.room_id=r.id
    WHERE m.id=ANY(${sql.param(sources.sourceIds)}::integer[]) AND s.id=${turn.sessionId}::uuid
      AND s.thread_id=${turn.threadId} AND s.owner_id=${turn.ownerId}::uuid AND s.agent_id=${turn.agentId}::uuid
      AND r.id=${turn.roomId}::uuid AND r.archived_at IS NULL
      AND (u.disabled_at IS NULL)=${restoring} AND NOT m.external_authorship AND m.crypto_object_id IS NULL
      AND m.transcript_origin='main' AND m.scope_id IS NULL AND m.subthread_room_id IS NULL
      AND m.edit_revision=0 AND m.edited_at IS NULL AND m.created_at>=human_member.joined_at AND m.created_at>=agent_member.joined_at
      AND NOT EXISTS (SELECT 1 FROM message_deletion_receipts d WHERE d.message_id=m.id AND d.room_id=r.id AND d.outcome='deleted')
      AND NOT EXISTS (SELECT 1 FROM memory_review_turns sibling WHERE sibling.attempt_id=${turn.attemptId}::uuid AND sibling.id<>${turn.id}::uuid)
      AND NOT EXISTS (SELECT 1 FROM memory_review_model_recoveries x WHERE x.work_id=${turn.generationId}::uuid OR x.blocked_attempt_id=${turn.attemptId}::uuid
        OR x.recovery_attempt_id=${turn.attemptId}::uuid OR ${turn.id}::uuid=ANY(x.turn_ids))
      AND NOT EXISTS (SELECT 1 FROM memory_review_receipts receipt WHERE
        (receipt.work_id=${turn.generationId}::uuid OR receipt.id=${turn.attemptId}::uuid)
        AND (receipt.outcome IS DISTINCT FROM 'failed' OR receipt.phase IS DISTINCT FROM 'access'
          OR receipt.code IS DISTINCT FROM 'authority_or_source_unavailable'
          OR receipt.effects <> '[]'::jsonb OR receipt.delivered<>0))
      AND NOT EXISTS (SELECT 1 FROM llm_usage_events usage WHERE usage.call_type='memory_review' AND
        (usage.metadata->>'workId'=${turn.generationId} OR usage.metadata->>'attemptId'=${turn.attemptId}
          OR (usage.room_id=r.id AND usage.occurred_at>=${turn.createdAt.toISOString()}::timestamptz
            AND (usage.metadata->>'attemptId' IS NULL OR usage.metadata->>'workId' IS NULL))))
    ORDER BY m.id FOR SHARE OF m,s,r,u,h,a,human_member,agent_member`);
  if (rows.length !== sources.sourceIds.length || !rows[0]) return null;
  const evidence = digest([
    policyVersion,
    turn.id,
    turn.generationId,
    turn.attemptId,
    turn.ownerId,
    turn.actorId,
    turn.roomId,
    turn.agentId,
    turn.accessScope,
    turn.threadId,
    sources.fingerprint,
    rows.map((r) => [r.id, r.human_join, r.agent_join]),
  ]);
  const owner = rows[0];
  return {
    evidence,
    disabled: owner.disabled,
    // Keep the original source commitment comparable when a restored owner reopens.
    // Keep the access-change trigger's microseconds and distinguish writes from
    // different transactions even when their timestamps coincide.
    ownerRevision: [owner.owner_updated_at, owner.owner_xmin],
  };
}

export async function reviewDisabledOwnerRetirement(
  db: Pick<DirectDatabase, "transaction">,
  actor: string,
  confirm?: string,
  {
    key = requirePushTokenEncryptionKey,
    now = Date.now,
  }: { key?: () => Uint8Array; now?: () => number } = {},
) {
  if (confirm !== undefined && !memoryOwnerRetirementCommitmentSchema.safeParse(confirm).success) {
    throw new StaleOwnerRetirementPreview();
  }
  // Simultaneous confirmations may conflict on the turn. Retry with a new snapshot
  // so a committed confirmation is returned through the idempotent audit lookup.
  const run = () =>
    db.transaction(
      async (tx) => {
        const [operator] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, actor), isNull(users.disabledAt)))
          .for("share");
        if (!operator) throw new Error("Operator unavailable");
        let activePreview;
        if (confirm !== undefined) {
          const token = parsePreview(confirm);
          // Legacy audit rows stored the old commitment directly. New audit rows
          // store a versioned hash so a hash cannot also be used as a legacy token.
          const receiptCommitment = token ? `v1:${digest(confirm)}` : confirm;
          const prior = await tx
            .select({ id: memoryReviewOwnerRetirements.generationId })
            .from(memoryReviewOwnerRetirements)
            .where(and(
              eq(memoryReviewOwnerRetirements.previewCommitment, receiptCommitment),
              eq(memoryReviewOwnerRetirements.authorizedBy, operator.id),
            ));
          // An exact same-actor receipt can be read after expiry without renewing
          // authorization to retire any additional work.
          if (prior.length > 0)
            return { count: prior.length, commitment: confirm };
          if (!token) throw new StaleOwnerRetirementPreview();
          assertPreviewFresh(token.expiresAt, now());
          activePreview = { ...token, commitment: confirm, receiptCommitment };
        }
        const turns = await tx
          .select({ turn: memoryReviewTurns, updated: sql<string>`${memoryReviewTurns.updatedAt}::text` })
          .from(memoryReviewTurns)
          .innerJoin(users, eq(users.id, memoryReviewTurns.ownerId))
          .where(
            and(
              isNotNull(users.disabledAt),
              eq(memoryReviewTurns.failurePhase, "access"),
              eq(
                memoryReviewTurns.failureCode,
                "authority_or_source_unavailable",
              ),
              eq(memoryReviewTurns.state, "completed"),
              isNull(memoryReviewTurns.holdFingerprint),
              isNull(memoryReviewTurns.receiptId),
              isNotNull(memoryReviewTurns.attemptId),
            ),
          )
          .orderBy(asc(memoryReviewTurns.id))
          .for("update", { of: memoryReviewTurns });
        const eligible = [];
        for (const { turn, updated } of turns) {
          const proof = await sourceProof(tx, turn, false);
          if (proof?.disabled && turn.attemptId)
            eligible.push({
              turn,
              updated,
              attempt: turn.attemptId,
              proof,
              disabled: proof.disabled,
            });
        }
        const evidence = digest(eligible.map(({ proof, disabled, updated }) => [
          proof.evidence, disabled, proof.ownerRevision, updated,
        ]));
        if (!activePreview) {
          const expiresAt = String(now() + previewLifetimeMs);
          const nonce = randomUUID().replaceAll("-", "");
          const signature = signPreview(key(), operator.id, expiresAt, nonce, evidence);
          return { count: eligible.length, commitment: `v1.${expiresAt}.${nonce}.${signature.toString("hex")}` };
        }
        // Recheck expiry at the point of verification as reading evidence may have
        // waited on a concurrent writer. The token carries no evidence or actor IDs.
        const { expiresAt, nonce, signature, commitment, receiptCommitment } = activePreview;
        assertPreviewFresh(expiresAt, now());
        const expectedSignature = signPreview(key(), operator.id, expiresAt, nonce, evidence);
        if (!timingSafeEqual(expectedSignature, signature)) {
          throw new StaleOwnerRetirementPreview();
        }
        for (const { turn, attempt, proof, disabled } of eligible) {
          await tx
            .insert(memoryReviewOwnerRetirements)
            .values({
              generationId: turn.generationId,
              turnId: turn.id,
              attemptId: attempt,
              ownerId: turn.ownerId,
              disabledAt: new Date(disabled),
              sourceCommitment: proof.evidence,
              retiredSourceIds: turn.sourceIds,
              previewCommitment: receiptCommitment,
              policyVersion,
              authorizedBy: operator.id,
            });
          await tx
            .update(memoryReviewTurns)
            .set({
              state: "interrupted",
              holdFingerprint: MEMORY_REVIEW_OWNER_RETIRED,
              failurePhase: "input",
              failureCode: "source_changed",
              updatedAt: new Date(),
            })
            .where(eq(memoryReviewTurns.id, turn.id));
        }
        return { count: eligible.length, commitment };
      },
      { isolationLevel: "serializable" },
    );
  try {
    return await run();
  } catch (error) {
    if (!isRetryableContention(error)) throw error;
    return run();
  }
}

/** A fresh Recover click may reopen a restored owner once. The worker performs ordinary admission and access checks. */
export async function reopenRestoredOwnerReviews(
  tx: Tx,
  observedThrough: Date,
) {
  const candidates = await tx
    .select({ turn: memoryReviewTurns, audit: memoryReviewOwnerRetirements })
    .from(memoryReviewTurns)
    .innerJoin(
      memoryReviewOwnerRetirements,
      and(
        eq(memoryReviewTurns.id, memoryReviewOwnerRetirements.turnId),
        eq(
          memoryReviewTurns.generationId,
          memoryReviewOwnerRetirements.generationId,
        ),
      ),
    )
    .innerJoin(users, eq(users.id, memoryReviewTurns.ownerId))
    .where(
      and(
        isNull(users.disabledAt),
        eq(memoryReviewTurns.holdFingerprint, MEMORY_REVIEW_OWNER_RETIRED),
        sql`${memoryReviewTurns.updatedAt}<${observedThrough.toISOString()}::timestamptz`,
        sql`(${users.updatedAt} AT TIME ZONE 'UTC')<${observedThrough.toISOString()}::timestamptz`,
      ),
    )
    .orderBy(asc(memoryReviewTurns.id))
    .for("update", { of: memoryReviewTurns });
  let queued = 0;
  for (const { turn, audit } of candidates) {
    if (
      audit.policyVersion !== policyVersion ||
      turn.attemptId !== audit.attemptId ||
      turn.state !== "interrupted" ||
      turn.failurePhase !== "input" ||
      turn.failureCode !== "source_changed"
    )
      continue;
    if (
      (await sourceProof(tx, turn, true))?.evidence !== audit.sourceCommitment
    )
      continue;
    const generationId = randomUUID();
    await tx.execute(sql`SELECT set_config('nautilo.memory_owner_reopen_generation', ${generationId}, true)`);
    await tx
      .update(memoryReviewTurns)
      .set({
        generationId,
        state: "completed",
        attemptId: null,
        failurePhase: null,
        failureCode: null,
        failureCount: 0,
        holdFingerprint: null,
        lastAttemptAt: null,
        updatedAt: new Date(),
      })
      .where(eq(memoryReviewTurns.id, turn.id));
    queued++;
  }
  return queued;
}
