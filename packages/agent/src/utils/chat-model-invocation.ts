import { runAdmittedDirectModelRecovery } from "../runtime/direct-model-recovery";
import { setTimeout as delay } from "node:timers/promises";
import { findChatGPTSubscriptionError } from "../providers/chatgpt-plan-errors";
import type { AIMessage, BaseMessage } from "@langchain/core/messages";
import type { RunnableConfig } from "@langchain/core/runnables";
import type { StructuredTool } from "@langchain/core/tools";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { CallbackManager } from "@langchain/core/callbacks/manager";
import { isInteropZodSchema } from "@langchain/core/utils/types";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { debug, log, getCurrentTurnId } from "@nautilo/logger";
import { ServerProviderCredentialsDeniedError, assertCanUseServerProviderCredentials } from "@nautilo/trust";
import { getCachedServerModelConfigRow, kickServerModelConfigRefresh } from "@nautilo/db";
import { causalHumanForExecution } from "../runtime/causal-human-context";
import {
  bindModelAttemptProgressSinkByKey,
  clearModelAttemptProgressSinkByKey,
  getAgentTurnContextByKey,
  turnContextKey,
} from "../runtime/turn-context";
import { ProviderTimeoutError, formatProviderError, isProviderTimeoutError, isSafelyRetryableProviderTimeout } from "../providers/errors";
import { getModelById } from "../config/assistant-models";
import { getActiveModelCatalogSync } from "../config/model-catalog/runtime-catalog";
import { ModelUnavailableError, resolveRetainedModels } from "../config/eligible-models";
import { modelHasRunnableCredentials } from "../chat/model-runtime-credentials";
import { createUniversalModel } from "../providers/universal";
import { resolveProviderKey } from "../resolve-provider-key";
import {
  hydrateSurplusChatCatalog,
  resolveSurplusChatServingAvailability,
  canBroadenSurplusModelRoute,
  SurplusDirectFallbackUnavailableError,
  type QualifiedSurplusChatRoute,
} from "../providers/surplus-route";
import { canUseQualifiedSurplusChatRoute, invokeSurplusChatAttempt } from "../providers/surplus-attempt";
import { SurplusOutcomeUnknownError } from "../providers/surplus-transport";
import { DEFAULT_REASONING_EFFORT, shouldUseOpenAIResponsesApi } from "../providers/factory";
import { isDirectGpt6Model } from "../providers/openai-compat";
import { modelRouteProvider } from "../providers/model-route";
import { resolveOpenRouterTransport } from "../providers/openrouter-transport";
import { OpenRouterCreditError } from "../providers/openrouter-credit-error";
import { hasStubModelForTests } from "../providers/stub-model-state";
import type { ReasoningEffort } from "../providers/types";
import { resolveFireworksKimiK3ServingProfile, type ResolvedFireworksKimiK3ServingProfile } from "../providers/serving-profile";
import { modelSupportsInput, resolveModelExecutionLimits, type ResolvedModelExecutionLimits } from "../providers/models";
import { isMindSwapperModelId, withMindSwapperModels } from "../config/mindswapper-models";
import { MindSwapperRequestError } from "../providers/mindswapper-completions";
import { estimateTokenCount } from "./history-manager";
import { classifyError, getRetryStrategy, messageImpliesCapabilityMismatch, waitForRetryDelay, type ClassifiedError } from "./errors";
import { isModelHealthy, markModelInvokeFailure } from "./model-health";
import { messagesContainImageInputs } from "./message-modalities";
import { resolveFallbackPolicy, type ResolvedFallbackPolicy } from "./resolve-fallback-policy";
import { mapCategory, type FriendlyErrorCategory } from "./friendly-errors";
import { emitAgentEvent } from "../runtime-hooks";
import {
  getUsageContext,
  runWithUsageContext,
  type UsageFundingProvenance,
} from "../usage/usage-context";
import {
  hasProjectableStableSystemPrefix,
  modelUsesOpenAIExplicitPromptCache,
  projectPreparedMessagesForModelCache,
} from "./model-context-cache";
import { projectSystemMessagesForProvider } from "./provider-system-messages";
import {
  ModelAttemptSupervisor,
  directGatewayMemoryFirstProgressMs,
  resolveModelAttemptPolicy,
  classifyModelStreamProgress,
  type ResolvedModelAttemptPolicy,
} from "./model-attempt-policy";
import {
  PersonalDirectFundingUnavailableError,
  PersonalModelFundingUnavailableError,
  hasContentPrivateModelDiagnostics,
  type ForegroundChatFundingAttempt,
  type ForegroundChatFundingSession,
} from "../runtime/foreground-chat-funding";
import {
  runPersonalLlmAttempt,
  PersonalAttemptInvocationError,
  PersonalAttemptLedgerUnavailableError,
} from "../usage/personal-llm-attempt";
import { filterPersonalTaskControlTools } from "../runtime/personal-task-controls";

/**
 * explicit fallback-mode representation threaded from Task
 * dispatch through the subagent graph into chat-model invocation.
 *
 * - `"agent_chain"` (default): the existing per-user/per-agent fallback
 * chain walks normally. Foreground chat and non-exact Task callers stay
 * here, preserving backwards-compatible behavior.
 * - `"none"`: strict / no-chain mode. An exact Task `model_id` pin MUST NOT
 * silently execute another model. Every cross-model hop is suppressed
 * (provider error, context preflight, vision incompatibility, capability
 * error). Bounded same-model short retries are preserved (they live in
 * `invokeOnceWithShortRetries`, below the chain-walk seam).
 *
 * No `agent_chain` opt-in escape hatch ships in v1: a strict run cannot widen
 * back into chain behavior, including across checkpoint resume (the field is
 * persisted in cold-start graph state, so a resume reads it from the
 * checkpoint rather than re-deriving it).
 */
export type ModelFallbackMode = "agent_chain" | "none";

/** Content-free terminal result used by durable Memory workers to quarantine replay. */
export class MemoryProviderOutcomeUnknownError extends Error {
  constructor() {
    super("Memory provider outcome is unknown.");
    this.name = "MemoryProviderOutcomeUnknownError";
  }
}

/** One already-resolved foreground tuple, re-created for every fallback candidate. */
export interface ResolvedForegroundModelControls {
  readonly canonicalModelId: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly servingProfileId?: string;
}
export type ResolveForegroundModelControls = (canonicalModelId: string) => ResolvedForegroundModelControls | undefined;

/** Convert the `exactModelSelection` job flag into the explicit fallback mode. */
export function modelFallbackModeFromExactSelection(exactModelSelection: boolean): ModelFallbackMode {
  return exactModelSelection ? "none" : "agent_chain";
}

/** true when the resolved mode suppresses every cross-model hop. */
export function isStrictNoChain(mode: ModelFallbackMode | undefined): boolean {
  return mode === "none";
}

const COMPLETION_SAFETY_MARGIN_TOKENS = 4_096;
const SAME_MODEL_RETRYABLE_ATTEMPTS = 2;
type ModelFundingService = "shared_memory_maintenance";

class ForegroundFundingRecheckError extends Error {
  constructor(override readonly cause: unknown) {
    super("Foreground funding recheck failed");
    this.name = "ForegroundFundingRecheckError";
  }
}

class ProviderAttemptError extends Error {
  constructor(override readonly cause: unknown) {
    super("Foreground provider attempt failed");
    this.name = "ProviderAttemptError";
  }
}

class SurplusRecoveryUnavailableError extends SurplusDirectFallbackUnavailableError {
  constructor(
    reason: "surplus-unavailable" | "request-not-qualified",
    readonly marketplaceFailure?: Error,
    readonly personalFundingError?: PersonalDirectFundingUnavailableError,
  ) {
    super(reason);
    this.name = "SurplusRecoveryUnavailableError";
  }
}

async function runAdmittedDirectFallback<T>(
  fundingSession: ForegroundChatFundingSession,
  modelId: string,
  run: (attempt: ForegroundChatFundingAttempt, session: ForegroundChatFundingSession) => Promise<T>,
  reason: "surplus-unavailable" | "request-not-qualified",
  marketplaceFailure?: Error,
): Promise<T> {
  try {
    return await runAdmittedDirectModelRecovery(fundingSession, modelId, run);
  } catch (error) {
    if (error instanceof PersonalDirectFundingUnavailableError) {
      throw new SurplusRecoveryUnavailableError(reason, marketplaceFailure, error);
    }
    if (error instanceof ProviderAttemptError || error instanceof PersonalAttemptLedgerUnavailableError) {
      throw error;
    }
    if (marketplaceFailure && typeof error === "object" && error !== null
      && "code" in error
      && (error.code === "provider_credentials_missing" || error.code === "personal_credential_missing")) {
      throw new SurplusRecoveryUnavailableError(reason, marketplaceFailure);
    }
    // Direct/recovery admission runs inside the marketplace callback, but
    // policy, permission and custody failures remain session failures.
    throw new ForegroundFundingRecheckError(error);
  }
}

class PersonalProviderInvocationError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(readonly category: ClassifiedError["category"]) {
    super(category === "TIMEOUT"
      ? "Personal provider request timed out."
      : `Personal provider request failed (${mapCategory(category)}).`);
    this.name = "PersonalProviderInvocationError";
    this.code = category === "AUTH_ERROR" ? "AUTHENTICATION_ERROR"
      : category === "RATE_LIMIT" ? "RATE_LIMIT_ERROR"
        : category === "TOKEN_LIMIT" ? "CONTEXT_LENGTH_EXCEEDED"
          : category === "NETWORK_ERROR" ? "ECONNRESET"
            : "NAUTILO_PERSONAL_PROVIDER_FAILURE";
    const status = category === "AUTH_ERROR" ? 401
      : category === "RATE_LIMIT" ? 429
        : category === "INVALID_REQUEST" ? 400
          : category === "SERVICE_ERROR" ? 503
            : undefined;
    if (status !== undefined) this.status = status;
  }
}

/** Safe typed classification after the personal transport exhausted its retries. */
export function personalProviderInvocationFailureCategory(error: unknown): ClassifiedError["category"] | null {
  return error instanceof PersonalProviderInvocationError ? error.category : null;
}

function signedCatalogEntrySupportsForegroundText(
  entry: ReturnType<typeof getActiveModelCatalogSync>["catalog"]["entries"][number],
): boolean {
  const workload = "workload" in entry ? entry.workload : "chat";
  return workload === "chat"
    && (!entry.modalities?.output || entry.modalities.output.includes("text"));
}

async function assertModelFunding(humanUserId: string | undefined, service?: ModelFundingService): Promise<void> {
  if (service === "shared_memory_maintenance") return;
  const causalHumanUserId = causalHumanForExecution(humanUserId);
  if (!causalHumanUserId) throw new ServerProviderCredentialsDeniedError("", "chat_model");
  await assertCanUseServerProviderCredentials(causalHumanUserId, "chat_model");
}

function usageProviderRoute(modelId: string): string {
  const provider = modelRouteProvider(modelId);
  if (provider !== "openrouter") return provider;
  const route = resolveOpenRouterTransport()?.kind;
  if (!route) throw new Error("OpenRouter transport is not configured.");
  return route;
}

function isMemoryMaintenanceCall(): boolean {
  return [
    "memory_review", "room_stenographer", "room_reflection", "room_event_compaction",
  ].includes(getUsageContext()?.callType ?? "");
}

function serverUsageFunding(
  modelId: string,
  humanUserId: string | undefined,
  service: ModelFundingService | undefined,
  allowSurplus: boolean,
): UsageFundingProvenance {
  const providerRoute = allowSurplus ? "surplus" : usageProviderRoute(modelId);
  if (service === "shared_memory_maintenance") {
    return { kind: "service", providerRoute };
  }
  const causalHumanUserId = causalHumanForExecution(humanUserId);
  if (!causalHumanUserId) {
    throw new ServerProviderCredentialsDeniedError("", "chat_model");
  }
  return {
    kind: "server",
    humanUserId: causalHumanUserId,
    providerRoute,
  };
}

/** @internal Tests may shorten the first-token budget without waiting 60s. */
let firstTokenTimeoutMsOverride: number | undefined;

export function _setFirstTokenTimeoutMsForTests(ms: number | undefined): void {
  firstTokenTimeoutMsOverride = ms;
}

function hasAssistantVisibleOutputForCurrentTurn(agentId: string | null): boolean {
  const turnId = getCurrentTurnId();
  if (!turnId?.trim()) return false;
  // resolve the per-agent slot so two bots sharing one
  // human `turnId` cannot read each other's `assistantVisibleOutput`.
  const key = agentId ? turnContextKey(turnId, agentId) : turnId;
  const ctx = getAgentTurnContextByKey(key);
  return ctx?.assistantVisibleOutput === true;
}

/** Provider-local observation also covers background streams without a Room visibility flag. */
function contextRecoveryVisibilityFence() {
  let visible = false;
  const hasText = (content: unknown): boolean => typeof content === "string" ? content.length > 0
    : Array.isArray(content) && content.some((block: unknown) => typeof block === "string" ? block.length > 0
      : block !== null && typeof block === "object" && "type" in block && block.type === "text"
        && "text" in block && typeof block.text === "string" && block.text.length > 0);
  const handler = BaseCallbackHandler.fromMethods({
    handleLLMNewToken: (token, _indices, _runId, _parentRunId, _tags, fields) => {
      // A structured chat chunk is authoritative: provider token strings can
      // contain reasoning or tool arguments even when visible content is empty.
      const chunk = fields?.chunk;
      if (chunk && "message" in chunk) visible ||= hasText(chunk.message.content);
      else visible ||= token.length > 0;
    },
    handleChatModelStreamEvent: (event) => {
      if (event.event === "content-block-delta" && event.delta.type === "text-delta") visible ||= event.delta.text.length > 0;
      if (event.event === "content-block-start" || event.event === "content-block-finish") visible ||= hasText([event.content]);
    },
  });
  // Set the flag before provider rejection can reach the recovery catch.
  handler.awaitHandlers = true;
  return { handler, hasVisibleOutput: () => visible };
}

/** Thrown when estimated input (+ margin) does not leave room for completion under a model's context window. */
export class PreparedContextExceededError extends Error {
  readonly code = "NAUTILO_PREPARED_CONTEXT_EXCEEDED" as const;

  constructor(
    public readonly modelId: string,
    public readonly estimatedInputTokens: number,
    public readonly contextWindowTokens: number,
  ) {
    super(
      `Prepared messages exceed ${modelId}'s usable context window ` +
        `(${estimatedInputTokens} estimated input tokens, ${contextWindowTokens} context tokens). ` +
        `Start a fresh thread or switch to a larger-context model.`,
    );
    this.name = "PreparedContextExceededError";
  }
}

export function isPreparedContextExceededError(error: unknown): error is PreparedContextExceededError {
  return error instanceof PreparedContextExceededError;
}

/** Provider rejected thinking/beta/temp/budget — retry once with reasoning off. */
export function messageImpliesThinkingConfigRejection(message: string): boolean {
  const lower = message.toLowerCase();
  const mentionsThinking =
    lower.includes("thinking") ||
    lower.includes("reasoning") ||
    lower.includes("reasoning_effort") ||
    lower.includes("budget_tokens") ||
    lower.includes("interleaved-thinking") ||
    lower.includes("anthropic-beta");
  if (!mentionsThinking) return false;
  return (
    lower.includes("invalid") ||
    lower.includes("unsupported") ||
    lower.includes("not supported") ||
    lower.includes("unexpected") ||
    lower.includes("unknown parameter") ||
    lower.includes("unrecognized") ||
    lower.includes("does not support")
  );
}

function shouldRetryWithoutReasoning(classified: ClassifiedError): boolean {
  return (
    classified.category === "INVALID_REQUEST" &&
    messageImpliesThinkingConfigRejection(classified.message)
  );
}

/** @internal Test seam for reasoning-config retry planning. */
export function planChatModelInvokeRetry(
  classified: ClassifiedError,
  disableReasoningOutput: boolean,
): "retry_same_model_no_reasoning" | "fallback_or_throw" {
  if (!disableReasoningOutput && shouldRetryWithoutReasoning(classified)) {
    return "retry_same_model_no_reasoning";
  }
  return "fallback_or_throw";
}

/** Whether we should try the next catalog fallback model after this failure. */
export function shouldFallbackToNextModel(classified: ClassifiedError): boolean {
  if (classified.category === "AUTH_ERROR") return false;
  if (classified.retryable) return true;
  if (classified.category === "TOKEN_LIMIT") return true;
  if (classified.category === "INVALID_REQUEST" && messageImpliesCapabilityMismatch(classified.message)) return true;
  return false;
}

function shouldCooldownAfterFailure(classified: ClassifiedError): boolean {
  return (
    classified.category === "RATE_LIMIT" ||
    classified.category === "TIMEOUT" ||
    classified.category === "NETWORK_ERROR" ||
    classified.category === "SERVICE_ERROR"
  );
}

/** Same chars/token estimator as message history, applied to complete bound definitions. */
export function estimateBoundToolTokens(tools: readonly StructuredTool[]): number {
  if (tools.length === 0) return 0;
  const definitions = tools.map((tool) => ({ type: "function", function: {
    name: tool.name, description: tool.description,
    parameters: isInteropZodSchema(tool.schema) ? toJsonSchema(tool.schema) : tool.schema,
  } }));
  return Math.ceil(JSON.stringify(definitions).length / 4);
}

export interface PreparedContextRecoveryInput {
  messages: BaseMessage[];
  modelId: string;
  contextWindowTokens: number;
  estimatedMessageTokens: number;
  /** Model allowance after the bound tool definitions and completion margin. */
  maxMessageTokens: number;
  source: "preflight" | "provider";
  signal?: AbortSignal;
}

/** Caller-owned recovery uses the ordinary selected model, never a hidden summarizer. */
export type RecoverPreparedContext = (input: PreparedContextRecoveryInput) =>
  BaseMessage[] | null | Promise<BaseMessage[] | null>;

function preparedMessageBudget(contextTokens: number, tools: readonly StructuredTool[]): number {
  return contextTokens - estimateBoundToolTokens(tools) - COMPLETION_SAFETY_MARGIN_TOKENS;
}

function preparedModelMessageBudget(limits: ResolvedModelExecutionLimits, tools: readonly StructuredTool[]): number {
  if (limits.maxInputTokens === undefined) return preparedMessageBudget(limits.contextTokens, tools);
  // This route publishes independent input/output budgets. Preserve room for
  // one completion token when an operator lowers the combined context limit.
  return Math.min(limits.maxInputTokens, limits.contextTokens - 1) - estimateBoundToolTokens(tools);
}

/** Shared preparation/invocation workspace, including bound tool schemas. Output uses its remainder. */
export async function resolvePreparedMessageBudget(modelId: string, tools: readonly StructuredTool[] = []): Promise<number> {
  const limits = await resolveModelExecutionLimits(modelId);
  return preparedModelMessageBudget(limits, tools);
}

export async function resolveCompletionBudget(modelId: string, messages: BaseMessage[], tools: readonly StructuredTool[] = []): Promise<number> {
  const limits = await resolveModelExecutionLimits(modelId);
  const contextWindow = limits.contextTokens;
  const maxOutputTokens = limits.maxOutputTokens;
  const estimatedInput = estimateTokenCount(messages) + estimateBoundToolTokens(tools);
  const inputLimit = limits.maxInputTokens;
  const available = inputLimit === undefined
    ? preparedMessageBudget(contextWindow, tools) - estimateTokenCount(messages)
    : contextWindow - estimatedInput;
  if (available < 1 || (inputLimit !== undefined && estimatedInput > inputLimit)) {
    throw new PreparedContextExceededError(modelId, estimatedInput, inputLimit ?? contextWindow);
  }

  // The per-model catalog/provider limit is authoritative. Only remaining
  // context may reduce it; a global ceiling silently defeats curated model
  // capabilities and can exhaust reasoning before any visible response.
  const resolved = Math.max(1, Math.min(maxOutputTokens, available));
  if (resolved < maxOutputTokens) {
    log(
      `[nautilo/agent] Clamped maxTokens for ${modelId}: input=${estimatedInput} context=${contextWindow} maximum=${maxOutputTokens} resolved=${resolved}`,
    );
  }
  return resolved;
}

/** The same marketplace context/output intersection serves chat and Soul. */
export function resolveSurplusCompletionBudget(
  route: QualifiedSurplusChatRoute,
  maxOutputTokens: number,
  messages: BaseMessage[],
  tools: readonly StructuredTool[] = [],
): number {
  return Math.min(maxOutputTokens, route.maxOutputTokens,
    preparedMessageBudget(route.maxContextTokens, tools) - estimateTokenCount(messages));
}

/** One Agent-owned supervisor guards this actual provider invocation. */
async function invokeModelWithAttemptSupervisor(
  model: { invoke(messages: BaseMessage[], options?: RunnableConfig): Promise<unknown> },
  messages: BaseMessage[],
  llmCallConfig: RunnableConfig,
  agentId: string | null,
  attemptPolicy: ResolvedModelAttemptPolicy,
  isolatedProgress = false,
): Promise<AIMessage> {
  const turnId = getCurrentTurnId();
  const key = !isolatedProgress && turnId?.trim() ? (agentId ? turnContextKey(turnId, agentId) : turnId) : undefined;
  let invokedAt: number | undefined;
  const supervisor = new ModelAttemptSupervisor(attemptPolicy, {
    onFirstProgress: () => {
      if (invokedAt !== undefined) debug(`[foreground-model] phase=first_progress duration_ms=${performance.now() - invokedAt}`);
    },
    ...(llmCallConfig?.signal ? { parentSignal: llmCallConfig.signal } : {}),
    isVisibleOutput: () => !isolatedProgress && hasAssistantVisibleOutputForCurrentTurn(agentId),
    onTimeout: (outcome) => {
      const timeoutMs = outcome.timeoutKind === "first_progress_timeout"
        ? attemptPolicy.firstProgressMs
        : outcome.timeoutKind === "progress_idle_timeout"
          ? attemptPolicy.progressIdleMs
          : attemptPolicy.absoluteMs ?? 0;
      return new ProviderTimeoutError(attemptPolicy.modelId, timeoutMs, {
        kind: outcome.timeoutKind,
        attemptId: attemptPolicy.attemptId,
        policyProvenance: attemptPolicy.provenance,
        elapsedMs: outcome.elapsedMs,
        visibleOutput: outcome.visibleOutput,
        partialState: outcome.partialState,
        abortRequested: outcome.abortRequested,
        safeToFallback: outcome.safeToFallback,
      });
    },
  });
  if (key) bindModelAttemptProgressSinkByKey(key, supervisor);
  // Start before `model.invoke`: some LangChain implementations synchronously
  // emit their first stream delta before their returned promise yields.
  supervisor.start();

  let outputTokens = 0;
  let generationInfo: Record<string, unknown> | undefined;
  const localProgress = isolatedProgress ? BaseCallbackHandler.fromMethods({
    handleLLMNewToken: (token, _indices, _runId, _parentRunId, _tags, fields) => {
      const chunk = fields?.chunk;
      const progress = classifyModelStreamProgress({ data: { chunk: chunk && "message" in chunk ? chunk.message : token } }, outputTokens);
      outputTokens = Math.max(outputTokens, progress.outputTokens ?? 0);
      if (progress.meaningful) supervisor.reportMeaningfulProgress(attemptPolicy.attemptId);
    },
    handleLLMEnd: (result) => {
      generationInfo = result.generations[0]?.[0]?.generationInfo;
    },
  }) : undefined;
  if (localProgress) {
    localProgress.awaitHandlers = true;
    // LangChain otherwise buffers invoke() without token callbacks. Opt this
    // private observer into streaming so ongoing reasoning counts as progress
    // while invoke() still returns the complete, aggregated response.
    Object.assign(localProgress, { lc_prefer_streaming: true });
  }

  try {
    const metadata = (llmCallConfig as Record<string, unknown> | undefined)?.["metadata"] as Record<string, unknown> | undefined;
    invokedAt = performance.now();
    debug("[foreground-model] phase=invoke");
    const invokePromise = model.invoke(messages, {
      ...llmCallConfig,
      ...(localProgress ? { callbacks: CallbackManager.configure(llmCallConfig.callbacks, [localProgress])! } : {}),
      metadata: {
        ...metadata,
        model_id: attemptPolicy.modelId,
        model_attempt_id: attemptPolicy.attemptId,
      },
      signal: supervisor.signal,
    }) as Promise<AIMessage>;
    const response = await supervisor.race(invokePromise);
    // Callback-preferred streaming aggregates generation metadata separately
    // from the message. Preserve terminal reasons for output-limit validation
    // without copying the separate usage receipt or charging it twice.
    if (generationInfo) {
      response.response_metadata = { ...generationInfo, ...response.response_metadata };
    }
    return response;
  } finally {
    if (invokedAt !== undefined) debug(`[foreground-model] phase=end duration_ms=${performance.now() - invokedAt}`);
    if (key) clearModelAttemptProgressSinkByKey(key, attemptPolicy.attemptId);
    supervisor.dispose();
  }
}

async function invokeOnceWithShortRetries(
  modelWithTools: { invoke(messages: BaseMessage[], options?: RunnableConfig): Promise<unknown> },
  messages: BaseMessage[],
  llmCallConfig: RunnableConfig,
  modelId: string,
  fundingHumanUserId: string,
  fundingService: ModelFundingService | undefined,
  fundingSession: ForegroundChatFundingSession | undefined,
  agentId: string | null,
  attemptPolicyOptions: { readonly providerTimeoutMs?: number; readonly callerSuppliedProviderTimeout: boolean; readonly firstProgressTimeoutMs?: number; readonly isolatedProgress?: boolean; readonly validateResponse?: (response: AIMessage) => void; readonly onOpenRouterCreditHoldSettled?: () => void; readonly hasAttemptOutput?: () => boolean; readonly assertStillAuthorized?: () => Promise<void>; readonly beforeProviderDispatch?: () => Promise<void> },
  endpoint: string,
  maximumAttempts = SAME_MODEL_RETRYABLE_ATTEMPTS,
): Promise<AIMessage> {
  for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
    if (llmCallConfig.signal?.aborted) {
      throw llmCallConfig.signal.reason instanceof Error
        ? llmCallConfig.signal.reason
        : new Error("Model invocation cancelled by caller");
    }
    if (attempt > 1) {
      if (fundingSession) {
        try {
          await fundingSession.recheckAttempt(modelId,
            getUsageContext()?.funding?.providerRoute === "surplus" ? "surplus" : "direct");
        } catch (error) {
          throw new ForegroundFundingRecheckError(error);
        }
      } else {
        try {
          await assertModelFunding(fundingHumanUserId, fundingService);
        } catch (error) {
          throw new ForegroundFundingRecheckError(error);
        }
      }
    }
    try {
      const attemptPolicy = resolveModelAttemptPolicy(modelId, {
        ...attemptPolicyOptions,
        ...(firstTokenTimeoutMsOverride === undefined ? {} : { firstProgressMsOverride: firstTokenTimeoutMsOverride }),
      });
      return await runPersonalLlmAttempt({ modelId,
        endpoint,
        signal: llmCallConfig.signal,
        hasObservedProviderWork: () => hasAssistantVisibleOutputForCurrentTurn(agentId),
        ...(attemptPolicyOptions.assertStillAuthorized === undefined ? {} : {
          assertStillAuthorized: attemptPolicyOptions.assertStillAuthorized,
        }),
        ...(attemptPolicyOptions.beforeProviderDispatch === undefined ? {} : {
          beforeProviderDispatch: attemptPolicyOptions.beforeProviderDispatch,
        }),
        invoke: async () => {
          const response = await invokeModelWithAttemptSupervisor(modelWithTools, messages, llmCallConfig, agentId, attemptPolicy, attemptPolicyOptions.isolatedProgress);
          attemptPolicyOptions.validateResponse?.(response);
          return response;
        },
      });
    } catch (error) {
      if (error instanceof ForegroundFundingRecheckError) throw error;
      const personalAttemptError = error instanceof PersonalAttemptInvocationError ? error : undefined;
      const providerError = personalAttemptError?.cause ?? error;
      // Caller cancellation is a terminal control-flow outcome, not a model
      // failure. Never turn it into a same-model retry because a provider's
      // cooperative AbortError happens to resemble a timeout.
      if (llmCallConfig.signal?.aborted) throw error;
      if (providerError instanceof MindSwapperRequestError && providerError.outcomeUnknown) throw error;
      const subscriptionError = findChatGPTSubscriptionError(providerError);
      if (subscriptionError) throw subscriptionError;
      // Unknown/visible timeout outcomes cannot be replayed. Safe supervised timeouts
      // use the existing bounded same-model retry policy, including strict model mode.
      if (isProviderTimeoutError(providerError) && (!isSafelyRetryableProviderTimeout(providerError)
        || hasAssistantVisibleOutputForCurrentTurn(agentId))) throw error;
      if (personalAttemptError && hasAssistantVisibleOutputForCurrentTurn(agentId)) throw error;
      // Personal unknown/cancelled attempts are terminal even when the raw
      // transport shape (503, 408, ECONNRESET) would normally be retryable.
      if (personalAttemptError?.disposition !== undefined
        && personalAttemptError.disposition !== "safe_refusal") throw error;
      if (providerError instanceof OpenRouterCreditError && providerError.inFlightBudget) {
        const retryAfterMs = providerError.inFlightBudget.retryAfterMs;
        if (attempt >= maximumAttempts || retryAfterMs === undefined
          || attemptPolicyOptions.hasAttemptOutput?.() || hasAssistantVisibleOutputForCurrentTurn(agentId)) throw error;
        log(`[nautilo/agent] OpenRouter temporarily reserved the available credit; waiting ${retryAfterMs}ms before retrying ${modelId}`);
        // OpenRouter confirms this request never reached a provider. Keep the
        // same model, request and payer, honor its minimum wait without jitter,
        // and use the existing bounded retry and live funding recheck above.
        await delay(retryAfterMs, undefined, { signal: llmCallConfig.signal });
        attemptPolicyOptions.onOpenRouterCreditHoldSettled?.();
        continue;
      }
      const classified = classifyError(providerError);
      if (attempt >= maximumAttempts || !classified.retryable) throw error;
      const strategy = getRetryStrategy(classified);
      if (!strategy.shouldRetry) throw error;
      log(`[nautilo/agent] Retryable error on ${modelId} (attempt ${attempt}/${maximumAttempts}), backing off`);
      await waitForRetryDelay(attempt, strategy);
    }
  }
  throw new Error("invokeOnceWithShortRetries: exhausted attempts");
}

function servingSelectorForUsage(serving: ResolvedFireworksKimiK3ServingProfile): string {
  if (serving.requestModelKwargs) return "request-parameter:service_tier=priority";
  return serving.effectiveModelId === serving.canonicalModelId ? "default" : `model-override:${serving.effectiveModelId}`;
}

async function invokeForegroundAttemptWithUsageContext(
  modelWithTools: { invoke(messages: BaseMessage[], options?: RunnableConfig): Promise<unknown> },
  messages: BaseMessage[],
  llmCallConfig: RunnableConfig,
  modelId: string,
  fundingHumanUserId: string,
  fundingService: ModelFundingService | undefined,
  fundingSession: ForegroundChatFundingSession | undefined,
  agentId: string | null,
  controls: ResolvedForegroundModelControls | undefined,
  serving: ResolvedFireworksKimiK3ServingProfile | undefined,
  funding: UsageFundingProvenance,
  useOpenAIResponsesApi: boolean,
  sameModelRetryMode: "none" | "short",
  attemptPolicyOptions: { readonly providerTimeoutMs?: number; readonly callerSuppliedProviderTimeout: boolean; readonly firstProgressTimeoutMs?: number; readonly isolatedProgress?: boolean; readonly validateResponse?: (response: AIMessage) => void; readonly onOpenRouterCreditHoldSettled?: () => void; readonly hasAttemptOutput?: () => boolean; readonly assertStillAuthorized?: () => Promise<void>; readonly beforeProviderDispatch?: () => Promise<void> },
  endpoint: string,
): Promise<AIMessage> {
  const invoke = () => invokeOnceWithShortRetries(
    modelWithTools,
    messages,
    llmCallConfig,
    modelId,
    fundingHumanUserId,
    fundingService,
    fundingSession,
    agentId,
    attemptPolicyOptions,
    endpoint,
    sameModelRetryMode === "none" ? 1 : SAME_MODEL_RETRYABLE_ATTEMPTS,
  );
  const directGpt6Responses = useOpenAIResponsesApi && isDirectGpt6Model(modelId);
  const effectiveReasoningEffort = directGpt6Responses
    ? controls?.reasoningEffort ?? DEFAULT_REASONING_EFFORT
    : controls?.reasoningEffort;
  const parent = getUsageContext();
  return runWithUsageContext({
    callType: parent?.callType ?? "chat",
    userId: parent?.userId ?? null,
    roomId: parent?.roomId ?? null,
    ...(parent?.metadata ? { metadata: parent.metadata } : {}),
    funding,
    ...(!controls && !directGpt6Responses ? {} : {
      modelControl: {
        canonicalModelId: controls?.canonicalModelId ?? modelId,
        effectiveModelId: serving?.effectiveModelId ?? modelId,
        ...(controls?.reasoningEffort === undefined ? {} : { requestedReasoningEffort: controls.reasoningEffort }),
        ...(effectiveReasoningEffort === undefined ? {} : { effectiveReasoningEffort }),
        ...(serving === undefined ? {} : { servingProfileId: serving.profileId }),
        ...(serving === undefined ? {} : { servingSelector: servingSelectorForUsage(serving) }),
      },
    }),
  }, invoke);
}

/**
 * emit a `model.fallback` WS event for every hop, regardless
 * of which of the three hop sites fires it (vision-skip, context-
 * exceeded pre-flight, classified-error post-attempt). Privacy posture
 * echoes no content; it includes only catalog IDs and the category enum.
 *
 * No-op when `laneKey` is null (system tasks / tests with no room
 * context). The fallback walk itself is unaffected — just no WS
 * announcement to anyone.
 */
function emitFallbackHop(
  from: string,
  to: string,
  reason: FriendlyErrorCategory,
  laneKey: string | null,
): void {
  if (!laneKey) return;
  emitAgentEvent({
    type: "model.fallback",
    laneKey,
    turnId: getCurrentTurnId() ?? "",
    from,
    to,
    reason,
  });
}

/**
 * Walk the user's policy-defined fallback chain.
 *
 * Replaces the earlier `nextFallbackCandidate` which traversed the
 * global catalog priority order. The chain is what the user (or
 * per-agent override) authored. If the current model IS in the chain,
 * we walk forward to the next entry. If it ISN'T, we still walk —
 * starting from the head (index 0) — so a recoverable failure on an
 * out-of-chain selected model still falls back to the user's chain.
 *
 * implicit-head: the selected model is always attempt #1. On a
 * recoverable failure, walk the FULL user chain from the top even
 * when the selected model isn't a member of the chain. Dedupe guards
 * against re-attempting the originally-selected model during the walk
 * (relevant when an out-of-chain selected model also appears in the
 * chain, or when the walk restarts from the head on a later hop).
 *
 * `initialModelId` is the originally-selected model for THIS invoke
 * call. It is threaded through (rather than derived from `currentId`,
 * which mutates as the walk advances) so the dedupe is stable across
 * all three call sites: vision-skip preflight, context-exceeded
 * pre-flight, and the post-error catch.
 *
 * Returns `undefined` when:
 * - The user has fallback disabled OR an empty chain
 * - We've walked off the end of the chain
 * - All remaining chain entries are unhealthy or vision-incompatible
 */
function resolveServerForegroundAvailability(
  modelId: string,
  needsVision: boolean,
  requiresTools: boolean,
) {
  const direct = resolveRetainedModels([modelId], {
    purpose: needsVision
      ? requiresTools ? "vision-tools" : "vision"
      : requiresTools ? "chat-tools" : "chat",
  })[0]!;
  if (direct.availability !== "missing-key") return direct;
  kickServerModelConfigRefresh();
  const surplus = resolveSurplusChatServingAvailability({
    catalogModelId: modelId,
    policyEnabled: getCachedServerModelConfigRow()?.preferSurplus === true,
    keyConfigured: resolveProviderKey("surplus") !== null,
  });
  if (surplus.status !== "available"
    || (needsVision && !surplus.route.supportsVision)
    || (requiresTools && !surplus.route.supportsTools)) return direct;
  return { ...direct, enabled: true, availability: "selectable" as const, unavailableReason: undefined };
}

function nextInUserChain(
  currentId: string,
  policy: ResolvedFallbackPolicy,
  needsVision: boolean,
  requiresTools: boolean,
  initialModelId: string,
  strictNoChain: boolean,
  personalFunding: boolean,
): string | undefined {
  // strict / no-chain mode suppresses EVERY cross-model hop
  // (vision-skip preflight, context-exceeded preflight, provider failure,
  // capability error). Returning undefined here makes each of the three call
  // sites throw the original error instead of hopping, while same-model short
  // retries (invokeOnceWithShortRetries) remain unaffected.
  if (strictNoChain) return undefined;
  if (!policy.enabled) return undefined;
  if (policy.chain.length === 0) return undefined;

  const idx = policy.chain.indexOf(currentId);
  // implicit-head: out-of-chain selected model → begin the walk
  // at the head of the chain (index 0) instead of returning undefined.
  // In-chain selected model → walk forward from idx + 1 (unchanged).
  const startIdx = idx === -1 ? 0 : idx + 1;

  for (let i = startIdx; i < policy.chain.length; i++) {
    const candidate = policy.chain[i];
    if (!candidate) continue;
    // implicit-head dedupe: never re-attempt the originally
    // selected model during the walk. The selected model was attempt
    // #1; it just failed (or was skipped) and must not be revisited.
    if (candidate === initialModelId) {
      log(`[nautilo/agent] Skipping chain entry equal to initial selected model: ${candidate}`);
      continue;
    }
    if (!personalFunding && !isModelHealthy(candidate)) {
      log(`[nautilo/agent] Skipping unhealthy chain entry: ${candidate}`);
      continue;
    }
    if (personalFunding && !isMindSwapperModelId(candidate)) {
      const entry = getActiveModelCatalogSync().catalog.entries.find((row) => row.id === candidate);
      if (
        !entry
        || !entry.defaultEnabled
        || !signedCatalogEntrySupportsForegroundText(entry)
        || (requiresTools && entry.features?.tools !== true)
      ) {
        log(`[nautilo/agent] Skipping unavailable personal-funded chain entry: ${candidate}`);
        continue;
      }
    } else {
      const availability = resolveServerForegroundAvailability(candidate, needsVision, requiresTools);
      if (availability.availability !== "selectable") {
        log(`[nautilo/agent] Skipping unavailable chain entry: ${candidate}`);
        continue;
      }
    }
    if (needsVision && !modelSupportsInput(candidate, "image")) {
      log(`[nautilo/agent] Skipping text-only chain entry (thread has images): ${candidate}`);
      continue;
    }
    if (!getModelById(candidate)) {
      log(`[nautilo/agent] Skipping unknown chain entry (not in catalog): ${candidate}`);
      continue;
    }
    return candidate;
  }
  return undefined;
}

/**
 * wire-in. Caller threads `userId` + optional `agentId` so the
 * resolver can read the right fallback policy at invocation time. The
 * chat path (`agent.ts`) always has both; system-task callers
 * should not call this function; internal roles resolve their own shared
 * candidate policy and fail truthfully when none is runnable.
 *
 * Earlier callers that omit user or agent identity fail the typecheck; this
 * is intentional. The single legitimate caller is `agent.ts`, which
 * already has `state.userId` and `state.agentId` in scope.
 */
export function invokeChatModelWithFallback(...args: Parameters<typeof invokeScopedChatModelWithFallback>) {
  const models = args[7]?.fundingSession?.mindswapperModels;
  return models ? withMindSwapperModels(models, () => invokeScopedChatModelWithFallback(...args)) : invokeScopedChatModelWithFallback(...args);
}

async function invokeScopedChatModelWithFallback(
  messages: BaseMessage[],
  tools: StructuredTool[],
  initialModelId: string,
  userId: string,
  agentId: string | null,
  /**
   * used by the runtime layer to scope `model.fallback`
   * events to the right room. Callers without a room context (system
   * tasks, tests) pass `null` and no WS events are emitted; the
   * fallback behavior is unchanged.
   */
  laneKey: string | null,
  invocationConfig?: RunnableConfig,
  invokeOptions?: {
    /** Producer validation runs before settling a buffered response as usable. */
    validateResponse?: (response: AIMessage) => void;
    /** Exact initiating Human; separate from the Agent owner's model policy. */
    fundingHumanUserId?: string;
    /** Trusted request-local authority for foreground funding and credential injection. */
    fundingSession?: ForegroundChatFundingSession;
    /** Trusted service invocation only; protected operations leave absent. */
    allowUnpinnedSurplusRetry?: true;
    /** Reserved for the server-owned Room-side shared-memory pipeline. */
    serverFundedService?: ModelFundingService;
    /** Explicit output bound owned by the admitted research lane. */
    maxOutputTokens?: number;
    /** Internal research tool binding options, never model-produced. */
    toolBindingOptions?: Record<string, unknown>;
    /** Global force: when false, reasoning output is off for every hop (e.g. conductor). */
    reasoningOutput?: boolean;
    /** Per-model operator override map . Resolved per fallback hop; absent key ⇒ ON. */
    reasoningOverrides?: Record<string, boolean>;
    /**
     * opt direct `openai:*` reasoning models into the Responses API.
     * Off by default; conductor, health checks, and utility models do not pass this.
     */
    useOpenAIResponsesApi?: boolean;
    /**
     * explicit fallback mode. `"none"` (strict / no-chain)
     * suppresses every cross-model hop; `"agent_chain"` (default) preserves
     * the existing per-user/per-agent fallback chain. Foreground chat and
     * non-exact Task callers omit this (or pass `"agent_chain"`) so default
     * behavior is backwards-compatible.
     */
    modelFallbackMode?: ModelFallbackMode;
    /** Durable background queues own retries; suppress inline same-model retries there. */
    sameModelRetryMode?: "none" | "short";
    /** Per-attempt provider deadline. Foreground calls retain the existing default. */
    providerTimeoutMs?: number;
    /** Initial provider silence allowance. Existing progress-idle policy remains independent. */
    firstProgressTimeoutMs?: number;
    /** Concurrent tool-free advice uses a local supervisor, never the auditor's ambient turn sink. */
    isolatedProgress?: boolean;
    /** Trusted confidential execution: omit provider details from diagnostics. */
    confidential?: true;
    /** server resolver, called afresh for every candidate attempt. */
    resolveForegroundControls?: ResolveForegroundModelControls;
    /** content-free boundary used to project cache metadata per attempt. */
    preparedStableSystemPrefixLength?: number;
    /** opaque Room UUID used only for provider routing affinity. */
    providerCacheRoomId?: string | null;
    /** Restricted research only: recover a rejected context on this same model. */
    recoverContext?: RecoverPreparedContext;
    /** Trusted live fence run at the final direct or marketplace provider-attempt seam. */
    beforeProviderDispatch?: (signal?: AbortSignal, messages?: readonly BaseMessage[]) => Promise<void>;
    /** Injectable Surplus transport for hermetic lane acceptance. */
    surplusFetchImpl?: typeof fetch;
  },
): Promise<{ response: AIMessage; modelUsed: string }> {
  const callerProviderTimeoutMs = invokeOptions?.providerTimeoutMs;
  const callerFirstProgressTimeoutMs = invokeOptions?.firstProgressTimeoutMs;
  if (callerProviderTimeoutMs !== undefined && (!Number.isSafeInteger(callerProviderTimeoutMs) || callerProviderTimeoutMs < 1)) {
    throw new RangeError("providerTimeoutMs must be a positive safe integer");
  }
  if (callerFirstProgressTimeoutMs !== undefined && (!Number.isSafeInteger(callerFirstProgressTimeoutMs) || callerFirstProgressTimeoutMs < 1)) {
    throw new RangeError("firstProgressTimeoutMs must be a positive safe integer");
  }
  const policy = await resolveFallbackPolicy(userId, agentId);
  const strictNoChain = isStrictNoChain(invokeOptions?.modelFallbackMode);
  const fundingSession = invokeOptions?.fundingSession;
  const personalFunding = fundingSession?.kind === "personal";
  const contentPrivateDiagnostics = invokeOptions?.confidential === true
    || hasContentPrivateModelDiagnostics()
    || fundingSession?.contentPrivateDiagnostics === true;
  const admittedPersonalNativeVision = personalFunding
    && fundingSession.workload === undefined
    && fundingSession.admission?.modelId === initialModelId
    && fundingSession.admission.binding.kind === "personal"
    && modelSupportsInput(initialModelId, "image");
  if (personalFunding && messagesContainImageInputs(messages)
    && !admittedPersonalNativeVision
    && (fundingSession.workload !== "image_assistance" || tools.length !== 0)) {
    throw new ModelUnavailableError(initialModelId, "unsupported-capability", "personal funding supports foreground text chat only");
  }
  // Direct callers receive the same model-tool fence as agentNode. The
  // server/legacy path preserves its existing tool binding unchanged.
  tools = personalFunding && fundingSession?.workload !== "research" && fundingSession?.workload !== "memory" && !fundingSession?.capabilityFunding
    ? fundingSession?.personalTaskControls === true
      ? filterPersonalTaskControlTools(tools)
      : []
    : tools;
  let currentModelId = initialModelId;
  const attemptedModels: string[] = [];
  const needsVision = messagesContainImageInputs(messages);
  const requiresTools = tools.length > 0;
  // resolve reasoning output PER hop: a per-model override map (foreground)
  // wins per `currentModelId`; otherwise the global boolean (default ON). This
  // ensures a fallback from an opted-out model A to model B honors B's setting.
  const resolveReasoningForModel = (modelId: string): boolean => {
    if (invokeOptions?.reasoningOverrides) {
      return invokeOptions.reasoningOverrides[modelId] ?? true;
    }
    return invokeOptions?.reasoningOutput ?? true;
  };
  let disableReasoningOutput = false;
  // Negotiate the affordable bound once, with one refresh permitted after a
  // verified credit-hold wait. Neither path may chase a changing balance.
  const affordableOutputByModel = new Map<string, number>();
  const creditHoldSettledByModel = new Set<string>();
  const refreshedCreditAllowanceByModel = new Set<string>();
  let providerAttemptStarted = false;
  const assertNotCancelled = () => {
    if (invocationConfig?.signal?.aborted) throw invocationConfig.signal.reason instanceof Error
      ? invocationConfig.signal.reason : new Error("Model invocation cancelled by caller");
  };
  const recoverContext = async (source: PreparedContextRecoveryInput["source"]): Promise<boolean> => {
    if (!invokeOptions?.recoverContext) return false;
    assertNotCancelled();
    const estimatedMessageTokens = estimateTokenCount(messages);
    const limits = await resolveModelExecutionLimits(currentModelId);
    const maxMessageTokens = preparedModelMessageBudget(limits, tools);
    if (maxMessageTokens < 1) return false;
    const recovered = await invokeOptions.recoverContext({
      messages, modelId: currentModelId, contextWindowTokens: limits.contextTokens,
      estimatedMessageTokens, maxMessageTokens, source,
      ...(invocationConfig?.signal ? { signal: invocationConfig.signal } : {}),
    });
    assertNotCancelled();
    // A strictly decreasing integer estimate provides the termination bound.
    // An unchanged workspace must never become an unbounded provider retry.
    if (!recovered?.length || estimateTokenCount(recovered) >= estimatedMessageTokens) return false;
    messages = recovered;
    attemptedModels.pop();
    log(`[nautilo/agent] Reduced research context for ${currentModelId}; retrying the same model (${source})`);
    return true;
  };

  while (true) {
    assertNotCancelled();
    if (!hasStubModelForTests()) {
      const availability = personalFunding && !isMindSwapperModelId(currentModelId)
        ? (() => {
            const entry = getActiveModelCatalogSync().catalog.entries.find((row) => row.id === currentModelId);
            if (!entry) return { availability: "unknown-model" as const, unavailableReason: "model is not present in the current signed catalog" };
            if (!entry.defaultEnabled) return { availability: "filtered" as const, unavailableReason: "catalog row disabled" };
            if (!signedCatalogEntrySupportsForegroundText(entry)) {
              return { availability: "unsupported-capability" as const, unavailableReason: "model does not support foreground text chat" };
            }
            return { availability: "selectable" as const, unavailableReason: undefined };
          })()
        : resolveServerForegroundAvailability(currentModelId, needsVision, requiresTools);
      if (availability.availability !== "selectable") {
        const next = nextInUserChain(
          currentModelId,
          policy,
          needsVision,
          requiresTools,
          initialModelId,
          strictNoChain,
          personalFunding,
        );
        if (next) {
          emitFallbackHop(currentModelId, next, "bad_request", laneKey);
          currentModelId = next;
          continue;
        }
        throw new ModelUnavailableError(
          currentModelId,
          availability.availability,
          availability.unavailableReason ?? "model is not runnable for chat",
        );
      }
    }
    const modelConfig = getModelById(currentModelId);
    if (!modelConfig) {
      throw new Error(`No available models remaining. Attempted: ${attemptedModels.join(", ")}`);
    }
    if (needsVision && !modelSupportsInput(currentModelId, "image")) {
      log(`[nautilo/agent] Current model ${currentModelId} is text-only but thread has images; consulting user chain for vision-capable hop`);
      const skipTo = nextInUserChain(currentModelId, policy, needsVision, requiresTools, initialModelId, strictNoChain, personalFunding);
      if (!skipTo) throw new Error(`No vision-capable models in fallback chain after ${currentModelId}`);
      // vision-incompatibility classifies as a capability
      // mismatch (FriendlyErrorCategory: bad_request), same posture
      // as `messageImpliesCapabilityMismatch` returning bad_request.
      emitFallbackHop(currentModelId, skipTo, "bad_request", laneKey);
      currentModelId = skipTo;
      continue;
    }

    attemptedModels.push(currentModelId);

    // Preserve chronological developer authority for direct OpenAI while
    // enforcing the single-leading-system contract again for every fallback.
    const providerMessages = projectSystemMessagesForProvider(messages, currentModelId).messages;

    let maxTokens: number;
    try {
      maxTokens = await resolveCompletionBudget(currentModelId, providerMessages, tools);
      if (invokeOptions?.maxOutputTokens !== undefined) {
        if (!Number.isSafeInteger(invokeOptions.maxOutputTokens) || invokeOptions.maxOutputTokens < 1) throw new RangeError("maxOutputTokens must be a positive safe integer");
        maxTokens = Math.min(maxTokens, invokeOptions.maxOutputTokens);
      }
      const affordableOutput = affordableOutputByModel.get(currentModelId);
      if (affordableOutput !== undefined) maxTokens = Math.min(maxTokens, affordableOutput);
    } catch (error) {
      if (isPreparedContextExceededError(error)) {
        if (await recoverContext("preflight")) continue;
        // Recovery-enabled research retains its configured route even when
        // immutable instructions themselves cannot fit.
        if (invokeOptions?.recoverContext) throw error;
        log(`[nautilo/agent] Model ${currentModelId} cannot fit prepared messages; consulting user chain for fallback`);
        const next = nextInUserChain(currentModelId, policy, needsVision, requiresTools, initialModelId, strictNoChain, personalFunding);
        if (!next) throw error;
        // preflight token budget rejection is the
        // context_exceeded user-visible category (same mapping as
        // `mapCategory("TOKEN_LIMIT")`).
        emitFallbackHop(currentModelId, next, "context_exceeded", laneKey);
        currentModelId = next;
        continue;
      }
      throw error;
    }

    let surplusAttemptedForModel = false;
    let personalRecoveryAttemptedForModel = false;
    let serverDirectAttemptedForModel = false;
    // Provider-local and attempt-local: unlike the turn-wide runtime flag this
    // cannot be pre-seeded by an earlier model/tool phase, and it also works
    // for research/background calls that do not publish Room token events.
    const attemptVisibility = contextRecoveryVisibilityFence();
    let hasSelectedReasoningEffort = false;
    try {
      const controls = invokeOptions?.resolveForegroundControls?.(currentModelId);
      if (controls && controls.canonicalModelId !== currentModelId) {
        throw new Error(`Resolved foreground controls belong to "${controls.canonicalModelId}", not attempted model "${currentModelId}".`);
      }
      const serving = controls?.servingProfileId === undefined ? undefined : resolveFireworksKimiK3ServingProfile(currentModelId, controls.servingProfileId);
      const requestedReasoningEffort = controls?.reasoningEffort;
      hasSelectedReasoningEffort = requestedReasoningEffort !== undefined;
      const reasoningOutput = resolveReasoningForModel(currentModelId) && !disableReasoningOutput && requestedReasoningEffort !== "off";
      const stableSystemPrefixLength = invokeOptions?.preparedStableSystemPrefixLength ?? 0;
      const openAIExplicitPromptCache =
        invokeOptions?.useOpenAIResponsesApi === true
        && modelUsesOpenAIExplicitPromptCache(currentModelId)
        && hasProjectableStableSystemPrefix(messages, stableSystemPrefixLength);
      const attemptProvider = modelRouteProvider(currentModelId);
      const openRouterSessionId = attemptProvider === "openrouter"
        ? invokeOptions?.providerCacheRoomId ?? undefined
        : undefined;
      const fireworksSessionAffinityId = attemptProvider === "fireworks"
        ? invokeOptions?.providerCacheRoomId ?? undefined
        : undefined;
      // project the stable cache breakpoint for the provider that is
      // actually running. Room controls and fallback can change the selected
      // provider after pre-model prepared this byte-identical prompt.
      const attemptMessages = projectPreparedMessagesForModelCache(
        providerMessages,
        currentModelId,
        stableSystemPrefixLength,
        { openAIExplicitPromptCache },
      );
      const llmCallConfig = {
        ...invocationConfig,
        callbacks: CallbackManager.configure(invocationConfig?.callbacks, [attemptVisibility.handler])!,
        metadata: {
          ...((invocationConfig as Record<string, unknown> | undefined)?.["metadata"] as Record<string, unknown> | undefined),
          node_name: "agent-reasoning",
          model_id: currentModelId,
        },
      };
      const runProviderAttempt = async (
        { usageFunding, personalCredential }: ForegroundChatFundingAttempt,
        attemptFundingSession = fundingSession,
      ): Promise<AIMessage> => {
        if (attemptFundingSession !== fundingSession && attemptFundingSession?.kind === "personal") {
          personalRecoveryAttemptedForModel = true;
        }
        if (attemptFundingSession?.kind === "personal"
          && (usageFunding.kind !== "personal" || personalCredential === undefined)) {
          throw new Error("Personal foreground funding session returned an invalid attempt binding.");
        }
        if (attemptFundingSession?.kind === "server"
          && (usageFunding.kind !== "server" || personalCredential !== undefined)) {
          throw new Error("Server foreground funding session returned an invalid attempt binding.");
        }
        let directUsageFunding = usageFunding;
        try {
          // Apply the server-wide serving preference inside the admitted payer.
          // Supported routes reuse the current signed catalogue and preserve
          // the selected provider pin.
          if (!affordableOutputByModel.has(currentModelId) && !isMindSwapperModelId(currentModelId)
            && (!attemptFundingSession || usageFunding.providerRoute === "surplus")) {
            kickServerModelConfigRefresh();
            const surplusKey = usageFunding.kind === "personal"
              ? personalCredential?.apiKey ?? null : resolveProviderKey("surplus");
            const surplusPolicyEnabled = attemptFundingSession
              ? usageFunding.providerRoute === "surplus"
              : getCachedServerModelConfigRow()?.preferSurplus === true;
            if (surplusPolicyEnabled && surplusKey !== null) {
              await hydrateSurplusChatCatalog({ catalogModelIds: [currentModelId],
                ...(llmCallConfig.signal ? { signal: llmCallConfig.signal } : {}),
              });
              assertNotCancelled();
            }
            const surplus = resolveSurplusChatServingAvailability({
              catalogModelId: currentModelId,
              policyEnabled: surplusPolicyEnabled,
              keyConfigured: surplusKey !== null,
            });
            // Provider-specific ceilings only lower this marketplace attempt;
            // direct recovery retains the selected model's signed budget.
            const estimatedSurplusInput = estimateTokenCount(attemptMessages) + estimateBoundToolTokens(tools);
            const surplusMaxTokens = surplus.route
              ? resolveSurplusCompletionBudget(surplus.route, maxTokens, attemptMessages, tools)
              : maxTokens;
            if (surplus.status === "available" && surplusKey !== null
              && canUseQualifiedSurplusChatRoute({
                route: surplus.route,
                funding: usageFunding,
                prefersSurplus: true,
                hasSurplusCredential: true,
                needsVision,
                requiresTools,
                // Visibility alone is not an effort override. Models without
                // an advertised knob may retain their provider default; the
                // transport omits unsupported implicit settings.
                reasoningRequested: requestedReasoningEffort !== undefined,
                hasRequestChangingServingProfile: serving !== undefined
                  && (serving.effectiveModelId !== serving.canonicalModelId || serving.requestModelKwargs !== undefined),
                estimatedInputTokens: estimatedSurplusInput,
                maxOutputTokens: surplusMaxTokens,
              })) {
              surplusAttemptedForModel = true;
              const surplusFunding = { ...usageFunding, providerRoute: "surplus" };
              const allowsSellerBroadening = () =>
                (attemptFundingSession?.allowUnpinnedSurplusRetry === true
                  || (!attemptFundingSession && invokeOptions?.allowUnpinnedSurplusRetry === true))
                && canBroadenSurplusModelRoute(initialModelId)
                && canBroadenSurplusModelRoute(currentModelId);
              // A server-only setup has no preferred direct rail to preserve.
              // Personal payer credentials remain owned by their admission.
              const firstProviderMode = usageFunding.kind === "server"
                && allowsSellerBroadening()
                && !modelHasRunnableCredentials(currentModelId, process.env)
                ? "any" as const : undefined;
              const invokeMarketplace = (providerMode?: "any") => invokeSurplusChatAttempt({
                ...(providerMode ? { providerMode } : {}),
                route: surplus.route,
                apiKey: surplusKey,
                ...(invokeOptions?.surplusFetchImpl === undefined ? {} : {
                  fetchImpl: invokeOptions.surplusFetchImpl,
                }),
                messages: attemptMessages,
                tools,
                ...(invokeOptions?.toolBindingOptions ? { toolBindingOptions: invokeOptions.toolBindingOptions } : {}),
                config: llmCallConfig,
                maxOutputTokens: surplusMaxTokens,
                ...(requestedReasoningEffort === undefined ? {} : { reasoningEffort: requestedReasoningEffort }),
                reasoningOutput,
                ...(openRouterSessionId === undefined ? {} : { openrouterSessionId: openRouterSessionId }),
                funding: surplusFunding,
                hasDeliveredOutput: attemptVisibility.hasVisibleOutput,
                ...(isMemoryMaintenanceCall()
                  ? { directFallbackPolicy: "pre_service_only" as const }
                  : {}),
                ...(providerMode === "any" || invokeOptions?.beforeProviderDispatch !== undefined ? {
                  assertStillAuthorized: async () => {
                    assertNotCancelled();
                    if (providerMode === "any" && !allowsSellerBroadening()) {
                      throw new ForegroundFundingRecheckError(new Error("Surplus seller broadening is no longer authorized."));
                    }
                    try {
                      if (attemptFundingSession) await attemptFundingSession.recheckAttempt(currentModelId, "surplus");
                      else await assertModelFunding(invokeOptions?.fundingHumanUserId, invokeOptions?.serverFundedService);
                    } catch (error) { throw new ForegroundFundingRecheckError(error); }
                    assertNotCancelled();
                  },
                } : {}),
                ...(invokeOptions?.beforeProviderDispatch === undefined ? {} : {
                  beforeProviderDispatch: async () => {
                    try {
                      await invokeOptions.beforeProviderDispatch!(invocationConfig?.signal, attemptMessages);
                    } catch (error) {
                      throw new ForegroundFundingRecheckError(error);
                    }
                  },
                }),
                ...(invokeOptions?.validateResponse ? { validateResponse: invokeOptions.validateResponse } : {}),
                invokeModel: (model, selectedMessages, selectedConfig) => invokeForegroundAttemptWithUsageContext(
                  model,
                  selectedMessages,
                  selectedConfig,
                  currentModelId,
                  invokeOptions?.fundingHumanUserId ?? "",
                  invokeOptions?.serverFundedService,
                  attemptFundingSession,
                  agentId,
                  controls,
                  undefined,
                  surplusFunding,
                  false,
                  "none",
                  {
                    ...(callerProviderTimeoutMs === undefined ? {} : { providerTimeoutMs: callerProviderTimeoutMs }),
                    callerSuppliedProviderTimeout: callerProviderTimeoutMs !== undefined,
                    ...(callerFirstProgressTimeoutMs === undefined ? {} : { firstProgressTimeoutMs: callerFirstProgressTimeoutMs }),
                    ...(invokeOptions?.isolatedProgress ? { isolatedProgress: true } : {}),
                  },
                  "/v1/chat/completions",
                ),
              });
              let result = await invokeMarketplace(firstProviderMode);
              if (firstProviderMode !== "any" && result.kind === "direct_fallback" && result.retryUnpinned
                && allowsSellerBroadening()
                && !attemptVisibility.hasVisibleOutput() && !hasAssistantVisibleOutputForCurrentTurn(agentId)) {
                assertNotCancelled();
                try {
                  if (attemptFundingSession) await attemptFundingSession.recheckAttempt(currentModelId, "surplus");
                  else await assertModelFunding(invokeOptions?.fundingHumanUserId, invokeOptions?.serverFundedService);
                } catch (error) { throw new ForegroundFundingRecheckError(error); }
                assertNotCancelled();
                result = await invokeMarketplace("any");
              }
              if (result.kind === "served") {
                return result.response;
              }
              if (attemptFundingSession) {
                assertNotCancelled();
                // Re-admit the permitted direct rail before dispatch;
                // marketplace credentials never reach the original provider.
                return await runAdmittedDirectFallback(
                  attemptFundingSession,
                  currentModelId,
                  runProviderAttempt,
                  "surplus-unavailable",
                  result.failure,
                );
              }
              // A definitive pre-service refusal can switch transports.
              // Its cost stays unknown until a receipt confirms it. Recheck
              // live funding before the original provider receives the prompt.
              if (!modelHasRunnableCredentials(currentModelId, process.env)) {
                throw result.failure
                  ? new SurplusRecoveryUnavailableError("surplus-unavailable", result.failure)
                  : new SurplusDirectFallbackUnavailableError();
              }
              try {
                await assertModelFunding(invokeOptions?.fundingHumanUserId, invokeOptions?.serverFundedService);
              } catch (error) {
                throw new ForegroundFundingRecheckError(error);
              }
            } else if (attemptFundingSession && usageFunding.providerRoute === "surplus") {
              assertNotCancelled();
              return await runAdmittedDirectFallback(
                attemptFundingSession,
                currentModelId,
                runProviderAttempt,
                "request-not-qualified",
              );
            } else if (surplus.status === "available"
              && !modelHasRunnableCredentials(currentModelId, process.env)) {
              // The route can make the model selectable, but this request is
              // outside its supported request envelope. Never drift
              // into an imaginary direct-provider attempt.
              throw new SurplusDirectFallbackUnavailableError("request-not-qualified");
            }
          }
          if (directUsageFunding.kind !== "personal" && directUsageFunding.providerRoute === "surplus") {
            directUsageFunding = {
              ...directUsageFunding,
              providerRoute: usageProviderRoute(currentModelId),
            };
          }
          if (attemptFundingSession?.kind === "server") serverDirectAttemptedForModel = true;
          log(`[nautilo/agent] Attempting model: ${currentModelId}`);
          const model = await createUniversalModel(currentModelId, {
            maxTokens,
            // SDK retries bypass Agent-owned admission and cannot recheck a live dispatch guard.
            ...(invokeOptions?.sameModelRetryMode === "none" || invokeOptions?.beforeProviderDispatch !== undefined
              ? { maxRetries: 0 }
              : {}),
            // Foreground attempts are supervised above. `null` deliberately
            // suppresses the provider wrapper's unrelated 120s default; an
            // explicit caller absolute remains owned by the supervisor.
            timeoutMs: null,
            reasoningOutput,
            ...(requestedReasoningEffort === undefined ? {} : { reasoningEffort: requestedReasoningEffort }),
            ...(serving === undefined ? {} : { servingProfileId: serving.profileId }),
            ...(invokeOptions?.useOpenAIResponsesApi === true
              ? { useOpenAIResponsesApi: true }
              : {}),
            ...(openAIExplicitPromptCache ? { openAIExplicitPromptCache: true } : {}),
            ...(openRouterSessionId ? { openRouterSessionId } : {}),
            ...(fireworksSessionAffinityId ? { fireworksSessionAffinityId } : {}),
            ...(personalCredential === undefined ? {} : { personalCredential }),
          });
          const modelWithTools = model.bindTools!(tools, invokeOptions?.toolBindingOptions);
          const endpoint = currentModelId.startsWith("anthropic:") ? "/v1/messages"
            : currentModelId.startsWith("google:")
              ? `/v1beta/models/${currentModelId.slice("google:".length)}:generateContent`
            : shouldUseOpenAIResponsesApi({ modelId: currentModelId, maxTokens,
                ...(requestedReasoningEffort === undefined ? {} : { reasoningEffort: requestedReasoningEffort }),
                ...(invokeOptions?.useOpenAIResponsesApi === true ? { useOpenAIResponsesApi: true } : {}),
                ...(openAIExplicitPromptCache ? { openAIExplicitPromptCache: true } : {}),
              }, maxTokens) ? "/v1/responses" : "/v1/chat/completions";
          const directFirstProgressMs = callerFirstProgressTimeoutMs ?? directGatewayMemoryFirstProgressMs(
            currentModelId, getUsageContext()?.callType, process.env["NAUTILO_GATEWAY_MEMORY_FIRST_PROGRESS_MS"],
          );
          return await invokeForegroundAttemptWithUsageContext(
            modelWithTools,
            attemptMessages,
            llmCallConfig,
            currentModelId,
            invokeOptions?.fundingHumanUserId ?? "",
            invokeOptions?.serverFundedService,
            attemptFundingSession,
            agentId,
            controls,
            serving,
            directUsageFunding,
            invokeOptions?.useOpenAIResponsesApi === true,
            invokeOptions?.sameModelRetryMode ?? "short",
            {
              ...(callerProviderTimeoutMs === undefined ? {} : { providerTimeoutMs: callerProviderTimeoutMs }),
              callerSuppliedProviderTimeout: callerProviderTimeoutMs !== undefined,
              ...(directFirstProgressMs === undefined ? {} : { firstProgressTimeoutMs: directFirstProgressMs }),
              ...(invokeOptions?.isolatedProgress ? { isolatedProgress: true } : {}),
              ...(invokeOptions?.validateResponse ? { validateResponse: invokeOptions.validateResponse } : {}),
              onOpenRouterCreditHoldSettled: () => { creditHoldSettledByModel.add(currentModelId); },
              hasAttemptOutput: attemptVisibility.hasVisibleOutput,
              ...(invokeOptions?.beforeProviderDispatch === undefined ? {} : {
                assertStillAuthorized: async () => {
                  assertNotCancelled();
                  try {
                    if (attemptFundingSession) await attemptFundingSession.recheckAttempt(currentModelId, "direct");
                    else await assertModelFunding(invokeOptions?.fundingHumanUserId, invokeOptions?.serverFundedService);
                  } catch (error) { throw new ForegroundFundingRecheckError(error); }
                  assertNotCancelled();
                },
                beforeProviderDispatch: async () => {
                  try {
                    await invokeOptions.beforeProviderDispatch!(invocationConfig?.signal, attemptMessages);
                  } catch (error) {
                    throw new ForegroundFundingRecheckError(error);
                  }
                },
              }),
            },
            endpoint,
          );
        } catch (error) {
          if (error instanceof ForegroundFundingRecheckError) throw error.cause;
          if (error instanceof PersonalAttemptLedgerUnavailableError || error instanceof ProviderAttemptError) throw error;
          throw new ProviderAttemptError(error);
        }
      };
      let response: AIMessage;
      if (fundingSession) {
        // Later same-model, context-recovery, reasoning, and fallback attempts
        // recheck the live operation boundary before decrypting another key.
        const transport = affordableOutputByModel.has(currentModelId) ? "direct" : undefined;
        if (providerAttemptStarted) await fundingSession.recheckAttempt(currentModelId, transport);
        providerAttemptStarted = true;
        response = await fundingSession.runAttempt(currentModelId, runProviderAttempt, transport);
      } else {
        // Preserve the legacy server-funded path for all callers that do not
        // opt into the request-local foreground session.
        await assertModelFunding(invokeOptions?.fundingHumanUserId, invokeOptions?.serverFundedService);
        providerAttemptStarted = true;
        kickServerModelConfigRefresh();
        const allowSurplus = !affordableOutputByModel.has(currentModelId) && resolveSurplusChatServingAvailability({
          catalogModelId: currentModelId,
          policyEnabled: getCachedServerModelConfigRow()?.preferSurplus === true,
          keyConfigured: resolveProviderKey("surplus") !== null,
        }).status === "available";
        response = await runProviderAttempt({
          usageFunding: serverUsageFunding(
            currentModelId,
            invokeOptions?.fundingHumanUserId,
            invokeOptions?.serverFundedService,
            allowSurplus,
          ),
        });
      }
      if (attemptedModels.length > 1) log(`[nautilo/agent] Model ${currentModelId} succeeded after ${attemptedModels.length - 1} fallback(s)`);
      return { response, modelUsed: currentModelId };
    } catch (error) {
      // Admission, policy, revision, custody, and credential decryption
      // failures are session errors. They must never be classified as a
      // provider failure or unlock another fallback/funding source.
      if (error instanceof PersonalModelFundingUnavailableError) {
        const nextModelId = nextInUserChain(
          currentModelId,
          policy,
          needsVision,
          requiresTools,
          initialModelId,
          strictNoChain,
          personalFunding,
        );
        if (!nextModelId) throw error;
        emitFallbackHop(currentModelId, nextModelId, "bad_request", laneKey);
        log(`[nautilo/agent] Skipping personally unfunded model ${currentModelId}; trying ${nextModelId}`);
        currentModelId = nextModelId;
        continue;
      }
      if (error instanceof ForegroundFundingRecheckError) throw error.cause;
      if (!(error instanceof ProviderAttemptError)) throw error;
      const providerError = error.cause;
      const personalAttemptError = providerError instanceof PersonalAttemptInvocationError
        ? providerError : undefined;
      const providerFailure = personalAttemptError?.cause ?? providerError;
      const memoryMaintenance = isMemoryMaintenanceCall();
      if (providerFailure instanceof MindSwapperRequestError && (
        providerFailure.outcomeUnknown || providerFailure.status === 401 || providerFailure.status === 402 || providerFailure.status === 403
      )) throw providerFailure;
      if (providerFailure instanceof SurplusOutcomeUnknownError) {
        if (memoryMaintenance) throw new MemoryProviderOutcomeUnknownError();
        throw providerFailure;
      }
      if (memoryMaintenance && personalAttemptError?.disposition !== undefined
        && personalAttemptError.disposition !== "safe_refusal") {
        throw new MemoryProviderOutcomeUnknownError();
      }
      // The caller owns this cancellation. It must bypass error
      // classification, health cooldown, reasoning retries, and chain
      // fallback even if the provider surfaced a timeout-shaped AbortError.
      if (invocationConfig?.signal?.aborted) {
        throw (personalFunding || personalRecoveryAttemptedForModel)
          ? invocationConfig.signal.reason ?? new Error("Model invocation cancelled by caller")
          : providerFailure;
      }
      const subscriptionError = findChatGPTSubscriptionError(providerFailure);
      if (subscriptionError) throw subscriptionError;
      if (providerFailure instanceof OpenRouterCreditError) {
        const allowance = providerFailure.allowance;
        if (modelRouteProvider(currentModelId) === "openrouter" && allowance
          // The provider can lower the requested maximum to fit its measured
          // context. Recovery must remain below both that bound and our own.
          && allowance.requested <= maxTokens && allowance.affordable > 0
          && allowance.affordable < allowance.requested
          && (!affordableOutputByModel.has(currentModelId)
            || (creditHoldSettledByModel.has(currentModelId) && !refreshedCreditAllowanceByModel.has(currentModelId)))
          && !personalRecoveryAttemptedForModel
          && (!personalAttemptError || personalAttemptError.disposition === "safe_refusal")
          && !attemptVisibility.hasVisibleOutput() && !hasAssistantVisibleOutputForCurrentTurn(agentId)) {
          // Settling another request can spend credit while we wait. Refresh
          // the allowance once after that verified wait, without an unbounded
          // loop chasing changes in the account balance.
          if (affordableOutputByModel.has(currentModelId)) refreshedCreditAllowanceByModel.add(currentModelId);
          affordableOutputByModel.set(currentModelId, allowance.affordable);
          attemptedModels.pop();
          log(`[nautilo/agent] Retrying ${currentModelId} with the provider-reported affordable output allowance`);
          // The ordinary loop rechecks cancellation, live funding, credentials,
          // controls and accounting before dispatching the unchanged request.
          continue;
        }
        throw providerFailure;
      }
      const classified = classifyError(providerFailure);
      if (!isMindSwapperModelId(currentModelId) && !personalRecoveryAttemptedForModel && serverDirectAttemptedForModel
        && currentModelId === initialModelId && fundingSession?.kind === "server"
        && fundingSession.openPersonalRecovery
        && !attemptVisibility.hasVisibleOutput() && !hasAssistantVisibleOutputForCurrentTurn(agentId)
        && !(isProviderTimeoutError(providerFailure) && !isSafelyRetryableProviderTimeout(providerFailure))
        && !(classified.category === "TOKEN_LIMIT" && invokeOptions?.recoverContext)
        && (shouldFallbackToNextModel(classified) || classified.category === "AUTH_ERROR")) {
        // The server sequence is exhausted. This exact-model session carries
        // only the initiating Human's personal rails, with no reverse hop.
        const recovery = await fundingSession.openPersonalRecovery(currentModelId);
        return invokeChatModelWithFallback(messages, tools, currentModelId, userId, agentId,
          laneKey, invocationConfig, { ...invokeOptions, fundingSession: recovery, modelFallbackMode: "none" });
      }
      const recoveryUnavailable = providerFailure instanceof SurplusRecoveryUnavailableError ? providerFailure : undefined;
      const terminalProviderError = recoveryUnavailable?.marketplaceFailure ?? ((personalFunding || personalRecoveryAttemptedForModel)
        && !(providerFailure instanceof SurplusDirectFallbackUnavailableError)
        && !(providerFailure instanceof MindSwapperRequestError)
        ? new PersonalProviderInvocationError(classified.category)
        : providerFailure);
      // Recovery uses a separate personal attempt, without granting another
      // server/model-chain retry or logging the personal provider response.
      if (personalRecoveryAttemptedForModel) throw terminalProviderError;
      // The short-retry loop preserves this explicit disposition. Honor it
      // again at the chain boundary before reasoning, recovery, or fallback.
      if (personalAttemptError?.disposition !== undefined
        && personalAttemptError.disposition !== "safe_refusal") {
        throw terminalProviderError;
      }
      if (classified.category === "TOKEN_LIMIT" && invokeOptions?.recoverContext) {
        // Never retry after visible partial output, or echo a provider error
        // that could include the rejected source payload.
        if (attemptVisibility.hasVisibleOutput() || hasAssistantVisibleOutputForCurrentTurn(agentId)) throw terminalProviderError;
        if (await recoverContext("provider")) continue;
        throw terminalProviderError;
      }
      if (personalFunding || contentPrivateDiagnostics) {
        log(`[nautilo/agent] ${personalFunding ? "Personal-funded model" : "Model"} ${currentModelId} failed (${classified.category}, retryable=${classified.retryable})`);
      } else {
        log(
          `[nautilo/agent] Model ${currentModelId} failed: ${providerError instanceof Error ? providerError.message : String(providerError)} ` +
            `(${classified.category}, retryable=${classified.retryable})`,
        );
        log(
          `[nautilo/agent] Model ${currentModelId} upstream details: ${formatProviderError(providerError)}`,
        );
      }

      if (!personalFunding && shouldCooldownAfterFailure(classified)) {
        markModelInvokeFailure(currentModelId, contentPrivateDiagnostics ? classified.category : classified.message);
      }

      const catalogEntry = getActiveModelCatalogSync().catalog.entries.find((entry) => entry.id === currentModelId);
      const mandatoryReasoning = catalogEntry && "controls" in catalogEntry && catalogEntry.controls?.reasoning?.mandatory === true;
      if (!hasSelectedReasoningEffort && !mandatoryReasoning
        && !(invokeOptions?.useOpenAIResponsesApi === true && isDirectGpt6Model(currentModelId))
        && planChatModelInvokeRetry(classified, disableReasoningOutput) === "retry_same_model_no_reasoning") {
        log(
          `[nautilo/agent] Thinking config rejected for ${currentModelId}; retrying once with reasoning disabled`,
        );
        disableReasoningOutput = true;
        attemptedModels.pop();
        continue;
      }
      disableReasoningOutput = false;

      const surplusDirectUnavailable = providerFailure instanceof SurplusDirectFallbackUnavailableError;
      const personalDirectUnavailable = recoveryUnavailable?.marketplaceFailure ?? recoveryUnavailable?.personalFundingError;
      // A missing original credential after a safe Surplus refusal does not
      // exhaust the configured chain. A rejected original credential likewise
      // leaves other provider routes usable; personal funding stays separate.
      const directAuthRejectedAfterSurplus = surplusAttemptedForModel && classified.category === "AUTH_ERROR";
      if (!surplusDirectUnavailable && !directAuthRejectedAfterSurplus
        && !shouldFallbackToNextModel(classified)) throw terminalProviderError;

      if (hasAssistantVisibleOutputForCurrentTurn(agentId)) {
        log(
          `[nautilo/agent] Refusing fallback from ${currentModelId} after assistant-visible output this turn`,
        );
        throw personalDirectUnavailable ?? terminalProviderError;
      }

      const nextModelId = nextInUserChain(currentModelId, policy, needsVision, requiresTools, initialModelId, strictNoChain, personalFunding);
      if (!nextModelId) {
        // No more chain entries (or policy disabled). Friendly-error
        // translator in runtime/job.ts picks up the throw and converts it to
        // the bracketed `[MDL00x]` chat message.
        throw personalDirectUnavailable ?? terminalProviderError;
      }
      // surface the hop to the user via the room-scoped
      // `model.fallback` WS event so the workbench can render the
      // inline "X failed — trying Y" notice on the in-flight bubble.
      // `mapCategory` collapses the 8-bucket internal enum into the
      // Seven-bucket user-visible enum shared with the bracketed error codes.
      emitFallbackHop(currentModelId, nextModelId, mapCategory(classified.category), laneKey);
      log(`[nautilo/agent] Falling back from ${currentModelId} to ${nextModelId} (user chain)`);
      currentModelId = nextModelId;
    }
  }
}
