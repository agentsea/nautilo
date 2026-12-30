import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  acquireEncryptionPublicationFence, lockWorkspaceArtifactForCurrentRoomAuthority, getArtifactStateForNamespaces, setArtifactState,
  type findArtifactByInternalIdForNamespaces, type listDiscussionRoomsForArtifact,
} from "@nautilo/db";
import { filterWakeableAgents } from "@nautilo/runtime";
import { findUserById, isScopeMemoryEnvelope, loadActiveSilenceForRoom, loadRoomRoster, resolveSpeakerUserId } from "@nautilo/trust";
import { htmlCommentMutationSchema, htmlReviewSchema, type HtmlCommentMutation, type HtmlReview } from "@nautilo/types";
import { getServerDirectDb } from "../lib/server-direct-db";
import type { currentStrictShadowPolicy } from "../lib/strict-shadow-policy";

// Both public Artifact State bridges reject control characters. A page cannot
// fetch these quotes, overwrite a thread, or impersonate its participants.
const editorKey = "\u001fhtml-comments/v1";

export function updateReview(review: HtmlReview, mutation: HtmlCommentMutation, user: { id: string; name: string }) {
  const { action } = mutation;
  if (review.version !== mutation.version) return null;
  const now = new Date().toISOString();
  const message = (body: string) => ({ id: randomUUID(), userId: user.id, author: user.name, createdAt: now, body });
  const threads = structuredClone(review.threads);
  const addressTo = (address: string) => address === "me"
    ? { kind: "self" as const, userId: user.id, name: user.name }
    : { kind: "genie" as const, actorId: address };
  if (action.kind === "create") {
    threads.unshift({ id: randomUUID(), anchor: action.anchor, recipient: addressTo(action.address ?? "me"), resolved: false, messages: [message(action.body)] });
  } else {
    const thread = threads.find(t => t.id === action.thread);
    if (!thread) return null;
    switch (action.kind) {
      case "address":
        if (thread.resolved) return null;
        thread.recipient = addressTo(action.address);
        break;
      case "reply":
        if (thread.resolved) return null;
        thread.messages.push(message(action.body));
        break;
      case "resolve":
        thread.resolved = action.resolved;
        break;
      case "attach":
        thread.anchor = action.anchor;
        break;
      case "edit":
      case "delete": {
        const index = thread.messages.findIndex(m => m.id === action.message);
        const original = thread.messages[index];
        if (!original || original.userId !== user.id) return null;
        if (action.kind === "edit") {
          original.body = action.body;
          original.editedAt = now;
        } else if (index === 0) {
          threads.splice(threads.indexOf(thread), 1);
        } else thread.messages.splice(index, 1);
        break;
      }
    }
  }
  return { threads, version: randomUUID() };
}

// Serialize against other reviews and artifact mutations. The shared lock
// rechecks both memberships and the exact Room attachment through commit.
async function commitReview(scope: {
  humanActorId: string; agentId: string; roomId: string; internalId: string;
  namespaceId: string; artifactId: string; expectedVersion: string | null; policyRevision: number; value: HtmlReview;
}) {
  return getServerDirectDb().transaction(async tx => {
    await acquireEncryptionPublicationFence(tx, { representation: "ordinary", expectedRevision: scope.policyRevision });
    const row = await lockWorkspaceArtifactForCurrentRoomAuthority({
      ...scope, requiredRoomNamespaceId: scope.namespaceId,
    }, tx);
    if (!row || row.artifactId !== scope.artifactId) return false;
    const key = { agentId: scope.agentId, artifactId: row.artifactId, key: editorKey };
    const stored = await getArtifactStateForNamespaces({ ...key, readableNamespaceIds: [scope.namespaceId] }, tx);
    if ((stored ? htmlReviewSchema.parse(stored.value).version : null) !== scope.expectedVersion) return false;
    await setArtifactState({ ...key, namespaceId: scope.namespaceId, value: scope.value }, tx);
    return true;
  });
}

async function availableGenies(roomId: string) {
  const [members, silence] = await Promise.all([
    loadRoomRoster(roomId), loadActiveSilenceForRoom(getServerDirectDb(), roomId, new Date()),
  ]);
  const wakeable = filterWakeableAgents(members.map(member => ({
    ...member, handle: member.handle ?? "", agentResponseMode: member.agentResponseMode ?? null,
  })), silence);
  return wakeable.flatMap(({ actorId, agentId, displayName, handle }) =>
    agentId ? [{ actorId, agentId, name: displayName?.trim() || handle || "Genie", handle: handle ?? "" }] : []);
}

type ReviewPorts = {
  genies?: typeof availableGenies;
  policy: typeof currentStrictShadowPolicy;
  find: typeof findArtifactByInternalIdForNamespaces;
  rooms: typeof listDiscussionRoomsForArtifact;
  canWrite: (req: FastifyRequest, reply: FastifyReply, scope: { artifactId: string; namespaceId: string }) => Promise<boolean>;
  speaker?: typeof resolveSpeakerUserId;
  user?: typeof findUserById;
  read?: typeof getArtifactStateForNamespaces;
  commit?: typeof commitReview;
};

export function registerHtmlComments(app: FastifyInstance, ports: ReviewPorts) {
  app.route({
    method: ["GET", "POST"],
    url: "/api/workspace/artifacts/:id/html-comments",
    async handler(request, reply) {
      reply.header("Cache-Control", "private, no-store");
      const env = request.memoryEnvelope;
      const viewer = request.sessionUserId;
      if (!env || !viewer) return reply.code(401).send({ error: "Authentication required" });
      const room = (request.query as { roomId?: string }).roomId;
      const writing = request.method === "POST";
      if (isScopeMemoryEnvelope(env) || !env.agentId || !env.roomId || !env.actorId ||
          ((writing || room !== undefined) && env.roomId !== room) ||
          await (ports.speaker ?? resolveSpeakerUserId)(env) !== viewer) {
        return reply.code(403).send({ error: "Open this document from its Room." });
      }
      const policy = await ports.policy();
      if (policy.mode !== "plaintext_only") {
        return reply.code(501).send({ error: "Comments are unavailable in this encryption mode." });
      }
      const { id } = request.params as { id: string };
      const namespaceId = env.writableNamespaces[0];
      if (!namespaceId || !env.readableNamespaces.includes(namespaceId)) {
        return reply.code(403).send({ error: "Room membership required" });
      }
      const readableNamespaceIds = [namespaceId];
      const row = await ports.find({ internalId: id, readableNamespaceIds });
      if (!row || !row.storageUri || !(row.mimeType?.split(";")[0] === "text/html" || /\.html?$/i.test(row.path ?? ""))) {
        return reply.code(404).send({ error: "Open an HTML file shared with this Room." });
      }
      const target = (await ports.rooms({ artifactInternalId: row.id, readableNamespaceIds, viewerActorId: env.actorId }))
        .find(r => r.id === env.roomId);
      if (!target) return reply.code(403).send({ error: "Room membership required" });
      if (writing && !(await ports.canWrite(request, reply, { artifactId: row.id, namespaceId }))) return;
      const key = { agentId: env.agentId, artifactId: row.artifactId, key: editorKey };
      const stored = await (ports.read ?? getArtifactStateForNamespaces)({ ...key, readableNamespaceIds });
      const current = htmlReviewSchema.parse(stored ? stored.value : { version: null, threads: [] });
      const genies = await (ports.genies ?? availableGenies)(target.id);
      const scope = { viewer, roomId: target.id, roomLabel: target.label, genies };
      if (!writing) return reply.send({ ...current, ...scope });
      const mutation = htmlCommentMutationSchema.safeParse(request.body);
      if (!mutation.success) return reply.code(400).send({ error: "Invalid comment" });
      const { action } = mutation.data;
      if ("address" in action && action.address && action.address !== "me" &&
          !genies.some(g => g.actorId === action.address)) {
        return reply.code(409).send({ error: "This Genie is unavailable. Refresh the Room list." });
      }
      const user = await (ports.user ?? findUserById)(viewer);
      if (!user?.name.trim()) return reply.code(403).send({ error: "Human identity required" });
      const value = updateReview(current, mutation.data, user);
      if (!value || !await (ports.commit ?? commitReview)({
        humanActorId: env.actorId, roomId: target.id, internalId: row.id, agentId: env.agentId,
        artifactId: row.artifactId, namespaceId, policyRevision: policy.revision, expectedVersion: current.version, value,
      })) return reply.code(409).send({ error: "Comment changed or unavailable. Refresh and review your draft." });
      return reply.send({ ...value, ...scope });
    },
  });
}
