import { MemorySaver } from "@langchain/langgraph";
import { HumanMessage } from "@langchain/core/messages";
import {
  checkJournalRollup,
  foregroundJournalDispatchGuard,
  iterateWithForegroundJournalReceipts,
} from "@nautilo/agent";
import type { ForegroundRecordContextPort } from "@nautilo/reflection/foreground";
import { runPersonalLlmAttempt } from "../../../agent/src/usage/personal-llm-attempt";
import { buildProtectedRoomHybridContext, buildTranscriptContext } from "../../src/context/build-transcript-context";
import { afterEach, describe, expect, test } from "bun:test";

import {
  foregroundRecordContextPortForRoom,
  hasForegroundRecordContextPortFactory,
  installForegroundRecordContextPortFactory,
  uninstallForegroundRecordContextPortFactory,
} from "../../src/reflection/foreground-record-context";

afterEach(() => uninstallForegroundRecordContextPortFactory());

async function inJournalInvocation<Result>(work: () => Promise<Result>): Promise<Result> {
  const invocation = iterateWithForegroundJournalReceipts((async function* () {
    yield await work();
  })());
  try {
    const result = await invocation.next();
    if (!result.done) return result.value;
    throw new Error("Missing Journal invocation result");
  } finally {
    await invocation.return();
  }
}

describe("foreground initial Record-context composition", () => {
  test("is absent until Server installs the exact Room binding", () => {
    expect(hasForegroundRecordContextPortFactory()).toBe(false);
    expect(foregroundRecordContextPortForRoom("room-1")).toBeUndefined();
  });

  test("forwards the invocation Room without retaining per-turn state", () => {
    const rooms: string[] = [];
    installForegroundRecordContextPortFactory((roomId) => {
      rooms.push(roomId);
      return {
        representation: "ordinary",
        select: async () => ({
          status: "available",
          representation: "ordinary",
          queryEmbeddingStatus: "available",
          candidateCount: 0,
          records: [],
        }),
      };
    });
    expect(foregroundRecordContextPortForRoom("child-room")?.representation)
      .toBe("ordinary");
    expect(rooms).toEqual(["child-room"]);
  });

  test("refuses a second competing owner", () => {
    installForegroundRecordContextPortFactory(() => undefined);
    expect(() => installForegroundRecordContextPortFactory(() => undefined))
      .toThrow("foreground_record_context_factory_already_installed");
  });
});

const observation = {
  kind: "record" as const,
  recordRef: "record:decision",
  observedProcessingGeneration: 2,
  terminalAuthorityLeafHandles: ["namespace:room"],
};
const rollup = {
  kind: "source" as const,
  sourceKind: "journal_rollup",
  logicalSourceRef: "journal-rollup:current",
  observedRevision: "through:4:version:1",
  observedContentFingerprint: "sha256:current",
  terminalAuthorityLeafHandle: "namespace:room",
};

function journalPort() {
  let eligible = true;
  const port: ForegroundRecordContextPort = {
    representation: "ordinary",
    async select() { throw new Error("Unexpected passive recall"); },
    async reopenOrdinaryRecord(recordRef) {
      return eligible ? {
        recordRef, lifecycle: "current", structuralHeight: 1,
        statement: "Native decision", modelExposureDependency: observation,
      } : null;
    },
    async readOrdinaryJournalSource(source) {
      return source.logicalSourceRef === rollup.logicalSourceRef
        ? [{ ...rollup, logicalSourceRef: "journal-rollup:previous" }]
        : [observation];
    },
  };
  return { port, revoke() { eligible = false; } };
}

function renderJournal(port: ForegroundRecordContextPort) {
  return buildTranscriptContext({
    scope: { kind: "room", roomId: "room", ownerId: "owner" },
    recordContext: port,
  }, {
    readRoomTranscript: async () => [],
    readSubagentTranscript: async () => [],
    readRoomJournal: async () => ({
      rollup: {
        content: "Compacted decision", throughEventSequence: 4,
        modelExposureDependency: rollup,
        modelExposureDependencies: [{ ...rollup, logicalSourceRef: "journal-rollup:previous" }],
      },
      events: [{
        id: "native", roomId: "room", sequence: 5, kind: "decision",
        status: "active", statement: "Native decision", nativeRecordRef: observation.recordRef,
        modelExposureDependency: observation,
      }, {
        id: "legacy", roomId: "room", sequence: 6, kind: "decision",
        status: "active", statement: "Legacy decision",
      }],
    }),
  });
}

test("denied prebound Journal events and nested rollups disappear before rendering", async () => {
  const { port, revoke } = journalPort();
  revoke();
  const [message] = await renderJournal(port);
  expect(message?.content).toContain("Legacy decision");
  expect(message?.content).not.toContain("Native decision");
  expect(message?.content).not.toContain("Compacted decision");
});

test("same-invocation Journal copies reopen generic observations and restored bytes require a fresh proof", async () => {
  const { port: legacy } = journalPort();
  const previous = { ...rollup, logicalSourceRef: "journal-rollup:previous" };
  const legacyEvent = { ...rollup, sourceKind: "journal_event", logicalSourceRef: "journal-event:legacy" };
  const olderDecision = { ...observation, recordRef: "record:older-decision" };
  let eligible = true;
  const sourceBatches: string[][] = [];
  const recordBatches: string[][] = [];
  let passes = 0;
  const port: ForegroundRecordContextPort = {
    representation: "ordinary",
    select: legacy.select,
    beginOrdinaryJournalValidation() {
      const admitted = eligible;
      passes++;
      return {
        representation: "ordinary",
        select: legacy.select,
        async readOrdinaryJournalSources(sources) {
          sourceBatches.push(sources.map(source => source.logicalSourceRef));
          return sources.map(source => {
            if (!admitted) return null;
            if (source.logicalSourceRef === rollup.logicalSourceRef) return [previous, legacyEvent];
            return source.logicalSourceRef === previous.logicalSourceRef ? [observation, olderDecision] : [];
          });
        },
        async reopenOrdinaryRecords(refs) {
          recordBatches.push([...refs]);
          return new Map(refs.map(ref => [ref, admitted ? {
            recordRef: ref, lifecycle: "current", structuralHeight: 1,
            statement: "Native decision", modelExposureDependency: { ...observation, recordRef: ref },
          } : null]));
        },
      };
    },
  };
  installForegroundRecordContextPortFactory(() => port);
  const replay = await inJournalInvocation(async () => {
    const [message] = await renderJournal(port);
    expect(message?.content).toContain("Native decision");
    expect(message?.content).toContain("Compacted decision");
    expect(passes).toBe(1);
    expect(sourceBatches).toEqual([
      [rollup.logicalSourceRef],
      [previous.logicalSourceRef, legacyEvent.logicalSourceRef],
    ]);
    expect(recordBatches).toEqual([[observation.recordRef, olderDecision.recordRef]]);
    const { serde } = new MemorySaver();
    const [type, bytes] = await serde.dumpsTyped(message);
    const replay = await serde.loadsTyped(type, bytes) as HumanMessage;
    expect(HumanMessage.isInstance(replay)).toBe(true);
    expect(() => foregroundJournalDispatchGuard("room", [new HumanMessage({
      content: replay.content, additional_kwargs: replay.additional_kwargs,
    })])).toThrow("Foreground Journal text requires a fresh proof");
    const guard = foregroundJournalDispatchGuard("room", [replay]);
    expect(guard).toBeDefined();
    await guard!();
    expect(passes).toBe(2);
    expect(sourceBatches.slice(2)).toEqual(sourceBatches.slice(0, 2));
    expect(recordBatches).toEqual([
      [observation.recordRef, olderDecision.recordRef],
      [observation.recordRef, olderDecision.recordRef],
    ]);
    eligible = false;
    let dispatched = 0;
    for (const attempt of ["initial", "fallback"]) {
      await Promise.resolve(expect(runPersonalLlmAttempt({
        modelId: attempt, endpoint: "/v1/chat/completions",
        beforeProviderDispatch: guard,
        async invoke() { dispatched++; },
      })).rejects.toThrow("Foreground Journal authority changed"));
    }
    expect(dispatched).toBe(0);
    expect(passes).toBe(4);
    return replay;
  });
  await inJournalInvocation(async () => {
    expect(() => foregroundJournalDispatchGuard("room", [replay]))
      .toThrow("Foreground Journal text requires a fresh proof");
  });
});

test("a deep rollup checks shared historical children once and rejects cycles", async () => {
  const { port, revoke } = journalPort();
  revoke();
  let historical = 0;
  let loop = false;
  const deep: ForegroundRecordContextPort = {
    ...port,
    async checkRetiredJournalPredecessor() { historical++; return true; },
    async readOrdinaryJournalSource(source) {
      const depth = Number(source.logicalSourceRef.split(":")[1]);
      return depth === 257 ? (loop ? [source] : [observation])
        : [observation, { ...rollup, logicalSourceRef: "journal-rollup:" + (depth + 1) }];
    },
  };
  const root = { ...rollup, logicalSourceRef: "journal-rollup:1" };
  expect(await checkJournalRollup(deep, root)).toBe(true);
  expect(historical).toBe(1);
  loop = true;
  expect(await checkJournalRollup(deep, root)).toBe(false);
});

test("a cycle across a batched frontier omits the rollup while keeping the current native event", async () => {
  const { port: legacy } = journalPort();
  const left = { ...rollup, logicalSourceRef: "journal-rollup:left" };
  const right = { ...rollup, logicalSourceRef: "journal-rollup:right" };
  const port: ForegroundRecordContextPort = {
    representation: "ordinary",
    select: legacy.select,
    reopenOrdinaryRecord: legacy.reopenOrdinaryRecord!,
    async readOrdinaryJournalSources(sources) {
      return sources.map(source => {
        if (source.logicalSourceRef === rollup.logicalSourceRef) return [left, right];
        return source.logicalSourceRef === left.logicalSourceRef ? [right] : [left];
      });
    },
  };
  const [message] = await renderJournal(port);
  expect(message?.content).toContain("Native decision");
  expect(message?.content).not.toContain("Compacted decision");
});

test("a retired Record validates rollup ancestry without authorizing the native event", async () => {
  await inJournalInvocation(async () => {
    const { port: legacy } = journalPort();
    const port: ForegroundRecordContextPort = {
      ...legacy,
      async reopenOrdinaryRecords(refs) {
        return new Map(refs.map(ref => [ref, null]));
      },
      async checkRetiredJournalPredecessor(prior) {
        return prior.recordRef === observation.recordRef;
      },
    };
    installForegroundRecordContextPortFactory(() => port);
    const messages = await renderJournal(port);
    expect(messages[0]?.content).toContain("Compacted decision");
    expect(messages[0]?.content).not.toContain("Native decision");
    await foregroundJournalDispatchGuard("room", messages)!();
    const priorMessages = await renderJournal(legacy);
    await Promise.resolve(expect(foregroundJournalDispatchGuard("room", priorMessages)!())
      .rejects.toThrow("Foreground Journal authority changed"));
  });
});

test("budget elision guards the visible Journal tail without checking the omitted middle at dispatch", async () => {
  await inJournalInvocation(async () => {
    const checked: string[] = [];
    const port: ForegroundRecordContextPort = {
      representation: "ordinary",
      async select() { throw new Error("Unexpected passive recall"); },
      async reopenOrdinaryRecord(recordRef) {
        checked.push(recordRef);
        return {
          recordRef, statement: recordRef.repeat(40), lifecycle: "current", structuralHeight: 0,
          modelExposureDependency: { ...observation, recordRef },
        };
      },
    };
    installForegroundRecordContextPortFactory(() => port);
    const messages = await buildTranscriptContext({
      scope: { kind: "room", roomId: "room", ownerId: "owner" },
      recordContext: port,
      maximumContextCharacters: 360,
    }, {
      readRoomTranscript: async () => [],
      readSubagentTranscript: async () => [],
      readRoomJournal: async () => ({
        rollup: null,
        events: ["first", "middle", "last"].map((ref, index) => ({
          roomId: "room", id: ref, sequence: index + 1, status: "active", kind: "decision",
          statement: ref.repeat(40), nativeRecordRef: ref,
        })),
      }),
    });
    expect(messages[0]?.content).toContain("last");
    expect(messages[0]?.content).not.toContain("middle");
    checked.length = 0;
    await foregroundJournalDispatchGuard("room", messages)!();
    expect(checked).toEqual(["first", "last"]);
  });
});

test("persisted rollups without evidence cannot fall back to unverified text", async () => {
  const messages = await buildTranscriptContext({
    scope: { kind: "room", roomId: "room", ownerId: "owner" },
  }, {
    readRoomTranscript: async () => [],
    readSubagentTranscript: async () => [],
    readRoomJournal: async () => ({
      rollup: { id: "rollup", throughEventSequence: 10, content: "Unverified summary" },
      events: [],
    }),
  });
  expect(messages).toEqual([]);
});

test("DB-backed ordinary Journal is withheld when its validation port is unavailable", async () => {
  const [message] = await buildTranscriptContext({
    scope: { kind: "room", roomId: "room", ownerId: "owner" },
  }, {
    readRoomTranscript: async () => [{
      messageId: 10, ts: new Date("2026-01-01T10:00:00Z"), role: "user", handle: "human",
      authorDisplayName: "Human", authorActorId: "actor-human", snippet: "Independently authorized transcript",
    }],
    readSubagentTranscript: async () => [],
    readRoomJournal: async () => ({
      representation: "ordinary",
      rollup: { throughEventSequence: 4, content: "Unverified legacy summary" },
      events: [{
        id: "legacy", roomId: "room", sequence: 5, kind: "fact", status: "active", statement: "Unverified legacy event",
        modelExposureDependency: {
          ...rollup, sourceKind: "journal_event", logicalSourceRef: "journal-event:legacy",
        },
      }],
    }),
  });
  expect(message?.content).toContain("Independently authorized transcript");
  expect(message?.content).not.toContain("Unverified legacy");
  expect(foregroundJournalDispatchGuard("room", [message!])).toBeUndefined();
});

function nativeRecord(recordRef: string, statement = "Native decision") {
  return {
    recordRef,
    lifecycle: "current" as const,
    structuralHeight: 0,
    statement,
    modelExposureDependency: { ...observation, recordRef },
  };
}

function renderNativeJournal(
  port: ForegroundRecordContextPort,
  options: { recall?: boolean; onLoad?(): void; includeRollup?: boolean } = {},
) {
  return buildTranscriptContext({
    scope: { kind: "room", roomId: "room", ownerId: "owner" },
    recordContext: port,
    ...(options.recall ? { currentHumanText: "Continue with the decision" } : {}),
  }, {
    readRoomTranscript: async () => [],
    readSubagentTranscript: async () => [],
    readRoomJournal: async () => {
      options.onLoad?.();
      return {
        rollup: options.includeRollup !== false
          ? { content: "Compacted decision", throughEventSequence: 4, modelExposureDependency: rollup }
          : null,
        events: [{
          id: "native", roomId: "room", sequence: 5, kind: "decision", status: "active",
          statement: "Native decision", nativeRecordRef: observation.recordRef,
        }],
      };
    },
  });
}

test("native build uses one bulk proof and unchanged attempts check only the stamp and separate recall", async () => {
  const previous = { ...rollup, logicalSourceRef: "journal-rollup:previous" };
  const ancestors = Array.from({ length: 500 }, (_, index) => ({
    ...observation, recordRef: index === 0 ? observation.recordRef : `record:${index}`,
  }));
  const calls: string[] = [];
  let stamp = "start";
  let recallAllowed = true;
  const generic: ForegroundRecordContextPort = {
    representation: "ordinary",
    async select() {
      return { status: "available", representation: "ordinary", queryEmbeddingStatus: "available",
        candidateCount: 1, records: [nativeRecord(observation.recordRef)] };
    },
    async readOrdinaryJournalSources(sources) {
      calls.push("sources");
      return sources.map(source => source.logicalSourceRef === rollup.logicalSourceRef
        ? [previous, ancestors[0]!]
        : ancestors);
    },
    async reopenOrdinaryRecords(refs) {
      calls.push(`generic:${refs.length}`);
      return new Map(refs.map(ref => [ref, recallAllowed ? nativeRecord(ref) : null]));
    },
  };
  const port: ForegroundRecordContextPort = {
    ...generic,
    async readOrdinaryJournalStamp() { calls.push("stamp"); return stamp; },
    async validateNativeJournalRecords(input) {
      expect(input.ancestors).toEqual(ancestors);
      expect(input.events).toEqual([observation.recordRef]);
      calls.push("native");
      return { ancestors: input.ancestors.map(() => true), events: input.events.map(ref => nativeRecord(ref)) };
    },
  };
  installForegroundRecordContextPortFactory(() => port);
  const [reference] = await renderNativeJournal(generic, { recall: true });
  calls.length = 0;
  await inJournalInvocation(async () => {
    const [message] = await renderNativeJournal(port, { recall: true, onLoad: () => { calls.push("load"); } });
    if (typeof message?.content !== "string" || typeof reference?.content !== "string") {
      throw new Error("Expected Journal narrative");
    }
    expect(message.content).toEqual(reference.content);
    expect(message.response_metadata).toEqual(reference.response_metadata);
    expect(calls).toEqual(["stamp", "load", "sources", "sources", "native", "stamp"]);
    const forged = new HumanMessage({
      content: `${message.content}\nUnproved bytes`,
      response_metadata: { ...message.response_metadata, stamp: "start" },
      additional_kwargs: message.additional_kwargs,
    });
    expect(() => foregroundJournalDispatchGuard("room", [forged])).toThrow("requires a fresh proof");
    expect(() => foregroundJournalDispatchGuard("sibling", [message])).toThrow("requires a fresh proof");
    const guard = foregroundJournalDispatchGuard("room", [message])!;
    let dispatched = 0;
    const send = () => runPersonalLlmAttempt({
      modelId: "provider:model", endpoint: "/v1/chat/completions", beforeProviderDispatch: guard,
      async invoke() { dispatched++; },
    });
    calls.length = 0;
    await send();
    await send();
    expect(dispatched).toBe(2);
    expect(calls).toEqual(["generic:1", "stamp", "generic:1", "stamp"]);
    recallAllowed = false;
    calls.length = 0;
    await Promise.resolve(expect(send()).rejects.toThrow("Foreground Journal authority changed"));
    expect(calls).toEqual(["generic:1"]);
    recallAllowed = true;
    stamp = "changed";
    calls.length = 0;
    await Promise.resolve(expect(send()).rejects.toThrow("Foreground Journal authority changed"));
    expect(calls).toEqual(["generic:1", "stamp"]);
    expect(dispatched).toBe(2);
  });
});

test("native denial or partial results omit text without a generic reopen", async () => {
  let mode: "unsupported" | "denied" | "partial" = "unsupported";
  let generic = 0;
  const port: ForegroundRecordContextPort = {
    representation: "ordinary",
    async select() { throw new Error("Unexpected passive recall"); },
    async readOrdinaryJournalStamp() { return "same"; },
    async validateNativeJournalRecords() {
      if (mode === "unsupported") return undefined;
      return { ancestors: [], events: mode === "partial" ? [] : [null] };
    },
    async reopenOrdinaryRecord(ref) { generic++; return nativeRecord(ref); },
  };
  expect((await renderNativeJournal(port, { includeRollup: false }))[0]?.content).toContain("Native decision");
  expect(generic).toBe(1);
  for (const denied of ["denied", "partial"] as const) {
    mode = denied;
    expect(await renderNativeJournal(port, { includeRollup: false })).toEqual([]);
    expect(generic).toBe(1);
  }
});

test("native Journal drops observations whose stamp changes during the bulk proof", async () => {
  let releaseProof!: () => void;
  let enteredProof!: () => void;
  const atProof = new Promise<void>(resolve => { enteredProof = resolve; });
  const resumeProof = new Promise<void>(resolve => { releaseProof = resolve; });
  let stamp = "before";
  const port: ForegroundRecordContextPort = {
    representation: "ordinary",
    async select() { throw new Error("Unexpected passive recall"); },
    async readOrdinaryJournalStamp() { return stamp; },
    async validateNativeJournalRecords({ events }) {
      enteredProof();
      await resumeProof;
      return { ancestors: [], events: events.map(ref => nativeRecord(ref)) };
    },
  };
  const pending = renderNativeJournal(port, { includeRollup: false });
  await atProof;
  stamp = "after";
  releaseProof();
  expect(await pending).toEqual([]);
});

test("exact rendered events are checked even when an existing proof reports the same generation", async () => {
  let statement = "Native decision";
  const port: ForegroundRecordContextPort = {
    representation: "ordinary",
    async select() { throw new Error("Unexpected passive recall"); },
    async reopenOrdinaryRecord(ref) { return nativeRecord(ref, statement); },
  };
  installForegroundRecordContextPortFactory(() => port);
  await inJournalInvocation(async () => {
    const messages = await renderNativeJournal(port, { includeRollup: false });
    expect(messages[0]?.content).toContain(statement);
    statement = "Changed statement";
    const guard = foregroundJournalDispatchGuard("room", messages)!;
    await Promise.resolve(expect(guard()).rejects.toThrow("Foreground Journal authority changed"));
  });
  expect(await renderNativeJournal(port, { includeRollup: false })).toEqual([]);
});

test("conflicting observations cannot validate a rollup through either reader", async () => {
  const historical = { ...observation, recordRef: "historic" };
  const next = { ...historical, observedProcessingGeneration: historical.observedProcessingGeneration + 1 };
  const port: ForegroundRecordContextPort = {
    representation: "ordinary",
    async select() { throw new Error("Unexpected passive recall"); },
    async readOrdinaryJournalStamp() { return "same"; },
    async readOrdinaryJournalSources() { return [[historical, next]]; },
    async validateNativeJournalRecords({ ancestors, events }) {
      expect(ancestors).toEqual([]);
      return { ancestors: [], events: events.map(ref => nativeRecord(ref)) };
    },
    async reopenOrdinaryRecord() { throw new Error("Unexpected generic reopen"); },
  };
  const [message] = await renderNativeJournal(port);
  expect(message?.content).toContain("Native decision");
  expect(message?.content).not.toContain("Compacted decision");
});

test("an event from another Room is omitted before native validation", async () => {
  const port: ForegroundRecordContextPort = {
    representation: "ordinary",
    async select() { throw new Error("Unexpected passive recall"); },
    async readOrdinaryJournalStamp() { return "same"; },
    async validateNativeJournalRecords() { throw new Error("Unexpected validation of wrong Room"); },
  };
  expect(await buildTranscriptContext({
    scope: { kind: "room", roomId: "room", ownerId: "owner" },
    recordContext: port,
  }, {
    readRoomTranscript: async () => [],
    readSubagentTranscript: async () => [],
    readRoomJournal: async () => ({ rollup: null, events: [{
      id: "native", roomId: "sibling", sequence: 5, kind: "decision", status: "active",
      statement: "Native decision", nativeRecordRef: observation.recordRef,
    }] }),
  })).toEqual([]);
});

test("protected Journal rendering stays in its authorized invocation and bypasses the ordinary reader", async () => {
  installForegroundRecordContextPortFactory(() => {
    throw new Error("Protected Journal must never resolve the ordinary reader");
  });
  const messages = await inJournalInvocation(async () => {
    const messages = await buildProtectedRoomHybridContext({
      roomId: "protected-room",
      hits: [], currentHumanText: "Continue",
      journal: { rollup: { throughEventSequence: 4, content: "Protected summary" }, events: [] },
    });
    expect(messages[0]?.content).toContain("Protected summary");
    expect(foregroundJournalDispatchGuard("protected-room", messages)).toBeUndefined();
    return messages;
  });
  expect(() => foregroundJournalDispatchGuard("protected-room", messages))
    .toThrow("Foreground Journal observations unavailable");
});

test("a checkpoint cannot use recall observations to authorize different rendered text", async () => {
  let reopens = 0;
  const port: ForegroundRecordContextPort = {
    representation: "ordinary",
    async select() {
      return { status: "available", representation: "ordinary", queryEmbeddingStatus: "available",
        candidateCount: 1, records: [nativeRecord(observation.recordRef)] };
    },
    async reopenOrdinaryRecord(ref) { reopens++; return nativeRecord(ref); },
  };
  installForegroundRecordContextPortFactory(() => port);
  const restored = await inJournalInvocation(async () => {
    const messages = await buildTranscriptContext({
      scope: { kind: "room", roomId: "room", ownerId: "owner" },
      currentHumanText: "Continue with the decision",
      recordContext: port,
    }, {
      readRoomTranscript: async () => [],
      readSubagentTranscript: async () => [],
    });
    const [message] = messages;
    if (message === undefined) throw new Error("Expected recalled Record");
    await foregroundJournalDispatchGuard("room", messages)!();
    const forged = new HumanMessage({
      content: "Stale Journal bytes with an unrelated Record observation",
      response_metadata: message.response_metadata,
      additional_kwargs: message.additional_kwargs,
    });
    expect(() => foregroundJournalDispatchGuard("room", [forged])).toThrow("requires a fresh proof");
    return message;
  });
  expect(() => foregroundJournalDispatchGuard("room", [restored])).toThrow("requires a fresh proof");
  expect(reopens).toBe(1);
});
