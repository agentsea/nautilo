import { REFLECTION_RECORD_BYTE_LIMITS, REFLECTION_RECORD_COLLECTION_LIMITS } from "@nautilo/db";
import { invocationAudienceIsEligible, type EffectiveAudienceAlternative } from "@nautilo/reflection/authority";
import type { DurableRecordEnvelope } from "@nautilo/reflection/durable";
import type { AuthorityProjectionCommitmentPort } from "./authority-contracts";
import type { ColdSource } from "./cold-authority-proof";
import { boundNode, coordinates, decodeJournalNode, journalIdentifier as identifier } from "./postgres-journal-evidence";
import { orderRequiredInputs } from "./required-input-order";
import { rollupNodes } from "./postgres-journal-rollups";
import { JournalProofGraph, rollupPrefix, type JournalProofNode } from "./journal-proof-graph";
import { readColdProofRooms } from "./postgres-cold-proof-evidence";
import { verifyJournalMessages } from "./postgres-journal-messages";
import { validateLegacyJournalEvents } from "./postgres-cold-proof-sources";
import { installInitialAuthorityClosureWithinTransaction, PostgresAuthorityProjectionStore } from "./postgres-authority-store";
import type { RecordProductPostgresHandle } from "./product-postgres";
import { encodeDurableRecordEnvelope } from "./record-mapping";
import type { RecordRepositorySelection } from "./contracts";

const pageSize = REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum;
const pageBytes = pageSize * REFLECTION_RECORD_BYTE_LIMITS.payload;
const bodyPage = Math.floor(Math.sqrt(pageSize));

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
  private graph: JournalProofGraph;
  constructor(private readonly byteBudget = pageBytes) {
    this.graph = new JournalProofGraph(byteBudget);
  }
  private readonly metrics = { bodies: 0, edges: 0, legacyGuards: 0, sourceChecks: 0, installAttempts: 0, capacityHolds: 0 };
  get diagnostics() { return { ...this.metrics }; }

  async advance(tx: RecordProductPostgresHandle, input: JournalProofRequest, selection: RecordRepositorySelection,
    commitments: AuthorityProjectionCommitmentPort) {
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
    let graph = this.graph;
    // A stale graph must be rebuilt before deciding whether the current
    // ancestry is valid. Capacity is neither a source failure nor a proof.
    const invalidate = (result: "progress" | "invalid") => {
      if (this.graph === graph) this.graph = new JournalProofGraph(this.byteBudget);
      return result;
    };
    const owner = boundNode(record, root, room, leaf);
    if (!owner || !owner.inputs.length) return "fallback";
    const include = (node: JournalProofNode) => {
      const result = graph.include(owner.ref, node);
      if (this.graph === graph) this.graph = result.graph;
      graph = result.graph;
      if (result.status === "stale") return invalidate("progress");
      if (result.status === "capacity") {
        // The active coordinates alone exceed capacity after eviction. A
        // retry of this generation would encounter the same missing input.
        this.metrics.capacityHolds++;
        return "capacity" as const;
      }
      return undefined;
    };
    const ownerWait = include(owner);
    if (ownerWait) return ownerWait;
    // These coordinates are already locked for this transaction. They
    // must never be carried into a later claim alongside the graph.
    const locked = new Set([owner.ref]);
    const audiences = new Set<string>();
    const needed = new Set([...owner.inputs, owner.ref]);
    const pending: string[] = [];
    const observe = (id: string, access: string | null) => {
      if (access) audiences.add(access);
      else if (origin.kind !== "private" || needed.has(id)) pending.push(id);
    };
    observe(root.id, root.access);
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
          locked.add(summary.ref);
          const wait = include(summary);
          if (wait) return wait;
        }
        const refs = page.filter(ref => !ref.startsWith(rollupPrefix));
        const rows = refs.length ? await coordinates(tx, refs, room, leaf, true) : [];
        if (rows.length !== refs.length) return invalidate("invalid");
        for (const row of rows) {
          const node = decodeJournalNode(row, room, leaf);
          this.metrics.bodies++;
          if (!node) return invalidate("invalid");
          locked.add(row.id);
          observe(row.id, row.access);
          const wait = include(node);
          if (wait) return wait;
        }
        count += page.length;
      }
      plan = graph.plan(owner.ref, pageSize);
    }
    if (plan.status !== "complete") return invalidate("invalid");
    this.metrics.edges += plan.checks;
    const sources = new Map<string, ColdSource>();
    for (let i = 0; i < plan.required.length; i += pageSize) {
      signal?.throwIfAborted();
      const batch = plan.required.slice(i, i + pageSize);
      const warm = batch.filter(node => !locked.has(node.ref));
      const summaries = warm.filter(node => node.ref.startsWith(rollupPrefix));
      // Apply the same size, scope and shape limits after a cache hit. The
      // digest binds the graph we traversed to the row locked for this claim.
      for (let start = 0; start < summaries.length; start += bodyPage) {
        const refs = summaries.slice(start, start + bodyPage).map(node => node.ref);
        const live = await rollupNodes(tx, refs, room, leaf);
        if (live.length !== refs.length || live.some(node => graph.get(node.ref)?.immutableStamp !== node.immutableStamp)) {
          return invalidate("invalid");
        }
      }
      const records = warm.filter(node => !node.ref.startsWith(rollupPrefix));
      if (records.length) {
        const [guard] = await coordinates(tx, records.map(n => n.ref), room, leaf, false, false,
          records.map(n => n.immutableStamp));
        if (guard?.matched !== records.length) return invalidate("invalid");
        this.metrics.legacyGuards += records.length;
        if (!guard.unchanged) return invalidate("progress");
        for (const id of guard.unprojected ?? []) observe(id, null);
        for (const namespace of guard.audiences ?? []) audiences.add(namespace);
      }
      for (const node of batch) {
        for (const source of node.sources) {
          const previous = sources.get(source.logicalSourceRef);
          if (previous && (previous.sourceKind !== source.sourceKind || previous.observedRevision !== source.observedRevision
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
    const observations = [...sources.values()];
    if (!await validateLegacyJournalEvents(tx, observations, room, leaf)) return invalidate("invalid");
    const requests = observations.filter(source => source.sourceKind === "message");
    for (let i = 0; i < requests.length; i += pageSize) {
      signal?.throwIfAborted();
      const batch = requests.slice(i, i + pageSize);
      this.metrics.sourceChecks += batch.length;
      // A direct Record can still have a current projection after a message
      // higher in its ancestry changed. A shallow reopen cannot undo this result.
      if (!await verifyJournalMessages(tx, batch, room, leaf, true)) return "invalid";
    }
    // Group proofs never install a grant. Only already-projected ancestry
    // can establish a direct rollup, and each direct Record still needs
    // its individual eligibility check in the resolver.
    if (origin.kind !== "private") {
      return pending.length === 0 && owner.inputs.some(ref => ref.startsWith(rollupPrefix))
        ? "rollups_verified" : "fallback";
    }
    // Only the exact owner and the observations in its authenticated envelope
    // may be installed. Supporting evidence does not confer a separate claim.
    const authority = new PostgresAuthorityProjectionStore(tx, selection);
    const installing = new Set(pending);
    const ordered = orderRequiredInputs(new Map(pending.map(ref => [
      ref, graph.inputs(ref).filter(child => installing.has(child)),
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
