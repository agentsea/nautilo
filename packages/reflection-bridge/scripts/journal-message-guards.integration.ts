import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import type { RecordProductPostgresHandle, RecordProductPostgresRow, RecordProductPostgresScalar } from "../src/server";
import { stenographerMessageObservationFingerprint } from "../src/server/postgres-ordinary-stenographer-publisher";
import { verifyJournalMessages } from "../src/server/postgres-journal-messages";
import type { ColdSource } from "../src/server/cold-authority-proof";

export async function assertJournalMessageGuards(handle: RecordProductPostgresHandle, room: string,
  leaf: string, fixtureMessage: number) {
  await handle.transaction(async tx => {
    const fixtures = ["", '"\\/\b\f\n\r\t\u0001\u001f', "λ😀\u2028\u2029", "large ".repeat(16384)];
    const sources: ColdSource[] = [];
    for (const [editRevision, content] of fixtures.entries()) {
      const [row] = await tx.query<{id: number}>(`
        INSERT INTO session_messages(session_id,role,content,fingerprint,human_turn_id,edit_revision)
        SELECT session_id,'user',$2,$3,$3,$4 FROM session_messages WHERE id=$1 RETURNING id`,
      [fixtureMessage, content, randomUUID(), editRevision]);
      assert.ok(row);
      sources.push({sourceKind: "message", logicalSourceRef: "message:" + row.id,
        observedRevision: String(editRevision), terminalAuthorityLeafHandle: leaf,
        observedContentFingerprint: stenographerMessageObservationFingerprint({messageId: row.id, editRevision, content})});
    }
    const check = () => verifyJournalMessages({
      async query<Row extends RecordProductPostgresRow>(sql: string, params?: readonly RecordProductPostgresScalar[]) {
        const rows = await tx.query<Row>(sql, params);
        assert.equal(rows.length, 1);
        assert.deepEqual(Object.keys(rows[0]!).sort(), ["disabled", "matched"]);
        assert.ok(Buffer.byteLength(JSON.stringify(rows)) < 128, "returned message bodies to the worker");
        return rows;
      },
    }, sources, room, leaf);
    assert.equal(await check(), true);
    assert.equal(await verifyJournalMessages(tx, sources, randomUUID(), leaf), false);
    const ids = sources.map(source => Number(source.logicalSourceRef.slice("message:".length)));
    await tx.query("UPDATE session_messages SET content='changed without bump' WHERE id=$1", [ids[0]!]);
    assert.equal(await check(), false);
    await tx.query("UPDATE session_messages SET content='' WHERE id=$1", [ids[0]!]);
    assert.equal(await check(), true);
    await tx.query("DELETE FROM session_messages WHERE id=ANY($1::int[])", [ids]);
    assert.equal(await check(), false);
  }, {isolationLevel: "serializable"});
}
