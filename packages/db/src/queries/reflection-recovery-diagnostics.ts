import { and, asc, count, eq, gt, gte, isNull, lte, ne, not, notExists, exists, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { parseMemoryOperationBinding, type MemoryOperationBinding } from "@nautilo/types";
import { getSharedDirectDb, type DirectDatabase } from "../config/direct-database";
import { unsettledReflectionReconciliation } from "./reflection-reconciliation";
import { llmUsageEvents } from "../schema/llm-usage";
import {
  reflectionRecordAuthorityReconciliations, reflectionRecordPublications, reflectionRecords, reflectionRecordSemanticWork,
} from "../schema/reflection-records";

type ServiceBinding = Extract<MemoryOperationBinding, { kind: "service" }>;
type QueryDb = Pick<DirectDatabase, "select">;
type AcceptedBinding = (typeof reflectionRecordSemanticWork.$inferSelect)["acceptedModelBinding"];
const HELD_RECORD_PAGE_SIZE = 100;

export type ReflectionRecoveryDiagnostics = Readonly<{
  providerSucceededResultMissing: number;
  providerOutcomeUnknown: number;
  resumedFromSavedProposal: number;
  quarantinedByReason: {
    invalidSelection: number;
    embeddingUnavailable: number;
    missingAuthority: number;
    stalePlan: number;
    unavailableSource: number;
    capacity: number;
    journalCapacity: number;
    unknown: number;
  };
}>;

/** Reporting only. Keep retired members in the paid operation's recovery family. */
export function retiredReflectionProviderOutcomeSql() {
  const qb = new QueryBuilder();
  const work = reflectionRecordSemanticWork;
  const publication = reflectionRecordPublications;
  const reconciliation = reflectionRecordAuthorityReconciliations;
  return sql<boolean>`(${and(
    eq(work.state, "complete"),
    eq(work.completionOutcome, "provider_outcome_unknown"),
    eq(work.completedGeneration, work.generation),
    isNull(work.leaseToken),
    isNull(work.organizerProposalCheckpoint),
    exists(qb.select({ id: reflectionRecords.recordId }).from(reflectionRecords).where(and(
      eq(reflectionRecords.recordId, work.recordId), eq(reflectionRecords.lifecycle, "sunset"),
    ))),
    notExists(qb.select({ id: publication.recordId }).from(publication).where(and(
      eq(publication.recordId, work.recordId), ne(publication.state, "complete"),
    ))),
    notExists(qb.select({ id: reconciliation.recordId }).from(reconciliation).where(and(
      eq(reconciliation.recordId, work.recordId), unsettledReflectionReconciliation,
    ))),
  )}) is true`;
}

function serviceBinding(value: unknown): ServiceBinding | null {
  try {
    const binding = parseMemoryOperationBinding(value);
    return binding.kind === "service" && binding.role === "memoryReflection" ? binding : null;
  } catch {
    return null;
  }
}

type SettledAttempt = Pick<typeof llmUsageEvents.$inferSelect,
  "model" | "providerRequestId" | "attemptOutcome">;

function isExactSettledSuccess(row: SettledAttempt, modelId: string): boolean {
  return row.model === modelId
    && row.providerRequestId !== null
    && row.providerRequestId.length > 0
    && row.attemptOutcome === "succeeded";
}

export function classifyReflectionHeldProviderEvidence(
  rows: readonly SettledAttempt[],
  modelId: string,
): "provider_succeeded_result_missing" | "provider_outcome_unknown" {
  return rows.length > 0 && rows.every(row => isExactSettledSuccess(row, modelId))
    ? "provider_succeeded_result_missing"
    : "provider_outcome_unknown";
}

export function classifyReflectionHeldProviderAggregate(
  total: number,
  exactSettledSuccesses: number,
): "provider_succeeded_result_missing" | "provider_outcome_unknown" {
  return total > 0 && exactSettledSuccesses === total
    ? "provider_succeeded_result_missing"
    : "provider_outcome_unknown";
}

function diagnosticCount(value: number | string | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * Content-free diagnostics only. A terminal hold is result-missing only when
 * every wire for its immutable operation is a fully settled success; any
 * absent or ambiguous evidence remains unknown. This grants no replay or
 * publication authority.
 */
export async function readReflectionRecoveryDiagnostics(
  input: Readonly<{
    since: Date;
    until: Date;
    operationIds(binding: ServiceBinding): readonly string[];
  }>,
  db: QueryDb = getSharedDirectDb(),
): Promise<ReflectionRecoveryDiagnostics> {
  let unproven = 0;
  let providerSucceededResultMissing = 0;
  let afterRecordId: string | null = null;
  while (true) {
    const held: Array<{ recordId: string; binding: AcceptedBinding }> = await db.select({
      recordId: reflectionRecordSemanticWork.recordId,
      binding: reflectionRecordSemanticWork.acceptedModelBinding,
    }).from(reflectionRecordSemanticWork).where(and(
      eq(reflectionRecordSemanticWork.state, "complete"),
      not(retiredReflectionProviderOutcomeSql()),
      eq(reflectionRecordSemanticWork.completionOutcome, "provider_outcome_unknown"),
      eq(reflectionRecordSemanticWork.acceptedModelBindingGeneration, reflectionRecordSemanticWork.generation),
      afterRecordId === null ? undefined : gt(reflectionRecordSemanticWork.recordId, afterRecordId),
    )).orderBy(asc(reflectionRecordSemanticWork.recordId))
      .limit(HELD_RECORD_PAGE_SIZE);
    const familyByBinding = new Map<string, { binding: ServiceBinding; count: number }>();
    for (const row of held) {
      const binding = serviceBinding(row.binding);
      if (binding === null) {
        unproven += 1;
        continue;
      }
      const key = JSON.stringify(binding);
      const family = familyByBinding.get(key) ?? { binding, count: 0 };
      family.count += 1;
      familyByBinding.set(key, family);
    }
    const families = [...familyByBinding.values()].map((family, index) => ({
      ...family,
      key: String(index),
      operationIds: [...new Set(input.operationIds(family.binding))],
    }));
    const evidenceFamilyKeys: string[] = [];
    const evidenceOperationIds: string[] = [];
    const evidenceModelIds: string[] = [];
    for (const family of families) {
      for (const operationId of family.operationIds) {
        evidenceFamilyKeys.push(family.key);
        evidenceOperationIds.push(operationId);
        evidenceModelIds.push(family.binding.modelId);
      }
    }
    const evidenceByFamily = new Map<string, { total: number; exactSettledSuccesses: number }>();
    if (evidenceOperationIds.length > 0) {
      const evidenceMap = sql`unnest(
        ${sql.param(evidenceFamilyKeys)}::text[],
        ${sql.param(evidenceOperationIds)}::text[],
        ${sql.param(evidenceModelIds)}::text[]
      ) AS reflection_evidence(family_key, operation_id, model_id)`;
      const familyKey = sql<string>`reflection_evidence.family_key`;
      const evidence = await db.select({
        familyKey,
        total: count(),
        exactSettledSuccesses: sql<number>`count(*) filter (where
          ${llmUsageEvents.model} = reflection_evidence.model_id
          AND ${llmUsageEvents.providerRequestId} IS NOT NULL
          AND ${llmUsageEvents.providerRequestId} <> ''
          AND ${llmUsageEvents.attemptOutcome} = 'succeeded'
        )`.mapWith(Number),
      }).from(llmUsageEvents).innerJoin(evidenceMap, and(
        eq(llmUsageEvents.callType, "room_reflection"),
        sql`${llmUsageEvents.metadata}->>'operationId' = reflection_evidence.operation_id`,
      )).groupBy(familyKey);
      for (const row of evidence) {
        evidenceByFamily.set(row.familyKey, {
          total: diagnosticCount(row.total),
          exactSettledSuccesses: diagnosticCount(row.exactSettledSuccesses),
        });
      }
    }
    for (const family of families) {
      const operationIds = family.operationIds;
      if (operationIds.length === 0) {
        unproven += family.count;
        continue;
      }
      const evidence = evidenceByFamily.get(family.key);
      const classification = classifyReflectionHeldProviderAggregate(
        evidence?.total ?? 0,
        evidence?.exactSettledSuccesses ?? 0,
      );
      if (classification === "provider_succeeded_result_missing") {
        providerSucceededResultMissing += family.count;
      } else {
        unproven += family.count;
      }
    }
    if (held.length < HELD_RECORD_PAGE_SIZE) break;
    const cursor = held.at(-1)?.recordId;
    if (cursor === undefined) break;
    afterRecordId = cursor;
  }

  const [resume] = await db.select({
    count: count(),
  }).from(reflectionRecordSemanticWork).where(and(
    gte(reflectionRecordSemanticWork.organizerProposalResumedAt, input.since),
    lte(reflectionRecordSemanticWork.organizerProposalResumedAt, input.until),
    or(
      isNull(reflectionRecordSemanticWork.completionOutcome),
      ne(reflectionRecordSemanticWork.completionOutcome, "provider_outcome_unknown"),
    ),
  ));

  const work = reflectionRecordSemanticWork;
  const [reasons] = await db.select({
    invalidSelection: sql<number>`count(*) filter (where ${and(
      eq(work.failureCode, "candidate_unavailable"),
      eq(work.failureDetail, "candidate_selection_invalid"),
    )})`.mapWith(Number),
    embeddingUnavailable: sql<number>`count(*) filter (where ${and(
      eq(work.stage, "search_projection"), eq(work.failureCode, "embedding_unavailable"),
    )})`.mapWith(Number),
    missingAuthority: sql<number>`count(*) filter (where ${eq(work.failureCode, "authority_unavailable")})`.mapWith(Number),
    stalePlan: sql<number>`count(*) filter (where ${and(
      eq(work.failureCode, "publication_unavailable"),
      eq(work.failureDetail, "publication_plan_stale"),
    )})`.mapWith(Number),
    unavailableSource: sql<number>`count(*) filter (where ${and(
      eq(work.failureCode, "publication_unavailable"),
      eq(work.failureDetail, "publication_source_unavailable"),
    )})`.mapWith(Number),
    capacity: sql<number>`count(*) filter (where ${eq(
      work.failureDetail,
      "publication_budget_exhausted",
    )})`.mapWith(Number),
    journalCapacity: sql<number>`count(*) filter (where ${and(
      eq(work.stage, "organization"), eq(work.changeReason, "dependency_lost"),
      eq(work.failureCode, "candidate_unavailable"), eq(work.failureDetail, "candidate_topology_capacity_exceeded"),
      sql`${work.recoverAfter} = 'infinity'::timestamptz`,
    )})`.mapWith(Number),
    unknown: sql<number>`count(*) filter (where ${eq(
      work.failureCode,
      "unexpected_failure",
    )})`.mapWith(Number),
  }).from(work).where(eq(work.state, "quarantined"));
  const quarantinedByReason = {
    invalidSelection: diagnosticCount(reasons?.invalidSelection),
    embeddingUnavailable: diagnosticCount(reasons?.embeddingUnavailable),
    missingAuthority: diagnosticCount(reasons?.missingAuthority),
    stalePlan: diagnosticCount(reasons?.stalePlan),
    unavailableSource: diagnosticCount(reasons?.unavailableSource),
    capacity: diagnosticCount(reasons?.capacity),
    journalCapacity: diagnosticCount(reasons?.journalCapacity),
    unknown: diagnosticCount(reasons?.unknown),
  };
  return {
    providerSucceededResultMissing,
    providerOutcomeUnknown: unproven,
    quarantinedByReason,
    resumedFromSavedProposal: diagnosticCount(resume?.count),
  };
}

/** Current causes that have a positive, content-free observation. These counts
 * are lower bounds when more held records or source coordinates exist. */
export type ReflectionAssessmentReasons = Readonly<{
  disabledSourceOwner: number;
  incompleteSourceExposure: number;
  requiresOrganizer: number;
  staleAfterDependencyLoss: number;
  limited: boolean;
}>;

export async function readReflectionAssessmentReasons(
  db: Pick<DirectDatabase, "execute"> = getSharedDirectDb(),
): Promise<ReflectionAssessmentReasons> {
  // The partial work index bounds the seed scan before any joins. Examine up to
  // 32 current native Records and their first 32 source IDs.
  // No transcript contents, embedding vectors or provider ledger scan.
  const [row] = await db.execute<ReflectionAssessmentReasons & Record<string, unknown>>(sql`
    WITH seed AS MATERIALIZED (
      SELECT record_id,generation,manual_recovery_id,state,failure_code,failure_detail,recover_after
      FROM reflection_record_semantic_work w
      WHERE w.stage='organization' AND w.change_reason='created' AND w.lease_token IS NULL
        AND w.organizer_proposal_checkpoint IS NULL AND (
          (w.accepted_model_binding->>'kind'='service' AND (
            (w.state='quarantined' AND w.failure_code='authority_unavailable')
            OR (w.state='complete' AND w.completed_generation=w.generation
              AND w.completion_outcome='provider_outcome_unknown')))
          OR (w.manual_recovery_id IS NOT NULL AND w.state='quarantined'))
      ORDER BY w.record_id LIMIT 129
    ), candidates AS MATERIALIZED (
      SELECT w.record_id,e.room_id,e.source_message_ids,
        (w.failure_code='publication_unavailable' AND w.failure_detail='assessment_requires_organizer'
          AND w.recover_after='infinity'::timestamptz AND a.recovery_id IS NOT NULL) IS TRUE AS needs_organizer
      FROM (SELECT * FROM seed ORDER BY record_id LIMIT 128) w
      JOIN reflection_records r ON r.record_id=w.record_id AND r.lifecycle='current'
        AND r.disposition='available' AND r.structural_height=0
      JOIN room_events e ON e.record_id=w.record_id AND e.id::text=w.record_id AND e.status='active'
        AND e.projection_kind='native' AND e.native_attached_at IS NOT NULL AND e.crypto_object_id IS NULL
      LEFT JOIN reflection_record_fresh_assessments a ON a.recovery_id=w.manual_recovery_id
        AND a.record_id=w.record_id AND a.fresh_generation=w.generation
      WHERE w.manual_recovery_id IS NULL OR a.recovery_id IS NOT NULL
      ORDER BY w.record_id LIMIT 33
    ), examined AS MATERIALIZED (SELECT * FROM candidates ORDER BY record_id LIMIT 32),
    reasons AS (
      SELECT e.record_id,e.needs_organizer,
        coalesce(bool_or(u.disabled_at IS NOT NULL),false) AS disabled,
        coalesce(bool_or(s.id IS NOT NULL AND m.role IN ('assistant','tool')
          AND (m.metadata #>> '{nautilo_memory_model_exposure,status}'='incomplete'
            OR NOT coalesce(m.metadata ? 'nautilo_memory_model_exposure',false))),false) AS incomplete,
        coalesce(bool_or(src.id IS NULL OR m.id IS NULL OR s.id IS NULL OR u.id IS NULL),false) AS missing
      FROM examined e
      LEFT JOIN LATERAL unnest(e.source_message_ids[1:32]) src(id) ON true
      LEFT JOIN session_messages m ON m.id=src.id
      LEFT JOIN sessions s ON s.id=m.session_id AND s.room_id=e.room_id
      LEFT JOIN users u ON u.id=s.owner_id
      GROUP BY e.record_id,e.needs_organizer
    )
    SELECT count(*) FILTER (WHERE disabled)::integer AS "disabledSourceOwner",
      count(*) FILTER (WHERE NOT disabled AND incomplete)::integer AS "incompleteSourceExposure",
      count(*) FILTER (WHERE NOT disabled AND NOT incomplete AND needs_organizer)::integer AS "requiresOrganizer",
      (SELECT count(*)::integer FROM reflection_record_semantic_work w
        JOIN reflection_records r ON r.record_id=w.record_id AND r.lifecycle='stale'
        WHERE w.state='complete' AND w.completed_generation=w.generation
          AND w.completion_outcome='provider_outcome_unknown'
          AND w.stage='organization' AND w.change_reason='dependency_lost') AS "staleAfterDependencyLoss",
      ((SELECT count(*) FROM seed)>128 OR (SELECT count(*) FROM candidates)>32 OR EXISTS (SELECT 1 FROM examined WHERE cardinality(source_message_ids)>32)
        OR coalesce(bool_or(missing),false)) AS limited
    FROM reasons
  `);
  if (!row) throw new Error("Reflection assessment reasons unavailable");
  return row;
}
