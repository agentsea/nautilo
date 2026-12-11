import { describe, expect, mock, test } from "bun:test";
import Fastify from "fastify";
import type { MemoryRecoveryRun } from "@nautilo/types";
import { memoryStatusRoutes } from "../../src/routes/memory-status";

const memoryCommitment = `v1.1796601600000.${"a".repeat(32)}.${"b".repeat(64)}`;
const journalCommitment = "a".repeat(64);

function fixture() {
  const app = Fastify();
  app.decorateRequest("sessionUserId", null);
  app.addHook("preHandler", async (request) => {
    request.sessionUserId = typeof request.headers["x-user"] === "string" ? request.headers["x-user"] : null;
  });
  const queryStatus = mock(async (): Promise<never> => { throw new Error("private provider response"); });
  const retryFailed = mock(async () => ({ requested: 2 }));
  const requestModelRecovery = mock(async (_input: Parameters<
    Parameters<typeof memoryStatusRoutes>[1]["requestModelRecovery"]
  >[0]) => "queued" as const);
  const requestId = "11111111-1111-4111-8111-111111111111";
  const report = { requestId, observedThrough: new Date().toISOString(), stenographer: { state: "assessed" as const, queued: 1, held: 0 }, reflection: null, memory: null };
  const recovery = { latest: mock(async (includeProgress?: boolean, execution?: boolean) => includeProgress ? { ...report,
    ...(execution && { reflectionExecution: { total: 5, completed: 2, replaced: 1, waiting: 2, held: 0,
      retryScheduled: 0, readyInputs: 3, requiredInputs: 9, nextRetryAt: null, lastProgressAt: report.observedThrough } }),
    progress: { reflection: { queued: 5, held: 1, revisiting: true } } } : report), request: mock(async (_input: { requestId: string; authorizedBy: string; now: Date }) => report) };
  const ownerRetirement = mock(async (_id: string, commitment?: string) => ({count: 2, commitment: commitment ?? memoryCommitment}));
  const journalOwnerRetirement = mock(async (_id:string,commitment?:string) => ({count:2,commitment:commitment ?? journalCommitment}));
  memoryStatusRoutes(app, {
    ownerRetirement, journalOwnerRetirement,
    queryStatus, retryFailed, requestModelRecovery, recovery,
    getCapabilities: async (id) => id === "reader" ? ["read_server_settings"] : id === "operator" ? ["manage_server_operations"] : [],
  });
  return { app, ownerRetirement,journalOwnerRetirement, queryStatus, retryFailed, requestModelRecovery, recovery, report };
}

describe("Memory operational routes", () => {
  test.each(["memory", "journal"])("both %s retirement phases require operations access and confirmation requires the exact preview token", async lane => {
    const handlers = fixture();
    const {app}=handlers;
    const ownerRetirement=lane==="journal"?handlers.journalOwnerRetirement:handlers.ownerRetirement;
    const request = {method: "POST", url: `/api/admin/${lane}-owner-retirement`} as const;
    const headers = {"x-user": "operator"};
    const commitment = lane === "journal" ? journalCommitment : memoryCommitment;
    try {
      for (const payload of [{action: "preview"}, {action: "retire", commitment}]) {
        expect((await app.inject({...request, payload})).statusCode).toBe(401);
        expect((await app.inject({...request, payload, headers: {"x-user": "reader"}})).statusCode).toBe(403);
      }
      expect((await app.inject({...request, headers, payload: {action: "retire"}})).statusCode).toBe(400);
      const malformed = lane === "journal" ? memoryCommitment : memoryCommitment.slice(0, -1);
      expect((await app.inject({...request, headers, payload: {action: "retire", commitment: malformed}})).statusCode).toBe(400);
      expect(ownerRetirement).not.toHaveBeenCalled();
      expect((await app.inject({...request, headers, payload: {action: "preview"}})).json()).toEqual({count: 2, commitment});
      expect((await app.inject({...request, headers, payload: {action: "retire", commitment}})).statusCode).toBe(200);
      expect(ownerRetirement.mock.calls).toEqual([["operator",undefined],["operator",commitment]]);
      expect(lane==="journal"?handlers.ownerRetirement:handlers.journalOwnerRetirement).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  test("rejects unauthenticated reads and unauthorized retries before repository access", async () => {
    const { app, queryStatus, retryFailed } = fixture();
    try {
      expect((await app.inject({ url: "/api/admin/memory-status" })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/admin/memory-retry", headers: { "x-user": "reader" } })).statusCode).toBe(403);
      expect(queryStatus).not.toHaveBeenCalled();
      expect(retryFailed).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  test("status outages are unavailable and never expose provider content", async () => {
    const { app } = fixture();
    try {
      const result = await app.inject({ url: "/api/admin/memory-status", headers: { "x-user": "reader" } });
      expect(result.statusCode).toBe(503);
      expect(result.body).not.toContain("private provider");
    } finally { await app.close(); }
  });
  test("recovery accepts an exact, explicitly confirmed request from an operations administrator", async () => {
    const { app, requestModelRecovery, retryFailed } = fixture();
    const workId = "11111111-1111-4111-8111-111111111111";
    const headTurnId = "22222222-2222-4222-8222-222222222222";
    const request = { method: "POST", url: "/api/admin/memory-review-recovery" } as const;
    const coordinates = { workId, headTurnId };
    const payload = { ...coordinates, confirmBillableRerun: true };
    try {
      expect((await app.inject({ ...request, payload })).statusCode).toBe(401);
      expect((await app.inject({ ...request, payload, headers: { "x-user": "reader" } })).statusCode).toBe(403);
      expect((await app.inject({ ...request, payload: coordinates, headers: { "x-user": "operator" } })).statusCode).toBe(400);
      expect(requestModelRecovery).not.toHaveBeenCalled();
      const response = await app.inject({ ...request, payload, headers: { "x-user": "operator" } });
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ status: "queued" });
      expect(requestModelRecovery).toHaveBeenCalledTimes(1);
      const recorded = requestModelRecovery.mock.calls[0]?.[0];
      expect(recorded).toMatchObject({ ...coordinates, authorizedBy: "operator" });
      expect(recorded?.now).toBeInstanceOf(Date);
      expect(retryFailed).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  test("recover all requires an operator and explicit billable authorization for one server-wide request", async () => {
    const { app, report, recovery } = fixture();
    const url = "/api/admin/memory-recovery";
    const method = "POST" as const;
    const headers = { "x-user": "operator" };
    const payload = { requestId: report.requestId, confirmBillableRerun: true };
    try {
      expect((await app.inject({ method, url, payload })).statusCode).toBe(401);
      expect((await app.inject({ method, url, payload, headers: { "x-user": "reader" } })).statusCode).toBe(403);
      expect((await app.inject({ method, url, headers, payload: { ...payload, confirmBillableRerun: false } })).statusCode).toBe(400);
      expect((await app.inject({ method, url, headers, payload: { ...payload, roomId: "any" } })).statusCode).toBe(400);
      expect(recovery.request).not.toHaveBeenCalled();
      const read = await app.inject({ url, headers: { "x-user": "reader" } });
      expect(read.json()).toEqual({ run: report });
      const partial = await app.inject({ url: url + "?progress=1", headers: { "x-user": "reader" } });
      expect(partial.json<{ run: MemoryRecoveryRun }>().run.reflectionExecution).toBeUndefined();
      const current = await app.inject({ url: url + "?progress=1&execution=1", headers: { "x-user": "reader" } });
      expect(current.json<{ run: MemoryRecoveryRun }>().run.reflectionExecution).toMatchObject({ completed: 2, total: 5 });
      expect(partial.json<{ run: MemoryRecoveryRun }>().run.progress).toEqual({ reflection: { queued: 5, held: 1, revisiting: true } });
      expect((await app.inject({ method, url, headers, payload })).json()).toEqual(report);
      expect(recovery.request.mock.calls[0]?.[0]).toMatchObject({ requestId: report.requestId, authorizedBy: "operator" });
      expect(recovery.request.mock.calls[0]?.[0].now).toBeInstanceOf(Date);
    } finally { await app.close(); }
  });

  test("operations permission invokes only the safe repository retry", async () => {
    const { app, retryFailed } = fixture();
    try {
      const result = await app.inject({ method: "POST", url: "/api/admin/memory-retry", headers: { "x-user": "operator" } });
      expect(result.statusCode).toBe(200);
      expect(result.json<{ requested: number }>()).toEqual({ requested: 2 });
      expect(retryFailed).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });
});
