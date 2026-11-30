import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

import { REVIEWED_ADMISSION_MODERATION_COVERAGE } from "../../baseline/reviewed-admission-moderation-coverage";
import { REVIEWED_MAIN_2026_10_13_UNRESOLVED_LOCATORS } from "../../baseline/reviewed-main-2026-10-13-coverage";
import { validateCoverageEntry } from "../../src/model";

const repoRoot = resolve(import.meta.dir, "../../../..");

function isRepositoryPath(path: string): boolean {
  return !path.startsWith("/") && !path.includes("\\")
    && path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

describe("admission and moderation server-readable coverage", () => {
  test("resolves exactly the thirteen reviewed authority decisions", () => {
    expect(REVIEWED_ADMISSION_MODERATION_COVERAGE).toHaveLength(13);
    expect(new Set(REVIEWED_ADMISSION_MODERATION_COVERAGE.map((entry) => entry.locator)))
      .toEqual(REVIEWED_MAIN_2026_10_13_UNRESOLVED_LOCATORS);
    expect(new Set(REVIEWED_ADMISSION_MODERATION_COVERAGE.map((entry) => entry.id)).size).toBe(13);
    expect(REVIEWED_ADMISSION_MODERATION_COVERAGE.filter((entry) => entry.surface === "db"))
      .toHaveLength(5);
    expect(REVIEWED_ADMISSION_MODERATION_COVERAGE.filter((entry) => entry.surface === "wire"))
      .toHaveLength(8);

    for (const entry of REVIEWED_ADMISSION_MODERATION_COVERAGE) {
      expect(validateCoverageEntry(entry)).toEqual({ ok: true });
      expect(entry.classification).toBe("server_readable");
      expect(entry.migrationState).toBe("not_applicable");
      expect(entry.releaseImpact).toBe("blocks_whole_product_claim");
      expect(entry.readers.length).toBeGreaterThan(0);
      expect(entry.writers.length).toBeGreaterThan(0);
      expect(entry.accessTestEvidence.length).toBeGreaterThan(0);
      expect(entry).not.toHaveProperty("keyFamily");
      expect(entry).not.toHaveProperty("supportsEncryptedMode");
    }
  });

  test("binds every owner, reader, writer, and executable evidence path to the repository", async () => {
    const paths = new Set<string>();
    for (const entry of REVIEWED_ADMISSION_MODERATION_COVERAGE) {
      paths.add(entry.owner);
      for (const path of [...entry.readers, ...entry.writers, ...entry.testEvidence, ...entry.accessTestEvidence]) {
        paths.add(path);
      }
    }
    for (const path of paths) {
      expect(isRepositoryPath(path), path).toBe(true);
      expect((await stat(resolve(repoRoot, path))).isFile()
        || (await stat(resolve(repoRoot, path))).isDirectory(), path).toBe(true);
    }
    for (const entry of REVIEWED_ADMISSION_MODERATION_COVERAGE) {
      for (const path of [...entry.testEvidence, ...entry.accessTestEvidence]) {
        expect(path.endsWith(".test.ts"), `${entry.locator}: ${path}`).toBe(true);
      }
    }
  });

  test("binds the stated route authorities to executable denial and disclosure assertions", async () => {
    const enrollmentRoute = await Bun.file(resolve(
      repoRoot,
      "packages/server/tests/unit-isolated/enrollment-review-routes.test.ts",
    )).text();
    expect(enrollmentRoute).toContain("rejects missing or invalid bearer before reading requests");
    expect(enrollmentRoute).toContain("request identity comes only from verified bearer");
    expect(enrollmentRoute).toContain("expect(f.review).not.toHaveBeenCalled()");

    const moderationRoute = await Bun.file(resolve(
      repoRoot,
      "packages/server/tests/unit-isolated/moderation-routes.test.ts",
    )).text();
    expect(moderationRoute).toContain("moderation routes require an authenticated delegated grant");
    expect(moderationRoute).toContain("moderation content routes deny missing and ungranted sessions before reading content");
    expect(moderationRoute).toContain('url: "/api/moderation/enrollment"');
    expect(moderationRoute).toContain("/api/moderation/person?userId=");
    expect(moderationRoute).toContain('url: "/api/moderation/actions"');
    expect(moderationRoute).toContain("f.setAllowed(false)");
    expect(moderationRoute).toContain("statusCode).toBe(403)");

    const publicJoinRoute = await Bun.file(resolve(
      repoRoot,
      "packages/server/tests/unit-isolated/public-join-route.test.ts",
    )).text();
    expect(publicJoinRoute).toContain("redirects to the same-origin client entry with an active invite");
    expect(publicJoinRoute).toContain("?invite=${TOKEN}");
    expect(publicJoinRoute).toContain('expect(response.headers["cache-control"]).toBe("no-store")');

    const inviteAccess = await Bun.file(resolve(
      repoRoot,
      "packages/server/tests/integration/recoverable-invites.integration.test.ts",
    )).text();
    expect(inviteAccess).toContain("new codes remain recoverable without leaking through inventory");
    expect(inviteAccess).toContain("expect(deniedShare.statusCode).toBe(403)");
    expect(inviteAccess).toContain("expect(inventory.body).not.toContain(created.token)");

    const inviteShareRoute = await Bun.file(resolve(
      repoRoot,
      "packages/server/tests/unit-isolated/invite-share-route.test.ts",
    )).text();
    expect(inviteShareRoute).toContain("rejects unauthenticated and unprivileged callers before reading an Invite");
    expect(inviteShareRoute).toContain("keeps a self-service inviter from reading another inviter's code");
    expect(inviteShareRoute).toContain("expect(select).not.toHaveBeenCalled()");
  });

  test("binds Human-authored database content to the canonical access-authority tests", async () => {
    const enrollmentAuthority = await Bun.file(resolve(
      repoRoot,
      "packages/trust/tests/integration/enrollment-review.integration.test.ts",
    )).text();
    expect(enrollmentAuthority).toContain("Private joining goal.");
    expect(enrollmentAuthority).toContain("listEnrollmentReviews(f.other.id");
    expect(enrollmentAuthority).toContain('rejects.toThrow("forbidden_scope")');

    const moderationAuthority = await Bun.file(resolve(
      repoRoot,
      "packages/trust/tests/integration/moderation.integration.test.ts",
    )).text();
    expect(moderationAuthority).toContain('privateNote: "Staff-only fixture note"');
    expect(moderationAuthority).toContain("readModerationReceipt(f.moderator.id");
    expect(moderationAuthority).toContain('rejects.toThrow("forbidden_scope")');
    expect(moderationAuthority).toContain("not.toContain(f.command.privateNote)");
  });
});
