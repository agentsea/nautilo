import { describe, expect, test } from "bun:test";

import {
  DurableSleepOrganizationUnavailableError,
  type DurableSleepClaim,
} from "@nautilo/reflection";
import type { DurableRecordPublication } from "@nautilo/reflection/durable";

import {
  admitSemanticWorkWithinTransaction,
  createHmacRecordSemanticCommitmentPort,
  indexSemanticSourceDependenciesWithinTransaction,
  manualRecoveryConnectedFamilyRoots,
  PostgresSemanticWorkStore,
  reflectionManualRecoveryFamilyKey,
} from "../../src/server/postgres-semantic-work-store";
import {
  verifyRecordProductPostgresHandle,
  type RecordProductPostgresConnection,
  type RecordProductPostgresExecutor,
  type RecordProductPostgresRow,
  type RecordProductPostgresScalar,
} from "../../src/server/product-postgres";

type Query = Readonly<{
  statement: string;
  parameters?: readonly RecordProductPostgresScalar[];
}>;

function normalizedSql(statement: string): string {
  return statement.replaceAll('"', "").replaceAll(/\s+/g, " ").trim().toLowerCase();
}

function publication(
  predecessor = false,
  structuralHeight = 0,
): DurableRecordPublication {
  return {
    record: {
      recordRef: "record:new",
      lifecycle: "current",
      structuralHeight,
      processingGeneration: 1,
      semantic: {
        observedContentFingerprint: "sha256:record",
        posture: "derived",
        statement: "not persisted in semantic work",
        sourceDependencies: [{
          sourceKind: "memory",
          logicalSourceRef: "memory:private-value",
          observedRevision: "2",
          observedContentFingerprint: "sha256:memory",
          terminalAuthorityLeafHandle: "namespace:private",
          authorityBearing: true,
        }],
        anchors: [],
        childRecordRefs: [],
        producer: { producerRef: "organizer", policyVersion: "v1" },
        terminalAuthorityLeafHandles: ["namespace:private"],
      },
    },
    ...(predecessor
      ? { predecessor: { recordRef: "record:old", relation: "supersedes" as const } }
      : {}),
    idempotencyKey: "publication:one",
    publicationBindingRef: "binding:one",
  };
}

async function verifiedConnection(
  query: RecordProductPostgresConnection["query"],
): Promise<Readonly<{
  handle: Awaited<ReturnType<typeof verifyRecordProductPostgresHandle>>;
  queries: Query[];
}>> {
  const queries: Query[] = [];
  const connection: RecordProductPostgresConnection = {
    async query<Row extends RecordProductPostgresRow>(
      statement: string,
      parameters?: readonly RecordProductPostgresScalar[],
    ) {
      if (statement.startsWith("SELECT current_user")) {
        return [{
          current_role: "nautilo",
          session_role: "nautilo",
        }] as unknown as Row[];
      }
      queries.push({ statement, ...(parameters === undefined ? {} : { parameters }) });
      if (normalizedSql(statement).includes(" as proof_demand")) return [];
      return query<Row>(statement, parameters);
    },
    async transaction<Result>(callback: (tx: RecordProductPostgresExecutor) => Promise<Result>) {
      return callback(connection);
    },
  };
  return { handle: await verifyRecordProductPostgresHandle(connection), queries };
}

describe("PostgreSQL semantic work commitments and admission", () => {
  test.each([255, 256, 257])(
    "deduplicates %i distinct commitments before writing bounded dependency-index pages",
    async (distinctCount) => {
      const queries: Query[] = [];
      const tx: RecordProductPostgresExecutor = {
        async query<Row extends RecordProductPostgresRow>(
          statement: string,
          parameters?: readonly RecordProductPostgresScalar[],
        ) {
          queries.push({
            statement,
            ...(parameters === undefined ? {} : { parameters }),
          });
          return [] as Row[];
        },
      };
      const commitments = Array.from({ length: distinctCount }, (_, index) => {
        const commitment = new Uint8Array(32);
        commitment[0] = Math.floor(index / 256);
        commitment[1] = index % 256;
        return commitment;
      });

      await indexSemanticSourceDependenciesWithinTransaction(tx, {
        recordRef: "record:large-journal-window",
        sourceDependencyCommitments: [
          ...commitments,
          commitments[0]!,
          commitments.at(-1)!,
        ],
      });

      expect(queries).toHaveLength(distinctCount > 256 ? 2 : 1);
      const pageSizes = queries.map((query) =>
        query.parameters?.filter((parameter) => parameter instanceof Uint8Array)
          .length ?? 0
      );
      expect(pageSizes).toEqual(
        distinctCount > 256 ? [256, 1] : [distinctCount],
      );
      expect(queries.every((query) => normalizedSql(query.statement).includes(
        "insert into reflection_record_source_dependency_index",
      ))).toBeTrue();
    },
  );

  test("keeps a contended manual recovery family held without advisory locks", async () => {
    const now = new Date("2026-11-27T10:05:00.000Z");
    const observedThrough = new Date(now.getTime() - 1_000);
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("from reflection_record_semantic_work inner join reflection_records")) {
        const binding = {
          version: 1,
          kind: "service",
          role: "memoryReflection",
          modelId: "surplus:synthetic-model",
          inputCommitment: `hmac-sha256:${"W".repeat(43)}`,
        };
        const rows = [
          {
            record_id: "record:a", accepted_model_binding: binding,
            manual_recovery_id: null, family_key: "binding:shared",
            binding_key: "binding:shared", eligible: true,
          },
          {
            record_id: "record:b", accepted_model_binding: binding,
            manual_recovery_id: null, family_key: "binding:shared",
            binding_key: "binding:shared", eligible: true,
          },
          {
            record_id: "record:c",
            accepted_model_binding: null,
            manual_recovery_id: "11111111-1111-4111-8111-111111111111",
            family_key: "recovery:11111111-1111-4111-8111-111111111111",
            binding_key: null,
            eligible: true,
          },
          {
            record_id: "record:d",
            accepted_model_binding: null,
            manual_recovery_id: "11111111-1111-4111-8111-111111111111",
            family_key: "recovery:11111111-1111-4111-8111-111111111111",
            binding_key: null,
            eligible: true,
          },
        ];
        return (normalized.includes("for update") ? [rows[0], rows[2]] : rows) as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(25)),
      clock: () => now,
    });

    expect(await store.requestManualProviderRecovery({
      now,
      observedThrough,
      authorizedBy: "operator:one",
      modelId: "surplus:synthetic-model",
    })).toEqual({ queued: 0, held: 4 });
    expect(normalizedSql(value.queries[0]!.statement)).not.toContain("for update");
    expect(normalizedSql(value.queries[2]!.statement)).toContain(
      "for update of reflection_record_semantic_work skip locked",
    );
    expect(value.queries.every(query => !query.statement.includes("pg_advisory"))).toBeTrue();
  });

  test("holds both observed families when a lock-time binding changed", async () => {
    const now = new Date("2026-11-27T10:05:30.000Z");
    const observedThrough = new Date(now.getTime() - 1_000);
    const binding = (marker: string) => ({
      version: 1,
      kind: "service",
      role: "memoryReflection",
      modelId: "surplus:synthetic-model",
      inputCommitment: `hmac-sha256:${marker.repeat(43)}`,
    });
    const before = binding("X");
    const after = binding("Y");
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("from reflection_record_semantic_work inner join reflection_records")) {
        return (normalized.includes("for update")
          ? [
              {
                record_id: "record:a", accepted_model_binding: after,
                manual_recovery_id: null, family_key: "binding:after",
              },
              {
                record_id: "record:b", accepted_model_binding: before,
                manual_recovery_id: null, family_key: "binding:before",
              },
            ]
          : [
              {
                record_id: "record:a", accepted_model_binding: before,
                manual_recovery_id: null, family_key: "binding:before",
                binding_key: "binding:before", eligible: true,
              },
              {
                record_id: "record:b", accepted_model_binding: before,
                manual_recovery_id: null, family_key: "binding:before",
                binding_key: "binding:before", eligible: true,
              },
            ]) as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(29)),
      clock: () => now,
    });

    expect(await store.requestManualProviderRecovery({
      now,
      observedThrough,
      authorizedBy: "operator:one",
      modelId: "surplus:synthetic-model",
    })).toEqual({ queued: 0, held: 2 });
    expect(value.queries).toHaveLength(3);
  });

  test("binds each manual recovery candidate set as one PostgreSQL array", async () => {
    const now = new Date("2026-11-27T10:06:00.000Z");
    const observedThrough = new Date(now.getTime() - 1_000);
    const recordRef = "record:large-set-control";
    const row = {
      record_id: recordRef,
      generation: 8,
      completed_generation: 0,
      change_reason: "dependency_lost",
      stage: "organization",
      accepted_model_binding: null,
      accepted_model_binding_generation: null,
      organizer_proposal_checkpoint: null,
      manual_recovery_id: null,
      manual_recovery_source_generation: null,
      manual_recovery_service_model_id: null,
      manual_recovery_spent_at: null,
      updated_at: observedThrough,
      state: "quarantined",
      completion_outcome: null,
      failure_code: "candidate_unavailable",
      failure_detail: "candidate_selection_invalid",
      lifecycle: "current",
      disposition: "available",
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("from reflection_record_semantic_work inner join reflection_records")) {
        return [row] as unknown as Row[];
      }
      if (normalized.includes("from reflection_record_publications")
        || normalized.includes("from reflection_record_authority_reconciliations")) {
        return [] as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(28)),
      clock: () => now,
    });

    expect(await store.requestManualProviderRecovery({
      now,
      observedThrough,
      authorizedBy: "operator:one",
      modelId: "surplus:synthetic-model",
    })).toEqual({ queued: 0, held: 1 });
    const boundedPredicates = value.queries.slice(1, 4);
    expect(boundedPredicates).toHaveLength(3);
    for (const query of boundedPredicates) {
      const arrayParameter = normalizedSql(query.statement).match(/= any\(\$(\d+)::text\[\]\)/);
      expect(arrayParameter).not.toBeNull();
      expect(query.parameters?.[Number(arrayParameter![1]) - 1]).toEqual([recordRef]);
    }
  });

  test.each([
    ["quarantined", true, 8],
    ["complete", true, 9],
    ["quarantined", false, undefined],
    ["complete", false, undefined],
  ] as const)("tracks exactly the admitted generation for a %s family with request identity %s", async (state, tracked, expected) => {
    const now = new Date("2026-11-27T10:06:00.000Z");
    const observedThrough = new Date(now.getTime() - 1000);
    const requestId = "587ef2fb-6312-441f-97ba-6282fdf6e220";
    const fresh = state === "complete";
    const row = {
      record_id: "record:progress", state, generation: 8, completed_generation: fresh ? 8 : 0,
      stage: "organization", change_reason: "created", updated_at: observedThrough,
      lifecycle: "current", disposition: "available", lease_token: null,
      completion_outcome: fresh ? "provider_outcome_unknown" : null,
      failure_code: fresh ? null : "authority_unavailable", failure_detail: null,
      manual_recovery_id: null, organizer_proposal_checkpoint: null,
      accepted_model_binding: fresh ? {
        version: 1, kind: "service", role: "memoryReflection", modelId: "surplus:synthetic-model",
        inputCommitment: `hmac-sha256:${"P".repeat(43)}`,
      } : null,
      accepted_model_binding_generation: fresh ? 8 : null, eligible: true,
      family_key: "record:progress", binding_key: null,
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(statement: string) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("from reflection_record_semantic_work inner join reflection_records")
        || normalized.startsWith("select generation, change_reason, state from reflection_record_semantic_work")) {
        return [row] as unknown as Row[];
      }
      if (normalized.startsWith("update reflection_record_semantic_work set")) {
        return [{ record_id: row.record_id }] as unknown as Row[];
      }
      if (normalized.includes("from reflection_record_publications")
        || normalized.includes("from reflection_record_authority_reconciliations")
        || normalized.includes("reflection_record_semantic_work_admissions")) return [] as Row[];
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({ handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(28)), clock: () => now });
    expect(await store.requestManualProviderRecovery({
      now, observedThrough, authorizedBy: "operator:one", modelId: "surplus:synthetic-model",
      ...(tracked ? { requestId } : {}),
    })).toEqual({ queued: 1, held: 0 });
    const mutation = value.queries.at(-1)!;
    const query = normalizedSql(mutation.statement);
    const assigned = (field: string) => {
      const parameter = query.match(new RegExp(field + " = \\$(\\d+)"));
      return parameter ? mutation.parameters?.[Number(parameter[1]) - 1] : undefined;
    };
    expect(assigned("last_recovery_request_id")).toBe(tracked ? requestId : undefined);
    expect(assigned("last_recovery_generation")).toBe(expected);
    expect(assigned("manual_recovery_id")).not.toBe(requestId);
    if (fresh) {
      expect(assigned("manual_recovery_source_generation")).toBe(8);
      expect(assigned("manual_recovery_id")).toBeString();
    } else {
      expect(query).not.toContain("manual_recovery_id =");
      expect(query).toContain("recover_after =");
    }
  });

  test("cohorts exact service operations but isolates legacy service rows", () => {
    const binding = {
      version: 1 as const,
      kind: "service" as const,
      role: "memoryReflection" as const,
      modelId: "model:old",
      inputCommitment: `hmac-sha256:${"L".repeat(43)}`,
    };
    expect(reflectionManualRecoveryFamilyKey({ recordRef: "record:a", binding }))
      .toBe(reflectionManualRecoveryFamilyKey({ recordRef: "record:b", binding }));
    expect(reflectionManualRecoveryFamilyKey({
      recordRef: "record:a",
      binding: { kind: "service", modelId: "model:legacy" },
    })).not.toBe(reflectionManualRecoveryFamilyKey({
      recordRef: "record:b",
      binding: { kind: "service", modelId: "model:legacy" },
    }));
    expect(reflectionManualRecoveryFamilyKey({
      recordRef: "record:human",
      binding: { ...binding, kind: "human" },
    })).toBeNull();
  });

  test("finds a connected paid family larger than the JavaScript call stack", () => {
    const rowCount = 70_000;
    const binding = (index: number) => ({
      version: 1 as const,
      kind: "service" as const,
      role: "memoryReflection" as const,
      modelId: "model:old",
      inputCommitment: `hmac-sha256:${String(index).padStart(43, "A")}`,
    });
    const rows = Array.from({ length: rowCount }, (_, index) => ({
      record_id: `record:${index}`,
      manual_recovery_id: `recovery:${index % 2 === 0 ? index : index - 1}`,
      accepted_model_binding: binding(index === 0
        ? 0
        : index % 2 === 0 ? index - 1 : index),
    }));

    const roots = manualRecoveryConnectedFamilyRoots(rows);

    expect(roots.size).toBe(rowCount);
    expect(new Set(roots.values()).size).toBe(1);
  });

  test("uses domain-separated stable HMACs without exposing source identity", () => {
    const commitments = createHmacRecordSemanticCommitmentPort(
      new Uint8Array(32).fill(17),
    );
    const first = commitments.sourceDependency({
      sourceKind: "memory",
      logicalSourceRef: "memory:private-value",
    });
    const replay = commitments.sourceDependency({
      sourceKind: "memory",
      logicalSourceRef: "memory:private-value",
    });
    const changed = commitments.sourceDependency({
      sourceKind: "memory",
      logicalSourceRef: "memory:other",
    });
    expect(first).toEqual(replay);
    expect(first).not.toEqual(changed);
    expect(first.byteLength).toBe(32);
    expect(new TextDecoder().decode(first)).not.toContain("private-value");
    expect(commitments.sourceChange({
      sourceKind: "memory",
      logicalSourceRef: "memory:private-value",
      changeRef: "revision:2",
    })).not.toEqual(first);
    expect(commitments.recordChange({
      recordRef: "record:private-value",
      changeRef: "superseded:record:new",
    })).not.toEqual(first);
    expect(Buffer.from(commitments.publication({ publication: publication() })).toString("hex"))
      .toBe("8b4c2538a55f5f55d9ec04385e28b95f7ba96830904ee2d775f86a5ea6a40e3d");
    expect(commitments.promotionBootstrap({
      recordRef: "record:one",
      processingGeneration: 1,
    })).not.toEqual(commitments.bootstrap({
      recordRef: "record:one",
      processingGeneration: 1,
    }));
    expect(commitments.candidatePolicyRecovery({
      recordRef: "record:one",
      processingGeneration: 1,
      policyVersion: "authority-aware-parent-normalization-v1",
    })).not.toEqual(commitments.bootstrap({
      recordRef: "record:one",
      processingGeneration: 1,
    }));
    const projectionRefresh = commitments.projectionRefresh({
      recordRef: "record:one",
      processingGeneration: 1,
      completedWorkGeneration: 4,
      policyVersion: "room-anchor-v1",
    });
    expect(projectionRefresh).not.toEqual(commitments.projectionRefresh({
      recordRef: "record:one",
      processingGeneration: 1,
      completedWorkGeneration: 5,
      policyVersion: "room-anchor-v1",
    }));
    expect(projectionRefresh).not.toEqual(commitments.candidatePolicyRecovery({
      recordRef: "record:one",
      processingGeneration: 1,
      policyVersion: "room-anchor-v1",
    }));
    const manualRecovery = commitments.manualRecovery({
      recordRef: "record:one",
      sourceGeneration: 4,
      recoveryId: "11111111-1111-4111-8111-111111111111",
      authorizedBy: "22222222-2222-4222-8222-222222222222",
      observedThrough: new Date("2026-11-27T10:00:00.000Z"),
    });
    expect(manualRecovery).not.toEqual(commitments.manualRecovery({
      recordRef: "record:one",
      sourceGeneration: 4,
      recoveryId: "11111111-1111-4111-8111-111111111111",
      authorizedBy: "22222222-2222-4222-8222-222222222222",
      observedThrough: new Date("2026-11-27T10:00:00.001Z"),
    }));
    expect(manualRecovery).not.toEqual(projectionRefresh);
    const parents = [
      { recordRef: "record:parent-b", processingGeneration: 2 },
      { recordRef: "record:parent-a", processingGeneration: 1 },
    ];
    const conflict = commitments.parentConflict({
      childRecordRef: "record:child",
      parents,
    });
    expect(conflict).toEqual(commitments.parentConflict({
      childRecordRef: "record:child",
      parents: [...parents].reverse(),
    }));
    expect(commitments.parentConflictRebuild({
      childRecordRef: "record:child",
      supportRecordRef: "record:support",
      parents,
    })).not.toEqual(conflict);
  });

  test("replays exact changes and assigns one next generation per distinct change", async () => {
    const receipts = new Map<string, number>();
    let generation: number | undefined;
    let reason = "created";
    let state = "due";
    let lastWorkMutationParameters: readonly RecordProductPostgresScalar[] = [];
    let lastWorkMutationStatement = "";
    const tx: RecordProductPostgresExecutor = {
      async query<Row extends RecordProductPostgresRow>(
        statement: string,
        parameters?: readonly RecordProductPostgresScalar[],
      ) {
        if (statement.includes("pg_advisory_xact_lock")) return [];
        const normalized = normalizedSql(statement);
        if (normalized.includes("select assigned_generation")) {
          const commitment = Buffer.from(parameters?.[1] as Uint8Array).toString("hex");
          const assigned = receipts.get(commitment);
          return (assigned === undefined ? [] : [{ assigned_generation: assigned }]) as unknown as Row[];
        }
        if (normalized.includes("select generation") && normalized.includes("for update")) {
          return (generation === undefined ? [] : [{ generation, change_reason: reason, state }]) as unknown as Row[];
        }
        if (normalized.includes("insert into reflection_record_semantic_work_admissions")) {
          const commitment = Buffer.from(parameters?.[1] as Uint8Array).toString("hex");
          receipts.set(commitment, parameters?.[2] as number);
          return [];
        }
        if (normalized.includes("insert into reflection_record_semantic_work")) {
          generation = parameters?.[1] as number;
          reason = parameters?.find((value) => typeof value === "string" && [
            "scheduled_review", "created", "revised", "dependency_lost", "parent_conflict",
          ].includes(value)) as string;
          return [];
        }
        if (normalized.includes("update reflection_record_semantic_work")) {
          generation = parameters?.find((value) => typeof value === "number") as number;
          lastWorkMutationStatement = normalized;
          lastWorkMutationParameters = parameters ?? [];
          reason = parameters?.find((value) => typeof value === "string" && [
            "scheduled_review", "created", "revised", "dependency_lost", "parent_conflict",
          ].includes(value)) as string;
          state = "due";
          return [];
        }
        throw new Error(`unexpected SQL: ${statement}`);
      },
    };
    const now = new Date("2026-08-14T10:00:00.000Z");
    const firstCommitment = new Uint8Array(32).fill(1);
    const nextCommitment = new Uint8Array(32).fill(2);
    expect(await admitSemanticWorkWithinTransaction(tx, {
      recordRef: "record:one",
      changeReason: "created",
      admissionCommitment: firstCommitment,
      now,
    })).toEqual({ admitted: true, generation: 1 });
    expect(await admitSemanticWorkWithinTransaction(tx, {
      recordRef: "record:one",
      changeReason: "created",
      admissionCommitment: firstCommitment,
      now,
    })).toEqual({ admitted: false, generation: 1 });
    expect(await admitSemanticWorkWithinTransaction(tx, {
      recordRef: "record:one",
      changeReason: "dependency_lost",
      admissionCommitment: nextCommitment,
      now,
    })).toEqual({ admitted: true, generation: 2 });
    expect(generation).toBe(2);
    expect(await admitSemanticWorkWithinTransaction(tx, {
      recordRef: "record:one",
      changeReason: "scheduled_review",
      admissionCommitment: new Uint8Array(32).fill(3),
      now,
      notBefore: new Date(now.getTime() + 5 * 60 * 1_000),
    })).toEqual({ admitted: true, generation: 3 });
    expect(reason).toBe("dependency_lost");
    expect(lastWorkMutationStatement).toContain("ordinary_fallback_reason =");
    expect(lastWorkMutationStatement).toContain("waiting_proof_target =");
    expect(lastWorkMutationStatement).toContain("waiting_proof_generation =");
    expect(lastWorkMutationStatement).toContain("accepted_model_binding =");
    expect(lastWorkMutationStatement).toContain(
      "accepted_model_binding_generation =",
    );
    expect(lastWorkMutationParameters).toContain("dependency_lost");
    expect(lastWorkMutationParameters).not.toContain("scheduled_review");
  });
});

describe("PostgreSQL semantic work leases", () => {
  test.each([
    ["timestamp string", (value: Date) => value.toISOString()],
    ["Date", (value: Date) => value],
  ] as const)("atomically binds a fresh family, reopens a bound subset, and rejects partial binding with a %s lease", async (_label, transportLease) => {
    const now = new Date("2026-09-05T10:00:00.000Z");
    const accepted = {
      version: 1 as const,
      kind: "service" as const,
      role: "memoryReflection" as const,
      modelId: "model:fixed",
      inputCommitment: `hmac-sha256:${"A".repeat(43)}`,
    };
    let mode: "fresh" | "resumed" | "subset" | "mixed" = "fresh";
    const claims: DurableSleepClaim[] = ["b", "a"].map((suffix) => ({
      logicalObjectRef: `record:${suffix}`,
      recordRef: `record:${suffix}`,
      generation: 3,
      changeReason: "revised",
      stage: "organization",
      leaseToken: `lease:${suffix}`,
    }));
    const row = (claim: DurableSleepClaim, binding: unknown) => ({
      record_id: claim.recordRef,
      generation: claim.generation,
      claim_generation: claim.generation,
      lease_token: claim.leaseToken,
      lease_expires_at: transportLease(new Date(now.getTime() + 30_000)),
      state: "claimed",
      stage: claim.stage,
      change_reason: claim.changeReason,
      accepted_model_binding: binding,
      accepted_model_binding_generation: binding === null ? null : claim.generation,
      disposition: "available",
    });
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("select")) {
        const sorted = [...claims].sort((left, right) =>
          left.recordRef.localeCompare(right.recordRef)
        );
        const selected = mode === "subset" ? sorted.slice(0, 1) : sorted;
        return selected.map((claim, index) => row(
          claim,
          mode === "fresh" ? null : mode === "resumed" || index === 0
            ? accepted
            : null,
        )).reverse() as unknown as Row[];
      }
      if (normalized.startsWith("update reflection_record_semantic_work")) {
        return [{ record_id: "updated" }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    let resolves = 0;
    expect(await store.bindAcceptedModelOperation(claims, async () => {
      resolves += 1;
      return accepted;
    })).toEqual(accepted);
    expect(resolves).toBe(1);
    expect(normalizedSql(value.queries[0]!.statement)).toContain(
      "order by reflection_record_semantic_work.record_id asc for update",
    );

    mode = "resumed";
    expect(await store.bindAcceptedModelOperation(claims, async () => {
      resolves += 1;
      return accepted;
    })).toEqual(accepted);
    expect(resolves).toBe(1);

    mode = "subset";
    const subset = [...claims].sort((left, right) =>
      left.recordRef.localeCompare(right.recordRef)
    ).slice(0, 1);
    expect(await store.bindAcceptedModelOperation(subset, async () => {
      resolves += 1;
      return accepted;
    })).toEqual(accepted);
    expect(resolves).toBe(1);

    mode = "mixed";
    expect(store.bindAcceptedModelOperation(claims, async () => accepted))
      .rejects.toThrow("partially bound");
  });

  test.each([
    ["null", null],
    ["malformed", "not-a-timestamp"],
    ["expired string", "2026-09-05T09:59:59.999Z"],
    ["expired Date", new Date("2026-09-05T09:59:59.999Z")],
  ] as const)("rejects a %s lease before resolving a model binding", async (_label, leaseExpiresAt) => {
    const now = new Date("2026-09-05T10:00:00.000Z");
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:one",
      recordRef: "record:one",
      generation: 3,
      changeReason: "revised",
      stage: "organization",
      leaseToken: "lease:one",
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      if (!normalizedSql(statement).startsWith("select")) {
        throw new Error(`unexpected SQL: ${statement}`);
      }
      return [{
        record_id: claim.recordRef,
        generation: claim.generation,
        claim_generation: claim.generation,
        lease_token: claim.leaseToken,
        lease_expires_at: leaseExpiresAt,
        state: "claimed",
        stage: claim.stage,
        change_reason: claim.changeReason,
        accepted_model_binding: null,
        accepted_model_binding_generation: null,
        disposition: "available",
      }] as unknown as Row[];
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    let resolves = 0;
    const error = await store.bindAcceptedModelOperation([claim], async () => {
      resolves += 1;
      return {
        version: 1,
        kind: "service",
        role: "memoryReflection",
        modelId: "model:fixed",
        inputCommitment: `hmac-sha256:${"A".repeat(43)}`,
      };
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(resolves).toBe(0);
    expect(value.queries).toHaveLength(1);
  });

  test.each([true, false])("a free assessment cannot resolve a payer or spend, tagged claim %s", async tagged => {
    const now = new Date("2026-11-27T10:03:00Z");
    const claim: DurableSleepClaim = { logicalObjectRef: "target", recordRef: "target", generation: 2,
      changeReason: "created", stage: "organization", leaseToken: "lease", ...(tagged ? { freshAssessmentId: "click" } : {}) };
    const fixture = await verifiedConnection(async <Row extends RecordProductPostgresRow>(statement: string) => {
      if (!normalizedSql(statement).startsWith("select")) throw new Error("Unexpected assessment write");
      return [{ record_id: claim.recordRef, generation: 2, claim_generation: 2, lease_token: claim.leaseToken,
        lease_expires_at: new Date(now.getTime()+30_000), state: "claimed", stage: claim.stage, change_reason: claim.changeReason,
        disposition: "available", free_assessment: true, accepted_model_binding: null, accepted_model_binding_generation: null,
        manual_recovery_id: "click", manual_recovery_spent_at: null }] as unknown as Row[];
    });
    const store = new PostgresSemanticWorkStore({ handle: fixture.handle, clock: () => now,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)) });
    let resolutions = 0;
    const refusal = await store.bindAcceptedModelOperation([claim], async () => {
      resolutions++;
      throw new Error("unexpected resolver");
    }).then(() => null, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(resolutions).toBe(0);
    expect(await store.consumeManualProviderAttempt([claim])).toBe("blocked");
    expect(fixture.queries).toHaveLength(2);
  });

  test("binds manual service recovery without spending its provider attempt", async () => {
    const now = new Date("2026-11-27T10:03:00.000Z");
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:manual",
      recordRef: "record:manual",
      generation: 2,
      changeReason: "created",
      stage: "organization",
      leaseToken: "33333333-3333-4333-8333-333333333333",
    };
    const fresh = {
      version: 1 as const,
      kind: "service" as const,
      role: "memoryReflection" as const,
      modelId: "model:configuration-after-click",
      inputCommitment: `hmac-sha256:${"R".repeat(43)}`,
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(statement: string) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("select")) return [{
        record_id: claim.recordRef,
        generation: claim.generation,
        claim_generation: claim.generation,
        lease_token: claim.leaseToken,
        lease_expires_at: new Date(now.getTime() + 30_000),
        state: "claimed",
        stage: claim.stage,
        change_reason: claim.changeReason,
        accepted_model_binding: null,
        accepted_model_binding_generation: null,
        manual_recovery_id: "44444444-4444-4444-8444-444444444444",
        manual_recovery_source_generation: 1,
        manual_recovery_service_model_id: "model:configured-at-click",
        manual_recovery_spent_at: null,
        disposition: "available",
      }] as unknown as Row[];
      if (normalized.startsWith("update reflection_record_semantic_work")) {
        return [{ record_id: claim.recordRef }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(21)),
      clock: () => now,
    });

    expect(await store.bindAcceptedModelOperation([claim], async () => fresh)).toEqual({
      ...fresh,
      modelId: "model:configured-at-click",
    });
    const update = value.queries.find(query =>
      normalizedSql(query.statement).startsWith("update reflection_record_semantic_work"));
    expect(normalizedSql(update?.statement ?? "")).not.toContain("manual_recovery_spent_at =");
    expect(JSON.stringify(update?.parameters)).toContain(fresh.inputCommitment);
    expect(JSON.stringify(update?.parameters)).toContain("model:configured-at-click");
  });

  test.each([
    "openai:gpt-5.6-sol",
    "venice:llama-3.3-70b",
    "surplus:synthetic-model",
  ])("consumes one exact manual %s attempt only at the provider boundary", async modelId => {
    const now = new Date("2026-11-27T10:04:00.000Z");
    const claim: DurableSleepClaim = {
      logicalObjectRef: `record:${modelId}`,
      recordRef: `record:${modelId}`,
      generation: 4,
      changeReason: "created",
      stage: "organization",
      leaseToken: `lease:${modelId}`,
      operatorAuthorizedAttempt: true,
    };
    const binding = {
      version: 1 as const,
      kind: "service" as const,
      role: "memoryReflection" as const,
      modelId,
      inputCommitment: `hmac-sha256:${"S".repeat(43)}`,
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(statement: string) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("from reflection_summary_recoveries")) return [];
      if (normalized.startsWith("select") && normalized.includes("for update of reflection_record_semantic_work")) return [{
        record_id: claim.recordRef,
        generation: claim.generation,
        claim_generation: claim.generation,
        lease_token: claim.leaseToken,
        lease_expires_at: new Date(now.getTime() + 30_000),
        state: "claimed",
        stage: claim.stage,
        change_reason: claim.changeReason,
        disposition: "available",
        accepted_model_binding: binding,
        accepted_model_binding_generation: claim.generation,
        manual_recovery_id: "77777777-7777-4777-8777-777777777777",
        manual_recovery_source_generation: claim.generation - 1,
        manual_recovery_service_model_id: modelId,
        manual_recovery_spent_at: null,
      }] as unknown as Row[];
      if (normalized.startsWith("update reflection_record_semantic_work")) {
        return [{ record_id: claim.recordRef }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(23)),
      clock: () => now,
    });

    expect(await store.consumeManualProviderAttempt([claim])).toBe("consumed");
    const update = value.queries.find(query =>
      normalizedSql(query.statement).startsWith("update reflection_record_semantic_work"));
    expect(normalizedSql(update?.statement ?? "")).toContain("manual_recovery_spent_at");
    expect(normalizedSql(update?.statement ?? "")).toContain("manual_recovery_source_generation");
  });

  test.each([
    ["an existing stamped receipt", 3, new Date("2026-11-27T10:03:59.000Z")],
    ["a same-generation conditional marker", 4, null],
  ] as const)("blocks %s before provider dispatch", async (_label, sourceGeneration, spentAt) => {
    const now = new Date("2026-11-27T10:04:00.000Z");
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:blocked",
      recordRef: "record:blocked",
      generation: 4,
      changeReason: "created",
      stage: "organization",
      leaseToken: "lease:blocked",
      operatorAuthorizedAttempt: true,
    };
    const binding = {
      version: 1 as const,
      kind: "service" as const,
      role: "memoryReflection" as const,
      modelId: "openai:gpt-5.6-sol",
      inputCommitment: `hmac-sha256:${"T".repeat(43)}`,
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(statement: string) => {
      if (!normalizedSql(statement).startsWith("select")) {
        throw new Error(`unexpected SQL: ${statement}`);
      }
      return [{
        record_id: claim.recordRef,
        generation: claim.generation,
        claim_generation: claim.generation,
        lease_token: claim.leaseToken,
        lease_expires_at: new Date(now.getTime() + 30_000),
        state: "claimed",
        stage: claim.stage,
        change_reason: claim.changeReason,
        disposition: "available",
        accepted_model_binding: binding,
        accepted_model_binding_generation: claim.generation,
        manual_recovery_id: "88888888-8888-4888-8888-888888888888",
        manual_recovery_source_generation: sourceGeneration,
        manual_recovery_service_model_id: binding.modelId,
        manual_recovery_spent_at: spentAt,
      }] as unknown as Row[];
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(24)),
      clock: () => now,
    });

    expect(await store.consumeManualProviderAttempt([claim])).toBe("blocked");
    expect(value.queries).toHaveLength(1);
  });

  test("does not turn an operator click into Human-funded Reflection authority", async () => {
    const now = new Date("2026-11-27T10:03:00.000Z");
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:human",
      recordRef: "record:human",
      generation: 2,
      changeReason: "created",
      stage: "organization",
      leaseToken: "55555555-5555-4555-8555-555555555555",
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(statement: string) => {
      if (!normalizedSql(statement).startsWith("select")) {
        throw new Error(`unexpected SQL: ${statement}`);
      }
      return [{
        record_id: claim.recordRef,
        generation: claim.generation,
        claim_generation: claim.generation,
        lease_token: claim.leaseToken,
        lease_expires_at: new Date(now.getTime() + 30_000),
        state: "claimed",
        stage: claim.stage,
        change_reason: claim.changeReason,
        accepted_model_binding: null,
        accepted_model_binding_generation: null,
        manual_recovery_id: "66666666-6666-4666-8666-666666666666",
        manual_recovery_source_generation: 1,
        manual_recovery_service_model_id: "model:configured-at-click",
        manual_recovery_spent_at: null,
        disposition: "available",
      }] as unknown as Row[];
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(22)),
      clock: () => now,
    });

    expect(store.bindAcceptedModelOperation([claim], async () => ({
      version: 1,
      kind: "human",
      role: "memoryReflection",
      modelId: "model:human",
      inputCommitment: `hmac-sha256:${"P".repeat(43)}`,
      humanUserId: "human:one",
      preferenceRevision: 1,
      funding: {
        kind: "personal",
        providerRoute: "openai",
        credentialId: "77777777-7777-4777-8777-777777777777",
        credentialRevision: 1,
      },
    }))).rejects.toBeInstanceOf(DurableSleepOrganizationUnavailableError);
    expect(value.queries).toHaveLength(1);
  });

  test("checks exact live claim metadata without reading payloads or changing work", async () => {
    const now = new Date("2026-09-05T10:00:00.000Z");
    let current = true;
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>() =>
      (current ? [{ record_id: "record:one" }] : []) as unknown as Row[]);
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:one", recordRef: "record:one", generation: 3,
      changeReason: "revised", stage: "organization", leaseToken: "lease:one",
    };
    expect(await store.isClaimCurrent(claim)).toBe(true);
    current = false;
    expect(await store.isClaimCurrent(claim)).toBe(false);
    const query = value.queries[0]!;
    const statement = normalizedSql(query.statement);
    expect(statement).toContain(
      "from reflection_record_semantic_work inner join reflection_records",
    );
    expect(statement).toContain("select reflection_record_semantic_work.record_id");
    for (const column of ["record_id", "generation", "claim_generation", "lease_token", "state", "stage", "change_reason"]) {
      expect(statement).toContain(`reflection_record_semantic_work.${column} =`);
    }
    expect(statement).toContain("reflection_record_semantic_work.lease_expires_at >");
    expect(statement).toContain("reflection_records.disposition =");
    expect(query.parameters).toEqual(["record:one", 3, 3, "lease:one", "claimed", "organization", "revised", now.toISOString(), "available"]);
    expect(statement).not.toContain("for update");
    expect(value.queries).toHaveLength(2);
    expect(await store.isClaimCurrent({ ...claim, logicalObjectRef: "record:other" })).toBe(false);
    expect(value.queries).toHaveLength(2);
  });

  test("does not enter a publication callback for mismatched or stale claims", async () => {
    const now = new Date("2026-09-05T10:00:00.000Z");
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>() =>
      [] as Row[]);
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:one", recordRef: "record:one", generation: 3,
      changeReason: "revised", stage: "organization", leaseToken: "lease:one",
    };
    let callbacks = 0;
    const use = async () => {
      callbacks += 1;
      return "published";
    };

    expect(await store.withClaimPublicationFence(
      { ...claim, logicalObjectRef: "record:other" },
      use,
    )).toEqual({ status: "stale" });
    expect(value.queries).toEqual([]);
    expect(await store.withClaimPublicationFence(claim, use)).toEqual({ status: "stale" });
    expect(callbacks).toBe(0);
    expect(value.queries).toHaveLength(1);
  });

  test("locks the exact work row before entering a publication callback", async () => {
    const now = new Date("2026-09-05T10:00:00.000Z");
    const events: string[] = [];
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      if (normalizedSql(statement).startsWith("select")) {
        events.push("lock");
        return [{
          record_id: "record:one",
          lease_expires_at: new Date(now.getTime() + 30_000),
        }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:one", recordRef: "record:one", generation: 3,
      changeReason: "revised", stage: "organization", leaseToken: "lease:one",
    };

    expect(await store.withClaimPublicationFence(claim, async () => {
      events.push("callback");
      return "published";
    })).toEqual({ status: "current", value: "published" });
    expect(events).toEqual(["lock", "callback"]);
    expect(normalizedSql(value.queries[0]!.statement)).toContain(
      "for update of reflection_record_semantic_work",
    );
    expect(value.queries[0]!.parameters).toEqual([
      "record:one", 3, 3, "lease:one", "claimed", "organization", "revised",
      now.toISOString(), "available",
    ]);
  });

  test("rolls back publication when the captured lease expires during the callback", async () => {
    let now = new Date("2026-09-05T10:00:00.000Z");
    let persistedPublications = 0;
    const transactionEvents: string[] = [];
    const connection: RecordProductPostgresConnection = {
      async query<Row extends RecordProductPostgresRow>(statement: string) {
        if (statement.startsWith("SELECT current_user")) {
          return [{ current_role: "nautilo", session_role: "nautilo" }] as unknown as Row[];
        }
        throw new Error(`unexpected connection SQL: ${statement}`);
      },
      async transaction<Result>(
        callback: (transaction: RecordProductPostgresExecutor) => Promise<Result>,
        options: Readonly<{ isolationLevel: "serializable" | "read committed" }>,
      ): Promise<Result> {
        transactionEvents.push(`begin:${options.isolationLevel}`);
        let pendingPublications = persistedPublications;
        const tx: RecordProductPostgresExecutor = {
          async query<Row extends RecordProductPostgresRow>(statement: string) {
            if (normalizedSql(statement).startsWith("select")) {
              return [{
                record_id: "record:one",
                lease_expires_at: new Date(now.getTime() + 1_000),
              }] as unknown as Row[];
            }
            if (normalizedSql(statement).startsWith("insert into product_publications")) {
              pendingPublications += 1;
              return [] as Row[];
            }
            throw new Error(`unexpected transaction SQL: ${statement}`);
          },
        };
        try {
          const result = await callback(tx);
          persistedPublications = pendingPublications;
          transactionEvents.push("commit");
          return result;
        } catch (error) {
          transactionEvents.push("rollback");
          throw error;
        }
      },
    };
    const store = new PostgresSemanticWorkStore({
      handle: await verifyRecordProductPostgresHandle(connection),
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:one", recordRef: "record:one", generation: 3,
      changeReason: "revised", stage: "organization", leaseToken: "lease:one",
    };

    expect(store.withClaimPublicationFence(claim, async (tx) => {
      await tx.query("INSERT INTO product_publications DEFAULT VALUES");
      now = new Date(now.getTime() + 2_000);
      return "published";
    })).rejects.toThrow("Reflection publication lease expired");
    expect(transactionEvents).toEqual(["begin:read committed", "rollback"]);
    expect(persistedPublications).toBe(0);
  });

  test("allows the fenced callback to advance its own work row", async () => {
    const now = new Date("2026-09-05T10:00:00.000Z");
    let lockReads = 0;
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("select")) {
        lockReads += 1;
        return [{
          record_id: "record:one",
          lease_expires_at: new Date(now.getTime() + 30_000),
        }] as unknown as Row[];
      }
      if (normalized.startsWith("update reflection_record_semantic_work")) return [] as Row[];
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:one", recordRef: "record:one", generation: 3,
      changeReason: "revised", stage: "organization", leaseToken: "lease:one",
    };

    expect(await store.withClaimPublicationFence(claim, async (tx) => {
      await tx.query(
        "UPDATE reflection_record_semantic_work SET generation = generation + 1 WHERE record_id = $1",
        [claim.recordRef],
      );
      return "advanced";
    })).toEqual({ status: "current", value: "advanced" });
    expect(lockReads).toBe(1);
    expect(value.queries).toHaveLength(2);
  });

  test.each([
    ["superseded", "revised", 0, "record_lifecycle_obsolete"],
    ["resolved", "created", 0, "record_lifecycle_obsolete"],
    ["sunset", "created", 0, "record_lifecycle_obsolete"],
    ["current", "revised", 1, "already_covered"],
  ] as const)(
    "atomically settles canonical %s/%s work",
    async (lifecycle, changeReason, parentCount, expectedReason) => {
      const now = new Date("2026-09-05T10:00:00.000Z");
      const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
        statement: string,
      ) => {
        const normalized = normalizedSql(statement);
        if (normalized.includes("pg_advisory_xact_lock")) return [];
        if (normalized.includes("from reflection_record_semantic_work inner join reflection_records")
          && normalized.endsWith("for update")) {
          return [{
            generation: 3,
            completed_generation: 2,
            claim_generation: 3,
            lease_token: "11111111-1111-4111-8111-111111111111",
            lease_expires_at: new Date(now.getTime() + 30_000),
            state: "claimed",
            stage: "authority_projection",
            change_reason: changeReason,
            lifecycle,
            disposition: "available",
          }] as unknown as Row[];
        }
        if (normalized.includes("from reflection_record_dependencies")
          && normalized.includes("settlement_parent")) {
          return Array.from({ length: parentCount }, (_, index) => ({
            record_id: `record:parent:${index}`,
          })) as unknown as Row[];
        }
        if (normalized.startsWith("update reflection_record_semantic_work")) {
          return [{ record_id: "record:one" }] as unknown as Row[];
        }
        throw new Error(`unexpected SQL: ${statement}`);
      });
      const store = new PostgresSemanticWorkStore({
        handle: value.handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
        clock: () => now,
      });
      const claim: DurableSleepClaim = {
        logicalObjectRef: "record:one",
        generation: 3,
        recordRef: "record:one",
        changeReason,
        stage: "authority_projection",
        leaseToken: "11111111-1111-4111-8111-111111111111",
      };

      expect(await store.settleCurrentState({ claim })).toMatchObject({
        status: "settled",
        reason: expectedReason,
      });
      const update = value.queries.find(query =>
        normalizedSql(query.statement).startsWith("update reflection_record_semantic_work")
      );
      expect(update?.parameters).toContain(expectedReason);
      expect(normalizedSql(update?.statement ?? "")).toContain("lease_expires_at >");
    },
  );

  test("keeps stale and multiply-parented work active", async () => {
    const now = new Date("2026-09-05T10:00:00.000Z");
    for (const [lifecycle, parentCount, projectionRefreshOnly] of [
      ["stale", 1, false],
      ["current", 2, false],
      ["current", 1, true],
    ] as const) {
      const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
        statement: string,
      ) => {
        const normalized = normalizedSql(statement);
        if (normalized.includes("pg_advisory_xact_lock")) return [];
        if (normalized.includes("from reflection_record_semantic_work inner join reflection_records")
          && normalized.endsWith("for update")) {
          return [{
            generation: 3,
            completed_generation: 2,
            claim_generation: 3,
            lease_token: "11111111-1111-4111-8111-111111111111",
            lease_expires_at: new Date(now.getTime() + 30_000),
            state: "claimed",
            stage: "authority_projection",
            change_reason: "revised",
            projection_refresh_only: projectionRefreshOnly,
            lifecycle,
            disposition: "available",
          }] as unknown as Row[];
        }
        if (normalized.includes("from reflection_record_dependencies")
          && normalized.includes("settlement_parent")) {
          return Array.from({ length: parentCount }, (_, index) => ({
            record_id: `record:parent:${index}`,
          })) as unknown as Row[];
        }
        throw new Error(`unexpected SQL: ${statement}`);
      });
      const store = new PostgresSemanticWorkStore({
        handle: value.handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
        clock: () => now,
      });
      expect(await store.settleCurrentState({
        claim: {
          logicalObjectRef: "record:one",
          generation: 3,
          recordRef: "record:one",
          changeReason: "revised",
          stage: "authority_projection",
          leaseToken: "11111111-1111-4111-8111-111111111111",
          ...(projectionRefreshOnly ? { projectionRefreshOnly: true } : {}),
        },
      })).toEqual({ status: "active" });
      expect(value.queries.some(query =>
        normalizedSql(query.statement).startsWith("update reflection_record_semantic_work")
      )).toBe(false);
    }
  });

  test("claims one expired-or-due row and checkpoints the exact live lease", async () => {
    const now = new Date("2026-08-14T10:00:00.000Z");
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("update reflection_record_semantic_work")
        && !normalized.includes("returning")) return [];
      if (statement.includes("WITH candidate AS")) {
        return [{
          record_id: "record:one",
          generation: 3,
          change_reason: "revised",
          stage: "authority_projection",
          lease_token: "11111111-1111-4111-8111-111111111111",
          due_since: now,
          started_at: now,
          accepted_model_binding: null,
          accepted_model_binding_generation: null,
        }] as unknown as Row[];
      }
      if (normalized.startsWith("update reflection_record_semantic_work")
        && normalized.includes("returning record_id")) {
        return [{ record_id: "record:one" }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    const claimed = await store.claimNext(undefined, { includeOrganization: false });
    expect(claimed).toMatchObject({
      status: "claimed",
      claim: {
        logicalObjectRef: "record:one",
        generation: 3,
        recordRef: "record:one",
        stage: "authority_projection",
        modelBatchFamilyKey: "fresh",
      },
    });
    if (claimed.status !== "claimed") throw new Error("expected claim");
    expect(await store.checkpoint({
      claim: claimed.claim,
      completedStage: "authority_projection",
    })).toMatchObject({ status: "accepted" });
    expect(claimed.claim.timing).toMatchObject({
      admittedAtEpochMs: now.getTime(),
      firstClaimedAtEpochMs: now.getTime(),
      claimedAtEpochMs: now.getTime(),
    });
    const claimSql = value.queries.find((query) => query.statement.includes("WITH candidate AS"));
    expect(claimSql?.statement).toContain("work.lease_expires_at <= $1");
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "when 'authority_projection' then 0 when 'search_projection' then 1 when 'organization' then 2 else 3 end <= $5::integer",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "when work.state = 'claimed' and work.lease_expires_at <= $1 then 0",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "when work.state = 'quarantined' then 2 else 1 end asc, work.attempt_count asc",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "when work.change_reason = 'parent_conflict' then 0 else 1 end asc",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "work.recovery_policy_version < 2",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "then least(work.recover_after, record.updated_at) when work.state = 'quarantined' then work.recover_after",
    );
    expect(normalizedSql(claimSql?.statement ?? "").indexOf(
      "then least(work.recover_after, record.updated_at) when work.state = 'quarantined' then work.recover_after",
    )).toBeLessThan(normalizedSql(claimSql?.statement ?? "").indexOf(
      "when work.change_reason = 'parent_conflict' then 0",
    ));
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "recovery_policy_version = greatest( work.recovery_policy_version, 2 )",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "then 'dependency_lost' else work.change_reason end",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "when candidate.reclassified_dependency_loss then false else work.projection_refresh_only end",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "work.failure_code = 'authority_unavailable' and record.structural_height > 0 and work.change_reason <> 'parent_conflict' and not work.projection_refresh_only",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "work.attempt_count asc, case work.change_reason when 'dependency_lost' then 2 when 'revised' then 1 else 0 end desc, greatest(work.due_since, work.updated_at), work.record_id",
    );
    expect(normalizedSql(claimSql?.statement ?? "")).not.toContain(
      "when 'created' then",
    );
    // The legacy includeOrganization=false option remains a search-stage ceiling.
    expect(claimSql?.parameters?.[4]).toBe(1);
    expect(claimSql?.statement).toContain("FOR UPDATE OF work SKIP LOCKED");
    expect(normalizedSql(value.queries.find((query) =>
      normalizedSql(query.statement).startsWith("update reflection_record_semantic_work")
      && normalizedSql(query.statement).includes("attempt_count")
      && normalizedSql(query.statement).includes("quarantine_round")
    )?.statement ?? "")).toContain("record.disposition = 'available'");
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "started_at = coalesce(work.started_at, $1)",
    );
    expect(normalizedSql(value.queries.find((query) =>
      normalizedSql(query.statement).startsWith("update reflection_record_semantic_work")
        && normalizedSql(query.statement).includes("returning record_id")
    )?.statement ?? "")).toContain("lease_expires_at >");
  });

  test("claims a retained model family with one stable opaque batch affinity", async () => {
    const now = new Date("2026-09-05T10:00:00.000Z");
    const binding = {
      version: 1 as const,
      kind: "service" as const,
      role: "memoryReflection" as const,
      modelId: "model:retained-private",
      inputCommitment: `hmac-sha256:${"B".repeat(43)}`,
    };
    const commitments = createHmacRecordSemanticCommitmentPort(
      new Uint8Array(32).fill(5),
    );
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("update reflection_record_semantic_work")
        && !normalized.includes("returning")) return [];
      if (statement.includes("WITH candidate AS")) {
        return [{
          record_id: "record:retained",
          generation: 4,
          change_reason: "revised",
          stage: "organization",
          lease_token: "44444444-4444-4444-8444-444444444444",
          due_since: now,
          started_at: now,
          accepted_model_binding: binding,
          accepted_model_binding_generation: 4,
        }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments,
      clock: () => now,
    });

    const claimed = await store.claimNext();
    const expectedKey = `binding:${Buffer.from(
      commitments.modelBinding({ binding }),
    ).toString("hex")}`;
    expect(claimed).toMatchObject({
      status: "claimed",
      claim: { modelBatchFamilyKey: expectedKey },
    });
    expect(expectedKey).not.toContain(binding.modelId);
    expect(expectedKey).not.toContain(binding.inputCommitment);
  });

  test("carries projection refresh claims and completes them at the search checkpoint", async () => {
    const now = new Date("2026-10-06T10:00:00.000Z");
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("update reflection_record_semantic_work")
        && !normalized.includes("returning")) return [];
      if (statement.includes("WITH candidate AS")) {
        return [{
          record_id: "record:projection-refresh",
          generation: 5,
          change_reason: "scheduled_review",
          stage: "search_projection",
          lease_token: "11111111-1111-4111-8111-111111111111",
          due_since: now,
          started_at: now,
          projection_refresh_only: true,
          accepted_model_binding: null,
          accepted_model_binding_generation: null,
        }] as unknown as Row[];
      }
      if (normalized.startsWith("update reflection_record_semantic_work")
        && normalized.includes("returning record_id")) {
        return [{ record_id: "record:projection-refresh" }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    const claimed = await store.claimNext();
    expect(claimed).toMatchObject({
      status: "claimed",
      claim: { projectionRefreshOnly: true, stage: "search_projection" },
    });
    if (claimed.status !== "claimed") throw new Error("expected claim");
    expect(await store.checkpoint({
      claim: claimed.claim,
      completedStage: "search_projection",
    })).toMatchObject({ status: "accepted" });
    const checkpointSql = value.queries.find((query) =>
      normalizedSql(query.statement).startsWith("update reflection_record_semantic_work")
      && normalizedSql(query.statement).includes("completed_generation")
    );
    expect(normalizedSql(checkpointSql?.statement ?? "")).toContain("state =");
    expect(checkpointSql?.parameters).toContain("complete");
    expect(checkpointSql?.parameters).toContain("completed");
    expect(checkpointSql?.parameters).toContain(5);
  });

  test("pauses a live claim until an exact future retry without charging its attempt", async () => {
    const now = new Date("2026-08-14T10:00:00.000Z");
    const retryAt = now.getTime() + 15_000;
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => normalizedSql(statement).includes("returning record_id")
      ? [{ record_id: "record:waiting" }] as unknown as Row[]
      : [] as Row[]);
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(
        new Uint8Array(32).fill(3),
      ),
      clock: () => now,
    });
    const waitingClaim: DurableSleepClaim = {
      logicalObjectRef: "record:waiting",
      generation: 3,
      recordRef: "record:waiting",
      changeReason: "revised",
      stage: "authority_projection",
      leaseToken: "11111111-1111-4111-8111-111111111111",
    };

    expect(await store.pause({
      claim: waitingClaim,
      nextAttemptAt: retryAt,
      waitingReason: "provider",
    })).toMatchObject({ status: "accepted" });
    const pause = value.queries[0]!;
    const statement = normalizedSql(pause.statement);
    expect(statement).toContain("attempt_count = greatest(");
    expect(statement).toContain("attempt_count -");
    expect(statement).toContain("next_attempt_at =");
    expect(statement).toContain("waiting_reason =");
    expect(pause.parameters).toContain("provider");
    expect(statement).toContain(
      "updated_at = greatest(reflection_record_semantic_work.updated_at,",
    );
    expect(statement).not.toContain("due_since =");
    expect(pause.parameters).toContain(new Date(retryAt).toISOString());
  });

  test("pauses transient churn through the configured scheduler retry delay", async () => {
    const now = new Date("2026-08-14T10:00:00.000Z");
    const retryMilliseconds = 12_345;
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => normalizedSql(statement).includes("returning record_id")
      ? [{ record_id: "record:changing-candidate" }] as unknown as Row[]
      : [] as Row[]);
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(
        new Uint8Array(32).fill(3),
      ),
      clock: () => now,
      retryMilliseconds,
    });
    const changingClaim: DurableSleepClaim = {
      logicalObjectRef: "record:changing-candidate",
      generation: 3,
      recordRef: "record:changing-candidate",
      changeReason: "revised",
      stage: "organization",
      leaseToken: "11111111-1111-4111-8111-111111111111",
    };

    expect(await store.pause({
      claim: changingClaim,
      retryAfterSchedulerDelay: true,
      waitingReason: "capacity",
    })).toMatchObject({ status: "accepted" });

    expect(value.queries[0]?.parameters).toContain(
      new Date(now.getTime() + retryMilliseconds).toISOString(),
    );
  });

  test("rejects malformed or non-future pause timestamps before SQL mutation", async () => {
    const now = new Date("2026-08-14T10:00:00.000Z");
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>() =>
      [] as Row[]);
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(
        new Uint8Array(32).fill(3),
      ),
      clock: () => now,
    });
    const waitingClaim: DurableSleepClaim = {
      logicalObjectRef: "record:waiting",
      generation: 3,
      recordRef: "record:waiting",
      changeReason: "revised",
      stage: "authority_projection",
      leaseToken: "11111111-1111-4111-8111-111111111111",
    };
    const pauseWithUncheckedTimestamp = store.pause.bind(store) as (input: {
      claim: DurableSleepClaim;
      nextAttemptAt: unknown;
    }) => Promise<unknown>;
    for (const nextAttemptAt of [
      Number.NaN,
      now.getTime(),
      8_640_000_000_000_001,
      "later",
    ]) {
      let rejection: unknown;
      try {
        await pauseWithUncheckedTimestamp({ claim: waitingClaim, nextAttemptAt });
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toBeInstanceOf(RangeError);
      expect((rejection as Error).message).toBe(
        "Semantic work next attempt must be a future bounded timestamp",
      );
    }
    expect(value.queries).toEqual([]);
  });

  test("claims through the exact admitted semantic stage", async () => {
    const observed: Query[] = [];
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
      parameters?: readonly RecordProductPostgresScalar[],
    ) => {
      observed.push({ statement, ...(parameters === undefined ? {} : { parameters }) });
      return [] as Row[];
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
    });

    expect(await store.claimNext(undefined, {
      maximumStage: "authority_projection",
    })).toEqual({ status: "empty" });

    const claimSql = observed.find((query) => query.statement.includes("WITH candidate AS"));
    expect(claimSql?.parameters?.[4]).toBe(0);
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "when 'authority_projection' then 0 when 'search_projection' then 1 when 'organization' then 2 else 3 end <= $5::integer",
    );
  });

  test.each([
    ["authority_projection", 0],
    ["search_projection", 1],
    ["organization", 2],
  ] as const)(
    "caps protected organization metadata at requested %s",
    async (maximumStage, maximumStageRank) => {
      const now = new Date("2026-09-11T10:00:00.000Z");
      const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
        statement: string,
      ) => {
        const normalized = normalizedSql(statement);
        if (normalized.startsWith("update reflection_record_semantic_work")
          && !normalized.includes("returning")) return [] as Row[];
        if (statement.includes("WITH candidate AS")) {
          return [{
            record_id: `record:${maximumStage}`,
            generation: 1,
            change_reason: "created",
            stage: maximumStage,
            lease_token: "33333333-3333-4333-8333-333333333333",
            due_since: now,
            started_at: now,
            execution_representation: "protected",
            execution_maximum_stage: maximumStageRank,
            accepted_model_binding: null,
            accepted_model_binding_generation: null,
          }] as unknown as Row[];
        }
        throw new Error(`unexpected SQL: ${statement}`);
      });
      const store = new PostgresSemanticWorkStore({
        handle: value.handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
        clock: () => now,
      });

      expect(await store.claimNext(undefined, {
        maximumStage,
        representationAdmission: {
          ordinary: "none",
          protected: "organization",
        },
      })).toMatchObject({
        status: "claimed",
        executionRepresentation: "protected",
        maximumStage,
        claim: { stage: maximumStage },
      });
      const claimSql = value.queries.find(query => query.statement.includes("WITH candidate AS"))!;
      expect(claimSql.parameters?.slice(4, 7)).toEqual([
        maximumStageRank,
        "none",
        "organization",
      ]);
      expect(normalizedSql(claimSql.statement)).toContain(
        "least($5::integer, case when $7 = 'organization' then 2 else 0 end)",
      );
    },
  );

  test("reserves every third scheduling turn for a live shared proof owner", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>() => [] as Row[]);
    const store = new PostgresSemanticWorkStore({ handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)) });
    for (let poll = 0; poll < 6; poll++) await store.claimNext();
    const claims = value.queries.filter(query => query.statement.includes("WITH candidate AS"));
    expect(claims.map(query => query.parameters?.[7])).toEqual([false, false, true, false, false, true]);
    expect(claims.map(query => query.parameters?.[8])).toEqual([true, false, false, true, false, false]);
  });

  test("limits a parked ordinary reservation to eligible owners once handoff grace ends", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>() => [] as Row[]);
    const store = new PostgresSemanticWorkStore({ handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)) });
    await store.claimNext(undefined, { representationAdmission: { ordinary: "without_protected_head", protected: "organization" } });
    const query = normalizedSql(value.queries.find(q => q.statement.includes("WITH candidate AS"))!.statement);
    expect(query).toContain("$6::text is null or $6::text = 'any'");
    expect(query).toContain("$6::text = 'without_protected_head' and not exists ( select 1 from reflection_record_payload_representation_heads");
    expect(query).toContain("reflection_record_payload_representation_heads.record_id = reflection_record_semantic_work.record_id");
    expect(query).toContain("and leader.root_record_id is null");
    expect(query).not.toContain("interval '2 minutes'");
  });

  test("admits protected organization only when explicitly requested", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>() =>
      [] as Row[]);
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
    });

    expect(store.claimNext(undefined, {
      representationAdmission: { ordinary: "any", protected: "organization" },
    })).rejects.toThrow("Invalid semantic work representation admission");
    await Promise.resolve();
    expect(value.queries).toEqual([]);

    expect(await store.claimNext(undefined, {
      representationAdmission: {
        ordinary: "none",
        protected: "authority_projection",
      },
    })).toEqual({ status: "empty" });
    const authoritySql = value.queries.find(query => query.statement.includes("WITH candidate AS"))!;
    expect(authoritySql.parameters?.slice(4, 7)).toEqual([
      2,
      "none",
      "authority_projection",
    ]);
    expect(normalizedSql(authoritySql.statement)).toContain(
      "case when $7 = 'organization' then 2 else 0 end",
    );
  });

  test("claims mixed fallback cohorts atomically with disjoint stage ceilings", async () => {
    const now = new Date("2026-09-11T10:00:00.000Z");
    let claimIndex = 0;
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("update reflection_record_semantic_work")
        && !normalized.includes("returning")) return [] as Row[];
      if (!statement.includes("WITH candidate AS")) {
        throw new Error(`unexpected SQL: ${statement}`);
      }
      const rows = [
        {
          record_id: "record:protected",
          generation: 2,
          change_reason: "revised",
          stage: "authority_projection",
          lease_token: "11111111-1111-4111-8111-111111111111",
          due_since: now,
          started_at: now,
          execution_representation: "protected",
          execution_maximum_stage: 0,
          accepted_model_binding: null,
          accepted_model_binding_generation: null,
        },
        {
          record_id: "record:ordinary",
          generation: 4,
          change_reason: "revised",
          stage: "search_projection",
          lease_token: "22222222-2222-4222-8222-222222222222",
          due_since: now,
          started_at: now,
          execution_representation: "ordinary",
          execution_maximum_stage: 2,
          accepted_model_binding: null,
          accepted_model_binding_generation: null,
        },
      ];
      return [rows[claimIndex++]!] as unknown as Row[];
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });
    const options = {
      maximumStage: "organization" as const,
      representationAdmission: {
        ordinary: "without_protected_head" as const,
        protected: "authority_projection" as const,
      },
    };

    expect(await store.claimNext(undefined, options)).toMatchObject({
      status: "claimed",
      executionRepresentation: "protected",
      maximumStage: "authority_projection",
      claim: { recordRef: "record:protected", stage: "authority_projection" },
    });
    expect(await store.claimNext(undefined, options)).toMatchObject({
      status: "claimed",
      executionRepresentation: "ordinary",
      maximumStage: "organization",
      claim: { recordRef: "record:ordinary", stage: "search_projection" },
    });
    const claimSql = value.queries.find((query) => query.statement.includes("WITH candidate AS"))!;
    const normalized = normalizedSql(claimSql.statement);
    expect(claimSql.parameters?.slice(4, 7)).toEqual([
      2,
      "without_protected_head",
      "authority_projection",
    ]);
    expect(normalized).toContain(
      "left join reflection_record_payload_representation_heads as protected_head",
    );
    expect(normalized).toContain("protected_head.representation = 'protected'");
    expect(normalized).toContain(
      "$6 = 'without_protected_head' and protected_head.record_id is null",
    );
    expect(normalized).toContain(
      "$7 in ('authority_projection', 'organization') and protected_head.record_id is not null",
    );
    expect(normalized).toContain(
      "end <= least($5::integer, case when $7 = 'organization' then 2 else 0 end)",
    );
    expect(claimSql.statement).toContain("FOR UPDATE OF work SKIP LOCKED");
  });

  test("lets ordinary-any admission claim Plain work despite a protected sibling", async () => {
    const now = new Date("2026-09-11T10:00:00.000Z");
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("update reflection_record_semantic_work")
        && !normalized.includes("returning")) return [] as Row[];
      if (statement.includes("WITH candidate AS")) {
        return [{
          record_id: "record:plain",
          generation: 1,
          change_reason: "created",
          stage: "organization",
          lease_token: "33333333-3333-4333-8333-333333333333",
          due_since: now,
          started_at: now,
          execution_representation: "ordinary",
          execution_maximum_stage: 2,
          accepted_model_binding: null,
          accepted_model_binding_generation: null,
        }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(3)),
      clock: () => now,
    });

    expect(await store.claimNext(undefined, {
      representationAdmission: { ordinary: "any", protected: "none" },
    })).toMatchObject({
      status: "claimed",
      executionRepresentation: "ordinary",
      maximumStage: "organization",
      claim: { recordRef: "record:plain", stage: "organization" },
    });
    const claimSql = value.queries.find((query) => query.statement.includes("WITH candidate AS"))!;
    expect(claimSql.parameters?.slice(4, 7)).toEqual([2, "any", "none"]);
    expect(normalizedSql(claimSql.statement)).toContain(
      "$6 = 'any' and case work.stage",
    );
  });

  test("rejects a stale claim and quarantines exhausted work with a cooldown", async () => {
    let deferring = false;
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("update reflection_record_semantic_work")
        && normalized.includes("returning state")) {
        deferring = true;
        return [{ state: "quarantined" }] as unknown as Row[];
      }
      if (normalized.includes("completed_generation") && normalized.includes("returning")) {
        return [];
      }
      if (normalized.startsWith("select completed_generation")) {
        return [{ completed_generation: 2 }] as unknown as Row[];
      }
      if (normalized.includes("select generation")) {
        return [{ generation: 4 }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(4)),
      clock: () => new Date("2026-08-14T10:00:00.000Z"),
    });
    const claim = {
      logicalObjectRef: "record:one",
      generation: 3,
      recordRef: "record:one",
      changeReason: "revised" as const,
      stage: "organization" as const,
      leaseToken: "11111111-1111-4111-8111-111111111111",
    };
    expect(await store.complete({ claim })).toEqual({ status: "superseded" });
    expect(await store.defer({
      claim,
      failureCode: "unexpected_failure",
      failureDetail: "unexpected_candidate_stage_failure",
    }))
      .toEqual({ status: "quarantined" });
    expect(deferring).toBeTrue();
    const deferSql = normalizedSql(value.queries.find((query) =>
      normalizedSql(query.statement).includes("returning state")
    )?.statement ?? "");
    expect(deferSql).toContain("recover_after = case");
    expect(deferSql).toContain("failure_code =");
    expect(deferSql).toContain("failure_detail =");
    expect(deferSql).not.toContain("recovery_policy_version =");
    expect(value.queries.find((query) =>
      normalizedSql(query.statement).includes("returning state")
    )?.parameters).toContain("unexpected_candidate_stage_failure");
  });

  test("holds a stale saved publication for an explicitly authorized fresh calculation", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("select") && normalized.includes("manual_recovery_id")) {
        return [];
      }
      if (normalized.startsWith("update reflection_record_semantic_work")
        && normalized.includes("returning state")) {
        return [{ state: "quarantined" }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(4)),
      clock: () => new Date("2026-11-27T10:00:00.000Z"),
    });
    expect(await store.defer({
      claim: {
        logicalObjectRef: "record:stale-plan",
        generation: 3,
        recordRef: "record:stale-plan",
        changeReason: "created",
        stage: "organization",
        leaseToken: "11111111-1111-4111-8111-111111111111",
      },
      failureCode: "publication_unavailable",
      failureDetail: "publication_plan_stale",
      requiresFreshCalculation: true,
    })).toEqual({ status: "quarantined" });
    const query = value.queries.find((candidate) =>
      normalizedSql(candidate.statement).includes("returning state")
    );
    const statement = normalizedSql(query?.statement ?? "");
    expect(statement).toContain("state = case when true then 'quarantined'");
    expect(statement).toContain("recover_after = 'infinity'::timestamptz");
    expect(statement).toContain("organizer_proposal_checkpoint =");
    expect(statement).toContain("organizer_proposal_resumed_at =");
    expect(statement).toContain("recovery_policy_version =");
    expect(query?.parameters).toContain("publication_plan_stale");
    expect(normalizedSql(value.queries[0]!.statement)).toContain("for update");
    expect(value.queries.every(candidate => !candidate.statement.includes("pg_advisory")))
      .toBeTrue();
  });

  test.each([
    { changeReason: "revised", failureCode: "publication_unavailable", failureDetail: "publication_budget_exhausted" },
    { changeReason: "dependency_lost", failureCode: "candidate_unavailable", failureDetail: "candidate_topology_capacity_exceeded" },
  ] as const)("holds $failureDetail until the generation changes", async ({ changeReason, failureCode, failureDetail }) => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("update reflection_record_semantic_work")
        && normalized.includes("returning state")) {
        return [{ state: "quarantined" }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(4)),
      clock: () => new Date("2026-11-30T10:00:00.000Z"),
    });
    expect(await store.defer({
      claim: {
        logicalObjectRef: "record:over-capacity",
        generation: 5,
        recordRef: "record:over-capacity",
        changeReason,
        stage: "organization",
        leaseToken: "11111111-1111-4111-8111-111111111111",
      },
      failureCode,
      failureDetail,
      stableCapacityHold: true,
    })).toEqual({ status: "quarantined" });
    const query = value.queries.find((candidate) =>
      normalizedSql(candidate.statement).includes("returning state")
    );
    const statement = normalizedSql(query?.statement ?? "");
    expect(statement).toContain("state = case when true then 'quarantined'");
    expect(statement).toContain("recover_after = 'infinity'::timestamptz");
    expect(query?.parameters).toContain(failureDetail);
    expect(statement).toContain("recovery_policy_version =");
    expect(statement).not.toContain("organizer_proposal_checkpoint =");
    expect(statement).not.toContain("organizer_proposal_resumed_at =");
  });

  test.each([
    "recoverable_availability",
    "key_waiting",
  ] as const)("persists an ordinary fallback completion reason: %s", async ordinaryFallbackReason => {
    const now = new Date("2026-09-12T10:00:00.000Z");
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (
        normalized.startsWith("update reflection_record_semantic_work")
        && normalized.includes("returning record_id")
      ) return [{record_id: "record:one"}] as unknown as Row[];
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(4)),
      clock: () => now,
    });
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:one",
      generation: 3,
      recordRef: "record:one",
      changeReason: "revised",
      stage: "organization",
      leaseToken: "11111111-1111-4111-8111-111111111111",
    };

    expect(await store.complete({claim, ordinaryFallbackReason}))
      .toMatchObject({status: "accepted"});
    const completion = value.queries[0]!;
    expect(normalizedSql(completion.statement)).toContain("ordinary_fallback_reason =");
    expect(completion.parameters).toContain(ordinaryFallbackReason);
  });

  test("reclaims an eligible quarantine in the same generation", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("update reflection_record_semantic_work")
        && !normalized.includes("returning")) return [];
      if (statement.includes("WITH candidate AS")) {
        return [{
          record_id: "record:recovered",
          generation: 7,
          change_reason: "created",
          stage: "organization",
          lease_token: "11111111-1111-4111-8111-111111111111",
          recovered_from_quarantine: true,
          due_since: new Date("2026-08-14T09:00:00.000Z"),
          started_at: new Date("2026-08-14T09:30:00.000Z"),
          accepted_model_binding: null,
          accepted_model_binding_generation: null,
        }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(8)),
      clock: () => new Date("2026-08-14T10:00:00.000Z"),
    });
    const claimed = await store.claimNext();
    expect(claimed).toMatchObject({
      status: "claimed",
      claim: {
        recordRef: "record:recovered",
        generation: 7,
        recoveredFromQuarantine: true,
      },
    });
    const claimSql = value.queries.find((query) => query.statement.includes("WITH candidate AS"));
    expect(claimSql?.statement).toContain("work.recover_after <= $1");
    expect(claimSql?.statement).toContain("work.recovery_policy_version < 2");
    expect(claimSql?.statement).toContain("WHEN candidate.recovered_from_quarantine THEN 1");
    expect(normalizedSql(claimSql?.statement ?? "")).toContain(
      "recovery_policy_version = greatest( work.recovery_policy_version, 2 )",
    );
  });

  test("completes an obsolete parent conflict at its admission stage", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (
        normalized.startsWith("update reflection_record_semantic_work")
        && normalized.includes("returning record_id")
      ) return [{ record_id: "record:child" }] as unknown as Row[];
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(9)),
      clock: () => new Date("2026-08-14T10:00:00.000Z"),
    });
    expect(await store.complete({
      claim: {
        logicalObjectRef: "record:child",
        generation: 4,
        recordRef: "record:child",
        changeReason: "parent_conflict",
        stage: "authority_projection",
        leaseToken: "11111111-1111-4111-8111-111111111111",
      },
    })).toMatchObject({ status: "accepted" });
    const completionSql = normalizedSql(value.queries[0]?.statement ?? "");
    expect(completionSql).toContain("stage =");
    expect(completionSql).toContain("change_reason =");
    expect(completionSql).toContain("ordinary_fallback_reason =");
    expect(value.queries[0]?.parameters).not.toContain("recoverable_availability");
    expect(value.queries[0]?.parameters).not.toContain("key_waiting");
  });
});

describe("PostgreSQL verified semantic completion", () => {
  test("settles the exact verified generation and clears its live scheduling state", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("select") && normalized.includes("for update")) {
        return [{ generation: 3, completed_generation: 1 }] as unknown as Row[];
      }
      if (normalized.startsWith("update reflection_record_semantic_work")) {
        return [] as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(11)),
    });

    await store.completeVerifiedGeneration({recordRef: "record:one", generation: 3});

    expect(value.queries).toHaveLength(2);
    const lock = normalizedSql(value.queries[0]!.statement);
    expect(lock).toContain("select generation, completed_generation");
    expect(lock).toContain("for update");
    const update = normalizedSql(value.queries[1]!.statement);
    for (const assignment of [
      "completed_generation =", "state =", "claim_generation =", "lease_token =",
      "lease_expires_at =", "next_attempt_at =", "quarantine_round =", "recover_after =",
      "failure_code =", "ordinary_fallback_reason =", "completed_at = now()",
      "updated_at = greatest(reflection_record_semantic_work.updated_at, now())",
    ]) expect(update).toContain(assignment);
    expect(update).toContain("where reflection_record_semantic_work.record_id =");
  });

  test("acknowledges a prior generation without disturbing newer scheduling", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("select") && normalized.includes("for update")) {
        return [{ generation: 5, completed_generation: 2 }] as unknown as Row[];
      }
      if (normalized.startsWith("update reflection_record_semantic_work")) {
        return [] as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(12)),
    });

    await store.completeVerifiedGeneration({recordRef: "record:one", generation: 3});

    const update = normalizedSql(value.queries[1]!.statement);
    expect(update).toContain("completed_generation =");
    expect(update).toContain("updated_at = greatest(reflection_record_semantic_work.updated_at, now())");
    for (const preserved of [
      "state =", "claim_generation =", "lease_token =", "lease_expires_at =",
      "next_attempt_at =", "quarantine_round =", "recover_after =", "failure_code =",
      "ordinary_fallback_reason =", "completed_at =",
    ]) expect(update).not.toContain(preserved);
  });

  test("replays an already completed generation without another mutation", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("select") && normalized.includes("for update")) {
        return [{ generation: 5, completed_generation: 3 }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(13)),
    });

    await store.completeVerifiedGeneration({recordRef: "record:one", generation: 3});
    expect(value.queries).toHaveLength(1);
  });

  test("rejects absent, future, and malformed verified generations", async () => {
    let selected: RecordProductPostgresRow[] = [];
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      if (normalizedSql(statement).startsWith("select")) {
        return selected as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(14)),
    });

    expect(store.completeVerifiedGeneration({recordRef: "record:absent", generation: 1}))
      .rejects.toThrow("no matching source generation");
    selected = [{generation: 2, completed_generation: 1}];
    expect(store.completeVerifiedGeneration({recordRef: "record:one", generation: 3}))
      .rejects.toThrow("no matching source generation");
    expect(store.completeVerifiedGeneration({recordRef: "record:one", generation: 0}))
      .rejects.toThrow("must be positive");
  });

  test("ordinary completion accepts an exact generation already verified by recovery", async () => {
    const now = new Date("2026-09-12T10:00:00.000Z");
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("update reflection_record_semantic_work")) {
        return [] as Row[];
      }
      if (normalized.startsWith("select completed_generation")) {
        return [{completed_generation: 3}] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(15)),
      clock: () => now,
    });
    const claim: DurableSleepClaim = {
      logicalObjectRef: "record:one", recordRef: "record:one", generation: 3,
      changeReason: "revised", stage: "organization", leaseToken: "lease:expired",
    };

    expect(await store.complete({claim})).toMatchObject({status: "accepted"});
    expect(value.queries).toHaveLength(2);
    expect(normalizedSql(value.queries[1]!.statement))
      .toContain("select completed_generation");
  });
});

describe("PostgreSQL semantic work repair and publication", () => {
  test("bounds both conflict children and per-child parent fan-out", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      if (normalizedSql(statement).includes("with conflict_children as materialized")) {
        return [] as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(10)),
    });
    expect(await store.admitParentConflictsPage({ limit: 16 })).toEqual({
      admitted: 0,
    });
    const discovery = value.queries[0];
    expect(normalizedSql(discovery?.statement ?? "")).toContain(
      "having count(*) > 1 and count(*) <= $2",
    );
    expect(normalizedSql(discovery?.statement ?? "")).not.toContain(
      "join reflection_records as child",
    );
    expect(normalizedSql(discovery?.statement ?? "")).toContain(
      "not exists ( select 1 from reflection_record_semantic_work as admitted",
    );
    expect(normalizedSql(discovery?.statement ?? "")).toContain(
      "admitted.change_reason = 'parent_conflict' and admitted.state <> 'complete'",
    );
    expect(discovery?.parameters).toEqual([16, 32]);
  });

  test("accepts PostgreSQL bigint counters returned as decimal strings", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      if (normalizedSql(statement).includes("count(*) filter")) {
        return [{
          backlog: "906",
          ready: "127",
          claimed: "2",
          quarantined: "43",
          maximum_attempts: 8,
          oldest_due_at: "2026-08-14 09:00:00+00",
        }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(5)),
    });
    expect(await store.health()).toEqual({
      backlog: 906,
      ready: 127,
      claimed: 2,
      quarantined: 43,
      maximumAttempts: 8,
      oldestDueAt: new Date("2026-08-14T09:00:00.000Z"),
    });
    expect(normalizedSql(value.queries.at(-1)?.statement ?? "")).toContain(
      "inner join reflection_records",
    );
    expect(normalizedSql(value.queries.at(-1)?.statement ?? "")).toMatch(
      /record\.disposition = \$[0-9]+/u,
    );
    expect(normalizedSql(value.queries.at(-1)?.statement ?? "")).toContain(
      "count(*) filter (where work.state <> 'complete')",
    );
    expect(normalizedSql(value.queries.at(-1)?.statement ?? "")).toContain(
      "filter (where work.state <> 'complete')",
    );
  });

  test("reserves and restartably drains one bounded source-change cursor", async () => {
    const sourceChange = new Uint8Array(32).fill(7);
    const sourceDependency = new Uint8Array(32).fill(8);
    let reserved = false;
    let continuation: string | null = null;
    let completed = false;
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
      parameters?: readonly RecordProductPostgresScalar[],
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.startsWith("insert into reflection_record_source_change_repairs")) {
        if (reserved) return [];
        reserved = true;
        return [{ source_change_commitment: sourceChange }] as unknown as Row[];
      }
      if (normalized.includes("from reflection_record_source_change_repairs")) {
        return (completed || !reserved ? [] : [{
          source_change_commitment: sourceChange,
          source_dependency_commitment: sourceDependency,
          continuation,
        }]) as unknown as Row[];
      }
      if (normalized.includes("from reflection_record_source_dependency_index")) {
        return (continuation === null
          ? [{ record_id: "record:a" }, { record_id: "record:b" }]
          : [{ record_id: "record:b" }]) as unknown as Row[];
      }
      if (statement.includes("pg_advisory_xact_lock")) return [];
      if (normalized.includes("select assigned_generation")) return [];
      if (normalized.includes("select generation") && normalized.includes("for update")) return [];
      if (normalized.includes("insert into reflection_record_semantic_work_admissions")) return [];
      if (normalized.includes("insert into reflection_record_semantic_work")) return [];
      if (normalized.startsWith("update reflection_record_source_change_repairs")
        && normalized.includes("set continuation")) {
        continuation = parameters?.[0] as string;
        return [];
      }
      if (normalized.startsWith("update reflection_record_source_change_repairs")
        && normalized.includes("set completed_at")) {
        completed = true;
        return [];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(6)),
    });
    expect(await store.reserveSourceRepair({
      sourceChangeCommitment: sourceChange,
      sourceDependencyCommitment: sourceDependency,
    })).toEqual({ reserved: true });
    expect(await store.reserveSourceRepair({
      sourceChangeCommitment: sourceChange,
      sourceDependencyCommitment: sourceDependency,
    })).toEqual({ reserved: false });
    expect(await store.repairSourceDependentsPage({ limit: 1 })).toEqual({
      consumed: 1,
      admitted: 1,
      pending: true,
    });
    expect(String(continuation)).toBe("record:a");
    expect(await store.repairSourceDependentsPage({ limit: 1 })).toEqual({
      consumed: 1,
      admitted: 1,
      pending: false,
    });
    expect(await store.repairSourceDependentsPage({ limit: 1 })).toEqual({
      consumed: 0,
      admitted: 0,
      pending: false,
    });
    expect(completed).toBeTrue();
  });

  test("restartably admits direct parents for one changed child Record", async () => {
    const changeCommitment = new Uint8Array(32).fill(11);
    let continuation: string | null = null;
    let completed = false;
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
      parameters?: readonly RecordProductPostgresScalar[],
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("from reflection_record_dependency_change_repairs")) {
        return completed ? [] : [{
          change_commitment: changeCommitment,
          changed_record_id: "record:child",
          continuation,
        }] as unknown as Row[];
      }
      if (normalized.includes("from reflection_record_dependencies")) {
        return (continuation === null
          ? [{ parent_record_id: "record:p1" }, { parent_record_id: "record:p2" }]
          : [{ parent_record_id: "record:p2" }]) as unknown as Row[];
      }
      if (statement.includes("pg_advisory_xact_lock")) return [];
      if (normalized.includes("select assigned_generation")) return [];
      if (normalized.includes("select generation") && normalized.includes("for update")) return [];
      if (normalized.includes("insert into reflection_record_semantic_work_admissions")) return [];
      if (normalized.includes("insert into reflection_record_semantic_work")) return [];
      if (normalized.startsWith("update reflection_record_dependency_change_repairs")
        && normalized.includes("set continuation")) {
        continuation = parameters?.[0] as string;
        return [];
      }
      if (normalized.startsWith("update reflection_record_dependency_change_repairs")
        && normalized.includes("set completed_at")) {
        completed = true;
        return [];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(6)),
    });
    expect(await store.repairRecordDependentsPage({ limit: 1 })).toEqual({
      consumed: 1,
      admitted: 1,
      pending: true,
    });
    expect(String(continuation)).toBe("record:p1");
    expect(await store.repairRecordDependentsPage({ limit: 1 })).toEqual({
      consumed: 1,
      admitted: 1,
      pending: false,
    });
    expect(await store.repairRecordDependentsPage({ limit: 1 })).toEqual({
      consumed: 0,
      admitted: 0,
      pending: false,
    });
    expect(completed).toBeTrue();
    const parentQuery = value.queries.find(({ statement }) =>
      normalizedSql(statement).includes("from reflection_record_dependencies")
    );
    expect(normalizedSql(parentQuery?.statement ?? "")).toContain(
      "reflection_record_dependencies.child_record_id",
    );
    expect(normalizedSql(parentQuery?.statement ?? "")).toContain(
      "select parent_record_id from reflection_record_dependencies",
    );
    expect(normalizedSql(parentQuery?.statement ?? "")).toContain(
      "union (select record_id from reflection_record_authority_dependencies",
    );
    expect(normalizedSql(parentQuery?.statement ?? "")).toContain(
      "reflection_record_authority_dependencies.dependency_record_id",
    );
    expect(normalizedSql(parentQuery?.statement ?? "")).toContain(
      "reflection_records.lifecycle",
    );
    expect(parentQuery?.parameters).toContain("record:child");
  });

  test("indexes cited and exposed sources and records in one publication transaction", async () => {
    const queries: Query[] = [];
    const sourceDependencies: string[] = [];
    const tx: RecordProductPostgresExecutor = {
      async query<Row extends RecordProductPostgresRow>(
        statement: string,
        parameters?: readonly RecordProductPostgresScalar[],
      ) {
        queries.push({ statement, ...(parameters === undefined ? {} : { parameters }) });
        const normalized = normalizedSql(statement);
        if (statement.includes("pg_advisory_xact_lock")) return [] as Row[];
        if (normalized.includes("select assigned_generation")) return [] as Row[];
        if (normalized.includes("select generation") && normalized.includes("for update")) {
          return [] as Row[];
        }
        if (normalized.includes("insert into reflection_record_semantic_work_admissions")) {
          return [] as Row[];
        }
        if (normalized.includes("insert into reflection_record_semantic_work")) return [] as Row[];
        if (normalized.includes("insert into reflection_record_source_dependency_index")) {
          return [] as Row[];
        }
        if (normalized.includes("insert into reflection_record_authority_dependencies")) {
          return [] as Row[];
        }
        throw new Error(`unexpected SQL: ${statement}`);
      },
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>() =>
      [] as readonly Row[]
    );
    const base = publication();
    const exposed: DurableRecordPublication = {
      ...base,
      record: {
        ...base.record,
        semantic: {
          ...base.record.semantic,
          modelExposureDependencies: [
            {
              kind: "source",
              sourceKind: "memory",
              logicalSourceRef: "memory:uncited",
              observedRevision: "7",
              observedContentFingerprint: "sha256:uncited",
              terminalAuthorityLeafHandle: "namespace:uncited",
            },
            {
              kind: "record",
              recordRef: "record:uncited",
              observedProcessingGeneration: 4,
              terminalAuthorityLeafHandles: ["namespace:record-uncited"],
            },
          ],
        },
      },
    };
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: {
        sourceDependency(input: { logicalSourceRef: string }) {
          sourceDependencies.push(input.logicalSourceRef);
          return new Uint8Array(32).fill(sourceDependencies.length);
        },
        publication() {
          return new Uint8Array(32).fill(9);
        },
      } as never,
      clock: () => new Date("2026-09-11T10:00:00.000Z"),
    });

    await store.attachPublicationWithinTransaction(tx, exposed);
    expect(sourceDependencies).toEqual([
      "memory:private-value",
      "memory:uncited",
    ]);
    const sourceIndex = queries.find(query => normalizedSql(query.statement)
      .includes("insert into reflection_record_source_dependency_index"));
    expect(sourceIndex).toBeDefined();
    expect(sourceIndex?.parameters).toContain("record:new");
    const recordExposure = queries.find(query => normalizedSql(query.statement)
      .includes("insert into reflection_record_authority_dependencies"));
    expect(recordExposure).toBeDefined();
    expect(recordExposure?.parameters).toContainAllValues([
      "record:new",
      "record:uncited",
    ]);
  });

  test("installs source commitments and admits only the new head in one transaction", async () => {
    const queries: Query[] = [];
    const generations = new Map<string, number>();
    const tx: RecordProductPostgresExecutor = {
      async query<Row extends RecordProductPostgresRow>(
        statement: string,
        parameters?: readonly RecordProductPostgresScalar[],
      ) {
        queries.push({ statement, ...(parameters === undefined ? {} : { parameters }) });
        const normalized = normalizedSql(statement);
        if (statement.includes("pg_advisory_xact_lock")) return [];
        if (normalized.includes("select assigned_generation")) return [];
        if (normalized.includes("select generation") && normalized.includes("for update")) {
          const generation = generations.get(parameters?.[0] as string);
          return (generation === undefined ? [] : [{ generation }]) as unknown as Row[];
        }
        if (normalized.includes("insert into reflection_record_semantic_work_admissions")) {
          return [];
        }
        if (normalized.includes("insert into reflection_record_semantic_work")) {
          generations.set(parameters?.[0] as string, parameters?.[1] as number);
          return [];
        }
        if (statement.includes("reflection_record_source_dependency_index")) return [];
        if (statement.includes("reflection_record_dependency_change_repairs")) return [];
        throw new Error(`unexpected SQL: ${statement}`);
      },
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>() =>
      [] as readonly Row[]
    );
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(5)),
      clock: () => new Date("2026-08-14T10:00:00.000Z"),
    });
    await store.attachPublicationWithinTransaction(tx, publication(true));
    expect(queries.filter(({ statement }) =>
      normalizedSql(statement).includes("insert into reflection_record_semantic_work_admissions")
    )).toHaveLength(1);
    expect(generations).toEqual(new Map([["record:new", 1]]));
    expect(queries.some(({ statement }) =>
      statement.includes("reflection_record_source_dependency_index")
    )).toBeTrue();
    expect(queries.some(({ statement }) =>
      statement.includes("reflection_record_dependency_change_repairs")
    )).toBeTrue();
  });

  test("delays exactly one scheduled review for a derived head", async () => {
    const queries: Query[] = [];
    const tx: RecordProductPostgresExecutor = {
      async query<Row extends RecordProductPostgresRow>(
        statement: string,
        parameters?: readonly RecordProductPostgresScalar[],
      ) {
        queries.push({ statement, ...(parameters === undefined ? {} : { parameters }) });
        const normalized = normalizedSql(statement);
        if (statement.includes("pg_advisory_xact_lock")) return [] as Row[];
        if (normalized.includes("select assigned_generation")) return [] as Row[];
        if (normalized.includes("select generation") && normalized.includes("for update")) {
          return [] as Row[];
        }
        if (normalized.includes("insert into reflection_record_semantic_work_admissions")) {
          return [] as Row[];
        }
        if (normalized.includes("insert into reflection_record_semantic_work")) return [] as Row[];
        if (statement.includes("reflection_record_source_dependency_index")) return [] as Row[];
        if (statement.includes("reflection_record_dependency_change_repairs")) return [] as Row[];
        throw new Error(`unexpected SQL: ${statement}`);
      },
    };
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>() =>
      [] as readonly Row[]
    );
    const now = new Date("2026-08-14T10:00:00.000Z");
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(5)),
      clock: () => now,
    });
    await store.attachPublicationWithinTransaction(tx, publication(true, 1));
    const workInsert = queries.find(({ statement }) =>
      normalizedSql(statement).includes("insert into reflection_record_semantic_work")
      && !normalizedSql(statement).includes("admissions")
    );
    expect(workInsert?.parameters).toContain("scheduled_review");
    expect(workInsert?.parameters).toContain("2026-08-14T10:05:00.000Z");
    expect(queries.filter(({ statement }) =>
      normalizedSql(statement).includes("insert into reflection_record_semantic_work_admissions")
    )).toHaveLength(1);
  });

  test("bounds bootstrap pages and returns a restart cursor without payload content", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
      parameters?: readonly RecordProductPostgresScalar[],
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("left join reflection_record_semantic_work")) {
        return [
          {
            record_id: "record:a",
            processing_generation: 2,
            structural_height: 0,
            work_record_id: null,
          },
          {
            record_id: "record:b",
            processing_generation: 1,
            structural_height: 1,
            work_record_id: null,
          },
        ] as unknown as Row[];
      }
      if (statement.includes("pg_try_advisory_xact_lock")) {
        return [{ locked: true }] as unknown as Row[];
      }
      if (statement.includes("pg_advisory_xact_lock")) return [];
      if (normalized.includes("from reflection_records where")) {
        return [{
          processing_generation: 2,
          structural_height: 0,
          lifecycle: "current",
          disposition: "available",
        }] as unknown as Row[];
      }
      if (normalized.includes("select state, change_reason, completion_outcome")
        && normalized.includes("for update")) return [];
      if (normalized.includes("select record_id from reflection_record_semantic_work")) {
        return [];
      }
      if (normalized.includes("select assigned_generation")) return [];
      if (normalized.includes("select generation") && normalized.includes("for update")) return [];
      if (normalized.includes("insert into reflection_record_semantic_work_admissions")) return [];
      if (normalized.includes("insert into reflection_record_semantic_work")) return [];
      throw new Error(`unexpected SQL: ${statement} ${String(parameters)}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(6)),
    });
    expect(await store.bootstrapPage({ limit: 1 })).toEqual({
      admitted: 1,
      continuation: "record:a",
    });
    expect(() => store.bootstrapPage({ limit: 257 })).toThrow(RangeError);
    const bootstrapSql = value.queries.find((query) =>
      normalizedSql(query.statement).includes("left join reflection_record_semantic_work")
    );
    expect(bootstrapSql?.statement).not.toContain("payload");
    expect(normalizedSql(bootstrapSql?.statement ?? "")).toContain("state =");
    expect(normalizedSql(bootstrapSql?.statement ?? "")).toContain("change_reason <>");
    expect(normalizedSql(bootstrapSql?.statement ?? ""))
      .toContain("completion_outcome <>");
    expect(bootstrapSql?.parameters).toContain(2);
  });

  test("rechecks bootstrap candidates under lock and preserves newer provider holds", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
      parameters?: readonly RecordProductPostgresScalar[],
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("left join reflection_record_semantic_work")) {
        return ["record:unknown", "record:manual"].map(record_id => ({
          record_id,
          processing_generation: 5,
          structural_height: 1,
          work_record_id: record_id,
        })) as unknown as Row[];
      }
      if (statement.includes("pg_try_advisory_xact_lock")) {
        return [{ locked: true }] as unknown as Row[];
      }
      if (statement.includes("pg_advisory_xact_lock")) return [];
      if (normalized.includes("from reflection_records where")) {
        return [{
          processing_generation: 5,
          structural_height: 1,
          lifecycle: "current",
          disposition: "available",
        }] as unknown as Row[];
      }
      if (normalized.includes("select state, change_reason, completion_outcome")
        && normalized.includes("for update")) {
        return [{
          state: parameters?.includes("record:unknown") ? "complete" : "due",
          change_reason: "dependency_lost",
          completion_outcome: parameters?.includes("record:unknown")
            ? "provider_outcome_unknown"
            : null,
        }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(
        new Uint8Array(32).fill(27),
      ),
    });

    expect(await store.bootstrapPage({ limit: 2 })).toEqual({ admitted: 0 });
    expect(value.queries.filter(query =>
      query.statement.includes("pg_try_advisory_xact_lock")
    )).toHaveLength(2);
    expect(value.queries.filter(query =>
      normalizedSql(query.statement).includes(
        "select state, change_reason, completion_outcome",
      ) && normalizedSql(query.statement).includes("for update")
    )).toHaveLength(2);
    expect(value.queries.some(query =>
      normalizedSql(query.statement).includes(
        "insert into reflection_record_semantic_work_admissions",
      )
    )).toBeFalse();
  });

  test("admits completed missing Room projections and restages outstanding organization work", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("left join reflection_record_search_projections")
        && normalized.includes("for update of reflection_record_semantic_work skip locked")) {
        return [
          {
            record_id: "record:a",
            processing_generation: 3,
            structural_height: 1,
            generation: 7,
            completed_generation: 7,
            state: "complete",
          },
          {
            record_id: "record:b",
            processing_generation: 2,
            structural_height: 1,
            generation: 4,
            completed_generation: 3,
            state: "quarantined",
          },
        ] as unknown as Row[];
      }
      if (statement.includes("pg_advisory_xact_lock")) return [];
      if (normalized.includes("select assigned_generation")) return [];
      if (normalized.includes("select generation") && normalized.includes("for update")) {
        return [{ generation: 7, change_reason: "scheduled_review", state: "complete" }] as unknown as Row[];
      }
      if (normalized.includes("insert into reflection_record_semantic_work_admissions")) return [];
      if (normalized.startsWith("update reflection_record_semantic_work")
        && !normalized.includes("returning")) return [];
      if (normalized.startsWith("update reflection_record_semantic_work")
        && normalized.includes("returning record_id")) {
        return [{ record_id: "record:any" }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(10)),
      clock: () => new Date("2026-10-06T10:00:00.000Z"),
    });
    expect(await store.admitMissingRoomProjectionPage({
      limit: 2,
      policyVersion: "room-anchor-v1",
    })).toEqual({ admitted: 2 });
    const selection = value.queries.find((query) =>
      normalizedSql(query.statement).includes("room_anchor_commitment is null")
    );
    const selectionSql = normalizedSql(selection?.statement ?? "");
    expect(selectionSql).toContain("reflection_records.lifecycle =");
    expect(selectionSql).toContain("reflection_record_semantic_work.state <>");
    expect(selectionSql).toContain("reflection_record_semantic_work.change_reason <>");
    expect(selectionSql).toContain(
      "reflection_record_semantic_work.completed_generation < reflection_record_semantic_work.generation",
    );
    expect(selectionSql).toContain(
      "reflection_record_search_projections.record_processing_generation <> reflection_records.processing_generation",
    );
    expect(selectionSql).toContain(
      "for update of reflection_record_semantic_work skip locked",
    );
    const updates = value.queries.filter((query) =>
      normalizedSql(query.statement).startsWith("update reflection_record_semantic_work")
    );
    expect(updates.some((query) => query.parameters?.includes(true))).toBe(true);
    expect(updates.some((query) => query.parameters?.includes("search_projection"))).toBe(true);
  });

  test("re-admits only undispatched candidate-record-change quarantines when requested", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("inner join reflection_record_semantic_work")) {
        return [
          {
            record_id: "record:a",
            processing_generation: 2,
            structural_height: 0,
          },
          {
            record_id: "record:b",
            processing_generation: 3,
            structural_height: 1,
          },
        ] as unknown as Row[];
      }
      if (statement.includes("pg_advisory_xact_lock")) return [];
      if (normalized.includes("accepted_model_binding")
        && normalized.includes("for update")) {
        return [{
          state: "quarantined",
          failure_code: "candidate_unavailable",
          failure_detail: "candidate_record_changed",
          accepted_model_binding: null,
        }] as unknown as Row[];
      }
      if (normalized.includes("select assigned_generation")) return [];
      if (normalized.includes("select generation") && normalized.includes("for update")) {
        return [{
          generation: 8,
          change_reason: "created",
          state: "quarantined",
        }] as unknown as Row[];
      }
      if (normalized.includes("insert into reflection_record_semantic_work_admissions")) return [];
      if (normalized.startsWith("update reflection_record_semantic_work")) return [];
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(9)),
      clock: () => new Date("2026-08-21T10:00:00.000Z"),
    });
    expect(await store.recoverCandidatePolicyQuarantinesPage({
      limit: 1,
      policyVersion: "authority-aware-parent-normalization-v1",
      undispatchedCandidateRecordChangedOnly: true,
    })).toEqual({ admitted: 1, continuation: "record:a" });
    const recoverySql = value.queries.find((query) =>
      normalizedSql(query.statement).includes("inner join reflection_record_semantic_work")
    );
    expect(recoverySql?.statement).not.toContain("payload");
    expect(normalizedSql(recoverySql?.statement ?? "")).toContain("failure_code =");
    expect(normalizedSql(recoverySql?.statement ?? "")).toContain("failure_detail =");
    expect(normalizedSql(recoverySql?.statement ?? "")).toContain(
      "accepted_model_binding is null",
    );
    expect(recoverySql?.parameters).toContain("candidate_unavailable");
    expect(recoverySql?.parameters).toContain("candidate_record_changed");
  });

  test("skips a candidate quarantine reclaimed after the repair scan", async () => {
    const value = await verifiedConnection(async <Row extends RecordProductPostgresRow>(
      statement: string,
    ) => {
      const normalized = normalizedSql(statement);
      if (normalized.includes("inner join reflection_record_semantic_work")) {
        return [{
          record_id: "record:reclaimed",
          processing_generation: 2,
          structural_height: 0,
        }] as unknown as Row[];
      }
      if (statement.includes("pg_advisory_xact_lock")) return [];
      if (normalized.includes("accepted_model_binding")
        && normalized.includes("for update")) {
        return [{
          state: "claimed",
          failure_code: null,
          failure_detail: null,
          accepted_model_binding: { kind: "service", modelId: "retained" },
        }] as unknown as Row[];
      }
      throw new Error(`unexpected SQL: ${statement}`);
    });
    const store = new PostgresSemanticWorkStore({
      handle: value.handle,
      commitments: createHmacRecordSemanticCommitmentPort(
        new Uint8Array(32).fill(9),
      ),
      clock: () => new Date("2026-08-21T10:00:00.000Z"),
    });

    expect(await store.recoverCandidatePolicyQuarantinesPage({
      limit: 1,
      policyVersion: "authority-aware-parent-normalization-v1",
      undispatchedCandidateRecordChangedOnly: true,
    })).toEqual({ admitted: 0 });
    expect(value.queries.some((query) =>
      normalizedSql(query.statement).includes(
        "insert into reflection_record_semantic_work_admissions",
      )
    )).toBe(false);
  });
});
