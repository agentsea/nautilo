import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import {
  actors, createDirectDb, ensureDatabase, eq, namespaces, readOrdinaryJournalStampWith,
  reflectionAuthorityCutoffs, roomJournalState, roomMembers, rooms, sessions, sessionMessages,
  ROOM_JOURNAL_EXTRACTOR_VERSION, requestRoomJournalRebuildInTx, users,
} from "@nautilo/db";
import { bootstrapTestDbInstance } from "../../src/testing/instance-guard";

test("Journal evidence follows committed changes, survives appends and is scoped to the affected Room", async () => {
  bootstrapTestDbInstance();
  await ensureDatabase();
  const writer = createDirectDb(1);
  const reader = createDirectDb(1);
  const user = randomUUID();
  const human = randomUUID();
  const room = randomUUID();
  const leaf = randomUUID();
  const session = randomUUID();
  const other = randomUUID();
  const otherLeaf = randomUUID();
  const rollback = new Error("rollback intentional");
  const stamp = (id = room) => readOrdinaryJournalStampWith(reader, id);
  try {
    await writer.transaction(async tx => {
      await tx.insert(users).values({ id: user, name: "Journal revision fixture" });
      await tx.insert(actors).values({ id: human, ownerId: user, displayName: "Human", kind: "user" });
      for (const [id, namespaceId] of [[room, leaf], [other, otherLeaf]] as const) {
        await tx.insert(namespaces).values({ id: namespaceId, scope: "room", label: id });
        await tx.insert(rooms).values({ id, namespaceId, label: id, graphThreadId: id,
          ownerId: user, kind: "private", type: "private", humanActorIds: [human] });
        await tx.insert(roomMembers).values({ roomId: id, actorId: human });
        await tx.insert(roomJournalState).values({ roomId: id, extractorVersion: ROOM_JOURNAL_EXTRACTOR_VERSION });
      }
      await tx.insert(sessions).values({ id: session, ownerId: user, roomId: room, threadId: room });
    });
    const first = await stamp();
    const unrelated = await stamp(other);
    expect(first).toBeString();
    expect(unrelated).toBeString();
    const [message] = await writer.insert(sessionMessages).values({
      sessionId: session, role: "user", content: "a normal append",
    }).returning({ id: sessionMessages.id });
    expect(await stamp()).toBe(first);
    const batch = await writer.insert(sessionMessages).values([
      { sessionId: session, role: "user", content: "batch one" },
      { sessionId: session, role: "assistant", content: "batch two" },
    ]).returning({ id: sessionMessages.id });
    expect(batch).toHaveLength(2);
    expect(await stamp()).toBe(first);
    // A consumed prefix is distinct from an unspent first-extraction claim.
    await writer.update(roomJournalState).set({ lastProcessedMessageId: batch[1]!.id })
      .where(eq(roomJournalState.roomId, room));
    // A real open transaction and a separate reader provide the commit barrier.
    await Promise.resolve(expect(writer.transaction(async tx => {
      await tx.delete(sessionMessages).where(eq(sessionMessages.id, message!.id));
      expect(await readOrdinaryJournalStampWith(tx, room)).toBeNull();
      expect(await stamp()).toBe(first);
      throw rollback;
    })).rejects.toBe(rollback));
    expect(await stamp()).toBe(first);

    await writer.transaction(async tx => {
      await tx.update(sessionMessages).set({ content: "edited", editRevision: 1 })
        .where(eq(sessionMessages.id, message!.id));
      await requestRoomJournalRebuildInTx(tx, room, new Date());
      expect(await stamp()).toBe(first);
    });
    const state = () => reader.select({ generation: roomJournalState.rebuildGeneration })
      .from(roomJournalState).where(eq(roomJournalState.roomId, room));
    expect(await state()).toEqual([{ generation: 1 }]);
    expect(await stamp()).toBeNull();
    expect(await stamp(other)).toBe(unrelated);
    const complete = async () => {
      await writer.update(roomJournalState).set({ rebuildRequestedAt: null }).where(eq(roomJournalState.roomId, room));
      expect(await stamp()).toBeString();
      expect(await stamp()).not.toBe(first);
    };
    await complete();
    await writer.insert(sessionMessages).values({
      sessionId: session, role: "user", content: "historical insertion", createdAt: new Date(0),
    });
    expect(await stamp()).toBeNull();
    await complete();
    await writer.delete(sessionMessages).where(eq(sessionMessages.id, message!.id));
    expect(await stamp()).toBeNull();
    expect(await state()).toEqual([{ generation: 3 }]);
    await complete();

    const beforeArchive = await stamp();
    await writer.update(rooms).set({ archivedAt: new Date() }).where(eq(rooms.id, room));
    expect(await stamp()).toBeNull();
    await writer.update(rooms).set({ archivedAt: null }).where(eq(rooms.id, room));
    expect(await stamp()).toBeString();
    expect(await stamp()).not.toBe(beforeArchive);
    expect(await stamp(other)).toBe(unrelated);

    // Check an expiry that arrives without a subsequent writer or worker.
    await writer.update(reflectionAuthorityCutoffs).set({ nextBoundaryAt: new Date(Date.now() + 500) })
      .where(eq(reflectionAuthorityCutoffs.terminalLeafHandle, leaf));
    expect(await stamp()).toBeString();
    await Bun.sleep(550);
    expect(await stamp()).toBeNull();
    expect(await stamp(other)).toBe(unrelated);
    await writer.update(sessions).set({ roomId: other }).where(eq(sessions.id, session));
    expect(await stamp(other)).toBeNull();
    expect(await state()).toEqual([{ generation: 4 }]);
  } finally {
    try {
      await writer.transaction(async tx => {
        await tx.delete(sessionMessages).where(eq(sessionMessages.sessionId, session));
        await tx.delete(sessions).where(eq(sessions.id, session));
        for (const id of [room, other]) await tx.delete(rooms).where(eq(rooms.id, id));
        for (const id of [leaf, otherLeaf]) await tx.delete(namespaces).where(eq(namespaces.id, id));
        await tx.delete(actors).where(eq(actors.id, human));
        await tx.delete(users).where(eq(users.id, user));
      });
    } finally {
      await Promise.all([writer.end(), reader.end()]);
    }
  }
});
