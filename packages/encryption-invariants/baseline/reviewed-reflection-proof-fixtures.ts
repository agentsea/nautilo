// Each tuple names one reviewed statement, including its exact occurrence.
// "public" is reserved for synthetic labels, source text or dummy cell bytes.
// Never infer a classification from a file prefix or a table name.
type FixtureStatement = readonly [string, readonly string[] | "public"];

function fixture(file: string, statements: readonly FixtureStatement[]) {
  return statements.map(([statement, fields]) =>
    [`packages/reflection-bridge/scripts/${file}.ts#${statement}`, fields] as const);
}

const membership = ["room_id", "actor_id"];
const admission = ["user_id", "admitted"];
const disabled = ["disabled_at"];
const remove = ["row_deletion"];
const ownerDeadline = ["proof_owner_until"];
const claimed = [
  "record_id", "generation", "completed_generation", "change_reason", "stage", "state",
  "claim_generation", "attempt_count", "lease_token", "lease_expires_at", "created_at", "updated_at", "due_since",
];
const projection = ["record_id", "projection_generation", "source_change_generation", "cutoff_processing_state", "current"];
const closure = ["record_id", "terminal_leaf_handle", "closure_generation"];
const edge = ["record_id", "dependency_record_id"];
const hold = ["waiting_reason", "next_attempt_at"];
const claim = ["state", "claim_generation", "waiting_reason", "next_attempt_at", "lease_token", "lease_expires_at"];

export const REVIEWED_PROOF_FIXTURE_WRITERS = new Map([
  ...fixture("cold-authority-proof.integration", [
    ["assertColdAuthorityProof:raw_sql:insert:public.room_members:1", membership],
    ["assertColdAuthorityProof:raw_sql:update:public.server_admission:3", ["admitted"]],
    ["assertColdAuthorityProof:raw_sql:update:public.server_admission:4", ["admitted"]],
    ["assertColdAuthorityProof:raw_sql:update:public.users:3", disabled],
    ["assertColdAuthorityProof:raw_sql:update:public.users:4", disabled],
    ["assertColdAuthorityProof:raw_sql:update:public.users:5", disabled],
    ["assertColdAuthorityProof:raw_sql:update:public.users:6", disabled],
    ["assertColdAuthorityProof:raw_sql:insert:public.reflection_record_authority_blocks:1", ["block_id", "record_id", "disposition"]],
    ["compact:raw_sql:insert:public.room_event_rollups:1", "public"],
  ]),
  ...fixture("journal-message-guards.integration", [
    ["assertJournalMessageGuards:raw_sql:delete:public.session_messages:1", remove],
    ["assertJournalMessageGuards:raw_sql:insert:public.session_messages:1", "public"],
    ["assertJournalMessageGuards:raw_sql:update:public.session_messages:1", "public"],
    ["assertJournalMessageGuards:raw_sql:update:public.session_messages:2", "public"],
    // The test wrapper delegates only the fixed, read-only message digest query.
    ["query:raw_sql:unresolved:unresolved.dynamic_sql:1", "public"],
  ]),
  ...fixture("journal-proof.integration", [
    ["assertJournalProof:raw_sql:delete:public.reflection_record_semantic_work:1", remove],
    ["assertJournalProof:raw_sql:insert:public.reflection_record_successors:1", ["predecessor_record_id", "successor_record_id", "relation"]],
    ["assertJournalProof:raw_sql:insert:public.room_events:1", "public"],
    ["assertJournalProof:raw_sql:update:public.reflection_records:1", ["lifecycle", "processing_generation"]],
    ["assertJournalProof:raw_sql:update:public.room_events:1", "public"],
    ["assertJournalProof:raw_sql:update:public.reflection_record_authority_projections:1", ["cutoff_processing_state", "dirty_since"]],
    ["assertJournalProof:raw_sql:update:public.reflection_record_authority_projections:2", ["cutoff_processing_state", "dirty_since"]],
    ["assertJournalProof:raw_sql:insert:public.reflection_record_authority_blocks:1", ["block_id", "record_id", "disposition"]],
    ["assertJournalProof:raw_sql:insert:public.reflection_record_authority_blocks:2", ["block_id", "record_id", "disposition"]],
    ["compact:raw_sql:insert:public.room_event_rollups:1", "public"],
    ["assertJournalProof:raw_sql:update:public.room_event_rollups:1", "public"],
    ["assertJournalProof:raw_sql:update:public.room_event_rollups:2", "public"],
    ["assertJournalProof:raw_sql:update:public.room_event_rollups:3", "public"],
    ["assertJournalProof:raw_sql:update:public.room_event_rollups:4", "public"],
    ["assertJournalProof:raw_sql:delete:public.session_messages:1", remove],
    ["assertJournalProof:raw_sql:insert:public.actors:1", "public"],
    ["assertJournalProof:raw_sql:insert:public.namespaces:1", "public"],
    ["assertJournalProof:raw_sql:insert:public.room_journal_batches:1", [
      "id", "room_id", "from_message_id_exclusive", "through_message_id_inclusive", "extractor_version",
      "status", "attempt_count", "started_at", "lane", "observation_publication_version",
    ]],
    ["assertJournalProof:raw_sql:insert:public.room_members:1", membership],
    ["assertJournalProof:raw_sql:insert:public.rooms:1", "public"],
    ["assertJournalProof:raw_sql:insert:public.server_admission:1", admission],
    ["assertJournalProof:raw_sql:insert:public.session_messages:1", "public"],
    ["assertJournalProof:raw_sql:insert:public.sessions:1", ["id", "thread_id", "owner_id", "room_id", "message_count"]],
    ["assertJournalProof:raw_sql:insert:public.users:1", "public"],
    ["assertJournalProof:raw_sql:insert:public.users:2", ["name", "email", "handle", "disabled_at"]],
    ["assertJournalProof:raw_sql:insert:public.sessions:2", ["id", "thread_id", "owner_id", "room_id", "message_count"]],
    ["assertJournalProof:raw_sql:update:public.rooms:1", ["human_actor_ids"]],
    ["assertJournalProof:raw_sql:update:public.session_messages:1", "public"],
    ["claim:raw_sql:insert:public.reflection_record_semantic_work:1", claimed],
    ["publish:raw_sql:insert:public.room_events:1", [
      "id", "room_id", "sequence", "kind", "status", "source_message_ids", "source_batch_id", "batch_local_ordinal",
      "extractor_version", "projection_kind", "record_id", "native_attached_at",
    ]],
    ["publish:raw_sql:update:public.room_events:1", ["status"]],
  ]),
  ...fixture("run-postgres-integration", [
    ["<module>:raw_sql:insert:public.room_members:1", [...membership, "room_role"]],
    ["createAccessMapping:raw_sql:insert:public.room_members:1", [...membership, "room_role"]],
  ]),
  ...fixture("self-proof-scheduling.integration", [
    ["assertSelfProofScheduling:raw_sql:delete:public.reflection_record_cold_proof_cells:1", remove],
    ["assertSelfProofScheduling:raw_sql:update:public.reflection_record_cold_proof_cells:1", ownerDeadline],
    ["assertSelfProofScheduling:raw_sql:update:public.reflection_record_cold_proof_cells:2", ownerDeadline],
    ["assertSelfProofScheduling:raw_sql:update:public.reflection_record_semantic_work:1", ["lease_expires_at"]],
    ["assertSelfProofScheduling:raw_sql:update:public.users:1", disabled],
    ["assertSelfProofScheduling:raw_sql:update:public.users:2", disabled],
    ["assertSelfProofScheduling:raw_sql:update:public.users:3", disabled],
    ["assertSelfProofScheduling:raw_sql:update:public.users:4", disabled],
  ]),
  ...fixture("shared-proof-continuity.integration", [
    ["assertSharedProofContinuity:raw_sql:delete:public.reflection_record_cold_proof_cells:1", remove],
    ["assertSharedProofContinuity:raw_sql:update:public.reflection_record_cold_proof_cells:1", ["expires_at"]],
    ["assertSharedProofContinuity:raw_sql:update:public.reflection_record_semantic_work:1", ["next_attempt_at"]],
    ["assertSharedProofContinuity:raw_sql:update:public.reflection_record_semantic_work:2", ["updated_at", "next_attempt_at"]],
    ["assertSharedProofContinuity:raw_sql:update:public.reflection_record_semantic_work:3", ["lease_expires_at"]],
    ["assertSharedProofContinuity:raw_sql:update:public.reflection_record_semantic_work:4", [...claim, "updated_at"]],
    ["assertSharedProofContinuity:raw_sql:update:public.reflection_record_semantic_work:5", [
      "generation", "stage", "state", "waiting_reason", "attempt_count", "next_attempt_at", "due_since", "updated_at",
    ]],
    ["assertSharedProofContinuity:raw_sql:update:public.reflection_record_semantic_work:6", hold],
    ["lease:raw_sql:insert:public.reflection_record_semantic_work:1", claimed],
    ["park:raw_sql:update:public.reflection_record_cold_proof_cells:1", ownerDeadline],
    ["park:raw_sql:update:public.reflection_record_semantic_work:1", [...claim, "due_since", "updated_at"]],
  ]),
  ...fixture("shared-proof-scheduling.integration", [
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_record_authority_dependencies:1", edge],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_record_semantic_work:1", [
      "record_id", "generation", "completed_generation", "change_reason", "stage", "state",
      "waiting_reason", "due_since", "next_attempt_at", "updated_at",
    ]],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_records:2", [
      "record_id", "lifecycle", "structural_height", "producer_policy_version", "processing_generation",
    ]],
    ["assertSharedProofScheduling:raw_sql:update:public.reflection_record_semantic_work:5", ["generation", "stage", "state", "waiting_reason"]],
    ["assertSharedProofScheduling:raw_sql:delete:public.reflection_record_cold_proof_cells:1", remove],
    ["assertSharedProofScheduling:raw_sql:delete:public.reflection_record_cold_proof_cells:2", remove],
    ["assertSharedProofScheduling:raw_sql:delete:public.reflection_record_cold_proof_cells:3", remove],
    ["assertSharedProofScheduling:raw_sql:delete:public.reflection_record_semantic_work:1", remove],
    ["assertSharedProofScheduling:raw_sql:delete:public.reflection_record_semantic_work:2", remove],
    ["assertSharedProofScheduling:raw_sql:delete:public.reflection_record_semantic_work:3", remove],
    ["assertSharedProofScheduling:raw_sql:delete:public.reflection_record_semantic_work:4", remove],
    ["assertSharedProofScheduling:raw_sql:delete:public.reflection_record_semantic_work:5", remove],
    ["assertSharedProofScheduling:raw_sql:delete:public.reflection_record_semantic_work:6", remove],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_record_authority_blocks:1", ["block_id", "record_id", "disposition"]],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_record_authority_blocks:2", ["block_id", "terminal_leaf_handle", "disposition"]],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_record_authority_closure:1", closure],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_record_authority_closure:2", closure],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_record_authority_projections:1", projection],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_record_authority_projections:2", [...projection, "dirty_since"]],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_record_authority_projections:3", projection],
    ["assertSharedProofScheduling:raw_sql:insert:public.reflection_records:1", [
      "record_id", "lifecycle", "structural_height", "producer_policy_version", "processing_generation",
    ]],
    ["assertSharedProofScheduling:raw_sql:update:public.reflection_record_cold_proof_cells:1", ownerDeadline],
    ["assertSharedProofScheduling:raw_sql:update:public.reflection_record_semantic_work:1", hold],
    ["assertSharedProofScheduling:raw_sql:update:public.reflection_record_semantic_work:2", claim],
    ["assertSharedProofScheduling:raw_sql:update:public.reflection_record_semantic_work:3", ["waiting_reason"]],
    ["assertSharedProofScheduling:raw_sql:update:public.reflection_record_semantic_work:4", ["updated_at"]],
    ["edge:raw_sql:insert:public.reflection_record_authority_dependencies:1", edge],
    ["exposeInputs:raw_sql:insert:public.reflection_record_authority_dependencies:1", edge],
    ["exposeToConsumers:raw_sql:insert:public.reflection_record_authority_dependencies:1", edge],
    ["owner:raw_sql:insert:public.reflection_record_cold_proof_cells:1", "public"],
    ["work:raw_sql:insert:public.reflection_record_semantic_work:1", [
      "record_id", "generation", "completed_generation", "change_reason", "stage", "state", "waiting_reason",
      "waiting_proof_target", "waiting_proof_generation", "due_since", "next_attempt_at", "updated_at",
    ]],
  ]),
]);
