import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const table = "public.room_journal_event_isolations";

export function finalizeJournalIsolationAccess(source: string): string {
  const sql = `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE ${table} FROM PUBLIC, nautilo, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${table} TO nautilo;
`;
  if (source === sql) return source;
  if (source.trim() !== "-- Custom SQL migration file, put your code below! --") {
    throw new Error("Expected an empty journal_isolation_access migration");
  }
  return sql;
}

if (import.meta.main) {
  const dir = resolve(import.meta.dir, "../src/migrations");
  const journal = JSON.parse(readFileSync(resolve(dir, "meta/_journal.json"), "utf8")) as {
    entries: {tag: string}[];
  };
  const tag = journal.entries.find(entry => /^\d+_journal_isolation_access$/u.test(entry.tag))?.tag;
  if (!tag) throw new Error("Generate the journal_isolation_access custom migration first");
  const path = resolve(dir, tag + ".sql");
  const source = readFileSync(path, "utf8");
  const result = finalizeJournalIsolationAccess(source);
  if (result !== source) writeFileSync(path, result);
}
