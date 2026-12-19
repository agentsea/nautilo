import { unsettledReflectionReconciliationsSql } from "@nautilo/db";
import { DurableSleepOrganizationUnavailableError, type DurableSleepClaim } from "@nautilo/reflection";
import { parseMemoryOperationBinding } from "@nautilo/types";
import { readFreshReflectionAssessmentFence, readFreshReflectionPaidCharge } from "./fresh-reflection-assessment";
import type { RecordProductPostgresExecutor } from "./product-postgres";

/** The mutable work row cannot substitute its generation, grant, author, payer
 * or target for the immutable operation approved at the click. */
export async function checkFreshReflectionClaim(
  tx: RecordProductPostgresExecutor,
  claim: DurableSleepClaim,
  now: Date,
): Promise<boolean> {
  const [row] = await tx.query<{
    recovery_id: string; observed_through: Date | string; source_fingerprint: string;
    old_binding: string; usage_event_id: string; charge: string;
    current_grant: boolean;
  }>(`SELECT assessment.recovery_id, assessment.observed_through, assessment.source_fingerprint,
      assessment.original_binding::text AS old_binding, assessment.usage_event_id::text, assessment.original_charge::text AS charge,
      (work.record_id = assessment.record_id AND work.manual_recovery_id = assessment.recovery_id
       AND work.manual_recovery_authorized_by = assessment.authorized_by
       AND EXISTS (SELECT 1 FROM users u WHERE u.id = assessment.authorized_by AND u.disabled_at IS NULL)
       AND work.manual_recovery_authorized_at = assessment.authorized_at
       AND work.manual_recovery_observed_through = assessment.observed_through
       AND work.manual_recovery_source_generation = assessment.source_generation
       AND work.manual_recovery_spent_at IS NULL AND work.accepted_model_binding IS NULL
       AND work.organizer_proposal_checkpoint IS NULL AND work.change_reason = 'created'
       AND work.generation = assessment.fresh_generation AND work.claim_generation = work.generation
       AND work.lease_token = $3 AND work.state = 'claimed' AND work.lease_expires_at > $4
       AND work.stage = $5 AND work.change_reason = $6
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(assessment.observed_family) member
         WHERE EXISTS (SELECT 1 FROM reflection_record_publications p WHERE p.record_id = member->>'recordRef' AND p.state <> 'complete')
            OR EXISTS (SELECT 1 FROM (${unsettledReflectionReconciliationsSql}) a WHERE a.record_id = member->>'recordRef'))) IS TRUE AS current_grant
    FROM reflection_record_fresh_assessments assessment
    JOIN reflection_record_semantic_work work ON work.record_id = assessment.record_id
    WHERE assessment.record_id = $1 AND assessment.fresh_generation = $2`, [
    claim.recordRef, claim.generation, claim.leaseToken, now, claim.stage, claim.changeReason,
  ]);
  if (!row || !row.current_grant || row.recovery_id !== claim.freshAssessmentId
    || claim.operatorAuthorizedAttempt === true || claim.logicalObjectRef !== claim.recordRef) {
    throw new DurableSleepOrganizationUnavailableError();
  }
  const original = parseMemoryOperationBinding(JSON.parse(row.old_binding));
  if (original.kind !== "service") throw new DurableSleepOrganizationUnavailableError();
  const charge = await readFreshReflectionPaidCharge(tx, original, new Date(row.observed_through));
  const expected = JSON.parse(row.charge) as Record<string,string>;
  if (!charge || charge.usageEventId !== row.usage_event_id
    || Object.keys(charge.evidence).length !== Object.keys(expected).length
    || Object.entries(charge.evidence).some(([key,value]) => expected[key] !== value)) {
    throw new DurableSleepOrganizationUnavailableError();
  }
  const fence = await readFreshReflectionAssessmentFence(tx, claim.recordRef, new Date(row.observed_through));
  if (!fence || fence.sourceFingerprint !== row.source_fingerprint) throw new DurableSleepOrganizationUnavailableError();
  return fence.covered;
}
