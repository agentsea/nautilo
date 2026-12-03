import { describe, expect, test } from "bun:test";
import Fastify from "fastify";
import { enrollmentResumeRoutes } from "../../src/routes/enrollment-resume";
import { routeSkipsTrustPreHandler } from "../../src/trust-bypass-routes";

const url = "/api/enrollment/resume";
const inviteId = "50d66c17-2ed8-4ed1-b827-2a818e404185";
const headers = { authorization: "Bearer authorized", "user-agent": "enrollment-route-test" };

function fixture(postCommitFails = false) {
  const app = Fastify();
  const lookedUp: string[] = [];
  const completed: Array<{ subject: string; inviteId: string }> = [];
  const auditEvents: Array<{ ts: string }> = [];
  enrollmentResumeRoutes(app, {
    audit: (_request, event) => {
      if (postCommitFails) throw new Error("audit unavailable");
      auditEvents.push(event);
    },
  }, {
    verify: async (bearer) => {
      if (bearer !== "authorized") throw new Error("invalid token");
      return { sub: "verified-subject" };
    },
    rateLimit: () => true,
    lookup: async (subject) => {
      lookedUp.push(subject);
      return { inviteId, handle: "approved-applicant", token: "shared-invite" };
    },
    complete: async (id, subject) => {
      completed.push({ subject, inviteId: id });
      return { ok: true, recoveryCodes: ["sample-recovery-code"], newUserId: "human",
        newActorId: "actor", landingRoomId: "room" };
    },
    refresh: async () => { if (postCommitFails) throw new Error("refresh unavailable"); },
  });
  return { app, lookedUp, completed, auditEvents };
}

describe("approved enrollment resume HTTP boundary", () => {
  test("requires verified OIDC before either operation", async () => {
    const { app, lookedUp, completed } = fixture();
    try {
      expect(routeSkipsTrustPreHandler(url)).toBe(true);
      for (const method of ["GET", "POST"] as const) {
        const missing = await app.inject({ method, url });
        expect(missing.statusCode).toBe(401);
        const invalid = await app.inject({ method, url, headers: { authorization: "Bearer invalid" } });
        expect(invalid.statusCode).toBe(401);
        expect(invalid.headers["cache-control"]).toBe("no-store");
      }
      expect(lookedUp).toEqual([]);
      expect(completed).toEqual([]);
    } finally { await app.close(); }
  });

  test("returns only the applicant's continuation and rejects client-supplied identity", async () => {
    const { app, lookedUp, completed, auditEvents } = fixture();
    try {
      const lookup = await app.inject({ method: "GET", url: `${url}?subject=other-human`, headers });
      expect(lookup.statusCode).toBe(200);
      expect(lookup.headers["cache-control"]).toBe("no-store");
      expect(lookup.json()).toEqual({ inviteId, handle: "approved-applicant" });
      expect(lookedUp).toEqual(["verified-subject"]);

      const payload = { inviteId, displayName: "Applicant", pin: "847291" };
      const rejected = await app.inject({ method: "POST", url, headers, payload: { ...payload, subject: "other-human" } });
      expect(rejected.statusCode).toBe(400);
      expect(completed).toEqual([]);
      const resumed = await app.inject({ method: "POST", url, headers, payload });
      expect(resumed.statusCode).toBe(200);
      expect(resumed.headers["cache-control"]).toBe("no-store");
      expect(resumed.json()).toEqual({ ok: true, recoveryCodes: ["sample-recovery-code"], landingRoomId: "room" });
      expect(completed).toEqual([{ inviteId, subject: "verified-subject" }]);
      expect(auditEvents).toHaveLength(1);
      const [recordedAudit] = auditEvents;
      if (!recordedAudit) throw new Error("Missing resume audit event");
      const { ts, ...event } = recordedAudit;
      expect(Number.isFinite(Date.parse(ts))).toBe(true);
      expect(event).toEqual({
        kind: "invite_enrollment_resumed",
        actorId: "actor",
        inviteId,
        newUserId: "human",
        landingRoomId: "room",
        ts: expect.any(String) as unknown,
        ip: expect.any(String) as unknown,
        userAgent: "enrollment-route-test",
      });
    } finally { await app.close(); }
  });

  test("returns recovery codes when post-commit observers fail", async () => {
    const { app } = fixture(true);
    try {
      const result = await app.inject({ method: "POST", url, headers,
        payload: { inviteId, displayName: "Applicant", pin: "847291" } });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ ok: true, recoveryCodes: ["sample-recovery-code"], landingRoomId: "room" });
    } finally { await app.close(); }
  });
});
