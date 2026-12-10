import { prepareSingleSummaryRecovery, verifySingleSummarySpend, type SummaryRecoveryCheck, type SummaryRecoveryPreview } from "./single-summary-recovery";
import { liveSharedProofOwnersSql } from "./postgres-shared-proof-owner";
import { checkFreshReflectionClaim } from "./fresh-reflection-assessment-claim";
import { createHmac, randomUUID } from "node:crypto";
import { closeSettledSunsetQuarantines, prepareFreshReflectionAssessments } from "./fresh-reflection-assessment";

import {
  alias,
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  reflectionRecordDependencies,
  reflectionRecordAuthorityDependencies,
  reflectionRecordAuthorityReconciliations,
  reflectionRecordDependencyChangeRepairs,
  reflectionRecordPayloadRepresentationHeads,
  reflectionRecordPublications,
  reflectionRecordSemanticWork,
  reflectionRecordSemanticWorkAdmissions,
  reflectionRecordFreshAssessments,
  reflectionSummaryRecoveries,
  REFLECTION_FRESH_ASSESSMENT_PARKED_AT,
  reflectionRecordSearchProjections,
  reflectionRecordSourceChangeRepairs,
  reflectionRecordSourceDependencyIndex,
  reflectionRecords,
  reflectionManualRecoveryBindingKeySql,
  reflectionManualRecoveryFamilyKeySql,
  reflectionRecordSuccessors,
  roomEvents,
  sql,
} from "@nautilo/db";
import type {
  DurableSleepClaim,
  DurableSleepClaimOptions,
  DurableSleepClaimResult,
  DurableParentConflictResolutionResult,
  DurableSleepDeferralResult,
  DurableSleepLeaseResult,
  DurableSleepSettlementResult,
  DurableSleepStage,
  DurableSleepWorkPort,
} from "@nautilo/reflection";
import {
  DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1,
  DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_VERSION,
  DURABLE_SLEEP_WORK_INTENT_POLICY_V1,
  DurableSleepOrganizationUnavailableError,
} from "@nautilo/reflection";
import type {
  DurableModelExposureDependency,
  DurableRecordPublication,
  DurableSourceDependency,
} from "@nautilo/reflection/durable";
import {
  parseMemoryOperationBinding,
  type MemoryOperationBinding,
} from "@nautilo/types";

import {
  assertVerifiedRecordProductPostgresHandle,
  executeTypedRecordProductQuery,
  recordProductTypedDb,
  type RecordProductPostgresExecutor,
  type RecordProductPostgresHandle,
  type RecordProductPostgresRow,
} from "./product-postgres";

const MAXIMUM_ATTEMPTS = 8;
const DEFAULT_LEASE_MILLISECONDS = 2 * 60 * 1_000;
const DEFAULT_RETRY_MILLISECONDS = 15 * 1_000;
const MAXIMUM_REPAIR_PAGE = 256;
// A scheduling hint may read two ordinary 256-edge proof pages per direction.
// Larger degrees continue through normal queue service and canonical proof.
const PREREQUISITE_HINT_EDGE_LIMIT = 512;
const COMMITMENT_BYTES = 32;
const MAXIMUM_DATE_EPOCH_MILLISECONDS = 8_640_000_000_000_000;
// An old scheduler must pass a parked assessment and continue serving ordinary
// work. Only upgraded schedulers recognize this date paired with its exact grant.
const PARKED_FRESH_ASSESSMENT = `(work.manual_recovery_id IS NOT NULL
  AND ((work.state IN ('due','checkpointed','deferred') AND work.next_attempt_at='${REFLECTION_FRESH_ASSESSMENT_PARKED_AT}'::timestamptz)
    OR (work.state='quarantined' AND work.recover_after='${REFLECTION_FRESH_ASSESSMENT_PARKED_AT}'::timestamptz))
  AND EXISTS (SELECT 1 FROM reflection_record_fresh_assessments assessment
    WHERE assessment.recovery_id=work.manual_recovery_id AND assessment.record_id=work.record_id
      AND assessment.fresh_generation=work.generation))`;
const PARKED_NARROWED_QUESTION = `(work.narrowed_organizer_question IS NOT NULL AND
  (work.next_attempt_at='${REFLECTION_FRESH_ASSESSMENT_PARKED_AT}'::timestamptz
    OR work.recover_after='${REFLECTION_FRESH_ASSESSMENT_PARKED_AT}'::timestamptz))`;
const encoder = new TextEncoder();
const freeAssessmentWork = sql<boolean>`CASE WHEN ${reflectionRecordSemanticWork.manualRecoveryId} IS NULL THEN FALSE ELSE EXISTS (
  SELECT 1 FROM reflection_record_fresh_assessments a WHERE a.record_id = ${reflectionRecordSemanticWork.recordId}
    AND a.fresh_generation = ${reflectionRecordSemanticWork.generation}) END`;
const settlementParentRecords = alias(reflectionRecords, "settlement_parent");

const SEMANTIC_STAGE_RANK: Readonly<Record<DurableSleepStage, number>> =
  Object.freeze({
    authority_projection: 0,
    search_projection: 1,
    organization: 2,
  });

type RepresentationAdmission = NonNullable<
  DurableSleepClaimOptions["representationAdmission"]
>;

function assertRepresentationAdmission(
  admission: RepresentationAdmission,
): void {
  if (
    !["any", "without_protected_head", "none"].includes(admission.ordinary)
    || !["authority_projection", "organization", "none"].includes(admission.protected)
    || (
      admission.ordinary === "any"
      && admission.protected !== "none"
    )
  ) {
    throw new TypeError("Invalid semantic work representation admission");
  }
}

type SemanticChangeReason = DurableSleepClaim["changeReason"];

export interface RecordSemanticCommitmentPort {
  modelBinding(input: Readonly<{
    binding: MemoryOperationBinding;
  }>): Uint8Array;
  manualRecovery(input: Readonly<{
    recordRef: string;
    sourceGeneration: number;
    recoveryId: string;
    authorizedBy: string;
    observedThrough: Date;
  }>): Uint8Array;
  sourceDependency(input: Pick<
    DurableSourceDependency,
    "sourceKind" | "logicalSourceRef"
  >): Uint8Array;
  sourceChange(input: Readonly<{
    sourceKind: string;
    logicalSourceRef: string;
    changeRef: string;
  }>): Uint8Array;
  recordChange(input: Readonly<{
    recordRef: string;
    changeRef: string;
  }>): Uint8Array;
  publication(input: Readonly<{
    publication: DurableRecordPublication;
  }>): Uint8Array;
  enqueue(input: Readonly<{
    logicalObjectRef: string;
    generation: number;
    recordRef: string;
    changeReason: SemanticChangeReason;
  }>): Uint8Array;
  bootstrap(input: Readonly<{
    recordRef: string;
    processingGeneration: number;
  }>): Uint8Array;
  promotionBootstrap(input: Readonly<{
    recordRef: string;
    processingGeneration: number;
  }>): Uint8Array;
  candidatePolicyRecovery(input: Readonly<{
    recordRef: string;
    processingGeneration: number;
    policyVersion: string;
  }>): Uint8Array;
  projectionRefresh(input: Readonly<{
    recordRef: string;
    processingGeneration: number;
    completedWorkGeneration: number;
    policyVersion: string;
  }>): Uint8Array;
  parentConflict(input: Readonly<{
    childRecordRef: string;
    parents: readonly Readonly<{
      recordRef: string;
      processingGeneration: number;
    }>[];
  }>): Uint8Array;
  parentConflictRebuild(input: Readonly<{
    childRecordRef: string;
    supportRecordRef: string;
    parents: readonly Readonly<{
      recordRef: string;
      processingGeneration: number;
    }>[];
  }>): Uint8Array;
}

// A sunset is irreversible. The leased settlement step can close an unpaid
// quarantine from metadata alone, without waiting for its retry deadline.
// Both queries below bind the same work and record aliases.
const SETTLE_RETIRED_QUARANTINE = `(
  record.lifecycle = 'sunset'
  AND work.failure_code IN ('candidate_unavailable', 'authority_unavailable')
  AND work.accepted_model_binding IS NULL
  AND work.manual_recovery_id IS NULL
  AND work.organizer_proposal_checkpoint IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM reflection_record_publications publication
    WHERE publication.record_id = work.record_id AND publication.state <> 'complete'
  )
  AND NOT EXISTS (
    SELECT 1 FROM reflection_record_authority_reconciliations reconciliation
    WHERE reconciliation.record_id = work.record_id AND reconciliation.state <> 'complete'
  )
)`;

export const PARENT_CONFLICT_REPAIR_POLICY_V1 = Object.freeze({
  version: "parent-conflict-repair-v1",
  maximumParents: 32,
  maximumSupportRecords: 256,
} as const);

function parseNarrowedOrganizerQuestion(value: unknown, generation: number): NonNullable<DurableSleepClaim["narrowedOrganizerQuestion"]> {
  if (!value || typeof value !== "object" || !("generation" in value) || value.generation !== generation
    || !("omitted" in value) || typeof value.omitted !== "string" || !/^[a-f0-9]{64}$/u.test(value.omitted)
    || !("question" in value) || typeof value.question !== "string" || !/^[a-f0-9]{64}$/u.test(value.question)) {
    throw new TypeError("Invalid narrowed Organizer question");
  }
  return {generation, omitted: value.omitted, question: value.question};
}

function assertOpaque(value: string, label: string): void {
  if (value.length === 0) throw new TypeError(`${label} must be non-empty`);
}

function semanticHmac(
  key: Uint8Array,
  domain: string,
  fields: readonly string[],
): Uint8Array {
  const hmac = createHmac("sha256", key);
  for (const field of [domain, ...fields]) {
    const bytes = encoder.encode(field);
    hmac.update(String(bytes.byteLength), "utf8");
    hmac.update(":", "utf8");
    hmac.update(bytes);
  }
  return new Uint8Array(hmac.digest());
}

/** Domain-separated commitments; neither the key nor source identity is persisted. */
export function createHmacRecordSemanticCommitmentPort(
  key: Uint8Array,
): RecordSemanticCommitmentPort {
  if (key.byteLength < COMMITMENT_BYTES) {
    throw new TypeError("Record semantic commitment key must contain at least 32 bytes");
  }
  const ownedKey = key.slice();
  const port: RecordSemanticCommitmentPort = {
    modelBinding(input) {
      const binding = parseMemoryOperationBinding(input.binding);
      return semanticHmac(
        ownedKey,
        "nautilo/reflection/model-batch-family/v1",
        [JSON.stringify(binding)],
      );
    },
    manualRecovery(input) {
      assertOpaque(input.recordRef, "manual recovery Record reference");
      assertOpaque(input.recoveryId, "manual recovery identity");
      assertOpaque(input.authorizedBy, "manual recovery authorizer");
      if (!Number.isSafeInteger(input.sourceGeneration) || input.sourceGeneration < 1) {
        throw new RangeError("manual recovery source generation must be positive");
      }
      if (!Number.isFinite(input.observedThrough.getTime())) {
        throw new TypeError("manual recovery observation cutoff must be valid");
      }
      return semanticHmac(
        ownedKey,
        "nautilo/reflection/manual-provider-recovery/v1",
        [
          input.recordRef,
          String(input.sourceGeneration),
          input.recoveryId,
          input.authorizedBy,
          input.observedThrough.toISOString(),
        ],
      );
    },
    sourceDependency(input: Pick<
      DurableSourceDependency,
      "sourceKind" | "logicalSourceRef"
    >) {
      assertOpaque(input.sourceKind, "source kind");
      assertOpaque(input.logicalSourceRef, "logical source reference");
      return semanticHmac(ownedKey, "nautilo/reflection/source-dependency/v1", [
        input.sourceKind,
        input.logicalSourceRef,
      ]);
    },
    sourceChange(input: Readonly<{
      sourceKind: string;
      logicalSourceRef: string;
      changeRef: string;
    }>) {
      assertOpaque(input.sourceKind, "source kind");
      assertOpaque(input.logicalSourceRef, "logical source reference");
      assertOpaque(input.changeRef, "source change reference");
      return semanticHmac(ownedKey, "nautilo/reflection/source-change/v1", [
        input.sourceKind,
        input.logicalSourceRef,
        input.changeRef,
      ]);
    },
    recordChange(input: Readonly<{
      recordRef: string;
      changeRef: string;
    }>) {
      assertOpaque(input.recordRef, "changed Record reference");
      assertOpaque(input.changeRef, "Record change reference");
      return semanticHmac(ownedKey, "nautilo/reflection/record-change/v1", [
        input.recordRef,
        input.changeRef,
      ]);
    },
    publication(input: Readonly<{
      publication: DurableRecordPublication;
    }>) {
      return semanticHmac(ownedKey, "nautilo/reflection/publication-work/v1", [
        input.publication.idempotencyKey,
        // Preserve the deployed record-target commitment preimage while
        // removing predecessor admission from the public API.
        "record",
        input.publication.record.recordRef,
      ]);
    },
    enqueue(input: Readonly<{
      logicalObjectRef: string;
      generation: number;
      recordRef: string;
      changeReason: SemanticChangeReason;
    }>) {
      assertOpaque(input.logicalObjectRef, "logical object reference");
      assertOpaque(input.recordRef, "Record reference");
      if (!Number.isSafeInteger(input.generation) || input.generation < 0) {
        throw new RangeError("semantic enqueue generation must be non-negative");
      }
      return semanticHmac(ownedKey, "nautilo/reflection/recursive-work/v1", [
        input.logicalObjectRef,
        String(input.generation),
        input.recordRef,
        input.changeReason,
      ]);
    },
    bootstrap(input: Readonly<{
      recordRef: string;
      processingGeneration: number;
    }>) {
      assertOpaque(input.recordRef, "Record reference");
      if (
        !Number.isSafeInteger(input.processingGeneration)
        || input.processingGeneration < 1
      ) {
        throw new RangeError("bootstrap processing generation must be positive");
      }
      return semanticHmac(ownedKey, "nautilo/reflection/bootstrap-work/v1", [
        input.recordRef,
        String(input.processingGeneration),
      ]);
    },
    promotionBootstrap(input: Readonly<{
      recordRef: string;
      processingGeneration: number;
    }>) {
      assertOpaque(input.recordRef, "Record reference");
      if (
        !Number.isSafeInteger(input.processingGeneration)
        || input.processingGeneration < 1
      ) {
        throw new RangeError("promotion bootstrap processing generation must be positive");
      }
      return semanticHmac(
        ownedKey,
        "nautilo/reflection/promotion-bootstrap-work/v1",
        [input.recordRef, String(input.processingGeneration)],
      );
    },
    candidatePolicyRecovery(input) {
      assertOpaque(input.recordRef, "candidate-policy recovery Record reference");
      assertOpaque(input.policyVersion, "candidate-policy recovery version");
      if (
        !Number.isSafeInteger(input.processingGeneration)
        || input.processingGeneration < 1
      ) {
        throw new RangeError("candidate-policy recovery processing generation must be positive");
      }
      return semanticHmac(
        ownedKey,
        "nautilo/reflection/candidate-policy-recovery/v1",
        [
          input.policyVersion,
          input.recordRef,
          String(input.processingGeneration),
        ],
      );
    },
    projectionRefresh(input) {
      assertOpaque(input.recordRef, "projection-refresh Record reference");
      assertOpaque(input.policyVersion, "projection-refresh policy version");
      if (
        !Number.isSafeInteger(input.processingGeneration)
        || input.processingGeneration < 1
        || !Number.isSafeInteger(input.completedWorkGeneration)
        || input.completedWorkGeneration < 1
      ) {
        throw new RangeError("projection-refresh generations must be positive");
      }
      return semanticHmac(
        ownedKey,
        "nautilo/reflection/projection-refresh/v1",
        [
          input.policyVersion,
          input.recordRef,
          String(input.processingGeneration),
          String(input.completedWorkGeneration),
        ],
      );
    },
    parentConflict(input) {
      const fields = parentConflictFields(input);
      return semanticHmac(
        ownedKey,
        "nautilo/reflection/parent-conflict/v1",
        fields,
      );
    },
    parentConflictRebuild(input) {
      assertOpaque(input.supportRecordRef, "conflict support Record reference");
      return semanticHmac(
        ownedKey,
        "nautilo/reflection/parent-conflict-rebuild/v1",
        [...parentConflictFields(input), input.supportRecordRef],
      );
    },
  };
  return Object.freeze(port);
}

function parentConflictFields(input: Readonly<{
  childRecordRef: string;
  parents: readonly Readonly<{
    recordRef: string;
    processingGeneration: number;
  }>[];
}>): readonly string[] {
  assertOpaque(input.childRecordRef, "conflict child Record reference");
  if (
    input.parents.length < 2
    || input.parents.length > PARENT_CONFLICT_REPAIR_POLICY_V1.maximumParents
  ) {
    throw new RangeError("parent conflict must contain 2..32 parents");
  }
  const sorted = [...input.parents].sort((left, right) =>
    left.recordRef.localeCompare(right.recordRef)
  );
  if (
    new Set(sorted.map((parent) => parent.recordRef)).size !== sorted.length
    || sorted.some((parent) =>
      parent.recordRef.trim().length === 0
      || !Number.isSafeInteger(parent.processingGeneration)
      || parent.processingGeneration < 1
    )
  ) {
    throw new TypeError("parent conflict coordinates are invalid");
  }
  return [
    input.childRecordRef,
    ...sorted.flatMap((parent) => [
      parent.recordRef,
      String(parent.processingGeneration),
    ]),
  ];
}

function assertCommitment(value: Uint8Array, label: string): void {
  if (value.byteLength !== COMMITMENT_BYTES) {
    throw new TypeError(`${label} must contain exactly 32 bytes`);
  }
}

function assertReason(value: string): asserts value is SemanticChangeReason {
  if (![
    "scheduled_review",
    "created",
    "revised",
    "dependency_lost",
    "parent_conflict",
  ].includes(value)) {
    throw new TypeError("invalid semantic work change reason");
  }
}

function semanticReasonStrength(reason: SemanticChangeReason): number {
  switch (reason) {
    case "scheduled_review": return 0;
    case "created": return 1;
    case "revised": return 2;
    case "dependency_lost": return 3;
    case "parent_conflict": return 4;
  }
}

function assertPageLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAXIMUM_REPAIR_PAGE) {
    throw new RangeError(`semantic repair page limit must be 1..${MAXIMUM_REPAIR_PAGE}`);
  }
}

function rowString(row: RecordProductPostgresRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError("Invalid semantic work row");
  return value;
}

function rowInteger(row: RecordProductPostgresRow, key: string): number {
  const raw = row[key];
  const value = typeof raw === "bigint"
    ? Number(raw)
    : typeof raw === "string" && /^(?:0|[1-9][0-9]*)$/u.test(raw)
      ? Number(raw)
      : raw;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new TypeError("Invalid semantic work counter");
  }
  return value;
}

function rowBytes(row: RecordProductPostgresRow, key: string): Uint8Array {
  const value = row[key];
  if (!(value instanceof Uint8Array) || value.byteLength !== COMMITMENT_BYTES) {
    throw new TypeError("Invalid semantic work commitment");
  }
  return Uint8Array.from(value);
}

interface ParentConflictCoordinate {
  readonly recordRef: string;
  readonly processingGeneration: number;
}

function parentConflictCoordinates(
  rows: readonly RecordProductPostgresRow[],
): ReadonlyMap<string, readonly ParentConflictCoordinate[]> {
  const grouped = new Map<string, ParentConflictCoordinate[]>();
  for (const row of rows) {
    const childRecordRef = rowString(row, "child_record_id");
    const parents = grouped.get(childRecordRef) ?? [];
    parents.push({
      recordRef: rowString(row, "parent_record_id"),
      processingGeneration: rowInteger(row, "processing_generation"),
    });
    grouped.set(childRecordRef, parents);
  }
  return grouped;
}

async function currentConflictParents(
  tx: RecordProductPostgresExecutor,
  childRecordRef: string,
  limit: number,
): Promise<readonly ParentConflictCoordinate[]> {
  const rows = await executeTypedRecordProductQuery(tx, recordProductTypedDb
    .select({
      record_id: reflectionRecords.recordId,
      processing_generation: reflectionRecords.processingGeneration,
    })
    .from(reflectionRecordDependencies)
    .innerJoin(
      reflectionRecords,
      eq(reflectionRecords.recordId, reflectionRecordDependencies.parentRecordId),
    )
    .where(and(
      eq(reflectionRecordDependencies.childRecordId, childRecordRef),
      eq(reflectionRecords.lifecycle, "current"),
      eq(reflectionRecords.disposition, "available"),
    ))
    .orderBy(asc(reflectionRecords.recordId))
    .limit(limit));
  return rows.map((row) => ({
    recordRef: row.record_id,
    processingGeneration: row.processing_generation,
  }));
}

function sameParentCoordinates(
  left: readonly ParentConflictCoordinate[],
  right: readonly ParentConflictCoordinate[],
): boolean {
  return left.length === right.length && left.every((parent, index) => {
    const other = right[index];
    return other !== undefined
      && parent.recordRef === other.recordRef
      && parent.processingGeneration === other.processingGeneration;
  });
}

function parentConflictCapacityExceeded(): DurableParentConflictResolutionResult {
  return {
    status: "unavailable",
    failureCode: "candidate_unavailable",
    failureDetail: "parent_conflict_capacity_exceeded",
  };
}

function semanticWorkDate(value: unknown): Date | null {
  if (value === null) return null;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  const parts = typeof value === "string"
    ? /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}(?::?\d{2})?)$/u.exec(value)
    : null;
  if (parts !== null) {
    const zone = parts[4]!;
    const normalizedZone = zone === "Z" || zone.length === 6
      ? zone
      : zone.length === 3
        ? `${zone}:00`
        : `${zone.slice(0, 3)}:${zone.slice(3)}`;
    const parsed = new Date(`${parts[1]}T${parts[2]}${parts[3] ?? ""}${normalizedZone}`);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  throw new TypeError("Invalid semantic work timestamp");
}

function rowDate(row: RecordProductPostgresRow, key: string): Date | null {
  return semanticWorkDate(row[key]);
}

async function lockSemanticWorkAdmission(
  tx: RecordProductPostgresExecutor,
  recordRef: string,
): Promise<void> {
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`reflection-semantic-work:${recordRef}`],
  );
}

async function tryLockSemanticWorkAdmission(
  tx: RecordProductPostgresExecutor,
  recordRef: string,
): Promise<boolean> {
  const rows = await executeTypedRecordProductQuery(tx,
    recordProductTypedDb.select({
      locked: sql<boolean>`pg_try_advisory_xact_lock(hashtextextended(${
        `reflection-semantic-work:${recordRef}`
      }, 0))`.as("locked"),
    }).from(reflectionRecords)
      .where(eq(reflectionRecords.recordId, recordRef))
      .limit(1));
  return rows[0]?.locked === true;
}

type SemanticWorkAdmissionInput = Readonly<{
  recordRef: string;
  changeReason: SemanticChangeReason;
  admissionCommitment: Uint8Array;
  now: Date;
  notBefore?: Date;
}>;

/**
 * Exact, transaction-neutral admission primitive. The immutable receipt makes
 * replays no-ops even after later first-seen changes advanced the work row.
 */
async function admitSerializedSemanticWorkWithinTransaction(
  tx: RecordProductPostgresExecutor,
  input: SemanticWorkAdmissionInput,
  existingWorkRowLocked: boolean,
): Promise<Readonly<{ admitted: boolean; generation: number }>> {
  assertOpaque(input.recordRef, "Record reference");
  assertReason(input.changeReason);
  assertCommitment(input.admissionCommitment, "semantic admission commitment");
  const nextAttemptAt = input.notBefore ?? input.now;
  const nowMilliseconds = input.now.getTime();
  const nextAttemptMilliseconds = nextAttemptAt.getTime();
  if (
    !Number.isFinite(nowMilliseconds)
    || !Number.isFinite(nextAttemptMilliseconds)
    || nextAttemptMilliseconds < nowMilliseconds
  ) {
    throw new RangeError("semantic work timestamps must be valid and not-before cannot precede admission");
  }
  if (!existingWorkRowLocked) {
    await lockSemanticWorkAdmission(tx, input.recordRef);
  }
  const receipt = await executeTypedRecordProductQuery(tx,
    recordProductTypedDb.select({
      assigned_generation: reflectionRecordSemanticWorkAdmissions.assignedGeneration,
    })
      .from(reflectionRecordSemanticWorkAdmissions)
      .where(and(
        eq(reflectionRecordSemanticWorkAdmissions.recordId, input.recordRef),
        eq(
          reflectionRecordSemanticWorkAdmissions.admissionCommitment,
          input.admissionCommitment,
        ),
      )));
  if (receipt.length > 0) {
    return {
      admitted: false,
      generation: rowInteger(receipt[0]!, "assigned_generation"),
    };
  }
  const work = await tx.query(
    `SELECT generation, change_reason, state
       FROM reflection_record_semantic_work
      WHERE record_id = $1
      FOR UPDATE`,
    [input.recordRef],
  );
  const generation = work.length === 0
    ? 1
    : rowInteger(work[0]!, "generation") + 1;
  const previousReason = work.length === 0
    ? undefined
    : rowString(work[0]!, "change_reason");
  if (previousReason !== undefined) assertReason(previousReason);
  const preserveOutstandingStrongerReason = previousReason !== undefined
    && rowString(work[0]!, "state") !== "complete"
    && semanticReasonStrength(previousReason)
      > semanticReasonStrength(input.changeReason);
  const effectiveReason = preserveOutstandingStrongerReason
    ? previousReason
    : input.changeReason;
  // A weaker review discovered while stronger work is outstanding must not
  // delay that work behind the promotion timer.
  const effectiveNextAttemptAt = preserveOutstandingStrongerReason
    ? input.now
    : nextAttemptAt;
  await executeTypedRecordProductQuery(tx, recordProductTypedDb
    .insert(reflectionRecordSemanticWorkAdmissions)
    .values({
      recordId: input.recordRef,
      admissionCommitment: input.admissionCommitment,
      assignedGeneration: generation,
      createdAt: input.now,
    }));
  if (work.length === 0) {
    await executeTypedRecordProductQuery(tx, recordProductTypedDb
      .insert(reflectionRecordSemanticWork)
      .values({
        recordId: input.recordRef,
        generation,
        completedGeneration: 0,
        changeReason: effectiveReason,
        stage: "authority_projection",
        state: "due",
        attemptCount: 0,
        nextAttemptAt: effectiveNextAttemptAt,
        dueSince: input.now,
        startedAt: null,
        createdAt: input.now,
        updatedAt: input.now,
      }));
  } else {
    await executeTypedRecordProductQuery(tx, recordProductTypedDb
      .update(reflectionRecordSemanticWork)
      .set({
        generation,
        changeReason: effectiveReason,
        stage: "authority_projection",
        state: "due",
        claimGeneration: null,
        attemptCount: 0,
        quarantineRound: 0,
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: effectiveNextAttemptAt,
        recoverAfter: null,
        failureCode: null,
        failureDetail: null,
        waitingReason: null,
        completionOutcome: null,
        projectionRefreshOnly: false,
        ordinaryFallbackReason: null,
        acceptedModelBinding: null,
        acceptedModelBindingGeneration: null,
        manualRecoveryId: null,
        manualRecoverySourceGeneration: null,
        manualRecoveryAuthorizedBy: null,
        manualRecoveryAuthorizedAt: null,
        manualRecoveryObservedThrough: null,
        manualRecoveryServiceModelId: null,
        manualRecoverySpentAt: null,
        organizerProposalCheckpoint: null,
        organizerProposalResumedAt: null,
        dueSince: sql`greatest(${reflectionRecordSemanticWork.dueSince}, ${input.now})`,
        startedAt: null,
        completedAt: null,
        updatedAt: sql`greatest(${reflectionRecordSemanticWork.updatedAt}, ${input.now})`,
      })
      .where(eq(reflectionRecordSemanticWork.recordId, input.recordRef)));
  }
  return { admitted: true, generation };
}

export function admitSemanticWorkWithinTransaction(
  tx: RecordProductPostgresExecutor,
  input: SemanticWorkAdmissionInput,
): Promise<Readonly<{ admitted: boolean; generation: number }>> {
  return admitSerializedSemanticWorkWithinTransaction(tx, input, false);
}

/** Install exact protected-mode reverse lookup without persisting source IDs. */
export async function indexSemanticSourceDependenciesWithinTransaction(
  tx: RecordProductPostgresExecutor,
  input: Readonly<{
    recordRef: string;
    sourceDependencyCommitments: readonly Uint8Array[];
  }>,
): Promise<void> {
  assertOpaque(input.recordRef, "Record reference");
  const seen = new Map<string, Uint8Array>();
  for (const commitment of input.sourceDependencyCommitments) {
    assertCommitment(commitment, "source dependency commitment");
    const key = Buffer.from(commitment).toString("hex");
    if (!seen.has(key)) seen.set(key, commitment);
  }
  const uniqueCommitments = [...seen.values()];
  for (
    let offset = 0;
    offset < uniqueCommitments.length;
    offset += MAXIMUM_REPAIR_PAGE
  ) {
    const page = uniqueCommitments.slice(offset, offset + MAXIMUM_REPAIR_PAGE);
    await executeTypedRecordProductQuery(tx, recordProductTypedDb
      .insert(reflectionRecordSourceDependencyIndex)
      .values(page.map((sourceDependencyCommitment) => ({
        sourceDependencyCommitment,
        recordId: input.recordRef,
      })))
      .onConflictDoNothing());
  }
}

/** Narrow product-store hook; every write stays inside the caller's transaction. */
export interface RecordSemanticPublicationPort {
  attachPublicationWithinTransaction(
    tx: RecordProductPostgresExecutor,
    publication: DurableRecordPublication,
    now?: Date,
  ): Promise<void>;
  recordChangedWithinTransaction(
    tx: RecordProductPostgresExecutor,
    input: Readonly<{ recordRef: string; changeRef: string }>,
    now?: Date,
  ): Promise<void>;
}

export interface SemanticWorkHealth {
  readonly backlog: number;
  /** Work that claimNext can attempt now, excluding future retries and recovery. */
  readonly ready: number;
  readonly claimed: number;
  readonly quarantined: number;
  readonly maximumAttempts: number;
  readonly oldestDueAt: Date | null;
}

export interface SemanticWorkRepairPage {
  readonly admitted: number;
  readonly continuation?: string;
}

export interface SemanticSourceRepairDrainResult {
  readonly consumed: number;
  readonly admitted: number;
  readonly pending: boolean;
}

type ManualRecoveryServiceBinding =
  | Extract<MemoryOperationBinding, { kind: "service" }>
  | Readonly<{ kind: "service"; modelId: string }>;

function manualRecoveryServiceBinding(value: unknown): ManualRecoveryServiceBinding | null {
  try {
    const binding = parseMemoryOperationBinding(value);
    return binding.kind === "service" && binding.role === "memoryReflection"
      ? binding
      : null;
  } catch {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    return row["kind"] === "service"
      && typeof row["modelId"] === "string"
      && row["modelId"].trim() === row["modelId"]
      && row["modelId"].length > 0
      && Object.keys(row).length === 2
      ? { kind: "service", modelId: row["modelId"] }
      : null;
  }
}

export function reflectionManualRecoveryFamilyKey(input: Readonly<{
  recordRef: string;
  binding: unknown;
}>): string | null {
  const binding = manualRecoveryServiceBinding(input.binding);
  if (binding === null) return null;
  return "version" in binding
    ? `operation:${JSON.stringify(binding)}`
    : `legacy-record:${input.recordRef}`;
}

function manualRecoveryLockFamilyKeys(input: Readonly<{
  recordRef: string;
  binding: unknown;
  recoveryId: unknown;
}>): readonly string[] {
  const keys: string[] = [];
  if (typeof input.recoveryId === "string") {
    keys.push(`recovery:${input.recoveryId}`);
  }
  const operation = reflectionManualRecoveryFamilyKey(input);
  if (operation !== null) keys.push(`binding:${operation}`);
  return keys.sort((left, right) => left.localeCompare(right));
}

export function manualRecoveryConnectedFamilyRoots(rows: readonly Readonly<{
  record_id: string;
  accepted_model_binding: unknown;
  manual_recovery_id: unknown;
}>[]): ReadonlyMap<string, string> {
  const parent = new Map<string, string>(rows.map(row =>
    [row.record_id, row.record_id] as const));
  const size = new Map<string, number>([...parent.keys()].map(recordId =>
    [recordId, 1] as const));
  const find = (recordId: string): string => {
    let root = recordId;
    while (parent.get(root)! !== root) root = parent.get(root)!;
    let current = recordId;
    while (current !== root) {
      const prior = parent.get(current)!;
      parent.set(current, root);
      current = prior;
    }
    return root;
  };
  const unite = (left: string, right: string) => {
    let leftRoot = find(left);
    let rightRoot = find(right);
    if (leftRoot === rightRoot) return;
    if (size.get(leftRoot)! < size.get(rightRoot)!) {
      [leftRoot, rightRoot] = [rightRoot, leftRoot];
    }
    parent.set(rightRoot, leftRoot);
    size.set(leftRoot, size.get(leftRoot)! + size.get(rightRoot)!);
  };
  const keyOwner = new Map<string, string>();
  for (const row of rows) {
    for (const key of manualRecoveryLockFamilyKeys({
      recordRef: row.record_id,
      binding: row.accepted_model_binding,
      recoveryId: row.manual_recovery_id,
    })) {
      const owner = keyOwner.get(key);
      if (owner === undefined) keyOwner.set(key, row.record_id);
      else unite(row.record_id, owner);
    }
  }
  return new Map([...parent.keys()].map(recordId => [recordId, find(recordId)]));
}

export class PostgresSemanticWorkStore
  implements DurableSleepWorkPort, RecordSemanticPublicationPort {
  readonly #clock: () => Date;
  readonly #leaseMilliseconds: number;
  #proofSchedulingTurn = 0;
  readonly #retryMilliseconds: number;

  constructor(
    private readonly options: Readonly<{
      handle: RecordProductPostgresHandle;
      commitments: RecordSemanticCommitmentPort;
      clock?: () => Date;
      leaseMilliseconds?: number;
      retryMilliseconds?: number;
      summaryRecoveryCheck?: SummaryRecoveryCheck;
    }>,
  ) {
    assertVerifiedRecordProductPostgresHandle(options.handle);
    this.#clock = options.clock ?? (() => new Date());
    this.#leaseMilliseconds = options.leaseMilliseconds ?? DEFAULT_LEASE_MILLISECONDS;
    this.#retryMilliseconds = options.retryMilliseconds ?? DEFAULT_RETRY_MILLISECONDS;
    if (!Number.isSafeInteger(this.#leaseMilliseconds) || this.#leaseMilliseconds < 1) {
      throw new RangeError("semantic work lease must be a positive integer of milliseconds");
    }
    if (!Number.isSafeInteger(this.#retryMilliseconds) || this.#retryMilliseconds < 1) {
      throw new RangeError("semantic work retry must be a positive integer of milliseconds");
    }
  }

  readonly #preparedQuestions = new WeakMap<DurableSleepClaim, NonNullable<DurableSleepClaim["narrowedOrganizerQuestion"]>>();
  hasNarrowedOrganizerQuestion(claim: DurableSleepClaim): boolean {
    return claim.narrowedOrganizerQuestion !== undefined || this.#preparedQuestions.has(claim);
  }

  readonly narrowedOrganizerQuestions: NonNullable<DurableSleepWorkPort["narrowedOrganizerQuestions"]> = {
    commit: (claim, kind, value) => Buffer.from(this.options.commitments.recordChange({
      recordRef: claim.recordRef, changeRef: JSON.stringify(["narrowed-organizer-question-v1", claim.generation, kind, value]),
    })).toString("hex"),
    prepare: (claim, receipt) => {
      this.#preparedQuestions.set(claim, parseNarrowedOrganizerQuestion(receipt, claim.generation));
    },
  };

  /**
   * Admit one fresh, operator-authorized generation for each currently held
   * service-funded Reflection subject observed by the caller. The next worker
   * claim still reopens canonical source authority and derives a new keyed
   * input commitment before provider dispatch. Human-funded work is excluded:
   * server-operations authority cannot spend a Human's provider account.
   */
  requestManualProviderRecovery(input: Readonly<{
    now: Date;
    observedThrough: Date;
    authorizedBy: string;
    authorizedAt?: Date;
    modelId: string;
    page?: Readonly<{ after: string | null; limit: number; onCandidate?(cursor: string): void }>;
    provenRefusedRecordRefs?: readonly string[];
    onlyProvenRefusals?: boolean;
    previewSingleSummary?: SummaryRecoveryPreview;
  }>): Promise<Readonly<{
    queued: number;
    held: number;
    scanned?: number;
    nextCursor?: string;
  }>> {
    const nowMs = input.now.getTime();
    const observedThroughMs = input.observedThrough.getTime();
    const authorizedAt = input.authorizedAt ?? input.now;
    const authorizedAtMs = authorizedAt.getTime();
    if (!Number.isFinite(nowMs) || !Number.isFinite(observedThroughMs)
      || !Number.isFinite(authorizedAtMs)
      || observedThroughMs >= nowMs
      || authorizedAtMs < observedThroughMs
      || authorizedAtMs > nowMs) {
      throw new RangeError("Reflection recovery timestamps are invalid");
    }
    assertOpaque(input.authorizedBy, "Reflection recovery authorizer");
    if (!input.modelId || input.modelId.trim() !== input.modelId) {
      throw new TypeError("Reflection recovery model must be non-empty and trimmed");
    }
    const provenRefusedRecordRefs = [...new Set(input.provenRefusedRecordRefs ?? [])];
    if (provenRefusedRecordRefs.some(recordRef => recordRef.length === 0)
      || (input.onlyProvenRefusals === true && provenRefusedRecordRefs.length === 0)) {
      throw new TypeError("Reflection proven-refusal family is invalid");
    }
    if (input.page !== undefined && (
      !Number.isSafeInteger(input.page.limit)
      || input.page.limit < 1
      || (input.page.after !== null
        && !/^(?:binding:[0-9a-f]{64}|recovery:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|record:[0-9a-f]{32})$/
          .test(input.page.after))
    )) {
      throw new RangeError("Reflection provider recovery page is invalid");
    }
    return this.options.handle.transaction(async tx => {
      const work = reflectionRecordSemanticWork;
      const familyKey = reflectionManualRecoveryFamilyKeySql(work);
      const bindingKey = reflectionManualRecoveryBindingKeySql(
        work.acceptedModelBinding,
      );
      const ordinaryEligibility = or(
        and(
          eq(work.state, "complete"),
          eq(work.completionOutcome, "provider_outcome_unknown"),
        ),
        eq(work.state, "quarantined"),
      );
      const provenRefusalEligibility = provenRefusedRecordRefs.length === 0
        ? undefined
        : and(
            sql`${work.recordId}
              = ANY(${sql.param(provenRefusedRecordRefs)}::text[])`,
            eq(work.state, "checkpointed"),
            eq(work.stage, "organization"),
            eq(work.waitingReason, "provider"),
            isNull(work.leaseToken),
            isNotNull(work.manualRecoveryId),
            isNotNull(work.manualRecoverySpentAt),
          );
      const eligibility = and(
        lte(work.updatedAt, input.observedThrough),
        input.onlyProvenRefusals === true
          ? provenRefusalEligibility
          : or(ordinaryEligibility, provenRefusalEligibility),
      );
      const selectedFamilyKeys = input.page === undefined
        ? undefined
        : (await executeTypedRecordProductQuery(tx,
            recordProductTypedDb.selectDistinct({
              family_key: familyKey.as("family_key"),
            }).from(work)
              .innerJoin(reflectionRecords, eq(reflectionRecords.recordId, work.recordId))
              .where(and(
                eligibility,
                input.page.after === null
                  ? undefined
                  : gt(familyKey, input.page.after),
              ))
              .orderBy(asc(familyKey))
              .limit(input.page.limit)))
          .map(row => row.family_key);
      for (const key of selectedFamilyKeys ?? []) input.page?.onCandidate?.(key);
      if (selectedFamilyKeys?.length === 0) {
        return { queued: 0, held: 0, scanned: 0 };
      }
      const candidateSelection = {
          record_id: work.recordId,
          accepted_model_binding: work.acceptedModelBinding,
          manual_recovery_id: work.manualRecoveryId,
          family_key: familyKey.as("family_key"),
          binding_key: bindingKey.as("binding_key"),
          eligible: sql<boolean>`${eligibility}`.as("eligible"),
        };
      const pageCursorKey = selectedFamilyKeys?.at(-1);
      const seedRows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select(candidateSelection).from(work)
          .innerJoin(reflectionRecords, eq(reflectionRecords.recordId, work.recordId))
          .where(selectedFamilyKeys === undefined
            ? eligibility
            : inArray(familyKey, selectedFamilyKeys))
          .orderBy(asc(familyKey), asc(work.recordId)));
      const candidates = await (async () => {
            const byRecord = new Map<string, Readonly<{
              record_id: string;
              accepted_model_binding: unknown;
              manual_recovery_id: string | null;
              family_key: string;
              binding_key: string | null;
              eligible: boolean;
            }>>(seedRows.map(row => [row.record_id, row]));
            const recoveryIds = new Set<string>();
            const bindingKeys = new Set<string>();
            for (const row of seedRows) {
              if (typeof row.manual_recovery_id === "string") {
                recoveryIds.add(row.manual_recovery_id);
              }
              if (typeof row.binding_key === "string") bindingKeys.add(row.binding_key);
            }
            let changed = true;
            while (changed && (recoveryIds.size > 0 || bindingKeys.size > 0)) {
              changed = false;
              const rows = await executeTypedRecordProductQuery(tx,
                recordProductTypedDb.select(candidateSelection).from(work)
                  .innerJoin(reflectionRecords, eq(reflectionRecords.recordId, work.recordId))
                  .where(or(
                    recoveryIds.size === 0
                      ? undefined
                      : sql`${work.manualRecoveryId}
                          = ANY(${sql.param([...recoveryIds])}::uuid[])`,
                    bindingKeys.size === 0
                      ? undefined
                      : sql`${bindingKey}
                          = ANY(${sql.param([...bindingKeys])}::text[])`,
                  ))
                  .orderBy(asc(familyKey), asc(work.recordId)));
              for (const row of rows) {
                if (!byRecord.has(row.record_id)) {
                  byRecord.set(row.record_id, row);
                  changed = true;
                }
                if (typeof row.manual_recovery_id === "string"
                  && !recoveryIds.has(row.manual_recovery_id)) {
                  recoveryIds.add(row.manual_recovery_id);
                  changed = true;
                }
                if (typeof row.binding_key === "string" && !bindingKeys.has(row.binding_key)) {
                  bindingKeys.add(row.binding_key);
                  changed = true;
                }
              }
            }
            const expanded = [...byRecord.values()].sort((left, right) =>
              left.family_key.localeCompare(right.family_key)
                || left.record_id.localeCompare(right.record_id));
            const roots = manualRecoveryConnectedFamilyRoots(expanded);
            const components = new Map<string, { selected: boolean; maximumKey: string }>();
            for (const row of expanded) {
              const root = roots.get(row.record_id)!;
              const component = components.get(root) ?? {
                selected: selectedFamilyKeys === undefined,
                maximumKey: row.eligible ? row.family_key : "",
              };
              component.selected ||= selectedFamilyKeys?.includes(row.family_key) ?? false;
              if (row.eligible && row.family_key > component.maximumKey) {
                component.maximumKey = row.family_key;
              }
              components.set(root, component);
            }
            return expanded.filter(row => {
              const component = components.get(roots.get(row.record_id)!)!;
              return component.selected
                && (pageCursorKey === undefined || component.maximumKey <= pageCursorKey);
            });
          })();
      const pageResult = (result: Readonly<{ queued: number; held: number }>) => {
        if (input.page === undefined || selectedFamilyKeys === undefined) return result;
        const nextCursor = selectedFamilyKeys.length === input.page.limit
          ? pageCursorKey
          : undefined;
        return {
          ...result,
          scanned: selectedFamilyKeys.length,
          ...(nextCursor === undefined ? {} : { nextCursor }),
        };
      };
      if (candidates.length === 0) return pageResult({ queued: 0, held: 0 });

      // Legacy direct callers retain their non-blocking partial assessment.
      // Durable pages instead fail the entire savepoint immediately when any
      // family member is locked. The coordinator recognizes 55P03, preserves
      // its seed cursor and rotates lanes before retrying, so a page can never
      // advance past a partially locked paid family.
      const candidateRecordRefs = candidates.map(row => row.record_id);
      const lockQuery = recordProductTypedDb.select({
        record_id: work.recordId,
        generation: work.generation,
        completed_generation: work.completedGeneration,
        change_reason: work.changeReason,
        stage: work.stage,
        accepted_model_binding: work.acceptedModelBinding,
        accepted_model_binding_generation: work.acceptedModelBindingGeneration,
        organizer_proposal_checkpoint: work.organizerProposalCheckpoint,
        manual_recovery_id: work.manualRecoveryId,
        manual_recovery_source_generation: work.manualRecoverySourceGeneration,
        manual_recovery_service_model_id: work.manualRecoveryServiceModelId,
        manual_recovery_spent_at: work.manualRecoverySpentAt,
        family_key: familyKey.as("family_key"),
        updated_at: work.updatedAt,
        // A new assessment cannot enter a legacy recovery branch on a later click.
        prior_assessment: sql<boolean>`EXISTS (SELECT 1 FROM ${reflectionRecordFreshAssessments} prior_assessment
          WHERE prior_assessment.record_id=${work.recordId} AND prior_assessment.fresh_generation=${work.generation}) OR EXISTS (SELECT 1 FROM ${reflectionSummaryRecoveries} sr WHERE sr.record_id=${work.recordId} AND sr.source_generation=${work.generation}-1)`.as("prior_assessment"),
        observed_for_assessment: sql<boolean>`${work.updatedAt} <= ${input.observedThrough}::timestamptz AND ${reflectionRecords.updatedAt} <= ${input.observedThrough}::timestamptz`.as("observed_for_assessment"),
        state: work.state,
        waiting_reason: work.waitingReason,
        lease_token: work.leaseToken,
        completion_outcome: work.completionOutcome,
        failure_code: work.failureCode,
        failure_detail: work.failureDetail,
        structural_height: reflectionRecords.structuralHeight,
        lifecycle: reflectionRecords.lifecycle,
        disposition: reflectionRecords.disposition,
      }).from(work)
        .innerJoin(reflectionRecords, eq(reflectionRecords.recordId, work.recordId))
        .where(sql`${work.recordId} = ANY(${sql.param(candidateRecordRefs)}::text[])`)
        .orderBy(asc(familyKey), asc(work.recordId));
      const locked = await executeTypedRecordProductQuery(
        tx,
        input.page === undefined
          ? lockQuery.for("update", { of: work, skipLocked: true })
          : lockQuery.for("update", { of: work, noWait: true }),
      );
      if (locked.length === 0) {
        return pageResult({ queued: 0, held: candidates.length });
      }

      // A paid operation can span multiple Records. If row contention skipped
      // any candidate member, leave every member of that observed family held
      // so a later request cannot split one shared provider result into
      // independently billable recovery generations.
      const candidateByRecord = new Map(candidates.map(row => [row.record_id, row]));
      const lockedRecordRefs = new Set(locked.map(row => row.record_id));
      const connectedRoots = manualRecoveryConnectedFamilyRoots([...candidates, ...locked]);
      const incompleteRoots = new Set<string>();
      for (const row of candidates) {
        if (!lockedRecordRefs.has(row.record_id)) {
          incompleteRoots.add(connectedRoots.get(row.record_id)!);
        }
      }
      for (const row of locked) {
        const candidate = candidateByRecord.get(row.record_id);
        const candidateFamilyKeys = candidate === undefined
          ? []
          : manualRecoveryLockFamilyKeys({
              recordRef: candidate.record_id,
              binding: candidate.accepted_model_binding,
              recoveryId: candidate.manual_recovery_id,
            });
        const lockedFamilyKeys = manualRecoveryLockFamilyKeys({
          recordRef: row.record_id,
          binding: row.accepted_model_binding,
          recoveryId: row.manual_recovery_id,
        });
        if (candidate?.family_key !== row.family_key
          || JSON.stringify(candidateFamilyKeys) !== JSON.stringify(lockedFamilyKeys)) {
          incompleteRoots.add(connectedRoots.get(row.record_id)!);
        }
      }
      const held = locked.filter(row => {
        return !incompleteRoots.has(connectedRoots.get(row.record_id)!);
      });
      if (held.length === 0) {
        return pageResult({ queued: 0, held: candidates.length });
      }

      const recordRefs = held.map(row => row.record_id);
      const unsafePublications = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({ record_id: reflectionRecordPublications.recordId })
          .from(reflectionRecordPublications)
          .where(and(
            sql`${reflectionRecordPublications.recordId}
              = ANY(${sql.param(recordRefs)}::text[])`,
            ne(reflectionRecordPublications.state, "complete"),
          )));
      const unsafeAuthority = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({ record_id: reflectionRecordAuthorityReconciliations.recordId })
          .from(reflectionRecordAuthorityReconciliations)
          .where(and(
            sql`${reflectionRecordAuthorityReconciliations.recordId}
              = ANY(${sql.param(recordRefs)}::text[])`,
            ne(reflectionRecordAuthorityReconciliations.state, "complete"),
          )));
      const unsafeRecords = new Set([
        ...held.filter(row => row.prior_assessment).map(row => row.record_id),
        ...unsafePublications.map(row => row.record_id),
        ...unsafeAuthority.map(row => row.record_id),
      ]);

      // Only native Journal leaves take the source-owner verification path on
      // dependency loss. Bringing their deadline forward grants no model attempt.
      const journalCandidates = held.filter(row =>
        row.state === "quarantined" && row.stage === "organization"
        && row.failure_code === "candidate_unavailable" && row.failure_detail === null
        && row.change_reason === "dependency_lost" && row.structural_height === 0
        && row.accepted_model_binding === null && row.accepted_model_binding_generation === null
        && row.manual_recovery_id === null && row.organizer_proposal_checkpoint === null
        && row.lease_token === null && row.completion_outcome === null
        && row.lifecycle === "current" && row.disposition === "available"
        && !unsafeRecords.has(row.record_id)
        && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(row.record_id)
      ).map(row => row.record_id);
      const journalLeaves = new Set(journalCandidates.length === 0 ? [] :
        (await executeTypedRecordProductQuery(tx, recordProductTypedDb
          .select({ id: roomEvents.id }).from(roomEvents).where(and(
            sql`${roomEvents.id} = ANY(${sql.param(journalCandidates)}::uuid[])`,
            eq(roomEvents.recordId, sql<string>`${roomEvents.id}::text`),
            eq(roomEvents.status, "active"), eq(roomEvents.projectionKind, "native"),
            isNotNull(roomEvents.nativeAttachedAt), isNull(roomEvents.cryptoObjectId),
          )))).map(row => row.id));
      const heldFamilies = new Map<string, Array<(typeof held)[number]>>();
      for (const row of held) {
        const root = connectedRoots.get(row.record_id)!;
        const family = heldFamilies.get(root) ?? [];
        family.push(row);
        heldFamilies.set(root, family);
      }

      const safelyObserved = (row: (typeof held)[number]) =>
        semanticWorkDate(row.updated_at)! <= input.observedThrough;
      const retryableQuarantine = (row: (typeof held)[number]) => {
        const recordRef = row.record_id;
        const generation = row.generation;
        if (row.state !== "quarantined" || !safelyObserved(row)) return false;
        // The original operator grant is still available if the failure
        // happened before the worker even bound a model. Keep its identity,
        // generation, model and single-spend fence when making it due again.
        const unspentAdmission = row.failure_code === "unexpected_failure"
          && row.failure_detail === "unexpected_model_invocation_failure"
          && row.manual_recovery_id != null
          && row.manual_recovery_source_generation === generation - 1
          && row.manual_recovery_service_model_id === input.modelId
          && row.manual_recovery_spent_at === null
          && row.accepted_model_binding === null
          && row.organizer_proposal_checkpoint === null;
        return row.lifecycle === "current"
          && row.disposition === "available"
          && !unsafeRecords.has(recordRef)
          // Authority can become available without changing the saved paid
          // result. A diagnosed candidate-selection cycle is canonical,
          // deterministic evidence and cannot be repaired by reclaiming the
          // same generation, so it remains held.
          && (
            journalLeaves.has(recordRef) || unspentAdmission || row.failure_code === "authority_unavailable"
            || (row.stage === "search_projection" && row.failure_code === "embedding_unavailable"
              && row.accepted_model_binding === null && row.organizer_proposal_checkpoint === null
              && row.manual_recovery_id === null && row.lease_token === null && row.completion_outcome === null)
            || (
              row.failure_code === "publication_unavailable"
              && [
                "publication_plan_stale",
                "publication_source_unavailable",
              ].includes(String(row.failure_detail))
              && row.organizer_proposal_checkpoint !== null
            )
          );
      };
      const safeFreshCalculation = (row: (typeof held)[number]) => {
        const recordRef = row.record_id;
        const generation = row.generation;
        const familyKey = reflectionManualRecoveryFamilyKey({
          recordRef,
          binding: row.accepted_model_binding,
        });
        const safeTerminalHold = row.state === "complete"
          && row.completion_outcome === "provider_outcome_unknown"
          && row.completed_generation === generation;
        const safeFreshCalculationHold = row.state === "quarantined"
          && row.failure_code === "publication_unavailable"
          && row.failure_detail === "publication_plan_stale"
          && row.organizer_proposal_checkpoint === null;
        const refusedBinding = manualRecoveryServiceBinding(row.accepted_model_binding);
        const safeProvenRefusal = provenRefusedRecordRefs.includes(recordRef)
          && row.state === "checkpointed"
          && row.waiting_reason === "provider"
          && row.lease_token === null
          && typeof row.manual_recovery_id === "string"
          && row.manual_recovery_source_generation === generation - 1
          && row.manual_recovery_spent_at !== null
          && refusedBinding !== null
          && refusedBinding.modelId === row.manual_recovery_service_model_id;
        return safelyObserved(row)
          && familyKey !== null
          && row.lifecycle === "current"
          && row.disposition === "available"
          && row.stage === "organization"
          && (safeTerminalHold || safeFreshCalculationHold || safeProvenRefusal)
          && row.accepted_model_binding_generation === generation
          && !unsafeRecords.has(recordRef);
      };

      let queued = 0;
      let frozen = 0;
      for (const family of heldFamilies.values()) {
        // A retired provider hold can pull successfully settled siblings into
        // the lock set. Keep their billing relationship without reporting any
        // member of an entirely terminal family as awaiting intervention.
        if (family.every(row => row.state === "complete" && row.completed_generation === row.generation
          && row.lease_token === null && row.organizer_proposal_checkpoint === null && !unsafeRecords.has(row.record_id)
          && (row.completion_outcome === "provider_outcome_unknown" ? row.lifecycle === "sunset"
            : ["completed", "already_covered", "record_lifecycle_obsolete"].includes(String(row.completion_outcome))))) {
          frozen += family.filter(row => row.completion_outcome !== "provider_outcome_unknown").length;
          continue;
        }
        const closed = await closeSettledSunsetQuarantines(tx, family, unsafeRecords, input.observedThrough, input.now);
        if (closed) {
          queued += closed;
          frozen += family.length - closed;
          continue;
        }
        if (family.every(retryableQuarantine)) {
          const conditionalFamilyKeys = new Set(family.map(row =>
            reflectionManualRecoveryFamilyKey({
              recordRef: row.record_id,
              binding: row.accepted_model_binding,
            })));
          const conditionalRecoveryId = family.every(row =>
            row.failure_code === "publication_unavailable"
            && row.failure_detail === "publication_plan_stale")
            && conditionalFamilyKeys.size === 1
            && !conditionalFamilyKeys.has(null)
            ? randomUUID()
            : null;
          for (const row of family) {
            const retried = await executeTypedRecordProductQuery(tx,
              recordProductTypedDb.update(work).set({
                recoverAfter: input.now,
                ...(conditionalRecoveryId === null
                  ? {}
                  : {
                      manualRecoveryId: conditionalRecoveryId,
                      manualRecoverySourceGeneration: row.generation,
                      manualRecoveryAuthorizedBy: input.authorizedBy,
                      manualRecoveryAuthorizedAt: authorizedAt,
                      manualRecoveryObservedThrough: input.observedThrough,
                      manualRecoveryServiceModelId: input.modelId,
                      manualRecoverySpentAt: null,
                    }),
                updatedAt: input.now,
              }).where(and(
                eq(work.recordId, row.record_id),
                eq(work.generation, row.generation),
                eq(work.state, "quarantined"),
                lte(work.updatedAt, input.observedThrough),
                eq(work.failureCode, row.failure_code!),
                row.failure_detail === null
                  ? isNull(work.failureDetail)
                  : eq(work.failureDetail, row.failure_detail),
              )).returning({ record_id: work.recordId }));
            if (retried.length === 1) queued += 1;
          }
          continue;
        }
        const freshFamilyKeys = new Set(family.map(row =>
          reflectionManualRecoveryFamilyKey({
            recordRef: row.record_id,
            binding: row.accepted_model_binding,
          })));
        const ordinaryRecovery = family.every(safeFreshCalculation)
          && freshFamilyKeys.size === 1 && !freshFamilyKeys.has(null);
        const summary = ordinaryRecovery || input.onlyProvenRefusals ? null
          : await prepareSingleSummaryRecovery(tx, family, unsafeRecords, input.observedThrough, input.previewSingleSummary);
        const assessments = summary || ordinaryRecovery || input.onlyProvenRefusals
          ? [] : await prepareFreshReflectionAssessments(tx, family, unsafeRecords, input.observedThrough);
        if (!ordinaryRecovery && !summary && assessments.length === 0) continue;
        const ordinaryRecoveryId = ordinaryRecovery ? randomUUID() : null;
        if (!ordinaryRecovery) frozen += family.length - assessments.length - (summary ? 1 : 0);
        for (const row of family) {
          const assessment = assessments.find(value => value.recordId === row.record_id);
          if (!ordinaryRecovery && !assessment && summary?.recordId !== row.record_id) continue;
          const recoveryId = ordinaryRecoveryId ?? randomUUID();
          const recordRef = row.record_id;
          const sourceGeneration = row.generation;
          const changeReason = row.change_reason;
          assertReason(changeReason);
          const admitted = await admitSerializedSemanticWorkWithinTransaction(tx, {
            recordRef,
            changeReason,
            admissionCommitment: this.options.commitments.manualRecovery({
              recordRef,
              sourceGeneration,
              recoveryId,
              authorizedBy: input.authorizedBy,
              observedThrough: input.observedThrough,
            }),
            now: input.now,
          }, true);
          if (!admitted.admitted || admitted.generation !== sourceGeneration + 1) {
            throw new Error("Reflection manual recovery admission lost its generation fence");
          }
          if (summary) {
            await executeTypedRecordProductQuery(tx, recordProductTypedDb.insert(reflectionSummaryRecoveries)
              .values({ ...summary, recoveryId, sourceGeneration, authorizedBy: input.authorizedBy,
                authorizedAt, observedThrough: input.observedThrough, serviceModelId: input.modelId }));
          }
          if (assessment) {
            await executeTypedRecordProductQuery(tx, recordProductTypedDb.insert(reflectionRecordFreshAssessments)
              .values({ ...assessment, recoveryId, sourceGeneration, freshGeneration: admitted.generation,
                authorizedBy: input.authorizedBy, observedThrough: input.observedThrough, authorizedAt }).returning({ recoveryId: reflectionRecordFreshAssessments.recoveryId }));
          }
          const marked = await executeTypedRecordProductQuery(tx,
            recordProductTypedDb.update(work).set({
              ...(assessment && { nextAttemptAt: new Date(REFLECTION_FRESH_ASSESSMENT_PARKED_AT) }),
              manualRecoveryId: recoveryId,
              manualRecoverySourceGeneration: sourceGeneration,
              manualRecoveryAuthorizedBy: input.authorizedBy,
              manualRecoveryAuthorizedAt: authorizedAt,
              manualRecoveryObservedThrough: input.observedThrough,
              manualRecoveryServiceModelId: input.modelId,
              manualRecoverySpentAt: null,
            }).where(and(
              eq(work.recordId, recordRef),
              eq(work.generation, admitted.generation),
              eq(work.state, "due"),
              isNull(work.acceptedModelBinding),
            )).returning({ record_id: work.recordId }));
          if (marked.length !== 1) {
            throw new Error("Reflection manual recovery marker lost its generation fence");
          }
          queued += 1;
        }
      }
      // Membership above still fences the entire paid operation. Report a
      // settled sunset only as history once its full family was locked.
      const retired = held.filter(row => row.state === "complete"
        && row.completion_outcome === "provider_outcome_unknown"
        && row.completed_generation === row.generation
        && row.lease_token === null
        && row.organizer_proposal_checkpoint === null
        && row.lifecycle === "sunset"
        && !unsafeRecords.has(row.record_id)).length;
      return pageResult({ queued, held: candidates.length - queued - retired - frozen });
    }, { isolationLevel: "read committed" });
  }

  async attachPublicationWithinTransaction(
    tx: RecordProductPostgresExecutor,
    publication: DurableRecordPublication,
    now = this.#clock(),
  ): Promise<void> {
    const exposure = publication.record.semantic.modelExposureDependencies ?? [];
    const sourceDependencyCommitments = [
      ...publication.record.semantic.sourceDependencies,
      ...exposure.filter(dependency => dependency.kind === "source"),
    ].map((source) => this.options.commitments.sourceDependency(source));
    await indexSemanticSourceDependenciesWithinTransaction(tx, {
      recordRef: publication.record.recordRef,
      sourceDependencyCommitments,
    });
    const recordDependencies = exposure.flatMap(dependency => dependency.kind === "record"
      ? [{recordId: publication.record.recordRef, dependencyRecordId: dependency.recordRef}] : []);
    if (recordDependencies.length > 0) {
      await executeTypedRecordProductQuery(tx, recordProductTypedDb
        .insert(reflectionRecordAuthorityDependencies)
        .values(recordDependencies)
        .onConflictDoNothing());
    }
    await admitSemanticWorkWithinTransaction(tx, {
      recordRef: publication.record.recordRef,
      changeReason: publication.record.structuralHeight === 0
        ? "created"
        : "scheduled_review",
      admissionCommitment: this.options.commitments.publication({ publication }),
      now,
      ...(publication.record.structuralHeight === 0
        ? {}
        : {
            notBefore: new Date(
              now.getTime()
              + DURABLE_SLEEP_WORK_INTENT_POLICY_V1.promotionDelayMilliseconds,
            ),
          }),
    });
    if (publication.predecessor !== undefined) {
      await this.recordChangedWithinTransaction(tx, {
        recordRef: publication.predecessor.recordRef,
        changeRef:
          `${publication.predecessor.relation}:${publication.record.recordRef}`,
      }, now);
    }
  }

  async recordChangedWithinTransaction(
    tx: RecordProductPostgresExecutor,
    input: Readonly<{ recordRef: string; changeRef: string }>,
    now = this.#clock(),
  ): Promise<void> {
    assertOpaque(input.recordRef, "changed Record reference");
    assertOpaque(input.changeRef, "Record change reference");
    await executeTypedRecordProductQuery(tx, recordProductTypedDb
      .insert(reflectionRecordDependencyChangeRepairs)
      .values({
        changeCommitment: this.options.commitments.recordChange(input),
        changedRecordId: input.recordRef,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: reflectionRecordDependencyChangeRepairs.changeCommitment,
      }));
  }

  /**
   * Repair one legacy gap only after readiness has opened the exact structural
   * edge and proved its child is a terminal sunset Record without a successor.
   * This reserves the ordinary canonical change receipt; the normal bounded
   * repair drain remains the sole owner of structural and authority-dependent
   * one-hop admissions, and every later lifecycle hop remains restart-safe.
   */
  repairMissingTerminalStructuralDependency(input: Readonly<{
    parentRecordRef: string;
    parentProcessingGeneration: number;
    childRecordRef: string;
    childProcessingGeneration: number;
  }>): Promise<"repaired" | "replayed" | "unavailable"> {
    assertOpaque(input.parentRecordRef, "terminal dependency parent Record reference");
    assertOpaque(input.childRecordRef, "terminal dependency child Record reference");
    if (
      !Number.isSafeInteger(input.parentProcessingGeneration)
      || input.parentProcessingGeneration < 1
      || !Number.isSafeInteger(input.childProcessingGeneration)
      || input.childProcessingGeneration < 1
    ) throw new RangeError("terminal dependency generations must be positive integers");

    const syntheticChangeCommitment = this.options.commitments.recordChange({
      recordRef: input.childRecordRef,
      changeRef: `missing-terminal:sunset:v${input.childProcessingGeneration}`,
    });
    const exactGenerationCommitments = [
      syntheticChangeCommitment,
      this.options.commitments.recordChange({
        recordRef: input.childRecordRef,
        changeRef:
          `lifecycle:current:sunset:v${input.childProcessingGeneration}`,
      }),
      this.options.commitments.recordChange({
        recordRef: input.childRecordRef,
        changeRef:
          `lifecycle:stale:sunset:v${input.childProcessingGeneration}`,
      }),
    ];
    return this.options.handle.transaction(async (tx) => {
      const priorRepair = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          change_commitment:
            reflectionRecordDependencyChangeRepairs.changeCommitment,
        })
          .from(reflectionRecordDependencyChangeRepairs)
          .where(and(
            eq(
              reflectionRecordDependencyChangeRepairs.changedRecordId,
              input.childRecordRef,
            ),
            inArray(
              reflectionRecordDependencyChangeRepairs.changeCommitment,
              exactGenerationCommitments,
            ),
          ))
          .limit(1)
          .for("share"));
      if (priorRepair.length > 0) return "replayed" as const;

      const childRows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          lifecycle: reflectionRecords.lifecycle,
          disposition: reflectionRecords.disposition,
          processing_generation: reflectionRecords.processingGeneration,
        })
          .from(reflectionRecords)
          .where(eq(reflectionRecords.recordId, input.childRecordRef))
          .limit(1)
          .for("update"));
      const child = childRows[0];
      if (
        child === undefined
        || child.lifecycle !== "sunset"
        || child.disposition !== "available"
        || child.processing_generation !== input.childProcessingGeneration
      ) return "unavailable" as const;

      const childHeads = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          representation: reflectionRecordPayloadRepresentationHeads.representation,
        })
          .from(reflectionRecordPayloadRepresentationHeads)
          .where(eq(
            reflectionRecordPayloadRepresentationHeads.recordId,
            input.childRecordRef,
          ))
          .orderBy(asc(
            reflectionRecordPayloadRepresentationHeads.representation,
          )));
      if (
        childHeads.length !== 1
        || childHeads[0]?.representation !== "ordinary"
      ) return "unavailable" as const;
      const childUnsafePublication = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecordPublications.recordId,
        })
          .from(reflectionRecordPublications)
          .where(and(
            eq(reflectionRecordPublications.recordId, input.childRecordRef),
            ne(reflectionRecordPublications.state, "complete"),
          ))
          .limit(1));
      const childUnsafeReconciliation = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecordAuthorityReconciliations.recordId,
        })
          .from(reflectionRecordAuthorityReconciliations)
          .where(and(
            eq(
              reflectionRecordAuthorityReconciliations.recordId,
              input.childRecordRef,
            ),
            ne(reflectionRecordAuthorityReconciliations.state, "complete"),
          ))
          .limit(1));
      if (
        childUnsafePublication.length > 0
        || childUnsafeReconciliation.length > 0
      ) return "unavailable" as const;

      const childSuccessor = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          successor_record_id: reflectionRecordSuccessors.successorRecordId,
        })
          .from(reflectionRecordSuccessors)
          .where(eq(
            reflectionRecordSuccessors.predecessorRecordId,
            input.childRecordRef,
          ))
          .limit(1));
      if (childSuccessor.length > 0) return "unavailable" as const;

      const ordinaryHead = recordProductTypedDb.select({
        record_id: reflectionRecordPayloadRepresentationHeads.recordId,
      }).from(reflectionRecordPayloadRepresentationHeads).where(and(
        eq(
          reflectionRecordPayloadRepresentationHeads.recordId,
          reflectionRecords.recordId,
        ),
        eq(
          reflectionRecordPayloadRepresentationHeads.representation,
          "ordinary",
        ),
      ));
      const protectedHead = recordProductTypedDb.select({
        record_id: reflectionRecordPayloadRepresentationHeads.recordId,
      }).from(reflectionRecordPayloadRepresentationHeads).where(and(
        eq(
          reflectionRecordPayloadRepresentationHeads.recordId,
          reflectionRecords.recordId,
        ),
        eq(
          reflectionRecordPayloadRepresentationHeads.representation,
          "protected",
        ),
      ));
      const pendingPublication = recordProductTypedDb.select({
        record_id: reflectionRecordPublications.recordId,
      }).from(reflectionRecordPublications).where(and(
        eq(reflectionRecordPublications.recordId, reflectionRecords.recordId),
        ne(reflectionRecordPublications.state, "complete"),
      ));
      const pendingReconciliation = recordProductTypedDb.select({
        record_id: reflectionRecordAuthorityReconciliations.recordId,
      }).from(reflectionRecordAuthorityReconciliations).where(and(
        eq(
          reflectionRecordAuthorityReconciliations.recordId,
          reflectionRecords.recordId,
        ),
        ne(reflectionRecordAuthorityReconciliations.state, "complete"),
      ));
      const eligibleParent = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecords.recordId,
        })
          .from(reflectionRecordDependencies)
          .innerJoin(
            reflectionRecords,
            eq(
              reflectionRecords.recordId,
              reflectionRecordDependencies.parentRecordId,
            ),
          )
          .innerJoin(
            reflectionRecordSemanticWork,
            eq(
              reflectionRecordSemanticWork.recordId,
              reflectionRecords.recordId,
            ),
          )
          .where(and(
            eq(
              reflectionRecordDependencies.childRecordId,
              input.childRecordRef,
            ),
            eq(reflectionRecords.recordId, input.parentRecordRef),
            eq(
              reflectionRecords.processingGeneration,
              input.parentProcessingGeneration,
            ),
            eq(reflectionRecords.lifecycle, "current"),
            eq(reflectionRecords.disposition, "available"),
            gt(reflectionRecords.structuralHeight, 0),
            eq(reflectionRecords.producerPolicyVersion, "candidate-policy-v1"),
            eq(reflectionRecordSemanticWork.state, "complete"),
            eq(
              reflectionRecordSemanticWork.generation,
              reflectionRecordSemanticWork.completedGeneration,
            ),
            isNull(reflectionRecordSemanticWork.claimGeneration),
            isNull(reflectionRecordSemanticWork.leaseToken),
            isNull(reflectionRecordSemanticWork.leaseExpiresAt),
            isNull(reflectionRecordSemanticWork.acceptedModelBinding),
            isNull(reflectionRecordSemanticWork.organizerProposalCheckpoint),
            exists(ordinaryHead),
            notExists(protectedHead),
            notExists(pendingPublication),
            notExists(pendingReconciliation),
          ))
          .limit(1)
          .for("update", { of: reflectionRecordSemanticWork }));
      if (eligibleParent.length !== 1) return "unavailable" as const;

      const now = this.#clock();
      const inserted = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.insert(reflectionRecordDependencyChangeRepairs)
          .values({
            changeCommitment: syntheticChangeCommitment,
            changedRecordId: input.childRecordRef,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({
            target: reflectionRecordDependencyChangeRepairs.changeCommitment,
          })
          .returning({
            change_commitment:
              reflectionRecordDependencyChangeRepairs.changeCommitment,
          }));
      if (inserted.length !== 1) return "replayed" as const;
      return "repaired" as const;
    }, { isolationLevel: "serializable" });
  }

  async enqueue(input: Readonly<{
    logicalObjectRef: string;
    generation: number;
    recordRef: string;
    changeReason: SemanticChangeReason;
  }>): Promise<void> {
    const commitment = this.options.commitments.enqueue(input);
    await this.options.handle.transaction(async (tx) => {
      await admitSemanticWorkWithinTransaction(tx, {
        recordRef: input.recordRef,
        changeReason: input.changeReason,
        admissionCommitment: commitment,
        now: this.#clock(),
      });
    }, { isolationLevel: "read committed" });
  }

  /**
   * Admit bounded legacy one-child/many-current-parent conflicts for repair.
   *
   * The child can already be terminal or unavailable: immutable provenance
   * edges survive those transitions, and conflicting current parents still
   * have to be retired. Filtering the child here would make conflicts visible
   * to health reporting but permanently unreachable by repair.
   */
  admitParentConflictsPage(input: Readonly<{
    limit: number;
  }>): Promise<SemanticWorkRepairPage> {
    assertPageLimit(input.limit);
    return this.options.handle.transaction(async (tx) => {
      const rows = await tx.query(
        `WITH conflict_children AS MATERIALIZED (
           SELECT dependency.child_record_id
             FROM reflection_record_dependencies AS dependency
             JOIN reflection_records AS parent
               ON parent.record_id = dependency.parent_record_id
            WHERE parent.lifecycle = 'current'
              AND parent.disposition = 'available'
              AND NOT EXISTS (
                SELECT 1
                  FROM reflection_record_semantic_work AS admitted
                 WHERE admitted.record_id = dependency.child_record_id
                   AND admitted.change_reason = 'parent_conflict'
                   AND admitted.state <> 'complete'
              )
           GROUP BY dependency.child_record_id
           HAVING count(*) > 1 AND count(*) <= $2
            ORDER BY dependency.child_record_id
            LIMIT $1
         )
         SELECT conflict.child_record_id, parent.record_id AS parent_record_id,
                parent.processing_generation
           FROM conflict_children AS conflict
           JOIN reflection_record_dependencies AS dependency
             ON dependency.child_record_id = conflict.child_record_id
           JOIN reflection_records AS parent
             ON parent.record_id = dependency.parent_record_id
            AND parent.lifecycle = 'current'
            AND parent.disposition = 'available'
          ORDER BY conflict.child_record_id, parent.record_id`,
        [input.limit, PARENT_CONFLICT_REPAIR_POLICY_V1.maximumParents],
      );
      const conflicts = parentConflictCoordinates(rows);
      const now = this.#clock();
      let admitted = 0;
      for (const [childRecordRef, parents] of conflicts) {
        if (parents.length > PARENT_CONFLICT_REPAIR_POLICY_V1.maximumParents) {
          continue;
        }
        const result = await admitSemanticWorkWithinTransaction(tx, {
          recordRef: childRecordRef,
          changeReason: "parent_conflict",
          admissionCommitment: this.options.commitments.parentConflict({
            childRecordRef,
            parents,
          }),
          now,
        });
        if (result.admitted) admitted += 1;
      }
      return { admitted };
    }, { isolationLevel: "read committed" });
  }

  /**
   * Symmetrically retire every conflicting derived parent and re-admit the
   * union of their current Record support. Immutable edges remain provenance;
   * only effective lifecycle and semantic work advance.
   */
  resolveParentConflict(input: Readonly<{
    claim: DurableSleepClaim;
    signal?: AbortSignal;
  }>): Promise<DurableParentConflictResolutionResult> {
    if (input.signal?.aborted) {
      return Promise.resolve({
        status: "unavailable",
        failureCode: "candidate_unavailable",
        failureDetail: "parent_conflict_storage_unavailable",
      });
    }
    return this.options.handle.transaction(async (tx) => {
      const now = this.#clock();
      const lease = await tx.query(
        `SELECT 1 AS found
           FROM reflection_record_semantic_work
          WHERE record_id = $1 AND generation = $2
            AND claim_generation = $2 AND lease_token = $3
            AND state = 'claimed' AND lease_expires_at > $4
          FOR UPDATE`,
        [input.claim.recordRef, input.claim.generation, input.claim.leaseToken, now],
      );
      if (lease.length !== 1) return { status: "not_applicable" as const };

      const initialParents = await currentConflictParents(
        tx,
        input.claim.recordRef,
        PARENT_CONFLICT_REPAIR_POLICY_V1.maximumParents + 1,
      );
      if (initialParents.length <= 1) return { status: "not_applicable" as const };
      if (initialParents.length > PARENT_CONFLICT_REPAIR_POLICY_V1.maximumParents) {
        return parentConflictCapacityExceeded();
      }
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended(lock_id, 0))
           FROM (
             SELECT DISTINCT lock_id
               FROM unnest($1::text[]) AS lock_id
              ORDER BY lock_id
           ) AS ordered_locks`,
        [[input.claim.recordRef, ...initialParents.map((parent) => parent.recordRef)]],
      );
      const parents = await currentConflictParents(
        tx,
        input.claim.recordRef,
        PARENT_CONFLICT_REPAIR_POLICY_V1.maximumParents + 1,
      );
      if (parents.length <= 1) return { status: "not_applicable" as const };
      if (
        parents.length > PARENT_CONFLICT_REPAIR_POLICY_V1.maximumParents
        || !sameParentCoordinates(initialParents, parents)
      ) return parentConflictCapacityExceeded();

      const supportRows = await tx.query(
        `SELECT DISTINCT dependency.child_record_id
           FROM reflection_record_dependencies AS dependency
           JOIN reflection_records AS child
             ON child.record_id = dependency.child_record_id
          WHERE dependency.parent_record_id = ANY($1::text[])
            AND child.lifecycle = 'current'
            AND child.disposition = 'available'
          ORDER BY dependency.child_record_id
          LIMIT $2`,
        [
          parents.map((parent) => parent.recordRef),
          PARENT_CONFLICT_REPAIR_POLICY_V1.maximumSupportRecords + 1,
        ],
      );
      if (supportRows.length > PARENT_CONFLICT_REPAIR_POLICY_V1.maximumSupportRecords) {
        return parentConflictCapacityExceeded();
      }
      const supportRecordRefs = supportRows.map((row) =>
        rowString(row, "child_record_id")
      );
      for (const parent of parents) {
        const transitioned = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.update(reflectionRecords)
            .set({
              lifecycle: "resolved",
              processingGeneration: sql`${reflectionRecords.processingGeneration} + 1`,
              updatedAt: sql`greatest(${reflectionRecords.updatedAt}, ${now})`,
            })
            .where(and(
              eq(reflectionRecords.recordId, parent.recordRef),
              eq(reflectionRecords.processingGeneration, parent.processingGeneration),
              eq(reflectionRecords.lifecycle, "current"),
              eq(reflectionRecords.disposition, "available"),
            ))
            .returning({ record_id: reflectionRecords.recordId }));
        if (transitioned.length !== 1) {
          // Throw so the serializable transaction rolls every earlier
          // transition back when any generation fence loses a race.
          throw new Error("parent_conflict_transition_race");
        }
      }
      for (const parent of parents) {
        await this.recordChangedWithinTransaction(tx, {
          recordRef: parent.recordRef,
          changeRef:
            `parent-conflict:${input.claim.recordRef}:v${parent.processingGeneration + 1}`,
        }, now);
      }
      let requeuedRecords = 0;
      for (const supportRecordRef of supportRecordRefs) {
        const admission = await admitSemanticWorkWithinTransaction(tx, {
          recordRef: supportRecordRef,
          changeReason: "revised",
          admissionCommitment: this.options.commitments.parentConflictRebuild({
            childRecordRef: input.claim.recordRef,
            supportRecordRef,
            parents,
          }),
          now,
        });
        if (admission.admitted) requeuedRecords += 1;
      }
      return {
        status: "applied" as const,
        retiredParents: parents.length,
        requeuedRecords,
      };
    }, { isolationLevel: "serializable" }).catch(() => ({
      status: "unavailable" as const,
      failureCode: "candidate_unavailable" as const,
      failureDetail: "parent_conflict_storage_unavailable" as const,
    }));
  }

  async claimNext(
    signal?: AbortSignal,
    options: Parameters<DurableSleepWorkPort["claimNext"]>[1] = {},
  ): Promise<DurableSleepClaimResult> {
    if (signal?.aborted) return { status: "empty" };
    const maximumStage = options.maximumStage
      ?? (options.includeOrganization === false ? "search_projection" : "organization");
    const maximumStageRank = SEMANTIC_STAGE_RANK[maximumStage];
    if (maximumStageRank === undefined) {
      throw new TypeError("Invalid semantic work maximum stage");
    }
    const representationAdmission = options.representationAdmission;
    if (representationAdmission !== undefined) {
      assertRepresentationAdmission(representationAdmission);
    }
    // Rotate through independent work, normal queue order, and shared proof
    // owners. A wave of aged followers can recheck without monopolizing the
    // queue while their proof remains live.
    this.#proofSchedulingTurn = (this.#proofSchedulingTurn + 1) % 6;
    const preferProofOwner = this.#proofSchedulingTurn % 3 === 0;
    const preferIndependent = this.#proofSchedulingTurn % 3 === 1;
    const preferReadyPrerequisite = this.#proofSchedulingTurn === 1;
    const mutationStartedAt = performance.now();
    const result: DurableSleepClaimResult = await this.options.handle.transaction(async (tx) => {
      const now = this.#clock();
      await executeTypedRecordProductQuery(tx, recordProductTypedDb
        .update(reflectionRecordSemanticWork)
        .set({
          state: "quarantined",
          claimGeneration: null,
          quarantineRound: sql`${reflectionRecordSemanticWork.quarantineRound} + 1`,
          leaseToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: null,
          recoverAfter: sql`${now}::timestamptz + least(
            ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1.maximumDelayMilliseconds}
              ::double precision,
            ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1.initialDelayMilliseconds}
              ::double precision * power(
              ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1.backoffMultiplier}
                ::double precision,
              ${reflectionRecordSemanticWork.quarantineRound}::double precision
            )
          ) * interval '1 millisecond'`,
          failureCode: sql`coalesce(
            ${reflectionRecordSemanticWork.failureCode}, 'unexpected_failure'
          )`,
          completedAt: null,
          updatedAt: sql`greatest(${reflectionRecordSemanticWork.updatedAt}, ${now})`,
        })
        .where(and(
          sql`exists (
            select 1 from reflection_records as record
             where record.record_id = ${reflectionRecordSemanticWork.recordId}
               and record.disposition = 'available'
          )`,
          sql`${reflectionRecordSemanticWork.attemptCount} >= ${MAXIMUM_ATTEMPTS}`,
          or(
            and(
              inArray(reflectionRecordSemanticWork.state, [
                "due",
                "checkpointed",
                "deferred",
              ]),
              sql`${reflectionRecordSemanticWork.nextAttemptAt} <= ${now}`,
            ),
            and(
              eq(reflectionRecordSemanticWork.state, "claimed"),
              sql`${reflectionRecordSemanticWork.leaseExpiresAt} <= ${now}`,
            ),
          ),
        )));
      const rows = await tx.query(
        `WITH candidate AS (
            WITH live_proof_owners AS MATERIALIZED (${liveSharedProofOwnersSql}),
            -- On alternate independent turns, inspect only 16 old jobs. The
            -- existing edge indexes support both directions without opening
            -- records or traversing any ancestor's dependencies recursively.
            prerequisite_shortlist AS MATERIALIZED (
              SELECT w.record_id, w.generation, w.xmin AS work_version, w.attempt_count,
                     GREATEST(w.due_since, w.updated_at) AS queue_age
              FROM reflection_record_semantic_work w
              JOIN reflection_records r ON r.record_id = w.record_id
              WHERE $10::boolean AND r.lifecycle = 'current' AND r.disposition = 'available'
                AND (
                  (w.stage = 'authority_projection' AND w.state IN ('due', 'checkpointed')
                    AND (w.waiting_reason IS NULL OR w.waiting_reason = 'authority'))
                  OR (w.state = 'checkpointed' AND w.waiting_reason = 'authority' AND w.change_reason = 'dependency_lost')
                )
                AND w.generation > coalesce(w.completed_generation, 0)
                AND w.next_attempt_at <= $1 AND w.attempt_count < $2
                AND (w.waiting_proof_generation IS NULL OR w.waiting_proof_generation = w.generation)
                AND ($6::text IS NULL OR $6 IN ('any', 'without_protected_head'))
                AND CASE w.stage WHEN 'authority_projection' THEN 0 WHEN 'search_projection' THEN 1
                  WHEN 'organization' THEN 2 ELSE 3 END <= $5
                AND NOT EXISTS (SELECT 1 FROM reflection_record_payload_representation_heads h
                                WHERE h.record_id = w.record_id AND h.representation = 'protected')
                AND NOT EXISTS (SELECT 1 FROM live_proof_owners o
                                WHERE o.root_record_id = w.record_id OR o.proof_target_key = w.waiting_proof_target)
              -- Serviced rows rotate behind untouched work even when a pause
              -- restores attempt_count without changing the original due date.
              ORDER BY w.attempt_count, GREATEST(w.due_since, w.updated_at), w.record_id
              LIMIT 16
            ), ready_prerequisite AS MATERIALIZED (
              SELECT s.record_id, s.generation, s.work_version FROM prerequisite_shortlist s
              WHERE NOT EXISTS (SELECT 1 FROM reflection_record_authority_projections p
                                WHERE p.record_id = s.record_id AND p.current)
                AND NOT EXISTS (SELECT 1 FROM reflection_record_authority_blocks b WHERE b.record_id = s.record_id)
                AND EXISTS (
                  WITH consumers AS MATERIALIZED (
                    SELECT edge.record_id FROM reflection_record_authority_dependencies edge
                    WHERE edge.dependency_record_id = s.record_id ORDER BY edge.record_id
                    LIMIT ${PREREQUISITE_HINT_EDGE_LIMIT + 1}
                  )
                  SELECT 1 FROM consumers
                  JOIN reflection_record_semantic_work waiter ON waiter.record_id = consumers.record_id
                  JOIN reflection_records consumer ON consumer.record_id = waiter.record_id
                  WHERE NOT EXISTS (SELECT 1 FROM consumers OFFSET ${PREREQUISITE_HINT_EDGE_LIMIT})
                    AND consumer.lifecycle = 'current' AND consumer.disposition = 'available'
                    AND waiter.state IN ('due','checkpointed') AND waiter.waiting_reason = 'authority'
                    AND waiter.generation > coalesce(waiter.completed_generation, 0)
                    AND (waiter.waiting_proof_generation IS NULL OR waiter.waiting_proof_generation = waiter.generation)
                )
                AND NOT EXISTS (
                  WITH inputs AS MATERIALIZED (
                    SELECT edge.dependency_record_id FROM reflection_record_authority_dependencies edge
                    WHERE edge.record_id = s.record_id ORDER BY edge.dependency_record_id
                    LIMIT ${PREREQUISITE_HINT_EDGE_LIMIT + 1}
                  )
                  (SELECT 1 FROM inputs OFFSET ${PREREQUISITE_HINT_EDGE_LIMIT})
                  UNION ALL
                  (SELECT 1 FROM inputs WHERE (
                    SELECT p.processing_state FROM reflection_record_authority_projections p
                    WHERE p.record_id = inputs.dependency_record_id AND p.current LIMIT 1
                  ) IS DISTINCT FROM 'current')
                )
              ORDER BY s.attempt_count, s.queue_age, s.record_id LIMIT 1
            )
            SELECT work.record_id, work.generation,
                  retained.proof_target_key AS retained_target, retained.parked_at,
                  work.projection_refresh_only,
                  work.state = 'quarantined' AS recovered_from_quarantine,
                  work.failure_code = 'authority_unavailable'
                    AND record.structural_height > 0
                    AND work.change_reason <> 'parent_conflict'
                    AND NOT work.projection_refresh_only AND work.narrowed_organizer_question IS NULL
                    AS reclassified_dependency_loss,
                  CASE
                    WHEN $6::text IS NULL THEN NULL
                    WHEN $6 = 'any' THEN 'ordinary'
                    WHEN $6 = 'without_protected_head'
                      AND protected_head.record_id IS NULL THEN 'ordinary'
                    WHEN $7 IN ('authority_projection', 'organization')
                      AND protected_head.record_id IS NOT NULL THEN 'protected'
                    ELSE NULL
                  END AS execution_representation,
                  CASE
                    WHEN $6 = 'any'
                      OR ($6 = 'without_protected_head'
                        AND protected_head.record_id IS NULL) THEN $5::integer
                    WHEN $7 IN ('authority_projection', 'organization')
                      AND protected_head.record_id IS NOT NULL
                      THEN LEAST($5::integer, CASE WHEN $7 = 'organization' THEN 2 ELSE 0 END)
                    ELSE NULL
                  END AS execution_maximum_stage
             FROM reflection_record_semantic_work AS work
             JOIN reflection_records AS record ON record.record_id = work.record_id
             LEFT JOIN reflection_record_payload_representation_heads AS protected_head
               ON protected_head.record_id = work.record_id
              AND protected_head.representation = 'protected'
             LEFT JOIN ready_prerequisite ready
               ON ready.record_id = work.record_id AND ready.generation = work.generation AND ready.work_version = work.xmin
             LEFT JOIN live_proof_owners AS retained
               -- FOR UPDATE can see a concurrently replaced version of the work row.
               -- Only reserve from the exact park observed in this statement.
               ON retained.root_record_id = work.record_id AND retained.work_version = work.xmin
              AND retained.parked_at IS NOT NULL
             LEFT JOIN live_proof_owners AS leader
               ON work.state IN ('due','checkpointed') AND work.waiting_reason = 'authority'
              AND work.waiting_proof_generation = work.generation
              AND leader.proof_target_key = work.waiting_proof_target
              AND leader.root_record_id <> work.record_id
              -- Once ordinary grace expires, a stage excluded by this poll
              -- cannot keep an admitted follower out of the runnable queue.
              AND (leader.within_grace OR CASE leader.owner_stage
                WHEN 'authority_projection' THEN 0 WHEN 'search_projection' THEN 1
                WHEN 'organization' THEN 2 ELSE 3 END <= $5::integer)
            WHERE record.disposition = 'available'
              AND (
                ($6::text IS NULL AND CASE work.stage
                  WHEN 'authority_projection' THEN 0
                  WHEN 'search_projection' THEN 1
                  WHEN 'organization' THEN 2
                  ELSE 3
                END <= $5::integer)
                OR ($6 = 'any' AND CASE work.stage
                  WHEN 'authority_projection' THEN 0
                  WHEN 'search_projection' THEN 1
                  WHEN 'organization' THEN 2
                  ELSE 3
                END <= $5::integer)
                OR ($6 = 'without_protected_head'
                  AND protected_head.record_id IS NULL
                  AND CASE work.stage
                    WHEN 'authority_projection' THEN 0
                    WHEN 'search_projection' THEN 1
                    WHEN 'organization' THEN 2
                    ELSE 3
                  END <= $5::integer)
                OR ($7 IN ('authority_projection', 'organization')
                  AND protected_head.record_id IS NOT NULL
                  AND CASE work.stage
                    WHEN 'authority_projection' THEN 0
                    WHEN 'search_projection' THEN 1
                    WHEN 'organization' THEN 2
                    ELSE 3
                  END <= LEAST($5::integer, CASE WHEN $7 = 'organization' THEN 2 ELSE 0 END))
              )
              AND (
                (work.attempt_count < $2
                  AND work.state IN ('due', 'checkpointed', 'deferred')
                  AND (work.next_attempt_at <= $1 OR ${PARKED_FRESH_ASSESSMENT} OR ${PARKED_NARROWED_QUESTION}))
                OR (work.attempt_count < $2
                  AND work.state = 'claimed' AND work.lease_expires_at <= $1)
                OR (work.state = 'quarantined' AND (
                  work.recover_after <= $1 OR ${PARKED_FRESH_ASSESSMENT} OR ${PARKED_NARROWED_QUESTION}
                  OR ${SETTLE_RETIRED_QUARANTINE}
                  OR work.recovery_policy_version < ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_VERSION}
                ))
              )
              AND (leader.root_record_id IS NULL OR work.updated_at <= $1::timestamptz - interval '2 minutes')
            ORDER BY CASE WHEN $9::boolean AND leader.root_record_id IS NOT NULL THEN 1 ELSE 0 END,
                     -- This only orders the regular claim. Admission, leases and
                     -- source access still run for the selected work generation.
                     CASE WHEN ready.record_id IS NOT NULL THEN 0 ELSE 1 END,
                     CASE WHEN $8::boolean THEN (
                       -- Accumulate priority for time spent waiting by the
                       -- owner and its dependents. Servicing the owner resets
                       -- its age. Independent and ordinary turns are unchanged.
                       SELECT greatest(0, extract(epoch FROM ($1::timestamptz - work.updated_at))) * (
                         SELECT 1 + count(*) FROM reflection_record_semantic_work waiter
                         WHERE waiter.waiting_proof_target = proof.proof_target_key
                           AND waiter.waiting_proof_generation = waiter.generation
                           AND waiter.state IN ('due','checkpointed') AND waiter.waiting_reason = 'authority'
                       )
                       FROM live_proof_owners AS proof
                       WHERE proof.root_record_id = work.record_id
                     ) END DESC NULLS LAST,
                     CASE
                       WHEN ${PARKED_FRESH_ASSESSMENT} THEN work.due_since
                       WHEN work.state = 'quarantined'
                         AND work.recovery_policy_version
                           < ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_VERSION}
                         THEN work.due_since
                       WHEN work.state = 'quarantined' AND ${SETTLE_RETIRED_QUARANTINE}
                         THEN LEAST(work.recover_after, record.updated_at)
                       WHEN work.state = 'quarantined' THEN work.recover_after
                       WHEN work.state = 'claimed'
                         AND work.lease_expires_at <= $1 THEN work.lease_expires_at
                       ELSE GREATEST(work.due_since, work.updated_at)
                     END ASC,
                     CASE
                       WHEN work.change_reason = 'parent_conflict' THEN 0
                       ELSE 1
                     END ASC,
                     CASE
                       WHEN work.state = 'claimed'
                         AND work.lease_expires_at <= $1 THEN 0
                       WHEN work.state = 'quarantined' THEN 2
                       ELSE 1
                     END ASC,
                     work.attempt_count ASC,
                     CASE work.change_reason
                       WHEN 'dependency_lost' THEN 2
                       WHEN 'revised' THEN 1
                       ELSE 0
                     END DESC,
                     GREATEST(work.due_since, work.updated_at),
                     work.record_id
            FOR UPDATE OF work SKIP LOCKED
            LIMIT 1
         ), reserve_dispatch AS (
           -- The claim and its one scheduling grace commit together. Only the
           -- retained manifest can be extended; its sealed evidence is untouched.
           UPDATE reflection_record_cold_proof_cells AS proof
              SET proof_owner_until = $1::timestamptz
             FROM candidate
            WHERE proof.root_record_id = candidate.record_id
              AND proof.generation = candidate.generation
              AND proof.kind = 'state' AND proof.cell_key = 'manifest'
              AND proof.proof_target_key = candidate.retained_target
              AND proof.expires_at > $1
              AND candidate.parked_at < proof.proof_owner_until
              AND proof.proof_owner_until < $1
         )
         UPDATE reflection_record_semantic_work AS work
            SET state = 'claimed',
                claim_generation = work.generation,
                change_reason = CASE
                  WHEN candidate.reclassified_dependency_loss
                    THEN 'dependency_lost'
                  ELSE work.change_reason
                END,
                projection_refresh_only = CASE
                  WHEN candidate.reclassified_dependency_loss THEN false
                  ELSE work.projection_refresh_only
                END,
                attempt_count = CASE
                  WHEN candidate.recovered_from_quarantine THEN 1
                  ELSE work.attempt_count + 1
                END,
                lease_token = $3,
                lease_expires_at = $4,
                next_attempt_at = null,
                recover_after = null,
                recovery_policy_version = GREATEST(
                  work.recovery_policy_version,
                  ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_VERSION}
                ),
                failure_code = null,
                failure_detail = null,
                waiting_reason = null,
                waiting_proof_target = null,
                waiting_proof_generation = null,
                completion_outcome = null,
                started_at = coalesce(work.started_at, $1),
                completed_at = null,
                updated_at = greatest(work.updated_at, $1)
           FROM candidate
          WHERE work.record_id = candidate.record_id
            AND (work.narrowed_organizer_question IS NULL OR set_config('nautilo.reflection_narrowed_questions', 'v1', true) = 'v1')
            AND (work.manual_recovery_id IS NULL OR set_config('nautilo.reflection_assessment_claims', 'v1', true) = 'v1')
        RETURNING work.record_id, work.generation, work.change_reason,
                  work.stage, work.lease_token, work.due_since, work.started_at,
                  candidate.recovered_from_quarantine,
                  candidate.execution_representation,
                  candidate.execution_maximum_stage,
                  work.projection_refresh_only,
                  work.accepted_model_binding,
                  work.accepted_model_binding_generation,
                  work.narrowed_organizer_question,
                  work.manual_recovery_id,
                  CASE WHEN work.manual_recovery_id IS NOT NULL THEN (
                    SELECT a.recovery_id FROM reflection_record_fresh_assessments a
                    WHERE a.record_id = work.record_id AND a.fresh_generation = work.generation
                  ) END AS fresh_assessment_id,
                  CASE WHEN work.manual_recovery_id IS NOT NULL THEN EXISTS (
                    SELECT 1 FROM reflection_summary_recoveries a WHERE a.record_id=work.record_id
                      AND a.source_generation=work.generation-1 AND a.recovery_id=work.manual_recovery_id
                  ) END AS single_summary_recovery`,
        [
          now,
          MAXIMUM_ATTEMPTS,
          randomUUID(),
          new Date(now.getTime() + this.#leaseMilliseconds),
          maximumStageRank,
          representationAdmission?.ordinary ?? null,
          representationAdmission?.protected ?? null,
          preferProofOwner,
          preferIndependent,
          preferReadyPrerequisite,
        ],
      );
      const row = rows[0];
      if (row === undefined) return { status: "empty" as const };
      const recordRef = rowString(row, "record_id");
      const changeReason = rowString(row, "change_reason");
      assertReason(changeReason);
      const stage = rowString(row, "stage");
      if (![
        "authority_projection",
        "search_projection",
        "organization",
      ].includes(stage)) throw new TypeError("Invalid semantic work stage");
      const executionRepresentation = row["execution_representation"];
      const executionMaximumStage = representationAdmission === undefined
        ? undefined
        : rowInteger(row, "execution_maximum_stage");
      if (
        representationAdmission !== undefined
        && (
          !["ordinary", "protected"].includes(String(executionRepresentation))
          || executionMaximumStage === undefined
          || executionMaximumStage < 0
          || executionMaximumStage > 2
        )
      ) throw new TypeError("Invalid semantic work execution selection");
      const rawBinding = row["accepted_model_binding"];
      const bindingGeneration = row["accepted_model_binding_generation"];
      if ((rawBinding === null) !== (bindingGeneration === null)) {
        throw new TypeError("Invalid semantic work model binding");
      }
      const manualRecoveryId = row["manual_recovery_id"];
      if (manualRecoveryId != null && typeof manualRecoveryId !== "string") {
        throw new TypeError("Invalid semantic work manual recovery identity");
      }
      const freshAssessmentId = row["fresh_assessment_id"];
      if (freshAssessmentId != null && freshAssessmentId !== manualRecoveryId) throw new DurableSleepOrganizationUnavailableError();
      let modelBatchFamilyKey = manualRecoveryId == null
        ? "fresh"
        : `manual-recovery:${manualRecoveryId}`;
      if (rawBinding !== null) {
        if (bindingGeneration !== rowInteger(row, "generation")) {
          throw new TypeError("Invalid semantic work model binding generation");
        }
        const binding = parseMemoryOperationBinding(rawBinding);
        if (binding.role !== "memoryReflection") {
          throw new TypeError("Invalid semantic work model binding role");
        }
        modelBatchFamilyKey = `binding:${Buffer.from(
          this.options.commitments.modelBinding({ binding }),
        ).toString("hex")}`;
      }
      return {
        status: "claimed" as const,
        claim: {
          logicalObjectRef: recordRef,
          generation: rowInteger(row, "generation"),
          recordRef,
          changeReason,
          stage: stage as DurableSleepClaim["stage"],
          leaseToken: rowString(row, "lease_token"),
          modelBatchFamilyKey,
          ...(row["narrowed_organizer_question"] == null ? {} : {
            narrowedOrganizerQuestion: parseNarrowedOrganizerQuestion(row["narrowed_organizer_question"], rowInteger(row, "generation")),
          }),
          ...(row["single_summary_recovery"] === true && typeof manualRecoveryId === "string" ? { singleSummaryRecovery: manualRecoveryId } : {}),
          ...(typeof freshAssessmentId === "string" ? { freshAssessmentId } : {}),
          ...(manualRecoveryId == null || freshAssessmentId != null ? {} : { operatorAuthorizedAttempt: true as const }),
          timing: {
            admittedAtEpochMs: rowDate(row, "due_since")!.getTime(),
            firstClaimedAtEpochMs: rowDate(row, "started_at")!.getTime(),
            claimedAtEpochMs: now.getTime(),
            claimStoreElapsedMs: 0,
          },
          ...(row["recovered_from_quarantine"] === true
            ? { recoveredFromQuarantine: true }
            : {}),
          ...(row["projection_refresh_only"] === true
            ? { projectionRefreshOnly: true }
            : {}),
        },
        ...(representationAdmission === undefined
          ? {}
          : {
              executionRepresentation:
                executionRepresentation as "ordinary" | "protected",
              maximumStage: (
                ["authority_projection", "search_projection", "organization"] as const
              )[executionMaximumStage!]!,
            }),
      };
    }, { isolationLevel: "read committed" });
    if (result.status === "empty") return result;
    return {
      status: "claimed",
      claim: {
        ...result.claim,
        timing: {
          ...result.claim.timing!,
          claimStoreElapsedMs: Math.max(
            0,
            Math.round(performance.now() - mutationStartedAt),
          ),
        },
      },
      ...(result.executionRepresentation === undefined
        ? {}
        : { executionRepresentation: result.executionRepresentation }),
      ...(result.maximumStage === undefined
        ? {}
        : { maximumStage: result.maximumStage }),
    };
  }

  #currentClaimPredicate(claim: DurableSleepClaim) {
    return and(
          claim.freshAssessmentId === undefined ? sql`not ${freeAssessmentWork}` : undefined,
          eq(reflectionRecordSemanticWork.recordId, claim.recordRef),
          eq(reflectionRecordSemanticWork.generation, claim.generation),
          eq(reflectionRecordSemanticWork.claimGeneration, claim.generation),
          eq(reflectionRecordSemanticWork.leaseToken, claim.leaseToken),
          eq(reflectionRecordSemanticWork.state, "claimed"),
          eq(reflectionRecordSemanticWork.stage, claim.stage),
          eq(reflectionRecordSemanticWork.changeReason, claim.changeReason),
          gt(reflectionRecordSemanticWork.leaseExpiresAt, this.#clock()),
          eq(reflectionRecords.disposition, "available"),
        );
  }

  #currentClaimQuery(claim: DurableSleepClaim) {
    return recordProductTypedDb.select({ record_id: reflectionRecordSemanticWork.recordId, lease_expires_at: reflectionRecordSemanticWork.leaseExpiresAt })
        .from(reflectionRecordSemanticWork)
        .innerJoin(reflectionRecords, eq(reflectionRecords.recordId, reflectionRecordSemanticWork.recordId))
        .where(this.#currentClaimPredicate(claim));
  }

  /** Metadata-only access check. Publication uses the locking sibling below. */
  async isClaimCurrent(claim: DurableSleepClaim): Promise<boolean> {
    if (claim.logicalObjectRef !== claim.recordRef) return false;
    if (claim.freshAssessmentId !== undefined) {
      try {
        await this.options.handle.transaction(async tx => {
          await checkFreshReflectionClaim(tx, claim, this.#clock());
        }, { isolationLevel: "serializable" });
        return true;
      } catch (error) {
        if (error instanceof DurableSleepOrganizationUnavailableError) return false;
        throw error;
      }
    }
    const rows = await executeTypedRecordProductQuery(this.options.handle, this.#currentClaimQuery(claim));
    return rows.length === 1;
  }

  /** A successful model call may outlive the lease that produced its proposal. */
  async readOrganizerProposalCheckpoint(claim: DurableSleepClaim, lockForPublication = false): Promise<Readonly<{
    sealed: Uint8Array;
    binding: MemoryOperationBinding;
  }> | null> {
    if (claim.logicalObjectRef !== claim.recordRef || claim.stage !== "organization") {
      throw new DurableSleepOrganizationUnavailableError();
    }
    const work = reflectionRecordSemanticWork;
    const query = recordProductTypedDb.select({
      organizer_proposal_checkpoint: work.organizerProposalCheckpoint,
      accepted_model_binding: work.acceptedModelBinding,
    }).from(work)
      .innerJoin(reflectionRecords, eq(reflectionRecords.recordId, work.recordId))
      .where(this.#currentClaimPredicate(claim));
    const [row] = await executeTypedRecordProductQuery(this.options.handle,
      lockForPublication ? query.for("update", {of: work}) : query);
    if (row === undefined) throw new DurableSleepOrganizationUnavailableError();
    if (row.organizer_proposal_checkpoint === null) return null;
    return {
      sealed: row.organizer_proposal_checkpoint,
      binding: parseMemoryOperationBinding(row.accepted_model_binding),
    };
  }

  /** Publish none of a shared provider batch until its validated answers are durable. */
  async saveOrganizerProposalCheckpoints(items: readonly Readonly<{
    claim: DurableSleepClaim;
    binding: MemoryOperationBinding;
    sealed: Uint8Array;
  }>[]): Promise<void> {
    const work = reflectionRecordSemanticWork;
    await this.options.handle.transaction(async tx => {
      // Match the lock order of accepted model binding.
      for (const { claim, binding, sealed } of [...items].sort((left, right) =>
        left.claim.recordRef.localeCompare(right.claim.recordRef))) {
        if (claim.logicalObjectRef !== claim.recordRef || claim.stage !== "organization") {
          throw new DurableSleepOrganizationUnavailableError();
        }
        const rows = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.update(work).set({ organizerProposalCheckpoint: sealed })
            .from(reflectionRecords).where(and(
              eq(reflectionRecords.recordId, work.recordId),
              this.#currentClaimPredicate(claim),
              eq(work.acceptedModelBindingGeneration, claim.generation),
              eq(work.acceptedModelBinding, binding),
              isNull(work.organizerProposalCheckpoint),
            )).returning({ recordId: work.recordId }));
        if (rows.length !== 1) throw new DurableSleepOrganizationUnavailableError();
      }
    }, { isolationLevel: "read committed" });
  }

  /**
   * Bind one exact Organizer provider operation to every claim in its model
   * family. A partial prior binding cannot acquire new siblings: only an
   * entirely fresh batch or a fully bound subset of one retained family is valid.
   */
  async bindAcceptedModelOperation(
    claims: readonly DurableSleepClaim[],
    resolve: () => Promise<MemoryOperationBinding>,
  ): Promise<MemoryOperationBinding> {
    if (claims.length < 1) throw new TypeError("Organizer model batch cannot be empty");
    const sorted = [...claims].sort((left, right) =>
      left.recordRef.localeCompare(right.recordRef)
    );
    if (
      sorted.some((claim) => claim.logicalObjectRef !== claim.recordRef)
      || sorted.some((claim, index) =>
        index > 0 && claim.recordRef === sorted[index - 1]!.recordRef
      )
    ) throw new TypeError("Organizer model batch claims must be unique Records");
    return this.options.handle.transaction(async (tx) => {
      const now = this.#clock();
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecordSemanticWork.recordId,
          generation: reflectionRecordSemanticWork.generation,
          claim_generation: reflectionRecordSemanticWork.claimGeneration,
          lease_token: reflectionRecordSemanticWork.leaseToken,
          lease_expires_at: reflectionRecordSemanticWork.leaseExpiresAt,
          state: reflectionRecordSemanticWork.state,
          stage: reflectionRecordSemanticWork.stage,
          change_reason: reflectionRecordSemanticWork.changeReason,
          narrowed_organizer_question: reflectionRecordSemanticWork.narrowedOrganizerQuestion,
          accepted_model_binding: reflectionRecordSemanticWork.acceptedModelBinding,
          accepted_model_binding_generation:
            reflectionRecordSemanticWork.acceptedModelBindingGeneration,
          free_assessment: freeAssessmentWork.as("free_assessment"),
          manual_recovery_id: reflectionRecordSemanticWork.manualRecoveryId,
          manual_recovery_source_generation:
            reflectionRecordSemanticWork.manualRecoverySourceGeneration,
          manual_recovery_service_model_id:
            reflectionRecordSemanticWork.manualRecoveryServiceModelId,
          manual_recovery_spent_at: reflectionRecordSemanticWork.manualRecoverySpentAt,
          disposition: reflectionRecords.disposition,
        }).from(reflectionRecordSemanticWork)
          .innerJoin(
            reflectionRecords,
            eq(reflectionRecords.recordId, reflectionRecordSemanticWork.recordId),
          )
          .where(inArray(
            reflectionRecordSemanticWork.recordId,
            sorted.map((claim) => claim.recordRef),
          ))
          .orderBy(asc(reflectionRecordSemanticWork.recordId))
          .for("update", { of: reflectionRecordSemanticWork }));
      if (rows.length !== sorted.length) throw new Error("Reflection model lease changed");
      const rowsByRecordRef = new Map(rows.map(row => [row.record_id, row]));
      if (rowsByRecordRef.size !== rows.length) {
        throw new Error("Reflection model lease changed");
      }
      const bindings: MemoryOperationBinding[] = [];
      for (const claim of sorted) {
        const row = rowsByRecordRef.get(claim.recordRef);
        if (row === undefined) throw new Error("Reflection model lease changed");
        const expiresAt = rowDate(
          { lease_expires_at: row["lease_expires_at"] },
          "lease_expires_at",
        );
        if (
          row["record_id"] !== claim.recordRef
          || row["generation"] !== claim.generation
          || row["claim_generation"] !== claim.generation
          || row["lease_token"] !== claim.leaseToken
          || row["state"] !== "claimed"
          || row["stage"] !== claim.stage
          || row["change_reason"] !== claim.changeReason
          || row["disposition"] !== "available"
          || expiresAt === null
          || expiresAt.getTime() <= now.getTime()
        ) throw new Error("Reflection model lease changed");
        const prepared = this.#preparedQuestions.get(claim);
        const retained = row.narrowed_organizer_question;
        if (prepared || retained) {
          if (sorted.length !== 1 || !prepared || row.manual_recovery_id != null || claim.stage !== "organization"
            || (retained && (retained.generation !== prepared.generation || retained.question !== prepared.question
              || retained.omitted !== prepared.omitted))
            || (!retained && row.accepted_model_binding != null)) {
            throw new DurableSleepOrganizationUnavailableError();
          }
        }
        const raw = row["accepted_model_binding"];
        const bindingGeneration = row["accepted_model_binding_generation"];
        if ((raw === null) !== (bindingGeneration === null)) {
          throw new Error("Reflection model binding is incoherent");
        }
        if (raw !== null) {
          if (bindingGeneration !== claim.generation) {
            throw new Error("Reflection model binding generation changed");
          }
          const binding = parseMemoryOperationBinding(raw);
          if (binding.role !== "memoryReflection") {
            throw new Error("Reflection model binding role changed");
          }
          bindings.push(binding);
        }
      }
      if (bindings.length !== 0 && bindings.length !== sorted.length) {
        throw new Error("Reflection model batch is partially bound");
      }
      if (sorted.some(claim => claim.freshAssessmentId !== undefined)
        || rows.some(row => row.free_assessment)) throw new DurableSleepOrganizationUnavailableError();
      const first = bindings[0];
      if (first !== undefined) {
        if (bindings.some((binding) =>
          JSON.stringify(binding) !== JSON.stringify(first)
        )) throw new Error("Reflection model batch binding changed");
        return first;
      }
      const recoveryRows = rows.filter(row => row["manual_recovery_id"] != null);
      if (recoveryRows.length !== 0 && recoveryRows.length !== rows.length) {
        throw new Error("Reflection manual recovery batch changed");
      }
      const recoveryId = recoveryRows[0]?.["manual_recovery_id"];
      const recoveryModelId = recoveryRows[0]?.["manual_recovery_service_model_id"];
      if (recoveryRows.length > 0 && (
        typeof recoveryId !== "string"
        || typeof recoveryModelId !== "string"
        || recoveryModelId.length === 0
        || recoveryRows.some(row => row["manual_recovery_id"] !== recoveryId
          || row["manual_recovery_service_model_id"] !== recoveryModelId
          || row["manual_recovery_spent_at"] !== null
          || !Number.isSafeInteger(row["manual_recovery_source_generation"])
          || Number(row["manual_recovery_source_generation"])
            !== Number(row["generation"]) - 1
        )
      )) throw new Error("Reflection manual recovery authorization changed");
      const resolved = parseMemoryOperationBinding(await resolve());
      if (resolved.role !== "memoryReflection") {
        throw new TypeError("Reflection model binding role is invalid");
      }
      if (recoveryRows.length > 0 && resolved.kind !== "service") {
        throw new DurableSleepOrganizationUnavailableError();
      }
      const accepted: MemoryOperationBinding = recoveryRows.length > 0
        ? { ...resolved, modelId: recoveryModelId! }
        : resolved;
      for (const claim of sorted) {
        const updated = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.update(reflectionRecordSemanticWork)
            .set({
              ...(this.#preparedQuestions.has(claim) && { narrowedOrganizerQuestion: this.#preparedQuestions.get(claim)! }),
              acceptedModelBinding: accepted,
              acceptedModelBindingGeneration: claim.generation,
              updatedAt: sql`greatest(${reflectionRecordSemanticWork.updatedAt}, ${now})`,
            })
            .where(and(
              eq(reflectionRecordSemanticWork.recordId, claim.recordRef),
              eq(reflectionRecordSemanticWork.generation, claim.generation),
              eq(reflectionRecordSemanticWork.claimGeneration, claim.generation),
              eq(reflectionRecordSemanticWork.leaseToken, claim.leaseToken),
              eq(reflectionRecordSemanticWork.state, "claimed"),
              isNull(reflectionRecordSemanticWork.acceptedModelBinding),
              isNull(reflectionRecordSemanticWork.acceptedModelBindingGeneration),
              recoveryRows.length === 0
                ? undefined
                : eq(reflectionRecordSemanticWork.manualRecoveryId, recoveryId!),
              recoveryRows.length === 0
                ? undefined
                : isNull(reflectionRecordSemanticWork.manualRecoverySpentAt),
              gt(reflectionRecordSemanticWork.leaseExpiresAt, now),
            ))
            .returning({ record_id: reflectionRecordSemanticWork.recordId }));
        if (updated.length !== 1) throw new Error("Reflection model lease changed");
      }
      return accepted;
    }, { isolationLevel: "serializable" });
  }

  async assertSummaryDispatchCurrent(claim: DurableSleepClaim, dependencies: readonly DurableModelExposureDependency[] | undefined) {
    const id = claim.singleSummaryRecovery;
    if (!id || claim.logicalObjectRef !== claim.recordRef) throw new DurableSleepOrganizationUnavailableError();
    const leaseExpiresAt = await this.options.handle.transaction(async tx => {
      if (!await verifySingleSummarySpend(tx, id, [claim.recordRef],
        dependencies, this.options.summaryRecoveryCheck, true, true)) return null;
      // Keep the source locks through the exact lease read. A row changed since
      // the evidence snapshot cannot be locked under repeatable read.
      const rows = await executeTypedRecordProductQuery(tx,
        this.#currentClaimQuery(claim).for("share", { of: reflectionRecordSemanticWork }));
      return rows.length === 1 ? rowDate(rows[0]!, "lease_expires_at") : null;
    }, { isolationLevel: "repeatable read" }).catch((error: unknown) => {
        // A source or the lease changed, or a lock conflicted with this proof.
        if (error && typeof error === "object" && "code" in error
          && (error.code === "40001" || error.code === "40P01" || error.code === "55P03")) return null;
        throw error;
    });
    // The lock read or COMMIT can outlive the lease.
    if (leaseExpiresAt === null || leaseExpiresAt <= this.#clock()) {
      throw new DurableSleepOrganizationUnavailableError();
    }
  }

  /**
   * Consume one operator-authorized provider attempt at the last durable
   * boundary before dispatch. Binding a model is deliberately separate: a
   * cooldown, replay-safety check, or lost lease must not spend the click.
   *
   * A stamped receipt is never reusable. This also expires receipts written
   * by the older bind-time implementation without guessing whether a wire was
   * reached. Same-generation markers belong to conditional saved-proposal
   * recovery and cannot authorize a fresh model invocation.
   */
  async consumeManualProviderAttempt(
    claims: readonly DurableSleepClaim[],
    exposure?: Readonly<{dependencies: readonly DurableModelExposureDependency[] | undefined; wireKind: "primary" | "repair"}>,
  ): Promise<"not_applicable" | "consumed" | "blocked" | "evidence_changed"> {
    if (claims.length === 0) throw new TypeError("Reflection model batch cannot be empty");
    const sorted = [...claims].sort((left, right) =>
      left.recordRef.localeCompare(right.recordRef)
    );
    if (new Set(sorted.map(claim => claim.recordRef)).size !== sorted.length) {
      throw new TypeError("Reflection model batch contains duplicate records");
    }
    return this.options.handle.transaction(async tx => {
      const now = this.#clock();
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecordSemanticWork.recordId,
          generation: reflectionRecordSemanticWork.generation,
          claim_generation: reflectionRecordSemanticWork.claimGeneration,
          lease_token: reflectionRecordSemanticWork.leaseToken,
          lease_expires_at: reflectionRecordSemanticWork.leaseExpiresAt,
          state: reflectionRecordSemanticWork.state,
          stage: reflectionRecordSemanticWork.stage,
          change_reason: reflectionRecordSemanticWork.changeReason,
          disposition: reflectionRecords.disposition,
          accepted_model_binding: reflectionRecordSemanticWork.acceptedModelBinding,
          accepted_model_binding_generation:
            reflectionRecordSemanticWork.acceptedModelBindingGeneration,
          free_assessment: freeAssessmentWork.as("free_assessment"),
          manual_recovery_id: reflectionRecordSemanticWork.manualRecoveryId,
          manual_recovery_source_generation:
            reflectionRecordSemanticWork.manualRecoverySourceGeneration,
          manual_recovery_service_model_id:
            reflectionRecordSemanticWork.manualRecoveryServiceModelId,
          manual_recovery_spent_at: reflectionRecordSemanticWork.manualRecoverySpentAt,
        }).from(reflectionRecordSemanticWork)
          .innerJoin(
            reflectionRecords,
            eq(reflectionRecords.recordId, reflectionRecordSemanticWork.recordId),
          )
          .where(inArray(
            reflectionRecordSemanticWork.recordId,
            sorted.map(claim => claim.recordRef),
          ))
          .orderBy(asc(reflectionRecordSemanticWork.recordId))
          .for("update", { of: reflectionRecordSemanticWork }));
      if (rows.length !== sorted.length) return "blocked";
      const rowsByRecordRef = new Map(rows.map(row => [row.record_id, row]));
      if (rowsByRecordRef.size !== rows.length) return "blocked";
      for (const claim of sorted) {
        const row = rowsByRecordRef.get(claim.recordRef);
        if (row === undefined) return "blocked";
        const expiresAt = rowDate(
          { lease_expires_at: row.lease_expires_at },
          "lease_expires_at",
        );
        if (
          row.record_id !== claim.recordRef
          || row.generation !== claim.generation
          || row.claim_generation !== claim.generation
          || row.lease_token !== claim.leaseToken
          || row.state !== "claimed"
          || row.stage !== claim.stage
          || row.change_reason !== claim.changeReason
          || row.disposition !== "available"
          || expiresAt === null
          || expiresAt.getTime() <= now.getTime()
        ) return "blocked";
      }
      if (sorted.some(claim => claim.freshAssessmentId !== undefined) || rows.some(row => row.free_assessment)) return "blocked";
      const recoveryRows = rows.filter(row => row.manual_recovery_id !== null);
      if (recoveryRows.length === 0) return "not_applicable";
      if (recoveryRows.length !== rows.length) return "blocked";
      const recoveryId = recoveryRows[0]!.manual_recovery_id;
      if (typeof recoveryId !== "string") return "blocked";
      for (const row of recoveryRows) {
        const binding = row.accepted_model_binding === null
          ? null
          : parseMemoryOperationBinding(row.accepted_model_binding);
        if (
          row.manual_recovery_id !== recoveryId
          || row.manual_recovery_spent_at !== null
          || row.manual_recovery_source_generation !== row.generation - 1
          || row.accepted_model_binding_generation !== row.generation
          || binding?.kind !== "service"
          || binding.role !== "memoryReflection"
          || binding.modelId !== row.manual_recovery_service_model_id
        ) return "blocked";
      }
      if (!await verifySingleSummarySpend(tx, recoveryId, sorted.map(claim => claim.recordRef),
        exposure?.dependencies, this.options.summaryRecoveryCheck, exposure?.wireKind === "primary")) return "evidence_changed";
      for (const claim of sorted) {
        const consumed = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.update(reflectionRecordSemanticWork)
            .set({
              manualRecoverySpentAt: now,
              updatedAt: sql`greatest(${reflectionRecordSemanticWork.updatedAt}, ${now})`,
            })
            .where(and(
              eq(reflectionRecordSemanticWork.recordId, claim.recordRef),
              eq(reflectionRecordSemanticWork.generation, claim.generation),
              eq(reflectionRecordSemanticWork.claimGeneration, claim.generation),
              eq(reflectionRecordSemanticWork.leaseToken, claim.leaseToken),
              eq(reflectionRecordSemanticWork.state, "claimed"),
              eq(reflectionRecordSemanticWork.manualRecoveryId, recoveryId),
              eq(
                reflectionRecordSemanticWork.manualRecoverySourceGeneration,
                claim.generation - 1,
              ),
              isNull(reflectionRecordSemanticWork.manualRecoverySpentAt),
              gt(reflectionRecordSemanticWork.leaseExpiresAt, now),
            ))
            .returning({ record_id: reflectionRecordSemanticWork.recordId }));
        if (consumed.length !== 1) {
          throw new Error("Reflection manual recovery attempt changed");
        }
      }
      return "consumed";
    // Exact row locks plus the spent-at CAS serialize callers without a
    // predicate read. READ COMMITTED lets the second caller observe the first
    // stamp instead of surfacing a retryable 40001 after it waited on the lock.
    }, { isolationLevel: "read committed" });
  }

  async settleCurrentState(input: Readonly<{
    claim: DurableSleepClaim;
  }>): Promise<DurableSleepSettlementResult> {
    if (input.claim.logicalObjectRef !== input.claim.recordRef) {
      return { status: "lease_lost" };
    }
    const mutationStartedAt = performance.now();
    const result = await this.options.handle.transaction(async (tx) => {
      const now = this.#clock();
      const freshCovered = input.claim.freshAssessmentId ? await checkFreshReflectionClaim(tx, input.claim, now) : undefined;
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [input.claim.recordRef],
      );
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          generation: reflectionRecordSemanticWork.generation,
          completed_generation: reflectionRecordSemanticWork.completedGeneration,
          claim_generation: reflectionRecordSemanticWork.claimGeneration,
          lease_token: reflectionRecordSemanticWork.leaseToken,
          lease_expires_at: reflectionRecordSemanticWork.leaseExpiresAt,
          state: reflectionRecordSemanticWork.state,
          stage: reflectionRecordSemanticWork.stage,
          change_reason: reflectionRecordSemanticWork.changeReason,
          projection_refresh_only: reflectionRecordSemanticWork.projectionRefreshOnly,
          free_assessment: freeAssessmentWork.as("free_assessment"),
          lifecycle: reflectionRecords.lifecycle,
          disposition: reflectionRecords.disposition,
        }).from(reflectionRecordSemanticWork)
          .innerJoin(
            reflectionRecords,
            eq(reflectionRecords.recordId, reflectionRecordSemanticWork.recordId),
          )
          .where(eq(reflectionRecordSemanticWork.recordId, input.claim.recordRef))
          .for("update"));
      const row = rows[0];
      if (row === undefined || (row.free_assessment && freshCovered === undefined)) return { status: "lease_lost" as const };
      const generation = rowInteger(row, "generation");
      if (generation > input.claim.generation) return { status: "superseded" as const };
      if (generation < input.claim.generation) return { status: "lease_lost" as const };
      if (rowInteger(row, "completed_generation") >= input.claim.generation) {
        return {
          status: "settled" as const,
          reason: "publication_reconciled" as const,
          completedAtEpochMs: now.getTime(),
        };
      }
      if (row["disposition"] !== "available") {
        return { status: "lease_lost" as const };
      }
      const leaseExpiresAt = rowDate(row, "lease_expires_at");
      if (
        row["claim_generation"] !== input.claim.generation
        || row["lease_token"] !== input.claim.leaseToken
        || row["state"] !== "claimed"
        || row["stage"] !== input.claim.stage
        || row["change_reason"] !== input.claim.changeReason
        || leaseExpiresAt === null
        || leaseExpiresAt.getTime() <= now.getTime()
      ) return { status: "lease_lost" as const };

      let reason: "record_lifecycle_obsolete" | "already_covered" | undefined;
      if (
        row["disposition"] === "available"
        && ["superseded", "resolved", "sunset"].includes(String(row["lifecycle"]))
      ) {
        reason = "record_lifecycle_obsolete";
      } else if (freshCovered === true) {
        reason = "already_covered";
      } else if (
        freshCovered === undefined && row["disposition"] === "available"
        && row["lifecycle"] === "current"
        && ["created", "revised"].includes(input.claim.changeReason)
        && row["projection_refresh_only"] !== true
      ) {
        const parents = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.select({
            record_id: settlementParentRecords.recordId,
          }).from(reflectionRecordDependencies)
            .innerJoin(
              settlementParentRecords,
              eq(
                settlementParentRecords.recordId,
                reflectionRecordDependencies.parentRecordId,
              ),
            )
            .where(and(
              eq(reflectionRecordDependencies.childRecordId, input.claim.recordRef),
              eq(settlementParentRecords.disposition, "available"),
              eq(settlementParentRecords.lifecycle, "current"),
            ))
            .orderBy(asc(settlementParentRecords.recordId))
            .limit(2));
        if (parents.length === 1) reason = "already_covered";
      }
      if (reason === undefined) return { status: "active" as const };

      const updated = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.update(reflectionRecordSemanticWork)
          .set({
            state: "complete",
            completedGeneration: reflectionRecordSemanticWork.generation,
            claimGeneration: null,
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: null,
            quarantineRound: 0,
            recoverAfter: null,
            failureCode: null,
            failureDetail: null,
            waitingReason: null,
            ordinaryFallbackReason: null,
            completionOutcome: reason,
            organizerProposalCheckpoint: null,
            completedAt: now,
            updatedAt: sql`greatest(${reflectionRecordSemanticWork.updatedAt}, ${now})`,
          })
          .where(and(
            eq(reflectionRecordSemanticWork.recordId, input.claim.recordRef),
            eq(reflectionRecordSemanticWork.generation, input.claim.generation),
            eq(reflectionRecordSemanticWork.claimGeneration, input.claim.generation),
            eq(reflectionRecordSemanticWork.leaseToken, input.claim.leaseToken),
            eq(reflectionRecordSemanticWork.state, "claimed"),
            gt(reflectionRecordSemanticWork.leaseExpiresAt, now),
          ))
          .returning({ record_id: reflectionRecordSemanticWork.recordId }));
      return updated.length === 1
        ? { status: "settled" as const, reason, completedAtEpochMs: now.getTime() }
        : this.#miss(tx, input.claim);
    }, { isolationLevel: "serializable" });
    if (result.status !== "settled" || result.completedAtEpochMs === undefined) {
      return result;
    }
    return {
      status: "settled",
      reason: result.reason,
      timing: {
        completedAtEpochMs: result.completedAtEpochMs,
        mutationElapsedMs: Math.max(0, Math.round(performance.now() - mutationStartedAt)),
      },
    };
  }

  /** Keep the exact worker lease current through a product publication commit. */
  async withClaimPublicationFence<Value>(
    claim: DurableSleepClaim,
    use: (tx: RecordProductPostgresExecutor) => Promise<Value>,
  ): Promise<Readonly<{status: "current"; value: Value} | {status: "stale"}>> {
    if (claim.freshAssessmentId !== undefined || claim.logicalObjectRef !== claim.recordRef) return {status: "stale"};
    return this.options.handle.transaction(async tx => {
      const locked = await executeTypedRecordProductQuery(tx,
        this.#currentClaimQuery(claim).for("update", {of: reflectionRecordSemanticWork}));
      if (locked.length !== 1) return {status: "stale"} as const;
      const value = await use(tx);
      // The held row prevents another worker replacing the lease. Product
      // publication can legitimately supersede its own work generation.
      const expiresAt = new Date(locked[0]!["lease_expires_at"] as string | Date).getTime();
      if (!Number.isFinite(expiresAt) || this.#clock().getTime() >= expiresAt) {
        throw new Error("Reflection publication lease expired");
      }
      return {status: "current", value} as const;
    }, {isolationLevel: "read committed"});
  }

  checkpoint(input: Readonly<{
    claim: DurableSleepClaim;
    completedStage: "authority_projection" | "search_projection";
  }>): Promise<DurableSleepLeaseResult> {
    if (input.claim.stage !== input.completedStage) {
      return Promise.resolve({ status: "lease_lost" });
    }
    const completesProjectionRefresh = input.completedStage === "search_projection"
      && input.claim.projectionRefreshOnly === true;
    const nextStage = input.completedStage === "authority_projection"
      ? "search_projection"
      : "organization";
    return this.#claimedMutation(input.claim, async (tx, now) => {
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.update(reflectionRecordSemanticWork)
          .set({
            stage: completesProjectionRefresh ? "search_projection" : nextStage,
            state: completesProjectionRefresh ? "complete" : "checkpointed",
            completedGeneration: completesProjectionRefresh
              ? input.claim.generation
              : undefined,
            claimGeneration: null,
            attemptCount: 0,
            quarantineRound: completesProjectionRefresh ? 0 : undefined,
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: completesProjectionRefresh ? null : now,
            recoverAfter: null,
            failureCode: null,
            failureDetail: null,
            waitingReason: null,
            completionOutcome: completesProjectionRefresh ? "completed" : null,
            completedAt: completesProjectionRefresh ? now : null,
            updatedAt: sql`greatest(${reflectionRecordSemanticWork.updatedAt}, ${now})`,
          })
          .where(and(
            eq(reflectionRecordSemanticWork.recordId, input.claim.recordRef),
            eq(reflectionRecordSemanticWork.generation, input.claim.generation),
            eq(reflectionRecordSemanticWork.claimGeneration, input.claim.generation),
            eq(reflectionRecordSemanticWork.leaseToken, input.claim.leaseToken),
            eq(reflectionRecordSemanticWork.state, "claimed"),
            gt(reflectionRecordSemanticWork.leaseExpiresAt, now),
            eq(reflectionRecordSemanticWork.stage, input.completedStage),
          ))
          .returning({ record_id: reflectionRecordSemanticWork.recordId }));
      return rows.length === 1;
    });
  }

  pause(
    input: Parameters<DurableSleepWorkPort["pause"]>[0],
  ): Promise<DurableSleepLeaseResult> {
    return this.#claimedMutation(input.claim, async (tx, now) => {
      if (
        input.nextAttemptAt !== undefined
        && input.retryAfterSchedulerDelay === true
      ) {
        throw new TypeError(
          "Semantic work pause cannot combine an exact timestamp with the scheduler retry delay",
        );
      }
      if (
        input.nextAttemptAt !== undefined
        && (
          !Number.isSafeInteger(input.nextAttemptAt)
          || input.nextAttemptAt <= now.getTime()
          || input.nextAttemptAt > MAXIMUM_DATE_EPOCH_MILLISECONDS
        )
      ) {
        throw new RangeError(
          "Semantic work next attempt must be a future bounded timestamp",
        );
      }
      const nextAttemptAt = input.retryAfterSchedulerDelay === true
        ? new Date(now.getTime() + this.#retryMilliseconds)
        : input.nextAttemptAt === undefined
          ? now
          : new Date(input.nextAttemptAt);
      const state = input.claim.stage === "authority_projection" ? "due" : "checkpointed";
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.update(reflectionRecordSemanticWork)
          .set({
            state,
            claimGeneration: null,
            attemptCount: sql`greatest(${reflectionRecordSemanticWork.attemptCount} - 1, 0)`,
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt,
            recoverAfter: null,
            failureCode: null,
            failureDetail: null,
            waitingReason: input.waitingReason ?? null,
            completionOutcome: null,
            completedAt: null,
            updatedAt: sql`greatest(${reflectionRecordSemanticWork.updatedAt}, ${now})`,
          })
          .where(and(
            eq(reflectionRecordSemanticWork.recordId, input.claim.recordRef),
            eq(reflectionRecordSemanticWork.generation, input.claim.generation),
            eq(reflectionRecordSemanticWork.claimGeneration, input.claim.generation),
            eq(reflectionRecordSemanticWork.leaseToken, input.claim.leaseToken),
            eq(reflectionRecordSemanticWork.state, "claimed"),
            gt(reflectionRecordSemanticWork.leaseExpiresAt, now),
          ))
          .returning({ record_id: reflectionRecordSemanticWork.recordId }));
      return rows.length === 1;
    });
  }

  /**
   * Commit a verified semantic product effect in its owning transaction. Unlike
   * a worker acknowledgement, recovery has no live process lease. Its caller
   * must authenticate the saved result and hold the exact source-generation
   * fence; newer admitted work is preserved rather than completed by replay.
   */
  async completeVerifiedGeneration(input: Readonly<{recordRef: string; generation: number}>): Promise<void> {
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
      throw new TypeError("Verified semantic generation must be positive");
    }
    await this.options.handle.transaction(async tx => {
      const table = reflectionRecordSemanticWork;
      const rows = await executeTypedRecordProductQuery(tx, recordProductTypedDb.select({
        generation: table.generation, completedGeneration: table.completedGeneration,
      }).from(table).where(eq(table.recordId, input.recordRef)).for("update"));
      const row = rows[0];
      if (rows.length !== 1 || row === undefined || row.generation < input.generation) {
        throw new Error("Verified semantic completion has no matching source generation");
      }
      if (row.completed_generation >= input.generation) return;
      const current = row.generation === input.generation;
      await executeTypedRecordProductQuery(tx, recordProductTypedDb.update(table).set({
        completedGeneration: input.generation,
        ...(current ? {state: "complete" as const, claimGeneration: null, leaseToken: null,
          leaseExpiresAt: null, nextAttemptAt: null, quarantineRound: 0, recoverAfter: null,
          failureCode: null, failureDetail: null, waitingReason: null,
          ordinaryFallbackReason: null, completionOutcome: "completed" as const,
          organizerProposalCheckpoint: null,
          completedAt: sql`now()`} : {}),
        updatedAt: sql`greatest(${table.updatedAt}, now())`,
      }).where(eq(table.recordId, input.recordRef)));
    }, {isolationLevel: "read committed"});
  }

  complete(
    input: Parameters<DurableSleepWorkPort["complete"]>[0],
  ): Promise<DurableSleepLeaseResult> {
    if (
      input.claim.stage !== "organization"
      && input.claim.changeReason !== "parent_conflict"
    ) {
      return Promise.resolve({ status: "lease_lost" });
    }
    return this.#claimedMutation(input.claim, async (tx, now) => {
      if (input.claim.freshAssessmentId) {
        if (input.resumedOrganizerProposal || input.ordinaryFallbackReason
          || (input.completionOutcome !== undefined && !["already_covered", "completed"].includes(input.completionOutcome))) {
          throw new DurableSleepOrganizationUnavailableError();
        }
        const covered = await checkFreshReflectionClaim(tx, input.claim, now);
        if (input.completionOutcome === "already_covered" && !covered) throw new DurableSleepOrganizationUnavailableError();
      }
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.update(reflectionRecordSemanticWork)
          .set({
            state: "complete",
            completedGeneration: reflectionRecordSemanticWork.generation,
            claimGeneration: null,
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: null,
            quarantineRound: 0,
            recoverAfter: null,
            failureCode: null,
            failureDetail: null,
            waitingReason: null,
            ordinaryFallbackReason: input.ordinaryFallbackReason ?? null,
            completionOutcome: input.completionOutcome ?? "completed",
            organizerProposalCheckpoint: null,
            organizerProposalResumedAt: input.resumedOrganizerProposal === true ? now : null,
            completedAt: now,
            updatedAt: sql`greatest(${reflectionRecordSemanticWork.updatedAt}, ${now})`,
          })
          .where(and(
            input.claim.freshAssessmentId === undefined ? sql`not ${freeAssessmentWork}` : undefined,
            eq(reflectionRecordSemanticWork.recordId, input.claim.recordRef),
            eq(reflectionRecordSemanticWork.generation, input.claim.generation),
            eq(reflectionRecordSemanticWork.claimGeneration, input.claim.generation),
            eq(reflectionRecordSemanticWork.leaseToken, input.claim.leaseToken),
            eq(reflectionRecordSemanticWork.state, "claimed"),
            eq(reflectionRecordSemanticWork.stage, input.claim.stage),
            eq(reflectionRecordSemanticWork.changeReason, input.claim.changeReason),
            gt(reflectionRecordSemanticWork.leaseExpiresAt, now),
          ))
          .returning({ record_id: reflectionRecordSemanticWork.recordId }));
      if (rows.length === 1) return true;
      // A protected attachment may have committed this exact generation before
      // the worker received its reply. Acknowledge it without touching newer work.
      const completed = await executeTypedRecordProductQuery(tx, recordProductTypedDb.select({
        completedGeneration: reflectionRecordSemanticWork.completedGeneration,
      }).from(reflectionRecordSemanticWork).where(eq(reflectionRecordSemanticWork.recordId, input.claim.recordRef)));
      return completed.length === 1 && completed[0]!.completed_generation >= input.claim.generation;
    });
  }

  defer(
    input: Parameters<DurableSleepWorkPort["defer"]>[0],
  ): Promise<DurableSleepDeferralResult> {
    return this.#claimedDeferral(input.claim, async (tx, now) => {
      if (input.requiresFreshCalculation === true && !input.claim.freshAssessmentId) {
        const conditional = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.select({
            generation: reflectionRecordSemanticWork.generation,
            accepted_model_binding: reflectionRecordSemanticWork.acceptedModelBinding,
            accepted_model_binding_generation:
              reflectionRecordSemanticWork.acceptedModelBindingGeneration,
            manual_recovery_id: reflectionRecordSemanticWork.manualRecoveryId,
            manual_recovery_source_generation:
              reflectionRecordSemanticWork.manualRecoverySourceGeneration,
            manual_recovery_authorized_by:
              reflectionRecordSemanticWork.manualRecoveryAuthorizedBy,
            manual_recovery_authorized_at:
              reflectionRecordSemanticWork.manualRecoveryAuthorizedAt,
            manual_recovery_observed_through:
              reflectionRecordSemanticWork.manualRecoveryObservedThrough,
            manual_recovery_service_model_id:
              reflectionRecordSemanticWork.manualRecoveryServiceModelId,
            manual_recovery_spent_at:
              reflectionRecordSemanticWork.manualRecoverySpentAt,
            organizer_proposal_checkpoint:
              reflectionRecordSemanticWork.organizerProposalCheckpoint,
          }).from(reflectionRecordSemanticWork).where(and(
            eq(reflectionRecordSemanticWork.recordId, input.claim.recordRef),
            eq(reflectionRecordSemanticWork.generation, input.claim.generation),
            eq(reflectionRecordSemanticWork.claimGeneration, input.claim.generation),
            eq(reflectionRecordSemanticWork.leaseToken, input.claim.leaseToken),
            eq(reflectionRecordSemanticWork.state, "claimed"),
            eq(reflectionRecordSemanticWork.stage, input.claim.stage),
            gt(reflectionRecordSemanticWork.leaseExpiresAt, now),
          )).for("update", { of: reflectionRecordSemanticWork }));
        const authorization = conditional[0];
        const binding = authorization?.accepted_model_binding === null
          || authorization?.accepted_model_binding === undefined
          ? null
          : parseMemoryOperationBinding(authorization.accepted_model_binding);
        const authorizedAt = authorization === undefined
          ? null
          : rowDate({
              manual_recovery_authorized_at: authorization.manual_recovery_authorized_at,
            }, "manual_recovery_authorized_at");
        const observedThrough = authorization === undefined
          ? null
          : rowDate({
              manual_recovery_observed_through: authorization.manual_recovery_observed_through,
            }, "manual_recovery_observed_through");
        const recoveryId = authorization?.manual_recovery_id;
        const authorizedBy = authorization?.manual_recovery_authorized_by;
        const modelId = authorization?.manual_recovery_service_model_id;
        const conditionallyAuthorized = conditional.length === 1
          && authorization !== undefined
          && binding?.kind === "service"
          && authorization.accepted_model_binding_generation === input.claim.generation
          && authorization.manual_recovery_source_generation === input.claim.generation
          && typeof recoveryId === "string"
          && typeof authorizedBy === "string"
          && authorizedAt !== null
          && observedThrough !== null
          && typeof modelId === "string"
          && modelId.length > 0
          && authorization.manual_recovery_spent_at === null
          && authorization.organizer_proposal_checkpoint !== null;
        if (conditionallyAuthorized) {
          // The conditional SELECT already holds the existing work row. Its
          // unique recovery receipt can advance under that row lock without
          // taking an advisory lock after the fact.
          const admitted = await admitSerializedSemanticWorkWithinTransaction(tx, {
            recordRef: input.claim.recordRef,
            changeReason: input.claim.changeReason,
            admissionCommitment: this.options.commitments.manualRecovery({
              recordRef: input.claim.recordRef,
              sourceGeneration: input.claim.generation,
              recoveryId,
              authorizedBy,
              observedThrough,
            }),
            now,
          }, true);
          if (!admitted.admitted || admitted.generation !== input.claim.generation + 1) {
            throw new Error("Reflection conditional recovery lost its generation fence");
          }
          const transferred = await executeTypedRecordProductQuery(tx,
            recordProductTypedDb.update(reflectionRecordSemanticWork).set({
              manualRecoveryId: recoveryId,
              manualRecoverySourceGeneration: input.claim.generation,
              manualRecoveryAuthorizedBy: authorizedBy,
              manualRecoveryAuthorizedAt: authorizedAt,
              manualRecoveryObservedThrough: observedThrough,
              manualRecoveryServiceModelId: modelId,
              manualRecoverySpentAt: null,
            }).where(and(
              eq(reflectionRecordSemanticWork.recordId, input.claim.recordRef),
              eq(reflectionRecordSemanticWork.generation, admitted.generation),
              eq(reflectionRecordSemanticWork.state, "due"),
              isNull(reflectionRecordSemanticWork.acceptedModelBinding),
              isNull(reflectionRecordSemanticWork.organizerProposalCheckpoint),
            )).returning({ record_id: reflectionRecordSemanticWork.recordId }));
          if (transferred.length !== 1) {
            throw new Error("Reflection conditional recovery marker was not transferred");
          }
          return "deferred";
        }
      }
      const stableHold = input.stableCapacityHold === true || (input.claim.freshAssessmentId !== undefined
        && input.failureCode === "publication_unavailable" && input.failureDetail === "assessment_requires_organizer");
      const exhausted = input.requiresFreshCalculation === true
        || stableHold
        ? sql`true`
        : sql`${reflectionRecordSemanticWork.attemptCount}
          >= ${MAXIMUM_ATTEMPTS}`;
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.update(reflectionRecordSemanticWork)
          .set({
            state: sql`case when ${exhausted} then 'quarantined' else 'deferred' end`,
            claimGeneration: null,
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: sql`case when ${exhausted} then null else ${
              new Date(now.getTime() + this.#retryMilliseconds)
            }::timestamptz end`,
            quarantineRound: sql`${reflectionRecordSemanticWork.quarantineRound}
              + case when ${exhausted} then 1 else 0 end`,
            recoverAfter: input.requiresFreshCalculation === true
              || stableHold
              ? sql`'infinity'::timestamptz`
              : sql`case when ${exhausted} then
                  ${now}::timestamptz + least(
                    ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1.maximumDelayMilliseconds}
                      ::double precision,
                    ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1.initialDelayMilliseconds}
                      ::double precision * power(
                      ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1.backoffMultiplier}
                        ::double precision,
                      ${reflectionRecordSemanticWork.quarantineRound}::double precision
                    )
                  ) * interval '1 millisecond'
                  else null end`,
            failureCode: input.failureCode,
            failureDetail: input.failureDetail ?? null,
            waitingReason: null,
            completionOutcome: null,
            completedAt: null,
            ...(input.requiresFreshCalculation === true
              ? {
                  organizerProposalCheckpoint: null,
                  organizerProposalResumedAt: now,
                }
              : {}),
            ...(input.requiresFreshCalculation === true
                || stableHold
              ? {
                  recoveryPolicyVersion:
                    DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_VERSION,
                }
              : {}),
            updatedAt: sql`greatest(${reflectionRecordSemanticWork.updatedAt}, ${now})`,
          })
          .where(and(
            eq(reflectionRecordSemanticWork.recordId, input.claim.recordRef),
            eq(reflectionRecordSemanticWork.generation, input.claim.generation),
            eq(reflectionRecordSemanticWork.claimGeneration, input.claim.generation),
            eq(reflectionRecordSemanticWork.leaseToken, input.claim.leaseToken),
            eq(reflectionRecordSemanticWork.state, "claimed"),
            gt(reflectionRecordSemanticWork.leaseExpiresAt, now),
          ))
          .returning({ state: reflectionRecordSemanticWork.state }));
      if (rows.length === 0) return null;
      return rowString(rows[0]!, "state") === "quarantined"
        ? "quarantined"
        : "deferred";
    });
  }

  async health(): Promise<SemanticWorkHealth> {
    const work = alias(reflectionRecordSemanticWork, "work");
    const record = alias(reflectionRecords, "record");
    const rows = await executeTypedRecordProductQuery(this.options.handle,
      recordProductTypedDb.select({
        backlog: sql<bigint>`count(*) filter (where ${work.state}
          <> 'complete')::bigint`.as("backlog"),
        ready: sql<bigint>`count(*) filter (where (
          (${work.attemptCount} < ${MAXIMUM_ATTEMPTS}
            and ${work.state} in ('due', 'checkpointed', 'deferred')
            and ${work.nextAttemptAt} <= now())
          or (${work.attemptCount} < ${MAXIMUM_ATTEMPTS}
            and ${work.state} = 'claimed'
            and ${work.leaseExpiresAt} <= now())
          or (${work.state} = 'quarantined' and (
            ${work.recoverAfter} <= now()
            or ${sql.raw(SETTLE_RETIRED_QUARANTINE)}
            or ${work.recoveryPolicyVersion}
              < ${DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_VERSION}
          ))
        ))::bigint`.as("ready"),
        claimed: sql<bigint>`count(*) filter (where ${work.state}
          = 'claimed')::bigint`.as("claimed"),
        quarantined: sql<bigint>`count(*) filter (where ${work.state}
          = 'quarantined')::bigint`.as("quarantined"),
        maximum_attempts: sql<number>`coalesce(max(${
          work.attemptCount
        }) filter (where ${work.state} <> 'complete'), 0)
          ::integer`.as("maximum_attempts"),
        oldest_due_at: sql<Date | null>`min(${work.dueSince})
          filter (where ${work.state}
            <> 'complete')`.as("oldest_due_at"),
      }).from(work)
        .innerJoin(
          record,
          eq(record.recordId, work.recordId),
        )
        .where(eq(record.disposition, "available")));
    const row = rows[0];
    if (row === undefined) {
      return {
        backlog: 0,
        ready: 0,
        claimed: 0,
        quarantined: 0,
        maximumAttempts: 0,
        oldestDueAt: null,
      };
    }
    return {
      backlog: rowInteger(row, "backlog"),
      ready: rowInteger(row, "ready"),
      claimed: rowInteger(row, "claimed"),
      quarantined: rowInteger(row, "quarantined"),
      maximumAttempts: rowInteger(row, "maximum_attempts"),
      oldestDueAt: rowDate(row, "oldest_due_at"),
    };
  }

  bootstrapPage(input: Readonly<{
    limit: number;
    continuation?: string;
  }>): Promise<SemanticWorkRepairPage> {
    assertPageLimit(input.limit);
    if (input.continuation !== undefined) {
      assertOpaque(input.continuation, "bootstrap continuation");
    }
    return this.options.handle.transaction(async (tx) => {
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecords.recordId,
          processing_generation: reflectionRecords.processingGeneration,
          structural_height: reflectionRecords.structuralHeight,
          work_record_id: sql<string | null>`${
            reflectionRecordSemanticWork.recordId
          }`.as("work_record_id"),
        })
          .from(reflectionRecords)
          .leftJoin(
            reflectionRecordSemanticWork,
            eq(reflectionRecordSemanticWork.recordId, reflectionRecords.recordId),
          )
          .where(and(
            eq(reflectionRecords.disposition, "available"),
            or(
              isNull(reflectionRecordSemanticWork.recordId),
              and(
                eq(reflectionRecords.lifecycle, "current"),
                gt(reflectionRecords.structuralHeight, 0),
                eq(reflectionRecordSemanticWork.state, "complete"),
                ne(reflectionRecordSemanticWork.changeReason, "scheduled_review"),
                or(
                  isNull(reflectionRecordSemanticWork.completionOutcome),
                  ne(
                    reflectionRecordSemanticWork.completionOutcome,
                    "provider_outcome_unknown",
                  ),
                ),
              ),
            ),
            input.continuation === undefined
              ? undefined
              : gt(reflectionRecords.recordId, input.continuation),
          ))
          .orderBy(asc(reflectionRecords.recordId))
          .limit(input.limit + 1));
      const selected = rows.slice(0, input.limit);
      const now = this.#clock();
      let admitted = 0;
      for (const row of selected) {
        const recordRef = rowString(row, "record_id");
        // Never wait behind a manual recovery that already owns this Record's
        // work row. A later bounded page can reconsider the same candidate.
        if (!await tryLockSemanticWorkAdmission(tx, recordRef)) continue;
        // The page scan is intentionally unlocked so unrelated Records do not
        // serialize. Re-read both the Record coordinate and mutable work row;
        // a provider hold or operator recovery may have arrived after it.
        const currentRecords = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.select({
            processing_generation: reflectionRecords.processingGeneration,
            structural_height: reflectionRecords.structuralHeight,
            lifecycle: reflectionRecords.lifecycle,
            disposition: reflectionRecords.disposition,
          }).from(reflectionRecords)
            .where(eq(reflectionRecords.recordId, recordRef)));
        const currentWorkRows = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.select({
            state: reflectionRecordSemanticWork.state,
            change_reason: reflectionRecordSemanticWork.changeReason,
            completion_outcome: reflectionRecordSemanticWork.completionOutcome,
          }).from(reflectionRecordSemanticWork)
            .where(eq(reflectionRecordSemanticWork.recordId, recordRef))
            .for("update", { skipLocked: true }));
        const currentRecord = currentRecords[0];
        const currentWork = currentWorkRows[0];
        const scannedWorkExisted = row["work_record_id"] !== null;
        if (currentWork === undefined && scannedWorkExisted) continue;
        if (currentWork === undefined) {
          const visibleWork = await executeTypedRecordProductQuery(tx,
            recordProductTypedDb.select({
              record_id: reflectionRecordSemanticWork.recordId,
            }).from(reflectionRecordSemanticWork)
              .where(eq(reflectionRecordSemanticWork.recordId, recordRef)));
          if (visibleWork.length > 0) continue;
        }
        if (
          currentRecord === undefined
          || currentRecord.disposition !== "available"
          || (
            currentWork !== undefined
            && (
              currentRecord.lifecycle !== "current"
              || currentRecord.structural_height <= 0
              || currentWork.state !== "complete"
              || currentWork.change_reason === "scheduled_review"
              || currentWork.completion_outcome === "provider_outcome_unknown"
            )
          )
        ) continue;
        const processingGeneration = currentRecord.processing_generation;
        const structuralHeight = currentRecord.structural_height;
        const result = await admitSemanticWorkWithinTransaction(tx, {
          recordRef,
          changeReason: structuralHeight === 0 ? "created" : "scheduled_review",
          admissionCommitment: structuralHeight > 0
            ? this.options.commitments.promotionBootstrap({
                recordRef,
                processingGeneration,
              })
            : this.options.commitments.bootstrap({
                recordRef,
                processingGeneration,
              }),
          now,
          ...(structuralHeight === 0
            ? {}
            : {
                notBefore: new Date(
                  now.getTime()
                  + DURABLE_SLEEP_WORK_INTENT_POLICY_V1.promotionDelayMilliseconds,
                ),
              }),
        });
        if (result.admitted) admitted += 1;
      }
      const continuation = rows.length > input.limit
        ? rowString(selected.at(-1)!, "record_id")
        : undefined;
      return {
        admitted,
        ...(continuation === undefined ? {} : { continuation }),
      };
    }, { isolationLevel: "read committed" });
  }

  /**
   * Admit or restage a bounded page whose legacy search projection lacks the
   * current Room anchor. Completed work receives a receipt-backed projection
   * refresh generation; outstanding organization work returns to its search
   * checkpoint within the same generation and keeps its retry/recovery state.
   */
  admitMissingRoomProjectionPage(input: Readonly<{
    limit: number;
    policyVersion: string;
    continuation?: string;
  }>): Promise<SemanticWorkRepairPage> {
    assertPageLimit(input.limit);
    assertOpaque(input.policyVersion, "Room projection policy version");
    if (input.continuation !== undefined) {
      assertOpaque(input.continuation, "Room projection continuation");
    }
    return this.options.handle.transaction(async (tx) => {
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecords.recordId,
          processing_generation: reflectionRecords.processingGeneration,
          structural_height: reflectionRecords.structuralHeight,
          generation: reflectionRecordSemanticWork.generation,
          completed_generation: reflectionRecordSemanticWork.completedGeneration,
          state: reflectionRecordSemanticWork.state,
        }).from(reflectionRecords)
          .innerJoin(
            reflectionRecordSemanticWork,
            eq(reflectionRecordSemanticWork.recordId, reflectionRecords.recordId),
          )
          .leftJoin(
            reflectionRecordSearchProjections,
            eq(reflectionRecordSearchProjections.recordId, reflectionRecords.recordId),
          )
          .where(and(
            eq(reflectionRecords.lifecycle, "current"),
            eq(reflectionRecords.disposition, "available"),
            or(
              and(
                eq(reflectionRecordSemanticWork.state, "complete"),
                or(
                  isNull(reflectionRecordSearchProjections.recordId),
                  isNull(reflectionRecordSearchProjections.roomAnchorCommitment),
                  ne(
                    reflectionRecordSearchProjections.recordProcessingGeneration,
                    reflectionRecords.processingGeneration,
                  ),
                ),
              ),
              and(
                ne(reflectionRecordSemanticWork.state, "claimed"),
                eq(reflectionRecordSemanticWork.stage, "organization"),
                ne(reflectionRecordSemanticWork.changeReason, "dependency_lost"),
                sql`${reflectionRecordSemanticWork.completedGeneration}
                  < ${reflectionRecordSemanticWork.generation}`,
                or(
                  isNull(reflectionRecordSearchProjections.recordId),
                  isNull(reflectionRecordSearchProjections.roomAnchorCommitment),
                ),
              ),
            ),
            input.continuation === undefined
              ? undefined
              : gt(reflectionRecords.recordId, input.continuation),
          ))
          .orderBy(asc(reflectionRecords.recordId))
          .limit(input.limit + 1)
          .for("update", {
            of: reflectionRecordSemanticWork,
            skipLocked: true,
          }));
      const selected = rows.slice(0, input.limit);
      const now = this.#clock();
      let admitted = 0;
      for (const row of selected) {
        const recordRef = rowString(row, "record_id");
        const generation = rowInteger(row, "generation");
        if (rowString(row, "state") === "complete") {
          const processingGeneration = rowInteger(row, "processing_generation");
          const completedWorkGeneration = rowInteger(row, "completed_generation");
          const structuralHeight = rowInteger(row, "structural_height");
          const admission = await admitSemanticWorkWithinTransaction(tx, {
            recordRef,
            changeReason: structuralHeight === 0 ? "created" : "scheduled_review",
            admissionCommitment: this.options.commitments.projectionRefresh({
              recordRef,
              processingGeneration,
              completedWorkGeneration,
              policyVersion: input.policyVersion,
            }),
            now,
          });
          if (!admission.admitted) continue;
          const marked = await executeTypedRecordProductQuery(tx,
            recordProductTypedDb.update(reflectionRecordSemanticWork)
              .set({ projectionRefreshOnly: true })
              .where(and(
                eq(reflectionRecordSemanticWork.recordId, recordRef),
                eq(reflectionRecordSemanticWork.generation, admission.generation),
                eq(reflectionRecordSemanticWork.state, "due"),
                eq(reflectionRecordSemanticWork.stage, "authority_projection"),
              ))
              .returning({ record_id: reflectionRecordSemanticWork.recordId }));
          if (marked.length !== 1) {
            throw new Error("Room projection refresh admission lost its generation fence");
          }
          admitted += 1;
          continue;
        }
        const restaged = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.update(reflectionRecordSemanticWork)
            .set({
              stage: "search_projection",
              projectionRefreshOnly: false,
            })
            .where(and(
              eq(reflectionRecordSemanticWork.recordId, recordRef),
              eq(reflectionRecordSemanticWork.generation, generation),
              ne(reflectionRecordSemanticWork.state, "claimed"),
              eq(reflectionRecordSemanticWork.stage, "organization"),
              sql`${reflectionRecordSemanticWork.completedGeneration}
                < ${reflectionRecordSemanticWork.generation}`,
            ))
            .returning({ record_id: reflectionRecordSemanticWork.recordId }));
        if (restaged.length === 1) admitted += 1;
      }
      const continuation = rows.length > input.limit
        ? rowString(selected.at(-1)!, "record_id")
        : undefined;
      return {
        admitted,
        ...(continuation === undefined ? {} : { continuation }),
      };
    }, { isolationLevel: "read committed" });
  }

  /**
   * One bounded, receipt-backed repair pass for work quarantined by an obsolete
   * candidate planner. Callers scan it once per process; immutable admission
   * receipts make restarts exact and prevent a second model attempt for the
   * same Record generation and policy version.
   */
  recoverCandidatePolicyQuarantinesPage(input: Readonly<{
    limit: number;
    policyVersion: string;
    continuation?: string;
    /** Restrict repair to pre-dispatch quarantines caused by candidate-set churn. */
    undispatchedCandidateRecordChangedOnly?: boolean;
  }>): Promise<SemanticWorkRepairPage> {
    assertPageLimit(input.limit);
    assertOpaque(input.policyVersion, "candidate-policy recovery version");
    if (input.continuation !== undefined) {
      assertOpaque(input.continuation, "candidate-policy recovery continuation");
    }
    return this.options.handle.transaction(async (tx) => {
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecords.recordId,
          processing_generation: reflectionRecords.processingGeneration,
          structural_height: reflectionRecords.structuralHeight,
        })
          .from(reflectionRecords)
          .innerJoin(
            reflectionRecordSemanticWork,
            eq(reflectionRecordSemanticWork.recordId, reflectionRecords.recordId),
          )
          .where(and(
            eq(reflectionRecords.disposition, "available"),
            eq(reflectionRecords.lifecycle, "current"),
            eq(reflectionRecordSemanticWork.state, "quarantined"),
            eq(reflectionRecordSemanticWork.failureCode, "candidate_unavailable"),
            input.undispatchedCandidateRecordChangedOnly === true
              ? eq(
                reflectionRecordSemanticWork.failureDetail,
                "candidate_record_changed",
              )
              : undefined,
            input.undispatchedCandidateRecordChangedOnly === true
              ? isNull(reflectionRecordSemanticWork.acceptedModelBinding)
              : undefined,
            input.continuation === undefined
              ? undefined
              : gt(reflectionRecords.recordId, input.continuation),
          ))
          .orderBy(asc(reflectionRecords.recordId))
          .limit(input.limit + 1));
      const selected = rows.slice(0, input.limit);
      const now = this.#clock();
      let admitted = 0;
      for (const row of selected) {
        const recordRef = rowString(row, "record_id");
        const processingGeneration = rowInteger(row, "processing_generation");
        const structuralHeight = rowInteger(row, "structural_height");
        // Reuse the canonical admission lock order before trusting the scan.
        // A worker may have reclaimed or bound this generation since the page
        // SELECT; the locked latest row is the authority for repair admission.
        await lockSemanticWorkAdmission(tx, recordRef);
        const latest = await executeTypedRecordProductQuery(tx,
          recordProductTypedDb.select({
            state: reflectionRecordSemanticWork.state,
            failure_code: reflectionRecordSemanticWork.failureCode,
            failure_detail: reflectionRecordSemanticWork.failureDetail,
            accepted_model_binding:
              reflectionRecordSemanticWork.acceptedModelBinding,
          })
            .from(reflectionRecordSemanticWork)
            .where(eq(reflectionRecordSemanticWork.recordId, recordRef))
            .for("update"));
        const current = latest[0];
        if (
          current === undefined
          || current["state"] !== "quarantined"
          || current["failure_code"] !== "candidate_unavailable"
          || (
            input.undispatchedCandidateRecordChangedOnly === true
            && (
              current["failure_detail"] !== "candidate_record_changed"
              || current["accepted_model_binding"] !== null
            )
          )
        ) continue;
        const result = await admitSemanticWorkWithinTransaction(tx, {
          recordRef,
          changeReason: structuralHeight === 0 ? "created" : "scheduled_review",
          admissionCommitment: this.options.commitments.candidatePolicyRecovery({
            recordRef,
            processingGeneration,
            policyVersion: input.policyVersion,
          }),
          now,
        });
        if (result.admitted) admitted += 1;
      }
      const continuation = rows.length > input.limit
        ? rowString(selected.at(-1)!, "record_id")
        : undefined;
      return {
        admitted,
        ...(continuation === undefined ? {} : { continuation }),
      };
    }, { isolationLevel: "read committed" });
  }

  admitSourceDependentsPage(input: Readonly<{
    sourceDependencyCommitment: Uint8Array;
    sourceChangeCommitment: Uint8Array;
    limit: number;
    continuation?: string;
  }>): Promise<SemanticWorkRepairPage> {
    assertCommitment(input.sourceDependencyCommitment, "source dependency commitment");
    assertCommitment(input.sourceChangeCommitment, "source change commitment");
    assertPageLimit(input.limit);
    if (input.continuation !== undefined) {
      assertOpaque(input.continuation, "source repair continuation");
    }
    return this.options.handle.transaction(async (tx) => {
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecordSourceDependencyIndex.recordId,
        })
          .from(reflectionRecordSourceDependencyIndex)
          .innerJoin(
            reflectionRecords,
            eq(
              reflectionRecords.recordId,
              reflectionRecordSourceDependencyIndex.recordId,
            ),
          )
          .where(and(
            eq(
              reflectionRecordSourceDependencyIndex.sourceDependencyCommitment,
              input.sourceDependencyCommitment,
            ),
            eq(reflectionRecords.disposition, "available"),
            input.continuation === undefined
              ? undefined
              : gt(reflectionRecordSourceDependencyIndex.recordId, input.continuation),
          ))
          .orderBy(asc(reflectionRecordSourceDependencyIndex.recordId))
          .limit(input.limit + 1));
      const selected = rows.slice(0, input.limit);
      const now = this.#clock();
      let admitted = 0;
      for (const row of selected) {
        const result = await admitSemanticWorkWithinTransaction(tx, {
          recordRef: rowString(row, "record_id"),
          changeReason: "dependency_lost",
          admissionCommitment: input.sourceChangeCommitment,
          now,
        });
        if (result.admitted) admitted += 1;
      }
      const continuation = rows.length > input.limit
        ? rowString(selected.at(-1)!, "record_id")
        : undefined;
      return {
        admitted,
        ...(continuation === undefined ? {} : { continuation }),
      };
    }, { isolationLevel: "read committed" });
  }

  /** Reserve one HMAC-only source change before returning from its mutation seam. */
  async reserveSourceRepair(input: Readonly<{
    sourceDependencyCommitment: Uint8Array;
    sourceChangeCommitment: Uint8Array;
  }>): Promise<Readonly<{ reserved: boolean }>> {
    assertCommitment(input.sourceDependencyCommitment, "source dependency commitment");
    assertCommitment(input.sourceChangeCommitment, "source change commitment");
    const now = this.#clock();
    const rows = await executeTypedRecordProductQuery(this.options.handle,
      recordProductTypedDb.insert(reflectionRecordSourceChangeRepairs)
        .values({
          sourceChangeCommitment: input.sourceChangeCommitment,
          sourceDependencyCommitment: input.sourceDependencyCommitment,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({
          target: reflectionRecordSourceChangeRepairs.sourceChangeCommitment,
        })
        .returning({
          source_change_commitment:
            reflectionRecordSourceChangeRepairs.sourceChangeCommitment,
        }));
    return { reserved: rows.length === 1 };
  }

  /**
   * Advance one child-Record change through a bounded page of direct parents.
   * A parent's eventual lifecycle transition reserves the following hop, so
   * deep propagation is restart-safe without a recursive graph scan.
   */
  repairRecordDependentsPage(input: Readonly<{
    limit: number;
  }>): Promise<SemanticSourceRepairDrainResult> {
    assertPageLimit(input.limit);
    return this.options.handle.transaction(async (tx) => {
      const repairs = await tx.query(
        `SELECT change_commitment, changed_record_id, continuation
           FROM reflection_record_dependency_change_repairs
          WHERE completed_at IS NULL
          ORDER BY created_at, change_commitment
          FOR UPDATE SKIP LOCKED
          LIMIT 1`,
      );
      const repair = repairs[0];
      if (repair === undefined) {
        return { consumed: 0, admitted: 0, pending: false };
      }
      const changeCommitment = rowBytes(repair, "change_commitment");
      const changedRecordId = rowString(repair, "changed_record_id");
      const rawContinuation = repair["continuation"];
      if (rawContinuation !== null && typeof rawContinuation !== "string") {
        throw new TypeError("Invalid Record dependency repair cursor");
      }
      const parents = recordProductTypedDb.select({
        parent_record_id: reflectionRecordDependencies.parentRecordId,
      }).from(reflectionRecordDependencies)
        .where(eq(reflectionRecordDependencies.childRecordId, changedRecordId))
        .union(recordProductTypedDb.select({
          parent_record_id: reflectionRecordAuthorityDependencies.recordId,
        }).from(reflectionRecordAuthorityDependencies)
          .where(eq(reflectionRecordAuthorityDependencies.dependencyRecordId, changedRecordId)))
        .as("dependent_parents");
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({ parent_record_id: parents.parent_record_id })
          .from(parents)
          .innerJoin(reflectionRecords, eq(reflectionRecords.recordId, parents.parent_record_id))
          .where(and(
            eq(reflectionRecords.disposition, "available"),
            eq(reflectionRecords.lifecycle, "current"),
            rawContinuation === null ? undefined : gt(parents.parent_record_id, rawContinuation),
          ))
          .orderBy(asc(parents.parent_record_id))
          .limit(input.limit + 1));
      const selected = rows.slice(0, input.limit);
      const now = this.#clock();
      let admitted = 0;
      for (const row of selected) {
        const result = await admitSemanticWorkWithinTransaction(tx, {
          recordRef: rowString(row, "parent_record_id"),
          changeReason: "dependency_lost",
          admissionCommitment: changeCommitment,
          now,
        });
        if (result.admitted) admitted += 1;
      }
      const pending = rows.length > input.limit;
      if (pending) {
        await executeTypedRecordProductQuery(tx, recordProductTypedDb
          .update(reflectionRecordDependencyChangeRepairs)
          .set({
            continuation: rowString(selected.at(-1)!, "parent_record_id"),
            updatedAt: now,
          })
          .where(and(
            eq(
              reflectionRecordDependencyChangeRepairs.changeCommitment,
              changeCommitment,
            ),
            isNull(reflectionRecordDependencyChangeRepairs.completedAt),
          )));
      } else {
        await executeTypedRecordProductQuery(tx, recordProductTypedDb
          .update(reflectionRecordDependencyChangeRepairs)
          .set({ completedAt: now, updatedAt: now })
          .where(and(
            eq(
              reflectionRecordDependencyChangeRepairs.changeCommitment,
              changeCommitment,
            ),
            isNull(reflectionRecordDependencyChangeRepairs.completedAt),
          )));
      }
      return { consumed: 1, admitted, pending };
    }, { isolationLevel: "read committed" });
  }

  /**
   * Advance at most one durable source-change cursor and one bounded dependent
   * page atomically. A crash rolls back both admissions and the cursor.
   */
  repairSourceDependentsPage(input: Readonly<{
    limit: number;
  }>): Promise<SemanticSourceRepairDrainResult> {
    assertPageLimit(input.limit);
    return this.options.handle.transaction(async (tx) => {
      const repairs = await tx.query(
        `SELECT source_change_commitment, source_dependency_commitment, continuation
           FROM reflection_record_source_change_repairs
          WHERE completed_at IS NULL
          ORDER BY created_at, source_change_commitment
          FOR UPDATE SKIP LOCKED
          LIMIT 1`,
      );
      const repair = repairs[0];
      if (repair === undefined) {
        return { consumed: 0, admitted: 0, pending: false };
      }
      const sourceChangeCommitment = rowBytes(repair, "source_change_commitment");
      const sourceDependencyCommitment = rowBytes(
        repair,
        "source_dependency_commitment",
      );
      const rawContinuation = repair["continuation"];
      if (rawContinuation !== null && typeof rawContinuation !== "string") {
        throw new TypeError("Invalid semantic source repair cursor");
      }
      const rows = await executeTypedRecordProductQuery(tx,
        recordProductTypedDb.select({
          record_id: reflectionRecordSourceDependencyIndex.recordId,
        })
          .from(reflectionRecordSourceDependencyIndex)
          .innerJoin(
            reflectionRecords,
            eq(
              reflectionRecords.recordId,
              reflectionRecordSourceDependencyIndex.recordId,
            ),
          )
          .where(and(
            eq(
              reflectionRecordSourceDependencyIndex.sourceDependencyCommitment,
              sourceDependencyCommitment,
            ),
            eq(reflectionRecords.disposition, "available"),
            rawContinuation === null
              ? undefined
              : gt(reflectionRecordSourceDependencyIndex.recordId, rawContinuation),
          ))
          .orderBy(asc(reflectionRecordSourceDependencyIndex.recordId))
          .limit(input.limit + 1));
      const selected = rows.slice(0, input.limit);
      const now = this.#clock();
      let admitted = 0;
      for (const row of selected) {
        const result = await admitSemanticWorkWithinTransaction(tx, {
          recordRef: rowString(row, "record_id"),
          changeReason: "dependency_lost",
          admissionCommitment: sourceChangeCommitment,
          now,
        });
        if (result.admitted) admitted += 1;
      }
      const pending = rows.length > input.limit;
      if (pending) {
        await executeTypedRecordProductQuery(tx, recordProductTypedDb
          .update(reflectionRecordSourceChangeRepairs)
          .set({
            continuation: rowString(selected.at(-1)!, "record_id"),
            updatedAt: now,
          })
          .where(and(
            eq(
              reflectionRecordSourceChangeRepairs.sourceChangeCommitment,
              sourceChangeCommitment,
            ),
            isNull(reflectionRecordSourceChangeRepairs.completedAt),
          )));
      } else {
        await executeTypedRecordProductQuery(tx, recordProductTypedDb
          .update(reflectionRecordSourceChangeRepairs)
          .set({ completedAt: now, updatedAt: now })
          .where(and(
            eq(
              reflectionRecordSourceChangeRepairs.sourceChangeCommitment,
              sourceChangeCommitment,
            ),
            isNull(reflectionRecordSourceChangeRepairs.completedAt),
          )));
      }
      return {
        consumed: Math.max(1, selected.length),
        admitted,
        pending,
      };
    }, { isolationLevel: "read committed" });
  }

  async #claimedMutation(
    claim: DurableSleepClaim,
    mutate: (tx: RecordProductPostgresExecutor, now: Date) => Promise<boolean>,
  ): Promise<DurableSleepLeaseResult> {
    const mutationStartedAt = performance.now();
    const result = await this.options.handle.transaction(async (tx) => {
      const now = this.#clock();
      if (await mutate(tx, now)) {
        return {
          status: "accepted" as const,
          completedAtEpochMs: now.getTime(),
        };
      }
      return this.#miss(tx, claim);
    }, { isolationLevel: claim.freshAssessmentId ? "serializable" : "read committed" });
    if (result.status !== "accepted") return result;
    return {
      status: "accepted",
      timing: {
        completedAtEpochMs: result.completedAtEpochMs,
        mutationElapsedMs: Math.max(
          0,
          Math.round(performance.now() - mutationStartedAt),
        ),
      },
    };
  }

  async #claimedDeferral(
    claim: DurableSleepClaim,
    mutate: (
      tx: RecordProductPostgresExecutor,
      now: Date,
    ) => Promise<"deferred" | "quarantined" | null>,
  ): Promise<DurableSleepDeferralResult> {
    return this.options.handle.transaction(async (tx) => {
      const disposition = await mutate(tx, this.#clock());
      if (disposition !== null) return { status: disposition };
      return this.#miss(tx, claim);
    }, { isolationLevel: "read committed" });
  }

  async #miss(
    tx: RecordProductPostgresExecutor,
    claim: DurableSleepClaim,
  ): Promise<Readonly<{ status: "superseded" | "lease_lost" }>> {
    const rows = await executeTypedRecordProductQuery(tx,
      recordProductTypedDb.select({
        generation: reflectionRecordSemanticWork.generation,
      })
        .from(reflectionRecordSemanticWork)
        .where(eq(reflectionRecordSemanticWork.recordId, claim.recordRef)));
    return rows.length > 0 && rowInteger(rows[0]!, "generation") > claim.generation
      ? { status: "superseded" }
      : { status: "lease_lost" };
  }
}
