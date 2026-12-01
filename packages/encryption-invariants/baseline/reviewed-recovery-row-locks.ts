import type { EncryptionCoverageEntry } from "../src/model";

const SECURITY_TEST =
  "packages/encryption-invariants/tests/integration/reviewed-recovery-row-locks.test.ts";

export const REVIEWED_RECOVERY_ROW_LOCK_LOCATORS = [
  "packages/runtime/src/stenographer/repository.ts#prepareNextJournalRebuild:raw_sql:update:unresolved.nowait:1",
  "packages/runtime/src/stenographer/repository.ts#prepareNextJournalRebuild:raw_sql:update:unresolved.nowait:2",
  "packages/runtime/src/stenographer/repository.ts#tryClaimCompactionRoom:raw_sql:update:unresolved.nowait:1",
  "packages/runtime/src/stenographer/repository.ts#tryClaimRoom:raw_sql:update:unresolved.nowait:1",
] as const;

export const REVIEWED_RECOVERY_ROW_LOCK_COVERAGE:
  readonly EncryptionCoverageEntry[] = REVIEWED_RECOVERY_ROW_LOCK_LOCATORS.map(
  (locator, index): EncryptionCoverageEntry => ({
    id: `db.recovery-row-lock.${index + 1}`,
    surface: "db",
    locator,
    owner: "packages/runtime",
    readers: ["packages/runtime/src/stenographer/repository.ts"],
    writers: ["packages/runtime/src/stenographer/repository.ts"],
    migrationState: "not_applicable",
    retention: "Transaction lifetime only; the statement acquires no durable value.",
    testEvidence: [SECURITY_TEST],
    classification: "bounded_metadata",
    metadataAllowlist: ["row_lock_only", "room_id"],
    plaintextReason:
      "The scanner conservatively reports the UPDATE token in this exact SELECT ... FOR UPDATE NOWAIT statement as a writer. The statement only binds a Room UUID and acquires a transaction-scoped row lock; it does not execute an INSERT, UPDATE, or DELETE mutation.",
  }),
);
