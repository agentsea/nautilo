import { reviewedExternalMessageAttributionDtoReplacements } from "../../baseline/reviewed-external-message-attribution-dto";
import { reviewedImageAssistanceDtoReplacements } from "../../baseline/reviewed-image-assistance-dto";

import { describe, expect, test } from "bun:test";
import { REVIEWED_LANDING_DTO_DECLARATIONS, SUPERSEDED_LANDING_DTO_LOCATORS } from "../../baseline/reviewed-main-2026-09-05-landing-dto";

import { DTO_BASELINE_DECLARATIONS } from "../../baseline/dto-declarations";
import { BASELINE_REGISTRY } from "../../baseline/existing-debt";
import {
  RETIRED_MAIN_2026_09_03_FROZEN_DEBT,
  REVIEWED_MAIN_2026_09_03_COVERAGE_ENTRIES,
  REVIEWED_MAIN_2026_09_03_DEBT_LINKS,
  SUPERSEDED_MAIN_2026_09_03_COVERAGE_LOCATORS,
} from "../../baseline/reviewed-main-2026-09-03-coverage";
import {
  REVIEWED_MAIN_2026_09_03_DTO_DECLARATIONS,
  SUPERSEDED_MAIN_2026_09_03_DTO_LOCATORS,
} from "../../baseline/reviewed-main-2026-09-03-dto";
import { SUPERSEDED_M311_DTO_LOCATORS } from
  "../../baseline/reviewed-m311-dto";
import {
  REVIEWED_MAIN_2026_09_03_SOURCE_ALARMS,
  SUPERSEDED_MAIN_2026_09_03_SOURCE_ALARM_LOCATORS,
} from "../../baseline/reviewed-main-2026-09-03-source-alarms";
import {
  REVIEWED_MAIN_2026_09_12_DTO_REPLACEMENTS,
  SUPERSEDED_MAIN_2026_09_12_DTO_LOCATORS,
} from "../../baseline/reviewed-main-2026-09-12-dto";
import {
  REVIEWED_MAIN_2026_10_13_DTO_REPLACEMENTS,
  SUPERSEDED_MAIN_2026_10_13_DTO_LOCATORS,
} from "../../baseline/reviewed-main-2026-10-13-dto";
import {
  REVIEWED_TASK_PROTECTION_DTO_DECLARATIONS,
  SUPERSEDED_TASK_PROTECTION_DTO_LOCATORS,
} from "../../baseline/reviewed-task-protection-dto";
import { SUPERSEDED_MAIN_2026_09_17_DTO_LOCATORS } from
  "../../baseline/reviewed-main-2026-09-17-dto";
import {
  REVIEWED_MAIN_2026_09_12_SOURCE_ALARMS,
  SUPERSEDED_MAIN_2026_09_12_SOURCE_ALARM_LOCATORS,
} from "../../baseline/reviewed-main-2026-09-12-source-alarms";
import { REVIEWED_MAIN_2026_09_09_PLATFORM_SOURCE_ALARMS } from
  "../../baseline/reviewed-main-2026-09-09-platform-source-alarms";
import { CURRENT_SOURCE_ALARM_REVIEWS } from "../../src/node/source-alarm-review";
import {
  REVIEWED_MAIN_2026_11_30_SOURCE_ALARMS,
  SUPERSEDED_MAIN_2026_11_30_SOURCE_ALARM_LOCATORS,
} from "../../baseline/reviewed-main-2026-11-30-source-alarms";
import { reviewedWriterSessionDtoDeclarations } from "../../baseline/reviewed-writer-session-dto";
import { REVIEWED_M318_DTO_DECLARATIONS, SUPERSEDED_M318_DTO_LOCATORS } from "../../baseline/reviewed-m318-dto";
import { REVIEWED_CI_DTO_REPLACEMENTS } from "../../baseline/reviewed-ci-dto";
import { REVIEWED_RELEASE_RECONCILIATION_DTO_DECLARATIONS } from
  "../../baseline/reviewed-release-reconciliation-dto";
import type { DtoDeclaration } from "../../src/node/dto-inventory";

const currentCiDtoByLocator = new Map<string, DtoDeclaration>(REVIEWED_CI_DTO_REPLACEMENTS.map(
  (entry) => [entry.locator, entry.declaration] as const,
));
const releaseDtoByLocator = new Map<string, DtoDeclaration>(REVIEWED_RELEASE_RECONCILIATION_DTO_DECLARATIONS.map(
  (entry) => [entry.locator, entry] as const,
));

function replaceReviewedSignature(
  locator: string,
  signatures: readonly string[] | undefined,
  from: string,
  to: string,
): readonly string[] {
  if (!signatures) throw new Error(`Missing reviewed signatures for ${locator}`);
  let matches = 0;
  const result = signatures.map((signature) => {
    if (!signature.includes(from)) return signature;
    matches += 1;
    return signature.replace(from, to);
  });
  if (matches !== 1) {
    throw new Error(`Ambiguous reviewed signature chain for ${locator}`);
  }
  return result;
}

function currentSeptember12Replacement(locator: string) {
  const september12 = REVIEWED_MAIN_2026_09_12_DTO_REPLACEMENTS.find(
    (entry) => entry.locator === locator,
  );
  if (!september12) {
    throw new Error(`Missing September 12 DTO predecessor for ${locator}`);
  }
  if (!SUPERSEDED_MAIN_2026_09_17_DTO_LOCATORS.has(locator)) {
    return september12;
  }

  let structuralSignatures = september12.structuralSignatures;
  if (locator.endsWith("#AppBridgeOptions")) {
    structuralSignatures = replaceReviewedSignature(
      locator,
      structuralSignatures,
      "onVideoGenerationImportReference?:(input: { mediaKind: \"image\" | \"video\" | \"audio\" }) => Promise<VideoGenerationReferenceImportBridgeResult> | VideoGenerationReferenceImportBridgeResult;onVideoGenerationListTakes?",
      "onVideoGenerationImportReference?:(input: { mediaKind: \"image\" | \"video\" | \"audio\" }) => Promise<VideoGenerationReferenceImportBridgeResult> | VideoGenerationReferenceImportBridgeResult;onVideoGenerationImportReferences?:(input: { mediaKind: \"image\" }) => Promise<VideoGenerationReferencesImportBridgeResult> | VideoGenerationReferencesImportBridgeResult;onVideoGenerationListTakes?",
    );
    structuralSignatures = replaceReviewedSignature(
      locator,
      structuralSignatures,
      "onVideoHostLayout?:(input: { enabled: boolean }) => Promise<void> | void;onVideoProjectPromotion?",
      "onVideoHostLayout?:(input: { enabled: boolean }) => Promise<void> | void;onVideoMediaPick?:(input: VideoMediaPickInput) => Promise<VideoMediaPickResult>;onVideoProjectPromotion?",
    );
    structuralSignatures = replaceReviewedSignature(
      locator,
      structuralSignatures,
      "onVideoWorkspaceMediaOpenPreview?:(input: { mediaId: string; signal: AbortSignal })",
      "onVideoWorkspaceMediaOpenPreview?:(input: ({ mediaId: string } | { referenceId: string }) & { signal: AbortSignal })",
    );
  } else if (locator.endsWith("#AppBridgeRequest")) {
    structuralSignatures = replaceReviewedSignature(
      locator,
      structuralSignatures,
      "|{mediaId:string}|{ref:string}&{op:\"openPreview\"",
      "|{mediaId:string}|{ref:string}|{referenceId:string}&{op:\"openPreview\"",
    );
    structuralSignatures = replaceReviewedSignature(
      locator,
      structuralSignatures,
      "|{mediaKind:\"audio\"|\"image\"|\"video\";op:\"importReference\";requestId:string;type:\"nautilo.app.video-generation.req\"}",
      "|{mediaKind:\"audio\"|\"image\"|\"video\";op:\"importReference\"}|{mediaKind:\"image\";op:\"importReferences\"}&{requestId:string;type:\"nautilo.app.video-generation.req\"}|{multiple:boolean;purpose:\"media\"|\"references\"}&{op:\"pick\";requestId:string;type:\"nautilo.app.media.req\"}",
    );
  } else if (locator.endsWith("/pending-attention")) {
    structuralSignatures = replaceReviewedSignature(
      locator,
      structuralSignatures,
      "quote:{amountMicros:number;currency:\"USD\";display:string};referenceImages?:",
      "quote:{amountMicros:number;currency:\"USD\";display:string};referenceAudios?:{artifactId:string;content?:{mimeType:string;sha256:string;sizeBytes:number};durationSeconds:number;index:number;label:string}[];referenceImages?:",
    );
  } else {
    throw new Error(`Unreviewed September 17 successor for ${locator}`);
  }
  const current = reviewedExternalMessageAttributionDtoReplacements(
    reviewedImageAssistanceDtoReplacements([{ ...september12, structuralSignatures }]),
  );
  const reviewed = reviewedWriterSessionDtoDeclarations(current).find((entry) => entry.locator === locator);
  if (!reviewed) throw new Error(`Missing current DTO declaration for ${locator}`);
  return reviewed;
}

describe("reviewed main 2026-09-03 encryption inventory", () => {
  test("classifies every reviewed current coverage coordinate exactly once", () => {
    for (const entry of REVIEWED_MAIN_2026_09_03_COVERAGE_ENTRIES) {
      expect(BASELINE_REGISTRY.entries).toContainEqual(entry);
    }
    for (const link of REVIEWED_MAIN_2026_09_03_DEBT_LINKS) {
      expect(BASELINE_REGISTRY.reviewedDebtLinks).toContainEqual(link);
    }
    for (const locator of SUPERSEDED_MAIN_2026_09_03_COVERAGE_LOCATORS) {
      expect(BASELINE_REGISTRY.entries.some((entry) =>
        entry.locator === locator
      )).toBe(false);
    }
    for (const retirement of RETIRED_MAIN_2026_09_03_FROZEN_DEBT) {
      expect(BASELINE_REGISTRY.retiredFrozenDebt).toContainEqual(retirement);
    }
  });

  test("pins current DTO structures and removes only superseded declarations", () => {
    const octoberReplacements = REVIEWED_MAIN_2026_10_13_DTO_REPLACEMENTS
      .filter((declaration) =>
        REVIEWED_MAIN_2026_09_03_DTO_DECLARATIONS.some((prior) =>
          prior.locator === declaration.locator
        )
      ).map((declaration) => {
        const release = releaseDtoByLocator.get(declaration.locator) ?? declaration;
        return currentCiDtoByLocator.get(declaration.locator) ?? release;
      });
    expect(octoberReplacements.map((declaration) => declaration.locator)).toEqual([
      "http:request_response:GET /api/auth/whoami",
      "http:request_response:GET /api/costs",
      "http:request_response:GET /api/health/keys",
      "http:request_response:GET /api/security/audit-log",
      "http:request_response:POST /api/health/keys/validate",
    ]);
    const taskProtectionReplacements = REVIEWED_TASK_PROTECTION_DTO_DECLARATIONS
      .filter((declaration) =>
        REVIEWED_MAIN_2026_09_03_DTO_DECLARATIONS.some((prior) =>
          prior.locator === declaration.locator
        )
      ).map((declaration) =>
        currentCiDtoByLocator.get(declaration.locator) ?? declaration
      );
    expect(taskProtectionReplacements.map((declaration) => declaration.locator))
      .toEqual(["http:request_response:GET /api/tasks/pending-attention"]);
    expect(REVIEWED_MAIN_2026_09_03_DTO_DECLARATIONS.filter((declaration) =>
      SUPERSEDED_MAIN_2026_09_12_DTO_LOCATORS.has(declaration.locator)
    ).map((declaration) => declaration.locator)).toEqual([
      "app_bridge:host_to_app_arbitrary:apps/workbench/src/apps/app-bridge.ts#AppBridgeOptions",
      "app_bridge:host_to_app_arbitrary:apps/workbench/src/apps/app-bridge.ts#AppBridgeRequest",
      "http:request_response:GET /api/tasks/pending-attention",
    ]);
    for (const declaration of REVIEWED_MAIN_2026_09_03_DTO_DECLARATIONS) {
      if (SUPERSEDED_TASK_PROTECTION_DTO_LOCATORS.has(declaration.locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) =>
          entry.locator === declaration.locator
        )).toEqual(taskProtectionReplacements.filter((entry) =>
          entry.locator === declaration.locator
        ));
        continue;
      }
      if (SUPERSEDED_MAIN_2026_10_13_DTO_LOCATORS.has(declaration.locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) =>
          entry.locator === declaration.locator
        )).toEqual(octoberReplacements.filter((entry) =>
          entry.locator === declaration.locator
        ));
        continue;
      }
      if (SUPERSEDED_MAIN_2026_09_12_DTO_LOCATORS.has(declaration.locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) => entry.locator === declaration.locator))
          .toEqual([currentSeptember12Replacement(declaration.locator)]);
        continue;
      }
      if (SUPERSEDED_M318_DTO_LOCATORS.has(declaration.locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) => entry.locator === declaration.locator))
          .toEqual([...reviewedExternalMessageAttributionDtoReplacements(reviewedImageAssistanceDtoReplacements(
            REVIEWED_M318_DTO_DECLARATIONS.filter((entry) => entry.locator === declaration.locator),
          ))]);
        continue;
      }
      if (SUPERSEDED_LANDING_DTO_LOCATORS.has(declaration.locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) => entry.locator === declaration.locator))
          .toEqual(REVIEWED_LANDING_DTO_DECLARATIONS.filter((entry) => entry.locator === declaration.locator));
        continue;
      }
      if (
        SUPERSEDED_M311_DTO_LOCATORS.has(declaration.locator)
        || SUPERSEDED_M318_DTO_LOCATORS.has(declaration.locator)
      ) {
        expect(DTO_BASELINE_DECLARATIONS).not.toContainEqual(declaration);
      } else {
        expect(DTO_BASELINE_DECLARATIONS).toContainEqual(declaration);
      }
    }
    for (const locator of SUPERSEDED_MAIN_2026_09_03_DTO_LOCATORS) {
      if (SUPERSEDED_TASK_PROTECTION_DTO_LOCATORS.has(locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) => entry.locator === locator))
          .toEqual(taskProtectionReplacements.filter((entry) => entry.locator === locator));
        continue;
      }
      if (SUPERSEDED_MAIN_2026_10_13_DTO_LOCATORS.has(locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) => entry.locator === locator))
          .toEqual(octoberReplacements.filter((entry) => entry.locator === locator));
        continue;
      }
      if (SUPERSEDED_MAIN_2026_09_12_DTO_LOCATORS.has(locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) => entry.locator === locator))
          .toEqual([currentSeptember12Replacement(locator)]);
        continue;
      }
      if (SUPERSEDED_M318_DTO_LOCATORS.has(locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) => entry.locator === locator))
          .toEqual([...reviewedExternalMessageAttributionDtoReplacements(reviewedImageAssistanceDtoReplacements(
            REVIEWED_M318_DTO_DECLARATIONS.filter((entry) => entry.locator === locator),
          ))]);
        continue;
      }
      if (SUPERSEDED_LANDING_DTO_LOCATORS.has(locator)) {
        expect(DTO_BASELINE_DECLARATIONS.filter((entry) => entry.locator === locator))
          .toEqual(REVIEWED_LANDING_DTO_DECLARATIONS.filter((entry) => entry.locator === locator));
        continue;
      }
      const replacement = REVIEWED_MAIN_2026_09_03_DTO_DECLARATIONS.find(
        (declaration) => declaration.locator === locator,
      );
      const current = DTO_BASELINE_DECLARATIONS.filter((declaration) =>
        declaration.locator === locator
      );
      if (
        SUPERSEDED_M311_DTO_LOCATORS.has(locator)
        || SUPERSEDED_M318_DTO_LOCATORS.has(locator)
      ) {
        expect(current).toHaveLength(1);
        expect(current).not.toEqual(replacement ? [replacement] : []);
      } else {
        expect(current).toEqual(replacement ? [replacement] : []);
      }
    }
  });

  test("closes current source alarms without restoring stale sinks", () => {
    const movedWorkspaceArtifactPrefix =
      "packages/agent/src/tools/file/workspace-binary-artifact.ts#filesystem_write:";
    const currentWorkspaceArtifactReviews = CURRENT_SOURCE_ALARM_REVIEWS.filter((review) =>
      review.locator.startsWith(movedWorkspaceArtifactPrefix)
    );
    const september12WorkspaceArtifactReviews = REVIEWED_MAIN_2026_09_12_SOURCE_ALARMS.filter((review) =>
      review.locator.startsWith(movedWorkspaceArtifactPrefix)
    );
    expect(september12WorkspaceArtifactReviews).toHaveLength(1);
    expect(SUPERSEDED_MAIN_2026_11_30_SOURCE_ALARM_LOCATORS.has(
      september12WorkspaceArtifactReviews[0]!.locator,
    )).toBe(true);
    expect(currentWorkspaceArtifactReviews).toEqual([]);
    for (const review of REVIEWED_MAIN_2026_09_03_SOURCE_ALARMS) {
      if (SUPERSEDED_MAIN_2026_11_30_SOURCE_ALARM_LOCATORS.has(review.locator)) {
        expect(CURRENT_SOURCE_ALARM_REVIEWS.filter((current) => current.locator === review.locator))
          .toEqual(REVIEWED_MAIN_2026_11_30_SOURCE_ALARMS.filter((current) => current.locator === review.locator));
        continue;
      }
      if (SUPERSEDED_MAIN_2026_09_12_SOURCE_ALARM_LOCATORS.has(review.locator)) {
        expect(CURRENT_SOURCE_ALARM_REVIEWS.some((current) => current.locator === review.locator)).toBe(false);
        continue;
      }
      expect(CURRENT_SOURCE_ALARM_REVIEWS).toContainEqual(review);
    }
    const reintroducedSeptember3Locators = [...SUPERSEDED_MAIN_2026_09_03_SOURCE_ALARM_LOCATORS].filter((locator) =>
      REVIEWED_MAIN_2026_09_09_PLATFORM_SOURCE_ALARMS.some((review) => review.locator === locator)
    );
    expect(reintroducedSeptember3Locators).toEqual([
      "packages/server/src/routes/stt.ts#log_emitter:7ef703451e44cded:1",
      "packages/server/src/routes/stt.ts#log_emitter:7ef703451e44cded:2",
    ]);
    for (const locator of SUPERSEDED_MAIN_2026_09_03_SOURCE_ALARM_LOCATORS) {
      const laterReview = REVIEWED_MAIN_2026_09_09_PLATFORM_SOURCE_ALARMS.filter((review) =>
        review.locator === locator
      );
      expect(CURRENT_SOURCE_ALARM_REVIEWS.filter((review) => review.locator === locator))
        .toEqual(laterReview);
    }
  });
});
