import { describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import type { DirectDatabase, SQL } from "@nautilo/db";
import {
  MemoryReviewCheckpointReconciler,
  reconcileMemoryReviewTurnCheckpoint,
  recoveredMemoryReviewTurnState,
  type MemoryReviewCheckpointReconciliationRow,
} from "../../src/memory-review/startup-recovery";

const row: MemoryReviewCheckpointReconciliationRow = {
  id: "review-turn",
  checkpointThreadId: "mainline-checkpoint",
  turnId: "reviewed-turn",
  updatedAt: new Date("2026-11-26T08:00:00.000Z"),
};
const interrupt = (turnId: string) => ({
  checkpoint: { channel_values: { turnId } },
  pendingWrites: [["task", "__interrupt__", [{ value: "approval" }]]],
});

function database(returned: readonly { id: string }[] = [{ id: row.id }]) {
  const writes: Array<{ values: Record<string, unknown>; predicate: SQL }> = [];
  const db = {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (predicate: SQL) => ({
          returning: async () => {
            writes.push({ values, predicate });
            return returned;
          },
        }),
      }),
    }),
  };
  return { db: db as unknown as DirectDatabase, writes };
}

describe("Memory Review checkpoint reconciliation", () => {
  test("only the exact turn's non-empty interrupt remains awaiting", () => {
    expect(recoveredMemoryReviewTurnState(row.turnId, interrupt(row.turnId)))
      .toBe("awaiting");
    expect(recoveredMemoryReviewTurnState(row.turnId, interrupt("newer-mainline-turn")))
      .toBe("pending");
    expect(recoveredMemoryReviewTurnState(row.turnId, {
      checkpoint: { channel_values: { turnId: row.turnId } },
      pendingWrites: [],
    })).toBe("interrupted");
  });

  test("active execution is fenced both before and after the checkpoint read", async () => {
    for (const activeChecks of [[true], [false, true]]) {
      const { db, writes } = database();
      let reads = 0;
      let checks = 0;
      expect(await reconcileMemoryReviewTurnCheckpoint({
        db,
        row,
        isTurnActive: () => activeChecks[checks++] ?? false,
        readCheckpoint: async () => {
          reads++;
          return interrupt(row.turnId);
        },
      })).toBe("active");
      expect(reads).toBe(activeChecks[0] ? 0 : 1);
      expect(writes).toHaveLength(0);
    }
  });

  test("resumption during the terminal proof prevents a stale completion", async () => {
    const { db, writes } = database();
    let active = false;
    const result = await reconcileMemoryReviewTurnCheckpoint({
      db, row, isTurnActive: () => active,
      isTurnTerminal: async () => { active = true; return true; },
      readCheckpoint: async () => ({ checkpoint: { channel_values: { turnId: row.turnId } }, pendingWrites: [] }),
    });
    expect(result).toBe("active");
    expect(writes).toHaveLength(0);
  });

  test("a matching interrupt is preserved through the exact row-version CAS", async () => {
    const { db, writes } = database();
    const now = new Date("2026-11-26T09:00:00.000Z");
    expect(await reconcileMemoryReviewTurnCheckpoint({
      db,
      row,
      isTurnActive: () => false,
      readCheckpoint: async () => interrupt(row.turnId),
      now,
    })).toBe("changed");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.values).toMatchObject({ state: "awaiting", updatedAt: now });
    const query = new PgDialect().sqlToQuery(writes[0]!.predicate);
    expect(query.sql).toContain('"updated_at" =');
    expect(query.sql).toContain('"receipt_id" is null');
    expect(query.params).toContain(row.updatedAt.toISOString());
  });

  test("a changed row loses the CAS without reporting a recovery", async () => {
    const { db, writes } = database([]);
    expect(await reconcileMemoryReviewTurnCheckpoint({
      db,
      row,
      isTurnActive: () => false,
      readCheckpoint: async () => interrupt("newer-mainline-turn"),
    })).toBe("unchanged");
    expect(writes).toHaveLength(0);
  });

  test("an exact non-interrupt checkpoint needs durable terminal execution proof", async () => {
    for (const terminal of [false, true]) {
      const { db, writes } = database();
      expect(await reconcileMemoryReviewTurnCheckpoint({
        db,
        row,
        isTurnActive: () => false,
        isTurnTerminal: async () => terminal,
        checkAvailable: async () => true,
        readCheckpoint: async () => ({
          checkpoint: { channel_values: { turnId: row.turnId } },
          pendingWrites: [],
        }),
      })).toBe(terminal ? "changed" : "unchanged");
      expect(writes).toHaveLength(terminal ? 1 : 0);
    }
  });

  test("checkpoint failure propagates without touching the durable row", async () => {
    const { db, writes } = database();
    const failure = new Error("checkpoint unavailable");
    let caught: unknown;
    try {
      await reconcileMemoryReviewTurnCheckpoint({
        db,
        row,
        isTurnActive: () => false,
        readCheckpoint: async () => { throw failure; },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    expect(writes).toHaveLength(0);
  });

  test("a poisoned and a hanging checkpoint do not prevent a healthy row from reconciling", async () => {
    const rows = [
      { ...row, id: "poison", checkpointThreadId: "poison" },
      { ...row, id: "hang", checkpointThreadId: "hang" },
      { ...row, id: "healthy", checkpointThreadId: "healthy" },
    ];
    const writes: string[] = [];
    const db = {
      select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => rows }) }) }) }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => {
        writes.push("healthy");
        return [{ id: "healthy" }];
      } }) }) }),
    };
    const reconciler = new MemoryReviewCheckpointReconciler({
      db: db as never,
      pageSize: 3,
      isTurnActive: () => false,
      checkAvailable: async () => true,
      isTurnTerminal: async () => true,
      readCheckpoint: async (threadId) => {
        if (threadId === "poison") throw new Error("poisoned checkpoint");
        if (threadId === "hang") return new Promise(() => {});
        return { checkpoint: { channel_values: { turnId: row.turnId } }, pendingWrites: [] };
      },
    });

    await reconciler.wake();
    for (let index = 0; index < 20 && writes.length === 0; index++) await Promise.resolve();
    expect(writes).toEqual(["healthy"]);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(reconciler.inFlightCount()).toBe(1);
  });

  test.each(["failed", "unchanged"] as const)("a %s checkpoint advances the bounded scan", async (status) => {
    const poison = { ...row, id: "poison", checkpointThreadId: "poison" };
    const healthy = { ...row, id: "healthy", checkpointThreadId: "healthy" };
    const pages = [[poison], [healthy]];
    const scans: SQL[] = [];
    const writes: string[] = [];
    const db = {
      select: () => ({ from: () => ({ where: (query: SQL) => {
        scans.push(query);
        return { orderBy: () => ({ limit: async () => pages.shift() ?? [] }) };
      } }) }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => {
        writes.push("healthy");
        return [{ id: "healthy" }];
      } }) }) }),
    };
    const reconciler = new MemoryReviewCheckpointReconciler({
      db: db as never,
      pageSize: 1,
      isTurnActive: () => false,
      checkAvailable: async () => true,
      isTurnTerminal: async () => true,
      readCheckpoint: async (threadId) => {
        if (threadId === "poison") {
          if (status === "unchanged") return undefined;
          throw new Error("poisoned checkpoint");
        }
        return { checkpoint: { channel_values: { turnId: row.turnId } }, pendingWrites: [] };
      },
    });

    await reconciler.wake();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await reconciler.wake();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(writes).toEqual(["healthy"]);
    expect(new PgDialect().sqlToQuery(scans[1]!).params).toContain("poison");
  });
});
