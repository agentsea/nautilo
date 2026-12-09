import { createHash, createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type {
  CanonicalRecordSourceReadPort,
  RoomLocalMemoryCandidatePort,
} from "@nautilo/reflection-bridge/server";

import {
  SelectedRoomLocalSourceAdapter,
  createDirectDatabaseOrdinaryRoomSourceQueries,
  createHmacOrdinarySourceFingerprintPort,
  type OrdinaryMemorySourceRow,
  type OrdinaryRoomSourceQueryPort,
} from "../../src/reflection/canonical-room-sources";

const ROOM = "55000000-0000-4000-8000-000000000001";
const NAMESPACE = "66000000-0000-4000-8000-000000000001";
const MEMORY = "77000000-0000-4000-8000-000000000001";
const HUMAN = "11111111-1111-4111-8111-111111111111";
const BINDING = `journal:namespace:${NAMESPACE}:ordinary:v1`;
const VECTOR = Object.freeze(new Array<number>(1_536).fill(Math.fround(0.01)));
const QUERY_EMBEDDING = Object.freeze({
  provenance: Object.freeze({
    provider: "openai" as const,
    canonicalModel: "text-embedding-3-small",
    dimensions: 1_536 as const,
    contractVersion: 1 as const,
  }),
  vector: VECTOR,
});
const FINGERPRINTS = createHmacOrdinarySourceFingerprintPort(
  new Uint8Array(32).fill(9),
);

const MEMORY_ROW: OrdinaryMemorySourceRow = Object.freeze({
  id: MEMORY,
  type: "decision",
  content: "Postgres gives us the consistency we need.",
  tier: 1,
  contentRevision: 4,
  updatedAt: new Date("2026-08-14T10:00:00.864Z"),
  updatedAtCoordinate: "2026-08-14T10:00:00.864695Z",
});

function bindings(humanRefs: readonly string[] = [HUMAN]) {
  return {
    resolve: async (bindingRef: string) =>
      bindingRef === BINDING ? { roomId: ROOM, namespaceId: NAMESPACE } : null,
    resolveRoom: async (roomId: string) =>
      roomId === ROOM ? { roomId: ROOM, namespaceId: NAMESPACE } : null,
    resolveNamespace: async (namespaceId: string) =>
      namespaceId === NAMESPACE
        ? {
            roomId: ROOM,
            namespaceId: NAMESPACE,
            bindingRef: BINDING,
            audience: { humanRefs, includesPublicBoundary: false },
          }
        : null,
  };
}

function queries(overrides: Partial<OrdinaryRoomSourceQueryPort> = {}): OrdinaryRoomSourceQueryPort {
  return {
    searchMemories: async () => [{ ...MEMORY_ROW, score: 0.92 }],
    readMemory: async ({ memoryId, namespaceId }) =>
      memoryId === MEMORY && namespaceId === NAMESPACE ? MEMORY_ROW : null,
    readMessage: async ({ messageId, roomId, namespaceId }) =>
      messageId === 42 && roomId === ROOM && namespaceId === NAMESPACE
        ? {
            id: 42,
            roomId: ROOM,
            namespaceId: NAMESPACE,
            content: "Neon is convenient, but Postgres is the durable choice.",
            editRevision: 2,
          }
        : null,
    ...overrides,
  };
}

function adapter(input: Readonly<{
  representation?: "ordinary" | "protected";
  ordinary?: OrdinaryRoomSourceQueryPort;
  protectedMemoryCandidates?: RoomLocalMemoryCandidatePort;
  protectedSource?: CanonicalRecordSourceReadPort;
  audienceHumanRefs?: readonly string[];
  blocked?: boolean;
  authorityBlockInputs?: unknown[];
}> = {}) {
  return new SelectedRoomLocalSourceAdapter({
    selection: {
      selectedRepresentation: input.representation ?? "ordinary",
      migrationGeneration: 1,
    },
    bindings: bindings(input.audienceHumanRefs),
    ordinary: input.ordinary ?? queries(),
    fingerprints: FINGERPRINTS,
    authorityBlocks: {
      isImmediatelyBlocked: async (value) => {
        input.authorityBlockInputs?.push(value);
        return input.blocked === true ? "blocked" : null;
      },
    },
    ...(input.protectedSource === undefined
      ? {}
      : { protectedSource: input.protectedSource }),
    ...(input.protectedMemoryCandidates === undefined
      ? {}
      : { protectedMemoryCandidates: input.protectedMemoryCandidates }),
  });
}

function messageFingerprint(content: string, revision: number): string {
  return `sha256:${createHash("sha256").update(JSON.stringify([
    "nautilo/stenographer/message-observation/v1",
    42,
    revision,
    content,
  ]), "utf8").digest("hex")}`;
}

describe("selected Room-local Memory and Message source adapter", () => {
  test("returns exact-Room authored Memory candidates with matching provenance", async () => {
    let observed: unknown;
    const ordinary = queries({
      searchMemories: async (input) => {
        observed = input;
        return [{ ...MEMORY_ROW, score: 0.92 }];
      },
    });
    const result = await adapter({ ordinary }).search({
      roomAnchorRef: ROOM,
      embedding: QUERY_EMBEDDING,
      limit: 4,
    });
    expect(observed).toMatchObject({
      namespaceId: NAMESPACE,
      provider: "openai",
      canonicalModel: "text-embedding-3-small",
      dimensions: 1_536,
      contractVersion: 1,
      limit: 4,
    });
    expect(result).toMatchObject({
      status: "available",
      candidates: [{
        score: 0.92,
        snapshot: {
          posture: "authored",
          anchors: [ROOM],
          statement: MEMORY_ROW.content,
          observedRevision: "4",
        },
        dependency: {
          sourceKind: "memory",
          logicalSourceRef: `memory:${MEMORY}`,
          observedRevision: "4",
          terminalAuthorityLeafHandle: NAMESPACE,
          authorityBearing: true,
        },
      }],
    });
  });

  test("keeps the legacy fingerprint while selecting revision-zero Memory explicitly", async () => {
    const legacy = { ...MEMORY_ROW, contentRevision: 0 };
    const expectedFingerprint = createHmac("sha256", new Uint8Array(32).fill(9));
    for (const value of [
      "nautilo/reflection/ordinary-memory-observation/v1",
      legacy.id, "legacy", legacy.type, legacy.content,
    ]) {
      expectedFingerprint.update(`${Buffer.byteLength(value, "utf8")}:${value}`, "utf8");
    }
    const fingerprint = `hmac-sha256:${expectedFingerprint.digest("base64url")}`;
    const source = adapter({ ordinary: queries({
      searchMemories: async () => [{ ...legacy, score: 0.9 }],
      readMemory: async () => legacy,
    }) });
    const search = await source.search({ roomAnchorRef: ROOM, embedding: QUERY_EMBEDDING, limit: 4 });
    const opened = await source.open({ candidate: {
      kind: "memory", memoryRef: MEMORY, logicalSourceRef: `memory:${MEMORY}`, score: 0.9,
      contentRevision: 0, embeddingRevision: 0, embeddingProvenance: QUERY_EMBEDDING.provenance,
      updatedAtCoordinate: legacy.updatedAtCoordinate, authorityNamespaceRefs: [NAMESPACE],
      audience: { humanRefs: [], includesPublicBoundary: false },
      readNamespaceRef: NAMESPACE, readBindingRef: BINDING,
    } });
    const observation = { observedRevision: "0", observedContentFingerprint: fingerprint };
    expect(search).toMatchObject({ status: "available", candidates: [{
      snapshot: observation, dependency: observation,
    }] });
    expect(opened).toMatchObject({ status: "available", snapshot: observation, dependency: observation });
    if (opened.status !== "available") throw new Error("missing legacy Memory");
    const { observedRevision: _revision, ...oldDependency } = opened.dependency;
    const read = (target: typeof source, dependency: typeof oldDependency) => target.readExact({
      dependency, evidenceBindingRef: BINDING, returnedBytesMaximum: 8_192,
    });
    expect(await read(source, oldDependency)).toMatchObject({ status: "available" });
    expect(await read(source, opened.dependency)).toMatchObject({ status: "available" });
    const changedContent = adapter({ ordinary: queries({ readMemory: async () => ({ ...legacy, content: "Edited" }) }) });
    expect(await read(changedContent, oldDependency)).toEqual({ status: "changed" });
    expect(await read(adapter(), oldDependency)).toEqual({ status: "changed" });
  });

  test("drops a Memory changed after vector candidate discovery", async () => {
    const result = await adapter({
      ordinary: queries({
        readMemory: async () => ({
          ...MEMORY_ROW,
          content: "Changed after ranking.",
          contentRevision: 5,
        }),
      }),
    }).search({
      roomAnchorRef: ROOM,
      embedding: QUERY_EMBEDDING,
      limit: 4,
    });
    expect(result).toEqual({ status: "available", candidates: [] });
  });

  test("opens exact current Memory and withholds changed or archived bytes", async () => {
    const dependency = {
      sourceKind: "memory",
      logicalSourceRef: `memory:${MEMORY}`,
      observedRevision: "4",
      observedContentFingerprint: FINGERPRINTS.memory(MEMORY_ROW),
      terminalAuthorityLeafHandle: NAMESPACE,
      authorityBearing: true,
    } as const;
    expect(await adapter().readExact({
      dependency,
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({
      status: "available",
      kind: "memory",
      content: MEMORY_ROW.content,
    });
    expect(await adapter({
      ordinary: queries({ readMemory: async () => ({ ...MEMORY_ROW, tier: 3 }) }),
    }).readExact({
      dependency,
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({ status: "changed" });
  });

  test("opens a selected cross-Room Memory only at its exact fenced coordinate", async () => {
    const candidate = {
      kind: "memory" as const,
      memoryRef: MEMORY,
      logicalSourceRef: `memory:${MEMORY}` as const,
      score: 0.9,
      contentRevision: 4,
      embeddingRevision: 4,
      embeddingProvenance: QUERY_EMBEDDING.provenance,
      updatedAtCoordinate: MEMORY_ROW.updatedAtCoordinate,
      authorityNamespaceRefs: [NAMESPACE],
      audience: {
        humanRefs: ["11111111-1111-4111-8111-111111111111"],
        includesPublicBoundary: false,
      },
      readNamespaceRef: NAMESPACE,
      readBindingRef: BINDING,
    };
    expect(await adapter().open({ candidate })).toMatchObject({
      status: "available",
      snapshot: {
        recordRef: `memory:${MEMORY}`,
        statement: MEMORY_ROW.content,
        anchors: [ROOM],
      },
      dependency: {
        sourceKind: "memory",
        logicalSourceRef: `memory:${MEMORY}`,
        observedRevision: "4",
        terminalAuthorityLeafHandle: NAMESPACE,
      },
    });
    expect(await adapter().open({
      candidate: { ...candidate, updatedAtCoordinate: "2026-08-14T10:00:00.864696Z" },
    })).toEqual({ status: "stale" });
  });

  test("refuses noncanonical Journal UUIDs before querying native events", async () => {
    const origin = createDirectDatabaseOrdinaryRoomSourceQueries({
      select() { throw new Error("Unexpected database read"); },
    } as never).isCurrentJournalOrigin!;
    const id = "4fd73c1d-9175-415b-9430-c333117eba4e";
    for (const invalid of ["event:opaque", id.toUpperCase(), `{${id}}`, id.replaceAll("-", ""), `${id} `]) {
      expect(await origin({ recordRef: invalid, roomId: id, sourceOwnedKind: "journal_event:fact" })).toBe(false);
      expect(await origin({ recordRef: id, roomId: invalid, sourceOwnedKind: "journal_event:fact" })).toBe(false);
    }
  });

  test("only verifies a declared Journal message at its immutable origin", async () => {
    const content = "private evidence";
    const request = {
      owningRecordRef: "journal-event", sourceOwnedKind: "journal_event:decision",
      originRoomId: ROOM,
      originBindingRef: BINDING,
      invocationAudience: { humanRefs: [HUMAN], includesPublicBoundary: false },
      dependency: {
        sourceKind: "message", logicalSourceRef: "message:42", observedRevision: "2",
        observedContentFingerprint: messageFingerprint(content, 2),
        terminalAuthorityLeafHandle: NAMESPACE, authorityBearing: true,
      },
    };
    let reads = 0;
    const row = { id: 42, roomId: ROOM, namespaceId: NAMESPACE, content, editRevision: 2 };
    const ordinary = queries({ isCurrentJournalOrigin: async origin => (
      origin.recordRef === request.owningRecordRef && origin.roomId === ROOM
      && origin.sourceOwnedKind === request.sourceOwnedKind
    ), readMessage: async coordinate => {
      expect(coordinate).toEqual({ messageId: 42, roomId: ROOM, namespaceId: NAMESPACE });
      reads += 1;
      return row;
    } });
    for (const value of [
      { ...request, originRoomId: "foreign-room" },
      { ...request, owningRecordRef: "other-event" },
      { ...request, sourceOwnedKind: "journal_event:wrong" },
      { ...request, originBindingRef: "foreign-publication" },
      { ...request, invocationAudience: { humanRefs: ["outsider"], includesPublicBoundary: false } },
      { ...request, invocationAudience: { humanRefs: [HUMAN], includesPublicBoundary: true } },
      { ...request, dependency: { ...request.dependency, terminalAuthorityLeafHandle: "foreign-namespace" } },
      { ...request, dependency: { ...request.dependency, observedContentFingerprint: "" } },
      { ...request, dependency: { ...request.dependency, authorityBearing: false } },
    ]) expect(await adapter({ ordinary }).verifyNativeJournalMessage(value)).toEqual({ status: "unavailable" });
    expect(await adapter({ ordinary, representation: "protected" }).verifyNativeJournalMessage(request))
      .toEqual({ status: "unavailable" });
    expect(await adapter({ ordinary, blocked: true }).verifyNativeJournalMessage(request))
      .toEqual({ status: "unavailable" });
    expect(reads).toBe(0);
    expect(await adapter({ ordinary }).verifyNativeJournalMessage(request)).toEqual({ status: "verified", kind: "message" });
    expect(await adapter({ ordinary }).verifyNativeJournalMessage({
      ...request, dependency: { ...request.dependency, observedRevision: "1" },
    })).toEqual({ status: "changed" });
    expect(await adapter({ ordinary }).verifyNativeJournalMessage({
      ...request, dependency: { ...request.dependency, observedContentFingerprint: "different" },
    })).toEqual({ status: "changed" });
    expect(reads).toBe(3);
    expect(await adapter({ ordinary: { ...ordinary, readMessage: async () => "source_owner_disabled" } })
      .verifyNativeJournalMessage(request)).toEqual({ status: "unavailable", reason: "source_owner_disabled" });
    expect(await adapter({ ordinary: { ...ordinary, readMessage: async () => null } })
      .verifyNativeJournalMessage(request)).toEqual({ status: "unavailable" });
  });

  test("reopens declared inherited Memory only through its native eligible audience", async () => {
    const dependency = {
      sourceKind: "memory",
      logicalSourceRef: `memory:${MEMORY}`,
      observedRevision: "4",
      observedContentFingerprint: FINGERPRINTS.memory(MEMORY_ROW),
      terminalAuthorityLeafHandle: NAMESPACE,
      authorityBearing: true,
    } as const;
    const request = {
      dependency,
      owningRecordRef: "record:summary",
      evidenceBindingRef:
        "journal:namespace:88000000-0000-4000-8000-000000000001:ordinary:v1",
      invocationAudience: {
        humanRefs: [HUMAN],
        includesPublicBoundary: false,
      },
      returnedBytesMaximum: 8_192,
    } as const;
    const authorityBlockInputs: unknown[] = [];
    expect(await adapter({ authorityBlockInputs }).readExactDeclaredMemory(request)).toEqual({
      status: "available",
      kind: "memory",
      content: MEMORY_ROW.content,
    });
    expect(authorityBlockInputs).toEqual([{
      recordRef: "record:summary",
      terminalAuthorityLeafHandles: [NAMESPACE],
    }]);
    expect(await adapter({ audienceHumanRefs: ["human:other"] })
      .readExactDeclaredMemory(request)).toEqual({ status: "unavailable" });
    expect(await adapter({ blocked: true }).readExactDeclaredMemory(request))
      .toEqual({ status: "unavailable" });
    expect(await adapter().readExactDeclaredMemory({
      ...request,
      dependency: {
        ...dependency,
        terminalAuthorityLeafHandle:
          "99000000-0000-4000-8000-000000000001",
      },
    })).toEqual({ status: "unavailable" });
    expect(await adapter().readExactDeclaredMemory({
      ...request,
      dependency: {
        ...dependency,
        observedContentFingerprint: "hmac-sha256:wrong",
      },
    })).toEqual({ status: "changed" });
    expect(await adapter().readExactDeclaredMemory({
      ...request,
      dependency: { ...dependency, observedRevision: "" },
    })).toEqual({ status: "unavailable" });
    expect(await adapter().readExactDeclaredMemory({
      ...request,
      dependency: { ...dependency, observedContentFingerprint: "" },
    })).toEqual({ status: "unavailable" });
  });

  test("inherited Memory opening excludes same-binding and protected reads", async () => {
    const dependency = {
      sourceKind: "memory",
      logicalSourceRef: `memory:${MEMORY}`,
      observedRevision: "4",
      observedContentFingerprint: FINGERPRINTS.memory(MEMORY_ROW),
      terminalAuthorityLeafHandle: NAMESPACE,
      authorityBearing: true,
    } as const;
    const input = {
      dependency,
      owningRecordRef: "record:summary",
      evidenceBindingRef: BINDING,
      invocationAudience: {
        humanRefs: [HUMAN],
        includesPublicBoundary: false,
      },
      returnedBytesMaximum: 8_192,
    } as const;
    expect(await adapter().readExactDeclaredMemory(input))
      .toEqual({ status: "not_applicable" });
    let ordinaryReads = 0;
    expect(await adapter({
      representation: "protected",
      ordinary: queries({
        readMemory: async () => {
          ordinaryReads += 1;
          return MEMORY_ROW;
        },
      }),
    }).readExactDeclaredMemory({
      ...input,
      evidenceBindingRef: "protected:other",
    })).toEqual({ status: "not_applicable" });
    expect(ordinaryReads).toBe(0);
  });

  test("reauthorizes exact Message Room, revision, and Stenographer fingerprint", async () => {
    const content = "Neon is convenient, but Postgres is the durable choice.";
    const dependency = {
      sourceKind: "message",
      logicalSourceRef: "message:42",
      observedRevision: "2",
      observedContentFingerprint: messageFingerprint(content, 2),
      terminalAuthorityLeafHandle: NAMESPACE,
      authorityBearing: true,
    } as const;
    expect(await adapter().readExact({
      dependency,
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({ status: "available", kind: "message", content });
    expect(await adapter().readExact({
      dependency: { ...dependency, observedRevision: "1" },
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({ status: "changed" });
    let reads = 0;
    const missing = adapter({ ordinary: queries({ readMessage: async () => {
      reads += 1;
      return null;
    } }) });
    expect(await missing.readExact({
      dependency: { ...dependency, terminalAuthorityLeafHandle: "other" },
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({ status: "unavailable", reason: "outside_binding" });
    expect(reads).toBe(0);
    expect(await missing.readExact({
      dependency,
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({ status: "unavailable" });
    expect(reads).toBe(1);
  });

  test("verifies an intact oversized Message without returning its body", async () => {
    const content = "x".repeat(8_193);
    const row = {
      id: 42,
      roomId: ROOM,
      namespaceId: NAMESPACE,
      content,
      editRevision: 7,
    } as const;
    const dependency = {
      sourceKind: "message",
      logicalSourceRef: "message:42",
      observedRevision: "7",
      observedContentFingerprint: messageFingerprint(content, 7),
      terminalAuthorityLeafHandle: NAMESPACE,
      authorityBearing: true,
    } as const;
    const source = adapter({ ordinary: queries({ readMessage: async () => row }) });
    expect(await source.readExact({
      dependency,
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({ status: "verified", kind: "message" });
    expect(await source.readExact({
      dependency: { ...dependency, observedRevision: "6" },
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({ status: "changed" });
    expect(await adapter({ ordinary: queries({
      readMessage: async () => ({ ...row, content: `${content}changed` }),
    }) }).readExact({
      dependency,
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({ status: "changed" });
    expect(await adapter({ ordinary: queries({ readMessage: async () => null }) })
      .readExact({
        dependency,
        evidenceBindingRef: BINDING,
        returnedBytesMaximum: 8_192,
      })).toEqual({ status: "unavailable" });
  });

  test("never falls back to ordinary bytes in selected protected mode", async () => {
    let ordinaryReads = 0;
    let protectedReads = 0;
    const protectedAdapter = adapter({
      representation: "protected",
      ordinary: queries({
        searchMemories: async () => {
          ordinaryReads += 1;
          return [];
        },
        readMemory: async () => {
          ordinaryReads += 1;
          return MEMORY_ROW;
        },
      }),
      protectedSource: {
        readExact: async () => {
          protectedReads += 1;
          return { status: "unavailable" as const };
        },
      },
    });
    expect(await protectedAdapter.search({
      roomAnchorRef: ROOM,
      embedding: QUERY_EMBEDDING,
      limit: 4,
    })).toEqual({ status: "unavailable" });
    expect(await protectedAdapter.readExact({
      dependency: {
        sourceKind: "memory",
        logicalSourceRef: `memory:${MEMORY}`,
        terminalAuthorityLeafHandle: NAMESPACE,
        authorityBearing: true,
      },
      evidenceBindingRef: BINDING,
      returnedBytesMaximum: 8_192,
    })).toEqual({ status: "unavailable" });
    expect(ordinaryReads).toBe(0);
    expect(protectedReads).toBe(1);
  });

  test("delegates protected candidates without opening ordinary rows", async () => {
    let ordinaryReads = 0;
    let protectedSearches = 0;
    const protectedAdapter = adapter({
      representation: "protected",
      ordinary: queries({
        searchMemories: async () => {
          ordinaryReads += 1;
          return [];
        },
      }),
      protectedMemoryCandidates: {
        search: async () => {
          protectedSearches += 1;
          return { status: "available", candidates: [] };
        },
      },
    });
    expect(await protectedAdapter.search({
      roomAnchorRef: ROOM,
      embedding: QUERY_EMBEDDING,
      limit: 4,
    })).toEqual({ status: "available", candidates: [] });
    expect(ordinaryReads).toBe(0);
    expect(protectedSearches).toBe(1);
  });
});
