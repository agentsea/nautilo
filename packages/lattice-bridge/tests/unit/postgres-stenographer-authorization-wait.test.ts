import { describe, expect, test } from "bun:test";
import { JOURNAL_RETIREMENT_AWARE_EXTRACTION_SQL, type DirectDatabase } from "@nautilo/db";
import { drizzle } from "drizzle-orm/postgres-js";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

import { createPostgresStenographerAuthorizationWaitPort } from "../../src/server/journal/postgres-stenographer-authorization-wait.ts";

const NOW = new Date("2026-09-10T12:32:34.490Z");

async function waitQueries(lane: "live" | "compaction", operation: "waiting" | "clear" = "waiting"): Promise<Readonly<{
  sql: string;
  params: unknown[];
}>[]> {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = drizzle.mock({
    logger: {
      logQuery(sql: string, params: unknown[]) {
        queries.push({ sql, params });
      },
    },
  }) as unknown as DirectDatabase;
  const dialect = new PgDialect();
  Object.assign(db, {
    transaction: async (callback: (executor: DirectDatabase) => Promise<void>) => callback(db),
    execute: async (statement: SQL) => {
      queries.push(dialect.sqlToQuery(statement));
      return [];
    },
  });

  try {
    await createPostgresStenographerAuthorizationWaitPort(db)[operation]({
      roomId: "room-1",
      lane,
      now: NOW,
    });
  } catch {
    // drizzle.mock compiles and logs the query before rejecting without a client.
  }

  return queries;
}

describe("Postgres Stenographer authorization wait markers", () => {
  test("encodes extraction timestamps and retains the first wait in the same lane", async () => {
    const queries = await waitQueries("live");
    expect(queries).toHaveLength(2);
    expect(queries[0]?.sql).toBe(JOURNAL_RETIREMENT_AWARE_EXTRACTION_SQL);
    const query = queries[1]!;

    expect(query.params.some((param) => param instanceof Date)).toBe(false);
    expect(query.params.filter((param) => param === NOW.toISOString())).toHaveLength(3);
    expect(query.sql).toContain(
      'CASE WHEN "room_journal_state"."extraction_authorization_wait_lane" = $2',
    );
    expect(query.sql).toContain(
      'THEN COALESCE("room_journal_state"."extraction_authorization_waiting_since", $3) ELSE $4 END',
    );
  });

  test("marks a current extraction wait clear in the same transaction", async () => {
    const queries = await waitQueries("live", "clear");
    expect(queries).toHaveLength(2);
    expect(queries[0]?.sql).toBe(JOURNAL_RETIREMENT_AWARE_EXTRACTION_SQL);
    expect(queries[1]?.sql).toContain('set "extraction_authorization_wait_lane" =');
  });

  test("encodes compaction timestamps and retains the first wait", async () => {
    const queries = await waitQueries("compaction");
    expect(queries).toHaveLength(1);
    const query = queries[0]!;

    expect(query.params.some((param) => param instanceof Date)).toBe(false);
    expect(query.params.filter((param) => param === NOW.toISOString())).toHaveLength(2);
    expect(query.sql).toContain(
      '"compaction_authorization_waiting_since" = COALESCE("room_journal_state"."compaction_authorization_waiting_since", $1)',
    );
  });
});
