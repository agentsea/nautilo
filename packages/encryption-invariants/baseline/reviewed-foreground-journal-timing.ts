import type { SourceAlarmReview } from "../src/node/source-alarm-review";

export const FOREGROUND_JOURNAL_TIMING_ALARMS: readonly SourceAlarmReview[] = [
  "packages/agent/src/memory/foreground-journal.ts#log_emitter:a5aef895faeb7d41:1",
  "packages/agent/src/memory/foreground-journal.ts#log_emitter:a5aef895faeb7d41:2",
  "packages/agent/src/memory/foreground-journal.ts#log_emitter:a5aef895faeb7d41:3",
  "packages/agent/src/usage/personal-llm-attempt.ts#log_emitter:c55fc7e311d317eb:1",
  "packages/agent/src/utils/chat-model-invocation.ts#log_emitter:a5aef895faeb7d41:1",
  "packages/agent/src/utils/chat-model-invocation.ts#log_emitter:f2e50f9aa9162a1d:1",
  "packages/agent/src/utils/chat-model-invocation.ts#log_emitter:f2e50f9aa9162a1d:2",
  "packages/runtime/src/context/build-transcript-context.ts#log_emitter:a5aef895faeb7d41:1",
  "packages/runtime/src/context/build-transcript-context.ts#log_emitter:a5aef895faeb7d41:2",
  "packages/runtime/src/context/build-transcript-context.ts#log_emitter:a5aef895faeb7d41:3",
].map((locator, index) => ({
  locator,
  owner: locator.split("/").slice(0, 2).join("/"),
  closure: "reviewed_exclusion",
  exclusionId: `exclusion.foreground-journal.timing-${index + 1}`,
  reason: "These exact foreground diagnostics emit fixed phase and status labels, numeric counts and elapsed milliseconds. They omit message text, source observations, identities, access details and provider arguments.",
}));
