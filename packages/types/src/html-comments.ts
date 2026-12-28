import { z } from "zod";

const text = z.string().trim().min(1);
const id = z.string().uuid();
const anchor = z.object({
  quote: z.string().refine(value => value.trim().length > 0),
  before: z.string(),
  after: z.string(),
}).strict();

const message = z.object({
  id, userId: id, author: text, body: text, createdAt: z.string().datetime(),
  editedAt: z.string().datetime().optional(),
}).strict();

// A self-address is relative to the authenticated writer only at mutation time.
const address = z.union([z.literal("me"), id]);
const recipient = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("self"), userId: id, name: text }).strict(),
  z.object({ kind: z.literal("genie"), actorId: id }).strict(),
]);

export const htmlReviewSchema = z.object({
  version: id.nullable(),
  threads: z.array(z.object({
    id, anchor, recipient: recipient.optional(), resolved: z.boolean(), messages: z.array(message).nonempty(),
  }).strict()),
}).strict();

export const htmlCommentMutationSchema = z.object({
  version: id.nullable(),
  action: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("create"), anchor, body: text, address: address.optional() }).strict(),
    z.object({ kind: z.literal("address"), thread: id, address }).strict(),
    z.object({ kind: z.literal("reply"), thread: id, body: text }).strict(),
    z.object({ kind: z.literal("edit"), thread: id, message: id, body: text }).strict(),
    z.object({ kind: z.literal("delete"), thread: id, message: id }).strict(),
    z.object({ kind: z.literal("resolve"), thread: id, resolved: z.boolean() }).strict(),
    z.object({ kind: z.literal("attach"), thread: id, anchor }).strict(),
  ]),
}).strict();

export const htmlCommentsSchema = htmlReviewSchema.extend({
  roomId: id, roomLabel: z.string(), viewer: id,
  genies: z.array(z.object({ actorId: id, agentId: id, name: text, handle: z.string() })),
});

export type HtmlCommentAnchor = z.infer<typeof anchor>;
export type HtmlReview = z.infer<typeof htmlReviewSchema>;
export type HtmlCommentThread = HtmlReview["threads"][number];
export type HtmlCommentMutation = z.infer<typeof htmlCommentMutationSchema>;
export type HtmlComments = z.infer<typeof htmlCommentsSchema>;
