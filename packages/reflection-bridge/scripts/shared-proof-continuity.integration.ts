import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import type { DurableSleepClaim } from "@nautilo/reflection/durable";

import {
  createHmacRecordSemanticCommitmentPort, PostgresSemanticWorkStore,
  type PostgresColdAuthorityProof, type RecordProductPostgresHandle,
} from "../src/server";

export async function assertSharedProofContinuity(input: {
  handle: RecordProductPostgresHandle;
  proof: PostgresColdAuthorityProof;
  publish: (id: string, exposures: string[]) => Promise<string>;
}): Promise<void> {
  const { handle, proof, publish } = input;
  const fixtureRows: string[] = [];
  // A fixed initial queue time lets real claimNext select these fixtures ahead
  // of the unrelated work created by the same integration suite.
  const oldQueueTime = new Date("1990-01-01T00:00:00Z");
  let dispatchTime = new Date();
  const store = new PostgresSemanticWorkStore({
    handle, clock: () => dispatchTime, commitments: createHmacRecordSemanticCommitmentPort(randomBytes(32)),
  });
  const redispatch = async (owner: DurableSleepClaim) => {
    const result = await store.claimNext();
    assert.equal(result.status, "claimed");
    assert.equal(result.claim.recordRef, owner.recordRef);
    assert.notEqual(result.claim.leaseToken, owner.leaseToken);
    return result.claim;
  };
  const lease = async (recordRef: string): Promise<DurableSleepClaim> => {
    const leaseToken = randomUUID();
    fixtureRows.push(recordRef);
    await handle.query(`INSERT INTO reflection_record_semantic_work
      (record_id,generation,completed_generation,change_reason,stage,state,claim_generation,attempt_count,
       lease_token,lease_expires_at,created_at,updated_at,due_since)
      VALUES ($1,1,0,'dependency_lost','organization','claimed',1,1,$2,now()+interval '10 minutes',
        $3,$3,$3)`, [recordRef, leaseToken, oldQueueTime]);
    return { recordRef, logicalObjectRef: recordRef, stage: "organization", generation: 1, changeReason: "dependency_lost", leaseToken };
  };
  const begin = async (name: string) => {
    const target = { recordRef: await publish(`target-${name}`, []), processingGeneration: 1 };
    const owner = await lease(await publish(`owner-${name}`, [target.recordRef]));
    const waiter = await lease(await publish(`waiter-${name}`, [target.recordRef]));
    assert.equal(await proof.runExactReplacement(owner, target, async cells => {
      assert.equal(await cells.get("state", "saved-progress"), null);
      await cells.set("state", "saved-progress", 1);
      return "progress";
    }), "progress");
    return { target, owner, waiter };
  };
  const advance = (
    claim: DurableSleepClaim, target: { recordRef: string; processingGeneration: number }, expected: number | null,
  ) => proof.runExactReplacement(claim, target, async cells => {
    assert.equal(await cells.get("state", "saved-progress"), expected);
    await cells.set("state", "saved-progress", (expected ?? 0) + 1);
    return "progress";
  });
  const park = async (owner: DurableSleepClaim, at = new Date(Date.now() - 600_000)) => {
    await handle.transaction(async tx => {
      await tx.query(`UPDATE reflection_record_cold_proof_cells
        SET proof_owner_until=$3::timestamptz+interval '45 seconds'
        WHERE root_record_id=$1 AND generation=$2 AND proof_target_key IS NOT NULL`, [owner.recordRef, owner.generation, at]);
      await tx.query(`UPDATE reflection_record_semantic_work SET state='checkpointed', waiting_reason='authority',
        claim_generation=NULL, lease_token=NULL, lease_expires_at=NULL,
        due_since=$3, next_attempt_at=$3::timestamptz+interval '1 second',
        updated_at=$3::timestamptz+interval '1 second'
        WHERE record_id=$1 AND lease_token=$2`, [owner.recordRef, owner.leaseToken, at]);
    }, { isolationLevel: "read committed" });
  };

  const busy = await begin("productive-queue-delay");
  await park(busy.owner, oldQueueTime);
  const unexpectedVisit = () => assert.fail("a follower took an intact proof away from its runnable owner");
  assert.equal(await proof.runExactReplacement(busy.waiter, busy.target, unexpectedVisit), "waiting");
  // Ordinary redispatch clears the wait and issues a fresh claim. Until the
  // owner gets to the next proof transaction, a racing follower must still wait.
  const resumed = await redispatch(busy.owner);
  assert.equal(await proof.runExactReplacement(busy.waiter, busy.target, unexpectedVisit), "waiting");
  assert.equal(await advance(resumed, busy.target, 1), "progress", "redispatched owner opens its original checkpoint");
  assert.equal(await proof.runExactReplacement(busy.owner, busy.target, () => assert.fail("previous lease resumed")), "waiting");

  // A real dispatch can protect the trip from the queue to the proof transaction
  // once. Pausing without advancing the proof must not refresh that protection.
  const repeated = await begin("redispatch-without-proof-progress");
  await park(repeated.owner, oldQueueTime);
  const firstDispatchTime = new Date(oldQueueTime.getTime() + 600_000);
  dispatchTime = firstDispatchTime;
  const firstDispatch = await redispatch(repeated.owner);
  const deadlineMatches = async (deadline: Date) => {
    const [row] = await handle.query<{ matches: boolean }>(`SELECT proof_owner_until=$3 AS matches
      FROM reflection_record_cold_proof_cells WHERE root_record_id=$1 AND generation=$2
        AND proof_target_key IS NOT NULL`, [firstDispatch.recordRef, firstDispatch.generation, deadline]);
    assert.equal(row?.matches, true);
  };
  await deadlineMatches(firstDispatchTime);
  assert.equal((await store.pause({ claim: firstDispatch, waitingReason: "authority" })).status, "accepted");

  // The park and the first dispatch have the exact same timestamp. After the
  // grace expires, claim it again normally, without running a productive slice.
  dispatchTime = new Date();
  await redispatch(firstDispatch);
  await deadlineMatches(firstDispatchTime);
  assert.equal(await advance(repeated.waiter, repeated.target, null), "progress",
    "another worker takes over a stalled proof despite a newly issued work lease");

  const old = await begin("delayed-retry");
  await park(old.owner);
  await handle.query(`UPDATE reflection_record_semantic_work SET next_attempt_at=updated_at+interval '15 seconds'
    WHERE record_id=$1`, [old.owner.recordRef]);
  assert.equal(await advance(old.waiter, old.target, null), "progress", "an external retry cannot pin a proof");

  const refreshed = await begin("unproductive-retry");
  await park(refreshed.owner);
  await handle.query(`UPDATE reflection_record_semantic_work SET updated_at=now()-interval '1 minute',
    next_attempt_at=now()-interval '1 minute' WHERE record_id=$1`, [refreshed.owner.recordRef]);
  assert.equal(await advance(refreshed.waiter, refreshed.target, null), "progress", "a later wakeup without fresh proof progress cannot pin work");

  const abandoned = await begin("expired-claim");
  await handle.query(`UPDATE reflection_record_semantic_work SET lease_expires_at=now()-interval '1 second'
    WHERE record_id=$1`, [abandoned.owner.recordRef]);
  assert.equal(await advance(abandoned.waiter, abandoned.target, null), "progress", "an expired claim relinquishes even a fresh proof");

  const stalled = await begin("stalled-live-claim");
  await park(stalled.owner);
  await handle.query(`UPDATE reflection_record_semantic_work SET state='claimed', waiting_reason=NULL,
    claim_generation=generation, lease_token=$2, lease_expires_at=now()+interval '10 minutes',
    next_attempt_at=NULL, updated_at=now()-interval '5 minutes' WHERE record_id=$1`, [stalled.owner.recordRef, randomUUID()]);
  assert.equal(await advance(stalled.waiter, stalled.target, null), "progress", "redispatch without progress cannot retain ownership indefinitely");

  const changed = await begin("new-work-generation");
  await park(changed.owner);
  await handle.query(`UPDATE reflection_record_semantic_work SET generation=generation+1, stage='authority_projection',
    state='due', waiting_reason=NULL, attempt_count=0, next_attempt_at=now(), due_since=now(), updated_at=now()
    WHERE record_id=$1`, [changed.owner.recordRef]);
  assert.equal(await advance(changed.waiter, changed.target, null), "progress", "an old-generation checkpoint cannot reserve new work");

  const disabled = await begin("disabled-owner-hold");
  await park(disabled.owner);
  await handle.query(`UPDATE reflection_record_semantic_work SET waiting_reason='source_owner_disabled',
    next_attempt_at=now()+interval '1 day' WHERE record_id=$1`, [disabled.owner.recordRef]);
  assert.equal(await advance(disabled.waiter, disabled.target, null), "progress", "a disabled-owner hold cannot reserve the prerequisite");

  const expired = await begin("expired-checkpoint");
  await handle.query(`UPDATE reflection_record_cold_proof_cells SET expires_at=now()-interval '1 second'
    WHERE root_record_id=$1 AND cell_key='manifest'`, [expired.owner.recordRef]);
  assert.equal(await advance(expired.waiter, expired.target, null), "progress", "expired evidence cannot reserve a target");

  const first = await begin("first-target");
  const second = await begin("second-target");
  assert.equal(await proof.runExactReplacement(first.owner, second.target, unexpectedVisit), "waiting");
  assert.equal(await advance(first.waiter, first.target, null), "progress", "switching prerequisites immediately releases the earlier target");

  // Other integration fixtures exercise the globally bounded checkpoint sweeper.
  // Release only the disposable roots created above, including their expired manifest.
  await handle.query("DELETE FROM reflection_record_cold_proof_cells WHERE root_record_id=ANY($1::text[])", [fixtureRows]);
}
