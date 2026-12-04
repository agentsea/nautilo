import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const repositoryRoot = join(import.meta.dir, "../../..");
const patchedVersion = "8.23.0";
const readJson = async <T,>(path: string): Promise<T> => JSON.parse(
  await readFile(join(repositoryRoot, path), "utf8"),
) as T;

describe("production WebSocket security floor", () => {
  test("pins server and Relay transports to the supported patched release", async () => {
    for (const workspace of ["packages/server", "packages/relay"]) {
      const source = await readJson<{ dependencies: Record<string, string> }>(`${workspace}/package.json`);
      const projected = await readJson<{ dependencies: Record<string, string> }>(`packaging/docker/runtime-install/${workspace}/package.json`);
      expect(source.dependencies.ws).toBe(patchedVersion);
      expect(projected.dependencies.ws).toBe(patchedVersion);
    }
  });

  test("keeps all frozen production resolutions, including nested clients, patched", async () => {
    const policy = await readJson<{ runtimeOnlyOverrides: Record<string, string> }>("packaging/docker/runtime-install-policy.json");
    const manifest = await readJson<{ overrides: Record<string, string> }>("packaging/docker/runtime-install/package.json");
    const lock = Bun.JSONC.parse(await readFile(
      join(repositoryRoot, "packaging/docker/runtime-install/bun.lock"), "utf8",
    )) as { overrides: Record<string, string>; packages: Record<string, unknown[]> };
    expect(policy.runtimeOnlyOverrides.ws).toBe(patchedVersion);
    expect(manifest.overrides.ws).toBe(patchedVersion);
    expect(lock.overrides.ws).toBe(patchedVersion);
    const resolutions = Object.values(lock.packages)
      .map(entry => entry[0])
      .filter((entry): entry is string => typeof entry === "string" && entry.startsWith("ws@"));
    expect(resolutions.length).toBeGreaterThan(0);
    expect(new Set(resolutions)).toEqual(new Set([`ws@${patchedVersion}`]));
  });
});
