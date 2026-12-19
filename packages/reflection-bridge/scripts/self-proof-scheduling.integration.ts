import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import { DurableSleepSourceOwnerDisabledError } from "@nautilo/reflection";
import type { DurableSleepClaim } from "@nautilo/reflection/durable";
import { advanceColdAuthorityProof, type ColdProofCells } from "../src/server/cold-authority-proof";
import { createHmacRecordSemanticCommitmentPort, PostgresSemanticWorkStore, type PostgresColdAuthorityProof, type RecordProductPostgresHandle } from "../src/server";

/** An ordinary proof and a different parent's exact replacement can meet mid-traversal. */
export async function assertSelfProofScheduling(input: {
  handle: RecordProductPostgresHandle;
  sourceOwnerId: string;
  proof: PostgresColdAuthorityProof;
  publish: (id: string, processingGeneration: number) => Promise<string>;
  lease: (id: string, workGeneration?: number, createdAt?: Date, stage?: DurableSleepClaim["stage"]) => Promise<DurableSleepClaim>;
  ensureAuthority: (claim: DurableSleepClaim) => Promise<{ status: string }>;
}) {
  const { handle, proof, lease, publish, ensureAuthority } = input;
  let queueTime = new Date("1980-01-01T00:00:00Z");
  let self = await lease(await publish("contended-self", 10), 9, queueTime);
  const target = { recordRef: self.recordRef, processingGeneration: 10 };
  const parent = await lease(await publish("live-exact-parent", 1));
  const other = await lease(await publish("other-live-parent", 1));
  const unrelated = await lease(await publish("small-unrelated-self", 1));
  const acceptOwner = () => Promise.resolve("progress" as const);
  const startExact = (cells: ColdProofCells) =>
    advanceColdAuthorityProof(self.recordRef, cells, { materialize: () => assert.fail() }, 1);
  const shouldWait = () => assert.fail("self work traversed the target despite a live exact owner");
  const selfInventory = () => handle.query(`SELECT count(*) AS cells, md5(string_agg(md5(sealed_value::text),
    ',' ORDER BY kind,cell_key)) AS digest FROM reflection_record_cold_proof_cells
    WHERE root_record_id=$1 AND generation=$2`, [self.recordRef, self.generation]);

  // Wrong processing generation. Its opaque key would match if the code used
  // self.generation. Start a real self cursor in the pre-existing sealed format.
  assert.equal(await proof.runExactReplacement(other, { ...target, processingGeneration: 9 }, acceptOwner), "progress");
  assert.equal(await proof.run(self, cells => {
    assert.equal("prefetch" in cells, false);
    return advanceColdAuthorityProof(self.recordRef, cells, { materialize: () => assert.fail() }, 1);
  }), "progress");
  const previous = await selfInventory();
  assert.ok(Number(previous[0]?.["cells"]) > 1);
  assert.equal(await proof.runExactReplacement(parent, target, startExact), "progress");

  // Old scratch stays private; cross-root ownership changes only the wait
  // marker. A stale self lease cannot mark a row, even while the owner is live.
  assert.equal(await proof.run({ ...self, leaseToken: randomUUID() }, shouldWait), "waiting");
  const waiterMatches = async () => {
    const [row] = await handle.query(`SELECT w.waiting_proof_generation=w.generation
      AND w.waiting_proof_target=m.proof_target_key AS waiting
      FROM reflection_record_semantic_work w JOIN reflection_record_cold_proof_cells m
        ON m.root_record_id=$2 AND m.kind='state' AND m.cell_key='manifest'
      WHERE w.record_id=$1`, [self.recordRef, parent.recordRef]);
    return row?.["waiting"] === true;
  };
  assert.equal(await waiterMatches(), false);
  assert.equal(await proof.run(self, shouldWait, { replayableTraversal: true }), "waiting");
  assert.equal(await waiterMatches(), true);
  assert.deepEqual(await selfInventory(), previous);
  // Make only this synthetic fixture older than other suite work. Verify the
  // real park keeps the keyed wait, and dispatch later issues a fresh lease.
  const store = new PostgresSemanticWorkStore({
    handle, commitments: createHmacRecordSemanticCommitmentPort(randomBytes(32)), clock: () => queueTime,
  });
  assert.equal((await store.pause({ claim: self, waitingReason: "authority", nextAttemptAt: queueTime.getTime() + 1 })).status, "accepted");
  assert.equal(await waiterMatches(), true);
  assert.equal(await proof.run(self, shouldWait), "waiting");
  assert.deepEqual(await selfInventory(), previous);

  // Ordinary proofs for other records still finish; the exact-key protocol
  // makes no changes to their checkpoints or to their source admission.
  assert.equal((await ensureAuthority(unrelated)).status, "ready");
  await handle.query("UPDATE reflection_record_semantic_work SET lease_expires_at=now()-interval '1 second' WHERE record_id=$1", [parent.recordRef]);
  queueTime = new Date();
  const resumed = await store.claimNext(undefined, { maximumStage: "authority_projection" });
  assert.equal(resumed.status, "claimed");
  assert.equal(resumed.claim.recordRef, self.recordRef);
  assert.notEqual(resumed.claim.leaseToken, self.leaseToken);
  self = resumed.claim;
  await handle.query("UPDATE users SET disabled_at=now() WHERE id=$1", [input.sourceOwnerId]);
  try {
    await assert.rejects(() => ensureAuthority(self), DurableSleepSourceOwnerDisabledError);
    assert.deepEqual(await selfInventory(), previous, "revocation must roll the resumed slice back");
    const receipts = await handle.query("SELECT 1 FROM reflection_record_authority_projections WHERE record_id=$1 AND current", [self.recordRef]);
    assert.equal(receipts.length, 0);
  } finally {
    await handle.query("UPDATE users SET disabled_at=NULL WHERE id=$1", [input.sourceOwnerId]);
  }
  assert.equal(await proof.run(self, async cells => {
    assert.ok(await cells.get("state", "cursor"), "takeover resumes the self job's original cursor");
    assert.equal("prefetch" in cells, false);
    return "progress";
  }), "progress");

  let recovered = await ensureAuthority(self);
  for (let retry = 0; recovered.status === "waiting" && retry < 4; retry++) recovered = await ensureAuthority(self);
  assert.equal(recovered.status, "ready", "the original job can install after the owner expires and access returns");

  // Historical Journal repair deliberately traverses the owner's own graph to
  // repair a retired input. That is a different obligation on the same target.
  const historical = await lease(await publish("historical-journal-owner", 1));
  const historicalTarget = { recordRef: historical.recordRef, processingGeneration: 1 };
  const nextParent = await lease(await publish("new-exact-parent", 1));
  assert.equal(await proof.runExactReplacement(nextParent, historicalTarget, cells =>
    advanceColdAuthorityProof(historical.recordRef, cells, { materialize: () => assert.fail() }, 1)), "progress");
  let historicalVisited = false;
  assert.equal(await proof.runExactReplacement(historical, historicalTarget, cells => {
    historicalVisited = true;
    assert.equal("prefetch" in cells, false);
    return Promise.resolve("progress");
  }), "progress");
  assert.equal(historicalVisited, true, "same-record historical repair must not follow the delegated owner");

  // A missing model may stop organization dispatch for hours while authority
  // work is still admitted. Simulate a productive immediate park across stages.
  const stageFixtures: string[] = [];
  for (const ownerStage of ["authority_projection", "organization"] as const) {
    queueTime = new Date(Date.now() - 15 * 60_000);
    const lower = await lease(await publish(`lower-waiter-${ownerStage}`, 1));
    const retained = await lease(await publish(`parked-owner-${ownerStage}`, 1), 1, queueTime, ownerStage);
    stageFixtures.push(lower.recordRef, retained.recordRef);
    assert.equal(await proof.runExactReplacement(retained, { recordRef: lower.recordRef, processingGeneration: 1 }, cells =>
      advanceColdAuthorityProof(lower.recordRef, cells, { materialize: () => assert.fail() }, 1)), "progress");
    assert.equal((await store.pause({ claim: retained, waitingReason: "authority" })).status, "accepted");
    await handle.query(`UPDATE reflection_record_cold_proof_cells SET proof_owner_until=now()-interval '30 seconds'
      WHERE root_record_id=$1 AND proof_target_key IS NOT NULL`, [retained.recordRef]);
    assert.equal(await proof.run(lower, shouldWait), "waiting", "ordinary handoff grace protects either stage after the proof deadline");
    // The owner remains retained: its next attempt and last update coincide
    // before its old proof deadline, and its signed manifest is still unexpired.
    await handle.query(`UPDATE reflection_record_cold_proof_cells SET proof_owner_until=now()-interval '10 minutes'
      WHERE root_record_id=$1 AND proof_target_key IS NOT NULL`, [retained.recordRef]);
    if (ownerStage === "authority_projection") {
      assert.equal(await proof.run(lower, shouldWait), "waiting", "a retained same-stage owner is still dispatchable");
      continue;
    }
    await handle.query("UPDATE users SET disabled_at=now() WHERE id=$1", [input.sourceOwnerId]);
    try {
      await assert.rejects(() => ensureAuthority(lower), DurableSleepSourceOwnerDisabledError,
        "after grace lower-stage work must recheck source access despite the parked organization owner");
    } finally {
      await handle.query("UPDATE users SET disabled_at=NULL WHERE id=$1", [input.sourceOwnerId]);
    }
    let result = await ensureAuthority(lower);
    for (let retry = 0; result.status === "waiting" && retry < 4; retry++) result = await ensureAuthority(lower);
    assert.equal(result.status, "ready", "lower-stage work must finish while organization stays parked");
  }

  await handle.query("DELETE FROM reflection_record_cold_proof_cells WHERE root_record_id=ANY($1::text[])",
    [[self.recordRef, parent.recordRef, other.recordRef, historical.recordRef, nextParent.recordRef, ...stageFixtures]]);
}
