import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  and,
  eq,
  groupMembers,
  inviteRedemptions,
  invites,
  serverAdmission,
  serverModerationPolicy,
} from "@nautilo/db";
import { resolveInstance } from "@nautilo/config";
import { bootstrapTestDbInstance } from "@nautilo/db/testing";
import { serverDaemonEnv } from "../../../../bin/nautilo-dev/src/commands/server-start";
import type { EnrollmentReviewStatus, ServerModerationPolicy } from "@nautilo/types";
import { redeemInviteWithLogtoSub } from "../../src/lib/redeem-invite";
import { setupOwnerAppFixture, type AppFixture } from "./helpers/app-fixture";
import { cleanupInvitee } from "./helpers/invite-redeem-helpers";

const resumeUrl = "/api/enrollment/resume";
const profile = { displayName: "Synthetic enrollment applicant", pin: "847291" };

let fixture: AppFixture;
let ownerBearer: string;
let originalPolicy: ServerModerationPolicy;
let priorCryptoConnection: string | undefined;
const userIds: string[] = [];
const inviteIds: string[] = [];
const addresses = new Map<string, string>();

function request(method: "GET" | "POST" | "PUT", url: string, bearer: string, payload?: object) {
  // Give each synthetic client its own address to exercise the real rate limiter.
  const remoteAddress = addresses.get(bearer) ?? `198.51.100.${addresses.size + 1}`;
  addresses.set(bearer, remoteAddress);
  return fixture.app.inject({
    method,
    url,
    remoteAddress,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
}

beforeAll(async () => {
  priorCryptoConnection = process.env["DB_CRYPTO_CONNECTION_STRING"];
  const instanceId = bootstrapTestDbInstance();
  const cryptoConnection = serverDaemonEnv(resolveInstance(), instanceId)["DB_CRYPTO_CONNECTION_STRING"];
  if (!cryptoConnection) throw new Error("Disposable crypto role connection is unavailable");
  process.env["DB_CRYPTO_CONNECTION_STRING"] = cryptoConnection;
  fixture = await setupOwnerAppFixture({ suiteName: "enrollresume" });
  ownerBearer = await fixture.mintOwnerBearer();
  const response = await request("GET", "/api/moderation/policy", ownerBearer);
  expect(response.statusCode).toBe(200);
  originalPolicy = response.json<ServerModerationPolicy>();
  expect((await request("PUT", "/api/moderation/policy", ownerBearer, {
    ...originalPolicy,
    enabled: true,
    approvalRequired: true,
    joinsPaused: false,
  })).statusCode).toBe(200);
}, 120_000);

afterAll(async () => {
  try {
    if (!fixture) return;
    if (originalPolicy) {
      await fixture.db.update(serverModerationPolicy).set(originalPolicy)
        .where(eq(serverModerationPolicy.singleton, true));
    }
    for (const id of inviteIds) await fixture.db.delete(invites).where(eq(invites.id, id));
    for (const id of userIds) await cleanupInvitee(fixture, id);
    await fixture.cleanup();
  } finally {
    if (priorCryptoConnection === undefined) delete process.env["DB_CRYPTO_CONNECTION_STRING"];
    else process.env["DB_CRYPTO_CONNECTION_STRING"] = priorCryptoConnection;
  }
});

async function createInvite() {
  const response = await request("POST", "/api/invites", ownerBearer, {
    kind: "server",
    targetGroupRoleSlug: "member",
  });
  expect(response.statusCode).toBe(200);
  const invite = response.json<{ id: string; token: string }>();
  inviteIds.push(invite.id);
  return invite;
}

async function bind(invite: Awaited<ReturnType<typeof createInvite>>) {
  const sub = randomUUID();
  const handle = `join${sub.replaceAll("-", "").slice(0, 12)}`;
  const result = await redeemInviteWithLogtoSub(
    invite.token,
    sub,
    { handle, displayName: profile.displayName },
    {},
  );
  if (!result.ok) throw new Error(`Fixture binding failed: ${result.code}`);
  userIds.push(result.userId);
  return { userId: result.userId, handle, bearer: await fixture.mintBearerForOrphanSub(sub) };
}

test("a fresh session resumes an approved hash-only enrollment exactly once", async () => {
  const invite = await createInvite();
  const applicant = await bind(invite);
  const secondApplicant = await bind(invite);
  const [storedInvite] = await fixture.db.select().from(invites).where(eq(invites.id, invite.id));
  if (!storedInvite?.targetGroupId) throw new Error("Missing invite target group");
  const targetGroupId = storedInvite.targetGroupId;
  const membership = () => fixture.db.select().from(groupMembers)
    .where(and(eq(groupMembers.groupId, targetGroupId), eq(groupMembers.userId, applicant.userId)));
  const admission = () => fixture.db.select().from(serverAdmission)
    .where(eq(serverAdmission.userId, applicant.userId));
  const redemption = () => fixture.db.select().from(inviteRedemptions)
    .where(and(eq(inviteRedemptions.inviteId, invite.id), eq(inviteRedemptions.userId, applicant.userId)));

  expect((await fixture.app.inject({ url: resumeUrl })).statusCode).toBe(401);
  expect((await request("GET", resumeUrl, applicant.bearer)).statusCode).toBe(404);

  const review = await request("POST", `/api/invites/${invite.token}/enrollment-review`, applicant.bearer, {
    message: "I would like to try the fixture workspace.",
  });
  expect(review.statusCode).toBe(200);
  expect(review.json()).toMatchObject({ state: "pending" });
  expect((await request("GET", resumeUrl, applicant.bearer)).statusCode).toBe(404);
  expect((await request("POST", "/api/moderation/enrollment/decision", ownerBearer, {
    inviteId: invite.id,
    userId: applicant.userId,
    revision: review.json<EnrollmentReviewStatus>().revision,
    decision: "approved",
  })).statusCode).toBe(200);

  await fixture.db.update(invites).set({
    token: null,
    tokenHash: createHash("sha256").update(invite.token).digest("hex"),
  }).where(eq(invites.id, invite.id));

  const resume = await request("GET", resumeUrl, applicant.bearer);
  expect(resume.statusCode).toBe(200);
  expect(resume.headers["cache-control"]).toBe("no-store");
  expect(resume.json()).toEqual({ inviteId: invite.id, handle: applicant.handle });
  expect((await request("GET", resumeUrl, secondApplicant.bearer)).statusCode).toBe(404);

  const complete = (bearer = applicant.bearer, inviteId = invite.id) =>
    request("POST", resumeUrl, bearer, { ...profile, inviteId });
  expect((await complete(secondApplicant.bearer)).statusCode).toBe(404);
  expect((await complete(applicant.bearer, randomUUID())).statusCode).toBe(404);
  expect(await admission()).toMatchObject([{ admitted: false }]);
  expect(await redemption()).toMatchObject([{ completedAt: null, reviewState: "approved" }]);
  expect(await membership()).toHaveLength(0);
  expect((await request("GET", "/api/auth/whoami", applicant.bearer)).statusCode).toBe(403);

  const attempts = await Promise.all([complete(), complete()]);
  expect(attempts.map(response => response.statusCode).sort()).toEqual([200, 404]);
  const completed = attempts.find(response => response.statusCode === 200);
  if (!completed) throw new Error("No successful completion");
  const result = completed.json<{ ok: boolean; landingRoomId: string; recoveryCodes: string[] }>();
  expect(result.ok).toBe(true);
  expect(result.landingRoomId).toBeTruthy();
  expect(result.recoveryCodes.length).toBeGreaterThan(0);
  expect(await admission()).toMatchObject([{ admitted: true }]);
  const [completedRedemption] = await redemption();
  expect(completedRedemption?.completedAt).toBeInstanceOf(Date);
  expect(completedRedemption?.reviewState).toBe("approved");
  expect(await membership()).toHaveLength(1);
  expect((await request("GET", "/api/auth/whoami", applicant.bearer)).statusCode).toBe(200);
  expect((await request("GET", resumeUrl, applicant.bearer)).statusCode).toBe(404);

  const retried = await complete();
  expect(retried.statusCode).toBe(404);
  expect(retried.json()).toMatchObject({ error: "not_found" });
  expect(await membership()).toHaveLength(1);
  expect(await fixture.db.select({ usedCount: invites.usedCount }).from(invites)
    .where(eq(invites.id, invite.id))).toEqual([{ usedCount: 1 }]);
});

const deniedCases = [
  "revoked",
  "expired",
  "rejected",
  "superseded epoch",
  "ambiguous",
] as const;

for (const state of deniedCases) {
  test(`an approved enrollment cannot be resumed after becoming ${state}`, async () => {
    const invite = await createInvite();
    const applicant = await bind(invite);
    const binding = and(eq(inviteRedemptions.inviteId, invite.id),
      eq(inviteRedemptions.userId, applicant.userId));
    const review = { joinMessage: "Synthetic enrollment review.", reviewState: "approved" as const, reviewRevision: 1 };

    await fixture.db.update(inviteRedemptions).set(review).where(binding);
    expect((await request("GET", resumeUrl, applicant.bearer)).json())
      .toEqual({ inviteId: invite.id, handle: applicant.handle });

    switch (state) {
      case "revoked":
        await fixture.db.update(invites).set({ revokedAt: new Date() }).where(eq(invites.id, invite.id));
        break;
      case "expired":
        await fixture.db.update(invites).set({ expiresAt: new Date(0) }).where(eq(invites.id, invite.id));
        break;
      case "rejected":
        await fixture.db.update(inviteRedemptions).set({ reviewState: "rejected" }).where(binding);
        break;
      case "superseded epoch":
        await fixture.db.update(serverAdmission).set({ epoch: 1 })
          .where(eq(serverAdmission.userId, applicant.userId));
        break;
      case "ambiguous": {
        const secondInvite = await createInvite();
        await fixture.db.insert(inviteRedemptions).values({
          ...review,
          inviteId: secondInvite.id,
          userId: applicant.userId,
        });
        break;
      }
    }

    const lookup = await request("GET", resumeUrl, applicant.bearer);
    expect(lookup.statusCode).toBe(404);
    expect(lookup.json()).toEqual({ error: "not_found" });
    const completion = await request("POST", resumeUrl, applicant.bearer, { ...profile, inviteId: invite.id });
    expect(completion.statusCode).toBe(404);
    expect(completion.json()).toMatchObject({ error: "not_found" });
    expect(await fixture.db.select().from(serverAdmission)
      .where(eq(serverAdmission.userId, applicant.userId))).toMatchObject([{ admitted: false }]);
    expect(await fixture.db.select().from(inviteRedemptions).where(binding)).toMatchObject([{ completedAt: null }]);
    expect(await fixture.db.select({ usedCount: invites.usedCount }).from(invites)
      .where(eq(invites.id, invite.id))).toEqual([{ usedCount: 0 }]);
  });
}
