import {
  MODEL_INPUT_EXPOSURE_METADATA_KEY,
  bindModelInputExposure,
  bindModelInputExposureFromAuthorizedPersistedPayload,
  readModelInputExposure,
} from "@nautilo/agent";
import {
  and,
  eq,
  inArray,
  isNull,
  findReflectionEnabledHumanOwnersWith,
  findReflectionLegacyJournalEventSourcesWith,
  findReflectionLegacyJournalEventSourceWith,
  findReflectionMemoryNamespaceIdsWith,
  findReflectionMemorySourceWith,
  findReflectionMessageSourceWith,
  findReflectionProfileSoulSourceWith,
  findReflectionRollupSourcesWith,
  findReflectionRollupSourceWith,
  reflectionRecordPayloadRepresentationHeads,
  reflectionRecordPayloadRepresentations,
  reflectionRecordPublications,
  reflectionRecordSuccessors,
  reflectionRecords,
  rooms,
  type ReflectionSourceReader,
} from "@nautilo/db";
import type { OrganizerEvidenceBudget } from "@nautilo/reflection";
import type { DurableModelExposureDependency } from "@nautilo/reflection/durable";
import {
  classifyPersonalMemoryEvidence,
  PersonalMemoryEvidenceChangedError,
  stenographerJournalEventObservationFingerprint,
  stenographerJournalRollupObservationFingerprint,
  decodeDurableRecordEnvelope,
  type MemorySourceDerivation,
  type PersonalMemoryEvidence,
  type PersonalMemoryEvidencePort,
  type RecordRepositorySelection,
} from "@nautilo/reflection-bridge/server";
import {
  reflectionMessageSourceFingerprint,
  type OrdinarySourceFingerprintPort,
  type ProfileSoulFingerprintInput,
} from "@nautilo/runtime";
import {
  findRoomByNamespaceId,
  getRoomWithAccess,
} from "@nautilo/trust";

type SourceDependency = Extract<
  DurableModelExposureDependency,
  { kind: "source" }
>;

type CurrentRoomAccess = Readonly<{
  namespaceId: string;
  humanActorIds: readonly string[];
  isPublicNamespaceBoundary: boolean;
  externalContext?: boolean;
}>;

type Audience = Readonly<{
  roomId: string;
  namespaceId: string;
  humanIds: readonly string[];
  includesPublicBoundary: boolean;
}>;

export interface PersonalMemoryEvidencePortOptions {
  readonly db: ReflectionSourceReader;
  readonly onDisabledOwner?: () => void;
  readonly observeOwners?: (ids: readonly string[]) => void;
  readonly selected: () => RecordRepositorySelection;
  readonly fingerprints?: Pick<OrdinarySourceFingerprintPort, "memory">;
  readonly fingerprintProfileSoul: (input: ProfileSoulFingerprintInput) => string;
  readonly readRecord: PersonalMemoryEvidencePort["readRecord"];
  readonly openProtectedSource?: (
    dependency: SourceDependency,
  ) => Promise<MemorySourceDerivation | null>;
  readonly roomQueries?: Readonly<{
    findRoomByNamespaceId(
      namespaceId: string,
    ): Promise<Readonly<{ roomId: string }> | null>;
    getRoomWithAccess(roomId: string): Promise<CurrentRoomAccess | null>;
  }>;
}

interface ServerMemoryEvidencePort extends PersonalMemoryEvidencePort {
  /** Share audience reads during one Journal validation and recheck them at its end. */
  beginForegroundJournalValidation(roomId: string): {
    readSources(
      sources: readonly SourceDependency[],
    ): Promise<readonly (readonly DurableModelExposureDependency[] | null)[]>;
    isCurrent(): Promise<boolean>;
  };
  readForegroundJournalSource(
    roomId: string,
    dependency: SourceDependency,
  ): Promise<readonly DurableModelExposureDependency[] | null>;
}

function sameAuthorityLeaves(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return JSON.stringify([...left].sort())
    === JSON.stringify([...right].sort());
}

/**
 * Revalidate one Journal prompt through caller-supplied current readers. Every
 * direct prompt dependency is opened before payer traversal, so an incomplete
 * or budget-bounded service classification cannot conceal a changed source.
 * The caller separately decides whether an exact accepted binding merely
 * needs current evidence or a rewritten input must still classify `service`.
 */
export async function classifyCurrentJournalRecoveryInputs(input: Readonly<{
  dependencies: readonly DurableModelExposureDependency[] | undefined;
  ports: PersonalMemoryEvidencePort;
  budget: OrganizerEvidenceBudget;
  readRetiredJournalPredecessor?: PersonalMemoryEvidencePort["readRecord"];
}>): Promise<PersonalMemoryEvidence | null> {
  if (!input.dependencies?.length) return null;
  try {
    for (const dependency of input.dependencies) {
      if (dependency.kind === "source") {
        if (!dependency.observedRevision
          || !dependency.observedContentFingerprint
          || await input.ports.readSource(dependency) === null) return null;
        continue;
      }
      const record = await input.ports.readRecord(dependency);
      if (record === null
        || record.lifecycle !== "current"
        || record.processingGeneration
          !== dependency.observedProcessingGeneration
        || !sameAuthorityLeaves(
          record.semantic.terminalAuthorityLeafHandles,
          dependency.terminalAuthorityLeafHandles,
        )) return null;
    }
    return await classifyPersonalMemoryEvidence({
      dependencies: input.dependencies,
      ports: input.ports,
      budget: input.budget,
      ...(input.readRetiredJournalPredecessor === undefined ? {} : {
        readRetiredJournalPredecessor: input.readRetiredJournalPredecessor,
      }),
    });
  } catch (error) {
    if (error instanceof PersonalMemoryEvidenceChangedError) return null;
    throw error;
  }
}

type MemoryEvidenceRecordDependency = Extract<
  DurableModelExposureDependency,
  { kind: "record" }
>;

/**
 * Open one current ordinary Record entirely through the supplied reader. This
 * keeps a manual Journal dispatch proof on its already-held transaction rather
 * than re-entering the shared pool through the long-lived Reflection runtime.
 */
export function readCurrentOrdinaryMemoryEvidenceRecordWith(
  db: ReflectionSourceReader,
  dependency: MemoryEvidenceRecordDependency,
) {
  // A nested predecessor must go through its room and successor proof.
  return readOrdinaryMemoryEvidenceRecordWith(db, dependency, ["current"]);
}

async function readOrdinaryMemoryEvidenceRecordWith(
  db: ReflectionSourceReader,
  dependency: MemoryEvidenceRecordDependency,
  lifecycles: ("current" | "superseded" | "resolved")[],
) {
  const rows = await db.select({
    recordRef: reflectionRecords.recordId,
    lifecycle: reflectionRecords.lifecycle,
    structuralHeight: reflectionRecords.structuralHeight,
    processingGeneration: reflectionRecords.processingGeneration,
    producerPolicyVersion: reflectionRecords.producerPolicyVersion,
    representationGeneration:
      reflectionRecordPayloadRepresentationHeads.currentRepresentationGeneration,
    payloadBytes:
      reflectionRecordPayloadRepresentations.plaintextPayloadBytes,
  }).from(reflectionRecords)
    .innerJoin(reflectionRecordPayloadRepresentationHeads, and(
      eq(
        reflectionRecordPayloadRepresentationHeads.recordId,
        reflectionRecords.recordId,
      ),
      eq(
        reflectionRecordPayloadRepresentationHeads.representation,
        "ordinary",
      ),
    ))
    .innerJoin(reflectionRecordPayloadRepresentations, and(
      eq(
        reflectionRecordPayloadRepresentations.recordId,
        reflectionRecordPayloadRepresentationHeads.recordId,
      ),
      eq(
        reflectionRecordPayloadRepresentations.representation,
        reflectionRecordPayloadRepresentationHeads.representation,
      ),
      eq(
        reflectionRecordPayloadRepresentations.representationGeneration,
        reflectionRecordPayloadRepresentationHeads.currentRepresentationGeneration,
      ),
    ))
    .where(and(
      eq(reflectionRecords.recordId, dependency.recordRef),
      eq(reflectionRecords.disposition, "available"),
      inArray(reflectionRecords.lifecycle, lifecycles),
    ))
    .limit(2);
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  if (!(row.payloadBytes instanceof Uint8Array)) return null;
  const publications = await db.select({
    id: reflectionRecordPublications.publicationId,
  }).from(reflectionRecordPublications).where(and(
    eq(reflectionRecordPublications.recordId, dependency.recordRef),
    eq(reflectionRecordPublications.representation, "ordinary"),
    eq(
      reflectionRecordPublications.representationGeneration,
      row.representationGeneration,
    ),
    eq(reflectionRecordPublications.state, "complete"),
  )).limit(2);
  if (publications.length !== 1) return null;
  try {
    const record = decodeDurableRecordEnvelope({
      recordRef: row.recordRef,
      lifecycle: row.lifecycle,
      structuralHeight: row.structuralHeight,
      processingGeneration: row.processingGeneration,
      payloadBytes: row.payloadBytes,
    });
    return record.semantic.producer.policyVersion === row.producerPolicyVersion
      ? record
      : null;
  } catch {
    return null;
  }
}

/** Transaction-bound historical Journal ancestry reader. */
export async function readRetiredJournalMemoryEvidenceRecordWith(
  db: ReflectionSourceReader,
  dependency: MemoryEvidenceRecordDependency,
  roomId: string,
) {
  const record = await readOrdinaryMemoryEvidenceRecordWith(
    db,
    dependency,
    ["superseded", "resolved"],
  );
  if (record === null
    || (record.lifecycle !== "superseded" && record.lifecycle !== "resolved")
    || record.processingGeneration
      !== dependency.observedProcessingGeneration + 1
    || record.semantic.producer.producerRef !== "stenographer"
    || !record.semantic.sourceOwnedKind?.startsWith("journal_event:")
    || !record.semantic.anchors.some((anchor) =>
      anchor.kind === "room"
      && anchor.role === "origin"
      && anchor.anchorRef === roomId
    )) return null;
  const successors = await db.select({
    predecessorRecordRef: reflectionRecordSuccessors.predecessorRecordId,
    relation: reflectionRecordSuccessors.relation,
  }).from(reflectionRecordSuccessors).where(eq(
    reflectionRecordSuccessors.predecessorRecordId,
    dependency.recordRef,
  )).limit(2);
  return successors.length === 1
    && successors[0]!.predecessorRecordRef === dependency.recordRef
    && successors[0]!.relation
      === (record.lifecycle === "superseded" ? "supersedes" : "resolves")
    ? record
    : null;
}

const MESSAGE_REF = /^message:([1-9][0-9]*)$/u;
const SOUL_REF = /^agent-soul:([0-9a-f-]+)$/iu;
const ROLLUP_REF = /^journal-rollup:([0-9a-f-]+)$/iu;
const JOURNAL_EVENT_REF = /^journal-event:([0-9a-f-]+)$/iu;
const MEMORY_REF = /^memory:([0-9a-f-]+)$/iu;
const INVALID_EXPOSURE = Symbol("invalid_exposure");

function exactFields(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const fields = [...expected].sort();
  return actual.length === fields.length
    && actual.every((field, index) => field === fields[index]);
}

function isStrictStoredDependency(
  value: unknown,
): value is DurableModelExposureDependency {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype
  ) return false;
  const record = value as Record<string, unknown>;
  if (record["kind"] === "record") {
    return exactFields(record, [
      "kind",
      "recordRef",
      "observedProcessingGeneration",
      "terminalAuthorityLeafHandles",
    ]);
  }
  if (record["kind"] !== "source") return false;
  return exactFields(record, [
    "kind",
    "sourceKind",
    "logicalSourceRef",
    ...(Object.hasOwn(record, "observedRevision")
      ? ["observedRevision"]
      : []),
    ...(Object.hasOwn(record, "observedContentFingerprint")
      ? ["observedContentFingerprint"]
      : []),
    "terminalAuthorityLeafHandle",
  ]);
}

function normalizeStoredExposure(
  value: unknown,
): readonly DurableModelExposureDependency[] | undefined
  | typeof INVALID_EXPOSURE {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(isStrictStoredDependency)) {
    return INVALID_EXPOSURE;
  }
  try {
    const carrier = bindModelInputExposure({}, {
      status: "complete",
      dependencies: value,
    });
    const exposure = readModelInputExposure(carrier);
    return exposure?.status === "complete"
      ? exposure.dependencies
      : INVALID_EXPOSURE;
  } catch {
    return INVALID_EXPOSURE;
  }
}

function exactObservedSource(
  dependency: SourceDependency,
  revision: string,
  fingerprint: string,
): boolean {
  return dependency.observedRevision === revision
    && dependency.observedContentFingerprint === fingerprint;
}

function observedRollupAncestry(
  dependency: SourceDependency,
  row: Awaited<ReturnType<typeof findReflectionRollupSourceWith>>,
): readonly DurableModelExposureDependency[] | undefined | null {
  if (row === null || row.content === null) return null;
  const ancestry = normalizeStoredExposure(row.modelExposureDependencies);
  if (ancestry === INVALID_EXPOSURE) return null;
  return exactObservedSource(
    dependency,
    `through:${row.throughEventSequence}:version:${row.compactorVersion}`,
    stenographerJournalRollupObservationFingerprint({
      rollupId: row.id,
      throughEventSequence: row.throughEventSequence,
      content: row.content,
      compactorVersion: row.compactorVersion,
      ...(ancestry === undefined ? {} : { modelExposureDependencies: ancestry }),
    }),
  ) ? ancestry : null;
}

function isObservedLegacyJournalEvent(
  dependency: SourceDependency,
  row: Awaited<ReturnType<typeof findReflectionLegacyJournalEventSourceWith>>,
): boolean {
  return row !== null && row.statement !== null && exactObservedSource(
    dependency,
    `sequence:${row.sequence}:status:${row.status}`,
    stenographerJournalEventObservationFingerprint({
      eventId: row.id,
      sequence: row.sequence,
      kind: row.kind,
      statement: row.statement,
      status: row.status,
    }),
  );
}

function foregroundJournalSourceId(dependency: SourceDependency): string | null {
  const pattern = dependency.sourceKind === "journal_rollup" ? ROLLUP_REF
    : dependency.sourceKind === "journal_event" ? JOURNAL_EVENT_REF : null;
  const id = pattern?.exec(dependency.logicalSourceRef)?.[1];
  // PostgreSQL accepts UUIDs with optional hyphens between groups of four
  // digits and returns their canonical spelling.
  if (id === undefined || !/^[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}$/iu.test(id)) {
    return null;
  }
  return id.toLowerCase().replaceAll("-", "")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5");
}

function sourceResult(
  audience: Audience,
  evidence:
    | Readonly<{ kind: "human"; authorHumanId: string }>
    | Readonly<{
        kind: "derived";
        modelExposureDependencies: readonly DurableModelExposureDependency[];
      }>
    | Readonly<{ kind: "unknown" }>,
): MemorySourceDerivation {
  return Object.freeze({
    status: "current" as const,
    audienceHumanIds: audience.humanIds,
    includesPublicBoundary: audience.includesPublicBoundary,
    ...evidence,
  });
}

/**
 * Adapt exact current product sources to the representation-neutral personal
 * Memory proof. The caller owns the selected Record repository and protected
 * source opener; this adapter never falls back across representations.
 */
export function createPersonalMemoryEvidencePort(
  options: PersonalMemoryEvidencePortOptions,
): ServerMemoryEvidencePort {
  const roomQueries = options.roomQueries ?? {
    findRoomByNamespaceId,
    getRoomWithAccess,
  };

  const readAudience = async (
    namespaceId: string,
    journalRoomId?: string,
  ): Promise<Audience | null> => {
    const room = await roomQueries.findRoomByNamespaceId(namespaceId);
    if (room === null) return null;
    const sourceRoomId = journalRoomId ?? room.roomId;
    if (sourceRoomId !== room.roomId) {
      // A subthread inherits the parent's Namespace but stores its own Journal.
      const [subthread] = await options.db.select({ id: rooms.id })
        .from(rooms)
        .where(and(
          eq(rooms.id, sourceRoomId),
          eq(rooms.parentRoomId, room.roomId),
          eq(rooms.namespaceId, namespaceId),
          eq(rooms.kind, "subthread"),
          isNull(rooms.archivedAt),
        ))
        .limit(1);
      if (subthread === undefined) return null;
    }
    const access = await roomQueries.getRoomWithAccess(sourceRoomId);
    if (access === null || access.namespaceId !== namespaceId) return null;
    const humanIds = await findReflectionEnabledHumanOwnersWith(
      options.db,
      access.humanActorIds,
      options.onDisabledOwner,
    );
    if (humanIds === null) return null;
    options.observeOwners?.(humanIds);
    return Object.freeze({
      roomId: sourceRoomId,
      namespaceId,
      humanIds,
      includesPublicBoundary:
        access.isPublicNamespaceBoundary || access.externalContext === true,
    });
  };

  const readOrdinarySource = async (
    dependency: SourceDependency,
    journalRoomId?: string,
  ): Promise<MemorySourceDerivation | null> => {
    const audience = await readAudience(
      dependency.terminalAuthorityLeafHandle,
      journalRoomId,
    );
    if (audience === null) return null;

    if (dependency.sourceKind === "message") {
      const match = MESSAGE_REF.exec(dependency.logicalSourceRef);
      const messageId = match === null ? Number.NaN : Number(match[1]);
      if (!Number.isSafeInteger(messageId)) return null;
      const row = await findReflectionMessageSourceWith(
        options.db,
        messageId,
        audience.roomId,
        audience.namespaceId,
      );
      if (row !== null && row.sourceUserDisabledAt !== null) {
        options.onDisabledOwner?.();
        return null;
      }
      if (
        row === null
        || row.content === null
        || !exactObservedSource(
          dependency,
          String(row.editRevision),
          reflectionMessageSourceFingerprint({
            id: row.id,
            editRevision: row.editRevision,
            content: row.content,
          }),
        )
      ) return null;
      options.observeOwners?.([row.sourceUserId]);
      if (row.role === "user" && row.externalAuthorship === false) {
        return sourceResult(audience, {
          kind: "human",
          authorHumanId: row.sourceUserId,
        });
      }
      if (
        (row.role === "assistant" || row.role === "tool")
        && row.externalAuthorship === false
      ) {
        if (row.agentId === null) {
          return sourceResult(audience, { kind: "unknown" });
        }
        const carrier = {};
        const persisted = row.metadata?.[MODEL_INPUT_EXPOSURE_METADATA_KEY];
        if (
          !bindModelInputExposureFromAuthorizedPersistedPayload(
            carrier,
            persisted,
          )
        ) return sourceResult(audience, { kind: "unknown" });
        const exposure = readModelInputExposure(carrier);
        return exposure?.status === "complete"
          && exposure.dependencies.length > 0
          ? sourceResult(audience, {
              kind: "derived",
              modelExposureDependencies: exposure.dependencies,
            })
          : sourceResult(audience, { kind: "unknown" });
      }
      return sourceResult(audience, { kind: "unknown" });
    }

    if (dependency.sourceKind === "profile_soul") {
      const match = SOUL_REF.exec(dependency.logicalSourceRef);
      if (match === null) return null;
      const row = await findReflectionProfileSoulSourceWith(
        options.db,
        match[1]!,
      );
      if (row && row.disabledAt !== null) {
        options.onDisabledOwner?.();
        return null;
      }
      if (
        row === null
        || row.soulFile === null
        || !exactObservedSource(
          dependency,
          String(row.soulRevision),
          options.fingerprintProfileSoul({
            agentId: row.agentId,
            profileId: row.profileId,
            userId: row.userId,
            soulRevision: row.soulRevision,
            soulFile: row.soulFile,
          }),
        )
      ) return null;
      options.observeOwners?.([row.userId]);
      return sourceResult(audience, {
        kind: "human",
        authorHumanId: row.userId,
      });
    }

    if (dependency.sourceKind === "journal_rollup") {
      const match = ROLLUP_REF.exec(dependency.logicalSourceRef);
      if (match === null) return null;
      const row = await findReflectionRollupSourceWith(
        options.db,
        match[1]!,
        audience.roomId,
        audience.namespaceId,
      );
      const ancestry = observedRollupAncestry(dependency, row);
      if (ancestry === null) return null;
      return ancestry === undefined
        ? sourceResult(audience, { kind: "unknown" })
        : sourceResult(audience, {
            kind: "derived",
            modelExposureDependencies: ancestry,
          });
    }

    if (dependency.sourceKind === "journal_event") {
      const match = JOURNAL_EVENT_REF.exec(dependency.logicalSourceRef);
      if (match === null) return null;
      const row = await findReflectionLegacyJournalEventSourceWith(
        options.db,
        match[1]!,
        audience.roomId,
        audience.namespaceId,
      );
      return isObservedLegacyJournalEvent(dependency, row)
        ? sourceResult(audience, { kind: "unknown" })
        : null;
    }

    if (dependency.sourceKind === "memory") {
      const match = MEMORY_REF.exec(dependency.logicalSourceRef);
      if (match === null) return null;
      const row = await findReflectionMemorySourceWith(
        options.db,
        match[1]!,
        audience.namespaceId,
      );
      if (
        row === null
        || row.content === null
        || row.type === null
        || row.contentRevision < 0
        || options.fingerprints === undefined
        || !exactObservedSource(
          dependency,
          String(row.contentRevision),
          options.fingerprints.memory({
            id: row.id,
            type: row.type,
            content: row.content,
            contentRevision: row.contentRevision,
          }),
        )
      ) return null;
      const ancestry = normalizeStoredExposure(
        row.modelExposureDependencies,
      );
      if (ancestry === INVALID_EXPOSURE) return null;
      const currentNamespaceIds = await findReflectionMemoryNamespaceIdsWith(
        options.db,
        row.id,
        audience.namespaceId,
      );
      if (currentNamespaceIds === null) {
        return sourceResult(audience, { kind: "unknown" });
      }
      if (
        currentNamespaceIds.length === 0
        || !currentNamespaceIds.includes(audience.namespaceId)
      ) return null;
      const audiences = [audience];
      for (const namespaceId of currentNamespaceIds) {
        if (namespaceId === audience.namespaceId) continue;
        const current = await readAudience(namespaceId);
        if (current === null) return null;
        audiences.push(current);
      }
      const currentAudience = {
        roomId: audience.roomId,
        namespaceId: audience.namespaceId,
        humanIds: [...new Set(audiences.flatMap((value) => value.humanIds))]
          .sort(),
        includesPublicBoundary: audiences.some((value) =>
          value.includesPublicBoundary
        ),
      };
      // The fingerprint establishes current legacy content. Revision zero
      // still cannot establish exclusive authorship for personal funding.
      return row.contentRevision === 0 || ancestry === undefined
        ? sourceResult(currentAudience, { kind: "unknown" })
        : sourceResult(currentAudience, {
            kind: "derived",
            modelExposureDependencies: ancestry,
          });
    }

    return null;
  };

  const result: ServerMemoryEvidencePort = {
    readRecord: options.readRecord,
    beginForegroundJournalValidation(roomId) {
      const audiences = new Map<string, Promise<Audience | null>>();
      let observedProtected = false;
      const ordinarySelectionIsCurrent = () => {
        observedProtected ||= options.selected().selectedRepresentation !== "ordinary";
        return !observedProtected;
      };
      const readSources = async (sources: readonly SourceDependency[]) => {
        const results: (readonly DurableModelExposureDependency[] | null)[] =
          sources.map(() => null);
        if (sources.length === 0 || !ordinarySelectionIsCurrent()) return results;

        const byNamespace = new Map<string, {
          dependency: SourceDependency;
          id: string;
          index: number;
        }[]>();
        for (const [index, dependency] of sources.entries()) {
          const id = foregroundJournalSourceId(dependency);
          if (id === null) continue;
          const namespaceId = dependency.terminalAuthorityLeafHandle;
          const entries = byNamespace.get(namespaceId) ?? [];
          entries.push({ dependency, id, index });
          byNamespace.set(namespaceId, entries);
        }

        await Promise.all([...byNamespace].map(async ([namespaceId, entries]) => {
          let currentAudience = audiences.get(namespaceId);
          if (currentAudience === undefined) {
            currentAudience = readAudience(namespaceId, roomId);
            audiences.set(namespaceId, currentAudience);
          }
          const audience = await currentAudience;
          if (audience === null) return;

          const rollupIds = new Set<string>();
          const eventIds = new Set<string>();
          for (const { dependency, id } of entries) {
            const ids = dependency.sourceKind === "journal_rollup" ? rollupIds : eventIds;
            ids.add(id);
          }
          const [rollups, events] = await Promise.all([
            findReflectionRollupSourcesWith(
              options.db, [...rollupIds], audience.roomId, audience.namespaceId,
            ),
            findReflectionLegacyJournalEventSourcesWith(
              options.db, [...eventIds], audience.roomId, audience.namespaceId,
            ),
          ]);
          const rollupsById = new Map(rollups.map((row) => [row.id, row]));
          const eventsById = new Map(events.map((row) => [row.id, row]));
          for (const { dependency, id, index } of entries) {
            results[index] = dependency.sourceKind === "journal_rollup"
              ? observedRollupAncestry(dependency, rollupsById.get(id) ?? null) ?? null
              : isObservedLegacyJournalEvent(dependency, eventsById.get(id) ?? null)
                ? []
                : null;
          }
        }));
        return results;
      };
      return {
        readSources,
        async isCurrent() {
          if (audiences.size === 0) return !observedProtected;
          if (!ordinarySelectionIsCurrent()) return false;
          const current = await Promise.all([...audiences].map(async ([namespaceId, prior]) => {
            const [observed, resolved] = await Promise.all([prior, readAudience(namespaceId, roomId)]);
            if (observed === null || resolved === null) return observed === resolved;
            return observed.roomId === resolved.roomId
              && observed.namespaceId === resolved.namespaceId
              && observed.includesPublicBoundary === resolved.includesPublicBoundary
              && sameAuthorityLeaves(observed.humanIds, resolved.humanIds);
          }));
          return ordinarySelectionIsCurrent() && current.every(Boolean);
        },
      };
    },
    async readForegroundJournalSource(roomId, dependency) {
      if (options.selected().selectedRepresentation !== "ordinary"
        || (dependency.sourceKind !== "journal_rollup" && dependency.sourceKind !== "journal_event")) return null;
      const evidence = await readOrdinarySource(dependency, roomId);
      if (evidence === null) return null;
      if (dependency.sourceKind === "journal_event") return [];
      return evidence.kind === "derived" ? evidence.modelExposureDependencies : null;
    },
    async readSource(dependency: SourceDependency) {
      const selection = options.selected();
      return selection.selectedRepresentation === "ordinary"
        ? readOrdinarySource(dependency)
        : options.openProtectedSource?.(dependency) ?? null;
    },
    async readAudience(terminalAuthorityLeafHandle: string) {
      const resolved = await readAudience(terminalAuthorityLeafHandle);
      return resolved === null
        ? null
        : {
            humanIds: resolved.humanIds,
            includesPublicBoundary: resolved.includesPublicBoundary,
          };
    },
  };
  return Object.freeze(result);
}
