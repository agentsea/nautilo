import { describe, expect, test } from "bun:test";
import { HumanMessage } from "@langchain/core/messages";
import { MemoryReviewError } from "@nautilo/agent";
import { PersonalMemoryEvidenceChangedError } from "@nautilo/reflection-bridge/server";
import { MEMORY_REVIEW_AUTOMATIC_RETRY_CODES, MEMORY_REVIEW_MANUAL_RETRY_CODES } from "@nautilo/types";
import { createPersonalMemoryReviewAdmitter } from "../../src/lib/personal-memory-review-funding";
import { MemoryReviewRecoveryEvidenceChangedError } from "../../src/lib/personal-memory-operation";
import type { MemoryReviewClaim, MemoryReviewRepository } from "@nautilo/runtime";

const claim: MemoryReviewClaim = {
  workId: "work", attemptId: "attempt", ownerId: "room-owner", actorId: "actor", agentId: "agent",
  roomId: "room", threadId: "thread", scopeId: null, turnIds: ["turn"], sourceIds: [1],
  leaseUntil: new Date("2099-01-01"),
};
const envelope = { ownerId: "room-owner", actorId: "actor", agentId: "agent", roomId: "room",
  readableNamespaces: ["namespace"], mutableNamespaces: ["namespace"], writableNamespaces: ["namespace"], toolPolicy: {} };
const initial = [{ kind: "source" as const, sourceKind: "message", logicalSourceRef: "message:1",
  observedRevision: "2", observedContentFingerprint: "sha256:source", terminalAuthorityLeafHandle: "namespace" }];

function repository(): MemoryReviewRepository {
  return {
    claimNext: async () => null, assertCurrent: async () => {}, load: async () => ({ messages: [], memoryAccessEnvelope: envelope }),
    reconcile: async () => "not_published", publish: async () => "published", fail: async () => {}, drainEffects: async () => {},
    bindModelOperation: async (_claim, resolve) => resolve(),
  };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.catch((error: unknown) => error);
}

describe("personal Memory review funding adapter", () => {
  test.each(["openai:gpt-4o", "venice:review", "surplus:review"])(
    "service-funded recovery spends the grant before a failed %s dispatch",
    async modelId => {
      const order: string[] = [];
      const wireError = new Error("provider result unavailable");
      const controller = new AbortController();
      const admit = createPersonalMemoryReviewAdmitter({
        repository: repository(), evidence: {} as never, budget: { maxVisitedRecords: 1, maxTraversalWork: 1 },
        commitmentKey: new Uint8Array(32).fill(4), resolveServiceModel: () => modelId,
        resolveExposureDependencies: async () => undefined,
        openOperation: async () => ({
          binding: { version: 1, kind: "service", role: "memoryReview", modelId,
            inputCommitment: `hmac-sha256:${"c".repeat(43)}` },
          modelId, humanUserId: null, assertCurrent: async () => {}, assertExposure: async () => {},
        }),
        invokeChat: async (_messages, _tools, selectedModel, _user, _agent, _lane, config, options) => {
          expect(selectedModel).toBe(modelId);
          expect(options?.serverFundedService).toBe("shared_memory_maintenance");
          expect(config?.signal).toBe(controller.signal);
          await options?.beforeProviderDispatch?.(config?.signal);
          order.push("wire");
          throw wireError;
        },
      });
      const admitted = await admit({ ...claim, modelRecovery: "authorized" }, { messages: [], memoryAccessEnvelope: envelope }, async () => {});
      const seen = await admitted.invokeModel({ modelId, messages: [], tools: [], signal: controller.signal }, async () => {
        order.push("spend");
      }).catch((error: unknown) => error);
      expect(seen).toBe(wireError);
      expect(order).toEqual(["spend", "wire"]);
    },
  );

  test("reports accepted personal evidence loss during admission as unavailable Memory", async () => {
    const admit = createPersonalMemoryReviewAdmitter({
      repository: repository(), evidence: {} as never, budget: { maxVisitedRecords: 1, maxTraversalWork: 1 },
      commitmentKey: new Uint8Array(32).fill(3), resolveServiceModel: () => "service-model",
      resolveExposureDependencies: async () => undefined,
      openOperation: async () => { throw new PersonalMemoryEvidenceChangedError(); },
    });

    expect(await failure(admit(claim, { messages: [], memoryAccessEnvelope: envelope }, async () => {})))
      .toMatchObject({ name: "MemoryReviewError", code: "memory_unavailable" });
  });

  test("reports a proved manual service rebind mismatch as changed source evidence", async () => {
    const admit = createPersonalMemoryReviewAdmitter({
      repository: repository(), evidence: {} as never, budget: { maxVisitedRecords: 1, maxTraversalWork: 1 },
      commitmentKey: new Uint8Array(32).fill(3), resolveServiceModel: () => "service-model",
      resolveExposureDependencies: async () => undefined,
      openOperation: async () => { throw new MemoryReviewRecoveryEvidenceChangedError(); },
    });

    expect(await failure(admit({ ...claim, modelRecovery: "authorized" },
      { messages: [], memoryAccessEnvelope: envelope }, async () => {})))
      .toMatchObject({ name: "MemoryReviewError", code: "source_changed" });
  });

  test("reports a current-evidence funding fence before model dispatch as unavailable Memory", async () => {
    const admit = createPersonalMemoryReviewAdmitter({
      repository: repository(), evidence: {} as never, budget: { maxVisitedRecords: 1, maxTraversalWork: 1 },
      commitmentKey: new Uint8Array(32).fill(4), resolveServiceModel: () => "service-model",
      resolveExposureDependencies: async () => undefined,
      openOperation: async () => ({ binding: { version: 1, kind: "service", role: "memoryReview",
        modelId: "service-model", inputCommitment: `hmac-sha256:${"c".repeat(43)}` },
        modelId: "service-model", humanUserId: null,
        assertCurrent: async () => { throw new PersonalMemoryEvidenceChangedError(); },
        assertExposure: async () => {} }),
    });
    const admitted = await admit(claim, { messages: [], memoryAccessEnvelope: envelope }, async () => {});

    expect(await failure(admitted.invokeModel({ modelId: admitted.modelId, messages: [], tools: [] })))
      .toMatchObject({ name: "MemoryReviewError", code: "memory_unavailable" });
  });

  test("reports source loss after retrieved Memory snapshots as unavailable Memory", async () => {
    const snapshots = [{ memoryId: "m1", fingerprint: "snapshot" }];
    const exposure = [{ ...initial[0]!, logicalSourceRef: "memory:m1" }];
    let resolutions = 0;
    const admit = createPersonalMemoryReviewAdmitter({
      repository: repository(), evidence: {} as never, budget: { maxVisitedRecords: 1, maxTraversalWork: 1 },
      commitmentKey: new Uint8Array(32).fill(5), resolveServiceModel: () => "service-model",
      resolveExposureDependencies: async (_claim, actual) => {
        expect(actual).toEqual(snapshots);
        resolutions += 1;
        return exposure;
      },
      openOperation: async () => ({ binding: { version: 1, kind: "human", role: "memoryReview",
        modelId: "personal-model", inputCommitment: `hmac-sha256:${"d".repeat(43)}`,
        humanUserId: "actual-human", preferenceRevision: 4,
        funding: { kind: "server", providerRoute: "openai" } },
        modelId: "personal-model", humanUserId: "actual-human", fundingSession: {} as never,
        assertCurrent: async () => {},
        assertExposure: async () => { throw new PersonalMemoryEvidenceChangedError(); } }),
    });
    const admitted = await admit(claim, { messages: [], memoryAccessEnvelope: envelope }, async () => {});

    expect(await failure(admitted.resolveMemoryExposureDependencies!(snapshots)))
      .toMatchObject({ name: "MemoryReviewError", code: "memory_unavailable" });
    expect(await failure(Promise.resolve(admitted.onModelExposure!(snapshots))))
      .toMatchObject({ name: "MemoryReviewError", code: "memory_unavailable" });
    expect(resolutions).toBe(2);
  });

  test("keeps unavailable personal evidence out of automatic retry while allowing manual recovery", () => {
    expect(MEMORY_REVIEW_AUTOMATIC_RETRY_CODES).not.toContain("memory_unavailable");
    expect(MEMORY_REVIEW_MANUAL_RETRY_CODES).toContain("memory_unavailable");
  });

  test("preserves unrelated admission and current-fence errors", async () => {
    const unrelated = new Error("funding backend unavailable");
    const options = {
      repository: repository(), evidence: {} as never, budget: { maxVisitedRecords: 1, maxTraversalWork: 1 },
      commitmentKey: new Uint8Array(32).fill(6), resolveServiceModel: () => "service-model",
      resolveExposureDependencies: async () => undefined,
    };
    const admit = createPersonalMemoryReviewAdmitter({ ...options,
      openOperation: async () => { throw unrelated; } });

    expect(await admit(claim, { messages: [], memoryAccessEnvelope: envelope }, async () => {})
      .catch((error: unknown) => error)).toBe(unrelated);
    expect(unrelated).not.toBeInstanceOf(MemoryReviewError);

    const admitted = await createPersonalMemoryReviewAdmitter({ ...options,
      openOperation: async () => ({ binding: { version: 1, kind: "service", role: "memoryReview",
        modelId: "service-model", inputCommitment: `hmac-sha256:${"e".repeat(43)}` },
        modelId: "service-model", humanUserId: null,
        assertCurrent: async () => { throw unrelated; }, assertExposure: async () => {} }),
    })(claim, { messages: [], memoryAccessEnvelope: envelope }, async () => {});
    expect(await admitted.assertCurrent().catch((error: unknown) => error)).toBe(unrelated);
  });

  test("threads exact initial and retrieved evidence through shared admission fences", async () => {
    const exposure = [{ ...initial[0]!, logicalSourceRef: "memory:m1" }];
    const asserted: unknown[] = [];
    let current = 0;
    const admit = createPersonalMemoryReviewAdmitter({
      repository: repository(), evidence: {} as never, budget: { maxVisitedRecords: 10, maxTraversalWork: 20 },
      commitmentKey: new Uint8Array(32).fill(1), resolveServiceModel: () => "service-model",
      resolveExposureDependencies: async (_claim, snapshots) => {
        expect(snapshots).toEqual([{ memoryId: "m1", fingerprint: "snapshot" }]);
        return exposure;
      },
      openOperation: async (input) => {
        expect(await input.dependencies()).toEqual(initial);
        const binding = await input.bind(async () => ({ version: 1, kind: "human", role: "memoryReview",
          modelId: "personal-model", inputCommitment: `hmac-sha256:${"a".repeat(43)}`,
          humanUserId: "actual-human", preferenceRevision: 4,
          funding: { kind: "server", providerRoute: "openai" } }));
        return { binding, modelId: binding.modelId, humanUserId: "actual-human", fundingSession: {} as never,
          assertCurrent: async () => { current += 1; }, assertExposure: async (deps) => { asserted.push(deps); } };
      },
    });
    const admitted = await admit(claim, { messages: [new HumanMessage("actual")], memoryAccessEnvelope: envelope,
      modelExposureDependencies: initial }, async () => {});
    expect(admitted.modelId).toBe("personal-model");
    await admitted.onModelExposure?.([]);
    await admitted.onModelExposure?.([{ memoryId: "m1", fingerprint: "snapshot" }]);
    expect(current).toBe(1);
    expect(asserted).toEqual([exposure]);
  });

  test("shared evidence remains an admitted service operation", async () => {
    const admit = createPersonalMemoryReviewAdmitter({
      repository: repository(), evidence: {} as never, budget: { maxVisitedRecords: 1, maxTraversalWork: 1 },
      commitmentKey: new Uint8Array(32).fill(2), resolveServiceModel: () => "service-model",
      resolveExposureDependencies: async () => undefined,
      openOperation: async () => ({ binding: { version: 1, kind: "service", role: "memoryReview",
        modelId: "service-model", inputCommitment: `hmac-sha256:${"b".repeat(43)}` },
        modelId: "service-model", humanUserId: null, assertCurrent: async () => {}, assertExposure: async () => {} }),
    });
    expect((await admit(claim, { messages: [], memoryAccessEnvelope: envelope }, async () => {})).modelId).toBe("service-model");
  });

  test("previews an ordinary payer/model without persisting its binding", async () => {
    const proposed = {
      version: 1 as const,
      kind: "service" as const,
      role: "memoryReview" as const,
      modelId: "service-model",
      inputCommitment: `hmac-sha256:${"r".repeat(43)}`,
    };
    const repo = repository();
    let previews = 0;
    let binds = 0;
    repo.previewModelOperation = async (_claim, resolve) => {
      previews += 1;
      return resolve();
    };
    repo.bindModelOperation = async (_claim, resolve) => {
      binds += 1;
      return resolve();
    };
    const admit = createPersonalMemoryReviewAdmitter({
      repository: repo, evidence: {} as never, budget: { maxVisitedRecords: 1, maxTraversalWork: 1 },
      commitmentKey: new Uint8Array(32).fill(7), resolveServiceModel: () => "changed-service-model",
      resolveExposureDependencies: async () => undefined,
      openOperation: async (input) => {
        const binding = await input.bind(async () => proposed);
        return { binding, modelId: binding.modelId, humanUserId: null,
          assertCurrent: async () => {}, assertExposure: async () => {} };
      },
    });

    const input = {
      messages: [new HumanMessage("retained exact evidence")],
      memoryAccessEnvelope: envelope,
      modelExposureDependencies: initial,
    };
    const preview = await admit(claim, input, async () => {}, { preview: true });

    expect(preview.modelId).toBe(proposed.modelId);
    expect({ previews, binds }).toEqual({ previews: 1, binds: 0 });
    const admitted = await admit(claim, input, async () => {});
    expect(admitted.modelId).toBe(proposed.modelId);
    expect({ previews, binds }).toEqual({ previews: 1, binds: 1 });

    delete repo.previewModelOperation;
    expect(await failure(admit(claim, input, async () => {}, { preview: true })))
      .toMatchObject({ message: "memory_review_binding_preview_unavailable" });
  });
});
