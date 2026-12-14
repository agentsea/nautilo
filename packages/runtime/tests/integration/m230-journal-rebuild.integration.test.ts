/**
 * ISSUE-M230 — edit-triggered Room-journal rebuild against live Postgres.
 *
 * Run against an already-migrated named instance:
 *   NAUTILO_INSTANCE_ID=test-cruft bun test --timeout 60000 \
 *     packages/runtime/tests/integration/m230-journal-rebuild.integration.test.ts
 *
 * No model or external service is used. The repository is driven directly
 * with synthetic extraction operations to prove the generation, lease, and cursor behavior.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  and,
  actors,
  agents,
  createDirectDb,
  getSharedDirectDb,
  eq,
  inArray,
  llmUsageEvents,
  readRoomJournalServiceRecoveryPage,
  queryStenographerAdminStatus,
  rebindRoomJournalFailedBatchServiceModel,
  namespaces,
  reflectionRecordAuthorityBlocks,
  reflectionRecordAuthorityDependencies,
  reflectionRecordPayloadRepresentations,
  reflectionRecordPayloadRepresentationHeads,
  reflectionRecordSemanticWork,
  reflectionRecordSuccessors,
  reflectionRecords,
  roomEvents,
  roomJournalBatches,
  roomJournalEventIsolations,
  roomJournalRecordRebuildRetirements,
  roomJournalState,
  roomMembers,
  rooms,
  serverAdmission,
  sessionMessages,
  sessions,
  sql,
  users,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import {
  PostgresSemanticWorkStore,
  createHmacRecordSemanticCommitmentPort,
  verifyRecordProductPostgresHandle,
  readOrdinaryStenographerPromptHistory,
} from "@nautilo/reflection-bridge/server";
import { editHumanRoomMessage } from "@nautilo/trust";
import { createProductionReflectionMemoryRuntime } from "../../src/reflection/production-reflection-memory";
import {
  createOrdinaryStenographerIntentAdapter,
} from "../../src/stenographer/ordinary-stenographer-data-operation";
import {
  advanceExtractionMetadataScan,
  candidateRoomIds,
  claimJournalRebuildExtraction,
  claimNextExtraction,
  compactionCandidateRooms,
  failExtraction,
  prepareNextJournalRebuild,
  renewStenographerProviderLease,
  tryClaimRoom,
} from "../../src/stenographer/repository";
import { extractionModelExposureDependencies } from "../../src/stenographer/semantic-adapter";
import {
  createNativeStenographerExtractionPublisher,
  createRecordProductPostgresConnection,
  type NativeStenographerPublicationRuntime,
} from "../../src/stenographer/native-record-publication";

let db: ReturnType<typeof createDirectDb>;
let publisher: NativeStenographerPublicationRuntime;
const liveFixtures = new Set<Fixture>();

interface Fixture {
  userId: string;
  userActorId: string;
  agentId: string;
  agentActorId: string;
  namespaceId: string;
  roomId: string;
  sessionId: string;
  messageId: number;
}

// Deliberately ancient so the global "oldest dirty Room" selector always
// chooses this isolated fixture before any operator-authored dirty Room.
const BASE = new Date("2000-01-01T08:00:00.000Z");
const MESSAGE_TIME = new Date("2000-01-01T08:01:00.000Z");
const FIRST_EDIT_TIME = new Date("2000-01-01T08:02:00.000Z");
const REBUILD_TIME = new Date("2000-01-01T09:00:00.000Z");
const SECOND_MESSAGE_TIME = new Date("2000-01-01T08:01:30.000Z");
const FIRST_EXTRACTION_TIME = new Date("2000-01-01T08:03:00.000Z");
const SECOND_EXTRACTION_TIME = new Date("2000-01-01T08:04:00.000Z");
const DEPENDENT_EDIT_TIME = new Date("2000-01-01T08:05:00.000Z");
const SECOND_DEPENDENT_EDIT_TIME = new Date("2000-01-01T08:06:00.000Z");
const QUARANTINE_TIME = new Date("2029-01-01T00:00:00.000Z");
const TARGET_RECOVERY_TIME = new Date("2030-01-03T00:00:00.000Z");
const DEPENDENCY_RECOVERY_TIME = new Date("2030-01-04T00:00:00.000Z");

beforeAll(async () => {
  bootstrapTestDbInstance();
  db = createDirectDb(4);
  publisher = await createNativeStenographerExtractionPublisher({
    db: getSharedDirectDb(), selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
    commitmentKey: new Uint8Array(32).fill(19),
    semanticCommitmentKey: new Uint8Array(32).fill(23),
  });
});

afterAll(async () => {
  for (const fixture of [...liveFixtures]) {
    await cleanupFixture(fixture);
  }
  await db?.end();
});

async function makeFixture(label: string): Promise<Fixture> {
  const unique = randomUUID();
  const [user] = await db
    .insert(users)
    .values({
      name: `M230 rebuild ${label}`,
      email: `m230-rebuild-${unique}@integration.test`,
      handle: `m230_rebuild_${unique.replaceAll("-", "").slice(0, 12)}`,
    })
    .returning({ id: users.id });
  if (!user) throw new Error("failed to create user");
  const [userActor] = await db
    .insert(actors)
    .values({
      ownerId: user.id,
      displayName: "M230 rebuild human",
      kind: "user",
    })
    .returning({ id: actors.id });
  if (!userActor) throw new Error("failed to create user actor");
  const [agent] = await db
    .insert(agents)
    .values({ handle: `m230-rebuild-${unique}` })
    .returning({ id: agents.id });
  if (!agent) throw new Error("failed to create agent");
  const [agentActor] = await db
    .insert(actors)
    .values({
      ownerId: user.id,
      displayName: "M230 rebuild agent",
      kind: "agent",
      agentId: agent.id,
    })
    .returning({ id: actors.id });
  if (!agentActor) throw new Error("failed to create agent actor");
  const [namespace] = await db
    .insert(namespaces)
    .values({ scope: "private", label: `m230-rebuild-${unique}` })
    .returning({ id: namespaces.id });
  if (!namespace) throw new Error("failed to create namespace");
  const roomId = randomUUID();
  await db.insert(rooms).values({
    id: roomId,
    ownerId: user.id,
    type: "private",
    label: `M230 rebuild ${label}`,
    graphThreadId: `room:${roomId}`,
    namespaceId: namespace.id,
    humanActorIds: [userActor.id],
    createdBy: userActor.id,
  });
  await db.insert(roomMembers).values([
    {
      roomId,
      actorId: userActor.id,
      roomRole: "admin",
      joinedAt: BASE,
    },
    {
      roomId,
      actorId: agentActor.id,
      roomRole: "member",
      joinedAt: BASE,
    },
  ]);
  const [session] = await db
    .insert(sessions)
    .values({
      threadId: `m230-rebuild:${roomId}`,
      ownerId: user.id,
      personaId: "owner",
      agentId: agent.id,
      roomId,
      channel: "electron",
    })
    .returning({ id: sessions.id });
  if (!session) throw new Error("failed to create session");
  const [message] = await db
    .insert(sessionMessages)
    .values({
      sessionId: session.id,
      role: "user",
      content: "journal text before edit",
      fingerprint: `fp:v1:human:${randomUUID()}`,
      createdAt: MESSAGE_TIME,
    })
    .returning({ id: sessionMessages.id });
  if (!message) throw new Error("failed to create message");
  const fixture: Fixture = {
    userId: user.id,
    userActorId: userActor.id,
    agentId: agent.id,
    agentActorId: agentActor.id,
    namespaceId: namespace.id,
    roomId,
    sessionId: session.id,
    messageId: message.id,
  };
  liveFixtures.add(fixture);
  return fixture;
}

async function cleanupFixture(fixture: Fixture): Promise<void> {
  if (!liveFixtures.has(fixture)) return;
  await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, fixture.sessionId));
  await db.delete(sessions).where(eq(sessions.id, fixture.sessionId));
  await db.delete(roomMembers).where(eq(roomMembers.roomId, fixture.roomId));
  await db.delete(rooms).where(eq(rooms.id, fixture.roomId));
  await db.delete(namespaces).where(eq(namespaces.id, fixture.namespaceId));
  await db.delete(actors).where(eq(actors.id, fixture.agentActorId));
  await db.delete(agents).where(eq(agents.id, fixture.agentId));
  await db.delete(actors).where(eq(actors.id, fixture.userActorId));
  await db.delete(users).where(eq(users.id, fixture.userId));
  liveFixtures.delete(fixture);
}

async function readState(roomId: string) {
  const [state] = await db
    .select()
    .from(roomJournalState)
    .where(eq(roomJournalState.roomId, roomId));
  return state;
}

async function initializeFixtureJournal(fixture: Fixture): Promise<void> {
  await db.insert(roomJournalState).values({
    roomId: fixture.roomId,
    lastProcessedMessageId: 0,
    extractorVersion: "m219-v1",
    historicalBackfillStatus: "not_needed",
    createdAt: BASE,
    updatedAt: BASE,
  });
}

describe("M230 Room-journal rebuild (live Postgres)", () => {
  test("a historical rebuild reports time since cursor progress and detects a stalled cursor", async () => {
    const fixture = await makeFixture("rebuild-progress-health");
    try {
      await initializeFixtureJournal(fixture);
      const [remaining] = await db.insert(sessionMessages).values({
        sessionId: fixture.sessionId, role: "user", content: "next old message",
        fingerprint: `fp:v1:human:${randomUUID()}`, createdAt: SECOND_MESSAGE_TIME,
      }).returning({ id: sessionMessages.id });
      const status = (now: Date) => queryStenographerAdminStatus({ now, since: BASE, until: now }, db);
      const live = await status(REBUILD_TIME);
      expect(live.current.oldestOverdueMs).toBeGreaterThan(5 * 60_000);
      await db.update(roomJournalState).set({
        rebuildRequestedAt: REBUILD_TIME, rebuildTargetMessageId: remaining!.id,
      }).where(eq(roomJournalState.roomId, fixture.roomId));
      expect((await status(REBUILD_TIME)).current.oldestOverdueMs).toBe(0);

      const progressed = new Date(REBUILD_TIME.getTime() + 10 * 60_000);
      await db.update(roomJournalState).set({
        lastProcessedMessageId: fixture.messageId, lastProcessedAt: progressed,
      }).where(eq(roomJournalState.roomId, fixture.roomId));
      const active = await status(new Date(progressed.getTime() + 1_000));
      expect(active.current.dueRooms).toBeGreaterThan(0);
      expect(active.current.oldestOverdueMs).toBe(1_000);
      expect(active.health).toBe("delayed");

      const stalled = await status(new Date(progressed.getTime() + 5 * 60_000));
      expect(stalled.current.oldestOverdueMs).toBe(5 * 60_000);
      expect(stalled.health).toBe("degraded");
    } finally {
      await cleanupFixture(fixture);
    }
  });

  test("compaction becomes overdue only while its Room can run it outside a rebuild", async () => {
    const fixture = await makeFixture("rebuild-compaction-status");
    try {
      await initializeFixtureJournal(fixture);
      const status = () => queryStenographerAdminStatus({
        now: REBUILD_TIME, since: BASE, until: REBUILD_TIME,
      }, db);
      const before = await status();
      await db.update(roomJournalState).set({
        compactionDueAt: BASE,
        rebuildRequestedAt: FIRST_EDIT_TIME,
        rebuildTargetMessageId: fixture.messageId,
      }).where(eq(roomJournalState.roomId, fixture.roomId));
      const rebuilding = await status();
      expect((await compactionCandidateRooms(db, REBUILD_TIME)).map(row => row.roomId))
        .not.toContain(fixture.roomId);
      expect(rebuilding.current.rebuildingRooms).toBe(before.current.rebuildingRooms + 1);
      expect(rebuilding.compaction.awaitingRooms).toBe(before.compaction.awaitingRooms);
      expect(rebuilding.compaction.oldestOverdueMs).toBe(before.compaction.oldestOverdueMs);

      await db.update(roomJournalState).set({
        rebuildRequestedAt: null, rebuildTargetMessageId: null,
      }).where(eq(roomJournalState.roomId, fixture.roomId));
      const runnable = await status();
      expect((await compactionCandidateRooms(db, REBUILD_TIME)).map(row => row.roomId))
        .toContain(fixture.roomId);
      expect(runnable.compaction.awaitingRooms).toBe(before.compaction.awaitingRooms + 1);
      expect(runnable.compaction.oldestOverdueMs).toBeGreaterThanOrEqual(REBUILD_TIME.getTime() - BASE.getTime());
      expect(runnable.health).toBe("degraded");
    } finally {
      await cleanupFixture(fixture);
    }
  });

  test("compaction renewal cannot revive a lease that expired while waiting for a competing poll", async () => {
    const fixture = await makeFixture("slow-compaction-lock");
    try {
      await initializeFixtureJournal(fixture);
      const token = randomUUID();
      const expiry = new Date(Date.now() + 10_000);
      const claim = { roomId: fixture.roomId, leaseToken: token, providerLease: { durationMs: 1_500, expiresAt: expiry } };
      await db.update(roomJournalState).set({ compactionLeaseToken: token, compactionLeaseExpiresAt: expiry })
        .where(eq(roomJournalState.roomId, claim.roomId));
      expect(await renewStenographerProviderLease(db, claim)).toBe(true);
      expect((await readState(claim.roomId))?.leaseExpiresAt).toBeNull();

      const expiresWhileLocked = new Date(Date.now() + 180);
      let pending: Promise<boolean> | undefined;
      await db.transaction(async tx => {
        await tx.update(roomJournalState).set({ compactionLeaseExpiresAt: expiresWhileLocked })
          .where(eq(roomJournalState.roomId, claim.roomId));
        pending = renewStenographerProviderLease(db, claim);
        await new Promise(resolve => setTimeout(resolve, 300));
      });
      expect(await pending).toBe(false);
      expect((await readState(claim.roomId))?.compactionLeaseExpiresAt?.getTime()).toBe(expiresWhileLocked.getTime());
    } finally { await cleanupFixture(fixture); }
  });

  test.each(["live", "reclaimed", "interrupted", "never dispatched"] as const)(
    "a slow ordinary Journal provider call with a %s lease cannot duplicate or revive work", async scenario => {
      const fixture = await makeFixture("slow-provider");
      const leaseMs = 900;
      const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      try {
        await initializeFixtureJournal(fixture);
        const claim = await tryClaimRoom(db, fixture.roomId, new Date(), leaseMs, "live");
        if (!claim?.providerLease) throw new Error("missing live test claim");
        const initialDeadline = claim.providerLease.expiresAt;
        const otherToken = randomUUID();
        const controller = new AbortController();
        let calls = 0;
        let published = 0;
        const adapter = createOrdinaryStenographerIntentAdapter({
          db, claimExtraction: async () => claim,
          admitExtractionModel: async () => ({
            modelId: "test",
            assertCurrent: async () => {
              const state = await readState(claim.roomId);
              if (state?.leaseToken !== claim.leaseToken || !state.leaseExpiresAt || state.leaseExpiresAt <= new Date()) {
                throw new Error("lease lost before publication");
              }
            },
            invoke: async (_prompt, signal, onDispatch) => {
              if (scenario !== "never dispatched") { onDispatch?.(); calls++; }
              if (scenario === "interrupted") controller.abort();
              if (scenario === "reclaimed") {
                await db.update(roomJournalState).set({ leaseToken: otherToken, leaseExpiresAt: new Date(Date.now() + 15_000) })
                  .where(eq(roomJournalState.roomId, claim.roomId));
              }
              await pause(Math.max(0, initialDeadline.getTime() - Date.now()) + leaseMs / 2);
              if (scenario === "live") {
                const current = await readState(claim.roomId);
                expect(current?.leaseToken).toBe(claim.leaseToken);
                expect(current?.leaseExpiresAt?.getTime()).toBeGreaterThan(Date.now());
                expect(await tryClaimRoom(db, claim.roomId, new Date(), leaseMs, "live")).toBeNull();
              }
              signal?.throwIfAborted();
              return JSON.stringify({ operations: [] });
            },
          }),
          publishExtraction: async input => { published++; return publisher.publishExtraction(input); },
        });
        const prepared = await adapter.prepareExtraction({ roomId: claim.roomId, lane: "live",
          modelId: "test", now: new Date(), signal: controller.signal });
        const result = await prepared.publish({ revalidationToken: 1 });
        const state = await readState(claim.roomId);
        expect(calls).toBe(scenario === "never dispatched" ? 0 : 1);
        expect(published).toBe(scenario === "live" ? 1 : 0);
        expect(result.status === "completed").toBe(scenario === "live");
        expect(state?.lastProcessedMessageId).toBe(scenario === "live" ? fixture.messageId : 0);
        if (scenario === "reclaimed") expect(state?.leaseToken).toBe(otherToken);
        if (scenario === "interrupted") expect(state?.lastExtractionErrorCode).toBe("provider_outcome_unknown");
        expect(await renewStenographerProviderLease(db, claim)).toBe(false);
      } finally { await cleanupFixture(fixture); }
    },
  );

  test.each([
    ["openai:gpt-5.6-sol", "openai", "venice:test-model", "provider_refused", false],
    ["venice:test-model", "venice", "openai:gpt-5.6-sol", "provider_refused", false],
    ["openai:gpt-5.6-sol", "surplus", "venice:test-model", "no_sellers_for_model", false],
    ["openai:gpt-5.6-sol", "surplus", "venice:test-model", "no_sellers_for_model", true],
  ] as const)("rediscovers and fences a refused %s Journal attempt via %s", async (
    oldModel, route, configuredModel, refusal, earlierUnknown,
  ) => {
    const fixture = await makeFixture("automatic-provider-recovery");
    const binding = {
      version: 1, kind: "service", role: "memorySummarization",
      modelId: oldModel, inputCommitment: `hmac-sha256:${"B".repeat(42)}A`,
    } as const;
    try {
      // A prepared rebuild must resume the exact failed batch via normal
      // scheduling. Unprepared rebuilds still belong to transcript invalidation.
      await editHumanRoomMessage({
        roomId: fixture.roomId, messageId: fixture.messageId,
        callerUserId: fixture.userId, callerActorId: fixture.userActorId,
        content: "journal text after edit", expectedRevision: 0, now: FIRST_EDIT_TIME,
      });
      expect(await prepareNextJournalRebuild({ db, now: REBUILD_TIME })).toBe(fixture.roomId);
      const claim = await claimJournalRebuildExtraction(fixture.roomId, { db, now: REBUILD_TIME });
      if (!claim) throw new Error("expected a prepared rebuild claim");
      await db.update(roomJournalBatches).set({ acceptedModelBinding: binding })
        .where(eq(roomJournalBatches.id, claim.batchId));
      const usage = {
        roomId: fixture.roomId, callType: "room_stenographer",
        model: oldModel, provider: route, providerRoute: route, fundingKind: "service",
        endpoint: "/v1/chat/completions",
        metadata: { operationId: claim.batchId },
      } as const;
      const failedAt = new Date(REBUILD_TIME.getTime() + 1_000);
      if (earlierUnknown) {
        await db.insert(llmUsageEvents).values({
          ...usage, occurredAt: new Date(REBUILD_TIME.getTime() - 1_000),
          attemptOutcome: "unknown", costState: "unknown", failureCode: "outcome_unknown",
        });
      }
      await db.insert(llmUsageEvents).values({
        ...usage, occurredAt: failedAt, attemptOutcome: "failed", failureCode: refusal,
        costState: route === "surplus" ? "unknown" : "estimated",
      });
      await failExtraction({ claim, errorCode: "provider", modelId: oldModel, db, now: failedAt });
      const page = await readRoomJournalServiceRecoveryPage(db, { modelId: configuredModel, limit: 20 });
      const candidate = page.find(row => row.batchId === claim.batchId);
      if (!candidate) throw new Error("expected the failed rebuild batch on the recovery page");
      expect(await readRoomJournalServiceRecoveryPage(db, { modelId: oldModel, limit: 20 }))
        .not.toContainEqual(candidate);

      const now = new Date(failedAt.getTime() + 1_000);
      const result = await rebindRoomJournalFailedBatchServiceModel(db, { ...candidate, modelId: configuredModel, now });
      if (earlierUnknown) {
        expect(result).toMatchObject({ status: "blocked", reason: "attempt_outcome_not_refused" });
        await db.update(roomJournalState).set({ lastExtractionErrorCode: "provider_outcome_unknown" })
          .where(eq(roomJournalState.roomId, fixture.roomId));
        const health = await queryStenographerAdminStatus({ now, since: now, until: now, includeRecovery: true }, db);
        expect(health.recentFailures).toEqual([]);
        expect(health.health).toBe("degraded");
        expect(health.unresolvedProviderOutcomes).toBe(1);
        return;
      }
      expect(result).toEqual({ status: "queued", rebuildGeneration: candidate.expectedRebuildGeneration });
      expect(await rebindRoomJournalFailedBatchServiceModel(db, { ...candidate, modelId: configuredModel, now }))
        .toMatchObject({ status: "stale" });
      expect(await prepareNextJournalRebuild({ db, now })).toBe(fixture.roomId);
      const resumed = await claimJournalRebuildExtraction(fixture.roomId, { db, now });
      expect(resumed).toMatchObject({ batchId: claim.batchId, rebuildGeneration: claim.rebuildGeneration });
      expect(await db.select({ binding: roomJournalBatches.acceptedModelBinding })
        .from(roomJournalBatches).where(eq(roomJournalBatches.id, claim.batchId)))
        .toEqual([{ binding: { ...binding, modelId: configuredModel } }]);
    } finally {
      await db.delete(llmUsageEvents).where(eq(llmUsageEvents.roomId, fixture.roomId));
      await cleanupFixture(fixture);
    }
  });

  test("a locked Room leaves the next extraction claim available throughout contention", async () => {
    const blocked = await makeFixture("locked");
    const healthy = await makeFixture("independent");
    const holder = createDirectDb(1);
    let release!: () => void;
    let locked!: () => void;
    const lockedRoom = new Promise<void>(resolve => { locked = resolve; });
    const releaseRoom = new Promise<void>(resolve => { release = resolve; });
    let tx: Promise<unknown> | undefined;
    try {
      await initializeFixtureJournal(blocked);
      await initializeFixtureJournal(healthy);
      await db.update(roomJournalState).set({ updatedAt: new Date(0) }).where(eq(roomJournalState.roomId, blocked.roomId));
      tx = holder.transaction(async connection => {
        await connection.select({id: rooms.id}).from(rooms).where(eq(rooms.id, blocked.roomId)).for("update");
        locked();
        await releaseRoom;
      });
      await Promise.race([lockedRoom, tx]);
      const watchdog = setTimeout(release, 2000);
      try {
        expect((await claimNextExtraction({ db, now: FIRST_EXTRACTION_TIME, candidateLimit: 1 }))?.roomId).toBe(healthy.roomId);
      } finally { clearTimeout(watchdog); }
      release();
      await tx;
      expect((await claimNextExtraction({ db, now: FIRST_EXTRACTION_TIME }))?.roomId).toBe(blocked.roomId);
    } finally {
      release();
      await tx;
      await holder.$client.end();
      await cleanupFixture(healthy);
      await cleanupFixture(blocked);
    }
  });

  test("resumes a complete window beyond one thousand rows without an extra paid boundary", async () => {
    const fixture = await makeFixture("long-window");
    try {
      await initializeFixtureJournal(fixture);
      for (let offset = 0; offset < 1_001; offset += 250) {
        await db.insert(sessionMessages).values(
          Array.from({ length: Math.min(250, 1_001 - offset) }, (_, index) => ({
            sessionId: fixture.sessionId,
            role: "tool",
            content: `tool evidence ${offset + index}`,
            createdAt: new Date(MESSAGE_TIME.getTime() + offset + index + 1),
          })),
        );
      }
      const tail = await db.insert(sessionMessages).values(
        Array.from({ length: 4 }, (_, index) => ({
          sessionId: fixture.sessionId,
          role: "user",
          content: `later human ${index}`,
          fingerprint: `fp:v1:later:${randomUUID()}`,
          createdAt: new Date(MESSAGE_TIME.getTime() + 2_000 + index),
        })),
      ).returning({ id: sessionMessages.id });

      expect(await claimJournalRebuildExtraction(fixture.roomId, {
        db, now: FIRST_EXTRACTION_TIME,
      })).toBeNull();
      const firstProgress = (await readState(fixture.roomId))?.extractionScanProgress;
      expect(firstProgress).toMatchObject({ version: 1, live: {
        conversationalMessageCount: 1, completedThroughMessageId: null,
      }, historical: null });
      expect(typeof firstProgress?.live?.scannedThroughMessageId).toBe("number");
      expect(await claimJournalRebuildExtraction(fixture.roomId, {
        db, now: FIRST_EXTRACTION_TIME,
      })).toBeNull();
      const claim = await claimJournalRebuildExtraction(fixture.roomId, {
        db, now: FIRST_EXTRACTION_TIME,
      });
      expect(claim).toMatchObject({
        plan: { trigger: "count", throughMessageIdInclusive: tail.at(-1)!.id,
          conversationalMessageCount: 5 },
      });
      expect(claim?.sourceRows).toHaveLength(1_006);
      expect(await db.select({ id: roomJournalBatches.id }).from(roomJournalBatches)
        .where(eq(roomJournalBatches.roomId, fixture.roomId))).toHaveLength(1);
    } finally {
      await cleanupFixture(fixture);
    }
  });

  test("keeps live and historical scan checkpoints isolated while visits interleave", async () => {
    const fixture = await makeFixture("interleaved-lanes");
    try {
      await initializeFixtureJournal(fixture);
      let historicalTarget = fixture.messageId;
      for (let offset = 0; offset < 600; offset += 200) {
        const inserted = await db.insert(sessionMessages).values(
          Array.from({ length: 200 }, (_, index) => ({
            sessionId: fixture.sessionId,
            role: "tool",
            content: `historical tool ${offset + index}`,
            createdAt: new Date(MESSAGE_TIME.getTime() + offset + index + 1),
          })),
        ).returning({ id: sessionMessages.id });
        historicalTarget = inserted.at(-1)!.id;
      }
      await db.update(roomJournalState).set({
        lastProcessedMessageId: historicalTarget,
        historicalBackfillStatus: "pending",
        historicalBackfillCursorMessageId: 0,
        historicalBackfillTargetMessageId: historicalTarget,
      }).where(eq(roomJournalState.roomId, fixture.roomId));
      for (let offset = 0; offset < 600; offset += 200) {
        await db.insert(sessionMessages).values(
          Array.from({ length: 200 }, (_, index) => ({
            sessionId: fixture.sessionId,
            role: "tool",
            content: `live tool ${offset + index}`,
            createdAt: new Date(MESSAGE_TIME.getTime() + 1_000 + offset + index),
          })),
        );
      }
      const afterSilence = new Date(FIRST_EXTRACTION_TIME.getTime() + 5_000);
      expect((await advanceExtractionMetadataScan(
        db, fixture.roomId, afterSilence, "historical",
      )).ready).toBe(false);
      expect((await advanceExtractionMetadataScan(
        db, fixture.roomId, afterSilence, "live",
      )).ready).toBe(false);
      expect((await advanceExtractionMetadataScan(
        db, fixture.roomId, afterSilence, "historical",
      )).ready).toBe(true);
      expect((await advanceExtractionMetadataScan(
        db, fixture.roomId, afterSilence, "live",
      )).ready).toBe(true);

      const progress = (await readState(fixture.roomId))?.extractionScanProgress;
      expect(progress).toMatchObject({
        version: 1,
        historical: { cursorMessageId: 0, completedThroughMessageId: historicalTarget },
        live: { cursorMessageId: historicalTarget },
      });
      expect(typeof progress?.live?.completedThroughMessageId).toBe("number");
    } finally {
      await cleanupFixture(fixture);
    }
  });

  test("prepares a dirty Room through the typed cleanup transaction", async () => {
    const fixture = await makeFixture("typed-cleanup");
    try {
      await editHumanRoomMessage({
        roomId: fixture.roomId,
        messageId: fixture.messageId,
        callerUserId: fixture.userId,
        callerActorId: fixture.userActorId,
        content: "journal text after typed cleanup edit",
        expectedRevision: 0,
        now: FIRST_EDIT_TIME,
      });

      expect(
        await prepareNextJournalRebuild({ db, now: REBUILD_TIME }),
      ).toBe(fixture.roomId);
      expect(await readState(fixture.roomId)).toMatchObject({
        lastProcessedMessageId: 0,
        rebuildGeneration: 1,
        rebuildRequestedAt: FIRST_EDIT_TIME,
        rebuildTargetMessageId: fixture.messageId,
        leaseToken: null,
        leaseExpiresAt: null,
      });
    } finally {
      await cleanupFixture(fixture);
    }
  });

  test("completes a dirty Room whose private replay range is already empty", async () => {
    const fixture = await makeFixture("typed-complete");
    try {
      await db
        .update(roomMembers)
        .set({ joinedAt: FIRST_EDIT_TIME })
        .where(
          and(
            eq(roomMembers.roomId, fixture.roomId),
            eq(roomMembers.actorId, fixture.agentActorId),
          ),
        );
      await editHumanRoomMessage({
        roomId: fixture.roomId,
        messageId: fixture.messageId,
        callerUserId: fixture.userId,
        callerActorId: fixture.userActorId,
        content: "journal text with no private replay range",
        expectedRevision: 0,
        now: FIRST_EDIT_TIME,
      });

      expect(
        await prepareNextJournalRebuild({ db, now: REBUILD_TIME }),
      ).toBeNull();
      expect(await readState(fixture.roomId)).toMatchObject({
        lastProcessedMessageId: fixture.messageId,
        rebuildGeneration: 1,
        rebuildRequestedAt: null,
        rebuildTargetMessageId: null,
      });
    } finally {
      await cleanupFixture(fixture);
    }
  });

  test("replays edited transcript content and clears only the matching dirty generation", async () => {
    const fixture = await makeFixture("generation");
    try {
      await editHumanRoomMessage({
        roomId: fixture.roomId,
        messageId: fixture.messageId,
        callerUserId: fixture.userId,
        callerActorId: fixture.userActorId,
        content: "journal text after first edit",
        expectedRevision: 0,
        now: FIRST_EDIT_TIME,
      });

      expect(
        await prepareNextJournalRebuild({ db, now: REBUILD_TIME }),
      ).toBe(fixture.roomId);
      const firstClaim = await claimJournalRebuildExtraction(fixture.roomId, {
        db,
        now: REBUILD_TIME,
      });
      expect(firstClaim).not.toBeNull();
      expect(firstClaim?.rebuildGeneration).toBe(1);
      expect(firstClaim?.sourceRows.map((row) => row.text)).toEqual([
        "journal text after first edit",
      ]);

      const secondEditTime = new Date("2000-01-01T09:01:00.000Z");
      await editHumanRoomMessage({
        roomId: fixture.roomId,
        messageId: fixture.messageId,
        callerUserId: fixture.userId,
        callerActorId: fixture.userActorId,
        content: "journal text after second edit",
        expectedRevision: 1,
        now: secondEditTime,
      });
      const stalePublish = await publisher.publishExtraction({
        claim: firstClaim!,
        operations: [],
        modelId: null,
        now: new Date("2000-01-01T09:02:00.000Z"),
      });
      expect(stalePublish).toEqual({ published: false, eventsWritten: 0 });
      expect(await readState(fixture.roomId)).toMatchObject({
        rebuildGeneration: 2,
        rebuildRequestedAt: secondEditTime,
        rebuildTargetMessageId: null,
      });

      const secondRebuildTime = new Date("2000-01-01T10:00:00.000Z");
      expect(
        await prepareNextJournalRebuild({
          db,
          now: secondRebuildTime,
        }),
      ).toBe(fixture.roomId);
      const secondClaim = await claimJournalRebuildExtraction(fixture.roomId, {
        db,
        now: secondRebuildTime,
      });
      expect(secondClaim).not.toBeNull();
      expect(secondClaim?.rebuildGeneration).toBe(2);
      expect(secondClaim?.sourceRows.map((row) => row.text)).toEqual([
        "journal text after second edit",
      ]);
      const published = await publisher.publishExtraction({
        claim: secondClaim!,
        operations: [],
        modelId: null,
        now: new Date("2000-01-01T10:01:00.000Z"),
      });
      expect(published).toEqual({ published: true, eventsWritten: 0 });
      expect(await readState(fixture.roomId)).toMatchObject({
        lastProcessedMessageId: fixture.messageId,
        rebuildGeneration: 2,
        rebuildRequestedAt: null,
        rebuildTargetMessageId: null,
        leaseToken: null,
        leaseExpiresAt: null,
      });
    } finally {
      await cleanupFixture(fixture);
    }
  });

  test("publishes and advances a rebuild whose active journal exceeds the model input cap", async () => {
    const fixture = await makeFixture("oversized-active-journal");
    try {
      await initializeFixtureJournal(fixture);
      const additionalMessages = await db.insert(sessionMessages).values(
        Array.from({ length: 174 }, (_, index) => ({
          sessionId: fixture.sessionId,
          role: "user" as const,
          content: `rebuild source boundary ${index + 2}`,
          fingerprint: `fp:v1:human:${randomUUID()}`,
          createdAt: new Date(MESSAGE_TIME.getTime() + index + 1),
        })),
      ).returning({ id: sessionMessages.id });
      const allMessageIds = [
        fixture.messageId,
        ...additionalMessages.map((message) => message.id),
      ];
      expect(allMessageIds).toHaveLength(175);
      const rebuildTargetMessageId = allMessageIds.at(-1)!;

      await editHumanRoomMessage({
        roomId: fixture.roomId,
        messageId: rebuildTargetMessageId,
        callerUserId: fixture.userId,
        callerActorId: fixture.userActorId,
        content: "edited evidence must publish despite oversized journal context",
        expectedRevision: 0,
        now: FIRST_EDIT_TIME,
      });
      expect(await prepareNextJournalRebuild({ db, now: REBUILD_TIME }))
        .toBe(fixture.roomId);

      const prompts: string[] = [];
      let publishedDependencies:
        | readonly import("@nautilo/reflection/durable").DurableModelExposureDependency[]
        | undefined;
      const adapter = createOrdinaryStenographerIntentAdapter({
        db,
        now: () => REBUILD_TIME,
        createInvoker: () => (prompt) => {
          prompts.push(prompt);
          const invocation = prompts.length;
          return Promise.resolve(JSON.stringify({
            operations: invocation <= 34
              ? Array.from({ length: 5 }, (_, index) => ({
                  op: "append",
                  kind: "fact",
                  statement:
                    `journal event ${(invocation - 1) * 5 + index + 1}: ${"x".repeat(460)}`,
                  sourceMessageIds: ["M1"],
                }))
              : [{
                  op: "append",
                  kind: "fact",
                  statement: "The edited evidence remains current.",
                  sourceMessageIds: ["M1"],
                }],
          }));
        },
        publishExtraction: (input) => {
          publishedDependencies = input.modelExposureDependencies;
          return publisher.publishExtraction(input);
        },
      });
      let outcome: Awaited<ReturnType<
        Awaited<ReturnType<typeof adapter.prepareExtraction>>["publish"]
      >> | undefined;
      for (let pass = 0; pass < 40; pass += 1) {
        const prepared = await adapter.prepareExtraction({
          roomId: fixture.roomId,
          lane: "rebuild",
          modelId: "integration-stub",
          now: REBUILD_TIME,
          signal: new AbortController().signal,
        });
        const currentOutcome = await prepared.publish({ revalidationToken: 1 });
        outcome = currentOutcome;
        if ((await readState(fixture.roomId))?.rebuildRequestedAt === null) {
          break;
        }
      }
      const journalEvents = await db.select({
        id: roomEvents.id,
        sequence: roomEvents.sequence,
        sourceMessageIds: roomEvents.sourceMessageIds,
        projectionKind: roomEvents.projectionKind,
        recordId: roomEvents.recordId,
      }).from(roomEvents)
        .where(eq(roomEvents.roomId, fixture.roomId))
        .orderBy(roomEvents.sequence);
      expect(outcome).toMatchObject({
        status: "completed",
        metrics: { operations: 1, eventsWritten: 1 },
      });
      expect(prompts).toHaveLength(35);
      expect(Array.from(prompts.at(-1)!).length).toBeLessThanOrEqual(80_000);
      expect(prompts.at(-1)).not.toContain("E1 | fact |");
      expect(prompts.at(-1)).toContain("E170 | fact |");
      const dependencyRefs = (publishedDependencies ?? []).map((dependency) =>
        dependency.kind === "source"
          ? dependency.logicalSourceRef
          : dependency.recordRef
      );
      expect(dependencyRefs).not.toContain(
        journalEvents[0]!.id,
      );
      expect(dependencyRefs).toContain(
        journalEvents[169]!.id,
      );
      expect(await readState(fixture.roomId)).toMatchObject({
        lastProcessedMessageId: rebuildTargetMessageId,
        rebuildGeneration: 1,
        rebuildRequestedAt: null,
        rebuildTargetMessageId: null,
        leaseToken: null,
        leaseExpiresAt: null,
      });
      const finalEvent = journalEvents.at(-1);
      expect(finalEvent).toMatchObject({
        sequence: 171,
        sourceMessageIds: [allMessageIds[170]!],
        projectionKind: "native",
      });
      expect(typeof finalEvent?.recordId).toBe("string");
    } finally {
      const roomRecords = await db.select({ recordId: roomEvents.recordId }).from(roomEvents)
        .where(eq(roomEvents.roomId, fixture.roomId));
      const cleanupRecordRefs = roomRecords.flatMap(row => row.recordId ? [row.recordId] : []);
      if (cleanupRecordRefs.length > 0) {
        await db.delete(reflectionRecordSemanticWork)
          .where(inArray(
            reflectionRecordSemanticWork.recordId,
            cleanupRecordRefs,
          ));
        await db.update(reflectionRecords)
          .set({ disposition: "purged" })
          .where(inArray(reflectionRecords.recordId, cleanupRecordRefs));
      }
      await cleanupFixture(fixture);
    }
  });

  test.each(["source binding", "null source", "nested source", "malformed bytes"] as const)("isolates a broken Journal event (%s) from prompts and publications while fencing dependent operations", async damage => {
    const fixture = await makeFixture("isolated-event");
    try {
      await initializeFixtureJournal(fixture);
      const first = await tryClaimRoom(db, fixture.roomId, FIRST_EXTRACTION_TIME);
      if (!first) throw new Error("missing initial claim");
      await publisher.publishExtraction({
        claim: first, modelId: null, now: FIRST_EXTRACTION_TIME,
        operations: ["first observation", "broken observation", "third observation"].map(statement => ({
          op: "append" as const, kind: "fact" as const, statement, sourceMessageIds: [fixture.messageId],
        })),
      });
      const [firstEvent, broken, third] = await db.select().from(roomEvents)
        .where(eq(roomEvents.roomId, fixture.roomId)).orderBy(roomEvents.sequence);
      if (!firstEvent || !broken?.recordId || !third) throw new Error("missing seeded events");
      const [msg] = await db.insert(sessionMessages).values({
        sessionId: fixture.sessionId, role: "assistant", content: "Another observation",
        fingerprint: `fp:v1:assistant:${randomUUID()}`, createdAt: SECOND_MESSAGE_TIME,
      }).returning({ id: sessionMessages.id });
      if (!msg) throw new Error("missing second message");
      const recordId = broken.recordId;
      const [original] = await db.select({ bytes: reflectionRecordPayloadRepresentations.plaintextPayloadBytes })
        .from(reflectionRecordPayloadRepresentations)
        .where(and(eq(reflectionRecordPayloadRepresentations.recordId, recordId),
          eq(reflectionRecordPayloadRepresentations.representation, "ordinary"),
          eq(reflectionRecordPayloadRepresentations.representationGeneration, 1)));
      if (!original?.bytes) throw new Error("missing original Journal body");
      const setDamage = (repair: boolean) => db.transaction(async tx => {
        if (damage !== "malformed bytes") {
          await tx.execute(sql`select set_config('nautilo.stenographer_writer_version','2',true)`);
          const sourceMessageIds = repair ? [fixture.messageId]
            : damage === "null source" ? sql`array[null]::integer[]`
            : damage === "nested source" ? sql`array[[${fixture.messageId}::integer]]`
            : [msg.id];
          await tx.update(roomEvents).set({ sourceMessageIds })
            .where(eq(roomEvents.id, broken.id));
        } else {
          const generation = repair ? 3 : 2;
          await tx.insert(reflectionRecordPayloadRepresentations).values({
            recordId, representation: "ordinary", representationGeneration: generation, payloadVersion: 1,
            plaintextPayloadBytes: repair ? original.bytes : new Uint8Array([255]),
          });
          await tx.update(reflectionRecordPayloadRepresentationHeads)
            .set({ currentRepresentationGeneration: generation })
            .where(and(eq(reflectionRecordPayloadRepresentationHeads.recordId, recordId),
              eq(reflectionRecordPayloadRepresentationHeads.representation, "ordinary")));
        }
      });
      await setDamage(false);
      const readIsolation = () => db.select({
        id: roomJournalEventIsolations.eventId, reason: roomJournalEventIsolations.reason,
      }).from(roomJournalEventIsolations).where(eq(roomJournalEventIsolations.roomId, fixture.roomId));
      const claim = await tryClaimRoom(db, fixture.roomId, SECOND_EXTRACTION_TIME);
      if (!claim) throw new Error("broken context blocked the room");
      expect(claim.visibleEvents.map(event => event.id)).toEqual([firstEvent.id, third.id]);
      // Prompt reading and claim creation cannot mutate the repair observations.
      expect(await readIsolation()).toEqual([]);
      const dependencies = extractionModelExposureDependencies(claim);
      if (!dependencies) throw new Error("missing exact prompt exposure");

      // The Record codec also accepts an embedded NUL, which PostgreSQL jsonb cannot represent.
      const append = { op: "append" as const, kind: "fact" as const, statement: "independent\u0000result", sourceMessageIds: [msg.id] };
      const publication = { claim, modelId: null, now: SECOND_EXTRACTION_TIME, modelExposureDependencies: dependencies };
      expect(await publisher.publishExtraction({
        ...publication, operations: [append, { op: "resolve", eventSequence: broken.sequence,
          statement: "unsafe reference", sourceMessageIds: [msg.id] }],
      }).catch((error: unknown) => error)).toMatchObject({ message: "journal transition rejected: target_not_found" });
      expect(await publisher.publishExtraction({
        ...publication, operations: [append], modelExposureDependencies: [...dependencies, {
          kind: "record", recordRef: broken.recordId, observedProcessingGeneration: 1,
          terminalAuthorityLeafHandles: [fixture.namespaceId],
        }],
      }).catch((error: unknown) => error)).toMatchObject({ message: "Stenographer prompt evidence changed before native publication" });
      expect(await readIsolation()).toEqual([]); // A failed publication rolls back all changes.
      expect(await db.select({ id: roomEvents.id }).from(roomEvents)
        .where(eq(roomEvents.roomId, fixture.roomId))).toHaveLength(3);
      expect(await publisher.publishExtraction({
        ...publication, operations: [append, { op: "resolve", eventSequence: third.sequence,
          statement: "verified transition", sourceMessageIds: [msg.id] }],
      })).toEqual({ published: true, eventsWritten: 2 });
      const events = await db.select().from(roomEvents).where(eq(roomEvents.roomId, fixture.roomId)).orderBy(roomEvents.sequence);
      expect(events.map(event => event.sequence)).toEqual([1, 2, 3, 4, 5]);
      expect(events[1]?.status).toBe("active");
      expect(events[2]?.status).toBe("resolved");
      expect(events[4]?.resolvesEventId).toBe(third.id);
      expect(await publisher.publishExtraction({ ...publication, operations: [append] }))
        .toEqual({ published: false, eventsWritten: 0 });

      expect(await readIsolation()).toEqual([{ id: broken.id, reason: "invalid_record" }]);

      // Reopening the original record makes only its previously fenced target
      // available. The already published batch remains fenced by its lease.
      await setDamage(true);
      const [repairMessage] = await db.insert(sessionMessages).values({
        sessionId: fixture.sessionId, role: "assistant", content: "Resolve the recovered observation.",
        fingerprint: `fp:v1:assistant:${randomUUID()}`, createdAt: SECOND_EXTRACTION_TIME,
      }).returning({ id: sessionMessages.id });
      const repair = await tryClaimRoom(db, fixture.roomId, REBUILD_TIME);
      if (!repair || !repairMessage) throw new Error("missing post-repair claim");
      expect(repair.visibleEvents.map(event => event.id)).toContain(broken.id);
      const repairExposure = extractionModelExposureDependencies(repair);
      if (!repairExposure) throw new Error("missing post-repair exposure");
      expect(await publisher.publishExtraction({
        claim: repair, now: REBUILD_TIME, modelId: null,
        modelExposureDependencies: repairExposure,
        operations: [{ op: "resolve", eventSequence: broken.sequence,
          statement: "recovered observation resolved", sourceMessageIds: [repairMessage.id] }],
      })).toEqual({ published: true, eventsWritten: 1 });
      expect((await db.select({ resolves: roomEvents.resolvesEventId, sequence: roomEvents.sequence })
        .from(roomEvents).where(eq(roomEvents.roomId, fixture.roomId)).orderBy(roomEvents.sequence)).at(-1))
        .toEqual({ sequence: 6, resolves: broken.id });
      expect(await readIsolation()).toEqual([]);

      // A projection must keep the immutable predecessor and operation written
      // with the native successor, including when both candidate parents open.
      const successor = events[4]!;
      for (const link of [
        { resolvesEventId: null, supersedesEventId: null },
        { resolvesEventId: firstEvent.id, supersedesEventId: null },
        { resolvesEventId: null, supersedesEventId: third.id },
      ]) {
        await db.transaction(async tx => {
          await tx.execute(sql`select set_config('nautilo.stenographer_writer_version','2',true)`);
          await tx.update(roomEvents).set(link).where(eq(roomEvents.id, successor.id));
        });
        const history = await readOrdinaryStenographerPromptHistory(db, fixture.roomId, 0);
        expect(history.unavailableReasons.get(successor.id)).toBe("unverified_predecessor");
        expect(history.events.map(event => event.id)).not.toContain(successor.id);
        expect(history.events.map(event => event.id)).toContain(firstEvent.id);
      }
    } finally {
      const rows = await db.select({ recordId: roomEvents.recordId }).from(roomEvents)
        .where(eq(roomEvents.roomId, fixture.roomId));
      const recordIds = rows.flatMap(row => row.recordId ? [row.recordId] : []);
      if (recordIds.length > 0) {
        await db.delete(reflectionRecordSemanticWork).where(inArray(reflectionRecordSemanticWork.recordId, recordIds));
        await db.update(reflectionRecords).set({ disposition: "purged" }).where(inArray(reflectionRecords.recordId, recordIds));
        await db.delete(reflectionRecordPayloadRepresentationHeads)
          .where(inArray(reflectionRecordPayloadRepresentationHeads.recordId, recordIds));
        await db.delete(reflectionRecordPayloadRepresentations)
          .where(inArray(reflectionRecordPayloadRepresentations.recordId, recordIds));
      }
      await cleanupFixture(fixture);
    }
  });

  test("sunsets pending native Records across rebuild generations and settles stale Reflection work", async () => {
    const fixture = await makeFixture("quarantined-sunset");
    const recordRefs: string[] = [];
    const cleanupRecordRefs: string[] = [];
    try {
      await initializeFixtureJournal(fixture);
      const firstClaim = await claimNextExtraction({ db, now: FIRST_EXTRACTION_TIME });
      expect(firstClaim?.roomId).toBe(fixture.roomId);
      expect(await publisher.publishExtraction({
        claim: firstClaim!,
        operations: [{
          op: "append",
          kind: "fact",
          statement: "Journal evidence before the edit.",
          sourceMessageIds: [fixture.messageId],
        }],
        modelId: null,
        now: FIRST_EXTRACTION_TIME,
      })).toEqual({ published: true, eventsWritten: 1 });

      const [secondMessage] = await db.insert(sessionMessages).values({
        sessionId: fixture.sessionId,
        role: "assistant",
        content: "Dependent journal evidence before the edit",
        fingerprint: `fp:v1:assistant:${randomUUID()}`,
        createdAt: SECOND_MESSAGE_TIME,
      }).returning({ id: sessionMessages.id });
      if (!secondMessage) throw new Error("failed to create dependent message");

      const [firstEvent] = await db.select({ recordId: roomEvents.recordId })
        .from(roomEvents)
        .where(eq(roomEvents.roomId, fixture.roomId));
      if (firstEvent?.recordId == null) throw new Error("missing first native Journal Record");
      recordRefs.push(firstEvent.recordId);
      cleanupRecordRefs.push(firstEvent.recordId);

      const secondClaim = await claimNextExtraction({ db, now: SECOND_EXTRACTION_TIME });
      expect(secondClaim?.roomId).toBe(fixture.roomId);
      expect(await publisher.publishExtraction({
        claim: secondClaim!,
        operations: [{
          op: "append",
          kind: "fact",
          statement: "Journal evidence depending on the earlier Record.",
          sourceMessageIds: [secondMessage.id],
        }],
        modelExposureDependencies: [{
          kind: "record",
          recordRef: firstEvent.recordId,
          observedProcessingGeneration: 1,
          terminalAuthorityLeafHandles: [fixture.namespaceId],
        }],
        modelId: null,
        now: SECOND_EXTRACTION_TIME,
      })).toEqual({ published: true, eventsWritten: 1 });

      const events = await db.select({
        recordId: roomEvents.recordId,
        sequence: roomEvents.sequence,
      }).from(roomEvents)
        .where(eq(roomEvents.roomId, fixture.roomId))
        .orderBy(roomEvents.sequence);
      expect(events).toHaveLength(2);
      const targetRecordRef = events[1]?.recordId;
      if (targetRecordRef == null) throw new Error("missing dependent native Journal Record");
      recordRefs.push(targetRecordRef);
      cleanupRecordRefs.push(targetRecordRef);
      expect(await db.select()
        .from(reflectionRecordAuthorityDependencies)
        .where(and(
          eq(reflectionRecordAuthorityDependencies.recordId, targetRecordRef),
          eq(reflectionRecordAuthorityDependencies.dependencyRecordId, firstEvent.recordId),
        ))).toHaveLength(1);

      const handle = await verifyRecordProductPostgresHandle(
        createRecordProductPostgresConnection(getSharedDirectDb()),
      );
      const commitments = createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(61));
      const beforeDeadline = new PostgresSemanticWorkStore({
        handle,
        commitments,
        clock: () => QUARANTINE_TIME,
      });
      const quarantine = (recordRef: string) => db.update(reflectionRecordSemanticWork).set({
        state: "quarantined",
        attemptCount: 8,
        quarantineRound: 1,
        recoveryPolicyVersion: 2,
        nextAttemptAt: null,
        recoverAfter: TARGET_RECOVERY_TIME,
        failureCode: "authority_unavailable",
        updatedAt: QUARANTINE_TIME,
      }).where(eq(reflectionRecordSemanticWork.recordId, recordRef));
      await quarantine(firstEvent.recordId);
      // Advance the dependent Record through the production checkpoint path.
      for (const stage of ["authority_projection", "search_projection"] as const) {
        const work = await beforeDeadline.claimNext();
        expect(work).toMatchObject({ status: "claimed", claim: { recordRef: targetRecordRef, stage } });
        if (work.status !== "claimed") throw new Error("expected dependent Record claim");
        expect(await beforeDeadline.checkpoint({
          claim: work.claim, completedStage: stage,
        })).toMatchObject({ status: "accepted" });
      }
      await quarantine(targetRecordRef);

      await editHumanRoomMessage({
        roomId: fixture.roomId,
        messageId: fixture.messageId,
        callerUserId: fixture.userId,
        callerActorId: fixture.userActorId,
        content: "Journal evidence after the edit",
        expectedRevision: 0,
        now: DEPENDENT_EDIT_TIME,
      });
      const staleRecords = await db.select({
        recordId: reflectionRecords.recordId,
        lifecycle: reflectionRecords.lifecycle,
      }).from(reflectionRecords)
        .where(inArray(reflectionRecords.recordId, recordRefs))
        .orderBy(reflectionRecords.recordId);
      expect(staleRecords).toHaveLength(recordRefs.length);
      for (const recordRef of recordRefs) {
        expect(staleRecords.find(record => record.recordId === recordRef)?.lifecycle)
          .toBe("stale");
      }
      expect(await db.select()
        .from(reflectionRecordSuccessors)
        .where(inArray(reflectionRecordSuccessors.predecessorRecordId, recordRefs)))
        .toHaveLength(0);
      expect(await db.select({ state: roomJournalRecordRebuildRetirements.state })
        .from(roomJournalRecordRebuildRetirements)
        .where(eq(roomJournalRecordRebuildRetirements.roomId, fixture.roomId)))
        .toEqual([{ state: "pending" }, { state: "pending" }]);

      // A stale record is still owned by the unfinished rebuild.
      expect(await beforeDeadline.claimNext()).toEqual({ status: "empty" });

      await editHumanRoomMessage({
        roomId: fixture.roomId,
        messageId: fixture.messageId,
        callerUserId: fixture.userId,
        callerActorId: fixture.userActorId,
        content: "Journal evidence after the second edit",
        expectedRevision: 1,
        now: SECOND_DEPENDENT_EDIT_TIME,
      });
      expect(await readState(fixture.roomId)).toMatchObject({
        rebuildGeneration: 2,
        rebuildRequestedAt: SECOND_DEPENDENT_EDIT_TIME,
      });
      expect(await db.select({
        rebuildGeneration: roomJournalRecordRebuildRetirements.rebuildGeneration,
        recordId: roomJournalRecordRebuildRetirements.recordId,
        state: roomJournalRecordRebuildRetirements.state,
      }).from(roomJournalRecordRebuildRetirements)
        .where(eq(roomJournalRecordRebuildRetirements.roomId, fixture.roomId))
        .orderBy(
          roomJournalRecordRebuildRetirements.rebuildGeneration,
          roomJournalRecordRebuildRetirements.recordId,
        ))
        .toEqual([1, 2].flatMap(rebuildGeneration => [...recordRefs].sort().map(recordId => ({
          rebuildGeneration,
          recordId,
          state: "pending",
        }))));

      expect(await prepareNextJournalRebuild({ db, now: REBUILD_TIME }))
        .toBe(fixture.roomId);
      const rebuildClaim = await claimJournalRebuildExtraction(fixture.roomId, {
        db,
        now: REBUILD_TIME,
      });
      expect(rebuildClaim).not.toBeNull();
      expect(await publisher.publishExtraction({
        claim: rebuildClaim!,
        operations: [{
          op: "append",
          kind: "fact",
          statement: "Current Journal evidence after the rebuild.",
          sourceMessageIds: [fixture.messageId],
        }],
        modelId: null,
        now: REBUILD_TIME,
      })).toEqual({ published: true, eventsWritten: 1 });
      expect(await readState(fixture.roomId)).toMatchObject({
        rebuildGeneration: 2,
        rebuildRequestedAt: null,
        rebuildTargetMessageId: null,
      });
      const [survivor] = await db.select({
        recordId: roomEvents.recordId,
      }).from(roomEvents)
        .where(and(
          eq(roomEvents.roomId, fixture.roomId),
          eq(roomEvents.status, "active"),
        ));
      if (survivor?.recordId == null) throw new Error("missing current rebuild survivor");
      cleanupRecordRefs.push(survivor.recordId);
      expect(recordRefs).not.toContain(survivor.recordId);
      expect(await db.select({ lifecycle: reflectionRecords.lifecycle })
        .from(reflectionRecords)
        .where(eq(reflectionRecords.recordId, survivor.recordId)))
        .toEqual([{ lifecycle: "current" }]);
      await db.update(reflectionRecordSemanticWork).set({
        nextAttemptAt: DEPENDENCY_RECOVERY_TIME,
      }).where(eq(reflectionRecordSemanticWork.recordId, survivor.recordId));
      const sunsetRecords = await db.select({
        recordId: reflectionRecords.recordId,
        lifecycle: reflectionRecords.lifecycle,
      }).from(reflectionRecords)
        .where(inArray(reflectionRecords.recordId, recordRefs))
        .orderBy(reflectionRecords.recordId);
      expect(sunsetRecords).toHaveLength(recordRefs.length);
      for (const recordRef of recordRefs) {
        expect(sunsetRecords.find(record => record.recordId === recordRef)?.lifecycle)
          .toBe("sunset");
      }
      expect(await db.select({
        rebuildGeneration: roomJournalRecordRebuildRetirements.rebuildGeneration,
        state: roomJournalRecordRebuildRetirements.state,
      })
        .from(roomJournalRecordRebuildRetirements)
        .where(eq(roomJournalRecordRebuildRetirements.roomId, fixture.roomId))
        .orderBy(roomJournalRecordRebuildRetirements.rebuildGeneration))
        .toEqual([1, 1, 2, 2].map(rebuildGeneration => ({
          rebuildGeneration,
          state: "sunset",
        })));

      // A saved model attempt retains its original reconciliation deadline.
      await db.update(reflectionRecordSemanticWork).set({
        acceptedModelBinding: {
          version: 1, kind: "service", role: "memoryReflection", modelId: "service-model",
          inputCommitment: `hmac-sha256:${"W".repeat(43)}`,
        },
        acceptedModelBindingGeneration: reflectionRecordSemanticWork.generation,
      }).where(inArray(reflectionRecordSemanticWork.recordId, recordRefs));
      expect(await beforeDeadline.claimNext()).toEqual({ status: "empty" });
      await db.update(reflectionRecordSemanticWork).set({
        acceptedModelBinding: null, acceptedModelBindingGeneration: null,
      }).where(inArray(reflectionRecordSemanticWork.recordId, recordRefs));

      // The replacement has also become runnable. It was serviced after the
      // retirements and cannot indefinitely push their free settlement behind
      // the old quarantine deadlines.
      await db.update(reflectionRecordSemanticWork).set({
        nextAttemptAt: QUARANTINE_TIME,
        updatedAt: QUARANTINE_TIME,
      }).where(eq(reflectionRecordSemanticWork.recordId, survivor.recordId));
      const semanticWork = beforeDeadline;
      const recoveredStages = new Map<string, string>();
      for (let index = 0; index < recordRefs.length; index += 1) {
        const recovered = await semanticWork.claimNext();
        expect(recovered).toMatchObject({
          status: "claimed",
          claim: {
            recoveredFromQuarantine: true,
          },
        });
        if (recovered.status !== "claimed") throw new Error("expected scheduled recovery claim");
        recoveredStages.set(recovered.claim.recordRef, recovered.claim.stage);
        expect(await semanticWork.settleCurrentState({ claim: recovered.claim }))
          .toMatchObject({
            status: "settled",
            reason: "record_lifecycle_obsolete",
          });
      }
      expect(recoveredStages.get(targetRecordRef)).toBe("organization");
      expect(recoveredStages.get(firstEvent.recordId)).toBe("authority_projection");
      expect(await db.select({
        recordId: reflectionRecordSemanticWork.recordId,
        state: reflectionRecordSemanticWork.state,
        completionOutcome: reflectionRecordSemanticWork.completionOutcome,
        recoverAfter: reflectionRecordSemanticWork.recoverAfter,
      }).from(reflectionRecordSemanticWork)
        .where(inArray(reflectionRecordSemanticWork.recordId, recordRefs))
        .orderBy(reflectionRecordSemanticWork.recordId))
        .toEqual([...recordRefs].sort().map(recordId => ({
          recordId,
          state: "complete",
          completionOutcome: "record_lifecycle_obsolete",
          recoverAfter: null,
        })));
      expect(await db.select({
        lifecycle: reflectionRecords.lifecycle,
        semanticWorkState: reflectionRecordSemanticWork.state,
      })
        .from(reflectionRecords)
        .innerJoin(
          reflectionRecordSemanticWork,
          eq(reflectionRecordSemanticWork.recordId, reflectionRecords.recordId),
        )
        .where(eq(reflectionRecords.recordId, survivor.recordId)))
        .toEqual([{ lifecycle: "current", semanticWorkState: "due" }]);
      const next = await semanticWork.claimNext();
      expect(next).toMatchObject({ status: "claimed", claim: { recordRef: survivor.recordId } });
      if (next.status === "claimed") {
        expect(await semanticWork.pause({ claim: next.claim })).toMatchObject({ status: "accepted" });
      }
    } finally {
      if (cleanupRecordRefs.length > 0) {
        await db.update(reflectionRecords)
          .set({ disposition: "purged" })
          .where(inArray(reflectionRecords.recordId, cleanupRecordRefs));
      }
      await cleanupFixture(fixture);
    }
  });

  test("reads a retired native Journal predecessor only through its canonical edge", async () => {
    const fixture = await makeFixture("retired-predecessor");
    const recordRefs: string[] = [];
    try {
      await db.insert(serverAdmission).values({ userId: fixture.userId, admitted: true });
      await initializeFixtureJournal(fixture);
      const firstClaim = await claimNextExtraction({ db, now: FIRST_EXTRACTION_TIME });
      expect(firstClaim?.roomId).toBe(fixture.roomId);
      expect(await publisher.publishExtraction({
        claim: firstClaim!,
        operations: [{
          op: "append",
          kind: "fact",
          statement: "Original Journal evidence.",
          sourceMessageIds: [fixture.messageId],
        }],
        modelId: null,
        now: FIRST_EXTRACTION_TIME,
      })).toEqual({ published: true, eventsWritten: 1 });

      const [originalEvent] = await db.select({
        recordId: roomEvents.recordId,
        sequence: roomEvents.sequence,
      }).from(roomEvents)
        .where(eq(roomEvents.roomId, fixture.roomId));
      if (originalEvent?.recordId == null) throw new Error("missing original native Journal Record");
      recordRefs.push(originalEvent.recordId);
      const [originalRecord] = await db.select({
        processingGeneration: reflectionRecords.processingGeneration,
      }).from(reflectionRecords)
        .where(eq(reflectionRecords.recordId, originalEvent.recordId));
      if (originalRecord === undefined) throw new Error("missing original Record generation");
      const oldDependency = {
        kind: "record" as const,
        recordRef: originalEvent.recordId,
        observedProcessingGeneration: originalRecord.processingGeneration,
        terminalAuthorityLeafHandles: [fixture.namespaceId],
      };

      const [secondMessage] = await db.insert(sessionMessages).values({
        sessionId: fixture.sessionId,
        role: "assistant",
        content: "Corrected Journal evidence",
        fingerprint: `fp:v1:assistant:${randomUUID()}`,
        createdAt: SECOND_MESSAGE_TIME,
      }).returning({ id: sessionMessages.id });
      if (!secondMessage) throw new Error("failed to create replacement message");
      const secondClaim = await claimNextExtraction({ db, now: SECOND_EXTRACTION_TIME });
      expect(secondClaim?.roomId).toBe(fixture.roomId);
      expect(await publisher.publishExtraction({
        claim: secondClaim!,
        operations: [{
          op: "supersede",
          eventSequence: originalEvent.sequence,
          kind: "fact",
          statement: "Corrected Journal evidence.",
          sourceMessageIds: [secondMessage.id],
        }],
        modelId: null,
        now: SECOND_EXTRACTION_TIME,
      })).toEqual({ published: true, eventsWritten: 1 });
      const successorEvents = await db.select({ recordId: roomEvents.recordId })
        .from(roomEvents)
        .where(eq(roomEvents.roomId, fixture.roomId));
      recordRefs.push(...successorEvents.flatMap(event => event.recordId === null
        || event.recordId === originalEvent.recordId ? [] : [event.recordId]));

      const runtime = await createProductionReflectionMemoryRuntime({
        db: getSharedDirectDb(),
        selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
        commitmentKey: new Uint8Array(32).fill(67),
        maintenanceGate: { isAcceptingWork: async () => false },
        resolveModelId: () => "integration:no-model-call",
        recordEmbedding: {
          embed: async () => ({
            status: "available",
            embedding: {
              provenance: {
                provider: "openai",
                canonicalModel: "text-embedding-3-small",
                dimensions: 1_536,
                contractVersion: 1,
              },
              vector: Array.from({ length: 1_536 }, () => 0),
            },
          }),
        },
      });
      expect(await runtime.readMemoryEvidenceRecord(oldDependency)).toBeNull();
      expect(await runtime.readRetiredJournalPredecessor(oldDependency, fixture.roomId))
        .toMatchObject({
          recordRef: originalEvent.recordId,
          lifecycle: "superseded",
          processingGeneration: originalRecord.processingGeneration + 1,
        });
      expect(await runtime.readHistoricalJournalEvidenceRecord(oldDependency))
        .toMatchObject({
          recordRef: originalEvent.recordId,
          lifecycle: "superseded",
          processingGeneration: originalRecord.processingGeneration + 1,
        });
      expect(await runtime.readRetiredJournalPredecessor(oldDependency, randomUUID()))
        .toBeNull();
      expect(await runtime.readRetiredJournalPredecessor({
        ...oldDependency,
        observedProcessingGeneration: oldDependency.observedProcessingGeneration + 1,
      }, fixture.roomId)).toBeNull();

      await db.insert(reflectionRecordAuthorityBlocks).values({
        blockId: `integration-journal-block:${fixture.roomId}`,
        recordId: originalEvent.recordId,
        disposition: "blocked",
      });
      expect(await runtime.readRetiredJournalPredecessor(oldDependency, fixture.roomId))
        .toBeNull();
      expect(await runtime.readHistoricalJournalEvidenceRecord(oldDependency))
        .toBeNull();
    } finally {
      // Authority blocks are immutable. Retire the fixture Records so later
      // workers cannot claim them.
      if (recordRefs.length > 0) {
        await db.update(reflectionRecords)
          .set({ disposition: "purged" })
          .where(inArray(reflectionRecords.recordId, recordRefs));
      }
      await cleanupFixture(fixture);
    }
  });

  test("a failed rebuild remains dirty, releases its lease, and is retryable", async () => {
    const fixture = await makeFixture("retry");
    try {
      await editHumanRoomMessage({
        roomId: fixture.roomId,
        messageId: fixture.messageId,
        callerUserId: fixture.userId,
        callerActorId: fixture.userActorId,
        content: "edited content survives retry",
        expectedRevision: 0,
        now: FIRST_EDIT_TIME,
      });
      expect(
        await prepareNextJournalRebuild({ db, now: REBUILD_TIME }),
      ).toBe(fixture.roomId);
      const claim = await claimJournalRebuildExtraction(fixture.roomId, {
        db,
        now: REBUILD_TIME,
      });
      expect(claim).not.toBeNull();

      await failExtraction({
        claim: claim!,
        errorCode: "provider",
        modelId: "integration-stub",
        db,
        now: new Date("2000-01-01T09:01:00.000Z"),
      });
      const failed = await readState(fixture.roomId);
      expect(failed).toMatchObject({
        rebuildGeneration: 1,
        rebuildRequestedAt: FIRST_EDIT_TIME,
        rebuildTargetMessageId: fixture.messageId,
        leaseToken: null,
        leaseExpiresAt: null,
        extractionFailureCount: 1,
        lastExtractionErrorCode: "provider",
      });

      const retryTime = new Date("2000-01-01T09:20:00.000Z");
      expect(
        await prepareNextJournalRebuild({ db, now: retryTime }),
      ).toBe(fixture.roomId);
      const retry = await claimJournalRebuildExtraction(fixture.roomId, {
        db,
        now: retryTime,
      });
      expect(retry).not.toBeNull();
      expect(retry?.attemptCount).toBe(2);
      expect(retry?.sourceRows.map((row) => row.text)).toEqual([
        "edited content survives retry",
      ]);
      const published = await publisher.publishExtraction({
        claim: retry!,
        operations: [],
        modelId: null,
        now: new Date("2000-01-01T09:21:00.000Z"),
      });
      expect(published.published).toBe(true);
      expect(await readState(fixture.roomId)).toMatchObject({
        rebuildRequestedAt: null,
        rebuildTargetMessageId: null,
        extractionFailureCount: 0,
      });
    } finally {
      await cleanupFixture(fixture);
    }
  });

  test("an unavailable proof with enabled owners backs off without bypassing the retry deadline", async () => {
    const fixture = await makeFixture("unavailable-journal-evidence");
    const now = new Date("2001-01-01T00:00:00.000Z");
    try {
      await initializeFixtureJournal(fixture);
      const original = await tryClaimRoom(db, fixture.roomId, now);
      if (!original) throw new Error("expected a live extraction claim");
      expect(original.sourceRows.some(row => row.sourceOwnerId === fixture.userId)).toBeTrue();
      await failExtraction({ claim: original, errorCode: "input_authority_unavailable", modelId: null, db, now });
      const retryAt = new Date(+now + 15_000);
      const failed = await readState(fixture.roomId);
      expect(failed?.extractionRetryAfter).toEqual(retryAt);
      expect(failed?.extractionAuthorizationWaitLane).toBeNull();
      expect(failed?.extractionScanProgress?.authorityHold).toBeUndefined();
      const tooSoon = new Date(+retryAt - 1);
      expect(await candidateRoomIds(db, tooSoon)).not.toContain(fixture.roomId);
      expect(await tryClaimRoom(db, fixture.roomId, tooSoon)).toBeNull();
      expect(await candidateRoomIds(db, retryAt)).toContain(fixture.roomId);
      const retry = await tryClaimRoom(db, fixture.roomId, retryAt);
      if (!retry) throw new Error("expected recheck at the retry deadline");
      expect(retry.batchId).toBe(original.batchId);
      expect(retry.attemptCount).toBe(2);
      await failExtraction({ claim: retry, errorCode: "input_authority_unavailable", modelId: null, db, now: retryAt });
      expect((await readState(fixture.roomId))?.extractionRetryAfter).toEqual(new Date(+retryAt + 30_000));
      expect(await db.select({ id: llmUsageEvents.id }).from(llmUsageEvents)
        .where(eq(llmUsageEvents.roomId, fixture.roomId))).toEqual([]);
    } finally {
      await cleanupFixture(fixture);
    }
  });

  test("parks legacy high-attempt disabled-source windows without starving another Room", async () => {
    const held = await makeFixture("disabled-source-high-attempt");
    const healthy = await makeFixture("disabled-source-independent");
    const now = new Date("2001-01-01T00:00:00.000Z");
    try {
      await initializeFixtureJournal(held);
      await initializeFixtureJournal(healthy);
      const original = await tryClaimRoom(db, held.roomId, now);
      if (!original) throw new Error("expected legacy hold fixture claim");
      await failExtraction({
        claim: original,
        errorCode: "input_authority_unavailable",
        modelId: null,
        db,
        now,
      });
      await db.update(roomJournalBatches).set({
        status: "failed",
        attemptCount: 1_001,
        errorCode: "input_authority_unavailable",
        lastErrorAt: now,
        lastErrorAttempt: 1_001,
      }).where(eq(roomJournalBatches.id, original.batchId));
      await db.update(roomJournalState).set({
        leaseToken: null,
        leaseExpiresAt: null,
        extractionFailureCount: 1_001,
        extractionRetryAfter: new Date("2001-01-02T00:00:00.000Z"),
        lastExtractionErrorCode: "input_authority_unavailable",
        lastExtractionErrorAt: now,
        extractionScanProgress: null,
        extractionAuthorizationWaitLane: null,
        extractionAuthorizationWaitingSince: null,
      }).where(eq(roomJournalState.roomId, held.roomId));
      await db.update(users).set({ disabledAt: now })
        .where(eq(users.id, held.userId));

      for (let poll = 0; poll < 3; poll += 1) {
        expect(await candidateRoomIds(db, now)).not.toContain(held.roomId);
      }
      expect((await tryClaimRoom(db, healthy.roomId, now))?.roomId)
        .toBe(healthy.roomId);
      const [unchanged] = await db.select({
        attemptCount: roomJournalBatches.attemptCount,
      }).from(roomJournalBatches).where(eq(roomJournalBatches.id, original.batchId));
      expect(unchanged?.attemptCount).toBe(1_001);
      expect(await db.select({ id: llmUsageEvents.id }).from(llmUsageEvents)
        .where(eq(llmUsageEvents.roomId, held.roomId))).toEqual([]);

      await db.update(users).set({ disabledAt: null })
        .where(eq(users.id, held.userId));
      expect(await candidateRoomIds(db, now)).not.toContain(held.roomId);
      expect(await candidateRoomIds(
        db,
        new Date("2001-01-02T00:00:00.001Z"),
      )).toContain(held.roomId);
      const [stillUnchanged] = await db.select({
        attemptCount: roomJournalBatches.attemptCount,
      }).from(roomJournalBatches).where(eq(roomJournalBatches.id, original.batchId));
      expect(stillUnchanged?.attemptCount).toBe(1_001);
    } finally {
      await db.delete(llmUsageEvents).where(eq(llmUsageEvents.roomId, held.roomId));
      await db.update(users).set({ disabledAt: null })
        .where(eq(users.id, held.userId));
      await cleanupFixture(healthy);
      await cleanupFixture(held);
    }
  });

  test("scopes disabled-source holds to exact selected messages", async () => {
    const fixture = await makeFixture("disabled-source-exact-scope");
    const suffix = randomUUID();
    const [historicalUser] = await db.insert(users).values({
      name: "Historical disabled source",
      email: `historical-disabled-${suffix}@integration.test`,
      handle: `historical_disabled_${suffix.replaceAll("-", "").slice(0, 12)}`,
    }).returning({ id: users.id });
    if (!historicalUser) throw new Error("failed to create historical source owner");
    const [historicalSession] = await db.insert(sessions).values({
      threadId: `m230-historical-disabled:${suffix}`,
      ownerId: historicalUser.id,
      personaId: "owner",
      roomId: fixture.roomId,
      channel: "electron",
    }).returning({ id: sessions.id });
    if (!historicalSession) throw new Error("failed to create historical session");
    let currentMessageId: number | null = null;
    const now = new Date("2001-02-01T00:00:00.000Z");
    try {
      await initializeFixtureJournal(fixture);
      const [historicalMessage] = await db.insert(sessionMessages).values({
        sessionId: historicalSession.id,
        role: "user",
        content: "already processed disabled participant text",
        fingerprint: `fp:v1:human:${randomUUID()}`,
        createdAt: new Date("2000-01-01T08:01:30.000Z"),
      }).returning({ id: sessionMessages.id });
      if (!historicalMessage) throw new Error("failed to create historical message");
      const [currentMessage] = await db.insert(sessionMessages).values({
        sessionId: fixture.sessionId,
        role: "user",
        content: "selected current input",
        fingerprint: `fp:v1:human:${randomUUID()}`,
        createdAt: new Date("2000-01-01T08:02:00.000Z"),
      }).returning({ id: sessionMessages.id });
      if (!currentMessage) throw new Error("failed to create selected message");
      currentMessageId = currentMessage.id;
      await db.update(roomJournalState).set({
        lastProcessedMessageId: historicalMessage.id,
        extractionScanProgress: null,
      }).where(eq(roomJournalState.roomId, fixture.roomId));
      await db.update(users).set({ disabledAt: now }).where(inArray(users.id, [
        fixture.userId,
        historicalUser.id,
      ]));

      expect(await tryClaimRoom(db, fixture.roomId, now)).toBeNull();
      expect(await candidateRoomIds(db, now)).not.toContain(fixture.roomId);
      expect(await db.select({ id: roomJournalBatches.id }).from(roomJournalBatches)
        .where(eq(roomJournalBatches.roomId, fixture.roomId))).toEqual([]);

      await db.update(users).set({ disabledAt: null })
        .where(eq(users.id, fixture.userId));
      expect(await candidateRoomIds(db, now)).toContain(fixture.roomId);

      await db.update(sessionMessages).set({ content: null })
        .where(eq(sessionMessages.id, currentMessage.id));
      expect(await tryClaimRoom(db, fixture.roomId, now)).toBeNull();
      expect(await candidateRoomIds(db, now)).toContain(fixture.roomId);

      await db.update(sessionMessages).set({ content: "changed selected input" })
        .where(eq(sessionMessages.id, currentMessage.id));
      await db.update(users).set({ disabledAt: now })
        .where(eq(users.id, fixture.userId));
      expect(await tryClaimRoom(db, fixture.roomId, now)).toBeNull();
      expect(await candidateRoomIds(db, now)).not.toContain(fixture.roomId);
      await db.delete(sessionMessages).where(eq(sessionMessages.id, currentMessage.id));
      currentMessageId = null;
      const afterDeletion = await queryStenographerAdminStatus({
        now,
        since: now,
        until: now,
        includeAuthorityHolds: true,
      }, db);
      expect(afterDeletion.disabledSourceOwnerRooms).toBe(0);
    } finally {
      await db.update(users).set({ disabledAt: null }).where(inArray(users.id, [
        fixture.userId,
        historicalUser.id,
      ]));
      if (currentMessageId !== null) {
        await db.delete(sessionMessages).where(eq(sessionMessages.id, currentMessageId));
      }
      await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, historicalSession.id));
      await db.delete(sessions).where(eq(sessions.id, historicalSession.id));
      await db.delete(users).where(eq(users.id, historicalUser.id));
      await cleanupFixture(fixture);
    }
  });

  test("a rebuild preserves invalid-output replay proof across restored input authority", async () => {
    const fixture = await makeFixture("authority-retry");
    const invalidOutputTime = new Date("2000-01-01T09:00:30.000Z");
    const invalidOutputRetryTime = new Date("2000-01-01T09:00:45.000Z");
    const authorityFailureTime = new Date("2000-01-01T09:01:00.000Z");
    const beforeRetryTime = new Date("2000-01-01T09:01:29.999Z");
    const recentFailures = async (now: Date) =>
      (await queryStenographerAdminStatus({ now, since: REBUILD_TIME, until: now }, db)).recentFailures;
    try {
      await editHumanRoomMessage({
        roomId: fixture.roomId,
        messageId: fixture.messageId,
        callerUserId: fixture.userId,
        callerActorId: fixture.userActorId,
        content: "edited content waits for restored authority",
        expectedRevision: 0,
        now: FIRST_EDIT_TIME,
      });
      expect(
        await prepareNextJournalRebuild({ db, now: REBUILD_TIME }),
      ).toBe(fixture.roomId);
      const claim = await claimJournalRebuildExtraction(fixture.roomId, {
        db,
        now: REBUILD_TIME,
      });
      expect(claim).not.toBeNull();

      await db.insert(llmUsageEvents).values({
        roomId: fixture.roomId, callType: "room_stenographer", model: "openai:gpt-5.6-sol",
        provider: "openai", fundingKind: "service", providerRoute: "openai",
        providerRequestId: randomUUID(), endpoint: "/v1/chat/completions",
        attemptOutcome: "succeeded", costState: "estimated", estimatedCostUsd: "0.01",
        metadata: { operationId: claim!.batchId },
      });
      await failExtraction({
        claim: claim!,
        errorCode: "invalid_output",
        modelId: "openai:gpt-5.6-sol",
        db,
        now: invalidOutputTime,
      });
      expect((await recentFailures(invalidOutputTime)).map((failure) => failure.errorCode)).toEqual(["invalid_output"]);
      expect(
        await prepareNextJournalRebuild({ db, now: invalidOutputRetryTime }),
      ).toBe(fixture.roomId);
      const authorityClaim = await claimJournalRebuildExtraction(fixture.roomId, {
        db,
        now: invalidOutputRetryTime,
      });
      expect(authorityClaim).not.toBeNull();
      expect(authorityClaim?.batchId).toBe(claim?.batchId);
      expect(authorityClaim?.attemptCount).toBe(2);
      expect(authorityClaim?.previousModelResultKnownNonusable).toBeTrue();

      await db.update(users)
        .set({ disabledAt: authorityFailureTime })
        .where(eq(users.id, fixture.userId));
      await failExtraction({
        claim: authorityClaim!,
        errorCode: "input_authority_unavailable",
        modelId: null,
        db,
        now: authorityFailureTime,
      });
      const [deferredBatch] = await db.select({
        errorCode: roomJournalBatches.errorCode,
        lastErrorAt: roomJournalBatches.lastErrorAt,
        lastErrorAttempt: roomJournalBatches.lastErrorAttempt,
        lastErrorModelId: roomJournalBatches.lastErrorModelId,
      }).from(roomJournalBatches)
        .where(eq(roomJournalBatches.id, claim!.batchId));
      expect(deferredBatch).toEqual({
        errorCode: "invalid_output",
        lastErrorAt: invalidOutputTime,
        lastErrorAttempt: 1,
        lastErrorModelId: "openai:gpt-5.6-sol",
      });
      expect(await readState(fixture.roomId)).toMatchObject({
        rebuildGeneration: 1,
        rebuildRequestedAt: FIRST_EDIT_TIME,
        rebuildTargetMessageId: fixture.messageId,
        leaseToken: null,
        leaseExpiresAt: null,
        extractionFailureCount: 2,
        extractionRetryAfter: null,
        lastExtractionErrorCode: "input_authority_unavailable",
        extractionAuthorizationWaitLane: "rebuild",
        extractionScanProgress: {
          authorityHold: {
            lane: "rebuild",
            sources: [{
              messageId: fixture.messageId,
              sourceOwnerId: fixture.userId,
            }],
          },
        },
      });
      const deferredFailures = await recentFailures(authorityFailureTime);
      expect(deferredFailures.map((failure) => failure.errorCode)).toEqual(["input_authority_unavailable", "invalid_output"]);
      expect(deferredFailures[0]).toMatchObject({ occurredAt: authorityFailureTime.toISOString(), attemptCount: 2 });
      const heldStatus = await queryStenographerAdminStatus({
        now: beforeRetryTime,
        since: REBUILD_TIME,
        until: beforeRetryTime,
        includeAuthorityHolds: true,
      }, db);
      expect(heldStatus.disabledSourceOwnerRooms).toBe(1);
      expect(heldStatus.current).toMatchObject({
        dueRooms: 0,
        retryingRooms: 0,
        rebuildingRooms: 0,
      });
      expect(heldStatus.health).toBe("delayed");

      for (let poll = 0; poll < 3; poll += 1) {
        expect(
          await prepareNextJournalRebuild({ db, now: beforeRetryTime }),
        ).toBeNull();
        expect(await claimJournalRebuildExtraction(fixture.roomId, {
          db,
          now: beforeRetryTime,
        })).toBeNull();
      }
      const [heldBatch] = await db.select({
        attemptCount: roomJournalBatches.attemptCount,
      }).from(roomJournalBatches).where(eq(roomJournalBatches.id, claim!.batchId));
      expect(heldBatch?.attemptCount).toBe(2);

      await db.update(users)
        .set({ disabledAt: null })
        .where(eq(users.id, fixture.userId));
      const restoredStatus = await queryStenographerAdminStatus({
        now: beforeRetryTime,
        since: REBUILD_TIME,
        until: beforeRetryTime,
        includeAuthorityHolds: true,
      }, db);
      expect(restoredStatus.disabledSourceOwnerRooms).toBe(0);
      expect(restoredStatus.current.rebuildingRooms).toBe(1);
      expect(
        await prepareNextJournalRebuild({ db, now: beforeRetryTime }),
      ).toBe(fixture.roomId);
      const retry = await claimJournalRebuildExtraction(fixture.roomId, {
        db,
        now: beforeRetryTime,
      });
      expect(retry).not.toBeNull();
      expect(retry?.batchId).toBe(claim?.batchId);
      expect(retry?.attemptCount).toBe(3);
      expect(retry?.previousModelResultKnownNonusable).toBeTrue();
      expect(retry?.plan.fromMessageIdExclusive).toBe(0);
      expect(retry?.plan.throughMessageIdInclusive).toBe(fixture.messageId);
      expect(retry?.sourceRows.map((row) => row.text)).toEqual([
        "edited content waits for restored authority",
      ]);

      expect(await publisher.publishExtraction({
        claim: retry!,
        operations: [],
        modelId: null,
        now: new Date("2000-01-01T09:01:31.000Z"),
      })).toEqual({ published: true, eventsWritten: 0 });
      expect(await readState(fixture.roomId)).toMatchObject({
        rebuildRequestedAt: null,
        rebuildTargetMessageId: null,
        extractionFailureCount: 0,
        extractionRetryAfter: null,
      });
      expect((await recentFailures(new Date("2000-01-01T09:01:31.000Z"))).map((failure) => failure.errorCode))
        .toEqual([]);
    } finally {
      await db.delete(llmUsageEvents).where(eq(llmUsageEvents.roomId, fixture.roomId));
      await db.update(users)
        .set({ disabledAt: null })
        .where(eq(users.id, fixture.userId));
      await cleanupFixture(fixture);
    }
  });
});
