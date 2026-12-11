import { expect, test } from "bun:test";
import { JournalProofGraph, type JournalProofNode } from "../../src/server/journal-proof-graph";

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

test("an oversized active proof waits on the same missing input and cannot lend partial coverage", () => {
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
