import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDirectDb } from "../../src/config/direct-database";
import { queryMemoryReviewStatus, retryFailedMemoryReviews } from "../../src/queries/memory-review-status";
import { sql, eq } from "drizzle-orm";
import { MEMORY_REVIEW_OWNER_RETIRED } from "../../src/queries/memory-review";
import { memoryReviewTurns } from "../../src/schema/memory-review";
import { bootstrapTestDbInstance } from "../../src/testing/instance-guard";

let db: ReturnType<typeof createDirectDb>;
beforeAll(() => {
  bootstrapTestDbInstance();
  // Use an already-migrated instance; fixtures below live only in temporary tables.
  db = createDirectDb();
});
afterAll(async () => { await db?.end(); });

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
