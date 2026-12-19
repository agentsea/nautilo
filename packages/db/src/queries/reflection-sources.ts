import { and, eq, exists, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { alias, QueryBuilder } from "drizzle-orm/pg-core";
import type { DirectDatabase } from "../config/direct-database";
import { reflectionAuthorityCutoffs } from "../schema/reflection-records";
import { moderationEffectiveHumanActorIdsSql, reflectionRoomAuthorityAvailableSql } from "./moderation-admission";
import { profiles } from "../schema/profiles";
import { actors } from "../schema/trust";
import { users } from "../schema/users";
import { memories } from "../schema/memories";
import { memoryNamespaces } from "../schema/memory-namespaces";
import { rooms } from "../schema/rooms";
import { roomEventRollups, roomEvents, roomJournalRevisions, roomJournalState } from "../schema/room-journal";
import { sessionMessages, sessions } from "../schema/sessions";

/** Read surface shared by a pool database and an already-held transaction. */
export type ReflectionSourceReader = Pick<DirectDatabase, "select">;

/** Read one exact Room owner while rejecting unexpected duplicate rows. */
export async function findReflectionRoomOwnerIdWith(
  db: ReflectionSourceReader,
  roomId: string,
): Promise<string | null> {
  const rows = await db
    .select({ ownerId: rooms.ownerId })
    .from(rooms)
    .where(eq(rooms.id, roomId))
    .limit(2);
  return rows.length === 1 ? rows[0]!.ownerId : null;
}

/** Read one exact ordinary Memory only through its canonical Namespace edge. */
export async function findReflectionMemorySourceWith(
  db: ReflectionSourceReader,
  memoryId: string,
  namespaceId: string,
) {
  const rows = await db
    .select({
      id: memories.id,
      type: memories.type,
      content: memories.content,
      tier: memories.tier,
      contentRevision: memories.contentRevision,
      modelExposureDependencies: memories.modelExposureDependencies,
      updatedAt: memories.updatedAt,
      updatedAtCoordinate: sql<string>`to_char(${memories.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(memories)
    .innerJoin(memoryNamespaces, and(
      eq(memoryNamespaces.memoryId, memories.id),
      eq(memoryNamespaces.namespaceId, namespaceId),
    ))
    .where(eq(memories.id, memoryId))
    .limit(2);
  return rows.length === 1 ? rows[0]! : null;
}

/** Maximum current Namespace edges retained as a complete Memory proof. */
export const REFLECTION_MEMORY_NAMESPACE_PROOF_LIMIT = 256;

/**
 * Read every current Namespace edge for an exact Memory. A null result means
 * the current edge set exceeds the bounded proof limit. An empty result means
 * the selected edge is absent (or the Memory has no edges); query failures
 * throw.
 */
export async function findReflectionMemoryNamespaceIdsWith(
  db: ReflectionSourceReader,
  memoryId: string,
  selectedNamespaceId: string,
): Promise<readonly string[] | null> {
  const selectedMemoryNamespaces = alias(
    memoryNamespaces,
    "selected_memory_namespaces",
  );
  const selectedNamespaceEdge = new QueryBuilder()
    .select({ value: selectedMemoryNamespaces.memoryId })
    .from(selectedMemoryNamespaces)
    .where(and(
      eq(selectedMemoryNamespaces.memoryId, memoryNamespaces.memoryId),
      eq(selectedMemoryNamespaces.namespaceId, selectedNamespaceId),
    ));
  const rows = await db
    .select({
      namespaceId: memoryNamespaces.namespaceId,
      selectedNamespacePresent: exists(selectedNamespaceEdge),
    })
    .from(memoryNamespaces)
    .where(eq(memoryNamespaces.memoryId, memoryId))
    .orderBy(memoryNamespaces.namespaceId)
    .limit(REFLECTION_MEMORY_NAMESPACE_PROOF_LIMIT + 1);
  if (rows.some((row) => !row.selectedNamespacePresent)) return [];
  return rows.length > REFLECTION_MEMORY_NAMESPACE_PROOF_LIMIT
    ? null
    : rows.map((row) => row.namespaceId);
}

/** Read one exact ordinary Message through its Room and Namespace anchors. */
export async function findReflectionMessageSourceWith(
  db: ReflectionSourceReader,
  messageId: number,
  roomId: string,
  namespaceId: string,
) {
  const rows = await db
    .select({
      id: sessionMessages.id,
      roomId: sessions.roomId,
      namespaceId: rooms.namespaceId,
      content: sessionMessages.content,
      editRevision: sessionMessages.editRevision,
      role: sessionMessages.role,
      externalAuthorship: sessionMessages.externalAuthorship,
      sourceUserId: sessions.ownerId,
      agentId: sessions.agentId,
      metadata: sessionMessages.metadata,
      sourceUserDisabledAt: users.disabledAt,
    })
    .from(sessionMessages)
    .innerJoin(sessions, eq(sessions.id, sessionMessages.sessionId))
    .innerJoin(rooms, eq(rooms.id, sessions.roomId))
    .innerJoin(users, eq(users.id, sessions.ownerId))
    .where(and(
      eq(sessionMessages.id, messageId),
      eq(sessions.roomId, roomId),
      eq(rooms.namespaceId, namespaceId),
    ))
    .limit(2);
  const row = rows.length === 1 ? rows[0]! : null;
  return row?.roomId ? { ...row, roomId: row.roomId } : null;
}

/** Resolve an exact effective Room audience from actor IDs to enabled Humans. */
export async function findReflectionEnabledHumanOwnersWith(
  db: ReflectionSourceReader,
  actorIds: readonly string[],
  onDisabledOwner?: () => void,
): Promise<readonly string[] | null> {
  const exactActorIds = [...new Set(actorIds)].sort();
  if (exactActorIds.length === 0) return [];
  const rows = await db
    .select({ actorId: actors.id, userId: actors.ownerId, disabledAt: users.disabledAt })
    .from(actors)
    .innerJoin(users, eq(users.id, actors.ownerId))
    .where(and(
      inArray(actors.id, exactActorIds),
      eq(actors.kind, "user"),
    ));
  const byActor = new Map(rows.map((row) => [row.actorId, row.userId]));
  if (byActor.size !== exactActorIds.length) return null;
  if (rows.some(row => row.disabledAt !== null)) {
    onDisabledOwner?.();
    return null;
  }
  return [...new Set(exactActorIds.map((actorId) => byActor.get(actorId)!))]
    .sort();
}

/** Read one canonical Profile Soul and its current Agent ownership mirror. */
export async function findReflectionProfileSoulSourceWith(
  db: ReflectionSourceReader,
  agentId: string,
) {
  const rows = await db
    .select({
      profileId: profiles.id,
      userId: profiles.userId,
      agentId: profiles.agentId,
      soulFile: profiles.soulFile,
      soulRevision: profiles.soulRevision,
      ownerActorId: actors.id,
      disabledAt: users.disabledAt,
    })
    .from(profiles)
    .innerJoin(actors, and(
      eq(actors.agentId, profiles.agentId),
      eq(actors.ownerId, profiles.userId),
      eq(actors.kind, "agent"),
    ))
    .innerJoin(users, eq(users.id, profiles.userId))
    .where(eq(profiles.agentId, agentId))
    .limit(2);
  return rows.length === 1 ? rows[0]! : null;
}

/** Read one exact ordinary rollup through its Room and Namespace anchors. */
export async function findReflectionRollupSourceWith(
  db: ReflectionSourceReader,
  rollupId: string,
  roomId: string,
  namespaceId: string,
) {
  const rows = await selectReflectionRollupSources(
    db,
    eq(roomEventRollups.id, rollupId),
    roomId,
    namespaceId,
  ).limit(2);
  return rows.length === 1 ? rows[0]! : null;
}

/** Read ordinary rollups by indexed IDs through the same Room and Namespace. */
export async function findReflectionRollupSourcesWith(
  db: ReflectionSourceReader,
  rollupIds: readonly string[],
  roomId: string,
  namespaceId: string,
) {
  if (rollupIds.length === 0) return [];
  return await selectReflectionRollupSources(
    db,
    inArray(roomEventRollups.id, rollupIds),
    roomId,
    namespaceId,
  );
}

function selectReflectionRollupSources(
  db: ReflectionSourceReader,
  ids: SQL,
  roomId: string,
  namespaceId: string,
) {
  return db
    .select({
      id: roomEventRollups.id,
      roomId: roomEventRollups.roomId,
      namespaceId: rooms.namespaceId,
      throughEventSequence: roomEventRollups.throughEventSequence,
      content: roomEventRollups.content,
      compactorVersion: roomEventRollups.compactorVersion,
      modelExposureDependencies: roomEventRollups.modelExposureDependencies,
    })
    .from(roomEventRollups)
    .innerJoin(rooms, eq(rooms.id, roomEventRollups.roomId))
    .where(and(
      ids,
      eq(roomEventRollups.roomId, roomId),
      eq(rooms.namespaceId, namespaceId),
    ));
}

/** Legacy journal rows have exact coordinates but no retained author proof. */
export async function findReflectionLegacyJournalEventSourceWith(
  db: ReflectionSourceReader,
  eventId: string,
  roomId: string,
  namespaceId: string,
) {
  const rows = await selectReflectionLegacyJournalEventSources(
    db,
    eq(roomEvents.id, eventId),
    roomId,
    namespaceId,
  ).limit(2);
  return rows.length === 1 ? rows[0]! : null;
}

/** Read legacy Journal events by indexed IDs in the exact Room and Namespace. */
export async function findReflectionLegacyJournalEventSourcesWith(
  db: ReflectionSourceReader,
  eventIds: readonly string[],
  roomId: string,
  namespaceId: string,
) {
  if (eventIds.length === 0) return [];
  return await selectReflectionLegacyJournalEventSources(
    db,
    inArray(roomEvents.id, eventIds),
    roomId,
    namespaceId,
  );
}

function selectReflectionLegacyJournalEventSources(
  db: ReflectionSourceReader,
  ids: SQL,
  roomId: string,
  namespaceId: string,
) {
  return db
    .select({
      id: roomEvents.id,
      roomId: roomEvents.roomId,
      namespaceId: rooms.namespaceId,
      sequence: roomEvents.sequence,
      kind: roomEvents.kind,
      statement: roomEvents.statement,
      status: roomEvents.status,
      projectionKind: roomEvents.projectionKind,
    })
    .from(roomEvents)
    .innerJoin(rooms, eq(rooms.id, roomEvents.roomId))
    .where(and(
      ids,
      eq(roomEvents.roomId, roomId),
      eq(rooms.namespaceId, namespaceId),
      eq(roomEvents.projectionKind, "legacy"),
    ));
}

/**
 * Read the Journal and both authority boundaries in one statement. The native
 * proof admits only an exact audience. Include every matching Access Room so a
 * duplicate cannot substitute for the one used by a particular projection.
 * A timed cutoff must take effect even if no process has expanded it yet.
 */
export async function readOrdinaryJournalStampWith(db: ReflectionSourceReader, roomId: string): Promise<string | null> {
  const root = alias(rooms, "journal_root");
  const access = alias(rooms, "journal_access");
  const rootVersion = alias(roomJournalRevisions, "journal_root_version");
  const accessVersion = alias(roomJournalRevisions, "journal_access_version");
  const accessCutoff = alias(reflectionAuthorityCutoffs, "journal_access_cutoff");
  const effective = moderationEffectiveHumanActorIdsSql(sql`${root.humanActorIds}`, sql`${root.id}`);
  const rows = await db.select({
    room: rooms.id,
    namespace: rooms.namespaceId,
    revision: roomJournalRevisions.revision,
    generation: roomJournalState.rebuildGeneration,
    root: root.id,
    rootRevision: rootVersion.revision,
    audience: effective,
    members: moderationEffectiveHumanActorIdsSql(sql`${rooms.humanActorIds}`, sql`${rooms.id}`),
    access: access.namespaceId,
    accessRevision: accessVersion.revision,
    due: sql<boolean>`coalesce(${reflectionAuthorityCutoffs.nextBoundaryAt} <= statement_timestamp(), false)
      OR coalesce(${accessCutoff.nextBoundaryAt} <= statement_timestamp(), false)`,
  })
    .from(rooms)
    .innerJoin(root, and(
      eq(root.id, sql`coalesce(${rooms.parentRoomId}, ${rooms.id})`),
      eq(root.namespaceId, rooms.namespaceId), isNull(root.parentRoomId),
    ))
    .leftJoin(roomJournalState, eq(roomJournalState.roomId, rooms.id))
    .leftJoin(roomJournalRevisions, eq(roomJournalRevisions.roomId, rooms.id))
    .leftJoin(rootVersion, eq(rootVersion.roomId, root.id))
    .leftJoin(reflectionAuthorityCutoffs, eq(reflectionAuthorityCutoffs.terminalLeafHandle, sql`${root.namespaceId}::text`))
    .leftJoin(access, and(
      eq(access.kind, "access"), isNull(access.parentRoomId), isNull(access.archivedAt),
      sql`${access.humanActorIds} @> ${effective} AND ${access.humanActorIds} <@ ${effective}`,
    ))
    .leftJoin(accessVersion, eq(accessVersion.roomId, access.id))
    .leftJoin(accessCutoff, eq(accessCutoff.terminalLeafHandle, sql`${access.namespaceId}::text`))
    .where(and(
      eq(rooms.id, roomId), isNull(rooms.archivedAt), isNull(root.archivedAt),
      isNull(roomJournalState.rebuildRequestedAt),
      sql`not public.reflection_has_disabled_session_owner(${root.namespaceId}::text)`,
      reflectionRoomAuthorityAvailableSql(sql`${rooms.id}`, sql`${rooms.humanActorIds}`),
      reflectionRoomAuthorityAvailableSql(sql`${root.id}`, sql`${root.humanActorIds}`),
    ))
    .orderBy(access.id);
  if (!rows.length || rows.some(row => row.due)) return null;
  return JSON.stringify(rows);
}
