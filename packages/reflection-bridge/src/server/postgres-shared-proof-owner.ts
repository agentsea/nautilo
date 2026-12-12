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

/** A manifest can reserve scheduling time only for its own runnable generation. */
export function sharedProofOwnerIsLive(now: SQL): SQL<boolean> {
  return sql<boolean>`
    ${proof.generation} = ${work.generation} AND ${record.disposition} = 'available'
    AND ${proof.proofOwnerUntil} + ${sql.raw(String(SHARED_PROOF_QUEUE_GRACE_SECONDS))} * interval '1 second' > ${now}
    AND (
      (${work.state} = 'claimed' AND ${work.claimGeneration} = ${work.generation}
        AND ${work.leaseExpiresAt} > ${now})
      OR (${work.state} IN ('checkpointed','due') AND ${work.waitingReason} = 'authority'
        AND ${work.nextAttemptAt} <= greatest(${now}, ${proof.proofOwnerUntil}))
    )`;
}

/** Embed the same eligibility decision in claimNext's parameterized candidate query. */
export const liveSharedProofOwnersSql = recordProductTypedDb
  .select({ root_record_id: proof.rootRecordId, proof_target_key: proof.proofTargetKey })
  .from(proof)
  .innerJoin(work, eq(work.recordId, proof.rootRecordId))
  .innerJoin(record, eq(record.recordId, work.recordId))
  .where(sql`${proof.proofTargetKey} IS NOT NULL AND ${sharedProofOwnerIsLive(sql.raw("$1::timestamptz"))}`)
  .toSQL().sql;
