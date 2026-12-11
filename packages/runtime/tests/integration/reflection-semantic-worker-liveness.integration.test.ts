import { afterAll, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { createPostgresJsCanonicalBridgeExecutor, type DirectDatabase } from "@nautilo/db";
import {
  DurableSleepOrganizationUnavailableError,
  DurableSleepSourceOwnerDisabledError,
  runDurableHierarchySleep,
  type DurableSleepClaim,
  type DurableSleepOrganizerView,
  type DurableSleepSemanticPort,
  type DurableOrganizerProposalCheckpoint,
} from "@nautilo/reflection";
import {
  PostgresSemanticWorkStore,
  PostgresColdAuthorityProof,
  PostgresCrossRoomOrganizerStore,
  createHmacAuthorityProjectionCheckpointPort,
  createHmacRecordSemanticCommitmentPort,
  verifyRecordProductPostgresHandle,
  type RecordProductPostgresConnection,
  type RecordProductPostgresExecutor,
  type RecordProductPostgresRow,
  type RecordProductPostgresScalar,
} from "@nautilo/reflection-bridge/server";

import { createReflectionOrganizationAttemptOpener } from "../../src/reflection/organization-attempt";
import { createProductionReflectionMemoryRuntime } from "../../src/reflection/production-reflection-memory";
import { SavedOrganizerPublications } from "../../src/reflection/saved-organizer-publication";
import { ReflectionSemanticWorker } from "../../src/reflection/semantic-sleep-worker";
import { createRecordProductPostgresConnection } from "../../src/stenographer/native-record-publication";
import {
  closeDirectDb,
  getDirectDb,
} from "./helpers";

const connectionString = process.env["NAUTILO_REFLECTION_LIVENESS_TEST_DATABASE_URL"];
const describePostgres = connectionString === undefined ? describe.skip : describe;
if (connectionString !== undefined && !/test|cruft|qa/iu.test(connectionString)) {
  throw new Error("Reflection liveness integration refuses a non-test-looking database URL");
}

const SEMANTIC: DurableSleepSemanticPort = {
  resolveParentConflict: async () => ({ status: "not_applicable" }),
  ensureAuthority: async () => ({ status: "ready" }),
  ensureSearchProjection: async () => ({ status: "ready" }),
  loadOrganizerView: async () => ({
    status: "unavailable",
    failureCode: "candidate_unavailable",
  }),
  resolveDependencyLoss: async () => ({ status: "not_applicable" }),
  invokeOrganizer: async () => "{}",
  applyProposal: async () => ({
    status: "unavailable",
    failureCode: "publication_unavailable",
  }),
};

async function waitForFirstPoll(worker: ReflectionSemanticWorker): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (worker.getHealth().lastPoll === null) {
    if (Date.now() >= deadline) throw new Error("Reflection worker did not finish its first poll");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function withIsolatedRecordProductTransaction<Result>(
  use: (input: Readonly<{
    db: DirectDatabase;
    handle: Awaited<ReturnType<typeof verifyRecordProductPostgresHandle>>;
    executor: RecordProductPostgresExecutor;
  }>) => Promise<Result>,
): Promise<Result> {
  const db = getDirectDb();
  const rollback = new Error("rollback isolated reflection integration transaction");
  let result: Result | undefined;
  try {
    await db.$client.begin(async (transaction) => {
      const executor: RecordProductPostgresExecutor = {
        async query<Row extends RecordProductPostgresRow = RecordProductPostgresRow>(
          statement: string,
          parameters: readonly RecordProductPostgresScalar[] = [],
        ): Promise<readonly Row[]> {
          const serialized = parameters.map((parameter) =>
            parameter instanceof Date ? parameter.toISOString() : parameter
          );
          const rows = await transaction.unsafe(statement, serialized as never[]);
          return rows as unknown as readonly Row[];
        },
      };
      const connection: RecordProductPostgresConnection = {
        query: executor.query.bind(executor),
        async transaction(callback) {
          return callback(executor);
        },
      };
      const transactionDb = new Proxy(db, {
        get(target, property, receiver) {
          if (property === "$client") return transaction;
          const value: unknown = Reflect.get(target, property, receiver);
          // Construction of the production composition uses the transaction
          // transport while retaining Drizzle's bound query builders.
          // eslint-disable-next-line @typescript-eslint/no-unsafe-return
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as DirectDatabase;
      result = await use({
        db: transactionDb,
        handle: await verifyRecordProductPostgresHandle(connection),
        executor,
      });
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return result as Result;
}

async function assertNoEligibleParentConflict(
  executor: RecordProductPostgresExecutor,
  now: Date,
): Promise<void> {
  const rows = await executor.query(
    `SELECT work.record_id
       FROM reflection_record_semantic_work AS work
       JOIN reflection_records AS record ON record.record_id = work.record_id
      WHERE record.disposition = 'available'
        AND work.change_reason = 'parent_conflict'
        AND (
          (work.state IN ('due', 'checkpointed', 'deferred')
            AND work.next_attempt_at <= $1)
          OR (work.state = 'claimed' AND work.lease_expires_at <= $1)
          OR (work.state = 'quarantined' AND work.recover_after <= $1)
        )
      LIMIT 1`,
    [now],
  );
  if (rows.length !== 0) {
    throw new Error("Reflection fairness fixture has a competing parent-conflict row");
  }
}

afterAll(async () => {
  await closeDirectDb();
});

describePostgres("Reflection semantic worker PostgreSQL liveness", () => {
  test("one model request completes two independently leased organization items", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      // Only the fixture is due at this clock, even when other suites left work.
      const observedAt = new Date(0);
      const semanticWork = new PostgresSemanticWorkStore({
        handle,
        clock: () => observedAt,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(23)),
      });
      const fixturePrefix = `runtime-integration:reflection-batch:${randomUUID()}`;
      const recordRefs = [`${fixturePrefix}:one`, `${fixturePrefix}:two`];
      let batchCalls = 0;
      const admittedClaims: DurableSleepClaim[] = [];
      const openSessions = new Set<string>();
      const closedSessions: string[] = [];
      const observedOutcomes: string[] = [];
      const openOrganizationAttempt = createReflectionOrganizationAttemptOpener({
        checkAvailable: async () => true,
        assertClaimCurrent: claim => semanticWork.isClaimCurrent(claim),
        async openAccess(identity, signal, claim) {
          expect(identity).toMatchObject({ family: "reflection", stage: "organization",
            workId: `sleep:${claim.logicalObjectRef}:${claim.generation}`, attemptId: claim.leaseToken });
          expect(signal.aborted).toBe(false);
          expect(await semanticWork.isClaimCurrent(claim)).toBe(true);
          admittedClaims.push(claim);
          openSessions.add(claim.recordRef);
          return {
            async assertCurrent() { expect(openSessions.has(claim.recordRef)).toBe(true); },
            async close() { openSessions.delete(claim.recordRef); closedSessions.push(claim.recordRef); },
          };
        },
        observe(observation) { observedOutcomes.push(observation.outcome); },
      });
      const viewFor = (recordRef: string): DurableSleepOrganizerView => ({
        changed: {
          handle: "R1",
          snapshot: {
            recordRef,
            observedContentFingerprint: `fingerprint:${recordRef}`,
            posture: "derived",
            anchors: ["room:integration"],
            statement: `Evidence ${recordRef}`,
            sourceRefs: [],
            childRecordRefs: [],
            structuralHeight: 0,
            lifecycle: "current",
          },
          dependency: { kind: "record", recordRef },
        },
        candidates: [{
          handle: "R2",
          snapshot: {
            recordRef: `${recordRef}:neighbor`,
            observedContentFingerprint: `fingerprint:${recordRef}:neighbor`,
            posture: "derived",
            anchors: ["room:integration"],
            statement: `Neighbor ${recordRef}`,
            sourceRefs: [],
            childRecordRefs: [],
            structuralHeight: 0,
            lifecycle: "current",
          },
          dependency: { kind: "record", recordRef: `${recordRef}:neighbor` },
        }],
        existingParents: [],
        maxSelectedChildren: 2,
      });
      const semantic: DurableSleepSemanticPort = {
        ...SEMANTIC,
        openOrganizationAttempt,
        loadOrganizerView: async (claim) => {
          expect(openSessions.has(claim.recordRef)).toBe(true);
          return { status: "ready", view: viewFor(claim.recordRef) };
        },
        invokeOrganizerBatch: async (claims) => {
          expect(claims).toHaveLength(2);
          expect(claims.every(claim => openSessions.has(claim.recordRef))).toBe(true);
          for (const claim of claims) expect(await semanticWork.isClaimCurrent(claim)).toBe(true);
          batchCalls += 1;
          return JSON.stringify({
            answers: claims.map((_, index) => ({
              question: `Q${index + 1}`,
              proposal: { operation: "no_change" },
            })),
          });
        },
        applyProposal: async ({ claim }) => {
          expect(openSessions.has(claim.recordRef)).toBe(true);
          expect(await semanticWork.isClaimCurrent(claim)).toBe(true);
          return {
            status: "applied", operation: "no_change", replayed: false,
            usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 },
          };
        },
      };

      for (const recordRef of recordRefs) {
        await executor.query(
          `INSERT INTO reflection_records (
             record_id, lifecycle, structural_height, producer_policy_version,
             processing_generation, payload_version, disposition
           ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1, 'available')`,
          [recordRef],
        );
        await executor.query(
          `INSERT INTO reflection_record_semantic_work (
             record_id, generation, completed_generation, change_reason, stage,
             state, attempt_count, next_attempt_at, due_since
           ) VALUES ($1, 1, 0, 'created', 'organization', 'checkpointed', 0,
                     $2, $2)`,
          [recordRef, observedAt],
        );
      }

      const result = await runDurableHierarchySleep({
        work: semanticWork,
        semantic,
        budget: {
          maxWorkItems: 2,
          hierarchy: {
            maxModelCalls: 2,
            maxVisitedRecords: 32,
            maxCreatedRecords: 2,
            maxTraversalWork: 32,
            maxStatementCharacters: 800,
          },
        },
      });
      expect(batchCalls).toBe(1);
      expect(admittedClaims.map(claim => claim.recordRef).sort()).toEqual([...recordRefs].sort());
      expect(closedSessions.sort()).toEqual([...recordRefs].sort());
      expect(openSessions.size).toBe(0);
      expect(observedOutcomes).toEqual(["completed", "completed"]);
      for (const claim of admittedClaims) expect(await semanticWork.isClaimCurrent(claim)).toBe(false);
      expect(result).toMatchObject({
        completed: 2,
        usage: { modelCalls: 1 },
        diagnostics: { modelBatches: 1, modelBatchItems: 2 },
      });
      const rows = await executor.query(
        `SELECT state, completed_generation
           FROM reflection_record_semantic_work
          WHERE record_id = ANY($1::text[])
          ORDER BY record_id`,
        [recordRefs],
      );
      expect(rows).toHaveLength(2);
      expect(rows.every((row) =>
        row["state"] === "complete" && row["completed_generation"] === 1)).toBe(true);
    });
  }, 15_000);

  test("yielded work rotates behind an untouched peer without losing backlog age", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      const admittedAt = new Date("1900-01-01T00:00:00.000Z");
      let now = admittedAt;
      const semanticWork = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(29)),
        clock: () => now,
      });
      const fixturePrefix = `runtime-integration:reflection-fairness:${randomUUID()}`;
      const firstRecordRef = `${fixturePrefix}:first`;
      const secondRecordRef = `${fixturePrefix}:second`;
      const recordRefs = [firstRecordRef, secondRecordRef];

      await assertNoEligibleParentConflict(executor, now);
      for (const recordRef of recordRefs) {
        await executor.query(
          `INSERT INTO reflection_records (
             record_id, lifecycle, structural_height, producer_policy_version,
             processing_generation, payload_version, disposition,
             created_at, updated_at
           ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1,
                     'available', $2, $2)`,
          [recordRef, now.toISOString()],
        );
        await semanticWork.enqueue({
          logicalObjectRef: recordRef,
          generation: 1,
          recordRef,
          changeReason: "parent_conflict",
        });
        now = new Date(now.getTime() + 1);
      }

      const first = await semanticWork.claimNext();
      expect(first).toMatchObject({
        status: "claimed",
        claim: { recordRef: firstRecordRef },
      });
      if (first.status !== "claimed") throw new Error("expected first fairness claim");
      const preservedDueSince = first.claim.timing?.admittedAtEpochMs ?? Number.NaN;
      expect(preservedDueSince).toBe(admittedAt.getTime());

      now = new Date(now.getTime() + 1);
      expect(await semanticWork.pause({
        claim: first.claim,
        nextAttemptAt: now.getTime() + 1,
      })).toMatchObject({ status: "accepted" });
      now = new Date(now.getTime() + 1);

      const untouched = await semanticWork.claimNext();
      expect(untouched).toMatchObject({
        status: "claimed",
        claim: { recordRef: secondRecordRef },
      });
      if (untouched.status !== "claimed") throw new Error("expected untouched fairness claim");
      expect(await semanticWork.pause({
        claim: untouched.claim,
        nextAttemptAt: now.getTime() + 1,
      })).toMatchObject({ status: "accepted" });
      now = new Date(now.getTime() + 1);

      const rotated = await semanticWork.claimNext();
      expect(rotated).toMatchObject({
        status: "claimed",
        claim: { recordRef: firstRecordRef },
      });
      if (rotated.status !== "claimed") throw new Error("expected rotated fairness claim");
      expect(rotated.claim.timing?.admittedAtEpochMs).toBe(preservedDueSince);

      const [row] = await executor.query(
        `SELECT due_since FROM reflection_record_semantic_work WHERE record_id = $1`,
        [firstRecordRef],
      );
      expect(new Date(String(row?.["due_since"])).getTime()).toBe(preservedDueSince);
    });
  }, 15_000);

  test("independent work finishes while followers recheck and can take over a failed owner", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({handle, executor}) => {
      const now = new Date("1900-01-01T01:00:00Z");
      const prefix = `proof-fairness:${randomUUID()}:`;
      const target = prefix + "target";
      for (const [name, age] of [
        ["old-follower", 140_000], ["young-follower", 60_000], ["first", 40_000],
        ["second", 30_000], ["owner", 0],
      ] as const) {
        const id = prefix + name;
        const stamp = new Date(+now - age);
        await executor.query(`INSERT INTO reflection_records
          (record_id,lifecycle,structural_height,producer_policy_version,processing_generation,payload_version,disposition)
          VALUES ($1,'current',0,'fixture',1,1,'available')`, [id]);
        await executor.query(`INSERT INTO reflection_record_semantic_work
          (record_id,generation,completed_generation,change_reason,stage,state,waiting_reason,
           waiting_proof_target,waiting_proof_generation,next_attempt_at,due_since,updated_at)
          VALUES ($1,1,0,'dependency_lost','organization','checkpointed','authority',$2,
           CASE WHEN $2::text IS NOT NULL THEN 1 END,$3,$3,$3)`,
          [id, name.endsWith("follower") ? target : null, stamp]);
      }
      await executor.query(`INSERT INTO reflection_record_cold_proof_cells
        (root_record_id,generation,kind,cell_key,sealed_value,expires_at,proof_target_key,proof_owner_until)
        VALUES ($1,1,'state','manifest',decode('00','hex'),$2,$3,$4)`,
        [prefix+"owner", new Date(+now+600_000), target, new Date(+now-10_000)]);

      const store = new PostgresSemanticWorkStore({handle, clock: () => now,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(31))});
      const claim = async (name: string) => {
        const result = await store.claimNext();
        expect(result).toMatchObject({status: "claimed", claim: {recordRef: prefix+name}});
        if (result.status !== "claimed") throw new Error("expected claim");
        return result.claim;
      };
      // The manifest is in its scheduling grace, not yet open for takeover.
      // Independent work gets a turn even though both followers are older.
      expect(await store.complete({claim: await claim("first")})).toMatchObject({status: "accepted"});
      // Even after two minutes the follower cannot repeat the live owner's work.
      expect(await store.complete({claim: await claim("second")})).toMatchObject({status: "accepted"});
      const owner = await claim("owner");
      expect(await store.claimNext()).toMatchObject({status: "empty"});
      // A fresh manifest cannot continue reserving the target after a failed generation.
      await executor.query(`UPDATE reflection_record_cold_proof_cells SET proof_owner_until=$1
        WHERE proof_target_key=$2`, [new Date(+now+45_000), target]);
      expect(await store.defer({claim: owner, failureCode: "candidate_unavailable"})).toMatchObject({status: "deferred"});
      await claim("old-follower"); // No timing advance or foreign proof access required.
      await claim("young-follower");
      expect(await store.claimNext()).toMatchObject({status: "empty"});
    });
  }, 15_000);

  test.each(["just served", "equally aged", "older small group"] as const)("shared proof owners balance demand and waiting time (%s)", async scenario => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({handle, executor}) => {
      let now = new Date("1900-01-01T01:00:00Z");
      const prefix = `000-e358-queue:${randomUUID()}:`;
      const names = ["0-a-wait", "0-z-wait-1", "0-z-wait-2", "1-normal", "2-normal", "a-owner", "z-owner"];
      for (const name of names) {
        const id = prefix + name;
        const target = name.startsWith("0-") ? prefix + name.slice(2, 3) : null;
        // Waiting time is weighted by group size. Zero elapsed time ties on queue order.
        const ownerAge = scenario === "just served" ? 0 : scenario === "older small group" && name === "a-owner" ? 40_000 : 1_000;
        const updated = new Date(+now - (target ? 90_000 : name.endsWith("owner") ? ownerAge : 60_000));
        await executor.query(`INSERT INTO reflection_records
          (record_id,lifecycle,structural_height,producer_policy_version,processing_generation,payload_version,disposition)
          VALUES ($1,'current',0,'fixture',1,1,'available')`, [id]);
        await executor.query(`INSERT INTO reflection_record_semantic_work
          (record_id,generation,completed_generation,change_reason,stage,state,waiting_reason,
           waiting_proof_target,waiting_proof_generation,next_attempt_at,due_since,updated_at)
          VALUES ($1,1,0,'dependency_lost','organization','checkpointed','authority',$2,
            CASE WHEN $2::text IS NULL THEN NULL ELSE 1 END,$3,$3,$3)`, [id, target, updated]);
        if (name.endsWith("owner")) {
          // Only scheduling metadata is consumed by claimNext. No authority
          // proof or projection can be obtained from these fixture bytes.
          await executor.query(`INSERT INTO reflection_record_cold_proof_cells
            (root_record_id,generation,kind,cell_key,sealed_value,expires_at,proof_target_key,proof_owner_until)
            VALUES ($1,1,'state','manifest',decode('00','hex'),$2,$3,$2)`,
          [id, new Date(+now+600_000), prefix+name[0]]);
        }
      }
      const store = new PostgresSemanticWorkStore({handle, clock: () => now, leaseMilliseconds: 600_000,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(31))});
      const next = async () => {
        const result = await store.claimNext();
        return result.status === "claimed" ? result.claim.recordRef : result.status;
      };
      expect(await next()).toBe(prefix+"1-normal");
      expect(await next()).toBe(prefix+"2-normal");
      if (scenario !== "equally aged") {
        // E348 had fewer waiters. Under an uninterrupted stream of busier
        // proofs its owner repeatedly lost six verified records at takeover.
        expect(await next()).toBe(prefix+"a-owner");
        return;
      }
      expect(await next()).toBe(prefix+"z-owner");
      await executor.query("DELETE FROM reflection_record_cold_proof_cells WHERE root_record_id=$1", [prefix+"z-owner"]);
      expect(await next()).toBe(prefix+"0-z-wait-1");
      expect(await next()).toBe(prefix+"0-z-wait-2");
      const [cleared] = await executor.query("SELECT waiting_proof_target FROM reflection_record_semantic_work WHERE record_id=$1", [prefix+"0-z-wait-1"]);
      expect(cleared?.["waiting_proof_target"]).toBeNull();
      // A timed recheck alone cannot reopen a follower while a valid owner is working.
      now = new Date(+now+121_000);
      expect(await next()).toBe(prefix+"a-owner");
      expect(await next()).toBe("empty");
      // Expire the manifest while the worker still has a lease. A missed wake
      // must not strand the follower or require a second recovery request.
      now = new Date(+now+480_000);
      expect(await next()).toBe(prefix+"0-a-wait");
    });
  }, 15_000);

  test("parent-conflict admission reaches the seventeenth unresolved child after restart", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      const now = new Date("1900-01-01T01:00:00.000Z");
      const prefix = `000-runtime-integration:parent-page:${randomUUID()}`;
      const childRefs = Array.from(
        { length: 17 },
        (_, index) => `${prefix}:child:${String(index).padStart(2, "0")}`,
      );
      for (const [index, childRef] of childRefs.entries()) {
        const parentRefs = [
          `${prefix}:parent:${String(index).padStart(2, "0")}:a`,
          `${prefix}:parent:${String(index).padStart(2, "0")}:b`,
        ];
        for (const recordRef of [childRef, ...parentRefs]) {
          await executor.query(
            `INSERT INTO reflection_records (
               record_id, lifecycle, structural_height, producer_policy_version,
               processing_generation, payload_version, disposition, created_at, updated_at
             ) VALUES ($1, 'current', $2, 'runtime-integration', 1, 1,
                       'available', $3, $3)`,
            [recordRef, recordRef === childRef ? 0 : 1, now],
          );
        }
        for (const parentRef of parentRefs) {
          await executor.query(
            `INSERT INTO reflection_record_dependencies (
               parent_record_id, child_record_id
             ) VALUES ($1, $2)`,
            [parentRef, childRef],
          );
        }
      }

      const firstStore = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(30)),
        clock: () => now,
      });
      expect(await firstStore.admitParentConflictsPage({ limit: 16 }))
        .toEqual({ admitted: 16 });
      const firstRows = await executor.query(
        `SELECT record_id FROM reflection_record_semantic_work
          WHERE record_id = ANY($1::text[])
            AND change_reason = 'parent_conflict'
            AND state <> 'complete'
          ORDER BY record_id`,
        [childRefs],
      );
      expect(firstRows.map(row => row["record_id"])).toEqual(childRefs.slice(0, 16));

      const restartedStore = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(30)),
        clock: () => now,
      });
      expect(await restartedStore.admitParentConflictsPage({ limit: 16 }))
        .toEqual({ admitted: 1 });
      expect(await restartedStore.admitParentConflictsPage({ limit: 16 }))
        .toEqual({ admitted: 0 });
      const allRows = await executor.query(
        `SELECT record_id FROM reflection_record_semantic_work
          WHERE record_id = ANY($1::text[])
            AND change_reason = 'parent_conflict'
            AND state <> 'complete'
          ORDER BY record_id`,
        [childRefs],
      );
      expect(allRows.map(row => row["record_id"])).toEqual(childRefs);
    });
  }, 15_000);

  test("a 610-second semantic lease stays current beyond two minutes and expires exactly", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      const claimedAt = new Date("1900-01-02T00:00:00.000Z");
      const leaseMilliseconds = 600_000 + 10_000;
      let now = claimedAt;
      const semanticWork = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(31)),
        clock: () => now,
        leaseMilliseconds,
      });
      const recordRef = `runtime-integration:reflection-lease:${randomUUID()}`;

      await assertNoEligibleParentConflict(executor, now);
      await executor.query(
        `INSERT INTO reflection_records (
           record_id, lifecycle, structural_height, producer_policy_version,
           processing_generation, payload_version, disposition,
           created_at, updated_at
         ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1,
                   'available', $2, $2)`,
        [recordRef, claimedAt.toISOString()],
      );
      await semanticWork.enqueue({
        logicalObjectRef: recordRef,
        generation: 1,
        recordRef,
        changeReason: "parent_conflict",
      });
      const claimed = await semanticWork.claimNext();
      expect(claimed).toMatchObject({
        status: "claimed",
        claim: { recordRef },
      });
      if (claimed.status !== "claimed") throw new Error("expected lease-boundary claim");

      now = new Date(claimedAt.getTime() + 120_001);
      expect(await semanticWork.isClaimCurrent(claimed.claim)).toBe(true);
      now = new Date(claimedAt.getTime() + leaseMilliseconds - 1);
      expect(await semanticWork.isClaimCurrent(claimed.claim)).toBe(true);
      now = new Date(claimedAt.getTime() + leaseMilliseconds);
      expect(await semanticWork.isClaimCurrent(claimed.claim)).toBe(false);
    });
  }, 15_000);

  test("legacy quarantine recovery is one same-generation policy attempt across restart", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      let now = new Date("1900-01-03T00:00:00.000Z");
      const recordRef = `runtime-integration:reflection-policy:${randomUUID()}`;
      await assertNoEligibleParentConflict(executor, now);
      await executor.query(
        `INSERT INTO reflection_records (
           record_id, lifecycle, structural_height, producer_policy_version,
           processing_generation, payload_version, disposition, created_at, updated_at
         ) VALUES ($1, 'current', 1, 'runtime-integration', 1, 1, 'available', $2, $2)`,
        [recordRef, now],
      );
      await executor.query(
        `INSERT INTO reflection_record_semantic_work (
           record_id, generation, completed_generation, change_reason, stage, state,
           attempt_count, quarantine_round, recovery_policy_version, recover_after,
           failure_code, due_since, created_at, updated_at
         ) VALUES ($1, 4, 3, 'scheduled_review', 'authority_projection', 'quarantined',
                   8, 1, 0, $3, 'authority_unavailable', $2, $2, $2)`,
        [recordRef, now, new Date(now.getTime() + 86_400_000)],
      );
      const createStore = () => new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(41)),
        clock: () => now,
      });
      let store = createStore();
      let claimed = await store.claimNext();
      expect(claimed).toMatchObject({
        status: "claimed",
        claim: { recordRef, generation: 4, changeReason: "dependency_lost" },
      });
      if (claimed.status !== "claimed") throw new Error("expected legacy recovery claim");
      let row = (await executor.query(
        `SELECT generation, quarantine_round, recovery_policy_version, attempt_count
           FROM reflection_record_semantic_work WHERE record_id = $1`,
        [recordRef],
      ))[0];
      expect(row).toMatchObject({
        generation: 4,
        quarantine_round: 1,
        recovery_policy_version: 2,
        attempt_count: 1,
      });

      for (let expectedAttempt = 2; expectedAttempt <= 8; expectedAttempt += 1) {
        expect(await store.defer({
          claim: claimed.claim,
          failureCode: "authority_unavailable",
        })).toEqual({ status: "deferred" });
        const [scheduled] = await executor.query(
          `SELECT next_attempt_at FROM reflection_record_semantic_work WHERE record_id = $1`,
          [recordRef],
        );
        now = new Date(String(scheduled?.["next_attempt_at"]));
        claimed = await store.claimNext();
        expect(claimed).toMatchObject({
          status: "claimed",
          claim: { recordRef, generation: 4, changeReason: "dependency_lost" },
        });
        if (claimed.status !== "claimed") throw new Error("expected bounded retry claim");
        row = (await executor.query(
          `SELECT attempt_count FROM reflection_record_semantic_work WHERE record_id = $1`,
          [recordRef],
        ))[0];
        expect(row?.["attempt_count"]).toBe(expectedAttempt);
      }
      expect(await store.defer({
        claim: claimed.claim,
        failureCode: "authority_unavailable",
      })).toEqual({ status: "quarantined" });
      store = createStore();
      // Reconstructing the store must derive eligibility only from the durable
      // policy stamp and deadline; this transaction may share the clone with
      // unrelated eligible work, so never issue an unscoped claim here.
      expect(store).toBeInstanceOf(PostgresSemanticWorkStore);
      row = (await executor.query(
        `SELECT generation, quarantine_round, recovery_policy_version, recover_after,
                (recover_after <= $2 OR recovery_policy_version < 2) AS eligible
           FROM reflection_record_semantic_work WHERE record_id = $1`,
        [recordRef, now],
      ))[0];
      expect(row).toMatchObject({
        generation: 4,
        quarantine_round: 2,
        recovery_policy_version: 2,
        eligible: false,
      });
      expect(new Date(String(row?.["recover_after"])).getTime()).toBeGreaterThan(now.getTime());
    });
  }, 15_000);

  test("old eligible quarantine takes its turn before continuous fresh higher-priority arrivals", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      let now = new Date("1900-01-04T00:00:00.000Z");
      const prefix = `runtime-integration:reflection-oldest:${randomUUID()}`;
      const oldRef = `${prefix}:old`;
      await assertNoEligibleParentConflict(executor, now);
      await executor.query(
        `INSERT INTO reflection_records (
           record_id, lifecycle, structural_height, producer_policy_version,
           processing_generation, payload_version, disposition, created_at, updated_at
         ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1, 'available', $2, $2)`,
        [oldRef, now],
      );
      await executor.query(
        `INSERT INTO reflection_record_semantic_work (
           record_id, generation, completed_generation, change_reason, stage, state,
           attempt_count, quarantine_round, recovery_policy_version, recover_after,
           failure_code, due_since, created_at, updated_at
         ) VALUES ($1, 2, 1, 'scheduled_review', 'authority_projection', 'quarantined',
                   8, 1, 0, $3, 'candidate_unavailable', $2, $2, $2)`,
        [oldRef, now, new Date(now.getTime() + 86_400_000)],
      );
      const store = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(43)),
        clock: () => now,
      });
      for (let index = 0; index < 3; index += 1) {
        now = new Date(now.getTime() + 1);
        const freshRef = `${prefix}:fresh:${index}`;
        await executor.query(
          `INSERT INTO reflection_records (
             record_id, lifecycle, structural_height, producer_policy_version,
             processing_generation, payload_version, disposition, created_at, updated_at
           ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1, 'available', $2, $2)`,
          [freshRef, now],
        );
        await store.enqueue({
          logicalObjectRef: freshRef,
          generation: 1,
          recordRef: freshRef,
          changeReason: "parent_conflict",
        });
      }
      expect(await store.claimNext()).toMatchObject({
        status: "claimed",
        claim: { recordRef: oldRef, generation: 2 },
      });
    });
  }, 15_000);

  test("canonical lifecycle and topology settle missing-projection work before execution", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      let now = new Date("1900-01-05T00:00:00.000Z");
      const prefix = `runtime-integration:reflection-settlement:${randomUUID()}`;
      const obsoleteRef = `${prefix}:obsolete`;
      const coveredRef = `${prefix}:covered`;
      const parentRef = `${prefix}:parent`;
      await assertNoEligibleParentConflict(executor, now);
      for (const [recordRef, lifecycle] of [
        [obsoleteRef, "superseded"],
        [coveredRef, "current"],
        [parentRef, "current"],
      ] as const) {
        await executor.query(
          `INSERT INTO reflection_records (
             record_id, lifecycle, structural_height, producer_policy_version,
             processing_generation, payload_version, disposition, created_at, updated_at
           ) VALUES ($1, $2, 0, 'runtime-integration', 1, 1, 'available', $3, $3)`,
          [recordRef, lifecycle, now],
        );
      }
      await executor.query(
        `INSERT INTO reflection_record_dependencies (parent_record_id, child_record_id)
         VALUES ($1, $2)`,
        [parentRef, coveredRef],
      );
      await executor.query(
        `INSERT INTO reflection_record_semantic_work (
           record_id, generation, completed_generation, change_reason, stage, state,
           attempt_count, next_attempt_at, due_since, created_at, updated_at
         ) VALUES
           ($1, 1, 0, 'revised', 'authority_projection', 'due', 0, $3, $3, $3, $3),
           ($2, 1, 0, 'created', 'authority_projection', 'due', 0, $3, $3, $3, $3)`,
        [obsoleteRef, coveredRef, now],
      );
      const store = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(47)),
        clock: () => now,
      });
      const obsolete = await store.claimNext();
      expect(obsolete).toMatchObject({ status: "claimed", claim: { recordRef: obsoleteRef } });
      if (obsolete.status !== "claimed") throw new Error("expected obsolete claim");
      expect(await store.settleCurrentState({ claim: obsolete.claim })).toMatchObject({
        status: "settled",
        reason: "record_lifecycle_obsolete",
      });
      now = new Date(now.getTime() + 1);
      const covered = await store.claimNext();
      expect(covered).toMatchObject({ status: "claimed", claim: { recordRef: coveredRef } });
      if (covered.status !== "claimed") throw new Error("expected covered claim");
      expect(await store.settleCurrentState({ claim: covered.claim })).toMatchObject({
        status: "settled",
        reason: "already_covered",
      });
      const outcomes = await executor.query(
        `SELECT record_id, completion_outcome
           FROM reflection_record_semantic_work
          WHERE record_id = ANY($1::text[])
          ORDER BY record_id`,
        [[obsoleteRef, coveredRef]],
      );
      expect(outcomes.map(row => row["completion_outcome"]).sort()).toEqual([
        "already_covered",
        "record_lifecycle_obsolete",
      ]);
      const projections = await executor.query(
        `SELECT record_id FROM reflection_record_search_projections
          WHERE record_id = ANY($1::text[])`,
        [[obsoleteRef, coveredRef]],
      );
      expect(projections).toHaveLength(0);
    });
  }, 15_000);

  test("legacy completed projection receives one real refresh generation and completes at search", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      let now = new Date("1900-01-06T00:00:00.000Z");
      const fixturePrefix = `zzzz-runtime-integration:reflection-projection-refresh:${randomUUID()}`;
      const recordRef = `${fixturePrefix}:target`;
      await assertNoEligibleParentConflict(executor, now);
      await executor.query(
        `INSERT INTO reflection_records (
           record_id, lifecycle, structural_height, producer_policy_version,
           processing_generation, payload_version, disposition, created_at, updated_at
         ) VALUES ($1, 'current', 1, 'runtime-integration', 1, 1, 'available', $2, $2)`,
        [recordRef, now],
      );
      await executor.query(
        `INSERT INTO reflection_record_semantic_work (
           record_id, generation, completed_generation, change_reason, stage, state,
           attempt_count, completion_outcome, due_since, completed_at, created_at, updated_at
         ) VALUES ($1, 1, 1, 'scheduled_review', 'organization', 'complete', 0,
                   'completed', $2, $2, $2, $2)`,
        [recordRef, now],
      );
      await executor.query(
        `INSERT INTO reflection_record_search_projections (
           record_id, record_processing_generation, projection_generation,
           embedding_provider, embedding_canonical_model, embedding_dimensions,
           embedding_contract_version, embedding, created_at, updated_at
         ) VALUES ($1, 1, 1, 'integration', 'integration', 1536, 1,
                   array_fill(0.1::real, ARRAY[1536])::vector, $2, $2)`,
        [recordRef, now],
      );
      const store = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(53)),
        clock: () => now,
      });
      expect(await store.admitMissingRoomProjectionPage({
        limit: 1,
        policyVersion: "room-anchor-v1",
        continuation: fixturePrefix,
      })).toMatchObject({ admitted: 1 });
      let claim = await store.claimNext();
      expect(claim).toMatchObject({
        status: "claimed",
        claim: {
          recordRef,
          generation: 2,
          changeReason: "scheduled_review",
          projectionRefreshOnly: true,
        },
      });
      if (claim.status !== "claimed") throw new Error("expected projection authority claim");
      expect(await store.defer({
        claim: claim.claim,
        failureCode: "authority_unavailable",
      })).toEqual({ status: "deferred" });
      const [scheduled] = await executor.query(
        `SELECT next_attempt_at FROM reflection_record_semantic_work WHERE record_id = $1`,
        [recordRef],
      );
      now = new Date(String(scheduled?.["next_attempt_at"]));
      claim = await store.claimNext();
      expect(claim).toMatchObject({
        status: "claimed",
        claim: {
          recordRef,
          generation: 2,
          changeReason: "scheduled_review",
          projectionRefreshOnly: true,
        },
      });
      if (claim.status !== "claimed") throw new Error("expected retried projection authority claim");
      expect(await store.checkpoint({
        claim: claim.claim,
        completedStage: "authority_projection",
      })).toMatchObject({ status: "accepted" });
      claim = await store.claimNext();
      expect(claim).toMatchObject({
        status: "claimed",
        claim: { recordRef, generation: 2, stage: "search_projection", projectionRefreshOnly: true },
      });
      if (claim.status !== "claimed") throw new Error("expected projection search claim");
      expect(await store.checkpoint({
        claim: claim.claim,
        completedStage: "search_projection",
      })).toMatchObject({ status: "accepted" });
      const [row] = await executor.query(
        `SELECT generation, completed_generation, stage, state,
                projection_refresh_only, completion_outcome
           FROM reflection_record_semantic_work WHERE record_id = $1`,
        [recordRef],
      );
      expect(row).toMatchObject({
        generation: 2,
        completed_generation: 2,
        stage: "search_projection",
        state: "complete",
        projection_refresh_only: true,
        completion_outcome: "completed",
      });
      await executor.query(
        `DELETE FROM reflection_record_search_projections WHERE record_id = $1`,
        [recordRef],
      );
      expect(await store.admitMissingRoomProjectionPage({
        limit: 1,
        policyVersion: "room-anchor-v1",
        continuation: fixturePrefix,
      })).toMatchObject({ admitted: 1 });
      expect(await store.admitMissingRoomProjectionPage({
        limit: 1,
        policyVersion: "room-anchor-v1",
        continuation: fixturePrefix,
      })).toMatchObject({ admitted: 0 });
      const [readmitted] = await executor.query(
        `SELECT work.generation, work.completed_generation, work.state,
                work.projection_refresh_only, record.processing_generation
           FROM reflection_record_semantic_work AS work
           JOIN reflection_records AS record ON record.record_id = work.record_id
          WHERE work.record_id = $1`,
        [recordRef],
      );
      expect(readmitted).toMatchObject({
        generation: 3,
        completed_generation: 2,
        state: "due",
        projection_refresh_only: true,
        processing_generation: 1,
      });
    });
  }, 15_000);

  test("Organizer proposal checkpoints remain exact across lease recovery and generation changes", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      const now = new Date("1900-01-06T12:00:00.000Z");
      const fixturePrefix = `runtime-integration:reflection-proposal-checkpoint:${randomUUID()}`;
      const binding = {
        version: 1 as const,
        kind: "service" as const,
        role: "memoryReflection" as const,
        modelId: "runtime-integration-model",
        inputCommitment: `hmac-sha256:${"A".repeat(43)}`,
      };
      const insertClaimed = async (suffix: string): Promise<DurableSleepClaim> => {
        const recordRef = `${fixturePrefix}:${suffix}`;
        const leaseToken = randomUUID();
        await executor.query(
          `INSERT INTO reflection_records (
             record_id, lifecycle, structural_height, producer_policy_version,
             processing_generation, payload_version, disposition, created_at, updated_at
           ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1, 'available', $2, $2)`,
          [recordRef, now],
        );
        await executor.query(
          `INSERT INTO reflection_record_semantic_work (
             record_id, generation, completed_generation, change_reason, stage, state,
             claim_generation, accepted_model_binding, accepted_model_binding_generation,
             attempt_count, lease_token, lease_expires_at, due_since, started_at,
             created_at, updated_at
           ) VALUES ($1, 1, 0, 'created', 'organization', 'claimed', 1,
                     $2::jsonb, 1, 1, $3, $4, $5, $5, $5, $5)`,
          [
            recordRef,
            JSON.stringify(binding),
            leaseToken,
            new Date(now.getTime() + 60_000),
            now,
          ],
        );
        return {
          logicalObjectRef: recordRef,
          recordRef,
          generation: 1,
          changeReason: "created",
          stage: "organization",
          leaseToken,
        };
      };
      const store = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(59)),
        clock: () => now,
      });

      const initial = await insertClaimed("resume");
      const staleInitial = { ...initial, leaseToken: randomUUID() };
      const sealed = Uint8Array.of(0, 7, 14, 21, 255);
      async function expectStaleLease(operation: Promise<unknown>) {
        const result = await operation.catch((error: unknown) => error);
        expect(result).toBeInstanceOf(DurableSleepOrganizationUnavailableError);
      }
      await expectStaleLease(store.readOrganizerProposalCheckpoint(staleInitial));
      await expectStaleLease(store.saveOrganizerProposalCheckpoints([{
        claim: staleInitial,
        binding,
        sealed,
      }]));
      expect(await store.readOrganizerProposalCheckpoint(initial)).toBeNull();

      await store.saveOrganizerProposalCheckpoints([{ claim: initial, binding, sealed }]);
      const saved = await store.readOrganizerProposalCheckpoint(initial);
      expect(saved?.binding).toEqual(binding);
      expect(Array.from(saved?.sealed ?? [])).toEqual(Array.from(sealed));
      expect(await store.pause({ claim: initial })).toMatchObject({ status: "accepted" });

      const reclaimed = await store.claimNext();
      expect(reclaimed).toMatchObject({
        status: "claimed",
        claim: {
          recordRef: initial.recordRef,
          generation: 1,
          stage: "organization",
        },
      });
      if (reclaimed.status !== "claimed") throw new Error("expected reclaimed proposal checkpoint");
      expect(reclaimed.claim.leaseToken).not.toBe(initial.leaseToken);
      await expectStaleLease(store.readOrganizerProposalCheckpoint(initial));
      const resumed = await store.readOrganizerProposalCheckpoint(reclaimed.claim);
      expect(resumed?.binding).toEqual(binding);
      expect(Array.from(resumed?.sealed ?? [])).toEqual(Array.from(sealed));
      expect(await store.complete({
        claim: reclaimed.claim,
        resumedOrganizerProposal: true,
      })).toMatchObject({ status: "accepted" });
      const [completed] = await executor.query(
        `SELECT state, completed_generation, organizer_proposal_checkpoint,
                organizer_proposal_resumed_at
           FROM reflection_record_semantic_work WHERE record_id = $1`,
        [initial.recordRef],
      );
      expect(completed).toMatchObject({
        state: "complete",
        completed_generation: 1,
        organizer_proposal_checkpoint: null,
      });
      expect(new Date(String(completed?.["organizer_proposal_resumed_at"])).getTime())
        .toBe(now.getTime());

      const superseded = await insertClaimed("superseded");
      const supersededBytes = Uint8Array.of(1, 3, 5, 7);
      await store.saveOrganizerProposalCheckpoints([{
        claim: superseded,
        binding,
        sealed: supersededBytes,
      }]);
      await store.enqueue({
        logicalObjectRef: superseded.recordRef,
        recordRef: superseded.recordRef,
        generation: 2,
        changeReason: "revised",
      });
      const [advanced] = await executor.query(
        `SELECT generation, state, accepted_model_binding,
                organizer_proposal_checkpoint, organizer_proposal_resumed_at
           FROM reflection_record_semantic_work WHERE record_id = $1`,
        [superseded.recordRef],
      );
      expect(advanced).toMatchObject({
        generation: 2,
        state: "due",
        accepted_model_binding: null,
        organizer_proposal_checkpoint: null,
        organizer_proposal_resumed_at: null,
      });
      await expectStaleLease(store.readOrganizerProposalCheckpoint(superseded));
    });
  }, 15_000);

  test("isolates paid sibling checkpoints and blocks revoked shared exposure after restart", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ db, handle, executor }) => {
      let now = new Date("1970-01-06T13:00:00.000Z");
      const prefix = `runtime-integration:reflection-checkpoint-isolation:${randomUUID()}`;
      const commitmentKey = new Uint8Array(32).fill(62);
      const binding = {
        version: 1 as const,
        kind: "human" as const,
        role: "memoryReflection" as const,
        modelId: "runtime-integration-model",
        inputCommitment: `hmac-sha256:${"C".repeat(43)}`,
        humanUserId: `${prefix}:payer`,
        preferenceRevision: 7,
        funding: {
          kind: "personal" as const,
          providerRoute: "openai" as const,
          credentialId: randomUUID(),
          credentialRevision: 3,
        },
      };
      const ownerId = randomUUID();
      const humanActorId = randomUUID();
      const sourceNamespaceId = randomUUID();
      const sourceRoomId = randomUUID();
      const sourceMemoryId = randomUUID();
      await executor.query(
        `INSERT INTO users (id, name, email, handle)
         VALUES ($1, $2, $3, $4)`,
        [
          ownerId,
          "Reflection checkpoint payer",
          `${ownerId}@integration.test`,
          `reflection_${ownerId.replaceAll("-", "").slice(0, 16)}`,
        ],
      );
      await executor.query(
        `INSERT INTO actors (id, owner_id, display_name, kind)
         VALUES ($1, $2, $3, 'user')`,
        [humanActorId, ownerId, "Reflection checkpoint payer"],
      );
      await executor.query(
        `INSERT INTO namespaces (id, scope, label)
         VALUES ($1, 'private', $2)`,
        [sourceNamespaceId, `reflection-checkpoint-${sourceMemoryId}`],
      );
      await executor.query(
        `INSERT INTO rooms (
           id, owner_id, type, label, graph_thread_id, namespace_id,
           human_actor_ids, kind, created_by
         ) VALUES ($1, $2, 'shared', $3, $4, $5, $6::uuid[], 'access', $7)`,
        [
          sourceRoomId,
          ownerId,
          "Reflection checkpoint access",
          `reflection-checkpoint:${sourceRoomId}`,
          sourceNamespaceId,
          [humanActorId],
          humanActorId,
        ],
      );
      const sourceEmbedding = `[${Array.from({ length: 1_536 }, () => 0).join(",")}]`;
      await executor.query(
        `INSERT INTO memories (
           id, tier, type, content, content_revision, embedding,
           embedding_revision, embedding_provider, embedding_model,
           embedding_dimensions, embedding_contract_version, created_at, updated_at
         ) VALUES (
           $1, 1, 'general', $2, 1, $3::vector(1536),
           1, 'openai', $4, 1536, 1, $5, $5
         )`,
        [
          sourceMemoryId,
          "Checkpointed source removed before replay",
          sourceEmbedding,
          "reflection-checkpoint-integration",
          now,
        ],
      );
      await executor.query(
        `INSERT INTO memory_namespaces (memory_id, namespace_id)
         VALUES ($1, $2)`,
        [sourceMemoryId, sourceNamespaceId],
      );
      const sourceFence = new PostgresCrossRoomOrganizerStore(handle);
      const sourceCandidate = {
        kind: "memory" as const,
        memoryRef: sourceMemoryId,
        logicalSourceRef: `memory:${sourceMemoryId}` as const,
        score: 1,
        contentRevision: 1,
        embeddingRevision: 1,
        embeddingProvenance: {
          provider: "openai",
          canonicalModel: "reflection-checkpoint-integration",
          dimensions: 1_536 as const,
          contractVersion: 1 as const,
        },
        updatedAtCoordinate: "1970-01-06T13:00:00.000000Z",
        audience: {
          humanRefs: [humanActorId],
          includesPublicBoundary: false,
        },
        authorityNamespaceRefs: [sourceNamespaceId],
        readNamespaceRef: sourceNamespaceId,
        readBindingRef: `journal:namespace:${sourceNamespaceId}:ordinary:v1`,
      };
      expect(await sourceFence.fence({
        selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
        candidates: [sourceCandidate],
      }, executor)).toEqual({ status: "current" });
      const source = {
        kind: "source" as const,
        sourceKind: "memory",
        logicalSourceRef: sourceCandidate.logicalSourceRef,
        observedRevision: "1",
        observedContentFingerprint: "sha256:checkpoint-source",
        terminalAuthorityLeafHandle: sourceNamespaceId,
      };
      const insertDue = async (suffixes: readonly string[]) => {
        const refs = suffixes.map(suffix => `${prefix}:${suffix}`);
        for (const recordRef of refs) {
          await executor.query(
            `INSERT INTO reflection_records (
               record_id, lifecycle, structural_height, producer_policy_version,
               processing_generation, payload_version, disposition, created_at, updated_at
             ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1,
                       'available', $2, $2)`,
            [recordRef, now],
          );
          await executor.query(
            `INSERT INTO reflection_record_semantic_work (
               record_id, generation, completed_generation, change_reason, stage,
               state, attempt_count, next_attempt_at, due_since, created_at, updated_at
             ) VALUES ($1, 1, 0, 'created', 'organization', 'checkpointed',
                       0, $2, $2, $2, $2)`,
            [recordRef, now],
          );
        }
        return refs;
      };
      const viewFor = (recordRef: string): DurableSleepOrganizerView => ({
        changed: {
          handle: "R1",
          snapshot: {
            recordRef,
            observedContentFingerprint: `fingerprint:${recordRef}`,
            posture: "derived",
            anchors: ["room:integration"],
            statement: `Evidence ${recordRef}`,
            sourceRefs: [],
            childRecordRefs: [],
            structuralHeight: 0,
            lifecycle: "current",
          },
          dependency: { kind: "record", recordRef },
        },
        candidates: [{
          handle: "R2",
          snapshot: {
            recordRef: `${recordRef}:neighbor`,
            observedContentFingerprint: `fingerprint:${recordRef}:neighbor`,
            posture: "derived",
            anchors: ["room:integration"],
            statement: `Neighbor ${recordRef}`,
            sourceRefs: [],
            childRecordRefs: [],
            structuralHeight: 0,
            lifecycle: "current",
          },
          dependency: { kind: "record", recordRef: `${recordRef}:neighbor` },
        }],
        existingParents: [],
        maxSelectedChildren: 2,
        applicationPlanToken: `plan:${recordRef}`,
        modelExposureDependencies: [source],
      });

      const liveRefs = await insertDue(["a-lease-lost", "b-healthy"]);
      const liveStore = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(61)),
        clock: () => now,
      });
      let providerCalls = 0;
      const published: string[] = [];
      const liveSemantic: DurableSleepSemanticPort = {
        ...SEMANTIC,
        organizerCheckpoints: {
          ownsNarrowedQuestion: async () => true,
          read: async () => null,
          save: async (items) => {
            await liveStore.pause({
              claim: items[0]!.claim,
              nextAttemptAt: now.getTime() + 86_400_000,
            });
            const saved: DurableSleepClaim[] = [];
            for (const item of items) {
              const sealed = new TextEncoder().encode(JSON.stringify(item.checkpoint));
              try {
                await liveStore.saveOrganizerProposalCheckpoints([{
                  claim: item.claim,
                  binding,
                  sealed,
                }]);
                saved.push(item.claim);
              } catch (error) {
                if (!(error instanceof DurableSleepOrganizationUnavailableError)) throw error;
              }
            }
            return saved;
          },
        },
        loadOrganizerView: async claim => ({ status: "ready", view: viewFor(claim.recordRef) }),
        invokeOrganizerBatch: async claims => {
          providerCalls += 1;
          await liveStore.bindAcceptedModelOperation(claims, async () => binding);
          return JSON.stringify({
            answers: claims.map((_, index) => ({
              question: `Q${index + 1}`,
              proposal: { operation: "no_change" },
            })),
          });
        },
        applyProposal: async ({ claim }) => {
          published.push(claim.recordRef);
          return {
            status: "applied",
            operation: "no_change",
            replayed: false,
            usage: { modelCalls: 0, visitedRecords: 0, createdRecords: 0, traversalWork: 0 },
          };
        },
      };
      const liveResult = await runDurableHierarchySleep({
        work: liveStore,
        semantic: liveSemantic,
        budget: {
          maxWorkItems: 2,
          hierarchy: {
            maxModelCalls: 2,
            maxVisitedRecords: 32,
            maxCreatedRecords: 2,
            maxTraversalWork: 32,
            maxStatementCharacters: 800,
          },
        },
      });
      expect(providerCalls).toBe(1);
      expect(published).toEqual([liveRefs[1]!]);
      expect(liveResult).toMatchObject({ completed: 1, leaseLost: 1 });
      // The restart phase intentionally switches to the process clock used by
      // the production checkpoint owner. Retire the synthetic lease-loss row
      // so its 1970 retry timestamp cannot compete with that isolated phase.
      await executor.query(
        `UPDATE reflection_records SET disposition = 'purged' WHERE record_id = $1`,
        [liveRefs[0]!],
      );

      const restartRefs = await insertDue(["revoked"]);
      const beforeCrash = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(commitmentKey),
        clock: () => now,
      });
      const crashClaims: DurableSleepClaim[] = [];
      for (let index = 0; index < restartRefs.length; index += 1) {
        const claimed = await beforeCrash.claimNext();
        expect(claimed.status).toBe("claimed");
        if (claimed.status !== "claimed") throw new Error("expected pre-crash claim");
        crashClaims.push(claimed.claim);
      }
      await beforeCrash.bindAcceptedModelOperation(crashClaims, async () => binding);
      const checkpoint = (claim: DurableSleepClaim): DurableOrganizerProposalCheckpoint => ({
        proposal: { operation: "no_change" },
        applicationPlanToken: `plan:${claim.recordRef}`,
        modelExposureDependencies: [source],
      });
      const checkpointSeal = createHmacAuthorityProjectionCheckpointPort(
        createHmac("sha256", commitmentKey)
          .update("nautilo-reflection-organizer-proposal-v1")
          .digest(),
      );
      await beforeCrash.saveOrganizerProposalCheckpoints(crashClaims.map(claim => ({
        claim,
        binding,
        sealed: checkpointSeal.sealCheckpoint(JSON.stringify([[
          "organizer-proposal/v1",
          claim.recordRef,
          claim.generation,
          claim.changeReason,
          binding.modelId,
          binding.inputCommitment,
        ], checkpoint(claim)])),
      })));
      const storedBindings = await executor.query<{ accepted_model_binding: string }>(
        `SELECT accepted_model_binding::text AS accepted_model_binding
           FROM reflection_record_semantic_work
          WHERE record_id = ANY($1::text[])
          ORDER BY record_id`,
        [restartRefs],
      );
      expect(storedBindings.map(row => {
        const parsed: unknown = JSON.parse(row.accepted_model_binding);
        return parsed;
      })).toEqual([
        binding,
      ]);
      const recordsBeforeReplay = await executor.query<{ record_count: number }>(
        `SELECT count(*)::integer AS record_count FROM reflection_records`,
      );
      await executor.query(
        `DELETE FROM memory_namespaces WHERE memory_id = $1 AND namespace_id = $2`,
        [sourceMemoryId, sourceNamespaceId],
      );

      now = new Date(now.getTime() + 700_000);
      const restartedAt = new Date();
      const restarted = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(commitmentKey),
        // The production owner below uses the process clock. Reclaim with the
        // same wall-clock domain so its lease-current check is meaningful.
        clock: () => restartedAt,
      });
      let productionCheckpoints: NonNullable<DurableSleepSemanticPort["organizerCheckpoints"]> | undefined;
      await createProductionReflectionMemoryRuntime({
        db,
        selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
        commitmentKey,
        maintenanceGate: { isAcceptingWork: async () => false },
        resolveModelId: () => "integration:no-model-call",
        bindSemanticDataOperations({ work, ordinary }) {
          productionCheckpoints = ordinary.organizerCheckpoints;
          return { work, semantic: ordinary };
        },
      });
      const checkpointOwner = productionCheckpoints;
      if (checkpointOwner === undefined) {
        throw new Error("production organizer checkpoint owner was not composed");
      }
      let resumedModelCalls = 0;
      let checkpointReads = 0;
      let checkpointsOpened = 0;
      let exactSourceFenceChecks = 0;
      let publicationAttempts = 0;
      const restartedSemantic: DurableSleepSemanticPort = {
        ...SEMANTIC,
        organizerCheckpoints: {
          ownsNarrowedQuestion: async () => true,
          read: async (claim, signal) => {
            checkpointReads += 1;
            const checkpoint = await checkpointOwner.read(claim, signal);
            expect(checkpoint).not.toBeNull();
            checkpointsOpened += 1;
            return checkpoint;
          },
          save: checkpointOwner.save,
        },
        loadOrganizerView: async () => {
          throw new Error("a saved proposal must resume before rebuilding a view");
        },
        invokeOrganizerBatch: async () => {
          resumedModelCalls += 1;
          throw new Error("revoked saved exposure must not invoke the provider");
        },
        applyProposal: async ({ modelExposureDependencies }) => {
          expect(modelExposureDependencies).toEqual([source]);
          exactSourceFenceChecks += 1;
          expect(await sourceFence.fence({
            selection: {
              selectedRepresentation: "ordinary",
              migrationGeneration: 1,
            },
            candidates: [sourceCandidate],
          }, executor)).toEqual({ status: "stale" });
          publicationAttempts += 1;
          return {
            status: "unavailable",
            failureCode: "publication_unavailable",
            failureDetail: "publication_source_unavailable",
          };
        },
      };
      const restartedResult = await runDurableHierarchySleep({
        work: restarted,
        semantic: restartedSemantic,
        budget: {
          maxWorkItems: 2,
          hierarchy: {
            maxModelCalls: 2,
            maxVisitedRecords: 32,
            maxCreatedRecords: 2,
            maxTraversalWork: 32,
            maxStatementCharacters: 800,
          },
        },
      });
      expect(resumedModelCalls).toBe(0);
      expect(checkpointReads).toBe(1);
      expect(checkpointsOpened).toBe(1);
      expect(exactSourceFenceChecks).toBe(1);
      expect(publicationAttempts).toBe(1);
      expect(restartedResult).toMatchObject({ completed: 0, deferred: 1, usage: { modelCalls: 0 } });
      expect(await executor.query<{ record_count: number }>(
        `SELECT count(*)::integer AS record_count FROM reflection_records`,
      )).toEqual(recordsBeforeReplay);
    });
  }, 15_000);

  test("keeps an over-capacity publication checkpoint durably held until a new generation", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      let now = new Date("1970-01-07T00:00:00.000Z");
      const recordRef = `runtime-integration:reflection-capacity-hold:${randomUUID()}`;
      const leaseToken = randomUUID();
      const binding = {
        version: 1 as const,
        kind: "service" as const,
        role: "memoryReflection" as const,
        modelId: "runtime-integration-model",
        inputCommitment: `hmac-sha256:${"D".repeat(43)}`,
      };
      const claim: DurableSleepClaim = {
        logicalObjectRef: recordRef,
        recordRef,
        generation: 1,
        changeReason: "created",
        stage: "organization",
        leaseToken,
      };
      await executor.query(
        `INSERT INTO reflection_records (
           record_id, lifecycle, structural_height, producer_policy_version,
           processing_generation, payload_version, disposition, created_at, updated_at
         ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1, 'available', $2, $2)`,
        [recordRef, now],
      );
      await executor.query(
        `INSERT INTO reflection_record_semantic_work (
           record_id, generation, completed_generation, change_reason, stage, state,
           claim_generation, accepted_model_binding, accepted_model_binding_generation,
           attempt_count, lease_token, lease_expires_at, due_since, started_at,
           created_at, updated_at
         ) VALUES ($1, 1, 0, 'created', 'organization', 'claimed', 1,
                   $2::jsonb, 1, 1, $3, $4, $5, $5, $5, $5)`,
        [
          recordRef,
          JSON.stringify(binding),
          leaseToken,
          new Date(now.getTime() + 610_000),
          now,
        ],
      );
      const store = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(63)),
        clock: () => now,
      });
      const sealed = Uint8Array.of(2, 4, 6, 8);
      await store.saveOrganizerProposalCheckpoints([{ claim, binding, sealed }]);
      expect(await store.defer({
        claim,
        failureCode: "publication_unavailable",
        failureDetail: "publication_budget_exhausted",
        stableCapacityHold: true,
      })).toEqual({ status: "quarantined" });

      const [held] = await executor.query(
        `SELECT state, failure_code, failure_detail, recover_after::text AS recover_after,
                recovery_policy_version, organizer_proposal_checkpoint
           FROM reflection_record_semantic_work
          WHERE record_id = $1`,
        [recordRef],
      );
      expect(held).toMatchObject({
        state: "quarantined",
        failure_code: "publication_unavailable",
        failure_detail: "publication_budget_exhausted",
        recover_after: "infinity",
      });
      expect(Number(held?.["recovery_policy_version"])).toBeGreaterThan(0);
      expect(Array.from(held?.["organizer_proposal_checkpoint"] as Uint8Array))
        .toEqual(Array.from(sealed));

      now = new Date(now.getTime() + 86_400_000);
      const restarted = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(63)),
        clock: () => now,
      });
      await restarted.enqueue({
        logicalObjectRef: recordRef,
        recordRef,
        generation: 2,
        changeReason: "revised",
      });
      const [advanced] = await executor.query(
        `SELECT generation, state, recover_after, failure_code, failure_detail,
                organizer_proposal_checkpoint
           FROM reflection_record_semantic_work
          WHERE record_id = $1`,
        [recordRef],
      );
      expect(advanced).toMatchObject({
        generation: 2,
        state: "due",
        recover_after: null,
        failure_code: null,
        failure_detail: null,
        organizer_proposal_checkpoint: null,
      });
    });
  }, 15_000);

  test("migration guard normalizes legacy completion and subsequent admission writes", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ executor }) => {
      const now = new Date("1900-01-07T00:00:00.000Z");
      const recordRef = `runtime-integration:reflection-legacy-writer:${randomUUID()}`;
      const leaseToken = randomUUID();
      await executor.query(
        `INSERT INTO reflection_records (
           record_id, lifecycle, structural_height, producer_policy_version,
           processing_generation, payload_version, disposition, created_at, updated_at
         ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1, 'available', $2, $2)`,
        [recordRef, now],
      );
      await executor.query(
        `INSERT INTO reflection_record_semantic_work (
           record_id, generation, completed_generation, change_reason, stage, state,
           claim_generation, attempt_count, lease_token, lease_expires_at,
           due_since, started_at, created_at, updated_at
         ) VALUES ($1, 1, 0, 'created', 'organization', 'claimed', 1, 1, $2, $3,
                   $4, $4, $4, $4)`,
        [recordRef, leaseToken, new Date(now.getTime() + 60_000), now],
      );
      // Deliberately mirrors the pre-migration writer: no additive diagnostic
      // or completion-outcome columns are named.
      await executor.query(
        `UPDATE reflection_record_semantic_work
            SET state = 'complete', completed_generation = generation,
                claim_generation = NULL, lease_token = NULL, lease_expires_at = NULL,
                next_attempt_at = NULL, quarantine_round = 0, recover_after = NULL,
                failure_code = NULL, ordinary_fallback_reason = NULL,
                completed_at = $2, updated_at = $2
          WHERE record_id = $1`,
        [recordRef, now],
      );
      let row = (await executor.query(
        `SELECT state, completion_outcome FROM reflection_record_semantic_work
          WHERE record_id = $1`,
        [recordRef],
      ))[0];
      expect(row).toMatchObject({ state: "complete", completion_outcome: "completed" });
      await executor.query(
        `UPDATE reflection_record_semantic_work
            SET generation = generation + 1, change_reason = 'revised',
                stage = 'authority_projection', state = 'due', claim_generation = NULL,
                attempt_count = 0, quarantine_round = 0, lease_token = NULL,
                lease_expires_at = NULL, next_attempt_at = $2, recover_after = NULL,
                failure_code = NULL, ordinary_fallback_reason = NULL,
                due_since = $2, started_at = NULL, completed_at = NULL, updated_at = $2
          WHERE record_id = $1`,
        [recordRef, new Date(now.getTime() + 1)],
      );
      row = (await executor.query(
        `SELECT generation, state, completion_outcome, failure_detail,
                waiting_reason, projection_refresh_only
           FROM reflection_record_semantic_work WHERE record_id = $1`,
        [recordRef],
      ))[0];
      expect(row).toMatchObject({
        generation: 2,
        state: "due",
        completion_outcome: null,
        failure_detail: null,
        waiting_reason: null,
        projection_refresh_only: false,
      });
    });
  }, 15_000);

  test.each([
    ["stage", "stage = 'authority_projection'"],
    ["lease", `lease_token = '${randomUUID()}'::uuid`],
    ["generation", "generation = generation + 2"],
  ] as const)("migration guard rejects unverified %s alteration", async (_kind, mutation) => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ executor }) => {
      const now = new Date("1900-01-08T00:00:00.000Z");
      const recordRef = `runtime-integration:reflection-guard:${randomUUID()}`;
      await executor.query(
        `INSERT INTO reflection_records (
           record_id, lifecycle, structural_height, producer_policy_version,
           processing_generation, payload_version, disposition, created_at, updated_at
         ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1, 'available', $2, $2)`,
        [recordRef, now],
      );
      await executor.query(
        `INSERT INTO reflection_record_semantic_work (
           record_id, generation, completed_generation, change_reason, stage, state,
           attempt_count, next_attempt_at, due_since, created_at, updated_at
         ) VALUES ($1, 1, 0, 'created', 'organization', 'checkpointed', 0, $2, $2, $2, $2)`,
        [recordRef, now],
      );
      await Promise.resolve(expect(executor.query(
        `UPDATE reflection_record_semantic_work SET ${mutation} WHERE record_id = $1`,
        [recordRef],
      )).rejects.toThrow());
    });
  }, 15_000);

  test("a full bootstrap page cannot starve an expired lease or Sleep", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    const db = getDirectDb();
    const handle = await verifyRecordProductPostgresHandle(
      createRecordProductPostgresConnection(db),
    );
    await db.$client.unsafe(
      `UPDATE reflection_records
          SET disposition = 'purged', updated_at = greatest(updated_at, now())
        WHERE record_id LIKE 'runtime-integration:reflection-liveness:%'
          AND disposition = 'available'`,
    );
    const fixturePrefix = `runtime-integration:reflection-liveness:${randomUUID()}`;
    const missingRecordRefs = Array.from(
      { length: 17 },
      (_, index) => `${fixturePrefix}:missing:${index}`,
    );
    const expiredRecordRef = `${fixturePrefix}:expired`;
    const now = new Date("2001-01-01T00:00:00.000Z");
    const leaseToken = randomUUID();
    let worker: ReflectionSemanticWorker | undefined;

    try {
      for (const recordRef of [...missingRecordRefs, expiredRecordRef]) {
        await db.$client.unsafe(
          `INSERT INTO reflection_records (
             record_id, lifecycle, structural_height, producer_policy_version,
             processing_generation, payload_version, disposition,
             created_at, updated_at
           ) VALUES ($1, 'current', 0, 'runtime-integration', 1, 1,
                     'available', $2, $2)`,
          [recordRef, now.toISOString()],
        );
      }
      await db.$client.unsafe(
        `INSERT INTO reflection_record_semantic_work (
           record_id, generation, completed_generation, change_reason, stage,
           state, claim_generation, attempt_count, lease_token, lease_expires_at,
           due_since, started_at, created_at, updated_at
         ) VALUES ($1, 1, 0, 'created', 'authority_projection',
                   'claimed', 1, 1, $2, $3, $4, $4, $4, $4)`,
        [
          expiredRecordRef,
          leaseToken,
          new Date(now.getTime() - 1).toISOString(),
          new Date(now.getTime() - 1_000).toISOString(),
        ],
      );

      const semanticWork = new PostgresSemanticWorkStore({
        handle,
        commitments: createHmacRecordSemanticCommitmentPort(
          new Uint8Array(32).fill(19),
        ),
        clock: () => now,
      });
      worker = new ReflectionSemanticWorker({
        maintenanceGate: { isAcceptingWork: async () => true },
        work: semanticWork,
        semantic: SEMANTIC,
        budget: {
          maxWorkItems: 16,
          hierarchy: {
            maxModelCalls: 1,
            maxVisitedRecords: 16,
            maxCreatedRecords: 1,
            maxTraversalWork: 16,
            maxStatementCharacters: 800,
          },
        },
        bootstrap: {
          // The shared scratch can contain unrelated available Records without
          // work. Start this worker's bootstrap cursor at its unique fixture so
          // the full page proves bootstrap/Sleep fairness, not global scan order.
          bootstrapPage: (input) => semanticWork.bootstrapPage({
            ...input,
            continuation: input.continuation ?? fixturePrefix,
          }),
        },
        readPressure: async () => {
          const health = await semanticWork.health();
          return {
            backlog: health.backlog,
            ready: health.ready,
            oldestDueAt: health.oldestDueAt,
          };
        },
      }, {
        scanIntervalMs: 60_000,
        catchUpIntervalMs: 1_000,
        pressure: { backlogGrowthPolls: 2, pressureProbeIntervalMs: 60_000 },
      });

      worker.start();
      await waitForFirstPoll(worker);
      expect(worker.getHealth()).toMatchObject({
        state: "cooldown",
        pauseReason: null,
        lastPoll: { claims: 16 },
      });
      const [expiredRow] = await db.$client.unsafe(
        `SELECT state, stage FROM reflection_record_semantic_work WHERE record_id = $1`,
        [expiredRecordRef],
      );
      expect(expiredRow?.["state"]).toBe("checkpointed");
      const expiredStage: unknown = expiredRow?.["stage"];
      if (typeof expiredStage !== "string") {
        throw new TypeError("expired semantic-work stage is not a string");
      }
      expect(["search_projection", "organization"]).toContain(
        expiredStage,
      );
      const [remainingRow] = await db.$client.unsafe(
        `SELECT count(*)::integer AS count
           FROM reflection_records AS record
           LEFT JOIN reflection_record_semantic_work AS work
             ON work.record_id = record.record_id
          WHERE record.record_id = ANY($1::text[]) AND work.record_id IS NULL`,
        [missingRecordRefs],
      );
      expect(remainingRow?.["count"]).toBe(1);
    } finally {
      await worker?.stop();
      await db.$client.unsafe(
        `UPDATE reflection_record_semantic_work
            SET state = 'quarantined', claim_generation = NULL,
                lease_token = NULL, lease_expires_at = NULL,
                next_attempt_at = NULL, failure_code = 'retry_exhausted',
                quarantine_round = quarantine_round + 1,
                recover_after = now() + interval '7 days',
                completed_at = NULL, updated_at = greatest(updated_at, now())
          WHERE record_id LIKE $1
            AND state IN ('due', 'claimed', 'checkpointed', 'deferred')`,
        [`${fixturePrefix}%`],
      );
      await db.$client.unsafe(
        `UPDATE reflection_records
            SET disposition = 'purged',
                updated_at = greatest(updated_at, now())
          WHERE record_id LIKE $1 AND disposition = 'available'`,
        [`${fixturePrefix}%`],
      );
    }
  }, 15_000);

  test("an idle cold-proof sweep can use the expiry index as a range scan", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      // Real indexes and an analyzed population of live proofs reproduce an
      // empty sweep without relying on timing or another suite's fixtures.
      await executor.query("CREATE TEMP TABLE reflection_record_cold_proof_cells (LIKE public.reflection_record_cold_proof_cells INCLUDING INDEXES) ON COMMIT DROP");
      await executor.query(`INSERT INTO pg_temp.reflection_record_cold_proof_cells
        (root_record_id,generation,kind,cell_key,sealed_value,expires_at)
        SELECT i::text,1,'state','manifest',decode('00','hex'),now()+interval '1 day'
        FROM generate_series(1,4096) i`);
      await executor.query("ANALYZE pg_temp.reflection_record_cold_proof_cells");
      const lines: string[] = [];
      const planning = await verifyRecordProductPostgresHandle({
        transaction: handle.transaction.bind(handle),
        async query<Row extends RecordProductPostgresRow>(statement: string, parameters?: readonly RecordProductPostgresScalar[]) {
          if (!statement.includes("DELETE FROM reflection_record_cold_proof_cells")) return executor.query<Row>(statement, parameters);
          const plan = await executor.query(`EXPLAIN (COSTS OFF) ${statement}`, parameters);
          lines.push(...plan.map(row => String(row["QUERY PLAN"])));
          return [];
        },
      });
      const key = new Uint8Array(32).fill(17);
      const store = new PostgresColdAuthorityProof({
        handle: planning, key, selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
        commitments: createHmacAuthorityProjectionCheckpointPort(key),
        sourceFingerprints: { memory: () => { throw new Error("unexpected source read"); },
          profileSoul: () => { throw new Error("unexpected source read"); } },
      });
      await store.sweepExpired(4);
      expect(lines.join("\n")).toMatch(/Index Cond:.*expires_at\s*<=/);
    });
  });
  test("a newly saved or restarted narrowed answer rechecks its checkpoint, owner and lease at publication", async () => {
    if (!connectionString) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    const rollback = new Error("rollback narrowed checkpoint fixture");
    const outer = getDirectDb();
    const outcome: unknown = await outer.transaction(async tx => {
      const executor = createPostgresJsCanonicalBridgeExecutor(tx);
      const handle = await verifyRecordProductPostgresHandle({query: executor.query, transaction: use => use(executor)});
      // Route the checkpoint reader and the publication savepoint to this fixture's connection.
      const db = new Proxy(outer, {get(target, property, receiver) {
        if (property === "$client") return {unsafe: executor.query};
        if (property === "transaction") return tx.transaction.bind(tx);
        const value: unknown = Reflect.get(target, property, receiver);
        return value;
      }});
      const key = new Uint8Array(32).fill(16);
      const commitments = createHmacRecordSemanticCommitmentPort(key);
      const store = new PostgresSemanticWorkStore({handle, commitments});
      const id = "saved-narrowed:" + randomUUID();
      const effect = id + ":published";
      const claim: DurableSleepClaim = {logicalObjectRef: id, recordRef: id, generation: 1,
        stage: "organization", changeReason: "created", leaseToken: randomUUID()};
      const receipt = {generation: 1, omitted: store.narrowedOrganizerQuestions.commit(claim, "omitted", "optional"),
        question: store.narrowedOrganizerQuestions.commit(claim, "question", "question")};
      const binding = {version: 1 as const, kind: "service" as const, role: "memoryReflection" as const,
        modelId: "unused", inputCommitment: "hmac-sha256:" + "D".repeat(43)};
      const checkpoint: DurableOrganizerProposalCheckpoint = {proposal: {operation: "no_change"},
        applicationPlanToken: "saved-plan", modelExposureDependencies: [{kind: "record", recordRef: id,
          observedProcessingGeneration: 1, terminalAuthorityLeafHandles: ["leaf"]}]};
      const seal = createHmacAuthorityProjectionCheckpointPort(createHmac("sha256", key)
        .update("nautilo-reflection-organizer-proposal-v1").digest());
      const sealed = seal.sealCheckpoint(JSON.stringify([["organizer-proposal/v1", id, 1, "created",
        binding.modelId, binding.inputCommitment], checkpoint]));
      const insertRecord = `INSERT INTO reflection_records (record_id,lifecycle,structural_height,
        producer_policy_version,processing_generation,payload_version,disposition) VALUES ($1,'current',0,'fixture',1,1,'available')`;
      await handle.query(insertRecord, [id]);
      await handle.query(`INSERT INTO reflection_record_semantic_work (record_id,generation,change_reason,stage,
        state,claim_generation,attempt_count,lease_token,lease_expires_at,due_since,started_at)
        VALUES ($1,1,'created','organization','claimed',1,1,$2,now()+interval '10 minutes',now(),now())`, [id, claim.leaseToken]);
      store.narrowedOrganizerQuestions.prepare(claim, receipt);
      await store.bindAcceptedModelOperation([claim], async () => binding);
      const fresh = new SavedOrganizerPublications(db, store, commitments);
      let disabled = true;
      const publish = (saved: SavedOrganizerPublications, current: DurableSleepClaim, outputId = effect) => saved.publish({
        claim: current,
        publishOrdinary: () => handle.query(insertRecord, [outputId]),
        assertEvidence: async (_tx, savedBinding) => {
          expect(savedBinding).toEqual(binding);
          if (disabled) throw new DurableSleepSourceOwnerDisabledError();
        },
        publishSaved: async (held, assertCurrent) => { await assertCurrent(); return held.query(insertRecord, [outputId]); },
      });
      // The original claim has the prepared receipt but no narrowedOrganizerQuestion property.
      // Its in-process model admission cannot authorize a write without the durable answer.
      expect(await publish(fresh, claim).catch((e: unknown) => e)).toBeInstanceOf(DurableSleepOrganizationUnavailableError);
      await fresh.save(claim, binding, sealed);
      expect(await publish(fresh, claim).catch((e: unknown) => e)).toBeInstanceOf(DurableSleepSourceOwnerDisabledError);
      disabled = false;
      await handle.query("UPDATE reflection_record_semantic_work SET organizer_proposal_checkpoint = NULL WHERE record_id = $1", [id]);
      expect(await publish(fresh, claim).catch((e: unknown) => e)).toBeInstanceOf(DurableSleepOrganizationUnavailableError);
      await fresh.save(claim, binding, sealed);
      // A successful same-process application uses the retained lease and owner fence as well.
      await publish(fresh, claim, effect + ":fresh");
      expect(await handle.query("SELECT record_id FROM reflection_records WHERE record_id=$1", [effect + ":fresh"])).toHaveLength(1);

      disabled = true;
      let modelCalls = 0;
      let owner: NonNullable<DurableSleepSemanticPort["organizerCheckpoints"]> | undefined;
      await createProductionReflectionMemoryRuntime({
        db, selection: {selectedRepresentation: "ordinary", migrationGeneration: 1}, commitmentKey: key,
        maintenanceGate: {isAcceptingWork: async () => false},
        resolveModelId: () => { modelCalls++; throw new Error("unexpected model selection"); },
        assertSavedOrganizerEvidence: async request => {
          expect(request.dependencies).toEqual(checkpoint.modelExposureDependencies!);
          expect(request.binding).toEqual(binding);
          if (disabled) throw new DurableSleepSourceOwnerDisabledError();
        },
        bindSemanticDataOperations({ordinary, work}) { owner = ordinary.organizerCheckpoints; return {semantic: ordinary, work}; },
      });
      if (!owner) throw new Error("missing production checkpoint owner");
      const resumed = {...claim, narrowedOrganizerQuestion: receipt};
      expect(await owner.read(resumed).catch((e: unknown) => e)).toBeInstanceOf(DurableSleepSourceOwnerDisabledError);
      disabled = false;
      expect(await owner.read(resumed)).toEqual(checkpoint);
      const reopened = new SavedOrganizerPublications(db, store, commitments);
      reopened.remember(resumed, sealed);
      disabled = true;
      expect(await publish(reopened, resumed).catch((e: unknown) => e)).toBeInstanceOf(DurableSleepSourceOwnerDisabledError);
      disabled = false;
      reopened.remember(resumed, Uint8Array.of(1));
      expect(await publish(reopened, resumed).catch((e: unknown) => e)).toBeInstanceOf(DurableSleepOrganizationUnavailableError);
      reopened.remember(resumed, sealed);
      const next = {...resumed, leaseToken: randomUUID()};
      await handle.transaction(async tx => {
        await tx.query("SELECT set_config('nautilo.reflection_narrowed_questions','v1',true)");
        await tx.query("UPDATE reflection_record_semantic_work SET lease_token=$2 WHERE record_id=$1", [id, next.leaseToken]);
      }, {isolationLevel: "read committed"});
      expect(await publish(fresh, claim).catch((e: unknown) => e)).toBeInstanceOf(DurableSleepOrganizationUnavailableError);
      expect(await publish(reopened, resumed).catch((e: unknown) => e)).toBeInstanceOf(DurableSleepOrganizationUnavailableError);
      expect(await handle.query("SELECT record_id FROM reflection_records WHERE record_id=$1", [effect])).toHaveLength(0);
      expect(await owner.read(next)).toEqual(checkpoint);
      reopened.remember(next, sealed);
      await publish(reopened, next);
      expect(await handle.query("SELECT record_id FROM reflection_records WHERE record_id=$1", [effect])).toHaveLength(1);
      expect(modelCalls).toBe(0);
      throw rollback;
    }).catch((error: unknown) => error);
    expect(outcome).toBe(rollback);
  });

  test("a narrowed question survives restart and an older worker without crossing generations", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      const now = new Date("1901-01-01T00:00:00Z");
      const id = `narrowed-question:${randomUUID()}`;
      const commitments = createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(41));
      const store = () => new PostgresSemanticWorkStore({handle, commitments, clock: () => now});
      await executor.query(`INSERT INTO reflection_records
        (record_id,lifecycle,structural_height,producer_policy_version,processing_generation,payload_version,disposition)
        VALUES ($1,'current',0,'fixture',1,1,'available')`, [id]);
      await executor.query(`INSERT INTO reflection_record_semantic_work
        (record_id,generation,change_reason,stage,state,next_attempt_at,due_since,updated_at)
        VALUES ($1,1,'created','organization','checkpointed',$2,$2,$2)`, [id, now]);
      const first = await store().claimNext();
      if (first.status !== "claimed") throw new Error("missing fixture claim");
      expect(first.claim.recordRef).toBe(id);
      const issuingStore = store();
      const proof = issuingStore.narrowedOrganizerQuestions;
      const receipt = { generation: 1, omitted: proof.commit(first.claim, "omitted", "optional"),
        question: proof.commit(first.claim, "question", "selected inputs") };
      const binding = {version: 1 as const, kind: "service" as const, role: "memoryReflection" as const,
        inputCommitment: "hmac-sha256:" + "z".repeat(43), modelId: "fixture"};
      const expired = {...first.claim, leaseToken: randomUUID()};
      proof.prepare(expired, receipt);
      expect(await issuingStore.bindAcceptedModelOperation([expired], async () => binding).catch((error: unknown) => error)).toBeInstanceOf(Error);
      expect(issuingStore.hasNarrowedOrganizerQuestion(first.claim)).toBe(false);
      proof.prepare(first.claim, receipt);
      expect(issuingStore.hasNarrowedOrganizerQuestion(first.claim)).toBe(true);
      expect(await issuingStore.bindAcceptedModelOperation([first.claim], async () => { throw new Error("interrupted funding"); })
        .catch((error: unknown) => error)).toBeInstanceOf(Error);
      const [unspent] = await executor.query("SELECT narrowed_organizer_question, accepted_model_binding FROM reflection_record_semantic_work WHERE record_id=$1", [id]);
      expect(unspent).toEqual({narrowed_organizer_question: null, accepted_model_binding: null});
      expect(await issuingStore.bindAcceptedModelOperation([first.claim], async () => binding)).toEqual(binding);
      expect(await store().pause({claim: first.claim})).toMatchObject({status: "accepted"});
      await executor.query("SELECT set_config('nautilo.reflection_narrowed_questions','',true)");
      const legacy = await executor.query(`UPDATE reflection_record_semantic_work SET state='claimed',
        claim_generation=generation,lease_token=$2,lease_expires_at=$3,next_attempt_at=NULL,
        attempt_count=attempt_count+1 WHERE record_id=$1 RETURNING record_id`,
        [id, randomUUID(), new Date(+now+60_000)]);
      expect(legacy).toHaveLength(0);
      const [parked] = await executor.query(`SELECT state,attempt_count,lease_token,
        next_attempt_at > '9990-01-01'::timestamptz AS parked FROM reflection_record_semantic_work WHERE record_id=$1`, [id]);
      expect(parked).toMatchObject({state: "checkpointed", attempt_count: 0, lease_token: null, parked: true});
      const resumed = await store().claimNext();
      expect(resumed).toMatchObject({status: "claimed", claim: {recordRef: id, narrowedOrganizerQuestion: receipt}});
      if (resumed.status !== "claimed") throw new Error("missing resumed claim");
      const nextStore = store();
      expect(nextStore.hasNarrowedOrganizerQuestion(resumed.claim)).toBe(true);
      expect(await nextStore.bindAcceptedModelOperation([resumed.claim], async () => binding).catch((error: unknown) => error))
        .toBeInstanceOf(DurableSleepOrganizationUnavailableError);
      nextStore.narrowedOrganizerQuestions.prepare(resumed.claim, {
        ...receipt, question: proof.commit(resumed.claim, "question", "broader inputs"),
      });
      expect(await nextStore.bindAcceptedModelOperation([resumed.claim], async () => binding).catch((error: unknown) => error))
        .toBeInstanceOf(DurableSleepOrganizationUnavailableError);
      nextStore.narrowedOrganizerQuestions.prepare(resumed.claim, receipt);
      expect(await nextStore.bindAcceptedModelOperation([resumed.claim], async () => { throw new Error("unexpected rebind"); })).toEqual(binding);
      await store().enqueue({logicalObjectRef: id, generation: 2, recordRef: id, changeReason: "revised"});
      const next = await store().claimNext();
      expect(next).toMatchObject({status: "claimed", claim: {generation: 2, modelBatchFamilyKey: "fresh"}});
      if (next.status !== "claimed") throw new Error("missing new generation");
      expect(next.claim.narrowedOrganizerQuestion).toBeUndefined();
      expect(await issuingStore.bindAcceptedModelOperation([first.claim], async () => binding).catch((error: unknown) => error)).toBeInstanceOf(Error);
    });
  });

  test.each(["authority_projection", "organization"] as const)("a disabled source owner at %s releases the lease, preserves retries, and reopens on schedule", async stage => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    await withIsolatedRecordProductTransaction(async ({ handle, executor }) => {
      let time = Date.parse("1971-01-01T00:00:00Z");
      const store = new PostgresSemanticWorkStore({
        handle, clock: () => new Date(time),
        commitments: createHmacRecordSemanticCommitmentPort(new Uint8Array(32).fill(19)),
      });
      const prefix = `runtime-integration:disabled-owner:${randomUUID()}`;
      const ids = [prefix + ":a", prefix + ":b", prefix + ":c"];
      for (const id of ids) {
        const startingStage = id === ids[1] ? stage : "organization";
        await executor.query(`INSERT INTO reflection_records
          (record_id,lifecycle,structural_height,producer_policy_version,processing_generation,payload_version,disposition)
          VALUES ($1,'current',0,'fixture',1,1,'available')`, [id]);
        await executor.query(`INSERT INTO reflection_record_semantic_work
          (record_id,generation,change_reason,stage,state,attempt_count,next_attempt_at,due_since,updated_at)
          VALUES ($1,1,$3,$4,$5,3,$2,$2,$2)`, [id, new Date(time), startingStage === "organization" ? "dependency_lost" : "created",
              startingStage, startingStage === "organization" ? "checkpointed" : "due"]);
      }
      const visits: string[] = [];
      let disabled = true;
      const run = (maxWorkItems = 3) => runDurableHierarchySleep({
        work: store, now: () => time, semantic: {
          ...SEMANTIC,
          ensureAuthority: async claim => {
            if (claim.stage === "authority_projection") visits.push(claim.recordRef);
            if (stage === "authority_projection" && disabled && claim.recordRef === ids[1]) throw new DurableSleepSourceOwnerDisabledError();
            return { status: "ready" };
          },
          resolveDependencyLoss: async ({ claim }) => {
            visits.push(claim.recordRef);
            if (disabled && claim.recordRef === ids[1]) throw new DurableSleepSourceOwnerDisabledError();
            return { status: "not_applicable" };
          },
          invokeOrganizer: async () => { throw new Error("authority checking cannot call a model"); },
        },
        budget: { maxWorkItems, hierarchy: {
          maxModelCalls: 3, maxVisitedRecords: 50, maxCreatedRecords: 5, maxTraversalWork: 50, maxStatementCharacters: 800,
        } },
      });
      expect(await run()).toMatchObject({ completed: 2, paused: 1, deferred: 0 });
      const [held] = await executor.query(`SELECT waiting_reason,attempt_count,next_attempt_at,
        state,lease_token FROM reflection_record_semantic_work WHERE record_id=$1`, [ids[1]!]);
      expect(held).toMatchObject({
        waiting_reason: "source_owner_disabled", state: stage === "authority_projection" ? "due" : "checkpointed", attempt_count: 3, lease_token: null,
      });
      const recheck = new Date(String(held?.["next_attempt_at"])).getTime();
      expect(recheck).toBeGreaterThan(time);
      time = recheck - 1;
      expect(await store.claimNext()).toEqual({ status: "empty" });
      time = recheck;
      disabled = false;
      visits.length = 0;
      expect(await run(1)).toMatchObject({
        ...(stage === "authority_projection" ? { checkpointed: 1 } : { completed: 1 }), deferred: 0, paused: 0,
      });
      expect(visits).toEqual([ids[1]!]);
    });
  });

});
