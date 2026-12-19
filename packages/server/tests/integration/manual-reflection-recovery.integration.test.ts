import { reflectionExecution } from "../../src/lib/reflection-recovery-progress";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  actors,
  and,
  createDirectDb,
  createPostgresJsCanonicalBridgeConnection,
  createPostgresJsCanonicalBridgeExecutor,
  eq,
  inArray,
  llmUsageEvents,
  namespaces,
  readReflectionAssessmentReasons,
  readReflectionRecoveryDiagnostics,
  queryReflectionAdminStatus,
  REFLECTION_FRESH_ASSESSMENT_PARKED_AT,
  reflectionRecordDependencies,
  reflectionRecordFreshAssessments,
  reflectionSummaryRecoveries,
  reflectionRecordAuthorityProjections,
  reflectionRecordAuthorityClosure,
  reflectionRecordAuthorityBlocks,
  reflectionRecordAuthorityDependencies,
  reflectionRecordAuthorityAlternatives,
  reflectionRecordAuthorityReconciliations,
  reflectionRecordPayloadRepresentationHeads,
  reflectionRecordPayloadRepresentations,
  type PostgresJsBridgeExecutor,
  type PostgresJsBridgeIsolationLevel,
  type PostgresJsCanonicalTransaction,
  reflectionRecords,
  reflectionRecordPublications,
  reflectionRecordSemanticWork,
  roomEvents,
  roomMembers,
  roomJournalBatches,
  rooms,
  serverAdmission,
  sessions,
  sessionMessages,
  sql,
  users,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import { PUSH_TOKEN_ENCRYPTION_KEY } from "@nautilo/operator-secrets";
import {
  DurableSleepOrganizationUnavailableError,
  runDurableHierarchySleep,
  type DurableRecordEnvelope,
  type DurableSleepClaim,
} from "@nautilo/reflection/durable";
import { RECORD_SEARCH_POLICY_V1 } from "@nautilo/reflection/search";
import { DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_VERSION } from "@nautilo/reflection";
import { disabledReflectionSemanticSchedulerStatus, reflectionModelOperationId, REFLECTION_SEMANTIC_RUNTIME_POLICY_V1 } from "@nautilo/runtime";
import {
  DurableRecordSemanticReadiness,
  PostgresAuthorityProjectionStore,
  PostgresRecordSearchProjectionStore,
  PostgresSemanticWorkStore,
  createHmacRecordSearchCommitmentPort,
  encodeDurableRecordEnvelope,
  readSummaryRecoveryFingerprint,
  type RecordProductPostgresRow,
  type RecordProductPostgresScalar,
  type RecordProductPostgresExecutor,
  type SummaryRecoveryCheck,
  stenographerMessageObservationFingerprint,
  createHmacRecordSemanticCommitmentPort,
  verifyRecordProductPostgresHandle,
} from "@nautilo/reflection-bridge/server";
import type { MemoryOperationBinding } from "@nautilo/types";
import { deleteMessageHardInTx, editCanonicalTranscriptMessageInTx } from "@nautilo/trust";

import { requestManualReflectionRecovery } from "../../src/reflection/request-manual-recovery";

let db: ReturnType<typeof createDirectDb>;
let previousCommitmentKey: string | undefined;

beforeAll(() => {
  bootstrapTestDbInstance();
  db = createDirectDb(4);
  previousCommitmentKey = process.env[PUSH_TOKEN_ENCRYPTION_KEY];
  process.env[PUSH_TOKEN_ENCRYPTION_KEY] = "5a".repeat(32);
});

afterAll(async () => {
  if (previousCommitmentKey === undefined) delete process.env[PUSH_TOKEN_ENCRYPTION_KEY];
  else process.env[PUSH_TOKEN_ENCRYPTION_KEY] = previousCommitmentKey;
  await db?.end();
});

test("Reflection diagnostics find the last matching wire beyond the driver parameter limit", async () => {
  const recordId = randomUUID();
  const now = new Date();
  const binding = {
    version: 1, kind: "service", role: "memoryReflection", modelId: "openai:reflection-test",
    inputCommitment: `hmac-sha256:${randomBytes(32).toString("base64url")}`,
  } as const;
  const wires = Array.from({ length: 65_535 }, (_, i) => `${recordId}:${i}`);
  const rollbackFixture = new Error("roll back diagnostic fixture");
  const rollback = await db.transaction(async tx => {
    await tx.insert(reflectionRecords).values({
      recordId, lifecycle: "current", structuralHeight: 0, producerPolicyVersion: "test", processingGeneration: 1,
    });
    await tx.insert(reflectionRecordSemanticWork).values({
      recordId, generation: 1, completedGeneration: 1, changeReason: "created", stage: "organization",
      state: "complete", acceptedModelBindingGeneration: 1, acceptedModelBinding: binding,
      completionOutcome: "provider_outcome_unknown", startedAt: now, completedAt: now, dueSince: now,
    });
    await tx.insert(llmUsageEvents).values({
      occurredAt: now, callType: "room_reflection", model: binding.modelId, provider: "openai",
      providerRoute: "openai", fundingKind: "service", costState: "actual", actualCostUsd: "0.01",
      endpoint: "/v1/responses", providerRequestId: randomUUID(), attemptOutcome: "succeeded",
      metadata: { operationId: wires.at(-1)! },
    });
    const result = await readReflectionRecoveryDiagnostics({
      since: now, until: now,
      operationIds: current => current.inputCommitment === binding.inputCommitment ? wires : [],
    }, tx);
    expect(result.providerSucceededResultMissing).toBe(1);
    throw rollbackFixture;
  }).catch((error: unknown) => error);
  expect(rollback).toBe(rollbackFixture);
});

test("a replacement generation, unknown provider outcome and repeated lease cannot count as finished", async () => {
  const rollback = new Error("roll back request tracking fixtures");
  const result = await db.transaction(async tx => {
    const requestId = randomUUID();
    const now = new Date();
    const observed = new Date(now.getTime() - 1000);
    for (const [generation, completionOutcome] of [[1,"completed"], [2,"completed"], [1,"provider_outcome_unknown"]] as const) {
      const recordId = randomUUID();
      await tx.insert(reflectionRecords).values({
        recordId, lifecycle: "current", structuralHeight: 0, producerPolicyVersion: "test", processingGeneration: generation,
      });
      await tx.insert(reflectionRecordSemanticWork).values({
        recordId, generation, completedGeneration: generation, stage: "organization", changeReason: "created",
        lastRecoveryRequestId: requestId, lastRecoveryGeneration: 1, attemptCount: 3,
        state: "complete", completionOutcome, startedAt: now, completedAt: now, dueSince: now,
      });
    }
    expect(await reflectionExecution(tx, requestId, observed, 3)).toEqual({
      total: 3, completed: 1, replaced: 1, held: 1, waiting: 0, readyInputs: 0, requiredInputs: 0,
      retryScheduled: 0, nextRetryAt: null, lastProgressAt: now.toISOString(),
    });
    expect(await reflectionExecution(tx, requestId, observed, 4)).toBeUndefined();
    const recordId = randomUUID();
    await tx.insert(reflectionRecords).values({
      recordId, lifecycle: "current", structuralHeight: 0, producerPolicyVersion: "test", processingGeneration: 1,
    });
    await tx.insert(reflectionRecordSemanticWork).values({
      recordId, generation: 1, stage: "authority_projection", changeReason: "created",
      lastRecoveryRequestId: requestId, lastRecoveryGeneration: 1, state: "due", dueSince: now,
      waitingReason: "source_owner_disabled", nextAttemptAt: new Date(now.getTime() + 60_000),
    });
    expect(await reflectionExecution(tx, requestId, observed, 4)).toMatchObject({
      held: 2, waiting: 0, retryScheduled: 0, nextRetryAt: null,
    });
    const nextRetryAt = new Date(now.getTime() + 60_000);
    await tx.update(reflectionRecordSemanticWork).set({
      waitingReason: "provider", nextAttemptAt: nextRetryAt,
    }).where(eq(reflectionRecordSemanticWork.recordId, recordId));
    expect(await reflectionExecution(tx, requestId, observed, 4)).toMatchObject({
      held: 1, waiting: 0, retryScheduled: 1, nextRetryAt: nextRetryAt.toISOString(),
    });
    await tx.update(reflectionRecordSemanticWork).set({
      waitingReason: "provider", nextAttemptAt: new Date(0),
    }).where(eq(reflectionRecordSemanticWork.recordId, recordId));
    expect(await reflectionExecution(tx, requestId, observed, 4)).toMatchObject({ retryScheduled: 0, nextRetryAt: null });
    // A compatibility date alone does not prove a runnable grant.
    await tx.update(reflectionRecordSemanticWork).set({
      waitingReason: null, nextAttemptAt: new Date(REFLECTION_FRESH_ASSESSMENT_PARKED_AT),
    }).where(eq(reflectionRecordSemanticWork.recordId, recordId));
    expect(await reflectionExecution(tx, requestId, observed, 4)).toMatchObject({ held: 2, retryScheduled: 0 });
    const paused = randomUUID();
    await tx.insert(reflectionRecords).values({
      recordId: paused, lifecycle: "current", structuralHeight: 0, producerPolicyVersion: "test", processingGeneration: 1,
    });
    await tx.insert(reflectionRecordSemanticWork).values({
      recordId: paused, generation: 1, stage: "organization", changeReason: "created",
      lastRecoveryRequestId: requestId, lastRecoveryGeneration: 1, state: "checkpointed", dueSince: now,
      waitingReason: "provider", nextAttemptAt: nextRetryAt,
    });
    expect(await reflectionExecution(tx, requestId, observed, 5)).toMatchObject({
      held: 2, waiting: 0, retryScheduled: 1, nextRetryAt: nextRetryAt.toISOString(),
    });
    throw rollback;
  }).catch((error: unknown) => error);
  expect(result).toBe(rollback);
});

test("current projections with blocked records or leaves do not report permission progress", async () => {
  const rollback = new Error("roll back blocked input fixtures");
  const result = await db.transaction(async tx => {
    const requestId = randomUUID();
    const parent = randomUUID();
    const direct = randomUUID();
    const indirect = randomUUID();
    const leaf = randomUUID();
    const now = new Date();
    await tx.insert(reflectionRecords).values([parent, direct, indirect].map(recordId => ({
      recordId, lifecycle: "current" as const, structuralHeight: 0, producerPolicyVersion: "test", processingGeneration: 1,
    })));
    await tx.insert(reflectionRecordSemanticWork).values({
      recordId: parent, generation: 1, stage: "authority_projection", changeReason: "created",
      lastRecoveryRequestId: requestId, lastRecoveryGeneration: 1, state: "due", dueSince: now,
      waitingReason: "authority", nextAttemptAt: now,
    });
    for (const dependencyRecordId of [direct, indirect]) {
      await tx.insert(reflectionRecordAuthorityDependencies).values({ recordId: parent, dependencyRecordId });
      await tx.insert(reflectionRecordAuthorityProjections).values({
        recordId: dependencyRecordId, projectionGeneration: 1, sourceChangeGeneration: 1,
        processingState: "current", current: true, computedAt: now,
      });
      await tx.insert(reflectionRecordAuthorityClosure).values({
        recordId: dependencyRecordId, closureGeneration: 1, terminalLeafHandle: dependencyRecordId === direct ? randomUUID() : leaf,
      });
    }
    const progress = () => reflectionExecution(tx, requestId, now, 1);
    expect(await progress()).toMatchObject({ requiredInputs: 2, readyInputs: 2, lastProgressAt: now.toISOString() });
    await tx.insert(reflectionRecordAuthorityBlocks).values({ blockId: randomUUID(), recordId: direct, disposition: "blocked" });
    expect(await progress()).toMatchObject({ requiredInputs: 2, readyInputs: 1 });
    await tx.insert(reflectionRecordAuthorityBlocks).values({ blockId: randomUUID(), terminalLeafHandle: leaf, disposition: "purged" });
    expect(await progress()).toMatchObject({ requiredInputs: 2, readyInputs: 0, lastProgressAt: null });
    throw rollback;
  }).catch((error: unknown) => error);
  expect(result).toBe(rollback);
});

test("diagnoses only stale Reflection records that lost a dependency and their paid result", async () => {
  const rollback = new Error("roll back stale Reflection diagnostics");
  const result = await db.transaction(async tx => {
    const before = await readReflectionAssessmentReasons(tx);
    const now = new Date();
    const fixtures = [
      ["stale", "dependency_lost", "provider_outcome_unknown"],
      ["current", "dependency_lost", "provider_outcome_unknown"],
      ["sunset", "dependency_lost", "provider_outcome_unknown"],
      ["stale", "created", "provider_outcome_unknown"],
      ["stale", "dependency_lost", "completed"],
    ] as const;
    for (const [lifecycle, changeReason, completionOutcome] of fixtures) {
      const recordId = randomUUID();
      await tx.insert(reflectionRecords).values({
        recordId, lifecycle, structuralHeight: 0, producerPolicyVersion: "test", processingGeneration: 1,
      });
      await tx.insert(reflectionRecordSemanticWork).values({
        recordId, generation: 1, completedGeneration: 1, stage: "organization", changeReason,
        state: "complete", completionOutcome, startedAt: now, completedAt: now, dueSince: now,
      });
    }
    expect(await readReflectionAssessmentReasons(tx)).toEqual({
      ...before, staleAfterDependencyLoss: before.staleAfterDependencyLoss + 1,
    });
    throw rollback;
  }).catch((error: unknown) => error);
  expect(result).toBe(rollback);
});

test("retired provider outcomes remain in a paid family without inflating its active holds", async () => {
  const rollback = new Error("roll back historical Reflection outcomes");
  const result = await createPostgresJsCanonicalBridgeConnection(db).transaction(async (tx, executor) => {
    const current = randomUUID();
    const retired = randomUUID();
    const pendingPublication = randomUUID();
    const pendingAuthority = randomUUID();
    const ids = [current, retired, pendingPublication, pendingAuthority];
    const now = new Date("1971-01-02T00:00:00Z");
    const binding = {
      version: 1, kind: "service", role: "memoryReflection", modelId: "openai:fixture",
      inputCommitment: `hmac-sha256:${randomBytes(32).toString("base64url")}`,
    } as const;
    const [operator] = await tx.insert(users).values({
      name: "Reflection history", email: `reflection-history-${current}@integration.test`,
      handle: `history_${current.slice(0, 8)}`,
    }).returning({ id: users.id });
    if (!operator) throw new Error("missing test operator");
    await tx.insert(reflectionRecords).values(ids.map(recordId => ({
      recordId, lifecycle: recordId === current ? "current" as const : "sunset" as const,
      structuralHeight: 0, producerPolicyVersion: "test", processingGeneration: recordId === retired ? 2 : 1,
    })));
    const terminalWork = (recordId: string): typeof reflectionRecordSemanticWork.$inferInsert => ({
      recordId, generation: 1, completedGeneration: 1, changeReason: "created",
      stage: "organization", state: "complete", acceptedModelBindingGeneration: 1,
      acceptedModelBinding: binding, completionOutcome: "provider_outcome_unknown",
      startedAt: now, completedAt: now, dueSince: now, createdAt: now, updatedAt: now,
    });
    const readStatus = () => queryReflectionAdminStatus({
      now, since: now, until: now, scheduler: disabledReflectionSemanticSchedulerStatus(), includeRecovery: true,
    }, tx);
    const baseline = await readStatus();
    await tx.insert(reflectionRecordSemanticWork).values(terminalWork(retired));
    expect(await readStatus()).toMatchObject({
      health: baseline.health, unresolvedProviderOutcomes: baseline.unresolvedProviderOutcomes,
      retiredProviderOutcomes: (baseline.retiredProviderOutcomes ?? 0) + 1,
    });
    const request = () => requestManualReflectionRecovery({
      db: tx, executor, now: new Date(now.getTime() + 1), observedThrough: now, authorizedBy: operator.id, modelId: binding.modelId,
    });
    expect(await request()).toMatchObject({ queued: 0, held: 0 });
    const coveredPeer = randomUUID();
    await tx.insert(reflectionRecords).values({recordId: coveredPeer, lifecycle: "current", structuralHeight: 0,
      producerPolicyVersion: "test", processingGeneration: 1});
    await tx.insert(reflectionRecordSemanticWork).values({...terminalWork(coveredPeer), completionOutcome: "already_covered"});
    expect(await request()).toMatchObject({queued: 0, held: 0});
    // The remaining assertions exercise the original unresolved family and its publication holds.
    await tx.delete(reflectionRecordSemanticWork).where(eq(reflectionRecordSemanticWork.recordId, coveredPeer));
    await tx.insert(reflectionRecordSemanticWork).values(terminalWork(current));
    expect(await request()).toMatchObject({ queued: 0, held: 1 });
    await tx.insert(reflectionRecordSemanticWork).values([pendingPublication, pendingAuthority].map(terminalWork));
    await tx.insert(reflectionRecordPublications).values({
      publicationId: randomUUID(), recordId: pendingPublication, representation: "protected", representationGeneration: 1,
      requestCommitment: new Uint8Array(32).fill(7), publicationBindingRef: randomUUID(), state: "reserved",
    });
    await tx.insert(reflectionRecordAuthorityReconciliations).values({
      reconciliationId: randomUUID(), recordId: pendingAuthority, expectedProjectionGeneration: 1,
      sourceChangeGeneration: 1, state: "pending", nextAttemptAt: now,
    });
    const operationId = reflectionModelOperationId(binding, "primary");
    const charge = { id: llmUsageEvents.id, cost: llmUsageEvents.actualCostUsd, providerRequestId: llmUsageEvents.providerRequestId };
    const [receipt] = await tx.insert(llmUsageEvents).values({
      callType: "room_reflection", model: binding.modelId, provider: "openai", fundingKind: "service",
      providerRoute: "openai", endpoint: "/v1/responses", attemptOutcome: "succeeded", costState: "actual",
      actualCostUsd: "0.01", providerRequestId: randomUUID(), metadata: { operationId },
    }).returning(charge);
    if (!receipt) throw new Error("missing fixture charge");
    expect(await readStatus()).toMatchObject({
      unresolvedProviderOutcomes: (baseline.unresolvedProviderOutcomes ?? 0) + 3,
      retiredProviderOutcomes: (baseline.retiredProviderOutcomes ?? 0) + 1, health: "degraded",
    });
    const evidence = await readReflectionRecoveryDiagnostics({ since: now, until: now,
      operationIds: b => b.inputCommitment === binding.inputCommitment ? [operationId] : [],
    }, tx);
    expect(evidence.providerSucceededResultMissing).toBe(3);
    expect(await request()).toMatchObject({ queued: 0, held: 3 });
    expect(await tx.select(charge).from(llmUsageEvents).where(eq(llmUsageEvents.id, receipt.id))).toEqual([receipt]);
    const rows = await tx.select().from(reflectionRecordSemanticWork).where(inArray(reflectionRecordSemanticWork.recordId, ids));
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row).toMatchObject({ state: "complete", generation: 1, completionOutcome: "provider_outcome_unknown",
        manualRecoveryId: null, acceptedModelBinding: binding });
    }
    throw rollback;
  }, { isolationLevel: "read committed" }).catch((error: unknown) => error);
  expect(result).toBe(rollback);
});

test.each([
  "paid", "missing receipt", "extra wire", "receipt after cutoff", "personal receipt",
  "deleted source", "disabled source owner", "pending publication", "changed sibling",
  "incomplete producer", "external user", "covered incomplete producer", "parent authority revoked after click",
  "replaced parent after click", "parent envelope missing child", "parent origin mismatch", "stale child coordinate",
  "edit after claim", "delete after claim", "receipt after claim", "source owner disabled after claim",
] as const)("fresh Reflection assessment of a partly settled paid family with %s", async scenario => {
  const rollback = new Error("rollback fresh-assessment fixture");
  const result = await createPostgresJsCanonicalBridgeConnection(db).transaction(async (tx, executor) => {
    const roomId = randomUUID();
    const namespaceId = randomUUID();
    const operatorId = randomUUID();
    const sourceOwnerId = randomUUID();
    const sessionId = randomUUID();
    const batchId = randomUUID();
    const target = randomUUID();
    const sibling = randomUUID();
    const modelId = "openai:fresh-reflection";
    const source = "A synthetic observation with an exact source.";
    const covered = ["covered incomplete producer", "parent authority revoked after click",
      "replaced parent after click", "parent envelope missing child", "parent origin mismatch", "stale child coordinate"].includes(scenario);
    const incomplete = covered || scenario === "incomplete producer";
    const audienceCommitment = randomBytes(32);
    const started = new Date();
    const cutoff = new Date(started.getTime() + 10_000);
    const afterCutoff = new Date(cutoff.getTime() + 1);
    const binding = { version: 1, kind: "service", role: "memoryReflection", modelId,
      inputCommitment: `hmac-sha256:${randomBytes(32).toString("base64url")}` } as const;

    await tx.insert(users).values([
      { id: operatorId, email: `${operatorId}@integration.test`, name: "Recovery operator" },
      { id: sourceOwnerId, email: `${sourceOwnerId}@integration.test`, name: "Source owner" },
    ]);
    await tx.insert(namespaces).values({ id: namespaceId, scope: "private", label: "Fresh assessment" });
    await tx.insert(rooms).values({ id: roomId, ownerId: sourceOwnerId, type: "private",
      namespaceId, label: "Fresh assessment", graphThreadId: `room:${roomId}` });
    const [actor] = await tx.insert(actors).values({ ownerId: sourceOwnerId, displayName: "Fixture owner", kind: "user" })
      .returning({ id: actors.id });
    if (!actor) throw new Error("missing room member");
    await tx.insert(roomMembers).values({ roomId, actorId: actor.id, roomRole: "admin", joinedAt: started });
    const accessNamespace = randomUUID();
    if (covered) {
      const accessRoom = randomUUID();
      await tx.insert(serverAdmission).values({ userId: sourceOwnerId, admitted: true });
      await tx.update(rooms).set({ humanActorIds: [actor.id] }).where(eq(rooms.id, roomId));
      await tx.insert(namespaces).values({ id: accessNamespace, scope: "private", label: "Fixture access" });
      await tx.insert(rooms).values({ id: accessRoom, namespaceId: accessNamespace, kind: "access", type: "private",
        graphThreadId: `room:${accessRoom}`, ownerId: sourceOwnerId, humanActorIds: [actor.id], label: "Fixture access" });
      await tx.insert(roomMembers).values({ roomId: accessRoom, actorId: actor.id, roomRole: "admin", joinedAt: started });
    }
    await tx.insert(sessions).values({ id: sessionId, ownerId: sourceOwnerId, roomId, threadId: sessionId });
    const [message] = await tx.insert(sessionMessages).values({
      sessionId, role: incomplete ? "assistant" : "user", content: source, externalAuthorship: scenario === "external user",
      ...(incomplete ? { metadata: { nautilo_memory_model_exposure: { version: 1, status: "incomplete" } } } : {}),
    })
      .returning({ id: sessionMessages.id });
    if (!message) throw new Error("missing source message");
    await tx.insert(roomJournalBatches).values({ id: batchId, roomId, status: "completed",
      fromMessageIdExclusive: message.id - 1, throughMessageIdInclusive: message.id, extractorVersion: "test" });
    await tx.insert(reflectionRecords).values([target, sibling].map(recordId => ({
      recordId, lifecycle: "current" as const, structuralHeight: 0, processingGeneration: 1,
      producerPolicyVersion: "test", payloadVersion: 1, createdAt: started, updatedAt: started,
    })));
    await tx.execute(sql`SELECT set_config('nautilo.stenographer_writer_version', '2', true)`);
    for (const [index, recordId] of [target, sibling].entries()) {
      const dependency = { sourceKind: "message", logicalSourceRef: `message:${message.id}`,
        observedRevision: "0", observedContentFingerprint: stenographerMessageObservationFingerprint({
          messageId: message.id, editRevision: 0, content: source,
        }), authorityBearing: true, terminalAuthorityLeafHandle: namespaceId } as const;
      const bytes = encodeDurableRecordEnvelope({ recordRef: recordId, lifecycle: "current",
        structuralHeight: 0, processingGeneration: 1, semantic: { posture: "derived", statement: source,
          observedContentFingerprint: `fixture:${recordId}`, observedLogicalObjectRef: recordId,
          sourceOwnedKind: "journal_event:fact", childRecordRefs: [],
          producer: { producerRef: "stenographer", policyVersion: "test" },
          anchors: [{ anchorRef: roomId, kind: "room", role: "origin" }],
          sourceDependencies: [dependency], modelExposureDependencies: [{ kind: "source", ...dependency }],
          terminalAuthorityLeafHandles: [namespaceId],
        } });
      await tx.insert(reflectionRecordPayloadRepresentations).values({ recordId, representation: "ordinary",
        representationGeneration: 1, payloadVersion: 1, plaintextPayloadBytes: bytes, createdAt: started });
      await tx.insert(reflectionRecordPayloadRepresentationHeads).values({ recordId, representation: "ordinary",
        currentRepresentationGeneration: 1, updatedAt: started });
      await tx.insert(reflectionRecordPublications).values({ publicationId: randomUUID(), recordId,
        representation: "ordinary", representationGeneration: 1, requestCommitment: randomBytes(32),
        publicationBindingRef: `journal:namespace:${namespaceId}:ordinary:v1`, state: "complete",
        productAttachedAt: started, completedAt: started, createdAt: started, updatedAt: started });
      await tx.insert(reflectionRecordAuthorityProjections).values({ recordId, projectionGeneration: 1,
        sourceChangeGeneration: 1, processingState: "current", current: true, audienceSetCommitment: audienceCommitment,
        computedAt: started, updatedAt: started });
      await tx.insert(reflectionRecordAuthorityClosure).values({
        recordId, closureGeneration: 1, terminalLeafHandle: namespaceId, createdAt: started,
      });
      await tx.insert(roomEvents).values({ id: recordId, recordId, roomId, sequence: index + 1, kind: "fact",
        status: "active", statement: null, projectionKind: "native", nativeAttachedAt: started, createdAt: started,
        sourceMessageIds: [message.id], batchLocalOrdinal: index, sourceBatchId: batchId, extractorVersion: "test" });
      await tx.insert(reflectionRecordSemanticWork).values({ recordId, generation: 1, completedGeneration: 1,
        stage: "organization", state: "complete", changeReason: "created", acceptedModelBinding: binding,
        acceptedModelBindingGeneration: 1, completionOutcome: recordId === target ? "provider_outcome_unknown" : "already_covered",
        dueSince: started, startedAt: started, createdAt: started, completedAt: started,
        updatedAt: recordId === sibling && scenario === "changed sibling" ? afterCutoff : started });
    }
    const addCoveringParent = async (children: readonly string[]) => {
      const parent = `organizer-record:${randomBytes(32).toString("hex")}`;
      const bytes = encodeDurableRecordEnvelope({ recordRef: parent, lifecycle: "current",
        structuralHeight: 1, processingGeneration: 1, semantic: {
          posture: "derived", statement: "An existing parent with exact children.", observedContentFingerprint: `fixture:${parent}`,
          sourceDependencies: [], childRecordRefs: children, producer: { producerRef: "organizer", policyVersion: "test" },
          anchors: [{ anchorRef: roomId, kind: "room", role: "origin" }], terminalAuthorityLeafHandles: [namespaceId],
          modelExposureDependencies: children.map(recordRef => ({ kind: "record", recordRef,
            observedProcessingGeneration: scenario === "stale child coordinate" && recordRef === target ? 2 : 1,
            terminalAuthorityLeafHandles: [namespaceId] })),
        } });
      await tx.insert(reflectionRecords).values({ recordId: parent, lifecycle: "current", structuralHeight: 1,
        processingGeneration: 1, producerPolicyVersion: "test", createdAt: started, updatedAt: started });
      await tx.insert(reflectionRecordPayloadRepresentations).values({ recordId: parent, representation: "ordinary",
        representationGeneration: 1, payloadVersion: 1, plaintextPayloadBytes: bytes, createdAt: started });
      await tx.insert(reflectionRecordPayloadRepresentationHeads).values({ recordId: parent, representation: "ordinary",
        currentRepresentationGeneration: 1, updatedAt: started });
      await tx.insert(reflectionRecordPublications).values({ publicationId: randomUUID(), recordId: parent,
        representation: "ordinary", representationGeneration: 1, requestCommitment: randomBytes(32),
        publicationBindingRef: `journal:namespace:${scenario === "parent origin mismatch" ? accessNamespace : namespaceId}:ordinary:v1`, state: "complete",
        productAttachedAt: started, completedAt: started, createdAt: started, updatedAt: started });
      await tx.insert(reflectionRecordAuthorityProjections).values({ recordId: parent, projectionGeneration: 1,
        sourceChangeGeneration: 1, processingState: "current", current: true, audienceSetCommitment: audienceCommitment,
        computedAt: started, updatedAt: started });
      await tx.insert(reflectionRecordAuthorityClosure).values({
        recordId: parent, closureGeneration: 1, terminalLeafHandle: namespaceId, createdAt: started,
      });
      await tx.insert(reflectionRecordAuthorityAlternatives).values({ recordId: parent, projectionGeneration: 1,
        alternativeOrdinal: 0, accessNamespaceId: accessNamespace, includesPublicBoundary: false, alternativeCommitment: audienceCommitment });
      await tx.insert(reflectionRecordDependencies).values([target, sibling].map(childRecordId => ({
        parentRecordId: parent, childRecordId,
      })));
      return parent;
    };
    const firstParent = covered ? await addCoveringParent(scenario === "parent envelope missing child" ? [sibling] : [target, sibling]) : null;
    if (scenario !== "missing receipt") {
      const charge = { roomId, callType: "room_reflection", model: modelId, provider: "openai", providerRoute: "openai",
        endpoint: "/v1/responses", providerRequestId: randomUUID(), attemptOutcome: "succeeded" as const,
        costState: "actual" as const, actualCostUsd: "0.01", occurredAt: scenario === "receipt after cutoff" ? afterCutoff : started,
        settledAt: scenario === "receipt after cutoff" ? afterCutoff : started };
      await tx.insert(llmUsageEvents).values({ ...charge, ...(scenario === "personal receipt"
        ? { fundingKind: "personal" as const, payerHumanId: operatorId, credentialId: randomUUID(), credentialRevision: 1 }
        : { fundingKind: "service" as const }), metadata: { operationId: reflectionModelOperationId(binding, "primary") } });
      if (scenario === "extra wire") await tx.insert(llmUsageEvents).values({ ...charge, fundingKind: "service",
        providerRequestId: randomUUID(), metadata: { operationId: reflectionModelOperationId(binding, "repair") } });
    }
    if (scenario === "disabled source owner") await tx.update(users).set({ disabledAt: started }).where(eq(users.id, sourceOwnerId));
    if (scenario === "deleted source") await tx.delete(sessionMessages).where(eq(sessionMessages.id, message.id));
    if (scenario === "pending publication") await tx.insert(reflectionRecordPublications).values({
      publicationId: randomUUID(), recordId: sibling, representation: "protected", representationGeneration: 1,
      requestCommitment: randomBytes(32), publicationBindingRef: randomUUID(), state: "reserved",
    });
    const workRow = (ref: string) => tx.select().from(reflectionRecordSemanticWork).where(eq(reflectionRecordSemanticWork.recordId, ref));
    const charges = () => tx.select().from(llmUsageEvents).where(eq(llmUsageEvents.roomId, roomId)).orderBy(llmUsageEvents.id);
    const before = await workRow(target);
    const settledSibling = await workRow(sibling);
    const originalCharges = await charges();
    const requestId = randomUUID();
    const click = () => requestManualReflectionRecovery({ db: tx, executor, authorizedBy: operatorId, modelId, requestId,
      observedThrough: cutoff, now: new Date(cutoff.getTime() + 2) });
    await click();
    const after = await workRow(target);
    const receipts = () => tx.select().from(reflectionRecordFreshAssessments).where(eq(
      reflectionRecordFreshAssessments.recordId, target,
    ));
    if ((covered && !["parent envelope missing child", "parent origin mismatch", "stale child coordinate"].includes(scenario))
      || scenario === "paid" || scenario === "edit after claim" || scenario === "delete after claim"
      || scenario === "receipt after claim" || scenario === "source owner disabled after claim") {
      expect(after[0]).toMatchObject({ generation: 2, state: "due", manualRecoverySourceGeneration: 1,
        manualRecoveryServiceModelId: modelId, manualRecoverySpentAt: null, acceptedModelBinding: null });
      expect(after[0]?.manualRecoveryId).toBeString();
      const approved = await receipts();
      const receiptId = approved[0]?.recoveryId;
      expect(approved).toHaveLength(1);
      expect(approved[0]).toMatchObject({
        recoveryId: after[0]?.manualRecoveryId, recordId: target, originalBinding: binding,
        sourceGeneration: 1, freshGeneration: 2, usageEventId: originalCharges[0]?.id,
        authorizedBy: operatorId, originalState: "complete", originalReason: "provider_outcome_unknown",
      });
      expect(approved[0]?.observedFamily.map(member => member.recordRef).sort()).toEqual([target, sibling].sort());
      await click();
      expect(await workRow(target)).toEqual(after);
      expect(await receipts()).toEqual(approved);

      if (scenario === "paid") {
        expect(after[0]?.nextAttemptAt?.toISOString()).toBe(REFLECTION_FRESH_ASSESSMENT_PARKED_AT);
        expect(await reflectionExecution(tx, requestId, cutoff, 1)).toMatchObject({
          total: 1, completed: 0, held: 0, retryScheduled: 0, nextRetryAt: null,
        });
        const [receipt] = approved;
        if (!receipt) throw new Error("missing immutable assessment");
        expect(await tx.transaction(inner => inner.insert(reflectionRecordFreshAssessments).values({
          ...receipt, sourceGeneration: 2, freshGeneration: 3, recoveryId: randomUUID(), originalCharge: {},
        })).catch((error: unknown) => error)).toMatchObject({ cause: { code: "23514" } });
        expect(await tx.transaction(inner => inner.update(reflectionRecordFreshAssessments)
          .set({ sourceFingerprint: "changed" }).where(eq(reflectionRecordFreshAssessments.recoveryId, receipt.recoveryId)))
          .catch((error: unknown) => error)).toMatchObject({ cause: { code: "42501" } });
        expect(await tx.transaction(inner => inner.delete(reflectionRecordFreshAssessments)
          .where(eq(reflectionRecordFreshAssessments.recoveryId, receipt.recoveryId)))
          .catch((error: unknown) => error)).toMatchObject({ cause: { code: "42501" } });

        const rejectedSpend = await tx.transaction(inner => inner.update(reflectionRecordSemanticWork)
          .set({ manualRecoverySpentAt: afterCutoff })
          .where(eq(reflectionRecordSemanticWork.recordId, target))).catch((error: unknown) => error);
        expect(rejectedSpend).toMatchObject({ cause: { code: "23514" } });
        const rejectedBinding = await tx.transaction(inner => inner.update(reflectionRecordSemanticWork)
          .set({ acceptedModelBinding: binding, acceptedModelBindingGeneration: 2 })
          .where(eq(reflectionRecordSemanticWork.recordId, target))).catch((error: unknown) => error);
        expect(rejectedBinding).toMatchObject({ cause: { code: "23514" } });
        const other = randomUUID();
        await tx.insert(reflectionRecords).values({ recordId: other, lifecycle: "current",
          structuralHeight: 0, processingGeneration: 1, producerPolicyVersion: "test" });
        await tx.insert(reflectionRecordSemanticWork).values({ recordId: other, generation: 1, state: "due",
          stage: "authority_projection", changeReason: "created", dueSince: started, nextAttemptAt: started });
        const releasedWorker = await tx.execute(sql`SELECT record_id FROM reflection_record_semantic_work
          WHERE record_id IN (${target}, ${other}) AND state IN ('due','checkpointed','deferred')
            AND next_attempt_at <= ${afterCutoff.toISOString()}`);
        expect([...releasedWorker].map(row => row["record_id"])).toEqual([other]);
        await tx.delete(reflectionRecordSemanticWork).where(eq(reflectionRecordSemanticWork.recordId, other));
      }
      const handle = await verifyRecordProductPostgresHandle({
        query: executor.query.bind(executor), transaction: use => use(executor),
      });
      const store = new PostgresSemanticWorkStore({ handle, clock: () => new Date(cutoff.getTime() + 1_000),
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(0x5a)) });
      if (firstParent !== null) {
        if (scenario === "parent authority revoked after click") await tx.update(reflectionRecordAuthorityProjections)
          .set({ current: false, updatedAt: afterCutoff })
          .where(eq(reflectionRecordAuthorityProjections.recordId, firstParent));
        if (scenario === "replaced parent after click") {
          await tx.update(reflectionRecords).set({ lifecycle: "superseded", processingGeneration: 2, updatedAt: afterCutoff })
            .where(eq(reflectionRecords.recordId, firstParent));
          await addCoveringParent([target, sibling]);
        }
        let calls = 0;
        const unexpected = async (): Promise<never> => { throw new Error("Covered assessment invoked semantic work"); };
        const run = await runDurableHierarchySleep({ work: store, semantic: {
          resolveParentConflict: unexpected, resolveDependencyLoss: unexpected, ensureAuthority: unexpected,
          ensureSearchProjection: unexpected, loadOrganizerView: unexpected, applyProposal: unexpected,
          invokeOrganizer: async () => { calls++; throw new Error("Covered assessment invoked a model"); },
        }, budget: { ...REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget, maxWorkItems: 1 } });
        const settled = scenario === "covered incomplete producer";
        expect(run.completed).toBe(settled ? 1 : 0);
        expect(run.usage.modelCalls).toBe(0);
        expect(calls).toBe(0);
        const [final] = await workRow(target);
        expect(final?.completionOutcome === "already_covered").toBe(settled);
        expect(final?.acceptedModelBinding).toBeNull();
        expect(final?.manualRecoverySpentAt).toBeNull();
        expect(await charges()).toEqual(originalCharges);
        expect(await workRow(sibling)).toEqual(settledSibling);
        expect(await receipts()).toEqual(approved);
        throw rollback;
      }
      // Isolate the grant/dispatch contract after its two preceding checkpoints.
      for (const stage of ["authority_projection", "search_projection"] as const) {
        const work = await store.claimNext();
        if (work.status !== "claimed" || work.claim.recordRef !== target || work.claim.stage !== stage) {
          throw new Error("missing fresh assessment checkpoint");
        }
        if (scenario === "paid" && stage === "authority_projection") {
          // A released worker has no fresh-assessment protocol marker. Even
          // after lease expiry it must leave the grant for a capable worker.
          const expires = (await workRow(target))[0]?.leaseExpiresAt;
          if (!expires) throw new Error("missing fresh assessment lease");
          await tx.execute(sql`SELECT set_config('nautilo.reflection_assessment_claims', '', true)`);
          const oldClaim = await tx.execute(sql`UPDATE reflection_record_semantic_work
            SET state='claimed', lease_token=gen_random_uuid(), updated_at=${new Date(+expires + 1).toISOString()}
            WHERE record_id=${target} AND lease_expires_at <= ${new Date(+expires + 1).toISOString()}
            RETURNING record_id`);
          expect(oldClaim).toHaveLength(0);
          const parked = (await workRow(target))[0];
          expect(parked).toMatchObject({ state: "due", leaseToken: null, manualRecoveryId: receiptId });
          expect(parked?.nextAttemptAt?.getUTCFullYear()).toBe(9999);
          expect(await store.isClaimCurrent(work.claim)).toBe(false);
          const reclaimed = await store.claimNext();
          if (reclaimed.status !== "claimed" || reclaimed.claim.freshAssessmentId !== receiptId) {
            throw new Error("upgraded worker could not reclaim the parked assessment");
          }
          expect(reclaimed.claim.leaseToken).not.toBe(work.claim.leaseToken);
          expect((await store.checkpoint({ claim: reclaimed.claim, completedStage: stage })).status).toBe("accepted");
          continue;
        }
        expect((await store.checkpoint({ claim: work.claim, completedStage: stage })).status).toBe("accepted");
      }
      const claimed = await store.claimNext();
      if (claimed.status !== "claimed" || claimed.claim.recordRef !== target) throw new Error("missing assessment lease");
      expect(claimed.claim.freshAssessmentId).toBe(approved[0]!.recoveryId);
      const claims = [claimed.claim];
      expect(await store.bindAcceptedModelOperation(claims, async () => binding)
        .catch((error: unknown) => error)).toBeInstanceOf(Error);
      expect(await store.isClaimCurrent(claimed.claim)).toBe(true);
      expect(await store.bindAcceptedModelOperation(claims, async () => ({
        ...binding, inputCommitment: `hmac-sha256:${randomBytes(32).toString("base64url")}`,
      })).catch((error: unknown) => error)).toBeInstanceOf(Error);
      if (scenario === "edit after claim") {
        expect(await editCanonicalTranscriptMessageInTx(tx, {
          messageId: message.id, content: "Edited after the operator approved the original.", expectedRevision: 0,
          clearCryptoObjectId: true, editedAt: afterCutoff,
        })).not.toBeNull();
      } else if (scenario === "delete after claim") {
        await deleteMessageHardInTx(tx, message.id);
      } else if (scenario === "source owner disabled after claim") {
        await tx.update(users).set({ disabledAt: afterCutoff }).where(eq(users.id, sourceOwnerId));
      } else if (scenario === "receipt after claim") {
        await tx.insert(llmUsageEvents).values({
          roomId, callType: "room_reflection", model: modelId, provider: "openai", providerRoute: "openai",
          endpoint: "/v1/responses", providerRequestId: randomUUID(), fundingKind: "service",
          attemptOutcome: "succeeded", costState: "actual", actualCostUsd: "0.01", occurredAt: afterCutoff,
          settledAt: afterCutoff, metadata: { operationId: reflectionModelOperationId(binding, "repair") },
        });
      }
      expect(await store.isClaimCurrent(claimed.claim)).toBe(scenario === "paid");
      expect(await store.consumeManualProviderAttempt(claims)).toBe("blocked");
      const { freshAssessmentId, ...unmarked } = claimed.claim;
      expect(freshAssessmentId).toBe(receiptId);
      expect(await store.consumeManualProviderAttempt([unmarked])).toBe("blocked");
      expect((await workRow(target))[0]).toMatchObject({ acceptedModelBinding: null, manualRecoverySpentAt: null });
    } else {
      expect(after).toEqual(before);
      expect(await receipts()).toEqual([]);
    }
    expect(await workRow(sibling)).toEqual(settledSibling);
    const originalIds = new Set(originalCharges.map(charge => charge.id));
    expect((await charges()).filter(charge => originalIds.has(charge.id))).toEqual(originalCharges);
    throw rollback;
  }, { isolationLevel: "read committed" }).catch((error: unknown) => error);
  expect(result).toBe(rollback);
});

test("a recovery click wakes only observed unpaid native Journal leaves for source verification", async () => {
  const rollback = new Error("rollback native leaf fixtures");
  const result = await createPostgresJsCanonicalBridgeConnection(db).transaction(async (tx, executor) => {
    const observed = new Date("1970-03-01T00:00:00Z");
    const clicked = new Date(observed.getTime() + 5);
    const deadline = new Date("1970-03-05T00:00:00Z");
    const modelId = "openai:fixture";
    const roomId = randomUUID();
    const [owner] = await tx.insert(users).values({
      name: "Journal leaf recovery", handle: `leaf_${roomId.slice(0, 8)}`, email: `${roomId}@integration.test`,
    }).returning({ id: users.id });
    const [namespace] = await tx.insert(namespaces).values({ scope: "private", label: roomId }).returning();
    if (!owner || !namespace) throw new Error("missing fixture owner");
    await tx.insert(rooms).values({
      id: roomId, ownerId: owner.id, type: "private", label: "Journal leaves",
      graphThreadId: `room:${roomId}`, namespaceId: namespace.id,
    });
    const batchId = randomUUID();
    await tx.insert(roomJournalBatches).values({
      id: batchId, roomId, fromMessageIdExclusive: 0, throughMessageIdInclusive: 12,
      extractorVersion: "test", status: "completed",
    });
    const kinds = ["eligible", "organizer", "missingEvent", "resolved", "changed", "diagnosed",
      "bound", "reserved", "pendingAuthority", "afterCutoff", "workerConflict", "savedCrypto"] as const;
    await tx.execute(sql`SELECT set_config('nautilo.stenographer_writer_version', '2', true)`);
    const byKind = new Map<typeof kinds[number], string>();
    for (const [index, kind] of kinds.entries()) {
      const id = randomUUID();
      byKind.set(kind, id);
      await tx.insert(reflectionRecords).values({
        recordId: id, lifecycle: "current", structuralHeight: kind === "organizer" ? 1 : 0,
        producerPolicyVersion: "test", processingGeneration: 1,
      });
      if (kind !== "missingEvent") await tx.insert(roomEvents).values({
        id, recordId: id, roomId, sequence: index + 1, kind: "fact", statement: null,
        status: kind === "resolved" ? "resolved" : "active", sourceMessageIds: [index + 1],
        sourceBatchId: batchId, batchLocalOrdinal: index, extractorVersion: "test",
        projectionKind: "native", nativeAttachedAt: observed, createdAt: observed,
      });
      await tx.insert(reflectionRecordSemanticWork).values({
        recordId: id, generation: 1, state: "quarantined", stage: "organization",
        changeReason: kind === "changed" ? "created" : "dependency_lost",
        failureCode: "candidate_unavailable", failureDetail: kind === "diagnosed" ? "candidate_selection_invalid" : null,
        ...(kind === "bound" ? { acceptedModelBindingGeneration: 1, acceptedModelBinding: {
          version: 1, kind: "service", role: "memoryReflection", modelId,
          inputCommitment: `hmac-sha256:${randomBytes(32).toString("base64url")}`,
        } as const } : {}),
        attemptCount: 8, quarantineRound: 1, recoverAfter: deadline, dueSince: observed,
        startedAt: observed, createdAt: observed, updatedAt: kind === "afterCutoff" ? clicked : observed,
      });
      if (kind === "reserved") await tx.insert(reflectionRecordPublications).values({
        publicationId: randomUUID(), recordId: id, representation: "protected", representationGeneration: 1,
        requestCommitment: new Uint8Array(32).fill(6), publicationBindingRef: randomUUID(), state: "reserved",
      });
      if (kind === "pendingAuthority") await tx.insert(reflectionRecordAuthorityReconciliations).values({
        reconciliationId: randomUUID(), recordId: id, expectedProjectionGeneration: 1,
        sourceChangeGeneration: 1, state: "pending", nextAttemptAt: observed,
      });
    }
    const requestId = randomUUID();
    const request = () => requestManualReflectionRecovery({
      requestId, db: tx, executor, modelId, now: clicked, observedThrough: observed, authorizedBy: owner.id,
    });
    // Two overlapping permission changes share the same projection. Only the
    // automatically cancelled ordinary receipt can become harmless history.
    const checked = [byKind.get("eligible")!, byKind.get("workerConflict")!, byKind.get("savedCrypto")!];
    const receipts = reflectionRecordAuthorityReconciliations;
    const projections = reflectionRecordAuthorityProjections;
    for (const recordId of checked) {
      await tx.insert(reflectionRecordPayloadRepresentations).values({
        recordId, representation: "ordinary", representationGeneration: 1, plaintextPayloadBytes: randomBytes(1),
      });
      await tx.insert(reflectionRecordPayloadRepresentationHeads).values({
        recordId, representation: "ordinary", currentRepresentationGeneration: 1,
      });
      await tx.insert(projections).values({
        recordId, projectionGeneration: 1, sourceChangeGeneration: 1, processingState: "current", current: true,
      });
      await tx.insert(reflectionRecordAuthorityClosure).values({
        recordId, closureGeneration: 1, terminalLeafHandle: namespace.id,
      });
    }
    await tx.execute(sql`SELECT public.invalidate_reflection_authority(${namespace.id}, 3, 2)`);
    await tx.update(receipts).set({
      state: "quarantined", failureCode: "mapping_conflict", nextAttemptAt: deadline,
    }).where(eq(receipts.recordId, byKind.get("workerConflict")!));
    await tx.update(receipts).set({
      state: "crypto_complete", targetCryptoObjectId: randomUUID(), targetRepresentationGeneration: 2,
    }).where(eq(receipts.recordId, byKind.get("savedCrypto")!));
    await tx.execute(sql`SELECT public.invalidate_reflection_authority(${namespace.id}, 3, 3)`);
    expect((await request()).queued).toBe(0);
    await tx.update(projections).set({ current: false }).where(inArray(projections.recordId, checked));
    for (const recordId of checked) {
      await tx.insert(projections).values({
        recordId, projectionGeneration: 2, sourceChangeGeneration: 3, processingState: "current", current: true,
      });
      await tx.insert(reflectionRecordAuthorityClosure).values({
        recordId, closureGeneration: 2, terminalLeafHandle: namespace.id,
      });
    }
    await tx.update(receipts).set({ state: "complete", completedAt: clicked })
      .where(and(inArray(receipts.recordId, checked), eq(receipts.sourceChangeGeneration, 3)));
    expect((await request()).queued).toBe(1);
    expect((await request()).queued).toBe(0);
    expect(await tx.select({ state: receipts.state }).from(receipts)
      .where(and(inArray(receipts.recordId, checked), eq(receipts.sourceChangeGeneration, 2))))
      .toEqual(checked.map(() => ({ state: "quarantined" })));
    expect(await reflectionExecution(tx, requestId, observed, 1)).toMatchObject({
      total: 1, completed: 0, replaced: 0, held: 0, lastProgressAt: null,
    });
    expect(await reflectionExecution(tx, randomUUID(), observed, 1)).toBeUndefined();
    const result = await tx.select().from(reflectionRecordSemanticWork)
      .where(inArray(reflectionRecordSemanticWork.recordId, [...byKind.values()]));
    for (const row of result) {
      expect(row.recoverAfter).toEqual(row.recordId === byKind.get("eligible") ? clicked : deadline);
      expect(row).toMatchObject({ state: "quarantined", generation: 1, manualRecoveryId: null, attemptCount: 8 });
      if (row.recordId !== byKind.get("bound")) expect(row.acceptedModelBinding).toBeNull();
    }
    throw rollback;
  }, { isolationLevel: "read committed" }).catch((error: unknown) => error);
  expect(result).toBe(rollback);
});

test("manual Reflection recovery queues each observed service hold once and retains unsafe or Human work", async () => {
  const suffix = randomUUID();
  const [operator] = await db.insert(users).values({
    name: "Reflection recovery operator",
    email: `manual-reflection-${suffix}@integration.test`,
    handle: `manual_reflection_${suffix.replaceAll("-", "").slice(0, 10)}`,
  }).returning({ id: users.id });
  if (!operator) throw new Error("missing Reflection recovery operator");

  const recordIds = {
    direct: `manual-reflection-${suffix}-direct`,
    preBindingHold: `manual-reflection-${suffix}-pre-binding`,
    legacy: `manual-reflection-${suffix}-legacy`,
    human: `manual-reflection-${suffix}-human`,
    newer: `manual-reflection-${suffix}-newer`,
    candidateQuarantine: `manual-reflection-${suffix}-candidate-quarantine`,
    authorityQuarantine: `manual-reflection-${suffix}-authority-quarantine`,
    staleCheckpointQuarantine: `manual-reflection-${suffix}-stale-checkpoint-quarantine`,
    sourceCheckpointQuarantine: `manual-reflection-${suffix}-source-checkpoint-quarantine`,
    humanStaleCheckpoint: `manual-reflection-${suffix}-human-stale-checkpoint`,
    staleFreshCalculation: `manual-reflection-${suffix}-stale-fresh-calculation`,
    otherQuarantine: `manual-reflection-${suffix}-other-quarantine`,
  } as const;
  const failedAt = new Date("2001-01-01T10:00:00.000Z");
  const observedThrough = new Date("2001-01-01T10:01:00.000Z");
  const newerFailureAt = new Date("2001-01-01T10:02:00.000Z");
  const now = new Date("2001-01-01T10:03:00.000Z");
  const oldModel = "openai:reflection-old";
  const configuredModel = "anthropic:reflection-current";
  const serviceBinding: MemoryOperationBinding = {
    version: 1,
    kind: "service",
    role: "memoryReflection",
    modelId: oldModel,
    inputCommitment: `hmac-sha256:${"D".repeat(43)}`,
  };
  const authorityBinding: MemoryOperationBinding = {
    ...serviceBinding,
    inputCommitment: `hmac-sha256:${"A".repeat(43)}`,
  };
  const staleCheckpointBinding: MemoryOperationBinding = {
    ...serviceBinding,
    inputCommitment: `hmac-sha256:${"S".repeat(43)}`,
  };
  const sourceCheckpointBinding: MemoryOperationBinding = {
    ...serviceBinding,
    inputCommitment: `hmac-sha256:${"P".repeat(43)}`,
  };
  const staleFreshBinding: MemoryOperationBinding = {
    ...serviceBinding,
    inputCommitment: `hmac-sha256:${"F".repeat(43)}`,
  };
  const newerBinding: MemoryOperationBinding = {
    ...serviceBinding,
    inputCommitment: `hmac-sha256:${"N".repeat(43)}`,
  };
  const humanBinding: MemoryOperationBinding = {
    version: 1,
    kind: "human",
    role: "memoryReflection",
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
  const legacyBinding = { kind: "service" as const, modelId: oldModel };
  let usageIds: string[] = [];

  try {
    await db.insert(reflectionRecords).values(Object.values(recordIds).map(recordId => ({
      recordId,
      lifecycle: "current" as const,
      structuralHeight: 1,
      producerPolicyVersion: "manual-recovery-test-v1",
      processingGeneration: 1,
    })));
    await db.insert(reflectionRecordSemanticWork).values([
      [recordIds.direct, serviceBinding, failedAt],
      [recordIds.legacy, legacyBinding, failedAt],
      [recordIds.human, humanBinding, failedAt],
      [recordIds.newer, newerBinding, newerFailureAt],
    ].map(([recordId, binding, updatedAt]) => ({
      recordId: recordId as string,
      generation: 1,
      completedGeneration: 1,
      changeReason: "created" as const,
      stage: "organization" as const,
      state: "complete" as const,
      acceptedModelBindingGeneration: 1,
      acceptedModelBinding: binding as MemoryOperationBinding,
      completionOutcome: "provider_outcome_unknown" as const,
      dueSince: failedAt,
      startedAt: failedAt,
      completedAt: updatedAt as Date,
      createdAt: failedAt,
      updatedAt: updatedAt as Date,
    })));
    const recoverAfter = new Date("2001-01-02T10:00:00.000Z");
    const savedCheckpoint = new Uint8Array([1, 2, 3, 4]);
    await db.insert(reflectionRecordSemanticWork).values([{
      recordId: recordIds.candidateQuarantine,
      generation: 1,
      changeReason: "created",
      stage: "organization",
      state: "quarantined",
      attemptCount: 8,
      quarantineRound: 1,
      recoverAfter,
      failureCode: "candidate_unavailable",
      failureDetail: "candidate_selection_invalid",
      dueSince: failedAt,
      startedAt: failedAt,
      createdAt: failedAt,
      updatedAt: failedAt,
    }, {
      recordId: recordIds.authorityQuarantine,
      generation: 1,
      changeReason: "created",
      stage: "organization",
      state: "quarantined",
      attemptCount: 8,
      quarantineRound: 1,
      recoverAfter,
      failureCode: "authority_unavailable",
      acceptedModelBinding: authorityBinding,
      acceptedModelBindingGeneration: 1,
      organizerProposalCheckpoint: savedCheckpoint,
      dueSince: failedAt,
      startedAt: failedAt,
      createdAt: failedAt,
      updatedAt: failedAt,
    }, {
      recordId: recordIds.otherQuarantine,
      generation: 1,
      changeReason: "created",
      stage: "organization",
      state: "quarantined",
      attemptCount: 8,
      quarantineRound: 1,
      recoverAfter,
      failureCode: "unexpected_failure",
      failureDetail: "unexpected_model_invocation_failure",
      dueSince: failedAt,
      startedAt: failedAt,
      createdAt: failedAt,
      updatedAt: failedAt,
    }, {
      recordId: recordIds.staleCheckpointQuarantine,
      generation: 1,
      changeReason: "created",
      stage: "organization",
      state: "quarantined",
      attemptCount: 8,
      quarantineRound: 1,
      recoverAfter,
      failureCode: "publication_unavailable",
      failureDetail: "publication_plan_stale",
      acceptedModelBinding: staleCheckpointBinding,
      acceptedModelBindingGeneration: 1,
      organizerProposalCheckpoint: savedCheckpoint,
      dueSince: failedAt,
      startedAt: failedAt,
      createdAt: failedAt,
      updatedAt: failedAt,
    }, {
      recordId: recordIds.sourceCheckpointQuarantine,
      generation: 1,
      changeReason: "created",
      stage: "organization",
      state: "quarantined",
      attemptCount: 8,
      quarantineRound: 1,
      recoverAfter,
      failureCode: "publication_unavailable",
      failureDetail: "publication_source_unavailable",
      acceptedModelBinding: sourceCheckpointBinding,
      acceptedModelBindingGeneration: 1,
      organizerProposalCheckpoint: savedCheckpoint,
      dueSince: failedAt,
      startedAt: failedAt,
      createdAt: failedAt,
      updatedAt: failedAt,
    }, {
      recordId: recordIds.humanStaleCheckpoint,
      generation: 1,
      changeReason: "created",
      stage: "organization",
      state: "quarantined",
      attemptCount: 8,
      quarantineRound: 1,
      recoverAfter,
      failureCode: "publication_unavailable",
      failureDetail: "publication_plan_stale",
      acceptedModelBinding: humanBinding,
      acceptedModelBindingGeneration: 1,
      organizerProposalCheckpoint: savedCheckpoint,
      dueSince: failedAt,
      startedAt: failedAt,
      createdAt: failedAt,
      updatedAt: failedAt,
    }, {
      recordId: recordIds.staleFreshCalculation,
      generation: 1,
      changeReason: "created",
      stage: "organization",
      state: "quarantined",
      attemptCount: 8,
      quarantineRound: 1,
      recoverAfter,
      failureCode: "publication_unavailable",
      failureDetail: "publication_plan_stale",
      acceptedModelBinding: staleFreshBinding,
      acceptedModelBindingGeneration: 1,
      organizerProposalResumedAt: failedAt,
      dueSince: failedAt,
      startedAt: failedAt,
      createdAt: failedAt,
      updatedAt: failedAt,
    }]);
    usageIds = (await db.insert(llmUsageEvents).values([
      { route: "openai", outcome: "unknown" as const, requestId: randomUUID() },
      { route: "surplus", outcome: "succeeded" as const, requestId: randomUUID() },
    ].map(({ route, outcome, requestId }) => ({
      occurredAt: failedAt,
      callType: "room_reflection",
      model: oldModel,
      provider: "openai",
      providerRoute: route,
      fundingKind: "service" as const,
      endpoint: "/v1/responses",
      providerRequestId: requestId,
      attemptOutcome: outcome,
      costState: outcome === "succeeded" ? "actual" as const : "unknown" as const,
      actualCostUsd: outcome === "succeeded" ? "0.01" : null,
      metadata: { operationId: reflectionModelOperationId(serviceBinding, "primary") },
    }))).returning({ id: llmUsageEvents.id })).map(row => row.id);

    const request = (
      cutoff: Date,
      requestAt = now,
      page?: Readonly<{ after: string | null; limit: number }>,
    ) => createPostgresJsCanonicalBridgeConnection(db)
      .transaction((tx, executor) => requestManualReflectionRecovery({
        db: tx,
        executor,
        now: requestAt,
        observedThrough: cutoff,
        authorizedBy: operator.id,
        modelId: configuredModel,
        ...(page === undefined ? {} : { page }),
      }), { isolationLevel: "read committed" });
    let cursor: string | null = null;
    let pagedQueued = 0;
    let pagedHeld = 0;
    let pagedSummaries = 0;
    let pageCount = 0;
    do {
      const page = await request(observedThrough, now, { after: cursor, limit: 2 });
      pagedQueued += page.queued;
      pagedHeld += page.held;
      pagedSummaries += page.derivedRepair.summariesQueued;
      cursor = page.nextCursor ?? null;
      pageCount += 1;
      expect(pageCount).toBeLessThan(10);
      if (page.nextCursor !== undefined) {
        const decoded = Buffer.from(page.nextCursor, "base64url").toString("utf8");
        expect(decoded).not.toContain(oldModel);
        expect(Object.values(recordIds).every(recordId => !decoded.includes(recordId))).toBe(true);
        if (pageCount === 1) {
          const changedCutoff = await request(
            new Date(observedThrough.getTime() + 1),
            now,
            { after: page.nextCursor, limit: 2 },
          ).then(() => undefined, (error: unknown) => error);
          expect(changedCutoff).toBeInstanceOf(RangeError);
        }
      }
    } while (cursor !== null);
    expect({ queued: pagedQueued, held: pagedHeld, summariesQueued: pagedSummaries })
      .toEqual({ queued: 7, held: 3, summariesQueued: 0 });
    expect(pageCount).toBeGreaterThan(1);
    const first = await db.select().from(reflectionRecordSemanticWork)
      .where(inArray(reflectionRecordSemanticWork.recordId, Object.values(recordIds)))
      .orderBy(reflectionRecordSemanticWork.recordId);
    const byId = new Map(first.map(row => [row.recordId, row]));
    for (const recordId of [recordIds.direct, recordIds.legacy]) {
      expect(byId.get(recordId)).toMatchObject({
        generation: 2,
        state: "due",
        acceptedModelBinding: null,
        acceptedModelBindingGeneration: null,
        manualRecoverySourceGeneration: 1,
        manualRecoveryAuthorizedBy: operator.id,
        manualRecoveryObservedThrough: observedThrough,
        manualRecoveryServiceModelId: configuredModel,
        manualRecoverySpentAt: null,
      });
    }
    expect(byId.get(recordIds.human)).toMatchObject({ generation: 1, state: "complete" });
    expect(byId.get(recordIds.newer)).toMatchObject({ generation: 1, state: "complete" });
    expect(byId.get(recordIds.candidateQuarantine)).toMatchObject({
      generation: 1,
      state: "quarantined",
      recoverAfter,
      failureCode: "candidate_unavailable",
      failureDetail: "candidate_selection_invalid",
    });
    expect(byId.get(recordIds.authorityQuarantine)).toMatchObject({
      generation: 1,
      state: "quarantined",
      recoverAfter: now,
      acceptedModelBinding: authorityBinding,
      organizerProposalCheckpoint: savedCheckpoint,
    });
    expect(byId.get(recordIds.staleCheckpointQuarantine)).toMatchObject({
      generation: 1,
      state: "quarantined",
      recoverAfter: now,
      failureCode: "publication_unavailable",
      failureDetail: "publication_plan_stale",
      organizerProposalCheckpoint: savedCheckpoint,
      manualRecoverySourceGeneration: 1,
      manualRecoveryAuthorizedBy: operator.id,
      manualRecoveryObservedThrough: observedThrough,
      manualRecoveryServiceModelId: configuredModel,
      manualRecoverySpentAt: null,
    });
    expect(byId.get(recordIds.sourceCheckpointQuarantine)).toMatchObject({
      generation: 1,
      state: "quarantined",
      recoverAfter: now,
      failureCode: "publication_unavailable",
      failureDetail: "publication_source_unavailable",
      organizerProposalCheckpoint: savedCheckpoint,
      manualRecoveryId: null,
      manualRecoverySourceGeneration: null,
      manualRecoveryAuthorizedBy: null,
      manualRecoveryObservedThrough: null,
      manualRecoveryServiceModelId: null,
      manualRecoverySpentAt: null,
    });
    expect(byId.get(recordIds.humanStaleCheckpoint)).toMatchObject({
      generation: 1,
      state: "quarantined",
      recoverAfter: now,
      acceptedModelBinding: humanBinding,
      acceptedModelBindingGeneration: 1,
      organizerProposalCheckpoint: savedCheckpoint,
      manualRecoveryId: null,
      manualRecoverySourceGeneration: null,
      manualRecoveryServiceModelId: null,
      manualRecoverySpentAt: null,
    });
    expect(byId.get(recordIds.staleFreshCalculation)).toMatchObject({
      generation: 2,
      state: "due",
      acceptedModelBinding: null,
      acceptedModelBindingGeneration: null,
      manualRecoverySourceGeneration: 1,
      manualRecoveryAuthorizedBy: operator.id,
      manualRecoveryObservedThrough: observedThrough,
      manualRecoveryServiceModelId: configuredModel,
    });
    expect(byId.get(recordIds.otherQuarantine)).toMatchObject({
      generation: 1,
      state: "quarantined",
      recoverAfter,
    });

    // Replaying the same HTTP observation cannot authorize the newer failure
    // and cannot create another generation for either already-queued subject.
    expect(await request(observedThrough)).toEqual({
      queued: 0,
      held: 3,
      derivedRepair: { retired: 0, sourcesQueued: 0, summariesQueued: 0 },
    });
    expect(await request(newerFailureAt)).toEqual({
      queued: 1,
      held: 3,
      derivedRepair: { retired: 0, sourcesQueued: 0, summariesQueued: 0 },
    });

    // A saved service-funded result that proves it needs a fresh calculation
    // carries this click's exact authorization forward by one generation. The
    // old claim cannot roll it over twice, and the Human-funded sibling never
    // acquires service-spend authorization.
    await db.update(reflectionRecordSemanticWork).set({
      recoveryPolicyVersion: DURABLE_SLEEP_QUARANTINE_RECOVERY_POLICY_VERSION,
    }).where(inArray(reflectionRecordSemanticWork.recordId, [
      recordIds.authorityQuarantine,
      recordIds.candidateQuarantine,
      recordIds.humanStaleCheckpoint,
      recordIds.otherQuarantine,
      recordIds.sourceCheckpointQuarantine,
    ]));
    await db.update(reflectionRecordSemanticWork).set({
      recoverAfter: new Date("2000-12-31T10:00:00.000Z"),
    }).where(and(
      eq(reflectionRecordSemanticWork.recordId, recordIds.staleCheckpointQuarantine),
      eq(reflectionRecordSemanticWork.generation, 1),
    ));
    const createStore = async (executor: PostgresJsBridgeExecutor) => {
      const handle = await verifyRecordProductPostgresHandle({
        query: executor.query.bind(executor),
        transaction: use => use(executor),
      });
      return new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(0x5a)),
        clock: () => new Date("2001-01-01T10:04:00.000Z"),
      });
    };
    const claimed = await createPostgresJsCanonicalBridgeConnection(db)
      .transaction(async (_tx, executor) => (await createStore(executor)).claimNext(), {
        isolationLevel: "read committed",
      });
    expect(claimed).toMatchObject({
      status: "claimed",
      claim: { recordRef: recordIds.staleCheckpointQuarantine, generation: 1 },
    });
    if (claimed.status !== "claimed") throw new Error("missing conditional recovery claim");
    const claim = claimed.claim;
    const rollover = () => createPostgresJsCanonicalBridgeConnection(db)
      .transaction(async (_tx, executor) => {
        return (await createStore(executor)).defer({
          claim,
          failureCode: "publication_unavailable",
          failureDetail: "publication_plan_stale",
          requiresFreshCalculation: true,
        });
      }, { isolationLevel: "read committed" });
    const conditionalRecoveryId = byId.get(recordIds.staleCheckpointQuarantine)
      ?.manualRecoveryId;
    expect(conditionalRecoveryId).toBeString();
    expect(await rollover()).toEqual({ status: "deferred" });
    const [rolledOver] = await db.select().from(reflectionRecordSemanticWork).where(eq(
      reflectionRecordSemanticWork.recordId,
      recordIds.staleCheckpointQuarantine,
    ));
    expect(rolledOver).toMatchObject({
      generation: 2,
      state: "due",
      acceptedModelBinding: null,
      acceptedModelBindingGeneration: null,
      organizerProposalCheckpoint: null,
      manualRecoveryId: conditionalRecoveryId,
      manualRecoverySourceGeneration: 1,
      manualRecoveryAuthorizedBy: operator.id,
      manualRecoveryObservedThrough: observedThrough,
      manualRecoveryServiceModelId: configuredModel,
      manualRecoverySpentAt: null,
    });
    expect(await rollover()).toEqual({ status: "superseded" });
    expect((await db.select({
      generation: reflectionRecordSemanticWork.generation,
    }).from(reflectionRecordSemanticWork).where(eq(
      reflectionRecordSemanticWork.recordId,
      recordIds.staleCheckpointQuarantine,
    )))[0]?.generation).toBe(2);

    // A pre-binding failure may resume the original unspent authorization.
    // The same observation cannot issue a new grant or reset a spent one.
    const preBindingFailureAt = new Date(rolledOver!.updatedAt.getTime() + 30_000);
    const retryAt = new Date(preBindingFailureAt.getTime() + 1_000);
    const subject = eq(reflectionRecordSemanticWork.recordId, recordIds.preBindingHold);
    await db.insert(reflectionRecordSemanticWork).values({
      ...rolledOver!,
      recordId: recordIds.preBindingHold,
      stage: "organization", state: "quarantined", quarantineRound: 1,
      failureCode: "unexpected_failure", failureDetail: "unexpected_model_invocation_failure",
      nextAttemptAt: null, recoverAfter, updatedAt: preBindingFailureAt,
    });
    await request(preBindingFailureAt, retryAt);
    const [rearmed] = await db.select().from(reflectionRecordSemanticWork).where(subject);
    expect(rearmed).toMatchObject({
      generation: 2, state: "quarantined", recoverAfter: retryAt,
      manualRecoveryId: conditionalRecoveryId, manualRecoverySourceGeneration: 1,
      manualRecoveryObservedThrough: observedThrough, manualRecoverySpentAt: null,
      acceptedModelBinding: null,
    });
    await db.update(reflectionRecordSemanticWork).set({
      manualRecoverySpentAt: retryAt, recoverAfter, updatedAt: retryAt,
    }).where(subject);
    await request(retryAt, new Date(retryAt.getTime() + 1_000));
    const [spent] = await db.select().from(reflectionRecordSemanticWork).where(subject);
    expect(spent).toMatchObject({ generation: 2, recoverAfter, manualRecoverySpentAt: retryAt });
  } finally {
    if (usageIds.length > 0) {
      await db.delete(llmUsageEvents).where(inArray(llmUsageEvents.id, usageIds));
    }
    await db.update(reflectionRecords).set({ disposition: "purged" })
      .where(inArray(reflectionRecords.recordId, Object.values(recordIds)));
    await db.delete(reflectionRecordSemanticWork).where(inArray(
      reflectionRecordSemanticWork.recordId,
      Object.values(recordIds),
    ));
    await db.delete(users).where(eq(users.id, operator.id));
  }
});

test("manual Reflection recovery retains a stale checkpoint behind a pending publication", async () => {
  const suffix = randomUUID();
  const rollback = new Error("rollback pending-publication fixture");
  try {
    await createPostgresJsCanonicalBridgeConnection(db).transaction(async (tx, executor) => {
      const [operator] = await tx.insert(users).values({
        name: "Reflection publication fence operator",
        email: `manual-reflection-publication-${suffix}@integration.test`,
        handle: `manual_reflection_pub_${suffix.replaceAll("-", "").slice(0, 8)}`,
      }).returning({ id: users.id });
      if (!operator) throw new Error("missing Reflection publication fence operator");
      const recordId = `manual-reflection-${suffix}-pending-publication`;
      const failedAt = new Date("2001-01-01T11:00:00.000Z");
      const observedThrough = new Date("2001-01-01T11:01:00.000Z");
      const binding: MemoryOperationBinding = {
        version: 1,
        kind: "service",
        role: "memoryReflection",
        modelId: "openai:reflection-old",
        inputCommitment: `hmac-sha256:${"P".repeat(43)}`,
      };
      await tx.insert(reflectionRecords).values({
        recordId,
        lifecycle: "current",
        structuralHeight: 1,
        producerPolicyVersion: "manual-recovery-test-v1",
        processingGeneration: 1,
      });
      await tx.insert(reflectionRecordSemanticWork).values({
        recordId,
        generation: 1,
        changeReason: "created",
        stage: "organization",
        state: "quarantined",
        attemptCount: 8,
        quarantineRound: 1,
        recoverAfter: new Date("2001-01-02T11:00:00.000Z"),
        failureCode: "publication_unavailable",
        failureDetail: "publication_plan_stale",
        acceptedModelBinding: binding,
        acceptedModelBindingGeneration: 1,
        organizerProposalCheckpoint: new Uint8Array([1, 2, 3]),
        dueSince: failedAt,
        startedAt: failedAt,
        createdAt: failedAt,
        updatedAt: failedAt,
      });
      await tx.insert(reflectionRecordPublications).values({
        publicationId: `manual-reflection-publication-${suffix}`,
        recordId,
        representation: "protected",
        representationGeneration: 1,
        requestCommitment: new Uint8Array(32).fill(7),
        publicationBindingRef: `manual-reflection-binding-${suffix}`,
        state: "reserved",
        createdAt: failedAt,
        updatedAt: failedAt,
      });

      expect(await requestManualReflectionRecovery({
        db: tx,
        executor,
        now: new Date("2001-01-01T11:02:00.000Z"),
        observedThrough,
        authorizedBy: operator.id,
        modelId: "anthropic:reflection-current",
      })).toEqual({
        queued: 0,
        held: 1,
        derivedRepair: { retired: 0, sourcesQueued: 0, summariesQueued: 0 },
      });
      throw rollback;
    }, { isolationLevel: "read committed" });
  } catch (error) {
    if (error !== rollback) throw error;
  }
});

test.each(["same", "replacement"])("a later Reflection click grants one fresh attempt on the %s model for a fully refused spent family", async target => {
  const suffix = randomUUID();
  const [operator] = await db.insert(users).values({
    name: "Reflection refusal recovery operator",
    email: `reflection-refusal-click-${suffix}@integration.test`,
    handle: `reflection_click_${suffix.replaceAll("-", "").slice(0, 10)}`,
  }).returning({ id: users.id });
  if (!operator) throw new Error("missing refusal recovery operator");
  const [namespace] = await db.insert(namespaces).values({
    scope: "private", label: `reflection-refusal-click-${suffix}`,
  }).returning({ id: namespaces.id });
  if (!namespace) throw new Error("missing refusal recovery namespace");
  const roomId = randomUUID();
  const batchId = randomUUID();
  const recordIds = [
    randomUUID(),
    randomUUID(),
  ];
  const authorizedAt = new Date("2001-02-01T10:00:00.000Z");
  const spentAt = new Date("2001-02-01T10:00:30.000Z");
  const refusedAt = new Date("2001-02-01T10:01:00.000Z");
  const beforeRefusal = new Date(refusedAt.getTime() - 1);
  const clickedAt = new Date("2001-02-01T10:02:00.000Z");
  const processedAt = new Date("2001-02-01T10:03:00.000Z");
  const retryAt = new Date("2001-02-02T10:00:00.000Z");
  const oldModel = "openai:reflection-old";
  const newModel = target === "same" ? oldModel : "anthropic:reflection-current";
  const binding: MemoryOperationBinding = {
    version: 1, kind: "service", role: "memoryReflection", modelId: oldModel,
    inputCommitment: `hmac-sha256:${"R".repeat(43)}`,
  };
  const oldRecoveryId = randomUUID();
  try {
    await db.insert(rooms).values({
      id: roomId, ownerId: operator.id, type: "private",
      label: "Reflection refusal click", graphThreadId: `room:${roomId}`,
      namespaceId: namespace.id,
    });
    await db.insert(roomJournalBatches).values({
      id: batchId, roomId, fromMessageIdExclusive: 0, throughMessageIdInclusive: 2,
      extractorVersion: "reflection-refusal-click-v1", status: "completed",
    });
    await db.insert(reflectionRecords).values(recordIds.map(recordId => ({
      recordId, lifecycle: "current" as const, structuralHeight: 1,
      producerPolicyVersion: "reflection-refusal-click-v1", processingGeneration: 1,
    })));
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('nautilo.stenographer_writer_version', '2', true)`);
      await tx.insert(roomEvents).values(recordIds.map((recordId, index) => ({
        id: recordId, roomId, sequence: index + 1, kind: "fact" as const,
        statement: null, status: "active" as const, sourceMessageIds: [index + 1],
        sourceBatchId: batchId, batchLocalOrdinal: index,
        extractorVersion: "reflection-refusal-click-v1", projectionKind: "native" as const,
        recordId, nativeAttachedAt: authorizedAt, createdAt: authorizedAt,
      })));
    });
    await db.insert(reflectionRecordSemanticWork).values(recordIds.map(recordId => ({
      recordId, generation: 2, changeReason: "created" as const,
      stage: "organization" as const, state: "checkpointed" as const,
      waitingReason: "provider" as const, acceptedModelBindingGeneration: 2,
      acceptedModelBinding: binding, dueSince: authorizedAt, startedAt: authorizedAt,
      nextAttemptAt: retryAt, manualRecoveryId: oldRecoveryId,
      manualRecoverySourceGeneration: 1, manualRecoveryAuthorizedBy: operator.id,
      manualRecoveryAuthorizedAt: authorizedAt,
      manualRecoveryObservedThrough: authorizedAt,
      manualRecoveryServiceModelId: oldModel, manualRecoverySpentAt: spentAt,
      createdAt: authorizedAt, updatedAt: spentAt,
    })));
    await db.insert(llmUsageEvents).values({
      roomId, occurredAt: refusedAt, callType: "room_reflection", model: oldModel,
      provider: "openai", providerRoute: "surplus", fundingKind: "service",
      endpoint: "/v1/chat/completions", attemptOutcome: "failed",
      costState: "unknown", failureCode: "provider_refused",
      metadata: { operationId: reflectionModelOperationId(binding, "primary") },
    });
    const request = (
      observedThrough: Date,
      now: Date,
      page?: Readonly<{ after: string | null; limit: number }>,
    ) =>
      createPostgresJsCanonicalBridgeConnection(db).transaction((tx, executor) =>
        requestManualReflectionRecovery({
          db: tx, executor, now, observedThrough,
          authorizedBy: operator.id, modelId: newModel,
          ...(page === undefined ? {} : { page }),
        }), { isolationLevel: "read committed" });

    expect(await request(beforeRefusal, clickedAt)).toMatchObject({ queued: 0, held: 2 });
    const before = await db.select().from(reflectionRecordSemanticWork)
      .where(inArray(reflectionRecordSemanticWork.recordId, recordIds));
    expect(before.every(row => row.generation === 2
      && row.manualRecoveryId === oldRecoveryId
      && row.acceptedModelBinding?.modelId === oldModel)).toBe(true);
    expect(await request(refusedAt, clickedAt)).toMatchObject({ queued: 0, held: 2 });

    let cursor: string | null = null;
    let queued = 0;
    let held = 0;
    let pages = 0;
    do {
      const result = await request(clickedAt, processedAt, { after: cursor, limit: 1 });
      queued += result.queued;
      held += result.held;
      cursor = result.nextCursor ?? null;
      pages += 1;
      expect(pages).toBeLessThan(8);
      if (result.nextCursor !== undefined) {
        const decoded = Buffer.from(result.nextCursor, "base64url").toString("utf8");
        expect(recordIds.every(recordId => !decoded.includes(recordId))).toBe(true);
      }
    } while (cursor !== null);
    expect({ queued, held }).toEqual({ queued: 2, held: 0 });
    const after = await db.select().from(reflectionRecordSemanticWork)
      .where(inArray(reflectionRecordSemanticWork.recordId, recordIds));
    const newRecoveryId = after[0]?.manualRecoveryId;
    expect(newRecoveryId).toBeString();
    expect(newRecoveryId).not.toBe(oldRecoveryId);
    expect(after.every(row => row.generation === 3
      && row.state === "due"
      && row.acceptedModelBinding === null
      && row.manualRecoveryId === newRecoveryId
      && row.manualRecoverySourceGeneration === 2
      && row.manualRecoveryAuthorizedAt?.getTime() === clickedAt.getTime()
      && row.manualRecoveryServiceModelId === newModel
      && row.manualRecoverySpentAt === null)).toBe(true);
    const [historicRefusal] = await db.select({
      model: llmUsageEvents.model,
      outcome: llmUsageEvents.attemptOutcome,
      failureCode: llmUsageEvents.failureCode,
    }).from(llmUsageEvents).where(eq(llmUsageEvents.roomId, roomId));
    expect(historicRefusal).toEqual({
      model: oldModel, outcome: "failed", failureCode: "provider_refused",
    });
  } finally {
    await db.delete(llmUsageEvents).where(eq(llmUsageEvents.roomId, roomId));
    await db.delete(roomEvents).where(eq(roomEvents.roomId, roomId));
    await db.update(reflectionRecords).set({ disposition: "purged" })
      .where(inArray(reflectionRecords.recordId, recordIds));
    await db.delete(reflectionRecordSemanticWork)
      .where(inArray(reflectionRecordSemanticWork.recordId, recordIds));
    await db.delete(roomJournalBatches).where(eq(roomJournalBatches.id, batchId));
    await db.delete(rooms).where(eq(rooms.id, roomId));
    await db.delete(namespaces).where(eq(namespaces.id, namespace.id));
    await db.delete(users).where(eq(users.id, operator.id));
  }
});

test.each([
  "settled",
  "unknown charge",
  "duplicate wire",
  "pending publication",
  "pending reconciliation",
  "current member",
  "changed after click",
] as const)(
  "a paid sunset family closes without a provider call only with exact terminal evidence: %s",
  async (scenario) => {
    const rollback = new Error("roll back paid sunset fixture");
    const result = await createPostgresJsCanonicalBridgeConnection(db)
      .transaction(
        async (tx, executor) => {
          const operator = randomUUID(),
            namespace = randomUUID(),
            room = randomUUID();
          const ids = [randomUUID(), randomUUID(), randomUUID()];
          const started = new Date();
          const observed = new Date(started.getTime() + 10000);
          const binding = {
            version: 1,
            kind: "service",
            role: "memoryReflection",
            modelId: "venice:fixture",
            inputCommitment: `hmac-sha256:${randomBytes(32).toString("base64url")}`,
          } as const;
          await tx
            .insert(users)
            .values({ id: operator, email: `${operator}@integration.test`, name: "Recovery operator" });
          await tx.insert(namespaces).values({ id: namespace, scope: "private", label: "Paid sunset" });
          await tx
            .insert(rooms)
            .values({
              id: room,
              ownerId: operator,
              type: "private",
              namespaceId: namespace,
              label: "Paid sunset",
              graphThreadId: room,
            });
          for (const [i, recordId] of ids.entries()) {
            await tx
              .insert(reflectionRecords)
              .values({
                recordId,
                lifecycle:
                  i === 2 ? "superseded" : scenario === "current member" && i === 1 ? "current" : "sunset",
                producerPolicyVersion: "test",
                structuralHeight: 0,
                processingGeneration: 1,
                createdAt: started,
                updatedAt:
                  i === 1 && scenario === "changed after click" ? new Date(observed.getTime() + 1) : started,
              });
            await tx
              .insert(reflectionRecordSemanticWork)
              .values({
                recordId,
                stage: "organization",
                changeReason: "created",
                generation: 1,
                acceptedModelBinding: binding,
                acceptedModelBindingGeneration: 1,
                startedAt: started,
                dueSince: started,
                createdAt: started,
                updatedAt: started,
                ...(i === 2
                  ? {
                      state: "complete",
                      completedGeneration: 1,
                      completionOutcome: "record_lifecycle_obsolete",
                      completedAt: started,
                    }
                  : {
                      state: "quarantined",
                      completedGeneration: 0,
                      attemptCount: 8,
                      quarantineRound: 1,
                      failureCode: "authority_unavailable",
                      recoverAfter: new Date(observed.getTime() + 86400000),
                    }),
              });
          }
          const operationId = reflectionModelOperationId(binding, "primary");
          const charge = {
            roomId: room,
            callType: "room_reflection",
            model: binding.modelId,
            provider: "venice",
            providerRoute: "surplus",
            fundingKind: "service" as const,
            endpoint: "/v1/chat/completions",
            providerRequestId: randomUUID(),
            occurredAt: started,
            updatedAt: started,
            settledAt: started,
            metadata: { operationId },
          };
          await tx
            .insert(llmUsageEvents)
            .values({
              ...charge,
              ...(scenario === "unknown charge"
                ? { attemptOutcome: "unknown" as const, costState: "unknown" as const }
                : {
                    attemptOutcome: "succeeded" as const,
                    costState: "actual" as const,
                    actualCostUsd: "0.002088",
                  }),
            });
          if (scenario === "duplicate wire")
            await tx
              .insert(llmUsageEvents)
              .values({
                ...charge,
                providerRequestId: randomUUID(),
                attemptOutcome: "succeeded",
                costState: "actual",
                actualCostUsd: "0.001",
                metadata: { operationId: reflectionModelOperationId(binding, "repair") },
              });
          if (scenario === "pending publication")
            await tx
              .insert(reflectionRecordPublications)
              .values({
                recordId: ids[1]!,
                publicationId: randomUUID(),
                representation: "protected",
                representationGeneration: 1,
                requestCommitment: randomBytes(32),
                publicationBindingRef: randomUUID(),
                state: "reserved",
              });
          if (scenario === "pending reconciliation")
            await tx
              .insert(reflectionRecordAuthorityReconciliations)
              .values({
                recordId: ids[2]!,
                reconciliationId: randomUUID(),
                expectedProjectionGeneration: 1,
                sourceChangeGeneration: 1,
                state: "pending",
                nextAttemptAt: started,
              });
          const history = () =>
            tx
              .select()
              .from(llmUsageEvents)
              .where(eq(llmUsageEvents.roomId, room))
              .orderBy(llmUsageEvents.id);
          const before = await history();
          const run = () =>
            requestManualReflectionRecovery({
              db: tx,
              executor,
              authorizedBy: operator,
              now: new Date(observed.getTime() + 1),
              observedThrough: observed,
              modelId: binding.modelId,
            });
          const report = await run();
          expect(report.queued).toBe(scenario === "settled" ? 2 : 0);
          expect((await run()).queued).toBe(0);
          const rows = await tx
            .select()
            .from(reflectionRecordSemanticWork)
            .where(inArray(reflectionRecordSemanticWork.recordId, ids));
          for (const row of rows) {
            const closed = scenario === "settled" || row.recordId === ids[2];
            expect(row).toMatchObject({
              generation: 1,
              completedGeneration: closed ? 1 : 0,
              state: closed ? "complete" : "quarantined",
              acceptedModelBinding: binding,
              acceptedModelBindingGeneration: 1,
              manualRecoveryId: null,
              leaseToken: null,
              completionOutcome: closed ? "record_lifecycle_obsolete" : null,
            });
          }
          expect(await history()).toEqual(before);
          throw rollback;
        },
        { isolationLevel: "read committed" },
      )
      .catch((error: unknown) => error);
    expect(result).toBe(rollback);
  },
);

async function insertSingletonSummarySource(
  tx: PostgresJsCanonicalTransaction,
  ids: Readonly<{ owner: string; operator: string; room: string; namespace: string; session: string }>,
  text: string,
) {
  const { owner, operator, room, namespace, session } = ids;
  await tx.insert(users).values([owner, operator].map(id => ({
    id, email: id + "@integration.test", name: "Test owner",
  })));
  await tx.insert(serverAdmission).values({ userId: owner, admitted: true });
  await tx.insert(namespaces).values({ id: namespace, scope: "private", label: "Test namespace" });
  const [actor] = await tx.insert(actors)
    .values({ ownerId: owner, displayName: "Test owner", kind: "user" })
    .returning({ id: actors.id });
  await tx.insert(rooms).values({
    id: room, namespaceId: namespace, type: "private", ownerId: owner, label: "Test room",
    graphThreadId: room, humanActorIds: [actor!.id],
  });
  await tx.insert(roomMembers).values({ roomId: room, actorId: actor!.id, roomRole: "admin" });
  await tx.insert(sessions).values({ id: session, ownerId: owner, roomId: room, threadId: session });
  const [message] = await tx.insert(sessionMessages).values({ sessionId: session, content: text, role: "user" })
    .returning({ id: sessionMessages.id });
  return message!.id;
}

test.each([
  "success",
  "edit",
  "delete",
  "disabled owner",
  "changed sibling",
  "unknown charge",
  "active sibling",
  "no access at click",
  "changed prompt",
  "repair",
  "post-spend edit",
  "lease expires during dispatch check",
  "lease replaced during dispatch check",
  "lease expires before final query returns",
  "lease expires as dispatch transaction returns",
  "source edited during dispatch check",
  "source deleted during dispatch check",
  "authorizer disabled during dispatch check",
  "source owner disabled during dispatch check",
  "room membership changed during dispatch check",
] as const)(
  "one new Reflection wire for only the unpaid replacement of a paid pair: %s",
  async (scenario) => {
    const rollback = new Error("rollback singleton fixture");
    const sourceIds = {
      owner: randomUUID(), operator: randomUUID(), room: randomUUID(),
      namespace: randomUUID(), session: randomUUID(),
    };
    const { owner, operator, room, namespace, session } = sourceIds;
    const text = "Verified original source";
    const disabledDuringDispatch = scenario === "authorizer disabled during dispatch check" ? operator
      : scenario === "source owner disabled during dispatch check" ? owner : undefined;
    const roomMembershipChanged = scenario === "room membership changed during dispatch check";
    const concurrentMutation = scenario === "source edited during dispatch check"
      || scenario === "source deleted during dispatch check" || disabledDuringDispatch !== undefined || roomMembershipChanged;
    const target = randomUUID(), sibling = randomUUID(), leaf = randomUUID();
    const start = new Date(), observed = new Date(+start + 10000);
    const key = randomBytes(32);
    const commitments = createHmacRecordSearchCommitmentPort(key);
    const recordIds = [leaf, target, sibling];
    const installAuthority = async (tx: PostgresJsCanonicalTransaction) => {
      for (const id of recordIds) {
        const height = id === leaf ? 0 : 1;
        await tx
          .insert(reflectionRecords)
          .values({
            recordId: id,
            lifecycle: "current",
            structuralHeight: height,
            producerPolicyVersion: "test",
            processingGeneration: 1,
            createdAt: start,
            updatedAt: start,
          });
        await tx
          .insert(reflectionRecordAuthorityProjections)
          .values({
            recordId: id,
            projectionGeneration: 1,
            sourceChangeGeneration: 1,
            processingState: "current",
            current: true,
            audienceSetCommitment: randomBytes(32),
            computedAt: start,
            updatedAt: start,
          });
        await tx.insert(reflectionRecordAuthorityClosure).values({
          recordId: id, closureGeneration: 1, terminalLeafHandle: namespace, createdAt: start,
        });
      }
      const executor = createPostgresJsCanonicalBridgeExecutor(tx);
      const handle = await verifyRecordProductPostgresHandle({
        query: executor.query.bind(executor), transaction: use => use(executor),
      });
      const searchProjections = new PostgresRecordSearchProjectionStore(handle);
      const dimensions = RECORD_SEARCH_POLICY_V1.embeddingDimensions;
      expect(await searchProjections.publish({
        recordRef: target,
        recordProcessingGeneration: 1,
        projectionVersion: RECORD_SEARCH_POLICY_V1.projectionVersion,
        projectionGeneration: 1,
        embedding: {
          provenance: { provider: "openai", canonicalModel: "text-embedding-3-small",
            dimensions, contractVersion: RECORD_SEARCH_POLICY_V1.embeddingContractVersion },
          vector: Array.from({ length: dimensions }, (_, index) => index === 0 ? 1 : 0),
        },
      }, commitments.roomAnchor(room))).toBe("published");
    };
    // Publication takes the source cutoff lock. Concurrent writers must see
    // committed fixture projections, just as they would during dispatch.
    const committedMessage = concurrentMutation
      ? await db.transaction(async tx => {
          const id = await insertSingletonSummarySource(tx, sourceIds, text);
          await installAuthority(tx);
          return id;
        })
      : undefined;
    const result = await createPostgresJsCanonicalBridgeConnection(db)
      .transaction(async (tx, executor) => {
        let now = new Date(+observed + 1);
        const modelId = "openai:regression";
        const binding = {
          version: 1,
          kind: "service",
          role: "memoryReflection",
          modelId,
          inputCommitment: `hmac-sha256:${randomBytes(32).toString("base64url")}`,
        } as const;
        const messageId = committedMessage ?? await insertSingletonSummarySource(tx, sourceIds, text);
        if (!concurrentMutation) await installAuthority(tx);
        const source = {
          sourceKind: "message",
          logicalSourceRef: `message:${messageId}`,
          observedRevision: "0",
          observedContentFingerprint: stenographerMessageObservationFingerprint(
            { messageId, editRevision: 0, content: text },
          ),
          terminalAuthorityLeafHandle: namespace,
          authorityBearing: true,
        };
        const exposure = [
          {
            kind: "record" as const,
            recordRef: target,
            observedProcessingGeneration: 1,
            terminalAuthorityLeafHandles: [namespace],
          },
        ];
        let targetRecord: DurableRecordEnvelope | undefined;
        for (const id of [leaf, target, sibling]) {
          const height = id === leaf ? 0 : 1;
          const record: DurableRecordEnvelope = {
            recordRef: id,
            lifecycle: "current",
            structuralHeight: height,
            processingGeneration: 1,
            semantic: {
              posture: "derived",
              statement: "Synthetic fact",
              observedContentFingerprint: "fixture:" + id,
              childRecordRefs: height ? [leaf] : [],
              producer: { producerRef: "test", policyVersion: "test" },
              anchors: [{ anchorRef: room, kind: "room", role: "origin" }],
              sourceDependencies: height ? [] : [source],
              modelExposureDependencies: height
                ? [
                    {
                      kind: "record",
                      recordRef: leaf,
                      observedProcessingGeneration: 1,
                      terminalAuthorityLeafHandles: [namespace],
                    },
                  ]
                : [{ kind: "source", ...source }],
              terminalAuthorityLeafHandles: [namespace],
            },
          };
          if (id === target) targetRecord = record;
          const bytes = encodeDurableRecordEnvelope(record);
          await tx
            .insert(reflectionRecordPayloadRepresentations)
            .values({
              recordId: id,
              representation: "ordinary",
              representationGeneration: 1,
              plaintextPayloadBytes: bytes,
            });
          await tx
            .insert(reflectionRecordPayloadRepresentationHeads)
            .values({
              recordId: id,
              representation: "ordinary",
              currentRepresentationGeneration: 1,
            });
          if (id === leaf) continue;
          await tx
            .insert(reflectionRecordSemanticWork)
            .values({
              recordId: id,
              generation: 1,
              stage: "organization",
              changeReason: "scheduled_review",
              acceptedModelBinding: binding,
              acceptedModelBindingGeneration: 1,
              startedAt: start,
              dueSince: start,
              createdAt: start,
              updatedAt: start,
              ...(id === target || scenario === "active sibling"
                ? {
                    state: "quarantined" as const,
                    failureCode: "publication_unavailable",
                    failureDetail:
                      id === target
                        ? "publication_plan_stale"
                        : "publication_plan_invalid",
                    recoverAfter: new Date("2099-01-01"),
                    attemptCount: 8,
                    quarantineRound: 1,
                  }
                : {
                    state: "complete" as const,
                    completedGeneration: 1,
                    completionOutcome: "completed",
                    completedAt: start,
                  }),
            });
        }
        const [charge] = await tx
          .insert(llmUsageEvents)
          .values({
            roomId: room,
            model: modelId,
            provider: "venice",
            providerRoute: "surplus",
            fundingKind: "service",
            callType: "room_reflection",
            endpoint: "/v1/chat/completions",
            providerRequestId: randomUUID(),
            attemptOutcome:
              scenario === "unknown charge" ? "unknown" : "succeeded",
            costState: scenario === "unknown charge" ? "unknown" : "actual",
            actualCostUsd: scenario === "unknown charge" ? null : "0.000265",
            settledAt: start,
            updatedAt: start,
            occurredAt: start,
            metadata: {
              operationId: reflectionModelOperationId(binding, "primary"),
            },
          })
          .returning();
        let afterFingerprint: (() => Promise<void>) | undefined;
        let afterClaimRead: (() => void) | undefined;
        let afterDispatchTransaction: (() => void) | undefined;
        let fingerprintExecutor: RecordProductPostgresExecutor | undefined;
        let finalClaimReads = 0;
        let mutateAfterDispatchSnapshot = false;
        const check: SummaryRecoveryCheck = async (tx, id, deps, sourceReadOptions) => {
          if (sourceReadOptions?.lockSourceRows) fingerprintExecutor = tx;
          if (mutateAfterDispatchSnapshot) {
            // The final check has already read the grant in its old snapshot.
            await db.transaction(async writer => {
              await writer.execute(sql`SET LOCAL lock_timeout = '1s'`);
              if (disabledDuringDispatch !== undefined) {
                const disabled = await writer.update(users).set({ disabledAt: now })
                  .where(eq(users.id, disabledDuringDispatch)).returning({ id: users.id });
                expect(disabled).toEqual([{ id: disabledDuringDispatch }]);
              } else if (roomMembershipChanged) {
                await writer.delete(roomMembers).where(eq(roomMembers.roomId, room));
                const updated = await writer.update(rooms).set({ humanActorIds: [] })
                  .where(eq(rooms.id, room)).returning({ id: rooms.id });
                expect(updated).toEqual([{ id: room }]);
              } else if (scenario === "source deleted during dispatch check") {
                const deleted = await writer.delete(sessionMessages).where(eq(sessionMessages.id, messageId))
                  .returning({ id: sessionMessages.id });
                expect(deleted).toEqual([{ id: messageId }]);
              } else {
                const edited = await writer.update(sessionMessages)
                  .set({ content: "Source changed", editRevision: 1, editedAt: now })
                  .where(and(eq(sessionMessages.id, messageId), eq(sessionMessages.editRevision, 0)))
                  .returning({ id: sessionMessages.id });
                expect(edited).toEqual([{ id: messageId }]);
              }
            });
          }
          const fingerprint = await readSummaryRecoveryFingerprint(tx, id, deps, key, {
            memory: () => {
              throw Error("unexpected Memory");
            },
            profileSoul: () => {
              throw Error("unexpected profile");
            },
          }, sourceReadOptions);
          await afterFingerprint?.();
          return fingerprint;
        };
        const handle = await verifyRecordProductPostgresHandle({
          query: executor.query.bind(executor),
          async transaction(use, options) {
            if (options.isolationLevel !== "repeatable read") return use(executor);
            const run = (connection: RecordProductPostgresExecutor) => {
              const observed: RecordProductPostgresExecutor = {
                async query<Row extends RecordProductPostgresRow>(
                  statement: string,
                  parameters?: readonly RecordProductPostgresScalar[],
                ) {
                  const locksClaim = /for share of "reflection_record_semantic_work"/i.test(statement);
                  if (locksClaim) {
                    expect(fingerprintExecutor).toBe(observed);
                    finalClaimReads++;
                  }
                  const rows = await connection.query<Row>(statement, parameters);
                  if (locksClaim) afterClaimRead?.();
                  return rows;
                },
              };
              return use(observed);
            };
            const result = await tx.transaction(savepoint => run(createPostgresJsCanonicalBridgeExecutor(savepoint)));
            afterDispatchTransaction?.();
            return result;
          },
        });
        const store = new PostgresSemanticWorkStore({
          handle,
          commitments: createHmacRecordSemanticCommitmentPort(key),
          clock: () => now,
          summaryRecoveryCheck: check,
        });
        const click = () =>
          store.requestManualProviderRecovery({
            now,
            observedThrough: observed,
            authorizedBy: operator,
            modelId,
            previewSingleSummary: (tx, id) => check(tx, id, exposure),
          });
        const row = (id: string) =>
          tx
            .select()
            .from(reflectionRecordSemanticWork)
            .where(eq(reflectionRecordSemanticWork.recordId, id));
        const siblingBefore = await row(sibling);
        if (scenario === "no access at click")
          await tx
            .update(users)
            .set({ disabledAt: start })
            .where(eq(users.id, owner));
        const eligible = ![
          "active sibling",
          "unknown charge",
          "no access at click",
        ].includes(scenario);
        expect((await click()).queued).toBe(eligible ? 1 : 0);
        expect((await click()).queued).toBe(0);
        const audit = await tx
          .select()
          .from(reflectionSummaryRecoveries)
          .where(eq(reflectionSummaryRecoveries.recordId, target));
        expect(audit).toHaveLength(eligible ? 1 : 0);
        expect(await row(sibling)).toEqual(siblingBefore);
        if (eligible) {
          expect(audit[0]).toMatchObject({
            siblingId: sibling,
            siblingGeneration: 1,
            sourceGeneration: 1,
            usageEventId: charge!.id,
            authorizedBy: operator,
          });
          if (!targetRecord) throw new Error("missing replacement Record fixture");
          const record = targetRecord;
          const selection = { selectedRepresentation: "ordinary", migrationGeneration: 1 } as const;
          const searchProjections = new PostgresRecordSearchProjectionStore(handle);
          const bindingRef = `journal:namespace:${namespace}:ordinary:v1`;
          const workBinding = {
            readBindingRef: bindingRef,
            invocationAudience: { humanRefs: [owner], includesPublicBoundary: false },
          };
          let embeddingCalls = 0;
          const unexpected = async (): Promise<never> => { throw new Error("unexpected worker operation"); };
          const readiness = new DurableRecordSemanticReadiness({
            commitments,
            repository: { read: async () => ({ status: "available", record }) } as never,
            bindings: {
              resolveWork: async () => workBinding,
              resolve: async () => ({ status: "available", binding: {
                ...workBinding, roomAnchorRef: room,
                searchBindingRef: bindingRef, publicationBindingRef: bindingRef,
              } }),
            },
            eligibility: { check: async () => ({ status: "eligible" }) } as never,
            authorityProjections: new PostgresAuthorityProjectionStore(handle, selection),
            authorityReconciliation: { selection } as never,
            embedding: { embed: async () => { embeddingCalls++; return unexpected(); } },
            searchProjections,
          });
          const staged = await runDurableHierarchySleep({
            work: store,
            semantic: {
              ensureAuthority: readiness.ensureAuthority.bind(readiness),
              ensureSearchProjection: readiness.ensureSearchProjection.bind(readiness),
              resolveParentConflict: unexpected, resolveDependencyLoss: unexpected,
              loadOrganizerView: unexpected, invokeOrganizer: unexpected, applyProposal: unexpected,
            },
            stageAdmission: { maximumStage: "search_projection" },
            budget: { ...REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget, maxWorkItems: 2 },
          });
          expect(staged).toMatchObject({ checkpointed: 2, deferred: 0, usage: { modelCalls: 0 } });
          expect(embeddingCalls).toBe(0);
          expect(await searchProjections.readCurrent(target)).toMatchObject({ projectionGeneration: 1 });
          const c = await store.claimNext();
          if (c.status !== "claimed" || c.claim.stage !== "organization")
            throw Error("missing organizer");
          expect(c.claim.singleSummaryRecovery).toBe(audit[0]!.recoveryId);
          await store.bindAcceptedModelOperation([c.claim], async () => ({
            ...binding,
            inputCommitment: `hmac-sha256:${randomBytes(32).toString("base64url")}`,
          }));
          const edit = () =>
            tx
              .update(sessionMessages)
              .set({ content: "Source changed", editRevision: 1 })
              .where(eq(sessionMessages.id, messageId));
          if (scenario === "edit") await edit();
          if (scenario === "delete")
            await tx
              .delete(sessionMessages)
              .where(eq(sessionMessages.id, messageId));
          if (scenario === "disabled owner")
            await tx
              .update(users)
              .set({ disabledAt: now })
              .where(eq(users.id, owner));
          if (scenario === "changed sibling")
            await tx
              .update(reflectionRecords)
              .set({ lifecycle: "sunset", processingGeneration: 2 })
              .where(eq(reflectionRecords.recordId, sibling));
          let calls = 0;
          const deps = scenario === "changed prompt" ? [] : exposure;
          const lateLeaseChange = scenario === "lease expires during dispatch check"
            || scenario === "lease replaced during dispatch check";
          const leaseExpiresDuringFinalRead = scenario === "lease expires before final query returns";
          const leaseExpiresOnTransactionReturn = scenario === "lease expires as dispatch transaction returns";
          const send = async () => {
            const grant = await store.consumeManualProviderAttempt([c.claim], {
              dependencies: deps,
              wireKind: scenario === "repair" ? "repair" : "primary",
            });
            if (grant !== "consumed") return;
            if (scenario === "post-spend edit") await edit();
            if (lateLeaseChange) {
              afterFingerprint = async () => {
                const [spent] = await row(target);
                if (!spent?.leaseExpiresAt) throw new Error("missing spent claim");
                now = spent.leaseExpiresAt;
                if (scenario === "lease replaced during dispatch check") {
                  const next = await store.claimNext();
                  if (next.status !== "claimed") throw new Error("missing replacement lease");
                  expect(next.claim).toMatchObject({ recordRef: target, generation: c.claim.generation });
                  expect(next.claim.leaseToken).not.toBe(c.claim.leaseToken);
                }
              };
            }
            if (leaseExpiresDuringFinalRead || leaseExpiresOnTransactionReturn) {
              const [spent] = await row(target);
              if (!spent?.leaseExpiresAt) throw new Error("missing spent claim");
              const expiresAt = spent.leaseExpiresAt;
              const expire = () => { now = expiresAt; };
              if (leaseExpiresDuringFinalRead) afterClaimRead = expire;
              else afterDispatchTransaction = expire;
            }
            mutateAfterDispatchSnapshot = concurrentMutation;
            await store.assertSummaryDispatchCurrent(c.claim, deps);
            calls++;
          };
          if (scenario === "post-spend edit" || lateLeaseChange || leaseExpiresDuringFinalRead
            || leaseExpiresOnTransactionReturn || concurrentMutation)
            expect(await send().catch((error: unknown) => error))
              .toBeInstanceOf(DurableSleepOrganizationUnavailableError);
          else await send();
          await send();
          expect(calls).toBe(scenario === "success" ? 1 : 0);
          if (scenario === "success" || lateLeaseChange || leaseExpiresDuringFinalRead || leaseExpiresOnTransactionReturn)
            expect(finalClaimReads).toBe(1);
          if (concurrentMutation) {
            expect(await store.isClaimCurrent(c.claim)).toBe(true);
            if (roomMembershipChanged) {
              const [changed] = await db.select({ humans: rooms.humanActorIds }).from(rooms).where(eq(rooms.id, room));
              expect(changed?.humans).toEqual([]);
            } else if (disabledDuringDispatch !== undefined) {
              const [disabled] = await db.select({ disabledAt: users.disabledAt })
                .from(users).where(eq(users.id, disabledDuringDispatch));
              expect(disabled?.disabledAt).toEqual(now);
            } else {
              const [changed] = await db.select({ revision: sessionMessages.editRevision })
                .from(sessionMessages).where(eq(sessionMessages.id, messageId));
              expect(changed?.revision).toBe(scenario === "source edited during dispatch check" ? 1 : undefined);
            }
          }
          expect((await row(target))[0]!.manualRecoverySpentAt !== null).toBe(
            ["success", "post-spend edit"].includes(scenario) || lateLeaseChange || leaseExpiresDuringFinalRead
              || leaseExpiresOnTransactionReturn || concurrentMutation,
          );
        }
        expect(await row(sibling)).toEqual(siblingBefore);
        expect(
          await tx
            .select()
            .from(llmUsageEvents)
            .where(eq(llmUsageEvents.roomId, room)),
        ).toEqual([charge!]);
        throw rollback;
      }, { isolationLevel: concurrentMutation ? "repeatable read" : "read committed" })
      .catch((e: unknown) => e)
      .finally(async () => {
        if (committedMessage === undefined) return;
        await db.transaction(async tx => {
          await tx.update(reflectionRecords).set({disposition: "purged"}).where(inArray(reflectionRecords.recordId, recordIds));
          await tx.delete(sessionMessages).where(eq(sessionMessages.id, committedMessage));
          await tx.delete(sessions).where(eq(sessions.id, session));
          await tx.delete(rooms).where(eq(rooms.id, room));
          await tx.delete(actors).where(eq(actors.ownerId, owner));
          await tx.delete(namespaces).where(eq(namespaces.id, namespace));
          await tx.delete(users).where(inArray(users.id, [owner, operator]));
        });
      });
    expect(result).toBe(rollback);
  },
);

test("singleton dispatch locks the exact lease changed by a second connection", async () => {
  const now = new Date();
  const recordRef = randomUUID();
  const sibling = randomUUID();
  const claim: DurableSleepClaim = {
    logicalObjectRef: recordRef, recordRef, generation: 2, stage: "organization",
    changeReason: "scheduled_review", leaseToken: randomUUID(), singleSummaryRecovery: randomUUID(),
  };
  const binding = {
    version: 1, kind: "service", role: "memoryReflection", modelId: "openai:regression",
    inputCommitment: `hmac-sha256:${randomBytes(32).toString("base64url")}`,
  } as const;
  const chargeEvidence = {
    actualCostUsd: "0.000265", modelId: binding.modelId, operationId: reflectionModelOperationId(binding, "primary"),
    provider: "openai", providerRequestId: randomUUID(), route: "openai", settledAtEpochSeconds: "1500000000",
  };
  const chargeFingerprint = createHash("sha256").update(JSON.stringify(Object.entries(chargeEvidence)
    .sort(([left], [right]) => left.localeCompare(right)))).digest("hex");
  const sourceFingerprint = "ab".repeat(32);
  const usageEventId = randomUUID();
  const authorizer = randomUUID();
  const replacementToken = randomUUID();
  const schema = "reflection_lease_test_" + randomUUID().replaceAll("-", "");
  const connection = createPostgresJsCanonicalBridgeConnection(db);
  const inFixture = <Result>(
    use: (tx: PostgresJsCanonicalTransaction, executor: PostgresJsBridgeExecutor) => Promise<Result>,
    options?: Readonly<{ isolationLevel: PostgresJsBridgeIsolationLevel }>,
  ) => connection.transaction(async (tx, executor) => {
    await tx.execute(sql`SET LOCAL search_path TO ${sql.identifier(schema)}, public`);
    return use(tx, executor);
  }, options);
  let leaseReadConflict: unknown;
  await db.execute(sql`CREATE SCHEMA ${sql.identifier(schema)}`);
  try {
    await inFixture(async tx => {
      // The two sessions share disposable copies of the tables used by the locking query.
      for (const table of ["users", "reflection_records", "reflection_record_semantic_work", "reflection_record_fresh_assessments"]) {
        await tx.execute(sql`CREATE TABLE ${sql.identifier(schema)}.${sql.identifier(table)}
          (LIKE public.${sql.identifier(table)} INCLUDING DEFAULTS)`);
      }
      await tx.insert(users).values({ id: authorizer, email: authorizer + "@integration.test", name: "Test operator" });
      await tx.insert(reflectionRecords).values({
        recordId: recordRef, lifecycle: "current", structuralHeight: 1, producerPolicyVersion: "test", processingGeneration: 1,
      });
      await tx.insert(reflectionRecordSemanticWork).values({
        recordId: recordRef, state: "claimed", stage: claim.stage, changeReason: claim.changeReason,
        dueSince: now, generation: claim.generation, claimGeneration: claim.generation,
        leaseToken: claim.leaseToken, leaseExpiresAt: new Date(+now + 60_000),
      });
    });
    const handle = await verifyRecordProductPostgresHandle({
      query: <Row extends RecordProductPostgresRow>(statement: string, parameters?: readonly RecordProductPostgresScalar[]) =>
        inFixture((_tx, executor) => executor.query<Row>(statement, parameters)),
      transaction: (use, options) => inFixture((_tx, tx) => use({
        async query<Row extends RecordProductPostgresRow>(
          statement: string, parameters?: readonly RecordProductPostgresScalar[],
        ): Promise<readonly Row[]> {
          // The full fixture covers real authorization and paid history. Supply
          // a validated grant here so both connections can share an erasable work row.
          if (statement.includes("FROM reflection_summary_recoveries a")) {
            const [prior] = await tx.query<{ lease_token: string }>(
              "SELECT lease_token FROM reflection_record_semantic_work WHERE record_id = $1", [recordRef]);
            expect(prior?.lease_token).toBe(claim.leaseToken);
            return [{
              record_id: recordRef, sibling_id: sibling, original: JSON.stringify(binding),
              usage_event_id: usageEventId, charge_fingerprint: chargeFingerprint,
              observed_through: now, source_fingerprint: sourceFingerprint, authorized_by: authorizer, current_grant: true,
            }] as unknown as Row[];
          }
          if (statement.includes("FROM reflection_record_publications")) return [];
          if (statement.includes("FROM llm_usage_events")) return [{
            id: usageEventId, room_id: randomUUID(), safe: true,
            operation_id: chargeEvidence.operationId, provider: chargeEvidence.provider, route: chargeEvidence.route,
            request_id: chargeEvidence.providerRequestId, model: chargeEvidence.modelId,
            actual_cost: chargeEvidence.actualCostUsd, settled_at: chargeEvidence.settledAtEpochSeconds,
          }] as unknown as Row[];
          try {
            return await tx.query<Row>(statement, parameters);
          } catch (error) {
            if (/for share of "reflection_record_semantic_work"/i.test(statement)) leaseReadConflict = error;
            throw error;
          }
        },
      }), options),
    });
    const store = new PostgresSemanticWorkStore({
      handle, commitments: createHmacRecordSemanticCommitmentPort(randomBytes(32)), clock: () => now,
      summaryRecoveryCheck: async () => {
        await inFixture(async writer => {
          await writer.execute(sql`SET LOCAL lock_timeout = '1s'`);
          const replaced = await writer.update(reflectionRecordSemanticWork).set({ leaseToken: replacementToken })
            .where(and(eq(reflectionRecordSemanticWork.recordId, recordRef),
              eq(reflectionRecordSemanticWork.leaseToken, claim.leaseToken)))
            .returning({ leaseToken: reflectionRecordSemanticWork.leaseToken });
          expect(replaced).toEqual([{ leaseToken: replacementToken }]);
        });
        return sourceFingerprint;
      },
    });
    const dispatch = await store.assertSummaryDispatchCurrent(claim, []).catch((error: unknown) => error);
    expect(dispatch).toBeInstanceOf(DurableSleepOrganizationUnavailableError);
    expect(leaseReadConflict).toMatchObject({ code: "40001" });
    expect(await store.isClaimCurrent({ ...claim, leaseToken: replacementToken })).toBe(true);
  } finally {
    await db.execute(sql`DROP SCHEMA ${sql.identifier(schema)} CASCADE`);
  }
});
