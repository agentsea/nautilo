import { REFLECTION_RECORD_BYTE_LIMITS, REFLECTION_RECORD_COLLECTION_LIMITS } from "@nautilo/db";
import type { ColdSource } from "./cold-authority-proof";
import { rollupPrefix, type JournalProofNode } from "./journal-proof-graph";
import { readColdProofSources } from "./postgres-cold-proof-sources";
import { rollupNodes } from "./postgres-journal-rollups";
import type { RecordProductPostgresExecutor } from "./product-postgres";
import { orderRequiredInputs } from "./required-input-order";

const pageSize = REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum;
const bodyPage = Math.floor(Math.sqrt(pageSize));
const graphBudget = REFLECTION_RECORD_BYTE_LIMITS.payload * pageSize;
const sourceKey = (source: ColdSource) => JSON.stringify([source.sourceKind, source.logicalSourceRef,
  source.terminalAuthorityLeafHandle, source.observedRevision, source.observedContentFingerprint]);

/** Inspect every exact observation, retaining the decision for independent
 * branches when an older Message or legacy event has since disappeared. */
async function verifySources(tx: RecordProductPostgresExecutor, nodes: Iterable<JournalProofNode>, roomId: string) {
  const sources = [...new Map([...nodes].flatMap(node =>
    node.sources.filter(source => source.sourceKind !== "journal_rollup")
      .map(source => [sourceKey(source), source] as const))).values()];
  const valid = new Set<string>();
  for (const kind of ["message", "journal_event"] as const) {
    const matching = sources.filter(source => source.sourceKind === kind).map(source => ({ ...source, originRoomId: roomId }));
    for (let start = 0; start < matching.length; start += pageSize) {
      const page = matching.slice(start, start + pageSize);
      const rows = await readColdProofSources(tx, page, kind === "message" ? "messages" : "events", {
        originRoomId: roomId, lockSourceRows: true,
      });
      for (const [index, source] of page.entries()) if (rows[index]) valid.add(sourceKey(source));
    }
  }
  return valid;
}

/** Walk old extraction exposures and nested summaries once in bounded pages.
 * A verified Record may terminate traversal. Every other node must prove its
 * complete dependency set before it can become such a terminal. */
export async function verifyForegroundJournalColdGraph(input: {
  readonly tx: RecordProductPostgresExecutor;
  readonly roots: readonly string[];
  readonly roomId: string;
  readonly namespaceId: string;
  readonly readRecords: (refs: readonly string[]) => Promise<readonly JournalProofNode[]>;
}) {
  const { tx, roomId, namespaceId } = input;
  const graph = new Map<string, JournalProofNode>();
  const scheduled = new Set(input.roots);
  const frontier = [...scheduled];
  let bytes = 0;
  for (let start = 0; start < frontier.length && bytes < graphBudget;) {
    const page = frontier.slice(start, start + pageSize);
    start += page.length;
    const requested = new Set(page);
    const include = (node: JournalProofNode) => {
      if (!requested.delete(node.ref)) return;
      bytes += Buffer.byteLength(JSON.stringify([node.ref, node.sources, node.inputs])) + node.generations.byteLength;
      if (bytes > graphBudget) return;
      graph.set(node.ref, node);
      for (const dependency of node.inputs) {
        if (scheduled.has(dependency)) continue;
        scheduled.add(dependency);
        frontier.push(dependency);
      }
    };
    const records = page.filter(ref => !ref.startsWith(rollupPrefix));
    if (records.length) for (const node of await input.readRecords(records)) include(node);
    const rollups = page.filter(ref => ref.startsWith(rollupPrefix));
    for (let at = 0; at < rollups.length && bytes < graphBudget; at += bodyPage) {
      for (const node of await rollupNodes(tx, rollups.slice(at, at + bodyPage), roomId, namespaceId)) include(node);
    }
  }
  // Missing nodes and cycles never enter a ready wave, including when a page
  // reaches the budget. A valid independent branch can still be marked.
  const { waves } = orderRequiredInputs(new Map([...graph].map(([ref, node]) => [ref, node.inputs])));
  const validSources = await verifySources(tx, graph.values(), roomId);
  const valid = new Set<string>();
  for (const wave of waves) {
    for (const ref of wave) {
      const node = graph.get(ref)!;
      if (node.inputs.some((dependency, index) => {
        const child = graph.get(dependency);
        return !child || !valid.has(dependency)
          || child.generation !== node.generations[index]! + (child.lifecycle === "current" ? 0 : 1);
      })) continue;
      if (node.sources.some(source => {
        if (source.terminalAuthorityLeafHandle !== namespaceId) return true;
        if (source.sourceKind !== "journal_rollup") return !validSources.has(sourceKey(source));
        // rollupNodes appends the authenticated identity of this rollup.
        const observed = graph.get(source.logicalSourceRef)?.sources.at(-1);
        return !observed || sourceKey(observed) !== sourceKey(source);
      })) continue;
      valid.add(ref);
    }
  }
  return valid;
}
