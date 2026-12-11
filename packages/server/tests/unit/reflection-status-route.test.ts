import { describe, expect, mock, test } from "bun:test";
import Fastify from "fastify";
import {
  EMPTY_REFLECTION_SEMANTIC_LATENCY,
  reflectionAdminStatusSchema,
  type ReflectionAdminStatus,
  type ReflectionProtectedAuthorityStatus,
} from "@nautilo/types";
import {
  REFLECTION_STATUS_WINDOW_MS,
  reflectionStatusRoutes,
  type ReflectionStatusQueryInput,
} from "../../src/routes/reflection-status";

const NOW = new Date("2026-08-14T12:00:00.000Z");

function fixture(): ReflectionAdminStatus {
  return {
    generatedAt: NOW.toISOString(),
    window: {
      since: new Date(NOW.getTime() - REFLECTION_STATUS_WINDOW_MS).toISOString(),
      until: NOW.toISOString(),
    },
    health: "healthy",
    scheduler: {
      state: "cooldown", pauseReason: null, recoveryIntervalMs: 15_000,
      nextEligiblePollAt: "2026-08-14T12:00:15.000Z",
      lastPoll: {
        elapsedMs: 120, claims: 2, databaseWork: 6, modelCalls: 1,
        modelFailures: 0, authorityElapsedMs: 10, searchProjectionElapsedMs: 20,
        candidateElapsedMs: 30, modelElapsedMs: 50, publicationElapsedMs: 10,
        deterministicNoChanges: 0,
        sameRoomPlans: 1,
        crossRoomPlans: 1,
        sameRoomCompletions: 1,
        crossRoomCompletions: 1,
        candidatesOpened: 3,
        unsupportedAuthorityShapes: 0,
        stalePlans: 0,
        capacityOutcomes: 0,
        noEffectiveAudience: 0,
        protectedExecutionUnavailable: 0,
      },
      window: { polls: 2, admitted: 2, completed: 2, created: 1 },
      backlog: { size: 0, oldestAgeMs: 0 },
      latency: EMPTY_REFLECTION_SEMANTIC_LATENCY,
      amplification: "normal",
    },
    current: {
      totalRecords: 4, backlog: 0, due: 0, claimed: 0, checkpointed: 0,
      deferred: 0, complete: 4, quarantined: 0, recoveryEligible: 0,
      maximumRecoveryRound: 0, staleLeases: 0,
      oldestOverdueMs: 0, maximumAttempts: 1, currentParentViolations: 0,
    },
    stages: { authorityProjection: 0, searchProjection: 0, organization: 4 },
    projections: { availableRecords: 4, current: 4, pending: 0, incompatible: 0 },
    last24h: { completedWork: 4, syntheticParentsCreated: 1 },
    lastCompletedAt: NOW.toISOString(),
    nextRecoveryAt: null,
    currentFailures: [],
  };
}

function app(
  queryStatus = mock(async (_input: ReflectionStatusQueryInput) => fixture()),
  queryAuthorityStatus?: (
    input: ReflectionStatusQueryInput,
  ) => Promise<ReflectionProtectedAuthorityStatus>,
) {
  const server = Fastify();
  server.decorateRequest("sessionUserId", null);
  server.addHook("preHandler", async (request) => {
    const user = request.headers["x-test-user"];
    request.sessionUserId = typeof user === "string" ? user : null;
  });
  reflectionStatusRoutes(server, {
    queryStatus,
    ...(queryAuthorityStatus === undefined ? {} : { queryAuthorityStatus }),
    now: () => new Date(NOW),
    hasCapability: async (userId) => userId === "owner",
  });
  return { server, queryStatus };
}

describe("GET /api/admin/reflection-status", () => {
  test("requires authentication and read_server_settings", async () => {
    const { server } = app();
    expect((await server.inject({ method: "GET", url: "/api/admin/reflection-status" })).statusCode).toBe(401);
    expect((await server.inject({
      method: "GET", url: "/api/admin/reflection-status",
      headers: { "x-test-user": "guest" },
    })).statusCode).toBe(403);
  });

  test("returns the bounded content-free status window", async () => {
    const { server, queryStatus } = app();
    const response = await server.inject({
      method: "GET", url: "/api/admin/reflection-status",
      headers: { "x-test-user": "owner" },
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual(fixture());
    const input = queryStatus.mock.calls[0]?.[0] as ReflectionStatusQueryInput;
    expect(input.since.toISOString()).toBe(
      new Date(NOW.getTime() - REFLECTION_STATUS_WINDOW_MS).toISOString(),
    );
  });

  test("merges the optional protected authority projection", async () => {
    const queryAuthorityStatus = mock(async (_input: ReflectionStatusQueryInput) => ({
      dtoVersion: 1 as const,
      scope: "authority_maintenance_only" as const,
      current: {
        awaitingRecipient: "1",
        awaitingEligibleDeviceAndKeys: "2",
        readyOrRunning: "3",
        reconciliationPending: "4",
        retirementPending: "5",
        verifiedAuthority: "6",
        terminalOrStale: "7",
      },
      last24h: { verifiedAuthority: "8", terminalOrStale: "9" },
    }));
    const { server } = app(undefined, queryAuthorityStatus);
    const response = await server.inject({
      method: "GET", url: "/api/admin/reflection-status",
      headers: { "x-test-user": "owner" },
    });
    expect(response.statusCode).toBe(200);
    const body = reflectionAdminStatusSchema.parse(JSON.parse(response.body));
    expect(body.protectedAuthority?.current).toEqual({
      awaitingRecipient: "1",
      awaitingEligibleDeviceAndKeys: "2",
      readyOrRunning: "3",
      reconciliationPending: "4",
      retirementPending: "5",
      verifiedAuthority: "6",
      terminalOrStale: "7",
    });
    expect(queryAuthorityStatus).toHaveBeenCalledTimes(1);
  });

  test("adds content-free recovery evidence only when requested", async () => {
    const queryRecoveryStatus = mock(async () => ({
      providerSucceededResultMissing: 2,
      resumedFromSavedProposal: 3,
      quarantinedByReason: { invalidSelection: 0, missingAuthority: 0, journalCapacity: 4 },
    }));
    const server = Fastify();
    server.decorateRequest("sessionUserId", null);
    server.addHook("preHandler", async (request) => { request.sessionUserId = "owner"; });
    reflectionStatusRoutes(server, {
      queryStatus: async () => ({ ...fixture(), unresolvedProviderOutcomes: 4, retiredProviderOutcomes: 91 }),
      queryRecoveryStatus,
      now: () => new Date(NOW),
      hasCapability: async () => true,
    });
    try {
      const ordinary = await server.inject({ method: "GET", url: "/api/admin/reflection-status" });
      expect(ordinary.statusCode).toBe(200);
      expect(queryRecoveryStatus).not.toHaveBeenCalled();
      const recovery = await server.inject({ method: "GET", url: "/api/admin/reflection-status?recovery=1" });
      expect(ordinary.json()).not.toHaveProperty("retiredProviderOutcomes");
      expect(recovery.json()).not.toHaveProperty("retiredProviderOutcomes");
      expect(recovery.json()).not.toHaveProperty("quarantinedByReason.journalCapacity");
      expect(recovery.statusCode).toBe(200);
      expect(recovery.json()).toMatchObject({
        unresolvedProviderOutcomes: 4,
        providerSucceededResultMissing: 2,
        resumedFromSavedProposal: 3,
      });
      expect(queryRecoveryStatus).toHaveBeenCalledTimes(1);
      const history = await server.inject({ method: "GET", url: "/api/admin/reflection-status?recovery=1&retired=1&journalCapacity=1" });
      expect(history.json()).toMatchObject({ unresolvedProviderOutcomes: 4, retiredProviderOutcomes: 91,
        quarantinedByReason: { journalCapacity: 4 } });
    } finally { await server.close(); }
  });

  test("only returns disabled-owner counts to clients that requested them", async () => {
    const server = Fastify();
    server.decorateRequest("sessionUserId", null);
    server.addHook("preHandler", async request => { request.sessionUserId = "owner"; });
    reflectionStatusRoutes(server, {
      hasCapability: async () => true,
      queryStatus: async () => {
        const status = fixture();
        return { ...status, current: { ...status.current, disabledOwnerHolds: 2 },
          projections: { ...status.projections, pendingDisabledOwner: 1 } };
      },
    });
    try {
      const legacy = await server.inject({ method: "GET", url: "/api/admin/reflection-status?recovery=1" });
      expect(legacy.statusCode).toBe(200);
      expect(legacy.json()).not.toHaveProperty("current.disabledOwnerHolds");
      expect(legacy.json()).not.toHaveProperty("projections.pendingDisabledOwner");
      const current = await server.inject({ method: "GET", url: "/api/admin/reflection-status?recovery=1&ownerHolds=1" });
      expect(current.json()).toMatchObject({ current: { disabledOwnerHolds: 2 }, projections: { pendingDisabledOwner: 1 } });
    } finally { await server.close(); }
  });

  test("negotiates assessment reasons independently and isolates diagnostic errors", async () => {
    const reasons = { disabledSourceOwner: 2, incompleteSourceExposure: 1, requiresOrganizer: 0, limited: false };
    let fail = false;
    const query = mock(async () => {
      if (fail) throw Error("unavailable");
      return reasons;
    });
    const server = Fastify();
    server.decorateRequest("sessionUserId", null);
    server.addHook("preHandler", async request => { request.sessionUserId = "owner"; });
    reflectionStatusRoutes(server, {
      queryStatus: async () => fixture(), hasCapability: async () => true, queryAssessmentReasons: query,
    });
    try {
      for (const suffix of ["?assessment=1", "?recovery=1&retired=1"]) {
        const response = await server.inject({ method: "GET", url: "/api/admin/reflection-status" + suffix });
        expect(response.json()).not.toHaveProperty("assessmentReasons");
      }
      expect(query).not.toHaveBeenCalled();
      const url = "/api/admin/reflection-status?recovery=1&assessment=1";
      const extended = await server.inject({ method: "GET", url });
      expect(reflectionAdminStatusSchema.parse(extended.json()).assessmentReasons).toEqual(reasons);
      fail = true;
      const response = await server.inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      expect(response.json()).not.toHaveProperty("assessmentReasons");
    } finally { await server.close(); }
  });

  test("preserves canonical health and hold counts when optional recovery evidence fails", async () => {
    const server = Fastify();
    server.decorateRequest("sessionUserId", null);
    server.addHook("preHandler", async request => { request.sessionUserId = "owner"; });
    const ordinary = { ...fixture(), unresolvedProviderOutcomes: 4 };
    let malformed = false;
    reflectionStatusRoutes(server, {
      queryStatus: async () => ordinary,
      queryRecoveryStatus: async () => {
        if (malformed) return { providerSucceededResultMissing: -1 };
        throw new Error("sensitive diagnostic data");
      },
      hasCapability: async () => true,
    });
    try {
      for (const value of [false, true]) {
        malformed = value;
        const response = await server.inject({ method: "GET", url: "/api/admin/reflection-status?recovery=1" });
        expect(response.statusCode).toBe(200);
        expect(reflectionAdminStatusSchema.parse(response.json())).toEqual(ordinary);
      }
    } finally { await server.close(); }
  });

  test("rejects extra identity or content fields", async () => {
    const { server } = app(mock(async () => ({
      ...fixture(),
      recordId: "private-record",
    }) as unknown as ReflectionAdminStatus));
    const response = await server.inject({
      method: "GET", url: "/api/admin/reflection-status",
      headers: { "x-test-user": "owner" },
    });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("private-record");
  });

  test("redacts repository exceptions", async () => {
    const { server } = app(mock(async () => {
      throw new Error("private source body");
    }));
    const response = await server.inject({
      method: "GET", url: "/api/admin/reflection-status",
      headers: { "x-test-user": "owner" },
    });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("private source body");
  });
});
