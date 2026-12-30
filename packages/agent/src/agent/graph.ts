import { externalRoomStateForExecution, isExternalRoomState, settleExternalRoomToolDenials } from "../tools/external-room-policy";
import type { RunnableConfig } from "@langchain/core/runnables";
import { getForegroundFundingSession } from "../runtime/foreground-chat-funding";
import { runWithCapabilityFundingSession } from "../runtime/capability-funding";
import { withMindSwapperModels } from "../config/mindswapper-models";
import {
  StateGraph,
  END,
  type BaseCheckpointSaver,
} from "@langchain/langgraph";
import { AIMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { PolicyResolver } from "@nautilo/trust";
import type {
  ProtectedAgentMemoryAccessPort,
  ProtectedAgentMemoryProjectionPort,
  ProtectedAgentMemoryRepository,
  ProtectedAgentMemorySearchPort,
} from
  "@nautilo/lattice-bridge";
import { NautiloStateAnnotation, type NautiloState } from "./state";
import { preModelNode } from "../nodes/pre-model";
import { createBrowserDecisionNode } from "../nodes/browser-decision";
import { currentBrowserDecision } from "../graph/browser-decision";
import { canRebuildForegroundJournal, ForegroundJournalAuthorityChangedError } from "../memory/foreground-journal";
import { agentNode } from "../nodes/agent";
import {
  createPostModelNode,
  type PostModelDeps,
} from "../nodes/post-model";
import {
  createToolsNode,
  type LiveShadowToolBoundaryForState,
} from "../nodes/tools";
import { awaitReplyNode } from "../nodes/await-reply";
import { createProjectionPreflightNode } from "../nodes/projection-preflight";
import { createOrdinaryContentAccessPreflightNode } from "../nodes/ordinary-content-access-preflight";
import {
  preflightProjectionShareCalls,
  preflightProtectedProjectionShareCalls,
} from "../tools/memory/projection-sharing";
import { modelOutputPreflightNode } from "../nodes/model-output-preflight";
import { EmptyTerminalResponseError } from "../graph/empty-terminal-response";
import { researchNoteDraftNodes } from "../tools/security/research-note-draft-nodes";
import type { ResearchNoteDraft } from "../tools/security/research-note-draft";
import type { ForegroundChatFundingSession } from "../runtime/foreground-chat-funding";
import type {
  ProtectedTaskGraphNodeName,
  ProtectedTaskNodeSettlementScope,
} from "../graph/protected-task-node-settlement-scope";
import { resolvePreparedMessageBudget } from "../utils/chat-model-invocation";
import {
  canRefreshJournal,
  foregroundContextProjectionFingerprint,
  preparedContextRefreshRequest,
  type ForegroundGraph,
} from "../graph/foreground-context-refresh";

function hasVisibleTerminalContent(content: unknown): boolean {
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    if (typeof block === "string") return block.trim().length > 0;
    if (!block || typeof block !== "object") return false;
    const record = block as Record<string, unknown>;
    const type = record["type"];
    if (type === "reasoning" || type === "redacted_thinking" || type === "thinking") {
      return false;
    }
    if (typeof record["text"] === "string") return record["text"].trim().length > 0;
    if (typeof record["content"] === "string") return record["content"].trim().length > 0;
    return type === "image" || type === "image_url" || type === "audio";
  });
}

function parseToolResult(content: unknown): Record<string, unknown> | null {
  if (typeof content !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/**
 * `react` and `skip` deliberately replace a visible assistant reply. Accept
 * that silence only for the immediately preceding, explicitly successful
 * tool result; malformed, failed, and unrelated results remain empty-response
 * failures.
 */
function successfulIntentionalSilenceResult(priorMessage: BaseMessage | undefined): boolean {
  if (
    !priorMessage || !ToolMessage.isInstance(priorMessage) ||
    priorMessage.additional_kwargs?.["nautilo_tool_status"] !== "success"
  ) {
    return false;
  }
  const result = parseToolResult(priorMessage.content);
  if (!result) return false;
  if (priorMessage.name === "react") return result["ok"] === true;
  if (priorMessage.name === "skip") {
    return result["skipped"] === true || result["recorded"] === true;
  }
  return false;
}

function followsSuccessfulIntentionalSilence(state: NautiloState): boolean {
  return successfulIntentionalSilenceResult(state.messages[state.messages.length - 2]);
}

/** @internal Exported for unit testing only. */
export function shouldContinue(
  state: NautiloState,
): "tools" | "pre_model" | "await_reply" | typeof END {
  if (state.approvedToolCalls && state.approvedToolCalls.length > 0) {
    return "tools";
  }
  if (
    state.modelRejectedToolCallIds?.length
    || state.projectionRejectedToolCallIds?.length
    || state.ordinaryContentAccessRejectedToolCallIds?.length
    || state.researchContinuationRequired
  ) return "pre_model";
  if (state.approvalDenied) {
    return "pre_model";
  }
  // (Task ) — a run with `awaitResponse` set parks on a human
  // reply instead of ending. The `await_reply` node raises `await_human_reply`
  // (persisted checkpoint); on resume it injects the reply + clears the flag.
  if (state.awaitResponse) {
    return "await_reply";
  }
  const terminalMessage = state.messages[state.messages.length - 1];
  if (
    terminalMessage && AIMessage.isInstance(terminalMessage) &&
    !hasVisibleTerminalContent(terminalMessage.content) &&
    !(
      !terminalMessage.tool_calls?.length &&
      followsSuccessfulIntentionalSilence(state)
    )
  ) {
    throw new EmptyTerminalResponseError();
  }
  return END;
}

/**
 * A tools-node invocation checkpoints exactly one completed call. Keep a
 * remaining approved batch on the tools lane so a later tool's interrupt
 * cannot replay an earlier completed call.
 *
 * @internal Exported for unit testing only.
 */
export function shouldContinueAfterTools(
  state: NautiloState,
): "tools" | "pre_model" | "browser_decision" | "foreground_context_refresh" | typeof END {
  if (state.approvedToolCalls?.length) return "tools";
  if (state.noProgressPendingCorrection || state.noProgressPendingStop || state.approvalDenied
    || state.modelRejectedToolCallIds?.length || state.projectionRejectedToolCallIds?.length
    || state.ordinaryContentAccessRejectedToolCallIds?.length) return "pre_model";
  // Complete admitted siblings first, then honor a successful skip anywhere
  // in this tool batch. Returning to the model can otherwise repeat skip
  // indefinitely. An older batch or a rejected hand-off cannot end this turn.
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const message = state.messages[index];
    if (SystemMessage.isInstance(message)) continue;
    if (!ToolMessage.isInstance(message)) break;
    if (message.name === "skip" && successfulIntentionalSilenceResult(message)) return END;
  }
  const decision = currentBrowserDecision(state);
  if (decision?.phase === "decide" || decision?.phase === "observe") return "browser_decision";
  if (
    state.foregroundContextRefreshEligible === true
    && state.foregroundContextRefresh?.status === "pending"
  ) return "foreground_context_refresh";
  return "pre_model";
}

interface CompiledGraph extends ForegroundGraph {
  // Input accepts Record for normal invocations and Command for resume
  invoke(input: unknown, config?: Record<string, unknown>): Promise<unknown>;
  stream(input: unknown, config?: Record<string, unknown>): Promise<AsyncIterable<unknown>>;
}

/** @internal Exported for focused routing tests. */
export function shouldContinueAfterPreModel(
  state: NautiloState,
): "agent" | "foreground_context_refresh" {
  const request = state.foregroundContextRefresh;
  return request?.status === "pending"
    && ((request.reason === "context_pressure" && state.foregroundContextRefreshEligible === true)
      || (request.reason === "journal_proof" && canRefreshJournal(state)))
    ? "foreground_context_refresh"
    : "agent";
}

/** @internal Exported for focused routing tests. */
export function shouldContinueAfterBrowserDecision(
  state: NautiloState,
): "model_output_preflight" | "browser_decision" | "foreground_context_refresh" | "pre_model" {
  const phase = currentBrowserDecision(state)?.phase;
  if (phase === "waiting") return "model_output_preflight";
  if (phase === "observe" || phase === "decide") return "browser_decision";
  if (
    state.foregroundContextRefreshEligible === true
    && state.foregroundContextRefresh?.status === "pending"
  ) return "foreground_context_refresh";
  return "pre_model";
}

/** A parked question resumes and persists its Human reply before refreshing. */
export function shouldContinueAfterAwaitReply(
  state: NautiloState,
): "foreground_context_refresh" | "pre_model" {
  return state.foregroundContextRefreshEligible === true
    && state.awaitResponse !== true
    && state.foregroundContextRefresh?.reason === "visible_assistant_text"
    && state.foregroundContextRefresh.status === "pending"
    ? "foreground_context_refresh"
    : "pre_model";
}

export async function visibleTextRefreshAfterAgent(
  state: NautiloState,
  update: Partial<NautiloState>,
): Promise<Partial<NautiloState>> {
  if (state.foregroundContextRefreshEligible !== true) return update;
  const messages = update.messages ?? state.messages;
  const response = messages[messages.length - 1];
  if (
    !response
    || !AIMessage.isInstance(response)
    || (!response.tool_calls?.length && state.awaitResponse !== true)
    || !hasVisibleTerminalContent(response.content)
  ) return update;
  const modelId = update.model ?? state.foregroundContextPreparedModelId ?? state.model ?? "";
  const maximumContextCharacters = modelId === state.foregroundContextPreparedModelId
    ? state.foregroundContextMaximumCharacters ?? 0
    : Math.max(
      0,
      await resolvePreparedMessageBudget(modelId)
        - (state.foregroundContextBoundToolTokens ?? 0)
        - (state.foregroundContextReservedMessageTokens ?? 0),
    ) * 4;
  return {
    ...update,
    foregroundContextRefresh: {
      kind: "foreground_context_refresh",
      reason: "visible_assistant_text",
      status: "pending",
      modelId,
      maximumContextCharacters,
      projectionFingerprint: foregroundContextProjectionFingerprint(
        messages,
        modelId,
        maximumContextCharacters,
      ),
    },
  };
}

export interface NautiloGraphDeps extends PostModelDeps {
  /** Trusted composition override for isolated execution-boundary tests. */
  readonly externalRoomPolicyDependencies?: Parameters<typeof externalRoomStateForExecution>[1];
  readonly delegatedLocalExecutionPortForState?: (state: NautiloState) => import("../runtime/local-execution-delegation").DelegatedLocalExecutionPort | undefined;
  readonly humanTerminalAdmissionPortForState?: (state: NautiloState) => import("../tools/terminal/admission").HumanTerminalAdmissionPort | undefined;
  readonly localExecutionHistoryPortForState?: (state: NautiloState) => import("../tools/local-execution/history").LocalExecutionHistoryPort | undefined;
  /** Request-local foreground funding authority; never persisted in graph state. */
  readonly foregroundChatFundingSession?: ForegroundChatFundingSession;
  readonly researchNoteDraft?: ResearchNoteDraft;
  readonly liveShadowToolBoundaryForState?:
    LiveShadowToolBoundaryForState;
  readonly protectedMemorySearchForState?: (
    state: NautiloState,
  ) => ProtectedAgentMemorySearchPort | undefined;
  readonly protectedMemoryRepositoryForState?: (
    state: NautiloState,
  ) => ProtectedAgentMemoryRepository | undefined;
  readonly protectedMemoryAccessPortForState?: (
    state: NautiloState,
  ) => ProtectedAgentMemoryAccessPort | undefined;
  readonly protectedMemoryProjectionPortForState?: (
    state: NautiloState,
  ) => ProtectedAgentMemoryProjectionPort | undefined;
  /** Protected Task only: retain every admitted node body through saver close. */
  readonly protectedTaskNodeSettlementScope?:
    ProtectedTaskNodeSettlementScope;
  /** Trusted execution-owner diagnostic policy; never restored from graph state. */
  readonly confidential?: true;
}

function withProtectedTaskNodeSettlement<Arguments extends unknown[], Result>(
  scope: ProtectedTaskNodeSettlementScope | undefined,
  name: ProtectedTaskGraphNodeName,
  node: (...args: Arguments) => Result,
): (...args: Arguments) => Result | Promise<Result> {
  if (scope === undefined) return node;
  return (...args: Arguments) => scope.run(name, () => node(...args));
}

export function createNautiloGraph(
  checkpointSaver?: BaseCheckpointSaver,
  policyResolver?: PolicyResolver | null,
  deps?: NautiloGraphDeps,
): CompiledGraph {
  const externalBoundary = (node: (state: NautiloState, config?: RunnableConfig) => Promise<Partial<NautiloState>> | Partial<NautiloState>) =>
    async (state: NautiloState, config?: RunnableConfig): Promise<Partial<NautiloState>> => {
      // Fresh Runtime admission derives this sticky marker from canonical Room state.
      // Ordinary pre-existing rooms cannot be converted to external rooms.
      const current = isExternalRoomState(state) ? await externalRoomStateForExecution(state, deps?.externalRoomPolicyDependencies) : state;
      const result = await node(current, config);
      return current === state ? result : { ...current, ...result };
    };
  const restoredFunding = getForegroundFundingSession();
  if (!deps?.foregroundChatFundingSession && restoredFunding) deps = { ...deps, foregroundChatFundingSession: restoredFunding };
  const withinFunding = <Args extends unknown[], Result>(run: (...args: Args) => Result) =>
    (...args: Args): Result => runWithCapabilityFundingSession(deps?.foregroundChatFundingSession?.capabilityFunding, () => {
      const models = deps?.foregroundChatFundingSession?.mindswapperModels;
      return models ? withMindSwapperModels(models, () => run(...args)) : run(...args);
    });
  const graphToolModelScope = <Args extends unknown[], Result>(run: (...args: Args) => Result) =>
    (...args: Args): Result => {
      const models = deps?.foregroundChatFundingSession?.mindswapperTaskModels;
      return models ? withMindSwapperModels(models, () => run(...args)) : run(...args);
    };
  const nodeSettlement = deps?.protectedTaskNodeSettlementScope;
  const postModelNode = createPostModelNode(policyResolver, deps);
  const graphProjectionPreflightNode = createProjectionPreflightNode(
    async (state, calls) => {
      const projection = deps?.protectedMemoryProjectionPortForState?.(state);
      return projection === undefined
        ? preflightProjectionShareCalls(state, calls)
        : preflightProtectedProjectionShareCalls(state, calls, projection);
    },
    {
      sanitizeProjectionToolArgs: true,
      ...(deps?.protectedMemoryAccessPortForState === undefined
        ? {}
        : {
          protectedMemoryAccessPortForState: state => {
            const port = deps.protectedMemoryAccessPortForState?.(state);
            return port?.restoreApproval === undefined ? undefined : port;
          },
        }),
    },
  );
  const recallRecordsPortForState = deps?.recallRecordsPortForState;
  const draftNodes = researchNoteDraftNodes({
    ...(deps?.researchNoteDraft ? { helper: deps.researchNoteDraft } : {}),
    prepare: (state, config) =>
    preModelNode(
      state,
      config,
      recallRecordsPortForState,
      undefined,
      deps?.fullEncryptionOnlyForState?.(state) === true,
      deps?.ordinaryContentAccessForState,
      deps?.foregroundChatFundingSession?.kind === "personal",
      deps?.foregroundChatFundingSession?.personalTaskControls === true,
      deps?.foregroundChatFundingSession?.runnableModelIds,
      deps?.foregroundChatFundingSession?.personalOnlyTaskModelIds,
    ),
    agent: (state, config, draft) =>
    agentNode(
      state,
      config,
      recallRecordsPortForState,
      deps?.fullEncryptionOnlyForState?.(state) === true,
      draft,
      deps?.ordinaryContentAccessForState,
      deps?.foregroundChatFundingSession,
      deps?.confidential,
    ),
  });
  const graphToolsNode = createToolsNode({
    ...(deps?.confidential === true ? { confidential: true } : {}),
    ...(deps?.delegatedLocalExecutionPortForState === undefined ? {} : { delegatedLocalExecutionPortForState: deps.delegatedLocalExecutionPortForState }),
    ...(deps?.localExecutionHistoryPortForState === undefined ? {} : { localExecutionHistoryPortForState: deps.localExecutionHistoryPortForState }),
    ...(deps?.humanTerminalAdmissionPortForState === undefined ? {} : { humanTerminalAdmissionPortForState: deps.humanTerminalAdmissionPortForState }),
    personalFunding: deps?.foregroundChatFundingSession?.kind === "personal",
    personalTaskControls: deps?.foregroundChatFundingSession?.personalTaskControls === true,
    ...(deps?.foregroundChatFundingSession?.runnableModelIds === undefined
      ? {}
      : { personalTaskRunnableModelIds: deps.foregroundChatFundingSession.runnableModelIds }),
    ...(deps?.foregroundChatFundingSession?.personalOnlyTaskModelIds === undefined
      ? {}
      : { personalOnlyTaskModelIds: deps.foregroundChatFundingSession.personalOnlyTaskModelIds }),
    ...(deps?.ordinaryContentAccessForState === undefined ? {} : { ordinaryContentAccessForState: deps.ordinaryContentAccessForState }),
    ...(recallRecordsPortForState === undefined ? {} : { recallRecordsPortForState }),
    ...(deps?.liveShadowToolBoundaryForState === undefined
      ? {}
      : {
        liveShadowToolBoundaryForState:
          deps.liveShadowToolBoundaryForState,
      }),
    ...(deps?.protectedMemorySearchForState === undefined
      ? {}
      : {
        protectedMemorySearchForState:
          deps.protectedMemorySearchForState,
      }),
    ...(deps?.protectedMemoryRepositoryForState === undefined
      ? {}
      : {
        protectedMemoryRepositoryForState:
          deps.protectedMemoryRepositoryForState,
      }),
    ...(deps?.protectedMemoryAccessPortForState === undefined
      ? {}
      : { protectedMemoryAccessPortForState: deps.protectedMemoryAccessPortForState }),
    ...(deps?.protectedMemoryProjectionPortForState === undefined
      ? {}
      : { protectedMemoryProjectionPortForState: deps.protectedMemoryProjectionPortForState }),
    ...(deps?.fullEncryptionOnlyForState === undefined
      ? {}
      : { fullEncryptionOnlyForState: deps.fullEncryptionOnlyForState }),
  });

  const graphPreModelNode = async (
    state: NautiloState,
    config: Parameters<typeof preModelNode>[1],
  ) => ({
      ...await draftNodes.prepare(state, config),
      foregroundFundingSnapshot: deps?.foregroundChatFundingSession?.admission ?? null,
      // Ordinary Genie reasoning suspends an unfinished fast segment. The evidence remains checkpointed.
      browserDecision: state.browserDecision ? { ...state.browserDecision, phase: "handoff" as const, pending: null } : null,
    });
  const browserDecisionNode = createBrowserDecisionNode(deps);
  const graphAgentNode = async (
    state: Parameters<typeof draftNodes.agent>[0],
    config: Parameters<typeof draftNodes.agent>[1],
  ): Promise<Partial<NautiloState>> => {
    let update: Partial<NautiloState>;
    try {
      update = await draftNodes.agent(state, config);
    } catch (error) {
      // The Journal can change after preparation, including while a tool
      // runs. End this segment without emitting an assistant message or
      // re-entering tools. Runtime rebuilds from the committed transcript.
      if (!(error instanceof ForegroundJournalAuthorityChangedError)
        || error.check === "scope" || !canRebuildForegroundJournal()
        || state.foregroundContextRefreshSource == null
        || !state.foregroundContextPreparedModelId
        || state.foregroundContextMaximumCharacters === undefined) throw error;
      config?.signal?.throwIfAborted();
      const refresh = preparedContextRefreshRequest(state, state.preparedMessages,
        state.foregroundContextPreparedModelId, state.foregroundContextMaximumCharacters, "journal_proof");
      if (!refresh) throw error;
      return { foregroundContextRefresh: refresh };
    }
    return visibleTextRefreshAfterAgent(state, update);
  };
  const ordinaryContentAccessPreflightNode =
    createOrdinaryContentAccessPreflightNode(
      deps?.ordinaryContentAccessForState,
      deps?.isPinEnrolled,
    );

  const workflow = new StateGraph(NautiloStateAnnotation)
    .addNode("pre_model", withProtectedTaskNodeSettlement(
      nodeSettlement,
      "pre_model",
      externalBoundary(withinFunding(graphPreModelNode)),
    ))
    .addNode("browser_decision", withProtectedTaskNodeSettlement(
      nodeSettlement,
      "browser_decision",
      externalBoundary(withinFunding(browserDecisionNode)),
    ))
    .addNode("agent", withProtectedTaskNodeSettlement(
      nodeSettlement,
      "agent",
      externalBoundary(withinFunding(graphAgentNode)),
    ))
    .addNode("model_output_preflight", withProtectedTaskNodeSettlement(
      nodeSettlement,
      "model_output_preflight",
      externalBoundary(modelOutputPreflightNode),
    ))
    .addNode("projection_preflight", withProtectedTaskNodeSettlement(
      nodeSettlement,
      "projection_preflight",
      externalBoundary((state) => isExternalRoomState(state) ? {} : graphProjectionPreflightNode(state)),
    ))
    .addNode("ordinary_content_access_preflight", withProtectedTaskNodeSettlement(
      nodeSettlement,
      "ordinary_content_access_preflight",
      externalBoundary((state) => isExternalRoomState(state) ? {} : ordinaryContentAccessPreflightNode(state)),
    ))
    .addNode("post_model", withProtectedTaskNodeSettlement(
      nodeSettlement,
      "post_model",
      externalBoundary(withinFunding(postModelNode)),
    ))
    .addNode("tools", withProtectedTaskNodeSettlement(
      nodeSettlement,
      "tools",
      externalBoundary((state, config) => isExternalRoomState(state)
        ? settleExternalRoomToolDenials(state, state.approvedToolCalls)
        : withinFunding(graphToolModelScope(graphToolsNode))(state, config)),
    ))
    .addNode("await_reply", withProtectedTaskNodeSettlement(
      nodeSettlement,
      "await_reply",
      externalBoundary(awaitReplyNode),
    ))
    .addNode("foreground_context_refresh", (state) => ({
      foregroundContextRefresh: state.foregroundContextRefresh == null
        ? null
        : { ...state.foregroundContextRefresh, status: "ready" as const },
    }))
    .setEntryPoint("pre_model")
    .addConditionalEdges("pre_model", shouldContinueAfterPreModel)
    .addConditionalEdges("agent", state =>
      canRefreshJournal(state)
      && state.foregroundContextRefresh?.reason === "journal_proof"
      && state.foregroundContextRefresh.status === "pending"
        ? "foreground_context_refresh" : "model_output_preflight")
    .addEdge("model_output_preflight", "projection_preflight")
    .addEdge("projection_preflight", "ordinary_content_access_preflight")
    .addEdge("ordinary_content_access_preflight", "post_model")
    .addConditionalEdges("post_model", shouldContinue)
    .addConditionalEdges("tools", shouldContinueAfterTools)
    .addEdge("foreground_context_refresh", END)
    .addConditionalEdges("browser_decision", shouldContinueAfterBrowserDecision)
    // on resume the await_reply node injects the human reply + clears
    // `awaitResponse`, then drives one more turn that reaches real END. (The
    // first-entry interrupt throws to suspend, so this edge is only traversed
    // post-resume.)
    .addConditionalEdges("await_reply", shouldContinueAfterAwaitReply);

  if (checkpointSaver) {
    return workflow.compile({ checkpointer: checkpointSaver }) as CompiledGraph;
  }

  return workflow.compile() as CompiledGraph;
}
