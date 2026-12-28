import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateVulnerabilityPolicy, type EvaluateVulnerabilityPolicyInput, type VulnerabilityPolicyExceptionSourceV1 } from "./vulnerability-policy";

type Architecture = "linux/amd64" | "linux/arm64";
type Tuple = ["grype", string, string, string, "high", string, string[]];
const read = (path: string) => JSON.parse(readFileSync(join(import.meta.dir, path), "utf8"));
const fixture = read("fixtures/server-supported-advisories-2026-12-28.json") as {
  reviewedAt: string; expiresAt: string; architectures: Architecture[];
  findings: Tuple[]; removalFloors: Record<string, string>; sources: string[];
};
const policy = read("server-vulnerability-exceptions.input.json") as VulnerabilityPolicyExceptionSourceV1;
const decisions = policy.exceptions.filter(entry => entry.reviewedAt === fixture.reviewedAt);

function replay(architecture: Architecture): EvaluateVulnerabilityPolicyInput {
  const digest = `sha256:${"a".repeat(64)}`;
  const image = { digest, reference: `registry.example/runtime@${digest}`, sizeBytes: 42 };
  const hashes = { grype: "b".repeat(64), trivy: "c".repeat(64) };
  const requirements = decisions.filter(entry => entry.unavailableFix?.architecture === architecture);
  return {
    evaluatedAt: fixture.reviewedAt,
    manifest: {
      version: 1, sourceSha: "d".repeat(40), dockerfileSha256: digest, architecture, image,
      baseImages: [{ role: "runtime", identity: `registry.example/base@${digest}` }],
      tools: { grype: "synthetic", trivy: "synthetic" },
      databases: [{ name: "grype", identity: "synthetic", version: "1" }], capturedAt: fixture.reviewedAt,
    },
    databaseIdentity: { version: 1, databases: {
      grype: { provider: "anchore", schemaVersion: "v6", path: "/tmp/grype.db", sha256: hashes.grype },
      trivy: { provider: "aquasecurity", schemaVersion: "2", path: "/tmp/trivy.db", sha256: hashes.trivy },
    } },
    policy: { version: 1, binding: { image: { digest, reference: image.reference }, architecture, databases: hashes }, exceptions: decisions },
    grype: { matches: fixture.findings.map(([, id, name, version, severity, state, versions]) => ({
      artifact: { name, version }, vulnerability: { id, severity, fix: { state, versions } },
    })) },
    trivy: { Results: [] },
    supportedPackageAvailability: {
      image, architecture, distribution: "debian:13", checkedAt: fixture.reviewedAt, verifiedBy: "apt-secure",
      signedIndexes: { trixie: "d".repeat(64), "trixie-updates": "e".repeat(64), "trixie-security": "f".repeat(64) },
      packages: requirements.map(entry => ({ packageName: entry.packageName, installedVersion: entry.installedVersion,
        availableVersion: entry.unavailableFix!.availableVersion, fixedVersion: entry.unavailableFix!.fixedVersion, fixAvailable: false })),
    },
  };
}

test("binds six exact new Grype findings to seven-day native package decisions", () => {
  expect(fixture.architectures).toEqual(["linux/amd64", "linux/arm64"]);
  expect(fixture.findings).toHaveLength(6);
  expect(decisions).toHaveLength(12);
  expect(Date.parse(fixture.expiresAt) - Date.parse(fixture.reviewedAt)).toBe(7 * 24 * 60 * 60 * 1000);
  expect(fixture.findings.every(row => row[6].length === 0)).toBe(true);
  for (const architecture of fixture.architectures) {
    const native = decisions.filter(entry => entry.unavailableFix?.architecture === architecture);
    expect(native.map(entry => ["scanner" in entry ? entry.scanner : "", entry.advisoryId, entry.packageName, entry.installedVersion, entry.severity]).sort())
      .toEqual(fixture.findings.map(row => row.slice(0, 5)).sort());
    for (const entry of native) {
      expect(entry.expiresAt).toBe(fixture.expiresAt);
      expect(entry.owner).toBe("release/security");
      expect(entry.unavailableFix).toEqual({ architecture, distribution: "debian:13",
        availableVersion: entry.installedVersion, fixedVersion: fixture.removalFloors[entry.advisoryId] });
      expect(entry.rationale).toContain(`https://security-tracker.debian.org/tracker/${entry.advisoryId}`);
      expect(entry.rationale).toContain("Do not assume the affected dependency is unreachable");
    }
  }
});

for (const architecture of fixture.architectures) {
  test(`${architecture}: only exact findings with fresh authenticated indexes pass`, () => {
    const input = replay(architecture);
    expect(evaluateVulnerabilityPolicy({ ...input, policy: { ...input.policy, exceptions: [] } }).failures).toHaveLength(6);
    const result = evaluateVulnerabilityPolicy(input);
    expect(result.passed).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.findings.map(finding => [finding.scanner, finding.advisoryId, finding.packageName, finding.installedVersion, finding.severity, finding.fixable]))
      .toEqual(fixture.findings.map(row => [...row.slice(0, 5), false]));
    expect(result.exceptions.filter(entry => entry.unavailableFix?.architecture === architecture).every(entry => entry.used)).toBe(true);
    expect(evaluateVulnerabilityPolicy({ ...input, supportedPackageAvailability: undefined }).passed).toBe(false);
    expect(evaluateVulnerabilityPolicy({ ...input, evaluatedAt: fixture.expiresAt }).failures.filter(failure => failure.code === "expired-exception")).toHaveLength(12);
  });

  test(`${architecture}: a supported patch, changed candidate or stale index remains blocking`, () => {
    for (const mutation of ["patch", "candidate", "installed", "stale", "index", "image"] as const) {
      const input = replay(architecture);
      const evidence = structuredClone(input.supportedPackageAvailability!);
      const changed = {
        ...evidence,
        ...(mutation === "stale" ? { checkedAt: "2026-12-27T00:00:00Z" } : {}),
        ...(mutation === "index" ? { signedIndexes: { ...evidence.signedIndexes, trixie: "invalid" } } : {}),
        ...(mutation === "image" ? { image: { ...evidence.image, digest: `sha256:${"e".repeat(64)}` } } : {}),
        packages: evidence.packages.map(pkg => ({ ...pkg,
          ...(mutation === "patch" ? { fixAvailable: true } : {}),
          ...(mutation === "candidate" ? { availableVersion: pkg.availableVersion + "+security1" } : {}),
          ...(mutation === "installed" ? { installedVersion: pkg.installedVersion + "+other" } : {}),
        })),
      };
      expect(evaluateVulnerabilityPolicy({ ...input, supportedPackageAvailability: changed }).passed).toBe(false);
    }
  });

  test(`${architecture}: changed scanner fixes or finding identity are not silently admitted`, () => {
    const input = replay(architecture);
    for (const field of ["id", "version", "fixed"] as const) {
      const grype = { matches: fixture.findings.map(([, id, name, version, severity, state, versions]) => ({
        artifact: { name, version: field === "version" ? "other-version" : version },
        vulnerability: { id: field === "id" ? id + "-other" : id, severity,
          fix: { state: field === "fixed" ? "fixed" : state, versions: field === "fixed" ? ["other-fix"] : versions } },
      })) };
      expect(evaluateVulnerabilityPolicy({ ...input, grype }).passed).toBe(false);
    }
  });
}
