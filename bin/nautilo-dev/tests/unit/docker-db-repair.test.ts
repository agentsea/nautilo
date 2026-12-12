import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { buildFullLegacyRoleRepairSql } from "@nautilo/db";
import { buildRestoreOwnershipAndGrantsSql } from "../../src/lib/docker-db";

const DOCKER_DB_SOURCE = join(import.meta.dir, "../../src/lib/docker-db.ts");

describe("docker-db legacy repair integration", () => {
  test("restore repair uses canonical full legacy role repair SQL", () => {
    const source = readFileSync(DOCKER_DB_SOURCE, "utf8");
    expect(source).toMatch(
      /import\s*\{[^}]*\bbuildFullLegacyRoleRepairSql\b[^}]*\}\s*from\s*["']@nautilo\/db["']/,
    );
    expect(source).not.toContain("buildAgentRoleGrantsSql");
    expect(source).toContain("buildRestoreOwnershipAndGrantsSql()");
    expect(source).toContain("Repairing DB ownership and app-role grants");
  });

  test("restore repair adopts an imported Drizzle migration ledger for the migration role", () => {
    const sql = buildRestoreOwnershipAndGrantsSql();
    expect(sql).toContain(buildFullLegacyRoleRepairSql());
    expect(sql).toContain("ALTER SCHEMA drizzle OWNER TO nautilo");
    expect(sql).toContain("GRANT USAGE, CREATE ON SCHEMA drizzle TO nautilo");
    expect(sql).toContain("ALTER TABLE drizzle.__drizzle_migrations OWNER TO nautilo");
    expect(sql).toContain(
      "GRANT ALL PRIVILEGES ON TABLE drizzle.__drizzle_migrations TO nautilo",
    );
    expect(sql).toContain("to_regclass('drizzle.__drizzle_migrations')");
    expect(sql).not.toMatch(/\bDROP\b/i);
  });

  test("both restore formats reapply the narrow Journal marker grants after migration", () => {
    const source = readFileSync(DOCKER_DB_SOURCE, "utf8");
    const restore = source.slice(source.indexOf("if (options.fullArchive)"));
    const [full, legacy] = restore.split("Complete database archive restored", 2);
    for (const branch of [full!, legacy!]) {
      const migrate = branch.indexOf("runRestoreMigrations(log, undefined, migrationEnv);");
      expect(migrate).toBeGreaterThan(-1);
      expect(branch.indexOf("repairOwnershipAndGrants(legacyPostgresContainer(), log);", migrate))
        .toBeGreaterThan(migrate);
    }
    const sql = buildRestoreOwnershipAndGrantsSql();
    const blanket = sql.indexOf("GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO nautilo;");
    const revoke = sql.indexOf("REVOKE ALL PRIVILEGES ON TABLE public.room_journal_event_isolations FROM nautilo;");
    const grant = sql.indexOf("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.room_journal_event_isolations TO nautilo;");
    expect(blanket).toBeGreaterThan(-1);
    expect(revoke).toBeGreaterThan(blanket);
    expect(grant).toBeGreaterThan(revoke);
  });

  test("post-restore integrity covers the Drizzle schema and migration ledger owners", () => {
    const source = readFileSync(DOCKER_DB_SOURCE, "utf8");
    expect(source).toContain("'drizzle_schema_owner'");
    expect(source).toContain("'drizzle_migrations_owner'");
  });

  test("restore repair keeps plaintext control evidence owner-scoped and read-only", () => {
    const sql = buildRestoreOwnershipAndGrantsSql();
    const revoke = "REVOKE ALL PRIVILEGES ON TABLE public.external_operator_control_archive FROM PUBLIC, nautilo, nautilo_agent, nautilo_crypto";
    expect(sql.lastIndexOf(revoke)).toBeGreaterThan(sql.lastIndexOf("ON ALL TABLES IN SCHEMA public"));
    expect(sql).toContain("GRANT SELECT ON TABLE public.external_operator_control_archive TO nautilo");
    expect(sql).toContain("ALTER TABLE public.external_operator_control_archive ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("ALTER TABLE public.external_operator_control_archive FORCE ROW LEVEL SECURITY");
    expect(sql).not.toContain("DROP POLICY external_control_archive_owner");
  });

  test("canonical repair SQL is a single idempotent block suitable for restore", () => {
    const sql = buildFullLegacyRoleRepairSql();
    expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS vector");
    expect(sql).toContain("ALTER TABLE public.%I OWNER TO nautilo");
    expect(sql).toContain("GRANT USAGE ON SCHEMA public TO nautilo_agent");
    expect(sql).not.toMatch(/\bDROP\b/i);
  });
});
