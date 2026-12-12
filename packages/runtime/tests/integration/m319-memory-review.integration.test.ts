import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { findResumedMemoryReviewAdmission } from "../../src/memory-review/admission";
import { randomUUID } from "node:crypto";
import {
  actors, agents, rooms, roomMembers, namespaces, profiles, sessions, sessionMessages, users,
  compareAndSwapEncryptionTransitionPolicy, cryptoObjects, getEncryptionTransitionPolicy,
  groups, groupMembers, memoryReviewTurns, memoryReviewReceipts, memoryReviewModelRecoveries,
  memoryReviewEffectDeliveries, llmUsageEvents, messageDeletionReceipts, MEMORY_REVIEW_AUTHOR_DELETED,
  admitMemoryReviewSourceInTx, markMemoryReviewTurnInTx, queryMemoryReviewStatus, retryFailedMemoryReviews,
  getSharedDirectDb, and, desc, eq, inArray, isNull, sql,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import {
  appendTranscriptMessages, withSerializableAgentTrustContext, setMemoryAuditSink,
  installAuthoredMemorySemanticChangeSink, _resetAuthoredMemorySemanticChangeSinkForTests,
  measureMemoryReviewInputTokens,
  type PreparedMemoryReview,
} from "@nautilo/agent";
import { deleteMessageHardInTx, editCanonicalTranscriptMessageInTx, initPolicyResolver, type NamespaceMemoryEnvelope } from "@nautilo/trust";
import { PostgresMemoryReviewRepository } from "../../src/memory-review/repository";
import {
  MemoryReviewWorker,
  type MemoryReviewClaim,
  type MemoryReviewRepository,
} from "../../src/memory-review/worker";
import { recoverMemoryReviewTurnsAtStartup } from "../../src/memory-review/startup-recovery";
import { createPersonalMemoryReviewAdmitter } from "../../../server/src/lib/personal-memory-review-funding";
import { createIntegrationStubPolicyResolver } from "./integration-stub-policy";
import { createTestUser, createTestRoom, getDirectDb, closeDirectDb } from "./helpers";

// This suite mutates only its UUID-scoped synthetic fixture on the explicit test instance.
const instanceId = process.env["NAUTILO_INSTANCE_ID"]?.trim();
if (!instanceId || !/(?:^|[-_])(tests?|qa|cruft)(?:$|[-_])/iu.test(instanceId)) throw new Error("M319 integration requires an explicit test, tests, qa, or cruft instance");
const db = getDirectDb();
let userId = "";
let agentId = "";
let roomId = "";
let namespaceId = "";
let actorId = "";
let sessionId = "";
const additionalSessionIds: string[] = [];
const threadId = `m319-integration:${randomUUID()}`;
let envelope: NamespaceMemoryEnvelope;
// Exercise recovery through the runtime product role even when a suite uses
// a separate direct connection for fixtures.
const policy = { threshold: () => 2, leaseMs: 120_000, retryMs: 15_000, retentionMs: 86_400_000, retentionBatchSize: 10, assertAvailable: async () => {} };
const repo = new PostgresMemoryReviewRepository(policy, getSharedDirectDb());

beforeAll(async () => {
  bootstrapTestDbInstance();
  const pending = await db.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM memory_review_turns WHERE receipt_id IS NULL`);
  if (pending[0]?.count) throw new Error("M319 global-claim integration refuses pre-existing pending Memory work; preserve it and use an idle clone");
  ({ userId } = await createTestUser(`m319-${randomUUID()}`));
  ({ roomId } = await createTestRoom(userId));
  const [room] = await db.select().from(rooms).where(eq(rooms.id, roomId));
  namespaceId = room!.namespaceId;
  const [actor] = await db.select().from(actors).where(eq(actors.ownerId, userId));
  actorId = actor!.id;
  await db.update(rooms).set({ humanActorIds: [actorId] }).where(eq(rooms.id, roomId));
  const [agent] = await db.insert(agents).values({ handle: `m319-${randomUUID()}` }).returning();
  agentId = agent!.id;
  const [agentActor] = await db.insert(actors).values({ ownerId: userId, kind: "agent", agentId, displayName: "M319 integration Agent" }).returning();
  await db.insert(roomMembers).values({ roomId, actorId: agentActor!.id, roomRole: "member" });
  const [contributors] = await db.select().from(groups).where(eq(groups.type, "contributors"));
  if (!contributors) throw new Error("M319 fixture requires existing canonical contributors group");
  await db.insert(groupMembers).values({ userId, groupId: contributors.id, grantedBy: actorId });
  const [session] = await db.insert(sessions).values({ threadId, ownerId: userId, agentId, roomId }).returning();
  sessionId = session!.id;
  envelope = { ownerId: userId, actorId, agentId, roomId, toolPolicy: {}, readableNamespaces: [namespaceId], mutableNamespaces: [namespaceId], writableNamespaces: [namespaceId] };
  initPolicyResolver({ ...createIntegrationStubPolicyResolver(userId), buildEnvelope: async () => envelope });
});

afterAll(async () => {
  if (userId) {
    if (roomId) await db.delete(llmUsageEvents).where(eq(llmUsageEvents.roomId, roomId));
    await db.delete(memoryReviewReceipts).where(eq(memoryReviewReceipts.ownerId, userId));
    await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.ownerId, userId));
    const fixtureSessionIds = [sessionId, ...additionalSessionIds].filter(Boolean);
    if (fixtureSessionIds.length) {
      await db.delete(sessionMessages).where(inArray(sessionMessages.sessionId, fixtureSessionIds));
      await db.delete(sessions).where(inArray(sessions.id, fixtureSessionIds));
    }
    await db.delete(groupMembers).where(eq(groupMembers.userId, userId));
    if (roomId) { await db.delete(roomMembers).where(eq(roomMembers.roomId, roomId)); await db.delete(rooms).where(eq(rooms.id, roomId)); }
    await db.delete(actors).where(eq(actors.ownerId, userId));
    if (agentId) await db.delete(agents).where(eq(agents.id, agentId));
    if (namespaceId) await db.delete(namespaces).where(eq(namespaces.id, namespaceId));
    await db.delete(users).where(eq(users.id, userId));
  }
  await closeDirectDb();
});

async function admitFor(
  targetSessionId: string,
  targetThreadId: string,
  turnId: string,
  content = "Synthetic Memory review evidence",
) {
  return db.transaction(async (tx) => {
    const [message] = await tx.insert(sessionMessages).values({ sessionId: targetSessionId, role: "user", content, humanTurnId: turnId }).returning();
    const admission = { sessionId: targetSessionId, threadId: targetThreadId, ownerId: userId, actorId, agentId, roomId, accessScope: "namespace", checkpointThreadId: targetThreadId, turnId, existingSourceMessageIds: [message!.id] };
    await admitMemoryReviewSourceInTx(tx, admission);
    await admitMemoryReviewSourceInTx(tx, admission);
    await markMemoryReviewTurnInTx(tx, { threadId: targetThreadId, agentId, turnId, state: "completed" });
    return message!.id;
  });
}

async function admit(turnId: string, content = "Synthetic Memory review evidence") {
  return admitFor(sessionId, threadId, turnId, content);
}

describe("M319 durable Memory processing on PostgreSQL", () => {
  test("lease renewal extends a whole live Memory prefix and rolls back when any member has expired", async () => {
    const first = randomUUID();
    const second = randomUUID();
    const firstId = await admit(first);
    const secondId = await admit(second);
    const claim = await repo.claimNext({ now: new Date() });
    if (!claim || claim.turnIds.length !== 2) throw new Error("expected a two-turn Memory claim");
    const lease = async () => (await db.select({ expires: memoryReviewTurns.leaseUntil }).from(memoryReviewTurns)
      .where(eq(memoryReviewTurns.id, claim.turnIds[0]!)))[0]!.expires!.getTime();
    try {
      const short = new Date(Date.now() + 20_000);
      await db.update(memoryReviewTurns).set({ leaseUntil: short }).where(inArray(memoryReviewTurns.id, claim.turnIds));
      await repo.renew(claim);
      expect(await lease()).toBeGreaterThan(short.getTime());
      await db.update(memoryReviewTurns).set({ leaseUntil: short }).where(eq(memoryReviewTurns.id, claim.turnIds[0]!));
      await db.update(memoryReviewTurns).set({ leaseUntil: new Date(Date.now() - 1_000) })
        .where(eq(memoryReviewTurns.id, claim.turnIds[1]!));
      expect(await repo.renew(claim).then(() => null, (error: unknown) => (error as Error).message)).toBe("lease_lost");
      expect(await lease()).toBe(short.getTime());

      await db.update(memoryReviewTurns).set({ leaseUntil: short }).where(inArray(memoryReviewTurns.id, claim.turnIds));
      let waiting: Promise<unknown> | undefined;
      const expiry = await db.transaction(async (tx) => {
        await tx.select({ id: memoryReviewTurns.id }).from(memoryReviewTurns)
          .where(inArray(memoryReviewTurns.id, claim.turnIds)).for("update");
        waiting = repo.renew(claim).then(() => null, (error: unknown) => error);
        for (let probe = 0; ; probe++) {
          const [waiter] = await tx.execute<{ blocked: boolean }>(sql`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`);
          if (waiter?.blocked) break;
          if (probe === 100) throw new Error("Memory renewal did not wait on the locked prefix");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        // Set the deadline after the contender started its transaction, but
        // before it can lock these rows. A transaction-start clock would revive it.
        const rows = await tx.update(memoryReviewTurns).set({ leaseUntil: sql`statement_timestamp()` })
          .where(inArray(memoryReviewTurns.id, claim.turnIds)).returning({ expires: memoryReviewTurns.leaseUntil });
        return rows[0]!.expires!.getTime();
      });
      expect(await waiting).toBeInstanceOf(Error);
      expect(await lease()).toBe(expiry);
    } finally {
      await db.delete(memoryReviewTurns).where(inArray(memoryReviewTurns.id, claim.turnIds));
      await db.delete(sessionMessages).where(inArray(sessionMessages.id, [firstId, secondId]));
    }
  });

  test("replayed admission counts once, concurrent claims have one winner, and no-change publishes receipt plus coverage", async () => {
    const resumedTurnId = randomUUID();
    await admit(resumedTurnId); await admit(randomUUID());
    const checkpointThreadId = `${threadId}:fork:1`;
    await db.update(memoryReviewTurns).set({ checkpointThreadId, state: "awaiting", completedAt: null }).where(eq(memoryReviewTurns.turnId, resumedTurnId));
    const lookup = { checkpointThreadId, turnId: resumedTurnId, threadId, transcriptOwnerId: userId, agentId };
    const resumed = await findResumedMemoryReviewAdmission(lookup);
    expect(resumed).toBeDefined();
    expect(await findResumedMemoryReviewAdmission({ ...lookup, checkpointThreadId: "wrong-checkpoint" })).toBeUndefined();
    expect(await findResumedMemoryReviewAdmission({ ...lookup, transcriptOwnerId: randomUUID() })).toBeUndefined();
    expect(await repo.claimNext({ now: new Date() })).toBeNull();
    const appended = await appendTranscriptMessages(threadId, userId, "owner", [new AIMessage("Synthetic resumed assistant evidence")], {
      agentId, roomId, humanTurnId: resumedTurnId,
      memoryReview: { ownerId: resumed!.ownerId, actorId: resumed!.actorId,
        accessScope: resumed!.accessScope, checkpointThreadId: resumed!.checkpointThreadId },
    });
    expect(appended.insertedCount).toBe(1);
    const [pendingResume] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.id, resumed!.id));
    expect(pendingResume!.hasHuman).toBe(1);
    expect(pendingResume!.sourceIds).toHaveLength(2);
    expect(pendingResume!.sourceIds).toContain(Number(appended.insertedRows[0]!.id));
    expect(pendingResume!.state).toBe("pending");
    expect(await repo.claimNext({ now: new Date() })).toBeNull();
    await db.transaction(tx => markMemoryReviewTurnInTx(tx, { threadId, agentId, turnId: resumedTurnId, reviewTurnId: resumed!.id, state: "awaiting" }));
    expect(await repo.claimNext({ now: new Date() })).toBeNull();
    await db.transaction(tx => markMemoryReviewTurnInTx(tx, { threadId, agentId, turnId: resumedTurnId, reviewTurnId: resumed!.id, state: "completed" }));
    const turns = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.ownerId, userId));
    expect(turns).toHaveLength(2);
    expect(turns.map((turn) => turn.hasHuman)).toEqual([1, 1]);
    const contenders = await Promise.all([repo.claimNext({ now: new Date() }), repo.claimNext({ now: new Date() })]);
    const claims = contenders.filter((claim) => claim !== null);
    expect(claims).toHaveLength(1);
    let claim = claims[0]!;
    expect(claim.ownerId).toBe(userId);
    await repo.load(claim);
    const proposal: PreparedMemoryReview = { envelope, speakerUserId: userId, operations: [], snapshots: [] };
    // A terminal-receipt write failure must roll back coverage in the same transaction.
    await db.insert(memoryReviewReceipts).values({ id: claim.attemptId, workId: claim.workId, actorId, ownerId: userId, agentId, modelId: "integration:collision", outcome: "failed", counts: { created: 0, replaced: 0, promoted: 0, demoted: 0 }, effects: [], durationMs: 0 });
    expect(await repo.publish({ claim, proposal, modelId: "integration:no-model-call", now: new Date(), durationMs: 0 }).then(() => false, () => true)).toBe(true);
    const rolledBack = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.ownerId, userId));
    expect(rolledBack.every((turn) => turn.receiptId === null && turn.state === "completed")).toBe(true);
    const failedClaim = claim;
    const failedAt = new Date();
    await repo.fail({ claim, phase: "publication", reason: "publication_uncertain", retryable: false, now: failedAt });
    expect(await repo.claimNext({ now: failedAt })).toBeNull();
    const recovered = await repo.claimNext({ now: new Date(failedAt.getTime() + 15_001) });
    expect(recovered).not.toBeNull();
    claim = recovered!;
    expect(claim.workId).toBe(failedClaim.workId);
    expect(claim.attemptId).not.toBe(failedClaim.attemptId);
    expect(await repo.reconcile(claim)).toBe("not_published");
    // The row-lock/attempt rotation prevents a delayed old publisher from committing.
    expect(await repo.publish({ claim: failedClaim, proposal, modelId: "integration:stale", now: new Date(), durationMs: 0 }).then(() => false, () => true)).toBe(true);
    // Also recover uncertain rows written by earlier servers without a retry time.
    await repo.fail({ claim, phase: "reconciliation", reason: "publication_uncertain", retryable: false, now: failedAt });
    await db.update(memoryReviewTurns).set({ retryAt: null }).where(eq(memoryReviewTurns.ownerId, userId));
    const legacyRecovery = await repo.claimNext({ now: failedAt });
    expect(legacyRecovery).not.toBeNull();
    claim = legacyRecovery!;
    expect(await repo.reconcile(claim)).toBe("not_published");
    await repo.load(claim);
    expect(await repo.publish({ claim, proposal, modelId: "integration:no-model-call", now: new Date(), durationMs: 0 })).toBe("published");
    const [receipt] = await db.select().from(memoryReviewReceipts).where(eq(memoryReviewReceipts.id, claim.attemptId));
    expect(receipt!.counts).toEqual({ created: 0, replaced: 0, promoted: 0, demoted: 0 });
    expect(receipt!.effects).toEqual([]);
    const covered = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.ownerId, userId));
    expect(covered.every((turn) => turn.state === "covered" && turn.receiptId === receipt!.id)).toBe(true);
    expect(await findResumedMemoryReviewAdmission(lookup)).toBeUndefined();
    expect(await repo.reconcile({ ...claim, attemptId: randomUUID() })).toBe("published");
    // Simulate a lost acknowledgement after commit: recording the apparent
    // failure cannot uncover completed turns or schedule a duplicate review.
    await repo.fail({ claim, phase: "publication", reason: "publication_uncertain", retryable: false, now: new Date() });
    expect(await repo.reconcile(claim)).toBe("published");
    expect(await repo.claimNext({ now: new Date() })).toBeNull();
  });

  test("a planned prefix reloads exact sources and payer evidence before one dispatch, then releases the suffix", async () => {
    const prefixThreadId = `${threadId}:planned-prefix:${randomUUID()}`;
    const [prefixSession] = await db.insert(sessions).values({
      threadId: prefixThreadId,
      ownerId: userId,
      agentId,
      roomId,
    }).returning({ id: sessions.id });
    if (!prefixSession) throw new Error("expected planned-prefix session");
    additionalSessionIds.push(prefixSession.id);
    const firstTurn = randomUUID();
    const secondTurn = randomUUID();
    const firstContent = "First retained review evidence";
    // Equal-sized complete turns prove that the suffix is deferred because the
    // combined request is too large, not because the suffix itself is invalid.
    const secondContent = firstContent;
    const firstSourceId = await admitFor(prefixSession.id, prefixThreadId, firstTurn, firstContent);
    const secondSourceId = await admitFor(prefixSession.id, prefixThreadId, secondTurn, secondContent);
    const modelId = "fixture:planned-prefix";
    const providerMessages: string[][] = [];
    const admissions: Array<{
      turnIds: string[];
      sourceRefs: string[];
      preview: true | undefined;
    }> = [];

    const runOne = async (inputBudget: number) => {
      const published = Promise.withResolvers<void>();
      const repository: MemoryReviewRepository = {
        claimNext: (input) => repo.claimNext(input),
        assertCurrent: (active) => repo.assertCurrent(active),
        load: (active) => repo.load(active),
        applyInputPlan: (active, plan) => repo.applyInputPlan(active, plan),
        modelReplaySafety: (active) => repo.modelReplaySafety(active),
        hasAcceptedModelBinding: (active) => repo.hasAcceptedModelBinding(active),
        previewModelOperation: (active, resolve) => repo.previewModelOperation(active, resolve),
        previewServiceModel: (active, resolve) => repo.previewServiceModel(active, resolve),
        bindModelOperation: (active, resolve) => repo.bindModelOperation(active, resolve),
        bindServiceModel: (active, resolve) => repo.bindServiceModel(active, resolve),
        reconcile: (active) => repo.reconcile(active),
        publish: async (input) => {
          const result = await repo.publish(input);
          published.resolve();
          return result;
        },
        fail: (input) => repo.fail(input),
        drainEffects: (input) => repo.drainEffects(input),
        stopEffects: (waitMs) => repo.stopEffects(waitMs),
      };
      const admitModel = createPersonalMemoryReviewAdmitter({
        repository,
        evidence: {
          readRecord: async () => null,
          readSource: async () => ({
            status: "current" as const,
            kind: "human" as const,
            authorHumanId: userId,
            audienceHumanIds: [userId, "shared-review-audience"],
            includesPublicBoundary: false,
          }),
          readAudience: async () => ({
            humanIds: [userId, "shared-review-audience"],
            includesPublicBoundary: false,
          }),
        },
        budget: { maxVisitedRecords: 64, maxTraversalWork: 1_024 },
        commitmentKey: new Uint8Array(32).fill(29),
        resolveServiceModel: () => modelId,
        resolveExposureDependencies: async () => undefined,
        invokeChat: async (messages, _tools, selectedModel, _human, _agent, _lane, config, options) => {
          await options?.beforeProviderDispatch?.(config?.signal);
          providerMessages.push(messages.map((message) => typeof message.content === "string"
            ? message.content
            : JSON.stringify(message.content)));
          return { response: new AIMessage("Nothing to save."), modelUsed: selectedModel };
        },
      });
      const worker = new MemoryReviewWorker({
        repository,
        checkAvailable: async () => true,
        resolveInputBudget: async () => inputBudget,
        admitModel: async (active, input, _assertCurrent, options) => {
          admissions.push({
            turnIds: [...active.turnIds],
            sourceRefs: (input.modelExposureDependencies ?? [])
              .filter((dependency) => dependency.kind === "source")
              .map((dependency) => dependency.logicalSourceRef),
            preview: options?.preview,
          });
          return admitModel(active, input, _assertCurrent, options);
        },
        prepare: async (messages, options) => {
          await options.invokeModel?.({ messages, tools: [], modelId });
          return {
            status: "prepared" as const,
            turns: 1,
            modelId,
            proposal: {
              envelope,
              speakerUserId: userId,
              operations: [],
              snapshots: [],
              ...(options.modelExposureDependencies === undefined ? {} : {
                modelExposureDependencies: options.modelExposureDependencies,
              }),
            },
          };
        },
      }, { scanIntervalMs: 60_000, shutdownWaitMs: 10_000 });
      worker.start();
      try { await published.promise; } finally { await worker.stop(); }
    };

    const oneTurnBudget = measureMemoryReviewInputTokens(
      [new HumanMessage(firstContent)],
      { assistantName: "Nautilo", soulFile: "" },
    );
    await runOne(oneTurnBudget);

    expect(providerMessages).toHaveLength(1);
    expect(providerMessages[0]).toEqual([firstContent]);
    expect(admissions).toHaveLength(3);
    expect(admissions[0]).toMatchObject({ preview: true });
    expect(admissions[0]?.turnIds).toHaveLength(2);
    expect(admissions[0]?.sourceRefs).toContain(`message:${firstSourceId}`);
    expect(admissions[0]?.sourceRefs).toContain(`message:${secondSourceId}`);
    expect(admissions[1]?.turnIds).toEqual([expect.any(String)]);
    expect(admissions[1]?.sourceRefs).toContain(`message:${firstSourceId}`);
    expect(admissions[1]?.sourceRefs).not.toContain(`message:${secondSourceId}`);
    expect(admissions[1]?.preview).toBe(true);
    expect(admissions[2]?.preview).toBeUndefined();
    const afterPrefix = await db.select({
      turnId: memoryReviewTurns.turnId,
      receiptId: memoryReviewTurns.receiptId,
      attemptId: memoryReviewTurns.attemptId,
      binding: memoryReviewTurns.acceptedModelBinding,
    }).from(memoryReviewTurns).where(inArray(memoryReviewTurns.turnId, [firstTurn, secondTurn]));
    expect(afterPrefix.find((turn) => turn.turnId === firstTurn)?.receiptId).not.toBeNull();
    expect(afterPrefix.find((turn) => turn.turnId === firstTurn)?.binding).toMatchObject({
      kind: "service",
      modelId,
    });
    expect(afterPrefix.find((turn) => turn.turnId === secondTurn)).toMatchObject({
      receiptId: null,
      attemptId: null,
      binding: null,
    });

    const thirdTurn = randomUUID();
    const thirdContent = "Third review evidence makes the deferred suffix due";
    await admitFor(prefixSession.id, prefixThreadId, thirdTurn, thirdContent);
    await runOne(Number.MAX_SAFE_INTEGER);

    expect(providerMessages).toHaveLength(2);
    expect(providerMessages[1]).toEqual([firstContent, secondContent, thirdContent]);
    const completed = await db.select({
      turnId: memoryReviewTurns.turnId,
      receiptId: memoryReviewTurns.receiptId,
      binding: memoryReviewTurns.acceptedModelBinding,
    }).from(memoryReviewTurns).where(inArray(memoryReviewTurns.turnId, [firstTurn, secondTurn, thirdTurn]));
    expect(completed.every((turn) => turn.receiptId !== null)).toBe(true);
    const firstBinding = completed.find((turn) => turn.turnId === firstTurn)?.binding;
    const secondBinding = completed.find((turn) => turn.turnId === secondTurn)?.binding;
    const thirdBinding = completed.find((turn) => turn.turnId === thirdTurn)?.binding;
    expect(secondBinding).toEqual(thirdBinding);
    expect(secondBinding).toMatchObject({ kind: "service", modelId });
    expect((secondBinding as { inputCommitment?: string } | null)?.inputCommitment)
      .not.toBe((firstBinding as { inputCommitment?: string } | null)?.inputCommitment);
  });

  test("an exact operator recovery reuses the work identity and publishes once after reading settled history", async () => {
    await admit(randomUUID());
    await admit(randomUUID());
    const now = new Date();
    const previous = await repo.claimNext({ now });
    if (!previous) throw new Error("expected original review claim");
    const request = { workId: previous.workId, headTurnId: previous.turnIds[0]!, authorizedBy: userId, now };
    const model = "fixture:recovery";
    await repo.bindServiceModel(previous, () => model);
    expect(await repo.requestModelRecovery(request)).toBe("blocked");
    await repo.fail({ claim: previous, phase: "model", reason: "provider_outcome_unknown", retryable: false, now });

    // The ledger can belong to an older invocation, because the latest failed
    // lease may have been assigned only to detect the unresolved result.
    const priorWireAttemptId = randomUUID();
    const [wire] = await db.insert(llmUsageEvents).values({
      roomId, callType: "memory_review", model, provider: "fixture",
      fundingKind: "service", providerRoute: "surplus", providerRequestId: randomUUID(),
      endpoint: "/v1/chat/completions",
      attemptOutcome: "succeeded", costState: "pending",
      metadata: { workId: previous.workId, attemptId: priorWireAttemptId },
    }).returning({ id: llmUsageEvents.id });
    expect(await repo.requestModelRecovery(request)).toBe("blocked");
    await db.update(llmUsageEvents).set({ costState: "actual", actualCostUsd: "0.01" })
      .where(eq(llmUsageEvents.id, wire!.id));
    expect(await repo.requestModelRecovery({ ...request, headTurnId: previous.turnIds[1]! })).toBe("blocked");
    expect((await Promise.all([repo.requestModelRecovery(request), repo.requestModelRecovery(request)])).sort())
      .toEqual(["already_requested", "queued"]);
    await Promise.resolve(expect(withSerializableAgentTrustContext({ userId, agentId }, tx =>
      tx.update(memoryReviewModelRecoveries).set({ spentAt: now }).where(eq(memoryReviewModelRecoveries.workId, previous.workId)),
    )).rejects.toThrow());

    const next = (await Promise.all([repo.claimNext({ now }), repo.claimNext({ now })]))
      .filter(claim => claim !== null);
    expect(next).toHaveLength(1);
    const claim = next[0]!;
    expect(claim).toMatchObject({ workId: previous.workId, turnIds: previous.turnIds, modelRecovery: "authorized" });
    expect(claim.attemptId).not.toBe(previous.attemptId);
    expect(await repo.reconcile(claim)).toBe("not_published");
    expect(await repo.modelReplaySafety(claim)).toBe("allow");
    expect(await repo.bindServiceModel(claim, () => "changed-default")).toBe(model);
    await repo.beginModelRecoveryDispatch(claim);
    expect(await repo.claimNext({ now: new Date(claim.leaseUntil.getTime() + 1) })).toBeNull();

    await repo.load(claim);
    const proposal: PreparedMemoryReview = { envelope, speakerUserId: userId, operations: [], snapshots: [] };
    expect(await repo.publish({ claim, proposal, modelId: model, now, durationMs: 0 })).toBe("published");
    await repo.fail({ claim, phase: "publication", reason: "publication_uncertain", retryable: false, now });
    expect(await repo.reconcile(claim)).toBe("published");
    const receipts = await db.select({ outcome: memoryReviewReceipts.outcome }).from(memoryReviewReceipts)
      .where(eq(memoryReviewReceipts.workId, previous.workId));
    expect(receipts.filter(receipt => receipt.outcome === "published")).toHaveLength(1);
    expect(await repo.requestModelRecovery(request)).toBe("blocked");
    expect(await repo.claimNext({ now })).toBeNull();
  });

  test("a resumed turn revokes an unsent recovery reservation and allows fresh consent", async () => {
    const resumedTurnId = randomUUID();
    await admit(resumedTurnId);
    await admit(randomUUID());
    const previous = await repo.claimNext({ now: new Date() });
    if (!previous) throw new Error("expected original review claim");
    const modelId = "openai:gpt-5.6-sol";
    const accepted = {
      version: 1 as const, kind: "service" as const, role: "memoryReview" as const, modelId,
      inputCommitment: `hmac-sha256:${"a".repeat(43)}`,
    };
    await repo.bindModelOperation(previous, async () => accepted);
    await db.insert(llmUsageEvents).values({
      roomId, callType: "memory_review", model: modelId, provider: "openai",
      fundingKind: "service", providerRoute: "surplus", providerRequestId: randomUUID(),
      endpoint: "/v1/chat/completions", attemptOutcome: "succeeded", costState: "actual",
      actualCostUsd: "0.01", metadata: { workId: previous.workId, attemptId: previous.attemptId },
    });
    await repo.fail({ claim: previous, phase: "model", reason: "provider_outcome_unknown", retryable: false, now: new Date() });
    const request = () => repo.requestModelRecovery({
      workId: previous.workId, headTurnId: previous.turnIds[0]!, authorizedBy: userId, now: new Date(),
    });
    expect(await request()).toBe("queued");
    const reserved = await repo.claimNext({ now: new Date() });
    if (!reserved) throw new Error("expected a reserved review claim");
    expect(await request()).toBe("already_requested");

    const appended = await appendTranscriptMessages(threadId, userId, "owner", [new AIMessage("Synthetic resumed review evidence")], {
      agentId, roomId, humanTurnId: resumedTurnId,
      memoryReview: { ownerId: userId, actorId, accessScope: "namespace", checkpointThreadId: threadId },
    });
    expect(appended.insertedCount).toBe(1);
    await Promise.resolve(expect(repo.beginModelRecoveryDispatch(reserved)).rejects.toThrow("lease_lost"));
    await repo.fail({ claim: reserved, phase: "model", reason: "source_or_lease_changed", retryable: false, now: new Date() });
    expect(await request()).toBe("blocked");
    await db.transaction(tx => markMemoryReviewTurnInTx(tx, {
      threadId, agentId, turnId: resumedTurnId, reviewTurnId: previous.turnIds[0]!, state: "completed",
    }));
    expect(await repo.claimNext({ now: new Date() })).toBeNull();
    const [firstReservation] = await db.select().from(memoryReviewModelRecoveries)
      .where(eq(memoryReviewModelRecoveries.workId, previous.workId));
    expect(firstReservation).toMatchObject({ spentAt: null, recoveryAttemptId: reserved.attemptId });

    expect(await request()).toBe("queued");
    const renewed = await repo.claimNext({ now: new Date() });
    if (!renewed) throw new Error("expected a renewed review claim");
    expect(renewed.turnIds).toEqual(reserved.turnIds);
    expect(renewed.sourceIds).toContain(Number(appended.insertedRows[0]!.id));
    expect(renewed.attemptId).not.toBe(reserved.attemptId);
    const refreshed = { ...accepted, inputCommitment: `hmac-sha256:${"b".repeat(43)}` };
    expect(await repo.bindModelOperation(renewed, async (legacyModelId, priorBinding) => {
      expect(legacyModelId).toBeUndefined();
      expect(priorBinding).toEqual(accepted);
      return refreshed;
    })).toEqual(refreshed);
    expect(await repo.modelReplaySafety(renewed)).toBe("allow");
    await repo.load(renewed);
    await repo.beginModelRecoveryDispatch(renewed);
    await Promise.resolve(expect(repo.beginModelRecoveryDispatch(renewed)).rejects.toThrow("dispatch authorization changed"));
    expect(await request()).toBe("already_requested");
    expect(await repo.claimNext({ now: new Date(renewed.leaseUntil.getTime() + 1) })).toBeNull();
    const proposal: PreparedMemoryReview = { envelope, speakerUserId: userId, operations: [], snapshots: [] };
    expect(await repo.publish({ claim: renewed, proposal, modelId, now: new Date(), durationMs: 0 })).toBe("published");
  });

  test.each([
    ["unchanged", "none"],
    ["before claim", "edit"], ["before claim", "delete"],
    ["before claim", "edit under legacy approval"],
    ["at dispatch", "edit"], ["at dispatch", "delete"],
    ["at dispatch", "edit covered predecessor"],
    ["at dispatch", "edit with incomplete exposure"], ["at dispatch", "protected edit"],
  ] as const)("old Memory approval at the provider boundary: %s / %s", async (timing, change) => {
    // load() also includes the last covered turn in the prompt.
    const priorTurn = randomUUID();
    const priorMessage = await admit(priorTurn);
    await db.update(memoryReviewTurns).set({ state: "covered", receiptId: randomUUID() })
      .where(eq(memoryReviewTurns.turnId, priorTurn));
    const firstTurn = randomUUID();
    const secondTurn = randomUUID();
    const protectedObjectId = randomUUID();
    const messageId = await admit(firstTurn);
    await admit(secondTurn);
    const model = "fixture:memory-source-consent";
    const previous = await repo.claimNext({ now: new Date() });
    if (!previous) throw new Error("expected a failed review fixture");
    try {
      if (change === "edit with incomplete exposure") {
        // Historical reviews can omit exposure metadata for profile content.
        await db.insert(profiles).values({ agentId, userId, soulFile: "Synthetic source consent fixture" });
      }
      await repo.bindServiceModel(previous, () => model);
      await db.insert(llmUsageEvents).values({
        roomId, callType: "memory_review", model, provider: "fixture", fundingKind: "service",
        providerRoute: "surplus", endpoint: "/v1/responses", providerRequestId: randomUUID(),
        attemptOutcome: "succeeded", costState: "actual", actualCostUsd: "0.01",
        metadata: { workId: previous.workId, attemptId: previous.attemptId },
      });
      await repo.fail({ claim: previous, phase: "model", reason: "provider_outcome_unknown", retryable: false, now: new Date() });
      const request = () => repo.requestModelRecovery({
        workId: previous.workId, headTurnId: previous.turnIds[0]!, authorizedBy: userId, now: new Date(),
      });
      expect(await request()).toBe("queued");

      if (change === "edit under legacy approval") {
        // An unspent grant restored from before the source-fingerprint migration.
        await db.update(memoryReviewModelRecoveries).set({ sourceRevisionFingerprint: null })
          .where(eq(memoryReviewModelRecoveries.workId, previous.workId));
      }
      const verifyWorker = async (activeDb: NonNullable<ConstructorParameters<typeof PostgresMemoryReviewRepository>[1]>) => {
        let mutationCount = 0;
        const mutate = async () => {
          if (change === "delete") {
            await activeDb.transaction(tx => deleteMessageHardInTx(tx, messageId));
          } else if (change === "protected edit") {
            await activeDb.transaction(async tx => {
              const prior = await getEncryptionTransitionPolicy(tx);
              const shadow = await compareAndSwapEncryptionTransitionPolicy(tx, {
                expectedRevision: prior.revision, targetMode: "shadow_encryption", targetShadowBehavior: "fallback",
              });
              await tx.insert(cryptoObjects).values({ objectId: protectedObjectId, payloadHash: Buffer.alloc(32), payloadBytes: Buffer.from([1]) });
              const result = await editCanonicalTranscriptMessageInTx(tx, {
                messageId, expectedRevision: 0, content: null,
                protectedTargets: [{ messageId, sessionId, cryptoObjectId: protectedObjectId }],
                publicationPolicy: { representation: "protected_only", expectedRevision: shadow.revision },
              });
              if (result === null) throw new Error("expected a committed protected edit");
              await compareAndSwapEncryptionTransitionPolicy(tx, {
                expectedRevision: shadow.revision, targetMode: prior.mode, targetShadowBehavior: prior.shadowBehavior,
              });
            });
          } else {
            const result = await activeDb.transaction(tx => editCanonicalTranscriptMessageInTx(tx, {
              messageId: change === "edit covered predecessor" ? priorMessage : messageId,
              expectedRevision: 0, content: "Edited after operator approval", clearCryptoObjectId: true,
            }));
            if (result === null) throw new Error("expected a committed canonical edit");
          }
          mutationCount++;
        };
        if (timing === "before claim") await mutate();
        const scanned = Promise.withResolvers<void>();
        let incompleteExposure = false;
        class RecoveryRepository extends PostgresMemoryReviewRepository {
          override async claimNext(input: Parameters<PostgresMemoryReviewRepository["claimNext"]>[0]) {
            try { return await super.claimNext(input); } finally { scanned.resolve(); }
          }
          override async beginModelRecoveryDispatch(claim: MemoryReviewClaim, signal?: AbortSignal) {
            // This is after the worker's last ordinary source/lease checks.
            if (timing === "at dispatch") await mutate();
            await super.beginModelRecoveryDispatch(claim, signal);
          }
          override async load(claim: MemoryReviewClaim) {
            const input = await super.load(claim);
            incompleteExposure = input.modelExposureDependencies === undefined;
            return input;
          }
        }
        let providerCalls = 0;
        const repository = new RecoveryRepository(policy, activeDb);
        const worker = new MemoryReviewWorker({
          repository,
          checkAvailable: async () => true, resolveModelId: () => model,
          prepare: async (messages, options) => {
            await options.invokeModel!({ modelId: model, messages, tools: [] });
            return { status: "prepared", turns: 2, modelId: model,
              proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] } };
          },
          invokeModel: async (_invocation, beforeProviderDispatch) => {
            if (!beforeProviderDispatch) throw new Error("missing provider dispatch guard");
            await beforeProviderDispatch();
            providerCalls++;
            if (change !== "none") throw new Error("stale input reached the counting provider");
            return new AIMessage("Nothing to save.");
          },
        }, { scanIntervalMs: 60_000, shutdownWaitMs: 10_000 });
        worker.start();
        try { await scanned.promise; } finally { await worker.stop(); }
        const unchanged = change === "none";
        expect(mutationCount).toBe(unchanged ? 0 : 1);
        expect(providerCalls).toBe(unchanged ? 1 : 0);
        if (change === "edit with incomplete exposure") expect(incompleteExposure).toBe(true);
        const [grant] = await activeDb.select().from(memoryReviewModelRecoveries)
          .where(eq(memoryReviewModelRecoveries.workId, previous.workId));
        expect(grant).toBeDefined();
        expect(grant!.spentAt !== null).toBe(unchanged);
        expect(grant!.sourceChangedAt !== null).toBe(!unchanged);
        expect(await repository.claimNext({ now: new Date() })).toBeNull();
      };
      if (change === "protected edit") {
        // Exercise the protected writer and recovery spend on PostgreSQL. Roll
        // back their enclosing fixture so ciphertext and policy changes expire together.
        const rollback = new Error("protected fixture verified");
        try {
          await db.transaction(async tx => {
            await verifyWorker(tx);
            throw rollback;
          });
        } catch (error) {
          if (error !== rollback) throw error;
        }
      } else {
        await verifyWorker(getSharedDirectDb());
      }
    } finally {
      await db.delete(memoryReviewTurns).where(inArray(memoryReviewTurns.turnId, [priorTurn, firstTurn, secondTurn]));
      if (change === "edit with incomplete exposure") await db.delete(profiles).where(eq(profiles.agentId, agentId));
    }
  });

  test("two unusable results remain exactly retryable for each service provider route", async () => {
    const routes = [
      { providerRoute: "openai", provider: "openai", model: "openai:gpt-5.6-sol" },
      { providerRoute: "venice", provider: "venice", model: "venice:z-ai-glm-5-3" },
      { providerRoute: "surplus", provider: "openai", model: "openai:gpt-5.6-sol" },
    ] as const;

    for (const route of routes) {
      await admit(randomUUID());
      await admit(randomUUID());
      let claim = await repo.claimNext({ now: new Date() });
      if (!claim) throw new Error(`expected initial ${route.providerRoute} review claim`);
      await repo.bindServiceModel(claim, () => route.model);
      let oldestReceiptId = "";

      for (const [index, reason] of (["invalid_proposal", "iteration_exhausted"] as const).entries()) {
        if (index > 0) expect(await repo.modelReplaySafety(claim)).toBe("allow");
        await db.insert(llmUsageEvents).values({
          roomId, callType: "memory_review", model: route.model, provider: route.provider,
          fundingKind: "service", providerRoute: route.providerRoute, providerRequestId: randomUUID(),
          endpoint: "/v1/chat/completions", attemptOutcome: "succeeded",
          costState: route.providerRoute === "surplus" ? "actual" : "estimated",
          ...(route.providerRoute === "surplus" ? { actualCostUsd: "0.01" } : { estimatedCostUsd: "0.01" }),
          metadata: { workId: claim.workId, attemptId: claim.attemptId },
        });
        if (index === 0) oldestReceiptId = claim.attemptId;
        await repo.fail({ claim, phase: "model", reason, retryable: false, now: new Date() });
        expect(await retryFailedMemoryReviews(db)).toEqual({ requested: 1 });
        const next = await repo.claimNext({ now: new Date() });
        if (!next) throw new Error(`expected retry after ${route.providerRoute} ${reason}`);
        expect(next.workId).toBe(claim.workId);
        claim = next;
      }

      const pruneAt = new Date();
      await db.update(memoryReviewReceipts).set({
        createdAt: new Date(pruneAt.getTime() - 2 * 86_400_000),
      }).where(eq(memoryReviewReceipts.id, oldestReceiptId));
      await repo.drainEffects({ now: pruneAt });
      const retained = await db.select({ id: memoryReviewReceipts.id }).from(memoryReviewReceipts)
        .where(eq(memoryReviewReceipts.id, oldestReceiptId));
      expect(retained).toEqual([{ id: oldestReceiptId }]);

      expect(await repo.modelReplaySafety(claim)).toBe("allow");
      expect(await repo.bindServiceModel(claim, () => "changed-default")).toBe(route.model);
      await repo.load(claim);
      const proposal: PreparedMemoryReview = { envelope, speakerUserId: userId, operations: [], snapshots: [] };
      expect(await repo.publish({ claim, proposal, modelId: route.model, now: new Date(), durationMs: 0 }))
        .toBe("published");
    }
  });

  test("a newly configured service model gets one exact rejected-review recovery", async () => {
    await admit(randomUUID());
    await admit(randomUUID());
    const now = new Date();
    const originalModel = "openai:gpt-5.6-luna";
    const previouslyTriedModel = "anthropic:claude-haiku-5-5";
    const replacementModel = "openai:gpt-5.6-sol";
    const original = await repo.claimNext({ now });
    if (!original) throw new Error("expected original review claim");
    const accepted = {
      version: 1 as const, kind: "service" as const, role: "memoryReview" as const,
      modelId: originalModel, inputCommitment: `hmac-sha256:${"c".repeat(43)}`,
    };
    await repo.bindModelOperation(original, async () => accepted);
    await db.insert(llmUsageEvents).values({
      roomId, callType: "memory_review", model: originalModel, provider: "openai",
      fundingKind: "service", providerRoute: "openai", endpoint: "/v1/responses",
      attemptOutcome: "succeeded", costState: "estimated", estimatedCostUsd: "0.01",
      metadata: { workId: original.workId, attemptId: original.attemptId },
    });
    await repo.fail({ claim: original, phase: "model", reason: "invalid_proposal", retryable: false, now });

    expect(await repo.claimNext({ now, currentServiceModelId: originalModel })).toBeNull();
    await db.insert(llmUsageEvents).values({
      roomId, callType: "memory_review", model: previouslyTriedModel, provider: "anthropic",
      fundingKind: "service", providerRoute: "anthropic", endpoint: "/v1/messages",
      attemptOutcome: "failed", failureCode: "provider_refused", costState: "unknown",
      metadata: { workId: original.workId, attemptId: randomUUID() },
    });
    expect(await repo.claimNext({ now, currentServiceModelId: previouslyTriedModel })).toBeNull();

    const recovery = await repo.claimNext({ now, currentServiceModelId: replacementModel });
    if (!recovery) throw new Error("expected automatic model-change recovery");
    expect(recovery).toMatchObject({
      workId: original.workId, turnIds: original.turnIds, automaticModelRecovery: true,
    });
    expect(await repo.bindModelOperation(recovery, async () => {
      throw new Error("the recovered binding must already be frozen");
    })).toEqual({ ...accepted, modelId: replacementModel });
    expect(await repo.modelReplaySafety(recovery)).toBe("allow");
    await repo.load(recovery);
    expect(await repo.publish({
      claim: recovery,
      proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] },
      modelId: replacementModel, now: new Date(), durationMs: 0,
    })).toBe("published");
  });

  test("a false old-model recovery signal rotates fairly and cannot starve another ready scope", async () => {
    const falseSessionId = randomUUID();
    const readySessionId = randomUUID();
    const falseThreadId = `${threadId}:false-auto:${randomUUID()}`;
    const readyThreadId = `${threadId}:ready-after-false:${randomUUID()}`;
    await db.insert(sessions).values([
      { id: falseSessionId, threadId: falseThreadId, ownerId: userId, agentId, roomId },
      { id: readySessionId, threadId: readyThreadId, ownerId: userId, agentId, roomId },
    ]);
    try {
      const messages = await db.insert(sessionMessages).values([
        { sessionId: falseSessionId, role: "user", content: "False automatic recovery one", humanTurnId: randomUUID() },
        { sessionId: falseSessionId, role: "user", content: "False automatic recovery two", humanTurnId: randomUUID() },
        { sessionId: readySessionId, role: "user", content: "Independent ready one", humanTurnId: randomUUID() },
        { sessionId: readySessionId, role: "user", content: "Independent ready two", humanTurnId: randomUUID() },
      ]).returning({ id: sessionMessages.id, sessionId: sessionMessages.sessionId, turnId: sessionMessages.humanTurnId });
      const falseAttemptId = randomUUID();
      const falseBinding = {
        version: 1 as const,
        kind: "service" as const,
        role: "memoryReview" as const,
        modelId: "openai:old-without-proof",
        inputCommitment: `hmac-sha256:${"f".repeat(43)}`,
      };
      const old = new Date(Date.now() - 60_000);
      const values = messages.map((message) => {
        const falseCandidate = message.sessionId === falseSessionId;
        return {
          sessionId: message.sessionId,
          agentId,
          roomId,
          ownerId: userId,
          actorId,
          accessScope: "namespace",
          threadId: falseCandidate ? falseThreadId : readyThreadId,
          checkpointThreadId: falseCandidate ? falseThreadId : readyThreadId,
          turnId: message.turnId!,
          sourceIds: [message.id],
          firstMessageId: message.id,
          hasHuman: 1,
          state: "completed" as const,
          completedAt: old,
          createdAt: old,
          updatedAt: falseCandidate ? old : new Date(old.getTime() + 1_000),
          ...(falseCandidate ? {
            acceptedModelBinding: falseBinding,
            attemptId: falseAttemptId,
            failurePhase: "model",
            failureCode: "invalid_proposal",
          } : {}),
        };
      });
      const inserted = await db.insert(memoryReviewTurns).values(values)
        .returning({ id: memoryReviewTurns.id, sessionId: memoryReviewTurns.sessionId });
      const readyTurnIds = inserted.filter(turn => turn.sessionId === readySessionId).map(turn => turn.id);
      const ready = await repo.claimNext({ now: new Date(), currentServiceModelId: "openai:new-model" });
      expect(ready && [...ready.turnIds].sort()).toEqual([...readyTurnIds].sort());
    } finally {
      await db.delete(memoryReviewTurns).where(inArray(memoryReviewTurns.sessionId, [falseSessionId, readySessionId]));
      await db.delete(sessionMessages).where(inArray(sessionMessages.sessionId, [falseSessionId, readySessionId]));
      await db.delete(sessions).where(inArray(sessions.id, [falseSessionId, readySessionId]));
    }
  });

  test.each([
    ["first", 0], ["middle", 132], ["last", 264],
  ] as const)("a missing %s source in a 265-source burst is held while healthy scopes and the 336-turn suffix advance", async (_position, missingIndex) => {
    const fixtureThread = `${threadId}:missing-source:${randomUUID()}`;
    const healthyThread = `${threadId}:missing-source-healthy:${randomUUID()}`;
    const created = new Date("2026-01-02T03:04:05.000Z");
    const [fixtureSession, healthySession] = await db.insert(sessions).values([
      { threadId: fixtureThread, ownerId: userId, agentId, roomId },
      { threadId: healthyThread, ownerId: userId, agentId, roomId },
    ]).returning({ id: sessions.id, threadId: sessions.threadId });
    if (!fixtureSession || !healthySession) throw new Error("expected missing-source fixture sessions");
    try {
      const sourceRows = await db.insert(sessionMessages).values(Array.from({ length: 6_124 }, (_value, index) => ({
        sessionId: fixtureSession.id,
        role: "user",
        content: `Synthetic bounded source ${index}`,
        createdAt: new Date(created.getTime() + index),
      }))).returning({ id: sessionMessages.id });
      const burstSourceIds = sourceRows.slice(0, 265).map((row) => row.id);
      const cleanSourceIds = sourceRows.slice(265).map((row) => row.id);
      const missingSourceId = burstSourceIds[missingIndex]!;
      await db.delete(sessionMessages).where(eq(sessionMessages.id, missingSourceId));

      const burstTurns = Array.from({ length: 12 }, (_value, index) => {
        const start = Math.floor(index * burstSourceIds.length / 12);
        const end = Math.floor((index + 1) * burstSourceIds.length / 12);
        const sourceIds = burstSourceIds.slice(start, end);
        return {
          generationId: randomUUID(), sessionId: fixtureSession.id, agentId, roomId,
          ownerId: userId, actorId, accessScope: "namespace", threadId: fixtureThread,
          checkpointThreadId: fixtureThread, turnId: randomUUID(), sourceIds,
          firstMessageId: sourceIds[0]!, hasHuman: 1,
          state: "completed" as const, completedAt: created,
          createdAt: new Date(created.getTime() + index), updatedAt: new Date(created.getTime() + index),
        };
      });
      const cleanTurns = Array.from({ length: 336 }, (_value, index) => {
        const start = Math.floor(index * cleanSourceIds.length / 336);
        const end = Math.floor((index + 1) * cleanSourceIds.length / 336);
        const sourceIds = cleanSourceIds.slice(start, end);
        return {
        generationId: randomUUID(), sessionId: fixtureSession.id, agentId, roomId,
        ownerId: userId, actorId, accessScope: "namespace", threadId: fixtureThread,
        checkpointThreadId: fixtureThread, turnId: randomUUID(), sourceIds,
        firstMessageId: sourceIds[0]!, hasHuman: 1, state: "completed" as const, completedAt: created,
        createdAt: new Date(created.getTime() + 20 + index), updatedAt: new Date(created.getTime() + 20 + index),
      }; });
      const inserted = await db.insert(memoryReviewTurns).values([...burstTurns, ...cleanTurns])
        .returning({ id: memoryReviewTurns.id, sourceIds: memoryReviewTurns.sourceIds });
      expect(cleanTurns).toHaveLength(336);
      expect(cleanTurns.reduce((count, turn) => count + turn.sourceIds.length, 0)).toBe(5_859);
      const missingTurn = inserted.find((turn) => turn.sourceIds.includes(missingSourceId));
      if (!missingTurn) throw new Error("expected one missing-source turn");
      const burstTurnIds = inserted.slice(0, 12).map((turn) => turn.id);
      const cleanTurnIds = inserted.slice(12).map((turn) => turn.id);

      const healthyMessages = await db.insert(sessionMessages).values(Array.from({ length: 12 }, (_value, index) => ({
        sessionId: healthySession.id, role: "user", content: `Synthetic healthy scope ${index}`,
      }))).returning({ id: sessionMessages.id });
      const healthyTurnIds = await db.insert(memoryReviewTurns).values(healthyMessages.map((message, index) => ({
        generationId: randomUUID(), sessionId: healthySession.id, agentId, roomId,
        ownerId: userId, actorId, accessScope: "namespace", threadId: healthyThread,
        checkpointThreadId: healthyThread, turnId: randomUUID(), sourceIds: [message.id],
        firstMessageId: message.id, hasHuman: 1, state: "completed" as const, completedAt: created,
        createdAt: new Date(created.getTime() + 1_000 + index), updatedAt: new Date(created.getTime() + 1_000 + index),
      }))).returning({ id: memoryReviewTurns.id });

      const fixtureRepo = new PostgresMemoryReviewRepository({ ...policy, threshold: () => 12 }, getSharedDirectDb());
      const healthy = await fixtureRepo.claimNext({ now: new Date() });
      if (!healthy) throw new Error("expected healthy second scope to rotate past invalid input");
      expect([...healthy.turnIds].sort()).toEqual(healthyTurnIds.map((turn) => turn.id).sort());
      await fixtureRepo.load(healthy);
      const proposal: PreparedMemoryReview = { envelope, speakerUserId: userId, operations: [], snapshots: [] };
      expect(await fixtureRepo.publish({
        claim: healthy, proposal, modelId: "fixture:missing-source", now: new Date(), durationMs: 0,
      })).toBe("published");

      const [held] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.id, missingTurn.id));
      expect(held).toMatchObject({ failurePhase: "input", failureCode: "source_changed", failureCount: 1 });
      expect(held?.holdFingerprint).toMatch(/^[0-9a-f]{64}$/);
      const independent = await fixtureRepo.claimNext({ now: new Date() });
      if (!independent) throw new Error("expected valid burst members to advance around the held turn");
      expect(independent.turnIds).not.toContain(missingTurn.id);
      expect(independent.turnIds).toEqual([
        ...burstTurnIds.filter((id) => id !== missingTurn.id), cleanTurnIds[0]!,
      ]);
      await fixtureRepo.load(independent);
      expect(await fixtureRepo.publish({
        claim: independent, proposal, modelId: "fixture:missing-source", now: new Date(), durationMs: 0,
      })).toBe("published");
      const suffix = await fixtureRepo.claimNext({ now: new Date() });
      if (!suffix) throw new Error("expected the clean 336-turn suffix to remain eligible");
      expect(suffix.turnIds).toEqual(cleanTurnIds.slice(1, 13));
      expect(suffix.sourceIds.every((id) => cleanSourceIds.includes(id))).toBe(true);
      await fixtureRepo.load(suffix);
      expect(await fixtureRepo.publish({
        claim: suffix, proposal, modelId: "fixture:missing-source", now: new Date(), durationMs: 0,
      })).toBe("published");

      const receiptCount = await db.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM memory_review_receipts
        WHERE work_id=${held!.generationId}
      `);
      expect(receiptCount[0]?.count).toBe(0);
      await fixtureRepo.claimNext({ now: new Date(held!.retryAt!.getTime() + 1) });
      const [unchanged] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.id, missingTurn.id));
      expect(unchanged?.failureCount).toBe(1);
      expect(unchanged?.holdFingerprint).toBe(held?.holdFingerprint);
    } finally {
      await db.delete(memoryReviewTurns).where(inArray(memoryReviewTurns.sessionId, [fixtureSession.id, healthySession.id]));
      await db.delete(sessionMessages).where(inArray(sessionMessages.sessionId, [fixtureSession.id, healthySession.id]));
      await db.delete(sessions).where(inArray(sessions.id, [fixtureSession.id, healthySession.id]));
    }
  });

  test.each(["clean", "previous wire", "uncorrelated wire", "previous grant", "published", "covered peer", "edited", "edited at cutoff", "funding bound"] as const)(
    "a legacy missing-source batch releases independently verifiable siblings only under fresh admission: %s",
    async (condition) => {
      const thread = `${threadId}:legacy-source:${randomUUID()}`;
      const [session] = await db.insert(sessions).values({ threadId: thread, ownerId: userId, agentId, roomId }).returning();
      additionalSessionIds.push(session!.id);
      const messages = [];
      for (let n = 0; n < 3; n++) messages.push(await admitFor(session!.id, thread, randomUUID()));
      const turns = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, session!.id))
        .orderBy(memoryReviewTurns.firstMessageId);
      const [missing, gap, intact] = turns;
      const attemptId = randomUUID();
      const attempted = new Date(Date.now() + 1000);
      const now = new Date(attempted.getTime() + 1000);
      await db.update(memoryReviewTurns).set({ lastAttemptAt: attempted }).where(eq(memoryReviewTurns.sessionId, session!.id));
      await db.update(memoryReviewTurns).set({
        attemptId, failurePhase: "input", failureCode: "source_changed", retryAt: attempted,
      }).where(inArray(memoryReviewTurns.id, [missing!.id, intact!.id]));
      await db.update(memoryReviewTurns).set({ sourceIds: [-1] }).where(eq(memoryReviewTurns.id, missing!.id));
      if (condition === "previous wire" || condition === "uncorrelated wire") {
        await db.insert(llmUsageEvents).values({
          roomId, callType: "memory_review", model: "fixture:prior", provider: "fixture",
          fundingKind: "service", providerRoute: "surplus", providerRequestId: randomUUID(),
          endpoint: "/v1/chat/completions", attemptOutcome: "succeeded", costState: "pending",
          metadata: condition === "previous wire" ? { workId: gap!.generationId, attemptId: randomUUID() } : {},
        });
      } else if (condition === "previous grant") {
        await db.insert(memoryReviewModelRecoveries).values({
          workId: gap!.generationId, headTurnId: gap!.id, blockedAttemptId: randomUUID(),
          authorizedBy: userId, authorizedAt: attempted, spentAt: attempted, turnIds: turns.map(turn => turn.id),
        });
      } else if (condition === "published") {
        await db.insert(memoryReviewReceipts).values({
          id: randomUUID(), workId: intact!.generationId, actorId, ownerId: userId, agentId,
          modelId: "fixture:prior", outcome: "published", counts: { created: 0, replaced: 0, promoted: 0, demoted: 0 },
          effects: [], durationMs: 0,
        });
      } else if (condition === "covered peer") {
        const peerTurnId = randomUUID();
        await admitFor(session!.id, thread, peerTurnId);
        const [peer] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.turnId, peerTurnId));
        const [receipt] = await db.insert(memoryReviewReceipts).values({
          id: randomUUID(), workId: peer!.generationId, actorId, ownerId: userId, agentId,
          modelId: "fixture:prior", outcome: "published", counts: { created: 0, replaced: 0, promoted: 0, demoted: 0 },
          effects: [], durationMs: 0,
        }).returning({ id: memoryReviewReceipts.id });
        await db.update(memoryReviewTurns).set({ state: "covered", receiptId: receipt!.id, lastAttemptAt: attempted })
          .where(eq(memoryReviewTurns.id, peer!.id));
      } else if (condition === "edited" || condition === "edited at cutoff") {
        await db.update(sessionMessages).set({
          editRevision: 1, editedAt: condition === "edited at cutoff" ? attempted : now,
        }).where(eq(sessionMessages.id, messages[2]!));
      } else if (condition === "funding bound") {
        await db.update(memoryReviewTurns).set({ acceptedModelBinding: { kind: "service", modelId: "fixture:prior" } })
          .where(eq(memoryReviewTurns.id, intact!.id));
      }
      try {
        expect(await repo.claimNext({ now })).toBeNull();
        const fresh = await repo.claimNext({ now });
        if (condition === "clean") {
          expect(fresh?.turnIds).toEqual([gap!.id, intact!.id]);
          expect(fresh?.modelRecovery).toBeUndefined();
          expect(await repo.hasAcceptedModelBinding(fresh!)).toBe(false);
          const input = await repo.load(fresh!);
          expect(input.reviewSegments.map(turn => turn.sourceIds)).toEqual([[messages[1]!], [messages[2]!]]);
          const proposal: PreparedMemoryReview = { envelope, speakerUserId: userId, operations: [], snapshots: [] };
          expect(await repo.publish({ claim: fresh!, proposal, modelId: "fixture:no-change", now, durationMs: 0 })).toBe("published");
        } else {
          expect(fresh).toBeNull();
          const [kept] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.id, intact!.id));
          expect(kept).toMatchObject({ attemptId, failureCode: "source_changed", receiptId: null });
        }
        const [held] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.id, missing!.id));
        expect(held).toMatchObject({ attemptId, failureCode: "source_changed", receiptId: null });
      } finally {
        await db.delete(llmUsageEvents).where(and(eq(llmUsageEvents.roomId, roomId), eq(llmUsageEvents.model, "fixture:prior")));
        await db.delete(memoryReviewReceipts).where(inArray(memoryReviewReceipts.workId, turns.map(turn => turn.generationId)));
        await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, session!.id));
      }
    },
  );

  test.each(["author", "no receipt", "different room", "different actor", "different owner",
    "moderator", "earlier receipt", "partial deletion", "prior grant", "prior usage", "prior publication"] as const)(
    "conclude an input-only hold only for confirmed author deletions: %s",
    async condition => {
      const thread = `${threadId}:deletion:${randomUUID()}`;
      const [session] = await db.insert(sessions).values({ threadId: thread, ownerId: userId, agentId, roomId }).returning();
      additionalSessionIds.push(session!.id);
      const turnId = randomUUID();
      const sourceId = await admitFor(session!.id, thread, turnId);
      const survivor = condition === "partial deletion" ? await admitFor(session!.id, thread, turnId) : null;
      const [turn] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.turnId, turnId));
      const workId = turn!.generationId;
      const attemptId = randomUUID();
      const pending = new Date(Date.now() + 1000);
      const now = new Date(pending.getTime() + 1000);
      try {
        await db.transaction(async tx => {
          await deleteMessageHardInTx(tx, sourceId);
          if (condition !== "no receipt") await tx.insert(messageDeletionReceipts).values({
            operationId: randomUUID(), roomId: condition === "different room" ? randomUUID() : roomId, messageId: sourceId,
            ...(condition === "earlier receipt" && { committedAt: sql`date_trunc('milliseconds', now())` }),
            actorUserId: condition === "different owner" ? randomUUID() : userId,
            actorId: condition === "different actor" ? randomUUID() : actorId,
            source: "room_message", authority: condition === "moderator" ? "room_owner" : "author", outcome: "deleted",
          });
          // Even a stale deletion receipt cannot exclude a currently present source.
          if (survivor !== null) await tx.insert(messageDeletionReceipts).values({
            operationId: randomUUID(), roomId, messageId: survivor, actorUserId: userId,
            actorId, source: "room_message", authority: "author", outcome: "deleted",
          });
          await tx.update(memoryReviewTurns).set({
            state: "interrupted", attemptId, lastAttemptAt: pending, failurePhase: "input",
            failureCode: "source_changed", retryAt: pending,
            ...(condition === "earlier receipt" && {
              createdAt: sql`date_trunc('milliseconds', now()) + interval '1 microsecond'`,
            }),
          }).where(eq(memoryReviewTurns.id, turn!.id));
          if (condition === "prior grant") await tx.insert(memoryReviewModelRecoveries).values({
            workId, headTurnId: turn!.id, authorizedBy: userId, authorizedAt: pending,
            blockedAttemptId: attemptId, turnIds: [turn!.id],
          });
          if (condition === "prior publication") await tx.insert(memoryReviewReceipts).values({
            id: randomUUID(), workId, actorId, ownerId: userId, agentId, modelId: "test:prior",
            outcome: "published", counts: { created: 0, replaced: 0, promoted: 0, demoted: 0 }, effects: [], durationMs: 0,
          });
          if (condition === "prior usage") await tx.insert(llmUsageEvents).values({
            roomId, callType: "memory_review", model: "test:deleted", provider: "fixture",
            fundingKind: "service", providerRoute: "surplus", providerRequestId: randomUUID(),
            endpoint: "/v1/chat/completions", attemptOutcome: "succeeded", costState: "pending",
            metadata: { workId, attemptId },
          });
        });
        const readStatus = () => queryMemoryReviewStatus(db, {
          since: pending, until: now, now, threshold: 2, enabled: true, includeRecovery: true,
          model: { available: true, id: "test:review", provider: "fixture", source: "conductor" },
          encryption: { available: true, mode: "ordinary" },
        });
        const before = condition === "author" ? await readStatus() : null;
        expect(await repo.claimNext({ now })).toBeNull();
        const [saved] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.id, turn!.id));
        expect(saved).toMatchObject({
          state: "interrupted", failureCode: "source_changed",
          generationId: workId, receiptId: null, acceptedModelBinding: null, attemptId,
        });
        if (condition !== "author") {
          expect(saved?.holdFingerprint).not.toBe(MEMORY_REVIEW_AUTHOR_DELETED);
          return;
        }
        expect(saved).toMatchObject({ holdFingerprint: MEMORY_REVIEW_AUTHOR_DELETED, retryAt: null, leaseUntil: null });
        const status = await readStatus();
        expect(status.current.caughtUp).toBe(before!.current.caughtUp + 1);
        expect(status.heldTurns?.sourceChanged).toBe(before!.heldTurns?.sourceChanged);
        expect(status.lastSuccessfulReviewAt).toBe(before!.lastSuccessfulReviewAt);
        expect(await db.select().from(memoryReviewReceipts).where(eq(memoryReviewReceipts.workId, workId))).toHaveLength(0);
        await db.transaction(tx => markMemoryReviewTurnInTx(tx, { threadId: thread, agentId, turnId, state: "completed" }));
        const [afterLateMark] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.id, turn!.id));
        expect(afterLateMark).toMatchObject({ state: "interrupted", holdFingerprint: MEMORY_REVIEW_AUTHOR_DELETED });
        const later = await admitFor(session!.id, thread, turnId);
        const [resumed] = await db.select().from(memoryReviewTurns).where(eq(memoryReviewTurns.id, turn!.id));
        expect(resumed).toMatchObject({ state: "completed", sourceIds: [later], attemptId: null, receiptId: null, hasHuman: 1 });
        expect(resumed?.generationId).not.toBe(workId);
      } finally {
        await db.delete(llmUsageEvents).where(and(eq(llmUsageEvents.roomId, roomId), eq(llmUsageEvents.model, "test:deleted")));
        await db.delete(memoryReviewReceipts).where(eq(memoryReviewReceipts.workId, workId));
        await db.delete(messageDeletionReceipts).where(inArray(messageDeletionReceipts.messageId, turn!.sourceIds));
        await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, session!.id));
      }
    },
  );

  test.each(["confirmed deletions", "unconfirmed sibling", "previous usage"] as const)(
    "separated author-deleted members are rechecked together: %s",
    async condition => {
      const thread = `${threadId}:grouped-deletion:${randomUUID()}`;
      const [session] = await db.insert(sessions).values({ threadId: thread, ownerId: userId, agentId, roomId }).returning();
      additionalSessionIds.push(session!.id);
      const first = await admitFor(session!.id, thread, randomUUID(), "Deleted first turn");
      const middle = await admitFor(session!.id, thread, randomUUID(), "Intact middle turn");
      const last = await admitFor(session!.id, thread, randomUUID(), "Deleted last turn");
      const originalRepo = new PostgresMemoryReviewRepository({ ...policy, threshold: () => 3 });
      const attemptedAt = new Date(Date.now() + 1000);
      const previous = await originalRepo.claimNext({ now: attemptedAt });
      if (!previous || previous.turnIds.length !== 3) throw new Error("expected an original three-turn Memory claim");
      expect(previous.sourceIds).toEqual([first, middle, last]);
      const [firstTurn, middleTurn, lastTurn] = previous.turnIds;
      const usageModel = "fixture:grouped-deletion-prior-usage";
      try {
        await db.transaction(async tx => {
          for (const sourceId of [first, last]) await deleteMessageHardInTx(tx, sourceId);
          for (const sourceId of condition === "unconfirmed sibling" ? [first] : [first, last]) {
            await tx.insert(messageDeletionReceipts).values({
              operationId: randomUUID(), roomId, messageId: sourceId, actorUserId: userId, actorId,
              source: "room_message", authority: "author", outcome: "deleted",
            });
          }
          if (condition === "previous usage") await tx.insert(llmUsageEvents).values({
            roomId, callType: "memory_review", model: usageModel, provider: "fixture",
            fundingKind: "service", providerRoute: "surplus", providerRequestId: randomUUID(),
            endpoint: "/v1/chat/completions", attemptOutcome: "succeeded", costState: "pending",
            metadata: { workId: previous.workId, attemptId: previous.attemptId },
          });
        });
        await originalRepo.fail({ claim: previous, phase: "input", reason: "source_changed", retryable: true, now: attemptedAt });
        const now = new Date(attemptedAt.getTime() + policy.retryMs + 1);
        const providerCalls: Array<{ attemptId: string; sourceIds: number[]; messages: unknown[] }> = [];

        const scan = async () => {
          const done = Promise.withResolvers<MemoryReviewClaim | null>();
          let claim: MemoryReviewClaim | null = null;
          class ObservedRepository extends PostgresMemoryReviewRepository {
            override async claimNext(input: Parameters<PostgresMemoryReviewRepository["claimNext"]>[0]) {
              claim = await super.claimNext(input);
              if (!claim) done.resolve(null);
              return claim;
            }
          }
          const repository = new ObservedRepository(policy);
          const worker = new MemoryReviewWorker({
            repository, checkAvailable: async () => true, resolveModelId: () => "fixture:grouped-deletion",
            now: () => now, observeAttempt: () => done.resolve(claim), onError: (_phase, error) => done.reject(error),
            invokeModel: async ({ messages }, beforeProviderDispatch) => {
              await beforeProviderDispatch!();
              providerCalls.push({ attemptId: claim!.attemptId, sourceIds: claim!.sourceIds,
                messages: messages.map(message => message.content) });
              return new AIMessage("Nothing to save.");
            },
            prepare: async (messages, options) => {
              await options.invokeModel!({ messages, tools: [], modelId: options.modelId! });
              return { status: "prepared", turns: 2, modelId: options.modelId!,
                proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] } };
            },
          }, { scanIntervalMs: 60_000, shutdownWaitMs: 10_000 });
          worker.start();
          try { return await done.promise; } finally { await worker.stop(); }
        };

        expect(await scan()).toBeNull();
        expect(providerCalls).toHaveLength(0);
        const readTurns = async () => new Map((await db.select().from(memoryReviewTurns)
          .where(eq(memoryReviewTurns.sessionId, session!.id))).map(turn => [turn.id, turn]));
        const beforeReview = await readTurns();
        for (const [id, confirmed] of [[firstTurn, condition !== "previous usage"],
          [lastTurn, condition === "confirmed deletions"]] as const) {
          const held = beforeReview.get(id!);
          expect(held).toMatchObject({ attemptId: previous.attemptId, failurePhase: "input",
            failureCode: "source_changed", receiptId: null, acceptedModelBinding: null, leaseUntil: null });
          if (confirmed) expect(held).toMatchObject({ holdFingerprint: MEMORY_REVIEW_AUTHOR_DELETED, retryAt: null });
          else {
            expect(held?.holdFingerprint).not.toBe(MEMORY_REVIEW_AUTHOR_DELETED);
            expect(held?.retryAt).toBeInstanceOf(Date);
          }
        }
        const next = await admitFor(session!.id, thread, randomUUID(), "Intact later turn");
        const readStatus = () => queryMemoryReviewStatus(db, {
          since: attemptedAt, until: now, now, threshold: policy.threshold(), enabled: true, includeRecovery: true,
          model: { available: true, id: "fixture:grouped-deletion", provider: "fixture", source: "conductor" },
          encryption: { available: true, mode: "ordinary" },
        });
        const beforeDependent = condition === "confirmed deletions" ? await readStatus() : null;
        const dependentTurnId = randomUUID();
        const dependent = await admitFor(session!.id, thread, dependentTurnId, "Depends on deleted last turn");
        await db.update(memoryReviewTurns).set({ sourceIds: [last, dependent] })
          .where(eq(memoryReviewTurns.turnId, dependentTurnId));
        const afterDependent = await admitFor(session!.id, thread, randomUUID(), "Follows the dependent turn");
        if (condition === "previous usage") {
          expect(beforeReview.get(middleTurn!)).toMatchObject({ attemptId: previous.attemptId, failureCode: "source_changed" });
          expect(await scan()).toBeNull();
          expect(providerCalls).toHaveLength(0);
          return;
        }
        expect(beforeReview.get(middleTurn!)).toMatchObject({ attemptId: null, failureCode: null });
        const fresh = await scan();
        if (!fresh) throw new Error("expected the intact middle and later turns to be eligible for fresh review");
        expect(fresh.sourceIds).toEqual([middle, next]);
        expect(fresh.attemptId).not.toBe(previous.attemptId);
        expect(fresh.workId).not.toBe(previous.workId);
        expect(providerCalls).toEqual([{ attemptId: fresh.attemptId, sourceIds: [middle, next],
          messages: ["Intact middle turn", "Intact later turn"] }]);
        const afterReview = await readTurns();
        expect(afterReview.get(middleTurn!)).toMatchObject({ state: "covered", receiptId: fresh.attemptId });
        expect([...afterReview.values()].filter(turn => turn.sourceIds.includes(dependent)
          || turn.sourceIds.includes(afterDependent)).map(turn => turn.receiptId)).toEqual([null, null]);
        expect(await scan()).toBeNull();
        expect(providerCalls).toHaveLength(1);
        if (beforeDependent !== null) {
          const status = await readStatus();
          expect(status.current.due).toBe(beforeDependent.current.due - 1);
          expect(status.current.blocked).toBe(beforeDependent.current.blocked + 1);
          expect(status.heldTurns?.sourceChanged).toBe(beforeDependent.heldTurns?.sourceChanged);
        }
      } finally {
        await db.delete(llmUsageEvents).where(and(eq(llmUsageEvents.roomId, roomId), eq(llmUsageEvents.model, usageModel)));
        await db.delete(messageDeletionReceipts).where(inArray(messageDeletionReceipts.messageId, [first, last]));
        const removed = await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, session!.id))
          .returning({ workId: memoryReviewTurns.generationId });
        await db.delete(memoryReviewReceipts).where(inArray(memoryReviewReceipts.workId, removed.map(turn => turn.workId)));
      }
    },
  );

  test("a hung earliest effect is recovered by one of two workers without a late duplicate audit", async () => {
    const firstReceiptId = randomUUID();
    const secondReceiptId = randomUUID();
    const firstOperationId = `memory-effect:${randomUUID()}`;
    const secondOperationId = `memory-effect:${randomUUID()}`;
    const now = new Date();
    const effect = (operationId: string, memoryId: string) => ({
      operationId, memoryId, action: "replaced" as const, changeKind: "replace" as const,
      audit: { kind: "memory.edit" as const, memoryId, action: "replace" as const,
        outcome: "success" as const, actorId: userId, ip: "" },
    });
    const hang = Promise.withResolvers<void>();
    let firstInvocation = true;
    const semantic = new Set<string>();
    const audits: string[] = [];
    installAuthoredMemorySemanticChangeSink(async (change) => {
      if (change.changeRef.endsWith(firstOperationId) && firstInvocation) {
        firstInvocation = false;
        await hang.promise;
      }
      semantic.add(change.changeRef);
    });
    setMemoryAuditSink((event) => { if (event.operationId) audits.push(event.operationId); });
    try {
      await db.insert(memoryReviewReceipts).values([
        { id: firstReceiptId, workId: randomUUID(), actorId, ownerId: userId, agentId,
          modelId: "fixture:effect", counts: { created: 0, replaced: 1, promoted: 0, demoted: 0 },
          effects: [effect(firstOperationId, randomUUID())], durationMs: 0, createdAt: now },
        { id: secondReceiptId, workId: randomUUID(), actorId, ownerId: userId, agentId,
          modelId: "fixture:effect", counts: { created: 0, replaced: 1, promoted: 0, demoted: 0 },
          effects: [effect(secondOperationId, randomUUID())], durationMs: 0,
          createdAt: new Date(now.getTime() + 1) },
      ]);
      const deliveryPolicy = { ...policy, retryMs: 5, retentionBatchSize: 10 };
      const firstWorker = new PostgresMemoryReviewRepository(deliveryPolicy, getSharedDirectDb());
      await firstWorker.drainEffects({ now });
      for (let attempt = 0; attempt < 100; attempt++) {
        const [later] = await db.select().from(memoryReviewEffectDeliveries)
          .where(eq(memoryReviewEffectDeliveries.receiptId, secondReceiptId));
        if (later?.deliveredAt) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      const [later] = await db.select().from(memoryReviewEffectDeliveries)
        .where(eq(memoryReviewEffectDeliveries.receiptId, secondReceiptId));
      expect(later?.deliveredAt).not.toBeNull();
      expect(audits).toContain(secondOperationId);

      await firstWorker.stopEffects(1);
      // Simulate this stopped worker's expired lease. Both replacements use
      // the live clock, including while they compete with the audit renewal.
      const abandoned = await db.update(memoryReviewEffectDeliveries).set({
        leaseUntil: sql`statement_timestamp() - interval '1 second'`,
      }).where(and(
        eq(memoryReviewEffectDeliveries.receiptId, firstReceiptId),
        isNull(memoryReviewEffectDeliveries.deliveredAt),
      )).returning({ id: memoryReviewEffectDeliveries.id });
      expect(abandoned).toHaveLength(1);
      const recoveryNow = new Date();
      const recoveryA = new PostgresMemoryReviewRepository(deliveryPolicy, getSharedDirectDb());
      const recoveryB = new PostgresMemoryReviewRepository(deliveryPolicy, getSharedDirectDb());
      await Promise.all([
        recoveryA.drainEffects({ now: recoveryNow }),
        recoveryB.drainEffects({ now: recoveryNow }),
      ]);
      for (let attempt = 0; attempt < 100; attempt++) {
        const [recovered] = await db.select().from(memoryReviewEffectDeliveries)
          .where(eq(memoryReviewEffectDeliveries.receiptId, firstReceiptId));
        if (recovered?.deliveredAt) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      const [recovered] = await db.select().from(memoryReviewEffectDeliveries)
        .where(eq(memoryReviewEffectDeliveries.receiptId, firstReceiptId));
      expect(recovered?.deliveredAt).toBeInstanceOf(Date);
      expect(recovered?.attemptCount).toBe(2);
      expect(audits.filter((id) => id === firstOperationId)).toHaveLength(1);
      hang.resolve();
      await firstWorker.stopEffects(2_000);
      expect(audits.filter((id) => id === firstOperationId)).toHaveLength(1);
      expect([...semantic].filter((id) => id.endsWith(firstOperationId))).toHaveLength(1);
      await Promise.all([recoveryA.stopEffects(100), recoveryB.stopEffects(100)]);
    } finally {
      hang.resolve();
      setMemoryAuditSink(null);
      _resetAuthoredMemorySemanticChangeSinkForTests();
      await db.delete(memoryReviewReceipts).where(inArray(memoryReviewReceipts.id, [firstReceiptId, secondReceiptId]));
    }
  });

  test("a restarted worker clears a small missing-source hold after exact restoration", async () => {
    const fixtureThread = `${threadId}:restored-source:${randomUUID()}`;
    const [fixtureSession] = await db.insert(sessions).values({
      threadId: fixtureThread, ownerId: userId, agentId, roomId,
    }).returning({ id: sessions.id });
    if (!fixtureSession) throw new Error("expected restoration fixture session");
    try {
      const messages = await db.insert(sessionMessages).values([0, 1].map((index) => ({
        sessionId: fixtureSession.id, role: "user", content: `Restorable source ${index}`,
      }))).returning({ id: sessionMessages.id });
      await db.insert(memoryReviewTurns).values(messages.map((message) => ({
        generationId: randomUUID(), sessionId: fixtureSession.id, agentId, roomId,
        ownerId: userId, actorId, accessScope: "namespace", threadId: fixtureThread,
        checkpointThreadId: fixtureThread, turnId: randomUUID(), sourceIds: [message.id],
        firstMessageId: message.id, hasHuman: 1, state: "completed" as const,
        completedAt: new Date(),
      })));
      const deleted = messages[0]!.id;
      await db.delete(sessionMessages).where(eq(sessionMessages.id, deleted));
      const firstWorker = new PostgresMemoryReviewRepository(policy, getSharedDirectDb());
      const heldAt = new Date();
      expect(await firstWorker.claimNext({ now: heldAt })).toBeNull();
      const [held] = await db.select().from(memoryReviewTurns)
        .where(sql`${memoryReviewTurns.sourceIds} @> ${JSON.stringify([deleted])}::jsonb`);
      expect(held?.failureCode).toBe("source_changed");

      await db.insert(sessionMessages).values({
        id: deleted, sessionId: fixtureSession.id, role: "user", content: "Restorable source 0",
      });
      const restarted = new PostgresMemoryReviewRepository(policy, getSharedDirectDb());
      const due = new Date(held!.retryAt!.getTime() + 1);
      expect(await restarted.claimNext({ now: due })).toBeNull();
      const restored = await restarted.claimNext({ now: new Date(due.getTime() + 1) });
      if (!restored) throw new Error("expected restored source to rejoin its exact review batch");
      expect(restored.sourceIds).toEqual(messages.map((message) => message.id));
      await restarted.load(restored);
      expect(await restarted.publish({
        claim: restored,
        proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] },
        modelId: "fixture:restored-source", now: new Date(), durationMs: 0,
      })).toBe("published");
    } finally {
      await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, fixtureSession.id));
      await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, fixtureSession.id));
      await db.delete(sessions).where(eq(sessions.id, fixtureSession.id));
    }
  });

  test.each(["provider_outcome_unknown", "invalid_proposal"] as const)("a %s predecessor isolates only its dependent turns", async (failureCode) => {
    const fixtureThread = `${threadId}:hidden-held-dependency:${randomUUID()}`;
    const [fixtureSession] = await db.insert(sessions).values({
      threadId: fixtureThread, ownerId: userId, agentId, roomId,
    }).returning({ id: sessions.id });
    if (!fixtureSession) throw new Error("expected hidden-dependency fixture session");
    additionalSessionIds.push(fixtureSession.id);
    const heldAttemptId = randomUUID();
    const heldWorkId = randomUUID();
    const cleanWorkId = randomUUID();
    const dependentWorkId = randomUUID();
    try {
      const messages = await db.insert(sessionMessages).values(["held", "clean-a", "clean-b", "dependent"]
        .map((content) => ({ sessionId: fixtureSession.id, role: "user" as const, content })))
        .returning({ id: sessionMessages.id });
      const rows = await db.insert(memoryReviewTurns).values([
        {
          generationId: heldWorkId, sessionId: fixtureSession.id, agentId, roomId,
          ownerId: userId, actorId, accessScope: "namespace", threadId: fixtureThread,
          checkpointThreadId: fixtureThread, turnId: randomUUID(), sourceIds: [messages[0]!.id],
          firstMessageId: messages[0]!.id, hasHuman: 1, state: "completed" as const,
          attemptId: heldAttemptId, failurePhase: "model", failureCode,
        },
        {
          generationId: cleanWorkId, sessionId: fixtureSession.id, agentId, roomId,
          ownerId: userId, actorId, accessScope: "namespace", threadId: fixtureThread,
          checkpointThreadId: fixtureThread, turnId: randomUUID(), sourceIds: [messages[1]!.id],
          firstMessageId: messages[1]!.id, hasHuman: 1, state: "completed" as const,
        },
        {
          generationId: randomUUID(), sessionId: fixtureSession.id, agentId, roomId,
          ownerId: userId, actorId, accessScope: "namespace", threadId: fixtureThread,
          checkpointThreadId: fixtureThread, turnId: randomUUID(), sourceIds: [messages[2]!.id],
          firstMessageId: messages[2]!.id, hasHuman: 1, state: "completed" as const,
        },
        {
          generationId: dependentWorkId, sessionId: fixtureSession.id, agentId, roomId,
          ownerId: userId, actorId, accessScope: "namespace", threadId: fixtureThread,
          checkpointThreadId: fixtureThread, turnId: randomUUID(),
          sourceIds: [messages[0]!.id, messages[3]!.id], firstMessageId: messages[3]!.id,
          hasHuman: 1, state: "completed" as const,
        },
      ]).returning({ id: memoryReviewTurns.id });
      await db.insert(memoryReviewReceipts).values({
        id: heldAttemptId, workId: heldWorkId, actorId, ownerId: userId, agentId,
        modelId: "surplus:held", outcome: "failed", phase: "model", code: failureCode,
        counts: { created: 0, replaced: 0, promoted: 0, demoted: 0 }, effects: [], durationMs: 0,
      });

      const fixtureRepo = new PostgresMemoryReviewRepository({ ...policy, threshold: () => 2 }, getSharedDirectDb());
      let providerCalls = 0;
      const published = Promise.withResolvers<void>();
      const repository: MemoryReviewRepository = {
        claimNext: input => fixtureRepo.claimNext(input),
        assertCurrent: claim => fixtureRepo.assertCurrent(claim),
        load: claim => fixtureRepo.load(claim),
        modelReplaySafety: claim => fixtureRepo.modelReplaySafety(claim),
        previewServiceModel: (claim, resolve) => fixtureRepo.previewServiceModel(claim, resolve),
        bindServiceModel: (claim, resolve) => fixtureRepo.bindServiceModel(claim, resolve),
        reconcile: claim => fixtureRepo.reconcile(claim),
        publish: async input => { const result = await fixtureRepo.publish(input); published.resolve(); return result; },
        fail: input => fixtureRepo.fail(input),
        drainEffects: input => fixtureRepo.drainEffects(input),
        stopEffects: waitMs => fixtureRepo.stopEffects(waitMs),
      };
      const worker = new MemoryReviewWorker({
        repository, checkAvailable: async () => true, resolveModelId: () => "openai:hidden-dependency",
        invokeModel: async () => { providerCalls += 1; return new AIMessage("Nothing to save."); },
        prepare: async (workerMessages, options) => {
          await options.invokeModel!({ messages: workerMessages, tools: [], modelId: options.modelId! });
          return { status: "prepared" as const, turns: 2, modelId: options.modelId!,
            proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] } };
        },
      }, { scanIntervalMs: 60_000, shutdownWaitMs: 10_000 });
      worker.start();
      try { await published.promise; } finally { await worker.stop(); }

      expect(providerCalls).toBe(1);
      const covered = await db.select().from(memoryReviewTurns)
        .where(inArray(memoryReviewTurns.id, rows.map((row) => row.id)));
      const byId = new Map(covered.map((turn) => [turn.id, turn]));
      expect(rows.slice(1, 3).every((turn) => byId.get(turn.id)?.state === "covered")).toBe(true);
      expect(byId.get(rows[0]!.id)).toMatchObject({ failureCode, receiptId: null });
      expect(byId.get(rows[3]!.id)).toMatchObject({ state: "completed", receiptId: null });

      const checked = Promise.withResolvers<void>();
      const secondRepository: MemoryReviewRepository = {
        ...repository,
        claimNext: async input => { const claim = await fixtureRepo.claimNext(input); checked.resolve(); return claim; },
      };
      const second = new MemoryReviewWorker({
        repository: secondRepository, checkAvailable: async () => true,
        resolveModelId: () => "openai:hidden-dependency",
        invokeModel: async () => { providerCalls += 1; return new AIMessage("Nothing to save."); },
      }, { scanIntervalMs: 60_000, shutdownWaitMs: 10_000 });
      second.start();
      await checked.promise;
      await second.stop();
      expect(providerCalls).toBe(1);
      expect(await db.select().from(memoryReviewReceipts)
        .where(eq(memoryReviewReceipts.workId, dependentWorkId))).toHaveLength(0);
    } finally {
      await db.delete(memoryReviewReceipts).where(inArray(memoryReviewReceipts.workId,
        [heldWorkId, cleanWorkId, dependentWorkId]));
      await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, fixtureSession.id));
      await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, fixtureSession.id));
      await db.delete(sessions).where(eq(sessions.id, fixtureSession.id));
    }
  });

  test("ordinary oversized holds wake only for their exact source or effective service capacity", async () => {
    const base = new Date();
    const runInitialHold = async (kind: "service" | "human") => {
      const fixtureThread = `${threadId}:capacity-${kind}:${randomUUID()}`;
      const [fixtureSession] = await db.insert(sessions).values({
        threadId: fixtureThread, ownerId: userId, agentId, roomId,
      }).returning({ id: sessions.id });
      if (!fixtureSession) throw new Error("expected capacity fixture session");
      additionalSessionIds.push(fixtureSession.id);
      const sourceId = await admitFor(fixtureSession.id, fixtureThread, randomUUID(), "oversized ".repeat(4_000));
      const fixtureRepo = new PostgresMemoryReviewRepository({ ...policy, threshold: () => 1 }, getSharedDirectDb());
      let providerCalls = 0;
      const checked = Promise.withResolvers<void>();
      const repository: MemoryReviewRepository = {
        claimNext: async input => { const claim = await fixtureRepo.claimNext(input); checked.resolve(); return claim; },
        assertCurrent: claim => fixtureRepo.assertCurrent(claim),
        load: claim => fixtureRepo.load(claim),
        applyInputPlan: (claim, plan) => fixtureRepo.applyInputPlan(claim, plan),
        modelReplaySafety: claim => fixtureRepo.modelReplaySafety(claim),
        hasAcceptedModelBinding: claim => fixtureRepo.hasAcceptedModelBinding(claim),
        previewServiceModel: (claim, resolve) => fixtureRepo.previewServiceModel(claim, resolve),
        bindServiceModel: (claim, resolve) => fixtureRepo.bindServiceModel(claim, resolve),
        reconcile: claim => fixtureRepo.reconcile(claim),
        publish: input => fixtureRepo.publish(input),
        fail: input => fixtureRepo.fail(input),
        drainEffects: input => fixtureRepo.drainEffects(input),
        stopEffects: waitMs => fixtureRepo.stopEffects(waitMs),
      };
      const worker = new MemoryReviewWorker({
        repository, checkAvailable: async () => true, now: () => base,
        resolveModelId: () => "openai:service-capacity", resolveInputBudget: async () => 1,
        ...(kind === "human" ? { admitModel: async () => ({
          modelId: "openai:personal-capacity", fundingKind: "human" as const,
          assertCurrent: async () => {},
          invokeModel: async () => { providerCalls += 1; return new AIMessage("Nothing to save."); },
        }) } : { invokeModel: async () => { providerCalls += 1; return new AIMessage("Nothing to save."); } }),
      }, { scanIntervalMs: 60_000, shutdownWaitMs: 10_000 });
      worker.start();
      await checked.promise;
      await worker.stop();
      const [held] = await db.select().from(memoryReviewTurns)
        .where(eq(memoryReviewTurns.sessionId, fixtureSession.id));
      if (!held?.retryAt) throw new Error("expected durable capacity revisit");
      expect(held).toMatchObject({ failureCode: "input_too_large", acceptedModelBinding: null, failureCount: 1 });
      expect(held.holdFingerprint).toStartWith("memory-input-v1:");
      expect(providerCalls).toBe(0);
      return { fixtureSession, fixtureThread, sourceId, fixtureRepo, repository, held,
        providerCalls: () => providerCalls };
    };

    const service = await runInitialHold("service");
    const unchangedAt = new Date(service.held.retryAt!.getTime() + 1);
    expect(await service.fixtureRepo.claimNext({
      now: unchangedAt, currentServiceModelId: "openai:service-capacity", currentServiceInputBudget: 1,
    })).toBeNull();
    const [unchanged] = await db.select().from(memoryReviewTurns)
      .where(eq(memoryReviewTurns.id, service.held.id));
    expect(unchanged).toMatchObject({
      attemptId: service.held.attemptId, failureCode: "input_too_large",
      holdFingerprint: service.held.holdFingerprint, failureCount: 1,
    });
    expect(unchanged?.updatedAt).toEqual(service.held.updatedAt);
    const capacityAt = new Date(unchanged!.retryAt!.getTime() + 1);
    // The restored turn is now below the ordinary batching threshold.
    // Increased capacity must let that exact admitted turn finish on its own.
    const higherThreshold = new PostgresMemoryReviewRepository({
      ...policy, threshold: () => 10,
    }, getSharedDirectDb());
    let recoveredCalls = 0;
    const servicePublished = Promise.withResolvers<void>();
    const serviceRepository: MemoryReviewRepository = {
      claimNext: input => higherThreshold.claimNext(input),
      assertCurrent: claim => service.fixtureRepo.assertCurrent(claim),
      load: claim => service.fixtureRepo.load(claim),
      applyInputPlan: (claim, plan) => service.fixtureRepo.applyInputPlan(claim, plan),
      modelReplaySafety: claim => service.fixtureRepo.modelReplaySafety(claim),
      hasAcceptedModelBinding: claim => service.fixtureRepo.hasAcceptedModelBinding(claim),
      previewServiceModel: (claim, resolve) => service.fixtureRepo.previewServiceModel(claim, resolve),
      bindServiceModel: (claim, resolve) => service.fixtureRepo.bindServiceModel(claim, resolve),
      reconcile: claim => service.fixtureRepo.reconcile(claim),
      publish: async input => { const result = await service.fixtureRepo.publish(input); servicePublished.resolve(); return result; },
      fail: input => service.fixtureRepo.fail(input),
      drainEffects: input => service.fixtureRepo.drainEffects(input),
      stopEffects: waitMs => service.fixtureRepo.stopEffects(waitMs),
    };
    const recovered = new MemoryReviewWorker({
      repository: serviceRepository, checkAvailable: async () => true,
      now: () => new Date(capacityAt.getTime() + 1),
      resolveModelId: () => "openai:service-capacity", resolveInputBudget: async () => 100_000,
      invokeModel: async () => { recoveredCalls += 1; return new AIMessage("Nothing to save."); },
      prepare: async (workerMessages, options) => {
        await options.invokeModel!({ messages: workerMessages, tools: [], modelId: options.modelId! });
        return { status: "prepared" as const, turns: 1, modelId: options.modelId!,
          proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] } };
      },
    }, { scanIntervalMs: 60_000, shutdownWaitMs: 10_000 });
    recovered.start();
    try { await servicePublished.promise; } finally { await recovered.stop(); }
    expect(recoveredCalls).toBe(1);
    const [serviceCovered] = await db.select().from(memoryReviewTurns)
      .where(eq(memoryReviewTurns.id, service.held.id));
    expect(serviceCovered?.state).toBe("covered");

    await db.delete(memoryReviewReceipts).where(eq(memoryReviewReceipts.workId, service.held.generationId));
    await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, service.fixtureSession.id));
    await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, service.fixtureSession.id));
    await db.delete(sessions).where(eq(sessions.id, service.fixtureSession.id));

    const human = await runInitialHold("human");
    const serviceChangeAt = new Date(human.held.retryAt!.getTime() + 1);
    let personalCalls = 0;
    const personalChecked = Promise.withResolvers<void>();
    const unchangedPersonal = new MemoryReviewWorker({
      repository: {
        ...human.repository,
        claimNext: async input => { const claim = await human.fixtureRepo.claimNext(input); personalChecked.resolve(); return claim; },
      },
      checkAvailable: async () => true, now: () => serviceChangeAt,
      resolveModelId: () => "venice:new-service",
      resolveInputBudget: async modelId => modelId === "openai:personal-capacity" ? 1 : 100_000,
      admitModel: async () => ({
        modelId: "openai:personal-capacity", fundingKind: "human" as const,
        assertCurrent: async () => {},
        invokeModel: async () => { personalCalls += 1; return new AIMessage("Nothing to save."); },
      }),
    }, { scanIntervalMs: 60_000, shutdownWaitMs: 10_000 });
    unchangedPersonal.start();
    await personalChecked.promise;
    await unchangedPersonal.stop();
    const [stillPersonal] = await db.select().from(memoryReviewTurns)
      .where(eq(memoryReviewTurns.id, human.held.id));
    expect(stillPersonal).toMatchObject({
      attemptId: human.held.attemptId, failureCode: "input_too_large",
      holdFingerprint: human.held.holdFingerprint, failureCount: 1,
    });
    expect(stillPersonal?.updatedAt).toEqual(human.held.updatedAt);
    expect(personalCalls).toBe(0);

    const personalPublished = Promise.withResolvers<void>();
    const changedPersonal = new MemoryReviewWorker({
      repository: {
        ...human.repository,
        publish: async input => { const result = await human.fixtureRepo.publish(input); personalPublished.resolve(); return result; },
      },
      checkAvailable: async () => true,
      now: () => new Date(stillPersonal!.retryAt!.getTime() + 1),
      resolveModelId: () => "venice:new-service", resolveInputBudget: async () => 100_000,
      admitModel: async () => ({
        modelId: "openai:personal-capacity", fundingKind: "human" as const,
        assertCurrent: async () => {},
        invokeModel: async () => { personalCalls += 1; return new AIMessage("Nothing to save."); },
      }),
      prepare: async (workerMessages, options) => {
        await options.invokeModel!({ messages: workerMessages, tools: [], modelId: options.modelId! });
        return { status: "prepared" as const, turns: 1, modelId: options.modelId!,
          proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] } };
      },
    }, { scanIntervalMs: 60_000, shutdownWaitMs: 10_000 });
    changedPersonal.start();
    try { await personalPublished.promise; } finally { await changedPersonal.stop(); }
    expect(personalCalls).toBe(1);
    const [humanCovered] = await db.select().from(memoryReviewTurns)
      .where(eq(memoryReviewTurns.id, human.held.id));
    expect(humanCovered?.state).toBe("covered");

    await db.delete(memoryReviewReceipts).where(eq(memoryReviewReceipts.workId, human.held.generationId));
    await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, human.fixtureSession.id));
    await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, human.fixtureSession.id));
    await db.delete(sessions).where(eq(sessions.id, human.fixtureSession.id));

    const source = await runInitialHold("service");
    const sourceChangedAt = new Date(source.held.retryAt!.getTime() + 1);
    await db.update(sessionMessages).set({
      content: "now small", editedAt: sourceChangedAt,
      editRevision: sql`${sessionMessages.editRevision} + 1`,
    }).where(eq(sessionMessages.id, source.sourceId));
    expect(await source.fixtureRepo.claimNext({
      now: new Date(sourceChangedAt.getTime() + 1),
      currentServiceModelId: "openai:service-capacity", currentServiceInputBudget: 1,
    })).toBeNull();
    const [sourceWoken] = await db.select().from(memoryReviewTurns)
      .where(eq(memoryReviewTurns.id, source.held.id));
    expect(sourceWoken).toMatchObject({ attemptId: null, failureCode: null, holdFingerprint: null });
    expect(source.providerCalls()).toBe(0);
    await db.delete(memoryReviewReceipts).where(eq(memoryReviewReceipts.workId, source.held.generationId));
    await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, source.fixtureSession.id));
    await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, source.fixtureSession.id));
    await db.delete(sessions).where(eq(sessions.id, source.fixtureSession.id));
  });

  test("a proven pre-service refusal bypasses remaining backoff on config change", async () => {
    await admit(randomUUID());
    await admit(randomUUID());
    const now = new Date();
    const refusedModel = "openai:gpt-5.6-luna";
    const replacementModel = "anthropic:claude-haiku-5-5";
    const original = await repo.claimNext({ now });
    if (!original) throw new Error("expected refused review claim");
    await repo.bindServiceModel(original, () => refusedModel);
    await db.insert(llmUsageEvents).values({
      roomId, callType: "memory_review", model: refusedModel, provider: "openai",
      fundingKind: "service", providerRoute: "openai", endpoint: "/v1/responses",
      attemptOutcome: "failed", failureCode: "provider_refused", costState: "unknown",
      metadata: { workId: original.workId, attemptId: original.attemptId },
    });
    await repo.fail({ claim: original, phase: "model", reason: "provider_failed", retryable: true, now });
    const failed = await db.select({ retryAt: memoryReviewTurns.retryAt }).from(memoryReviewTurns)
      .where(eq(memoryReviewTurns.id, original.turnIds[0]!));
    expect(failed[0]?.retryAt).toEqual(new Date(now.getTime() + 15_000));
    expect(await repo.claimNext({ now, currentServiceModelId: refusedModel })).toBeNull();

    // The exact failed receipt must survive normal retention while this work
    // still depends on it as the evidence for changing models.
    await repo.drainEffects({ now: new Date(now.getTime() + 2 * 86_400_000) });
    const recovery = await repo.claimNext({ now, currentServiceModelId: replacementModel });
    if (!recovery) throw new Error("expected refused review model-change recovery");
    expect(recovery.automaticModelRecovery).toBe(true);
    expect(await repo.bindServiceModel(recovery, () => refusedModel)).toBe(replacementModel);
    await repo.load(recovery);
    expect(await repo.publish({
      claim: recovery,
      proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] },
      modelId: replacementModel, now: new Date(), durationMs: 0,
    })).toBe("published");
  });

  test.each(["unchanged model", "previously refused replacement"] as const)(
    "a proven pre-service refusal keeps ordinary scheduled retry with %s", async (configuration) => {
    await admit(randomUUID());
    await admit(randomUUID());
    const now = new Date();
    const refusedModel = "openai:gpt-5.6-luna";
    const original = await repo.claimNext({ now });
    if (!original) throw new Error("expected scheduled-refusal review claim");
    await repo.bindServiceModel(original, () => refusedModel);
    await db.insert(llmUsageEvents).values({
      roomId, callType: "memory_review", model: refusedModel, provider: "openai",
      fundingKind: "service", providerRoute: "openai", endpoint: "/v1/responses",
      attemptOutcome: "failed", failureCode: "provider_refused", costState: "unknown",
      metadata: { workId: original.workId, attemptId: original.attemptId },
    });
    await repo.fail({ claim: original, phase: "model", reason: "provider_failed", retryable: true, now });
    expect(await repo.claimNext({
      now: new Date(now.getTime() + 14_999), currentServiceModelId: refusedModel,
    })).toBeNull();

    const currentModel = configuration === "unchanged model" ? refusedModel : "venice:test-model";
    if (currentModel !== refusedModel) {
      await db.insert(llmUsageEvents).values({
        roomId, callType: "memory_review", model: currentModel, provider: "venice",
        fundingKind: "service", providerRoute: "venice", endpoint: "/v1/chat/completions",
        attemptOutcome: "failed", failureCode: "provider_refused", costState: "unknown",
        metadata: { workId: original.workId, attemptId: randomUUID() },
      });
    }
    const retry = await repo.claimNext({
      now: new Date(now.getTime() + 15_001), currentServiceModelId: currentModel,
    });
    if (!retry) throw new Error("expected same-model scheduled retry");
    expect(retry.automaticModelRecovery).toBeUndefined();
    expect(await repo.bindServiceModel(retry, () => "unexpected-model")).toBe(refusedModel);
    await repo.load(retry);
    expect(await repo.publish({
      claim: retry,
      proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] },
      modelId: refusedModel, now: new Date(), durationMs: 0,
    })).toBe("published");
  });

  test("startup reconciles a stale checkpoint barrier and review advances through it", async () => {
    const awaitingTurnId = randomUUID();
    const newerTurnId = randomUUID();
    await admit(awaitingTurnId);
    await admit(newerTurnId);
    await admit(randomUUID());
    const now = new Date();
    const [barrier] = await db.update(memoryReviewTurns).set({
      state: "awaiting", completedAt: null, updatedAt: new Date(now.getTime() - 1_000),
    }).where(eq(memoryReviewTurns.turnId, awaitingTurnId)).returning({ id: memoryReviewTurns.id });
    if (!barrier) throw new Error("expected the fixture checkpoint barrier");
    expect(await repo.claimNext({ now })).toBeNull();

    const reconciled = await recoverMemoryReviewTurnsAtStartup({
      db: getSharedDirectDb(), bootCutoff: now, pageSize: 1,
      isTurnActive: (turnId) => turnId !== awaitingTurnId,
      isTurnTerminal: async (turnId) => turnId === awaitingTurnId,
      checkAvailable: async () => true,
      readCheckpoint: (checkpointThreadId) => {
        expect(checkpointThreadId).toBe(threadId);
        return Promise.resolve({
          checkpoint: { channel_values: { turnId: awaitingTurnId } },
          pendingWrites: [],
        });
      },
    });
    expect(reconciled).toEqual({ recovered: 1, unavailable: false });
    const [interrupted] = await db.select({ state: memoryReviewTurns.state })
      .from(memoryReviewTurns).where(eq(memoryReviewTurns.id, barrier.id));
    expect(interrupted?.state).toBe("interrupted");

    const claim = await repo.claimNext({ now: new Date() });
    if (!claim) throw new Error("expected review to advance past the stale checkpoint");
    expect(claim.turnIds).toHaveLength(3);
    expect(claim.turnIds[0]).toBe(barrier.id);
    await repo.load(claim);
    const proposal: PreparedMemoryReview = { envelope, speakerUserId: userId, operations: [], snapshots: [] };
    expect(await repo.publish({
      claim, proposal, modelId: "fixture:checkpoint", now: new Date(), durationMs: 0,
    })).toBe("published");
    expect(await repo.claimNext({ now: new Date() })).toBeNull();
  });

  test("an ambiguous ten-turn review leaves a durable gap while a 322-turn backlog advances and late recovery remains fenced", async () => {
    const backlogThreadId = `${threadId}:unknown-gap:${randomUUID()}`;
    const [backlogSession] = await db.insert(sessions).values({
      threadId: backlogThreadId, ownerId: userId, agentId, roomId,
    }).returning({ id: sessions.id });
    if (!backlogSession) throw new Error("expected backlog session");
    const backlogRepo = new PostgresMemoryReviewRepository({ ...policy, threshold: () => 10 }, getSharedDirectDb());
    try {
      await db.transaction(async (tx) => {
        const messages = await tx.insert(sessionMessages).values(
          Array.from({ length: 332 }, (_, index) => ({
            sessionId: backlogSession.id,
            role: "user",
            content: `Synthetic Memory backlog evidence ${index}`,
            humanTurnId: randomUUID(),
          })),
        ).returning({ id: sessionMessages.id, turnId: sessionMessages.humanTurnId });
        if (messages.length !== 332 || messages.some((message) => message.turnId === null)) {
          throw new Error("expected complete backlog messages");
        }
        await tx.insert(memoryReviewTurns).values(messages.map((message) => ({
            sessionId: backlogSession.id,
            threadId: backlogThreadId,
            ownerId: userId,
            actorId,
            agentId,
            roomId,
            accessScope: "namespace",
            checkpointThreadId: backlogThreadId,
            turnId: message.turnId!,
            sourceIds: [message.id],
            firstMessageId: message.id,
            hasHuman: 1,
            state: "completed" as const,
            completedAt: new Date(),
          })));
      });

      const initial = await backlogRepo.claimNext({ now: new Date() });
      if (!initial) throw new Error("expected initial ten-turn review");
      expect(initial.turnIds).toHaveLength(10);
      const originalModel = "fixture:unknown-gap";
      await backlogRepo.bindServiceModel(initial, () => originalModel);
      const failedAt = new Date();
      await backlogRepo.fail({
        claim: initial,
        phase: "model",
        reason: "provider_outcome_unknown",
        retryable: false,
        now: failedAt,
      });
      const durableGap = await db.select({
        id: memoryReviewTurns.id,
        generationId: memoryReviewTurns.generationId,
        attemptId: memoryReviewTurns.attemptId,
        failureCode: memoryReviewTurns.failureCode,
      }).from(memoryReviewTurns).where(inArray(memoryReviewTurns.id, initial.turnIds));
      expect(durableGap).toHaveLength(10);
      expect(durableGap.every((turn) => turn.attemptId === initial.attemptId
        && turn.failureCode === "provider_outcome_unknown")).toBe(true);

      await db.update(memoryReviewTurns).set({ failureCode: null, failurePhase: null })
        .where(eq(memoryReviewTurns.id, initial.turnIds[0]!));
      expect(await backlogRepo.claimNext({ now: new Date() })).toBeNull();
      await db.update(memoryReviewTurns).set({ state: "awaiting", completedAt: null })
        .where(eq(memoryReviewTurns.id, initial.turnIds[0]!));
      expect(await backlogRepo.claimNext({ now: new Date() })).toBeNull();
      await db.update(memoryReviewTurns).set({
        state: "completed", completedAt: failedAt,
        failureCode: "provider_outcome_unknown", failurePhase: "model",
      }).where(eq(memoryReviewTurns.id, initial.turnIds[0]!));

      const [leasedTail] = await db.select({ id: memoryReviewTurns.id }).from(memoryReviewTurns)
        .where(eq(memoryReviewTurns.sessionId, backlogSession.id))
        .orderBy(desc(memoryReviewTurns.firstMessageId)).limit(1);
      if (!leasedTail) throw new Error("expected backlog lease fixture");
      await db.update(memoryReviewTurns).set({
        attemptId: randomUUID(), leaseUntil: new Date(Date.now() + 60_000),
      }).where(eq(memoryReviewTurns.id, leasedTail.id));
      expect(await backlogRepo.claimNext({ now: new Date() })).toBeNull();
      await db.update(memoryReviewTurns).set({ attemptId: null, leaseUntil: null })
        .where(eq(memoryReviewTurns.id, leasedTail.id));

      const contenders = await Promise.all([
        backlogRepo.claimNext({ now: new Date() }),
        backlogRepo.claimNext({ now: new Date() }),
      ]);
      const laterClaims = contenders.filter((candidate) => candidate !== null);
      expect(laterClaims).toHaveLength(1);
      const later = laterClaims[0]!;
      expect(later.turnIds).toHaveLength(10);
      expect(later.turnIds.some((turnId) => initial.turnIds.includes(turnId))).toBe(false);
      expect(await backlogRepo.claimNext({ now: new Date() })).toBeNull();
      await backlogRepo.load(later);
      expect(await backlogRepo.publish({
        claim: later,
        proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] },
        modelId: "fixture:later-backlog",
        now: new Date(),
        durationMs: 0,
      })).toBe("published");

      const unchangedGap = await db.select({
        id: memoryReviewTurns.id,
        generationId: memoryReviewTurns.generationId,
        attemptId: memoryReviewTurns.attemptId,
        failureCode: memoryReviewTurns.failureCode,
      }).from(memoryReviewTurns).where(inArray(memoryReviewTurns.id, initial.turnIds));
      const byId = (rows: typeof durableGap) => [...rows].sort((left, right) => left.id.localeCompare(right.id));
      expect(byId(unchangedGap)).toEqual(byId(durableGap));

      const laterGap = await backlogRepo.claimNext({ now: new Date() });
      if (!laterGap) throw new Error("expected a second independently claimable batch");
      expect(laterGap.turnIds.some((turnId) => initial.turnIds.includes(turnId)
        || later.turnIds.includes(turnId))).toBe(false);
      const laterGapModel = "fixture:later-unknown-gap";
      await backlogRepo.bindServiceModel(laterGap, () => laterGapModel);
      await backlogRepo.fail({
        claim: laterGap,
        phase: "model",
        reason: "provider_outcome_unknown",
        retryable: false,
        now: new Date(),
      });

      await db.insert(llmUsageEvents).values({
        roomId,
        callType: "memory_review",
        model: laterGapModel,
        provider: "fixture",
        fundingKind: "service",
        providerRoute: "surplus",
        providerRequestId: randomUUID(),
        endpoint: "/v1/chat/completions",
        attemptOutcome: "succeeded",
        costState: "actual",
        actualCostUsd: "0.01",
        metadata: { workId: laterGap.workId, attemptId: laterGap.attemptId },
      });
      const recoveryRequest = {
        workId: laterGap.workId,
        headTurnId: laterGap.turnIds[0]!,
        authorizedBy: userId,
        now: new Date(),
      };
      expect(await backlogRepo.requestModelRecovery(recoveryRequest)).toBe("queued");
      let recovery = null as Awaited<ReturnType<typeof backlogRepo.claimNext>>;
      for (let opportunity = 0; opportunity < 100 && recovery === null; opportunity++) {
        const candidate = await backlogRepo.claimNext({ now: new Date() });
        if (!candidate) continue;
        if (candidate.workId === laterGap.workId) {
          recovery = candidate;
          break;
        }
        await db.update(memoryReviewTurns).set({
          attemptId: null,
          leaseUntil: null,
          updatedAt: new Date(Date.now() + opportunity + 1),
        }).where(inArray(memoryReviewTurns.id, candidate.turnIds));
      }
      if (!recovery) throw new Error("expected late approved recovery");
      expect(recovery).toMatchObject({
        workId: laterGap.workId,
        turnIds: laterGap.turnIds,
        modelRecovery: "authorized",
      });
      expect(await backlogRepo.claimNext({ now: new Date() })).toBeNull();
      expect(await backlogRepo.publish({
        claim: laterGap,
        proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] },
        modelId: laterGapModel,
        now: new Date(),
        durationMs: 0,
      }).then(() => false, () => true)).toBe(true);
      await backlogRepo.beginModelRecoveryDispatch(recovery);
      await backlogRepo.load(recovery);
      expect(await backlogRepo.publish({
        claim: recovery,
        proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] },
        modelId: laterGapModel,
        now: new Date(),
        durationMs: 0,
      })).toBe("published");

      let drainedTurns = 0;
      while (true) {
        const next = await backlogRepo.claimNext({ now: new Date() });
        if (!next) break;
        await backlogRepo.load(next);
        expect(await backlogRepo.publish({
          claim: next,
          proposal: { envelope, speakerUserId: userId, operations: [], snapshots: [] },
          modelId: "fixture:backlog-drain",
          now: new Date(),
          durationMs: 0,
        })).toBe("published");
        drainedTurns += next.turnIds.length;
      }
      expect(drainedTurns).toBe(300);
      const finalTurns = await db.select({
        generationId: memoryReviewTurns.generationId,
        state: memoryReviewTurns.state,
        failureCode: memoryReviewTurns.failureCode,
      }).from(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, backlogSession.id));
      expect(finalTurns).toHaveLength(332);
      expect(finalTurns.filter(turn => turn.state === "covered")).toHaveLength(320);
      expect(finalTurns.filter(turn => turn.state !== "covered"
        && turn.failureCode === "provider_outcome_unknown")).toHaveLength(10);
      expect(finalTurns.filter(turn => turn.state === "completed"
        && turn.failureCode === null)).toHaveLength(2);
      expect(await backlogRepo.claimNext({ now: new Date() })).toBeNull();

      const workIds = finalTurns.map(turn => turn.generationId);
      const published = await db.select({ workId: memoryReviewReceipts.workId })
        .from(memoryReviewReceipts).where(and(
          inArray(memoryReviewReceipts.workId, workIds),
          eq(memoryReviewReceipts.outcome, "published"),
        ));
      expect(published).toHaveLength(32);
      expect(published.filter((receipt) => receipt.workId === initial.workId)).toHaveLength(0);
      expect(published.filter((receipt) => receipt.workId === later.workId)).toHaveLength(1);
      expect(published.filter((receipt) => receipt.workId === laterGap.workId)).toHaveLength(1);
    } finally {
      const work = await db.select({ workId: memoryReviewTurns.generationId })
        .from(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, backlogSession.id));
      const workIds = [...new Set(work.map((row) => row.workId))];
      await db.delete(memoryReviewTurns).where(eq(memoryReviewTurns.sessionId, backlogSession.id));
      if (workIds.length) await db.delete(memoryReviewReceipts).where(inArray(memoryReviewReceipts.workId, workIds));
      await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, backlogSession.id));
      await db.delete(sessions).where(eq(sessions.id, backlogSession.id));
    }
  }, 180_000);

  test("Agent guard observes disabled users and only the server can record failed review receipts", async () => {
    const trust = { userId, agentId };
    const guard = () => withSerializableAgentTrustContext(trust, (tx) => tx.execute<{ active: boolean }>(sql`SELECT app_memory_review_actor_is_active() AS active`));
    expect((await guard())[0]!.active).toBe(true);
    await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, userId));
    try { expect((await guard())[0]!.active).toBe(false); }
    finally { await db.update(users).set({ disabledAt: null }).where(eq(users.id, userId)); }
    const receiptInsert = withSerializableAgentTrustContext(trust, (tx) => tx.insert(memoryReviewReceipts).values({
      id: randomUUID(), workId: randomUUID(), actorId, ownerId: userId, agentId, modelId: "",
      outcome: "failed", phase: "model", code: "invalid_proposal",
      counts: { created: 0, replaced: 0, promoted: 0, demoted: 0 }, effects: [], durationMs: 0,
    }));
    const denied = await receiptInsert.catch((error: unknown) => error);
    if (!(denied instanceof Error) || !(denied.cause instanceof Error)) {
      throw new Error("expected failed-receipt authority rejection");
    }
    expect(denied.cause).toMatchObject({ code: "42501" });
    expect(denied.cause.message).toContain("row-level security");
    expect(await withSerializableAgentTrustContext(trust, (tx) => tx.execute(sql`UPDATE memory_review_receipts SET delivered=0 WHERE owner_id=${userId}::uuid`)).then(() => false, () => true)).toBe(true);
    expect(await withSerializableAgentTrustContext(trust, (tx) => tx.execute(sql`SELECT email FROM users WHERE id=${userId}::uuid`)).then(() => false, () => true)).toBe(true);
  });

});
