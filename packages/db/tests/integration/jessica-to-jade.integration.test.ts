import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Single-user PostgreSQL needs no server, network or Nautilo instance. Run with
// PostgreSQL's bin directory on PATH. The migration targets public.profiles.
test.skipIf(!Bun.which("initdb") || !Bun.which("postgres") || process.getuid?.() === 0)(
  "migrates Jessica by ID across slots and legacy columns exactly once",
  () => {
    const data = mkdtempSync(join(tmpdir(), "nautilo-voice-migration-"));
    try {
      execFileSync("initdb", ["-D", data, "--no-sync", "--locale=C", "--encoding=UTF8", "-A", "trust"]);
      const migration = readFileSync(join(import.meta.dir, "../../src/migrations/0436_jessica_to_jade.sql"), "utf8");
      const old = { voiceId: "cgSgspJ2msm6clMCkdW9", voiceName: "Alias" };
      const jade = { voiceId: "g7LVvkPWALzPxOQbF6OE", voiceName: "Jade" };
      const custom = { voiceId: "custom", voiceName: "Jessica" };
      const cases = [
        { before: { default: old, en: old, es: custom }, after: { default: jade, en: jade, es: custom } },
        { before: { default: custom, "en-GB": { ...old, extra: true } },
          after: { default: custom, "en-GB": { ...jade, extra: true } }, legacy: custom },
        { before: {}, after: { default: jade }, legacy: old },
        { before: { default: custom }, after: { default: custom }, legacy: old },
        { before: { default: custom }, after: { default: custom }, legacy: custom, unchanged: true },
        { before: {}, after: {}, unchanged: true },
      ];
      const rows = cases.map(({ before, after, legacy, unchanged }) => {
        const expected = legacy === old ? jade : legacy;
        return `('${JSON.stringify(before)}', '${JSON.stringify(after)}',
          '${legacy?.voiceId ?? ""}', '${legacy?.voiceName ?? ""}',
          '${expected?.voiceId ?? ""}', '${expected?.voiceName ?? ""}', ${!!unchanged})`;
      });
      const input = `CREATE TABLE profiles (
        voices jsonb, expected jsonb, voice_id text, voice_name text, expected_id text,
        expected_name text, unchanged boolean, updated_at timestamptz DEFAULT 'epoch'
      );

INSERT INTO profiles (voices,expected,voice_id,voice_name,expected_id,expected_name,unchanged)
VALUES ${rows.join(",\n")};

${migration}

SELECT count(*) AS first_pass FROM profiles WHERE voices = expected AND voice_id = expected_id
  AND voice_name = expected_name AND (updated_at = 'epoch') = unchanged;

UPDATE profiles SET updated_at = 'epoch';

${migration}

SELECT count(*) AS second_pass FROM profiles WHERE updated_at = 'epoch';

`;
      const output = execFileSync("postgres", ["--single", "-D", data, "-j", "-c", "exit_on_error=on", "postgres"],
        { input, encoding: "utf8" });
      expect(output).toContain(`first_pass = "${cases.length}"`);
      expect(output).toContain(`second_pass = "${cases.length}"`);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  },
);
