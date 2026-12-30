import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHROMIUM_VENDOR_MANIFEST } from "./chromium-vendor.ts";
import {
  evaluateVulnerabilityPolicy,
  type EvaluateVulnerabilityPolicyInput,
  type VulnerabilityPolicyExceptionSourceV1,
} from "./vulnerability-policy.ts";

// Exact scanner tuples reported by both native builds. No scanner metadata,
// severity, or fixed-version claim is substituted in this policy replay.
const findings = [
  ["grype","CVE-2026-119586","libsqlite3-0","3.46.1-7+deb13u2","high",""],
  ["grype","CVE-2026-137717","libgssapi-krb5-2","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-137717","libk5crypto3","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-137717","libkrb5-3","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-137717","libkrb5support0","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-144713","libgssapi-krb5-2","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-144713","libk5crypto3","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-144713","libkrb5-3","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-144713","libkrb5support0","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-144714","libgssapi-krb5-2","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-144714","libk5crypto3","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-144714","libkrb5-3","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-144714","libkrb5support0","1.21.3-5+deb13u2","high",""],
  ["grype","CVE-2026-151128","perl-base","5.40.1-6+deb13u1","critical",""],
  ["grype","CVE-2026-151129","perl-base","5.40.1-6+deb13u1","critical",""],
  ["grype","CVE-2026-153097","google-chrome","159.0.8154.59","high","159.0.8154.107"],
  ["grype","CVE-2026-153100","google-chrome","159.0.8154.59","critical","159.0.8154.107"],
  ["grype","CVE-2026-153102","google-chrome","159.0.8154.59","critical","159.0.8154.107"],
  ["grype","CVE-2026-153105","google-chrome","159.0.8154.59","critical","159.0.8154.107"],
  ["grype","CVE-2026-153108","google-chrome","159.0.8154.59","high","159.0.8154.107"],
  ["grype","CVE-2026-153115","google-chrome","159.0.8154.59","critical","159.0.8154.107"],
  ["grype","CVE-2026-153117","google-chrome","159.0.8154.59","critical","159.0.8154.107"],
  ["grype","CVE-2026-154739","libsqlite3-0","3.46.1-7+deb13u2","high",""],
  ["grype","CVE-2026-154740","libsqlite3-0","3.46.1-7+deb13u2","high",""],
  ["trivy","CVE-2026-119586","libsqlite3-0","3.46.1-7+deb13u2","high",""],
  ["trivy","CVE-2026-137717","libgssapi-krb5-2","1.21.3-5+deb13u2","high",""],
  ["trivy","CVE-2026-137717","libk5crypto3","1.21.3-5+deb13u2","high",""],
  ["trivy","CVE-2026-137717","libkrb5-3","1.21.3-5+deb13u2","high",""],
  ["trivy","CVE-2026-137717","libkrb5support0","1.21.3-5+deb13u2","high",""],
  ["trivy","CVE-2026-154739","libsqlite3-0","3.46.1-7+deb13u2","high",""],
  ["trivy","CVE-2026-154740","libsqlite3-0","3.46.1-7+deb13u2","high",""],
  ["trivy","CVE-2026-91094","dpkg","1.22.22","high",""],
] as const;
type Finding = readonly [scanner: "grype" | "trivy", id: string, pkg: string, version: string, severity: string, fixed: string];
const source = JSON.parse(readFileSync(join(import.meta.dir, "server-vulnerability-exceptions.input.json"), "utf8")) as VulnerabilityPolicyExceptionSourceV1;
const reviewedAt = "2026-12-19T00:00:00Z";
const expiresAt = "2027-01-02T00:00:00Z";
const decisions = source.exceptions.filter(entry => entry.reviewedAt === reviewedAt);
const browser = findings.filter(row => row[2] === "google-chrome");
const debian = findings.filter(row => row[2] !== "google-chrome");

test("pins the vendor's supported Chrome update and does not except Chrome findings", () => {
  expect(CHROMIUM_VENDOR_MANIFEST.version).toBe("159.0.8154.112");
  expect(browser).toHaveLength(7);
  expect(source.exceptions.some(entry => entry.packageName === "google-chrome")).toBe(false);
  expect(debian).toHaveLength(25);
  expect(decisions).toHaveLength(18);
  expect(decisions.every(entry => entry.expiresAt === expiresAt && entry.unavailableFix === undefined)).toBe(true);
  expect(decisions.flatMap(entry => ("observedBy" in entry ? entry.observedBy : [entry.scanner]).map(scanner =>
    [scanner, entry.advisoryId, entry.packageName, entry.installedVersion, entry.severity, ""])).sort()).toEqual([...debian].sort());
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

  test(`${architecture}: reproduces all blockers and admits only the unfixed Debian findings`, () => {
    expect(replay(findings, []).failures).toHaveLength(39);
    expect(replay(findings).failures).toHaveLength(14);
    expect(replay(findings).failures.filter(f => f.code === "fixable-high-critical")).toHaveLength(7);
    // Only the fresh native image qualification can prove the browser update
    // actually removed its findings. Here we replay the residual Debian set.
    const residual = replay(debian);
    expect(residual.passed).toBe(true);
    expect(residual.warnings).toEqual([]);
    expect(residual.exceptions.every(entry => entry.used)).toBe(true);
    expect(replay(debian, decisions, expiresAt).failures.every(f => f.code === "expired-exception")).toBe(true);
    expect(replay(debian, decisions, expiresAt).failures).toHaveLength(18);
    const fixed = debian.map(([scanner, id, pkg, version, severity]) =>
      [scanner, id, pkg, version, severity, "supported-fix"] as const);
    expect(replay(fixed).failures.filter(f => f.code === "fixable-high-critical")).toHaveLength(25);
    const changed = debian.map(([scanner, id, pkg, , severity, fixed]) =>
      [scanner, id, pkg, "other-version", severity, fixed] as const);
    expect(replay(changed).failures.filter(f => f.code === "unmatched-high-critical")).toHaveLength(25);
  });
}
