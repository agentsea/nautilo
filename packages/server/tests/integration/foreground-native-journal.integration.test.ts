import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { END, START, StateGraph } from "@langchain/langgraph";
import { like } from "drizzle-orm";
import * as agent from "@nautilo/agent";
import {
  __setStubModelForTests, agentNode, foregroundJournalDispatchGuard, foregroundJournalMetadata,
  NautiloStateAnnotation, ROOM_JOURNAL_CONTEXT_HEADER, type ForegroundChatFundingSession,
} from "@nautilo/agent";
import { clearToolCatalog, initToolCatalog, ToolCatalog } from "@nautilo/catalog";
import { resolveInstance, resolveNautiloRootDir } from "@nautilo/config";
import {
  __resetSharedDirectAgentDbForTests, __resetSharedDirectCryptoDbForTests, __resetSharedDirectDbForTests,
  and, clearDbConnectionOverrides, createDirectDb, eq, getSharedDirectDb, nautiloInstanceIdentity,
  resolveCryptoDatabaseConnectionString, roomJournalState, rooms, sessions, setRuntimeStatementObserver, users,
  type RuntimeStatementRole,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import { DualModeRecordRepository } from "@nautilo/reflection-bridge/server";
import {
  buildTranscriptContext, defaultBuildTranscriptContextDeps, foregroundRecordContextPortForRoom,
} from "@nautilo/runtime";
import {
  appendCanonicalTranscriptRowsToExistingSessionInTx, deleteMessageHardInTx, editHumanRoomMessage, removeRoomMember,
} from "@nautilo/trust";
import { DEV_CRYPTO_DB_PASSWORD_RELATIVE_PATH } from "../../../../bin/nautilo-dev/src/lib/compose-infra";
import { readConfigEnv } from "../../../../bin/nautilo-dev/src/lib/config-env";
import { runPersonalLlmAttempt } from "../../../agent/src/usage/personal-llm-attempt";
import * as recordCodec from "../../../reflection-bridge/src/server/record-mapping";
import { createApp } from "../../src/app";
import {
  journalFixtureRollup, journalFixtureSeed, journalFixtureTailStatement, makeForegroundNativeJournalFixture,
  readForegroundNativeJournalFixture,
} from "./helpers/foreground-native-journal-fixture";

// Run directly from the workspace root on an already provisioned disposable
// clone. Use the same command with `baseline` on the parent checkout, then
// `candidate` here. Tests never apply migrations or start a listener.
// NAUTILO_INSTANCE_ID=<clone> NAUTILO_JOURNAL_FIXTURE_INSTANCE=<clone> \
// NAUTILO_JOURNAL_FIXTURE_MODE=candidate bun test packages/server/tests/integration/foreground-native-journal.integration.test.ts
// Keep the baseline Room and set NAUTILO_JOURNAL_FIXTURE_REUSE=1 for the candidate run
// to measure the same persisted Records. Set NAUTILO_JOURNAL_FIXTURE_MATRIX=1 for the larger scenarios.
// For manual QA set NAUTILO_JOURNAL_FIXTURE_KEEP=1
// and NAUTILO_JOURNAL_FIXTURE_QA_HUMAN to the handle minted on that clone with dev:mint-user.
// NAUTILO_JOURNAL_FIXTURE_PUBLISH_HISTORY=1 exercises normal extraction for the entire prefix.
// Select the 500-Record test. The retained Room label is "ordinary-native-journal-v1 candidate 500".
const target = process.env["NAUTILO_JOURNAL_FIXTURE_INSTANCE"];
const mode = process.env["NAUTILO_JOURNAL_FIXTURE_MODE"] ?? "candidate";
const keep = process.env["NAUTILO_JOURNAL_FIXTURE_KEEP"] === "1";
const reuse = process.env["NAUTILO_JOURNAL_FIXTURE_REUSE"] === "1";
const matrix = process.env["NAUTILO_JOURNAL_FIXTURE_MATRIX"] === "1";
const qaHuman = process.env["NAUTILO_JOURNAL_FIXTURE_QA_HUMAN"]?.trim();
const publishHistory = process.env["NAUTILO_JOURNAL_FIXTURE_PUBLISH_HISTORY"] === "1";
const describeClone = target ? describe : describe.skip;
const timeout = 600_000;
const modelId = "anthropic:claude-sonnet-4-6";
type Fixture = Awaited<ReturnType<typeof makeForegroundNativeJournalFixture>>;
type RoomCoordinates = Readonly<{ roomId: string; ownerId: string; agentId: string }>;
type Phase = {
  elapsedMs: number;
  sqlCalls: Record<RuntimeStatementRole, number>;
  recordReads: number;
  payloadDecodes: number;
  payloadDecodedBytes: number;
  historicalPayloadDecodes: number;
};
const metrics = new AsyncLocalStorage<{ phase: Phase; historicalRefs: ReadonlySet<string> }>();

let mutationDb: ReturnType<typeof createDirectDb>;
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let cleanupObserver: (() => void) | undefined;
let activeMeasurements = 0;
let restoreSpies: (() => void) | undefined;
const fixtures: Fixture[] = [];

/** Execute the identical harness on releases with and without invocation receipts. */
async function inInvocation(run: () => Promise<void>): Promise<void> {
  const withReceipts = (agent as {
    iterateWithForegroundJournalReceipts?: (operation: AsyncGenerator<void>) => AsyncGenerator<void>;
  }).iterateWithForegroundJournalReceipts;
  if (!withReceipts) {
    if (mode === "candidate") throw new Error("Missing invocation-local Journal receipt composition");
    await run();
    return;
  }
  const operation = async function* () { await run(); yield; };
  for await (const _ of withReceipts(operation())) { /* drain the operation under its scope */ }
}

async function measure<T>(execute: () => Promise<T>, historicalRefs: ReadonlySet<string>): Promise<{ value: T; phase: Phase }> {
  const phase: Phase = {
    elapsedMs: 0, sqlCalls: { full: 0, agent: 0, crypto: 0 }, recordReads: 0,
    payloadDecodes: 0, payloadDecodedBytes: 0, historicalPayloadDecodes: 0,
  };
  if (activeMeasurements++ === 0) restoreSpies = observePayloadReads();
  try {
    const start = performance.now();
    const value = await metrics.run({ phase, historicalRefs }, execute);
    phase.elapsedMs = performance.now() - start;
    return { value, phase };
  } finally {
    if (--activeMeasurements === 0) {
      restoreSpies?.();
      restoreSpies = undefined;
    }
  }
}

function observePayloadReads() {
  const read = DualModeRecordRepository.prototype.read;
  const reads = spyOn(DualModeRecordRepository.prototype, "read").mockImplementation(function (
    this: DualModeRecordRepository, ...args: Parameters<typeof read>
  ) {
    const scope = metrics.getStore();
    if (scope) scope.phase.recordReads++;
    return read.apply(this, args);
  });
  const decode = recordCodec.decodeDurableRecordEnvelope;
  const decodes = spyOn(recordCodec, "decodeDurableRecordEnvelope").mockImplementation(input => {
    const scope = metrics.getStore();
    if (scope) {
      scope.phase.payloadDecodes++;
      scope.phase.payloadDecodedBytes += input.payloadBytes.byteLength;
      if (scope.historicalRefs.has(input.recordRef)) scope.phase.historicalPayloadDecodes++;
    }
    return decode(input);
  });
  return () => {
    reads.mockRestore();
    decodes.mockRestore();
  };
}

const policy = {
  recentConversationLimit: 10, minimumFullTurns: 1, maxRoomContextPercent: 50,
  stenographerPriorConversationLimit: 10, passiveRecallEnabled: false,
  reflectionSleepEnabled: false, memoryReviewEnabled: null,
};

function prepare(fixture: RoomCoordinates) {
  const port = foregroundRecordContextPortForRoom(fixture.roomId);
  if (!port) throw new Error("Foreground validation factory was not installed by createApp");
  const deps = defaultBuildTranscriptContextDeps(undefined, { getServerContextPolicy: () => Promise.resolve(policy) });
  return buildTranscriptContext({
    scope: roomScope(fixture),
    currentHumanText: "What did we decide about Copper Harbor?",
    modelId, maximumContextCharacters: 80_000, recordContext: port,
  }, { ...deps, emitForegroundContextDiagnostic: () => {} });
}

function roomScope(fixture: RoomCoordinates) {
  return { kind: "room" as const, ownerId: fixture.ownerId, agentId: fixture.agentId, roomId: fixture.roomId };
}

function journalMessage(messages: readonly BaseMessage[]) {
  return messages.find(message => typeof message.content === "string"
    && message.content.startsWith(ROOM_JOURNAL_CONTEXT_HEADER));
}

function journalFrom(messages: readonly BaseMessage[]) {
  const content = journalMessage(messages)?.content;
  return typeof content === "string" ? content.split("\n\n")[0] : undefined;
}

function expectedJournal(tail: number) {
  return `${ROOM_JOURNAL_CONTEXT_HEADER}${journalFixtureRollup}\n`
    + Array.from({ length: tail }, (_, index) => `- [fact] ${journalFixtureTailStatement(index + 1)}`).join("\n");
}

function dispatcher(fixture: RoomCoordinates, messages: readonly BaseMessage[]) {
  const guard = foregroundJournalDispatchGuard(fixture.roomId, messages);
  if (!guard) throw new Error("Rendered Journal did not install the provider-attempt fence");
  const calls: string[] = [];
  const send = () => runPersonalLlmAttempt({
    modelId, endpoint: "/v1/messages", beforeProviderDispatch: guard,
    invoke: () => {
      calls.push(journalFrom(messages)!);
      return Promise.resolve("Synthetic provider output");
    },
  });
  return { send, calls };
}

function summarize(phases: readonly Phase[]) {
  const elapsed = phases.map(phase => phase.elapsedMs).sort((a, b) => a - b);
  return {
    samples: elapsed.length,
    medianMs: elapsed[Math.ceil(elapsed.length / 2) - 1],
    p95Ms: elapsed[Math.ceil(elapsed.length * 0.95) - 1],
    maxSqlCalls: Math.max(...phases.map(({ sqlCalls }) => sqlCalls.full + sqlCalls.agent + sqlCalls.crypto)),
    maxRecordReads: Math.max(...phases.map(phase => phase.recordReads)),
    maxPayloadDecodes: Math.max(...phases.map(phase => phase.payloadDecodes)),
    maxPayloadDecodedBytes: Math.max(...phases.map(phase => phase.payloadDecodedBytes)),
    maxHistoricalPayloadDecodes: Math.max(...phases.map(phase => phase.historicalPayloadDecodes)),
  };
}

async function fixture(options: Parameters<typeof makeForegroundNativeJournalFixture>[1]) {
  const result = await makeForegroundNativeJournalFixture(getSharedDirectDb(), options);
  fixtures.push(result);
  return result;
}

/** Load the same Record IDs and bytes used by the retained baseline run. */
async function baselineRoom() {
  const db = getSharedDirectDb();
  const owned = await db.select({
    roomId: rooms.id, ownerId: rooms.ownerId, agentId: sessions.agentId, namespaceId: rooms.namespaceId,
  }).from(rooms)
    .innerJoin(users, eq(users.id, rooms.ownerId))
    .innerJoin(sessions, and(eq(sessions.roomId, rooms.id), eq(sessions.ownerId, rooms.ownerId)))
    .where(and(eq(rooms.label, `${journalFixtureSeed} baseline 500`), like(users.email, "journal-%@integration.test")))
    .limit(2);
  const room = owned[0];
  if (owned.length !== 1 || !room?.agentId) throw new Error("Expected one retained synthetic baseline Room");
  return { ...room, agentId: room.agentId, ...await readForegroundNativeJournalFixture(db, room.roomId) };
}

describeClone("production ordinary native foreground Journal", () => {
  beforeAll(async () => {
    if (!target || target !== process.env["NAUTILO_INSTANCE_ID"]) {
      throw new Error("Select an explicitly named disposable clone for the foreground Journal fixture");
    }
    if (mode !== "baseline" && mode !== "candidate") throw new Error("Use baseline or candidate fixture mode");
    if (qaHuman && (!keep || mode !== "candidate")) throw new Error("Select a retained candidate fixture for manual QA");
    if (reuse && (mode !== "candidate" || qaHuman)) throw new Error("Reuse applies to a retained baseline fixture");
    const rootDir = resolveNautiloRootDir();
    const clone = JSON.parse(await readFile(join(rootDir, "clone-operation.json"), "utf8")) as {
      status?: unknown; targetInstanceId?: unknown; sourceInstanceId?: unknown; completedStages?: unknown;
    } | null;
    if (clone?.status !== "complete" || clone.targetInstanceId !== target
      || typeof clone.sourceInstanceId !== "string" || clone.sourceInstanceId === target
      || !Array.isArray(clone.completedStages) || !clone.completedStages.includes("acceptance-passed")) {
      throw new Error("Selected instance has no completed and verified clone operation");
    }
    clearDbConnectionOverrides();
    bootstrapTestDbInstance();
    const instance = resolveInstance();
    if (instance.instanceId !== target) throw new Error("Clone resolution did not match the selected instance");
    const cloneEnv = readConfigEnv({ path: join(rootDir, "instance.env") }).values;
    for (const key of ["NAUTILO_DB_PASSWORD", "NAUTILO_AGENT_DB_PASSWORD"] as const) {
      const password = cloneEnv[key];
      if (!password) throw new Error(`Selected clone is missing ${key}`);
      process.env[key] = password;
    }
    const cryptoPassword = (await readFile(join(rootDir, DEV_CRYPTO_DB_PASSWORD_RELATIVE_PATH), "utf8")).trim();
    if (!cryptoPassword) throw new Error("Selected clone is missing the restricted DB credential");
    const restricted = new URL(`postgres://nautilo_crypto@localhost:${instance.db.postgresHostPort}/nautilo`);
    restricted.password = cryptoPassword;
    process.env["DB_CRYPTO_CONNECTION_STRING"] = restricted.toString();
    for (const url of [new URL(instance.db.directConnection), new URL(resolveCryptoDatabaseConnectionString())]) {
      if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
        || Number(url.port) !== instance.db.postgresHostPort || url.pathname !== "/nautilo") {
        throw new Error("A DB URL does not target the selected clone's Postgres database");
      }
    }
    const [identity] = await getSharedDirectDb().select({ id: nautiloInstanceIdentity.instanceId })
      .from(nautiloInstanceIdentity).where(eq(nautiloInstanceIdentity.id, "self"));
    if (identity?.id !== target) throw new Error("The application DB identity does not match the clone");
    // Workbench QA reuses the clone's key to read the retained publication.
    // Automated runs use a process-local synthetic key.
    process.env["NAUTILO_PUSH_TOKEN_ENCRYPTION_KEY"] = qaHuman
      ? cloneEnv["NAUTILO_PUSH_TOKEN_ENCRYPTION_KEY"]
      : "12".repeat(32);
    mutationDb = createDirectDb(2);
    const [mutationIdentity] = await mutationDb.select({ id: nautiloInstanceIdentity.instanceId })
      .from(nautiloInstanceIdentity).where(eq(nautiloInstanceIdentity.id, "self"));
    if (mutationIdentity?.id !== target) throw new Error("The transaction DB identity does not match the clone");
    app = await createApp({ silent: true });
    cleanupObserver = setRuntimeStatementObserver(role => {
      const scope = metrics.getStore();
      if (scope) scope.phase.sqlCalls[role]++;
    });
  }, timeout);

  afterAll(async () => {
    restoreSpies?.();
    cleanupObserver?.();
    await app?.close();
    try {
      for (const seeded of fixtures.reverse()) await seeded.cleanup();
    } finally {
      await Promise.all([
        mutationDb?.end(), __resetSharedDirectDbForTests(), __resetSharedDirectAgentDbForTests(),
        __resetSharedDirectCryptoDbForTests(),
      ]);
    }
  }, timeout);

  test("validates 486 compacted observations and 62 active events with 500 distinct native Records", () => inInvocation(async () => {
    const seeded = reuse ? await baselineRoom() : await fixture({
      label: `${mode} 500`, history: 436, tail: 62, sourcesPerBatch: 177, keep, bulkHistory: !publishHistory,
      ...(qaHuman ? { qaHumanHandle: qaHuman } : {}),
    });
    const rollup = seeded.rollups.at(-1)!;
    const dependencies = rollup.modelExposureDependencies!;
    const compacted = new Set(dependencies.flatMap(input => input.kind === "record" ? [input.recordRef] : []));
    const tail = seeded.records.filter(item => item.sequence > rollup.throughEventSequence && item.status === "active");
    const successors = seeded.records.filter(item => item.lifecycle === "superseded");
    const bytes = seeded.records.reduce((total, item) => total + item.bytes, 0);
    expect(rollup.sourceEventCount).toBe(436);
    expect(rollup.content?.length).toBe(3_877);
    expect(dependencies).toHaveLength(486);
    expect(compacted.size).toBe(486);
    expect(tail).toHaveLength(62);
    expect(tail.filter(item => compacted.has(item.ref))).toHaveLength(48);
    expect(new Set([...compacted, ...tail.map(item => item.ref)]).size).toBe(500);
    expect(seeded.records.filter(item => item.lifecycle === "current")).toHaveLength(498);
    expect(successors.map(item => item.generation)).toEqual([2, 2]);
    expect(bytes).toBeGreaterThan(20_000_000);

    const historicalRefs = new Set([...compacted].filter(ref => !tail.some(item => item.ref === ref)));
    const cold = await measure(() => prepare(seeded), historicalRefs);
    const expected = expectedJournal(62);
    expect(journalFrom(cold.value)).toEqual(expected);
    const observed = (await defaultBuildTranscriptContextDeps().readRoomJournal?.(roomScope(seeded)))
      ?.rollup?.modelExposureDependency;
    expect(observed).toMatchObject({ kind: "source", sourceKind: "journal_rollup", logicalSourceRef: `journal-rollup:${rollup.id}` });
    expect(journalMessage(cold.value)?.response_metadata).toMatchObject(foregroundJournalMetadata([
      observed!, ...tail.map(event => ({
        kind: "record" as const, recordRef: event.ref, observedProcessingGeneration: event.generation,
        terminalAuthorityLeafHandles: [seeded.namespaceId],
      })),
    ]));
    const initial = dispatcher(seeded, cold.value);
    const firstDispatch = await measure(initial.send, historicalRefs);
    expect(initial.calls).toEqual([expected]);
    const builds: Phase[] = [];
    const dispatches: Phase[] = [];
    for (let index = 0; index < 6; index++) {
      const candidate = await measure(() => prepare(seeded), historicalRefs);
      expect(journalFrom(candidate.value)).toEqual(expected);
      builds.push(candidate.phase);
      dispatches.push((await measure(initial.send, historicalRefs)).phase);
    }
    expect(initial.calls).toEqual(Array.from({ length: 7 }, () => expected));
    const report = {
      seed: journalFixtureSeed, mode, reusedBaseline: reuse, nativeRecords: 500, storedPayloadBytes: bytes,
      journalSha256: createHash("sha256").update(expected).digest("hex"),
      promptSha256: createHash("sha256").update(JSON.stringify(cold.value.map(message => message.content))).digest("hex"),
      cold: { build: cold.phase, dispatch: firstDispatch.phase },
      warm: { build: summarize(builds), dispatch: summarize(dispatches) },
    };
    console.info(JSON.stringify(report));
    if (mode === "baseline") {
      expect(cold.phase.recordReads).toBeGreaterThanOrEqual(500);
      expect(cold.phase.historicalPayloadDecodes).toBeGreaterThanOrEqual(436);
      expect(firstDispatch.phase.recordReads).toBeGreaterThanOrEqual(500);
      return;
    }
    expect(cold.phase.recordReads).toBeLessThanOrEqual(tail.length);
    expect(cold.phase.payloadDecodes).toBeGreaterThanOrEqual(tail.length);
    if (publishHistory && !reuse) expect(cold.phase.historicalPayloadDecodes).toBe(0);
    expect(report.warm.build.maxHistoricalPayloadDecodes).toBe(0);
    expect(report.warm.build.maxSqlCalls).toBeLessThan(100);
    expect(report.warm.build.maxRecordReads).toBeLessThanOrEqual(tail.length);
    expect(firstDispatch.phase.recordReads).toBe(0);
    expect(report.warm.dispatch.maxRecordReads).toBe(0);
    expect(report.warm.dispatch.maxPayloadDecodes).toBe(0);
    expect(report.warm.dispatch.maxSqlCalls).toBeLessThan(20);
  }), timeout);

  test.each(matrix ? [360, 2_180] : [360])("validates repeated compaction with %i older events", history => inInvocation(async () => {
    const historyPerCompaction = history === 360 ? 180 : 436;
    const tail = 62;
    const seeded = await fixture({
      label: `${mode} nested ${history}`, history, historyPerCompaction, tail, sourcesPerBatch: 5, bulkHistory: matrix,
    });
    expect(seeded.rollups).toHaveLength(history / historyPerCompaction);
    const latest = seeded.rollups.at(-1)!;
    expect(latest.sourceEventCount).toBe(history);
    const parent = latest.modelExposureDependencies?.find(input => input.kind === "source" && input.sourceKind === "journal_rollup");
    expect(parent).toMatchObject({ logicalSourceRef: `journal-rollup:${seeded.rollups.at(-2)!.id}` });
    const historicalRefs = new Set(seeded.records.filter(item => item.sequence <= history || item.status !== "active").map(item => item.ref));
    const build = await measure(() => prepare(seeded), historicalRefs);
    expect(journalFrom(build.value)).toEqual(expectedJournal(tail));
    const dispatch = dispatcher(seeded, build.value);
    const first = await measure(dispatch.send, historicalRefs);
    expect(dispatch.calls).toEqual([expectedJournal(tail)]);
    console.info(JSON.stringify({ seed: journalFixtureSeed, mode, history, tail, build: build.phase, dispatch: first.phase }));
    if (mode === "candidate") {
      if (!matrix) expect(build.phase.historicalPayloadDecodes).toBe(0);
      expect(first.phase.payloadDecodes).toBe(0);
    }
  }), timeout);

  test.skipIf(!matrix)("measures concurrent turns in the same and independent Rooms", async () => {
    const same = await fixture({ label: `${mode} concurrent 62 tail`, history: 150, tail: 62, sourcesPerBatch: 5 });
    const other = await fixture({ label: `${mode} concurrent 94 tail`, history: 150, tail: 94, sourcesPerBatch: 5 });
    for (const [seeded, tail] of [[same, 62], [other, 94]] as const) {
      await inInvocation(async () => {
        expect(journalFrom(await prepare(seeded))).toEqual(expectedJournal(tail));
      });
    }
    for (const [scenario, targets] of [
      ["same-room", [[same, 62], [same, 62]]],
      ["different-rooms", [[same, 62], [other, 94]]],
    ] as const) {
      const build: Phase[] = [];
      const dispatch: Phase[] = [];
      await Promise.all(targets.map(([seeded, tail]) => inInvocation(async () => {
        const refs = new Set(seeded.records.filter(item => item.sequence <= 150).map(item => item.ref));
        const prepared = await measure(() => prepare(seeded), refs);
        expect(journalFrom(prepared.value)).toEqual(expectedJournal(tail));
        const provider = dispatcher(seeded, prepared.value);
        const attempt = await measure(provider.send, refs);
        expect(provider.calls).toEqual([expectedJournal(tail)]);
        build.push(prepared.phase);
        dispatch.push(attempt.phase);
      })));
      console.info(JSON.stringify({ seed: journalFixtureSeed, mode, scenario, build: summarize(build), dispatch: summarize(dispatch) }));
      if (mode === "candidate") expect(summarize(dispatch).maxPayloadDecodes).toBe(0);
    }
  }, timeout);

  test.skipIf(mode !== "candidate")("allows a canonical append and fences a committed deletion after render", () => inInvocation(async () => {
    const seeded = await fixture({ label: "delete after render", history: 150, tail: 50, sourcesPerBatch: 5 });
    const other = await fixture({ label: "membership cutoff", history: 150, tail: 50, sourcesPerBatch: 5, addPeer: true });
    const prepared = await prepare(seeded);
    expect(journalFrom(prepared)).toContain(journalFixtureRollup);
    await inInvocation(() => {
      expect(() => dispatcher(seeded, prepared)).toThrow("Foreground Journal text requires a fresh proof");
      return Promise.resolve();
    });
    const transport = dispatcher(seeded, prepared);
    const otherTransport = dispatcher(other, await prepare(other));
    const append = await mutationDb.transaction(tx => appendCanonicalTranscriptRowsToExistingSessionInTx(tx, {
      sessionId: seeded.sessionId,
      rows: [{
        role: "user", content: "An ordinary new request", fingerprint: `fp:v1:human:${randomUUID()}`,
        humanTurnId: null, toolCalls: null, toolName: null, transcriptOrigin: "main", parentThreadId: null,
        scopeId: null, metadata: null, subthreadRoomId: null, replyToMessageId: null,
      }],
    }));
    expect(append.insertedCount).toBe(1);
    await transport.send();
    expect(transport.calls).toHaveLength(1);

    const rollback = new Error("roll back hard-delete fixture");
    const rolledBack = await mutationDb.transaction(async tx => {
      await deleteMessageHardInTx(tx, seeded.summarizedSourceId);
      throw rollback;
    }).catch((error: unknown) => error);
    expect(rolledBack).toBe(rollback);
    await transport.send();
    expect(transport.calls).toHaveLength(2);

    const { PostgresForegroundJournalRecords } = await import("@nautilo/reflection-bridge/server");
    const completedProof = Promise.withResolvers<void>();
    const releaseProof = Promise.withResolvers<void>();
    const validate = PostgresForegroundJournalRecords.prototype.validate;
    const paused = spyOn(PostgresForegroundJournalRecords.prototype, "validate").mockImplementation(async function (
      this: InstanceType<typeof PostgresForegroundJournalRecords>, ...input: Parameters<typeof validate>
    ) {
      const result = await validate.apply(this, input);
      if (input[0] === seeded.roomId) {
        completedProof.resolve();
        await releaseProof.promise;
      }
      return result;
    });
    // Let the bridge finish its snapshot read, then commit on another pool
    // before its result can reach the builder's final validation check.
    const overlappingBuild = prepare(seeded);
    try {
      await Promise.race([completedProof.promise, overlappingBuild.then(() => {
        throw new Error("Foreground build bypassed the native validation barrier");
      })]);
      await mutationDb.transaction(tx => deleteMessageHardInTx(tx, seeded.summarizedSourceId));
    } finally {
      releaseProof.resolve();
      paused.mockRestore();
    }
    expect(journalFrom(await overlappingBuild)).toBeUndefined();
    expect(await transport.send().catch((error: unknown) => error)).toBeInstanceOf(Error);
    expect(await transport.send().catch((error: unknown) => error)).toBeInstanceOf(Error);
    expect(transport.calls).toHaveLength(2);
    expect(journalFrom(await prepare(seeded))).toBeUndefined();
    await otherTransport.send();
    expect(otherTransport.calls).toHaveLength(1);
    if (!other.peerActorId) throw new Error("Missing synthetic member");
    await removeRoomMember(other.roomId, other.peerActorId, { allowOrphanBypass: false });
    expect(await otherTransport.send().catch((error: unknown) => error)).toBeInstanceOf(Error);
    expect(otherTransport.calls).toHaveLength(1);
  }), timeout);

  test.skipIf(mode !== "candidate")("keeps the previous observations fenced when edited text returns to its original bytes", () => inInvocation(async () => {
    const seeded = await fixture({ label: "edit then restore", history: 150, tail: 50, sourcesPerBatch: 5 });
    const transport = dispatcher(seeded, await prepare(seeded));
    for (const [expectedRevision, content] of ["Synthetic source after edit", "Record the synthetic shipping plan."].entries()) {
      await editHumanRoomMessage({
        roomId: seeded.roomId, messageId: seeded.summarizedSourceId, content, expectedRevision,
        callerUserId: seeded.ownerId, callerActorId: seeded.actorId,
      });
    }
    const [state] = await mutationDb.select({ at: roomJournalState.rebuildRequestedAt })
      .from(roomJournalState).where(eq(roomJournalState.roomId, seeded.roomId));
    expect(state?.at).toBeInstanceOf(Date);
    expect(await transport.send().catch((error: unknown) => error)).toBeInstanceOf(Error);
    expect(transport.calls).toHaveLength(0);
  }), timeout);

  test.skipIf(mode !== "candidate")("rechecks the Journal in the agent graph before a tool continuation sends", () => inInvocation(async () => {
    const seeded = await fixture({ label: "continuation cutoff", history: 150, tail: 50, sourcesPerBatch: 5 });
    const pending = new HumanMessage("Tell me the agreed delivery site.");
    const toolId = "synthetic-tool-use";
    const received: string[] = [];
    const rechecks: number[] = [];
    const previousTestMode = process.env["NAUTILO_TEST_MODE"];
    const funding: ForegroundChatFundingSession = {
      kind: "server", admittedTransport: "direct",
      async recheckAttempt() { rechecks.push(received.length); },
      runAttempt(_model, invoke) {
        return invoke({ usageFunding: { kind: "server", providerRoute: "anthropic", humanUserId: seeded.ownerId } });
      },
    };
    const model: NonNullable<Parameters<typeof __setStubModelForTests>[0]> = {
      bindTools: () => model,
      invoke(messages) {
        const prompt = journalFrom(messages as BaseMessage[]);
        if (!prompt) throw new Error("Synthetic provider did not receive the prepared Journal");
        received.push(prompt);
        return Promise.resolve(new AIMessage({
          content: "I'll check the current shipping status.", tool_calls: [{ id: toolId, name: "synthetic_status", args: {} }],
        }));
      },
    };
    process.env["NAUTILO_TEST_MODE"] = "stub";
    __setStubModelForTests(model);
    initToolCatalog(new ToolCatalog());
    try {
      const prepared = await prepare(seeded);
      const graph = new StateGraph(NautiloStateAnnotation)
        .addNode("first_attempt", (state, config) => agentNode(state, config, undefined, false, undefined, undefined, funding))
        .addNode("tool_result", async state => {
          expect(received).toHaveLength(1);
          // A separate pool commits while the graph is between attempts.
          await mutationDb.transaction(tx => deleteMessageHardInTx(tx, seeded.summarizedSourceId));
          return { preparedMessages: [...state.preparedMessages, new ToolMessage({
            name: "synthetic_status", tool_call_id: toolId, content: "Synthetic transport status",
          })] };
        })
        .addNode("continued_attempt", (state, config) => agentNode(state, config, undefined, false, undefined, undefined, funding))
        .addEdge(START, "first_attempt").addEdge("first_attempt", "tool_result")
        .addEdge("tool_result", "continued_attempt").addEdge("continued_attempt", END)
        .compile();
      const outcome = await graph.invoke({
        messages: [pending], preparedMessages: [...prepared, pending], model: modelId,
        userId: seeded.ownerId, causalHumanUserId: seeded.ownerId, agentId: seeded.agentId,
        roomId: seeded.roomId, toolWhitelist: [], modelFallbackMode: "none",
      }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain("Foreground Journal");
      expect(received).toHaveLength(1);
      expect(received[0]).toContain(journalFixtureRollup);
      expect(rechecks).toEqual([0, 1]);
    } finally {
      clearToolCatalog();
      __setStubModelForTests(null);
      if (previousTestMode === undefined) delete process.env["NAUTILO_TEST_MODE"];
      else process.env["NAUTILO_TEST_MODE"] = previousTestMode;
    }
  }), timeout);
});
