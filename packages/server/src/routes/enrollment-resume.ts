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

type ResumeAuthentication =
  | { subject: string }
  | { status: 401; body: { error: "missing_bearer" } }
  | { status: 401; body: { error: "invalid_token" } }
  | { status: 429; body: { error: "rate_limited" } };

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
  async function authenticate(request: FastifyRequest): Promise<ResumeAuthentication> {
    if (!deps.rateLimit(request.ip)) return { status: 429, body: { error: "rate_limited" } };
    const bearer = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!bearer) return { status: 401, body: { error: "missing_bearer" } };
    try {
      const { sub } = await deps.verify(bearer);
      if (sub) return { subject: sub };
    } catch {
      // The verifier rejects untrusted, expired, and wrong-audience tokens.
    }
    return { status: 401, body: { error: "invalid_token" } };
  }

  app.get("/api/enrollment/resume", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = await authenticate(request);
    if ("body" in auth) return reply.code(auth.status).send(auth.body);

    const candidate = await deps.lookup(auth.subject, opts.db);
    if (!candidate) return reply.code(404).send({ error: "not_found" });
    return reply.send({ inviteId: candidate.inviteId, handle: candidate.handle });
  });

  app.post<{ Body: z.input<typeof completionBody> }>("/api/enrollment/resume", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = await authenticate(request);
    if ("body" in auth) return reply.code(auth.status).send(auth.body);

    const parsed = completionBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", code: "invalid_request" });
    const { inviteId, displayName, pin } = parsed.data;
    const result = await deps.complete(inviteId, auth.subject, { displayName, pin }, opts);
    if (result.ok === false) {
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
  });
}
