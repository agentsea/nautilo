import { REFLECTION_RECORD_COLLECTION_LIMITS } from "@nautilo/db";
import type { DurableModelExposureDependency } from "@nautilo/reflection/durable";
import { DurableSleepSourceOwnerDisabledError, type RoomEventKind } from "@nautilo/reflection";
import type { RecordProductPostgresExecutor } from "./product-postgres";
import {
  stenographerJournalEventObservationFingerprint, stenographerJournalRollupObservationFingerprint,
  stenographerMessageObservationFingerprint,
} from "./postgres-ordinary-stenographer-publisher";

import type { ColdRollupInputs, ColdSource } from "./cold-authority-proof";
import { rollupPrefix } from "./journal-proof-graph";
import { rollupNodes } from "./postgres-journal-rollups";
export interface ColdSourceFingerprints {
  memory(row: { id: string; type: string; content: string; contentRevision: number }): string;
  profileSoul(row: { agentId: string; profileId: string; userId: string; soulRevision: number; soulFile: string }): string;
}

export type ColdProofSourceReadOptions = Readonly<{ lockSourceRows?: true; originRoomId?: string; reportDisabledOwner?: true }>;

const uuid = /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;
const prefixes = new Map([["message","message:"], ["memory","memory:"], ["profile_soul","agent-soul:"],
  ["journal_event","journal-event:"], ["journal_rollup","journal-rollup:"]]);
function coordinate(input: ColdSource, idx: number) {
  const prefix = prefixes.get(input.sourceKind);
  if (!prefix || !input.logicalSourceRef.startsWith(prefix) || !uuid.test(input.terminalAuthorityLeafHandle)) return null;
  const id = input.logicalSourceRef.slice(prefix.length);
  if (input.sourceKind === "message") {
    if (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
    return {idx, k: input.sourceKind, msg: Number(id), ns: input.terminalAuthorityLeafHandle};
  }
  if (input.sourceKind === "journal_event" && (!input.originRoomId || !uuid.test(input.originRoomId)
    || input.observedRevision?.endsWith(":status:active") !== true || id !== id.toLowerCase())) return null;
  return uuid.test(id) ? {idx, k: input.sourceKind, obj: id, ns: input.terminalAuthorityLeafHandle,
    origin: input.originRoomId } : null;
}

/** Legacy statements have no Record projection. Authenticate their producer
 * coordinate and live sources under the same locks as the referring proof. */
export async function validateLegacyJournalEvents(tx: RecordProductPostgresExecutor, sources: readonly ColdSource[],
  room: string, leaf: string): Promise<boolean> {
  const events = sources.filter(s => s.sourceKind === "journal_event");
  const page = REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum;
  for (let start = 0; start < events.length; start += page) {
    const batch = events.slice(start, start + page).map(s => ({...s, originRoomId: room}));
    if (batch.some(s => s.terminalAuthorityLeafHandle !== leaf)) return false;
    const stamps = await readColdProofSources(tx, batch, "events", {lockSourceRows: true, originRoomId: room});
    if (stamps.some(stamp => stamp === null)) return false;
  }
  return true;
}

/** Authenticate a single ordinary rollup, then let the checkpointed traversal
 * open each child. Only its tuple identity is needed at final installation. */
export async function readColdRollup(tx: RecordProductPostgresExecutor, source: ColdSource):
  Promise<{ stamp: string; inputs: ColdRollupInputs } | null> {
  const { originRoomId: room, terminalAuthorityLeafHandle: leaf, logicalSourceRef: ref } = source;
  if (!room || !uuid.test(room) || !ref.startsWith(rollupPrefix) || !uuid.test(leaf)) return null;
  const rows = await rollupNodes(tx, [ref], room, leaf);
  const node = rows[0];
  if (rows.length !== 1 || !node || node.ref !== ref || node.immutableStamp !== source.observedContentFingerprint) return null;
  // rollupNodes appends the authenticated rollup itself after its inputs.
  const identity = node.sources.at(-1);
  if (identity?.logicalSourceRef !== ref || identity.observedRevision !== source.observedRevision) return null;
  const [stamp] = await readColdProofSources(tx, [source]);
  if (!stamp) return null;
  const sources = node.sources.slice(0, -1).map(s => ({
    sourceKind: s.sourceKind, logicalSourceRef: s.logicalSourceRef, terminalAuthorityLeafHandle: leaf,
    observedRevision: s.observedRevision!, observedContentFingerprint: s.observedContentFingerprint!, originRoomId: room,
  }));
  const exposures = node.inputs.flatMap((recordRef, i) => recordRef.startsWith(rollupPrefix) ? [] : [{
    kind: "record" as const, recordRef, observedProcessingGeneration: node.generations[i]!, terminalAuthorityLeafHandles: [leaf],
  }]);
  return { stamp, inputs: { sources, exposures } };
}

/** Payloads are used once to compare the producing observation's canonical fingerprint.
 * Final validation requests only MVCC identities, exact source revision and access edges. */
export async function readColdProofSources(
  tx: RecordProductPostgresExecutor, requests: readonly ColdSource[], fingerprints?: ColdSourceFingerprints | "messages" | "events",
  options?: ColdProofSourceReadOptions,
): Promise<(string | null)[]> {
  const result: (string | null)[] = Array.from({ length: requests.length }, () => null);
  const coords = requests.map(coordinate).filter(c => c !== null && (fingerprints !== "messages" || c.k === "message")
    && (fingerprints !== "events" || c.k === "journal_event"));
  if (!coords.length) return result;
  const lock = (tables: "m, s, u" | "m, e" | "p, u" | "e") => options?.lockSourceRows ? `FOR SHARE OF ${tables}` : "";
  const rows = await tx.query<{idx: number; stamp: string | null; revision: string; payload: string | null}>(`
    WITH requested AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($1::text::jsonb)
      AS q(idx integer,k text,msg bigint,obj uuid,ns uuid,origin uuid))
    SELECT * FROM (
    SELECT q.idx,CASE WHEN u.disabled_at IS NULL THEN jsonb_build_array(m.xmin::text,s.room_id,s.owner_id)::text END AS stamp,m.edit_revision::text AS revision,
      CASE WHEN $2::boolean AND u.disabled_at IS NULL THEN jsonb_build_array(m.id,m.edit_revision,m.content)::text END AS payload
      FROM requested q JOIN session_messages m ON m.id=q.msg JOIN sessions s ON s.id=m.session_id
      JOIN rooms r ON r.id=s.room_id AND r.namespace_id=q.ns JOIN users u ON u.id=s.owner_id
      WHERE q.k='message' AND ($3::uuid IS NULL OR s.room_id=$3::uuid) AND m.content IS NOT NULL ${lock("m, s, u")}
    ) messages
    UNION ALL SELECT * FROM (
    SELECT q.idx,jsonb_build_array(m.xmin::text,e.xmin::text)::text,m.content_revision::text,
      CASE WHEN $2 THEN jsonb_build_array(m.id,m.type,m.content,m.content_revision)::text END
      FROM requested q JOIN memories m ON m.id=q.obj JOIN memory_namespaces e ON e.memory_id=m.id AND e.namespace_id=q.ns
      WHERE q.k='memory' AND m.tier<=2 AND m.type IS NOT NULL AND m.content IS NOT NULL ${lock("m, e")}
    ) memory_sources
    UNION ALL SELECT * FROM (
    SELECT q.idx,CASE WHEN u.disabled_at IS NULL THEN jsonb_build_array(p.xmin::text,a.id,p.user_id)::text END,p.soul_revision::text,
      CASE WHEN $2 AND u.disabled_at IS NULL THEN jsonb_build_array(p.agent_id,p.id,p.user_id,p.soul_revision,p.soul_file)::text END
      FROM requested q JOIN profiles p ON p.agent_id=q.obj
      JOIN actors a ON a.agent_id=p.agent_id AND a.owner_id=p.user_id AND a.kind='agent'
      JOIN users u ON u.id=p.user_id
      WHERE q.k='profile_soul' AND p.soul_file IS NOT NULL ${lock("p, u")}
    ) profile_sources
    UNION ALL SELECT * FROM (
    SELECT q.idx,jsonb_build_array(e.xmin::text,r.id)::text,'sequence:'||e.sequence||':status:'||e.status,
      CASE WHEN $2 THEN jsonb_build_array(e.id,e.sequence,e.kind,e.statement,e.status)::text END
      FROM requested q JOIN room_events e ON e.id=q.obj JOIN rooms r ON r.id=e.room_id AND r.namespace_id=q.ns
      WHERE q.k='journal_event' AND e.projection_kind='legacy' AND e.statement IS NOT NULL
        AND e.room_id=q.origin AND ($3::uuid IS NULL OR e.room_id=$3::uuid) AND e.status='active'
        AND e.crypto_object_id IS NULL AND cardinality(e.source_message_ids)>0
        AND cardinality(e.source_message_ids) = (SELECT count(*) FROM (
          SELECT m.id FROM unnest(e.source_message_ids) ids(id)
          JOIN session_messages m ON m.id=ids.id
          JOIN sessions s ON s.id=m.session_id AND s.room_id=e.room_id
          JOIN users u ON u.id=s.owner_id AND u.disabled_at IS NULL
          WHERE m.content IS NOT NULL ${lock("m, s, u")}
        ) verified) ${lock("e")}
    ) journal_events
    UNION ALL SELECT * FROM (
    SELECT q.idx,jsonb_build_array(e.xmin::text,r.id)::text,'through:'||e.through_event_sequence||':version:'||e.compactor_version,
      CASE WHEN $2 THEN jsonb_build_array(e.id,e.through_event_sequence,e.content,e.compactor_version,e.model_exposure_dependencies)::text END
      FROM requested q JOIN room_event_rollups e ON e.id=q.obj JOIN rooms r ON r.id=e.room_id AND r.namespace_id=q.ns
      WHERE q.k='journal_rollup' AND e.content IS NOT NULL ${lock("e")}
    ) journal_rollups`, [JSON.stringify(coords), fingerprints !== undefined, options?.originRoomId ?? null]);
  const seen = new Set<number>();
  for (const row of rows) {
    const request = requests[row.idx]!;
    if (seen.has(row.idx)) { result[row.idx] = null; continue; }
    seen.add(row.idx);
    if ((request.observedRevision ?? (request.sourceKind === "memory" ? "0" : undefined)) !== row.revision) continue;
    // A matched owner with a disabled account returns neither a stamp nor a body.
    if (row.stamp === null) {
      if (options?.reportDisabledOwner) throw new DurableSleepSourceOwnerDisabledError();
      continue;
    }
    if (fingerprints) {
      if (!row.payload) continue;
      const v = JSON.parse(row.payload) as [string, string, string, string, unknown];
      let fingerprint: string;
      switch (request.sourceKind) {
        case "message":
          fingerprint = stenographerMessageObservationFingerprint({messageId: Number(v[0]), editRevision: Number(v[1]), content: v[2]}); break;
        case "memory":
          if (typeof fingerprints === "string") continue;
          fingerprint = fingerprints.memory({id: v[0], type: v[1], content: v[2], contentRevision: Number(v[3])}); break;
        case "profile_soul":
          if (typeof fingerprints === "string") continue;
          fingerprint = fingerprints.profileSoul({agentId: v[0], profileId: v[1], userId: v[2], soulRevision: Number(v[3]), soulFile: String(v[4])}); break;
        case "journal_event":
          fingerprint = stenographerJournalEventObservationFingerprint({ eventId: v[0], sequence: Number(v[1]),
            kind: v[2] as RoomEventKind, statement: v[3], status: v[4] as "active" | "resolved" | "superseded" }); break;
        case "journal_rollup":
          fingerprint = stenographerJournalRollupObservationFingerprint({rollupId: v[0], throughEventSequence: Number(v[1]),
            content: v[2], compactorVersion: v[3], ...(v[4] === null ? {} : {modelExposureDependencies: v[4] as DurableModelExposureDependency[]})}); break;
        default: continue;
      }
      if (request.observedContentFingerprint !== fingerprint) continue;
    }
    result[row.idx] = row.stamp;
  }
  return result;
}
