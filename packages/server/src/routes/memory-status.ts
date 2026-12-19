import { StaleOwnerRetirementPreview } from "../lib/disabled-owner-review-retirement";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { memoryAdminStatusSchema, memoryOwnerRetirementCommitmentSchema, memoryRetryResponseSchema, memoryRecoveryRunSchema, type MemoryRecoveryRun, type MemoryAdminStatus } from "@nautilo/types";
import { getUserCapabilities } from "@nautilo/trust";
import { z } from "zod";
import { STENOGRAPHER_STATUS_WINDOW_MS } from "./stenographer-status";

export interface MemoryStatusRoutesDeps {
  queryStatus(input: { now: Date; since: Date; until: Date; includeRecovery?: boolean; includeOwnerRetirement?: boolean }): Promise<MemoryAdminStatus>;
  /** The repository atomically marks only safely retryable failed work due. */
  ownerRetirement?(this: void, actor: string, commitment?: string): Promise<{count: number; commitment: string}>;
  journalOwnerRetirement?(this: void, actor: string, commitment?: string): Promise<{count: number; commitment: string}>;
  retryFailed(): Promise<{ requested: number }>;
  requestModelRecovery(input: {
    workId: string; headTurnId: string; authorizedBy: string; now: Date;
  }): Promise<"queued" | "already_requested" | "blocked">;
  recovery: {
    latest(includeProgress?: boolean, includeExecution?: boolean): Promise<MemoryRecoveryRun | null>;
    request(input: { requestId: string; authorizedBy: string; now: Date }): Promise<MemoryRecoveryRun>;
  };
  getCapabilities?: typeof getUserCapabilities;
  now?: () => Date;
}

const modelRecoveryRequest = z.object({
  workId: z.string().uuid(),
  headTurnId: z.string().uuid(),
  confirmBillableRerun: z.literal(true),
}).strict();

export function memoryStatusRoutes(app: FastifyInstance, deps: MemoryStatusRoutesDeps): void {
  const capabilities = deps.getCapabilities ?? getUserCapabilities;
  async function authorize(
    request: FastifyRequest, reply: FastifyReply,
    capability: "read_server_settings" | "manage_server_operations",
  ): Promise<boolean> {
    if (!request.sessionUserId) {
      reply.code(401).send({ error: "Authentication required" });
      return false;
    }
    let allowed = false;
    try { allowed = (await capabilities(request.sessionUserId)).includes(capability); } catch { /* deny closed */ }
    if (!allowed) reply.code(403).send({ error: `${capability} capability required` });
    return allowed;
  }
  app.get<{ Querystring: { recovery?: string; ownerRetirement?: string } }>("/api/admin/memory-status", async (request, reply) => {
    if (!await authorize(request, reply, "read_server_settings")) return;
    const until = (deps.now ?? (() => new Date()))();
    try {
      return reply.send(memoryAdminStatusSchema.parse(await deps.queryStatus({
        ...(request.query.recovery === "1" && { includeRecovery: true }),
        ...(request.query.recovery === "1" && request.query.ownerRetirement === "1" && {includeOwnerRetirement: true}),
        now: until, until, since: new Date(until.getTime() - STENOGRAPHER_STATUS_WINDOW_MS),
      })));
    } catch {
      return reply.code(503).send({ error: "Memory processing status unavailable" });
    }
  });
  async function retireOwnerWork(request: FastifyRequest, reply: FastifyReply) {
    if (!await authorize(request, reply, "manage_server_operations")) return;
    const journal = request.routeOptions.url === "/api/admin/journal-owner-retirement";
    const input = z.discriminatedUnion("action", [
      z.object({action: z.literal("preview")}).strict(),
      z.object({
        action: z.literal("retire"),
        commitment: journal ? z.string().regex(/^[0-9a-f]{64}$/) : memoryOwnerRetirementCommitmentSchema,
      }).strict(),
    ]).safeParse(request.body);
    if (!input.success) return reply.code(400).send({error: "Invalid retirement request"});
    const retire = journal ? deps.journalOwnerRetirement : deps.ownerRetirement;
    if (!retire) return reply.code(503).send({error: "Retirement unavailable"});
    try {
      return reply.send(await retire(request.sessionUserId!,
        input.data.action === "retire" ? input.data.commitment : undefined));
    } catch (error) {
      if (error instanceof StaleOwnerRetirementPreview) return reply.code(409).send({error: "The retirement preview is no longer valid. Preview the eligible work again."});
      return reply.code(503).send({error: "Could not verify retirement. Refresh the preview."});
    }
  }
  app.post("/api/admin/memory-owner-retirement", retireOwnerWork);
  app.post("/api/admin/journal-owner-retirement", retireOwnerWork);
  app.get("/api/admin/memory-recovery", async (request, reply) => {
    if (!await authorize(request, reply, "read_server_settings")) return;
    try {
      const includeProgress = (request.query as { progress?: string }).progress === "1";
      return reply.send({ run: memoryRecoveryRunSchema.nullable().parse(await deps.recovery.latest(includeProgress,
        (request.query as { execution?: string }).execution === "1")) });
    } catch {
      return reply.code(503).send({ error: "Memory recovery status unavailable" });
    }
  });
  app.post("/api/admin/memory-recovery", async (request, reply) => {
    if (!await authorize(request, reply, "manage_server_operations")) return;
    const input = z.object({ requestId: z.string().uuid(), confirmBillableRerun: z.literal(true) }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Recovery request ID and billable rerun confirmation required" });
    try {
      const result = await deps.recovery.request({ requestId: input.data.requestId, authorizedBy: request.sessionUserId!,
        now: (deps.now ?? (() => new Date()))() });
      return reply.code(202).send(memoryRecoveryRunSchema.parse(result));
    } catch {
      return reply.code(503).send({ error: "Recovery request could not be confirmed. Retry with the same request ID." });
    }
  });
  app.post("/api/admin/memory-review-recovery", async (request, reply) => {
    if (!await authorize(request, reply, "manage_server_operations")) return;
    const input = modelRecoveryRequest.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Exact review coordinates and rerun confirmation required" });
    try {
      const result = await deps.requestModelRecovery({
        workId: input.data.workId, headTurnId: input.data.headTurnId,
        authorizedBy: request.sessionUserId!, now: (deps.now ?? (() => new Date()))(),
      });
      return reply.code(result === "blocked" ? 409 : result === "queued" ? 202 : 200).send({ status: result });
    } catch {
      return reply.code(503).send({ error: "Memory review recovery unavailable" });
    }
  });
  app.post("/api/admin/memory-retry", async (request, reply) => {
    if (!await authorize(request, reply, "manage_server_operations")) return;
    try {
      return reply.send(memoryRetryResponseSchema.parse(await deps.retryFailed()));
    } catch {
      return reply.code(503).send({ error: "Memory retry unavailable; refresh to check current work" });
    }
  });
}
