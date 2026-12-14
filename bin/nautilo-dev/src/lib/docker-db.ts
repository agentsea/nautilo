import { CHATGPT_RESTORE_FENCE_SQL } from "@nautilo/operator-secrets";
import { assertBolterRestoreDumpAllowed, BOLTER_RESTORE_AUTHORITY_TABLES } from "./bolter-restore-authority";
import { resolveInstance, resolveNautiloRootDir } from "@nautilo/config";
import { execSync, spawnSync } from "node:child_process";
import { createGunzip } from "node:zlib";
import {
  closeSync,
  createReadStream,
  openSync,
  rmSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import {
  buildEventFeedReaderRoleSql,
  buildFullLegacyRoleRepairSql,
} from "@nautilo/db";
import {
  RESTORE_MIGRATIONS,
  applyCopyHeaderRewrite,
  makePsqlExec,
  parseCopyRows,
} from "./restore-migrations";
import type { DumpRow } from "./restore-migrations";
import { resolveInstanceServiceSecrets } from "./compose-infra";
import { importPostgresDatabaseGzip, queryPostgresContainer } from "./postgres-archive";
import { parseDatabaseMigrationLedger, type MigrationLineageEntry, type DatabaseMigrationEntry } from "./migration-lineage";
import { assertImportedRestoreLineage } from "./full-dev-restore";
import { parsePgDumpIdentifier } from "./snapshots";

function legacyPostgresContainer(): string {
  return resolveInstance().compose.containers.legacyPostgres;
}

const DB_NAME = "nautilo";
const DB_USER = "postgres";

/**
 * Atomically drop `nautilo`, terminating any lingering sessions (Neon
 * proxy reconnects, app pools, etc.). `WITH (FORCE)` is supported on the
 * pinned pg17 image; a separate `pg_terminate_backend` + plain
 * `DROP DATABASE` pair races reconnects between the two statements.
 * Exported for unit-test inspection.
 */
export const DROP_NAUTILO_DATABASE_SQL = `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE);`;

/** Post-create isolation grants for the empty `nautilo` DB. Exported for tests. */
export const NAUTILO_DB_POST_CREATE_GRANTS_SQL = `
  REVOKE ALL ON DATABASE ${DB_NAME} FROM PUBLIC;
  GRANT ALL ON DATABASE ${DB_NAME} TO nautilo;
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'logto') THEN
      EXECUTE 'REVOKE ALL ON DATABASE ${DB_NAME} FROM logto';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nautilo_agent') THEN
      EXECUTE 'REVOKE ALL ON DATABASE ${DB_NAME} FROM nautilo_agent';
      EXECUTE 'GRANT CONNECT ON DATABASE ${DB_NAME} TO nautilo_agent';
    END IF;
  END
  $$;
`;

/** Full drop + recreate script run against the `postgres` maintenance DB. */
export function buildDropAndRecreateNautiloDbSql(): string {
  return [
    // Full archives preserve ACL/policy references to this cluster role. Check
    // the existing role before the destructive database drop, then create it
    // when absent. The canonical builder is repeat-safe and rejects drift.
    buildEventFeedReaderRoleSql(),
    DROP_NAUTILO_DATABASE_SQL,
    `CREATE DATABASE ${DB_NAME} OWNER nautilo;`,
    NAUTILO_DB_POST_CREATE_GRANTS_SQL,
  ].join("\n");
}

function exec(cmd: string): Buffer {
  return execSync(cmd, { maxBuffer: 512 * 1024 * 1024 });
}

function psql(sql: string, db = DB_NAME): string {
  return exec(
    `docker exec ${legacyPostgresContainer()} psql -U ${DB_USER} -t -A -c ${JSON.stringify(sql)} ${db}`,
  )
    .toString()
    .trim();
}

export function isContainerRunning(): boolean {
  try {
    const out = exec(
      `docker inspect -f '{{.State.Running}}' ${legacyPostgresContainer()} 2>/dev/null`,
    )
      .toString()
      .trim();
    return out === "true";
  } catch {
    return false;
  }
}

/** Write a physical base backup of the full Postgres cluster to a gzipped tar file. */
export function pgBaseBackupTarGzip(outPath: string): void {
  const c = legacyPostgresContainer();
  if (!isContainerRunning()) {
    throw new Error(`Docker container "${c}" is not running. Start with: bun run db:dev`);
  }
  const script = [
    "set -euo pipefail",
    'tmp="$(mktemp -d /tmp/nautilo-basebackup.XXXXXX)"',
    'trap \'rm -rf "$tmp"\' EXIT',
    `pg_basebackup -U ${DB_USER} -D "$tmp" -F tar -X stream`,
    'tar -C "$tmp" -czf - .',
  ].join("; ");
  const outFd = openSync(outPath, "w");
  try {
    const result = spawnSync("docker", ["exec", c, "bash", "-lc", script], {
      stdio: ["ignore", outFd, "inherit"],
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      rmSync(outPath, { force: true });
      throw new Error(`pg_basebackup exited ${result.status ?? "unknown"}`);
    }
  } finally {
    closeSync(outFd);
  }
}

/** Drop and recreate the database (empty). */
export function dropAndCreateDb(): void {
  const c = legacyPostgresContainer();
  if (!isContainerRunning()) {
    throw new Error(`Docker container "${c}" is not running. Start with: bun run db:dev`);
  }
  // Single psql session: FORCE drop terminates reconnect races (Neon proxy)
  // inside the DROP statement instead of between separate shell-outs.
  execSync(`docker exec -i ${c} psql -U ${DB_USER} -v ON_ERROR_STOP=1 postgres`, {
    input: buildDropAndRecreateNautiloDbSql(),
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** COPY identities used to verify the selective database restore. */
export const migrationLedgerTable = "drizzle.__drizzle_migrations";
export const cutoffTable = "public.reflection_authority_cutoffs";
export const authorityProjectionTable = "public.reflection_record_authority_projections";
const closureTable = "public.reflection_record_authority_closure";
const alternativesTable = "public.reflection_record_authority_alternatives";

// Require the durable authority state and the inputs to the legacy seed checks.
// A normal pg_dump writes COPY headers even for empty tables.
export const reflectionRestoreEvidenceTables = new Set([
  migrationLedgerTable,
  cutoffTable,
  authorityProjectionTable,
  closureTable,
  alternativesTable,
  "public.reflection_record_authority_reconciliations",
  "public.reflection_record_authority_blocks",
  "public.reflection_record_authority_changes",
  "public.users",
  "public.actors",
  "public.rooms",
  "public.room_members",
  "public.sessions",
  "public.memory_namespaces",
  "public.namespace_crypto_heads",
  "public.human_crypto_devices",
  "public.server_admission",
  "public.moderation_subjects",
  "public.moderation_restrictions",
  "public.room_events",
  "public.room_journal_batches",
  "public.reflection_records",
  "public.room_journal_verified_payloads",
  "public.reflection_record_publications",
  "public.reflection_record_dependencies",
]);

export const REFLECTION_RESTORE_EVIDENCE_COLUMNS_SQL = `
SELECT n.nspname || '.' || c.relname || '|' || string_agg(a.attname, ',' ORDER BY a.attname COLLATE "C")
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname || '.' || c.relname IN (${[...reflectionRestoreEvidenceTables].map(table => `'${table}'`).join(", ")})
  AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
GROUP BY n.nspname, c.relname;
`;

function copyColumns(block: string): string[] {
  return /^COPY \S+ \(([^)]+)\) FROM stdin;\n/u.exec(block)?.[1]
    ?.split(",").map(parsePgDumpIdentifier) ?? [];
}

function copyColumn(block: string, name: string): string[] {
  const index = copyColumns(block).indexOf(name);
  if (index === -1) return [];
  return block.split("\n").slice(1, -2).map(row => row.split("\t")[index] ?? "");
}

export function hasCurrentReflectionRestoreEvidence(
  blocks: ReadonlyMap<string, string>,
  targetColumns: string,
  targetLedger: readonly DatabaseMigrationEntry[],
): boolean {
  const columnsByTable = new Map(targetColumns.trim().split("\n").map(line => {
    const [table, columns] = line.split("|");
    return [table, columns];
  }));
  for (const table of reflectionRestoreEvidenceTables) {
    const block = blocks.get(table);
    if (!block || !block.endsWith("\n\\.\n") || copyColumns(block).sort().join(",") !== columnsByTable.get(table)) {
      return false;
    }
  }

  const ledger = blocks.get(migrationLedgerTable)!;
  const ids = copyColumn(ledger, "id");
  const timestamps = copyColumn(ledger, "created_at");
  const hashes = copyColumn(ledger, "hash");
  if (!targetLedger.length || ids.length !== targetLedger.length
    || ids.some(id => !/^[1-9][0-9]*$/u.test(id))
    || new Set(ids).size !== ids.length) return false;
  const ordered = ids.map((id, index) => ({ id: Number(id), timestamp: timestamps[index], hash: hashes[index] }))
    .sort((left, right) => left.id - right.id);
  if (!ordered.every((entry, index) => entry.timestamp === String(targetLedger[index]!.createdAt)
    && entry.hash === targetLedger[index]!.sha256)) return false;

  // A complete header alone cannot prove the cutoff rows were all captured.
  // Leaf handles and UUIDs are portable unescaped identifiers in COPY.
  const savedLeaves = new Set(copyColumn(blocks.get(cutoffTable)!, "terminal_leaf_handle"));
  return copyColumn(blocks.get(closureTable)!, "terminal_leaf_handle").every(leaf => savedLeaves.has(leaf))
    && copyColumn(blocks.get(alternativesTable)!, "access_namespace_id").every(leaf => savedLeaves.has(leaf));
}

// The cutoff protocol renamed one column in place. Change only the header,
// preserving the exact COPY data, including the original projection state.
export function restoreAuthorityProjectionHeader(block: string): string {
  const end = block.indexOf("\n");
  const header = block.slice(0, end);
  if (end < 0 || !header.startsWith(`COPY ${authorityProjectionTable} (`)
    || !header.endsWith(") FROM stdin;")
    || header.match(/\b(?:cutoff_)?processing_state\b/gu)?.length !== 1) {
    throw new Error("Malformed Reflection projection backup");
  }
  return header.replace(/\bprocessing_state\b/u, "cutoff_processing_state") + block.slice(end);
}

/**
 * Room and closure COPY already created rows under live triggers. Merge
 * restrictions without replacing a newer cause, delaying a time boundary
 * or advancing either pending cursor. Transaction IDs are instance-local.
 */
export function buildReflectionCutoffRestoreSql(block: string, preserveSavedState = false): string {
  const header = /^COPY public\.reflection_authority_cutoffs \(([a-z_, ]+)\) FROM stdin;\n/u;
  const match = header.exec(block);
  const names = match?.[1]?.split(",").map(name => name.trim()).sort();
  const fields = ["change_transaction", "expanded_through", "next_boundary_at",
    "pending_since", "requested_generation", "terminal_leaf_handle"];
  const legacy = names?.join(",") === fields.join(",");
  const current = names?.join(",") === [...fields, "requires_attachment_check"].sort().join(",");
  if (!match || (!legacy && !current) || (preserveSavedState && !current)
      || !block.endsWith("\\.\n") || block.indexOf("\n\\.\n") !== block.length - 4) {
    throw new Error("Malformed Reflection cutoff backup");
  }
  const staged = block.replace(header, "COPY pg_temp.saved_cutoffs ($1) FROM stdin;\n");
  const merge = preserveSavedState ? `
  pending_since = excluded.pending_since,
  expanded_through = excluded.expanded_through,
  requested_generation = excluded.requested_generation,
  next_boundary_at = excluded.next_boundary_at,
  requires_attachment_check = excluded.requires_attachment_check,` : `
  pending_since = least(live.pending_since, excluded.pending_since),
  expanded_through = CASE
    WHEN live.pending_since IS NULL THEN excluded.expanded_through
    WHEN excluded.pending_since IS NULL THEN live.expanded_through
    WHEN live.expanded_through IS NOT NULL AND excluded.expanded_through IS NOT NULL
      THEN least(live.expanded_through, excluded.expanded_through) END,
  requested_generation = greatest(live.requested_generation, excluded.requested_generation),
  next_boundary_at = least(live.next_boundary_at, excluded.next_boundary_at),
  requires_attachment_check = live.requires_attachment_check OR excluded.requires_attachment_check,`;
  return `BEGIN;
CREATE TEMP TABLE saved_cutoffs (LIKE public.reflection_authority_cutoffs INCLUDING ALL) ON COMMIT DROP;
${staged}INSERT INTO public.reflection_authority_cutoffs AS live
  (terminal_leaf_handle, pending_since, expanded_through, requested_generation, next_boundary_at, requires_attachment_check)
SELECT terminal_leaf_handle, pending_since, expanded_through, requested_generation, next_boundary_at,
  ${legacy ? "true" : "requires_attachment_check"}
  FROM pg_temp.saved_cutoffs
ON CONFLICT (terminal_leaf_handle) DO UPDATE SET${merge}
  change_transaction = NULL;
COMMIT;\n`;
}

/**
 * Data-only tables to restore from a snapshot. Each entry names a
 * schema-qualified table that `restoreFromGzip` will attempt to COPY.
 * Tables NOT in this list are IGNORED even if they exist in the dump.
 *
 * Add entries here when a new table is added to the schema AND wants
 * to carry over user data on restore. Do NOT add tables that are
 * re-seeded at boot (e.g. roles) — they are handled by the
 * restore-migration registry if they need special treatment.
 */
export const DATA_TABLES = [
  // Identity roots.
  "public.users",
  // Owner-scoped Claude harness enablement and safe runtime observations.
  "public.claude_connections",
  // directional Human safety policy. References users in both directions.
  "public.human_blocks",
  "public.agents",
  "public.agent_scopes",
  // content-free protected AgentScope close receipt + captured items.
  // The operation references users/agents and the items reference it, so keep
  // this exact parent-before-child order. Both must survive an instance move
  // or a partially completed close could be mistaken for a fresh scope.
  "public.agent_scope_close_operations",
  "public.agent_scope_close_items",
  "public.actors",
  "public.profiles",
  // Codex connection state. Account profiles must precede the
  // user/agent preference rows that reference them.
  "public.codex_account_profiles",
  "public.codex_user_preferences",
  // Human-owned optional research and decision model choices reference only
  // their owning user and must survive instance backup and restore.
  "public.personal_capability_preferences",
  // Owned photo metadata first, then selection history that may point
  // at those entries, followed by the owner/agent-scoped operation ledger.
  "public.owned_photo_entries",
  "public.agent_photo_selection_revisions",
  "public.photo_library_operations",
  // Unfinished post-commit blob deletion must survive backup/restore.
  "public.account_deletion_photo_cleanup",
  "public.relay_tokens",
  // Durable controller enrollment, pairing ceremonies, host bindings,
  // and short-lived ordinary-request admissions. Keep this FK-safe order.
  "public.remote_controller_installations",
  "public.remote_pairing_challenges",
  "public.remote_controller_bindings",
  "public.ordinary_request_admissions",
  "public.logto_account_security",
  "public.nautilo_instance_identity",
  "public.credentials",
  // Preserve recent server-funded Soul admissions across an instance move.
  "public.soul_generation_attempts",
  "public.recovery_codes",
  "public.channel_identities",
  // Human-owned notification default. References users only.
  "public.user_notification_settings",
  // Persistent feed references actors/users; recipient state follows its event.
  "public.feed_events",
  "public.feed_recipients",
  // append-only Mobile agreement history. References users only.
  "public.mobile_user_agreement_acceptances",

  // Trust/catalog seed state. Roles and their joins are restored via
  // boot-time seeds, not old snapshot IDs (see RESTORE_MIGRATIONS).
  "public.capabilities",
  "public.roles",
  "public.role_capabilities",
  "public.groups",
  "public.group_roles",
  "public.group_members",
  // Rollout headers reference their creating user; items reference the
  // header and may reference the committed member. Restore parent first.
  "public.member_rollouts",
  "public.member_rollout_items",

  // Namespaces/rooms before anything that points at rooms.
  "public.namespaces",
  // Provider setup and Human-scoped connection state reference users
  // and namespaces; preserve all three across backup/restore.
  "public.connected_app_provider_configs",
  "public.connected_app_profiles",
  "public.connected_app_oauth_attempts",
  // Personal connected-website profiles reference users only. Persist the
  // opaque provider profile/checkpoint coordinates so restored accounts can
  // be verified, resumed, or explicitly revoked instead of silently lost.
  "public.connected_web_accounts",
  "public.rooms",
  // Preserve bans, admission epochs and scoped grants across snapshot restore.
  // Subjects precede immutable actions; restrictions/admission reference actions.
  "public.group_moderation_scopes",
  "public.moderation_subjects",
  "public.moderation_actions",
  "public.moderation_restrictions",
  "public.server_admission",
  "public.server_moderation_policy",
  // Restore operation custody and reported activity after all owner,
  // account, Genie, and Room parents; effects precede their operation links.
  "public.connected_web_action_operations",
  "public.connected_web_operations",
  "public.connected_web_operation_activity_entries",
  "public.room_members",
  "public.room_agent_model_control_selections",
  "public.room_silence_state",
  // Room-scoped bindings reference users, rooms, and Codex profiles.
  "public.codex_thread_bindings",
  // optional Human policy override. References users + rooms.
  "public.room_notification_settings",
  // bounded report snapshots reference the reporter and Room only;
  // message/person targets deliberately remain stable identifiers without FKs.
  "public.content_reports",

  // MCP server config store (config only; no secrets at rest).
  "public.mcp_servers",

  // Permanent maintenance lease singleton (no FK deps).
  "public.server_maintenance",

  // Memory/session/message substrate.
  "public.memories",
  "public.memory_namespaces",
  "public.message_attachments",
  "public.memory_scopes",
  // content-free protected Memory revision and operation receipts.
  // Neither table owns product/crypto FKs, but both must survive restore so
  // publication and deletion retries remain exact after an instance move.
  "public.memory_crypto_revisions",
  "public.memory_crypto_operations",
  "public.jobs",
  // Payload-free work-acceptance ledger (FK jobs.id ON DELETE SET NULL).
  "public.work_acceptances",
  "public.sessions",
  "public.session_messages",
  // Preserve complete backup coverage in FK order. Restore admission rejects
  // populated bridge authority until an explicit reconciliation path exists.
  ...BOLTER_RESTORE_AUTHORITY_TABLES,
  // Inert audit evidence references only its owning Human. Preserve it unchanged;
  // it does not authorize bridge replay and is not part of the authority guard.
  "public.external_operator_control_archive",
  // Content-free deletion receipts have no foreign-key parents and survive the
  // message they record; keep them in every full backup and restore.
  "public.message_deletion_receipts",
  // durable Message backfill sweep, sparse failure, and resumable Tool
  // correlation state. Actor and Message parents are restored above; the Tool
  // pending rows share Human custody with their parser context.
  "public.message_backfill_scans",
  "public.message_backfill_failures",
  "public.message_backfill_tool_contexts",
  "public.message_backfill_tool_pending_calls",
  "public.memory_review_turns",
  "public.memory_review_owner_retirements",
  "public.memory_review_model_recoveries",
  "public.memory_recovery_runs",
  // Per-click deferred work references its recovery run and must survive an
  // instance move so retry cutoffs are not silently widened or forgotten.
  "public.memory_recovery_deferred_items",
  "public.memory_review_receipts",
  // At-least-once effect delivery state follows its durable review receipt.
  "public.memory_review_effect_deliveries",
  // content-free live Shadow turn receipt. It references Session and
  // Room, and message crypto revisions may reference it, so restore it after
  // the product parents and before the per-Message crypto lifecycle.
  "public.conversation_shadow_turn_operations",
  // Follow-up receipts are children of the reserved turn (or bind to the
  // same Session/Room before the turn exists), so restore them after the turn
  // parent and before any linked per-Message crypto rows.
  "public.conversation_shadow_turn_agent_signers",
  "public.conversation_shadow_turn_plan_attempts",
  // Human-only protected sibling operations are a distinct parent for
  // per-Message lifecycle rows. Device acknowledgements and retry attempts
  // are children of that operation and follow it during restore.
  "public.conversation_human_peer_shadow_operations",
  "public.conversation_human_peer_shadow_acknowledgements",
  "public.conversation_human_peer_shadow_plan_attempts",
  // shared-Room Human writes and Runtime invocations parent
  // optional Agent executions; ordered execution inputs reference both the
  // Human operation and execution, while plan attempts may link to the Human
  // operation. Message lifecycle rows follow the entire family.
  "public.conversation_shared_agent_shadow_operations",
  "public.conversation_shared_agent_shadow_invocations",
  "public.conversation_shared_agent_shadow_executions",
  "public.conversation_shared_agent_shadow_execution_inputs",
  "public.conversation_shared_agent_shadow_acknowledgements",
  "public.conversation_shared_agent_shadow_plan_attempts",
  // Durable push state. The installation binding owns the encrypted
  // provider token; candidates reference canonical messages; test intents and
  // deliveries both reference the binding. Full backups restore these rows
  // together with the separately protected per-instance encryption key, so
  // none of this lifecycle may silently disappear during restore.
  "public.push_installation_bindings",
  "public.push_message_candidates",
  "public.push_notification_test_intents",
  "public.push_notification_deliveries",
  "public.session_message_crypto_revisions",
  "public.session_message_ordinary_repairs",
  "public.session_message_recipient_state",
  "public.session_message_artifacts",
  // immutable classification facts. Both reference session_messages;
  // Subthread participation also references rooms + users.
  "public.session_message_directed_recipients",
  "public.subthread_notification_participants",
  "public.message_reactions",
  // Room-owned derived journal. Restore batches before events because
  // room_events.source_batch_id is a required FK.
  "public.room_journal_state",
  "public.room_journal_revisions",
  "public.room_journal_batches",
  "public.room_journal_owner_retirements",
  "public.room_journal_model_recoveries",
  // Native events reference their Reflection Record and can reference a crypto object.
  // Both identity tables can be restored before any Journal projections.
  "public.reflection_records",
  "public.room_journal_verified_payloads",
  "public.crypto_objects",
  "public.room_events",
  "public.room_journal_event_isolations",
  "public.room_event_rollups",
  // content-free crypto-first journal publication receipts. Restored
  // after their Room and source-batch parents.
  "public.room_journal_crypto_publications",
  // dormant Reflection Record graph, immutable representations, and
  // content-free protected publication receipts. Restore FK parents first;
  // publications remain last so exact replay/recovery state survives moves.
  "public.reflection_record_dependencies",
  "public.reflection_record_authority_dependencies",
  "public.reflection_record_successors",
  "public.reflection_record_payload_representations",
  "public.reflection_record_payload_representation_heads",
  "public.reflection_record_publications",
  // content-free native Stenographer cutover and edit-rebuild state.
  // Both tables reference canonical Records; rebuild retirements also refer
  // to Rooms, whose rows are restored earlier.
  "public.room_journal_record_cutover",
  "public.room_journal_record_rebuild_retirements",
  // rebuildable plaintext semantic-search projection. It references
  // only the canonical Record parent and remains safe to restore verbatim;
  // compatibility is checked by its explicit embedding provenance.
  "public.reflection_record_search_projections",
  // content-free semantic source index, durable repair cursor, replay
  // receipts, and coalesced work. Record-referencing rows follow their parent.
  "public.reflection_record_source_change_repairs",
  // content-free direct-parent repair cursor. Its changed Record parent
  // is restored above; dependent edges already exist before the worker resumes.
  "public.reflection_record_dependency_change_repairs",
  "public.reflection_record_source_dependency_index",
  "public.reflection_record_semantic_work_admissions",
  "public.reflection_record_semantic_work",
  "public.reflection_record_fresh_assessments",
  "public.reflection_summary_recoveries",
  // Encrypted, authenticated cold-proof scratch is generation-scoped durable
  // work state. Restore it after semantic work so an accepted in-flight proof
  // can resume without losing its fixed authority coordinates.
  "public.reflection_record_cold_proof_cells",
  // Durable thread-responder focus; FKs rooms, actors, session_messages.
  "public.subthread_user_focus",

  // Approval/invite surfaces.
  "public.standing_approvals",
  "public.approval_challenges",
  "public.invites",
  // The public shortcut references an ordinary Invite and its updating Human.
  "public.server_public_join",
  // per-Human Invite state; both Invite and User parents are earlier.
  "public.invite_redemptions",

  // Files, focus, notifications, artifacts.
  "public.file_revisions",
  "public.focus_events",
  "public.session_notifications",
  "public.server_context_config",
  "public.server_model_config",
  "public.server_provider_policy",
  "public.personal_provider_credentials",
  "public.chatgpt_registrations",
  "public.server_profile",
  // server transition policy, bounded aggregate telemetry, cumulative
  // epoch totals, and unconsumed one-shot observation admissions. These rows
  // are content-free but must survive instance backup and restore.
  "public.encryption_transition_policy",
  "public.encryption_transition_boundary_health",
  "public.encryption_transition_observation_buckets",
  "public.encryption_transition_outcome_totals",
  "public.encryption_transition_observation_admissions",
  // signed, content-free Browser Room-history read receipts and their
  // exactly-once terminal outcome counts.
  "public.encryption_transition_history_read_admissions",
  "public.task_cancellation_crypto_staging_receipts",
  "public.task_terminal_message_crypto_staging_receipts",
  // Immutable publication receipts survive restore with their ciphertext parents.
  "public.task_historical_content_crypto_staging_receipts",
  "public.foreground_memory_crypto_publication_receipts",
  "public.artifacts",
  // immutable exact-operation receipts must survive restore so a retry
  // cannot regrant access. COPY inserts unchanged receipts after all four FK
  // parents (users, actors, memories, artifacts); no trigger bypass is needed.
  "public.content_access_operations",
  // Durable paid-media receipts reference users, a room/namespace
  // pair, and (once ready) an Artifact. Restore after the Artifact parent so
  // restart/recovery state is preserved without weakening foreign keys.
  "public.media_generations",
  // Video project/take links depend on the project Artifact and paid receipt.
  "public.video_generation_links",
  "public.artifact_namespaces",
  "public.artifact_scopes",
  "public.artifact_state",
  "public.artifact_crypto_operations",
  "public.artifact_crypto_blobs",
  "public.artifact_crypto_revisions",
  // Canonical Workspace mutation receipts, per-entry identities, and
  // durable publication outbox. Ordered after artifacts to satisfy FKs.
  "public.workspace_document_mutations",
  "public.workspace_document_mutation_entries",
  "public.workspace_document_mutation_entry_identities",
  "public.workspace_document_mutation_outbox",
  "public.pending_artifact_events",
  "public.provider_catalog_cache",
  // LLM usage metering for costs dashboard. FKs users + rooms (both earlier).
  "public.llm_usage_events",
  // Paid provider/tool cost evidence. FKs users + rooms + agents (all earlier).
  "public.provider_cost_events",
  // Task substrate. Crypto revision ledgers depend only on namespaces and must
  // be restored before the Task/TaskRun rows that point at their current
  // protected representations. The product rows remain after all of their
  // users/agents/rooms/agent_scopes/jobs parents.
  "public.task_definition_crypto_revisions",
  "public.task_run_result_crypto_revisions",
  "public.tasks",
  "public.task_runs",
  // Preserve paid conversion recovery only after all Task/Job/Room parents.
  "public.conversion_operations",
  "public.protected_task_run_output_bindings",
  "public.task_run_message_associations",
  "public.protected_task_execution_segment_receipts",
  "public.protected_task_continuation_receipts",
  "public.protected_task_wake_continuation_receipts",
  // Keep device-driven repair cursors and sparse source dispositions intact.
  "public.task_content_backfill_scans",
  "public.task_content_backfill_failures",
  // Pending/recoverable Plan input references the Task, run, Job,
  // Room, and Codex binding, so every parent must be restored first.
  "public.codex_user_input_requests",
  // Agent skills. FKs agents + users (both earlier), so safe at the tail.
  "public.skills",
  // Agent slash-commands. FKs agents + users (both earlier), safe at the tail.
  "public.commands",

  // dormant lattice persistence. Public metadata and opaque
  // ciphertext remain restorable even though no product path can write them
  // while encryption activation is disabled. Parent/head ordering mirrors
  // the generated internal crypto foreign keys.
  "public.crypto_domains",
  "public.crypto_domain_provider_heads",
  "public.namespace_crypto_bindings",
  "public.namespace_crypto_heads",
  "public.object_crypto_access_manifests",
  "public.object_crypto_namespace_envelopes",
  "public.object_crypto_access_heads",
  "public.agent_crypto_runtime_states",
  "public.agent_crypto_runtime_signers",
  "public.agent_crypto_runtime_config_objects",
  "public.agent_crypto_runtime_domain_envelopes",
  "public.agent_crypto_runtime_challenges",
  "public.crypto_grants",
  "public.human_crypto_recovery_archives",
  // content-free background authorization lifecycle and append-only
  // public processor signer verification evidence.
  "public.background_crypto_authorization_requests",
  // immutable exact Domain/Namespace authority inventory. Domains must
  // precede Namespaces because the latter bind to the former within a request.
  "public.background_crypto_authorization_domain_requirements",
  "public.background_crypto_authorization_namespace_requirements",
  "public.processor_crypto_signer_authorizations",
  // durable device custody, recovery, and Delivery Service state.
  // Keep the generated schema's parent-before-child order so COPY restores
  // satisfy every crypto foreign key.
  "public.human_crypto_custodies",
  "public.human_crypto_devices",
  "public.human_crypto_device_challenges",
  "public.human_crypto_recovery_keys",
  // one MLS-authenticated device group per Human. Heads and pending
  // join requests depend only on custody/device parents; commits depend on the
  // head coordinates; target-only Welcomes depend on commits; acknowledgements
  // depend on current devices. Keep this exact FK-safe restore order.
  "public.human_crypto_device_group_heads",
  "public.human_crypto_device_group_join_requests",
  "public.human_crypto_device_group_commits",
  "public.human_crypto_device_group_welcomes",
  "public.human_crypto_device_group_acknowledgements",
  // credential-bound device-possession challenges and admissions.
  // Both reference the canonical device generation and Server identity, so
  // they follow those parents; neither is content or Domain-key authority.
  "public.human_crypto_device_admission_challenges",
  "public.human_crypto_device_admissions",
  // class-bound V2 Domain authority. Operations and heads depend on
  // canonical Domains plus device custody; requests precede the immutable
  // envelopes they may source, and bindings precede their current heads.
  "public.domain_key_publication_operations",
  "public.domain_key_heads",
  "public.domain_key_recipient_requests",
  "public.domain_key_recipient_envelopes",
  "public.domain_key_envelope_acknowledgements",
  "public.namespace_domain_key_bindings",
  "public.namespace_domain_key_heads",
  "public.human_crypto_device_key_packages",
  "public.crypto_domain_devices",
  "public.crypto_delivery_operations",
  "public.crypto_human_membership_transitions",
  "public.crypto_device_epoch_operations",
  "public.crypto_domain_transition_steps",
  "public.crypto_domain_transition_namespaces",
  "public.crypto_delivery_messages",
  "public.crypto_delivery_acknowledgements",
  "public.crypto_operation_outbox",
  // Import after all authority-source triggers (including Namespace crypto
  // heads and Human crypto Devices). Those triggers can write cutoffs, but
  // must never see and supersede already-restored projections or receipts.
  // rebuildable authority closure/projection and content-free work.
  // Alternatives follow their projection parent; no row stores semantic data.
  "public.reflection_record_authority_closure",
  "public.reflection_record_authority_projections",
  "public.reflection_record_authority_alternatives",
  "public.reflection_record_authority_changes",
  "public.reflection_authority_cutoffs",
  "public.reflection_record_authority_reconciliations",
  "public.reflection_record_authority_blocks",
];

/**
 * Tables with a serial (auto-increment) primary key whose sequence
 * must be reset after COPY-based restore. Migrations create sequences
 * starting at 1; COPY inserts rows with their original IDs but does
 * NOT advance the sequence, causing every subsequent INSERT to
 * collide on the PK and be silently dropped.
 *
 * Fix: after import, call setval() so the sequence is ahead of the
 * max row ID.
 */
export const SERIAL_PK_TABLES: ReadonlyArray<{
  table: string;
  seq: string;
  pkCol: string;
}> = [
  { table: "session_messages", seq: "session_messages_id_seq", pkCol: "id" },
  {
    table: "memory_crypto_revisions",
    seq: "memory_crypto_revisions_sequence_seq",
    pkCol: "sequence",
  },
  {
    table: "memory_crypto_operations",
    seq: "memory_crypto_operations_sequence_seq",
    pkCol: "sequence",
  },
  {
    table: "artifact_crypto_operations",
    seq: "artifact_crypto_operations_sequence_seq",
    pkCol: "sequence",
  },
  {
    table: "artifact_crypto_blobs",
    seq: "artifact_crypto_blobs_sequence_seq",
    pkCol: "sequence",
  },
  {
    table: "artifact_crypto_revisions",
    seq: "artifact_crypto_revisions_sequence_seq",
    pkCol: "sequence",
  },
  {
    table: "task_definition_crypto_revisions",
    seq: "task_definition_crypto_revisions_sequence_seq",
    pkCol: "sequence",
  },
  {
    table: "task_run_result_crypto_revisions",
    seq: "task_run_result_crypto_revisions_sequence_seq",
    pkCol: "sequence",
  },
  {
    table: "agent_scope_close_operations",
    seq: "agent_scope_close_operations_sequence_seq",
    pkCol: "sequence",
  },
  // focus_events.id is serial; reset its sequence after COPY restore.
  { table: "focus_events", seq: "focus_events_id_seq", pkCol: "id" },
];

/**
 * Restore a gzipped pg_dump using a migration-safe strategy:
 *
 *   1. Drop + recreate DB (empty).
 *   2. Run Drizzle migrations to get the current schema.
 *   3. Re-create the neon_control_plane schema the proxy needs.
 *   4. For each table in DATA_TABLES:
 *        - If the restore-migration registry has a `skipCopy` entry,
 *          skip the COPY entirely (the registry's `postRestore` hook
 *          will hand-insert).
 *        - Otherwise run COPY. If COPY fails, LOG IT LOUDLY (we do not
 *          want silent data loss) and move on.
 *   5. Invoke every registered `postRestore` hook in registry order.
 *   6. Reset serial PK sequences.
 *   7. Restart the neon proxy.
 *
 * LangGraph checkpoint tables (langchain schema) are left to the
 * server's setupCheckpointSaver() — they use custom operators that
 * can't be replicated with plain DDL.
 */
export async function restoreFromGzip(
  gzipPath: string,
  log: (msg: string) => void = console.log,
  options: { fullArchive?: { expectedMigrationLineage: readonly MigrationLineageEntry[] } } = {},
): Promise<void> {
  // Resolve selected-instance credentials before any destructive work. Restore
  // runs outside server startup and cannot rely on its dotenv loading.
  await assertBolterRestoreDumpAllowed(gzipPath);
  const migrationEnv = buildRestoreMigrationEnv();
  dropAndCreateDb();
  if (options.fullArchive) {
    // Current backups include schema, migration ledger, and all data. Loading
    // them before migrations avoids seed collisions and legacy COPY omissions.
    await importPostgresDatabaseGzip({ container: legacyPostgresContainer(), database: DB_NAME, inputPath: gzipPath });
    const ledger = parseDatabaseMigrationLedger(queryPostgresContainer({
      container: legacyPostgresContainer(), database: DB_NAME,
      sql: "SELECT created_at::text || '|' || hash FROM drizzle.__drizzle_migrations ORDER BY id ASC;",
    }));
    assertImportedRestoreLineage(ledger, options.fullArchive.expectedMigrationLineage);
    repairOwnershipAndGrants(legacyPostgresContainer(), log);
    runRestoreMigrations(log, undefined, migrationEnv);
    queryPostgresContainer({ container: legacyPostgresContainer(), database: DB_NAME, sql: CHATGPT_RESTORE_FENCE_SQL });
    rebindRestoredInstanceIdentity(log);
    repairOwnershipAndGrants(legacyPostgresContainer(), log);
    assertRestoreIntegrity(legacyPostgresContainer(), log);
    log("  Complete database archive restored, including its migration ledger.");
    return;
  }
  // Dropping the database removes pgvector. Reuse the canonical privileged
  // repair before migrations, which correctly run as the non-superuser owner.
  repairOwnershipAndGrants(legacyPostgresContainer(), log);

  // Use the same owner-compatible migrations and ledger hashes as server startup.
  runRestoreMigrations(log, undefined, migrationEnv);

  repairOwnershipAndGrants(legacyPostgresContainer(), log);

  psql("CREATE SCHEMA IF NOT EXISTS neon_control_plane;");
  psql(
    "CREATE TABLE IF NOT EXISTS neon_control_plane.endpoints (endpoint_id varchar(255) NOT NULL PRIMARY KEY, allowed_ips varchar(255));",
  );

  // Pre-compute which tables are covered by the restore-migration
  // registry. Tables with `skipCopy: true` get their COPY dropped;
  // all registered tables get their `postRestore` hook invoked after
  // the main COPY loop.
  const skipCopy = new Set(
    RESTORE_MIGRATIONS.filter((r) => r.skipCopy).map((r) => r.table),
  );

  // Tables whose COPY block needs a header rewrite (e.g. a dropped
  // column stripped) but is NOT fully hand-inserted via postRestore.
  const rewriteByTable = new Map(
    RESTORE_MIGRATIONS.filter((r) => r.rewriteCopyHeader && !r.skipCopy).map(
      (r) => [r.table, r] as const,
    ),
  );

  // Extract just the COPY blocks we care about by STREAMING the dump,
  // never materialising it as one string. A full dogfood dump can be
  // multiple GB once decompressed (LangGraph `langchain`-schema
  // checkpoint blobs dominate), which blows past V8/Bun's ~2.1 GB max
  // string length. We only need the allowlisted `public.*` data tables
  // (tens of MB total), so we capture only those line-anchored blocks
  // and stream past everything else.
  const wantedTables = new Set<string>([...DATA_TABLES, migrationLedgerTable]);
  // postRestore hooks read their own table's rows via dumpRowsFor; those
  // tables are all in DATA_TABLES, so wantedTables already covers them.
  const copyBlocks = await extractCopyBlocksStreaming(gzipPath, wantedTables, log);
  const pgContainer = legacyPostgresContainer();
  const queryTarget = (sql: string) => queryPostgresContainer({ container: pgContainer, database: DB_NAME, sql });
  // Inspect the source ledger as evidence only. The target retains its own
  // migrated ledger. Current COPY data can replace synthetic cutoffs from the
  // restore itself, while legacy or incomplete dumps retain those denials.
  const preserveReflectionState = copyBlocks.has(migrationLedgerTable) && hasCurrentReflectionRestoreEvidence(
    copyBlocks,
    queryTarget(REFLECTION_RESTORE_EVIDENCE_COLUMNS_SQL),
    parseDatabaseMigrationLedger(queryTarget(
      "SELECT created_at::text || '|' || hash FROM drizzle.__drizzle_migrations ORDER BY id ASC;",
    )),
  );

  log("  Importing data from snapshot...");
  let totalRows = 0;
  const skipped: Array<{ table: string; reason: string }> = [];

  for (const table of DATA_TABLES) {
    if (skipCopy.has(table)) {
      const rule = RESTORE_MIGRATIONS.find((r) => r.table === table);
      skipped.push({ table, reason: rule?.reason ?? "skipCopy" });
      continue;
    }

    try {
      // Look up the COPY block captured during the streaming pass.
      let copyBlock = copyBlocks.get(table) ?? null;
      if (!copyBlock) {
        // Dump simply has no data for this table — not an error.
        continue;
      }

      if (table === authorityProjectionTable) copyBlock = restoreAuthorityProjectionHeader(copyBlock);

      // Apply a registered header rewrite (e.g. strip a dropped column)
      // so the COPY matches today's schema. Value-preserving — only the
      // named columns are removed from the header + each row.
      const rewriteRule = rewriteByTable.get(table);
      if (rewriteRule?.rewriteCopyHeader) {
        const rewritten = applyCopyHeaderRewrite(
          copyBlock,
          rewriteRule.rewriteCopyHeader,
        );
        if (rewritten === null) {
          skipped.push({ table, reason: rewriteRule.reason });
          continue;
        }
        copyBlock = rewritten;
      }

      // ON_ERROR_STOP makes real import failures loud. Do NOT disable
      // triggers/FKs here: the restore table order must be dependency-safe,
      // and seeded tables must be skipped coherently. A FK failure is a
      // restore bug, not something to bypass.
      const restoreInput = table === cutoffTable
        ? buildReflectionCutoffRestoreSql(copyBlock, preserveReflectionState)
        : table === "public.memory_review_owner_retirements"
          ? `SET nautilo.restore_memory_owner_retirements = 'v1';\n${copyBlock}`
          : copyBlock;
      const out = execSync(
        `docker exec -i ${pgContainer} psql -U ${DB_USER} -v ON_ERROR_STOP=1 ${DB_NAME}`,
        {
          input: restoreInput,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          maxBuffer: 512 * 1024 * 1024,
        },
      ).trim();

      const match = out.match(/COPY (\d+)/);
      if (match) {
        const count = parseInt(match[1]!, 10);
        if (count > 0) {
          totalRows += count;
          log(`    ${table}: ${count} rows`);
        }
      } else if (out.toLowerCase().includes("error")) {
        // Don't silently swallow — LOUD log so the operator can
        // decide whether to file a restore-migration rule.
        log(`    SKIPPED ${table}: ${out.replace(/\s+/g, " ").slice(0, 200)}`);
        skipped.push({ table, reason: out.slice(0, 200) });
      }
    } catch (err) {
      // ON_ERROR_STOP makes psql exit non-zero on a real failure, which
      // throws here. Surface psql's stderr (the actual SQL error) and
      // abort restore — never a silently-empty table again.
      if (table === cutoffTable) throw new Error("Failed to restore Reflection authority cutoffs");
      const e = err as { stderr?: Buffer | string; message?: string };
      const stderr = e.stderr ? e.stderr.toString() : "";
      const msg = (stderr || e.message || String(err)).replace(/\s+/g, " ").trim();
      throw new Error(`Restore COPY failed for ${table}: ${msg.slice(0, 500)}`);
    }
  }

  log(`  Imported ${totalRows} row(s) via COPY.`);

  // Registry post-restore hooks — each handles its own table's
  // shape-change-too-big-for-COPY path.
  const psqlExec = makePsqlExec(pgContainer, DB_NAME);
  for (const rule of RESTORE_MIGRATIONS) {
    if (!rule.postRestore) continue;
    log(`  Applying restore migration: ${rule.table}`);
    try {
      rule.postRestore({
        psqlExec,
        dumpRowsFor: (tableName: string): DumpRow[] =>
          parseCopyRows(copyBlocks.get(tableName) ?? "", tableName),
        log,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Restore migration failed for ${rule.table}: ${msg}`);
    }
  }

  // Older data-only dumps predate the cursor. Recheck their legacy
  // audiences after all identity, membership and moderation rows exist.
  if (!preserveReflectionState) {
    psqlExec("SELECT public.seed_reflection_authority_cutoffs();");
    psqlExec("SELECT public.seed_reflection_source_checks();");
  }
  psqlExec(CHATGPT_RESTORE_FENCE_SQL);

  // Reset serial sequences so INSERT doesn't collide with existing row IDs.
  log("  Resetting serial sequences...");
  for (const { table, seq, pkCol } of SERIAL_PK_TABLES) {
    try {
      psql(`SELECT setval('${seq}', COALESCE((SELECT MAX(${pkCol}) FROM ${table}), 1));`);
      log(`    ${seq} reset.`);
    } catch {
      // Table may be empty or sequence may not exist — fine.
    }
  }

  // Loud recap of what didn't restore cleanly, so the operator can
  // decide whether to open an issue.
  if (skipped.length > 0) {
    log("");
    log(`  ${skipped.length} table(s) skipped (see above). Full list:`);
    for (const s of skipped) {
      log(`    - ${s.table}`);
    }
  }

  rebindRestoredInstanceIdentity(log);
  repairOwnershipAndGrants(pgContainer, log);
  assertRestoreIntegrity(pgContainer, log);
}

function resolveNautiloOwnerConnectionString(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const inst = resolveInstance(env);
  const instanceEnvPath = join(resolveNautiloRootDir({ env }), "instance.env");
  const { serviceSecrets } = resolveInstanceServiceSecrets(
    { instanceId: inst.instanceId, instanceEnvPath }, env,
  );
  const password = serviceSecrets.NAUTILO_DB_PASSWORD;
  return `postgresql://nautilo:${encodeURIComponent(password)}@localhost:${inst.db.postgresHostPort}/${DB_NAME}`;
}

/**
 * Connection environment for the restore migration runner. It reads
 * `DB_DIRECT_CONNECTION` first; legacy installs may only supply
 * `DB_CONNECTION_STRING`, so both are set to the operator/admin URL.
 * Inherited runtime direct URLs are always overridden.
 */
export function buildRestoreMigrationEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const adminUrl = resolveNautiloOwnerConnectionString(parentEnv);
  return {
    ...parentEnv,
    DB_DIRECT_CONNECTION: adminUrl,
    DB_CONNECTION_STRING: adminUrl,
  };
}

/**
 * A full archive preserves Drizzle's ledger schema with its source owner.
 * Restore migrations run as `nautilo`, so adopt the existing ledger before
 * Drizzle executes its idempotent CREATE SCHEMA / CREATE TABLE statements.
 * Fresh databases have no `drizzle` schema yet and intentionally no-op here.
 */
export function buildRestoreOwnershipAndGrantsSql(): string {
  return [
    buildFullLegacyRoleRepairSql(),
    `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') THEN
    ALTER SCHEMA drizzle OWNER TO nautilo;
    GRANT USAGE, CREATE ON SCHEMA drizzle TO nautilo;

    IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
      ALTER TABLE drizzle.__drizzle_migrations OWNER TO nautilo;
      GRANT ALL PRIVILEGES ON TABLE drizzle.__drizzle_migrations TO nautilo;
    END IF;
  END IF;
END
$$;`,
  ].join("\n\n");
}

/** Spawned-process shape for {@link runRestoreMigrations} (subset of SpawnSyncReturns). */
export type RestoreMigrationSpawnFn = (
  cmd: string,
  args: readonly string[],
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: readonly ("ignore" | "pipe")[];
    maxBuffer: number;
  },
) => { status: number | null; stdout?: string | Buffer; stderr?: string | Buffer };

/**
 * Apply Drizzle migrations to the restore target DB.
 *
 * The subprocess uses the selected database owner and the server migration adapter.
 */
export function runRestoreMigrations(
  log: (msg: string) => void = console.log,
  spawnFn: RestoreMigrationSpawnFn = spawnSync as unknown as RestoreMigrationSpawnFn,
  parentEnv: NodeJS.ProcessEnv = process.env,
): void {
  const dbPkgDir = join(process.cwd(), "packages", "db");
  log("  Running migrations on clean database...");
  const result = spawnFn("bun", ["scripts/migrate-restore.ts"], {
    cwd: dbPkgDir,
    env: buildRestoreMigrationEnv(parentEnv),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").toString().trim();
    const stdout = (result.stdout ?? "").toString().trim();
    const detail = (stderr || stdout || "no output").replace(/\s+/g, " ").slice(0, 1000);
    throw new Error(`Schema migration failed (exit ${result.status ?? "unknown"}): ${detail}`);
  }
}

function repairOwnershipAndGrants(
  pgContainer: string,
  log: (msg: string) => void = console.log,
): void {
  log("  Repairing DB ownership and app-role grants...");
  execSync(`docker exec -i ${pgContainer} psql -U ${DB_USER} -d ${DB_NAME} -v ON_ERROR_STOP=1`, {
    input: buildRestoreOwnershipAndGrantsSql(),
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function rebindRestoredInstanceIdentity(log: (msg: string) => void = console.log): void {
  const instanceId = resolveInstance().instanceId;
  const instanceIdLiteral = `'${instanceId.replaceAll("'", "''")}'`;
  psql(
    `INSERT INTO nautilo_instance_identity (id, instance_id) VALUES ('self', ${instanceIdLiteral}) ON CONFLICT (id) DO UPDATE SET instance_id = EXCLUDED.instance_id;`,
  );
  log(`  Rebound database instance identity to ${instanceId === "" ? "(default)" : instanceId}.`);
}

function assertRestoreIntegrity(
  pgContainer: string,
  log: (msg: string) => void = console.log,
): void {
  log("  Validating restored DB ownership, grants, and FK surface...");
  const sql = `
    SELECT 'db_owner', CASE WHEN pg_catalog.pg_get_userbyid(datdba) = 'nautilo' THEN 'ok' ELSE pg_catalog.pg_get_userbyid(datdba) END
    FROM pg_database WHERE datname = 'nautilo'
    UNION ALL
    SELECT 'public_table_owners', CASE WHEN count(*) = 0 THEN 'ok' ELSE count(*)::text END
    FROM pg_tables
    WHERE schemaname = 'public' AND tableowner <> 'nautilo'
    UNION ALL
    SELECT 'drizzle_schema_owner', CASE WHEN owner_name = 'nautilo' THEN 'ok' ELSE COALESCE(owner_name, 'missing') END
    FROM (
      SELECT (
        SELECT pg_catalog.pg_get_userbyid(nspowner)
        FROM pg_namespace
        WHERE nspname = 'drizzle'
      ) AS owner_name
    ) drizzle_schema
    UNION ALL
    SELECT 'drizzle_migrations_owner', CASE WHEN owner_name = 'nautilo' THEN 'ok' ELSE COALESCE(owner_name, 'missing') END
    FROM (
      SELECT (
        SELECT tableowner
        FROM pg_tables
        WHERE schemaname = 'drizzle' AND tablename = '__drizzle_migrations'
      ) AS owner_name
    ) drizzle_ledger
    UNION ALL
    SELECT 'nautilo_profiles_select', CASE WHEN has_table_privilege('nautilo', 'public.profiles', 'SELECT') THEN 'ok' ELSE 'missing' END
    UNION ALL
    SELECT 'agent_profiles_select', CASE WHEN has_table_privilege('nautilo_agent', 'public.profiles', 'SELECT') THEN 'ok' ELSE 'missing' END
    UNION ALL
    SELECT 'agent_sessions_select', CASE WHEN has_table_privilege('nautilo_agent', 'public.sessions', 'SELECT') THEN 'ok' ELSE 'missing' END
    UNION ALL
    SELECT 'agent_messages_select', CASE WHEN has_table_privilege('nautilo_agent', 'public.session_messages', 'SELECT') THEN 'ok' ELSE 'missing' END
    UNION ALL
    SELECT 'agent_users_revoked', CASE WHEN has_table_privilege('nautilo_agent', 'public.users', 'SELECT') THEN 'has-raw-users' ELSE 'ok' END
    UNION ALL
    SELECT 'orphan_role_capabilities', count(*)::text
    FROM role_capabilities rc LEFT JOIN roles r ON r.id = rc.role_id
    WHERE r.id IS NULL
    UNION ALL
    SELECT 'orphan_group_roles', count(*)::text
    FROM group_roles gr LEFT JOIN roles r ON r.id = gr.role_id
    WHERE r.id IS NULL
    UNION ALL
    SELECT 'orphan_sessions_room', count(*)::text
    FROM sessions s LEFT JOIN rooms r ON r.id = s.room_id
    WHERE s.room_id IS NOT NULL AND r.id IS NULL
    UNION ALL
    SELECT 'orphan_messages_session', count(*)::text
    FROM session_messages sm LEFT JOIN sessions s ON s.id = sm.session_id
    WHERE s.id IS NULL;
  `;
  const out = execSync(
    `docker exec -i ${pgContainer} psql -U ${DB_USER} -d ${DB_NAME} -t -A -F '|' -v ON_ERROR_STOP=1`,
    {
      input: sql,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const failures: string[] = [];
  for (const line of out.trim().split("\n")) {
    if (!line.trim()) continue;
    const [name, value] = line.split("|");
    if (!name || value === undefined) continue;
    const isCountCheck = name.startsWith("orphan_");
    const ok = isCountCheck ? value === "0" : value === "ok";
    log(`    ${name}: ${value}`);
    if (!ok) failures.push(`${name}=${value}`);
  }
  if (failures.length > 0) {
    throw new Error(`Post-restore integrity check failed: ${failures.join(", ")}`);
  }
}

/**
 * Stream a gzipped pg_dump and capture ONLY the COPY blocks for the
 * requested tables, returning `table → block` where each block is what
 * psql expects on stdin: the "COPY ... FROM stdin;" header, the
 * tab-separated rows, and the trailing "\\." terminator + newline.
 *
 * Why streaming: a full dogfood dump decompresses to several GB (the
 * `langchain`-schema LangGraph checkpoint blobs dominate), which exceeds
 * V8/Bun's ~2.1 GB max string length — so `gunzip().toString()` throws
 * before we can extract anything. We only need the allowlisted
 * `public.*` data tables (tens of MB), so we read line-by-line off the
 * decompression stream, buffer just the wanted blocks, and skip past
 * everything else without holding it in memory.
 *
 * Track unselected COPY blocks as well so their data rows cannot be
 * mistaken for headers or evidence from another table.
 */
export async function extractCopyBlocksStreaming(
  gzipPath: string,
  tables: ReadonlySet<string>,
  log: (msg: string) => void = () => {},
): Promise<Map<string, string>> {
  const blocks = new Map<string, string>();
  const headerRe = /^COPY (\S+) \(.*\) FROM stdin;$/u;

  const stream = createReadStream(gzipPath);
  const gunzip = createGunzip();
  stream.on("error", err => gunzip.destroy(err));
  const rl = createInterface({ input: stream.pipe(gunzip), crlfDelay: Infinity });

  let current: string | null = null;
  let buf: string[] | null = null;

  try {
    for await (const line of rl) {
      if (current === null) {
        const table = headerRe.exec(line)?.[1];
        if (!table) continue;
        current = table;
        if (blocks.has(table) && reflectionRestoreEvidenceTables.has(table)) {
          throw new Error(table === cutoffTable
            ? "Duplicate Reflection authority cutoff backup"
            : `Duplicate COPY block in Reflection restore evidence: ${table}`);
        }
        buf = tables.has(table) && !blocks.has(table) ? [line] : null;
        continue;
      }

      buf?.push(line);
      if (line === "\\.") {
        if (buf) blocks.set(current, buf.join("\n") + "\n");
        current = null;
        buf = null;
      }
    }
  } finally {
    stream.destroy();
    gunzip.destroy();
  }

  if (current === cutoffTable) throw new Error("Truncated Reflection authority cutoff backup");
  if (current !== null && buf) {
    log(`    WARNING: COPY block for ${current} had no "\\." terminator; dropped.`);
  }

  return blocks;
}
