import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  ensurePrivateDirectorySync,
  isPrivateFilesystemPath,
  writePrivateFileExclusiveSync,
} from "@nautilo/config/private-filesystem";

import type { ComposeDriverProfile } from "@nautilo/compose-driver";
import { localInstanceRootDir } from "@nautilo/compose-driver";

import {
  bootstrapTokenPath,
  readBootstrapToken,
} from "../../src/lib/bootstrap-tokens.ts";
import { ensureBootstrapToken } from "../../src/lib/compose-driver-factory.ts";

let fakeHome: string;

const remoteProfile: ComposeDriverProfile = {
  name: "do-droplet-1",
  transport: "remote",
  lifecycle: "compose",
  instance_id: "prod",
  from_source: true,
  ssh: { host: "1.2.3.4", user: "root" },
};

const localProfile: ComposeDriverProfile = {
  name: "local-compose",
  transport: "local",
  lifecycle: "compose",
  instance_id: "local-compose",
  from_source: true,
};

beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), "nautilo-ebt-"));
});

afterEach(() => {
  try {
    rmSync(fakeHome, { recursive: true, force: true });
  } catch {
    /* noop */
  }
});

describe("ensureBootstrapToken", () => {
  test("uses an explicit canonical instance.env and preserves its compatibility symlink", () => {
    const instanceRoot = localInstanceRootDir(fakeHome, localProfile.instance_id);
    const runtimeConfigDir = join(instanceRoot, "runtime-config");
    const canonicalEnvPath = join(runtimeConfigDir, "instance.env");
    const compatibilityEnvPath = join(instanceRoot, "instance.env");
    const originalLines = [
      "LOGTO_ENDPOINT=http://localhost:3301",
      "LOGTO_DB_PASSWORD=fixture-logto-password",
      "LOGTO_M2M_APP_ID=fixture-m2m-app",
    ];
    ensurePrivateDirectorySync(runtimeConfigDir);
    writePrivateFileExclusiveSync(
      canonicalEnvPath,
      Buffer.from(`${originalLines.join("\n")}\n`, "utf8"),
    );
    if (process.platform !== "win32") {
      symlinkSync("runtime-config/instance.env", compatibilityEnvPath, "file");
    }

    const first = ensureBootstrapToken(localProfile, fakeHome, canonicalEnvPath);
    const envAfterFirst = readFileSync(canonicalEnvPath, "utf8");

    for (const line of originalLines) expect(envAfterFirst).toContain(`${line}\n`);
    expect(envAfterFirst).toContain(`NAUTILO_BOOTSTRAP_TOKEN=${first}`);
    expect(envAfterFirst.match(/NAUTILO_BOOTSTRAP_TOKEN=/g)?.length).toBe(1);
    expect(readBootstrapToken(localProfile.name, { home: fakeHome })).toBe(first);
    expect(isPrivateFilesystemPath(canonicalEnvPath)).toBe(true);
    expect(lstatSync(canonicalEnvPath).isFile()).toBe(true);
    expect(lstatSync(canonicalEnvPath).isSymbolicLink()).toBe(false);
    if (process.platform !== "win32") {
      expect(lstatSync(compatibilityEnvPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(compatibilityEnvPath)).toBe("runtime-config/instance.env");
    }

    const second = ensureBootstrapToken(localProfile, fakeHome, canonicalEnvPath);
    expect(second).toBe(first);
    expect(readFileSync(canonicalEnvPath, "utf8")).toBe(envAfterFirst);
    if (process.platform !== "win32") {
      expect(lstatSync(compatibilityEnvPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(compatibilityEnvPath)).toBe("runtime-config/instance.env");
    }
  });

  test.skipIf(process.platform === "win32")(
    "rejects an explicit canonical instance.env symlink without following it",
    () => {
      const instanceRoot = localInstanceRootDir(fakeHome, localProfile.instance_id);
      const runtimeConfigDir = join(instanceRoot, "runtime-config");
      const canonicalEnvPath = join(runtimeConfigDir, "instance.env");
      const referentPath = join(runtimeConfigDir, "referent.env");
      const original = "LOGTO_DB_PASSWORD=fixture-logto-password\n";
      ensurePrivateDirectorySync(runtimeConfigDir);
      writePrivateFileExclusiveSync(referentPath, Buffer.from(original, "utf8"));
      symlinkSync("referent.env", canonicalEnvPath, "file");

      expect(() => ensureBootstrapToken(localProfile, fakeHome, canonicalEnvPath)).toThrow();
      expect(readFileSync(referentPath, "utf8")).toBe(original);
      expect(lstatSync(canonicalEnvPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(canonicalEnvPath)).toBe("referent.env");
    },
  );

  test("first call writes bootstrap-tokens file and instance.env; second call is idempotent", () => {
    const tokenPath = bootstrapTokenPath(remoteProfile.name, fakeHome);
    const envPath = join(
      localInstanceRootDir(fakeHome, remoteProfile.instance_id),
      "instance.env",
    );

    const first = ensureBootstrapToken(remoteProfile, fakeHome);
    expect(first.length).toBeGreaterThan(0);
    expect(readBootstrapToken(remoteProfile.name, { home: fakeHome })).toBe(first);
    expect(readFileSync(envPath, "utf8")).toContain(`NAUTILO_BOOTSTRAP_TOKEN=${first}`);
    expect(isPrivateFilesystemPath(tokenPath)).toBe(true);
    expect(isPrivateFilesystemPath(envPath)).toBe(true);

    const envAfterFirst = readFileSync(envPath, "utf8");
    const second = ensureBootstrapToken(remoteProfile, fakeHome);
    expect(second).toBe(first);
    expect(readFileSync(envPath, "utf8")).toBe(envAfterFirst);
    expect(
      readFileSync(envPath, "utf8").match(/NAUTILO_BOOTSTRAP_TOKEN=/g)?.length,
    ).toBe(1);
  });

  test("replaces existing NAUTILO_BOOTSTRAP_TOKEN line when bootstrap-tokens file is missing", () => {
    const instanceRoot = localInstanceRootDir(fakeHome, remoteProfile.instance_id);
    mkdirSync(instanceRoot, { recursive: true, mode: 0o700 });
    const envPath = join(instanceRoot, "instance.env");
    writeFileSync(
      envPath,
      "FOO=bar\nNAUTILO_BOOTSTRAP_TOKEN=oldvalue\nBAR=baz\n",
      { mode: 0o600 },
    );

    const token = ensureBootstrapToken(remoteProfile, fakeHome);
    expect(token).not.toBe("oldvalue");
    const body = readFileSync(envPath, "utf8");
    expect(body).toContain(`NAUTILO_BOOTSTRAP_TOKEN=${token}`);
    expect(body).not.toContain("NAUTILO_BOOTSTRAP_TOKEN=oldvalue");
    expect(body.match(/NAUTILO_BOOTSTRAP_TOKEN=/g)?.length).toBe(1);
    expect(readBootstrapToken(remoteProfile.name, { home: fakeHome })).toBe(token);
    expect(existsSync(bootstrapTokenPath(remoteProfile.name, fakeHome))).toBe(true);
  });

  test("restores instance.env after the instance root is recreated", () => {
    const first = ensureBootstrapToken(remoteProfile, fakeHome);
    const instanceRoot = localInstanceRootDir(fakeHome, remoteProfile.instance_id);
    rmSync(instanceRoot, { recursive: true, force: true });

    const second = ensureBootstrapToken(remoteProfile, fakeHome);
    const envPath = join(instanceRoot, "instance.env");

    expect(second).toBe(first);
    expect(readFileSync(envPath, "utf8")).toContain(
      `NAUTILO_BOOTSTRAP_TOKEN=${first}`,
    );
    expect(readFileSync(envPath, "utf8").match(/NAUTILO_BOOTSTRAP_TOKEN=/g)?.length).toBe(1);
    expect(isPrivateFilesystemPath(envPath)).toBe(true);
  });
});
