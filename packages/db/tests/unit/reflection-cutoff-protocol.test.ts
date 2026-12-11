import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { finalizeReflectionJournalAudiences } from "../../scripts/finalize-reflection-journal-audiences";
import { finalizeReflectionCutoffProtocol } from "../../scripts/finalize-reflection-cutoff-protocol";
import { reflectionRecordAuthorityProjections } from "../../src/schema/reflection-records";

const migration = readFileSync(new URL("../../src/migrations/0431_reflection_cutoff_protocol.sql", import.meta.url), "utf8");
const separator = "\n--> statement-breakpoint\n";

test("the cutoff protocol preserves stored states while fencing legacy readers and grants", () => {
  const [drain, ddl, ...functions] = migration.trimEnd().split(separator);
  expect(drain).toContain("datname = current_database() AND pid <> pg_backend_pid()");
  expect(drain).toContain("application_name = 'nautilo.direct'");
  expect(drain).toContain("RAISE EXCEPTION");
  expect(ddl).toContain('RENAME COLUMN "processing_state" TO "cutoff_processing_state"');
  expect(ddl).not.toMatch(/(?:DROP|ADD) COLUMN/u);
  expect(reflectionRecordAuthorityProjections.processingState.name).toBe("cutoff_processing_state");
  expect(finalizeReflectionCutoffProtocol(ddl!)).toBe(migration);
  expect(finalizeReflectionCutoffProtocol(migration)).toBe(migration);
  expect(() => finalizeReflectionCutoffProtocol('DROP COLUMN "processing_state"')).toThrow();
  expect(functions).toHaveLength(3);
  for (const statement of functions) {
    expect(statement).toStartWith("CREATE OR REPLACE FUNCTION public.");
    expect(statement).toContain("SECURITY INVOKER SET search_path = pg_catalog");
    expect(statement).toContain("cutoff_processing_state");
    expect(statement).not.toMatch(/\bprocessing_state\b/u);
  }
  expect(migration).not.toMatch(/DISABLE ROW LEVEL SECURITY|ALTER ROLE|GRANT |REVOKE |pg_terminate_backend/u);
});

test("the Journal audience correction replaces and reruns the restore seed", () => {
  const correction = readFileSync(new URL("../../src/migrations/0432_reflection_journal_audiences.sql", import.meta.url), "utf8");
  expect(finalizeReflectionJournalAudiences("-- Custom SQL migration file, put your code below! --")).toBe(correction);
  expect(finalizeReflectionJournalAudiences(correction)).toBe(correction);
  expect(() => finalizeReflectionJournalAudiences("SELECT 1")).toThrow();
  expect(correction.trimEnd().split(separator)[1]).toBe("SELECT public.seed_reflection_authority_cutoffs();");
});
