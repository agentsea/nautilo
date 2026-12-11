import type { DurableModelExposureDependency, DurableRecordEnvelope } from "@nautilo/reflection/durable";
import type { ColdSource } from "./cold-authority-proof";

export interface JournalProofNode {
  readonly ref: string;
  readonly generation: number;
  readonly lifecycle: "current" | "resolved" | "superseded";
  readonly sources: readonly ColdSource[];
  readonly inputs: readonly string[];
  readonly generations: Uint32Array;
  readonly immutableStamp: string;
}

function single(handles: readonly string[], leaf: string) {
  return handles.length === 1 && handles[0] === leaf;
}

/** Only the single-origin, message-backed, exposure-only case admits a compact
 * proof. Structural children, other sources and multi-leaf alternatives have
 * different semantics and must use the general proof machinery. */
export function journalProofNode(
  record: DurableRecordEnvelope, roomId: string, leaf: string, kind: string, immutableStamp: string,
): JournalProofNode | null {
  const { semantic: s, lifecycle, processingGeneration: generation, recordRef: ref } = record;
  if (record.structuralHeight !== 0 || s.childRecordRefs.length || s.posture !== "derived"
    || s.producer.producerRef !== "stenographer" || s.observedLogicalObjectRef !== ref
    || s.sourceOwnedKind !== "journal_event:" + kind
    || s.anchors.length !== 1 || s.anchors[0]?.kind !== "room" || s.anchors[0].role !== "origin"
    || s.anchors[0].anchorRef !== roomId || !single(s.terminalAuthorityLeafHandles, leaf)
    || (lifecycle !== "current" && lifecycle !== "superseded" && lifecycle !== "resolved")
    || s.observedRevision !== String(generation - (lifecycle === "current" ? 0 : 1))
    || !s.sourceDependencies.length || s.sourceDependencies.some(d => !d.authorityBearing)) return null;
  if (s.sourceDependencies.some(d => d.sourceKind !== "message")) return null;
  const edges = journalEvidenceInputs(s.modelExposureDependencies ?? [], leaf, s.sourceDependencies);
  return edges && { ref, generation, lifecycle, immutableStamp, ...edges };
}

export const rollupPrefix = "journal-rollup:";

// A rollup is an authenticated source, never a Record or publication target.
// Its graph edge uses one fixed slot. Exact revision and content (including
// the complete ordered input identities) are checked separately on every use.
export function journalEvidenceInputs(exposures: readonly DurableModelExposureDependency[], leaf: string,
  initial: readonly ColdSource[]) {
  const sources: ColdSource[] = [...initial];
  const inputs: string[] = [];
  const generations: number[] = [];
  for (const exposure of exposures) {
    if (!exposure || (exposure.kind !== "source" && exposure.kind !== "record")) return null;
    if (exposure.kind === "source") {
      if (typeof exposure.logicalSourceRef !== "string") return null;
      if (exposure.sourceKind === "journal_rollup") {
        if (!exposure.logicalSourceRef.startsWith(rollupPrefix)) return null;
        inputs.push(exposure.logicalSourceRef);
        generations.push(1);
      } else if (exposure.sourceKind === "journal_event") {
        if (!exposure.logicalSourceRef.startsWith("journal-event:")
          || !/^sequence:[1-9][0-9]*:status:active$/.test(exposure.observedRevision ?? "")) return null;
      } else if (exposure.sourceKind !== "message") return null;
      sources.push(exposure);
    } else {
      if (typeof exposure.recordRef !== "string" || exposure.recordRef.startsWith(rollupPrefix)
        || !Array.isArray(exposure.terminalAuthorityLeafHandles) || !single(exposure.terminalAuthorityLeafHandles, leaf)
        || !Number.isSafeInteger(exposure.observedProcessingGeneration)
        || exposure.observedProcessingGeneration < 1
        || exposure.observedProcessingGeneration > 0x7fff_ffff) return null;
      inputs.push(exposure.recordRef);
      generations.push(exposure.observedProcessingGeneration);
    }
  }
  if (new Set(inputs).size !== inputs.length || sources.some(s =>
    typeof s.observedContentFingerprint !== "string" || !s.observedContentFingerprint
    || typeof s.observedRevision !== "string" || !s.observedRevision || s.terminalAuthorityLeafHandle !== leaf)) return null;
  return { sources, inputs, generations: Uint32Array.from(generations) };
}

export class JournalProofCapacityExceeded extends Error {}

interface Entry {
  node: Omit<JournalProofNode, "inputs">;
  inputIds: Uint32Array;
  ordinal: number;
  // A bit identifies a required immutable input, never an access decision.
  coverage?: bigint;
}

/**
 * A bounded per-runtime memo for exact, immutable graph coordinates. New
 * parents compose the coverage of their direct inputs. A hit cannot stand in
 * for checking the underlying source identities, current audience or lease.
 * Legacy rows have no durable content invalidation guarantee, so callers
 * batch-check the flat identity set before use, even for a warm graph.
 */
export class JournalProofGraph {
  private readonly entries = new Map<string, Entry>();
  private readonly ids = new Map<string, number>();
  private readonly refs: string[] = [];
  private used = 0;
  private memoizeCoverage = true;
  constructor(private readonly byteBudget: number) {}

  get(ref: string) { return this.entries.get(ref)?.node; }

  inputs(ref: string) {
    return Array.from(this.entries.get(ref)!.inputIds, id => this.refs[id]!);
  }

  add(node: JournalProofNode): boolean {
    const existing = this.entries.get(node.ref);
    if (existing) return existing.node.immutableStamp === node.immutableStamp;
    // An edge needs one interned ID and its exact observed generation. Charge
    // missing IDs too, before extending the dictionary. A parent loaded before
    // its children can need the highest bit, even if its own ordinal is zero.
    const { inputs, ...coordinates } = node;
    const added = new Set([node.ref, ...inputs].filter(ref => !this.ids.has(ref)));
    const size = this.entries.size + 1;
    const bytes = Buffer.byteLength(JSON.stringify([node.immutableStamp, node.sources, ...added]))
      + node.generations.byteLength + inputs.length * Uint32Array.BYTES_PER_ELEMENT;
    if (this.used + bytes > this.byteBudget) return false;
    // A sparse chain can fit all its exact coordinates while its transitive
    // bitsets alone would exhaust the budget. Drop only that optimization.
    if (this.memoizeCoverage && this.used + bytes + size * Math.ceil(size / 8) > this.byteBudget) {
      this.memoizeCoverage = false;
      for (const entry of this.entries.values()) delete entry.coverage;
    }
    this.used += bytes;
    for (const ref of added) {
      this.ids.set(ref, this.refs.length);
      this.refs.push(ref);
    }
    const inputIds = Uint32Array.from(inputs, ref => this.ids.get(ref)!);
    this.entries.set(node.ref, { node: coordinates, inputIds, ordinal: this.entries.size });
    return true;
  }

  /** Evict unrelated history only under pressure. Copy instead of renumbering
   * another in-flight proof's coordinates. Never drop a required observation
   * or accept a partial proof when the active history itself exceeds budget. */
  include(root: string, node: JournalProofNode): Readonly<{
    status: "added" | "stale" | "capacity";
    graph: JournalProofGraph;
  }> {
    if (this.add(node)) return { status: "added", graph: this } as const;
    if (this.entries.has(node.ref)) return { status: "stale", graph: this } as const;
    const retained = this.reachable([root, ...node.inputs]);
    if (retained.size === this.entries.size) return { status: "capacity", graph: this } as const;
    const graph = new JournalProofGraph(this.byteBudget);
    for (const entry of retained) {
      if (!graph.add({ ...entry.node, inputs: this.inputs(entry.node.ref) })) {
        return { status: "capacity", graph: this } as const;
      }
    }
    return { status: graph.add(node) ? "added" : "capacity", graph } as const;
  }

  private reachable(roots: readonly string[]) {
    const retained = new Set<Entry>();
    for (const root of roots) {
      const first = this.entries.get(root);
      if (first) retained.add(first);
    }
    for (const entry of retained) {
      for (const id of entry.inputIds) {
        const child = this.entries.get(this.refs[id]!);
        if (child) retained.add(child);
      }
    }
    return retained;
  }

  // One resumable discovery cursor per bounded graph. Entries are only
  // appended, and eviction constructs a different graph with its own cursor.
  private discovery: undefined | {
    root: string;
    needed: Set<string>;
    queue: string[];
    index: number;
    pending: Set<string>;
  };
  private visits = 0;
  get discoveryVisits() { return this.visits; }

  /** Missing IDs are read from decoded payloads, never inferred from absence
   * in the scheduling index. Partial results carry no positive evidence. */
  plan(root: string, limit: number) {
    if (this.discovery?.root !== root) {
      const needed = new Set([root]);
      this.discovery = { root, needed, queue: [root], index: 0, pending: new Set() };
    }
    const { needed, queue, pending } = this.discovery;
    const expand = (ref: string) => {
      this.visits++;
      const entry = this.entries.get(ref);
      if (!entry) return false;
      if (entry.coverage === undefined) {
        for (const id of entry.inputIds) {
          const child = this.refs[id]!;
          if (!needed.has(child) && this.entries.get(child)?.coverage === undefined) {
            needed.add(child);
            queue.push(child);
          }
        }
      }
      return true;
    };
    const missing: string[] = [];
    for (const ref of pending) {
      if (expand(ref)) pending.delete(ref);
      else missing.push(ref);
      if (missing.length === limit) break;
    }
    while (missing.length < limit && this.discovery.index < queue.length) {
      const ref = queue[this.discovery.index++]!;
      if (!expand(ref)) {
        pending.add(ref);
        missing.push(ref);
      }
    }
    if (missing.length) return { status: "missing", missing } as const;
    this.discovery = undefined;

    // Iterative postorder keeps only one frame per ancestor. Rebuilding a
    // reverse adjacency map here would unpack every compact edge into a Set.
    let checks = 0;
    const first = this.entries.get(root)!;
    const stack: { entry: Entry; next: number; coverage: bigint }[] = [];
    const active = new Set<Entry>();
    const complete = this.memoizeCoverage ? undefined : new Set<Entry>();
    const enter = (entry: Entry) => {
      active.add(entry);
      stack.push({ entry, next: 0, coverage: complete ? 0n : 1n << BigInt(entry.ordinal) });
    };
    if (first.coverage === undefined) enter(first);
    while (stack.length) {
      const frame = stack.at(-1)!;
      const { entry, next } = frame;
      if (next === entry.inputIds.length) {
        if (complete) complete.add(entry);
        else entry.coverage = frame.coverage;
        active.delete(entry);
        stack.pop();
        continue;
      }
      const dependency = this.entries.get(this.refs[entry.inputIds[next]!]!)!;
      if (active.has(dependency)) return { status: "invalid" } as const;
      if (dependency.coverage === undefined && !complete?.has(dependency)) {
        enter(dependency);
        continue;
      }
      checks++;
      if (dependency.node.generation !== entry.node.generations[next]! + (dependency.node.lifecycle === "current" ? 0 : 1)) {
        return { status: "invalid" } as const;
      }
      if (dependency.coverage !== undefined) frame.coverage |= dependency.coverage;
      frame.next++;
    }
    if (complete) return { status: "complete", required: Array.from(complete, entry => entry.node), checks } as const;
    const mask = first.coverage!.toString(2);
    const required: Entry["node"][] = [];
    for (const { node, ordinal } of this.entries.values()) {
      if (ordinal >= mask.length) break;
      if (mask[mask.length - ordinal - 1] === "1") required.push(node);
    }
    return { status: "complete", required, checks } as const;
  }
}
