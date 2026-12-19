import { randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import {
  actors,
  and,
  getSharedDirectDb,
  createPostgresJsBridgeConnection,
  eq,
  memories,
  memoryNamespaces,
  namespaces,
  reflectionRecordSemanticWork,
  roomMembers,
  rooms,
  serverAdmission,
  sessionMessages,
  sessions,
  users,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import { DurableSleepSourceOwnerDisabledError } from "@nautilo/reflection";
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
  reconcileRecordAuthority,
  stenographerMessageObservationFingerprint,
  verifyRecordProductPostgresHandle,
} from "@nautilo/reflection-bridge/server";
import {
  CanonicalRoomNamespaceSourceAuthority,
  createCanonicalRecordAccessAudience,
  createRecordProductPostgresConnection,
  createCanonicalSameRoomBindingPorts,
  REFLECTION_SEMANTIC_RUNTIME_POLICY_V1,
} from "@nautilo/runtime";

test("E358 shared replacement proof survives worker takeover and rejects revoked access without reviving quarantined work", async () => {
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
  const materializedNamespace = randomUUID();
  const materializedRoom = randomUUID();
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
      await tx.insert(roomMembers).values({ roomId: room, actorId: actor.id, roomRole: "admin" });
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
    for (let index = 0; index < 310; index += 1) {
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
    const isolationSeen = new Set<string>();
    const installationLevels: string[] = [];
    let inspectIsolation = false;
    let beforeSerializableInstall: (() => Promise<void>) | undefined;
    const productionConnection = createRecordProductPostgresConnection(db);
    const proofHandle = await verifyRecordProductPostgresHandle({
      query: productionConnection.query.bind(productionConnection),
      async transaction(use, options) {
        if (!inspectIsolation) return productionConnection.transaction(use, options);
        if (options.isolationLevel === "serializable") await beforeSerializableInstall?.();
        return productionConnection.transaction(async tx => {
          const [setting] = await tx.query<{level: string}>("SELECT current_setting('transaction_isolation') AS level");
          const level = setting!.level;
          isolationSeen.add(level);
          return use({query(statement, parameters) {
            if (/insert into "reflection_record_authority_projections"/i.test(statement)) installationLevels.push(level);
            return tx.query(statement, parameters);
          }});
        }, options);
      },
    });
    const newWorker = () => new PostgresColdAuthorityProof({
      handle: proofHandle,
      selection,
      key,
      commitments: authorityCommitments,
      sourceFingerprints: {
        memory: () => { throw new Error("unexpected Memory source"); },
        profileSoul: () => { throw new Error("unexpected profile source"); },
      },
    });
    const coldProof = newWorker();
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

    // Production may materialize an equivalent audience in a different
    // access Room. Both the original and the new room must be checked.
    await db.insert(namespaces).values({id: materializedNamespace, scope: "integration", label: prefix});
    await db.insert(rooms).values({
      id: materializedRoom, namespaceId: materializedNamespace, ownerId: identity.ownerId,
      type: "shared", kind: "access", label: prefix, graphThreadId: `${prefix}:materialized`,
      humanActorIds: [identity.humanActorId],
    });
    await db.insert(roomMembers).values({
      roomId: materializedRoom, actorId: identity.humanActorId, roomRole: "admin",
    });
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
        accessNamespaceId: materializedNamespace,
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
    // The neighboring projection changed its tuple identity, but this ordinary
    // record still opens for the identical audience from unchanged source data.
    expect(await coldProof.runExactReplacement(parentClaim, target, async () => "progress")).toBe("progress");
    await handle.query("UPDATE rooms SET namespace_access_revision=namespace_access_revision+1 WHERE id=$1", [identity.accessRoomId]);
    await ageCheckpoint();
    let visitsWithStaleEvidence = 0;
    expect(await coldProof.runExactReplacement(parentClaim, target, async () => {
      visitsWithStaleEvidence++;
      return "progress";
    })).toBe("changed");
    expect(visitsWithStaleEvidence).toBe(0);
    // The revision bump also revokes the old audience. Repair the independent
    // current child before asking the replacement resolver to reuse it.
    const dirty = await projections.readCurrent(currentRef);
    expect(dirty?.processingState).toBe("dirty");
    expect(await publications.read(currentRef)).toBeNull();
    const repairAuthority = async (recordRef: string) => {
      const current = await projections.readCurrent(recordRef);
      if (!current) throw new Error("missing source projection");
      const [repair] = await projections.claimDueReconciliations(1, {
        recordRef, sourceChangeGeneration: current.sourceChangeGeneration,
      });
      if (!repair) throw new Error("missing source reconciliation");
      return reconcileRecordAuthority({
        ...repair, workBindingRef: binding, maxOperations: 256,
      }, {
        selection, projections, accessAudiences, commitments: authorityCommitments,
        sourceAuthority: new CanonicalRoomNamespaceSourceAuthority(),
      });
    };
    expect(await repairAuthority(currentRef)).toMatchObject({status: "applied"});

    let beforeInstall: (() => Promise<void>) | undefined;
    let afterInstall: (() => Promise<void>) | undefined;
    const readiness = new DurableRecordSemanticReadiness({
      coldProof: {
        run: (claim, visit, options) => coldProof.run(claim, visit, options),
        runExactReplacement: (claim, target, visit, options) => coldProof.runExactReplacement(claim, target,
          cells => visit({ ...cells, async install(input) {
            const result = await cells.install(input);
            if (result === "installed") await afterInstall?.();
            return result;
          } }), options),
      },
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
        accessAudiences: {
          readExactSet: ids => accessAudiences.readExactSet(ids),
          async resolveOrCreateExact(humans) {
            const access = await accessAudiences.resolveOrCreateExact(humans);
            await beforeInstall?.();
            return access;
          },
        },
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

    // E358: 113 independent parent leases encounter the same missing projection
    // with 310 recorded exposures. Synthetic data exercises the real PG store.
    const sharedTarget = { recordRef: `${prefix}:E358`, processingGeneration: 1 };
    await publish(envelope(sharedTarget.recordRef, { exposures: chain }));
    const parents: DurableSleepClaim[] = [];
    for (let index = 0; index < 113; index++) {
      const recordRef = `${prefix}:E358-parent:${index}`;
      await publish(envelope(recordRef, { exposures: [sharedTarget.recordRef] }));
      parents.push({ ...parentClaim, recordRef, logicalObjectRef: recordRef, leaseToken: randomUUID() });
    }
    await db.insert(reflectionRecordSemanticWork).values(parents.map(parent => ({
      recordId: parent.recordRef, generation: parent.generation, completedGeneration: 0,
      changeReason: parent.changeReason, stage: parent.stage, state: "claimed" as const,
      claimGeneration: parent.generation, attemptCount: 1, leaseToken: parent.leaseToken,
      leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
    })));
    const first = parents[0]!;
    const successor = parents[1]!;
    const peer = newWorker();
    const unexpectedVisit = async (): Promise<never> => { throw new Error("duplicate or unfenced proof"); };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = coldProof.runExactReplacement(first, sharedTarget, async cells => {
      entered.resolve();
      await release.promise;
      await cells.set("state", "worker-marker", first.recordRef);
      return "progress";
    });
    try {
      await entered.promise;
      expect(await peer.runExactReplacement(successor, sharedTarget, unexpectedVisit)).toBe("waiting");
    } finally {
      release.resolve();
      expect(await holding).toBe("progress");
    }
    for (const parent of parents.slice(1)) {
      expect(await peer.runExactReplacement(parent, sharedTarget, unexpectedVisit)).toBe("waiting");
    }
    const [waiters] = await handle.query<{n: number}>(`SELECT count(*)::int AS n
      FROM reflection_record_semantic_work w JOIN reflection_record_cold_proof_cells owner
        ON owner.proof_target_key=w.waiting_proof_target
      WHERE owner.root_record_id=$1 AND w.waiting_proof_generation=w.generation`, [first.recordRef]);
    expect(waiters?.n).toBe(112);
    // The first worker stops. Its live semantic lease alone cannot bypass the
    // new proof owner after takeover; the new owner gets its own empty scratch.
    await handle.query(`UPDATE reflection_record_cold_proof_cells
      SET proof_owner_until = statement_timestamp() - interval '1 second'
      WHERE root_record_id = $1 AND proof_target_key IS NOT NULL`, [first.recordRef]);
    await db.update(reflectionRecordSemanticWork).set({state: "checkpointed", claimGeneration: null,
      leaseToken: null, leaseExpiresAt: null, waitingReason: "authority", nextAttemptAt: new Date()})
      .where(eq(reflectionRecordSemanticWork.recordId, first.recordRef));
    expect(await peer.runExactReplacement(successor, sharedTarget, unexpectedVisit)).toBe("waiting");
    await db.update(reflectionRecordSemanticWork).set({state: "claimed", claimGeneration: 1,
      leaseToken: first.leaseToken, leaseExpiresAt: new Date(Date.now() + 600_000),
      waitingReason: null, nextAttemptAt: null}).where(eq(reflectionRecordSemanticWork.recordId, first.recordRef));
    expect(await peer.runExactReplacement(successor, sharedTarget, unexpectedVisit)).toBe("waiting");
    // A worker that stops making progress cannot keep the target forever,
    // even if its process still holds a nominally live semantic lease.
    await handle.query(`UPDATE reflection_record_cold_proof_cells
      SET proof_owner_until = statement_timestamp() - interval '4 minutes'
      WHERE root_record_id = $1 AND proof_target_key IS NOT NULL`, [first.recordRef]);
    expect(await peer.runExactReplacement(successor, sharedTarget, async cells => {
      expect(await cells.get("state", "worker-marker")).toBeNull();
      await cells.set("state", "worker-marker", successor.recordRef);
      return "progress";
    })).toBe("progress");
    expect(await coldProof.runExactReplacement(first, sharedTarget, unexpectedVisit)).toBe("waiting");
    const replacementLease = randomUUID();
    await db.update(reflectionRecordSemanticWork).set({leaseToken: replacementLease})
      .where(eq(reflectionRecordSemanticWork.recordId, successor.recordRef));
    expect(await peer.runExactReplacement(successor, sharedTarget, unexpectedVisit)).toBe("waiting");
    let resumed = { ...successor, leaseToken: replacementLease };
    expect(await newWorker().runExactReplacement(resumed, sharedTarget, async cells => {
      expect(await cells.get("state", "worker-marker")).toBe(successor.recordRef);
      return "progress";
    })).toBe("progress");

    const prove = () => readiness.ensureExactReplacementAuthority(resumed, sharedTarget);
    expect((await prove()).status).toBe("waiting");
    const [receipts] = await handle.query<{n: number}>(`SELECT count(*)::int AS n FROM reflection_record_cold_proof_cells
      WHERE root_record_id=$1 AND kind='readset'`, [resumed.recordRef]);
    expect(Number(receipts?.n)).toBeGreaterThan(0);
    // Revoke after all graph evidence has been collected and the exact room
    // resolved, immediately before the serializable publication recheck.
    let revoked = false;
    beforeInstall = async () => {
      await db.update(users).set({disabledAt: new Date()}).where(eq(users.id, identity.ownerId));
      revoked = true;
      beforeInstall = undefined;
    };
    const waitForDisabledOwner = async (advance = prove) => {
      for (let poll = 0; poll < 32; poll++) {
        try {
          expect((await advance()).status).toBe("waiting");
        } catch (error) {
          if (!(error instanceof DurableSleepSourceOwnerDisabledError)) throw error;
          return;
        }
      }
      throw new Error("revoked proof did not report the disabled owner");
    };
    await waitForDisabledOwner();
    expect(revoked).toBe(true);
    expect(await projections.readCurrent(sharedTarget.recordRef)).toBeNull();
    expect(providerCalls).toBe(1);
    await db.update(users).set({disabledAt: null}).where(eq(users.id, identity.ownerId));
    // Revoke between the repeatable-read scratch snapshot and its fresh
    // serializable publication. Earlier checked inputs must grant nothing.
    inspectIsolation = true;
    let revokedAtHandoff = false;
    beforeSerializableInstall = async () => {
      beforeSerializableInstall = undefined;
      revokedAtHandoff = true;
      await db.update(users).set({disabledAt: new Date()}).where(eq(users.id, identity.ownerId));
    };
    await waitForDisabledOwner();
    expect(revokedAtHandoff).toBe(true);
    expect(await projections.readCurrent(sharedTarget.recordRef)).toBeNull();
    expect(installationLevels).toEqual([]);
    expect(isolationSeen).toEqual(new Set(["repeatable read", "serializable"]));
    await db.update(users).set({disabledAt: null}).where(eq(users.id, identity.ownerId));
    // Stop the worker after it has applied the real projection CAS, but
    // before the surrounding transaction can commit. Its expired lease must
    // roll back that publication as well as the new proof checkpoint.
    let appliedBeforeExpiry = false;
    beforeInstall = async () => {
      await handle.query(`UPDATE reflection_record_semantic_work
        SET lease_expires_at=clock_timestamp()+interval '2 seconds' WHERE record_id=$1`, [resumed.recordRef]);
      beforeInstall = undefined;
    };
    afterInstall = async () => {
      appliedBeforeExpiry = true;
      await handle.query(`SELECT pg_sleep(greatest(0,extract(epoch from
        (lease_expires_at-clock_timestamp())))::float8 + 0.02)
        FROM reflection_record_semantic_work WHERE record_id=$1`, [resumed.recordRef]);
      afterInstall = undefined;
    };
    for (let poll = 0; poll < 32 && !appliedBeforeExpiry; poll++) {
      expect((await prove()).status).toBe("waiting");
    }
    expect(appliedBeforeExpiry).toBe(true);
    expect(await projections.readCurrent(sharedTarget.recordRef)).toBeNull();
    const expired = resumed;
    resumed = {...expired, leaseToken: randomUUID()};
    await db.update(reflectionRecordSemanticWork).set({
      leaseToken: resumed.leaseToken, leaseExpiresAt: new Date(Date.now() + 600_000),
    }).where(eq(reflectionRecordSemanticWork.recordId, resumed.recordRef));
    expect(await coldProof.runExactReplacement(expired, sharedTarget, unexpectedVisit)).toBe("waiting");
    let installed = false;
    for (let poll = 0; poll < 32 && !installed; poll++) {
      const result = await prove();
      expect(result.status).not.toBe("unavailable");
      installed = result.status === "ready";
    }
    expect(installed).toBe(true);
    expect(installationLevels.length).toBeGreaterThanOrEqual(2);
    expect(new Set(installationLevels)).toEqual(new Set(["serializable"]));
    for (const parent of [first, resumed, ...parents.slice(2)]) {
      expect(await readiness.ensureExactReplacementAuthority(parent, sharedTarget)).toEqual({status: "ready"});
    }
    expect(await coldProof.runExactReplacement(first, sharedTarget, unexpectedVisit)).toBe("changed");
    expect(providerCalls).toBe(1);

    expect(await projections.block({blockRef: `${prefix}:revoked`,
      recordRef: sharedTarget.recordRef, disposition: "blocked"})).toBe("applied");
    expect(await readiness.ensureExactReplacementAuthority(first, sharedTarget)).toMatchObject({status: "unavailable"});
    expect(await eligibility.check({ recordRef: sharedTarget.recordRef,
      invocationAudience: bindingValue.invocationAudience })).toMatchObject({status: "unavailable"});
    expect(providerCalls).toBe(1);

    // Different roots can commit their private checkpoints concurrently. Neither
    // checkpoint can authorize publication, even when it survives a takeover.
    const roots: DurableSleepClaim[] = [];
    for (const label of ["ordinary-a", "ordinary-b"]) {
      const ref = `${prefix}:${label}`;
      await publish(envelope(ref, { directSource: true }));
      const root = { ...parentClaim, recordRef: ref, logicalObjectRef: ref, leaseToken: randomUUID() };
      roots.push(root);
      await db.insert(reflectionRecordSemanticWork).values({
        recordId: ref, generation: 1, completedGeneration: 0, changeReason: root.changeReason,
        stage: root.stage, state: "claimed", claimGeneration: 1, attemptCount: 1,
        leaseToken: root.leaseToken, leaseExpiresAt: new Date(Date.now() + 600_000),
      });
    }
    const bothEntered = Promise.withResolvers<void>();
    let enteredCount = 0;
    isolationSeen.clear();
    installationLevels.length = 0;
    expect(await Promise.all(roots.map(root => coldProof.run(root, async cells => {
      await cells.set("state", "ordinary-marker", root.recordRef);
      if (++enteredCount === roots.length) bothEntered.resolve();
      await bothEntered.promise;
      return "progress";
    }, { replayableTraversal: true })))).toEqual(["progress", "progress"]);
    expect(isolationSeen).toEqual(new Set(["repeatable read"]));
    const [revocable, oldWorker] = roots;
    let disabledDuringReplay = false;
    beforeSerializableInstall = async () => {
      beforeSerializableInstall = undefined;
      disabledDuringReplay = true;
      await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, identity.ownerId));
    };
    await waitForDisabledOwner(() => readiness.ensureAuthority(revocable!));
    expect(disabledDuringReplay).toBe(true);
    expect(await projections.readCurrent(revocable!.recordRef)).toBeNull();
    await db.update(users).set({ disabledAt: null }).where(eq(users.id, identity.ownerId));
    const currentWorker = { ...oldWorker!, leaseToken: randomUUID() };
    let takenOver = false;
    beforeSerializableInstall = async () => {
      beforeSerializableInstall = undefined;
      takenOver = true;
      await db.update(reflectionRecordSemanticWork).set({ leaseToken: currentWorker.leaseToken })
        .where(eq(reflectionRecordSemanticWork.recordId, currentWorker.recordRef));
    };
    for (let n = 0; n < 8 && !takenOver; n++) {
      expect((await readiness.ensureAuthority(oldWorker!)).status).not.toBe("ready");
    }
    expect(takenOver).toBe(true);
    expect(await projections.readCurrent(currentWorker.recordRef)).toBeNull();
    expect(installationLevels).toEqual([]);
    let rootReady = false;
    for (let n = 0; n < 8 && !rootReady; n++) {
      rootReady = (await readiness.ensureAuthority(currentWorker)).status === "ready";
    }
    expect(rootReady).toBe(true);
    expect(installationLevels.length).toBeGreaterThan(0);
    expect(new Set(installationLevels)).toEqual(new Set(["serializable"]));
    expect((await projections.readCurrent(currentWorker.recordRef))?.processingState).toBe("current");
    expect(providerCalls).toBe(1);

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

    // A session survives its owner's departure. Its messages and their
    // exposure-only parents must remain withheld after permission repair.
    const formerOwner = randomUUID();
    const messageRef = prefix + ":former-owner";
    const messageParent = messageRef + ":parent";
    await db.insert(users).values({id: formerOwner, name: "Former session owner"});
    try {
      await db.update(sessions).set({ownerId: formerOwner}).where(eq(sessions.id, identity.sessionId));
      await publish(envelope(messageRef, {directSource: true}));
      await publish(envelope(messageParent, {exposures: [messageRef]}));
      const refs = [messageRef, messageParent];
      for (const recordRef of refs) {
        expect(await projections.installInitialClosure({
          recordRef, closureGeneration: 1, terminalAuthorityLeafHandles: [identity.namespaceId],
        })).toBe("installed");
        expect(await repairAuthority(recordRef)).toMatchObject({status: "applied"});
      }
      await db.update(users).set({disabledAt: new Date()}).where(eq(users.id, formerOwner));
      for (const recordRef of refs) {
        expect(await publications.read(recordRef)).toBeNull();
        expect(await repairAuthority(recordRef)).toEqual({status: "unavailable", reason: "source_unavailable"});
        expect(await publications.read(recordRef)).toBeNull();
      }
      await db.update(users).set({disabledAt: null}).where(eq(users.id, formerOwner));
      for (const recordRef of refs) {
        expect(await repairAuthority(recordRef)).toMatchObject({status: "applied"});
        expect(await publications.read(recordRef)).not.toBeNull();
      }
    } finally {
      await db.update(sessions).set({ownerId: identity.ownerId}).where(eq(sessions.id, identity.sessionId));
      await db.delete(users).where(eq(users.id, formerOwner));
    }

    // Losing the original Memory edge must withhold a direct Record and its
    // exposure-only ancestor, even if an equally broad attachment survives.
    const memoryId = randomUUID();
    const memoryRecord = envelope(`${prefix}:memory`);
    const memoryParent = envelope(`${prefix}:memory-parent`, {exposures: [memoryRecord.recordRef]});
    await db.insert(memories).values({id: memoryId, content: "Attachment fixture", contentRevision: 1});
    try {
      const edge = {memoryId, namespaceId: identity.namespaceId};
      await db.insert(memoryNamespaces).values([edge, {memoryId, namespaceId: materializedNamespace}]);
      await publish({...memoryRecord, semantic: {...memoryRecord.semantic, sourceDependencies: [{
        sourceKind: "memory", logicalSourceRef: `memory:${memoryId}`, observedRevision: "1",
        observedContentFingerprint: "fixture", authorityBearing: true, terminalAuthorityLeafHandle: identity.namespaceId,
      }]}});
      await publish(memoryParent);
      const refs = [memoryRecord.recordRef, memoryParent.recordRef];
      for (const recordRef of refs) {
        expect(await projections.installInitialClosure({
          recordRef, closureGeneration: 1, terminalAuthorityLeafHandles: [identity.namespaceId],
        })).toBe("installed");
        expect(await repairAuthority(recordRef)).toMatchObject({status: "applied"});
      }
      await db.delete(memoryNamespaces).where(and(
        eq(memoryNamespaces.memoryId, memoryId), eq(memoryNamespaces.namespaceId, identity.namespaceId),
      ));
      for (const recordRef of refs) {
        expect(await publications.read(recordRef)).toBeNull();
        expect(await repairAuthority(recordRef)).toEqual({status: "unavailable", reason: "source_unavailable"});
      }
      await db.insert(memoryNamespaces).values(edge);
      for (const recordRef of refs) {
        expect(await repairAuthority(recordRef)).toMatchObject({status: "applied"});
        expect(await publications.read(recordRef)).not.toBeNull();
      }
      expect(providerCalls).toBe(1);
    } finally {
      await db.delete(memories).where(eq(memories.id, memoryId));
    }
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
    await db.delete(rooms).where(eq(rooms.id, materializedRoom));
    await db.delete(namespaces).where(eq(namespaces.id, materializedNamespace));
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
