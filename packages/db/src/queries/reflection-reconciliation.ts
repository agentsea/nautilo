import { eq, sql } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import {
  reflectionRecordAuthorityProjections as projections,
  reflectionRecordAuthorityReconciliations as receipt,
  reflectionRecordPayloadRepresentationHeads as heads,
} from "../schema/reflection-records";

const winner = alias(receipt, "winning_check");
const latest = alias(receipt, "current_check");
const current = alias(projections, "current_audience");
const qb = new QueryBuilder();

// A cutoff cancels a pending or leased check by clearing its deadline and
// recording a mapping conflict. A worker's terminal deferral keeps a deadline.
// Keep both histories intact. Only a completed ordinary check of that exact
// projection can settle the cancelled work, even after later reprojections.
const settledBySuccessor = qb.select({ id: winner.recordId }).from(winner)
  .innerJoin(current, eq(current.recordId, winner.recordId))
  .innerJoin(latest, sql`${latest.recordId} = ${current.recordId}
    AND ${latest.sourceChangeGeneration} = ${current.sourceChangeGeneration}
    AND ${latest.expectedProjectionGeneration} + 1 = ${current.projectionGeneration}`)
  .where(sql`
    ${winner.recordId} = ${receipt.recordId}
    AND ${winner.sourceChangeGeneration} > ${receipt.sourceChangeGeneration}
    AND ${winner.expectedProjectionGeneration} = ${receipt.expectedProjectionGeneration}
    AND ${winner.state} = 'complete' AND ${winner.targetCryptoObjectId} IS NULL
    AND ${winner.formerCryptoObjectId} IS NULL
    AND ${latest.sourceChangeGeneration} >= ${winner.sourceChangeGeneration}
    AND ${latest.expectedProjectionGeneration} >= ${winner.expectedProjectionGeneration}
    AND ${latest.state} = 'complete' AND ${latest.targetCryptoObjectId} IS NULL
    AND ${latest.formerCryptoObjectId} IS NULL
    AND ${current.current} AND ${current.processingState} = 'current'
    AND public.reflection_authority_is_fresh(${current.recordId}, ${current.projectionGeneration})
    AND EXISTS (SELECT 1 FROM ${heads} WHERE ${heads.recordId} = ${winner.recordId} AND ${heads.representation} = 'ordinary')
    AND NOT EXISTS (SELECT 1 FROM ${heads} WHERE ${heads.recordId} = ${winner.recordId} AND ${heads.representation} = 'protected')`);

/** A recovery veto only. This predicate never grants access or settles a receipt. */
export const unsettledReflectionReconciliation = sql<boolean>`(
  ${receipt.state} <> 'complete' AND (
    ${receipt.state} = 'quarantined' AND ${receipt.failureCode} = 'mapping_conflict'
    AND ${receipt.nextAttemptAt} IS NULL AND ${receipt.completedAt} IS NULL
    AND ${receipt.targetCryptoObjectId} IS NULL AND ${receipt.formerCryptoObjectId} IS NULL
    AND EXISTS ${settledBySuccessor}
  ) IS NOT TRUE
)`;

// Existing parameterized worker queries embed this same parameter-free relation.
export const unsettledReflectionReconciliationsSql = qb.select({ recordId: receipt.recordId })
  .from(receipt).where(unsettledReflectionReconciliation).toSQL().sql;
