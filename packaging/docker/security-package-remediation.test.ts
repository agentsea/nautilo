import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHROMIUM_VENDOR_MANIFEST } from "./chromium-vendor.ts";
import { parseVulnerabilityPolicy } from "./vulnerability-policy.ts";

const read = (path: string) => JSON.parse(readFileSync(join(import.meta.dir, path), "utf8"));
const historical = read("fixtures/server-vulnerability-exceptions-2026-09-11.json");
const current = read("fixtures/server-policy-before-retirement-2026-10-07.json");
const bootstrap = read("fixtures/bootstrap-policy-before-security-renewal-2026-10-23.json");
const supersededChromiumAdvisories = new Set([
  "CVE-2026-93372", "CVE-2026-93373", "CVE-2026-93374", "CVE-2026-93375",
  "CVE-2026-93377", "CVE-2026-93381", "CVE-2026-93382",
  "CVE-2026-87644",
  "CVE-2026-87646",
  "CVE-2026-87648",
  "CVE-2026-87650",
  "CVE-2026-87654",
  "CVE-2026-91724",
  "CVE-2026-91727",
]);
const review = read("fixtures/debian-security-review-2026-09-13.json") as {
  packages: { package: string; previousVersion: string; candidates: Record<string, { version: string }[]>;
    advisories: { id: string; status: string; fixedVersion: string | null }[] }[];
};

describe("Debian 13 security update and exception retirement", () => {
  test("reviews every previous package and CVE against both supported architecture indexes", () => {
    expect(review.packages).toHaveLength(30);
    const reviewed = review.packages.flatMap((p) => p.advisories.map((a) => `${p.package}/${p.previousVersion}/${a.id}`));
    const previous = historical.exceptions.map((e: { packageName: string; installedVersion: string; advisoryId: string }) => `${e.packageName}/${e.installedVersion}/${e.advisoryId}`);
    expect(new Set(reviewed)).toEqual(new Set(previous));
    for (const p of review.packages) {
      expect(p.candidates.amd64!.map((c) => c.version)).toEqual(p.candidates.arm64!.map((c) => c.version));
    }
  });

  test("removes all supported fixed decisions and retains only reviewed open advisory identities", () => {
    let fixed = 0;
    for (const p of review.packages) {
      for (const a of p.advisories) {
        const matches = current.exceptions.filter((e: { packageName: string; advisoryId: string }) => e.packageName === p.package && e.advisoryId === a.id);
        if (a.status === "resolved") {
          expect(a.fixedVersion).toBeTruthy();
          expect(matches).toEqual([]);
          fixed++;
        } else if (p.package.startsWith("chromium-") && supersededChromiumAdvisories.has(a.id)) {
          expect(matches).toEqual([]);
        } else {
          expect(matches.length).toBeGreaterThan(0);
        }
      }
    }
    expect(fixed).toBe(27); // 28 old decisions: one advisory had two scanner severity identities.
    expect(current.exceptions).toHaveLength(353);
    expect(bootstrap.exceptions).toHaveLength(2);
    expect(bootstrap.exceptions[0]).toMatchObject({ advisoryId: "CVE-2026-5435", installedVersion: "2.41-12+deb13u4" });
  });

  test("remaining decisions match reviewed package versions and production schema", () => {
    const floors = new Map(readFileSync(join(import.meta.dir, "server-security-package-floors.txt"), "utf8")
      .split("\n").filter((line) => line && !line.startsWith("#")).map((line) => line.split(" ") as [string, string]));
    expect(floors.size).toBe(12);
    expect([...floors.keys()].sort()).toEqual([
      "gzip", "libbrotli1", "libc-bin", "libc6", "libglib2.0-0t64", "libgssapi-krb5-2", "libk5crypto3", "libkrb5-3", "libkrb5support0", "libpcre2-8-0", "libsqlite3-0", "perl-base",
    ]);
    expect(floors.has("chromium-common")).toBe(false);
    expect(floors.has("chromium-headless-shell")).toBe(false);
    expect(CHROMIUM_VENDOR_MANIFEST.version).toBe("159.0.8154.112");
    expect(Object.keys(CHROMIUM_VENDOR_MANIFEST.targets).sort()).toEqual(["linux/amd64", "linux/arm64"]);
    for (const platform of ["linux/amd64", "linux/arm64"] as const) {
      const pin = CHROMIUM_VENDOR_MANIFEST.targets[platform];
      const upstreamPlatform = platform === "linux/amd64" ? "linux64" : "linux-arm64";
      expect(pin.url).toBe(`https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/${upstreamPlatform}/chrome-headless-shell-${upstreamPlatform}.zip`);
      expect(pin.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(pin.executableSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(pin.size).toBeGreaterThan(0);
      expect(pin.archiveRoot).toBe(`chrome-headless-shell-${upstreamPlatform}`);
    }
    expect(floors.get("libbrotli1")).toBe("1.1.0-2+deb13u1");
    for (const entry of current.exceptions) {
      // This historical September 13 review predates these separately tested findings.
      if (entry.reviewedAt === "2026-10-05T10:40:00Z" || entry.reviewedAt === "2026-10-03T15:15:00Z" || entry.reviewedAt === "2026-10-01T21:39:28Z" || entry.reviewedAt === "2026-10-01T20:28:00Z" || entry.reviewedAt === "2026-09-30T15:20:00Z" ||
          ["CVE-2026-88806", "CVE-2026-88807", "CVE-2026-88372", "CVE-2026-93543"].includes(entry.advisoryId)) continue;
      const p = review.packages.find((p) => p.package === entry.packageName)!;
      // The September snapshot keeps its original package identities after later floor advances.
      const reviewedFloor = ["libc6", "libc-bin"].includes(entry.packageName)
        ? "2.41-12+deb13u4" : ["libgssapi-krb5-2", "libk5crypto3", "libkrb5-3", "libkrb5support0"].includes(entry.packageName)
          ? "1.21.3-5+deb13u1" : floors.get(entry.packageName);
      const expectedVersion = /^CVE-2026-933(?:72|73|74|75|77|81|82)$/.test(entry.advisoryId)
        ? "153.0.8010.52-1~deb13u1"
        : (entry.packageName.startsWith("chromium-") ? p.previousVersion : (reviewedFloor ?? p.previousVersion));
      expect(entry.installedVersion).toBe(expectedVersion);
    }
    for (const policy of [current, bootstrap]) {
      expect(() => parseVulnerabilityPolicy(JSON.stringify({ version: 1, ...policy, binding: {
        image: { digest: `sha256:${"a".repeat(64)}`, reference: `ghcr.io/agentsea/nautilo-runtime@sha256:${"a".repeat(64)}` },
        architecture: "linux/arm64", databases: { grype: "b".repeat(64), trivy: "c".repeat(64) },
      } }))).not.toThrow();
    }
  });
});
