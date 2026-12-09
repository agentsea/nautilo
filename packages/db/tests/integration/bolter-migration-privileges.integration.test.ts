/**
 * Opt-in PostgreSQL upgrade regression, with no configured DB and an ephemeral port.
 * NAUTILO_TEST_BOLTER_MIGRATIONS=1 bun test --timeout 60000 packages/db/tests/integration/bolter-migration-privileges.integration.test.ts
 * For a fresh UTF-8 native PostgreSQL 17 cluster with pgvector, additionally set
 * NAUTILO_BOLTER_MIGRATION_TEST_PORT to its loopback port (trust-auth postgres).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { verifyMagentLifecycle } from "./helpers/magent-lifecycle";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql as drizzleSql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { __resetSharedDirectCryptoDbForTests, getSharedDirectCryptoDb } from "../../src/config/crypto-database";
import { BACKGROUND_AUTHORIZATION_COLLECTION_LIMITS } from "../../src/schema/crypto-storage";
import { buildFullLegacyRoleRepairSql } from "../../src/utils/legacy-role-repair";
import { buildAgentRoleGrantsSql } from "../../src/utils/agent-role-grants";

const image = "pgvector/pgvector@sha256:494dff7e67e7bc2c826b94c331364978d145ebb86fd338154138b084223b7f67";
const owner = crypto.randomUUID();
const label = "ai.nautilo.test.bolter-migrations";
const directory = new URL("../../src/migrations/", import.meta.url);
const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", directory), "utf8")) as {
  version: string;
  dialect: string;
  entries: { idx: number; when: number; tag: string; breakpoints: boolean }[];
};
let container = "";
let port = "";
const nativePort = process.env["NAUTILO_BOLTER_MIGRATION_TEST_PORT"];
let nativeDatabaseCreated = false;
function docker(args: string[], input?: string) {
  return Bun.spawnSync(["docker", ...args], { stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe" });
}
function sql(query: string, succeeds = true): string {
  const args = ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "nautilo", "--single-transaction"];
  const result = nativePort
    ? Bun.spawnSync(["psql", "-h", "127.0.0.1", "-p", port, ...args], { stdin: Buffer.from(query), stdout: "pipe", stderr: "pipe" })
    : docker(["exec", "-i", container, "psql", ...args], query);
  if (succeeds && result.exitCode !== 0) throw new Error(result.stderr.toString());
  if (!succeeds) {
    expect(result.exitCode).not.toBe(0);
    return result.stderr.toString();
  }
  return result.stdout.toString().trim();
}

function createBaselineMigrations(): string {
  const folder = mkdtempSync(join(tmpdir(), "nautilo-migration-baseline-"));
  mkdirSync(join(folder, "meta"));
  const entries = journal.entries.filter(entry => entry.idx < 341);
  writeFileSync(join(folder, "meta", "_journal.json"), JSON.stringify({
    version: journal.version,
    dialect: journal.dialect,
    entries,
  }));
  for (const entry of entries) {
    symlinkSync(fileURLToPath(new URL(`${entry.tag}.sql`, directory)), join(folder, `${entry.tag}.sql`));
  }
  return folder;
}

describe.skipIf(process.env["NAUTILO_TEST_BOLTER_MIGRATIONS"] !== "1")("packaged Bolter migration privileges", () => {
  beforeAll(async () => {
    if (nativePort !== undefined) {
      if (!/^\d+$/u.test(nativePort)) throw new Error("Invalid isolated native PostgreSQL fixture port");
      port = nativePort;
      const admin = postgres(`postgres://postgres@127.0.0.1:${port}/postgres`, { max: 1, onnotice: () => {} });
      try {
        const existing = await admin`SELECT 1 FROM pg_roles WHERE rolname IN ('nautilo', 'nautilo_agent', 'nautilo_crypto')
          UNION ALL SELECT 1 FROM pg_database WHERE datname = 'nautilo'`;
        if (existing.length) throw new Error("Dedicated empty migration cluster required; refusing existing Nautilo database or roles");
        await admin`CREATE DATABASE nautilo`;
        nativeDatabaseCreated = true;
      } finally { await admin.end(); }
    } else {
      const created = docker(["run", "-d", "--pull=never", "--tmpfs", "/var/lib/postgresql/data", "-p", "127.0.0.1::5432", "--name", `nautilo-bolter-migrations-${owner}`, "--label", `${label}=${owner}`, "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-e", "POSTGRES_DB=nautilo", image]);
      if (created.exitCode !== 0) throw new Error(created.stderr.toString());
      container = created.stdout.toString().trim();
      // Same isolated-fixture readiness bound as the existing legacy-grants suite.
      const deadline = Date.now() + 30_000;
      while (docker(["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "nautilo"]).exitCode !== 0) {
        if (Date.now() > deadline) throw new Error("Owned PostgreSQL fixture did not become ready");
        await Bun.sleep(100);
      }
      const published = docker(["port", container, "5432/tcp"]);
      if (published.exitCode !== 0) throw new Error(published.stderr.toString());
      port = published.stdout.toString().trim().split(":").at(-1) ?? "";
      if (!/^\d+$/.test(port)) throw new Error(`Unexpected PostgreSQL fixture port: ${port}`);
    }
    sql("CREATE ROLE nautilo LOGIN BYPASSRLS; CREATE ROLE nautilo_agent; CREATE ROLE nautilo_crypto; ALTER DATABASE nautilo OWNER TO nautilo; CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pgcrypto;");
    const baseline = createBaselineMigrations();
    const client = postgres(`postgres://postgres@127.0.0.1:${port}/nautilo`, {
      max: 1,
      onnotice: () => {},
    });
    try {
      await migrate(drizzle(client), { migrationsFolder: baseline });
    } finally {
      await client.end();
      rmSync(baseline, { recursive: true, force: true });
    }
    sql(buildFullLegacyRoleRepairSql());
    sql("ALTER SCHEMA drizzle OWNER TO nautilo; ALTER TABLE drizzle.__drizzle_migrations OWNER TO nautilo; ALTER SEQUENCE drizzle.__drizzle_migrations_id_seq OWNER TO nautilo;");
  });

  afterAll(async () => {
    if (nativePort !== undefined) {
      if (!nativeDatabaseCreated) return;
      const admin = postgres(`postgres://postgres@127.0.0.1:${port}/postgres`, { max: 1, onnotice: () => {} });
      try {
        await admin`DROP DATABASE nautilo WITH (FORCE)`;
        for (const role of ["nautilo_agent", "nautilo_crypto", "nautilo"]) await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
      } finally { await admin.end(); }
      return;
    }
    if (!container) return;
    const inspected = docker(["inspect", "--format", `{{index .Config.Labels "${label}"}}`, container]);
    expect(inspected.exitCode).toBe(0);
    expect(inspected.stdout.toString().trim()).toBe(owner);
    expect(docker(["rm", "-f", "-v", container]).exitCode).toBe(0);
  });

  test("reproduces the original denial, applies the complete new tail as its non-superuser owner and retains restricted ACLs", async () => {
    const original = readFileSync(new URL("0341_bent_dust.sql", directory), "utf8");
    expect(sql(`SET ROLE nautilo; ${original}`, false)).toContain("permission denied for table bolter_connections");
    expect(sql("SELECT to_regclass('public.bolter_connections') IS NULL")).toBe("t");
    const restore = Bun.spawnSync(["bun", "scripts/migrate-restore.ts"], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: { ...process.env, DB_DIRECT_CONNECTION: `postgres://nautilo@127.0.0.1:${port}/nautilo` },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (restore.exitCode !== 0) throw new Error(restore.stderr.toString());
    sql(`SET ROLE nautilo; ${buildAgentRoleGrantsSql()}`);
    const canonical = readMigrationFiles({ migrationsFolder: fileURLToPath(directory) });
    const expectedLedger = canonical
      .map(({ hash, folderMillis }) => `${hash}|${folderMillis}`)
      .sort()
      .join("\n");
    expect(sql("SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY hash, created_at"))
      .toBe(expectedLedger);
    expect(sql("SELECT rolsuper, rolcreaterole FROM pg_roles WHERE rolname = 'nautilo'")).toBe("f|f");
    expect(sql("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.room_journal_event_isolations'::regclass")).toBe("t|t");
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      expect(sql(`SELECT has_table_privilege('nautilo', 'public.room_journal_event_isolations', '${privilege}'),
        has_table_privilege('nautilo_agent', 'public.room_journal_event_isolations', '${privilege}'),
        has_table_privilege('nautilo_crypto', 'public.room_journal_event_isolations', '${privilege}'),
        has_table_privilege('nautilo_feed_reader', 'public.room_journal_event_isolations', '${privilege}')`)).toBe("t|f|f|f");
    }
    for (const table of ["bolter_connections", "bolter_room_bindings", "bolter_inbox_receipts", "bolter_outbox", "bolter_explicit_shares"]) {
      expect(sql(`SELECT has_table_privilege('nautilo', 'public.${table}', 'TRIGGER'), has_table_privilege('nautilo_agent', 'public.${table}', 'TRIGGER'), has_table_privilege('nautilo_crypto', 'public.${table}', 'TRIGGER')`)).toBe("f|f|f");
      expect(sql(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.${table}'::regclass`)).toBe("t|t");
    }
    expect(sql("SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('bolter_connection_lifecycle','bolter_binding_lifecycle','bolter_inbox_lifecycle','bolter_outbox_lifecycle','bolter_final_reply_authority','bolter_reviewed_share_authority')")).toBe("6");
    expect(sql("SELECT pg_get_expr(polwithcheck, polrelid) LIKE '%published%' FROM pg_policy WHERE polrelid = 'public.memory_review_receipts'::regclass AND polname = 'memory_review_receipts_agent'")).toBe("t");
    expect(sql("SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname = 'task_wake_continuation_immutable' AND tgrelid = 'public.protected_task_wake_continuation_receipts'::regclass")).toBe("1");
    expect(sql("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.protected_task_wake_continuation_receipts'::regclass")).toBe("t|t");
    expect(sql("SELECT has_table_privilege('nautilo', 'public.protected_task_wake_continuation_receipts', 'TRIGGER'), has_table_privilege('nautilo_agent', 'public.protected_task_wake_continuation_receipts', 'TRIGGER'), has_table_privilege('nautilo_crypto', 'public.protected_task_wake_continuation_receipts', 'TRIGGER')")).toBe("f|f|f");
    expect(sql("SELECT has_table_privilege('nautilo', 'public.protected_task_wake_continuation_receipts', 'SELECT'), has_table_privilege('nautilo', 'public.protected_task_wake_continuation_receipts', 'INSERT'), has_table_privilege('nautilo', 'public.protected_task_wake_continuation_receipts', 'UPDATE'), has_table_privilege('nautilo', 'public.protected_task_wake_continuation_receipts', 'DELETE')")).toBe("t|t|f|f");
    expect(sql("SELECT has_column_privilege('nautilo', 'public.protected_task_wake_continuation_receipts', 'wake_job_id', 'UPDATE'), has_column_privilege('nautilo', 'public.protected_task_wake_continuation_receipts', 'task_id', 'UPDATE')")).toBe("t|f");
    expect(sql("SELECT has_table_privilege('nautilo_agent', 'public.protected_task_wake_continuation_receipts', 'SELECT'), has_table_privilege('nautilo_agent', 'public.protected_task_wake_continuation_receipts', 'INSERT'), has_table_privilege('nautilo_agent', 'public.protected_task_wake_continuation_receipts', 'UPDATE'), has_table_privilege('nautilo_agent', 'public.protected_task_wake_continuation_receipts', 'DELETE'), has_table_privilege('nautilo_crypto', 'public.protected_task_wake_continuation_receipts', 'SELECT'), has_table_privilege('nautilo_crypto', 'public.protected_task_wake_continuation_receipts', 'INSERT'), has_table_privilege('nautilo_crypto', 'public.protected_task_wake_continuation_receipts', 'UPDATE'), has_table_privilege('nautilo_crypto', 'public.protected_task_wake_continuation_receipts', 'DELETE')")).toBe("f|f|f|f|f|f|f|f");
    expect(sql("SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname = 'foreground_memory_publication_immutable' AND tgrelid = 'public.foreground_memory_crypto_publication_receipts'::regclass")).toBe("1");
    expect(sql("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.foreground_memory_crypto_publication_receipts'::regclass")).toBe("t|t");
    expect(sql("SELECT has_table_privilege('nautilo', 'public.foreground_memory_crypto_publication_receipts', 'TRIGGER'), has_table_privilege('nautilo_agent', 'public.foreground_memory_crypto_publication_receipts', 'TRIGGER'), has_table_privilege('nautilo_crypto', 'public.foreground_memory_crypto_publication_receipts', 'TRIGGER')")).toBe("f|f|f");
    expect(sql("SELECT has_table_privilege('nautilo_crypto', 'public.foreground_memory_crypto_publication_receipts', 'SELECT'), has_table_privilege('nautilo_crypto', 'public.foreground_memory_crypto_publication_receipts', 'INSERT'), has_table_privilege('nautilo_crypto', 'public.foreground_memory_crypto_publication_receipts', 'UPDATE'), has_table_privilege('nautilo_crypto', 'public.foreground_memory_crypto_publication_receipts', 'DELETE')")).toBe("t|t|f|f");
    expect(sql("SELECT has_table_privilege('nautilo', 'public.foreground_memory_crypto_publication_receipts', 'SELECT'), has_table_privilege('nautilo', 'public.foreground_memory_crypto_publication_receipts', 'INSERT'), has_table_privilege('nautilo', 'public.foreground_memory_crypto_publication_receipts', 'UPDATE'), has_table_privilege('nautilo', 'public.foreground_memory_crypto_publication_receipts', 'DELETE'), has_table_privilege('nautilo_agent', 'public.foreground_memory_crypto_publication_receipts', 'SELECT'), has_table_privilege('nautilo_agent', 'public.foreground_memory_crypto_publication_receipts', 'INSERT'), has_table_privilege('nautilo_agent', 'public.foreground_memory_crypto_publication_receipts', 'UPDATE'), has_table_privilege('nautilo_agent', 'public.foreground_memory_crypto_publication_receipts', 'DELETE')")).toBe("f|f|f|f|f|f|f|f");
    expect(sql("SELECT has_function_privilege('nautilo', 'public.reject_foreground_memory_publication_update()', 'EXECUTE'), has_function_privilege('nautilo_agent', 'public.reject_foreground_memory_publication_update()', 'EXECUTE'), has_function_privilege('nautilo_crypto', 'public.reject_foreground_memory_publication_update()', 'EXECUTE')")).toBe("f|f|f");
    expect(sql("SELECT has_function_privilege('nautilo', 'public.bolter_assert_current_binding(uuid,uuid,integer,integer)', 'EXECUTE'), has_function_privilege('nautilo_agent', 'public.bolter_assert_current_binding(uuid,uuid,integer,integer)', 'EXECUTE'), has_function_privilege('nautilo_crypto', 'public.bolter_assert_current_binding(uuid,uuid,integer,integer)', 'EXECUTE')")).toBe("f|t|f");
    expect(sql("SELECT has_column_privilege('nautilo', 'public.bolter_room_bindings', 'user_id', 'REFERENCES'), has_column_privilege('nautilo', 'public.bolter_room_bindings', 'id', 'REFERENCES')")).toBe("f|f");
    expect(sql("SELECT has_table_privilege('nautilo_agent', 'public.bolter_connections', 'SELECT'), has_table_privilege('nautilo_agent', 'public.bolter_connections', 'INSERT'), has_table_privilege('nautilo_agent', 'public.bolter_connections', 'UPDATE'), has_table_privilege('nautilo_agent', 'public.bolter_connections', 'DELETE')")).toBe("t|t|t|f");
  });
  test("mAgent control receipts and results survive restart without conversation rows and preserve cancellation authority", async () => {
    await verifyMagentLifecycle(port);
  });

  test("older crypto sessions keep unaffected work and cannot read or cancel retirement-aware extraction", async () => {
    const ownerId = crypto.randomUUID();
    const retiredRoomId = crypto.randomUUID();
    const liveRoomId = crypto.randomUUID();
    const rebuiltRoomId = crypto.randomUUID();
    const retiredNamespace = crypto.randomUUID();
    const liveNamespace = crypto.randomUUID();
    const rebuiltNamespace = crypto.randomUUID();
    const retiredBatch = crypto.randomUUID();
    const retiredFutureBatch = crypto.randomUUID();
    const liveBatch = crypto.randomUUID();
    const rebuiltBatch = crypto.randomUUID();
    const extractionId = crypto.randomUUID();
    const historicalId = crypto.randomUUID();
    const guardedRebuildId = crypto.randomUUID();
    const compactionId = crypto.randomUUID();
    const unaffectedId = crypto.randomUUID();
    const newGenerationId = crypto.randomUUID();
    const authIds = [extractionId, historicalId, guardedRebuildId, compactionId, unaffectedId, newGenerationId];
    const domainId = crypto.randomUUID();
    const values = [
      [extractionId, retiredFutureBatch, retiredNamespace, "stenographer.extraction", "journal.extract"],
      [historicalId, retiredFutureBatch, retiredNamespace, "stenographer.historical", "journal.extract"],
      [guardedRebuildId, retiredFutureBatch, retiredNamespace, "stenographer.rebuild", "journal.rebuild"],
      [compactionId, retiredFutureBatch, retiredNamespace, "stenographer.compaction", "journal.compact"],
      [unaffectedId, liveBatch, liveNamespace, "stenographer.extraction", "journal.extract"],
      [newGenerationId, rebuiltBatch, rebuiltNamespace, "stenographer.rebuild", "journal.rebuild"],
    ].map(([request, work, namespace, kind, purpose]) => `(
      '${request}', 2, sha256(convert_to('${request}', 'UTF8')), '${request}', '${work}', '${kind}', '${purpose}',
      '${namespace}', '${domainId}', 'processor', 'stenographer', 1, 0, 0, 0, 0, 'awaiting_recipient', 0,
      ${BACKGROUND_AUTHORIZATION_COLLECTION_LIMITS.maximumAttempts}, now(), now()
    )`).join(",");
    sql(`
      ALTER ROLE nautilo_crypto LOGIN;
      GRANT CONNECT ON DATABASE nautilo TO nautilo_crypto;
      INSERT INTO users (id, name) VALUES ('${ownerId}', 'Retirement role fixture');
      INSERT INTO namespaces (id, scope, label) VALUES
        ('${retiredNamespace}', 'room', 'Retired sources'),
        ('${liveNamespace}', 'room', 'Unaffected sources'),
        ('${rebuiltNamespace}', 'room', 'New rebuild generation');
      INSERT INTO rooms (id, owner_id, type, label, graph_thread_id, namespace_id) VALUES
        ('${retiredRoomId}', '${ownerId}', 'private', 'Retired', '${retiredRoomId}', '${retiredNamespace}'),
        ('${liveRoomId}', '${ownerId}', 'private', 'Live', '${liveRoomId}', '${liveNamespace}'),
        ('${rebuiltRoomId}', '${ownerId}', 'private', 'Rebuilt', '${rebuiltRoomId}', '${rebuiltNamespace}');
      INSERT INTO room_journal_state (room_id, last_processed_message_id, extractor_version, rebuild_generation) VALUES
        ('${retiredRoomId}', 1, 'm241-v1', 0),
        ('${liveRoomId}', 0, 'm241-v1', 0),
        ('${rebuiltRoomId}', 1, 'm241-v1', 1);
      INSERT INTO room_journal_batches (id, room_id, from_message_id_exclusive, through_message_id_inclusive, extractor_version, status) VALUES
        ('${retiredBatch}', '${retiredRoomId}', 0, 1, 'm241-v1', 'failed'),
        ('${retiredFutureBatch}', '${retiredRoomId}', 1, 2, 'm241-v1', 'running'),
        ('${liveBatch}', '${liveRoomId}', 0, 1, 'm241-v1', 'running'),
        ('${rebuiltBatch}', '${rebuiltRoomId}', 1, 2, 'm241-v1', 'running');
      INSERT INTO room_journal_owner_retirements
        (batch_id, room_id, rebuild_generation, from_message_id_exclusive, through_message_id_inclusive,
         source_ids, owner_id, disabled_at, source_commitment, preview_commitment, authorized_by, policy_version) VALUES
        ('${retiredBatch}', '${retiredRoomId}', 0, 0, 1, ARRAY[1], '${ownerId}', now(), 'fixture', 'fixture', '${ownerId}', 1),
        ('${crypto.randomUUID()}', '${rebuiltRoomId}', 0, 0, 1, ARRAY[1], '${ownerId}', now(), 'fixture', 'fixture', '${ownerId}', 1);
      INSERT INTO background_crypto_authorization_requests
        (request_id, format_version, work_identity_hash, idempotency_key, work_id, work_kind, purpose, namespace_id,
         domain_id, credential_subject_kind, processor_kind, processor_version, expected_namespace_access_revision,
         expected_policy_revision, recipient_generation, request_revision, state, retry_count, maximum_attempts, created_at, updated_at)
      VALUES ${values}
    `);
    const cryptoUrl = `postgres://nautilo_crypto:fixture@127.0.0.1:${port}/nautilo`;
    const old = postgres(cryptoUrl, { max: 1 });
    const previousUrl = process.env["DB_CRYPTO_CONNECTION_STRING"];
    try {
      const visible = await old<{ request_id: string }[]>`
        SELECT request_id FROM background_crypto_authorization_requests WHERE request_id = ANY(${authIds})
      `;
      expect(visible.map(row => row.request_id).sort()).toEqual([compactionId, unaffectedId, newGenerationId].sort());
      const oldUpdate = await old<{ request_id: string }[]>`
        UPDATE background_crypto_authorization_requests
        SET state = 'cancelled', terminal_reason = 'superseded', finished_at = now(), updated_at = now(),
            request_revision = request_revision + 1
        WHERE request_id = ANY(${authIds}) RETURNING request_id
      `;
      expect(oldUpdate.map(row => row.request_id).sort()).toEqual([compactionId, unaffectedId, newGenerationId].sort());
      const denied = await old`SELECT * FROM room_journal_owner_retirements`.catch((error: unknown) => error);
      expect(denied).toMatchObject({ code: "42501" });

      process.env["DB_CRYPTO_CONNECTION_STRING"] = cryptoUrl;
      const current = getSharedDirectCryptoDb();
      const rows = await current.execute<{ request_id: string; capability: string; role: string }>(drizzleSql`
        SELECT request_id, current_setting('nautilo.journal_retirement_aware', true) AS capability, session_user AS role
        FROM background_crypto_authorization_requests WHERE request_id IN (${drizzleSql.join(authIds.map(id => drizzleSql`${id}`), drizzleSql`, `)})
      `);
      expect(rows.map(row => row.request_id).sort()).toEqual(authIds.sort());
      expect(rows.every(row => row.capability === "v1" && row.role === "nautilo_crypto")).toBe(true);
      const currentUpdate = await current.execute<{ request_id: string }>(drizzleSql`
        UPDATE background_crypto_authorization_requests SET request_revision = request_revision + 1
        WHERE request_id = ${extractionId} RETURNING request_id
      `);
      expect(currentUpdate.map(row => row.request_id)).toEqual([extractionId]);
    } finally {
      await old.end();
      await __resetSharedDirectCryptoDbForTests();
      if (previousUrl === undefined) delete process.env["DB_CRYPTO_CONNECTION_STRING"];
      else process.env["DB_CRYPTO_CONNECTION_STRING"] = previousUrl;
    }
  });

  test("restores the exact Journal marker ACL after full role repair", () => {
    sql(buildFullLegacyRoleRepairSql());
    expect(sql(`SELECT grantee::regrole::text, string_agg(privilege_type, ',' ORDER BY privilege_type)
      FROM pg_class c, aclexplode(c.relacl) acl
      WHERE c.oid = 'public.room_journal_event_isolations'::regclass
      GROUP BY grantee ORDER BY grantee`)).toBe("nautilo|DELETE,INSERT,SELECT,UPDATE");
  });

});
