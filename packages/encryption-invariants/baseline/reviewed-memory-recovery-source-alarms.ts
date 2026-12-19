import type { SourceAlarmReview } from "../src/node/source-alarm-review";

export const REVIEWED_MEMORY_RECOVERY_SOURCE_ALARMS:
  readonly SourceAlarmReview[] = [
  {
    locator: "packages/db/scripts/finalize-journal-isolation-access.ts#filesystem_write:ff2763bae2791e66:1",
    owner: "packages/db",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.journal-isolation-migration",
    reason: "The offline finalizer writes a fixed SQL grant and RLS policy change to the matching generated migration file. It receives no database rows, user input or runtime secrets.",
  },
  {
    locator: "packages/db/scripts/finalize-narrowed-organizer-question.ts#filesystem_write:81e26de15ec35440:1",
    owner: "packages/db",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.narrowed-organizer-question-migration",
    reason: "The offline finalizer appends a fixed SQL trigger to the exact generated column migration. It reads no stored questions, commitments, generation data or runtime secrets.",
  },
  {
    locator: "packages/db/scripts/finalize-reflection-attachment-check.ts#filesystem_write:78b4caa4f1e18b16:1",
    owner: "packages/db",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.reflection-attachment-migration",
    reason: "The offline finalizer writes the generated attachment flag migration and fixed trigger SQL selected by the migration journal. It reads no attachment rows, stored content or runtime secrets.",
  },
  {
    locator: "packages/db/scripts/finalize-reflection-attachment-wake.ts#filesystem_write:746a6dc0e35c8696:1",
    owner: "packages/db",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.reflection-attachment-wake-migration",
    reason: "The offline finalizer adds the fixed reattachment trigger to a generated migration. It writes only migration SQL and reads no runtime records or credentials.",
  },
  {
    locator: "packages/db/scripts/finalize-reflection-authority-cutoffs.ts#filesystem_write:78b4caa4f1e18b16:1",
    owner: "packages/db",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.reflection-cutoffs-migration",
    reason: "The offline finalizer writes the generated cutoff migration and schema-derived SQL definitions selected by the migration journal. It reads no authority rows, Record payloads or runtime secrets.",
  },
  {
    locator: "packages/db/scripts/finalize-reflection-cutoff-protocol.ts#filesystem_write:78b4caa4f1e18b16:1",
    owner: "packages/db",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.reflection-cutoff-protocol-migration",
    reason: "The offline finalizer recreates three reviewed SQL functions from migration sources for the column rename. It writes only migration SQL and reads no runtime records or credentials.",
  },
  {
    locator: "packages/db/scripts/finalize-reflection-journal-audiences.ts#filesystem_write:78b4caa4f1e18b16:1",
    owner: "packages/db",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.reflection-journal-audiences-migration",
    reason: "This offline finalizer writes the Journal audience migration from the prior SQL seed and checked-in migration journal. It has no runtime inputs, credentials or database connection.",
  },
  {
    locator: "packages/db/scripts/finalize-reflection-source-checks.ts#filesystem_write:78b4caa4f1e18b16:1",
    owner: "packages/db",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.reflection-source-checks-migration",
    reason: "The offline finalizer writes only fixed SQL to the generated source-check migration selected by an exact journal tag. It opens no database connections and reads no stored messages, credentials or Record payloads.",
  },
  {
    locator: "packages/runtime/src/stenographer/repository.ts#log_emitter:dd9ce09822966263:1",
    owner: "packages/runtime",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.journal-isolation-warning",
    reason: "The extraction diagnostic logs the Room UUID and count of unavailable events. It receives no event identifiers, event content, account information or provider data.",
  },
  {
    locator: "packages/server/src/app.ts#log_emitter:792992874340ea2f:1",
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.foreground-effect-recovery-warning",
    reason:
      "This exact warning emits only a fixed foreground-effect recovery failure literal. It receives no receipt, Memory, effect payload, Room, Human, model, provider, request, credential, exception, or generated content.",
  },
  {
    locator: "packages/server/src/app.ts#log_emitter:4653f2598ab1da64:1",
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId:
      "exclusion.memory-recovery.stenographer-automatic-scan-warning",
    reason:
      "This exact warning emits only the fixed Stenographer automatic-provider-recovery failure literal. It includes no Room, Human, work, model, provider, request, response, credential, error object, prompt, Journal content, or model output.",
  },
  {
    locator: "packages/server/src/app.ts#log_emitter:4653f2598ab1da64:2",
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId:
      "exclusion.memory-recovery.reflection-automatic-scan-warning",
    reason:
      "This exact warning emits only the fixed Reflection automatic-provider-recovery failure literal. It includes no Record, Human, work, model, provider, request, response, credential, error object, prompt, source content, or model output.",
  },
  {
    locator: "packages/server/src/app.ts#log_emitter:52fc75dba775a07f:1",
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.manual-assessment-warning",
    reason:
      "This exact warning emits a fixed manual-recovery assessment-failure literal plus only the closed processor discriminator stenographer, reflection, memory, or worker. It includes no request UUID, operator, Room, Record, work, model, provider, response, credential, error object, prompt, content, or model output.",
  },
  {
    locator: "packages/server/src/lib/memory-review-runtime.ts#log_emitter:0b61bd7468613846:1",
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.checkpoint-row-reconciliation-warning",
    reason:
      "This exact warning emits only a fixed checkpoint-reconciliation failure literal. It receives no checkpoint bytes, row identity, Job, Room, Human, model, provider, credential, exception, or content.",
  },
  {
    locator: "packages/server/src/lib/memory-review-runtime.ts#log_emitter:89b81c36ea23316a:1",
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.checkpoint-scan-reconciliation-warning",
    reason:
      "This exact warning emits only a fixed checkpoint-reconciliation scan failure literal. It receives no checkpoint bytes, row identity, Job, Room, Human, model, provider, credential, exception, or content.",
  },
  {
    locator: "packages/server/src/routes/reflection-status.ts#log_emitter:a90c23f4818770fe:3",
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.reflection-diagnostics-warning",
    reason: "The supplemental Reflection query reports a fixed failure code. The logger receives no exception, wire evidence, or product content.",
  },
  {
    locator: "packages/server/src/routes/reflection-status.ts#log_emitter:a90c23f4818770fe:4",
    owner: "packages/server",
    closure: "reviewed_exclusion",
    exclusionId: "exclusion.memory-recovery.reflection-assessment-reasons-warning",
    reason: "The optional assessment diagnosis emits a fixed failure literal and code. Its logger receives no count, source metadata, user identity, exception or provider response.",
  },
] as const;
