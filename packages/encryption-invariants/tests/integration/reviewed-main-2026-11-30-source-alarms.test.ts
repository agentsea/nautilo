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

describe("current-main November 30 source alarm reconciliation", () => {
  test("retires exactly 81 absent alarms and replaces three live ordinal reviews", async () => {
    const scan = await scanSourceAlarms({ repoRoot });
    expect(scan.errors).toEqual([]);
    const live = new Set(scan.alarms.map((alarm) => alarm.locator));

    expect(SUPERSEDED_MAIN_2026_11_30_SOURCE_ALARM_LOCATORS.size).toBe(84);
    for (const locator of replacedLiveReviews) expect(live.has(locator)).toBe(true);
    const absent = [...SUPERSEDED_MAIN_2026_11_30_SOURCE_ALARM_LOCATORS]
      .filter((locator) => !replacedLiveReviews.has(locator));
    expect(absent).toHaveLength(81);
    for (const locator of absent) expect(live.has(locator)).toBe(false);

    expect(REVIEWED_MAIN_2026_11_30_SOURCE_ALARMS).toHaveLength(14);
    for (const review of REVIEWED_MAIN_2026_11_30_SOURCE_ALARMS) {
      expect(live.has(review.locator)).toBe(true);
    }

    const inspection = inspectSourceAlarmReviews(scan.alarms);
    expect(inspection.errors).toEqual([]);
    expect(inspection.counts.unmapped).toBe(0);
    expect(inspection.reviews).toHaveLength(scan.alarms.length);
    expect(scan.alarms).toHaveLength(SOURCE_ALARM_BASELINE.count);
  }, 120_000);

  test("keeps credential transport and Office operation scratch files as exact debt", () => {
    const debt = REVIEWED_MAIN_2026_11_30_SOURCE_ALARMS.filter(
      (review) => review.closure === "baseline_debt",
    );
    expect(debt).toHaveLength(3);
    for (const review of debt) {
      expect(review.debtId).toBe(sourceAlarmDebtId(review.locator, review.surface));
      expect(review.reason).toContain(review.locator);
      expect(review.reason).toContain(
        review.locator.includes("#network_processor:")
          ? "network-processor alarm"
          : "filesystem-write alarm",
      );
      expect(review.evidenceGap).toContain(review.locator);
      expect(review.releaseImpact).toBe("blocks_whole_product_claim");
    }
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
