import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { DirectDatabase } from "../config/direct-database";

type SqlReference = SQL | AnyPgColumn;

/** Declare that this transaction selects extraction inputs with retirement filtering. */
export const JOURNAL_RETIREMENT_AWARE_EXTRACTION_SQL =
  "SELECT set_config('nautilo.journal_retirement_aware', 'v1', true)";

export function markRetirementAwareJournalExtraction(tx: Pick<DirectDatabase, "execute">) {
  return tx.execute(sql`SELECT set_config('nautilo.journal_retirement_aware', 'v1', true)`);
}

export type StenographerExtractionAuthorityLane =
  | "live"
  | "historical"
  | "rebuild";

type StenographerDisabledSourceAuthorityRefs = Readonly<{
  lane: StenographerExtractionAuthorityLane;
  roomId: SqlReference;
  cursorMessageId: SqlReference;
  extractionScanProgress: SqlReference;
  lastExtractionErrorCode: SqlReference;
  extractionAuthorizationWaitLane: SqlReference;
  extractionAuthorizationWaitingSince: SqlReference;
}>;

/**
 * Exact durable disabled-Human hold used by both scheduling and health.
 *
 * New holds persist the exact selected message/source-owner pairs in operational scan
 * state. Legacy authority failures fall back only to owners inside the failed
 * current batch range. If a legacy failure came solely from prior context it
 * gets one metadata/body re-evaluation, which records the exact owner set
 * before any new batch or provider attempt is reserved.
 */
export function stenographerDisabledSourceAuthorityHold(
  refs: StenographerDisabledSourceAuthorityRefs,
): SQL {
  const batchLane = refs.lane === "historical" ? "historical" : "live";
  return sql`(
    (
      ${refs.extractionScanProgress}->'authorityHold'->>'lane' = ${refs.lane}
      AND EXISTS (
        SELECT 1
        FROM jsonb_to_recordset(
          CASE
            WHEN jsonb_typeof(
              ${refs.extractionScanProgress}->'authorityHold'->'sources'
            ) = 'array'
              THEN ${refs.extractionScanProgress}->'authorityHold'->'sources'
            ELSE '[]'::jsonb
          END
        ) AS held_source("messageId" bigint, "sourceOwnerId" text)
        INNER JOIN session_messages held_message
          ON held_message.id = held_source."messageId"
        INNER JOIN sessions held_session
          ON held_session.id = held_message.session_id
          AND held_session.owner_id::text = held_source."sourceOwnerId"
          AND held_session.room_id = ${refs.roomId}
        INNER JOIN users held_user ON held_user.id = held_session.owner_id
        WHERE held_user.disabled_at IS NOT NULL
          AND held_message.transcript_origin = 'main'
          AND held_message.role IN ('user', 'assistant', 'tool')
          AND COALESCE(held_message.metadata->>'originatedBy', '') <> 'task'
          AND NOT EXISTS (
            SELECT 1 FROM room_silence_state held_silence
            WHERE held_silence.room_id = held_session.room_id
              AND held_silence.kind = 'deaf'
              AND held_message.created_at >= held_silence.started_at
              AND held_message.created_at <= held_silence.expires_at
          )
      )
    )
    OR (
      ${refs.extractionScanProgress}->'authorityHold' IS NULL
      AND (
        ${refs.lastExtractionErrorCode} = 'input_authority_unavailable'
        OR (
          ${refs.extractionAuthorizationWaitLane} = ${refs.lane}
          AND ${refs.extractionAuthorizationWaitingSince} IS NOT NULL
        )
      )
      AND EXISTS (
        SELECT 1
        FROM room_journal_batches held_batch
        INNER JOIN sessions held_session
          ON held_session.room_id = held_batch.room_id
        INNER JOIN session_messages held_message
          ON held_message.session_id = held_session.id
          AND held_message.id > held_batch.from_message_id_exclusive
          AND held_message.id <= held_batch.through_message_id_inclusive
        INNER JOIN users held_user ON held_user.id = held_session.owner_id
        WHERE held_batch.room_id = ${refs.roomId}
          AND held_batch.lane = ${batchLane}
          AND held_batch.from_message_id_exclusive = ${refs.cursorMessageId}
          AND held_batch.status IN ('failed', 'running')
          AND held_message.transcript_origin = 'main'
          AND held_message.role IN ('user', 'assistant', 'tool')
          AND COALESCE(held_message.metadata->>'originatedBy', '') <> 'task'
          AND NOT EXISTS (
            SELECT 1 FROM room_silence_state held_silence
            WHERE held_silence.room_id = held_batch.room_id
              AND held_silence.kind = 'deaf'
              AND held_message.created_at >= held_silence.started_at
              AND held_message.created_at <= held_silence.expires_at
          )
          AND held_user.disabled_at IS NOT NULL
      )
    )
  )`;
}

export function stenographerDisabledSourceAuthorityReady(
  refs: StenographerDisabledSourceAuthorityRefs,
): SQL {
  return sql`(${stenographerDisabledSourceAuthorityHold(refs)}) IS NOT TRUE`;
}

/** A confirmed skip belongs to one Room and rebuild generation. Reopening a Room later must never
 * bring a retired message back as prior model context or as a duplicate of a new Human input. */
export function journalSourceOutsideOwnerRetirement(room: SqlReference, message: SqlReference): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM room_journal_owner_retirements retired
    JOIN room_journal_state active ON active.room_id=retired.room_id AND active.rebuild_generation=retired.rebuild_generation
    WHERE retired.room_id=${room} AND ${message}>retired.from_message_id_exclusive
      AND ${message}<=retired.through_message_id_inclusive AND ${message}=ANY(retired.source_ids))`;
}
