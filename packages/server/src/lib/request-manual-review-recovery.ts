import { reopenRestoredOwnerReviews } from "./disabled-owner-review-retirement";
import {
  acquireEncryptionConsumptionFence, and, asc, eq, gt, inArray, isNotNull, isNull, memoryReviewModelRecoveries,
  getServerContextConfig, memoryReviewTerminalGapSql, memoryReviewReceipts, memoryReviewTurns, users, type DirectDatabase,
} from "@nautilo/db";
import { memoryReviewOrdinaryPolicyAvailable, readMemoryReviewSourceRevisionSnapshot, selectIndependentMemoryReviewSuffix } from "@nautilo/runtime";
import { not, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { parseMemoryOperationBinding, type MemoryOperationBinding } from "@nautilo/types";

type Turn = typeof memoryReviewTurns.$inferSelect;
type Recovery = typeof memoryReviewModelRecoveries.$inferSelect;
type Tx = Parameters<Parameters<DirectDatabase["transaction"]>[0]>[0];

export class ManualMemoryReviewRecoveryPolicyError extends Error {
  constructor() {
    super("Manual Memory-review recovery cannot consume ordinary content under the current encryption policy");
    this.name = "ManualMemoryReviewRecoveryPolicyError";
  }
}

export class ManualMemoryReviewRecoveryPausedError extends Error {
  constructor() {
    super("Manual Memory-review recovery is paused");
    this.name = "ManualMemoryReviewRecoveryPausedError";
  }
}

export class ManualMemoryReviewRecoveryMaintenanceError extends Error {
  constructor() {
    super("Manual Memory-review recovery is unavailable during maintenance");
    this.name = "ManualMemoryReviewRecoveryMaintenanceError";
  }
}

function validDate(value: Date, name: string): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError(`${name} is invalid`);
  }
  return value;
}

function scopeKey(turn: Turn): string {
  return JSON.stringify([turn.sessionId, turn.agentId, turn.ownerId, turn.accessScope]);
}

function legacyServiceBinding(value: unknown): { kind: "service"; modelId: string } | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return row["kind"] === "service" && typeof row["modelId"] === "string"
    && row["modelId"].trim().length > 0 && Object.keys(row).length === 2
    ? { kind: "service", modelId: row["modelId"] }
    : null;
}

/**
 * An explicit recovery may move service-funded work to the current service
 * model. It must never silently convert a Human-funded operation.
 */
export function manualReviewRecoveryBinding(
  value: Turn["acceptedModelBinding"],
  modelId: string,
): Turn["acceptedModelBinding"] | null {
  // A missing historical binding proves neither service funding nor the
  // Human's personal payer. Recovery must not manufacture server authority.
  if (value === null) return null;
  const legacy = legacyServiceBinding(value);
  if (legacy !== null) return { kind: "service", modelId };
  let parsed: MemoryOperationBinding;
  try { parsed = parseMemoryOperationBinding(value); } catch { return null; }
  return parsed.kind === "service" && parsed.role === "memoryReview"
    ? { ...parsed, modelId }
    : null;
}

function alreadyBoundToServiceModel(value: Turn["acceptedModelBinding"], modelId: string): boolean {
  const legacy = legacyServiceBinding(value);
  if (legacy !== null) return legacy.modelId === modelId;
  try {
    const parsed = parseMemoryOperationBinding(value);
    return parsed.kind === "service" && parsed.role === "memoryReview" && parsed.modelId === modelId;
  } catch {
    return false;
  }
}

function exactBlockedPrefix(turns: readonly Turn[], now: Date): Turn[] {
  const head = turns[0];
  if (!head?.attemptId || !head.failureCode || head.receiptId !== null
    || head.failureCode === "publication_uncertain") return [];
  const prefix = turns.filter(turn => turn.attemptId === head.attemptId);
  if (prefix.length === 0 || prefix.some((turn, index) => turn.id !== turns[index]?.id
    || turn.receiptId !== null
    || (turn.state !== "completed" && turn.state !== "interrupted")
    || turn.failureCode !== head.failureCode
    || turn.failurePhase !== head.failurePhase
    || turn.roomId !== head.roomId || turn.actorId !== head.actorId
    || turn.threadId !== head.threadId
    || (turn.leaseUntil !== null && turn.leaseUntil > now)
    || JSON.stringify(turn.acceptedModelBinding) !== JSON.stringify(head.acceptedModelBinding))) return [];
  return prefix;
}

function canReplaceRecovery(recovery: Recovery, blockedAttemptId: string): boolean {
  if (recovery.blockedAttemptId === blockedAttemptId) {
    return recovery.spentAt === null && recovery.recoveryAttemptId === null;
  }
  // A dispatched recovery may receive one new intent only after that exact
  // attempt has become the newly observed terminal hold. An unspent crashed
  // reservation can likewise be re-authorized without claiming it was billed.
  return recovery.recoveryAttemptId === blockedAttemptId;
}

/**
 * Queue one explicitly authorized, possibly billable service-model attempt for
 * every currently observed Memory-review hold. The worker retains the same
 * work and turn identities and spends authorization immediately before wire
 * dispatch. Publication uncertainty is reconciliation-only and is never
 * converted into replay authority here.
 */
export async function requestManualReviewRecovery(input: Readonly<{
  db: Pick<DirectDatabase, "transaction">;
  now: Date;
  observedThrough: Date;
  authorizedBy: string;
  modelId: string;
  page?: { after: string | null; limit: number; onCandidate?(cursor: string): void };
  enabledByDefault: boolean;
  maintenanceAccepting: (tx: Tx, now: Date) => Promise<boolean>;
}>): Promise<{ queued: number; held: number; nextCursor?: string }> {
  if (input.page && (!Number.isSafeInteger(input.page.limit) || input.page.limit < 1)) {
    throw new RangeError("Manual Memory recovery page size must be positive");
  }
  const now = validDate(input.now, "manual Memory recovery time");
  const observedThrough = validDate(input.observedThrough, "manual Memory recovery observation cutoff");
  const modelId = input.modelId.trim();
  if (!modelId) throw new TypeError("manual Memory recovery model id is invalid");
  if (!input.authorizedBy.trim()) throw new TypeError("manual Memory recovery authorizer is invalid");

  return input.db.transaction(async (tx: Tx) => {
    // Recheck policy and maintenance in the transaction that admits this page.
    const policy = await acquireEncryptionConsumptionFence(tx);
    if (!memoryReviewOrdinaryPolicyAvailable(policy)) {
      throw new ManualMemoryReviewRecoveryPolicyError();
    }
    const enabled = (await getServerContextConfig(tx)).memoryReviewEnabled
      ?? input.enabledByDefault;
    if (!enabled) throw new ManualMemoryReviewRecoveryPausedError();
    if (!await input.maintenanceAccepting(tx, now)) {
      throw new ManualMemoryReviewRecoveryMaintenanceError();
    }
    const [authorizer] = await tx.select({ id: users.id }).from(users).where(and(
      eq(users.id, input.authorizedBy),
      isNull(users.disabledAt),
    )).limit(1);
    if (!authorizer) throw new Error("Memory review recovery authorizer is unavailable");
    // Discover one stable head per failed attempt without taking row locks.
    // Every selected scope is then locked in canonical source order, matching
    // the worker, before this snapshot is trusted or recovery metadata locks.
    const predecessor = alias(memoryReviewTurns, "manual_memory_recovery_predecessor");
    const prior = tx.select({ one: sql`1` }).from(predecessor).where(and(
      eq(predecessor.sessionId, memoryReviewTurns.sessionId),
      eq(predecessor.agentId, memoryReviewTurns.agentId),
      eq(predecessor.ownerId, memoryReviewTurns.ownerId),
      eq(predecessor.accessScope, memoryReviewTurns.accessScope),
      eq(predecessor.attemptId, memoryReviewTurns.attemptId),
      isNull(predecessor.receiptId), not(memoryReviewTerminalGapSql(predecessor)),
      sql`(${predecessor.firstMessageId}, ${predecessor.id}) <
        (${memoryReviewTurns.firstMessageId}, ${memoryReviewTurns.id})`,
    ));
    const blockingPredecessor = alias(memoryReviewTurns, "manual_memory_recovery_blocking_predecessor");
    const priorBarrier = tx.select({ one: sql`1` }).from(blockingPredecessor).where(and(
      eq(blockingPredecessor.sessionId, memoryReviewTurns.sessionId),
      eq(blockingPredecessor.agentId, memoryReviewTurns.agentId),
      eq(blockingPredecessor.ownerId, memoryReviewTurns.ownerId),
      eq(blockingPredecessor.accessScope, memoryReviewTurns.accessScope),
      isNull(blockingPredecessor.receiptId), not(memoryReviewTerminalGapSql(blockingPredecessor)),
      sql`(${blockingPredecessor.firstMessageId}, ${blockingPredecessor.id}) <
        (${memoryReviewTurns.firstMessageId}, ${memoryReviewTurns.id})`,
      sql`NOT (coalesce(${blockingPredecessor.failureCode} IN ('provider_outcome_unknown','source_changed','input_too_large','invalid_proposal'), false)
        AND ${blockingPredecessor.state} IN ('completed','interrupted')
        AND ${blockingPredecessor.attemptId} IS NOT NULL
        AND ${blockingPredecessor.retryAt} IS NULL
        AND (${blockingPredecessor.leaseUntil} IS NULL OR ${blockingPredecessor.leaseUntil} <= ${now.toISOString()}))`,
    ));
    const heads = tx.select({
      attemptId: memoryReviewTurns.attemptId,
      id: memoryReviewTurns.id,
      sessionId: memoryReviewTurns.sessionId,
      agentId: memoryReviewTurns.agentId,
      ownerId: memoryReviewTurns.ownerId,
      accessScope: memoryReviewTurns.accessScope,
    }).from(memoryReviewTurns).where(and(
      isNull(memoryReviewTurns.receiptId),
      isNotNull(memoryReviewTurns.failureCode),
      isNotNull(memoryReviewTurns.attemptId),
      inArray(memoryReviewTurns.state, ["completed", "interrupted"]),
      not(memoryReviewTerminalGapSql()),
      input.page?.after ? gt(memoryReviewTurns.id, input.page.after) : undefined,
      notExists(prior),
      notExists(priorBarrier),
    )).orderBy(asc(memoryReviewTurns.id));
    const candidates = await (input.page ? heads.limit(input.page.limit) : heads);

    let queued = input.page?.after ? 0 : await reopenRestoredOwnerReviews(tx, observedThrough);
    let held = 0;
    const lockedScopes = new Map<string, Turn[]>();
    for (const candidate of candidates) {
      input.page?.onCandidate?.(candidate.id);
      if (!candidate.attemptId) continue;
      const candidateScope = JSON.stringify([
        candidate.sessionId, candidate.agentId, candidate.ownerId, candidate.accessScope,
      ]);
      let scopeTurns = lockedScopes.get(candidateScope);
      if (!scopeTurns) {
        scopeTurns = await tx.select().from(memoryReviewTurns).where(and(
          eq(memoryReviewTurns.sessionId, candidate.sessionId),
          eq(memoryReviewTurns.agentId, candidate.agentId),
          eq(memoryReviewTurns.ownerId, candidate.ownerId),
          eq(memoryReviewTurns.accessScope, candidate.accessScope),
          not(memoryReviewTerminalGapSql()),
          isNull(memoryReviewTurns.receiptId),
        )).orderBy(asc(memoryReviewTurns.firstMessageId), asc(memoryReviewTurns.id)).for("update");
        lockedScopes.set(candidateScope, scopeTurns);
      }
      const headIndex = scopeTurns.findIndex(turn => turn.id === candidate.id);
      const head = scopeTurns[headIndex];
      if (!head?.failureCode || scopeKey(head) !== candidateScope) continue;
      if (scopeTurns.some(turn => turn.leaseUntil !== null && turn.leaseUntil > now)
        || scopeTurns.slice(0, headIndex).some(turn => turn.retryAt !== null)) {
        held += 1;
        continue;
      }
      const turns = scopeTurns.slice(headIndex);
      const prefix = exactBlockedPrefix(turns, now);
      const blockedAttemptId = head.attemptId;
      const independent = selectIndependentMemoryReviewSuffix(scopeTurns, head, now);
      if (prefix.length === 0 || blockedAttemptId === null || prefix.length > independent.length) {
        held += 1;
        continue;
      }
      const binding = manualReviewRecoveryBinding(head.acceptedModelBinding, modelId);
      if (binding === null) {
        // Personal/Human funding and malformed historical bindings need their
        // own current authorization; a server-wide button cannot replace it.
        held += 1;
        continue;
      }
      const [latestAttemptReceipt] = await tx.select({
        outcome: memoryReviewReceipts.outcome,
        code: memoryReviewReceipts.code,
        createdAt: memoryReviewReceipts.createdAt,
      }).from(memoryReviewReceipts).where(and(
        eq(memoryReviewReceipts.id, blockedAttemptId),
        eq(memoryReviewReceipts.workId, head.generationId),
      )).limit(1);
      const failedAt = new Date(prefix.reduce(
        (latest, turn) => Math.max(latest, turn.updatedAt.getTime()),
        latestAttemptReceipt?.createdAt.getTime() ?? 0,
      ));
      if (failedAt > observedThrough || latestAttemptReceipt?.outcome === "published") {
        // The request may authorize only failures in the observation shown to
        // its Human. A failure produced by this recovery request needs a later
        // click and a later cutoff.
        held += 1;
        continue;
      }
      const sourceSnapshot = await readMemoryReviewSourceRevisionSnapshot(tx, {
        head, turns: prefix, observedThrough, rejectAtObservedThrough: true,
      });
      if (sourceSnapshot === null) {
        held += 1;
        continue;
      }

      const [previous] = await tx.select().from(memoryReviewModelRecoveries)
        .where(eq(memoryReviewModelRecoveries.workId, head.generationId)).for("update");
      if (previous && !canReplaceRecovery(previous, blockedAttemptId)) {
        held += 1;
        continue;
      }

      const turnIds = prefix.map(turn => turn.id);
      const samePendingIntent = previous?.blockedAttemptId === blockedAttemptId;
      const bindingAlreadyCurrent = alreadyBoundToServiceModel(head.acceptedModelBinding, modelId);
      const authorizationCoversCurrentInput = previous !== undefined
        && previous.sourceChangedAt === null
        && previous.sourceRevisionFingerprint === sourceSnapshot.fingerprint
        && prefix.every(turn => turn.updatedAt <= previous.authorizedAt);
      if (samePendingIntent && bindingAlreadyCurrent && authorizationCoversCurrentInput) continue;
      if (!samePendingIntent || !bindingAlreadyCurrent || !authorizationCoversCurrentInput) {
        if (previous) {
          await tx.update(memoryReviewModelRecoveries).set({
            headTurnId: head.id,
            authorizedBy: input.authorizedBy,
            authorizedAt: observedThrough,
            blockedAttemptId,
            turnIds,
            sourceRevisionFingerprint: sourceSnapshot.fingerprint,
            sourceChangedAt: null,
            spentAt: null,
            recoveryAttemptId: null,
          }).where(samePendingIntent
            ? eq(memoryReviewModelRecoveries.workId, head.generationId)
            : and(
                eq(memoryReviewModelRecoveries.workId, head.generationId),
                eq(memoryReviewModelRecoveries.recoveryAttemptId, blockedAttemptId),
              ));
        } else {
          await tx.insert(memoryReviewModelRecoveries).values({
            workId: head.generationId,
            headTurnId: head.id,
            authorizedBy: input.authorizedBy,
            authorizedAt: observedThrough,
            blockedAttemptId,
            turnIds,
            sourceRevisionFingerprint: sourceSnapshot.fingerprint,
          });
        }
        await tx.update(memoryReviewTurns).set({
          acceptedModelBinding: binding,
          retryAt: null,
          // A capacity hold remains inert for a repeated same-model click.
          // Reaching this branch proves a materially fresh model or source
          // authorization, so the exact batch may be measured again.
          holdFingerprint: null,
        }).where(and(
          sql`${memoryReviewTurns.id} = ANY(${sql.param(turnIds)}::uuid[])`,
          eq(memoryReviewTurns.attemptId, blockedAttemptId),
          isNull(memoryReviewTurns.receiptId),
        ));
        queued += 1;
      }
    }
    const nextCursor = input.page && candidates.length === input.page.limit ? candidates.at(-1)?.id : undefined;
    return { queued, held, ...(nextCursor && { nextCursor }) };
  });
}
