import { afterEach, describe, expect, mock, test } from "bun:test";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { convertResponsesMessageToAIMessage } from "@langchain/openai";
import { getUsageContext } from "../../src/usage/usage-context";
import { setConfigOverrides } from "@nautilo/config";
import { createMemoryReviewStaging, type MemoryReviewStagingPorts } from "../../src/memory/memory-review-staging";
import type { MemoryAccessEnvelope } from "@nautilo/trust";
import type { MemoryDetail } from "../../src/store/memory-store";
import { MemoryProviderOutcomeUnknownError } from "../../src/utils/chat-model-invocation";

const envelope: MemoryAccessEnvelope = { ownerId: "human", actorId: "actor", agentId: "agent", roomId: "room", readableNamespaces: ["ns"], mutableNamespaces: ["ns"], writableNamespaces: ["ns"], toolPolicy: {} };
const embedding = { vector: [1, 0], provider: "openai" as const, canonicalModel: "model-a", dimensions: 2, contractVersion: 1 as const };
let createCount = 0;
let activePorts: MemoryReviewStagingPorts;
mock.module("../../src/memory/memory-review-publication", () => ({
  createOrdinaryMemoryReviewStaging: async (workId: string) => {
    createCount += 1;
    const staging = createMemoryReviewStaging(workId, activePorts);
    return { ...staging, prepared: () => ({ ...staging.prepared(), envelope, speakerUserId: envelope.ownerId }) };
  },
}));
mock.module("../../src/providers/universal", () => ({
  createUniversalModel: async (_modelId: string, options?: Record<string, unknown>) => ({
    bindTools: () => ({ invoke: async () => {
      if (options?.["useOpenAIResponsesApi"] !== true || options["reasoningOutput"] !== true) throw new Error("function tools require Responses with reasoning");
      return new AIMessage("Nothing to save.");
    } }),
  }),
}));
const { prepareMemoryReview, measureMemoryReviewInputTokens, selectMemoryReviewInputSegments } = await import("../../src/memory/background-reviewer");
const { runExitFlush } = await import("../../src/memory/exit-flush");
afterEach(() => setConfigOverrides({}));
function setup() {
  createCount = 0;
  activePorts = { read: async () => null, search: async () => [], embed: async () => embedding, findSaveTarget: async () => null, dedupThreshold: 0.9 };
  setConfigOverrides({ nautilo_reviewer_max_iterations: 3 });
}
function model(responses: BaseMessage[]) {
  return async () => { const response = responses.shift(); if (!response) throw new Error("unexpected model call"); return response; };
}
function memory(id = "memory-1", content = "Original fact"): MemoryDetail & {
  type: string;
  content: string;
} {
  return {
    id, type: "fact", content, importance: 0.5, tier: 1,
    createdAt: new Date(0), updatedAt: new Date(0), demotedAt: null,
    demotedFrom: null, namespaceIds: ["ns"],
  };
}
function responsesMessage(value: unknown): Parameters<typeof convertResponsesMessageToAIMessage>[0] {
  return value as Parameters<typeof convertResponsesMessageToAIMessage>[0];
}
function openAINoChangeResponse(extraOutput: unknown[] = []) {
  return convertResponsesMessageToAIMessage(responsesMessage({
    id: "resp_memory_review",
    object: "response",
    status: "completed",
    model: "gpt-5.5",
    output: [
      {
        type: "reasoning",
        id: "rs_memory_review",
        summary: [{ type: "summary_text", text: "The conversation adds no durable memory." }],
      },
      ...extraOutput,
      {
        type: "message",
        id: "msg_memory_review",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: "Nothing to save.", annotations: [] }],
      },
    ],
  }));
}
describe("Memory transform completion", () => {
  test("partitions reviewer input at turn boundaries and identifies an indivisible oversized turn", () => {
    const segments = [
      [new HumanMessage("fits")],
      [new HumanMessage("x".repeat(200))],
      [new HumanMessage("also fits")],
    ];
    expect(selectMemoryReviewInputSegments(segments, 40, (messages) =>
      messages.reduce((total, message) => total
        + (typeof message.content === "string" ? message.content.length : 0), 0),
    )).toEqual({ selected: [0], oversized: [1] });
  });
  test("keeps overlapping source coordinates in one indivisible input unit", () => {
    const segments = [
      [new HumanMessage("a".repeat(20))],
      [new HumanMessage("b".repeat(20))],
      [new HumanMessage("c")],
    ];
    expect(selectMemoryReviewInputSegments(
      segments,
      30,
      (messages) => messages.reduce((total, message) => total
        + (typeof message.content === "string" ? message.content.length : 0), 0),
      [[41], [41], [42]],
    )).toEqual({ selected: [], oversized: [0, 1] });
  });
  test("admits an exact rendered payload budget and makes zero calls one token over", async () => {
    setup();
    const messages = [new HumanMessage("Exact provider payload")];
    const budget = measureMemoryReviewInputTokens(messages);
    let calls = 0;
    const admitted = await prepareMemoryReview(messages, {
      workId: "equal-budget", modelId: "model", memoryAccessEnvelope: envelope,
      inputBudget: budget,
      invokeModel: async () => { calls++; return new AIMessage("Nothing to save."); },
    });
    expect(admitted.status).toBe("prepared");
    expect(calls).toBe(1);
    calls = 0;
    const rejected = await prepareMemoryReview(messages, {
      workId: "over-budget", modelId: "model", memoryAccessEnvelope: envelope,
      inputBudget: budget - 1,
      invokeModel: async () => { calls++; return new AIMessage("Nothing to save."); },
    });
    expect(rejected).toMatchObject({ status: "failed", reason: "input_too_large" });
    expect(calls).toBe(0);
  });
  test("rechecks retrieved tool evidence before a second provider call", async () => {
    setup();
    const existing = memory("large-memory", "retrieved evidence ".repeat(2_000));
    activePorts.read = async () => existing;
    activePorts.search = async () => [{ ...existing, score: 1 }];
    let calls = 0;
    const result = await prepareMemoryReview([], {
      workId: "retrieved-budget", modelId: "model", memoryAccessEnvelope: envelope,
      inputBudget: measureMemoryReviewInputTokens([]) + 100,
      invokeModel: async () => {
        calls++;
        return new AIMessage({ content: "", tool_calls: [{
          name: "search_memory", args: { query: "fact" },
        }] });
      },
    });
    expect(result).toMatchObject({ status: "failed", reason: "input_too_large" });
    expect(calls).toBe(1);
  });
  test("reviews complete supplied assistant and tool evidence, with stable staged writes", async () => {
    setup();
    let firstPrompt = "";
    const invoke = model([new AIMessage({ content: "", tool_calls: [{ id: "provider-random", name: "manage_memory", args: { action: "save", content: "Prefers short replies", type: "preference" } }] }), new AIMessage("Done.")]);
    const result = await prepareMemoryReview([new HumanMessage("Remember"), new AIMessage("Completed response"), new ToolMessage({ content: "Actual result", tool_call_id: "tool" })], {
      workId: "work", attemptId: "attempt", modelId: "configured-model", memoryAccessEnvelope: envelope,
      invokeModel: async (input) => {
        if (!firstPrompt) {
          expect(input.messages[0]?.getType()).toBe("system");
          expect(input.messages[0]?.content).toContain("manage_memory");
          expect(input.messages[0]?.content).not.toContain("Actual result");
          expect(input.messages[1]?.getType()).toBe("human");
          firstPrompt = JSON.stringify(input.messages[1]!.content);
        }
        return invoke();
      },
    });
    expect(firstPrompt).toContain("Completed response");
    expect(firstPrompt).toContain("Actual result");
    expect(result.status).toBe("prepared");
    if (result.status === "prepared") expect(result.proposal.operations[0]?.operationId).toBe("work:mutation:0");
  });
  test("a constrained gateway must explicitly finish against the staged writes", async () => {
    setup();
    const previous = process.env["NAUTILO_GATEWAY_MEMORY_REVIEW_REQUIRE_TOOLS"];
    process.env["NAUTILO_GATEWAY_MEMORY_REVIEW_REQUIRE_TOOLS"] = "1";
    const finish = (decision: string) => ({ name: "finish_memory_review", args: { decision }, id: "finish" });
    const save = { name: "manage_memory", args: { action: "save", content: "A verified preference" }, id: "save" };
    const called = (...tool_calls: Array<ReturnType<typeof finish> | typeof save>) => new AIMessage({ content: "", tool_calls });
    const run = async (...responses: AIMessage[]) => prepareMemoryReview([new HumanMessage("Evidence")], {
      workId: "constrained", modelId: "gateway:test", memoryAccessEnvelope: envelope,
      invokeModel: async input => {
        expect(input.requireTool).toBe(true);
        expect(input.tools.map(tool => tool.name)).toContain("finish_memory_review");
        return model(responses)();
      },
    });
    try {
      expect(await run(called(finish("nothing_to_save")))).toMatchObject({ status: "prepared", proposal: { operations: [] } });
      expect(await run(called(save), called(finish("changes_staged")))).toMatchObject({ status: "prepared" });
      for (const response of [called(save, finish("nothing_to_save")), called(finish("changes_staged")),
        called(finish("unknown")), new AIMessage("Nothing to save.")]) {
        expect(await run(response)).toMatchObject({ status: "failed", reason: "invalid_proposal" });
      }
      expect(await run(called(save), called(finish("nothing_to_save")))).toMatchObject({ status: "failed", reason: "invalid_proposal" });
      expect(await prepareMemoryReview([], { workId: "direct", modelId: "openai:test", memoryAccessEnvelope: envelope,
        invokeModel: async input => {
          expect(input.requireTool).toBeUndefined();
          expect(input.tools.map(tool => tool.name)).not.toContain("finish_memory_review");
          return new AIMessage("Nothing to save.");
        },
      })).toMatchObject({ status: "prepared" });
    } finally {
      if (previous === undefined) delete process.env["NAUTILO_GATEWAY_MEMORY_REVIEW_REQUIRE_TOOLS"];
      else process.env["NAUTILO_GATEWAY_MEMORY_REVIEW_REQUIRE_TOOLS"] = previous;
    }
  });
  test("standalone tool reviews opt into the reasoning-capable Responses transport", async () => {
    setup();
    expect(await prepareMemoryReview([], {
      workId: "work", modelId: "openai:gpt-5.6-luna", memoryAccessEnvelope: envelope,
    })).toMatchObject({ status: "prepared", modelId: "openai:gpt-5.6-luna" });
  });
  test("only explicit successful no-change completes an empty proposal", async () => {
    setup();
    const options = { workId: "work", modelId: "model", memoryAccessEnvelope: envelope };
    for (const response of [
      new AIMessage("Nothing to save."),
      new AIMessage({ content: [{ type: "text" as const, text: "Nothing to save." }] }),
      // Installed @langchain/anthropic streaming aggregation retains adaptive
      // thinking beside the visible text in the AIMessage content array.
      new AIMessage({
        content: [
          { type: "thinking", thinking: "private reasoning", signature: "provider-signature", index: 0 },
          { type: "text", text: "Nothing to save.", index: 1 },
        ],
        response_metadata: { model_provider: "anthropic" },
      }),
      new AIMessage({
        content: [
          { type: "redacted_thinking", data: "opaque-provider-data", index: 0 },
          { type: "text", text: "Nothing to save.", index: 1 },
        ],
        response_metadata: { model_provider: "anthropic" },
      }),
      // The pinned @langchain/openai Responses converter retains the private
      // reasoning summary beside the single visible text block.
      openAINoChangeResponse(),
    ]) {
      const result = await prepareMemoryReview([], {
        ...options,
        invokeModel: model([response]),
      });
      expect(result.status).toBe("prepared");
      if (result.status === "prepared") expect(result.proposal.operations).toEqual([]);
    }
  });
  test("accepts the pinned OpenAI Responses no-change envelope after model routing", async () => {
    setup();
    for (const modelId of ["openai:gpt-5.5", "configured-routed-model"]) {
      const result = await prepareMemoryReview([], {
        workId: `work-${modelId}`,
        modelId,
        memoryAccessEnvelope: envelope,
        invokeModel: model([openAINoChangeResponse()]),
      });
      expect(result.status).toBe("prepared");
      if (result.status === "prepared") expect(result.proposal.operations).toEqual([]);
    }
  });
  test("keeps Venice and Surplus chat-completion no-change responses provider-neutral", async () => {
    setup();
    const options = { workId: "work", modelId: "model", memoryAccessEnvelope: envelope };
    for (const response of [
      new AIMessage({
        content: [{ type: "text", text: "Nothing to save." }],
        additional_kwargs: { reasoning_content: "private Venice reasoning" },
        response_metadata: { model_provider: "openai", model_name: "venice-model" },
      }),
      new AIMessage({
        content: [{ type: "text", text: "Nothing to save." }],
        additional_kwargs: { reasoning: "private Surplus reasoning" },
        response_metadata: { model_provider: "openai", model_name: "surplus-model", finish_reason: "stop" },
      }),
    ]) {
      const result = await prepareMemoryReview([], {
        ...options,
        invokeModel: model([response]),
      });
      expect(result.status).toBe("prepared");
      if (result.status === "prepared") expect(result.proposal.operations).toEqual([]);
    }
  });
  test("rejects malformed, extra, non-text, and invalid-call no-change responses", async () => {
    setup();
    const options = { workId: "work", modelId: "model", memoryAccessEnvelope: envelope };
    const invalidContents = [
      "",
      [],
      [{ type: "text" as const, text: "" }],
      [{ type: "text" as const, text: "Nothing to save." }, { type: "text" as const, text: "Extra" }],
      [{ type: "image_url" as const, image_url: { url: "data:image/png;base64," } }],
      [{ type: "text" as const, text: 42 }],
      [{ type: "thinking", thinking: "reasoning", signature: "provider-signature" }],
    ];
    for (const content of invalidContents) {
      const result = await prepareMemoryReview([], {
        ...options,
        invokeModel: model([new AIMessage({ content: content as BaseMessage["content"] })]),
      });
      expect(result).toMatchObject({ status: "failed", reason: "invalid_proposal" });
    }
    for (const response of [
      // Reasoning is never itself an explicit no-change decision.
      new AIMessage({
        content: [{ type: "thinking", thinking: "Nothing to save.", signature: "provider-signature" }],
        response_metadata: { model_provider: "anthropic" },
      }),
      // Extra visible/provider content remains invalid even when the sentinel
      // and a valid private Anthropic envelope are both present.
      new AIMessage({
        content: [
          { type: "thinking", thinking: "private reasoning", signature: "provider-signature" },
          { type: "text", text: "Nothing to save." },
          { type: "image_url", image_url: { url: "data:image/png;base64," } },
        ],
        response_metadata: { model_provider: "anthropic" },
      }),
      // Identical-looking blocks from another adapter are not granted the
      // Anthropic provider-envelope exception.
      new AIMessage({
        content: [
          { type: "thinking", thinking: "private reasoning", signature: "provider-signature" },
          { type: "text", text: "Nothing to save." },
        ],
        response_metadata: { model_provider: "openai" },
      }),
      // A malformed Anthropic reasoning block cannot be hidden from strict
      // visible-content validation.
      new AIMessage({
        content: [
          { type: "thinking", thinking: "private reasoning" },
          { type: "text", text: "Nothing to save." },
        ],
        response_metadata: { model_provider: "anthropic" },
      }),
      // OpenAI-compatible Chat Completions responses from Venice and Surplus
      // share LangChain's provider marker but not its Responses envelope.
      new AIMessage({
        content: [
          { type: "reasoning", reasoning: "private Venice reasoning" },
          { type: "text", text: "Nothing to save." },
        ],
        additional_kwargs: { reasoning_content: "private Venice reasoning" },
        response_metadata: { model_provider: "openai", model_name: "venice-model" },
      }),
      new AIMessage({
        content: [
          { type: "reasoning", reasoning: "private Surplus reasoning" },
          { type: "text", text: "Nothing to save." },
        ],
        additional_kwargs: { reasoning: "private Surplus reasoning" },
        response_metadata: { model_provider: "openai", model_name: "surplus-model", finish_reason: "stop" },
      }),
      // A Responses-looking block is not authenticated without the matching
      // completed raw reasoning envelope emitted by the pinned converter.
      new AIMessage({
        content: [
          { type: "reasoning", reasoning: "private reasoning" },
          { type: "text", text: "Nothing to save." },
        ],
        response_metadata: { model_provider: "openai", object: "response", status: "completed" },
      }),
    ]) {
      expect(await prepareMemoryReview([], {
        ...options,
        invokeModel: model([response]),
      })).toMatchObject({ status: "failed", reason: "invalid_proposal" });
    }
    expect(await prepareMemoryReview([], {
      ...options,
      invokeModel: model([new AIMessage({
        content: [{ type: "text", text: "Nothing to save." }],
        invalid_tool_calls: [{ name: "manage_memory", args: "{", error: "invalid" }],
      })]),
    })).toMatchObject({ status: "failed", reason: "invalid_proposal" });
  });
  test("rejects reasoning-only, malformed, arbitrary, and multi-text OpenAI Responses decisions", async () => {
    setup();
    const options = { workId: "work", modelId: "openai:gpt-5.5", memoryAccessEnvelope: envelope };
    const reasoningOnly = openAINoChangeResponse();
    reasoningOnly.content = reasoningOnly.content.slice(0, 1);
    const malformed = openAINoChangeResponse();
    malformed.content = [
      { type: "reasoning", reasoning: 42 },
      { type: "text", text: "Nothing to save." },
    ];
    const arbitrary = openAINoChangeResponse();
    arbitrary.content = [
      ...(arbitrary.content as Exclude<BaseMessage["content"], string>),
      { type: "image_url", image_url: { url: "data:image/png;base64," } },
    ];
    const arbitraryProviderOutput = openAINoChangeResponse([{
      type: "web_search_call", id: "search_memory_review", status: "completed",
    }]);
    const duplicateReasoning = openAINoChangeResponse();
    const blocks = duplicateReasoning.content as Exclude<BaseMessage["content"], string>;
    duplicateReasoning.content = [blocks[0]!, ...blocks];
    const multipleText = openAINoChangeResponse();
    multipleText.content = [
      ...(multipleText.content as Exclude<BaseMessage["content"], string>),
      { type: "text", text: "Extra" },
    ];
    for (const response of [
      reasoningOnly, malformed, arbitrary, arbitraryProviderOutput, duplicateReasoning, multipleText,
    ]) {
      expect(await prepareMemoryReview([], {
        ...options,
        invokeModel: model([response]),
      })).toMatchObject({ status: "failed", reason: "invalid_proposal" });
    }
  });
  test("Anthropic private reasoning does not displace strict tool-call completion", async () => {
    setup();
    const result = await prepareMemoryReview([], {
      workId: "work", modelId: "model", memoryAccessEnvelope: envelope,
      invokeModel: model([
        new AIMessage({
          content: [{ type: "thinking", thinking: "private reasoning", signature: "provider-signature" }],
          tool_calls: [{ name: "manage_memory", args: { action: "save", content: "Fact" } }],
          response_metadata: { model_provider: "anthropic" },
        }),
        new AIMessage({
          content: [
            { type: "thinking", thinking: "private reasoning", signature: "provider-signature" },
            { type: "text", text: "Done." },
          ],
          response_metadata: { model_provider: "anthropic" },
        }),
      ]),
    });
    expect(result.status).toBe("prepared");
    if (result.status === "prepared") expect(result.proposal.operations).toHaveLength(1);
  });
  test("reports content-free exposure before the next paid call and publication", async () => {
    setup();
    const existing = memory();
    activePorts.read = async () => existing;
    activePorts.search = async () => [{ ...existing, score: 1 }];
    const observations: unknown[] = [];
    const result = await prepareMemoryReview([], {
      workId: "work", modelId: "model", memoryAccessEnvelope: envelope,
      onModelExposure: (snapshots) => { observations.push(snapshots); },
      invokeModel: model([
        new AIMessage({ content: "", tool_calls: [{
          name: "search_memory", args: { query: "fact" },
        }] }),
        new AIMessage("Nothing to save."),
      ]),
    });
    expect(result.status).toBe("prepared");
    expect(observations).toHaveLength(3);
    expect(observations[0]).toEqual([]);
    expect(observations[1]).toEqual([expect.objectContaining({ memoryId: existing.id })]);
    expect(observations[2]).toEqual(observations[1]);
    expect(JSON.stringify(observations)).not.toContain(existing.content);
  });
  test("freezes canonical initial and retrieved dependencies on prepared writes", async () => {
    setup();
    const existing = memory();
    activePorts.read = async () => existing;
    activePorts.search = async () => [{ ...existing, score: 1 }];
    const initial = {
      kind: "source" as const,
      sourceKind: "message",
      logicalSourceRef: "message:41",
      observedRevision: "3",
      observedContentFingerprint: "sha256:message",
      terminalAuthorityLeafHandle: "ns",
    };
    const retrieved = {
      kind: "source" as const,
      sourceKind: "memory",
      logicalSourceRef: "memory:10000000-0000-4000-8000-000000000001",
      observedRevision: "5",
      observedContentFingerprint: "hmac-sha256:memory",
      terminalAuthorityLeafHandle: "ns",
    };
    const result = await prepareMemoryReview([], {
      workId: "work",
      modelId: "model",
      memoryAccessEnvelope: envelope,
      modelExposureDependencies: [initial],
      resolveMemoryExposureDependencies: async (snapshots) =>
        snapshots.length === 0 ? [] : [retrieved],
      invokeModel: model([
        new AIMessage({ content: "", tool_calls: [{
          name: "search_memory", args: { query: "fact" },
        }] }),
        new AIMessage({ content: "", tool_calls: [{
          name: "manage_memory",
          args: { action: "save", content: "New fact" },
        }] }),
        new AIMessage("Done."),
      ]),
    });

    expect(result.status).toBe("prepared");
    if (result.status !== "prepared") throw new Error("expected preparation");
    expect(result.proposal.operations).toHaveLength(1);
    expect(result.proposal.modelExposureDependencies).toEqual([
      retrieved,
      initial,
    ]);
  });
  test("stops before the next model call when retrieved Memory changes", async () => {
    setup();
    const existing = memory();
    let reads = 0;
    activePorts.read = async () => {
      reads += 1;
      return reads === 1 ? existing : { ...existing, content: "Changed" };
    };
    activePorts.search = async () => [{ ...existing, score: 1 }];
    let modelCalls = 0;
    const result = await prepareMemoryReview([], {
      workId: "work", modelId: "model", memoryAccessEnvelope: envelope,
      invokeModel: async () => {
        modelCalls += 1;
        return new AIMessage({ content: "", tool_calls: [{
          name: "search_memory", args: { query: "fact" },
        }] });
      },
    });
    expect(result).toMatchObject({ status: "failed", reason: "source_changed" });
    expect(modelCalls).toBe(1);
  });
  test("iteration exhaustion discards staged writes instead of reporting no-change", async () => {
    setup();
    const result = await prepareMemoryReview([], { workId: "work", modelId: "model", memoryAccessEnvelope: envelope, maxIterations: 1,
      invokeModel: model([new AIMessage({ content: "", tool_calls: [{ name: "manage_memory", args: { action: "save", content: "Fact" } }] })]),
    });
    expect(result).toMatchObject({ status: "failed", reason: "iteration_exhausted" });
    expect(result).not.toHaveProperty("proposal");
  });
  test("denied targets, embedding and provider failures expose content-free reasons", async () => {
    setup();
    const options = { workId: "work", modelId: "model", memoryAccessEnvelope: envelope };
    const denied = await prepareMemoryReview([], { ...options, invokeModel: model([new AIMessage({ content: "", tool_calls: [{ name: "manage_memory", args: { action: "remove", memory_id: "denied" } }] })]) });
    expect(denied).toMatchObject({ status: "failed", reason: "memory_unavailable" });
    activePorts.embed = async () => { throw new Error("secret provider body"); };
    const embedding = await prepareMemoryReview([], { ...options, invokeModel: model([new AIMessage({ content: "", tool_calls: [{ name: "manage_memory", args: { action: "save", content: "Fact" } }] })]) });
    expect(embedding).toMatchObject({ status: "failed", reason: "embedding_failed" });
    const provider = await prepareMemoryReview([], { ...options, invokeModel: async () => { throw new Error("secret provider body"); } });
    expect(provider).toMatchObject({ status: "failed", reason: "provider_failed" });
    const uncertain = await prepareMemoryReview([], { ...options, invokeModel: async () => { throw new MemoryProviderOutcomeUnknownError(); } });
    expect(uncertain).toMatchObject({ status: "failed", reason: "provider_outcome_unknown" });
    expect(JSON.stringify(provider)).not.toContain("secret");
  });
  test("cancelled attempts do not open staging or accept late model responses", async () => {
    setup();
    const controller = new AbortController(); controller.abort();
    expect(await prepareMemoryReview([], { workId: "work", modelId: "model", memoryAccessEnvelope: envelope, signal: controller.signal })).toMatchObject({ status: "failed", reason: "cancelled" });
    expect(createCount).toBe(0);
    const late = new AbortController();
    expect(await prepareMemoryReview([], { workId: "work", modelId: "model", memoryAccessEnvelope: envelope, signal: late.signal,
      invokeModel: async () => { late.abort(); return new AIMessage("Nothing to save."); },
    })).toMatchObject({ status: "failed", reason: "cancelled" });
  });
  test("exit flush preserves its enable and minimum turns and prepares through the same transform", async () => {
    setup();
    setConfigOverrides({ nautilo_exit_flush_enabled: true, nautilo_flush_min_turns: 2 });
    const options = { workId: "flush", modelId: "flush-model", memoryAccessEnvelope: envelope, invokeModel: model([new AIMessage("Nothing to save.")]) };
    expect(await runExitFlush([new HumanMessage("one")], options)).toEqual({ status: "skipped", turns: 1 });
    expect((await runExitFlush([new HumanMessage("one"), new HumanMessage("two")], options)).status).toBe("prepared");
  });
  test("embedding work inherits Room, Agent and attempt cost correlation", async () => {
    setup();
    const contexts: unknown[] = [];
    activePorts.embed = async () => { contexts.push(getUsageContext()); return embedding; };
    await prepareMemoryReview([], { workId: "work", attemptId: "attempt", modelId: "model", memoryAccessEnvelope: envelope,
      invokeModel: model([new AIMessage({ content: "", tool_calls: [{ name: "manage_memory", args: { action: "save", content: "Fact" } }] }), new AIMessage("Done.")]),
    });
    expect(contexts).toEqual([{ callType: "memory_review", userId: "human", roomId: "room", metadata: { workId: "work", attemptId: "attempt", agentId: "agent" } }]);
    expect(getUsageContext()).toBeUndefined();
  });

});
