import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import { PostgresProofSchedule } from "../src/server/postgres-proof-schedule";
import {
  createHmacRecordSemanticCommitmentPort, PostgresSemanticWorkStore, verifyRecordProductPostgresHandle, type RecordProductPostgresHandle,
} from "../src/server";

/** Exercise claimNext's three turns with two shared inputs and unrelated work. */
export async function assertSharedProofScheduling(
  handle: RecordProductPostgresHandle,
  publish: (name: string) => Promise<string>,
  leaf: string,
) {
  const now = new Date("1999-01-01T00:00:00Z");
  const newStore = (connection = handle, at = now) => new PostgresSemanticWorkStore({
    handle: connection, clock: () => at, commitments: createHmacRecordSemanticCommitmentPort(randomBytes(32)),
  });
  const store = newStore();
  const fixtureRows: string[] = [];
  const work = async (name: string, ageSeconds: number, target?: string, reason: "created" | "dependency_lost" = "created",
    stage: "authority_projection" | "organization" = "organization") => {
    const id = await publish(name);
    const due = new Date(now.getTime() - ageSeconds * 1_000);
    await handle.query(`INSERT INTO reflection_record_semantic_work
      (record_id, generation, completed_generation, change_reason, stage, state, waiting_reason,
       waiting_proof_target, waiting_proof_generation, due_since, next_attempt_at, updated_at)
      VALUES ($1, 1, 0, $4, $5, CASE WHEN $5 = 'authority_projection' THEN 'due' ELSE 'checkpointed' END, 'authority',
              $2, CASE WHEN $2::text IS NULL THEN NULL ELSE 1 END, $3, $3, $3)`,
      [id, target ?? null, due, reason, stage]);
    fixtureRows.push(id);
    return id;
  };
  const owner = async (name: string, ageSeconds: number) => {
    const id = await work(name, ageSeconds);
    const key = randomBytes(32).toString("hex");
    await handle.query(`INSERT INTO reflection_record_cold_proof_cells
      (root_record_id, generation, kind, cell_key, sealed_value, proof_target_key, proof_owner_until, expires_at)
      VALUES ($1, 1, 'state', 'manifest', $2, $3, $4, now() + interval '1 day')`,
      [id, new Uint8Array([1]), key, new Date(now.getTime() + 60_000)]);
    return { id, key };
  };
  const claim = async () => {
    const result = await store.claimNext();
    assert.equal(result.status, "claimed");
    return result.claim;
  };
  const busy = await owner("busy-proof", 40);
  const quiet = await owner("quiet-proof", 100);
  const oldestFollower = await work("oldest-follower", 900, busy.key);
  for (let i = 0; i < 8; i++) {
    await work(`follower-${i}`, 20, busy.key, "created", "authority_projection");
  }
  await work("quiet-follower", 15, quiet.key);
  const independent = await work("independent", 800);
  const nextIndependent = await work("next-independent", 700);
  const thirdIndependent = await work("third-independent", 600);

  const fourthIndependent = await work("fourth-independent", 500);
  assert.equal((await claim()).recordRef, independent);
  assert.equal((await claim()).recordRef, nextIndependent, "age cannot release a follower behind a live owner");
  const shared = await claim();
  assert.equal(shared.recordRef, busy.id, "service the larger accumulated wait on the owner turn");
  assert.equal((await store.pause({ claim: shared, waitingReason: "authority" })).status, "accepted");
  assert.equal((await claim()).recordRef, thirdIndependent);
  assert.equal((await claim()).recordRef, fourthIndependent);
  assert.equal((await claim()).recordRef, quiet.id, "the older small group must also get a turn");
  await handle.query("DELETE FROM reflection_record_cold_proof_cells WHERE root_record_id IN ($1, $2)",
    [busy.id, quiet.id]);
  const awakened = await newStore().claimNext();
  assert.equal(awakened.status, "claimed");
  assert.equal(awakened.claim.recordRef, oldestFollower, "a restart sees completion without a wake notification");
  await handle.query("DELETE FROM reflection_record_semantic_work WHERE record_id = ANY($1::text[])", [fixtureRows]);
  fixtureRows.length = 0;

  // A parked authority-stage self job is due. It contributes demand but
  // lets an organization-stage owner run while its last progress is fresh.
  const organizationOwner = await owner("organization-owner-with-due-self-waiter", 600);
  const selfWaiter = await work("due-self-waiter", 30, organizationOwner.key, "created", "authority_projection");
  const available = await work("unrelated-authority-job", 10, undefined, "created", "authority_projection");
  const capped = newStore();
  const claimAuthority = () => capped.claimNext(undefined, { maximumStage: "authority_projection" });
  const initial = await claimAuthority();
  assert.equal(initial.status, "claimed");
  assert.equal(initial.claim.recordRef, available, "a fresh owner suppresses a premature self retry");
  // The owner is still available for unrestricted polls through its productive
  // park. A poll that cannot dispatch organization must now claim the self job.
  await handle.query(`UPDATE reflection_record_cold_proof_cells SET proof_owner_until=$2::timestamptz - interval '4 minutes'
    WHERE root_record_id=$1 AND kind='state' AND cell_key='manifest'`, [organizationOwner.id, now]);
  const resumed = await claimAuthority();
  assert.equal(resumed.status, "claimed");
  assert.equal(resumed.claim.recordRef, selfWaiter);
  await handle.query("DELETE FROM reflection_record_cold_proof_cells WHERE root_record_id=$1", [organizationOwner.id]);
  await handle.query("DELETE FROM reflection_record_semantic_work WHERE record_id = ANY($1::text[])", [fixtureRows]);
  fixtureRows.length = 0;

  // Simulate the indexed authority metadata used by routing. Eligibility and
  // the winning row's lease transition still run through the real claimNext.
  const edge = (consumer: string, dependency: string) => handle.query(
    `INSERT INTO reflection_record_authority_dependencies(record_id, dependency_record_id) VALUES ($1, $2)`,
    [consumer, dependency],
  );
  const sharedInput = (name: string, age: number) => work(name, age, undefined, "dependency_lost");
  const noProjection = await publish("current-projection-missing");
  const projected = await publish("current-projection-present");
  await handle.query(`INSERT INTO reflection_record_authority_projections
    (record_id,projection_generation,source_change_generation,cutoff_processing_state,current)
    VALUES ($1,1,1,'current',true)`, [projected]);
  await handle.query(`INSERT INTO reflection_record_authority_closure
    (record_id,terminal_leaf_handle,closure_generation) VALUES ($1,$2,1)`, [projected, leaf]);
  const unready = await sharedInput("older-unready-prerequisite", 1_000);
  const ordinary = await work("unrelated-older-than-ready", 900);
  const unrelated = await work("another-unrelated", 800);
  const ready = await sharedInput("ready-shared-prerequisite", 100);
  const laterReady = await sharedInput("another-ready-prerequisite", 50);
  const held = await sharedInput("ready-but-held", 500);
  const leased = await sharedInput("ready-with-live-lease", 550);
  const leaseToken = randomUUID();
  await handle.query(`UPDATE reflection_record_semantic_work SET waiting_reason='source_owner_disabled',
    next_attempt_at=$2::timestamptz+interval '1 day' WHERE record_id=$1`, [held, now]);
  await handle.query(`UPDATE reflection_record_semantic_work SET state='claimed',claim_generation=generation,
    waiting_reason=NULL,next_attempt_at=NULL,lease_token=$2,lease_expires_at=$3::timestamptz+interval '1 hour'
    WHERE record_id=$1`, [leased, leaseToken, now]);
  await edge(held, projected);
  await edge(leased, projected);
  await edge(ready, projected);
  await edge(laterReady, projected);
  await edge(unready, noProjection);
  const proofOwner = await owner("proof-with-demand", 40);
  for (let i = 0; i < 4; i++) {
    const consumer = await work(`waiting-for-ready-prerequisites-${i}`, 10, proofOwner.key);
    await edge(consumer, held);
    await edge(consumer, leased);
    await edge(consumer, ready);
    await edge(consumer, laterReady);
    await edge(consumer, unready);
  }
  assert.equal((await claim()).recordRef, ready, "the causal turn finds the ready shared input before older unready work");
  assert.equal((await claim()).recordRef, unready, "ordinary FIFO still dispatches older work");
  assert.equal((await claim()).recordRef, proofOwner.id, "owner demand still receives its own turn");
  assert.equal((await claim()).recordRef, laterReady, "the next causal turn serves the other ready input");
  assert.equal((await claim()).recordRef, ordinary, "FIFO remains available");
  assert.equal((await claim()).recordRef, unrelated);
  const blocked = await sharedInput("ready-with-record-block", 80);
  await edge(blocked, projected);
  await edge(await work("waiting-on-blocked-record", 5), blocked);
  await handle.query(`INSERT INTO reflection_record_authority_blocks(block_id,record_id,disposition)
    VALUES ($1,$2,'blocked')`, [randomUUID(), blocked]);
  const reconciling = await sharedInput("owned-by-reconciliation", 70);
  await edge(reconciling, projected);
  await edge(await work("waiting-on-reconciliation", 5), reconciling);
  await handle.query(`INSERT INTO reflection_record_authority_projections
    (record_id,projection_generation,source_change_generation,cutoff_processing_state,current,dirty_since)
    VALUES ($1,1,1,'reconciling',true,now())`, [reconciling]);
  const fallback = await sharedInput("oldest-without-a-ready-hint", 90);
  await edge(fallback, noProjection);
  assert.equal((await claim()).recordRef, fallback, "without a ready demanded input the independent turn uses queue age");
  const guards = await handle.query(`SELECT record_id,state,waiting_reason,lease_token FROM reflection_record_semantic_work
    WHERE record_id=ANY($1::text[])`, [[held, leased, blocked]]);
  assert.equal(guards.find(row => row["record_id"] === held)?.["waiting_reason"], "source_owner_disabled");
  assert.equal(guards.find(row => row["record_id"] === leased)?.["lease_token"], leaseToken);
  assert.equal(guards.find(row => row["record_id"] === blocked)?.["state"], "checkpointed");
  await handle.query("DELETE FROM reflection_record_cold_proof_cells WHERE root_record_id=$1", [proofOwner.id]);
  await handle.query("DELETE FROM reflection_record_semantic_work WHERE record_id = ANY($1::text[])", [fixtureRows]);
  fixtureRows.length = 0;

  // Independent prerequisites may still be due in the initial authority
  // stage. Previously the shortcut ignored them, and previously serviced
  // rows could fill every slot based on their unchanged due dates.
  const needed = await work("newly-due-prerequisite", 50, undefined, "created", "authority_projection");
  await handle.query("UPDATE reflection_record_semantic_work SET waiting_reason=NULL WHERE record_id=$1", [needed]);
  const olderOrdinary = await work("older-unrelated", 500);
  const parkedConsumer = await work("parked-on-different-input", 10, randomBytes(32).toString("hex"));
  await edge(needed, projected);
  await edge(parkedConsumer, needed);
  for (let i = 0; i < 16; i++) {
    const serviced = await sharedInput(`already-serviced-${i}`, 600 + i);
    await edge(serviced, noProjection);
    await handle.query("UPDATE reflection_record_semantic_work SET updated_at=$2 WHERE record_id=$1", [serviced, now]);
  }
  const advance = await newStore().claimNext();
  assert.equal(advance.status, "claimed");
  assert.equal(advance.claim.recordRef, needed, "a parked consumer must not hold up its other ready inputs");
  assert.notEqual(advance.claim.recordRef, olderOrdinary);
  await handle.query("DELETE FROM reflection_record_semantic_work WHERE record_id = ANY($1::text[])", [fixtureRows]);
  fixtureRows.length = 0;

  // Neither direction of a high-degree hub loses priority at a page boundary.
  const bounded = await sharedInput("both-directions-at-limit", 75);
  const tooManyInputs = await sharedInput("outbound-overflow", 90);
  const tooManyConsumers = await sharedInput("inbound-overflow", 85);
  const queuedFirst = await work("oldest-other-work", 100);
  const demand = await work("live-demand-for-boundary", 10);
  const rollback = new Error("finished disposable boundary fixture");
  await assert.rejects(handle.transaction(async tx => {
    const connection = await verifyRecordProductPostgresHandle({ query: tx.query.bind(tx), transaction: callback => callback(tx) });
    const inputs = Array.from({ length: 513 }, () => `integration:hint:${randomUUID()}`);
    const consumers = Array.from({ length: 512 }, () => `integration:hint:${randomUUID()}`);
    const vertices = [...inputs, ...consumers];
    await tx.query(`INSERT INTO reflection_records
      (record_id,lifecycle,structural_height,producer_policy_version,processing_generation)
      SELECT id,'current',0,'integration',1 FROM unnest($1::text[]) AS refs(id)`, [vertices]);
    await tx.query(`INSERT INTO reflection_record_authority_projections
      (record_id,projection_generation,source_change_generation,cutoff_processing_state,current)
      SELECT id,1,1,'current',true FROM unnest($1::text[]) AS refs(id)`, [inputs]);
    await tx.query(`INSERT INTO reflection_record_authority_closure
      (record_id,terminal_leaf_handle,closure_generation)
      SELECT id,$2,1 FROM unnest($1::text[]) AS refs(id)`, [inputs, leaf]);
    const exposeInputs = (id: string, refs: string[]) => tx.query(
      `INSERT INTO reflection_record_authority_dependencies(record_id,dependency_record_id)
       SELECT $1,ref FROM unnest($2::text[]) AS deps(ref)`, [id, refs],
    );
    const exposeToConsumers = (id: string, refs: string[]) => tx.query(
      `INSERT INTO reflection_record_authority_dependencies(record_id,dependency_record_id)
       SELECT ref,$1 FROM unnest($2::text[]) AS deps(ref)`, [id, refs],
    );
    await exposeInputs(bounded, inputs.slice(0, 512));
    await exposeInputs(tooManyInputs, inputs);
    await exposeInputs(tooManyConsumers, [projected]);
    await exposeToConsumers(bounded, [demand, ...consumers.slice(0, 511)]);
    await exposeToConsumers(tooManyConsumers, [demand, ...consumers]);
    await exposeInputs(demand, [tooManyInputs]);
    const schedule = new PostgresProofSchedule();
    const readyIds = new Set<string>();
    for (let i = 0; i < Math.ceil((512 + 513 + 1) / 256); i++) {
      for (const job of await schedule.advance(connection, now, 2, 8, 256)) readyIds.add(job.id);
    }
    assert.ok(readyIds.has(bounded), "a page boundary must not hide a fully projected input");
    assert.ok(readyIds.has(tooManyInputs), "keyset paging checks all outbound pages");
    assert.ok(readyIds.has(tooManyConsumers), "high fan-out retains scheduling priority");
    assert.ok(!readyIds.has(queuedFirst), "ordinary work does not acquire spurious demand");
    const dispatch = await newStore(connection).claimNext();
    assert.equal(dispatch.status, "claimed");
    assert.ok([queuedFirst, tooManyConsumers].includes(dispatch.claim.recordRef),
      "the first page can only prioritize an input whose adjacency has been fully inspected");
    await tx.query(`INSERT INTO reflection_record_authority_blocks(block_id,terminal_leaf_handle,disposition)
      VALUES ($1,$2,'blocked')`, [randomUUID(), leaf]);
    const blockedSchedule = new PostgresProofSchedule();
    for (let i = 0; i < Math.ceil((512 + 513 + 1) / 256); i++) {
      const hints = await blockedSchedule.advance(connection, now, 2, 8, 256);
      assert.ok(!hints.some(job => job.id === bounded || job.id === tooManyInputs || job.id === tooManyConsumers),
        "a blocked terminal leaf prevents priority even when the projection remains current");
    }
    assert.ok(blockedSchedule.diagnostics().unavailableSources >= 2);
    throw rollback;
  }, { isolationLevel: "read committed" }), error => error === rollback);
  await handle.query("DELETE FROM reflection_record_semantic_work WHERE record_id=ANY($1::text[])", [fixtureRows]);
  fixtureRows.length = 0;

  // A cyclic index is a scheduling hint. It can justify a bounded wait,
  // never terminal failure or success without a real proof.
  const a = await sharedInput("cycle-a", 900);
  const b = await sharedInput("cycle-b", 800);
  const c = await sharedInput("cycle-dependent", 700);
  // Other fixtures can have recoverable quarantines outside this synthetic
  // clock. Give every turn an unrelated due row instead of assuming an empty DB.
  const free = await work("cycle-independent", 4);
  const fifo = await work("cycle-fifo", 3);
  const ownerTurn = await work("cycle-owner-turn", 2);
  const restarted = await work("cycle-restart", 1);
  await edge(a, b);
  await edge(b, a);
  await edge(c, a);
  const cycleStore = newStore();
  const expectDispatch = async (scheduler: PostgresSemanticWorkStore, expected: string) => {
    const admitted = await scheduler.claimNext();
    assert.equal(admitted.status, "claimed");
    assert.equal(admitted.claim.recordRef, expected, "the older cycle and its dependent must remain parked");
  };
  await expectDispatch(cycleStore, free);
  await expectDispatch(cycleStore, fifo);
  await expectDispatch(cycleStore, ownerTurn);
  await expectDispatch(newStore(), restarted);
  const waits = await handle.query(`SELECT record_id, waiting_reason, waiting_proof_target, waiting_proof_generation,
    attempt_count, lease_token, (extract(epoch from next_attempt_at) * 1000)::bigint AS retry_ms
    FROM reflection_record_semantic_work WHERE record_id=ANY($1::text[])`, [[a, b, c]]);
  assert.equal(waits.length, 3);
  for (const row of waits) {
    assert.equal(row["waiting_reason"], "authority");
    assert.equal(row["waiting_proof_target"], row["record_id"] === c ? "waiting_on_cycle" : "cycle_member");
    assert.equal(row["waiting_proof_generation"], 1);
    assert.equal(row["attempt_count"], 0);
    assert.equal(row["lease_token"], null);
    assert.ok(Number(row["retry_ms"]) > now.getTime());
  }
  await cycleStore.enqueue({ logicalObjectRef: c, recordRef: c, generation: 2, changeReason: "revised" });
  const changed = await newStore().claimNext();
  assert.equal(changed.status, "claimed");
  assert.equal(changed.claim.recordRef, c, "a new generation must not inherit the previous wait");
  assert.equal(changed.claim.generation, 2);
  const recheck = await newStore(handle, new Date(Number(waits[0]!["retry_ms"]))).claimNext();
  assert.equal(recheck.status, "claimed");
  assert.ok([a, b].includes(recheck.claim.recordRef), "unchanged indexes cannot suppress real validation forever");
  await handle.query("DELETE FROM reflection_record_semantic_work WHERE record_id=ANY($1::text[])", [fixtureRows]);

  // Use a deterministic keyset and roll it back. The dependency at the
  // start of page two must not cause the first page to become runnable.
  await assert.rejects(handle.transaction(async tx => {
    const prefix = "integration:cross-page:" + randomUUID() + ":";
    const ids = Array.from({length: 257}, (_, i) => prefix + String(i).padStart(3, "0"));
    const first = ids[0]!, dependent = ids[1]!, independent = ids[2]!, last = ids[256]!;
    await tx.query(`INSERT INTO reflection_records
      (record_id,lifecycle,structural_height,producer_policy_version,processing_generation)
      SELECT id,'current',0,'integration',1 FROM unnest($1::text[]) refs(id)`, [ids]);
    await tx.query(`INSERT INTO reflection_record_semantic_work
      (record_id,generation,completed_generation,change_reason,stage,state,waiting_reason,due_since,next_attempt_at,updated_at)
      SELECT id,1,0,'dependency_lost','organization','checkpointed','authority',$2,$2,$2
      FROM unnest($1::text[]) refs(id)`, [ids, now]);
    await tx.query(`INSERT INTO reflection_record_authority_dependencies(record_id,dependency_record_id)
      VALUES ($1,$2),($2,$1),($3,$1),($4,$5)`, [first, last, dependent, ids[3]!, independent]);
    const retry = new Date(now.getTime() + 60_000);
    const step = (planner: PostgresProofSchedule) => planner.advance(tx, now, 2, 8, 256, retry);
    const parked = () => tx.query<{id: string; target: string}>(`
      SELECT record_id AS id,waiting_proof_target AS target FROM reflection_record_semantic_work
      WHERE record_id=ANY($1::text[]) AND waiting_proof_target IS NOT NULL ORDER BY record_id`, [ids]);
    const stale = new PostgresProofSchedule();
    assert.deepEqual((await step(stale)).map(h => h.id), [independent]);
    await tx.query("UPDATE reflection_record_semantic_work SET generation=generation+1, stage='authority_projection', state='due', waiting_reason=NULL WHERE record_id=$1", [first]);
    assert.deepEqual(await step(stale), []);
    assert.equal((await parked()).length, 0, "a changed work generation breaks the earlier cycle");
    const fresh = new PostgresProofSchedule();
    assert.deepEqual((await step(fresh)).map(h => h.id), [independent]);
    assert.equal((await parked()).length, 0);
    assert.deepEqual(await step(fresh), []);
    assert.deepEqual([...await parked()].map(r => [r.id, r.target]), [
      [first, "cycle_member"], [dependent, "waiting_on_cycle"], [last, "cycle_member"],
    ]);
    throw rollback;
  }, {isolationLevel: "read committed"}), error => error === rollback);
}
