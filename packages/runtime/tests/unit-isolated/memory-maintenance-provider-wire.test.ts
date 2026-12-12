/** Exercise the Journal and Reflection model adapters with a local wire fixture. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { installPersonalLlmAttemptOwner } from "../../../agent/src/usage/personal-llm-attempt-owner";
import { installSurplusCatalogFixture } from "../../../agent/tests/helpers/surplus-catalog-fixture";
import { resetSurplusModelCatalog } from "../../../agent/src/providers/surplus-catalog";

type Lane = Readonly<{
  name: "Journal" | "Journal compaction" | "Reflection";
  callType: "room_stenographer" | "room_event_compaction" | "room_reflection";
  operationId: string;
}>;
const LANES: readonly Lane[] = [
  { name: "Journal", callType: "room_stenographer", operationId: "journal-operation" },
  { name: "Journal compaction", callType: "room_event_compaction", operationId: "journal-compaction-operation" },
  { name: "Reflection", callType: "room_reflection", operationId: "reflection-operation" },
];
const MODEL_ID = "openai:gpt-5.6-sol";

const surplusBegins: Array<Record<string, unknown>> = [];
const surplusSettlements: Array<Record<string, unknown>> = [];
const surplusReceipts: Array<Record<string, unknown>> = [];
let preferSurplus = true;
const directSettlements: Array<Record<string, unknown>> = [];
const directBegins: Array<Record<string, unknown>> = [];
const actualDb = await import("@nautilo/db");
mock.module("@nautilo/db", () => ({
  ...actualDb,
  beginSurplusLlmAttempt: async (input: Record<string, unknown>) => { surplusBegins.push(input); },
  settleSurplusLlmAttempt: async (input: Record<string, unknown>) => { surplusSettlements.push(input); },
  attachSurplusRequestReceipt: async (input: Record<string, unknown>) => { surplusReceipts.push(input); },
  beginServiceLlmAttempt: async (input: Record<string, unknown>) => { directBegins.push(input); },
  settleServiceLlmAttempt: async (input: Record<string, unknown>) => { directSettlements.push(input); },
  getCachedServerModelConfigRow: () => ({ preferSurplus }),
  kickServerModelConfigRefresh: () => {},
}));
mock.module("../../../agent/src/utils/resolve-fallback-policy", () => ({
  resolveFallbackPolicy: async () => ({ enabled: false, chain: [] }),
}));
const actualModelHealth = await import("../../../agent/src/utils/model-health");
mock.module("../../../agent/src/utils/model-health", () => ({
  ...actualModelHealth,
  isModelHealthy: () => true,
  markModelInvokeFailure: () => {},
  clearHealthCache: () => {},
  checkModelHealth: async () => true,
  getHealthyModels: () => [],
}));

const { MemoryProviderOutcomeUnknownError } = await import("@nautilo/agent");
const { createRoomSideModelInvoker } = await import("../../src/stenographer/model-invoker");

const priorFetch = globalThis.fetch;
const priorEnv = Object.fromEntries([
  "OPENAI_API_KEY", "VENICE_API_KEY", "SURPLUS_API_KEY", "NAUTILO_TEST_MODE",
].map((key) => [key, process.env[key]]));
let uninstallAttemptOwner: (() => void) | undefined;

function completeResponse(text: string, index: number): Response {
  const frames = [{
    id: `maintenance-${index}`,
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-5.6-sol",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
  }, {
    id: `maintenance-${index}`,
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-5.6-sol",
    choices: [],
    usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13, buyer_cost_micro: 23 },
  }];
  return new Response(
    `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: {
      "content-type": "text/event-stream",
      "x-request-id": `maintenance-request-${index}`,
      "x-si-provider-family": "openai",
      "x-si-marketplace-attempts": "1",
      "x-si-buyer-cost-micro": "23",
    } },
  );
}

function wire(outcome: "success" | "ambiguous", text = "Synthetic maintenance result") {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string"
      ? JSON.parse(init.body) as Record<string, unknown>
      : {};
    calls.push({ path: new URL(target).pathname, body });
    if (outcome === "success") return completeResponse(text, calls.length);
    return new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("synthetic connection lost after receipt")); },
    }), {
      headers: {
        "content-type": "text/event-stream",
        "x-request-id": `maintenance-ambiguous-${calls.length}`,
        "x-si-provider-family": "openai",
        "x-si-marketplace-attempts": "1",
      },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function invoker(lane: Lane, fetchImpl: typeof fetch, beforeProviderDispatch?: () => Promise<void>) {
  return createRoomSideModelInvoker({
    modelId: MODEL_ID,
    roomId: "synthetic-room",
    laneKey: `room:synthetic-room:${lane.callType}`,
    callType: lane.callType,
    operationId: lane.operationId,
    surplusFetchImpl: fetchImpl,
    invocationPolicy: {
      maximumElapsedMs: 5_000,
      modelFallbackMode: "none",
      sameModelRetryMode: "none",
    },
    ...(beforeProviderDispatch === undefined ? {} : { beforeProviderDispatch }),
  });
}

beforeAll(async () => {
  process.env["OPENAI_API_KEY"] = "synthetic-openai-key";
  process.env["VENICE_API_KEY"] = "synthetic-venice";
  process.env["SURPLUS_API_KEY"] = "synthetic-surplus-key";
  delete process.env["NAUTILO_TEST_MODE"];
  await installSurplusCatalogFixture();
  uninstallAttemptOwner = installPersonalLlmAttemptOwner({
    ownerToken: "88888888-8888-4888-8888-888888888888",
  });
});

beforeEach(() => {
  surplusBegins.length = 0;
  surplusSettlements.length = 0;
  surplusReceipts.length = 0;
  directBegins.length = 0;
  directSettlements.length = 0;
  preferSurplus = true;
});

afterEach(() => { globalThis.fetch = priorFetch; });

afterAll(() => {
  globalThis.fetch = priorFetch;
  uninstallAttemptOwner?.();
  resetSurplusModelCatalog();
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  mock.restore();
});

describe("Journal and Reflection Surplus billing boundary", () => {
  for (const lane of LANES) {
    test(`${lane.name} persists one successful marketplace settlement`, async () => {
      const expected = `${lane.name} synthetic result`;
      const transport = wire("success", expected);
      const phases: string[] = [];
      const result = await invoker(lane, transport.fetchImpl, async () => { phases.push("authorized"); })(
        "Process synthetic maintenance input", undefined, () => { phases.push("dispatched"); },
      );
      expect(phases).toEqual(["authorized", "dispatched"]);

      expect(result).toBe(expected);
      expect(transport.calls).toHaveLength(1);
      expect(transport.calls[0]?.path).toBe("/v1/chat/completions");
      expect(surplusBegins).toHaveLength(1);
      expect(surplusBegins[0]).toMatchObject({
        callType: lane.callType,
        fundingKind: "service",
        userId: null,
        metadata: { operationId: lane.operationId },
      });
      expect(surplusReceipts).toHaveLength(1);
      expect(surplusSettlements).toHaveLength(1);
      expect(surplusSettlements[0]).toMatchObject({
        outcome: "succeeded", costState: "actual", actualCostUsd: 0.000023,
      });
      expect(directBegins).toEqual([]);
    });

    test(`${lane.name} rejects stale authority with zero provider calls and zero cost`, async () => {
      const transport = wire("success");
      const failure = await invoker(lane, transport.fetchImpl, async () => {
        throw new Error("synthetic authority changed");
      })("Process synthetic maintenance input").then(() => null, (error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect(transport.calls).toEqual([]);
      expect(surplusBegins).toHaveLength(1);
      expect(surplusSettlements).toHaveLength(1);
      expect(surplusSettlements[0]).toMatchObject({
        outcome: "failed", costState: "actual", actualCostUsd: 0,
      });
      expect(directBegins).toEqual([]);
    });

    test(`${lane.name} quarantines an acknowledged ambiguous wire without direct replay`, async () => {
      const transport = wire("ambiguous");
      const failure = await invoker(lane, transport.fetchImpl)("Process synthetic maintenance input")
        .then(() => null, (error: unknown) => error);

      expect(failure).toBeInstanceOf(MemoryProviderOutcomeUnknownError);
      expect(transport.calls).toHaveLength(1);
      expect(surplusBegins).toHaveLength(1);
      expect(surplusReceipts).toHaveLength(1);
      expect(surplusSettlements).toHaveLength(1);
      expect(surplusSettlements[0]).toMatchObject({ outcome: "unknown", costState: "pending" });
      expect(directBegins).toEqual([]);
    });
  }
});

describe("single Reflection recovery at provider dispatch", () => {
  for (const [route, modelId] of [
    ["Surplus", MODEL_ID], ["OpenAI", MODEL_ID], ["Venice", "venice:minimax-m3-preview"],
  ] as const) {
    test(`${route} sends zero requests when authority changes during routing`, async () => {
      preferSurplus = route === "Surplus";
      const transport = wire("success");
      globalThis.fetch = transport.fetchImpl;
      const checks: string[] = [];
      const invoke = createRoomSideModelInvoker({
        modelId, roomId: "synthetic-room", laneKey: "synthetic-recovery",
        callType: "room_reflection", operationId: "single-summary-recovery",
        surplusFetchImpl: transport.fetchImpl,
        invocationPolicy: { maximumElapsedMs: 5_000, modelFallbackMode: "none", sameModelRetryMode: "none" },
        assertCurrent: async () => {
          expect(directBegins.length + surplusBegins.length).toBe(0);
          checks.push("admission");
        },
        beforeProviderDispatch: async () => {
          checks.push("dispatch");
          throw new Error("single-summary source authority changed");
        },
      });
      const failure = await invoke("Synthetic summary evidence").then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(checks).toEqual(["admission", "dispatch"]);
      expect(transport.calls).toHaveLength(0);
      expect(directBegins.length + surplusBegins.length).toBe(1);
    });
  }
});

describe("direct provider maintenance wires", () => {
  for (const [provider, modelId] of [["openai", MODEL_ID], ["venice", "venice:minimax-m3-preview"]] as const) {
    for (const lane of LANES) {
      test(`${provider} preserves the service payer and the exact ${lane.name} response`, async () => {
        preferSurplus = false;
        const result = lane.callType === "room_reflection" ? '{"operation":"no_change"}'
          : lane.callType === "room_event_compaction" ? "The synthetic summary." : '{"operations":[]}';
        const endpoints: string[] = [];
        globalThis.fetch = (async (url, init) => {
          const request = url instanceof Request
            ? new Request(url, init)
            : new Request(url.toString(), init);
          endpoints.push(new URL(request.url).hostname);
          const payload = await request.json() as { stream?: boolean; model: string };
          const choice = { index: 0, finish_reason: "stop" };
          const message = { role: "assistant", content: result };
          const metadata = { id: "fixture", model: payload.model, created: 1, usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } };
          if (payload.stream) {
            const chunk = { ...metadata, object: "chat.completion.chunk", choices: [{ ...choice, delta: message }] };
            return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
          }
          return Response.json({ ...metadata, object: "chat.completion", choices: [{ ...choice, message }] });
        }) as typeof fetch;
        const invoke = createRoomSideModelInvoker({
          modelId, roomId: "synthetic-room", laneKey: "synthetic-lane",
          callType: lane.callType, operationId: lane.operationId,
          invocationPolicy: { maximumElapsedMs: 5_000, modelFallbackMode: "none", sameModelRetryMode: "none" },
        });
        let dispatched = 0;
        expect(await invoke("Synthetic maintenance evidence", undefined, () => { dispatched++; })).toBe(result);
        expect(dispatched).toBe(1);
        expect(endpoints).toEqual([provider === "openai" ? "api.openai.com" : "api.venice.ai"]);
        expect(directBegins).toHaveLength(1);
        expect(directBegins[0]).toMatchObject({ userId: null, roomId: "synthetic-room", callType: lane.callType });
        expect(directSettlements).toHaveLength(1);
        expect(directSettlements[0]).toMatchObject({ outcome: "succeeded" });
        expect(surplusBegins).toHaveLength(0);
      });
    }
  }
});
