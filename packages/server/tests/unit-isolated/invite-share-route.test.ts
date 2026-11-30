/** Isolated runner: process-global module mocks cannot be restored safely. */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import Fastify, { type FastifyInstance } from "fastify";
import * as realDb from "@nautilo/db";
import * as realTrust from "@nautilo/trust";

const CALLER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const INVITE_ID = "33333333-3333-4333-8333-333333333333";
const TOKEN = `inv_${"a".repeat(32)}`;

let capabilities: string[] = [];
let inviteRow: { token: string | null; createdBy: string | null } | undefined;
const getUserCapabilities = mock(async (_userId: string) => capabilities);
const select = mock((_selection?: unknown) => ({
  from: (_table: unknown) => ({
    where: (_condition: unknown) => ({
      limit: async (_count: number) => inviteRow ? [inviteRow] : [],
    }),
  }),
}));
const db = { select };

mock.module("@nautilo/db", () => ({ ...realDb, db }));
mock.module("@nautilo/trust", () => ({ ...realTrust, getUserCapabilities }));

const apps: FastifyInstance[] = [];

async function makeApp(sessionUserId: string | null): Promise<FastifyInstance> {
  const href = new URL("../../src/routes/invites.ts", import.meta.url).href;
  const { invitesRoutes } = await import(`${href}?share=${Date.now()}-${Math.random()}`) as typeof import("../../src/routes/invites");
  const app = Fastify({ logger: false });
  apps.push(app);
  app.decorateRequest("sessionUserId", null);
  app.addHook("preHandler", async request => { request.sessionUserId = sessionUserId; });
  invitesRoutes(app, {
    ownerId: "bootstrap-owner",
    securityAuditLogPath: "/unused/invite-share-audit.jsonl",
    publicInviteBaseUrl: "https://example.test",
  });
  await app.ready();
  return app;
}

beforeEach(() => {
  capabilities = [];
  inviteRow = { token: TOKEN, createdBy: CALLER_ID };
  getUserCapabilities.mockClear();
  select.mockClear();
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
});

describe("GET /api/invites/:id/share", () => {
  test("rejects unauthenticated and unprivileged callers before reading an Invite", async () => {
    const unauthenticated = await (await makeApp(null)).inject({
      method: "GET", url: `/api/invites/${INVITE_ID}/share`,
    });
    expect(unauthenticated.statusCode).toBe(401);

    const forbidden = await (await makeApp(CALLER_ID)).inject({
      method: "GET", url: `/api/invites/${INVITE_ID}/share`,
    });
    expect(forbidden.statusCode).toBe(403);
    expect(select).not.toHaveBeenCalled();
  });

  test("keeps a self-service inviter from reading another inviter's code", async () => {
    capabilities = [realTrust.CAP_CREATE_INVITES];
    inviteRow = { token: TOKEN, createdBy: OTHER_ID };
    const response = await (await makeApp(CALLER_ID)).inject({
      method: "GET", url: `/api/invites/${INVITE_ID}/share`,
    });
    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain(TOKEN);
  });

  test("returns a code only to its inviter or an Invite manager", async () => {
    capabilities = [realTrust.CAP_CREATE_INVITES];
    const creator = await (await makeApp(CALLER_ID)).inject({
      method: "GET", url: `/api/invites/${INVITE_ID}/share`,
    });
    expect(creator.statusCode).toBe(200);
    expect(creator.json()).toEqual({ code: TOKEN, url: `https://example.test/redeem/${TOKEN}` });

    capabilities = ["manage_members"];
    inviteRow = { token: TOKEN, createdBy: OTHER_ID };
    const manager = await (await makeApp(CALLER_ID)).inject({
      method: "GET", url: `/api/invites/${INVITE_ID}/share`,
    });
    expect(manager.statusCode).toBe(200);
    expect(manager.json<{ code: string }>().code).toBe(TOKEN);
  });
});
