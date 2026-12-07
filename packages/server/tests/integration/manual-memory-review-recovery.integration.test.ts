import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  agents, compareAndSwapEncryptionTransitionPolicy, createDirectDb, eq,
  getEncryptionTransitionPolicy, inArray, llmUsageEvents,
  MEMORY_REVIEW_AUTHOR_DELETED, memoryReviewModelRecoveries, memoryReviewReceipts, memoryReviewTurns,
  namespaces, rooms, sessionMessages, sessions, users,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import { MaintenanceController } from "@nautilo/runtime";
import type { MemoryOperationBinding } from "@nautilo/types";
import {
  createServerMemoryReviewRuntime,
  MemoryReviewManualRecoveryUnavailableError,
} from "../../src/lib/memory-review-runtime";
import { requestManualReviewRecovery } from "../../src/lib/request-manual-review-recovery";

let db: ReturnType<typeof createDirectDb>;

beforeAll(() => {
  bootstrapTestDbInstance();
  // The production request runs under an already-open durable receipt
  // transaction. One connection proves every nested operation stays on that
  // transaction/savepoint instead of trying to re-enter a sibling pool slot.
  db = createDirectDb(1);
});

afterAll(async () => {
  await db?.end();
});

test.each(["provider_outcome_unknown", "source_changed", "input_too_large", "invalid_proposal"])(
  "manual Memory recovery deduplicates explicit service retries around a %s predecessor", async (previousFailure) => {
  const suffix = randomUUID();
  const [operator] = await db.insert(users).values({
    name: "Memory recovery operator",
    email: `manual-memory-${suffix}@integration.test`,
    handle: `manual_memory_${suffix.replaceAll("-", "").slice(0, 10)}`,
  }).returning({ id: users.id });
  const [namespace] = await db.insert(namespaces).values({
    scope: "private",
    label: `manual-memory-${suffix}`,
  }).returning({ id: namespaces.id });
  if (!operator || !namespace) throw new Error("missing manual Memory recovery fixture owner");
  const [room] = await db.insert(rooms).values({
    ownerId: operator.id,
    type: "private",
    label: "Manual Memory recovery fixture",
    graphThreadId: `manual-memory:${suffix}`,
    namespaceId: namespace.id,
    humanActorIds: [],
  }).returning({ id: rooms.id });
  const [agent] = await db.insert(agents).values({
    handle: `manual-memory-${suffix}`,
  }).returning({ id: agents.id });
  if (!room || !agent) throw new Error("missing manual Memory recovery fixture identity");
  const threadId = `manual-memory:${suffix}`;
  const [session] = await db.insert(sessions).values({
    threadId,
    ownerId: operator.id,
    agentId: agent.id,
    roomId: room.id,
  }).returning({ id: sessions.id });
  if (!session) throw new Error("missing manual Memory recovery fixture session");

  const failedAt = new Date("2026-11-27T10:00:00.000Z");
  const observedThrough = new Date("2026-11-27T10:01:00.000Z");
  const newerFailureAt = new Date("2026-11-27T10:02:00.000Z");
  const now = new Date("2026-11-27T10:03:00.000Z");
  const oldModel = "openai:memory-old";
  const binding = (marker: string): MemoryOperationBinding => ({
    version: 1,
    kind: "service",
    role: "memoryReview",
    modelId: oldModel,
    inputCommitment: `hmac-sha256:${marker.repeat(43)}`,
  });
  const personal: MemoryOperationBinding = {
    version: 1,
    kind: "human",
    role: "memoryReview",
    modelId: oldModel,
    inputCommitment: `hmac-sha256:${"H".repeat(43)}`,
    humanUserId: operator.id,
    preferenceRevision: 1,
    funding: {
      kind: "personal",
      providerRoute: "openai",
      credentialId: randomUUID(),
      credentialRevision: 1,
    },
  };
  const fixtures = [
    { scope: "direct", binding: binding("D"), code: "provider_outcome_unknown", phase: "model", at: failedAt },
    { scope: "invalid", binding: { kind: "service", modelId: oldModel }, code: "invalid_proposal", phase: "model", at: failedAt },
    { scope: "publication", binding: binding("P"), code: "publication_uncertain", phase: "publication", at: failedAt },
    { scope: "personal", binding: personal, code: "provider_outcome_unknown", phase: "model", at: failedAt },
    { scope: "unbound", binding: null, code: "provider_outcome_unknown", phase: "model", at: failedAt },
    { scope: "fragmented", binding: binding("F"), code: "invalid_proposal", phase: "model", at: failedAt },
    { scope: "newer", binding: binding("N"), code: "invalid_proposal", phase: "model", at: newerFailureAt },
    { scope: "edited-after-click", binding: binding("E"), code: "invalid_proposal", phase: "model", at: failedAt },
    { scope: "deleted-after-click", binding: binding("X"), code: "invalid_proposal", phase: "model", at: failedAt },
    { scope: "author-deleted", binding: null, code: "source_changed", phase: "input", at: failedAt },
    { scope: "multi-gap", binding: binding("G"), code: previousFailure, phase: "model", at: failedAt },
    { scope: "multi-gap", binding: binding("J"), code: "provider_outcome_unknown", phase: "model", at: failedAt },
  ].map((value, index) => ({
    ...value,
    id: randomUUID(),
    generationId: randomUUID(),
    attemptId: randomUUID(),
    firstMessageId: index + 1,
  }));
  const fragmented = fixtures.find(value => value.scope === "fragmented")!;
  const multiGaps = fixtures.filter(value => value.scope === "multi-gap");
  // The failed attempt appears on both sides of another turn in this scope.
  const interleaved = [randomUUID(), fragmented.attemptId].map((attemptId, i) => ({
    ...fragmented, id: randomUUID(), generationId: randomUUID(), attemptId, firstMessageId: fixtures.length + i + 1,
  }));
  const turnIds = fixtures.map(value => value.id);
  let usageId: string | undefined;
  const originalPolicy = await getEncryptionTransitionPolicy(db);
  let activePolicy = originalPolicy;
  const runtime = createServerMemoryReviewRuntime({
    isAcceptingWork: async () => true,
  });

  try {
    const turns = [...fixtures, ...interleaved];
    for (const value of turns) {
      const [message] = await db.insert(sessionMessages).values({
        sessionId: session.id, role: "user", content: "Recovery source", createdAt: failedAt,
      }).returning({ id: sessionMessages.id });
      value.firstMessageId = message!.id;
    }
    // Simulate the interval between the click and processing its durable page.
    const edited = fixtures.find(value => value.scope === "edited-after-click")!;
    const deleted = fixtures.find(value => value.scope === "deleted-after-click")!;
    await db.update(sessionMessages).set({ content: "Edited", editRevision: 1, editedAt: now })
      .where(eq(sessionMessages.id, edited.firstMessageId));
    await db.delete(sessionMessages).where(eq(sessionMessages.id, deleted.firstMessageId));
    const excluded = fixtures.find(value => value.scope === "author-deleted")!;
    await db.delete(sessionMessages).where(eq(sessionMessages.id, excluded.firstMessageId));
    await db.insert(memoryReviewTurns).values(turns.map(value => ({
      id: value.id,
      generationId: value.generationId,
      sessionId: session.id,
      agentId: agent.id,
      roomId: room.id,
      ownerId: operator.id,
      actorId: `actor:${operator.id}`,
      accessScope: value.scope,
      threadId,
      checkpointThreadId: threadId,
      turnId: `${value.scope}:${value.firstMessageId}:${suffix}`,
      sourceIds: [value.firstMessageId],
      firstMessageId: value.firstMessageId,
      hasHuman: 1,
      state: "completed" as const,
      acceptedModelBinding: value.binding as MemoryOperationBinding | null,
      attemptId: value.attemptId,
      failurePhase: value.phase,
      holdFingerprint: value.scope === "author-deleted" ? MEMORY_REVIEW_AUTHOR_DELETED : null,
      failureCode: value.code,
      completedAt: value.at,
      lastAttemptAt: value.at,
      leaseUntil: value.id === multiGaps[1]?.id ? new Date(now.getTime() + 60_000) : null,
      createdAt: failedAt,
      updatedAt: value.at,
    })));
    await db.insert(memoryReviewReceipts).values(fixtures.map(value => ({
      id: value.attemptId,
      workId: value.generationId,
      actorId: `actor:${operator.id}`,
      ownerId: operator.id,
      agentId: agent.id,
      modelId: oldModel,
      outcome: "failed" as const,
      phase: value.phase,
      code: value.code,
      counts: { created: 0, replaced: 0, promoted: 0, demoted: 0 },
      effects: [],
      durationMs: 0,
      createdAt: value.at,
    })));
    const direct = fixtures[0]!;
    [usageId] = (await db.insert(llmUsageEvents).values({
      occurredAt: failedAt,
      roomId: room.id,
      callType: "memory_review",
      model: oldModel,
      provider: "openai",
      providerRoute: "surplus",
      fundingKind: "service",
      endpoint: "/v1/responses",
      providerRequestId: randomUUID(),
      attemptOutcome: "unknown",
      costState: "unknown",
      metadata: { workId: direct.generationId, attemptId: direct.attemptId },
    }).returning({ id: llmUsageEvents.id })).map(row => row.id);

    const request = (cutoff: Date, page?: { after: string | null; limit: number }) => db.transaction((receiptTx) =>
      runtime.requestManualRecovery({
        db: receiptTx,
        now,
        observedThrough: cutoff,
        ...(page && { page }),
        authorizedBy: operator.id,
      }));
    activePolicy = await compareAndSwapEncryptionTransitionPolicy(db, {
      expectedRevision: activePolicy.revision,
      targetMode: "shadow_encryption",
      targetShadowBehavior: "fallback",
    });
    expect(await request(observedThrough)).toEqual({ queued: 2, held: 10 });
    const [earlierGap, laterGap] = [multiGaps[0]!, multiGaps[1]!];
    await db.update(memoryReviewTurns).set({ leaseUntil: null, sourceIds: [earlierGap.firstMessageId, laterGap.firstMessageId] })
      .where(eq(memoryReviewTurns.id, laterGap.id));
    expect((await request(observedThrough)).queued).toBe(1);
    expect(await db.select().from(memoryReviewModelRecoveries)
      .where(eq(memoryReviewModelRecoveries.workId, laterGap.generationId))).toHaveLength(0);
    await db.update(memoryReviewTurns).set({ sourceIds: [laterGap.firstMessageId] })
      .where(eq(memoryReviewTurns.id, laterGap.id));
    let after: string | null = null;
    const counts = { queued: 0, held: 0 };
    let pages = 0;
    do {
      const result = await request(observedThrough, { after, limit: 1 });
      expect(result.queued + result.held).toBeLessThanOrEqual(1);
      counts.queued += result.queued;
      counts.held += result.held;
      pages++;
      after = result.nextCursor ?? null;
    } while (after);
    expect(pages).toBeGreaterThan(1);
    expect(counts).toEqual({ queued: 1, held: 8 });
    expect(await request(observedThrough)).toEqual({ queued: 0, held: 8 });
    const maintenance = new MaintenanceController({ db });
    const maintenanceOperationId = randomUUID();
    await maintenance.enterDraining({ operationId: maintenanceOperationId });
    try {
      const maintenanceRejection = await request(newerFailureAt)
        .then(() => undefined, (error: unknown) => error);
      expect(maintenanceRejection).toBeInstanceOf(
        MemoryReviewManualRecoveryUnavailableError,
      );
      expect((maintenanceRejection as MemoryReviewManualRecoveryUnavailableError).code)
        .toBe("maintenance_unavailable");
    } finally {
      await maintenance.cancel(maintenanceOperationId);
    }
    activePolicy = await compareAndSwapEncryptionTransitionPolicy(db, {
      expectedRevision: activePolicy.revision,
      targetMode: "shadow_encryption",
      targetShadowBehavior: "strict",
    });
    const strictRejection = await request(newerFailureAt)
      .then(() => undefined, (error: unknown) => error);
    expect(strictRejection).toBeInstanceOf(MemoryReviewManualRecoveryUnavailableError);
    expect((strictRejection as MemoryReviewManualRecoveryUnavailableError).code)
      .toBe("access_unavailable");
    activePolicy = await compareAndSwapEncryptionTransitionPolicy(db, {
      expectedRevision: activePolicy.revision,
      targetMode: "shadow_encryption",
      targetShadowBehavior: "fallback",
    });
    expect(await request(newerFailureAt)).toEqual({ queued: 1, held: 7 });
    expect(await request(newerFailureAt)).toEqual({ queued: 0, held: 7 });

    const recoveries = await db.select().from(memoryReviewModelRecoveries)
      .where(inArray(memoryReviewModelRecoveries.workId, fixtures.map(value => value.generationId)));
    expect(recoveries).toHaveLength(5);
    expect(multiGaps.every(gap => recoveries.filter(value => value.workId === gap.generationId).length === 1))
      .toBe(true);
    const held = new Set<string>(fixtures.filter(value => value.scope === "publication"
      || value.scope === "personal" || value.scope === "unbound" || value.scope === "fragmented")
      .map(value => value.generationId));
    expect(recoveries.every(value => !held.has(value.workId)
      && value.spentAt === null && value.recoveryAttemptId === null)).toBe(true);
    expect(recoveries.some(value => value.workId === edited.generationId || value.workId === deleted.generationId)).toBe(false);
    const persisted = await db.select({
      accessScope: memoryReviewTurns.accessScope,
      acceptedModelBinding: memoryReviewTurns.acceptedModelBinding,
      receiptId: memoryReviewTurns.receiptId,
    }).from(memoryReviewTurns).where(inArray(memoryReviewTurns.id, turnIds));
    expect(persisted).toHaveLength(fixtures.length);
    const persistedByScope = new Map(persisted.map(value => [value.accessScope, value]));
    expect(persistedByScope.get("unbound")?.acceptedModelBinding).toBeNull();
    expect(persistedByScope.get("personal")?.acceptedModelBinding).toEqual(personal);
    expect(persistedByScope.get("direct")?.acceptedModelBinding).toMatchObject({
      version: 1,
      kind: "service",
      role: "memoryReview",
      inputCommitment: binding("D").inputCommitment,
    });
    expect(persistedByScope.get("invalid")?.acceptedModelBinding).toMatchObject({
      kind: "service",
    });
    expect(persisted.every(value => value.receiptId === null)).toBe(true);
    const receipts = await db.select({
      id: memoryReviewReceipts.id,
      workId: memoryReviewReceipts.workId,
      outcome: memoryReviewReceipts.outcome,
    }).from(memoryReviewReceipts).where(inArray(
      memoryReviewReceipts.workId,
      fixtures.map(value => value.generationId),
    ));
    expect(receipts).toHaveLength(fixtures.length);
    expect(receipts.every(value => value.outcome === "failed")).toBe(true);
  } finally {
    if (activePolicy.mode !== originalPolicy.mode
      || activePolicy.shadowBehavior !== originalPolicy.shadowBehavior) {
      activePolicy = await compareAndSwapEncryptionTransitionPolicy(db, {
        expectedRevision: activePolicy.revision,
        targetMode: originalPolicy.mode,
        targetShadowBehavior: originalPolicy.shadowBehavior,
      });
    }
    if (usageId) await db.delete(llmUsageEvents).where(eq(llmUsageEvents.id, usageId));
    await db.delete(memoryReviewReceipts).where(inArray(
      memoryReviewReceipts.workId,
      fixtures.map(value => value.generationId),
    ));
    await db.delete(memoryReviewTurns).where(inArray(memoryReviewTurns.id, [...turnIds, ...interleaved.map(row => row.id)]));
    await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, session.id));
    await db.delete(sessions).where(eq(sessions.id, session.id));
    await db.delete(rooms).where(eq(rooms.id, room.id));
    await db.delete(namespaces).where(eq(namespaces.id, namespace.id));
    await db.delete(agents).where(eq(agents.id, agent.id));
    await db.delete(users).where(eq(users.id, operator.id));
  }
});

test("manual Memory capacity hold requires a materially fresh model before reauthorization", async () => {
  const suffix = randomUUID();
  const [operator] = await db.insert(users).values({
    name: "Memory capacity recovery operator",
    email: `manual-memory-capacity-${suffix}@integration.test`,
    handle: `manual_capacity_${suffix.replaceAll("-", "").slice(0, 10)}`,
  }).returning({ id: users.id });
  const [namespace] = await db.insert(namespaces).values({
    scope: "private", label: `manual-memory-capacity-${suffix}`,
  }).returning({ id: namespaces.id });
  if (!operator || !namespace) throw new Error("missing capacity recovery owner");
  const [room] = await db.insert(rooms).values({
    ownerId: operator.id, type: "private", label: "Memory capacity recovery fixture",
    graphThreadId: `manual-memory-capacity:${suffix}`, namespaceId: namespace.id, humanActorIds: [],
  }).returning({ id: rooms.id });
  const [agent] = await db.insert(agents).values({
    handle: `manual-memory-capacity-${suffix}`,
  }).returning({ id: agents.id });
  if (!room || !agent) throw new Error("missing capacity recovery identity");
  const threadId = `manual-memory-capacity:${suffix}`;
  const [session] = await db.insert(sessions).values({
    threadId, ownerId: operator.id, agentId: agent.id, roomId: room.id,
  }).returning({ id: sessions.id });
  if (!session) throw new Error("missing capacity recovery session");

  const workId = randomUUID();
  const turnId = randomUUID();
  const blockedAttemptId = randomUUID();
  const failedAt = new Date(Date.now() - 10_000);
  const firstCutoff = new Date(Date.now() + 1_000);
  const secondCutoff = new Date(firstCutoff.getTime() + 1_000);
  const oldModel = "openai:capacity-old";
  const newModel = "openai:capacity-new";
  const accepted: MemoryOperationBinding = {
    version: 1, kind: "service", role: "memoryReview", modelId: oldModel,
    inputCommitment: `hmac-sha256:${"C".repeat(43)}`,
  };
  try {
    const [message] = await db.insert(sessionMessages).values({
      sessionId: session.id, role: "user", content: "Capacity recovery source", createdAt: failedAt,
    }).returning({ id: sessionMessages.id });
    if (!message) throw new Error("missing capacity recovery source");
    await db.insert(memoryReviewTurns).values({
      id: turnId, generationId: workId, sessionId: session.id, agentId: agent.id,
      roomId: room.id, ownerId: operator.id, actorId: `actor:${operator.id}`,
      accessScope: "capacity", threadId, checkpointThreadId: threadId,
      turnId: `capacity:${suffix}`, sourceIds: [message.id], firstMessageId: message.id,
      hasHuman: 1, state: "completed", acceptedModelBinding: accepted,
      attemptId: blockedAttemptId, failurePhase: "model", failureCode: "invalid_proposal",
      completedAt: failedAt, lastAttemptAt: failedAt, createdAt: failedAt, updatedAt: failedAt,
    });
    await db.insert(memoryReviewReceipts).values({
      id: blockedAttemptId, workId, actorId: `actor:${operator.id}`, ownerId: operator.id,
      agentId: agent.id, modelId: oldModel, outcome: "failed", phase: "model",
      code: "invalid_proposal", counts: { created: 0, replaced: 0, promoted: 0, demoted: 0 },
      effects: [], durationMs: 0, createdAt: failedAt,
    });
    const request = (modelId: string, observedThrough: Date) => requestManualReviewRecovery({
      db, now: observedThrough, observedThrough, authorizedBy: operator.id, modelId,
      enabledByDefault: true, maintenanceAccepting: async () => true,
    });
    expect(await request(oldModel, firstCutoff)).toEqual({ queued: 1, held: 0 });
    const [initialRecovery] = await db.select().from(memoryReviewModelRecoveries)
      .where(eq(memoryReviewModelRecoveries.workId, workId));
    if (!initialRecovery?.sourceRevisionFingerprint) throw new Error("missing initial recovery fingerprint");
    const capacityFingerprint = "f".repeat(64);
    await db.update(memoryReviewTurns).set({ holdFingerprint: capacityFingerprint })
      .where(eq(memoryReviewTurns.id, turnId));

    expect(await request(oldModel, secondCutoff)).toEqual({ queued: 0, held: 0 });
    const [sameModel] = await db.select().from(memoryReviewTurns)
      .where(eq(memoryReviewTurns.id, turnId));
    expect(sameModel).toMatchObject({
      attemptId: blockedAttemptId,
      holdFingerprint: capacityFingerprint,
    });
    const [sameRecovery] = await db.select().from(memoryReviewModelRecoveries)
      .where(eq(memoryReviewModelRecoveries.workId, workId));
    expect(sameRecovery?.authorizedAt).toEqual(firstCutoff);
    expect(sameRecovery?.sourceRevisionFingerprint).toBe(initialRecovery.sourceRevisionFingerprint);

    expect(await request(newModel, secondCutoff)).toEqual({ queued: 1, held: 0 });
    const [changedModel] = await db.select().from(memoryReviewTurns)
      .where(eq(memoryReviewTurns.id, turnId));
    expect(changedModel?.holdFingerprint).toBeNull();
    expect(changedModel?.attemptId).toBe(blockedAttemptId);
    expect(changedModel?.acceptedModelBinding).toMatchObject({
      kind: "service", role: "memoryReview", modelId: newModel,
    });
    const [changedRecovery] = await db.select().from(memoryReviewModelRecoveries)
      .where(eq(memoryReviewModelRecoveries.workId, workId));
    expect(changedRecovery).toMatchObject({
      blockedAttemptId, recoveryAttemptId: null, sourceChangedAt: null, spentAt: null,
    });
    expect(changedRecovery?.authorizedAt).toEqual(secondCutoff);
    expect(changedRecovery?.sourceRevisionFingerprint).toBe(initialRecovery.sourceRevisionFingerprint);
  } finally {
    await db.delete(memoryReviewReceipts).where(eq(memoryReviewReceipts.workId, workId));
    await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.id, turnId));
    await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, session.id));
    await db.delete(sessions).where(eq(sessions.id, session.id));
    await db.delete(rooms).where(eq(rooms.id, room.id));
    await db.delete(namespaces).where(eq(namespaces.id, namespace.id));
    await db.delete(agents).where(eq(agents.id, agent.id));
    await db.delete(users).where(eq(users.id, operator.id));
  }
});
