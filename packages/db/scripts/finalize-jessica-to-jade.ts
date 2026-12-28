import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Freeze provider IDs at migration time, independent of future catalog revisions.
const migration = `-- Replace only the retiring ElevenLabs ID, including aliases and language slots.
-- Keep the canonical default when the old single-voice columns are stale.
UPDATE public.profiles AS p
SET voices = CASE WHEN jsonb_typeof(p.voices) = 'object' THEN
      p.voices || COALESCE((
        SELECT jsonb_object_agg(slot, ref || '{"voiceId":"g7LVvkPWALzPxOQbF6OE","voiceName":"Jade"}'::jsonb)
        FROM jsonb_each(p.voices) AS v(slot, ref)
        WHERE ref->>'voiceId' = 'cgSgspJ2msm6clMCkdW9'
      ), '{}'::jsonb)
      || CASE WHEN p.voice_id = 'cgSgspJ2msm6clMCkdW9' AND NOT (p.voices ? 'default')
           THEN '{"default":{"voiceId":"g7LVvkPWALzPxOQbF6OE","voiceName":"Jade"}}'::jsonb
           ELSE '{}'::jsonb END
    ELSE p.voices END,
    voice_id = CASE WHEN p.voice_id = 'cgSgspJ2msm6clMCkdW9' THEN 'g7LVvkPWALzPxOQbF6OE' ELSE p.voice_id END,
    voice_name = CASE WHEN p.voice_id = 'cgSgspJ2msm6clMCkdW9' THEN 'Jade' ELSE p.voice_name END,
    updated_at = now()
WHERE p.voice_id = 'cgSgspJ2msm6clMCkdW9'
   OR p.voices @? 'strict $.*.voiceId ? (@ == "cgSgspJ2msm6clMCkdW9")';
`;

if (import.meta.main) {
  const dir = resolve(import.meta.dir, "../src/migrations");
  const journal = JSON.parse(readFileSync(resolve(dir, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  const tag = journal.entries.find(entry => /^\d+_jessica_to_jade$/u.test(entry.tag))?.tag;
  if (!tag) throw new Error("Generate the jessica_to_jade custom migration first");
  const path = resolve(dir, tag + ".sql");
  const source = readFileSync(path, "utf8");
  if (source !== migration) {
    if (source.trim() !== "-- Custom SQL migration file, put your code below! --") {
      throw new Error("Expected an empty jessica_to_jade migration");
    }
    writeFileSync(path, migration);
  }
}
