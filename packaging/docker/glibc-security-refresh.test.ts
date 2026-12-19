import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateVulnerabilityPolicy, type EvaluateVulnerabilityPolicyInput, type VulnerabilityPolicyExceptionV1 } from "./vulnerability-policy.ts";

const read = (file: string) => JSON.parse(readFileSync(join(import.meta.dir, file), "utf8"));
const fixed = new Set(["CVE-2026-19499", "CVE-2026-5435"]);
const glibc = (entry: { packageName: string }) => ["libc6", "libc-bin"].includes(entry.packageName);
const previousVersion = "2.41-12+deb13u5";
const version = "2.41-12+deb13u6";
// Later Kerberos retirement is covered by kerberos-security-refresh.test.ts.
const retiredKerberos = (entry: { installedVersion: string }) => entry.installedVersion === "1.21.3-5+deb13u1";
const retiredLibxml = (entry: VulnerabilityPolicyExceptionV1) => entry.advisoryId === "CVE-2026-86139"
  && entry.packageName === "libxml2" && entry.installedVersion === "2.12.7+dfsg+really2.9.14-2.1+deb13u3"
  && entry.severity === "high";
const identity = ({ reviewedAt: _reviewedAt, expiresAt: _expiresAt, rationale: _rationale, ...exact }: VulnerabilityPolicyExceptionV1) => exact;

test("both image contracts require the supported glibc refresh", () => {
  const bootstrap = readFileSync(join(import.meta.dir, "Dockerfile.bootstrap"), "utf8");
  expect(bootstrap).toContain(`apt-get download libc6=${version}`);
  expect(bootstrap).not.toContain(`apt-get download libc6=${previousVersion}`);
  const floors = readFileSync(join(import.meta.dir, "server-security-package-floors.txt"), "utf8");
  for (const name of ["libc6", "libc-bin"]) expect(floors.split("\n")).toContain(`${name} ${version}`);
});

for (const kind of ["server", "bootstrap"] as const) {
  const before = read(`fixtures/${kind}-vulnerability-exceptions-2026-11-22-before-glibc.json`);
  const current = read(kind === "server" ? "server-vulnerability-exceptions.input.json" : "bootstrap-vulnerability-policy.input.json");
  const prior = read(`fixtures/${kind}-vulnerability-exceptions-2026-12-09-before-glibc.json`);
  const residual = prior.exceptions.filter(glibc);
  test(`${kind}: the December glibc update retires the fixed decisions and preserves independent decisions`, () => {
    expect(current.exceptions.filter((entry: VulnerabilityPolicyExceptionV1) =>
      glibc(entry) && (fixed.has(entry.advisoryId) || ["CVE-2026-84243", "CVE-2026-136270"].includes(entry.advisoryId))
    )).toEqual([]);
    expect(current.exceptions.filter((entry: VulnerabilityPolicyExceptionV1) =>
      glibc(entry) && entry.installedVersion === previousVersion
    )).toEqual([]);
    expect(current.exceptions.filter((entry: VulnerabilityPolicyExceptionV1) =>
      !glibc(entry) && entry.reviewedAt <= "2026-12-12T00:00:00Z"
        && !(kind === "server" && entry.advisoryId === "CVE-2026-148636")
    ))
      .toEqual(prior.exceptions.filter((entry: VulnerabilityPolicyExceptionV1) => !glibc(entry))
        .map((entry: VulnerabilityPolicyExceptionV1) => entry.expiresAt === "2026-12-25T00:00:00Z"
          ? { ...entry, reviewedAt: "2026-12-12T00:00:00Z", expiresAt: "2027-01-02T00:00:00Z" }
          : entry));
  });

  // The November change predates the seven short-lived December 4 additions.
  const november = prior.exceptions.filter((entry: VulnerabilityPolicyExceptionV1) => entry.reviewedAt < "2026-12-04");
  test(`${kind}: the November refresh retired fixed tuples and preserved unrelated exception identities`, () => {
    expect(november.filter((entry: any) => fixed.has(entry.advisoryId) && glibc(entry))).toEqual([]);
    const unrelated = (entry: VulnerabilityPolicyExceptionV1) => !glibc(entry) && !retiredKerberos(entry) && !retiredLibxml(entry);
    expect(november.filter(unrelated).map(identity)).toEqual(before.exceptions.filter(unrelated).map(identity));
    expect(november.filter(retiredLibxml)).toEqual([]);
    expect(before.exceptions.length - november.length).toBe((kind === "server" ? 4 : 2)
      + before.exceptions.filter(retiredKerberos).length + before.exceptions.filter(retiredLibxml).length);
    expect(residual).toHaveLength(kind === "server" ? 2 : 1);
    for (const entry of residual) {
      const old = before.exceptions.find((item: any) => item.advisoryId === entry.advisoryId && item.packageName === entry.packageName);
      expect(entry.advisoryId).toBe("CVE-2026-84243");
      expect(entry.installedVersion).toBe(previousVersion);
      expect(identity(entry)).toEqual({ ...identity(old), installedVersion: previousVersion });
      expect(entry.rationale).toContain("https://security-tracker.debian.org/tracker/CVE-2026-84243");
      expect(entry.rationale).toContain("03067f3c5e39aec5ec250a44bc1b395a1afd45e8");
    }
  });
  for (const architecture of ["linux/amd64", "linux/arm64"] as const) {
    const digest = `sha256:${"a".repeat(64)}`;
    const image = { digest, reference: `registry.example/runtime@${digest}`, sizeBytes: 42 };
    const input: EvaluateVulnerabilityPolicyInput = {
      policy: { version: 1, binding: { image: { digest, reference: image.reference }, architecture, databases: { grype: "b".repeat(64), trivy: "c".repeat(64) } }, exceptions: residual },
      manifest: { version: 1, sourceSha: "d".repeat(40), dockerfileSha256: digest, baseImages: [{ role: "runtime", identity: `registry.example/base@${digest}` }], architecture, image, tools: { grype: "synthetic", trivy: "synthetic" }, databases: [{ name: "grype", identity: "synthetic", version: "1" }], capturedAt: "2026-12-08T07:57:06Z" },
      databaseIdentity: { version: 1, databases: { grype: { provider: "anchore", schemaVersion: "v6", path: "/tmp/grype.db", sha256: "b".repeat(64) }, trivy: { provider: "aquasecurity", schemaVersion: "2", path: "/tmp/trivy.db", sha256: "c".repeat(64) } } },
      grype: { matches: residual.map((entry: any) => ({ vulnerability: { id: entry.advisoryId, severity: entry.severity, fix: { versions: [], state: "not-fixed" } }, artifact: { name: entry.packageName, version: entry.installedVersion } })) },
      trivy: { Results: [] }, evaluatedAt: "2026-12-08T07:57:06Z",
    };
    test(`${kind} ${architecture}: exact residual passes; old version, available fix and expiry fail`, () => {
      const result = evaluateVulnerabilityPolicy(input);
      expect(result.passed).toBe(true);
      expect(result.warnings).toEqual([]);
      const old = structuredClone(input);
      for (const match of (old.grype as any).matches) match.artifact.version = "2.41-12+deb13u4";
      expect(evaluateVulnerabilityPolicy(old).passed).toBe(false);
      const patched = structuredClone(input);
      for (const match of (patched.grype as any).matches) match.vulnerability.fix = { versions: ["synthetic-supported-fix"], state: "fixed" };
      expect(evaluateVulnerabilityPolicy(patched).failures.some((failure) => failure.code === "fixable-high-critical")).toBe(true);
      expect(evaluateVulnerabilityPolicy({ ...input, evaluatedAt: residual[0].expiresAt }).passed).toBe(false);
    });
  }
}
