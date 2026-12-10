import {
  eq,
  reflectionRecordColdProofCells as proof,
  reflectionRecords as record,
  reflectionRecordSemanticWork as work,
  sql,
  type SQL,
} from "@nautilo/db";

import { SHARED_PROOF_QUEUE_GRACE_SECONDS } from "./cold-authority-proof";
import { recordProductTypedDb } from "./product-postgres";

// Progress parks the same generation for immediate retry before its proof deadline.
// Dispatch consumes this reservation: a later pause at or after the rebased deadline
// cannot reserve another grace period without an intervening productive proof slice.
const retainedProductivePark = sql<boolean>`
  ${record.lifecycle} = 'current' AND ${work.state} IN ('checkpointed','due')
  AND ${work.waitingReason} = 'authority' AND ${work.waitingProofTarget} IS NULL
  AND ${work.nextAttemptAt} = ${work.updatedAt} AND ${work.updatedAt} < ${proof.proofOwnerUntil}`;

export function sharedProofOwnerWithinGrace(now: SQL): SQL<boolean> {
  return sql`${proof.proofOwnerUntil} + ${sql.raw(String(SHARED_PROOF_QUEUE_GRACE_SECONDS))} * interval '1 second' > ${now}`;
}

/** A manifest can reserve scheduling time only for its own runnable generation. */
export function sharedProofOwnerIsLive(now: SQL): SQL<boolean> {
  const withinGrace = sharedProofOwnerWithinGrace(now);
  return sql<boolean>`
    ${proof.generation} = ${work.generation} AND ${record.disposition} = 'available'
    AND ${proof.expiresAt} > ${now}
    AND (
      (${work.state} = 'claimed' AND ${work.claimGeneration} = ${work.generation}
        AND ${work.leaseExpiresAt} > ${now} AND ${withinGrace})
      OR (${work.state} IN ('checkpointed','due') AND ${work.waitingReason} = 'authority'
        AND ${work.nextAttemptAt} <= greatest(${now}, ${proof.proofOwnerUntil}) AND ${withinGrace})
      OR (${retainedProductivePark})
    )`;
}

/** Embed the same eligibility decision in claimNext's parameterized candidate query. */
export const liveSharedProofOwnersSql = recordProductTypedDb
  .select({
    root_record_id: proof.rootRecordId,
    proof_target_key: proof.proofTargetKey,
    owner_stage: sql`${work.stage}`.as("owner_stage"),
    within_grace: sharedProofOwnerWithinGrace(sql.raw("$1::timestamptz")).as("within_grace"),
    parked_at: sql`CASE WHEN ${retainedProductivePark} THEN ${work.updatedAt} END`.as("parked_at"),
    work_version: sql`${work}.xmin`.as("work_version"),
  })
  .from(proof)
  .innerJoin(work, eq(work.recordId, proof.rootRecordId))
  .innerJoin(record, eq(record.recordId, work.recordId))
  .where(sql`${proof.proofTargetKey} IS NOT NULL AND ${sharedProofOwnerIsLive(sql.raw("$1::timestamptz"))}`)
  .toSQL().sql;
