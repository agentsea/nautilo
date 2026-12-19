import { finalizeReflectionAttachmentWake } from "../../scripts/finalize-reflection-attachment-wake";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getTableConfig } from "drizzle-orm/pg-core";
import { finalizeReflectionSourceChecks } from "../../scripts/finalize-reflection-source-checks";
import { finalizeReflectionAttachmentCheck } from "../../scripts/finalize-reflection-attachment-check";
import { finalizeReflectionAuthorityCutoffs } from "../../scripts/finalize-reflection-authority-cutoffs";
import { reflectionAuthorityCutoffs, REFLECTION_RECORD_COLLECTION_LIMITS } from "../../src/schema/reflection-records";

const migration = readFileSync(new URL("../../src/migrations/0426_reflection_authority_cutoffs.sql", import.meta.url), "utf8");

describe("Reflection authority cutoff migration", () => {
  test("the checked-in migration is exactly reproducible from Drizzle's additive schema", () => {
    const schema = migration.split("\n--> statement-breakpoint\n-- Reflection authority cutoffs")[0]!;
    expect(finalizeReflectionAuthorityCutoffs(schema)).toBe(migration);
    expect(finalizeReflectionAuthorityCutoffs(migration)).toBe(migration);
    expect(() => finalizeReflectionAuthorityCutoffs("SELECT 1;")).toThrow();
    const config = getTableConfig(reflectionAuthorityCutoffs);
    expect(config.indexes.map(index => index.config.name)).toEqual([
      "idx_reflection_authority_cutoffs_pending", "idx_reflection_authority_cutoffs_boundary",
    ]);
    expect(config.columns.filter(column => column.primary).map(column => column.name)).toEqual(["terminal_leaf_handle"]);
  });

  test("the product role owns the trigger with no authority reads for callers in other roles", () => {
    expect(migration).toContain("ALTER TABLE public.reflection_authority_cutoffs FORCE ROW LEVEL SECURITY");
    expect(migration).toContain("REVOKE ALL ON TABLE public.reflection_authority_cutoffs FROM PUBLIC, nautilo_agent, nautilo_crypto");
    expect(migration).toContain("ALTER FUNCTION public.cutoff_reflection_authority_source() OWNER TO nautilo");
    expect(migration.match(/SECURITY DEFINER/gu)).toHaveLength(1);
    const tables = "public.server_admission, public.moderation_subjects, public.moderation_restrictions";
    const grant = migration.indexOf(`GRANT TRIGGER ON TABLE ${tables} TO nautilo`);
    const revoke = migration.indexOf(`REVOKE TRIGGER ON TABLE ${tables} FROM nautilo`);
    expect(grant).toBeGreaterThan(-1);
    for (const table of tables.split(", ")) {
      const bound = migration.indexOf(`ON ${table} FOR EACH ROW`);
      expect(bound).toBeGreaterThan(grant);
      expect(bound).toBeLessThan(revoke);
    }
    expect(migration).toContain("SECURITY DEFINER SET search_path = pg_catalog");
    for (const table of ["rooms", "users", "actors", "server_admission", "moderation_subjects",
      "moderation_restrictions", "memory_namespaces", "namespace_crypto_heads", "human_crypto_devices"]) {
      expect(migration).toContain(`ON public.${table} FOR EACH ROW\nEXECUTE FUNCTION public.cutoff_reflection_authority_source()`);
    }
  });

  test("a detached Memory requires exact edge verification even after another access change", () => {
    const attachment = readFileSync(new URL("../../src/migrations/0427_reflection_attachment_check.sql", import.meta.url), "utf8");
    expect(finalizeReflectionAttachmentCheck(attachment.split("--> statement-breakpoint")[0]!)).toBe(attachment);
    expect(finalizeReflectionAttachmentCheck(attachment)).toBe(attachment);
    expect(attachment).toContain("ON CONFLICT (terminal_leaf_handle) DO UPDATE SET requires_attachment_check = true");
    expect(attachment).toContain("AFTER INSERT OR DELETE OR UPDATE OF namespace_id, memory_id ON public.memory_namespaces");
    expect(attachment).toContain("cutoff.terminal_leaf_handle = NEW.namespace_id::text AND cutoff.requires_attachment_check");
    expect(attachment).not.toContain("VALUES (OLD.memory_id");
    expect(migration).not.toContain("requires_attachment_check = false");
  });

  test("a save can only wake a current projection waiting for this edge", () => {
    const wake = readFileSync(new URL("../../src/migrations/0430_reflection_attachment_wake.sql", import.meta.url), "utf8");
    expect(finalizeReflectionAttachmentWake(wake)).toBe(wake);
    expect(wake).toContain("p.current AND p.missing_attachment_key = sha256(uuid_send(NEW.memory_id) || uuid_send(NEW.namespace_id))");
    expect(wake).not.toContain("AND cutoff.requires_attachment_check");
  });

  test("legacy source checks preserve only positively identified native Journals and fence outstanding work", () => {
    const sql = readFileSync(new URL("../../src/migrations/0429_reflection_source_checks.sql", import.meta.url), "utf8");
    expect(finalizeReflectionSourceChecks("-- Custom SQL migration file, put your code below! --")).toBe(sql);
    expect(finalizeReflectionSourceChecks(sql)).toBe(sql);
    expect(sql).toContain("JOIN public.sessions s ON s.room_id = r.id");
    expect(sql).toContain("e.record_id = target AND e.projection_kind = 'native'");
    expect(sql).toContain("pub.publication_id = 'journal:' || e.source_batch_id::text");
    expect(sql).toContain("SET requires_attachment_check = true");
    expect(sql).toContain("NOT public.reflection_is_native_journal");
    expect(sql).toContain("old.check_memory OR EXISTS");
    expect(sql).toContain("1 + greatest(m.source_change_generation");
    expect(sql).toContain("lease_token = NULL");
    expect(sql).not.toContain("SECURITY DEFINER");
    expect(sql.trimEnd().endsWith("SELECT public.seed_reflection_source_checks();")).toBe(true);
  });

  test("publication and expansion share the same lock and both reverse indexes", () => {
    for (const table of ["reflection_record_authority_closure", "reflection_record_authority_alternatives"]) {
      expect(migration).toContain(`BEFORE INSERT ON public.${table} FOR EACH ROW\nEXECUTE FUNCTION public.fence_reflection_authority_publication()`);
    }
    expect(migration).toContain("page_limit NOT BETWEEN 1 AND " + REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum);
    expect(migration).toContain("1 + greatest(m.source_change_generation");
    expect(migration).toContain("max(r.source_change_generation)");
    expect(migration).toContain("lease_token = NULL, lease_expires_at = NULL");
    expect(migration).toContain("cutoff.next_boundary_at <= statement_timestamp()");
    expect(migration).toContain("target > cutoff.expanded_through");
    expect(migration).toContain("FOR UPDATE SKIP LOCKED");
    expect(migration).not.toContain("DISABLE ROW LEVEL SECURITY");
  });

  test("a locked Record defers the entire page without advancing or clearing the cutoff", () => {
    const page = migration.split("CREATE FUNCTION public.expand_reflection_authority_page(")[1]!.split("$$;")[0]!;
    const [locks, conflict] = page.split("WITH marked AS")[0]!.split("EXCEPTION WHEN lock_not_available THEN");
    expect(locks).toContain("FROM public.reflection_records\n      WHERE record_id = ANY(page[1:page_limit]) ORDER BY record_id FOR KEY SHARE NOWAIT");
    expect(locks).toContain("AND current ORDER BY record_id FOR UPDATE NOWAIT");
    expect(locks).toContain("ORDER BY record_id, source_change_generation FOR UPDATE NOWAIT");
    expect(page).not.toContain("SKIP LOCKED");
    expect(conflict).toContain("SET pending_since = clock_timestamp()");
    expect(conflict).toContain("RETURN 0;");
    expect(conflict).not.toMatch(/expanded_through|requested_generation|pending_since = NULL/u);
  });
});
