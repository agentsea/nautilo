import { externalRoomExecutionInput } from "./external-room-context";
import { createForegroundContextRebuilder, ForegroundContextReceipts } from "./foreground-context-refresh";
import { retainedImageAssistance, imageAssistanceHistory, imageAssistanceObservationMessages, attributeImageAssistance, failImageAssistance } from "./image-assistance";
import { foregroundHumanTerminalAdmissionPort } from "../conversation/human-terminal-admission";
import { foregroundLocalExecutionHistoryPort } from "../conversation/local-execution-history";
import { finishMemoryReviewTurn, memoryReviewAdmission, memoryReviewSourceIds, memoryReviewCompletionState } from "../memory-review/admission";
import type { ServerEvent, VerifiedOrdinaryOrigin } from "@nautilo/types";
import {
  StrictShadowEnforcementError,
  type ProtectedAgentMemoryRepository,
  type StrictShadowEnforcementPolicy,
} from "@nautilo/lattice-bridge";
import { AIMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import {
  buildForegroundUserHumanMessage,
  hasContentPrivateModelDiagnostics,
  createNautiloGraph,
  streamForegroundGraph,
  iterateWithForegroundJournalReceipts,
  defaultPostModelDeps,
  selectPromptBriefMemories,
  stagePromptBriefMemoryStructuralPage,
  loadPromptBriefMemoryOrdinarySelections,
  commitPromptBriefMemoryOverflow,
  getAgentExecutionConfigById,
  getAgentDisplayNameById,
  hydrateForegroundAgentModelCatalog,
  withMindSwapperModels,
  loadForegroundModelControlSnapshot,
  foregroundModelControlPlanFromSnapshot,
  collectPendingInterruptEvents,
  createProtectedTaskAdditionalAuthorityResumeMapV1,
  interruptValueToServerEvent,
  maybeSummarizeImagesWithVisionFallback,
  modelSupportsAgentInput,
  imageAssistanceContext,
  imageAssistanceInputDigest,
  type ImageAssistanceResult,
  postTurnFallbackContextForTurn,
  postTurnFallbackContextForTurnByKey,
  shouldSuppressFallbackEmission,
  clearAgentTurnContext,
  buildRuntimeCapabilityTokens,
  getRelayRegistry,
  getOrCreateAgentTurnContextByKey,
  getAgentTurnContextByKey,
  reportModelAttemptProgressByKey,
  getAgentTurnContext,
  resolveEnabledBodies,
  turnContextKey,
  seedAgentRedirectDepthByKey,
  consumeAgentRedirectRequestByKey,
  clearAgentTurnContextByKey,
  resolveGraphExecutionPolicy,
  GraphExecutionMetrics,
  toGraphBudgetOutcome,
  type NautiloGraphDeps,
  protectedTaskInterruptCoordinates,
  parseTaskReportBackContinuation,
  classifyModelStreamProgress,
  modelAttemptIdFromStreamEvent,
  bindModelInputExposure,
  readModelInputExposure,
  readCurrentOrdinaryTranscriptExposureRows,
  iterateWithAuthoredModelInputExposure,
  type ModelInputExposure,
} from "@nautilo/agent";

// Re-export so existing importers (notably the runtime's own unit
// tests) keep their import path stable after relocated the
// helper into `@nautilo/agent`.
export { interruptValueToServerEvent };
import { debug, log, warn } from "@nautilo/logger";
import { classifyTurnKind, type TurnKind } from "./turn-kind";
import { resolveForegroundHistoryMessages } from "../context/foreground-history";
export { resolveForegroundHistoryMessages } from "../context/foreground-history";
import {
  currentOrdinaryHumanModelExposure,
  projectNeutralCurrentHumanMessageExposure,
} from
  "../context/ordinary-source-model-exposure";
import {
  buildProtectedRoomHybridContext,
} from "../context/build-transcript-context";
import type { MemoryAccessEnvelope, RoomParticipant } from "@nautilo/trust";
import { hasTaskRuntimeTemporarySigner } from "@nautilo/lattice-crypto";
import {
  envelopeReadableNamespaces,
  getRoomWithAccess,
  getPolicyResolver,
  isScopeMemoryEnvelope,
} from "@nautilo/trust";
import { eventBus } from "../event-bus";
import {
  notifyRedirectCompletion,
  type RedirectRequestView,
} from "../agent-redirect";
import { TokenBatcher, ToolCallTracker } from "../utils/token-batcher";
import {
  AgentProgressHeartbeat,
  noteAgentProgressFromStreamEvent,
} from "../utils/agent-progress-heartbeat";
import { persistMessages, sanitizeMessageForTranscript } from "./persist-messages";
import { SentenceDetector, type SentenceDetectorConfig } from "../utils/sentence-detector";
import { bindVoiceTurnLifecycle } from "../utils/voice-turn-lifecycle";
import { parseMultimodalImagesFromJobInput } from "./multimodal-job-input";
import {
  parseActiveMiniAppInput,
  parseArtifactRefsInput,
  parseFocusedResourcesInput,
  parseTrustedLiveMiniAppSessionInput,
} from "../lane-coalescer";
import {
  checkpointSaverForConversationExecution,
  type ProtectedConversationExecutorTurnScope,
  type ProtectedConversationExecutionServices,
} from "../conversation/conversation-execution-services";
import {
  disposeProtectedCheckpointSaver,
} from "../conversation/protected-checkpoint-saver-disposal";
import { foregroundRecordRecallPortForState } from "../reflection/foreground-record-recall";
import { foregroundRecordContextPortForRoom } from "../reflection/foreground-record-context";
import { admitFreshComputerUseRoot } from "./computer-use-root-admission";
import {
  enforceLiveShadowForegroundHistoryBoundary,
  getCurrentLiveShadowTurnContext,
  getCurrentProtectedTaskWakeForegroundContext,
  protectLiveShadowForegroundMemories,
  protectLiveShadowForegroundRecordContext,
  protectLiveShadowForegroundRecordRecall,
} from
  "../conversation/live-shadow-turn-context";
import {
  getCurrentProtectedTaskWakeExecutionCustody,
  protectedTaskWakeCheckpointThreadId,
} from "../tasks/protected-task-wake-foreground-context";
import { protectedTaskWakeParked } from
  "../tasks/protected-task-wake-execution-candidate";
import { sealProtectedTaskWakeCheckpointManifest } from
  "../tasks/protected-task-wake-checkpoint-manifest";
import { prepareForegroundEncryptedContext } from
  "../conversation/foreground-context-preparation";
import { stageProtectedPromptMemoryBrief } from
  "../conversation/protected-prompt-memory-staging";
import { createLiveShadowAgentRuntimeTurn } from
  "../conversation/live-shadow-agent-runtime";
import {
  createLiveShadowCheckpointSaver,
  requiresEncryptedForegroundCheckpoint,
} from
  "../conversation/live-shadow-checkpoint-saver";
import {
  filterDurableOnlyLiveShadowEvents,
  protectLiveShadowAssistantToken,
  publishLiveShadowRuntimeMessages,
} from "../conversation/live-shadow-agent-runtime-events";
import type { LiveShadowAgentRuntimeTurn } from
  "../conversation/live-shadow-agent-runtime";
import type {
  LiveShadowAgentTurnSession,
} from "@nautilo/lattice-bridge/server";
import {
  foregroundProfileSoulFingerprint,
  foregroundMemoryBriefExposure,
  loadForegroundAuthoredContext,
} from
  "./foreground-authored-context";
import { reflectionMessageSourceFingerprint } from
  "../reflection/canonical-room-sources";
import { getCurrentAcceptedInvocationAuthority } from "../job-manager";
import { getCurrentExternalRoomExecution } from "../external-room-execution";
import { formatExternalMessageForModel } from "../conductor/external-message-attribution";
import { openTaskWakeFundingSessionForInvocation } from "../task-funding-port";
import {
  assertProtectedTaskWakeForegroundJobInput,
  type ProtectedTaskWakeForegroundSource,
} from
  "../tasks/protected-task-wake-foreground-context";
import {
  assertForegroundChatFundingWorkloadSupported,
  ForegroundChatFundingAuthorityError,
  openConnectedWebOperationWakeFundingSessionForInvocation,
  openExternalRoomFundingSession,
  openForegroundChatFundingSessionForInvocation,
  openImageAssistanceForInvocation,
  resolveAdmittedForegroundModelId,
  resolveDefaultFundedForegroundModelId,
} from "../foreground-chat-funding-port";

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === "string");
}

/**
 * Resolve the protected mutation repository once for a normal foreground
 * Namespace turn. Plaintext, scope, task and fork paths remain unchanged.
 */
export async function resolveForegroundProtectedMemoryRepository(
  input: Readonly<{
    envelope: MemoryAccessEnvelope | null;
    session: Pick<
      LiveShadowAgentTurnSession,
      "createForegroundMemoryRepository"
    > | null | undefined;
    policy: StrictShadowEnforcementPolicy | undefined;
    normalForeground: boolean;
  }>,
): Promise<ProtectedAgentMemoryRepository | undefined> {
  if (
    !input.normalForeground
    || input.envelope === null
    || isScopeMemoryEnvelope(input.envelope)
    || input.policy?.mode === "plaintext_only"
    || input.policy === undefined
    || input.session === null
    || input.session === undefined
  ) return undefined;
  if (input.session.createForegroundMemoryRepository === undefined) {
    if (input.policy.mode === "shadow_encryption"
      && input.policy.shadowBehavior === "fallback") return undefined;
    throw new StrictShadowEnforcementError({
      boundaryId: "memory.write.foreground_agent",
      family: "memory",
      operation: "mutation_tools",
      actorClass: "agent",
      state: "unsupported",
      reason: "unsupported_operation",
      retryable: false,
      policyRevision: input.policy.revision,
    });
  }
  return input.session.createForegroundMemoryRepository(input.envelope);
}

/** Shared fresh/resumed foreground composition; all custody stays invocation-local. */
export async function resolveForegroundProtectedMemoryGraphDeps(input: Readonly<{
  envelope: MemoryAccessEnvelope | null;
  session: Pick<LiveShadowAgentTurnSession, "createForegroundMemoryRepository"
    | "createForegroundMemoryAccessPort" | "createForegroundMemoryProjectionPort"> | null | undefined;
  policy: StrictShadowEnforcementPolicy | undefined;
  normalForeground: boolean;
}>): Promise<NautiloGraphDeps> {
  // Wake result text enters the foreground graph under invocation-local custody.
  // Keep diagnostic redaction out of serialized state and ordinary foreground turns.
  const confidentialDeps = getCurrentProtectedTaskWakeForegroundContext() === undefined
    ? {} : { confidential: true as const };
  const repository = await resolveForegroundProtectedMemoryRepository(input);
  const envelope = input.envelope;
  const fullEncryptionOnlyForState = () => input.policy?.mode === "encrypted_only";
  if (repository === undefined || envelope === null || isScopeMemoryEnvelope(envelope)) {
    return { fullEncryptionOnlyForState, ...confidentialDeps };
  }
  const access = await input.session?.createForegroundMemoryAccessPort?.(envelope);
  const projection = await input.session?.createForegroundMemoryProjectionPort?.(envelope);
  const assertInvocation = (state: Parameters<NonNullable<NautiloGraphDeps["protectedMemoryRepositoryForState"]>>[0]) => {
    const current = state.memoryAccessEnvelope;
    const sameNamespaces = (left: readonly string[], right: readonly string[]) =>
      JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
    const eligible = !state.taskRun && !state.subagentRun && state.userId === envelope.ownerId
    && state.memoryAccessEnvelope?.actorId === envelope.actorId
    && state.memoryAccessEnvelope?.agentId === envelope.agentId
    && state.memoryAccessEnvelope?.roomId === envelope.roomId
    && current !== null && current !== undefined && !isScopeMemoryEnvelope(current)
    && sameNamespaces(current.readableNamespaces, envelope.readableNamespaces)
    && sameNamespaces(current.mutableNamespaces, envelope.mutableNamespaces)
    && sameNamespaces(current.writableNamespaces, envelope.writableNamespaces);
    if (!eligible) throw new TypeError("Foreground Memory invocation authority changed");
  };
  return {
    fullEncryptionOnlyForState,
    ...confidentialDeps,
    protectedMemoryRepositoryForState: (state) => { assertInvocation(state); return repository; },
    ...(access === undefined ? {} : {
      protectedMemoryAccessPortForState: (state: Parameters<typeof assertInvocation>[0]) => { assertInvocation(state); return access; },
    }),
    ...(projection === undefined ? {} : {
      protectedMemoryProjectionPortForState: (state: Parameters<typeof assertInvocation>[0]) => { assertInvocation(state); return projection; },
    }),
  };
}

/** Server-authored continuation metadata, never inferred from message text. */
function connectedWebSupervisionMetadata(input: Readonly<Record<string, unknown>>) {
  const metadata = input["metadata"] as Record<string, unknown> | undefined;
  if (metadata?.["originatedBy"] !== "connected_web_operation"
    || typeof metadata["operationId"] !== "string" || !metadata["operationId"]
    || !Number.isSafeInteger(metadata["controlEpoch"]) || Number(metadata["controlEpoch"]) < 1) return undefined;
  return { originatedBy: "connected_web_operation", operationId: metadata["operationId"], controlEpoch: metadata["controlEpoch"] };
}

export function freshForegroundActivationState(input: Record<string, unknown>): {
  subagentDepth: 0;
  subagentRun: false;
  taskRun: false;
  trustedExecutionEntrypoint: "foreground.main" | "foreground.task_report_back" | null;
  suppressToolLifecycleEvents: boolean;
  modelFallbackMode: "agent_chain";
  researchContextRecovery: null;
  researchContextPageBytes: null;
  researchContinuationRequired: false;
} {
  return {
    subagentDepth: 0,
    subagentRun: false,
    taskRun: false,
    // Persisting a group-Room Human message before routing is a storage detail,
    // not an authority downgrade. A directly addressed Agent (mention, reply,
    // or UI choice) remains the Human's foreground turn and may retain its
    // verified Desktop return binding. Inferred/magic-router wakes still fail
    // closed and cannot borrow that authority. Direct agent-mediated sends
    // carry the same server-authored causal Human id.
    trustedExecutionEntrypoint: connectedWebSupervisionMetadata(input) !== undefined ? null :
      (input["metadata"] as Record<string, unknown> | undefined)?.["originatedBy"] === "task"
        ? "foreground.task_report_back"
        : typeof input["causalHumanUserId"] === "string"
      && input["causalHumanUserId"].length > 0
      && (
        input["humanAlreadyPersisted"] !== true
        || input["explicitlySelected"] === true
      )
        ? "foreground.main"
        : null,
    suppressToolLifecycleEvents: connectedWebSupervisionMetadata(input) !== undefined || input["suppressToolLifecycleEvents"] === true,
    modelFallbackMode: "agent_chain",
    researchContextRecovery: null,
    researchContextPageBytes: null,
    researchContinuationRequired: false,
  };
}

export function freshProtectedTaskWakeForegroundActivationState():
  ReturnType<typeof freshForegroundActivationState> {
  return {
    ...freshForegroundActivationState({}),
    trustedExecutionEntrypoint: "foreground.task_report_back",
    suppressToolLifecycleEvents: true,
  };
}

/** Certified Task signers publish only through the retained V5 durable proof. */
function certifiedTaskWakeUsesDurableOnlyOutput(
  source: ProtectedTaskWakeForegroundSource | undefined,
): boolean {
  return source !== undefined
    && hasTaskRuntimeTemporarySigner(source.evidence);
}

/** A wake contributes no Human message and never puts result bytes in System. */
export function protectedTaskWakeForegroundMessages(
  source: ProtectedTaskWakeForegroundSource,
): BaseMessage[] {
  return [
    ...(source.resultMessagePublished
      ? []
      : [new AIMessage({
        id: `task-result:${source.evidence.invocation.operationId}`,
        content: source.result.resultText ?? source.result.lastError!,
      })]),
    new SystemMessage({
      content: "Continue the Room conversation using the authenticated Task outcome. Do not restart the Task.",
      additional_kwargs: { nautilo_task_wake_continuation: true },
    }),
  ];
}

/** Only explicitly admitted native foreground executions may rebuild context. */
export function foregroundContextRefreshEligibleForActivation(input: Readonly<{
  roomId: unknown;
  agentId: unknown;
  trustedExecutionEntrypoint: unknown;
  supervisionActive?: boolean;
}>): boolean {
  const admittedEntrypoint =
    input.trustedExecutionEntrypoint === "foreground.main"
    || input.trustedExecutionEntrypoint === "foreground.fork"
    || input.trustedExecutionEntrypoint === "foreground.task_report_back";
  return typeof input.roomId === "string"
    && input.roomId.length > 0
    && typeof input.agentId === "string"
    && input.agentId.length > 0
    && input.supervisionActive !== true
    && admittedEntrypoint;
}

/** A persisted Human request routed to a Genie already reads Room history.
 * Keep its original boundary for revalidation without granting direct-Human
 * execution provenance, Desktop bindings or general context refresh. */
export function routedRoomJournalEligible(input: Readonly<Record<string, unknown>>): boolean {
  const trigger = input["currentMessageId"];
  return input["humanAlreadyPersisted"] === true && input["explicitlySelected"] === false
    && typeof input["causalHumanUserId"] === "string" && input["causalHumanUserId"].length > 0
    && typeof trigger === "number" && Number.isSafeInteger(trigger) && trigger > 0
    && freshForegroundRecordContextEligible(input);
}

/** Wave 9 initial context is conversational Room-only, including group wakes. */
export function freshForegroundRecordContextEligible(
  input: Readonly<Record<string, unknown>>,
): boolean {
  const metadata = input["metadata"] as Readonly<Record<string, unknown>> | undefined;
  return typeof input["roomId"] === "string"
    && input["roomId"].length > 0
    && input["taskRun"] !== true
    && input["subagentRun"] !== true
    && metadata?.["originatedBy"] !== "task"
    && metadata?.["originatedBy"] !== "connected_web_operation"
    && typeof input["scopeId"] !== "string";
}

/**
 * Fresh foreground turns must overwrite these ephemeral checkpoint channels.
 * Resume handlers do not call this executor, so their checkpoint state remains
 * intact while a missing/invalid fresh-turn payload deliberately clears it.
 */
export function freshForegroundTurnScopedGraphContext(input: Record<string, unknown>) {
  return {
    activeMiniApp: parseActiveMiniAppInput(input["activeMiniApp"]),
    liveMiniAppSession: parseTrustedLiveMiniAppSessionInput(input["liveMiniAppSession"]),
    artifactRefs: parseArtifactRefsInput(input["artifactRefs"]),
    focusedResources: parseFocusedResourcesInput(input["focusedResources"]),
  };
}

/**
 * Strict boundary parser shared by main and fork foreground executors.
 * A job input is not itself authority: only this complete server-authored
 * ordinary-origin shape may reach graph state and host admission.
 */
export function parseVerifiedOrdinaryOrigin(value: unknown): VerifiedOrdinaryOrigin | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const origin = value as Record<string, unknown>;
  if (origin["kind"] === "local_electron") {
    if (
      typeof origin["userId"] !== "string" ||
      typeof origin["actorId"] !== "string" ||
      typeof origin["relayId"] !== "string" ||
      typeof origin["desktopSessionId"] !== "string" ||
      typeof origin["pairingGeneration"] !== "string" ||
      typeof origin["requestId"] !== "string"
    ) return null;
    return origin as unknown as VerifiedOrdinaryOrigin;
  }
  if (
    origin["kind"] !== "paired_mobile" ||
    typeof origin["serverInstanceId"] !== "string" ||
    !Number.isInteger(origin["serverBindingGeneration"]) ||
    typeof origin["userId"] !== "string" ||
    typeof origin["actorId"] !== "string" ||
    typeof origin["controllerInstallationId"] !== "string" ||
    !Number.isInteger(origin["installationGeneration"]) ||
    typeof origin["requestId"] !== "string"
  ) return null;
  return origin as unknown as VerifiedOrdinaryOrigin;
}

/**
 * Compatibility seam for the redirect tests. Runtime no longer calls this:
 * the Agent-owned supervisor makes the no-splice/fallback decision from the
 * same turn-context visibility fact before it cancels an attempt.
 */
export function shouldGraphAbortOnStreamTimeout(turnId: string | undefined): boolean {
  if (!turnId?.trim()) return false;
  return getAgentTurnContext(turnId)?.assistantVisibleOutput === true;
}

/** key-explicit variant for the per-agent slot. */
export function shouldGraphAbortOnStreamTimeoutByKey(key: string | undefined): boolean {
  const k = key?.trim();
  if (!k) return false;
  return getAgentTurnContextByKey(k)?.assistantVisibleOutput === true;
}

/** key-explicit variant for the per-agent slot. */
function markAssistantVisibleOutputForTurnByKey(key: string | undefined): void {
  const k = key?.trim();
  if (!k) return;
  getOrCreateAgentTurnContextByKey(k).assistantVisibleOutput = true;
}

/** Canonical visible text for external replies; unsupported content never becomes a partial publication. */
export function externalRoomFinalReplyText(message: unknown): string | null {
  if (!message || !AIMessage.isInstance(message) || message.tool_calls?.length) return null;
  let text: string;
  if (typeof message.content === "string") text = message.content;
  else if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const block of message.content) {
      if (!block || typeof block !== "object" || Array.isArray(block)) return null;
      if (block.type === "reasoning" || block.type === "thinking" || block.type === "redacted_thinking") continue;
      if (block.type !== "text" || typeof block["text"] !== "string") return null;
      parts.push(block["text"]);
    }
    text = parts.join("");
  } else return null;
  return text.trim() ? text : null;
}

/** Match the completed checkpoint to this invocation's harvested assistant reply before publication. */
export function confirmedExternalRoomFinalReply(input: {
  checkpoint: unknown;
  reference: { turnId: string; agentId: string };
  candidate: BaseMessage | null;
  signal: AbortSignal;
}): string {
  const checkpoint = input.checkpoint as { values?: Record<string, unknown> } | undefined;
  const values = checkpoint?.values;
  const messages = values?.["messages"];
  const finalText = externalRoomFinalReplyText(Array.isArray(messages) ? messages.at(-1) : undefined);
  const candidateText = externalRoomFinalReplyText(input.candidate);
  if (memoryReviewCompletionState(checkpoint) !== "completed"
    || values?.["turnId"] !== input.reference.turnId || values?.["agentId"] !== input.reference.agentId
    || candidateText === null || finalText === null || finalText !== candidateText) {
    throw new Error("external_room_final_reply_unavailable");
  }
  input.signal.throwIfAborted();
  return finalText;
}

/**
 * consume the recorded redirect request exactly once on the
 * executor SUCCESS path and notify the runtime-internal completion hook. The
 * request is consumed BEFORE turn-context cleanup ({@link clearAgentTurnContext})
 * so the single-consumption CAS cannot race cleanup. The hook is invoked
 * in-memory (never on the room `eventBus`). The tool's raw internal reason is
 * discarded here and never crosses into runtime. On a no-request success the hook is notified with
 * `completed_no_request` so the server can clean its pending context.
 */
async function finalizeSourceRedirectOnSuccess(
  turnContextId: string,
  humanTurnId: string,
  sourceAgentId: string,
): Promise<void> {
  if (!turnContextId.trim() || !humanTurnId.trim() || !sourceAgentId.trim()) return;
  const sourceAssistantVisibleOutput =
    getAgentTurnContextByKey(turnContextId)?.assistantVisibleOutput === true;
  const request = consumeAgentRedirectRequestByKey(turnContextId);
  if (request) {
    const view: RedirectRequestView = {
      targetHandle: request.targetHandle,
      depth: 1,
    };
    await notifyRedirectCompletion({
      kind: "fulfilled",
      turnContextId,
      humanTurnId,
      sourceAgentId,
      request: view,
      sourceAssistantVisibleOutput,
    });
  } else {
    await notifyRedirectCompletion({
      kind: "completed_no_request",
      turnContextId,
      humanTurnId,
      sourceAgentId,
    });
  }
}

/**
 * notify the completion hook of a non-success terminal
 * (error / abort) so the server can clean its pending redirect context. The
 * recorded request is NOT consumed (an errored/aborted source does not
 * enqueue a target); it is dropped with the turn-context cleanup.
 */
async function finalizeSourceRedirectOnTerminal(
  kind: "error" | "aborted",
  turnContextId: string,
  humanTurnId: string,
  sourceAgentId: string,
): Promise<void> {
  if (!turnContextId.trim() || !humanTurnId.trim() || !sourceAgentId.trim()) return;
  await notifyRedirectCompletion({
    kind,
    turnContextId,
    humanTurnId,
    sourceAgentId,
  });
}

function messageTokensEventHasVisibleContent(event: ServerEvent): boolean {
  return event.type === "message.tokens"
    && "content" in event
    && typeof event.content === "string"
    && event.content.length > 0;
}

/**
 * LangGraph executor for the Job class. Replaces echo/slow-task stubs.
 * Wraps graph.streamEvents and yields ServerEvents through the event bus.
 */
export async function* langgraphExecutor(...args: Parameters<typeof runLanggraphExecutor>): AsyncGenerator<ServerEvent> {
  yield* iterateWithForegroundJournalReceipts(runLanggraphExecutor(...args));
}

async function* runLanggraphExecutor(
  input: Record<string, unknown>,
  _jobId: string,
  laneKey: string | null,
  signal: AbortSignal,
  protectedServices?: ProtectedConversationExecutionServices,
  protectedTurn?: ProtectedConversationExecutorTurnScope,
): AsyncGenerator<ServerEvent> {
  if ((protectedServices === undefined) !== (protectedTurn === undefined)) {
    throw new TypeError(
      "Protected conversation services and authorized turn scope must be supplied together",
    );
  }
  const externalTurn = getCurrentExternalRoomExecution();
  let externalFinalMessage: AIMessage | null = null;
  const externalExecution = await externalRoomExecutionInput(input);
  input = externalExecution.input;
  const externalContext = externalExecution.externalContext;
  const taskWake = getCurrentProtectedTaskWakeForegroundContext();
  if (taskWake !== undefined) {
    if (externalTurn !== undefined || externalContext
      || protectedServices !== undefined || protectedTurn !== undefined) {
      throw new TypeError("Protected Task wake cannot borrow a Human turn scope");
    }
    assertProtectedTaskWakeForegroundJobInput({
      source: taskWake,
      jobInput: input,
      jobId: _jobId,
      laneKey,
    });
  }
  const durableOnlyTaskWakeOutput =
    certifiedTaskWakeUsesDurableOnlyOutput(taskWake);
  const ownerId = taskWake?.scheduling.requestorId
    ?? (typeof input["ownerId"] === "string" ? input["ownerId"] : "");
  const transcriptOwnerId =
    taskWake?.scheduling.sessionOwnerId
    ?? (typeof input["transcriptOwnerId"] === "string" && input["transcriptOwnerId"]
      ? input["transcriptOwnerId"]
      : ownerId);
  const message = taskWake === undefined && typeof input["message"] === "string"
    ? input["message"] : "";
  const attachmentTextBlocks = parseStringArray(input["attachmentTextBlocks"]);
  const multimodalImages = parseMultimodalImagesFromJobInput(input["multimodalImages"]);
  // retained attachment ids to link to this turn's human row (stamped in
  // persistMessages once the human fingerprint is known).
  const retainedAttachmentIds = parseStringArray(input["retainedAttachmentIds"]);
  const threadId = taskWake?.scheduling.graphThreadId
    ?? (typeof input["threadId"] === "string" ? input["threadId"] : (laneKey ?? "default"));
  const checkpointThreadId = taskWake === undefined
    ? threadId
    : protectedTaskWakeCheckpointThreadId(taskWake.scheduling.jobId);
  const effectiveLaneKey = taskWake?.scheduling.laneKey ?? laneKey ?? "app:default";
  const memoryAccessEnvelope = taskWake?.memoryAccessEnvelope
    ?? (input["memoryAccessEnvelope"] as MemoryAccessEnvelope | undefined) ?? null;
  const actorRole = taskWake?.actorRole
    ?? (typeof input["actorRole"] === "string" ? input["actorRole"] : "owner");
  // agentId flows through every turn. The caller (chat
  // route) populates it from the envelope, which got it from
  // resolveContext. Background jobs / older callers that don't thread
  // it explicitly must now also stamp it — fail loudly here rather
  // than silently borrowing the bootstrap default (which routed every
  // anonymous job to the first claimer's agent).
  const agentIdFromInput =
    typeof input["agentId"] === "string" && input["agentId"]
      ? input["agentId"]
      : "";
  const agentId = taskWake?.scheduling.agentId
    ?? (agentIdFromInput || memoryAccessEnvelope?.agentId || "");
  if (!agentId) {
    throw new Error(
      "langgraph-executor: agentId required (input.agentId or memoryAccessEnvelope.agentId)",
    );
  }

  // room routing identity (room:<uuid> laneKey separately is
  // captured above in effectiveLaneKey). roomId is carried into state
  // for pre_model / memory store. Defensive fallbacks for background
  // jobs and older test fixtures that don't thread room context.
  const roomId = taskWake?.scheduling.roomId
    ?? ((typeof input["roomId"] === "string" && input["roomId"])
      ? input["roomId"]
      : memoryAccessEnvelope?.roomId ?? "");
  // the server supplies the canonical child Room id on Subthread
  // wakes. Keep it separate from `roomId` so plain room turns cannot
  // accidentally participate in a parent root summary.
  const subthreadRoomId =
    taskWake?.subthread !== null && taskWake?.subthread !== undefined
      ? taskWake.scheduling.roomId
      : typeof input["subthreadRoomId"] === "string" && input["subthreadRoomId"]
      ? input["subthreadRoomId"]
      : "";
  const roomRoster: RoomParticipant[] = taskWake !== undefined
    ? [...taskWake.roomRoster]
    : (Array.isArray(input["roomRoster"])
      ? (input["roomRoster"] as RoomParticipant[])
      : []);

  // PR B — populate turnId on graph state so the checkpoint
  // carries it across HTTP-request boundaries. Resume handlers
  // (`/api/auth/approval-reply`, `/api/auth/identity-challenge`,
  // `/api/auth/prove-and-resume`) read it back via graph.getState
  // and re-bind via `runWithTurn(state.turnId, ...)`, so the
  // whole multi-request turn grep-correlates on a single id.
  // Empty default = legacy/background callers that didn't thread
  // one in; logger's ALS prefix degrades to no-prefix cleanly.
  const turnId = taskWake?.evidence.invocation.operationId
    ?? (typeof input["turnId"] === "string" ? input["turnId"] : "");
  const causalHumanUserId = taskWake !== undefined
    ? null
    : typeof input["causalHumanUserId"] === "string" && input["causalHumanUserId"]
      ? input["causalHumanUserId"]
      : null;
  const mentionedHumanUserIds = parseStringArray(input["mentionedHumanUserIds"]);
  const mentionEveryone = input["mentionEveryone"] === true;

  // per-agent execution context isolation. Group multi-wake
  // jobs share the human `turnId`; keying skip / redirect / visible-output /
  // depth state by it alone would let one bot's `skip` suppress another's
  // fallback. Derive a per-agent `turnContextId` from `humanTurnId + agentId`
  // and thread it explicitly through tool-factory and stream contexts so
  // every turn-context helper resolves to a per-bot slot. The human
  // transcript/event fingerprint stays the original `turnId`.
  const turnContextId =
    turnId && agentId ? turnContextKey(turnId, agentId) : turnId;
  // target depth is seeded only when the executor actually
  // starts. This avoids leaking a seeded context when a queued target is
  // cancelled before execution, while still preceding graph/model/tool work.
  if (input["redirectDepth"] === 1 && turnContextId) {
    seedAgentRedirectDepthByKey(turnContextId);
  }

  // the Human directly addressed this Agent by mention, reply, or
  // UI choice. Carried onto graph state so pre_model/agent withhold `skip`,
  // inject the selection steering prompt, and retain foreground authority.
  const supervisionMetadata = connectedWebSupervisionMetadata(input);
  const explicitlySelected = supervisionMetadata === undefined && input["explicitlySelected"] === true;

  // two-path API. Paths came pre-validated from the
  // chat route (absolute-only, control-chars rejected, system-path
  // blocklist applied). `null` in the input means "client didn't
  // provide / no folder open" — we coerce to empty-string here so
  // the graph state's default matches and pre-model's block-omission
  // logic reads cleanly. Background jobs and legacy tests that don't
  // thread these fields get the same empty defaults.
  const currentFolder = typeof input["currentFolder"] === "string" ? input["currentFolder"] : "";
  const currentFolderRelayId = typeof input["currentFolderRelayId"] === "string" ? input["currentFolderRelayId"] : "";
  const workspacePath = typeof input["workspacePath"] === "string" ? input["workspacePath"] : "";
  const autoApprove = input["autoApprove"] === true;
  // in-focus artifacts and their resolved manifest are
  // turn-scoped alongside mini-app context, so fresh graph input always carries
  // their normalized values, including empty arrays.
  const {
    activeMiniApp,
    liveMiniAppSession,
    artifactRefs,
    focusedResources,
  } = freshForegroundTurnScopedGraphContext(input);
  // time-awareness context resolved at chat ingress. `userTimezone`
  // is always a valid IANA name (server resolves request ?? stored ?? "UTC");
  // background/legacy callers that omit it get the "UTC" default. The reducer
  // default for `previousUserMessageAt` is null (first-message fallback).
  const userTimezone =
    typeof input["userTimezone"] === "string" && input["userTimezone"].length > 0
      ? input["userTimezone"]
      : "UTC";
  const previousUserMessageAt =
    typeof input["previousUserMessageAt"] === "string" ? input["previousUserMessageAt"] : null;
  const securityAuditIp = typeof input["securityAuditIp"] === "string" ? input["securityAuditIp"] : "";
  const securityAuditUserAgent =
    typeof input["securityAuditUserAgent"] === "string" ? input["securityAuditUserAgent"] : "";
  const securityAuditClientMeta =
    securityAuditIp.length > 0
      ? {
          ip: securityAuditIp,
          ...(securityAuditUserAgent.length > 0
            ? { userAgent: securityAuditUserAgent }
            : {}),
        }
      : null;
  const verifiedOrdinaryOrigin = parseVerifiedOrdinaryOrigin(
    input["verifiedOrdinaryOrigin"],
  );

  const replyToRaw = input["replyToMessageId"];
  const replyToMessageId =
    typeof replyToRaw === "number" && Number.isInteger(replyToRaw) && replyToRaw > 0
      ? replyToRaw
      : undefined;

  const hasPayload =
    message.trim().length > 0 ||
    attachmentTextBlocks.some((s) => s.trim().length > 0) ||
    multimodalImages.length > 0;

  if (!hasPayload && taskWake === undefined) {
    throw new Error("Empty message");
  }

  const policyResolver = getPolicyResolver();
  // one shared graph execution policy seam. The recursion ceiling
  // is resolved here (100 in ) and threaded into `streamConfig` below; no
  // call site hardcodes `100`. `GraphExecutionMetrics` counts supersteps /
  // model invocations / tool calls from the existing `streamEvents` hook and
  // is logged at stream end / on error (telemetry-only, no persistence).
  const executionPolicy = resolveGraphExecutionPolicy(input);
  const metrics = new GraphExecutionMetrics();
  // task 3.2.5 — thread the Full Workstation approval override
  // resolver (if `app.ts` installed one on `defaultPostModelDeps`) into the
  // graph. A per-turn shallow copy keeps the graph's deps snapshot stable
  // for the turn even if the server-wide singleton is later replaced; the
  // resolver reference itself is shared. When no resolver was installed the
  // field is `undefined` and post-model Pass 2 behavior is unchanged.
  const foregroundActivationState = taskWake === undefined
    ? freshForegroundActivationState(input)
    : freshProtectedTaskWakeForegroundActivationState();
  const trustedExecutionEntrypoint = foregroundActivationState.trustedExecutionEntrypoint;
  const foregroundContextRefreshEligible = !externalContext && foregroundContextRefreshEligibleForActivation({
    roomId,
    agentId,
    trustedExecutionEntrypoint,
    supervisionActive: supervisionMetadata !== undefined,
  });
  const foregroundExecutionId = turnId || _jobId;
  const liveShadowContext = getCurrentLiveShadowTurnContext();
  await prepareForegroundEncryptedContext(() =>
    enforceLiveShadowForegroundHistoryBoundary({
      roomId,
      protectedTurnAvailable: protectedTurn !== undefined
        || liveShadowContext?.session?.protectForegroundHistory !== undefined,
    }),
    liveShadowContext?.session?.authorizationDeadlineAt,
  );
  const liveShadowRuntime = liveShadowContext?.session === null
    || liveShadowContext?.session === undefined
    ? undefined
    : createLiveShadowAgentRuntimeTurn(
      liveShadowContext.session,
      liveShadowContext.enforcementPolicy,
      liveShadowContext.observeBoundary,
      liveShadowContext.dataOperationPolicy,
      foregroundContextRefreshEligible ? foregroundExecutionId : undefined,
    );
  const protectedMemoryDeps =
    await resolveForegroundProtectedMemoryGraphDeps({
      envelope: memoryAccessEnvelope,
      session: liveShadowContext?.session,
      policy: liveShadowContext?.enforcementPolicy,
      normalForeground: protectedTurn === undefined,
    });
  let localExecutionHistoryRows: readonly import("../conductor/history-search").RoomHistoryHit[] = protectedTurn?.history ?? [];
  const postModelDeps: NautiloGraphDeps = {
    localExecutionHistoryPortForState: (state) => foregroundLocalExecutionHistoryPort(state, signal, localExecutionHistoryRows),
    humanTerminalAdmissionPortForState: (state) => foregroundHumanTerminalAdmissionPort(state, signal),
    ...defaultPostModelDeps,
    recallRecordsPortForState: (state) => {
      if (externalContext) return undefined;
      const ordinary = foregroundRecordRecallPortForState(state);
      return ordinary === undefined
        ? undefined
        : protectLiveShadowForegroundRecordRecall(ordinary);
    },
    ...(liveShadowRuntime === undefined
      ? {}
      : {
        liveShadowToolBoundaryForState: () =>
          liveShadowRuntime.toolBoundary,
      }),
    ...protectedMemoryDeps,
  };
  if (liveShadowRuntime !== undefined || externalTurn?.operatorControl) {
    foregroundActivationState.suppressToolLifecycleEvents = true;
  }
  const taskReportBackContinuation = externalContext ? null : parseTaskReportBackContinuation(
    input["taskReportBackContinuation"],
  );
  const desktopAutomationAdmission = externalContext ? null : await admitFreshComputerUseRoot({
    userId: ownerId,
    actorId: memoryAccessEnvelope?.actorId ?? ownerId,
    causalHumanUserId: causalHumanUserId ?? "",
    agentId,
    trustedExecutionEntrypoint,
    verifiedOrdinaryOrigin,
  }, {
    resolveGrant: postModelDeps.resolveComputerUseRootGrant,
  });
  const isGuest = actorRole === "guest";
  const currentRoomAccess = memoryAccessEnvelope !== null
    && !isScopeMemoryEnvelope(memoryAccessEnvelope)
    && roomId.length > 0
    && memoryAccessEnvelope.actorId.length > 0
    ? await getRoomWithAccess(roomId, memoryAccessEnvelope.actorId)
      .catch(() => null)
    : null;
  const currentNamespaceId = currentRoomAccess !== null
    && memoryAccessEnvelope !== null
    && !isScopeMemoryEnvelope(memoryAccessEnvelope)
    && memoryAccessEnvelope.readableNamespaces.includes(
      currentRoomAccess.namespaceId,
    )
    ? currentRoomAccess.namespaceId
    : undefined;
  // Profile is 1:1 with Agent. `ownerId` in room turns is the
  // authorization / transcript owner and can differ from the speaking agent's
  // owner (e.g. a foreign-owned agent in a shared room). Agent identity
  // fields like soul/name/model must therefore resolve by `agentId`.
  const profileSoulFingerprint = foregroundProfileSoulFingerprint();
  const authoredContext = await loadForegroundAuthoredContext({
    agentId,
    ownerId,
    isGuest,
    externalContext,
    ...(currentNamespaceId === undefined
      ? {}
      : { namespaceId: currentNamespaceId }),
  }, {
    getExecutionConfigByAgentId: getAgentExecutionConfigById,
    resolveEnabledBodies,
    ...(profileSoulFingerprint === undefined
      ? {}
      : { fingerprintProfileSoul: profileSoulFingerprint }),
  });
  const profile = authoredContext.profile;
  const soulFile = authoredContext.soulFile;
  const skills = authoredContext.skills;
  const authoredModelInputExposure: ModelInputExposure = skills.length > 0
    ? { status: "incomplete" }
    : soulFile.length > 0
      ? authoredContext.soulSourceReceipt === null
        ? { status: "incomplete" }
        : {
            status: "complete",
            dependencies: authoredContext.modelInputDependencies,
          }
      : { status: "complete", dependencies: [] };
  const displayNameFromAgent =
    !isGuest && agentId ? await getAgentDisplayNameById(agentId).catch(() => null) : null;
  const assistantName = displayNameFromAgent ?? profile?.name ?? "Nautilo";
  const briefNamespaces = envelopeReadableNamespaces(memoryAccessEnvelope);
  const selectMemoryBrief = () => selectPromptBriefMemories(
    briefNamespaces,
    agentId || undefined,
    ownerId || undefined,
  );
  let protectedMemoryBriefOverflowIds: readonly string[] = [];
  const stageProtectedMemoryBrief = async () => {
    const staged = await stageProtectedPromptMemoryBrief({
      ...(signal === undefined ? {} : { signal }),
      loadPage: (cursor) => stagePromptBriefMemoryStructuralPage(
        briefNamespaces, cursor, agentId || undefined, ownerId || undefined,
      ),
      openPage: (page) => protectLiveShadowForegroundMemories(
        () => Promise.resolve(page), signal,
        () => loadPromptBriefMemoryOrdinarySelections(
          briefNamespaces, page, agentId || undefined, ownerId || undefined,
        ),
      ),
    });
    protectedMemoryBriefOverflowIds = staged.overflowIds;
    return staged.memories;
  };
  const memoryBriefItems = (
    protectedTurn === undefined
    && !externalContext
    && !isGuest
    && briefNamespaces.length > 0
  )
    ? liveShadowContext?.session != null
        && liveShadowContext.enforcementPolicy?.mode !== "plaintext_only"
      ? await prepareForegroundEncryptedContext(
        stageProtectedMemoryBrief,
        liveShadowContext.session.authorizationDeadlineAt,
      )
      : await selectMemoryBrief().catch(() => [])
    : [];
  const memoryBriefReceipt = foregroundMemoryBriefExposure(memoryBriefItems);
  const memoryBrief = memoryBriefReceipt.content;
  // per-turn model override (decision A: per-thread). Explicit
  // Room/Agent state is never silently replaced if it becomes unavailable.
  const perTurnModelRaw = typeof input["model"] === "string" ? input["model"].trim() : "";
  const configuredModel = perTurnModelRaw || profile?.defaultModel || null;
  const foregroundModelControlSnapshot = await loadForegroundModelControlSnapshot(
    roomId, agentId, perTurnModelRaw || null,
  );
  const needsDefaultModel = !configuredModel
    && !foregroundModelControlSnapshot.turnModelId
    && !foregroundModelControlSnapshot.roomSelection?.modelId
    && !foregroundModelControlSnapshot.agentSelection?.modelId;
  let defaultModel = configuredModel;
  if (needsDefaultModel) {
    await hydrateForegroundAgentModelCatalog(signal);
    defaultModel = await resolveDefaultFundedForegroundModelId();
  }
  const foregroundModelPlan = foregroundModelControlPlanFromSnapshot(foregroundModelControlSnapshot, () => {
    if (defaultModel === null) throw new ForegroundChatFundingAuthorityError();
    return defaultModel;
  });
  const fundingSession = externalTurn
    ? await openExternalRoomFundingSession({ modelId: foregroundModelPlan.initialModelId, roomId, agentId })
    : await openTaskWakeFundingSessionForInvocation({
    authority: getCurrentAcceptedInvocationAuthority(), jobInput: input, causalHumanUserId,
    modelId: foregroundModelPlan.initialModelId, roomId, agentId,
  }) ?? await openConnectedWebOperationWakeFundingSessionForInvocation({
    authority: getCurrentAcceptedInvocationAuthority(), jobInput: input, causalHumanUserId,
    modelId: foregroundModelPlan.initialModelId, roomId, agentId,
  }) ?? await openForegroundChatFundingSessionForInvocation({
    authority: getCurrentAcceptedInvocationAuthority(),
    jobInput: input,
    causalHumanUserId,
    entrypoint: trustedExecutionEntrypoint === "foreground.main"
      ? trustedExecutionEntrypoint
      : null,
    modelId: foregroundModelPlan.initialModelId,
    roomId,
    agentId,
    protectedTurn: protectedTurn !== undefined,
  });
  const modelId = resolveAdmittedForegroundModelId(foregroundModelPlan.initialModelId, fundingSession);
  const mindswapperModels = fundingSession?.mindswapperModels ?? [];
  assertForegroundChatFundingWorkloadSupported(fundingSession, {
    hasImages: multimodalImages.length > 0,
    voiceRequested: input["voiceMode"] === true,
  });
  if (perTurnModelRaw) {
    log(`[nautilo/executor] per-turn model override applied: ${perTurnModelRaw}`);
  }

  const serverTimePrefixIso =
    typeof input["serverTimePrefixIso"] === "string" ? input["serverTimePrefixIso"] : undefined;
  // "wake against an already-persisted human message". When true, the
  // human row already exists in the transcript (optimistic delivery / ask_user
  // pre-persist), so we still inject the message into the graph (the model must
  // respond to it) but SKIP the transcript persist + its message.new — avoiding
  // a duplicate human row without relying on read-time fingerprint collapse.
  const humanAlreadyPersisted = input["humanAlreadyPersisted"] === true;
  if (externalTurn && (!externalContext || !humanAlreadyPersisted || causalHumanUserId !== null
    || (!externalTurn.operatorControl && (typeof input["currentMessageId"] !== "number" || !Number.isInteger(input["currentMessageId"]))))) {
    throw new Error("external_room_canonical_input_required");
  }
  // TTS admits the initiating Human's ElevenLabs account independently of chat.
  const clientVoiceMode = input["voiceMode"] === true;
  const voiceEnabled = clientVoiceMode && Boolean(causalHumanUserId);
  log(`[nautilo/executor] Voice mode ${voiceEnabled ? "enabled" : "disabled"}`);

  const langgraphThreadId = threadId;

  // explicit turn-kind signal. The foreground executor is always
  // a FRESH turn (resume replies flow through the dedicated resumeGraphWith*
  // handlers, not here).
  const turnKind: TurnKind = classifyTurnKind({});
  log(`[nautilo/executor] turnKind=${turnKind}`);

  // rebuild the conversation HISTORY from the DB transcript (single
  // source of truth) on FRESH room turns. The `messages` channel reducer is
  // overwrite (`(_, update) => update`), so this replaces — not appends to —
  // prior state. removed the old checkpoint-history read path;
  // the checkpoint is STILL written by the graph below (it holds in-flight
  // execution state for resume), it is just no longer read for history.
  // Group and subthread wakes fire against an already-persisted human row;
  // `currentMessageId` excludes it so the triggering message isn't duplicated.
  const subthreadParentRoomId =
    taskWake?.subthread?.parentRoomId
    ?? (typeof input["subthreadParentRoomId"] === "string" ? input["subthreadParentRoomId"] : "");
  const subthreadAnchorMessageId =
    taskWake?.subthread?.anchorMessageId
    ?? (typeof input["subthreadAnchorMessageId"] === "number"
      ? input["subthreadAnchorMessageId"]
      : undefined);
  const currentMessageId =
    typeof input["currentMessageId"] === "number" ? input["currentMessageId"] : undefined;

  // a foreground turn without a `roomId` is a stateless single-shot
  // (empty history). If it nonetheless LOOKS like a room turn — a populated
  // roster or a `room:`-shaped thread id — the `roomId` was dropped upstream;
  // surface it as a warn so the gap is observable rather than a silent `[]`.
  if (!roomId && (roomRoster.length > 0 || langgraphThreadId.startsWith("room:"))) {
    warn(
      `[nautilo/executor] room-shaped foreground turn reached the executor without a roomId ` +
        `(threadId=${langgraphThreadId}, rosterSize=${roomRoster.length}); history will be empty`,
    );
  }

  const resolvedInitialRecordContext = !externalContext && roomId && freshForegroundRecordContextEligible(input)
    ? foregroundRecordContextPortForRoom(roomId)
    : undefined;
  const initialRecordContext = resolvedInitialRecordContext === undefined
    ? undefined
    : protectedTurn === undefined
      ? protectLiveShadowForegroundRecordContext(resolvedInitialRecordContext)
      : resolvedInitialRecordContext.representation === "protected"
        ? resolvedInitialRecordContext
        : undefined;
  const retainedImageResults: ImageAssistanceResult[] = protectedTurn ? retainedImageAssistance(protectedTurn.history) : [];
  let imageReplyContext = "";
  // Context preparation runs before graph nodes establish their funding scope.
  const historyMessages = await withMindSwapperModels(
    mindswapperModels,
    async () => (externalTurn?.operatorControl ? [] : protectedTurn === undefined
      ? await prepareForegroundEncryptedContext(
        () => resolveForegroundHistoryMessages({
          turnKind,
          roomId,
          transcriptOwnerId,
          agentId,
          modelId,
          currentHumanText: message,
          ...(multimodalImages.length > 0 && turnId ? { imageAssistanceTurnId: turnId } : {}),
          onAuthorizedHistory: (hits) => {
            localExecutionHistoryRows = hits;
            retainedImageResults.push(...retainedImageAssistance(hits));
            imageReplyContext = hits.find((hit) => hit.messageId === input["replyToMessageId"])?.snippet ?? "";
          },
          ...(initialRecordContext === undefined
            ? {}
            : { recordContext: initialRecordContext }),
          signal,
          ...(subthreadParentRoomId ? { subthreadParentRoomId } : {}),
          ...(subthreadAnchorMessageId != null ? { subthreadAnchorMessageId } : {}),
          ...(currentMessageId != null ? { currentMessageId } : {}),
          excludeMessageIds: memoryReviewSourceIds(input),
        }),
        liveShadowContext?.session?.authorizationDeadlineAt,
      )
      : await buildProtectedRoomHybridContext({
          roomId,
          hits: imageAssistanceHistory(protectedTurn.history.filter((hit) => !memoryReviewSourceIds(input).includes(hit.messageId))),
          journal: protectedTurn.journal ?? { rollup: null, events: [] },
          currentHumanText: message,
          ...(initialRecordContext === undefined
            ? {}
            : { recordContext: initialRecordContext }),
          modelId,
          signal,
        })
    ),
  );

  // A later Message/Journal/Record authority wait restarts this executor.
  // Commit the existing brief-overflow lifecycle only after every selected
  // pre-model context family has verified, so retries remain read-only.
  if (protectedMemoryBriefOverflowIds.length > 0) {
    await commitPromptBriefMemoryOverflow(
      protectedMemoryBriefOverflowIds,
      agentId || undefined,
      ownerId || undefined,
    );
  }

  // Context repair must finish before any model is invoked. Image summaries
  // use the model too, so they deliberately run after Message, Journal,
  // Reflection, and Memory context has passed the Strict gate above.
  const userMessageForTranscript = taskWake === undefined
    ? withMindSwapperModels(mindswapperModels, () => buildForegroundUserHumanMessage({
      userText: message, attachmentTextBlocks, multimodalImages, modelId,
      suppressImageDropNote: true, replyToMessageId,
    }))
    : null;
  const canonicalCurrentHumanBody = typeof userMessageForTranscript?.content === "string"
    ? userMessageForTranscript.content
    : null;
  const plainCurrentHumanInput = taskWake === undefined
    && currentNamespaceId !== undefined
    && causalHumanUserId !== null
    && externalTurn === null
    && attachmentTextBlocks.length === 0
    && multimodalImages.length === 0;
  const exactCanonicalCurrentHumanInput = plainCurrentHumanInput
    && canonicalCurrentHumanBody !== null;
  let currentHumanExposure: ModelInputExposure = { status: "incomplete" };
  if (exactCanonicalCurrentHumanInput && protectedTurn !== undefined) {
    const currentProtectedHuman = protectedTurn.history.find((candidate) =>
      candidate.messageId === currentMessageId
      && candidate.role === "user"
      && candidate.snippet === message
      && readModelInputExposure(candidate)?.status === "complete"
    );
    currentHumanExposure = currentProtectedHuman === undefined
      ? { status: "incomplete" }
      : readModelInputExposure(currentProtectedHuman)
        ?? { status: "incomplete" };
  } else if (
    exactCanonicalCurrentHumanInput
    && protectedTurn === undefined
    && humanAlreadyPersisted
    && currentMessageId !== undefined
  ) {
    const rows = await readCurrentOrdinaryTranscriptExposureRows({
      ownerId: transcriptOwnerId,
      agentId,
      roomIds: [roomId],
      messageIds: [currentMessageId],
    }).catch(() => []);
    currentHumanExposure = currentOrdinaryHumanModelExposure({
      messageId: currentMessageId,
      roomId,
      namespaceId: currentNamespaceId,
      sourceUserId: causalHumanUserId,
      content: canonicalCurrentHumanBody,
      rows,
    });
  }
  const savedFingerprints = new Set<string>();
  const inputMetadata =
    input["metadata"] && typeof input["metadata"] === "object"
      ? (input["metadata"] as Record<string, unknown>)
      : undefined;
  const isTaskOriginated = taskWake !== undefined
    || inputMetadata?.["originatedBy"] === "task";

  const foregroundContextReceipts = new ForegroundContextReceipts(currentMessageId);

  const recordCommittedTranscriptRows = (
    rows: readonly {
      id: string;
      role: string;
      content: string | null;
      fingerprint: string | null;
    }[],
    messages: readonly BaseMessage[],
  ): void => {
    if (foregroundContextRefreshEligible) {
      foregroundContextReceipts.recordMessages(rows, messages);
    }
    if (!exactCanonicalCurrentHumanInput || protectedTurn !== undefined) return;
    const index = messages.findIndex((candidate) =>
      candidate === userMessageForTranscript
    );
    const row = index < 0 ? undefined : rows[index];
    if (
      row === undefined
      || row.role !== "user"
      || row.content === null
      || row.content !== canonicalCurrentHumanBody
    ) return;
    const messageId = Number(row.id);
    if (!Number.isSafeInteger(messageId) || messageId < 1) return;
    currentHumanExposure = {
      status: "complete",
      dependencies: [{
        kind: "source",
        sourceKind: "message",
        logicalSourceRef: `message:${row.id}`,
        observedRevision: "0",
        observedContentFingerprint: reflectionMessageSourceFingerprint({
          id: messageId,
          editRevision: 0,
          content: row.content,
        }),
        terminalAuthorityLeafHandle: currentNamespaceId,
      }],
    };
  };

  const persistOptsBase = {
    onCommittedRows: recordCommittedTranscriptRows,
    ...(foregroundContextRefreshEligible ? { requireDurable: "foreground-context" as const, foregroundExecutionId } : {}),
    ...(supervisionMetadata === undefined && !externalTurn?.operatorControl
      ? await memoryReviewAdmission(memoryAccessEnvelope, langgraphThreadId, {
          threadId: langgraphThreadId, transcriptOwnerId, turnId, input,
        })
      : {}),
    agentId,
    roomId,
    ...(subthreadRoomId ? { subthreadRoomId } : {}),
    laneKey: effectiveLaneKey,
    eventBus,
    ...(supervisionMetadata ? { internalToolMetadata: supervisionMetadata } : {}),
    ...(turnId ? { humanTurnId: turnId } : {}),
    trustedExecutionEntrypoint: foregroundActivationState.trustedExecutionEntrypoint,
    notificationContext: {
      mentionedHumanUserIds: [],
      // A Task wake has a requesting Human, but its synthetic input is not a
      // Human-authored turn eligible for an assistant causal pair.
      causalHumanUserId: isTaskOriginated ? null : causalHumanUserId,
      causalHumanTurnId: isTaskOriginated ? null : causalHumanUserId ? turnId || null : null,
    },
  };
  // preserve the user-sent workspace artifact focus lane through the
  // async executor path. `persistMessages` resolves these external ids against
  // the canonical room namespace before recording durable card relations; local
  // file focus refs are deliberately excluded.
  const messageArtifactExternalIds = Array.from(
    new Set([
      ...artifactRefs.map((ref) => ref.artifactId),
      ...focusedResources.flatMap((resource) => {
        if (resource.kind !== "workspace-artifact") return [];
        const locator = resource.locator;
        if (
          locator &&
          typeof locator === "object" &&
          typeof (locator as { artifactId?: unknown }).artifactId === "string"
        ) {
          return [(locator as { artifactId: string }).artifactId];
        }
        return [];
      }),
    ]),
  );

  // internal wakes retain an audit input without publishing a fake
  // Human message. Never apply the input metadata to an entire output batch:
  // browser supervision uses internalToolMetadata for tool plumbing only, while
  // a deliberate tool-free answer stays visible. Task report-back stays visible.
  const isAdvancedVideoWorkcard = inputMetadata?.["originatedBy"] === "advanced_video_workcard";

  // skip persisting the human row when it already exists (the bot is
  // waking against an already-delivered message). The model still sees it via
  // `graphInput.messages`; only the duplicate transcript row + event are avoided.
  if (taskWake === undefined && protectedTurn !== undefined && !humanAlreadyPersisted) {
    throw new TypeError(
      "Protected Human input must be coordinate-first persisted before Agent execution",
    );
  }
  if (taskWake === undefined && !humanAlreadyPersisted && protectedTurn === undefined) {
    // stamp turn_id on this turn's retained attachments when the human
    // row is persisted (only on the human persist call, which carries the ids).
    const humanPersistOpts = {
      ...persistOptsBase,
      requireDurable: foregroundContextRefreshEligible ? "foreground-context" as const : multimodalImages.length > 0,
      notificationContext: {
        mentionedHumanUserIds,
        ...(mentionEveryone ? { mentionEveryone: true } : {}),
        causalHumanUserId: null,
        causalHumanTurnId: null,
      },
      ...(retainedAttachmentIds.length > 0 ? { retainedAttachmentIds } : {}),
      ...(messageArtifactExternalIds.length > 0
        ? { messageArtifactExternalIds }
        : {}),
    };
    await persistMessages(
      langgraphThreadId,
      transcriptOwnerId,
      [userMessageForTranscript!],
      savedFingerprints,
      isTaskOriginated || supervisionMetadata !== undefined
        ? { ...humanPersistOpts, metadata: supervisionMetadata ?? inputMetadata!, suppressUserMessageEvents: true }
        : isAdvancedVideoWorkcard
          ? { ...humanPersistOpts, metadata: inputMetadata }
          : humanPersistOpts,
    );
  }

  if (protectedTurn) imageReplyContext = protectedTurn.history.find((hit) => hit.messageId === input["replyToMessageId"])?.snippet ?? "";
  const imageAssistanceResult = await withMindSwapperModels(mindswapperModels, async () => {
    const needsImageAssistance = multimodalImages.length > 0 && !modelSupportsAgentInput(modelId, "image");
    if (needsImageAssistance) await fundingSession?.recheckAttempt(modelId).catch((error) => failImageAssistance(error, signal));
    const retainedImageResultAvailable = retainedImageResults.some((result) => result.inputDigest === imageAssistanceInputDigest({
      turnId: turnId || _jobId, userText: message, replyContext: imageReplyContext, images: multimodalImages,
    }));
    const assistance = needsImageAssistance && !retainedImageResultAvailable ? await openImageAssistanceForInvocation({
      authority: getCurrentAcceptedInvocationAuthority(), jobInput: input,
      causalHumanUserId, entrypoint: foregroundActivationState.trustedExecutionEntrypoint === "foreground.main" ? "foreground.main" : null,
      modelId, roomId, agentId, fundingKind: fundingSession?.kind ?? "server",
      jobId: _jobId, turnId: turnId || _jobId,
      inputDigest: imageAssistanceInputDigest({ turnId: turnId || _jobId, userText: message, replyContext: imageReplyContext, images: multimodalImages }),
      ...(fundingSession ? { parentFunding: fundingSession } : {}),
    }).catch((error) => failImageAssistance(error, signal)) : null;
    return maybeSummarizeImagesWithVisionFallback({
      humanUserId: causalHumanUserId ?? "", mainModelId: modelId,
      images: multimodalImages, userText: message, turnId: turnId || _jobId,
      roomId, agentId, replyContext: imageReplyContext, retainedResults: retainedImageResults,
      assistance, signal,
    });
  });
  const visionSummaryBlocks = imageAssistanceResult ? [imageAssistanceContext(imageAssistanceResult)] : [];
  const suppressImageDropNote = imageAssistanceResult !== null;
  const mergedAttachmentTextBlocks = [
    ...visionSummaryBlocks,
    ...attachmentTextBlocks,
  ];
  const userMessageArgs = {
    userText: externalTurn ? formatExternalMessageForModel(externalTurn.origin, message) : message,
    attachmentTextBlocks: mergedAttachmentTextBlocks,
    multimodalImages,
    modelId,
    suppressImageDropNote,
    replyToMessageId,
  };
  // the server-time prefix is for the LLM's time grounding, so it
  // belongs ONLY in the checkpoint (what the model sees). The persisted
  // transcript (`session_messages`, shown in the UI) must stay clean — hence
  // a separate un-prefixed copy below. When no prefix is set (group rooms /
  // guests) both are the same object, so behavior is byte-for-byte unchanged.
  const userMessage = taskWake === undefined
    ? withMindSwapperModels(mindswapperModels, () => buildForegroundUserHumanMessage({
      ...userMessageArgs,
      serverTimePrefixIso,
    }))
    : null;
  if (userMessage !== null) {
    bindModelInputExposure(userMessage, projectNeutralCurrentHumanMessageExposure({
      sourceExposure: currentHumanExposure,
      canonicalBody: canonicalCurrentHumanBody ?? "",
      actualModelBody: userMessage.content,
      ...(serverTimePrefixIso === undefined ? {} : { serverTimePrefixIso }),
    }));
  }


  // the full transcript subsumes the old transient peer-diff /
  // subthread context block (deleted in ); only the live turn message is
  // appended to the rebuilt history.
  const newTurnMessages: BaseMessage[] = taskWake === undefined
    ? [userMessage!]
    : protectedTaskWakeForegroundMessages(taskWake);

  const { suppressToolLifecycleEvents } = foregroundActivationState;

  const journalOnly = foregroundActivationState.trustedExecutionEntrypoint === null
    && initialRecordContext?.representation === "ordinary" && routedRoomJournalEligible(input);
  const canRebuildHistory = foregroundContextRefreshEligible || journalOnly;
  const graphInput = {
    foregroundContextRefreshEligible,
    foregroundContextRefresh: null,
    foregroundContextRefreshLastProjection: "",
    foregroundContextRefreshSource: canRebuildHistory ? {
      ...(journalOnly ? { journalOnly: true as const } : {}),
      executionId: foregroundExecutionId,
      acceptedMessageIds: memoryReviewSourceIds(input),
      acceptedMessages: newTurnMessages,
      ...(foregroundContextReceipts.triggerMessageId === undefined ? {} : { triggerMessageId: foregroundContextReceipts.triggerMessageId }),
      ...(foregroundContextReceipts.throughMessageIdInclusive === undefined ? {} : { throughMessageIdInclusive: foregroundContextReceipts.throughMessageIdInclusive }),
      ...(subthreadParentRoomId ? { subthreadParentRoomId } : {}),
      ...(subthreadAnchorMessageId === undefined ? {} : { subthreadAnchorMessageId }),
    } : null,

    noProgressStreaks: new Map(),
    browserDecision: null,
    noProgressPendingCorrection: null,
    noProgressPendingStop: null,
    // eslint-disable-next-line nautilo-msg/no-naked-message-concat -- historyMessages is the transcript narration (0..1 HumanMessage, no ToolMessages); newTurnMessages is just the live user message — no tool_call_id invariant to preserve.
    messages: [...historyMessages, ...newTurnMessages],
    userId: ownerId,
    personaId: "owner",
    assistantName,
    soulFile,
    skills,
    memoryBrief,
    memoryDelta: "",
    voiceMode: voiceEnabled,
    source: "api",
    model: modelId,
    foregroundModelControlSnapshot,
    currentThreadId: langgraphThreadId,
    langgraphThreadId,
    approvalLaneKey: effectiveLaneKey,
    // each foreground user/task input begins a fresh
    // foreground epoch. Fresh foreground and task report-back turns reuse the
    // room-bot checkpoint, while tools/pre-model loops and approval resumes
    // omit these inputs. The agent owns bounded activation-lease aging from
    // that epoch; ingress must only reset the current stale nested/background
    // lifecycle state so it cannot affect foreground classification or behavior.
    ...foregroundActivationState,
    taskReportBackContinuation,
    memoryAccessEnvelope,
    externalContext,
    actorRole,
    autoApprove,
    agentId,
    relayCapabilities: externalContext ? {} : buildRuntimeCapabilityTokens(
      getRelayRegistry(),
      ownerId,
      trustedExecutionEntrypoint === "foreground.main" && desktopAutomationAdmission !== null
        ? agentId
        : undefined,
    ),
    verifiedOrdinaryOrigin,
    desktopAutomationProvenance: desktopAutomationAdmission?.provenance ?? null,
    desktopAutomationRouteBinding: desktopAutomationAdmission?.routeBinding ?? null,
    computerUseInvocationBindings: {},
    // room context on graph state. roomId + roomRoster are
    // read by pre_model for the "Room participants" prompt block.
    // For the seeded default room, langgraphThreadId above equals
    // graphThreadId ("app:default"), not the laneKey ("room:<uuid>").
    roomId,
    roomRoster,
    turnId,
    causalHumanUserId: causalHumanUserId ?? "",
    explicitlySelected,
    // server-owned redirect authority (Requirement B). `true`
    // ONLY for a single inferred wake; the tool-factory gate fails closed on
    // missing/`false`. Default `false` keeps legacy / background / DM callers
    // and pre-Phase-4.2 checkpoints inert.
    redirectAllowed: input["redirectAllowed"] === true,
    // two-path context into agent state. Read by
    // pre-model's `buildTwoPathBlock` to inject the file-surfaces
    // block into the system prompt. Persists in the checkpoint so
    // resume paths see the same paths (matches turnId pattern,
    // H-023).
    currentFolder,
    currentFolderRelayId,
    workspacePath,
    activeMiniApp,
    liveMiniAppSession,
    artifactRefs,
    focusedResources,
    // time-awareness context. Read by pre-model's `## Current time`
    // block and the `get_current_time` tool. Checkpointed like turnId so
    // resume paths see a stable value (H-023).
    userTimezone,
    previousUserMessageAt,
    securityAuditClientMeta,
    // A foreground turn never inherits the hard tool ceiling of an earlier
    // background/subagent execution sharing a checkpoint. Task report-back is
    // a fresh foreground continuation whose tools are recomputed from current
    // policy, Relay liveness, and its validated return binding.
    toolWhitelist: externalContext ? [] : undefined,
  };

  const tokenBatcher = new TokenBatcher({
    laneKey: effectiveLaneKey,
    authorAgentId: agentId,
    ...(turnId ? { turnId } : {}),
  });
  const voiceSubjectId = causalHumanUserId;
  const sentenceDetectorConfig: SentenceDetectorConfig = {
    onIdleEvents: events => { if (!signal.aborted && !externalTurn?.operatorControl) for (const event of events) eventBus.emit(event); },
  };
  sentenceDetectorConfig.turnId = turnId || _jobId;
  if (voiceSubjectId) {
    sentenceDetectorConfig.userId = voiceSubjectId;
  }
  if (agentId) {
    sentenceDetectorConfig.agentId = agentId;
  }
  if (roomId) {
    sentenceDetectorConfig.roomId = roomId;
  }
  const sentenceDetector = voiceEnabled ? new SentenceDetector(sentenceDetectorConfig) : null;
  const toolTracker = new ToolCallTracker(agentId || undefined, turnId || undefined);
  const streamCtx: StreamProcessorContext = {
    jobId: _jobId,
    quietSupervision: supervisionMetadata !== undefined,
    publishProjectionPreflightLifecycle:
      shouldPublishProjectionPreflightLifecycle({
        hasLiveShadowRuntime: liveShadowRuntime !== undefined,
        hasProtectedTurn: protectedTurn !== undefined,
        suppressToolLifecycleEvents,
        quietSupervision: supervisionMetadata !== undefined,
      }),
    ...(turnId ? { turnId } : {}),
    ...(turnContextId ? { turnContextId } : {}),
    ...(liveShadowRuntime === undefined ? {} : { liveShadowRuntime }),
    laneKey: effectiveLaneKey,
  };
  const liveShadowStreamState = Object.freeze({
    ordinals: new Map<string, number>(),
  });
  try {
  if (imageAssistanceResult && !retainedImageResults.some((result) => result.inputDigest === imageAssistanceResult.inputDigest)) {
    const observations = imageAssistanceObservationMessages(imageAssistanceResult);
    if (protectedTurn) foregroundContextReceipts.recordIds((await protectedTurn.persist(observations, foregroundContextRefreshEligible ? foregroundExecutionId : undefined)).map((message) => Number(message.projection.messageId)));
    else if (liveShadowRuntime) {
      const protectedEvents = await publishLiveShadowRuntimeMessages({
            ...(foregroundContextRefreshEligible ? { foregroundExecutionId } : {}),
            onCommittedMessageIds: foregroundContextReceipts.recordIds,
        runtime: liveShadowRuntime, operationId: _jobId, laneKey: effectiveLaneKey,
        messages: observations, agentId, warn,
        persistOrdinary: (messages) => persistMessages(langgraphThreadId, transcriptOwnerId, [...messages], savedFingerprints, { ...persistOptsBase, requireDurable: true }),
      });
      for (const event of protectedEvents) yield event;
    } else await persistMessages(langgraphThreadId, transcriptOwnerId, observations, savedFingerprints, { ...persistOptsBase, requireDurable: true });
  }
  } catch (error) {
    failImageAssistance(error, signal, "save");
  }

  const protectedCheckpointSaver = protectedServices === undefined
    ? null
    : checkpointSaverForConversationExecution(
      protectedServices,
      {
        logicalThreadId: checkpointThreadId,
        kind: "foreground.main",
        authorization: protectedServices.authorization,
      },
    );
  const encryptedLiveShadowCheckpointRequired =
    taskWake !== undefined || requiresEncryptedForegroundCheckpoint(
      liveShadowContext?.enforcementPolicy,
    );
  if (
    protectedCheckpointSaver === null
    && encryptedLiveShadowCheckpointRequired
    && liveShadowContext?.session?.checkpoint === undefined
  ) {
    throw new StrictShadowEnforcementError({
      boundaryId: "conversation.write.foreground_checkpoint",
      family: "checkpoint",
      operation: "write",
      actorClass: "agent",
      state: "unsupported",
      reason: "unsupported_operation",
      retryable: false,
      policyRevision: liveShadowContext?.enforcementPolicy?.revision ?? 0,
    });
  }
  const liveShadowCheckpointSaver =
    protectedCheckpointSaver === null
      && encryptedLiveShadowCheckpointRequired
      && liveShadowContext?.session?.checkpoint !== undefined
      ? createLiveShadowCheckpointSaver({
          logicalThreadId: checkpointThreadId,
          checkpoint: liveShadowContext.session.checkpoint,
        })
      : null;
  if (liveShadowCheckpointSaver !== null && taskWake?.continuation === undefined) {
    // A fresh turn rebuilds its state from product storage. Removing the prior
    // encrypted graph state also guarantees this invocation needs only the
    // current Namespace generation supplied by the entity gateway.
    try {
      await liveShadowCheckpointSaver.deleteThread(checkpointThreadId);
    } catch (error) {
      await disposeProtectedCheckpointSaver({
        saver: liveShadowCheckpointSaver,
        primaryErrorPresent: true,
      });
      throw error;
    }
  }
  const encryptedCheckpointSaver = protectedCheckpointSaver
    ?? liveShadowCheckpointSaver;
  const checkpointSaver = encryptedCheckpointSaver
    ?? checkpointSaverForConversationExecution(undefined);
  let checkpointPrimaryError = false;
  let graph: ReturnType<typeof createNautiloGraph>;
  try {
    graph = createNautiloGraph(
      checkpointSaver,
      policyResolver,
      fundingSession === null
        ? postModelDeps
        : { ...postModelDeps, foregroundChatFundingSession: fundingSession },
    );
  } catch (error) {
    if (encryptedCheckpointSaver !== null) {
      await disposeProtectedCheckpointSaver({
        saver: encryptedCheckpointSaver,
        primaryErrorPresent: true,
      });
    }
    throw error;
  }

  const streamConfig: Record<string, unknown> = {
    configurable: { thread_id: checkpointThreadId },
    signal,
    recursionLimit: executionPolicy.recursionLimit,
    version: "v2",
  };

  const finishVoiceTurn = bindVoiceTurnLifecycle({ detector: sentenceDetector, signal, userId: voiceSubjectId ?? undefined, agentId, turnId: turnId || _jobId });

  log(`[nautilo/executor] Starting stream for thread ${langgraphThreadId}`);

  const agentProgressHeartbeat =
    turnId && !suppressToolLifecycleEvents
      ? new AgentProgressHeartbeat({
          laneKey: effectiveLaneKey,
          turnId,
          authorAgentId: agentId || undefined,
          emit: (event) => {
            eventBus.emit(event);
          },
        })
      : null;
  agentProgressHeartbeat?.start();

  // per-agent turnContextId (`turnContextKey(humanTurnId,
  // agentId)`) is threaded explicitly (not via ALS): the skip / redirect tools
  // compute it from their factory context, the stream processor reads it from
  // `streamCtx.turnContextId`, and chat-model-invocation computes it from the
  // logger ALS `getCurrentTurnId` + its `agentId` param. Two bots sharing
  // one human `turnId` therefore never collide on skip / redirect /
  // visible-output / depth state. The bare-`turnId` fallback paths below cover
  // legacy callers / background jobs where no `agentId` is bound.

  let memoryReviewRecorded = supervisionMetadata !== undefined || !!externalTurn?.operatorControl;
  try {
    const streamInput = taskWake?.continuation === undefined
      ? graphInput
      : new Command({
          resume: createProtectedTaskAdditionalAuthorityResumeMapV1(
            taskWake.continuation.resume,
          ),
        });
    const eventStream = iterateWithAuthoredModelInputExposure(
      authoredModelInputExposure,
      streamForegroundGraph(graph, streamInput, streamConfig, {
        signal,
        ...(canRebuildHistory ? {
          rebuildForegroundContext: (transition) => withMindSwapperModels(
            mindswapperModels,
            () => createForegroundContextRebuilder({
              roomId, ownerId: transcriptOwnerId, agentId, receipts: foregroundContextReceipts,
              ...(protectedTurn === undefined ? {} : { protectedTurn }),
              ...(initialRecordContext === undefined ? {} : { recordContext: initialRecordContext }),
              onAuthorizedHistory: (hits) => { localExecutionHistoryRows = hits; },
            })(transition),
          ),
        } : {}),
      }),
      memoryBriefReceipt,
    );

    for await (const ev of eventStream) {
      if (signal.aborted) {
        if (!memoryReviewRecorded) {
          await finishMemoryReviewTurn({ threadId: langgraphThreadId, agentId, turnId, state: "interrupted" });
          memoryReviewRecorded = true;
        }
        await finalizeSourceRedirectOnTerminal(
          "aborted",
          turnContextId,
          turnId,
          agentId,
        );
        return;
      }

      metrics.noteStreamEvent(ev);
      noteAgentProgressFromStreamEvent(ev, agentProgressHeartbeat);

      const { events, messagesToPersist, assistantMessageKey } = processStreamEvent(ev, tokenBatcher, toolTracker, streamCtx, sentenceDetector);
      attributeImageAssistance(messagesToPersist, imageAssistanceResult);
      for (const event of events) {
        if (externalTurn?.operatorControl) continue;
        if (liveShadowRuntime !== undefined) {
          const protectedStream = await protectLiveShadowAssistantToken({
            ...(foregroundContextRefreshEligible ? { foregroundExecutionId } : {}),
            ...(durableOnlyTaskWakeOutput ? { durableOnly: true as const } : {}),
            runtime: liveShadowRuntime,
            operationId: liveShadowContext!.operationId,
            laneKey: effectiveLaneKey,
            state: liveShadowStreamState,
            event,
            messagesToPersist,
          });
          for (const protectedEvent of protectedStream.events) {
            yield protectedEvent;
          }
          if (protectedStream.handled) continue;
        }
        if (messageTokensEventHasVisibleContent(event)) {
          markAssistantVisibleOutputForTurnByKey(streamCtx.turnContextId ?? turnId);
          agentProgressHeartbeat?.noteVisibleToken();
        }
        if (event.type === "message.tokens" && event.done) {
          agentProgressHeartbeat?.noteMessageDone();
        }
        yield event;
      }

      if (messagesToPersist.length > 0) {
        if (externalTurn) {
          for (const candidate of messagesToPersist) {
            if (AIMessage.isInstance(candidate) && externalRoomFinalReplyText(candidate) !== null) externalFinalMessage = candidate;
          }
          continue;
        }
        if (liveShadowRuntime !== undefined) {
          const protectedEvents = await publishLiveShadowRuntimeMessages({
            ...(foregroundContextRefreshEligible ? { foregroundExecutionId } : {}),
            onCommittedMessageIds: foregroundContextReceipts.recordIds,
            runtime: liveShadowRuntime,
            operationId: liveShadowContext!.operationId,
            laneKey: effectiveLaneKey,
            agentId,
            messages: messagesToPersist,
            warn,
            persistOrdinary: (ordinaryMessages) => persistMessages(
              langgraphThreadId,
              transcriptOwnerId,
              [...ordinaryMessages],
              savedFingerprints,
              {
                ...persistOptsBase,
                ...(assistantMessageKey ? { assistantMessageKey } : {}),
              },
            ),
          });
          for (const protectedEvent of protectedEvents) yield protectedEvent;
          continue;
        } else if (protectedTurn === undefined) {
          await persistMessages(
            langgraphThreadId,
            transcriptOwnerId,
            messagesToPersist,
            savedFingerprints,
            {
              ...persistOptsBase,
              ...(assistantMessageKey ? { assistantMessageKey } : {}),
            },
          );
        } else {
          foregroundContextReceipts.recordIds((await protectedTurn.persist(messagesToPersist, foregroundContextRefreshEligible ? foregroundExecutionId : undefined)).map((message) => Number(message.projection.messageId)));
        }
      }
    }

    tokenBatcher.completeMessage();
    for (const event of filterDurableOnlyLiveShadowEvents(
      tokenBatcher.drain(),
      durableOnlyTaskWakeOutput,
    )) {
      yield event;
    }

    if (sentenceDetector) {
      sentenceDetector.complete();
      for (const event of sentenceDetector.drain()) {
        yield event;
      }
    }

    log(`[nautilo/executor] Stream complete thread=${langgraphThreadId} ${metrics.formatLogToken()}`);

    // Unknown checkpoint state remains incomplete, never reviewed as success.
    let memoryReviewState: "completed" | "awaiting" | "pending" = "pending";
    // Check for pending interrupts (identity challenge, prove_it, or approval_ask)
    let additionalAuthorityObserved = false;
    try {
      const postState = await graph.getState({
        configurable: { thread_id: checkpointThreadId },
      });
      memoryReviewState = memoryReviewCompletionState(postState);
      const protectedCoordinates = taskWake === undefined
        ? Object.freeze([])
        : protectedTaskInterruptCoordinates(
            postState as { tasks?: Array<Record<string, unknown>> } | undefined,
          );
      const additionalCoordinates = protectedCoordinates.filter(
        coordinate => coordinate.kind === "additional_authority",
      );
      if (additionalCoordinates.length > 0) {
        additionalAuthorityObserved = true;
        if (taskWake === undefined
          || additionalCoordinates.length !== 1
          || protectedCoordinates.length !== 1
          || encryptedCheckpointSaver === null) {
          throw new TypeError(
            "Protected Task wake additional-authority checkpoint is ambiguous",
          );
        }
        const custody = getCurrentProtectedTaskWakeExecutionCustody();
        if (custody === undefined) {
          throw new TypeError("Protected Task wake park custody is unavailable");
        }
        const coordinate = additionalCoordinates[0]!;
        const checkpoint = await sealProtectedTaskWakeCheckpointManifest({
          saver: encryptedCheckpointSaver,
          checkpointThreadId,
        });
        const parked = await custody.park({
          interruptId: coordinate.id,
          additionalAuthorizationRequestId: coordinate.requestId,
          effectDisposition: coordinate.effectDisposition,
          operationId: coordinate.operationId,
          requestDigest: coordinate.requestDigest,
          requiredAuthorityDigest: coordinate.requiredAuthorityDigest,
          semanticAuthorityRequirements:
            coordinate.semanticAuthorityRequirements,
          checkpointBinding: taskWake.checkpointBinding,
          checkpointThreadId,
          checkpoint,
        });
        if (parked.status === "stale") {
          throw new Error("Protected Task wake continuation park was rejected");
        }
        throw protectedTaskWakeParked();
      }
      const hasAnyPendingInterrupt = (
        (postState as Record<string, unknown> | undefined)?.["tasks"] as
          Array<Record<string, unknown>> | undefined
      )?.some((task) =>
        Array.isArray(task["interrupts"]) && task["interrupts"].length > 0
      ) ?? false;
      if (hasAnyPendingInterrupt) memoryReviewState = "awaiting";
      if (externalTurn) {
        const finalText = confirmedExternalRoomFinalReply({ checkpoint: postState,
          reference: externalTurn.reference, candidate: externalFinalMessage, signal });
        await externalTurn.complete(finalText);
      }
      const events = collectPendingInterruptEvents(
        postState as { tasks?: Array<Record<string, unknown>>; values?: unknown } | undefined,
        langgraphThreadId,
        effectiveLaneKey,
      );
      for (const event of events) {
        log(`[nautilo/executor] ${event.type} interrupt detected`);
        yield event;
      }
    } catch (e) {
      rethrowObservedProtectedTaskWakeAdditionalAuthorityFailure(
        additionalAuthorityObserved,
        e,
      );
      if (externalTurn) throw e;
      log(hasContentPrivateModelDiagnostics()
        ? "[nautilo/executor] Error checking interrupt state"
        : `[nautilo/executor] Error checking interrupt state: ${e instanceof Error ? e.message : String(e)}`);
    }

    if (!memoryReviewRecorded) {
      await finishMemoryReviewTurn({ threadId: langgraphThreadId, agentId, turnId, state: memoryReviewState });
      memoryReviewRecorded = true;
    }

    // consume the recorded redirect request exactly once on
    // the SUCCESS path and notify the runtime-internal completion hook BEFORE
    // turn-context cleanup. No-op when no request was recorded; the hook is
    // still notified with `completed_no_request` so the server can clean its
    // pending context. Awaiting here sequences the consumer safely ahead of
    // the source cleanup so source cleanup cannot race target seeding.
    await finalizeSourceRedirectOnSuccess(turnContextId, turnId, agentId);

    // release the per-turn agent context (skipFlag, etc.) so the
    // next turn on this thread starts clean. No-op when turnId is empty.
    if (turnContextId) clearAgentTurnContextByKey(turnContextId);
    else if (turnId) clearAgentTurnContext(turnId);
  } catch (error) {
    if (!memoryReviewRecorded) {
      await finishMemoryReviewTurn({ threadId: langgraphThreadId, agentId, turnId, state: "interrupted" });
      memoryReviewRecorded = true;
    }
    if (signal.aborted) {
      // aborted source: do NOT consume the redirect request
      // (an aborted source does not enqueue a target); notify the hook so the
      // server can clean its pending context, then drop the turn context.
      await finalizeSourceRedirectOnTerminal("aborted", turnContextId, turnId, agentId);
      if (turnContextId) clearAgentTurnContextByKey(turnContextId);
      else if (turnId) clearAgentTurnContext(turnId);
      return;
    }
    checkpointPrimaryError = true;

    // surface the typed internal graph-budget outcome distinctly
    // in telemetry . The user-safe sentence is produced by
    // `toFriendlyError` at the runtime job-loop catch site; here we only log
    // the outcome + metrics so `rg "graph_budget_exceeded" server.log`
    // bridges to the specific failure. Raw framework detail stays in logs.
    const budgetOutcome = toGraphBudgetOutcome(error, executionPolicy.recursionLimit);
    if (budgetOutcome) {
      log(
        `[nautilo/executor] Graph budget exceeded thread=${langgraphThreadId} ` +
          `outcome=${budgetOutcome.kind} recursionLimit=${budgetOutcome.recursionLimit} ${metrics.formatLogToken()}`,
      );
    } else {
      log(
        `[nautilo/executor] Stream error thread=${langgraphThreadId} ${metrics.formatLogToken()}`,
      );
    }

    const errorSkipSuppressed = fallbackSuppressedForTurn(turnId);
    tokenBatcher.completeMessage();
    const drained = filterDurableOnlyLiveShadowEvents(
      tokenBatcher.drain(),
      durableOnlyTaskWakeOutput,
    );
    if (!errorSkipSuppressed) {
      for (const event of drained) yield event;
    }

    sentenceDetector?.reset();

    // errored source: do NOT consume the redirect request;
    // notify the hook so the server can clean its pending context.
    await finalizeSourceRedirectOnTerminal("error", turnContextId, turnId, agentId);
    if (turnContextId) clearAgentTurnContextByKey(turnContextId);
    else if (turnId) clearAgentTurnContext(turnId);
    throw error;
  } finally {
    agentProgressHeartbeat?.dispose();
    finishVoiceTurn(checkpointPrimaryError);
    // belt-and-suspenders cleanup of the per-agent
    // turn-context slot. The success/error/abort paths already cleared it,
    // but a `return` from inside the try (e.g. abort) reaches here too, and a
    // lost-completion defense must not leave the slot leaking.
    if (turnContextId) {
      clearAgentTurnContextByKey(turnContextId);
    } else if (turnId) {
      clearAgentTurnContext(turnId);
    }
    if (encryptedCheckpointSaver !== null) {
      await disposeProtectedCheckpointSaver({
        saver: encryptedCheckpointSaver,
        primaryErrorPresent: checkpointPrimaryError,
      });
    }
  }
}

/** Additional-authority state is durable work, so every failure stays fatal. */
export function rethrowObservedProtectedTaskWakeAdditionalAuthorityFailure(
  observed: boolean,
  error: unknown,
): void {
  if (observed) throw error;
}


// `interruptValueToServerEvent` lives in `@nautilo/agent` ( —
// packages/agent/src/graph/interrupt-mapping.ts). See the top-of-file
// import + re-export. This keeps the executor's stream-completion
// interrupt scan and the resume paths' chained-interrupt scan using
// the exact same mapping table.

interface ProcessResult {
  events: ServerEvent[];
  messagesToPersist: BaseMessage[];
  assistantMessageKey?: string;
}

export interface StreamProcessorContext {
  jobId?: string;
  /** Internal supervision publishes only a deliberate tool-free answer, not pre-tool narration. */
  quietSupervision?: boolean;
  /** Ordinary foreground-only projection rejection telemetry. Protected,
   * supervised, and other executor callers must leave this disabled. */
  publishProjectionPreflightLifecycle?: boolean;
  /** Track whether we're inside a final_report_generation node for deep research streaming */
  inFinalReportNode?: boolean;
  /**
   * current turnId, used to look up the agent turn context's
   * `skipFlag` (set by the `skip` tool) and suppress fallback
   * assistant-text emissions + persistence for the remainder of the
   * turn. Tool-message and tool-call AIMessage persistence is preserved
   * for graph integrity per Decision 4 ("skip wins for fallback
   * only — explicit replies / tool plumbing still flow").
   */
  turnId?: string;
  /**
   * per-agent turnContextId
   * (`turnContextKey(humanTurnId, agentId)`). When present, the stream
   * processor resolves the per-bot slot for `skipFlag` suppression,
   * visible-output marking, and chat-model stream-activity stamping, so
   * two bots sharing one human `turnId` cannot collide. Falls back to
   * `turnId` when absent (legacy callers, background jobs).
   */
  turnContextId?: string;
  /** exact attempt metadata from Agent's actual `model.invoke`. */
  modelAttemptId?: string;
  /** Runtime owns classification-only usage high-water, not timers. */
  modelOutputTokensHighWaterMark?: number;
  laneKey?: string;
  liveShadowRuntime?: LiveShadowAgentRuntimeTurn;
}

/** @internal Exported for focused production-composition tests only. */
export function shouldPublishProjectionPreflightLifecycle(input: Readonly<{
  hasLiveShadowRuntime: boolean;
  hasProtectedTurn: boolean;
  suppressToolLifecycleEvents: boolean;
  quietSupervision: boolean;
}>): boolean {
  return !input.hasLiveShadowRuntime
    && !input.hasProtectedTurn
    && !input.suppressToolLifecycleEvents
    && !input.quietSupervision;
}

function projectionPreflightRejection(message: BaseMessage, ordinary = false): Readonly<{
  toolName: string;
  toolCallId: string;
  error: string;
  content: string;
}> | null {
  if (
    !ToolMessage.isInstance(message)
    || (ordinary ? !["share_memory", "share_artifact", "ask_peer"].includes(message.name ?? "") : message.name !== "share_memory")
    || message.status !== "error"
    || message.additional_kwargs["nautilo_tool_status"] !== "error"
    || typeof message.tool_call_id !== "string"
    || message.tool_call_id.length === 0
    || typeof message.content !== "string"
  ) return null;
  try {
    const parsed: unknown = JSON.parse(message.content);
    if (
      typeof parsed !== "object"
      || parsed === null
      || Array.isArray(parsed)
      || (!ordinary && Object.keys(parsed).length !== 1)
      || !("error" in parsed)
      || typeof parsed.error !== "string"
      || parsed.error.length === 0
    ) return null;
    if (ordinary && (Object.keys(parsed).length !== 3 || parsed.error !== "content_access_preparation_failed"
      || !("recovery" in parsed) || parsed.recovery !== "prepare_new_call"
      || !("message" in parsed) || typeof parsed.message !== "string")) return null;
    return {
      toolName: message.name!,
      toolCallId: message.tool_call_id,
      error: ordinary && "message" in parsed ? String(parsed.message) : parsed.error,
      content: message.content,
    };
  } catch {
    return null;
  }
}

/**
 * checks whether the agent's `skip` tool has been called this turn.
 * Returns false when no `turnId` is bound (legacy callers, background jobs).
 */
function fallbackSuppressedForTurn(turnId: string | undefined): boolean {
  if (!turnId?.trim()) return false;
  return shouldSuppressFallbackEmission(postTurnFallbackContextForTurn(turnId));
}

/**
 * key-explicit variant for the per-agent slot. Returns false
 * when no key is bound (legacy callers, background jobs).
 */
function fallbackSuppressedForTurnByKey(key: string | undefined): boolean {
  const k = key?.trim();
  if (!k) return false;
  return shouldSuppressFallbackEmission(postTurnFallbackContextForTurnByKey(k));
}

/**
 * keep tool-call AIMessages + every ToolMessage, drop pure-text
 * AIMessages. The agent's `skip` tool ends the turn with no visible
 * assistant text; the graph state must still reflect the tool call that
 * was made.
 */
function filterMessagesForSkippedTurn(messages: BaseMessage[]): BaseMessage[] {
  return messages.filter((msg) => {
    if (!AIMessage.isInstance(msg)) return true;
    return Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
  });
}

export function processStreamEvent(
  ev: unknown,
  tokenBatcher: TokenBatcher,
  // keeps ordinary executed-tool lifecycle in the custom tools node.
  // This tracker is used only for an opted-in projection-preflight rejection,
  // whose call never reaches that node and therefore has no existing pair.
  toolTracker: ToolCallTracker,
  ctx?: StreamProcessorContext,
  sentenceDetector?: SentenceDetector | null,
): ProcessResult {
  if (!ev || typeof ev !== "object") return { events: [], messagesToPersist: [] };

  const eventObj = ev as Record<string, unknown>;
  const event = typeof eventObj["event"] === "string" ? eventObj["event"] : "";
  const name = typeof eventObj["name"] === "string" ? eventObj["name"] : "";
  const data = eventObj["data"] as Record<string, unknown> | undefined;

  const events: ServerEvent[] = [];
  const messagesToPersist: BaseMessage[] = [];
  let assistantMessageKey: string | undefined;

  // Track deep research final_report_generation node for selective token streaming
  if (ctx && event === "on_chain_start" && name === "final_report_generation") {
    ctx.inFinalReportNode = true;
  }
  if (ctx && event === "on_chain_end" && name === "final_report_generation") {
    ctx.inFinalReportNode = false;
  }

  // Forward custom progress events from deep-research sub-graphs
  if (event === "on_custom_event" && name === "job.progress" && data && ctx?.jobId) {
    const phase = typeof data["phase"] === "string" ? data["phase"] : "Processing...";
    const detail = typeof data["detail"] === "string" ? data["detail"] : undefined;
    const progressEvent: ServerEvent = {
      type: "job.progress" as const,
      jobId: ctx.jobId,
      phase,
      detail,
    };
    events.push(progressEvent);
  }

  const skipSuppressed = fallbackSuppressedForTurnByKey(ctx?.turnContextId) || fallbackSuppressedForTurn(ctx?.turnId);

  if (event === "on_chat_model_start") {
    if (ctx) {
      const attemptId = modelAttemptIdFromStreamEvent(ev);
      if (attemptId) ctx.modelAttemptId = attemptId;
      else delete ctx.modelAttemptId;
      delete ctx.modelOutputTokensHighWaterMark;
    }
  } else if (event === "on_chat_model_stream") {
    const progress = classifyModelStreamProgress(ev, ctx?.modelOutputTokensHighWaterMark ?? 0);
    if (progress.outputTokens !== undefined && progress.outputTokens > (ctx?.modelOutputTokensHighWaterMark ?? 0) && ctx) {
      ctx.modelOutputTokensHighWaterMark = progress.outputTokens;
    }
    if (progress.meaningful) {
      reportModelAttemptProgressByKey(
        ctx?.turnContextId ?? ctx?.turnId,
        modelAttemptIdFromStreamEvent(ev) ?? ctx?.modelAttemptId,
      );
    }
    // once `skip` flipped the turn context flag, swallow every
    // subsequent fallback token. We don't even feed the batcher so its
    // chunk-sequence counter stays clean and no stale chunks can leak
    // through a later flush. Synchronous tool emits (future `reply`
    // tool) bypass this path entirely.
    if (skipSuppressed || ctx?.quietSupervision) {
      return { events: [], messagesToPersist: [] };
    }
    handleTokenStream(data, tokenBatcher, sentenceDetector, eventObj["metadata"]);
    for (const e of tokenBatcher.drain()) {
      events.push(e);
    }
    if (sentenceDetector) {
      for (const e of sentenceDetector.drain()) {
        events.push(e);
      }
    }
    //
    // audit — LangChain's `on_tool_start` /
    // `on_tool_end` stream events used to be handled HERE (as
    // sibling `else if` branches of this function's dispatch),
    // emitting a SECOND tool.start / tool.end pair on top of the
    // custom `toolsNode`'s explicit emit ( PR A+). For
    // cloud-executor tools (any tool that runs via
    // `await tool.invoke(...)` inside
    // `packages/agent/src/nodes/tools.ts`) LangChain's tracing
    // fires on_tool_start / on_tool_end for the SAME invocation
    // the custom node just emitted for — causing every cloud tool
    // call to render as TWO cards in the inline ToolCard stream
    // (one with args + result, one "bare"). Relay tools didn't
    // double because `executeViaRelayRaw` bypasses `tool.invoke`.
    //
    // The custom emit is the authoritative source for both code
    // paths:
    // - it sees the real `tc.args` before execution (richer
    // than LangChain's tracing payload, which can reorder /
    // rename)
    // - it runs the post-security scan and passes
    // `scanned.content` as result (matches what
    // the ToolMessage carries forward to the LLM)
    // - it fires even when tools are rejected pre-execution by
    // the security scan, where LangChain's tracing wouldn't
    // fire
    //
    // Removing the auto-emit handling eliminates the duplicate
    // cards with zero loss of information. If a future subgraph
    // uses LangGraph's stock `ToolNode` (instead of ours) and
    // needs auto-emit, reintroduce here with a guard against
    // double-firing.
  } else if (event === "on_chain_end" && data) {
    if (!hasContentPrivateModelDiagnostics() && !getCurrentExternalRoomExecution()
      && process.env["NAUTILO_DEBUG_PERSIST"] === "1") {
      const output = data["output"] as Record<string, unknown> | undefined;
      const outputKeys = output && typeof output === "object"
        ? Object.keys(output).join(",")
        : `<${typeof output}>`;
      const messagesField = output ? output["messages"] : undefined;
      const messagesShape = Array.isArray(messagesField)
        ? `array[${messagesField.length}]`
        : messagesField === undefined
          ? "undefined"
          : `<${typeof messagesField}>`;
      log(
        `[nautilo/persist-debug] on_chain_end name=${JSON.stringify(name)} dataKeys=${Object.keys(data).join(",")} outputKeys=${outputKeys} output.messages=${messagesShape}`,
      );
    }
    const isProcessableNode = name === "agent"
      || name === "projection_preflight"
      || name === "ordinary_content_access_preflight"
      || name === "post_model"
      || name === "tools";
    if (isProcessableNode) {
      assistantMessageKey = tokenBatcher.completeMessage();
      const drained = tokenBatcher.drain();
      if (!skipSuppressed) {
        for (const e of drained) events.push(e);
      }
      // When skipSuppressed: any tokens that slipped through before the
      // skip tool ran are dropped here as well. The batcher is still
      // completed/drained so chunkSequence resets for the next turn.

      if (sentenceDetector) {
        sentenceDetector.complete();
        const sdrained = sentenceDetector.drain();
        if (!skipSuppressed) {
          for (const e of sdrained) events.push(e);
        }
      }

      const output = data["output"] as Record<string, unknown> | undefined;
      if (output) {
        const outMessages = output["messages"] as BaseMessage[] | undefined;
        const inputObj = data["input"] as Record<string, unknown> | undefined;
        const inMessages = inputObj
          ? (inputObj["messages"] as BaseMessage[] | undefined)
          : undefined;
        const inputLen = Array.isArray(inMessages) ? inMessages.length : 0;
        if (Array.isArray(outMessages) && outMessages.length > inputLen) {
          const delta = outMessages.slice(inputLen);
          // a skipped turn produces zero agent rows in
          // session_messages. Drop pure-text AIMessages so the
          // transcript doesn't surface fallback content the user
          // never saw on the WS stream. Tool-call AIMessages and
          // ToolMessages still persist so the LangGraph history /
          // tool lifecycle stays consistent.
          const filtered = (skipSuppressed
            ? filterMessagesForSkippedTurn(delta)
            : delta
          ).map(sanitizeMessageForTranscript);
          messagesToPersist.push(...filtered);
          if (
            (name === "projection_preflight" || name === "ordinary_content_access_preflight")
            && ctx?.publishProjectionPreflightLifecycle === true
            && !ctx.quietSupervision
            && !skipSuppressed
          ) {
            for (const message of filtered) {
              const rejection = projectionPreflightRejection(message, name === "ordinary_content_access_preflight");
              if (rejection === null) continue;
              // Projection arguments can contain confidential Memory source
              // IDs. A rejected call never executed, so publish a correlated
              // no-args attempt and its terminal error without inspecting the
              // model-authored arguments.
              events.push({
                ...toolTracker.toolStart(
                  rejection.toolCallId,
                  rejection.toolName,
                ),
                ...(ctx.laneKey ? { laneKey: ctx.laneKey } : {}),
              });
              events.push({
                ...toolTracker.toolEnd(
                  rejection.toolCallId,
                  rejection.toolName,
                  "error",
                  rejection.error,
                  rejection.content,
                ),
                ...(ctx.laneKey ? { laneKey: ctx.laneKey } : {}),
              });
            }
          }
          // Routine tool calls (including skip) remain audit/checkpoint data.
          // Publish only a tool-free answer at its node boundary so narration
          // emitted before an inspection cannot escape before skip is chosen.
          if (ctx?.quietSupervision && !skipSuppressed) {
            for (const message of filtered) {
              if (!AIMessage.isInstance(message) || message.tool_calls?.length) continue;
              const text = typeof message.content === "string" ? message.content
                : messageContentBlocksToVisibleText(message.content);
              tokenBatcher.addToken(text);
              sentenceDetector?.addToken(text);
              sentenceDetector?.complete();
              if (sentenceDetector) events.push(...sentenceDetector.drain());
              assistantMessageKey = tokenBatcher.completeMessage();
              events.push(...tokenBatcher.drain());
            }
          }
        }
      }
    }
  }

  return {
    events,
    messagesToPersist,
    ...(assistantMessageKey ? { assistantMessageKey } : {}),
  };
}

function streamMetadataLooksFireworksOrDeepSeek(meta: unknown): boolean {
  if (!meta || typeof meta !== "object") return false;
  const m = meta as Record<string, unknown>;
  const ls = m["ls_provider"];
  if (typeof ls === "string" && /fireworks|deepseek/i.test(ls)) return true;
  const model =
    typeof m["ls_model_name"] === "string"
      ? m["ls_model_name"]
      : typeof m["model"] === "string"
        ? m["model"]
        : typeof m["model_name"] === "string"
          ? m["model_name"]
          : "";
  return /deepseek|fireworks/i.test(model);
}

function messageContentBlocksToVisibleText(blocks: unknown[]): string {
  let out = "";
  for (const b of blocks) {
    if (typeof b === "string") {
      out += b;
      continue;
    }
    if (!b || typeof b !== "object") continue;
    const o = b as Record<string, unknown>;
    const t = typeof o["type"] === "string" ? o["type"] : "";
    if (t === "reasoning" || t === "redacted_thinking" || t === "thinking") continue;
    if (typeof o["text"] === "string") out += o["text"];
    else if (typeof o["content"] === "string") out += o["content"];
  }
  return out;
}

function summarizeChatModelChunkForDebug(chunk: unknown, streamMetadata: unknown): Record<string, unknown> {
  const meta =
    streamMetadata && typeof streamMetadata === "object"
      ? Object.keys(streamMetadata).slice(0, 12)
      : [];
  if (chunk === null || chunk === undefined) {
    return { chunkKind: typeof chunk, streamMetaKeys: meta };
  }
  if (typeof chunk === "string") {
    return { chunkKind: "string", len: chunk.length, head: chunk.slice(0, 120), streamMetaKeys: meta };
  }
  if (typeof chunk !== "object") {
    return { chunkKind: typeof chunk, streamMetaKeys: meta };
  }
  const c = chunk as Record<string, unknown>;
  const keys = Object.keys(c).slice(0, 20);
  const snap: Record<string, unknown> = { chunkKeys: keys, streamMetaKeys: meta };
  if (typeof c["content"] === "string") snap["contentHead"] = (c["content"]).slice(0, 160);
  if (Array.isArray(c["content"])) {
    snap["contentBlockTypes"] = (c["content"] as unknown[])
      .map((x) =>
        x && typeof x === "object" && "type" in (x)
          ? (x as { type?: string }).type
          : typeof x,
      )
      .slice(0, 12);
  }
  if (typeof c["reasoning_content"] === "string") {
    snap["reasoning_contentLen"] = (c["reasoning_content"]).length;
    snap["reasoning_contentHead"] = (c["reasoning_content"]).slice(0, 120);
  }
  const ak = c["additional_kwargs"];
  if (ak && typeof ak === "object") snap["additionalKwargsKeys"] = Object.keys(ak).slice(0, 15);
  const delta = c["delta"];
  if (delta && typeof delta === "object") {
    const d = delta as Record<string, unknown>;
    snap["deltaKeys"] = Object.keys(d).slice(0, 12);
    if (typeof d["reasoning_content"] === "string") {
      snap["deltaReasoningLen"] = (d["reasoning_content"]).length;
    }
  }
  return snap;
}

function handleTokenStream(
  data: Record<string, unknown> | undefined,
  batcher: TokenBatcher,
  sentenceDetector?: SentenceDetector | null,
  streamMetadata?: unknown,
): void {
  if (!data) return;

  const chunk = data["chunk"];
  let token = "";

  if (chunk && typeof chunk === "object") {
    const chunkRecord = chunk as Record<string, unknown>;
    const meta = (chunkRecord["usage_metadata"] ?? chunkRecord["response_metadata"]) as Record<string, unknown> | undefined;
    if (meta) {
      const input = typeof meta["input_tokens"] === "number" ? meta["input_tokens"]
        : typeof meta["prompt_tokens"] === "number" ? meta["prompt_tokens"] : 0;
      const output = typeof meta["output_tokens"] === "number" ? meta["output_tokens"]
        : typeof meta["completion_tokens"] === "number" ? meta["completion_tokens"] : 0;
      const total = typeof meta["total_tokens"] === "number" ? meta["total_tokens"] : input + output;
      if (input > 0 || output > 0) {
        log(`[nautilo/executor] Token usage: in=${input} out=${output} total=${total}`);
        batcher.setUsage({ inputTokens: input, outputTokens: output, totalTokens: total });
      }
    }
  }

  if (typeof chunk === "string") {
    token = chunk;
  } else if (chunk && typeof chunk === "object") {
    const chunkObj = chunk as Record<string, unknown>;

    if (typeof chunkObj["content"] === "string") {
      token = chunkObj["content"];
    } else if (Array.isArray(chunkObj["content"])) {
      token = messageContentBlocksToVisibleText(chunkObj["content"] as unknown[]);
    } else if (chunkObj["delta"] && typeof chunkObj["delta"] === "object") {
      const delta = chunkObj["delta"] as Record<string, unknown>;
      if (typeof delta["content"] === "string") {
        token = delta["content"];
      } else if (Array.isArray(delta["content"])) {
        token = messageContentBlocksToVisibleText(delta["content"] as unknown[]);
      }
    }
    if (!token && chunkObj["message"] && Array.isArray((chunkObj["message"] as { content?: unknown[] }).content)) {
      const mc = (chunkObj["message"] as { content: unknown[] }).content;
      token = messageContentBlocksToVisibleText(mc);
    }
  }

  const debugStream = !hasContentPrivateModelDiagnostics() && !getCurrentExternalRoomExecution()
    && process.env["NAUTILO_DEBUG_FIREWORKS_STREAM"] === "1";
  if (debugStream && streamMetadataLooksFireworksOrDeepSeek(streamMetadata)) {
    debug(
      "[nautilo/executor] on_chat_model_stream chunk:",
      summarizeChatModelChunkForDebug(chunk, streamMetadata),
      "extractedTokenLen:",
      token.length,
    );
  } else if (debugStream && !token && chunk != null) {
    warn(
      "[nautilo/executor] on_chat_model_stream empty token (NAUTILO_DEBUG_FIREWORKS_STREAM=1):",
      summarizeChatModelChunkForDebug(chunk, streamMetadata),
    );
  }

  if (token) {
    batcher.addToken(token);
    sentenceDetector?.addToken(token);
  }
}
