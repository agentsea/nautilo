import { REFLECTION_RECORD_BYTE_LIMITS, REFLECTION_RECORD_COLLECTION_LIMITS } from "@nautilo/db";
import type { ColdSource } from "./cold-authority-proof";
import { JournalProofCapacityExceeded, JournalProofGraph, rollupPrefix, type JournalProofNode } from "./journal-proof-graph";
import { readColdProofRooms } from "./postgres-cold-proof-evidence";
import { validateLegacyJournalEvents } from "./postgres-cold-proof-sources";
import { verifyJournalMessages } from "./postgres-journal-messages";
import { coordinates, decodeJournalNode } from "./postgres-journal-evidence";
import { rollupNodes } from "./postgres-journal-rollups";
import type { RecordProductPostgresExecutor } from "./product-postgres";

const pageSize = REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum;
const bodyPage = Math.floor(Math.sqrt(pageSize));

// Only one bounded graph per store. Taking it out during use keeps
// concurrent repairs independent and drops stale or incomplete attempts.
export class JournalAttachmentCache {
  private last: undefined | { room: string; leaf: string; graph: JournalProofGraph };
  take(room: string, leaf: string) {
    const last = this.last;
    this.last = undefined;
    return last?.room === room && last.leaf === leaf ? last.graph : undefined;
  }
  save(room: string, leaf: string, graph: JournalProofGraph) {
    this.last = { room, leaf, graph };
  }
}

/** Permission repair owns only the root. Reopen supporting ordinary history
 * in its transaction, without installing projections or trusting an earlier
 * worker's proof. A dirty root is expected, a dirty input must finish first. */
export async function verifyJournalAttachments(tx: RecordProductPostgresExecutor, root: string, room: string, leaf: string,
  cache?: JournalAttachmentCache): Promise<"invalid" | "verified" | "waiting"> {
  const origin = (await readColdProofRooms(tx, [leaf], {lockAudience: true})).get(leaf);
  if (!origin || origin.id !== room || origin.external || !["private", "group", "multi_agent"].includes(origin.kind)) return "invalid";
  const cached = cache?.take(room, leaf);
  const graph = cached ?? new JournalProofGraph(pageSize * REFLECTION_RECORD_BYTE_LIMITS.payload);
  const result = await checkHistory(tx, root, room, leaf, graph, origin.audience.humanRefs);
  // Rebuild once if the previous graph no longer describes the locked
  // history or unrelated coordinates consumed capacity.
  if (cached && (result === "stale" || result === "capacity")) {
    return verifyJournalAttachments(tx, root, room, leaf);
  }
  if (result === "capacity") throw new JournalProofCapacityExceeded("Journal attachment proof exceeds the graph budget");
  if (result === "verified") cache?.save(room, leaf, graph);
  return result === "stale" ? "invalid" : result;
}

async function checkHistory(tx: RecordProductPostgresExecutor, root: string, room: string, leaf: string,
  graph: JournalProofGraph, humans: readonly string[]) {
  const locked = new Set<string>();
  const include = (node: JournalProofNode) => {
    locked.add(node.ref);
    return graph.add(node);
  };
  const access = new Set<string>();
  let plan = graph.plan(root, bodyPage);
  while (plan.status === "missing") {
    const refs = plan.missing.filter(ref => !ref.startsWith(rollupPrefix));
    const rollups = plan.missing.filter(ref => ref.startsWith(rollupPrefix));
    const summaries = await rollupNodes(tx, rollups, room, leaf);
    if (summaries.length !== rollups.length) return "invalid";
    for (const node of summaries) if (!include(node)) return "capacity";
    if (refs.length) {
      const rows = await coordinates(tx, refs, room, leaf, true, true);
      try {
        if (rows.length !== refs.length) return "invalid";
        for (const row of rows) {
          if (row.id !== root) {
            if (row.pending) return "waiting";
            if (row.access) access.add(row.access);
          }
          const node = decodeJournalNode(row, room, leaf);
          if (!node) return "invalid";
          if (!include(node)) return "capacity";
        }
      } finally {
        for (const row of rows) row.body?.fill(0);
      }
    }
    plan = graph.plan(root, bodyPage);
  }
  if (plan.status !== "complete") return "stale";
  const warm = plan.required.filter(node => !locked.has(node.ref));
  const records = warm.filter(node => !node.ref.startsWith(rollupPrefix) && node.ref !== root);
  // A dirty root is allowed, so inspect it separately from the inputs.
  if (!locked.has(root)) {
    const [guard] = await coordinates(tx, [root], room, leaf, false, true, [graph.get(root)!.immutableStamp]);
    if (guard?.matched !== 1 || !guard.unchanged) return "stale";
  }
  for (let i = 0; i < records.length; i += pageSize) {
    const batch = records.slice(i, i + pageSize);
    const [guard] = await coordinates(tx, batch.map(n => n.ref), room, leaf, false, true,
      batch.map(n => n.immutableStamp));
    if (guard?.matched !== batch.length || !guard.unchanged) return "stale";
    if (guard.waiting) return "waiting";
    for (const namespace of guard.audiences ?? []) access.add(namespace);
  }
  const rollups = warm.filter(node => node.ref.startsWith(rollupPrefix));
  for (let i = 0; i < rollups.length; i += bodyPage) {
    const refs = rollups.slice(i, i + bodyPage).map(node => node.ref);
    const live = await rollupNodes(tx, refs, room, leaf);
    if (live.length !== refs.length || live.some(node => graph.get(node.ref)?.immutableStamp !== node.immutableStamp)) {
      return "stale";
    }
  }
  if (access.size > 1) return "invalid";
  for (const namespace of access) {
    const audience = (await readColdProofRooms(tx, [namespace], {lockAudience: true})).get(namespace);
    if (!audience || audience.kind !== "access" || audience.external
      || JSON.stringify(audience.humans) !== JSON.stringify(humans)) return "invalid";
  }
  // Every use must match the locked rollup's own identity, even when several
  // parents share the same history. Message bodies are checked once per ID.
  const sources = new Map<string, ColdSource>();
  for (const node of plan.required) {
    for (const source of node.sources) {
      const prior = sources.get(source.logicalSourceRef);
      if (prior && (prior.sourceKind !== source.sourceKind || prior.observedRevision !== source.observedRevision
        || prior.observedContentFingerprint !== source.observedContentFingerprint)) return "invalid";
      sources.set(source.logicalSourceRef, source);
    }
  }
  const observations = [...sources.values()];
  if (!await validateLegacyJournalEvents(tx, observations, room, leaf)) return "invalid";
  const messages = observations.filter(source => source.sourceKind === "message");
  for (let i = 0; i < messages.length; i += pageSize) {
    if (!await verifyJournalMessages(tx, messages.slice(i, i + pageSize), room, leaf)) return "invalid";
  }
  return "verified";
}
