import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { htmlCommentsSchema, type HtmlReview } from "@nautilo/types";
import { registerHtmlComments, updateReview } from "../../src/routes/html-comments";
import { validateStateKey } from "../../src/apps/app-tool-target";

const user = { id: randomUUID(), name: "Sam", handle: null, server: null, externalId: null };
const other = { ...user, id: randomUUID(), name: "Lee" };
const create = { kind: "create" as const, body: "Double check", anchor: { quote: "one", before: "", after: " two" } };
const empty = { version: null, threads: [] };

test("authorship, reply edits, thread lifecycle and stale actions", () => {
  const review = updateReview(empty, { version: null, action: create }, user)!;
  const root = review.threads[0]!;
  const thread = root.id;
  expect(root.recipient).toEqual({ kind: "self", userId: user.id, name: user.name });
  const legacy = { ...root };
  delete legacy.recipient;
  expect(htmlCommentsSchema.shape.threads.safeParse([legacy]).success).toBe(true);
  const claimed = updateReview(review, { version: review.version, action: { kind: "address", thread, address: "me" } }, other)!;
  expect(claimed.threads[0]?.recipient).toEqual({ kind: "self", userId: other.id, name: other.name });
  const message = root.messages[0]!.id;
  expect(updateReview(review, { version: null, action: create }, user)).toBeNull();
  expect(updateReview(review, { version: review.version, action: { kind: "delete", thread, message } }, other)).toBeNull();
  expect(updateReview(review, { version: review.version, action: { kind: "edit", thread, message, body: "fake" } }, other)).toBeNull();
  const replied = updateReview(review, { version: review.version, action: { kind: "reply", thread, body: "ok" } }, other)!;
  expect(replied.threads[0]!.messages.map(m => m.author)).toEqual(["Sam", "Lee"]);
  expect(root.messages).toHaveLength(1);
  const replyId = replied.threads[0]!.messages[1]!.id;
  const edited = updateReview(replied, { version: replied.version, action: { kind: "edit", thread, message: replyId, body: "revised" } }, other)!;
  expect(edited.threads[0]!.messages[1]!.body).toBe("revised");
  const deleted = updateReview(edited, { version: edited.version, action: { kind: "delete", thread, message: replyId } }, other)!;
  expect(deleted.threads[0]!.messages).toHaveLength(1);
  const resolved = updateReview(deleted, { version: deleted.version, action: { kind: "resolve", thread, resolved: true } }, user)!;
  expect(updateReview(resolved, { version: resolved.version, action: { kind: "reply", thread, body: "ok" } }, other)).toBeNull();
  const reopened = updateReview(resolved, { version: resolved.version, action: { kind: "resolve", thread, resolved: false } }, user)!;
  const anchor = { ...create.anchor, quote: "new" };
  const moved = updateReview(reopened, { version: reopened.version, action: { kind: "attach", thread, anchor } }, user)!;
  expect(moved.threads[0]!.anchor).toEqual(anchor);
  expect(updateReview(moved, { version: moved.version, action: { kind: "delete", thread, message } }, user)!.threads).toEqual([]);
});

test("Room HTML review checks identity, policy, attachment, membership, write capability and conflicts", async () => {
  const app = Fastify();
  const roomId = randomUUID();
  const namespaceId = randomUUID();
  const agentId = randomUUID();
  const genie = { actorId: randomUUID(), agentId, name: "Nova", handle: "nova" };
  const id = randomUUID();
  const artifactId = randomUUID();
  const now = new Date();
  let authenticated = false, member = true, allowed = true, plain = true, attached = true, race = false;
  let value: HtmlReview | null = null;
  let reads = 0;
  app.addHook("preHandler", async req => {
    if (!authenticated) return;
    req.sessionUserId = user.id;
    req.memoryEnvelope = { toolPolicy: {}, roomId, ownerId: user.id, agentId, actorId: randomUUID(),
      readableNamespaces: [namespaceId, randomUUID()], writableNamespaces: [namespaceId], mutableNamespaces: [namespaceId] };
  });
  registerHtmlComments(app, {
    policy: async () => ({ mode: plain ? "plaintext_only" : "shadow_encryption", shadowBehavior: "fallback",
      revision: 1, shadowEncryptionStartedAt: null, updatedAt: now }),
    speaker: async () => user.id,
    genies: async () => [genie],
    user: async () => user,
    find: async input => {
      expect(input).toEqual({ internalId: id, readableNamespaceIds: [namespaceId] });
      return attached ? { id, artifactId, revision: 1, createdAt: now, updatedAt: now, deletedAt: null,
        mimeType: "text/html", storageUri: "file:///example", path: "example.html", size: 1 } : null;
    },
    rooms: async () => member ? [{ id: roomId, label: "Editorial", kind: "private" }] : [],
    canWrite: async (_, reply, scope) => {
      expect(scope).toEqual({ artifactId: id, namespaceId });
      if (!allowed) reply.code(403).send({ error: "Denied" });
      return allowed;
    },
    read: async input => {
      reads++;
      expect(input.readableNamespaceIds).toEqual([namespaceId]);
      expect(input.artifactId).toEqual(artifactId);
      expect(validateStateKey(input.key).ok).toBe(false);
      expect(input.key).toMatch(/[\u0001-\u001f]/); // eslint-disable-line no-control-regex
      return value ? { agentId, artifactId, key: input.key, namespaceId, updatedAt: now, value } : null;
    },
    commit: async next => {
      expect(next.artifactId).toBe(artifactId);
      expect(next.internalId).toBe(id);
      expect(next.namespaceId).toBe(namespaceId);
      if (race) return false;
      value = next.value;
      return true;
    },
  });
  try {
    const base = "/api/workspace/artifacts/" + id + "/html-comments";
    const url = base + "?roomId=" + roomId;
    const post = (payload: object = { version: null, action: create }, target = url) =>
      app.inject({ method: "POST", url: target, payload });
    expect((await app.inject({ url })).statusCode).toBe(401);
    authenticated = true;
    expect((await post(undefined, base)).statusCode).toBe(403);
    expect((await post(undefined, base + "?roomId=" + randomUUID())).statusCode).toBe(403);
    plain = false;
    expect((await app.inject({ url })).statusCode).toBe(501);
    plain = true; attached = false;
    expect((await app.inject({ url })).statusCode).toBe(404);
    attached = true; member = false;
    expect((await app.inject({ url })).statusCode).toBe(403);
    member = true; allowed = false;
    expect((await post()).statusCode).toBe(403);
    expect(reads).toBe(0);
    allowed = true;
    expect((await post({ version: null, action: { ...create, userId: other.id } })).statusCode).toBe(400);
    race = true;
    expect((await post()).statusCode).toBe(409);
    race = false;
    const saved = htmlCommentsSchema.parse((await post()).json());
    expect(saved.threads[0]!.messages[0]!.userId).toEqual(user.id);
    expect((await post()).statusCode).toBe(409);
    const result = await app.inject({ url });
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(result.json()).toEqual(saved);
    expect(saved.genies).toEqual([genie]);
    const address = (target: string) => post({
      version: saved.version, action: { kind: "address", thread: saved.threads[0]!.id, address: target },
    });
    expect((await address(other.id)).statusCode).toBe(409);
    expect((await post({ version: saved.version, action: { ...create, address: randomUUID() } })).statusCode).toBe(409);
    const addressed = htmlCommentsSchema.parse((await address(genie.actorId)).json());
    expect(addressed.threads[0]?.recipient).toEqual({ kind: "genie", actorId: genie.actorId });
    expect((await app.inject({ url })).json()).toEqual(addressed);
  } finally { await app.close(); }
});
