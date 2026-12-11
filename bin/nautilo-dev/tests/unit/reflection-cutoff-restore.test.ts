import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { buildReflectionCutoffRestoreSql, DATA_TABLES, extractCopyBlocksStreaming } from "../../src/lib/docker-db";

const table = "public.reflection_authority_cutoffs";
const header = `COPY ${table} (terminal_leaf_handle, pending_since, expanded_through, requested_generation, next_boundary_at, change_transaction) FROM stdin;\n`;
const row = "terminal\t2026-01-01 00:00:00+00\trecord-1\t3\t\\N\t91827\n";
const block = header + row + "\\.\n";

describe("Reflection authority backup continuity", () => {
  test("stages the entire source and merges the earliest outstanding denial without importing a transaction ID", () => {
    expect(DATA_TABLES.indexOf(table)).toBeGreaterThan(DATA_TABLES.indexOf("public.reflection_record_authority_alternatives"));
    const script = buildReflectionCutoffRestoreSql(block);
    expect(script).toContain("BEGIN;\nCREATE TEMP TABLE saved_cutoffs");
    expect(script).toContain("COPY pg_temp.saved_cutoffs (");
    expect(script).toContain(row + "\\.\nINSERT INTO public.reflection_authority_cutoffs AS live");
    expect(script).toContain("least(live.expanded_through, excluded.expanded_through)");
    expect(script).toContain("greatest(live.requested_generation, excluded.requested_generation)");
    expect(script).toContain("least(live.next_boundary_at, excluded.next_boundary_at)");
    expect(script).toContain("change_transaction = NULL");
    expect(script).toContain("live.requires_attachment_check OR excluded.requires_attachment_check");
    expect(script).toContain("true\n  FROM pg_temp.saved_cutoffs");
    const current = buildReflectionCutoffRestoreSql(block.replace("change_transaction)", "change_transaction, requires_attachment_check)")
      .replace("91827\n", "91827\tt\n"));
    expect(current).toContain("requires_attachment_check\n  FROM pg_temp.saved_cutoffs");
    expect(script.endsWith("COMMIT;\n")).toBe(true);
    expect(script).not.toMatch(/TRUNCATE|DISABLE TRIGGER/u);
  });

  test("checks pre-cutoff backups after their data-only imports", () => {
    const source = readFileSync(new URL("../../src/lib/docker-db.ts", import.meta.url), "utf8");
    const seed = source.indexOf('psqlExec("SELECT public.seed_reflection_authority_cutoffs();")');
    expect(seed).toBeGreaterThan(source.indexOf("rule.postRestore({"));
    const sources = source.indexOf('psqlExec("SELECT public.seed_reflection_source_checks();")');
    expect(sources).toBeGreaterThan(seed);
    expect(sources).toBeLessThan(source.indexOf("psqlExec(CHATGPT_RESTORE_FENCE_SQL)"));
  });

  test("refuses damaged or duplicated authority blocks without exposing row contents", async () => {
    expect(() => buildReflectionCutoffRestoreSql(block.replace("pending_since", "unknown"))).toThrow("Malformed Reflection");
    expect(() => buildReflectionCutoffRestoreSql(block + block)).toThrow("Malformed Reflection");
    const dir = mkdtempSync(join(tmpdir(), "cutoff-restore-"));
    try {
      const file = join(dir, "dump.gz");
      for (const dump of [block + block, header + row]) {
        writeFileSync(file, gzipSync(dump));
        await Promise.resolve(expect(extractCopyBlocksStreaming(file, new Set([table]))).rejects.toThrow(/Reflection authority cutoff backup/u));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
