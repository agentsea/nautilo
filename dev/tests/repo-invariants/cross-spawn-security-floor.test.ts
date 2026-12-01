import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const repositoryRoot = join(import.meta.dir, "../../..");
const auditedVersion = "7.1.0";
const installRoots = [
  "",
  "dev/tools/electron-debug",
  "dev/tools/nautilo-db",
  "dev/tools/nautilo-server-logs",
  "dev/tools/security-smoke",
  "packaging/docker/runtime-install",
] as const;

describe("cross-spawn security floor", () => {
  test("pins every active install root and frozen resolution to the patched release", async () => {
    for (const root of installRoots) {
      const manifest = JSON.parse(
        await readFile(join(repositoryRoot, root, "package.json"), "utf8"),
      ) as { overrides?: Record<string, string> };
      expect(manifest.overrides?.["cross-spawn"]).toBe(auditedVersion);
      const lock = Bun.JSONC.parse(
        await readFile(join(repositoryRoot, root, "bun.lock"), "utf8"),
      ) as { overrides?: Record<string, string>; packages: Record<string, unknown[]> };
      expect(lock.overrides?.["cross-spawn"]).toBe(auditedVersion);
      const resolutions = Object.values(lock.packages)
        .map((entry) => entry[0])
        .filter((entry): entry is string => typeof entry === "string" && entry.startsWith("cross-spawn@"));
      expect(resolutions.length).toBeGreaterThan(0);
      expect(new Set(resolutions)).toEqual(new Set([`cross-spawn@${auditedVersion}`]));
    }
  });

  test("retains the upstream lockfile as historical provenance rather than an install target", async () => {
    const provenance = await readFile(
      join(repositoryRoot, "packages/lattice-crypto/provenance/lattice-lab-bun.lock"),
      "utf8",
    );
    expect(provenance).toContain('"cross-spawn@7.0.6"');
  });
});
