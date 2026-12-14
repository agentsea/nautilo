import { MemorySaver } from "@langchain/langgraph";
import { HumanMessage } from "@langchain/core/messages";
import { checkJournalRollup, foregroundJournalDispatchGuard } from "@nautilo/agent";
import type { ForegroundRecordContextPort } from "@nautilo/reflection/foreground";
import { runPersonalLlmAttempt } from "../../../agent/src/usage/personal-llm-attempt";
import { buildTranscriptContext } from "../../src/context/build-transcript-context";
import { afterEach, describe, expect, test } from "bun:test";

import {
  foregroundRecordContextPortForRoom,
  hasForegroundRecordContextPortFactory,
  installForegroundRecordContextPortFactory,
  uninstallForegroundRecordContextPortFactory,
} from "../../src/reflection/foreground-record-context";

afterEach(() => uninstallForegroundRecordContextPortFactory());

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

test("replayed Journal context reopens the exact observations on every provider attempt", async () => {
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
  })])).toThrow("Foreground Journal observations unavailable");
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

test("budget elision guards the visible Journal tail without checking the omitted middle at dispatch", async () => {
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
