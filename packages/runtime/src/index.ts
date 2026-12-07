// Re-export the per-agent turnContextId helper so the
// server can compute the same composite key the executor / tools use, without
// taking a direct dependency on the agent package's internal module path.
export {
  discoverTaskContentAccessRecovery,
  runTaskContentAccessRecovery,
} from "./tasks/ordinary-content-access-recovery";
export {
  CodexRelaySemanticAdapter,
  CodexSemanticCommandSchema,
  type CodexRelaySemanticAdapterOptions,
  type CodexRelaySemanticScopes,
  type CodexSemanticCommand,
  type CodexSemanticEvent,
  type CodexSemanticResult,
} from "./codex-relay-adapter";
export {
  turnContextKey,
} from "@nautilo/agent";

export type {
  JobQueue,
  LaneLock,
  ReleaseFn,
  TryAcquireResult,
  RealtimePublisher,
  Observer,
  RelayRegistry,
} from "./types";
// Compatibility re-export for callers that import RuntimePolicyContext from
// the runtime package.
export type { RuntimePolicyContext } from "@nautilo/trust";
export {
  createDomainMemoryCryptoSession,
  type DomainMemoryObjectProtectionRequest,
  type DomainMemoryObjectProtector,
} from "./memory/domain-memory-crypto-session";
export {
  createForegroundDomainMemoryCryptoSession,
} from "./memory/foreground-domain-memory-crypto-session";
export {
  createTaskRuntimeDomainMemoryCryptoSession,
  type TaskRuntimeDomainMemoryCryptoSessionInput,
} from "./memory/task-runtime-domain-memory-crypto-session";

export { eventBus } from "./event-bus";
export {
  installForegroundTurnLifecycleObserver,
  notifyForegroundTurnLifecycle,
  _resetForegroundTurnLifecycleObserverForTests,
  type ForegroundTurnLifecycleEvent,
  type ForegroundTurnLifecycleObserver,
  type ForegroundTurnCandidate,
} from "./foreground-turn-lifecycle";
export {
  installForegroundChatFundingPort,
  uninstallForegroundChatFundingPort,
  hasForegroundChatFundingPort,
  ForegroundChatFundingAuthorityError,
  ForegroundChatFundingUnsupportedWorkloadError,
  type ForegroundChatFundingEntrypoint,
  type ForegroundChatFundingOpenInput,
  type ForegroundChatFundingPort,
} from "./foreground-chat-funding-port";
export {
  installTaskFundingPort,
  uninstallTaskFundingPort,
  assertTaskFundingAdmission, openTaskFundingSession,
  TaskFundingError,
  taskFundingFailureCode,
  type TaskFundingPort,
  type TaskFundingAdmission,
  type TaskFundingRunSource,
  type TaskFundingTaskSource,
} from "./task-funding-port";
export {
  installDurableToolResultLifecycleObserver,
  notifyDurableToolResultLifecycle,
  _resetDurableToolResultLifecycleObserverForTests,
  type DurableToolExecutionEntrypoint,
  type DurableToolResultLifecycleEvent,
  type DurableToolResultLifecycleObserver,
} from "./durable-tool-result-lifecycle";
export { InMemoryLaneLock, laneLock } from "./lane-lock";
// Runtime-internal one-hop redirect completion seam.
export {
  setRedirectCompletionHook,
  getRedirectCompletionHook,
  notifyRedirectCompletion,
  _resetRedirectCompletionForTests,
  type RedirectCompletionKind,
  type RedirectCompletionNotification,
  type RedirectRequestView,
  type RedirectCompletionHook,
} from "./agent-redirect";
export { Job, type JobConfig, type JobExecutor } from "./job";
export * from "./harness";
export type {
  ActiveConversationMutationResult,
  ActiveConversationRepository,
  ActiveConversationTranscriptMessage,
  OrdinaryConversationTranscriptExposureReader,
  OrdinaryConversationTranscriptExposureRow,
  AgentTranscriptOpenResult,
  HumanConversationRead,
  HumanConversationReadResult,
  HumanConversationMessageDto,
  HumanConversationRevisionAllocation,
  HumanConversationRevisionCompletion,
  PreparedProtectedAgentMessageWrite,
  ProtectedAgentMessageWritePreparer,
  ProtectedConversationProductReadAuthorization,
} from "./conversation/active-conversation-repository";
export { ordinaryTranscriptModelExposure } from "./context/ordinary-source-model-exposure";
export {
  createProtectedAgentMessageWriteCoordinator,
} from "./conversation/protected-agent-message-write-coordinator";
export type {
  ProtectedAgentConversationWriteAuthority,
  ResolveProtectedAgentConversationWriteAuthority,
} from "./conversation/protected-agent-message-write-coordinator";
export {
  protectedTranscriptMessagesToHistoryHits,
  protectedTranscriptSearchUnavailable,
  withProtectedAgentTranscriptHistory,
  type ProtectedTranscriptSearchUnavailable,
} from "./conversation/protected-conversation-transcript";
export {
  executeProtectedConversationTurn,
  persistProtectedAgentMessages,
  protectedAgentMessagePayload,
  ProtectedConversationPersistenceError,
} from "./conversation/protected-conversation-executor-io";
export type {
  ConversationCheckpointSaver,
  ConversationExecutionServices,
  ProtectedCheckpointExecutionKind,
  ProtectedCheckpointInvocation,
  ProtectedConversationExecutionServices,
  ProtectedConversationCheckpointSaverProvider,
  ProtectedConversationExecutorTurnScope,
} from "./conversation/conversation-execution-services";
export {
  checkpointSaverForConversationExecution,
} from "./conversation/conversation-execution-services";
export {
  createProtectedTestCheckpointSaverProvider,
} from "./conversation/protected-checkpoint-saver-provider";
export {
  createLiveShadowForegroundTurnCandidate,
  createLiveShadowDataOperationPolicyBinding,
  getCurrentLiveShadowTurnContext,
  runWithLiveShadowTurnSession,
  runWithTaskWakeLiveShadowTurnSession,
  type LiveShadowTurnContext,
} from "./conversation/live-shadow-turn-context";
export {
  projectLiveShadowPublishedMessageEvent,
} from "./conversation/live-shadow-agent-runtime-events";
export type { ProtectedTaskWakeForegroundSource } from "./tasks/protected-task-wake-foreground-context";
export {
  requiresEncryptedForegroundCheckpoint,
  readProtectedPendingInterruptEvents,
  withLiveShadowCheckpointSaver,
} from "./conversation/live-shadow-checkpoint-saver";
export {
  createForegroundConversationAgentContentAuthority,
} from "./conversation/protected-conversation-agent-content-authority";
export {
  createLegacyConversationComposition,
  createProtectedTestShadowConversationComposition,
  resolveConversationExecutionServices,
  type ConversationComposition,
  type ConversationExecutionOrigin,
  type ConversationExecutionSelection,
  type LegacyConversationComposition,
  type ProtectedTestShadowAuthority,
  type ProtectedTestShadowConversationComposition,
} from "./conversation/conversation-composition";
export {
  resolveConversationJobExecutor,
  type ConversationJobRunner,
  type ProtectedConversationInvocation,
  type ProtectedConversationInvocationResolver,
} from "./conversation/conversation-job-executor";
export {
  createProtectedConversationJobRunner,
  ProtectedConversationExecutionUnavailableError,
  type ProtectedConversationAuthorizedCoreRunner,
} from "./conversation/protected-conversation-job-runner";
export {
  createProtectedConversationExecutorRunners,
} from "./conversation/protected-conversation-executor-runners";
export {
  jobManager,
  JobManager,
  type ProtectedTaskCheckpointPauseRequest,
  type ProtectedTaskCheckpointPauseResult,
  getCurrentAcceptedWorkAuthority,
  getCurrentAcceptedInvocationAuthority,
  runWithAcceptedInvocationAuthority,
  runWithAcceptedWorkAuthorities,
  ordinaryConversationExecutionRoute,
  liveShadowConversationExecutionRoute,
  type CreateForegroundJobResult,
  type ForegroundExecutionRoute,
  type AbortReason,
  type ProtectedTaskRunQuiescenceRequest,
  type ProtectedTaskRunQuiescenceResult,
  type ExecutableJobWorkSummary,
  type WorkAcceptanceSinks,
  type MaintenanceCancellationResult,
} from "./job-manager";
export {
  MaintenanceController,
  MaintenanceTransitionError,
  MaintenanceDrainError,
  permissiveMaintenanceGate,
  ProductionMaintenanceGate,
  getMaintenanceGate,
  setMaintenanceGate,
  createMaintenanceAcceptanceAuthority,
  DEFAULT_MAINTENANCE_LEASE_MS,
  DEFAULT_MAINTENANCE_HARD_MS,
  type MaintenanceControllerOptions,
  type MaintenanceOps,
  type MaintenanceGate,
  type EnterDrainOptions,
  type RenewOptions,
  type RecoverResult,
  type MaintenanceAcceptanceAuthority,
} from "./maintenance-controller";
export {
  langgraphExecutor,
  processStreamEvent,
  resolveForegroundHistoryMessages,
  freshForegroundRecordContextEligible,
  resolveForegroundProtectedMemoryGraphDeps,
} from "./executors/langgraph-executor";
export {
  createForegroundJournalHistoryRepairer,
  type ForegroundJournalHistoryResult,
} from "./conversation/foreground-journal-history-repair";
export {
  createForegroundRecordHistoryRepairer,
} from "./conversation/foreground-record-history-repair";
export {
  createForegroundMemoryHistoryRepairer,
} from "./conversation/foreground-memory-history-repair";
export {
  foregroundRecordRecallPortForState,
  hasForegroundRecordRecallPortFactory,
  installForegroundRecordRecallPortFactory,
  uninstallForegroundRecordRecallPortFactory,
} from "./reflection/foreground-record-recall";
export { createForegroundRecordRecallPort } from "./reflection/foreground-record-recall-adapter";
export {
  foregroundRecordContextPortForRoom,
  hasForegroundRecordContextPortFactory,
  installForegroundRecordContextPortFactory,
  uninstallForegroundRecordContextPortFactory,
  type ForegroundRecordContextPortForRoom,
} from "./reflection/foreground-record-context";
export {
  REFLECTION_SEMANTIC_PRESSURE_POLICY_V1,
  ReflectionSemanticWorker,
  disabledReflectionSemanticSchedulerStatus,
  type ReflectionSemanticWorkerDeps,
  type ReflectionSemanticWorkerHealthEvent,
  type ReflectionSemanticWorkerOptions,
  type ReflectionSemanticPressurePolicy,
} from "./reflection/semantic-sleep-worker";
export {
  PostgresCurrentRecordPublicationBinding,
  CanonicalRecordAccessAudience,
  CanonicalRoomNamespaceSourceAuthority,
  createCanonicalSameRoomBindingPorts,
  createCanonicalRecordAccessAudience,
  type CanonicalRoomAuthorityQueries,
  type CanonicalRoomEvidenceBindingPort,
  type CurrentRecordPublicationBindingPort,
  type RecordAccessAudienceTrustPort,
} from "./reflection/canonical-product-authority";
export {
  SelectedRoomLocalSourceAdapter,
  createDirectDatabaseOrdinaryRoomSourceQueries,
  createHmacOrdinarySourceFingerprintPort,
  reflectionMessageSourceFingerprint,
  type OrdinaryMemoryCandidateRow,
  type OrdinaryMemorySourceRow,
  type OrdinaryMessageSourceRow,
  type OrdinaryRoomSourceQueryPort,
  type OrdinarySourceFingerprintPort,
} from "./reflection/canonical-room-sources";
export {
  AuthoredMemorySemanticChangeAdapter,
  type SourceDependentSemanticWorkPort,
} from "./reflection/authored-memory-semantic-change-adapter";
export {
  REFLECTION_SEMANTIC_RUNTIME_POLICY_V1,
  createProductionReflectionMemoryRuntime,
  type ProductionReflectionMemoryInput,
  type ProductionReflectionMemoryRuntime,
  reflectionModelOperationId,
} from "./reflection/production-reflection-memory";
export { forkLanggraphExecutor } from "./executors/fork-langgraph-executor";
export { classifyTurnKind, type TurnKind, type TurnKindSignal } from "./executors/turn-kind";
export { persistMessages, classifyDbError } from "./executors/persist-messages";
export { createPersistingProcessor } from "./executors/persisting-processor";
export { forkCoordinator } from "./fork/fork-coordinator";
export { TokenBatcher, ToolCallTracker } from "./utils/token-batcher";
export {
  InMemoryRelayRegistry,
  HERMES_ACP_READINESS_TIMEOUT_MS,
  OPENCODE_ACP_EXECUTION_START_TIMEOUT_MS,
  RelaySshPrepareError,
  type RelaySendFn,
  type RelaySshPrepareErrorCode,
  type RelaySshPrepareInvocation,
  type RelayCodexSessionSnapshot,
  type RelayCodexRouteResult,
  type RemotePresenceRelaySnapshot,
  type RemotePresenceCapabilitySummary,
  type InMemoryRelayRegistryRemotePresenceChangedInput,
  type InMemoryRelayRegistryOptions,
} from "./relay-registry";
// Server-side Full Workstation session registry (policy-state foundation).
export {
  FULL_WORKSTATION_AGENT_SCOPE,
  InMemoryWorkstationSessionRegistry,
  type FullWorkstationBinding,
  type FullWorkstationSession,
  type FullWorkstationSessionRegistryOptions,
  type RelayBindingProvider,
  type WorkstationAccessAuditEvent,
  type WorkstationAdmissionAuditEvent,
  type WorkstationAdmissionAuditOutcome,
  type WorkstationAdmissionAuditReason,
  type ActivateResult,
  type ActivateSuccess,
  type ActivateFailure,
  type ActivateOutcome,
  type ActivateDenialCode,
  type DisableResult,
  type DisableOutcome,
  type DisableDenialCode,
  type InvalidateResult,
} from "./workstation-session-registry";
// Transient WorkstationDispatchPlan admission store.
export {
  InMemoryWorkstationDispatchPlanRegistry,
  revalidatePlanAgainstRelay,
  type WorkstationDispatchPlan,
  type WorkstationDispatchPlanBindingSnapshot,
  type WorkstationDispatchPlanRegistryOptions,
  type WorkstationRelayFingerprint,
  type WorkstationPlanRevalidationReason,
  type WorkstationPlanRevalidationResult,
} from "./workstation-dispatch-plan";
export { botThreadId } from "./conductor/thread-id";
// Durable Task observer and dispatch engine.
export {
  TaskObserver,
  type TaskObserverDeps,
  type ProtectedTaskOccurrence,
  type ProtectedTaskRunningOccurrence,
  type ProtectedTaskAuthorityOccurrence,
} from "./tasks/task-observer";
export {
  isCurrentProtectedTaskRunForGrant,
} from "./tasks/protected-task-current-run";
export {
  planProtectedTaskPredispatch,
  type ProtectedTaskPredispatchPlan,
} from "./tasks/protected-task-predispatch";
export {
  ParkedProtectedTaskOccurrenceCoordinator,
  ProtectedTaskOccurrenceCoordinator,
  createParkedProtectedTaskOccurrenceCoordinator,
  createProtectedTaskOccurrenceCoordinator,
  type ClaimedProtectedTaskOccurrence,
  type ClaimProtectedTaskOccurrenceResult,
  type ProtectedTaskOccurrenceClaimPort,
  type ProtectedTaskOccurrenceCoordinatorDeps,
  type ProtectedTaskOccurrenceJobManager,
  type ParkedProtectedTaskOccurrenceCoordinatorDeps,
} from "./tasks/protected-task-occurrence-coordinator";
export {
  ProtectedTaskExecutionDidNotBeginError,
  type ProtectedTaskExecutionCandidate,
  type ProtectedTaskCheckpointPauseReason,
  type ProtectedTaskExecutionSettlement,
  type ProtectedTaskExecutionStartResult,
  type ProtectedTaskJobSchedulingFacts,
} from "./tasks/protected-task-execution-candidate";
export type {
  ProtectedTaskWakeExecutionCandidate,
  ProtectedTaskWakeSettlementResult,
  ProtectedTaskWakeExecutionCustody,
  ProtectedTaskWakeParkRequest,
  ProtectedTaskWakeCheckpointBinding,
  ProtectedTaskWakeParkResult,
  AdoptProtectedTaskWakeJobInput,
  AdoptProtectedTaskWakeJobResult,
} from "./tasks/protected-task-wake-execution-candidate";
export {
  createProtectedTaskFailurePayload,
  runProtectedTaskNativeSegment,
  type ProtectedTaskNativeAdditionalAuthorityResume,
  type ProtectedTaskNativeExecution,
  type ProtectedTaskNativeRunnerDependencies,
  type ProtectedTaskNativeSegmentMode,
  type ProtectedTaskNativeSegmentResult,
  type RunProtectedTaskNativeSegmentInput,
} from "./tasks/protected-task-native-runner";
export {
  createProtectedTaskTranscriptPort,
  type ProtectedTaskTranscriptIdentity,
  type ProtectedTaskTranscriptMessagePublisher,
} from "./tasks/protected-task-transcript-port";
export {
  completeProtectedTaskRunResult,
  publishPreparedProtectedTaskRunResult,
  type CompleteProtectedTaskRunResultDependencies,
  type CompleteProtectedTaskRunResultInput,
  type PublishPreparedProtectedTaskRunResultDependencies,
  type PublishPreparedProtectedTaskRunResultInput,
} from "./tasks/protected-task-result-completion";
export {
  completeProtectedTaskRunResultWithLiveAuthority,
  type CompleteProtectedTaskRunResultWithLiveAuthorityInput,
} from "./tasks/protected-task-live-result-completion";
export type {
  DualTaskRunResultTerminalPort,
  ProtectedTaskRunTerminalPort,
} from "./tasks/protected-task-result-publication";
export {
  withNativeProtectedTaskCheckpointSaver,
  withNativeProtectedTaskCheckpointManifest,
  readProtectedTaskCheckpointPhysicalManifest,
  type NativeProtectedTaskCheckpointManifestResult,
} from "./tasks/protected-task-checkpoint-saver";
export {
  dispatchTaskRun,
  resolveToolWhitelist,
  getLegacyTaskBaseModelId,
  type DispatchTaskRunDeps,
  type TaskExecutionRouteFacts,
  type TaskExecutionRouteSelector,
  type TaskJobManager,
} from "./tasks/dispatch-task-run";
export {
  resolveTargetRoom,
  type ResolveTargetRoomDeps,
  type ResolvedTargetRoom,
  type HumanRoomMember,
} from "./tasks/resolve-target-room";
export { resolveTaskMemoryEnvelope } from "./tasks/resolve-task-memory-envelope";
export {
  createTask,
  prepareTaskCreation,
  computeNextFireAt,
  type TaskCreateInput,
  type CreateTaskDeps,
  type TaskCreationResult,
  type ProtectedTaskCreateCandidate,
  type PreparedTaskCreation,
  type PreparedTaskCreationDeps,
  type PrepareTaskCreationDeps,
} from "./tasks/create-task";
export {
  TaskCreationUnavailableError,
  assertTaskCreationProvenance,
  createAgentTurnTaskCreationProvenance,
  createArtifactEventTaskCreationProvenance,
  createHumanApiTaskCreationProvenance,
  createProtectedTaskCreationAdmissionV1,
  getPlaintextTaskCreationAdmission,
  type ProtectedTaskCreationAuthorityPortsV1,
  type ProtectedTaskCreationPlanV1,
  type ProtectedTaskCreationResolutionInputV1,
  type ProtectedTaskExecutionShapeResolutionV1,
  type TaskCreationAdmissionInput,
  type TaskCreationAdmissionPort,
  type TaskCreationAdmissionResult,
  type TaskCreationEntrypoint,
  type TaskCreationProvenance,
} from "./tasks/task-creation-admission";
export {
  LIVE_MINI_APP_TASK_DELEGATION_METADATA_KEY,
  claimTaskWriterReviewAcceptance,
  hasTaskWriterReviewBindingForTaskRun,
  clearTaskReturnBindings,
  releaseTaskWriterReviewAcceptanceClaim,
  parseLiveMiniAppTaskDelegationIntent,
  registerTaskLiveMiniAppBinding,
  advanceTaskLiveMiniAppBindingDocumentVersion,
  beginTaskWriterReviewVerification,
  completeTaskWriterReviewFinalization,
  recordTaskWriterReviewReadCoverage,
  taskWriterReviewVerificationCoverageState,
  registerTaskWriterReviewProposal,
  registerTaskReturnBinding,
  taskReturnBindingRegistrationFailure,
  resolveTaskWriterReviewProposal,
  failTaskWriterReviewAcceptedContinuation,
  finishTaskWriterReviewModel,
  failTaskWriterReviewsForSession,
  isPendingTaskWriterReviewProposal,
  pendingTaskWriterReviewFinalizations,
  taskWriterReviewProposalState,
  removeTaskWriterReviewBinding,
  removeTaskReturnBinding,
  removeTaskReturnBindingPreservingResolvedWriterReview,
  removeTaskReturnBindingsForRelay,
  resolveTaskReturnBinding,
  restoreTaskReturnBindingFromCheckpoint,
  resolveTaskLiveMiniAppBinding,
  type TaskLiveMiniAppBindingResolution,
  type TaskReturnBindingRegistrationFailure,
  type LiveMiniAppTaskDelegationIntent,
  type TaskWriterReviewAdmission,
  type TaskWriterReviewBinding,
  type TaskWriterReviewResolution,
  type TaskWriterVerificationCoverageState,
  type ResolveTaskWriterReviewResult,
  taskReturnBindingRegistryForTests,
} from "./tasks/task-return-binding";
export {
  pauseTask,
  unpauseTask,
  stopTask,
  type TaskLifecycleDeps,
  type TaskLifecycleJobManager,
  type TaskLifecycleResult,
} from "./tasks/lifecycle";
export { nextCronOccurrence } from "./tasks/cron";
export {
  setTaskRunDb,
  getTaskRunDb,
  setTaskObserver,
  getTaskObserver,
  setTaskRunJobManager,
  getTaskRunJobManager,
  type TaskRunJobManager,
} from "./tasks/task-runtime-context";
export {
  computeTaskRelayCapabilities,
  taskRunExecutor,
} from "./tasks/task-run-executor";
export {
  finalizeTaskExternalReviewAcceptedReceipt,
  settleTaskWriterReviewAfterModel,
  finalizeTaskWriterReviewResolution,
  type FinalizeTaskExternalReviewReceiptResult,
  type TaskExternalReviewAcceptedReceipt,
  type TaskWriterReviewModelOutcome,
} from "./tasks/writer-review-task-lifecycle";
export {
  reportBackTaskCompletion,
  reportBackTaskError,
  reportBackTaskWriterReviewRejected,
  reportBackTaskWriterReviewVerificationLostOnRestart,
  SAFE_BACKGROUND_TASK_FAILURE_RESULT,
  SAFE_WRITER_REVIEW_ACCEPTED_RESULT,
  SAFE_WRITER_REVIEW_REJECTED_RESULT,
  SAFE_WRITER_REVIEW_FAILED_RESULT,
  SAFE_WRITER_REVIEW_SAVED_VERIFICATION_LOST_RESULT,
  SAFE_DELEGATED_TASK_FAILURE_RESULT,
  DELEGATED_TASK_FAILURE_REASONS,
  renderDelegatedTaskFailureReceipt,
  type DelegatedTaskFailureReason,
  type DelegatedTaskFailureReceipt,
  type ReportBackDeps,
} from "./tasks/report-back";
// Task and subagent approval events and owner-authorized resume.
export {
  emitTaskInterruptEvent,
  replayTaskInterruptEvents,
  buildTaskInterruptEvent,
  patchTaskApprovalEvent,
  taskApprovalRecipient,
  type TaskInterruptContext,
  type TaskApprovalPatchContext,
} from "./tasks/emit-task-interrupt";
export {
  authorizeTaskApprovalResume,
  runTaskApprovalResume,
  type TaskApprovalResumeKind,
  type TaskApprovalAuthResult,
  type TaskApprovalAuthSuccess,
  type TaskApprovalAuthFailure,
  type RunTaskApprovalResumeArgs,
  type RunTaskApprovalResumeResult,
} from "./tasks/resume-task-approval";
export { routeRoomMessage, routeBoundExternalRoomMessage } from "./conductor/conductor";
export {
  findDirectAddressMatches,
  normDirectAddressName,
  type DirectAddressMatch,
} from "./conductor/direct-address";
export {
  searchRoomHistory,
  searchRoomHistoryRelaxed,
  recentRoomMessages,
  roomMessagesSince,
  allRoomMessages,
  recentBoundedRoomMessages,
  lastBotMessageTs,
  latestRoomMessageId,
  parentMessagesUpToAnchor,
  subthreadContextWindow,
  SUBTHREAD_PARENT_WINDOW,
  SUBTHREAD_SMALL_THRESHOLD,
  SUBTHREAD_HEAD,
  SUBTHREAD_TAIL,
  type RoomHistoryHit,
  type RoomHistorySearchDb,
  type TypedRoomHistorySearchDb,
} from "./conductor/history-search";
export {
  assembleCompositeContextBlock,
  dmTimePrefix,
  type CompositeContextOptions,
} from "./conductor/context-block";
export {
  buildTranscriptContext,
  buildBudgetedRoomContext,
  buildRoomContextPayload,
  buildProtectedRoomHybridContext,
  ROOM_JOURNAL_CONTEXT_HEADER,
  runAgentTranscriptToHits,
  selectForegroundRecordsWithDeadline,
  type TranscriptContextScope,
  type BuildTranscriptContextOptions,
  type BuildTranscriptContextDeps,
  type ForegroundContextClock,
  type ForegroundContextDiagnosticV1,
} from "./context/build-transcript-context";
export {
  defaultBuildTranscriptContextDeps,
  readSubagentRunTranscript,
  type DefaultTranscriptContextDeps,
  type ReadSubagentRunTranscriptDeps,
} from "./context/build-transcript-context-deps";
export {
  extractHistoryIntent,
  type HistoryIntentMatch,
  type HistoryIntentShape,
} from "./conductor/history-intent";
export {
  buildSearchQueryLadder,
  normalizeSearchQuery,
  normalizeSearchTerms,
  type NormalizedSearchQuery,
} from "./conductor/search-query";
export {
  deterministicHistoryOwner,
  historyBotOwners,
  messageNeedsHistory,
} from "./conductor/history-owner";
export {
  FloorDecisionSchema,
  buildFloorManagerPrompt,
  parseFloorDecision,
  runFloorManager,
  type FloorDecision,
  type FloorManagerDeps,
  type FloorManagerExtra,
} from "./conductor/floor-manager";
export {
  resolveConductorModelId,
  resolveMemoryReviewModelId,
  resolveReflectionModelId,
  resolveStenographerModelId,
  resolveRoomSideModelId,
  createConductorModelInvoker,
} from "./conductor/conductor-model";
export {
  buildRoutingView,
  DEFAULT_ROUTING_VIEW_HEAD_CHARS,
  DEFAULT_ROUTING_VIEW_TAIL_CHARS,
  DEFAULT_ROUTING_VIEW_PACKET_BUDGET_CHARS,
  type RoutingAttachmentDescriptor,
  type RoutingView,
} from "./conductor/routing-view";
export {
  loadRoutingPacket,
  formatRoutingPacketLines,
  type RoutingPacket,
  type RoutingPresence,
  type RoutingReplyTarget,
  type RoutingTempo,
} from "./conductor/routing-packet";
export {
  formatTranscriptLine,
  formatTranscriptLines,
  isoUtc,
  type TranscriptLineInput,
} from "./conductor/transcript-format";
export type {
  ConductorDecision,
  ConductorSource,
  ConductorContext,
  ConductorMessage,
  RoomMemberView,
  RouteRoomMessageDeps,
  SubthreadRootAffinity,
} from "./conductor/types";
export * from "./stenographer";
export * from "./conversation/protected-checkpoint-saver-disposal";
export {
  isAgentWakeable,
  filterWakeableAgents,
  isExplicitConductorSource,
} from "./conductor/types";
export {
  FOREGROUND_AUTHORIZATION_ABSOLUTE_LIMIT_MS,
  FOREGROUND_AUTHORIZATION_ENTRYPOINT_IDS,
  FOREGROUND_AUTHORIZATION_IDLE_LIMIT_MS,
  FOREGROUND_AUTHORIZATION_MAX_CHILD_VIEWS,
  FOREGROUND_AUTHORIZATION_MAX_SESSIONS,
  MAX_FOREGROUND_AUTHORIZATION_OPERATIONS,
  TASK_RUNTIME_AUTHORIZATION_ABSOLUTE_LIMIT_MS,
  ForegroundAuthorizationSessionRegistry,
  createForegroundAuthorizationCapabilityPort,
  type ForegroundAuthorizationBinding,
  type ForegroundAuthorizationCapabilityDescription,
  type ForegroundAuthorizationCapabilityOperation,
  type ForegroundAuthorizationCapabilityOperationExecutor,
  type ForegroundAuthorizationCapabilityPort,
  type ForegroundAuthorizationChildReason,
  type ForegroundAuthorizationChildResult,
  type ForegroundAuthorizationContentPort,
  type ForegroundAuthorizationExecutionReason,
  type ForegroundAuthorizationExecutionResult,
  type ForegroundAuthorizationLeaseReason,
  type ForegroundAuthorizationLeaseResult,
  type ForegroundAuthorizationNamespaceSetPort,
  type ForegroundAuthorizationOperationLease,
  type ForegroundAuthorizationRegistration,
  type ForegroundAuthorizationRegistrationReason,
  type ForegroundAuthorizationNamespaceRequirement,
  type ForegroundAuthorizationResolveReason,
  type ForegroundAuthorizationResolveResult,
  type ForegroundAuthorizationSessionRegistryOptions,
  type ForegroundAuthorizationView,
} from "./protected-execution/foreground-authorization-session";
export * from "./protected-execution/background-authorization";
export type {
  BackgroundAuthorizationVerifiedRuntimeResponseV4,
} from "./protected-execution/background-authorization/repository";
export {
  createForegroundProtectedAgentMemoryAccessPort,
  createForegroundProtectedAgentMemoryExactAccessPort,
  createForegroundProtectedAgentMemoryNativeExactAccessChange,
  createForegroundProtectedAgentMemoryCryptoSession,
  createForegroundProtectedAgentMemoryProjectionPort,
  createForegroundProtectedAgentMemoryRepository,
  createForegroundProtectedAgentMemoryScopeLifecyclePort,
  createForegroundProtectedAgentMemoryToolRevalidator,
  createProtectedAgentScopeCloseLifecycleHandler,
  type ForegroundProtectedAgentMemoryToolRevalidator,
  type ForegroundProtectedAgentMemoryExactAccessPlan,
} from "./memory/foreground-protected-agent-memory-session";
export {
  createForegroundDomainMemoryExactAccess,
  createForegroundDomainProtectedAgentMemoryAccessPort,
  type ForegroundDomainMemoryAccessHead,
  type ForegroundDomainMemoryExactAccessPublication,
  type PreparedForegroundDomainMemoryExactAccess,
} from "./memory/foreground-domain-memory-exact-access";
export {
  createProtectedAgentScopeCloseTransition,
  runProtectedAgentScopeCloseWorker,
  type ProtectedAgentScopeCloseAttempt,
  type ProtectedAgentScopeCloseTransitionResult,
  type ProtectedAgentScopeCloseWorkerResult,
} from "./memory/protected-agent-scope-close-worker";

export { MemoryReviewWorker, type MemoryReviewClaim, type MemoryReviewRepository,
  type MemoryReviewWorkerDeps, type MemoryReviewInput, type AdmittedMemoryReviewModel, type MemoryReviewPhase,
  type MemoryReviewModelAdmissionOptions, type MemoryReviewPublicationState } from "./memory-review/worker";
export {
  memoryReviewOrdinaryPolicyAvailable,
  memoryReviewSourceRevisionFingerprint,
  readMemoryReviewSourceRevisionSnapshot,
  PostgresMemoryReviewRepository,
  selectMemoryReviewPrefix,
  selectIndependentMemoryReviewSuffix,
  type MemoryReviewSourceTurn,
  type MemoryReviewSourceRevision,
} from "./memory-review/repository";
export { memoryReviewAdmission, finishMemoryReviewTurn } from "./memory-review/admission";
export {
  MemoryReviewCheckpointReconciler,
  recoverMemoryReviewTurnsAtStartup,
  readOrdinaryMemoryReviewCheckpoint,
} from "./memory-review/startup-recovery";

export { canResumeSecurityResearchContextFailure } from "./tasks/security-report-recovery";

export {
  assertProtectedTaskJobReferenceV1,
  type ProtectedTaskJobReferenceV1,
} from "./tasks/protected-task-job-reference";
export { foregroundHumanTerminalAdmissionPort } from "./conversation/human-terminal-admission";

export { createDelegatedLocalExecutionPort, readTaskLocalExecutionLineage, type TaskLocalExecutionSource, type DelegatedTaskIdentity } from "./tasks/local-execution-delegation";

export { setTaskLocalExecutionSourceComposition, resolveTaskLocalExecutionPort, isTaskLocalExecutionTargetAvailable, isTaskLocalExecutionOfflineSourceReady } from "./tasks/local-execution-delegation";
export { streamDeepResearchReport, type DeepResearchReportStream } from "./executors/deep-research-executor";

export { getCurrentExternalRoomExecution, type ExternalRoomExecutionContext, type ExternalRoomExecutionCandidate, type ExternalRoomJobReference } from "./external-room-execution";

export { createHmacProfileSoulFingerprint, installForegroundAuthoredFingerprintPort, uninstallForegroundAuthoredFingerprintPort, foregroundProfileSoulFingerprint, type ProfileSoulFingerprintInput } from "./executors/foreground-authored-context";

export { extractionModelExposureDependencies, compactionModelExposureDependencies } from "./stenographer/semantic-adapter";
export { createRoomSideModelInvoker } from "./stenographer/model-invoker";
export type { AdmittedStenographerModel } from "./stenographer/ordinary-stenographer-data-operation";

export {
  resolveAcceptedOrdinaryCompactionCoordinates,
  resolveCurrentOrdinaryCompactionCoordinates,
  retireDigestBoundExtractionGrant,
  retireDigestBoundCompactionGrant,
  retireLegacyExtractionGrantForLateReceipt,
  type ExtractionClaim,
  type CompactionClaim,
} from "./stenographer/repository";

export type { AdmitReflectionMemoryModelRequest, AdmittedReflectionMemoryModel } from "./reflection/production-reflection-memory";
