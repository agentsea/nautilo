import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { RecordSnapshot } from "../../src/contracts/hierarchy";
import {
  DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1,
  DurableSleepSourceOwnerDisabledError,
  DurableSleepModelLaneUnavailableError,
  DurableSleepProviderOutcomeUnknownError,
  durableSleepQuarantineRecoveryDelayMilliseconds,
  runDurableHierarchySleep,
  type DurableSleepApplyResult,
  type DurableSleepClaim,
  type DurableSleepLeaseResult,
  type DurableSleepOrganizerView,
  type DurableOrganizerProposalCheckpoint,
  type DurableSleepSemanticPort,
  type DurableSleepWorkPort,
} from "../../src/sleep/durable-executor";

const hierarchyBudget = {
  maxModelCalls: 20,
  maxVisitedRecords: 100,
  maxCreatedRecords: 10,
  maxTraversalWork: 100,
  maxStatementCharacters: 800,
};

function snapshot(recordRef: string, posture: "authored" | "derived" = "derived"):
RecordSnapshot {
  return {
    recordRef,
    observedContentFingerprint: `fingerprint:${recordRef}`,
    posture,
    anchors: ["room:opaque"],
    statement: `Evidence ${recordRef}`,
    sourceRefs: [],
    childRecordRefs: [],
    structuralHeight: 0,
    lifecycle: "current",
  };
}

function claim(
  recordRef: string,
  stage: DurableSleepClaim["stage"] = "authority_projection",
  generation = 1,
  changeReason: DurableSleepClaim["changeReason"] = "created",
): DurableSleepClaim {
  return {
    logicalObjectRef: `logical:${recordRef}`,
    generation,
    recordRef,
    changeReason,
    stage,
    leaseToken: `lease:${recordRef}:${generation}:${stage}`,
  };
}

function mixedView(): DurableSleepOrganizerView {
  return {
    changed: {
      handle: "C0",
      snapshot: snapshot("payload-id-never-used"),
      dependency: { kind: "record", recordRef: "record:changed" },
    },
    candidates: [{
      handle: "M1",
      snapshot: snapshot("memory-id-never-a-child", "authored"),
      dependency: {
        kind: "source",
        dependency: {
          sourceKind: "memory/v1",
          logicalSourceRef: "memory:logical",
          observedRevision: "revision:2",
          observedContentFingerprint: "fingerprint:2",
          terminalAuthorityLeafHandle: "authority:room",
          authorityBearing: true,
        },
      },
    }],
    existingParents: [],
    maxSelectedChildren: 2,
  };
}

function workHarness(claims: DurableSleepClaim[], events: string[]) {
  const enqueued: unknown[] = [];
  const port: DurableSleepWorkPort = {
    narrowedOrganizerQuestions: {
      commit: (item, kind, value) => createHash("sha256").update(JSON.stringify([item.recordRef, item.generation, kind, value])).digest("hex"),
      prepare: () => {},
    },
    claimNext: () => {
      const next = claims.shift();
      if (!next) return Promise.resolve({ status: "empty" });
      events.push(`claim:${next.recordRef}`);
      return Promise.resolve({ status: "claimed", claim: next });
    },
    checkpoint: ({ completedStage }) => {
      events.push(`checkpoint:${completedStage}`);
      return Promise.resolve({ status: "accepted" });
    },
    pause: () => {
      events.push("pause");
      return Promise.resolve({ status: "accepted" });
    },
    complete: () => {
      events.push("complete");
      return Promise.resolve({ status: "accepted" });
    },
    defer: ({ failureCode }) => {
      events.push(`defer:${failureCode}`);
      return Promise.resolve({ status: "deferred" });
    },
    enqueue: (input) => {
      events.push("enqueue");
      enqueued.push(input);
      return Promise.resolve();
    },
  };
  return { port, enqueued };
}

function semanticHarness(
  events: string[],
  view: DurableSleepOrganizerView = mixedView(),
  apply?: DurableSleepSemanticPort["applyProposal"],
  invoke: DurableSleepSemanticPort["invokeOrganizer"] = () =>
    Promise.resolve('{"operation":"no_change"}'),
): DurableSleepSemanticPort {
  return {
    resolveParentConflict: async () => ({ status: "not_applicable" }),
    ensureAuthority: () => {
      events.push("authority");
      return Promise.resolve({ status: "ready" });
    },
    ensureSearchProjection: () => {
      events.push("projection");
      return Promise.resolve({ status: "ready" });
    },
    loadOrganizerView: () => {
      events.push("view");
      return Promise.resolve({ status: "ready", view });
    },
    resolveDependencyLoss: () => Promise.resolve({ status: "not_applicable" }),
    invokeOrganizer: invoke,
    applyProposal: apply ?? (() => Promise.resolve({
      status: "applied",
      operation: "no_change",
      replayed: false,
      usage: {
        modelCalls: 0,
        visitedRecords: 0,
        createdRecords: 0,
        traversalWork: 0,
      },
    })),
  };
}

describe("durable hierarchy Sleep state machine", () => {
  test("waiting readiness refunds repeated claims and lets independent work progress", async () => {
    let currentTime = 1_000;
    const waitingClaim = claim("record:waiting");
    const healthyClaim = claim("record:healthy");
    const rows = [waitingClaim, healthyClaim].map((value) => ({
      claim: value,
      attemptCount: 0,
      nextAttemptAt: 0,
      claimed: false,
      checkpointed: false,
    }));
    const pauses: number[] = [];
    const work: DurableSleepWorkPort = {
      claimNext: () => {
        const row = rows.find((candidate) =>
          !candidate.claimed
          && !candidate.checkpointed
          && candidate.nextAttemptAt <= currentTime
        );
        if (row === undefined) return Promise.resolve({ status: "empty" });
        row.claimed = true;
        row.attemptCount += 1;
        return Promise.resolve({ status: "claimed", claim: row.claim });
      },
      checkpoint: ({ claim: current }) => {
        const row = rows.find((candidate) => candidate.claim === current)!;
        row.claimed = false;
        row.checkpointed = true;
        return Promise.resolve({ status: "accepted" });
      },
      pause: ({ claim: current, nextAttemptAt }) => {
        const row = rows.find((candidate) => candidate.claim === current)!;
        row.claimed = false;
        row.attemptCount = Math.max(0, row.attemptCount - 1);
        row.nextAttemptAt = nextAttemptAt ?? currentTime;
        pauses.push(row.nextAttemptAt);
        return Promise.resolve({ status: "accepted" });
      },
      complete: () => Promise.resolve({ status: "accepted" }),
      defer: () => Promise.resolve({ status: "deferred" }),
      enqueue: () => Promise.resolve(),
    };
    const semantic = semanticHarness([]);
    semantic.ensureAuthority = (current) => Promise.resolve(
      current.recordRef === waitingClaim.recordRef
        ? { status: "waiting", retryAt: currentTime + 100 }
        : { status: "ready" },
    );

    const first = await runDurableHierarchySleep({
      work,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
      now: () => currentTime,
    });
    expect(first).toMatchObject({
      claimed: 2,
      paused: 1,
      checkpointed: 1,
      deferred: 0,
      quarantined: 0,
      failures: {},
    });
    expect(rows[1]?.checkpointed).toBeTrue();

    currentTime = 1_099;
    expect(await runDurableHierarchySleep({
      work,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
      now: () => currentTime,
    })).toMatchObject({ claimed: 0, paused: 0 });

    for (let cycle = 1; cycle < 9; cycle += 1) {
      currentTime = 1_000 + cycle * 100;
      const result = await runDurableHierarchySleep({
        work,
        semantic,
        budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
        now: () => currentTime,
      });
      expect(result).toMatchObject({
        claimed: 1,
        paused: 1,
        deferred: 0,
        quarantined: 0,
        failures: {},
      });
    }
    expect(rows[0]).toMatchObject({
      attemptCount: 0,
      checkpointed: false,
      claimed: false,
      nextAttemptAt: 1_900,
    });
    expect(pauses).toEqual(Array.from(
      { length: 9 },
      (_, index) => 1_100 + index * 100,
    ));
  });

  test.each(["authority_projection", "organization"] as const)(
    "resumes committed %s proof slices fairly within the claim budget and delays a genuine wait",
    async (stage) => {
      const reasons = stage === "organization" ? "dependency_lost" : "created";
      const queue = ["a", "healthy", "locked", "b"].map(id => claim(id, stage, 1, reasons));
      const { port } = workHarness(queue, []);
      const order: string[] = [];
      const delayed: number[] = [];
      port.pause = async ({ claim: owner, nextAttemptAt }) => {
        if (nextAttemptAt === undefined) queue.push(owner);
        else delayed.push(nextAttemptAt);
        return { status: "accepted" };
      };
      const advance = (owner: DurableSleepClaim) => {
        order.push(owner.recordRef);
        if (owner.recordRef === "healthy") return { status: "ready" } as const;
        return {
          status: "waiting",
          retryAt: owner.recordRef === "locked" ? 16_000 : "after_checkpoint",
        } as const;
      };
      const semantic = semanticHarness([]);
      semantic.ensureAuthority = async owner => advance(owner);
      semantic.resolveDependencyLoss = async ({ claim: owner }) => {
        const result = advance(owner);
        return result.status === "waiting" ? result : {
          status: "applied", outcome: "total_sunset", replayed: false,
          changedRecord: owner,
          usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 },
        };
      };
      const result = await runDurableHierarchySleep({
        work: port, semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 8 }, now: () => 1_000,
      });
      expect(order).toEqual(["a", "healthy", "locked", "b", "a", "b", "a", "b"]);
      expect(delayed).toEqual([16_000]);
      expect(result.claimed).toBe(8);
      expect(result.usage.modelCalls).toBe(0);
      expect(result.failures).toEqual({});
    },
  );

  test("a lost proof lease cannot bypass the guard against repeating an unproductive claim", async () => {
    const owner = claim("owner");
    const { port } = workHarness([owner, owner, owner], []);
    port.pause = async () => ({ status: "lease_lost" });
    let visits = 0;
    const semantic = semanticHarness([]);
    semantic.ensureAuthority = async () => {
      visits++;
      return { status: "waiting", retryAt: "after_checkpoint" };
    };
    const result = await runDurableHierarchySleep({ work: port, semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 8 } });
    expect(visits).toBe(1);
    expect(result).toMatchObject({ claimed: 2, leaseLost: 2, budgetExhausted: true });
  });

  test("does not treat unknown or malformed waiting readiness as ready", async () => {
    for (const readiness of [
      { status: "waiting", retryAt: Number.NaN },
      { status: "waiting", retryAt: 1_000 },
      { status: "waiting", retryAt: 8_640_000_000_000_001 },
      { status: "unknown", retryAt: 1_100 },
    ]) {
      const events: string[] = [];
      const work = workHarness([claim("record:invalid-wait")], events);
      const semantic = semanticHarness(events);
      semantic.ensureAuthority = () => Promise.resolve(readiness as never);
      const result = await runDurableHierarchySleep({
        work: work.port,
        semantic,
        budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
        now: () => 1_000,
      });
      expect(events).toEqual([
        "claim:record:invalid-wait",
        "defer:unexpected_failure",
      ]);
      expect(result).toMatchObject({
        checkpointed: 0,
        paused: 0,
        deferred: 1,
        failures: { unexpected_failure: 1 },
      });
    }
  });

  test("invokes one model batch and applies independent answers in claim order", async () => {
    const events: string[] = [];
    const claims = [
      claim("record:a", "organization"),
      claim("record:b", "organization"),
    ];
    const viewFor = (recordRef: string): DurableSleepOrganizerView => ({
      changed: {
        handle: "R1",
        snapshot: snapshot(recordRef),
        dependency: { kind: "record", recordRef },
      },
      candidates: [{
        handle: "R2",
        snapshot: snapshot(`neighbor:${recordRef}`),
        dependency: { kind: "record", recordRef: `neighbor:${recordRef}` },
      }],
      existingParents: [],
      maxSelectedChildren: 2,
      applicationPlanToken: `plan:${recordRef}`,
      modelExposureDependencies: [{
        kind: "record",
        recordRef,
        observedProcessingGeneration: 1,
        terminalAuthorityLeafHandles: [`leaf:${recordRef}`],
      }, {
        kind: "record",
        recordRef: `neighbor:${recordRef}`,
        observedProcessingGeneration: 2,
        terminalAuthorityLeafHandles: [`leaf:neighbor:${recordRef}`],
      }],
    });
    const semantic = semanticHarness(events);
    const invokedExposures: unknown[] = [];
    const appliedExposures: unknown[] = [];
    semantic.loadOrganizerView = (loadedClaim) => Promise.resolve({
      status: "ready",
      view: viewFor(loadedClaim.recordRef),
    });
    semantic.invokeOrganizerBatch = (
      batchClaims,
      _prompt,
      _signal,
      modelExposureDependencies,
    ) => {
      events.push(`batch:${batchClaims.length}`);
      invokedExposures.push(modelExposureDependencies);
      return Promise.resolve(JSON.stringify({
        answers: batchClaims.map((_, index) => ({
          question: `Q${index + 1}`,
          proposal: { operation: "no_change" },
        })),
      }));
    };
    semantic.applyProposal = ({
      claim: appliedClaim,
      modelExposureDependencies,
      applicationPlanTokens,
    }) => {
      events.push(`apply:${appliedClaim.recordRef}`);
      appliedExposures.push({ modelExposureDependencies, applicationPlanTokens });
      return Promise.resolve({
        status: "applied",
        operation: "no_change",
        replayed: false,
        usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 },
      });
    };

    const result = await runDurableHierarchySleep({
      work: workHarness(claims, events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });

    expect(events).toContain("batch:2");
    expect(events.filter((event) => event.startsWith("apply:"))).toEqual([
      "apply:record:a",
      "apply:record:b",
    ]);
    expect(invokedExposures).toHaveLength(1);
    expect(invokedExposures[0]).toHaveLength(4);
    expect(appliedExposures).toEqual([
      {
        modelExposureDependencies: invokedExposures[0],
        applicationPlanTokens: ["plan:record:a", "plan:record:b"],
      },
      {
        modelExposureDependencies: invokedExposures[0],
        applicationPlanTokens: ["plan:record:a", "plan:record:b"],
      },
    ]);
    expect(result).toMatchObject({
      completed: 2,
      usage: { modelCalls: 1 },
      diagnostics: { modelBatches: 1, modelBatchItems: 2, batchStaleRescheduled: 0 },
    });
  });

  test("resumes an exact validated Organizer proposal on a new lease without another model call", async () => {
    const events: string[] = [];
    const firstClaim = claim("record:proposal-restart", "organization", 7);
    const restartedClaim: DurableSleepClaim = {
      ...firstClaim,
      leaseToken: "lease:record:proposal-restart:7:restarted",
    };
    const checkpoints = new Map<string, DurableOrganizerProposalCheckpoint>();
    const keyFor = (current: DurableSleepClaim) =>
      `${current.recordRef}:${current.generation}`;
    let modelCalls = 0;
    let viewLoads = 0;
    let applications = 0;
    const completed: Parameters<DurableSleepWorkPort["complete"]>[0][] = [];
    const semantic = semanticHarness(events);
    semantic.openOrganizationAttempt = async (current) => {
      events.push(`open:${current.leaseToken}`);
      return {
        async assertCurrent() {
          events.push(`assert:${current.leaseToken}`);
        },
        async publish(publish) {
          events.push(`publish:${current.leaseToken}`);
          return publish();
        },
        async close(outcome) {
          events.push(`close:${current.leaseToken}:${outcome}`);
        },
      };
    };
    semantic.organizerCheckpoints = {
      ownsNarrowedQuestion: async () => true,
      read: async (current) => {
        events.push(`read:${current.leaseToken}`);
        return checkpoints.get(keyFor(current)) ?? null;
      },
      save: async (items) => {
        events.push(`save:${items.length}`);
        for (const item of items) {
          checkpoints.set(keyFor(item.claim), structuredClone(item.checkpoint));
        }
      },
    };
    semantic.loadOrganizerView = async (current) => {
      viewLoads += 1;
      events.push(`view:${current.leaseToken}`);
      if (current === restartedClaim) {
        throw new Error("a retained exact proposal must bypass candidate reconstruction");
      }
      return { status: "ready", view: mixedView() };
    };
    semantic.invokeOrganizer = async () => {
      modelCalls += 1;
      return JSON.stringify({
        operation: "create_parent",
        statement: "The retained evidence supports one parent.",
        childRecordRefs: ["C0", "M1"],
      });
    };
    semantic.applyProposal = async (input) => {
      applications += 1;
      events.push(`apply:${input.claim.leaseToken}`);
      expect(input.proposal).toEqual({
        operation: "create_parent",
        statement: "The retained evidence supports one parent.",
        childRecordRefs: ["record:changed"],
        sourceDependencies: [{
          sourceKind: "memory/v1",
          logicalSourceRef: "memory:logical",
          observedRevision: "revision:2",
          observedContentFingerprint: "fingerprint:2",
          terminalAuthorityLeafHandle: "authority:room",
          authorityBearing: true,
        }],
      });
      if (applications === 1) {
        return {
          status: "unavailable",
          failureCode: "publication_unavailable",
          failureDetail: "publication_validation_unavailable",
        };
      }
      return {
        status: "applied",
        operation: "create_parent",
        replayed: false,
        usage: {
          modelCalls: 0,
          visitedRecords: 2,
          createdRecords: 1,
          traversalWork: 2,
        },
      };
    };

    const firstWork = workHarness([firstClaim], events);
    const first = await runDurableHierarchySleep({
      work: firstWork.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });
    expect(first).toMatchObject({
      completed: 0,
      deferred: 1,
      usage: { modelCalls: 1 },
    });
    expect(checkpoints.get(keyFor(firstClaim))).toBeDefined();

    const restartedWork = workHarness([restartedClaim], events);
    restartedWork.port.complete = async (input) => {
      completed.push(input);
      events.push("complete:restarted");
      return { status: "accepted" };
    };
    const restarted = await runDurableHierarchySleep({
      work: restartedWork.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(modelCalls).toBe(1);
    expect(viewLoads).toBe(1);
    expect(applications).toBe(2);
    expect(completed).toEqual([{
      claim: restartedClaim,
      resumedOrganizerProposal: true,
    }]);
    expect(events.indexOf(`assert:${restartedClaim.leaseToken}`)).toBeLessThan(
      events.indexOf(`read:${restartedClaim.leaseToken}`),
    );
    expect(events.indexOf(`read:${restartedClaim.leaseToken}`)).toBeLessThan(
      events.indexOf(`publish:${restartedClaim.leaseToken}`),
    );
    expect(restarted).toMatchObject({
      completed: 1,
      deferred: 0,
      usage: { modelCalls: 0 },
      operations: { create_parent: 1 },
    });
  });

  test("reassesses a stale saved proposal without another model call", async () => {
    const events: string[] = [];
    const resumedClaim = claim("record:stale-proposal", "organization", 3);
    let modelCalls = 0;
    let viewLoads = 0;
    const checkpoint: DurableOrganizerProposalCheckpoint = {
      proposal: {
        operation: "create_parent",
        statement: "The retained answer must not be rebound to fresh input.",
        childRecordRefs: ["record:stale-proposal", "record:old-neighbor"],
        sourceDependencies: [],
      },
      applicationPlanToken: "plan:stale",
      modelExposureDependencies: [{
        kind: "record",
        recordRef: "record:old-neighbor",
        observedProcessingGeneration: 1,
        terminalAuthorityLeafHandles: ["leaf:old-neighbor"],
      }],
    };
    const semantic = semanticHarness(events);
    semantic.organizerCheckpoints = {
      ownsNarrowedQuestion: async () => true,
      read: async () => checkpoint,
      save: async () => {
        throw new Error("a resumed proposal must not be saved again");
      },
    };
    semantic.applyProposal = async () => ({
      status: "stale",
      failureDetail: "publication_plan_stale",
    });
    semantic.loadOrganizerView = async () => {
      viewLoads += 1;
      events.push("reassess");
      return { status: "no_change", reason: "already_covered" };
    };
    semantic.invokeOrganizer = async () => {
      modelCalls += 1;
      throw new Error("canonical reassessment must not invoke the model");
    };
    const completed: Parameters<DurableSleepWorkPort["complete"]>[0][] = [];
    const work = workHarness([resumedClaim], events);
    work.port.complete = async (input) => {
      completed.push(input);
      events.push("complete:reassessed");
      return { status: "accepted" };
    };

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(modelCalls).toBe(0);
    expect(viewLoads).toBe(1);
    expect(completed).toEqual([{ claim: resumedClaim }]);
    expect(result).toMatchObject({
      completed: 1,
      deferred: 0,
      usage: { modelCalls: 0 },
      terminalOutcomes: { already_covered: 1 },
      failureDetails: { publication_plan_stale: 1 },
      diagnostics: { batchStaleRescheduled: 1 },
    });
  });

  test("holds a stale saved proposal that still needs billable model work", async () => {
    const events: string[] = [];
    const resumedClaim = claim("record:stale-billable", "organization", 4);
    const semantic = semanticHarness(events);
    semantic.organizerCheckpoints = {
      ownsNarrowedQuestion: async () => true,
      read: async () => ({
        proposal: {
          operation: "create_parent",
          statement: "This paid result was planned against stale evidence.",
          childRecordRefs: ["record:stale-billable", "record:old-neighbor"],
          sourceDependencies: [],
        },
        applicationPlanToken: "plan:stale-billable",
        modelExposureDependencies: [{
          kind: "record",
          recordRef: "record:old-neighbor",
          observedProcessingGeneration: 1,
          terminalAuthorityLeafHandles: ["leaf:old-neighbor"],
        }],
      }),
      save: async () => {
        throw new Error("a resumed proposal must not be saved again");
      },
    };
    semantic.applyProposal = async () => ({
      status: "stale",
      failureDetail: "publication_plan_stale",
    });
    semantic.loadOrganizerView = async () => ({
      status: "ready",
      view: mixedView(),
    });
    semantic.invokeOrganizer = async () => {
      throw new Error("stale paid work must wait for an operator click");
    };
    const deferrals: Parameters<DurableSleepWorkPort["defer"]>[0][] = [];
    const work = workHarness([resumedClaim], events);
    work.port.defer = async (input) => {
      deferrals.push(input);
      return { status: "quarantined" };
    };

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(deferrals).toEqual([{
      claim: resumedClaim,
      failureCode: "publication_unavailable",
      failureDetail: "publication_plan_stale",
      requiresFreshCalculation: true,
    }]);
    expect(result).toMatchObject({
      completed: 0,
      quarantined: 1,
      usage: { modelCalls: 0 },
      failures: { publication_unavailable: 1 },
      failureDetails: { publication_plan_stale: 1 },
    });
  });

  test("holds an unchanged over-capacity proposal without quarantine replay", async () => {
    const events: string[] = [];
    const current = claim("record:over-capacity", "organization", 7);
    const deferrals: Parameters<DurableSleepWorkPort["defer"]>[0][] = [];
    const work = workHarness([current], events);
    work.port.defer = async (input) => {
      deferrals.push(input);
      return { status: "quarantined" };
    };
    const semantic = semanticHarness(events, mixedView(), async () => ({
      status: "unavailable",
      failureCode: "publication_unavailable",
      failureDetail: "publication_budget_exhausted",
    }));
    semantic.organizerCheckpoints = {
      ownsNarrowedQuestion: async () => true,
      read: async () => null,
      save: async () => undefined,
    };

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(deferrals).toEqual([{
      claim: current,
      failureCode: "publication_unavailable",
      failureDetail: "publication_budget_exhausted",
      stableCapacityHold: true,
    }]);
    expect(result).toMatchObject({
      quarantined: 1,
      failures: { publication_unavailable: 1 },
      failureDetails: { publication_budget_exhausted: 1 },
    });
  });

  test("saves every validated batch proposal before publishing the first item", async () => {
    const events: string[] = [];
    const claims = [
      claim("record:checkpoint-batch-a", "organization"),
      claim("record:checkpoint-batch-b", "organization"),
    ];
    const semantic = semanticHarness(events);
    const saved = new Map<string, DurableOrganizerProposalCheckpoint>();
    semantic.organizerCheckpoints = {
      ownsNarrowedQuestion: async () => true,
      read: async () => null,
      save: async (items) => {
        events.push(`save:${items.length}`);
        expect(items.map((item) => item.claim.recordRef)).toEqual([
          "record:checkpoint-batch-a",
          "record:checkpoint-batch-b",
        ]);
        for (const item of items) {
          saved.set(item.claim.recordRef, structuredClone(item.checkpoint));
        }
      },
    };
    semantic.loadOrganizerView = async (current) => ({
      status: "ready",
      view: {
        changed: {
          handle: "R1",
          snapshot: snapshot(current.recordRef),
          dependency: { kind: "record", recordRef: current.recordRef },
        },
        candidates: [{
          handle: "R2",
          snapshot: snapshot(`neighbor:${current.recordRef}`),
          dependency: {
            kind: "record",
            recordRef: `neighbor:${current.recordRef}`,
          },
        }],
        existingParents: [],
        maxSelectedChildren: 2,
      },
    });
    semantic.invokeOrganizerBatch = async (batch) => {
      events.push(`invoke:${batch.length}`);
      return JSON.stringify({
        answers: batch.map((_, index) => ({
          question: `Q${index + 1}`,
          proposal: { operation: "no_change" },
        })),
      });
    };
    semantic.applyProposal = async ({ claim: current, proposal }) => {
      events.push(`apply:${current.recordRef}`);
      expect(saved.size).toBe(2);
      expect(saved.get(current.recordRef)?.proposal).toEqual(proposal);
      return {
        status: "applied",
        operation: "no_change",
        replayed: false,
        usage: {
          modelCalls: 0,
          visitedRecords: 0,
          createdRecords: 0,
          traversalWork: 0,
        },
      };
    };

    const result = await runDurableHierarchySleep({
      work: workHarness(claims, events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });

    expect(events.filter((event) =>
      event.startsWith("invoke:")
      || event.startsWith("save:")
      || event.startsWith("apply:")))
      .toEqual([
        "invoke:2",
        "save:2",
        "apply:record:checkpoint-batch-a",
        "apply:record:checkpoint-batch-b",
      ]);
    expect(result).toMatchObject({
      completed: 2,
      usage: { modelCalls: 1 },
      diagnostics: { modelBatches: 1, modelBatchItems: 2 },
    });
  });

  test("publishes valid paid siblings when one checkpoint lease is stale", async () => {
    const events: string[] = [];
    const claims = [
      claim("record:stale-checkpoint", "organization"),
      claim("record:valid-checkpoint", "organization"),
    ];
    const validClaim = claims[1]!;
    const semantic = semanticHarness(events);
    semantic.organizerCheckpoints = {
      ownsNarrowedQuestion: async () => true,
      read: async () => null,
      save: async () => [validClaim],
    };
    semantic.loadOrganizerView = async (current) => ({
      status: "ready",
      view: {
        changed: {
          handle: "R1",
          snapshot: snapshot(current.recordRef),
          dependency: { kind: "record", recordRef: current.recordRef },
        },
        candidates: [{
          handle: "R2",
          snapshot: snapshot(`neighbor:${current.recordRef}`),
          dependency: { kind: "record", recordRef: `neighbor:${current.recordRef}` },
        }],
        existingParents: [],
        maxSelectedChildren: 2,
      },
    });
    semantic.invokeOrganizerBatch = async (batch) => JSON.stringify({
      answers: batch.map((_, index) => ({
        question: `Q${index + 1}`,
        proposal: { operation: "no_change" },
      })),
    });
    semantic.applyProposal = async ({ claim: current }) => {
      events.push(`apply:${current.recordRef}`);
      return {
        status: "applied",
        operation: "no_change",
        replayed: false,
        usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 },
      };
    };

    const result = await runDurableHierarchySleep({
      work: workHarness(claims, events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });

    expect(events).toContain("apply:record:valid-checkpoint");
    expect(events).not.toContain("apply:record:stale-checkpoint");
    expect(result).toMatchObject({
      completed: 1,
      deferred: 1,
      usage: { modelCalls: 1 },
      failures: { authority_unavailable: 1 },
    });
  });

  test("a disabled owner parks only the dependent record and restoration rechecks its evidence", async () => {
    const events: string[] = [];
    const sent: string[] = [];
    const pauses: Parameters<DurableSleepWorkPort["pause"]>[0][] = [];
    const held = claim("record:held", "organization");
    const queue = [claim("record:before", "organization"), held, claim("record:after", "organization")];
    const { port } = workHarness(queue, events);
    port.pause = async (input) => { pauses.push(input); return { status: "accepted" }; };
    let enabled = false;
    const semantic = semanticHarness(events, mixedView(), undefined, async (item) => {
      sent.push(item.recordRef);
      return '{"operation":"no_change"}';
    });
    semantic.resolveOrganizerBatchFamily = async ({ claim: item }) => {
      if (item.recordRef === held.recordRef && !enabled) throw new DurableSleepSourceOwnerDisabledError();
      return "family";
    };
    const run = () => runDurableHierarchySleep({
      work: port, semantic, now: () => 1_000, budget: { hierarchy: hierarchyBudget, maxWorkItems: 5 },
    });
    expect(await run()).toMatchObject({ completed: 2, deferred: 0, paused: 1 });
    expect(pauses).toEqual([{ claim: held, waitingReason: "source_owner_disabled", nextAttemptAt: 86_401_000 }]);
    expect(sent).toEqual(["record:before", "record:after"]);
    enabled = true;
    queue.push(held);
    expect(await run()).toMatchObject({ completed: 1, deferred: 0, paused: 0 });
    expect(sent).toEqual(["record:before", "record:after", held.recordRef]);
  });

  test("only an unbound, unspent question may rebuild around an optional disabled input", async () => {
    const denied = { kind: "record", recordRef: "record:optional-disabled", observedProcessingGeneration: 2, terminalAuthorityLeafHandles: ["leaf"] } as const;
    const other = { ...denied, recordRef: "record:another-disabled" };
    for (const mode of ["fresh", "retained", "manual", "changed-record", "parent", "missing-plan", "second-denial"] as const) {
      const recordRef = mode === "changed-record" ? denied.recordRef : "record:enabled";
      const root = { ...denied, recordRef };
      const item = { ...claim(recordRef, "organization"), modelBatchFamilyKey: mode === "retained" ? "binding:old" : "fresh",
        ...(mode === "manual" ? { operatorAuthorizedAttempt: true as const } : {}) };
      const port = workHarness([item], []).port;
      const prompts: string[] = [];
      const proofs: string[][] = [];
      const loads: string[] = [];
      const semantic = semanticHarness([], mixedView(), undefined, async (_, prompt) => {
        prompts.push(prompt);
        return '{"operation":"no_change"}';
      });
      semantic.organizerCheckpoints = {
        ownsNarrowedQuestion: async () => true,
        read: async () => null,
        save: async () => undefined,
      };
      semantic.loadOrganizerView = async (_, _signal, omit) => {
        loads.push(omit?.recordRef ?? "full");
        const base = mixedView();
        const candidate = {handle: "C2", snapshot: snapshot(denied.recordRef), dependency: { kind: "record" as const, recordRef: denied.recordRef }};
        return { status: "ready", view: {...base, changed: { handle: "R1", snapshot: snapshot(recordRef) },
          candidates: [
            ...base.candidates,
            ...(omit ? [] : [candidate]),
            ...(mode === "second-denial" ? [{handle: "C3", snapshot: snapshot(other.recordRef), dependency: {kind: "record" as const, recordRef: other.recordRef}}] : []),
          ],
          existingParents: mode === "parent" ? [candidate] : [],
          applicationPlanToken: omit && mode === "missing-plan" ? "" : omit ? "narrow-token" : "full-token",
          modelExposureDependencies: [root, ...(omit ? [] : [denied]), ...(mode === "second-denial" ? [other] : [])] } };
      };
      semantic.resolveOrganizerBatchFamily = async ({modelExposureDependencies}) => {
        const refs = modelExposureDependencies?.map(d => d.kind === "record" ? d.recordRef : d.logicalSourceRef) ?? [];
        proofs.push(refs);
        if (refs.includes(denied.recordRef)) throw new DurableSleepSourceOwnerDisabledError(denied);
        if (refs.includes(other.recordRef)) throw new DurableSleepSourceOwnerDisabledError(other);
        return "new-family";
      };
      const result = await runDurableHierarchySleep({ work: port, semantic, budget: {hierarchy: hierarchyBudget,maxWorkItems: 1} });
      if (mode === "fresh") {
        expect(result.completed).toBe(1);
        expect(loads).toEqual(["full", denied.recordRef]);
        expect(proofs).toEqual([[recordRef, denied.recordRef], [recordRef]]);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).not.toContain(denied.recordRef);
      } else {
        expect(result.paused).toBe(1);
        expect(loads).toEqual(mode === "missing-plan" || mode === "second-denial" ? ["full", denied.recordRef] : ["full"]);
        if (mode === "second-denial") expect(proofs).toEqual([
          [recordRef, denied.recordRef, other.recordRef], [recordRef, other.recordRef],
        ]);
        expect(prompts).toHaveLength(0);
      }
    }
  });

  test.each(["disabled", "enabled", "changed input"] as const)(
    "a narrowed question retains its exact dispatch after interruption (%s)", async mode => {
      const root = { kind: "record", recordRef: "root", observedProcessingGeneration: 1, terminalAuthorityLeafHandles: ["room"] } as const;
      const denied = { ...root, recordRef: "excluded" };
      const keep = { ...root, recordRef: "kept" };
      const first = { ...claim(root.recordRef, "organization"), modelBatchFamilyKey: "fresh" };
      const queue: DurableSleepClaim[] = [first];
      const { port } = workHarness(queue, []);
      let receipt: DurableSleepClaim["narrowedOrganizerQuestion"];
      port.narrowedOrganizerQuestions!.prepare = (_item, value) => { receipt = value; };
      let retry = false;
      const dispatched: string[][] = [];
      const proofs: string[][] = [];
      const semantic = semanticHarness([]);
      semantic.organizerCheckpoints = {
        ownsNarrowedQuestion: async () => true,
        read: async () => null,
        save: async () => undefined,
      };
      semantic.loadOrganizerView = async (_, _signal, omit) => {
        const candidate = (d: typeof root | typeof denied | typeof keep) => ({
          handle: d === root ? "R1" : d === keep ? "C1" : "C2",
          snapshot: snapshot(d.recordRef),
          dependency: {kind: "record" as const, recordRef: d.recordRef},
        });
        const selected = retry && mode === "changed input" ? { ...keep, observedProcessingGeneration: 2 } : keep;
        return { status: "ready", view: {
          changed: candidate(root), candidates: [candidate(keep), ...(omit ? [] : [candidate(denied)])], existingParents: [],
          maxSelectedChildren: 2, applicationPlanToken: retry ? "newly-sealed-plan" : "plan",
          modelExposureDependencies: [root, selected, ...(omit ? [] : [denied])],
        } };
      };
      semantic.resolveOrganizerBatchFamily = async ({ modelExposureDependencies }) => {
        const ids = modelExposureDependencies!.map(d => d.kind === "record" ? d.recordRef : d.logicalSourceRef);
        proofs.push(ids);
        // The funding adapter must see the prepared receipt on the very first
        // narrowed compatibility check, before a payer has been persisted.
        if (!ids.includes(denied.recordRef)) expect(receipt).toBeDefined();
        if (ids.includes(denied.recordRef) && (!retry || mode === "disabled")) throw new DurableSleepSourceOwnerDisabledError(denied);
        return "payer";
      };
      semantic.invokeOrganizer = async (_, _prompt, _signal, dependencies) => {
        expect(receipt).toBeDefined();
        dispatched.push(dependencies!.map(d => d.kind === "record" ? d.recordRef : d.logicalSourceRef));
        if (!retry) throw new DurableSleepModelLaneUnavailableError(100, "exact_binding");
        return '{"operation":"no_change"}';
      };
      const run = () => runDurableHierarchySleep({work: port, semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 }});
      const firstRun = await run();
      expect(firstRun.paused).toBe(1);
      retry = true;
      queue.push({...first, leaseToken: "next", modelBatchFamilyKey: "binding:accepted", narrowedOrganizerQuestion: receipt!});
      const secondRun = await run();
      if (mode === "changed input") {
        expect(secondRun.deferred).toBe(1);
        expect(dispatched).toEqual([["kept", "root"]]);
      } else {
        expect(secondRun.completed).toBe(1);
        expect(proofs.at(-1)).toEqual(["root","kept"]);
        expect(dispatched).toEqual([["kept", "root"], ["kept", "root"]]);
      }
    },
  );

  test("revocation discovered on combined inputs rechecks siblings independently", async () => {
    const events: string[] = [];
    const claims = [claim("record:first", "organization"), claim("record:second", "organization")];
    const { port } = workHarness(claims, events);
    const pauses: Parameters<DurableSleepWorkPort["pause"]>[0][] = [];
    port.pause = async (input) => { pauses.push(input); return { status: "accepted" }; };
    const semantic = semanticHarness(events);
    semantic.invokeOrganizerBatch = async () => { throw new DurableSleepSourceOwnerDisabledError(); };
    const result = await runDurableHierarchySleep({
      work: port, semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });
    expect(result).toMatchObject({ completed: 0, paused: 2, deferred: 0 });
    expect(pauses.map(p => [p.waitingReason, p.retryAfterSchedulerDelay])).toEqual([
      ["authority", true], ["authority", true],
    ]);
  });

  test("partitions fresh and retained model-binding families before admission", async () => {
    const events: string[] = [];
    const claims = [
      { ...claim("record:fresh-a", "organization"), modelBatchFamilyKey: "fresh" },
      { ...claim("record:fresh-b", "organization"), modelBatchFamilyKey: "fresh" },
      { ...claim("record:family-a-1", "organization"), modelBatchFamilyKey: "binding:a" },
      { ...claim("record:family-a-2", "organization"), modelBatchFamilyKey: "binding:a" },
      { ...claim("record:family-b", "organization"), modelBatchFamilyKey: "binding:b" },
    ];
    const semantic = semanticHarness(events);
    const admissions: string[][] = [];
    semantic.loadOrganizerView = (current) => Promise.resolve({
      status: "ready",
      view: {
        ...mixedView(),
        changed: {
          handle: "C0",
          snapshot: snapshot(current.recordRef),
          dependency: { kind: "record", recordRef: current.recordRef },
        },
      },
    });
    semantic.invokeOrganizerBatch = (batchClaims) => {
      admissions.push(batchClaims.map((item) => item.recordRef));
      return Promise.resolve(JSON.stringify({
        answers: batchClaims.map((_, index) => ({
          question: `Q${index + 1}`,
          proposal: { operation: "no_change" },
        })),
      }));
    };

    const result = await runDurableHierarchySleep({
      work: workHarness(claims, events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 5 },
    });

    expect(admissions).toEqual([
      ["record:fresh-a", "record:fresh-b"],
      ["record:family-a-1", "record:family-a-2"],
      ["record:family-b"],
    ]);
    expect(result).toMatchObject({
      completed: 5,
      usage: { modelCalls: 3 },
      diagnostics: { modelBatches: 3, modelBatchItems: 5 },
    });
  });

  test("splits fresh organizer batches on current provider-admission affinity", async () => {
    const events: string[] = [];
    const claims = [
      claim("record:compatible-a", "organization"),
      claim("record:compatible-b", "organization"),
      claim("record:different-payer", "organization"),
    ];
    const semantic = semanticHarness(events);
    semantic.resolveOrganizerBatchFamily = async ({ claim: current }) =>
      current.recordRef === "record:different-payer" ? "payer:b" : "payer:a";
    semantic.loadOrganizerView = current => Promise.resolve({
      status: "ready",
      view: {
        ...mixedView(),
        changed: {
          handle: "C0",
          snapshot: snapshot(current.recordRef),
          dependency: { kind: "record", recordRef: current.recordRef },
        },
      },
    });
    const batches: string[][] = [];
    semantic.invokeOrganizerBatch = async batch => {
      batches.push(batch.map(item => item.recordRef));
      return JSON.stringify({
        answers: batch.map((_, index) => ({
          question: `Q${index + 1}`,
          proposal: { operation: "no_change" },
        })),
      });
    };

    const result = await runDurableHierarchySleep({
      work: workHarness(claims, events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 3 },
    });

    expect(batches).toEqual([
      ["record:compatible-a", "record:compatible-b"],
      ["record:different-payer"],
    ]);
    expect(result).toMatchObject({
      completed: 3,
      usage: { modelCalls: 2 },
    });
  });

  test("contains rejected retained dependency rewrites without blocking fresh work", async () => {
    const events: string[] = [];
    const retainedClaims = Array.from({ length: 3 }, (_, index) => ({
      ...claim(
        `record:retained-openai-${index + 1}`,
        "organization",
        1,
        "dependency_lost",
      ),
      modelBatchFamilyKey: `binding:openai-${index + 1}`,
    }));
    const freshClaims = Array.from({ length: 12 }, (_, index) => ({
      ...claim(`record:fresh-haiku-${index + 1}`, "organization"),
      modelBatchFamilyKey: "fresh",
    }));
    const work = workHarness([...retainedClaims, ...freshClaims], events);
    const pauses: Parameters<DurableSleepWorkPort["pause"]>[0][] = [];
    work.port.pause = async (pause) => {
      pauses.push(pause);
      return { status: "accepted" };
    };
    const semantic = semanticHarness(events);
    semantic.resolveDependencyLoss = async ({ claim: current }) => {
      if (!current.recordRef.startsWith("record:retained-openai-")) {
        return { status: "not_applicable" };
      }
      throw new DurableSleepModelLaneUnavailableError(
        90_000,
        "exact_binding",
      );
    };
    semantic.loadOrganizerView = (current) => Promise.resolve({
      status: "ready",
      view: {
        ...mixedView(),
        changed: {
          handle: "C0",
          snapshot: snapshot(current.recordRef),
          dependency: { kind: "record", recordRef: current.recordRef },
        },
      },
    });
    const admissions: string[][] = [];
    semantic.invokeOrganizerBatch = async (batchClaims) => {
      admissions.push(batchClaims.map((item) => item.recordRef));
      return JSON.stringify({
        answers: batchClaims.map((_, index) => ({
          question: `Q${index + 1}`,
          proposal: { operation: "no_change" },
        })),
      });
    };

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: {
        hierarchy: {
          ...hierarchyBudget,
          maxModelCalls: 4,
          maxVisitedRecords: 256,
          maxCreatedRecords: 8,
          maxTraversalWork: 256,
        },
        maxWorkItems: 16,
      },
      now: () => 10_000,
    });

    expect(admissions.map((batch) => batch.length)).toEqual([8, 4]);
    expect(admissions.flat()).toEqual(freshClaims.map((item) => item.recordRef));
    expect(pauses).toHaveLength(3);
    expect(pauses.every((pause) =>
      pause.waitingReason === "provider"
      && pause.nextAttemptAt === 100_000
      && pause.claim.recordRef.startsWith("record:retained-openai-")
    )).toBeTrue();
    expect(result).toMatchObject({
      claimed: 15,
      completed: 12,
      paused: 3,
      usage: { modelCalls: 2 },
      diagnostics: { modelBatches: 2, modelBatchItems: 12 },
    });
    expect(result.modelRetryAfterMilliseconds).toBeUndefined();
  });

  test("drains an exposure-limited family without mixing the next family", async () => {
    const events: string[] = [];
    const claims = [
      { ...claim("record:family-a-1", "organization"), modelBatchFamilyKey: "binding:a" },
      { ...claim("record:family-a-2", "organization"), modelBatchFamilyKey: "binding:a" },
      { ...claim("record:family-a-3", "organization"), modelBatchFamilyKey: "binding:a" },
      { ...claim("record:family-b", "organization"), modelBatchFamilyKey: "binding:b" },
    ];
    const work = workHarness(claims, events);
    const paused: string[] = [];
    work.port.pause = ({ claim: pausedClaim }) => {
      paused.push(pausedClaim.recordRef);
      return Promise.resolve({ status: "accepted" });
    };
    const semantic = semanticHarness(events);
    const admissions: string[][] = [];
    semantic.loadOrganizerView = (current) => Promise.resolve({
      status: "ready",
      view: {
        ...mixedView(),
        changed: {
          handle: "C0",
          snapshot: snapshot(current.recordRef),
          dependency: { kind: "record", recordRef: current.recordRef },
        },
        modelExposureBatchMaximum: 2,
        modelExposureDependencies: [{
          kind: "record",
          recordRef: current.recordRef,
          observedProcessingGeneration: 1,
          terminalAuthorityLeafHandles: [`leaf:${current.recordRef}`],
        }],
      },
    });
    semantic.invokeOrganizerBatch = (batchClaims) => {
      admissions.push(batchClaims.map((item) => item.recordRef));
      return Promise.resolve(JSON.stringify({
        answers: batchClaims.map((_, index) => ({
          question: `Q${index + 1}`,
          proposal: { operation: "no_change" },
        })),
      }));
    };

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: {
        hierarchy: { ...hierarchyBudget, maxModelCalls: 2 },
        maxWorkItems: 4,
      },
    });

    expect(admissions).toEqual([["record:family-a-1", "record:family-a-2"]]);
    expect(admissions.every((batch) => batch.every((recordRef) =>
      recordRef.includes("family-a")
    ))).toBe(true);
    expect(paused).toEqual(["record:family-a-3", "record:family-b"]);
    expect(result).toMatchObject({
      claimed: 4,
      completed: 2,
      paused: 2,
      usage: { modelCalls: 1 },
      diagnostics: { modelBatches: 1, modelBatchItems: 2 },
      budgetExhausted: true,
    });
  });

  test.each([true, false])("limits a manually recovered job to one provider attempt (batch %s)", async usesBatch => {
    const events: string[] = [];
    let calls = 0;
    const invalid = async () => { calls++; return "{}"; };
    const semantic = semanticHarness(events, mixedView(), undefined, invalid);
    if (usesBatch) semantic.invokeOrganizerBatch = invalid;
    const result = await runDurableHierarchySleep({
      work: workHarness([{ ...claim("record:manual", "organization"), operatorAuthorizedAttempt: true }], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });
    expect(calls).toBe(1);
    expect(result.failures.invalid_model_output).toBe(1);
  });

  test.each(["different namespace reads", "exposure limit", "cross-room Memory fences", "shared Memory fences"])("groups model calls within publication bounds for %s", async (reason) => {
    const events: string[] = [];
    const claims = [
      claim("record:a", "organization"),
      claim("record:b", "organization"),
    ];
    const semantic = semanticHarness(events);
    semantic.loadOrganizerView = (current) => Promise.resolve({
      status: "ready",
      view: {
        changed: {
          handle: "R1",
          snapshot: snapshot(current.recordRef),
          dependency: { kind: "record", recordRef: current.recordRef },
        },
        candidates: [{
          handle: "C1",
          snapshot: snapshot(`neighbor:${current.recordRef}`),
          dependency: {
            kind: "record",
            recordRef: `neighbor:${current.recordRef}`,
          },
        }],
        existingParents: [],
        maxSelectedChildren: 2,
        modelExposureBatchMaximum: reason === "exposure limit" ? 2 : 10,
        batchFencedMemoryRefs: reason === "cross-room Memory fences" ? ["common", current.recordRef] : ["one", "two"],
        batchCoordinates: new Map([["shared-record", reason === "different namespace reads"
          ? `namespace-for-${current.recordRef}` : "same-namespace"]]),
        modelExposureDependencies: [{
          kind: "record",
          recordRef: current.recordRef,
          observedProcessingGeneration: 1,
          terminalAuthorityLeafHandles: [`leaf:${current.recordRef}`],
        }, {
          kind: "record",
          recordRef: `neighbor:${current.recordRef}`,
          observedProcessingGeneration: 1,
          terminalAuthorityLeafHandles: [`leaf:neighbor:${current.recordRef}`],
        }],
      },
    });
    const batches: string[][] = [];
    semantic.invokeOrganizerBatch = async (batchClaims) => {
      batches.push(batchClaims.map((current) => current.recordRef));
      return JSON.stringify({
        answers: batchClaims.map((_, i) => ({ question: `Q${i + 1}`, proposal: { operation: "no_change" } })),
      });
    };

    const result = await runDurableHierarchySleep({
      work: workHarness(claims, events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });

    const expected = reason === "shared Memory fences" ? [["record:a", "record:b"]] : [["record:a"], ["record:b"]];
    expect(batches).toEqual(expected);
    expect(result).toMatchObject({
      completed: 2,
      usage: { modelCalls: expected.length },
      diagnostics: { modelBatches: expected.length, modelBatchItems: 2 },
    });
  });

  test("pauses a waiting Organizer grant while ready siblings share one model batch", async () => {
    const currentTime = 1_000;
    const retryAt = 1_500;
    const events: string[] = [];
    const claims = [
      claim("record:waiting", "organization"),
      claim("record:ready-a", "organization"),
      claim("record:ready-b", "organization"),
    ];
    const work = workHarness(claims, events).port;
    const pause = work.pause.bind(work);
    let scheduledRetryAt: number | undefined;
    work.pause = (input) => {
      scheduledRetryAt = input.nextAttemptAt;
      return pause(input);
    };
    const semantic = semanticHarness(events);
    semantic.openOrganizationAttempt = async (current) => ({
      async assertCurrent() {},
      async publish(publish) { return publish(); },
      async close(outcome) { events.push(`close:${current.recordRef}:${outcome}`); },
    });
    semantic.loadOrganizerView = (current) => current.recordRef === "record:waiting"
      ? Promise.resolve({ status: "waiting", retryAt })
      : Promise.resolve({
          status: "ready",
          view: {
            changed: {
              handle: "R1",
              snapshot: snapshot(current.recordRef),
              dependency: { kind: "record", recordRef: current.recordRef },
            },
            candidates: [{
              handle: "R2",
              snapshot: snapshot(`neighbor:${current.recordRef}`),
              dependency: {
                kind: "record",
                recordRef: `neighbor:${current.recordRef}`,
              },
            }],
            existingParents: [],
            maxSelectedChildren: 2,
          },
        });
    semantic.invokeOrganizerBatch = async (batchClaims) => {
      events.push(`batch:${batchClaims.map((current) => current.recordRef).join(",")}`);
      return JSON.stringify({ answers: batchClaims.map((_, index) => ({
        question: `Q${index + 1}`,
        proposal: { operation: "no_change" },
      })) });
    };

    const result = await runDurableHierarchySleep({
      work,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 3 },
      now: () => currentTime,
    });

    expect(scheduledRetryAt).toBe(retryAt);
    expect(events).toContain("batch:record:ready-a,record:ready-b");
    expect(events).toContain("close:record:waiting:unavailable");
    expect(result).toMatchObject({
      claimed: 3,
      paused: 1,
      completed: 2,
      deferred: 0,
      usage: { modelCalls: 1 },
      diagnostics: { modelBatches: 1, modelBatchItems: 2 },
    });
  });

  test("rejects a malformed Organizer grant retry timestamp", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.loadOrganizerView = async () => ({ status: "waiting", retryAt: 1_000 });

    const result = await runDurableHierarchySleep({
      work: workHarness([claim("record:waiting", "organization")], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
      now: () => 1_000,
    });

    expect(events).toContain("defer:unexpected_failure");
    expect(result).toMatchObject({
      paused: 0,
      deferred: 1,
      failures: { unexpected_failure: 1 },
    });
  });

  test("reschedules a later answer whose inspected topology changed earlier in the batch", async () => {
    const events: string[] = [];
    const claims = [
      claim("record:a", "organization"),
      claim("record:b", "organization"),
    ];
    const viewFor = (recordRef: string): DurableSleepOrganizerView => ({
      changed: {
        handle: "R1",
        snapshot: snapshot(recordRef),
        dependency: { kind: "record", recordRef },
      },
      candidates: [{
        handle: "R2",
        snapshot: snapshot("record:shared-neighbor"),
        dependency: { kind: "record", recordRef: "record:shared-neighbor" },
      }],
      existingParents: [],
      maxSelectedChildren: 2,
    });
    const semantic = semanticHarness(events);
    semantic.loadOrganizerView = (loadedClaim) => Promise.resolve({
      status: "ready",
      view: viewFor(loadedClaim.recordRef),
    });
    semantic.invokeOrganizerBatch = () => Promise.resolve(JSON.stringify({
      answers: ["Q1", "Q2"].map((question) => ({
        question,
        proposal: {
          operation: "create_parent",
          statement: "Shared evidence forms a useful parent.",
          childRecordRefs: ["R1", "R2"],
        },
      })),
    }));
    semantic.applyProposal = ({ claim: appliedClaim }) => {
      events.push(`apply:${appliedClaim.recordRef}`);
      return Promise.resolve({
        status: "applied",
        operation: "create_parent",
        replayed: false,
        usage: { modelCalls: 0, visitedRecords: 2, createdRecords: 1, traversalWork: 2 },
        changedRecord: {
          logicalObjectRef: "logical:parent",
          generation: 1,
          recordRef: "record:parent",
        },
      });
    };

    const result = await runDurableHierarchySleep({
      work: workHarness(claims, events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });

    expect(events.filter((event) => event.startsWith("apply:"))).toEqual([
      "apply:record:a",
    ]);
    expect(events).toContain("pause");
    expect(result).toMatchObject({
      completed: 1,
      paused: 1,
      diagnostics: { modelBatches: 1, modelBatchItems: 2, batchStaleRescheduled: 1 },
    });
  });

  test("isolates a still-invalid repaired answer from its valid batch sibling", async () => {
    const events: string[] = [];
    const claims = [
      claim("record:valid", "organization"),
      claim("record:invalid", "organization"),
    ];
    const semantic = semanticHarness(events);
    semantic.loadOrganizerView = (loadedClaim) => Promise.resolve({
      status: "ready",
      view: {
        changed: {
          handle: "R1",
          snapshot: snapshot(loadedClaim.recordRef),
          dependency: { kind: "record", recordRef: loadedClaim.recordRef },
        },
        candidates: [{
          handle: "R2",
          snapshot: snapshot(`neighbor:${loadedClaim.recordRef}`),
          dependency: {
            kind: "record",
            recordRef: `neighbor:${loadedClaim.recordRef}`,
          },
        }],
        existingParents: [],
        maxSelectedChildren: 2,
      },
    });
    let calls = 0;
    semantic.invokeOrganizerBatch = () => {
      calls += 1;
      return Promise.resolve(calls === 1
        ? JSON.stringify({
            answers: [
              { question: "Q1", proposal: { operation: "no_change" } },
              {
                question: "Q2",
                proposal: {
                  operation: "create_parent",
                  statement: "Invalid hidden dependency.",
                  childRecordRefs: ["R1", "HIDDEN"],
                },
              },
            ],
          })
        : JSON.stringify({
            answers: [{
              question: "Q1",
              proposal: {
                operation: "create_parent",
                statement: "Still invalid.",
                childRecordRefs: ["R1", "HIDDEN"],
              },
            }],
          }));
    };
    semantic.applyProposal = ({ claim: appliedClaim }) => {
      events.push(`apply:${appliedClaim.recordRef}`);
      return Promise.resolve({
        status: "applied",
        operation: "no_change",
        replayed: false,
        usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 },
      });
    };

    const result = await runDurableHierarchySleep({
      work: workHarness(claims, events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });

    expect(calls).toBe(2);
    expect(events.filter((event) => event.startsWith("apply:"))).toEqual([
      "apply:record:valid",
    ]);
    expect(events).toContain("defer:invalid_model_output");
    expect(result).toMatchObject({
      completed: 1,
      deferred: 1,
      usage: { modelCalls: 2 },
      failures: { invalid_model_output: 1 },
    });
  });

  test("repairs parent conflicts before authority, projection, or model work", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.resolveParentConflict = () => {
      events.push("repair-parent-conflict");
      return Promise.resolve({
        status: "applied",
        retiredParents: 2,
        requeuedRecords: 3,
      });
    };
    const result = await runDurableHierarchySleep({
      work: workHarness([
        claim("record:conflicted", "authority_projection", 4, "parent_conflict"),
      ], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual([
      "claim:record:conflicted",
      "repair-parent-conflict",
    ]);
    expect(result).toMatchObject({
      claimed: 1,
      completed: 0,
      superseded: 1,
      operations: { resolve_parent: 1 },
      usage: { modelCalls: 0 },
    });
  });

  test("defers a bounded parent-conflict repair without entering the model", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.resolveParentConflict = () => Promise.resolve({
      status: "unavailable",
      failureCode: "candidate_unavailable",
      failureDetail: "parent_conflict_capacity_exceeded",
    });
    const result = await runDurableHierarchySleep({
      work: workHarness([
        claim("record:oversized", "organization", 2, "parent_conflict"),
      ], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual([
      "claim:record:oversized",
      "defer:candidate_unavailable",
    ]);
    expect(result.failureDetails).toEqual({
      parent_conflict_capacity_exceeded: 1,
    });
    expect(result.usage.modelCalls).toBe(0);
  });

  test("completes an obsolete parent conflict without semantic latency attribution", async () => {
    const events: string[] = [];
    const result = await runDurableHierarchySleep({
      work: workHarness([
        claim("record:obsolete-conflict", "authority_projection", 3, "parent_conflict"),
      ], events).port,
      semantic: semanticHarness(events),
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual([
      "claim:record:obsolete-conflict",
      "complete",
    ]);
    expect(result).toMatchObject({
      claimed: 1,
      completed: 1,
      operations: { no_change: 1 },
      usage: { modelCalls: 0 },
      completedItemLatencies: [],
    });
  });

  test("uses one bounded exponential quarantine recovery policy", () => {
    expect(durableSleepQuarantineRecoveryDelayMilliseconds(1)).toBe(
      DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1.initialDelayMilliseconds,
    );
    expect(durableSleepQuarantineRecoveryDelayMilliseconds(2)).toBe(
      DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1.initialDelayMilliseconds * 4,
    );
    expect(durableSleepQuarantineRecoveryDelayMilliseconds(20)).toBe(
      DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_V1.maximumDelayMilliseconds,
    );
    expect(() => durableSleepQuarantineRecoveryDelayMilliseconds(0)).toThrow();
  });

  test("reports same-generation quarantine recovery without changing semantics", async () => {
    const events: string[] = [];
    const recovered = {
      ...claim("record:recovered"),
      recoveredFromQuarantine: true,
    };
    const result = await runDurableHierarchySleep({
      work: workHarness([recovered], events).port,
      semantic: semanticHarness(events),
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });
    expect(result).toMatchObject({ claimed: 1, recovered: 1, checkpointed: 1 });
  });

  test("orders authority before payload projection and partitions Memory provenance", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:changed"),
      claim("record:changed", "search_projection"),
      claim("record:changed", "organization"),
    ], events);
    let applied: Parameters<DurableSleepSemanticPort["applyProposal"]>[0] | undefined;
    const semantic = semanticHarness(events, mixedView(), (input) => {
      events.push("apply");
      applied = input;
      const result: DurableSleepApplyResult = {
        status: "applied",
        operation: "create_parent",
        replayed: false,
        usage: {
          modelCalls: 0,
          visitedRecords: 2,
          createdRecords: 1,
          traversalWork: 2,
        },
        changedRecord: {
          logicalObjectRef: "logical:parent",
          generation: 0,
          recordRef: "record:parent",
        },
      };
      return Promise.resolve(result);
    }, () => {
      events.push("model");
      return Promise.resolve(JSON.stringify({
        operation: "create_parent",
        statement: "The observation and authored preference support the decision.",
        childRecordRefs: ["C0", "M1"],
      }));
    });
    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 4 },
    });

    expect(events).toEqual([
      "claim:record:changed",
      "authority",
      "checkpoint:authority_projection",
      "claim:record:changed",
      "projection",
      "checkpoint:search_projection",
      "claim:record:changed",
      "view",
      "model",
      "apply",
      "complete",
    ]);
    expect(applied?.proposal).toEqual({
      operation: "create_parent",
      statement: "The observation and authored preference support the decision.",
      childRecordRefs: ["record:changed"],
      sourceDependencies: [{
        sourceKind: "memory/v1",
        logicalSourceRef: "memory:logical",
        observedRevision: "revision:2",
        observedContentFingerprint: "fingerprint:2",
        terminalAuthorityLeafHandle: "authority:room",
        authorityBearing: true,
      }],
    });
    expect(JSON.stringify(applied?.proposal)).not.toContain("memory-id-never-a-child");
    expect(work.enqueued).toEqual([]);
    expect(result).toMatchObject({
      claimed: 3,
      checkpointed: 2,
      completed: 1,
      deferred: 0,
      operations: { create_parent: 1 },
    });
  });

  test("rebuilds a publication-stale view without charging a failed attempt", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events, mixedView(), () =>
      Promise.resolve({
        status: "stale",
        failureDetail: "publication_child_parent_changed",
      }), () => Promise.resolve(JSON.stringify({
        operation: "create_parent",
        statement: "The changed evidence belongs with this preference.",
        childRecordRefs: ["C0", "M1"],
      })));
    const result = await runDurableHierarchySleep({
      work: workHarness([
        claim("record:changed", "organization"),
      ], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual([
      "claim:record:changed",
      "view",
      "pause",
    ]);
    expect(result).toMatchObject({
      claimed: 1,
      paused: 1,
      completed: 0,
      deferred: 0,
      failures: {},
      failureDetails: { publication_child_parent_changed: 1 },
      diagnostics: { batchStaleRescheduled: 1 },
    });
  });

  test("decomposes one completed generation across its three durable claims", async () => {
    const events: string[] = [];
    const timedClaim = (
      stage: DurableSleepClaim["stage"],
      claimedAtEpochMs: number,
    ): DurableSleepClaim => ({
      ...claim("record:timed", stage),
      timing: {
        admittedAtEpochMs: 0,
        firstClaimedAtEpochMs: 50,
        claimedAtEpochMs,
        claimStoreElapsedMs: 2,
      },
    });
    const work = workHarness([
      timedClaim("authority_projection", 50),
      timedClaim("search_projection", 150),
      timedClaim("organization", 250),
    ], events);
    work.port.checkpoint = () => Promise.resolve({
      status: "accepted",
      timing: { completedAtEpochMs: 0, mutationElapsedMs: 3 },
    });
    work.port.complete = () => Promise.resolve({
      status: "accepted",
      timing: { completedAtEpochMs: 520, mutationElapsedMs: 4 },
    });
    const moments = [
      100, 110, 200, 220, 300, 330, 400, 405, 455, 460, 465, 470, 480, 510,
    ];

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic: semanticHarness(events),
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 3 },
      now: () => moments.shift() ?? 500,
    });

    const completedSample = result.completedItemLatencies[0]!;
    expect(completedSample.promptCodePoints).toBeGreaterThan(0);
    expect({ ...completedSample, promptCodePoints: 0 }).toEqual({
      lane: "same_room",
      queueElapsedMs: 50,
      claimStoreElapsedMs: 12,
      authorityElapsedMs: 10,
      searchProjectionElapsedMs: 20,
      sameRoomCandidateElapsedMs: 30,
      crossRoomCandidateElapsedMs: 0,
      selectedOpenElapsedMs: 0,
      promptConstructionElapsedMs: 5,
      promptInputCount: 2,
      promptCodePoints: 0,
      modelElapsedMs: 50,
      modelAttempts: 1,
      modelRepairs: 0,
      modelFailures: 0,
      proposalValidationElapsedMs: 10,
      publicationPlanningElapsedMs: 0,
      finalAuthorityElapsedMs: 0,
      productPublicationElapsedMs: 30,
      completionElapsedMs: 4,
      recursiveAdmissionElapsedMs: 0,
      endToEndElapsedMs: 520,
    });
  });

  test("keeps exact end-to-end timing after restart without inventing prior stage timings", async () => {
    const events: string[] = [];
    const restartedClaim: DurableSleepClaim = {
      ...claim("record:restarted", "organization"),
      timing: {
        admittedAtEpochMs: 100,
        firstClaimedAtEpochMs: 150,
        claimedAtEpochMs: 400,
        claimStoreElapsedMs: 3,
      },
    };
    const work = workHarness([restartedClaim], events);
    work.port.complete = () => Promise.resolve({
      status: "accepted",
      timing: { completedAtEpochMs: 600, mutationElapsedMs: 4 },
    });

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic: semanticHarness(events),
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(result.completedItemLatencies).toMatchObject([{
      lane: "same_room",
      queueElapsedMs: 50,
      authorityElapsedMs: null,
      searchProjectionElapsedMs: null,
      endToEndElapsedMs: 500,
    }]);
  });

  test("round-trips the bridge-owned application plan token into publication", async () => {
    const events: string[] = [];
    let applied: Parameters<DurableSleepSemanticPort["applyProposal"]>[0] | undefined;
    const semantic = semanticHarness(
      events,
      { ...mixedView(), applicationPlanToken: "opaque-plan-v1" },
      (input) => {
        applied = input;
        return Promise.resolve({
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
      },
      () => Promise.resolve(JSON.stringify({
        operation: "create_parent",
        statement: "The selected evidence supports one useful parent.",
        childRecordRefs: ["C0", "M1"],
      })),
    );

    await runDurableHierarchySleep({
      work: workHarness([claim("record:planned", "organization")], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(applied?.applicationPlanToken).toBe("opaque-plan-v1");
  });

  test("resumes from an organization checkpoint without repeating projections", async () => {
    const events: string[] = [];
    const work = workHarness([claim("record:resume", "organization")], events);
    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic: semanticHarness(events),
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });
    expect(events).toEqual(["claim:record:resume", "view", "complete"]);
    expect(result.completed).toBe(1);
    expect(result.operations.no_change).toBe(1);
  });

  test("completes an already-covered Record without invoking or publishing", async () => {
    const events: string[] = [];
    const view = mixedView();
    const coveredView: DurableSleepOrganizerView = {
      ...view,
      existingParents: [{
        handle: "P1",
        snapshot: {
          ...snapshot("record:parent"),
          childRecordRefs: [view.changed.snapshot.recordRef],
          structuralHeight: 1,
        },
        dependency: { kind: "record", recordRef: "record:parent" },
      }],
    };
    const semantic = semanticHarness(events, coveredView);
    semantic.invokeOrganizer = () => {
      throw new Error("covered evidence must not invoke the model");
    };
    semantic.applyProposal = () => {
      throw new Error("covered evidence must not enter publication");
    };
    const result = await runDurableHierarchySleep({
      work: workHarness([claim("record:changed", "organization")], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual(["claim:record:changed", "view", "complete"]);
    expect(result).toMatchObject({
      completed: 1,
      operations: { no_change: 1 },
      usage: { modelCalls: 0 },
      diagnostics: { deterministicNoChanges: 1, modelAttempts: 0 },
    });
  });

  test("does not invoke the model when filtering leaves no legal operation", async () => {
    const events: string[] = [];
    const emptyView: DurableSleepOrganizerView = {
      ...mixedView(),
      candidates: [],
      existingParents: [],
    };
    const semantic = semanticHarness(events, emptyView);
    semantic.invokeOrganizer = () => {
      throw new Error("an impossible view must not invoke the model");
    };
    semantic.applyProposal = () => {
      throw new Error("an impossible view must not publish");
    };

    const result = await runDurableHierarchySleep({
      work: workHarness([claim("record:isolated", "organization")], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual([
      "claim:record:isolated",
      "view",
      "complete",
    ]);
    expect(result).toMatchObject({
      completed: 1,
      operations: { no_change: 1 },
      diagnostics: { modelAttempts: 0, deterministicNoChanges: 1 },
    });
  });

  test("fails open to the model when an existing parent can accept the changed Record", async () => {
    const events: string[] = [];
    const parent = {
      handle: "P1",
      snapshot: snapshot("record:parent"),
      dependency: { kind: "record" as const, recordRef: "record:parent" },
    };
    const extendableView: DurableSleepOrganizerView = {
      ...mixedView(),
      candidates: [],
      existingParents: [parent],
    };
    const result = await runDurableHierarchySleep({
      work: workHarness([claim("record:extension", "organization")], events).port,
      semantic: semanticHarness(events, extendableView),
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual([
      "claim:record:extension",
      "view",
      "complete",
    ]);
    expect(result).toMatchObject({
      completed: 1,
      diagnostics: { modelAttempts: 1, deterministicNoChanges: 0 },
    });
  });

  test("accepts a deterministic publication contraction as no-change", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(
      events,
      mixedView(),
      () => Promise.resolve({
        status: "applied",
        operation: "no_change",
        replayed: false,
        usage: {
          modelCalls: 0,
          visitedRecords: 2,
          createdRecords: 0,
          traversalWork: 2,
        },
      }),
      () => Promise.resolve(JSON.stringify({
        operation: "create_parent",
        statement: "The evidence appears related but has an overlapping closure.",
        childRecordRefs: ["C0", "M1"],
      })),
    );
    const result = await runDurableHierarchySleep({
      work: workHarness([
        claim("record:overlap", "organization", 1, "scheduled_review"),
      ], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual(["claim:record:overlap", "view", "complete"]);
    expect(result).toMatchObject({
      completed: 1,
      deferred: 0,
      operations: { no_change: 1, create_parent: 0 },
      failures: {},
      diagnostics: { deterministicNoChanges: 1 },
    });
  });

  test("reports a post-model empty-audience contraction without retry", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(
      events,
      mixedView(),
      () => Promise.resolve({
        status: "applied",
        operation: "no_change",
        replayed: false,
        terminalOutcome: "no_effective_audience",
        usage: {
          modelCalls: 0,
          visitedRecords: 2,
          createdRecords: 0,
          traversalWork: 2,
        },
      }),
      () => Promise.resolve(JSON.stringify({
        operation: "create_parent",
        statement: "The selected evidence no longer has a shared audience.",
        childRecordRefs: ["C0", "M1"],
      })),
    );
    const result = await runDurableHierarchySleep({
      work: workHarness([claim("record:empty-audience", "organization")], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(result).toMatchObject({
      completed: 1,
      deferred: 0,
      quarantined: 0,
      operations: { no_change: 1 },
      terminalOutcomes: { no_effective_audience: 1 },
    });
  });

  test("completes obsolete organization work without invoking the model", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.loadOrganizerView = () => {
      events.push("view:obsolete");
      return Promise.resolve({
        status: "no_change",
        reason: "record_lifecycle_obsolete",
      });
    };
    semantic.invokeOrganizer = () => {
      throw new Error("obsolete work must not invoke the model");
    };
    semantic.applyProposal = () => {
      throw new Error("obsolete work must not publish");
    };

    const result = await runDurableHierarchySleep({
      work: workHarness([claim("record:obsolete", "organization")], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual(["claim:record:obsolete", "view:obsolete", "complete"]);
    expect(result).toMatchObject({
      completed: 1,
      deferred: 0,
      operations: { no_change: 1 },
      terminalOutcomes: { record_lifecycle_obsolete: 1 },
      diagnostics: { deterministicNoChanges: 1, modelAttempts: 0 },
    });
  });

  for (const reason of [
    "unsupported_authority_shape",
    "no_effective_audience",
    "protected_execution_unavailable",
  ] as const) {
    test(`completes terminal ${reason} without model, publication, or retry`, async () => {
      const events: string[] = [];
      const semantic = semanticHarness(events);
      semantic.loadOrganizerView = () => {
        events.push(`view:${reason}`);
        return Promise.resolve({ status: "no_change", reason });
      };
      semantic.invokeOrganizer = () => {
        throw new Error("terminal work must not invoke the model");
      };
      semantic.applyProposal = () => {
        throw new Error("terminal work must not publish");
      };

      const result = await runDurableHierarchySleep({
        work: workHarness([claim(`record:${reason}`, "organization")], events).port,
        semantic,
        budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
      });

      expect(events).toEqual([
        `claim:record:${reason}`,
        `view:${reason}`,
        "complete",
      ]);
      expect(result).toMatchObject({
        completed: 1,
        deferred: 0,
        quarantined: 0,
        terminalOutcomes: { [reason]: 1 },
        diagnostics: { modelAttempts: 0 },
      });
    });
  }

  test("retains only a fixed content-free detail for retry diagnostics", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.loadOrganizerView = () => {
      events.push("view:stale-projection");
      return Promise.resolve({
        status: "unavailable",
        failureCode: "projection_unavailable",
        failureDetail: "candidate_projection_stale",
      });
    };

    const result = await runDurableHierarchySleep({
      work: workHarness([claim("record:stale", "organization")], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual([
      "claim:record:stale",
      "view:stale-projection",
      "defer:projection_unavailable",
    ]);
    expect(result.failures).toEqual({ projection_unavailable: 1 });
    expect(result.failureDetails).toEqual({ candidate_projection_stale: 1 });
  });

  test("charges a provider attempt without poisoning the Record and continues cheap work", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:timeout", "organization"),
      claim("record:prepared", "authority_projection"),
    ], events);
    const maximumStages: DurableSleepClaim["stage"][] = [];
    const originalClaimNext = work.port.claimNext;
    work.port.claimNext = (signal, options) => {
      maximumStages.push(options?.maximumStage ?? "organization");
      return originalClaimNext(signal, options);
    };
    const moments = [0, 7, 7, 27, 27, 27, 32];
    const semantic = semanticHarness(events, mixedView(), undefined, () =>
      Promise.reject(new DurableSleepModelLaneUnavailableError(90_000)));
    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: {
        hierarchy: { ...hierarchyBudget, maxModelCalls: 2 },
        maxWorkItems: 2,
      },
      now: () => moments.shift() ?? 32,
    });

    expect(maximumStages).toEqual(["organization", "search_projection"]);
    expect(events).toEqual([
      "claim:record:timeout",
      "view",
      "pause",
      "claim:record:prepared",
      "authority",
      "checkpoint:authority_projection",
    ]);
    expect(result).toMatchObject({
      completed: 0,
      checkpointed: 1,
      deferred: 0,
      paused: 1,
      modelRetryAfterMilliseconds: 90_000,
      usage: { modelCalls: 1 },
      diagnostics: {
        candidateElapsedMs: 7,
        modelElapsedMs: 20,
        authorityElapsedMs: 5,
        modelAttempts: 1,
        modelFailures: 1,
      },
      failures: {},
    });
  });

  test("completes an outcome-unknown provider attempt without replaying its generation", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events, mixedView(), undefined, () =>
      Promise.reject(new DurableSleepProviderOutcomeUnknownError()));

    const result = await runDurableHierarchySleep({
      work: workHarness([claim("record:outcome-unknown", "organization")], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual([
      "claim:record:outcome-unknown",
      "view",
      "complete",
    ]);
    expect(result).toMatchObject({
      completed: 1,
      deferred: 0,
      paused: 0,
      quarantined: 0,
      terminalOutcomes: { provider_outcome_unknown: 1 },
      usage: { modelCalls: 1 },
      diagnostics: { modelAttempts: 1, modelFailures: 1 },
    });
  });

  test("excludes model-bearing claims throughout an active lane cooldown", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:prepared", "authority_projection"),
    ], events);
    const maximumStages: DurableSleepClaim["stage"][] = [];
    const originalClaimNext = work.port.claimNext;
    work.port.claimNext = (signal, options) => {
      maximumStages.push(options?.maximumStage ?? "organization");
      return originalClaimNext(signal, options);
    };
    const semantic = semanticHarness(events);
    semantic.modelLaneReadiness = () => Promise.resolve({
      status: "cooldown",
      retryAfterMilliseconds: 45_000,
    });

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });

    expect(maximumStages).toEqual(["search_projection", "search_projection"]);
    expect(events).toEqual([
      "claim:record:prepared",
      "authority",
      "checkpoint:authority_projection",
    ]);
    expect(result).toMatchObject({
      claimed: 1,
      checkpointed: 1,
      modelRetryAfterMilliseconds: 45_000,
      usage: { modelCalls: 0 },
    });
  });

  test("authority-only admission skips model readiness and fences a buggy higher-stage claim", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.modelLaneReadiness = () => {
      events.push("model-lane");
      return Promise.resolve({ status: "ready" });
    };
    semantic.resolveDependencyLoss = () => {
      events.push("dependency-loss");
      return Promise.resolve({ status: "not_applicable" });
    };
    semantic.invokeOrganizer = () => {
      events.push("model");
      return Promise.resolve('{"operation":"no_change"}');
    };
    semantic.applyProposal = () => {
      events.push("publication");
      return Promise.resolve({
        status: "unavailable",
        failureCode: "publication_unavailable",
      });
    };
    const requestedStages: DurableSleepClaim["stage"][] = [];
    const work = workHarness([
      claim("record:authority", "authority_projection"),
      claim("record:buggy", "search_projection"),
    ], events);
    const originalClaimNext = work.port.claimNext;
    work.port.claimNext = (signal, options) => {
      requestedStages.push(options?.maximumStage ?? "organization");
      return originalClaimNext(signal, options);
    };

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
      stageAdmission: { maximumStage: "authority_projection" },
    });

    expect(requestedStages).toEqual([
      "authority_projection",
      "authority_projection",
    ]);
    expect(events).toEqual([
      "claim:record:authority",
      "authority",
      "checkpoint:authority_projection",
      "claim:record:buggy",
      "pause",
    ]);
    expect(result).toMatchObject({
      claimed: 2,
      checkpointed: 1,
      paused: 1,
      failures: {},
      usage: { modelCalls: 0 },
    });
  });

  test("honors each claimed cohort ceiling before any later semantic stage", async () => {
    const events: string[] = [];
    const claims = [
      {
        claim: claim("record:protected", "authority_projection"),
        executionRepresentation: "protected" as const,
        maximumStage: "authority_projection" as const,
      },
      {
        claim: claim("record:ordinary", "search_projection"),
        executionRepresentation: "ordinary" as const,
        maximumStage: "search_projection" as const,
      },
    ];
    const work = workHarness([], events).port;
    work.claimNext = () => {
      const next = claims.shift();
      return Promise.resolve(next === undefined
        ? { status: "empty" as const }
        : { status: "claimed" as const, ...next });
    };
    const semantic = semanticHarness(events);
    semantic.invokeOrganizer = () => {
      events.push("model");
      return Promise.resolve('{"operation":"no_change"}');
    };

    const result = await runDurableHierarchySleep({
      work,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });

    expect(events).toEqual([
      "authority",
      "checkpoint:authority_projection",
      "projection",
      "checkpoint:search_projection",
    ]);
    expect(events).not.toContain("model");
    expect(result).toMatchObject({ claimed: 2, checkpointed: 2 });
  });

  test("fails closed when a claimed protected cohort is already past authority", async () => {
    const events: string[] = [];
    const work = workHarness([], events).port;
    let returned = false;
    work.claimNext = () => {
      if (returned) return Promise.resolve({ status: "empty" as const });
      returned = true;
      return Promise.resolve({
        status: "claimed" as const,
        claim: claim("record:protected", "search_projection"),
        executionRepresentation: "protected" as const,
        maximumStage: "authority_projection" as const,
      });
    };

    const result = await runDurableHierarchySleep({
      work,
      semantic: semanticHarness(events),
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual(["pause"]);
    expect(result).toMatchObject({ claimed: 1, paused: 1, checkpointed: 0 });
  });

  test("does not run parent lifecycle repair for a protected authority cohort", async () => {
    const events: string[] = [];
    const work = workHarness([], events).port;
    let returned = false;
    work.claimNext = () => {
      if (returned) return Promise.resolve({ status: "empty" as const });
      returned = true;
      return Promise.resolve({
        status: "claimed" as const,
        claim: claim(
          "record:protected-conflict",
          "authority_projection",
          2,
          "parent_conflict",
        ),
        executionRepresentation: "protected" as const,
        maximumStage: "authority_projection" as const,
      });
    };
    const semantic = semanticHarness(events);
    semantic.resolveParentConflict = () => {
      events.push("repair-parent-conflict");
      return Promise.resolve({ status: "not_applicable" });
    };

    const result = await runDurableHierarchySleep({
      work,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(events).toEqual(["pause"]);
    expect(result).toMatchObject({ claimed: 1, paused: 1, completed: 0 });
  });

  test("completes a fixed-corpus scheduled review without creating more work", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:stable-parent", "organization", 1, "scheduled_review"),
    ], events);
    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic: semanticHarness(events),
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });
    expect(events).toEqual([
      "claim:record:stable-parent",
      "view",
      "complete",
    ]);
    expect(work.enqueued).toEqual([]);
    expect(result).toMatchObject({
      completed: 1,
      operations: { no_change: 1 },
    });
  });

  test("isolates one failed claim and continues with later due work", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:broken"),
      claim("record:healthy", "organization"),
    ], events);
    const semantic = semanticHarness(events);
    semantic.ensureAuthority = () => {
      events.push("authority:throw");
      throw new Error("provider body that must never be surfaced");
    };
    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    });
    expect(events).toEqual([
      "claim:record:broken",
      "authority:throw",
      "defer:unexpected_failure",
      "claim:record:healthy",
      "view",
      "complete",
    ]);
    expect(result).toMatchObject({ claimed: 2, completed: 1, deferred: 1 });
    expect(result.failures).toEqual({ unexpected_failure: 1 });
    expect(result.failureDetails).toEqual({
      unexpected_authority_stage_failure: 1,
    });
    expect(JSON.stringify(result)).not.toContain("provider body");
  });

  test("attributes a thrown application to publication without exposing its error", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events, mixedView(), () => {
      throw new Error("sensitive publication detail");
    });
    const result = await runDurableHierarchySleep({
      work: workHarness([claim("record:publication", "organization")], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(result.failures).toEqual({ unexpected_failure: 1 });
    expect(result.failureDetails).toEqual({
      unexpected_publication_stage_failure: 1,
    });
    expect(JSON.stringify(result)).not.toContain("sensitive publication detail");
  });

  test("never retries the same Record twice inside one external poll", async () => {
    const events: string[] = [];
    const repeated = claim("record:slow", "organization");
    const work = workHarness([repeated, repeated], events);
    let modelCalls = 0;
    const semantic = semanticHarness(events, mixedView(), undefined, () => {
      modelCalls += 1;
      return Promise.resolve("not-json");
    });

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 4 },
    });

    expect(modelCalls).toBe(2);
    expect(events).toEqual([
      "claim:record:slow",
      "view",
      "defer:invalid_model_output",
      "claim:record:slow",
      "pause",
    ]);
    expect(result).toMatchObject({
      claimed: 2,
      deferred: 1,
      paused: 1,
      budgetExhausted: true,
    });
  });

  test("continues cheap projection work after the model-call reserve is exhausted", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:organized", "organization"),
      claim("record:prepared", "authority_projection"),
    ], events);
    const maximumStages: DurableSleepClaim["stage"][] = [];
    const originalClaimNext = work.port.claimNext;
    work.port.claimNext = (signal, options) => {
      maximumStages.push(options?.maximumStage ?? "organization");
      return originalClaimNext(signal, options);
    };

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic: semanticHarness(events),
      budget: {
        hierarchy: { ...hierarchyBudget, maxModelCalls: 2 },
        maxWorkItems: 2,
      },
    });

    expect(maximumStages).toEqual(["organization", "search_projection"]);
    expect(events).toEqual([
      "claim:record:organized",
      "view",
      "complete",
      "claim:record:prepared",
      "authority",
      "checkpoint:authority_projection",
    ]);
    expect(result).toMatchObject({ claimed: 2, completed: 1, checkpointed: 1 });
  });

  test("pauses a claim without charging failure when remaining work budget is too small", async () => {
    const events: string[] = [];
    const work = workHarness([claim("record:large", "organization")], events);
    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic: semanticHarness(events),
      budget: {
        hierarchy: { ...hierarchyBudget, maxVisitedRecords: 2 },
        maxWorkItems: 2,
      },
    });
    expect(events).toEqual(["claim:record:large", "view", "pause"]);
    expect(result).toMatchObject({
      completed: 0,
      deferred: 0,
      paused: 1,
      budgetExhausted: true,
      failures: {},
    });
  });

  test("preserves recursive work when completion loses to a newer generation", async () => {
    const events: string[] = [];
    const work = workHarness([claim("record:changed", "organization")], events);
    work.port.complete = (): Promise<DurableSleepLeaseResult> => {
      events.push("complete:superseded");
      return Promise.resolve({ status: "superseded" });
    };
    const semantic = semanticHarness(events, mixedView(), () => Promise.resolve({
      status: "applied",
      operation: "create_parent",
      replayed: true,
      usage: {
        modelCalls: 0,
        visitedRecords: 2,
        createdRecords: 0,
        traversalWork: 2,
      },
      changedRecord: {
        logicalObjectRef: "logical:parent",
        generation: 0,
        recordRef: "record:parent",
      },
    }), () => Promise.resolve(JSON.stringify({
      operation: "create_parent",
      statement: "Supported parent.",
      childRecordRefs: ["C0", "M1"],
    })));
    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });
    expect(events).toEqual([
      "claim:record:changed",
      "view",
      "complete:superseded",
    ]);
    expect(work.enqueued).toEqual([]);
    expect(result).toMatchObject({ completed: 0, superseded: 1 });
  });

  test("pauses a waiting dependency-loss grant and permits a ready sibling", async () => {
    const currentTime = 1_000;
    const retryAt = 1_500;
    const events: string[] = [];
    const waiting = claim(
      "record:waiting-loss",
      "organization",
      4,
      "dependency_lost",
    );
    const ready = claim(
      "record:ready-loss",
      "organization",
      5,
      "dependency_lost",
    );
    const work = workHarness([waiting, ready], events);
    const pause = work.port.pause.bind(work.port);
    let pausedClaim: DurableSleepClaim | undefined;
    let scheduledRetryAt: number | undefined;
    work.port.pause = (input) => {
      pausedClaim = input.claim;
      scheduledRetryAt = input.nextAttemptAt;
      return pause(input);
    };
    const semantic = semanticHarness(events);
    semantic.openOrganizationAttempt = async (current) => ({
      async assertCurrent() {},
      async publish(publish) { return publish(); },
      async close(outcome) { events.push(`close:${current.recordRef}:${outcome}`); },
    });
    semantic.resolveDependencyLoss = ({ claim: current }) => {
      events.push(`dependency-loss:${current.recordRef}`);
      return Promise.resolve(current.recordRef === waiting.recordRef
        ? { status: "waiting", retryAt }
        : { status: "not_applicable" });
    };

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
      now: () => currentTime,
    });

    expect(pausedClaim).toBe(waiting);
    expect(scheduledRetryAt).toBe(retryAt);
    expect(events).toContain("dependency-loss:record:ready-loss");
    expect(events).toContain("close:record:waiting-loss:unavailable");
    expect(result).toMatchObject({
      claimed: 2,
      paused: 1,
      completed: 1,
      deferred: 0,
      failures: {},
    });
  });

  test("holds oversized Journal proofs without redispatch or billing and continues unrelated work", async () => {
    const events: string[] = [];
    const oversized = claim("record:large-journal", "organization", 4, "dependency_lost");
    const other = claim("record:independent", "organization", 1, "dependency_lost");
    const work = workHarness([oversized, other], events);
    const holds: Parameters<DurableSleepWorkPort["defer"]>[0][] = [];
    work.port.defer = async input => {
      holds.push(input);
      return { status: "quarantined" };
    };
    const semantic = semanticHarness(events);
    semantic.resolveDependencyLoss = async ({ claim: owner }) => owner === oversized
      ? { status: "unavailable", failureCode: "candidate_unavailable", failureDetail: "candidate_topology_capacity_exceeded" }
      : { status: "not_applicable" };
    const result = await runDurableHierarchySleep({
      work: work.port, semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 3 },
    });
    expect(holds).toEqual([{
      claim: oversized, failureCode: "candidate_unavailable", failureDetail: "candidate_topology_capacity_exceeded",
      stableCapacityHold: true,
    }]);
    expect(events).toEqual(["claim:record:large-journal", "claim:record:independent", "authority", "complete"]);
    expect(result).toMatchObject({
      claimed: 2, quarantined: 1, completed: 1, paused: 0, deferred: 0, usage: { modelCalls: 0 },
      failures: { candidate_unavailable: 1 }, failureDetails: { candidate_topology_capacity_exceeded: 1 },
    });
  });

  test("rejects a malformed dependency-loss grant retry timestamp", async () => {
    const currentTime = 1_000;
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.resolveDependencyLoss = async () => ({
      status: "waiting",
      retryAt: currentTime,
    });

    const result = await runDurableHierarchySleep({
      work: workHarness([
        claim("record:waiting-loss", "organization", 4, "dependency_lost"),
      ], events).port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
      now: () => currentTime,
    });

    expect(events).not.toContain("pause");
    expect(events).toContain("defer:unexpected_failure");
    expect(result).toMatchObject({
      paused: 0,
      deferred: 1,
      failures: { unexpected_failure: 1 },
    });
  });

  for (const [outcome, operation, createdRecords] of [
    ["partial_replacement", "supersede_parent", 1],
    ["total_sunset", "dissolve_parent", 0],
  ] as const) {
    test(`short-circuits ordinary Organizer work for ${outcome}`, async () => {
      const events: string[] = [];
      const dirty = claim("record:dirty-parent", "organization", 7, "dependency_lost");
      const work = workHarness([dirty], events);
      const semantic = semanticHarness(events);
      let resolutionInput:
        | Parameters<DurableSleepSemanticPort["resolveDependencyLoss"]>[0]
        | undefined;
      semantic.resolveDependencyLoss = (input) => {
        events.push("dependency-loss");
        resolutionInput = input;
        return Promise.resolve({
          status: "applied",
          outcome,
          replayed: false,
          usage: {
            modelCalls: outcome === "partial_replacement" ? 1 : 0,
            visitedRecords: 3,
            createdRecords,
            traversalWork: 3,
          },
          changedRecord: {
            logicalObjectRef: "record:replacement",
            generation: 1,
            recordRef: "record:replacement",
          },
        });
      };
      semantic.loadOrganizerView = () => {
        throw new Error("stale parent must not enter the ordinary Organizer view");
      };
      semantic.invokeOrganizer = () => {
        throw new Error("stale parent must not enter the ordinary Organizer model");
      };

      const result = await runDurableHierarchySleep({
        work: work.port,
        semantic,
        budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
      });
      expect(events).toEqual([
        "claim:record:dirty-parent",
        "dependency-loss",
        "complete",
      ]);
      expect(resolutionInput).toMatchObject({
        claim: dirty,
        idempotencyKey: "sleep-dependency-loss:logical:record:dirty-parent:7",
        budget: hierarchyBudget,
      });
      expect(work.enqueued).toEqual([]);
      expect(result).toMatchObject({
        completed: 1,
        operations: { [operation]: 1 },
        usage: { createdRecords },
      });
    });
  }

  test("completes a no-longer-applicable dependency loss without stale prompting", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:already-current", "organization", 2, "dependency_lost"),
    ], events);
    const semantic = semanticHarness(events);
    semantic.resolveDependencyLoss = () => {
      events.push("dependency-loss:not-applicable");
      return Promise.resolve({ status: "not_applicable" });
    };
    semantic.loadOrganizerView = () => {
      throw new Error("not-applicable dependency loss must not use ordinary Organizer");
    };
    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });
    expect(events).toEqual([
      "claim:record:already-current",
      "dependency-loss:not-applicable",
      "authority",
      "complete",
    ]);
    expect(result).toMatchObject({
      completed: 1,
      operations: { no_change: 1 },
      usage: {
        modelCalls: 0,
        visitedRecords: 0,
        createdRecords: 0,
        traversalWork: 0,
      },
    });
  });

  test("defers typed dependency-loss unavailability without ordinary fallback", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:unavailable", "organization", 3, "dependency_lost"),
    ], events);
    const semantic = semanticHarness(events);
    semantic.resolveDependencyLoss = () => {
      events.push("dependency-loss:unavailable");
      return Promise.resolve({
        status: "unavailable",
        failureCode: "record_unavailable",
      });
    };
    semantic.loadOrganizerView = () => {
      throw new Error("unavailable dependency loss must not use ordinary Organizer");
    };
    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });
    expect(events).toEqual([
      "claim:record:unavailable",
      "dependency-loss:unavailable",
      "defer:record_unavailable",
    ]);
    expect(result).toMatchObject({
      completed: 0,
      deferred: 1,
      failures: { record_unavailable: 1 },
    });
  });
});

describe("organization access lifetime", () => {
  test("admission precedes confidential views, publication is fenced and observation cleanup is isolated", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.openOrganizationAttempt = async () => {
      events.push("open");
      return {
        async assertCurrent() { events.push("current"); },
        async publish(publish) { events.push("publish-gate"); return publish(); },
        async close(outcome) { events.push(`close:${outcome}`); throw new Error("observation_failed"); },
      };
    };
    const result = await runDurableHierarchySleep({ work: workHarness([claim("a", "organization")], events).port,
      semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 } });
    expect(events.indexOf("open")).toBeLessThan(events.indexOf("view"));
    expect(events).toContain("publish-gate");
    expect(events.filter(event => event.startsWith("close:"))).toEqual(["close:completed"]);
    expect(result.completed).toBe(1);
  });

  test("denial never opens a view or invokes a provider", async () => {
    const { DurableSleepOrganizationUnavailableError } = await import("../../src/sleep/durable-executor");
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.openOrganizationAttempt = async () => { throw new DurableSleepOrganizationUnavailableError(); };
    const result = await runDurableHierarchySleep({ work: workHarness([claim("a", "organization")], events).port,
      semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 } });
    expect(events).not.toContain("view");
    expect(events).toContain("defer:authority_unavailable");
    expect(result.usage.modelCalls).toBe(0);
  });

  test("an unavailable batch sibling closes independently and never enters the surviving prompt", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    let opened = 0;
    semantic.openOrganizationAttempt = async current => {
      opened++;
      return {
        async assertCurrent() { if (current.recordRef === "a" && opened === 2) throw new Error("revoked"); },
        async publish(publish) { return publish(); },
        async close(outcome) { events.push(`close:${current.recordRef}:${outcome}`); },
      };
    };
    semantic.invokeOrganizerBatch = async claims => {
      expect(claims.map(item => item.recordRef)).toEqual(["b"]);
      return JSON.stringify({ answers: [{ question: "Q1", proposal: { operation: "no_change" } }] });
    };
    const result = await runDurableHierarchySleep({ work: workHarness([claim("a", "organization"), claim("b", "organization")], events).port,
      semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 } });
    expect(result.completed).toBe(1);
    expect(events.filter(event => event.startsWith("close:"))).toEqual(["close:a:unavailable", "close:b:completed"]);
  });

  test("queued lifetime closes even when discovery throws before batch flush", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.openOrganizationAttempt = async () => ({ async assertCurrent() {}, async publish(publish) { return publish(); }, async close(outcome) { events.push(`close:${outcome}`); } });
    semantic.invokeOrganizerBatch = async () => "unreachable";
    const work = workHarness([claim("a", "organization")], events).port;
    const next = work.claimNext;
    let calls = 0;
    work.claimNext = (...args) => { if (calls++ > 0) throw new Error("discovery_failed"); return next(...args); };
    expect(runDurableHierarchySleep({ work, semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 } })).rejects.toThrow("discovery_failed");
    expect(events).toContain("close:failed");
  });

  test("dependency loss receives the same pre-read lifetime and canonical publication fence", async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    semantic.openOrganizationAttempt = async () => ({
      async assertCurrent() { events.push("current"); },
      async publish(publish) { events.push("dependency-publish"); return publish(); },
      async close(outcome) { events.push(`close:${outcome}`); },
    });
    semantic.resolveDependencyLoss = async input => {
      expect(events).toContain("current");
      await input.publication!.publish(async () => {});
      return { status: "not_applicable" };
    };
    await runDurableHierarchySleep({ work: workHarness([claim("a", "organization", 1, "dependency_lost")], events).port,
      semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 } });
    expect(events).toContain("dependency-publish");
    expect(events).toContain("close:completed");
  });

  for (const cancelled of [false, true]) test(`failed model closes its lifetime (${cancelled ? "cancelled" : "failed"})`, async () => {
    const events: string[] = [];
    const controller = new AbortController();
    const semantic = semanticHarness(events, mixedView(), undefined, async () => {
      if (cancelled) controller.abort();
      throw new Error("provider_failed");
    });
    semantic.openOrganizationAttempt = async () => ({ async assertCurrent() {}, async publish(publish) { return publish(); }, async close(outcome) { events.push(`close:${outcome}`); } });
    await runDurableHierarchySleep({ work: workHarness([claim("a", "organization")], events).port,
      semantic, signal: controller.signal, budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 } });
    expect(events.filter(event => event.startsWith("close:"))).toEqual([`close:${cancelled ? "cancelled" : "failed"}`]);
  });
});

test("only a committed mutation survives a lost completion lease", async () => {
  for (const mode of ["mutation", "model_no_change", "deterministic_no_change"] as const) {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    if (mode === "deterministic_no_change") semantic.loadOrganizerView = async () => ({ status: "no_change", reason: "record_lifecycle_obsolete" });
    if (mode === "mutation") {
      semantic.invokeOrganizer = async () => JSON.stringify({ operation: "create_parent", statement: "Grounded decision", childRecordRefs: ["C0", "M1"] });
      semantic.applyProposal = async () => ({ status: "applied", operation: "create_parent", replayed: false,
        usage: { modelCalls: 0, visitedRecords: 2, createdRecords: 1, traversalWork: 2 },
        changedRecord: { logicalObjectRef: "parent", generation: 0, recordRef: "parent" } });
    }
    semantic.openOrganizationAttempt = async () => ({
      async assertCurrent() {}, async publish(publish) { return publish(); },
      async close(outcome) { events.push(`close:${outcome}`); },
    });
    const work = workHarness([claim("a", "organization")], events).port;
    work.complete = async () => ({ status: "lease_lost" });
    const result = await runDurableHierarchySleep({ work, semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 } });
    expect(result.completed).toBe(0);
    expect(result.leaseLost).toBe(1);
    expect(events).toContain(`close:${mode === "mutation" ? "completed" : "unavailable"}`);
  }
});

for (const mode of ["revoked_invalid", "revoked_only_repair", "revoked_valid", "repair_provider_failure"] as const) {
  test(`batch repair preserves independent valid results: ${mode}`, async () => {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    let firstCallFinished = false;
    const assertCurrent = async (id: string) => {
      if (firstCallFinished && id === "a" && mode !== "repair_provider_failure") {
        const { DurableSleepOrganizationUnavailableError } = await import("../../src/sleep/durable-executor");
        throw new DurableSleepOrganizationUnavailableError();
      }
    };
    semantic.openOrganizationAttempt = async current => ({
      assertCurrent: () => assertCurrent(current.recordRef),
      async publish(publish) { await assertCurrent(current.recordRef); return publish(); },
      async close(outcome) { events.push(`close:${current.recordRef}:${outcome}`); },
    });
    const applied: string[] = [];
    semantic.applyProposal = async ({ claim: current }) => {
      applied.push(current.recordRef);
      return { status: "applied", operation: "no_change", replayed: false,
        usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 } };
    };
    const calls: string[][] = [];
    semantic.invokeOrganizerBatch = async claims => {
      calls.push(claims.map(current => current.recordRef));
      if (!firstCallFinished) {
        firstCallFinished = true;
        return JSON.stringify({ answers: claims.map((current, index) => ({ question: `Q${index + 1}`,
          proposal: { operation: ((mode === "revoked_invalid" || mode === "revoked_only_repair") ? current.recordRef === "b" : current.recordRef === "a") ? "no_change" : "invalid" } })) });
      }
      if (mode === "repair_provider_failure") throw new Error("provider failed");
      return JSON.stringify({ answers: claims.map((_, index) => ({ question: `Q${index + 1}`, proposal: { operation: "no_change" } })) });
    };
    const ids = mode === "revoked_invalid" ? ["a", "b", "c"] : ["a", "b"];
    const result = await runDurableHierarchySleep({ work: workHarness(ids.map(id => claim(id, "organization")), events).port,
      semantic, budget: { hierarchy: hierarchyBudget, maxWorkItems: ids.length } });
    expect(calls).toEqual(mode === "revoked_only_repair" ? [ids] : [ids, mode === "revoked_invalid" ? ["c"] : ["b"]]);
    expect(applied).toEqual(mode === "revoked_invalid" ? ["b", "c"] : mode === "revoked_valid" || mode === "revoked_only_repair" ? ["b"] : ["a"]);
    expect(result.completed).toBe(mode === "revoked_invalid" ? 2 : 1);
    expect(result.deferred).toBe(1);
    expect(events.filter(event => event.startsWith("close:"))).toHaveLength(ids.length);
    expect(events).toContain(mode === "repair_provider_failure" ? "close:b:failed" : "close:a:unavailable");
  });
}

test("an exhausted execution window claims no new work", async () => {
  let claims = 0;
  const events: string[] = [];
  const work = workHarness([claim("a", "organization")], events).port;
  const claimNext = work.claimNext.bind(work);
  work.claimNext = (...input) => {
    claims += 1;
    return claimNext(...input);
  };
  const result = await runDurableHierarchySleep({
    work,
    semantic: semanticHarness(events),
    budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    executionWindow: {
      remainingMilliseconds: () => 10,
      settlementReserveMilliseconds: 10,
    },
  });
  expect(claims).toBe(0);
  expect(result).toMatchObject({
    claimed: 0,
    paused: 0,
    usage: { modelCalls: 0 },
    failures: {},
    budgetExhausted: true,
  });
});

test("measured preparation cost flushes a pending batch before another claim", async () => {
  const events: string[] = [];
  let elapsed = 0;
  const semantic = semanticHarness(events);
  semantic.loadOrganizerView = async () => {
    elapsed += 30;
    return { status: "ready", view: mixedView() };
  };
  semantic.invokeOrganizerBatch = async claims => {
    events.push(`batch:${claims.map((current) => current.recordRef).join(",")}`);
    elapsed += 5;
    return JSON.stringify({ answers: claims.map((_, index) => ({
      question: `Q${index + 1}`,
      proposal: { operation: "no_change" },
    })) });
  };
  const result = await runDurableHierarchySleep({
    work: workHarness([claim("a", "organization"), claim("b", "organization")], events).port,
    semantic,
    budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    executionWindow: {
      remainingMilliseconds: () => Math.max(0, 70 - elapsed),
      settlementReserveMilliseconds: 10,
    },
    now: () => elapsed,
  });
  expect(events.filter((event) => event.startsWith("claim:"))).toEqual(["claim:a"]);
  expect(events).toContain("batch:a");
  expect(elapsed).toBe(35);
  expect(result).toMatchObject({ claimed: 1, completed: 1, failures: {}, budgetExhausted: true });
});

test("measured preparation cost stops admission when no batch is pending", async () => {
  const events: string[] = [];
  let elapsed = 0;
  const prepared: string[] = [];
  const semantic = semanticHarness(events);
  semantic.loadOrganizerView = async current => {
    prepared.push(current.recordRef);
    elapsed += 30;
    return { status: "no_change", reason: "already_covered" };
  };
  const result = await runDurableHierarchySleep({
    work: workHarness([claim("a", "organization"), claim("b", "organization")], events).port,
    semantic,
    budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    executionWindow: {
      remainingMilliseconds: () => Math.max(0, 70 - elapsed),
      settlementReserveMilliseconds: 10,
    },
    now: () => elapsed,
  });
  expect(events.filter((event) => event.startsWith("claim:"))).toEqual(["claim:a"]);
  expect(prepared).toEqual(["a"]);
  expect(result).toMatchObject({
    claimed: 1,
    completed: 1,
    paused: 0,
    failures: {},
    budgetExhausted: true,
  });
});

test("execution-window exhaustion pauses a non-cooperative model call", async () => {
  const events: string[] = [];
  let modelSignal: AbortSignal | undefined;
  const semantic = semanticHarness(events, mixedView(), undefined, async (_claim, _prompt, signal) => {
    modelSignal = signal;
    return await new Promise<string>(() => {});
  });
  semantic.invokeOrganizerBatch = async (_claims, _prompt, signal) => {
    modelSignal = signal;
    return await new Promise<string>(() => {});
  };
  semantic.openOrganizationAttempt = async () => ({
    async assertCurrent() {},
    async publish(publish) { return publish(); },
    async close(outcome) { events.push(`close:${outcome}`); },
  });
  const result = await runDurableHierarchySleep({
    work: workHarness([claim("a", "organization")], events).port,
    semantic,
    budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    executionWindow: {
      remainingMilliseconds: () => 15,
      settlementReserveMilliseconds: 10,
    },
  });
  expect(modelSignal?.aborted).toBeTrue();
  expect(result).toMatchObject({
    claimed: 1,
    paused: 1,
    deferred: 0,
    quarantined: 0,
    failures: {},
    budgetExhausted: true,
  });
  expect(events).toContain("pause");
  expect(events).toContain("close:unavailable");
  expect(events).not.toContain("complete");
});

test("repair window exhaustion preserves valid first-pass batch siblings", async () => {
  const events: string[] = [];
  const semantic = semanticHarness(events);
  let remaining = 100;
  let calls = 0;
  semantic.invokeOrganizerBatch = async claims => {
    calls += 1;
    remaining = 10;
    return JSON.stringify({
      answers: claims.map((current, index) => ({
        question: `Q${index + 1}`,
        proposal: current.recordRef === "a"
          ? { operation: "no_change" }
          : { operation: "invalid" },
      })),
    });
  };
  const applied: string[] = [];
  semantic.applyProposal = async ({ claim: current }) => {
    applied.push(current.recordRef);
    return {
      status: "applied",
      operation: "no_change",
      replayed: false,
      usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 },
    };
  };
  const result = await runDurableHierarchySleep({
    work: workHarness([claim("a", "organization"), claim("b", "organization")], events).port,
    semantic,
    budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    executionWindow: {
      remainingMilliseconds: () => remaining,
      settlementReserveMilliseconds: 10,
    },
  });
  expect(calls).toBe(1);
  expect(applied).toEqual(["a"]);
  expect(result).toMatchObject({
    completed: 1,
    paused: 1,
    usage: { modelCalls: 1 },
    deferred: 0,
    quarantined: 0,
    failures: {},
    budgetExhausted: true,
  });
});

test("a timed-out noncooperative repair preserves valid first-pass batch siblings", async () => {
  const events: string[] = [];
  const parent = new AbortController();
  const semantic = semanticHarness(events);
  let remaining = 100;
  const modelSignals: AbortSignal[] = [];
  semantic.invokeOrganizerBatch = async (claims, _prompt, modelSignal) => {
    if (modelSignal === undefined) throw new Error("expected bounded model signal");
    modelSignals.push(modelSignal);
    if (modelSignals.length === 1) {
      remaining = 20;
      return JSON.stringify({
        answers: claims.map((current, index) => ({
          question: `Q${index + 1}`,
          proposal: current.recordRef === "a"
            ? { operation: "no_change" }
            : { operation: "invalid" },
        })),
      });
    }
    return await new Promise<string>(() => {});
  };
  const applied: string[] = [];
  semantic.applyProposal = async ({ claim: current }) => {
    applied.push(current.recordRef);
    return {
      status: "applied",
      operation: "no_change",
      replayed: false,
      usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 },
    };
  };
  const result = await runDurableHierarchySleep({
    work: workHarness([claim("a", "organization"), claim("b", "organization")], events).port,
    semantic,
    signal: parent.signal,
    budget: { hierarchy: hierarchyBudget, maxWorkItems: 2 },
    executionWindow: {
      remainingMilliseconds: () => remaining,
      settlementReserveMilliseconds: 10,
    },
  });
  expect(modelSignals).toHaveLength(2);
  expect(modelSignals[0]?.aborted).toBeFalse();
  expect(modelSignals[1]?.aborted).toBeTrue();
  expect(parent.signal.aborted).toBeFalse();
  expect(applied).toEqual(["a"]);
  expect(result).toMatchObject({
    completed: 1,
    paused: 1,
    usage: { modelCalls: 2 },
    deferred: 0,
    quarantined: 0,
    failures: {},
    budgetExhausted: true,
  });
});

test("successful model invocation removes its parent listener and deadline timer", async () => {
  const events: string[] = [];
  const parent = new AbortController();
  let modelSignal: AbortSignal | undefined;
  const semantic = semanticHarness(events, mixedView(), undefined, async (_claim, _prompt, signal) => {
    modelSignal = signal;
    return '{"operation":"no_change"}';
  });
  const result = await runDurableHierarchySleep({
    work: workHarness([claim("a", "organization")], events).port,
    semantic,
    signal: parent.signal,
    budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    executionWindow: {
      remainingMilliseconds: () => 40,
      settlementReserveMilliseconds: 10,
    },
  });
  expect(result.completed).toBe(1);
  parent.abort();
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(modelSignal?.aborted).toBeFalse();
});

test("parent cancellation never publishes a returned model answer", async () => {
  const events: string[] = [];
  const parent = new AbortController();
  let publications = 0;
  const semantic = semanticHarness(events, mixedView(), async () => {
    publications += 1;
    return {
      status: "applied",
      operation: "no_change",
      replayed: false,
      usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 },
    };
  }, async () => {
    parent.abort();
    return '{"operation":"no_change"}';
  });
  const result = await runDurableHierarchySleep({
    work: workHarness([claim("a", "organization")], events).port,
    semantic,
    signal: parent.signal,
    budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    executionWindow: {
      remainingMilliseconds: () => 100,
      settlementReserveMilliseconds: 10,
    },
  });
  expect(publications).toBe(0);
  expect(result).toMatchObject({ completed: 0, paused: 1, failures: {} });
});

describe("automatic semantic recovery", () => {
  for (const stage of ["authority_projection", "search_projection", "organization"] as const) {
    test(`settles verified obsolete work before opening data at ${stage}`, async () => {
      const events: string[] = [];
      const work = workHarness([claim("record:obsolete", stage)], events);
      work.port.settleCurrentState = async () => ({status: "settled", reason: "record_lifecycle_obsolete"});
      const semantic = semanticHarness(events);
      semantic.openOrganizationAttempt = () => {throw new Error("must not open obsolete content");};
      const result = await runDurableHierarchySleep({work: work.port, semantic,
        budget: {hierarchy: hierarchyBudget, maxWorkItems: 1}});
      expect(events).toEqual(["claim:record:obsolete"]);
      expect(result).toMatchObject({completed: 1, terminalOutcomes: {record_lifecycle_obsolete: 1}, failures: {}});
    });
  }

  test("a lost settlement fence cannot enter any semantic stage", async () => {
    const events: string[] = [];
    const work = workHarness([claim("record:changed")], events);
    work.port.settleCurrentState = async () => ({status: "superseded"});
    const result = await runDurableHierarchySleep({work: work.port, semantic: semanticHarness(events),
      budget: {hierarchy: hierarchyBudget, maxWorkItems: 1}});
    expect(events).toEqual(["claim:record:changed"]);
    expect(result).toMatchObject({completed: 0, superseded: 1, failures: {}});
  });

  test("dependency repair reaches organization despite unavailable predecessor projections", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:repair", "authority_projection", 7, "dependency_lost"),
      claim("record:repair", "search_projection", 7, "dependency_lost"),
      claim("record:repair", "organization", 7, "dependency_lost"),
    ], events);
    const semantic = semanticHarness(events);
    semantic.ensureAuthority = () => {throw new Error("predecessor has stale authority");};
    semantic.ensureSearchProjection = () => {throw new Error("predecessor has stale search");};
    semantic.resolveDependencyLoss = async () => {
      events.push("repair");
      return {status: "applied", outcome: "total_sunset", replayed: false,
        usage: {modelCalls: 0, visitedRecords: 1, createdRecords: 0, traversalWork: 1},
        changedRecord: {logicalObjectRef: "record:repair", generation: 8, recordRef: "record:repair"}};
    };
    let completion: Parameters<DurableSleepWorkPort["complete"]>[0] | undefined;
    work.port.complete = async input => {completion = input; return {status: "accepted"};};
    const result = await runDurableHierarchySleep({work: work.port, semantic,
      budget: {hierarchy: hierarchyBudget, maxWorkItems: 3}});
    expect(events).toEqual(["claim:record:repair", "checkpoint:authority_projection",
      "claim:record:repair", "checkpoint:search_projection", "claim:record:repair", "repair"]);
    expect(completion?.completionOutcome).toBe("dependency_retired");
    expect(completion?.claim.generation).toBe(7);
    expect(result).toMatchObject({completed: 1, checkpointed: 2, failures: {}});
  });

  test("stable dependency repair cannot complete with unavailable fresh authority", async () => {
    const events: string[] = [];
    const work = workHarness([claim("record:stable", "organization", 1, "dependency_lost")], events);
    const semantic = semanticHarness(events);
    semantic.ensureAuthority = async () => ({status: "waiting", retryAt: 20_000});
    let pause: Parameters<DurableSleepWorkPort["pause"]>[0] | undefined;
    work.port.pause = async input => {pause = input; return {status: "accepted"};};
    const result = await runDurableHierarchySleep({work: work.port, semantic, now: () => 10_000,
      budget: {hierarchy: hierarchyBudget, maxWorkItems: 1}});
    expect(result).toMatchObject({completed: 0, paused: 1, failures: {}});
    expect(pause).toMatchObject({nextAttemptAt: 20_000, waitingReason: "authority"});
    expect(events).not.toContain("projection");
  });

  test("search provider refusal refunds the claim and leaves independent work runnable", async () => {
    const events: string[] = [];
    const work = workHarness([claim("record:offline", "search_projection"), claim("record:eligible", "search_projection")], events);
    const semantic = semanticHarness(events);
    semantic.ensureSearchProjection = async item => item.recordRef === "record:offline"
      ? {status: "waiting_for_embedding_provider"} : {status: "ready"};
    const pauses: Parameters<DurableSleepWorkPort["pause"]>[0][] = [];
    work.port.pause = async input => { pauses.push(input); return {status: "accepted"}; };
    const result = await runDurableHierarchySleep({work: work.port, semantic,
      budget: {hierarchy: hierarchyBudget, maxWorkItems: 2}});
    expect(result).toMatchObject({paused: 1, checkpointed: 1, deferred: 0, failures: {}});
    expect(pauses[0]).toMatchObject({retryAfterSchedulerDelay: true, waitingReason: "provider"});
  });

  test("provider outage retry time survives through the durable pause", async () => {
    const events: string[] = [];
    const work = workHarness([claim("record:outage", "organization")], events);
    const semantic = semanticHarness(events, mixedView(), undefined,
      async () => {throw new DurableSleepModelLaneUnavailableError(90_000);});
    let pause: Parameters<DurableSleepWorkPort["pause"]>[0] | undefined;
    work.port.pause = async input => {pause = input; return {status: "accepted"};};
    const result = await runDurableHierarchySleep({work: work.port, semantic, now: () => 10_000,
      budget: {hierarchy: hierarchyBudget, maxWorkItems: 1}});
    expect(result).toMatchObject({paused: 1, deferred: 0, failures: {}});
    expect(pause).toMatchObject({nextAttemptAt: 100_000, waitingReason: "provider"});
  });

  test("candidate-set churn refunds the claim through the configured scheduler delay", async () => {
    const events: string[] = [];
    const work = workHarness([
      claim("record:changing-candidate", "organization"),
    ], events);
    const semantic = semanticHarness(events);
    semantic.loadOrganizerView = async () => ({
      status: "unavailable",
      failureCode: "candidate_unavailable",
      failureDetail: "candidate_record_changed",
    });
    let pause: Parameters<DurableSleepWorkPort["pause"]>[0] | undefined;
    work.port.pause = async (input) => {
      pause = input;
      return { status: "accepted" };
    };
    work.port.defer = async () => {
      throw new Error("candidate-set churn must not consume a failure attempt");
    };

    const result = await runDurableHierarchySleep({
      work: work.port,
      semantic,
      now: () => 10_000,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 },
    });

    expect(pause).toMatchObject({
      retryAfterSchedulerDelay: true,
      waitingReason: "capacity",
    });
    expect(pause?.claim.recordRef).toBe("record:changing-candidate");
    expect(result).toMatchObject({
      paused: 1,
      deferred: 0,
      quarantined: 0,
      failures: {},
      failureDetails: { candidate_record_changed: 1 },
      usage: { modelCalls: 0 },
      diagnostics: { batchStaleRescheduled: 1 },
    });
  });
});

test("stable dependency repair leaves projection refresh to an exact search-stage claim", async () => {
  const events: string[] = [];
  const semantic = semanticHarness(events);
  semantic.ensureSearchProjection = async () => {throw new Error("protected search requires its own stage claim");};
  const result = await runDurableHierarchySleep({
    work: workHarness([claim("record:stable", "organization", 1, "dependency_lost")], events).port,
    semantic, budget: {hierarchy: hierarchyBudget, maxWorkItems: 1},
  });
  expect(events).toEqual(["claim:record:stable", "authority", "complete"]);
  expect(result).toMatchObject({completed: 1, failures: {}});
});

test("a singleton assessment settles current topology but cannot buy an inapplicable material proposal", async () => {
  const single = { ...claim("fresh", "organization"), freshAssessmentId: "approval" };
  for (const state of ["model-required", "covered", "ineligible", "partial-view", "partial-material", "no-legal-action", "unknown", "unexpected-old-provider-error"] as const) {
    const events: string[] = [];
    const semantic = semanticHarness(events);
    if (state === "partial-view" || state === "partial-material" || state === "no-legal-action") {
      semantic.loadOrganizerView = async () => ({
        status: "ready", view: { ...mixedView(), candidates: state === "partial-material" ? mixedView().candidates : [], planning: {
          sameRoomPlans: 1, crossRoomPlans: 0, candidatesOpened: 0, unsupportedAuthorityShapes: 0,
          authorityParentsResolved: 0, authorityParentsSkipped: state === "no-legal-action" ? 0 : 1, protectedExecutionUnavailable: 0,
        } },
      });
    } else if (state === "unexpected-old-provider-error") {
      semantic.loadOrganizerView = async () => { throw new DurableSleepProviderOutcomeUnknownError(); };
    } else if (state !== "model-required") {
      semantic.loadOrganizerView = async () => ({ status: "no_change", reason: state === "covered" ? "already_covered" : state === "unknown" ? "provider_outcome_unknown" : "no_effective_audience" });
    }
    const work = workHarness([single], events).port;
    work.complete = async ({ completionOutcome }) => {
      events.push(completionOutcome ?? "completed");
      return { status: "accepted" };
    };
    const result = await runDurableHierarchySleep({ work, semantic,
      budget: { hierarchy: hierarchyBudget, maxWorkItems: 1 } });
    expect(result.usage.modelCalls).toBe(0);
    const settled = state === "covered" || state === "no-legal-action";
    expect(result.completed).toBe(settled ? 1 : 0);
    expect(result.deferred).toBe(settled ? 0 : 1);
    if (state === "covered") expect(events).toContain("already_covered");
    if (state === "model-required") expect(result.failureDetails).toEqual({ assessment_requires_organizer: 1 });
    if (state === "partial-material") expect(result.failures).toEqual({ authority_unavailable: 1 });
  }
});
