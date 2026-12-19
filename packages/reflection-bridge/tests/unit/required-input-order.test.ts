import { describe, expect, test } from "bun:test";
import { orderRequiredInputs } from "../../src/server/required-input-order";

describe("required proof inputs", () => {
  test("releases a diamond once, preserving distinct historical and generation obligations", () => {
    const graph = new Map([
      ["root", ["B", "C", "B"]],
      ["B", ["A:1:historical", "A:2:current", "A:2:current"]],
      ["C", ["A:2:current"]],
      ["A:1:historical", []],
      ["A:2:current", []],
    ]);
    const result = orderRequiredInputs(graph);
    expect(result.waves).toEqual([["A:1:historical", "A:2:current"], ["B", "C"], ["root"]]);
    expect([...result.dependents.get("A:2:current")!]).toEqual(["B", "C"]);
    expect(result.cycles.size + result.missing.size).toBe(0);
  });

  test("distinguishes SCC members from missing inputs and downstream waiters", () => {
    const result = orderRequiredInputs(new Map([
      ["a", ["b", "self"]], ["b", ["a"]], ["self", ["self"]],
      ["downstream", ["b"]], ["other", ["downstream", "not-indexed"]],
      ["missing-only", ["not-indexed"]], ["ready", []], ["clean", ["ready"]],
    ]));
    expect(result.waves).toEqual([["ready"], ["clean"]]);
    expect([...result.cycles].sort()).toEqual(["a", "b", "self"]);
    expect([...result.waitingOnCycle].sort()).toEqual(["downstream", "other"]);
    expect([...result.missing]).toEqual(["not-indexed"]);
    expect([...result.waitingOnMissing].sort()).toEqual(["missing-only", "other"]);
  });

  test.each([10, 100, 500, 1134, 2048])("agrees with independent depth calculation for a seeded DAG of %i nodes", size => {
    let seed = 0x13579;
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const graph = new Map<number, Iterable<number>>();
    const expected: number[] = [];
    let edgeVisits = 0;
    let edges = 0;
    for (let key = 0; key < size; key++) {
      const adjacent = Array.from({ length: key ? random() % 12 : 0 }, () => random() % key);
      expected.push(1 + Math.max(-1, ...adjacent.map(child => expected[child]!)));
      edges += adjacent.length;
      graph.set(key, {
        *[Symbol.iterator]() {
          for (const input of adjacent) {
            edgeVisits++;
            yield input;
          }
        },
      });
    }
    const { waves } = orderRequiredInputs(graph);
    const actual: number[] = [];
    waves.forEach((wave, index) => wave.forEach(key => { actual[key] = index; }));
    expect(actual).toEqual(expected);
    expect(edgeVisits).toBe(edges);
    expect(waves.flat()).toHaveLength(size);
  });

  test("does not use the JavaScript call stack to diagnose long residual chains", () => {
    const graph = new Map<number, number[]>();
    for (let key = 0; key < 20_000; key++) graph.set(key, [key + 1]);
    graph.set(20_000, [20_000]);
    const result = orderRequiredInputs(graph);
    expect([...result.cycles]).toEqual([20_000]);
    expect(result.waitingOnCycle.size).toBe(20_000);
  });
});
