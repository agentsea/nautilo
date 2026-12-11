import { unsettledReflectionReconciliationsSql, and, eq, inArray, isNull, reflectionRecordSemanticWork as work, sql } from "@nautilo/db";
import { executeTypedRecordProductQuery, recordProductTypedDb as productDb } from "./product-postgres";
import { createHash, randomUUID } from "node:crypto";
import { readFreshReflectionCoverage } from "./fresh-reflection-coverage";
import { parseMemoryOperationBinding, type MemoryOperationBinding } from "@nautilo/types";
import type { RecordProductPostgresExecutor } from "./product-postgres";

type ServiceBinding = Extract<MemoryOperationBinding, { kind: "service" }>;

/** Reopen the current ordinary native event. No plaintext, embedding, roster or
 * message coordinates leave this query. The live Organizer separately proves all
 * prompt dependencies and publication authority. */
export async function readFreshReflectionAssessmentFence(
  tx: RecordProductPostgresExecutor,
  recordRef: string,
  observedThrough: Date,
): Promise<{ sourceFingerprint: string; roomId: string; covered: boolean } | null> {
  const coverage = await readFreshReflectionCoverage(tx, recordRef, observedThrough);
  if (coverage.status === "invalid") return null;
  const [row] = await tx.query<{ source_fingerprint: string; room_id: string }>(
    `WITH target AS MATERIALIZED (
      SELECT r.record_id, r.processing_generation, e.room_id, e.source_message_ids, e.source_batch_id,
        e.sequence, h.current_representation_generation, p.payload_version,
        sha256(p.plaintext_payload_bytes) AS payload_digest, a.projection_generation,
        a.source_change_generation, a.audience_set_commitment, room.namespace_id, room.namespace_access_revision,
        room.type AS room_type,room.kind AS room_kind,room.owner_id AS room_owner,room.discoverable,
        room.external_context,room.human_actor_ids
      FROM reflection_records r
      JOIN room_events e ON e.record_id = r.record_id AND e.id::text = r.record_id
      JOIN rooms room ON room.id = e.room_id
      JOIN reflection_record_payload_representation_heads h ON h.record_id = r.record_id AND h.representation = 'ordinary'
      JOIN reflection_record_payload_representations p ON (p.record_id,p.representation,p.representation_generation)
        = (h.record_id,h.representation,h.current_representation_generation)
      JOIN reflection_record_authority_projections a ON a.record_id = r.record_id AND a.current
      WHERE r.record_id=$1 AND r.lifecycle='current' AND r.disposition='available' AND r.structural_height=0
        AND e.status='active' AND e.projection_kind='native' AND e.native_attached_at <= $2
        AND cardinality(e.source_message_ids) BETWEEN 1 AND 256 AND e.crypto_object_id IS NULL
        AND p.plaintext_payload_bytes IS NOT NULL AND p.crypto_object_id IS NULL AND p.created_at <= $2
        AND room.archived_at IS NULL AND room.updated_at <= $2 AND r.updated_at <= $2 AND h.updated_at <= $2
        AND a.cutoff_processing_state='current'
        AND public.reflection_authority_is_fresh(a.record_id, a.projection_generation) AND a.unavailable_reason IS NULL AND a.updated_at <= $2
        AND NOT EXISTS (SELECT 1 FROM reflection_record_payload_representation_heads other
          WHERE other.record_id=r.record_id AND other.representation<>'ordinary')
        AND NOT EXISTS (SELECT 1 FROM reflection_record_authority_blocks b WHERE b.record_id=r.record_id)
        AND NOT EXISTS (SELECT 1 FROM reflection_record_publications q WHERE q.record_id=r.record_id AND q.state<>'complete')
        AND NOT EXISTS (SELECT 1 FROM (${unsettledReflectionReconciliationsSql}) q WHERE q.record_id=r.record_id)
      FOR SHARE OF r,e,room,h,p,a NOWAIT
    ), sources AS MATERIALIZED (
      SELECT m.id,m.session_id,m.edit_revision,m.summary_revision,m.fingerprint,
        sha256(convert_to(coalesce(m.content,''),'UTF8')) AS content_digest,
        m.role,m.transcript_origin,m.external_authorship,m.human_turn_id,s.owner_id,
        sha256(jsonb_send(to_jsonb(m.metadata))) AS metadata_digest
      FROM target t JOIN session_messages m ON m.id=ANY(t.source_message_ids)
      JOIN sessions s ON s.id=m.session_id AND s.room_id=t.room_id
      JOIN users source_owner ON source_owner.id=s.owner_id AND source_owner.disabled_at IS NULL
      -- Canonical structural coverage can settle without reading a model's input lineage.
      -- Actual parent authority and the no-change fence are reopened by the worker.
      WHERE m.content IS NOT NULL AND ($3::boolean OR (m.role='user' AND m.external_authorship=false) OR (
        m.role IN ('assistant','tool') AND m.external_authorship=false
        AND m.metadata #> '{nautilo_memory_model_exposure,version}' = '1'::jsonb
        AND m.metadata #>> '{nautilo_memory_model_exposure,status}' = 'complete'
        AND jsonb_path_exists(m.metadata, '$.nautilo_memory_model_exposure.dependencies[0]')))
        AND m.created_at <= $2 AND (m.edited_at IS NULL OR m.edited_at <= $2) AND m.crypto_object_id IS NULL
      FOR SHARE OF m,s,source_owner NOWAIT
    ), roster AS MATERIALIZED (
      SELECT rm.actor_id,rm.room_role,extract(epoch from rm.joined_at) AS joined, a.kind, a.trust_state,a.owner_id,
        rm.joined_at <= $2 AS observed
      FROM target t JOIN room_members rm ON rm.room_id=t.room_id
      JOIN actors a ON a.id=rm.actor_id
      FOR SHARE OF rm,a NOWAIT
    ), roster_owners AS MATERIALIZED (
      SELECT u.id, (u.disabled_at IS NOT NULL) AS disabled
      FROM users u WHERE u.id IN (SELECT owner_id FROM roster WHERE kind='user')
      FOR SHARE OF u NOWAIT
    )
    SELECT t.room_id::text AS room_id,
      encode(sha256(jsonb_send(jsonb_build_array(to_jsonb(t),
        (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM sources s),
        (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.actor_id) FROM roster m),
        (SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM roster_owners u)))),'hex') AS source_fingerprint
    FROM target t WHERE (SELECT count(*) FROM sources)=cardinality(t.source_message_ids)
      AND EXISTS (SELECT 1 FROM roster) AND NOT EXISTS (SELECT 1 FROM roster WHERE NOT observed)`,
    [recordRef, observedThrough, coverage.status === "covered"],
  );

  if (!row) return null;
  const sourceFingerprint = createHash("sha256").update(JSON.stringify([
    "reflection-fresh-source-fence-v1", row.source_fingerprint,
    coverage.status === "covered" ? coverage.fingerprint : "missing",
  ])).digest("hex");
  return { sourceFingerprint, roomId: row.room_id, covered: coverage.status === "covered" };
}

export type AssessmentMember = Readonly<{
  record_id: string;
  generation: number;
  completed_generation: number;
  state: string;
  stage: string;
  change_reason: string;
  lifecycle: string;
  disposition: string;
  structural_height: number;
  lease_token: string | null;
  completion_outcome: string | null;
  failure_code: string | null;
  failure_detail: string | null;
  accepted_model_binding: unknown;
  accepted_model_binding_generation: number | null;
  manual_recovery_id: string | null;
  organizer_proposal_checkpoint: unknown;
  observed_for_assessment: boolean;
}>;

function priorServiceBinding(value: unknown): ServiceBinding | null {
  try {
    const binding = parseMemoryOperationBinding(value);
    return binding.kind === "service" && binding.role === "memoryReflection" ? binding : null;
  } catch {
    return null;
  }
}

function lostOutcome(row: AssessmentMember) {
  return (
    (row.state === "complete" &&
      row.completed_generation === row.generation &&
      row.completion_outcome === "provider_outcome_unknown") ||
    (row.state === "quarantined" &&
      row.completed_generation < row.generation &&
      row.completion_outcome === null &&
      row.failure_code === "authority_unavailable" &&
      row.failure_detail === null)
  );
}

function settled(row: AssessmentMember) {
  return (
    row.state === "complete" &&
    row.completed_generation === row.generation &&
    (row.completion_outcome === "already_covered" ||
      row.completion_outcome === "completed" ||
      (row.completion_outcome === "record_lifecycle_obsolete" &&
        ["sunset", "superseded"].includes(row.lifecycle)))
  );
}

/** A positive, settled service charge is a precondition for a separate assessment;
 * refused, unknown, duplicated and repaired wires stay with their original paths. */
export async function readFreshReflectionPaidCharge(
  tx: RecordProductPostgresExecutor,
  binding: ServiceBinding,
  observedThrough: Date,
): Promise<{ usageEventId: string; roomId: string; evidence: Record<string, string> } | null> {
  const base = `reflection:${binding.inputCommitment}`;
  const rows = await tx.query<{
    id: string;
    room_id: string;
    safe: boolean;
    operation_id: string;
    provider: string;
    route: string;
    request_id: string;
    model: string;
    actual_cost: string;
    settled_at: string;
  }>(
    `SELECT id::text, room_id::text,metadata->>'operationId' AS operation_id, provider,provider_route AS route,
       provider_request_id AS request_id,model,actual_cost_usd::text AS actual_cost,
       extract(epoch FROM settled_at)::text AS settled_at,
       (metadata->>'operationId'=$1 AND call_type='room_reflection' AND funding_kind='service' AND model=$3
       AND payer_human_id IS NULL AND user_id IS NULL AND credential_id IS NULL AND credential_revision IS NULL
       AND room_id IS NOT NULL AND nullif(provider_request_id,'') IS NOT NULL AND provider_route IS NOT NULL
       AND attempt_outcome='succeeded' AND cost_state='actual' AND actual_cost_usd IS NOT NULL AND actual_cost_usd >= 0
       AND settled_at <= $4 AND occurred_at <= $4 AND updated_at <= $4 AND recovery_state IS NULL
       AND attempt_owner_token IS NULL AND attempt_lease_expires_at IS NULL
       AND (metadata->>'surplusTruncated' IS NULL OR metadata->>'surplusTruncated'='false')) IS TRUE AS safe
     FROM llm_usage_events WHERE metadata->>'operationId' IN ($1,$2) FOR SHARE`,
    [`${base}:primary`, `${base}:repair`, binding.modelId, observedThrough],
  );
  const row = rows[0];
  if (rows.length !== 1 || !row?.safe) return null;
  return {
    usageEventId: row.id,
    roomId: row.room_id,
    evidence: {
      operationId: row.operation_id,
      provider: row.provider,
      route: row.route,
      providerRequestId: row.request_id,
      modelId: row.model,
      actualCostUsd: row.actual_cost,
      settledAtEpochSeconds: row.settled_at,
    },
  };
}

/** Close only a fully locked, inactive paid family. This path has no model or
 * publication port. Claim and settle in one transaction so an older worker
 * cannot acquire a lease between the proof and retirement. */
export async function closeSettledSunsetQuarantines(
  tx: RecordProductPostgresExecutor,
  family: readonly AssessmentMember[],
  unsafe: ReadonlySet<string>,
  observedThrough: Date,
  now: Date,
  requestId?: string,
): Promise<number> {
  const targets = family.filter((row) => row.state === "quarantined");
  if (targets.length === 0 || family.length > 8) return 0;
  const binding = priorServiceBinding(targets[0]!.accepted_model_binding);
  if (
    !binding ||
    family.some((row) => {
      const member = priorServiceBinding(row.accepted_model_binding);
      return (
        !member ||
        member.modelId !== binding.modelId ||
        member.inputCommitment !== binding.inputCommitment ||
        unsafe.has(row.record_id) ||
        !row.observed_for_assessment ||
        row.stage !== "organization" ||
        row.change_reason !== "created" ||
        row.structural_height !== 0 ||
        row.disposition !== "available" ||
        row.manual_recovery_id !== null ||
        row.lease_token !== null ||
        row.organizer_proposal_checkpoint !== null ||
        row.accepted_model_binding_generation !== row.generation ||
        (row.state === "quarantined"
          ? row.lifecycle !== "sunset" || !lostOutcome(row)
          : row.completion_outcome !== "record_lifecycle_obsolete" || !settled(row))
      );
    })
  )
    return 0;

  const ids = family.map((row) => row.record_id);
  const records = targets.map((row) => row.record_id);
  // Lock the parent keys before checking for pending child rows. A concurrent
  // publication or authority reservation must finish first or wait until commit.
  // A busy record leaves its family eligible for a later recovery request.
  const locked = await tx.query(
    `SELECT record_id FROM reflection_records r
    WHERE record_id=ANY($1::text[]) AND updated_at <= $2 AND lifecycle IN ('sunset','superseded')
      AND (record_id <> ALL($3::text[]) OR lifecycle='sunset')
      AND disposition='available' ORDER BY record_id FOR UPDATE OF r SKIP LOCKED`,
    [ids, observedThrough, records],
  );
  if (locked.length !== ids.length) return 0;
  const pending = await tx.query(
    `SELECT 1 WHERE
    EXISTS (SELECT 1 FROM reflection_record_publications WHERE record_id=ANY($1::text[]) AND state<>'complete')
    OR EXISTS (SELECT 1 FROM (${unsettledReflectionReconciliationsSql}) pending WHERE pending.record_id=ANY($1::text[]))`,
    [ids],
  );
  if (pending.length || !(await readFreshReflectionPaidCharge(tx, binding, observedThrough))) return 0;

  const token = randomUUID();
  const claimed = await executeTypedRecordProductQuery(
    tx,
    productDb
      .update(work)
      .set({
        state: "claimed",
        claimGeneration: work.generation,
        leaseToken: token,
        leaseExpiresAt: new Date(now.getTime() + 60_000),
        attemptCount: 1,
        nextAttemptAt: null,
        recoverAfter: null,
        failureCode: null,
        failureDetail: null,
        startedAt: sql`coalesce(${work.startedAt}, ${now})`,
        updatedAt: now,
      })
      .where(
        and(
          inArray(work.recordId, records),
          eq(work.state, "quarantined"),
          isNull(work.leaseToken),
          eq(work.failureCode, "authority_unavailable"),
          eq(work.acceptedModelBindingGeneration, work.generation),
        ),
      )
      .returning({ id: work.recordId }),
  );
  if (claimed.length !== records.length) throw new Error("Retired Reflection family changed before closure");
  const closed = await executeTypedRecordProductQuery(
    tx,
    productDb
      .update(work)
      .set({
        state: "complete",
        completedGeneration: work.generation,
        ...(requestId === undefined ? {} : {
          lastRecoveryRequestId: requestId,
          lastRecoveryGeneration: work.generation,
        }),
        completionOutcome: "record_lifecycle_obsolete",
        quarantineRound: 0,
        claimGeneration: null,
        leaseToken: null,
        leaseExpiresAt: null,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          inArray(work.recordId, records),
          eq(work.leaseToken, token),
          eq(work.claimGeneration, work.generation),
        ),
      )
      .returning({ id: work.recordId }),
  );
  if (closed.length !== claimed.length) throw new Error("Retired Reflection family lost its closure lease");
  return closed.length;
}

export async function prepareFreshReflectionAssessments(
  tx: RecordProductPostgresExecutor,
  family: readonly AssessmentMember[],
  unsafe: ReadonlySet<string>,
  observedThrough: Date,
) {
  if (family.length < 2 || family.length > 8 || !family.some(settled)) return [];
  const targets = family.filter(lostOutcome);
  if (!targets.length || targets.length + family.filter(settled).length !== family.length) return [];
  if (
    family.some(
      (row) =>
        !row.observed_for_assessment ||
        unsafe.has(row.record_id) ||
        row.stage !== "organization" ||
        row.change_reason !== "created" ||
        row.structural_height !== 0 ||
        row.disposition !== "available" ||
        row.lease_token !== null ||
        row.organizer_proposal_checkpoint !== null ||
        row.manual_recovery_id !== null ||
        row.accepted_model_binding_generation !== row.generation,
    )
  )
    return [];
  const binding = priorServiceBinding(targets[0]!.accepted_model_binding);
  if (
    !binding ||
    family.some((row) => {
      const member = priorServiceBinding(row.accepted_model_binding);
      return (
        !member || member.modelId !== binding.modelId || member.inputCommitment !== binding.inputCommitment
      );
    })
  )
    return [];
  if (targets.some((row) => row.lifecycle !== "current")) return [];
  const charge = await readFreshReflectionPaidCharge(tx, binding, observedThrough);
  if (!charge) return [];
  const observedFamily = family.map((row) => ({
    recordRef: row.record_id,
    generation: row.generation,
    state: row.state,
    reason: (row.completion_outcome ?? row.failure_code)!,
  }));
  const assessments = [];
  for (const row of targets) {
    const fence = await readFreshReflectionAssessmentFence(tx, row.record_id, observedThrough);
    if (!fence || fence.roomId !== charge.roomId) return [];
    assessments.push({
      recordId: row.record_id,
      originalBinding: binding,
      originalState: row.state,
      originalReason: (row.completion_outcome ?? row.failure_code)!,
      observedFamily,
      usageEventId: charge.usageEventId,
      originalCharge: charge.evidence,
      sourceFingerprint: fence.sourceFingerprint,
    });
  }
  return assessments;
}
