import { countCodePoints, type RoomEventKind } from "@nautilo/reflection";
import {
  alias,
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  lte,
  or,
  reflectionRecordPayloadRepresentationHeads,
  reflectionRecordPayloadRepresentations,
  reflectionRecords,
  reflectionRecordSuccessors,
  roomEvents,
  rooms,
  type DirectDatabase,
  sql,
} from "@nautilo/db";

import type { JournalIsolationReason } from "./postgres-journal-isolation";
import { decodeRecordPayloadV1, RECORD_PAYLOAD_V1_LIMITS, RecordPayloadCodecError } from "../record-payload-v1";
import { decodeDurableRecordEnvelope } from "./record-mapping";
import {
  assertVerifiedRecordProductPostgresHandle,
  executeTypedRecordProductQuery,
  recordProductTypedDb,
  type RecordProductPostgresExecutor,
  type RecordProductPostgresHandle,
  type RecordProductPostgresRow,
} from "./product-postgres";
import { assertStenographerRecordPayloadBinding, InvalidStenographerRecordBindingError } from "./stenographer-record-publication";

export interface OrdinaryStenographerJournalEventView {
  readonly id: string;
  readonly roomId: string;
  readonly sequence: number;
  readonly kind: RoomEventKind;
  readonly statement: string;
  readonly status: "active" | "superseded" | "resolved";
  readonly supersedesEventId: string | null;
  readonly resolvesEventId: string | null;
}

export type OrdinaryJournalPromptEvent = Pick<OrdinaryStenographerJournalEventView,
  "id" | "sequence" | "kind" | "statement" | "status">;

export function sameOrdinaryJournalPromptEvent(
  claimed: OrdinaryJournalPromptEvent | undefined,
  current: OrdinaryJournalPromptEvent | undefined,
): boolean {
  return claimed !== undefined && current !== undefined
    && claimed.id === current.id && claimed.sequence === current.sequence
    && claimed.kind === current.kind && claimed.statement === current.statement && claimed.status === current.status;
}

export interface OrdinaryStenographerJournalRead {
  readonly roomId: string;
  readonly activeOnly?: boolean;
  readonly afterSequence?: number;
}

function stringValue(row: RecordProductPostgresRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError("Invalid Journal event row");
  return value;
}

function nullableString(
  row: RecordProductPostgresRow,
  key: string,
): string | null {
  const value = row[key];
  if (value !== null && typeof value !== "string") {
    throw new TypeError("Invalid Journal event link");
  }
  return value;
}

function integerValue(row: RecordProductPostgresRow, key: string): number {
  const raw = row[key];
  const value = typeof raw === "bigint" ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new TypeError("Invalid Journal event sequence");
  }
  return value;
}

function integerArrayValue(
  row: RecordProductPostgresRow,
  key: string,
): readonly number[] {
  const raw = row[key];
  if (!Array.isArray(raw)) throw new TypeError("Invalid Journal event sources");
  return (raw as unknown[]).map((value) => {
    const normalized = typeof value === "bigint" ? Number(value) : value;
    if (typeof normalized !== "number" || !Number.isSafeInteger(normalized)) {
      throw new InvalidStenographerRecordBindingError("Invalid Journal event source");
    }
    return normalized;
  });
}

/**
 * One ordinary mixed Journal reader. Legacy bodies and native Record payloads
 * are resolved here so Runtime never grows a second Record codec.
 */
// At most eight MiB of valid Record bytes per database read, independent of Room age.
const HISTORY_PAGE_SIZE = 32;

function journalHighWater(db: Pick<DirectDatabase, "select">, roomId: string) {
  return db.select({ high_water: sql<number>`coalesce(max(${roomEvents.sequence}), 0)::integer`.as("high_water") })
    .from(roomEvents).where(eq(roomEvents.roomId, roomId));
}

function boundedOrdinaryPayloadBytes() {
  const bytes = reflectionRecordPayloadRepresentations.plaintextPayloadBytes;
  return sql<Uint8Array | null>`case when octet_length(${bytes}) > ${RECORD_PAYLOAD_V1_LIMITS.payloadBytes}
    then ''::bytea else ${bytes} end`.as("plaintext_payload_bytes");
}

/**
 * Recover statement sizes when PostgreSQL cannot measure a mixed candidate page.
 * Zero is a lower bound for an unreadable body. Its sequence remains in the plan
 * and the exact reader must open it before that range can be admitted.
 */
export async function readOrdinaryCompactionStatementSizes(
  db: Pick<DirectDatabase, "select">,
  roomId: string,
  eventIds: readonly string[],
  promptLimit?: number,
): Promise<Map<string, number>> {
  // During prompt planning the caller orders the protected tail first, then the prefix oldest first.
  // Every event also needs a rendered reference. Once these known lower bounds
  // exceed the prompt limit, no later prefix entry can enter this plan.
  let minimumCodePoints = 0;
  const sizes = new Map<string, number>();
  for (let offset = 0; offset < eventIds.length; offset += HISTORY_PAGE_SIZE) {
    if (promptLimit !== undefined && minimumCodePoints > promptLimit) break;
    const page = eventIds.slice(offset, offset + HISTORY_PAGE_SIZE);
    minimumCodePoints += page.length;
    const rows = await db.select({ id: roomEvents.id, bytes: boundedOrdinaryPayloadBytes() })
      .from(roomEvents)
      .innerJoin(reflectionRecordPayloadRepresentationHeads, and(
        eq(reflectionRecordPayloadRepresentationHeads.recordId, roomEvents.recordId),
        eq(reflectionRecordPayloadRepresentationHeads.representation, "ordinary"),
      ))
      .innerJoin(reflectionRecordPayloadRepresentations, and(
        eq(reflectionRecordPayloadRepresentations.recordId, reflectionRecordPayloadRepresentationHeads.recordId),
        eq(reflectionRecordPayloadRepresentations.representation, reflectionRecordPayloadRepresentationHeads.representation),
        eq(reflectionRecordPayloadRepresentations.representationGeneration,
          reflectionRecordPayloadRepresentationHeads.currentRepresentationGeneration),
      ))
      .where(and(eq(roomEvents.roomId, roomId), eq(roomEvents.projectionKind, "native"),
        inArray(roomEvents.id, page)));
    for (const row of rows) {
      if (row.bytes === null) continue;
      try {
        const length = countCodePoints(decodeRecordPayloadV1(row.bytes).statement);
        sizes.set(row.id, length);
        minimumCodePoints += length;
      } catch (error) {
        if (!(error instanceof RecordPayloadCodecError)) throw error;
      }
    }
  }
  return sizes;
}

/** A legacy edge needs a single possible successor. Count only claims that agree
 * with the predecessor's Room, order, and terminal status. A native predecessor's
 * immutable successor takes precedence over any competing legacy projection. */
function disputedLegacyPredecessors(db: Pick<DirectDatabase, "select">, roomId: string, through: number) {
  const child = alias(roomEvents, "legacy_child");
  const parent = alias(roomEvents, "legacy_parent");
  return db.select({ id: parent.id }).from(child)
    .innerJoin(parent, and(
      eq(parent.id, sql`coalesce(${child.supersedesEventId}, ${child.resolvesEventId})`),
      eq(parent.roomId, child.roomId),
      gt(child.sequence, parent.sequence),
      or(and(eq(parent.status, "superseded"), sql`${child.supersedesEventId} is not null`),
        and(eq(parent.status, "resolved"), sql`${child.resolvesEventId} is not null`)),
    ))
    .where(and(eq(child.roomId, roomId), eq(child.projectionKind, "legacy"), lte(child.sequence, through)))
    .groupBy(parent.id, parent.recordId)
    .having(or(sql`count(*) > 1`, exists(db.select({ id: reflectionRecordSuccessors.successorRecordId })
      .from(reflectionRecordSuccessors).where(eq(reflectionRecordSuccessors.predecessorRecordId, parent.recordId)))));
}

function journalRowsQuery(
  db: Pick<DirectDatabase, "select">,
  input: OrdinaryStenographerJournalRead,
  page?: Readonly<{ after: number; through: number }>,
  requiredIds?: readonly string[],
) {
  // Extraction can edit an event only if its previous transitions still open.
  // Select only the prompt tail and its ancestors when reconstructing a claim.
  // UNION deduplicates IDs and terminates even on a damaged cyclic branch.
  const scope = page && input.activeOnly
    ? sql`${roomEvents.id} in (
        with recursive lineage(id, predecessor) as (
          select e.id, coalesce(e.supersedes_event_id, e.resolves_event_id)
          from room_events e where e.room_id = ${input.roomId}
            and e.status = 'active' and e.sequence > ${input.afterSequence ?? 0} and e.sequence <= ${page.through}
            and ${requiredIds === undefined ? sql`true` : inArray(sql`e.id`, [...requiredIds])}
          union
          select e.id, coalesce(e.supersedes_event_id, e.resolves_event_id)
          from lineage l join room_events e on e.id = l.predecessor
          where e.room_id = ${input.roomId}
        ) select id from lineage)`
    : and(
        input.activeOnly === true ? eq(roomEvents.status, "active") : undefined,
        gt(roomEvents.sequence, input.afterSequence ?? 0),
      );
  const query = db.select({
      id: roomEvents.id,
      room_id: roomEvents.roomId,
      sequence: roomEvents.sequence,
      kind: roomEvents.kind,
      statement: roomEvents.statement,
      status: roomEvents.status,
      supersedes_event_id: roomEvents.supersedesEventId,
      resolves_event_id: roomEvents.resolvesEventId,
      disputed_legacy_predecessor: page
        ? sql<boolean>`${roomEvents.projectionKind} = 'legacy' and
            coalesce(${roomEvents.supersedesEventId}, ${roomEvents.resolvesEventId}) in
            (${disputedLegacyPredecessors(db, input.roomId, page.through)})`.as("disputed_legacy_predecessor")
        : sql<boolean>`false`.as("disputed_legacy_predecessor"),
      predecessor_record_id: reflectionRecordSuccessors.predecessorRecordId,
      relation: reflectionRecordSuccessors.relation,
      source_message_ids: roomEvents.sourceMessageIds,
      extractor_version: roomEvents.extractorVersion,
      projection_kind: roomEvents.projectionKind,
      record_id: roomEvents.recordId,
      namespace_id: rooms.namespaceId,
      record_lifecycle: sql<string | null>`${reflectionRecords.lifecycle}`
        .as("record_lifecycle"),
      structural_height: reflectionRecords.structuralHeight,
      processing_generation: reflectionRecords.processingGeneration,
      plaintext_payload_bytes: page
        ? boundedOrdinaryPayloadBytes()
        : reflectionRecordPayloadRepresentations.plaintextPayloadBytes,
    })
      .from(roomEvents)
      .innerJoin(rooms, eq(rooms.id, roomEvents.roomId))
      .leftJoin(reflectionRecords, and(
        eq(roomEvents.projectionKind, "native"),
        eq(reflectionRecords.recordId, roomEvents.recordId),
      ))
      .leftJoin(reflectionRecordSuccessors, and(
        eq(roomEvents.projectionKind, "native"),
        eq(reflectionRecordSuccessors.successorRecordId, roomEvents.recordId),
      ))
      .leftJoin(reflectionRecordPayloadRepresentationHeads, and(
        eq(roomEvents.projectionKind, "native"),
        eq(reflectionRecordPayloadRepresentationHeads.recordId, roomEvents.recordId),
        eq(reflectionRecordPayloadRepresentationHeads.representation, "ordinary"),
      ))
      .leftJoin(reflectionRecordPayloadRepresentations, and(
        eq(
          reflectionRecordPayloadRepresentations.recordId,
          reflectionRecordPayloadRepresentationHeads.recordId,
        ),
        eq(
          reflectionRecordPayloadRepresentations.representation,
          reflectionRecordPayloadRepresentationHeads.representation,
        ),
        eq(
          reflectionRecordPayloadRepresentations.representationGeneration,
          reflectionRecordPayloadRepresentationHeads.currentRepresentationGeneration,
        ),
      ))
      .where(and(
        eq(roomEvents.roomId, input.roomId),
        scope,
        page && gt(roomEvents.sequence, page.after),
        page && lte(roomEvents.sequence, page.through),
      ))
      .orderBy(asc(roomEvents.sequence));
  return page ? query.limit(HISTORY_PAGE_SIZE) : query;
}
export class OrdinaryJournalRepresentationUnavailableError extends Error {}

function openJournalEvent(row: RecordProductPostgresRow): OrdinaryStenographerJournalEventView {
  const id = stringValue(row, "id");
  const projectionKind = stringValue(row, "projection_kind");
  let statement: string;
  if (projectionKind === "legacy") {
    if (row["statement"] === null) {
      throw new OrdinaryJournalRepresentationUnavailableError("Legacy ordinary Journal representation is unavailable");
    }
    statement = stringValue(row, "statement");
  } else if (projectionKind === "native") {
    const recordId = stringValue(row, "record_id");
    const bytes = row["plaintext_payload_bytes"];
    if (recordId !== id || !(bytes instanceof Uint8Array)) {
      throw new OrdinaryJournalRepresentationUnavailableError("Native ordinary Journal representation is unavailable");
    }
    const record = decodeDurableRecordEnvelope({
      recordRef: recordId,
      lifecycle: stringValue(row, "record_lifecycle") as
        | "current"
        | "stale"
        | "superseded"
        | "resolved"
        | "sunset",
      structuralHeight: integerValue(row, "structural_height"),
      processingGeneration: integerValue(row, "processing_generation"),
      payloadBytes: bytes,
    });
    if (record.recordRef !== id) {
      throw new Error("Native ordinary Journal identity is inconsistent");
    }
    assertStenographerRecordPayloadBinding(record, {
      eventId: id,
      roomId: stringValue(row, "room_id"),
      namespaceId: stringValue(row, "namespace_id"),
      kind: stringValue(row, "kind") as RoomEventKind,
      status: stringValue(row, "status") as
        | "active"
        | "superseded"
        | "resolved",
      sourceMessageIds: integerArrayValue(row, "source_message_ids"),
      extractorVersion: stringValue(row, "extractor_version"),
    });
    statement = record.semantic.statement;
  } else {
    throw new TypeError("Invalid Journal projection kind");
  }
  return {
    id,
    roomId: stringValue(row, "room_id"),
    sequence: integerValue(row, "sequence"),
    kind: stringValue(row, "kind") as RoomEventKind,
    statement,
    status: stringValue(row, "status") as OrdinaryStenographerJournalEventView["status"],
    supersedesEventId: nullableString(row, "supersedes_event_id"),
    resolvesEventId: nullableString(row, "resolves_event_id"),
  };
}

export async function readOrdinaryStenographerJournalEvents(
  executor: RecordProductPostgresExecutor,
  input: OrdinaryStenographerJournalRead,
): Promise<readonly OrdinaryStenographerJournalEventView[]> {
  const rows = await executeTypedRecordProductQuery(executor, journalRowsQuery(recordProductTypedDb, input));
  return rows.map(openJournalEvent);
}

export interface OrdinaryStenographerExtractionHistory {
  readonly events: readonly (OrdinaryStenographerJournalEventView & {
    readonly processingGeneration: number | null;
  })[];
  readonly unavailableIds: ReadonlySet<string>;
  readonly maximumSequence: number;
  readonly unavailableReasons: ReadonlyMap<string, JournalIsolationReason>;
}

/** An unreadable ordinary body cannot contribute a statement, duplicate, or transition target. */
export async function readOrdinaryStenographerExtractionHistory(
  executor: RecordProductPostgresExecutor,
  input: OrdinaryStenographerJournalRead,
): Promise<OrdinaryStenographerExtractionHistory> {
  const [bound] = await executeTypedRecordProductQuery(executor, journalHighWater(recordProductTypedDb, input.roomId));
  if (!bound) throw new Error("Journal sequence boundary is unavailable");
  return openExtractionHistory(integerValue(bound, "high_water"), input, undefined, page =>
    executeTypedRecordProductQuery(executor, journalRowsQuery(recordProductTypedDb, input, page)));
}

/** Both the claim transaction and read-only recovery assessment use their own live Drizzle handle. */
export async function readOrdinaryStenographerPromptHistory(
  db: Pick<DirectDatabase, "select">, roomId: string, afterSequence: number,
  requiredIds?: readonly string[],
): Promise<OrdinaryStenographerExtractionHistory> {
  const input = { roomId, afterSequence, activeOnly: true };
  const [bound] = await journalHighWater(db, roomId);
  if (!bound) throw new Error("Journal sequence boundary is unavailable");
  return openExtractionHistory(bound.high_water, input, requiredIds, async page =>
    await journalRowsQuery(db, input, page, requiredIds));
}

async function openExtractionHistory(
  maximumSequence: number,
  input: OrdinaryStenographerJournalRead,
  requiredIds: readonly string[] | undefined,
  readPage: (page: { after: number; through: number }) => Promise<readonly RecordProductPostgresRow[]>,
): Promise<OrdinaryStenographerExtractionHistory> {
  const openedStatuses = new Map<string, OrdinaryStenographerJournalEventView["status"]>();
  const unavailableIds = new Set<string>();
  const unavailableReasons = new Map<string, JournalIsolationReason>();
  const wanted = requiredIds && new Set(requiredIds);
  const events: Array<OrdinaryStenographerExtractionHistory["events"][number]> = [];
  let cursor = 0;
  while (cursor < maximumSequence) {
    const rows = await readPage({ after: cursor, through: maximumSequence });
    for (const row of rows) {
      const id = stringValue(row, "id");
      const sequence = integerValue(row, "sequence");
      if (sequence <= cursor || sequence > maximumSequence) throw new Error("Invalid Journal history page");
      cursor = sequence;
      let event: OrdinaryStenographerJournalEventView;
      try {
        event = openJournalEvent(row);
      } catch (error) {
        if (!(error instanceof InvalidStenographerRecordBindingError || error instanceof RecordPayloadCodecError)) throw error;
        unavailableReasons.set(id, "invalid_record");
        unavailableIds.add(id);
        continue;
      }
      // New transitions always point to an earlier event in this Room. A missing,
      // cyclic or unreadable predecessor invalidates only its own descendants.
      const predecessor = event.supersedesEventId ?? event.resolvesEventId;
      const relation = event.supersedesEventId !== null ? "supersedes"
        : event.resolvesEventId !== null ? "resolves" : null;
      const edgeMismatch = row["projection_kind"] === "native"
        && (nullableString(row, "predecessor_record_id") !== predecessor
          || nullableString(row, "relation") !== relation);
      // The Journal writer closes the target in the same transaction as its successor.
      const expectedStatus = event.supersedesEventId !== null ? "superseded" : "resolved";
      if (edgeMismatch || row["disputed_legacy_predecessor"] === true
        || (predecessor !== null && openedStatuses.get(predecessor) !== expectedStatus)) {
        unavailableReasons.set(id, "unverified_predecessor");
        unavailableIds.add(id);
        continue;
      }
      openedStatuses.set(id, event.status);
      if (event.status === "active" && sequence > (input.afterSequence ?? 0) && (!wanted || wanted.has(id))) {
        events.push({
          ...event,
          processingGeneration: row["projection_kind"] === "native" ? integerValue(row, "processing_generation") : null,
        });
      }
    }
    if (rows.length < HISTORY_PAGE_SIZE) break;
  }
  return { events, maximumSequence, unavailableIds, unavailableReasons };
}

export async function readOrdinaryStenographerJournalEventsWithHandle(
  handle: RecordProductPostgresHandle,
  input: OrdinaryStenographerJournalRead,
): Promise<readonly OrdinaryStenographerJournalEventView[]> {
  assertVerifiedRecordProductPostgresHandle(handle);
  return readOrdinaryStenographerJournalEvents(handle, input);
}
/** Trusted SQL fragments owned with the mixed-representation decoder. */
export const ORDINARY_STENOGRAPHER_STATEMENT_PROJECTION_SQL = `CASE
  WHEN event.projection_kind = 'legacy' THEN event.statement
  ELSE convert_from(payload.plaintext_payload_bytes, 'UTF8')::jsonb->>'statement'
END`;

export const ORDINARY_STENOGRAPHER_RECORD_JOIN_SQL = `
LEFT JOIN reflection_record_payload_representation_heads head
  ON event.projection_kind = 'native'
 AND head.record_id = event.record_id
 AND head.representation = 'ordinary'
LEFT JOIN reflection_record_payload_representations payload
  ON payload.record_id = head.record_id
 AND payload.representation = head.representation
 AND payload.representation_generation = head.current_representation_generation`;
