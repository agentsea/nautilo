import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { buildReflectionCutoffRestoreSql, DATA_TABLES, extractCopyBlocksStreaming, restoreAuthorityProjectionHeader } from "../../src/lib/docker-db";

import {
  hasCurrentReflectionRestoreEvidence,
  migrationLedgerTable,
  reflectionRestoreEvidenceTables,
} from "../../src/lib/reflection-data-restore";

const table = "public.reflection_authority_cutoffs";
const header = `COPY ${table} (terminal_leaf_handle, pending_since, expanded_through, requested_generation, next_boundary_at, change_transaction) FROM stdin;\n`;
const row = "terminal\t2026-01-01 00:00:00+00\trecord-1\t3\t\\N\t91827\n";
const block = header + row + "\\.\n";

describe("Reflection authority backup continuity", () => {
  test("adapts only the state column in legacy projection COPY headers", () => {
    const table = "public.reflection_record_authority_projections";
    const body = "\nprocessing_state\tcurrent\t1\t\\N\n\\.\n";
    const dump = (state: string) => `COPY ${table} (record_id, ${state}, projection_generation, dirty_since) FROM stdin;${body}`;
    const current = dump("cutoff_processing_state");
    expect(restoreAuthorityProjectionHeader(dump("processing_state"))).toBe(current);
    expect(restoreAuthorityProjectionHeader(dump('"processing_state"'))).toBe(dump('"cutoff_processing_state"'));
    expect(restoreAuthorityProjectionHeader(current)).toBe(current);
    expect(() => restoreAuthorityProjectionHeader(dump("processing_state, cutoff_processing_state"))).toThrow("Malformed Reflection");
    expect(() => restoreAuthorityProjectionHeader(dump("wrong"))).toThrow("Malformed Reflection");
  });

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

  test("replaces only matching restore-generated cutoffs from a verified current snapshot", () => {
    const current = block.replace("change_transaction)", "change_transaction, requires_attachment_check)")
      .replace("91827\n", "91827\tf\n");
    const script = buildReflectionCutoffRestoreSql(current, true);
    expect(script).toContain("pending_since = excluded.pending_since");
    expect(script).toContain("expanded_through = excluded.expanded_through");
    expect(script).toContain("requested_generation = excluded.requested_generation");
    expect(script).toContain("next_boundary_at = excluded.next_boundary_at");
    expect(script).toContain("requires_attachment_check = excluded.requires_attachment_check");
    expect(script).toContain("change_transaction = NULL");
    expect(() => buildReflectionCutoffRestoreSql(block, true)).toThrow("Malformed Reflection");
  });

  test("imports authority state after all source COPY triggers", () => {
    const closureIndex = DATA_TABLES.indexOf("public.reflection_record_authority_closure");
    for (const source of ["rooms", "namespace_crypto_heads", "memory_namespaces", "users", "actors",
      "server_admission", "moderation_subjects", "moderation_restrictions", "human_crypto_devices"]) {
      const sourceIndex = DATA_TABLES.indexOf(`public.${source}`);
      expect(sourceIndex).toBeGreaterThanOrEqual(0);
      expect(sourceIndex).toBeLessThan(closureIndex);
    }
  });

  test("checks pre-cutoff backups after their data-only imports", () => {
    const source = readFileSync(new URL("../../src/lib/docker-db.ts", import.meta.url), "utf8");
    const seed = source.indexOf('psqlExec("SELECT public.seed_reflection_authority_cutoffs();")');
    expect(seed).toBeGreaterThan(source.indexOf("rule.postRestore({"));
    expect(seed).toBeGreaterThan(source.indexOf("if (!preserveReflectionState) {"));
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

describe("same-version Reflection restore evidence", () => {
  const closure = "public.reflection_record_authority_closure";
  const alternatives = "public.reflection_record_authority_alternatives";
  const projections = "public.reflection_record_authority_projections";
  const receipts = "public.reflection_record_authority_reconciliations";
  const currentCutoff = block.replace("change_transaction)", "change_transaction, requires_attachment_check)")
    .replace("91827\n", "91827\tf\n");
  const entry = { createdAt: 1786000000000, sha256: "a".repeat(64) };
  const next = { createdAt: 1786000000001, sha256: "b".repeat(64) };
  const ledger = [entry, next];
  const copy = (name: string, fields: string, body = "") => `COPY ${name} (${fields}) FROM stdin;\n${body}\\.\n`;
  const dump = new Map([...reflectionRestoreEvidenceTables].map(name => [name, copy(name, "id")]));
  dump.set(table, currentCutoff);
  dump.set(closure, copy(closure, "terminal_leaf_handle", "terminal\n"));
  dump.set(alternatives, copy(alternatives, "access_namespace_id"));
  dump.set(projections, copy(projections, 'record_id, "cutoff_processing_state"'));
  dump.set(migrationLedgerTable, copy(migrationLedgerTable, "id, hash, created_at",
    `2\t${next.sha256}\t${next.createdAt}\n1\t${entry.sha256}\t${entry.createdAt}\n`));
  const targetColumns = [...dump].map(([name, contents]) => {
    const fields = contents.slice(contents.indexOf("(") + 1, contents.indexOf(")"))
      .replaceAll('"', "").split(", ").sort().join(",");
    return `${name}|${fields}`;
  }).join("\n");
  const isCurrent = (blocks: ReadonlyMap<string, string>) => hasCurrentReflectionRestoreEvidence(blocks, targetColumns, ledger);

  test("accepts current COPY data with matching ordered migration history and a present empty block", async () => {
    const dir = mkdtempSync(join(tmpdir(), "current-reflection-restore-"));
    try {
      const file = join(dir, "database.sql.gz");
      const unselected = copy("other_schema.documents", "text",
        `COPY ${projections} (wrong) FROM stdin;\n`);
      writeFileSync(file, gzipSync(unselected + [...dump.values()].join("\n")));
      expect(isCurrent(await extractCopyBlocksStreaming(file, reflectionRestoreEvidenceTables))).toBe(true);
      for (const duplicate of [migrationLedgerTable, projections, receipts]) {
        writeFileSync(file, gzipSync([...dump.values(), dump.get(duplicate)!].join("\n")));
        await Promise.resolve(expect(extractCopyBlocksStreaming(file, reflectionRestoreEvidenceTables))
          .rejects.toThrow(`Duplicate COPY block in Reflection restore evidence: ${duplicate}`));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("requires the exact current ledger, headers, and coverage of both kinds of authority leaf", () => {
    expect(isCurrent(dump)).toBe(true);
    for (const name of [migrationLedgerTable, table, receipts, alternatives, "public.room_members"]) {
      const incomplete = new Map(dump);
      incomplete.delete(name);
      expect(isCurrent(incomplete)).toBe(false);
    }
    const replace = (name: string, contents: string) => isCurrent(new Map([...dump, [name, contents]]));
    const sourceLedger = dump.get(migrationLedgerTable)!;
    expect(replace(migrationLedgerTable, sourceLedger.replace(next.sha256, entry.sha256))).toBe(false);
    expect(replace(migrationLedgerTable, sourceLedger.replace(/^2\t.*\n/mu, ""))).toBe(false);
    expect(replace(projections, copy(projections, "record_id, processing_state"))).toBe(false);
    expect(replace(table, block)).toBe(false);
    expect(replace(table, currentCutoff.replace(row.replace("\n", "\tf\n"), ""))).toBe(false);
    expect(replace(alternatives, copy(alternatives, "access_namespace_id", "missing-leaf\n"))).toBe(false);
  });
});
