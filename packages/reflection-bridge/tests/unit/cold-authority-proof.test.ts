import { expect, test } from "bun:test";
import type { EffectiveAudienceAlternative } from "@nautilo/reflection/authority";
import { advanceColdAuthorityProof, type ColdProofCells, type ColdProofObservation, type ColdProofServices } from "../../src/server/cold-authority-proof";

const audience = { humanRefs: ["human"], includesPublicBoundary: false };
const access = { accessNamespaceId: "access", accessRoomId: "accessroom", humanRefs: ["human"] };
function node(ref: string, overrides: Partial<ColdProofObservation> = {}): ColdProofObservation {
  return { recordRef: ref, generation: 1, lifecycle: "current", declared: ["leaf"], direct: ["leaf"], children: [], sources: [],
    exposures: [], successor: null, invocation: audience, rooms: [], historical: null,
    stamp: ref, immutableStamp: ref, ...overrides };
}
const expose = (recordRef: string, generation = 1) => ({ kind: "record" as const, recordRef,
  observedProcessingGeneration: generation, terminalAuthorityLeafHandles: ["leaf"] });

function fixture(nodes: ColdProofObservation[]) {
  const graph = new Map(nodes.map(n => [n.recordRef, n]));
  const saved = new Map<string, string>();
  const opened = new Map<string, number>();
  const installed = new Map<string, readonly string[]>();
  let leafAudience: EffectiveAudienceAlternative = audience;
  const source = (handle = "leaf") => ({ handle, stamp: JSON.stringify(leafAudience), audience: leafAudience });
  const cells: ColdProofCells = {
    async get<T>(kind: Parameters<ColdProofCells["get"]>[0], key: string) {
      const row = saved.get(JSON.stringify([kind, key]));
      return row === undefined ? null : JSON.parse(row) as T;
    },
    async set(kind, key, value) { saved.set(JSON.stringify([kind, key]), JSON.stringify(value)); },
    async accessVisible() { return false; },
    async observe(ref) {
      opened.set(ref, (opened.get(ref) ?? 0) + 1);
      return structuredClone(graph.get(ref) ?? null);
    },
    async source() { return null; },
    async leaf(handle) { return source(handle); },
    async install(input) {
      for (const [key, value] of saved) {
        const [kind, ref] = JSON.parse(key) as [string, string];
        if (kind === "observation" && graph.get(ref)?.stamp !== (JSON.parse(value) as { stamp: string }).stamp) return "changed";
        if (kind === "leaf" && (JSON.parse(value) as { stamp: string }).stamp !== source().stamp) return "changed";
      }
      installed.set(input.recordRef, input.handles);
      const n = graph.get(input.recordRef)!;
      graph.set(n.recordRef, { ...n, stamp: n.stamp + "-installed",
        historical: { state: "current", handles: input.handles, alternatives: [input.audience] } });
      return "installed";
    },
  };
  const services: ColdProofServices = {
    materialize: async () => access,
  };
  const poll = (budget = 256) => advanceColdAuthorityProof("root", cells, services, budget);
  const finish = async (budget = 256) => {
    for (let i = 0; i < nodes.length * 8 + 30; i++) {
      const result = await poll(budget);
      if (result !== "progress") return result;
    }
    throw new Error("Cold proof did not converge");
  };
  return { poll, finish, graph, opened, installed, revoke: () => { leafAudience = { ...audience, humanRefs: [] }; } };
}
for (const total of [255, 256, 257, 300]) {
  test(`cold proof resumes ${total} distinct records without reopening completed nodes`, async () => {
    const leaves = Array.from({ length: total - 1 }, (_, i) => node(String(i)));
    const root = node("root", { children: leaves.map(l => l.recordRef), direct: [] });
    const f = fixture([root, ...leaves]);
    expect(await f.poll()).toBe("progress");
    expect(f.installed.size).toBe(0);
    expect(await f.finish()).toBe("installed");
    expect(f.installed.get("root")).toEqual(["leaf"]);
    expect([...f.opened.values()].reduce((a,b) => a + b, 0)).toBe(total);
  });
}
test("shared subgraphs are read once and cycles and contradictory shared coordinates fail closed", async () => {
  for (const variant of ["valid", "cycle", "contradiction"]) {
    const base = node("base", { children: variant === "cycle" ? ["root"] : [] });
    const f = fixture([node("root", { children: ["a", "b"] }), node("a", { children: ["base"] }),
      node("b", { exposures: [expose("base", variant === "contradiction" ? 2 : 1)] }), base]);
    expect(await f.finish(1)).toBe(variant === "valid" ? "installed" : "unavailable");
    expect(f.installed.size).toBe(variant === "valid" ? 1 : 0);
    expect(f.opened.get("base")).toBe(1);
  }
});
test("final authorized leaves equal a reference traversal with shared structural and model-exposure inputs", async () => {
  const input = [
    node("root", { direct:["d"], declared:["a","b","c","d"], children:["left","right"] }),
    node("left", { direct:["b"], declared:["a","b"], children:["shared"] }),
    node("right", { direct:["c"], declared:["a","c"], exposures:[{...expose("shared"),terminalAuthorityLeafHandles:["a"]}] }),
    node("shared", {direct:["a"],declared:["a"]}),
  ];
  const graph = new Map(input.map(n => [n.recordRef,n]));
  const reference = (ref: string): Set<string> => {
    const n = graph.get(ref)!;
    return new Set([...n.direct, ...[...n.children, ...n.exposures.map(x => x.recordRef)].flatMap(child => [...reference(child)])]);
  };
  const f = fixture(input);
  expect(await f.finish(2)).toBe("installed");
  expect(new Set(f.installed.get("root"))).toEqual(reference("root"));
  expect(f.opened.get("shared")).toBe(1);
});
test("cold historical proof preserves original leaves through 238 current and 31 retired records", async () => {
  const retired = Array.from({length:31}, (_, i) => node(`retired-${i}`, { lifecycle: "superseded",
    generation: 2, successor: { predecessorRecordRef: `retired-${i}`, successorRecordRef: "root", relation: "supersedes" } }));
  const current = Array.from({length:237}, (_, i) => node(`current-${i}`, {
    // Repeated current/retired checks model shared historical observations.
    exposures: Array.from({length: i < 32 ? 5 : 4}, (_, k) => expose(retired[(i + k) % 31]!.recordRef)),
  }));
  const f = fixture([node("root", { children: current.map(n => n.recordRef), direct: [] }), ...current, ...retired]);
  expect(current.reduce((n,c) => n + c.exposures.length,0)).toBe(980);
  expect(await f.finish(32)).toBe("installed");
  expect(f.installed.size).toBe(32);
  expect(f.installed.get("root")).toEqual(["leaf"]);
  expect([...f.opened.values()].reduce((a,b) => a+b,0)).toBe(238 + 2 * 31);
});
test("a current historical projection cannot conceal missing original source evidence", async () => {
  const historical = node("old", { lifecycle: "superseded", generation: 2,
    historical: { state:"current", handles:["leaf"], alternatives:[audience] },
    successor: { predecessorRecordRef:"old", successorRecordRef:"root", relation:"supersedes" },
    sources: [{sourceKind:"message", logicalSourceRef:"message:10", terminalAuthorityLeafHandle:"leaf", observedRevision:"0"}],
  });
  const f = fixture([node("root", { exposures:[expose("old")] }), historical]);
  expect(await f.finish()).toBe("unavailable");
  expect(f.installed.size).toBe(0);
});
test("final installation rejects a changed source or record before any partial proof escapes", async () => {
  for (const change of ["access", "record"]) {
    const f = fixture([node("root")]);
    expect(await f.poll()).toBe("progress");
    if (change === "record") f.graph.set("root", node("root", { stamp: "changed" }));
    else f.revoke();
    expect(await f.finish()).toBe("changed");
    expect(f.installed.size).toBe(0);
  }
});

test("stored cells seal exactly 256 KiB and split the next byte with tamper-checked reassembly", async () => {
  const { createHmacAuthorityProjectionCheckpointPort } = await import("../../src/server/authority-commitment");
  const { sealColdProofCell, openColdProofCell } = await import("../../src/server/cold-proof-cell-codec");
  const codec = createHmacAuthorityProjectionCheckpointPort(new Uint8Array(32).fill(19));
  const limit = 256 * 1024;
  const binding = "b".repeat(64);
  const size = limit - 29 - Buffer.byteLength(JSON.stringify([binding, "value", ""]));
  for (const extra of [-1, 0, 1, limit * 2]) {
    const value = "x".repeat(size + extra);
    const sealed = sealColdProofCell(codec, binding, value);
    if (extra <= 0) expect(sealed.head.byteLength).toBe(limit + extra);
    else expect(sealed.chunks.length).toBeGreaterThan(1);
    expect([sealed.head,...sealed.chunks].every(v => v.byteLength <= limit)).toBe(true);
    expect(await openColdProofCell(codec, binding, sealed.head, async i => sealed.chunks[i]!)).toBe(value);
    if (extra > 0) {
      expect(await openColdProofCell(codec, binding, sealed.head, async i => sealed.chunks[(i+1)%sealed.chunks.length]!).then(() => false, () => true)).toBe(true);
      expect(await openColdProofCell(codec, "other", sealed.head, async i => sealed.chunks[i]!).then(() => false, () => true)).toBe(true);
    }
  }
});
