import type { DurableRecordEnvelope } from "@nautilo/reflection/durable";
import { journalProofNode } from "./journal-proof-graph";
import type { RecordProductPostgresExecutor } from "./product-postgres";
import { decodeDurableRecordEnvelope } from "./record-mapping";
import { assertStenographerRecordPayloadBinding, type StenographerRecordPayloadBinding } from "./stenographer-record-publication";

export const journalIdentifier = /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;

type JournalRow = {
  id: string;
  stamp: string;
  kind: StenographerRecordPayloadBinding["kind"];
  status: StenographerRecordPayloadBinding["status"];
  sources: number[];
  extractor: string;
  generation: number;
  lifecycle: string;
  producer: string;
  access: string | null;
  pending: boolean;
  body: Uint8Array | null;
};

type GuardPage = {
  matched: number;
  unchanged: boolean;
  waiting: boolean;
  audiences: string[] | null;
  unprojected: string[] | null;
};

/**
 * Restrict this optimization to the ordinary native representation with a
 * single unambiguous publication, private origin and exact access alternative.
 * Every predicate is necessary on a warm read too. No scheduling index or
 * historical approval is authoritative here.
 */
export function coordinates(tx: RecordProductPostgresExecutor, refs: string[], room: string,
  leaf: string, bodies: true, includePending?: boolean): Promise<readonly JournalRow[]>;
export function coordinates(tx: RecordProductPostgresExecutor, refs: string[], room: string,
  leaf: string, bodies: false, includePending: boolean, expected: string[]): Promise<readonly GuardPage[]>;
export async function coordinates(tx: RecordProductPostgresExecutor, refs: string[], room: string,
  leaf: string, bodies: boolean, includePending = false, expected?: string[]) {
  if (!journalIdentifier.test(room) || !journalIdentifier.test(leaf) || !refs.every(ref => journalIdentifier.test(ref))) return [];
  // Reduce warm guards after locking. A missing row cannot be hidden by
  // another matching twice, even if the latter carries an identical stamp.
  return tx.query<JournalRow | GuardPage>(`
    WITH locked AS MATERIALIZED (
    SELECT r.record_id AS id, e.kind, e.status, e.source_message_ids AS sources, e.extractor_version AS extractor,
           r.processing_generation AS generation, r.lifecycle,
           r.producer_policy_version AS producer, a.access_namespace_id AS access,
           $5::boolean AND p.record_id IS NOT NULL AND (p.cutoff_processing_state IN ('dirty','reconciling')
             OR NOT public.reflection_authority_is_fresh(p.record_id,p.projection_generation)) AS pending,
           CASE WHEN $4::boolean THEN b.plaintext_payload_bytes END AS body,
           jsonb_build_array(r.xmin::text,h.xmin::text,b.xmin::text,h.current_representation_generation,
             e.xmin::text,pub.xmin::text,s.xmin::text,s.successor_record_id)::text AS stamp
      FROM unnest($1::text[]) wanted(id)
      JOIN reflection_records r ON r.record_id=wanted.id
      JOIN room_events e ON e.id=wanted.id::uuid AND e.record_id=r.record_id AND e.room_id=$2::uuid
        AND e.projection_kind='native' AND e.native_attached_at IS NOT NULL
      JOIN reflection_record_payload_representation_heads h ON h.record_id=r.record_id AND h.representation='ordinary'
      JOIN reflection_record_payload_representations b ON b.record_id=r.record_id AND b.representation=h.representation
        AND b.representation_generation=h.current_representation_generation
      JOIN reflection_record_publications pub ON pub.record_id=r.record_id AND pub.state='complete'
        AND pub.representation=h.representation AND pub.representation_generation=h.current_representation_generation
      LEFT JOIN reflection_record_successors s ON s.predecessor_record_id=r.record_id
      LEFT JOIN reflection_record_authority_projections p ON p.record_id=r.record_id AND p.current
      LEFT JOIN reflection_record_authority_alternatives a ON a.record_id=r.record_id AND a.projection_generation=p.projection_generation
        AND a.alternative_ordinal=0
     WHERE r.disposition='available' AND r.structural_height=0
       AND ((r.lifecycle='current' AND e.status='active' AND s.successor_record_id IS NULL)
         OR (r.lifecycle='resolved' AND e.status='resolved' AND s.relation='resolves')
         OR (r.lifecycle='superseded' AND e.status='superseded' AND s.relation='supersedes'))
       AND pub.publication_binding_ref ~ ('^journal:namespace:' || $3::text || ':ordinary:v[1-9][0-9]*$')
       AND (pub.origin_publication_binding_ref IS NULL OR pub.origin_publication_binding_ref=pub.publication_binding_ref)
       AND NOT EXISTS (SELECT 1 FROM reflection_record_publications other WHERE other.record_id=r.record_id
         AND other.state='complete' AND other.publication_id<>pub.publication_id)
       AND NOT EXISTS (SELECT 1 FROM reflection_record_payload_representation_heads ph
         WHERE ph.record_id=r.record_id AND ph.representation='protected')
       AND NOT EXISTS (SELECT 1 FROM reflection_record_authority_blocks ban WHERE ban.record_id=r.record_id)
       AND (p.record_id IS NULL OR ($5::boolean AND (p.cutoff_processing_state IN ('dirty','reconciling')
         OR (p.cutoff_processing_state='current' AND NOT public.reflection_authority_is_fresh(p.record_id,p.projection_generation))))
         OR (p.cutoff_processing_state='current'
         AND public.reflection_authority_is_fresh(p.record_id,p.projection_generation)
         AND NOT a.includes_public_boundary
         AND NOT EXISTS (SELECT 1 FROM reflection_record_authority_alternatives extra
           WHERE extra.record_id=p.record_id AND extra.projection_generation=p.projection_generation AND extra.alternative_ordinal<>0)
         AND ARRAY(SELECT c.terminal_leaf_handle FROM reflection_record_authority_closure c
           WHERE c.record_id=p.record_id AND c.closure_generation=p.projection_generation)=ARRAY[$3::text]))
     ORDER BY r.record_id FOR SHARE OF r,h,b,pub,e NOWAIT)
    ${bodies ? "SELECT * FROM locked" : `
      SELECT count(DISTINCT l.id)::int AS matched,
        bool_and(l.stamp = q.expected) AND count(*) = count(DISTINCT l.id) AS unchanged,
        bool_or(l.pending) AS waiting,
        array_agg(DISTINCT l.access::text) FILTER (WHERE l.access IS NOT NULL) AS audiences,
        array_agg(l.id) FILTER (WHERE l.access IS NULL) AS unprojected
      FROM locked l JOIN unnest($1::text[], $6::text[]) q(id, expected) ON q.id=l.id`}`,
  bodies ? [refs, room, leaf, bodies, includePending] : [refs, room, leaf, bodies, includePending, expected!]);
}

export function boundNode(record: DurableRecordEnvelope, row: JournalRow, roomId: string, namespaceId: string) {
  try {
    assertStenographerRecordPayloadBinding(record, {
      eventId: row.id, roomId, namespaceId, kind: row.kind, status: row.status,
      sourceMessageIds: row.sources, extractorVersion: row.extractor,
    });
  } catch { return null; }
  return journalProofNode(record, roomId, namespaceId, row.kind, row.stamp);
}

export function decodeJournalNode(row: JournalRow, room: string, leaf: string) {
  if (!row.body || (row.lifecycle !== "current" && row.lifecycle !== "superseded" && row.lifecycle !== "resolved")) return null;
  try {
    const record = decodeDurableRecordEnvelope({ recordRef: row.id, lifecycle: row.lifecycle, structuralHeight: 0,
      processingGeneration: row.generation, payloadBytes: row.body });
    return row.producer === record.semantic.producer.policyVersion ? boundNode(record, row, room, leaf) : null;
  } catch { return null; }
  finally { row.body.fill(0); }
}
