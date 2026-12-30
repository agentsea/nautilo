import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import {
  evaluateVulnerabilityPolicy,
  type EvaluateVulnerabilityPolicyInput,
  type VulnerabilityPolicyExceptionSourceV1,
} from "./vulnerability-policy.ts";

// Exact scanner tuples reported by both native builds. No scanner metadata,
// severity, or fixed-version claim is substituted in this policy replay.
const findings = [
  [
    "grype",
    "CVE-2026-120664",
    "libssl3t64",
    "3.5.10-1~deb13u1",
    "high",
    ""
  ],
  [
    "grype",
    "CVE-2026-120664",
    "openssl-provider-legacy",
    "3.5.10-1~deb13u1",
    "high",
    ""
  ],
  [
    "grype",
    "CVE-2026-120664",
    "openssl",
    "3.5.10-1~deb13u1",
    "high",
    ""
  ],
  [
    "grype",
    "GHSA-42h4-gpjh-8xhf",
    "domutils",
    "3.2.2",
    "high",
    "4.1.0"
  ],
  [
    "grype",
    "GHSA-42h4-gpjh-8xhf",
    "domutils",
    "4.0.2",
    "high",
    "4.1.0"
  ],
  [
    "grype",
    "GHSA-67qx-9g9r-35qr",
    "domutils",
    "3.2.2",
    "high",
    "4.1.0"
  ],
  [
    "grype",
    "GHSA-67qx-9g9r-35qr",
    "domutils",
    "4.0.2",
    "high",
    "4.1.0"
  ],
  [
    "grype",
    "GHSA-wp8c-jm64-5g84",
    "parse5",
    "8.0.1",
    "high",
    "8.1.1"
  ],
  [
    "trivy",
    "CVE-2026-133245",
    "parse5",
    "8.0.1",
    "high",
    "8.1.1"
  ],
  [
    "trivy",
    "CVE-2026-144715",
    "libgssapi-krb5-2",
    "1.21.3-5+deb13u2",
    "high",
    ""
  ],
  [
    "trivy",
    "CVE-2026-144715",
    "libk5crypto3",
    "1.21.3-5+deb13u2",
    "high",
    ""
  ],
  [
    "trivy",
    "CVE-2026-144715",
    "libkrb5-3",
    "1.21.3-5+deb13u2",
    "high",
    ""
  ],
  [
    "trivy",
    "CVE-2026-144715",
    "libkrb5support0",
    "1.21.3-5+deb13u2",
    "high",
    ""
  ],
  [
    "trivy",
    "CVE-2026-145164",
    "domutils",
    "3.2.2",
    "high",
    "4.1.0"
  ],
  [
    "trivy",
    "CVE-2026-145164",
    "domutils",
    "4.0.2",
    "high",
    "4.1.0"
  ],
  [
    "trivy",
    "CVE-2026-145165",
    "domutils",
    "3.2.2",
    "high",
    "4.1.0"
  ],
  [
    "trivy",
    "CVE-2026-145165",
    "domutils",
    "4.0.2",
    "high",
    "4.1.0"
  ],
  [
    "trivy",
    "CVE-2026-149235",
    "libnss3",
    "2:3.110-1+deb13u5",
    "high",
    ""
  ]
] as const;
type Finding = readonly [scanner: "grype" | "trivy", id: string, pkg: string, version: string, severity: string, fixed: string];
const source = JSON.parse(readFileSync(join(import.meta.dir, "server-vulnerability-exceptions.input.json"), "utf8")) as VulnerabilityPolicyExceptionSourceV1;
const reviewedAt = "2026-12-25T00:00:00Z";
const expiresAt = "2027-01-02T00:00:00Z";
const decisions = source.exceptions.filter(entry => entry.reviewedAt === reviewedAt);
const patched = findings.filter(row => row[5] !== "");
const debian = findings.filter(row => row[5] === "");
test("requires supported parser patches and does not except fixable parser findings", () => {
  const root = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"));
  const runtime = JSON.parse(readFileSync(join(import.meta.dir, "runtime-install/package.json"), "utf8"));
  for (const overrides of [root.overrides, runtime.overrides]) {
    expect(overrides).toMatchObject({ parse5: "8.1.1", domutils: "4.1.2", htmlparser2: "12.0.0" });
  }
  const writerLock = readFileSync(join(import.meta.dir, "../../packages/first-party-apps/writer/bun.lock"), "utf8");
  expect(writerLock).toContain('"parse5@8.1.1"');
  expect(writerLock).not.toContain('"parse5@8.0.1"');
  expect(source.exceptions.some(entry => ["parse5", "domutils"].includes(entry.packageName))).toBe(false);
  expect(patched).toHaveLength(10);
  expect(debian).toHaveLength(8);
  expect(decisions).toHaveLength(8);
  expect(decisions.every(entry => entry.expiresAt === expiresAt)).toBe(true);
  expect(decisions.map(entry => [
    "scanner" in entry ? entry.scanner : "", entry.advisoryId,
    entry.packageName, entry.installedVersion, entry.severity, "",
  ]).sort()).toEqual([...debian].sort());
});
test("retains DOM parsing, nested selectors, text and serialization for both runtime consumers", () => {
  for (const consumer of ["agent", "relay"]) {
    const require = createRequire(join(import.meta.dir, "../../packages", consumer, "package.json"));
    const { parseHTML } = require("linkedom");
    const { document } = parseHTML('<html><body><section id="s"><p class="copy">Body<a href="#note"><sup>[1]</sup></a></p><p id="note">Note</p></section></body></html>');
    expect(document.querySelectorAll("#s > p")).toHaveLength(2);
    expect(document.querySelector(".copy a > sup").textContent).toBe("[1]");
    expect(document.querySelector("a").getAttribute("href")).toBe("#note");
    expect(document.querySelector(".copy").outerHTML).toContain('<a href="#note"><sup>[1]</sup></a>');
  }
});

for (const architecture of ["linux/amd64", "linux/arm64"] as const) {
  function replay(rows: readonly Finding[], exceptions = decisions, evaluatedAt = reviewedAt) {
    const digest = `sha256:${"a".repeat(64)}`;
    const image = { digest, reference: `registry.example/runtime@${digest}`, sizeBytes: 42 };
    const hashes = { grype: "b".repeat(64), trivy: "c".repeat(64) };
    const input: EvaluateVulnerabilityPolicyInput = {
      evaluatedAt,
      manifest: {
        version: 1, sourceSha: "d".repeat(40), dockerfileSha256: digest,
        baseImages: [{ role: "runtime", identity: `registry.example/base@${digest}` }],
        architecture, image, tools: { grype: "synthetic", trivy: "synthetic" },
        databases: [{ name: "grype", identity: "synthetic", version: "1" }], capturedAt: reviewedAt,
      },
      databaseIdentity: {
        version: 1, databases: {
          grype: { provider: "anchore", schemaVersion: "v6", path: "/tmp/grype.db", sha256: hashes.grype },
          trivy: { provider: "aquasecurity", schemaVersion: "2", path: "/tmp/trivy.db", sha256: hashes.trivy },
        },
      },
      policy: { version: 1, binding: { image: { digest, reference: image.reference }, architecture, databases: hashes }, exceptions },
      grype: { matches: rows.filter(row => row[0] === "grype").map(([, id, name, version, severity, fixed]) => ({
        artifact: { name, version },
        vulnerability: { id, severity, fix: { state: fixed ? "fixed" : "not-fixed", versions: fixed ? [fixed] : [] } },
      })) },
      trivy: { Results: [{ Vulnerabilities: rows.filter(row => row[0] === "trivy").map(([, id, name, version, severity, fixed]) => ({
        VulnerabilityID: id, PkgName: name, InstalledVersion: version, Severity: severity.toUpperCase(), FixedVersion: fixed,
      })) }] },
    };
    return evaluateVulnerabilityPolicy(input);
  }

  test(`${architecture}: accepts only the exact bootstrap scanner addition before original expiry`, () => {
    const bootstrap = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/glibc-exceptions-before-december-review.json"), "utf8")).bootstrap as VulnerabilityPolicyExceptionSourceV1;
    const rows: Finding[] = bootstrap.exceptions.map(entry => [
      "scanner" in entry ? entry.scanner : "grype", entry.advisoryId,
      entry.packageName, entry.installedVersion, entry.severity, "",
    ]);
    expect(bootstrap.exceptions).toHaveLength(3);
    expect(rows.filter(row => row[0] === "trivy")).toEqual([
      ["trivy", "CVE-2026-146838", "libc6", "2.41-12+deb13u6", "high", ""],
    ]);
    expect(replay(rows, bootstrap.exceptions).passed).toBe(true);
    expect(replay(rows, bootstrap.exceptions).warnings).toEqual([]);
    expect(replay(rows, bootstrap.exceptions, "2026-12-30T00:00:00Z").failures).toHaveLength(3);
    const available = rows.map(([scanner, id, pkg, version, severity]) =>
      [scanner, id, pkg, version, severity, "supported-fix"] as const);
    expect(replay(available, bootstrap.exceptions).failures.filter(f => f.code === "fixable-high-critical")).toHaveLength(3);
  });
  test(`${architecture}: reproduces all blockers and admits only the unfixed Debian findings`, () => {
    expect(replay(findings, []).failures).toHaveLength(28);
    expect(replay(findings).failures).toHaveLength(20);
    expect(replay(findings).failures.filter(f => f.code === "fixable-high-critical")).toHaveLength(10);
    // Only the fresh native image qualification can prove the parser update
    // actually removed its findings. Here we replay the residual Debian set.
    const residual = replay(debian);
    expect(residual.passed).toBe(true);
    expect(residual.warnings).toEqual([]);
    expect(residual.exceptions.every(entry => entry.used)).toBe(true);
    expect(replay(debian, decisions, expiresAt).failures.every(f => f.code === "expired-exception")).toBe(true);
    expect(replay(debian, decisions, expiresAt).failures).toHaveLength(8);
    const fixed = debian.map(([scanner, id, pkg, version, severity]) =>
      [scanner, id, pkg, version, severity, "supported-fix"] as const);
    expect(replay(fixed).failures.filter(f => f.code === "fixable-high-critical")).toHaveLength(8);
    const changed = debian.map(([scanner, id, pkg, , severity, fixed]) =>
      [scanner, id, pkg, "other-version", severity, fixed] as const);
    expect(replay(changed).failures.filter(f => f.code === "unmatched-high-critical")).toHaveLength(8);
  });
}
