import { acquireEncryptionConsumptionFence, acquireRoomWriteLock, and, eq, gt, hasSettledJournalPreServiceRefusal, inArray, isNull, resolveFreshJournalAttemptReplaySafety, resolveModelAttemptReplaySafety, roomJournalBatches,
  roomJournalModelRecoveries, roomJournalState,
  sessionMessages, sessions, users, type DirectDatabase,
  type StenographerCompactionAcceptedPlan } from "@nautilo/db";
import { getUsageContext, MemoryProviderOutcomeUnknownError } from "@nautilo/agent";
import { createRoomSideModelInvoker, extractionInputDigest, extractionModelExposureDependencies, compactionModelExposureDependencies,
  resolveAcceptedOrdinaryCompactionCoordinates,
  resolveCurrentOrdinaryExtractionCoordinates, retireDigestBoundExtractionGrant, retireDigestBoundCompactionGrant,
  retireLegacyExtractionGrantForLateReceipt,
  StenographerInputAuthorityUnavailableError,
  type ExtractionClaim, type CompactionClaim, type AdmittedStenographerModel } from "@nautilo/runtime";
import type { DurableModelExposureDependency, DurableRecordEnvelope } from "@nautilo/reflection/durable";
import type { PersonalMemoryEvidence } from "@nautilo/reflection-bridge/server";
import { parseMemoryOperationBinding, type MemoryOperationBinding } from "@nautilo/types";
import { openMemoryOperation, type OpenMemoryOperationInput } from "./personal-memory-operation";
import { getCurrentProtectedMemoryEvidence } from "./protected-memory-model-evidence";

type RecordDependency = Extract<DurableModelExposureDependency, { kind: "record" }>;
type Transaction = Parameters<Parameters<DirectDatabase["transaction"]>[0]>[0];

type Common = Pick<OpenMemoryOperationInput, "ports" | "budget" | "commitmentKey"> & {
  db: DirectDatabase;
  resolveServiceModel(): string;
  assertAvailable(): Promise<void>;
  classifyCurrentInputs?: (
    tx: Transaction,
    dependencies: readonly DurableModelExposureDependency[],
    roomId: string,
  ) => Promise<PersonalMemoryEvidence | null>;
  readRetiredJournalPredecessor?: (dependency: RecordDependency, roomId: string) => Promise<DurableRecordEnvelope | null>;
  /** Pure injection seam for funding-boundary tests. */
  createInvoker?: typeof createRoomSideModelInvoker;
};

export type ProtectedStenographerFundingClaim =
  | Readonly<{
      readonly kind: "extraction";
      readonly sourceBatchId: string;
      readonly roomId: string;
      readonly namespaceId: string;
      readonly leaseToken: string;
    }>
  | Readonly<{
      readonly kind: "compaction";
      readonly workId: string;
      readonly roomId: string;
      readonly namespaceId: string;
      readonly leaseToken: string;
      readonly acceptedPlan: Extract<
        StenographerCompactionAcceptedPlan,
        { owner: "protected" }
      >;
    }>;

type Dependencies =
  () => Promise<readonly DurableModelExposureDependency[] | undefined>;

function sameCompactionPlan(
  left: StenographerCompactionAcceptedPlan | null,
  right: StenographerCompactionAcceptedPlan,
): boolean {
  if (
    left === null
    || left.version !== right.version
    || left.owner !== right.owner
    || left.operationId !== right.operationId
    || left.rebuildGeneration !== right.rebuildGeneration
    || left.previousRollupId !== right.previousRollupId
  ) return false;
  if (left.owner === "protected" || right.owner === "protected") {
    return left.owner === right.owner;
  }
  return JSON.stringify(left.selectedEventIds)
      === JSON.stringify(right.selectedEventIds)
    && JSON.stringify(left.protectedTailEventIds)
      === JSON.stringify(right.protectedTailEventIds);
}

async function assertDirectInputAuthorityAvailable(input: Readonly<{
  db: DirectDatabase;
  roomId: string;
  dependencies: readonly DurableModelExposureDependency[] | undefined;
}>): Promise<void> {
  const messageIds = [...new Set((input.dependencies ?? []).flatMap((dependency) => {
    if (dependency.kind !== "source" || dependency.sourceKind !== "message") return [];
    const match = /^message:(\d+)$/.exec(dependency.logicalSourceRef);
    if (match === null) return [];
    const id = Number(match[1]);
    return Number.isSafeInteger(id) && id > 0 ? [id] : [];
  }))];
  if (messageIds.length === 0) return;
  const rows = await input.db.select({
    id: sessionMessages.id,
    disabledAt: users.disabledAt,
  }).from(sessionMessages)
    .innerJoin(sessions, eq(sessions.id, sessionMessages.sessionId))
    .innerJoin(users, eq(users.id, sessions.ownerId))
    .where(and(
      inArray(sessionMessages.id, messageIds),
      eq(sessions.roomId, input.roomId),
    ))
    .limit(messageIds.length + 1);
  if (rows.some((row) => row.disabledAt !== null)) {
    throw new StenographerInputAuthorityUnavailableError();
  }
}

/** The existing batch/compaction lease owns both acceptance and publication. */
export function createStenographerMemoryFunding(input: Common) {
  const admit = async (
    claim: ExtractionClaim | CompactionClaim | ProtectedStenographerFundingClaim,
    stage: "extraction" | "compaction",
    dependencies: Dependencies,
    expectedDependencies: readonly DurableModelExposureDependency[] | undefined,
    protectedEvidence: boolean,
  ): Promise<AdmittedStenographerModel> => {
    const extraction = stage === "extraction";
    const operationKey = extraction
      ? "batchId" in claim
        ? claim.batchId
        : "sourceBatchId" in claim
          ? claim.sourceBatchId
          : (() => { throw new TypeError("Memory extraction claim is invalid"); })()
      : "modelOperationId" in claim
        ? claim.modelOperationId
        : "workId" in claim
          ? claim.workId
          : (() => { throw new TypeError("Memory compaction claim is invalid"); })();
    const currentLease = () => and(eq(roomJournalState.roomId, claim.roomId),
      eq(extraction ? roomJournalState.leaseToken : roomJournalState.compactionLeaseToken, claim.leaseToken),
      gt(extraction ? roomJournalState.leaseExpiresAt : roomJournalState.compactionLeaseExpiresAt, new Date()));
    const manualRecoveryId = "manualModelRecoveryId" in claim
      ? claim.manualModelRecoveryId
      : undefined;
    const manualRecoveryTarget = async (
      tx: Parameters<Parameters<DirectDatabase["transaction"]>[0]>[0],
    ): Promise<Readonly<{ targetModelId: string; freshServiceInputs: boolean }> | null> => {
      if (manualRecoveryId === undefined) return null;
      const [recovery] = await tx.select({
        targetModelId: roomJournalModelRecoveries.targetModelId,
        freshServiceInputs: roomJournalModelRecoveries.freshServiceInputs,
      }).from(roomJournalModelRecoveries).where(and(
        eq(roomJournalModelRecoveries.id, manualRecoveryId),
        eq(roomJournalModelRecoveries.roomId, claim.roomId),
        eq(roomJournalModelRecoveries.workKind, stage),
        eq(roomJournalModelRecoveries.workId, operationKey),
        eq(roomJournalModelRecoveries.claimLeaseToken, claim.leaseToken),
        isNull(roomJournalModelRecoveries.spentAt),
        isNull(roomJournalModelRecoveries.sourceChangedAt),
      )).limit(1).for("update", { of: roomJournalModelRecoveries });
      if (!recovery) {
        throw new Error("Manual Journal recovery authorization changed");
      }
      return recovery;
    };
    const assertManualServiceBinding = (
      value: MemoryOperationBinding,
      targetModelId: string | null,
    ) => {
      if (targetModelId !== null
        && (value.kind !== "service"
          || value.role !== "memorySummarization"
          || value.modelId !== targetModelId)) {
        throw new Error("Manual Journal recovery binding changed");
      }
      return value;
    };
    const assertCurrent = async () => {
      await input.assertAvailable();
      const lease = await input.db.select({ roomId: roomJournalState.roomId }).from(roomJournalState).where(currentLease()).limit(2);
      if (lease.length !== 1) throw new Error("Memory processing lease changed");
    };
    const bind = (
      resolve: (
        legacyServiceModelId?: string,
        previousServiceBinding?: Extract<MemoryOperationBinding, { kind: "service" }>,
      ) => Promise<MemoryOperationBinding>,
    ) => input.db.transaction(async tx => {
      const leases = await tx.select({ roomId: roomJournalState.roomId,
        accepted: roomJournalState.compactionAcceptedModelBinding,
        acceptedPlan: roomJournalState.compactionAcceptedPlan })
        .from(roomJournalState).where(currentLease()).for("update").limit(2);
      if (leases.length !== 1) throw new Error("Memory processing lease changed");
      if (extraction) {
        const rows = await tx.select({ accepted: roomJournalBatches.acceptedModelBinding }).from(roomJournalBatches)
          .where(and(eq(roomJournalBatches.id, operationKey), eq(roomJournalBatches.roomId, claim.roomId), eq(roomJournalBatches.status, "running"))).for("update").limit(2);
        if (rows.length !== 1) throw new Error("Memory extraction batch changed");
        const manualRecovery = await manualRecoveryTarget(tx);
        const targetModelId = manualRecovery?.targetModelId ?? null;
        if (rows[0]!.accepted !== null) {
          if (manualRecovery?.freshServiceInputs) {
            const previous = assertManualServiceBinding(
              parseMemoryOperationBinding(rows[0]!.accepted),
              targetModelId,
            );
            if (previous.kind !== "service") {
              throw new Error("Manual Journal recovery binding changed");
            }
            const accepted = await resolve(targetModelId!, previous);
            assertManualServiceBinding(accepted, targetModelId);
            await tx.update(roomJournalBatches).set({ acceptedModelBinding: accepted })
              .where(eq(roomJournalBatches.id, operationKey));
            return accepted;
          }
          return assertManualServiceBinding(
            parseMemoryOperationBinding(rows[0]!.accepted),
            targetModelId,
          );
        }
        const accepted = await (targetModelId === null
          ? resolve()
          : resolve(targetModelId));
        assertManualServiceBinding(accepted, targetModelId);
        await tx.update(roomJournalBatches).set({ acceptedModelBinding: accepted }).where(eq(roomJournalBatches.id, operationKey));
        return accepted;
      }
      const acceptedPlan = "acceptedPlan" in claim
        ? claim.acceptedPlan
        : (() => { throw new TypeError("Memory compaction plan is invalid"); })();
      const manualRecovery = await manualRecoveryTarget(tx);
      const targetModelId = manualRecovery?.targetModelId ?? null;
      if (leases[0]!.accepted !== null) {
        if (!sameCompactionPlan(leases[0]!.acceptedPlan, acceptedPlan)) {
          throw new Error("Memory compaction acceptance changed");
        }
        const previous = assertManualServiceBinding(
          parseMemoryOperationBinding(leases[0]!.accepted),
          targetModelId,
        );
        if (!manualRecovery?.freshServiceInputs) return previous;
        if (previous.kind !== "service") {
          throw new Error("Manual Journal recovery binding changed");
        }
        const accepted = await resolve(targetModelId!, previous);
        assertManualServiceBinding(accepted, targetModelId);
        await tx.update(roomJournalState).set({
          compactionAcceptedModelBinding: accepted,
        }).where(currentLease());
        return accepted;
      }
      if (leases[0]!.acceptedPlan !== null) {
        if (targetModelId === null
          || !sameCompactionPlan(leases[0]!.acceptedPlan, acceptedPlan)) {
          throw new Error("Memory compaction acceptance is incoherent");
        }
        const accepted = await resolve(targetModelId);
        assertManualServiceBinding(accepted, targetModelId);
        await tx.update(roomJournalState).set({
          compactionAcceptedModelBinding: accepted,
        }).where(currentLease());
        return accepted;
      }
      const accepted = await (targetModelId === null
        ? resolve()
        : resolve(targetModelId));
      assertManualServiceBinding(accepted, targetModelId);
      await tx.update(roomJournalState).set({
        compactionAcceptedModelBinding: accepted,
        compactionAcceptedPlan: acceptedPlan,
      }).where(currentLease());
      return accepted;
    });
    const ports = protectedEvidence
      ? getCurrentProtectedMemoryEvidence()
      : input.ports;
    if (ports === undefined) {
      throw new Error("Protected Memory evidence is unavailable");
    }
    const readPredecessor = input.readRetiredJournalPredecessor;
    const readRetiredJournalPredecessor =
      !protectedEvidence && extraction && readPredecessor !== undefined
        ? (dependency: RecordDependency) => readPredecessor(dependency, claim.roomId)
        : undefined;
    if (!protectedEvidence && extraction) {
      const replaySafety = await resolveModelAttemptReplaySafety({
        kind: "operation",
        roomId: claim.roomId,
        callType: "room_stenographer",
        operationId: operationKey,
      }, {
        db: input.db,
        knownNonusableResult:
          "batchId" in claim
          && claim.previousModelResultKnownNonusable === true,
      });
      if (replaySafety.decision === "block_unknown"
        && !("manualModelRecoveryId" in claim
          && claim.manualModelRecoveryId !== undefined)) {
        throw new MemoryProviderOutcomeUnknownError();
      }
      await assertDirectInputAuthorityAvailable({
        db: input.db,
        roomId: claim.roomId,
        dependencies: expectedDependencies,
      });
    }
    const admitted = await openMemoryOperation({
      ports, role: "memorySummarization", operationKey, dependencies, bind, assertCurrent,
      requireCurrentServicePayer: "requiresCurrentServicePayer" in claim && claim.requiresCurrentServicePayer === true,
      budget: input.budget, commitmentKey: input.commitmentKey,
      resolveServiceModel: () => input.resolveServiceModel(),
      ...(readRetiredJournalPredecessor === undefined ? {} : { readRetiredJournalPredecessor }),
    });
    await admitted.assertExposure(expectedDependencies);
    if (protectedEvidence) {
      const replaySafety = await resolveModelAttemptReplaySafety({
        kind: "operation",
        roomId: claim.roomId,
        callType: extraction
          ? "room_stenographer"
          : "room_event_compaction",
        operationId: operationKey,
      }, { db: input.db });
      if (replaySafety.decision === "block_unknown") {
        throw new MemoryProviderOutcomeUnknownError();
      }
    }
    const createRecoveryGuard = (recoveryId: string) => {
      // Only sibling transports for this invocation may share a spend, and only
      // after the exact preceding transport has settled a pre-service refusal.
      let previous: { attemptId: string | undefined; spentAt: Date } | undefined;
      return async (signal?: AbortSignal) => {
        signal?.throwIfAborted();
        const currentAttemptId = getUsageContext()?.trackedAttemptId;
        const prior = previous;
        const outcome = await input.db.transaction(async tx => {
          if ((await acquireEncryptionConsumptionFence(tx)).mode !== "plaintext_only") {
            throw new Error("Manual Journal recovery data mode changed");
          }
          await acquireRoomWriteLock(tx, claim.roomId);
          const [state] = await tx.select({
            rebuildGeneration: roomJournalState.rebuildGeneration,
            leaseToken: extraction
              ? roomJournalState.leaseToken
              : roomJournalState.compactionLeaseToken,
            leaseExpiresAt: extraction
              ? roomJournalState.leaseExpiresAt
              : roomJournalState.compactionLeaseExpiresAt,
            accepted: roomJournalState.compactionAcceptedModelBinding,
            acceptedPlan: roomJournalState.compactionAcceptedPlan,
          }).from(roomJournalState)
            .where(eq(roomJournalState.roomId, claim.roomId))
            .limit(1).for("update", { of: roomJournalState });
          const now = new Date();
          if (!state
            || state.leaseToken !== claim.leaseToken
            || state.leaseExpiresAt === null
            || state.leaseExpiresAt <= now) {
            throw new Error("Memory processing lease changed");
          }
          const [recovery] = await tx.select({
            id: roomJournalModelRecoveries.id,
            rebuildGeneration: roomJournalModelRecoveries.rebuildGeneration,
            authorizedInputDigest: roomJournalModelRecoveries.authorizedInputDigest,
            authorizedAt: roomJournalModelRecoveries.authorizedAt,
            freshServiceInputs: roomJournalModelRecoveries.freshServiceInputs,
          }).from(roomJournalModelRecoveries).where(and(
            eq(roomJournalModelRecoveries.id, recoveryId),
            eq(roomJournalModelRecoveries.roomId, claim.roomId),
            eq(roomJournalModelRecoveries.workKind, stage),
            eq(roomJournalModelRecoveries.workId, operationKey),
            eq(roomJournalModelRecoveries.claimLeaseToken, claim.leaseToken),
            eq(roomJournalModelRecoveries.targetModelId, admitted.modelId),
            prior ? eq(roomJournalModelRecoveries.spentAt, prior.spentAt) : isNull(roomJournalModelRecoveries.spentAt),
            isNull(roomJournalModelRecoveries.sourceChangedAt),
          )).limit(1).for("update", { of: roomJournalModelRecoveries });
          if (!recovery
            || recovery.rebuildGeneration !== state.rebuildGeneration) {
            throw new Error("Manual Journal recovery authorization changed");
          }
          if (prior && (!currentAttemptId || !prior.attemptId
            || currentAttemptId === prior.attemptId
            || !await hasSettledJournalPreServiceRefusal({
              roomId: claim.roomId,
              operationId: operationKey,
              callType: extraction ? "room_stenographer" : "room_event_compaction",
              attemptId: prior.attemptId,
            }, tx))) throw new MemoryProviderOutcomeUnknownError();
          const retireChangedInputs = async (replacementDigest?: string | null) => {
            if (prior) return;
            const retired = extraction
              ? await retireDigestBoundExtractionGrant(tx, {
                  roomId: claim.roomId, batchId: operationKey, leaseToken: claim.leaseToken,
                }, recoveryId, now, replacementDigest)
              : await retireDigestBoundCompactionGrant(tx, {
                  roomId: claim.roomId, modelOperationId: operationKey, leaseToken: claim.leaseToken,
                }, recoveryId, now, replacementDigest);
            if (!retired) throw new Error("Manual Journal recovery authorization changed");
          };
          if (extraction) {
            const [batch] = await tx.select({
              accepted: roomJournalBatches.acceptedModelBinding,
              status: roomJournalBatches.status,
            }).from(roomJournalBatches).where(and(
              eq(roomJournalBatches.id, operationKey),
              eq(roomJournalBatches.roomId, claim.roomId),
            )).limit(1).for("update", { of: roomJournalBatches });
            if (!batch || batch.status !== "running") {
              throw new Error("Memory extraction batch changed");
            }
            assertManualServiceBinding(
              parseMemoryOperationBinding(batch.accepted),
              admitted.modelId,
            );
            const currentCoordinates = recovery.authorizedInputDigest !== null || prior
              ? await resolveCurrentOrdinaryExtractionCoordinates(tx, claim.roomId, operationKey)
              : null;
            const expectedEvidence = expectedDependencies?.length
              ? await input.classifyCurrentInputs?.(
                  tx,
                  expectedDependencies,
                  claim.roomId,
                )
              : null;
            if (prior && (!expectedDependencies?.length || !currentCoordinates
              || currentCoordinates.inputDigest !== extractionInputDigest(operationKey, expectedDependencies))) {
              return "source_changed" as const;
            }
            if (recovery.authorizedInputDigest !== null) {
              const claimDigest = expectedDependencies?.length
                ? extractionInputDigest(operationKey, expectedDependencies) : null;
              if (claimDigest !== recovery.authorizedInputDigest
                || currentCoordinates?.inputDigest !== recovery.authorizedInputDigest
                || !expectedEvidence
                || (recovery.freshServiceInputs && expectedEvidence.kind !== "service")) {
                await retireChangedInputs(currentCoordinates?.inputDigest);
                return "source_changed" as const;
              }
            } else if (recovery.freshServiceInputs || !expectedEvidence) {
              // Rows written before extraction digests cannot authorize a different prompt.
              await tx.delete(roomJournalModelRecoveries).where(and(
                eq(roomJournalModelRecoveries.id, recoveryId),
                eq(roomJournalModelRecoveries.claimLeaseToken, claim.leaseToken),
                isNull(roomJournalModelRecoveries.spentAt),
                isNull(roomJournalModelRecoveries.sourceChangedAt),
              ));
              return "source_changed" as const;
            }
          } else {
            if (!sameCompactionPlan(
              state.acceptedPlan,
              "acceptedPlan" in claim
                ? claim.acceptedPlan
                : (() => { throw new TypeError("Memory compaction plan is invalid"); })(),
            )) throw new Error("Memory compaction acceptance changed");
            assertManualServiceBinding(
              parseMemoryOperationBinding(state.accepted),
              admitted.modelId,
            );
            const coordinates = await resolveAcceptedOrdinaryCompactionCoordinates(
              tx,
              claim.roomId,
            );
            const currentDigest = coordinates?.inputDigest
              ?? recovery.authorizedInputDigest;
            const payerCurrent = !recovery.freshServiceInputs
              || (coordinates?.dependencies?.length
                && (await input.classifyCurrentInputs?.(
                  tx,
                  coordinates.dependencies,
                  claim.roomId,
                ))?.kind === "service");
            if (coordinates === null
              || coordinates.workId !== operationKey
              || coordinates.rebuildGeneration !== recovery.rebuildGeneration
              || recovery.authorizedInputDigest === null
              || coordinates.inputDigest !== recovery.authorizedInputDigest
              || !payerCurrent) {
              if (recovery.authorizedInputDigest !== null) await retireChangedInputs(currentDigest);
              return "source_changed" as const;
            }
          }
          const replaySafety = await resolveFreshJournalAttemptReplaySafety({
            roomId: claim.roomId,
            operationId: operationKey,
            callType: extraction ? "room_stenographer" : "room_event_compaction",
            ...(recovery.freshServiceInputs
              ? { occurredAtOrAfter: recovery.authorizedAt }
              : { occurredAfter: recovery.authorizedAt }),
            ...(currentAttemptId === undefined ? {} : {
              excludeAttemptId: currentAttemptId,
            }),
          }, tx);
          if (replaySafety.decision === "block_unknown") {
            if (prior) return "provider_outcome_unknown" as const;
            if (recovery.freshServiceInputs) {
              await retireChangedInputs(recovery.authorizedInputDigest);
              return "source_changed" as const;
            }
            if (extraction) {
              if (!await retireLegacyExtractionGrantForLateReceipt(tx, {
                roomId: claim.roomId, batchId: operationKey, leaseToken: claim.leaseToken,
              }, recoveryId, now)) throw new Error("Extraction recovery authorization changed");
              return "provider_outcome_unknown" as const;
            }
            await tx.delete(roomJournalModelRecoveries).where(and(
              eq(roomJournalModelRecoveries.id, recoveryId),
              eq(roomJournalModelRecoveries.claimLeaseToken, claim.leaseToken),
              eq(roomJournalModelRecoveries.freshServiceInputs, false),
              isNull(roomJournalModelRecoveries.spentAt),
              isNull(roomJournalModelRecoveries.sourceChangedAt),
            ));
            return "provider_outcome_unknown" as const;
          }
          // The recovery row lock may have been held while cancellation arrived.
          // Throwing here rolls the transaction back without consuming consent.
          signal?.throwIfAborted();
          const spendAt = new Date();
          if (state.leaseExpiresAt <= spendAt) {
            throw new Error("Memory processing lease changed");
          }
          if (prior) return prior.spentAt;
          const spent = await tx.update(roomJournalModelRecoveries).set({
            spentAt: spendAt,
          }).where(and(
            eq(roomJournalModelRecoveries.id, recoveryId),
            isNull(roomJournalModelRecoveries.spentAt),
            isNull(roomJournalModelRecoveries.sourceChangedAt),
          )).returning({ id: roomJournalModelRecoveries.id });
          if (spent.length !== 1) throw new Error("Manual Journal recovery authorization changed");
          // Cancellation during the UPDATE still aborts this transaction before
          // COMMIT; there is deliberately no cancellation check after COMMIT.
          signal?.throwIfAborted();
          return spendAt;
        }, { isolationLevel: "serializable" });
        if (outcome === "source_changed") {
          throw new StenographerInputAuthorityUnavailableError();
        }
        if (outcome === "provider_outcome_unknown") {
          throw new MemoryProviderOutcomeUnknownError();
        }
        previous = { attemptId: currentAttemptId, spentAt: outcome };
      };
    };
    const createInvoker = (beforeProviderDispatch?: (signal?: AbortSignal) => Promise<void>) =>
      (input.createInvoker ?? createRoomSideModelInvoker)({ modelId: admitted.modelId,
        ...(admitted.humanUserId === null ? {} : { userId: admitted.humanUserId }),
        roomId: claim.roomId, laneKey: `room:${claim.roomId}:${stage}`, operationId: operationKey,
        callType: stage === "extraction" ? "room_stenographer" : "room_event_compaction",
        invocationPolicy: {
          modelFallbackMode: "none",
          sameModelRetryMode: "none",
        },
        ...(!protectedEvidence ? { allowUnpinnedSurplusRetry: true as const } : {}),
        ...(admitted.fundingSession === undefined ? {} : {
          fundingSession: protectedEvidence
            ? admitted.fundingSession
            : Object.freeze({ ...admitted.fundingSession, allowUnpinnedSurplusRetry: true as const }),
        }),
        ...(beforeProviderDispatch === undefined ? {} : { beforeProviderDispatch }),
        assertCurrent: () => admitted.assertCurrent(),
      });
    const invoke: AdmittedStenographerModel["invoke"] = manualRecoveryId === undefined
      ? createInvoker()
      : (prompt, signal, onDispatch) => createInvoker(createRecoveryGuard(manualRecoveryId))(prompt, signal, onDispatch);
    return {
      modelId: admitted.modelId,
      assertCurrent: () => admitted.assertCurrent(),
      invoke,
    };
  };
  return {
    admitExtractionModel: (
      claim: ExtractionClaim,
      dependencies: readonly DurableModelExposureDependency[] | undefined,
    ) => admit(
      claim,
      "extraction",
      () => Promise.resolve(extractionModelExposureDependencies(claim)),
      dependencies,
      false,
    ),
    admitCompactionModel: (
      claim: CompactionClaim,
      dependencies: readonly DurableModelExposureDependency[] | undefined,
    ) => admit(
      claim,
      "compaction",
      () => Promise.resolve(compactionModelExposureDependencies(claim)),
      dependencies,
      false,
    ),
    admitProtectedExtractionModel: (
      claim: Extract<ProtectedStenographerFundingClaim, { kind: "extraction" }>,
      dependencies: Dependencies,
    ) => dependencies().then((actual) =>
      admit(claim, "extraction", () => Promise.resolve(actual), actual, true)
    ),
    admitProtectedCompactionModel: (
      claim: Extract<ProtectedStenographerFundingClaim, { kind: "compaction" }>,
      dependencies: Dependencies,
    ) => dependencies().then((actual) =>
      admit(claim, "compaction", () => Promise.resolve(actual), actual, true)
    ),
  };
}
