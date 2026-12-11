import { describe, expect, test } from "bun:test";

import { PostgresProofSchedule } from "../../src/server/postgres-proof-schedule";
import type { RecordProductPostgresExecutor, RecordProductPostgresRow, RecordProductPostgresScalar } from "../../src/server/product-postgres";

const now = new Date("2026-07-01T10:30:00Z");
const job = (record_id: string, proof_demand = true) =>
  ({ record_id, generation: 9, work_version: "12345", proof_demand });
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
  const next = (page = 256) => schedule.advance(db, now, 2, 8, page);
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

  test("advances work keysets without a fixed shortlist and wraps after the last work page", async () => {
    const f = fixture([job("a"), job("b")], [], [], [job("c")], [], [], [job("a")], [], []);
    expect((await f.next(2)).map(hint => hint.id)).toEqual(["a", "b"]);
    expect((await f.next(2)).map(hint => hint.id)).toEqual(["c"]);
    expect(f.queries[3]!.params).toContain("b");
    expect((await f.next(2)).map(hint => hint.id)).toEqual(["a"]);
    expect(f.queries[6]!.params).not.toContain("c");
  });
});
