import { describe, expect, test } from "bun:test";
import * as schema from "@nautilo/db/schema";
import { resolve } from "node:path";

import { BASELINE_REGISTRY } from "../../baseline/existing-debt";
import {
  REVIEWED_RECOVERY_ROW_LOCK_COVERAGE,
  REVIEWED_RECOVERY_ROW_LOCK_LOCATORS,
} from "../../baseline/reviewed-recovery-row-locks";
import { validateCoverageEntry } from "../../src/model";
import { discoverDatabaseWriterInventory } from "../../src/node/database-writer-inventory";
import { inventoryDrizzleSchema } from "../../src/node/schema-inventory";

const repoRoot = resolve(import.meta.dir, "../../../..");

describe("recovery contention row-lock inventory", () => {
  test("closes only the four conservative NOWAIT scanner observations", async () => {
    expect(REVIEWED_RECOVERY_ROW_LOCK_LOCATORS).toHaveLength(4);
    expect(new Set(REVIEWED_RECOVERY_ROW_LOCK_LOCATORS).size).toBe(4);
    expect(REVIEWED_RECOVERY_ROW_LOCK_COVERAGE).toHaveLength(4);
    for (const entry of REVIEWED_RECOVERY_ROW_LOCK_COVERAGE) {
      expect(validateCoverageEntry(entry)).toEqual({ ok: true });
      expect(entry.classification).toBe("bounded_metadata");
      expect(BASELINE_REGISTRY.entries).toContainEqual(entry);
    }

    const tableExports = Object.fromEntries(
      inventoryDrizzleSchema(schema).objects
        .filter((object) => object.kind === "table")
        .flatMap((object) => object.exportNames.map((name) => [name, object.locator])),
    );
    const current = await discoverDatabaseWriterInventory(repoRoot, tableExports);
    expect(current.filter((writer) =>
      REVIEWED_RECOVERY_ROW_LOCK_LOCATORS.includes(
        writer.locator as (typeof REVIEWED_RECOVERY_ROW_LOCK_LOCATORS)[number],
      )
    ).map((writer) => writer.locator)).toEqual([
      ...REVIEWED_RECOVERY_ROW_LOCK_LOCATORS,
    ]);
  });

  test("anchors every reviewed observation to a SELECT row lock without a mutation", async () => {
    const source = await Bun.file(resolve(
      repoRoot,
      "packages/runtime/src/stenographer/repository.ts",
    )).text();
    const rowLocks = [...source.matchAll(/sql`([^`]*)`/gu)]
      .map((match) => match[1]!)
      .filter((statement) => statement.includes("FOR UPDATE")
        && statement.includes("NOWAIT"));
    expect(rowLocks).toHaveLength(7);
    expect(rowLocks.some((statement) =>
      statement.includes("rjs.extraction_scan_progress")
      && statement.includes("FOR UPDATE OF rjs NOWAIT")
    )).toBe(true);
    for (const statement of rowLocks) {
      expect(statement.trimStart().startsWith("SELECT")).toBe(true);
      const withoutLockClause = statement.replace(/FOR UPDATE(?: OF rjs)? NOWAIT/gu, "");
      expect(withoutLockClause).not.toMatch(/\b(?:INSERT|UPDATE|DELETE)\b/u);
    }
  });
});
