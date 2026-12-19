import { describe, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DirectDatabase } from "@nautilo/db";

import {
  DURABLE_SLEEP_MAX_WORK_ITEMS_PER_RUN,
  DurableSleepModelLaneUnavailableError,
  DurableSleepOrganizationUnavailableError,
  ORGANIZER_BATCH_MAX_ITEMS,
  type DurableSleepClaim,
  type DurableSleepSemanticPort,
} from "@nautilo/reflection";

import {
  REFLECTION_SEMANTIC_RUNTIME_POLICY_V1,
  ReflectionModelInvocationState,
  createProductionReflectionMemoryRuntime,
  reflectionAdmissionFamilyLimits,
  selectRetainedReflectionRepair,
  classifyReflectionModelInvocationFailure,
  reflectionModelOperationId,
  resolveOrganizerPublicationLegacyLeaf,
  resolveOrganizerPublicationLegacyLeafOutcome,
} from "../../src/reflection/production-reflection-memory";
import { MemoryProviderOutcomeUnknownError, ModelUnavailableError, NoRunnableModelForRoleError } from "@nautilo/agent";
import { DurableSleepProviderOutcomeUnknownError } from "@nautilo/reflection";

interface TestProductClient {
  unsafe(statement: string): Promise<readonly unknown[]>;
  begin(
    isolation: string,
    use: (transaction: TestProductClient) => Promise<unknown>,
  ): Promise<unknown>;
}

function productDb(observe?: (statement: string) => void): DirectDatabase {
  const client: TestProductClient = {
    unsafe(statement: string) {
      observe?.(statement);
      if (statement.includes("expand_reflection_authority_changes")) return Promise.resolve([{expanded_count: 0}]);
      return Promise.resolve(statement.includes("current_user")
        ? [{ current_role: "nautilo", session_role: "nautilo" }]
        : statement.includes("pg_try_advisory_xact_lock")
          ? [{ locked: true }]
          : []);
    },
    begin(
      _isolation: string,
      use: (transaction: TestProductClient) => Promise<unknown>,
    ) {
      return use(client);
    },
  };
  // Test-only postgres-js shape; production verifies the role before use.
  return { $client: client } as unknown as DirectDatabase;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(predicate()).toBeTrue();
}

describe("production Reflection semantic policy", () => {
  test("uses one opaque family identity with distinct primary and repair wires", () => {
    const binding = {
      version: 1 as const,
      kind: "service" as const,
      role: "memoryReflection" as const,
      modelId: "test:model",
      inputCommitment: `hmac-sha256:${"A".repeat(43)}`,
    };
    expect(reflectionModelOperationId(binding, "primary")).toBe(
      `reflection:${binding.inputCommitment}:primary`,
    );
    expect(reflectionModelOperationId(binding, "repair")).toBe(
      `reflection:${binding.inputCommitment}:repair`,
    );
  });
  test("consumes exactly one live repair only for one complete cached family", () => {
    const admission = {};
    const other = {};
    const consumed = new WeakSet<object>();
    expect(selectRetainedReflectionRepair([undefined, undefined], consumed)).toBeNull();
    expect(() => selectRetainedReflectionRepair([admission, undefined], consumed))
      .toThrow("admission changed");
    expect(() => selectRetainedReflectionRepair([admission, other], consumed))
      .toThrow("admission changed");
    expect(selectRetainedReflectionRepair([admission, admission], consumed)).toBe(admission);
    consumed.add(admission);
    expect(() => selectRetainedReflectionRepair([admission], consumed))
      .toThrow("admission changed");
  });
  test("retains repairs only for the exact OpenAI, Venice, and Surplus lease", () => {
    for (const providerRoute of ["openai", "venice", "surplus"] as const) {
      const state = new ReflectionModelInvocationState<{ providerRoute: typeof providerRoute }>();
      const consumed = new WeakSet<{ providerRoute: typeof providerRoute }>();
      const claim: DurableSleepClaim = {
        logicalObjectRef: `logical:record:${providerRoute}`,
        generation: 7,
        recordRef: `record:${providerRoute}`,
        changeReason: "created",
        stage: "organization",
        leaseToken: `lease:${providerRoute}:original`,
      };
      const replacement: DurableSleepClaim = {
        ...claim,
        leaseToken: `lease:${providerRoute}:replacement`,
      };
      const admission = { providerRoute };

      state.retain([claim], admission);
      expect(state.selectRepair([claim], consumed)).toBe(admission);
      expect(state.selectRepair([replacement], consumed)).toBeNull();

      state.markReplayChecked([claim], `reflection:${providerRoute}:primary`);
      expect(state.wasReplayChecked([claim], `reflection:${providerRoute}:primary`)).toBeTrue();
      expect(state.wasReplayChecked([replacement], `reflection:${providerRoute}:primary`)).toBeFalse();
    }
  });
  test("keeps stale lease authority separate from provider cooldown", () => {
    const staleLease = new DurableSleepOrganizationUnavailableError();
    expect(classifyReflectionModelInvocationFailure(
      staleLease,
      "openai:gpt-5.6-sol",
      "openai:gpt-5.6-sol",
    )).toBe(staleLease);
  });
  test("quarantines uncertain Memory provider outcomes instead of entering lane retry", () => {
    expect(classifyReflectionModelInvocationFailure(
      new MemoryProviderOutcomeUnknownError(),
      "test:no-model",
      "test:no-model",
    )).toBeInstanceOf(DurableSleepProviderOutcomeUnknownError);
  });
  test("limits non-default retained model failures to their exact jobs", () => {
    expect(classifyReflectionModelInvocationFailure(
      new Error("provider rejected the retained route"),
      "test:retained-openai",
      "test:configured-haiku",
    )).toMatchObject({
      scope: "exact_binding",
    });
    expect(classifyReflectionModelInvocationFailure(
      new Error("provider rejected the configured route"),
      "test:configured-haiku",
      "test:configured-haiku",
    )).toMatchObject({
      scope: "configured_default",
    });
    expect(classifyReflectionModelInvocationFailure(
      new Error("provider rejected the retained route"),
      "test:retained-openai-2",
      "test:configured-haiku",
    )).toBeInstanceOf(DurableSleepModelLaneUnavailableError);
  });
  test("scans authority expansion and reconciliation on an idle ordinary poll", async () => {
    const queries: string[] = [];
    const runtime = await createProductionReflectionMemoryRuntime({
      db: productDb(statement => queries.push(statement)),
      selection: {selectedRepresentation: "ordinary", migrationGeneration: 1},
      commitmentKey: new Uint8Array(32).fill(7),
      maintenanceGate: {isAcceptingWork: async () => true},
      resolveStageAdmission: async () => ({maximumStage: "authority_projection"}),
      resolveModelId: () => {throw new Error("idle authority scan reached a model");},
    });
    try {
      runtime.worker.start();
      await waitFor(() => queries.some(q => q.includes("FROM reflection_record_authority_reconciliations AS receipt")));
      expect(queries.filter(q => q.includes("expand_reflection_authority_changes"))).toHaveLength(1);
      expect(queries.filter(q => q.includes("FROM reflection_record_authority_reconciliations AS receipt"))).toHaveLength(1);
    } finally {
      await runtime.worker.stop();
    }
  });

  test.each(["authority_projection", "organization"] as const)("binds one supplied data-operation pair and processes a deterministic claim under %s admission", async (maximumStage) => {
    const claim: DurableSleepClaim = {
      logicalObjectRef: "logical:record:bound",
      generation: 1,
      recordRef: "record:bound",
      changeReason: "created",
      stage: "authority_projection",
      leaseToken: "lease:record:bound:1",
    };
    let bindCalls = 0;
    let modelAdmissions = 0;
    let claimCalls = 0;
    let authorityCalls = 0;
    let checkpointCalls = 0;
    const maintenanceLimits: number[] = [];
    let capturedOrdinary: DurableSleepSemanticPort | undefined;
    let capturedPreparedInvoke: DurableSleepSemanticPort["invokeOrganizerBatch"];
    const runtime = await createProductionReflectionMemoryRuntime({
      db: productDb(),
      selection: {
        selectedRepresentation: "ordinary",
        migrationGeneration: 1,
      },
      commitmentKey: new Uint8Array(32).fill(7),
      maintenanceGate: { isAcceptingWork: async () => true },
      resolveStageAdmission: async () => ({ maximumStage }),
      resolveModelId: () => { throw new ModelUnavailableError("test:model", "missing-key", "Missing test credential"); },
      admitMemoryModel: async () => {
        modelAdmissions += 1;
        throw new Error("deterministic authority work attempted model admission");
      },
      bindSemanticDataOperations({ work, ordinary, invokePreparedOrganizerBatch }) {
        bindCalls += 1;
        capturedOrdinary = ordinary;
        capturedPreparedInvoke = invokePreparedOrganizerBatch;
        const boundWork = new Proxy(work, {
          get(target, property, receiver) {
            if (property === "claimNext") return async (_signal: AbortSignal | undefined, options?: { maximumStage?: string }) => {
              expect(options?.maximumStage).toBe(maximumStage === "organization" ? "search_projection" : "authority_projection");
              claimCalls += 1;
              return claimCalls === 1
                ? { status: "claimed" as const, claim }
                : { status: "empty" as const };
            };
            if (property === "settleCurrentState") return async () => ({status: "active" as const});
            if (property === "checkpoint") return async () => {
              checkpointCalls += 1;
              return { status: "accepted" as const };
            };
            const value: unknown = Reflect.get(target, property, receiver);
            // Proxy preserves the concrete port's method receiver.
            // eslint-disable-next-line @typescript-eslint/no-unsafe-return
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const boundSemantic = new Proxy(ordinary, {
          get(target, property, receiver) {
            if (property === "ensureAuthority") return async () => {
              authorityCalls += 1;
              return { status: "ready" as const };
            };
            const value: unknown = Reflect.get(target, property, receiver);
            // Proxy preserves the concrete port's method receiver.
            // eslint-disable-next-line @typescript-eslint/no-unsafe-return
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        return {
          work: boundWork,
          semantic: boundSemantic,
          maintain: async ({ limit }) => { maintenanceLimits.push(limit); },
        };
      },
    });

    expect(bindCalls).toBe(1);
    expect(capturedOrdinary).toBeDefined();
    expect(capturedPreparedInvoke).toBeFunction();
    runtime.worker.start();
    try {
      await waitFor(() => checkpointCalls === 1);
      expect(claimCalls).toBe(2);
      expect(authorityCalls).toBe(1);
      expect(modelAdmissions).toBe(0);
      expect(maintenanceLimits).toEqual([DURABLE_SLEEP_MAX_WORK_ITEMS_PER_RUN]);
    } finally {
      await runtime.worker.stop();
    }
  });

  test("model readiness rechecks unavailable configuration and propagates unexpected failures", async () => {
    let problem: Error | undefined = new NoRunnableModelForRoleError("stenographer");
    let semantic: DurableSleepSemanticPort | undefined;
    await createProductionReflectionMemoryRuntime({
      db: productDb(), selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
      commitmentKey: new Uint8Array(32).fill(8), maintenanceGate: { isAcceptingWork: async () => true },
      resolveModelId: () => { if (problem) throw problem; return "test:restored-service-model"; },
      bindSemanticDataOperations({ work, ordinary }) { semantic = ordinary; return { work, semantic: ordinary }; },
    });
    const readiness = async () => semantic!.modelLaneReadiness!();
    expect(await readiness()).toEqual({status: "cooldown", retryAfterMilliseconds: REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.scanIntervalMilliseconds});
    problem = undefined;
    expect(await readiness()).toEqual({status: "ready"});
    problem = new Error("unexpected resolver failure");
    await rejects(readiness, error => error === problem);
  });

  test("keeps the ordinary factory path when no data-operation binder is supplied", async () => {
    const runtime = await createProductionReflectionMemoryRuntime({
      db: productDb(),
      selection: {
        selectedRepresentation: "ordinary",
        migrationGeneration: 1,
      },
      commitmentKey: new Uint8Array(32).fill(8),
      maintenanceGate: { isAcceptingWork: async () => false },
      resolveModelId: () => "test:no-model",
    });
    expect(runtime.worker.getHealth().state).toBe("disabled");
  });

  test("prepared invocation binding is metadata-only", () => {
    const source = readFileSync(
      new URL("../../src/reflection/production-reflection-memory.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("const invokePreparedOrganizerBatch");
    const end = source.indexOf("const invokeForRecord", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const prepared = source.slice(start, end);
    expect(prepared).toContain("semanticWork.isClaimCurrent(claim)");
    expect(prepared).toContain("bindings.invocation.resolve(claim.recordRef)");
    expect(prepared).not.toContain("repository.read");
  });

  test("rechecks the accepted family and actual exposure before consuming a repair wire", () => {
    const source = readFileSync(
      new URL("../../src/reflection/production-reflection-memory.ts", import.meta.url),
      "utf8",
    );
    const dispatch = source.slice(
      source.indexOf("const dispatchForRecords"),
      source.indexOf("const invokeForRecords"),
    );
    expect(dispatch).toContain("await admitted.assertCurrent()");
    expect(dispatch).toContain("await admitted.assertExposure(dependencies)");
    expect(dispatch).toContain("await assertAdditionalCurrent?.()");
    expect(dispatch).toContain("if (assertAdditionalCurrent !== undefined)");
    expect(dispatch).toContain("assertCurrent: assertInvocationCurrent");
    const recheck = dispatch.indexOf("await assertInvocationCurrent()");
    const inheritedRecheck = dispatch.indexOf(
      "if (assertAdditionalCurrent !== undefined)",
    );
    const operatorConsume = dispatch.indexOf("consumeManualProviderAttempt");
    const consume = dispatch.indexOf("consumedRepairs.add(admitted)");
    const wire = dispatch.indexOf("createRoomSideModelInvoker");
    expect(recheck).toBeGreaterThan(-1);
    expect(inheritedRecheck).toBeGreaterThan(recheck);
    expect(operatorConsume).toBeGreaterThan(inheritedRecheck);
    expect(consume).toBeGreaterThan(inheritedRecheck);
    expect(wire).toBeGreaterThan(consume);
  });

  test("rechecks exact dependency evidence and preserves invalid model output", () => {
    const source = readFileSync(
      new URL("../../src/reflection/production-reflection-memory.ts", import.meta.url),
      "utf8",
    );
    const dependencyLoss = source.slice(
      source.indexOf("dependencyLoss: {"),
      source.indexOf("const dataOperations", source.indexOf("dependencyLoss: {")),
    );
    expect(dependencyLoss).toContain("rewriteInput.modelExposureDependencies");
    expect(dependencyLoss).toContain("repairPredecessor(lossInput.claim)");
    expect(dependencyLoss).toContain("lossInput.claim.recordRef");
    expect(dependencyLoss).toContain("current.binding.invocationAudience");
    expect(dependencyLoss).toContain("assertEvidenceCurrent");
    expect(dependencyLoss).toContain('result.errorCode === "invalid_output"');
    expect(dependencyLoss).toContain('status: "invalid_model_output"');
  });

  test("consumes an operator attempt after replay checks and before the provider wire", () => {
    const source = readFileSync(
      new URL("../../src/reflection/production-reflection-memory.ts", import.meta.url),
      "utf8",
    );
    const dispatch = source.slice(
      source.indexOf("const dispatchForRecords"),
      source.indexOf("const invokeForRecords"),
    );
    const replay = dispatch.indexOf("resolveModelAttemptReplaySafety");
    const consume = dispatch.indexOf("consumeManualProviderAttempt");
    const wire = dispatch.indexOf("createRoomSideModelInvoker");
    expect(replay).toBeGreaterThan(-1);
    expect(consume).toBeGreaterThan(replay);
    expect(wire).toBeGreaterThan(consume);
    expect(dispatch).toContain('manualAttempt !== "consumed"');
  });

  test("binds body-free structural Record search through the production authority-filtered selector", () => {
    const source = readFileSync(
      new URL("../../src/reflection/production-reflection-memory.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("async searchStructural(request)");
    expect(source).toContain("(await recordSearchFor(request)).searchStructural(request)");
  });

  test("authority-only bootstrap returns before organization repair admission", () => {
    const source = readFileSync(
      new URL("../../src/reflection/production-reflection-memory.ts", import.meta.url),
      "utf8",
    );
    const stageGate = source.indexOf(
      'pageInput.stageAdmission.maximumStage !== "organization"',
    );
    const candidateRecovery = source.indexOf("admitMissingRoomProjectionPage");
    expect(stageGate).toBeGreaterThan(-1);
    expect(candidateRecovery).toBeGreaterThan(stageGate);
    expect(source.slice(stageGate, candidateRecovery)).toContain(
      "return semanticWork.bootstrapPage(bootstrapInput)",
    );
  });

  test("uses the executor-owned durable work-item ceiling", () => {
    expect(REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.maxWorkItems).toBe(
      DURABLE_SLEEP_MAX_WORK_ITEMS_PER_RUN,
    );
  });

  test("accounts one admission budget across every maintenance family", () => {
    const limits = reflectionAdmissionFamilyLimits(
      DURABLE_SLEEP_MAX_WORK_ITEMS_PER_RUN,
    );
    expect(limits).toHaveLength(6);
    expect(limits.every(limit => limit > 0)).toBeTrue();
    expect(limits.reduce((sum, limit) => sum + limit, 0)).toBe(
      DURABLE_SLEEP_MAX_WORK_ITEMS_PER_RUN,
    );
  });

  test("reserves one possible publication for every item in a full model batch", () => {
    expect(REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy.maxCreatedRecords).toBe(
      ORGANIZER_BATCH_MAX_ITEMS,
    );
  });

  test("uses a bounded fast catch-up interval below the idle scan interval", () => {
    expect(REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.catchUpIntervalMilliseconds).toBe(2_000);
    expect(REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.catchUpIntervalMilliseconds).toBeLessThan(
      REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.scanIntervalMilliseconds,
    );
  });

  test("shares the 600-second deadline and keeps the lease through settlement", () => {
    expect(
      REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.modelInvocation.maximumElapsedMilliseconds,
    ).toBe(600_000);
    expect(REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.leaseMilliseconds).toBe(610_000);
    expect(REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.leaseMilliseconds).toBeGreaterThan(
      REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.pressure.maxPollElapsedMs,
    );
  });

  test("keeps legacy same-Room publication single-leaf", () => {
    expect(resolveOrganizerPublicationLegacyLeaf({
      terminalAuthorityLeafHandles: ["namespace:a", "namespace:b"],
      hasExactPublicationPlan: false,
    })).toBeNull();
  });

  test("allows multi-leaf publication only through an exact cross-Room plan", () => {
    expect(resolveOrganizerPublicationLegacyLeaf({
      terminalAuthorityLeafHandles: ["namespace:a", "namespace:b"],
      hasExactPublicationPlan: true,
    })).toBe("namespace:a");
    expect(resolveOrganizerPublicationLegacyLeaf({
      terminalAuthorityLeafHandles: [],
      hasExactPublicationPlan: true,
    })).toBeNull();
  });

  test("classifies the legacy leaf guard without exposing authority coordinates", () => {
    expect(resolveOrganizerPublicationLegacyLeafOutcome({
      terminalAuthorityLeafHandles: ["namespace:a", "namespace:b"],
      hasExactPublicationPlan: false,
    })).toEqual({
      status: "unavailable",
      failureDetail: "publication_legacy_leaf_unavailable",
    });
  });
});
