import { stenographerJournalRollupObservationFingerprint } from "../../src/server/postgres-ordinary-stenographer-publisher";
import { rejects } from "node:assert/strict";
import { REFLECTION_RECORD_COLLECTION_LIMITS } from "@nautilo/db";
import { describe, expect, test } from "bun:test";
import { encodeRecordPayloadV1, type RecordPayloadV1 } from "../../src/record-payload-v1";
import { assertAuthorityAttachments, AttachmentAuthorityUnavailable } from "../../src/server/postgres-authority-attachments";
import type { RecordProductPostgresExecutor, RecordProductPostgresRow, RecordProductPostgresScalar } from "../../src/server/product-postgres";

const leaf = "00000000-0000-4000-8000-000000000001";
const memory = {
  sourceKind: "memory", logicalObjectRef: "memory:00000000-0000-4000-8000-000000000002",
  terminalAuthorityLeafHandle: leaf, observedRevision: "4", observedContentFingerprint: "digest",
};
const payload: RecordPayloadV1 = {
  formatVersion: 1, posture: "derived", observedContentFingerprint: "digest",
  statement: "test", sourceOwnedKind: null, observedLogicalObjectRef: null, observedRevision: null,
  producer: {producerRef: "organizer", policyVersion: "1"}, anchors: [], childRecordIds: [],
  sourceDependencies: [], modelExposureDependencies: [{...memory, kind: "source"}],
  terminalAuthorityLeafHandles: [leaf],
};

function fixture(options: {
  unmarked?: boolean; attached?: boolean; dependency?: "waiting" | "current" | "unavailable";
  rollups?: readonly RecordProductPostgresRow[];
  disabledOwner?: boolean; messageAllowed?: boolean; ordinary?: RecordPayloadV1;
} = {}) {
  const bytes = encodeRecordPayloadV1(options.ordinary ?? payload);
  const queries: string[] = [];
  const tx: RecordProductPostgresExecutor = {
    query<Row extends RecordProductPostgresRow>(sql: string, parameters?: readonly RecordProductPostgresScalar[]) {
      queries.push(sql);
      let rows: RecordProductPostgresRow[];
      if (sql.includes("reflection_authority_cutoffs")) {
        expect(sql).toContain("reflection_has_disabled_session_owner");
        rows = [{terminal_leaf_handle: leaf, requires_attachment_check: !options.unmarked,
          disabled_owner: !!options.disabledOwner}];
      } else if (sql.includes("plaintext_payload_bytes")) rows = [{plaintext_payload_bytes: bytes}];
      else if (sql.includes("FROM room_event_rollups")) {
        expect(sql).toContain("e.crypto_object_id IS NULL");
        expect(sql).toContain("r.namespace_id=$3::uuid");
        expect(sql).toContain("FOR SHARE OF e");
        const ids = parameters?.[0] as string[];
        rows = (options.rollups ?? []).filter(row => ids.includes(row["id"] as string));
      } else if (sql.includes("JOIN session_messages")) {
        expect(parameters).toEqual([["message:42"], [leaf]]);
        expect(sql).toContain("u.id = s.owner_id AND u.disabled_at IS NULL");
        expect(sql).toContain("r.namespace_id::text = q.leaf");
        expect(sql).toContain("FOR SHARE OF m, s, u");
        rows = options.messageAllowed ? [{ordinal: 1}] : [];
      } else if (sql.includes("JOIN memory_namespaces")) {
        expect(parameters).toEqual([[memory.logicalObjectRef], [leaf], ["4"]]);
        expect(sql).toContain("e.namespace_id::text = q.leaf");
        expect(sql).toContain("FOR SHARE OF m, e");
        rows = options.attached ? [{ordinal: 1}] : [];
      } else if (sql.includes("FROM reflection_records r")) {
        expect(parameters).toEqual([["child"], null]);
        expect(sql).toContain("reflection_authority_is_fresh");
        rows = [{record_id: "child", processing_generation: 3, retired: true, handles: [leaf],
          ready: options.dependency === "current", pending: options.dependency === "waiting"}];
      } else throw new Error("Unexpected attachment check");
      return Promise.resolve(rows as Row[]);
    },
  };
  return {tx, queries, bytes};
}

describe("authority repair after Memory attachment changes", () => {
  test("a denied attachment identifies only the missing edge and keeps it out of error serialization", async () => {
    const {tx} = fixture();
    const error = await assertAuthorityAttachments(tx, "record", 1, payload).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AttachmentAuthorityUnavailable);
    expect((error as AttachmentAuthorityUnavailable).missingEdge).toEqual({
      memoryId: memory.logicalObjectRef.slice(7), namespaceId: leaf, revision: "4",
    });
    expect(JSON.stringify(error)).not.toContain(leaf);
  });

  test("checks inherited inputs without a session owner lookup in an unaffected Room", async () => {
    const ordinary = {...payload, childRecordIds: ["child"], modelExposureDependencies: [],
      sourceDependencies: [{...memory, sourceKind: "message", logicalObjectRef: "message:42", authorityBearing: true}]};
    const {tx, queries} = fixture({ordinary, dependency: "current"});
    await assertAuthorityAttachments(tx, "record", 1, "ordinary");
    expect(queries.some(q => q.includes("JOIN session_messages"))).toBe(false);
    expect(queries.some(q => q.includes("FROM reflection_records r"))).toBe(true);
  });

  test("a missing pre-upgrade edge cannot pass a first projection on an unmarked leaf", async () => {
    await rejects(assertAuthorityAttachments(fixture({unmarked: true}).tx, "record", 1, "ordinary"), AttachmentAuthorityUnavailable);
    await rejects(assertAuthorityAttachments(fixture({unmarked: true}).tx, "record", 1, payload), AttachmentAuthorityUnavailable);
  });

  test("checks direct and exposure-only messages against the session owner even for native Journals", async () => {
    const message = {...memory, logicalObjectRef: "message:42", sourceKind: "message"};
    for (const ordinary of [
      {...payload, modelExposureDependencies: [], sourceDependencies: [{...message, authorityBearing: true}]},
      {...payload, modelExposureDependencies: [{...message, kind: "source" as const}]},
    ]) {
      const options = {disabledOwner: true, unmarked: true, ordinary};
      const {tx, bytes} = fixture(options);
      await rejects(assertAuthorityAttachments(tx, "record", 1, "ordinary"), AttachmentAuthorityUnavailable);
      expect(bytes.every(byte => byte === 0)).toBe(true);
      const protectedCheck = fixture(options);
      await rejects(assertAuthorityAttachments(protectedCheck.tx, "record", 1, ordinary), AttachmentAuthorityUnavailable);
      expect(protectedCheck.queries.some(q => q.includes("plaintext_payload_bytes"))).toBe(false);
      await assertAuthorityAttachments(fixture({...options, messageAllowed: true}).tx, "record", 1, ordinary);
    }
  });

  test("unprojected legacy ancestors cannot bypass an unavailable child on an unmarked leaf", async () => {
    const {tx} = fixture({unmarked: true, dependency: "unavailable"});
    await rejects(assertAuthorityAttachments(tx, "record", 1, {
      ...payload, childRecordIds: ["child"], modelExposureDependencies: [],
    }), AttachmentAuthorityUnavailable);
  });

  test("a message-dependent ancestor waits for its own input even without a Memory cutoff", async () => {
    const record = {...payload, childRecordIds: ["child"], modelExposureDependencies: []};
    for (const dependency of ["waiting", "unavailable"] as const) {
      const {tx} = fixture({disabledOwner: true, unmarked: true, dependency});
      const result = await assertAuthorityAttachments(tx, "record", 1, record).catch((e: unknown) => e);
      expect(result).toBeInstanceOf(AttachmentAuthorityUnavailable);
      expect(result instanceof AttachmentAuthorityUnavailable && result.waitingForDependency).toBe(dependency === "waiting");
    }
  });

  test("rejects an exposure-only detached source and clears the ordinary payload", async () => {
    const {tx, bytes} = fixture();
    await rejects(assertAuthorityAttachments(tx, "record", 1, "ordinary"), AttachmentAuthorityUnavailable);
    expect(bytes.every(byte => byte === 0)).toBe(true);
    await assertAuthorityAttachments(fixture({attached: true}).tx, "record", 1, "ordinary");
  });

  test("uses only the scoped protected evidence and verifies the original attachment", async () => {
    const {tx, queries} = fixture();
    const direct = {...payload, modelExposureDependencies: [], sourceDependencies: [{...memory, authorityBearing: true}]};
    await rejects(assertAuthorityAttachments(tx, "record", 1, direct), AttachmentAuthorityUnavailable);
    expect(queries.some(query => query.includes("plaintext_payload_bytes"))).toBe(false);
    await assertAuthorityAttachments(fixture({attached: true}).tx, "record", 1, direct);
  });

  test("waits for a shared child, checks the exact retirement generation and holds missing authority", async () => {
    const inherited = (observedProcessingGeneration: number): RecordPayloadV1 => ({
      ...payload, childRecordIds: ["child"], modelExposureDependencies: [{kind: "record", recordId: "child",
        observedProcessingGeneration, terminalAuthorityLeafHandles: [leaf]}],
    });
    for (const dependency of ["waiting", "unavailable"] as const) {
      const error = await assertAuthorityAttachments(fixture({dependency}).tx, "record", 1, inherited(2)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AttachmentAuthorityUnavailable);
      expect(error instanceof AttachmentAuthorityUnavailable && error.waitingForDependency).toBe(dependency === "waiting");
    }
    const {tx} = fixture({dependency: "current"});
    await assertAuthorityAttachments(tx, "record", 1, inherited(2));
    await rejects(assertAuthorityAttachments(tx, "record", 1, inherited(1)), AttachmentAuthorityUnavailable);
  });
});

test("reconciliation checks nested rollup inputs regardless of disabled session owners", async () => {
  const room = "00000000-0000-4000-8000-000000000004";
  const rollups: RecordProductPostgresRow[] = [];
  const compact = (id: string, deps: Parameters<typeof stenographerJournalRollupObservationFingerprint>[0]["modelExposureDependencies"]) => {
    rollups.push({id, inputs: JSON.stringify(deps), through: 3, version: "1", content: "history"});
    return {kind: "source" as const, sourceKind: "journal_rollup", logicalSourceRef: "journal-rollup:" + id,
      terminalAuthorityLeafHandle: leaf, observedRevision: "through:3:version:1",
      observedContentFingerprint: stenographerJournalRollupObservationFingerprint({
        rollupId: id, throughEventSequence: 3, content: "history", compactorVersion: "1", modelExposureDependencies: deps!,
      })};
  };
  const first = compact("00000000-0000-4000-8000-000000000006", [
    {kind: "record", recordRef: "child", observedProcessingGeneration: 2, terminalAuthorityLeafHandles: [leaf]},
    {kind: "source", sourceKind: "message", logicalSourceRef: "message:42", terminalAuthorityLeafHandle: leaf,
      observedRevision: "0", observedContentFingerprint: "old"},
  ]);
  const latest = compact("00000000-0000-4000-8000-000000000007", [first]);
  const {logicalSourceRef, ...observation} = latest;
  const ordinary: RecordPayloadV1 = {...payload, anchors: [{kind: "room", role: "origin", anchorRef: room}],
    modelExposureDependencies: [{...observation, logicalObjectRef: logicalSourceRef}]};
  const options = {disabledOwner: true, ordinary, rollups, messageAllowed: true, dependency: "current" as const};
  const run = (overrides: Partial<Parameters<typeof fixture>[0]>) =>
    assertAuthorityAttachments(fixture({...options, ...overrides}).tx, "record", 2, "ordinary");
  await run({disabledOwner: false, messageAllowed: false});
  await rejects(run({disabledOwner: false, dependency: "unavailable"}), AttachmentAuthorityUnavailable);
  await rejects(run({messageAllowed: false}), AttachmentAuthorityUnavailable);
  await rejects(run({dependency: "unavailable"}), AttachmentAuthorityUnavailable);
  await rejects(run({dependency: "waiting"}), (error: unknown) =>
    error instanceof AttachmentAuthorityUnavailable && error.waitingForDependency);
  await rejects(run({rollups: [rollups[1]!]}), AttachmentAuthorityUnavailable);
  await rejects(run({rollups: [{...rollups[0], content: "changed"}, rollups[1]!]}), AttachmentAuthorityUnavailable);
  await run({});
  const protectedCheck = fixture(options);
  await rejects(assertAuthorityAttachments(protectedCheck.tx, "record", 2, ordinary), AttachmentAuthorityUnavailable);
  expect(protectedCheck.queries.some(q => q.includes("room_event_rollups"))).toBe(false);

  const wide = compact("00000000-0000-4000-8000-000000000008",
    Array.from({length: REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum}, (_, i) => ({
      ...first, logicalSourceRef: "journal-rollup:00000000-0000-4000-8001-" + String(i).padStart(12, "0"),
    })));
  const {logicalSourceRef: wideRef, ...wideObservation} = wide;
  await rejects(run({ordinary: {...ordinary,
    modelExposureDependencies: [{...wideObservation, logicalObjectRef: wideRef}]}}), AttachmentAuthorityUnavailable);
});
