import { describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  JOURNAL_RETIREMENT_AWARE_EXTRACTION_SQL,
  roomEventRollups,
  roomEvents,
  roomJournalBatches,
  roomJournalState,
  type SQL,
} from "@nautilo/db";
import {
  encodeRoomEventRollupPayloadV1,
  stenographerOrdinaryOutputFingerprint,
} from "@nautilo/lattice-bridge";
import {
  claimNextCompaction,
  claimNextExtraction,
  claimNextHistoricalExtraction,
  initializeHistoricalBackfills,
  prepareNextJournalRebuild,
  publishCompaction,
  type CompactionClaim,
  type ExtractionClaim,
} from "../../src/stenographer";
import {
  tryClaimCompactionRoom,
  tryClaimRoom as productionTryClaimRoom,
} from "../../src/stenographer/repository";
import { publishLegacyExtractionBeforeRecordCutoverForTests } from "../support/legacy-stenographer-writer";
import { stenographerJournalEventObservationFingerprint } from "@nautilo/reflection-bridge/server";

const NOW = new Date("2026-07-27T12:00:00.000Z");

function tryClaimRoom(
  db: Parameters<typeof productionTryClaimRoom>[0],
  roomId: string,
  now: Date,
  leaseMs = 2 * 60_000,
  lane: "live" | "historical" = "live",
  scan: { ready?: boolean; completedThroughMessageId?: number } = {},
) {
  const transaction: typeof db.transaction = (run, config) => db.transaction((tx) => {
    const executor = Object.assign(Object.create(tx) as typeof tx, {
      // This transaction marker returns no fixture data and must not consume a scripted query.
      execute: (query: SQL) => queryText(query) === JOURNAL_RETIREMENT_AWARE_EXTRACTION_SQL
        ? Promise.resolve([])
        : tx.execute(query),
    });
    return run(executor);
  }, config);
  const fixture = Object.assign(Object.create(db) as typeof db, { transaction });
  return productionTryClaimRoom(fixture, roomId, now, leaseMs, lane,
    async (_db, _roomId, _now, _lane, accepted) => ({
      ready: scan.ready ?? true,
      checkpoint: accepted === undefined ? null : {
        cursorMessageId: accepted.cursorMessageId,
        upperBoundMessageId: accepted.currentUpperBoundMessageId,
        scannedThroughMessageId: accepted.currentUpperBoundMessageId,
        totalMessageCount: 0,
        conversationalMessageCount: 0,
        newestEligibleSourceAt: null,
        completedThroughMessageId: scan.completedThroughMessageId
          ?? accepted.currentUpperBoundMessageId,
        sourceAuthorityToken: accepted.sourceAuthorityToken,
      },
    }),
    async (tx) => {
      const rows = await tx.execute({} as never) as unknown as Array<{
        id: number | string;
      }>;
      return rows.map(row => Number(row.id));
    });
}

function recordingDb() {
  const queries: SQL[] = [];
  let typedSelects = 0;
  return {
    db: {
      execute: async (query: SQL) => {
        queries.push(query);
        return [];
      },
      select: () => {
        typedSelects += 1;
        return resultBuilder(() => []);
      },
    },
    queries,
    typedSelects: () => typedSelects,
  };
}

function resultBuilder(
  result: () => unknown,
  onValues?: (value: unknown) => void,
  onCall?: (property: string, value: unknown) => void,
) {
  const builder: object = new Proxy(
    {},
    {
      get: (_target, property) => {
      if (property === "then") {
        return (
          resolve: (value: unknown) => unknown,
          reject: (reason: unknown) => unknown,
        ) => Promise.resolve(result()).then(resolve, reject);
      }
        return (value: unknown) => {
          if (property === "values") onValues?.(value);
          onCall?.(String(property), value);
          return builder;
        };
      },
    },
  );
  return builder;
}

function scriptedSelect(results: unknown[][]) {
  return () => resultBuilder(() => results.shift() ?? []);
}

// PostgreSQL returns one aggregate row even for an empty room, then keyset pages.
function journalHistoryResponses<Row extends { sequence: number }>(
  events: readonly Row[],
  upperSequence = events.at(-1)?.sequence ?? 0,
): unknown[][] {
  const responses: unknown[][] = [[{ high_water: upperSequence }]];
  for (let offset = 0; offset < events.length; offset += 32) {
    responses.push(events.slice(offset, offset + 32));
  }
  return responses;
}

function parameterValues(query: SQL): unknown[] {
  const values: unknown[] = [];
  const visit = (chunk: unknown): void => {
    if (!chunk || typeof chunk !== "object") return;
    const record = chunk as {
      constructor?: { name?: string };
      queryChunks?: unknown[];
      value?: unknown;
    };
    if (record.constructor?.name === "Param") {
      values.push(record.value);
      return;
    }
    record.queryChunks?.forEach((child) => {
      if (child === null || typeof child !== "object") {
        values.push(child);
        return;
      }
      visit(child);
    });
  };
  visit(query);
  return values;
}

function queryText(query: SQL): string {
  const parts: string[] = [];
  const visit = (chunk: unknown): void => {
    if (typeof chunk === "string") {
      parts.push(chunk);
      return;
    }
    if (!chunk || typeof chunk !== "object") return;
    const record = chunk as {
      queryChunks?: unknown[];
      value?: unknown;
    };
    if (Array.isArray(record.value) && record.value.every((value) => typeof value === "string")) {
      parts.push(record.value.join(""));
    }
    record.queryChunks?.forEach(visit);
  };
  visit(query);
  return parts.join("");
}

describe("stenographer postgres-js parameters", () => {
  test("compaction persists the exact revalidated model exposure", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const namespaceId = "55555555-5555-4555-8555-555555555555";
    const selected = {
      id: "77777777-7777-4777-8777-777777777777",
      roomId,
      sequence: 1,
      kind: "decision" as const,
      statement: "Selected decision.",
      status: "active" as const,
      supersedesEventId: null,
      resolvesEventId: null,
    };
    const tail = {
      ...selected,
      id: "88888888-8888-4888-8888-888888888888",
      sequence: 2,
      statement: "Protected tail.",
    };
    const exposure = [selected, tail].map((event) => ({
      kind: "source" as const,
      sourceKind: "journal_event",
      logicalSourceRef: `journal-event:${event.id}`,
      observedRevision: `sequence:${event.sequence}:status:active`,
      observedContentFingerprint:
        stenographerJournalEventObservationFingerprint({
          eventId: event.id,
          sequence: event.sequence,
          kind: event.kind,
          statement: event.statement,
          status: event.status,
        }),
      terminalAuthorityLeafHandle: namespaceId,
    }));
    const claim = {
      roomId,
      ownerId: "owner-1",
      leaseToken: "99999999-9999-4999-8999-999999999999",
      attemptCount: 1,
      modelOperationId: "operation-1",
      acceptedPlan: {
        version: 1,
        owner: "ordinary",
        operationId: "operation-1",
        rebuildGeneration: 0,
        previousRollupId: null,
        selectedEventIds: [selected.id],
        protectedTailEventIds: [tail.id],
      },
      namespaceId,
      previousRollup: null,
      plan: {
        trigger: {
          due: true,
          byCount: true,
          byCodePoints: false,
          effectiveEventCount: 2,
          statementCodePoints: 32,
        },
        prompt: "Compaction evidence.",
        previousRollup: null,
        selectedEvents: [selected],
        protectedTail: [tail],
        throughEventSequence: 1,
        inputCodePoints: 128,
        hasMoreEligiblePrefix: false,
        scheduleAnotherPassAfterPublish: false,
        modelExposure: {
          previousRollupThroughEventSequence: null,
          selectedEventSequences: [1],
          protectedTailEventSequences: [2],
        },
      },
    } as CompactionClaim;
    const eventRows = [selected, tail].map((event) => ({
      id: event.id,
      room_id: roomId,
      sequence: event.sequence,
      kind: event.kind,
      projection_kind: "legacy",
      record_id: null,
      processing_generation: null,
      statement: event.statement,
      status: event.status,
      supersedes_event_id: null,
      resolves_event_id: null,
    }));
    const inserted: Record<string, unknown>[] = [];
    const selects = scriptedSelect([
      [{
        compactionLeaseToken: claim.leaseToken,
        suspendedAt: null,
        namespaceId,
        rebuildGeneration: 0,
        acceptedModelBinding: {},
        acceptedPlan: claim.acceptedPlan,
        hasAgent: true,
      }],
      [],
      ...journalHistoryResponses(eventRows),
      [{
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        roomId,
        throughEventSequence: 1,
        content: "New rollup.",
        sourceEventCount: 1,
        modelId: "model",
        compactorVersion: "m219-v1",
        createdAt: NOW,
        ordinaryFallbackReason: null,
        ordinaryFallbackRebuildGeneration: null,
        ordinaryOutputFingerprint: null,
        modelExposureDependencies: exposure,
      }],
    ]);
    const tx = {
      execute: async () => [],
      select: selects,
      update: () => resultBuilder(() => []),
      insert: () => resultBuilder(
        () => [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
        (values) => inserted.push(values as Record<string, unknown>),
      ),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    expect(await publishCompaction({
      claim,
      content: "New rollup.",
      modelId: "model",
      modelExposureDependencies: exposure,
      now: NOW,
      db: db as never,
    })).toBeTrue();
    expect(inserted[0]?.["modelExposureDependencies"]).toEqual(exposure);
  });

  test.each([
    [
      "new fallback winner",
      true,
      "Losing attempted rollup.",
      "attempted:model",
      NOW,
    ],
    [
      "existing Plain conflict winner",
      false,
      "Persisted winning rollup.",
      "persisted:model",
      new Date("2026-07-27T11:00:00.000Z"),
    ],
  ] as const)("compaction fallback preserves the %s publication provenance", async (
    _scenario,
    insertedByTransaction,
    winnerContent,
    winnerModelId,
    winnerCreatedAt,
  ) => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const namespaceId = "55555555-5555-4555-8555-555555555555";
    const rollupId = "66666666-6666-4666-8666-666666666666";
    const selectedEvent = {
      id: "77777777-7777-4777-8777-777777777777",
      sequence: 9,
      statement: "Persist this decision.",
      status: "active" as const,
    };
    const claim = {
      roomId,
      ownerId: "owner-1",
      leaseToken: "88888888-8888-4888-8888-888888888888",
      attemptCount: 1,
      modelOperationId: "operation-1",
      acceptedPlan: {
        version: 1,
        owner: "ordinary",
        operationId: "operation-1",
        rebuildGeneration: 4,
        previousRollupId: null,
        selectedEventIds: [selectedEvent.id],
        protectedTailEventIds: [],
      },
      plan: {
        selectedEvents: [selectedEvent],
        throughEventSequence: 9,
        previousRollup: null,
      },
    } as unknown as CompactionClaim;
    const inserted: Record<string, unknown>[] = [];
    const updated: Record<string, unknown>[] = [];
    const stateUpdates: Record<string, unknown>[] = [];
    const statePredicates: SQL[] = [];
    const executed: SQL[] = [];
    const selectResponses = [
      [{
        compactionLeaseToken: claim.leaseToken,
        suspendedAt: null,
        namespaceId,
        rebuildGeneration: 4,
        acceptedModelBinding: {},
        acceptedPlan: claim.acceptedPlan,
        hasAgent: true,
      }],
      [selectedEvent],
      [{
        id: rollupId,
        roomId,
        throughEventSequence: 9,
        content: winnerContent,
        sourceEventCount: 1,
        modelId: winnerModelId,
        compactorVersion: "m219-v1",
        createdAt: winnerCreatedAt,
        ordinaryFallbackReason: null,
        ordinaryFallbackRebuildGeneration: null,
        ordinaryOutputFingerprint: null,
      }],
    ];
    const select = scriptedSelect(selectResponses);
    let selectBuilds = 0;
    const tx = {
      execute: async (query: SQL) => {
        executed.push(query);
        return [];
      },
      select: () => {
        selectBuilds += 1;
        return select();
      },
      insert: () => resultBuilder(
        () => (insertedByTransaction ? [{ id: rollupId }] : []),
        (values) => {
          inserted.push(values as Record<string, unknown>);
        },
      ),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => {
          if (table === roomJournalState) {
            stateUpdates.push(values);
            return { where: (predicate: SQL) => { statePredicates.push(predicate); } };
          }
          expect(table).toBe(roomEventRollups);
          updated.push({
            ...values,
            ordinaryOutputFingerprint:
              values["ordinaryOutputFingerprint"] instanceof Uint8Array
                ? Uint8Array.from(values["ordinaryOutputFingerprint"])
                : values["ordinaryOutputFingerprint"],
          });
          return resultBuilder(() => [{ id: rollupId }]);
        },
      }),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    expect(await publishCompaction({
      claim,
      content: "Losing attempted rollup.",
      modelId: "attempted:model",
      ordinaryFallbackReason: "authority",
      now: NOW,
      db: db as never,
    })).toBeTrue();

    expect(inserted[0]).toMatchObject({
      content: "Losing attempted rollup.",
      modelId: "attempted:model",
    });
    expect(selectBuilds).toBe(5);
    expect(executed).toHaveLength(1);
    expect(queryText(executed[0]!)).toContain("SELECT id FROM rooms");
    expect(stateUpdates).toHaveLength(1);
    expect(stateUpdates[0]).toMatchObject({
      compactionAcceptedModelBinding: null,
      compactionAcceptedPlan: null,
      compactionLeaseToken: null,
      lastCompactionCompletedAt: NOW,
    });
    expect(statePredicates).toHaveLength(1);
    expect(new PgDialect().sqlToQuery(statePredicates[0]!).params)
      .toEqual([roomId, claim.leaseToken]);
    if (!insertedByTransaction) {
      expect(updated).toEqual([]);
      return;
    }
    const payloadBytes = encodeRoomEventRollupPayloadV1({
      rollupId,
      roomId,
      namespaceId,
      throughEventSequence: 9,
      content: winnerContent,
      sourceEventCount: 1,
      modelId: winnerModelId,
      compactorVersion: "m219-v1",
      createdAt: winnerCreatedAt.toISOString(),
    });
    expect(updated).toHaveLength(1);
    expect(updated[0]).toEqual({
      ordinaryFallbackReason: "authority",
      ordinaryFallbackRebuildGeneration: 4,
      ordinaryOutputFingerprint: stenographerOrdinaryOutputFingerprint({
        kind: "compaction",
        receiptId: rollupId,
        roomId,
        namespaceId,
        rebuildGeneration: 4,
        fallbackReason: "authority",
        outputs: [{
          logicalId: rollupId,
          objectType: "room_event_rollup",
          createdAt: winnerCreatedAt.getTime(),
          payloadBytes,
        }],
      }),
    });
  });

  test.each(["live", "historical"] as const)(
    "serializes the %s replay completion timestamp through its column encoder",
    async (lane) => {
      const roomId = "44444444-4444-4444-8444-444444444444";
      const updates: Record<string, unknown>[] = [];
      const state = {
        room_id: roomId,
        owner_id: "55555555-5555-4555-8555-555555555555",
        kind: "private",
        last_processed_message_id: 10,
        suspended_at: null,
        lease_token: null,
        lease_expires_at: null,
        extraction_retry_after: null,
        historical_backfill_status: lane === "historical" ? "pending" : "not_needed",
        historical_backfill_cursor_message_id: lane === "historical" ? 10 : null,
        historical_backfill_target_message_id: lane === "historical" ? 20 : null,
        stenographer_prior_conversation_limit: 10,
        prior_context_floor_message_id: 0,
        rebuild_generation: 0,
        rebuild_requested_at: null,
        rebuild_target_message_id: null,
        has_agent: true,
        upper_bound_message_id: 15,
        replay_batch_status: "completed",
        replay_through_message_id: 15,
      };
      let executes = 0;
      const tx = {
        execute: async () => (++executes === 1 ? [] : [state]),
        update: () => ({
          set: (values: Record<string, unknown>) => {
            updates.push(values);
            return { where: async () => [] };
          },
        }),
      };
      const db = {
        transaction: async <T>(run: (executor: typeof tx) => Promise<T>) => run(tx),
      };

      expect(await tryClaimRoom(db as never, roomId, NOW, 120_000, lane)).toBeNull();
      const expression = updates[0]?.["lastExtractionCompletedAt"] as SQL;
      const compiled = new PgDialect().sqlToQuery(expression);
      expect(compiled.params).toContain(NOW.toISOString());
      expect(compiled.params.some((value) => value instanceof Date)).toBe(false);
    },
  );

  test("does not reclaim extraction after provider_outcome_unknown", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    let executes = 0;
    const tx = {
      execute: async () =>
        ++executes === 1 ? [] : [{
        room_id: roomId,
        owner_id: "55555555-5555-4555-8555-555555555555",
        kind: "private",
        last_processed_message_id: 10,
        suspended_at: null,
        lease_token: null,
        lease_expires_at: null,
        extraction_retry_after: null,
        historical_backfill_status: "not_needed",
        historical_backfill_cursor_message_id: null,
        historical_backfill_target_message_id: null,
        stenographer_prior_conversation_limit: 10,
        prior_context_floor_message_id: 0,
        rebuild_generation: 0,
        rebuild_requested_at: null,
        rebuild_target_message_id: null,
        has_agent: true,
        upper_bound_message_id: 11,
        replay_batch_status: "failed",
        replay_batch_error_code: "provider_outcome_unknown",
        replay_through_message_id: 11,
      }],
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    expect(await tryClaimRoom(db as never, roomId, NOW)).toBeNull();
    expect(executes).toBe(2);
  });

  test.each(["live", "historical"] as const)(
    "waits for the bounded %s input-authority recheck time",
    async (lane) => {
      const roomId = "44444444-4444-4444-8444-444444444444";
      let executes = 0;
      const tx = {
        execute: async () =>
          ++executes === 1 ? [] : [{
          room_id: roomId,
          owner_id: "55555555-5555-4555-8555-555555555555",
          kind: "private",
          last_processed_message_id: 10,
          suspended_at: null,
          lease_token: null,
          lease_expires_at: null,
          extraction_retry_after: new Date(NOW.getTime() + 1),
          historical_backfill_status: lane === "historical" ? "pending" : "not_needed",
          historical_backfill_cursor_message_id: lane === "historical" ? 10 : null,
          historical_backfill_target_message_id: lane === "historical" ? 20 : null,
          stenographer_prior_conversation_limit: 10,
          prior_context_floor_message_id: 0,
          rebuild_generation: 0,
          rebuild_requested_at: null,
          rebuild_target_message_id: null,
          has_agent: true,
          upper_bound_message_id: 11,
          replay_batch_status: "failed",
          replay_batch_error_code: "input_authority_unavailable",
          replay_through_message_id: 11,
        }],
      };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

      expect(await tryClaimRoom(db as never, roomId, NOW, 120_000, lane))
        .toBeNull();
      expect(executes).toBe(2);
    },
  );

  test("reuses an expired running extraction range before a newer live head", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const batchId = "33333333-3333-4333-8333-333333333333";
    const queries: SQL[] = [];
    const insertedValues: Record<string, unknown>[] = [];
    const updatedValues: Record<string, unknown>[] = [];
    const executeResponses: unknown[] = [
      [],
      [{
        room_id: roomId,
        owner_id: "55555555-5555-4555-8555-555555555555",
        kind: "private",
        namespace_id: "66666666-6666-4666-8666-666666666666",
        last_processed_message_id: 10,
        suspended_at: null,
        lease_token: "77777777-7777-4777-8777-777777777777",
        lease_expires_at: new Date(NOW.getTime() - 1),
        extraction_retry_after: null,
        historical_backfill_status: "not_needed",
        historical_backfill_cursor_message_id: null,
        historical_backfill_target_message_id: null,
        stenographer_prior_conversation_limit: 10,
        prior_context_floor_message_id: 0,
        rebuild_generation: 0,
        rebuild_requested_at: null,
        rebuild_target_message_id: null,
        has_agent: true,
        // The expired batch stopped at 15. A newer message at 20 must not
        // change the range identity used by the replay ledger lookup.
        upper_bound_message_id: 15,
        replay_batch_status: "running",
        // A stale failure from an older execution must not excuse the
        // succeeded wire belonging to this crashed running attempt.
        replay_batch_error_code: "invalid_output",
        replay_through_message_id: 15,
      }],
      [11, 12, 13, 14, 15].map((id) => ({
        id,
        created_at: new Date(NOW.getTime() - 180_000),
        role: "user",
        content: `message-${id}`,
        content_nonempty: true,
        fingerprint: null,
        edit_revision: 0,
        transcript_origin: "main",
        originated_by: null,
        display_name: "Alice",
        handle: "alice",
        excluded_from_evidence: false,
      })),
      [11, 12, 13, 14, 15].map((id) => ({
        id,
        created_at: new Date(NOW.getTime() - 180_000),
        role: "user",
        content: `message-${id}`,
        content_nonempty: true,
        fingerprint: null,
        edit_revision: 0,
        transcript_origin: "main",
        originated_by: null,
        display_name: "Alice",
        handle: "alice",
        excluded_from_evidence: false,
      })),
    ];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(query);
        return executeResponses.shift() ?? [];
      },
      selectDistinct: () => resultBuilder(() => []),
      select: scriptedSelect([[], ...journalHistoryResponses([]), [
        {
          id: "88888888-8888-4888-8888-888888888888",
          attemptOutcome: "succeeded",
          failureCode: null,
          metadata: { operationId: batchId },
        },
      ]]),
      insert: () => resultBuilder(
        () => [{ id: batchId, attempt_count: 2 }],
        (value) => insertedValues.push(value as Record<string, unknown>),
      ),
      update: () => ({
        set: (value: Record<string, unknown>) => {
          updatedValues.push(value);
          return { where: async () => [] };
        },
      }),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    expect(await tryClaimRoom(db as never, roomId, NOW)).toBeNull();
    expect(insertedValues[0]).toMatchObject({
      roomId,
      fromMessageIdExclusive: 10,
      throughMessageIdInclusive: 15,
      lane: "live",
    });
    expect(updatedValues[0]).toMatchObject({
      status: "failed",
      errorCode: "provider_outcome_unknown",
    });
    const stateQuery = queryText(queries[1]!);
    expect(stateQuery).toContain("LEFT JOIN LATERAL");
    expect(stateQuery).toContain("rjb.status = 'running'");
    expect(stateQuery).toMatch(
      /COALESCE\(\s*replay_batch\.through_message_id_inclusive/,
    );
    const sourceQueryParameters = queries.flatMap(parameterValues);
    expect(sourceQueryParameters).toContain(15);
    expect(sourceQueryParameters).not.toContain(20);
  });

  test.each([
    { lane: "live" as const, rebuild: false, generation: 4 },
    { lane: "live" as const, rebuild: true, generation: 5 },
    { lane: "historical" as const, rebuild: false, generation: 6 },
  ])(
    "reclaims an exact unspent $lane recovery before first dispatch (rebuild=$rebuild)",
    async ({ lane, rebuild, generation }) => {
      const roomId = "44444444-4444-4444-8444-444444444444";
      const batchId = "33333333-3333-4333-8333-333333333333";
      const recoveryId = "22222222-2222-4222-8222-222222222222";
      const expiredLease = "77777777-7777-4777-8777-777777777777";
      const namespaceId = "66666666-6666-4666-8666-666666666666";
      const recoveryModel = "recovery:model";
      const queries: SQL[] = [];
      const updates: Record<string, unknown>[] = [];
      const cursor = 10;
      const through = 11;
      const state = {
        room_id: roomId,
        owner_id: "55555555-5555-4555-8555-555555555555",
        kind: "private",
        namespace_id: namespaceId,
        last_processed_message_id: lane === "live" ? cursor : 100,
        suspended_at: null,
        lease_token: expiredLease,
        lease_expires_at: new Date(NOW.getTime() - 1),
        extraction_retry_after: null,
        historical_backfill_status: lane === "historical" ? "pending" : "not_needed",
        historical_backfill_cursor_message_id: lane === "historical" ? cursor : null,
        historical_backfill_target_message_id: lane === "historical" ? 20 : null,
        stenographer_prior_conversation_limit: 10,
        prior_context_floor_message_id: 0,
        rebuild_generation: generation,
        rebuild_requested_at: rebuild ? new Date(NOW.getTime() - 60_000) : null,
        rebuild_target_message_id: rebuild ? 20 : null,
        has_agent: true,
        upper_bound_message_id: through,
        replay_batch_id: batchId,
        replay_batch_status: "running",
        replay_batch_error_code: null,
        replay_batch_attempt_count: 2,
        replay_through_message_id: through,
      };
      const executeResponses: unknown[] = [
        [],
        [state],
        [
          {
            id: through,
            created_at: new Date(NOW.getTime() - 180_000),
            role: "user",
            content: "message before recovery dispatch",
            content_nonempty: true,
            fingerprint: null,
            edit_revision: 0,
            transcript_origin: "main",
            originated_by: null,
            display_name: "Alice",
            handle: "alice",
            excluded_from_evidence: false,
          },
        ],
        [
          {
            id: through,
            created_at: new Date(NOW.getTime() - 180_000),
            role: "user",
            content: "message before recovery dispatch",
            content_nonempty: true,
            fingerprint: null,
            edit_revision: 0,
            transcript_origin: "main",
            originated_by: null,
            display_name: "Alice",
            handle: "alice",
            excluded_from_evidence: false,
          },
        ],
        [],
      ];
      const accepted = {
        version: 1,
        kind: "service",
        role: "memorySummarization",
        modelId: recoveryModel,
        inputCommitment: `hmac-sha256:${"A".repeat(43)}`,
      };
      const select = scriptedSelect([
        [{
          id: recoveryId,
          targetModelId: recoveryModel,
          claimLeaseToken: expiredLease,
          freshServiceInputs: false,
          authorizedInputDigest: null,
          authorizedAt: NOW,
        }],
        [], ...journalHistoryResponses([]), // selected Journal context
        [], // no receipt newer than the recovery observation
        [{ binding: accepted }],
        [],
      ]);
      const tx = {
        execute: async (query: SQL) => {
          queries.push(query);
          return executeResponses.shift() ?? [];
        },
        select: select,
        selectDistinct: () => resultBuilder(() => []),
        insert: () => resultBuilder(() => [{ id: batchId, attempt_count: 3 }]),
        update: () => ({
          set: (value: Record<string, unknown>) => {
            updates.push(value);
            return { where: async () => [] };
          },
        }),
      };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

      const claim = await tryClaimRoom(db as never, roomId, NOW, 120_000, lane);

      expect(claim).toMatchObject({
        batchId,
        roomId,
        lane,
        attemptCount: 3,
        manualModelRecoveryId: recoveryId,
        rebuildGeneration: rebuild ? generation : null,
      });
      expect(claim?.leaseToken).not.toBe(expiredLease);
      expect(updates.some((value) =>
        value["claimLeaseToken"] === claim?.leaseToken
        && value["claimedAt"] === NOW
      )).toBeTrue();
      expect(
        updates.some((value) => "acceptedModelBinding" in value),
      ).toBeFalse();
      const stateQuery = queries.map(queryText).find((text) =>
        text.includes("LEFT JOIN LATERAL")
      );
      expect(stateQuery).toContain("rjb.lane =");
      expect(stateQuery).toContain("rjb.status = 'running'");
    },
  );

  test("does not reclaim compaction after an uncertain provider outcome", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    let executes = 0;
    const tx = {
      execute: async () =>
        ++executes === 1 ? [] : [{
        owner_id: "55555555-5555-4555-8555-555555555555",
        kind: "private",
        suspended_at: null,
        has_agent: true,
        compaction_due_at: NOW,
        compaction_lease_token: null,
        compaction_lease_expires_at: null,
        compaction_retry_after: null,
        compaction_failure_count: 0,
        last_compaction_error_code: "provider_outcome_unknown",
      }],
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    expect(await tryClaimCompactionRoom(db as never, roomId, NOW)).toBeNull();
    expect(executes).toBe(2);
  });

  test("reclaims the exact accepted compaction plan without absorbing newer events", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const namespaceId = "55555555-5555-4555-8555-555555555555";
    const eventRows = Array.from({ length: 53 }, (_, index) => ({
      id: `${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000001`,
      room_id: roomId,
      sequence: index + 1,
      kind: "fact",
      projection_kind: "legacy",
      record_id: null,
      processing_generation: null,
      statement: `event-${index + 1}`,
      status: "active",
      supersedes_event_id: null,
      resolves_event_id: null,
    }));
    const acceptedPlan = {
      version: 1,
      owner: "ordinary",
      operationId: "compaction:frozen-operation",
      rebuildGeneration: 7,
      previousRollupId: null,
      selectedEventIds: eventRows.slice(0, 2).map((event) => event.id),
      protectedTailEventIds: eventRows.slice(2, 52).map((event) => event.id),
    };
    let executes = 0;
    const updates: Record<string, unknown>[] = [];
    const tx = {
      execute: async () =>
        ++executes === 1 ? [] : [{
        owner_id: "66666666-6666-4666-8666-666666666666",
        namespace_id: namespaceId,
        kind: "private",
        suspended_at: null,
        has_agent: true,
        compaction_due_at: NOW,
        compaction_lease_token: null,
        compaction_lease_expires_at: null,
        compaction_retry_after: null,
        compaction_failure_count: 1,
        compaction_last_attempt_known_nonusable: true,
        last_compaction_error_code: "invalid_output",
        rebuild_generation: 7,
        compaction_accepted_model_binding: { version: 1 },
        compaction_accepted_plan: acceptedPlan,
      }],
      select: scriptedSelect([
        [],
        ...journalHistoryResponses(eventRows.slice(0, 52), 53),
        [{
        id: "attempt-1",
        attemptOutcome: "succeeded",
        failureCode: null,
        metadata: { operationId: acceptedPlan.operationId },
      }],
      ]),
      update: () => ({
        set: (values: Record<string, unknown>) => {
          updates.push(values);
          return resultBuilder(() => []);
        },
      }),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    const claim = await tryClaimCompactionRoom(db as never, roomId, NOW);
    expect(claim?.modelOperationId).toBe(acceptedPlan.operationId);
    expect(claim?.plan.selectedEvents.map((event) => event.id))
      .toEqual(acceptedPlan.selectedEventIds);
    expect(claim?.plan.protectedTail.map((event) => event.id))
      .toEqual(acceptedPlan.protectedTailEventIds);
    expect(claim?.plan.protectedTail.some((event) => event.sequence === 53))
      .toBeFalse();
    expect(updates.at(-1)).toMatchObject({
      compactionLastAttemptKnownNonusable: false,
    });
  });

  test("quarantines an expired compaction lease when the prior wire outcome is not proven unusable", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const namespaceId = "55555555-5555-4555-8555-555555555555";
    const eventRows = Array.from({ length: 52 }, (_, index) => ({
      id: `${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000001`,
      room_id: roomId,
      sequence: index + 1,
      kind: "fact",
      projection_kind: "legacy",
      record_id: null,
      processing_generation: null,
      statement: `event-${index + 1}`,
      status: "active",
      supersedes_event_id: null,
      resolves_event_id: null,
    }));
    const acceptedPlan = {
      version: 1,
      owner: "ordinary",
      operationId: "compaction:crashed-operation",
      rebuildGeneration: 7,
      previousRollupId: null,
      selectedEventIds: eventRows.slice(0, 2).map((event) => event.id),
      protectedTailEventIds: eventRows.slice(2).map((event) => event.id),
    };
    let executes = 0;
    const updates: Record<string, unknown>[] = [];
    const tx = {
      execute: async () =>
        ++executes === 1 ? [] : [{
        owner_id: "66666666-6666-4666-8666-666666666666",
        namespace_id: namespaceId,
        kind: "private",
        suspended_at: null,
        has_agent: true,
        compaction_due_at: NOW,
        compaction_lease_token: "77777777-7777-4777-8777-777777777777",
        compaction_lease_expires_at: new Date(NOW.getTime() - 1),
        compaction_retry_after: null,
        compaction_failure_count: 1,
        compaction_last_attempt_known_nonusable: false,
        last_compaction_error_code: null,
        rebuild_generation: 7,
        compaction_accepted_model_binding: { version: 1 },
        compaction_accepted_plan: acceptedPlan,
      }],
      select: scriptedSelect([[], ...journalHistoryResponses(eventRows), eventRows, [{
        id: "attempt-1",
        attemptOutcome: "succeeded",
        failureCode: null,
        metadata: { operationId: acceptedPlan.operationId },
      }]]),
      update: () => ({
        set: (values: Record<string, unknown>) => {
          updates.push(values);
          return resultBuilder(() => []);
        },
      }),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    expect(await tryClaimCompactionRoom(db as never, roomId, NOW)).toBeNull();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      compactionLeaseToken: null,
      compactionLeaseExpiresAt: null,
      lastCompactionErrorCode: "provider_outcome_unknown",
    });
  });

  test.each(["selected source", "prior context", "active event"] as const)("unavailable %s records a scoped hold before reserving a batch", async (missing) => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const writes: Array<
      Readonly<{ kind: string; values?: Record<string, unknown> }>
    > = [];
    const executeResponses: unknown[] = [
      [],
      [{
        room_id: roomId,
        owner_id: "55555555-5555-4555-8555-555555555555",
        kind: "private",
        last_processed_message_id: 10,
        suspended_at: null,
        lease_token: null,
        lease_expires_at: null,
        extraction_retry_after: null,
        historical_backfill_status: "not_needed",
        historical_backfill_cursor_message_id: null,
        historical_backfill_target_message_id: null,
        stenographer_prior_conversation_limit: 10,
        prior_context_floor_message_id: 0,
        rebuild_generation: 0,
        rebuild_requested_at: null,
        rebuild_target_message_id: null,
        has_agent: true,
        upper_bound_message_id: 11,
        replay_batch_status: null,
        replay_through_message_id: null,
      }],
      [
        {
          id: 11,
          created_at: new Date(NOW.getTime() - 180_000),
          role: "user",
          content: null,
          content_nonempty: false,
          fingerprint: null,
          edit_revision: 0,
          transcript_origin: "main",
          originated_by: null,
          display_name: "Alice",
          handle: "alice",
          excluded_from_evidence: false,
        },
      ],
    ];
    const metadata = (executeResponses[2] as [{ content: string | null; content_nonempty: boolean }])[0];
    const validSource = { ...metadata, content: "Fixture evidence", content_nonempty: true };
    executeResponses[2] = [validSource];
    executeResponses.push([{ ...validSource, content: missing === "selected source" ? null : validSource.content }]);
    if (missing === "prior context") executeResponses.push([{ ...validSource, content: null }]);
    const tx = {
      execute: async () => executeResponses.shift() ?? [],
      select: scriptedSelect([[], ...journalHistoryResponses(missing === "active event" ? [{
        id: "77777777-7777-4777-8777-777777777777", room_id: roomId,
        sequence: 1, kind: "fact", projection_kind: "legacy", statement: null,
        status: "active", supersedes_event_id: null, resolves_event_id: null,
      }] : [])]),
      selectDistinct: () => resultBuilder(() => []),
      insert: () => {
        writes.push({ kind: "insert" });
        return resultBuilder(() => []);
      },
      update: () => {
        return {
          set: (values: Record<string, unknown>) => {
            writes.push({ kind: "update", values });
            return { where: async () => [] };
          },
        };
      },
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    expect(await tryClaimRoom(db as never, roomId, NOW)).toBeNull();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.kind).toBe("update");
    expect(writes[0]?.values?.["lastExtractionErrorCode"]).toBe(
      "input_authority_unavailable",
    );
    expect(writes[0]?.values?.["lastExtractionErrorAt"]).toBe(NOW);
    expect(writes[0]?.values?.["extractionRetryAfter"]).toBeInstanceOf(Date);
    expect(executeResponses).toEqual([]);
  });

  test("missing active compaction evidence records a bounded authority hold", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const updates: Record<string, unknown>[] = [];
    const metadataRows = Array.from({ length: 200 }, (_, index) => ({
      id: `${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000001`,
      room_id: roomId,
      sequence: index + 1,
      kind: "fact",
      statement_code_points: 8,
      status: "active",
      supersedes_event_id: null,
      resolves_event_id: null,
    }));
    const eventRows = metadataRows.map((row, index) => ({
      ...row,
      projection_kind: "legacy",
      record_id: null,
      processing_generation: null,
      statement: index === 0 ? null : `event-${index + 1}`,
    }));
    let executes = 0;
    const tx = {
      transaction<T>(read: (executor: object) => Promise<T>): Promise<T> { return read(this); },
      execute: async () =>
        ++executes === 1
          ? []
          : [
              {
                owner_id: "55555555-5555-4555-8555-555555555555",
                namespace_id: "66666666-6666-4666-8666-666666666666",
                kind: "private",
                suspended_at: null,
                has_agent: true,
                compaction_due_at: NOW,
                compaction_lease_token: null,
                compaction_lease_expires_at: null,
                compaction_retry_after: null,
                compaction_failure_count: 0,
                compaction_last_attempt_known_nonusable: false,
                last_compaction_error_code: null,
                last_compaction_error_at: null,
                last_compaction_error_attempt: null,
                last_compaction_error_model_id: null,
                rebuild_generation: 0,
                compaction_accepted_model_binding: null,
                compaction_accepted_plan: null,
              },
            ],
      select: scriptedSelect([
        [],
        metadataRows,
        metadataRows.slice(-50).reverse(),
        ...journalHistoryResponses(eventRows),
      ]),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
        update: () => ({
          set: (values: Record<string, unknown>) => {
            updates.push(values);
            return { where: async () => [] };
          },
        }),
    };

    expect(await tryClaimCompactionRoom(db as never, roomId, NOW)).toBeNull();
    expect(updates).toHaveLength(1);
    expect(updates[0]?.["lastCompactionErrorCode"]).toBe(
      "input_authority_unavailable",
    );
    expect(updates[0]?.["lastCompactionErrorAt"]).toBe(NOW);
    expect(updates[0]?.["compactionLeaseToken"]).toBeNull();
    expect(updates[0]?.["compactionRetryAfter"]).toBeInstanceOf(Date);
  });

  test("compaction metadata and exact selected body reads are bounded", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const metadataRows = Array.from({ length: 200 }, (_, index) => ({
      id: `${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000001`,
      room_id: roomId,
      sequence: index + 1,
      kind: "fact",
      statement_code_points: 8,
      status: "active",
      supersedes_event_id: null,
      resolves_event_id: null,
    }));
    const eventRows = metadataRows.map((row, index) => ({
      ...row,
      projection_kind: "legacy",
      record_id: null,
      processing_generation: null,
      statement: `event-${index + 1}`,
    }));
    const selectResults: unknown[][] = [
      [],
      metadataRows,
      metadataRows.slice(-50).reverse(),
      ...journalHistoryResponses(eventRows),
      [],
    ];
    const selectedFields: string[][] = [];
    const limits: unknown[] = [];
    const historyPredicates: SQL[] = [];
    let executes = 0;
    const tx = {
      transaction<T>(read: (executor: object) => Promise<T>): Promise<T> { return read(this); },
      execute: async () =>
        ++executes === 1
          ? []
          : [
              {
                owner_id: "55555555-5555-4555-8555-555555555555",
                namespace_id: "66666666-6666-4666-8666-666666666666",
                kind: "private",
                suspended_at: null,
                has_agent: true,
                compaction_due_at: NOW,
                compaction_lease_token: null,
                compaction_lease_expires_at: null,
                compaction_retry_after: null,
                compaction_failure_count: 0,
                compaction_last_attempt_known_nonusable: false,
                last_compaction_error_code: null,
                last_compaction_error_at: null,
                last_compaction_error_attempt: null,
                last_compaction_error_model_id: null,
                rebuild_generation: 0,
                compaction_accepted_model_binding: null,
                compaction_accepted_plan: null,
              },
            ],
      select: (fields: Record<string, unknown>) => {
        selectedFields.push(Object.keys(fields));
        return resultBuilder(
          () => selectResults.shift() ?? [],
          undefined,
          (property, value) => {
            if (property === "limit") limits.push(value);
            if (property === "where" && fields["plaintext_payload_bytes"]) {
              historyPredicates.push(value as SQL);
            }
          },
        );
      },
      update: () => ({ set: () => ({ where: async () => [] }) }),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    const claim = await tryClaimCompactionRoom(db as never, roomId, NOW);

    expect(claim?.plan.selectedEvents).toHaveLength(150);
    expect(claim?.plan.protectedTail).toHaveLength(50);
    expect(
      selectedFields.filter((fields) => fields.includes("statement")),
    ).toHaveLength(7);
    expect(
      selectedFields.filter((fields) =>
        fields.includes("statement_code_points"),
      ),
    ).toHaveLength(2);
    expect(limits).toContain(100_001);
    expect(limits).toContain(50);
    expect(limits.filter(limit => limit === 32)).toHaveLength(7);
    expect(historyPredicates).toHaveLength(7);
    const dialect = new PgDialect();
    const ids = eventRows.map(row => row.id);
    for (const [page, predicate] of historyPredicates.entries()) {
      const compiled = dialect.sqlToQuery(predicate);
      expect(compiled.sql).toContain("with recursive lineage");
      expect(compiled.params).toEqual([roomId, roomId, 0, 200, ...ids, roomId, page * 32, 200]);
    }
  });

  test("plans the live window from metadata before opening selected bodies", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const namespaceId = "66666666-6666-4666-8666-666666666666";
    const batchId = "33333333-3333-4333-8333-333333333333";
    const queries: SQL[] = [];
    const metadata = Array.from({ length: 6 }, (_, index) => ({
      id: 11 + index,
      created_at: new Date(NOW.getTime() - 180_000 + index),
      role: "user",
      content_nonempty: index < 5,
      fingerprint: null,
      edit_revision: 0,
      transcript_origin: "main",
      originated_by: null,
      excluded_from_evidence: false,
    }));
    const opened = metadata.slice(0, 5).map((row) => ({
      ...row,
      content: `selected-${row.id}`,
      display_name: "Alice",
      handle: "alice",
    }));
    const executeResponses: unknown[] = [
      [],
      [
        {
          room_id: roomId,
          owner_id: "55555555-5555-4555-8555-555555555555",
          namespace_id: namespaceId,
          kind: "private",
          last_processed_message_id: 10,
          suspended_at: null,
          lease_token: null,
          lease_expires_at: null,
          extraction_retry_after: null,
          historical_backfill_status: "not_needed",
          historical_backfill_cursor_message_id: null,
          historical_backfill_target_message_id: null,
          stenographer_prior_conversation_limit: 10,
          prior_context_floor_message_id: 0,
          rebuild_generation: 0,
          rebuild_requested_at: null,
          rebuild_target_message_id: null,
          has_agent: true,
          upper_bound_message_id: 16,
          replay_batch_status: null,
          replay_through_message_id: null,
        },
      ],
      metadata,
      opened,
      [],
    ];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(query);
        return executeResponses.shift() ?? [];
      },
      selectDistinct: () => resultBuilder(() => []),
      select: scriptedSelect([[], ...journalHistoryResponses([])]),
      insert: () => resultBuilder(() => [{ id: batchId, attempt_count: 1 }]),
      update: () => ({ set: () => ({ where: async () => [] }) }),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    const claim = await tryClaimRoom(db as never, roomId, NOW, undefined,
      undefined, { completedThroughMessageId: 15 });

    expect(claim?.plan.throughMessageIdInclusive).toBe(15);
    expect(claim?.sourceRows.map((row) => row.id)).toEqual([
      11, 12, 13, 14, 15,
    ]);
    const bodyQuery = queryText(queries[3]!);
    expect(bodyQuery).toContain("sm.content");
    expect(bodyQuery).toContain("sm.transcript_origin = 'main'");
  });

  test.each([
    "hidden prefix",
    "recent tail",
    "count on later page",
    "prior duplicate",
  ] as const)("plans across metadata pages with %s", async (scenario) => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const namespaceId = "66666666-6666-4666-8666-666666666666";
    const batchId = "33333333-3333-4333-8333-333333333333";
    const queries: SQL[] = [];
    const hidden = Array.from({ length: 500 }, (_, index) => ({
      id: 11 + index,
      created_at: new Date(NOW.getTime() - 180_000 + index),
      role: "tool",
      content_nonempty: true,
      fingerprint: null,
      edit_revision: 0,
      transcript_origin: "main",
      originated_by: "task",
      excluded_from_evidence: false,
    }));
    const human = {
      id: 511,
      created_at: new Date(NOW.getTime() - 180_000),
      role: "user",
      content_nonempty: true,
      fingerprint: null,
      edit_revision: 0,
      transcript_origin: "main",
      originated_by: null,
      excluded_from_evidence: false,
    };
    const first = {
      ...human,
      id: 11,
      fingerprint: scenario === "prior duplicate" ? "seen" : null,
    };
    const firstPage =
      scenario === "hidden prefix" ? hidden : [first, ...hidden.slice(1)];
    const tail = Array.from(
      { length: scenario === "count on later page" ? 4 : 1 },
      (_, i) => ({
        ...human,
        id: 511 + i,
        created_at:
          scenario === "recent tail" || scenario === "count on later page"
            ? NOW
            : human.created_at,
      }),
    );
    const expected = scenario === "hidden prefix" ? tail : [first, ...tail];
    const executeResponses: unknown[] = [
      [],
      [
        {
          room_id: roomId,
          owner_id: "55555555-5555-4555-8555-555555555555",
          namespace_id: namespaceId,
          kind: "private",
          last_processed_message_id: 10,
          suspended_at: null,
          lease_token: null,
          lease_expires_at: null,
          extraction_retry_after: null,
          historical_backfill_status: "not_needed",
          historical_backfill_cursor_message_id: null,
          historical_backfill_target_message_id: null,
          stenographer_prior_conversation_limit: 10,
          prior_context_floor_message_id: 0,
          rebuild_generation: 0,
          rebuild_requested_at: null,
          rebuild_target_message_id: null,
          has_agent: true,
          upper_bound_message_id: tail.at(-1)!.id,
          replay_batch_status: null,
          replay_through_message_id: null,
        },
      ],
      [...firstPage, ...tail],
      expected.map((row) => ({
        ...row,
        content: "Synthetic source.",
        display_name: "Alice",
        handle: "alice",
      })),
      [],
    ];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(query);
        return executeResponses.shift() ?? [];
      },
      selectDistinct: () =>
        resultBuilder(() =>
          scenario === "prior duplicate" ? [{ fingerprint: "seen" }] : [],
        ),
      select: scriptedSelect([[], ...journalHistoryResponses([])]),
      insert: () => resultBuilder(() => [{ id: batchId, attempt_count: 1 }]),
      update: () => ({ set: () => ({ where: async () => [] }) }),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    const claim = await tryClaimRoom(db as never, roomId, NOW, undefined,
      undefined, { ready: scenario !== "recent tail" });

    if (scenario === "recent tail") {
      expect(claim).toBeNull();
      expect(queries).toHaveLength(0);
    } else {
      expect(claim?.plan.throughMessageIdInclusive).toBe(tail.at(-1)!.id);
      expect(claim?.sourceRows.map((row) => row.id)).toEqual(
        expected.map((row) => row.id),
      );
      expect(claim?.plan.trigger).toBe(
        scenario === "count on later page" ? "count" : "silence",
      );
      if (scenario === "prior duplicate")
        expect(claim?.plan.conversationalMessageCount).toBe(1);
    }
  });

  test("replays an accepted range beyond one metadata page without truncating its tail", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const namespaceId = "66666666-6666-4666-8666-666666666666";
    const batchId = "33333333-3333-4333-8333-333333333333";
    const metadata = Array.from({ length: 501 }, (_, index) => ({
      id: 11 + index,
      created_at: new Date(NOW.getTime() - 180_000 + index),
      role: index < 5 ? "user" : "tool",
      content_nonempty: true,
      fingerprint: null,
      edit_revision: 0,
      transcript_origin: "main",
      originated_by: null,
      excluded_from_evidence: false,
    }));
    const opened = metadata.map((row) => ({
      ...row,
      content: `source-${row.id}`,
      display_name: "Alice",
      handle: "alice",
    }));
    const executeResponses: unknown[] = [
      [],
      [
        {
          room_id: roomId,
          owner_id: "55555555-5555-4555-8555-555555555555",
          namespace_id: namespaceId,
          kind: "private",
          last_processed_message_id: 10,
          suspended_at: null,
          lease_token: null,
          lease_expires_at: null,
          extraction_retry_after: null,
          historical_backfill_status: "not_needed",
          historical_backfill_cursor_message_id: null,
          historical_backfill_target_message_id: null,
          stenographer_prior_conversation_limit: 10,
          prior_context_floor_message_id: 0,
          rebuild_generation: 0,
          rebuild_requested_at: null,
          rebuild_target_message_id: null,
          has_agent: true,
          upper_bound_message_id: 511,
          replay_batch_id: batchId,
          replay_batch_status: "failed",
          replay_batch_error_code: "provider",
          replay_batch_attempt_count: 1,
          replay_batch_started_at: NOW,
          replay_batch_last_error_at: NOW,
          replay_batch_last_error_model_id: "test:model",
          replay_through_message_id: 511,
        },
      ],
      metadata,
      opened,
      [],
    ];
    const tx = {
      execute: async () => executeResponses.shift() ?? [],
      selectDistinct: () => resultBuilder(() => []),
      select: scriptedSelect([[], ...journalHistoryResponses([])]),
      insert: () => resultBuilder(() => [{ id: batchId, attempt_count: 2 }]),
      update: () => ({ set: () => ({ where: async () => [] }) }),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    const claim = await tryClaimRoom(db as never, roomId, NOW);

    expect(claim?.plan.throughMessageIdInclusive).toBe(511);
    expect(claim?.sourceRows).toHaveLength(501);
    expect(claim?.sourceRows.at(-1)?.id).toBe(511);
  });

  test("uses JavaScript trim semantics for metadata and exact body recheck", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const namespaceId = "66666666-6666-4666-8666-666666666666";
    const batchId = "33333333-3333-4333-8333-333333333333";
    const whitespace = ["\t\n", "\u00a0\ufeff"];
    const metadata = [
      ...whitespace.map((_, index) => ({
        id: 11 + index,
        created_at: new Date(NOW.getTime() - 180_000 + index),
        role: "assistant",
        content_nonempty: false,
        fingerprint: null,
        edit_revision: 0,
        transcript_origin: "main",
        originated_by: null,
        excluded_from_evidence: false,
      })),
      ...Array.from({ length: 5 }, (_, index) => ({
        id: 13 + index,
        created_at: new Date(NOW.getTime() - 180_000 + index),
        role: "user",
        content_nonempty: true,
        fingerprint: null,
        edit_revision: 0,
        transcript_origin: "main",
        originated_by: null,
        excluded_from_evidence: false,
      })),
    ];
    const opened = metadata.map((row, index) => ({
      ...row,
      content:
        index < whitespace.length ? whitespace[index]! : `human-${row.id}`,
      display_name: "Alice",
      handle: "alice",
    }));
    const executeResponses: unknown[] = [
      [],
      [
        {
          room_id: roomId,
          owner_id: "55555555-5555-4555-8555-555555555555",
          namespace_id: namespaceId,
          kind: "private",
          last_processed_message_id: 10,
          suspended_at: null,
          lease_token: null,
          lease_expires_at: null,
          extraction_retry_after: null,
          historical_backfill_status: "not_needed",
          historical_backfill_cursor_message_id: null,
          historical_backfill_target_message_id: null,
          stenographer_prior_conversation_limit: 10,
          prior_context_floor_message_id: 0,
          rebuild_generation: 0,
          rebuild_requested_at: null,
          rebuild_target_message_id: null,
          has_agent: true,
          upper_bound_message_id: 17,
          replay_batch_status: null,
          replay_through_message_id: null,
        },
      ],
      metadata,
      opened,
      [],
    ];
    const tx = {
      execute: async () => executeResponses.shift() ?? [],
      selectDistinct: () => resultBuilder(() => []),
      select: scriptedSelect([[], ...journalHistoryResponses([])]),
      insert: () => resultBuilder(() => [{ id: batchId, attempt_count: 1 }]),
      update: () => ({ set: () => ({ where: async () => [] }) }),
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    const claim = await tryClaimRoom(db as never, roomId, NOW);

    expect(claim?.plan.conversationalMessageCount).toBe(5);
    expect(
      [11, 12].map(
        (id) => claim?.sourceRows.find((row) => row.id === id)?.text,
      ),
    ).toEqual(whitespace);
  });

  test("historical initialization casts its nullable completion timestamp", async () => {
    const historical = recordingDb();

    await initializeHistoricalBackfills({
      db: historical.db as never,
      now: NOW,
    });

    expect(historical.queries).toHaveLength(1);
    const initialization = queryText(historical.queries[0]!);
    expect(initialization).toContain(
      "THEN 2026-07-27T12:00:00.000Z::timestamptz",
    );
    expect(parameterValues(historical.queries[0]!)).toContain(
      NOW.toISOString(),
    );
  });

  test("dirty rebuild preparation captures privacy-bounded cursors exactly once", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const queries: SQL[] = [];
    const deletedTables: unknown[] = [];
    const updatedValues: Record<string, unknown>[] = [];
    const executeResponses: unknown[] = [
      [],
      [],
      [{
        rebuild_generation: 3,
        rebuild_requested_at: NOW.toISOString(),
        rebuild_target_message_id: null,
      }],
    ];
    const selectResponses: unknown[][] = [
      [{ joined_at: NOW }],
      [{ start_cursor: 10, target_cursor: 25 }],
      [{ lastProcessedMessageId: 10 }],
    ];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(query);
        return executeResponses.shift() ?? [];
      },
      delete: (table: unknown) => {
        deletedTables.push(table);
        return { where: async () => [] };
      },
      update: () => ({
        set: (values: Record<string, unknown>) => {
          updatedValues.push(values);
          return { where: async () => [] };
        },
      }),
      select: scriptedSelect(selectResponses),
    };
    const db = {
      select: scriptedSelect([[{ room_id: roomId }]]),
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    expect(
      await prepareNextJournalRebuild({ db: db as never, now: NOW }),
    ).toBe(roomId);

    expect(selectResponses).toEqual([]);
    expect(updatedValues).toHaveLength(1);
    expect(updatedValues[0]?.["lastProcessedMessageId"]).toBe(10);
    expect(updatedValues[0]?.["rebuildTargetMessageId"]).toBe(25);
    expect(updatedValues[0]?.["updatedAt"]).toBe(NOW);
    expect(deletedTables).toEqual([
      roomEventRollups,
      roomEvents,
      roomJournalBatches,
    ]);
  });

  test("candidate scans use typed builders while historical initialization stays parameter-safe", async () => {
    const extraction = recordingDb();
    const historical = recordingDb();
    const compaction = recordingDb();

    await claimNextExtraction({
      db: extraction.db as never,
      now: NOW,
    });
    await claimNextCompaction({
      db: compaction.db as never,
      now: NOW,
    });
    await claimNextHistoricalExtraction({
      db: historical.db as never,
      now: NOW,
    });

    expect(extraction.typedSelects()).toBeGreaterThan(0);
    expect(historical.typedSelects()).toBeGreaterThan(0);
    expect(compaction.typedSelects()).toBeGreaterThan(0);
    expect(extraction.queries).toEqual([]);
    expect(historical.queries).toHaveLength(1);
    expect(compaction.queries).toEqual([]);
    const initializationParams = parameterValues(historical.queries[0]!);
    expect(initializationParams).toContain(NOW.toISOString());
    expect(initializationParams.some((param) => param instanceof Date)).toBe(false);
  });

  test("event inserts expand source message IDs as typed integer-array elements", async () => {
    const queries: SQL[] = [];
    const responses: unknown[] = [
      [],
      [{
        lease_token: "11111111-1111-4111-8111-111111111111",
        suspended_at: null,
        has_agent: true,
      }],
      [{ id: 101 }, { id: 102 }],
      [],
      [{ id: "22222222-2222-4222-8222-222222222222" }],
      [],
      [],
    ];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(query);
        return responses.shift() ?? [];
      },
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };
    const claim: ExtractionClaim = {
      batchId: "33333333-3333-4333-8333-333333333333",
      roomId: "44444444-4444-4444-8444-444444444444",
      ownerId: "55555555-5555-4555-8555-555555555555",
      leaseToken: "11111111-1111-4111-8111-111111111111",
      attemptCount: 1,
      lane: "live",
      plan: {
        fromMessageIdExclusive: 100,
        throughMessageIdInclusive: 102,
        trigger: "count",
        sourceRows: [],
        coveredMessageIds: [101, 102],
        conversationalMessageCount: 2,
        newestEligibleSourceAt: NOW,
      },
      sourceRows: [],
      priorContextRows: [],
      latestRollup: null,
      visibleEvents: [],
    };

    await publishLegacyExtractionBeforeRecordCutoverForTests({
      claim,
      operations: [{
        op: "append",
        kind: "fact",
        statement: "A durable synthetic fact.",
        sourceMessageIds: [101, 102],
      }],
      modelId: "test:model",
      now: NOW,
      db: db as never,
    });

    const insertParams = queries
      .map(parameterValues)
      .find((params) => params.includes("A durable synthetic fact."));
    expect(insertParams).toBeDefined();
    expect(insertParams).toContain(101);
    expect(insertParams).toContain(102);
    expect(
      insertParams?.some((param) => Array.isArray(param)),
    ).toBe(false);
  });

  test("historical claims retain their durable cursor, lane, and known-nonusable proof", async () => {
    const roomId = "44444444-4444-4444-8444-444444444444";
    const batchId = "33333333-3333-4333-8333-333333333333";
    const queries: SQL[] = [];
    const executeResponses: unknown[] = [
      [],
      [{
        room_id: roomId,
        owner_id: "55555555-5555-4555-8555-555555555555",
        kind: "private",
        last_processed_message_id: 100,
        suspended_at: null,
        lease_token: null,
        lease_expires_at: null,
        extraction_retry_after: null,
        historical_backfill_status: "pending",
        historical_backfill_cursor_message_id: 10,
        historical_backfill_target_message_id: 20,
        stenographer_prior_conversation_limit: 10,
        prior_context_floor_message_id: 0,
        has_agent: true,
        upper_bound_message_id: 11,
        replay_batch_id: batchId,
        replay_batch_status: "failed",
        replay_batch_error_code: "invalid_output",
        replay_through_message_id: 11,
      }],
      [
        {
          id: 11,
          created_at: "2026-07-27T11:00:00.000Z",
          role: "user",
          content: "An old decision.",
          content_nonempty: true,
          fingerprint: null,
          edit_revision: 0,
          transcript_origin: "main",
          originated_by: null,
          display_name: "Alice",
          handle: "alice",
          excluded_from_evidence: false,
        },
      ],
      [
        {
          id: 11,
          created_at: "2026-07-27T11:00:00.000Z",
          role: "user",
          content: "An old decision.",
          content_nonempty: true,
          fingerprint: null,
          edit_revision: 0,
          transcript_origin: "main",
          originated_by: null,
          display_name: "Alice",
          handle: "alice",
          excluded_from_evidence: false,
        },
      ],
      [{
        id: 9,
        created_at: "2026-07-27T10:59:00.000Z",
        role: "assistant",
        content: "Earlier context.",
        fingerprint: null,
        transcript_origin: "main",
        originated_by: null,
        display_name: "Ada",
        handle: "ada",
        excluded_from_evidence: false,
      }],
    ];
    const selectResponses: unknown[][] = [[], ...journalHistoryResponses([]), []];
    const insertedValues: unknown[] = [];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(query);
        return executeResponses.shift() ?? [];
      },
      select: scriptedSelect(selectResponses),
      selectDistinct: scriptedSelect(selectResponses),
      insert: () => resultBuilder(
        () => [{
          id: batchId,
          attempt_count: 1,
        }],
        (value) => insertedValues.push(value),
      ),
      update: () => ({
        set: () => ({ where: async () => [] }),
      }),
    };
    const db = {
      execute: async (query: SQL) => {
        queries.push(query);
        return [];
      },
      select: scriptedSelect([[{ room_id: roomId }]]),
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };

    const claimed = await tryClaimRoom(db as never, roomId, NOW, undefined,
      "historical");
    expect(claimed?.lane).toBe("historical");
    expect(claimed?.previousModelResultKnownNonusable).toBeTrue();
    expect(claimed?.plan.fromMessageIdExclusive).toBe(10);
    expect(claimed?.plan.throughMessageIdInclusive).toBe(11);
    expect(claimed?.sourceRows[0]?.text).toBe("An old decision.");
    expect(claimed?.priorContextRows[0]?.text).toBe("Earlier context.");
    const stateQuery = queries.map(queryText).find((text) =>
      text.includes("stenographer_prior_conversation_limit")
    );
    expect(stateQuery).toContain("stenographer_prior_conversation_limit");
    expect(stateQuery).toContain("prior_batch.lane =");
    expect(insertedValues).toEqual([expect.objectContaining({
      roomId,
      extractorVersion: "m219-v1",
      lane: "historical",
    })]);
  });

  test("historical publish advances and completes only the historical cursor", async () => {
    const queries: SQL[] = [];
    const leaseToken = "11111111-1111-4111-8111-111111111111";
    const responses: unknown[] = [
      [],
      [{ lease_token: leaseToken, suspended_at: null, has_agent: true }],
      [],
      [],
      [],
    ];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(query);
        return responses.shift() ?? [];
      },
    };
    const db = {
      transaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
        run(tx),
    };
    const claim: ExtractionClaim = {
      batchId: "33333333-3333-4333-8333-333333333333",
      roomId: "44444444-4444-4444-8444-444444444444",
      ownerId: "55555555-5555-4555-8555-555555555555",
      leaseToken,
      attemptCount: 1,
      lane: "historical",
      plan: {
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 20,
        trigger: "silence",
        sourceRows: [],
        coveredMessageIds: [],
        conversationalMessageCount: 0,
        newestEligibleSourceAt: null,
      },
      sourceRows: [],
      priorContextRows: [],
      latestRollup: null,
      visibleEvents: [],
    };

    const result = await publishLegacyExtractionBeforeRecordCutoverForTests({
      claim,
      operations: [],
      modelId: "test:model",
      now: NOW,
      db: db as never,
    });

    expect(result).toEqual({ published: true, eventsWritten: 0 });
    const stateUpdate = queries.map(queryText).find((text) =>
      text.includes("WITH latest_rollup"),
    );
    expect(stateUpdate).toContain(
      "historical_backfill_cursor_message_id = GREATEST",
    );
    expect(stateUpdate).toContain("historical_backfill_status = CASE");
    expect(stateUpdate).not.toContain(
      "last_processed_message_id = GREATEST",
    );
  });

  test("paginates past twenty waiting rooms before claiming a healthy room", async () => {
    const waiting = Array.from({ length: 20 }, (_, index) => ({
      room_id: `${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000001`,
    }));
    const healthyRoomId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const expected = { roomId: healthyRoomId } as ExtractionClaim;
    let transactions = 0;
    const db = {
      select: scriptedSelect([waiting, [{ room_id: healthyRoomId }]]),
      transaction: async () => {
        transactions += 1;
        return transactions <= waiting.length ? null : expected;
      },
    };

    const claim = await claimNextExtraction({
      db: db as never,
      now: NOW,
      candidateLimit: 20,
      claimRoom: async () => {
        transactions += 1;
        return transactions <= waiting.length ? null : expected;
      },
    });

    expect(claim).toBe(expected);
    expect(transactions).toBe(21);
  });

  test("retains a bounded continuation past two waiting-room pages", async () => {
    const waiting = Array.from({ length: 40 }, (_, index) => ({
      room_id: `${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000002`,
    }));
    const healthyRoomId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const expected = { roomId: healthyRoomId } as ExtractionClaim;
    let transactions = 0;
    const db = {
      select: scriptedSelect([
        waiting.slice(0, 20),
        waiting.slice(20),
        [{ room_id: healthyRoomId }],
      ]),
      transaction: async () => {
        transactions += 1;
        return transactions <= waiting.length ? null : expected;
      },
    };

    expect(
      await claimNextExtraction({
        db: db as never,
        now: NOW,
        candidateLimit: 20,
        claimRoom: async () => {
          transactions += 1;
          return transactions <= waiting.length ? null : expected;
        },
      }),
    ).toBeNull();
    expect(
      await claimNextExtraction({
        db: db as never,
        now: NOW,
        candidateLimit: 20,
        claimRoom: async () => {
          transactions += 1;
          return transactions <= waiting.length ? null : expected;
        },
      }),
    ).toBe(expected);
    expect(transactions).toBe(41);
  });
});

test("compaction discovery excludes ineligible Rooms before applying the candidate page", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const { compactionCandidateRooms } =
    await import("../../src/stenographer/repository");
  const statements: string[] = [];
  const mockDb = drizzle.mock({
    logger: {
      logQuery: (query: string) => {
        statements.push(query);
      },
    },
  });
  // drizzle.mock has no client. It compiles/logs the real query before rejecting
  // execution, so this checks SQL without starting or connecting to a database.
  try {
    await compactionCandidateRooms(mockDb as never, NOW, 20);
  } catch {
    /* no mock client */
  }
  expect(statements).toHaveLength(1);
  const query = statements[0]!;
  expect(query).toContain('"rooms"."kind" not in');
  expect(query).toContain('"room_journal_state"."suspended_at" is null');
  expect(query).toContain("exists (select");
  expect(query).toContain('"actors"."kind" =');
  expect(query.indexOf('"actors"."kind" =')).toBeLessThan(
    query.indexOf(" limit "),
  );
});
