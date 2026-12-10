import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import {
  createHmacRecordSemanticCommitmentPort, PostgresSemanticWorkStore, type RecordProductPostgresHandle,
} from "../src/server";

/** Exercise claimNext's three turns with two shared inputs and unrelated work. */
export async function assertSharedProofScheduling(
  handle: RecordProductPostgresHandle,
  publish: (name: string) => Promise<string>,
) {
  const now = new Date("1999-01-01T00:00:00Z");
  const store = new PostgresSemanticWorkStore({
    handle, clock: () => now, commitments: createHmacRecordSemanticCommitmentPort(randomBytes(32)),
  });
  const fixtureRows: string[] = [];
  const work = async (name: string, ageSeconds: number, target?: string) => {
    const id = await publish(name);
    const due = new Date(now.getTime() - ageSeconds * 1_000);
    await handle.query(`INSERT INTO reflection_record_semantic_work
      (record_id, generation, completed_generation, change_reason, stage, state, waiting_reason,
       waiting_proof_target, waiting_proof_generation, due_since, next_attempt_at, updated_at)
      VALUES ($1, 1, 0, 'created', 'organization', 'checkpointed', 'authority',
              $2, CASE WHEN $2::text IS NULL THEN NULL ELSE 1 END, $3, $3, $3)`,
      [id, target ?? null, due]);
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
  for (let i = 0; i < 8; i++) await work(`follower-${i}`, 20, busy.key);
  await work("quiet-follower", 15, quiet.key);
  const independent = await work("independent", 800);
  const nextIndependent = await work("next-independent", 700);
  const thirdIndependent = await work("third-independent", 600);

  assert.equal((await claim()).recordRef, independent);
  assert.equal((await claim()).recordRef, oldestFollower);
  const shared = await claim();
  assert.equal(shared.recordRef, busy.id, "service the larger accumulated wait on the owner turn");
  assert.equal((await store.pause({ claim: shared, waitingReason: "authority" })).status, "accepted");
  assert.equal((await claim()).recordRef, nextIndependent);
  assert.equal((await claim()).recordRef, thirdIndependent);
  assert.equal((await claim()).recordRef, quiet.id, "the older small group must also get a turn");
  await handle.query("DELETE FROM reflection_record_cold_proof_cells WHERE root_record_id IN ($1, $2)",
    [busy.id, quiet.id]);
  await handle.query("DELETE FROM reflection_record_semantic_work WHERE record_id = ANY($1::text[])", [fixtureRows]);
}
