import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const directory = resolve(import.meta.dir, "../src/migrations");
const separator = "\n--> statement-breakpoint\n";

// Keep the existing subset check for derived Records. Only a verified native
// Journal leaf inherits every effective human and the room's public boundary.
export function finalizeReflectionJournalAudiences(source: string): string {
  const previous = readFileSync(resolve(directory, "0431_reflection_cutoff_protocol.sql"), "utf8")
    .split(separator).find(statement => statement.startsWith("CREATE OR REPLACE FUNCTION public.seed_reflection_authority_cutoffs()"));
  const anchor = "OR (a.includes_public_boundary AND source.kind <> 'open')";
  if (!previous?.includes(anchor)) throw new Error("Missing Reflection audience check");
  const updated = previous.replace(anchor, `${anchor}
        OR ((NOT (audience.human_actor_ids @> source.effective)
             OR (source.kind = 'open' AND NOT a.includes_public_boundary))
            AND public.reflection_is_native_journal(p.record_id, p.projection_generation))`);
  const output = [updated, "SELECT public.seed_reflection_authority_cutoffs();"].join(separator) + "\n";
  if (source !== output && source.trim() !== "-- Custom SQL migration file, put your code below! --") {
    throw new Error("Expected the generated Reflection Journal audience migration");
  }
  return output;
}

if (import.meta.main) {
  const journal = JSON.parse(readFileSync(resolve(directory, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const tag = journal.entries.find(entry => /^\d+_reflection_journal_audiences$/u.test(entry.tag))?.tag;
  if (!tag) throw new Error("Generate the Reflection Journal audience migration first");
  const path = resolve(directory, tag + ".sql");
  const source = readFileSync(path, "utf8");
  const finalized = finalizeReflectionJournalAudiences(source);
  if (source !== finalized) writeFileSync(path, finalized);
}
