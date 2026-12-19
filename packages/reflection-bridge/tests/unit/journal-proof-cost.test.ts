import { expect, test } from "bun:test";
import { JournalAttachmentCache, verifyJournalAttachments } from "../../src/server/postgres-journal-attachments";
import { PostgresJournalProof } from "../../src/server/postgres-journal-proof";
import { buildStenographerRecordPublication } from "../../src/server/stenographer-record-publication";
import { encodeDurableRecordEnvelope } from "../../src/server/record-mapping";
import { verifyRecordProductPostgresHandle, type RecordProductPostgresRow, type RecordProductPostgresScalar } from "../../src/server/product-postgres";

test("overlapping roots transfer only new Records and compact live guards", async () => {
  const room = crypto.randomUUID();
  const leaf = crypto.randomUUID();
  const access = crypto.randomUUID();
  const human = crypto.randomUUID();
  const ids = Array.from({length: 50}, () => crypto.randomUUID());
  const entries = ids.map((eventId, i) => buildStenographerRecordPublication({
    eventId, roomId: room, namespaceId: leaf, kind: "decision", statement: "history".repeat(16),
    sources: [{messageId: i + 1, editRevision: 0, observedContentFingerprint: "digest-" + i}],
    sourceBatchId: crypto.randomUUID(), batchLocalOrdinal: 0, extractorVersion: "test", rebuildGeneration: 0,
    transition: {operation: "append"}, publicationBindingRef: `journal:namespace:${leaf}:ordinary:v1`,
    modelExposureDependencies: i === 0 ? [] : [
      {kind: "record", recordRef: ids[i - 1]!, observedProcessingGeneration: 1, terminalAuthorityLeafHandles: [leaf]},
    ],
  }).record);
  let bodies = 0;
  let guards = 0;
  let messages = 0;
  let responseBytes = 0;
  let badSource = false;
  let dirty = false;
  const tx = await verifyRecordProductPostgresHandle({
    query<Row extends RecordProductPostgresRow>(sql: string, params?: readonly RecordProductPostgresScalar[]) {
      let rows: RecordProductPostgresRow[];
      if (sql.includes("current_user")) rows = [{current_role: "nautilo", session_role: "nautilo"}];
      else if (sql.includes("wanted(id)")) {
        const refs = params![0] as typeof ids;
        if (params![3]) {
          bodies += refs.length;
          rows = refs.map(id => {
            const index = ids.indexOf(id);
            return {id, stamp: id, kind: "decision", status: "active", sources: [index + 1], extractor: "test",
              generation: 1, lifecycle: "current", producer: "test", access, pending: false,
              body: encodeDurableRecordEnvelope(entries[index]!)};
          });
        } else {
          expect(params![5]).toEqual(refs);
          expect(sql).toContain("count(DISTINCT l.id)");
          expect(sql).toContain("FOR SHARE OF r,h,b,pub,e");
          guards += refs.length;
          rows = [{matched: refs.length, unchanged: true, waiting: dirty && refs.includes(ids[0]!),
            audiences: [access], unprojected: null}];
          responseBytes += JSON.stringify(rows).length;
        }
      } else if (sql.includes("JOIN session_messages")) {
        expect(sql).toContain("FOR SHARE OF m, s, u");
        expect(sql).toContain("FILTER (WHERE matches)");
        const messageIds = params![0] as number[];
        messages += messageIds.length;
        rows = [{matched: messageIds.length - Number(badSource && messageIds.includes(1)), disabled: false}];
        responseBytes += JSON.stringify(rows).length;
      } else if (sql.includes('from "rooms"')) {
        const isAccess = params!.includes(access);
        rows = [{id: room, namespace_id: isAccess ? access : leaf, kind: isAccess ? "access" : "private",
          available: true, human_actor_ids: [human], effective: [human], archived_at: null, namespace_access_revision: 1}];
      } else if (sql.includes('from "users"')) rows = [{id: human}];
      else throw new Error("unexpected query");
      return Promise.resolve(rows as Row[]);
    },
    transaction: () => { throw new Error("unexpected installation"); },
  });
  const proof = new PostgresJournalProof();
  const advance = (i: number) => proof.advance(tx, {record: entries[i]!, room,
    invocation: {humanRefs: [human], includesPublicBoundary: false}},
  {selectedRepresentation: "ordinary", migrationGeneration: 1}, {} as never);
  expect(await advance(48)).toBe("verified");
  expect([bodies, guards, messages]).toEqual([49, 0, 49]);
  responseBytes = 0;
  expect(await advance(49)).toBe("verified");
  expect([bodies, guards, messages]).toEqual([50, 49, 99]);
  expect(responseBytes).toBeLessThan(256);
  badSource = true;
  expect(await advance(49)).toBe("invalid");
  badSource = false;
  const cache = new JournalAttachmentCache();
  const verify = (i: number) => verifyJournalAttachments(tx, ids[i]!, room, leaf, cache);
  bodies = guards = messages = 0;
  expect(await verify(48)).toBe("verified");
  expect(await verify(49)).toBe("verified");
  expect([bodies, guards, messages]).toEqual([50, 49, 99]);
  dirty = true;
  expect(await verify(49)).toBe("waiting");
  expect(bodies).toBe(50);
});
