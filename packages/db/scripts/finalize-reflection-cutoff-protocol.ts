import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const directory = resolve(import.meta.dir, "../src/migrations");
const separator = "\n--> statement-breakpoint\n";

// The product role can bypass RLS. Renaming a required projection column
// makes old reads and grants fail at parse time, even on a fresh connection.
// Stop before cutover if a running server could still hold a pre-cutoff
// decision outside a transaction. Never disconnect live clients here.
const drain = `DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND application_name = 'nautilo.direct'
  ) THEN
    RAISE EXCEPTION 'Drain Nautilo server connections before upgrading Reflection authority'
      USING ERRCODE = '55000';
  END IF;
END;
$$;`;

// PostgreSQL rewrites parsed indexes and checks on a column rename, but
// string-bodied SQL and PL/pgSQL functions retain their old source. Keep
// their exact implementation, execution mode, ownership and existing ACLs.
function refreshFunctions() {
  const expected = new Set(["expand_reflection_authority_page", "seed_reflection_authority_cutoffs", "seed_reflection_source_checks"]);
  const statements = [];
  for (const file of ["0426_reflection_authority_cutoffs.sql", "0429_reflection_source_checks.sql"]) {
    for (const statement of readFileSync(resolve(directory, file), "utf8").split(separator)) {
      if (!/\bprocessing_state\b/u.test(statement)) continue;
      const name = /^CREATE FUNCTION public\.([a-z_]+)\(/u.exec(statement)?.[1];
      if (!name || !expected.delete(name)) throw new Error("Unexpected Reflection projection function");
      statements.push(statement.replace(/^CREATE FUNCTION/u, "CREATE OR REPLACE FUNCTION")
        .replaceAll(/\bprocessing_state\b/gu, "cutoff_processing_state"));
    }
  }
  if (expected.size) throw new Error("Missing Reflection projection function");
  return statements;
}

export function finalizeReflectionCutoffProtocol(source: string) {
  const schema = source.replace(drain + separator, "").split(separator + "CREATE OR REPLACE FUNCTION")[0]!.trimEnd();
  if (!schema.includes('RENAME COLUMN "processing_state" TO "cutoff_processing_state"')
    || /(?:DROP|ADD) COLUMN/u.test(schema)) throw new Error("Expected Drizzle's Reflection projection state rename");
  const output = [drain, schema, ...refreshFunctions()].join(separator) + "\n";
  if (source.trim() !== schema && source !== output) throw new Error("Unexpected Reflection cutoff protocol migration");
  return output;
}

if (import.meta.main) {
  const journal = JSON.parse(readFileSync(resolve(directory, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const tag = journal.entries.find(entry => /^\d+_reflection_cutoff_protocol$/u.test(entry.tag))?.tag;
  if (!tag) throw new Error("Generate the Reflection cutoff protocol migration first");
  const path = resolve(directory, tag + ".sql");
  const source = readFileSync(path, "utf8");
  const finalized = finalizeReflectionCutoffProtocol(source);
  if (source !== finalized) writeFileSync(path, finalized);
}
