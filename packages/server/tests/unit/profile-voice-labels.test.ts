import { describe, expect, test } from "bun:test";

import { canonicalizeProfileVoices } from "../../src/routes/profile";

describe("profile voice label projection", () => {
  test("preserves the empty voice-map contract for legacy or minimal profiles", () => {
    expect(canonicalizeProfileVoices(undefined)).toEqual({});
  });

  test("projects Jade for Jessica by ID only, in any slot", () => {
    const old = { voiceId: "cgSgspJ2msm6clMCkdW9", voiceName: "Alias" };
    const custom = { voiceId: "custom", voiceName: "Jessica" };
    const jade = { voiceId: "g7LVvkPWALzPxOQbF6OE", voiceName: "Jade" };
    expect(canonicalizeProfileVoices({ default: old, "en-GB": old, fr: custom }))
      .toEqual({ default: jade, "en-GB": jade, fr: custom });
  });

  test("replaces stale provider aliases for curated voice ids", () => {
    expect(canonicalizeProfileVoices({
      default: {
        voiceId: "JSWO6cw2AyFE324d5kEr",
        voiceName: "stale provider alias",
      },
      es: {
        voiceId: "custom-voice",
        voiceName: "Mi voz",
      },
    })).toEqual({
      default: {
        voiceId: "JSWO6cw2AyFE324d5kEr",
        voiceName: "Carolyn",
      },
      es: {
        voiceId: "custom-voice",
        voiceName: "Mi voz",
      },
    });
  });
});
