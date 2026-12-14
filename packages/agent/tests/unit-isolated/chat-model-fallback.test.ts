/**
 * Lives in `tests/unit-isolated/` because it calls
 * `mock.module("@nautilo/db", …)` which persists for the lifetime of
 * the bun process and would otherwise break later test imports.
 */
/**
 * unit tests for `invokeChatModelWithFallback` with policy,
 * factory, model-health, provider, and database boundaries mocked.
 */

import { AIMessage, AIMessageChunk, HumanMessage, SystemMessage } from "@langchain/core/messages";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { CallbackManager } from "@langchain/core/callbacks/manager";
import type { BaseMessage } from "@langchain/core/messages";
import type { RunnableConfig } from "@langchain/core/runnables";
import type { StructuredTool } from "@langchain/core/tools";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ChatModel } from "../../src/providers/types";
import {
  PersonalDirectFundingUnavailableError,
  PersonalModelFundingUnavailableError,
  runWithContentPrivateModelDiagnostics,
  hasContentPrivateModelDiagnostics,
  type ForegroundChatFundingSession,
} from "../../src/runtime/foreground-chat-funding";
import type { RecoverPreparedContext } from "../../src/utils/chat-model-invocation";
import type { ResolvedFallbackPolicy } from "../../src/utils/resolve-fallback-policy";
import { installSurplusCatalogFixture } from "../helpers/surplus-catalog-fixture";
import { resetSurplusModelCatalog } from "../../src/providers/surplus-catalog";
import { setAgentEventSink } from "../../src/runtime-hooks";
import { getOrCreateAgentTurnContextByKey, turnContextKey, _resetAgentTurnContextsForTests } from "../../src/runtime/turn-context";
import { ProviderTimeoutError } from "../../src/providers/errors";
import { OpenRouterCreditError } from "../../src/providers/openrouter-credit-error";
import { canUseQualifiedSurplusChatRoute } from "../../src/providers/surplus-attempt";
import { SurplusOutcomeUnknownError } from "../../src/providers/surplus-transport";
import type { ModelCatalog, ModelFallbackEvent, ServerEvent } from "@nautilo/types";
import { getCurrentTurnId, runWithTurn } from "@nautilo/logger";
import { classifyModelStreamProgress, resolveModelAttemptPolicy } from "../../src/utils/model-attempt-policy";
import { ChatGPTSubscriptionError } from "../../src/providers/chatgpt-plan-errors";
import { classifyError } from "../../src/utils/errors";
import { runWithTaskCausalHuman } from "../../src/runtime/causal-human-context";
import { getUsageContext, runWithUsageContext, type UsageFundingProvenance } from "../../src/usage/usage-context";
import { installPersonalLlmAttemptOwner } from "../../src/usage/personal-llm-attempt-owner";
import {
  configureRuntimeModelCatalog,
  hydrateRuntimeModelCatalog,
  resetRuntimeModelCatalog,
} from "../../src/config/model-catalog/runtime-catalog";

const actualCanUseQualifiedSurplusChatRoute = canUseQualifiedSurplusChatRoute;

const actualTrust = await import("@nautilo/trust");
const fundingAdmission = mock(async (_userId: string, _origin?: string) => undefined);
mock.module("@nautilo/trust", () => ({ ...actualTrust,
  assertCanUseServerProviderCredentials: fundingAdmission,
}));

const recoveryCostBegins: Array<Record<string, unknown>> = [];
const recoveryCostSettlements: Array<Record<string, unknown>> = [];

const A = "anthropic:claude-sonnet-4-6";
const B = "openai:gpt-5.5-2026-04-23";
const C = "google:gemini-2.5-pro";
const X = "openai:gpt-5.6-sol";
const G6 = "openai:gpt-6-astra";
const F = "fireworks:accounts/fireworks/models/deepseek-v4p1-flash";
// vision-skip tests — T1/T2 are real catalog IDs that
// `modelSupportsInput(_, "image")` returns false for (OpenRouter Kimi
// K2.6 and GLM 5.2 are text-only under the current signed catalog).
// V is vision-capable (Anthropic).
const T1 = "openrouter:moonshotai/kimi-k2.6";
const T2 = "openrouter:z-ai/glm-5.2";
const V = A;

const TOKEN_LIMIT_ERR = new Error("context length exceeded");

type AuraModel = ChatModel<BaseMessage, AIMessage>;

const createUniversalModelMock = mock(
  async (_modelId: string, _options?: Record<string, unknown>): Promise<AuraModel> => {
    throw new Error("createUniversalModelMock: not configured for this test");
  },
);
const markModelInvokeFailureMock = mock((_modelId: string, _message: string): void => {});
const invokeSurplusChatAttemptMock = mock(async (_input?: {
  config: RunnableConfig;
  providerMode?: "any";
  apiKey: string;
  route: { catalogModelId: string };
  messages: BaseMessage[];
  tools: StructuredTool[];
  toolBindingOptions?: Record<string, unknown>;
  funding: UsageFundingProvenance;
  hasDeliveredOutput: () => boolean;
  assertStillAuthorized?: () => void | Promise<void>;
  beforeProviderDispatch?: () => void | Promise<void>;
  invokeModel: (
    model: { invoke(messages: BaseMessage[], options?: RunnableConfig): Promise<unknown> },
    messages: BaseMessage[],
    config: RunnableConfig,
  ) => Promise<AIMessage>;
}): Promise<
  { kind: "served"; response: AIMessage } | { kind: "direct_fallback"; retryUnpinned?: true }
> => ({ kind: "direct_fallback" }));
let surplusQualificationOverride: boolean | undefined;
let cachedServerModelConfig: { preferSurplus: boolean } | null = null;

function modelIdsFromCalls(): string[] {
  return createUniversalModelMock.mock.calls.map((call) => String(call[0]));
}

function modelOptionsFromCalls(): Array<Record<string, unknown> | undefined> {
  return createUniversalModelMock.mock.calls.map((call) => call[1]);
}

let policyState: ResolvedFallbackPolicy = { enabled: false, chain: [] };

const TEST_PROVIDER_KEYS = {
  NAUTILO_TEST_MODE: "stub",
  ANTHROPIC_API_KEY: "test-anthropic",
  OPENAI_API_KEY: "test-openai",
  GOOGLE_API_KEY: "test-google",
  FIREWORKS_API_KEY: "test-fireworks",
  OPENROUTER_API_KEY: "test-openrouter",
  SURPLUS_API_KEY: "test-surplus",
} as const;
const priorProviderKeys = Object.fromEntries(
  Object.keys(TEST_PROVIDER_KEYS)
    .map((key) => [key, process.env[key]]),
);
const priorFetch = globalThis.fetch;
beforeEach(installSurplusCatalogFixture);

test("resolves each candidate's policy with explicit temporary or caller provenance", () => {
  const legacy = resolveModelAttemptPolicy(A);
  expect(legacy.modelId).toBe(A);
  expect(legacy.provenance.firstProgress.kind).toBe("temporary_legacy");
  expect(legacy.absoluteMs).toBeUndefined();
  const caller = resolveModelAttemptPolicy(B, { providerTimeoutMs: 12_345, callerSuppliedProviderTimeout: true });
  expect(caller.modelId).toBe(B);
  expect(caller.absoluteMs).toBe(12_345);
  expect(caller.provenance.absolute).toMatchObject({ kind: "caller_override", id: "invoke_options.providerTimeoutMs" });
  const firstOnly = resolveModelAttemptPolicy(A, { firstProgressTimeoutMs: 600_000 });
  expect(firstOnly.firstProgressMs).toBe(600_000);
  expect(firstOnly.progressIdleMs).toBe(legacy.progressIdleMs);
  expect(firstOnly.provenance.firstProgress).toMatchObject({ kind: "caller_override", id: "invoke_options.firstProgressTimeoutMs" });
  expect(firstOnly.provenance.progressIdle.kind).toBe("temporary_legacy");
  expect(firstOnly.absoluteMs).toBeUndefined();
  expect(resolveModelAttemptPolicy(A, { firstProgressTimeoutMs: 600_000, providerTimeoutMs: 42_000, callerSuppliedProviderTimeout: true }).absoluteMs).toBe(42_000);
});

test("normalizes only meaningful stream progress", () => {
  expect(classifyModelStreamProgress({ event: "on_chat_model_stream", data: { chunk: "visible" } }).meaningful).toBe(true);
  expect(classifyModelStreamProgress({ event: "on_chat_model_stream", data: { chunk: "" } }).meaningful).toBe(false);
  expect(classifyModelStreamProgress({ event: "on_chat_model_stream", data: { chunk: { usage_metadata: { output_tokens: 0 } } } }).meaningful).toBe(false);
  expect(classifyModelStreamProgress({ event: "on_chat_model_stream", data: { chunk: { tool_calls: [{ name: "repeated-aggregate" }] } } }).meaningful).toBe(false);
  expect(classifyModelStreamProgress({ event: "on_chat_model_stream", data: { chunk: { tool_call_chunks: [{ arguments: "{\"q\":\"x\"}" }] } } }).meaningful).toBe(true);
});

beforeAll(() => {
  Object.assign(process.env, TEST_PROVIDER_KEYS);
  globalThis.fetch = mock(async () => {
    throw new Error("network disabled in chat-model-fallback unit test");
  }) as unknown as typeof fetch;
  mock.module("@nautilo/db", () => ({
    beginPersonalLlmAttempt: async (input: Record<string, unknown>) => { recoveryCostBegins.push(input); },
    settlePersonalLlmAttempt: async (input: Record<string, unknown>) => { recoveryCostSettlements.push(input); },
    db: {},
    profiles: {},
    agents: {},
    eq: () => ({}),
    getCachedServerModelConfigRow: () => cachedServerModelConfig,
    kickServerModelConfigRefresh: () => {},
    refreshServerModelConfigCache: async () => null,
    primeServerModelConfigCache: () => {},
  }));

  mock.module("../../src/utils/resolve-fallback-policy", () => ({
    resolveFallbackPolicy: async () => policyState,
  }));

  mock.module("../../src/utils/model-health", () => ({
    isModelHealthy: () => true,
    markModelInvokeFailure: markModelInvokeFailureMock,
    clearHealthCache: () => {},
    checkModelHealth: async () => true,
    getHealthyModels: () => [],
  }));

  mock.module("../../src/providers/universal", () => ({
    createUniversalModel: (modelId: string, options?: Record<string, unknown>): Promise<AuraModel> =>
      createUniversalModelMock(modelId, options),
  }));

  mock.module("../../src/providers/surplus-attempt", () => ({
    canUseQualifiedSurplusChatRoute: (...args: Parameters<typeof canUseQualifiedSurplusChatRoute>) =>
      surplusQualificationOverride ?? actualCanUseQualifiedSurplusChatRoute(...args),
    invokeSurplusChatAttempt: invokeSurplusChatAttemptMock,
  }));
});

let invokeChatModelWithFallback: (
  messages: BaseMessage[],
  tools: StructuredTool[],
  initialModelId: string,
  userId: string,
  agentId: string | null,
  laneKey: string | null,
  invocationConfig?: RunnableConfig,
  invokeOptions?: {
    toolBindingOptions?: Record<string, unknown>;
    fundingHumanUserId?: string;
    fundingSession?: ForegroundChatFundingSession;
    serverFundedService?: "shared_memory_maintenance";
    reasoningOutput?: boolean;
    reasoningOverrides?: Record<string, boolean>;
    useOpenAIResponsesApi?: boolean;
    resolveForegroundControls?: (modelId: string) => { canonicalModelId: string; reasoningEffort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"; servingProfileId?: string } | undefined;
    /** strict / no-chain mode suppresses every cross-model hop. */
    modelFallbackMode?: "agent_chain" | "none";
    sameModelRetryMode?: "none" | "short";
    confidential?: true;
    maxOutputTokens?: number;
    providerTimeoutMs?: number;
    firstProgressTimeoutMs?: number;
    preparedStableSystemPrefixLength?: number;
    providerCacheRoomId?: string | null;
    recoverContext?: RecoverPreparedContext;
    beforeProviderDispatch?: (signal?: AbortSignal, messages?: readonly BaseMessage[]) => Promise<void>;
  },
) => Promise<{ response: AIMessage; modelUsed: string }>;

// captured `model.fallback` events for the per-test sink.
const capturedEvents: ServerEvent[] = [];

let _setFirstTokenTimeoutMsForTests: (ms: number | undefined) => void;
let isPreparedContextExceededError: (error: unknown) => boolean;
let MemoryProviderOutcomeUnknownError: typeof import("../../src/utils/chat-model-invocation").MemoryProviderOutcomeUnknownError;
let uninstallPersonalAttemptOwner: (() => void) | undefined;

beforeAll(async () => {
  uninstallPersonalAttemptOwner = installPersonalLlmAttemptOwner({
    ownerToken: "99999999-9999-4999-8999-999999999999",
  });
  const mod = await import("../../src/utils/chat-model-invocation");
  invokeChatModelWithFallback = (messages, tools, initialModelId, userId, agentId, laneKey, invocationConfig, invokeOptions) =>
    mod.invokeChatModelWithFallback(messages, tools, initialModelId, userId, agentId, laneKey,
      invocationConfig, { fundingHumanUserId: userId, ...invokeOptions });
  _setFirstTokenTimeoutMsForTests = mod._setFirstTokenTimeoutMsForTests;
  isPreparedContextExceededError = mod.isPreparedContextExceededError;
  MemoryProviderOutcomeUnknownError = mod.MemoryProviderOutcomeUnknownError;
  // Wire a capturing sink so emitAgentEvent fans out to capturedEvents.
  setAgentEventSink({ emit: (e) => capturedEvents.push(e) });
});

afterAll(() => {
  resetSurplusModelCatalog();
  uninstallPersonalAttemptOwner?.();
  resetRuntimeModelCatalog();
  setAgentEventSink(null);
  mock.restore();
  globalThis.fetch = priorFetch;
  for (const [key, value] of Object.entries(priorProviderKeys)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(() => {
  cachedServerModelConfig = null;
  surplusQualificationOverride = undefined;
  invokeSurplusChatAttemptMock.mockReset();
  invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "direct_fallback" });
});

describe("invokeChatModelWithFallback (chain)", () => {
  const messages = [new HumanMessage("hi")];
  const tools: StructuredTool[] = [];

  beforeEach(() => {
    Object.assign(process.env, TEST_PROVIDER_KEYS);
    policyState = { enabled: false, chain: [] };
    cachedServerModelConfig = null;
    createUniversalModelMock.mockReset();
    invokeSurplusChatAttemptMock.mockReset();
    invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "direct_fallback" });
    fundingAdmission.mockReset();
    fundingAdmission.mockImplementation(async () => undefined);
    markModelInvokeFailureMock.mockReset();
    capturedEvents.length = 0;
    _resetAgentTurnContextsForTests();
    _setFirstTokenTimeoutMsForTests(undefined);
  });

  for (const providerClampsContext of [false, true]) test(`OpenRouter negotiates affordable output with provider context clamp=${providerClampsContext}`, async () => {
    let attempts = 0;
    const transports: Array<string | undefined> = [];
    const recheckAttempt = mock(async () => {});
    const session: ForegroundChatFundingSession = {
      kind: "server", recheckAttempt,
      async runAttempt(_modelId, callback, transport) {
        transports.push(transport);
        return callback({ usageFunding: { kind: "server", humanUserId: "sponsor", providerRoute: "openrouter" } });
      },
    };
    createUniversalModelMock.mockImplementation(async (_id, options): Promise<AuraModel> => {
      const model: AuraModel = { bindTools: () => model, invoke: async request => {
        expect(request.map(message => message.content)).toEqual(messages.map(message => message.content));
        if (attempts++ === 0) throw new OpenRouterCreditError({ requested: Number(options?.["maxTokens"]) - (providerClampsContext ? 200 : 0), affordable: 1000 });
        expect(options?.["maxTokens"]).toBe(1000);
        return new AIMessage("Finished the edit");
      } };
      return model;
    });
    const result = await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null,
      undefined, { maxOutputTokens: 2000, fundingSession: session, sameModelRetryMode: "none" });
    expect(result.response.content).toBe("Finished the edit");
    expect(modelIdsFromCalls()).toEqual([T1, T1]);
    expect(recheckAttempt).toHaveBeenCalledTimes(1);
    expect(recheckAttempt).toHaveBeenCalledWith(T1, "direct");
    expect(transports).toEqual([undefined, "direct"]);
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
    expect(capturedEvents.filter(event => event.type === "model.fallback")).toEqual([]);
  });

  test("OpenRouter does not chase repeated credit refusals or change funding routes", async () => {
    policyState = { enabled: true, chain: [T1, B] };
    createUniversalModelMock.mockImplementation(async (_id, options): Promise<AuraModel> => {
      const model: AuraModel = { bindTools: () => model, invoke: async () => {
        throw new OpenRouterCreditError({ requested: Number(options?.["maxTokens"]), affordable: Number(options?.["maxTokens"]) / 2 });
      } };
      return model;
    });
    const failure = await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null,
      undefined, { maxOutputTokens: 2000 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OpenRouterCreditError);
    expect(modelIdsFromCalls()).toEqual([T1, T1]);
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
  });

  test("OpenRouter waits for a temporary hold after negotiating affordable output", async () => {
    let calls = 0;
    const recheckAttempt = mock(async (_modelId: string, _transport?: string) => {});
    const session: ForegroundChatFundingSession = {
      kind: "server", recheckAttempt,
      async runAttempt(_modelId, callback) {
        return callback({ usageFunding: { kind: "server", humanUserId: "sponsor", providerRoute: "openrouter" } });
      },
    };
    const bodies: unknown[] = [];
    createUniversalModelMock.mockImplementation(async (_id, options): Promise<AuraModel> => {
      const model: AuraModel = { bindTools: () => model, invoke: async request => {
        bodies.push(request);
        calls++;
        if (calls === 1) throw new OpenRouterCreditError({ requested: Number(options?.["maxTokens"]), affordable: 1000 });
        expect(options?.["maxTokens"]).toBe(1000);
        if (calls === 2) throw new OpenRouterCreditError(undefined, { retryAfterMs: 1 });
        return new AIMessage("Completed after the hold settled");
      } };
      return model;
    });
    const result = await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null,
      undefined, { maxOutputTokens: 2000, fundingSession: session });
    expect(result.response.content).toBe("Completed after the hold settled");
    expect(calls).toBe(3);
    expect(bodies[1]).toEqual(bodies[2]);
    expect(modelIdsFromCalls()).toEqual([T1, T1]);
    expect(recheckAttempt).toHaveBeenCalledTimes(2);
    expect(recheckAttempt.mock.calls.every(call => call[1] === "direct")).toBe(true);
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
    expect(capturedEvents.filter(event => event.type === "model.fallback")).toEqual([]);
  });

  test("temporary credit holds retain the caller's retry bound and require a wait header", async () => {
    for (const [retryAfterMs, mode, expected] of [[0, "short", 2], [0, "none", 1], [undefined, "short", 1]] as const) {
      createUniversalModelMock.mockClear();
      let calls = 0;
      const failure = new OpenRouterCreditError(undefined, retryAfterMs === undefined ? {} : { retryAfterMs });
      const model: AuraModel = { bindTools: () => model, invoke: async () => { calls++; throw failure; } };
      createUniversalModelMock.mockResolvedValue(model);
      expect(await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null,
        undefined, { sameModelRetryMode: mode }).catch((error: unknown) => error)).toBe(failure);
      expect(calls).toBe(expected);
      expect(modelIdsFromCalls()).toEqual([T1]);
    }
  });

  for (const changingBalance of [false, true]) test(`OpenRouter refreshes the allowance once after settlement (changing=${changingBalance})`, async () => {
    let calls = 0;
    createUniversalModelMock.mockImplementation(async (_id, options): Promise<AuraModel> => {
      const model: AuraModel = { bindTools: () => model, invoke: async () => {
        calls++;
        const requested = Number(options?.["maxTokens"]);
        if (calls === 1) throw new OpenRouterCreditError({ requested, affordable: 1000 });
        if (calls === 2 || (changingBalance && calls === 4)) throw new OpenRouterCreditError(undefined, { retryAfterMs: 0 });
        if (calls === 3 || changingBalance) throw new OpenRouterCreditError({ requested, affordable: requested - 100 });
        expect(requested).toBe(900);
        return new AIMessage("Completed with the updated allowance");
      } };
      return model;
    });
    const result = await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null,
      undefined, { maxOutputTokens: 2000 }).catch((error: unknown) => error);
    if (changingBalance) {
      expect(result).toBeInstanceOf(OpenRouterCreditError);
      expect(calls).toBe(5);
    } else {
      expect(result).toMatchObject({ response: { content: "Completed with the updated allowance" } });
      expect(calls).toBe(4);
    }
    expect(modelIdsFromCalls()).toEqual([T1, T1, T1]);
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
  });

  test("cancelling during OpenRouter's wait prevents another request", async () => {
    const controller = new AbortController();
    const invoke = mock(async () => {
      setTimeout(() => controller.abort(), 0);
      throw new OpenRouterCreditError(undefined, { retryAfterMs: 120_000 });
    });
    const model: AuraModel = { bindTools: () => model, invoke };
    createUniversalModelMock.mockResolvedValue(model);
    const failure = await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null,
      { signal: controller.signal }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  test("temporary-hold recovery does not replay background output", async () => {
    const failure = new OpenRouterCreditError(undefined, { retryAfterMs: 0 });
    const invoke = mock(async (_request: unknown, options?: RunnableConfig) => {
      const [manager] = await CallbackManager.configure(options?.callbacks)!.handleChatModelStart(
        { lc: 1, type: "not_implemented", id: ["synthetic-openrouter"] }, [messages],
      );
      await manager!.handleLLMNewToken("visible answer", undefined, undefined, undefined, undefined, {
        chunk: new ChatGenerationChunk({ text: "visible answer", message: new AIMessageChunk("visible answer") }),
      });
      throw failure;
    });
    const model: AuraModel = { bindTools: () => model, invoke };
    createUniversalModelMock.mockResolvedValue(model);
    const result = await invokeChatModelWithFallback(messages, tools, T1, "user-1", null, null)
      .catch((error: unknown) => error);
    expect(result).toBe(failure);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  test("OpenRouter needs matching positive allowance evidence before retrying", async () => {
    for (const allowance of [undefined, { requested: 2000, affordable: 0 }, { requested: 3000, affordable: 1000 }]) {
      createUniversalModelMock.mockClear();
      const failure = new OpenRouterCreditError(allowance);
      const model: AuraModel = { bindTools: () => model, invoke: async () => { throw failure; } };
      createUniversalModelMock.mockResolvedValue(model);
      const result = await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null,
        undefined, { maxOutputTokens: 2000 }).catch((error: unknown) => error);
      expect(result).toBe(failure);
      expect(createUniversalModelMock).toHaveBeenCalledTimes(1);
    }
  });

  test("OpenRouter allowance recovery honors cancellation and funding revocation", async () => {
    for (const cancel of [false, true]) {
      createUniversalModelMock.mockClear();
      const controller = new AbortController();
      const denied = new Error("Admission no longer permits this attempt");
      const recheckAttempt = mock(async () => { throw denied; });
      const session: ForegroundChatFundingSession = {
        kind: "server", recheckAttempt,
        async runAttempt(_modelId, callback) {
          return callback({ usageFunding: { kind: "server", humanUserId: "sponsor", providerRoute: "openrouter" } });
        },
      };
      const model: AuraModel = { bindTools: () => model, invoke: async () => {
        if (cancel) controller.abort(denied);
        throw new OpenRouterCreditError({ requested: 2000, affordable: 1000 });
      } };
      createUniversalModelMock.mockResolvedValue(model);
      const failure = await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null,
        { signal: controller.signal }, { maxOutputTokens: 2000, fundingSession: session }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(createUniversalModelMock).toHaveBeenCalledTimes(1);
      expect(recheckAttempt).toHaveBeenCalledTimes(cancel ? 0 : 1);
    }
  });

  for (const confidential of [false, true]) {
    test(`confidential invocation closes server-funded diagnostics and health reason (${confidential})`, async () => {
      const marker = "PRIVATE_RESEARCH_PROVIDER_MARKER";
      const cause = Object.assign(new Error(`rate limit ${marker}`), { status: 429 });
      const logger = spyOn(console, "error").mockImplementation(() => {});
      const model: AuraModel = { invoke: async () => { throw cause; }, bindTools: () => model };
      createUniversalModelMock.mockResolvedValue(model);
      try {
        const failure = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null,
          undefined, { modelFallbackMode: "none", sameModelRetryMode: "none",
            ...(confidential ? { confidential: true } : {}) }).catch((error: unknown) => error);
        expect(failure).toBe(cause);
        expect(JSON.stringify(logger.mock.calls).includes(marker)).toBe(!confidential);
        expect(markModelInvokeFailureMock).toHaveBeenCalledWith(A,
          confidential ? classifyError(cause).category : classifyError(cause).message);
        expect(createUniversalModelMock).toHaveBeenCalledTimes(1);
      } finally { logger.mockRestore(); }
    });
  }

  test("content-private server funding preserves failure classification without logging or caching provider text", async () => {
    const privateFailure = Object.assign(new Error("PRIVATE_EXTERNAL_TEXT rejected by provider"), { status: 503 });
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => { throw privateFailure; } }),
    }) as unknown as AuraModel);
    const session: ForegroundChatFundingSession = {
      kind: "server", contentPrivateDiagnostics: true,
      async recheckAttempt() {},
      async runAttempt(_modelId, callback) {
        return callback({ usageFunding: { kind: "server", humanUserId: "sponsor", providerRoute: "anthropic" } });
      },
    };
    const logs: unknown[][] = [];
    const stderr = spyOn(console, "error").mockImplementation((...args: unknown[]) => { logs.push(args); });
    try {
      const failed = await invokeChatModelWithFallback(messages, tools, A, "sponsor", "agent-1", null,
        undefined, { fundingSession: session, modelFallbackMode: "none", sameModelRetryMode: "none" }).catch(error => error as unknown);
      expect(failed).toBe(privateFailure);
      expect(markModelInvokeFailureMock).toHaveBeenCalledWith(A, "SERVICE_ERROR");
      expect(JSON.stringify(logs)).toContain("SERVICE_ERROR");
      expect(JSON.stringify(logs)).not.toContain("PRIVATE_EXTERNAL_TEXT");
      expect(JSON.stringify(markModelInvokeFailureMock.mock.calls)).not.toContain("PRIVATE_EXTERNAL_TEXT");
      expect(session.kind).toBe("server");
    } finally { stderr.mockRestore(); }
  });

  for (const privateContext of [true, false]) test(`Room diagnostic context ${privateContext ? "suppresses" : "preserves"} ordinary server diagnostics without a funding session`, async () => {
    const failure = Object.assign(new Error("SYNTHETIC_ROOM_HISTORY provider failure"), { status: 503 });
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => { throw failure; } }),
    }) as unknown as AuraModel);
    const logs: unknown[][] = [];
    const stderr = spyOn(console, "error").mockImplementation((...args: unknown[]) => { logs.push(args); });
    try {
      const invoke = () => invokeChatModelWithFallback(messages, tools, A, "local-human", "agent-1", null,
        undefined, { modelFallbackMode: "none", sameModelRetryMode: "none" }).catch(error => error as unknown);
      const failed = privateContext ? await runWithContentPrivateModelDiagnostics(invoke) : await invoke();
      expect(failed).toBe(failure);
      expect(fundingAdmission).toHaveBeenCalled();
      expect(markModelInvokeFailureMock).toHaveBeenCalledWith(A, privateContext ? "SERVICE_ERROR" : failure.message);
      expect(JSON.stringify(logs).includes("SYNTHETIC_ROOM_HISTORY")).toBe(!privateContext);
      expect(JSON.stringify(markModelInvokeFailureMock.mock.calls).includes("SYNTHETIC_ROOM_HISTORY")).toBe(!privateContext);
      expect(hasContentPrivateModelDiagnostics()).toBe(false);
    } finally { stderr.mockRestore(); }
  });

  test("revoked server funding stops a fallback before another provider is created", async () => {
    policyState = { enabled: true, chain: [A, B] };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => { throw TOKEN_LIMIT_ERR; } }),
    }) as unknown as AuraModel);
    fundingAdmission.mockImplementationOnce(async () => undefined);
    fundingAdmission.mockImplementationOnce(async () => {
      throw new actualTrust.ServerProviderCredentialsDeniedError("user-1", "chat_model");
    });

    const error = await invokeChatModelWithFallback(messages, tools, A, "owner-1", "agent-1", null,
      undefined, { fundingHumanUserId: "user-1" })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(actualTrust.ServerProviderCredentialsDeniedError);
    expect(modelIdsFromCalls()).toEqual([A]);
    expect(fundingAdmission).toHaveBeenCalledTimes(2);
    expect(fundingAdmission.mock.calls.map((call) => call[0])).toEqual(["user-1", "user-1"]);
  });

  test("an admitted legacy Task resume funds from its recorded requestor", async () => {
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => new AIMessage("ok") }),
    }) as unknown as AuraModel);
    await runWithTaskCausalHuman("task-requestor", () => invokeChatModelWithFallback(
      messages, tools, A, "agent-owner", "agent-1", null, undefined,
      { fundingHumanUserId: "" },
    ));
    expect(fundingAdmission.mock.calls[0]?.[0]).toBe("task-requestor");
  });

  test("missing causal Human returns a typed denial before capability lookup or model dispatch", async () => {
    const error = await invokeChatModelWithFallback(messages, tools, A, "owner-1", "agent-1", null,
      undefined, { fundingHumanUserId: "" })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(actualTrust.ServerProviderCredentialsDeniedError);
    expect(error).toMatchObject({ code: "server_provider_credentials_required", humanUserId: "" });
    expect(fundingAdmission).not.toHaveBeenCalled();
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  test("binds explicit server provenance around a direct attempt without model controls", async () => {
    const observed: Array<ReturnType<typeof getUsageContext>> = [];
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => {
        observed.push(getUsageContext());
        return new AIMessage("ok");
      } }),
    }) as unknown as AuraModel);

    await invokeChatModelWithFallback(
      messages,
      tools,
      A,
      "agent-owner",
      "agent-1",
      null,
      undefined,
      { fundingHumanUserId: "causal-human", modelFallbackMode: "none" },
    );

    expect(observed[0]?.funding).toEqual({
      kind: "server",
      humanUserId: "causal-human",
      providerRoute: "anthropic",
    });
    expect(observed[0]?.modelControl).toBeUndefined();
  });

  test("records the direct OpenRouter route", async () => {
    let observed: ReturnType<typeof getUsageContext>;
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => {
        observed = getUsageContext();
        return new AIMessage("ok");
      } }),
    }) as unknown as AuraModel);

    await invokeChatModelWithFallback(
      messages,
      tools,
      T1,
      "agent-owner",
      "agent-1",
      null,
      undefined,
      { fundingHumanUserId: "causal-human", modelFallbackMode: "none" },
    );

    expect(observed?.funding).toMatchObject({
      kind: "server",
      providerRoute: "openrouter",
    });
  });

  test("marks only the trusted shared-memory bypass as service-funded", async () => {
    let observed: ReturnType<typeof getUsageContext>;
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => {
        observed = getUsageContext();
        return new AIMessage("ok");
      } }),
    }) as unknown as AuraModel);

    await invokeChatModelWithFallback(
      messages,
      tools,
      A,
      "service-owner",
      "agent-1",
      null,
      undefined,
      { serverFundedService: "shared_memory_maintenance", modelFallbackMode: "none" },
    );

    expect(observed?.funding).toEqual({
      kind: "service",
      providerRoute: "anthropic",
    });
    expect(fundingAdmission).not.toHaveBeenCalled();
  });

  test("unavailable selected model uses only an already-configured eligible fallback", async () => {
    delete process.env["ANTHROPIC_API_KEY"];
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => new AIMessage(`from-${modelId}`) }),
    }) as unknown as AuraModel);

    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);

    expect(out.modelUsed).toBe(B);
    expect(modelIdsFromCalls()).toEqual([B]);
  });

  test("1. enabled false + primary errors → no fallback; single factory model", async () => {
    policyState = { enabled: false, chain: [B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(A);
      return {
        bindTools: () => ({
          invoke: async () => {
            throw TOKEN_LIMIT_ERR;
          },
        }),
      } as unknown as AuraModel;
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/context length exceeded/);

    expect(createUniversalModelMock).toHaveBeenCalledTimes(1);
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("2. enabled true + empty chain + primary errors → no fallback", async () => {
    policyState = { enabled: true, chain: [] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(A);
      return {
        bindTools: () => ({
          invoke: async () => {
            throw TOKEN_LIMIT_ERR;
          },
        }),
      } as unknown as AuraModel;
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/context length exceeded/);

    expect(createUniversalModelMock).toHaveBeenCalledTimes(1);
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("projects independent provider-native cache controls only onto their actual routes", async () => {
    const stable = "stable system and selected tool guidance";
    const prepared = [
      new SystemMessage(`${stable}\nvolatile Memory and message context`),
      new HumanMessage("hello"),
    ];
    const roomId = "22222222-2222-4222-8222-222222222222";
    const invokedMessages: BaseMessage[][] = [];
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async (attemptMessages: BaseMessage[]) => {
          invokedMessages.push(attemptMessages);
          return new AIMessage("ok");
        },
      }),
    }) as unknown as AuraModel);

    await invokeChatModelWithFallback(
      prepared,
      tools,
      X,
      "user-1",
      "agent-1",
      `room:${roomId}`,
      undefined,
      {
        useOpenAIResponsesApi: true,
        preparedStableSystemPrefixLength: stable.length,
        providerCacheRoomId: roomId,
      },
    );
    expect(modelOptionsFromCalls()[0]).toMatchObject({
      openAIExplicitPromptCache: true,
    });
    expect(modelOptionsFromCalls()[0]).not.toHaveProperty("openRouterSessionId");
    expect(invokedMessages[0]?.[0]?.content).toEqual([
      {
        type: "input_text",
        text: stable,
        prompt_cache_breakpoint: { mode: "explicit" },
      },
      { type: "input_text", text: "\nvolatile Memory and message context" },
    ]);

    createUniversalModelMock.mockClear();
    invokedMessages.length = 0;
    await invokeChatModelWithFallback(
      prepared,
      tools,
      T1,
      "user-1",
      "agent-1",
      `room:${roomId}`,
      undefined,
      {
        useOpenAIResponsesApi: true,
        preparedStableSystemPrefixLength: stable.length,
        providerCacheRoomId: roomId,
      },
    );
    expect(modelOptionsFromCalls()[0]).toMatchObject({
      openRouterSessionId: roomId,
    });
    expect(modelOptionsFromCalls()[0]).not.toHaveProperty("openAIExplicitPromptCache");
    expect(invokedMessages[0]?.[0]?.content).toBe(`${stable}\nvolatile Memory and message context`);

    createUniversalModelMock.mockClear();
    invokedMessages.length = 0;
    await invokeChatModelWithFallback(
      prepared,
      tools,
      F,
      "user-1",
      "agent-1",
      `room:${roomId}`,
      undefined,
      {
        useOpenAIResponsesApi: true,
        preparedStableSystemPrefixLength: stable.length,
        providerCacheRoomId: roomId,
      },
    );
    expect(modelOptionsFromCalls()[0]).toMatchObject({
      fireworksSessionAffinityId: roomId,
    });
    expect(modelOptionsFromCalls()[0]).not.toHaveProperty("openAIExplicitPromptCache");
    expect(modelOptionsFromCalls()[0]).not.toHaveProperty("openRouterSessionId");
    expect(invokedMessages[0]?.[0]?.content).toBe(`${stable}\nvolatile Memory and message context`);
  });

  test("3. chain [A,B,C], request A, A errors → B succeeds; A attempted once", async () => {
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-B"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    expect(out.modelUsed).toBe(B);
    expect(out.response).toBeInstanceOf(AIMessage);
    expect(modelIdsFromCalls()).toEqual([A, B]);
  });

  test("a live authority guard checks the provider inputs on fallback and disables SDK retries", async () => {
    policyState = { enabled: true, chain: [A, B] };
    const revoked = new Error("Foreground Journal authority changed");
    const providerCalls: string[] = [];
    let checks = 0;
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          providerCalls.push(modelId);
          throw TOKEN_LIMIT_ERR;
        },
      }),
    }) as unknown as AuraModel);

    const result = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined, {
      beforeProviderDispatch: async (_signal, providerMessages) => {
        expect(providerMessages).toEqual(messages);
        if (++checks > 1) throw revoked;
      },
    }).catch((error: unknown) => error);

    expect(result).toBe(revoked);
    expect(checks).toBe(2);
    expect(providerCalls).toEqual([A]);
    expect(modelIdsFromCalls()).toEqual([A, B]);
    expect(modelOptionsFromCalls().map(options => options?.["maxRetries"])).toEqual([0, 0]);
  });

  test("4. chain [A,B,C], A and B error → C succeeds", async () => {
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A || modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === C) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-C"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    expect(out.modelUsed).toBe(C);
    expect(modelIdsFromCalls()).toEqual([A, B, C]);
  });

  test("5. chain [A,B,C], all error → last error (from C) propagates", async () => {
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> =>
      ({
        bindTools: () => ({
          invoke: async () => {
            throw new Error(`context length exceeded (${modelId})`);
          },
        }),
      }) as unknown as AuraModel,
    );

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/context length exceeded \(google:gemini-2\.5-pro\)/);

    expect(modelIdsFromCalls()).toEqual([A, B, C]);
  });

  test("6. chain [A,B,C], request X not in chain, X errors → implicit-head walks to chain[0]=A, then B succeeds", async () => {
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === X || modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-B"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(messages, tools, X, "user-1", "agent-1", null);
    expect(out.modelUsed).toBe(B);
    // X is attempt #1 (selected). X fails → implicit-head walks the
    // full user chain from index 0: A (fails) → B (succeeds). X is never
    // re-attempted because it is not a chain entry; A and B are walked
    // in chain order.
    expect(modelIdsFromCalls()).toEqual([X, A, B]);
  });

  test("7. effective policy [A,B] (per-agent beats user [A,C,D]) → next is B not C", async () => {
    policyState = { enabled: true, chain: [A, B] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-B"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId} — would be C if user chain leaked`);
    });

    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    expect(out.modelUsed).toBe(B);
    expect(modelIdsFromCalls()).toEqual([A, B]);
  });

  test("OpenAI fallback hop receives Responses opt-in when reasoning is enabled", async () => {
    policyState = { enabled: true, chain: [A, B] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-B"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(
      messages,
      tools,
      A,
      "user-1",
      "agent-1",
      null,
      undefined,
      { reasoningOverrides: {}, useOpenAIResponsesApi: true },
    );

    expect(out.modelUsed).toBe(B);
    expect(modelIdsFromCalls()).toEqual([A, B]);
    const options = modelOptionsFromCalls();
    expect(options).toHaveLength(2);
    expect(options[0]?.["reasoningOutput"]).toBe(true);
    expect(options[0]?.["useOpenAIResponsesApi"]).toBe(true);
    expect(options[1]?.["reasoningOutput"]).toBe(true);
    expect(options[1]?.["useOpenAIResponsesApi"]).toBe(true);
  });

  test("per-model reasoning override false disables OpenAI Responses eligibility on fallback hop", async () => {
    policyState = { enabled: true, chain: [A, B] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-B"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(
      messages,
      tools,
      A,
      "user-1",
      "agent-1",
      null,
      undefined,
      {
        reasoningOverrides: { [B]: false },
        useOpenAIResponsesApi: true,
      },
    );

    expect(out.modelUsed).toBe(B);
    expect(modelIdsFromCalls()).toEqual([A, B]);
    const options = modelOptionsFromCalls();
    expect(options[0]?.["reasoningOutput"]).toBe(true);
    expect(options[1]?.["reasoningOutput"]).toBe(false);
    expect(options[1]?.["useOpenAIResponsesApi"]).toBe(true);
  });

  test("direct GPT-6 Responses reports the sent default or explicit effort with output hidden", async () => {
    const observed: Array<NonNullable<ReturnType<typeof getUsageContext>>["modelControl"]> = [];
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => {
        observed.push(getUsageContext()?.modelControl);
        return new AIMessage("ok");
      } }),
    }) as unknown as AuraModel);

    await invokeChatModelWithFallback(messages, tools, G6, "user-1", "agent-1", null, undefined, {
      modelFallbackMode: "none", sameModelRetryMode: "none",
      useOpenAIResponsesApi: true, reasoningOutput: false,
    });
    await invokeChatModelWithFallback(messages, tools, G6, "user-1", "agent-1", null, undefined, {
      modelFallbackMode: "none", sameModelRetryMode: "none",
      useOpenAIResponsesApi: true, reasoningOutput: false,
      resolveForegroundControls: (modelId) => ({ canonicalModelId: modelId, reasoningEffort: "high" }),
    });

    expect(modelOptionsFromCalls()).toMatchObject([
      { useOpenAIResponsesApi: true, reasoningOutput: false },
      { useOpenAIResponsesApi: true, reasoningOutput: false, reasoningEffort: "high" },
    ]);
    expect(observed).toEqual([
      { canonicalModelId: G6, effectiveModelId: G6, effectiveReasoningEffort: "medium" },
      { canonicalModelId: G6, effectiveModelId: G6, requestedReasoningEffort: "high", effectiveReasoningEffort: "high" },
    ]);
  });

  test("direct GPT-6 Responses reasoning rejection does not retry with reasoning disabled", async () => {
    const rejection = Object.assign(new Error("Invalid request: unsupported reasoning_effort"), { status: 400 });
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => { throw rejection; } }),
    }) as unknown as AuraModel);

    const thrown = await invokeChatModelWithFallback(messages, tools, G6, "user-1", "agent-1", null, undefined, {
      modelFallbackMode: "none", sameModelRetryMode: "none",
      useOpenAIResponsesApi: true, reasoningOutput: false,
    }).catch((error: unknown) => error);

    expect(thrown).toBe(rejection);
    expect(modelIdsFromCalls()).toEqual([G6]);
    expect(modelOptionsFromCalls()[0]?.["useOpenAIResponsesApi"]).toBe(true);
  });

  test("configured fallback recomputes direct GPT-6 Responses options in both directions", async () => {
    for (const chain of [[A, G6], [G6, A]] as const) {
      policyState = { enabled: true, chain: [...chain] };
      createUniversalModelMock.mockReset();
      createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => ({
        bindTools: () => ({ invoke: async () => {
          if (modelId === chain[0]) throw TOKEN_LIMIT_ERR;
          return new AIMessage("fallback-ok");
        } }),
      }) as unknown as AuraModel);
      const out = await invokeChatModelWithFallback(messages, tools, chain[0], "user-1", "agent-1", null, undefined, {
        useOpenAIResponsesApi: true, reasoningOutput: false,
        sameModelRetryMode: "none",
      });
      expect(out.modelUsed).toBe(chain[1]);
      expect(modelIdsFromCalls()).toEqual([...chain]);
      expect(modelOptionsFromCalls()).toMatchObject([
        { useOpenAIResponsesApi: true, reasoningOutput: false },
        { useOpenAIResponsesApi: true, reasoningOutput: false },
      ]);
    }
  });

  // hop event emission (privacy posture verified inline).

  const ROOM_LANE = "room:11111111-1111-4111-8111-111111111111";

  test("P3.1: chain hop emits model.fallback event with from/to/reason matching the failure category", async () => {
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-B"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", ROOM_LANE);

    const hops = capturedEvents.filter(
      (e): e is ModelFallbackEvent => e.type === "model.fallback",
    );
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({
      type: "model.fallback",
      laneKey: ROOM_LANE,
      from: A,
      to: B,
      reason: "context_exceeded",
    });
    // turnId is whatever AsyncLocalStorage returns; in tests with no
    // runWithTurn wrap it falls through to "" — assertion is that the
    // field exists as a string, not a specific value.
    expect(typeof hops[0]?.turnId).toBe("string");
  });

  test("P3.2: chain A→B→C with two errors emits two hop events in order", async () => {
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A || modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === C) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-C"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", ROOM_LANE);

    const hops = capturedEvents.filter(
      (e): e is ModelFallbackEvent => e.type === "model.fallback",
    );
    expect(hops).toHaveLength(2);
    expect(hops[0]).toMatchObject({ from: A, to: B, reason: "context_exceeded" });
    expect(hops[1]).toMatchObject({ from: B, to: C, reason: "context_exceeded" });
  });

  test("P3.3: enabled=false + primary errors → zero hop events", async () => {
    policyState = { enabled: false, chain: [B, C] };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => {
      return {
        bindTools: () => ({
          invoke: async () => {
            throw TOKEN_LIMIT_ERR;
          },
        }),
      } as unknown as AuraModel;
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", ROOM_LANE);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);

    const hops = capturedEvents.filter((e) => e.type === "model.fallback");
    expect(hops).toHaveLength(0);
  });

  test("P3.4: laneKey null (system tasks / no room context) → no hop events emitted even when chain walks", async () => {
    policyState = { enabled: true, chain: [A, B] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      return {
        bindTools: () => ({
          invoke: async () => new AIMessage("from-B"),
        }),
      } as unknown as AuraModel;
    });

    // Confirm the chain DID walk (modelUsed === B) so the lack of
    // hops below is from laneKey gating, not from chain not firing.
    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    expect(out.modelUsed).toBe(B);

    const hops = capturedEvents.filter((e) => e.type === "model.fallback");
    expect(hops).toHaveLength(0);
  });

  test("P3.5: PRIVACY — hop event carries zero echoed user content", async () => {
    // Drive an error whose message would expose user prompt content.
    // The hop event MUST NOT contain it.
    const PROMPT_LEAK = "ECHO_OF_USER_PROMPT_THAT_MUST_NOT_LEAK_VIA_HOP_EVENT";
    policyState = { enabled: true, chain: [A, B] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw new Error(`context length exceeded — prompt was: ${PROMPT_LEAK}`);
            },
          }),
        } as unknown as AuraModel;
      }
      return {
        bindTools: () => ({
          invoke: async () => new AIMessage("from-B"),
        }),
      } as unknown as AuraModel;
    });

    await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", ROOM_LANE);

    const hops = capturedEvents.filter(
      (e): e is ModelFallbackEvent => e.type === "model.fallback",
    );
    expect(hops).toHaveLength(1);
    const serialized = JSON.stringify(hops[0]);
    expect(serialized).not.toContain(PROMPT_LEAK);
    expect(serialized).not.toContain("context length exceeded");
    // The hop event's surface is purely categorical:
    expect(Object.keys(hops[0] ?? {}).sort()).toEqual(
      ["from", "laneKey", "reason", "to", "turnId", "type"].sort(),
    );
  });

  // automatic fallback only before assistant-visible output.

  const TURN = "turn-visible-output-fallback-gate";

  test("zero visible output — timeout on primary still falls back", async () => {
    policyState = { enabled: true, chain: [A, B] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw new ProviderTimeoutError(A, 60_000);
            },
          }),
        } as unknown as AuraModel;
      }
      return {
        bindTools: () => ({
          invoke: async () => new AIMessage("from-B"),
        }),
      } as unknown as AuraModel;
    });

    const out = await runWithTurn(TURN, () =>
      invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null),
    );
    expect(out.modelUsed).toBe(B);
    expect(modelIdsFromCalls()).toEqual([A, B]);
  });

  test("after visible output — timeout does not walk to next model", async () => {
    policyState = { enabled: true, chain: [A, B] };
    // visible output is read from the per-agent slot
    // (`turnContextKey(humanTurnId, agentId)`), so seed it there.
    getOrCreateAgentTurnContextByKey(turnContextKey(TURN, "agent-1")).assistantVisibleOutput = true;

    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(A);
      return {
        bindTools: () => ({
          invoke: async () => {
            throw new ProviderTimeoutError(A, 60_000);
          },
        }),
      } as unknown as AuraModel;
    });

    let thrown: unknown;
    try {
      await runWithTurn(TURN, () =>
        invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null),
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ProviderTimeoutError);
    expect(modelIdsFromCalls()).toEqual([A]);
    const hops = capturedEvents.filter((e) => e.type === "model.fallback");
    expect(hops).toHaveLength(0);
  });

  test("stream chunks on turn context prevent first-token cutoff; invoke completes on primary", async () => {
    _setFirstTokenTimeoutMsForTests(80);
    policyState = { enabled: true, chain: [A, B] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId !== A) throw new Error(`unexpected model ${modelId}`);
      return {
        bindTools: () => ({
          invoke: async (_messages: BaseMessage[], options?: RunnableConfig) => {
            const turnId = getCurrentTurnId();
            const attemptId = options?.metadata?.["model_attempt_id"];
            for (let i = 0; i < 12; i++) {
              if (turnId && typeof attemptId === "string") {
                getOrCreateAgentTurnContextByKey(turnContextKey(turnId, "agent-1"))
                  .modelAttemptProgressSink?.reportMeaningfulProgress(attemptId);
              }
              await new Promise((r) => setTimeout(r, 15));
            }
            return new AIMessage("from-A-long-stream");
          },
        }),
      } as unknown as AuraModel;
    });

    const out = await runWithTurn(TURN, () =>
      invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null),
    );
    expect(out.modelUsed).toBe(A);
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("a synchronous provider throw clears its bound attempt sink", async () => {
    const syncFailure = new Error("synchronous provider failure");
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: () => { throw syncFailure; },
      }),
    }) as unknown as AuraModel);

    let thrown: unknown;
    try {
      await runWithTurn(TURN, () =>
        invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null),
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(syncFailure);
    expect(getOrCreateAgentTurnContextByKey(turnContextKey(TURN, "agent-1")).modelAttemptProgressSink).toBeUndefined();
  });

  test("every same-model retry and fallback invocation gets a distinct exact attempt ID", async () => {
    policyState = { enabled: true, chain: [A, B] };
    const attempts: Array<{ modelId: string; attemptId: unknown }> = [];
    let aCalls = 0;
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async (_messages: BaseMessage[], options?: RunnableConfig) => {
          const metadata = options?.metadata;
          attempts.push({
            modelId: typeof metadata?.["model_id"] === "string" ? metadata["model_id"] : "",
            attemptId: metadata?.["model_attempt_id"],
          });
          if (modelId === A) {
            aCalls += 1;
            if (aCalls === 1) throw Object.assign(new Error("rate limited"), { status: 429 });
            throw new ProviderTimeoutError(A, 60_000);
          }
          return new AIMessage("from-B");
        },
      }),
    }) as unknown as AuraModel);

    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    expect(out.modelUsed).toBe(B);
    expect(attempts.map((attempt) => attempt.modelId)).toEqual([A, A, B]);
    expect(attempts.every((attempt) => typeof attempt.attemptId === "string" && attempt.attemptId.length > 0)).toBe(true);
    expect(new Set(attempts.map((attempt) => attempt.attemptId)).size).toBe(3);
  });

  // implicit-head — the selected model is always attempt #1; a
  // recoverable failure walks the FULL user chain from the top even
  // when the selected model isn't a member of the chain. Dedupe guards
  // against re-attempting the originally-selected model during the walk.

  const IMAGE_MESSAGES = [
    new HumanMessage({
      content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    }),
  ];

  test("selected not in chain + recoverable error → walk advances to chain[0] and onward; model.fallback hop fires", async () => {
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === X || modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-B"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(messages, tools, X, "user-1", "agent-1", ROOM_LANE);
    expect(out.modelUsed).toBe(B);
    expect(modelIdsFromCalls()).toEqual([X, A, B]);

    // The first hop (X → A) is the implicit-head hop: from an
    // out-of-chain selected model to chain[0]. Assert it surfaces as a
    // model.fallback event so the workbench can render the notice.
    const hops = capturedEvents.filter(
      (e): e is ModelFallbackEvent => e.type === "model.fallback",
    );
    expect(hops).toHaveLength(2);
    expect(hops[0]).toMatchObject({ from: X, to: A, reason: "context_exceeded" });
    expect(hops[1]).toMatchObject({ from: A, to: B, reason: "context_exceeded" });
  });

  test("selected appears in chain → not re-attempted (dedupe guard fires on duplicate chain entry)", async () => {
    // Chain has A twice. Selected A fails → walk forward. Without the
    // dedupe guard, the second A (at index 2) would be
    // re-attempted. With it, we skip to C.
    policyState = { enabled: true, chain: [A, B, A, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A || modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === C) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-C"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    expect(out.modelUsed).toBe(C);
    // A is attempted exactly once (attempt #1); the second A in the
    // chain is skipped by the dedupe guard; B and C are walked in order.
    expect(modelIdsFromCalls()).toEqual([A, B, C]);
  });

  test("enabled=false AND empty-chain → no fallback (unchanged)", async () => {
    // Combined guard: both disable conditions collapse to undefined.
    policyState = { enabled: false, chain: [] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(X);
      return {
        bindTools: () => ({
          invoke: async () => {
            throw TOKEN_LIMIT_ERR;
          },
        }),
      } as unknown as AuraModel;
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(messages, tools, X, "user-1", "agent-1", null);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/context length exceeded/);
    expect(modelIdsFromCalls()).toEqual([X]);
    expect(capturedEvents.filter((e) => e.type === "model.fallback")).toHaveLength(0);
  });

  test("vision thread, head IN chain → text-only chain entries skipped, vision-capable head reached", async () => {
    // Selected T1 (text-only) IS in the chain at index 0. Thread has
    // images → vision-skip preflight fires for T1 → walk from idx+1=1.
    // T2 at index 1 is text-only → skipped by the vision guard. V at
    // index 2 is vision-capable → used.
    policyState = { enabled: true, chain: [T1, T2, V] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === T1) {
        // Should never be invoked — vision-skip preflight hops away
        // before calling createUniversalModel.
        return {
          bindTools: () => ({
            invoke: async () => {
              throw new Error(`unexpected invoke of text-only ${modelId}`);
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === V) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-V"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(IMAGE_MESSAGES, tools, T1, "user-1", "agent-1", null);
    expect(out.modelUsed).toBe(V);
    // T1 is never constructed (vision-skip preflight hops before
    // createUniversalModel); T2 is skipped silently by the vision
    // guard; only V is constructed.
    expect(modelIdsFromCalls()).toEqual([V]);
  });

  test("vision thread, head OUT of chain → implicit-head walk skips text-only chain entries, reaches vision-capable one", async () => {
    // Selected T1 (text-only) is NOT in the chain. Thread has images →
    // vision-skip preflight fires for T1 → implicit-head starts
    // the walk at chain[0]. T2 at index 0 is text-only → skipped by
    // the vision guard. V at index 1 is vision-capable → used.
    policyState = { enabled: true, chain: [T2, V] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === T1) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw new Error(`unexpected invoke of text-only ${modelId}`);
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === V) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-V"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(IMAGE_MESSAGES, tools, T1, "user-1", "agent-1", null);
    expect(out.modelUsed).toBe(V);
    expect(modelIdsFromCalls()).toEqual([V]);
  });
});

describe("invokeChatModelWithFallback — Surplus serving order", () => {
  const messages = [new HumanMessage("serve this")];
  const tools: StructuredTool[] = [];

  beforeEach(() => {
    Object.assign(process.env, TEST_PROVIDER_KEYS);
    cachedServerModelConfig = { preferSurplus: true };
    policyState = { enabled: false, chain: [] };
    createUniversalModelMock.mockReset();
    invokeSurplusChatAttemptMock.mockReset();
    fundingAdmission.mockReset();
    fundingAdmission.mockImplementation(async () => undefined);
    markModelInvokeFailureMock.mockReset();
    capturedEvents.length = 0;
    _resetAgentTurnContextsForTests();
    _setFirstTokenTimeoutMsForTests(undefined);
  });

  test("uses a successful Surplus response without invoking the direct provider", async () => {
    invokeSurplusChatAttemptMock.mockResolvedValue({
      kind: "served",
      response: new AIMessage("surplus success"),
    });
    createUniversalModelMock.mockImplementation(async () => {
      throw new Error("direct provider must not be constructed after Surplus succeeds");
    });

    const result = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);

    expect(result).toMatchObject({ modelUsed: A, response: { content: "surplus success" } });
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  test("uses keyed Surplus for a signed OpenRouter model without a direct key", async () => {
    const { getActiveModelCatalogSync } = await import("../../src/config/model-catalog/runtime-catalog");
    const entry = getActiveModelCatalogSync().catalog.entries.find((row) => row.id === T1);
    expect(entry).toMatchObject({ id: T1, defaultEnabled: true, provider: "openrouter" });
    delete process.env["OPENROUTER_API_KEY"];
    const persistedFunding: UsageFundingProvenance[] = [];
    const ambientFunding: UsageFundingProvenance[] = [];
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      if (!input) throw new Error("Surplus attempt input missing");
      persistedFunding.push(input.funding);
      const response = await input.invokeModel({
        invoke: async () => {
          const funding = getUsageContext()?.funding;
          if (funding) ambientFunding.push(funding);
          return new AIMessage("surplus openrouter");
        },
      }, input.messages, input.config);
      return { kind: "served", response };
    });

    const result = await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null);

    expect(result).toMatchObject({ modelUsed: T1, response: { content: "surplus openrouter" } });
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
    expect(persistedFunding).toEqual([{
      kind: "server",
      humanUserId: "user-1",
      providerRoute: "surplus",
    }]);
    expect(ambientFunding).toEqual(persistedFunding);
  });

  test("keeps a keyless OpenRouter model unavailable while Surplus policy is off", async () => {
    cachedServerModelConfig = { preferSurplus: false };
    delete process.env["OPENROUTER_API_KEY"];

    const thrown = await invokeChatModelWithFallback(messages, tools, T1, "user-1", "agent-1", null)
      .catch((error: unknown) => error);

    expect(thrown).toMatchObject({
      name: "ModelUnavailableError",
      code: "model_unavailable",
      modelId: T1,
      availability: "missing-key",
    });
    expect(invokeSurplusChatAttemptMock).not.toHaveBeenCalled();
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  test("tries Surplus with Kimi K3's catalogue-default standard profile", async () => {
    const id = "fireworks:accounts/fireworks/models/kimi-k3";
    const { getActiveModelCatalogSync } = await import("../../src/config/model-catalog/runtime-catalog");
    const { resolveModelControlSelection } = await import("../../src/config/model-control-selection");
    const entry = getActiveModelCatalogSync().catalog.entries.find((row) => row.id === id)!;
    const selection = resolveModelControlSelection({ catalogByModelId: new Map([[id, entry]]), catalogDefaultModelId: id });
    expect(selection.status).toBe("resolved");
    if (selection.status !== "resolved") throw new Error("Kimi controls did not resolve");
    const servingProfileId = selection.effective.servingProfileId;
    if (servingProfileId !== "standard") throw new Error("Kimi standard profile missing");
    delete process.env["FIREWORKS_API_KEY"];
    invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "served", response: new AIMessage("surplus kimi") });
    const result = await invokeChatModelWithFallback(messages, tools, id, "user-1", "agent-1", null, {}, {
      resolveForegroundControls: () => ({ canonicalModelId: id, servingProfileId }),
    });
    expect(result).toMatchObject({ modelUsed: id, response: { content: "surplus kimi" } });
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  function serverSurplusRecoverySession() {
    let recoveryOpened = 0;
    const personal: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt() {},
      async runAttempt(modelId, callback, transport) {
        expect(modelId).toBe(A);
        expect(transport).toBe("direct");
        return callback({
          usageFunding: { kind: "personal", humanUserId: "user-1", payerHumanId: "user-1",
            providerRoute: "anthropic", credentialId: "11111111-1111-4111-8111-111111111111", credentialRevision: 3 },
          personalCredential: { apiKey: "synthetic-personal-recovery-key" },
        });
      },
    };
    const primary: ForegroundChatFundingSession = {
      kind: "server",
      admission: { modelId: A, binding: { kind: "server", providerRoute: "surplus" } },
      async recheckAttempt() {},
      async runAttempt(modelId, callback, transport) {
        expect(modelId).toBe(A);
        if (transport === "direct") throw Object.assign(new Error("provider_credentials_missing"), { code: "provider_credentials_missing" });
        return callback({ usageFunding: { kind: "server", humanUserId: "user-1", providerRoute: "surplus" } });
      },
      async openPersonalDirectRecovery(modelId) {
        expect(modelId).toBe(A);
        recoveryOpened++;
        return personal;
      },
    };
    return { primary, recoveryOpened: () => recoveryOpened };
  }

  test("unanswered server Surplus recovers on the same model with a separate personal cost attempt", async () => {
    const h = serverSurplusRecoverySession();
    recoveryCostBegins.length = 0;
    recoveryCostSettlements.length = 0;
    const marketplaceFunding: UsageFundingProvenance[] = [];
    const directFunding: UsageFundingProvenance[] = [];
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      marketplaceFunding.push(input!.funding);
      return { kind: "direct_fallback" };
    });
    createUniversalModelMock.mockImplementation(async (_modelId, options): Promise<AuraModel> => {
      expect(options?.["personalCredential"]).toEqual({ apiKey: "synthetic-personal-recovery-key" });
      return { bindTools: () => ({ invoke: async () => {
        directFunding.push(getUsageContext()!.funding!);
        return new AIMessage("personal recovery answer");
      } }) } as unknown as AuraModel;
    });
    const result = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, {}, {
      fundingSession: h.primary, modelFallbackMode: "none",
    });
    expect(result.response.content).toBe("personal recovery answer");
    expect(h.recoveryOpened()).toBe(1);
    expect(h.primary.admission?.binding).toEqual({ kind: "server", providerRoute: "surplus" });
    expect(marketplaceFunding).toEqual([{ kind: "server", humanUserId: "user-1", providerRoute: "surplus" }]);
    expect(directFunding).toHaveLength(1);
    expect(directFunding[0]).toMatchObject({ kind: "personal", payerHumanId: "user-1", providerRoute: "anthropic", credentialRevision: 3 });
    expect(recoveryCostBegins).toHaveLength(1);
    expect(recoveryCostBegins[0]).toMatchObject({ userId: "user-1", providerRoute: "anthropic", credentialRevision: 3, model: A });
    expect(recoveryCostSettlements.at(-1)).toMatchObject({ outcome: "succeeded", costState: "unknown" });
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("a failed personal recovery stays personal, sanitizes its error and cannot enter the model chain", async () => {
    const h = serverSurplusRecoverySession();
    policyState = { enabled: true, chain: [B, C] };
    invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "direct_fallback" });
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({
      invoke: async () => { throw Object.assign(new Error("private-provider-payload"), { status: 503 }); },
    }) } as unknown as AuraModel));
    const error = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, {}, {
      fundingSession: h.primary,
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "PersonalProviderInvocationError" });
    expect(String(error)).not.toContain("private-provider-payload");
    expect(modelIdsFromCalls()).toEqual([A]);
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
    expect(h.recoveryOpened()).toBe(1);
  });

  test.each(["personal_credentials_disabled", "personal_credentials_forbidden", "personal_credential_stale", "personal_credential_unavailable"])("personal recovery admission failure %s is terminal before provider classification", async (code) => {
    const h = serverSurplusRecoverySession();
    const admissionError = Object.assign(new Error(code), { code });
    h.primary.openPersonalDirectRecovery = async () => { throw admissionError; };
    policyState = { enabled: true, chain: [B, C] };
    invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "direct_fallback" });
    const error = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, {}, {
      fundingSession: h.primary,
    }).catch((caught: unknown) => caught);
    expect(error).toBe(admissionError);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
  });

  test("a recovery revision failure before its callback stays a terminal session error", async () => {
    const h = serverSurplusRecoverySession();
    const admissionError = Object.assign(new Error("personal_credential_stale"), { code: "personal_credential_stale" });
    h.primary.openPersonalDirectRecovery = async () => ({
      kind: "personal",
      async recheckAttempt() {},
      async runAttempt() { throw admissionError; },
    });
    policyState = { enabled: true, chain: [B, C] };
    invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "direct_fallback" });
    const error = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, {}, {
      fundingSession: h.primary,
    }).catch((caught: unknown) => caught);
    expect(error).toBe(admissionError);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
  });

  test("successful Surplus and cancellation do not open personal recovery", async () => {
    const h = serverSurplusRecoverySession();
    invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "served", response: new AIMessage("served") });
    await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, {}, { fundingSession: h.primary });
    expect(h.recoveryOpened()).toBe(0);
    const cancellation = new AbortController();
    invokeSurplusChatAttemptMock.mockImplementation(async () => {
      cancellation.abort(new Error("caller cancelled"));
      return { kind: "direct_fallback" };
    });
    expect(invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, { signal: cancellation.signal }, {
      fundingSession: h.primary,
    })).rejects.toThrow("caller cancelled");
    expect(h.recoveryOpened()).toBe(0);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  test("cancellation inside personal recovery returns only the caller's reason", async () => {
    const h = serverSurplusRecoverySession();
    const cancellation = new AbortController();
    const reason = new Error("personal recovery cancelled");
    policyState = { enabled: true, chain: [B, C] };
    invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "direct_fallback" });
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({
      invoke: async () => {
        cancellation.abort(reason);
        throw new Error("private-cancelled-provider-payload");
      },
    }) } as unknown as AuraModel));
    const error = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null,
      { signal: cancellation.signal }, { fundingSession: h.primary }).catch((caught: unknown) => caught);
    expect(error).toBe(reason);
    expect(modelIdsFromCalls()).toEqual([A]);
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
    expect(h.recoveryOpened()).toBe(1);
  });

  test("tries the original direct provider only after a definitive Surplus refusal", async () => {
    const order: string[] = [];
    let directFunding: UsageFundingProvenance | undefined;
    invokeSurplusChatAttemptMock.mockImplementation(async () => {
      order.push("surplus");
      return { kind: "direct_fallback" };
    });
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          order.push("direct");
          directFunding = getUsageContext()?.funding;
          return new AIMessage("direct success");
        },
      }),
    }) as unknown as AuraModel);

    const result = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);

    expect(result.modelUsed).toBe(A);
    expect(order).toEqual(["surplus", "direct"]);
    expect(modelIdsFromCalls()).toEqual([A]);
    expect(directFunding).toMatchObject({ kind: "server", providerRoute: "anthropic" });
  });

  test("advances to the configured chain when Surplus refuses and the original provider has no credential", async () => {
    delete process.env["ANTHROPIC_API_KEY"];
    policyState = { enabled: true, chain: [B] };
    const order: string[] = [];
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      order.push(`surplus:${input?.route.catalogModelId}`);
      return input?.route.catalogModelId === A
        ? { kind: "direct_fallback" }
        : { kind: "served", response: new AIMessage("chain success") };
    });
    createUniversalModelMock.mockImplementation(async (modelId) => {
      order.push(`direct:${modelId}`);
      throw new Error(`unexpected direct provider ${modelId}`);
    });

    const result = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);

    expect(result.modelUsed).toBe(B);
    expect(order).toEqual([`surplus:${A}`, `surplus:${B}`]);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  test("returns the typed friendly-error input when refusal has neither direct credentials nor a chain", async () => {
    delete process.env["ANTHROPIC_API_KEY"];
    invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "direct_fallback" });

    const thrown = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null)
      .catch((error: unknown) => error);

    expect(thrown).toMatchObject({
      name: "SurplusDirectFallbackUnavailableError",
      code: "surplus_direct_fallback_unavailable",
    });
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  test("advances to the configured chain after direct authentication fails following a Surplus refusal", async () => {
    policyState = { enabled: true, chain: [B] };
    const order: string[] = [];
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      order.push(`surplus:${input?.route.catalogModelId}`);
      return input?.route.catalogModelId === A
        ? { kind: "direct_fallback" }
        : { kind: "served", response: new AIMessage("fallback success") };
    });
    createUniversalModelMock.mockImplementation(async (modelId): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          order.push(`direct:${modelId}`);
          throw Object.assign(new Error("credential rejected"), { status: 401 });
        },
      }),
    }) as unknown as AuraModel);

    const result = await invokeChatModelWithFallback(
      messages,
      tools,
      A,
      "user-1",
      "agent-1",
      null,
      undefined,
      { sameModelRetryMode: "none" },
    );

    expect(result.modelUsed).toBe(B);
    expect(order).toEqual([`surplus:${A}`, `direct:${A}`, `surplus:${B}`]);
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("uses only the direct provider while the Surplus policy is off", async () => {
    cachedServerModelConfig = { preferSurplus: false };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => new AIMessage("direct only") }),
    }) as unknown as AuraModel);

    const result = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);

    expect(result.modelUsed).toBe(A);
    expect(invokeSurplusChatAttemptMock).not.toHaveBeenCalled();
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("keeps a direct authentication failure terminal when Surplus was not attempted", async () => {
    cachedServerModelConfig = { preferSurplus: false };
    policyState = { enabled: true, chain: [B] };
    createUniversalModelMock.mockImplementation(async (modelId): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          throw Object.assign(new Error(`credential rejected for ${modelId}`), { status: 401 });
        },
      }),
    }) as unknown as AuraModel);

    const thrown = await invokeChatModelWithFallback(
      messages,
      tools,
      A,
      "user-1",
      "agent-1",
      null,
      undefined,
      { sameModelRetryMode: "none" },
    ).catch((error: unknown) => error);

    expect(thrown).toMatchObject({ status: 401 });
    expect(invokeSurplusChatAttemptMock).not.toHaveBeenCalled();
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("strict mode does not widen a missing-direct Surplus refusal into the user chain", async () => {
    delete process.env["ANTHROPIC_API_KEY"];
    policyState = { enabled: true, chain: [B] };
    invokeSurplusChatAttemptMock.mockResolvedValue({ kind: "direct_fallback" });

    const thrown = await invokeChatModelWithFallback(
      messages,
      tools,
      A,
      "user-1",
      "agent-1",
      null,
      undefined,
      { modelFallbackMode: "none" },
    ).catch((error: unknown) => error);

    expect(thrown).toMatchObject({ code: "surplus_direct_fallback_unavailable" });
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  test("uses direct same-model after an undelivered Surplus outcome despite earlier turn output", async () => {
    policyState = { enabled: true, chain: [B] };
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      expect(input?.hasDeliveredOutput()).toBe(false);
      return { kind: "direct_fallback" };
    });
    createUniversalModelMock.mockImplementation(async (modelId): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => new AIMessage(`direct answer from ${modelId}`) }),
    }) as unknown as AuraModel);

    const turnId = "surplus-earlier-output";
    const result = await runWithTurn(turnId, async () => {
      getOrCreateAgentTurnContextByKey(turnContextKey(turnId, "agent-1")).assistantVisibleOutput = true;
      return await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null);
    });

    expect(result.modelUsed).toBe(A);
    expect(result.response.content).toBe(`direct answer from ${A}`);
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("keeps an uncertain Surplus failure terminal after its own streamed output was delivered", async () => {
    policyState = { enabled: true, chain: [B] };
    const uncertain = new SurplusOutcomeUnknownError();
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      const [manager] = await CallbackManager.configure(input?.config.callbacks)!.handleChatModelStart(
        { lc: 1, type: "not_implemented", id: ["synthetic-surplus"] },
        [messages],
      );
      await manager!.handleLLMNewToken("visible answer", undefined, undefined, undefined, undefined, {
        chunk: new ChatGenerationChunk({ text: "visible answer", message: new AIMessageChunk("visible answer") }),
      });
      expect(input?.hasDeliveredOutput()).toBe(true);
      throw uncertain;
    });

    const thrown = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null)
      .catch((error: unknown) => error);

    expect(thrown).toBe(uncertain);
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  test("does not replay a cancelled Surplus request through direct or chain providers", async () => {
    policyState = { enabled: true, chain: [B] };
    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      markStarted();
      return await new Promise<never>((_resolve, reject) => {
        input?.config.signal?.addEventListener("abort", () => {
          reject(new Error("surplus request aborted"));
        }, { once: true });
      });
    });

    const pending = invokeChatModelWithFallback(
      messages,
      tools,
      A,
      "user-1",
      "agent-1",
      null,
      { signal: controller.signal },
    ).catch((error: unknown) => error);
    await started;
    controller.abort(new Error("cancelled by caller"));
    const thrown = await pending;

    expect(thrown).toMatchObject({ message: "surplus request aborted" });
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });
});

// strict / no-chain mode. An exact Task `model_id` pin MUST NOT
// silently execute another model. `modelFallbackMode: "none"` suppresses every
// cross-model hop (provider error, context preflight, vision incompatibility,
// capability error) while preserving bounded same-model short retries.
// Foreground / non-exact callers stay on `"agent_chain"` (default) and retain
// the existing fallback chain — covered by regression tests below.
describe("invokeChatModelWithFallback — strict mode", () => {
  const messages = [new HumanMessage("hi")];
  const tools: StructuredTool[] = [];
  // vision-skip path: T1 is text-only (real catalog capability); an
  // image-bearing thread triggers the vision-skip preflight.
  const IMAGE_MESSAGES = [
    new HumanMessage({
      content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    }),
  ];
  const ROOM_LANE = "room:22222222-2222-4222-8222-222222222222";

  beforeEach(() => {
    policyState = { enabled: false, chain: [] };
    createUniversalModelMock.mockReset();
    capturedEvents.length = 0;
    _resetAgentTurnContextsForTests();
    _setFirstTokenTimeoutMsForTests(undefined);
  });

  test("strict: provider failure on X never attempts Y; original error propagates", async () => {
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(A);
      return {
        bindTools: () => ({
          invoke: async () => {
            throw TOKEN_LIMIT_ERR;
          },
        }),
      } as unknown as AuraModel;
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined, {
        modelFallbackMode: "none",
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/context length exceeded/);

    // Only X (A) was constructed; Y (B/C) never were. No hop event emitted.
    expect(modelIdsFromCalls()).toEqual([A]);
    expect(capturedEvents.filter((e) => e.type === "model.fallback")).toHaveLength(0);
  });

  test("strict: context-too-large preflight on X never attempts Y; PreparedContextExceededError propagates", async () => {
    // T1's real catalog context window is 262_144 tokens. A message whose
    // estimated input tokens exceed (context - safety margin) triggers the
    // preflight PreparedContextExceededError before any model is constructed.
    policyState = { enabled: true, chain: [T1, V] };
    // ~1.1M chars → ~275K estimated tokens > 262_144 - 4_096 → preflight throws.
    const big = "x".repeat(1_100_000);
    const bigMessages = [new HumanMessage(big)];
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => {
      throw new Error(`unexpected factory call in strict preflight mode`);
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(bigMessages, tools, T1, "user-1", "agent-1", null, undefined, {
        modelFallbackMode: "none",
      });
    } catch (e) {
      thrown = e;
    }
    expect(isPreparedContextExceededError(thrown)).toBe(true);
    // No model was constructed (preflight hops before createUniversalModel),
    // and strict mode refused the chain hop.
    expect(modelIdsFromCalls()).toEqual([]);
    expect(capturedEvents.filter((e) => e.type === "model.fallback")).toHaveLength(0);
  });

  test("strict: vision mismatch never attempts Y; no vision-capable hop", async () => {
    // T1 is text-only (real catalog capability). Thread has images → vision-
    // availability preflight fires → strict mode refuses the chain hop and
    // returns the typed capability reason before constructing any model.
    policyState = { enabled: true, chain: [T1, V] };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => {
      throw new Error(`unexpected factory call in strict vision mode`);
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(IMAGE_MESSAGES, tools, T1, "user-1", "agent-1", null, undefined, {
        modelFallbackMode: "none",
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/does not accept image input/);
    expect(modelIdsFromCalls()).toEqual([]);
    expect(capturedEvents.filter((e) => e.type === "model.fallback")).toHaveLength(0);
  });

  test("strict: capability error on X never attempts Y", async () => {
    policyState = { enabled: true, chain: [A, B] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(A);
      return {
        bindTools: () => ({
          invoke: async () => {
            throw new Error("400 This model does not support image inputs");
          },
        }),
      } as unknown as AuraModel;
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined, {
        modelFallbackMode: "none",
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/does not support image inputs/);
    expect(modelIdsFromCalls()).toEqual([A]);
    expect(capturedEvents.filter((e) => e.type === "model.fallback")).toHaveLength(0);
  });

  test("strict: bounded same-model short retries are preserved (X retried, not hopped to Y)", async () => {
    // A retryable 429 on the first invoke is retried against the SAME model
    // (invokeOnceWithShortRetries), which then succeeds. Strict mode must
    // not widen this into a hop to B.
    policyState = { enabled: true, chain: [A, B] };
    let aInvokes = 0;
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(A);
      return {
        bindTools: () => ({
          invoke: async () => {
            aInvokes++;
            if (aInvokes === 1) {
              throw Object.assign(new Error("rate limited"), { status: 429 });
            }
            return new AIMessage("from-A-after-retry");
          },
        }),
      } as unknown as AuraModel;
    });

    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined, {
      modelFallbackMode: "none",
    });
    expect(out.modelUsed).toBe(A);
    expect(aInvokes).toBe(2);
    expect(modelIdsFromCalls()).toEqual([A]);
    expect(capturedEvents.filter((e) => e.type === "model.fallback")).toHaveLength(0);
  });

  test("caller cancellation is never retried, cooled down, or widened into fallback", async () => {
    policyState = { enabled: true, chain: [A, B] };
    const parent = new AbortController();
    let invokes = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(A);
      return {
        bindTools: () => ({
          invoke: async (_messages: BaseMessage[], config?: RunnableConfig) => {
            invokes += 1;
            markStarted();
            return await new Promise<never>((_, reject) => {
              config?.signal?.addEventListener("abort", () => {
                reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
              }, { once: true });
            });
          },
        }),
      } as unknown as AuraModel;
    });

    const pending = invokeChatModelWithFallback(
      messages,
      tools,
      A,
      "user-1",
      "agent-1",
      null,
      { signal: parent.signal },
    );
    await started;
    const cancellation = new Error("job cancelled by user");
    parent.abort(cancellation);

    await pending.then(
      () => { throw new Error("expected cancellation"); },
      (error) => expect(error).toBe(cancellation),
    );
    expect(invokes).toBe(1);
    expect(modelIdsFromCalls()).toEqual([A]);
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
    expect(capturedEvents.filter((event) => event.type === "model.fallback")).toHaveLength(0);
  });

  test("durable background policy uses one exact attempt with its own provider deadline", async () => {
    policyState = { enabled: true, chain: [A, B] };
    let invokes = 0;
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(A);
      return {
        bindTools: () => ({
          invoke: async () => {
            invokes += 1;
            throw Object.assign(new Error("rate limited"), { status: 429 });
          },
        }),
      } as unknown as AuraModel;
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(
        messages,
        tools,
        A,
        "user-1",
        "agent-1",
        null,
        undefined,
        {
          modelFallbackMode: "none",
          sameModelRetryMode: "none",
          providerTimeoutMs: 20_000,
        },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("rate limited");
    expect(invokes).toBe(1);
    expect(modelIdsFromCalls()).toEqual([A]);
    // The explicit caller deadline is owned by the Agent supervisor, not the
    // provider constructor's unrelated local 120s/default timer.
    expect(modelOptionsFromCalls()[0]?.["timeoutMs"]).toBeNull();
  });

  test("first-progress override permits delayed success, preserves idle timeout and cleans up cancellation without a second request", async () => {
    for (const outcome of ["delayed-success", "first-timeout", "idle-timeout", "parent-abort", "absolute-timeout"] as const) {
      createUniversalModelMock.mockReset();
      capturedEvents.length = 0;
      _resetAgentTurnContextsForTests();
      policyState = { enabled: true, chain: [A, B] };
      const legacy = resolveModelAttemptPolicy(A);
      const firstProgressTimeoutMs = legacy.firstProgressMs + legacy.progressIdleMs;
      let now = 0;
      let nextTimer = 0;
      const timers = new Map<number, { due: number; callback: () => void }>();
      const setTimer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms = 0) => {
        const id = ++nextTimer;
        timers.set(id, { due: now + ms, callback });
        return id as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout);
      const clearTimer = spyOn(globalThis, "clearTimeout").mockImplementation(((id: ReturnType<typeof setTimeout>) => {
        timers.delete(id as unknown as number);
      }) as typeof clearTimeout);
      const advance = (ms: number) => {
        now += ms;
        for (const [id, timer] of [...timers]) if (timer.due <= now) { timers.delete(id); timer.callback(); }
      };
      const parent = new AbortController();
      let begin!: () => void;
      const started = new Promise<void>((resolve) => { begin = resolve; });
      let finish!: (value: AIMessage) => void;
      let progress!: () => void;
      let providerSignal: AbortSignal | undefined;
      let invokes = 0;
      createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({
        invoke: (_messages: BaseMessage[], options?: RunnableConfig) => {
          invokes++;
          providerSignal = options?.signal;
          const attemptId = options?.metadata?.["model_attempt_id"];
          progress = () => {
            expect(typeof attemptId).toBe("string");
            getOrCreateAgentTurnContextByKey(turnContextKey("first-progress-policy", "agent-1"))
              .modelAttemptProgressSink?.reportMeaningfulProgress(attemptId as string);
          };
          begin();
          return new Promise<AIMessage>((resolve, reject) => {
            finish = resolve;
            options?.signal?.addEventListener("abort", () => reject(new Error("provider aborted")), { once: true });
          });
        },
      }) }) as unknown as AuraModel);
      try {
        const pending = runWithTurn("first-progress-policy", () => invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null,
          { signal: parent.signal }, { firstProgressTimeoutMs, modelFallbackMode: "none", sameModelRetryMode: "none",
            ...(outcome === "absolute-timeout" ? { providerTimeoutMs: legacy.firstProgressMs / 2 } : {}) })).catch((error: unknown) => error);
        await started;
        expect([...timers.values()].map((timer) => timer.due).sort((a, b) => a - b)).toEqual(outcome === "absolute-timeout"
          ? [legacy.firstProgressMs / 2, firstProgressTimeoutMs] : [firstProgressTimeoutMs]);
        if (outcome !== "absolute-timeout") {
          advance(legacy.firstProgressMs + 1);
          expect(providerSignal?.aborted).toBe(false);
        }
        const cancellation = new Error("owner paused research");
        if (outcome === "delayed-success") finish(new AIMessage("delayed primary result"));
        else if (outcome === "parent-abort") parent.abort(cancellation);
        else if (outcome === "first-timeout") advance(firstProgressTimeoutMs);
        else if (outcome === "absolute-timeout") advance(legacy.firstProgressMs / 2);
        else {
          progress();
          expect([...timers.values()].map((timer) => timer.due - now)).toEqual([legacy.progressIdleMs]);
          advance(legacy.progressIdleMs);
        }
        const result = await pending;
        if (outcome === "delayed-success") expect(result).toMatchObject({ modelUsed: A, response: { content: "delayed primary result" } });
        else if (outcome === "parent-abort") expect(result).toBe(cancellation);
        else expect(result).toMatchObject({ details: { kind: outcome === "idle-timeout" ? "progress_idle_timeout" : outcome === "absolute-timeout" ? "absolute_timeout" : "first_progress_timeout",
          policyProvenance: { firstProgress: { kind: "caller_override" }, progressIdle: { kind: "temporary_legacy" } } } });
        expect(invokes).toBe(1);
        expect(modelIdsFromCalls()).toEqual([A]);
        expect(capturedEvents.filter((event) => event.type === "model.fallback")).toHaveLength(0);
        expect(timers.size).toBe(0);
        expect(getOrCreateAgentTurnContextByKey(turnContextKey("first-progress-policy", "agent-1")).modelAttemptProgressSink).toBeUndefined();
      } finally { parent.abort(); setTimer.mockRestore(); clearTimer.mockRestore(); }
    }
  });

  test("invalid first-progress overrides and already-aborted calls never invoke a provider", async () => {
    for (const firstProgressTimeoutMs of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const error: unknown = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined,
        { firstProgressTimeoutMs }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RangeError);
    }
    const parent = new AbortController();
    const reason = new Error("already cancelled");
    parent.abort(reason);
    const error: unknown = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, { signal: parent.signal },
      { firstProgressTimeoutMs: 600_000, modelFallbackMode: "none" }).catch((caught: unknown) => caught);
    expect(error).toBe(reason);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });

  test("strict: exhausting same-model retries does NOT widen to chain (X only, then throw)", async () => {
    // Both same-model attempts fail with 429. Strict mode must NOT hop to B;
    // the rate-limit error propagates after the bounded retry is exhausted.
    policyState = { enabled: true, chain: [A, B] };
    let aInvokes = 0;
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      expect(modelId).toBe(A);
      return {
        bindTools: () => ({
          invoke: async () => {
            aInvokes++;
            throw Object.assign(new Error("rate limited"), { status: 429 });
          },
        }),
      } as unknown as AuraModel;
    });

    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined, {
        modelFallbackMode: "none",
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    // Both bounded same-model attempts fired; no hop to B.
    expect(aInvokes).toBe(2);
    expect(modelIdsFromCalls()).toEqual([A]);
    expect(capturedEvents.filter((e) => e.type === "model.fallback")).toHaveLength(0);
  });

  test("regression: default (omitted) mode preserves normal fallback A→B with hop event", async () => {
    // Foreground / non-exact callers omit modelFallbackMode → default
    // "agent_chain" → existing fallback behavior is unchanged.
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-B"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", ROOM_LANE);
    expect(out.modelUsed).toBe(B);
    expect(modelIdsFromCalls()).toEqual([A, B]);
    const hops = capturedEvents.filter((e): e is ModelFallbackEvent => e.type === "model.fallback");
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ from: A, to: B, reason: "context_exceeded" });
  });

  test("regression: explicit agent_chain mode preserves normal fallback A→B→C", async () => {
    policyState = { enabled: true, chain: [A, B, C] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => {
      if (modelId === A || modelId === B) {
        return {
          bindTools: () => ({
            invoke: async () => {
              throw TOKEN_LIMIT_ERR;
            },
          }),
        } as unknown as AuraModel;
      }
      if (modelId === C) {
        return {
          bindTools: () => ({
            invoke: async () => new AIMessage("from-C"),
          }),
        } as unknown as AuraModel;
      }
      throw new Error(`unexpected model ${modelId}`);
    });

    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined, {
      modelFallbackMode: "agent_chain",
    });
    expect(out.modelUsed).toBe(C);
    expect(modelIdsFromCalls()).toEqual([A, B, C]);
  });
});

describe("invokeChatModelWithFallback — remote-only rows", () => {
  const messages = [new HumanMessage("hi")];
  const tools: StructuredTool[] = [];

  beforeEach(() => {
    resetRuntimeModelCatalog();
    policyState = { enabled: false, chain: [] };
    createUniversalModelMock.mockReset();
    capturedEvents.length = 0;
    _resetAgentTurnContextsForTests();
    _setFirstTokenTimeoutMsForTests(undefined);
  });

  afterAll(() => {
    resetRuntimeModelCatalog();
  });

  test("supported Anthropic and Fireworks B-only rows pass invocation preflight without restart", async () => {
    const catalog: ModelCatalog = {
      version: 1,
      catalogVersion: "2026.07.18.5",
      publishedAt: "2026-07-18T15:00:00Z",
      entries: [
        {
          id: "anthropic:claude-b-only",
          displayName: "Claude B-only",
          provider: "anthropic",
          routing: "first-party",
          priority: 1,
          defaultEnabled: true,
          limits: { contextTokens: 200_000, outputTokens: 32_000 },
          cost: { coefficient: 1.25 },
          privacy: { grade: 1 },
          intelligence: { tier: "strong" },
        },
        {
          id: "fireworks:accounts/fireworks/models/b-only",
          displayName: "Fireworks B-only",
          provider: "fireworks",
          routing: "fireworks",
          priority: 2,
          defaultEnabled: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          features: { tools: true, structuredOutputs: false, reasoning: true },
          limits: { contextTokens: 200_000, outputTokens: 32_000 },
          cost: { coefficient: 0.42 },
          privacy: { grade: 4 },
          intelligence: { tier: "strong" },
        },
      ],
    };
    configureRuntimeModelCatalog({
      loader: {
        get: async () => ({
          catalog,
          source: "remote-fresh",
          stale: false,
          fetchedAt: "2026-07-18T15:00:00.000Z",
          originUrl: "https://media.nautilo.ai/models/latest.json",
          reason: "",
          catalogVersion: catalog.catalogVersion,
        }),
        refresh: async () => {},
        clearCache: () => {},
      },
    });
    await hydrateRuntimeModelCatalog();

    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => new AIMessage(`from-${modelId}`),
      }),
    }) as unknown as AuraModel);

    for (const id of [
      "anthropic:claude-b-only",
      "fireworks:accounts/fireworks/models/b-only",
    ]) {
      const out = await invokeChatModelWithFallback(
        messages,
        tools,
        id,
        "user-1",
        "agent-1",
        null,
      );
      expect(out.modelUsed).toBe(id);
    }
    const imageOut = await invokeChatModelWithFallback(
      [new HumanMessage({
        content: [
          { type: "text", text: "inspect" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aaa" } },
        ],
      })],
      tools,
      "fireworks:accounts/fireworks/models/b-only",
      "user-1",
      "agent-1",
      null,
    );
    expect(imageOut.modelUsed).toBe("fireworks:accounts/fireworks/models/b-only");
    expect(modelIdsFromCalls()).toEqual([
      "anthropic:claude-b-only",
      "fireworks:accounts/fireworks/models/b-only",
      "fireworks:accounts/fireworks/models/b-only",
    ]);
  });

  const GLM = "fireworks:accounts/fireworks/models/glm-5p3";
  function safeTimeout(overrides: Partial<NonNullable<ProviderTimeoutError["details"]>> = {}) {
    return new ProviderTimeoutError(GLM, 180_000, { kind: "progress_idle_timeout", attemptId: "timed-out-attempt",
      policyProvenance: {}, elapsedMs: 185_030, visibleOutput: false, partialState: true,
      abortRequested: true, safeToFallback: true, ...overrides });
  }

  test("safe idle timeout retries the exact GLM with original inputs and a fresh attempt", async () => {
    policyState = { enabled: true, chain: [B] };
    const attempts: unknown[] = [];
    const inputs: BaseMessage[][] = [];
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({
      invoke: async (input: BaseMessage[], options?: RunnableConfig) => {
        inputs.push(input); attempts.push(options?.metadata?.["model_attempt_id"]);
        if (attempts.length === 1) throw safeTimeout();
        return new AIMessage("continued research");
      },
    }) }) as unknown as AuraModel);
    const out = await invokeChatModelWithFallback(messages, tools, GLM, "user-1", "agent-1", null, undefined,
      { modelFallbackMode: "none" });
    expect(out.modelUsed).toBe(GLM);
    expect(modelIdsFromCalls()).toEqual([GLM]);
    expect(attempts).toHaveLength(2);
    expect(new Set(attempts).size).toBe(2);
    expect(inputs[0]).toEqual(inputs[1]);
    expect(capturedEvents.filter(e => e.type === "model.fallback")).toHaveLength(0);
  });

  test("actual supervisor timeout aborts the old request before the same-model retry", async () => {
    _setFirstTokenTimeoutMsForTests(30);
    let attempts = 0;
    let oldRequestAborted = false;
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({
      invoke: async (_input: BaseMessage[], options?: RunnableConfig) => {
        attempts++;
        if (attempts === 1) return new Promise<AIMessage>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            oldRequestAborted = true;
            const reason: unknown = options.signal?.reason;
            reject(reason instanceof Error ? reason : new Error("request aborted"));
          }, { once: true });
        });
        expect(oldRequestAborted).toBe(true);
        expect(options?.signal?.aborted).toBe(false);
        return new AIMessage("recovered");
      },
    }) }) as unknown as AuraModel);
    const out = await invokeChatModelWithFallback(messages, tools, GLM, "user-1", "agent-1", null, undefined,
      { modelFallbackMode: "none" });
    expect(out.modelUsed).toBe(GLM);
    expect(attempts).toBe(2);
  });

  test("safe timeout exhaustion is bounded to two same-model attempts", async () => {
    policyState = { enabled: true, chain: [B] };
    let attempts = 0;
    const failure = safeTimeout();
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({
      invoke: async () => { attempts++; throw failure; },
    }) }) as unknown as AuraModel);
    const thrown = await invokeChatModelWithFallback(messages, tools, GLM, "user-1", "agent-1", null, undefined,
      { modelFallbackMode: "none" }).catch((error: unknown) => error);
    expect(thrown).toBe(failure);
    expect(attempts).toBe(2);
    expect(modelIdsFromCalls()).toEqual([GLM]);
  });

  for (const [label, failure] of [
    ["visible output", safeTimeout({ visibleOutput: true })],
    ["unsafe outcome", safeTimeout({ safeToFallback: false })],
    ["not aborted", safeTimeout({ abortRequested: false })],
    ["unknown provenance", new ProviderTimeoutError(GLM, 180_000)],
  ] as const) test(`timeout with ${label} is not replayed`, async () => {
    let attempts = 0;
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({
      invoke: async () => { attempts++; throw failure; },
    }) }) as unknown as AuraModel);
    const thrown = await invokeChatModelWithFallback(messages, tools, GLM, "user-1", "agent-1", null, undefined,
      { modelFallbackMode: "none" }).catch((error: unknown) => error);
    expect(thrown).toBe(failure);
    expect(attempts).toBe(1);
  });

  test("cancelling during timeout backoff prevents another request", async () => {
    const controller = new AbortController();
    const cancelled = new Error("caller stopped research");
    let attempts = 0;
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({
      invoke: async () => {
        attempts++;
        setTimeout(() => controller.abort(cancelled), 10);
        throw safeTimeout();
      },
    }) }) as unknown as AuraModel);
    const thrown = await invokeChatModelWithFallback(messages, tools, GLM, "user-1", "agent-1", null,
      { signal: controller.signal }, { modelFallbackMode: "none" }).catch((error: unknown) => error);
    expect(thrown).toBe(cancelled);
    expect(attempts).toBe(1);
  });

});

describe("invokeChatModelWithFallback — foreground controls", () => {
  const messages = [new HumanMessage("hi")];
  const tools: StructuredTool[] = [];
  beforeEach(() => { policyState = { enabled: false, chain: [] }; createUniversalModelMock.mockReset(); _resetAgentTurnContextsForTests(); });

  test("uses an explicit selected effort instead of silently defaulting to medium", async () => {
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({ invoke: async () => new AIMessage("ok") }) }) as unknown as AuraModel);
    await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined, {
      resolveForegroundControls: (modelId) => ({ canonicalModelId: modelId, reasoningEffort: "high" }),
    });
    expect(modelOptionsFromCalls()[0]).toMatchObject({ reasoningOutput: true, reasoningEffort: "high" });
  });

  test("re-resolves every fallback target rather than copying incompatible controls", async () => {
    policyState = { enabled: true, chain: [B] };
    createUniversalModelMock.mockImplementation(async (modelId: string): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => { if (modelId === A) throw TOKEN_LIMIT_ERR; return new AIMessage("fallback-ok"); } }),
    }) as unknown as AuraModel);
    const resolvedFor: string[] = [];
    const out = await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined, {
      resolveForegroundControls: (modelId) => {
        resolvedFor.push(modelId);
        return modelId === A ? { canonicalModelId: A, reasoningEffort: "high" } : { canonicalModelId: B };
      },
    });
    expect(out.modelUsed).toBe(B);
    expect(resolvedFor).toEqual([A, B]);
    expect(modelOptionsFromCalls()[0]).toMatchObject({ reasoningEffort: "high" });
    expect(modelOptionsFromCalls()[1]).not.toHaveProperty("reasoningEffort");
  });

  test("rejects a tuple belonging to another candidate", async () => {
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({ bindTools: () => ({ invoke: async () => new AIMessage("not-reached") }) }) as unknown as AuraModel);
    let thrown: unknown;
    try {
      await invokeChatModelWithFallback(messages, tools, A, "user-1", "agent-1", null, undefined, {
        resolveForegroundControls: () => ({ canonicalModelId: B, reasoningEffort: "high" }),
      });
    } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain(`Resolved foreground controls belong to "${B}"`);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });
});

describe("invokeChatModelWithFallback — foreground funding session", () => {
  const messages = [new HumanMessage("personally funded")];

  beforeEach(() => {
    Object.assign(process.env, TEST_PROVIDER_KEYS);
    policyState = { enabled: false, chain: [] };
    createUniversalModelMock.mockReset();
    fundingAdmission.mockReset();
    fundingAdmission.mockImplementation(async () => undefined);
    markModelInvokeFailureMock.mockReset();
    _resetAgentTurnContextsForTests();
  });

  test.each([
    { cachedPreference: true, admittedRoute: "anthropic", expectedTransport: "direct" },
    { cachedPreference: false, admittedRoute: "surplus", expectedTransport: "surplus" },
  ] as const)(
    "keeps an admitted server $expectedTransport route when the global preference changes",
    async ({ cachedPreference, admittedRoute, expectedTransport }) => {
      cachedServerModelConfig = { preferSurplus: cachedPreference };
      const session: ForegroundChatFundingSession = {
        kind: "server",
        async recheckAttempt() {},
        async runAttempt(_modelId, callback) {
          return callback({
            usageFunding: {
              kind: "server",
              humanUserId: "human-1",
              providerRoute: admittedRoute,
            },
          });
        },
      };
      invokeSurplusChatAttemptMock.mockResolvedValue({
        kind: "served",
        response: new AIMessage("surplus pinned"),
      });
      createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
        bindTools: () => ({ invoke: async () => new AIMessage("direct pinned") }),
      }) as unknown as AuraModel);

      const result = await invokeChatModelWithFallback(
        messages, [], A, "owner-1", "agent-1", null, undefined,
        { fundingSession: session, sameModelRetryMode: "none" },
      );

      expect(result.response.content).toBe(`${expectedTransport} pinned`);
      expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(expectedTransport === "surplus" ? 1 : 0);
      expect(createUniversalModelMock).toHaveBeenCalledTimes(expectedTransport === "direct" ? 1 : 0);
    },
  );

  test("re-admits a server Surplus refusal on direct and records direct provenance", async () => {
    cachedServerModelConfig = { preferSurplus: false };
    const transports: Array<"direct" | "surplus" | undefined> = [];
    const surplusFunding: UsageFundingProvenance[] = [];
    let directFunding: UsageFundingProvenance | undefined;
    const session: ForegroundChatFundingSession = {
      kind: "server",
      async recheckAttempt() {},
      async runAttempt(_modelId, callback, transport) {
        transports.push(transport);
        return callback({
          usageFunding: {
            kind: "server",
            humanUserId: "human-1",
            providerRoute: transport === "direct" ? "anthropic" : "surplus",
          },
        });
      },
    };
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      if (input) surplusFunding.push(input.funding);
      return { kind: "direct_fallback" };
    });
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => {
        directFunding = getUsageContext()?.funding;
        return new AIMessage("server direct fallback");
      } }),
    }) as unknown as AuraModel);

    const result = await invokeChatModelWithFallback(
      messages, [], A, "owner-1", "agent-1", null, undefined,
      { fundingSession: session, sameModelRetryMode: "none" },
    );

    expect(result.response.content).toBe("server direct fallback");
    expect(transports).toEqual([undefined, "direct"]);
    expect(surplusFunding).toHaveLength(1);
    expect(surplusFunding[0]).toMatchObject({
      kind: "server", humanUserId: "human-1", providerRoute: "surplus",
    });
    expect(directFunding).toMatchObject({
      kind: "server", humanUserId: "human-1", providerRoute: "anthropic",
    });
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(createUniversalModelMock).toHaveBeenCalledTimes(1);
  });

  test("keeps definitive-refusal fallback personal, binds zero tools, and attributes each exact attempt", async () => {
    delete process.env["ANTHROPIC_API_KEY"];
    delete process.env["OPENAI_API_KEY"];
    policyState = { enabled: true, chain: [A, B] };
    const rechecks: string[] = [];
    const attempts: string[] = [];
    const boundToolCounts: number[] = [];
    const observedFunding: unknown[] = [];
    const session: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt(modelId) { rechecks.push(modelId); },
      async runAttempt(modelId, callback) {
        attempts.push(modelId);
        return callback({
          personalCredential: { apiKey: `personal-${modelId}` },
          usageFunding: {
            kind: "personal",
            humanUserId: "human-1",
            payerHumanId: "human-1",
            providerRoute: modelId.split(":", 1)[0]!,
            credentialId: `credential-${modelId}`,
            credentialRevision: 3,
          },
        });
      },
    };
    createUniversalModelMock.mockImplementation(async (modelId, options): Promise<AuraModel> => ({
      bindTools(boundTools) {
        boundToolCounts.push(boundTools.length);
        return {
          invoke: async () => {
            observedFunding.push(getUsageContext()?.funding);
            if (modelId === A) {
              throw Object.assign(new Error("provider rate limited"), { status: 429 });
            }
            return new AIMessage("personal success");
          },
        };
      },
      invoke: async () => new AIMessage(String(options?.["personalCredential"])),
    }));
    const fakeTool = { name: "paid_tool", description: "must not bind", schema: {} } as StructuredTool;

    const result = await invokeChatModelWithFallback(
      messages, [fakeTool], A, "owner-1", "agent-1", null, undefined,
      { fundingSession: session, sameModelRetryMode: "none" },
    );

    expect(result.modelUsed).toBe(B);
    expect(attempts).toEqual([A, B]);
    expect(rechecks).toEqual([B]);
    expect(boundToolCounts).toEqual([0, 0]);
    expect(modelOptionsFromCalls().map((options) => options?.["personalCredential"])).toEqual([
      { apiKey: `personal-${A}` },
      { apiKey: `personal-${B}` },
    ]);
    expect(observedFunding).toEqual([
      expect.objectContaining({ kind: "personal", credentialId: `credential-${A}` }),
      expect.objectContaining({ kind: "personal", credentialId: `credential-${B}` }),
    ]);
    expect(fundingAdmission).not.toHaveBeenCalled();
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
  });

  test.each(["subscription_limit", "subscription_unavailable", "reconnect_required", "stream_interrupted"] as const)(
    "preserves safe ChatGPT %s recovery without retrying or changing funding", async code => {
      policyState = { enabled: true, chain: [B, A] };
      const failure = new ChatGPTSubscriptionError(code);
      let invokes = 0;
      const session: ForegroundChatFundingSession = {
        kind: "personal",
        async recheckAttempt() { throw new Error("must not admit fallback"); },
        async runAttempt(_modelId, callback) {
          return callback({ personalCredential: { kind: "chatgpt_plan", accessToken: "synthetic-subscription-token" },
            usageFunding: { kind: "personal", humanUserId: "human-1", payerHumanId: "human-1", providerRoute: "openai-chatgpt",
              credentialId: "synthetic-registration", credentialRevision: 1 } });
        },
      };
      createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
        bindTools: () => ({ invoke: async () => { invokes++; throw failure; } }),
      }) as unknown as AuraModel);
      const thrown = await invokeChatModelWithFallback(messages, [], B, "owner-1", "agent-1", null, undefined,
        { fundingSession: session }).catch((error: unknown) => error);
      expect(thrown).toBe(failure);
      expect(invokes).toBe(1);
      expect(modelIdsFromCalls()).toEqual([B]);
      expect(fundingAdmission).not.toHaveBeenCalled();
    },
  );

  test("does not widen an uncertain personal 503 after partial output into chain fallback", async () => {
    policyState = { enabled: true, chain: [A, B] };
    const turnId = "personal-unknown-after-partial-output";
    const attempts: string[] = [];
    const session: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt() { throw new Error("must not recheck for fallback"); },
      async runAttempt(modelId, callback) {
        attempts.push(modelId);
        return callback({
          personalCredential: { apiKey: `personal-${modelId}` },
          usageFunding: {
            kind: "personal", humanUserId: "human-1", payerHumanId: "human-1",
            providerRoute: modelId.split(":", 1)[0]!, credentialId: `credential-${modelId}`,
            credentialRevision: 1,
          },
        });
      },
    };
    let invokes = 0;
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          invokes += 1;
          getOrCreateAgentTurnContextByKey(turnContextKey(turnId, "agent-1")).assistantVisibleOutput = true;
          throw Object.assign(new Error("provider unavailable"), { status: 503 });
        },
      }),
      invoke: async () => new AIMessage("unused"),
    }));

    const thrown = await runWithTurn(turnId, () => invokeChatModelWithFallback(
      messages, [], A, "owner-1", "agent-1", null, undefined,
      { fundingSession: session, sameModelRetryMode: "none" },
    )).then(() => null, (error: unknown) => error);

    expect(classifyError(thrown).category).toBe("SERVICE_ERROR");
    expect(attempts).toEqual([A]);
    expect(invokes).toBe(1);
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("does not short-retry an uncertain personal 503", async () => {
    const rechecks: string[] = [];
    let invokes = 0;
    const session: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt(modelId) { rechecks.push(modelId); },
      async runAttempt(_modelId, callback) {
        return callback({
          personalCredential: { apiKey: "personal-key" },
          usageFunding: {
            kind: "personal", humanUserId: "human-1", payerHumanId: "human-1",
            providerRoute: "anthropic", credentialId: "credential-1", credentialRevision: 1,
          },
        });
      },
    };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          invokes += 1;
          throw Object.assign(new Error("outcome unknown"), { status: 503 });
        },
      }),
      invoke: async () => new AIMessage("unused"),
    }));

    const thrown = await invokeChatModelWithFallback(
      messages, [], A, "owner-1", "agent-1", null, undefined,
      { fundingSession: session },
    ).then(() => null, (error: unknown) => error);

    expect(classifyError(thrown).category).toBe("SERVICE_ERROR");
    expect(invokes).toBe(1);
    expect(rechecks).toEqual([]);
  });

  test("does not retry or fall back after an unverified personal 499 with timeout-shaped wording", async () => {
    policyState = { enabled: true, chain: [A, B] };
    const attempts: string[] = [];
    const rechecks: string[] = [];
    let invokes = 0;
    const session: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt(modelId) { rechecks.push(modelId); },
      async runAttempt(modelId, callback) {
        attempts.push(modelId);
        return callback({
          personalCredential: { apiKey: `personal-${modelId}` },
          usageFunding: {
            kind: "personal", humanUserId: "human-1", payerHumanId: "human-1",
            providerRoute: modelId.split(":", 1)[0]!, credentialId: `credential-${modelId}`,
            credentialRevision: 1,
          },
        });
      },
    };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          invokes += 1;
          throw Object.assign(new Error("provider request timed out"), { status: 499 });
        },
      }),
      invoke: async () => new AIMessage("unused"),
    }));

    const thrown = await invokeChatModelWithFallback(
      messages, [], A, "owner-1", "agent-1", null, undefined,
      { fundingSession: session },
    ).then(() => null, (error: unknown) => error);

    expect(classifyError(thrown).category).toBe("TIMEOUT");
    expect(attempts).toEqual([A]);
    expect(invokes).toBe(1);
    expect(rechecks).toEqual([]);
    expect(modelIdsFromCalls()).toEqual([A]);
  });

  test("rechecks the pinned session before retrying a definitive personal refusal", async () => {
    const rechecks: string[] = [];
    let invokes = 0;
    const session: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt(modelId) { rechecks.push(modelId); },
      async runAttempt(_modelId, callback) {
        return callback({
          personalCredential: { apiKey: "personal-key" },
          usageFunding: {
            kind: "personal", humanUserId: "human-1", payerHumanId: "human-1",
            providerRoute: "anthropic", credentialId: "credential-1", credentialRevision: 1,
          },
        });
      },
    };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          invokes += 1;
          if (invokes === 1) throw Object.assign(new Error("rate limited"), { status: 429 });
          return new AIMessage("retried");
        },
      }),
      invoke: async () => new AIMessage("unused"),
    }));

    const result = await invokeChatModelWithFallback(
      messages, [], A, "owner-1", "agent-1", null, undefined,
      { fundingSession: session },
    );

    expect(result.modelUsed).toBe(A);
    expect(invokes).toBe(2);
    expect(rechecks).toEqual([A]);
  });

  test("does not retry a personal refusal after assistant-visible partial output", async () => {
    const turnId = "personal-refusal-after-partial-output";
    const rechecks: string[] = [];
    let invokes = 0;
    const session: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt(modelId) { rechecks.push(modelId); },
      async runAttempt(_modelId, callback) {
        return callback({
          personalCredential: { apiKey: "personal-key" },
          usageFunding: {
            kind: "personal", humanUserId: "human-1", payerHumanId: "human-1",
            providerRoute: "anthropic", credentialId: "credential-1", credentialRevision: 1,
          },
        });
      },
    };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          invokes += 1;
          getOrCreateAgentTurnContextByKey(turnContextKey(turnId, "agent-1")).assistantVisibleOutput = true;
          throw Object.assign(new Error("late rate limit"), { status: 429 });
        },
      }),
      invoke: async () => new AIMessage("unused"),
    }));

    const thrown = await runWithTurn(turnId, () => invokeChatModelWithFallback(
      messages, [], A, "owner-1", "agent-1", null, undefined,
      { fundingSession: session },
    )).then(() => null, (error: unknown) => error);

    expect(classifyError(thrown).category).toBe("RATE_LIMIT");
    expect(invokes).toBe(1);
    expect(rechecks).toEqual([]);
  });

  test("does not classify an injected funding failure as a provider fallback", async () => {
    policyState = { enabled: true, chain: [A, B] };
    const fundingError = Object.assign(new Error("funding changed"), { status: 503 });
    const session: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt() {},
      async runAttempt() { throw fundingError; },
    };

    const thrown = await invokeChatModelWithFallback(
      messages, [], A, "owner-1", "agent-1", null, undefined,
      { fundingSession: session, sameModelRetryMode: "none" },
    ).then(() => null, (error: unknown) => error);

    expect(thrown).toBe(fundingError);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
  });

  test("sanitizes personal provider failures before they leave the attempt boundary", async () => {
    const syntheticSecret = "sk-personal-secret-must-not-escape";
    const session: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt() {},
      async runAttempt(_modelId, callback) {
        return callback({
          personalCredential: { apiKey: syntheticSecret },
          usageFunding: {
            kind: "personal", humanUserId: "human-1", payerHumanId: "human-1",
            providerRoute: "anthropic", credentialId: "credential-1", credentialRevision: 1,
          },
        });
      },
    };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          throw Object.assign(new Error(`invalid api key ${syntheticSecret}`), { status: 401 });
        },
      }),
      invoke: async () => new AIMessage("unused"),
    }));

    const thrown = await invokeChatModelWithFallback(
      messages, [], A, "owner-1", "agent-1", null, undefined,
      { fundingSession: session, sameModelRetryMode: "none" },
    ).then(() => null, (error: unknown) => error);

    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).not.toContain(syntheticSecret);
    expect((thrown as { code?: string }).code).toBe("AUTHENTICATION_ERROR");
    expect(classifyError(thrown).category).toBe("AUTH_ERROR");
  });

  test("keeps personal OpenRouter isolated from server provider health state", async () => {
    const session: ForegroundChatFundingSession = {
      kind: "personal",
      async recheckAttempt() {},
      async runAttempt(_modelId, callback) {
        return callback({
          personalCredential: { apiKey: "personal-openrouter-key" },
          usageFunding: {
            kind: "personal", humanUserId: "human-1", payerHumanId: "human-1",
            providerRoute: "openrouter", credentialId: "credential-or", credentialRevision: 4,
          },
        });
      },
    };
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({
        invoke: async () => {
          throw Object.assign(new Error("personal upstream failed"), { status: 502 });
        },
      }),
      invoke: async () => new AIMessage("unused"),
    }));

    const thrown = await invokeChatModelWithFallback(
      messages, [], T1, "owner-1", "agent-1", null, undefined,
      { fundingSession: session, sameModelRetryMode: "none" },
    ).then(() => null, (error: unknown) => error);

    expect(classifyError(thrown).category).toBe("SERVICE_ERROR");
    expect(modelOptionsFromCalls()[0]?.["personalCredential"]).toEqual({ apiKey: "personal-openrouter-key" });
    expect(markModelInvokeFailureMock).not.toHaveBeenCalled();
  });
});


describe("personal marketplace invocation", () => {
  beforeEach(() => {
    createUniversalModelMock.mockReset(); invokeSurplusChatAttemptMock.mockReset(); fundingAdmission.mockClear();
    policyState = { enabled: false, chain: [] }; _resetAgentTurnContextsForTests();
  });
  function session(directAvailable: boolean | ((modelId: string) => boolean) = true): ForegroundChatFundingSession {
    return { kind: "personal", recheckAttempt: async () => {},
      async runAttempt(modelId, run, transport) {
        const hasDirect = typeof directAvailable === "function"
          ? directAvailable(modelId)
          : directAvailable;
        if (transport === "direct" && !hasDirect) {
          throw new PersonalDirectFundingUnavailableError();
        }
        const route = transport === "direct" ? modelId.split(":", 1)[0]! : "surplus";
        return run({ usageFunding: { kind: "personal", humanUserId: "payer", payerHumanId: "payer",
          providerRoute: route, credentialId: `caller-${route}`, credentialRevision: 1 },
          personalCredential: { apiKey: `caller-secret-${route}` } });
      } };
  }
  function directSession(recheckAttempt: ForegroundChatFundingSession["recheckAttempt"] = async () => {}): ForegroundChatFundingSession {
    return {
      kind: "personal",
      recheckAttempt,
      async runAttempt(_modelId, run) {
        return run({
          usageFunding: { kind: "personal", humanUserId: "payer", payerHumanId: "payer",
            providerRoute: "anthropic", credentialId: "caller-anthropic", credentialRevision: 1 },
          personalCredential: { apiKey: "caller-secret-anthropic" },
        });
      },
    };
  }
  test("runs the recovery guard after direct funding recheck and immediately before provider invocation", async () => {
    const order: string[] = [];
    const fundingSession = directSession(async (_modelId, transport) => { order.push(`recheck:${transport}`); });
    createUniversalModelMock.mockImplementation(async () => {
      order.push("model");
      return { bindTools: () => {
        order.push("bind");
        return { invoke: async () => { order.push("provider"); return new AIMessage("direct"); } };
      } } as unknown as AuraModel;
    });

    const result = await invokeChatModelWithFallback([new HumanMessage("memory")], [], A,
      "payer", "agent-1", null, undefined, {
        fundingSession, modelFallbackMode: "none", sameModelRetryMode: "none",
        beforeProviderDispatch: async () => { order.push("grant"); },
      });

    expect(result.response.content).toBe("direct");
    expect(order).toEqual(["model", "bind", "recheck:direct", "grant", "provider"]);
  });

  test("revoked direct authority and final cancellation never consume or reach the provider", async () => {
    let providerCalls = 0;
    let grantCalls = 0;
    const revoked = new Error("recovery authority revoked");
    createUniversalModelMock.mockImplementation(async () => ({ bindTools: () => ({
      invoke: async () => { providerCalls += 1; return new AIMessage("unreachable"); },
    }) }) as unknown as AuraModel);
    const revokedResult = await invokeChatModelWithFallback([new HumanMessage("memory")], [], A,
      "payer", "agent-1", null, undefined, {
        fundingSession: directSession(), modelFallbackMode: "none", sameModelRetryMode: "none",
        beforeProviderDispatch: async () => { grantCalls += 1; throw revoked; },
      }).catch((error: unknown) => error);
    expect(revokedResult).toBe(revoked);
    expect({ grantCalls, providerCalls }).toEqual({ grantCalls: 1, providerCalls: 0 });

    const cancellation = new AbortController();
    const cancelledSession = directSession(async () => { cancellation.abort(new Error("cancelled at final preflight")); });
    const cancelled = await invokeChatModelWithFallback([new HumanMessage("memory")], [], A,
      "payer", "agent-1", null, { signal: cancellation.signal }, {
        fundingSession: cancelledSession, modelFallbackMode: "none", sameModelRetryMode: "none",
        beforeProviderDispatch: async () => { grantCalls += 1; },
      }).catch((error: unknown) => error);
    expect(cancelled).toMatchObject({ message: "cancelled at final preflight" });
    expect({ grantCalls, providerCalls }).toEqual({ grantCalls: 1, providerCalls: 0 });
  });

  test("runs the same final recovery guard on a qualified Surplus provider attempt", async () => {
    cachedServerModelConfig = { preferSurplus: true };
    const order: string[] = [];
    const fundingSession: ForegroundChatFundingSession = {
      ...session(false),
      recheckAttempt: async (_modelId, transport) => { order.push(`recheck:${transport}`); },
    };
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      order.push("marketplace-adapter");
      await input?.assertStillAuthorized?.();
      await input?.beforeProviderDispatch?.();
      order.push("provider");
      return { kind: "served", response: new AIMessage("surplus") };
    });

    const result = await invokeChatModelWithFallback([new HumanMessage("memory")], [], A,
      "payer", "agent-1", null, undefined, {
        fundingSession, modelFallbackMode: "none", sameModelRetryMode: "none",
        beforeProviderDispatch: async () => { order.push("grant"); },
      });

    expect(result.response.content).toBe("surplus");
    expect(order).toEqual(["marketplace-adapter", "recheck:surplus", "grant", "provider"]);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });
  test("uses the personal marketplace key before the matching caller direct key", async () => {
    cachedServerModelConfig = { preferSurplus: true };
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      expect(input!.apiKey).toBe("caller-secret-surplus");
      expect(input!.funding).toMatchObject({ kind: "personal", providerRoute: "surplus", credentialId: "caller-surplus" });
      return { kind: "direct_fallback" };
    });
    createUniversalModelMock.mockImplementation(async (_model, options) => {
      expect(options?.["personalCredential"]).toEqual({ apiKey: "caller-secret-anthropic" });
      return { bindTools: () => ({ invoke: async () => new AIMessage("caller direct answer") }) } as unknown as AuraModel;
    });
    const result = await invokeChatModelWithFallback([new HumanMessage("Synthetic personal text")], [], A,
      "payer", "agent-1", null, undefined, { fundingSession: session(), modelFallbackMode: "none", sameModelRetryMode: "none" });
    expect(result.response.content).toBe("caller direct answer");
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1); expect(createUniversalModelMock).toHaveBeenCalledTimes(1);
    expect(fundingAdmission).not.toHaveBeenCalled();
  });
  test("keeps admitted research tools on a personal Surplus-only attempt", async () => {
    cachedServerModelConfig = { preferSurplus: true };
    const researchTool = { name: "search", description: "closed research search", schema: {} } as StructuredTool;
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      expect(input!.apiKey).toBe("caller-secret-surplus");
      expect(input!.tools.map((tool) => tool.name)).toEqual(["search"]);
      expect(input!.toolBindingOptions).toEqual({ tool_choice: "required" });
      expect(input!.funding).toMatchObject({ kind: "personal", providerRoute: "surplus" });
      return { kind: "served", response: new AIMessage("research answer") };
    });
    const fundingSession: ForegroundChatFundingSession = { ...session(false), workload: "research" };

    const result = await invokeChatModelWithFallback(
      [new HumanMessage("research")], [researchTool], A,
      "payer", "agent-1", null, undefined,
      { fundingSession, modelFallbackMode: "none", sameModelRetryMode: "none", toolBindingOptions: { tool_choice: "required" } },
    );

    expect(result.response.content).toBe("research answer");
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });
  test("falls back directly after an undelivered uncertain personal research Surplus attempt", async () => {
    cachedServerModelConfig = { preferSurplus: true };
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      const [manager] = await CallbackManager.configure(input?.config.callbacks)!.handleChatModelStart(
        { lc: 1, type: "not_implemented", id: ["synthetic-research-surplus"] },
        [[new HumanMessage("research")]],
      );
      await manager!.handleLLMNewToken("", undefined, undefined, undefined, undefined, {
        chunk: new ChatGenerationChunk({
          text: "",
          message: new AIMessageChunk({
            content: "",
            tool_call_chunks: [{ id: "call-search", name: "search", args: '{"query":"topic"}', index: 0, type: "tool_call_chunk" }],
          }),
        }),
      });
      expect(input?.hasDeliveredOutput()).toBe(false);
      return { kind: "direct_fallback" };
    });
    createUniversalModelMock.mockImplementation(async (_model, options): Promise<AuraModel> => ({
      bindTools: (boundTools: StructuredTool[]) => ({
        invoke: async () => {
          expect(boundTools.map((tool: StructuredTool) => tool.name)).toEqual(["search"]);
          expect(options?.["personalCredential"]).toEqual({ apiKey: "caller-secret-anthropic" });
          return new AIMessage("direct research answer");
        },
      }),
    }) as unknown as AuraModel);
    const researchTool = { name: "search", description: "closed research search", schema: {} } as StructuredTool;
    const fundingSession: ForegroundChatFundingSession = { ...session(true), workload: "research" };

    const result = await invokeChatModelWithFallback(
      [new HumanMessage("research")], [researchTool], A,
      "payer", "agent-1", null, undefined,
      { fundingSession, modelFallbackMode: "none", sameModelRetryMode: "none" },
    );

    expect(result.response.content).toBe("direct research answer");
    expect(invokeSurplusChatAttemptMock).toHaveBeenCalledTimes(1);
    expect(modelIdsFromCalls()).toEqual([A]);
  });
  test("delivered uncertain marketplace output stays terminal and missing direct credentials stop exact fallback", async () => {
    cachedServerModelConfig = { preferSurplus: true };
    const turnId = "personal-marketplace-delivered";
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      const [manager] = await CallbackManager.configure(input?.config.callbacks)!.handleChatModelStart(
        { lc: 1, type: "not_implemented", id: ["synthetic-personal-surplus"] },
        [[new HumanMessage("text")]],
      );
      await manager!.handleLLMNewToken("visible personal answer", undefined, undefined, undefined, undefined, {
        chunk: new ChatGenerationChunk({ text: "visible personal answer", message: new AIMessageChunk("visible personal answer") }),
      });
      expect(input?.hasDeliveredOutput()).toBe(true);
      throw new SurplusOutcomeUnknownError();
    });
    const uncertain = await runWithTurn(turnId, async () => {
      return await invokeChatModelWithFallback([new HumanMessage("text")], [], A, "payer", "agent-1", null,
        undefined, { fundingSession: session(), modelFallbackMode: "none", sameModelRetryMode: "none" })
        .then(() => null, (error: unknown) => error);
    });
    expect(uncertain).toBeInstanceOf(SurplusOutcomeUnknownError);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
    invokeSurplusChatAttemptMock.mockImplementation(async () => ({ kind: "direct_fallback" }));
    const missingDirect = await invokeChatModelWithFallback([new HumanMessage("text")], [], A, "payer", "agent-1", null,
      undefined, { fundingSession: session(false), modelFallbackMode: "none", sameModelRetryMode: "none" })
      .then(() => null, (error: unknown) => error);
    expect(missingDirect).toBeInstanceOf(PersonalDirectFundingUnavailableError);
    expect((missingDirect as PersonalDirectFundingUnavailableError).code).toBe("personal_credential_missing");
    expect(createUniversalModelMock).not.toHaveBeenCalled(); expect(fundingAdmission).not.toHaveBeenCalled();
  });
  test("shared Memory maintenance converts uncertain marketplace outcomes to its replay-safe typed failure", async () => {
    cachedServerModelConfig = { preferSurplus: true };
    invokeSurplusChatAttemptMock.mockImplementation(async () => {
      throw new SurplusOutcomeUnknownError();
    });
    const failure = await runWithUsageContext({
      callType: "memory_review", userId: null, roomId: "room",
      metadata: { workId: "work", attemptId: "attempt" },
    }, () => invokeChatModelWithFallback(
      [new HumanMessage("review")], [], A, "service-owner", "agent-1", "room:room",
      undefined, { serverFundedService: "shared_memory_maintenance", modelFallbackMode: "none", sameModelRetryMode: "none" },
    )).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(MemoryProviderOutcomeUnknownError);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });
  test("advances a foreground personal chain when safe Surplus fallback has no direct credential", async () => {
    cachedServerModelConfig = { preferSurplus: true };
    policyState = { enabled: true, chain: [B] };
    const attemptedRoutes: string[] = [];
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      attemptedRoutes.push(input!.route.catalogModelId);
      return input!.route.catalogModelId === A
        ? { kind: "direct_fallback" }
        : { kind: "served", response: new AIMessage("personal chain answer") };
    });

    const result = await invokeChatModelWithFallback(
      [new HumanMessage("text")], [], A, "payer", "agent-1", null,
      undefined, { fundingSession: session(false), sameModelRetryMode: "none" },
    );

    expect(result.modelUsed).toBe(B);
    expect(result.response.content).toBe("personal chain answer");
    expect(attemptedRoutes).toEqual([A, B]);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
    expect(fundingAdmission).not.toHaveBeenCalled();
  });
  test("advances the personal chain when the request is not qualified and only the next model has a direct credential", async () => {
    cachedServerModelConfig = { preferSurplus: true };
    surplusQualificationOverride = false;
    policyState = { enabled: true, chain: [B] };
    createUniversalModelMock.mockImplementation(async (modelId) => ({
      bindTools: () => ({ invoke: async () => new AIMessage(`direct answer from ${modelId}`) }),
    }) as unknown as AuraModel);

    const result = await invokeChatModelWithFallback(
      [new HumanMessage("text")], [], A, "payer", "agent-1", null,
      undefined, {
        fundingSession: session((modelId) => modelId === B),
        sameModelRetryMode: "none",
      },
    );

    expect(result.modelUsed).toBe(B);
    expect(result.response.content).toBe(`direct answer from ${B}`);
    expect(invokeSurplusChatAttemptMock).not.toHaveBeenCalled();
    expect(modelIdsFromCalls()).toEqual([B]);
  });
  test("skips an unfunded personal candidate between a safe refusal and a runnable chain model", async () => {
    cachedServerModelConfig = { preferSurplus: true };
    policyState = { enabled: true, chain: [B, C] };
    const attemptedRoutes: string[] = [];
    invokeSurplusChatAttemptMock.mockImplementation(async (input) => {
      attemptedRoutes.push(input!.route.catalogModelId);
      return input!.route.catalogModelId === A
        ? { kind: "direct_fallback" }
        : { kind: "served", response: new AIMessage("third model answer") };
    });
    const base = session(false);
    const fundingSession: ForegroundChatFundingSession = {
      ...base,
      async recheckAttempt(modelId, transport) {
        if (modelId === B) throw new PersonalModelFundingUnavailableError();
        return base.recheckAttempt(modelId, transport);
      },
    };

    const result = await invokeChatModelWithFallback(
      [new HumanMessage("text")], [], A, "payer", "agent-1", null,
      undefined, { fundingSession, sameModelRetryMode: "none" },
    );

    expect(result.modelUsed).toBe(C);
    expect(result.response.content).toBe("third model answer");
    expect(attemptedRoutes).toEqual([A, C]);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });
});


describe("exact-model marketplace funding sequence", () => {
  const modelId = T1;
  const messages = [new HumanMessage("synthetic routing test")];
  beforeEach(() => {
    Object.assign(process.env, TEST_PROVIDER_KEYS);
    policyState = { enabled: false, chain: [] };
    cachedServerModelConfig = { preferSurplus: true };
    createUniversalModelMock.mockReset();
    invokeSurplusChatAttemptMock.mockReset();
    _resetAgentTurnContextsForTests();
  });
  function harness(options: { personalFirst?: boolean; allowAny?: boolean; missingServerDirect?: boolean } = {}) {
    const order: string[] = [];
    let recovered = 0;
    const source = (kind: "server" | "personal"): ForegroundChatFundingSession => ({
      kind,
      ...(options.allowAny === false ? {} : { allowUnpinnedSurplusRetry: true as const }),
      async recheckAttempt() {},
      async runAttempt(candidate, run, transport) {
        expect(candidate).toBe(modelId);
        if (kind === "server" && transport === "direct" && options.missingServerDirect) {
          throw Object.assign(new Error("missing"), { code: "provider_credentials_missing" });
        }
        const providerRoute = transport === "direct" ? "openrouter" : "surplus";
        return run({ usageFunding: kind === "server"
          ? { kind, humanUserId: "human", providerRoute }
          : { kind, humanUserId: "human", payerHumanId: "human", providerRoute,
            credentialId: providerRoute, credentialRevision: 1 },
          ...(kind === "personal" ? { personalCredential: { apiKey: `personal-${providerRoute}` } } : {}),
        });
      },
    });
    const personal = source("personal");
    const server = source("server");
    server.openPersonalRecovery = async candidate => {
      expect(candidate).toBe(modelId); recovered++;
      return personal;
    };
    invokeSurplusChatAttemptMock.mockImplementation(async input => {
      order.push(`${input!.funding.kind}:${input!.providerMode ?? "pinned"}`);
      return { kind: "direct_fallback", ...(input!.providerMode ? {} : { retryUnpinned: true as const }) };
    });
    createUniversalModelMock.mockImplementation(async (_id, options): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => {
        const personalKey = options?.["personalCredential"] !== undefined;
        order.push(`${personalKey ? "personal" : "server"}:direct`);
        if (!personalKey) throw Object.assign(new Error("unauthorized"), { status: 401 });
        return new AIMessage("personal answer");
      } }),
    }) as unknown as AuraModel);
    return { order, server, personal, recovered: () => recovered,
      invoke: () => invokeChatModelWithFallback(messages, [], modelId, "human", "agent", null, undefined, {
        fundingSession: options.personalFirst ? personal : server, sameModelRetryMode: "none", modelFallbackMode: "none",
      }) };
  }
  test("server first exhausts server rails before the personal sequence", async () => {
    const h = harness();
    expect((await h.invoke()).response.content).toBe("personal answer");
    expect(h.order).toEqual(["server:pinned", "server:any", "server:direct", "personal:pinned", "personal:any", "personal:direct"]);
    expect(h.recovered()).toBe(1);
    expect(h.server.kind).toBe("server");
  });
  test("missing server direct still begins at personal Surplus", async () => {
    const h = harness({ missingServerDirect: true });
    expect((await h.invoke()).response.content).toBe("personal answer");
    expect(h.order).toEqual(["server:pinned", "server:any", "personal:pinned", "personal:any", "personal:direct"]);
  });
  test("personal-first has no server hop", async () => {
    const h = harness({ personalFirst: true });
    await h.invoke();
    expect(h.order).toEqual(["personal:pinned", "personal:any", "personal:direct"]);
    expect(h.recovered()).toBe(0);
  });
  test("operations without seller-broadening authority retain provider pins", async () => {
    const h = harness({ allowAny: false });
    await h.invoke();
    expect(h.order).toEqual(["server:pinned", "server:direct", "personal:pinned", "personal:direct"]);
  });
  test("a successful model-only response ends the sequence", async () => {
    const h = harness();
    invokeSurplusChatAttemptMock.mockImplementation(async input => {
      h.order.push(input!.providerMode ?? "pinned");
      return input!.providerMode === "any" ? { kind: "served", response: new AIMessage("marketplace answer") }
        : { kind: "direct_fallback", retryUnpinned: true };
    });
    expect((await h.invoke()).response.content).toBe("marketplace answer");
    expect(h.order).toEqual(["pinned", "any"]);
    expect(createUniversalModelMock).not.toHaveBeenCalled();
  });
  test("a policy or revision failure between marketplace attempts is terminal", async () => {
    const h = harness();
    const stale = new Error("revision changed");
    h.server.recheckAttempt = async () => { throw stale; };
    expect(h.invoke()).rejects.toBe(stale);
    expect(h.order).toEqual(["server:pinned"]);
    expect(h.recovered()).toBe(0);
  });
  test("research shrinks rejected server context before considering personal funding", async () => {
    const h = harness();
    let attempts = 0;
    let recoveries = 0;
    createUniversalModelMock.mockImplementation(async (): Promise<AuraModel> => ({
      bindTools: () => ({ invoke: async () => {
        if (++attempts === 1) throw TOKEN_LIMIT_ERR;
        return new AIMessage("server after context repair");
      } }),
    }) as unknown as AuraModel);
    const result = await invokeChatModelWithFallback([new HumanMessage("long context ".repeat(50))], [], modelId,
      "human", "agent", null, undefined, {
        fundingSession: h.server, sameModelRetryMode: "none", modelFallbackMode: "none",
        recoverContext: async () => { recoveries++; return [new HumanMessage("short")]; },
      });
    expect(result.response.content).toBe("server after context repair");
    expect(recoveries).toBe(1);
    expect(h.recovered()).toBe(0);
  });

});
