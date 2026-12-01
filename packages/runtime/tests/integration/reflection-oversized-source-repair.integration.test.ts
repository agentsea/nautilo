import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  namespaces,
  rooms,
  sessionMessages,
  sessions,
  users,
  type DirectDatabase,
} from "@nautilo/db";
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

describePostgres("Reflection oversized source repair PostgreSQL path", () => {
  test("settles an intact oversized canonical Message without a model call", async () => {
    if (connectionString === undefined) throw new Error("missing integration database URL");
    process.env["DB_DIRECT_CONNECTION"] = connectionString;
    const db = getDirectDb();
    const rollback = new Error("rollback oversized Reflection source fixture");
    let outcome: unknown;
    try {
      await db.transaction(async (tx) => {
        const ownerId = randomUUID();
        const namespaceId = randomUUID();
        const roomId = randomUUID();
        const sessionId = randomUUID();
        const suffix = randomUUID();
        await tx.insert(users).values({
          id: ownerId,
          name: "Reflection source fixture",
          email: `reflection-source-${suffix}@test.local`,
        });
        await tx.insert(namespaces).values({
          id: namespaceId,
          scope: "private",
          label: "Reflection source fixture",
        });
        await tx.insert(rooms).values({
          id: roomId,
          ownerId,
          type: "private",
          label: "Reflection source fixture",
          graphThreadId: `reflection-source:${suffix}`,
          namespaceId,
          humanActorIds: [],
        });
        await tx.insert(sessions).values({
          id: sessionId,
          threadId: `reflection-source:${suffix}`,
          ownerId,
          roomId,
        });
        const content = "oversized canonical source ".repeat(400);
        expect(new TextEncoder().encode(content).byteLength).toBeGreaterThan(8_192);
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
                    humanRefs: [ownerId],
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
        let modelCalls = 0;
        const resolver = new ExactGroundedDependencyLossResolver({
          repository: {} as never,
          eligibility: {} as never,
          source,
          invalidation: {
            async admit() {
              throw new Error("intact oversized source was falsely invalidated");
            },
          },
          statements: {
            async rewrite() {
              modelCalls += 1;
              return { status: "unavailable" as const };
            },
          },
        });
        outcome = await resolver.resolve({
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
              sourceDependencies: [dependency],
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
              humanRefs: [ownerId],
              includesPublicBoundary: false,
            },
            readBindingRef: bindingRef,
            searchBindingRef: bindingRef,
            publicationBindingRef: bindingRef,
          },
          maxVisitedRecords: 16,
        });
        expect(modelCalls).toBe(0);
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
    expect(outcome).toEqual({ status: "stable" });
  }, 15_000);
});
