import { createHash } from "node:crypto";
import { unsettledReflectionReconciliationsSql, and, eq, isNull, users } from "@nautilo/db";
import type { DurableModelExposureDependency } from "@nautilo/reflection/durable";
import { parseMemoryOperationBinding } from "@nautilo/types";
import {
  readFreshReflectionPaidCharge,
  type AssessmentMember,
} from "./fresh-reflection-assessment";
import { executeTypedRecordProductQuery, recordProductTypedDb, type RecordProductPostgresExecutor } from "./product-postgres";
import type { ColdProofSourceReadOptions } from "./postgres-cold-proof-sources";

export type SummaryRecoveryPreview = (
  tx: RecordProductPostgresExecutor,
  recordRef: string,
  generation: number,
) => Promise<string | null>;
export type SummaryRecoveryCheck = (
  tx: RecordProductPostgresExecutor,
  recordRef: string,
  dependencies: readonly DurableModelExposureDependency[] | undefined,
  sourceReadOptions?: ColdProofSourceReadOptions,
) => Promise<string | null>;

function chargeFingerprint(evidence: Record<string, string>) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        Object.entries(evidence).sort(([a], [b]) => a.localeCompare(b)),
      ),
    )
    .digest("hex");
}

export async function prepareSingleSummaryRecovery(
  tx: RecordProductPostgresExecutor,
  family: readonly AssessmentMember[],
  unsafe: ReadonlySet<string>,
  observedThrough: Date,
  preview?: SummaryRecoveryPreview,
) {
  if (
    !preview ||
    family.length !== 2 ||
    family.some(
      (row) =>
        !row.observed_for_assessment ||
        unsafe.has(row.record_id) ||
        row.structural_height < 1 ||
        row.stage !== "organization" ||
        row.change_reason !== "scheduled_review" ||
        row.lifecycle !== "current" ||
        row.disposition !== "available" ||
        row.lease_token !== null ||
        row.manual_recovery_id !== null ||
        row.organizer_proposal_checkpoint !== null ||
        row.accepted_model_binding_generation !== row.generation,
    )
  )
    return null;
  const target = family.find(
    (row) =>
      row.state === "quarantined" &&
      row.completed_generation < row.generation &&
      row.failure_code === "publication_unavailable" &&
      row.failure_detail === "publication_plan_stale" &&
      row.completion_outcome === null,
  );
  const sibling = family.find(
    (row) =>
      row.state === "complete" &&
      row.completed_generation === row.generation &&
      ["completed", "already_covered"].includes(String(row.completion_outcome)),
  );
  if (!target || !sibling) return null;
  const binding = parseMemoryOperationBinding(target.accepted_model_binding);
  const old = parseMemoryOperationBinding(sibling.accepted_model_binding);
  if (
    binding.kind !== "service" ||
    old.kind !== "service" ||
    binding.role !== "memoryReflection" ||
    old.role !== binding.role ||
    old.inputCommitment !== binding.inputCommitment ||
    old.modelId !== binding.modelId
  )
    return null;
  const refs = [target.record_id, sibling.record_id].sort();
  const records = await tx.query(
    `SELECT record_id FROM reflection_records r WHERE record_id=ANY($1::text[])
    AND updated_at <= $2 AND lifecycle='current' AND disposition='available' ORDER BY record_id FOR UPDATE OF r NOWAIT`,
    [refs, observedThrough],
  );
  if (records.length !== 2 || !(await familyClear(tx, refs))) return null;
  const charge = await readFreshReflectionPaidCharge(
    tx,
    binding,
    observedThrough,
  );
  if (!charge) return null;
  const sourceFingerprint = await preview(
    tx,
    target.record_id,
    target.generation + 1,
  );
  if (!sourceFingerprint) return null;
  return {
    recordId: target.record_id,
    siblingId: sibling.record_id,
    siblingGeneration: sibling.generation,
    originalBinding: binding,
    usageEventId: charge.usageEventId,
    chargeFingerprint: chargeFingerprint(charge.evidence),
    sourceFingerprint,
  };
}

async function familyClear(tx: RecordProductPostgresExecutor, refs: string[]) {
  const pending = await tx.query(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM reflection_record_publications WHERE record_id=ANY($1::text[]) AND state<>'complete')
    OR EXISTS (SELECT 1 FROM (${unsettledReflectionReconciliationsSql}) pending WHERE pending.record_id=ANY($1::text[]))
    OR EXISTS (SELECT 1 FROM reflection_record_authority_blocks WHERE record_id=ANY($1::text[]))`,
    [refs],
  );
  return !pending.length;
}

/** Called inside the same serializable compare-and-set that spends the grant. */
export async function verifySingleSummarySpend(
  tx: RecordProductPostgresExecutor,
  recoveryId: string,
  recordRefs: string[],
  dependencies: readonly DurableModelExposureDependency[] | undefined,
  check: SummaryRecoveryCheck | undefined,
  primary: boolean,
  recheckSpent = false,
) {
  const rows = await tx.query<{
    record_id: string;
    sibling_id: string;
    original: string;
    usage_event_id: string;
    charge_fingerprint: string;
    observed_through: Date | string;
    source_fingerprint: string;
    authorized_by: string;
    current_grant: boolean;
  }>(
    `SELECT a.record_id,a.sibling_id,a.original_binding::text AS original,
    a.usage_event_id::text,a.charge_fingerprint,a.observed_through,a.source_fingerprint,a.authorized_by,
    (w.manual_recovery_id=a.recovery_id AND w.generation=a.source_generation+1 AND w.manual_recovery_source_generation=a.source_generation
    AND w.manual_recovery_authorized_by=a.authorized_by AND w.manual_recovery_authorized_at=a.authorized_at
    AND w.manual_recovery_observed_through=a.observed_through AND w.manual_recovery_service_model_id=a.service_model_id
    AND w.accepted_model_binding->>'kind'='service' AND w.accepted_model_binding->>'role'='memoryReflection'
    AND w.accepted_model_binding->>'modelId'=a.service_model_id
    AND w.accepted_model_binding->>'inputCommitment'<>a.original_binding->>'inputCommitment'
    AND (w.manual_recovery_spent_at IS NOT NULL)=$3::boolean
    AND w.change_reason='scheduled_review' AND w.stage='organization' AND w.organizer_proposal_checkpoint IS NULL
    AND EXISTS (SELECT 1 FROM users u WHERE u.id=a.authorized_by AND u.disabled_at IS NULL)
    AND EXISTS (SELECT 1 FROM reflection_record_semantic_work s JOIN reflection_records r USING(record_id)
      WHERE s.record_id=a.sibling_id AND s.generation=a.sibling_generation AND s.completed_generation=s.generation
      AND s.state='complete' AND s.completion_outcome IN ('completed','already_covered') AND s.accepted_model_binding=a.original_binding
      AND s.accepted_model_binding_generation=s.generation AND s.lease_token IS NULL AND s.manual_recovery_id IS NULL
      AND r.lifecycle='current' AND r.disposition='available')) IS TRUE AS current_grant
    FROM reflection_summary_recoveries a JOIN reflection_record_semantic_work w USING(record_id)
    WHERE a.recovery_id=$1 OR (a.record_id=ANY($2::text[]) AND a.source_generation=w.generation-1)`,
    [recoveryId, recordRefs, recheckSpent],
  );
  if (!rows.length) return !recheckSpent;
  const row = rows[0]!;
  if (
    !primary ||
    !check ||
    rows.length !== 1 ||
    recordRefs.length !== 1 ||
    row.record_id !== recordRefs[0] ||
    !row.current_grant ||
    !(await familyClear(tx, [row.record_id, row.sibling_id]))
  )
    return false;
  const old = parseMemoryOperationBinding(JSON.parse(row.original));
  if (old.kind !== "service") return false;
  const charge = await readFreshReflectionPaidCharge(
    tx,
    old,
    new Date(row.observed_through),
  );
  if (
    charge?.usageEventId !== row.usage_event_id ||
    chargeFingerprint(charge.evidence) !== row.charge_fingerprint ||
    (await check(tx, row.record_id, dependencies, recheckSpent ? { lockSourceRows: true } : undefined))
      !== row.source_fingerprint
  )
    return false;
  if (recheckSpent) {
    const authorizer = await executeTypedRecordProductQuery(tx,
      recordProductTypedDb.select({ id: users.id }).from(users)
        .where(and(eq(users.id, row.authorized_by), isNull(users.disabledAt))).for("share"));
    return authorizer.length === 1;
  }
  await tx.query(
    "SELECT set_config('nautilo.verified_summary_recovery',$1,true)",
    [recoveryId],
  );
  return true;
}
