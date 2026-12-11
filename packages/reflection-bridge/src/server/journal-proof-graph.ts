import type { DurableRecordEnvelope } from "@nautilo/reflection/durable";
import type { ColdSource } from "./cold-authority-proof";
import { orderRequiredInputs } from "./required-input-order";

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
  const sources: ColdSource[] = [...s.sourceDependencies];
  const inputs: string[] = [];
  const generations: number[] = [];
  for (const exposure of s.modelExposureDependencies ?? []) {
    if (exposure.kind === "source") sources.push(exposure);
    else {
      if (!single(exposure.terminalAuthorityLeafHandles, leaf)
        || !Number.isSafeInteger(exposure.observedProcessingGeneration)
        || exposure.observedProcessingGeneration < 1
        || exposure.observedProcessingGeneration > 0x7fff_ffff) return null;
      inputs.push(exposure.recordRef);
      generations.push(exposure.observedProcessingGeneration);
    }
  }
  if (new Set(inputs).size !== inputs.length || sources.some(s => s.sourceKind !== "message"
    || !s.observedContentFingerprint || !s.observedRevision || s.terminalAuthorityLeafHandle !== leaf)) return null;
  return { ref, generation, lifecycle, immutableStamp, sources, inputs, generations: Uint32Array.from(generations) };
}

interface Entry {
  node: JournalProofNode;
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
  private used = 0;
  constructor(private readonly byteBudget: number) {}

  get(ref: string) { return this.entries.get(ref)?.node; }

  add(node: JournalProofNode): boolean {
    const existing = this.entries.get(node.ref);
    if (existing) return existing.node.immutableStamp === node.immutableStamp;
    const bytes = Buffer.byteLength(JSON.stringify([node.ref, node.immutableStamp, node.sources, node.inputs]))
      + node.generations.byteLength + Math.ceil((this.entries.size + 1) / 8);
    if (this.used + bytes > this.byteBudget) return false;
    this.used += bytes;
    this.entries.set(node.ref, { node, ordinal: this.entries.size });
    return true;
  }

  /** Missing IDs are read from decoded payloads, never inferred from absence
   * in the scheduling index. Partial results carry no positive evidence. */
  plan(root: string, limit: number) {
    const needed = new Set([root]);
    const missing: string[] = [];
    const graph = new Map<string, string[]>();
    for (const ref of needed) {
      const entry = this.entries.get(ref);
      if (!entry) {
        missing.push(ref);
        if (missing.length === limit) break;
      } else if (entry.coverage === undefined) {
        const inputs = entry.node.inputs.filter(child => this.entries.get(child)?.coverage === undefined);
        graph.set(ref, inputs);
        for (const child of inputs) needed.add(child);
      }
    }
    if (missing.length) return { status: "missing", missing } as const;
    const ordered = orderRequiredInputs(graph);
    if (ordered.cycles.size || ordered.missing.size) return { status: "invalid" } as const;
    let checks = 0;
    for (const wave of ordered.waves) {
      for (const ref of wave) {
        const entry = this.entries.get(ref)!;
        let coverage = 1n << BigInt(entry.ordinal);
        for (const [index, child] of entry.node.inputs.entries()) {
          const dependency = this.entries.get(child)!;
          checks++;
          if (dependency.coverage === undefined || dependency.node.generation !==
            entry.node.generations[index]! + (dependency.node.lifecycle === "current" ? 0 : 1)) {
            return { status: "invalid" } as const;
          }
          coverage |= dependency.coverage;
        }
        entry.coverage = coverage;
      }
    }
    const mask = this.entries.get(root)!.coverage!;
    const required: JournalProofNode[] = [];
    for (const { node, ordinal } of this.entries.values()) {
      if ((mask & (1n << BigInt(ordinal))) !== 0n) required.push(node);
    }
    return { status: "complete", required, checks } as const;
  }
}
