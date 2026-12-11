import { rejects } from "node:assert/strict";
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

function fixture(options: { unmarked?: boolean; attached?: boolean; dependency?: "waiting" | "current" | "unavailable" } = {}) {
  const bytes = encodeRecordPayloadV1(payload);
  const queries: string[] = [];
  const tx: RecordProductPostgresExecutor = {
    query<Row extends RecordProductPostgresRow>(sql: string, parameters?: readonly RecordProductPostgresScalar[]) {
      queries.push(sql);
      let rows: RecordProductPostgresRow[];
      if (sql.includes("requires_attachment_check")) {
        rows = [{terminal_leaf_handle: leaf, requires_attachment_check: !options.unmarked}];
      } else if (sql.includes("plaintext_payload_bytes")) rows = [{plaintext_payload_bytes: bytes}];
      else if (sql.includes("JOIN memory_namespaces")) {
        expect(parameters).toEqual([[memory.logicalObjectRef], [leaf], ["4"]]);
        expect(sql).toContain("e.namespace_id::text = q.leaf");
        expect(sql).toContain("FOR SHARE OF m, e");
        rows = options.attached ? [{ordinal: 1}] : [];
      } else if (sql.includes("FROM reflection_records r")) {
        expect(parameters).toEqual([["child"]]);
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
  test("leaves ordinary payloads closed on unrelated mutations", async () => {
    const {tx, queries} = fixture({unmarked: true});
    await assertAuthorityAttachments(tx, "record", 1, "ordinary");
    expect(queries).toHaveLength(1);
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
