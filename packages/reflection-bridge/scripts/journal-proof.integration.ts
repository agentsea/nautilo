import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import type { DurableModelExposureDependency, DurableRecordEnvelope, DurableSleepClaim } from "@nautilo/reflection/durable";
import {
  createHmacAuthorityProjectionCheckpointPort, ExactGroundedDependencyLossResolver, PostgresAuthorityProjectionStore, PostgresColdAuthorityProof,
  PostgresCurrentRecordPublicationBinding,
  ProjectedAuthorityEligibility, stenographerMessageObservationFingerprint, type RecordProductPostgresHandle, type RecordRepositoryPort,
} from "../src/server";
import { stenographerJournalEventObservationFingerprint, stenographerJournalRollupObservationFingerprint } from "../src/server/postgres-ordinary-stenographer-publisher";
import { assertAuthorityAttachments, AttachmentAuthorityUnavailable } from "../src/server/postgres-authority-attachments";
import { encodeDurableRecordEnvelope } from "../src/server/record-mapping";
import { buildStenographerRecordPublication } from "../src/server/stenographer-record-publication";

export async function assertJournalProof(handle: RecordProductPostgresHandle, repository: RecordRepositoryPort, kind: "private" | "group" = "private", legacy = false) {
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
  for (const [id, ns, roomKind] of [[origin, leaf, kind], [accessRoom, accessLeaf, "access"]] as const) {
    await handle.query("INSERT INTO namespaces(id,scope,label) VALUES ($1,'integration',$2)", [ns, "proof-" + ns]);
    await handle.query(`INSERT INTO rooms(id,owner_id,type,label,graph_thread_id,namespace_id,human_actor_ids,kind)
      VALUES($1,$2,'shared',$3,$3,$4,$5::uuid[],$6)`, [id, user!.id, "proof-" + id, ns, humans, roomKind]);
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
  const publish = async (children: DurableRecordEnvelope[], first = false, retire?: DurableRecordEnvelope,
    extra: readonly DurableModelExposureDependency[] = []) => {
    const messageId = messages[first ? 0 : 1]!.id;
    const id = randomUUID();
    const publication = buildStenographerRecordPublication({
      eventId: id, roomId: origin, namespaceId: leaf, kind: "decision", statement: "Synthetic observation " + ordinal,
      sources: [{ messageId, editRevision: 0, observedContentFingerprint: stenographerMessageObservationFingerprint({
        messageId, editRevision: 0, content: first ? "first" : "other",
      }) }], sourceBatchId: batch, batchLocalOrdinal: ordinal++, extractorVersion: "proof-test", rebuildGeneration: 0,
      transition: retire ? { operation: "supersede", predecessorEventId: retire.recordRef } : { operation: "append" },
      publicationBindingRef: `journal:namespace:${leaf}:ordinary:v1`,
      modelExposureDependencies: [...extra, ...children.map(child => ({ kind: "record" as const, recordRef: child.recordRef,
        observedProcessingGeneration: child.processingGeneration, terminalAuthorityLeafHandles: [leaf] }))],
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
  const project = async ({ recordRef }: DurableRecordEnvelope) => {
    assert.equal(await authority.installInitialClosure({ recordRef, closureGeneration: 1, terminalAuthorityLeafHandles: [leaf] }), "installed");
    assert.equal(await authority.applyProjectionCas({ recordRef, expectedProjectionGeneration: 1,
      sourceChangeGeneration: 1, terminalAuthorityLeafHandles: [leaf], audienceSetCommitment: commitments.commitSet([invocation]),
      alternatives: [{ accessNamespaceId: accessLeaf, includesPublicBoundary: false,
        alternativeCommitment: commitments.commitAlternative(invocation) }] }), "applied");
  };
  const attachments = async (subject: DurableRecordEnvelope) => {
    const projection = await authority.readCurrent(subject.recordRef);
    return handle.transaction(tx => assertAuthorityAttachments(tx, subject.recordRef, projection!.projectionGeneration, "ordinary"),
      {isolationLevel: "serializable"});
  };
  const denied = (error: unknown) => error instanceof AttachmentAuthorityUnavailable && !error.waitingForDependency;
  const legacyId = randomUUID();
  if (legacy) {
    await handle.query(`INSERT INTO room_events(id,room_id,sequence,kind,status,statement,source_message_ids,source_batch_id,
      batch_local_ordinal,extractor_version,projection_kind)
      VALUES($1,$2,1,'decision','active','earlier decision',$3::int[],$4,0,'proof-test','legacy')`,
      [legacyId, origin, [messages[0]!.id], batch]);
    ordinal++;
  }
  const a = await publish([], true);
  await project(a);
  const compact = async (through: number, deps: DurableModelExposureDependency[]) => {
    const id = randomUUID();
    const content = "synthetic history";
    const version = "test-v1";
    await handle.query(`INSERT INTO room_event_rollups(id,room_id,through_event_sequence,content,
      model_exposure_dependencies,source_event_count,model_id,compactor_version)
      VALUES($1,$2,$3,$4,$5::text::jsonb,1,'test',$6)`, [id, origin, through, content, JSON.stringify(deps), version]);
    return {
      kind: "source", sourceKind: "journal_rollup", logicalSourceRef: "journal-rollup:" + id,
      terminalAuthorityLeafHandle: leaf, observedRevision: "through:" + through + ":version:" + version,
      observedContentFingerprint: stenographerJournalRollupObservationFingerprint({
        rollupId: id, throughEventSequence: through, content, compactorVersion: version, modelExposureDependencies: deps,
      }),
    } as const;
  };
  const firstRollup = await compact(1, [{ kind: "record", recordRef: a.recordRef,
    observedProcessingGeneration: a.processingGeneration, terminalAuthorityLeafHandles: [leaf] }]);
  if (legacy) {
    const earlier = {kind: "source", sourceKind: "journal_event", logicalSourceRef: "journal-event:" + legacyId,
      observedRevision: "sequence:1:status:active", terminalAuthorityLeafHandle: leaf,
      observedContentFingerprint: stenographerJournalEventObservationFingerprint({
        eventId: legacyId, sequence: 1, kind: "decision", statement: "earlier decision", status: "active",
      })} as const;
    const legacyOnly = await compact(2, [earlier]);
    const mixed = await compact(3, [legacyOnly, earlier, {kind: "record", recordRef: a.recordRef,
      observedProcessingGeneration: a.processingGeneration, terminalAuthorityLeafHandles: [leaf]}]);
    const owner = await publish([a], false, undefined, [mixed]);
    await project(owner);
    const work = await claim(owner);
    const input = {record: owner, room: origin, invocation};
    await attachments(owner);
    assert.equal(await running.verifyJournal(work, input), "rollups_verified");
    await handle.query("UPDATE room_events SET statement='edited without a sequence change' WHERE id=$1", [legacyId]);
    await assert.rejects(attachments(owner), denied);
    for (const worker of [running, proofs()]) assert.equal(await worker.verifyJournal(work, input), "invalid");
    await handle.query("DELETE FROM reflection_record_semantic_work WHERE record_id=$1", [owner.recordRef]);
    process.stdout.write("Legacy-only and mixed Journal history, cold and warm edit fences: PASS\n");
    return;
  }
  if (kind === "group") {
    const nested = await publish([], false, undefined, [firstRollup]);
    const consumer = await publish([nested]);
    const current = await claim(consumer);
    const input = { record: consumer, room: origin, invocation };
    assert.equal(await running.verifyJournal(current, input), "fallback");
    const nestedClaim = await claim(nested);
    const nestedInput = { record: nested, room: origin, invocation };
    assert.equal(await running.verifyJournal(nestedClaim, nestedInput), "fallback");
    const second = await compact(2, [firstRollup, { kind: "record", recordRef: nested.recordRef,
      observedProcessingGeneration: nested.processingGeneration, terminalAuthorityLeafHandles: [leaf] }]);
    const mixed = await publish([a], false, undefined, [second]);
    await project(mixed);
    const mixedClaim = await claim(mixed);
    const mixedInput = { record: mixed, room: origin, invocation };
    assert.equal(await running.verifyJournal(mixedClaim, mixedInput), "fallback", "missing transitive projection");
    assert.equal(await authority.readCurrent(nested.recordRef), null);
    // Only the already-projected owner is being repaired. Its supporting
    // history can be proved without installing a group grant for nested.
    await attachments(mixed);
    assert.equal(await authority.readCurrent(nested.recordRef), null);
    await project(nested);
    for (const worker of [running, proofs()]) {
      assert.equal(await worker.verifyJournal(nestedClaim, nestedInput), "rollups_verified");
      assert.equal(await worker.verifyJournal(mixedClaim, mixedInput), "rollups_verified");
      assert.equal(worker.journalDiagnostics().installAttempts, 0);
    }
    await attachments(nested);
    // Compaction retains the preceding rollup. A page boundary is not
    // evidence of damaged history. Recheck the oldest page on every repair.
    let longHistory = firstRollup;
    for (let i = 0; i < 256; ++i) longHistory = await compact(i + 3, [longHistory]);
    const longOwner = await publish([], false, undefined, [longHistory]);
    await project(longOwner);
    await attachments(longOwner);
    await handle.query("INSERT INTO reflection_record_authority_blocks(block_id,record_id,disposition) VALUES($1,$2,'blocked')",
      [randomUUID(), a.recordRef]);
    await assert.rejects(attachments(nested), denied);
    await assert.rejects(attachments(longOwner), denied);
    for (const worker of [running, proofs()]) {
      assert.equal(await worker.verifyJournal(current, input), "invalid");
      assert.equal(await worker.verifyJournal(nestedClaim, nestedInput), "invalid");
      assert.equal(await worker.verifyJournal(mixedClaim, mixedInput), "invalid");
    }
    assert.equal(await authority.readCurrent(consumer.recordRef), null);
    return;
  }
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
  // The same verifier runs when protected repair supplies a decoded payload.
  // b was observed before d retired it. A claim to have observed its *new*
  // generation as live evidence must never establish an audience.
  const protectedStore = new PostgresAuthorityProjectionStore(handle,
    { ...selection, selectedRepresentation: "protected" });
  const dGeneration = (await authority.readCurrent(d.recordRef))!.projectionGeneration;
  const checkHistory = (observed: number) => protectedStore.assertProtectedAttachments(d.recordRef, dGeneration,
    encodeDurableRecordEnvelope({ ...d, semantic: { ...d.semantic,
      modelExposureDependencies: d.semantic.modelExposureDependencies!.map(dep =>
        dep.kind === "record" && dep.recordRef === b.recordRef
          ? { ...dep, observedProcessingGeneration: observed } : dep),
    } }));
  await attachments(d);
  await checkHistory(b.processingGeneration);
  await assert.rejects(checkHistory(b.processingGeneration + 1), denied);
  await assert.rejects(checkHistory(b.processingGeneration + 2), denied);
  const rollback = new Error("undo inconsistent lifecycle fixtures");
  await assert.rejects(handle.transaction(async tx => {
    // A mismatched relation and a missing edge must both fail closed.
    await tx.query("UPDATE reflection_records SET lifecycle='superseded', processing_generation=processing_generation+1 WHERE record_id=$1", [c.recordRef]);
    await assert.rejects(assertAuthorityAttachments(tx, d.recordRef, dGeneration, "ordinary"), denied);
    await tx.query("INSERT INTO reflection_record_successors(predecessor_record_id,successor_record_id,relation) VALUES ($1,$2,'resolves')",
      [c.recordRef, a.recordRef]);
    await assert.rejects(assertAuthorityAttachments(tx, d.recordRef, dGeneration, "ordinary"), denied);
    throw rollback;
  }, { isolationLevel: "serializable" }), (error: unknown) => error === rollback);
  const e = await publish([d, c]);
  const next = await claim(e);
  assert.equal(await running.verifyJournal(next, request(e)), "progress");
  assert.equal(await running.verifyJournal(next, request(e)), "verified");
  assert.equal(running.journalDiagnostics().edges, 6, "warm proof reopened grandchildren");
  assert.equal(await proofs().verifyJournal(next, request(e)), "verified", "restart required process memory");
  const noncanonical = await publish([], false, undefined, [{ ...firstRollup,
    logicalSourceRef: "journal-rollup:AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" }]);
  assert.equal(await running.verifyJournal(await claim(noncanonical), request(noncanonical)), "invalid");
  const secondRollup = await compact(2, [firstRollup, { kind: "record", recordRef: b.recordRef,
    observedProcessingGeneration: b.processingGeneration, terminalAuthorityLeafHandles: [leaf] }]);
  const summarized = await publish([], false, undefined, [secondRollup]);
  const summaryClaim = await claim(summarized);
  assert.equal(await running.verifyJournal(summaryClaim, request(summarized)), "progress");
  assert.equal(await running.verifyJournal(summaryClaim, request(summarized)), "verified");
  assert.equal(await proofs().verifyJournal(summaryClaim, request(summarized)), "verified");
  const mismatched = await publish([e], false, undefined, [{ ...secondRollup, observedRevision: "wrong" }]);
  assert.equal(await running.verifyJournal(await claim(mismatched), request(mismatched)), "invalid");
  assert.equal(await authority.readCurrent(mismatched.recordRef), null);
  assert.equal(await running.verifyJournal(summaryClaim, request(summarized)), "verified");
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
  const assertInvalidAncestry = async (subject = e, activeClaim = next, direct = [d, c]) => {
    for (const record of [subject, ...direct]) {
      assert.equal((await eligibility.check({ recordRef: record.recordRef, invocationAudience: invocation })).status, "eligible");
    }
    for (const worker of [running, proofs()]) {
      const resolver = new ExactGroundedDependencyLossResolver({
        repository,
        eligibility,
        source: { readExact() { return Promise.resolve({ status: "verified", kind: "message" }); } },
        replacementAuthority: {
          async verifyJournal() {
            const result = await worker.verifyJournal(activeClaim, request(subject));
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
        claim: activeClaim, record: subject, maxVisitedRecords: 256, binding: {
          roomAnchorRef: origin, invocationAudience: invocation, readBindingRef: binding, searchBindingRef: binding,
          publicationBindingRef: `journal:namespace:${leaf}:ordinary:v1`,
        },
      }), { status: "journal_repair_required" });
    }
  };
  const indirect = await publish([summarized]);
  const indirectClaim = await claim(indirect);
  assert.equal(await running.verifyJournal(indirectClaim, request(indirect)), "progress");
  const warm = async () => {
    assert.equal(await running.verifyJournal(indirectClaim, request(indirect)), "verified");
  };
  await warm();
  const rollupId = firstRollup.logicalSourceRef.split(":")[1]!;
  await handle.query("UPDATE room_event_rollups SET model_exposure_dependencies='[{}]'::jsonb WHERE id=$1", [rollupId]);
  await assertInvalidAncestry(indirect, indirectClaim, [summarized]);
  const originalInputs = [{ kind: "record", recordRef: a.recordRef,
    observedProcessingGeneration: a.processingGeneration, terminalAuthorityLeafHandles: [leaf] }];
  await handle.query("UPDATE room_event_rollups SET model_exposure_dependencies=$2::text::jsonb WHERE id=$1",
    [rollupId, JSON.stringify(originalInputs)]);
  await warm();
  await handle.query("UPDATE room_event_rollups SET model_exposure_dependencies=jsonb_build_array(repeat('x',300000)) WHERE id=$1", [rollupId]);
  await assertInvalidAncestry(indirect, indirectClaim, [summarized]);
  await handle.query("UPDATE room_event_rollups SET model_exposure_dependencies=$2::text::jsonb WHERE id=$1",
    [rollupId, JSON.stringify(originalInputs)]);
  await warm();
  // The grandchild is permanently blocked even though its direct parent still looks eligible.
  const isolated = await publish([]);
  const blockedRollup = await compact(3, [{ kind: "record", recordRef: isolated.recordRef,
    observedProcessingGeneration: isolated.processingGeneration, terminalAuthorityLeafHandles: [leaf] }]);
  const child = await publish([e], false, undefined, [blockedRollup]);
  const childClaim = await claim(child);
  assert.equal(await running.verifyJournal(childClaim, request(child)), "progress");
  assert.equal(await running.verifyJournal(childClaim, request(child)), "verified");
  const parent = await publish([child]);
  const parentClaim = await claim(parent);
  assert.equal(await running.verifyJournal(parentClaim, request(parent)), "progress");
  assert.equal(await running.verifyJournal(parentClaim, request(parent)), "verified");
  // Cold proof deliberately granted only the owner and its direct Records.
  // A permission-only change must not strand this verified historical input.
  assert.equal(await authority.readCurrent(isolated.recordRef), null);
  await attachments(child);
  await attachments(parent);
  await publish([isolated], false, isolated);
  await attachments(child);
  // A retired grandparent still has authority, but a dirty generation must
  // pause repair without converting the child to source_unavailable.
  await handle.query(`UPDATE reflection_record_authority_projections SET cutoff_processing_state='dirty',dirty_since=now()
    WHERE current AND record_id=$1`, [b.recordRef]);
  await assert.rejects(attachments(child), (error: unknown) =>
    error instanceof AttachmentAuthorityUnavailable && error.waitingForDependency);
  await handle.query(`UPDATE reflection_record_authority_projections SET cutoff_processing_state='current',dirty_since=NULL
    WHERE current AND record_id=$1`, [b.recordRef]);
  await attachments(child);
  assert.equal(await authority.readCurrent(isolated.recordRef), null);
  await handle.query("INSERT INTO reflection_record_authority_blocks(block_id,record_id,disposition) VALUES($1,$2,'blocked')",
    [randomUUID(), isolated.recordRef]);
  await assertInvalidAncestry(parent, parentClaim, [child]);
  await attachments(summarized);
  await assert.rejects(attachments(child), denied);
  await assert.rejects(attachments(parent), denied);
  // A disabled former session owner activates the owner check. No direct
  // message on either parent belongs to them. Only the hidden blocked input
  // distinguishes the two paths through permission-only reconciliation.
  const former = randomUUID();
  const [disabled] = await handle.query<{id: string}>(
    "INSERT INTO users(name,email,handle,disabled_at) VALUES('Former test',$1,$2,now()) RETURNING id",
    [former + "@integration.test", "test_" + former.replaceAll("-", "").slice(0, 20)]);
  await handle.query("INSERT INTO sessions(id,thread_id,owner_id,room_id,message_count) VALUES($1,$2,$3,$4,0)",
    [former, "proof-" + former, disabled!.id, origin]);
  await attachments(summarized);
  await assert.rejects(attachments(child), denied);
  await assert.rejects(attachments(parent), denied);
  await warm();
  await handle.query("UPDATE session_messages SET content='edited',edit_revision=edit_revision+1 WHERE id=$1", [messages[0]!.id]);
  await assert.rejects(attachments(summarized), denied);
  assert.equal(await running.verifyJournal(summaryClaim, request(summarized)), "invalid", "a rollup hid an edited source");
  assert.equal(await proofs().verifyJournal(summaryClaim, request(summarized)), "invalid");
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
  assert.equal(await running.verifyJournal(summaryClaim, request(summarized)), "fallback");
  process.stdout.write("Native Journal diamond, nested rollups, historical input, takeover, restart, edit, delete and cutoff: PASS\n");
}
