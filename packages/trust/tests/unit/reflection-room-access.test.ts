import { expect, test } from "bun:test";
import { createOfflineDirectDb, type DirectDatabase } from "@nautilo/db";
import { findRoomByNamespaceIdWith, getReflectionRoomWithAccess } from "../../src/queries";

function offlineRoomRead() {
  const offline = createOfflineDirectDb();
  const statements: string[] = [];
  const chain = (query: object): object => new Proxy(query, {
    get(target, property, receiver) {
      if (property === "then") return (resolve: (rows: unknown[]) => unknown) => {
        statements.push((target as { toSQL(): { sql: string } }).toSQL().sql);
        return Promise.resolve([]).then(resolve);
      };
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => chain((value as (...args: unknown[]) => object).apply(target, args));
    },
  });
  const db = { select: (fields: never) => chain(offline.select(fields)) } as Pick<DirectDatabase, "select">;
  return { db, statements };
}

test("reverse namespace resolution cannot select an arbitrary sibling", async () => {
  const { db, statements } = offlineRoomRead();
  expect(await findRoomByNamespaceIdWith(db, "namespace")).toBeNull();
  expect(statements[0]).toContain('"rooms"."parent_room_id" is null');
});

test("permission-only repair verifies actual Humans and the shared top-level Namespace on its supplied handle", async () => {
  const { db, statements } = offlineRoomRead();
  expect(await getReflectionRoomWithAccess("room", db)).toBeNull();
  expect(statements).toHaveLength(1);
  const query = statements[0]!;
  expect(query).toContain('"namespace_source_room"."archived_at" is null');
  expect(query).toContain('membership.room_id = "namespace_source_room"."id"');
  expect(query).toContain("member_user.disabled_at IS NULL");
  expect(query).not.toContain("membership.room_id = sibling.id");
  expect(query).toContain('sibling.parent_room_id IS DISTINCT FROM "namespace_source_room"."id"');
  expect(query).toContain('sibling.namespace_id = "namespace_source_room"."namespace_id"');
});
