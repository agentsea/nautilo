import { describe, expect, test } from "bun:test";
import { REFLECTION_RECORD_COLLECTION_LIMITS } from "@nautilo/db";
import type { DurableModelExposureDependency } from "@nautilo/reflection/durable";
import { PostgresForegroundJournalRecords } from "../../src/server/postgres-foreground-journal";
import {
  stenographerJournalRollupObservationFingerprint, stenographerMessageObservationFingerprint,
} from "../../src/server/postgres-ordinary-stenographer-publisher";
import { verifyRecordProductPostgresHandle, type RecordProductPostgresConnection,
  type RecordProductPostgresRow, type RecordProductPostgresScalar } from "../../src/server/product-postgres";
import { encodeDurableRecordEnvelope } from "../../src/server/record-mapping";
import { createHmacRecordRequestCommitmentPort } from "../../src/server/request-commitment";
import { buildStenographerRecordPublication } from "../../src/server/stenographer-record-publication";

const uuid = (n: number) => `d568d856-adf0-4bfc-ac95-${n.toString(16).padStart(12, "0")}`;
const room = uuid(1);
const namespace = uuid(2);
const accessRoom = uuid(3);
const accessNamespace = uuid(4);
const human = uuid(5);
const batch = uuid(6);
const commitment = createHmacRecordRequestCommitmentPort(new Uint8Array(32).fill(41));
const exactSource = stenographerMessageObservationFingerprint({ messageId: 13, editRevision: 0, content: "accepted turn" });

const ancestor = (ref: string) => ({ kind: "record" as const, recordRef: ref,
  observedProcessingGeneration: 1, terminalAuthorityLeafHandles: [namespace] });
function coordinates(ref: string, override: RecordProductPostgresRow = {}): RecordProductPostgresRow {
  return { ref, lifecycle: "current", status: "active", processing_generation: 1,
    event_room: room, projection_kind: "native", native_identity: true,
    disposition: "available", blocked: false, has_protected: false, observation_publication_version: 2,
    successor_ref: null, successor_matches: false, projection_generation: 1,
    access_namespace_id: accessNamespace, eligible_projection: true, pending_reconciliation: false,
    has_old_projection: false, publication_processing_generation: 1, ...override };
}
function body(ref: string, override: RecordProductPostgresRow = {},
  modelExposureDependencies: readonly DurableModelExposureDependency[] | null = [{ kind: "source", sourceKind: "message",
    logicalSourceRef: "message:13", observedRevision: "0", observedContentFingerprint: exactSource, terminalAuthorityLeafHandle: namespace }],
): RecordProductPostgresRow {
  const publication = buildStenographerRecordPublication({
    eventId: ref, roomId: room, namespaceId: namespace, kind: "fact", statement: `Fact from ${ref}`,
    sources: [{ messageId: 13, editRevision: 0, observedContentFingerprint: exactSource }],
    sourceBatchId: batch, batchLocalOrdinal: 0, extractorVersion: "stenographer-v1",
    rebuildGeneration: 0, transition: { operation: "append" },
    publicationBindingRef: `journal:namespace:${namespace}:ordinary:v1`,
    ...(modelExposureDependencies === null ? {} : { modelExposureDependencies }),
  });
  const bytes = encodeDurableRecordEnvelope(publication.record);
  return { record_id: ref, status: "active", kind: "fact", extractor_version: "stenographer-v1",
    source_message_ids: [13], supersedes_event_id: null, resolves_event_id: null,
    publication_id: publication.idempotencyKey, publication_binding_ref: publication.publicationBindingRef,
    request_commitment: commitment.commit(bytes, publication), plaintext_payload_bytes: bytes, ...override };
}

async function store(input: {
  coordinate?: (ref: string) => readonly RecordProductPostgresRow[];
  body?: (ref: string) => RecordProductPostgresRow;
  accessHumans?: readonly string[];
  sourceContent?: string;
  rollups?: ReadonlyMap<string, RecordProductPostgresRow>;
} = {}) {
  const operations = { metadata: 0, bodies: [] as string[], sourceReads: 0, proofs: [] as string[], transactions: 0 };
  const query: RecordProductPostgresConnection["query"] = <Row extends RecordProductPostgresRow>(statement: string,
    params: readonly RecordProductPostgresScalar[] = []) => {
    const rows = (): readonly RecordProductPostgresRow[] => {
      if (statement.includes("AS current_role")) return [{ current_role: "nautilo", session_role: "nautilo" }];
      if (statement.includes("reflection_has_disabled_session_owner")) return [{ namespace_id: namespace,
        kind: "private", parent_room_id: null, archived_at: null, external_context: false, effective: [human],
        available: true, disabled_owner: false }];
      if (statement.includes('"namespace_access_revision"')) return params.map(id => ({
        id: id === namespace ? room : accessRoom,
        namespace_id: id === namespace ? namespace : accessNamespace,
        kind: id === namespace ? "private" : "access", external_context: false, archived_at: null,
        human_actor_ids: id === namespace ? [human] : (input.accessHumans ?? [human]),
        effective: id === namespace ? [human] : (input.accessHumans ?? [human]),
        available: true, disabled: false, blocked: false, namespace_access_revision: 0,
      }));
      if (statement.includes("foreground_access_sibling")) return [{ namespace_id: accessNamespace,
        human_actor_ids: input.accessHumans ?? [human], effective: input.accessHumans ?? [human] }];
      if (statement.includes("as wanted(id)")) {
        operations.metadata++;
        expect(statement.split(" from unnest")[0]).not.toMatch(/select[^)]*plaintext_payload_bytes\s*,/u);
        expect(statement).toContain("other.publication_id");
        expect(statement).toContain("statement_timestamp()");
        expect(statement).toContain("extra.terminal_leaf_handle");
        expect(statement).toContain("foreground_successor_event");
        const refs = params.find((param): param is readonly string[] => Array.isArray(param));
        return (refs ?? []).flatMap(ref => input.coordinate?.(ref) ?? [coordinates(ref)]);
      }
      if (statement.startsWith("select") && statement.includes('"plaintext_payload_bytes"')) {
        const refs = params.flatMap(value => typeof value === "string" && value.startsWith("d568d856-") ? [value] : []);
        operations.bodies.push(...refs);
        return refs.map(ref => input.body?.(ref) ?? body(ref));
      }
      if (statement.includes("FROM room_event_rollups e JOIN rooms")) {
        expect(params[1]).toBe(room);
        expect(params[2]).toBe(namespace);
        const ids = params[0] as readonly string[];
        return ids.flatMap(id => {
          const row = input.rollups?.get(id);
          return row ? [row] : [];
        });
      }
      if (statement.includes("jsonb_to_recordset")) {
        operations.sourceReads++;
        expect(statement).toContain("u.disabled_at IS NULL");
        expect(statement).toContain("FOR SHARE OF m, s, u");
        expect(params[2]).toBe(room);
        const requested = JSON.parse(String(params[0])) as Array<{idx: number; k: string; msg?: number}>;
        return requested.flatMap(request => request.k === "message" && request.msg === 13 ? [{
          idx: request.idx, stamp: "live", revision: "0",
          payload: JSON.stringify([13, 0, input.sourceContent ?? "accepted turn"]),
        }] : []);
      }
      if (statement.startsWith('insert into "room_journal_verified_payloads"')) {
        operations.proofs.push(...params.filter((param): param is string => typeof param === "string"));
        return [];
      }
      throw new Error(`Unexpected SQL in foreground Journal fixture: ${statement}`);
    };
    return Promise.resolve(rows() as readonly Row[]);
  };
  const handle = await verifyRecordProductPostgresHandle({ query,
    transaction(callback, options) {
      expect(options.isolationLevel).toBe("repeatable read");
      operations.transactions++;
      return callback({ query });
    },
  });
  return { validation: new PostgresForegroundJournalRecords(handle,
    { selectedRepresentation: "ordinary", migrationGeneration: 1 }, commitment), operations };
}

describe("ordinary native foreground Journal Record proof", () => {
  test("validates 500 unique current and retired observations in metadata pages and opens only rendered bodies", async () => {
    const refs = Array.from({ length: 500 }, (_, index) => uuid(100 + index));
    const retired = refs.slice(-2);
    const { validation, operations } = await store({ coordinate: ref => [coordinates(ref, retired.includes(ref) ? {
      lifecycle: ref === retired[0] ? "superseded" : "resolved", status: ref === retired[0] ? "superseded" : "resolved",
      processing_generation: 2, successor_ref: uuid(604), successor_matches: true,
      ...(ref === retired[0] ? { projection_generation: null, access_namespace_id: null } : {}),
    } : {})] });
    const events = [refs[7]!, refs[0]!, refs[7]!, ...retired];
    const result = await validation.validate(room, { ancestors: refs.map(ancestor), events });
    expect(result?.ancestors).toEqual(refs.map(() => true));
    expect(result?.events.map(item => item?.statement ?? null)).toEqual([
      `Fact from ${refs[7]}`, `Fact from ${refs[0]}`, `Fact from ${refs[7]}`, null, null,
    ]);
    expect(operations).toEqual({ metadata: Math.ceil(refs.length / REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum),
      bodies: [refs[0]!, refs[7]!], sourceReads: 0, proofs: [], transactions: 1 });
  });

  test.each([
    ["same Namespace but wrong Room", { event_room: uuid(7) }],
    ["malformed identity or selected head", { native_identity: false }],
    ["blocked Record", { blocked: true }],
    ["unavailable projection, an extra alternative, or extra closure leaf", { eligible_projection: false }],
    ["pending reconciliation", { pending_reconciliation: true }],
    ["missing current projection", { projection_generation: null }],
    ["unproved successor edge", { lifecycle: "superseded", status: "superseded", successor_ref: uuid(7),
      successor_matches: false, processing_generation: 2 }],
    ["retired by more than one generation", { lifecycle: "resolved", status: "resolved", successor_ref: uuid(7),
      successor_matches: true, processing_generation: 3 }],
    ["retired after losing an existing projection", { lifecycle: "superseded", status: "superseded", successor_ref: uuid(7),
      successor_matches: true, processing_generation: 2, projection_generation: null, has_old_projection: true }],
  ])("fails closed for %s without discarding independent valid content", async (_scenario, change) => {
    const good = uuid(100);
    const bad = uuid(101);
    const { validation, operations } = await store({ coordinate: ref => [coordinates(ref, ref === bad ? change : {})] });
    const result = await validation.validate(room, { ancestors: [ancestor(good), ancestor(bad)], events: [bad, good] });
    expect(result?.ancestors).toEqual([true, false]);
    expect(result?.events.map(item => item?.recordRef ?? null)).toEqual([null, good]);
    expect(operations.bodies).toEqual([good]);
  });

  test("requires exact current alternative audience and every observation's leaf set", async () => {
    const id = uuid(100);
    const wrongAccess = await store({ accessHumans: [human, uuid(50)] });
    expect(await wrongAccess.validation.validate(room, { ancestors: [ancestor(id)], events: [id] }))
      .toEqual({ ancestors: [false], events: [null] });
    const { validation } = await store();
    const compromised = { ...ancestor(id), terminalAuthorityLeafHandles: [namespace, uuid(55)] };
    expect((await validation.validate(room, { ancestors: [compromised], events: [id] }))?.ancestors).toEqual([false]);
  });

  test("verifies old payload bytes against the original publication and exact current source before marking", async () => {
    const id = uuid(100);
    const other = uuid(101);
    const stale = uuid(102);
    const { validation, operations } = await store({
      coordinate: ref => [coordinates(ref, { publication_processing_generation: null })],
      body: ref => ref === id ? body(ref) : body(ref, ref === other
        ? { request_commitment: new Uint8Array(32) } : { plaintext_payload_bytes: new Uint8Array([0x00]) }),
    });
    const request = { ancestors: [ancestor(id), ancestor(other), ancestor(stale)], events: [] };
    expect(await validation.validate(room, request)).toEqual({ ancestors: [true, false, false], events: [] });
    expect(operations.proofs).toEqual([id]);
    expect(operations.sourceReads).toBe(1);
    const staleStore = await store({ coordinate: ref => [coordinates(ref, { publication_processing_generation: null })], sourceContent: "changed" });
    expect(await staleStore.validation.validate(room, { ancestors: [ancestor(id)], events: [] }))
      .toEqual({ ancestors: [false], events: [] });
    expect(staleStore.operations.proofs).toEqual([]);
  });

  test("cold verification also checks uncited Message exposures captured by extraction", async () => {
    const ref = uuid(100);
    const { validation, operations } = await store({
      coordinate: id => [coordinates(id, { publication_processing_generation: null })],
      body: id => body(id, {}, [{ kind: "source", sourceKind: "message", logicalSourceRef: "message:14",
        observedRevision: "0", observedContentFingerprint: exactSource, terminalAuthorityLeafHandle: namespace }]),
    });
    expect(await validation.validate(room, { ancestors: [ancestor(ref)], events: [ref] }))
      .toEqual({ ancestors: [false], events: [null] });
    expect(operations.sourceReads).toBe(1);
    expect(operations.proofs).toEqual([]);
  });

  test("cold verification follows old nested summaries and retired Records, then reuses verified metadata", async () => {
    const root = uuid(100);
    const child = uuid(101);
    const first = uuid(102);
    const nested = uuid(103);
    function rollup(id: string, inputs: readonly DurableModelExposureDependency[]) {
      const content = `Compacted Journal for ${id}`;
      const dependency = { kind: "source" as const, sourceKind: "journal_rollup" as const,
        logicalSourceRef: `journal-rollup:${id}`, terminalAuthorityLeafHandle: namespace,
        observedRevision: "through:1:version:compactor-v1",
        observedContentFingerprint: stenographerJournalRollupObservationFingerprint({
          rollupId: id, throughEventSequence: 1, content, compactorVersion: "compactor-v1", modelExposureDependencies: inputs,
        }),
      };
      return { dependency, row: { id, through: 1, content, version: "compactor-v1", inputs: JSON.stringify(inputs) } };
    }
    const inner = rollup(nested, [ancestor(child)]);
    const outer = rollup(first, [inner.dependency]);
    const rollups = new Map([[first, outer.row], [nested, inner.row]]);
    const proven = new Set<string>();
    const { validation, operations } = await store({ rollups,
      coordinate: ref => [coordinates(ref, {
        ...(ref === child ? { lifecycle: "resolved", status: "resolved", processing_generation: 2,
          successor_ref: uuid(106), successor_matches: true, projection_generation: null, access_namespace_id: null } : {}),
        publication_processing_generation: proven.has(ref) ? 1 : null,
      })],
      body: ref => ref === root ? body(ref, {}, [outer.dependency]) : body(ref, { status: "resolved" }),
    });
    expect(await validation.validate(room, { ancestors: [ancestor(root)], events: [] }))
      .toEqual({ ancestors: [true], events: [] });
    expect(operations.bodies).toEqual([root, child]);
    expect(operations.proofs).toEqual([root, child]);
    expect(operations.sourceReads).toBe(1);
    for (const ref of operations.proofs) proven.add(ref);
    const reads = operations.bodies.length;
    expect(await validation.validate(room, { ancestors: [ancestor(root)], events: [] }))
      .toEqual({ ancestors: [true], events: [] });
    expect(operations.bodies).toHaveLength(reads);

    const mismatched = await store({ rollups,
      coordinate: ref => [coordinates(ref, { publication_processing_generation: null })],
      body: ref => ref === root ? body(ref, {}, [{ ...outer.dependency, observedContentFingerprint: exactSource }]) : body(ref),
    });
    expect(await mismatched.validation.validate(room, { ancestors: [ancestor(root)], events: [] }))
      .toEqual({ ancestors: [false], events: [] });
    expect(mismatched.operations.proofs).toEqual([child]);
  });

  test("a missing extraction exposure list cannot mint a payload proof", async () => {
    const root = uuid(100);
    const { validation, operations } = await store({
      coordinate: ref => [coordinates(ref, { publication_processing_generation: null })],
      body: ref => body(ref, {}, null),
    });
    expect(await validation.validate(room, { ancestors: [ancestor(root)], events: [root] }))
      .toEqual({ ancestors: [false], events: [null] });
    expect(operations.proofs).toEqual([]);
  });

  test("a cycle in old extraction exposure cannot mint a payload proof", async () => {
    const root = uuid(100);
    const child = uuid(101);
    const { validation, operations } = await store({
      coordinate: ref => [coordinates(ref, { publication_processing_generation: null })],
      body: ref => body(ref, {}, [ancestor(ref === root ? child : root)]),
    });
    expect(await validation.validate(room, { ancestors: [ancestor(root)], events: [] }))
      .toEqual({ ancestors: [false], events: [] });
    expect(operations.proofs).toEqual([]);
  });

  test("incomplete results and explicit denials cannot fall back, while unsupported inputs can", async () => {
    const id = uuid(100);
    const unsupported = uuid(101);
    const { validation } = await store({ coordinate: ref => ref === unsupported
      ? [coordinates(ref, { has_protected: true })] : [coordinates(ref, { native_identity: false })] });
    expect(await validation.validate(room, { ancestors: [ancestor(unsupported)], events: [] })).toBeUndefined();
    expect(await validation.validate(room, { ancestors: [ancestor(unsupported), ancestor(id)], events: [id] }))
      .toEqual({ ancestors: [false, false], events: [null] });
    const missing = await store({ coordinate: ref => ref === id ? [] : [coordinates(ref)] });
    expect(await missing.validation.validate(room, { ancestors: [ancestor(id)], events: [unsupported] }))
      .toEqual({ ancestors: [false], events: [null] });
  });
});
