import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { DirectDatabase } from "../../src/config/direct-database";
import {
  classifyModelAttemptReplaySafety,
  hasOnlyRefusedServiceAttempts,
  hasSettledJournalPreServiceRefusal,
  hasSettledServiceMemoryReview,
  resolveFreshCompactionAttemptReplaySafety,
  resolveFreshJournalAttemptReplaySafety,
  resolveModelAttemptReplaySafety,
  type ModelAttemptReplayIdentity,
} from "../../src/queries/model-attempt-replay-safety";

const row = (attemptOutcome: "in_progress" | "succeeded" | "failed" | "cancelled" | "interrupted" | "unknown" | null, failureCode: string | null = null) => ({
  id: `attempt-${attemptOutcome ?? "legacy"}`,
  attemptOutcome,
  failureCode,
  metadata: {},
});

function queryDb(rows: ReturnType<typeof row>[]) {
  let predicate: SQL | undefined;
  let limit: number | undefined;
  const builder = {
    from: () => builder,
    where: (value: SQL) => {
      predicate = value;
      return builder;
    },
    limit: async (value: number) => {
      limit = value;
      return rows;
    },
  };
  return {
    db: { select: () => builder } as unknown as DirectDatabase,
    query: () => ({
      ...new PgDialect().sqlToQuery(predicate!),
      limit,
    }),
  };
}

describe("model attempt replay safety", () => {
  test("fresh compaction ignores only proven zero-cost pre-wire denials", async () => {
    const input = {
      roomId: "11111111-1111-4111-8111-111111111111",
      operationId: "compaction:changed-input",
      occurredAtOrAfter: new Date("2026-11-27T10:00:00.000Z"),
    };
    const blocked = queryDb([row("succeeded")]);
    expect(await resolveFreshCompactionAttemptReplaySafety(input, blocked.db))
      .toEqual({
        decision: "block_unknown",
        blockingAttemptId: "attempt-succeeded",
      });
    const query = blocked.query();
    expect(query.limit).toBe(1);
    expect(query.params).toContain(input.roomId);
    expect(query.params).toContain("room_event_compaction");
    expect(query.params).toContain(input.operationId);
    expect(query.params).toContain(input.occurredAtOrAfter.toISOString());
    expect(query.params).toContain("actual");
    expect(query.params).toContain("0");
    expect(query.params).toContain("service");
    expect(query.params).toContain("server");
    expect(query.params).toContain("provider_refused");
    expect(query.sql).toContain("actual_cost_usd");
    expect(query.sql).toContain("recovery_state");

    const allowed = queryDb([]);
    expect(await resolveFreshCompactionAttemptReplaySafety({
      roomId: input.roomId,
      operationId: input.operationId,
      occurredAfter: input.occurredAtOrAfter,
    }, allowed.db)).toEqual({ decision: "allow" });
    let boundaryError: unknown;
    try {
      await resolveFreshCompactionAttemptReplaySafety({
        ...input,
        occurredAfter: input.occurredAtOrAfter,
      }, allowed.db);
    } catch (error) {
      boundaryError = error;
    }
    expect(boundaryError).toBeInstanceOf(TypeError);
    expect((boundaryError as Error).message).toContain("replay boundary is ambiguous");
  });

  test("fresh extraction checks only the exact Stenographer wire", async () => {
    const input = {
      roomId: "11111111-1111-4111-8111-111111111111",
      operationId: "batch:changed-input",
      callType: "room_stenographer" as const,
      occurredAfter: new Date("2026-11-27T10:00:00.000Z"),
      excludeAttemptId: "current-prewire-attempt",
    };
    const blocked = queryDb([row("unknown")]);
    expect(await resolveFreshJournalAttemptReplaySafety(input, blocked.db))
      .toMatchObject({ decision: "block_unknown" });
    const query = blocked.query();
    expect(query.params).toContain("room_stenographer");
    expect(query.params).toContain(input.operationId);
    expect(query.params).toContain(input.excludeAttemptId);
    expect(query.params).toContain(input.occurredAfter.toISOString());
  });

  test("recognizes strictly settled unsent evidence only for Journal work", async () => {
    const identity = {
      kind: "operation",
      roomId: "11111111-1111-4111-8111-111111111111",
      operationId: "batch:known-unsent",
      callType: "room_stenographer",
    } as const;
    const fresh = queryDb([row("cancelled", "cancelled")]);
    const ordinary = queryDb([row("failed", "authorization_changed")]);
    expect(await resolveFreshJournalAttemptReplaySafety(identity, fresh.db)).toMatchObject({ decision: "block_unknown" });
    expect(await resolveModelAttemptReplaySafety(identity, { db: ordinary.db })).toMatchObject({ decision: "block_unknown" });
    for (const { sql, params } of [fresh.query(), ordinary.query()]) {
      for (const param of [
        "actual", "0", "service", "server", "pre_wire_cancelled",
        "pre_wire_authorization_changed", "authorization_changed",
      ]) {
        expect(params).toContain(param);
      }
      expect(sql).toContain('not coalesce(');
      expect(sql).toContain('"llm_usage_events"."settled_at" is not null');
      for (const column of ["provider_request_id", "serving_provider", "payer_human_id", "credential_id",
        "credential_revision", "recovery_state"]) {
        expect(sql).toContain(`"llm_usage_events"."${column}" is null`);
      }
      for (const column of ["estimated_cost_usd", "input_tokens", "output_tokens", "total_tokens",
        "reasoning_tokens", "cached_input_tokens"]) {
        expect(sql).toContain(`"llm_usage_events"."${column}" =`);
      }
      expect(params.filter(param => param === "cancelled")).toHaveLength(1);
    }

    const reflection = queryDb([row("cancelled", "pre_wire_cancelled")]);
    expect(await resolveModelAttemptReplaySafety({ ...identity, callType: "room_reflection" }, { db: reflection.db }))
      .toMatchObject({ decision: "block_unknown" });
    expect(reflection.query().params).not.toContain("pre_wire_cancelled");
  });

  test("requires a positive settled refusal for the exact prior Journal ledger row", async () => {
    const input = {
      roomId: "11111111-1111-4111-8111-111111111111",
      operationId: "batch:prior-refusal",
      callType: "room_stenographer",
      attemptId: "22222222-2222-4222-8222-222222222222",
    } as const;
    const settled = queryDb([row("failed", "pre_service_refusal")]);
    expect(await hasSettledJournalPreServiceRefusal(input, settled.db)).toBe(true);
    expect(await hasSettledJournalPreServiceRefusal(input, queryDb([]).db)).toBe(false);
    const { sql, params, limit } = settled.query();
    expect(limit).toBe(1);
    for (const param of [
      input.roomId, input.operationId, input.callType, input.attemptId, "failed",
      "provider_refused", "no_sellers_for_model", "pre_service_refusal",
      "actual", "0", "service", "server",
    ]) {
      expect(params).toContain(param);
    }
    expect(sql).toContain('"llm_usage_events"."id" =');
    expect(sql).toContain('"llm_usage_events"."settled_at" is not null');
    expect(sql).toContain('"llm_usage_events"."payer_human_id" is null');
    expect(sql).toContain('"llm_usage_events"."recovery_state" is null');
    expect(params).not.toContain("pre_wire_cancelled");
  });

  test("allows work with no prior wire and verified pre-service refusals", () => {
    expect(classifyModelAttemptReplaySafety([]).decision).toBe("allow");
    for (const failureCode of ["provider_refused", "no_sellers_for_model", "pre_service_refusal"]) {
      expect(classifyModelAttemptReplaySafety([row("failed", failureCode)]).decision).toBe("allow");
    }
    expect(classifyModelAttemptReplaySafety([
      row("failed", "pre_service_refusal"),
      row("failed", "provider_refused"),
    ]).decision).toBe("allow");
  });

  test("blocks every uncertain or lost provider outcome", () => {
    for (const outcome of ["in_progress", "unknown", "cancelled", "interrupted", "succeeded"] as const) {
      expect(classifyModelAttemptReplaySafety([row(outcome)]).decision).toBe("block_unknown");
    }
    expect(classifyModelAttemptReplaySafety([row(null)]).decision).toBe("block_unknown");
    expect(classifyModelAttemptReplaySafety([row("failed", "provider_error")]).decision).toBe("block_unknown");
    expect(classifyModelAttemptReplaySafety([row("unknown", "no_sellers_for_model")]).decision).toBe("block_unknown");
    expect(classifyModelAttemptReplaySafety([row("succeeded", "pre_service_refusal")]).decision).toBe("block_unknown");
    expect(classifyModelAttemptReplaySafety([
      row("failed", "pre_service_refusal"), row("unknown"),
    ]).decision).toBe("block_unknown");
  });

  test("allows a succeeded wire only when the canonical job retained an unusable-result failure", () => {
    expect(classifyModelAttemptReplaySafety([row("succeeded")], { knownNonusableResult: true }).decision).toBe("allow");
    expect(classifyModelAttemptReplaySafety([
      row("succeeded"), row("unknown"),
    ], { knownNonusableResult: true }).decision).toBe("block_unknown");
  });

  test("queries the exact durable Memory correlation and blocks lost results", async () => {
    const identities: Exclude<ModelAttemptReplayIdentity, { kind: "reflection_operation" }>[] = [
      {
        kind: "memory_review",
        roomId: "11111111-1111-4111-8111-111111111111",
        workId: "memory-work-1",
      },
      ...(["room_stenographer", "room_event_compaction", "room_reflection", "image_assistance"] as const).map((callType) => ({
        kind: "operation" as const,
        roomId: "11111111-1111-4111-8111-111111111111",
        callType,
        operationId: `${callType}:operation-1`,
      })),
    ];

    for (const [index, identity] of identities.entries()) {
      const fake = queryDb([row(index === 0 ? "succeeded" : "unknown")]);
      expect(await resolveModelAttemptReplaySafety(identity, { db: fake.db })).toMatchObject({
        decision: "block_unknown",
      });
      const query = fake.query();
      expect(query.limit).toBe(1);
      expect(query.params).toContain(identity.roomId);
      expect(query.params).toContain(identity.kind === "memory_review" ? "memory_review" : identity.callType);
      if (identity.kind === "memory_review") {
        expect(query.sql).toContain("->>'workId'");
        expect(query.params).toContain(identity.workId);
        expect(query.sql).toContain("->>'attemptId'");
        expect(query.sql).toContain("not exists");
        expect(query.sql).toContain('"memory_review_receipts"."id"::text');
        expect(query.sql).toContain('"memory_review_receipts"."work_id"');
        expect(query.params).toContain("invalid_proposal");
        expect(query.params).toContain("iteration_exhausted");
      } else {
        expect(query.sql).toContain("->>'operationId'");
        expect(query.params).toContain(identity.operationId);
      }
    }

    const refusal = queryDb([row("failed", "provider_refused")]);
    expect(await resolveModelAttemptReplaySafety(identities[0]!, { db: refusal.db }))
      .toEqual({ decision: "allow" });
    const refusalQuery = refusal.query();
    expect(refusalQuery.params).toContain("provider_refused");
    expect(refusalQuery.params).toContain("no_sellers_for_model");
    expect(refusalQuery.params).toContain("pre_service_refusal");
  });

  test("a reclaimed Reflection family checks the same wire across accounting Rooms", async () => {
    const identity = {
      kind: "reflection_operation",
      operationId: "reflection:committed-family:primary",
    } as const;
    const fake = queryDb([row("succeeded")]);
    expect(await resolveModelAttemptReplaySafety(identity, { db: fake.db }))
      .toMatchObject({ decision: "block_unknown" });
    expect(fake.query().params.slice(0, 2)).toEqual(["room_reflection", identity.operationId]);
    expect(fake.query().sql).not.toContain('"room_id"');
  });

  test("operator recovery requires every exact wire attempt to be settled service-funded Surplus usage", async () => {
    const input = { roomId: "11111111-1111-4111-8111-111111111111", workId: "work", modelId: "fixture:model" };
    const settled = {
      fundingKind: "service", payerHumanId: null, providerRoute: "surplus", model: input.modelId, actualCost: "0.01",
      requestId: "provider-receipt", attemptId: "original-attempt", attemptOutcome: "succeeded",
      costState: "actual", recoveryState: null,
    };
    let predicate: SQL | undefined;
    const database = (rows: readonly unknown[]) => ({
      select: () => ({ from: () => ({ where: async (query: SQL) => { predicate = query; return rows; } }) }),
    }) as unknown as DirectDatabase;
    expect(await hasSettledServiceMemoryReview(input, database([]))).toBe(false);
    expect(await hasSettledServiceMemoryReview(input, database([settled]))).toBe(true);
    for (const changed of [
      { attemptOutcome: "in_progress" }, { costState: "pending" }, { recoveryState: "retryable" },
      { fundingKind: "personal" }, { payerHumanId: "owner" }, { requestId: null },
      { providerRoute: "other" }, { model: "fixture:other" }, { actualCost: null }, { attemptId: null },
    ]) {
      expect(await hasSettledServiceMemoryReview(input, database([settled, { ...settled, ...changed }]))).toBe(false);
    }
    const query = new PgDialect().sqlToQuery(predicate!);
    expect(query.params).toEqual([input.roomId, "memory_review", input.workId]);
    expect(query.sql).toContain("->>'workId'");
  });

  test("provider replacement requires only refused service-funded attempts for exact identities", async () => {
    const memoryIdentity: Extract<ModelAttemptReplayIdentity, { kind: "memory_review" }> = {
      kind: "memory_review",
      roomId: "11111111-1111-4111-8111-111111111111",
      workId: "memory-work-1",
    };
    const reflectionIdentity: Extract<ModelAttemptReplayIdentity, { kind: "operation" }> = {
      kind: "operation",
      roomId: "11111111-1111-4111-8111-111111111111",
      callType: "room_reflection",
      operationId: "reflection:operation-1",
    };
    const identities = [memoryIdentity, reflectionIdentity];
    let aggregate: SQL | undefined;
    let predicate: SQL | undefined;
    let queries = 0;
    const database = (proven: boolean | null) => ({
      select: (selection: { proven: SQL }) => {
        aggregate = selection.proven;
        return {
        from: () => ({
          where: async (query: SQL) => {
            queries += 1;
            predicate = query;
            return proven === null ? [] : [{ proven }];
          },
        }),
        };
      },
    }) as unknown as DirectDatabase;

    const current = {
      modelId: "openai:gpt-5.6-luna",
      attemptId: "current-attempt",
      occurredAtOrAfter: new Date("2026-11-27T10:00:00Z"),
      occurredAtOrBefore: new Date("2026-11-27T10:01:00Z"),
    };
    expect(await hasOnlyRefusedServiceAttempts([], database(true), current)).toBe(false);
    expect(queries).toBe(0);
    expect(await hasOnlyRefusedServiceAttempts(identities, database(true), current)).toBe(true);
    expect(await hasOnlyRefusedServiceAttempts(identities, database(false), current)).toBe(false);
    expect(await hasOnlyRefusedServiceAttempts(identities, database(null), current)).toBe(false);

    const dialect = new PgDialect();
    const predicateQuery = dialect.sqlToQuery(predicate!);
    expect(predicateQuery.params).toEqual([
      memoryIdentity.roomId,
      "memory_review",
      memoryIdentity.workId,
      reflectionIdentity.roomId,
      "room_reflection",
      reflectionIdentity.operationId,
    ]);
    expect(predicateQuery.sql).toContain("->>'workId'");
    expect(predicateQuery.sql).toContain("->>'operationId'");
    const aggregateQuery = dialect.sqlToQuery(aggregate!);
    expect(aggregateQuery.sql).toContain("bool_and");
    expect(aggregateQuery.sql).toContain("bool_or");
    expect(aggregateQuery.sql).toContain("funding_kind");
    expect(aggregateQuery.sql).toContain("payer_human_id");
    expect(aggregateQuery.params).toEqual([
      current.modelId,
      current.attemptId,
      current.occurredAtOrAfter.toISOString(),
      current.occurredAtOrBefore.toISOString(),
      "provider_refused",
      "no_sellers_for_model",
      "pre_service_refusal",
    ]);
  });

  test("scopes image assistance by operation and never replays a succeeded wire without retained output", async () => {
    const identity: ModelAttemptReplayIdentity = {
      kind: "operation",
      roomId: "11111111-1111-4111-8111-111111111111",
      callType: "image_assistance",
      operationId: "image-assistance:turn-a:digest-a",
    };
    const succeeded = queryDb([row("succeeded")]);
    expect(await resolveModelAttemptReplaySafety(identity, {
      db: succeeded.db,
      knownNonusableResult: true,
    })).toEqual({
      decision: "block_unknown",
      blockingAttemptId: "attempt-succeeded",
    });
    const query = succeeded.query();
    expect(query.params).toContain(identity.roomId);
    expect(query.params).toContain("image_assistance");
    expect(query.sql).toContain("->>'operationId'");
    expect(query.params).toContain(identity.operationId);

    const refusal = queryDb([row("failed", "pre_service_refusal")]);
    expect(await resolveModelAttemptReplaySafety(identity, { db: refusal.db }))
      .toEqual({ decision: "allow" });
  });
});
