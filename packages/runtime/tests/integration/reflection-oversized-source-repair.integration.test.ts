import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  actors,
  eq,
  namespaces,
  rooms,
  sessionMessages,
  sessions,
  users,
  type DirectDatabase,
} from "@nautilo/db";
import { DurableSleepSourceOwnerDisabledError } from "@nautilo/reflection";
import { ExactGroundedDependencyLossResolver } from "@nautilo/reflection-bridge/server";

import {
  SelectedRoomLocalSourceAdapter,
  createDirectDatabaseOrdinaryRoomSourceQueries,
  createHmacOrdinarySourceFingerprintPort,
  reflectionMessageSourceFingerprint,
} from "../../src/reflection/canonical-room-sources";
import { closeDirectDb, getDirectDb } from "./helpers";

const connectionString = process.env["NAUTILO_REFLECTION_LIVENESS_TEST_DATABASE_URL"];
const describePostgres = connectionString === undefined ? describe.skip : describe;
if (connectionString !== undefined && !/test|cruft|qa/iu.test(connectionString)) {
  throw new Error("Reflection source integration refuses a non-test-looking database URL");
}

afterAll(async () => {
  await closeDirectDb();
});

describePostgres("Reflection same-room Message repair PostgreSQL path", () => {
  test.each([
    ["oversized", "stable", 0, 0],
    ["enabled", "partial_loss", 1, 1],
    ["already disabled", "source_owner_disabled", 0, 0],
    ["disabled before dispatch", "unavailable", 1, 0],
  ] as const)("checks the canonical source owner and dispatch for %s", async (scenario, status, rewrites, calls) => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    const db = getDirectDb();
    const rollback = new Error("rollback oversized Reflection source fixture");
    try {
      await db.transaction(async (tx) => {
        const ownerId = randomUUID();
        const viewerId = randomUUID();
        const viewerActorId = randomUUID();
        const namespaceId = randomUUID();
        const roomId = randomUUID();
        const sessionId = randomUUID();
        const suffix = randomUUID();
        await tx.insert(users).values([{
          id: ownerId,
          name: "Reflection source fixture",
          email: `reflection-source-${suffix}@test.local`,
          disabledAt: scenario === "already disabled" ? new Date() : null,
        }, {
          id: viewerId, name: "Current viewer", email: `reflection-viewer-${suffix}@test.local`,
        }]);
        await tx.insert(actors).values({ id: viewerActorId, ownerId: viewerId, displayName: "Current viewer" });
        await tx.insert(namespaces).values({
          id: namespaceId,
          scope: "private",
          label: "Reflection source fixture",
        });
        await tx.insert(rooms).values({
          id: roomId,
          ownerId: viewerId,
          type: "private",
          label: "Reflection source fixture",
          graphThreadId: `reflection-source:${suffix}`,
          namespaceId,
          humanActorIds: [viewerActorId],
        });
        await tx.insert(sessions).values({
          id: sessionId,
          threadId: `reflection-source:${suffix}`,
          ownerId,
          roomId,
        });
        const content = scenario === "oversized" ? "oversized canonical source ".repeat(400) : "Synthetic surviving Message.";
        const [message] = await tx.insert(sessionMessages).values({
          sessionId,
          role: "user",
          content,
          editRevision: 3,
        }).returning({ id: sessionMessages.id });
        if (message === undefined) throw new Error("missing oversized Message fixture");
        const dependency = {
          sourceKind: "message",
          logicalSourceRef: `message:${message.id}`,
          observedRevision: "3",
          observedContentFingerprint: reflectionMessageSourceFingerprint({
            id: message.id,
            editRevision: 3,
            content,
          }),
          terminalAuthorityLeafHandle: namespaceId,
          authorityBearing: true,
        } as const;
        const dependencies = [dependency];
        if (scenario !== "oversized") {
          // One separately edited source forces the parent to request a rewrite.
          const [edited] = await tx.insert(sessionMessages).values({
            sessionId, role: "user", content: "Edited synthetic Message.", editRevision: 4,
          }).returning({ id: sessionMessages.id });
          if (!edited) throw new Error("missing edited Message fixture");
          dependencies.push({ ...dependency, logicalSourceRef: `message:${edited.id}` });
        }
        const bindingRef = `journal:namespace:${namespaceId}:ordinary:v1`;
        const source = new SelectedRoomLocalSourceAdapter({
          selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
          bindings: {
            resolve: async (candidate) => candidate === bindingRef
              ? { roomId, namespaceId }
              : null,
            resolveRoom: async (candidate) => candidate === roomId
              ? { roomId, namespaceId }
              : null,
            resolveNamespace: async (candidate) => candidate === namespaceId
              ? {
                  roomId,
                  namespaceId,
                  bindingRef,
                  audience: {
                    humanRefs: [viewerActorId],
                    includesPublicBoundary: false,
                  },
                }
              : null,
          },
          ordinary: createDirectDatabaseOrdinaryRoomSourceQueries(
            tx as unknown as DirectDatabase,
          ),
          fingerprints: createHmacOrdinarySourceFingerprintPort(
            new Uint8Array(32).fill(17),
          ),
        });
        let rewriteRequests = 0;
        let modelCalls = 0;
        const resolver = new ExactGroundedDependencyLossResolver({
          repository: {} as never,
          eligibility: {} as never,
          source,
          invalidation: {
            async admit() {
              if (scenario === "oversized") throw new Error("intact oversized source was falsely invalidated");
            },
          },
          statements: {
            async rewrite(request) {
              rewriteRequests++;
              expect(request.remainingSupportStatements).toEqual([content]);
              if (scenario === "disabled before dispatch") {
                await tx.update(users).set({ disabledAt: new Date() }).where(eq(users.id, ownerId));
              }
              if (!await request.assertEvidenceCurrent({ humanRefs: [viewerActorId], includesPublicBoundary: false })) {
                return { status: "unavailable" };
              }
              modelCalls++;
              return { status: "available", statement: "A synthetic statement supported by the surviving Message.", modelCalls: 1 };
            },
          },
        });
        const resolution = resolver.resolve({
          claim: {
            logicalObjectRef: "record:oversized-message-parent",
            generation: 1,
            recordRef: "record:oversized-message-parent",
            changeReason: "dependency_lost",
            stage: "organization",
            leaseToken: "lease:oversized-message-parent",
          },
          record: {
            recordRef: "record:oversized-message-parent",
            semantic: {
              observedContentFingerprint: "sha256:parent",
              posture: "derived",
              statement: "A summary grounded in one long canonical Message.",
              sourceDependencies: dependencies,
              anchors: [{ anchorRef: roomId, kind: "room", role: "origin" }],
              childRecordRefs: [],
              producer: { producerRef: "organizer", policyVersion: "v1" },
              terminalAuthorityLeafHandles: [namespaceId],
            },
            lifecycle: "current",
            structuralHeight: 1,
            processingGeneration: 1,
          },
          binding: {
            roomAnchorRef: roomId,
            invocationAudience: {
              humanRefs: [viewerActorId],
              includesPublicBoundary: false,
            },
            readBindingRef: bindingRef,
            searchBindingRef: bindingRef,
            publicationBindingRef: bindingRef,
          },
          maxVisitedRecords: 16,
        });
        if (status === "source_owner_disabled") {
          expect(await resolution.catch((error: unknown) => error)).toBeInstanceOf(DurableSleepSourceOwnerDisabledError);
        } else {
          expect((await resolution).status).toBe(status);
        }
        expect(modelCalls).toBe(calls);
        expect(rewriteRequests).toBe(rewrites);
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  }, 15_000);
});
