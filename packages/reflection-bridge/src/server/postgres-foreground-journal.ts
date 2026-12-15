import { timingSafeEqual } from "node:crypto";
import { REFLECTION_RECORD_COLLECTION_LIMITS } from "@nautilo/db";
import type { DurableModelExposureDependency, DurableRecordEnvelope } from "@nautilo/reflection/durable";
import type { ForegroundRecordContextItemV1 } from "@nautilo/reflection/foreground";
import type { RecordRepositorySelection, RecordRequestCommitmentPort } from "./contracts";
import { journalProofNode, type JournalProofNode } from "./journal-proof-graph";
import { verifyForegroundJournalColdGraph } from "./postgres-foreground-journal-cold-proof";
import {
  readForegroundJournalAccessRooms, readForegroundJournalBodies, readForegroundJournalCoordinates, readForegroundJournalRoom,
} from "./postgres-foreground-journal-coordinates";
import { writeVerifiedForegroundJournalPayloads } from "./postgres-foreground-journal-payload-proof";
import { journalIdentifier } from "./postgres-journal-evidence";
import {
  assertVerifiedRecordProductPostgresHandle,
  type RecordProductPostgresExecutor,
  type RecordProductPostgresHandle,
} from "./product-postgres";
import { decodeDurableRecordEnvelope } from "./record-mapping";
import { assertStenographerRecordPayloadBinding } from "./stenographer-record-publication";

type RecordObservation = Extract<DurableModelExposureDependency, { kind: "record" }>;

interface NativeInputs {
  readonly ancestors: readonly RecordObservation[];
  readonly events: readonly string[];
}
interface NativeResults {
  readonly ancestors: readonly boolean[];
  readonly events: readonly (ForegroundRecordContextItemV1 | null)[];
}

type Candidate = Readonly<{
  ref: string;
  lifecycle: "current" | "superseded" | "resolved";
  generation: number;
  verifiedGeneration: number | null;
}>;
type Coordinate = Awaited<ReturnType<typeof readForegroundJournalCoordinates>>[number];
type Body = Awaited<ReturnType<typeof readForegroundJournalBodies>>[number];
type Scope = NonNullable<Awaited<ReturnType<typeof readForegroundJournalRoom>>>;

const metadataPage = REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum;
// Use the existing Journal proof's smaller page for large, TOASTed bodies.
const bodyPage = Math.floor(Math.sqrt(metadataPage));

function candidateFor(row: Coordinate, roomId: string,
  eligibleAccess: ReadonlySet<string>): Candidate | null | undefined {
  if (row.blocked) return null;
  if (row.projection_kind !== "native") return row.publication_id?.startsWith("journal:") ? null : undefined;
  if (row.event_room !== roomId || row.disposition !== "available") return null;
  // Protected siblings and pre-native legacy conversions retain their existing reader.
  if (row.has_protected || row.observation_publication_version === 1) return undefined;
  if (!row.native_identity || row.pending_reconciliation || row.has_old_projection) return null;
  const lifecycle = row.lifecycle;
  if (lifecycle !== "current" && lifecycle !== "superseded" && lifecycle !== "resolved") return null;
  const current = lifecycle === "current";
  if (current ? (row.status !== "active" || row.successor_ref !== null)
    : (row.status !== lifecycle || !row.successor_matches)) return null;
  if (row.projection_generation !== null ? (!row.eligible_projection || !row.access_namespace_id
    || !eligibleAccess.has(row.access_namespace_id)) : current) return null;
  const generation = row.processing_generation;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return null;
  const verified = row.publication_processing_generation;
  if (verified !== null && generation !== verified + (current ? 0 : 1)) return null;
  return { ref: row.ref, lifecycle, generation, verifiedGeneration: verified };
}

function openBody(body: Body, candidate: Candidate, roomId: string, namespaceId: string, commitment: RecordRequestCommitmentPort) {
  const bytes = body.plaintext_payload_bytes;
  if (!(bytes instanceof Uint8Array)) return null;
  try {
    const opened = decodeDurableRecordEnvelope({
      recordRef: candidate.ref,
      lifecycle: candidate.lifecycle,
      processingGeneration: candidate.generation,
      structuralHeight: 0,
      payloadBytes: bytes,
    });
    const publicationGeneration = candidate.generation - (candidate.lifecycle === "current" ? 0 : 1);
    assertStenographerRecordPayloadBinding(opened, {
      eventId: candidate.ref, roomId, namespaceId, kind: body.kind, status: body.status,
      sourceMessageIds: body.source_message_ids, extractorVersion: body.extractor_version,
      publicationGeneration,
    });
    if (candidate.verifiedGeneration === null) {
      const predecessorRef = body.supersedes_event_id ?? body.resolves_event_id;
      const expected = commitment.commit(bytes, {
        idempotencyKey: body.publication_id,
        publicationBindingRef: body.publication_binding_ref,
        record: { ...opened, lifecycle: "current", processingGeneration: publicationGeneration },
        ...(predecessorRef === null ? {} : { predecessor: {
          recordRef: predecessorRef, relation: body.resolves_event_id === null ? "supersedes" : "resolves",
        } }),
      });
      const original = body.request_commitment;
      if (!(original instanceof Uint8Array) || original.byteLength !== expected.byteLength
        || !timingSafeEqual(expected, original)) return null;
    }
    return opened;
  } catch {
    return null;
  } finally {
    bytes.fill(0);
  }
}

function matchesAncestor(candidate: Candidate, observation: RecordObservation, namespaceId: string) {
  return candidate.generation === observation.observedProcessingGeneration + (candidate.lifecycle === "current" ? 0 : 1)
    && observation.terminalAuthorityLeafHandles.length === 1
    && observation.terminalAuthorityLeafHandles[0] === namespaceId;
}

async function readCandidates(tx: RecordProductPostgresExecutor, refs: readonly string[], roomId: string, scope: Scope) {
  const coordinates = new Map<string, Coordinate>();
  for (let start = 0; start < refs.length; start += metadataPage) {
    const page = refs.slice(start, start + metadataPage);
    const rows = await readForegroundJournalCoordinates(tx, page, scope.namespaceId);
    const requested = new Set(page);
    for (const row of rows) {
      if (!requested.delete(row.ref) || coordinates.has(row.ref)) return null;
      coordinates.set(row.ref, row);
    }
    if (requested.size) return null;
  }
  const accessIds = [...new Set([...coordinates.values()]
    .flatMap(row => row.access_namespace_id ? [row.access_namespace_id] : []))];
  const expectedHumans = scope.origin.audience.humanRefs;
  const eligible = new Set<string>();
  for (let start = 0; start < accessIds.length; start += metadataPage) {
    const page = await readForegroundJournalAccessRooms(tx, accessIds.slice(start, start + metadataPage));
    const requested = new Set(accessIds.slice(start, start + metadataPage));
    for (const access of page) {
      if (!requested.delete(access.namespace_id)) return null;
      const humans = [...new Set(access.human_actor_ids ?? [])].sort();
      // Moderation may only subtract from the verified Access Room audience.
      if (access.effective.length === humans.length && humans.length === expectedHumans.length
        && humans.every((human, index) => human === expectedHumans[index])) eligible.add(access.namespace_id);
    }
  }
  return new Map([...coordinates].map(([ref, row]) => [ref, candidateFor(row, roomId, eligible)]));
}

async function readBodies(tx: RecordProductPostgresExecutor, requested: readonly Candidate[], roomId: string,
  namespaceId: string, commitment: RecordRequestCommitmentPort, proof: boolean,
  read: (candidate: Candidate, record: DurableRecordEnvelope | null, kind: Body["kind"]) => void) {
  for (let start = 0; start < requested.length; start += bodyPage) {
    const candidates = requested.slice(start, start + bodyPage);
    const byRef = new Map(candidates.map(candidate => [candidate.ref, candidate]));
    const rows = await readForegroundJournalBodies(tx, [...byRef.keys()], proof);
    const returned = new Set(rows.map(row => row.record_id));
    if (rows.length !== candidates.length || returned.size !== byRef.size || rows.some(row => !byRef.has(row.record_id))) {
      for (const row of rows) row.plaintext_payload_bytes?.fill(0);
      return false;
    }
    for (const row of rows) {
      const candidate = byRef.get(row.record_id)!;
      read(candidate, openBody(row, candidate, roomId, namespaceId, commitment), row.kind);
    }
  }
  return true;
}

const denied = (input: NativeInputs): NativeResults => ({
  ancestors: input.ancestors.map(() => false), events: input.events.map(() => null),
});

export class PostgresForegroundJournalRecords {
  constructor(
    private readonly handle: RecordProductPostgresHandle,
    private readonly selection: RecordRepositorySelection,
    private readonly commitment: RecordRequestCommitmentPort,
  ) {
    assertVerifiedRecordProductPostgresHandle(handle);
  }

  async validate(roomId: string, input: NativeInputs): Promise<NativeResults | undefined> {
    if (this.selection.selectedRepresentation !== "ordinary" || this.selection.migrationGeneration !== 1
      || !journalIdentifier.test(roomId)) return undefined;
    const allRefs = new Set([...input.ancestors.map(record => record.recordRef), ...input.events]);
    if (!allRefs.size) return denied(input);
    try {
      return await this.handle.transaction(async tx => {
        const scope = await readForegroundJournalRoom(tx, roomId);
        if (scope === undefined) return undefined;
        // A subthread may have a narrower audience than its root.
        if (scope === null || scope.requester.some(human => !scope.origin.audience.humanRefs.includes(human))) return denied(input);
        const refs = [...allRefs].filter(ref => journalIdentifier.test(ref));
        const candidates = await readCandidates(tx, refs, roomId, scope);
        if (!candidates) return denied(input);
        const statements = new Map<string, string>();
        const rendered = new Set(input.events);
        const requiredAncestors = new Set(input.ancestors.flatMap(observation => {
          const candidate = candidates.get(observation.recordRef);
          return candidate && matchesAncestor(candidate, observation, scope.namespaceId) ? [candidate.ref] : [];
        }));
        const currentRendered = (candidate: Candidate) => candidate.lifecycle === "current" && rendered.has(candidate.ref);
        const open = [...candidates.values()].flatMap(candidate => candidate && currentRendered(candidate)
          && candidate.verifiedGeneration !== null ? [candidate] : []);
        if (!await readBodies(tx, open, roomId, scope.namespaceId, this.commitment, false, (candidate, body) => {
          if (body) statements.set(candidate.ref, body.semantic.statement);
          else candidates.set(candidate.ref, null);
        })) return denied(input);
        const cold = [...candidates.values()].flatMap(candidate => candidate && candidate.verifiedGeneration === null
          && (requiredAncestors.has(candidate.ref) || currentRendered(candidate)) ? [candidate.ref] : []);
        if (cold.length) {
          const opened = new Map<string, Candidate>();
          const valid = await verifyForegroundJournalColdGraph({ tx, roots: cold, roomId, namespaceId: scope.namespaceId,
            readRecords: async requested => {
              const missing = requested.filter(ref => !candidates.has(ref) && journalIdentifier.test(ref));
              const additional = await readCandidates(tx, missing, roomId, scope);
              if (!additional) return [];
              for (const [ref, candidate] of additional) candidates.set(ref, candidate);
              const nodes: JournalProofNode[] = [];
              const needsBody: Candidate[] = [];
              for (const ref of requested) {
                const candidate = candidates.get(ref);
                if (!candidate) continue;
                if (candidate.verifiedGeneration === null) needsBody.push(candidate);
                else nodes.push({ ref, lifecycle: candidate.lifecycle, generation: candidate.generation, immutableStamp: ref,
                  inputs: [], sources: [], generations: new Uint32Array() });
              }
              if (!await readBodies(tx, needsBody, roomId, scope.namespaceId, this.commitment, true, (candidate, body, kind) => {
                if (!body?.semantic.modelExposureDependencies) return;
                const node = journalProofNode(body, roomId, scope.namespaceId, kind, body.semantic.observedContentFingerprint);
                if (!node) return;
                nodes.push(node);
                opened.set(candidate.ref, candidate);
                if (currentRendered(candidate)) statements.set(candidate.ref, body.semantic.statement);
              })) return [];
              return nodes;
            },
          });
          for (const ref of cold) if (!valid.has(ref)) candidates.set(ref, null);
          await writeVerifiedForegroundJournalPayloads(tx, [...opened.values()].flatMap(candidate => valid.has(candidate.ref) ? [{
            recordId: candidate.ref,
            publicationProcessingGeneration: candidate.generation - (candidate.lifecycle === "current" ? 0 : 1),
          }] : []));
        }
        const dependencyFor = (candidate: Candidate): RecordObservation => ({ kind: "record",
          recordRef: candidate.ref, observedProcessingGeneration: candidate.generation,
          terminalAuthorityLeafHandles: [scope.namespaceId],
        });
        const ancestors = input.ancestors.map(observation => {
          const candidate = candidates.get(observation.recordRef);
          return candidate === undefined ? undefined : !!candidate && matchesAncestor(candidate, observation, scope.namespaceId);
        });
        const events = input.events.map(ref => {
          const candidate = candidates.get(ref);
          const statement = statements.get(ref);
          return candidate === undefined ? undefined : candidate?.lifecycle === "current" && statement !== undefined
            ? { recordRef: ref, statement, lifecycle: candidate.lifecycle, structuralHeight: 0,
              modelExposureDependency: dependencyFor(candidate) } : null;
        });
        // A mixed batch may use the compatibility path only if that does not
        // hide any native denial observed in this snapshot.
        if (!ancestors.includes(false) && !events.includes(null)
          && (ancestors.includes(undefined) || events.includes(undefined))) return undefined;
        return { ancestors: ancestors.map(valid => valid === true), events: events.map(event => event ?? null) };
      }, { isolationLevel: "repeatable read" });
    } catch (error) {
      // Losing the snapshot or a proof lock makes this pass unavailable.
      if (typeof error === "object" && error !== null && "code" in error
        && (error.code === "55P03" || error.code === "40001" || error.code === "40P01")) return denied(input);
      throw error;
    }
  }
}
