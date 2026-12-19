import { expect, test } from "bun:test";
import { DurableRecordSemanticReadiness } from "../../src/server/durable-semantic-readiness";
import type { ColdProofStore } from "../../src/server/cold-authority-proof";
import type { DurableSleepClaim } from "@nautilo/reflection/durable";
import type { EffectiveAudienceAlternative } from "@nautilo/reflection/authority";
import { advanceColdAuthorityProof, type ColdProofCells, type ColdProofObservation, type ColdProofServices } from "../../src/server/cold-authority-proof";
import { readColdProofSources, readColdRollup } from "../../src/server/postgres-cold-proof-sources";
import { stenographerJournalRollupObservationFingerprint } from "../../src/server/postgres-ordinary-stenographer-publisher";
import type { RecordProductPostgresExecutor, RecordProductPostgresRow, RecordProductPostgresScalar } from "../../src/server/product-postgres";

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
      if (result !== "progress" && result !== "waiting") return result;
    }
    throw new Error("Cold proof did not converge");
  };
  return { poll, finish, graph, opened, installed, cells, services, revoke: () => { leafAudience = { ...audience, humanRefs: [] }; } };
}
test("only productive proof steps permit another immediate slice", async () => {
  const proof = fixture([node("root")]);
  expect(await proof.poll(0)).toBe("waiting");
  expect(await proof.poll(1)).toBe("progress");
  proof.services.materialize = async () => null;
  expect(await proof.poll()).toBe("waiting");
  expect(await proof.poll()).toBe("waiting");
  proof.services.materialize = async () => access;
  // The access Room must first become visible in a new transaction.
  expect(await proof.poll()).toBe("waiting");
  proof.cells.install = async () => "busy";
  expect(await proof.poll()).toBe("waiting");
  expect(await proof.poll()).toBe("waiting");
  expect(proof.installed.size).toBe(0);
});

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
test("dense exact proofs reuse compact coordinates across slices and still reject a stale exposure", async () => {
  async function run(compact: boolean, stale: boolean) {
    const nodes: ColdProofObservation[] = [];
    for (let i = 0; i < 64; i++) {
      nodes.push(node(String(i), { exposures: nodes.map(n => expose(n.recordRef)) }));
    }
    const root = node("root", { exposures: nodes.map(n => expose(n.recordRef)) });
    if (stale) root.exposures = [...root.exposures.slice(0, -1), expose("63", 2)];
    const proof = fixture([...nodes, root]);
    const get = proof.cells.get.bind(proof.cells);
    // Model the production transaction-local cache. A cache miss decodes
    // the complete sealed value again after the next durable checkpoint.
    const cached = new Map<string, unknown>();
    let observationBytes = 0;
    proof.cells.get = async <T>(kind: Parameters<ColdProofCells["get"]>[0], ref: string) => {
      const key = JSON.stringify([kind, ref]);
      if (cached.has(key)) return cached.get(key) as T | null;
      const value = await get<T>(kind, ref);
      if (kind === "observation" && value) observationBytes += JSON.stringify(value).length;
      cached.set(key, value);
      return value;
    };
    const set = proof.cells.set.bind(proof.cells);
    proof.cells.set = async (kind, ref, value) => {
      cached.set(JSON.stringify([kind, ref]), value);
      await set(kind, ref, value);
    };
    if (compact) proof.cells.prefetch = async coordinates => {
      for (const [kind, ref] of coordinates) await proof.cells.get(kind, ref);
    };
    for (let slice = 0; slice < 200; slice++) {
      cached.clear();
      const result = await proof.poll(32);
      if (result !== "progress" && result !== "waiting") {
        return { result, handles: proof.installed.get("root"), observationBytes, opened: [...proof.opened.values()] };
      }
    }
    throw new Error("Dense proof exceeded its slice budget");
  }
  const original = await run(false, false);
  const compact = await run(true, false);
  expect(original.result).toBe("installed");
  expect(compact.result).toBe("installed");
  expect(compact.handles).toEqual(original.handles);
  expect(compact.opened).toEqual(Array<number>(65).fill(1));
  expect(compact.observationBytes).toBeLessThan(original.observationBytes / 3);
  const changed = await run(true, true);
  expect(changed.result).toBe("unavailable");
  expect(changed.handles).toBeUndefined();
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
test.each(["healthy", "edited message", "blocked record", "stale generation", "cycle", "legacy checkpoint"] as const)(
  "cold proof checkpoints each rollup input and proves its exact Records and messages: %s", async mode => {
    const rollup = (id: string) => ({ sourceKind: "journal_rollup", logicalSourceRef: "journal-rollup:" + id,
      terminalAuthorityLeafHandle: "leaf", observedRevision: "1", observedContentFingerprint: id,
      ...(mode === "legacy checkpoint" ? {} : { originRoomId: "room" }) });
    const message = { sourceKind: "message", logicalSourceRef: "message:1", terminalAuthorityLeafHandle: "leaf" };
    const inner = rollup("inner");
    const outer = rollup("outer");
    const f = fixture([node("root", { sources: [outer] }), node("child", { sources: [message] })]);
    if (mode === "blocked record") f.graph.delete("child");
    const opened: string[] = [];
    f.cells.source = async source => {
      opened.push(source.logicalSourceRef);
      if (source.logicalSourceRef === outer.logicalSourceRef) {
        return { stamp: "outer", inputs: { sources: [inner], exposures: [] } };
      }
      if (source.logicalSourceRef === inner.logicalSourceRef) {
        return { stamp: "inner", inputs: {
          sources: mode === "cycle" ? [outer] : [{ ...message, logicalSourceRef: "message:2" }],
          exposures: [expose("child", mode === "stale generation" ? 2 : 1)],
        } };
      }
      return mode === "edited message" && source.logicalSourceRef === "message:2" ? null : "valid";
    };
    expect(await f.finish(1)).toBe(mode === "healthy" ? "installed" : mode === "legacy checkpoint" ? "changed" : "unavailable");
    expect([...f.installed.keys()]).toEqual(mode === "healthy" ? ["root"] : []);
    if (mode === "healthy") {
      expect(opened).toEqual([outer.logicalSourceRef, inner.logicalSourceRef, "message:2", "message:1"]);
      expect([...f.opened.keys()]).toEqual(["root", "child"]);
    }
  },
);
test("a rollup fingerprint alone cannot grant authority", async () => {
  const f = fixture([node("root", { sources: [{ sourceKind: "journal_rollup", logicalSourceRef: "journal-rollup:1",
    terminalAuthorityLeafHandle: "leaf", originRoomId: "room" }] })]);
  f.cells.source = async () => "valid row stamp";
  expect(await f.finish()).toBe("unavailable");
  expect(f.installed.size).toBe(0);
});
test("only an exact ordinary rollup can lend its scoped inputs to a cold proof", async () => {
  const leaf = "00000000-0000-4000-8000-000000000001";
  const room = "00000000-0000-4000-8000-000000000002";
  const id = "00000000-0000-4000-8000-000000000003";
  const record = { ...expose("hidden", 2), terminalAuthorityLeafHandles: [leaf] };
  const message = { sourceKind: "message", logicalSourceRef: "message:7", terminalAuthorityLeafHandle: leaf,
    observedRevision: "3", observedContentFingerprint: "digest" };
  const deps = [{ kind: "source" as const, ...message }, record];
  const rollup = { sourceKind: "journal_rollup", logicalSourceRef: "journal-rollup:" + id,
    terminalAuthorityLeafHandle: leaf, originRoomId: room, observedRevision: "through:1:version:v1",
    observedContentFingerprint: stenographerJournalRollupObservationFingerprint({
      rollupId: id, throughEventSequence: 1, content: "history", compactorVersion: "v1", modelExposureDependencies: deps,
    }) };
  let inputs = JSON.stringify(deps);
  const tx: RecordProductPostgresExecutor = {
    query<Row extends RecordProductPostgresRow>(sql: string, args?: readonly RecordProductPostgresScalar[]) {
      let rows: RecordProductPostgresRow[];
      if (sql.includes("FROM room_event_rollups")) {
        expect(sql).toContain("e.crypto_object_id IS NULL");
        expect(sql).toContain("FOR SHARE OF e");
        expect(args?.slice(0, 3)).toEqual([[id], room, leaf]);
        rows = [{id, inputs, through: 1, content: "history", version: "v1"}];
      } else {
        expect(args?.[1]).toBe(false);
        rows = [{ idx: 0, stamp: "tuple", revision: rollup.observedRevision, payload: null }];
      }
      return Promise.resolve(rows as Row[]);
    },
  };
  expect(await readColdRollup(tx, rollup)).toEqual({
    stamp: "tuple", inputs: { sources: [{ ...message, originRoomId: room }], exposures: [record] },
  });
  expect(await readColdProofSources(tx, [rollup], "messages")).toEqual([null]);
  expect(await readColdRollup(tx, { ...rollup, observedRevision: "stale" })).toBeNull();
  expect(await readColdRollup(tx, { ...rollup, observedContentFingerprint: "stale" })).toBeNull();
  inputs = JSON.stringify([{ ...record, terminalAuthorityLeafHandles: [room] }]);
  expect(await readColdRollup(tx, rollup)).toBeNull();
  inputs = "[]";
  expect(await readColdRollup(tx, rollup)).toBeNull();
});
test("final installation rejects a changed source or record before any partial proof escapes", async () => {
  for (const change of ["access", "record"]) {
    const f = fixture([node("root")]);
    expect(await f.poll()).toBe("waiting");
    if (change === "record") f.graph.set("root", node("root", { stamp: "changed" }));
    else f.revoke();
    expect(await f.finish()).toBe("changed");
    expect(f.installed.size).toBe(0);
  }
});

function historical(ref: string, overrides: Partial<ColdProofObservation> = {}) {
  return node(ref, {
    lifecycle: "superseded", generation: 2,
    successor: { predecessorRecordRef: ref, successorRecordRef: "successor", relation: "supersedes" },
    historical: { state: "current", handles: ["leaf"], alternatives: [audience] }, ...overrides,
  });
}

test("repeated historical scopes reuse exact exposure-only closures under one proof", async () => {
  const old = Array.from({length: 24}, (_, i) => historical(`old-${i}`, { exposures: [expose("shared")] }));
  const graph = [node("root", { exposures: old.map(item => expose(item.recordRef)) }),
    ...old, node("shared", { exposures: Array.from({length: 80}, (_, i) => expose(`child-${i}`)) }),
    ...Array.from({length: 80}, (_, i) => node(`child-${i}`))];
  const state = fixture(graph);
  // A full walk of the eighty outgoing edges in every historic scope would
  // require more than nineteen hundred steps before any installation.
  let outcome;
  for (let i = 0; i < 32 && (outcome === undefined || outcome === "progress" || outcome === "waiting"); i++) outcome = await state.poll(32);
  expect(outcome).toBe("installed");
  expect(state.installed.get("root")).toEqual(["leaf"]);
  expect(state.opened.size).toBe(graph.length);
});

for (const variant of ["witness", "missing", "contradiction"] as const) {
  test(`a retired structural coordinate is discharged only by an exact exposure reachable in that scope: ${variant}`, async () => {
    // The second scope traverses the structural child before its witness.
    // A reused closure hides the nested witness until the exact-coordinate pass.
    const f = fixture([
      node("root", { exposures: [expose("old-a"), expose("old-b")] }),
      historical("old-a", { exposures: [expose("shared")] }),
      historical("old-b", { children: ["retired-x"], exposures: [expose("shared", variant === "contradiction" ? 2 : 1)] }),
      node("shared", { exposures: [expose(variant === "missing" ? "retired-y" : "retired-x")] }),
      historical("retired-x"), historical("retired-y"),
    ]);
    expect(await f.finish(1)).toBe(variant === "witness" ? "installed" : "unavailable");
    expect(f.installed.has("root")).toBe(variant === "witness");
  });
}
test("retired projection audience and sealed original records are rechecked after historical reuse", async () => {
  const graph = [
    node("root", { exposures: [expose("old-a"), expose("old-b")] }),
    historical("old-a", { exposures: [expose("shared")] }),
    historical("old-b", { exposures: [expose("shared")] }), node("shared"),
  ];
  const denied = fixture(graph.map(n => n.recordRef === "old-b"
    ? { ...n, historical: { state: "current" as const, handles: ["leaf"], alternatives: [{...audience, humanRefs: ["other"]}] } } : n));
  expect(await denied.finish(2)).toBe("unavailable");
  expect(denied.installed.size).toBe(0);
  for (const cause of ["record", "leaf"] as const) {
    const f = fixture(graph);
    // First visit checkpoints just before the final installer.
    expect(await f.poll()).toBe("waiting");
    if (cause === "record") f.graph.set("shared", node("shared", { stamp: "changed" }));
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

test.each(["complete", "takeover", "revoked"] as const)(
  "a large root continues only under the same live claim and current access: %s",
  async (mode) => {
    const children = Array.from({ length: 1300 }, (_, i) => node("child-" + i));
    const f = fixture([
      node("root", { direct: [], children: children.map((c) => c.recordRef) }),
      ...children,
    ]);
    const claim: DurableSleepClaim = {
      recordRef: "root",
      logicalObjectRef: "root",
      generation: 1,
      changeReason: "created",
      stage: "authority_projection",
      leaseToken: "original",
    };
    let transactions = 0,
      withinClaim = 0,
      fenced = false;
    let rejectedInstallation = false;
    const cells: ColdProofCells = {
      ...f.cells,
      async install(input) {
        const result = await f.cells.install(input);
        if (result === "changed") rejectedInstallation = true;
        return result;
      },
    };
    const store: ColdProofStore = {
      async run(owner, visit) {
        expect(owner).toBe(claim);
        transactions++;
        if (++withinClaim === 2 && mode === "takeover") fenced = true;
        if (fenced) return "waiting";
        if (withinClaim === 2 && mode === "revoked") {
          const original = f.graph.get("child-0")!;
          f.graph.set("child-0", { ...original, stamp: "revoked" });
        }
        return visit(cells);
      },
    };
    const readiness = new DurableRecordSemanticReadiness({
      coldProof: store,
      authorityProjections: { readCurrent: async () => null } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary" },
        accessAudiences: { resolveOrCreateExact: async () => access },
      } as never,
      repository: {} as never,
      bindings: {} as never,
      eligibility: {} as never,
      embedding: {} as never,
      searchProjections: {} as never,
      commitments: {} as never,
      historicalRepairRetryAt: () => 1234,
    });
    expect(await readiness.ensureAuthority(claim)).toEqual({
      status: "waiting",
      retryAt: "after_checkpoint",
    });
    expect(transactions).toBe(1);
    let continued = false,
      ready = false;
    for (let i = 0; i < 100; i++) {
      withinClaim = 0;
      const result = await readiness.ensureAuthority(claim);
      continued ||= withinClaim > 1;
      if (result.status === "ready") {
        ready = true;
        break;
      }
      if (fenced || rejectedInstallation) break;
    }
    expect(continued).toBe(true);
    expect(rejectedInstallation).toBe(mode === "revoked");
    expect(ready).toBe(mode === "complete");
    expect(f.installed.has("root")).toBe(mode === "complete");
  },
);
