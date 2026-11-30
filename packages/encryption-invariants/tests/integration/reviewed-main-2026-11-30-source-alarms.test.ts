import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { SOURCE_ALARM_BASELINE } from "../../baseline/inventory-fingerprints";
import {
  REVIEWED_MAIN_2026_11_30_SOURCE_ALARMS,
  SUPERSEDED_MAIN_2026_11_30_SOURCE_ALARM_LOCATORS,
} from "../../baseline/reviewed-main-2026-11-30-source-alarms";
import {
  inspectSourceAlarmReviews,
  sourceAlarmDebtId,
} from "../../src/node/source-alarm-review";
import { scanSourceAlarms } from "../../src/node/source-inventory";

const repoRoot = resolve(import.meta.dir, "../../../..");
const replacedLiveReviews = new Set([
  "packages/agent/src/utils/chat-model-invocation.ts#log_emitter:7ef703451e44cded:12",
  "packages/agent/src/utils/chat-model-invocation.ts#log_emitter:7ef703451e44cded:13",
  "packages/agent/src/utils/chat-model-invocation.ts#log_emitter:7ef703451e44cded:14",
]);
const retiredMain189Reviews = new Set([
  "bin/nautilo-dev/src/commands/server-start.ts#subprocess_processor:789672205608d10c:1",
  "bin/nautilo-dev/src/lib/verify.ts#subprocess_processor:24a9e511a5627033:1",
]);

describe("current-main November 30 source alarm reconciliation", () => {
  test("retires exactly 83 absent alarms and replaces three live ordinal reviews", async () => {
    const scan = await scanSourceAlarms({ repoRoot });
    expect(scan.errors).toEqual([]);
    const live = new Set(scan.alarms.map((alarm) => alarm.locator));

    expect(SUPERSEDED_MAIN_2026_11_30_SOURCE_ALARM_LOCATORS.size).toBe(86);
    for (const locator of replacedLiveReviews) expect(live.has(locator)).toBe(true);
    const absent = [...SUPERSEDED_MAIN_2026_11_30_SOURCE_ALARM_LOCATORS]
      .filter((locator) => !replacedLiveReviews.has(locator));
    expect(absent).toHaveLength(83);
    for (const locator of absent) expect(live.has(locator)).toBe(false);
    for (const locator of retiredMain189Reviews) {
      expect(SUPERSEDED_MAIN_2026_11_30_SOURCE_ALARM_LOCATORS.has(locator)).toBe(true);
      expect(live.has(locator)).toBe(false);
    }

    expect(REVIEWED_MAIN_2026_11_30_SOURCE_ALARMS).toHaveLength(15);
    for (const review of REVIEWED_MAIN_2026_11_30_SOURCE_ALARMS) {
      expect(live.has(review.locator)).toBe(true);
    }

    const inspection = inspectSourceAlarmReviews(scan.alarms);
    expect(inspection.errors).toEqual([]);
    expect(inspection.counts.unmapped).toBe(0);
    expect(inspection.reviews).toHaveLength(scan.alarms.length);
    expect(scan.alarms).toHaveLength(SOURCE_ALARM_BASELINE.count);
  }, 120_000);

  test("keeps full daemon env, credential transport, and Office scratch files as exact debt", async () => {
    const debt = REVIEWED_MAIN_2026_11_30_SOURCE_ALARMS.filter(
      (review) => review.closure === "baseline_debt",
    );
    expect(debt).toHaveLength(4);
    for (const review of debt) {
      expect(review.debtId).toBe(sourceAlarmDebtId(review.locator, review.surface));
      expect(review.reason).toContain(review.locator);
      expect(review.reason).toContain(
        review.locator.includes("#network_processor:")
          ? "network-processor alarm"
          : review.locator.includes("#subprocess_processor:")
          ? "subprocess-processor alarm"
          : "filesystem-write alarm",
      );
      expect(review.evidenceGap).toContain(review.locator);
      expect(review.releaseImpact).toBe("blocks_whole_product_claim");
    }

    const daemonLocator =
      "bin/nautilo-dev/src/commands/server-start.ts#subprocess_processor:4012d5400648b2af:1";
    const daemonDebt = debt.find((review) => review.locator === daemonLocator);
    expect(daemonDebt?.reason).toContain("complete selected daemon environment");
    expect(daemonDebt?.evidenceGap).toContain("allowlisted environment");
    const daemonSource = await readFile(
      resolve(repoRoot, "bin/nautilo-dev/src/commands/server-start.ts"),
      "utf8",
    );
    expect(daemonSource).toContain(
      'env: { ...params.env, NAUTILO_DAEMON_CHILD: "1" }',
    );
    expect(daemonSource).toContain(
      "const daemonEnv = buildServerDaemonEnv({ rootDir, inst, instanceId })",
    );
  });

  test("anchors non-debt closures in their exact bounded producers", async () => {
    const cases = [
      [
        "apps/cli/src/lib/compose-host-kernel.ts",
        '"run", "--rm", "--network", "none", "--read-only"',
        'readFileSync("/proc/version_signature", "utf8")',
      ],
      [
        "apps/desktop/electron/ffmpeg-integrity.ts",
        '"(Get-AuthenticodeSignature -LiteralPath $env:NAUTILO_SIGNED_PATH).Status"',
        "NAUTILO_SIGNED_PATH: filePath",
      ],
      [
        "apps/desktop/scripts/after-pack.cjs",
        'join(__dirname, "verify-ffmpeg.ts")',
        'join(resourcesDir, "tools-ffmpeg")',
      ],
      [
        "apps/desktop/scripts/vendor-ffmpeg.ts",
        'join(process.env["SystemRoot"] ?? "C:\\\\Windows", "System32", "tar.exe")',
        'if (digest(readFileSync(source)) !== file.sha256)',
      ],
      [
        "deploy/compose-driver/src/recovery-compose-template.ts",
        "LOGTO_IMAGE|LOGTO_IMAGE_TAG|POSTGRES_IMAGE|PGVECTOR_IMAGE",
        "missing or invalid immutable recovery selection",
      ],
      [
        "packages/agent/src/utils/chat-model-invocation.ts",
        "with the provider-reported affordable output allowance",
        "retryable=${classified.retryable}",
        "Falling back from ${currentModelId} to ${nextModelId} (user chain)",
      ],
      [
        "packages/runtime/src/job.ts",
        "code=external_room_text_only",
        "message: err.userMessage",
      ],
    ] as const;

    for (const [path, ...evidence] of cases) {
      const source = await readFile(resolve(repoRoot, path), "utf8");
      for (const token of evidence) expect(source).toContain(token);
    }
  });
});
