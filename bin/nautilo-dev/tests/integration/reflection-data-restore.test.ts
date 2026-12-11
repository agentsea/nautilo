import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReflectionCutoffRestoreSql, DATA_TABLES, extractCopyBlocksStreaming } from "../../src/lib/docker-db";
import { parseDatabaseMigrationLedger } from "../../src/lib/migration-lineage";
import {
  cutoffTable,
  hasCurrentReflectionRestoreEvidence,
  REFLECTION_RESTORE_EVIDENCE_COLUMNS_SQL,
  reflectionRestoreEvidenceTables,
} from "../../src/lib/reflection-data-restore";

const enabled = process.env["NAUTILO_REFLECTION_RESTORE_PG"] === "1";

function runPostgres(command: string, args: string[], input?: string): string {
  const result = spawnSync(command, args, { input, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

function query(input: string): string {
  return runPostgres("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1"], input);
}

// Run against a disposable fully migrated database via libpq environment.
// pg_dump and restore COPY both use the privileged restore role.
test.skipIf(!enabled)("plain pg_dump emits the COPY evidence for a current selective restore", async () => {
  const ledger = parseDatabaseMigrationLedger(query(
    "SELECT created_at::text || '|' || hash FROM drizzle.__drizzle_migrations ORDER BY id;",
  ));
  const columns = query(REFLECTION_RESTORE_EVIDENCE_COLUMNS_SQL);
  const dir = mkdtempSync(join(tmpdir(), "reflection-restore-pg-"));
  try {
    for (const args of [[], ["--data-only"]]) {
      const dumpPath = join(dir, "database.sql");
      runPostgres("pg_dump", [...args, "-f", dumpPath]);
      runPostgres("gzip", ["-nf", dumpPath]);
      const blocks = await extractCopyBlocksStreaming(dumpPath + ".gz", reflectionRestoreEvidenceTables);
      expect(hasCurrentReflectionRestoreEvidence(blocks, columns, ledger)).toBe(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!enabled)("selective COPY keeps current and leased work stable and legacy input still rechecks proof", () => {
  const leaf = randomUUID();
  const pendingLeaf = randomUUID();
  const current = `current-${leaf}`;
  const inFlight = `in-flight-${leaf}`;
  const lease = randomUUID();
  const receipt = `receipt-${leaf}`;
  const nullValue = "\\N";
  const copy = (table: string, columns: string, ...rows: string[][]) =>
    `COPY ${table} (${columns}) FROM stdin;\n${rows.map(row => row.join("\t") + "\n").join("")}\\.\n`;
  const headTable = "public.namespace_crypto_heads";
  const hash = "ab".repeat(32);
  const save = copy(cutoffTable,
    "terminal_leaf_handle, pending_since, expanded_through, requested_generation, next_boundary_at, change_transaction, requires_attachment_check",
    [leaf, nullValue, nullValue, "3", "2099-01-01T00:00:00Z", "123", "f"],
    [pendingLeaf, "2026-01-01T00:00:00Z", "earlier-record", "4", nullValue, "456", "t"]);
  const inputs = new Map([
    [headTable, copy(headTable, "namespace_id, access_revision, binding_hash, domain_id, domain_epoch",
      [leaf, "0", `\\\\x${hash}`, "domain", "0"], [pendingLeaf, "0", `\\\\x${hash}`, "domain", "0"])],
    ["public.reflection_records", copy("public.reflection_records",
      "record_id, processing_generation, lifecycle, structural_height, producer_policy_version",
      [current, "1", "current", "0", "v1"], [inFlight, "1", "current", "0", "v1"])],
    ["public.reflection_record_authority_closure", copy("public.reflection_record_authority_closure",
      "record_id, closure_generation, terminal_leaf_handle", [current, "2", leaf], [inFlight, "2", pendingLeaf])],
    ["public.reflection_record_authority_projections", copy("public.reflection_record_authority_projections",
      "record_id, projection_generation, source_change_generation, cutoff_processing_state, current, dirty_since",
      [current, "2", "1", "current", "t", nullValue],
      [inFlight, "2", "2", "reconciling", "t", "2026-01-01T00:00:00Z"])],
    ["public.reflection_record_authority_reconciliations", copy("public.reflection_record_authority_reconciliations",
      "reconciliation_id, record_id, expected_projection_generation, source_change_generation, state, lease_token, lease_expires_at",
      [receipt, inFlight, "2", "2", "leased", lease, "2099-01-01T00:00:00Z"])],
  ]);
  const prepare = `BEGIN;
INSERT INTO public.namespace_crypto_bindings (
  namespace_id, revision, binding_hash, signed_binding_bytes, human_keyring_envelope_bytes, ai_keyring_envelope_bytes
)
SELECT saved.leaf, 0, decode('${hash}', 'hex'), decode('ab', 'hex'), decode('ab', 'hex'), decode('ab', 'hex')
FROM (VALUES ('${leaf}'), ('${pendingLeaf}')) AS saved(leaf);
`;
  const inspect = `
SELECT cutoff_processing_state || '|' || public.reflection_authority_is_fresh(record_id, projection_generation)
  FROM public.reflection_record_authority_projections WHERE record_id = '${current}';
SELECT cutoff_processing_state || '|' || public.reflection_authority_is_fresh(record_id, projection_generation)
  FROM public.reflection_record_authority_projections WHERE record_id = '${inFlight}';
SELECT state || '|' || coalesce(lease_token::text, '-') || '|' ||
  coalesce((lease_expires_at = '2099-01-01T00:00:00Z')::text, '-')
  FROM public.reflection_record_authority_reconciliations
  WHERE reconciliation_id = '${receipt}';
SELECT requested_generation || '|' || requires_attachment_check || '|' || (change_transaction IS NULL)
  FROM public.reflection_authority_cutoffs WHERE terminal_leaf_handle = '${leaf}';
SELECT (pending_since = '2026-01-01T00:00:00Z') || '|' || expanded_through || '|' ||
  requested_generation || '|' || requires_attachment_check || '|' || (change_transaction IS NULL)
  FROM public.reflection_authority_cutoffs WHERE terminal_leaf_handle = '${pendingLeaf}';
SELECT count(*) FROM public.reflection_record_authority_reconciliations
  WHERE record_id IN ('${current}', '${inFlight}') AND reconciliation_id <> '${receipt}';
ROLLBACK;
`;
  const importSql = (preserveSavedState: boolean) => DATA_TABLES.map(table => table === cutoffTable
    // Keep the test transaction rollback-only. The production script owns
    // its transaction when it runs standalone.
    ? buildReflectionCutoffRestoreSql(save, preserveSavedState).replace(/^BEGIN;\n|COMMIT;\n$/gu, "")
    : inputs.get(table) ?? "").join("");

  expect(query(prepare + importSql(true) + inspect).trim().split("\n")).toEqual([
    "current|true", "reconciling|false", `leased|${lease}|true`, "3|false|true", "true|earlier-record|4|true|true", "0",
  ]);
  const legacySeeds = "SELECT public.seed_reflection_authority_cutoffs();\nSELECT public.seed_reflection_source_checks();\n";
  expect(query(prepare + importSql(false) + legacySeeds + inspect).trim().split("\n").filter(Boolean))
    .toEqual(["dirty|false", "dirty|false", "quarantined|-|-", "3|true|true", "true|earlier-record|4|true|true", "2"]);
});
