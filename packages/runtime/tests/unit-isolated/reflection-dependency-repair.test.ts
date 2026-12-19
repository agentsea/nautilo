import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { rejects } from "node:assert/strict";
import * as db from "@nautilo/db";
import * as trust from "@nautilo/trust";
import {
  DualModeRecordRepository, OrdinaryCrossRoomOrganizerPartition, OrganizerProposalPublisher,
  PostgresAuthorityProjectionStore, PostgresCurrentRecordPublicationBinding, PostgresGroundedDependencyRecordState,
  PostgresSemanticWorkStore, ProjectedAuthorityEligibility,
} from "@nautilo/reflection-bridge/server";
import {
  DurableSleepOrganizationUnavailableError, type DurableSleepClaim, type DurableSleepSemanticPort,
} from "@nautilo/reflection";
import type { DurableRecordEnvelope } from "@nautilo/reflection/durable";

const namespaceId = "44c58725-01ef-4ddb-84ad-fb53fbc26e28";
const roomId = "room:origin";
const binding = `journal:namespace:${namespaceId}:ordinary:v1`;
const audience = { namespaceId, humanActorIds: ["human:one"], isPublicNamespaceBoundary: false };
const claim: DurableSleepClaim = {
  logicalObjectRef: "parent", recordRef: "parent", generation: 8, leaseToken: "repair",
  changeReason: "dependency_lost", stage: "organization",
};
const parent: DurableRecordEnvelope = {
  recordRef: "parent", processingGeneration: 1, lifecycle: "current", structuralHeight: 1,
  semantic: {
    posture: "derived", statement: "Obsolete predecessor text", observedContentFingerprint: "sha256:parent",
    anchors: [{ kind: "room", role: "origin", anchorRef: roomId }],
    producer: { producerRef: "organizer", policyVersion: "v1" },
    childRecordRefs: ["retired"], sourceDependencies: [], terminalAuthorityLeafHandles: [namespaceId],
  },
};
const child: DurableRecordEnvelope = {
  ...parent, recordRef: "child", structuralHeight: 0,
  semantic: { ...parent.semantic, childRecordRefs: [], statement: "Verified replacement support" },
};

let mode: "allowed" | "revoked" | "blocked" | "lost-lease" | "changed-child" | "dirty" = "allowed";
const prompts: string[] = [];
mock.module("@nautilo/trust", () => ({
  ...trust, findRoomByNamespaceId: async () => ({ roomId, humanActorIds: audience.humanActorIds }),
  getRoomWithAccess: async () => audience,
  getReflectionRoomWithAccess: async () => mode === "revoked" ? null : audience,
}));
mock.module("@nautilo/db", () => ({
  ...db, resolveModelAttemptReplaySafety: async () => ({ decision: "allow" }),
}));
let wirePending = false;
mock.module("../../src/stenographer/model-invoker", () => ({
  mapModelFailure: () => "unknown",
  createRoomSideModelInvoker: (input: {roomId: string; assertCurrent(): Promise<void>; beforeProviderDispatch(): Promise<void>}) => async (prompt: string) => {
    expect(input.roomId).toBe(roomId);
    await input.assertCurrent();
    wirePending = true;
    await input.beforeProviderDispatch();
    prompts.push(prompt);
    return JSON.stringify({ statement: "Repaired statement" });
  },
}));
const { createProductionReflectionMemoryRuntime, REFLECTION_SEMANTIC_RUNTIME_POLICY_V1 } =
  await import("../../src/reflection/production-reflection-memory");
afterAll(() => mock.restore());

test("ordinary dependency repair routes through the unprojected parent without exposing it", async () => {
  spyOn(PostgresSemanticWorkStore.prototype, "isClaimCurrent").mockImplementation(async () =>
    !wirePending || mode !== "lost-lease");
  spyOn(PostgresCurrentRecordPublicationBinding.prototype, "read").mockImplementation(async ref => ({
    originPublicationBindingRef: binding, currentAccessBindingRefs: [binding], representationGeneration: 1,
    authorityProjectionGeneration: ref === "parent" ? null : 2,
  }));
  spyOn(PostgresAuthorityProjectionStore.prototype, "readCurrent").mockImplementation(async () =>
    mode === "dirty" ? { processingState: "dirty" } as never : null);
  spyOn(PostgresAuthorityProjectionStore.prototype, "isImmediatelyBlocked").mockImplementation(async request =>
    mode === "blocked" && request.terminalAuthorityLeafHandles?.includes(namespaceId) ? "blocked" : null);
  spyOn(DualModeRecordRepository.prototype, "read").mockImplementation(async ({ recordRef }) => ({
    status: "available", record: recordRef === "parent" ? parent : child,
  }));
  spyOn(PostgresGroundedDependencyRecordState.prototype, "readState").mockImplementation(async ref => ({
    status: "available", disposition: "available", lifecycle: ref === "retired" ? "resolved" : "current",
    processingGeneration: ref === "retired" ? 2 : 1,
  }));
  spyOn(PostgresGroundedDependencyRecordState.prototype, "readSuccessors").mockResolvedValue({
    status: "available", complete: true, successorRecordRefs: ["child"],
  });
  spyOn(ProjectedAuthorityEligibility.prototype, "check").mockImplementation(async ({ recordRef }) =>
    recordRef === "child" && !(wirePending && mode === "changed-child")
      ? { status: "eligible" } : { status: "unavailable", reason: "not_eligible" });
  spyOn(OrdinaryCrossRoomOrganizerPartition.prototype, "planDependencyLoss").mockImplementation(async request => {
    expect(request.modelExposureDependencies.map(d => d.kind === "record" && d.recordRef)).toEqual(["child"]);
    return { status: "planned", plan: { predecessorOnlyRecordRef: "parent" } as never };
  });
  const publish = spyOn(OrganizerProposalPublisher.prototype, "apply").mockResolvedValue({
    status: "applied", operation: "supersede_parent", replayed: false, usage: { modelCalls: 0 },
    changedRecord: { recordRef: "repaired" },
  } as never);
  let semantic!: DurableSleepSemanticPort;
  const runtime = await createProductionReflectionMemoryRuntime({
    db: { $client: { unsafe: async (query: string) => {
      if (!query.includes("current_user")) throw new Error("unexpected database access");
      return [{ current_role: "nautilo", session_role: "nautilo" }];
    } } } as unknown as db.DirectDatabase,
    selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
    commitmentKey: new Uint8Array(32).fill(7), maintenanceGate: { isAcceptingWork: async () => true },
    resolveModelId: () => "test:repair",
    bindSemanticDataOperations({ work, ordinary }) {
      semantic = ordinary;
      return { work, semantic };
    },
  });
  const resolve = () => semantic.resolveDependencyLoss({
    claim, idempotencyKey: "repair:parent", budget: REFLECTION_SEMANTIC_RUNTIME_POLICY_V1.budget.hierarchy,
  });
  expect(await resolve()).toMatchObject({ status: "applied", outcome: "partial_replacement" });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(child.semantic.statement);
  expect(prompts[0]).not.toContain(parent.semantic.statement);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(await runtime.readMemoryEvidenceRecord({ kind: "record", recordRef: "parent",
    observedProcessingGeneration: 1, terminalAuthorityLeafHandles: [namespaceId] })).toBeNull();
  for (mode of ["revoked", "blocked", "dirty", "lost-lease", "changed-child"] as const) {
    wirePending = false;
    await rejects(resolve, DurableSleepOrganizationUnavailableError);
  }
  expect(prompts).toHaveLength(1);
  expect(publish).toHaveBeenCalledTimes(1);
});
