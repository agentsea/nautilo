import {
  and, eq, sql, REFLECTION_RECORD_BYTE_LIMITS, REFLECTION_RECORD_COLLECTION_LIMITS, reflectionAuthorityCutoffs as cutoffs, reflectionRecordAuthorityClosure as closureRows,
  reflectionRecordPayloadRepresentationHeads as heads, reflectionRecordPayloadRepresentations as representations,
} from "@nautilo/db";
import { validateLegacyJournalEvents } from "./postgres-cold-proof-sources";
import { journalIdentifier } from "./postgres-journal-evidence";
import { verifyJournalAttachments, type JournalAttachmentCache } from "./postgres-journal-attachments";
import { rollupNodes } from "./postgres-journal-rollups";
import { JournalProofCapacityExceeded, rollupPrefix } from "./journal-proof-graph";
import { decodeRecordPayloadV1, type RecordPayloadV1, type RecordPayloadModelExposureDependencyV1 } from "../record-payload-v1";
import { executeTypedRecordProductQuery, recordProductTypedDb as db, type RecordProductPostgresExecutor } from "./product-postgres";

export class AttachmentAuthorityUnavailable extends Error {
  constructor(readonly waitingForDependency: boolean,
    private readonly edge?: Readonly<{memoryId: string; namespaceId: string; revision: string}>) {
    super("Reflection source attachment unavailable");
    Object.defineProperty(this, "edge", {enumerable: false});
  }

  get missingEdge() {
    return this.edge;
  }
}

type AttachmentEvidence = Pick<RecordPayloadV1, "anchors" | "childRecordIds" | "modelExposureDependencies"
  | "sourceDependencies" | "terminalAuthorityLeafHandles" | "producer" | "sourceOwnedKind">;

const same = (first: readonly string[], second: readonly string[]) =>
  JSON.stringify([...first].sort()) === JSON.stringify([...second].sort());

type Source = Extract<RecordPayloadModelExposureDependencyV1, { kind: "source" }>;
type Observation = Omit<Source, "kind">;

// A rollup reference binds its own ordered inputs, not their current owners.
// Expand only ordinary, authenticated history. A protected rollup needs its
// own scoped opener. Neither a leaf match nor ordinary bytes may replace it.
async function expandJournalSources(tx: RecordProductPostgresExecutor, payload: AttachmentEvidence,
  ordinary: boolean, sources: Observation[], inherited: Map<string, Extract<RecordPayloadModelExposureDependencyV1, {kind: "record"}>>) {
  const fail = (): never => { throw new AttachmentAuthorityUnavailable(false); };
  const pending = new Map<string, Observation>();
  const frontier: string[] = [];
  const queue = (source: Observation) => {
    const previous = pending.get(source.logicalObjectRef);
    if (previous && (previous.observedContentFingerprint !== source.observedContentFingerprint
      || previous.observedRevision !== source.observedRevision
      || previous.terminalAuthorityLeafHandle !== source.terminalAuthorityLeafHandle)) fail();
    if (!previous) {
      pending.set(source.logicalObjectRef, source);
      frontier.push(source.logicalObjectRef);
    }
  };
  for (const source of sources) if (source.sourceKind === "journal_rollup") queue(source);
  if (!pending.size) return;
  const origins = payload.anchors.filter(a => a.kind === "room" && a.role === "origin");
  const room = origins[0]?.anchorRef;
  const leaf = payload.terminalAuthorityLeafHandles[0];
  if (!ordinary || !room || !leaf || origins.length !== 1 || payload.terminalAuthorityLeafHandles.length !== 1
    || ![room, leaf].every(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))) return fail();
  const limit = REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum;
  let remaining = REFLECTION_RECORD_BYTE_LIMITS.payload * limit;
  // Retain observations for conflicts, but never rescan completed pages.
  let cursor = 0;
  while (cursor < frontier.length) {
    const refs = frontier.slice(cursor, cursor + Math.floor(Math.sqrt(limit)));
    cursor += refs.length;
    const rows = await rollupNodes(tx, refs, room, leaf);
    const expected = new Set(refs);
    if (rows.length !== refs.length) fail();
    for (const node of rows) {
      const observed = pending.get(node.ref);
      const identity = node.sources.find(source => source.logicalSourceRef === node.ref);
      if (!observed || !identity || observed.terminalAuthorityLeafHandle !== leaf
        || observed.observedContentFingerprint !== node.immutableStamp || observed.observedRevision !== identity.observedRevision
        || !expected.delete(node.ref)) fail();
      remaining -= Buffer.byteLength(JSON.stringify(node));
      if (remaining < 0) throw new JournalProofCapacityExceeded("Journal rollup history exceeds the graph budget");
      for (const source of node.sources) {
        const input = {sourceKind: source.sourceKind, logicalObjectRef: source.logicalSourceRef,
          observedRevision: source.observedRevision ?? null, observedContentFingerprint: source.observedContentFingerprint ?? null,
          terminalAuthorityLeafHandle: leaf};
        if (source.sourceKind === "journal_rollup") queue(input);
        else sources.push(input);
      }
      for (const [index, recordId] of node.inputs.entries()) {
        if (recordId.startsWith(rollupPrefix)) continue;
        const generation = node.generations[index]!;
        const prior = inherited.get(recordId);
        if (prior && (prior.observedProcessingGeneration !== generation || !same(prior.terminalAuthorityLeafHandles, [leaf]))) fail();
        inherited.set(recordId, {kind: "record", recordId, observedProcessingGeneration: generation, terminalAuthorityLeafHandles: [leaf]});
      }
    }
  }
}

/**
 * A Namespace can outlive a Memory attachment or a session owner’s membership.
 * Native Journals have no Memory inputs, but can still depend on messages
 * from disabled former members. Other producers need exact edge checks even
 * when their first projection follows a pre-migration detach. Each ancestor
 * waits for its immediate inputs to finish their own check on the same leaf.
 * The cutoff fences every generation in that closure, including unpaged work.
 */
export async function assertAuthorityAttachments(
  tx: RecordProductPostgresExecutor,
  recordRef: string,
  generation: number,
  evidence: "ordinary" | AttachmentEvidence,
  journalCache?: JournalAttachmentCache,
): Promise<void> {
  const closure = await executeTypedRecordProductQuery(tx, db.select({
    terminalLeafHandle: closureRows.terminalLeafHandle,
    disabled_owner: sql<boolean>`public.reflection_has_disabled_session_owner(${closureRows.terminalLeafHandle})`.as("disabled_owner"),
  }).from(closureRows)
    .innerJoin(cutoffs, eq(cutoffs.terminalLeafHandle, closureRows.terminalLeafHandle))
    .where(and(eq(closureRows.recordId, recordRef), eq(closureRows.closureGeneration, generation))));
  if (!closure.length) throw new AttachmentAuthorityUnavailable(false);
  const checkOwners = closure.some(row => row.disabled_owner);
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
  const inherited = new Map(exposures.filter(e => e.kind === "record").map(e => [e.recordId, e]));
  const sources: Observation[] = [...payload.sourceDependencies.filter(source => source.authorityBearing),
    ...exposures.filter(source => source.kind === "source")];
  // An individual Record block is independent of session ownership. Native
  // Journal payloads can carry these inputs solely through a rollup.
  await expandJournalSources(tx, payload, evidence === "ordinary", sources, inherited);
  const legacy = sources.filter(source => source.sourceKind === "journal_event");
  if (legacy.length) {
    const origins = payload.anchors.filter(a => a.kind === "room" && a.role === "origin");
    const origin = origins[0]?.anchorRef;
    if (evidence !== "ordinary" || origins.length !== 1 || !origin || !journalIdentifier.test(origin)
      || closure.length !== 1 || !await validateLegacyJournalEvents(tx, legacy.map(s => ({
        sourceKind: s.sourceKind, logicalSourceRef: s.logicalObjectRef, terminalAuthorityLeafHandle: s.terminalAuthorityLeafHandle,
        ...(s.observedRevision === null ? {} : {observedRevision: s.observedRevision}),
        ...(s.observedContentFingerprint === null ? {} : {observedContentFingerprint: s.observedContentFingerprint}),
      })), origin, closure[0]!.terminal_leaf_handle)) throw new AttachmentAuthorityUnavailable(false);
  }
  if (checkOwners) {
    const messages = sources.filter(source => source.sourceKind === "message");
    if (messages.length) {
      const rows = await tx.query(
        `SELECT q.ordinal
           FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS q(ref, leaf, ordinal)
           JOIN session_messages m ON m.id = CASE WHEN q.ref ~ '^message:[1-9][0-9]{0,9}$'
             THEN substr(q.ref, 9)::bigint END
           JOIN sessions s ON s.id = m.session_id
           JOIN rooms r ON r.id = s.room_id AND r.namespace_id::text = q.leaf
           JOIN users u ON u.id = s.owner_id AND u.disabled_at IS NULL
          FOR SHARE OF m, s, u`,
        [messages.map(m => m.logicalObjectRef), messages.map(m => m.terminalAuthorityLeafHandle)],
      );
      if (rows.length !== messages.length) throw new AttachmentAuthorityUnavailable(false);
    }
  }
  const memories = sources.filter(source => source.sourceKind === "memory" || source.sourceKind === "memory/v1");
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
    if (rows.length !== memories.length) {
      const found = new Set(rows.map(row => Number(row["ordinal"])));
      const missing = memories.find((_, i) => !found.has(i + 1));
      const memoryId = missing?.logicalObjectRef.slice("memory:".length);
      const namespaceId = missing?.terminalAuthorityLeafHandle;
      throw new AttachmentAuthorityUnavailable(false, missing?.logicalObjectRef.startsWith("memory:")
        && memoryId && namespaceId && journalIdentifier.test(memoryId) && journalIdentifier.test(namespaceId)
        ? {memoryId, namespaceId, revision: missing.observedRevision ?? "0"} : undefined);
    }
  }

  // The first projection of a pre-upgrade parent may have no detachment
  // marker. Its inputs must still have passed their own source checks.
  const dependencies = [...new Set([...payload.childRecordIds, ...inherited.keys()])];
  const derived = new Set(sources.map(source => source.terminalAuthorityLeafHandle));
  if (dependencies.length) {
    const room = payload.anchors.find(anchor => anchor.kind === "room" && anchor.role === "origin")?.anchorRef;
    const journalRoom = evidence === "ordinary" && payload.producer.producerRef === "stenographer"
      && payload.sourceOwnedKind?.startsWith("journal_event:") && closure.length === 1 && room && journalIdentifier.test(room) ? room : null;
    const rows = await tx.query<{record_id: string; blocked_history: boolean; handles: readonly string[]; ready: boolean; pending: boolean;
      processing_generation: number; lifecycle: string; retired: boolean | null}>(
      `SELECT r.record_id, r.processing_generation, r.lifecycle,
              EXISTS (SELECT 1 FROM reflection_record_authority_blocks ban
                JOIN room_events e ON e.record_id = ban.record_id WHERE e.room_id = $2::uuid) AS blocked_history,
              (r.lifecycle = 'superseded' AND s.relation = 'supersedes'
                OR r.lifecycle = 'resolved' AND s.relation = 'resolves') AS retired,
              ARRAY(SELECT c.terminal_leaf_handle FROM reflection_record_authority_closure c
                     WHERE c.record_id = r.record_id AND c.closure_generation = p.projection_generation) AS handles,
              p.cutoff_processing_state = 'current'
                AND public.reflection_authority_is_fresh(r.record_id, p.projection_generation) AS ready,
              p.cutoff_processing_state IN ('dirty', 'reconciling', 'current') AS pending
         FROM reflection_records r
         JOIN reflection_record_authority_projections p ON p.record_id = r.record_id AND p.current
         LEFT JOIN reflection_record_successors s ON s.predecessor_record_id = r.record_id
        WHERE r.record_id = ANY($1::text[]) AND r.disposition = 'available' AND r.lifecycle <> 'sunset'
          AND NOT EXISTS (SELECT 1 FROM reflection_record_authority_blocks b WHERE b.record_id = r.record_id)`,
      [dependencies, journalRoom],
    );
    // A hidden input may never have had a projection of its own. Conversely,
    // an individual block can outlive an apparently current intermediate
    // projection. Neither condition can be decided from immediate grants.
    if (journalRoom && (rows.length !== dependencies.length || rows.some(row => row.blocked_history))) {
      const result = await verifyJournalAttachments(tx, recordRef, journalRoom, closure[0]!.terminal_leaf_handle, journalCache);
      if (result !== "verified") throw new AttachmentAuthorityUnavailable(result === "waiting");
      return;
    }
    if (rows.length !== dependencies.length) throw new AttachmentAuthorityUnavailable(false);
    let waiting = false;
    for (const row of rows) {
      const exposure = inherited.get(row.record_id);
      // Equality is meaningful only for live evidence. A retired exposure
      // must precede exactly one transition with its matching successor.
      const exact = exposure === undefined || (row.lifecycle === "current"
        ? row.processing_generation === exposure.observedProcessingGeneration
        : row.retired === true && row.processing_generation === exposure.observedProcessingGeneration + 1);
      if (!row.handles.length || !exact || (exposure && !same(exposure.terminalAuthorityLeafHandles, row.handles))) {
        throw new AttachmentAuthorityUnavailable(false);
      }
      for (const handle of row.handles) derived.add(handle);
      if (!row.ready) {
        if (!row.pending) throw new AttachmentAuthorityUnavailable(false);
        waiting = true;
      }
    }
    if (waiting) throw new AttachmentAuthorityUnavailable(true);
  }
  if (!same([...derived], payload.terminalAuthorityLeafHandles)) throw new AttachmentAuthorityUnavailable(false);
}
