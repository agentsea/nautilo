import type { DatabaseMigrationEntry } from "./migration-lineage";
import { parsePgDumpIdentifier } from "./snapshots";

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
