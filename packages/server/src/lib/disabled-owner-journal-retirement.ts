import { createHash } from "node:crypto";
import {
  acquireRoomWriteLock,
  and,
  asc,
  eq,
  gt,
  lte,
  isNull,
  isRetryableContention,
  markRetirementAwareJournalExtraction,
  messageDeletionReceipts,
  roomJournalBatches,
  roomJournalOwnerRetirements,
  roomJournalState,
  sql,
  users,
  type DirectDatabase,
} from "@nautilo/db";
import { StaleOwnerRetirementPreview } from "./disabled-owner-review-retirement";

type Tx = Parameters<Parameters<DirectDatabase["transaction"]>[0]>[0];
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The administrative operation never opens a message body, takes a model binding, or publishes a Journal event. */
async function inspectWindow(tx: Tx, roomId: string) {
  await acquireRoomWriteLock(tx, roomId);
  // A failed unbound attempt must have no billing history. An expired service claim
  // can retain earlier failed calls only when its exact recovery grant is still unspent.
  const candidates = await tx.execute<{
    batch: string;
    generation: number;
    cursor: number;
    batch_end: number;
    attempt: number;
    running: boolean;
    evidence: string;
  }>(sql`SELECT b.id AS batch,j.rebuild_generation AS generation,j.last_processed_message_id AS cursor,
      b.through_message_id_inclusive AS batch_end,b.attempt_count AS attempt,b.status='running' AS running,
      encode(sha256(jsonb_send(jsonb_build_array(to_jsonb(b),to_jsonb(j),p.revision,
        (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM room_journal_model_recoveries g WHERE g.source_batch_id=b.id),
        (SELECT jsonb_agg(jsonb_build_array(l.id,l.updated_at,l.attempt_outcome,l.cost_state) ORDER BY l.id)
          FROM llm_usage_events l WHERE l.metadata->>'operationId'=b.id::text)))),'hex') AS evidence
    FROM room_journal_state j JOIN rooms r ON r.id=j.room_id
    JOIN encryption_transition_policy p ON p.id='server' AND p.mode='plaintext_only'
    JOIN room_journal_batches b ON b.room_id=j.room_id AND b.lane='live' AND b.from_message_id_exclusive=j.last_processed_message_id
    WHERE j.room_id=${roomId}::uuid AND r.kind NOT IN ('task','access') AND r.archived_at IS NULL
      AND j.suspended_at IS NULL AND j.rebuild_requested_at IS NULL AND j.rebuild_target_message_id IS NULL
      AND j.historical_backfill_status IN ('completed','not_needed') AND j.compaction_lease_token IS NULL
      AND j.last_extraction_error_code='input_authority_unavailable' AND j.last_extraction_error_at IS NOT NULL
      AND (j.extraction_authorization_wait_lane IS NULL OR j.extraction_authorization_wait_lane='live')
      AND b.completed_at IS NULL AND b.operation_count IS NULL
      AND NOT EXISTS (SELECT 1 FROM room_journal_batches other WHERE other.room_id=j.room_id
        AND other.id<>b.id AND other.through_message_id_inclusive>j.last_processed_message_id)
      AND NOT EXISTS (SELECT 1 FROM room_events e WHERE e.source_batch_id=b.id)
      AND NOT EXISTS (SELECT 1 FROM room_journal_crypto_publications pub WHERE pub.room_id=j.room_id
        AND (pub.source_batch_id=b.id OR pub.state NOT IN ('attached','tombstoned')))
      AND ((b.status='failed' AND b.error_code='input_authority_unavailable' AND b.last_error_attempt=b.attempt_count
        AND b.accepted_model_binding IS NULL AND j.lease_token IS NULL AND j.lease_expires_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM room_journal_model_recoveries g WHERE g.source_batch_id=b.id)
        AND NOT EXISTS (SELECT 1 FROM llm_usage_events l WHERE l.metadata->>'operationId'=b.id::text))
      OR (b.status='running' AND j.lease_expires_at<=statement_timestamp() AND j.lease_token IS NOT NULL
        AND j.last_extraction_error_at>=b.started_at AND j.extraction_retry_after=j.lease_expires_at
        AND b.accepted_model_binding->>'kind'='service' AND b.accepted_model_binding->>'role'='memorySummarization'
        AND (SELECT count(*) FROM room_journal_model_recoveries g WHERE g.source_batch_id=b.id)=1
        AND EXISTS (SELECT 1 FROM room_journal_model_recoveries g WHERE g.source_batch_id=b.id AND g.room_id=j.room_id
          AND g.work_kind='extraction' AND g.work_id=b.id::text AND g.rebuild_generation=j.rebuild_generation
          AND b.accepted_model_binding->>'version'='1' AND b.accepted_model_binding->>'modelId'=g.target_model_id
          AND g.observed_attempt<b.attempt_count AND g.claim_lease_token=j.lease_token AND g.claimed_at=b.started_at
          AND g.spent_at IS NULL AND g.source_changed_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM llm_usage_events l WHERE l.metadata->>'operationId'=b.id::text AND
          (l.occurred_at<b.started_at AND l.room_id=j.room_id AND l.payer_human_id IS NULL AND l.credential_id IS NULL AND l.call_type='room_stenographer' AND l.funding_kind='service'
          AND l.attempt_outcome='failed' AND l.attempt_owner_token IS NULL AND l.attempt_lease_expires_at IS NULL) IS NOT TRUE)))
      AND NOT EXISTS (SELECT 1 FROM llm_usage_events l WHERE l.room_id=j.room_id AND l.call_type='room_stenographer'
        AND l.metadata->>'operationId' IS NULL AND l.occurred_at>=b.created_at)
    FOR UPDATE OF j,b FOR SHARE OF p`);
  const batch = candidates[0];
  if (candidates.length !== 1 || !batch) return null;
  // Include every pending row in the Room, even rows that the extractor would skip.
  // A mixed, missing, edited, encrypted or unattributable source invalidates the whole preview.
  const sources = await tx.execute<{
    id: number;
    owner: string;
    disabled: string | null;
    eligible: boolean;
    evidence: string;
  }>(sql`SELECT m.id,s.owner_id AS owner,u.disabled_at::text AS disabled,
      (u.disabled_at IS NOT NULL AND m.created_at<=u.disabled_at AND NOT m.external_authorship
       AND m.crypto_object_id IS NULL AND m.edit_revision=0 AND m.edited_at IS NULL AND m.transcript_origin='main'
       AND m.role IN ('user','assistant','tool') AND s.thread_id NOT LIKE 'subagent:%'
       AND m.scope_id IS NULL AND m.subthread_room_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM room_silence_state silence WHERE silence.room_id=s.room_id AND silence.kind='deaf'
         AND m.created_at BETWEEN silence.started_at AND silence.expires_at)
       AND COALESCE(m.metadata->>'originatedBy','') NOT IN ('task','connected_web_operation')
       AND EXISTS (SELECT 1 FROM actors a JOIN room_members rm ON rm.actor_id=a.id WHERE a.kind='user'
         AND a.owner_id=s.owner_id AND rm.room_id=s.room_id AND rm.joined_at<=m.created_at)
       AND EXISTS (SELECT 1 FROM actors a JOIN room_members rm ON rm.actor_id=a.id WHERE a.kind='agent'
         AND a.agent_id=s.agent_id AND rm.room_id=s.room_id AND rm.joined_at<=m.created_at)
      ) IS TRUE AS eligible,
      encode(sha256(jsonb_send(jsonb_build_array(m.id,m.session_id,s.owner_id,s.agent_id,s.thread_id,m.role,
        m.edit_revision,m.summary_revision,m.fingerprint,m.created_at,u.disabled_at,u.updated_at,
        (SELECT jsonb_agg(jsonb_build_array(rm.actor_id,rm.room_role,rm.joined_at) ORDER BY rm.actor_id)
          FROM room_members rm WHERE rm.room_id=s.room_id)))),'hex') AS evidence
    FROM sessions s JOIN session_messages m ON m.session_id=s.id JOIN users u ON u.id=s.owner_id
    WHERE s.room_id=${roomId}::uuid AND m.id>${batch.cursor} ORDER BY m.id FOR SHARE OF s,m,u`);
  const first = sources[0],
    last = sources.at(-1);
  if (
    !first?.disabled ||
    !last ||
    !sources.some((row) => row.id === batch.batch_end) ||
    sources.some((row) => !row.eligible || row.owner !== first.owner)
  )
    return null;
  const deleted = await tx
    .select({ id: messageDeletionReceipts.messageId })
    .from(messageDeletionReceipts)
    .where(
      and(
        eq(messageDeletionReceipts.roomId, roomId),
        gt(messageDeletionReceipts.messageId, batch.cursor),
        lte(messageDeletionReceipts.messageId, last.id),
        eq(messageDeletionReceipts.outcome, "deleted"),
      ),
    )
    .limit(1);
  const [check] = await tx.execute<{ total: number; other_hold: boolean }>(sql`SELECT
    (SELECT count(*)::int FROM sessions s JOIN session_messages m ON m.session_id=s.id
     WHERE s.room_id=j.room_id AND m.id>j.last_processed_message_id) AS total,
    CASE WHEN j.extraction_scan_progress ? 'authorityHold' THEN
      j.extraction_scan_progress->'authorityHold'->>'lane' IS DISTINCT FROM 'live'
      OR EXISTS (SELECT 1 FROM jsonb_to_recordset(j.extraction_scan_progress->'authorityHold'->'sources') h("messageId" int,"sourceOwnerId" text)
        WHERE (h."messageId"=ANY(${sql.param(sources.map((row) => row.id))}::integer[])
          AND h."sourceOwnerId"=${first.owner}) IS NOT TRUE)
      ELSE false END AS other_hold FROM room_journal_state j WHERE j.room_id=${roomId}::uuid`);
  if (deleted.length || check?.total !== sources.length || check.other_hold) return null;
  const ids = sources.map((row) => row.id);
  const evidence = digest([1, roomId, batch.evidence, sources.map((row) => row.evidence)]);
  return { batch, roomId, ids, through: last.id, owner: first.owner, disabled: first.disabled, evidence };
}

export async function retireDisabledOwnerJournalWindows(
  db: Pick<DirectDatabase, "transaction">,
  actor: string,
  confirmation?: string,
) {
  const run = () =>
    db.transaction(
      async (tx) => {
        const [operator] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, actor), isNull(users.disabledAt)))
          .for("share");
        if (!operator) throw new Error("Operator unavailable");
        if (confirmation) {
          const prior = await tx
            .select({ batch: roomJournalOwnerRetirements.batchId })
            .from(roomJournalOwnerRetirements)
            .where(
              and(
                eq(roomJournalOwnerRetirements.previewCommitment, confirmation),
                eq(roomJournalOwnerRetirements.authorizedBy, actor),
              ),
            );
          if (prior.length) return { count: prior.length, commitment: confirmation };
        }
        const rooms = await tx
          .select({ id: roomJournalState.roomId })
          .from(roomJournalState)
          .where(eq(roomJournalState.lastExtractionErrorCode, "input_authority_unavailable"))
          .orderBy(asc(roomJournalState.roomId));
        const windows = [];
        for (const room of rooms) {
          const window = await inspectWindow(tx, room.id);
          if (window) windows.push(window);
        }
        const commitment = digest(["disabled-owner-journal-v1", actor, windows.map((w) => w.evidence)]);
        if (confirmation !== undefined && confirmation !== commitment)
          throw new StaleOwnerRetirementPreview();
        if (confirmation && windows.length > 0) {
          await markRetirementAwareJournalExtraction(tx);
          for (const w of windows) {
            const now = new Date();
            await tx.insert(roomJournalOwnerRetirements).values({
              batchId: w.batch.batch,
              roomId: w.roomId,
              rebuildGeneration: w.batch.generation,
              fromMessageIdExclusive: w.batch.cursor,
              throughMessageIdInclusive: w.through,
              sourceIds: w.ids,
              ownerId: w.owner,
              disabledAt: new Date(w.disabled),
              sourceCommitment: w.evidence,
              previewCommitment: commitment,
              authorizedBy: actor,
              policyVersion: 1,
            });
            if (w.batch.running)
              await tx
                .update(roomJournalBatches)
                .set({
                  status: "failed",
                  errorCode: "input_authority_unavailable",
                  lastErrorAttempt: w.batch.attempt,
                  lastErrorAt: now,
                })
                .where(eq(roomJournalBatches.id, w.batch.batch));
            await tx
              .update(roomJournalState)
              .set({
                lastProcessedMessageId: w.through,
                leaseToken: null,
                leaseExpiresAt: null,
                extractionScanProgress: null,
                extractionRetryAfter: null,
                extractionFailureCount: 0,
                lastExtractionErrorCode: null,
                lastExtractionErrorAt: null,
                extractionAuthorizationWaitLane: null,
                extractionAuthorizationWaitingSince: null,
                updatedAt: now,
              })
              .where(eq(roomJournalState.roomId, w.roomId));
          }
        }
        return { count: windows.length, commitment };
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
