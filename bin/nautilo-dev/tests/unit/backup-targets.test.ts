import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { DATA_TABLES, SERIAL_PK_TABLES } from "../../src/lib/docker-db";
import { RESTORE_DATA_TABLES } from "../../src/lib/preflight";
import { RESTORE_MIGRATIONS } from "../../src/lib/restore-migrations";

test("paid conversion recovery restores after its identity and execution parents", () => {
  const receipt = DATA_TABLES.indexOf("public.conversion_operations");
  expect(receipt).toBeGreaterThan(-1);
  for (const parent of ["users", "agents", "rooms", "tasks", "task_runs", "jobs"]) {
    const index = DATA_TABLES.indexOf(`public.${parent}`);
    expect(index).toBeGreaterThan(-1);
    expect(index).toBeLessThan(receipt);
  }
  expect(RESTORE_DATA_TABLES.has("public.conversion_operations")).toBe(true);
});

const schemaDir = new URL("../../../../packages/db/src/schema/", import.meta.url);

function collectSchemaTableNames(): string[] {
  const tableNames = new Set<string>();
  for (const entry of readdirSync(schemaDir)) {
    if (!entry.endsWith(".ts") || entry === "index.ts") continue;
    const source = readFileSync(new URL(entry, schemaDir), "utf8");
    const matches = source.matchAll(/pgTable\(\s*["']([^"']+)["']/g);
    for (const match of matches) {
      tableNames.add(`public.${match[1]}`);
    }
  }
  return Array.from(tableNames).sort();
}

describe("backup restore target allowlists", () => {
  test("includes all Bolter history and authority tables after their foreign-key parents", () => {
    const dependencies: Record<string, string[]> = {
      bolter_connections: ["users"],
      bolter_room_bindings: ["users", "agents", "rooms", "namespaces", "bolter_connections"],
      external_operator_sessions: ["users", "bolter_room_bindings"],
      bolter_inbox_receipts: ["users", "bolter_room_bindings", "session_messages", "jobs"],
      bolter_explicit_shares: ["users", "bolter_room_bindings", "session_messages"],
      bolter_outbox: ["users", "bolter_room_bindings", "session_messages", "bolter_inbox_receipts", "bolter_explicit_shares"],
      external_room_execution_claims: ["rooms"],
      external_operator_control_archive: ["users"],
    };
    for (const [table, parents] of Object.entries(dependencies)) {
      const child = DATA_TABLES.indexOf(`public.${table}`);
      expect(child).toBeGreaterThanOrEqual(0);
      expect(RESTORE_DATA_TABLES.has(`public.${table}`)).toBe(true);
      expect(RESTORE_MIGRATIONS.find(rule => rule.table === `public.${table}`)).toBeUndefined();
      for (const parent of parents) {
        const index = DATA_TABLES.indexOf(`public.${parent}`);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(index).toBeLessThan(child);
      }
    }
  });
  test("restores Soul admission receipts after their Human", () => {
    expect(DATA_TABLES.indexOf("public.users"))
      .toBeLessThan(DATA_TABLES.indexOf("public.soul_generation_attempts"));
  });
  test("restores personal capability preferences after their Human", () => {
    const preferences = "public.personal_capability_preferences";
    expect(DATA_TABLES.indexOf(preferences)).toBeGreaterThan(
      DATA_TABLES.indexOf("public.users"),
    );
    expect(RESTORE_DATA_TABLES.has(preferences)).toBe(true);
  });
  test("restores the public join selection after its Invite and Human", () => {
    const child = DATA_TABLES.indexOf("public.server_public_join");
    expect(DATA_TABLES.indexOf("public.users")).toBeLessThan(child);
    expect(DATA_TABLES.indexOf("public.invites")).toBeLessThan(child);
  });
  test("restores moderation authority after its foreign-key parents", () => {
    const parents: Record<string, string[]> = {
      group_moderation_scopes: ["groups", "rooms"],
      moderation_subjects: ["users"],
      moderation_actions: ["moderation_subjects"],
      moderation_restrictions: ["moderation_subjects", "moderation_actions"],
      server_admission: ["users", "moderation_actions"],
      server_moderation_policy: ["users"],
    };
    for (const [child, dependencies] of Object.entries(parents)) {
      const childIndex = DATA_TABLES.indexOf(`public.${child}`);
      expect(childIndex).toBeGreaterThanOrEqual(0);
      for (const parent of dependencies) {
        const parentIndex = DATA_TABLES.indexOf(`public.${parent}`);
        expect(parentIndex).toBeGreaterThanOrEqual(0);
        expect(parentIndex).toBeLessThan(childIndex);
      }
    }
  });
  test("restores immutable M322 retry receipts unchanged after every foreign-key parent", () => {
    const receipts = "public.content_access_operations";
    const receiptIndex = DATA_TABLES.indexOf(receipts);
    expect(receiptIndex).toBeGreaterThanOrEqual(0);
    for (const parent of ["public.users", "public.actors", "public.memories", "public.artifacts"]) {
      const parentIndex = DATA_TABLES.indexOf(parent);
      expect(parentIndex).toBeGreaterThanOrEqual(0);
      expect(parentIndex).toBeLessThan(receiptIndex);
    }
    expect(RESTORE_DATA_TABLES.has(receipts)).toBe(true);
    // The canonical restore recreates the database and COPY-inserts these
    // original terminal rows. A skip/remap would lose or reinterpret retries;
    // immutable UPDATE/DELETE/TRUNCATE guards remain enabled during COPY.
    expect(RESTORE_MIGRATIONS.find((rule) => rule.table === receipts)).toBeUndefined();
  });
  test("restores personal feed events and read state after their parents", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);
    expect(indexOf("public.actors")).toBeLessThan(indexOf("public.feed_events"));
    expect(indexOf("public.users")).toBeLessThan(indexOf("public.feed_recipients"));
    expect(indexOf("public.feed_events")).toBeLessThan(indexOf("public.feed_recipients"));
  });
  test("restores reverse Message repair receipts after exact protected revisions", () => {
    expect(DATA_TABLES.indexOf("public.session_message_crypto_revisions"))
      .toBeLessThan(DATA_TABLES.indexOf("public.session_message_ordinary_repairs"));
  });
  test("restores M313 Message backfill state after its foreign-key parents", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);
    const scans = "public.message_backfill_scans";
    const failures = "public.message_backfill_failures";
    const contexts = "public.message_backfill_tool_contexts";
    const pending = "public.message_backfill_tool_pending_calls";

    for (const child of [scans, contexts, pending]) {
      expect(indexOf("public.actors")).toBeLessThan(indexOf(child));
    }
    for (const child of [scans, failures]) {
      expect(indexOf("public.session_messages")).toBeLessThan(indexOf(child));
    }
    expect(indexOf(contexts)).toBeLessThan(indexOf(pending));
  });
  test("restores Memory source coverage after its canonical parents", () => {
    for (const parent of ["public.sessions", "public.agents", "public.rooms"]) {
      expect(DATA_TABLES.indexOf(parent)).toBeLessThan(DATA_TABLES.indexOf("public.memory_review_turns"));
    }
  });
  test("restores isolated recovery work after each durable parent", () => {
    const parents: Record<string, string> = {
      "public.memory_recovery_deferred_items": "public.memory_recovery_runs",
      "public.memory_review_effect_deliveries": "public.memory_review_receipts",
      "public.reflection_record_cold_proof_cells": "public.reflection_record_semantic_work",
    };
    for (const [table, parent] of Object.entries(parents)) {
      expect(DATA_TABLES.indexOf(parent)).toBeGreaterThanOrEqual(0);
      expect(DATA_TABLES.indexOf(table)).toBeGreaterThan(DATA_TABLES.indexOf(parent));
      expect(RESTORE_DATA_TABLES.has(table)).toBe(true);
      // These rows are portable durable work, including the encrypted proof
      // cells; older backups may omit them, but populated backups must not.
      expect(RESTORE_MIGRATIONS.find(rule => rule.table === table)).toBeUndefined();
    }
  });
  test("restores Journal recovery authorizations after their source batches", () => {
    const journal = DATA_TABLES.indexOf("public.room_journal_batches");
    const recoveries = DATA_TABLES.indexOf("public.room_journal_model_recoveries");
    expect(journal).toBeGreaterThanOrEqual(0);
    expect(recoveries).toBeGreaterThan(journal);
  });
  test("preserves retirement and Reflection recovery evidence after the work it refers to", () => {
    const orderedPairs = [
      ["public.memory_review_turns", "public.memory_review_owner_retirements"],
      ["public.room_journal_batches", "public.room_journal_owner_retirements"],
      ["public.reflection_records", "public.room_events"],
      ["public.crypto_objects", "public.room_events"],
      ["public.room_events", "public.room_journal_event_isolations"],
      ["public.reflection_record_semantic_work", "public.reflection_record_fresh_assessments"],
      ["public.reflection_record_semantic_work", "public.reflection_summary_recoveries"],
    ] as const;
    for (const [work, audit] of orderedPairs) {
      expect(DATA_TABLES.indexOf(work)).toBeGreaterThanOrEqual(0);
      expect(DATA_TABLES.indexOf(audit)).toBeGreaterThan(DATA_TABLES.indexOf(work));
    }
  });
  test("restore and preflight cover every current Drizzle schema table", () => {
    const schemaTables = collectSchemaTableNames();

    for (const table of schemaTables) {
      expect(DATA_TABLES).toContain(table);
      expect(RESTORE_DATA_TABLES.has(table)).toBe(true);
    }
    expect([...DATA_TABLES].sort()).toEqual(schemaTables);
    expect([...RESTORE_DATA_TABLES].sort()).toEqual(schemaTables);
  });

  test("preserves Task repair and wake recovery state after every schema parent", () => {
    const parents: Record<string, readonly string[]> = {
      "public.task_historical_content_crypto_staging_receipts": ["public.crypto_objects"],
      "public.foreground_memory_crypto_publication_receipts": ["public.crypto_objects"],
      "public.task_content_backfill_scans": ["public.actors"],
      "public.task_content_backfill_failures": [],
      "public.protected_task_wake_continuation_receipts": [
        "public.jobs", "public.tasks", "public.task_runs", "public.rooms",
        "public.protected_task_run_output_bindings",
      ],
    };
    for (const [table, dependencies] of Object.entries(parents)) {
      expect(DATA_TABLES.indexOf(table)).toBeGreaterThanOrEqual(0);
      expect(RESTORE_DATA_TABLES.has(table)).toBe(true);
      expect(RESTORE_MIGRATIONS.find(rule => rule.table === table)).toBeUndefined();
      for (const parent of dependencies) {
        expect(DATA_TABLES.indexOf(parent)).toBeGreaterThanOrEqual(0);
        expect(DATA_TABLES.indexOf(table)).toBeGreaterThan(DATA_TABLES.indexOf(parent));
      }
    }
  });

  test("restores cancellation staging receipts after their encrypted object", () => {
    const receipt = "public.task_cancellation_crypto_staging_receipts";
    expect(DATA_TABLES.indexOf(receipt)).toBeGreaterThan(DATA_TABLES.indexOf("public.crypto_objects"));
    expect(RESTORE_DATA_TABLES.has(receipt)).toBe(true);
    expect(RESTORE_MIGRATIONS.find(rule => rule.table === receipt)).toBeUndefined();
  });

  test("restores Task crypto revisions before their mapped product rows", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);

    expect(indexOf("public.task_definition_crypto_revisions")).toBeLessThan(
      indexOf("public.tasks"),
    );
    expect(indexOf("public.task_run_result_crypto_revisions")).toBeLessThan(
      indexOf("public.task_runs"),
    );
    expect(indexOf("public.task_runs")).toBeLessThan(
      indexOf("public.protected_task_run_output_bindings"),
    );
  });

  test("advances Task crypto ledger sequences after COPY restore", () => {
    const byTable = new Map(
      SERIAL_PK_TABLES.map((entry) => [entry.table, entry]),
    );

    expect(byTable.get("task_definition_crypto_revisions")).toEqual({
      table: "task_definition_crypto_revisions",
      seq: "task_definition_crypto_revisions_sequence_seq",
      pkCol: "sequence",
    });
    expect(byTable.get("task_run_result_crypto_revisions")).toEqual({
      table: "task_run_result_crypto_revisions",
      seq: "task_run_result_crypto_revisions_sequence_seq",
      pkCol: "sequence",
    });
  });

  test("restores push lifecycle rows after their foreign-key parents", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);

    expect(indexOf("public.users")).toBeLessThan(
      indexOf("public.push_installation_bindings"),
    );
    expect(indexOf("public.session_messages")).toBeLessThan(
      indexOf("public.push_message_candidates"),
    );
    expect(indexOf("public.push_installation_bindings")).toBeLessThan(
      indexOf("public.push_notification_test_intents"),
    );
    expect(indexOf("public.push_installation_bindings")).toBeLessThan(
      indexOf("public.push_notification_deliveries"),
    );
  });

  test("restores connected website accounts after their owning Human", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);

    expect(indexOf("public.users")).toBeLessThan(
      indexOf("public.connected_web_accounts"),
    );
  });

  test("restores connected website operations and activity after their foreign-key parents", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);
    const accounts = "public.connected_web_accounts";
    const actions = "public.connected_web_action_operations";
    const operations = "public.connected_web_operations";
    const activity = "public.connected_web_operation_activity_entries";

    expect(indexOf("public.users")).toBeLessThan(indexOf(actions));
    expect(indexOf(accounts)).toBeLessThan(indexOf(actions));
    for (const parent of ["public.users", "public.agents", "public.rooms", accounts, actions]) {
      expect(indexOf(parent)).toBeLessThan(indexOf(operations));
    }
    expect(indexOf(operations)).toBeLessThan(indexOf(activity));
  });

  test("restores M282 live Shadow turns before linked Message revisions", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);
    const turns = "public.conversation_shadow_turn_operations";
    const signers = "public.conversation_shadow_turn_agent_signers";
    const attempts = "public.conversation_shadow_turn_plan_attempts";

    expect(indexOf("public.sessions")).toBeLessThan(indexOf(turns));
    expect(indexOf("public.rooms")).toBeLessThan(indexOf(turns));
    expect(indexOf(turns)).toBeLessThan(indexOf(signers));
    expect(indexOf(turns)).toBeLessThan(indexOf(attempts));
    expect(indexOf(turns)).toBeLessThan(
      indexOf("public.session_message_crypto_revisions"),
    );
  });

  test("restores M295 Human-peer operations before their children and linked Message revisions", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);
    const operations = "public.conversation_human_peer_shadow_operations";
    const acknowledgements =
      "public.conversation_human_peer_shadow_acknowledgements";
    const attempts = "public.conversation_human_peer_shadow_plan_attempts";

    expect(indexOf("public.sessions")).toBeLessThan(indexOf(operations));
    expect(indexOf("public.rooms")).toBeLessThan(indexOf(operations));
    expect(indexOf(operations)).toBeLessThan(indexOf(acknowledgements));
    expect(indexOf(operations)).toBeLessThan(indexOf(attempts));
    expect(indexOf(operations)).toBeLessThan(
      indexOf("public.session_message_crypto_revisions"),
    );
  });

  test("restores M296/M298 shared-Agent operations, Runtime invocations, and executions before their children and linked Message revisions", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);
    const operations = "public.conversation_shared_agent_shadow_operations";
    const invocations =
      "public.conversation_shared_agent_shadow_invocations";
    const executions = "public.conversation_shared_agent_shadow_executions";
    const inputs =
      "public.conversation_shared_agent_shadow_execution_inputs";
    const acknowledgements =
      "public.conversation_shared_agent_shadow_acknowledgements";
    const attempts = "public.conversation_shared_agent_shadow_plan_attempts";
    const revisions = "public.session_message_crypto_revisions";

    expect(indexOf("public.sessions")).toBeLessThan(indexOf(operations));
    expect(indexOf("public.rooms")).toBeLessThan(indexOf(operations));
    expect(indexOf("public.sessions")).toBeLessThan(indexOf(invocations));
    expect(indexOf("public.rooms")).toBeLessThan(indexOf(invocations));
    expect(indexOf(invocations)).toBeLessThan(indexOf(executions));
    expect(indexOf(operations)).toBeLessThan(indexOf(executions));
    expect(indexOf(operations)).toBeLessThan(indexOf(inputs));
    expect(indexOf(executions)).toBeLessThan(indexOf(inputs));
    expect(indexOf(operations)).toBeLessThan(indexOf(acknowledgements));
    expect(indexOf(operations)).toBeLessThan(indexOf(attempts));
    expect(indexOf(operations)).toBeLessThan(indexOf(revisions));
    expect(indexOf(executions)).toBeLessThan(indexOf(revisions));
  });

  test("restores M301 V2 Domain authority in foreign-key order", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);
    const operations = "public.domain_key_publication_operations";
    const heads = "public.domain_key_heads";
    const requests = "public.domain_key_recipient_requests";
    const envelopes = "public.domain_key_recipient_envelopes";
    const acknowledgements = "public.domain_key_envelope_acknowledgements";
    const bindings = "public.namespace_domain_key_bindings";
    const namespaceHeads = "public.namespace_domain_key_heads";

    expect(indexOf("public.crypto_domains")).toBeLessThan(indexOf(operations));
    expect(indexOf("public.human_crypto_devices")).toBeLessThan(
      indexOf(operations),
    );
    expect(indexOf(operations)).toBeLessThan(indexOf(heads));
    expect(indexOf(heads)).toBeLessThan(indexOf(requests));
    expect(indexOf(requests)).toBeLessThan(indexOf(envelopes));
    expect(indexOf(envelopes)).toBeLessThan(indexOf(acknowledgements));
    expect(indexOf(heads)).toBeLessThan(indexOf(bindings));
    expect(indexOf(bindings)).toBeLessThan(indexOf(namespaceHeads));
  });

  test("restores M303 device admissions after their canonical device parent", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);
    const challenges = "public.human_crypto_device_admission_challenges";
    const admissions = "public.human_crypto_device_admissions";

    expect(indexOf("public.human_crypto_devices")).toBeLessThan(
      indexOf(challenges),
    );
    expect(indexOf("public.human_crypto_devices")).toBeLessThan(
      indexOf(admissions),
    );
    expect(indexOf("public.nautilo_instance_identity")).toBeLessThan(
      indexOf(challenges),
    );
    expect(indexOf("public.nautilo_instance_identity")).toBeLessThan(
      indexOf(admissions),
    );
  });

  test("restores M244 background authority children in foreign-key order", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);
    const parent = "public.background_crypto_authorization_requests";
    const domains =
      "public.background_crypto_authorization_domain_requirements";
    const namespaces =
      "public.background_crypto_authorization_namespace_requirements";

    expect(indexOf(parent)).toBeLessThan(indexOf(domains));
    expect(indexOf(domains)).toBeLessThan(indexOf(namespaces));
  });

  test("restores M251 scope-close operations before their captured items", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);

    expect(indexOf("public.users")).toBeLessThan(
      indexOf("public.agent_scope_close_operations"),
    );
    expect(indexOf("public.agents")).toBeLessThan(
      indexOf("public.agent_scope_close_operations"),
    );
    expect(indexOf("public.agent_scope_close_operations")).toBeLessThan(
      indexOf("public.agent_scope_close_items"),
    );
  });

  test("restores M261 protected Artifact parents before lifecycle references", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);

    expect(indexOf("public.crypto_objects")).toBeLessThan(
      indexOf("public.artifacts"),
    );
    expect(indexOf("public.artifacts")).toBeLessThan(
      indexOf("public.artifact_namespaces"),
    );
    expect(indexOf("public.artifact_crypto_blobs")).toBeLessThan(
      indexOf("public.artifact_crypto_revisions"),
    );
  });

  test("restores Video take links after every foreign-key parent", () => {
    const child = DATA_TABLES.indexOf("public.video_generation_links");
    expect(child).toBeGreaterThanOrEqual(0);
    for (const parent of ["public.users", "public.rooms", "public.namespaces", "public.artifacts", "public.media_generations"]) {
      expect(DATA_TABLES.indexOf(parent)).toBeGreaterThanOrEqual(0);
      expect(DATA_TABLES.indexOf(parent)).toBeLessThan(child);
    }
  });

  test("restores rollout items after their rollout header", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);

    expect(indexOf("public.member_rollouts")).toBeLessThan(
      indexOf("public.member_rollout_items"),
    );
  });

  test("restores M258 authority alternatives after their projection parent", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);

    expect(indexOf("public.reflection_records")).toBeLessThan(
      indexOf("public.reflection_record_authority_projections"),
    );
    expect(indexOf("public.reflection_record_authority_projections")).toBeLessThan(
      indexOf("public.reflection_record_authority_alternatives"),
    );
  });

  test("restores M327 exposure dependencies after their Record parents", () => {
    const records = DATA_TABLES.indexOf("public.reflection_records");
    const dependencies = DATA_TABLES.indexOf(
      "public.reflection_record_authority_dependencies",
    );

    expect(records).toBeGreaterThanOrEqual(0);
    expect(dependencies).toBeGreaterThan(records);
    expect(
      RESTORE_DATA_TABLES.has(
        "public.reflection_record_authority_dependencies",
      ),
    ).toBe(true);
  });

  test("restores M264 search projections after their canonical Record parent", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);

    expect(indexOf("public.reflection_records")).toBeLessThan(
      indexOf("public.reflection_record_search_projections"),
    );
  });

  test("restores M260 Invite redemptions after both foreign-key parents", () => {
    const indexOf = (table: string): number => DATA_TABLES.indexOf(table);

    expect(indexOf("public.users")).toBeLessThan(
      indexOf("public.invite_redemptions"),
    );
    expect(indexOf("public.invites")).toBeLessThan(
      indexOf("public.invite_redemptions"),
    );
  });
});
