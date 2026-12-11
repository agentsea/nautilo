import { createHash } from "node:crypto";
import { actors, and, asc, eq, inArray, moderationEffectiveHumanActorIdsSql, reflectionRoomAuthorityAvailableSql, reflectionRecordSuccessors, rooms, sql, users } from "@nautilo/db";
import { DurableSleepSourceOwnerDisabledError } from "@nautilo/reflection";
import type { DurableRecordEnvelope, SuccessorEdge } from "@nautilo/reflection/durable";

import type { ColdProofObservation } from "./cold-authority-proof";
import type { RecordRepositorySelection } from "./contracts";
import { PostgresAuthorityProjectionStore } from "./postgres-authority-store";
import { PostgresCurrentRecordPublicationBinding } from "./postgres-current-record-publication-binding";
import { PostgresRecordProductStore } from "./postgres-record-product-store";
import { executeTypedRecordProductQuery, recordProductTypedDb, type RecordProductPostgresExecutor, type RecordProductPostgresHandle } from "./product-postgres";
import { decodeDurableRecordEnvelope } from "./record-mapping";

const namespacePattern = /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;
const namespaceOf = (binding: string) => binding.split(":")[2]?.toLowerCase();
const absent = "absent" as const;

type PayloadCoordinates = Pick<ColdProofObservation, "lifecycle" | "generation" | "children" | "declared" | "exposures" | "direct" | "sources">;

/** Reuse decoded payload coordinates without caching bindings, audiences or proof results. */
export class ColdProofPayloadCache {
  private readonly entries = new Map<string, { stamp: string; value: string; bytes: number }>();
  private bytes = 0;

  constructor(private readonly byteLimit: number) {}

  read(ref: string, stamp: string): PayloadCoordinates | null {
    const entry = this.entries.get(ref);
    if (!entry || entry.stamp !== stamp) return null;
    this.entries.delete(ref);
    this.entries.set(ref, entry);
    return JSON.parse(entry.value) as PayloadCoordinates;
  }

  write(ref: string, stamp: string, coordinates: PayloadCoordinates): void {
    const value = JSON.stringify(coordinates);
    const bytes = Buffer.byteLength(value);
    if (bytes > this.byteLimit) return;
    const old = this.entries.get(ref);
    if (old) {
      this.bytes -= old.bytes;
      this.entries.delete(ref);
    }
    for (const [key, entry] of this.entries) {
      if (this.bytes + bytes <= this.byteLimit) break;
      this.bytes -= entry.bytes;
      this.entries.delete(key);
    }
    this.entries.set(ref, { stamp, value, bytes });
    this.bytes += bytes;
  }
}

export async function readColdProofRooms(
  tx: RecordProductPostgresExecutor,
  namespaces: readonly string[],
  options?: Readonly<{ lockAudience?: true; reportDisabledOwner?: true }>,
) {
  const ids = [...new Set(namespaces.filter(namespace => namespacePattern.test(namespace)))];
  const result = new Map<string, {
    handle: string;
    id: string;
    stamp: string;
    kind: string;
    external: boolean;
    humans: string[];
    audience: { humanRefs: string[]; includesPublicBoundary: boolean };
  }>();
  if (!ids.length) return result;
  const roomQuery = recordProductTypedDb.select({
    id: rooms.id, namespace: rooms.namespaceId, kind: rooms.kind,
    external: rooms.externalContext, humans: rooms.humanActorIds, revision: rooms.namespaceAccessRevision,
    available: reflectionRoomAuthorityAvailableSql(sql`${rooms.id}`, sql`${rooms.humanActorIds}`).as("available"),
    archived: rooms.archivedAt,
    effective: moderationEffectiveHumanActorIdsSql(sql`${rooms.humanActorIds}`, sql`${rooms.id}`).as("effective"),
    disabled: sql<boolean>`exists(select 1 from actors a join users u on u.id=a.owner_id
      where a.id=any(${rooms.humanActorIds}) and a.kind='user' and u.disabled_at is not null)`.as("disabled"),
    blocked: sql<boolean>`exists(select 1 from reflection_record_authority_blocks b
      where b.terminal_leaf_handle = ${rooms.namespaceId}::text)`.as("blocked"),
  }).from(rooms).where(inArray(rooms.namespaceId, ids)).orderBy(asc(rooms.id));
  const rows = await executeTypedRecordProductQuery(tx, options?.lockAudience
    ? roomQuery.for("share", { of: rooms, noWait: true }) : roomQuery);
  if (options?.lockAudience) {
    const actorIds = [...new Set(rows.flatMap(row => row.human_actor_ids ?? []))];
    if (actorIds.length > 0) {
      await executeTypedRecordProductQuery(tx, recordProductTypedDb.select({ id: users.id }).from(users)
        .innerJoin(actors, eq(actors.ownerId, users.id))
        .where(and(eq(actors.kind, "user"), sql`${actors.id} = ANY(${sql.param(actorIds)}::uuid[])`))
        .orderBy(asc(users.id)).for("share", { of: users, noWait: true }));
    }
  }
  const shared = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) {
    const group = shared.get(row.namespace_id);
    if (group) group.push(row);
    else shared.set(row.namespace_id, [row]);
  }
  for (const [namespace, siblings] of shared) {
    const canonical = siblings.filter(r => r.kind !== "subthread");
    if (canonical.length !== 1) continue;
    const room = canonical[0]!;
    const humans = [...new Set(room.human_actor_ids ?? [])].sort();
    const audience = { humanRefs: [...new Set(room.effective)].sort(), includesPublicBoundary: siblings.some(r => r.kind === "open") };
    if (options?.reportDisabledOwner && room.disabled) {
      throw new DurableSleepSourceOwnerDisabledError();
    }
    // A subthread can have a smaller roster. The namespace belongs to its
    // canonical Room. A block or external boundary still covers the group.
    const external = room.disabled || !room.available || room.archived_at !== null
      || siblings.some(r => r.external_context || r.blocked);
    const stamp = createHash("sha256").update(JSON.stringify([siblings.map(r => [r.id, r.kind, r.namespace_access_revision]), external, humans, audience])).digest("hex");
    result.set(namespace, { handle: room.namespace_id, id: room.id, kind: room.kind, external, humans, audience, stamp });
  }
  return result;
}

/**
 * Read identities of exactly the product facts used by the ordinary open,
 * immutable provenance/current binding, successor lookup and existing
 * historical projection. Tuple identity detects in-place payload edits
 * without copying or hashing semantic bytes during final validation.
 */
export async function readColdProofRecordStamps(tx: RecordProductPostgresExecutor, refs: readonly string[]) {
  const rows = await tx.query<{record_id: string; immutable_stamp: string; stamp: string; protected_present: boolean; initial_stamp: string; projection_current: boolean}>(`
    SELECT r.record_id, f.immutable_stamp, coalesce(p.cutoff_processing_state='current'
      AND public.reflection_authority_is_fresh(p.record_id,p.projection_generation),false) AS projection_current,
      encode(sha256(convert_to(jsonb_build_array(
        f.immutable_stamp, NULL, NULL, NULL, NULL, NULL
      )::text,'UTF8')),'hex') AS initial_stamp,
      EXISTS(SELECT 1 FROM reflection_record_payload_representation_heads ph
        WHERE ph.record_id=r.record_id AND ph.representation='protected') AS protected_present, encode(sha256(convert_to(jsonb_build_array(
      f.immutable_stamp, p.xmin::text, p.projection_generation, p.source_change_generation,
      (SELECT jsonb_agg(jsonb_build_array(a.alternative_ordinal,a.xmin::text,a.access_namespace_id)
        ORDER BY a.alternative_ordinal) FROM reflection_record_authority_alternatives a
        WHERE a.record_id=r.record_id AND a.projection_generation=p.projection_generation),
      (SELECT jsonb_agg(jsonb_build_array(c.terminal_leaf_handle,c.xmin::text) ORDER BY c.terminal_leaf_handle)
        FROM reflection_record_authority_closure c WHERE c.record_id=r.record_id
          AND c.closure_generation=p.projection_generation)
    )::text,'UTF8')),'hex') AS stamp
    FROM reflection_records r
    JOIN reflection_record_payload_representation_heads head ON head.record_id=r.record_id AND head.representation='ordinary'
    JOIN reflection_record_payload_representations body ON body.record_id=r.record_id AND body.representation='ordinary'
      AND body.representation_generation=head.current_representation_generation
    LEFT JOIN reflection_record_successors successor ON successor.predecessor_record_id=r.record_id
    LEFT JOIN reflection_record_authority_projections p ON p.record_id=r.record_id AND p.current
    CROSS JOIN LATERAL (SELECT encode(sha256(convert_to(jsonb_build_array(
      r.xmin::text,r.processing_generation,r.lifecycle,r.producer_policy_version,head.current_representation_generation,
      head.xmin::text,body.xmin::text,
      (SELECT ph.current_representation_generation FROM reflection_record_payload_representation_heads ph
       WHERE ph.record_id=r.record_id AND ph.representation='protected'),successor.successor_record_id,successor.relation,successor.xmin::text,
      (SELECT jsonb_agg(jsonb_build_array(pub.publication_id,pub.xmin::text) ORDER BY pub.publication_id)
        FROM reflection_record_publications pub WHERE pub.record_id=r.record_id AND pub.state='complete')
    )::text,'UTF8')),'hex') AS immutable_stamp) f
    WHERE r.record_id=ANY($1::text[]) AND r.disposition='available'
      AND NOT EXISTS (SELECT 1 FROM reflection_record_authority_blocks b WHERE b.record_id=r.record_id)`, [refs]);
  return new Map(rows.map(row => [row.record_id, { immutableStamp: row.immutable_stamp, stamp: row.stamp, protectedPresent: row.protected_present,
    initialStamp: row.initial_stamp, projectionCurrent: row.projection_current }]));
}

/** All ports in this object use the same serializable transaction snapshot. */
export class ColdProofEvidence {
  private readonly product: PostgresRecordProductStore;
  private readonly publications: PostgresCurrentRecordPublicationBinding;
  readonly authority: PostgresAuthorityProjectionStore;

  constructor(private readonly tx: RecordProductPostgresHandle, selection: RecordRepositorySelection,
    private readonly requiresAbsentProtectedHead: boolean, private readonly payloads?: ColdProofPayloadCache) {
    this.product = new PostgresRecordProductStore(tx);
    this.publications = new PostgresCurrentRecordPublicationBinding(tx, selection);
    this.authority = new PostgresAuthorityProjectionStore(tx, selection);
  }

  async observe(ref: string): Promise<ColdProofObservation | null> {
    const identity = (await readColdProofRecordStamps(this.tx, [ref])).get(ref);
    if (!identity || (this.requiresAbsentProtectedHead && identity.protectedPresent)) return null;
    const binding = await this.publications.readForAuthorityProof(ref);
    if (!binding || binding.currentAccessBindingRefs.length !== 1) return null;
    const origin = namespaceOf(binding.originPublicationBindingRef);
    const currentBinding = binding.currentAccessBindingRefs[0]!;
    const namespace = namespaceOf(currentBinding);
    if (!origin || !namespace || !/^journal:namespace:[\da-f-]+:ordinary:v[1-9]\d*$/iu.test(currentBinding)
      || !namespacePattern.test(namespace)) return null;
    const scopeRooms = await readColdProofRooms(this.tx, [namespace, origin], { reportDisabledOwner: true });
    const access = scopeRooms.get(namespace);
    if (!access || access.external || !access.audience.humanRefs.length || scopeRooms.get(origin)?.external) return null;
    const coordinates = this.payloads?.read(ref, identity.immutableStamp)
      ?? await this.readPayloadCoordinates(ref, identity.immutableStamp);
    if (!coordinates) return null;
    const projection = coordinates.lifecycle === "current" ? null : await this.authority.readCurrent(ref);
    const alternativeIds = projection?.alternatives.map(a => a.accessNamespaceId) ?? [];
    const extra = alternativeIds.filter(n => !scopeRooms.has(n));
    const roomMap = new Map([...scopeRooms, ...await readColdProofRooms(this.tx, extra, { reportDisabledOwner: true })]);
    const namespaces = [...new Set([namespace, origin, ...alternativeIds])];
    const alternatives = [];
    for (const alternative of projection?.alternatives ?? []) {
      const room = roomMap.get(alternative.accessNamespaceId);
      if (!room || room.kind !== "access" || room.external) return null;
      alternatives.push({ humanRefs: room.humans, includesPublicBoundary: alternative.includesPublicBoundary });
    }
    let successor: SuccessorEdge | null = null;
    if (coordinates.lifecycle !== "current") {
      const edges = await executeTypedRecordProductQuery(this.tx, recordProductTypedDb.select({
        predecessor: reflectionRecordSuccessors.predecessorRecordId, successor: reflectionRecordSuccessors.successorRecordId,
        relation: reflectionRecordSuccessors.relation,
      }).from(reflectionRecordSuccessors).where(eq(reflectionRecordSuccessors.predecessorRecordId, ref)).limit(2));
      if (edges.length > 1) return null;
      const edge = edges[0];
      if (edge) successor = { predecessorRecordRef: edge.predecessor_record_id, successorRecordRef: edge.successor_record_id, relation: edge.relation };
    }
    const { initialStamp, projectionCurrent, ...observedIdentity } = identity;
    return {
      ...observedIdentity, recordRef: ref, ...coordinates,
      successor, invocation: access.audience,
      historical: projection && { state: projection.processingState, handles: projection.terminalAuthorityLeafHandles, alternatives },
      rooms: namespaces.map(handle => ({ handle, stamp: roomMap.get(handle)?.stamp ?? absent })),
    };
  }

  private async readPayloadCoordinates(ref: string, stamp: string): Promise<PayloadCoordinates | null> {
    const selected = await this.product.readVisible({ recordId: ref, representation: "ordinary" });
    if (selected.status !== "available" || !selected.row.payloadBytes) return null;
    const row = selected.row;
    let record: DurableRecordEnvelope;
    try {
      record = decodeDurableRecordEnvelope({ recordRef: ref, lifecycle: row.lifecycle,
        structuralHeight: row.structuralHeight, processingGeneration: row.processingGeneration, payloadBytes: selected.row.payloadBytes });
    } catch {
      return null;
    }
    if (record.semantic.producer.policyVersion !== row.producerPolicyVersion) return null;
    const exposures = record.semantic.modelExposureDependencies ?? [];
    const sources = [...record.semantic.sourceDependencies.filter(d => d.authorityBearing),
      ...exposures.filter(d => d.kind === "source")];
    const origins = record.semantic.anchors.filter(a => a.kind === "room" && a.role === "origin");
    const room = origins[0]?.anchorRef;
    if (sources.some(d => d.sourceKind === "journal_rollup" || d.sourceKind === "journal_event")
      && (origins.length !== 1 || !room || !namespacePattern.test(room))) return null;
    const coordinates: PayloadCoordinates = {
      lifecycle: record.lifecycle, generation: record.processingGeneration,
      children: record.semantic.childRecordRefs, declared: record.semantic.terminalAuthorityLeafHandles,
      exposures: exposures.filter(dep => dep.kind === "record"),
      direct: sources.map(d => d.terminalAuthorityLeafHandle),
      sources: sources.map(d => ({sourceKind: d.sourceKind,
          logicalSourceRef: d.logicalSourceRef, terminalAuthorityLeafHandle: d.terminalAuthorityLeafHandle,
          ...(d.sourceKind === "journal_rollup" || d.sourceKind === "journal_event" ? { originRoomId: room! } : {}),
          ...(d.observedRevision === undefined ? {} : { observedRevision: d.observedRevision }),
          ...(d.observedContentFingerprint === undefined ? {} : { observedContentFingerprint: d.observedContentFingerprint }),
        })),
    };
    this.payloads?.write(ref, stamp, coordinates);
    return coordinates;
  }
}

export function roomStampsMatch(expected: readonly {handle: string; stamp: string}[], actual: Awaited<ReturnType<typeof readColdProofRooms>>) {
  return expected.every(room => room.stamp === (actual.get(room.handle)?.stamp ?? absent));
}
