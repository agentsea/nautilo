import { REFLECTION_RECORD_BYTE_LIMITS } from "@nautilo/db";
import type { DurableModelExposureDependency } from "@nautilo/reflection/durable";
import { journalEvidenceInputs, rollupPrefix, type JournalProofNode } from "./journal-proof-graph";
import type { RecordProductPostgresExecutor } from "./product-postgres";
import { stenographerJournalRollupObservationFingerprint } from "./postgres-ordinary-stenographer-publisher";

const identifier = /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;

// Decode only bounded, ordinary, same-Room history. The rollup's own
// fingerprint must agree with every referring observation, including on
// warm reads. A changed rollup must never lend its old graph to a new proof.
export async function rollupNodes(tx: RecordProductPostgresExecutor, refs: string[], room: string, leaf: string) {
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
    if (!edges || (!edges.inputs.length && !edges.sources.some(s => s.sourceKind === "journal_event"))) return [];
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
