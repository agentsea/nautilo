import { randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import {
  actors,
  getSharedDirectDb,
  createPostgresJsBridgeConnection,
  eq,
  namespaces,
  reflectionRecordSemanticWork,
  rooms,
  serverAdmission,
  sessionMessages,
  sessions,
  users,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import type {
  DurableRecordEnvelope,
  DurableSleepClaim,
} from "@nautilo/reflection/durable";
import {
  createHmacAuthorityProjectionCheckpointPort,
  createHmacRecordRequestCommitmentPort,
  createHmacRecordSearchCommitmentPort,
  DualModeRecordRepository,
  DurableRecordSemanticReadiness,
  ExactGroundedDependencyLossResolver,
  PostgresAuthorityProjectionStore,
  PostgresColdAuthorityProof,
  PostgresCurrentRecordPublicationBinding,
  PostgresGroundedDependencyRecordState,
  PostgresRecordProductStore,
  ProjectedAuthorityEligibility,
  stenographerMessageObservationFingerprint,
  verifyRecordProductPostgresHandle,
} from "@nautilo/reflection-bridge/server";
import {
  createCanonicalRecordAccessAudience,
  createCanonicalSameRoomBindingPorts,
  REFLECTION_SEMANTIC_RUNTIME_POLICY_V1,
} from "@nautilo/runtime";

test("a live parent cold-proves a large exact successor without reviving its quarantined job", async () => {
  bootstrapTestDbInstance();
  const db = getSharedDirectDb();
  const suffix = randomUUID();
  const prefix = `replacement-authority-${suffix}`;
  const handle = await verifyRecordProductPostgresHandle(
    createPostgresJsBridgeConnection(db),
  );
  const selection = {
    selectedRepresentation: "ordinary" as const,
    migrationGeneration: 1,
  };
  const key = randomBytes(32);
  const authorityCommitments = createHmacAuthorityProjectionCheckpointPort(key);
  const projections = new PostgresAuthorityProjectionStore(handle, selection);
  const repository = new DualModeRecordRepository({
    selection,
    product: new PostgresRecordProductStore(handle),
    commitment: createHmacRecordRequestCommitmentPort(randomBytes(32)),
  });
  const publications = new PostgresCurrentRecordPublicationBinding(
    handle,
    selection,
  );
  const recordState = new PostgresGroundedDependencyRecordState(handle);
  const createdRecordRefs: string[] = [];
  let ownerId: string | undefined;
  let humanActorId: string | undefined;
  let accessRoomId: string | undefined;
  let namespaceId: string | undefined;
  let sessionId: string | undefined;
  let messageId: number | undefined;

  try {
    const identity = await db.transaction(async tx => {
      const [owner] = await tx.insert(users).values({
        name: "Replacement authority fixture",
        email: `${prefix}@integration.test`,
        handle: `replacement_${suffix.replaceAll("-", "").slice(0, 18)}`,
      }).returning({ id: users.id });
      if (owner === undefined) throw new Error("fixture owner was not created");
      const [actor] = await tx.insert(actors).values({
        ownerId: owner.id,
        displayName: "Replacement authority fixture",
        kind: "user",
      }).returning({ id: actors.id });
      if (actor === undefined) throw new Error("fixture actor was not created");
      await tx.insert(serverAdmission).values({
        userId: owner.id,
        admitted: true,
      });
      const namespace = randomUUID();
      const room = randomUUID();
      await tx.insert(namespaces).values({
        id: namespace,
        scope: "integration",
        label: prefix,
      });
      await tx.insert(rooms).values({
        id: room,
        ownerId: owner.id,
        type: "shared",
        label: prefix,
        graphThreadId: prefix,
        namespaceId: namespace,
        humanActorIds: [actor.id],
        kind: "access",
      });
      const fixtureSessionId = randomUUID();
      await tx.insert(sessions).values({
        id: fixtureSessionId,
        threadId: prefix,
        ownerId: owner.id,
        roomId: room,
        messageCount: 1,
      });
      const [message] = await tx.insert(sessionMessages).values({
        sessionId: fixtureSessionId,
        role: "user",
        content: "Exact replacement source evidence.",
        fingerprint: prefix,
        humanTurnId: prefix,
      }).returning({ id: sessionMessages.id });
      if (message === undefined) throw new Error("fixture message was not created");
      return {
        ownerId: owner.id,
        humanActorId: actor.id,
        namespaceId: namespace,
        accessRoomId: room,
        sessionId: fixtureSessionId,
        messageId: message.id,
      };
    }, { isolationLevel: "serializable" });
    ownerId = identity.ownerId;
    humanActorId = identity.humanActorId;
    accessRoomId = identity.accessRoomId;
    namespaceId = identity.namespaceId;
    sessionId = identity.sessionId;
    messageId = identity.messageId;
    const binding = `journal:namespace:${identity.namespaceId}:ordinary:v1`;
    const envelope = (
      recordRef: string,
      input: Readonly<{
        children?: readonly string[];
        exposures?: readonly string[];
        directSource?: boolean;
        statement?: string;
      }> = {},
    ): DurableRecordEnvelope => ({
      recordRef,
      lifecycle: "current",
      structuralHeight: (input.children?.length ?? 0) > 0 ? 1 : 0,
      processingGeneration: 1,
      semantic: {
        posture: "derived",
        statement: input.statement ?? `Synthetic replacement support ${recordRef}.`,
        observedContentFingerprint: `fixture:${recordRef}`,
        anchors: [{ kind: "room", anchorRef: identity.accessRoomId, role: "origin" }],
        producer: { producerRef: "integration", policyVersion: "replacement-authority-v1" },
        childRecordRefs: [...(input.children ?? [])],
        sourceDependencies: input.directSource === true ? [{
          sourceKind: "message",
          logicalSourceRef: `message:${identity.messageId}`,
          observedRevision: "0",
          observedContentFingerprint: stenographerMessageObservationFingerprint({
            messageId: identity.messageId,
            editRevision: 0,
            content: "Exact replacement source evidence.",
          }),
          authorityBearing: true,
          terminalAuthorityLeafHandle: identity.namespaceId,
        }] : [],
        modelExposureDependencies: (input.exposures ?? []).map(recordRef => ({
          kind: "record" as const,
          recordRef,
          observedProcessingGeneration: 1,
          terminalAuthorityLeafHandles: [identity.namespaceId],
        })),
        terminalAuthorityLeafHandles: [identity.namespaceId],
      },
    });
    const publish = async (
      record: DurableRecordEnvelope,
      predecessor?: Readonly<{ recordRef: string; relation: "resolves" }>,
    ) => {
      createdRecordRefs.push(record.recordRef);
      const result = await repository.publish({
        record,
        idempotencyKey: `publication:${record.recordRef}`,
        publicationBindingRef: binding,
        ...(predecessor === undefined ? {} : { predecessor }),
      });
      expect(result.status).toBe("published");
    };

    const chain: string[] = [];
    for (let index = 0; index < 270; index += 1) {
      const recordRef = `${prefix}:chain:${index}`;
      await publish(envelope(recordRef, index === 0
        ? { directSource: true }
        : { exposures: [chain[index - 1]!] }));
      chain.push(recordRef);
    }
    const currentRef = `${prefix}:current`;
    const retiredRef = `${prefix}:retired`;
    const replacementRef = `${prefix}:replacement`;
    const parentRef = `${prefix}:parent`;
    await publish(envelope(currentRef, { directSource: true }));
    await publish(envelope(retiredRef, { directSource: true }));
    await publish(envelope(parentRef, {
      children: [currentRef, retiredRef],
      statement: "The parent must retain only current exact support.",
    }));
    await publish(
      envelope(replacementRef, { exposures: [chain.at(-1)!] }),
      { recordRef: retiredRef, relation: "resolves" },
    );

    const parentLease = randomUUID();
    await db.insert(reflectionRecordSemanticWork).values({
      recordId: parentRef,
      generation: 1,
      completedGeneration: 0,
      changeReason: "dependency_lost",
      stage: "organization",
      state: "claimed",
      claimGeneration: 1,
      attemptCount: 1,
      leaseToken: parentLease,
      leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
    });
    await db.insert(reflectionRecordSemanticWork).values({
      recordId: replacementRef,
      generation: 8,
      completedGeneration: 0,
      changeReason: "dependency_lost",
      stage: "organization",
      state: "quarantined",
      attemptCount: 8,
      quarantineRound: 8,
      failureCode: "candidate_unavailable",
      failureDetail: "candidate_selection_invalid",
      recoverAfter: new Date(Date.now() + 24 * 60 * 60_000),
    });
    const parentClaim: DurableSleepClaim = {
      logicalObjectRef: parentRef,
      recordRef: parentRef,
      generation: 1,
      changeReason: "dependency_lost",
      stage: "organization",
      leaseToken: parentLease,
    };
    const accessAudiences = createCanonicalRecordAccessAudience({ db });
    const searchCommitments = createHmacRecordSearchCommitmentPort(key);
    const eligibility = new ProjectedAuthorityEligibility({ projections, accessAudiences });
    const coldProof = new PostgresColdAuthorityProof({
      handle,
      selection,
      key,
      commitments: authorityCommitments,
      sourceFingerprints: {
        memory: () => { throw new Error("unexpected Memory source"); },
        profileSoul: () => { throw new Error("unexpected profile source"); },
      },
    });
    const target = { recordRef: replacementRef, processingGeneration: 1 };
    const ageCheckpoint = () => handle.query(
      `UPDATE reflection_record_cold_proof_cells
       SET expires_at = statement_timestamp() + interval '23 hours'
       WHERE root_record_id = $1 AND generation = 1 AND kind = 'state' AND cell_key = 'manifest'`,
      [parentRef],
    );
    expect(await coldProof.runExactReplacement(parentClaim, target, async cells => {
      const observed = await cells.observe(currentRef);
      if (!observed) throw new Error("fixture record missing");
      await cells.set("observation", currentRef, observed);
      return "progress";
    })).toBe("progress");
    await ageCheckpoint();
    expect(await coldProof.runExactReplacement(parentClaim, target, async cells => {
      // A historical installation refreshes exactly one observed access stamp on the next visit.
      await cells.set("state", "cursor", { refresh: currentRef });
      return "progress";
    })).toBe("progress");

    expect(await projections.installInitialClosure({
      recordRef: currentRef,
      closureGeneration: 1,
      terminalAuthorityLeafHandles: [identity.namespaceId],
    })).toBe("installed");
    expect(await projections.applyProjectionCas({
      recordRef: currentRef,
      expectedProjectionGeneration: 1,
      sourceChangeGeneration: 1,
      terminalAuthorityLeafHandles: [identity.namespaceId],
      audienceSetCommitment: authorityCommitments.commitSet([{
        humanRefs: [identity.humanActorId],
        includesPublicBoundary: false,
      }]),
      alternatives: [{
        accessNamespaceId: identity.namespaceId,
        includesPublicBoundary: false,
        alternativeCommitment: authorityCommitments.commitAlternative({
          humanRefs: [identity.humanActorId],
          includesPublicBoundary: false,
        }),
      }],
    })).toBe("applied");

    await ageCheckpoint();
    expect(await coldProof.runExactReplacement(parentClaim, target, async cells => {
      await cells.set("state", "cursor", { refresh: null });
      return "progress";
    })).toBe("progress");
    // An active traversal can checkpoint another bounded slice. Its eventual
    // publication still uses the full stamp check inside the installer.
    let activeVisits = 0;
    expect(await coldProof.runExactReplacement(parentClaim, target, async () => {
      activeVisits++;
      return "progress";
    })).toBe("progress");
    expect(activeVisits).toBe(1);
    await ageCheckpoint();
    let visitsWithStaleEvidence = 0;
    expect(await coldProof.runExactReplacement(parentClaim, target, async () => {
      visitsWithStaleEvidence++;
      return "progress";
    })).toBe("changed");
    expect(visitsWithStaleEvidence).toBe(0);

    const readiness = new DurableRecordSemanticReadiness({
      coldProof,
      commitments: searchCommitments,
      repository,
      bindings: createCanonicalSameRoomBindingPorts({
        selection,
        publications,
        searchCommitments,
      }).semantic,
      eligibility,
      authorityProjections: projections,
      authorityReconciliation: {
        selection,
        projections,
        commitments: authorityCommitments,
        accessAudiences,
        sourceAuthority: {} as never,
      },
      embedding: {} as never,
      searchProjections: {} as never,
      historicalRepairRetryAt: () => Date.now() + 1,
    });
    let providerCalls = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      repository,
      recordState,
      recordBindings: publications,
      eligibility,
      replacementAuthority: {
        async ensureCurrentAuthority(target) {
          const result = await readiness.ensureExactReplacementAuthority(
            parentClaim,
            target,
            target.signal,
          );
          return result.status === "waiting"
            ? { status: "waiting", retryAt: result.retryAt }
            : { status: result.status };
        },
      },
      source: {} as never,
      invalidation: { async admit() {} },
      statements: {
        async rewrite() {
          providerCalls += 1;
          return {
            status: "available" as const,
            statement: "Only the exact current replacement remains.",
            modelCalls: 1 as const,
          };
        },
      },
    });
    const openedParent = await repository.read({
      recordRef: parentRef,
      readBindingRef: binding,
    });
    if (openedParent.status !== "available") throw new Error("parent fixture did not open");
    const bindingValue = {
      roomAnchorRef: identity.accessRoomId,
      invocationAudience: {
        humanRefs: [identity.humanActorId],
        includesPublicBoundary: false,
      },
      readBindingRef: binding,
      searchBindingRef: binding,
      publicationBindingRef: binding,
    };
    let decision: Awaited<ReturnType<typeof resolver.resolve>> | undefined;
    let polls = 0;
    while (polls < 16) {
      decision = await resolver.resolve({
        claim: parentClaim,
        record: openedParent.record,
        binding: bindingValue,
        maxVisitedRecords: REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy.maxVisitedRecords,
      });
      polls += 1;
      if (decision.status === "partial_loss") break;
      expect(decision.status).toBe("waiting");
    }
    expect(polls).toBeGreaterThan(1);
    expect(decision).toMatchObject({
      status: "partial_loss",
      remainingChildRecordRefs: [currentRef, replacementRef],
    });
    expect(providerCalls).toBe(1);
    expect(await projections.readCurrent(replacementRef)).toMatchObject({
      processingState: "current",
      recordLifecycle: "current",
      terminalAuthorityLeafHandles: [identity.namespaceId],
    });
    const [quarantined] = await db.select({
      generation: reflectionRecordSemanticWork.generation,
      state: reflectionRecordSemanticWork.state,
      failureDetail: reflectionRecordSemanticWork.failureDetail,
    }).from(reflectionRecordSemanticWork).where(eq(
      reflectionRecordSemanticWork.recordId,
      replacementRef,
    ));
    expect(quarantined).toEqual({
      generation: 8,
      state: "quarantined",
      failureDetail: "candidate_selection_invalid",
    });

    const invalidRetiredRef = `${prefix}:invalid-retired`;
    const invalidReplacementRef = `${prefix}:invalid-replacement`;
    const invalidParentRef = `${prefix}:invalid-parent`;
    await publish(envelope(invalidRetiredRef, { directSource: true }));
    await publish(envelope(invalidParentRef, {
      children: [invalidRetiredRef],
    }));
    await publish(
      envelope(invalidReplacementRef),
      { recordRef: invalidRetiredRef, relation: "resolves" },
    );
    const invalidLease = randomUUID();
    await db.insert(reflectionRecordSemanticWork).values({
      recordId: invalidParentRef,
      generation: 1,
      completedGeneration: 0,
      changeReason: "dependency_lost",
      stage: "organization",
      state: "claimed",
      claimGeneration: 1,
      attemptCount: 1,
      leaseToken: invalidLease,
      leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
    });
    const invalidClaim: DurableSleepClaim = {
      ...parentClaim,
      logicalObjectRef: invalidParentRef,
      recordRef: invalidParentRef,
      leaseToken: invalidLease,
    };
    const invalidOpened = await repository.read({
      recordRef: invalidParentRef,
      readBindingRef: binding,
    });
    if (invalidOpened.status !== "available") throw new Error("invalid parent fixture did not open");
    let invalidProviderCalls = 0;
    const invalidResolver = new ExactGroundedDependencyLossResolver({
      repository,
      recordState,
      recordBindings: publications,
      eligibility,
      replacementAuthority: {
        async ensureCurrentAuthority(target) {
          const result = await readiness.ensureExactReplacementAuthority(
            invalidClaim,
            target,
            target.signal,
          );
          return result.status === "waiting"
            ? { status: "waiting", retryAt: result.retryAt }
            : { status: result.status };
        },
      },
      source: {} as never,
      invalidation: { async admit() {} },
      statements: {
        async rewrite() {
          invalidProviderCalls += 1;
          return { status: "unavailable" as const };
        },
      },
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await invalidResolver.resolve({
        claim: invalidClaim,
        record: invalidOpened.record,
        binding: bindingValue,
        maxVisitedRecords: REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy.maxVisitedRecords,
      })).toEqual({ status: "unavailable" });
    }
    expect(invalidProviderCalls).toBe(0);
    expect(await projections.readCurrent(invalidReplacementRef)).toBeNull();
  } finally {
    for (const recordRef of createdRecordRefs) {
      await repository.purge({ recordRef });
    }
    if (messageId !== undefined) {
      await db.delete(sessionMessages).where(eq(sessionMessages.id, messageId));
    }
    if (sessionId !== undefined) {
      await db.delete(sessions).where(eq(sessions.id, sessionId));
    }
    if (accessRoomId !== undefined) {
      await db.delete(rooms).where(eq(rooms.id, accessRoomId));
    }
    if (namespaceId !== undefined) {
      await db.delete(namespaces).where(eq(namespaces.id, namespaceId));
    }
    if (ownerId !== undefined) {
      await db.delete(serverAdmission).where(eq(serverAdmission.userId, ownerId));
    }
    if (humanActorId !== undefined) {
      await db.delete(actors).where(eq(actors.id, humanActorId));
    }
    if (ownerId !== undefined) {
      await db.delete(users).where(eq(users.id, ownerId));
    }
  }
}, 120_000);
