import type { EncryptionCoverageEntry } from "../src/model";
import type { DtoDeclaration } from "../src/node/dto-inventory";
import { REVIEWED_PROOF_FIXTURE_WRITERS } from "./reviewed-reflection-proof-fixtures";

const GET_RECOVERY_ROUTE =
  "http:request_response:GET /api/admin/memory-recovery";
const POST_RECOVERY_ROUTE =
  "http:request_response:POST /api/admin/memory-recovery";
const MEMORY_STATUS_ROUTE =
  "http:request_response:GET /api/admin/memory-status";

const JOURNAL_RETIREMENT_ROUTE = "http:request_response:POST /api/admin/journal-owner-retirement";
const OWNER_RETIREMENT_ROUTE = "http:request_response:POST /api/admin/memory-owner-retirement";

const REVIEWED_MANUAL_RECOVERY_DTO_LOCATORS = new Set([
  GET_RECOVERY_ROUTE,
  POST_RECOVERY_ROUTE,
  MEMORY_STATUS_ROUTE,
  OWNER_RETIREMENT_ROUTE,
  JOURNAL_RETIREMENT_ROUTE,
  "http:request_response:GET /api/admin/reflection-status",
  "http:request_response:GET /api/admin/stenographer-status",
]);

export const REVIEWED_MANUAL_RECOVERY_DTO_DECLARATIONS:
  readonly DtoDeclaration[] = [
  {
    observationId:
      "wire.http.request.response.get.api.admin.memory.recovery.pmqz63",
    locator: GET_RECOVERY_ROUTE,
    structuralSignatures: [
      "request.query:{execution?:string}",
      "request.query:{progress?:string}",
      "response.body:{error:string}",
      "response.body:{run:{memory?:{derivedRepair?:{retired:number;sourcesQueued:number;summariesQueued?:number};held:number;queued:number;state:\"assessed\"}|{state:\"paused\"}|{state:\"unavailable\"};observedThrough:string;progress?:{memory?:{held:number;queued:number;revisiting:boolean};reflection?:{held:number;queued:number;revisiting:boolean};stenographer?:{held:number;queued:number;revisiting:boolean}};reflection?:{derivedRepair?:{retired:number;sourcesQueued:number;summariesQueued?:number};held:number;queued:number;state:\"assessed\"}|{state:\"paused\"}|{state:\"unavailable\"};reflectionExecution?:{completed:number;held:number;lastProgressAt?:string;nextRetryAt?:string;readyInputs:number;replaced:number;requiredInputs:number;retryScheduled:number;total:number;waiting:number};requestId:string;stenographer?:{derivedRepair?:{retired:number;sourcesQueued:number;summariesQueued?:number};held:number;queued:number;state:\"assessed\"}|{state:\"paused\"}|{state:\"unavailable\"}}}",
    ],
    arbitraryPayloads: [],
  },
  {
    observationId:
      "wire.http.request.response.post.api.admin.memory.recovery.1sbu2fl",
    locator: POST_RECOVERY_ROUTE,
    structuralSignatures: [
      "response.body:{error:string}",
      "response.body:{memory?:{derivedRepair?:{retired:number;sourcesQueued:number;summariesQueued?:number};held:number;queued:number;state:\"assessed\"}|{state:\"paused\"}|{state:\"unavailable\"};observedThrough:string;progress?:{memory?:{held:number;queued:number;revisiting:boolean};reflection?:{held:number;queued:number;revisiting:boolean};stenographer?:{held:number;queued:number;revisiting:boolean}};reflection?:{derivedRepair?:{retired:number;sourcesQueued:number;summariesQueued?:number};held:number;queued:number;state:\"assessed\"}|{state:\"paused\"}|{state:\"unavailable\"};reflectionExecution?:{completed:number;held:number;lastProgressAt?:string;nextRetryAt?:string;readyInputs:number;replaced:number;requiredInputs:number;retryScheduled:number;total:number;waiting:number};requestId:string;stenographer?:{derivedRepair?:{retired:number;sourcesQueued:number;summariesQueued?:number};held:number;queued:number;state:\"assessed\"}|{state:\"paused\"}|{state:\"unavailable\"}}",
    ],
    arbitraryPayloads: [],
  },
  {
    observationId: "wire.http.request.response.get.api.admin.memory.status.cl6oda",
    locator: MEMORY_STATUS_ROUTE,
    structuralSignatures: [
      "request.query:{ownerRetirement?:string;recovery?:string}",
      "response.body:{current:{accumulating:number;blocked:number;caughtUp:number;due:number;oldestOverdueMs?:number;processing:number;retrying:number;safelyRetryable:number};enabled:boolean;encryption:{available:boolean;mode:\"fallback\"|\"ordinary\"|\"strict\"};exitFlush:\"not_scheduled\";followUpPending:number;generatedAt:string;health:\"degraded\"|\"delayed\"|\"healthy\"|\"paused\"|\"unavailable\"|\"waiting\";heldTurns?:{inputTooLarge:number;sourceChanged:number};last24h:{completedReviews?:number;created?:number;demoted?:number;failures?:number;lastReviewDurationMs?:number;noChangeReviews?:number;promoted?:number;replaced?:number};lastAttemptAt?:string;lastSuccessfulReviewAt?:string;model:{available:boolean;id?:string;provider?:string;source:\"conductor\"|\"server\"};ownerRetirement?:{disabledOwnerHolds:number;retired:number};recentFailures:{code:\"authority_or_source_unavailable\"|\"cancelled\"|\"embedding_failed\"|\"execution_unavailable\"|\"input_too_large\"|\"invalid_proposal\"|\"iteration_exhausted\"|\"memory_unavailable\"|\"model_unavailable\"|\"provider_failed\"|\"provider_outcome_unknown\"|\"publication_uncertain\"|\"source_changed\"|\"source_or_lease_changed\"|\"storage_failed\"|\"unknown\";nextRetryAt?:string;occurredAt:string;phase:\"access\"|\"effects\"|\"input\"|\"model\"|\"publication\"|\"reconciliation\"|\"unknown\";retryable:boolean}[];trackedSince?:string;window:{since:string;until:string}}",
      "response.body:{error:string}",
    ],
    arbitraryPayloads: [],
  },
  {
    observationId: "wire.http.request.response.get.api.admin.reflection.status.eqtoyg",
    locator: "http:request_response:GET /api/admin/reflection-status",
    structuralSignatures: [
      "request.query:{assessment?:string;embeddings?:string;journalCapacity?:string;ownerHolds?:string;recovery?:string;retired?:string}",
      "response.body:{assessmentReasons?:{disabledSourceOwner:number;incompleteSourceExposure:number;limited:boolean;requiresOrganizer:number;staleAfterDependencyLoss?:number};current:{backlog:number;checkpointed:number;claimed:number;complete:number;currentParentViolations:number;deferred:number;disabledOwnerHolds?:number;due:number;maximumAttempts:number;maximumRecoveryRound:number;oldestOverdueMs:number;quarantined:number;recoveryEligible:number;staleLeases:number;totalRecords:number};currentFailures:{attemptCount:number;cause?:\"access_unavailable\"|\"capacity\"|\"invalid_output\"|\"missing_proof\"|\"missing_source\"|\"provider_unavailable\"|\"stale_input\"|\"storage_unavailable\"|\"timeout\"|\"unknown\";errorCode:\"authority_unavailable\"|\"candidate_unavailable\"|\"embedding_unavailable\"|\"invalid_model_output\"|\"projection_unavailable\"|\"publication_unavailable\"|\"record_unavailable\"|\"retry_exhausted\"|\"unexpected_failure\";occurredAt:string;phase?:\"authority\"|\"candidate\"|\"model\"|\"organization\"|\"projection\"|\"publication\"|\"unknown\";stage:\"authority_projection\"|\"organization\"|\"search_projection\"}[];generatedAt:string;health:\"degraded\"|\"delayed\"|\"healthy\";last24h:{completedWork:number;syntheticParentsCreated:number};lastCompletedAt?:string;nextRecoveryAt?:string;projections:{availableRecords:number;current:number;incompatible:number;pending:number;pendingDisabledOwner?:number};protectedAuthority?:{current:{awaitingEligibleDeviceAndKeys:string;awaitingRecipient:string;readyOrRunning:string;reconciliationPending:string;retirementPending:string;terminalOrStale:string;verifiedAuthority:string};dtoVersion:1;last24h:{terminalOrStale:string;verifiedAuthority:string};scope:\"authority_maintenance_only\"};providerSucceededResultMissing?:number;quarantinedByReason?:{capacity?:number;embeddingUnavailable?:number;invalidSelection:number;journalCapacity?:number;missingAuthority:number;stalePlan?:number;unavailableSource?:number;unknown?:number};resumedFromSavedProposal?:number;retiredProviderOutcomes?:number;scheduler:{amplification:\"normal\"|\"pressure\"|\"watch\";backlog:{oldestAgeMs:number;size:number};lastPoll?:{authorityElapsedMs:number;candidateElapsedMs:number;candidatesOpened:number;capacityOutcomes:number;claims:number;crossRoomCompletions:number;crossRoomPlans:number;databaseWork:number;deterministicNoChanges:number;elapsedMs:number;modelCalls:number;modelElapsedMs:number;modelFailures:number;noEffectiveAudience:number;protectedExecutionUnavailable:number;publicationElapsedMs:number;sameRoomCompletions:number;sameRoomPlans:number;searchProjectionElapsedMs:number;stalePlans:number;unsupportedAuthorityShapes:number};latency:{crossRoom:{candidate:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number};endToEnd:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number};model:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number};publication:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number};queue:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number}};sameRoom:{candidate:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number};endToEnd:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number};model:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number};publication:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number};queue:{maximumMs:number;p50Ms:number;p90Ms:number;samples:number}}};nextEligiblePollAt?:string;pauseReason?:\"backlog_growth\"|\"elapsed_budget\"|\"recursive_amplification\"|\"repeated_failure\";recoveryIntervalMs:number;state:\"cooldown\"|\"disabled\"|\"pressure_paused\"|\"running\";window:{admitted:number;completed:number;created:number;polls:number}};stages:{authorityProjection:number;organization:number;searchProjection:number};unresolvedProviderOutcomes?:number;window:{since:string;until:string}}",
      "response.body:{error:string}",
    ],
    arbitraryPayloads: [],
  },
  {
    observationId: "wire.http.request.response.get.api.admin.stenographer.status.v9h5bb",
    locator: "http:request_response:GET /api/admin/stenographer-status",
    structuralSignatures: [
      "request.query:{holds?:string;isolatedEvents?:string;recovery?:string;retirements?:string;sources?:string}",
      "response.body:{changedInputHolds?:number;compaction:{awaitingRooms:number;lastCompletedAt?:string;oldestOverdueMs:number;processingRooms:number;retryingRooms:number;staleLeases:number};current:{accumulatingRooms:number;caughtUpRooms:number;dueRooms:number;eligibleRooms:number;historicalCompletedRooms:number;historicalPendingRooms:number;oldestOverdueMs:number;processingRooms:number;rebuildingRooms:number;retryingRooms:number;staleLeases:number};disabledSourceOwnerRooms?:number;generatedAt:string;health:\"degraded\"|\"delayed\"|\"healthy\";isolatedHistoryEvents?:number;journal:{projectedBodyCodePointsMax?:number;projectedBodyCodePointsP50?:number;projectedBodyCodePointsP95?:number};last24h:{completedExtractionBatches:number;eventsWritten:number;extractionBatchesWithErrors:number;extractionDurationP50Ms?:number;extractionDurationP95Ms?:number;retriedExtractionBatches:number;zeroEventExtractionBatches:number};recentFailures:{attemptCount:number;errorCode:\"input_authority_unavailable\"|\"input_evidence_changed\"|\"input_too_large\"|\"invalid_output\"|\"lease_lost\"|\"persistence\"|\"provider\"|\"provider_outcome_unknown\"|\"timeout\"|\"unknown\";modelId?:string;occurredAt:string;stage:\"compaction\"|\"extraction\"}[];retiredOwnerWindows?:number;staleAuthorizedSourceRooms?:number;unresolvedProviderOutcomes?:number;window:{since:string;until:string}}",
      "response.body:{error:string}",
    ],
    arbitraryPayloads: [],
  },
  {
    observationId: "wire.http.request.response.post.api.admin.memory.owner.retirement.rl8qr3",
    locator: OWNER_RETIREMENT_ROUTE,
    structuralSignatures: [
      "response.body:{commitment:string;count:number}",
      "response.body:{error:string}",
    ],
    arbitraryPayloads: [],
  },
  {
    observationId: "wire.http.request.response.post.api.admin.journal.owner.retirement.bakk4r",
    locator: JOURNAL_RETIREMENT_ROUTE,
    structuralSignatures: ["response.body:{commitment:string;count:number}", "response.body:{error:string}"],
    arbitraryPayloads: [],
  },
];

export function reviewedManualRecoveryDtoReplacements(
  declarations: readonly DtoDeclaration[],
): readonly DtoDeclaration[] {
  return [
    ...declarations.filter((entry) =>
      !REVIEWED_MANUAL_RECOVERY_DTO_LOCATORS.has(entry.locator)
    ),
    ...REVIEWED_MANUAL_RECOVERY_DTO_DECLARATIONS,
  ];
}

const JOURNAL_ISOLATION_TABLE = "public.room_journal_event_isolations";
const JOURNAL_ISOLATION_FIELDS = ["event_id", "room_id", "reason", "observed_at"] as const;
const JOURNAL_RETIREMENT_TABLE = "public.room_journal_owner_retirements";
const JOURNAL_RETIREMENT_FIELDS = ["batch_id", "room_id", "rebuild_generation", "from_message_id_exclusive",
  "through_message_id_inclusive", "source_ids", "owner_id", "disabled_at", "source_commitment", "preview_commitment",
  "authorized_by", "policy_version", "retired_at"] as const;
const RETIREMENT_TABLE = "public.memory_review_owner_retirements";
const RETIREMENT_FIELDS = ["generation_id", "turn_id", "attempt_id", "owner_id", "disabled_at", "source_commitment",
  "preview_commitment", "policy_version", "authorized_by", "retired_at", "retired_source_ids"] as const;
const PROOF_WAIT_FIELDS = ["waiting_proof_target", "waiting_proof_generation"] as const;
const RUN_TABLE = "public.memory_recovery_runs";
const RUN_FIELDS = [
  "authorized_by",
  "id",
  "memory",
  "observed_through",
  "reflection",
  "stenographer",
  "progress",
] as const;

const JOURNAL_TABLE = "public.room_journal_model_recoveries";
const JOURNAL_FIELDS = [
  "authorized_at",
  "authorized_by",
  "claim_lease_token",
  "claimed_at",
  "id",
  "observed_attempt",
  "observed_failure_at",
  "observed_through",
  "source_changed_at",
  "replacement_input_digest",
  "authorized_input_digest",
  "fresh_service_inputs",
  "rebuild_generation",
  "room_id",
  "source_batch_id",
  "spent_at",
  "target_model_id",
  "work_id",
  "work_kind",
] as const;

const SUMMARY_TABLE = "public.reflection_summary_recoveries";
const SUMMARY_FIELDS = ["recovery_id","record_id","source_generation","sibling_id","sibling_generation",
  "usage_event_id","original_binding","charge_fingerprint","source_fingerprint","service_model_id",
  "authorized_by","observed_through","authorized_at"] as const;
const ASSESSMENT_TABLE = "public.reflection_record_fresh_assessments";
const ASSESSMENT_FIELDS = [
  "recovery_id", "record_id", "source_generation", "fresh_generation", "original_binding",
  "original_state", "original_reason", "observed_family", "usage_event_id", "original_charge",
  "source_fingerprint", "authorized_by", "observed_through", "authorized_at",
] as const;
const REFLECTION_TABLE = "public.reflection_record_semantic_work";
const DEFERRED_TABLE = "public.memory_recovery_deferred_items";
const DEFERRED_FIELDS = ["request_id", "processor", "candidate", "after", "retry_at"] as const;
const EFFECT_TABLE = "public.memory_review_effect_deliveries";
const EFFECT_FIELDS = ["id", "receipt_id", "sequence", "effect_id", "claim_id", "lease_until", "retry_at", "attempt_count", "delivered_at", "last_failure_code", "created_at"] as const;
const TURN_TABLE = "public.memory_review_turns";
const TURN_FIELDS = ["hold_fingerprint", "failure_count"] as const;
const COLD_TABLE = "public.reflection_record_cold_proof_cells";
const COLD_FIELDS = ["root_record_id", "generation", "kind", "cell_key", "expires_at", "proof_target_key", "proof_owner_until"] as const;
const JOURNAL_PROOFS = [
  { table: "public.room_journal_revisions", fields: ["room_id", "revision", "source_transaction"] },
  { table: "public.room_journal_verified_payloads", fields: ["record_id", "representation_generation", "publication_processing_generation"] },
] as const;
const CUTOFF_TABLE = "public.reflection_authority_cutoffs";
const CUTOFF_FIELDS = [
  "terminal_leaf_handle", "pending_since", "expanded_through", "requested_generation",
  "next_boundary_at", "change_transaction", "requires_attachment_check",
] as const;
const RECOVERY_COORDINATES = ["last_recovery_request_id", "last_recovery_generation"] as const;
const REFLECTION_CHECKPOINT = `${REFLECTION_TABLE}.organizer_proposal_checkpoint`;
const REFLECTION_FIELDS = [
  "manual_recovery_authorized_at",
  "manual_recovery_authorized_by",
  "manual_recovery_id",
  "manual_recovery_observed_through",
  "manual_recovery_service_model_id",
  "manual_recovery_source_generation",
  "manual_recovery_spent_at",
] as const;

const SECURITY_TEST =
  "packages/encryption-invariants/tests/integration/reviewed-manual-memory-recovery-security.test.ts";

const SYNTHETIC_INTEGRATION_DATABASE_WRITERS = [
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:insert:public.actors:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:insert:public.namespaces:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:insert:public.rooms:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:insert:public.server_admission:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:insert:public.session_messages:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:insert:public.sessions:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:insert:public.users:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.reflection_record_cold_proof_cells:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.reflection_record_cold_proof_cells:2",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.reflection_record_cold_proof_cells:3",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.reflection_record_cold_proof_cells:4",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.encryption_transition_policy:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.reflection_record_authority_reconciliations:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.reflection_records:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.server_admission:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.server_admission:2",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.session_messages:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#lease:raw_sql:insert:public.reflection_record_semantic_work:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#query:raw_sql:unresolved:unresolved.dynamic_sql:1",
  "packages/reflection-bridge/scripts/run-postgres-integration.ts#assertOrdinaryStenographerPublication:raw_sql:insert:public.room_journal_batches:3",
  "packages/reflection-bridge/scripts/run-postgres-integration.ts#assertOrdinaryStenographerPublication:raw_sql:insert:public.session_messages:3",
  "packages/reflection-bridge/scripts/run-postgres-integration.ts#assertOrdinaryStenographerPublication:raw_sql:update:public.room_journal_state:2",
  "packages/reflection-bridge/scripts/run-postgres-integration.ts#ensureIntegrationActors:raw_sql:insert:public.actors:1",
  "packages/reflection-bridge/scripts/run-postgres-integration.ts#ensureIntegrationActors:raw_sql:insert:public.actors:2",
  "packages/reflection-bridge/scripts/run-postgres-integration.ts#ensureIntegrationActors:raw_sql:insert:public.agents:1",
  "packages/reflection-bridge/scripts/run-postgres-integration.ts#ensureIntegrationActors:raw_sql:insert:public.users:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:insert:public.users:2",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.users:1",
  "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts#assertColdAuthorityProof:raw_sql:update:public.users:2",
  ...REVIEWED_PROOF_FIXTURE_WRITERS.keys(),
] as const;

const SYNTHETIC_INTEGRATION_METADATA_ALLOWLIST = new Map<string, readonly string[]>([
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[27], ["disabled_at"]],
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[28], ["disabled_at"]],
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[3], ["user_id", "admitted"]],
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[11], [
    "mode", "shadow_behavior", "shadow_encryption_started_at", "revision",
  ]],
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[12], ["lease_expires_at"]],
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[13], ["disposition"]],
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[14], ["admitted"]],
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[15], ["admitted"]],
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[17], [
    "record_id", "generation", "completed_generation", "change_reason", "stage",
    "state", "claim_generation", "attempt_count", "lease_token", "lease_expires_at",
  ]],
  [SYNTHETIC_INTEGRATION_DATABASE_WRITERS[21], [
    "lease_token", "lease_expires_at", "updated_at",
  ]],
]);

const RECOVERY_METADATA_DATABASE_WRITERS = [
  {
    locator: "packages/runtime/src/stenographer/repository.ts#renewStenographerProviderLease:raw_sql:update:public.room_journal_state:1",
    owner: "packages/runtime",
    allowlist: ["lease_expires_at", "compaction_lease_expires_at"],
    reason: "The ordinary Journal provider call renews only its own unexpired extraction or compaction lease deadline.",
  },
  {
    locator:
      "packages/reflection-bridge/src/server/postgres-cold-authority-proof.ts#sweepExpired:raw_sql:delete:public.reflection_record_cold_proof_cells:1",
    owner: "packages/reflection-bridge",
    allowlist: ["row_deletion"],
    reason:
      "The bounded expiry sweep deletes only expired server-encrypted cold-proof cells whose live manifest no longer protects them; it writes no plaintext or replacement value.",
  },
  {
    locator:
      "packages/runtime/src/memory-review/repository.ts#drainEffects:raw_sql:update:public.memory_review_effect_deliveries:1",
    owner: "packages/runtime",
    allowlist: ["claim_id", "lease_until", "retry_at", "attempt_count"],
    reason:
      "The delivery claim updates only an opaque worker claim UUID, lease and retry timestamps, and an attempt counter before reading the already classified receipt effect.",
  },
  {
    locator: "packages/reflection-bridge/src/server/postgres-semantic-work-store.ts#claimNext:raw_sql:update:public.reflection_record_cold_proof_cells:1",
    owner: "packages/reflection-bridge",
    allowlist: ["proof_owner_until"],
    reason: "A dispatch can extend only the ownership deadline of a retained manifest for the claimed root, generation and target. Its server-encrypted evidence and expiry remain unchanged.",
  },
] as const;

function metadataEntries(input: {
  readonly id: string;
  readonly table: string;
  readonly fields: readonly string[];
  readonly owner: string;
  readonly readers: readonly string[];
  readonly writers: readonly string[];
  readonly retention: string;
  readonly tests: readonly string[];
  readonly reason: string;
  readonly includeTable: boolean;
}): readonly EncryptionCoverageEntry[] {
  const locators = input.includeTable
    ? [input.table, ...input.fields.map((field) => `${input.table}.${field}`)]
    : input.fields.map((field) => `${input.table}.${field}`);
  return locators.map((locator, index): EncryptionCoverageEntry => ({
    id: `db.manual-memory-recovery.${input.id}.${index + 1}`,
    surface: "db",
    locator,
    owner: input.owner,
    readers: input.readers,
    writers: input.writers,
    migrationState: "not_applicable",
    retention: input.retention,
    testEvidence: [...input.tests, SECURITY_TEST],
    classification: "bounded_metadata",
    metadataAllowlist: locator === input.table
      ? [...input.fields]
      : [locator.slice(input.table.length + 1)],
    plaintextReason: input.reason,
  }));
}

export const REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE:
  readonly EncryptionCoverageEntry[] = [
  ...SYNTHETIC_INTEGRATION_DATABASE_WRITERS.map(
    (locator, index): EncryptionCoverageEntry => {
      const common = {
        id: `db.manual-memory-recovery.synthetic-integration-writer.${index + 1}`,
        surface: "db" as const,
        locator,
        owner: "packages/reflection-bridge",
        readers: ["packages/reflection-bridge/scripts"],
        writers: ["packages/reflection-bridge/scripts"],
        migrationState: "not_applicable" as const,
        retention:
          "Disposable integration-database lifetime only; the runner refuses non-test-looking database URLs.",
        testEvidence: [SECURITY_TEST],
      };
      const fields = REVIEWED_PROOF_FIXTURE_WRITERS.get(locator);
      const metadataAllowlist = fields === "public" ? undefined : fields ?? SYNTHETIC_INTEGRATION_METADATA_ALLOWLIST.get(locator);
      if (metadataAllowlist) return {
        ...common,
        classification: "bounded_metadata",
        metadataAllowlist,
        plaintextReason:
          "This exact integration-only writer changes only the enumerated synthetic authority, lease, lifecycle, or encryption-mode coordinates in a disposable database. It receives no product content or operator input.",
      };
      return {
        ...common,
        classification: "public",
        plaintextReason:
          "This exact integration-only writer creates or mutates fixed synthetic fixture identities, labels, statements, source text, dummy manifest bytes, or sealed-byte tamper evidence in a disposable database. It is not imported by product runtime code and cannot receive customer or operator content.",
      };
    },
  ),
  ...RECOVERY_METADATA_DATABASE_WRITERS.map(
    (writer, index): EncryptionCoverageEntry => ({
      id: `db.manual-memory-recovery.operational-writer.${index + 1}`,
      surface: "db",
      locator: writer.locator,
      owner: writer.owner,
      readers: [writer.owner],
      writers: [writer.owner],
      migrationState: "not_applicable",
      retention: "Bound to the owning recovery work lifecycle.",
      testEvidence: [SECURITY_TEST],
      classification: "bounded_metadata",
      metadataAllowlist: [...writer.allowlist],
      plaintextReason: writer.reason,
    }),
  ),
  ...JOURNAL_PROOFS.flatMap(({ table, fields }) => metadataEntries({
    id: table.split(".")[1]!.replaceAll("_", "-"),
    table, fields, includeTable: true, owner: "packages/db",
    readers: ["packages/db/src/queries/reflection-sources.ts",
      "packages/reflection-bridge/src/server/postgres-foreground-journal-coordinates.ts"],
    writers: ["packages/db/src/migrations/0433_slimy_mysterio.sql",
      "packages/db/src/migrations/0434_journal_message_boundaries.sql",
      "packages/db/src/migrations/0435_journal_recovery_fences.sql",
      "packages/reflection-bridge/src/server/postgres-foreground-journal-payload-proof.ts"],
    retention: "Revisions follow the Room lifetime. Verified payloads expire on replacement or deletion of their bound coordinates.",
    tests: ["packages/db/tests/integration/foreground-journal-revisions.integration.test.ts",
      "packages/server/tests/integration/foreground-native-journal.integration.test.ts"],
    reason: "Only an opaque Room or Record key, a random revision, a transaction marker and generation counters support immediate invalidation. The product role checks the current audience separately. No statement, model input, grant or cryptographic key is stored.",
  })),
  ...metadataEntries({
    id: "authority-cutoffs",
    table: CUTOFF_TABLE,
    fields: CUTOFF_FIELDS,
    includeTable: true,
    owner: "packages/db",
    readers: [
      "packages/reflection-bridge/src/server/postgres-authority-attachments.ts",
      "packages/reflection-bridge/src/server/postgres-authority-store.ts",
      "packages/server/src/lib/reflection-recovery-progress.ts",
    ],
    writers: [
      "packages/db/src/migrations/0426_reflection_authority_cutoffs.sql",
      "packages/db/src/migrations/0427_reflection_attachment_check.sql",
      "packages/db/src/migrations/0430_reflection_attachment_wake.sql",
      "packages/db/src/migrations/0431_reflection_cutoff_protocol.sql",
    ],
    retention: "The server retains one lock and invalidation boundary per leaf. Completing expansion clears the cursor and pending timestamp. The attachment check survives reattachment.",
    tests: [
      "packages/db/tests/unit/reflection-authority-cutoffs.test.ts",
      "packages/db/tests/integration/reflection-authority-cutoffs.integration.test.ts",
    ],
    reason: "The product-only fence holds a portable leaf identifier, Record cursor, source generation, database transaction identifier, timestamps and an attachment flag. It can reveal a change or future access boundary, but contains no source content, permission list, prompt or key.",
  }),
  ...metadataEntries({
    id: "missing-attachment-wake",
    table: "public.reflection_record_authority_projections",
    fields: ["missing_attachment_key"],
    includeTable: false,
    owner: "packages/reflection-bridge",
    readers: ["packages/db/src/migrations/0430_reflection_attachment_wake.sql"],
    writers: ["packages/reflection-bridge/src/server/postgres-authority-store.ts"],
    retention: "The denied projection retains the digest through its normal lifecycle. Only current projections participate in scheduling.",
    tests: ["packages/db/tests/integration/reflection-authority-cutoffs.integration.test.ts"],
    reason: "This internal SHA-256 digest of two UUIDs allows correlation with a known Memory and namespace pair. It schedules rechecks only and holds no source text, access grant or cryptographic secret.",
  }),
  ...metadataEntries({
    id: "reflection-execution",
    table: REFLECTION_TABLE,
    fields: RECOVERY_COORDINATES,
    includeTable: false,
    owner: "packages/reflection-bridge",
    readers: ["packages/server/src/lib/reflection-recovery-progress.ts"],
    writers: [
      "packages/reflection-bridge/src/server/postgres-semantic-work-store.ts",
      "packages/reflection-bridge/src/server/postgres-derived-record-lineage-repair.ts",
      "packages/reflection-bridge/src/server/fresh-reflection-assessment.ts",
    ],
    retention: "The most recent admission replaces the request UUID and generation together. Both are removed with the work row.",
    tests: [
      "packages/reflection-bridge/tests/unit/postgres-semantic-work-store.test.ts",
      "packages/server/tests/integration/manual-reflection-recovery.integration.test.ts",
    ],
    reason: "The request UUID and admitted generation link work to aggregate recovery progress. They carry no access grant, billing approval, Record payload or model input.",
  }),
  ...metadataEntries({
    id: "db.manual-memory-recovery.single-summary", table: SUMMARY_TABLE, fields: SUMMARY_FIELDS, includeTable: true,
    owner: "packages/reflection-bridge",
    readers: ["packages/reflection-bridge/src/server/single-summary-recovery.ts"],
    writers: ["packages/reflection-bridge/src/server/postgres-semantic-work-store.ts"],
    retention: "Immutable operator and billing evidence survives subsequent Record generations.",
    tests: ["packages/server/tests/integration/manual-reflection-recovery.integration.test.ts"],
    reason: "Record and sibling identifiers and generations, original service binding and usage identifier, selected service model, operator and timestamps, a charge digest and a keyed equality digest of the approved source and access versions.",
  }),
  ...metadataEntries({
    id: "db.manual-memory-recovery.fresh-assessment",
    table: ASSESSMENT_TABLE,
    fields: ASSESSMENT_FIELDS,
    owner: "packages/reflection-bridge",
    readers: ["packages/reflection-bridge/src/server/fresh-reflection-assessment-claim.ts"],
    writers: ["packages/reflection-bridge/src/server/postgres-semantic-work-store.ts"],
    retention: "Immutable evidence survives later Record generations and source deletion for the life of the database.",
    tests: ["packages/server/tests/integration/manual-reflection-recovery.integration.test.ts"],
    reason: "The receipt records one approved Record and generation, up to eight observed Record identities and terminal dispositions, the original service binding and input commitment, the settled operation and request identifiers, provider route, model, exact charge and settlement time, a current source and audience equality digest, and the new authorization coordinates. The digest can expose equality to a holder of the inputs.",
    includeTable: true,
  }),
  ...metadataEntries({
    id: "journal-event-isolation", table: JOURNAL_ISOLATION_TABLE, fields: JOURNAL_ISOLATION_FIELDS, includeTable: true,
    owner: "packages/reflection-bridge",
    readers: ["packages/reflection-bridge/src/server/postgres-journal-isolation.ts", "packages/db/src/queries/stenographer-status.ts"],
    writers: ["packages/reflection-bridge/src/server/postgres-journal-isolation.ts"],
    retention: "Verification clears a recovered event's marker. Deleting the Room or event also removes its marker.",
    tests: ["packages/runtime/tests/integration/m230-journal-rebuild.integration.test.ts", "packages/db/tests/integration/bolter-migration-privileges.integration.test.ts"],
    reason: "The Room and event UUIDs identify the damaged history. A closed reason distinguishes a failed record check from a failed predecessor check, and a timestamp records the observation.",
  }),
  ...metadataEntries({
    id: "journal-owner-retirement", table: JOURNAL_RETIREMENT_TABLE, fields: JOURNAL_RETIREMENT_FIELDS, includeTable: true,
    owner: "packages/server",
    readers: ["packages/server/src/lib/disabled-owner-journal-retirement.ts", "packages/db/src/queries/stenographer-disabled-source-authority.ts", "packages/db/src/queries/stenographer-status.ts"],
    writers: ["packages/server/src/lib/disabled-owner-journal-retirement.ts"],
    retention: "Immutable across later account changes and Room rebuild generations.",
    tests: ["packages/server/tests/integration/manual-journal-recovery.integration.test.ts"],
    reason: "Administrative receipt for an exact ordinary Journal batch and its source IDs, Room and generation, disabled Human, operator, timestamps, and equality commitments to source and billing metadata.",
  }),
  ...metadataEntries({
    id: "owner-retirement", table: RETIREMENT_TABLE, fields: RETIREMENT_FIELDS, includeTable: true, owner: "packages/server",
    readers: ["packages/server/src/lib/disabled-owner-review-retirement.ts", "packages/db/src/queries/memory-review-status.ts", "packages/db/src/migrations/0418_guard_retired_memory_source_replay.sql"],
    writers: ["packages/server/src/lib/disabled-owner-review-retirement.ts", "packages/db/src/migrations/0418_guard_retired_memory_source_replay.sql"],
    retention: "Retained as audit evidence across later account and review generation changes.",
    tests: ["packages/server/tests/integration/disabled-owner-review-retirement.integration.test.ts", "packages/db/tests/integration/memory-review-status.integration.test.ts"],
    reason: "Operator and review coordinates, exact retired message IDs for replay prevention, disablement and authorization times, policy version, and SHA-256 commitments to source metadata and preview membership. Digests reveal equality.",
  }),
  {
    id: "db.manual-memory-recovery.narrowed-organizer-question",
    surface: "db",
    locator: `${REFLECTION_TABLE}.narrowed_organizer_question`,
    owner: "packages/reflection-bridge",
    readers: ["packages/reflection-bridge/src/server/postgres-semantic-work-store.ts", "packages/reflection/src/sleep/durable-executor.ts"],
    writers: ["packages/reflection-bridge/src/server/postgres-semantic-work-store.ts", "packages/db/src/migrations/0425_narrowed_organizer_question.sql"],
    migrationState: "not_applicable",
    retention: "Cleared when the generation changes or the owning semantic work is deleted.",
    testEvidence: ["packages/runtime/tests/integration/reflection-semantic-worker-liveness.integration.test.ts", "packages/reflection/tests/unit/durable-hierarchy-sleep.test.ts", SECURITY_TEST],
    classification: "bounded_metadata",
    metadataAllowlist: ["generation", "omitted", "question"],
    plaintextReason: "A retry compares its work generation and keyed equality commitments to the omitted candidate and retained organizer question. Matching commitments reveal equality within that Record generation.",
  },
  ...metadataEntries({
    id: "proof-wait", table: REFLECTION_TABLE, fields: PROOF_WAIT_FIELDS, includeTable: false, owner: "packages/reflection-bridge",
    readers: ["packages/reflection-bridge/src/server/postgres-semantic-work-store.ts"],
    writers: ["packages/reflection-bridge/src/server/postgres-semantic-work-store.ts"],
    retention: "Retained until the dependency resolves or the owning work changes generation.",
    tests: ["packages/runtime/tests/integration/reflection-semantic-worker-liveness.integration.test.ts"],
    reason: "The opaque proof target and generation correlate repeated work waiting for the same access check.",
  }),
  {
    id: "wire.manual-memory-recovery.owner-retirement", surface: "wire", locator: OWNER_RETIREMENT_ROUTE, owner: "packages/server",
    readers: ["packages/server/src/routes/memory-status.ts"], writers: ["packages/server/src/routes/memory-status.ts"],
    migrationState: "not_applicable", retention: "Administrative request lifetime.",
    testEvidence: ["packages/server/tests/unit/memory-status-route.test.ts"], classification: "bounded_metadata",
    metadataAllowlist: ["action","commitment","count","error"],
    plaintextReason: "An authorized operator submits a closed action and an optional SHA-256 cohort commitment. The response identifies only the cohort commitment and a count.",
  },
  {
    id: "wire.manual-memory-recovery.journal-owner-retirement", surface: "wire", locator: JOURNAL_RETIREMENT_ROUTE, owner: "packages/server",
    readers: ["packages/server/src/routes/memory-status.ts"], writers: ["packages/server/src/routes/memory-status.ts"],
    migrationState: "not_applicable", retention: "Administrative request lifetime.",
    testEvidence: ["packages/server/tests/unit/memory-status-route.test.ts"], classification: "bounded_metadata",
    metadataAllowlist: ["action","commitment","count","error"],
    plaintextReason: "An authorized operator submits a closed action and an optional SHA-256 cohort commitment. The response identifies only the cohort commitment and a count.",
  },
  ...metadataEntries({
    id: "run",
    table: RUN_TABLE,
    fields: RUN_FIELDS,
    owner: "packages/server",
    readers: ["packages/server/src/lib/manual-memory-recovery.ts"],
    writers: ["packages/server/src/lib/manual-memory-recovery.ts"],
    retention:
      "Retained as an idempotent operator-request receipt and lane-result audit record until ordinary server data retirement.",
    tests: [
      "packages/server/tests/integration/manual-memory-recovery.integration.test.ts",
      "packages/server/tests/unit/memory-status-route.test.ts",
    ],
    reason:
      "The product-only run contains one request UUID, one operator UUID, an observation timestamp, three closed lane results containing only state and counts, and internal progress containing the click-time configured service-model identifier for each lane plus a servicing timestamp. It contains no prompt, Memory content, model output, provider response, credential, or cryptographic material.",
    includeTable: true,
  }),
  ...metadataEntries({
    id: "deferred",
    table: DEFERRED_TABLE,
    fields: DEFERRED_FIELDS,
    owner: "packages/server",
    readers: ["packages/server/src/lib/manual-memory-recovery.ts"],
    writers: ["packages/server/src/lib/manual-memory-recovery.ts"],
    retention: "Removed on successful revisit or when the owning operator request is deleted.",
    tests: ["packages/server/tests/integration/manual-memory-recovery.integration.test.ts"],
    reason: "Product-only candidate coordinates identify the item and its predecessor cursor within the original click. The worker stores the lane and next eligible visit time.",
    includeTable: true,
  }),
  ...metadataEntries({
    id: "effect-delivery",
    table: EFFECT_TABLE,
    fields: EFFECT_FIELDS,
    owner: "packages/runtime",
    readers: ["packages/runtime/src/memory-review/repository.ts"],
    writers: ["packages/runtime/src/memory-review/repository.ts"],
    retention: "Bound to the committed receipt by a cascading foreign key.",
    tests: ["packages/runtime/tests/integration/m319-memory-review.integration.test.ts"],
    reason: "The product worker stores the stable operation identifier, order, lease and lifecycle of delivery. The receipt owns its payload.",
    includeTable: true,
  }),
  ...metadataEntries({
    id: "journal-scan",
    table: "public.room_journal_state",
    fields: ["extraction_scan_progress"],
    owner: "packages/runtime",
    readers: ["packages/runtime/src/stenographer/repository.ts", "packages/db/src/queries/stenographer-status.ts"],
    writers: ["packages/runtime/src/stenographer/repository.ts"],
    retention: "Belongs to one Room and journal cursor. Later windows replace the checkpoint. Reacquisition clears the disabled-source marker.",
    tests: ["packages/runtime/tests/unit/stenographer-repository-parameters.test.ts", "packages/runtime/tests/integration/m230-journal-rebuild.integration.test.ts"],
    reason: "The optional hold identifies a lane and exact message/owner pairs. Stores a version and separate live/historical lane checkpoints containing integer message coordinates and counts, the newest eligible source timestamp, and a content-derived authority token used only to invalidate stale progress. The token can reveal equality of authority observations; source bodies, audience lists and model output stay outside the checkpoint.",
    includeTable: false,
  }),
  ...metadataEntries({
    id: "turn-hold",
    table: TURN_TABLE,
    fields: TURN_FIELDS,
    owner: "packages/runtime",
    readers: ["packages/runtime/src/memory-review/repository.ts"],
    writers: ["packages/runtime/src/memory-review/repository.ts"],
    retention: "Held on the owning review turn until its state changes or the turn is pruned.",
    tests: ["packages/runtime/tests/integration/m319-memory-review.integration.test.ts"],
    reason: "The source digest reveals equality of repeated source observations. The versioned capacity hold also records the selected model identifier, token budget and funding class. The turn records a failure counter. Neither the source digest nor the planning fields carry prompt text or provider output.",
    includeTable: false,
  }),
  ...metadataEntries({
    id: "journal",
    table: JOURNAL_TABLE,
    fields: JOURNAL_FIELDS,
    owner: "packages/runtime",
    readers: [
      "packages/runtime/src/stenographer/repository.ts",
      "packages/server/src/lib/request-manual-journal-recovery.ts",
      "packages/server/src/lib/stenographer-memory-funding.ts",
    ],
    writers: [
      "packages/runtime/src/stenographer/repository.ts",
      "packages/server/src/lib/request-manual-journal-recovery.ts",
    ],
    retention:
      "Retained with the owning Journal work as authorization and consumption evidence; Room deletion cascades the receipt.",
    tests: [
      "packages/server/tests/integration/manual-journal-recovery.integration.test.ts",
      "packages/server/tests/unit/request-manual-journal-recovery.test.ts",
    ],
    reason:
      "The product-only receipt contains exact Journal work coordinates, attempt and rebuild counters, a configured model identifier, operator and lease UUIDs, lifecycle timestamps, a fresh-service-input flag, and fixed 64-hex SHA-256 equality commitments over the exact compaction input. The content-derived commitments can disclose repeat-input equality, are retained only to fence authorization to the reviewed input, and are never used as encryption or authentication keys. The receipt contains no Journal text, reversible model input, model output, provider response, credential, or cryptographic key material.",
    includeTable: true,
  }),
  ...metadataEntries({
    id: "reflection",
    table: REFLECTION_TABLE,
    fields: REFLECTION_FIELDS,
    owner: "packages/reflection-bridge",
    readers: [
      "packages/reflection-bridge/src/server/postgres-semantic-work-store.ts",
    ],
    writers: [
      "packages/reflection-bridge/src/server/postgres-semantic-work-store.ts",
    ],
    retention:
      "Retained on the exact semantic-work generation as authorization and consumption evidence; later canonical admission clears the marker and Record deletion cascades the work row.",
    tests: [
      "packages/reflection-bridge/tests/unit/postgres-semantic-work-store.test.ts",
      "packages/server/tests/integration/manual-reflection-recovery.integration.test.ts",
    ],
    reason:
      "These fields contain one recovery UUID, one operator UUID, source-generation and configured-model coordinates, and observation, authorization, and consumption timestamps. They contain no Record payload, model input or output, provider response, credential, HMAC key, or commitment secret.",
    includeTable: false,
  }),
  {
    id: "db.manual-memory-recovery.reflection-organizer-checkpoint",
    surface: "db",
    locator: REFLECTION_CHECKPOINT,
    owner: "packages/runtime",
    readers: [
      "packages/runtime/src/reflection/production-reflection-memory.ts",
      "packages/reflection-bridge/src/server/postgres-semantic-work-store.ts",
    ],
    writers: [
      "packages/runtime/src/reflection/production-reflection-memory.ts",
      "packages/reflection-bridge/src/server/postgres-semantic-work-store.ts",
    ],
    migrationState: "ciphertext_only",
    retention:
      "Retained only on the owning ordinary semantic-work generation until completion, replacement admission, or a required fresh calculation clears it.",
    testEvidence: [
      "packages/reflection-bridge/tests/unit/authority-commitment.test.ts",
      "packages/reflection-bridge/tests/unit/postgres-semantic-work-store.test.ts",
      "packages/runtime/tests/integration/reflection-semantic-worker-liveness.integration.test.ts",
      SECURITY_TEST,
    ],
    classification: "server_encrypted",
    representationScope: "ordinary_only",
    supportsEncryptedMode: false,
    keyCustody: "server_instance_commitment_key",
    keyDerivation:
      "HMAC-SHA-256 with nautilo-reflection-organizer-proposal-v1 derives the checkpoint port key; SHA-256 with nautilo-reflection-authority-checkpoint-key-v1 derives the AES key.",
    algorithm: "AES-256-GCM",
    envelopeVersion: 1,
    nonceBytes: 12,
    authenticationTagBytes: 16,
    additionalAuthenticatedData: "nautilo-reflection-authority-checkpoint-v1",
    maximumStoredBytes: 3_407_872,
    plaintextContents:
      "A bounded organizer proposal checkpoint with its exact claim, model, input commitment, application plan token, and authenticated model exposure dependencies.",
    lifecycle:
      "The ordinary semantic worker authenticates and opens the sealed checkpoint only for the exact current claim identity before publication revalidation.",
    clearConditions: [
      "The semantic work completes or settles terminally.",
      "A newer canonical admission replaces the work generation.",
      "Canonical validation requires a fresh organizer calculation.",
      "Deletion of the owning Record cascades the semantic work row.",
    ],
  },
  ...metadataEntries({
    id: "cold-authority-proof",
    table: COLD_TABLE,
    fields: COLD_FIELDS,
    owner: "packages/reflection-bridge",
    readers: ["packages/reflection-bridge/src/server/postgres-cold-authority-proof.ts"],
    writers: ["packages/reflection-bridge/src/server/postgres-cold-authority-proof.ts"],
    retention: "Removed on settlement, invalidation, expiry, or deletion of the owning semantic work.",
    tests: ["packages/reflection-bridge/tests/unit/cold-authority-proof.test.ts"],
    reason: "Product-only coordinates identify the root, generation, closed cell kind, opaque cell key and expiry needed for bounded continuation and cleanup.",
    includeTable: true,
  }),
  {
    id: "db.manual-memory-recovery.cold-authority-proof-cell",
    surface: "db",
    locator: `${COLD_TABLE}.sealed_value`,
    owner: "packages/reflection-bridge",
    readers: ["packages/reflection-bridge/src/server/postgres-cold-authority-proof.ts"],
    writers: ["packages/reflection-bridge/src/server/postgres-cold-authority-proof.ts"],
    migrationState: "ciphertext_only",
    retention: "Temporary proof fragments expire and cascade with the owning work.",
    testEvidence: ["packages/reflection-bridge/tests/unit/cold-authority-proof.test.ts", SECURITY_TEST],
    classification: "server_encrypted",
    representationScope: "ordinary_only",
    supportsEncryptedMode: false,
    keyCustody: "server_instance_commitment_key",
    keyDerivation: "SHA-256 derives the AES key in the nautilo-reflection-authority-checkpoint-key-v1 domain from the instance commitment key.",
    algorithm: "AES-256-GCM",
    envelopeVersion: 1,
    nonceBytes: 12,
    authenticationTagBytes: 16,
    additionalAuthenticatedData: "nautilo-reflection-authority-checkpoint-v1",
    maximumStoredBytes: 262_144,
    plaintextContents: "An epoch, traversal coordinates, evidence stamps or verified leaf handles, bound to the owning root, generation, epoch, cell kind and key.",
    lifecycle: "The leased worker authenticates each sealed fragment and revalidates dependencies before installing any completed proof.",
    clearConditions: ["Completed or invalidated proof.", "Expired generation.", "Deletion of the owning semantic work."],
  },
  ...metadataEntries({
    id: "reflection-checkpoint-resume",
    table: REFLECTION_TABLE,
    fields: ["organizer_proposal_resumed_at"],
    owner: "packages/reflection-bridge",
    readers: ["packages/db/src/queries/reflection-status.ts"],
    writers: ["packages/reflection-bridge/src/server/postgres-semantic-work-store.ts"],
    retention: "Retained on the owning semantic work row as the time of its last saved-proposal recovery.",
    tests: ["packages/runtime/tests/integration/reflection-semantic-worker-liveness.integration.test.ts"],
    reason: "This timestamp records when the worker resumed an organizer proposal.",
    includeTable: false,
  }),
  ...[GET_RECOVERY_ROUTE, POST_RECOVERY_ROUTE].map(
    (locator, index): EncryptionCoverageEntry => ({
      id: `wire.manual-memory-recovery.${index + 1}`,
      surface: "wire",
      locator,
      owner: "packages/server",
      readers: ["packages/server/src/routes/memory-status.ts"],
      writers: ["packages/server/src/routes/memory-status.ts"],
      migrationState: "not_applicable",
      retention: "Authenticated server-operations request lifetime only.",
      testEvidence: [
        "packages/server/tests/unit/memory-status-route.test.ts",
        SECURITY_TEST,
      ],
      classification: "bounded_metadata",
      metadataAllowlist: [
        "requestId",
        "confirmBillableRerun",
        "run",
        "observedThrough",
        "stenographer",
        "reflection",
        "memory",
        "state",
        "queued",
        "held",
        "derivedRepair",
        "retired",
        "sourcesQueued",
        "summariesQueued",
        "progress",
        "revisiting",
        ...(locator === GET_RECOVERY_ROUTE ? ["execution"] : []),
        "reflectionExecution",
        "total",
        "completed",
        "replaced",
        "waiting",
        "retryScheduled",
        "readyInputs",
        "requiredInputs",
        "lastProgressAt",
        "nextRetryAt",
        "error",
      ],
      plaintextReason:
        "The capability-gated route carries one request UUID, literal billable confirmation, observation time, closed lane states and counts, and optional aggregate execution counts and timestamps. It never carries Memory or Journal content, Record payloads, model input or output, provider responses, credentials, or keys.",
    }),
  ),
];

export const MANUAL_MEMORY_RECOVERY_DATABASE_LOCATORS = [
  "public.reflection_record_authority_projections.missing_attachment_key",
  ...JOURNAL_PROOFS.flatMap(({ table, fields }) => [table, ...fields.map(field => `${table}.${field}`)]),
  CUTOFF_TABLE,
  ...CUTOFF_FIELDS.map(field => `${CUTOFF_TABLE}.${field}`),
  ...RECOVERY_COORDINATES.map(field => `${REFLECTION_TABLE}.${field}`),
  `${REFLECTION_TABLE}.narrowed_organizer_question`,
  JOURNAL_ISOLATION_TABLE,
  ...JOURNAL_ISOLATION_FIELDS.map(field => `${JOURNAL_ISOLATION_TABLE}.${field}`),
  JOURNAL_RETIREMENT_TABLE,
  ...JOURNAL_RETIREMENT_FIELDS.map(field => `${JOURNAL_RETIREMENT_TABLE}.${field}`),
  RETIREMENT_TABLE,
  ...RETIREMENT_FIELDS.map(field => `${RETIREMENT_TABLE}.${field}`),
  ...PROOF_WAIT_FIELDS.map(field => `${REFLECTION_TABLE}.${field}`),
  SUMMARY_TABLE,
  ...SUMMARY_FIELDS.map(field => `${SUMMARY_TABLE}.${field}`),
  ASSESSMENT_TABLE,
  ...ASSESSMENT_FIELDS.map(field => `${ASSESSMENT_TABLE}.${field}`),
  RUN_TABLE,
  ...RUN_FIELDS.map((field) => `${RUN_TABLE}.${field}`),
  JOURNAL_TABLE,
  ...JOURNAL_FIELDS.map((field) => `${JOURNAL_TABLE}.${field}`),
  ...REFLECTION_FIELDS.map((field) => `${REFLECTION_TABLE}.${field}`),
  REFLECTION_CHECKPOINT,
  DEFERRED_TABLE,
  ...DEFERRED_FIELDS.map(field => `${DEFERRED_TABLE}.${field}`),
  EFFECT_TABLE,
  ...EFFECT_FIELDS.map(field => `${EFFECT_TABLE}.${field}`),
  "public.room_journal_state.extraction_scan_progress",
  ...TURN_FIELDS.map(field => `${TURN_TABLE}.${field}`),
  COLD_TABLE,
  ...COLD_FIELDS.map(field => `${COLD_TABLE}.${field}`),
  `${COLD_TABLE}.sealed_value`,
  `${REFLECTION_TABLE}.organizer_proposal_resumed_at`,
  ...SYNTHETIC_INTEGRATION_DATABASE_WRITERS,
  ...RECOVERY_METADATA_DATABASE_WRITERS.map(writer => writer.locator),
] as const;
