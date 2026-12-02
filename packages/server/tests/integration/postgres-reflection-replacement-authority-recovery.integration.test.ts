import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  createDirectDb,
  createPostgresJsBridgeConnection,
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
} from "@nautilo/runtime";

let db: ReturnType<typeof createDirectDb>;

beforeAll(() => {
  bootstrapTestDbInstance();
  db = createDirectDb(6);
});

afterAll(async () => {
  await db?.end();
});

test("a live parent cold-proves a large exact successor without reviving its quarantined job", async () => {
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
  let accessRoomId: string | undefined;
  let namespaceId: string | undefined;

  try {
    const identity = await handle.transaction(async tx => {
      const [owner] = await tx.query<{ id: string }>(
        `INSERT INTO users (name, email, handle)
         VALUES ('Replacement authority fixture', $1, $2)
         RETURNING id`,
        [`${prefix}@integration.test`, `replacement_${suffix.replaceAll("-", "").slice(0, 18)}`],
      );
      if (owner === undefined) throw new Error("fixture owner was not created");
      const [actor] = await tx.query<{ id: string }>(
        `INSERT INTO actors (owner_id, display_name, kind)
         VALUES ($1, 'Replacement authority fixture', 'user')
         RETURNING id`,
        [owner.id],
      );
      if (actor === undefined) throw new Error("fixture actor was not created");
      await tx.query(
        `INSERT INTO server_admission (user_id, admitted)
         VALUES ($1, true)
         ON CONFLICT (user_id) DO UPDATE SET admitted = true`,
        [owner.id],
      );
      const namespace = randomUUID();
      const room = randomUUID();
      await tx.query(
        `INSERT INTO namespaces (id, scope, label)
         VALUES ($1, 'integration', $2)`,
        [namespace, prefix],
      );
      await tx.query(
        `INSERT INTO rooms (
           id, owner_id, type, label, graph_thread_id, namespace_id,
           human_actor_ids, kind
         ) VALUES ($1, $2, 'shared', $3, $3, $4, $5::uuid[], 'access')`,
        [room, owner.id, prefix, namespace, [actor.id]],
      );
      const sessionId = randomUUID();
      await tx.query(
        `INSERT INTO sessions (id, thread_id, owner_id, room_id, message_count)
         VALUES ($1, $2, $3, $4, 1)`,
        [sessionId, prefix, owner.id, room],
      );
      const [message] = await tx.query<{ id: number }>(
        `INSERT INTO session_messages (
           session_id, role, content, fingerprint, human_turn_id
         ) VALUES ($1, 'user', $2, $3, $3)
         RETURNING id`,
        [sessionId, "Exact replacement source evidence.", prefix],
      );
      if (message === undefined) throw new Error("fixture message was not created");
      return {
        ownerId: owner.id,
        humanActorId: actor.id,
        namespaceId: namespace,
        accessRoomId: room,
        messageId: message.id,
      };
    }, { isolationLevel: "serializable" });
    ownerId = identity.ownerId;
    accessRoomId = identity.accessRoomId;
    namespaceId = identity.namespaceId;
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

    const parentLease = randomUUID();
    await handle.query(
      `INSERT INTO reflection_record_semantic_work (
         record_id, generation, completed_generation, change_reason, stage,
         state, claim_generation, attempt_count, lease_token, lease_expires_at
       ) VALUES ($1, 1, 0, 'dependency_lost', 'organization', 'claimed',
                 1, 1, $2, now() + interval '10 minutes')`,
      [parentRef, parentLease],
    );
    await handle.query(
      `INSERT INTO reflection_record_semantic_work (
         record_id, generation, completed_generation, change_reason, stage,
         state, attempt_count, quarantine_round, failure_code, failure_detail,
         recover_after
       ) VALUES ($1, 8, 0, 'dependency_lost', 'organization', 'quarantined',
                 8, 8, 'candidate_unavailable', 'candidate_selection_invalid',
                 now() + interval '1 day')`,
      [replacementRef],
    );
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
    const readiness = new DurableRecordSemanticReadiness({
      coldProof: new PostgresColdAuthorityProof({
        handle,
        selection,
        key,
        commitments: authorityCommitments,
        sourceFingerprints: {
          memory: () => { throw new Error("unexpected Memory source"); },
          profileSoul: () => { throw new Error("unexpected profile source"); },
        },
      }),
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
        maxVisitedRecords: 512,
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
    const [quarantined] = await handle.query<{
      generation: number;
      state: string;
      failure_detail: string;
    }>(
      `SELECT generation, state, failure_detail
         FROM reflection_record_semantic_work
        WHERE record_id = $1`,
      [replacementRef],
    );
    expect(quarantined).toEqual({
      generation: 8,
      state: "quarantined",
      failure_detail: "candidate_selection_invalid",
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
    await handle.query(
      `INSERT INTO reflection_record_semantic_work (
         record_id, generation, completed_generation, change_reason, stage,
         state, claim_generation, attempt_count, lease_token, lease_expires_at
       ) VALUES ($1, 1, 0, 'dependency_lost', 'organization', 'claimed',
                 1, 1, $2, now() + interval '10 minutes')`,
      [invalidParentRef, invalidLease],
    );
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
        maxVisitedRecords: 512,
      })).toEqual({ status: "unavailable" });
    }
    expect(invalidProviderCalls).toBe(0);
    expect(await projections.readCurrent(invalidReplacementRef)).toBeNull();
  } finally {
    for (const recordRef of createdRecordRefs) {
      await repository.purge({ recordRef });
    }
    await handle.query(
      `DELETE FROM session_messages
        WHERE session_id IN (SELECT id FROM sessions WHERE thread_id = $1)`,
      [prefix],
    );
    await handle.query("DELETE FROM sessions WHERE thread_id = $1", [prefix]);
    if (accessRoomId !== undefined) {
      await handle.query("DELETE FROM rooms WHERE id = $1", [accessRoomId]);
    }
    if (namespaceId !== undefined) {
      await handle.query("DELETE FROM namespaces WHERE id = $1", [namespaceId]);
    }
    if (ownerId !== undefined) {
      await handle.query("DELETE FROM users WHERE id = $1", [ownerId]);
    }
  }
}, 120_000);
