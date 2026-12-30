import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { Command, MemorySaver } from "@langchain/langgraph";
import { ToolCatalog, clearToolCatalog, initToolCatalog } from "@nautilo/catalog";
import type { PolicyResolver } from "@nautilo/trust";
import { z } from "zod";
import type { ChatModel } from "../../src/providers/types";
import type { RebuildForegroundContext } from "../../src/graph/foreground-context-refresh";
import type { CapabilityFundingSession } from "../../src/runtime/capability-funding";
import type { ForegroundChatFundingSession } from "../../src/runtime/foreground-chat-funding";

// Exercise the compiled production graph and real tool node. Only persistent
// preferences, provider credential admission, and model generation are
// replaced; this fixture has no database, network, or external service.
const previousToolCallLogging = process.env["NAUTILO_LOG_TOOL_CALLS"];
process.env["NAUTILO_LOG_TOOL_CALLS"] = "false";
const unexpectedIo: string[] = [];
function rejectExternalIo(operation: string): never {
  unexpectedIo.push(operation);
  throw new Error(`External I/O is forbidden in the graph fixture: ${operation}`);
}
const previousFetch = globalThis.fetch;
globalThis.fetch = mock(async () => rejectExternalIo("fetch")) as unknown as typeof fetch;
const actualDb = await import("@nautilo/db");
const actualTrust = await import("@nautilo/trust");
mock.module("@nautilo/db", () => ({
  ...actualDb,
  agentDb: new Proxy({}, {
    get: (_target, property) => rejectExternalIo(`agentDb.${String(property)}`),
  }),
  getRoomAgentModelControlSelection: async () => null,
  getProfileDefaultModelControlSelection: async () => null,
  getCachedServerModelConfigRow: () => null,
  kickServerModelConfigRefresh: () => {},
}));
mock.module("@nautilo/trust", () => ({
  ...actualTrust,
  assertCanUseServerProviderCredentials: async () => {},
}));

// A stub provider does not bypass fallback preference reads. Leaving this
// reader live silently waits for unavailable Postgres before EVERY model call.
mock.module("../../src/utils/resolve-fallback-policy", () => ({
  resolveFallbackPolicy: async () => ({ enabled: false, chain: [] }),
}));
const actualModelCache = await import("../../src/utils/model-context-cache");
const projectModelCache = actualModelCache.projectPreparedMessagesForModelCache;
let changeAttemptProjection: ((messages: BaseMessage[]) => BaseMessage[]) | undefined;
mock.module("../../src/utils/model-context-cache", () => ({
  ...actualModelCache,
  projectPreparedMessagesForModelCache: (...args: Parameters<typeof projectModelCache>) => {
    const projected = projectModelCache(...args);
    return changeAttemptProjection?.(projected) ?? projected;
  },
}));
const { configureRuntimeModelCatalog, resetRuntimeModelCatalog } = await import(
  "../../src/config/model-catalog/runtime-catalog"
);
configureRuntimeModelCatalog({ catalogPointerUrl: null });

const { createNautiloGraph } = await import("../../src/agent/graph");
const { streamForegroundGraph } = await import("../../src/graph/foreground-context-refresh");
const {
  ROOM_JOURNAL_CONTEXT_HEADER,
  bindForegroundJournalReceipt,
  foregroundJournalMetadata,
  iterateWithForegroundJournalReceipts,
  setForegroundJournalResolver,
} = await import("../../src/memory/foreground-journal");
const { getCapabilityFundingSession } = await import("../../src/runtime/capability-funding");
const { __setStubModelForTests: setStubModel } = await import("../../src/providers/universal");
const { _resetAgentTurnContextsForTests } = await import("../../src/runtime/turn-context");
const previousTestMode = process.env["NAUTILO_TEST_MODE"];

const policy: PolicyResolver = {
  resolveContext: async () => { throw new Error("unused in graph fixture"); },
  buildEnvelope: async () => { throw new Error("unused in graph fixture"); },
  checkToolAccess: async () => ({ type: "allow" }),
  routeApproval: async () => ({ type: "prove_it", approvers: [] }),
};

function graphInput(request: HumanMessage): Record<string, unknown> {
  return {
    messages: [request],
    model: "openai:gpt-5.5-2026-04-23",
    userId: "refresh-owner",
    causalHumanUserId: "refresh-owner",
    agentId: "refresh-agent",
    actorRole: "owner",
    roomId: "refresh-room",
    turnId: "refresh-turn",
    foregroundContextRefreshEligible: true,
    foregroundContextRefreshSource: { acceptedMessages: [request] },
    memoryAccessEnvelope: {
      ownerId: "refresh-owner",
      actorId: "refresh-owner",
      agentId: "refresh-agent",
      roomId: "refresh-room",
      readableNamespaces: [],
      mutableNamespaces: [],
      writableNamespaces: [],
      toolPolicy: { fixture_step: "allow" },
    },
  };
}

function messageCharacters(messages: readonly unknown[]): number {
  let total = 0;
  for (const message of messages) {
    if (typeof message === "string") total += message.length;
    else if (message && typeof message === "object" && "content" in message) {
      total += JSON.stringify(message.content).length;
    }
  }
  return total;
}

function installStepTool(
  execute: (sequence: number) => Promise<string> | string,
  approval: "none" | "confirm" = "none",
  name = "fixture_step",
): void {
  const catalog = new ToolCatalog();
  const schema = z.object({ sequence: z.number().int().positive() });
  catalog.register({
    name,
    category: "development",
    trustTier: "standard",
    impact: "read-only",
    exposure: "core",
    requiresApproval: approval === "confirm",
    ...(approval === "confirm" ? { approvalLevel: "confirm" as const } : {}),
    resultScanPolicy: "never",
    factory: () => new DynamicStructuredTool({
      name,
      description: "Advance one deterministic test step.",
      schema,
      func: async (input: unknown) => execute(schema.parse(input).sequence),
    }),
  });
  initToolCatalog(catalog);
}

function providerStepResponse(
  assistantId: string,
  providerCallId: string,
  sequence: number,
  visibleText: string,
): AIMessage {
  return new AIMessage({
    id: assistantId,
    content: [
      { type: "text", text: visibleText },
      {
        type: "tool_use",
        id: providerCallId,
        name: "fixture_step",
        input: { sequence },
      },
    ],
    tool_calls: [{
      id: providerCallId,
      name: "fixture_step",
      args: { sequence },
    }],
    additional_kwargs: {
      tool_calls: [{
        id: providerCallId,
        type: "function",
        function: {
          name: "fixture_step",
          arguments: JSON.stringify({ sequence }),
        },
      }],
    },
  });
}

function nativeProviderStepResponse(
  assistantId: string,
  providerCallId: string | undefined,
  itemId: string | undefined,
  sequence: number,
  overrides: Record<string, unknown> = {},
): AIMessage {
  const toolCall = {
    ...(providerCallId === undefined ? {} : { id: providerCallId }),
    ...(itemId === undefined ? {} : { call_id: itemId }),
    name: "fixture_step",
    args: { sequence },
    type: "tool_call",
    isComputerTool: true,
    status: "completed",
    pending_safety_checks: [{ id: `opaque-check-${sequence}` }],
    ...overrides,
  } as unknown as NonNullable<AIMessage["tool_calls"]>[number];
  return new AIMessage({
    id: assistantId,
    content: "",
    tool_calls: [toolCall],
  });
}

function assertCallRepresentationsMatch(message: AIMessage): string[] {
  const structuredCalls = message.tool_calls ?? [];
  const structuredIds = structuredCalls.flatMap((call) =>
    typeof call.id === "string" ? [call.id] : [],
  );
  expect(structuredIds).toHaveLength(structuredCalls.length);
  const contentIds = Array.isArray(message.content)
    ? message.content.flatMap((block) =>
      block && typeof block === "object"
        && "type" in block && block.type === "tool_use"
        && "id" in block && typeof block.id === "string"
        ? [block.id]
        : [])
    : [];
  const raw = message.additional_kwargs?.["tool_calls"];
  const rawIds = Array.isArray(raw)
    ? raw.flatMap((call) =>
      call && typeof call === "object"
        && "id" in call && typeof call.id === "string"
        ? [call.id]
        : [])
    : [];
  expect(contentIds).toEqual(structuredIds);
  expect(rawIds).toEqual(structuredIds);
  return structuredIds;
}

const activeRuns: Array<{ controller: AbortController; settled: Promise<void> }> = [];

function drainGraph(...[graph, input, config, options]: Parameters<typeof streamForegroundGraph>): Promise<void> {
  const controller = new AbortController();
  const requestedSignal = config["signal"];
  const run = (async () => {
    for await (const _event of streamForegroundGraph(graph, input, {
      ...config,
      signal: requestedSignal instanceof AbortSignal
        ? AbortSignal.any([controller.signal, requestedSignal]) : controller.signal,
    }, options)) {
      // Exercise every production graph event, including checkpoint completion.
    }
  })();
  // Handle rejection immediately, even if the runner times out before the test
  // can await it. Teardown drains this same run before replacing global stubs.
  activeRuns.push({ controller, settled: run.then(() => {}, () => {}) });
  return run;
}

async function abortAndDrainGraphRuns(): Promise<void> {
  for (const { controller } of activeRuns) controller.abort();
  await Promise.all(activeRuns.map(({ settled }) => settled));
  activeRuns.length = 0;
}

beforeEach(() => {
  unexpectedIo.length = 0;
  changeAttemptProjection = undefined;
  process.env["NAUTILO_TEST_MODE"] = "stub";
  setStubModel(null);
  clearToolCatalog();
  _resetAgentTurnContextsForTests();
});

afterEach(async () => {
  await abortAndDrainGraphRuns();
  // Detect accidental I/O even when a production best-effort reader swallowed
  // the guard's exception and returned an apparently successful fallback.
  expect(unexpectedIo).toEqual([]);
});

afterAll(() => {
  globalThis.fetch = previousFetch;
  resetRuntimeModelCatalog();
  setStubModel(null);
  clearToolCatalog();
  _resetAgentTurnContextsForTests();
  if (previousTestMode === undefined) delete process.env["NAUTILO_TEST_MODE"];
  else process.env["NAUTILO_TEST_MODE"] = previousTestMode;
  if (previousToolCallLogging === undefined) delete process.env["NAUTILO_LOG_TOOL_CALLS"];
  else process.env["NAUTILO_LOG_TOOL_CALLS"] = previousToolCallLogging;
  mock.restore();
});

test("compiled graph carries the latest completed receipt through more than one hundred fitting refreshes", async () => {
  const cycleCount = 101;
  const executions: number[] = [];
  const providerCharacters: number[] = [];
  let modelCalls = 0;
  let finalResponses = 0;
  installStepTool((sequence) => {
    executions.push(sequence);
    return `completed:${sequence}`;
  });
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async (messages) => {
      providerCharacters.push(messageCharacters(messages));
      modelCalls += 1;
      const completedSequences = messages.flatMap((message) => {
        if (!ToolMessage.isInstance(message) || typeof message.content !== "string") return [];
        const match = /^completed:(\d+)$/.exec(message.content);
        return match?.[1] === undefined ? [] : [Number(match[1])];
      });
      const latestCompleted = completedSequences.at(-1) ?? 0;
      if (latestCompleted < cycleCount) {
        const sequence = latestCompleted + 1;
        return new AIMessage({
          id: `assistant-step-${sequence}`,
          content: `Visible progress ${sequence}.`,
          tool_calls: [{
            id: `tool-step-${sequence}`,
            name: "fixture_step",
            args: { sequence },
          }],
        });
      }
      finalResponses += 1;
      return new AIMessage({ id: "assistant-final", content: "All steps complete." });
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);
  const request = new HumanMessage({ id: "accepted-long-run", content: "Run every step." });
  const config = {
    configurable: { thread_id: "foreground-refresh-long-run" },
    recursionLimit: 5_000,
    version: "v2",
  };
  let refreshes = 0;
  await drainGraph(graph, graphInput(request), config, {
    rebuildForegroundContext: async ({ state, request: refresh }) => {
      refreshes += 1;
      expect(refresh.reason).toBe("visible_assistant_text");
      const latestCall = [...state.messages].reverse().find((message) =>
        AIMessage.isInstance(message) && message.tool_calls?.length);
      expect(latestCall && AIMessage.isInstance(latestCall)).toBe(true);
      if (!latestCall || !AIMessage.isInstance(latestCall)) {
        throw new Error("refresh did not contain a completed tool call");
      }
      const receipts = (latestCall.tool_calls ?? []).map((call) => {
        const paired = state.messages.filter((message): message is ToolMessage =>
          ToolMessage.isInstance(message) && message.tool_call_id === call.id);
        expect(paired).toHaveLength(1);
        return paired[0]!;
      });
      // Rebuild the smallest complete provider-visible cycle. The model above
      // has no hidden progress counter: forgetting this receipt repeats the
      // same step and makes the execution assertion fail.
      return [request, latestCall, ...receipts];
    },
  });

  expect(refreshes).toBe(cycleCount);
  expect(modelCalls).toBe(cycleCount + 1);
  expect(finalResponses).toBe(1);
  expect(executions).toEqual(Array.from({ length: cycleCount }, (_, index) => index + 1));
  expect(Math.max(...providerCharacters)).toBeLessThan(100_000);
  const checkpoint = await graph.getState(config);
  const messages = checkpoint?.values["messages"] as BaseMessage[];
  expect(messages.filter((message) => message.id === "assistant-final")).toHaveLength(1);
  expect(checkpoint?.values["foregroundContextRefresh"]).toBeNull();
}, 60_000);

test("compiled graph preserves pinned capability funding across a context refresh", async () => {
  const observed: string[] = [];
  const capabilityFunding: CapabilityFundingSession = {
    humanUserId: "refresh-owner",
    parentFundingKind: "server",
    async resolveModel() { throw new Error("unused"); },
    async openModel() { throw new Error("unused"); },
    async openService() { throw new Error("unused"); },
  };
  const fundingSession: ForegroundChatFundingSession = {
    kind: "server",
    admission: {
      modelId: "openai:gpt-5.5-2026-04-23",
      binding: { kind: "server", providerRoute: "openai" },
    },
    capabilityFunding,
    async recheckAttempt() {},
    async runAttempt(_modelId, run) {
      expect(getCapabilityFundingSession()).toBe(capabilityFunding);
      observed.push("attempt");
      return run({
        usageFunding: {
          kind: "server",
          humanUserId: "refresh-owner",
          providerRoute: "openai",
        },
      });
    },
  };
  installStepTool(() => {
    expect(getCapabilityFundingSession()).toBe(capabilityFunding);
    observed.push("tool");
    return "completed";
  });
  let modelCalls = 0;
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async () => {
      expect(getCapabilityFundingSession()).toBe(capabilityFunding);
      modelCalls += 1;
      observed.push(`model:${modelCalls}`);
      return modelCalls === 1
        ? new AIMessage({
            id: "assistant-funded-step",
            content: "Visible funded progress.",
            tool_calls: [{ id: "funded-step", name: "fixture_step", args: { sequence: 1 } }],
          })
        : new AIMessage({ id: "assistant-funded-final", content: "Funded work complete." });
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy, {
    foregroundChatFundingSession: fundingSession,
  });
  const request = new HumanMessage({ id: "accepted-funded", content: "Run the funded step." });
  let refreshes = 0;
  await drainGraph(graph, graphInput(request), {
    configurable: { thread_id: "foreground-refresh-funded" },
    recursionLimit: 200,
    version: "v2",
  }, {
    rebuildForegroundContext: async () => {
      refreshes += 1;
      return [request];
    },
  });

  expect(refreshes).toBe(1);
  expect(observed).toEqual(["attempt", "model:1", "tool", "attempt", "model:2"]);
  const checkpoint = await graph.getState({ configurable: { thread_id: "foreground-refresh-funded" } });
  expect(checkpoint?.values["foregroundFundingSnapshot"]).toEqual(fundingSession.admission);
});

test("compiled graph refreshes tool-only pressure before a doomed provider call", async () => {
  const providerCharacters: number[] = [];
  let executions = 0;
  let modelCalls = 0;
  installStepTool(() => {
    executions += 1;
    return "x".repeat(4_200_000);
  });
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async (messages) => {
      providerCharacters.push(messageCharacters(messages));
      modelCalls += 1;
      if (modelCalls === 1) {
        return new AIMessage({
          id: "assistant-pressure-tool",
          content: "",
          tool_calls: [{ id: "pressure-tool", name: "fixture_step", args: { sequence: 1 } }],
        });
      }
      if (modelCalls === 2) {
        return new AIMessage({ id: "assistant-pressure-final", content: "Pressure handled." });
      }
      throw new Error("Unexpected provider replay after pressure refresh");
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);
  const request = new HumanMessage({ id: "accepted-pressure", content: "Read the large result once." });
  const config = {
    configurable: { thread_id: "foreground-refresh-pressure" },
    recursionLimit: 200,
    version: "v2",
  };
  const reasons: string[] = [];
  await drainGraph(graph, graphInput(request), config, {
    rebuildForegroundContext: async ({ request: refresh }) => {
      reasons.push(refresh.reason);
      return [request];
    },
  });

  expect(reasons).toEqual(["context_pressure"]);
  expect(executions).toBe(1);
  expect(modelCalls).toBe(2);
  expect(providerCharacters).toHaveLength(2);
  expect(providerCharacters[1]!).toBeLessThan(100_000);
});

test("compiled graph rejects an unchanged oversized rebuild without refreshing again", async () => {
  let modelCalls = 0;
  let rebuilds = 0;
  installStepTool(() => "x".repeat(4_200_000));
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async () => {
      modelCalls += 1;
      return new AIMessage({
        id: "assistant-unchanged-tool",
        content: "",
        tool_calls: [{ id: "unchanged-tool", name: "fixture_step", args: { sequence: 1 } }],
      });
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);
  const request = new HumanMessage({ id: "accepted-unchanged", content: "Read the large result once." });
  const config = {
    configurable: { thread_id: "foreground-refresh-unchanged" },
    recursionLimit: 200,
    version: "v2",
  };
  const run = async () => {
    await drainGraph(graph, graphInput(request), config, {
      rebuildForegroundContext: async ({ state, request: refresh }) => {
        rebuilds += 1;
        expect(refresh.reason).toBe("context_pressure");
        return state.messages;
      },
    });
  };

  expect(run()).rejects.toMatchObject({ code: "NAUTILO_PREPARED_CONTEXT_EXCEEDED" });
  expect(rebuilds).toBe(1);
  expect(modelCalls).toBe(1);
});

test("compiled graph parks a visible question and refreshes only after the resumed reply", async () => {
  installStepTool(() => "unused");
  const providerHumanMessages: string[][] = [];
  let modelCalls = 0;
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async (messages) => {
      providerHumanMessages.push(messages.flatMap((message) =>
        HumanMessage.isInstance(message) && typeof message.content === "string"
          ? [message.content]
          : []));
      modelCalls += 1;
      return modelCalls === 1
        ? new AIMessage({ id: "assistant-question", content: "Which option should I use?" })
        : new AIMessage({ id: "assistant-answer", content: "I used the first option." });
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);
  const request = new HumanMessage({ id: "accepted-await", content: "Choose an option with me." });
  const config = {
    configurable: { thread_id: "foreground-refresh-await-reply" },
    recursionLimit: 200,
    version: "v2",
  };
  const input = {
    ...graphInput(request),
    awaitResponse: true,
    awaitRoomId: "refresh-room",
    awaitFromUserIds: ["refresh-owner"],
    awaitTaskId: "task",
    awaitTaskRunId: "run",
    awaitOwnerId: "refresh-owner",
  };
  let rebuilds = 0;
  const rebuild: RebuildForegroundContext = async ({ state }) => {
    rebuilds += 1;
    const humans = state.messages.filter((message) => HumanMessage.isInstance(message));
    expect(humans.map((message) => message.content)).toContain("Use the first option.");
    return humans;
  };

  await drainGraph(graph, input, config, {
    rebuildForegroundContext: rebuild,
  });
  expect(rebuilds).toBe(0);
  expect(modelCalls).toBe(1);

  await drainGraph(
    graph,
    new Command({ resume: { reply: "Use the first option.", fromUserId: "refresh-owner" } }),
    config,
    { rebuildForegroundContext: rebuild },
  );
  expect(rebuilds).toBe(1);
  expect(modelCalls).toBe(2);
  expect(providerHumanMessages[1]).toEqual([
    "Choose an option with me.",
    "Use the first option.",
  ]);
});

test("fresh repeated provider call ids stay distinct through model cycles, refresh, and a later user turn", async () => {
  const providerCallId = "provider-reused-call";
  const executions: number[] = [];
  installStepTool((sequence) => {
    executions.push(sequence);
    return "identical-result";
  });
  let modelCalls = 0;
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async () => {
      modelCalls += 1;
      if (modelCalls === 1 || modelCalls === 2 || modelCalls === 4) {
        return providerStepResponse(
          `assistant-call-${modelCalls}`,
          providerCallId,
          1,
          `Visible progress ${modelCalls}.`,
        );
      }
      if (modelCalls === 3 || modelCalls === 5) {
        return new AIMessage({
          id: `assistant-final-${modelCalls}`,
          content: `Finished turn ${modelCalls === 3 ? 1 : 2}.`,
        });
      }
      throw new Error("Unexpected provider cycle");
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);
  const firstRequest = new HumanMessage({ id: "accepted-identity-first", content: "Run twice." });
  const config = {
    configurable: { thread_id: "canonical-tool-identity-across-turns" },
    recursionLimit: 200,
    version: "v2",
  };
  const refreshedCallIds: string[] = [];
  const rebuild: RebuildForegroundContext = async ({ state }) => {
    const latest = [...state.messages].reverse().find((message) =>
      AIMessage.isInstance(message) && message.tool_calls?.length);
    expect(latest && AIMessage.isInstance(latest)).toBe(true);
    if (latest && AIMessage.isInstance(latest)) {
      const [callId] = assertCallRepresentationsMatch(latest);
      expect(callId).toBeDefined();
      expect(state.messages.filter((message) =>
        ToolMessage.isInstance(message) && message.tool_call_id === callId)).toHaveLength(1);
      refreshedCallIds.push(callId!);
    }
    return state.messages.filter((message) => HumanMessage.isInstance(message));
  };

  await drainGraph(graph, graphInput(firstRequest), config, {
    rebuildForegroundContext: rebuild,
  });
  const secondRequest = new HumanMessage({ id: "accepted-identity-second", content: "Run once more." });
  await drainGraph(graph, {
    ...graphInput(secondRequest),
    turnId: "refresh-turn-second",
  }, config, {
    rebuildForegroundContext: rebuild,
  });

  expect(modelCalls).toBe(5);
  expect(executions).toEqual([1, 1, 1]);
  expect(refreshedCallIds).toHaveLength(3);
  expect(new Set(refreshedCallIds).size).toBe(3);
});

test("same-response duplicate provider ids execute as separate canonical invocations", async () => {
  const providerCallId = "provider-duplicate-in-batch";
  const executions: number[] = [];
  installStepTool((sequence) => {
    executions.push(sequence);
    return `completed:${sequence}`;
  });
  let modelCalls = 0;
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async () => {
      modelCalls += 1;
      if (modelCalls > 1) {
        return new AIMessage({ id: "assistant-batch-final", content: "Both calls completed." });
      }
      return new AIMessage({
        id: "assistant-batch",
        content: [
          { type: "tool_use", id: providerCallId, name: "fixture_step", input: { sequence: 1 } },
          { type: "tool_use", id: providerCallId, name: "fixture_step", input: { sequence: 2 } },
        ],
        tool_calls: [
          { id: providerCallId, name: "fixture_step", args: { sequence: 1 } },
          { id: providerCallId, name: "fixture_step", args: { sequence: 2 } },
        ],
        additional_kwargs: {
          tool_calls: [1, 2].map((sequence) => ({
            id: providerCallId,
            type: "function",
            function: { name: "fixture_step", arguments: JSON.stringify({ sequence }) },
          })),
        },
      });
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);
  const config = {
    configurable: { thread_id: "canonical-tool-identity-same-response" },
    recursionLimit: 200,
    version: "v2",
  };
  await drainGraph(
    graph,
    graphInput(new HumanMessage({ id: "accepted-batch", content: "Run both steps." })),
    config,
  );

  expect(executions).toEqual([1, 2]);
    const checkpoint = await graph.getState(config);
    expect(checkpoint).toBeDefined();
    if (checkpoint === undefined) {
      throw new Error("Duplicate-call graph did not persist a checkpoint");
    }
    const messages = checkpoint.values["messages"] as BaseMessage[];
  const callMessage = messages.find((message): message is AIMessage =>
    AIMessage.isInstance(message) && message.id === "assistant-batch");
    expect(callMessage).toBeDefined();
    if (callMessage === undefined) {
      throw new Error("Duplicate-call graph did not persist its AI response");
    }
    const canonicalIds = assertCallRepresentationsMatch(callMessage);
  expect(canonicalIds).toHaveLength(2);
  expect(new Set(canonicalIds).size).toBe(2);
  for (const canonicalId of canonicalIds) {
    expect(messages.filter((message) =>
      ToolMessage.isInstance(message) && message.tool_call_id === canonicalId)).toHaveLength(1);
  }
});

test("compiled graph rejects malformed native provider metadata before an actionable tool runs", async () => {
  let executions = 0;
  installStepTool(() => {
    executions += 1;
    return "unexpected";
  });
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async () => nativeProviderStepResponse(
      "assistant-native-malformed",
      "native-provider-call",
      "native-item",
      1,
      { pending_safety_checks: undefined },
    ),
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);

  const error = await drainGraph(
    graph,
    graphInput(new HumanMessage({ id: "accepted-native-malformed", content: "Run it." })),
    { configurable: { thread_id: "native-malformed-before-effect" }, recursionLimit: 200, version: "v2" },
  ).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("missing required provider metadata");
  expect(executions).toBe(0);
});

test("compiled graph rejects sibling native provider ID reuse before actionable tools run", async () => {
  const executions: number[] = [];
  installStepTool((sequence) => {
    executions.push(sequence);
    return "unexpected";
  });
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async () => {
      const first = nativeProviderStepResponse(
        "assistant-native-siblings",
        "native-provider-reused",
        "native-item-one",
        1,
      ).tool_calls![0]!;
      const second = nativeProviderStepResponse(
        "assistant-native-siblings",
        "native-provider-reused",
        "native-item-two",
        2,
      ).tool_calls![0]!;
      return new AIMessage({ id: "assistant-native-siblings", content: "", tool_calls: [first, second] });
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);

  const error = await drainGraph(
    graph,
    graphInput(new HumanMessage({ id: "accepted-native-siblings", content: "Run both." })),
    { configurable: { thread_id: "native-siblings-before-effect" }, recursionLimit: 200, version: "v2" },
  ).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("Ambiguous admitted OpenAI computer call provider ID");
  expect(executions).toEqual([]);
});

test("compiled graph rejects native provider ID reuse from exact model history before the second effect", async () => {
  const executions: number[] = [];
  installStepTool((sequence) => {
    executions.push(sequence);
    return `completed:${sequence}`;
  });
  let modelCalls = 0;
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async () => {
      modelCalls += 1;
      return nativeProviderStepResponse(
        `assistant-native-history-${modelCalls}`,
        "native-provider-reused",
        `native-item-${modelCalls}`,
        modelCalls,
      );
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);

  const error = await drainGraph(
    graph,
    graphInput(new HumanMessage({ id: "accepted-native-history", content: "Run twice." })),
    { configurable: { thread_id: "native-history-before-second-effect" }, recursionLimit: 200, version: "v2" },
  ).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("Ambiguous admitted OpenAI computer call provider ID");
  expect(modelCalls).toBe(2);
  expect(executions).toEqual([1]);
});

test("compiled graph rejects a native ID colliding with ordinary model history before its effect", async () => {
  const executions: number[] = [];
  installStepTool((sequence) => {
    executions.push(sequence);
    return `completed:${sequence}`;
  });
  let modelCalls = 0;
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async (messages) => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return new AIMessage({
          id: "assistant-ordinary-history",
          content: "",
          tool_calls: [{
            id: "ordinary-provider-id",
            name: "fixture_step",
            args: { sequence: 1 },
            type: "tool_call",
          }],
        });
      }
      const priorCallId = messages.flatMap((message) =>
        AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
        .find((call) => call.name === "fixture_step")?.id;
      if (!priorCallId) throw new Error("expected prepared ordinary call history");
      return nativeProviderStepResponse(
        "assistant-native-cross-kind",
        priorCallId,
        "native-cross-kind-item",
        2,
      );
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), policy);

  const error = await drainGraph(
    graph,
    graphInput(new HumanMessage({ id: "accepted-native-cross-kind", content: "Run twice." })),
    { configurable: { thread_id: "native-cross-kind-before-effect" }, recursionLimit: 200, version: "v2" },
  ).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("Ambiguous admitted OpenAI computer call provider ID");
  expect(modelCalls).toBe(2);
  expect(executions).toEqual([1]);
});

test("approval checkpoint resume preserves the admitted canonical call id and executes once", async () => {
  const providerCallId = "provider-approval-call";
  const executions: number[] = [];
  installStepTool((sequence) => {
    executions.push(sequence);
    return "approved-result";
  }, "confirm");
  let modelCalls = 0;
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async () => {
      modelCalls += 1;
      return modelCalls === 1
        ? providerStepResponse("assistant-approval", providerCallId, 1, "I need approval.")
        : new AIMessage({ id: "assistant-approved-final", content: "Approved call completed." });
    },
  };
  const approvalPolicy: PolicyResolver = {
    ...policy,
    checkToolAccess: async () => ({
      type: "require_approval",
      route: { type: "prove_it", approvers: ["refresh-owner"] },
    }),
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), approvalPolicy, {
    matchCommandApproval: async () => null,
    matchCapabilityApproval: async () => null,
  });
  const config = {
    configurable: { thread_id: "canonical-tool-identity-approval-resume" },
    recursionLimit: 200,
    version: "v2",
  };
  const request = new HumanMessage({ id: "accepted-approval", content: "Run the approved step." });

  await drainGraph(graph, {
    ...graphInput(request),
    threadId: 1,
  }, config);
  expect(executions).toEqual([]);
    const parked = await graph.getState(config);
    expect(parked).toBeDefined();
    if (parked === undefined) {
      throw new Error("Approval graph did not persist its parked checkpoint");
    }
    const parkedMessages = parked.values["messages"] as BaseMessage[];
  const parkedCall = parkedMessages.find((message): message is AIMessage =>
    AIMessage.isInstance(message) && message.id === "assistant-approval");
  expect(parkedCall).toBeDefined();
  if (parkedCall === undefined) throw new Error("Approval checkpoint omitted the admitted call");
  const [parkedCallId] = assertCallRepresentationsMatch(parkedCall);
  expect(parkedCallId).toBeDefined();
  if (parkedCallId === undefined) throw new Error("Approval checkpoint call has no canonical id");

  await drainGraph(
    graph,
    new Command({ resume: { approved: true, verb: "once" } }),
    config,
  );
  expect(executions).toEqual([1]);
    const resumed = await graph.getState(config);
    expect(resumed).toBeDefined();
    if (resumed === undefined) {
      throw new Error("Approval graph did not persist its resumed checkpoint");
    }
    const resumedMessages = resumed.values["messages"] as BaseMessage[];
  const resumedCall = resumedMessages.find((message): message is AIMessage =>
    AIMessage.isInstance(message) && message.id === "assistant-approval");
  expect(resumedCall).toBeDefined();
  if (resumedCall === undefined) throw new Error("Approval resume omitted the admitted call");
  expect(assertCallRepresentationsMatch(resumedCall)).toEqual([parkedCallId]);
  expect(resumedMessages.filter((message) =>
    ToolMessage.isInstance(message) && message.tool_call_id === parkedCallId)).toHaveLength(1);
});

function observedJournal(text: string, stamp: string): HumanMessage {
  return bindForegroundJournalReceipt(new HumanMessage({
    content: `${ROOM_JOURNAL_CONTEXT_HEADER}${text}`,
    additional_kwargs: {
      nautilo_transient_context: true,
      nautilo_room_context_budgeted: true,
      nautilo_journal_requires_reopen: true,
    },
    response_metadata: foregroundJournalMetadata([{
      kind: "source", sourceKind: "journal_rollup", logicalSourceRef: "journal-rollup:journal",
      observedRevision: stamp, observedContentFingerprint: stamp, terminalAuthorityLeafHandle: "room-namespace",
    }]),
  }), "refresh-room", { native: true, stamp, eventStatements: new Map() });
}

test.each(["omit all", "strip observations", "strip one of two"] as const)(
  "rejects guarded Journal inputs changed by provider projection (%s)",
  async (change) => {
    installStepTool(() => { throw new Error("Unexpected tool invocation"); });
    let stamps = 0;
    let sends = 0;
    setForegroundJournalResolver(() => ({
      representation: "ordinary",
      async readOrdinaryJournalStamp() { stamps++; return "current"; },
      async select() { throw new Error("Unexpected passive recall"); },
    }));
    try {
      const model: ChatModel = {
        bindTools: () => model,
        invoke: async () => {
          sends++;
          return new AIMessage("Unexpected provider call");
        },
      };
      setStubModel(model);
      const graph = createNautiloGraph(new MemorySaver(), policy);
      const request = new HumanMessage({ id: "accepted-journal-projection", content: "Continue with the Room Journal." });
      const originalText = `${ROOM_JOURNAL_CONTEXT_HEADER}Original decision`;
      changeAttemptProjection = messages => messages.flatMap(message => {
        if (message.content !== originalText) return [message];
        if (change === "omit all") return [];
        const content = change === "strip observations" ? originalText : "Original decision";
        return [new HumanMessage({ content })];
      });
      const run = iterateWithForegroundJournalReceipts((async function* () {
        yield await drainGraph(graph, {
          ...graphInput(request),
          messages: [observedJournal("Original decision", "current"),
            ...(change === "strip one of two" ? [observedJournal("Separate decision", "current")] : []), request],
        }, { configurable: { thread_id: "foreground-journal-projection" }, recursionLimit: 200, version: "v2" }, {
          async rebuildForegroundContext() { throw new Error("Cannot refresh altered provider input"); },
        });
      })());
      await Promise.resolve(expect(run.next()).rejects.toThrow("Foreground Journal provider input changed"));
      expect(sends).toBe(0);
      expect(stamps).toBe(0);
    } finally {
      setForegroundJournalResolver(undefined);
    }
  },
);

test.each(["current", "same text", "stale"] as const)(
  "a Journal change during tool execution rebuilds before dispatch without replaying the tool (%s rebuild)",
  async (rebuilt) => {
    const calls: string[] = [];
    let stamp = "original";
    const freshText = rebuilt === "same text" ? "old" : "fresh";
    installStepTool(() => {
      calls.push("tool");
      stamp = "current";
      return "Saved output";
    });
    setForegroundJournalResolver(() => ({
      representation: "ordinary",
      async readOrdinaryJournalStamp() { calls.push("check"); return stamp; },
      async select() { throw new Error("Unexpected passive recall"); },
    }));
    try {
      const model: ChatModel = {
        bindTools: () => model,
        invoke: async (messages) => {
          if (stamp === "original") {
            calls.push("first send");
            return providerStepResponse("assistant-journal", "journal-tool", 1, "");
          }
          calls.push("continued");
          const history = messages.filter(message => HumanMessage.isInstance(message)
            && message.additional_kwargs["nautilo_room_context_budgeted"] === true);
          expect(history).toHaveLength(1);
          expect(history[0]).toMatchObject({ content: `${ROOM_JOURNAL_CONTEXT_HEADER}${freshText}` });
          expect(messages.filter(message => ToolMessage.isInstance(message)
            && message.content === "Saved output")).toHaveLength(1);
          return new AIMessage({ content: "Done" });
        },
      };
      setStubModel(model);
      const graph = createNautiloGraph(new MemorySaver(), policy);
      const request = new HumanMessage({ id: "journal-request", content: "Save the output." });
      const run = iterateWithForegroundJournalReceipts((async function* () {
        yield await drainGraph(graph, {
          ...graphInput(request), messages: [observedJournal("old", stamp), request],
        }, { configurable: { thread_id: "journal-tool-change" }, recursionLimit: 200, version: "v2" }, {
          async rebuildForegroundContext({ state, request: refresh }) {
            expect(refresh.reason).toBe("journal_proof");
            calls.push("rebuild");
            return [observedJournal(freshText, rebuilt === "stale" ? "stale" : stamp), ...state.messages.filter(message =>
              message.additional_kwargs["nautilo_transient_context"] !== true)];
          },
        });
      })());
      if (rebuilt !== "stale") {
        await run.next();
        await run.return(undefined);
      } else {
        await Promise.resolve(expect(run.next()).rejects.toThrow("Foreground Journal authority changed"));
      }
      expect(calls).toEqual(["check", "first send", "tool", "check", "rebuild", "check",
        ...(rebuilt !== "stale" ? ["continued"] : [])]);
    } finally {
      setForegroundJournalResolver(undefined);
    }
  },
);

test.each(["", "Checking the requested clips."])(
  "a rejected paid media batch survives a Journal change without submission (narration: %s)",
  async (narration) => {
    installStepTool(() => { throw new Error("Unexpected tool execution"); }, "confirm", "generate_video");
    let stamp = "original";
    let sends = 0;
    let rebuilds = 0;
    setForegroundJournalResolver(() => ({
      representation: "ordinary",
      async readOrdinaryJournalStamp() { return stamp; },
      async select() { throw new Error("Unexpected passive recall"); },
    }));
    try {
      const model: ChatModel = {
        bindTools: () => model,
        invoke: async messages => {
          if (++sends === 1) {
            stamp = "updated";
            return new AIMessage({
              content: narration,
              tool_calls: ["first", "second", "third"].map(id => ({
                id, name: "generate_video", args: { prompt: id },
              })),
            });
          }
          const replies = messages.filter(ToolMessage.isInstance);
          expect(replies).toHaveLength(3);
          expect(new Set(replies.map(reply => reply.tool_call_id)).size).toBe(3);
          for (const reply of replies) expect(reply.content).toContain("one explicit action");
          expect(messages.some(message => HumanMessage.isInstance(message)
            && message.content === `${ROOM_JOURNAL_CONTEXT_HEADER}updated`)).toBe(true);
          return new AIMessage("Each clip needs its own approval.");
        },
      };
      setStubModel(model);
      const graph = createNautiloGraph(new MemorySaver(), {
        ...policy, checkToolAccess: async () => ({
          type: "require_approval", route: { type: "prove_it", approvers: ["refresh-owner"] },
        }),
      });
      const request = new HumanMessage({ id: "clips", content: "Make three clips." });
      for await (const _ of iterateWithForegroundJournalReceipts((async function* () {
        yield await drainGraph(graph, {
          ...graphInput(request), threadId: 1, messages: [observedJournal("original", stamp), request],
        }, { configurable: { thread_id: "journal-media" }, recursionLimit: 200, version: "v2" }, {
          async rebuildForegroundContext({ state, request: refresh }) {
            rebuilds++;
            expect(state.approvalDenied).toBe(true);
            expect(state.approvedToolCalls).toEqual([]);
            expect(refresh.reason).toBe("journal_proof");
            expect(refresh.retainToolFeedback).toBe(true);
            return [observedJournal("updated", stamp), ...state.messages.slice(1)];
          },
        });
      })())) { /* Drain the real approval and continuation nodes. */ }
      expect(rebuilds).toBe(1);
      expect(sends).toBe(2);
    } finally {
      setForegroundJournalResolver(undefined);
    }
  },
);

test("cancelling while a tool continuation checks the Journal prevents a second send", async () => {
  const calls: string[] = [];
  const cancellation = new AbortController();
  const cancelled = new Error("Cancelled during continuation Journal proof");
  let releaseStamp!: () => void;
  let enteredStamp!: () => void;
  const atContinuationStamp = new Promise<void>(resolve => { enteredStamp = resolve; });
  const resumeStamp = new Promise<void>(resolve => { releaseStamp = resolve; });
  installStepTool(() => {
    calls.push("tool");
    return "Current result";
  });
  setForegroundJournalResolver(() => ({
    representation: "ordinary",
    async readOrdinaryJournalStamp() {
      if (calls.length === 0) calls.push("initial stamp");
      else {
        calls.push("continuation stamp");
        enteredStamp();
        await resumeStamp;
      }
      return "current";
    },
    async select() { throw new Error("Unexpected passive recall"); },
  }));
  try {
    const model: ChatModel = {
      bindTools: () => model,
      invoke: async () => {
        calls.push("provider");
        return providerStepResponse("assistant-journal-continuation", "journal-tool", 1, "");
      },
    };
    setStubModel(model);
    const graph = createNautiloGraph(new MemorySaver(), policy);
    const request = new HumanMessage({ id: "accepted-journal-continuation", content: "Run the Room tool." });
    const run = iterateWithForegroundJournalReceipts((async function* () {
      yield await drainGraph(graph, {
        ...graphInput(request), messages: [observedJournal("Original decision", "current"), request],
      }, {
        configurable: { thread_id: "foreground-journal-cancellation" }, recursionLimit: 200, version: "v2",
        signal: cancellation.signal,
      });
    })());
    const settled = run.next().catch((error: unknown) => error);
    await Promise.race([atContinuationStamp, settled.then(result => {
      throw new Error("Graph ended before the continuation Journal check", { cause: result });
    })]);
    cancellation.abort(cancelled);
    releaseStamp();
    expect(await settled).toMatchObject({ message: cancelled.message });
    expect(calls).toEqual(["initial stamp", "provider", "tool", "continuation stamp"]);
  } finally {
    releaseStamp();
    setForegroundJournalResolver(undefined);
  }
});

test("same-model retry checks current Journal authority before reentering the provider", async () => {
  installStepTool(() => { throw new Error("Unexpected tool invocation"); });
  const calls: string[] = [];
  let stamp = "original";
  setForegroundJournalResolver(() => ({
    representation: "ordinary",
    async readOrdinaryJournalStamp() { calls.push(`stamp:${stamp}`); return stamp; },
    async select() { throw new Error("Unexpected passive recall"); },
  }));
  try {
    const model: ChatModel = {
      bindTools: () => model,
      invoke: async () => {
        calls.push("provider");
        stamp = "revoked";
        throw Object.assign(new Error("Service temporarily unavailable"), { status: 503 });
      },
    };
    setStubModel(model);
    const graph = createNautiloGraph(new MemorySaver(), policy);
    const request = new HumanMessage({ id: "accepted-journal-retry", content: "Continue with the Room Journal." });
    const run = iterateWithForegroundJournalReceipts((async function* () {
      yield await drainGraph(graph, {
        ...graphInput(request),
        messages: [observedJournal("Original decision", stamp), request],
      }, { configurable: { thread_id: "foreground-journal-retry" }, recursionLimit: 200, version: "v2" });
    })());
    await Promise.resolve(expect(run.next()).rejects.toThrow("Foreground Journal authority changed"));
    expect(calls).toEqual(["stamp:original", "provider", "stamp:revoked"]);
  } finally {
    setForegroundJournalResolver(undefined);
  }
});

test.each(["direct", "routed"])("%s approval resume rebuilds Journal bytes from the current source before calling the provider", async (route) => {
  const executionOrder: string[] = [];
  installStepTool(() => {
    executionOrder.push("approved tool");
    return "approved result";
  }, "confirm");
  const approvalPolicy: PolicyResolver = {
    ...policy,
    checkToolAccess: async () => ({
      type: "require_approval",
      route: { type: "prove_it", approvers: ["refresh-owner"] },
    }),
  };
  let stamp = "original";
  setForegroundJournalResolver(() => ({
    representation: "ordinary",
    async readOrdinaryJournalStamp() { executionOrder.push("stamp"); return stamp; },
    async select() { throw new Error("Unexpected passive recall"); },
  }));
  try {
    const request = new HumanMessage({ id: "accepted-journal", content: "Run the approved step." });
    const model: ChatModel = {
      bindTools: () => model,
      invoke: async (messages) => {
        const initial = messages.some(message => HumanMessage.isInstance(message)
          && message.content === `${ROOM_JOURNAL_CONTEXT_HEADER}original text`);
        if (initial) {
          executionOrder.push("original prompt");
          return providerStepResponse("assistant-journal", "journal-approval-call", 1, "");
        }
        expect(messages.some(message => HumanMessage.isInstance(message)
          && message.content === `${ROOM_JOURNAL_CONTEXT_HEADER}rebuilt text`)).toBe(true);
        const replies = messages.filter(ToolMessage.isInstance);
        expect(replies).toHaveLength(1);
        expect(replies[0]?.content).toContain("approved result");
        executionOrder.push("rebuilt prompt");
        return new AIMessage({ id: "journal-final", content: "Approved step completed." });
      },
    };
    setStubModel(model);
    const graph = createNautiloGraph(new MemorySaver(), approvalPolicy, {
      matchCommandApproval: async () => null,
      matchCapabilityApproval: async () => null,
    });
    const config = {
      configurable: { thread_id: "foreground-journal-approval-resume" },
      recursionLimit: 200,
      version: "v2",
    };
    for await (const _ of iterateWithForegroundJournalReceipts((async function* () {
      yield await drainGraph(graph, {
        ...graphInput(request),
        ...(route === "routed" ? {
          trustedExecutionEntrypoint: null,
          foregroundContextRefreshEligible: false,
          foregroundContextRefreshSource: { journalOnly: true, acceptedMessages: [request], triggerMessageId: 10 },
        } : {}),
        threadId: 1,
        messages: [observedJournal("original text", stamp), request],
      }, config);
    })())) { /* The first graph invocation parks while retaining its checkpoint. */ }
    expect(executionOrder).toEqual(["stamp", "original prompt"]);
    stamp = "current";
    await drainGraph(graph, new Command({ resume: { approved: true, verb: "once" } }), config, {
      async rebuildForegroundContext({ state, request: refresh }) {
        expect(refresh.reason).toBe("journal_proof");
        if (route === "routed") {
          expect(state.trustedExecutionEntrypoint).toBeNull();
          expect(state.foregroundContextRefreshEligible).toBe(false);
        }
        executionOrder.push("rebuild");
        return [observedJournal("rebuilt text", stamp), ...state.messages.filter(message =>
          message.additional_kwargs["nautilo_transient_context"] !== true)];
      },
    });
    expect(executionOrder).toEqual(["stamp", "original prompt", "approved tool", "rebuild", "stamp", "rebuilt prompt"]);
  } finally {
    setForegroundJournalResolver(undefined);
  }
});

test("legacy approval checkpoint resumes its original provider-shaped call exactly once", async () => {
  const legacyCallId = "legacy-provider-call:0";
  const executions: number[] = [];
  installStepTool((sequence) => {
    executions.push(sequence);
    return "legacy-approved-result";
  }, "confirm");
  const approvalPolicy: PolicyResolver = {
    ...policy,
    checkToolAccess: async () => ({
      type: "require_approval",
      route: { type: "prove_it", approvers: ["refresh-owner"] },
    }),
  };
  let modelCalls = 0;
  const model: ChatModel = {
    bindTools: () => model,
    invoke: async () => {
      modelCalls += 1;
      return new AIMessage({ id: "assistant-legacy-final", content: "Legacy call completed." });
    },
  };
  setStubModel(model);
  const graph = createNautiloGraph(new MemorySaver(), approvalPolicy, {
    matchCommandApproval: async () => null,
    matchCapabilityApproval: async () => null,
  });
  const config = {
    configurable: { thread_id: "legacy-tool-identity-approval-resume" },
    recursionLimit: 200,
    version: "v2",
  };
  const request = new HumanMessage({ id: "accepted-legacy-approval", content: "Resume the parked step." });
  const legacyResponse = providerStepResponse(
    "assistant-legacy-approval",
    legacyCallId,
    1,
    "This old checkpoint needs approval.",
  );
  expect(legacyResponse.additional_kwargs).not.toHaveProperty("nautilo_tool_invocations");

  // Model a checkpoint written before ingress normalization by installing the
  // old provider-shaped response as the agent node's completed output. The
  // production preflight and approval nodes then park and resume it normally.
  await graph.updateState(config, {
    ...graphInput(request),
    threadId: 2,
    messages: [request, legacyResponse],
  }, "agent");
  for await (const _event of graph.streamEvents(null, config)) {
    // Drain through the real post-model approval interrupt.
  }
  expect(executions).toEqual([]);
  expect(modelCalls).toBe(0);
    const parked = await graph.getState(config);
    expect(parked).toBeDefined();
    if (parked === undefined) {
      throw new Error("Legacy approval graph did not persist its parked checkpoint");
    }
    const parkedMessages = parked.values["messages"] as BaseMessage[];
  const parkedCall = parkedMessages.find((message): message is AIMessage =>
    AIMessage.isInstance(message) && message.id === "assistant-legacy-approval");
  expect(parkedCall).toBeDefined();
  if (parkedCall === undefined) throw new Error("Legacy approval checkpoint omitted its call");
  expect(assertCallRepresentationsMatch(parkedCall)).toEqual([legacyCallId]);
  expect(parkedCall.additional_kwargs).not.toHaveProperty("nautilo_tool_invocations");

  await drainGraph(
    graph,
    new Command({ resume: { approved: true, verb: "once" } }),
    config,
  );
  expect(executions).toEqual([1]);
  expect(modelCalls).toBe(1);
    const resumed = await graph.getState(config);
    expect(resumed).toBeDefined();
    if (resumed === undefined) {
      throw new Error("Legacy approval graph did not persist its resumed checkpoint");
    }
    const resumedMessages = resumed.values["messages"] as BaseMessage[];
  const resumedCall = resumedMessages.find((message): message is AIMessage =>
    AIMessage.isInstance(message) && message.id === "assistant-legacy-approval");
  expect(resumedCall).toBeDefined();
  if (resumedCall === undefined) throw new Error("Legacy approval resume omitted its call");
  expect(assertCallRepresentationsMatch(resumedCall)).toEqual([legacyCallId]);
  expect(resumedCall.additional_kwargs).not.toHaveProperty("nautilo_tool_invocations");
  expect(resumedMessages.filter((message) =>
    ToolMessage.isInstance(message) && message.tool_call_id === legacyCallId)).toHaveLength(1);
});

test("fixture teardown aborts and drains a pending graph before replacing its model stub", async () => {
  let enteredProvider!: () => void;
  const providerEntered = new Promise<void>((resolve) => { enteredProvider = resolve; });
  let providerAborted = false;
  const blockedModel: ChatModel = {
    bindTools: () => blockedModel,
    invoke: async (_messages, options) => {
      const signal = options?.["signal"];
      if (!(signal instanceof AbortSignal)) throw new Error("Fixture graph did not forward its abort signal");
      return new Promise<AIMessage>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          providerAborted = true;
          reject(signal.reason instanceof Error ? signal.reason : new Error("Fixture graph aborted"));
        }, { once: true });
        enteredProvider();
      });
    },
  };
  installStepTool(() => "unused");
  setStubModel(blockedModel);
  const graph = createNautiloGraph(new MemorySaver(), policy);
  const request = new HumanMessage({ id: "accepted-abort", content: "Wait for cancellation." });
  const run = drainGraph(graph, graphInput(request), {
    configurable: { thread_id: "foreground-refresh-aborted-fixture" },
    recursionLimit: 200,
    version: "v2",
  });
  await providerEntered;
  await abortAndDrainGraphRuns();
  expect(run).rejects.toBeDefined();
  expect(providerAborted).toBe(true);

  let replacementCalls = 0;
  const replacementModel: ChatModel = {
    bindTools: () => replacementModel,
    invoke: async () => {
      replacementCalls += 1;
      return new AIMessage("Only the new graph uses this stub.");
    },
  };
  setStubModel(replacementModel);
  await drainGraph(createNautiloGraph(new MemorySaver(), policy), graphInput(request), {
    configurable: { thread_id: "foreground-refresh-after-aborted-fixture" },
    recursionLimit: 200,
    version: "v2",
  });
  expect(replacementCalls).toBe(1);
});
