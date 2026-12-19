import { DurableSleepSourceOwnerDisabledError } from "@nautilo/reflection";
import type { ColdSource } from "./cold-authority-proof";
import type { RecordProductPostgresExecutor } from "./product-postgres";

/** Compare the exact stenographerMessageObservationFingerprint v1 preimage
 * under live locks. PostgreSQL's to_json(text) escapes a JSON string, while
 * json_build_array would insert spaces absent from JSON.stringify. Never
 * trust an edit counter alone: older writers can change content in place. */
export async function verifyJournalMessages(tx: RecordProductPostgresExecutor, sources: readonly ColdSource[],
  room: string, leaf: string, reportDisabledOwner = false) {
  const ids: number[] = [];
  const revisions: string[] = [];
  const digests: string[] = [];
  for (const source of sources) {
    const id = Number(source.logicalSourceRef.slice("message:".length));
    if (source.sourceKind !== "message" || source.terminalAuthorityLeafHandle !== leaf
      || !Number.isSafeInteger(id) || id <= 0 || source.logicalSourceRef !== "message:" + id
      || !source.observedRevision || !source.observedContentFingerprint) return false;
    ids.push(id);
    revisions.push(source.observedRevision);
    digests.push(source.observedContentFingerprint);
  }
  const [result] = await tx.query<{matched: number; disabled: boolean}>(`
    WITH locked AS MATERIALIZED (
      SELECT u.disabled_at IS NOT NULL AS disabled,
        CASE WHEN u.disabled_at IS NULL THEN
          q.digest = 'sha256:' || encode(sha256(convert_to(
            '["nautilo/stenographer/message-observation/v1",' || m.id::text || ',' ||
            m.edit_revision::text || ',' || to_json(m.content)::text || ']', 'UTF8')), 'hex')
        END AS matches
      FROM unnest($1::bigint[], $2::text[], $3::text[]) q(id,revision,digest)
      JOIN session_messages m ON m.id=q.id
      JOIN sessions s ON s.id=m.session_id
      JOIN rooms r ON r.id=s.room_id AND r.namespace_id=$4::uuid
      JOIN users u ON u.id=s.owner_id
      WHERE s.room_id=$5::uuid AND m.content IS NOT NULL AND m.edit_revision::text=q.revision
      FOR SHARE OF m, s, u
    )
    SELECT count(*) FILTER (WHERE matches)::int AS matched, bool_or(disabled) AS disabled
    FROM locked`, [ids, revisions, digests, leaf, room]);
  if (result?.disabled && reportDisabledOwner) throw new DurableSleepSourceOwnerDisabledError();
  return result?.matched === sources.length;
}
