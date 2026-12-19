import { assertJournalMessageGuards } from "./journal-message-guards.integration";
import { strict as assert } from "node:assert";
import { DurableSleepSourceOwnerDisabledError } from "@nautilo/reflection";
import { randomBytes, randomUUID } from "node:crypto";
import type { DurableModelExposureDependency, DurableRecordEnvelope, DurableSleepClaim } from "@nautilo/reflection/durable";
import {
  createHmacAuthorityProjectionCheckpointPort, DurableRecordSemanticReadiness,
  stenographerMessageObservationFingerprint, PostgresAuthorityProjectionStore, PostgresColdAuthorityProof, type RecordProductPostgresHandle,
  type RecordRepositoryPort, verifyRecordProductPostgresHandle, type RecordProductPostgresExecutor,
  type RecordProductPostgresRow, type RecordProductPostgresScalar,
} from "../src/server";
import { assertJournalProof } from "./journal-proof.integration";
import { advanceColdAuthorityProof } from "../src/server/cold-authority-proof";
import { stenographerJournalRollupObservationFingerprint } from "../src/server/postgres-ordinary-stenographer-publisher";
import { assertSelfProofScheduling } from "./self-proof-scheduling.integration";
import { assertSharedProofContinuity } from "./shared-proof-continuity.integration";
import { assertSharedProofScheduling } from "./shared-proof-scheduling.integration";

export async function assertColdAuthorityProof(input: {
  handle: RecordProductPostgresHandle; repository: RecordRepositoryPort;
}) {
  const { handle } = input;
  await assertJournalProof(handle, input.repository);
  await assertJournalProof(handle, input.repository, "group");
  const run = randomUUID();
  // Create an admitted synthetic Human so the real moderation resolver
  // participates. No existing disposable fixture principal is modified.
  const ns = randomUUID();
  const accessRoomId = randomUUID();
  const {humanActorId, messageId, sourceOwnerId} = await handle.transaction(async tx => {
    const [owner] = await tx.query<{id: string}>(`INSERT INTO users (name,email,handle)
      VALUES ('Cold proof fixture',$1,$2) RETURNING id`, [`cold-${run}@integration.test`, `cold_${run.replaceAll("-", "").slice(0,20)}`]);
    assert.ok(owner);
    const [actor] = await tx.query<{id:string}>(`INSERT INTO actors (owner_id, display_name, kind)
      VALUES ($1,'Cold proof fixture','user') RETURNING id`, [owner.id]);
    assert.ok(actor);
    await tx.query("INSERT INTO server_admission(user_id,admitted) VALUES($1,true) ON CONFLICT (user_id) DO UPDATE SET admitted=true", [owner.id]);
    await tx.query("INSERT INTO namespaces(id,scope,label) VALUES($1,'integration',$2)", [ns, `cold:${run}`]);
    await tx.query(`INSERT INTO rooms(id,owner_id,type,label,graph_thread_id,namespace_id,human_actor_ids,kind)
      VALUES($1,$2,'shared',$3,$3,$4,$5::uuid[],'access')`, [accessRoomId,owner.id,`cold:${run}`,ns,[actor.id]]);
    await tx.query("INSERT INTO room_members(room_id,actor_id) VALUES ($1,$2)", [accessRoomId,actor.id]);
    // The author can be disabled without changing the current Room audience.
    const [author] = await tx.query<{id: string}>(`INSERT INTO users(name,email,handle)
      VALUES ('Synthetic message author',$1,$2) RETURNING id`, [`source-${run}@integration.test`, `author_${run.replaceAll("-", "").slice(0,20)}`]);
    assert.ok(author);
    const session = randomUUID();
    await tx.query("INSERT INTO sessions(id,thread_id,owner_id,room_id,message_count) VALUES($1,$2,$3,$4,1)", [session,`cold:${run}`,author.id,accessRoomId]);
    const [msg] = await tx.query<{id:number}>("INSERT INTO session_messages(session_id,role,content,fingerprint,human_turn_id) VALUES($1,'user',$2,$3,$3) RETURNING id",
      [session,"source evidence",`cold:${run}`]);
    assert.ok(msg);
    return { humanActorId: actor.id, messageId: msg.id, sourceOwnerId: author.id };
  }, { isolationLevel: "serializable" });
  const binding = `journal:namespace:${ns}:ordinary:v1`;
  const selection = { selectedRepresentation: "ordinary", migrationGeneration: 1 } as const;
  const key = randomBytes(32);
  const commitments = createHmacAuthorityProjectionCheckpointPort(key);
  const projections = new PostgresAuthorityProjectionStore(handle, selection);
  const access = { accessNamespaceId: ns, accessRoomId, humanRefs: [humanActorId] };
  let openProofTransactions = 0;
  const accessAudiences = {
    resolveOrCreateExact(humans: readonly string[]) {
      assert.equal(openProofTransactions, 0, "Access Room resolution must be free to acquire a shared pool connection");
      assert.deepEqual(humans, [humanActorId]);
      return Promise.resolve(access);
    },
    readExactSet() { return Promise.resolve({ status: "available" as const, audiences: [[humanActorId]] }); },
  };
  let bodyReads = 0;
  let selectCount = 0;
  const counted = (tx: RecordProductPostgresExecutor): RecordProductPostgresExecutor => ({
    query<Row extends RecordProductPostgresRow>(statement: string, params?: readonly RecordProductPostgresScalar[]) {
      if (statement.trimStart().toLowerCase().startsWith("select")) selectCount++;
      if (statement.includes('"plaintext_payload_bytes"')) bodyReads++;
      return tx.query<Row>(statement, params);
    },
  });
  const countedHandle = await verifyRecordProductPostgresHandle({ ...counted(handle),
    transaction: (callback, options) => handle.transaction(async tx => {
      openProofTransactions++;
      try { return await callback(counted(tx)); } finally { openProofTransactions--; }
    }, options) });
  const readiness = () => new DurableRecordSemanticReadiness({
    authorityProjections: projections,
    authorityReconciliation: { selection, commitments, projections, accessAudiences, sourceAuthority: {} as never },
    coldProof: new PostgresColdAuthorityProof({ handle: countedHandle, selection, commitments, key, sourceFingerprints: { memory: () => assert.fail(), profileSoul: () => assert.fail() } }),
    repository: input.repository, historicalRepairRetryAt: () => Date.now() + 1,
    searchProjections: {} as never, commitments: {} as never, embedding: {} as never, eligibility: {} as never, bindings: {} as never,
  });
  const publish = async (id: string, exposures: (string | DurableModelExposureDependency)[], direct = exposures.length === 0,
    predecessor?: string, processingGeneration = 1) => {
    const ref = `integration:cold:${run}:${id}`;
    const record: DurableRecordEnvelope = { recordRef: ref, lifecycle: "current", structuralHeight: 0, processingGeneration,
      semantic: { posture: "derived", statement: `Synthetic cold authority input ${id}`, observedContentFingerprint: `fixture:${ref}`,
        anchors: exposures.some(e => typeof e !== "string") ? [{ kind: "room", role: "origin", anchorRef: accessRoomId }] : [],
        producer: { policyVersion: "integration-cold-proof", producerRef: "integration" }, childRecordRefs: [],
        sourceDependencies: !direct ? [] : [{ sourceKind: "message", logicalSourceRef: `message:${messageId}`, observedRevision: "0",
          observedContentFingerprint: stenographerMessageObservationFingerprint({messageId,editRevision:0,content:"source evidence"}),
          authorityBearing: true, terminalAuthorityLeafHandle: ns }],
        modelExposureDependencies: exposures.map(e => typeof e === "string"
          ? {kind:"record", recordRef:e, observedProcessingGeneration:1, terminalAuthorityLeafHandles:[ns]} : e),
        terminalAuthorityLeafHandles: [ns] } };
    const published = await input.repository.publish({record, idempotencyKey: `pub:${ref}`, publicationBindingRef: binding, ...(predecessor ? {predecessor: {recordRef:predecessor,relation:"supersedes" as const}} : {})});
    assert.equal(published.status, "published");
    return ref;
  };
  const lease = async (ref: string, generation = 1, createdAt = new Date(), stage: DurableSleepClaim["stage"] = "authority_projection"): Promise<DurableSleepClaim> => {
    const token = randomUUID();
    await handle.query(`INSERT INTO reflection_record_semantic_work(record_id,generation,completed_generation,change_reason,stage,state,
      claim_generation,attempt_count,lease_token,lease_expires_at,created_at,updated_at,due_since)
      VALUES ($1,$3,0,'created',$5,'claimed',$3,1,$2,now()+interval '10 minutes',$4,$4,$4)`,
      [ref, token, generation, createdAt, stage]);
    return { recordRef: ref, logicalObjectRef: ref, stage, generation, changeReason: "created", leaseToken: token };
  };
  await assertSharedProofScheduling(handle, name => publish(name, []), ns);
  await assertSharedProofContinuity({
    handle, publish, proof: new PostgresColdAuthorityProof({
      handle, selection, commitments, key, sourceFingerprints: { memory: () => assert.fail(), profileSoul: () => assert.fail() },
    }),
  });
  await assertSelfProofScheduling({
    handle, sourceOwnerId, lease,
    proof: new PostgresColdAuthorityProof({ handle, selection, commitments, key, sourceFingerprints: { memory: () => assert.fail(), profileSoul: () => assert.fail() } }),
    publish: (id, generation) => publish(id, [], true, undefined, generation),
    ensureAuthority: claim => readiness().ensureAuthority(claim),
  });
  const authorClaim = await lease(await publish("disabled-message-owner", []));
  await handle.query("UPDATE users SET disabled_at=now() WHERE id=$1", [sourceOwnerId]);
  await assert.rejects(() => readiness().ensureAuthority(authorClaim), DurableSleepSourceOwnerDisabledError);
  assert.equal(await projections.readCurrent(authorClaim.recordRef), null);
  await handle.query("UPDATE users SET disabled_at=NULL WHERE id=$1", [sourceOwnerId]);
  let resumed = await readiness().ensureAuthority(authorClaim);
  for (let attempts = 0; resumed.status === "waiting" && attempts < 8; attempts++) {
    resumed = await readiness().ensureAuthority(authorClaim);
  }
  assert.equal(resumed.status, "ready");
  // Two independently fenced proofs share read-only payload coordinates, but
  // a warm cache must still check source content and live owners.
  const reused = readiness();
  const shared = await publish("shared-cached-observation", []);
  const firstRoot = await lease(await publish("cached-observation-first-root", [shared]));
  const secondRoot = await lease(await publish("cached-observation-second-root", [shared]));
  const finish = async (claim: DurableSleepClaim) => {
    let result = await reused.ensureAuthority(claim);
    for (let i = 0; result.status === "waiting" && i < 8; i++) result = await reused.ensureAuthority(claim);
    return result;
  };
  let before = bodyReads;
  assert.equal((await finish(firstRoot)).status, "ready");
  assert.equal(bodyReads - before, 2);
  assert.equal((await finish(await lease(shared))).status, "ready");
  assert.equal(bodyReads - before, 2, "a decoded payload can be reused after its access projection changes");
  before = bodyReads;
  assert.equal((await finish(secondRoot)).status, "ready");
  assert.equal(bodyReads - before, 1, "a distinct proof can reuse upstream payload coordinates");
  const disabledRoot = await lease(await publish("cached-observation-disabled-owner", [shared]));
  await handle.query("UPDATE users SET disabled_at = now() WHERE id = $1", [sourceOwnerId]);
  try {
    await assert.rejects(() => finish(disabledRoot), DurableSleepSourceOwnerDisabledError);
    assert.equal(await projections.readCurrent(disabledRoot.recordRef), null);
  } finally {
    await handle.query("UPDATE users SET disabled_at = NULL WHERE id = $1", [sourceOwnerId]);
  }
  const revokedRoot = await lease(await publish("cached-observation-revoked-room", [shared]));
  await handle.query("UPDATE server_admission SET admitted=false WHERE user_id=(SELECT owner_id FROM actors WHERE id=$1)", [humanActorId]);
  try {
    assert.equal((await finish(revokedRoot)).status, "unavailable");
    assert.equal(await projections.readCurrent(revokedRoot.recordRef), null);
  } finally {
    await handle.query("UPDATE server_admission SET admitted=true WHERE user_id=(SELECT owner_id FROM actors WHERE id=$1)", [humanActorId]);
  }
  const refs: string[] = [];
  for (let i=0; i<299; i++) refs.push(await publish(String(i), i === 0 ? [] : [refs[i-1]!]));
  for (const size of [255, 256, 257, 300]) {
    const root = await publish(`root-${size}`, [refs[size-2]!]);
    const claim = await lease(root);
    const initialReads = bodyReads;
    const initialSelects = selectCount;
    let visits = 0;
    for (;;) {
      // Construct a new production store and proof runner on every visit.
      const result = await readiness().ensureAuthority(claim);
      visits++;
      if (result.status === "ready") break;
      assert.equal(result.status, "waiting");
      assert.equal(await projections.readCurrent(root), null);
      assert.ok(visits < 15, "cold authority traversal repeated a prefix");
    }
    assert.ok(visits > 1);
    assert.equal(bodyReads - initialReads, size, "a cold Record was opened twice");
    process.stdout.write(`cold authority records=${size} visits=${visits} body_reads=${bodyReads-initialReads} selects=${selectCount-initialSelects}\n`);
    const current = await projections.readCurrent(root);
    assert.equal(current?.processingState, "current");
    assert.deepEqual(current.terminalAuthorityLeafHandles, [ns]);
    assert.deepEqual(current.alternatives.map(a => a.accessNamespaceId), [ns]);
    const remaining = await handle.query("SELECT 1 FROM reflection_record_cold_proof_cells WHERE root_record_id=$1 LIMIT 1", [root]);
    assert.equal(remaining.length, 0);
  }
  // A retired exposure keeps the original source closure, even when the
  // successor edge points back to the current root. It is never a DFS edge.
  const retired = await publish("retired", []);
  const successor = await publish("successor", [retired, refs[298]!], false, retired);
  const successorClaim = await lease(successor);
  for (let i=0; i<18; i++) {
    if ((await readiness().ensureAuthority(successorClaim)).status === "ready") break;
  }
  assert.equal((await projections.readCurrent(retired))?.recordLifecycle, "superseded");
  assert.equal((await projections.readCurrent(retired))?.processingState, "current");
  assert.deepEqual((await projections.readCurrent(successor))?.terminalAuthorityLeafHandles, [ns]);

  const dirty = await publish("dirty-history", []);
  const dirtyRoot = await publish("dirty-successor", [dirty], false, dirty);
  const dirtyClaim = await lease(dirtyRoot);
  assert.equal(await projections.installInitialClosure({recordRef:dirty,closureGeneration:1,terminalAuthorityLeafHandles:[ns]}),"installed");
  const [other] = await projections.claimDueReconciliations(1,{recordRef:dirty,sourceChangeGeneration:1});
  assert.ok(other);
  assert.equal((await readiness().ensureAuthority(dirtyClaim)).status,"waiting");
  assert.equal((await projections.readCurrent(dirty))?.processingState,"reconciling");
  assert.equal(await projections.readCurrent(dirtyRoot),null);
  await handle.query("UPDATE reflection_record_authority_reconciliations SET lease_expires_at=now()-interval '1 second' WHERE record_id=$1 AND lease_token=$2", [dirty,other.leaseToken]);
  for (let i=0;i<8;i++) if ((await readiness().ensureAuthority(dirtyClaim)).status === "ready") break;
  assert.equal((await projections.readCurrent(dirtyRoot))?.processingState,"current");

  const histories: string[] = [];
  for (let i=0; i<31; i++) {
    const ref = await publish(`hist-${i}`, []);
    histories.push(ref);
    await publish(`next-${i}`, [ref], false, ref);
  }
  const current: string[] = [];
  let historicalChecks = 0;
  for (let i=0; i<237; i++) {
    const exposures = Array.from({ length: i < 32 ? 5 : 4 }, (_, k) => histories[(i+k)%histories.length]!);
    historicalChecks += exposures.length;
    current.push(await publish(`current-${i}`, exposures));
  }
  const historyRoot = await publish("historical-root", current);
  const historyClaim = await lease(historyRoot);
  const initialReads = bodyReads;
  const initialSelects = selectCount;
  let historyVisits = 0;
  for (;;) {
    const result = await readiness().ensureAuthority(historyClaim);
    historyVisits++;
    if (result.status === "ready") break;
    assert.equal(result.status, "waiting");
    assert.ok(historyVisits < 65);
  }
  assert.equal(historicalChecks, 980);
  assert.equal(bodyReads-initialReads, 238 + 2*31, "a historical prefix was opened repeatedly");
  assert.deepEqual((await projections.readCurrent(historyRoot))?.terminalAuthorityLeafHandles, [ns]);
  for (const ref of histories) assert.deepEqual((await projections.readCurrent(ref))?.terminalAuthorityLeafHandles, [ns]);
  process.stdout.write(`cold authority current=238 retired=31 checks=${historicalChecks} visits=${historyVisits} body_reads=${bodyReads-initialReads} selects=${selectCount-initialSelects}\n`);

  const scratch = await publish("scratch", [refs[298]!]);
  const scratchClaim = await lease(scratch);
  const assertDelayed = (result: Awaited<ReturnType<DurableRecordSemanticReadiness["ensureAuthority"]>>) => {
    assert.equal(result.status, "waiting");
    assert.equal(typeof result.retryAt, "number");
  };
  assertDelayed(await readiness().ensureAuthority({...scratchClaim, leaseToken:randomUUID()}));
  await handle.transaction(async tx => {
    await tx.query("SELECT record_id FROM reflection_record_semantic_work WHERE record_id=$1 FOR UPDATE", [scratch]);
    assertDelayed(await readiness().ensureAuthority(scratchClaim));
  }, { isolationLevel: "read committed" });
  const count = async () => Number((await handle.query("SELECT count(*)::int n FROM reflection_record_cold_proof_cells WHERE root_record_id=$1", [scratch]))[0]!['n']);
  assert.equal(await count(), 0);
  assert.deepEqual(await readiness().ensureAuthority(scratchClaim), { status: "waiting", retryAt: "after_checkpoint" });
  const original = await count();
  assert.ok(original > 10);
  await handle.query("UPDATE reflection_record_cold_proof_cells SET expires_at=now()-interval '1 day' WHERE root_record_id=$1 AND cell_key<>'manifest'", [scratch]);
  const store = new PostgresColdAuthorityProof({handle, key, selection, commitments,
    sourceFingerprints:{memory:()=>assert.fail(),profileSoul:()=>assert.fail()}});
  await store.sweepExpired(4);
  assert.equal(await count(), original, "a live manifest protects old untouched observations");
  await handle.query("UPDATE reflection_record_cold_proof_cells SET expires_at=now()-interval '1 day' WHERE root_record_id=$1 AND cell_key='manifest'",[scratch]);
  await store.sweepExpired(4);
  assert.equal(await count(), original-4, "idle GC must respect the page size");
  assert.equal((await readiness().ensureAuthority(scratchClaim)).status, "waiting");
  await handle.query("UPDATE reflection_record_cold_proof_cells SET sealed_value=set_byte(sealed_value,15,get_byte(sealed_value,15)#1) WHERE root_record_id=$1 AND cell_key='manifest'",[scratch]);
  assertDelayed(await readiness().ensureAuthority(scratchClaim));
  assert.equal(await count(), 0);
  assert.equal(await projections.readCurrent(scratch), null);

  // Replay an older *validly sealed* cursor in the same generation and
  // epoch. Even an untouched dormant cell is part of the signed inventory.
  const replay = await publish("replay", [refs[298]!]);
  const replayClaim = await lease(replay);
  const cursor = async () => (await handle.query<{cell_key:string; sealed_value:Uint8Array}>(
    "SELECT cell_key,sealed_value FROM reflection_record_cold_proof_cells WHERE root_record_id=$1 AND kind='state' AND cell_key<>'manifest'", [replay]))[0];
  assert.equal((await readiness().ensureAuthority(replayClaim)).status,"waiting");
  const first = await cursor();
  assert.ok(first);
  assert.equal((await readiness().ensureAuthority(replayClaim)).status,"waiting");
  const newer = await cursor();
  assert.ok(newer);
  assert.notDeepEqual(first.sealed_value, newer.sealed_value);
  await handle.query("UPDATE reflection_record_cold_proof_cells SET sealed_value=$1 WHERE root_record_id=$2 AND kind='state' AND cell_key=$3",
    [first.sealed_value,replay,first.cell_key]);
  let cleared = false;
  for (let i=0;i<16;i++) {
    assert.notEqual((await readiness().ensureAuthority(replayClaim)).status,"ready");
    if (!await cursor()) { cleared = true; break; }
  }
  assert.ok(cleared);
  assert.equal(await projections.readCurrent(replay), null);

  // The contested root is immediately skipped while an independent small
  // root reaches its current projection. Both transactions use the product role.
  const healthy = await publish("healthy", []);
  const healthyClaim = await lease(healthy);
  const locked = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();
  const blocker = handle.transaction(async tx => {
    await tx.query("SELECT record_id FROM reflection_record_semantic_work WHERE record_id=$1 FOR UPDATE",[scratch]);
    locked.resolve();
    await unlock.promise;
  }, { isolationLevel: "read committed" });
  try {
    await locked.promise;
    assert.equal((await readiness().ensureAuthority(scratchClaim)).status,"waiting");
    const initialReads = bodyReads;
    const initialSelects = selectCount;
    assert.equal((await readiness().ensureAuthority(healthyClaim)).status,"ready");
    assert.equal(bodyReads-initialReads,1);
    process.stdout.write(`cold authority records=1 visits=1 body_reads=1 selects=${selectCount-initialSelects}\n`);
  } finally {
    unlock.resolve();
    await blocker;
  }

  // Exercise a stricter live policy entirely inside a rolled-back fixture
  // transaction. The worker must reject it before opening even one payload.
  const rollback = new Error("end policy fixture");
  let refused = false;
  try {
    await handle.transaction(async tx => {
      await tx.query("UPDATE encryption_transition_policy SET mode='shadow_encryption', shadow_behavior='strict', shadow_encryption_started_at=now(), revision=revision+1 WHERE id='server'");
      const snapshot = await verifyRecordProductPostgresHandle({query:tx.query.bind(tx),transaction: callback => callback(tx)});
      const denied = new PostgresColdAuthorityProof({handle:snapshot, key, selection, commitments,
        sourceFingerprints:{memory:()=>assert.fail(),profileSoul:()=>assert.fail()}});
      assert.equal(await denied.run(scratchClaim, () => assert.fail("strict mode opened an ordinary proof")), "unavailable");
      refused = true;
      throw rollback;
    }, {isolationLevel:"serializable"});
  } catch (error) { if (error !== rollback) throw error; }
  assert.ok(refused);

  const accessRace = await publish("access-race", [refs[298]!], true);
  const accessClaim = await lease(accessRace);
  assert.equal((await readiness().ensureAuthority(accessClaim)).status, "waiting");
  await handle.query("UPDATE server_admission SET admitted=false WHERE user_id=(SELECT owner_id FROM actors WHERE id=$1)", [humanActorId]);
  for (let i=0; i<16; i++) {
    const result = await readiness().ensureAuthority(accessClaim);
    assert.notEqual(result.status, "ready");
    if (result.status === "unavailable") break;
  }
  assert.equal(await projections.readCurrent(accessRace), null);
  await handle.query("UPDATE server_admission SET admitted=true WHERE user_id=(SELECT owner_id FROM actors WHERE id=$1)", [humanActorId]);

  const root = await publish("race", [refs[298]!]);
  const claim = await lease(root);
  assert.equal((await readiness().ensureAuthority(claim)).status, "waiting");
  // An in-place replacement or blocked descendant invalidates a prior sealed open.
  await handle.query("UPDATE reflection_records SET disposition='blocked' WHERE record_id=$1", [refs[298]!]);
  let result;
  for (let i=0; i<16; i++) {
    result = await readiness().ensureAuthority(claim);
    assert.notEqual(result.status, "ready");
    if (result.status === "unavailable") break;
  }
  assert.equal(result?.status, "unavailable");
  assert.equal(await projections.readCurrent(root), null);

  // Only the nested Record names this message. Its session owner is absent
  // from the Room roster, and neither rollup changes when the source changes.
  const compact = async (through: number, deps: DurableModelExposureDependency[]) => {
    const id = randomUUID();
    const content = "synthetic cold proof history";
    await handle.query(`INSERT INTO room_event_rollups(id,room_id,through_event_sequence,content,
      model_exposure_dependencies,source_event_count,model_id,compactor_version)
      VALUES($1,$2,$3,$4,$5::text::jsonb,1,'test','cold')`, [id, accessRoomId, through, content, JSON.stringify(deps)]);
    return {
      kind: "source", sourceKind: "journal_rollup", logicalSourceRef: "journal-rollup:" + id,
      terminalAuthorityLeafHandle: ns, observedRevision: `through:${through}:version:cold`,
      observedContentFingerprint: stenographerJournalRollupObservationFingerprint({
        rollupId: id, throughEventSequence: through, content, compactorVersion: "cold", modelExposureDependencies: deps,
      }),
    } as const;
  };
  const hidden = await publish("hidden-record", []);
  const inner = await compact(1, [{ kind: "record", recordRef: hidden, observedProcessingGeneration: 1, terminalAuthorityLeafHandles: [ns] }]);
  const outer = await compact(2, [inner]);
  const rollupClaim = async (name: string, rollup = outer) => lease(await publish("rollup-" + name, [rollup]));
  const healthyRollup = await rollupClaim("healthy");
  assert.equal((await finish(healthyRollup)).status, "ready");
  assert.equal(await projections.readCurrent(hidden), null);
  const pendingRollup = async (name: string, rollup = outer) => {
    const owner = await rollupClaim(name, rollup);
    const advance = (ready: boolean) => store.run(owner, cells => advanceColdAuthorityProof(owner.recordRef, cells,
      { materialize: () => Promise.resolve(ready ? access : null) }, 256));
    assert.equal(await advance(false), "waiting");
    return { owner, install: () => advance(true) };
  };
  const disabled = await pendingRollup("disabled");
  const disabledFresh = await rollupClaim("disabled-fresh");
  await handle.query("UPDATE users SET disabled_at=now() WHERE id=$1", [sourceOwnerId]);
  try {
    await assert.rejects(disabled.install, DurableSleepSourceOwnerDisabledError);
    await assert.rejects(() => finish(disabledFresh), DurableSleepSourceOwnerDisabledError);
    assert.equal(await projections.readCurrent(disabled.owner.recordRef), null);
    assert.equal(await projections.readCurrent(disabledFresh.recordRef), null);
  } finally {
    await handle.query("UPDATE users SET disabled_at=NULL WHERE id=$1", [sourceOwnerId]);
  }
  const isolated = await publish("blocked-rollup-child", []);
  const blocked = await pendingRollup("blocked", await compact(3, [
    { kind: "record", recordRef: isolated, observedProcessingGeneration: 1, terminalAuthorityLeafHandles: [ns] },
  ]));
  await handle.query("INSERT INTO reflection_record_authority_blocks(block_id,record_id,disposition) VALUES($1,$2,'blocked')",
    [randomUUID(), isolated]);
  assert.equal(await blocked.install(), "changed");
  assert.equal((await finish(blocked.owner)).status, "unavailable");
  assert.equal(await projections.readCurrent(blocked.owner.recordRef), null);
  const edited = await pendingRollup("edited");
  const sourceRace = await publish("source-race", [refs[253]!], true);
  const sourceClaim = await lease(sourceRace);
  assert.equal((await readiness().ensureAuthority(sourceClaim)).status, "waiting");
  await handle.query("UPDATE session_messages SET content='updated synthetic input',edit_revision=edit_revision+1 WHERE id=$1", [messageId]);
  assert.equal(await edited.install(), "changed");
  assert.equal((await finish(edited.owner)).status, "unavailable");
  assert.equal(await projections.readCurrent(edited.owner.recordRef), null);
  for (let i=0; i<16; i++) {
    result = await readiness().ensureAuthority(sourceClaim);
    assert.notEqual(result.status, "ready");
    if (result.status === "unavailable") break;
  }
  assert.equal(result?.status, "unavailable");
  assert.equal(await projections.readCurrent(sourceRace), null);
  const changedRoot = await lease(await publish("cached-observation-changed-source", [shared]));
  assert.equal((await finish(changedRoot)).status, "unavailable");
  assert.equal(await projections.readCurrent(changedRoot.recordRef), null);
  const staleHistory = await publish("previously-current-history", [retired]);
  const staleClaim = await lease(staleHistory);
  assert.equal((await readiness().ensureAuthority(staleClaim)).status,"unavailable");
  assert.equal(await projections.readCurrent(staleHistory),null);
  await assertJournalMessageGuards(handle, accessRoomId, ns, messageId);
}
