import { describe, expect, test } from "bun:test";

import { PostgresProofSchedule } from "../../src/server/postgres-proof-schedule";
import type { RecordProductPostgresExecutor, RecordProductPostgresRow, RecordProductPostgresScalar } from "../../src/server/product-postgres";

const now = new Date("2026-07-01T10:30:00Z");
const job = (record_id: string, proof_demand = true) =>
  ({ record_id, generation: 9, processing_generation: 3, work_version: "12345", proof_demand });
const edge = (parent: string, input: string, reason = "job") => ({ parent, input, target: input, reason });

function fixture(...pages: RecordProductPostgresRow[][]) {
  const queries: { sql: string; params: readonly RecordProductPostgresScalar[] }[] = [];
  const db: RecordProductPostgresExecutor = {
    async query<Row extends RecordProductPostgresRow>(statement: string, params: readonly RecordProductPostgresScalar[] = []) {
      queries.push({ sql: statement.replaceAll('"', "").replaceAll(/\s+/g, " "), params });
      const page = pages.shift();
      if (!page) throw new Error("Unexpected planning query");
      return page as Row[];
    },
  };
  const schedule = new PostgresProofSchedule();
  const next = (page = 256, retryAt?: Date) => schedule.advance(db, now, 2, 8, page, retryAt);
  return { schedule, next, queries };
}

describe("paged proof scheduling", () => {
  test("a diamond advances on observed installations, without reloading its edge pages", async () => {
    const f = fixture(
      [job("A"), job("B"), job("C"), job("D", false)],
      [edge("B", "A"), edge("D", "B")],
      [edge("B", "A"), edge("C", "A"), edge("D", "C")],
      [{ record_id: "A" }, { record_id: "A" }], [{ record_id: "B" }], [{ record_id: "C" }],
    );
    expect(await f.next()).toEqual([{ id: "A", generation: 9, version: "12345", cold: 0 }]);
    expect((await f.next()).map(hint => hint.id)).toEqual(["B", "C"]);
    expect((await f.next()).map(hint => hint.id)).toEqual(["C"]);
    expect((await f.next()).map(hint => hint.id)).toEqual(["D"]);
    expect(f.schedule.diagnostics()).toMatchObject({ plans: 1, jobs: 4, released: 3, edges: 5, pages: 6 });
    for (const query of f.queries.slice(1)) {
      expect(query.sql).toContain("reflection_record_authority_blocks.terminal_leaf_handle = reflection_record_authority_closure.terminal_leaf_handle");
      expect(query.sql).toContain("reflection_record_authority_closure.closure_generation = reflection_record_authority_projections.projection_generation");
      expect(query.sql).toContain("reflection_authority_is_fresh");
      expect(query.sql).toContain("reflection_record_authority_closure");
    }
  });

  test("no installation releases a parent merely because its input was dispatched", async () => {
    const f = fixture([job("A"), job("B")], [], [edge("B", "A")], [], []);
    expect((await f.next()).map(hint => hint.id)).toEqual(["A"]);
    expect(await f.next()).toEqual([]);
    expect(f.schedule.diagnostics().released).toBe(0);
  });

  test.each([255, 256, 257, 511, 512, 513])("fully checks %i indexed edges, including a terminal hold", async count => {
    const rows = Array.from({ length: count }, (_, i) => edge("a", String(i).padStart(4, "0"),
      i + 1 === count ? "future_retry" : "projected"));
    const pages = Array.from({ length: Math.ceil(count / 256) }, (_, i) => rows.slice(i * 256, (i + 1) * 256 + 1));
    const f = fixture([job("a"), job("b")], [], ...pages);
    for (let i = 0; i < pages.length; i++) {
      expect((await f.next()).map(hint => hint.id)).toEqual(i + 1 === pages.length ? ["b"] : []);
      const query = f.queries.at(-1)!;
      expect(query.params).toContain(257);
      expect(query.sql.indexOf("limit ")).toBeLessThan(query.sql.indexOf("left join reflection_records"));
      if (i) {
        expect(query.params).toContain(rows[i * 256 - 1]!.input);
        expect(query.sql).toContain("dependency_record_id) > (");
      }
    }
    expect(f.schedule.diagnostics()).toMatchObject({ edges: count, futureRetries: 1, pages: pages.length + 2 });
  });

  test("keeps no-job obligations with the consumer and counts independent residual causes", async () => {
    const f = fixture(
      ["a", "b", "c", "d", "e", "f", "g", "h", "i"].map(id => job(id)),
      [edge("a", "b"), edge("b", "a"), edge("c", "a"), edge("d", "unknown", "unavailable_source")],
      [edge("e", "retired", "cold"), edge("f", "lease", "live_owner"), edge("g", "wrong", "invalid_successor"),
        edge("h", "off-page"), edge("i", "ok", "projected")],
    );
    expect((await f.next()).map(({ id, cold }) => [id, cold])).toEqual([["e", 1], ["i", 0]]);
    expect(f.schedule.diagnostics()).toMatchObject({
      cycleMembers: 2, waitingOnCycle: 1, coldInputs: 1, liveOwners: 1,
      unavailableSources: 1, invalidSuccessors: 1, outsidePage: 1,
    });
    expect(Object.values(f.schedule.diagnostics()).every(value => typeof value === "number")).toBe(true);
  });

  test("parks only the locked cycle and its descendants, leaving unrelated work runnable", async () => {
    const rows = ["a", "b", "c", "d", "e", "f", "ready"].map(id => job(id));
    const retryAt = new Date(now.getTime() + 1234);
    const f = fixture(rows, [edge("a", "b"), edge("c", "a"), edge("d", "e"), edge("f", "d")],
      [edge("b", "a"), edge("e", "d")],
      // An independently locked sibling e disappears before the scheduling write.
      rows.filter(row => row.record_id !== "e" && row.record_id !== "ready"), []);
    expect((await f.next(256, retryAt)).map(hint => hint.id)).toEqual(["ready"]);
    const lock = f.queries[3]!;
    expect(lock.sql).toContain("for update of reflection_record_semantic_work skip locked");
    expect(lock.sql).toContain("waiting_proof_target is null");
    expect(lock.sql).toContain("manual_recovery_id is null");
    expect(lock.sql).toContain("narrowed_organizer_question is null");
    const update = f.queries[4]!;
    expect(update.sql).toContain("then 'cycle_member' else 'waiting_on_cycle'");
    expect(update.sql).not.toContain("attempt_count");
    expect(update.sql).not.toContain("lease_token");
    expect(update.params).toContain(retryAt.toISOString());
    expect(update.params.filter(value => rows.some(row => value === row.record_id)).sort()).toEqual(["a", "a", "b", "b", "c"]);
  });

  test.each(["generation", "processing_generation", "work_version"] as const)(
    "a changed %s invalidates the cycle and every dependent wait", async field => {
      const rows = ["a", "b", "c"].map(id => job(id));
      const f = fixture(rows, [edge("a", "b"), edge("b", "a"), edge("c", "a")], [],
        [job("a"), { ...job("b"), [field]: field === "work_version" ? "12346" : 10 }, job("c")]);
      expect(await f.next(256, new Date(now.getTime() + 1))).toEqual([]);
      expect(f.queries).toHaveLength(4);
      expect(f.queries.some(query => query.sql.startsWith("update "))).toBe(false);
    },
  );

  test("advances work keysets without a fixed shortlist and wraps after the last work page", async () => {
    const f = fixture([job("a"), job("b")], [], [], [job("c")], [], [], [job("a")], [], []);
    expect((await f.next(2)).map(hint => hint.id)).toEqual(["a", "b"]);
    expect((await f.next(2)).map(hint => hint.id)).toEqual(["c"]);
    expect(f.queries[3]!.params).toContain("b");
    expect((await f.next(2)).map(hint => hint.id)).toEqual(["a"]);
    expect(f.queries[6]!.params).not.toContain("c");
  });
});

describe("cross-page proof residuals", () => {
  const retryAt = new Date(now.getTime() + 1000);
  const sparse = () => [
    [job("a"), job("b")], [], [edge("a", "e"), edge("b", "a")],
    [job("c"), job("d")], [], [],
    [job("e"), job("f")], [edge("e", "i")], [],
    [job("g"), job("h")], [], [],
    [job("i")], [], [edge("i", "a")],
  ];

  test("three nonadjacent work pages close a cycle independently of unrelated hints", async () => {
    const f = fixture(...sparse(), ["a", "b", "e", "i"].map(id => job(id)), []);
    const ready: string[] = [];
    for (let i = 0; i < 5; i++) ready.push(...(await f.next(2, retryAt)).map(hint => hint.id));
    expect(ready).toEqual(["c", "d", "f", "g", "h"]);
    expect(f.schedule.diagnostics()).toMatchObject({cycleMembers: 3, waitingOnCycle: 1, jobs: 9});
    const update = f.queries.at(-1)!;
    expect(update.sql).toContain("then 'cycle_member' else 'waiting_on_cycle'");
    expect(update.params.filter((p): p is readonly string[] => Array.isArray(p)).map(ids => [...ids].sort())).toEqual([
      ["a", "e", "i"], ["a", "b", "e", "i"],
    ]);
  });

  test.each(["locked", "generation", "processing_generation", "work_version"] as const)(
    "a %s middle member prevents parking the whole sparse chain", async field => {
      const current = [job("a"), job("b"), job("i")];
      if (field !== "locked") current.push({...job("e"), [field]: field === "work_version" ? "changed" : 99});
      const f = fixture(...sparse(), current);
      for (let i = 0; i < 5; i++) await f.next(2, retryAt);
      expect(f.queries.at(-1)!.sql).toContain("skip locked");
      expect(f.queries.some(q => q.sql.startsWith("update "))).toBe(false);
    },
  );

  test("overloaded residuals rotate without treating unknown inputs as runnable", async () => {
    const sweep = () => [
      [job("a"), job("b")], [], [edge("a", "unknown"), edge("b", "unknown")],
      [job("c"), job("d")], [], [edge("c", "unknown"), edge("d", "unknown")],
      [job("e"), job("f")], [], [edge("e", "g"), edge("f", "e")],
      [job("g")], [], [edge("g", "e")],
    ];
    const f = fixture(...sweep(), ...sweep(), [job("e"), job("f"), job("g")], []);
    for (let i = 0; i < 8; i++) expect(await f.next(2, retryAt)).toEqual([]);
    expect(f.schedule.diagnostics()).toMatchObject({cycleMembers: 2, waitingOnCycle: 1});
    expect(f.queries.at(-1)!.sql).toContain("then 'cycle_member' else 'waiting_on_cycle'");
  });
});
