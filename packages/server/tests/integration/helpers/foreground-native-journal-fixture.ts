import { randomUUID } from "node:crypto";
import {
  actors, agents, and, eq, inArray, inviteRedemptions, invites, isNotNull, isNull, namespaces,
  reflectionRecordPayloadRepresentationHeads, reflectionRecordPayloadRepresentations,
  reflectionRecords, roomEventRollups, roomEvents, roomJournalBatches, roomJournalState, roomMembers,
  rooms, serverAdmission, sessionMessages, sessions, sql, users, type DirectDatabase,
} from "@nautilo/db";
import {
  buildStenographerRecordPublication, createHmacAuthorityProjectionCheckpointPort,
  createHmacRecordRequestCommitmentPort, encodeDurableRecordEnvelope,
  executeTypedRecordProductQuery, PostgresAuthorityProjectionStore, PostgresRecordProductStore,
  reconcileRecordAuthority, recordProductTypedDb, verifyRecordProductPostgresHandle,
} from "@nautilo/reflection-bridge/server";
import {
  CanonicalRoomNamespaceSourceAuthority, compactionModelExposureDependencies,
  createCanonicalRecordAccessAudience, createNativeStenographerExtractionPublisher,
  createRecordProductPostgresConnection, extractionModelExposureDependencies, publishCompaction, reflectionMessageSourceFingerprint,
  tryClaimCompactionRoom, tryClaimRoom, type StenographerOperation,
} from "@nautilo/runtime";
import {
  resolveCurrentRecordRepositorySelection, resolveCurrentReflectionCommitmentKey,
} from "../../../src/reflection/record-repository-selection";

const seedTime = new Date("2025-01-02T03:04:05.000Z");
const extractor = "m219-v1";
const model = "openai:gpt-4.1-mini";
const protectedTail = 50;
const retiredCount = 2;
// Matches the persisted Stenographer batch contract (room_journal_batches_operation_count).
const operationsPerExtraction = 5;

export const journalFixtureSeed = "ordinary-native-journal-v1";
const summaryIntro = "In the compacted history, the team chose Copper Harbor as the delivery site. ";
const summaryEnding = " The team confirmed the delivery site.";
export const journalFixtureRollup = summaryIntro
  + "The project keeps synthetic stock for the summer release. ".repeat(70)
    .slice(0, 3_877 - summaryIntro.length - summaryEnding.length)
  + summaryEnding;

export function journalFixtureTailStatement(position: number): string {
  return `Recent synthetic update ${String(position).padStart(3, "0")} about packing the shipment`;
}

export async function readForegroundNativeJournalFixture(db: DirectDatabase, roomId: string) {
  const records = await db.select({
    ref: reflectionRecords.recordId, generation: reflectionRecords.processingGeneration,
    lifecycle: reflectionRecords.lifecycle, status: roomEvents.status,
    sequence: roomEvents.sequence, bytes: reflectionRecordPayloadRepresentations.plaintextPayloadBytes,
  }).from(roomEvents)
    .innerJoin(reflectionRecords, eq(reflectionRecords.recordId, roomEvents.recordId))
    .innerJoin(reflectionRecordPayloadRepresentationHeads, and(
      eq(reflectionRecordPayloadRepresentationHeads.recordId, roomEvents.recordId),
      eq(reflectionRecordPayloadRepresentationHeads.representation, "ordinary"),
    ))
    .innerJoin(reflectionRecordPayloadRepresentations, and(
      eq(reflectionRecordPayloadRepresentations.recordId, roomEvents.recordId),
      eq(reflectionRecordPayloadRepresentations.representation, "ordinary"),
      eq(reflectionRecordPayloadRepresentations.representationGeneration, reflectionRecordPayloadRepresentationHeads.currentRepresentationGeneration),
    ))
    .where(eq(roomEvents.roomId, roomId))
    .orderBy(roomEvents.sequence);
  const rollups = await db.select().from(roomEventRollups).where(eq(roomEventRollups.roomId, roomId))
    .orderBy(roomEventRollups.throughEventSequence);
  return { rollups, records: records.map(({ bytes, ...record }) => ({ ...record, bytes: bytes?.byteLength ?? 0 })) };
}

/** Production-native publication and compaction with deterministic synthetic model output. */
export async function makeForegroundNativeJournalFixture(db: DirectDatabase, options: {
  readonly label: string;
  readonly history: number;
  readonly tail: number;
  readonly sourcesPerBatch: number;
  readonly historyPerCompaction?: number;
  readonly keep?: boolean;
  readonly qaHumanHandle?: string;
  readonly bulkHistory?: boolean;
  readonly addPeer?: boolean;
}) {
  const suffix = randomUUID();
  const label = `${journalFixtureSeed} ${options.label}`;
  const roomId = randomUUID();
  const { user, human, agent, agentActor, namespace, session, humanActorIds, peer } = await db.transaction(async tx => {
    const qaHandle = options.qaHumanHandle;
    const qaHuman = qaHandle === undefined ? [] : await tx.select({ actorId: actors.id })
      .from(users)
      .innerJoin(actors, and(eq(actors.ownerId, users.id), eq(actors.kind, "user")))
      .innerJoin(serverAdmission, and(eq(serverAdmission.userId, users.id), eq(serverAdmission.admitted, true)))
      .innerJoin(inviteRedemptions, eq(inviteRedemptions.userId, users.id))
      .innerJoin(invites, eq(invites.id, inviteRedemptions.inviteId))
      .where(and(eq(users.handle, qaHandle), isNull(users.disabledAt), eq(invites.kind, "server"),
        eq(invites.displayName, `dev mint-user (${qaHandle})`), eq(invites.usedCount, 1),
        isNotNull(inviteRedemptions.completedAt)))
      .limit(2);
    if (qaHandle !== undefined && qaHuman.length !== 1) {
      throw new Error("Manual Journal fixture requires a proven local dev mint-user Human");
    }
    const [user] = await tx.insert(users).values({
      name: "Journal fixture Human", email: `journal-${suffix}@integration.test`,
      handle: `journal_${suffix.replaceAll("-", "").slice(0, 12)}`,
    }).returning({ id: users.id });
    const [agent] = await tx.insert(agents).values({ handle: `journal-${suffix}` })
      .returning({ id: agents.id });
    const [human, agentActor] = await tx.insert(actors).values([
      { ownerId: user!.id, displayName: "Journal fixture Human", kind: "user" },
      { ownerId: user!.id, displayName: "Journal fixture Genie", kind: "agent", agentId: agent!.id },
    ]).returning({ id: actors.id });
    const [namespace] = await tx.insert(namespaces).values({ scope: "private", label })
      .returning({ id: namespaces.id });
    let peer: { userId: string; actorId: string } | undefined;
    if (options.addPeer) {
      const [person] = await tx.insert(users).values({
        name: "Journal fixture peer", email: `journal-peer-${suffix}@integration.test`,
        handle: `journal_peer_${suffix.replaceAll("-", "").slice(0, 12)}`,
      }).returning({ id: users.id });
      const [actor] = await tx.insert(actors).values({
        ownerId: person!.id, kind: "user", displayName: "Journal fixture peer",
      }).returning({ id: actors.id });
      await tx.insert(serverAdmission).values({ userId: person!.id, admitted: true });
      peer = { userId: person!.id, actorId: actor!.id };
    }
    const humanActorIds = [human!.id, ...qaHuman.map(row => row.actorId), ...(peer ? [peer.actorId] : [])];
    await tx.insert(serverAdmission).values({ userId: user!.id, admitted: true });
    await tx.insert(rooms).values({
      id: roomId, ownerId: user!.id, type: "private", label, graphThreadId: `room:${roomId}`,
      namespaceId: namespace!.id, humanActorIds, createdBy: human!.id,
    });
    await tx.insert(roomMembers).values([
      { roomId, actorId: human!.id, roomRole: "admin", joinedAt: seedTime },
      { roomId, actorId: agentActor!.id, roomRole: "member", joinedAt: seedTime },
      ...qaHuman.map(row => ({ roomId, actorId: row.actorId, roomRole: "admin" as const, joinedAt: seedTime })),
      ...(peer ? [{ roomId, actorId: peer.actorId, roomRole: "member" as const, joinedAt: seedTime }] : []),
    ]);
    const [session] = await tx.insert(sessions).values({
      threadId: `journal:${roomId}`, ownerId: user!.id, personaId: "owner",
      agentId: agent!.id, roomId, channel: "electron",
    }).returning({ id: sessions.id });
    await tx.insert(roomJournalState).values({
      roomId, extractorVersion: extractor, historicalBackfillStatus: "not_needed",
      createdAt: seedTime, updatedAt: seedTime,
    });
    if (!user || !agent || !human || !agentActor || !namespace || !session) {
      throw new Error("Synthetic Journal Room insert returned incomplete identity");
    }
    return { user, human, agent, agentActor, namespace, session, humanActorIds, peer };
  });

  let access: { accessRoomId: string; accessNamespaceId: string } | undefined;
  const cleanup = async (failed = false) => {
    if (options.keep && !failed) return;
    await db.transaction(async tx => {
      const published = await tx.select({ ref: roomEvents.recordId }).from(roomEvents)
        .where(eq(roomEvents.roomId, roomId));
      const refs = published.flatMap(row => row.ref === null ? [] : [row.ref]);
      await tx.delete(sessionMessages).where(eq(sessionMessages.sessionId, session.id));
      await tx.delete(sessions).where(eq(sessions.id, session.id));
      await tx.delete(roomMembers).where(eq(roomMembers.roomId, roomId));
      await tx.delete(rooms).where(eq(rooms.id, roomId));
      if (refs.length > 0) {
        await tx.update(reflectionRecords).set({ disposition: "purged" })
          .where(inArray(reflectionRecords.recordId, refs));
        await tx.delete(reflectionRecordPayloadRepresentationHeads)
          .where(inArray(reflectionRecordPayloadRepresentationHeads.recordId, refs));
        await tx.delete(reflectionRecordPayloadRepresentations)
          .where(inArray(reflectionRecordPayloadRepresentations.recordId, refs));
      }
      if (access) {
        await tx.delete(roomMembers).where(eq(roomMembers.roomId, access.accessRoomId));
        await tx.delete(rooms).where(eq(rooms.id, access.accessRoomId));
        await tx.delete(namespaces).where(eq(namespaces.id, access.accessNamespaceId));
      }
      await tx.delete(namespaces).where(eq(namespaces.id, namespace.id));
      await tx.delete(actors).where(inArray(actors.id, [human.id, agentActor.id]));
      await tx.delete(agents).where(eq(agents.id, agent.id));
      await tx.delete(users).where(eq(users.id, user.id));
      if (peer) {
        await tx.delete(actors).where(eq(actors.id, peer.actorId));
        await tx.delete(users).where(eq(users.id, peer.userId));
      }
    });
  };

  try {
    const commitmentKey = resolveCurrentReflectionCommitmentKey();
    const selection = resolveCurrentRecordRepositorySelection();
    const handle = await verifyRecordProductPostgresHandle(createRecordProductPostgresConnection(db));
    const product = new PostgresRecordProductStore(handle);
    const commitments = createHmacRecordRequestCommitmentPort(commitmentKey);
    const publisher = await createNativeStenographerExtractionPublisher({
      db, commitmentKey, semanticCommitmentKey: commitmentKey,
      selection,
    });
    let batch = 0;
    let lastSourceId = 0;
    type Event = Omit<Extract<StenographerOperation, { op: "append" }>, "sourceMessageIds">
      | Omit<Extract<StenographerOperation, { op: "supersede" }>, "sourceMessageIds">;
    const publishBatch = async (events: readonly Event[]) => {
      batch++;
      const sourceTime = new Date(seedTime.getTime() + batch * 60 * 60_000);
      // One conversational turn plus tool output makes a single quiet batch.
      const source = await db.insert(sessionMessages).values(transcriptRows(sourceTime))
        .returning({ id: sessionMessages.id });
      const now = new Date(sourceTime.getTime() + 30 * 60_000);
      const claim = await tryClaimRoom(db, roomId, now);
      if (claim === null || claim.plan.throughMessageIdInclusive !== source.at(-1)?.id) {
        throw new Error("Synthetic Journal extraction did not claim the full source batch");
      }
      // The scripted extractor observes only this transcript batch. Keep
      // its actual input exposure in the envelopes, with one cited source
      // per observation, so big payloads do not depend on oversized text.
      const modelExposureDependencies = extractionModelExposureDependencies({
        ...claim, priorContextRows: [], latestRollup: null, visibleEvents: [],
      });
      if (!modelExposureDependencies) throw new Error("Synthetic extraction is missing model exposure");
      const ops = events.map(event => ({ ...event, sourceMessageIds: [source[0]!.id] }));
      const result = await publisher.publishExtraction({
        claim, operations: ops, modelId: model, now, modelExposureDependencies,
      });
      if (!result.published || result.eventsWritten !== ops.length) {
        throw new Error("Synthetic Journal extraction did not publish every native Record");
      }
      return { now, sourceId: source[0]!.id, throughMessageId: claim.plan.throughMessageIdInclusive };
    };
    const transcriptRows = (createdAt: Date) => Array.from({ length: options.sourcesPerBatch }, (_, index) => ({
      sessionId: session.id, role: index === 0 ? "user" : "tool",
      content: index === 0 ? "Record the synthetic shipping plan." : `Synthetic inventory row ${index}.`,
      fingerprint: `fp:v1:${index === 0 ? "human" : "tool"}:${suffix}:${batch}:${index}`,
      createdAt,
    }));
    const publishHistoricalBatch = async (events: readonly Event[], sequence: number) => {
      batch++;
      const createdAt = new Date(seedTime.getTime() + batch * 60 * 60_000);
      return handle.transaction(async tx => {
        await executeTypedRecordProductQuery(tx, recordProductTypedDb.select({
          writer_version: sql<string>`set_config('nautilo.stenographer_writer_version', '2', true)`.as("writer_version"),
        }).from(sql`(values (1)) as once`));
        const source = await executeTypedRecordProductQuery(tx, recordProductTypedDb.insert(sessionMessages)
          .values(transcriptRows(createdAt)).returning({ id: sessionMessages.id, content: sessionMessages.content }));
        const first = source[0];
        const last = source.at(-1);
        if (!first || !last) throw new Error("Synthetic historical extraction has no Messages");
        const sourceId = first.id;
        const [claim] = await executeTypedRecordProductQuery(tx, recordProductTypedDb.insert(roomJournalBatches).values({
          roomId, fromMessageIdExclusive: lastSourceId, throughMessageIdInclusive: last.id,
          extractorVersion: extractor, observationPublicationVersion: 2, status: "completed",
          attemptCount: 1, operationCount: events.length, completedAt: createdAt, createdAt, modelId: model,
        }).returning({ id: roomJournalBatches.id }));
        if (!claim) throw new Error("Synthetic completed batch not persisted");
        const sources = source.map(message => ({
          messageId: message.id, editRevision: 0,
          observedContentFingerprint: reflectionMessageSourceFingerprint({ id: message.id, editRevision: 0, content: message.content! }),
        }));
        const modelExposureDependencies = sources.map(message => ({
          kind: "source" as const, sourceKind: "message" as const, logicalSourceRef: `message:${message.messageId}`,
          observedRevision: "0", observedContentFingerprint: message.observedContentFingerprint,
          terminalAuthorityLeafHandle: namespace.id,
        }));
        // Reconstruct an already-published prefix through canonical Record publication.
        // The normal extraction publisher reopens the entire prefix per batch;
        // replaying that during fixture setup would hide the measured operation.
        const projections = [];
        for (const [ordinal, event] of events.entries()) {
          if (event.op !== "append") throw new Error("Bulk history cannot introduce a transition");
          const recordId = randomUUID();
          const publication = buildStenographerRecordPublication({
            eventId: recordId, roomId, namespaceId: namespace.id, kind: event.kind, statement: event.statement,
            sources: [sources[0]!], sourceBatchId: claim.id, batchLocalOrdinal: ordinal, extractorVersion: extractor,
            rebuildGeneration: 0, transition: { operation: "append" },
            publicationBindingRef: `journal:namespace:${namespace.id}:ordinary:v1`, modelExposureDependencies,
          });
          const payloadBytes = encodeDurableRecordEnvelope(publication.record);
          const result = await product.publishOrdinaryWithinTransaction(tx, {
            publication, payloadBytes, requestCommitment: commitments.commit(payloadBytes, publication),
          });
          if (result.status !== "published") throw new Error("Historical fixture Record did not publish");
          projections.push({
            id: recordId, roomId, sequence: sequence + ordinal + 1, kind: event.kind,
            status: "active" as const, sourceMessageIds: [sourceId], sourceBatchId: claim.id,
            batchLocalOrdinal: ordinal, extractorVersion: extractor, projectionKind: "native" as const,
            recordId, nativeAttachedAt: createdAt, createdAt,
          });
        }
        await executeTypedRecordProductQuery(tx, recordProductTypedDb.insert(roomEvents).values(projections));
        await executeTypedRecordProductQuery(tx, recordProductTypedDb.update(roomJournalState)
          .set({ lastProcessedMessageId: last.id, updatedAt: createdAt })
          .where(eq(roomJournalState.roomId, roomId)));
        return { sourceId, throughMessageId: last.id, now: createdAt };
      }, { isolationLevel: "read committed" });
    };
    const publishEvents = async (events: readonly Event[], historySequence?: number) => {
      let firstSourceId: number | undefined;
      let lastPublishedAt: Date | undefined;
      for (let start = 0; start < events.length; start += operationsPerExtraction) {
        const page = events.slice(start, start + operationsPerExtraction);
        const published = historySequence === undefined ? await publishBatch(page) : await publishHistoricalBatch(page, historySequence + start);
        firstSourceId ??= published.sourceId;
        lastPublishedAt = published.now;
        lastSourceId = published.throughMessageId;
      }
      if (firstSourceId === undefined || lastPublishedAt === undefined) {
        throw new Error("Synthetic extraction requires observations");
      }
      return { sourceId: firstSourceId, now: lastPublishedAt };
    };
    const compact = async (now: Date, selectedCount: number) => {
      await db.update(roomJournalState).set({ compactionDueAt: now }).where(eq(roomJournalState.roomId, roomId));
      const claim = await tryClaimCompactionRoom(db, roomId, now);
      if (claim?.plan.selectedEvents.length !== selectedCount
        || claim.plan.protectedTail.length !== protectedTail) {
        throw new Error(`Unexpected synthetic compaction shape (${claim?.plan.selectedEvents.length ?? "no claim"})`);
      }
      const modelExposureDependencies = compactionModelExposureDependencies(claim);
      if (!modelExposureDependencies) throw new Error("Synthetic compaction is missing model exposure");
      await db.update(roomJournalState).set({
        compactionAcceptedPlan: claim.acceptedPlan,
        compactionAcceptedModelBinding: {
          version: 1, kind: "service", role: "memorySummarization", modelId: model,
          inputCommitment: `hmac-sha256:${"A".repeat(43)}`,
        },
      }).where(eq(roomJournalState.roomId, roomId));
      if (!await publishCompaction({ db, claim, modelExposureDependencies, now, modelId: model, content: journalFixtureRollup })) {
        throw new Error("Synthetic Journal compaction did not publish");
      }
    };

    const tailFromCompaction = protectedTail - retiredCount;
    const postCompaction = options.tail - (protectedTail - retiredCount);
    if (postCompaction < retiredCount) {
      throw new Error("Synthetic compacted fixture must include at least 50 active tail events");
    }
    const historyPerCompaction = options.historyPerCompaction ?? options.history;
    let summarizedSourceId: number | undefined;
    for (let compacted = 0; compacted < options.history; compacted += historyPerCompaction) {
      const count = Math.min(historyPerCompaction, options.history - compacted);
      const appended = compacted === 0 ? count + protectedTail : count;
      const previouslyPublished = compacted === 0 ? 0 : compacted + protectedTail;
      const published = await publishEvents(Array.from({ length: appended }, (_, index) => {
        const sequence = previouslyPublished + index + 1;
        return {
          op: "append", kind: "fact",
          statement: sequence <= options.history + retiredCount
            ? `Synthetic pre-compaction observation ${sequence} about inventory at Copper Harbor`
            : journalFixtureTailStatement(sequence - options.history - retiredCount),
        };
      }), options.bulkHistory ? previouslyPublished : undefined);
      summarizedSourceId ??= published.sourceId;
      await compact(published.now, count);
    }
    if (summarizedSourceId === undefined) throw new Error("Synthetic Journal did not publish any history");
    await publishEvents(Array.from({ length: postCompaction }, (_, index) => {
      const shared = { kind: "fact" as const, statement: journalFixtureTailStatement(tailFromCompaction + index + 1) };
      return index < retiredCount
        ? { ...shared, op: "supersede", eventSequence: options.history + index + 1 }
        : { ...shared, op: "append" };
    }));
    const { records, rollups } = await readForegroundNativeJournalFixture(db, roomId);
    const projections = new PostgresAuthorityProjectionStore(handle, selection);
    const accessAudiences = createCanonicalRecordAccessAudience({ db });
    const authority = {
      selection, projections, accessAudiences, sourceAuthority: new CanonicalRoomNamespaceSourceAuthority(),
      commitments: createHmacAuthorityProjectionCheckpointPort(commitmentKey),
    };
    access = await accessAudiences.resolveOrCreateExact(humanActorIds);
    const project = async (recordRef: string) => {
      // All of this fixture's source rows belong to one ordinary Namespace.
      // Install that known closure, then materialize the usual audience with
      // the owner reconciliation path and no reflection worker or provider.
      const closure = await projections.installInitialClosure({
        recordRef, closureGeneration: 1, terminalAuthorityLeafHandles: [namespace.id],
      });
      if (closure === "conflict") throw new Error("Synthetic Journal closure conflicted");
      // Fixtures own these newly created, worker-free Records, so reconcile
      // their initial closure directly without creating a scheduler claim.
      const result = await reconcileRecordAuthority({
        recordRef, sourceChangeGeneration: 1, workBindingRef: `journal-fixture:${recordRef}`, maxOperations: 256,
      }, authority);
      if (result.status !== "applied") throw new Error(`Synthetic Journal authority was ${result.status}`);
    };
    const currentRefs = records.filter(record => record.lifecycle === "current").map(record => record.ref);
    for (const recordRef of currentRefs) await project(recordRef);
    return {
      roomId, agentId: agent.id, ownerId: user.id, actorId: human.id, sessionId: session.id,
      summarizedSourceId, namespaceId: namespace.id, label, cleanup, rollups,
      records, peerActorId: peer?.actorId,
    };
  } catch (error) {
    try { await cleanup(true); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Synthetic Journal setup and cleanup both failed");
    }
    throw error;
  }
}
