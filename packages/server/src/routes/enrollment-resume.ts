import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { warn } from "@nautilo/logger";
import { verifyLogtoAccessToken } from "@nautilo/trust";
import { checkInviteIpLimit } from "../lib/invite-rate-limit";
import {
  completeApprovedEnrollment,
  lookupApprovedEnrollment,
  type RedeemInviteSplitDeps,
} from "../lib/redeem-invite";
import { refreshRoomSubscriptionsForUser } from "../realtime/ws-publisher";
import type { SecurityAuditEvent } from "../lib/security-audit-log";

const completionBody = z.object({
  inviteId: z.string().uuid(),
  displayName: z.string(),
  pin: z.string(),
}).strict();

type ResumeAuditEvent = Extract<SecurityAuditEvent, { kind: "invite_enrollment_resumed" }>;

export function enrollmentResumeRoutes(
  app: FastifyInstance,
  opts: RedeemInviteSplitDeps & {
    audit?: (request: FastifyRequest, event: ResumeAuditEvent) => void;
  },
  deps = {
    verify: verifyLogtoAccessToken,
    rateLimit: checkInviteIpLimit,
    lookup: lookupApprovedEnrollment,
    complete: completeApprovedEnrollment,
    refresh: refreshRoomSubscriptionsForUser,
  },
): void {
  // Applicants have an OIDC identity before they have a Nautilo session.
  app.route({
    method: ["GET", "POST"],
    url: "/api/enrollment/resume",
    exposeHeadRoute: false,
    async handler(request, reply) {
      reply.header("cache-control", "no-store");
      if (!deps.rateLimit(request.ip)) return reply.code(429).send({ error: "rate_limited" });
      const bearer = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      if (!bearer) return reply.code(401).send({ error: "missing_bearer" });
      let subject: string;
      try {
        subject = (await deps.verify(bearer)).sub;
        if (!subject) return reply.code(401).send({ error: "invalid_token" });
      } catch {
        return reply.code(401).send({ error: "invalid_token" });
      }

      if (request.method === "GET") {
        const candidate = await deps.lookup(subject, opts.db);
        if (!candidate) return reply.code(404).send({ error: "not_found" });
        return reply.send({ inviteId: candidate.inviteId, handle: candidate.handle });
      }

      const parsed = completionBody.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_request", code: "invalid_request" });
      const { inviteId, displayName, pin } = parsed.data;
      const result = await deps.complete(inviteId, subject, { displayName, pin }, opts);
      if (!result.ok) {
        return reply.code(result.httpStatus).send({ error: result.error, code: result.code });
      }

      // Post-commit observers must preserve the one-time recovery-code response.
      try {
        opts.audit?.(request, {
          kind: "invite_enrollment_resumed",
          actorId: result.newActorId,
          inviteId,
          newUserId: result.newUserId,
          landingRoomId: result.landingRoomId,
          ts: new Date().toISOString(),
          ip: request.ip,
          userAgent: request.headers["user-agent"],
        });
      } catch {
        warn("[enrollment-resume] failed to write completion audit");
      }
      try {
        await deps.refresh(result.newUserId, result.newActorId);
      } catch {
        warn("[enrollment-resume] failed to refresh Room subscriptions");
      }
      return reply.send({ ok: true, recoveryCodes: result.recoveryCodes, landingRoomId: result.landingRoomId });
    },
  });
}
