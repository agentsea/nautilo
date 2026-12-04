import { describe, expect, test } from "bun:test";
import type {
  ProcessorTransformInput,
  ProcessorTransformOutput,
} from "@nautilo/lattice-crypto";
import {
  encodeMessagePayloadV2,
  encodeRoomEventPayloadV1,
  type RoomEventPayloadV1,
} from "@nautilo/lattice-bridge";
import type {
  DurableModelExposureDependency,
} from "@nautilo/reflection/durable";
import { decodeDurableRecordEnvelope } from "@nautilo/reflection-bridge/server";

import {
  runProtectedStenographerExtraction,
  type ProtectedStenographerExtractionPublicationPort,
} from "../../src/stenographer/protected-stenographer-extraction";
import type {
  ProtectedStenographerSourceBinding,
} from "../../src/stenographer/protected-source-loader";
import {
  fingerprintProtectedStenographerSourceBindings,
} from "../../src/stenographer/protected-source-loader";

const ROOM_ID = "10000000-0000-4000-8000-000000000001";
const NAMESPACE_ID = "20000000-0000-4000-8000-000000000001";
const BATCH_ID = "30000000-0000-4000-8000-000000000001";
const EVENT_ID = "40000000-0000-4000-8000-000000000001";
const CREATED_AT = "2026-08-04T12:00:00.000Z";

function fixture() {
  const opened: ProcessorTransformInput[] = [{
    objectId: "message-object-11",
    plaintext: encodeMessagePayloadV2({
      role: "user",
      content: "Remember the blue deployment.",
    }),
  }];
  const bindings: ProtectedStenographerSourceBinding[] = [{
    kind: "message",
    objectId: "message-object-11",
    source: "current",
    messageId: 11,
    editRevision: 0,
    createdAt: new Date(CREATED_AT),
    participantId: "human-alice",
    role: "user",
    conversationalBoundary: true,
  }];
  return { bindings, opened };
}

function oversizedJournalFixture() {
  const state = fixture();
  for (let sequence = 1; sequence <= 240; sequence += 1) {
    const eventId =
      `40000000-0000-4000-8000-${sequence.toString().padStart(12, "0")}`;
    const payload: RoomEventPayloadV1 = {
      eventId,
      roomId: ROOM_ID,
      namespaceId: NAMESPACE_ID,
      sequence,
      kind: "fact",
      statement: `journal event ${sequence}: ${"x".repeat(320)}`,
      supersedesEventId: null,
      resolvesEventId: null,
      sourceMessageIds: [11],
      sourceBatchId: BATCH_ID,
      batchLocalOrdinal: sequence - 1,
      extractorVersion: "m241-v1",
      createdAt: CREATED_AT,
    };
    const objectId = `journal-event-object-${sequence}`;
    state.bindings.push({
      kind: "event",
      objectId,
      status: "active",
      binding: {
        eventId,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sequence,
        kind: "fact",
        supersedesEventId: null,
        resolvesEventId: null,
        sourceMessageIds: [11],
        sourceBatchId: BATCH_ID,
        batchLocalOrdinal: sequence - 1,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
      },
    });
    state.opened.push({
      objectId,
      plaintext: encodeRoomEventPayloadV1(payload),
    });
  }
  return state;
}

function publicationPort(
  calls: string[],
  durableSnapshots: string[],
  attachResult:
    | "attached"
    | "duplicate"
    | "reconcile"
    | "stale"
    | "conflict" = "attached",
): ProtectedStenographerExtractionPublicationPort {
  return {
    reserve: (reservation) => {
      calls.push("reserve");
      durableSnapshots.push(JSON.stringify(reservation));
      return Promise.resolve("reserved");
    },
    markCryptoCommitted: (commit) => {
      calls.push("mark");
      durableSnapshots.push(JSON.stringify(commit));
      return Promise.resolve("marked");
    },
    attach: (attachment) => {
      calls.push("attach");
      durableSnapshots.push(JSON.stringify(attachment));
      return Promise.resolve(attachResult);
    },
  };
}

describe("protected Stenographer extraction", () => {
  test("publishes an oversized journal rebuild with only actually exposed event ancestry", async () => {
    const state = oversizedJournalFixture();
    const prompts: string[] = [];
    let admittedDependencies: readonly DurableModelExposureDependency[]
      | undefined;
    const calls: string[] = [];
    const result = await runProtectedStenographerExtraction({
      signal: new AbortController().signal,
      capability: {
        openInputs: () => Promise.resolve(state.opened),
        publishOutputs: (outputs) => {
          calls.push(`crypto:${outputs.length}`);
          return Promise.resolve();
        },
      },
      work: {
        requestId: "request-oversized-journal",
        workId: "stenographer-work-oversized-journal",
        workIdentityHash: new Uint8Array(32).fill(1),
        descriptorHash: new Uint8Array(32).fill(2),
        sourceBindingFingerprint:
          fingerprintProtectedStenographerSourceBindings(state.bindings),
        requiresContentRecheck: false,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sourceBatchId: BATCH_ID,
        rebuildGeneration: 7,
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 11,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
        bindings: state.bindings,
        outputSlots: [],
      },
      resolveParticipantDisplays: () => Promise.resolve([{
        participantId: "human-alice",
        displayLabel: "Alice",
      }]),
      admitModel: ({ dependencies }) => {
        admittedDependencies = dependencies;
        return Promise.resolve({
          modelId: "bound-model",
          assertCurrent: () => Promise.resolve(),
          invoke: (prompt) => {
            prompts.push(prompt);
            return Promise.resolve(JSON.stringify({
              operations: prompts.length === 1
                ? [{
                    op: "resolve",
                    eventSequence: "E1",
                    statement: "Attempt to target omitted context.",
                    sourceMessageIds: ["M1"],
                  }]
                : [],
            }));
          },
        });
      },
      publication: publicationPort(calls, []),
    });

    expect(result).toEqual({ status: "completed", outputCount: 0 });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("E1 | fact |");
    expect(prompts[0]).toContain("E240 | fact |");
    const logicalRefs = (admittedDependencies ?? []).map((dependency) =>
      dependency.kind === "source" ? dependency.logicalSourceRef : undefined
    );
    expect(logicalRefs).not.toContain(
      "journal-event:40000000-0000-4000-8000-000000000001",
    );
    expect(logicalRefs).toContain(
      "journal-event:40000000-0000-4000-8000-000000000240",
    );
    expect(calls).toEqual([
      "reserve",
      "crypto:0",
      "mark",
      "attach",
    ]);
  });

  test("admits the exact opened prompt before dispatch and retains its ancestry", async () => {
    const state = fixture();
    let published: Uint8Array | undefined;
    let currentChecks = 0;
    const result = await runProtectedStenographerExtraction({
      signal: new AbortController().signal,
      capability: {
        openInputs: () => Promise.resolve(state.opened),
        publishOutputs: (outputs) => {
          published = outputs[0]?.plaintext.slice();
          return Promise.resolve();
        },
      },
      work: {
        requestId: "request-admitted",
        workId: "stenographer-work-admitted",
        workIdentityHash: new Uint8Array(32).fill(1),
        descriptorHash: new Uint8Array(32).fill(2),
        sourceBindingFingerprint:
          fingerprintProtectedStenographerSourceBindings(state.bindings),
        requiresContentRecheck: false,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sourceBatchId: BATCH_ID,
        rebuildGeneration: 0,
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 11,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
        bindings: state.bindings,
        outputSlots: [{
          eventId: EVENT_ID,
          objectId: "journal-output-admitted",
        }],
      },
      resolveParticipantDisplays: () => Promise.resolve([{
        participantId: "human-alice",
        displayLabel: "Alice",
      }]),
      admitModel: ({ sources, dependencies }) => {
        expect(sources.currentMessages[0]?.payload.content)
          .toBe("Remember the blue deployment.");
        expect(dependencies).toHaveLength(1);
        expect(dependencies?.[0]).toMatchObject({
          kind: "source",
          sourceKind: "message",
          logicalSourceRef: "message:11",
          observedRevision: "0",
          terminalAuthorityLeafHandle: NAMESPACE_ID,
        });
        expect(
          dependencies?.[0]?.kind === "source"
            ? dependencies[0].observedContentFingerprint
            : undefined,
        ).toMatch(/^sha256:/);
        return Promise.resolve({
          modelId: "bound-model",
          assertCurrent: () => {
            currentChecks += 1;
            return Promise.resolve();
          },
          invoke: () => Promise.resolve(JSON.stringify({
            operations: [{
              op: "append",
              kind: "fact",
              statement: "Deployment color is blue.",
              sourceMessageIds: ["M1"],
            }],
          })),
        });
      },
      publication: publicationPort([], []),
    });
    expect(result).toEqual({ status: "completed", outputCount: 1 });
    expect(currentChecks).toBeGreaterThanOrEqual(3);
    expect(published).toBeDefined();
    const record = decodeDurableRecordEnvelope({
      recordRef: EVENT_ID,
      lifecycle: "current",
      structuralHeight: 0,
      processingGeneration: 1,
      payloadBytes: published!,
    });
    expect(record.semantic.modelExposureDependencies)
      .toHaveLength(1);
    expect(record.semantic.modelExposureDependencies?.[0])
      .toMatchObject({ logicalSourceRef: "message:11" });
  });

  test("marks a returned provider result unknown when its admitted proof changes", async () => {
    const state = fixture();
    let checks = 0;
    let reservations = 0;
    const result = await runProtectedStenographerExtraction({
      signal: new AbortController().signal,
      capability: {
        openInputs: () => Promise.resolve(state.opened),
        publishOutputs: () => Promise.resolve(),
      },
      work: {
        requestId: "request-changed-proof",
        workId: "stenographer-work-changed-proof",
        workIdentityHash: new Uint8Array(32).fill(1),
        descriptorHash: new Uint8Array(32).fill(2),
        sourceBindingFingerprint:
          fingerprintProtectedStenographerSourceBindings(state.bindings),
        requiresContentRecheck: false,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sourceBatchId: BATCH_ID,
        rebuildGeneration: 0,
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 11,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
        bindings: state.bindings,
        outputSlots: [],
      },
      resolveParticipantDisplays: () => Promise.resolve([{
        participantId: "human-alice",
        displayLabel: "Alice",
      }]),
      admitModel: () => Promise.resolve({
        modelId: "bound-model",
        assertCurrent: () => {
          checks += 1;
          return checks === 1
            ? Promise.resolve()
            : Promise.reject(new Error("grant changed"));
        },
        invoke: () => Promise.resolve(JSON.stringify({ operations: [] })),
      }),
      publication: {
        ...publicationPort([], []),
        reserve: () => {
          reservations += 1;
          return Promise.resolve("reserved");
        },
      },
    });
    expect(result).toEqual({
      status: "rejected",
      reason: "provider_outcome_unknown",
    });
    expect(reservations).toBe(0);
  });

  test("does not replay a paid invalid response when proof changes before repair", async () => {
    const state = fixture();
    let checks = 0;
    let modelCalls = 0;
    const result = await runProtectedStenographerExtraction({
      signal: new AbortController().signal,
      capability: {
        openInputs: () => Promise.resolve(state.opened),
        publishOutputs: () => Promise.resolve(),
      },
      work: {
        requestId: "request-changed-before-repair",
        workId: "stenographer-work-changed-before-repair",
        workIdentityHash: new Uint8Array(32).fill(1),
        descriptorHash: new Uint8Array(32).fill(2),
        sourceBindingFingerprint:
          fingerprintProtectedStenographerSourceBindings(state.bindings),
        requiresContentRecheck: false,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sourceBatchId: BATCH_ID,
        rebuildGeneration: 0,
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 11,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
        bindings: state.bindings,
        outputSlots: [],
      },
      resolveParticipantDisplays: () => Promise.resolve([{
        participantId: "human-alice",
        displayLabel: "Alice",
      }]),
      admitModel: () => Promise.resolve({
        modelId: "bound-model",
        assertCurrent: () => {
          checks += 1;
          return checks < 3
            ? Promise.resolve()
            : Promise.reject(new Error("grant changed before repair"));
        },
        invoke: () => {
          modelCalls += 1;
          return Promise.resolve("{}");
        },
      }),
      publication: publicationPort([], []),
    });
    expect(result).toEqual({
      status: "rejected",
      reason: "provider_outcome_unknown",
    });
    expect(modelCalls).toBe(1);
  });

  test("opens, invokes, reserves metadata, publishes the exact prefix, and attaches in order", async () => {
    const state = fixture();
    const calls: string[] = [];
    const durableSnapshots: string[] = [];
    let published: readonly ProcessorTransformOutput[] = [];
    const result = await runProtectedStenographerExtraction({
      signal: new AbortController().signal,
      capability: {
        openInputs: () => {
          calls.push("open");
          return Promise.resolve(state.opened);
        },
        publishOutputs: (outputs) => {
          calls.push("crypto");
          published = outputs.map((output) => ({
            objectId: output.objectId,
            plaintext: output.plaintext.slice(),
          }));
          return Promise.resolve();
        },
      },
      work: {
        requestId: "request-1",
        workId: "stenographer-work-1",
        workIdentityHash: new Uint8Array(32).fill(1),
        descriptorHash: new Uint8Array(32).fill(2),
        sourceBindingFingerprint:
          fingerprintProtectedStenographerSourceBindings(state.bindings),
        requiresContentRecheck: false,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sourceBatchId: BATCH_ID,
        rebuildGeneration: 0,
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 11,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
        bindings: state.bindings,
        outputSlots: [{
          eventId: EVENT_ID,
          objectId: "journal-output-1",
        }],
      },
      resolveParticipantDisplays: () =>
        Promise.resolve([{
          participantId: "human-alice",
          displayLabel: "Alice",
        }]),
      invokeModel: (prompt) => {
        calls.push("model");
        expect(prompt).toContain("Remember the blue deployment.");
        return Promise.resolve(JSON.stringify({
          operations: [{
            op: "append",
            kind: "fact",
            statement: "Deployment color is blue.",
            sourceMessageIds: ["M1"],
          }],
        }));
      },
      publication: publicationPort(calls, durableSnapshots),
    });

    expect(result).toEqual({ status: "completed", outputCount: 1 });
    expect(calls).toEqual([
      "open",
      "model",
      "reserve",
      "crypto",
      "mark",
      "attach",
    ]);
    expect(published.map((output) => output.objectId))
      .toEqual(["journal-output-1"]);
    expect(new TextDecoder().decode(published[0]?.plaintext))
      .toContain("Deployment color is blue.");
    expect(durableSnapshots.join("\n"))
      .not.toContain("Deployment color is blue.");
    expect(durableSnapshots.join("\n"))
      .not.toContain("Remember the blue deployment.");
    expect(state.opened[0]?.plaintext.every((byte) => byte === 0)).toBe(true);
  });

  test("rechecks empty assistant content after opening and advances without a model call", async () => {
    const state = fixture();
    if (state.bindings[0]?.kind !== "message") {
      throw new Error("message binding fixture missing");
    }
    state.bindings[0] = {
      ...state.bindings[0],
      role: "assistant",
    };
    state.opened[0] = {
      ...state.opened[0]!,
      plaintext: encodeMessagePayloadV2({
        role: "assistant",
        content: " \n ",
      }),
    };
    const calls: string[] = [];
    let modelCalls = 0;

    const result = await runProtectedStenographerExtraction({
      signal: new AbortController().signal,
      capability: {
        openInputs: () => {
          calls.push("open");
          return Promise.resolve(state.opened);
        },
        publishOutputs: (outputs) => {
          calls.push(`crypto:${outputs.length}`);
          return Promise.resolve();
        },
      },
      work: {
        requestId: "request-empty-assistant",
        workId: "stenographer-work-empty-assistant",
        workIdentityHash: new Uint8Array(32).fill(1),
        descriptorHash: new Uint8Array(32).fill(2),
        sourceBindingFingerprint:
          fingerprintProtectedStenographerSourceBindings(state.bindings),
        requiresContentRecheck: true,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sourceBatchId: BATCH_ID,
        rebuildGeneration: 0,
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 11,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
        bindings: state.bindings,
        outputSlots: [{
          eventId: EVENT_ID,
          objectId: "journal-output-empty-assistant",
        }],
      },
      resolveParticipantDisplays: () =>
        Promise.resolve([{
          participantId: "human-alice",
          displayLabel: "Alice",
        }]),
      invokeModel: () => {
        modelCalls += 1;
        return Promise.resolve(JSON.stringify({ operations: [] }));
      },
      publication: publicationPort(calls, []),
    });

    expect(result).toEqual({ status: "completed", outputCount: 0 });
    expect(modelCalls).toBe(0);
    expect(calls).toEqual([
      "open",
      "reserve",
      "crypto:0",
      "mark",
      "attach",
    ]);
    expect(state.opened[0]?.plaintext.every((byte) => byte === 0)).toBe(true);
  });

  test("does not invoke the model or publication ports when an opened input is substituted", async () => {
    const state = fixture();
    state.opened[0] = {
      ...state.opened[0]!,
      objectId: "substituted-object",
    };
    let modelCalls = 0;
    let publicationCalls = 0;

    expect(
      runProtectedStenographerExtraction({
        signal: new AbortController().signal,
        capability: {
          openInputs: () => Promise.resolve(state.opened),
          publishOutputs: () => {
            publicationCalls += 1;
            return Promise.resolve();
          },
        },
        work: {
          requestId: "request-1",
          workId: "stenographer-work-1",
          workIdentityHash: new Uint8Array(32).fill(1),
          descriptorHash: new Uint8Array(32).fill(2),
          sourceBindingFingerprint:
            fingerprintProtectedStenographerSourceBindings(state.bindings),
          requiresContentRecheck: false,
          roomId: ROOM_ID,
          namespaceId: NAMESPACE_ID,
          sourceBatchId: BATCH_ID,
          rebuildGeneration: 0,
          fromMessageIdExclusive: 10,
          throughMessageIdInclusive: 11,
          extractorVersion: "m241-v1",
          createdAt: CREATED_AT,
          bindings: state.bindings,
          outputSlots: [{
            eventId: EVENT_ID,
            objectId: "journal-output-1",
          }],
        },
        resolveParticipantDisplays: () => Promise.resolve([]),
        invokeModel: () => {
          modelCalls += 1;
          return Promise.resolve("{}");
        },
        publication: {
          reserve: () => {
            publicationCalls += 1;
            return Promise.resolve("reserved");
          },
          markCryptoCommitted: () => {
            publicationCalls += 1;
            return Promise.resolve("marked");
          },
          attach: () => {
            publicationCalls += 1;
            return Promise.resolve("attached");
          },
        },
      }),
    ).rejects.toThrow();
    expect(modelCalls).toBe(0);
    expect(publicationCalls).toBe(0);
    expect(state.opened[0]?.plaintext.every((byte) => byte === 0)).toBe(true);
  });

  test("keeps an exact crypto commit pending for reconciliation when product attachment loses its lease", async () => {
    const state = fixture();
    const calls: string[] = [];
    const result = await runProtectedStenographerExtraction({
      signal: new AbortController().signal,
      capability: {
        openInputs: () => Promise.resolve(state.opened),
        publishOutputs: () => {
          calls.push("crypto");
          return Promise.resolve();
        },
      },
      work: {
        requestId: "request-1",
        workId: "stenographer-work-1",
        workIdentityHash: new Uint8Array(32).fill(1),
        descriptorHash: new Uint8Array(32).fill(2),
        sourceBindingFingerprint:
          fingerprintProtectedStenographerSourceBindings(state.bindings),
        requiresContentRecheck: false,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sourceBatchId: BATCH_ID,
        rebuildGeneration: 0,
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 11,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
        bindings: state.bindings,
        outputSlots: [{
          eventId: EVENT_ID,
          objectId: "journal-output-1",
        }],
      },
      resolveParticipantDisplays: () =>
        Promise.resolve([{
          participantId: "human-alice",
          displayLabel: "Alice",
        }]),
      invokeModel: () =>
        Promise.resolve(JSON.stringify({ operations: [] })),
      publication: publicationPort(calls, [], "reconcile"),
    });

    expect(result).toEqual({
      status: "reconciliation_pending",
      outputCount: 0,
    });
    expect(calls).toEqual(["reserve", "crypto", "mark", "attach"]);
  });

  test("closes the one-run gate with an empty prefix when the content-free receipt reservation conflicts", async () => {
    const state = fixture();
    const publishedPrefixes: number[] = [];
    const result = await runProtectedStenographerExtraction({
      signal: new AbortController().signal,
      capability: {
        openInputs: () => Promise.resolve(state.opened),
        publishOutputs: (outputs) => {
          publishedPrefixes.push(outputs.length);
          return Promise.resolve();
        },
      },
      work: {
        requestId: "request-1",
        workId: "stenographer-work-1",
        workIdentityHash: new Uint8Array(32).fill(1),
        descriptorHash: new Uint8Array(32).fill(2),
        sourceBindingFingerprint:
          fingerprintProtectedStenographerSourceBindings(state.bindings),
        requiresContentRecheck: false,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sourceBatchId: BATCH_ID,
        rebuildGeneration: 0,
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 11,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
        bindings: state.bindings,
        outputSlots: [{
          eventId: EVENT_ID,
          objectId: "journal-output-1",
        }],
      },
      resolveParticipantDisplays: () =>
        Promise.resolve([{
          participantId: "human-alice",
          displayLabel: "Alice",
        }]),
      invokeModel: () =>
        Promise.resolve(JSON.stringify({ operations: [] })),
      publication: {
        reserve: () => Promise.resolve("conflict"),
        markCryptoCommitted: () => Promise.resolve("marked"),
        attach: () => Promise.resolve("attached"),
      },
    });

    expect(result).toEqual({ status: "rejected", reason: "receipt_conflict" });
    expect(publishedPrefixes).toEqual([0]);
  });

  test("passes transform cancellation to the provider and performs no late publication", async () => {
    const state = fixture();
    const controller = new AbortController();
    let entered!: () => void;
    const providerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let published = 0;
    const running = runProtectedStenographerExtraction({
      signal: controller.signal,
      capability: {
        openInputs: () => Promise.resolve(state.opened),
        publishOutputs: () => {
          published += 1;
          return Promise.resolve();
        },
      },
      work: {
        requestId: "request-cancelled",
        workId: "stenographer-work-cancelled",
        workIdentityHash: new Uint8Array(32).fill(1),
        descriptorHash: new Uint8Array(32).fill(2),
        sourceBindingFingerprint:
          fingerprintProtectedStenographerSourceBindings(state.bindings),
        requiresContentRecheck: false,
        roomId: ROOM_ID,
        namespaceId: NAMESPACE_ID,
        sourceBatchId: BATCH_ID,
        rebuildGeneration: 0,
        fromMessageIdExclusive: 10,
        throughMessageIdInclusive: 11,
        extractorVersion: "m241-v1",
        createdAt: CREATED_AT,
        bindings: state.bindings,
        outputSlots: [{
          eventId: EVENT_ID,
          objectId: "journal-output-cancelled",
        }],
      },
      resolveParticipantDisplays: () =>
        Promise.resolve([{
          participantId: "human-alice",
          displayLabel: "Alice",
        }]),
      invokeModel: (_prompt, signal) =>
        new Promise((_resolve, reject) => {
          expect(signal).toBe(controller.signal);
          entered();
          signal.addEventListener(
            "abort",
            () => reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error("provider aborted"),
            ),
            { once: true },
          );
        }),
      publication: publicationPort([], []),
    });

    await providerEntered;
    controller.abort(new Error("claim expired during provider call"));
    expect(running).rejects.toThrow("claim expired");
    expect(published).toBe(0);
  });
});
