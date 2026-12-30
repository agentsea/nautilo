import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  evaluateVulnerabilityPolicy,
  type EvaluateVulnerabilityPolicyInput,
  type VulnerabilityPolicyExceptionSourceV1,
  type VulnerabilityPolicyExceptionV1,
} from "./vulnerability-policy.ts";

const read = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, name), "utf8"));
const before = read("fixtures/glibc-exceptions-before-december-review.json") as Record<"server" | "bootstrap", VulnerabilityPolicyExceptionSourceV1>;
const selected = (entry: VulnerabilityPolicyExceptionV1) => ["CVE-2026-146837", "CVE-2026-146838"].includes(entry.advisoryId)
  && ["libc6", "libc-bin"].includes(entry.packageName) && entry.installedVersion === "2.41-12+deb13u6";
const identity = ({ reviewedAt: _reviewedAt, expiresAt: _expiresAt, rationale: _rationale, ...value }: VulnerabilityPolicyExceptionV1) => value;

for (const kind of ["server", "bootstrap"] as const) {
  const active = read(kind === "server" ? "server-vulnerability-exceptions.input.json" : "bootstrap-vulnerability-policy.input.json") as VulnerabilityPolicyExceptionSourceV1;
  const decisions = active.exceptions.filter(selected);
  test(`${kind}: December review changes only the exact residual-risk window`, () => {
    expect(decisions).toHaveLength(kind === "server" ? 4 : 3);
    expect(decisions.map(identity)).toEqual(before[kind].exceptions.map(identity));
    for (const entry of decisions) {
      expect(entry.reviewedAt).toBe("2026-12-30T00:00:00Z");
      expect(entry.expiresAt).toBe("2027-01-06T00:00:00Z");
      expect(entry.rationale).toContain(`https://security-tracker.debian.org/tracker/${entry.advisoryId}`);
      expect(entry.rationale).toContain("no supported fixed release");
      expect(entry.rationale).toContain("No automatic renewal");
      expect(entry.unavailableFix).toBeUndefined();
    }
  });
  for (const architecture of ["linux/amd64", "linux/arm64"] as const) {
    function input(exceptions = decisions): EvaluateVulnerabilityPolicyInput {
      const digest = `sha256:${"a".repeat(64)}`;
      const image = { digest, reference: `registry.example/${kind}@${digest}`, sizeBytes: 42 };
      const databases = { grype: "b".repeat(64), trivy: "c".repeat(64) };
      const scanner = (e: VulnerabilityPolicyExceptionV1) => "scanner" in e ? e.scanner : "grype";
      return {
        evaluatedAt: "2026-12-30T12:00:00Z",
        manifest: { version: 1, sourceSha: "d".repeat(40), dockerfileSha256: digest,
          baseImages: [{ role: "runtime", identity: `registry.example/base@${digest}` }],
          architecture, image, tools: { grype: "synthetic", trivy: "synthetic" },
          databases: [{ name: "grype", identity: "synthetic", version: "1" }], capturedAt: "2026-12-30T12:00:00Z" },
        databaseIdentity: { version: 1, databases: {
          grype: { provider: "anchore", schemaVersion: "v6", path: "/tmp/grype.db", sha256: databases.grype },
          trivy: { provider: "aquasecurity", schemaVersion: "2", path: "/tmp/trivy.db", sha256: databases.trivy },
        } },
        policy: { version: 1, binding: { architecture, image: { digest, reference: image.reference }, databases }, exceptions },
        grype: { matches: decisions.filter(e => scanner(e) === "grype").map(e => ({
          artifact: { name: e.packageName, version: e.installedVersion },
          vulnerability: { id: e.advisoryId, severity: e.severity, fix: { state: "not-fixed", versions: [] } },
        })) },
        trivy: { Results: [{ Vulnerabilities: decisions.filter(e => scanner(e) === "trivy").map(e => ({
          VulnerabilityID: e.advisoryId, PkgName: e.packageName, InstalledVersion: e.installedVersion,
          Severity: e.severity.toUpperCase(), FixedVersion: "",
        })) }] },
      };
    }
    test(`${kind} ${architecture}: old expiry fails; reviewed tuples pass only until the new expiry`, () => {
      const expired = evaluateVulnerabilityPolicy(input(before[kind].exceptions));
      expect(expired.failures.map(f => f.code)).toEqual(decisions.map(() => "expired-exception"));
      const current = evaluateVulnerabilityPolicy(input());
      expect(current.passed).toBe(true);
      expect(current.failures).toEqual([]);
      expect(current.warnings).toEqual([]);
      expect(current.findings).toHaveLength(decisions.length);
      expect(current.exceptions.every(e => e.used)).toBe(true);
      expect(evaluateVulnerabilityPolicy({ ...input(), evaluatedAt: "2027-01-06T00:00:00Z" }).failures.map(f => f.code))
        .toEqual(decisions.map(() => "expired-exception"));
    });
    test(`${kind} ${architecture}: fixes and altered tuples block; unused decisions remain visible`, () => {
      const fixed = input();
      for (const row of (fixed.grype as { matches: { vulnerability: { fix: { versions: string[] } } }[] }).matches) row.vulnerability.fix.versions = ["supported-fixed-version"];
      for (const row of (fixed.trivy as { Results: { Vulnerabilities: { FixedVersion: string }[] }[] }).Results[0]!.Vulnerabilities) row.FixedVersion = "supported-fixed-version";
      expect(evaluateVulnerabilityPolicy(fixed).failures.filter(f => f.code === "fixable-high-critical")).toHaveLength(decisions.length);
      const changed = input();
      for (const row of (changed.grype as { matches: { artifact: { version: string } }[] }).matches) row.artifact.version += "-changed";
      for (const row of (changed.trivy as { Results: { Vulnerabilities: { InstalledVersion: string }[] }[] }).Results[0]!.Vulnerabilities) row.InstalledVersion += "-changed";
      expect(evaluateVulnerabilityPolicy(changed).passed).toBe(false);
      const unused = evaluateVulnerabilityPolicy({ ...input(), grype: { matches: [] }, trivy: { Results: [] } });
      expect(unused.passed).toBe(kind === "server");
      expect(unused.failures.map(f => f.code)).toEqual(kind === "bootstrap" ? decisions.map(() => "unused-exception") : []);
      expect(unused.warnings.map(f => f.code)).toEqual(kind === "server" ? decisions.map(() => "unused-exception") : []);
    });
  }
}
