import type {
  DurableRecordEnvelope,
  DurableSleepClaim,
  DurableSleepReadinessResult,
  DurableSleepSearchReadinessResult,
} from "@nautilo/reflection/durable";
import {
  RECORD_SEARCH_POLICY_V1,
  type RecordEmbeddingPort,
  type RecordSearchProjectionV1,
} from "@nautilo/reflection/search";

import { advanceTerminalAuthorityClosure } from "./authority-closure";
import type {
  AuthorityReconciliationPorts,
  AuthorityProjectionStorePort,
  CurrentAuthorityProjection,
  MaterializedAccessAudience,
} from "./authority-contracts";
import {
  readAuthorityReconciliationContinuation,
  reconcileRecordAuthority,
  sealedAuthorityReconciliationContinuation,
} from "./authority-reconciliation";
import type { ProjectedAuthorityEligibility } from "./authority-eligibility";
import type { RecordRepositoryPort } from "./contracts";
import type {
  CurrentRecordSearchProjectionCoordinate,
  PostgresRecordSearchProjectionStore,
} from "./postgres-record-search-projection-store";
import type {
  DurableSemanticReadinessPort,
  SameRoomSemanticBindingPort,
} from "./durable-semantic-composition";
import type { RecordSearchCommitmentPort } from "./record-search-composition";

import {
  advanceColdAuthorityProof,
  type ColdProofCells,
  type ColdProofStore,
} from "./cold-authority-proof";
export { PostgresColdAuthorityProof } from "./postgres-cold-authority-proof";

const AUTHORITY_WORK_MAXIMUM = 256;

export interface MissingTerminalStructuralDependencyRepairPort {
  repairMissingTerminalStructuralDependency(input: Readonly<{
    parentRecordRef: string;
    parentProcessingGeneration: number;
    childRecordRef: string;
    childProcessingGeneration: number;
  }>): Promise<"repaired" | "replayed" | "unavailable">;
}

function sameSortedStrings(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

function unavailable(
  failureCode: Extract<DurableSleepReadinessResult, { status: "unavailable" }>["failureCode"],
): DurableSleepReadinessResult {
  return { status: "unavailable", failureCode };
}

function projectionMatches(
  current: CurrentRecordSearchProjectionCoordinate,
  desired: RecordSearchProjectionV1,
): boolean {
  return current.recordProcessingGeneration === desired.recordProcessingGeneration
    && current.projectionVersion === desired.projectionVersion
    && current.embeddingProvider === desired.embedding.provenance.provider
    && current.embeddingCanonicalModel === desired.embedding.provenance.canonicalModel
    && current.embeddingDimensions === desired.embedding.provenance.dimensions
    && current.embeddingContractVersion === desired.embedding.provenance.contractVersion;
}

/**
 * Enforces authority -> selected payload open -> compatible embedding order for
 * one durable semantic Record. A paused authority traversal is retried through
 * the durable work lease rather than storing semantic traversal bytes here.
 */
export class DurableRecordSemanticReadiness
implements DurableSemanticReadinessPort {
  constructor(private readonly ports: Readonly<{
    coldProof?: ColdProofStore;
    repository: RecordRepositoryPort;
    bindings: SameRoomSemanticBindingPort;
    eligibility: ProjectedAuthorityEligibility;
    authorityProjections: AuthorityProjectionStorePort;
    authorityReconciliation: AuthorityReconciliationPorts;
    embedding: RecordEmbeddingPort;
    searchProjections: PostgresRecordSearchProjectionStore;
    commitments: Pick<RecordSearchCommitmentPort, "roomAnchor">;
    missingTerminalDependencies?: MissingTerminalStructuralDependencyRepairPort;
    historicalRepairRetryAt?: () => number;
  }>) {}

  async #advanceColdAuthority(
    owner: DurableSleepClaim,
    target: Readonly<{ recordRef: string; processingGeneration: number }>,
    delegated: boolean,
    signal?: AbortSignal,
  ): Promise<DurableSleepReadinessResult> {
    const proof = this.ports.coldProof;
    if (proof === undefined) return unavailable("authority_unavailable");
    if (delegated && proof.runExactReplacement === undefined) {
      return unavailable("authority_unavailable");
    }
    const repairs: Parameters<MissingTerminalStructuralDependencyRepairPort["repairMissingTerminalStructuralDependency"]>[0][] = [];
    let requestedAudience: readonly string[] | undefined;
    let access: MaterializedAccessAudience | undefined;
    const visit = (cells: ColdProofCells) => advanceColdAuthorityProof(
      target.recordRef, cells, {
        materialize: humans => {
          const currentAccess = access;
          if (currentAccess && humans.length === currentAccess.humanRefs.length
            && humans.every((id, index) => id === currentAccess.humanRefs[index])) return Promise.resolve(currentAccess);
          requestedAudience = humans;
          return Promise.resolve(null);
        },
        repairSunset: (parent, child) => {
          repairs.push({parentRecordRef: parent.recordRef, parentProcessingGeneration: parent.generation,
            childRecordRef: child.recordRef, childProcessingGeneration: child.generation});
          return Promise.resolve();
        },
      }, AUTHORITY_WORK_MAXIMUM, signal,
    );
    // A shared replacement may contain thousands of edges. Reuse the
    // transaction cache for bounded slices once the first checkpoint exists.
    // Commit each installation separately so its refreshed stamps are visible.
    let continueUnderLease = false;
    const visitRoot = async (cells: ColdProofCells) => {
      // Ordinary small proofs yield after their usual slice. A large saved root
      // can use the remaining lease for more independently fenced transactions.
      const cursor = await cells.get<{observations: number}>("state", "cursor");
      continueUnderLease = (cursor?.observations ?? 0) >= AUTHORITY_WORK_MAXIMUM;
      return visit(cells);
    };
    const visitReplacement = async (cells: ColdProofCells) => {
      if (owner.recordRef === target.recordRef || !await cells.get("state", "cursor")) return visit(cells);
      continueUnderLease = true;
      const started = performance.now();
      let attemptedInstallation = false;
      const scoped: ColdProofCells = { ...cells, install(input) {
        attemptedInstallation = true;
        return cells.install(input);
      } };
      for (let slice = 1; ; slice++) {
        const result = await visit(scoped);
        if (result !== "progress" || attemptedInstallation || slice >= 8
          || performance.now() - started >= 250) return result;
      }
    };
    const advance = () => delegated
      ? proof.runExactReplacement!(owner, target, visitReplacement, { replayableTraversal: true })
      : proof.run(owner, visitRoot, { replayableTraversal: true });
    // Returning to the parent resolver reopens all preceding exposures. Do a
    // bounded amount of useful work while its lease is live. Each transaction
    // independently checks the lease, proof owner, representation and policy.
    const started = performance.now();
    let result = await advance();
    for (let count = 1; continueUnderLease && result === "progress"
      && count < 8 && performance.now() - started < 1_500; count++) {
      signal?.throwIfAborted();
      result = await advance();
    }
    if (result === "waiting" && requestedAudience) {
      // The access-Room resolver uses the same connection pool as the proof.
      // Release the proof transaction first. The next visit checks the lease,
      // every recorded authority coordinate, and the exact resolved audience.
      signal?.throwIfAborted();
      access = await this.ports.authorityReconciliation.accessAudiences
        .resolveOrCreateExact(requestedAudience);
      result = await advance();
    }
    for (const repair of repairs) {
      await this.ports.missingTerminalDependencies
        ?.repairMissingTerminalStructuralDependency(repair);
    }
    if (result === "installed") return { status: "ready" };
    if (result === "progress") return { status: "waiting", retryAt: "after_checkpoint" };
    if (result !== "unavailable" && this.ports.historicalRepairRetryAt) {
      return { status: "waiting", retryAt: this.ports.historicalRepairRetryAt() };
    }
    return unavailable("authority_unavailable");
  }

  /**
   * Recover one exact current successor under the live parent repair's durable
   * fence. Its own semantic-work row is deliberately not claimed or changed.
   */
  async ensureExactReplacementAuthority(
    owner: DurableSleepClaim,
    target: Readonly<{ recordRef: string; processingGeneration: number }>,
    signal?: AbortSignal,
  ): Promise<DurableSleepReadinessResult> {
    if (
      this.ports.authorityReconciliation.selection.selectedRepresentation
        !== "ordinary"
    ) return unavailable("authority_unavailable");
    const blocked = await this.ports.authorityProjections.isImmediatelyBlocked({
      recordRef: target.recordRef,
    });
    if (blocked !== null) return unavailable("authority_unavailable");
    const work = await this.ports.bindings.resolveWork(target.recordRef);
    if (work === null) return unavailable("authority_unavailable");
    const opened = await this.ports.repository.read({
      recordRef: target.recordRef,
      readBindingRef: work.readBindingRef,
    });
    if (
      opened.status !== "available"
      || opened.record.recordRef !== target.recordRef
      || opened.record.lifecycle !== "current"
      || opened.record.processingGeneration !== target.processingGeneration
    ) return unavailable("authority_unavailable");
    const current = await this.ports.authorityProjections.readCurrent(
      target.recordRef,
    );
    if (
      current !== null
      && current.processingState === "current"
      && current.recordDisposition === "available"
      && current.recordLifecycle === "current"
    ) return { status: "ready" };
    if (
      current !== null
      && (
        current.processingState === "unavailable"
        || current.processingState === "purged"
        || current.recordDisposition !== "available"
        || current.recordLifecycle !== "current"
      )
    ) return unavailable("authority_unavailable");
    return this.#advanceColdAuthority(owner, target, true, signal);
  }

  async ensureHistoricalJournalInput(
    owner: DurableSleepClaim,
    ownerProcessingGeneration: number,
    historicalRecordRef: string,
    signal?: AbortSignal,
  ): Promise<DurableSleepReadinessResult> {
    if (this.ports.authorityReconciliation.selection.selectedRepresentation !== "ordinary"
      || this.ports.historicalRepairRetryAt === undefined
      || owner.recordRef === historicalRecordRef) return unavailable("authority_unavailable");
    const projections = this.ports.authorityProjections;
    if (await projections.isImmediatelyBlocked({ recordRef: historicalRecordRef }) !== null) {
      return unavailable("authority_unavailable");
    }
    const existing = await projections.readCurrent(historicalRecordRef);
    if (existing !== null) return unavailable("authority_unavailable");
    const proof = await this.#advanceColdAuthority(owner, {
      recordRef: owner.recordRef, processingGeneration: ownerProcessingGeneration,
    }, true, signal);
    // Successful installation requires the worker to reopen and authorize the
    // exact retired input from scratch under the current invocation audience.
    return proof.status === "ready"
      ? { status: "waiting", retryAt: this.ports.historicalRepairRetryAt() }
      : proof;
  }

  async ensureAuthority(
    claim: DurableSleepClaim,
    signal?: AbortSignal,
  ): Promise<DurableSleepReadinessResult> {
    const existing = await this.ports.authorityProjections.readCurrent(
      claim.recordRef,
    );
    if (
      existing !== null
      && existing.processingState === "current"
      && existing.recordDisposition === "available"
      && (this.ports.authorityReconciliation.selection.selectedRepresentation === "ordinary" || existing.protectedAuthorityCurrent === true)
    ) return { status: "ready" };

    if (claim.freshAssessmentId) return unavailable("authority_unavailable");
    const reconcileWithDurableProgress = async (input: Readonly<{
      recordRef: string;
      current: CurrentAuthorityProjection;
      workBindingRef: string;
    }>): Promise<"applied" | "waiting" | "unavailable"> => {
      const [lease] = await this.ports.authorityProjections
        .claimDueReconciliations(1, {
          recordRef: input.recordRef,
          sourceChangeGeneration: input.current.sourceChangeGeneration,
        });
      if (lease === undefined) {
        if (input.current.processingState !== "current") {
          // Dirty/reconciling work can be leased or durably deferred by another
          // worker. Never bypass that ownership by restarting from scratch.
          return this.ports.historicalRepairRetryAt === undefined
            ? "unavailable"
            : "waiting";
        }
        // A representation augmentation can legitimately reuse a completed
        // receipt for the shared logical projection. It has no dirty lease or
        // checkpoint to resume, so retain the established direct path.
        const reconciled = await reconcileRecordAuthority({
          recordRef: input.recordRef,
          sourceChangeGeneration: input.current.sourceChangeGeneration,
          workBindingRef: input.workBindingRef,
          maxOperations: AUTHORITY_WORK_MAXIMUM,
        }, this.ports.authorityReconciliation);
        return reconciled.status === "applied" ? "applied" : "unavailable";
      }
      const continuation = readAuthorityReconciliationContinuation(
        lease,
        this.ports.authorityReconciliation.commitments,
      );
      const reconciled = await reconcileRecordAuthority({
        leaseToken: lease.leaseToken,
        recordRef: input.recordRef,
        sourceChangeGeneration: input.current.sourceChangeGeneration,
        workBindingRef: input.workBindingRef,
        maxOperations: AUTHORITY_WORK_MAXIMUM,
        ...(continuation === undefined ? {} : { continuation }),
      }, this.ports.authorityReconciliation);
      if (reconciled.status === "applied") return "applied";
      const retryAt = this.ports.historicalRepairRetryAt?.();
      if (reconciled.status === "paused" && retryAt !== undefined) {
        const sealedCheckpoint = sealedAuthorityReconciliationContinuation({
          recordRef: lease.recordRef,
          expectedProjectionGeneration: lease.expectedProjectionGeneration,
          continuation: reconciled.continuation,
        }, this.ports.authorityReconciliation.commitments);
        try {
          const deferred = await this.ports.authorityProjections
            .deferReconciliation({
              ...lease,
              sealedCheckpoint,
              nextAttemptAt: new Date(retryAt),
              terminal: false,
            });
          return deferred === "deferred" ? "waiting" : "unavailable";
        } finally {
          sealedCheckpoint.fill(0);
        }
      }
      return "unavailable";
    };

    // Generic encrypted Record dependencies are not public metadata. The native
    // Stenographer bootstrap is performed by its source-owned metadata adapter.
    if (existing === null && this.ports.authorityReconciliation.selection.selectedRepresentation === "protected") {
      return unavailable("authority_unavailable");
    }
    if (existing === null && this.ports.coldProof) {
      return this.#advanceColdAuthority(claim, {
        recordRef: claim.recordRef,
        processingGeneration: claim.generation,
      }, false, signal);
    }
    if (existing === null) {
      const expectedExposureGenerations = new Map<string, number>();
      const openedRecords = new Map<string, Awaited<ReturnType<RecordRepositoryPort["read"]>>>();
      const workBindings = new Map<string, Awaited<ReturnType<SameRoomSemanticBindingPort["resolveWork"]>>>();
      let additionalTraversalWork = 0;
      const consumeAdditionalTraversalWork = (): boolean => {
        if (additionalTraversalWork >= AUTHORITY_WORK_MAXIMUM) return false;
        additionalTraversalWork += 1;
        return true;
      };
      const workFor = async (recordRef: string) => {
        if (!workBindings.has(recordRef)) {
          workBindings.set(recordRef, await this.ports.bindings.resolveWork(recordRef));
        }
        return workBindings.get(recordRef) ?? null;
      };
      const open = async (recordRef: string) => {
        const cached = openedRecords.get(recordRef);
        if (cached !== undefined) return cached;
        if (!consumeAdditionalTraversalWork()) return null;
        const work = await workFor(recordRef);
        if (work === null) return null;
        const opened = await this.ports.repository.read({
          recordRef,
          readBindingRef: work.readBindingRef,
        });
        openedRecords.set(recordRef, opened);
        return opened;
      };
      const currentStructuralRef = async (
        parent: DurableRecordEnvelope,
        recordRef: string,
      ): Promise<string | null> => {
        const visited = new Set<string>();
        let currentRef = recordRef;
        while (visited.size < AUTHORITY_WORK_MAXIMUM) {
          if (visited.has(currentRef)) return null;
          visited.add(currentRef);
          const opened = await open(currentRef);
          if (opened === null || opened.status !== "available") return null;
          if (opened.record.lifecycle === "current") return currentRef;
          const work = await workFor(currentRef);
          if (work === null || !consumeAdditionalTraversalWork()) return null;
          const successors = await this.ports.repository.readSuccessors({
            recordRef: currentRef,
            readBindingRef: work.readBindingRef,
            limit: 2,
          });
          if (
            successors.status !== "available"
            || successors.page.continuation !== undefined
          ) return null;
          if (successors.page.items.length === 0) {
            if (
              currentRef === recordRef
              && opened.record.lifecycle === "sunset"
              && this.ports.missingTerminalDependencies !== undefined
            ) {
              await this.ports.missingTerminalDependencies
                .repairMissingTerminalStructuralDependency({
                  parentRecordRef: parent.recordRef,
                  parentProcessingGeneration: parent.processingGeneration,
                  childRecordRef: opened.record.recordRef,
                  childProcessingGeneration: opened.record.processingGeneration,
                });
            }
            return null;
          }
          if (successors.page.items.length !== 1) return null;
          const edge = successors.page.items[0]!;
          if (
            edge.predecessorRecordRef !== currentRef
            || opened.record.lifecycle === "superseded" && edge.relation !== "supersedes"
            || opened.record.lifecycle === "resolved" && edge.relation !== "resolves"
            || opened.record.lifecycle === "sunset"
          ) return null;
          currentRef = edge.successorRecordRef;
        }
        return null;
      };
      const repairHistoricalAuthority = async (input: Readonly<{
        record: DurableRecordEnvelope;
        exposure: Extract<
          NonNullable<DurableRecordEnvelope["semantic"]["modelExposureDependencies"]>[number],
          { kind: "record" }
        >;
      }>): Promise<"ready" | "progress" | "waiting" | "unavailable"> => {
        const expected = new Map<string, Readonly<{
          processingGeneration: number;
          terminalAuthorityLeafHandles: readonly string[];
        }>>([[input.record.recordRef, {
          processingGeneration: input.exposure.observedProcessingGeneration,
          terminalAuthorityLeafHandles: input.exposure.terminalAuthorityLeafHandles,
        }]]);
        const pending = [input.record.recordRef];
        const indexed = new Set<string>();
        while (pending.length > 0) {
          const recordRef = pending.shift()!;
          if (indexed.has(recordRef)) continue;
          if (indexed.size >= AUTHORITY_WORK_MAXIMUM) return "unavailable";
          indexed.add(recordRef);
          const opened = await open(recordRef);
          if (opened === null || opened.status !== "available") {
            return "unavailable";
          }
          pending.push(...opened.record.semantic.childRecordRefs);
          for (
            const exposure of opened.record.semantic
              .modelExposureDependencies ?? []
          ) {
            if (exposure.kind !== "record") continue;
            const prior = expected.get(exposure.recordRef);
            if (
              prior !== undefined
              && (
                prior.processingGeneration
                  !== exposure.observedProcessingGeneration
                || !sameSortedStrings(
                  prior.terminalAuthorityLeafHandles,
                  exposure.terminalAuthorityLeafHandles,
                )
              )
            ) return "unavailable";
            expected.set(exposure.recordRef, {
              processingGeneration: exposure.observedProcessingGeneration,
              terminalAuthorityLeafHandles:
                exposure.terminalAuthorityLeafHandles,
            });
            pending.push(exposure.recordRef);
          }
        }
        const closure = await advanceTerminalAuthorityClosure({
          rootRecordRef: input.record.recordRef,
          maxVisitedRecords: AUTHORITY_WORK_MAXIMUM,
          nodes: {
            readNode: async (recordRef) => {
              const opened = await open(recordRef);
              if (opened === null || opened.status !== "available") {
                return { status: "unavailable" as const };
              }
              const coordinate = expected.get(recordRef);
              if (coordinate !== undefined) {
                if (!sameSortedStrings(
                  opened.record.semantic.terminalAuthorityLeafHandles,
                  coordinate.terminalAuthorityLeafHandles,
                )) return { status: "unavailable" as const };
                if (opened.record.lifecycle === "current") {
                  if (
                    opened.record.processingGeneration
                      !== coordinate.processingGeneration
                  ) return { status: "unavailable" as const };
                } else {
                  if (
                    (opened.record.lifecycle !== "superseded"
                      && opened.record.lifecycle !== "resolved")
                    || opened.record.processingGeneration
                      !== coordinate.processingGeneration + 1
                  ) return { status: "unavailable" as const };
                  const work = await workFor(recordRef);
                  if (work === null || !consumeAdditionalTraversalWork()) {
                    return { status: "unavailable" as const };
                  }
                  const successors = await this.ports.repository.readSuccessors({
                    recordRef,
                    readBindingRef: work.readBindingRef,
                    limit: 2,
                  });
                  if (
                    successors.status !== "available"
                    || successors.page.continuation !== undefined
                    || successors.page.items.length !== 1
                    || successors.page.items[0]!.predecessorRecordRef !== recordRef
                    || successors.page.items[0]!.relation
                      !== (opened.record.lifecycle === "superseded"
                        ? "supersedes"
                        : "resolves")
                  ) return { status: "unavailable" as const };
                }
              } else if (opened.record.lifecycle !== "current") {
                // A retired structural input has no exact historical coordinate
                // unless the producing payload also recorded it as model
                // exposure. Never infer that coordinate from its current body.
                return { status: "unavailable" as const };
              }

              const childRecordRefs = new Set(
                opened.record.semantic.childRecordRefs,
              );
              const directAuthorityLeafHandles = opened.record.semantic
                .sourceDependencies
                .filter((source) => source.authorityBearing)
                .map((source) => source.terminalAuthorityLeafHandle);
              for (
                const exposure of opened.record.semantic
                  .modelExposureDependencies ?? []
              ) {
                if (exposure.kind === "source") {
                  directAuthorityLeafHandles.push(
                    exposure.terminalAuthorityLeafHandle,
                  );
                  continue;
                }
                childRecordRefs.add(exposure.recordRef);
              }
              return {
                status: "available" as const,
                node: {
                  recordRef,
                  childRecordRefs: [...childRecordRefs],
                  directAuthorityLeafHandles,
                  declaredTerminalAuthorityLeafHandles:
                    opened.record.semantic.terminalAuthorityLeafHandles,
                },
              };
            },
          },
        });
        if (
          closure.status !== "complete"
          || !sameSortedStrings(
            closure.terminalAuthorityLeafHandles,
            input.exposure.terminalAuthorityLeafHandles,
          )
        ) return "unavailable";
        // Reserve the same bounded work budget that reconciliation will spend
        // resolving current canonical access for every original terminal leaf.
        for (const _handle of closure.terminalAuthorityLeafHandles) {
          if (!consumeAdditionalTraversalWork()) return "unavailable";
        }
        const installed = await this.ports.authorityProjections
          .installInitialClosure({
            recordRef: input.record.recordRef,
            closureGeneration: 1,
            terminalAuthorityLeafHandles:
              closure.terminalAuthorityLeafHandles,
          });
        if (installed === "conflict") return "unavailable";
        let current = await this.ports.authorityProjections.readCurrent(
          input.record.recordRef,
        );
        if (
          current === null
          || current.recordLifecycle !== input.record.lifecycle
          || current.recordDisposition !== "available"
          || !sameSortedStrings(
            current.terminalAuthorityLeafHandles,
            input.exposure.terminalAuthorityLeafHandles,
          )
        ) return "unavailable";
        if (
          current.processingState === "current"
          && (
            this.ports.authorityReconciliation.selection
              .selectedRepresentation === "ordinary"
            || current.protectedAuthorityCurrent === true
          )
        ) return "ready";
        if (
          current.processingState === "unavailable"
          || current.processingState === "purged"
        ) return "unavailable";
        const reconciled = await reconcileWithDurableProgress({
          recordRef: input.record.recordRef,
          current,
          workBindingRef:
            `semantic:${claim.recordRef}:${claim.generation}:historical`,
        });
        if (reconciled !== "applied") return reconciled;
        current = await this.ports.authorityProjections.readCurrent(
          input.record.recordRef,
        );
        return current !== null
          && current.processingState === "current"
          && current.recordLifecycle === input.record.lifecycle
          && current.recordDisposition === "available"
          && sameSortedStrings(
            current.terminalAuthorityLeafHandles,
            input.exposure.terminalAuthorityLeafHandles,
          )
          && (
            this.ports.authorityReconciliation.selection
              .selectedRepresentation === "ordinary"
            || current.protectedAuthorityCurrent === true
          )
          ? "progress"
          : "unavailable";
      };
      let historicalRepairProgress = false;
      let historicalRepairWaiting = false;
      const closure = await advanceTerminalAuthorityClosure({
        rootRecordRef: claim.recordRef,
        maxVisitedRecords: AUTHORITY_WORK_MAXIMUM,
        nodes: {
          readNode: async (recordRef) => {
            const work = await workFor(recordRef);
            if (work === null) return { status: "unavailable" as const };
            const opened = await open(recordRef);
            if (opened === null || opened.status !== "available") {
              return { status: "unavailable" as const };
            }
            if (opened.record.lifecycle !== "current") {
              return { status: "unavailable" as const };
            }
            const expectedGeneration = expectedExposureGenerations.get(recordRef);
            if (
              expectedGeneration !== undefined
              && expectedGeneration !== opened.record.processingGeneration
            ) return { status: "unavailable" as const };
            const exposure = opened.record.semantic.modelExposureDependencies ?? [];
            const exposureRecordRefs: string[] = [];
            const historicalExposureLeafHandles: string[] = [];
            for (const dependency of exposure) {
              if (dependency.kind !== "record") continue;
              const existingExpectation = expectedExposureGenerations.get(
                dependency.recordRef,
              );
              if (
                (existingExpectation !== undefined
                  && existingExpectation
                    !== dependency.observedProcessingGeneration)
              ) return { status: "unavailable" as const };
              expectedExposureGenerations.set(
                dependency.recordRef,
                dependency.observedProcessingGeneration,
              );
              const exposed = await open(dependency.recordRef);
              if (exposed === null || exposed.status !== "available") {
                return { status: "unavailable" as const };
              }
              if (!sameSortedStrings(
                exposed.record.semantic.terminalAuthorityLeafHandles,
                dependency.terminalAuthorityLeafHandles,
              )) return { status: "unavailable" as const };
              if (
                exposed.record.lifecycle === "current"
                && exposed.record.processingGeneration
                  === dependency.observedProcessingGeneration
              ) {
                exposureRecordRefs.push(dependency.recordRef);
                continue;
              }
              if (
                (exposed.record.lifecycle !== "superseded"
                  && exposed.record.lifecycle !== "resolved")
                || exposed.record.processingGeneration
                  !== dependency.observedProcessingGeneration + 1
              ) return { status: "unavailable" as const };
              const exposedWork = await workFor(dependency.recordRef);
              if (
                exposedWork === null
                || !consumeAdditionalTraversalWork()
              ) return { status: "unavailable" as const };
              const successors = await this.ports.repository.readSuccessors({
                recordRef: dependency.recordRef,
                readBindingRef: exposedWork.readBindingRef,
                limit: 2,
              });
              if (
                successors.status !== "available"
                || successors.page.continuation !== undefined
                || successors.page.items.length !== 1
                || successors.page.items[0]!.predecessorRecordRef
                  !== dependency.recordRef
                || successors.page.items[0]!.relation
                  !== (exposed.record.lifecycle === "superseded"
                    ? "supersedes"
                    : "resolves")
              ) return { status: "unavailable" as const };
              let currentAuthority = await this.ports.authorityProjections.readCurrent(
                dependency.recordRef,
              );
              if (
                (
                  currentAuthority === null
                  || currentAuthority.processingState !== "current"
                  || currentAuthority.recordDisposition !== "available"
                  || currentAuthority.recordLifecycle !== exposed.record.lifecycle
                  || !sameSortedStrings(
                    currentAuthority.terminalAuthorityLeafHandles,
                    dependency.terminalAuthorityLeafHandles,
                  )
                  || this.ports.authorityReconciliation.selection
                    .selectedRepresentation === "protected"
                    && currentAuthority.protectedAuthorityCurrent !== true
                )
              ) {
                const repair = await repairHistoricalAuthority({
                  record: exposed.record,
                  exposure: dependency,
                });
                if (repair === "progress") historicalRepairProgress = true;
                if (repair === "waiting") historicalRepairWaiting = true;
                if (repair !== "ready") {
                  return { status: "unavailable" as const };
                }
              }
              currentAuthority = await this.ports.authorityProjections.readCurrent(
                dependency.recordRef,
              );
              if (
                currentAuthority === null
                || currentAuthority.processingState !== "current"
                || currentAuthority.recordDisposition !== "available"
                || currentAuthority.recordLifecycle !== exposed.record.lifecycle
                || !sameSortedStrings(
                  currentAuthority.terminalAuthorityLeafHandles,
                  dependency.terminalAuthorityLeafHandles,
                )
              ) return { status: "unavailable" as const };
              const eligible = await this.ports.eligibility.check({
                recordRef: dependency.recordRef,
                invocationAudience: work.invocationAudience,
              });
              if (eligible.status !== "eligible") {
                return { status: "unavailable" as const };
              }
              // This is immutable provenance that the model observed, not
              // present structural support. Its current authority remains in
              // the closure, but its successor is never traversed back to the
              // owner as a dependency edge.
              historicalExposureLeafHandles.push(
                ...dependency.terminalAuthorityLeafHandles,
              );
            }
            const structuralChildRefs: string[] = [];
            for (const childRecordRef of opened.record.semantic.childRecordRefs) {
              const currentRef = await currentStructuralRef(
                opened.record,
                childRecordRef,
              );
              if (currentRef === null) return { status: "unavailable" as const };
              structuralChildRefs.push(currentRef);
            }
            const directAuthorityLeafHandles = [
              ...opened.record.semantic.sourceDependencies
                .filter((source) => source.authorityBearing)
                .map((source) => source.terminalAuthorityLeafHandle),
              ...exposure.flatMap(dependency => dependency.kind === "source"
                ? [dependency.terminalAuthorityLeafHandle] : []),
              ...historicalExposureLeafHandles,
            ];
            return {
              status: "available" as const,
              node: {
                recordRef,
                // Current exposure participates in authority closure. Retired
                // exposure is verified above as historical provenance only.
                childRecordRefs: [...new Set([
                  ...structuralChildRefs,
                  ...exposureRecordRefs,
                ])],
                directAuthorityLeafHandles,
                declaredTerminalAuthorityLeafHandles:
                  opened.record.semantic.terminalAuthorityLeafHandles,
              },
            };
          },
        },
      });
      if (closure.status !== "complete") {
        if (
          (historicalRepairProgress || historicalRepairWaiting)
          && this.ports.historicalRepairRetryAt !== undefined
        ) {
          return {
            status: "waiting",
            retryAt: this.ports.historicalRepairRetryAt(),
          };
        }
        return unavailable("authority_unavailable");
      }
      const installed = await this.ports.authorityProjections.installInitialClosure({
        recordRef: claim.recordRef,
        closureGeneration: 1,
        terminalAuthorityLeafHandles: closure.terminalAuthorityLeafHandles,
      });
      if (installed === "conflict") return unavailable("authority_unavailable");
    }

    const current = await this.ports.authorityProjections.readCurrent(claim.recordRef);
    if (current === null) return unavailable("authority_unavailable");
    if (
      current.processingState === "current"
      && current.recordDisposition === "available"
      && (this.ports.authorityReconciliation.selection.selectedRepresentation === "ordinary" || current.protectedAuthorityCurrent === true)
    ) return { status: "ready" };
    if (
      current.processingState === "unavailable"
      || current.processingState === "purged"
      || current.recordDisposition !== "available"
    ) return unavailable("authority_unavailable");
    const reconciled = await reconcileWithDurableProgress({
      recordRef: claim.recordRef,
      current,
      workBindingRef: `semantic:${claim.recordRef}:${claim.generation}`,
    });
    if (reconciled === "applied") return { status: "ready" };
    if (
      reconciled === "waiting"
      && this.ports.historicalRepairRetryAt !== undefined
    ) return { status: "waiting", retryAt: this.ports.historicalRepairRetryAt() };
    return unavailable("authority_unavailable");
  }

  async ensureSearchProjection(
    claim: DurableSleepClaim,
    signal?: AbortSignal,
  ): Promise<DurableSleepSearchReadinessResult> {
    const work = await this.ports.bindings.resolveWork(claim.recordRef);
    if (work === null) return unavailable("record_unavailable");
    const eligible = await this.ports.eligibility.check({
      recordRef: claim.recordRef,
      invocationAudience: work.invocationAudience,
    });
    if (eligible.status !== "eligible") return unavailable("authority_unavailable");
    const opened = await this.ports.repository.read({
      recordRef: claim.recordRef,
      readBindingRef: work.readBindingRef,
    });
    if (opened.status !== "available") return unavailable("record_unavailable");
    const resolved = await this.ports.bindings.resolve(opened.record);
    if (resolved.status !== "available") return unavailable("authority_unavailable");
    const roomAnchorCommitment = this.ports.commitments.roomAnchor(
      resolved.binding.roomAnchorRef,
    );
    if (claim.freshAssessmentId !== undefined || claim.singleSummaryRecovery !== undefined) {
      // These grants can reuse a current indexed statement. The singleton
      // grant covers one Organizer attempt, so rebuilding its vector requires
      // a separate ordinary maintenance admission.
      const current = await this.ports.searchProjections.readCurrent(claim.recordRef);
      return current?.recordProcessingGeneration === opened.record.processingGeneration
        && current.roomAnchorCommitment === roomAnchorCommitment
        ? { status: "ready" } : unavailable("projection_unavailable");
    }
    const eligibleForDispatch = async () => (await this.ports.eligibility.check({
      recordRef: claim.recordRef,
      invocationAudience: resolved.binding.invocationAudience,
    })).status === "eligible";
    if (!await eligibleForDispatch()) return unavailable("authority_unavailable");
    const embedded = await this.ports.embedding.embed({
      purpose: "record.statement_embedding",
      plaintext: opened.record.semantic.statement,
      ...(signal === undefined ? {} : { signal }),
    });
    if (embedded.status === "unavailable" && embedded.reason === "embedding_route_refused") {
      return { status: "waiting_for_embedding_provider" };
    }
    if (embedded.status !== "available") return unavailable("embedding_unavailable");
    if (!await eligibleForDispatch()) return unavailable("authority_unavailable");
    const current = await this.ports.searchProjections.readCurrent(claim.recordRef);
    const desired: RecordSearchProjectionV1 = {
      recordRef: claim.recordRef,
      recordProcessingGeneration: opened.record.processingGeneration,
      projectionVersion: RECORD_SEARCH_POLICY_V1.projectionVersion,
      projectionGeneration: current === null ? 1 : current.projectionGeneration + 1,
      embedding: embedded.embedding,
    };
    if (
      current !== null
      && current.roomAnchorCommitment === roomAnchorCommitment
      && projectionMatches(current, desired)
    ) {
      return { status: "ready" };
    }
    const result = current === null
      ? await this.ports.searchProjections.publish(desired, roomAnchorCommitment)
      : await this.ports.searchProjections.replace({
          expectedProjectionGeneration: current.projectionGeneration,
          projection: desired,
          roomAnchorCommitment,
        });
    return result === "published" || result === "replayed" || result === "replaced"
      ? { status: "ready" }
      : unavailable("projection_unavailable");
  }
}
