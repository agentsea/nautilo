import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  createDirectDb,
  eq,
  markMemoryReviewTurnInTx,
  memoryReviewTurns,
  memoryReviewOwnerRetirements,
  MEMORY_REVIEW_OWNER_RETIRED,
  sql,
  type DirectDatabase,
} from "@nautilo/db";
import { PostgresMemoryReviewRepository } from "../../../runtime/src/memory-review/repository";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import {
  reviewDisabledOwnerRetirement,
  reopenRestoredOwnerReviews,
  StaleOwnerRetirementPreview,
} from "../../src/lib/disabled-owner-review-retirement";

let db: ReturnType<typeof createDirectDb>;
beforeAll(() => {
  bootstrapTestDbInstance();
  db = createDirectDb(4);
});
afterAll(async () => {
  await db?.end();
});

type Tx = Parameters<Parameters<DirectDatabase["transaction"]>[0]>[0];

async function makeTables(tx: Tx, temporary: boolean) {
  // There is deliberately no message body, embedding, or Memory store in this fixture.
  // Any attempt to read message content fails the PostgreSQL test.
  for (const definition of [
    "users (id uuid PRIMARY KEY, disabled_at timestamptz, updated_at timestamp DEFAULT now())",
    "rooms (id uuid PRIMARY KEY, archived_at timestamptz)",
    "sessions (id uuid PRIMARY KEY, owner_id uuid, agent_id uuid, room_id uuid, thread_id text)",
    "actors (id uuid PRIMARY KEY, kind text, owner_id uuid, agent_id uuid)",
    "room_members (room_id uuid, actor_id uuid, joined_at timestamptz DEFAULT '2020-01-01Z')",
    "session_messages (id integer PRIMARY KEY, session_id uuid, created_at timestamptz DEFAULT now(), edited_at timestamptz, edit_revision integer DEFAULT 0, crypto_object_id text, external_authorship boolean DEFAULT false, transcript_origin text DEFAULT 'main', scope_id uuid, subthread_room_id uuid)",
    "message_deletion_receipts (message_id integer, room_id uuid, outcome text)",
    "llm_usage_events (call_type text, metadata jsonb, room_id uuid, occurred_at timestamptz DEFAULT now())",
    "memory_review_turns (LIKE public.memory_review_turns INCLUDING ALL)",
    "memory_review_receipts (LIKE public.memory_review_receipts INCLUDING ALL)",
    "memory_review_model_recoveries (LIKE public.memory_review_model_recoveries INCLUDING ALL)",
    "memory_review_owner_retirements (LIKE public.memory_review_owner_retirements INCLUDING ALL)",
  ])
    await tx.execute(
      sql.raw(
        (temporary ? "CREATE TEMP TABLE " : "CREATE TABLE ") +
          definition +
          (temporary ? " ON COMMIT DROP" : ""),
      ),
    );
}

async function hold(tx: Tx, id: number) {
  const owner = randomUUID(),
    agent = randomUUID(),
    human = randomUUID();
  const room = randomUUID(),
    session = randomUUID(),
    thread = randomUUID();
  await tx.execute(
    sql`INSERT INTO users (id, disabled_at) VALUES (${owner}, now())`,
  );
  await tx.execute(sql`INSERT INTO rooms (id) VALUES (${room})`);
  await tx.execute(
    sql`INSERT INTO sessions VALUES (${session}, ${owner}, ${agent}, ${room}, ${thread})`,
  );
  await tx.execute(
    sql`INSERT INTO actors VALUES (${human},'user',${owner},null),(${agent},'agent',null,${agent})`,
  );
  await tx.execute(
    sql`INSERT INTO room_members (room_id,actor_id) VALUES (${room},${human}),(${room},${agent})`,
  );
  await tx.execute(
    sql`INSERT INTO session_messages (id,session_id) VALUES (${id},${session})`,
  );
  const [row] = await tx
    .insert(memoryReviewTurns)
    .values({
      sessionId: session,
      roomId: room,
      ownerId: owner,
      agentId: agent,
      threadId: thread,
      actorId: human,
      checkpointThreadId: thread,
      turnId: randomUUID(),
      accessScope: "namespace",
      attemptId: randomUUID(),
      sourceIds: [id],
      firstMessageId: id,
      state: "completed",
      failurePhase: "access",
      failureCode: "authority_or_source_unavailable",
    })
    .returning();
  return row!;
}

test("retirement fences exact generations, preserves sources, rejects stale and ambiguous work and restores only verified inputs", async () => {
  await db.transaction(async (tx) => {
    await makeTables(tx, true);
    const operator = randomUUID();
    await tx.execute(sql`INSERT INTO users (id) VALUES (${operator})`);
    const first = await hold(tx, 1),
      second = await hold(tx, 2),
      ambiguous = await hold(tx, 3),
      mixed = await hold(tx, 4);
    await tx.execute(sql`INSERT INTO llm_usage_events (call_type, metadata, room_id) VALUES
      ('memory_review',jsonb_build_object('attemptId',${ambiguous.attemptId}::text),null)`);
    await tx.execute(
      sql`UPDATE session_messages SET session_id=${first.sessionId} WHERE id=${mixed.firstMessageId}`,
    );
    const preview = () => reviewDisabledOwnerRetirement(tx, operator);
    const confirm = (value: string) =>
      reviewDisabledOwnerRetirement(tx, operator, value);
    const before = await preview();
    expect(before.count).toBe(2);
    expect(await tx.select().from(memoryReviewOwnerRetirements)).toHaveLength(
      0,
    );

    await tx.execute(
      sql`UPDATE users SET disabled_at=null WHERE id=${second.ownerId}`,
    );
    expect(
      await confirm(before.commitment).catch((error: unknown) => error),
    ).toBeInstanceOf(StaleOwnerRetirementPreview);
    expect((await preview()).count).toBe(1);
    await tx.execute(
      sql`UPDATE users SET disabled_at=now()+interval '1 second' WHERE id=${second.ownerId}`,
    );
    await tx
      .update(memoryReviewTurns)
      .set({ leaseUntil: new Date(Date.now() + 60000) })
      .where(eq(memoryReviewTurns.id, first.id));
    expect((await preview()).count).toBe(1);
    await tx
      .update(memoryReviewTurns)
      .set({ leaseUntil: null })
      .where(eq(memoryReviewTurns.id, first.id));
    await tx.execute(
      sql`INSERT INTO message_deletion_receipts VALUES (2,${second.roomId},'deleted')`,
    );
    expect((await preview()).count).toBe(1);
    await tx.execute(sql`DELETE FROM message_deletion_receipts`);
    const current = await preview();
    expect(current.count).toBe(2);
    expect(current.commitment).not.toBe(before.commitment);
    expect(await confirm(current.commitment)).toEqual(current);
    expect(await confirm(current.commitment)).toEqual(current);
    expect((await preview()).count).toBe(0);
    const audits = await tx.select().from(memoryReviewOwnerRetirements);
    expect(audits.map((row) => row.generationId).sort()).toEqual(
      [first.generationId, second.generationId].sort(),
    );
    expect(
      audits.every(
        (row) =>
          row.authorizedBy === operator &&
          row.policyVersion === 1 &&
          row.sourceCommitment.length === 64,
      ),
    ).toBe(true);
    await markMemoryReviewTurnInTx(tx, {
      threadId: first.threadId,
      turnId: first.turnId,
      agentId: first.agentId,
      state: "completed",
    });
    const read = async (id: string) =>
      (
        await tx
          .select()
          .from(memoryReviewTurns)
          .where(eq(memoryReviewTurns.id, id))
      )[0]!;
    expect(await read(first.id)).toMatchObject({
      state: "interrupted",
      holdFingerprint: MEMORY_REVIEW_OWNER_RETIRED,
      receiptId: null,
      attemptId: first.attemptId,
    });
    expect(await read(ambiguous.id)).toMatchObject({
      state: "completed",
      failurePhase: "access",
    });
    expect(await read(mixed.id)).toMatchObject({
      state: "completed",
      failurePhase: "access",
    });
    const cutoff = new Date(Date.now() + 60000);
    expect(await reopenRestoredOwnerReviews(tx, cutoff)).toBe(0);
    await tx.execute(
      sql`UPDATE users SET disabled_at=null WHERE id IN (${first.ownerId},${second.ownerId})`,
    );
    await tx.execute(
      sql`UPDATE session_messages SET edit_revision=1,edited_at=now() WHERE id=2`,
    );
    expect(await reopenRestoredOwnerReviews(tx, cutoff)).toBe(1);
    expect(await reopenRestoredOwnerReviews(tx, cutoff)).toBe(0);
    expect((await read(first.id)).generationId).not.toBe(first.generationId);
    expect(await read(first.id)).toMatchObject({
      state: "completed",
      receiptId: null,
      attemptId: null,
      acceptedModelBinding: null,
    });
    expect((await read(second.id)).generationId).toBe(second.generationId);
    expect(
      await tx.execute(sql`SELECT 1 FROM memory_review_receipts`),
    ).toHaveLength(0);
    expect(await tx.execute(sql`SELECT 1 FROM llm_usage_events`)).toHaveLength(
      1,
    );
    expect(await tx.execute(sql`SELECT 1 FROM session_messages`)).toHaveLength(
      4,
    );
    expect(await tx.select().from(memoryReviewOwnerRetirements)).toHaveLength(
      2,
    );
  });
});

test("concurrent confirmations produce one immutable audit and old claim logic skips the retired input", async () => {
  // Multiple sessions require a shared fixture. Use an isolated UUID-named schema.
  const schema = "retirement_test_" + randomUUID().replaceAll("-", "");
  await db.execute(sql`CREATE SCHEMA ${sql.identifier(schema)}`);
  const transaction: DirectDatabase["transaction"] = (fn, options) =>
    db.transaction(async (tx) => {
      await tx.execute(
        sql`SET LOCAL search_path TO ${sql.identifier(schema)}, public`,
      );
      return fn(tx);
    }, options);
  try {
    const operator = randomUUID();
    const turn = await transaction(async (tx) => {
      await makeTables(tx, false);
      await tx.execute(sql`CREATE TRIGGER preserve_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON memory_review_owner_retirements
        FOR EACH STATEMENT EXECUTE FUNCTION public.memory_review_owner_retirement_immutable()`);
      await tx.execute(sql`CREATE TRIGGER stamp_owner BEFORE UPDATE OF disabled_at ON users
        FOR EACH ROW WHEN (OLD.disabled_at IS DISTINCT FROM NEW.disabled_at) EXECUTE FUNCTION public.stamp_memory_owner_access_change()`);
      await tx.execute(sql`INSERT INTO users (id) VALUES (${operator})`);
      return hold(tx, 1);
    });
    const service = { transaction };
    const preview = await reviewDisabledOwnerRetirement(service, operator);
    expect(preview.count).toBe(1);
    const run = () =>
      reviewDisabledOwnerRetirement(service, operator, preview.commitment);
    expect(await Promise.all([run(), run()])).toEqual([preview, preview]);
    expect(
      await transaction((tx) =>
        tx.execute(sql`DELETE FROM memory_review_owner_retirements`),
      ).catch((error: unknown) => error),
    ).toBeInstanceOf(Error);
    const observed = await transaction(async (tx) => {
      const rows = await tx.execute<{ at: string }>(
        sql`SELECT clock_timestamp()::text AS at`,
      );
      return new Date(rows[0]!.at);
    });
    await transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE users SET disabled_at=null WHERE id=${turn.ownerId}`,
      );
      expect(await reopenRestoredOwnerReviews(tx, observed)).toBe(0);
      expect(await tx.select().from(memoryReviewOwnerRetirements)).toHaveLength(
        1,
      );
      const repository = new PostgresMemoryReviewRepository(
        {
          threshold: () => 1,
          leaseMs: 10000,
          retryMs: 1000,
          retentionMs: 86400000,
          retentionBatchSize: 10,
          assertAvailable: async () => {},
        },
        tx,
      );
      expect(await repository.claimNext({ now: new Date() })).toBeNull();
      await tx.execute(
        sql`INSERT INTO session_messages (id,session_id) VALUES (2,${turn.sessionId})`,
      );
      const [later] = await tx
        .insert(memoryReviewTurns)
        .values({
          ...turn,
          id: randomUUID(),
          generationId: randomUUID(),
          turnId: randomUUID(),
          firstMessageId: 2,
          sourceIds: [2],
          hasHuman: 1,
          attemptId: null,
          failureCode: null,
          failurePhase: null,
        })
        .returning();
      const independent = await repository.claimNext({ now: new Date() });
      expect(independent?.turnIds).toEqual([later!.id]);
      expect(independent?.sourceIds).toEqual([2]);
      expect(
        (
          await tx
            .select()
            .from(memoryReviewTurns)
            .where(eq(memoryReviewTurns.id, turn.id))
        )[0]?.holdFingerprint,
      ).toBe(MEMORY_REVIEW_OWNER_RETIRED);
    });
  } finally {
    await db.execute(sql`DROP SCHEMA ${sql.identifier(schema)} CASCADE`);
  }
});
