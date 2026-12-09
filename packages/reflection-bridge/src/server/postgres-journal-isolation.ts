import {
  and, eq, inArray, lte, roomEvents, roomJournalEventIsolations as isolations, sql,
} from "@nautilo/db";

import type { OrdinaryStenographerExtractionHistory } from "./postgres-ordinary-stenographer-journal";
import { executeTypedRecordProductQuery as execute, recordProductTypedDb as db, type RecordProductPostgresExecutor } from "./product-postgres";

const CHANGE_PAGE = 64;
export type JournalIsolationReason = typeof isolations.$inferInsert.reason;

/**
 * Called after opening the entire Room at the publication lock. A partial prompt
 * or preview must never infer that an unobserved event has recovered.
 */
export async function reconcileJournalIsolations(
  tx: RecordProductPostgresExecutor,
  roomId: string,
  history: Pick<OrdinaryStenographerExtractionHistory, "maximumSequence" | "unavailableReasons">,
): Promise<void> {
  const existing = await execute(tx, db.select({ event_id: isolations.eventId, reason: isolations.reason })
    .from(isolations).innerJoin(roomEvents, eq(roomEvents.id, isolations.eventId))
    .where(and(eq(isolations.roomId, roomId), eq(roomEvents.roomId, roomId), lte(roomEvents.sequence, history.maximumSequence))));
  const known = new Map(existing.map(row => [row.event_id, row.reason]));
  const repaired = [...known.keys()].filter(id => !history.unavailableReasons.has(id));
  for (let i = 0; i < repaired.length; i += CHANGE_PAGE) {
    await execute(tx, db.delete(isolations).where(and(eq(isolations.roomId, roomId),
      inArray(isolations.eventId, repaired.slice(i, i + CHANGE_PAGE)))));
  }
  // A healthy or previously observed Room produces no writes. Bound each
  // statement even when the first inspection discovers a large damaged branch.
  for (const reason of ["invalid_record", "unverified_predecessor"] as const) {
    const changed: string[] = [];
    for (const [id, observed] of history.unavailableReasons) {
      if (observed === reason && known.get(id) !== reason) changed.push(id);
    }
    for (let i = 0; i < changed.length; i += CHANGE_PAGE) {
      await execute(tx, db.insert(isolations).select(db.select({
        eventId: roomEvents.id, roomId: roomEvents.roomId, reason: sql<JournalIsolationReason>`${reason}`.as("reason"),
        observedAt: sql<Date>`statement_timestamp()`.as("observed_at"),
      }).from(roomEvents).where(and(eq(roomEvents.roomId, roomId), lte(roomEvents.sequence, history.maximumSequence),
        inArray(roomEvents.id, changed.slice(i, i + CHANGE_PAGE))))).onConflictDoUpdate({
        target: isolations.eventId, set: { reason },
        setWhere: sql`${isolations.roomId} = ${roomId} AND ${isolations.reason} is distinct from ${reason}`,
      }));
    }
  }
}
