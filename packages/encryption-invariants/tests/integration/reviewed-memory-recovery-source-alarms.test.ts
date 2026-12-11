import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { REVIEWED_MEMORY_RECOVERY_SOURCE_ALARMS } from "../../baseline/reviewed-memory-recovery-source-alarms";
import {
  CURRENT_SOURCE_ALARM_REVIEWS,
  inspectSourceAlarmReviews,
} from "../../src/node/source-alarm-review";
import { scanSourceAlarms } from "../../src/node/source-inventory";

const repoRoot = resolve(import.meta.dir, "../../../..");
const locators = REVIEWED_MEMORY_RECOVERY_SOURCE_ALARMS.map(
  (review) => review.locator,
);

describe("reviewed Memory recovery source alarms", () => {
  test("closes the reviewed recovery diagnostics and offline migration writes", async () => {
    expect(locators).toEqual([
      "packages/db/scripts/finalize-journal-isolation-access.ts#filesystem_write:ff2763bae2791e66:1",
      "packages/db/scripts/finalize-narrowed-organizer-question.ts#filesystem_write:81e26de15ec35440:1",
      "packages/db/scripts/finalize-reflection-attachment-check.ts#filesystem_write:78b4caa4f1e18b16:1",
      "packages/db/scripts/finalize-reflection-attachment-wake.ts#filesystem_write:746a6dc0e35c8696:1",
      "packages/db/scripts/finalize-reflection-authority-cutoffs.ts#filesystem_write:78b4caa4f1e18b16:1",
      "packages/db/scripts/finalize-reflection-cutoff-protocol.ts#filesystem_write:78b4caa4f1e18b16:1",
      "packages/db/scripts/finalize-reflection-journal-audiences.ts#filesystem_write:78b4caa4f1e18b16:1",
      "packages/db/scripts/finalize-reflection-source-checks.ts#filesystem_write:78b4caa4f1e18b16:1",
      "packages/runtime/src/stenographer/repository.ts#log_emitter:dd9ce09822966263:1",
      "packages/server/src/app.ts#log_emitter:792992874340ea2f:1",
      "packages/server/src/app.ts#log_emitter:4653f2598ab1da64:1",
      "packages/server/src/app.ts#log_emitter:4653f2598ab1da64:2",
      "packages/server/src/app.ts#log_emitter:52fc75dba775a07f:1",
      "packages/server/src/lib/memory-review-runtime.ts#log_emitter:0b61bd7468613846:1",
      "packages/server/src/lib/memory-review-runtime.ts#log_emitter:89b81c36ea23316a:1",
      "packages/server/src/routes/reflection-status.ts#log_emitter:a90c23f4818770fe:3",
      "packages/server/src/routes/reflection-status.ts#log_emitter:a90c23f4818770fe:4",
    ]);
    expect(new Set(locators).size).toBe(17);

    const scan = await scanSourceAlarms({
      repoRoot,
      scanRoots: ["packages/db/scripts", "packages/runtime/src/stenographer", "packages/server/src"],
    });
    expect(scan.errors).toEqual([]);
    const owned = scan.alarms.filter((alarm) => locators.includes(alarm.locator));
    expect(owned.map((alarm) => alarm.locator)).toEqual(locators);
    expect(owned.map((alarm) => alarm.evidence)).toEqual([
      "writeFileSync(",
      "writeFileSync(",
      "writeFileSync(",
      "writeFileSync(",
      "writeFileSync(",
      "writeFileSync(",
      "writeFileSync(",
      "writeFileSync(",
      "warn(",
      "log.warn(",
      "log.warn(",
      "log.warn(",
      "log.warn(",
      "warn(",
      "warn(",
      "logError(",
      "logError(",
    ]);
    expect(inspectSourceAlarmReviews(
      owned,
      REVIEWED_MEMORY_RECOVERY_SOURCE_ALARMS,
    )).toMatchObject({
      errors: [],
      counts: { declaration: 0, baselineDebt: 0, reviewedExclusion: 17, unmapped: 0 },
    });

    for (const review of REVIEWED_MEMORY_RECOVERY_SOURCE_ALARMS) {
      expect(review.closure).toBe("reviewed_exclusion");
      expect(CURRENT_SOURCE_ALARM_REVIEWS).toContainEqual(review);
      expect(review.reason).toContain("no ");
    }
  });

  test("anchors the complete emitted shapes without caught errors", async () => {
    const repository = await Bun.file(resolve(repoRoot, "packages/runtime/src/stenographer/repository.ts")).text();
    expect(repository).toMatch(/warn\("\[stenographer\] isolated unreadable Journal history from extraction context", \{\s*roomId, unavailableEvents: history.unavailableIds.size,\s*\}\);/);
    const finalizer = await Bun.file(resolve(repoRoot, "packages/db/scripts/finalize-journal-isolation-access.ts")).text();
    expect(finalizer).toContain('source.trim() !== "-- Custom SQL migration file, put your code below! --"');
    expect(finalizer).toContain("if (result !== source) writeFileSync(path, result)");
    for (const [suffix, finalize] of [
      ["attachment-check", "finalizeReflectionAttachmentCheck"],
      ["authority-cutoffs", "finalizeReflectionAuthorityCutoffs"],
      ["source-checks", "finalizeReflectionSourceChecks"],
    ] as const) {
      const script = await Bun.file(resolve(repoRoot, `packages/db/scripts/finalize-reflection-${suffix}.ts`)).text();
      expect(script).toContain('const root = resolve(import.meta.dir, "../src/migrations")');
      expect(script).toContain('const path = resolve(root, tag + ".sql")');
      expect(script).toContain(`const finalized = ${finalize}(source)`);
      expect(script).toContain("if (source !== finalized) writeFileSync(path, finalized)");
      expect(script).not.toMatch(/process[.]env|Bun[.]env|[.]query[(]|[.]execute[(]/u);
    }
    const wake = await Bun.file(resolve(repoRoot, "packages/db/scripts/finalize-reflection-attachment-wake.ts")).text();
    expect(wake).toContain('resolve(import.meta.dir, "../src/migrations/0430_reflection_attachment_wake.sql")');
    expect(wake).toContain('writeFileSync(file, finalizeReflectionAttachmentWake(readFileSync(file, "utf8")))');
    const protocol = await Bun.file(resolve(repoRoot, "packages/db/scripts/finalize-reflection-cutoff-protocol.ts")).text();
    expect(protocol).toContain('const path = resolve(directory, tag + ".sql")');
    expect(protocol).toContain("const finalized = finalizeReflectionCutoffProtocol(source)");
    expect(protocol).toContain("if (source !== finalized) writeFileSync(path, finalized)");
    const audiences = await Bun.file(resolve(repoRoot, "packages/db/scripts/finalize-reflection-journal-audiences.ts")).text();
    expect(audiences).toContain('const path = resolve(directory, tag + ".sql")');
    expect(audiences).toContain("const finalized = finalizeReflectionJournalAudiences(source)");
    expect(audiences).toContain("if (source !== finalized) writeFileSync(path, finalized)");
    for (const script of [wake, protocol, audiences]) {
      expect(script).not.toMatch(/process[.]env|Bun[.]env|[.]query[(]|[.]execute[(]/u);
    }
    const reflectionStatus = await Bun.file(resolve(repoRoot, "packages/server/src/routes/reflection-status.ts")).text();
    expect(reflectionStatus).toMatch(/logError\("\[reflection-status\] supplemental recovery details unavailable", \{\s*failureCode: "reflection_recovery_diagnostics_unavailable",\s*\}\);/);
    expect(reflectionStatus).toMatch(/logError\("\[reflection-status\] assessment reasons unavailable", \{\s*failureCode: "reflection_assessment_reasons_unavailable",\s*\}\);/);
    const app = await Bun.file(resolve(repoRoot, "packages/server/src/app.ts")).text();
    expect(app).toContain(
      'app.log.warn("[stenographer] automatic provider recovery scan failed")',
    );
    expect(app).toContain(
      'app.log.warn("[reflection] automatic provider recovery scan failed")',
    );
    expect(app).toContain(
      'app.log.warn({ processor }, "Memory recovery could not assess processor")',
    );
    expect(app).not.toContain(
      'app.log.warn({ processor, error }, "Memory recovery could not assess processor")',
    );
    expect(app).toContain(
      'warn("[memory] foreground effect recovery pass failed; durable receipts remain pending")',
    );

    const reviewRuntime = await Bun.file(resolve(
      repoRoot,
      "packages/server/src/lib/memory-review-runtime.ts",
    )).text();
    expect(reviewRuntime).toContain(
      'warn("[memory-review] checkpoint reconciliation unavailable; row retained")',
    );
    expect(reviewRuntime).toContain(
      'warn("[memory-review] checkpoint reconciliation scan unavailable; rows retained")',
    );
  });
});
