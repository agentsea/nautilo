import { expect, test } from "bun:test";
import { JournalProofGraph, type JournalProofNode } from "../../src/server/journal-proof-graph";
import { PostgresJournalProof } from "../../src/server/postgres-journal-proof";
import { buildStenographerRecordPublication } from "../../src/server/stenographer-record-publication";
import { encodeDurableRecordEnvelope } from "../../src/server/record-mapping";
import { verifyRecordProductPostgresHandle, type RecordProductPostgresRow, type RecordProductPostgresScalar } from "../../src/server/product-postgres";

const node = (ref: string, inputs: string[], overrides?: Partial<JournalProofNode>): JournalProofNode => ({
  ref, generation: 1, lifecycle: "current", sources: [], inputs,
  generations: Uint32Array.from(inputs, () => 1), immutableStamp: ref, ...overrides,
});

test("a new parent checks only its direct neighbors and retains all legacy content guards", () => {
  const graph = new JournalProofGraph(1024);
  for (const entry of [node("a", []), node("b", ["a"]), node("c", ["a"]), node("d", ["b", "c"])]) {
    expect(graph.add(entry)).toBe(true);
  }
  expect(graph.plan("d", 1)).toMatchObject({ status: "complete", checks: 4 });
  graph.add(node("unrelated", []));
  graph.add(node("e", ["d", "b"]));
  const warm = graph.plan("e", 1);
  expect(warm.status).toBe("complete");
  if (warm.status !== "complete") throw new Error("missing complete proof");
  expect(warm.required.map(n => n.ref)).toEqual(["a", "b", "c", "d", "e"]);
  expect(warm.checks).toBe(2);
  expect(graph.plan("e", 1)).toMatchObject({ status: "complete", checks: 0 });
  expect(graph.add(node("a", [], { immutableStamp: "changed" }))).toBe(false);
});

test("missing pages, cycles, wrong generations and memory pressure never imply readiness", () => {
  const graph = new JournalProofGraph(4096);
  graph.add(node("a", ["b", "c"]));
  expect(graph.plan("a", 1)).toEqual({ status: "missing", missing: ["b"] });
  graph.add(node("b", ["a"]));
  graph.add(node("c", []));
  expect(graph.plan("a", 1).status).toBe("invalid");
  expect(graph.plan("c", 1).status).toBe("complete");
  for (const [generation, lifecycle, status] of [[1, "superseded", "invalid"], [2, "resolved", "complete"],
    [3, "resolved", "invalid"], [2, "current", "invalid"]] as const) {
    const history = new JournalProofGraph(4096);
    history.add(node("input", [], { lifecycle, generation }));
    history.add(node("consumer", ["input"]));
    expect(history.plan("consumer", 1).status).toBe(status);
  }
  expect(new JournalProofGraph(1).add(node("a", []))).toBe(false);
});

test("overlapping dense journals verify each edge once across independently requested roots", () => {
  for (const size of [10, 100, 255, 256, 257, 500, 511, 512, 513, 1134, 1300]) {
    const graph = new JournalProofGraph(16 * 1024 * 1024);
    let edges = 0;
    let checks = 0;
    const earlier: string[] = [];
    for (let index = 0; index < size; index++) {
      const inputs = earlier.slice(-350);
      const ref = String(index);
      expect(graph.add(node(ref, inputs))).toBe(true);
      edges += inputs.length;
      earlier.push(ref);
      if (index % 32 !== 0 && index !== size - 1) continue;
      const result = graph.plan(ref, 256);
      if (result.status !== "complete") throw new Error("dense graph did not settle");
      checks += result.checks;
      expect(result.required.length).toBe(index + 1);
    }
    expect(checks).toBe(edges);
  }
});

test("an unrelated full cache can admit a valid proof without forgetting a required ancestor", () => {
  const graph = new JournalProofGraph(256);
  const owner = node("owner", ["first", "second"]);
  expect(graph.add(owner)).toBe(true);
  expect(graph.add(node("first", []))).toBe(true);
  expect(graph.add(node("elsewhere", [], { immutableStamp: "X".repeat(155) }))).toBe(true);
  const fresh = graph.include(owner.ref, node("second", ["first"]));
  expect(fresh.status).toBe("added");
  expect(fresh.graph).not.toBe(graph);
  expect(fresh.graph.get("elsewhere")).toBeUndefined();
  expect(graph.get("elsewhere")).toBeDefined();
  expect(fresh.graph.inputs("owner")).toEqual(["first", "second"]);
  expect(fresh.graph.plan(owner.ref, 1)).toMatchObject({ status: "complete", checks: 3 });
  expect(fresh.graph.include(owner.ref, node("first", [], { immutableStamp: "different" })).status).toBe("stale");
});

test("sparse chains discard quadratic coverage before refusing exact coordinates", () => {
  const graph = new JournalProofGraph(32 * 1024);
  // 1,000 closure masks alone would cost 125,000 bytes. The chain fits
  // without them, including shared edges and an unrelated cached leaf.
  expect(graph.add(node("elsewhere", []))).toBe(true);
  for (let i = 0; i < 1_000; i++) {
    expect(graph.add(node(String(i), i ? [String(i - 1)] : []))).toBe(true);
    if (i === 50) expect(graph.plan(String(i), 1)).toMatchObject({ status: "complete", checks: 50 });
  }
  expect(graph.add(node("owner", ["999", "900"]))).toBe(true);
  const proof = graph.plan("owner", 1);
  if (proof.status !== "complete") throw new Error("sparse proof did not complete");
  expect(proof.checks).toBe(1001);
  expect(proof.required).toHaveLength(1001);
  expect(proof.required.some(input => input.ref === "elsewhere")).toBe(false);
  expect(graph.add(node("stale", ["owner"], { generations: Uint32Array.of(2) }))).toBe(true);
  expect(graph.plan("stale", 1).status).toBe("invalid");
  expect(graph.add(node("loop", ["loop"]))).toBe(true);
  expect(graph.plan("loop", 1).status).toBe("invalid");
});

test("an oversized active proof reports capacity and cannot lend partial coverage", () => {
  let graph = new JournalProofGraph(128);
  const owner = node("owner", ["a"]);
  expect(graph.add(owner)).toBe(true);
  expect(graph.add(node("a", ["b"]))).toBe(true);
  const oversized = node("b", [], { immutableStamp: "x".repeat(90) });
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = graph.include(owner.ref, oversized);
    expect(result.status).toBe("capacity");
    expect(result.graph).toBe(graph);
    expect(graph.plan(owner.ref, 1)).toEqual({ status: "missing", missing: ["b"] });
  }
  // Another job can still reclaim this cache even if the oversized one cannot fit.
  const other = node("other", ["child"], { immutableStamp: "x".repeat(50) });
  const admitted = graph.include(other.ref, other);
  expect(admitted.status).toBe("added");
  graph = admitted.graph;
  expect(graph.add(node("child", []))).toBe(true);
  expect(graph.plan(other.ref, 1)).toMatchObject({ status: "complete", checks: 1 });
});

test("native verification returns a capacity hold before installing anything when the active inputs cannot fit", async () => {
  const room = crypto.randomUUID();
  const leaf = crypto.randomUUID();
  const human = crypto.randomUUID();
  const child = crypto.randomUUID();
  const journal = (eventId: string) => buildStenographerRecordPublication({
    eventId, roomId: room, namespaceId: leaf, kind: "decision", statement: "Synthetic history",
    sources: [{ messageId: 1, editRevision: 0, observedContentFingerprint: "digest" }],
    sourceBatchId: crypto.randomUUID(), batchLocalOrdinal: 0, extractorVersion: "test", rebuildGeneration: 0,
    transition: { operation: "append" }, publicationBindingRef: `journal:namespace:${leaf}:ordinary:v1`,
    modelExposureDependencies: eventId === child ? [] : [
      { kind: "record", recordRef: child, observedProcessingGeneration: 1, terminalAuthorityLeafHandles: [leaf] },
    ],
  }).record;
  const record = journal(crypto.randomUUID());
  const tx = await verifyRecordProductPostgresHandle({
    query<Row extends RecordProductPostgresRow>(sql: string, params?: readonly RecordProductPostgresScalar[]) {
      let rows: RecordProductPostgresRow[];
      if (sql.includes("current_user")) rows = [{current_role: "nautilo", session_role: "nautilo"}];
      else if (sql.includes("wanted(id)")) {
        const id = (params?.[0] as string[])[0]!;
        rows = [{ id, stamp: id, kind: "decision", status: "active", sources: [1], extractor: "test",
          generation: 1, lifecycle: "current", producer: "test", access: null,
          body: encodeDurableRecordEnvelope(id === child ? journal(child) : record) }];
      } else if (sql.includes('from "rooms"')) rows = [{ id: room, namespace_id: leaf, kind: "private",
        available: true, human_actor_ids: [human], effective: [human], archived_at: null, namespace_access_revision: 1 }];
      else if (sql.includes('from "users"')) rows = [{ id: human }];
      else throw new Error("unexpected work after reaching capacity");
      return Promise.resolve(rows as Row[]);
    },
    transaction: () => { throw new Error("unexpected installation"); },
  });
  const proof = new PostgresJournalProof(400);
  const result = await proof.advance(tx, {record, room, invocation: { humanRefs: [human], includesPublicBoundary: false }},
    { selectedRepresentation: "ordinary", migrationGeneration: 1 }, {} as never);
  expect(result).toBe("capacity");
  expect(proof.diagnostics).toMatchObject({ bodies: 1, capacityHolds: 1, installAttempts: 0 });
});

test("dense UUID edges fit as compact indexes while retaining each exact generation", () => {
  const graph = new JournalProofGraph(1024 * 1024);
  const refs = Array.from({ length: 500 }, (_, index) => "00000000-0000-4000-8000-" + String(index).padStart(12, "0"));
  let checks = 0;
  for (let index = refs.length - 1; index >= 0; index--) {
    const inputs = refs.slice(Math.max(0, index - 200), index);
    checks += inputs.length;
    expect(graph.add(node(refs[index]!, inputs))).toBe(true);
  }
  const root = refs.at(-1)!;
  expect(graph.plan(root, 256)).toMatchObject({ status: "complete", checks });
  expect(graph.inputs(root)).toEqual(refs.slice(-201, -1));
  expect(graph.add(node("changed", [root], { generations: Uint32Array.of(2) }))).toBe(true);
  expect(graph.plan("changed", 1).status).toBe("invalid");
});

test("cold discovery resumes across narrow pages without rescanning a deep prefix", () => {
  const graph = new JournalProofGraph(1024 * 1024);
  const depth = 4096;
  for (let index = 0; index < depth; index++) {
    const ref = String(index);
    expect(graph.plan("0", 256)).toEqual({status: "missing", missing: [ref]});
    expect(graph.add(node(ref, index + 1 === depth ? [] : [String(index + 1)]))).toBe(true);
  }
  const result = graph.plan("0", 256);
  if (result.status !== "complete") throw new Error("incomplete chain");
  expect(result.required.length).toBe(depth);
  expect(result.checks).toBe(depth - 1);
  expect(graph.discoveryVisits).toBe(depth * 2);
});

test("partial pages and interleaved roots cannot forget outstanding inputs", () => {
  const graph = new JournalProofGraph(4096);
  graph.add(node("owner", ["a", "b", "c"]));
  expect(graph.plan("owner", 2)).toEqual({status: "missing", missing: ["a", "b"]});
  graph.add(node("b", ["d"]));
  expect(graph.plan("owner", 2)).toEqual({status: "missing", missing: ["a", "c"]});
  expect(graph.plan("b", 2)).toEqual({status: "missing", missing: ["d"]});
  graph.add(node("a", []));
  graph.add(node("c", ["d"]));
  expect(graph.plan("owner", 2)).toEqual({status: "missing", missing: ["d"]});
  graph.add(node("d", ["owner"]));
  expect(graph.plan("owner", 2)).toEqual({status: "invalid"});
});
