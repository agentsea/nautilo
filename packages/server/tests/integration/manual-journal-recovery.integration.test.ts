import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runWithUsageContext } from "@nautilo/agent";
import {
  actors,
  agents,
  and,
  beginServiceLlmAttempt,
  createDirectDb,
  ensureDatabase,
  getSharedDirectDb,
  eq,
  inArray,
  llmUsageEvents,
  messageDeletionReceipts,
  namespaces,
  queryStenographerAdminStatus,
  reflectionRecordPayloadRepresentationHeads,
  reflectionRecordPayloadRepresentations,
  reflectionRecordPublications,
  reflectionRecordSuccessors,
  reflectionRecords,
  roomEventRollups,
  roomEvents,
  roomJournalBatches,
  roomJournalModelRecoveries,
  roomJournalOwnerRetirements,
  roomJournalState,
  roomMembers,
  rooms,
  serverAdmission,
  sessionMessages,
  sessions,
  settleServiceLlmAttempt,
  sql,
  users,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import type {
  DurableModelExposureDependency,
  DurableRecordEnvelope,
} from "@nautilo/reflection/durable";
import {
  encodeDurableRecordEnvelope,
  readOrdinaryStenographerExtractionHistory,
  readOrdinaryStenographerPromptHistory,
  stenographerJournalEventObservationFingerprint,
  type PersonalMemoryEvidence,
} from "@nautilo/reflection-bridge/server";
import {
  deleteMessageHardInTx,
  editCanonicalTranscriptMessageInTx,
  findRoomByNamespaceIdWith,
  getRoomWithAccessWith,
} from "@nautilo/trust";
import { createSubthreadRoom } from "../../../trust/src/queries";
import {
  buildTranscriptContext,
  candidateRoomIds,
  defaultBuildTranscriptContextDeps,
  compactionCandidateRooms,
  compactionModelExposureDependencies,
  createOrdinaryStenographerIntentAdapter,
  createNativeStenographerExtractionPublisher,
  createRecordProductPostgresConnection,
  extractionModelExposureDependencies,
  failCompaction,
  failExtraction,
  historicalCandidateRoomIds,
  REFLECTION_SEMANTIC_RUNTIME_POLICY_V1,
  reflectionMessageSourceFingerprint,
  publishCompaction,
  runCompactionModel,
  runExtractionModel,
  resolveCurrentOrdinaryExtractionCoordinates,
  resolveCurrentOrdinaryCompactionCoordinates,
  tryClaimCompactionRoom,
  tryClaimRoom,
  type CompactionClaim,
  type ExtractionClaim,
} from "@nautilo/runtime";
import { createStenographerMemoryFunding } from "../../src/lib/stenographer-memory-funding";
import { personalMemoryOperationInputCommitment } from "../../src/lib/personal-memory-operation";
import {
  classifyCurrentJournalRecoveryInputs,
  createPersonalMemoryEvidencePort,
  readCurrentOrdinaryMemoryEvidenceRecordWith,
  readRetiredJournalMemoryEvidenceRecordWith,
} from "../../src/lib/personal-memory-evidence-port";
import { retireDisabledOwnerJournalWindows } from "../../src/lib/disabled-owner-journal-retirement";
import { StaleOwnerRetirementPreview } from "../../src/lib/disabled-owner-review-retirement";
import { requestManualJournalRecovery } from "../../src/lib/request-manual-journal-recovery";

type Db = ReturnType<typeof createDirectDb>;
type Fixture = Readonly<{
  userId: string;
  userActorId: string;
  agentId: string;
  agentActorId: string;
  namespaceId: string;
  roomId: string;
  sessionId: string;
  messageId: number;
  recordIds: string[];
}>;

let db: Db;
const fixtures: Fixture[] = [];
const TEST_EXTRACTOR_VERSION = "journal-recovery-fixture-v1";
const BASE = new Date(Date.now() - 4 * 60_000);
const MODEL = "fixture:journal-service";
const RECOVERY_MODEL = "fixture:journal-recovery-service";
const COMMITMENT_KEY = new Uint8Array(32).fill(29);
const LEGACY_OVERSIZED_EVIDENCE =
  `legacy oversized extraction boundary ${"x".repeat(16_000)}`;

beforeAll(async () => {
  bootstrapTestDbInstance();
  await ensureDatabase();
  db = createDirectDb(4);
});

afterAll(async () => {
  for (const fixture of fixtures.reverse()) {
    await db.delete(llmUsageEvents).where(eq(llmUsageEvents.roomId, fixture.roomId));
    await db.delete(sessionMessages).where(eq(sessionMessages.sessionId, fixture.sessionId));
    await db.delete(sessions).where(eq(sessions.id, fixture.sessionId));
    await db.delete(roomMembers).where(eq(roomMembers.roomId, fixture.roomId));
    await db.delete(rooms).where(eq(rooms.id, fixture.roomId));
    if (fixture.recordIds.length > 0) {
      // Publication receipts are immutable. Retire their Records through the
      // supported purge disposition, then remove only mutable payload state.
      await db.update(reflectionRecords).set({ disposition: "purged" }).where(inArray(
        reflectionRecords.recordId,
        fixture.recordIds,
      ));
      await db.delete(reflectionRecordPayloadRepresentationHeads).where(inArray(
        reflectionRecordPayloadRepresentationHeads.recordId,
        fixture.recordIds,
      ));
      await db.delete(reflectionRecordPayloadRepresentations).where(inArray(
        reflectionRecordPayloadRepresentations.recordId,
        fixture.recordIds,
      ));
    }
    await db.delete(namespaces).where(eq(namespaces.id, fixture.namespaceId));
    await db.delete(actors).where(eq(actors.id, fixture.agentActorId));
    await db.delete(agents).where(eq(agents.id, fixture.agentId));
    await db.delete(actors).where(eq(actors.id, fixture.userActorId));
    await db.delete(serverAdmission).where(eq(serverAdmission.userId, fixture.userId));
    await db.delete(users).where(eq(users.id, fixture.userId));
  }
  await db?.end();
}, 30_000);

async function fixture(label: string): Promise<Fixture> {
  const id = randomUUID();
  const [user] = await db.insert(users).values({
    name: `Journal recovery ${label}`,
    email: `journal-recovery-${id}@integration.test`,
  }).returning({ id: users.id });
  await db.insert(serverAdmission).values({ userId: user!.id, admitted: true });
  const [human] = await db.insert(actors).values({
    ownerId: user!.id, displayName: "Journal recovery operator", kind: "user",
  }).returning({ id: actors.id });
  const [agent] = await db.insert(agents).values({
    handle: `journal-recovery-${id}`,
  }).returning({ id: agents.id });
  const [agentActor] = await db.insert(actors).values({
    ownerId: user!.id, displayName: "Journal recovery Agent", kind: "agent",
    agentId: agent!.id,
  }).returning({ id: actors.id });
  const [namespace] = await db.insert(namespaces).values({
    scope: "private", label: `journal-recovery-${id}`,
  }).returning({ id: namespaces.id });
  const roomId = randomUUID();
  await db.insert(rooms).values({
    id: roomId, ownerId: user!.id, type: "private", label,
    graphThreadId: `room:${roomId}`, namespaceId: namespace!.id,
    humanActorIds: [human!.id], createdBy: human!.id,
  });
  await db.insert(roomMembers).values([
    { roomId, actorId: human!.id, roomRole: "admin", joinedAt: BASE },
    { roomId, actorId: agentActor!.id, roomRole: "member", joinedAt: BASE },
  ]);
  // Direct fixture inserts bypass the canonical membership reconciler. Restore
  // its single-Human audience projection after the membership trigger runs.
  await db.update(rooms).set({ humanActorIds: [human!.id] })
    .where(eq(rooms.id, roomId));
  const [session] = await db.insert(sessions).values({
    threadId: `journal-recovery:${id}`, ownerId: user!.id, personaId: "owner",
    agentId: agent!.id, roomId, channel: "electron",
  }).returning({ id: sessions.id });
  const [message] = await db.insert(sessionMessages).values({
    sessionId: session!.id, role: "user", content: "Synthetic Journal evidence",
    fingerprint: `fp:v1:human:${id}`, createdAt: new Date(BASE.getTime() + 1_000),
  }).returning({ id: sessionMessages.id });
  await db.insert(roomJournalState).values({
    roomId, extractorVersion: TEST_EXTRACTOR_VERSION, historicalBackfillStatus: "not_needed",
    createdAt: BASE, updatedAt: BASE,
  });
  const value = {
    userId: user!.id, userActorId: human!.id, agentId: agent!.id,
    agentActorId: agentActor!.id, namespaceId: namespace!.id,
    roomId, sessionId: session!.id, messageId: message!.id, recordIds: [],
  };
  fixtures.push(value);
  return value;
}

async function addLegacyOversizedExtractionRange(
  f: Fixture,
): Promise<Readonly<{
  messageIds: readonly number[];
  oversizedMessageIds: readonly number[];
}>> {
  const additional = await db.insert(sessionMessages).values([
    ...Array.from({ length: 335 }, (_, index) => ({
      sessionId: f.sessionId,
      role: "assistant" as const,
      content: `legacy optional assistant evidence ${index + 1} ${"s".repeat(70)}`,
      createdAt: new Date(BASE.getTime() + 3_000 + index),
    })),
    ...Array.from({ length: 31 }, (_, index) => ({
      sessionId: f.sessionId,
      role: "user" as const,
      content: `legacy current user evidence ${index + 1} ${"s".repeat(70)}`,
      fingerprint: `fp:v1:human:${randomUUID()}`,
      createdAt: new Date(BASE.getTime() + 4_000 + index),
    })),
  ]).returning({ id: sessionMessages.id });
  const messageIds = [f.messageId, ...additional.map((message) => message.id)];
  const oversizedMessageIds = [
    f.messageId,
    ...additional.slice(335, 341).map((message) => message.id),
  ];
  expect(messageIds).toHaveLength(367);
  expect(oversizedMessageIds).toHaveLength(7);
  return { messageIds, oversizedMessageIds };
}

function legacyOversizedExtractionClaim(
  claim: ExtractionClaim,
  oversizedMessageIds: readonly number[],
): ExtractionClaim {
  const oversized = new Set(oversizedMessageIds);
  return {
    ...claim,
    plan: {
      ...claim.plan,
      sourceRows: claim.plan.sourceRows.map((row) =>
        oversized.has(row.id)
          ? { ...row, text: LEGACY_OVERSIZED_EVIDENCE }
          : row
      ),
    },
    sourceRows: claim.sourceRows.map((row) =>
      oversized.has(row.id)
        ? { ...row, text: LEGACY_OVERSIZED_EVIDENCE }
        : row
    ),
  };
}

async function claimLegacyWholeExtractionRange(
  f: Fixture,
  messageIds: readonly number[],
  now: Date,
): Promise<ExtractionClaim | null> {
  const [session] = await db.select({
    messageSourceRevision: sessions.messageSourceRevision,
  }).from(sessions).where(eq(sessions.id, f.sessionId));
  if (!session) throw new Error("expected legacy fixture session");
  const sourceAuthorityToken = createHash("md5")
    .update(`${f.sessionId}:${session.messageSourceRevision}|`)
    .digest("hex");
  const through = messageIds.at(-1)!;
  return tryClaimRoom(
    db,
    f.roomId,
    now,
    120_000,
    "live",
    async () => ({
      ready: true,
      checkpoint: {
        cursorMessageId: 0,
        upperBoundMessageId: through,
        scannedThroughMessageId: through,
        totalMessageCount: messageIds.length,
        conversationalMessageCount: 32,
        newestEligibleSourceAt: now.toISOString(),
        completedThroughMessageId: through,
        sourceAuthorityToken,
      },
    }),
  );
}

type FundingOptions = Readonly<{
  afterOuterCheck?: () => Promise<void>;
  dispatchSequence?: (dispatch: () => Promise<string>) => Promise<string>;
  observeCurrentEvidence?: (evidence: PersonalMemoryEvidence) => void;
  budget?: Readonly<{
    maxVisitedRecords: number;
    maxTraversalWork: number;
  }>;
}>;

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function classifyTransactionalJournalInputs(
  tx: Transaction,
  dependencies: readonly DurableModelExposureDependency[],
  roomId: string,
  budget: Readonly<{ maxVisitedRecords: number; maxTraversalWork: number }>,
) {
  return classifyCurrentJournalRecoveryInputs({
    dependencies,
    budget,
    ports: createPersonalMemoryEvidencePort({
      db: tx,
      selected: () => ({
        selectedRepresentation: "ordinary",
        migrationGeneration: 1,
      }),
      fingerprintProfileSoul: (profile) => [
        profile.agentId,
        profile.profileId,
        profile.userId,
        profile.soulRevision,
        profile.soulFile,
      ].join(":"),
      readRecord: (dependency) =>
        readCurrentOrdinaryMemoryEvidenceRecordWith(tx, dependency),
      roomQueries: {
        findRoomByNamespaceId: (namespaceId) =>
          findRoomByNamespaceIdWith(tx, namespaceId),
        getRoomWithAccess: (targetRoomId) =>
          getRoomWithAccessWith(tx, targetRoomId),
      },
    }),
    readRetiredJournalPredecessor: (dependency) =>
      readRetiredJournalMemoryEvidenceRecordWith(tx, dependency, roomId),
  });
}

function funding(
  createInvoker: () => (prompt: string) => Promise<string>,
  humanId: string,
  fundingOptions: FundingOptions = {},
) {
  const budget = fundingOptions.budget
    ?? { maxVisitedRecords: 256, maxTraversalWork: 1_024 };
  return createStenographerMemoryFunding({
    db,
    ports: {
      readRecord: (dependency) => Promise.resolve({
        recordRef: dependency.recordRef,
        lifecycle: "current",
        structuralHeight: 0,
        processingGeneration: dependency.observedProcessingGeneration,
        semantic: {
          observedContentFingerprint: `fixture:${dependency.recordRef}`,
          posture: "derived",
          statement: "Synthetic Journal evidence",
          sourceDependencies: [],
          anchors: [],
          childRecordRefs: [],
          producer: {
            producerRef: "stenographer",
            policyVersion: TEST_EXTRACTOR_VERSION,
          },
          terminalAuthorityLeafHandles: dependency.terminalAuthorityLeafHandles,
          modelExposureDependencies: [],
        },
      } satisfies DurableRecordEnvelope),
      readSource: () => Promise.resolve({
        status: "current", kind: "unknown",
        audienceHumanIds: [humanId], includesPublicBoundary: false,
      }),
      readAudience: () => Promise.resolve({
        humanIds: [humanId], includesPublicBoundary: false,
      }),
    },
    budget,
    commitmentKey: COMMITMENT_KEY,
    resolveServiceModel: () => MODEL,
    assertAvailable: () => Promise.resolve(),
    classifyCurrentInputs: async (tx, dependencies, roomId) => {
      const evidence = await classifyTransactionalJournalInputs(
        tx,
        dependencies,
        roomId,
        budget,
      );
      if (evidence !== null) fundingOptions.observeCurrentEvidence?.(evidence);
      return evidence;
    },
    createInvoker: options => {
      const invoke = createInvoker();
      return async (prompt, signal) => {
        signal?.throwIfAborted();
        await options.assertCurrent?.();
        await fundingOptions.afterOuterCheck?.();
        const dispatch = async () => {
          await options.beforeProviderDispatch?.(signal);
          return invoke(prompt);
        };
        return fundingOptions.dispatchSequence?.(dispatch) ?? dispatch();
      };
    },
  });
}

async function recordUnknownAttempt(input: Readonly<{
  roomId: string;
  callType: "room_stenographer" | "room_event_compaction";
  operationId: string;
  modelId: string;
  at: Date;
  fundingKind?: "personal" | "server" | "service" | null;
  payerHumanId?: string;
  settledActual?: boolean;
}>): Promise<void> {
  const fundingKind = input.fundingKind === undefined
    ? "service"
    : input.fundingKind;
  await db.insert(llmUsageEvents).values({
    roomId: input.roomId, callType: input.callType, provider: "fixture",
    model: input.modelId,
    providerRoute: fundingKind === null ? null : "fixture",
    fundingKind,
    payerHumanId: fundingKind === "personal" ? input.payerHumanId : null,
    credentialId: fundingKind === "personal" ? randomUUID() : null,
    credentialRevision: fundingKind === "personal" ? 1 : null,
    ...(fundingKind === null ? {} : {
      endpoint: "/v1/chat/completions",
      attemptOutcome: "succeeded" as const,
      ...(input.settledActual === true
        ? {
            costState: "actual" as const,
            actualCostUsd: "0.01",
            providerRequestId: `journal-recovery-${randomUUID()}`,
          }
        : {
            costState: "estimated" as const,
            estimatedCostUsd: "0.01",
          }),
    }),
    occurredAt: input.at,
    metadata: { operationId: input.operationId },
  });
}

async function recordAmbiguousWire(input: Readonly<{
  roomId: string;
  callType?: "room_event_compaction";
  operationId: string;
  modelId: string;
  at: Date;
}>): Promise<void> {
  await db.insert(llmUsageEvents).values({
    roomId: input.roomId,
    occurredAt: input.at,
    callType: input.callType ?? "room_stenographer",
    model: input.modelId,
    provider: "fixture",
    providerRoute: "fixture",
    fundingKind: "service",
    endpoint: "/v1/chat/completions",
    attemptOutcome: "unknown",
    costState: "unknown",
    metadata: { operationId: input.operationId },
  });
}

async function addNativeCompactionEvents(
  f: Fixture,
  sourceBatchId: string,
  startSequence: number,
  count: number,
  statementPadding = 520,
): Promise<void> {
  const recordIds = Array.from({ length: count }, () => randomUUID());
  f.recordIds.push(...recordIds);
  await db.transaction(async (tx) => {
    await tx.insert(reflectionRecords).values(recordIds.map(recordId => ({
      recordId,
      lifecycle: "current" as const,
      structuralHeight: 0,
      producerPolicyVersion: TEST_EXTRACTOR_VERSION,
      processingGeneration: 1,
      payloadVersion: 1,
      disposition: "available" as const,
      createdAt: BASE,
      updatedAt: BASE,
    })));
    await tx.insert(reflectionRecordPayloadRepresentations).values(
      recordIds.map((recordId, index) => ({
        recordId,
        representation: "ordinary" as const,
        representationGeneration: 1,
        payloadVersion: 1,
        plaintextPayloadBytes: encodeDurableRecordEnvelope(
          nativeJournalRecord(
            f,
            recordId,
            `Synthetic compaction fact ${startSequence + index} ${"x".repeat(statementPadding)}`,
          ),
        ),
        createdAt: BASE,
      })),
    );
    await tx.insert(reflectionRecordPayloadRepresentationHeads).values(
      recordIds.map(recordId => ({
        recordId,
        representation: "ordinary" as const,
        currentRepresentationGeneration: 1,
        updatedAt: BASE,
      })),
    );
    await tx.insert(reflectionRecordPublications).values(
      recordIds.map((recordId, index) => ({
        publicationId: `manual-journal-recovery:${randomUUID()}`,
        recordId,
        representation: "ordinary" as const,
        representationGeneration: 1,
        requestCommitment: new Uint8Array(32).fill((startSequence + index) % 255 || 1),
        publicationBindingRef: `manual-journal-recovery:${randomUUID()}`,
        state: "complete" as const,
        productAttachedAt: BASE,
        completedAt: BASE,
        createdAt: BASE,
        updatedAt: BASE,
      })),
    );
    await tx.execute(sql`
      SELECT set_config('nautilo.stenographer_writer_version', '2', true)
    `);
    await tx.insert(roomEvents).values(recordIds.map((recordId, index) => ({
      id: recordId,
      roomId: f.roomId,
      sequence: startSequence + index,
      kind: "fact" as const,
      statement: null,
      status: "active" as const,
      sourceMessageIds: [f.messageId],
      sourceBatchId,
      batchLocalOrdinal: startSequence + index - 1,
      extractorVersion: TEST_EXTRACTOR_VERSION,
      projectionKind: "native" as const,
      recordId,
      nativeAttachedAt: BASE,
      createdAt: BASE,
    })));
  });
}

function nativeJournalRecord(
  f: Fixture,
  recordId: string,
  statement: string,
  modelExposureDependencies: readonly DurableModelExposureDependency[] = [],
): DurableRecordEnvelope {
  return {
    recordRef: recordId,
    lifecycle: "current",
    structuralHeight: 0,
    processingGeneration: 1,
    semantic: {
      posture: "derived",
      observedContentFingerprint: `fixture:${recordId}`,
      statement,
      sourceOwnedKind: "journal_event:fact",
      observedLogicalObjectRef: recordId,
      observedRevision: "1",
      sourceDependencies: [{
        sourceKind: "message", logicalSourceRef: `message:${f.messageId}`,
        observedRevision: "0",
        observedContentFingerprint: reflectionMessageSourceFingerprint({
          id: f.messageId, editRevision: 0, content: "Synthetic Journal evidence",
        }),
        terminalAuthorityLeafHandle: f.namespaceId, authorityBearing: true,
      }],
      anchors: [{ kind: "room", role: "origin", anchorRef: f.roomId }],
      childRecordRefs: [],
      producer: {
        producerRef: "stenographer",
        policyVersion: TEST_EXTRACTOR_VERSION,
      },
      terminalAuthorityLeafHandles: [f.namespaceId],
      modelExposureDependencies,
    },
  };
}

async function rewriteNativeRecordRepresentation(
  f: Fixture,
  recordId: string,
  statement: string,
  now: Date,
  exposure?: readonly DurableModelExposureDependency[],
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(reflectionRecordPayloadRepresentations).values({
      recordId,
      representation: "ordinary",
      representationGeneration: 2,
      payloadVersion: 1,
      plaintextPayloadBytes: encodeDurableRecordEnvelope(
        nativeJournalRecord(f, recordId, statement, exposure),
      ),
      createdAt: now,
    });
    await tx.insert(reflectionRecordPublications).values({
      publicationId: `manual-journal-recovery:${randomUUID()}`,
      recordId,
      representation: "ordinary",
      representationGeneration: 2,
      requestCommitment: new Uint8Array(32).fill(31),
      publicationBindingRef: `manual-journal-recovery:${randomUUID()}`,
      state: "complete",
      productAttachedAt: now,
      completedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    await tx.update(reflectionRecordPayloadRepresentationHeads).set({
      currentRepresentationGeneration: 2,
      updatedAt: now,
    }).where(and(
      eq(reflectionRecordPayloadRepresentationHeads.recordId, recordId),
      eq(reflectionRecordPayloadRepresentationHeads.representation, "ordinary"),
    ));
  });
}

async function authorizeExtractionRecovery(
  f: Fixture,
): Promise<{ claim: ExtractionClaim; authorizedAt: Date }> {
  const claimedAt = new Date(Date.now() - 20_000);
  const original = await tryClaimRoom(db, f.roomId, claimedAt);
  if (!original) throw new Error("expected original extraction claim");
  await funding(() => async () => "unused", f.userId)
    .admitExtractionModel(original, extractionModelExposureDependencies(original));
  const failedAt = new Date(claimedAt.getTime() + 1_000);
  await recordUnknownAttempt({
    roomId: f.roomId,
    callType: "room_stenographer",
    operationId: original.batchId,
    modelId: MODEL,
    at: failedAt,
  });
  await failExtraction({
    claim: original,
    errorCode: "provider_outcome_unknown",
    modelId: MODEL,
    db,
    now: failedAt,
  });
  const authorizedAt = new Date(failedAt.getTime() + 1_000);
  const queued = await requestManualJournalRecovery({
    db,
    now: authorizedAt,
    observedThrough: failedAt,
    authorizedBy: f.userId,
    modelId: RECOVERY_MODEL,
  });
  expect(queued.queued).toBeGreaterThanOrEqual(1);
  expect(queued.held).toBe(0);
  const claim = await tryClaimRoom(
    db,
    f.roomId,
    new Date(authorizedAt.getTime() + 1_000),
  );
  if (!claim?.manualModelRecoveryId) {
    throw new Error("expected manual extraction recovery claim");
  }
  return { claim, authorizedAt };
}

type FreshExtractionConsentOptions = Readonly<{
  prepare?: (f: Fixture) => Promise<void>;
  admitsFreshServiceInputs?: NonNullable<
    Parameters<typeof requestManualJournalRecovery>[0]["admitsFreshServiceInputs"]
  >;
}>;

async function authorizeFreshExtractionConsent(
  label: string,
  options: FreshExtractionConsentOptions = {},
) {
  const f = await fixture(`fresh-extraction-${label}`);
  await options.prepare?.(f);
  const claimedAt = new Date(Date.now() - 60_000);
  const original = await tryClaimRoom(db, f.roomId, claimedAt)
    ?? await tryClaimRoom(
      db,
      f.roomId,
      new Date(claimedAt.getTime() + 1),
    );
  if (!original) throw new Error("expected original fresh extraction claim");
  const dependencies = extractionModelExposureDependencies(original);
  if (!dependencies?.length) {
    throw new Error("expected exact fresh extraction dependencies");
  }
  const failedAt = new Date(claimedAt.getTime() + 1_000);
  const oldInputCommitment = personalMemoryOperationInputCommitment({
    commitmentKey: COMMITMENT_KEY,
    operationKey: original.batchId,
    role: "memorySummarization",
    dependencies: undefined,
  });
  await db.update(roomJournalBatches).set({
    status: "failed",
    errorCode: "input_evidence_changed",
    modelId: MODEL,
    acceptedModelBinding: {
      version: 1,
      kind: "service",
      role: "memorySummarization",
      modelId: MODEL,
      inputCommitment: oldInputCommitment,
    },
    startedAt: claimedAt,
    lastErrorAt: failedAt,
    lastErrorAttempt: original.attemptCount,
    lastErrorModelId: MODEL,
  }).where(eq(roomJournalBatches.id, original.batchId));
  await db.update(roomJournalState).set({
    leaseToken: null,
    leaseExpiresAt: null,
    extractionFailureCount: 1,
    extractionRetryAfter: null,
    lastExtractionErrorCode: "input_evidence_changed",
    lastExtractionErrorAt: failedAt,
  }).where(eq(roomJournalState.roomId, f.roomId));

  const authorizedAt = new Date(failedAt.getTime() + 1_000);
  const request: Parameters<typeof requestManualJournalRecovery>[0] = {
    db,
    now: authorizedAt,
    observedThrough: authorizedAt,
    authorizedBy: f.userId,
    modelId: RECOVERY_MODEL,
    commitCurrentInputs: (operationKey, currentDependencies) =>
      personalMemoryOperationInputCommitment({
        commitmentKey: COMMITMENT_KEY,
        operationKey,
        role: "memorySummarization",
        dependencies: currentDependencies,
      }),
    admitsFreshServiceInputs: options.admitsFreshServiceInputs
      ?? (async (_tx, currentDependencies) => {
        expect(currentDependencies).toEqual(dependencies);
        return true;
      }),
  };
  expect(await requestManualJournalRecovery(request))
    .toEqual({ queued: 1, held: 0 });
  const [grant] = await db.select().from(roomJournalModelRecoveries).where(and(
    eq(roomJournalModelRecoveries.roomId, f.roomId),
    eq(roomJournalModelRecoveries.workKind, "extraction"),
  ));
  if (!grant?.authorizedInputDigest) {
    throw new Error("expected fresh extraction recovery grant");
  }
  expect(grant).toMatchObject({
    workId: original.batchId,
    freshServiceInputs: true,
    spentAt: null,
    sourceChangedAt: null,
  });
  expect(grant.authorizedInputDigest).toMatch(/^[0-9a-f]{64}$/);
  return { f, original, dependencies, failedAt, authorizedAt, request, grant };
}

async function neutralizeSyntheticFreshExtractionHold(
  roomId: string,
  batchId: string,
): Promise<void> {
  await db.update(roomJournalBatches).set({
    errorCode: "input_authority_unavailable",
  }).where(eq(roomJournalBatches.id, batchId));
  await db.update(roomJournalState).set({
    lastExtractionErrorCode: "input_authority_unavailable",
  }).where(eq(roomJournalState.roomId, roomId));
}

async function authorizeCompactionRecovery(
  f: Fixture,
): Promise<{ claim: CompactionClaim; authorizedAt: Date }> {
  const [sourceBatch] = await db.insert(roomJournalBatches).values({
    roomId: f.roomId,
    fromMessageIdExclusive: 0,
    throughMessageIdInclusive: f.messageId,
    extractorVersion: TEST_EXTRACTOR_VERSION,
    observationPublicationVersion: 2,
    status: "completed",
    attemptCount: 1,
    operationCount: 0,
    completedAt: BASE,
    createdAt: BASE,
  }).returning({ id: roomJournalBatches.id });
  await addNativeCompactionEvents(f, sourceBatch!.id, 1, 80);
  const claimedAt = new Date(Date.now() - 20_000);
  await db.update(roomJournalState).set({ compactionDueAt: claimedAt })
    .where(eq(roomJournalState.roomId, f.roomId));
  const original = await tryClaimCompactionRoom(db, f.roomId, claimedAt);
  if (!original) throw new Error("expected original compaction claim");
  await funding(() => async () => "unused", f.userId)
    .admitCompactionModel(original, compactionModelExposureDependencies(original));
  const failedAt = new Date(claimedAt.getTime() + 1_000);
  await recordUnknownAttempt({
    roomId: f.roomId,
    callType: "room_event_compaction",
    operationId: original.modelOperationId,
    modelId: MODEL,
    at: failedAt,
  });
  await failCompaction({
    claim: original,
    errorCode: "provider_outcome_unknown",
    modelId: MODEL,
    db,
    now: failedAt,
  });
  const authorizedAt = new Date(failedAt.getTime() + 1_000);
  expect(await requestManualJournalRecovery({
    db,
    now: authorizedAt,
    observedThrough: failedAt,
    authorizedBy: f.userId,
    modelId: RECOVERY_MODEL,
  })).toEqual({ queued: 1, held: 0 });
  const claim = await tryClaimCompactionRoom(
    db,
    f.roomId,
    new Date(authorizedAt.getTime() + 1_000),
  );
  if (!claim?.manualModelRecoveryId) {
    throw new Error("expected manual compaction recovery claim");
  }
  return { claim, authorizedAt };
}

describe("manual Journal recovery on PostgreSQL", () => {
  test("renders an ordinary subthread's saved Journal without borrowing its parent's or sibling's history", async () => {
    const parent = await fixture("foreground-subthread-journal");
    const [secondAnchor] = await db.insert(sessionMessages).values({
      sessionId: parent.sessionId, role: "user", content: "Sibling anchor",
      fingerprint: `fp:v1:human:${randomUUID()}`, createdAt: BASE,
    }).returning({ id: sessionMessages.id });
    const makeSubthread = (anchorMessageId: number) => createSubthreadRoom({
      parentRoomId: parent.roomId, requesterActorId: parent.userActorId, anchorMessageId,
    });
    const subthreads: string[] = [];
    try {
      const { subthreadRoomId: child } = await makeSubthread(parent.messageId);
      subthreads.push(child);
      const { subthreadRoomId: sibling } = await makeSubthread(secondAnchor!.id);
      subthreads.push(sibling);
      const seedRollup = async (roomId: string, content: string) => {
        let messageId = parent.messageId;
        if (roomId !== parent.roomId) {
          const [session] = await db.insert(sessions).values({
            threadId: `foreground-journal:${roomId}`, ownerId: parent.userId, personaId: "owner",
            agentId: parent.agentId, roomId, channel: "electron",
          }).returning({ id: sessions.id });
          const [message] = await db.insert(sessionMessages).values({
            sessionId: session!.id, role: "user", content: "Synthetic input",
            fingerprint: `fp:v1:human:${randomUUID()}`, createdAt: BASE,
          }).returning({ id: sessionMessages.id });
          messageId = message!.id;
        }
        const [batch] = await db.insert(roomJournalBatches).values({
          roomId, lane: "historical", fromMessageIdExclusive: 0, throughMessageIdInclusive: messageId,
          extractorVersion: TEST_EXTRACTOR_VERSION, observationPublicationVersion: 2,
          status: "completed", completedAt: BASE,
        }).returning({ id: roomJournalBatches.id });
        await addNativeCompactionEvents({ ...parent, roomId, messageId }, batch!.id, 1, 1);
        const eventId = parent.recordIds.at(-1)!;
        const statement = "Earlier event";
        await db.transaction(async tx => {
          await tx.execute(sql`select set_config('nautilo.stenographer_writer_version','2',true)`);
          // Reconstruct the legacy input that an existing rollup can still reference.
          await tx.update(roomEvents).set({
            projectionKind: "legacy", recordId: null, nativeAttachedAt: null, statement,
          }).where(eq(roomEvents.id, eventId));
        });
        const input: DurableModelExposureDependency = {
          kind: "source", sourceKind: "journal_event", logicalSourceRef: `journal-event:${eventId}`,
          observedRevision: "sequence:1:status:active", terminalAuthorityLeafHandle: parent.namespaceId,
          observedContentFingerprint: stenographerJournalEventObservationFingerprint({
            eventId, sequence: 1, kind: "fact", statement, status: "active",
          }),
        };
        await db.insert(roomEventRollups).values({
          roomId, throughEventSequence: 1, content, modelExposureDependencies: [input],
          sourceEventCount: 1, modelId: MODEL, compactorVersion: TEST_EXTRACTOR_VERSION, createdAt: BASE,
        });
        return input;
      };
      const childInput = await seedRollup(child, "Decision from the child Journal");
      await seedRollup(sibling, "Decision from the sibling Journal");
      await seedRollup(parent.roomId, "Decision from the parent Journal");
      const evidence = createPersonalMemoryEvidencePort({
        db, selected: () => ({ selectedRepresentation: "ordinary", migrationGeneration: 1 }),
        fingerprintProfileSoul: () => { throw new Error("Unexpected profile source"); },
        readRecord: async () => null,
      });
      const deps = defaultBuildTranscriptContextDeps(db);
      const messages = await buildTranscriptContext({
        scope: { kind: "room", roomId: child, ownerId: parent.userId,
          subthread: { parentRoomId: parent.roomId, anchorMessageId: parent.messageId } },
        recordContext: {
          representation: "ordinary",
          select: async () => { throw new Error("Unexpected passive recall"); },
          readOrdinaryJournalSource: (source) => evidence.readForegroundJournalSource(child, source),
        },
      }, deps);
      const rendered = messages.map(message =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      ).join("\n");
      expect(rendered).toContain("Decision from the child Journal");
      expect(rendered).not.toContain("Decision from the sibling Journal");
      expect(rendered).not.toContain("Decision from the parent Journal");
      expect(await evidence.readForegroundJournalSource(parent.roomId, childInput)).toBeNull();
      expect(await evidence.readForegroundJournalSource(sibling, childInput)).toBeNull();
      const siblingJournal = await deps.readRoomJournal!({
        kind: "room", roomId: sibling, ownerId: parent.userId,
      });
      const siblingSource = siblingJournal.rollup?.modelExposureDependency;
      if (siblingSource?.kind !== "source") throw new Error("Missing sibling observation");
      expect(await evidence.readForegroundJournalSource(child, siblingSource)).toBeNull();
    } finally {
      await db.delete(sessionMessages).where(inArray(sessionMessages.sessionId,
        db.select({ id: sessions.id }).from(sessions).where(inArray(sessions.roomId, subthreads))));
      await db.delete(sessions).where(inArray(sessions.roomId, subthreads));
      await db.delete(rooms).where(inArray(rooms.id, subthreads));
    }
  });

  test("isolates competing legacy successors even when only one disputed branch is selected", async () => {
    const f = await fixture("legacy-successor-fork");
    const [batch] = await db.insert(roomJournalBatches).values({
      roomId: f.roomId, lane: "historical", fromMessageIdExclusive: 0, throughMessageIdInclusive: f.messageId,
      extractorVersion: TEST_EXTRACTOR_VERSION, observationPublicationVersion: 2, status: "completed", completedAt: BASE,
    }).returning({ id: roomJournalBatches.id });
    await addNativeCompactionEvents(f, batch!.id, 1, 8);
    const [root, first, second, descendant, independent, nativeParent, nativeChild, challenger] =
      f.recordIds as [string, string, string, string, string, string, string, string];
    await db.transaction(async tx => {
      await tx.execute(sql`select set_config('nautilo.stenographer_writer_version','2',true)`);
      // Reconstruct historical legacy projections in this fixture even on a database
      // where a previous test has already activated the forward-only writer fence.
      await tx.update(roomEvents).set({
        projectionKind: "legacy", recordId: null, nativeAttachedAt: null, statement: "Legacy observation",
      }).where(inArray(roomEvents.id, [root, first, second, descendant, challenger]));
      await tx.update(roomEvents).set({ status: "superseded" }).where(eq(roomEvents.id, root));
      await tx.update(roomEvents).set({ supersedesEventId: root }).where(inArray(roomEvents.id, [first, second]));
      await tx.update(roomEvents).set({ status: "resolved" }).where(eq(roomEvents.id, first));
      await tx.update(roomEvents).set({ resolvesEventId: first }).where(eq(roomEvents.id, descendant));
      await tx.update(roomEvents).set({ status: "resolved" }).where(eq(roomEvents.id, nativeParent));
      await tx.update(roomEvents).set({ resolvesEventId: nativeParent }).where(inArray(roomEvents.id, [nativeChild, challenger]));
      await tx.update(reflectionRecords).set({ lifecycle: "resolved", processingGeneration: 2 })
        .where(eq(reflectionRecords.recordId, nativeParent));
      await tx.insert(reflectionRecordSuccessors).values({
        predecessorRecordId: nativeParent, successorRecordId: nativeChild, relation: "resolves",
      });
    });
    const history = await readOrdinaryStenographerExtractionHistory(createRecordProductPostgresConnection(db), {
      roomId: f.roomId,
    });
    expect(history.events.map(event => event.id)).toEqual([independent, nativeChild]);
    expect([...history.unavailableReasons]).toEqual([first, second, descendant, challenger].map(
      id => [id, "unverified_predecessor"],
    ));
    for (const id of [descendant, second, challenger]) {
      const narrowed = await readOrdinaryStenographerPromptHistory(db, f.roomId, 0, [id]);
      expect(narrowed.events).toHaveLength(0);
      expect(narrowed.unavailableReasons.get(id)).toBe("unverified_predecessor");
    }
    const native = await readOrdinaryStenographerPromptHistory(db, f.roomId, 0, [nativeChild]);
    expect(native.events.map(event => event.id)).toEqual([nativeChild]);
  });

  test.each(["unchanged", "changed"] as const)(
    "checks %s native Journal statements at publication after model dispatch",
    async scenario => {
      const f = await fixture(`journal-publication-witness-${scenario}`);
      const [contextBatch] = await db.insert(roomJournalBatches).values({
        roomId: f.roomId, fromMessageIdExclusive: 0, throughMessageIdInclusive: f.messageId,
        extractorVersion: TEST_EXTRACTOR_VERSION, lane: "historical", observationPublicationVersion: 2,
        status: "completed", completedAt: BASE,
      }).returning({ id: roomJournalBatches.id });
      await addNativeCompactionEvents(f, contextBatch!.id, 1, 80);
      await db.update(roomJournalState).set({ compactionDueAt: BASE }).where(eq(roomJournalState.roomId, f.roomId));
      const now = new Date();
      const extraction = await tryClaimRoom(db, f.roomId, now);
      const compaction = await tryClaimCompactionRoom(db, f.roomId, now);
      if (!extraction || !compaction) throw new Error("expected both Journal claims");
      const exposed = compaction.plan.protectedTail.at(-1)!;
      expect(extraction.visibleEvents.map(event => event.id)).toContain(exposed.id);
      const extractResult = await runExtractionModel({ claim: extraction, invoke: async prompt => {
        expect(prompt).toContain(exposed.statement);
        return '{"operations":[]}';
      } });
      const compactResult = await runCompactionModel({ claim: compaction, invoke: async prompt => {
        expect(prompt).toContain(exposed.statement);
        return '{"content":"The observations were reviewed."}';
      } });
      if (!extractResult.ok || !compactResult.ok
        || !extractResult.modelExposureDependencies || !compactResult.modelExposureDependencies) {
        throw new Error("expected complete synthetic model responses and exposure");
      }
      await funding(() => async () => "unused", f.userId)
        .admitCompactionModel(compaction, compactResult.modelExposureDependencies);
      await rewriteNativeRecordRepresentation(f, exposed.id,
        scenario === "changed" ? "Revised after the model answered" : exposed.statement, now);
      const publisher = await createNativeStenographerExtractionPublisher({
        db: getSharedDirectDb(), selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
        commitmentKey: COMMITMENT_KEY, semanticCommitmentKey: COMMITMENT_KEY,
      });
      const published = publisher.publishExtraction({
        claim: extraction, modelId: MODEL, now, operations: extractResult.output.operations,
        modelExposureDependencies: extractResult.modelExposureDependencies,
      });
      if (scenario === "changed") {
        expect(await published.catch((error: unknown) => error)).toMatchObject({
          message: "Stenographer prompt evidence changed before native publication",
        });
      } else {
        expect(await published).toEqual({ published: true, eventsWritten: 0 });
      }
      expect(await publishCompaction({
        db, claim: compaction, now, modelId: MODEL, content: compactResult.content,
        modelExposureDependencies: compactResult.modelExposureDependencies,
      })).toBe(scenario === "unchanged");
      const rollups = await db.select({ id: roomEventRollups.id }).from(roomEventRollups)
        .where(eq(roomEventRollups.roomId, f.roomId));
      expect(rollups).toHaveLength(scenario === "unchanged" ? 1 : 0);
    },
  );

  test.each(["superseded", "resolved"] as const)(
    "verifies a %s Journal predecessor only beneath a current prompt record",
    async (lifecycle) => {
      const f = await fixture(`nested-${lifecycle}`);
      const [sourceBatch] = await db.insert(roomJournalBatches).values({
        roomId: f.roomId,
        fromMessageIdExclusive: 0,
        throughMessageIdInclusive: f.messageId,
        extractorVersion: TEST_EXTRACTOR_VERSION,
        status: "completed",
        completedAt: BASE,
      }).returning({ id: roomJournalBatches.id });
      await addNativeCompactionEvents(f, sourceBatch!.id, 1, 3);
      const [root, predecessor, successor] = f.recordIds;
      const dependency = (recordRef: string) => ({
        kind: "record" as const,
        recordRef,
        observedProcessingGeneration: 1,
        terminalAuthorityLeafHandles: [f.namespaceId],
      });
      const prompt = dependency(root!);
      const ancestor = dependency(predecessor!);
      await rewriteNativeRecordRepresentation(f, root!, "current fact", BASE, [ancestor]);

      await db.transaction(async (tx) => {
        const classify = (
          dependencies: readonly DurableModelExposureDependency[],
          roomId = f.roomId,
        ) => classifyTransactionalJournalInputs(
          tx, dependencies, roomId, REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy,
        );
        expect(await classify([{ ...ancestor, observedProcessingGeneration: 2 }])).toBeNull();

        await tx.update(reflectionRecords).set({ lifecycle, processingGeneration: 2 })
          .where(eq(reflectionRecords.recordId, ancestor.recordRef));
        expect(await classify([prompt])).toBeNull();

        await tx.insert(reflectionRecordSuccessors).values({
          predecessorRecordId: ancestor.recordRef,
          successorRecordId: successor!,
          relation: lifecycle === "superseded" ? "supersedes" : "resolves",
        });
        expect(await classify([prompt])).toEqual({ kind: "service", reason: "incomplete" });
        expect(await classify([prompt], randomUUID())).toBeNull();
        expect(await classify([prompt, ancestor])).toBeNull();
      });
    },
  );

  test("reports active unknown provider outcomes until each journal lane recovers", async () => {
    const room = await fixture("Recovery dashboard");
    const currentHolds = async () => (await queryStenographerAdminStatus({
      now: BASE, since: BASE, until: BASE, includeRecovery: true,
    }, db)).unresolvedProviderOutcomes!;
    const baseline = await currentHolds();
    const roomState = eq(roomJournalState.roomId, room.roomId);
    await db.update(roomJournalState).set({
      lastExtractionErrorCode: "provider_outcome_unknown",
      lastExtractionErrorAt: BASE,
      extractionFailureCount: 1,
      lastCompactionErrorCode: "provider_outcome_unknown",
      lastCompactionErrorAt: BASE,
      compactionFailureCount: 1,
    }).where(roomState);
    expect(await currentHolds()).toBe(baseline + 2);
    await db.update(roomJournalState).set({ extractionFailureCount: 0 }).where(roomState);
    expect(await currentHolds()).toBe(baseline + 1);
    await db.update(roomJournalState).set({ compactionFailureCount: 0 }).where(roomState);
    expect(await currentHolds()).toBe(baseline);
  });

  test("rejects a disabled Human operator before assessing work", async () => {
    const f = await fixture("disabled-operator");
    await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, f.userId));
    let rejected: unknown;
    try {
      await requestManualJournalRecovery({
        db,
        now: new Date(),
        observedThrough: new Date(),
        authorizedBy: f.userId,
        modelId: RECOVERY_MODEL,
      });
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toBe("Journal recovery authorizer is unavailable");
  });

  test.each(["changed", "reverted"] as const)(
    "requires current payer admission for a nonempty service binding with %s prewire evidence",
    async (sourceState) => {
      const f = await fixture(`typed-service-input-drift-${sourceState}`);
      const otherAudience = await fixture(`typed-service-input-audience-${sourceState}`);
      await db.insert(roomMembers).values({
        roomId: f.roomId,
        actorId: otherAudience.userActorId,
        roomRole: "member",
        joinedAt: BASE,
      });
      await db.update(rooms).set({
        humanActorIds: [f.userActorId, otherAudience.userActorId],
      }).where(eq(rooms.id, f.roomId));
      const startedAt = new Date(Date.now() - 60_000);
      const original = await tryClaimRoom(db, f.roomId, startedAt);
      if (!original) throw new Error("expected original extraction claim");
      const originalDependencies = extractionModelExposureDependencies(original);
      if (!originalDependencies?.length) throw new Error("expected original extraction evidence");
      let providerCalls = 0;
      const fundingPorts = funding(() => async () => {
        providerCalls++;
        return "[]";
      }, f.userId);
      await fundingPorts.admitExtractionModel(original, originalDependencies);
      await failExtraction({
        db,
        claim: original,
        errorCode: "persistence",
        modelId: MODEL,
        now: startedAt,
      });

      const [contextBatch] = await db.insert(roomJournalBatches).values({
        roomId: f.roomId,
        fromMessageIdExclusive: 0,
        throughMessageIdInclusive: f.messageId,
        extractorVersion: TEST_EXTRACTOR_VERSION,
        lane: "historical",
        observationPublicationVersion: 2,
        status: "completed",
        attemptCount: 1,
        operationCount: 1,
        completedAt: BASE,
        createdAt: BASE,
      }).returning({ id: roomJournalBatches.id });
      await addNativeCompactionEvents(f, contextBatch!.id, 1, 1);
      const retryAt = new Date();
      const retry = await tryClaimRoom(db, f.roomId, retryAt);
      if (!retry) throw new Error("expected extraction retry");
      const currentDependencies = extractionModelExposureDependencies(retry);
      if (!currentDependencies?.length) throw new Error("expected revised extraction evidence");
      expect(currentDependencies).not.toEqual(originalDependencies);
      const adapter = createOrdinaryStenographerIntentAdapter({
        db,
        ...fundingPorts,
        now: () => retryAt,
        claimExtraction: async () => retry,
        publishExtraction: async () => {
          throw new Error("unapproved extraction must not publish");
        },
      });
      const prepared = await adapter.prepareExtraction({
        roomId: f.roomId,
        lane: "live",
        modelId: MODEL,
        now: retryAt,
        signal: new AbortController().signal,
      });
      expect(await prepared.publish({ revalidationToken: 1 }))
        .toMatchObject({ status: "failed" });
      expect(providerCalls).toBe(0);
      const [durable] = await db.select({
        errorCode: roomJournalBatches.errorCode,
        binding: roomJournalBatches.acceptedModelBinding,
      }).from(roomJournalBatches).where(eq(roomJournalBatches.id, retry.batchId));
      expect(durable).toMatchObject({
        errorCode: "input_evidence_changed",
        binding: { kind: "service" },
      });

      if (sourceState === "reverted") {
        await db.transaction(async tx => {
          await tx.execute(sql`SELECT set_config('nautilo.stenographer_writer_version', '2', true)`);
          await tx.update(roomEvents).set({ status: "superseded" })
            .where(eq(roomEvents.id, f.recordIds[0]!));
        });
      }
      const coords = await db.transaction((tx) =>
        resolveCurrentOrdinaryExtractionCoordinates(tx, f.roomId, retry.batchId)
      );
      const clickedDependencies = sourceState === "reverted"
        ? originalDependencies
        : currentDependencies;
      expect(coords?.dependencies).toEqual(clickedDependencies);

      const clickedAt = new Date();
      const click: Parameters<typeof requestManualJournalRecovery>[0] = {
        db,
        now: clickedAt,
        observedThrough: clickedAt,
        authorizedBy: f.userId,
        modelId: RECOVERY_MODEL,
        commitCurrentInputs: (operationKey, dependencies) =>
          personalMemoryOperationInputCommitment({
            commitmentKey: COMMITMENT_KEY,
            operationKey,
            role: "memorySummarization",
            dependencies,
          }),
        admitsFreshServiceInputs: async () => false,
      };
      expect(await requestManualJournalRecovery(click)).toEqual({ queued: 0, held: 1 });
      expect(await tryClaimRoom(db, f.roomId, clickedAt)).toBeNull();
      expect(await requestManualJournalRecovery({
        ...click,
        admitsFreshServiceInputs: async (tx, dependencies, roomId) => {
          expect(roomId).toBe(f.roomId);
          expect(dependencies).toEqual(clickedDependencies);
          const evidence = await classifyTransactionalJournalInputs(
            tx, dependencies, roomId, REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy,
          );
          return evidence?.kind === "service";
        },
      })).toEqual({ queued: 1, held: 0 });
      const claim = await tryClaimRoom(db, f.roomId, clickedAt);
      expect(claim?.requiresCurrentServicePayer).toBe(true);
      if (!claim?.manualModelRecoveryId) throw new Error("expected a fresh extraction grant");
      const claimedDependencies = extractionModelExposureDependencies(claim);
      expect(claimedDependencies).toEqual(clickedDependencies);
      const admitted = await fundingPorts.admitExtractionModel(claim, claimedDependencies);
      await admitted.invoke("revised Journal evidence");
      expect(providerCalls).toBe(1);
    },
  );

  test("authorizes the exact legacy literal-unknown extraction before automatic relabel while leaving unrelated unknown retryable", async () => {
    const prepareUnknown = async (
      label: string,
      commitment: "legacy-null" | "stale-nonempty",
    ) => {
      const f = await fixture(`literal-unknown-${label}`);
      const claimedAt = new Date(Date.now() - 60_000);
      const claim = await tryClaimRoom(db, f.roomId, claimedAt);
      if (!claim) throw new Error("expected literal-unknown extraction claim");
      const dependencies = extractionModelExposureDependencies(claim);
      if (!dependencies?.length) {
        throw new Error("expected literal-unknown extraction dependencies");
      }
      const failedAt = new Date(claimedAt.getTime() + 1_000);
      const retryAt = new Date(failedAt.getTime() + 15_000);
      const inputCommitment = personalMemoryOperationInputCommitment({
        commitmentKey: COMMITMENT_KEY,
        operationKey: claim.batchId,
        role: "memorySummarization",
        dependencies: commitment === "legacy-null"
          ? undefined
          : dependencies.map((dependency) => dependency.kind === "source"
            ? { ...dependency, observedRevision: "prior" }
            : dependency),
      });
      await db.update(roomJournalBatches).set({
        status: "failed",
        errorCode: "unknown",
        attemptCount: 2,
        acceptedModelBinding: {
          version: 1,
          kind: "service",
          role: "memorySummarization",
          modelId: MODEL,
          inputCommitment,
        },
        startedAt: failedAt,
        lastErrorAt: failedAt,
        lastErrorAttempt: 2,
        lastErrorModelId: MODEL,
      }).where(eq(roomJournalBatches.id, claim.batchId));
      await db.update(roomJournalState).set({
        leaseToken: null,
        leaseExpiresAt: null,
        extractionFailureCount: 2,
        extractionRetryAfter: retryAt,
        lastExtractionErrorCode: "unknown",
        lastExtractionErrorAt: failedAt,
      }).where(eq(roomJournalState.roomId, f.roomId));
      return { f, claim, dependencies, failedAt, retryAt };
    };
    const eligible = await prepareUnknown("eligible", "legacy-null");
    const unrelated = await prepareUnknown("unrelated", "stale-nonempty");
    const clickedAt = new Date(Math.max(
      eligible.failedAt.getTime(),
      unrelated.failedAt.getTime(),
    ) + 1_000);
    const assessment = await requestManualJournalRecovery({
      db,
      now: clickedAt,
      observedThrough: clickedAt,
      authorizedBy: eligible.f.userId,
      modelId: RECOVERY_MODEL,
      commitCurrentInputs: (operationKey, dependencies) =>
        personalMemoryOperationInputCommitment({
          commitmentKey: COMMITMENT_KEY,
          operationKey,
          role: "memorySummarization",
          dependencies,
        }),
      admitsFreshServiceInputs: async (_tx, dependencies, roomId) => {
        expect(roomId).toBe(eligible.f.roomId);
        expect(dependencies).toEqual(eligible.dependencies);
        return true;
      },
    });
    expect(assessment).toEqual({ queued: 1, held: 1 });

    const [eligibleBatch] = await db.select({
      errorCode: roomJournalBatches.errorCode,
      attemptCount: roomJournalBatches.attemptCount,
    }).from(roomJournalBatches).where(eq(
      roomJournalBatches.id,
      eligible.claim.batchId,
    ));
    expect(eligibleBatch).toEqual({
      errorCode: "input_evidence_changed",
      attemptCount: 2,
    });
    const [grant] = await db.select().from(roomJournalModelRecoveries).where(and(
      eq(roomJournalModelRecoveries.roomId, eligible.f.roomId),
      eq(roomJournalModelRecoveries.workKind, "extraction"),
    ));
    expect(grant).toMatchObject({
      workId: eligible.claim.batchId,
      observedAttempt: 2,
      observedFailureAt: eligible.failedAt,
      freshServiceInputs: true,
      spentAt: null,
      sourceChangedAt: null,
    });
    expect(grant?.authorizedInputDigest).toMatch(/^[0-9a-f]{64}$/);

    const [unrelatedBatch] = await db.select({
      errorCode: roomJournalBatches.errorCode,
      attemptCount: roomJournalBatches.attemptCount,
    }).from(roomJournalBatches).where(eq(
      roomJournalBatches.id,
      unrelated.claim.batchId,
    ));
    expect(unrelatedBatch).toEqual({ errorCode: "unknown", attemptCount: 2 });
    expect(await db.select().from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.roomId,
      unrelated.f.roomId,
    ))).toHaveLength(0);
    expect(await candidateRoomIds(
      db,
      new Date(unrelated.retryAt.getTime() + 1),
    )).toContain(unrelated.f.roomId);

    await neutralizeSyntheticFreshExtractionHold(
      eligible.f.roomId,
      eligible.claim.batchId,
    );
    await neutralizeSyntheticFreshExtractionHold(
      unrelated.f.roomId,
      unrelated.claim.batchId,
    );
  });

  test("requires a fresh exact click before replaying a legacy oversized extraction whose fitted projection has 367 dependencies", async () => {
    const f = await fixture("legacy-oversized-projection");
    const range = await addLegacyOversizedExtractionRange(f);
    const firstAt = new Date(Date.now() - 90_000);
    const currentFirst = await claimLegacyWholeExtractionRange(
      f,
      range.messageIds,
      firstAt,
    );
    if (!currentFirst) {
      throw new Error("expected current legacy extraction claim");
    }
    const first = legacyOversizedExtractionClaim(
      currentFirst,
      range.oversizedMessageIds,
    );
    expect(first.sourceRows.map((row) => row.id)).toEqual([...range.messageIds]);
    expect(extractionModelExposureDependencies(first)).toBeUndefined();
    expect(extractionModelExposureDependencies(currentFirst)).toHaveLength(367);

    let providerCalls = 0;
    const firstWorker = createOrdinaryStenographerIntentAdapter({
      ...funding(
        () => async () => (providerCalls += 1, "[]"),
        f.userId,
      ),
      db,
      now: () => firstAt,
      claimExtraction: async () => first,
      publishExtraction: async () => {
        throw new Error("oversized extraction must not publish");
      },
    });
    const firstPrepared = await firstWorker.prepareExtraction({
      roomId: f.roomId,
      lane: "live",
      modelId: MODEL,
      now: firstAt,
      signal: new AbortController().signal,
    });
    expect(await firstPrepared.publish({ revalidationToken: 1 }))
      .toMatchObject({ status: "failed", processed: true });
    expect(providerCalls).toBe(0);
    const [oversizedFailure] = await db.select({
      binding: roomJournalBatches.acceptedModelBinding,
      attemptCount: roomJournalBatches.attemptCount,
      errorCode: roomJournalBatches.errorCode,
    }).from(roomJournalBatches).where(eq(roomJournalBatches.id, first.batchId));
    expect(oversizedFailure).toMatchObject({
      attemptCount: 1,
      errorCode: "input_too_large",
      binding: {
        kind: "service",
        role: "memorySummarization",
        modelId: MODEL,
      },
    });

    const fittedAt = new Date(firstAt.getTime() + 1_000);
    const [afterOversized] = await db.select({
      retryAfter: roomJournalState.extractionRetryAfter,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
    if (!afterOversized?.retryAfter) {
      throw new Error("expected oversized extraction backoff");
    }
    // Reproduce the deployed row after the old worker rendered this newly
    // fitted prompt: admission failed before the provider wire, was flattened
    // to literal `unknown`, and received another ordinary retry time.
    const legacyUnknownAt = new Date(fittedAt.getTime() + 1_000);
    const legacyRetryAt = new Date(legacyUnknownAt.getTime() + 15_000);
    await db.update(roomJournalBatches).set({
      status: "failed",
      errorCode: "unknown",
      attemptCount: 2,
      startedAt: legacyUnknownAt,
      lastErrorAt: legacyUnknownAt,
      lastErrorAttempt: 2,
      lastErrorModelId: MODEL,
    }).where(eq(roomJournalBatches.id, first.batchId));
    await db.update(roomJournalState).set({
      extractionFailureCount: 2,
      extractionRetryAfter: legacyRetryAt,
      lastExtractionErrorCode: "unknown",
      lastExtractionErrorAt: legacyUnknownAt,
    }).where(eq(roomJournalState.roomId, f.roomId));

    const automaticAt = new Date(legacyRetryAt.getTime() + 1);
    const automatic = await claimLegacyWholeExtractionRange(
      f,
      range.messageIds,
      automaticAt,
    );
    if (!automatic) throw new Error("expected fitted automatic extraction claim");
    const fittedDependencies = extractionModelExposureDependencies(automatic);
    if (!fittedDependencies) {
      throw new Error("expected fitted extraction dependencies");
    }
    expect(fittedDependencies).toHaveLength(367);
    expect(fittedDependencies?.map((dependency) =>
      dependency.kind === "source" ? dependency.logicalSourceRef : dependency.recordRef
    )).toEqual(range.messageIds.map((id) => `message:${id}`));

    const automaticWorker = createOrdinaryStenographerIntentAdapter({
      ...funding(
        () => async () => (providerCalls += 1, "[]"),
        f.userId,
      ),
      db,
      now: () => automaticAt,
      claimExtraction: async () => automatic,
      publishExtraction: async () => {
        throw new Error("unapproved fitted extraction must not publish");
      },
    });
    const automaticPrepared = await automaticWorker.prepareExtraction({
      roomId: f.roomId,
      lane: "live",
      modelId: MODEL,
      now: automaticAt,
      signal: new AbortController().signal,
    });
    expect(await automaticPrepared.publish({ revalidationToken: 1 }))
      .toMatchObject({ status: "failed", processed: true });
    expect(providerCalls).toBe(0);
    const [automaticFailure] = await db.select({
      attemptCount: roomJournalBatches.attemptCount,
      errorCode: roomJournalBatches.errorCode,
      errorAt: roomJournalBatches.lastErrorAt,
      errorModelId: roomJournalBatches.lastErrorModelId,
    }).from(roomJournalBatches).where(eq(roomJournalBatches.id, first.batchId));
    expect(automaticFailure).toMatchObject({
      attemptCount: 3,
      errorCode: "input_evidence_changed",
      errorModelId: MODEL,
    });
    const [heldState] = await db.select({
      retryAfter: roomJournalState.extractionRetryAfter,
      errorCode: roomJournalState.lastExtractionErrorCode,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
    expect(heldState).toEqual({
      retryAfter: null,
      errorCode: "input_evidence_changed",
    });
    const [heldBatch] = await db.select({
      binding: roomJournalBatches.acceptedModelBinding,
    }).from(roomJournalBatches).where(eq(
      roomJournalBatches.id,
      first.batchId,
    ));
    expect(heldBatch?.binding?.inputCommitment).toBe(
      personalMemoryOperationInputCommitment({
        commitmentKey: COMMITMENT_KEY,
        operationKey: first.batchId,
        role: "memorySummarization",
        dependencies: undefined,
      }),
    );
    const [coordinateState] = await db.select({
      cursor: roomJournalState.lastProcessedMessageId,
      rebuildRequestedAt: roomJournalState.rebuildRequestedAt,
      historicalStatus: roomJournalState.historicalBackfillStatus,
      from: roomJournalBatches.fromMessageIdExclusive,
      through: roomJournalBatches.throughMessageIdInclusive,
      lane: roomJournalBatches.lane,
    }).from(roomJournalBatches).innerJoin(
      roomJournalState,
      eq(roomJournalState.roomId, roomJournalBatches.roomId),
    ).where(eq(roomJournalBatches.id, first.batchId));
    expect(coordinateState).toMatchObject({
      cursor: 0,
      rebuildRequestedAt: null,
      historicalStatus: "not_needed",
      from: 0,
      through: range.messageIds.at(-1),
      lane: "live",
    });
    const heldCoordinates = await db.transaction((tx) =>
      resolveCurrentOrdinaryExtractionCoordinates(
        tx,
        f.roomId,
        first.batchId,
      )
    );
    expect(heldCoordinates?.dependencies).toEqual(fittedDependencies);
    const heldAt = automaticFailure?.errorAt ?? automaticAt;
    const observedDependencies: Array<
      readonly DurableModelExposureDependency[]
    > = [];
    const requestAt = (
      now: Date,
    ): Parameters<typeof requestManualJournalRecovery>[0] => ({
      db,
      now,
      observedThrough: now,
      authorizedBy: f.userId,
      modelId: RECOVERY_MODEL,
      commitCurrentInputs: (operationKey, dependencies) =>
        personalMemoryOperationInputCommitment({
          commitmentKey: COMMITMENT_KEY,
          operationKey,
          role: "memorySummarization",
          dependencies,
        }),
      admitsFreshServiceInputs: async (_tx, dependencies) => {
        expect(dependencies).toEqual(fittedDependencies);
        observedDependencies.push(dependencies);
        return true;
      },
    });

    // A real ambiguous provider wire is not the legacy admission-only row and
    // must continue to block replay even after an operator click.
    const genuineUnknownAt = new Date(heldAt.getTime() + 1_000);
    const [genuineUnknown] = await db.insert(llmUsageEvents).values({
      roomId: f.roomId,
      occurredAt: genuineUnknownAt,
      callType: "room_stenographer",
      model: MODEL,
      provider: "fixture",
      providerRoute: "fixture",
      fundingKind: "service",
      endpoint: "/v1/chat/completions",
      attemptOutcome: "unknown",
      costState: "unknown",
      metadata: { operationId: first.batchId },
    }).returning({ id: llmUsageEvents.id });
    expect(await requestManualJournalRecovery(requestAt(genuineUnknownAt)))
      .toEqual({ queued: 0, held: 1 });
    expect(observedDependencies).toHaveLength(0);
    expect(providerCalls).toBe(0);
    await db.delete(llmUsageEvents).where(eq(
      llmUsageEvents.id,
      genuineUnknown!.id,
    ));
    expect(await db.select({
      id: llmUsageEvents.id,
      occurredAt: llmUsageEvents.occurredAt,
      attemptOutcome: llmUsageEvents.attemptOutcome,
      failureCode: llmUsageEvents.failureCode,
      costState: llmUsageEvents.costState,
      actualCostUsd: llmUsageEvents.actualCostUsd,
      fundingKind: llmUsageEvents.fundingKind,
      payerHumanId: llmUsageEvents.payerHumanId,
      recoveryState: llmUsageEvents.recoveryState,
    }).from(llmUsageEvents).where(and(
      eq(llmUsageEvents.roomId, f.roomId),
      sql`${llmUsageEvents.metadata}->>'operationId' = ${first.batchId}`,
    ))).toEqual([]);

    const authorizedAt = new Date(genuineUnknownAt.getTime() + 1_000);
    const request = requestAt(authorizedAt);
    const clicks = await Promise.all([
      requestManualJournalRecovery(request),
      requestManualJournalRecovery(request),
    ]);
    expect(observedDependencies).toHaveLength(2);
    expect(clicks.reduce((sum, click) => sum + click.queued, 0)).toBe(1);
    expect(clicks.reduce((sum, click) => sum + click.held, 0)).toBe(0);
    expect(providerCalls).toBe(0);
    const [grant] = await db.select().from(roomJournalModelRecoveries).where(and(
      eq(roomJournalModelRecoveries.roomId, f.roomId),
      eq(roomJournalModelRecoveries.workKind, "extraction"),
    ));
    expect(grant).toMatchObject({
      spentAt: null,
      sourceChangedAt: null,
      freshServiceInputs: true,
    });
    const authorizedInputDigest = grant?.authorizedInputDigest;
    expect(authorizedInputDigest).toMatch(/^[0-9a-f]{64}$/);
    if (!authorizedInputDigest) {
      throw new Error("expected authorized extraction input digest");
    }

    // Exact provider projection, not every stored Journal row, owns consent.
    // This oversized rollup is omitted by packing and therefore cannot change
    // the approved digest by itself.
    await db.insert(roomEventRollups).values({
      roomId: f.roomId,
      throughEventSequence: 1,
      content: "z".repeat(12_000),
      sourceEventCount: 1,
      modelId: MODEL,
      compactorVersion: TEST_EXTRACTOR_VERSION,
      createdAt: new Date(authorizedAt.getTime() + 1_000),
    });
    const omittedCoordinates = await db.transaction((tx) =>
      resolveCurrentOrdinaryExtractionCoordinates(
        tx,
        f.roomId,
        first.batchId,
      )
    );
    expect(omittedCoordinates?.dependencies).toEqual(fittedDependencies);
    expect(omittedCoordinates?.inputDigest).toBe(authorizedInputDigest);

    // A newer fitting rollup is actually selected, so the same approval must
    // be retired before any provider dispatch.
    const changedAt = new Date(authorizedAt.getTime() + 2_000);
    const [selectedRollup] = await db.insert(roomEventRollups).values({
      roomId: f.roomId,
      throughEventSequence: 2,
      content: "Selected Journal context after approval",
      sourceEventCount: 2,
      modelId: MODEL,
      compactorVersion: TEST_EXTRACTOR_VERSION,
      createdAt: changedAt,
    }).returning({ id: roomEventRollups.id });
    const changedCoordinates = await db.transaction((tx) =>
      resolveCurrentOrdinaryExtractionCoordinates(
        tx,
        f.roomId,
        first.batchId,
      )
    );
    const expectedChangedDependencies = changedCoordinates?.dependencies;
    if (!expectedChangedDependencies) {
      throw new Error("expected changed extraction dependencies");
    }
    expect(expectedChangedDependencies).toHaveLength(368);
    expect(expectedChangedDependencies?.at(-1)).toMatchObject({
      kind: "source",
      sourceKind: "journal_rollup",
      logicalSourceRef: `journal-rollup:${selectedRollup!.id}`,
    });
    const changedClaimAt = new Date(changedAt.getTime() + 1_000);
    expect(await tryClaimRoom(db, f.roomId, changedClaimAt)).toBeNull();
    expect(providerCalls).toBe(0);
    const [changedGrant] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, grant.id));
    expect(changedGrant?.spentAt).toBeNull();
    expect(changedGrant?.sourceChangedAt).toEqual(changedClaimAt);
    expect(changedGrant?.replacementInputDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(changedGrant?.replacementInputDigest)
      .not.toBe(changedGrant?.authorizedInputDigest);

    const reauthorizedAt = new Date(changedClaimAt.getTime() + 1_000);
    const reauthorization: Parameters<typeof requestManualJournalRecovery>[0] = {
      ...request,
      now: reauthorizedAt,
      observedThrough: reauthorizedAt,
      admitsFreshServiceInputs: async (_tx, dependencies) => {
        expect(dependencies).toEqual(expectedChangedDependencies);
        observedDependencies.push(dependencies);
        return true;
      },
    };
    const reauthorizationClicks = await Promise.all([
      requestManualJournalRecovery(reauthorization),
      requestManualJournalRecovery(reauthorization),
    ]);
    expect(observedDependencies).toHaveLength(4);
    expect(reauthorizationClicks.reduce(
      (sum, click) => sum + click.queued,
      0,
    )).toBe(1);
    expect(reauthorizationClicks.reduce(
      (sum, click) => sum + click.held,
      0,
    )).toBe(0);
    expect(providerCalls).toBe(0);

    const claimAt = new Date(reauthorizedAt.getTime() + 1_000);
    const claims = await Promise.all([
      tryClaimRoom(db, f.roomId, claimAt),
      tryClaimRoom(db, f.roomId, claimAt),
    ]);
    const recovered = claims.find((claim) => claim !== null);
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
    if (!recovered?.manualModelRecoveryId) {
      throw new Error("expected one exact manual extraction recovery claim");
    }
    expect(extractionModelExposureDependencies(recovered))
      .toEqual(expectedChangedDependencies);
    const admitted = await funding(
      () => async () => (providerCalls += 1, "[]"),
      f.userId,
    ).admitExtractionModel(recovered, expectedChangedDependencies);
    await admitted.invoke("legacy fitted extraction prompt");
    expect(providerCalls).toBe(1);
    const [spent] = await db.select().from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.id,
      recovered.manualModelRecoveryId,
    ));
    expect(spent?.spentAt).not.toBeNull();
    const replayed = await funding(
      () => async () => (providerCalls += 1, "[]"),
      f.userId,
    ).admitExtractionModel(recovered, expectedChangedDependencies)
      .then((model) => model.invoke("replayed exact recovery prompt"))
      .then(() => undefined, (error: unknown) => error);
    expect(replayed).toBeInstanceOf(Error);
    expect(providerCalls).toBe(1);
  }, 30_000);

  async function beginRecoveryServiceAttempt(claim: ExtractionClaim) {
    const attemptId = randomUUID();
    const ownerToken = randomUUID();
    await beginServiceLlmAttempt({
      id: attemptId,
      ownerToken,
      roomId: claim.roomId,
      callType: "room_stenographer",
      model: RECOVERY_MODEL,
      provider: "fixture",
      providerRoute: "fixture",
      endpoint: "/v1/chat/completions",
      metadata: { operationId: claim.batchId },
    });
    return { attemptId, ownerToken };
  }

  test.each(["safe refusal", "edited source", "expired lease", "ambiguous receipt"] as const)(
    "revalidates each transport after a service refusal between manual recovery dispatches with %s",
    async (betweenSends) => {
      const audience = await fixture("manual transport second Human");
      const recovery = await authorizeFreshExtractionConsent(betweenSends, {
        prepare: async (f) => {
          await db.insert(roomMembers).values({
            roomId: f.roomId,
            actorId: audience.userActorId,
            roomRole: "member",
            joinedAt: BASE,
          });
          await db.update(rooms).set({
            humanActorIds: [f.userActorId, audience.userActorId],
          }).where(eq(rooms.id, f.roomId));
        },
      });
      const claim = await tryClaimRoom(db, recovery.f.roomId, new Date());
      if (!claim) throw new Error("expected fresh recovery claim");
      let sends = 0;
      let firstSpend: Date | null | undefined;
      const readGrant = async () => (await db.select().from(roomJournalModelRecoveries)
        .where(eq(roomJournalModelRecoveries.id, recovery.grant.id)))[0];
      const admitted = await funding(
        () => async () => { sends += 1; return "[]"; },
        recovery.f.userId,
        {
          dispatchSequence: async (dispatch) => {
            const first = await beginRecoveryServiceAttempt(claim);
            await runWithUsageContext({
              callType: "room_stenographer",
              trackedAttemptId: first.attemptId,
            }, dispatch);
            await settleServiceLlmAttempt({
              ...first,
              outcome: "failed",
              failureCode: "provider_refused",
              costState: "actual",
              actualCostUsd: 0,
            });
            firstSpend = (await readGrant())?.spentAt;
            if (betweenSends === "edited source") {
              expect(await db.transaction(tx => editCanonicalTranscriptMessageInTx(tx, {
                messageId: recovery.f.messageId,
                expectedRevision: 0,
                content: "Synthetic evidence edited after first transport",
                clearCryptoObjectId: true,
                editedAt: new Date(),
              }))).not.toBeNull();
            } else if (betweenSends === "expired lease") {
              await db.update(roomJournalState).set({ leaseExpiresAt: new Date() })
                .where(eq(roomJournalState.roomId, claim.roomId));
            } else if (betweenSends === "ambiguous receipt") {
              await recordAmbiguousWire({
                roomId: claim.roomId,
                operationId: claim.batchId,
                modelId: RECOVERY_MODEL,
                at: new Date(),
              });
            }
            const second = await beginRecoveryServiceAttempt(claim);
            return runWithUsageContext({
              callType: "room_stenographer",
              trackedAttemptId: second.attemptId,
            }, dispatch);
          },
        },
      ).admitExtractionModel(claim, extractionModelExposureDependencies(claim));

      if (betweenSends === "safe refusal") {
        expect(await admitted.invoke("synthetic transport sequence")).toBe("[]");
        expect(sends).toBe(2);
      } else {
        const rejected = await admitted.invoke("synthetic transport sequence")
          .then(() => null, (error: unknown) => error);
        expect(rejected).toBeInstanceOf(Error);
        expect(sends).toBe(1);
      }
      expect(firstSpend).toBeInstanceOf(Date);
      expect((await readGrant())?.spentAt).toEqual(firstSpend);
      if (betweenSends === "safe refusal") {
        const rejected = await admitted.invoke("second invocation")
          .then(() => null, (error: unknown) => error);
        expect(rejected).toBeInstanceOf(Error);
        expect(sends).toBe(2);
      }
      await neutralizeSyntheticFreshExtractionHold(claim.roomId, claim.batchId);
    },
  );

  test.each(["pre_wire_cancelled", "cancelled"] as const)(
    "reclaims an expired manual claim after %s only when the ledger proves it was unsent",
    async (failureCode) => {
      const recovery = await authorizeFreshExtractionConsent(failureCode);
      const claimedAt = new Date();
      const revoked = await tryClaimRoom(db, recovery.f.roomId, claimedAt, 1);
      if (!revoked) throw new Error("expected revoked manual recovery claim");
      const attempt = await beginRecoveryServiceAttempt(revoked);
      await settleServiceLlmAttempt({
        ...attempt,
        outcome: "cancelled",
        failureCode,
        ...(failureCode === "pre_wire_cancelled"
          ? {
              costState: "actual",
              actualCostUsd: 0,
              estimatedCostUsd: 0,
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              reasoningTokens: 0,
              cachedInputTokens: 0,
            }
          : { costState: "unknown" }),
      });
      const reclaimed = await tryClaimRoom(db, revoked.roomId, new Date());
      if (failureCode === "pre_wire_cancelled") {
        expect(reclaimed).toMatchObject({
          batchId: revoked.batchId,
          manualModelRecoveryId: recovery.grant.id,
        });
        expect(reclaimed?.leaseToken).not.toBe(revoked.leaseToken);
      } else {
        expect(reclaimed).toBeNull();
      }
      const [grant] = await db.select().from(roomJournalModelRecoveries)
        .where(eq(roomJournalModelRecoveries.id, recovery.grant.id));
      expect(grant?.spentAt).toBeNull();
      await neutralizeSyntheticFreshExtractionHold(revoked.roomId, revoked.batchId);
    },
  );

  test("requires a fresh observation after legacy null-binding extraction inputs change", async () => {
    const f = await fixture("legacy approval input drift");
    const audience = await fixture("legacy approval second Human");
    await db.insert(roomMembers).values({
      roomId: f.roomId,
      actorId: audience.userActorId,
      roomRole: "member",
      joinedAt: BASE,
    });
    await db.update(rooms).set({ humanActorIds: [f.userActorId, audience.userActorId] })
      .where(eq(rooms.id, f.roomId));

    const original = await tryClaimRoom(db, f.roomId, new Date(Date.now() - 10_000));
    if (!original) throw new Error("expected original extraction");
    const failedAt = new Date(Date.now() - 5_000);
    await recordUnknownAttempt({
      roomId: f.roomId,
      operationId: original.batchId,
      callType: "room_stenographer",
      modelId: MODEL,
      at: failedAt,
    });
    await failExtraction({
      claim: original,
      errorCode: "provider_outcome_unknown",
      modelId: MODEL,
      db,
      now: failedAt,
    });

    const [failedBatch] = await db.select({
      binding: roomJournalBatches.acceptedModelBinding,
    }).from(roomJournalBatches).where(eq(roomJournalBatches.id, original.batchId));
    expect(failedBatch?.binding).toBeNull();

    const clickedAt = new Date(failedAt.getTime() + 1_000);
    const request = {
      db,
      now: clickedAt,
      observedThrough: clickedAt,
      authorizedBy: f.userId,
      modelId: RECOVERY_MODEL,
      admitsFreshServiceInputs: async (
        tx: Transaction,
        dependencies: readonly DurableModelExposureDependency[],
        roomId: string,
      ) => (await classifyTransactionalJournalInputs(
        tx,
        dependencies,
        roomId,
        REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy,
      ))?.kind === "service",
    };
    expect(await requestManualJournalRecovery(request)).toEqual({ queued: 1, held: 0 });
    const readGrant = async () => (await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.workId, original.batchId)))[0];
    const originalGrant = await readGrant();
    expect(originalGrant?.freshServiceInputs).toBe(false);
    expect(originalGrant?.authorizedInputDigest).toMatch(/^[a-f0-9]{64}$/);

    const [journalSource] = await db.insert(roomJournalBatches).values({
      roomId: f.roomId,
      fromMessageIdExclusive: 0,
      throughMessageIdInclusive: f.messageId,
      extractorVersion: TEST_EXTRACTOR_VERSION,
      observationPublicationVersion: 2,
      lane: "historical",
      status: "completed",
      attemptCount: 1,
      completedAt: BASE,
      createdAt: BASE,
    }).returning({ id: roomJournalBatches.id });
    await addNativeCompactionEvents(f, journalSource!.id, 1, 1, 32);

    let sends = 0;
    const fundingPorts = funding(() => async () => { sends += 1; return "[]"; }, f.userId);
    const worker = createOrdinaryStenographerIntentAdapter({
      ...fundingPorts,
      db,
      publishExtraction: async () => { throw new Error("unexpected publication"); },
    });
    await worker.prepareExtraction({
      roomId: f.roomId,
      lane: "live",
      modelId: RECOVERY_MODEL,
      now: new Date(),
      signal: new AbortController().signal,
    });
    expect(sends).toBe(0);
    const retired = await readGrant();
    expect(retired?.spentAt).toBeNull();
    expect(retired?.sourceChangedAt).toBeInstanceOf(Date);
    const current = await db.transaction(tx =>
      resolveCurrentOrdinaryExtractionCoordinates(tx, f.roomId, original.batchId)
    );
    expect(current?.inputDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(retired?.replacementInputDigest).toBe(current?.inputDigest);

    const observedThrough = new Date(Date.now() + 1);
    expect(await requestManualJournalRecovery({
      ...request,
      now: observedThrough,
      observedThrough,
    })).toEqual({ queued: 1, held: 0 });
    const newGrant = await readGrant();
    expect(newGrant?.authorizedInputDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(newGrant?.authorizedInputDigest).not.toEqual(originalGrant?.authorizedInputDigest);

    const claimed = await tryClaimRoom(db, f.roomId, new Date(observedThrough.getTime() + 1));
    if (!claimed?.manualModelRecoveryId) throw new Error("expected replacement approval");
    const admitted = await fundingPorts.admitExtractionModel(
      claimed,
      extractionModelExposureDependencies(claimed),
    );
    expect(await admitted.invoke("synthetic replacement prompt")).toBe("[]");
    expect(sends).toBe(1);
    await neutralizeSyntheticFreshExtractionHold(f.roomId, original.batchId);
  });

  test("retires exact fresh extraction consent when an ambiguous wire appears after click but before claim", async () => {
    const recovery = await authorizeFreshExtractionConsent("wire-before-claim");
    const wireAt = new Date(recovery.authorizedAt.getTime() + 1_000);
    await recordAmbiguousWire({
      roomId: recovery.f.roomId,
      operationId: recovery.original.batchId,
      modelId: RECOVERY_MODEL,
      at: wireAt,
    });
    const claimAt = new Date(wireAt.getTime() + 1_000);
    expect(await tryClaimRoom(db, recovery.f.roomId, claimAt)).toBeNull();

    const [retired] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, recovery.grant.id));
    expect(retired).toMatchObject({
      spentAt: null,
      sourceChangedAt: claimAt,
      replacementInputDigest: recovery.grant.authorizedInputDigest,
      claimLeaseToken: null,
    });
    const [batch] = await db.select({
      status: roomJournalBatches.status,
      errorCode: roomJournalBatches.errorCode,
      attemptCount: roomJournalBatches.attemptCount,
      binding: roomJournalBatches.acceptedModelBinding,
    }).from(roomJournalBatches).where(eq(
      roomJournalBatches.id,
      recovery.original.batchId,
    ));
    expect(batch).toEqual({
      status: "failed",
      errorCode: "input_evidence_changed",
      attemptCount: recovery.original.attemptCount,
      binding: null,
    });
    const [state] = await db.select({
      leaseToken: roomJournalState.leaseToken,
      leaseExpiresAt: roomJournalState.leaseExpiresAt,
      retryAfter: roomJournalState.extractionRetryAfter,
      errorCode: roomJournalState.lastExtractionErrorCode,
    }).from(roomJournalState).where(eq(
      roomJournalState.roomId,
      recovery.f.roomId,
    ));
    expect(state).toEqual({
      leaseToken: null,
      leaseExpiresAt: null,
      retryAfter: null,
      errorCode: "input_evidence_changed",
    });
    await neutralizeSyntheticFreshExtractionHold(
      recovery.f.roomId,
      recovery.original.batchId,
    );
  });

  test("retires exact fresh extraction consent when an ambiguous wire appears after claim but before spend", async () => {
    const recovery = await authorizeFreshExtractionConsent("wire-before-spend");
    const claimAt = new Date(recovery.authorizedAt.getTime() + 1_000);
    const claim = await tryClaimRoom(db, recovery.f.roomId, claimAt);
    if (!claim?.manualModelRecoveryId) {
      throw new Error("expected claimed exact fresh extraction consent");
    }
    let providerCalls = 0;
    let recordedWire = false;
    const wireAt = new Date();
    const worker = createOrdinaryStenographerIntentAdapter({
      ...funding(
        () => async () => (providerCalls += 1, "[]"),
        recovery.f.userId,
        {
          afterOuterCheck: async () => {
            if (recordedWire) return;
            recordedWire = true;
            await recordAmbiguousWire({
              roomId: recovery.f.roomId,
              operationId: claim.batchId,
              modelId: RECOVERY_MODEL,
              at: wireAt,
            });
          },
        },
      ),
      db,
      now: () => wireAt,
      claimExtraction: async () => claim,
      publishExtraction: async () => {
        throw new Error("ambiguous recovery must not publish");
      },
    });
    const prepared = await worker.prepareExtraction({
      roomId: recovery.f.roomId,
      lane: "live",
      modelId: RECOVERY_MODEL,
      now: wireAt,
      signal: new AbortController().signal,
    });
    expect(await prepared.publish({ revalidationToken: 1 }))
      .toMatchObject({ status: "failed", processed: true });
    expect(recordedWire).toBe(true);
    expect(providerCalls).toBe(0);

    const [retired] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, recovery.grant.id));
    expect(retired?.spentAt).toBeNull();
    expect(retired?.sourceChangedAt).not.toBeNull();
    expect(retired?.replacementInputDigest)
      .toBe(recovery.grant.authorizedInputDigest);
    const [durable] = await db.select({
      status: roomJournalBatches.status,
      errorCode: roomJournalBatches.errorCode,
      attemptCount: roomJournalBatches.attemptCount,
      binding: roomJournalBatches.acceptedModelBinding,
      leaseToken: roomJournalState.leaseToken,
      leaseExpiresAt: roomJournalState.leaseExpiresAt,
      retryAfter: roomJournalState.extractionRetryAfter,
    }).from(roomJournalBatches).innerJoin(
      roomJournalState,
      eq(roomJournalState.roomId, roomJournalBatches.roomId),
    ).where(eq(roomJournalBatches.id, recovery.original.batchId));
    expect(durable).toEqual({
      status: "failed",
      errorCode: "input_evidence_changed",
      attemptCount: recovery.original.attemptCount,
      binding: null,
      leaseToken: null,
      leaseExpiresAt: null,
      retryAfter: null,
    });
    await neutralizeSyntheticFreshExtractionHold(
      recovery.f.roomId,
      recovery.original.batchId,
    );
  });

  test("does not reclaim an expired fresh extraction grant after inputs change and revert before a new click", async () => {
    const recovery = await authorizeFreshExtractionConsent("change-revert");
    const startedAt = new Date(recovery.authorizedAt.getTime() + 1);
    const leaseMs = 300;
    const first = await tryClaimRoom(db, recovery.f.roomId, startedAt, leaseMs);
    expect(first?.manualModelRecoveryId).toBe(recovery.grant.id);
    const changedAt = new Date(startedAt.getTime() + leaseMs + 1);
    const [rollup] = await db.insert(roomEventRollups).values({
      roomId: recovery.f.roomId,
      throughEventSequence: 1,
      content: "Changed Journal context before claim",
      sourceEventCount: 1,
      modelId: MODEL,
      compactorVersion: TEST_EXTRACTOR_VERSION,
      createdAt: changedAt,
    }).returning({ id: roomEventRollups.id });
    const changedClaimAt = new Date(changedAt.getTime() + 1_000);
    expect(await tryClaimRoom(db, recovery.f.roomId, changedClaimAt)).toBeNull();
    const [changedGrant] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, recovery.grant.id));
    expect(changedGrant?.spentAt).toBeNull();
    expect(changedGrant?.sourceChangedAt).toEqual(changedClaimAt);
    expect(changedGrant?.replacementInputDigest)
      .not.toBe(recovery.grant.authorizedInputDigest);

    await db.delete(roomEventRollups).where(eq(roomEventRollups.id, rollup!.id));
    const reverted = await db.transaction((tx) =>
      resolveCurrentOrdinaryExtractionCoordinates(
        tx,
        recovery.f.roomId,
        recovery.original.batchId,
      )
    );
    expect(reverted?.inputDigest)
      .toBe(recovery.grant.authorizedInputDigest ?? undefined);
    const revertedAt = new Date(changedClaimAt.getTime() + 1_000);
    expect(await tryClaimRoom(db, recovery.f.roomId, revertedAt)).toBeNull();
    expect(await candidateRoomIds(db, revertedAt))
      .not.toContain(recovery.f.roomId);

    const [stale] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, recovery.grant.id));
    expect(stale).toMatchObject({
      spentAt: null,
      sourceChangedAt: changedClaimAt,
      claimLeaseToken: null,
    });
    const [durable] = await db.select({
      status: roomJournalBatches.status,
      leaseToken: roomJournalState.leaseToken,
      leaseExpiresAt: roomJournalState.leaseExpiresAt,
    }).from(roomJournalBatches).innerJoin(
      roomJournalState,
      eq(roomJournalState.roomId, roomJournalBatches.roomId),
    ).where(eq(roomJournalBatches.id, recovery.original.batchId));
    expect(durable).toEqual({
      status: "failed",
      leaseToken: null,
      leaseExpiresAt: null,
    });
    await neutralizeSyntheticFreshExtractionHold(
      recovery.f.roomId,
      recovery.original.batchId,
    );
  });

  test("uses production evidence policy at click and spend for 362 Journal records plus 5 messages", async () => {
    const otherAudience = await fixture("record-heavy-other-audience");
    const clickEvidence: PersonalMemoryEvidence[] = [];
    const runtimeBudget = REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy;
    const recovery = await authorizeFreshExtractionConsent(
      "record-heavy-payer-drift",
      {
        prepare: async (f) => {
          await db.insert(roomMembers).values({
            roomId: f.roomId,
            actorId: otherAudience.userActorId,
            roomRole: "member",
            joinedAt: BASE,
          });
          await db.update(rooms).set({
            humanActorIds: [f.userActorId, otherAudience.userActorId],
          }).where(eq(rooms.id, f.roomId));
          await db.insert(sessionMessages).values(Array.from(
            { length: 4 },
            (_, index) => ({
              sessionId: f.sessionId,
              role: "user" as const,
              content: `Compact projected message ${index + 2}`,
              fingerprint: `fp:v1:human:${randomUUID()}`,
              createdAt: new Date(BASE.getTime() + 2_000 + index),
            }),
          ));
          const [sourceBatch] = await db.insert(roomJournalBatches).values({
            roomId: f.roomId,
            fromMessageIdExclusive: 0,
            throughMessageIdInclusive: f.messageId,
            extractorVersion: TEST_EXTRACTOR_VERSION,
            observationPublicationVersion: 2,
            status: "completed",
            attemptCount: 1,
            operationCount: 0,
            completedAt: BASE,
            createdAt: BASE,
          }).returning({ id: roomJournalBatches.id });
          await addNativeCompactionEvents(f, sourceBatch!.id, 1, 362, 32);
        },
        admitsFreshServiceInputs: async (tx, dependencies, roomId) => {
          const evidence = await classifyTransactionalJournalInputs(
            tx,
            dependencies,
            roomId,
            runtimeBudget,
          );
          if (evidence !== null) clickEvidence.push(evidence);
          return evidence?.kind === "service";
        },
      },
    );
    expect(recovery.dependencies).toHaveLength(367);
    expect(recovery.dependencies.filter((dependency) =>
      dependency.kind === "record"
    )).toHaveLength(362);
    expect(recovery.dependencies.filter((dependency) =>
      dependency.kind === "source" && dependency.sourceKind === "message"
    )).toHaveLength(5);
    expect(clickEvidence).toEqual([{ kind: "service", reason: "shared" }]);

    const beforeDrift = await db.transaction((tx) =>
      resolveCurrentOrdinaryExtractionCoordinates(
        tx,
        recovery.f.roomId,
        recovery.original.batchId,
      )
    );
    expect(beforeDrift?.inputDigest)
      .toBe(recovery.grant.authorizedInputDigest ?? undefined);
    const claimAt = new Date(recovery.authorizedAt.getTime() + 1_000);
    const claim = await tryClaimRoom(db, recovery.f.roomId, claimAt);
    if (!claim?.manualModelRecoveryId) {
      throw new Error("expected record-heavy exact fresh extraction claim");
    }

    let providerCalls = 0;
    const spendEvidence: PersonalMemoryEvidence[] = [];
    const admitted = await funding(
      () => async () => (providerCalls += 1, "[]"),
      recovery.f.userId,
      {
        budget: runtimeBudget,
        observeCurrentEvidence: (evidence) => spendEvidence.push(evidence),
      },
    ).admitExtractionModel(claim, recovery.dependencies);
    await admitted.invoke("record-heavy fresh extraction prompt");
    expect(providerCalls).toBe(1);
    expect(spendEvidence).toContainEqual({ kind: "service", reason: "shared" });
    const [spent] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, recovery.grant.id));
    expect(spent?.spentAt).not.toBeNull();
    expect(spent?.sourceChangedAt).toBeNull();
  }, 30_000);

  test("retires stable-digest fresh extraction consent when payer changes from service to human", async () => {
    const otherAudience = await fixture("payer-drift-other-audience");
    const clickEvidence: PersonalMemoryEvidence[] = [];
    const runtimeBudget = REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy;
    const recovery = await authorizeFreshExtractionConsent(
      "stable-digest-payer-drift",
      {
        prepare: async (f) => {
          await db.insert(roomMembers).values({
            roomId: f.roomId,
            actorId: otherAudience.userActorId,
            roomRole: "member",
            joinedAt: BASE,
          });
          await db.update(rooms).set({
            humanActorIds: [f.userActorId, otherAudience.userActorId],
          }).where(eq(rooms.id, f.roomId));
        },
        admitsFreshServiceInputs: async (tx, dependencies, roomId) => {
          const evidence = await classifyTransactionalJournalInputs(
            tx,
            dependencies,
            roomId,
            runtimeBudget,
          );
          if (evidence !== null) clickEvidence.push(evidence);
          return evidence?.kind === "service";
        },
      },
    );
    expect(clickEvidence).toEqual([{ kind: "service", reason: "shared" }]);
    const beforeDrift = await db.transaction((tx) =>
      resolveCurrentOrdinaryExtractionCoordinates(
        tx,
        recovery.f.roomId,
        recovery.original.batchId,
      )
    );
    const claimAt = new Date(recovery.authorizedAt.getTime() + 1_000);
    const claim = await tryClaimRoom(db, recovery.f.roomId, claimAt);
    if (!claim?.manualModelRecoveryId) {
      throw new Error("expected stable-digest fresh extraction claim");
    }

    let providerCalls = 0;
    let changedAudience = false;
    const spendEvidence: PersonalMemoryEvidence[] = [];
    const worker = createOrdinaryStenographerIntentAdapter({
      ...funding(
        () => async () => (providerCalls += 1, "[]"),
        recovery.f.userId,
        {
          budget: runtimeBudget,
          observeCurrentEvidence: (evidence) => spendEvidence.push(evidence),
          afterOuterCheck: async () => {
            if (changedAudience) return;
            changedAudience = true;
            await db.delete(roomMembers).where(and(
              eq(roomMembers.roomId, recovery.f.roomId),
              eq(roomMembers.actorId, otherAudience.userActorId),
            ));
            await db.update(rooms).set({
              humanActorIds: [recovery.f.userActorId],
            }).where(eq(rooms.id, recovery.f.roomId));
          },
        },
      ),
      db,
      now: () => new Date(),
      claimExtraction: async () => claim,
      publishExtraction: async () => {
        throw new Error("payer-drifted extraction must not publish");
      },
    });
    const prepared = await worker.prepareExtraction({
      roomId: recovery.f.roomId,
      lane: "live",
      modelId: RECOVERY_MODEL,
      now: new Date(),
      signal: new AbortController().signal,
    });
    expect(await prepared.publish({ revalidationToken: 1 }))
      .toMatchObject({ status: "failed", processed: true });
    expect(changedAudience).toBe(true);
    expect(providerCalls).toBe(0);
    expect(spendEvidence).toContainEqual({
      kind: "human",
      humanUserId: recovery.f.userId,
    });
    const afterDrift = await db.transaction((tx) =>
      resolveCurrentOrdinaryExtractionCoordinates(
        tx,
        recovery.f.roomId,
        recovery.original.batchId,
      )
    );
    expect(afterDrift?.inputDigest).toBe(beforeDrift?.inputDigest);
    const [retired] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, recovery.grant.id));
    expect(retired?.spentAt).toBeNull();
    expect(retired?.sourceChangedAt).not.toBeNull();
    expect(retired?.replacementInputDigest)
      .toBe(recovery.grant.authorizedInputDigest);
    await neutralizeSyntheticFreshExtractionHold(
      recovery.f.roomId,
      recovery.original.batchId,
    );
  });

  test("retires unspent exact-replay approval when the accepted evidence no longer fits the projection", async () => {
    const f = await fixture("legacy-extraction-changed-projection");
    const { claim } = await authorizeExtractionRecovery(f);
    const dependencies = extractionModelExposureDependencies(claim);
    if (!dependencies?.length) throw new Error("expected exposed source evidence");
    // The old worker accepted a different set of visible rows. The later
    // operator approved the current rows, but did not reauthorize a changed input.
    await db.update(roomJournalBatches).set({
      acceptedModelBinding: {
        version: 1, kind: "service", role: "memorySummarization", modelId: RECOVERY_MODEL,
        inputCommitment: personalMemoryOperationInputCommitment({
          commitmentKey: COMMITMENT_KEY, operationKey: claim.batchId,
          role: "memorySummarization", dependencies: undefined,
        }),
      },
    }).where(eq(roomJournalBatches.id, claim.batchId));
    let calls = 0;
    const worker = createOrdinaryStenographerIntentAdapter({
      ...funding(() => async () => { calls++; return '{"operations":[]}'; }, f.userId),
      db, claimExtraction: async () => claim,
      publishExtraction: async () => { throw new Error("stale approval must not publish"); },
    });
    const operation = await worker.prepareExtraction({
      roomId: f.roomId, lane: "live", modelId: RECOVERY_MODEL, now: new Date(), signal: new AbortController().signal,
    });
    expect(await operation.publish({ revalidationToken: 1 })).toMatchObject({ status: "failed" });
    expect(calls).toBe(0);
    const [retired] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, claim.manualModelRecoveryId!));
    expect(retired).toMatchObject({ freshServiceInputs: false, spentAt: null, claimLeaseToken: null });
    expect(retired?.sourceChangedAt).toBeInstanceOf(Date);
    expect(await tryClaimRoom(db, f.roomId, new Date())).toBeNull();
    await neutralizeSyntheticFreshExtractionHold(f.roomId, claim.batchId);
  });

  test("lets a legacy extraction grant cover its observed receipt", async () => {
    const covered = await fixture("legacy-extraction-observed-receipt");
    const coveredRecovery = await authorizeExtractionRecovery(covered);
    const [coveredGrant] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(
        roomJournalModelRecoveries.id,
        coveredRecovery.claim.manualModelRecoveryId!,
      ));
    expect(coveredGrant).toMatchObject({
      freshServiceInputs: false,
      spentAt: null,
      sourceChangedAt: null,
    });
    let coveredCalls = 0;
    const coveredModel = await funding(
      () => async () => (coveredCalls += 1, "[]"),
      covered.userId,
    ).admitExtractionModel(
      coveredRecovery.claim,
      extractionModelExposureDependencies(coveredRecovery.claim),
    );
    await coveredModel.invoke("covered legacy extraction receipt");
    expect(coveredCalls).toBe(1);
    const [spentCoveredGrant] = await db.select({
      spentAt: roomJournalModelRecoveries.spentAt,
    }).from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.id,
      coveredRecovery.claim.manualModelRecoveryId!,
    ));
    expect(spentCoveredGrant?.spentAt).not.toBeNull();
  });

  test.each(["unclaimed", "expired claim", "before dispatch"] as const)(
    "requires a new click with the new model after a late receipt for a legacy extraction grant with %s",
    async (leaseState) => {
      const late = await fixture(`legacy-extraction-late-receipt-${leaseState}`);
      const originalAt = new Date(Date.now() - 20_000);
      const original = await tryClaimRoom(db, late.roomId, originalAt);
      if (!original) throw new Error("expected legacy late-receipt extraction claim");
      await funding(() => async () => "unused", late.userId)
        .admitExtractionModel(
          original,
          extractionModelExposureDependencies(original),
        );
      const failedAt = new Date(originalAt.getTime() + 1_000);
      await recordUnknownAttempt({
        roomId: late.roomId,
        callType: "room_stenographer",
        operationId: original.batchId,
        modelId: MODEL,
        at: failedAt,
      });
      await failExtraction({
        claim: original,
        errorCode: "provider_outcome_unknown",
        modelId: MODEL,
        db,
        now: failedAt,
      });
      const clickedAt = new Date(failedAt.getTime() + 1_000);
      expect(await requestManualJournalRecovery({
        db,
        now: clickedAt,
        observedThrough: failedAt,
        authorizedBy: late.userId,
        modelId: RECOVERY_MODEL,
      })).toEqual({ queued: 1, held: 0 });
      const [lateGrant] = await db.select().from(roomJournalModelRecoveries)
        .where(and(
          eq(roomJournalModelRecoveries.roomId, late.roomId),
          eq(roomJournalModelRecoveries.workKind, "extraction"),
        ));
      expect(lateGrant).toMatchObject({
        freshServiceInputs: false,
        spentAt: null,
        sourceChangedAt: null,
      });
      const earlierClaim = leaseState === "unclaimed" ? null : await tryClaimRoom(
        db, late.roomId, new Date(clickedAt.getTime() + 1),
        leaseState === "expired claim" ? 300 : undefined,
      );
      if (leaseState !== "unclaimed") expect(earlierClaim?.manualModelRecoveryId).toBe(lateGrant?.id);
      const lateReceiptAt = new Date(clickedAt.getTime() + 1_000);
      await recordAmbiguousWire({
        roomId: late.roomId,
        operationId: original.batchId,
        modelId: RECOVERY_MODEL,
        at: lateReceiptAt,
      });
      if (leaseState === "before dispatch") {
        if (!earlierClaim) throw new Error("expected a live recovery claim");
        let sends = 0;
        const admitted = await funding(() => async () => (sends++, "[]"), late.userId)
          .admitExtractionModel(earlierClaim, extractionModelExposureDependencies(earlierClaim));
        const blocked = await admitted.invoke("legacy extraction").catch((error: unknown) => error);
        expect(blocked).toBeInstanceOf(Error);
        expect(sends).toBe(0);
      } else {
        expect(await tryClaimRoom(
          db, late.roomId, new Date(lateReceiptAt.getTime() + 1_000),
        )).toBeNull();
      }
      expect(await db.select().from(roomJournalModelRecoveries).where(eq(
        roomJournalModelRecoveries.id,
        lateGrant!.id,
      ))).toHaveLength(0);
      const [lateDurable] = await db.select({
        status: roomJournalBatches.status,
        errorCode: roomJournalBatches.errorCode,
        attemptCount: roomJournalBatches.attemptCount,
        leaseToken: roomJournalState.leaseToken,
        leaseExpiresAt: roomJournalState.leaseExpiresAt,
        retryAfter: roomJournalState.extractionRetryAfter,
      }).from(roomJournalBatches).innerJoin(
        roomJournalState,
        eq(roomJournalState.roomId, roomJournalBatches.roomId),
      ).where(eq(roomJournalBatches.id, original.batchId));
      expect(lateDurable).toEqual({
        status: "failed",
        errorCode: "provider_outcome_unknown",
        attemptCount: original.attemptCount,
        leaseToken: null,
        leaseExpiresAt: null,
        retryAfter: null,
      });
      const newTarget = "fixture:journal-recovery-new-service";
      const nextClickAt = new Date(lateReceiptAt.getTime() + 2_000);
      const nextClick = {
        db,
        now: nextClickAt,
        observedThrough: clickedAt,
        authorizedBy: late.userId,
        modelId: newTarget,
      };
      expect(await requestManualJournalRecovery(nextClick))
        .toEqual({ queued: 0, held: 1 });
      expect(await tryClaimRoom(db, late.roomId, nextClickAt)).toBeNull();
      expect(await requestManualJournalRecovery({
        ...nextClick,
        observedThrough: nextClickAt,
      })).toEqual({ queued: 1, held: 0 });
      const newClaim = await tryClaimRoom(db, late.roomId, nextClickAt);
      expect(newClaim?.manualRecoveryModelId).toBe(newTarget);
      if (!newClaim?.manualModelRecoveryId) throw new Error("expected a new legacy extraction grant");
      let lateCalls = 0;
      const newModel = await funding(
        () => async () => (lateCalls += 1, "[]"),
        late.userId,
      ).admitExtractionModel(newClaim, extractionModelExposureDependencies(newClaim));
      await newModel.invoke("legacy extraction with a newly observed receipt and target");
      expect(lateCalls).toBe(1);
    },
  );

  test("lets a legacy compaction grant cover its observed receipt but retires it for a later pre-spend receipt", async () => {
    const covered = await fixture("legacy-compaction-observed-receipt");
    const coveredRecovery = await authorizeCompactionRecovery(covered);
    const [coveredGrant] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(
        roomJournalModelRecoveries.id,
        coveredRecovery.claim.manualModelRecoveryId!,
      ));
    expect(coveredGrant).toMatchObject({
      freshServiceInputs: false,
      spentAt: null,
      sourceChangedAt: null,
    });
    let coveredCalls = 0;
    const coveredModel = await funding(
      () => async () => (coveredCalls += 1, "compaction result"),
      covered.userId,
    ).admitCompactionModel(
      coveredRecovery.claim,
      compactionModelExposureDependencies(coveredRecovery.claim),
    );
    await coveredModel.invoke("covered legacy compaction receipt");
    expect(coveredCalls).toBe(1);
    const [spentCoveredGrant] = await db.select({
      spentAt: roomJournalModelRecoveries.spentAt,
    }).from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.id,
      coveredRecovery.claim.manualModelRecoveryId!,
    ));
    expect(spentCoveredGrant?.spentAt).not.toBeNull();

    const late = await fixture("legacy-compaction-late-receipt");
    const lateRecovery = await authorizeCompactionRecovery(late);
    const [lateGrant] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(
        roomJournalModelRecoveries.id,
        lateRecovery.claim.manualModelRecoveryId!,
      ));
    expect(lateGrant).toMatchObject({
      freshServiceInputs: false,
      spentAt: null,
      sourceChangedAt: null,
    });
    const lateReceiptAt = new Date(lateRecovery.authorizedAt.getTime() + 2_000);
    await recordUnknownAttempt({
      roomId: late.roomId,
      callType: "room_event_compaction",
      operationId: lateRecovery.claim.modelOperationId,
      modelId: RECOVERY_MODEL,
      at: lateReceiptAt,
    });
    let lateCalls = 0;
    const worker = createOrdinaryStenographerIntentAdapter({
      ...funding(
        () => async () => (lateCalls += 1, "compaction result"),
        late.userId,
      ),
      db,
      claimExtraction: async () => null,
      claimCompaction: async () => lateRecovery.claim,
      prepareNextRebuild: async () => null,
      publishExtraction: async () => ({ published: true, eventsWritten: 0 }),
    });
    const prepared = await worker.prepareCompaction({
      roomId: late.roomId,
      modelId: RECOVERY_MODEL,
      now: lateReceiptAt,
      signal: new AbortController().signal,
    });
    expect(await prepared.publish({ revalidationToken: 1 }))
      .toMatchObject({ status: "failed", processed: true });
    expect(lateCalls).toBe(0);
    expect(await db.select().from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.id,
      lateRecovery.claim.manualModelRecoveryId!,
    ))).toHaveLength(0);
    const [lateState] = await db.select({
      leaseToken: roomJournalState.compactionLeaseToken,
      leaseExpiresAt: roomJournalState.compactionLeaseExpiresAt,
      retryAfter: roomJournalState.compactionRetryAfter,
      errorCode: roomJournalState.lastCompactionErrorCode,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, late.roomId));
    expect(lateState).toEqual({
      leaseToken: null,
      leaseExpiresAt: null,
      retryAfter: null,
      errorCode: "provider_outcome_unknown",
    });
    await db.update(roomJournalState).set({
      lastCompactionErrorCode: "input_authority_unavailable",
    }).where(eq(roomJournalState.roomId, late.roomId));
  });

  test("recovers a legacy null-binding extraction and observation-fences it", async () => {
    const f = await fixture("extraction");
    const claimedAt = new Date(Date.now() - 60_000);
    const claim = await tryClaimRoom(db, f.roomId, claimedAt);
    if (!claim) throw new Error("expected extraction claim");
    await funding(() => async () => "unused", f.userId)
      .admitExtractionModel(claim, extractionModelExposureDependencies(claim));
    const failedAt = new Date(claimedAt.getTime() + 1_000);
    await recordUnknownAttempt({
      roomId: f.roomId, callType: "room_stenographer",
      operationId: claim.batchId, modelId: MODEL, at: failedAt,
    });
    await failExtraction({ claim, errorCode: "provider_outcome_unknown", modelId: MODEL, db, now: failedAt });
    await db.update(roomJournalBatches).set({
      acceptedModelBinding: null,
    }).where(eq(roomJournalBatches.id, claim.batchId));

    const request = { db, now: new Date(failedAt.getTime() + 1_000), observedThrough: failedAt,
      authorizedBy: f.userId, modelId: RECOVERY_MODEL };
    expect(await requestManualJournalRecovery(request)).toEqual({ queued: 1, held: 0 });
    expect(await requestManualJournalRecovery(request)).toEqual({ queued: 0, held: 0 });
    // Simulate a grant persisted before the exact input digest was recorded.
    await db.update(roomJournalModelRecoveries).set({ authorizedInputDigest: null })
      .where(eq(roomJournalModelRecoveries.workId, claim.batchId));
    const recovered = await tryClaimRoom(db, f.roomId, new Date(request.now.getTime() + 1_000));
    expect(recovered?.manualModelRecoveryId).toBeString();
    let calls = 0;
    const currentEvidence: PersonalMemoryEvidence[] = [];
    const admitted = await funding(
      () => async () => (calls += 1, "[]"),
      f.userId,
      { observeCurrentEvidence: (evidence) => currentEvidence.push(evidence) },
    )
      .admitExtractionModel(
        recovered as ExtractionClaim,
        extractionModelExposureDependencies(recovered as ExtractionClaim),
      );
    expect(admitted.modelId).toBe(RECOVERY_MODEL);
    const [canonicallyBoundBatch] = await db.select({
      binding: roomJournalBatches.acceptedModelBinding,
    }).from(roomJournalBatches).where(eq(roomJournalBatches.id, claim.batchId));
    expect(canonicallyBoundBatch?.binding).toMatchObject({
      version: 1,
      kind: "service",
      role: "memorySummarization",
      modelId: RECOVERY_MODEL,
    });
    expect(canonicallyBoundBatch?.binding?.inputCommitment)
      .toMatch(/^hmac-sha256:[A-Za-z0-9_-]{43}$/);
    await admitted.invoke("synthetic prompt");
    expect(calls).toBe(1);
    expect(currentEvidence).toEqual([{ kind: "human", humanUserId: f.userId }]);
    const [spent] = await db.select().from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.id,
      recovered!.manualModelRecoveryId!,
    ));
    expect(spent?.spentAt).not.toBeNull();

    const newerFailure = new Date(request.now.getTime() + 3_000);
    await recordUnknownAttempt({
      roomId: f.roomId, callType: "room_stenographer", operationId: claim.batchId,
      modelId: RECOVERY_MODEL, at: newerFailure,
    });
    await failExtraction({ claim: recovered!, errorCode: "provider_outcome_unknown",
      modelId: RECOVERY_MODEL, db, now: newerFailure });
    expect(await requestManualJournalRecovery({ ...request, now: new Date(newerFailure.getTime() + 1_000) }))
      .toEqual({ queued: 0, held: 0 });
    expect(await db.select().from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.roomId,
      f.roomId,
    ))).toHaveLength(1);
  }, 30_000);

  test("recovers the exact legacy pre-dispatch unknown shape once and holds unsafe history", async () => {
    const prepareLegacy = async (
      label: string,
      attempt: Readonly<{
        fundingKind: "personal" | "service";
        settledActual?: boolean;
      }>,
    ) => {
      const f = await fixture(`legacy-predispatch-${label}`);
      const firstClaimedAt = new Date(Date.now() - 40_000);
      const first = await tryClaimRoom(db, f.roomId, firstClaimedAt);
      if (!first) throw new Error("expected initial extraction claim");
      await funding(() => async () => "unused", f.userId)
        .admitExtractionModel(first, extractionModelExposureDependencies(first));
      const firstWireAt = new Date(firstClaimedAt.getTime() + 1_000);
      await recordUnknownAttempt({
        roomId: f.roomId,
        callType: "room_stenographer",
        operationId: first.batchId,
        modelId: MODEL,
        at: firstWireAt,
        fundingKind: attempt.fundingKind,
        payerHumanId: f.userId,
        ...(attempt.settledActual === undefined ? {} : { settledActual: attempt.settledActual }),
      });
      await failExtraction({
        claim: first,
        errorCode: "provider_outcome_unknown",
        modelId: MODEL,
        db,
        now: firstWireAt,
      });
      const legacyStartedAt = new Date(firstWireAt.getTime() + 1_000);
      await db.update(roomJournalBatches).set({
        status: "failed",
        errorCode: "provider_outcome_unknown",
        attemptCount: 2,
        startedAt: legacyStartedAt,
        lastErrorAt: legacyStartedAt,
        lastErrorAttempt: 1,
        lastErrorModelId: MODEL,
      }).where(eq(roomJournalBatches.id, first.batchId));
      const [legacy] = await db.select({
        binding: roomJournalBatches.acceptedModelBinding,
        attemptCount: roomJournalBatches.attemptCount,
        startedAt: roomJournalBatches.startedAt,
        lastErrorAt: roomJournalBatches.lastErrorAt,
        lastErrorAttempt: roomJournalBatches.lastErrorAttempt,
      }).from(roomJournalBatches).where(eq(roomJournalBatches.id, first.batchId));
      expect(legacy?.binding).toMatchObject({
        kind: "service",
        role: "memorySummarization",
        modelId: MODEL,
      });
      expect(legacy).toMatchObject({ attemptCount: 2, lastErrorAttempt: 1 });
      expect(legacy?.lastErrorAt).toEqual(legacyStartedAt);
      expect(legacy?.startedAt).toEqual(legacyStartedAt);
      return { f, first, legacyStartedAt };
    };

    const service = await prepareLegacy("service-paid", {
      fundingKind: "service",
      settledActual: true,
    });
    const personal = await prepareLegacy("personal", {
      fundingKind: "personal",
    });
    const published = await prepareLegacy("already-published", {
      fundingKind: "service",
    });
    await addNativeCompactionEvents(
      published.f,
      published.first.batchId,
      1,
      1,
    );

    // The worker must not treat the mismatched legacy coordinate as automatic
    // replay permission. Recreate the historical stamp after observing that
    // the modern worker blocked without returning a claim.
    const automaticAt = new Date(service.legacyStartedAt.getTime() + 1_000);
    expect(await tryClaimRoom(db, service.f.roomId, automaticAt)).toBeNull();
    const [blocked] = await db.select({
      attemptCount: roomJournalBatches.attemptCount,
    }).from(roomJournalBatches).where(eq(
      roomJournalBatches.id,
      service.first.batchId,
    ));
    if (!blocked) throw new Error("expected blocked extraction batch");
    await db.update(roomJournalBatches).set({
      status: "failed",
      errorCode: "provider_outcome_unknown",
      startedAt: automaticAt,
      lastErrorAt: automaticAt,
      lastErrorAttempt: blocked.attemptCount - 1,
      lastErrorModelId: MODEL,
    }).where(eq(roomJournalBatches.id, service.first.batchId));

    const authorizedAt = new Date(Math.max(
      automaticAt.getTime(),
      personal.legacyStartedAt.getTime(),
      published.legacyStartedAt.getTime(),
    ) + 1_000);
    const assessment = await requestManualJournalRecovery({
      db,
      now: authorizedAt,
      observedThrough: authorizedAt,
      authorizedBy: service.f.userId,
      modelId: RECOVERY_MODEL,
    });
    expect(assessment.queued).toBeGreaterThanOrEqual(1);
    expect(assessment.held).toBeGreaterThanOrEqual(2);

    const serviceRecoveries = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.roomId, service.f.roomId));
    const personalRecoveries = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.roomId, personal.f.roomId));
    const publishedRecoveries = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.roomId, published.f.roomId));
    expect(serviceRecoveries).toHaveLength(1);
    expect(serviceRecoveries[0]).toMatchObject({
      observedAttempt: blocked.attemptCount,
      observedFailureAt: automaticAt,
      spentAt: null,
    });
    expect(personalRecoveries).toHaveLength(0);
    expect(publishedRecoveries).toHaveLength(0);

    const claimedAt = new Date(authorizedAt.getTime() + 1_000);
    const recovered = await tryClaimRoom(db, service.f.roomId, claimedAt);
    if (!recovered?.manualModelRecoveryId) {
      throw new Error("expected legacy manual extraction recovery claim");
    }
    let dispatches = 0;
    const admitted = await funding(
      () => async () => (dispatches += 1, "[]"),
      service.f.userId,
    ).admitExtractionModel(
      recovered,
      extractionModelExposureDependencies(recovered),
    );
    await admitted.invoke("legacy recovery extraction");
    expect(dispatches).toBe(1);
    const [spent] = await db.select({
      spentAt: roomJournalModelRecoveries.spentAt,
    }).from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.id,
      recovered.manualModelRecoveryId,
    ));
    expect(spent?.spentAt).not.toBeNull();

    await requestManualJournalRecovery({
      db,
      now: new Date(claimedAt.getTime() + 1_000),
      observedThrough: authorizedAt,
      authorizedBy: service.f.userId,
      modelId: RECOVERY_MODEL,
    });
    expect(await db.select().from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.roomId,
      service.f.roomId,
    ))).toHaveLength(1);

    // These synthetic negative rows have served their assertion. Keep later
    // whole-file recovery clicks isolated from their deliberately durable
    // holds without changing the production behavior under test.
    await db.update(roomJournalBatches).set({
      errorCode: "input_authority_unavailable",
    }).where(inArray(roomJournalBatches.id, [
      personal.first.batchId,
      published.first.batchId,
    ]));
  }, 30_000);

  test.each(["edit", "delete"] as const)(
    "fences a canonical source-message %s between the outer check and extraction grant spend",
    async (mutation) => {
      const f = await fixture(`dispatch-race-extraction-${mutation}`);
      const { claim, authorizedAt } = await authorizeExtractionRecovery(f);
      let calls = 0;
      let mutated = false;
      const admitted = await funding(
        () => async () => (calls += 1, "[]"),
        f.userId,
        {
          afterOuterCheck: async () => {
            if (mutated) return;
            mutated = true;
            await db.transaction(async (tx) => {
              if (mutation === "edit") {
                const edited = await editCanonicalTranscriptMessageInTx(tx, {
                  messageId: f.messageId,
                  expectedRevision: 0,
                  content: "Synthetic Journal evidence edited after approval",
                  clearCryptoObjectId: true,
                  editedAt: new Date(authorizedAt.getTime() + 2_000),
                });
                expect(edited).not.toBeNull();
                return;
              }
              await deleteMessageHardInTx(tx, f.messageId);
            });
          },
          ...(mutation === "delete"
            ? { budget: { maxVisitedRecords: 256, maxTraversalWork: 0 } }
            : {}),
        },
      ).admitExtractionModel(
        claim,
        extractionModelExposureDependencies(claim),
      );

      const rejected = await admitted.invoke("synthetic extraction prompt")
        .then(() => undefined, (error: unknown) => error);
      expect(rejected).toBeInstanceOf(Error);
      expect(calls).toBe(0);
      const [retired] = await db.select({
        spentAt: roomJournalModelRecoveries.spentAt,
        sourceChangedAt: roomJournalModelRecoveries.sourceChangedAt,
      }).from(roomJournalModelRecoveries).where(eq(
        roomJournalModelRecoveries.id,
        claim.manualModelRecoveryId!,
      ));
      expect(retired?.spentAt).toBeNull();
      if (mutation === "delete") {
        expect(retired?.sourceChangedAt).toBeInstanceOf(Date);
        const [state] = await db.select({
          leaseToken: roomJournalState.leaseToken,
          leaseExpiresAt: roomJournalState.leaseExpiresAt,
        }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
        expect(state).toEqual({ leaseToken: null, leaseExpiresAt: null });
      }

      const repeated = await admitted.invoke("synthetic extraction prompt")
        .then(() => undefined, (error: unknown) => error);
      expect(repeated).toBeInstanceOf(Error);
      expect(calls).toBe(0);
      expect(await tryClaimRoom(
        db,
        f.roomId,
        new Date(authorizedAt.getTime() + 180_000),
      )).toBeNull();
      await db.delete(roomJournalModelRecoveries).where(eq(
        roomJournalModelRecoveries.roomId,
        f.roomId,
      ));
      await db.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT set_config('nautilo.stenographer_writer_version', '2', true)
        `);
        await tx.update(roomJournalBatches).set({
          status: "completed",
          observationPublicationVersion: 2,
          errorCode: null,
          lastErrorAt: null,
          lastErrorAttempt: null,
          lastErrorModelId: null,
        }).where(eq(roomJournalBatches.roomId, f.roomId));
      });
      await db.update(roomJournalState).set({
        extractionFailureCount: 0,
        lastExtractionErrorCode: null,
        lastExtractionErrorAt: null,
      }).where(eq(roomJournalState.roomId, f.roomId));
    },
    30_000,
  );

  test.each(["unchanged", "same-window representation rewrite"] as const)(
    "%s compaction input is checked atomically with recovery grant spend",
    async (scenario) => {
      const f = await fixture(`dispatch-race-compaction-${scenario}`);
      const { claim, authorizedAt } = await authorizeCompactionRecovery(f);
      let calls = 0;
      let mutated = false;
      const admitted = await funding(
        () => async () => (calls += 1, "compaction result"),
        f.userId,
        {
          afterOuterCheck: async () => {
            if (mutated || scenario === "unchanged") return;
            mutated = true;
            await rewriteNativeRecordRepresentation(
              f,
              f.recordIds[0]!,
              `Rewritten same-window compaction fact. ${"x".repeat(520)}`,
              new Date(authorizedAt.getTime() + 2_000),
            );
            const [head] = await db.select({
              generation: reflectionRecordPayloadRepresentationHeads.currentRepresentationGeneration,
            }).from(reflectionRecordPayloadRepresentationHeads).where(and(
              eq(reflectionRecordPayloadRepresentationHeads.recordId, f.recordIds[0]!),
              eq(reflectionRecordPayloadRepresentationHeads.representation, "ordinary"),
            ));
            expect(head?.generation).toBe(2);
          },
        },
      ).admitCompactionModel(
        claim,
        compactionModelExposureDependencies(claim),
      );

      const outcome = await admitted.invoke("synthetic compaction prompt")
        .then(() => undefined, (error: unknown) => error);
      const [grant] = await db.select({
        spentAt: roomJournalModelRecoveries.spentAt,
        sourceChangedAt: roomJournalModelRecoveries.sourceChangedAt,
      }).from(roomJournalModelRecoveries).where(eq(
        roomJournalModelRecoveries.id,
        claim.manualModelRecoveryId!,
      ));
      if (scenario === "unchanged") {
        expect(outcome).toBeUndefined();
        expect(calls).toBe(1);
        expect(grant?.spentAt).not.toBeNull();
        expect(grant?.sourceChangedAt).toBeNull();
        return;
      }
      expect(outcome).toBeInstanceOf(Error);
      expect(calls).toBe(0);
      expect(grant?.spentAt).toBeNull();
      expect(grant?.sourceChangedAt).not.toBeNull();
      const repeated = await admitted.invoke("synthetic compaction prompt")
        .then(() => undefined, (error: unknown) => error);
      expect(repeated).toBeInstanceOf(Error);
      expect(calls).toBe(0);
      expect(await tryClaimCompactionRoom(
        db,
        f.roomId,
        new Date(authorizedAt.getTime() + 180_000),
      )).toBeNull();
      await db.delete(roomJournalModelRecoveries).where(eq(
        roomJournalModelRecoveries.roomId,
        f.roomId,
      ));
      await db.update(roomJournalState).set({
        compactionFailureCount: 0,
        lastCompactionErrorCode: null,
        lastCompactionErrorAt: null,
        lastCompactionErrorAttempt: null,
        lastCompactionErrorModelId: null,
      }).where(eq(roomJournalState.roomId, f.roomId));
    },
    30_000,
  );

  test.each([["live", "crash"], ["historical", "crash"], ["live", "admission failure"], ["historical", "admission failure"]] as const)(
    "reclaims an exact unspent %s extraction after %s before first model dispatch",
    async (lane, failure) => {
      const f = await fixture(`pre-dispatch-crash-${lane}`);
      if (lane === "historical") {
        await db.update(roomJournalState).set({
          historicalBackfillStatus: "pending",
          historicalBackfillCursorMessageId: 0,
          historicalBackfillTargetMessageId: f.messageId,
        }).where(eq(roomJournalState.roomId, f.roomId));
      }
      const firstClaimedAt = new Date(Date.now() - 90_000);
      const first = await tryClaimRoom(
        db,
        f.roomId,
        firstClaimedAt,
        120_000,
        lane,
      );
      if (!first) throw new Error(`expected ${lane} extraction claim`);
      await funding(() => async () => "unused", f.userId)
        .admitExtractionModel(first, extractionModelExposureDependencies(first));
      const failedAt = new Date(firstClaimedAt.getTime() + 1_000);
      await recordUnknownAttempt({
        roomId: f.roomId,
        callType: "room_stenographer",
        operationId: first.batchId,
        modelId: MODEL,
        at: failedAt,
      });
      await failExtraction({
        claim: first,
        errorCode: "provider_outcome_unknown",
        modelId: MODEL,
        db,
        now: failedAt,
      });
      const authorizedAt = new Date(failedAt.getTime() + 1_000);
      const queued = await requestManualJournalRecovery({
        db,
        now: authorizedAt,
        observedThrough: failedAt,
        authorizedBy: f.userId,
        modelId: RECOVERY_MODEL,
      });
      expect(queued.queued).toBeGreaterThanOrEqual(1);
      expect(queued.held).toBe(0);

      const recoveryClaimedAt = new Date(authorizedAt.getTime() + 1_000);
      const beforeCrash = await tryClaimRoom(
        db,
        f.roomId,
        recoveryClaimedAt,
        failure === "crash" ? 1 : 120_000,
        lane,
      );
      if (!beforeCrash?.manualModelRecoveryId) {
        throw new Error("expected manual recovery extraction claim");
      }
      const recoveryId = beforeCrash.manualModelRecoveryId;
      const recoveryLease = beforeCrash.leaseToken;

      let restartedAt = new Date(recoveryClaimedAt.getTime() + 1);
      if (failure === "admission failure") {
        const rejected = createOrdinaryStenographerIntentAdapter({
          db, now: () => recoveryClaimedAt, claimExtraction: async () => beforeCrash,
          admitExtractionModel: async () => { throw new Error("model temporarily unavailable"); },
          failExtraction: async (input) => {
            expect(input.modelId).toBe(RECOVERY_MODEL);
            await failExtraction(input);
          },
          publishExtraction: async () => { throw new Error("unexpected publication"); },
        });
        await rejected.prepareExtraction({
          roomId: f.roomId, lane, modelId: "venice:changed-default",
          signal: new AbortController().signal, now: recoveryClaimedAt,
        });
        const [state] = await db.select().from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
        expect(state?.leaseToken).not.toBe(recoveryLease);
        expect(await tryClaimRoom(db, f.roomId, restartedAt, 120_000, lane)).toBeNull();
        if (!state?.extractionRetryAfter) throw new Error("expected retry after admission failure");
        restartedAt = new Date(state.extractionRetryAfter.getTime() + 1);
      }
      const reclaimed = await tryClaimRoom(
        db,
        f.roomId,
        restartedAt,
        120_000,
        lane,
      );
      expect(reclaimed).toMatchObject({
        batchId: first.batchId,
        lane,
        manualModelRecoveryId: recoveryId,
      });
      expect(reclaimed?.leaseToken).not.toBe(recoveryLease);
      const [unspent] = await db.select().from(roomJournalModelRecoveries)
        .where(eq(roomJournalModelRecoveries.id, recoveryId));
      expect(unspent).toMatchObject({
        claimLeaseToken: reclaimed?.leaseToken,
        spentAt: null,
      });

      let calls = 0;
      const admitted = await funding(
        () => async () => (calls += 1, "[]"),
        f.userId,
      ).admitExtractionModel(
        reclaimed as ExtractionClaim,
        extractionModelExposureDependencies(reclaimed as ExtractionClaim),
      );
      await admitted.invoke("synthetic prompt");
      expect(calls).toBe(1);
      const [spent] = await db.select().from(roomJournalModelRecoveries)
        .where(eq(roomJournalModelRecoveries.id, recoveryId));
      expect(spent?.spentAt).not.toBeNull();

      const afterSpentLease = new Date(restartedAt.getTime() + 120_001);
      expect(await tryClaimRoom(
        db,
        f.roomId,
        afterSpentLease,
        120_000,
        lane,
      )).toBeNull();
      const [stillSpent] = await db.select().from(roomJournalModelRecoveries)
        .where(eq(roomJournalModelRecoveries.id, recoveryId));
      expect(stillSpent?.spentAt).toEqual(spent?.spentAt);
    },
    30_000,
  );

  test.each([["live", false], ["historical", false], ["live", true]] as const)(
    "holds a spent manual %s invalid response until a new explicit recovery click (unrelated room delay: %s)",
    async (lane, unrelatedDelay) => {
      const f = await fixture(`manual-invalid-${lane}-${unrelatedDelay}`);
      if (lane === "historical") {
        await db.update(roomJournalState).set({
          historicalBackfillStatus: "pending",
          historicalBackfillCursorMessageId: 0,
          historicalBackfillTargetMessageId: f.messageId,
        }).where(eq(roomJournalState.roomId, f.roomId));
      }
      const firstAt = new Date(Date.now() - 10_000);
      const first = await tryClaimRoom(db, f.roomId, firstAt, 120_000, lane);
      if (!first) throw new Error(`expected ${lane} extraction claim`);
      await funding(() => async () => "unused", f.userId)
        .admitExtractionModel(first, extractionModelExposureDependencies(first));
      const unknownAt = new Date(firstAt.getTime() + 1_000);
      await recordUnknownAttempt({
        roomId: f.roomId,
        callType: "room_stenographer",
        operationId: first.batchId,
        modelId: MODEL,
        at: unknownAt,
      });
      await failExtraction({
        claim: first,
        errorCode: "provider_outcome_unknown",
        modelId: MODEL,
        db,
        now: unknownAt,
      });
      const authorizedAt = new Date(unknownAt.getTime() + 1_000);
      await requestManualJournalRecovery({
        db,
        now: authorizedAt,
        observedThrough: unknownAt,
        authorizedBy: f.userId,
        modelId: RECOVERY_MODEL,
      });
      const paidClaimedAt = new Date(authorizedAt.getTime() + 1_000);
      const paid = await tryClaimRoom(
        db,
        f.roomId,
        paidClaimedAt,
        120_000,
        lane,
      );
      if (!paid?.manualModelRecoveryId) {
        throw new Error("expected paid extraction recovery claim");
      }
      let calls = 0;
      const statusBeforeInvalid = lane === "live"
        ? await queryStenographerAdminStatus({
            now: new Date(), since: BASE, until: new Date(), includeRecovery: true,
          }, db)
        : null;
      const adapter = createOrdinaryStenographerIntentAdapter({
        ...funding(
          () => async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 5));
            calls += 1;
            return "malformed";
          },
          f.userId,
        ),
        db,
        claimExtraction: async () => paid,
        claimCompaction: async () => null,
        prepareNextRebuild: async () => null,
        publishExtraction: async () => ({ published: true, eventsWritten: 0 }),
      });
      const prepared = await adapter.prepareExtraction({
        roomId: f.roomId,
        lane,
        modelId: RECOVERY_MODEL,
        now: paidClaimedAt,
        signal: new AbortController().signal,
      });
      expect(await prepared.publish({ revalidationToken: 1 }))
        .toMatchObject({ status: "failed", processed: true });
      expect(calls).toBe(1);
      const [completedBatch] = await db.select({
        lastErrorAt: roomJournalBatches.lastErrorAt,
      }).from(roomJournalBatches).where(eq(roomJournalBatches.id, paid.batchId));
      const [spentRecovery] = await db.select({
        spentAt: roomJournalModelRecoveries.spentAt,
      }).from(roomJournalModelRecoveries).where(eq(
        roomJournalModelRecoveries.id,
        paid.manualModelRecoveryId,
      ));
      const invalidAt = completedBatch?.lastErrorAt;
      if (invalidAt === null || invalidAt === undefined || spentRecovery?.spentAt === null
        || spentRecovery?.spentAt === undefined) {
        throw new Error("expected durable spent recovery and invalid completion");
      }
      expect(invalidAt.getTime()).toBeGreaterThanOrEqual(
        spentRecovery.spentAt.getTime(),
      );
      expect(invalidAt.getTime()).toBeGreaterThan(paidClaimedAt.getTime());
      if (statusBeforeInvalid !== null) {
        const statusAfterInvalid = await queryStenographerAdminStatus({
          now: invalidAt, since: BASE, until: invalidAt, includeRecovery: true,
        }, db);
        expect(statusAfterInvalid.unresolvedProviderOutcomes)
          .toBe((statusBeforeInvalid.unresolvedProviderOutcomes ?? 0) - 1);
        expect(statusAfterInvalid.health).toBe("degraded");
      }

      const scheduledAt = new Date(invalidAt.getTime() + 60_000);
      const scheduledCandidates = lane === "live"
        ? await candidateRoomIds(db, scheduledAt, 100)
        : await historicalCandidateRoomIds(db, scheduledAt, 100);
      expect(scheduledCandidates).not.toContain(f.roomId);
      expect(await tryClaimRoom(
        db,
        f.roomId,
        scheduledAt,
        120_000,
        lane,
      )).toBeNull();

      const clickedAt = new Date(invalidAt.getTime() + 1_000);
      if (unrelatedDelay) {
        await db.update(roomJournalState).set({
          lastExtractionErrorAt: new Date(invalidAt.getTime() + 1),
          extractionRetryAfter: scheduledAt,
        }).where(eq(roomJournalState.roomId, f.roomId));
      }
      const click = await requestManualJournalRecovery({
        db,
        now: clickedAt,
        observedThrough: invalidAt,
        authorizedBy: f.userId,
        modelId: RECOVERY_MODEL,
      });
      expect(click.queued).toBeGreaterThanOrEqual(1);
      const clickedCandidates = lane === "live"
        ? await candidateRoomIds(db, clickedAt, 100)
        : await historicalCandidateRoomIds(db, clickedAt, 100);
      if (unrelatedDelay) {
        expect(clickedCandidates).not.toContain(f.roomId);
        const [state] = await db.select({ retry: roomJournalState.extractionRetryAfter })
          .from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
        expect(state?.retry).toEqual(scheduledAt);
      } else {
        expect(clickedCandidates).toContain(f.roomId);
      }
      const rearmed = await tryClaimRoom(
        db,
        f.roomId,
        unrelatedDelay ? scheduledAt : clickedAt,
        120_000,
        lane,
      );
      expect(rearmed?.manualModelRecoveryId).toBeString();
      expect(rearmed?.manualModelRecoveryId).not.toBe(paid.manualModelRecoveryId);
    },
    30_000,
  );

  test("does not reclaim an unspent extraction across generation, lease, or payer fences", async () => {
    const prepare = async (label: string) => {
      const f = await fixture(`pre-dispatch-fence-${label}`);
      const firstAt = new Date();
      const first = await tryClaimRoom(db, f.roomId, firstAt);
      if (!first) throw new Error("expected extraction claim");
      await funding(() => async () => "unused", f.userId)
        .admitExtractionModel(first, extractionModelExposureDependencies(first));
      const failedAt = new Date(firstAt.getTime() + 1_000);
      await recordUnknownAttempt({
        roomId: f.roomId,
        callType: "room_stenographer",
        operationId: first.batchId,
        modelId: MODEL,
        at: failedAt,
      });
      await failExtraction({
        claim: first,
        errorCode: "provider_outcome_unknown",
        modelId: MODEL,
        db,
        now: failedAt,
      });
      const authorizedAt = new Date(failedAt.getTime() + 1_000);
      expect(await requestManualJournalRecovery({
        db,
        now: authorizedAt,
        observedThrough: failedAt,
        authorizedBy: f.userId,
        modelId: RECOVERY_MODEL,
      })).toEqual({ queued: 1, held: 0 });
      const claimedAt = new Date(authorizedAt.getTime() + 1_000);
      const claim = await tryClaimRoom(db, f.roomId, claimedAt);
      if (!claim?.manualModelRecoveryId) {
        throw new Error("expected manual recovery extraction claim");
      }
      await funding(() => async () => "must not run", f.userId)
        .admitExtractionModel(claim, extractionModelExposureDependencies(claim));
      return {
        f,
        claim,
        recoveryId: claim.manualModelRecoveryId,
        restartedAt: new Date(claimedAt.getTime() + 120_001),
      };
    };

    const generation = await prepare("generation");
    await db.update(roomJournalState).set({
      rebuildGeneration: sql`${roomJournalState.rebuildGeneration} + 1`,
    }).where(eq(roomJournalState.roomId, generation.f.roomId));
    expect(await tryClaimRoom(
      db,
      generation.f.roomId,
      generation.restartedAt,
    )).toBeNull();

    const lease = await prepare("lease");
    await db.update(roomJournalModelRecoveries).set({
      claimLeaseToken: randomUUID(),
    }).where(eq(roomJournalModelRecoveries.id, lease.recoveryId));
    expect(await tryClaimRoom(
      db,
      lease.f.roomId,
      lease.restartedAt,
    )).toBeNull();

    const payer = await prepare("payer");
    await db.update(roomJournalBatches).set({
      acceptedModelBinding: {
        version: 1,
        kind: "human",
        role: "memorySummarization",
        modelId: RECOVERY_MODEL,
        humanUserId: payer.f.userId,
        preferenceRevision: 1,
        funding: {
          kind: "personal",
          providerRoute: "fixture",
          credentialId: randomUUID(),
          credentialRevision: 1,
        },
        inputCommitment: `hmac-sha256:${"A".repeat(43)}`,
      },
    }).where(eq(roomJournalBatches.id, payer.claim.batchId));
    let payerRejected: unknown;
    try {
      await tryClaimRoom(db, payer.f.roomId, payer.restartedAt);
    } catch (error) {
      payerRejected = error;
    }
    expect(payerRejected).toBeInstanceOf(Error);
    expect((payerRejected as Error).message).toContain("recovery binding changed");
    const [payerRecovery] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, payer.recoveryId));
    expect(payerRecovery).toMatchObject({
      claimLeaseToken: payer.claim.leaseToken,
      spentAt: null,
    });
  }, 30_000);

  test("recovers a legacy null-binding compaction hold without publishing twice", async () => {
    const f = await fixture("compaction");
    const [sourceBatch] = await db.insert(roomJournalBatches).values({
      roomId: f.roomId, fromMessageIdExclusive: 0,
      throughMessageIdInclusive: f.messageId, extractorVersion: TEST_EXTRACTOR_VERSION,
      observationPublicationVersion: 2,
      status: "completed", attemptCount: 1, operationCount: 0,
      completedAt: BASE, createdAt: BASE,
    }).returning({ id: roomJournalBatches.id });
    await addNativeCompactionEvents(f, sourceBatch!.id, 1, 80);
    const dueAt = new Date(Date.now() - 60_000);
    await db.update(roomJournalState).set({ compactionDueAt: dueAt })
      .where(eq(roomJournalState.roomId, f.roomId));
    const claim = await tryClaimCompactionRoom(db, f.roomId, dueAt);
    if (!claim) throw new Error("expected compaction claim");
    await funding(() => async () => "unused", f.userId)
      .admitCompactionModel(claim, compactionModelExposureDependencies(claim));
    const failedAt = new Date(dueAt.getTime() + 1_000);
    await recordUnknownAttempt({ roomId: f.roomId, callType: "room_event_compaction",
      operationId: claim.modelOperationId, modelId: MODEL, at: failedAt });
    await failCompaction({ claim, errorCode: "provider_outcome_unknown", modelId: MODEL, db, now: failedAt });
    await db.update(roomJournalState).set({
      compactionAcceptedModelBinding: null,
      compactionAcceptedPlan: null,
    }).where(eq(roomJournalState.roomId, f.roomId));
    const beforeFailure = new Date(failedAt.getTime() - 1);
    expect(await requestManualJournalRecovery({
      db,
      now: new Date(failedAt.getTime() + 1_000),
      observedThrough: beforeFailure,
      authorizedBy: f.userId,
      modelId: RECOVERY_MODEL,
    })).toEqual({ queued: 0, held: 0 });
    expect(await db.select({
      plan: roomJournalState.compactionAcceptedPlan,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId)))
      .toEqual([{ plan: null }]);
    const unrelatedWorkId = `${claim.modelOperationId}:unrelated`;
    await db.update(llmUsageEvents).set({
      metadata: { operationId: unrelatedWorkId },
    }).where(and(
      eq(llmUsageEvents.roomId, f.roomId),
      eq(llmUsageEvents.callType, "room_event_compaction"),
      eq(sql<string>`${llmUsageEvents.metadata}->>'operationId'`, claim.modelOperationId),
    ));
    const mismatched = await requestManualJournalRecovery({
      db, now: new Date(failedAt.getTime() + 1_000), observedThrough: failedAt,
      authorizedBy: f.userId, modelId: RECOVERY_MODEL,
    });
    expect(mismatched.held).toBeGreaterThanOrEqual(1);
    expect(await db.select().from(roomJournalModelRecoveries).where(and(
      eq(roomJournalModelRecoveries.roomId, f.roomId),
      eq(roomJournalModelRecoveries.workKind, "compaction"),
    ))).toHaveLength(0);
    expect(await db.select({
      plan: roomJournalState.compactionAcceptedPlan,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId)))
      .toEqual([{ plan: null }]);
    await db.update(llmUsageEvents).set({
      metadata: { operationId: claim.modelOperationId },
    }).where(and(
      eq(llmUsageEvents.roomId, f.roomId),
      eq(llmUsageEvents.callType, "room_event_compaction"),
      eq(sql<string>`${llmUsageEvents.metadata}->>'operationId'`, unrelatedWorkId),
    ));
    await recordUnknownAttempt({
      roomId: f.roomId,
      callType: "room_event_compaction",
      operationId: unrelatedWorkId,
      modelId: MODEL,
      at: new Date(failedAt.getTime() + 500),
    });
    const result = await requestManualJournalRecovery({
      db, now: new Date(failedAt.getTime() + 1_000), observedThrough: failedAt,
      authorizedBy: f.userId, modelId: RECOVERY_MODEL,
    });
    expect(result).toEqual({ queued: 1, held: 0 });
    const [queuedRecovery] = await db.select({
      workId: roomJournalModelRecoveries.workId,
    }).from(roomJournalModelRecoveries).where(and(
      eq(roomJournalModelRecoveries.roomId, f.roomId),
      eq(roomJournalModelRecoveries.workKind, "compaction"),
    ));
    expect(queuedRecovery?.workId).toBe(claim.modelOperationId);
    const recoveredAt = new Date(failedAt.getTime() + 2_000);
    expect((await compactionCandidateRooms(db, recoveredAt))
      .map((candidate) => candidate.roomId)).toContain(f.roomId);
    const recovered = await tryClaimCompactionRoom(db, f.roomId, recoveredAt, 1);
    expect(recovered?.manualModelRecoveryId).toBeString();
    const reboundOnce = await tryClaimCompactionRoom(
      db,
      f.roomId,
      new Date(recoveredAt.getTime() + 1),
      1,
    );
    const reboundTwice = await tryClaimCompactionRoom(
      db,
      f.roomId,
      new Date(recoveredAt.getTime() + 2),
      120_000,
    );
    expect(reboundOnce?.manualModelRecoveryId)
      .toBe(recovered?.manualModelRecoveryId);
    expect(reboundTwice?.manualModelRecoveryId)
      .toBe(recovered?.manualModelRecoveryId);
    expect(reboundTwice?.leaseToken).not.toBe(reboundOnce?.leaseToken);
    const [legacyClaimedState] = await db.select({
      binding: roomJournalState.compactionAcceptedModelBinding,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
    expect(legacyClaimedState?.binding).toBeNull();
    const rejected = createOrdinaryStenographerIntentAdapter({
      db, now: () => new Date(recoveredAt.getTime() + 3), claimCompaction: async () => reboundTwice,
      admitCompactionModel: async () => { throw new Error("model temporarily unavailable"); },
      failCompaction: async (input) => {
        expect(input.modelId).toBe(RECOVERY_MODEL);
        await failCompaction(input);
      },
      publishExtraction: async () => { throw new Error("unexpected publication"); },
    });
    await rejected.prepareCompaction({
      roomId: f.roomId, modelId: "venice:changed-default",
      now: recoveredAt, signal: new AbortController().signal,
    });
    const [parked] = await db.select().from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
    if (!parked?.compactionRetryAfter) throw new Error("expected deferred compaction");
    expect(parked.compactionLeaseToken).not.toBe(reboundTwice?.leaseToken);
    const retryAt = new Date(parked.compactionRetryAfter.getTime() + 1);
    const resumed = await tryClaimCompactionRoom(db, f.roomId, retryAt);
    expect(resumed?.manualModelRecoveryId).toBe(recovered?.manualModelRecoveryId);
    let calls = 0;
    const adapter = createOrdinaryStenographerIntentAdapter({
      ...funding(
        () => async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
          calls += 1;
          return "malformed";
        },
        f.userId,
      ),
      db,
      claimExtraction: async () => null,
      claimCompaction: async () => resumed as CompactionClaim,
      prepareNextRebuild: async () => null,
      publishExtraction: async () => ({ published: true, eventsWritten: 0 }),
    });
    const prepared = await adapter.prepareCompaction({
      roomId: f.roomId,
      modelId: RECOVERY_MODEL,
      now: new Date(recoveredAt.getTime() + 2),
      signal: new AbortController().signal,
    });
    const [canonicallyBoundState] = await db.select({
      binding: roomJournalState.compactionAcceptedModelBinding,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
    expect(canonicallyBoundState?.binding).toMatchObject({
      version: 1,
      kind: "service",
      role: "memorySummarization",
      modelId: RECOVERY_MODEL,
    });
    expect(canonicallyBoundState?.binding?.inputCommitment)
      .toMatch(/^hmac-sha256:[A-Za-z0-9_-]{43}$/);
    expect(await prepared.publish({ revalidationToken: 1 }))
      .toMatchObject({ status: "failed", processed: true });
    expect(calls).toBe(1);
    const [authorization] = await db.select().from(roomJournalModelRecoveries)
      .where(and(
        eq(roomJournalModelRecoveries.roomId, f.roomId),
        eq(roomJournalModelRecoveries.workKind, "compaction"),
      ));
    expect(authorization?.spentAt).not.toBeNull();
    const [invalidState] = await db.select({
      lastErrorAt: roomJournalState.lastCompactionErrorAt,
      lastErrorCode: roomJournalState.lastCompactionErrorCode,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
    const invalidAt = invalidState?.lastErrorAt;
    if (invalidAt === null || invalidAt === undefined || authorization?.spentAt === null
      || authorization?.spentAt === undefined) {
      throw new Error("expected durable spent compaction recovery and invalid completion");
    }
    expect(invalidState?.lastErrorCode).toBe("invalid_output");
    expect(invalidAt.getTime()).toBeGreaterThanOrEqual(
      authorization.spentAt.getTime(),
    );
    expect(invalidAt.getTime()).toBeGreaterThan(recoveredAt.getTime() + 2);
    const scheduledAt = new Date(invalidAt.getTime() + 60_000);
    expect((await compactionCandidateRooms(db, scheduledAt))
      .map((candidate) => candidate.roomId)).not.toContain(f.roomId);
    expect(await tryClaimCompactionRoom(db, f.roomId, scheduledAt)).toBeNull();

    const clickedAt = new Date(invalidAt.getTime() + 1_000);
    const clicked = await requestManualJournalRecovery({
      db,
      now: clickedAt,
      observedThrough: invalidAt,
      authorizedBy: f.userId,
      modelId: RECOVERY_MODEL,
    });
    expect(clicked.queued).toBeGreaterThanOrEqual(1);
    expect((await compactionCandidateRooms(db, scheduledAt))
      .map((candidate) => candidate.roomId)).toContain(f.roomId);
    const rearmed = await tryClaimCompactionRoom(db, f.roomId, scheduledAt);
    expect(rearmed?.manualModelRecoveryId).toBeString();
    expect(rearmed?.manualModelRecoveryId)
      .not.toBe(recovered?.manualModelRecoveryId);
  }, 30_000);

  test("a missing ordinary rollup parks its room before a provider claim", async () => {
    const affected = await fixture("missing-ordinary-rollup");
    const healthy = await fixture("unrelated-rollup");
    await db.insert(roomEventRollups).values({
      roomId: affected.roomId, throughEventSequence: 1, content: null,
      sourceEventCount: 1, compactorVersion: "fixture", modelId: MODEL,
    });
    const now = new Date();
    expect(await tryClaimRoom(db, affected.roomId, now)).toBeNull();
    expect((await tryClaimRoom(db, healthy.roomId, now))?.roomId).toBe(healthy.roomId);
    expect(await db.select({ id: roomJournalBatches.id }).from(roomJournalBatches)
      .where(eq(roomJournalBatches.roomId, affected.roomId))).toEqual([]);
  });

  test("parks changed compaction inputs until a fresh service-authorized click", async () => {
    const f = await fixture("drifted-legacy-compaction");
    const other = await fixture("compaction-fairness");
    const [sourceBatch] = await db.insert(roomJournalBatches).values({
      roomId: f.roomId,
      fromMessageIdExclusive: 0,
      throughMessageIdInclusive: f.messageId,
      extractorVersion: TEST_EXTRACTOR_VERSION,
      observationPublicationVersion: 2,
      status: "completed",
      attemptCount: 1,
      operationCount: 0,
      completedAt: BASE,
      createdAt: BASE,
    }).returning({ id: roomJournalBatches.id });
    await addNativeCompactionEvents(f, sourceBatch!.id, 1, 80);
    const failedAt = new Date(Date.now() - 20_000);
    const dueAt = new Date("2000-01-01T00:00:00.000Z");
    await db.update(roomJournalState).set({
      compactionDueAt: dueAt,
      compactionFailureCount: 1,
      lastCompactionErrorCode: "provider_outcome_unknown",
      lastCompactionErrorAt: failedAt,
      lastCompactionErrorAttempt: 1,
      lastCompactionErrorModelId: MODEL,
    }).where(eq(roomJournalState.roomId, f.roomId));
    const coordinates = await db.transaction(tx =>
      resolveCurrentOrdinaryCompactionCoordinates(tx, f.roomId));
    if (!coordinates) throw new Error("expected legacy compaction coordinates");
    const classifyPayer = () => db.transaction(tx => classifyTransactionalJournalInputs(
      tx, coordinates.dependencies ?? [], f.roomId, REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy,
    ));
    // A journal of one enabled human's messages is personally funded. Give
    // the service-recovery fixture a real, independently verifiable external source.
    expect(await classifyPayer()).toMatchObject({ kind: "human", humanUserId: f.userId });
    await db.update(sessionMessages).set({ externalAuthorship: true }).where(eq(sessionMessages.id, f.messageId));
    expect(await classifyPayer()).toMatchObject({ kind: "service" });
    await recordUnknownAttempt({
      roomId: f.roomId,
      callType: "room_event_compaction",
      operationId: coordinates.workId,
      modelId: MODEL,
      at: failedAt,
    });
    const authorizedAt = new Date(failedAt.getTime() + 1_000);
    expect(await requestManualJournalRecovery({
      db,
      now: authorizedAt,
      observedThrough: failedAt,
      authorizedBy: f.userId,
      modelId: RECOVERY_MODEL,
    })).toEqual({ queued: 1, held: 0 });

    await db.update(roomJournalState).set({
      compactionDueAt: new Date(dueAt.getTime() + 1),
    }).where(eq(roomJournalState.roomId, other.roomId));
    await addNativeCompactionEvents(f, sourceBatch!.id, 81, 1);
    const claimAt = new Date(authorizedAt.getTime() + 1_000);
    expect((await compactionCandidateRooms(db, claimAt, 1))
      .map(candidate => candidate.roomId)).toEqual([f.roomId]);
    expect(await tryClaimCompactionRoom(db, f.roomId, claimAt)).toBeNull();

    const [deferred] = await db.select({
      binding: roomJournalState.compactionAcceptedModelBinding,
      plan: roomJournalState.compactionAcceptedPlan,
      retryAfter: roomJournalState.compactionRetryAfter,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
    expect(deferred?.binding).toBeNull();
    expect(deferred?.plan).toBeNull();
    expect(deferred?.retryAfter).toBeNull();
    const [grant] = await db.select().from(roomJournalModelRecoveries).where(and(
      eq(roomJournalModelRecoveries.roomId, f.roomId),
      eq(roomJournalModelRecoveries.workKind, "compaction"),
    ));
    expect(grant?.spentAt).toBeNull();
    expect(grant?.sourceChangedAt).toEqual(claimAt);
    expect(grant?.replacementInputDigest).toMatch(/^[0-9a-f]{64}$/);
    expect((await compactionCandidateRooms(db, new Date(claimAt.getTime() + 86_400_000), 1))
      .map(candidate => candidate.roomId)).toEqual([other.roomId]);
    const status = () => queryStenographerAdminStatus({
      now: claimAt, since: BASE, until: claimAt, includeRecovery: true, includeRecoverySources: true,
    }, db);
    expect((await status()).staleAuthorizedSourceRooms).toBe(1);
    const next = new Date(claimAt.getTime() + 1);
    const clicked = {
      db, now: next, observedThrough: next, authorizedBy: f.userId, modelId: "venice:new-target",
      admitsFreshServiceInputs: async (_tx: unknown, dependencies: readonly unknown[]) => dependencies.length > 0,
    };
    expect(await requestManualJournalRecovery({ ...clicked, observedThrough: failedAt })).toEqual({ queued: 0, held: 1 });
    expect(await requestManualJournalRecovery({ ...clicked, admitsFreshServiceInputs: async () => false }))
      .toEqual({ queued: 0, held: 1 });
    // A subsequent change cannot reuse an earlier observation of the replacement.
    await addNativeCompactionEvents(f, sourceBatch!.id, 82, 1);
    expect(await requestManualJournalRecovery(clicked)).toEqual({ queued: 0, held: 1 });
    expect(await requestManualJournalRecovery(clicked)).toEqual({ queued: 0, held: 1 });
    const freshAt = new Date(next.getTime() + 1);
    const fresh = { ...clicked, now: freshAt, observedThrough: freshAt };
    expect(await requestManualJournalRecovery(fresh)).toEqual({ queued: 1, held: 0 });
    expect(await requestManualJournalRecovery(fresh)).toEqual({ queued: 0, held: 0 });
    expect((await status()).staleAuthorizedSourceRooms).toBe(0);
    const lateCoordinates = await db.transaction(tx =>
      resolveCurrentOrdinaryCompactionCoordinates(tx, f.roomId));
    if (!lateCoordinates) throw new Error("expected freshly authorized compaction coordinates");
    const lateReceiptAt = new Date(freshAt.getTime() + 1);
    await recordUnknownAttempt({
      roomId: f.roomId,
      callType: "room_event_compaction",
      operationId: lateCoordinates.workId,
      modelId: fresh.modelId,
      at: lateReceiptAt,
    });
    expect(await tryClaimCompactionRoom(db, f.roomId, lateReceiptAt)).toBeNull();
    const [lateGrant] = await db.select().from(roomJournalModelRecoveries).where(and(
      eq(roomJournalModelRecoveries.roomId, f.roomId),
      eq(roomJournalModelRecoveries.workKind, "compaction"),
      eq(roomJournalModelRecoveries.freshServiceInputs, true),
    ));
    expect(lateGrant?.spentAt).toBeNull();
    expect(lateGrant?.sourceChangedAt).toEqual(lateReceiptAt);
    expect(lateGrant?.replacementInputDigest).toBe(lateGrant?.authorizedInputDigest);

    // A late wire consumes the observation, not a fresh authorization. New
    // inputs need their own stable observation and subsequent operator click.
    await addNativeCompactionEvents(f, sourceBatch!.id, 83, 1);
    const changedAgainAt = new Date(lateReceiptAt.getTime() + 1);
    const changedAgain = {
      ...fresh,
      now: changedAgainAt,
      observedThrough: changedAgainAt,
    };
    expect(await requestManualJournalRecovery(changedAgain))
      .toEqual({ queued: 0, held: 1 });
    const reauthorizedAt = new Date(changedAgainAt.getTime() + 1);
    const reauthorized = {
      ...fresh,
      now: reauthorizedAt,
      observedThrough: reauthorizedAt,
    };
    expect(await requestManualJournalRecovery(reauthorized))
      .toEqual({ queued: 1, held: 0 });
    const beforeRevision = await db.transaction(tx => resolveCurrentOrdinaryCompactionCoordinates(tx, f.roomId));
    if (!beforeRevision) throw new Error("expected eligible inputs");
    await rewriteNativeRecordRepresentation(
      f,
      f.recordIds[0]!,
      `Synthetic compaction fact 1. ${"x".repeat(520)}`,
      reauthorizedAt,
    );
    const afterRevision = await db.transaction(tx => resolveCurrentOrdinaryCompactionCoordinates(tx, f.roomId));
    expect(afterRevision?.workId).toBe(beforeRevision.workId);
    expect(afterRevision?.inputDigest).not.toBe(beforeRevision.inputDigest);
    const revisionAt = new Date(reauthorizedAt.getTime() + 1);
    expect(await tryClaimCompactionRoom(db, f.roomId, revisionAt)).toBeNull();
    expect(await requestManualJournalRecovery(reauthorized)).toEqual({ queued: 0, held: 1 });
    const revisedAt = new Date(revisionAt.getTime() + 1);
    expect(await requestManualJournalRecovery({ ...fresh, now: revisedAt, observedThrough: revisedAt }))
      .toEqual({ queued: 1, held: 0 });
    const payerDeniedClaim = await tryClaimCompactionRoom(db, f.roomId, revisedAt);
    if (!payerDeniedClaim) throw new Error("expected reauthorized compaction claim");
    const payerDeniedAt = new Date(revisedAt.getTime() + 1);
    await failCompaction({
      claim: payerDeniedClaim,
      errorCode: "input_authority_unavailable",
      modelId: reauthorized.modelId,
      db,
      now: payerDeniedAt,
    });
    const [payerDeniedGrant] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, payerDeniedClaim.manualModelRecoveryId!));
    expect(payerDeniedGrant?.spentAt).toBeNull();
    expect(payerDeniedGrant?.sourceChangedAt).toEqual(payerDeniedAt);
    expect((await compactionCandidateRooms(db, payerDeniedAt))
      .map(candidate => candidate.roomId)).not.toContain(f.roomId);

    const payerReauthorizedAt = new Date(payerDeniedAt.getTime() + 1);
    const payerReauthorized = {
      ...fresh,
      now: payerReauthorizedAt,
      observedThrough: payerReauthorizedAt,
    };
    expect(await requestManualJournalRecovery(payerReauthorized))
      .toEqual({ queued: 1, held: 0 });
    const claim = await tryClaimCompactionRoom(db, f.roomId, payerReauthorizedAt);
    if (!claim) throw new Error("expected newly authorized inputs");
    expect(claim.requiresCurrentServicePayer).toBe(true);
    expect(claim.manualRecoveryModelId).toBe(payerReauthorized.modelId);
    expect(claim.modelOperationId).not.toBe(coordinates.workId);
    const wireAt = new Date(payerReauthorizedAt.getTime() + 1);
    let calls = 0;
    const adapter = createOrdinaryStenographerIntentAdapter({
      db,
      ...funding(() => async () => (calls += 1, "result"), f.userId, {
        afterOuterCheck: async () => {
          await recordAmbiguousWire({
            roomId: f.roomId,
            callType: "room_event_compaction",
            operationId: claim.modelOperationId,
            modelId: payerReauthorized.modelId,
            at: wireAt,
          });
        },
      }),
      now: () => wireAt,
      claimCompaction: async () => claim,
      publishExtraction: async () => {
        throw new Error("compaction must not publish an extraction");
      },
    });
    const prepared = await adapter.prepareCompaction({
      roomId: f.roomId,
      modelId: payerReauthorized.modelId,
      now: wireAt,
      signal: new AbortController().signal,
    });
    expect(await prepared.publish({ revalidationToken: 1 }))
      .toMatchObject({ status: "failed" });
    expect(calls).toBe(0);
    const [lateSpend] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, claim.manualModelRecoveryId!));
    expect(lateSpend).toMatchObject({
      spentAt: null,
      replacementInputDigest: lateSpend?.authorizedInputDigest,
    });
    expect(lateSpend?.sourceChangedAt).not.toBeNull();
    const [durable] = await db.select({
      leaseToken: roomJournalState.compactionLeaseToken,
      leaseExpiresAt: roomJournalState.compactionLeaseExpiresAt,
      failureCount: roomJournalState.compactionFailureCount,
      errorAt: roomJournalState.lastCompactionErrorAt,
    }).from(roomJournalState).where(eq(roomJournalState.roomId, f.roomId));
    expect(durable).toEqual({
      leaseToken: null,
      leaseExpiresAt: null,
      failureCount: claim.attemptCount - 1,
      errorAt: failedAt,
    });

    const nextClickAt = new Date(Math.max(Date.now(), wireAt.getTime()) + 1);
    const nextClick = {
      ...fresh,
      now: nextClickAt,
      observedThrough: nextClickAt,
    };
    expect(await tryClaimCompactionRoom(db, f.roomId, nextClickAt)).toBeNull();
    expect(await requestManualJournalRecovery({
      ...nextClick,
      admitsFreshServiceInputs: async () => false,
    })).toEqual({ queued: 0, held: 1 });
    expect(await tryClaimCompactionRoom(db, f.roomId, nextClickAt)).toBeNull();
    expect(await requestManualJournalRecovery(nextClick))
      .toEqual({ queued: 1, held: 0 });
    const newClaim = await tryClaimCompactionRoom(db, f.roomId, nextClickAt);
    expect(newClaim?.requiresCurrentServicePayer).toBe(true);
    if (!newClaim?.manualModelRecoveryId) throw new Error("expected a fresh compaction grant");
    const admitted = await funding(
      () => async () => (calls += 1, "result"),
      f.userId,
    ).admitCompactionModel(newClaim, compactionModelExposureDependencies(newClaim));
    await admitted.invoke("compaction fixture");
    expect(calls).toBe(1);
    const [spent] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, newClaim.manualModelRecoveryId));
    expect(spent?.spentAt).not.toBeNull();
    expect(spent?.targetModelId).toBe(payerReauthorized.modelId);
    expect(spent?.authorizedInputDigest).toBeString();
    const [retired] = await db.select().from(roomJournalModelRecoveries)
      .where(eq(roomJournalModelRecoveries.id, grant!.id));
    expect(retired?.spentAt).toBeNull();
  }, 30_000);

  test("requires exact service receipts for legacy work and revalidates extraction access after a null-binding crash", async () => {
    type Receipt = Readonly<{
      modelId: string;
      fundingKind: "personal" | "server" | "service" | null;
      occurredAfterFailure?: boolean;
    }>;
    const prepare = async (label: string, receipts: readonly Receipt[]) => {
      const f = await fixture(`legacy-receipt-${label}`);
      const claimedAt = new Date(Date.now() - 20_000);
      const claim = await tryClaimRoom(db, f.roomId, claimedAt);
      if (!claim) throw new Error("expected legacy extraction claim");
      const failedAt = new Date(claimedAt.getTime() + 1_000);
      for (const receipt of receipts) {
        await recordUnknownAttempt({
          roomId: f.roomId,
          callType: "room_stenographer",
          operationId: claim.batchId,
          modelId: receipt.modelId,
          at: receipt.occurredAfterFailure
            ? new Date(failedAt.getTime() + 1)
            : failedAt,
          fundingKind: receipt.fundingKind,
          payerHumanId: f.userId,
        });
      }
      await failExtraction({
        claim,
        errorCode: "provider_outcome_unknown",
        modelId: MODEL,
        db,
        now: failedAt,
      });
      return { f, claim, failedAt };
    };

    const exact = await prepare("exact", [
      { modelId: MODEL, fundingKind: "service" },
    ]);
    const personal = await prepare("personal", [
      { modelId: MODEL, fundingKind: "personal" },
    ]);
    const mixed = await prepare("mixed", [
      { modelId: MODEL, fundingKind: "service" },
      { modelId: MODEL, fundingKind: "personal" },
    ]);
    const absent = await prepare("absent", []);
    const unknownFunding = await prepare("unknown-funding", [
      { modelId: MODEL, fundingKind: null },
    ]);
    const otherModel = await prepare("other-model", [
      { modelId: "fixture:other-service", fundingKind: "service" },
    ]);
    const lateOnly = await prepare("late-only", [{
      modelId: MODEL,
      fundingKind: "service",
      occurredAfterFailure: true,
    }]);
    const all = [
      exact,
      personal,
      mixed,
      absent,
      unknownFunding,
      otherModel,
      lateOnly,
    ];
    const prepareCompactionReceiptFailure = async (
      label: string,
      receipts: readonly Receipt[],
    ) => {
      const f = await fixture(`legacy-compaction-receipt-${label}`);
      const failedAt = new Date(Date.now() - 10_000);
      const workId = `legacy-compaction:${f.roomId}:${label}`;
      for (const receipt of receipts) {
        await recordUnknownAttempt({
          roomId: f.roomId,
          callType: "room_event_compaction",
          operationId: workId,
          modelId: receipt.modelId,
          at: receipt.occurredAfterFailure
            ? new Date(failedAt.getTime() + 1)
            : failedAt,
          fundingKind: receipt.fundingKind,
          payerHumanId: f.userId,
        });
      }
      await db.update(roomJournalState).set({
        compactionDueAt: failedAt,
        compactionFailureCount: 1,
        lastCompactionErrorCode: "provider_outcome_unknown",
        lastCompactionErrorAt: failedAt,
        lastCompactionErrorAttempt: 1,
        lastCompactionErrorModelId: MODEL,
      }).where(eq(roomJournalState.roomId, f.roomId));
      return { f, failedAt };
    };
    const rejectedCompactions = [
      await prepareCompactionReceiptFailure("personal", [
        { modelId: MODEL, fundingKind: "personal" },
      ]),
      await prepareCompactionReceiptFailure("mixed", [
        { modelId: MODEL, fundingKind: "service" },
        { modelId: MODEL, fundingKind: "personal" },
      ]),
      await prepareCompactionReceiptFailure("absent", []),
      await prepareCompactionReceiptFailure("unknown-funding", [
        { modelId: MODEL, fundingKind: null },
      ]),
      await prepareCompactionReceiptFailure("other-model", [
        { modelId: "fixture:other-service", fundingKind: "service" },
      ]),
      await prepareCompactionReceiptFailure("late-only", [{
        modelId: MODEL,
        fundingKind: "service",
        occurredAfterFailure: true,
      }]),
    ];
    const observedThrough = new Date(Math.max(
      ...all.map((item) => item.failedAt.getTime()),
      ...rejectedCompactions.map((item) => item.failedAt.getTime()),
    ));
    const authorizedAt = new Date(observedThrough.getTime() + 1_000);
    const receiptAssessment = { queued: 0, held: 0 };
    const cursors = new Set<string>();
    let after: string | null = null;
    do {
      const result = await requestManualJournalRecovery({
        db,
        now: authorizedAt,
        observedThrough,
        authorizedBy: exact.f.userId,
        modelId: RECOVERY_MODEL,
        page: { after, limit: 2 },
      });
      expect(result.queued + result.held).toBeLessThanOrEqual(2);
      receiptAssessment.queued += result.queued;
      receiptAssessment.held += result.held;
      after = result.nextCursor ?? null;
      if (after !== null) {
        expect(cursors.has(after)).toBe(false);
        cursors.add(after);
      }
    } while (after !== null);
    expect([...cursors].some((cursor) =>
      cursor.startsWith("extraction:")
    )).toBe(true);
    expect(cursors.has("compaction:")).toBe(true);
    expect([...cursors].some((cursor) =>
      cursor.startsWith("compaction:") && cursor !== "compaction:"
    )).toBe(true);
    expect(receiptAssessment.held).toBeGreaterThanOrEqual(12);

    const queued = await db.select({
      roomId: roomJournalModelRecoveries.roomId,
    }).from(roomJournalModelRecoveries).where(inArray(
      roomJournalModelRecoveries.roomId,
      all.map((item) => item.f.roomId),
    ));
    expect(queued.map((row) => row.roomId)).toEqual([exact.f.roomId]);
    const rejectedCompactionRecoveries = await db.select({
      roomId: roomJournalModelRecoveries.roomId,
    }).from(roomJournalModelRecoveries).where(inArray(
      roomJournalModelRecoveries.roomId,
      rejectedCompactions.map((item) => item.f.roomId),
    ));
    expect(rejectedCompactionRecoveries).toHaveLength(0);

    const firstClaimAt = new Date(authorizedAt.getTime() + 1_000);
    const first = await tryClaimRoom(
      db,
      exact.f.roomId,
      firstClaimAt,
      1,
    );
    if (!first?.manualModelRecoveryId) {
      throw new Error("expected exact legacy recovery claim");
    }
    const reclaimed = await tryClaimRoom(
      db,
      exact.f.roomId,
      new Date(firstClaimAt.getTime() + 1),
      120_000,
    );
    expect(reclaimed?.manualModelRecoveryId)
      .toBe(first.manualModelRecoveryId);
    expect(reclaimed?.leaseToken).not.toBe(first.leaseToken);
    const [stillLegacy] = await db.select({
      binding: roomJournalBatches.acceptedModelBinding,
    }).from(roomJournalBatches).where(eq(
      roomJournalBatches.id,
      exact.claim.batchId,
    ));
    expect(stillLegacy?.binding).toBeNull();

    const disabledAt = new Date(firstClaimAt.getTime() + 2);
    await db.update(users).set({ disabledAt })
      .where(eq(users.id, exact.f.userId));
    let providerCalls = 0;
    const deniedWorker = createOrdinaryStenographerIntentAdapter({
      ...funding(
        () => async () => (providerCalls += 1, "[]"),
        exact.f.userId,
      ),
      db,
      now: () => disabledAt,
      claimExtraction: async () => reclaimed as ExtractionClaim,
      publishExtraction: async () => {
        throw new Error("authority-denied extraction must not publish");
      },
    });
    const denied = await deniedWorker.prepareExtraction({
      roomId: exact.f.roomId,
      lane: "live",
      modelId: RECOVERY_MODEL,
      now: disabledAt,
      signal: new AbortController().signal,
    });
    expect(await denied.publish({ revalidationToken: 1 }))
      .toMatchObject({ status: "failed", processed: true });
    expect(providerCalls).toBe(0);
    const [unspent] = await db.select({
      spentAt: roomJournalModelRecoveries.spentAt,
    }).from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.id,
      first.manualModelRecoveryId,
    ));
    expect(unspent?.spentAt).toBeNull();
    const [authorityHold] = await db.select({
      errorCode: roomJournalState.lastExtractionErrorCode,
      leaseExpiresAt: roomJournalState.leaseExpiresAt,
      retryAfter: roomJournalState.extractionRetryAfter,
    }).from(roomJournalState).where(eq(
      roomJournalState.roomId,
      exact.f.roomId,
    ));
    expect(authorityHold?.errorCode).toBe("input_authority_unavailable");
    expect(authorityHold?.retryAfter).toBeNull();
    if (!authorityHold?.leaseExpiresAt) {
      throw new Error("expected parked recovery lease");
    }
    const resumedAt = new Date(authorityHold.leaseExpiresAt.getTime() + 1);
    expect(await candidateRoomIds(db, resumedAt))
      .not.toContain(exact.f.roomId);

    const status = (now = resumedAt) => queryStenographerAdminStatus({
      now, since: firstClaimAt, until: now, includeAuthorityHolds: true,
    }, db);
    const held = await status();
    const beforeExpiry = await status(disabledAt);
    expect(beforeExpiry.disabledSourceOwnerRooms).toBe(held.disabledSourceOwnerRooms);
    expect(held.disabledSourceOwnerRooms).toBeGreaterThan(0);
    const [parked] = await db.select({ token: roomJournalState.leaseToken })
      .from(roomJournalState).where(eq(roomJournalState.roomId, exact.f.roomId));
    if (!parked?.token) throw new Error("expected a parked token");
    await db.update(roomJournalState).set({ leaseToken: randomUUID() })
      .where(eq(roomJournalState.roomId, exact.f.roomId));
    expect((await status()).current.staleLeases).toBe(held.current.staleLeases + 1);
    await db.update(roomJournalState).set({ leaseToken: parked.token })
      .where(eq(roomJournalState.roomId, exact.f.roomId));

    // A receipt arriving after the parked claim prevents status from treating
    // this as a known unspent hold, even with the original token still intact.
    await recordUnknownAttempt({
      roomId: exact.f.roomId, callType: "room_stenographer", modelId: RECOVERY_MODEL,
      at: resumedAt, operationId: exact.claim.batchId, payerHumanId: exact.f.userId,
    });
    expect((await status()).current.staleLeases).toBe(held.current.staleLeases + 1);
    await db.delete(llmUsageEvents).where(and(
      eq(llmUsageEvents.roomId, exact.f.roomId), eq(llmUsageEvents.occurredAt, resumedAt),
    ));

    // Authority recovery is operational, not a new consent decision. Once the
    // same owner is available, the parked unspent grant resumes after its lease
    // without another Recover click or stale-input reauthorization.
    await db.update(users).set({ disabledAt: null })
      .where(eq(users.id, exact.f.userId));
    const restored = await status();
    expect(restored.disabledSourceOwnerRooms).toBe(held.disabledSourceOwnerRooms! - 1);
    expect(restored.current.staleLeases).toBe(held.current.staleLeases + 1);
    expect(await candidateRoomIds(db, resumedAt, 100))
      .toContain(exact.f.roomId);
    const resumed = await tryClaimRoom(db, exact.f.roomId, resumedAt);
    expect(resumed).toMatchObject({
      batchId: exact.claim.batchId,
      manualModelRecoveryId: first.manualModelRecoveryId,
    });
    expect(providerCalls).toBe(0);
    const [reusedGrant] = await db.select({
      spentAt: roomJournalModelRecoveries.spentAt,
      sourceChangedAt: roomJournalModelRecoveries.sourceChangedAt,
    }).from(roomJournalModelRecoveries).where(eq(
      roomJournalModelRecoveries.id,
      first.manualModelRecoveryId,
    ));
    expect(reusedGrant).toEqual({ spentAt: null, sourceChangedAt: null });
  }, 30_000);
  test("recovers a pre-dispatch stop with no failure model only from matching service usage", async () => {
    for (const mode of ["matching", "personal", "mixed", "other-model", "different-time"] as const) {
      const f = await fixture(`missing-failure-model-${mode}`);
      const started = new Date(Date.now() - 20_000);
      const claim = await tryClaimRoom(db, f.roomId, started);
      if (!claim) throw new Error("expected original Journal batch");
      await funding(() => async () => "unused", f.userId)
        .admitExtractionModel(claim, extractionModelExposureDependencies(claim));
      await recordUnknownAttempt({
        roomId: f.roomId, callType: "room_stenographer", operationId: claim.batchId,
        modelId: mode === "other-model" ? RECOVERY_MODEL : MODEL,
        fundingKind: mode === "personal" ? "personal" : "service", payerHumanId: f.userId,
        at: new Date(started.getTime() + 1000),
      });
      if (mode === "mixed") {
        await recordUnknownAttempt({
          roomId: f.roomId, callType: "room_stenographer", operationId: claim.batchId,
          modelId: MODEL, fundingKind: "personal", payerHumanId: f.userId,
          at: new Date(started.getTime() + 1500),
        });
      }
      const stopped = new Date(started.getTime() + 2000);
      await db.update(roomJournalBatches).set({
        status: "failed", errorCode: "provider_outcome_unknown", attemptCount: 2,
        lastErrorAttempt: 2, lastErrorModelId: null, lastErrorAt: stopped,
        startedAt: mode === "different-time" ? started : stopped,
      }).where(eq(roomJournalBatches.id, claim.batchId));
      await db.update(roomJournalState).set({ leaseToken: null, leaseExpiresAt: null })
        .where(eq(roomJournalState.roomId, f.roomId));

      await requestManualJournalRecovery({
        db, now: stopped, observedThrough: stopped, authorizedBy: f.userId, modelId: RECOVERY_MODEL,
      });
      const grants = await db.select().from(roomJournalModelRecoveries)
        .where(eq(roomJournalModelRecoveries.workId, claim.batchId));
      const [batch] = await db.select({ model: roomJournalBatches.lastErrorModelId })
        .from(roomJournalBatches).where(eq(roomJournalBatches.id, claim.batchId));
      expect(grants.length).toBe(mode === "matching" ? 1 : 0);
      expect(batch?.model).toBe(mode === "matching" ? MODEL : null);
    }
  });

});

test("audited Journal retirement skips only an unchanged disabled-owner window and preserves independent future inputs", async () => {
  const f = await fixture("journal-owner-retirement");
  const active = await fixture("journal-retirement-operator");
  const rollback = new Error("rollback synthetic retirement");
  const result = await db
    .transaction(async (tx) => {
      const now = new Date();
      const [batch] = await tx
        .insert(roomJournalBatches)
        .values({
          roomId: f.roomId,
          fromMessageIdExclusive: 0,
          throughMessageIdInclusive: f.messageId,
          extractorVersion: TEST_EXTRACTOR_VERSION,
          status: "failed",
          attemptCount: 1200,
          errorCode: "input_authority_unavailable",
          lastErrorAttempt: 1200,
          lastErrorAt: now,
          startedAt: BASE,
        })
        .returning();
      await tx
        .update(roomJournalState)
        .set({
          lastExtractionErrorCode: "input_authority_unavailable",
          lastExtractionErrorAt: now,
          extractionFailureCount: 1200,
        })
        .where(eq(roomJournalState.roomId, f.roomId));
      await tx.update(users).set({ disabledAt: now }).where(eq(users.id, f.userId));
      const preview = () => retireDisabledOwnerJournalWindows(tx, active.userId);
      const run = (token: string) => retireDisabledOwnerJournalWindows(tx, active.userId, token);
      const initial = await preview();
      expect(initial.count).toBe(1);
      await tx
        .insert(messageDeletionReceipts)
        .values({
          operationId: randomUUID(),
          roomId: f.roomId,
          messageId: f.messageId,
          actorUserId: f.userId,
          actorId: f.userActorId,
          source: "room_message",
          authority: "author",
          outcome: "deleted",
        });
      expect((await preview()).count).toBe(0);
      await tx.delete(messageDeletionReceipts).where(eq(messageDeletionReceipts.messageId, f.messageId));
      await tx
        .update(sessionMessages)
        .set({ editRevision: 1, editedAt: now })
        .where(eq(sessionMessages.id, f.messageId));
      expect((await preview()).count).toBe(0);
      expect(await run(initial.commitment).catch((e: unknown) => e)).toBeInstanceOf(StaleOwnerRetirementPreview);
      await tx
        .update(sessionMessages)
        .set({ editRevision: 0, editedAt: null })
        .where(eq(sessionMessages.id, f.messageId));
      await tx
        .update(roomJournalState)
        .set({ leaseToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000) })
        .where(eq(roomJournalState.roomId, f.roomId));
      expect((await preview()).count).toBe(0);
      await tx
        .update(roomJournalState)
        .set({ leaseToken: null, leaseExpiresAt: null })
        .where(eq(roomJournalState.roomId, f.roomId));
      const [unknown] = await tx
        .insert(llmUsageEvents)
        .values({
          roomId: f.roomId,
          callType: "room_stenographer",
          model: MODEL,
          provider: "fixture",
          providerRoute: "fixture",
          fundingKind: "service",
          endpoint: "/v1/chat/completions",
          attemptOutcome: "unknown",
          costState: "unknown",
          metadata: { operationId: batch!.id },
        })
        .returning({ id: llmUsageEvents.id });
      expect((await preview()).count).toBe(0);
      await tx.delete(llmUsageEvents).where(eq(llmUsageEvents.id, unknown!.id));
      await tx.update(users).set({ disabledAt: null }).where(eq(users.id, f.userId));
      expect((await preview()).count).toBe(0);
      await tx
        .update(users)
        .set({ disabledAt: new Date(now.valueOf() + 1) })
        .where(eq(users.id, f.userId));
      expect(await run(initial.commitment).catch((e: unknown) => e)).toBeInstanceOf(StaleOwnerRetirementPreview);
      const [laterSession] = await tx
        .insert(sessions)
        .values({
          roomId: f.roomId,
          ownerId: active.userId,
          agentId: f.agentId,
          personaId: "owner",
          threadId: randomUUID(),
          channel: "electron",
        })
        .returning({ id: sessions.id });
      const [mixed] = await tx
        .insert(sessionMessages)
        .values({ sessionId: laterSession!.id, role: "user", content: "synthetic later input" })
        .returning();
      expect((await preview()).count).toBe(0);
      await tx.delete(sessionMessages).where(eq(sessionMessages.id, mixed!.id));
      const clean = await preview();
      expect(clean.count).toBe(1);
      expect(await run(clean.commitment)).toEqual(clean);
      expect(await run(clean.commitment)).toEqual(clean);
      expect((await preview()).count).toBe(0);
      expect(
        await tx
          .select()
          .from(roomJournalOwnerRetirements)
          .where(eq(roomJournalOwnerRetirements.batchId, batch!.id)),
      ).toMatchObject([{ authorizedBy: active.userId, sourceIds: [f.messageId], policyVersion: 1 }]);
      expect(await tx.select().from(roomJournalBatches).where(eq(roomJournalBatches.id, batch!.id))).toEqual([
        batch!,
      ]);
      expect(
        await tx
          .select({ id: sessionMessages.id })
          .from(sessionMessages)
          .where(eq(sessionMessages.sessionId, f.sessionId)),
      ).toEqual([{ id: f.messageId }]);
      expect(await tx.select().from(roomEvents).where(eq(roomEvents.roomId, f.roomId))).toHaveLength(0);
      expect(await tx.select().from(llmUsageEvents).where(eq(llmUsageEvents.roomId, f.roomId))).toHaveLength(
        0,
      );
      expect(
        await tx
          .transaction(async (inner) =>
            inner
              .delete(roomJournalOwnerRetirements)
              .where(eq(roomJournalOwnerRetirements.batchId, batch!.id)),
          )
          .catch((e: unknown) => e),
      ).toBeInstanceOf(Error);
      // The fixture nests transactions in one connection. Clear the current
      // product marker to model the next operation from an older connection.
      await tx.execute(sql`SELECT set_config('nautilo.journal_retirement_aware', '', true)`);
      const oldScan = await tx.transaction(inner =>
        inner.update(roomJournalState).set({
          extractionScanProgress: {
            version: 1, live: null, historical: null,
            authorityHold: { lane: "live", sources: [{ messageId: f.messageId, sourceOwnerId: f.userId }] },
          },
          extractionAuthorizationWaitingSince: now,
        }).where(eq(roomJournalState.roomId, f.roomId)),
      ).catch((error: unknown) => error);
      expect(oldScan).toBeInstanceOf(Error);
      expect((oldScan as { cause?: { code?: string } }).cause?.code).toBe("55P03");
      const newInputs = await tx
        .insert(sessionMessages)
        .values(
          Array.from({ length: 5 }, (_, i) => ({
            sessionId: laterSession!.id,
            role: "user" as const,
            content: "Authorized new input " + i,
            fingerprint: i === 0 ? `fp:v1:human:${f.roomId}` : randomUUID(),
            createdAt: new Date(now.valueOf() + 10 + i),
          })),
        )
        .returning({ id: sessionMessages.id });
      // A worker running the rollback image can still see the old messages
      // after restoration. Its batch reservation must roll back with its lease.
      await tx.update(users).set({ disabledAt: null }).where(eq(users.id, f.userId));
      const legacyLease = randomUUID();
      const oldSkip = await tx.transaction(inner =>
        inner.update(roomJournalState).set({
          lastProcessedMessageId: newInputs.at(-1)!.id,
        }).where(eq(roomJournalState.roomId, f.roomId)),
      ).catch((error: unknown) => error);
      expect(oldSkip).toBeInstanceOf(Error);
      expect((oldSkip as { cause?: { code?: string } }).cause?.code).toBe("55P03");
      const oldExpiredSkip = await tx.transaction(async inner => {
        await inner.execute(sql`SELECT set_config('nautilo.journal_retirement_aware', 'v1', true)`);
        await inner.update(roomJournalState).set({
          leaseToken: randomUUID(), leaseExpiresAt: new Date(now.valueOf() - 1),
        }).where(eq(roomJournalState.roomId, f.roomId));
        await inner.execute(sql`SELECT set_config('nautilo.journal_retirement_aware', '', true)`);
        await inner.update(roomJournalState).set({
          lastProcessedMessageId: newInputs.at(-1)!.id,
        }).where(eq(roomJournalState.roomId, f.roomId));
      }).catch((error: unknown) => error);
      expect(oldExpiredSkip).toBeInstanceOf(Error);
      expect((oldExpiredSkip as { cause?: { code?: string } }).cause?.code).toBe("55P03");
      const housekeeping = await tx.transaction(async inner => {
        await inner.update(roomJournalState).set({ suspendedAt: now }).where(eq(roomJournalState.roomId, f.roomId));
        const [advanced] = await inner.update(roomJournalState).set({
          lastProcessedMessageId: newInputs.at(-1)!.id,
        }).where(eq(roomJournalState.roomId, f.roomId)).returning({
          cursor: roomJournalState.lastProcessedMessageId,
        });
        expect(advanced?.cursor).toBe(newInputs.at(-1)!.id);
        throw rollback;
      }).catch((error: unknown) => error);
      expect(housekeeping).toBe(rollback);
      const oldClaim = await tx.transaction(async (inner) => {
        await inner.insert(roomJournalBatches).values({
          roomId: f.roomId, fromMessageIdExclusive: f.messageId,
          throughMessageIdInclusive: newInputs.at(-1)!.id,
          extractorVersion: TEST_EXTRACTOR_VERSION, status: "running",
          attemptCount: 1, startedAt: now,
        });
        return inner.update(roomJournalState).set({
          leaseToken: legacyLease, leaseExpiresAt: new Date(now.valueOf() + 60_000),
        }).where(eq(roomJournalState.roomId, f.roomId));
      }).catch((error: unknown) => error);
      expect(oldClaim).toBeInstanceOf(Error);
      expect((oldClaim as { cause?: { code?: string } }).cause?.code).toBe("55P03");
      expect(await tx.select().from(roomJournalBatches).where(eq(roomJournalBatches.roomId, f.roomId))).toEqual([batch!]);
      const claim = await tryClaimRoom(tx as unknown as Db, f.roomId, new Date(now.valueOf() + 60_000));
      expect(claim?.sourceRows.map((s) => s.id)).toEqual(newInputs.map((s) => s.id));
      expect(claim?.priorContextRows.some((s) => s.id === f.messageId)).toBe(false);
      expect(await tx.select().from(llmUsageEvents).where(eq(llmUsageEvents.roomId, f.roomId))).toHaveLength(0);
      throw rollback;
    })
    .catch((error: unknown) => error);
  expect(result).toBe(rollback);
});

test("Journal retirement fences an expired unspent attempt and preserves earlier failed provider receipts", async () => {
  const f = await fixture("journal-retire-unspent");
  const active = await fixture("journal-retire-unspent-operator");
  const rollback = new Error("rollback parked fixture");
  const result = await db
    .transaction(async (tx) => {
      const now = new Date(),
        start = new Date(now.getTime() - 10_000),
        expiry = new Date(now.getTime() - 100);
      const token = randomUUID(),
        batchId = randomUUID();
      const binding = {
        version: 1,
        kind: "service",
        role: "memorySummarization",
        modelId: MODEL,
        inputCommitment: personalMemoryOperationInputCommitment({
          commitmentKey: COMMITMENT_KEY,
          operationKey: batchId,
          role: "memorySummarization",
          dependencies: undefined,
        }),
      } as const;
      await tx
        .insert(roomJournalBatches)
        .values({
          id: batchId,
          roomId: f.roomId,
          fromMessageIdExclusive: 0,
          throughMessageIdInclusive: f.messageId,
          extractorVersion: TEST_EXTRACTOR_VERSION,
          status: "running",
          startedAt: start,
          attemptCount: 178,
          acceptedModelBinding: binding,
        });
      await tx
        .insert(roomJournalModelRecoveries)
        .values({
          roomId: f.roomId,
          sourceBatchId: batchId,
          workId: batchId,
          workKind: "extraction",
          rebuildGeneration: 0,
          observedAttempt: 4,
          observedFailureAt: BASE,
          observedThrough: BASE,
          targetModelId: MODEL,
          authorizedBy: active.userId,
          authorizedAt: BASE,
          claimLeaseToken: token,
          claimedAt: start,
        });
      await tx
        .update(roomJournalState)
        .set({
          leaseToken: token,
          leaseExpiresAt: expiry,
          extractionRetryAfter: expiry,
          lastExtractionErrorAt: start,
          lastExtractionErrorCode: "input_authority_unavailable",
        })
        .where(eq(roomJournalState.roomId, f.roomId));
      await tx.update(users).set({ disabledAt: now }).where(eq(users.id, f.userId));
      const [receipt] = await tx
        .insert(llmUsageEvents)
        .values({
          roomId: f.roomId,
          callType: "room_stenographer",
          model: MODEL,
          provider: "fixture",
          providerRoute: "fixture",
          fundingKind: "service",
          endpoint: "/v1/chat/completions",
          attemptOutcome: "failed",
          costState: "pending",
          occurredAt: BASE,
          metadata: { operationId: batchId },
        })
        .returning();
      const preview = () => retireDisabledOwnerJournalWindows(tx, active.userId);
      const initial = await preview();
      expect(initial.count).toBe(1);
      await tx.update(llmUsageEvents).set({ occurredAt: now }).where(eq(llmUsageEvents.id, receipt!.id));
      expect((await preview()).count).toBe(0);
      await tx
        .update(llmUsageEvents)
        .set({ occurredAt: BASE, attemptOutcome: "unknown" })
        .where(eq(llmUsageEvents.id, receipt!.id));
      expect((await preview()).count).toBe(0);
      await tx
        .update(llmUsageEvents)
        .set({ attemptOutcome: "failed" })
        .where(eq(llmUsageEvents.id, receipt!.id));
      await tx
        .update(roomJournalModelRecoveries)
        .set({ spentAt: now })
        .where(eq(roomJournalModelRecoveries.sourceBatchId, batchId));
      expect((await preview()).count).toBe(0);
      await tx
        .update(roomJournalModelRecoveries)
        .set({ spentAt: null })
        .where(eq(roomJournalModelRecoveries.sourceBatchId, batchId));
      const prior = await tx.select().from(llmUsageEvents).where(eq(llmUsageEvents.roomId, f.roomId));
      const grants = await tx
        .select()
        .from(roomJournalModelRecoveries)
        .where(eq(roomJournalModelRecoveries.sourceBatchId, batchId));
      const { commitment } = await preview();
      expect(await retireDisabledOwnerJournalWindows(tx, active.userId, commitment)).toEqual({
        count: 1,
        commitment,
      });
      expect(await tx.select().from(llmUsageEvents).where(eq(llmUsageEvents.roomId, f.roomId))).toEqual(
        prior,
      );
      expect(
        await tx
          .select()
          .from(roomJournalModelRecoveries)
          .where(eq(roomJournalModelRecoveries.sourceBatchId, batchId)),
      ).toEqual(grants);
      expect(
        await tx.select().from(roomJournalBatches).where(eq(roomJournalBatches.id, batchId)),
      ).toMatchObject([
        {
          status: "failed",
          errorCode: "input_authority_unavailable",
          acceptedModelBinding: binding,
          attemptCount: 178,
          completedAt: null,
        },
      ]);
      expect(await tryClaimRoom(tx as unknown as Db, f.roomId, now)).toBeNull();
      throw rollback;
    })
    .catch((error: unknown) => error);
  expect(result).toBe(rollback);
});
