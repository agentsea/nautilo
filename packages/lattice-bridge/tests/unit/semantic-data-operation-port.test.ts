import { describe, expect, test } from "bun:test";
import {
  DurableSleepSourceOwnerDisabledError,
  runDurableHierarchySleep,
  type DurableSleepClaim,
  type DurableSleepClaimOptions,
  type DurableSleepClaimResult,
  type DurableSleepSemanticPort,
  type DurableSleepWorkPort,
} from "@nautilo/reflection/durable";

import {
  bindReflectionSemanticDataOperationPort,
} from "../../src/server/reflection/semantic-data-operation-port.ts";
import {
  ClassifiedDataOperationError,
  type DataOperationPolicyBinding,
} from "../../src/transition/encryption-data-operation-owner.ts";
import type { LiveShadowEncryptionTransitionPolicy } from
  "../../src/transition/encryption-transition-policy.ts";

function claim(
  id: string,
  stage: DurableSleepClaim["stage"] = "authority_projection",
): DurableSleepClaim {
  return Object.freeze({
    logicalObjectRef: id,
    generation: 1,
    recordRef: id,
    changeReason: "created",
    stage,
    leaseToken: `lease-${id}`,
  });
}

function policyBinding(input: Readonly<{
  policy: LiveShadowEncryptionTransitionPolicy;
  token?: number;
  validTokens?: Set<number>;
  calls?: string[];
}>): DataOperationPolicyBinding & { token: number } {
  const binding = {
    token: input.token ?? 1,
    async resolve() {
      input.calls?.push(`resolve:${binding.token}`);
      return { policy: input.policy, revalidationToken: binding.token };
    },
    async revalidate(token: number) {
      input.calls?.push(`revalidate:${token}`);
      if (input.validTokens?.has(token) === false || (
        input.validTokens === undefined && token !== binding.token
      )) {
        throw new ClassifiedDataOperationError("stale", "policy changed");
      }
    },
  };
  return binding;
}

function workPort(input: Readonly<{
  next: (
    signal?: AbortSignal,
    options?: DurableSleepClaimOptions,
  ) => Promise<DurableSleepClaimResult>;
  calls?: string[];
}>): DurableSleepWorkPort {
  const port: DurableSleepWorkPort & { identity: string } = {
    identity: "work-port",
    async claimNext(signal, options) {
      expect(this.identity).toBe("work-port");
      input.calls?.push("claim");
      return input.next(signal, options);
    },
    async checkpoint() {
      expect(this.identity).toBe("work-port");
      input.calls?.push("checkpoint");
      return { status: "accepted" };
    },
    async pause() {
      expect(this.identity).toBe("work-port");
      input.calls?.push("pause");
      return { status: "accepted" };
    },
    async complete() {
      expect(this.identity).toBe("work-port");
      input.calls?.push("complete");
      return { status: "accepted" };
    },
    async defer() {
      expect(this.identity).toBe("work-port");
      input.calls?.push("defer");
      return { status: "deferred" };
    },
    async enqueue() {
      expect(this.identity).toBe("work-port");
      input.calls?.push("enqueue");
    },
  };
  return port;
}

function semanticPort(input: Readonly<{
  calls: string[];
  label: "ordinary" | "protected";
  includeAttempt?: boolean;
  includeBatch?: boolean;
  includeCheckpoints?: boolean;
  checkpointSave?: NonNullable<DurableSleepSemanticPort["organizerCheckpoints"]>["save"];
  resolveBatchFamily?: (claim: DurableSleepClaim) => string;
}>): DurableSleepSemanticPort {
  const call = (method: string) => input.calls.push(`${input.label}:${method}`);
  return {
    ...(input.includeCheckpoints === true
      ? {
          organizerCheckpoints: {
            ownsNarrowedQuestion: async () => {
              call("checkpoint-owner");
              return true;
            },
            read: async () => {
              call("checkpoint-read");
              return null;
            },
            save: input.checkpointSave ?? (async () => { call("checkpoint-save"); }),
          },
        }
      : {}),
    ...(input.includeAttempt === true
      ? {
          openOrganizationAttempt: async () => {
            call("open-attempt");
            return {
              assertCurrent: async () => { call("attempt-current"); },
              publish: async <Value>(publish: () => Promise<Value>) => {
                call("attempt-publish");
                return publish();
              },
              close: async () => { call("attempt-close"); },
            };
          },
        }
      : {}),
    ...(input.resolveBatchFamily === undefined
      ? {}
      : {
          resolveOrganizerBatchFamily: ({ claim: current }) =>
            Promise.resolve(input.resolveBatchFamily!(current)),
        }),
    resolveParentConflict: async () => {
      call("parent-conflict");
      return { status: "not_applicable" };
    },
    modelLaneReadiness: async () => {
      call("model-readiness");
      return { status: "ready" };
    },
    ensureAuthority: async () => {
      call("authority");
      return { status: "ready" };
    },
    ensureSearchProjection: async () => {
      call("search");
      return { status: "ready" };
    },
    loadOrganizerView: async () => {
      call("view");
      return { status: "no_change", reason: "already_covered" };
    },
    resolveDependencyLoss: async () => {
      call("dependency");
      return { status: "not_applicable" };
    },
    invokeOrganizer: async () => {
      call("organizer");
      return "proposal";
    },
    ...(input.includeBatch === true
      ? {
          invokeOrganizerBatch: async () => {
            call("organizer-batch");
            return "proposal-batch";
          },
        }
      : {}),
    applyProposal: async () => {
      call("apply");
      return { status: "unavailable", failureCode: "publication_unavailable" };
    },
  };
}

async function expectUnsupported(work: Promise<unknown>): Promise<void> {
  const error = await work.catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ClassifiedDataOperationError);
  expect((error as ClassifiedDataOperationError).failureClass).toBe(
    "unsupported",
  );
}

const POLICIES = {
  plain: { mode: "plaintext_only", shadowBehavior: "fallback" },
  fallback: { mode: "shadow_encryption", shadowBehavior: "fallback" },
  strict: { mode: "shadow_encryption", shadowBehavior: "strict" },
  full: { mode: "encrypted_only", shadowBehavior: "fallback" },
} as const satisfies Record<string, LiveShadowEncryptionTransitionPolicy>;

const HIERARCHY_BUDGET = Object.freeze({
  maxModelCalls: 1,
  maxVisitedRecords: 1,
  maxCreatedRecords: 1,
  maxTraversalWork: 1,
  maxStatementCharacters: 1_024,
});

function organizerView(current: DurableSleepClaim) {
  const snapshot = (recordRef: string) => ({
    recordRef,
    observedContentFingerprint: `fingerprint:${recordRef}`,
    posture: "derived" as const,
    anchors: ["room:wrapped-runtime"],
    statement: `Evidence ${recordRef}`,
    sourceRefs: [],
    childRecordRefs: [],
    structuralHeight: 0,
    lifecycle: "current" as const,
  });
  return {
    status: "ready" as const,
    view: {
      changed: {
        handle: "R1",
        snapshot: snapshot(current.recordRef),
        dependency: { kind: "record" as const, recordRef: current.recordRef },
      },
      candidates: [{
        handle: "R2",
        snapshot: snapshot(`neighbor:${current.recordRef}`),
        dependency: {
          kind: "record" as const,
          recordRef: `neighbor:${current.recordRef}`,
        },
      }],
      existingParents: [],
      maxSelectedChildren: 2,
    },
  };
}

async function runWrappedOrganizerScenario(input: Readonly<{
  policy: LiveShadowEncryptionTransitionPolicy;
  representation: "ordinary" | "protected";
  family: (claim: DurableSleepClaim) => string;
}>): Promise<Readonly<{
  outboundCalls: number;
  ordinaryCheckpointWrites: number;
  completed: number;
}>> {
  const claims = [
    claim(`${input.representation}-batch-a`, "organization"),
    claim(`${input.representation}-batch-b`, "organization"),
  ];
  const queue = [...claims];
  const calls: string[] = [];
  let ordinaryCheckpointWrites = 0;
  const ordinary = semanticPort({
    calls,
    label: "ordinary",
    includeAttempt: true,
    includeCheckpoints: true,
    checkpointSave: async items => {
      ordinaryCheckpointWrites += items.length;
      return items.map(item => item.claim);
    },
    resolveBatchFamily: input.family,
  });
  const protectedSemantic = semanticPort({
    calls,
    label: "protected",
    includeAttempt: true,
    ...(input.representation === "protected"
      ? { resolveBatchFamily: input.family }
      : {}),
  });
  const selected = input.representation === "ordinary"
    ? ordinary
    : protectedSemantic;
  selected.loadOrganizerView = current => Promise.resolve(organizerView(current));
  selected.applyProposal = async () => ({
    status: "applied",
    operation: "no_change",
    replayed: false,
    usage: {
      modelCalls: 0,
      visitedRecords: 0,
      createdRecords: 0,
      traversalWork: 0,
    },
  });
  let outboundCalls = 0;
  const paid: NonNullable<DurableSleepSemanticPort["invokeOrganizerBatch"]> =
    async batch => {
      outboundCalls += 1;
      return JSON.stringify({
        answers: batch.map((_, index) => ({
          question: `Q${index + 1}`,
          proposal: { operation: "no_change" },
        })),
      });
    };
  selected.invokeOrganizerBatch = paid;
  const ports = bindReflectionSemanticDataOperationPort({
    policy: policyBinding({ policy: input.policy, calls }),
    work: workPort({
      next: async () => {
        const current = queue.shift();
        return current === undefined
          ? { status: "empty" }
          : {
              status: "claimed",
              claim: current,
              executionRepresentation: input.representation,
              maximumStage: "organization",
            };
      },
    }),
    ordinary,
    protected: {
      ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
      semantic: protectedSemantic,
    },
    invokePreparedOrganizerBatch: paid,
  });
  const result = await runDurableHierarchySleep({
    work: ports.work,
    semantic: ports.semantic,
    budget: {
      maxWorkItems: 2,
      hierarchy: {
        maxModelCalls: 8,
        maxVisitedRecords: 32,
        maxCreatedRecords: 8,
        maxTraversalWork: 32,
        maxStatementCharacters: 4_096,
      },
    },
  });
  return { outboundCalls, ordinaryCheckpointWrites, completed: result.completed };
}

const narrowedDependency = (recordRef: string) => ({
  kind: "record" as const,
  recordRef,
  observedProcessingGeneration: 1,
  terminalAuthorityLeafHandles: [`leaf:${recordRef}`],
});

function checkpointOwnedView(current: DurableSleepClaim, omitted?: {recordRef: string}) {
  const root = narrowedDependency(current.recordRef);
  const denied = narrowedDependency(`denied:${current.recordRef}`);
  const eligible = narrowedDependency(`eligible:${current.recordRef}`);
  const candidates = [denied, eligible].filter(dependency => dependency.recordRef !== omitted?.recordRef);
  const snapshot = (recordRef: string) => ({
    recordRef,
    observedContentFingerprint: `fingerprint:${recordRef}`,
    posture: "derived" as const,
    anchors: ["room:checkpoint-owner"],
    statement: `Evidence ${recordRef}`,
    sourceRefs: [],
    childRecordRefs: [],
    structuralHeight: 0,
    lifecycle: "current" as const,
  });
  return {
    status: "ready" as const,
    view: {
      changed: {handle: "R1", snapshot: snapshot(root.recordRef), dependency: root},
      candidates: candidates.map((dependency, index) => ({
        handle: `R${index + 2}`,
        snapshot: snapshot(dependency.recordRef),
        dependency,
      })),
      existingParents: [],
      maxSelectedChildren: 3,
      applicationPlanToken: `plan:${current.recordRef}:${omitted?.recordRef ?? "complete"}`,
      modelExposureDependencies: [root, ...candidates],
    },
  };
}

async function runCheckpointOwnerBoundary(input: Readonly<{
  policy: LiveShadowEncryptionTransitionPolicy;
  representation: "ordinary" | "protected";
  fallback: boolean;
  disabled: boolean;
  pinned?: boolean;
}>) {
  const base = Object.freeze({
    ...claim(`checkpoint-owner:${input.policy.mode}:${input.representation}`, "organization"),
    modelBatchFamilyKey: "fresh",
  });
  const selected: DurableSleepClaim = input.pinned ? Object.freeze({
    ...base,
    narrowedOrganizerQuestion: {generation: 1, omitted: "old-omitted", question: "old-question"},
  }) : base;
  const queue = [selected];
  const calls: string[] = [];
  const pauses: Parameters<DurableSleepWorkPort["pause"]>[0][] = [];
  const baseWork = workPort({
    next: async (_signal, options) => {
      const current = queue.shift();
      return current === undefined ? {status: "empty"} : {
        status: "claimed",
        claim: current,
        executionRepresentation: input.representation,
        maximumStage: options?.maximumStage ?? "organization",
      };
    },
  });
  const durable: DurableSleepWorkPort = {
    ...baseWork,
    pause: async operation => {
      pauses.push(operation);
      return {status: "accepted"};
    },
    narrowedOrganizerQuestions: {
      commit: (_claim, kind, value) => JSON.stringify([kind, value]),
      prepare: () => {},
    },
  };
  const ordinary = semanticPort({
    calls, label: "ordinary", includeAttempt: true, includeCheckpoints: true,
    checkpointSave: async items => {
      calls.push("ordinary:checkpoint-save");
      return items.map(item => item.claim);
    },
  });
  const protectedSemantic = semanticPort({calls, label: "protected", includeAttempt: true});
  ordinary.loadOrganizerView = async (current, _signal, omitted) => checkpointOwnedView(current, omitted);
  protectedSemantic.loadOrganizerView = input.fallback
    ? async () => ({status: "waiting", retryAt: 1_000})
    : async (current, _signal, omitted) => checkpointOwnedView(current, omitted);
  const resolveFamily: NonNullable<DurableSleepSemanticPort["resolveOrganizerBatchFamily"]> = async request => {
    const denied = narrowedDependency(`denied:${request.claim.recordRef}`);
    if (input.disabled && request.modelExposureDependencies?.some(dependency =>
      dependency.kind === "record" && dependency.recordRef === denied.recordRef)) {
      throw new DurableSleepSourceOwnerDisabledError(denied);
    }
    return "eligible-family";
  };
  ordinary.resolveOrganizerBatchFamily = resolveFamily;
  protectedSemantic.resolveOrganizerBatchFamily = resolveFamily;
  const applied = async () => ({
    status: "applied" as const,
    operation: "no_change" as const,
    replayed: false,
    usage: {modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0},
  });
  ordinary.applyProposal = applied;
  protectedSemantic.applyProposal = applied;
  let modelCalls = 0;
  const paid: NonNullable<DurableSleepSemanticPort["invokeOrganizerBatch"]> = async batch => {
    modelCalls += 1;
    return JSON.stringify({answers: batch.map((_, index) => ({
      question: `Q${index + 1}`,
      proposal: {operation: "no_change"},
    }))});
  };
  ordinary.invokeOrganizerBatch = paid;
  protectedSemantic.invokeOrganizerBatch = paid;
  const ports = bindReflectionSemanticDataOperationPort({
    policy: policyBinding({policy: input.policy, calls}),
    work: durable,
    ordinary,
    protected: {
      ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
      semantic: protectedSemantic,
      releaseWaitingSemantic: async () => true,
    },
    invokePreparedOrganizerBatch: paid,
  });
  const result = await runDurableHierarchySleep({
    work: ports.work,
    semantic: ports.semantic,
    budget: {maxWorkItems: 1, hierarchy: {
      maxModelCalls: 8,
      maxVisitedRecords: 32,
      maxCreatedRecords: 8,
      maxTraversalWork: 32,
      maxStatementCharacters: 4_096,
    }},
  });
  return {calls, modelCalls, pauses, result};
}

describe("Reflection semantic data operation port", () => {
  for (const [mode, expected] of [
    ["plain", ["ordinary"]],
    ["fallback", ["without_protected_head", "protected"]],
    ["strict", ["protected"]],
    ["full", ["protected"]],
  ] as const) {
    test(`${mode} scans only admitted permission work without a semantic claim`, async () => {
      const calls: string[] = [];
      const ports = bindReflectionSemanticDataOperationPort({
        policy: policyBinding({policy: POLICIES[mode]}),
        work: workPort({next: async () => {throw new Error("unexpected semantic claim");}}),
        ordinary: semanticPort({calls, label: "ordinary"}),
        async reconcileOrdinaryAuthority(operation) {
          await operation.assertCurrent();
          calls.push(operation.representation);
        },
        protected: {
          ...semanticPort({calls, label: "protected"}),
          async maintain(operation) {
            await operation.assertCurrent?.();
            calls.push("protected");
          },
        },
      });
      await ports.maintain?.({limit: 1});
      expect(calls).toEqual([...expected]);
    });
  }

  test("Plain routes Organizer checkpoint reads and saves through policy revalidation", async () => {
    const selected = claim("plain-checkpoint", "organization");
    const calls: string[] = [];
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({ policy: POLICIES.plain, calls }),
      work: workPort({
        next: async () => ({
          status: "claimed",
          claim: selected,
          executionRepresentation: "ordinary",
          maximumStage: "organization",
        }),
      }),
      ordinary: semanticPort({
        calls,
        label: "ordinary",
        includeCheckpoints: true,
      }),
      protected: semanticPort({ calls, label: "protected" }),
    });
    await ports.work.claimNext();
    calls.length = 0;

    expect(await ports.semantic.organizerCheckpoints?.read(selected)).toBeNull();
    expect(await ports.semantic.organizerCheckpoints?.save([{
      claim: selected,
      checkpoint: { proposal: { operation: "no_change" } },
    }])).toEqual([selected]);

    expect(calls).toEqual([
      "revalidate:1",
      "ordinary:checkpoint-read",
      "revalidate:1",
      "revalidate:1",
      "ordinary:checkpoint-save",
      "revalidate:1",
    ]);
  });

  test.each([
    ["fallback", "ordinary"],
    ["strict", "protected"],
    ["full", "protected"],
  ] as const)(
    "%s %s selection never reaches ordinary Organizer checkpoints",
    async (policyName, executionRepresentation) => {
      const selected = claim(`${policyName}-checkpoint`, "organization");
      const calls: string[] = [];
      const protectedSemantic = semanticPort({ calls, label: "protected" });
      const ports = bindReflectionSemanticDataOperationPort({
        policy: policyBinding({ policy: POLICIES[policyName], calls }),
        work: workPort({
          next: async () => ({
            status: "claimed",
            claim: selected,
            executionRepresentation,
            maximumStage: "organization",
          }),
        }),
        ordinary: semanticPort({
          calls,
          label: "ordinary",
          includeCheckpoints: true,
        }),
        protected: {
          ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
          semantic: protectedSemantic,
        },
      });
      await ports.work.claimNext();
      calls.length = 0;

      expect(await ports.semantic.organizerCheckpoints?.read(selected)).toBeNull();
      expect(await ports.semantic.organizerCheckpoints?.save([{
        claim: selected,
        checkpoint: { proposal: { operation: "no_change" } },
      }])).toEqual([selected]);

      expect(calls).not.toContain("ordinary:checkpoint-read");
      expect(calls).not.toContain("ordinary:checkpoint-save");
    },
  );

  test("revoked Plain policy denies Organizer checkpoint access before ordinary I/O", async () => {
    const selected = claim("revoked-checkpoint", "organization");
    const calls: string[] = [];
    const policy = policyBinding({ policy: POLICIES.plain, calls });
    const ports = bindReflectionSemanticDataOperationPort({
      policy,
      work: workPort({
        next: async () => ({
          status: "claimed",
          claim: selected,
          executionRepresentation: "ordinary",
          maximumStage: "organization",
        }),
      }),
      ordinary: semanticPort({
        calls,
        label: "ordinary",
        includeCheckpoints: true,
      }),
      protected: semanticPort({ calls, label: "protected" }),
    });
    await ports.work.claimNext();
    policy.token += 1;
    calls.length = 0;

    expect(ports.semantic.organizerCheckpoints?.read(selected)).rejects.toMatchObject({
      failureClass: "stale",
    });
    expect(ports.semantic.organizerCheckpoints?.save([{
      claim: selected,
      checkpoint: { proposal: { operation: "no_change" } },
    }])).rejects.toMatchObject({ failureClass: "stale" });
    await Promise.resolve();

    expect(calls).not.toContain("ordinary:checkpoint-read");
    expect(calls).not.toContain("ordinary:checkpoint-save");
  });

  test("one stale policy sibling cannot discard another paid checkpoint", async () => {
    const stale = claim("checkpoint-stale-sibling", "organization");
    const current = claim("checkpoint-current-sibling", "organization");
    const queue = [stale, current];
    const validTokens = new Set([1, 2]);
    const calls: string[] = [];
    const saved: string[] = [];
    const policy = policyBinding({
      policy: POLICIES.plain,
      validTokens,
      calls,
    });
    const ordinary = semanticPort({
      calls,
      label: "ordinary",
      includeCheckpoints: true,
      checkpointSave: async items => {
        saved.push(...items.map(item => item.claim.recordRef));
        return items.map(item => item.claim);
      },
    });
    const ports = bindReflectionSemanticDataOperationPort({
      policy,
      work: workPort({
        next: async () => ({
          status: "claimed",
          claim: queue.shift()!,
          executionRepresentation: "ordinary",
          maximumStage: "organization",
        }),
      }),
      ordinary,
      protected: semanticPort({ calls, label: "protected" }),
    });
    await ports.work.claimNext();
    policy.token = 2;
    await ports.work.claimNext();
    validTokens.delete(1);

    expect(await ports.semantic.organizerCheckpoints!.save([
      { claim: stale, checkpoint: { proposal: { operation: "no_change" } } },
      { claim: current, checkpoint: { proposal: { operation: "no_change" } } },
    ])).toEqual([current]);
    expect(saved).toEqual([current.recordRef]);
  });

  test.each([
    ["plain", POLICIES.plain, "ordinary", false, 1, 1],
    ["protected", POLICIES.strict, "protected", false, 0, 0],
    ["ordinary fallback", POLICIES.fallback, "protected", true, 0, 0],
  ] as const)("%s scopes disabled-owner narrowing to a durable ordinary checkpoint", async (
    _name, policy, representation, fallback, expectedCalls, expectedCompletions,
  ) => {
    const outcome = await runCheckpointOwnerBoundary({
      policy, representation, fallback, disabled: true,
    });
    expect(outcome.modelCalls).toBe(expectedCalls);
    expect(outcome.result.completed).toBe(expectedCompletions);
    if (expectedCalls === 0) {
      expect(outcome.pauses).toHaveLength(1);
      expect(outcome.pauses[0]).toMatchObject({waitingReason: "source_owner_disabled"});
      expect(outcome.calls).not.toContain("ordinary:checkpoint-save");
    } else {
      expect(outcome.calls).toContain("ordinary:checkpoint-owner");
      expect(outcome.calls).toContain("ordinary:checkpoint-save");
    }
  });

  test("ordinary fallback with complete eligible inputs remains live and uncheckpointed", async () => {
    const outcome = await runCheckpointOwnerBoundary({
      policy: POLICIES.fallback,
      representation: "protected",
      fallback: true,
      disabled: false,
    });
    expect(outcome.modelCalls).toBe(1);
    expect(outcome.result.completed).toBe(1);
    expect(outcome.calls).not.toContain("ordinary:checkpoint-owner");
    expect(outcome.calls).not.toContain("ordinary:checkpoint-save");
  });

  test("an older narrowed receipt cannot cross into an ordinary fallback model call", async () => {
    const outcome = await runCheckpointOwnerBoundary({
      policy: POLICIES.fallback,
      representation: "ordinary",
      fallback: false,
      disabled: false,
      pinned: true,
    });
    expect(outcome.modelCalls).toBe(0);
    expect(outcome.result.completed).toBe(0);
    expect(outcome.calls).not.toContain("ordinary:view");
    expect(outcome.calls).not.toContain("ordinary:organizer");
    expect(outcome.calls).not.toContain("ordinary:checkpoint-owner");
  });

  test("wrapped ordinary runtime preserves compatible batches and splits mixed payers", async () => {
    expect(await runWrappedOrganizerScenario({
      policy: POLICIES.plain,
      representation: "ordinary",
      family: () => "payer:a",
    })).toEqual({
      outboundCalls: 1,
      ordinaryCheckpointWrites: 2,
      completed: 2,
    });
    expect(await runWrappedOrganizerScenario({
      policy: POLICIES.plain,
      representation: "ordinary",
      family: current => current.recordRef.endsWith("a") ? "payer:a" : "payer:b",
    })).toEqual({
      outboundCalls: 2,
      ordinaryCheckpointWrites: 2,
      completed: 2,
    });
  });

  test("strict protected runtime isolates fresh questions and never writes ordinary checkpoints", async () => {
    expect(await runWrappedOrganizerScenario({
      policy: POLICIES.strict,
      representation: "protected",
      family: current => `isolated:${current.recordRef}:${current.generation}`,
    })).toEqual({
      outboundCalls: 2,
      ordinaryCheckpointWrites: 0,
      completed: 2,
    });
  });

  test("protected family fallback isolates fresh claims but preserves retained grouping", async () => {
    const freshA = claim("protected-fresh-a", "organization");
    const freshB = claim("protected-fresh-b", "organization");
    const retainedA = Object.freeze({
      ...claim("protected-retained-a", "organization"),
      modelBatchFamilyKey: "accepted-family",
    });
    const retainedB = Object.freeze({
      ...claim("protected-retained-b", "organization"),
      modelBatchFamilyKey: "accepted-family",
    });
    const queue = [freshA, freshB, retainedA, retainedB];
    const calls: string[] = [];
    const ordinary = semanticPort({
      calls,
      label: "ordinary",
      resolveBatchFamily: () => {
        calls.push("ordinary:batch-family");
        return "ordinary-must-not-be-used";
      },
    });
    const protectedSemantic = semanticPort({ calls, label: "protected" });
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({ policy: POLICIES.strict, calls }),
      work: workPort({
        next: async () => ({
          status: "claimed",
          claim: queue.shift()!,
          executionRepresentation: "protected",
          maximumStage: "organization",
        }),
      }),
      ordinary,
      protected: {
        ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
        semantic: protectedSemantic,
      },
    });
    for (let index = 0; index < 4; index += 1) await ports.work.claimNext();
    const keys = await Promise.all(
      [freshA, freshB, retainedA, retainedB].map(current =>
        ports.semantic.resolveOrganizerBatchFamily!({
          claim: current,
          modelExposureDependencies: undefined,
        })),
    );
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe(keys[3]);
    expect(calls).not.toContain("ordinary:batch-family");
  });

  test.each([
    ["plain", "ordinary", { ordinary: "any", protected: "none" }],
    ["fallback", "ordinary", {
      ordinary: "without_protected_head",
      protected: "authority_projection",
    }],
    ["fallback", "protected", {
      ordinary: "without_protected_head",
      protected: "authority_projection",
    }],
    ["strict", "protected", {
      ordinary: "none",
      protected: "authority_projection",
    }],
    ["full", "protected", {
      ordinary: "none",
      protected: "authority_projection",
    }],
  ] as const)(
    "%s policy admits one %s authority representation",
    async (policyName, executionRepresentation, admission) => {
      const selected = claim(`${policyName}-${executionRepresentation}`);
      const calls: string[] = [];
      let observed: DurableSleepClaimOptions | undefined;
      const ports = bindReflectionSemanticDataOperationPort({
        policy: policyBinding({ policy: POLICIES[policyName], calls }),
        work: workPort({
          calls,
          next: async (_signal, options) => {
            observed = options;
            return {
              status: "claimed",
              claim: selected,
              executionRepresentation,
              maximumStage: executionRepresentation === "protected"
                ? "authority_projection"
                : "organization",
            };
          },
        }),
        ordinary: semanticPort({ calls, label: "ordinary" }),
        protected: semanticPort({ calls, label: "protected" }),
      });

      const result = await ports.work.claimNext(undefined, {
        maximumStage: "organization",
      });
      expect(result.status).toBe("claimed");
      expect(observed).toEqual({
        maximumStage: "organization",
        representationAdmission: admission,
      });
      expect(await ports.semantic.ensureAuthority(selected)).toEqual({
        status: "ready",
      });
      expect(calls).toContain(`${executionRepresentation}:authority`);
      expect(calls).not.toContain(`${executionRepresentation === "ordinary"
        ? "protected"
        : "ordinary"}:authority`);
    },
  );

  test("rejects absent, substituted, and above-ceiling claim selections", async () => {
    const invalid: readonly Omit<Extract<DurableSleepClaimResult, {
      status: "claimed";
    }>, "status">[] = [
      { claim: claim("missing-representation"), maximumStage: "organization" },
      {
        claim: claim("missing-ceiling"),
        executionRepresentation: "ordinary",
      },
      {
        claim: claim("protected-widened"),
        executionRepresentation: "protected",
        maximumStage: "organization",
      },
      {
        claim: claim("ordinary-substituted"),
        executionRepresentation: "ordinary",
        maximumStage: "search_projection",
      },
      {
        claim: claim("above-ceiling", "organization"),
        executionRepresentation: "protected",
        maximumStage: "authority_projection",
      },
    ];
    for (const selected of invalid) {
      const calls: string[] = [];
      const ports = bindReflectionSemanticDataOperationPort({
        policy: policyBinding({ policy: POLICIES.fallback }),
        work: workPort({
          calls,
          next: async () => ({ status: "claimed", ...selected }),
        }),
        ordinary: semanticPort({ calls, label: "ordinary" }),
        protected: semanticPort({ calls, label: "protected" }),
      });
      expect(ports.work.claimNext()).rejects.toThrow(
        "Invalid Reflection claimed cohort",
      );
      await Promise.resolve();
      expect(calls).toContain("pause");
      expect(calls).not.toContain("ordinary:authority");
      expect(calls).not.toContain("protected:authority");
    }
  });

  test("policy changes release a newly claimed lease and deny later callbacks", async () => {
    {
      const selected = claim("changed-during-claim");
      const calls: string[] = [];
      const policy = policyBinding({ policy: POLICIES.plain, calls });
      const ports = bindReflectionSemanticDataOperationPort({
        policy,
        work: workPort({
          calls,
          next: async () => {
            policy.token = 2;
            return {
              status: "claimed",
              claim: selected,
              executionRepresentation: "ordinary",
              maximumStage: "organization",
            };
          },
        }),
        ordinary: semanticPort({ calls, label: "ordinary" }),
        protected: semanticPort({ calls, label: "protected" }),
      });
      expect(ports.work.claimNext()).rejects.toMatchObject({
        failureClass: "stale",
      });
      await Promise.resolve();
      expect(calls).toContain("pause");
    }
    {
      const selected = claim("changed-before-semantic");
      const calls: string[] = [];
      const policy = policyBinding({ policy: POLICIES.plain, calls });
      const ports = bindReflectionSemanticDataOperationPort({
        policy,
        work: workPort({
          next: async () => ({
            status: "claimed",
            claim: selected,
            executionRepresentation: "ordinary",
            maximumStage: "organization",
          }),
        }),
        ordinary: semanticPort({ calls, label: "ordinary" }),
        protected: semanticPort({ calls, label: "protected" }),
      });
      await ports.work.claimNext();
      policy.token = 2;
      expect(ports.semantic.ensureAuthority(selected)).rejects.toMatchObject({
        failureClass: "stale",
      });
      await Promise.resolve();
      expect(calls).not.toContain("ordinary:authority");
    }
  });

  test("unknown claims and mixed-policy Organizer batches never reach a provider", async () => {
    const first = claim("first", "organization");
    const second = claim("second", "organization");
    const unknown = claim("unknown", "organization");
    const calls: string[] = [];
    const validTokens = new Set([1, 2]);
    const policy = policyBinding({
      policy: POLICIES.plain,
      validTokens,
      calls,
    });
    const queue = [first, second];
    const ports = bindReflectionSemanticDataOperationPort({
      policy,
      work: workPort({
        next: async () => ({
          status: "claimed",
          claim: queue.shift()!,
          executionRepresentation: "ordinary",
          maximumStage: "organization",
        }),
      }),
      ordinary: semanticPort({
        calls,
        label: "ordinary",
        includeBatch: true,
      }),
      protected: semanticPort({ calls, label: "protected" }),
    });
    await ports.work.claimNext();
    policy.token = 2;
    await ports.work.claimNext();

    expect(ports.semantic.ensureAuthority(unknown)).rejects.toMatchObject({
      failureClass: "authority",
    });
    expect(ports.semantic.invokeOrganizerBatch?.([first, second], "prompt"))
      .rejects.toThrow("mixes policy or representation");
    await Promise.resolve();
    expect(calls).not.toContain("ordinary:organizer-batch");
  });

  test("same-policy Organizer batches validate every claim before and after provider use", async () => {
    const first = claim("batch-first", "organization");
    const second = claim("batch-second", "organization");
    const calls: string[] = [];
    const queue = [first, second];
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({ policy: POLICIES.plain, calls }),
      work: workPort({
        next: async () => ({
          status: "claimed",
          claim: queue.shift()!,
          executionRepresentation: "ordinary",
          maximumStage: "organization",
        }),
      }),
      ordinary: semanticPort({
        calls,
        label: "ordinary",
        includeBatch: true,
      }),
      protected: semanticPort({ calls, label: "protected" }),
    });
    await ports.work.claimNext();
    await ports.work.claimNext();
    calls.length = 0;
    expect(await ports.semantic.invokeOrganizerBatch?.(
      [first, second],
      "prompt",
    )).toBe("proposal-batch");
    expect(calls).toEqual([
      "revalidate:1",
      "revalidate:1",
      "ordinary:organizer-batch",
      "revalidate:1",
      "revalidate:1",
    ]);
  });

  test("protected claims expose authority only and deny body, provider, and attempt callbacks", async () => {
    const selected = claim("protected");
    const calls: string[] = [];
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({ policy: POLICIES.full }),
      work: workPort({
        next: async () => ({
          status: "claimed",
          claim: selected,
          executionRepresentation: "protected",
          maximumStage: "authority_projection",
        }),
      }),
      ordinary: semanticPort({
        calls,
        label: "ordinary",
        includeAttempt: true,
        includeBatch: true,
      }),
      protected: semanticPort({ calls, label: "protected" }),
    });
    await ports.work.claimNext();
    expect(await ports.semantic.ensureAuthority(selected)).toEqual({
      status: "ready",
    });
    await expectUnsupported(ports.semantic.ensureSearchProjection(selected));
    await expectUnsupported(ports.semantic.loadOrganizerView(selected));
    await expectUnsupported(ports.semantic.resolveParentConflict({
      claim: selected,
    }));
    await expectUnsupported(ports.semantic.resolveDependencyLoss({
      claim: selected,
      idempotencyKey: "dependency",
      budget: HIERARCHY_BUDGET,
    }));
    await expectUnsupported(ports.semantic.invokeOrganizer(selected, "prompt"));
    await expectUnsupported(ports.semantic.applyProposal({
      claim: selected,
      proposal: { operation: "no_change" },
      idempotencyKey: "apply",
      budget: HIERARCHY_BUDGET,
    }));
    await expectUnsupported(ports.semantic.openOrganizationAttempt!(selected));
    await expectUnsupported(
      ports.semantic.invokeOrganizerBatch!([selected], "prompt"),
    );
    expect(calls).toEqual(["protected:authority"]);
  });

  test.each(["strict", "full"] as const)(
    "%s policy routes a full protected semantic claim only to the protected provider",
    async policyName => {
      const selected = claim(`full-protected-${policyName}`, "organization");
      const calls: string[] = [];
      const protectedSemantic = semanticPort({
        calls,
        label: "protected",
        includeAttempt: true,
        includeBatch: true,
      });
      const ports = bindReflectionSemanticDataOperationPort({
        policy: policyBinding({ policy: POLICIES[policyName], calls }),
        work: workPort({
          next: async (_signal, options) => {
            expect(options?.representationAdmission).toEqual({
              ordinary: "none",
              protected: "organization",
            });
            return {
              status: "claimed",
              claim: selected,
              executionRepresentation: "protected",
              maximumStage: "organization",
            };
          },
        }),
        ordinary: semanticPort({
          calls,
          label: "ordinary",
          includeAttempt: true,
          includeBatch: true,
        }),
        protected: {
          ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
          semantic: protectedSemantic,
        },
      });

      await ports.work.claimNext();
      expect(await ports.semantic.ensureAuthority(selected)).toEqual({ status: "ready" });
      expect(await ports.semantic.ensureSearchProjection(selected)).toEqual({ status: "ready" });
      expect(await ports.semantic.loadOrganizerView(selected)).toEqual({
        status: "no_change",
        reason: "already_covered",
      });
      expect(await ports.semantic.resolveParentConflict({ claim: selected })).toEqual({
        status: "not_applicable",
      });
      expect(await ports.semantic.resolveDependencyLoss({
        claim: selected,
        idempotencyKey: "dependency",
        budget: HIERARCHY_BUDGET,
      })).toEqual({ status: "not_applicable" });
      expect(await ports.semantic.invokeOrganizer(selected, "prompt")).toBe("proposal");
      expect(await ports.semantic.applyProposal({
        claim: selected,
        proposal: { operation: "no_change" },
        idempotencyKey: "apply",
        budget: HIERARCHY_BUDGET,
      })).toEqual({ status: "unavailable", failureCode: "publication_unavailable" });
      expect(await ports.semantic.invokeOrganizerBatch?.([selected], "prompt"))
        .toBe("proposal-batch");
      const attempt = await ports.semantic.openOrganizationAttempt!(selected);
      await attempt.assertCurrent();
      expect(await attempt.publish(async () => "published")).toBe("published");
      await attempt.close("unavailable");

      expect(calls.filter(value => value.startsWith("ordinary:"))).toEqual([]);
      for (const method of [
        "authority", "search", "view", "parent-conflict", "dependency",
        "organizer", "apply", "organizer-batch", "open-attempt",
        "attempt-current", "attempt-publish", "attempt-close",
      ]) {
        expect(calls).toContain(`protected:${method}`);
      }
    },
  );

  test("rejects mixed ordinary and protected Organizer batches before either provider runs", async () => {
    const protectedClaim = claim("mixed-protected", "organization");
    const ordinaryClaim = claim("mixed-ordinary", "organization");
    const calls: string[] = [];
    const protectedSemantic = semanticPort({ calls, label: "protected", includeBatch: true });
    const queue = [
      {
        claim: protectedClaim,
        executionRepresentation: "protected" as const,
        maximumStage: "organization" as const,
      },
      {
        claim: ordinaryClaim,
        executionRepresentation: "ordinary" as const,
        maximumStage: "organization" as const,
      },
    ];
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({ policy: POLICIES.fallback, calls }),
      work: workPort({
        next: async () => ({ status: "claimed", ...queue.shift()! }),
      }),
      ordinary: semanticPort({ calls, label: "ordinary", includeBatch: true }),
      protected: {
        ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
        semantic: protectedSemantic,
      },
    });
    await ports.work.claimNext();
    await ports.work.claimNext();
    calls.length = 0;

    expect(ports.semantic.invokeOrganizerBatch?.(
      [protectedClaim, ordinaryClaim],
      "prompt",
    )).rejects.toThrow("mixes policy or representation");
    await Promise.resolve();
    expect(calls.filter(value => value.endsWith(":organizer-batch"))).toEqual([]);
  });

  test("shared prepared dispatch rejects mixed representations before a paid call", async () => {
    const calls: string[] = [];
    const a = claim("private-a", "organization"), b = claim("private-b", "organization");
    const queue = [{claim: a, executionRepresentation: "protected" as const},
      {claim: b, executionRepresentation: "ordinary" as const}];
    const ordinary = semanticPort({calls, label: "ordinary", includeAttempt: true});
    const protectedSemantic = semanticPort({calls, label: "protected", includeAttempt: true, includeBatch: true});
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({policy: POLICIES.fallback, calls}),
      work: workPort({next: async () => ({status: "claimed", maximumStage: "organization", ...queue.shift()!})}),
      ordinary, protected: {ensureAuthority: protectedSemantic.ensureAuthority, semantic: protectedSemantic},
      invokePreparedOrganizerBatch: async () => {calls.push("paid"); return "answers";},
    });
    await ports.work.claimNext(); await ports.work.claimNext();
    const error: unknown = await ports.semantic.invokeOrganizerBatch!([a, b], "prompt").catch((cause: unknown) => cause);
    expect(error instanceof Error && error.message.includes("mixes policy or representation")).toBe(true);
    expect(calls).not.toContain("paid");
  });

  for (const representation of ["ordinary", "protected"] as const) for (const revoked of ["policy", "second attempt"] as const) {
    test(`prepared ${representation} batch checks the original ${revoked} again at dispatch`, async () => {
      const calls: string[] = [];
      const policy = policyBinding({ policy: representation === "ordinary" ? POLICIES.plain : POLICIES.full });
      const batch = [claim("first", "organization"), claim("second", "organization")];
      const queue = [...batch];
      const ordinary = semanticPort({ calls, label: "ordinary", includeBatch: true });
      let routed = false;
      ordinary.openOrganizationAttempt = async current => ({
        async assertCurrent() {
          if (routed && revoked === "second attempt" && current === batch[1]) throw new Error("permission changed");
        },
        publish: publish => publish(),
        close: async () => {},
      });
      ordinary.loadOrganizerView = async current => organizerView(current);
      const dispatch: NonNullable<DurableSleepSemanticPort["invokeOrganizerBatch"]> = async (_batch, _prompt, _signal, _dependencies, assertCurrent) => {
        routed = true;
        if (revoked === "policy") policy.token++;
        await assertCurrent!();
        calls.push("sent");
        return "answers";
      };
      ordinary.invokeOrganizerBatch = dispatch;
      const ports = bindReflectionSemanticDataOperationPort({
        policy,
        work: workPort({ next: async () => ({ status: "claimed", claim: queue.shift()!,
          executionRepresentation: representation, maximumStage: "organization" }) }),
        ordinary, protected: { ensureAuthority: ordinary.ensureAuthority, semantic: ordinary },
        invokePreparedOrganizerBatch: dispatch,
      });
      for (const current of batch) {
        await ports.work.claimNext();
        await ports.semantic.openOrganizationAttempt!(current);
        await ports.semantic.loadOrganizerView(current);
      }
      const error = await ports.semantic.invokeOrganizerBatch!(batch, "prompt").catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(revoked === "policy" ? "policy changed" : "permission changed");
      expect(calls).not.toContain("sent");
    });
  }

  test("production-shaped protected prepared batches enter the live semantic wrapper", async () => {
    const calls: string[] = [];
    const a = claim("private-a", "organization"), b = claim("private-b", "organization");
    const queue = [a, b];
    const protectedSemantic = semanticPort({calls, label: "protected", includeAttempt: true});
    const view: DurableSleepSemanticPort["loadOrganizerView"] = current => Promise.resolve({status: "ready", view: {
      changed: {handle: "R1", dependency: {kind: "record", recordRef: current.recordRef}, snapshot: {
        recordRef: current.recordRef, observedContentFingerprint: current.recordRef, posture: "authored", anchors: [current.recordRef],
        statement: "Prepared evidence", sourceRefs: [], childRecordRefs: [], structuralHeight: 0, lifecycle: "current",
      }}, candidates: [], existingParents: [], maxSelectedChildren: 2,
    }});
    protectedSemantic.loadOrganizerView = view;
    let forwardedExposure: unknown;
    const paid: NonNullable<DurableSleepSemanticPort["invokeOrganizerBatch"]> = async (claims, _prompt, _signal, exposure) => {
      forwardedExposure = exposure;
      calls.push(`paid:${claims.map(item => item.recordRef).join(",")}`);
      return "answers";
    };
    protectedSemantic.invokeOrganizerBatch = async (claims, prompt, signal, exposure) => {
      calls.push("protected:live-model-wrapper");
      return paid(claims, prompt, signal, exposure);
    };
    const policy = policyBinding({policy: POLICIES.full, calls});
    protectedSemantic.invokeOrganizer = async (current, prompt, signal, exposure, assertCurrent) => {
      calls.push("protected:single");
      policy.token++;
      await assertCurrent!();
      return paid([current], prompt, signal, exposure);
    };
    const ports = bindReflectionSemanticDataOperationPort({
      policy,
      work: workPort({next: async () => ({status: "claimed", claim: queue.shift()!,
        executionRepresentation: "protected", maximumStage: "organization"})}),
      ordinary: semanticPort({calls, label: "ordinary"}),
      protected: {ensureAuthority: protectedSemantic.ensureAuthority, semantic: protectedSemantic},
      invokePreparedOrganizerBatch: paid,
    });
    await ports.work.claimNext(); await ports.work.claimNext();
    const first = await ports.semantic.openOrganizationAttempt!(a);
    const second = await ports.semantic.openOrganizationAttempt!(b);
    await ports.semantic.loadOrganizerView(a); await ports.semantic.loadOrganizerView(b);
    const exposure = [{kind: "record" as const, recordRef: "private-a", observedProcessingGeneration: 1,
      terminalAuthorityLeafHandles: ["namespace-a"]}];
    const currentBefore = calls.filter(value => value === "protected:attempt-current").length;
    expect(await ports.semantic.invokeOrganizerBatch!([a, b], "prompt", undefined, exposure)).toBe("answers");
    expect(calls.filter(value => value === "protected:attempt-current")).toHaveLength(currentBefore + 4);
    expect(calls.filter(value => value === "protected:live-model-wrapper")).toHaveLength(1);
    expect(calls.filter(value => value.startsWith("paid:"))).toEqual(["paid:private-a,private-b"]);
    expect(forwardedExposure).toEqual(exposure);
    const denied = await ports.semantic.invokeOrganizer(a, "prompt", undefined, exposure).catch((error: unknown) => error);
    expect(denied).toBeInstanceOf(Error);
    expect((denied as Error).message).toBe("policy changed");
    expect(calls).toContain("protected:single");
    expect(calls.filter(value => value.startsWith("paid:"))).toEqual(["paid:private-a,private-b"]);
    await first.close("cancelled"); await second.close("cancelled");
  });

  test("protected provider calls revalidate before and after use", async () => {
    const selected = claim("protected-stale-after", "organization");
    const calls: string[] = [];
    const policy = policyBinding({ policy: POLICIES.full, calls });
    const protectedSemantic = semanticPort({ calls, label: "protected" });
    protectedSemantic.loadOrganizerView = async () => {
      calls.push("protected:view");
      policy.token += 1;
      return { status: "no_change", reason: "already_covered" };
    };
    const ports = bindReflectionSemanticDataOperationPort({
      policy,
      work: workPort({ next: async () => ({
        status: "claimed",
        claim: selected,
        executionRepresentation: "protected",
        maximumStage: "organization",
      }) }),
      ordinary: semanticPort({ calls, label: "ordinary" }),
      protected: {
        ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
        semantic: protectedSemantic,
      },
    });
    await ports.work.claimNext();
    calls.length = 0;

    expect(ports.semantic.loadOrganizerView(selected)).rejects.toMatchObject({
      failureClass: "stale",
    });
    await Promise.resolve();
    expect(calls).toEqual(["revalidate:1", "protected:view", "revalidate:1"]);
  });

  test("a protected attempt opened across a stale policy boundary is closed", async () => {
    const selected = claim("protected-opening", "organization");
    const calls: string[] = [];
    const policy = policyBinding({ policy: POLICIES.full, calls });
    const protectedSemantic = semanticPort({
      calls,
      label: "protected",
      includeAttempt: true,
    });
    const open = protectedSemantic.openOrganizationAttempt!;
    protectedSemantic.openOrganizationAttempt = async (...args) => {
      const attempt = await open(...args);
      policy.token += 1;
      return attempt;
    };
    const ports = bindReflectionSemanticDataOperationPort({
      policy,
      work: workPort({ next: async () => ({
        status: "claimed",
        claim: selected,
        executionRepresentation: "protected",
        maximumStage: "organization",
      }) }),
      ordinary: semanticPort({ calls, label: "ordinary", includeAttempt: true }),
      protected: {
        ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
        semantic: protectedSemantic,
      },
    });
    await ports.work.claimNext();
    calls.length = 0;

    expect(ports.semantic.openOrganizationAttempt!(selected)).rejects.toMatchObject({
      failureClass: "stale",
    });
    await Promise.resolve();
    expect(calls).toContain("protected:open-attempt");
    expect(calls.filter(value => value === "protected:attempt-close")).toHaveLength(1);
    expect(calls.filter(value => value.startsWith("ordinary:"))).toEqual([]);
  });

  test("ordinary attempts revalidate access but always release after policy changes", async () => {
    const selected = claim("attempt", "organization");
    const calls: string[] = [];
    const policy = policyBinding({ policy: POLICIES.plain, calls });
    const ports = bindReflectionSemanticDataOperationPort({
      policy,
      work: workPort({
        next: async () => ({
          status: "claimed",
          claim: selected,
          executionRepresentation: "ordinary",
          maximumStage: "organization",
        }),
      }),
      ordinary: semanticPort({
        calls,
        label: "ordinary",
        includeAttempt: true,
      }),
      protected: semanticPort({ calls, label: "protected" }),
    });
    await ports.work.claimNext();
    const attempt = await ports.semantic.openOrganizationAttempt!(selected);
    calls.length = 0;
    await attempt.assertCurrent();
    expect(await attempt.publish(async () => {
      calls.push("publication-callback");
      return "published";
    })).toBe("published");
    expect(calls).toContain("ordinary:attempt-current");
    expect(calls).toContain("ordinary:attempt-publish");
    expect(calls).toContain("publication-callback");
    policy.token = 2;
    const count = calls.length;
    expect(attempt.publish(async () => {
      calls.push("denied-publication-callback");
    })).rejects.toMatchObject({ failureClass: "stale" });
    await Promise.resolve();
    expect(calls.slice(count)).not.toContain("denied-publication-callback");
    expect(calls.slice(count)).not.toContain("ordinary:attempt-publish");
    await attempt.close("unavailable");
    expect(calls.filter(value => value === "ordinary:attempt-close")).toHaveLength(1);
  });

  test.each(["policy", "abort"] as const)("releases an attempt when %s changes while opening", async reason => {
    const selected = claim("opening", "organization");
    const calls: string[] = [];
    const policy = policyBinding({policy: POLICIES.plain, calls});
    const controller = new AbortController();
    const ordinary = semanticPort({calls, label: "ordinary", includeAttempt: true});
    const open = ordinary.openOrganizationAttempt!;
    ordinary.openOrganizationAttempt = async (...args) => {
      const attempt = await open(...args);
      if (reason === "policy") policy.token += 1;
      else controller.abort();
      return attempt;
    };
    const ports = bindReflectionSemanticDataOperationPort({
      policy,
      work: workPort({next: async () => ({status: "claimed", claim: selected,
        executionRepresentation: "ordinary", maximumStage: "organization"})}),
      ordinary,
      protected: semanticPort({calls, label: "protected"}),
    });
    await ports.work.claimNext();
    const rejected = await ports.semantic.openOrganizationAttempt!(selected, controller.signal)
      .then(() => false, () => true);
    expect(rejected).toBe(true);
    expect(calls.filter(value => value === "ordinary:attempt-close")).toHaveLength(1);
    expect(calls).not.toContain("ordinary:attempt-publish");
  });

  test.each([
    ["plain", true],
    ["fallback", true],
    ["strict", false],
    ["full", false],
  ] as const)(
    "%s model readiness consults the ordinary provider: %s",
    async (policyName, consultsOrdinary) => {
      const calls: string[] = [];
      const ports = bindReflectionSemanticDataOperationPort({
        policy: policyBinding({ policy: POLICIES[policyName], calls }),
        work: workPort({ next: async () => ({ status: "empty" }) }),
        ordinary: semanticPort({ calls, label: "ordinary" }),
        protected: semanticPort({ calls, label: "protected" }),
      });
      expect(await ports.semantic.modelLaneReadiness?.()).toEqual({
        status: "ready",
      });
      expect(calls.includes("ordinary:model-readiness")).toBe(consultsOrdinary);
    },
  );

  test("cancellation before policy resolution invokes no work or semantic callback", async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    controller.abort();
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({ policy: POLICIES.plain, calls }),
      work: workPort({
        calls,
        next: async () => ({ status: "empty" }),
      }),
      ordinary: semanticPort({ calls, label: "ordinary" }),
      protected: semanticPort({ calls, label: "protected" }),
    });
    expect(ports.work.claimNext(controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    await Promise.resolve();
    expect(calls).toEqual([]);

    const lateCalls: string[] = [];
    const lateController = new AbortController();
    const selected = claim("cancelled-after-claim");
    const late = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({ policy: POLICIES.plain, calls: lateCalls }),
      work: workPort({
        calls: lateCalls,
        next: async () => {
          lateController.abort();
          return {
            status: "claimed",
            claim: selected,
            executionRepresentation: "ordinary",
            maximumStage: "organization",
          };
        },
      }),
      ordinary: semanticPort({ calls: lateCalls, label: "ordinary" }),
      protected: semanticPort({ calls: lateCalls, label: "protected" }),
    });
    expect(late.work.claimNext(lateController.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    await Promise.resolve();
    expect(lateCalls).toContain("pause");
    expect(lateCalls).not.toContain("ordinary:authority");
  });

  test("Fallback releases a waiting protected question and restarts its whole ordinary attempt", async () => {
    const selected = claim("fallback-waiting", "organization");
    const calls: string[] = [];
    let completed: Parameters<DurableSleepWorkPort["complete"]>[0] | undefined;
    const durable = workPort({
      calls,
      next: async () => ({
        status: "claimed",
        claim: selected,
        executionRepresentation: "protected",
        maximumStage: "organization",
      }),
    });
    durable.complete = async operation => {
      completed = operation;
      calls.push("complete");
      return {status: "accepted"};
    };
    const ordinary = semanticPort({calls, label: "ordinary", includeAttempt: true});
    const protectedSemantic = semanticPort({calls, label: "protected", includeAttempt: true});
    protectedSemantic.loadOrganizerView = async () => {
      calls.push("protected:view");
      return {status: "waiting", retryAt: 1_000};
    };
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({policy: POLICIES.fallback, calls}),
      work: durable,
      ordinary,
      protected: {
        ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
        semantic: protectedSemantic,
        releaseWaitingSemantic: async (_claim, stage, failure) => {
          calls.push(`release:${stage}:${failure ?? "waiting"}`);
          return true;
        },
      },
    });

    await ports.work.claimNext();
    const attempt = await ports.semantic.openOrganizationAttempt!(selected);
    expect(await ports.semantic.loadOrganizerView(selected)).toEqual({
      status: "no_change",
      reason: "already_covered",
    });
    expect(await ports.semantic.ensureAuthority(selected)).toEqual({status: "ready"});
    expect(await ports.semantic.ensureSearchProjection(selected)).toEqual({status: "ready"});
    expect(await ports.semantic.invokeOrganizer(selected, "prompt")).toBe("proposal");
    expect(await ports.semantic.applyProposal({
      claim: selected,
      proposal: {operation: "no_change"},
      idempotencyKey: "apply",
      budget: HIERARCHY_BUDGET,
    })).toEqual({status: "unavailable", failureCode: "publication_unavailable"});
    expect(await attempt.publish(async () => "published")).toBe("published");
    await attempt.close("unavailable");
    await ports.work.complete({claim: selected});

    expect(calls.filter(value => value === "protected:attempt-close")).toHaveLength(1);
    expect(calls.filter(value => value === "ordinary:open-attempt")).toHaveLength(1);
    expect(calls).toContain("release:organization:waiting");
    for (const operation of [
      "ordinary:view",
      "ordinary:authority",
      "ordinary:search",
      "ordinary:organizer",
      "ordinary:apply",
      "ordinary:attempt-publish",
      "ordinary:attempt-close",
    ]) expect(calls).toContain(operation);
    expect(completed).toEqual({
      claim: selected,
      ordinaryFallbackReason: "key_waiting",
    });
  });

  test.each([
    "recoverable_availability",
    "key_waiting",
  ] as const)("Fallback admits a proven pre-execution %s failure", async failureClass => {
    const selected = claim(`fallback-${failureClass}`, "organization");
    const calls: string[] = [];
    let completed: Parameters<DurableSleepWorkPort["complete"]>[0] | undefined;
    const durable = workPort({next: async () => ({
      status: "claimed",
      claim: selected,
      executionRepresentation: "protected",
      maximumStage: "organization",
    })});
    durable.complete = operation => {
      completed = operation;
      return Promise.resolve({status: "accepted"});
    };
    const protectedSemantic = semanticPort({calls, label: "protected"});
    protectedSemantic.loadOrganizerView = async () => {
      calls.push("protected:view");
      throw new ClassifiedDataOperationError(failureClass, "pre-execution failure");
    };
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({policy: POLICIES.fallback}),
      work: durable,
      ordinary: semanticPort({calls, label: "ordinary"}),
      protected: {
        ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
        semantic: protectedSemantic,
        releaseWaitingSemantic: async (_claim, stage, failure) => {
          calls.push(`release:${stage}:${failure}`);
          return true;
        },
      },
    });

    await ports.work.claimNext();
    expect(await ports.semantic.loadOrganizerView(selected)).toEqual({
      status: "no_change",
      reason: "already_covered",
    });
    await ports.work.complete({claim: selected});
    expect(calls).toContain(`release:organization:${failureClass}`);
    expect(calls).toContain("ordinary:view");
    expect(completed).toEqual({claim: selected, ordinaryFallbackReason: failureClass});
  });

  test.each(["strict", "full"] as const)(
    "%s never falls back from protected waiting",
    async policyName => {
      const selected = claim(`${policyName}-waiting`, "organization");
      const calls: string[] = [];
      const protectedSemantic = semanticPort({calls, label: "protected"});
      protectedSemantic.loadOrganizerView = async () => {
        calls.push("protected:view");
        return {status: "waiting", retryAt: 1_000};
      };
      const ports = bindReflectionSemanticDataOperationPort({
        policy: policyBinding({policy: POLICIES[policyName]}),
        work: workPort({next: async () => ({
          status: "claimed",
          claim: selected,
          executionRepresentation: "protected",
          maximumStage: "organization",
        })}),
        ordinary: semanticPort({calls, label: "ordinary"}),
        protected: {
          ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
          semantic: protectedSemantic,
          releaseWaitingSemantic: async () => {
            calls.push("release");
            return true;
          },
        },
      });

      await ports.work.claimNext();
      expect(await ports.semantic.loadOrganizerView(selected)).toEqual({
        status: "waiting",
        retryAt: 1_000,
      });
      expect(calls).not.toContain("release");
      expect(calls).not.toContain("ordinary:view");
    },
  );

  test.each([
    "unknown",
    "integrity",
    "authority",
    "stale",
    "unsupported",
    "cancelled",
  ] as const)("Fallback rejects the non-availability failure class %s", async failureClass => {
    const selected = claim(`fallback-denied-${failureClass}`, "organization");
    const calls: string[] = [];
    const protectedSemantic = semanticPort({calls, label: "protected"});
    protectedSemantic.loadOrganizerView = async () => {
      calls.push("protected:view");
      throw new ClassifiedDataOperationError(failureClass, "fail closed");
    };
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({policy: POLICIES.fallback}),
      work: workPort({next: async () => ({
        status: "claimed",
        claim: selected,
        executionRepresentation: "protected",
        maximumStage: "organization",
      })}),
      ordinary: semanticPort({calls, label: "ordinary"}),
      protected: {
        ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
        semantic: protectedSemantic,
        releaseWaitingSemantic: async () => {
          calls.push("release");
          return true;
        },
      },
    });

    await ports.work.claimNext();
    expect(ports.semantic.loadOrganizerView(selected)).rejects.toMatchObject({failureClass});
    await Promise.resolve();
    expect(calls).not.toContain("release");
    expect(calls).not.toContain("ordinary:view");
  });

  test("Fallback requires a successful release proof and never switches after preparation", async () => {
    const rejected = claim("release-rejected", "organization");
    const prepared = claim("already-prepared", "organization");
    const calls: string[] = [];
    const queue = [rejected, prepared];
    const protectedSemantic = semanticPort({calls, label: "protected"});
    protectedSemantic.loadOrganizerView = async current => {
      calls.push(`protected:view:${current.recordRef}`);
      if (current === rejected) {
        throw new ClassifiedDataOperationError("key_waiting", "key unavailable");
      }
      return {status: "ready", view: {
        changed: {
          handle: "R1",
          dependency: {kind: "record", recordRef: current.recordRef},
          snapshot: {
            recordRef: current.recordRef,
            observedContentFingerprint: current.recordRef,
            posture: "authored",
            anchors: [current.recordRef],
            statement: "Prepared evidence",
            sourceRefs: [],
            childRecordRefs: [],
            structuralHeight: 0,
            lifecycle: "current",
          },
        },
        candidates: [],
        existingParents: [],
        maxSelectedChildren: 2,
      }};
    };
    protectedSemantic.invokeOrganizer = async () => {
      calls.push("protected:organizer");
      throw new ClassifiedDataOperationError(
        "recoverable_availability",
        "provider unavailable after preparation",
      );
    };
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({policy: POLICIES.fallback}),
      work: workPort({next: async () => ({
        status: "claimed",
        claim: queue.shift()!,
        executionRepresentation: "protected",
        maximumStage: "organization",
      })}),
      ordinary: semanticPort({calls, label: "ordinary"}),
      protected: {
        ensureAuthority: protectedSemantic.ensureAuthority.bind(protectedSemantic),
        semantic: protectedSemantic,
        releaseWaitingSemantic: async () => {
          calls.push("release");
          return false;
        },
      },
    });

    await ports.work.claimNext();
    await ports.work.claimNext();
    expect(ports.semantic.loadOrganizerView(rejected)).rejects.toMatchObject({
      failureClass: "key_waiting",
    });
    expect(await ports.semantic.loadOrganizerView(prepared)).toMatchObject({status: "ready"});
    expect(ports.semantic.invokeOrganizer(prepared, "prompt")).rejects.toMatchObject({
      failureClass: "recoverable_availability",
    });
    await Promise.resolve();
    expect(calls.filter(value => value === "release")).toHaveLength(1);
    expect(calls.filter(value => value.startsWith("ordinary:"))).toEqual([]);
  });

  test("Plain execution never invokes the protected fallback release callback", async () => {
    const selected = claim("plain-no-fallback", "organization");
    const calls: string[] = [];
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({policy: POLICIES.plain}),
      work: workPort({next: async () => ({
        status: "claimed",
        claim: selected,
        executionRepresentation: "ordinary",
        maximumStage: "organization",
      })}),
      ordinary: semanticPort({calls, label: "ordinary"}),
      protected: {
        ...semanticPort({calls, label: "protected"}),
        releaseWaitingSemantic: async () => {
          calls.push("release");
          return true;
        },
      },
    });

    await ports.work.claimNext();
    expect(await ports.semantic.loadOrganizerView(selected)).toEqual({
      status: "no_change",
      reason: "already_covered",
    });
    expect(calls).toEqual(["ordinary:view"]);
  });

  test("delegated work methods retain their owning this binding", async () => {
    const calls: string[] = [];
    const selected = claim("delegated");
    const ports = bindReflectionSemanticDataOperationPort({
      policy: policyBinding({ policy: POLICIES.plain }),
      work: workPort({ calls, next: async () => ({
        status: "claimed",
        claim: selected,
        executionRepresentation: "ordinary",
        maximumStage: "organization",
      }) }),
      ordinary: semanticPort({ calls, label: "ordinary" }),
      protected: semanticPort({ calls, label: "protected" }),
    });
    await ports.work.claimNext();
    calls.length = 0;
    await ports.work.checkpoint({
      claim: selected,
      completedStage: "authority_projection",
    });
    await ports.work.pause({ claim: selected });
    await ports.work.complete({ claim: selected });
    await ports.work.defer({
      claim: selected,
      failureCode: "unexpected_failure",
    });
    await ports.work.enqueue({
      logicalObjectRef: "record",
      generation: 1,
      recordRef: "record",
      changeReason: "created",
    });
    expect(calls).toEqual([
      "checkpoint",
      "pause",
      "complete",
      "defer",
      "enqueue",
    ]);
  });
});
