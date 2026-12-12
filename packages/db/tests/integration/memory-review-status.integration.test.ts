import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDirectDb } from "../../src/config/direct-database";
import { queryMemoryReviewStatus, retryFailedMemoryReviews } from "../../src/queries/memory-review-status";
import { sql, eq } from "drizzle-orm";
import { admitMemoryReviewSourceInTx, MEMORY_REVIEW_OWNER_RETIRED } from "../../src/queries/memory-review";
import { memoryReviewOwnerRetirements, memoryReviewTurns } from "../../src/schema/memory-review";
import { actors, agents, namespaces, roomMembers, rooms, sessions, sessionMessages, users } from "../../src/schema";
import { bootstrapTestDbInstance } from "../../src/testing/instance-guard";

let db: ReturnType<typeof createDirectDb>;
beforeAll(() => {
  bootstrapTestDbInstance();
  // Use an already-migrated instance; fixtures below live only in temporary tables.
  db = createDirectDb();
});
afterAll(async () => { await db?.end(); });

test("an older transcript writer stages new sources without reopening a retired Memory generation", async () => {
  await db.transaction(async (tx) => {
    const [guard] = await tx.execute<{ installed: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.memory_review_turns'::regclass
          AND tgname = 'guard_retired_memory_turn'
          AND NOT tgisinternal AND tgenabled IN ('O', 'A')) AS installed`);
    expect(guard?.installed).toBe(true);
    await tx.execute(sql`CREATE TEMP TABLE memory_review_turns
      (LIKE public.memory_review_turns INCLUDING DEFAULTS) ON COMMIT DROP`);
    await tx.execute(sql`CREATE TRIGGER guard_retired_memory_turn BEFORE UPDATE ON memory_review_turns
      FOR EACH ROW WHEN (OLD.hold_fingerprint = 'retired:disabled-owner:v1')
      EXECUTE FUNCTION public.guard_retired_memory_turn()`);
    const [retired] = await tx.insert(memoryReviewTurns).values({
      sessionId: crypto.randomUUID(), agentId: crypto.randomUUID(), roomId: crypto.randomUUID(),
      ownerId: crypto.randomUUID(), actorId: crypto.randomUUID(), accessScope: "namespace",
      threadId: "isolated-upgrade", checkpointThreadId: "isolated-upgrade", turnId: "isolated-upgrade",
      sourceIds: [1, 3], firstMessageId: 1, hasHuman: 2,
      state: "interrupted", attemptId: crypto.randomUUID(),
      failurePhase: "input", failureCode: "source_changed", holdFingerprint: MEMORY_REVIEW_OWNER_RETIRED,
    }).returning();
    const byId = eq(memoryReviewTurns.id, retired!.id);
    const stale = await tx.update(memoryReviewTurns).set({
      state: "completed", leaseUntil: new Date(), attemptId: crypto.randomUUID(),
    }).where(byId).returning();
    expect(stale).toHaveLength(0);
    expect(await tx.select().from(memoryReviewTurns).where(byId)).toEqual([retired!]);

    // Model the conflict update from the previous server release. This path
    // used receipt_id alone to decide if a turn needed a new generation.
    const [fresh] = await tx.update(memoryReviewTurns).set({
      state: "pending", sourceIds: [1, 3, 14, 22], hasHuman: 3,
      attemptId: null, failurePhase: null, failureCode: null,
    }).where(byId).returning();
    expect(fresh).toMatchObject({
      state: "pending", sourceIds: [14, 22], firstMessageId: 14, hasHuman: 1,
      attemptId: null, failureCode: null, holdFingerprint: null, acceptedModelBinding: null,
    });
    expect(fresh?.generationId).not.toBe(retired?.generationId);
    const [continued] = await tx.update(memoryReviewTurns).set({ state: "completed" })
      .where(byId).returning();
    expect(continued).toMatchObject({ state: "completed", generationId: fresh?.generationId, sourceIds: [14, 22] });
  });
});

test("native retirement persists source exclusions after old and current writers advance the same turn", async () => {
  const rollback = new Error("rollback native retirement fixture");
  const finished = await db.transaction(async (tx) => {
    const threadId = crypto.randomUUID();
    const [owner] = await tx.insert(users).values({
      name: "Retirement fixture", email: `memory-retirement-${threadId}@example.invalid`,
    }).returning();
    const [agent] = await tx.insert(agents).values({ handle: `retirement-${threadId}` }).returning();
    const [namespace] = await tx.insert(namespaces).values({ scope: "test", label: threadId }).returning();
    const [room] = await tx.insert(rooms).values({
      ownerId: owner!.id, namespaceId: namespace!.id, graphThreadId: threadId, type: "private", label: threadId,
    }).returning();
    const [humanActor, agentActor] = await tx.insert(actors).values([
      { ownerId: owner!.id, kind: "user", displayName: "Human fixture" },
      { ownerId: owner!.id, kind: "agent", displayName: "Agent fixture", agentId: agent!.id },
    ]).returning();
    await tx.insert(roomMembers).values([
      { roomId: room!.id, actorId: humanActor!.id },
      { roomId: room!.id, actorId: agentActor!.id },
    ]);
    const [session] = await tx.insert(sessions).values({
      threadId, ownerId: owner!.id, agentId: agent!.id, roomId: room!.id,
    }).returning();
    const coordinates = {
      sessionId: session!.id, roomId: room!.id, ownerId: owner!.id, agentId: agent!.id,
      actorId: humanActor!.id, accessScope: "namespace", threadId, checkpointThreadId: threadId,
    };
    const [original, fresh, later, restored] = await tx.insert(sessionMessages).values([
      { sessionId: session!.id, role: "user", humanTurnId: "original-review" },
      { sessionId: session!.id, role: "user", humanTurnId: "fresh-review" },
      { sessionId: session!.id, role: "user", humanTurnId: "later-review" },
      { sessionId: session!.id, role: "user", humanTurnId: "restored-review" },
    ]).returning({ id: sessionMessages.id });
    const retire = async (turnId: string, messageId: number) => {
      const [retired] = await tx.insert(memoryReviewTurns).values({
        ...coordinates, turnId, sourceIds: [messageId], firstMessageId: messageId, hasHuman: 1,
        attemptId: crypto.randomUUID(), state: "interrupted", failureCode: "source_changed",
        failurePhase: "input", holdFingerprint: MEMORY_REVIEW_OWNER_RETIRED,
      }).returning();
      // Use the old audit shape. The trigger must snapshot the exact source.
      const [audit] = await tx.insert(memoryReviewOwnerRetirements).values({
        turnId: retired!.id, generationId: retired!.generationId, attemptId: retired!.attemptId!,
        ownerId: owner!.id, disabledAt: new Date(), authorizedBy: owner!.id,
        sourceCommitment: "test", previewCommitment: "test", policyVersion: 1,
      }).returning();
      expect(audit?.retiredSourceIds).toEqual([messageId]);
      return retired!;
    };
    const retired = await retire("original-review", original!.id);
    const restoredTurn = await retire("restored-review", restored!.id);
    const target = eq(memoryReviewTurns.id, retired.id);
    const oldAppend = (sourceIds: number[], hasHuman: number) => tx.update(memoryReviewTurns).set({
      sourceIds, firstMessageId: sourceIds[0]!, state: "pending", hasHuman, attemptId: null, leaseUntil: null,
      failurePhase: null, failureCode: null,
    }).where(target).returning();
    const [staged] = await oldAppend([original!.id, fresh!.id], 2);
    expect(staged).toMatchObject({ sourceIds: [fresh!.id], firstMessageId: fresh!.id, hasHuman: 1 });
    expect(staged?.generationId).not.toBe(retired.generationId);
    const [leased] = await tx.update(memoryReviewTurns).set({
      leaseUntil: new Date(Date.now() + 60_000), state: "completed", attemptId: crypto.randomUUID(),
    }).where(target).returning();

    const [agentRole] = await tx.execute<{ allowed: boolean }>(sql`
      SELECT pg_has_role(session_user, 'nautilo_agent', 'SET') AS allowed`);
    if (agentRole?.allowed) {
      await tx.execute(sql`SET LOCAL ROLE nautilo_agent`);
      await tx.execute(sql`SELECT set_config('app.current_agent_id', ${agent!.id}, true),
        set_config('app.current_user_id', ${owner!.id}, true)`);
    }
    expect(await oldAppend([original!.id, fresh!.id], 2)).toEqual([]);
    await admitMemoryReviewSourceInTx(tx, {
      ...coordinates, turnId: "original-review", existingSourceMessageIds: [original!.id],
    });
    expect(await tx.select().from(memoryReviewTurns).where(target)).toEqual([leased!]);
    const [mixed] = await oldAppend([original!.id, fresh!.id, later!.id], 3);
    expect(mixed).toMatchObject({
      generationId: staged?.generationId, firstMessageId: fresh!.id, sourceIds: [fresh!.id, later!.id], hasHuman: 2,
    });
    if (agentRole?.allowed) await tx.execute(sql`RESET ROLE`);

    const generationId = crypto.randomUUID();
    const reopen = () => tx.update(memoryReviewTurns).set({
      generationId, state: "completed", holdFingerprint: null, attemptId: null, failureCode: null, failurePhase: null,
    }).where(eq(memoryReviewTurns.id, restoredTurn.id)).returning();
    expect(await reopen()).toEqual([]);
    await tx.execute(sql`SELECT set_config('nautilo.memory_owner_reopen_generation', ${generationId}, true)`);
    expect(await reopen()).toMatchObject([{ generationId, sourceIds: [restored!.id], state: "completed" }]);
    throw rollback;
  }).catch((error: unknown) => error);
  expect(finished).toBe(rollback);
});

test("Postgres resolves variadic status projection parameters and returns the public contract", async () => {
  const now = new Date("2026-09-05T12:00:00.000Z");
  const since = new Date("2026-09-04T12:00:00.000Z");
  for (const enabled of [true, false]) {
    const status = await queryMemoryReviewStatus(db, {
      now, since, until: now, enabled, threshold: 10,
      model: { id: null, provider: null, source: "conductor", available: false },
      encryption: { mode: "ordinary", available: true },
    });
    expect(status.generatedAt).toBe(now.toISOString());
    expect(status.window).toEqual({ since: since.toISOString(), until: now.toISOString() });
    expect(status.enabled).toBe(enabled);
    expect(status.health).toBe(enabled ? "unavailable" : "paused");
    expect(status.model.id).toBeNull();
  }
});


test("failed and gap-separated work report and retry only independently eligible batches", async () => {
  await db.transaction(async (tx) => {
    // Exact production column types, with session-local tables so retry cannot
    // touch existing work on a populated QA instance. Commit drops both tables.
    await tx.execute(sql`CREATE TEMP TABLE memory_review_turns (LIKE public.memory_review_turns INCLUDING DEFAULTS) ON COMMIT DROP`);
    await tx.execute(sql`CREATE TEMP TABLE memory_review_receipts (LIKE public.memory_review_receipts INCLUDING DEFAULTS) ON COMMIT DROP`);
    const now = new Date();
    const id = crypto.randomUUID();
    await tx.insert(memoryReviewTurns).values({
      id, sessionId: crypto.randomUUID(), agentId: crypto.randomUUID(), roomId: crypto.randomUUID(),
      ownerId: crypto.randomUUID(), actorId: crypto.randomUUID(), accessScope: "namespace",
      threadId: "isolated-retry-regression", checkpointThreadId: "isolated-retry-regression", turnId: "failed-turn",
      sourceIds: [1], firstMessageId: 1, hasHuman: 10, state: "completed", completedAt: now,
      attemptId: crypto.randomUUID(), leaseUntil: null, failureCode: "provider_failed", failurePhase: "model",
      retryAt: new Date(now.getTime() - 1),
    });
    const input = {
      now, since: now, until: now, enabled: true, threshold: 10,
      model: { id: "fixture:model", provider: "fixture", source: "conductor" as const, available: true },
      encryption: { mode: "ordinary" as const, available: true },
    };
    const failed = await queryMemoryReviewStatus(tx, input);
    expect(failed.current.processing).toBe(0);
    expect(failed.current.due).toBe(1);
    expect(failed.health).toBe("delayed");
    expect(failed.current.safelyRetryable).toBe(1);
    expect(await retryFailedMemoryReviews(tx, now)).toEqual({ requested: 1 });
    expect(await retryFailedMemoryReviews(tx, now)).toEqual({ requested: 0 });
    expect((await queryMemoryReviewStatus(tx, input)).current.safelyRetryable).toBe(0);
    await tx.update(memoryReviewTurns).set({ failureCode: "provider_failed", leaseUntil: new Date(now.getTime() + 1) }).where(eq(memoryReviewTurns.id, id));
    expect((await queryMemoryReviewStatus(tx, input)).current.safelyRetryable).toBe(0);
    expect(await retryFailedMemoryReviews(tx, now)).toEqual({ requested: 0 });
    await tx.update(memoryReviewTurns).set({ failureCode: "publication_uncertain", leaseUntil: null }).where(eq(memoryReviewTurns.id, id));
    expect((await queryMemoryReviewStatus(tx, input)).current.safelyRetryable).toBe(0);
    expect(await retryFailedMemoryReviews(tx, now)).toEqual({ requested: 0 });
    await tx.delete(memoryReviewTurns);
    const sessionId = crypto.randomUUID();
    const agentId = crypto.randomUUID();
    const roomId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const actorId = crypto.randomUUID();
    const unknownAttemptId = crypto.randomUUID();
    const scope = {
      sessionId, agentId, roomId, ownerId, actorId,
      accessScope: "namespace",
      threadId: "isolated-gap-regression",
      checkpointThreadId: "isolated-gap-regression",
      completedAt: now,
      state: "completed" as const,
      hasHuman: 1,
    };
    await tx.insert(memoryReviewTurns).values([
      ...Array.from({ length: 10 }, (_, index) => ({
        ...scope,
        turnId: `unknown-${index}`,
        sourceIds: [index + 1],
        firstMessageId: index + 1,
        attemptId: unknownAttemptId,
        failureCode: "provider_outcome_unknown",
        failurePhase: "model",
      })),
      ...Array.from({ length: 10 }, (_, index) => ({
        ...scope,
        turnId: `later-${index}`,
        sourceIds: [index + 11],
        firstMessageId: index + 11,
      })),
      {
        ...scope,
        turnId: "later-safe-retry",
        sourceIds: [21],
        firstMessageId: 21,
        attemptId: crypto.randomUUID(),
        failureCode: "iteration_exhausted",
        failurePhase: "model",
      },
    ]);
    const dueInput = {
      now, since: now, until: now, enabled: true, threshold: 10,
      model: { id: "fixture:model", provider: "fixture", source: "conductor" as const, available: true },
      encryption: { mode: "ordinary" as const, available: true },
    };
    const due = await queryMemoryReviewStatus(tx, dueInput);
    expect(due.current.due).toBe(1);
    expect(due.current.blocked).toBe(0);
    expect(due.current.safelyRetryable).toBe(1);
    expect(due.health).toBe("delayed");
    await tx.update(memoryReviewTurns).set({ leaseUntil: new Date(now.getTime() + 60_000) })
      .where(eq(memoryReviewTurns.turnId, "later-safe-retry"));
    const processing = await queryMemoryReviewStatus(tx, dueInput);
    expect(processing.current.processing).toBe(1);
    expect(processing.current.due).toBe(0);
    expect(processing.current.safelyRetryable).toBe(0);
    await tx.update(memoryReviewTurns).set({ leaseUntil: null })
      .where(eq(memoryReviewTurns.turnId, "later-safe-retry"));
    expect(await retryFailedMemoryReviews(tx, now)).toEqual({ requested: 1 });
    const unknown = await tx.select({ failureCode: memoryReviewTurns.failureCode })
      .from(memoryReviewTurns).where(eq(memoryReviewTurns.turnId, "unknown-0"));
    expect(unknown).toEqual([{ failureCode: "provider_outcome_unknown" }]);

    await tx.delete(memoryReviewTurns);
    const barrierScope = {
      sessionId: crypto.randomUUID(), agentId: crypto.randomUUID(), roomId: crypto.randomUUID(),
      ownerId: crypto.randomUUID(), actorId: crypto.randomUUID(), accessScope: "namespace",
      threadId: "isolated-status-barrier", checkpointThreadId: "isolated-status-barrier",
      completedAt: now, state: "completed" as const, hasHuman: 1,
    };
    const invalidAttemptId = crypto.randomUUID();
    await tx.insert(memoryReviewTurns).values([
      ...Array.from({ length: 5 }, (_, index) => ({
        ...barrierScope, turnId: `before-barrier-${index}`,
        sourceIds: [index + 1], firstMessageId: index + 1,
      })),
      {
        ...barrierScope, turnId: "failed-barrier", sourceIds: [6], firstMessageId: 6,
        attemptId: invalidAttemptId, failureCode: "invalid_proposal", failurePhase: "model",
      },
      ...Array.from({ length: 6 }, (_, index) => ({
        ...barrierScope, turnId: `after-barrier-${index}`,
        sourceIds: [index + 7], firstMessageId: index + 7,
      })),
    ]);
    const invalidBarrier = await queryMemoryReviewStatus(tx, dueInput);
    expect(invalidBarrier.current.due).toBe(0);
    expect(invalidBarrier.current.blocked).toBe(1);
    await tx.update(memoryReviewTurns).set({
      state: "awaiting", completedAt: null, failureCode: null, failurePhase: null,
    }).where(eq(memoryReviewTurns.turnId, "failed-barrier"));
    const pendingBarrier = await queryMemoryReviewStatus(tx, dueInput);
    expect(pendingBarrier.current.due).toBe(0);
    expect(pendingBarrier.current.blocked).toBe(1);
    await tx.update(memoryReviewTurns).set({
      state: "completed", completedAt: now,
      failureCode: "provider_outcome_unknown", failurePhase: "model",
    }).where(eq(memoryReviewTurns.turnId, "failed-barrier"));
    const shortIndependentSegment = await queryMemoryReviewStatus(tx, dueInput);
    expect(shortIndependentSegment.current.due).toBe(0);
    expect(shortIndependentSegment.current.blocked).toBe(1);
    await tx.insert(memoryReviewTurns).values(Array.from({ length: 4 }, (_, index) => ({
      ...barrierScope, turnId: `after-gap-due-${index}`,
      sourceIds: [index + 13], firstMessageId: index + 13,
    })));
    const dueAfterGap = await queryMemoryReviewStatus(tx, dueInput);
    expect(dueAfterGap.current.due).toBe(1);
    expect(dueAfterGap.current.blocked).toBe(0);

    for (const failureCode of ["source_changed", "input_too_large"]) {
      await tx.update(memoryReviewTurns).set({ failureCode, failurePhase: "input",
        holdFingerprint: "a".repeat(64), retryAt: now }).where(eq(memoryReviewTurns.turnId, "failed-barrier"));
      const observed = await queryMemoryReviewStatus(tx, { ...dueInput, includeRecovery: true });
      expect(observed.heldTurns).toEqual({ sourceChanged: Number(failureCode === "source_changed"),
        inputTooLarge: Number(failureCode === "input_too_large") });
      expect(observed.current.due).toBe(1);
      expect(observed.current.safelyRetryable).toBe(0);
      expect((await queryMemoryReviewStatus(tx, dueInput)).heldTurns).toBeUndefined();
      expect(await retryFailedMemoryReviews(tx, now)).toEqual({ requested: 0 });
    }
    await tx.update(memoryReviewTurns).set({ sourceIds: [6, 7] }).where(eq(memoryReviewTurns.turnId, "after-barrier-0"));
    expect((await queryMemoryReviewStatus(tx, dueInput)).current.due).toBe(0);

    // Retirement closes this generation only. A later turn that reuses one of
    // its sources stays behind the same barrier enforced by the native worker.
    await tx.update(memoryReviewTurns).set({
      state: "interrupted", failurePhase: "input", failureCode: "source_changed",
      holdFingerprint: MEMORY_REVIEW_OWNER_RETIRED, retryAt: null,
    }).where(eq(memoryReviewTurns.turnId, "failed-barrier"));
    const retired = await queryMemoryReviewStatus(tx, { ...dueInput, includeRecovery: true });
    expect(retired.heldTurns?.sourceChanged).toBe(0);
    expect(retired.current.due).toBe(0);
    expect(retired.current.blocked).toBe(1);
    await tx.update(memoryReviewTurns).set({ sourceIds: [7] }).where(eq(memoryReviewTurns.turnId, "after-barrier-0"));
    expect((await queryMemoryReviewStatus(tx, dueInput)).current.due).toBe(1);
  });
});
