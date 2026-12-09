import { describe, expect, test } from "bun:test";

import {
  buildStenographerRecordPublication,
  encodeDurableRecordEnvelope,
  readOrdinaryStenographerJournalEvents,
  readOrdinaryStenographerExtractionHistory,
  type RecordProductPostgresExecutor,
  type RecordProductPostgresRow,
} from "../../src/server";

describe("ordinary mixed Stenographer Journal reader", () => {
  test("returns legacy and native statements once in Room sequence", async () => {
    const publication = buildStenographerRecordPublication({
      eventId: "0198f40a-5058-7000-8000-000000000002",
      roomId: "0198f40a-5058-7000-8000-000000000010",
      namespaceId: "0198f40a-5058-7000-8000-000000000020",
      kind: "fact",
      statement: "The native observation.",
      sources: [{
        messageId: 2,
        editRevision: 0,
        observedContentFingerprint: "sha256:source",
      }],
      sourceBatchId: "0198f40a-5058-7000-8000-000000000030",
      batchLocalOrdinal: 0,
      extractorVersion: "m219-v1",
      rebuildGeneration: 0,
      transition: { operation: "append" },
      publicationBindingRef: "binding",
    });
    const executor: RecordProductPostgresExecutor = {
      query: <Row extends RecordProductPostgresRow>() => Promise.resolve([
        {
          id: "0198f40a-5058-7000-8000-000000000001",
          room_id: "0198f40a-5058-7000-8000-000000000010",
          sequence: 1,
          kind: "decision",
          statement: "The legacy observation.",
          status: "active",
          supersedes_event_id: null,
          resolves_event_id: null,
          source_message_ids: [1],
          extractor_version: "m219-v1",
          projection_kind: "legacy",
          record_id: null,
          namespace_id: "0198f40a-5058-7000-8000-000000000020",
          record_lifecycle: null,
          structural_height: null,
          processing_generation: null,
          plaintext_payload_bytes: null,
        },
        {
          id: publication.record.recordRef,
          room_id: "0198f40a-5058-7000-8000-000000000010",
          sequence: 2,
          kind: "fact",
          statement: null,
          status: "active",
          supersedes_event_id: null,
          resolves_event_id: null,
          source_message_ids: [2],
          extractor_version: "m219-v1",
          projection_kind: "native",
          record_id: publication.record.recordRef,
          namespace_id: "0198f40a-5058-7000-8000-000000000020",
          record_lifecycle: "current",
          structural_height: 0,
          processing_generation: 1,
          plaintext_payload_bytes: encodeDurableRecordEnvelope(publication.record),
        },
      ] as unknown as readonly Row[]),
    };

    const events = await readOrdinaryStenographerJournalEvents(executor, {
      roomId: "0198f40a-5058-7000-8000-000000000010",
    });
    expect(events.map((event) => event.statement)).toEqual([
      "The legacy observation.",
      "The native observation.",
    ]);
  });

  test("reserves unreadable sequence slots and excludes only their dependent branch", async () => {
    const base = {
      room_id: "room", kind: "fact", status: "active", record_id: null,
      projection_kind: "legacy", statement: "Private to the verified room",
      supersedes_event_id: null, resolves_event_id: null, processing_generation: 1,
    };
    const damaged = {
      ...base, id: "damaged", sequence: 2, record_id: "damaged", projection_kind: "native",
      plaintext_payload_bytes: new Uint8Array([0xff]), record_lifecycle: "current", structural_height: 0,
    };
    const rows = [
      { ...base, id: "first", sequence: 1, status: "resolved" },
      damaged,
      { ...base, id: "dependent", sequence: 3, supersedes_event_id: damaged.id },
      { ...base, id: "healthy", sequence: 4, resolves_event_id: "first" },
      { ...base, id: "nested", sequence: 5, resolves_event_id: "dependent" },
    ];
    const executor: RecordProductPostgresExecutor = {
      query: <Row extends RecordProductPostgresRow>(q: string) => Promise.resolve((q.includes("high_water") ? [{ high_water: 5 }] : rows) as unknown as readonly Row[]),
    };
    const history = await readOrdinaryStenographerExtractionHistory(executor, { roomId: "room" });
    expect(history.events.map(event => event.id)).toEqual(["healthy"]);
    expect([...history.unavailableIds]).toEqual(["damaged", "dependent", "nested"]);
    expect([...history.unavailableReasons]).toEqual([
      ["damaged", "invalid_record"],
      ["dependent", "unverified_predecessor"],
      ["nested", "unverified_predecessor"],
    ]);
    expect(history.maximumSequence).toBe(5);
    expect(await readOrdinaryStenographerJournalEvents(executor, { roomId: "room" })
      .catch((error: unknown) => error)).toBeInstanceOf(Error);

    // Even behind a broken ancestor, a missing selected representation still
    // belongs to the protected/migration path. It must stop ordinary admission.
    const child = { ...damaged, id: "protected", record_id: "protected", sequence: 6,
      supersedes_event_id: damaged.id, plaintext_payload_bytes: null };
    const protectedExecutor: RecordProductPostgresExecutor = {
      query: <Row extends RecordProductPostgresRow>(q: string) => Promise.resolve((q.includes("high_water") ? [{ high_water: 6 }] : [...rows, child]) as unknown as readonly Row[]),
    };
    expect(await readOrdinaryStenographerExtractionHistory(protectedExecutor, { roomId: "room" })
      .catch((error: unknown) => error)).toMatchObject({ message: "Native ordinary Journal representation is unavailable" });
  });

  test("isolates legacy transitions with contradictory target statuses and their descendants", async () => {
    const base = {
      room_id: "room", kind: "fact", statement: "observation", projection_kind: "legacy",
      supersedes_event_id: null, resolves_event_id: null,
    };
    const rows = [
      { ...base, sequence: 1, id: "open", status: "active" },
      { ...base, sequence: 2, id: "closed", status: "superseded" },
      { ...base, sequence: 3, id: "good", status: "active", supersedes_event_id: "closed" },
      { ...base, sequence: 4, id: "wrong-open", status: "resolved", supersedes_event_id: "open" },
      { ...base, sequence: 5, id: "wrong-kind", status: "active", resolves_event_id: "closed" },
      { ...base, sequence: 6, id: "descendant", status: "active", resolves_event_id: "wrong-open" },
    ];
    const history = await readOrdinaryStenographerExtractionHistory({
      query: <Row extends RecordProductPostgresRow>(query: string) => Promise.resolve(
        (query.includes("high_water") ? [{ high_water: 6 }] : rows) as unknown as readonly Row[],
      ),
    }, { roomId: "room" });
    expect(history.events.map(event => event.id)).toEqual(["open", "good"]);
    expect([...history.unavailableReasons]).toEqual([
      ["wrong-open", "unverified_predecessor"],
      ["wrong-kind", "unverified_predecessor"],
      ["descendant", "unverified_predecessor"],
    ]);
  });

  test("advances extraction history by sequence while retaining cross-page ancestors", async () => {
    const rows = Array.from({ length: 77 }, (_, index) => ({
      id: `event-${index + 1}`, room_id: "room", sequence: index + 1, kind: "fact",
      status: index === 76 ? "active" : "superseded", statement: "observation", projection_kind: "legacy",
      supersedes_event_id: index === 0 ? null : `event-${index}`, resolves_event_id: null,
    }));
    const pages: number[] = [];
    const executor: RecordProductPostgresExecutor = {
      query: <Row extends RecordProductPostgresRow>(q: string, values: readonly unknown[] = []) => {
        if (q.includes("high_water")) return Promise.resolve([{ high_water: rows.length }] as unknown as readonly Row[]);
        const cursor = Number(values.at(-3)), through = Number(values.at(-2)), limit = Number(values.at(-1));
        expect(q).toContain("limit");
        expect(through).toBe(rows.length);
        expect(limit).toBeGreaterThan(0);
        const page = rows.filter(row => row.sequence > cursor && row.sequence <= through).slice(0, limit);
        pages.push(page.length);
        return Promise.resolve(page as unknown as readonly Row[]);
      },
    };
    const history = await readOrdinaryStenographerExtractionHistory(executor, { roomId: "room" });
    expect(history.events.map(event => event.id)).toEqual(["event-77"]);
    expect(history.maximumSequence).toBe(77);
    expect(history.unavailableIds.size).toBe(0);
    expect(pages.length).toBeGreaterThan(1);
  });

  test("propagates transport failures instead of treating them as isolated event damage", async () => {
    const failure = new Error("serialization failure");
    expect(await readOrdinaryStenographerExtractionHistory({
      query: () => Promise.reject(failure),
    }, { roomId: "room" }).catch((error: unknown) => error)).toBe(failure);
  });

  test("opens a terminal native event after its processing generation advances", async () => {
    const publication = buildStenographerRecordPublication({
      eventId: "0198f40a-5058-7000-8000-000000000012",
      roomId: "0198f40a-5058-7000-8000-000000000010",
      namespaceId: "0198f40a-5058-7000-8000-000000000020",
      kind: "fact",
      statement: "The historical observation.",
      sources: [{
        messageId: 2,
        editRevision: 0,
        observedContentFingerprint: "sha256:source",
      }],
      sourceBatchId: "0198f40a-5058-7000-8000-000000000030",
      batchLocalOrdinal: 0,
      extractorVersion: "m219-v1",
      rebuildGeneration: 0,
      transition: { operation: "append" },
      publicationBindingRef: "binding",
    });
    const executor: RecordProductPostgresExecutor = {
      query: <Row extends RecordProductPostgresRow>() => Promise.resolve([{
        id: publication.record.recordRef,
        room_id: "0198f40a-5058-7000-8000-000000000010",
        sequence: 2,
        kind: "fact",
        statement: null,
        status: "resolved",
        supersedes_event_id: null,
        resolves_event_id: null,
        source_message_ids: [2],
        extractor_version: "m219-v1",
        projection_kind: "native",
        record_id: publication.record.recordRef,
        namespace_id: "0198f40a-5058-7000-8000-000000000020",
        record_lifecycle: "resolved",
        structural_height: 0,
        processing_generation: 2,
        plaintext_payload_bytes: encodeDurableRecordEnvelope(publication.record),
      }] as unknown as readonly Row[]),
    };

    const events = await readOrdinaryStenographerJournalEvents(executor, {
      roomId: "0198f40a-5058-7000-8000-000000000010",
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.statement).toBe("The historical observation.");
  });

  test("rejects a native payload substituted from another Room binding", async () => {
    const publication = buildStenographerRecordPublication({
      eventId: "0198f40a-5058-7000-8000-000000000002",
      roomId: "0198f40a-5058-7000-8000-000000000099",
      namespaceId: "0198f40a-5058-7000-8000-000000000020",
      kind: "fact",
      statement: "Substituted observation.",
      sources: [{
        messageId: 2,
        editRevision: 0,
        observedContentFingerprint: "sha256:source",
      }],
      sourceBatchId: "0198f40a-5058-7000-8000-000000000030",
      batchLocalOrdinal: 0,
      extractorVersion: "m219-v1",
      rebuildGeneration: 0,
      transition: { operation: "append" },
      publicationBindingRef: "binding",
    });
    const executor: RecordProductPostgresExecutor = {
      query: <Row extends RecordProductPostgresRow>() => Promise.resolve([{
        id: publication.record.recordRef,
        room_id: "0198f40a-5058-7000-8000-000000000010",
        sequence: 2,
        kind: "fact",
        statement: null,
        status: "active",
        supersedes_event_id: null,
        resolves_event_id: null,
        source_message_ids: [2],
        extractor_version: "m219-v1",
        projection_kind: "native",
        record_id: publication.record.recordRef,
        namespace_id: "0198f40a-5058-7000-8000-000000000020",
        record_lifecycle: "current",
        structural_height: 0,
        processing_generation: 1,
        plaintext_payload_bytes: encodeDurableRecordEnvelope(publication.record),
      }] as unknown as readonly Row[]),
    };

    let failure: unknown;
    try {
      await readOrdinaryStenographerJournalEvents(executor, {
        roomId: "0198f40a-5058-7000-8000-000000000010",
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(TypeError);
    expect((failure as Error).message).toBe(
      "Stenographer Record payload binding is invalid",
    );
  });
});
