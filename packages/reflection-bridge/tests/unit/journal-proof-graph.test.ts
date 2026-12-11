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
