import {
  alias,
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  privateNamespaceBoundarySql,
  reflectionAuthorityCutoffs,
  reflectionRecordAuthorityAlternatives,
  reflectionRecordAuthorityBlocks,
  reflectionRecordAuthorityClosure,
  reflectionRecordAuthorityProjections,
  reflectionRecordAuthorityReconciliations,
  reflectionRecordDependencies,
  reflectionRecordPayloadRepresentationHeads,
  reflectionRecordPayloadRepresentations,
  reflectionRecordPublications,
  reflectionRecords,
  reflectionRecordSuccessors,
  reflectionRoomAuthorityAvailableSql,
  moderationEffectiveHumanActorIdsSql,
  roomEvents,
  roomJournalBatches,
  roomJournalVerifiedPayloads,
  rooms,
  sql,
} from "@nautilo/db";
import { readColdProofRooms } from "./postgres-cold-proof-evidence";
import { journalIdentifier } from "./postgres-journal-evidence";
import {
  executeTypedRecordProductQuery,
  recordProductTypedDb,
  type RecordProductPostgresExecutor,
} from "./product-postgres";

export async function readForegroundJournalRoom(tx: RecordProductPostgresExecutor, roomId: string) {
  const [room] = await executeTypedRecordProductQuery(tx, recordProductTypedDb.select({
    namespace: rooms.namespaceId,
    kind: rooms.kind,
    parent: rooms.parentRoomId,
    archived: rooms.archivedAt,
    external: rooms.externalContext,
    available: reflectionRoomAuthorityAvailableSql(sql`${rooms.id}`, sql`${rooms.humanActorIds}`).as("available"),
    effective: moderationEffectiveHumanActorIdsSql(sql`${rooms.humanActorIds}`, sql`${rooms.id}`).as("effective"),
    disabled_owner: sql<boolean>`public.reflection_has_disabled_session_owner(${rooms.namespaceId}::text)`.as("disabled_owner"),
  }).from(rooms).where(eq(rooms.id, roomId)));
  if (!room || room.archived_at !== null || !room.available || room.disabled_owner) return null;
  if (room.external_context || !["private", "group", "multi_agent", "subthread"].includes(room.kind)) return undefined;
  const origin = (await readColdProofRooms(tx, [room.namespace_id])).get(room.namespace_id);
  if (!origin || origin.external || !origin.audience.humanRefs.length
    || origin.id !== (room.parent_room_id ?? roomId)) return null;
  if (origin.audience.includesPublicBoundary) return undefined;
  return { namespaceId: room.namespace_id, origin, requester: room.effective };
}

export function readForegroundJournalAccessRooms(tx: RecordProductPostgresExecutor, namespaces: readonly string[]) {
  const sibling = alias(rooms, "foreground_access_sibling");
  return executeTypedRecordProductQuery(tx, recordProductTypedDb.select({
    namespace: rooms.namespaceId,
    humans: rooms.humanActorIds,
    effective: moderationEffectiveHumanActorIdsSql(sql`${rooms.humanActorIds}`, sql`${rooms.id}`).as("effective"),
  }).from(rooms).where(and(
    inArray(rooms.namespaceId, [...namespaces]), eq(rooms.kind, "access"),
    isNull(rooms.parentRoomId), isNull(rooms.archivedAt),
    privateNamespaceBoundarySql(rooms.namespaceId),
    reflectionRoomAuthorityAvailableSql(sql`${rooms.id}`, sql`${rooms.humanActorIds}`),
    sql`not exists (select 1 from ${rooms} as foreground_access_sibling
      where ${sibling.namespaceId} = ${rooms.namespaceId} and ${sibling.id} <> ${rooms.id}
        and ${sibling.parentRoomId} is distinct from ${rooms.id})`,
    sql`not exists (select 1 from ${reflectionRecordAuthorityBlocks}
      where ${reflectionRecordAuthorityBlocks.terminalLeafHandle} = ${rooms.namespaceId}::text)`,
  )));
}

const record = reflectionRecords;
const event = roomEvents;
const batch = roomJournalBatches;
const head = reflectionRecordPayloadRepresentationHeads;
const payload = reflectionRecordPayloadRepresentations;
const pub = reflectionRecordPublications;
const proof = roomJournalVerifiedPayloads;
const projection = reflectionRecordAuthorityProjections;
const closure = reflectionRecordAuthorityClosure;
const alternative = reflectionRecordAuthorityAlternatives;
const block = reflectionRecordAuthorityBlocks;
const successor = reflectionRecordSuccessors;
const receipt = reflectionRecordAuthorityReconciliations;
const protectedHead = alias(head, "foreground_protected_head");
const successorEvent = alias(event, "foreground_successor_event");
const originCutoff = alias(reflectionAuthorityCutoffs, "foreground_origin_cutoff");
const accessCutoff = alias(reflectionAuthorityCutoffs, "foreground_access_cutoff");

const boundPayload = and(
  eq(payload.recordId, head.recordId),
  eq(payload.representation, head.representation),
  eq(payload.representationGeneration, head.currentRepresentationGeneration),
);
const originalPublication = and(
  eq(pub.recordId, record.recordId),
  eq(pub.representation, "ordinary"),
  eq(pub.representationGeneration, 1),
);
const boundBatch = and(eq(batch.id, event.sourceBatchId), eq(batch.roomId, event.roomId));

/** Indexed identity and generation lookups only. Expand the one-leaf native
 * predicate and cutoff joins here so the query does not call the general
 * authority functions once for every historical Record. */
export function readForegroundJournalCoordinates(
  tx: RecordProductPostgresExecutor, refs: readonly string[], namespaceId: string,
) {
  const cutoffCurrent = (cutoff: typeof originCutoff | typeof accessCutoff) => sql<boolean>`(
    ${cutoff.terminalLeafHandle} is not null
    and (${cutoff.pendingSince} is null or ${record.recordId} <= ${cutoff.expandedThrough})
    and (${cutoff.nextBoundaryAt} is null or ${cutoff.nextBoundaryAt} > statement_timestamp())
  )`;
  return executeTypedRecordProductQuery(tx, recordProductTypedDb.select({
    ref: sql<string>`wanted.id`.as("ref"),
    event_room: sql<string | null>`${event.roomId}`.as("event_room"),
    projection_kind: event.projectionKind,
    lifecycle: record.lifecycle,
    status: event.status,
    processing_generation: record.processingGeneration,
    publication_id: pub.publicationId,
    observation_publication_version: batch.observationPublicationVersion,
    disposition: record.disposition,
    blocked: sql<boolean>`${block.recordId} is not null`.as("blocked"),
    has_protected: sql<boolean>`${protectedHead.recordId} is not null`.as("has_protected"),
    native_identity: sql<boolean>`(
      ${event.recordId} = ${record.recordId} and ${event.nativeAttachedAt} is not null
      and ${event.statement} is null and ${event.cryptoObjectId} is null
      and ${record.structuralHeight} = 0
      and ${batch.status} = 'completed' and ${batch.extractorVersion} = ${event.extractorVersion}
      and ${event.extractorVersion} = ${record.producerPolicyVersion}
      and ${pub.state} = 'complete' and ${pub.payloadVersion} = 1
      and ${pub.publicationId} = 'journal:' || ${event.sourceBatchId}::text || ':' || ${event.batchLocalOrdinal}::text
      and ${pub.publicationBindingRef} = ${`journal:namespace:${namespaceId}:ordinary:v1`}
      and (${pub.originPublicationBindingRef} is null or ${pub.originPublicationBindingRef} = ${pub.publicationBindingRef})
      and ${head.currentRepresentationGeneration} = ${pub.representationGeneration}
      and ${payload.payloadVersion} = 1 and ${payload.cryptoObjectId} is null
      and ${payload.plaintextPayloadBytes} is not null
      and not exists (select 1 from ${reflectionRecordDependencies}
        where ${reflectionRecordDependencies.parentRecordId} = ${record.recordId})
      and not exists (select 1 from ${pub} other where other.record_id = ${record.recordId}
        and other.state = 'complete' and other.publication_id <> ${pub.publicationId})
    )`.as("native_identity"),
    successor_ref: sql<string | null>`${successor.successorRecordId}`.as("successor_ref"),
    successor_matches: sql<boolean>`(
      ${successorEvent.roomId} = ${event.roomId} and ${successorEvent.recordId} = ${successor.successorRecordId}
      and ${successorEvent.projectionKind} = 'native'
      and ((${record.lifecycle} = 'superseded' and ${successor.relation} = 'supersedes'
        and ${successorEvent.supersedesEventId} = ${event.id})
      or (${record.lifecycle} = 'resolved' and ${successor.relation} = 'resolves'
        and ${successorEvent.resolvesEventId} = ${event.id}))
    )`.as("successor_matches"),
    projection_generation: projection.projectionGeneration,
    access_namespace_id: alternative.accessNamespaceId,
    eligible_projection: sql<boolean>`(
      ${projection.processingState} = 'current' and ${closure.recordId} is not null
      and not exists (select 1 from ${closure} extra where extra.record_id = ${record.recordId}
        and extra.closure_generation = ${projection.projectionGeneration} and extra.terminal_leaf_handle <> ${namespaceId})
      and ${alternative.accessNamespaceId} is not null and not ${alternative.includesPublicBoundary}
      and not exists (select 1 from ${alternative} extra where extra.record_id = ${record.recordId}
        and extra.projection_generation = ${projection.projectionGeneration} and extra.alternative_ordinal <> 0)
      and ${cutoffCurrent(originCutoff)} and ${cutoffCurrent(accessCutoff)}
    )`.as("eligible_projection"),
    has_old_projection: sql<boolean>`(
      ${projection.recordId} is null and exists (select 1 from ${projection} old where old.record_id = ${record.recordId})
    )`.as("has_old_projection"),
    pending_reconciliation: sql<boolean>`exists (
      select 1 from ${receipt} where ${receipt.recordId} = ${record.recordId}
        and ${receipt.state} in ('pending', 'leased', 'crypto_complete', 'attached')
        and (${projection.sourceChangeGeneration} is null or ${receipt.sourceChangeGeneration} >= ${projection.sourceChangeGeneration})
    )`.as("pending_reconciliation"),
    publication_processing_generation: proof.publicationProcessingGeneration,
  }).from(sql`unnest(${sql.param([...refs])}::text[]) as wanted(id)`)
    .leftJoin(event, sql`${event.id} = wanted.id::uuid`)
    .leftJoin(record, sql`${record.recordId} = wanted.id`)
    .leftJoin(batch, boundBatch)
    .leftJoin(head, and(eq(head.recordId, record.recordId), eq(head.representation, "ordinary")))
    .leftJoin(payload, boundPayload)
    .leftJoin(protectedHead, and(eq(protectedHead.recordId, record.recordId), eq(protectedHead.representation, "protected")))
    .leftJoin(pub, originalPublication)
    .leftJoin(proof, and(eq(proof.recordId, record.recordId), eq(proof.representationGeneration, head.currentRepresentationGeneration)))
    .leftJoin(successor, eq(successor.predecessorRecordId, record.recordId))
    .leftJoin(successorEvent, sql`${successorEvent.id} = case
      when ${successor.successorRecordId} ~* ${journalIdentifier.source} then ${successor.successorRecordId}::uuid end`)
    .leftJoin(block, eq(block.recordId, record.recordId))
    .leftJoin(projection, and(eq(projection.recordId, record.recordId), eq(projection.current, true)))
    .leftJoin(closure, and(eq(closure.recordId, record.recordId), eq(closure.closureGeneration, projection.projectionGeneration),
      eq(closure.terminalLeafHandle, namespaceId)))
    .leftJoin(alternative, and(eq(alternative.recordId, record.recordId), eq(alternative.projectionGeneration, projection.projectionGeneration),
      eq(alternative.alternativeOrdinal, 0)))
    .leftJoin(originCutoff, eq(originCutoff.terminalLeafHandle, namespaceId))
    .leftJoin(accessCutoff, eq(accessCutoff.terminalLeafHandle, sql`${alternative.accessNamespaceId}::text`)));
}

export function readForegroundJournalBodies(
  tx: RecordProductPostgresExecutor, refs: readonly string[], lock: boolean,
) {
  const query = recordProductTypedDb.select({
    record_id: record.recordId,
    source_message_ids: event.sourceMessageIds,
    kind: event.kind,
    status: event.status,
    extractor_version: event.extractorVersion,
    supersedes_event_id: event.supersedesEventId,
    resolves_event_id: event.resolvesEventId,
    publication_id: pub.publicationId,
    publication_binding_ref: pub.publicationBindingRef,
    request_commitment: pub.requestCommitment,
    plaintext_payload_bytes: payload.plaintextPayloadBytes,
  }).from(event)
    .innerJoin(record, and(eq(record.recordId, sql`${event.id}::text`), eq(event.recordId, record.recordId)))
    .innerJoin(batch, boundBatch)
    .innerJoin(head, and(eq(head.recordId, record.recordId), eq(head.representation, "ordinary")))
    .innerJoin(payload, boundPayload)
    .innerJoin(pub, originalPublication)
    .where(and(inArray(event.id, [...refs]), isNotNull(payload.plaintextPayloadBytes)))
    .orderBy(record.recordId);
  return executeTypedRecordProductQuery(tx, lock
    ? query.for("share", { of: [record, event, batch, head, payload, pub], noWait: true }) : query);
}
