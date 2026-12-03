import { afterEach, expect, test } from "bun:test";
import { ApiError, NautiloApiClient } from "../../src/client";

const originalFetch = globalThis.fetch;
const client = new NautiloApiClient("https://server.example");
const inviteId = "83eeeb62-da12-4aa3-9a7a-f437daf2b607";

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("concurrent enrollment lookups use each caller's verified session", async () => {
  const authorizations: string[] = [];
  globalThis.fetch = (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get("authorization")!;
    authorizations.push(authorization);
    if (authorization === "Bearer applicant") {
      return Response.json({ inviteId, handle: "applicant" });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  }) as unknown as typeof fetch;

  expect(await Promise.all([
    client.getResumableEnrollment("applicant"),
    client.getResumableEnrollment("other"),
  ])).toEqual([{ inviteId, handle: "applicant" }, null]);
  expect(authorizations.sort()).toEqual(["Bearer applicant", "Bearer other"]);
});

test("a bound applicant denied ordinary server access can still look up enrollment", async () => {
  const applicant = new NautiloApiClient("https://server.example");
  applicant.setToken("applicant");
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer applicant");
    if (url === "https://server.example/api/auth/whoami") {
      return Response.json({ error: "server_access_withdrawn" }, { status: 403 });
    }
    expect(url).toBe("https://server.example/api/enrollment/resume");
    return Response.json({ inviteId, handle: "applicant" });
  }) as unknown as typeof fetch;

  expect((await applicant.whoami()).sessionUserId).toBeNull();
  expect(await applicant.getResumableEnrollment("applicant")).toEqual({ inviteId, handle: "applicant" });
});

test("lookup preserves service errors so a transient failure can be retried", async () => {
  globalThis.fetch = (async () => Response.json({}, { status: 503 })) as unknown as typeof fetch;
  const error: unknown = await client.getResumableEnrollment("applicant").catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ApiError);
});

test("completion sends the enrollment id and profile only in the authenticated request body", async () => {
  const input = { inviteId, displayName: "Applicant", pin: "123456" };
  const result = { ok: true as const, recoveryCodes: ["example-recovery-code"], landingRoomId: null };
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    expect(url).toBe("https://server.example/api/enrollment/resume");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer applicant");
    expect(init?.body).toBe(JSON.stringify(input));
    return Response.json(result);
  }) as unknown as typeof fetch;
  expect(await client.completeResumedEnrollment("applicant", input)).toEqual(result);
});
