import { REFLECTION_RECORD_BYTE_LIMITS, REFLECTION_RECORD_COLLECTION_LIMITS } from "@nautilo/db";
import type { ColdSource } from "./cold-authority-proof";
import { JournalProofCapacityExceeded, JournalProofGraph, rollupPrefix, type JournalProofNode } from "./journal-proof-graph";
import { readColdProofRooms } from "./postgres-cold-proof-evidence";
import { validateLegacyJournalEvents, readColdProofSources } from "./postgres-cold-proof-sources";
import { coordinates, decodeJournalNode } from "./postgres-journal-evidence";
import { rollupNodes } from "./postgres-journal-rollups";
import type { RecordProductPostgresExecutor } from "./product-postgres";

const pageSize = REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum;
const bodyPage = Math.floor(Math.sqrt(pageSize));

/** Permission repair owns only the root. Reopen supporting ordinary history
 * in its transaction, without installing projections or trusting an earlier
 * worker's proof. A dirty root is expected, a dirty input must finish first. */
export async function verifyJournalAttachments(tx: RecordProductPostgresExecutor, root: string, room: string, leaf: string) {
  const origin = (await readColdProofRooms(tx, [leaf], {lockAudience: true})).get(leaf);
  if (!origin || origin.id !== room || origin.external || !["private", "group", "multi_agent"].includes(origin.kind)) return "invalid";
  const graph = new JournalProofGraph(pageSize * REFLECTION_RECORD_BYTE_LIMITS.payload);
  // There is no saved graph to resume after exhausting this transaction's
  // budget. Surface deterministic exhaustion to the reconciliation quarantine.
  const include = (node: JournalProofNode) => {
    if (!graph.add(node)) throw new JournalProofCapacityExceeded("Journal attachment proof exceeds the graph budget");
  };
  const access = new Set<string>();
  let plan = graph.plan(root, bodyPage);
  while (plan.status === "missing") {
    const refs = plan.missing.filter(ref => !ref.startsWith(rollupPrefix));
    const rollups = plan.missing.filter(ref => ref.startsWith(rollupPrefix));
    const summaries = await rollupNodes(tx, rollups, room, leaf);
    if (summaries.length !== rollups.length) return "invalid";
    for (const node of summaries) include(node);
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
          include(node);
        }
      } finally {
        for (const row of rows) row.body?.fill(0);
      }
    }
    plan = graph.plan(root, bodyPage);
  }
  if (plan.status !== "complete" || access.size > 1) return "invalid";
  for (const namespace of access) {
    const audience = (await readColdProofRooms(tx, [namespace], {lockAudience: true})).get(namespace);
    if (!audience || audience.kind !== "access" || audience.external
      || JSON.stringify(audience.humans) !== JSON.stringify(origin.audience.humanRefs)) return "invalid";
  }
  // Every use must match the locked rollup's own identity, even when several
  // parents share the same history. Message bodies are checked once per ID.
  const sources = new Map<string, ColdSource>();
  for (const node of plan.required) {
    for (const source of node.sources) {
      const prior = sources.get(source.logicalSourceRef);
      if (prior && (prior.observedRevision !== source.observedRevision
        || prior.observedContentFingerprint !== source.observedContentFingerprint)) return "invalid";
      sources.set(source.logicalSourceRef, source);
    }
  }
  if (!await validateLegacyJournalEvents(tx, [...sources.values()], room, leaf)) return "invalid";
  const messages = [...sources.values()].filter(source => source.sourceKind === "message");
  for (let i = 0; i < messages.length; i += pageSize) {
    const stamps = await readColdProofSources(tx, messages.slice(i, i + pageSize), "messages",
      {lockSourceRows: true, originRoomId: room});
    if (stamps.some(stamp => stamp === null)) return "invalid";
  }
  return "verified";
}
