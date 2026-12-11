import {
  and, eq, reflectionAuthorityCutoffs as cutoffs, reflectionRecordAuthorityClosure as closureRows,
  reflectionRecordPayloadRepresentationHeads as heads, reflectionRecordPayloadRepresentations as representations,
} from "@nautilo/db";
import { decodeRecordPayloadV1, type RecordPayloadV1 } from "../record-payload-v1";
import { executeTypedRecordProductQuery, recordProductTypedDb as db, type RecordProductPostgresExecutor } from "./product-postgres";

export class AttachmentAuthorityUnavailable extends Error {
  constructor(readonly waitingForDependency: boolean) {
    super("Reflection source attachment unavailable");
  }
}

type AttachmentEvidence = Pick<RecordPayloadV1, "childRecordIds" | "modelExposureDependencies"
  | "sourceDependencies" | "terminalAuthorityLeafHandles">;

const same = (first: readonly string[], second: readonly string[]) =>
  JSON.stringify([...first].sort()) === JSON.stringify([...second].sort());

/**
 * A Namespace still exists after a Memory loses its edge to it. Only inspect
 * payload coordinates for leaves with an attachment change. Each ancestor
 * waits for its immediate inputs to finish their own check on the same leaf.
 * The cutoff fences every generation in that closure, including unpaged work.
 */
export async function assertAuthorityAttachments(
  tx: RecordProductPostgresExecutor,
  recordRef: string,
  generation: number,
  evidence: "ordinary" | AttachmentEvidence,
): Promise<void> {
  const closure = await executeTypedRecordProductQuery(tx, db.select({
    terminalLeafHandle: closureRows.terminalLeafHandle,
    requiresAttachmentCheck: cutoffs.requiresAttachmentCheck,
  }).from(closureRows)
    .innerJoin(cutoffs, eq(cutoffs.terminalLeafHandle, closureRows.terminalLeafHandle))
    .where(and(eq(closureRows.recordId, recordRef), eq(closureRows.closureGeneration, generation))));
  if (!closure.length) throw new AttachmentAuthorityUnavailable(false);
  if (!closure.some(row => row.requires_attachment_check)) return;
  let payload: AttachmentEvidence;
  if (evidence === "ordinary") {
    const [row] = await executeTypedRecordProductQuery(tx, db.select({
      plaintextPayloadBytes: representations.plaintextPayloadBytes,
    }).from(heads).innerJoin(representations, and(
      eq(representations.recordId, heads.recordId),
      eq(representations.representation, heads.representation),
      eq(representations.representationGeneration, heads.currentRepresentationGeneration),
    )).where(and(eq(heads.recordId, recordRef), eq(heads.representation, "ordinary"))));
    if (!(row?.plaintext_payload_bytes instanceof Uint8Array)) throw new AttachmentAuthorityUnavailable(false);
    try { payload = decodeRecordPayloadV1(row.plaintext_payload_bytes); }
    finally { row.plaintext_payload_bytes.fill(0); }
  } else payload = evidence;
  if (!same(payload.terminalAuthorityLeafHandles, closure.map(row => row.terminal_leaf_handle))) {
    throw new AttachmentAuthorityUnavailable(false);
  }

  const exposures = payload.modelExposureDependencies ?? [];
  const sources = [...payload.sourceDependencies.filter(source => source.authorityBearing),
    ...exposures.filter(source => source.kind === "source")];
  const memories = sources.filter(source => source.sourceKind === "memory");
  if (memories.length) {
    const rows = await tx.query(
      `SELECT q.ordinal
         FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS q(ref, leaf, revision, ordinal)
         JOIN memories m ON m.id = CASE WHEN q.ref ~ '^memory:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
           THEN substr(q.ref, 8)::uuid END
         JOIN memory_namespaces e ON e.memory_id = m.id AND e.namespace_id::text = q.leaf
        WHERE m.tier <= 2 AND m.content_revision::text = q.revision
        FOR SHARE OF m, e`,
      [memories.map(m => m.logicalObjectRef), memories.map(m => m.terminalAuthorityLeafHandle),
        memories.map(m => m.observedRevision ?? "0")],
    );
    if (rows.length !== memories.length) throw new AttachmentAuthorityUnavailable(false);
  }

  const inherited = new Map(exposures.filter(e => e.kind === "record").map(e => [e.recordId, e]));
  const dependencies = [...new Set([...payload.childRecordIds, ...inherited.keys()])];
  const derived = new Set(sources.map(source => source.terminalAuthorityLeafHandle));
  if (dependencies.length) {
    const rows = await tx.query<{record_id: string; handles: readonly string[]; ready: boolean; pending: boolean;
      processing_generation: number; retired: boolean}>(
      `SELECT r.record_id, r.processing_generation,
              (r.lifecycle = 'superseded' AND s.relation = 'supersedes'
                OR r.lifecycle = 'resolved' AND s.relation = 'resolves') AS retired,
              ARRAY(SELECT c.terminal_leaf_handle FROM reflection_record_authority_closure c
                     WHERE c.record_id = r.record_id AND c.closure_generation = p.projection_generation) AS handles,
              p.processing_state = 'current'
                AND public.reflection_authority_is_fresh(r.record_id, p.projection_generation) AS ready,
              p.processing_state IN ('dirty', 'reconciling', 'current') AS pending
         FROM reflection_records r
         JOIN reflection_record_authority_projections p ON p.record_id = r.record_id AND p.current
         LEFT JOIN reflection_record_successors s ON s.predecessor_record_id = r.record_id
        WHERE r.record_id = ANY($1::text[]) AND r.disposition = 'available' AND r.lifecycle <> 'sunset'
          AND NOT EXISTS (SELECT 1 FROM reflection_record_authority_blocks b WHERE b.record_id = r.record_id)`,
      [dependencies],
    );
    if (rows.length !== dependencies.length) throw new AttachmentAuthorityUnavailable(false);
    let waiting = false;
    for (const row of rows) {
      const exposure = inherited.get(row.record_id);
      if (!row.handles.length || (exposure && (!same(exposure.terminalAuthorityLeafHandles, row.handles)
        || (row.processing_generation !== exposure.observedProcessingGeneration
          && !(row.retired && row.processing_generation === exposure.observedProcessingGeneration + 1))))) {
        throw new AttachmentAuthorityUnavailable(false);
      }
      for (const handle of row.handles) derived.add(handle);
      if (!row.ready && row.handles.some(handle => closure.some(c => c.requires_attachment_check && c.terminal_leaf_handle === handle))) {
        if (!row.pending) throw new AttachmentAuthorityUnavailable(false);
        waiting = true;
      }
    }
    if (waiting) throw new AttachmentAuthorityUnavailable(true);
  }
  if (!same([...derived], payload.terminalAuthorityLeafHandles)) throw new AttachmentAuthorityUnavailable(false);
}
