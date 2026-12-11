import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import type { DurableRecordEnvelope, DurableSleepClaim } from "@nautilo/reflection/durable";
import {
  createHmacAuthorityProjectionCheckpointPort, ExactGroundedDependencyLossResolver, PostgresAuthorityProjectionStore, PostgresColdAuthorityProof,
  PostgresCurrentRecordPublicationBinding,
  ProjectedAuthorityEligibility, stenographerMessageObservationFingerprint, type RecordProductPostgresHandle, type RecordRepositoryPort,
} from "../src/server";
import { buildStenographerRecordPublication } from "../src/server/stenographer-record-publication";

export async function assertJournalProof(handle: RecordProductPostgresHandle, repository: RecordRepositoryPort) {
  const origin = randomUUID();
  const leaf = randomUUID();
  const session = randomUUID();
  const accessRoom = randomUUID();
  const accessLeaf = randomUUID();
  const batch = randomUUID();
  const [user] = await handle.query<{ id: string }>(
    "INSERT INTO users(name,email,handle) VALUES('Proof test',$1,$2) RETURNING id",
    [origin + "@integration.test", "test_" + origin.replaceAll("-", "").slice(0, 20)]);
  const [actor] = await handle.query<{ id: string }>(
    "INSERT INTO actors(owner_id,display_name,kind) VALUES($1,'Proof test','user') RETURNING id", [user!.id]);
  await handle.query("INSERT INTO server_admission(user_id,admitted) VALUES($1,true) ON CONFLICT(user_id) DO UPDATE SET admitted=true", [user!.id]);
  const humans = [actor!.id];
  for (const [id, ns, kind] of [[origin, leaf, "private"], [accessRoom, accessLeaf, "access"]] as const) {
    await handle.query("INSERT INTO namespaces(id,scope,label) VALUES ($1,'integration',$2)", [ns, "proof-" + ns]);
    await handle.query(`INSERT INTO rooms(id,owner_id,type,label,graph_thread_id,namespace_id,human_actor_ids,kind)
      VALUES($1,$2,'shared',$3,$3,$4,$5::uuid[],$6)`, [id, user!.id, "proof-" + id, ns, humans, kind]);
    await handle.query("INSERT INTO room_members(room_id,actor_id) VALUES ($1,$2)", [id, actor!.id]);
  }
  await handle.query("INSERT INTO sessions(id,thread_id,owner_id,room_id,message_count) VALUES($1,$2,$3,$4,2)",
    [session, "proof-" + session, user!.id, origin]);
  const messages = await handle.query<{id: number}>(`INSERT INTO session_messages(session_id,role,content,fingerprint,human_turn_id)
    VALUES ($1,'user','first',$2,$2),($1,'user','other',$3,$3) RETURNING id`, [session, randomUUID(), randomUUID()]);
  await handle.query(`INSERT INTO room_journal_batches(id,room_id,from_message_id_exclusive,through_message_id_inclusive,
    extractor_version,status,attempt_count,started_at,lane,observation_publication_version)
    VALUES($1,$2,0,$3,'proof-test','running',1,now(),'live',1)`, [batch, origin, messages[1]!.id]);
  let ordinal = 0;
  const publish = async (children: DurableRecordEnvelope[], first = false, retire?: DurableRecordEnvelope) => {
    const messageId = messages[first ? 0 : 1]!.id;
    const id = randomUUID();
    const publication = buildStenographerRecordPublication({
      eventId: id, roomId: origin, namespaceId: leaf, kind: "decision", statement: "Synthetic observation " + ordinal,
      sources: [{ messageId, editRevision: 0, observedContentFingerprint: stenographerMessageObservationFingerprint({
        messageId, editRevision: 0, content: first ? "first" : "other",
      }) }], sourceBatchId: batch, batchLocalOrdinal: ordinal++, extractorVersion: "proof-test", rebuildGeneration: 0,
      transition: retire ? { operation: "supersede", predecessorEventId: retire.recordRef } : { operation: "append" },
      publicationBindingRef: `journal:namespace:${leaf}:ordinary:v1`,
      modelExposureDependencies: children.map(child => ({ kind: "record", recordRef: child.recordRef,
        observedProcessingGeneration: child.processingGeneration, terminalAuthorityLeafHandles: [leaf] })),
    });
    assert.equal((await repository.publish(publication)).status, "published");
    await handle.transaction(async tx => {
      await tx.query("SELECT set_config('nautilo.stenographer_writer_version','2',true)");
      if (retire) await tx.query("UPDATE room_events SET status='superseded' WHERE record_id=$1", [retire.recordRef]);
      await tx.query(`INSERT INTO room_events(id,room_id,sequence,kind,status,source_message_ids,source_batch_id,
        batch_local_ordinal,extractor_version,projection_kind,record_id,native_attached_at)
        VALUES($1,$2,$3,'decision','active',$4::int[],$5,$6,'proof-test','native',$1::uuid::text,now())`,
      [id, origin, ordinal, [messageId], batch, ordinal - 1]);
    }, { isolationLevel: "serializable" });
    return publication.record;
  };
  const claim = async (record: DurableRecordEnvelope): Promise<DurableSleepClaim> => {
    const leaseToken = randomUUID();
    await handle.query(`INSERT INTO reflection_record_semantic_work(record_id,generation,completed_generation,
      change_reason,stage,state,claim_generation,attempt_count,lease_token,lease_expires_at,created_at,updated_at,due_since)
      VALUES($1,8,7,'dependency_lost','organization','claimed',8,1,$2,now()+interval '10 minutes',now(),now(),now())`,
    [record.recordRef, leaseToken]);
    return { recordRef: record.recordRef, logicalObjectRef: record.recordRef, generation: 8,
      stage: "organization", changeReason: "dependency_lost", leaseToken };
  };
  const key = randomBytes(32);
  const commitments = createHmacAuthorityProjectionCheckpointPort(key);
  const selection = { selectedRepresentation: "ordinary", migrationGeneration: 1 } as const;
  const authority = new PostgresAuthorityProjectionStore(handle, selection);
  const invocation = { humanRefs: humans, includesPublicBoundary: false };
  const proofs = () => new PostgresColdAuthorityProof({ handle, key, commitments, selection,
    sourceFingerprints: { memory: () => assert.fail(), profileSoul: () => assert.fail() } });
  const running = proofs();
  const a = await publish([], true);
  assert.equal(await authority.installInitialClosure({ recordRef: a.recordRef, closureGeneration: 1, terminalAuthorityLeafHandles: [leaf] }), "installed");
  assert.equal(await authority.applyProjectionCas({ recordRef: a.recordRef, expectedProjectionGeneration: 1,
    sourceChangeGeneration: 1, terminalAuthorityLeafHandles: [leaf], audienceSetCommitment: commitments.commitSet([invocation]),
    alternatives: [{ accessNamespaceId: accessLeaf, includesPublicBoundary: false,
      alternativeCommitment: commitments.commitAlternative(invocation) }] }), "applied");
  const b = await publish([a]);
  const c = await publish([a]);
  const d = await publish([b, c], false, b);
  const request = (record: DurableRecordEnvelope) => ({ record, invocation, room: origin });
  const owner = await claim(d);
  assert.equal(await running.verifyJournal({ ...owner, leaseToken: randomUUID() }, request(d)), "waiting");
  assert.equal(await authority.readCurrent(b.recordRef), null);
  const bindings = new PostgresCurrentRecordPublicationBinding(handle, selection);
  assert.deepEqual((await bindings.read(d.recordRef))?.currentAccessBindingRefs, [`journal:namespace:${leaf}:ordinary:v1`]);
  assert.equal(await running.verifyJournal(owner, request(d)), "progress",
    "settlement under the original Room binding would consume a failed attempt");
  assert.deepEqual((await bindings.read(d.recordRef))?.currentAccessBindingRefs, [`journal:namespace:${accessLeaf}:ordinary:v1`]);
  assert.equal(await running.verifyJournal(owner, request(d)), "verified");
  for (const record of [b,c,d]) assert.equal((await authority.readCurrent(record.recordRef))?.processingState, "current");
  assert.equal(running.journalDiagnostics().edges, 4);
  const e = await publish([d, c]);
  const next = await claim(e);
  assert.equal(await running.verifyJournal(next, request(e)), "progress");
  assert.equal(await running.verifyJournal(next, request(e)), "verified");
  assert.equal(running.journalDiagnostics().edges, 6, "warm proof reopened grandchildren");
  assert.equal(await proofs().verifyJournal(next, request(e)), "verified", "restart required process memory");
  await handle.query("UPDATE session_messages SET content='edited',edit_revision=edit_revision+1 WHERE id=$1", [messages[0]!.id]);
  // The projected owner and all direct Records still have current access.
  // Neither a warm graph nor a fresh worker may settle it from that alone.
  const eligibility = new ProjectedAuthorityEligibility({
    projections: authority,
    accessAudiences: {
      readExactSet(ids) {
        assert.deepEqual(ids, [accessLeaf]);
        return Promise.resolve({ status: "available", audiences: [humans] });
      },
      resolveOrCreateExact() { return assert.fail("unexpected new audience"); },
    },
  });
  const assertInvalidAncestry = async () => {
    for (const record of [e, d, c]) {
      assert.equal((await eligibility.check({ recordRef: record.recordRef, invocationAudience: invocation })).status, "eligible");
    }
    for (const worker of [running, proofs()]) {
      const resolver = new ExactGroundedDependencyLossResolver({
        repository,
        eligibility,
        source: { readExact() { return Promise.resolve({ status: "verified", kind: "message" }); } },
        replacementAuthority: {
          async verifyJournal() {
            const result = await worker.verifyJournal(next, request(e));
            assert.equal(result, "invalid");
            return result;
          },
          ensureCurrentAuthority() { return assert.fail("unexpected replacement"); },
        },
        invalidation: { admit() { return assert.fail("owner message is unchanged"); } },
        statements: { rewrite() { return assert.fail("unexpected model dispatch"); } },
      });
      const binding = `journal:namespace:${accessLeaf}:ordinary:v1`;
      assert.deepEqual(await resolver.resolve({
        claim: next, record: e, maxVisitedRecords: 256, binding: {
          roomAnchorRef: origin, invocationAudience: invocation, readBindingRef: binding, searchBindingRef: binding,
          publicationBindingRef: `journal:namespace:${leaf}:ordinary:v1`,
        },
      }), { status: "journal_repair_required" });
    }
  };
  await assertInvalidAncestry();
  const f = await publish([e]);
  const last = await claim(f);
  assert.equal(await running.verifyJournal(last, request(f)), "invalid", "changed grandparent message retained authority");
  assert.equal(await authority.readCurrent(f.recordRef), null);
  await handle.query("DELETE FROM session_messages WHERE id=$1", [messages[0]!.id]);
  await assertInvalidAncestry();
  assert.equal(await running.verifyJournal(last, request(f)), "invalid");
  assert.equal(await authority.readCurrent(f.recordRef), null);
  await handle.query("UPDATE rooms SET human_actor_ids='{}' WHERE id=$1", [origin]);
  assert.equal(await authority.canDisclose(new Map([[d.recordRef, 2]])), false);
  assert.equal(await running.verifyJournal(next, request(e)), "fallback");
  process.stdout.write("Native Journal diamond, historical input, takeover, restart, edit, delete and cutoff: PASS\n");
}
