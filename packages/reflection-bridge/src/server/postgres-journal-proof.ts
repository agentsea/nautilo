import { REFLECTION_RECORD_BYTE_LIMITS, REFLECTION_RECORD_COLLECTION_LIMITS } from "@nautilo/db";
import { invocationAudienceIsEligible, type EffectiveAudienceAlternative } from "@nautilo/reflection/authority";
import type { DurableModelExposureDependency, DurableRecordEnvelope } from "@nautilo/reflection/durable";
import type { AuthorityProjectionCommitmentPort } from "./authority-contracts";
import type { ColdSource } from "./cold-authority-proof";
import { assertStenographerRecordPayloadBinding, type StenographerRecordPayloadBinding } from "./stenographer-record-publication";
import { orderRequiredInputs } from "./required-input-order";
import { stenographerJournalRollupObservationFingerprint } from "./postgres-ordinary-stenographer-publisher";
import { JournalProofGraph, journalProofNode, journalEvidenceInputs, rollupPrefix, type JournalProofNode } from "./journal-proof-graph";
import { readColdProofRooms } from "./postgres-cold-proof-evidence";
import { readColdProofSources, type ColdSourceFingerprints } from "./postgres-cold-proof-sources";
import { installInitialAuthorityClosureWithinTransaction, PostgresAuthorityProjectionStore } from "./postgres-authority-store";
import type { RecordProductPostgresHandle } from "./product-postgres";
import { decodeDurableRecordEnvelope, encodeDurableRecordEnvelope } from "./record-mapping";
import type { RecordRepositorySelection } from "./contracts";

const pageSize = REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum;
const pageBytes = pageSize * REFLECTION_RECORD_BYTE_LIMITS.payload;
const bodyPage = Math.floor(Math.sqrt(pageSize));
const identifier = /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;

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
  body: Uint8Array | null;
};

/**
 * Restrict this optimization to the ordinary native representation with a
 * single unambiguous publication, private origin and exact access alternative.
 * Every predicate is necessary on a warm read too. No scheduling index or
 * historical approval is authoritative here.
 */
async function coordinates(tx: RecordProductPostgresHandle, refs: string[], room: string,
  leaf: string, bodies: boolean) {
  if (!refs.every(ref => identifier.test(ref))) return [];
  return tx.query<JournalRow>(`
    SELECT r.record_id AS id, e.kind, e.status, e.source_message_ids AS sources, e.extractor_version AS extractor,
           r.processing_generation AS generation, r.lifecycle,
           r.producer_policy_version AS producer, a.access_namespace_id AS access,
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
       AND (p.record_id IS NULL OR (p.processing_state='current'
         AND public.reflection_authority_is_fresh(p.record_id,p.projection_generation)
         AND a.alternative_ordinal=0 AND NOT a.includes_public_boundary
         AND NOT EXISTS (SELECT 1 FROM reflection_record_authority_alternatives extra
           WHERE extra.record_id=p.record_id AND extra.projection_generation=p.projection_generation AND extra.alternative_ordinal<>0)
         AND ARRAY(SELECT c.terminal_leaf_handle FROM reflection_record_authority_closure c
           WHERE c.record_id=p.record_id AND c.closure_generation=p.projection_generation)=ARRAY[$3::text]))
     ORDER BY r.record_id FOR SHARE OF r,h,b,pub,e NOWAIT`, [refs, room, leaf, bodies]);
}

// Decode only bounded, ordinary, same-Room history. The rollup's own
// fingerprint must agree with every referring observation, including on
// warm reads. A changed rollup must never lend its old graph to a new proof.
async function rollupNodes(tx: RecordProductPostgresHandle, refs: string[], room: string, leaf: string) {
  const ids = refs.map(ref => ref.slice(rollupPrefix.length));
  if (!ids.length || !ids.every(id => identifier.test(id) && id === id.toLowerCase())) return [];
  const rows = await tx.query<{ id: string; through: number; content: string; version: string; inputs: string }>(`
    SELECT e.id, e.through_event_sequence AS through, e.content, e.compactor_version AS version,
           e.model_exposure_dependencies::text AS inputs
      FROM room_event_rollups e JOIN rooms r ON r.id=e.room_id
     WHERE e.id=ANY($1::uuid[]) AND e.room_id=$2::uuid AND r.namespace_id=$3::uuid
       AND e.crypto_object_id IS NULL AND e.content IS NOT NULL
       AND octet_length(e.content)+octet_length(e.model_exposure_dependencies::text)<=$4
     ORDER BY e.id FOR SHARE OF e NOWAIT`, [ids, room, leaf, REFLECTION_RECORD_BYTE_LIMITS.payload]);
  const result: JournalProofNode[] = [];
  for (const row of rows) {
    const deps = JSON.parse(row.inputs) as DurableModelExposureDependency[];
    if (!Array.isArray(deps) || !deps.length || !Number.isSafeInteger(row.through)) return [];
    const edges = journalEvidenceInputs(deps, leaf, []);
    if (!edges || !edges.inputs.length) return [];
    const ref = rollupPrefix + row.id;
    const fingerprint = stenographerJournalRollupObservationFingerprint({
      rollupId: row.id, throughEventSequence: row.through, content: row.content,
      compactorVersion: row.version, modelExposureDependencies: deps,
    });
    edges.sources.push({ sourceKind: "journal_rollup", logicalSourceRef: ref,
      observedRevision: `through:${row.through}:version:${row.version}`,
      observedContentFingerprint: fingerprint, terminalAuthorityLeafHandle: leaf });
    result.push({ ref, lifecycle: "current", generation: 1, immutableStamp: fingerprint, ...edges });
  }
  return result;
}

function boundNode(record: DurableRecordEnvelope, row: JournalRow, roomId: string, namespaceId: string) {
  try {
    assertStenographerRecordPayloadBinding(record, {
      eventId: row.id, roomId, namespaceId, kind: row.kind, status: row.status,
      sourceMessageIds: row.sources, extractorVersion: row.extractor,
    });
  } catch { return null; }
  return journalProofNode(record, roomId, namespaceId, row.kind, row.stamp);
}

export interface JournalProofRequest {
  record: DurableRecordEnvelope;
  invocation: EffectiveAudienceAlternative;
  room: string;
  signal?: AbortSignal;
}

export class JournalProofConflict extends Error {}

/** The cache contains neither plaintext statements nor permissions. A new
 * worker may always rebuild it. All installs use one serializable claim fence. */
export class PostgresJournalProof {
  private graph = new JournalProofGraph(pageBytes);
  private readonly metrics = { bodies: 0, edges: 0, legacyGuards: 0, sourceChecks: 0, installAttempts: 0 };
  get diagnostics() { return { ...this.metrics }; }

  async advance(tx: RecordProductPostgresHandle, input: JournalProofRequest, selection: RecordRepositorySelection,
    commitments: AuthorityProjectionCommitmentPort, fingerprints: ColdSourceFingerprints) {
    const { record, room, invocation, signal } = input;
    const leaf = record.semantic.terminalAuthorityLeafHandles[0];
    if (selection.selectedRepresentation !== "ordinary" || !leaf || !identifier.test(leaf)
      || !identifier.test(room) || !identifier.test(record.recordRef)
      || invocation.includesPublicBoundary || !invocation.humanRefs.length) return "fallback";
    const origin = (await readColdProofRooms(tx, [leaf], { lockAudience: true, reportDisabledOwner: true })).get(leaf);
    if (!origin || origin.id !== room || !["private", "group", "multi_agent"].includes(origin.kind) || origin.external
      || !invocationAudienceIsEligible(invocation, [origin.audience])) return "fallback";
    const roots = await coordinates(tx, [record.recordRef], room, leaf, true);
    const root = roots[0];
    if (roots.length !== 1 || !root?.body || root.lifecycle !== "current" || root.generation !== record.processingGeneration
      || root.producer !== record.semantic.producer.policyVersion
      || !Buffer.from(root.body).equals(encodeDurableRecordEnvelope(record))) return "fallback";
    const graph = this.graph;
    // A stale graph must be rebuilt before deciding whether the current
    // ancestry is valid. Capacity alone can use the general proof path.
    const invalidate = (result: "progress" | "invalid") => {
      if (this.graph === graph) this.graph = new JournalProofGraph(pageBytes);
      return result;
    };
    const owner = boundNode(record, root, room, leaf);
    if (!owner || !owner.inputs.length) return "fallback";
    if (!graph.add(owner)) return invalidate(graph.get(owner.ref) ? "progress" : "invalid");
    let plan = graph.plan(owner.ref, pageSize);
    // Limit large body reads independently of the number of index edges.
    // Once the owner has entered native verification a failed descendant
    // cannot fall back to a shallow direct Record check. That would hide a
    // missing or blocked input behind an otherwise eligible projection.
    for (let count = 0; plan.status === "missing";) {
      signal?.throwIfAborted();
      if (count >= pageSize) return "progress";
      const missing = plan.missing.slice(0, pageSize - count);
      for (let start = 0; start < missing.length; start += bodyPage) {
        signal?.throwIfAborted();
        const page = missing.slice(start, start + bodyPage);
        const rollups = page.filter(ref => ref.startsWith(rollupPrefix));
        const summaries = await rollupNodes(tx, rollups, room, leaf);
        if (summaries.length !== rollups.length) return invalidate("invalid");
        for (const summary of summaries) {
          if (!graph.add(summary)) return invalidate("invalid");
        }
        const refs = page.filter(ref => !ref.startsWith(rollupPrefix));
        const rows = refs.length ? await coordinates(tx, refs, room, leaf, true) : [];
        if (rows.length !== refs.length) return invalidate("invalid");
        for (const row of rows) {
          if (!row.body || (row.lifecycle !== "current" && row.lifecycle !== "superseded" && row.lifecycle !== "resolved")) return invalidate("invalid");
          let child: DurableRecordEnvelope;
          try {
            child = decodeDurableRecordEnvelope({ recordRef: row.id, lifecycle: row.lifecycle, structuralHeight: 0,
              processingGeneration: row.generation, payloadBytes: row.body });
          } catch { return invalidate("invalid"); }
          this.metrics.bodies++;
          if (row.producer !== child.semantic.producer.policyVersion) return invalidate("invalid");
          const node = boundNode(child, row, room, leaf);
          if (!node) return invalidate("invalid");
          if (!graph.add(node)) return invalidate(graph.get(node.ref) ? "progress" : "invalid");
        }
        count += page.length;
      }
      plan = graph.plan(owner.ref, pageSize);
    }
    if (plan.status !== "complete") return invalidate("invalid");
    this.metrics.edges += plan.checks;
    const sources = new Map<string, ColdSource>();
    const audiences = new Set<string>();
    const needed = new Set([...owner.inputs, owner.ref]);
    const pending: string[] = [];
    for (let i = 0; i < plan.required.length; i += pageSize) {
      signal?.throwIfAborted();
      const batch = plan.required.slice(i, i + pageSize);
      const summaries = batch.filter(node => node.ref.startsWith(rollupPrefix));
      // Apply the same size, scope and shape limits after a cache hit. The
      // digest binds the graph we traversed to the row locked for this claim.
      for (let start = 0; start < summaries.length; start += bodyPage) {
        const refs = summaries.slice(start, start + bodyPage).map(node => node.ref);
        const live = await rollupNodes(tx, refs, room, leaf);
        if (live.length !== refs.length || live.some(node => graph.get(node.ref)?.immutableStamp !== node.immutableStamp)) {
          return invalidate("invalid");
        }
      }
      const ids = batch.map(n => n.ref).filter(ref => !ref.startsWith(rollupPrefix));
      const rows = ids.length ? await coordinates(tx, ids, room, leaf, false) : [];
      if (rows.length !== ids.length) return invalidate("invalid");
      this.metrics.legacyGuards += rows.length;
      for (const row of rows) {
        const node = graph.get(row.id);
        if (!node || node.immutableStamp !== row.stamp) return invalidate("progress");
        if (row.access) audiences.add(row.access);
        else if (needed.has(row.id)) pending.push(row.id);
      }
      for (const node of batch) {
        for (const source of node.sources) {
          const previous = sources.get(source.logicalSourceRef);
          if (previous && (previous.observedRevision !== source.observedRevision
            || previous.observedContentFingerprint !== source.observedContentFingerprint)) return invalidate("invalid");
          sources.set(source.logicalSourceRef, source);
        }
      }
    }
    const includesRollup = plan.required.some(node => node.ref.startsWith(rollupPrefix));
    if (audiences.size !== 1) return includesRollup ? "invalid" : "fallback";
    const [namespace] = audiences;
    const access = (await readColdProofRooms(tx, [namespace!], { lockAudience: true, reportDisabledOwner: true })).get(namespace!);
    if (!access || access.external || access.kind !== "access"
      || JSON.stringify(access.humans) !== JSON.stringify(origin.audience.humanRefs)) return includesRollup ? "invalid" : "fallback";
    // Rollup fingerprints were checked under their row locks above, including
    // the equality check against each use in the immutable parent payload.
    const requests = [...sources.values()].filter(source => source.sourceKind === "message");
    for (let i = 0; i < requests.length; i += pageSize) {
      signal?.throwIfAborted();
      const batch = requests.slice(i, i + pageSize);
      const stamps = await readColdProofSources(tx, batch, fingerprints,
        { lockSourceRows: true, reportDisabledOwner: true, originRoomId: room });
      this.metrics.sourceChecks += batch.length;
      // A direct Record can still have a current projection after a message
      // higher in its ancestry changed. A shallow reopen cannot undo this result.
      if (stamps.some(stamp => stamp === null)) return "invalid";
    }
    // Group membership still goes through ordinary individual eligibility.
    // Validate its ancestry before falling back, without installing any grant.
    if (origin.kind !== "private") return "fallback";
    // Only the exact owner and the observations in its authenticated envelope
    // may be installed. Supporting evidence does not confer a separate claim.
    const authority = new PostgresAuthorityProjectionStore(tx, selection);
    const installing = new Set(pending);
    const ordered = orderRequiredInputs(new Map(pending.map(ref => [
      ref, graph.get(ref)!.inputs.filter(child => installing.has(child)),
    ])));
    const candidates = ordered.waves.flat();
    if (candidates.length !== pending.length) return "invalid";
    for (const ref of candidates.slice(0, bodyPage)) {
      signal?.throwIfAborted();
      const [lock] = await tx.query<{ locked: boolean }>(`
        SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked`, [ref]);
      if (!lock?.locked) throw new JournalProofConflict();
      if (await installInitialAuthorityClosureWithinTransaction(tx, { recordRef: ref,
        closureGeneration: 1, terminalAuthorityLeafHandles: [leaf] }) !== "installed") throw new JournalProofConflict();
      const status = await authority.applyProjectionCas({ recordRef: ref, expectedProjectionGeneration: 1,
        sourceChangeGeneration: 1, terminalAuthorityLeafHandles: [leaf],
        audienceSetCommitment: commitments.commitSet([origin.audience]),
        alternatives: [{ accessNamespaceId: access.handle, includesPublicBoundary: false,
          alternativeCommitment: commitments.commitAlternative(origin.audience) }] });
      if (status !== "applied") throw new JournalProofConflict();
      this.metrics.installAttempts++;
    }
    // Installing the owner's first projection moves its read binding from
    // the origin Room to the exact Access namespace. The open attempt must
    // never settle across that boundary. Yield the lease as committed work
    // so the next attempt reopens under the new binding without a failure.
    return pending.length > bodyPage || installing.has(owner.ref) ? "progress" : "verified";
  }
}
