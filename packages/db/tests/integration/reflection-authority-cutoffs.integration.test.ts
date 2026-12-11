import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import {
  actors, createDirectDb, ensureDatabase, eq, inArray, memories, memoryNamespaces, namespaces,
  moderationActions, moderationRestrictions, moderationSubjects,
  reflectionAuthorityCutoffs, reflectionRecordAuthorityClosure as closure,
  reflectionRecordAuthorityProjections as projections, reflectionRecordAuthorityReconciliations as receipts,
  reflectionRecordAuthorityAlternatives, reflectionRecordPublications, reflectionRecords,
  roomEvents, roomJournalBatches, roomMembers, rooms, serverAdmission, sql, users,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "../../src/testing/instance-guard";

// All fixture writes, including immutable Reflection rows, roll back together.
test("membership cutoff, overlapping causes, bounded fan-out and rollback without a worker", async () => {
  bootstrapTestDbInstance();
  await ensureDatabase();
  const db = createDirectDb(1);
  const rollback = new Error("rollback fixture");
  const leaf = randomUUID();
  const other = randomUUID();
  const ids = [0, 1, 2, 3].map(i => `authority-${i}-${randomUUID()}`);
  try {
    await Promise.resolve(expect(db.transaction(async tx => {
      const user = randomUUID();
      const human = randomUUID();
      const room = randomUUID();
      await tx.insert(users).values({ id: user, name: "Authority test" });
      await tx.insert(actors).values({ id: human, ownerId: user, displayName: "Human", kind: "user" });
      await tx.insert(namespaces).values({ id: leaf, scope: "room", label: "Test" });
      await tx.insert(rooms).values({
        id: room, ownerId: user, namespaceId: leaf, type: "private", kind: "private",
        label: "Authority", graphThreadId: room, humanActorIds: [human],
      });
      await tx.insert(roomMembers).values({ roomId: room, actorId: human });
      await tx.insert(reflectionRecords).values(ids.map(recordId => ({
        recordId, processingGeneration: 1, lifecycle: "current" as const, structuralHeight: 0, producerPolicyVersion: "v1",
      })));
      await tx.insert(projections).values(ids.map(recordId => ({
        recordId, projectionGeneration: 2, sourceChangeGeneration: 1, processingState: "current" as const, current: true,
      })));
      await tx.insert(closure).values([
        ...ids.slice(0, 3).map(recordId => ({ recordId, closureGeneration: 2, terminalLeafHandle: leaf })),
        { recordId: ids[0]!, closureGeneration: 2, terminalLeafHandle: other },
        { recordId: ids[3]!, closureGeneration: 2, terminalLeafHandle: randomUUID() },
      ]);
      const states = () => tx.select({
        state: projections.processingState,
        fresh: sql<boolean>`public.reflection_authority_is_fresh(${projections.recordId}, ${projections.projectionGeneration})`,
      }).from(projections).where(inArray(projections.recordId, ids)).orderBy(projections.recordId);
      const available = { state: "current", fresh: true } as const;
      const withheld = { state: "dirty", fresh: true } as const;
      await Promise.resolve(expect(tx.transaction(async savepoint => {
        await savepoint.delete(roomMembers).where(eq(roomMembers.roomId, room));
        expect(await states()).toEqual([withheld, withheld, withheld, available]);
        throw rollback;
      })).rejects.toBe(rollback));
      expect(await states()).toEqual(ids.map(() => available));
      expect(await tx.select().from(receipts).where(inArray(receipts.recordId, ids))).toHaveLength(0);

      await Promise.resolve(expect(tx.transaction(async savepoint => {
        const subjectId = randomUUID();
        const operationId = randomUUID();
        const restrictionId = randomUUID();
        const expiresAt = new Date("2099-01-01T00:00:00Z");
        await savepoint.insert(moderationSubjects).values({ id: subjectId, userId: user });
        await savepoint.insert(moderationActions).values({
          operationId, subjectId, roomId: room, action: "ban", restrictionId, requestDigest: "a".repeat(64), expiresAt,
        });
        await savepoint.insert(moderationRestrictions).values({
          id: restrictionId, subjectId, roomId: room, kind: "access", createOperationId: operationId, expiresAt,
        });
        expect(await states()).toEqual([withheld, withheld, withheld, available]);
        const boundary = await savepoint.select({ due: reflectionAuthorityCutoffs.nextBoundaryAt })
          .from(reflectionAuthorityCutoffs).where(eq(reflectionAuthorityCutoffs.terminalLeafHandle, leaf));
        expect(boundary).toEqual([{ due: expiresAt }]);
        throw rollback;
      })).rejects.toBe(rollback));
      expect(await states()).toEqual(ids.map(() => available));

      await Promise.resolve(expect(tx.transaction(async savepoint => {
        const memoryId = randomUUID();
        await savepoint.insert(memories).values({ id: memoryId, content: "Attachment fixture" });
        await savepoint.insert(memoryNamespaces).values({ memoryId, namespaceId: leaf });
        expect(await states()).toEqual(ids.map(() => available));
        await savepoint.delete(memoryNamespaces).where(eq(memoryNamespaces.memoryId, memoryId));
        expect(await states()).toEqual([withheld, withheld, withheld, available]);
        const checks = await savepoint.select({ required: reflectionAuthorityCutoffs.requiresAttachmentCheck })
          .from(reflectionAuthorityCutoffs).where(eq(reflectionAuthorityCutoffs.terminalLeafHandle, leaf));
        expect(checks).toEqual([{ required: true }]);
        // Simulate a denial for one exact detached edge, with an unrelated
        // projection already repaired. A fresh save must preserve that work.
        await savepoint.update(projections).set({
          processingState: "current", dirtySince: null,
        }).where(eq(projections.recordId, ids[1]!));
        await savepoint.update(projections).set({
          processingState: "unavailable", unavailableReason: "source_unavailable", dirtySince: null,
          missingAttachmentKey: sql`sha256(uuid_send(${memoryId}::uuid) || uuid_send(${leaf}::uuid))`,
        }).where(eq(projections.recordId, ids[0]!));
        // As in a newly installed closure, separate this check from the
        // earlier detach so same-transaction coalescing no longer applies.
        await savepoint.update(reflectionAuthorityCutoffs).set({changeTransaction: null})
          .where(eq(reflectionAuthorityCutoffs.terminalLeafHandle, leaf));
        const freshId = randomUUID();
        await savepoint.insert(memories).values({ id: freshId, content: "New attachment" });
        await savepoint.insert(memoryNamespaces).values({ memoryId: freshId, namespaceId: leaf });
        expect(await states()).toEqual([{state: "unavailable", fresh: true}, available, withheld, available]);
        await savepoint.insert(memoryNamespaces).values({ memoryId, namespaceId: leaf });
        expect(await states()).toEqual([withheld, withheld, withheld, available]);
        throw rollback;
      })).rejects.toBe(rollback));
      expect(await states()).toEqual(ids.map(() => available));

      // Simulate pre-cutoff rows with no recorded detach history. Run the
      // same migration/restore function inside a rollback-only savepoint.
      await Promise.resolve(expect(tx.transaction(async savepoint => {
        await savepoint.execute(sql`SELECT public.seed_reflection_source_checks()`);
        expect(await states()).toEqual(ids.map(() => withheld));
        const obligations = await savepoint.select({ required: reflectionAuthorityCutoffs.requiresAttachmentCheck })
          .from(reflectionAuthorityCutoffs).where(eq(reflectionAuthorityCutoffs.terminalLeafHandle, leaf));
        expect(obligations).toEqual([{ required: true }]);
        const freshId = randomUUID();
        await savepoint.insert(memories).values({id: freshId, content: "First save after upgrade"});
        await savepoint.insert(memoryNamespaces).values({memoryId: freshId, namespaceId: leaf});
        const queued = await savepoint.select({state: receipts.state, generation: receipts.sourceChangeGeneration})
          .from(receipts).where(inArray(receipts.recordId, ids));
        expect(queued).toEqual(ids.map(() => ({state: "pending", generation: 2})));
        throw rollback;
      })).rejects.toBe(rollback));
      expect(await states()).toEqual(ids.map(() => available));

      await tx.execute(sql`SELECT public.invalidate_reflection_authority(${leaf}, 1, 2)`);
      expect(await states()).toEqual([withheld, { state: "current", fresh: false }, { state: "current", fresh: false }, available]);
      // The unexpanded suffix still has physically current projections. An
      // old process reopening after migration must fail on reads and grants,
      // including with a direct product role that can bypass row security.
      for (const statement of [
        sql`SELECT record_id FROM reflection_record_authority_projections
            WHERE current AND processing_state='current' AND record_id=${ids[1]}`,
        sql`UPDATE reflection_record_authority_projections SET processing_state='current'
            WHERE current AND record_id=${ids[1]}`,
        sql`INSERT INTO reflection_record_authority_projections
            (record_id,projection_generation,source_change_generation,processing_state,current)
            VALUES (${ids[1]},3,2,'current',false)`,
      ]) {
        await Promise.resolve(expect(tx.transaction(savepoint => savepoint.execute(statement)))
          .rejects.toMatchObject({cause: {code: "42703"}}));
      }
      expect(await states()).toEqual([withheld, { state: "current", fresh: false }, { state: "current", fresh: false }, available]);
      await tx.update(receipts).set({
        state: "leased", leaseToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000), attemptCount: 1,
      }).where(eq(receipts.recordId, ids[0]!));
      await tx.execute(sql`SELECT public.invalidate_reflection_authority(${other}, 1, 2)`);
      const changes = await tx.select({ cause: receipts.sourceChangeGeneration, state: receipts.state, lease: receipts.leaseToken })
        .from(receipts).where(eq(receipts.recordId, ids[0]!)).orderBy(receipts.sourceChangeGeneration);
      expect(changes).toEqual([{ cause: 2, state: "quarantined", lease: null }, { cause: 3, state: "pending", lease: null }]);
      await tx.execute(sql`SELECT public.expand_reflection_authority_page(${leaf}, 2)`);
      expect(await states()).toEqual([withheld, withheld, withheld, available]);
      await tx.update(reflectionAuthorityCutoffs).set({ nextBoundaryAt: new Date(0) })
        .where(eq(reflectionAuthorityCutoffs.terminalLeafHandle, leaf));
      expect((await states()).map(row => row.fresh)).toEqual([false, false, false, true]);
      throw rollback;
    })).rejects.toBe(rollback));
    expect(await db.select().from(receipts).where(inArray(receipts.recordId, ids))).toHaveLength(0);
    expect(await db.select().from(reflectionAuthorityCutoffs)
      .where(eq(reflectionAuthorityCutoffs.terminalLeafHandle, leaf))).toHaveLength(0);
  } finally {
    await db.end();
  }
});

test("cutover refuses a connected server without disconnecting its pool", async () => {
  bootstrapTestDbInstance();
  await ensureDatabase();
  const server = createDirectDb(1);
  const migration = createDirectDb(1);
  const [drain] = readFileSync(new URL("../../src/migrations/0431_reflection_cutoff_protocol.sql", import.meta.url), "utf8")
    .split("--> statement-breakpoint");
  try {
    await server.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('application_name', 'nautilo.direct', true)`);
      await Promise.resolve(expect(Promise.resolve(migration.execute(sql.raw(drain!))))
        .rejects.toMatchObject({cause: {code: "55000"}}));
      const [active] = await tx.execute(sql`SELECT current_setting('application_name') AS name`);
      expect(active?.["name"]).toBe("nautilo.direct");
    });
  } finally {
    await Promise.all([server.end(), migration.end()]);
  }
});

test("upgrade and restore queue native Journal leaves missing a human or the public boundary", async () => {
  bootstrapTestDbInstance();
  await ensureDatabase();
  const db = createDirectDb(1);
  const rollback = new Error("rollback Journal fixture");
  try {
    for (const scenario of ["joined", "opened", "matching", "derived"] as const) {
      await Promise.resolve(expect(db.transaction(async tx => {
        const ownerId = randomUUID();
        const human = randomUUID();
        const members = [{ id: human, ownerId }];
        if (scenario === "joined" || scenario === "derived") members.push({ id: randomUUID(), ownerId: randomUUID() });
        await tx.insert(users).values(members.map(member => ({ id: member.ownerId, name: "Journal member" })));
        await tx.insert(actors).values(members.map(member => ({ ...member, displayName: "Human", kind: "user" as const })));
        await tx.insert(serverAdmission).values(members.map(member => ({ userId: member.ownerId, admitted: true })));

        // Install the current membership before the historical projection so
        // no live trigger can repair it on behalf of the upgrade.
        const roomId = randomUUID();
        const leaf = randomUUID();
        const accessNamespaceId = randomUUID();
        for (const room of [
          { id: roomId, namespaceId: leaf, kind: scenario === "opened" ? "open" : "group", humanActorIds: members.map(m => m.id).sort() },
          { id: randomUUID(), namespaceId: accessNamespaceId, kind: "access", humanActorIds: [human] },
        ] as const) {
          await tx.insert(namespaces).values({ id: room.namespaceId, scope: "room", label: "Journal" });
          await tx.insert(rooms).values({
            ...room, humanActorIds: [...room.humanActorIds], ownerId, type: "shared", label: "Journal", graphThreadId: room.id,
          });
          await tx.insert(roomMembers).values(room.humanActorIds.map(actorId => ({ roomId: room.id, actorId })));
        }
        const recordId = randomUUID();
        await tx.insert(reflectionRecords).values({
          recordId, processingGeneration: 1, lifecycle: "current", structuralHeight: scenario === "derived" ? 1 : 0,
          producerPolicyVersion: "v1",
        });
        await tx.insert(projections).values({
          recordId, projectionGeneration: 1, sourceChangeGeneration: 1, processingState: "current", current: true,
        });
        await tx.insert(closure).values({ recordId, closureGeneration: 1, terminalLeafHandle: leaf });
        await tx.insert(reflectionRecordAuthorityAlternatives).values({
          recordId, projectionGeneration: 1, alternativeOrdinal: 0, accessNamespaceId,
          includesPublicBoundary: false, alternativeCommitment: new Uint8Array(32).fill(1),
        });
        if (scenario !== "derived") {
          const batch = randomUUID();
          const now = new Date();
          await tx.insert(roomJournalBatches).values({
            id: batch, roomId, status: "completed", fromMessageIdExclusive: 0, throughMessageIdInclusive: 1,
            extractorVersion: "v1", observationPublicationVersion: 2, completedAt: now,
          });
          await tx.insert(reflectionRecordPublications).values({
            recordId, publicationId: `journal:${batch}:0`, publicationBindingRef: `journal:namespace:${leaf}:ordinary:v1`,
            representation: "ordinary", representationGeneration: 1, state: "complete",
            requestCommitment: new Uint8Array(32).fill(1), productAttachedAt: now, completedAt: now,
            createdAt: now, updatedAt: now,
          });
          await tx.execute(sql`SELECT set_config('nautilo.stenographer_writer_version', '2', true)`);
          await tx.insert(roomEvents).values({
            id: recordId, recordId, roomId, sequence: 1, kind: "fact", status: "active", statement: null,
            sourceMessageIds: [1], sourceBatchId: batch, batchLocalOrdinal: 0, extractorVersion: "v1",
            projectionKind: "native", nativeAttachedAt: now,
          });
        }
        const state = () => tx.select({
          native: sql<boolean>`public.reflection_is_native_journal(${projections.recordId}, 1)`,
          fresh: sql<boolean>`public.reflection_authority_is_fresh(${projections.recordId}, 1)`,
          state: projections.processingState,
        }).from(projections).where(eq(projections.recordId, recordId));
        const initial = { native: scenario !== "derived", fresh: true, state: "current" } as const;
        expect(await state()).toEqual([initial]);
        await tx.execute(sql`SELECT public.seed_reflection_authority_cutoffs()`);
        const stale = scenario === "joined" || scenario === "opened";
        expect(await state()).toEqual([{ ...initial, fresh: !stale }]);
        if (scenario !== "derived") {
          await tx.execute(sql`SELECT public.seed_reflection_source_checks()`);
          await tx.execute(sql`SELECT public.expand_reflection_authority_page(${leaf}, 1)`);
          expect(await state()).toEqual([{ ...initial, state: stale ? "dirty" : "current" }]);
          expect(await tx.select({ state: receipts.state }).from(receipts).where(eq(receipts.recordId, recordId)))
            .toEqual(stale ? [{ state: "pending" }] : []);
        }
        throw rollback;
      })).rejects.toBe(rollback));
    }
  } finally {
    await db.end();
  }
});
