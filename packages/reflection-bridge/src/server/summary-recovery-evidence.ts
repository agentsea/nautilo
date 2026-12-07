import { createHmac } from "node:crypto";
import type {
  DurableModelExposureDependency,
  DurableRecordEnvelope,
} from "@nautilo/reflection/durable";
import type { ColdSource } from "./cold-authority-proof";
import {
  readColdProofRecordStamps,
  readColdProofRooms,
} from "./postgres-cold-proof-evidence";
import {
  readColdProofSources,
  type ColdProofSourceReadOptions,
  type ColdSourceFingerprints,
} from "./postgres-cold-proof-sources";
import type { RecordProductPostgresExecutor } from "./product-postgres";
import { decodeDurableRecordEnvelope } from "./record-mapping";

type Dependency = DurableModelExposureDependency;
type RecordDependency = Extract<Dependency, { kind: "record" }>;
const PAGE = 64;

// A manual recovery reads a bounded ordinary evidence graph. Its digest includes
// physical source versions so a message edit cannot race delayed invalidation.
export async function readSummaryRecoveryFingerprint(
  tx: RecordProductPostgresExecutor,
  target: string,
  dependencies: readonly Dependency[] | undefined,
  key: Uint8Array,
  fingerprints: ColdSourceFingerprints,
  sourceReadOptions?: ColdProofSourceReadOptions,
): Promise<string | null> {
  if (
    !dependencies?.length ||
    dependencies.length > 32 ||
    !dependencies.some((d) => d.kind === "record" && d.recordRef === target)
  )
    return null;
  const records = new Set<string>();
  const visited = new Set<string>();
  const sources = new Map<string, ColdSource>();
  const rooms = new Set<string>();
  const direct = new Map<string, RecordDependency>();
  const evidence = new Set<string>();
  function addSource(s: ColdSource) {
    const source = {
      sourceKind: s.sourceKind,
      logicalSourceRef: s.logicalSourceRef,
      terminalAuthorityLeafHandle: s.terminalAuthorityLeafHandle,
      ...(s.observedRevision !== undefined && {
        observedRevision: s.observedRevision,
      }),
      ...(s.observedContentFingerprint !== undefined && {
        observedContentFingerprint: s.observedContentFingerprint,
      }),
    };
    sources.set(JSON.stringify(source), source);
    rooms.add(source.terminalAuthorityLeafHandle);
  }
  for (const d of dependencies) {
    if (d.kind === "record") {
      direct.set(d.recordRef, d);
      records.add(d.recordRef);
    } else addSource(d);
    evidence.add(JSON.stringify(["input", d]));
  }
  while (records.size) {
    if (visited.size + records.size > 4096 || sources.size > 16384) return null;
    const page = [...records].slice(0, PAGE);
    for (const ref of page) {
      records.delete(ref);
      visited.add(ref);
    }
    const rows = await tx.query<{
      record_id: string;
      lifecycle: DurableRecordEnvelope["lifecycle"];
      structural_height: number;
      processing_generation: number;
      plaintext_payload_bytes: Uint8Array;
    }>(
      `SELECT r.record_id,r.lifecycle,r.structural_height,
        r.processing_generation,p.plaintext_payload_bytes
      FROM reflection_records r JOIN reflection_record_payload_representation_heads h ON h.record_id=r.record_id AND h.representation='ordinary'
      JOIN reflection_record_payload_representations p ON (p.record_id,p.representation,p.representation_generation)=
        (h.record_id,h.representation,h.current_representation_generation)
      WHERE r.record_id=ANY($1::text[]) AND r.disposition='available' AND p.plaintext_payload_bytes IS NOT NULL`,
      [page],
    );
    if (rows.length !== page.length) return null;
    const stamps = await readColdProofRecordStamps(tx, page);
    for (const row of rows) {
      const stamp = stamps.get(row.record_id);
      if (!stamp || stamp.protectedPresent) return null;
      const record = decodeDurableRecordEnvelope({
        recordRef: row.record_id,
        lifecycle: row.lifecycle,
        structuralHeight: row.structural_height,
        processingGeneration: row.processing_generation,
        payloadBytes: row.plaintext_payload_bytes,
      });
      const { semantic } = record;
      const input = direct.get(record.recordRef);
      if (
        input &&
        (!stamp.projectionCurrent ||
          record.lifecycle !== "current" ||
          record.processingGeneration !== input.observedProcessingGeneration ||
          JSON.stringify([...input.terminalAuthorityLeafHandles].sort()) !==
            JSON.stringify([...semantic.terminalAuthorityLeafHandles].sort()))
      )
        return null;
      evidence.add(JSON.stringify(["record", record.recordRef, stamp.stamp]));
      for (const handle of semantic.terminalAuthorityLeafHandles)
        rooms.add(handle);
      const children = new Set(semantic.childRecordRefs);
      for (const dep of semantic.modelExposureDependencies ?? []) {
        if (dep.kind === "record") children.add(dep.recordRef);
        else addSource(dep);
      }
      for (const child of children) if (!visited.has(child)) records.add(child);
      for (const source of semantic.sourceDependencies)
        if (source.authorityBearing) addSource(source);
    }
  }
  if (!sources.size || sources.size > 16384 || !rooms.size || rooms.size > 1024)
    return null;
  const currentRooms = await readColdProofRooms(tx, [...rooms],
    sourceReadOptions?.lockSourceRows ? { lockAudience: true } : undefined);
  for (const ref of rooms) {
    const room = currentRooms.get(ref);
    if (!room || room.external || !room.audience.humanRefs.length) return null;
    evidence.add(JSON.stringify(["room", ref, room.stamp]));
  }
  const items = [...sources.entries()];
  for (let start = 0; start < items.length; start += PAGE) {
    const page = items.slice(start, start + PAGE);
    const stamps = await readColdProofSources(
      tx,
      page.map(([, s]) => s),
      fingerprints,
      sourceReadOptions,
    );
    for (const [index, [coordinate]] of page.entries()) {
      if (!stamps[index]) return null;
      evidence.add(JSON.stringify(["source", coordinate, stamps[index]]));
    }
  }
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        "reflection-summary-recovery-v1",
        target,
        [...evidence].sort(),
      ]),
    )
    .digest("hex");
}
