import { describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { encryptionTransitionPolicy, memoryReviewModelRecoveries, memoryReviewTurns, sessionMessages, type SQL } from "@nautilo/db";
import {
  memoryReviewSourceRevisionFingerprint,
  PostgresMemoryReviewRepository,
  selectMemoryReviewPrefix,
} from "../../src/memory-review/repository";
import type { MemoryReviewClaim } from "../../src/memory-review/worker";

const dialect = new PgDialect();
const NOW = new Date("2026-09-05T12:00:00Z");
const policy = { threshold: () => 2, leaseMs: 120_000, retryMs: 15_000, retentionMs: 86_400_000, retentionBatchSize: 10, assertAvailable: async () => {} };
const claim: MemoryReviewClaim = {
  workId: "logical-work", attemptId: "new-attempt", ownerId: "owner", actorId: "actor", agentId: "agent", roomId: "room",
  threadId: "thread", scopeId: null, turnIds: ["turn"], sourceIds: [1], leaseUntil: new Date(NOW.getTime() + 120_000),
};
function turn(id: string, state: "pending" | "awaiting" | "completed" | "interrupted" | "covered", hasHuman = 1) {
  return { id, state, hasHuman, sourceIds: [Number(id)] } as typeof memoryReviewTurns.$inferSelect;
}

describe("Memory durable coverage selection", () => {
  test("a paused lower fork prevents reviewing later completed turns", () => {
    const older = turn("1", "completed");
    const paused = turn("2", "awaiting");
    const newer = turn("3", "completed");
    expect(selectMemoryReviewPrefix([older, paused, newer], 2)).toEqual([]);
    expect(selectMemoryReviewPrefix([older, { ...paused, state: "completed" }, newer], 2)).toEqual([older, { ...paused, state: "completed" }]);
  });
  test("unfinished crashes neither count toward cadence nor fabricate complete turns", () => {
    const abandoned = turn("1", "interrupted");
    const complete = turn("2", "completed");
    expect(selectMemoryReviewPrefix([abandoned], 1)).toEqual([]);
    expect(selectMemoryReviewPrefix([abandoned, complete], 1)).toEqual([abandoned, complete]);
    expect(selectMemoryReviewPrefix([turn("1", "pending"), complete], 1)).toEqual([]);
  });
  test("a deterministic input hold is a revisitable gap, not a permanent scope head", () => {
    const held = {
      ...turn("1", "completed"),
      attemptId: "held-attempt",
      failurePhase: "input",
      failureCode: "source_changed",
      retryAt: new Date("2099-01-01"),
      leaseUntil: null,
    };
    const healthy = [turn("2", "completed"), turn("3", "completed")];
    expect(selectMemoryReviewPrefix([held, ...healthy], 2, NOW)).toEqual(healthy);
    expect(selectMemoryReviewPrefix([
      held,
      { ...healthy[0]!, sourceIds: [1, 2] },
      healthy[1]!,
    ], 2, NOW)).toEqual([]);
  });
  test("covered history and assistant-only continuations do not inflate cadence", () => {
    const rows = [turn("1", "covered"), turn("2", "completed", 0), turn("3", "completed"), turn("4", "completed")];
    expect(selectMemoryReviewPrefix(rows, 2)).toEqual(rows.slice(1));
    expect(selectMemoryReviewPrefix(rows.slice(0, 3), 2)).toEqual([]);
  });
});

describe("Memory repository query contracts without a live database", () => {
  test("source authorization fingerprint binds only structural revisions and the exact predecessor", () => {
    const base = [{ id: 7, sessionId: "session", editRevision: 2, cryptoObjectId: "message:v2:abc" }];
    const fingerprint = memoryReviewSourceRevisionFingerprint(base, "covered-turn");
    expect(fingerprint).toHaveLength(64);
    expect(memoryReviewSourceRevisionFingerprint([...base].reverse(), "covered-turn")).toBe(fingerprint);
    expect(memoryReviewSourceRevisionFingerprint([{ ...base[0]!, editRevision: 3 }], "covered-turn")).not.toBe(fingerprint);
    expect(memoryReviewSourceRevisionFingerprint(base, "other-covered-turn")).not.toBe(fingerprint);
  });

  test("requestModelRecovery blocks a Strict transition after its injected preflight", async () => {
    const calls: string[] = [];
    let preflights = 0;
    const tx = {
      execute: async (query: SQL) => {
        calls.push(dialect.sqlToQuery(query).sql);
        return [];
      },
      select: () => ({
        from: (table: unknown) => {
          expect(table).toBe(encryptionTransitionPolicy);
          return { where: async () => [{
            mode: "shadow_encryption",
            shadowBehavior: "strict",
            revision: 5,
          }] };
        },
      }),
    };
    const repo = new PostgresMemoryReviewRepository({
      ...policy,
      assertAvailable: async () => { preflights += 1; },
    }, {
      transaction: async <T>(run: (value: typeof tx) => Promise<T>) => run(tx),
    } as never);
    expect(await repo.requestModelRecovery({
      workId: claim.workId,
      headTurnId: claim.turnIds[0]!,
      authorizedBy: claim.ownerId,
      now: NOW,
    })).toBe("blocked");
    expect(preflights).toBe(1);
    expect(calls).toEqual([
      "SELECT pg_advisory_xact_lock_shared(hashtextextended('nautilo:encryption-transition-policy:v1', 0))",
    ]);
  });

  test("rechecks the current policy fence before spending an authorized recovery", async () => {
    const calls: string[] = [];
    const tx = {
      execute: async (query: SQL) => {
        calls.push(dialect.sqlToQuery(query).sql);
        return [];
      },
      select: () => ({
        from: (table: unknown) => {
          expect(table).toBe(encryptionTransitionPolicy);
          return { where: async () => [{
            mode: "shadow_encryption",
            shadowBehavior: "strict",
            revision: 4,
          }] };
        },
      }),
      update: () => { throw new Error("Strict policy must not spend recovery consent"); },
    };
    const repo = new PostgresMemoryReviewRepository(policy, {
      transaction: async <T>(run: (value: typeof tx) => Promise<T>) => run(tx),
    } as never);
    const rejection = await repo.beginModelRecoveryDispatch({
      ...claim,
      modelRecovery: "authorized",
    }).then(() => undefined, (error: unknown) => error);
    expect(rejection).toMatchObject({ code: "memory_unavailable" });
    expect(calls).toEqual([
      "SELECT pg_advisory_xact_lock_shared(hashtextextended('nautilo:encryption-transition-policy:v1', 0))",
    ]);
  });

  test("cancellation during the recovery spend rolls its transaction back before commit", async () => {
    const update = Promise.withResolvers<void>();
    const updateStarted = Promise.withResolvers<void>();
    const cancellation = new AbortController();
    let committed = false;
    const currentTurn = {
      ...turn("1", "completed"),
      id: claim.turnIds[0]!,
      generationId: claim.workId,
      sessionId: "session",
      threadId: claim.threadId,
      agentId: claim.agentId,
      ownerId: claim.ownerId,
      accessScope: "namespace",
      attemptId: claim.attemptId,
      receiptId: null,
      leaseUntil: new Date("2099-01-01T00:00:00Z"),
      acceptedModelBinding: {
        version: 1,
        kind: "service",
        role: "memoryReview",
        modelId: "openai:test",
        inputCommitment: `hmac-sha256:${"a".repeat(43)}`,
      },
    };
    const recovery = {
      workId: claim.workId,
      headTurnId: claim.turnIds[0]!,
      recoveryAttemptId: claim.attemptId,
      turnIds: claim.turnIds,
      sourceRevisionFingerprint: memoryReviewSourceRevisionFingerprint([
        { id: 1, sessionId: "session", editRevision: 0, cryptoObjectId: null },
      ]),
      sourceChangedAt: null,
      spentAt: null,
    };
    let memoryTurnSelect = 0;
    const tx = {
      execute: async () => [],
      select: () => ({
        from: (table: unknown) => table === encryptionTransitionPolicy
          ? { where: async () => [{ mode: "plaintext_only", shadowBehavior: "fallback", revision: 1 }] }
          : { where: () => {
              const rows = table === memoryReviewTurns
                ? (++memoryTurnSelect === 4 ? [] : [currentTurn])
                : table === sessionMessages
                  ? [{ id: 1, sessionId: "session", editRevision: 0, cryptoObjectId: null,
                      createdAt: NOW, editedAt: null }]
                  : [recovery];
              const builder = {
                for: async () => rows,
                orderBy: () => builder,
                limit: () => builder,
                then: <TResult1 = typeof rows, TResult2 = never>(
                  onfulfilled?: ((value: typeof rows) => TResult1 | PromiseLike<TResult1>) | null,
                  onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
                ) => Promise.resolve(rows).then(onfulfilled, onrejected),
              };
              return builder;
            } },
      }),
      update: () => ({ set: () => ({ where: () => ({
        returning: async () => {
          updateStarted.resolve();
          await update.promise;
          return [{ workId: claim.workId }];
        },
      }) }) }),
    };
    const repo = new PostgresMemoryReviewRepository(policy, {
      transaction: async <T>(run: (value: typeof tx) => Promise<T>) => {
        const result = await run(tx);
        committed = true;
        return result;
      },
    } as never);

    const spending = repo.beginModelRecoveryDispatch(
      { ...claim, modelRecovery: "authorized" },
      cancellation.signal,
    ).catch((error: unknown) => error);
    await Promise.race([
      updateStarted.promise,
      spending.then((error) => { throw error; }),
    ]);
    cancellation.abort(new Error("cancelled during recovery spend"));
    update.resolve();

    expect(await spending).toMatchObject({ message: "cancelled during recovery spend" });
    expect(committed).toBe(false);
  });

  test("service model binding is frozen across retry and rejects disagreeing coalesced turns", async () => {
    const baseTurn = { ...turn("1", "completed"), attemptId: claim.attemptId, receiptId: null,
      leaseUntil: new Date("2099-01-01"), acceptedModelBinding: { kind: "service" as const, modelId: "first-model" } };
    const makeDb = (turns: typeof baseTurn[]) => ({
      transaction: async <T>(run: (tx: unknown) => Promise<T>) => run({
        select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ for: async () => turns }) }) }) }),
        update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
      }),
    });
    const retryRepo = new PostgresMemoryReviewRepository(policy, makeDb([baseTurn]) as never);
    let resolutions = 0;
    expect(await retryRepo.bindServiceModel(claim, () => { resolutions += 1; return "new-default"; })).toBe("first-model");
    expect(resolutions).toBe(0);

    const mismatchRepo = new PostgresMemoryReviewRepository(policy, makeDb([
      baseTurn,
      { ...baseTurn, id: "2", sourceIds: [], acceptedModelBinding: { kind: "service", modelId: "other-model" } },
    ]) as never);
    const coalesced = { ...claim, turnIds: ["1", "2"] };
    await mismatchRepo.bindServiceModel(coalesced, () => { resolutions += 1; return "new-default"; }).then(
      () => { throw new Error("expected mismatched binding to fail"); },
      (error: unknown) => { expect(error).toMatchObject({ code: "source_changed" }); },
    );
    expect(resolutions).toBe(0);

    const malformedRepo = new PostgresMemoryReviewRepository(policy, makeDb([
      { ...baseTurn, acceptedModelBinding: { kind: "service", modelId: 42 } as never },
    ]) as never);
    await malformedRepo.bindServiceModel(claim, () => "new-default").then(
      () => { throw new Error("expected malformed binding to fail"); },
      (error: unknown) => { expect(error).toMatchObject({ code: "source_changed" }); },
    );
  });

  test("accepted Memory operation CAS is lazy on resume and upgrades legacy service without changing its model", async () => {
    const commitment = `hmac-sha256:${"a".repeat(43)}`;
    const accepted = { version: 1 as const, kind: "human" as const, role: "memoryReview" as const,
      modelId: "personal-model", inputCommitment: commitment, humanUserId: "human",
      preferenceRevision: 3, funding: { kind: "server" as const, providerRoute: "openai" } };
    const base = { ...turn("1", "completed"), attemptId: claim.attemptId, receiptId: null,
      leaseUntil: new Date("2099-01-01"), acceptedModelBinding: accepted };
    const makeDb = (turns: typeof base[]) => ({ transaction: async <T>(run: (tx: unknown) => Promise<T>) => run({
      select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ for: async () => turns }) }) }) }),
      update: () => ({ set: () => ({ where: () => ({ returning: async () => turns.map(({ id }) => ({ id })) }) }) }),
    }) });
    let resolved = 0;
    const resumed = new PostgresMemoryReviewRepository(policy, makeDb([base]) as never);
    expect(await resumed.bindModelOperation(claim, async () => { resolved += 1; return accepted; })).toEqual(accepted);
    expect(resolved).toBe(0);

    let persisted: unknown;
    const legacyDb = { transaction: async <T>(run: (tx: unknown) => Promise<T>) => run({
      select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ for: async () => [
        { ...base, acceptedModelBinding: { kind: "service", modelId: "legacy-model" } },
      ] }) }) }) }),
      update: () => ({ set: (value: { acceptedModelBinding: unknown }) => {
        persisted = value.acceptedModelBinding;
        return { where: () => ({ returning: async () => [{ id: "1" }] }) };
      } }),
    }) };
    const legacy = new PostgresMemoryReviewRepository(policy, legacyDb as never);
    const proposed = { version: 1 as const, kind: "human" as const, role: "memoryReview" as const,
      modelId: "new-personal", inputCommitment: commitment, humanUserId: "human",
      preferenceRevision: 9, funding: { kind: "server" as const, providerRoute: "openai" } };
    const upgraded = await legacy.bindModelOperation(claim, async () => proposed);
    expect(upgraded).toMatchObject({ kind: "service", modelId: "legacy-model", inputCommitment: commitment });
    expect(persisted).toEqual(upgraded);
  });

  test("authorized recovery persists a trusted service rebind on the exact claimed turns", async () => {
    const previous = { version: 1 as const, kind: "service" as const, role: "memoryReview" as const,
      modelId: "service-model", inputCommitment: `hmac-sha256:${"a".repeat(43)}` };
    const rebound = { ...previous, inputCommitment: `hmac-sha256:${"b".repeat(43)}` };
    const current = { ...turn("1", "completed"), id: claim.turnIds[0]!, attemptId: claim.attemptId,
      receiptId: null, leaseUntil: new Date("2099-01-01"), acceptedModelBinding: previous };
    let persisted: unknown;
    const db = { transaction: async <T>(run: (tx: unknown) => Promise<T>) => run({
      select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ for: async () => [current] }) }) }) }),
      update: () => ({ set: (value: { acceptedModelBinding: unknown }) => {
        persisted = value.acceptedModelBinding;
        return { where: () => ({ returning: async () => [{ id: current.id }] }) };
      } }),
    }) };
    const repo = new PostgresMemoryReviewRepository(policy, db as never);
    expect(await repo.bindModelOperation({ ...claim, modelRecovery: "authorized" }, async (legacy, accepted) => {
      expect(legacy).toBeUndefined();
      expect(accepted).toEqual(previous);
      return rebound;
    })).toEqual(rebound);
    expect(persisted).toEqual(rebound);
  });

  test("candidate discovery reads only work metadata and partitions predecessors by Agent and authority scope", async () => {
    const queries: SQL[] = [];
    const db = { execute: async (query: SQL) => { queries.push(query); return []; } };
    const repo = new PostgresMemoryReviewRepository(policy, db as never);
    expect(await repo.claimNext({ now: NOW })).toBeNull();
    const { sql, params } = dialect.sqlToQuery(queries[0]!);
    expect(sql).not.toContain("session_messages");
    expect(sql).not.toContain("content");
    expect(sql).toContain("p.agent_id=t.agent_id");
    expect(sql).toContain("(p.first_message_id,p.id)<(t.first_message_id,t.id)");
    expect(sql).toContain("p.owner_id=t.owner_id");
    expect(sql).toContain("p.access_scope=t.access_scope");
    expect(sql).toContain("coalesce((p.failure_code=ANY");
    expect(sql).toContain("p.failure_code='invalid_proposal' AND p.retry_at IS NULL");
    expect(sql).toContain("jsonb_array_elements_text(p.source_ids)");
    expect(sql).toContain("jsonb_array_elements_text(t.source_ids)");
    expect(sql).toContain("active.lease_until >");
    expect(sql).toContain("(c.first_message_id,c.id)>=(t.first_message_id,t.id)");
    expect(sql).toContain("c.attempt_id=t.attempt_id AND c.failure_code=t.failure_code");
    expect(sql).toContain("barrier.attempt_id=t.attempt_id AND barrier.failure_code=t.failure_code");
    expect(sql).toContain("barrier.failure_code IS NOT NULL");
    expect(sql).toContain("t.failure_code IS NULL");
    expect(sql).toContain("t.failure_code='publication_uncertain' AND t.retry_at IS NULL");
    expect(sql).toContain("t.failure_code='input_too_large' AND t.hold_fingerprint IS NOT NULL AND t.retry_at IS NULL");
    expect(sql).toContain("held_recovery.work_id=t.generation_id AND held_recovery.spent_at IS NULL");
    expect(sql).toContain("recovery.source_revision_fingerprint IS NOT NULL");
    expect(sql).toContain("recovery.source_revision_fingerprint IS NULL");
    expect(sql).toContain("recovery.source_changed_at IS NULL");
    expect(sql).toContain("t.hold_fingerprint IS NULL");
    // Raw postgres-js query parameters cannot contain unencoded Date objects.
    expect(params.some((value: unknown) => value instanceof Date)).toBe(false);
  });

  test("worker scans rejected service work only when the effective model changed", async () => {
    const queries: SQL[] = [];
    const db = { execute: async (query: SQL) => { queries.push(query); return []; } };
    const repo = new PostgresMemoryReviewRepository(policy, db as never);
    expect(await repo.claimNext({ now: NOW, currentServiceModelId: "new-model" })).toBeNull();
    const { sql, params } = dialect.sqlToQuery(queries[0]!);
    expect(sql).toContain("accepted_model_binding->>'kind'='service'");
    expect(sql).toContain("accepted_model_binding->>'modelId'<>");
    expect(params).toContain("new-model");
    expect(params).toContainEqual([
      "invalid_proposal", "iteration_exhausted", "provider_failed", "model_unavailable", "input_too_large",
    ]);
  });

  test("receipt reconciliation keys logical work across attempts and requires published outcome", async () => {
    let predicate: SQL | undefined;
    const db = { select: () => ({ from: () => ({ where: async (query: SQL) => { predicate = query; return [{ id: "previous-attempt" }]; } }) }) };
    const repo = new PostgresMemoryReviewRepository(policy, db as never);
    expect(await repo.reconcile(claim)).toBe("published");
    const query = dialect.sqlToQuery(predicate!);
    expect(query.params).toContain("logical-work");
    expect(query.params).toContain("published");
    expect(query.params).not.toContain("new-attempt");
  });

  test("replay safety still checks durable wire history when the claim has no prior attempt pointer", async () => {
    let predicate: SQL | undefined;
    const builder = {
      from: () => builder,
      where: (query: SQL) => { predicate = query; return builder; },
      limit: async () => [{ id: "unaccounted", attemptOutcome: "succeeded", failureCode: null, metadata: {} }],
    };
    const repo = new PostgresMemoryReviewRepository(policy, { select: () => builder } as never);

    expect(await repo.modelReplaySafety(claim)).toBe("block_unknown");
    const query = dialect.sqlToQuery(predicate!);
    expect(query.params).toContain(claim.workId);
    expect(query.sql).toContain("not exists");
  });

  test("failed attempts persist content-free diagnostics and fence newer or committed attempts", async () => {
    const receipts: Record<string, unknown>[] = [];
    let update: Record<string, unknown> | undefined;
    let predicate: SQL | undefined;
    const db = {
      select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "turn" }] }) }) }),
      insert: () => ({ values: (value: Record<string, unknown>) => ({ onConflictDoNothing: async () => { receipts.push(value); } }) }),
      update: () => ({ set: (value: Record<string, unknown>) => ({ where: async (query: SQL) => { update = value; predicate = query; } }) }),
    };
    const transactionalDb = { ...db, transaction: async <T>(run: (tx: typeof db) => Promise<T>) => run(db) };
    const repo = new PostgresMemoryReviewRepository(policy, transactionalDb as never);
    await repo.fail({ claim, phase: "model", reason: "provider_failed", retryable: true, now: NOW });
    expect(receipts[0]).toMatchObject({ id: "new-attempt", workId: "logical-work", outcome: "failed", phase: "model", code: "provider_failed", effects: [] });
    expect(update?.["retryAt"]).toEqual(new Date(NOW.getTime() + 15_000));
    const query = dialect.sqlToQuery(predicate!);
    expect(query.params).toContain("new-attempt");
    expect(query.sql.toLowerCase()).toContain('"receipt_id" is null');
    await repo.fail({ claim, phase: "publication", reason: "publication_uncertain", retryable: false, now: NOW });
    expect(update?.["retryAt"]).toEqual(new Date(NOW.getTime() + policy.retryMs));
    await repo.fail({ claim, phase: "model", reason: "model_unavailable", retryable: false, now: NOW });
    expect(update?.["retryAt"]).toBeNull();
  });

  test("a definitive pre-dispatch recovery failure releases the exact unspent reservation", async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const recoveryClaim = { ...claim, modelRecovery: "authorized" as const };
    const recovery = {
      workId: claim.workId,
      headTurnId: claim.turnIds[0]!,
      recoveryAttemptId: claim.attemptId,
      blockedAttemptId: "blocked-attempt",
      turnIds: [...claim.turnIds],
      sourceRevisionFingerprint: memoryReviewSourceRevisionFingerprint([
        { id: 1, sessionId: "session", editRevision: 0, cryptoObjectId: null },
      ]), sourceChangedAt: null,
      spentAt: null, authorizedAt: NOW,
    };
    const current = { id: "turn", state: "completed", sourceIds: [...claim.sourceIds], updatedAt: NOW,
      sessionId: "session", threadId: claim.threadId, agentId: claim.agentId, ownerId: claim.ownerId,
      accessScope: "namespace", acceptedModelBinding: { kind: "service" as const, modelId: "service-model" } };
    const source = { id: 1, sessionId: "session", editRevision: 0, cryptoObjectId: null,
      createdAt: NOW, editedAt: null };
    const db = {
      select: (selection?: unknown) => ({ from: (table: unknown) => ({ where: () => {
        const rows = table === memoryReviewModelRecoveries ? [recovery]
          : table === sessionMessages ? [source]
            : selection === undefined ? [current] : [];
        const builder = { for: async () => rows, orderBy: () => builder, limit: () => builder };
        return builder;
      } }) }),
      insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
      update: (table: unknown) => ({ set: (values: Record<string, unknown>) => ({
        where: async () => { updates.push({ table, values }); },
      }) }),
    };
    const repo = new PostgresMemoryReviewRepository(policy, {
      ...db,
      transaction: async <T>(run: (tx: typeof db) => Promise<T>) => run(db),
    } as never);

    await repo.fail({ claim: recoveryClaim, phase: "model", reason: "authority_or_source_unavailable",
      retryable: false, now: NOW });

    expect(updates).toEqual([
      { table: memoryReviewModelRecoveries, values: { recoveryAttemptId: null } },
      { table: memoryReviewTurns, values: { attemptId: "blocked-attempt", leaseUntil: null,
        retryAt: new Date(NOW.getTime() + policy.retryMs) } },
    ]);
    expect(updates[1]!.values).not.toHaveProperty("updatedAt");
    current.acceptedModelBinding = {
      version: 1, kind: "service", role: "memoryReview", modelId: "service-model",
      inputCommitment: `hmac-sha256:${"z".repeat(43)}`,
    } as never;
    updates.length = 0;
    await repo.fail({ claim: recoveryClaim, phase: "model", reason: "cancelled",
      retryable: false, now: NOW });
    expect(updates).toEqual([
      { table: memoryReviewModelRecoveries, values: { recoveryAttemptId: null } },
      { table: memoryReviewTurns, values: { attemptId: "blocked-attempt", leaseUntil: null,
        retryAt: new Date(NOW.getTime() + policy.retryMs) } },
    ]);
    updates.length = 0;
    await repo.fail({ claim: recoveryClaim, phase: "model", reason: "source_changed",
      retryable: false, now: NOW });
    expect(updates).toContainEqual({ table: memoryReviewModelRecoveries, values: { sourceChangedAt: NOW } });
    expect(updates.at(-1)?.values).toMatchObject({ failureCode: "provider_outcome_unknown", retryAt: null });
    current.acceptedModelBinding = { kind: "service", modelId: "service-model" } as never;
    recovery.sourceRevisionFingerprint = null as never;
    updates.length = 0;
    await repo.fail({ claim: recoveryClaim, phase: "model", reason: "source_or_lease_changed",
      retryable: false, now: NOW });
    expect(updates).toContainEqual({ table: memoryReviewModelRecoveries, values: { sourceChangedAt: NOW } });
    expect(updates.at(-1)?.values).toMatchObject({ failureCode: "provider_outcome_unknown", retryAt: null });
    // A turn may keep its ID and timestamps while its evidence changes.
    recovery.sourceRevisionFingerprint = memoryReviewSourceRevisionFingerprint([source]);
    current.sourceIds.push(999);
    updates.length = 0;
    await repo.fail({ claim: recoveryClaim, phase: "model", reason: "source_or_lease_changed",
      retryable: false, now: NOW });
    expect(updates).toContainEqual({ table: memoryReviewModelRecoveries, values: { sourceChangedAt: NOW } });
    expect(updates.at(-1)?.values).toMatchObject({ failureCode: "provider_outcome_unknown", retryAt: null });
  });

  test("a spent recovery with an ambiguous provider failure remains quarantined", async () => {
    const updates: Array<{ table: unknown; values: Record<string, unknown> }> = [];
    const recoveryClaim = { ...claim, modelRecovery: "authorized" as const };
    const recovery = {
      workId: claim.workId,
      headTurnId: claim.turnIds[0]!,
      recoveryAttemptId: claim.attemptId,
      blockedAttemptId: "blocked-attempt",
      turnIds: [...claim.turnIds],
      spentAt: NOW,
    };
    const db = {
      select: () => ({ from: (table: unknown) => ({ where: () => ({
        for: async () => table === memoryReviewModelRecoveries ? [recovery] : [{ id: "turn" }],
      }) }) }),
      insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
      update: (table: unknown) => ({ set: (values: Record<string, unknown>) => ({
        where: async () => { updates.push({ table, values }); },
      }) }),
    };
    const repo = new PostgresMemoryReviewRepository(policy, {
      ...db,
      transaction: async <T>(run: (tx: typeof db) => Promise<T>) => run(db),
    } as never);

    await repo.fail({ claim: recoveryClaim, phase: "model", reason: "provider_failed",
      retryable: false, now: NOW });

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      table: memoryReviewTurns,
      values: { failurePhase: "model", failureCode: "provider_outcome_unknown", retryAt: null },
    });
  });
});

describe("Memory source admission query contracts", () => {
  test("source append reserves exact persisted IDs without copying message bodies", async () => {
    const { admitMemoryReviewSourceInTx } = await import("@nautilo/db");
    const values: Record<string, unknown>[] = [];
    const tx = {
      execute: async () => [{ id: "session" }],
      select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: "scope" }] }) }) }),
      insert: () => ({ values: (value: Record<string, unknown>) => ({ onConflictDoUpdate: async () => { values.push(value); } }) }),
    };
    const input = {
      ownerId: "owner", actorId: "actor", accessScope: "scope", checkpointThreadId: "parent:fork:1",
      sessionId: "session", threadId: "parent", agentId: "agent", roomId: "room", turnId: "human-turn",
    };
    await admitMemoryReviewSourceInTx(tx as never, { ...input, messageId: 11, role: "user" });
    await admitMemoryReviewSourceInTx(tx as never, { ...input, messageId: 12, role: "assistant" });
    expect(values[0]).toMatchObject({ ...input, sourceIds: [11], firstMessageId: 11 });
    expect(values[1]).toMatchObject({ sourceIds: [12] });
    expect(dialect.sqlToQuery(values[0]!["hasHuman"] as SQL).params).toContain('[{"id":11,"key":"human-turn"}]');
    expect(dialect.sqlToQuery(values[1]!["hasHuman"] as SQL).params).toContain("[]");
    expect(values.every((value) => !("content" in value) && !("messages" in value))).toBe(true);
  });

  test("turn completion fences Agent, transcript and exact Human turn and never rewrites covered work", async () => {
    const { markMemoryReviewTurnInTx } = await import("@nautilo/db");
    let values: Record<string, unknown> | undefined;
    let predicate: SQL | undefined;
    const tx = { update: () => ({ set: (value: Record<string, unknown>) => ({ where: async (query: SQL) => { values = value; predicate = query; } }) }) };
    await markMemoryReviewTurnInTx(tx as never, { threadId: "parent", agentId: "agent", turnId: "human-turn", state: "awaiting" });
    expect(values).toMatchObject({ state: "awaiting", completedAt: null });
    const query = dialect.sqlToQuery(predicate!);
    expect(query.params).toContain("parent");
    expect(query.params).toContain("agent");
    expect(query.params).toContain("human-turn");
    expect(query.sql.toLowerCase()).toContain('"receipt_id" is null');
    await markMemoryReviewTurnInTx(tx as never, { threadId: "parent", agentId: "agent", turnId: "human-turn", state: "pending" });
    expect(values).toMatchObject({ state: "pending", completedAt: null });
    await markMemoryReviewTurnInTx(tx as never, { threadId: "parent", agentId: "agent", turnId: "human-turn", state: "interrupted" });
    expect(values).toMatchObject({ state: "interrupted" });
    expect(dialect.sqlToQuery(values!["completedAt"] as SQL).sql).toContain("coalesce");
  });
});


test("retention preserves first/latest coverage and every unacknowledged effect", async () => {
  const queries: SQL[] = [];
  const db = {
    execute: async (query: SQL) => { queries.push(query); return []; },
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }),
    transaction: async <T>(run: (tx: { execute(query: SQL): Promise<unknown[]> }) => Promise<T>) => run({
      execute: async (query: SQL) => { queries.push(query); return []; },
    }),
  };
  const repo = new PostgresMemoryReviewRepository(policy, db as never);
  await repo.drainEffects({ now: NOW });
  expect(queries).toHaveLength(3);
  const retirement = queries.slice(0, 2).map((query) => dialect.sqlToQuery(query));
  expect(retirement[0]!.sql).toContain("c.first_rank>1 AND c.last_rank>1");
  for (const query of retirement) {
    expect(query.sql).toContain("r.delivered=jsonb_array_length(r.effects)");
    expect(query.params.some((value: unknown) => value instanceof Date)).toBe(false);
    expect(query.params).toContain(policy.retentionBatchSize);
  }
  expect(retirement[1]!.sql).toContain("t.receipt_id=r.id");
  expect(retirement[1]!.sql).toContain("t.generation_id=r.work_id");
  expect(retirement[1]!.sql).toContain("t.failure_code='publication_uncertain'");
  expect(retirement[1]!.sql).toContain("t.receipt_id IS NULL");
  expect(retirement[1]!.sql).toContain("r.outcome='failed'");
  expect(retirement[1]!.sql).toContain("r.phase='model'");
  expect(retirement[1]!.params).toContainEqual(["invalid_proposal", "iteration_exhausted"]);
});
