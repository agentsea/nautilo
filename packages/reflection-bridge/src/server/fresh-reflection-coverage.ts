import { unsettledReflectionReconciliationsSql } from "@nautilo/db";
import { createHash } from "node:crypto";
import { invocationAudienceIsEligible } from "@nautilo/reflection/authority";
import type { RecordProductPostgresExecutor } from "./product-postgres";
import { readImmutableRecordPublicationOrigin } from "./postgres-current-record-publication-binding";
import { readColdProofRooms } from "./postgres-cold-proof-evidence";
import { decodeDurableRecordEnvelope } from "./record-mapping";

type Coverage = { status: "missing" | "invalid" } | { status: "covered"; fingerprint: string };

/** Authenticate one existing ordinary, single-namespace derived parent. Only
 * this bounded shape can settle a mixed paid outcome from structural coverage. */
export async function readFreshReflectionCoverage(
  tx: RecordProductPostgresExecutor, target: string, observedThrough: Date,
): Promise<Coverage> {
  const parents = await tx.query<{ record_id: string }>(
    `SELECT p.record_id FROM reflection_record_dependencies d JOIN reflection_records p ON p.record_id=d.parent_record_id
     WHERE d.child_record_id=$1 AND p.lifecycle='current' AND p.disposition='available'
     ORDER BY p.record_id LIMIT 2 FOR SHARE OF d,p NOWAIT`, [target],
  );
  if (!parents.length) return { status: "missing" };
  if (parents.length !== 1) return { status: "invalid" };
  const parent = parents[0]!.record_id;
  const [row] = await tx.query<{
    generation: number; target_generation: number; producer_policy: string; height: number; head: number; payload: Uint8Array; projection: number; changes: number;
    namespace: string; commitment: string; children: readonly string[]; leaves: readonly string[];
  }>(`SELECT p.processing_generation AS generation,child.processing_generation AS target_generation,p.producer_policy_version AS producer_policy,p.structural_height AS height,h.current_representation_generation AS head,
       payload.plaintext_payload_bytes AS payload,a.projection_generation AS projection,a.source_change_generation AS changes,
       encode(a.audience_set_commitment,'hex') AS commitment,room.namespace_id::text AS namespace,
       ARRAY(SELECT d.child_record_id FROM reflection_record_dependencies d WHERE d.parent_record_id=p.record_id
         ORDER BY d.child_record_id LIMIT 257) AS children,
       ARRAY(SELECT c.terminal_leaf_handle FROM reflection_record_authority_closure c WHERE c.record_id=p.record_id
         AND c.closure_generation=a.projection_generation ORDER BY c.terminal_leaf_handle LIMIT 2) AS leaves
     FROM reflection_records p JOIN reflection_record_payload_representation_heads h ON h.record_id=p.record_id AND h.representation='ordinary'
     JOIN reflection_record_payload_representations payload ON (payload.record_id,payload.representation,payload.representation_generation)
       =(h.record_id,h.representation,h.current_representation_generation)
     JOIN reflection_record_authority_projections a ON a.record_id=p.record_id AND a.current
     JOIN reflection_records child ON child.record_id=$1 AND child.lifecycle='current' AND child.disposition='available'
     JOIN room_events e ON e.record_id=child.record_id AND e.id::text=child.record_id JOIN rooms room ON room.id=e.room_id
     WHERE p.record_id=$2 AND p.lifecycle='current' AND p.disposition='available' AND p.structural_height>0 AND p.updated_at <= $3
       AND h.updated_at <= $3 AND payload.created_at <= $3 AND payload.crypto_object_id IS NULL
       AND octet_length(payload.plaintext_payload_bytes) BETWEEN 1 AND 262144
       AND a.cutoff_processing_state='current'
       AND public.reflection_authority_is_fresh(a.record_id, a.projection_generation) AND a.unavailable_reason IS NULL AND a.audience_set_commitment IS NOT NULL AND a.updated_at <= $3
       AND NOT EXISTS (SELECT 1 FROM reflection_record_payload_representation_heads h2 WHERE h2.record_id=p.record_id AND h2.representation<>'ordinary')
       AND NOT EXISTS (SELECT 1 FROM reflection_record_authority_blocks b WHERE b.record_id IN ($1,$2) OR b.terminal_leaf_handle=room.namespace_id::text)
       AND (SELECT count(*) FROM (SELECT 1 FROM reflection_record_publications published WHERE published.record_id=p.record_id
         AND published.state='complete' AND published.representation='ordinary' AND published.representation_generation=h.current_representation_generation
         LIMIT 2) head_receipts)=1
       AND NOT EXISTS (SELECT 1 FROM reflection_record_publications pending WHERE pending.record_id=p.record_id AND pending.state<>'complete')
       AND NOT EXISTS (SELECT 1 FROM (${unsettledReflectionReconciliationsSql}) pending WHERE pending.record_id=p.record_id)
     FOR SHARE OF p,child,h,payload,a,e,room NOWAIT`, [target,parent,observedThrough]);
  if (!row || row.leaves.length !== 1 || row.leaves[0] !== row.namespace || row.children.length > 256) return { status: "invalid" };
  const publicationOrigin = await readImmutableRecordPublicationOrigin(tx, parent);
  if (publicationOrigin?.split(":")[2]?.toLowerCase() !== row.namespace) return { status: "invalid" };
  const alternatives = await tx.query<{ access: string; public_boundary: boolean }>(
    `SELECT access_namespace_id::text AS access,includes_public_boundary AS public_boundary
     FROM reflection_record_authority_alternatives WHERE record_id=$1 AND projection_generation=$2
     ORDER BY alternative_ordinal LIMIT 2 FOR SHARE NOWAIT`, [parent,row.projection],
  );
  if (alternatives.length !== 1) return { status: "invalid" };
  const alternative = alternatives[0]!;
  const rooms = await readColdProofRooms(tx, [row.namespace, alternative.access]);
  const origin = rooms.get(row.namespace), access = rooms.get(alternative.access);
  if (!origin || !access || origin.external || access.external || !origin.audience.humanRefs.length
    || access.kind !== "access" || access.audience.includesPublicBoundary || !access.audience.humanRefs.length
    || !invocationAudienceIsEligible(origin.audience, [{ humanRefs: access.audience.humanRefs, includesPublicBoundary: alternative.public_boundary }])) {
    return { status: "invalid" };
  }
  let semantic;
  try {
    semantic = decodeDurableRecordEnvelope({ recordRef: parent, processingGeneration: row.generation, lifecycle: "current",
      structuralHeight: row.height, payloadBytes: row.payload }).semantic;
  } catch {
    return { status: "invalid" };
  }
  const targetInputs = semantic.modelExposureDependencies?.filter(dependency =>
    dependency.kind === "record" && dependency.recordRef === target);
  const input = targetInputs?.[0];
  if (targetInputs?.length !== 1 || input?.kind !== "record" || input.observedProcessingGeneration !== row.target_generation
    || input.terminalAuthorityLeafHandles.length !== 1 || input.terminalAuthorityLeafHandles[0] !== row.namespace) return { status: "invalid" };
  if (semantic.producer.policyVersion !== row.producer_policy || semantic.posture !== "derived" || semantic.terminalAuthorityLeafHandles.length !== 1
    || semantic.terminalAuthorityLeafHandles[0] !== row.namespace || !row.children.includes(target)
    || JSON.stringify([...semantic.childRecordRefs].sort()) !== JSON.stringify(row.children)) return { status: "invalid" };
  const fingerprint = createHash("sha256").update(row.payload).update(JSON.stringify([
    parent,publicationOrigin,row.target_generation,row.generation,row.height,row.head,row.children,row.projection,row.changes,row.commitment,alternative,origin.stamp,access.stamp,
  ])).digest("hex");
  return { status: "covered", fingerprint };
}
