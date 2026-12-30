import { createHash } from "node:crypto";
import { HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { GraphRecursionError } from "@langchain/langgraph";
import type {
  ForegroundContextRefreshRequest,
  ForegroundContextRefreshSource,
  NautiloState,
} from "../agent/state";
import { currentBrowserDecision } from "./browser-decision";
import { estimateTokenCount } from "../utils/history-manager";
import { iterateWithForegroundJournalReceipts } from "../memory/foreground-journal";

export interface ForegroundGraph {
  streamEvents(input: unknown, config?: Record<string, unknown>): AsyncIterable<unknown>;
  getState(config: Record<string, unknown>): Promise<{
    values: Record<string, unknown>;
  } | undefined>;
  updateState(
    inputConfig: Record<string, unknown>,
    values: Record<string, unknown>,
    asNode?: string,
  ): Promise<unknown>;
}

export interface ForegroundContextRefreshTransition {
  readonly state: NautiloState;
  readonly request: ForegroundContextRefreshRequest;
  readonly signal?: AbortSignal;
}

export interface ForegroundContextRebuild {
  readonly messages: BaseMessage[];
  readonly source: ForegroundContextRefreshSource;
}

export type RebuildForegroundContext = (
  transition: ForegroundContextRefreshTransition,
) => Promise<BaseMessage[] | ForegroundContextRebuild>;

export interface StreamForegroundGraphOptions {
  readonly rebuildForegroundContext?: RebuildForegroundContext;
  readonly signal?: AbortSignal;
}

export interface ForegroundGraphOutcome {
  readonly kind: "terminal";
  readonly state: NautiloState | null;
  readonly refreshCount: number;
}

/**
 * Carry each admitted Human message exactly once. Original occurrences are
 * consumed as a multiset so two legitimate identical replies remain distinct,
 * while the same original messages projected into current state are not added
 * a second time. Transient context is never promoted into an accepted request.
 */
export function acceptedForegroundMessages(
  original: readonly BaseMessage[],
  current: readonly BaseMessage[],
): BaseMessage[] {
  const accepted = [...original];
  if (original.length === 0) {
    return current.filter((message) =>
      HumanMessage.isInstance(message)
      && message.additional_kwargs["nautilo_transient_context"] !== true);
  }

  const sameStrongAcceptedMessage = (
    left: BaseMessage,
    right: BaseMessage,
  ): boolean => {
    if (left === right) return true;
    return left.constructor.name === right.constructor.name
      && left.id !== undefined
      && right.id !== undefined
      && left.id === right.id;
  };
  const sameAcceptedMessage = (left: BaseMessage, right: BaseMessage): boolean => {
    if (sameStrongAcceptedMessage(left, right)) return true;
    if (left.constructor.name !== right.constructor.name) return false;
    // Two checkpoint messages with explicit, different identities are distinct
    // even when their Human-authored content happens to be identical. Falling
    // through to content equality here can anchor a fork at an older parent
    // request and promote unrelated Humans into the accepted live request.
    if (left.id && right.id) return left.id === right.id;
    // Checkpoint serialization can rehydrate the same accepted message as a new
    // object and can omit an in-memory id. Exact content is the stable fallback,
    // including every structured Human content block.
    return JSON.stringify(left.content) === JSON.stringify(right.content);
  };

  const completeOrderedSourceEnd = (
    matches: (left: BaseMessage, right: BaseMessage) => boolean,
  ): number => {
    // Model/tool messages may sit between accepted Humans (for example a
    // parked question before its reply), so the source is an ordered
    // subsequence rather than a contiguous slice.
    let sourceIndex = 0;
    for (let currentIndex = 0; currentIndex < current.length; currentIndex += 1) {
      if (!matches(original[sourceIndex]!, current[currentIndex]!)) continue;
      sourceIndex += 1;
      if (sourceIndex === original.length) return currentIndex;
    }
    return -1;
  };

  // Search the whole checkpoint for an identity-backed source before allowing
  // serialization fallback. Otherwise an older idless Human with equal content
  // can consume the source occurrence before its exact in-memory original and
  // promote intervening Humans into the live request.
  const strongCausalEnd = completeOrderedSourceEnd(sameStrongAcceptedMessage);
  const causalEnd = strongCausalEnd >= 0
    ? strongCausalEnd
    : completeOrderedSourceEnd(sameAcceptedMessage);

  // Without a proven causal anchor, preserve the accepted source exactly and
  // fail closed instead of promoting unrelated checkpoint Humans.
  if (causalEnd < 0) return accepted;

  for (const message of current.slice(causalEnd + 1)) {
    if (
      HumanMessage.isInstance(message)
      && message.additional_kwargs["nautilo_transient_context"] !== true
    ) accepted.push(message);
  }
  return accepted;
}

/**
 * Room narrative receives only the actual prepared-message allowance left
 * after immutable instructions and the accepted live request are reserved.
 * Bound tool definitions and completion headroom were already removed by the
 * caller when it resolved `maximumPreparedMessageTokens`.
 */
export function foregroundContextNarrativeAllowanceCharacters(
  maximumPreparedMessageTokens: number,
  preparedMessages: readonly BaseMessage[],
  acceptedMessages: readonly BaseMessage[],
): number {
  const reservedTokens = foregroundContextReservedMessageTokens(
    preparedMessages,
    acceptedMessages,
  );
  return Math.max(0, maximumPreparedMessageTokens - reservedTokens) * 4;
}

export function foregroundContextReservedMessageTokens(
  preparedMessages: readonly BaseMessage[],
  acceptedMessages: readonly BaseMessage[],
): number {
  const seenIds = new Set<string>();
  const seenObjects = new Set<BaseMessage>();
  const acceptedOnce = acceptedMessages.filter((message) => {
    if (message.id) {
      if (seenIds.has(message.id)) return false;
      seenIds.add(message.id);
      return true;
    }
    if (seenObjects.has(message)) return false;
    seenObjects.add(message);
    return true;
  });
  const immutableMessages = [
    ...preparedMessages.filter((message) => SystemMessage.isInstance(message)),
    ...acceptedOnce,
  ];
  return estimateTokenCount(immutableMessages);
}

function abortSignal(
  config: Readonly<Record<string, unknown>>,
  options: StreamForegroundGraphOptions,
): AbortSignal | undefined {
  return options.signal
    ?? (config["signal"] instanceof AbortSignal ? config["signal"] : undefined);
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}

function completedGraphNode(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const record = event as Record<string, unknown>;
  if (record["event"] !== "on_chain_end") return false;
  return new Set([
    "pre_model",
    "agent",
    "model_output_preflight",
    "projection_preflight",
    "ordinary_content_access_preflight",
    "post_model",
    "tools",
    "browser_decision",
    "await_reply",
    "foreground_context_refresh",
  ]).has(record["name"] as string);
}

function aggregateRecursionError(limit: number): GraphRecursionError {
  return new GraphRecursionError(
    `Recursion limit of ${limit} reached without hitting a stop condition.`,
    { lc_error_code: "GRAPH_RECURSION_LIMIT" },
  );
}

/**
 * Content-free projection identity used only to reject an unchanged refresh
 * loop. Message bodies never enter checkpoint coordination metadata.
 */
export function foregroundContextProjectionFingerprint(
  messages: readonly BaseMessage[],
  modelId: string,
  maximumContextCharacters: number,
): string {
  const descriptor = messages.map((message) => {
    const content = typeof message.content === "string"
      ? message.content
      : JSON.stringify(message.content);
    const calls = "tool_calls" in message && Array.isArray(message.tool_calls)
      ? JSON.stringify(message.tool_calls)
      : "";
    return `${message.constructor.name}:${message.id ?? ""}:${content}:${calls}`;
  }).join("|");
  const input = `${modelId}:${maximumContextCharacters}:${descriptor}`;
  return `${messages.length}:${createHash("sha256").update(input).digest("hex")}`;
}

export function canRefreshJournal(state: NautiloState): boolean {
  return state.foregroundContextRefreshEligible === true
    || (state.trustedExecutionEntrypoint === null && state.foregroundContextRefreshSource?.journalOnly === true);
}

/** Both preparation and the final pre-send check must respect the same
 * safe boundary and must not refresh again without graph progress. */
export function preparedContextRefreshRequest(
  state: NautiloState,
  preparedMessages: readonly BaseMessage[],
  modelId: string,
  maximumContextCharacters: number,
  reason: "journal_proof" | "context_pressure",
): ForegroundContextRefreshRequest | undefined {
  const phase = currentBrowserDecision(state)?.phase;
  // A refusal must reach the next model call verbatim. A normal refresh
  // could summarize it away. Journal recovery can instead replace only
  // history, even if the rejected batch came with visible assistant text.
  const hasFeedback = Boolean(state.approvalDenied
    || state.modelRejectedToolCallIds?.length
    || state.projectionRejectedToolCallIds?.length
    || state.ordinaryContentAccessRejectedToolCallIds?.length);
  const last = state.messages.at(-1);
  const retainToolFeedback = hasFeedback && reason === "journal_proof"
    && last !== undefined && ToolMessage.isInstance(last);
  const pending = state.foregroundContextRefresh;
  const eligible = reason === "journal_proof" ? canRefreshJournal(state) : state.foregroundContextRefreshEligible === true;
  if (!eligible
    || state.approvedToolCalls?.length || state.pendingApproval?.length
    || (hasFeedback && !retainToolFeedback)
    || (pending != null && !(retainToolFeedback && pending.reason === "visible_assistant_text" && pending.status === "pending"))
    || state.noProgressPendingCorrection != null
    || state.noProgressPendingStop != null
    || state.researchContinuationRequired === true
    || phase === "waiting" || phase === "observe" || phase === "decide"
    || state.foregroundContextRefreshLastProjection === foregroundContextProjectionFingerprint(
      state.messages, modelId, maximumContextCharacters,
    )) return undefined;
  return {
    kind: "foreground_context_refresh",
    reason,
    ...(retainToolFeedback ? { retainToolFeedback: true } : {}),
    status: "pending",
    modelId,
    maximumContextCharacters,
    projectionFingerprint: foregroundContextProjectionFingerprint(preparedMessages, modelId, maximumContextCharacters),
  };
}

/** Explicit carry/reset map for a settled internal refresh boundary. */
export function foregroundContextRefreshInput(
  messages: BaseMessage[],
  request: ForegroundContextRefreshRequest,
  source?: ForegroundContextRefreshSource,
): Partial<NautiloState> {
  const appliedProjectionFingerprint = foregroundContextProjectionFingerprint(
    messages,
    request.modelId,
    request.maximumContextCharacters,
  );
  return {
    messages,
    ...(source === undefined ? {} : { foregroundContextRefreshSource: source }),
    preparedMessages: [],
    preparedStableSystemPrefixLength: 0,
    toolNames: [],
    approvedToolCalls: [],
    pendingApproval: [],
    // Leave rejection bookkeeping in the checkpoint for the next model
    // preflight. Never carry any executable approval or access binding.
    ...(request.retainToolFeedback ? {} : {
      approvalDenied: false,
      ordinaryContentAccessRejectedToolCallIds: [],
      projectionRejectedToolCallIds: [],
      modelRejectedToolCallIds: [],
    }),
    ordinaryContentAccessBindings: {},
    computerUseInvocationBindings: {},
    fullMacInvocationBindings: {},
    delegatedLocalExecutionBindings: {},
    humanTerminalInvocationBindings: {},
    requiredHostRelays: {},
    identityEnrollmentToolCallIds: [],
    projectionSnapshots: [],
    protectedMemoryAccessSnapshots: [],
    projectionRoomChoices: [],
    researchContinuationRequired: false,
    awaitResponse: false,
    foregroundContextRefresh: null,
    foregroundContextRefreshLastProjection: appliedProjectionFingerprint,
    foregroundContextPreparedModelId: "",
    foregroundContextMaximumCharacters: 0,
    foregroundContextBoundToolTokens: 0,
    foregroundContextReservedMessageTokens: 0,
  };
}

/**
 * Stream one logical foreground execution across any number of internal
 * context segments. The caller persists each yielded segment event before
 * this generator can observe the segment's settled checkpoint and rebuild.
 */
export function streamForegroundGraph(
  graph: ForegroundGraph,
  input: unknown,
  config: Record<string, unknown>,
  options: StreamForegroundGraphOptions = {},
): AsyncGenerator<unknown, ForegroundGraphOutcome, void> {
  return iterateWithForegroundJournalReceipts(runForegroundGraph(graph, input, config, options), {
    canRebuild: options.rebuildForegroundContext !== undefined,
  });
}

async function* runForegroundGraph(
  graph: ForegroundGraph,
  input: unknown,
  config: Record<string, unknown>,
  options: StreamForegroundGraphOptions,
): AsyncGenerator<unknown, ForegroundGraphOutcome, void> {
  const signal = abortSignal(config, options);
  const configuredRecursionLimit = typeof config["recursionLimit"] === "number"
    ? config["recursionLimit"]
    : null;
  let remainingRecursion = configuredRecursionLimit;
  let segmentInput = input;
  let refreshCount = 0;

  while (true) {
    assertNotAborted(signal);
    const segmentConfig = remainingRecursion === null
      ? config
      : { ...config, recursionLimit: remainingRecursion };
    for await (const event of graph.streamEvents(segmentInput, segmentConfig)) {
      if (remainingRecursion !== null && completedGraphNode(event)) {
        remainingRecursion -= 1;
      }
      yield event;
    }

    assertNotAborted(signal);
    if (options.rebuildForegroundContext === undefined) {
      return { kind: "terminal", state: null, refreshCount };
    }
    const checkpoint = await graph.getState(config);
    assertNotAborted(signal);
    const state = checkpoint?.values as NautiloState | undefined;
    const request = state?.foregroundContextRefresh;
    if (
      state === undefined
      || request?.kind !== "foreground_context_refresh"
      || request.status !== "ready"
    ) {
      return { kind: "terminal", state: state ?? null, refreshCount };
    }

    if (remainingRecursion !== null && remainingRecursion < 1) {
      throw aggregateRecursionError(configuredRecursionLimit!);
    }
    assertNotAborted(signal);
    const rebuilt = await options.rebuildForegroundContext({
      state,
      request,
      ...(signal === undefined ? {} : { signal }),
    });
    assertNotAborted(signal);
    const replacement = Array.isArray(rebuilt) ? rebuilt : rebuilt.messages;
    segmentInput = foregroundContextRefreshInput(
      replacement,
      request,
      Array.isArray(rebuilt) ? undefined : rebuilt.source,
    );
    refreshCount += 1;
  }
}
