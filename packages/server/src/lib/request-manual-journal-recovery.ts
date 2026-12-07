import {
  acquireRoomWriteLock,
  acquireEncryptionConsumptionFence,
  actors,
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  llmUsageEvents,
  lte,
  or,
  roomEvents,
  roomJournalBatches,
  roomJournalCryptoPublications,
  roomJournalModelRecoveries,
  roomJournalState,
  roomMembers,
  rooms,
  resolveFreshJournalAttemptReplaySafety,
  sql,
  users,
  type DirectDatabase,
} from "@nautilo/db";
import type { DurableModelExposureDependency } from "@nautilo/reflection/durable";
import {
  resolveAcceptedOrdinaryCompactionCoordinates,
  resolveCurrentOrdinaryExtractionCoordinates,
  resolveCurrentOrdinaryCompactionCoordinates,
} from "@nautilo/runtime";
import { isUuidString } from "@nautilo/trust";
import { parseMemoryOperationBinding } from "@nautilo/types";

export interface ManualJournalRecoveryInput {
  readonly db: ManualJournalRecoveryDatabase;
  readonly now: Date;
  readonly observedThrough: Date;
  readonly authorizedBy: string;
  readonly modelId: string;
  readonly admitsFreshServiceInputs?: (
    tx: Transaction,
    dependencies: readonly DurableModelExposureDependency[],
    roomId: string,
  ) => Promise<boolean>;
  readonly commitCurrentInputs?: (
    operationKey: string,
    dependencies: readonly DurableModelExposureDependency[] | undefined,
  ) => string;
  readonly page?: Readonly<{
    readonly after: string | null;
    readonly limit: number;
    onCandidate?(cursor: string): void;
  }>;
}

export type ManualJournalRecoveryDatabase = Pick<
  DirectDatabase,
  "transaction"
>;

type Transaction = Parameters<Parameters<DirectDatabase["transaction"]>[0]>[0];

export interface ManualJournalRecoveryResult {
  readonly queued: number;
  readonly held: number;
  readonly nextCursor?: string;
}

type ManualJournalRecoveryPage = Readonly<{
  phase: "extraction" | "compaction";
  roomAfter: string | null;
  batchAfter: string | null;
  limit: number;
}>;

function parseManualJournalRecoveryPage(
  page: ManualJournalRecoveryInput["page"],
): ManualJournalRecoveryPage | null {
  if (page === undefined) return null;
  if (!Number.isSafeInteger(page.limit) || page.limit < 1) {
    throw new TypeError("Invalid Journal recovery page limit");
  }
  if (page.after === null) {
    return {
      phase: "extraction",
      roomAfter: null,
      batchAfter: null,
      limit: page.limit,
    };
  }
  const parts = page.after.split(":");
  if (parts[0] === "extraction" && parts.length === 3
    && isUuidString(parts[1] ?? "") && isUuidString(parts[2] ?? "")) {
    return {
      phase: "extraction",
      roomAfter: parts[1]!,
      batchAfter: parts[2]!,
      limit: page.limit,
    };
  }
  if (parts[0] === "compaction" && parts.length === 2
    && (parts[1] === "" || isUuidString(parts[1] ?? ""))) {
    return {
      phase: "compaction",
      roomAfter: parts[1] || null,
      batchAfter: null,
      limit: page.limit,
    };
  }
  throw new TypeError("Invalid Journal recovery cursor");
}

export function classifyManualJournalRecoveryRequest(input: Readonly<{
  failureAt: Date;
  observedThrough: Date;
  now: Date;
  prior: "none" | "pending" | "spent";
}>): "queue" | "duplicate" | "hold" {
  if (input.failureAt > input.observedThrough || input.failureAt > input.now) {
    return "hold";
  }
  if (input.prior === "pending") return "duplicate";
  if (input.prior === "spent") return "hold";
  return "queue";
}

type Candidate = Readonly<{
  roomId: string;
  workKind: "extraction" | "compaction";
  workId: string;
  sourceBatchId: string | null;
  rebuildGeneration: number;
  observedAttempt: number;
  observedFailureAt: Date;
}>;

function serviceBinding(value: unknown) {
  try {
    const binding = parseMemoryOperationBinding(value);
    return binding.kind === "service" && binding.role === "memorySummarization"
      ? binding
      : null;
  } catch {
    return null;
  }
}

async function hasOnlyServiceAttempts(
  tx: Pick<DirectDatabase, "select">,
  candidate: Candidate,
  exactModelId?: string,
  observedAtOrBefore?: Date,
): Promise<boolean> {
  const [row] = await tx.select({
    proven: sql<boolean>`count(*) > 0
      AND coalesce(bool_or(coalesce(
        ${observedAtOrBefore === undefined
          ? sql`true`
          : lte(llmUsageEvents.occurredAt, observedAtOrBefore)},
        false
      )), false)
      AND coalesce(bool_and(coalesce(
      ${llmUsageEvents.fundingKind} IN ('service', 'server')
      AND ${llmUsageEvents.payerHumanId} IS NULL
      AND ${exactModelId === undefined
        ? sql`true`
        : eq(llmUsageEvents.model, exactModelId)},
      false
    )), false)`,
  }).from(llmUsageEvents).where(and(
    eq(llmUsageEvents.roomId, candidate.roomId),
    eq(
      llmUsageEvents.callType,
      candidate.workKind === "extraction"
        ? "room_stenographer"
        : "room_event_compaction",
    ),
    eq(sql<string>`${llmUsageEvents.metadata}->>'operationId'`, candidate.workId),
  ));
  return row?.proven === true;
}

async function queueCandidate(
  tx: Transaction,
  candidate: Candidate,
  input: Omit<ManualJournalRecoveryInput, "db">,
): Promise<"queued" | "held" | "duplicate" | "progressing"> {
  const encryption = await acquireEncryptionConsumptionFence(tx);
  if (encryption.mode !== "plaintext_only") return "held";
  await acquireRoomWriteLock(tx, candidate.roomId);
    const agentMember = tx.select({ one: sql`1` }).from(roomMembers)
      .innerJoin(actors, eq(actors.id, roomMembers.actorId))
      .where(and(
        eq(roomMembers.roomId, rooms.id),
        eq(actors.kind, "agent"),
      ));
    const [state] = await tx.select({
      kind: rooms.kind,
      archivedAt: rooms.archivedAt,
      suspendedAt: roomJournalState.suspendedAt,
      rebuildGeneration: roomJournalState.rebuildGeneration,
      rebuildRequestedAt: roomJournalState.rebuildRequestedAt,
      rebuildTargetMessageId: roomJournalState.rebuildTargetMessageId,
      lastProcessedMessageId: roomJournalState.lastProcessedMessageId,
      historicalBackfillStatus: roomJournalState.historicalBackfillStatus,
      historicalBackfillCursorMessageId: roomJournalState.historicalBackfillCursorMessageId,
      leaseToken: roomJournalState.leaseToken,
      leaseExpiresAt: roomJournalState.leaseExpiresAt,
      compactionLeaseToken: roomJournalState.compactionLeaseToken,
      compactionLeaseExpiresAt: roomJournalState.compactionLeaseExpiresAt,
      conversionLeaseToken: roomJournalState.recordConversionLeaseToken,
      conversionLeaseExpiresAt: roomJournalState.recordConversionLeaseExpiresAt,
      hasAgent: exists(agentMember).mapWith(Boolean),
      compactionBinding: roomJournalState.compactionAcceptedModelBinding,
      compactionPlan: roomJournalState.compactionAcceptedPlan,
      compactionFailureCount: roomJournalState.compactionFailureCount,
      compactionErrorCode: roomJournalState.lastCompactionErrorCode,
      compactionErrorAt: roomJournalState.lastCompactionErrorAt,
      compactionErrorAttempt: roomJournalState.lastCompactionErrorAttempt,
      compactionErrorModelId: roomJournalState.lastCompactionErrorModelId,
    }).from(roomJournalState)
      .innerJoin(rooms, eq(rooms.id, roomJournalState.roomId))
      .where(eq(roomJournalState.roomId, candidate.roomId))
      .limit(1).for("update", { of: roomJournalState });
    if (!state
      || state.rebuildGeneration !== candidate.rebuildGeneration
      || state.kind === "task" || state.kind === "access"
      || state.archivedAt !== null || state.suspendedAt !== null
      || !state.hasAgent) return "held";
    const extractionActive = state.leaseToken !== null
      && state.leaseExpiresAt !== null && state.leaseExpiresAt > input.now;
    const compactionActive = state.compactionLeaseToken !== null
      && state.compactionLeaseExpiresAt !== null
      && state.compactionLeaseExpiresAt > input.now;
    const conversionActive = state.conversionLeaseToken !== null
      && state.conversionLeaseExpiresAt !== null
      && state.conversionLeaseExpiresAt > input.now;
    if (extractionActive || compactionActive || conversionActive) return "progressing";
    let inputDigest: string | undefined;
    let dependencies: readonly DurableModelExposureDependency[] | undefined;
    if (candidate.workKind === "compaction") {
      const coordinates = candidate.workId === ""
        ? await resolveCurrentOrdinaryCompactionCoordinates(tx, candidate.roomId)
        : await resolveAcceptedOrdinaryCompactionCoordinates(tx, candidate.roomId);
      if (coordinates === null
        || coordinates.rebuildGeneration !== candidate.rebuildGeneration
        || (candidate.workId !== "" && coordinates.workId !== candidate.workId)) {
        return "held";
      }
      candidate = { ...candidate, workId: coordinates.workId };
      inputDigest = coordinates.inputDigest;
      dependencies = coordinates.dependencies;
    }

    let binding: ReturnType<typeof serviceBinding>;
    let restoreFailureModel = false;
    let acceptedBindingWasNull = false;
    let failureCode: "provider_outcome_unknown" | "input_evidence_changed" | "invalid_output" | "unknown";
    let failureAt: Date | null;
    let failureModelId: string | null;
    if (candidate.workKind === "extraction") {
      const [batch] = await tx.select({
        status: roomJournalBatches.status,
        attemptCount: roomJournalBatches.attemptCount,
        acceptedModelBinding: roomJournalBatches.acceptedModelBinding,
        errorCode: roomJournalBatches.errorCode,
        lastErrorAt: roomJournalBatches.lastErrorAt,
        lastErrorAttempt: roomJournalBatches.lastErrorAttempt,
        lastErrorModelId: roomJournalBatches.lastErrorModelId,
        startedAt: roomJournalBatches.startedAt,
        fromMessageIdExclusive: roomJournalBatches.fromMessageIdExclusive,
        throughMessageIdInclusive: roomJournalBatches.throughMessageIdInclusive,
        lane: roomJournalBatches.lane,
      }).from(roomJournalBatches).where(and(
        eq(roomJournalBatches.id, candidate.workId),
        eq(roomJournalBatches.roomId, candidate.roomId),
      )).limit(1).for("update", { of: roomJournalBatches });
      // The retired worker advanced attempt_count before replay safety. When
      // that pre-wire check blocked, it stamped the new start as the failure
      // time but retained the preceding attempt coordinate.
      const legacyPredispatchUnknown = batch !== undefined
        && batch.errorCode === "provider_outcome_unknown"
        && batch.attemptCount > 1
        && batch.lastErrorAttempt === batch.attemptCount - 1
        && batch.startedAt !== null
        && batch.lastErrorAt?.getTime() === batch.startedAt.getTime();
      if (!batch || batch.status !== "failed"
        || (batch.errorCode !== "provider_outcome_unknown"
          && batch.errorCode !== "input_evidence_changed"
          && batch.errorCode !== "invalid_output"
          && batch.errorCode !== "unknown")
        || batch.attemptCount !== candidate.observedAttempt
        || (batch.lastErrorAttempt !== candidate.observedAttempt
          && !legacyPredispatchUnknown)
        || batch.lastErrorAt?.getTime() !== candidate.observedFailureAt.getTime()) return "held";
      binding = serviceBinding(batch.acceptedModelBinding);
      let attributedModel = batch.lastErrorModelId;
      if (attributedModel === null) {
        // A crash after the first wire response can leave no failure stamp.
        // The next automatic claim stops before dispatch and stamps its own
        // start. Attribute this exact shape only from unanimous service usage.
        if (batch.errorCode !== "provider_outcome_unknown" || !binding
          || batch.attemptCount < 2 || batch.lastErrorAttempt !== batch.attemptCount
          || batch.startedAt?.getTime() !== candidate.observedFailureAt.getTime()
          || !await hasOnlyServiceAttempts(tx, candidate, binding.modelId, candidate.observedFailureAt)) {
          return "held";
        }
        attributedModel = binding.modelId;
        restoreFailureModel = true;
      }
      if (batch.errorCode === "invalid_output") {
        const [spentRecovery] = batch.startedAt === null || batch.lastErrorAt === null
          ? []
          : await tx.select({ id: roomJournalModelRecoveries.id })
              .from(roomJournalModelRecoveries)
              .where(and(
                eq(roomJournalModelRecoveries.roomId, candidate.roomId),
                eq(roomJournalModelRecoveries.workKind, "extraction"),
                eq(roomJournalModelRecoveries.workId, candidate.workId),
                eq(roomJournalModelRecoveries.rebuildGeneration, candidate.rebuildGeneration),
                eq(roomJournalModelRecoveries.targetModelId, attributedModel),
                eq(roomJournalModelRecoveries.claimedAt, batch.startedAt),
                isNotNull(roomJournalModelRecoveries.claimLeaseToken),
                isNotNull(roomJournalModelRecoveries.spentAt),
                lte(roomJournalModelRecoveries.spentAt, batch.lastErrorAt),
              ))
              .limit(1)
              .for("update", { of: roomJournalModelRecoveries });
        if (!spentRecovery) return "held";
      }
      acceptedBindingWasNull = batch.acceptedModelBinding === null;
      failureCode = batch.errorCode;
      failureAt = batch.lastErrorAt;
      failureModelId = attributedModel;
      const currentCursor = batch.lane === "live"
        ? state.lastProcessedMessageId
        : state.historicalBackfillStatus === "pending"
          ? state.historicalBackfillCursorMessageId
          : null;
      if (currentCursor === null || batch.fromMessageIdExclusive !== currentCursor
        || (state.rebuildRequestedAt !== null
          && state.rebuildTargetMessageId !== null
          && batch.throughMessageIdInclusive > state.rebuildTargetMessageId)) {
        return "held";
      }
      const [publication] = await tx.select({ id: roomEvents.id })
        .from(roomEvents).where(eq(roomEvents.sourceBatchId, candidate.workId)).limit(1);
      const [cryptoPublication] = await tx.select({
        id: roomJournalCryptoPublications.publicationId,
      }).from(roomJournalCryptoPublications).where(eq(
        roomJournalCryptoPublications.sourceBatchId,
        candidate.workId,
      )).limit(1);
      if (publication || cryptoPublication) return "held";
      if (state.rebuildRequestedAt !== null
        && (state.rebuildTargetMessageId === null || batch.lane !== "live")) {
        return "held";
      }
      const coordinates = await resolveCurrentOrdinaryExtractionCoordinates(
        tx,
        candidate.roomId,
        candidate.workId,
      );
      if (coordinates === null
        || coordinates.rebuildGeneration !== candidate.rebuildGeneration) {
        return "held";
      }
      inputDigest = coordinates.inputDigest;
      dependencies = coordinates.dependencies;
    } else {
      const plan = state.compactionPlan;
      if (state.rebuildRequestedAt !== null
        || (state.compactionErrorCode !== "provider_outcome_unknown"
          && state.compactionErrorCode !== "invalid_output")
        || state.compactionFailureCount !== candidate.observedAttempt
        || state.compactionErrorAttempt !== candidate.observedAttempt
        || state.compactionErrorAt?.getTime() !== candidate.observedFailureAt.getTime()
        || state.compactionErrorModelId === null
        || (plan !== null && (plan.owner !== "ordinary"
          || plan.operationId !== candidate.workId
          || plan.rebuildGeneration !== state.rebuildGeneration))) return "held";
      if (state.compactionErrorCode === "invalid_output") {
        const [spentRecovery] = state.compactionErrorAt === null
          || state.compactionErrorModelId === null
          || state.compactionErrorAttempt === null
          || state.compactionErrorAttempt < 1
          ? []
          : await tx.select({ id: roomJournalModelRecoveries.id })
              .from(roomJournalModelRecoveries)
              .where(and(
                eq(roomJournalModelRecoveries.roomId, candidate.roomId),
                eq(roomJournalModelRecoveries.workKind, "compaction"),
                eq(roomJournalModelRecoveries.workId, candidate.workId),
                eq(roomJournalModelRecoveries.rebuildGeneration, candidate.rebuildGeneration),
                eq(roomJournalModelRecoveries.observedAttempt, state.compactionErrorAttempt - 1),
                eq(roomJournalModelRecoveries.targetModelId, state.compactionErrorModelId),
                isNotNull(roomJournalModelRecoveries.claimLeaseToken),
                isNotNull(roomJournalModelRecoveries.spentAt),
                lte(roomJournalModelRecoveries.spentAt, state.compactionErrorAt),
              ))
              .limit(1)
              .for("update", { of: roomJournalModelRecoveries });
        if (!spentRecovery) return "held";
      }
      binding = serviceBinding(state.compactionBinding);
      acceptedBindingWasNull = state.compactionBinding === null;
      failureCode = state.compactionErrorCode;
      failureAt = state.compactionErrorAt;
      failureModelId = state.compactionErrorModelId;
      const [cryptoPublication] = await tx.select({
        id: roomJournalCryptoPublications.publicationId,
      }).from(roomJournalCryptoPublications).where(eq(
        roomJournalCryptoPublications.workId,
        candidate.workId,
      )).limit(1);
      if (cryptoPublication) return "held";
    }
    if (failureAt === null || failureModelId === null) return "held";
    const canonicalServiceAttempt = binding !== null
      && binding.modelId === failureModelId
      && await hasOnlyServiceAttempts(tx, candidate);
    const legacyServiceAttempt = acceptedBindingWasNull
      && failureCode === "provider_outcome_unknown"
      && await hasOnlyServiceAttempts(
        tx,
        candidate,
        failureModelId,
        failureAt,
      );
    const grants = roomJournalModelRecoveries;
    const sameFailure = and(
      eq(grants.roomId, candidate.roomId),
      eq(grants.workKind, candidate.workKind),
      eq(grants.rebuildGeneration, candidate.rebuildGeneration),
      eq(grants.observedAttempt, candidate.observedAttempt),
      eq(grants.observedFailureAt, candidate.observedFailureAt),
    );
    const [prior] = await tx.select().from(grants)
      .where(and(sameFailure, eq(grants.workId, candidate.workId)))
      .limit(1).for("update", { of: grants });
    const currentInputCommitment = dependencies?.length
      ? input.commitCurrentInputs?.(candidate.workId, dependencies)
      : undefined;
    const [changed] = inputDigest === undefined ? [] : await tx.select().from(grants)
      .where(and(
        sameFailure,
        candidate.workKind === "extraction"
          ? eq(grants.workId, candidate.workId)
          : undefined,
        isNotNull(grants.sourceChangedAt),
        isNull(grants.spentAt),
      ))
      .orderBy(desc(grants.sourceChangedAt), asc(grants.id))
      .limit(1).for("update", { of: grants });
    const firstTimeExtractionInputRebind = candidate.workKind === "extraction"
      && changed === undefined
      && binding !== null
      && currentInputCommitment !== undefined
      && (failureCode === "input_evidence_changed" || (
        // Only the old empty-input commitment identifies this pre-wire
        // failure among the retired worker's untyped errors.
        failureCode === "unknown"
        && binding.inputCommitment !== currentInputCommitment
        && binding.inputCommitment === input.commitCurrentInputs?.(candidate.workId, undefined)
      ));
    const pendingFresh = prior?.freshServiceInputs === true
      && prior.spentAt === null && prior.sourceChangedAt === null;
    if (pendingFresh && prior.authorizedInputDigest !== inputDigest) return "held";
    let freshServiceInputs = false;
    if (inputDigest !== undefined
      && (failureCode === "provider_outcome_unknown"
        || failureCode === "input_evidence_changed"
        || failureCode === "unknown")
      && (firstTimeExtractionInputRebind
        || pendingFresh || changed !== undefined)) {
      if (changed?.sourceChangedAt) {
        // A replayed receipt cannot authorize inputs first observed after that click.
        if (changed.sourceChangedAt >= input.observedThrough) return "held";
        if (changed.replacementInputDigest !== inputDigest) {
          await tx.update(roomJournalModelRecoveries).set({ sourceChangedAt: input.now, replacementInputDigest: inputDigest })
            .where(eq(grants.id, changed.id));
          return "held";
        }
        const replaySafety = await resolveFreshJournalAttemptReplaySafety({
          roomId: candidate.roomId,
          operationId: candidate.workId,
          callType: candidate.workKind === "extraction"
            ? "room_stenographer" : "room_event_compaction",
          // Claim and spend fence every receipt newer than the original
          // click. Once that grant is retired, this observation is the next
          // authorization boundary; only a still-newer receipt blocks it.
          occurredAfter: changed.sourceChangedAt,
        }, tx);
        if (replaySafety.decision === "block_unknown"
          || !dependencies?.length
          || !await input.admitsFreshServiceInputs?.(
            tx,
            dependencies,
            candidate.roomId,
          )) return "held";
        freshServiceInputs = true;
      } else {
        const replaySafety = await resolveFreshJournalAttemptReplaySafety({
          roomId: candidate.roomId,
          operationId: candidate.workId,
          callType: candidate.workKind === "extraction" ? "room_stenographer" : "room_event_compaction",
          ...(pendingFresh ? { occurredAtOrAfter: prior.authorizedAt } : {}),
        }, tx);
        if (replaySafety.decision === "block_unknown"
          || !dependencies?.length
          || !await input.admitsFreshServiceInputs?.(
            tx,
            dependencies,
            candidate.roomId,
          )) return "held";
        freshServiceInputs = true;
      }
    }
    if ((failureCode === "input_evidence_changed" || failureCode === "unknown")
      && !freshServiceInputs) {
      return "held";
    }
    if (!canonicalServiceAttempt && !legacyServiceAttempt && !freshServiceInputs) return "held";

    // A deployment may receive the operator click before the ordinary retry
    // has translated the legacy catch-all failure. The exact null-commitment
    // proof above establishes that this was the same pre-wire input drift;
    // relabel it under the Room lock so the normal claim path consumes the
    // fresh grant instead of racing another automatic retry.
    if (candidate.workKind === "extraction"
      && failureCode === "unknown"
      && freshServiceInputs) {
      await tx.update(roomJournalBatches).set({
        errorCode: "input_evidence_changed",
      }).where(and(
        eq(roomJournalBatches.id, candidate.workId),
        eq(roomJournalBatches.roomId, candidate.roomId),
        eq(roomJournalBatches.status, "failed"),
        eq(roomJournalBatches.errorCode, "unknown"),
        eq(roomJournalBatches.attemptCount, candidate.observedAttempt),
        eq(roomJournalBatches.lastErrorAt, candidate.observedFailureAt),
      ));
      await tx.update(roomJournalState).set({
        lastExtractionErrorCode: "input_evidence_changed",
        extractionRetryAfter: null,
        updatedAt: input.now,
      }).where(and(
        eq(roomJournalState.roomId, candidate.roomId),
        eq(roomJournalState.lastExtractionErrorCode, "unknown"),
        eq(roomJournalState.lastExtractionErrorAt, candidate.observedFailureAt),
      ));
    }

    const classification = classifyManualJournalRecoveryRequest({
      failureAt,
      observedThrough: input.observedThrough,
      now: input.now,
      prior: prior === undefined || (freshServiceInputs && prior.sourceChangedAt !== null) ? "none"
        : prior.spentAt === null ? "pending" : "spent",
    });
    if (classification !== "queue") {
      return classification === "duplicate" ? "duplicate" : "held";
    }
    if (!freshServiceInputs && (await resolveFreshJournalAttemptReplaySafety({
      roomId: candidate.roomId,
      operationId: candidate.workId,
      callType: candidate.workKind === "extraction" ? "room_stenographer" : "room_event_compaction",
      occurredAfter: input.observedThrough,
    }, tx)).decision === "block_unknown") return "held";
    if (restoreFailureModel) {
      // Late-receipt cancellation restores this original service model.
      await tx.update(roomJournalBatches).set({ lastErrorModelId: failureModelId })
        .where(and(eq(roomJournalBatches.id, candidate.workId), isNull(roomJournalBatches.lastErrorModelId)));
    }
    if (candidate.workKind === "extraction" && failureCode === "invalid_output") {
      // This backoff belongs to the rejected answer. A newly approved attempt
      // can run immediately, after the ordinary worker rechecks its inputs.
      await tx.update(roomJournalState).set({ extractionRetryAfter: null }).where(and(
        eq(roomJournalState.roomId, candidate.roomId),
        eq(roomJournalState.lastExtractionErrorCode, "invalid_output"),
        eq(roomJournalState.lastExtractionErrorAt, candidate.observedFailureAt),
      ));
    }
    const authorization = {
      observedThrough: input.observedThrough,
      authorizedAt: input.observedThrough,
      targetModelId: input.modelId,
      authorizedBy: input.authorizedBy,
      authorizedInputDigest: inputDigest ?? null,
      freshServiceInputs,
    };
    if (prior && freshServiceInputs && prior.sourceChangedAt !== null && prior.spentAt === null) {
      await tx.update(roomJournalModelRecoveries).set({ ...authorization, claimedAt: null, claimLeaseToken: null,
        sourceChangedAt: null, replacementInputDigest: null }).where(eq(grants.id, prior.id));
      return "queued";
    }
    await tx.insert(roomJournalModelRecoveries).values({
      ...authorization,
      roomId: candidate.roomId,
      workKind: candidate.workKind,
      workId: candidate.workId,
      sourceBatchId: candidate.sourceBatchId,
      rebuildGeneration: candidate.rebuildGeneration,
      observedAttempt: candidate.observedAttempt,
      observedFailureAt: candidate.observedFailureAt,
    });
  return "queued";
}

/**
 * Queue one fresh, possibly billable service attempt for each exact Journal
 * hold observed by the operator. Healthy and actively progressing work is not
 * counted; every candidate is rechecked under its Room lock.
 */
export async function requestManualJournalRecovery(
  input: ManualJournalRecoveryInput,
): Promise<ManualJournalRecoveryResult> {
  if (!input.modelId.trim() || input.modelId.trim() !== input.modelId
    || input.observedThrough > input.now) return { queued: 0, held: 0 };
  const page = parseManualJournalRecoveryPage(input.page);
  return input.db.transaction(async (tx) => {
    const [authorizer] = await tx.select({ id: users.id }).from(users).where(and(
      eq(users.id, input.authorizedBy),
      isNull(users.disabledAt),
    )).limit(1);
    if (!authorizer) throw new Error("Journal recovery authorizer is unavailable");
    const spentExtractionRecovery = tx.select({ one: sql`1` })
      .from(roomJournalModelRecoveries)
      .where(and(
        eq(roomJournalModelRecoveries.roomId, roomJournalBatches.roomId),
        eq(roomJournalModelRecoveries.workKind, "extraction"),
        eq(roomJournalModelRecoveries.workId, sql<string>`${roomJournalBatches.id}::text`),
        eq(roomJournalModelRecoveries.rebuildGeneration, roomJournalState.rebuildGeneration),
        eq(roomJournalModelRecoveries.targetModelId, roomJournalBatches.lastErrorModelId),
        eq(roomJournalModelRecoveries.claimedAt, roomJournalBatches.startedAt),
        isNotNull(roomJournalModelRecoveries.claimLeaseToken),
        isNotNull(roomJournalModelRecoveries.spentAt),
        lte(roomJournalModelRecoveries.spentAt, roomJournalBatches.lastErrorAt),
      ));
    // Discovery and exact locked rechecks share the Journal worker's stable
    // Room/batch ordering. The cursor advances over every inspected row,
    // including holds and duplicate or actively progressing candidates.
    const extractionQuery = tx.select({
    roomId: roomJournalBatches.roomId,
    workId: roomJournalBatches.id,
    rebuildGeneration: roomJournalState.rebuildGeneration,
    observedAttempt: roomJournalBatches.attemptCount,
    observedFailureAt: roomJournalBatches.lastErrorAt,
  }).from(roomJournalBatches)
    .innerJoin(roomJournalState, eq(roomJournalState.roomId, roomJournalBatches.roomId))
    .where(and(
      page?.phase === "extraction"
        && page.roomAfter !== null && page.batchAfter !== null
        ? sql`(${roomJournalBatches.roomId}, ${roomJournalBatches.id})
            > (${page.roomAfter}::uuid, ${page.batchAfter}::uuid)`
        : undefined,
      eq(roomJournalBatches.status, "failed"),
      or(
        eq(roomJournalBatches.errorCode, "provider_outcome_unknown"),
        eq(roomJournalBatches.errorCode, "input_evidence_changed"),
        eq(roomJournalBatches.errorCode, "unknown"),
        and(
          eq(roomJournalBatches.errorCode, "invalid_output"),
          exists(spentExtractionRecovery),
        ),
      ),
      or(
        eq(roomJournalBatches.lastErrorAttempt, roomJournalBatches.attemptCount),
        // Discover the exact retired-worker pre-dispatch stamp so its locked
        // recheck can either issue one explicit grant or count an honest hold.
        and(
          eq(roomJournalBatches.errorCode, "provider_outcome_unknown"),
          gt(roomJournalBatches.attemptCount, 1),
          eq(
            roomJournalBatches.lastErrorAttempt,
            sql<number>`${roomJournalBatches.attemptCount} - 1`,
          ),
          isNotNull(roomJournalBatches.startedAt),
          eq(roomJournalBatches.lastErrorAt, roomJournalBatches.startedAt),
        ),
      ),
      lte(roomJournalBatches.lastErrorAt, input.observedThrough),
    )).orderBy(asc(roomJournalBatches.roomId), asc(roomJournalBatches.id));
    const extraction = page?.phase === "compaction"
      ? []
      : await (page === null
        ? extractionQuery
        : extractionQuery.limit(page.limit));
    const spentCompactionRecovery = tx.select({ one: sql`1` })
      .from(roomJournalModelRecoveries)
      .where(and(
        eq(roomJournalModelRecoveries.roomId, roomJournalState.roomId),
        eq(roomJournalModelRecoveries.workKind, "compaction"),
        eq(roomJournalModelRecoveries.rebuildGeneration, roomJournalState.rebuildGeneration),
        eq(roomJournalModelRecoveries.workId, sql<string>`${roomJournalState.compactionAcceptedPlan}->>'operationId'`),
        eq(roomJournalModelRecoveries.observedAttempt, sql<number>`${roomJournalState.lastCompactionErrorAttempt} - 1`),
        eq(roomJournalModelRecoveries.targetModelId, roomJournalState.lastCompactionErrorModelId),
        isNotNull(roomJournalModelRecoveries.claimLeaseToken),
        isNotNull(roomJournalModelRecoveries.spentAt),
        lte(roomJournalModelRecoveries.spentAt, roomJournalState.lastCompactionErrorAt),
      ));
    const compactionQuery = tx.select({
    roomId: roomJournalState.roomId,
    rebuildGeneration: roomJournalState.rebuildGeneration,
    observedAttempt: roomJournalState.compactionFailureCount,
    observedFailureAt: roomJournalState.lastCompactionErrorAt,
    plan: roomJournalState.compactionAcceptedPlan,
  }).from(roomJournalState).where(and(
    page?.phase === "compaction" && page.roomAfter !== null
      ? gt(roomJournalState.roomId, page.roomAfter)
      : undefined,
    or(
      eq(roomJournalState.lastCompactionErrorCode, "provider_outcome_unknown"),
      and(
        eq(roomJournalState.lastCompactionErrorCode, "invalid_output"),
        exists(spentCompactionRecovery),
      ),
    ),
    eq(roomJournalState.lastCompactionErrorAttempt, roomJournalState.compactionFailureCount),
    lte(roomJournalState.lastCompactionErrorAt, input.observedThrough),
  )).orderBy(asc(roomJournalState.roomId));
    const compaction = page !== null && page.phase === "extraction"
      ? []
      : await (page === null
        ? compactionQuery
        : compactionQuery.limit(page.limit));
    const candidates: Candidate[] = [
    ...extraction.flatMap((row) => row.observedFailureAt === null ? [] : [{
      roomId: row.roomId, workKind: "extraction" as const, workId: row.workId,
      sourceBatchId: row.workId, rebuildGeneration: row.rebuildGeneration,
      observedAttempt: row.observedAttempt, observedFailureAt: row.observedFailureAt,
    }]),
    ...compaction.flatMap((row) => row.observedFailureAt === null ? [] : [{
      roomId: row.roomId, workKind: "compaction" as const,
      workId: row.plan?.operationId ?? "",
      sourceBatchId: null, rebuildGeneration: row.rebuildGeneration,
      observedAttempt: row.observedAttempt, observedFailureAt: row.observedFailureAt,
    }]),
  ];
    let queued = 0;
    let held = 0;
    for (const candidate of candidates) {
      input.page?.onCandidate?.(candidate.workKind === "extraction"
        ? `extraction:${candidate.roomId}:${candidate.workId}` : `compaction:${candidate.roomId}`);
      const outcome = await queueCandidate(tx, candidate, input);
      if (outcome === "queued") queued += 1;
      else if (outcome === "held") held += 1;
    }
    if (page?.phase === "extraction") {
      const last = extraction.at(-1);
      return {
        queued,
        held,
        nextCursor: extraction.length === page.limit && last !== undefined
          ? `extraction:${last.roomId}:${last.workId}`
          : "compaction:",
      };
    }
    const last = compaction.at(-1);
    if (page?.phase === "compaction"
      && compaction.length === page.limit && last !== undefined) {
      return {
        queued,
        held,
        nextCursor: `compaction:${last.roomId}`,
      };
    }
    return { queued, held };
  });
}
