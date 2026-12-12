/**
 * Hermetic provider acceptance for the durable Memory reviewer. Every provider
 * request terminates in this process; no fixture carries a real credential or
 * production content.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HumanMessage } from "@langchain/core/messages";
import type { StructuredTool } from "@langchain/core/tools";
import type { MemoryAccessEnvelope } from "@nautilo/trust";
import { MEMORY_REVIEW_AUTOMATIC_RETRY_CODES } from "@nautilo/types";
import { createMemoryReviewStaging, type MemoryReviewStagingPorts } from "../../src/memory/memory-review-staging";
import { getUsageContext, runWithUsageContext } from "../../src/usage/usage-context";
import { installPersonalLlmAttemptOwner } from "../../src/usage/personal-llm-attempt-owner";
import { installSurplusCatalogFixture } from "../helpers/surplus-catalog-fixture";
import { resetSurplusModelCatalog } from "../../src/providers/surplus-catalog";

type Provider = "openai" | "venice" | "surplus";
type WireReply =
  | { kind: "text"; text: string }
  | { kind: "save"; content: string }
  | { kind: "wire_lost" }
  | { kind: "ambiguous" };

const MODELS: Record<Provider, string> = {
  openai: "openai:gpt-5.6-sol",
  venice: "venice:minimax-m3-preview",
  surplus: "openai:gpt-5.6-sol",
};
const envelope: MemoryAccessEnvelope = {
  ownerId: "synthetic-owner",
  actorId: "synthetic-actor",
  agentId: "synthetic-agent",
  roomId: "synthetic-room",
  readableNamespaces: ["synthetic-namespace"],
  mutableNamespaces: ["synthetic-namespace"],
  writableNamespaces: ["synthetic-namespace"],
  toolPolicy: {},
};
const embedding = {
  vector: [1, 0], provider: "openai" as const, canonicalModel: "synthetic-embedding",
  dimensions: 2, contractVersion: 1 as const,
};

let activePorts: MemoryReviewStagingPorts;
mock.module("../../src/memory/memory-review-publication", () => ({
  createOrdinaryMemoryReviewStaging: async (workId: string) => {
    const staging = createMemoryReviewStaging(workId, activePorts);
    return {
      ...staging,
      prepared: () => ({ ...staging.prepared(), envelope, speakerUserId: envelope.ownerId }),
    };
  },
}));

const directBegins: Array<Record<string, unknown>> = [];
const directSettlements: Array<Record<string, unknown>> = [];
const surplusBegins: Array<Record<string, unknown>> = [];
const surplusSettlements: Array<Record<string, unknown>> = [];
const surplusReceipts: Array<Record<string, unknown>> = [];
let preferSurplus = false;
const actualDb = await import("@nautilo/db");
mock.module("@nautilo/db", () => ({
  ...actualDb,
  beginServiceLlmAttempt: async (input: Record<string, unknown>) => { directBegins.push(input); },
  settleServiceLlmAttempt: async (input: Record<string, unknown>) => { directSettlements.push(input); },
  beginSurplusLlmAttempt: async (input: Record<string, unknown>) => { surplusBegins.push(input); },
  settleSurplusLlmAttempt: async (input: Record<string, unknown>) => { surplusSettlements.push(input); },
  attachSurplusRequestReceipt: async (input: Record<string, unknown>) => { surplusReceipts.push(input); },
  getCachedServerModelConfigRow: () => ({ preferSurplus }),
  kickServerModelConfigRefresh: () => {},
}));

mock.module("../../src/utils/resolve-fallback-policy", () => ({
  resolveFallbackPolicy: async () => ({ enabled: false, chain: [] }),
}));
mock.module("../../src/utils/model-health", () => ({
  isModelHealthy: () => true,
  markModelInvokeFailure: () => {},
}));

const { prepareMemoryReview } = await import("../../src/memory/background-reviewer");
const { invokeChatModelWithFallback } = await import("../../src/utils/chat-model-invocation");

const priorFetch = globalThis.fetch;
const priorEnv = Object.fromEntries([
  "NAUTILO_VENICE_MODELS_CACHE_PATH",
  "OPENAI_API_KEY", "VENICE_API_KEY", "SURPLUS_API_KEY", "NAUTILO_TEST_MODE",
].map((key) => [key, process.env[key]]));
let catalogDirectory: string | undefined;
let uninstallAttemptOwner: (() => void) | undefined;

function responseUsage() {
  return {
    input_tokens: 11,
    output_tokens: 7,
    total_tokens: 18,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
}

function openAIResponse(reply: Exclude<WireReply, { kind: "ambiguous" | "wire_lost" }>, index: number) {
  const output = reply.kind === "save"
    ? [{
        type: "function_call", id: `fc-${index}`, call_id: `call-${index}`,
        name: "manage_memory",
        arguments: JSON.stringify({ action: "save", content: reply.content, type: "fact" }),
        status: "completed",
      }]
    : [{
        type: "message", id: `message-${index}`, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: reply.text, annotations: [] }],
      }];
  return {
    id: `response-${index}`, object: "response", created_at: 1, status: "completed",
    model: "gpt-5.6-sol", output, output_text: reply.kind === "text" ? reply.text : "",
    usage: responseUsage(),
  };
}

function chatResponse(reply: Exclude<WireReply, { kind: "ambiguous" | "wire_lost" }>, index: number) {
  const message = reply.kind === "save"
    ? {
        role: "assistant", content: null,
        tool_calls: [{
          id: `call-${index}`, type: "function",
          function: {
            name: "manage_memory",
            arguments: JSON.stringify({ action: "save", content: reply.content, type: "fact" }),
          },
        }],
      }
    : { role: "assistant", content: reply.text };
  return {
    id: `chat-${index}`, object: "chat.completion", created: 1, model: "minimax-m3-preview",
    choices: [{ index: 0, message, finish_reason: reply.kind === "save" ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  };
}

function surplusResponse(reply: Exclude<WireReply, { kind: "ambiguous" | "wire_lost" }>, index: number): Response {
  const delta = reply.kind === "save"
    ? {
        role: "assistant", content: "",
        tool_calls: [{
          index: 0, id: `call-${index}`, type: "function",
          function: {
            name: "manage_memory",
            arguments: JSON.stringify({ action: "save", content: reply.content, type: "fact" }),
          },
        }],
      }
    : { role: "assistant", content: reply.text };
  const finishReason = reply.kind === "save" ? "tool_calls" : "stop";
  const frames = [
    {
      id: `surplus-${index}`, object: "chat.completion.chunk", created: 1,
      model: "gpt-5.6-sol", choices: [{ index: 0, delta, finish_reason: finishReason }],
    },
    {
      id: `surplus-${index}`, object: "chat.completion.chunk", created: 1,
      model: "gpt-5.6-sol", choices: [],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, buyer_cost_micro: 23 },
    },
  ];
  return new Response(
    `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
    {
      headers: {
        "content-type": "text/event-stream",
        "x-request-id": `surplus-request-${index}`,
        "x-si-provider-family": "openai",
        "x-si-marketplace-attempts": "1",
        "x-si-buyer-cost-micro": "23",
      },
    },
  );
}

function installWire(provider: Provider, replies: WireReply[]) {
  const calls: Array<{
    path: string;
    body: Record<string, unknown>;
    payer: ReturnType<typeof getUsageContext>;
  }> = [];
  const fetchImpl = (async (input, init) => {
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const body = rawBody === undefined ? {} : JSON.parse(rawBody) as Record<string, unknown>;
    const target = input instanceof Request ? input.url : String(input);
    calls.push({ path: new URL(target).pathname, body, payer: getUsageContext() });
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected provider call");
    if (reply.kind === "wire_lost") throw new TypeError("Connection reset after request");
    // The request has crossed the wire, but the provider never confirms whether
    // it completed. Ignore cooperative abort so the attempt supervisor, rather
    // than an SDK-specific network retry policy, owns the terminal outcome.
    if (reply.kind === "ambiguous") {
      if (provider === "surplus") {
        return new Response(new ReadableStream({ start() { /* accepted, no terminal body */ } }), {
          headers: {
            "content-type": "text/event-stream",
            "x-request-id": `surplus-ambiguous-${calls.length}`,
            "x-si-provider-family": "openai",
            "x-si-marketplace-attempts": "1",
          },
        });
      }
      return await new Promise<Response>(() => {});
    }
    if (provider === "openai") return Response.json(openAIResponse(reply, calls.length));
    if (provider === "venice") return Response.json(chatResponse(reply, calls.length));
    return surplusResponse(reply, calls.length);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function review(provider: Provider, replies: WireReply[], beforeProviderDispatch?: () => Promise<void>) {
  preferSurplus = provider === "surplus";
  const ambiguous = replies.some((reply) => reply.kind === "ambiguous");
  const wire = installWire(provider, replies);
  const { calls } = wire;
  if (provider !== "surplus") globalThis.fetch = wire.fetchImpl;
  const result = await prepareMemoryReview([new HumanMessage("Synthetic preference evidence")], {
    workId: `work-${provider}`,
    attemptId: `attempt-${provider}`,
    modelId: MODELS[provider],
    memoryAccessEnvelope: envelope,
    invokeModel: async ({ messages, tools, modelId, signal }) => runWithUsageContext({
      callType: "memory_review",
      userId: null,
      roomId: envelope.roomId,
      metadata: { workId: `work-${provider}`, attemptId: `attempt-${provider}`, agentId: envelope.agentId },
    }, async () => {
      const invoked = await invokeChatModelWithFallback(
        messages,
        tools as StructuredTool[],
        modelId,
        envelope.ownerId,
        envelope.agentId,
        `room:${envelope.roomId}`,
        signal ? { signal } : undefined,
        {
          serverFundedService: "shared_memory_maintenance",
          modelFallbackMode: "none",
          sameModelRetryMode: "none",
          ...(ambiguous ? { providerTimeoutMs: 25 } : {}),
          useOpenAIResponsesApi: true,
          reasoningOutput: modelId.startsWith("openai:"),
          ...(provider === "surplus" ? { surplusFetchImpl: wire.fetchImpl } : {}),
          ...(beforeProviderDispatch ? { beforeProviderDispatch } : {}),
        },
      );
      return invoked.response;
    }),
  });
  return { calls, result };
}

function isAutomaticallyRetryable(reason: string): boolean {
  return (MEMORY_REVIEW_AUTOMATIC_RETRY_CODES as readonly string[]).includes(reason);
}

beforeAll(async () => {
  process.env["OPENAI_API_KEY"] = "synthetic-openai-key";
  process.env["VENICE_API_KEY"] = "synthetic-venice-key";
  process.env["SURPLUS_API_KEY"] = "synthetic-surplus-key";
  delete process.env["NAUTILO_TEST_MODE"];
  // A background catalog refresh would consume the first scripted model response.
  catalogDirectory = await mkdtemp(join(tmpdir(), "nautilo-review-catalog-"));
  const catalogPath = join(catalogDirectory, "venice.json");
  await writeFile(catalogPath, JSON.stringify({
    fetchedAt: new Date().toISOString(),
    complete: true,
    models: { "minimax-m3-preview": { type: "text", capabilities: { tools: true, reasoning: true } } },
  }));
  process.env["NAUTILO_VENICE_MODELS_CACHE_PATH"] = catalogPath;
  await installSurplusCatalogFixture();
  uninstallAttemptOwner = installPersonalLlmAttemptOwner({
    ownerToken: "99999999-9999-4999-8999-999999999999",
  });
});

beforeEach(() => {
  activePorts = {
    read: async () => null,
    search: async () => [],
    findSaveTarget: async () => null,
    embed: async () => embedding,
    dedupThreshold: 0.9,
  };
  directBegins.length = 0;
  directSettlements.length = 0;
  surplusBegins.length = 0;
  surplusSettlements.length = 0;
  surplusReceipts.length = 0;
  preferSurplus = false;
});

afterEach(() => { globalThis.fetch = priorFetch; });

afterAll(async () => {
  globalThis.fetch = priorFetch;
  uninstallAttemptOwner?.();
  resetSurplusModelCatalog();
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  mock.restore();
  if (catalogDirectory) await rm(catalogDirectory, { recursive: true, force: true });
});

describe("Memory review provider wire compatibility", () => {
  for (const provider of ["openai", "venice", "surplus"] as const) {
    test(`${provider} prepares a valid no-change result through its real adapter`, async () => {
      const { calls, result } = await review(provider, [{ kind: "text", text: "Nothing to save." }]);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.payer).toMatchObject({ callType: "memory_review", userId: null, roomId: envelope.roomId });
      expect(result.status).toBe("prepared");
      if (result.status === "prepared") expect(result.proposal.operations).toEqual([]);
      const settlements = provider === "surplus" ? surplusSettlements : directSettlements;
      expect(settlements).toHaveLength(1);
      expect(settlements[0]).toMatchObject({ outcome: "succeeded" });
    });

    test(`${provider} carries a structured save and final answer into one prepared write`, async () => {
      const { calls, result } = await review(provider, [
        { kind: "save", content: "Prefers concise synthetic replies" },
        { kind: "text", text: "Done." },
      ]);
      expect(calls).toHaveLength(2);
      expect(result.status).toBe("prepared");
      if (result.status === "prepared") {
        expect(result.proposal.operations).toHaveLength(1);
        expect(result.proposal.operations[0]).toMatchObject({
          action: "save", content: "Prefers concise synthetic replies", type: "fact",
        });
      }
      const settlements = provider === "surplus" ? surplusSettlements : directSettlements;
      expect(settlements).toHaveLength(2);
      expect(settlements.every((row) => row["outcome"] === "succeeded")).toBe(true);
    });

    test(`${provider} rejects invalid plain output without publishing a write`, async () => {
      const { calls, result } = await review(provider, [{ kind: "text", text: "Maybe remember this later." }]);
      expect(calls).toHaveLength(1);
      expect(result).toMatchObject({ status: "failed", reason: "invalid_proposal" });
      if (result.status === "failed") expect(isAutomaticallyRetryable(result.reason)).toBe(false);
    });

    test(`${provider} rejects stale authority before the wire and settles a zero-cost attempt`, async () => {
      const { calls, result } = await review(provider, [{ kind: "text", text: "unreachable" }], async () => {
        throw new Error("synthetic authority changed");
      });
      expect(calls).toHaveLength(0);
      expect(result).toMatchObject({ status: "failed", reason: "provider_failed" });
      const settlements = provider === "surplus" ? surplusSettlements : directSettlements;
      expect(settlements).toHaveLength(1);
      expect(settlements[0]).toMatchObject({ outcome: "failed", costState: "actual", actualCostUsd: 0 });
    });

    test(`${provider} sends exactly once when a Memory request loses its connection`, async () => {
      const { calls, result } = await review(provider, [
        { kind: "wire_lost" },
        { kind: "text", text: "Nothing to save." },
      ]);
      expect(calls).toHaveLength(1);
      expect(result).toMatchObject({ status: "failed", reason: "provider_outcome_unknown" });
    });

    test(`${provider} quarantines a post-wire ambiguous failure from automatic replay`, async () => {
      const { calls, result } = await review(provider, [{ kind: "ambiguous" }]);
      expect(calls).toHaveLength(1);
      expect(result).toMatchObject({ status: "failed", reason: "provider_outcome_unknown" });
      if (result.status === "failed") expect(isAutomaticallyRetryable(result.reason)).toBe(false);
      if (provider === "surplus") {
        expect(surplusSettlements).toHaveLength(1);
        expect(surplusSettlements[0]).toMatchObject({ outcome: "unknown", costState: "pending" });
        expect(directSettlements).toEqual([]);
      } else {
        expect(directSettlements).toHaveLength(1);
        expect(directSettlements[0]).toMatchObject({ outcome: "unknown", costState: "unknown" });
      }
    });
  }
});
