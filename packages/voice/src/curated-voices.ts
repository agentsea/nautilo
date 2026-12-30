/** Curated slugs → ElevenLabs voice IDs for voice setup. EN, ES, then FR/DE/JA. */
export const ELEVENLABS_CURATED_VOICE_IDS: Record<string, string> = {
  carolyn: "JSWO6cw2AyFE324d5kEr",
  jade: "g7LVvkPWALzPxOQbF6OE",
  beatriz: "gJlzF5JxsCvM5hQAoRyD",
  augustin: "kKgyAHjGAbeWHCNd7qoC",
  daniel: "wcqN36SUOZ0EhToc2OIu",
  kana: "dhGvgIx0X6G3xzSWqOye",
};

// Older templates, imports and clients can still send the retired ID after migration.
export const RETIRED_JESSICA_ID = "cgSgspJ2msm6clMCkdW9";

export const JADE_VOICE = { voiceId: ELEVENLABS_CURATED_VOICE_IDS["jade"]!, voiceName: "Jade" } as const;

export function resolveElevenLabsVoiceId(voiceId: string): string {
  return voiceId === RETIRED_JESSICA_ID ? JADE_VOICE.voiceId : voiceId;
}

export function replaceRetiredVoice(ref: { voiceId: string; voiceName: string }) {
  if (ref.voiceId !== RETIRED_JESSICA_ID) return ref;
  return { ...ref, ...JADE_VOICE };
}

/** Display name for curated slug. */
export function curatedVoiceDisplayName(slug: string): string {
  const s = slug.toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Canonical Nautilo display name for a curated ElevenLabs voice ID. */
export function curatedVoiceDisplayNameForId(voiceId: string): string | null {
  const entry = Object.entries(ELEVENLABS_CURATED_VOICE_IDS).find(
    ([, curatedVoiceId]) => curatedVoiceId === voiceId,
  );
  return entry ? curatedVoiceDisplayName(entry[0]) : null;
}
