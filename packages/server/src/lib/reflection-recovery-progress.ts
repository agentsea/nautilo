import {
  and, eq, ne, notExists, sql, reflectionRecords as record, reflectionRecordAuthorityBlocks as block,
  reflectionRecordAuthorityClosure as closure, reflectionRecordAuthorityDependencies as edge, reflectionRecordFreshAssessments as assessment,
  reflectionRecordAuthorityProjections as projection, reflectionRecordSemanticWork as work,
  REFLECTION_FRESH_ASSESSMENT_PARKED_AT, type DirectDatabase,
} from "@nautilo/db";
import type { MemoryRecoveryRun } from "@nautilo/types";

// These coordinates describe only the last request to admit each exact work
// generation. They must never be read by spend, audience, or claim admission.
export async function reflectionExecution(db: Pick<DirectDatabase, "select" | "selectDistinct">, requestId: string, observedThrough: Date,
  total: number): Promise<MemoryRecoveryRun["reflectionExecution"]> {
  const own = eq(work.lastRecoveryRequestId, requestId);
  const exact = eq(work.lastRecoveryGeneration, work.generation);
  const unknown = sql`${work.state} = 'complete' AND ${work.completionOutcome} = 'provider_outcome_unknown'`;
  const done = sql`NOT (${unknown}) AND ${work.state} = 'complete' AND ${work.completedGeneration} = ${work.generation}`;
  const wake = sql`coalesce(${work.nextAttemptAt}, ${work.recoverAfter})`;
  // Older workers skip this date. Current workers can claim an exact fresh
  // assessment or a narrowed question immediately, even from quarantine.
  const parkedAt = sql`${REFLECTION_FRESH_ASSESSMENT_PARKED_AT}::timestamptz`;
  const runnablePark = sql`(${wake} = ${parkedAt} AND
    (${assessment.recoveryId} IS NOT NULL OR ${work.narrowedOrganizerQuestion} IS NOT NULL))`;
  const held = sql`((${unknown}) OR ${work.waitingReason} IS NOT DISTINCT FROM 'source_owner_disabled'
    OR (${wake} >= ${parkedAt} AND NOT ${runnablePark}))`;
  // The scheduler pauses model and embedding waits without consuming an attempt.
  const retry = sql`(${work.state} in ('deferred','quarantined')
    OR (${work.state} in ('due','checkpointed') AND ${work.waitingReason} = 'provider'))
    AND ${wake} > statement_timestamp()
    AND ${wake} < ${parkedAt} AND NOT (${held})`;
  const jobs = db.select({
    tracked: sql<number>`count(*)::int`.as("tracked"),
    replaced: sql<number>`count(*) filter (where not (${exact}))::int`.as("replaced"),
    completed: sql<number>`count(*) filter (where ${exact} and ${done})::int`.as("completed"),
    lastDone: sql<string | null>`max(${work.completedAt}) filter (where ${exact} and ${done})`.as("last_done"),
    held: sql<number>`count(*) filter (where ${exact} and ${held})::int`.as("held"),
    waiting: sql<number>`count(*) filter (where ${exact} and ${work.waitingReason} = 'authority'
      and ${work.state} in ('due','checkpointed') and not (${held}))::int`.as("waiting"),
    retryScheduled: sql<number>`count(*) filter (where ${exact} and ${retry})::int`.as("retry_scheduled"),
    nextRetryAt: sql<string | null>`min(${wake}) filter (where ${exact} and ${retry})`.as("next_retry_at"),
  }).from(work).leftJoin(assessment, and(
    eq(assessment.recoveryId, work.manualRecoveryId), eq(assessment.recordId, work.recordId),
    eq(assessment.freshGeneration, work.generation),
  )).where(own).as("jobs");
  // Deduplicate before checking permission cutoffs. A shared input counts
  // once, even if every queued summary needs it. No content is opened.
  const inputs = db.selectDistinct({ id: edge.dependencyRecordId }).from(work)
    .innerJoin(edge, eq(edge.recordId, work.recordId)).where(and(own, exact)).as("inputs");
  const ready = and(eq(projection.recordId, record.recordId), eq(projection.current, true),
    eq(projection.processingState, "current"), eq(record.disposition, "available"), ne(record.lifecycle, "sunset"),
    sql`public.reflection_authority_is_fresh(${projection.recordId}, ${projection.projectionGeneration})`,
    notExists(db.select({ id: block.recordId }).from(block).where(eq(block.recordId, projection.recordId))),
    notExists(db.select({ id: closure.recordId }).from(closure)
      .innerJoin(block, eq(block.terminalLeafHandle, closure.terminalLeafHandle))
      .where(and(eq(closure.recordId, projection.recordId),
        eq(closure.closureGeneration, projection.projectionGeneration)))));
  const evidence = db.select({
    requiredInputs: sql<number>`count(*)::int`.as("required_inputs"),
    readyInputs: sql<number>`count(${projection.recordId})::int`.as("ready_inputs"),
    lastReady: sql<string | null>`max(${projection.computedAt}) filter (where ${projection.computedAt} >= ${observedThrough.toISOString()}::timestamptz)`.as("last_ready"),
  }).from(inputs).leftJoin(record, eq(record.recordId, inputs.id)).leftJoin(projection, ready).as("evidence");
  const [result] = await db.select().from(jobs).crossJoin(evidence);
  // A legacy receipt, concurrent admission or missing work is not evidence
  // of success. Do not present a partial denominator as the full request.
  if (!result || result.jobs.tracked !== total) return undefined;
  const { tracked, lastDone, nextRetryAt, ...counts } = result.jobs;
  const { lastReady, ...support } = result.evidence;
  const dates = [lastDone, lastReady].flatMap(value => value ? [new Date(value).getTime()] : []);
  return { total: tracked, ...counts, ...support,
    nextRetryAt: nextRetryAt ? new Date(nextRetryAt).toISOString() : null,
    lastProgressAt: dates.length ? new Date(Math.max(...dates)).toISOString() : null };
}
