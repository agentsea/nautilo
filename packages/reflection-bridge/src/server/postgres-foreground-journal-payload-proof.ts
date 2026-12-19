import { REFLECTION_RECORD_COLLECTION_LIMITS, roomJournalVerifiedPayloads } from "@nautilo/db";
import { executeTypedRecordProductQuery, recordProductTypedDb, type RecordProductPostgresExecutor } from "./product-postgres";

const pageSize = REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum;

export async function writeVerifiedForegroundJournalPayloads(tx: RecordProductPostgresExecutor,
  verified: readonly Readonly<{ recordId: string; publicationProcessingGeneration: number }>[]) {
  if (!verified.length) return;
  for (let start = 0; start < verified.length; start += pageSize) {
    await executeTypedRecordProductQuery(tx, recordProductTypedDb.insert(roomJournalVerifiedPayloads)
      .values(verified.slice(start, start + pageSize).map(row => ({ ...row, representationGeneration: 1 })))
      .onConflictDoNothing({ target: roomJournalVerifiedPayloads.recordId }));
  }
}
