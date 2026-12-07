import { describe, expect, test } from "bun:test";
import {
  COMPACTION_CONTRACT,
  countCodePoints,
  EXTRACTION_CONTRACT,
  planStenographerCompaction,
  projectStenographerEvidence,
  runStenographerCompaction,
  runStenographerExtraction,
  validateStenographerOutput,
  type StenographerExtractionSnapshot,
} from "../../src";

const snapshot: StenographerExtractionSnapshot = {
  priorRows: [{
    createdAt: new Date("2026-08-01T11:59:00.000Z"),
    role: "assistant",
    displayLabel: "Agent: Ada",
    text: "Postgres remains the supported database.",
  }],
  rows: [
    {
      createdAt: new Date("2026-08-01T12:00:00.000Z"),
      role: "user",
      displayLabel: "Human: Casey",
      text: "We selected Postgres for transactional consistency.",
      conversationalBoundary: true,
    },
    {
      createdAt: new Date("2026-08-01T12:00:01.000Z"),
      role: "assistant",
      displayLabel: "Agent: Ada",
      text: "I recorded the decision.",
      conversationalBoundary: false,
    },
  ],
  latestRollup: "The team is selecting durable infrastructure.",
  visibleEvents: [{
    localReference: "E1",
    kind: "open_question",
    statement: "Which database should the service use?",
    active: true,
  }],
  hasConversationalContent: true,
};

describe("shared Stenographer extraction", () => {
  test("records a rejected response after one authorized call", async () => {
    let calls = 0;
    const result = await runStenographerExtraction({
      snapshot,
      allowOutputRepair: false,
      invoke: async () => { calls++; return JSON.stringify({ operations: [] }); },
      validateProposal: () => ({ ok: false, reason: "invalid evidence" }),
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ ok: false, errorCode: "invalid_output", attempts: 1 });
  });
  test("constructs the locked prompt and returns an opaque proposal", async () => {
    const prompts: string[] = [];
    const result = await runStenographerExtraction({
      snapshot,
      invoke: (prompt) => {
        prompts.push(prompt);
        return Promise.resolve(JSON.stringify({
          operations: [{
            op: "supersede",
            eventSequence: "E1",
            kind: "decision",
            statement: "The service will use Postgres.",
            sourceMessageIds: ["M1"],
          }],
        }));
      },
    });
    expect(result).toMatchObject({
      ok: true,
      attempts: 1,
      proposal: {
        operations: [{
          eventReference: "E1",
          sourceReferences: ["M1"],
        }],
      },
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.startsWith(`${EXTRACTION_CONTRACT}\n\n`)).toBe(true);
    expect(prompts[0]).toContain("P1");
    expect(prompts[0]).toContain("M1");
    expect(prompts[0]).toContain("M2");
    expect(prompts[0]).toContain("E1 | open_question");
    expect(result).toMatchObject({
      modelExposure: {
        currentRowPositions: [0, 1],
        priorRowPositions: [0],
        latestRollupIncluded: true,
        visibleEventReferences: ["E1"],
      },
    });
  });

  test("distinguishes historical events from transition targets and keeps arbitrary diagnostics private", async () => {
    const prompts: string[] = [];
    const result = await runStenographerExtraction({
      snapshot: { ...snapshot, visibleEvents: [{
        localReference: "E73", kind: "fact", statement: "An earlier decision.", active: false,
      }] },
      invoke: async (prompt) => {
        prompts.push(prompt);
        return JSON.stringify({ operations: [] });
      },
      validateProposal: () => ({ ok: false, reason: "private adapter diagnostic" }),
    });
    expect(result).toEqual({ ok: false, errorCode: "invalid_output", attempts: 2 });
    expect(prompts[0]).toContain("E73 | fact | inactive | An earlier decision.");
    expect(prompts[1]).not.toContain("private adapter diagnostic");
  });

  test("accepts numeric event sequences only through the same source and event checks", () => {
    const context = { visibleSourceReferences: ["M1"], visibleEventReferences: [
      { localReference: "E445", active: true }, { localReference: "E446", active: false },
    ] };
    const resolve = (target: unknown, sources: unknown[] = ["M1"]) => ({
      op: "resolve", eventSequence: target, statement: "Decision reached.", sourceMessageIds: sources,
    });
    const check = (...operations: unknown[]) => validateStenographerOutput(JSON.stringify({ operations }), context);
    expect(check(resolve(445))).toEqual(check(resolve("E445")));
    expect(check(resolve("445"))).toEqual(check(resolve("E445")));
    expect(check({ ...resolve(445), op: "supersede", kind: "decision" })).toMatchObject({
      ok: true, proposal: { operations: [{ eventReference: "E445" }] },
    });
    expect(check(resolve(438))).toMatchObject({ ok: false, reason: "event_not_visible" });
    expect(check(resolve(446))).toMatchObject({ ok: false, reason: "event_not_active" });
    expect(check(resolve(445), resolve("E445"))).toMatchObject({ ok: false, reason: "event_reused" });
    expect(check(resolve(445, [1]))).toMatchObject({ ok: false, reason: "schema" });
    for (const target of [0, -1, 4.5, "0445", "445.0", "4e2", "+445", " 445", Number.MAX_SAFE_INTEGER + 1]) {
      expect(check(resolve(target))).toMatchObject({ ok: false, reason: "schema" });
    }
  });

  test("reports only rows and journal context actually disclosed by projection", () => {
    const projected = projectStenographerEvidence({
      rows: [
        {
          createdAt: new Date("2026-08-01T12:00:00.000Z"),
          role: "user",
          displayLabel: "Human: Casey",
          text: "Required boundary.",
          conversationalBoundary: true,
        },
        {
          createdAt: new Date("2026-08-01T12:00:01.000Z"),
          role: "tool",
          displayLabel: "Tool",
          text: "x".repeat(12_000),
          conversationalBoundary: false,
        },
      ],
      priorRows: [{
        createdAt: new Date("2026-08-01T11:59:00.000Z"),
        role: "assistant",
        displayLabel: "Agent: Ada",
        text: "y".repeat(12_000),
      }],
      journalContext: "Current rollup and events.",
      inputMaxCodePoints: 1_000,
    });

    expect(projected.ok).toBe(true);
    if (!projected.ok) return;
    expect(projected.visibleReferences).toEqual([{
      localReference: "M1",
      sourcePosition: 0,
    }]);
    expect(projected.modelExposure).toEqual({
      currentRowPositions: [0],
      priorRowPositions: [],
      journalContextIncluded: true,
      latestRollupIncluded: false,
      visibleEventReferences: [],
    });
    expect(projected.omittedEvidenceRowCount).toBe(1);
    expect(projected.omittedPriorContextRowCount).toBe(1);
  });

  test("is deterministic for a fixed snapshot and model response", async () => {
    const prompts: string[] = [];
    const response = JSON.stringify({
      operations: [{
        op: "append",
        kind: "decision",
        statement: "The service will use Postgres.",
        sourceMessageIds: ["M1"],
      }],
    });
    const invoke = (prompt: string) => {
      prompts.push(prompt);
      return Promise.resolve(response);
    };

    const first = await runStenographerExtraction({ snapshot, invoke });
    const second = await runStenographerExtraction({ snapshot, invoke });

    expect(second).toEqual(first);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(prompts[0]);
  });

  test("repairs once with the same signal and runtime validation reason", async () => {
    const controller = new AbortController();
    const prompts: string[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const result = await runStenographerExtraction({
      snapshot,
      signal: controller.signal,
      validateProposal: (proposal) =>
        proposal.operations[0]?.statement.includes("corrected")
          ? { ok: true }
          : { ok: false, reason: "source_cross_room" },
      invoke: (prompt, signal) => {
        prompts.push(prompt);
        signals.push(signal);
        return Promise.resolve(JSON.stringify({
          operations: [{
            op: "append",
            kind: "fact",
            statement: prompts.length === 1 ? "initial" : "corrected",
            sourceMessageIds: ["M1"],
          }],
        }));
      },
    });
    expect(result).toMatchObject({ ok: true, attempts: 2 });
    expect(prompts[1]).toContain("Failed check: source_cross_room.");
    expect(signals).toEqual([controller.signal, controller.signal]);
  });

  test("fails closed after a second invalid response", async () => {
    let calls = 0;
    const result = await runStenographerExtraction({
      snapshot,
      invoke: () => {
        calls += 1;
        return Promise.resolve("not JSON");
      },
    });
    expect(result).toEqual({
      ok: false,
      errorCode: "invalid_output",
      attempts: 2,
    });
    expect(calls).toBe(2);
  });

  test("does not call a provider for a content-empty protected snapshot", async () => {
    let calls = 0;
    const result = await runStenographerExtraction({
      snapshot: { ...snapshot, hasConversationalContent: false },
      invoke: () => {
        calls += 1;
        return Promise.resolve("unexpected");
      },
    });
    expect(result).toMatchObject({
      ok: true,
      attempts: 1,
      proposal: { operations: [] },
      modelExposure: null,
    });
    expect(calls).toBe(0);
  });

  test("propagates provider failures", async () => {
    const failure = new Error("provider unavailable");
    let caught: unknown;
    try {
      await runStenographerExtraction({
        snapshot,
        invoke: () => Promise.reject(failure),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
  });

  test("bounds an oversized rebuild journal and rejects omitted event references", async () => {
    const visibleEvents = Array.from({ length: 368 }, (_, index) => ({
      localReference: `E${index + 1}`,
      kind: "fact",
      statement: `journal event ${index + 1}: ${"x".repeat(190)}`,
      active: true,
    }));
    const oversizedSnapshot: StenographerExtractionSnapshot = {
      priorRows: Array.from({ length: 10 }, (_, index) => ({
        createdAt: new Date(`2026-08-01T11:${String(index).padStart(2, "0")}:00.000Z`),
        role: "assistant",
        displayLabel: "Agent: Ada",
        text: `prior context ${index}`,
      })),
      rows: [{
        createdAt: new Date("2026-08-01T12:00:00.000Z"),
        role: "user",
        displayLabel: "Human: Casey",
        text: "A new fact that must advance the rebuild range.",
        conversationalBoundary: true,
      }],
      latestRollup: "Current cumulative state.",
      visibleEvents,
      hasConversationalContent: true,
    };
    const prompts: string[] = [];
    const result = await runStenographerExtraction({
      snapshot: oversizedSnapshot,
      invoke: (prompt) => {
        prompts.push(prompt);
        return Promise.resolve(JSON.stringify({
          operations: prompts.length === 1
            ? [{
                op: "resolve",
                eventSequence: "E1",
                statement: "Attempt to target omitted context.",
                sourceMessageIds: ["M1"],
              }]
            : [],
        }));
      },
    });

    expect(result).toMatchObject({ ok: true, attempts: 2 });
    if (!result.ok) return;
    expect(result.inputCodePoints).toBeLessThanOrEqual(80_000);
    expect(countCodePoints(prompts[0]!)).toBeLessThanOrEqual(80_000);
    expect(countCodePoints(prompts[1]!)).toBeLessThanOrEqual(80_000);
    expect(prompts[0]).not.toMatch(/\bE1\b/);
    expect(prompts[1]).toContain("Failed check: event_not_visible.");
    expect(prompts[0]).toContain("E368 | fact |");
    expect(result.modelExposure?.visibleEventReferences).not.toContain("E1");
    expect(result.modelExposure?.visibleEventReferences).toContain("E368");
  });
});

describe("shared Stenographer compaction", () => {
  test("repairs an oversized rollup using its code-point count and the original evidence", async () => {
    const evidence = "[Older effective events to absorb, oldest first]\nE1 | fact | fixture";
    const oversized = JSON.stringify({ content: "🪐".repeat(19_455) });
    const prompts: string[] = [];
    const result = await runStenographerCompaction({
      prompt: evidence,
      invoke: async prompt => {
        prompts.push(prompt);
        return prompts.length === 1 ? oversized : '{"content":"Concise supported fact."}';
      },
    });
    expect(result).toMatchObject({ ok: true, attempts: 2, content: "Concise supported fact." });
    expect(prompts[1]).toContain("19455 Unicode code points");
    expect(prompts[1]).toContain("6000");
    expect(prompts[1]).toContain("400 to 600 words");
    expect(prompts[1]).toContain("ten topic groups");
    expect(prompts[1]!.endsWith(evidence)).toBe(true);
    expect(prompts[1]).not.toContain("🪐");
  });

  test.each([true, false])("rejects an oversized rollup without truncation when repair is %s", async repair => {
    let calls = 0;
    const result = await runStenographerCompaction({
      prompt: "fixture", allowOutputRepair: repair,
      invoke: async () => { calls++; return JSON.stringify({ content: "🪐".repeat(12_001) }); },
    });
    expect(calls).toBe(repair ? 2 : 1);
    expect(result).toEqual({ ok: false, errorCode: "invalid_output", attempts: repair ? 2 : 1 });
  });

  test("records malformed output without requesting a second call", async () => {
    let calls = 0;
    const result = await runStenographerCompaction({
      prompt: "fixture",
      allowOutputRepair: false,
      invoke: async () => { calls++; return "malformed"; },
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ ok: false, errorCode: "invalid_output", attempts: 1 });
  });
  test("uses the locked prompt, repairs once, and propagates cancellation", async () => {
    const controller = new AbortController();
    const prompts: string[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const result = await runStenographerCompaction({
      prompt: "[Older effective events to absorb, oldest first]\nE1 | fact | x",
      signal: controller.signal,
      invoke: (prompt, signal) => {
        prompts.push(prompt);
        signals.push(signal);
        return Promise.resolve(
          prompts.length === 1 ? "invalid" : '{"content":"Supported state."}',
        );
      },
    });
    expect(result).toEqual({
      ok: true,
      content: "Supported state.",
      attempts: 2,
      modelExposure: null,
    });
    expect(prompts[0]!.startsWith(`${COMPACTION_CONTRACT}\n\n`)).toBe(true);
    expect(signals).toEqual([controller.signal, controller.signal]);
  });

  test("returns the exact prior rollup, absorbed events, and visible tail", async () => {
    const events = Array.from({ length: 52 }, (_, index) => ({
      sequence: index + 11,
      kind: "fact" as const,
      statement: `event ${index + 11}`,
      status: "active" as const,
    }));
    const planned = planStenographerCompaction({
      events,
      rollups: [{ throughEventSequence: 10, content: "prior state" }],
      forceDue: true,
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok || !planned.plan) return;
    expect(planned.plan.modelExposure).toEqual({
      previousRollupThroughEventSequence: 10,
      selectedEventSequences: [11, 12],
      protectedTailEventSequences: Array.from(
        { length: 50 },
        (_, index) => index + 13,
      ),
    });

    const result = await runStenographerCompaction({
      prompt: planned.plan.prompt,
      modelExposure: planned.plan.modelExposure,
      invoke: () => Promise.resolve('{"content":"Compacted state."}'),
    });
    expect(result).toEqual({
      ok: true,
      content: "Compacted state.",
      attempts: 1,
      modelExposure: planned.plan.modelExposure,
    });
  });
});
