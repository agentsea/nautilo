import { describe, expect, test } from "bun:test";
import { DurableSleepSourceOwnerDisabledError, runDependencyLossRewrite } from "@nautilo/reflection";
import type { EffectiveAudienceAlternative } from "@nautilo/reflection/authority";

import {
  ExactGroundedDependencyLossResolver,
  resolveCurrentDependencyInputRef,
} from "../../src/server";

const dependency = {
  sourceKind: "memory",
  logicalSourceRef: "memory:one",
  observedRevision: "1",
  observedContentFingerprint: "sha256:old",
  terminalAuthorityLeafHandle: "namespace:one",
  authorityBearing: true,
} as const;

const input = {
  claim: { logicalObjectRef: "record:parent", generation: 1, recordRef: "record:parent",
    changeReason: "dependency_lost", stage: "organization", leaseToken: "lease:parent" },
  record: {
    recordRef: "record:parent",
    semantic: {
      observedContentFingerprint: "sha256:parent",
      posture: "derived",
      statement: "Postgres won because of durable queries and managed hosting.",
      sourceDependencies: [dependency],
      anchors: [{ anchorRef: "room:one", kind: "room", role: "origin" }],
      childRecordRefs: ["record:remaining"],
      producer: { producerRef: "organizer", policyVersion: "v1" },
      terminalAuthorityLeafHandles: ["namespace:one"],
    },
    lifecycle: "current",
    structuralHeight: 1,
    processingGeneration: 1,
  },
  binding: {
    roomAnchorRef: "room:one",
    invocationAudience: {
      humanRefs: ["human:one"],
      includesPublicBoundary: false,
    },
    readBindingRef: "read:one",
    searchBindingRef: "search:one",
    publicationBindingRef: "publish:one",
  },
  maxVisitedRecords: 100,
} as const;

describe("exact grounded dependency loss", () => {
  test("a caller binding mismatch holds the claim without invalidating the source", async () => {
    const invalidations: unknown[] = [];
    const source = { ...dependency, sourceKind: "message", logicalSourceRef: "message:12" };
    const resolver = new ExactGroundedDependencyLossResolver({
      repository: {} as never,
      eligibility: {} as never,
      source: { async readExact() { return { status: "unavailable", reason: "outside_binding" }; } },
      inheritedMemorySource: { async readExactDeclaredMemory() { return { status: "not_applicable" }; } },
      invalidation: { async admit(value) { invalidations.push(value); } },
      statements: { async rewrite() { throw new Error("Unexpected rewrite"); } },
    });
    expect(await resolver.resolve({
      ...input,
      record: { ...input.record, semantic: {
        ...input.record.semantic, childRecordRefs: [], sourceDependencies: [source],
      } },
    })).toEqual({ status: "unavailable" });
    expect(invalidations).toEqual([]);
  });

  test("only current native Journal leaves can verify an out-of-binding message, including a final recheck", async () => {
    const message = { ...dependency, sourceKind: "message", logicalSourceRef: "message:12" };
    const native = { ...input.record, structuralHeight: 0, semantic: {
      ...input.record.semantic, childRecordRefs: [], sourceDependencies: [message],
      producer: { producerRef: "stenographer", policyVersion: "v1" },
      sourceOwnedKind: "journal_event:decision",
      observedLogicalObjectRef: input.record.recordRef,
    } };
    const invalidations: string[] = [];
    let status: "verified" | "revoked" | "changed" | "disabled" = "verified";
    let checks = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      repository: {} as never, eligibility: {} as never,
      source: { async readExact() { return { status: "unavailable", reason: "outside_binding" }; } },
      nativeJournalSource: { async verifyNativeJournalMessage(request) {
        checks += 1;
        if (status === "disabled") return { status: "unavailable", reason: "source_owner_disabled" };
        expect(request).toMatchObject({
          owningRecordRef: input.record.recordRef, originRoomId: input.binding.roomAnchorRef,
          originBindingRef: input.binding.publicationBindingRef, dependency: message,
          invocationAudience: input.binding.invocationAudience,
        });
        if (status === "changed") return { status: "changed" };
        if (status === "revoked" && checks === 2) return { status: "unavailable" };
        return { status: "verified", kind: "message" };
      } },
      invalidation: { async admit({ reason }) { invalidations.push(reason); } },
      statements: { async rewrite() { throw new Error("Unexpected model request"); } },
    });
    for (const record of [
      { ...native, lifecycle: "stale" as const },
      { ...native, semantic: { ...native.semantic, producer: input.record.semantic.producer } },
      { ...native, semantic: { ...native.semantic, observedLogicalObjectRef: "foreign-event" } },
      { ...native, semantic: { ...native.semantic, terminalAuthorityLeafHandles: ["foreign"] } },
    ]) expect(await resolver.resolve({ ...input, record })).toEqual({ status: "unavailable" });
    expect(checks).toBe(0);
    expect(await resolver.resolve({ ...input, record: native })).toEqual({ status: "stable" });
    expect(checks).toBe(2);
    checks = 0;
    status = "disabled";
    const failure = await resolver.resolve({ ...input, record: native }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DurableSleepSourceOwnerDisabledError);
    expect(invalidations).toEqual([]);
    checks = 0;
    status = "revoked";
    expect(await resolver.resolve({ ...input, record: native })).toEqual({ status: "unavailable" });
    expect(checks).toBe(2);
    expect(invalidations).toEqual([]);
    status = "changed";
    expect(await resolver.resolve({ ...input, record: native })).toEqual({ status: "journal_repair_required" });
    expect(invalidations).toEqual(["changed"]);
  });

  test.each(["current", "stale"] as const)(
    "leaves a %s native Journal event with its owner on partial or total loss",
    async (lifecycle) => {
      const messages = ["message:1", "message:2"].map((logicalSourceRef) => ({
        ...dependency, sourceKind: "message" as const, logicalSourceRef,
      }));
      const journal = {
        ...input,
        record: {
          ...input.record,
          lifecycle,
          structuralHeight: 0,
          semantic: {
            ...input.record.semantic,
            producer: { producerRef: "stenographer", policyVersion: "v1" },
            sourceOwnedKind: "journal_event:fact",
            childRecordRefs: [],
            sourceDependencies: messages,
          },
        },
      };
      const changed = new Set(messages.map((source) => source.logicalSourceRef));
      const reads: string[] = [];
      const invalidations: string[] = [];
      const resolver = new ExactGroundedDependencyLossResolver({
        eligibility: {} as never,
        repository: {} as never,
        source: { async readExact({ dependency: source }) {
          reads.push(source.logicalSourceRef);
          return changed.has(source.logicalSourceRef)
            ? { status: "changed" as const }
            : { status: "available" as const, kind: "message" as const, content: "Current message." };
        } },
        invalidation: { async admit({ dependency: source }) { invalidations.push(source.logicalSourceRef); } },
        statements: { async rewrite() { throw new Error("Journal leaves must never invoke the Organizer model"); } },
      });

      expect(await resolver.resolve(journal)).toEqual({ status: "journal_repair_required" });
      changed.delete("message:1");
      expect(await resolver.resolve(journal)).toEqual({ status: "journal_repair_required" });
      changed.clear();
      expect(await resolver.resolve(journal)).toEqual({ status: "stable" });
      expect(reads).toEqual(["message:1", "message:2", "message:1", "message:2", "message:1", "message:2"]);
      expect(invalidations).toEqual(["message:1", "message:2", "message:2"]);
    },
  );

  test.each([
    ["progress", { status: "waiting", retryAt: 123 }, 1],
    ["installed", { status: "stable" }, 1],
    ["still denied", { status: "journal_repair_required" }, 1],
    ["generation changed during repair", { status: "journal_repair_required" }, 1],
    ["initial generation mismatch", { status: "unavailable" }, 0],
    ["owner unavailable", { status: "journal_repair_required" }, 1],
    ["no ordinary authority port", { status: "journal_repair_required" }, 0],
    ["historical input", { status: "journal_repair_required" }, 0],
  ] as const)("checks exact Journal exposure authority on %s", async (scenario, decision, expectedRepairs) => {
    const exposure = {
      kind: "record" as const, recordRef: "journal:prior", observedProcessingGeneration: 1,
      terminalAuthorityLeafHandles: ["namespace:one"],
    };
    const ancestor = {
      ...input.record, recordRef: exposure.recordRef,
      lifecycle: scenario === "historical input" ? "superseded" as const : "current" as const,
      processingGeneration: scenario === "initial generation mismatch" || scenario === "historical input" ? 2 : 1,
    };
    let repairs = 0;
    let checks = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      repository: {
        async read() {
          return { status: "available", record: scenario === "generation changed during repair" && repairs > 0
            ? { ...ancestor, processingGeneration: 2 } : ancestor };
        },
        async readSuccessors() {
          return { status: "available", page: { items: [{
            predecessorRecordRef: ancestor.recordRef, successorRecordRef: "journal:next", relation: "supersedes",
          }] } };
        },
      } as never,
      eligibility: {
        async check() {
          checks += 1;
          return scenario === "installed" && repairs > 0 ? { status: "eligible" } : { status: "unavailable" };
        },
      } as never,
      ...(scenario === "no ordinary authority port" ? {} : { replacementAuthority: {
        async ensureCurrentAuthority({ recordRef, processingGeneration }) {
          repairs += 1;
          expect([recordRef, processingGeneration]).toEqual([exposure.recordRef, exposure.observedProcessingGeneration]);
          if (scenario === "progress") return { status: "waiting" as const, retryAt: 123 };
          if (scenario === "owner unavailable") return { status: "unavailable" as const };
          return { status: "ready" as const };
        },
      } }),
      source: { async readExact() { return { status: "available", kind: "message", content: "Current message." }; } },
      invalidation: { async admit() { throw new Error("The exact message did not change"); } },
      statements: { async rewrite() { throw new Error("Journal repair must not use the Organizer model"); } },
    });
    const message = { ...dependency, sourceKind: "message", logicalSourceRef: "message:1" };
    const result = await resolver.resolve({
      ...input,
      record: {
        ...input.record, structuralHeight: 0, semantic: {
          ...input.record.semantic, producer: { producerRef: "stenographer", policyVersion: "v1" },
          sourceOwnedKind: "journal_event:fact", sourceDependencies: [message],
          modelExposureDependencies: [exposure], childRecordRefs: [],
        },
      },
    });
    expect(result).toEqual(decision);
    expect(repairs).toBe(expectedRepairs);
    if (scenario === "installed" || scenario === "still denied") expect(checks).toBe(2);
  });

  test.each(["restored", "denied", "successor changed", "generation changed", "source deleted"] as const)(
    "reopens historical Journal evidence after its owner proof when %s", async (outcome) => {
      const exposure = { kind: "record" as const, recordRef: "prior",
        observedProcessingGeneration: 1, terminalAuthorityLeafHandles: ["namespace:one"] };
      const message = { ...dependency, sourceKind: "message", logicalSourceRef: "message:1" };
      const journal = { ...input, record: { ...input.record, structuralHeight: 0, semantic: {
        ...input.record.semantic, producer: { producerRef: "stenographer", policyVersion: "v1" },
        observedLogicalObjectRef: input.record.recordRef, sourceOwnedKind: "journal_event:fact",
        sourceDependencies: [message], modelExposureDependencies: [exposure], childRecordRefs: [],
      } } };
      let resumed = false;
      const resolver = new ExactGroundedDependencyLossResolver({
        repository: {
          async read() { return { status: "available", record: { ...input.record,
            recordRef: exposure.recordRef, lifecycle: "resolved",
            processingGeneration: resumed && outcome === "generation changed" ? 3 : 2 } }; },
          async readSuccessors() { return { status: "available", page: { items: [{
            predecessorRecordRef: exposure.recordRef, successorRecordRef: input.record.recordRef,
            relation: resumed && outcome === "successor changed" ? "supersedes" : "resolves",
          }] } }; },
        } as never,
        eligibility: { async check() {
          return { status: resumed && outcome !== "denied" ? "eligible" : "unavailable" };
        } } as never,
        replacementAuthority: {
          async ensureCurrentAuthority() { throw new Error("Retired input cannot own a replacement proof"); },
          async ensureHistoricalJournalInput(request) {
            expect(request).toEqual({ ownerProcessingGeneration: 1, historicalRecordRef: exposure.recordRef });
            return resumed ? { status: "unavailable" } : { status: "waiting", retryAt: 123 };
          },
        },
        source: { async readExact() { return resumed && outcome === "source deleted"
          ? { status: "changed" } : { status: "available", kind: "message", content: "Current message." }; } },
        invalidation: { async admit() {} },
        statements: { async rewrite() { throw new Error("Journal proof must never invoke the Organizer"); } },
      });
      expect(await resolver.resolve(journal)).toEqual({ status: "waiting", retryAt: 123 });
      resumed = true;
      const result = await resolver.resolve(journal);
      expect(result.status).toBe(outcome === "restored" ? "stable"
        : outcome === "denied" || outcome === "source deleted" ? "journal_repair_required" : "unavailable");
    },
  );

  test("withholds a changed source and rewrites only from remaining support", async () => {
    let rewriteInput: unknown;
    const invalidations: unknown[] = [];
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: { async check() { return { status: "eligible" }; } } as never,
      repository: {
        async read() {
          return {
            status: "available",
            record: {
              ...input.record,
              recordRef: "record:remaining",
              semantic: {
                ...input.record.semantic,
                statement: "Postgres supports the required durable queries.",
                sourceDependencies: [],
                childRecordRefs: [],
              },
              structuralHeight: 0,
            },
          };
        },
      } as never,
      source: { async readExact() { return { status: "changed" }; } },
      invalidation: { async admit(value) { invalidations.push(value); } },
      statements: {
        async rewrite(value) {
          rewriteInput = value;
          return {
            status: "available",
            statement: "Postgres remains supported by the required durable queries.",
            modelCalls: 1,
          };
        },
      },
    });

    expect(await resolver.resolve(input)).toEqual({
      status: "partial_loss",
      replacementStatement:
        "Postgres remains supported by the required durable queries.",
      modelCalls: 1,
      remainingChildRecordRefs: ["record:remaining"],
      remainingSourceDependencies: [],
      remainingModelExposureDependencies: [{
        kind: "record",
        recordRef: "record:remaining",
        observedProcessingGeneration: 1,
        terminalAuthorityLeafHandles: ["namespace:one"],
      }],
    });
    expect(rewriteInput).toMatchObject({
      remainingSupportStatements: [
        "Postgres supports the required durable queries.",
      ],
    });
    expect(invalidations).toEqual([{ dependency, reason: "changed" }]);
  });

  test("waits when a source cannot be read exactly", async () => {
    let rewrites = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: { async check() { return { status: "unavailable" }; } } as never,
      repository: {} as never,
      source: { async readExact() { return { status: "unavailable" }; } },
      invalidation: { async admit() {} },
      statements: {
        async rewrite() {
          rewrites += 1;
          return { status: "unavailable" };
        },
      },
    });
    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          childRecordRefs: [],
        },
      },
    })).toEqual({ status: "unavailable" });
    expect(rewrites).toBe(0);
  });

  test("settles stable when its only structural source is exact but too large to return", async () => {
    const reads: unknown[] = [];
    let rewrites = 0;
    const invalidations: unknown[] = [];
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      repository: {} as never,
      source: {
        async readExact(value) {
          reads.push(value);
          return { status: "verified" as const, kind: "memory" as const };
        },
      },
      invalidation: { async admit(value) { invalidations.push(value); } },
      statements: {
        async rewrite() {
          rewrites += 1;
          return { status: "unavailable" as const };
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          childRecordRefs: [],
          modelExposureDependencies: [{
            kind: "source",
            sourceKind: dependency.sourceKind,
            logicalSourceRef: dependency.logicalSourceRef,
            observedRevision: dependency.observedRevision,
            observedContentFingerprint: dependency.observedContentFingerprint,
            terminalAuthorityLeafHandle: dependency.terminalAuthorityLeafHandle,
          }],
        },
      },
    })).toEqual({ status: "stable" });
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({
      dependency,
      evidenceBindingRef: input.binding.readBindingRef,
      returnedBytesMaximum: 8_192,
    });
    expect(rewrites).toBe(0);
    expect(invalidations).toEqual([]);
  });

  test("settles stable when its only historical exposure is exact but too large to return", async () => {
    let rewrites = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      repository: {} as never,
      source: {
        async readExact() {
          return { status: "verified" as const, kind: "message" as const };
        },
      },
      invalidation: { async admit() { throw new Error("unexpected invalidation"); } },
      statements: {
        async rewrite() {
          rewrites += 1;
          return { status: "unavailable" as const };
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [],
          childRecordRefs: [],
          modelExposureDependencies: [{
            kind: "source",
            sourceKind: dependency.sourceKind,
            logicalSourceRef: dependency.logicalSourceRef,
            observedRevision: dependency.observedRevision,
            observedContentFingerprint: dependency.observedContentFingerprint,
            terminalAuthorityLeafHandle: dependency.terminalAuthorityLeafHandle,
          }],
        },
      },
    })).toEqual({ status: "stable" });
    expect(rewrites).toBe(0);
  });

  test("omits an oversized exposure-only source from a mixed-loss rewrite", async () => {
    const changedDependency = {
      ...dependency,
      logicalSourceRef: "memory:changed",
    };
    const oversizedExposure = {
      kind: "source" as const,
      sourceKind: "message",
      logicalSourceRef: "message:42",
      observedRevision: "2",
      observedContentFingerprint: "sha256:oversized",
      terminalAuthorityLeafHandle: "namespace:one",
    };
    let rewriteInput: unknown;
    const invalidations: unknown[] = [];
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: { async check() { return { status: "eligible" as const }; } } as never,
      repository: {
        async read() {
          return {
            status: "available" as const,
            record: {
              ...input.record,
              recordRef: "record:remaining",
              structuralHeight: 0,
              semantic: {
                ...input.record.semantic,
                statement: "Exact renderable Record support.",
                sourceDependencies: [],
                childRecordRefs: [],
              },
            },
          };
        },
      } as never,
      source: {
        async readExact({ dependency: current }) {
          return current.logicalSourceRef === changedDependency.logicalSourceRef
            ? { status: "changed" as const }
            : { status: "verified" as const, kind: "message" as const };
        },
      },
      invalidation: { async admit(value) { invalidations.push(value); } },
      statements: {
        async rewrite(value) {
          rewriteInput = value;
          return {
            status: "available" as const,
            statement: "Replacement uses only renderable current support.",
            modelCalls: 1 as const,
          };
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [changedDependency],
          modelExposureDependencies: [oversizedExposure],
        },
      },
    })).toMatchObject({
      status: "partial_loss",
      remainingSourceDependencies: [],
      remainingModelExposureDependencies: [{
        kind: "record",
        recordRef: "record:remaining",
      }],
    });
    expect(rewriteInput).toMatchObject({
      remainingSupportStatements: ["Exact renderable Record support."],
      modelExposureDependencies: [{ kind: "record", recordRef: "record:remaining" }],
    });
    expect(JSON.stringify(rewriteInput)).not.toContain("message:42");
    expect(invalidations).toEqual([{ dependency: changedDependency, reason: "changed" }]);
  });

  test("does not rewrite mixed loss from oversized structural source bytes", async () => {
    const changedDependency = { ...dependency, logicalSourceRef: "memory:changed" };
    let rewrites = 0;
    const invalidations: unknown[] = [];
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      repository: {} as never,
      source: {
        async readExact({ dependency: current }) {
          return current.logicalSourceRef === dependency.logicalSourceRef
            ? { status: "verified" as const, kind: "message" as const }
            : { status: "changed" as const };
        },
      },
      invalidation: { async admit(value) { invalidations.push(value); } },
      statements: {
        async rewrite() {
          rewrites += 1;
          return { status: "unavailable" as const };
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [dependency, changedDependency],
          childRecordRefs: [],
        },
      },
    })).toEqual({ status: "unavailable" });
    expect(rewrites).toBe(0);
    expect(invalidations).toEqual([{ dependency: changedDependency, reason: "changed" }]);
  });

  test("reopens declared inherited Memory and revalidates it before rewrite", async () => {
    const changedDependency = {
      ...dependency,
      logicalSourceRef: "memory:changed",
    };
    const inheritedReads: unknown[] = [];
    const invalidations: unknown[] = [];
    let rewriteInput: unknown;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      repository: {} as never,
      source: {
        async readExact({ dependency: current }) {
          return current.logicalSourceRef === dependency.logicalSourceRef
            ? { status: "unavailable" as const }
            : { status: "changed" as const };
        },
      },
      inheritedMemorySource: {
        async readExactDeclaredMemory(value) {
          inheritedReads.push(value);
          return {
            status: "available",
            kind: "memory",
            content: "Exact inherited Memory support.",
          };
        },
      },
      invalidation: { async admit(value) { invalidations.push(value); } },
      statements: {
        async rewrite(value) {
          rewriteInput = value;
          return {
            status: "available",
            statement: "Inherited support remains current.",
            modelCalls: 1,
          };
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [dependency, changedDependency],
          childRecordRefs: [],
        },
      },
    })).toMatchObject({
      status: "partial_loss",
      remainingSourceDependencies: [dependency],
    });
    expect(inheritedReads).toHaveLength(2);
    expect(inheritedReads[0]).toMatchObject({
      dependency,
      owningRecordRef: input.record.recordRef,
      evidenceBindingRef: input.binding.readBindingRef,
      invocationAudience: input.binding.invocationAudience,
    });
    expect(rewriteInput).toMatchObject({
      remainingSupportStatements: ["Exact inherited Memory support."],
      modelExposureDependencies: [{
        kind: "source",
        sourceKind: dependency.sourceKind,
        logicalSourceRef: dependency.logicalSourceRef,
        observedRevision: dependency.observedRevision,
        observedContentFingerprint: dependency.observedContentFingerprint,
        terminalAuthorityLeafHandle: dependency.terminalAuthorityLeafHandle,
      }],
    });
    const assertEvidenceCurrent = (rewriteInput as {
      assertEvidenceCurrent: (
        audience: Readonly<{
          humanRefs: readonly string[];
          includesPublicBoundary: boolean;
        }>,
      ) => Promise<boolean>;
    }).assertEvidenceCurrent;
    const currentAudience = {
      humanRefs: ["human:one", "human:two"],
      includesPublicBoundary: false,
    } as const;
    expect(await assertEvidenceCurrent(currentAudience)).toBe(true);
    expect(inheritedReads).toHaveLength(3);
    expect(inheritedReads[2]).toMatchObject({
      invocationAudience: currentAudience,
    });
    expect(invalidations).toEqual([{
      dependency: changedDependency,
      reason: "changed",
    }]);
  });

  test("leaves undeclared or inaccessible inherited Memory untouched", async () => {
    for (const variant of ["undeclared", "inaccessible"] as const) {
      const invalidations: unknown[] = [];
      let inheritedReads = 0;
      const resolver = new ExactGroundedDependencyLossResolver({
        eligibility: {} as never,
        repository: {} as never,
        source: { async readExact() { return { status: "unavailable" }; } },
        inheritedMemorySource: {
          async readExactDeclaredMemory() {
            inheritedReads += 1;
            return { status: "unavailable" };
          },
        },
        invalidation: { async admit(value) { invalidations.push(value); } },
        statements: {} as never,
      });
      expect(await resolver.resolve({
        ...input,
        record: {
          ...input.record,
          semantic: {
            ...input.record.semantic,
            childRecordRefs: [],
            terminalAuthorityLeafHandles: variant === "undeclared"
              ? ["namespace:other"]
              : [dependency.terminalAuthorityLeafHandle],
          },
        },
      })).toEqual({ status: "unavailable" });
      expect(inheritedReads).toBe(variant === "undeclared" ? 0 : 1);
      expect(invalidations).toEqual([]);
    }
  });

  test("stops before rewrite when inherited Memory access is revoked", async () => {
    const changedDependency = {
      ...dependency,
      logicalSourceRef: "memory:changed",
    };
    let inheritedReads = 0;
    let rewrites = 0;
    const invalidations: unknown[] = [];
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      repository: {} as never,
      source: {
        async readExact({ dependency: current }) {
          return current.logicalSourceRef === dependency.logicalSourceRef
            ? { status: "unavailable" as const }
            : { status: "changed" as const };
        },
      },
      inheritedMemorySource: {
        async readExactDeclaredMemory() {
          inheritedReads += 1;
          return inheritedReads === 1
            ? {
                status: "available",
                kind: "memory",
                content: "Exact inherited Memory support.",
              }
            : { status: "unavailable" };
        },
      },
      invalidation: { async admit(value) { invalidations.push(value); } },
      statements: {
        async rewrite() {
          rewrites += 1;
          return { status: "unavailable" };
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [dependency, changedDependency],
          childRecordRefs: [],
        },
      },
    })).toEqual({ status: "unavailable" });
    expect(inheritedReads).toBe(2);
    expect(rewrites).toBe(0);
    expect(invalidations).toEqual([{
      dependency: changedDependency,
      reason: "changed",
    }]);
  });

  test.each([0, 1])("refuses the next provider call when inherited Memory is revoked after %i calls", async (allowedCalls) => {
    const changedDependency = {
      ...dependency,
      logicalSourceRef: "memory:changed",
    };
    let wires = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      repository: {} as never,
      source: {
        async readExact({ dependency: current }) {
          return current.logicalSourceRef === dependency.logicalSourceRef
            ? { status: "unavailable" as const }
            : { status: "changed" as const };
        },
      },
      inheritedMemorySource: {
        async readExactDeclaredMemory(value) {
          return value.invocationAudience.humanRefs.includes("human:revoked")
            ? { status: "unavailable" }
            : {
                status: "available",
                kind: "memory",
                content: "Exact inherited Memory support.",
              };
        },
      },
      invalidation: { async admit() {} },
      statements: {
        async rewrite(value) {
          const revoked = new Error("access revoked");
          try {
            const result = await runDependencyLossRewrite({
              remainingSupportStatements: value.remainingSupportStatements,
              invoke: async () => {
                const audience = wires === allowedCalls
                  ? { humanRefs: ["human:revoked"], includesPublicBoundary: false }
                  : input.binding.invocationAudience;
                if (!await value.assertEvidenceCurrent(audience)) throw revoked;
                wires++;
                // An invalid first response exercises the real corrective call.
                return "{}";
              },
            });
            if (!result.ok) throw new Error("expected revocation before retry exhaustion");
            return { status: "available", statement: result.statement, modelCalls: result.attempts };
          } catch (error) {
            if (error !== revoked) throw error;
            return { status: "unavailable" };
          }
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [dependency, changedDependency],
          childRecordRefs: [],
        },
      },
    })).toEqual({ status: "unavailable" });
    expect(wires).toBe(allowedCalls);
  });

  test.each([0, 1])("refuses the next provider call when retained Record access is revoked after %i calls", async (allowedCalls) => {
    const recordRefs = Array.from({ length: 5 }, (_, index) => `record:support:${index + 1}`);
    let wires = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {
        async check({ invocationAudience }: { invocationAudience: EffectiveAudienceAlternative }) {
          return invocationAudience.humanRefs.includes("human:revoked")
            ? { status: "unavailable" as const, reason: "not_eligible" as const }
            : { status: "eligible" as const };
        },
      } as never,
      recordBindings: {
        async read(recordRef) {
          return {
            originPublicationBindingRef: `binding:${recordRef}`,
            currentAccessBindingRefs: [`binding:${recordRef}`],
            representationGeneration: 1,
            authorityProjectionGeneration: 1,
          };
        },
      },
      recordState: {
        async readState() {
          return {
            status: "available" as const,
            lifecycle: "current" as const,
            processingGeneration: 1,
            disposition: "available" as const,
          };
        },
        async readSuccessors() {
          return { status: "available" as const, successorRecordRefs: [], complete: true };
        },
      },
      repository: {
        async read({ recordRef }: { recordRef: string }) {
          return {
            status: "available" as const,
            record: {
              ...input.record,
              recordRef,
              structuralHeight: 0,
              semantic: {
                ...input.record.semantic,
                observedContentFingerprint: `sha256:${recordRef}`,
                statement: `Exact support from ${recordRef}.`,
                sourceDependencies: [],
                childRecordRefs: [],
              },
            },
          };
        },
      } as never,
      source: { async readExact() { return { status: "changed" as const }; } },
      invalidation: { async admit() {} },
      statements: {
        async rewrite(value) {
          const revoked = new Error("record access revoked");
          try {
            const result = await runDependencyLossRewrite({
              remainingSupportStatements: value.remainingSupportStatements,
              invoke: async () => {
                const audience = wires === allowedCalls
                  ? { humanRefs: ["human:revoked"], includesPublicBoundary: false }
                  : input.binding.invocationAudience;
                if (!await value.assertEvidenceCurrent(audience)) throw revoked;
                wires += 1;
                return "{}";
              },
            });
            if (!result.ok) throw new Error("expected revocation before retry exhaustion");
            return {
              status: "available" as const,
              statement: result.statement,
              modelCalls: result.attempts,
            };
          } catch (error) {
            if (error !== revoked) throw error;
            return { status: "unavailable" as const };
          }
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          childRecordRefs: recordRefs,
        },
      },
    })).toEqual({ status: "unavailable" });
    expect(wires).toBe(allowedCalls);
  });

  test("reopens an exact retained Record coordinate for every current-evidence check", async () => {
    type CurrentState = {
      bindingAvailable: boolean;
      disposition: "available" | "blocked";
      eligible: boolean;
      lifecycle: "current" | "superseded";
      processingGeneration: number;
      statement: string;
      fingerprint: string;
      leaves: string[];
    };
    const original = (): CurrentState => ({
      bindingAvailable: true,
      disposition: "available",
      eligible: true,
      lifecycle: "current",
      processingGeneration: 1,
      statement: "Exact retained Record support.",
      fingerprint: "sha256:retained",
      leaves: ["namespace:one"],
    });
    let current = original();
    const audiences: unknown[] = [];
    let rewriteInput: unknown;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {
        async check({ invocationAudience }: { invocationAudience: unknown }) {
          audiences.push(invocationAudience);
          return current.eligible
            ? { status: "eligible" as const }
            : { status: "unavailable" as const, reason: "not_eligible" as const };
        },
      } as never,
      recordBindings: {
        async read() {
          return current.bindingAvailable
            ? {
                originPublicationBindingRef: "binding:current",
                currentAccessBindingRefs: ["binding:current"],
                representationGeneration: 1,
                authorityProjectionGeneration: 1,
              }
            : null;
        },
      },
      recordState: {
        async readState() {
          return {
            status: "available" as const,
            lifecycle: current.lifecycle,
            processingGeneration: current.processingGeneration,
            disposition: current.disposition,
          };
        },
        async readSuccessors() {
          return { status: "available" as const, successorRecordRefs: [], complete: true };
        },
      },
      repository: {
        async read() {
          return {
            status: "available" as const,
            record: {
              ...input.record,
              recordRef: "record:remaining",
              lifecycle: current.lifecycle,
              processingGeneration: current.processingGeneration,
              structuralHeight: 0,
              semantic: {
                ...input.record.semantic,
                observedContentFingerprint: current.fingerprint,
                statement: current.statement,
                terminalAuthorityLeafHandles: current.leaves,
                sourceDependencies: [],
                childRecordRefs: [],
              },
            },
          };
        },
      } as never,
      source: { async readExact() { return { status: "changed" as const }; } },
      invalidation: { async admit() {} },
      statements: {
        async rewrite(value) {
          rewriteInput = value;
          return {
            status: "available" as const,
            statement: "Replacement from exact support.",
            modelCalls: 1 as const,
          };
        },
      },
    });
    expect(await resolver.resolve(input)).toMatchObject({ status: "partial_loss" });
    const assertEvidenceCurrent = (rewriteInput as {
      assertEvidenceCurrent: (audience: EffectiveAudienceAlternative) => Promise<boolean>;
    }).assertEvidenceCurrent;
    const freshAudience = {
      humanRefs: ["human:fresh"],
      includesPublicBoundary: false,
    } as const;
    expect(await assertEvidenceCurrent(freshAudience)).toBe(true);
    expect(audiences.at(-1)).toEqual(freshAudience);

    const mutations: Array<(state: CurrentState) => void> = [
      state => { state.bindingAvailable = false; },
      state => { state.disposition = "blocked"; },
      state => { state.eligible = false; },
      state => { state.lifecycle = "superseded"; },
      state => { state.processingGeneration = 2; },
      state => { state.statement = "Changed support."; },
      state => { state.fingerprint = "sha256:changed"; },
      state => { state.leaves = ["namespace:other"]; },
    ];
    for (const mutate of mutations) {
      current = original();
      mutate(current);
      expect(await assertEvidenceCurrent(freshAudience)).toBe(false);
    }
  });

  test("preserves exhausted invalid model output as a distinct dependency-loss result", async () => {
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: { async check() { return { status: "eligible" }; } } as never,
      repository: {
        async read() {
          return {
            status: "available",
            record: {
              ...input.record,
              recordRef: "record:remaining",
              structuralHeight: 0,
              semantic: {
                ...input.record.semantic,
                sourceDependencies: [],
                childRecordRefs: [],
              },
            },
          };
        },
      } as never,
      source: { async readExact() { return { status: "changed" }; } },
      invalidation: { async admit() {} },
      statements: {
        async rewrite(value) {
          const result = await runDependencyLossRewrite({
            remainingSupportStatements: value.remainingSupportStatements,
            invoke: async () => "{}",
          });
          expect(result).toEqual({
            ok: false,
            errorCode: "invalid_output",
            attempts: 2,
          });
          return result.ok
            ? {
                status: "available" as const,
                statement: result.statement,
                modelCalls: result.attempts,
              }
            : result.errorCode === "invalid_output"
              ? { status: "invalid_model_output" as const }
              : { status: "unavailable" as const };
        },
      },
    });

    expect(await resolver.resolve(input)).toEqual({ status: "invalid_model_output" });
  });

  test("sunsets when the only source is proven changed", async () => {
    let rewrites = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      repository: {} as never,
      source: { async readExact() { return { status: "changed" }; } },
      invalidation: { async admit() {} },
      statements: {
        async rewrite() {
          rewrites += 1;
          return { status: "unavailable" };
        },
      },
    });
    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: { ...input.record.semantic, childRecordRefs: [] },
      },
    })).toEqual({ status: "total_loss" });
    expect(rewrites).toBe(0);
  });

  test.each([
    "verified", "unrelated exposure", "ambiguous", "redirected", "revoked", "changed", "wrong payload",
    "blocked predecessor", "changed generation",
  ] as const)("revalidates structural replacement without opening retired exposure (%s)", async scenario => {
    let dispatching = false;
    let calls = 0;
    const reads: string[] = [];
    const exposure = (recordRef: string) => ({
      kind: "record" as const, recordRef, observedProcessingGeneration: 1,
      terminalAuthorityLeafHandles: ["namespace:one"],
    });
    const resolver = new ExactGroundedDependencyLossResolver({
      recordState: {
        async readState(recordRef) {
          return { status: "available",
            disposition: dispatching && scenario === "blocked predecessor" && recordRef === "old"
              ? "blocked" : "available",
            lifecycle: recordRef === "old" ? "superseded" : "current",
            processingGeneration: dispatching && scenario === "changed generation" && recordRef === "new" ? 3 : 2 };
        },
        async readSuccessors() {
          return { status: "available", complete: true,
            successorRecordRefs: scenario === "ambiguous" ? ["new", "other"]
              : dispatching && scenario === "redirected" ? ["other"] : ["new"] };
        },
      },
      eligibility: {
        async check() {
          return { status: dispatching && scenario === "revoked" ? "unavailable" : "eligible" };
        },
      } as never,
      repository: {
        async read({ recordRef }: { recordRef: string }) {
          reads.push(recordRef);
          if (recordRef !== "new") return { status: "unavailable" };
          return { status: "available", record: {
            ...input.record, recordRef: scenario === "wrong payload" ? "other" : recordRef,
            processingGeneration: 2, structuralHeight: 0,
            semantic: { ...input.record.semantic, sourceDependencies: [], childRecordRefs: [],
              statement: dispatching && scenario === "changed" ? "Edited" : "Current support" },
          } };
        },
      } as never,
      source: { async readExact() { throw new Error("unexpected source"); } },
      invalidation: { async admit() { throw new Error("unexpected invalidation"); } },
      statements: {
        async rewrite(request) {
          dispatching = true;
          if (!await request.assertEvidenceCurrent(input.binding.invocationAudience)) {
            return { status: "unavailable" };
          }
          expect(request.remainingSupportStatements).toEqual(["Current support"]);
          expect(request.modelExposureDependencies).toEqual([
            { ...exposure("new"), observedProcessingGeneration: 2 },
          ]);
          calls++;
          return { status: "available", statement: "Rewritten from current support.", modelCalls: 1 };
        },
      },
    });
    const decision = await resolver.resolve({ ...input, record: { ...input.record, semantic: {
      ...input.record.semantic, childRecordRefs: ["old"], sourceDependencies: [],
      modelExposureDependencies: [exposure("old"), ...(scenario === "unrelated exposure" ? [exposure("sibling")] : [])],
    } } });
    expect(reads).not.toContain("old");
    if (scenario === "unrelated exposure") expect(reads).toContain("sibling");
    if (["revoked", "changed", "redirected", "blocked predecessor", "changed generation"].includes(scenario)) {
      expect(dispatching).toBe(true);
    }
    expect(calls).toBe(scenario === "verified" ? 1 : 0);
    expect(decision.status).toBe(scenario === "verified" ? "partial_loss" : "unavailable");
  });

  test("replaces terminal child support through a unique obsolete successor chain", async () => {
    let rewriteInput: unknown;
    const reads: unknown[] = [];
    const successorReads: unknown[] = [];
    const stateSuccessorReads: unknown[] = [];
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {
        async check({ recordRef }: { recordRef: string }) {
          return recordRef === "record:remaining-v3"
            ? { status: "eligible" }
            : { status: "unavailable" };
        },
      } as never,
      recordBindings: {
        async read(recordRef) {
          const bindingRef = `binding:${recordRef}`;
          return {
            originPublicationBindingRef: bindingRef,
            currentAccessBindingRefs: [bindingRef],
            representationGeneration: 1,
            authorityProjectionGeneration: 1,
          };
        },
      },
      recordState: {
        async readState(recordRef) {
          return {
            status: "available",
            lifecycle: recordRef === "record:remaining"
              ? "stale"
              : recordRef === "record:remaining-v2"
                ? "superseded"
                : "current",
            processingGeneration: 1,
            disposition: "available",
          };
        },
        async readSuccessors(value) {
          stateSuccessorReads.push(value);
          return {
            status: "available",
            successorRecordRefs: [value.recordRef === "record:remaining"
              ? "record:remaining-v2"
              : "record:remaining-v3"],
            complete: true,
          };
        },
      },
      repository: {
        async read(value: { recordRef: string; readBindingRef: string }) {
          reads.push(value);
          return {
            status: "available",
            record: {
              ...input.record,
              recordRef: value.recordRef,
              lifecycle: value.recordRef === "record:remaining" ? "stale" : "current",
              structuralHeight: 0,
              semantic: {
                ...input.record.semantic,
                statement: "Postgres now uses the replacement durable design.",
                sourceDependencies: [],
                childRecordRefs: [],
              },
            },
          };
        },
        async readSuccessors(value: unknown) {
          successorReads.push(value);
          return {
            status: "available",
            page: {
              items: [{
                predecessorRecordRef: "record:remaining",
                successorRecordRef: "record:remaining-v2",
                relation: "supersedes",
              }],
            },
          };
        },
      } as never,
      source: {
        async readExact() {
          return { status: "available", kind: "memory", content: "memory" };
        },
      },
      invalidation: { async admit() {} },
      statements: {
        async rewrite(value) {
          rewriteInput = value;
          return {
            status: "available",
            statement: "Postgres remains selected under the replacement design.",
            modelCalls: 1,
          };
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [],
          childRecordRefs: ["record:remaining"],
        },
      },
    })).toEqual({
      status: "partial_loss",
      replacementStatement: "Postgres remains selected under the replacement design.",
      modelCalls: 1,
      remainingChildRecordRefs: ["record:remaining-v3"],
      remainingSourceDependencies: [],
      remainingModelExposureDependencies: [{
        kind: "record",
        recordRef: "record:remaining-v3",
        observedProcessingGeneration: 1,
        terminalAuthorityLeafHandles: ["namespace:one"],
      }],
    });
    expect(rewriteInput).toMatchObject({
      remainingSupportStatements: [
        "Postgres now uses the replacement durable design.",
      ],
    });
    expect(reads).toEqual([
      {
        recordRef: "record:remaining-v3",
        readBindingRef: "binding:record:remaining-v3",
      },
      {
        recordRef: "record:remaining-v3",
        readBindingRef: "binding:record:remaining-v3",
      },
    ]);
    expect(successorReads).toEqual([]);
    expect(stateSuccessorReads).toEqual([{
      recordRef: "record:remaining",
      limit: 2,
    }, {
      recordRef: "record:remaining-v2",
      limit: 2,
    }]);
  });

  test.each([
    ["recovers", "ready", "partial_loss", 1],
    ["waits", "waiting", "waiting", 0],
    ["fails closed", "unavailable", "unavailable", 0],
  ] as const)(
    "%s when a unique current replacement initially lacks authority",
    async (_label, recovery, expectedStatus, expectedModelCalls) => {
      let authorityCurrent = false;
      let recoveryCalls = 0;
      let modelCalls = 0;
      const currentRecord = (recordRef: string) => ({
        ...input.record,
        recordRef,
        lifecycle: "current" as const,
        structuralHeight: 0,
        semantic: {
          ...input.record.semantic,
          statement: `${recordRef} remains exact support.`,
          sourceDependencies: [],
          childRecordRefs: [],
          modelExposureDependencies: [],
        },
      });
      const resolver = new ExactGroundedDependencyLossResolver({
        eligibility: {
          async check({ recordRef }: { recordRef: string }) {
            return recordRef === "record:replacement" && !authorityCurrent
              ? { status: "unavailable" as const, reason: "not_eligible" as const }
              : { status: "eligible" as const };
          },
        } as never,
        replacementAuthority: {
          async ensureCurrentAuthority(value) {
            recoveryCalls += 1;
            expect(value).toMatchObject({
              recordRef: "record:replacement",
              processingGeneration: 1,
            });
            if (recovery === "ready") authorityCurrent = true;
            return recovery === "waiting"
              ? { status: "waiting" as const, retryAt: 1_234 }
              : { status: recovery };
          },
        },
        recordBindings: {
          async read(recordRef) {
            return {
              originPublicationBindingRef: `binding:${recordRef}`,
              currentAccessBindingRefs: [`binding:${recordRef}`],
              representationGeneration: 1,
              authorityProjectionGeneration: authorityCurrent ? 1 : null,
            };
          },
        },
        recordState: {
          async readState(recordRef) {
            return {
              status: "available" as const,
              lifecycle: recordRef === "record:retired"
                ? "resolved" as const
                : "current" as const,
              processingGeneration: recordRef === "record:retired" ? 2 : 1,
              disposition: "available" as const,
            };
          },
          async readSuccessors({ recordRef }) {
            return {
              status: "available" as const,
              successorRecordRefs: recordRef === "record:retired"
                ? ["record:replacement"]
                : [],
              complete: true,
            };
          },
        },
        repository: {
          async read({ recordRef }: { recordRef: string }) {
            return { status: "available" as const, record: currentRecord(recordRef) };
          },
        } as never,
        source: {} as never,
        invalidation: { async admit() {} },
        statements: {
          async rewrite() {
            modelCalls += 1;
            return {
              status: "available" as const,
              statement: "The exact replacement remains.",
              modelCalls: 1 as const,
            };
          },
        },
      });

      const result = await resolver.resolve({
        ...input,
        record: {
          ...input.record,
          semantic: {
            ...input.record.semantic,
            sourceDependencies: [],
            childRecordRefs: ["record:current", "record:retired"],
            modelExposureDependencies: [],
          },
        },
      });
      expect(result.status).toBe(expectedStatus);
      expect(recoveryCalls).toBe(1);
      expect(modelCalls).toBe(expectedModelCalls);
    },
  );

  test("never repairs or invokes a provider without a current replacement access proof", async () => {
    let repairs = 0;
    let modelCalls = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      replacementAuthority: {
        async ensureCurrentAuthority() {
          repairs += 1;
          return { status: "ready" };
        },
      },
      recordBindings: { async read() { return null; } },
      recordState: {
        async readState(recordRef) {
          return {
            status: "available" as const,
            lifecycle: recordRef === "record:retired" ? "resolved" as const : "current" as const,
            processingGeneration: 1,
            disposition: "available" as const,
          };
        },
        async readSuccessors() {
          return { status: "available" as const, successorRecordRefs: ["record:replacement"], complete: true };
        },
      },
      repository: { async read() { throw new Error("missing access proof opened bytes"); } } as never,
      source: {} as never,
      invalidation: { async admit() {} },
      statements: {
        async rewrite() {
          modelCalls += 1;
          return { status: "unavailable" as const };
        },
      },
    });
    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: { ...input.record.semantic, sourceDependencies: [], childRecordRefs: ["record:retired"] },
      },
    })).toEqual({ status: "unavailable" });
    expect(repairs).toBe(0);
    expect(modelCalls).toBe(0);
  });

  test("reports a bounded six-Record successor-normalized metadata cycle without opening its payloads", async () => {
    let rewrites = 0;
    let metadataCalls = 0;
    const cycle = Array.from({ length: 6 }, (_, index) => `record:cycle:${index + 1}`);
    const successor = new Map([
      ["record:old-child", cycle[0]!],
    ]);
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: { async check() { return { status: "unavailable", reason: "not_eligible" }; } } as never,
      recordBindings: {
        async read(recordRef) {
          return {
            originPublicationBindingRef: `binding:${recordRef}`,
            currentAccessBindingRefs: [`binding:${recordRef}`],
            representationGeneration: 1,
            authorityProjectionGeneration: null,
          };
        },
      },
      recordState: {
        async readState(recordRef) {
          metadataCalls += 1;
          return {
            status: "available",
            lifecycle: successor.has(recordRef) ? "superseded" : "current",
            processingGeneration: 1,
            disposition: "available",
          };
        },
        async readSuccessors({ recordRef }) {
          metadataCalls += 1;
          const next = successor.get(recordRef);
          return {
            status: "available",
            successorRecordRefs: next === undefined ? [] : [next],
            complete: true,
          };
        },
        async readStructuralDependencyRecordRefs({ recordRef, limit }) {
          metadataCalls += 1;
          const index = cycle.indexOf(recordRef);
          const refs = index < 0 ? [] : [cycle[(index + 1) % cycle.length]!];
          return {
            status: "available",
            dependencyRecordRefs: refs.slice(0, limit),
            complete: refs.length <= limit,
          };
        },
      },
      repository: {
        async read({ recordRef }: { recordRef: string }) {
          if (recordRef !== cycle[0]) {
            throw new Error("cycle diagnostic opened a metadata-only payload");
          }
          return {
            status: "available",
            record: { ...input.record, recordRef },
          };
        },
      } as never,
      source: {} as never,
      invalidation: { async admit() {} },
      statements: {
        async rewrite() {
          rewrites += 1;
          return { status: "unavailable" };
        },
      },
    });

    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [],
          childRecordRefs: ["record:old-child"],
        },
      },
    })).toEqual({
      status: "unavailable",
      evidence: { kind: "dependency_cycle" },
    });
    expect(rewrites).toBe(0);
    expect(metadataCalls).toBeLessThanOrEqual(input.maxVisitedRecords);

    metadataCalls = 0;
    expect(await resolver.resolve({
      ...input,
      maxVisitedRecords: 4,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [],
          childRecordRefs: ["record:old-child"],
        },
      },
    })).toEqual({ status: "unavailable" });
    expect(metadataCalls).toBeLessThanOrEqual(8);
    expect(rewrites).toBe(0);
  });

  test("keeps exact historical exposure distinct from structural support and never self-supports", async () => {
    const historicalExposure = {
      kind: "record" as const,
      recordRef: "record:old-exposure",
      observedProcessingGeneration: 1,
      terminalAuthorityLeafHandles: ["namespace:one"],
    };
    const run = async (
      historicalEligible: boolean,
      includeStructuralSupport = true,
      historicalBindingAvailable = true,
      sourceChanged = true,
    ) => {
      const reads: string[] = [];
      const eligibilityChecks: string[] = [];
      let rewriteInput: unknown;
      const resolver = new ExactGroundedDependencyLossResolver({
        eligibility: {
          async check({ recordRef }: { recordRef: string }) {
            eligibilityChecks.push(recordRef);
            return recordRef !== historicalExposure.recordRef || historicalEligible
              ? { status: "eligible" as const }
              : { status: "unavailable" as const, reason: "not_eligible" as const };
          },
        } as never,
        recordBindings: {
          async read(recordRef) {
            if (
              recordRef === historicalExposure.recordRef
              && !historicalBindingAvailable
            ) return null;
            return {
              originPublicationBindingRef: `binding:${recordRef}`,
              currentAccessBindingRefs: [`binding:${recordRef}`],
              representationGeneration: 1,
              authorityProjectionGeneration: 1,
            };
          },
        },
        recordState: {
          async readState(recordRef) {
            return {
              status: "available" as const,
              lifecycle: recordRef === historicalExposure.recordRef
                ? "superseded" as const
                : "current" as const,
              processingGeneration: recordRef === historicalExposure.recordRef ? 2 : 1,
              disposition: "available" as const,
            };
          },
          async readSuccessors() {
            return { status: "available" as const, successorRecordRefs: [], complete: true };
          },
        },
        repository: {
          async read({ recordRef }: { recordRef: string }) {
            reads.push(recordRef);
            const historical = recordRef === historicalExposure.recordRef;
            return {
              status: "available" as const,
              record: {
                ...input.record,
                recordRef,
                lifecycle: historical ? "superseded" as const : "current" as const,
                processingGeneration: historical ? 2 : 1,
                structuralHeight: 0,
                semantic: {
                  ...input.record.semantic,
                  statement: historical
                    ? "Retired context observed by the original model call."
                    : "Current source-grounded structural leaf.",
                  sourceDependencies: [],
                  childRecordRefs: [],
                  modelExposureDependencies: [],
                },
              },
            };
          },
          async readSuccessors() {
            return {
              status: "available" as const,
              page: {
                items: [{
                  predecessorRecordRef: historicalExposure.recordRef,
                  successorRecordRef: "record:sibling-successor",
                  relation: "supersedes" as const,
                }],
              },
            };
          },
        } as never,
        source: {
          async readExact() {
            return sourceChanged
              ? { status: "changed" as const }
              : {
                  status: "available" as const,
                  kind: "memory" as const,
                  content: "Current exact source.",
                };
          },
        },
        invalidation: { async admit() {} },
        statements: {
          async rewrite(value) {
            rewriteInput = value;
            return {
              status: "available" as const,
              statement: "Reorganized only from authenticated remaining support.",
              modelCalls: 1 as const,
            };
          },
        },
      });
      const decision = await resolver.resolve({
        ...input,
        record: {
          ...input.record,
          recordRef: "record:replacement",
          semantic: {
            ...input.record.semantic,
            childRecordRefs: includeStructuralSupport
              ? ["record:structural-leaf"]
              : [],
            modelExposureDependencies: [historicalExposure],
          },
        },
      });
      return { decision, eligibilityChecks, reads, rewriteInput };
    };

    const verified = await run(true);
    expect(verified.decision).toMatchObject({
      status: "partial_loss",
      remainingChildRecordRefs: ["record:structural-leaf"],
      remainingSourceDependencies: [],
      remainingModelExposureDependencies: [
        expect.objectContaining({ recordRef: "record:structural-leaf" }),
      ],
    });
    if (verified.decision.status !== "partial_loss") {
      throw new Error("expected verified historical rewrite");
    }
    expect(verified.decision.remainingModelExposureDependencies)
      .not.toContainEqual(historicalExposure);
    expect(verified.rewriteInput).toMatchObject({
      remainingSupportStatements: [
        "Current source-grounded structural leaf.",
      ],
    });
    expect(verified.reads).toEqual([
      "record:structural-leaf",
      historicalExposure.recordRef,
      "record:structural-leaf",
    ]);
    expect(verified.eligibilityChecks).toEqual([
      "record:structural-leaf",
      historicalExposure.recordRef,
      "record:structural-leaf",
    ]);

    const stable = await run(true, true, true, false);
    expect(stable.decision).toEqual({ status: "stable" });
    expect(stable.rewriteInput).toBeUndefined();

    const revoked = await run(false);
    expect(revoked.decision).toMatchObject({
      status: "partial_loss",
      remainingChildRecordRefs: ["record:structural-leaf"],
      remainingModelExposureDependencies: [
        expect.objectContaining({ recordRef: "record:structural-leaf" }),
      ],
    });
    expect(revoked.rewriteInput).toMatchObject({
      remainingSupportStatements: ["Current source-grounded structural leaf."],
    });
    expect(revoked.reads).not.toContain("record:replacement");
    expect(revoked.eligibilityChecks).not.toContain("record:replacement");

    const missingBinding = await run(true, true, false);
    expect(missingBinding.decision).toMatchObject({
      status: "partial_loss",
      remainingChildRecordRefs: ["record:structural-leaf"],
    });
    expect(missingBinding.rewriteInput).toMatchObject({
      remainingSupportStatements: ["Current source-grounded structural leaf."],
    });
    expect(missingBinding.reads).toEqual([
      "record:structural-leaf",
      "record:structural-leaf",
    ]);
    expect(missingBinding.eligibilityChecks).toEqual([
      "record:structural-leaf",
      "record:structural-leaf",
    ]);

    const ungrounded = await run(true, false, false);
    expect(ungrounded.decision).toEqual({ status: "unavailable" });
    expect(ungrounded.rewriteInput).toBeUndefined();
  });

  test("propagates unexpected authority failures instead of classifying them as evidence", async () => {
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {
        async check() { throw new Error("authority storage failed"); },
      } as never,
      repository: {
        async read() {
          return {
            status: "available",
            record: { ...input.record, recordRef: "record:remaining" },
          };
        },
      } as never,
      source: {} as never,
      invalidation: { async admit() {} },
      statements: {} as never,
    });

    expect(resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: { ...input.record.semantic, sourceDependencies: [] },
      },
    })).rejects.toThrow("authority storage failed");
  });

  test("fails closed on cyclic successor metadata", async () => {
    const result = await resolveCurrentDependencyInputRef({
      recordRef: "record:a",
      maxVisitedRecords: 4,
      recordState: {
        async readState() {
          return {status: "available", lifecycle: "superseded",
            processingGeneration: 1, disposition: "available"};
        },
        async readSuccessors({recordRef}) {
          return {status: "available", complete: true,
            successorRecordRefs: [recordRef === "record:a" ? "record:b" : "record:a"]};
        },
      },
    });
    expect(result).toEqual({status: "unavailable"});
  });

  test("fails closed on ambiguous successor metadata", async () => {
    const result = await resolveCurrentDependencyInputRef({
      recordRef: "record:a",
      maxVisitedRecords: 4,
      recordState: {
        async readState() {
          return {status: "available", lifecycle: "superseded",
            processingGeneration: 1, disposition: "available"};
        },
        async readSuccessors() {
          return {status: "available", complete: true,
            successorRecordRefs: ["record:b", "record:c"]};
        },
      },
    });
    expect(result).toEqual({status: "unavailable"});
  });

  test("bounds successor traversal with the existing hierarchy visit budget", async () => {
    const result = await resolveCurrentDependencyInputRef({
      recordRef: "record:a",
      maxVisitedRecords: 2,
      recordState: {
        async readState(recordRef) {
          return {status: "available", lifecycle: recordRef === "record:c" ? "current" : "superseded",
            processingGeneration: 1, disposition: "available"};
        },
        async readSuccessors({recordRef}) {
          return {status: "available", complete: true,
            successorRecordRefs: [recordRef === "record:a" ? "record:b" : "record:c"]};
        },
      },
    });
    expect(result).toEqual({status: "unavailable"});
  });

  test("treats a terminal obsolete Record without a successor as lost", async () => {
    const result = await resolveCurrentDependencyInputRef({
      recordRef: "record:a",
      maxVisitedRecords: 1,
      recordState: {
        async readState() {
          return {status: "available", lifecycle: "sunset",
            processingGeneration: 1, disposition: "available"};
        },
        async readSuccessors() {
          return {status: "available", complete: true, successorRecordRefs: []};
        },
      },
    });
    expect(result).toEqual({status: "lost"});
  });

  test("removes a changed uncited exposure from the regenerated exact evidence set", async () => {
    let rewriteInput: unknown;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: { async check() { return { status: "eligible" }; } } as never,
      repository: {
        async read() {
          return {
            status: "available",
            record: {
              ...input.record,
              recordRef: "record:remaining",
              structuralHeight: 0,
              semantic: {
                ...input.record.semantic,
                statement: "The surviving record statement.",
                sourceDependencies: [],
                childRecordRefs: [],
              },
            },
          };
        },
      } as never,
      source: { async readExact() { return { status: "changed" }; } },
      invalidation: { async admit() {} },
      statements: {
        async rewrite(value) {
          rewriteInput = value;
          return { status: "available", statement: "Surviving support only.", modelCalls: 1 };
        },
      },
    });
    const result = await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          sourceDependencies: [],
          modelExposureDependencies: [{
            kind: "source",
            sourceKind: dependency.sourceKind,
            logicalSourceRef: dependency.logicalSourceRef,
            observedRevision: dependency.observedRevision,
            observedContentFingerprint: dependency.observedContentFingerprint,
            terminalAuthorityLeafHandle: dependency.terminalAuthorityLeafHandle,
          }],
        },
      },
    });
    expect(result).toMatchObject({
      status: "partial_loss",
      remainingModelExposureDependencies: [{
        kind: "record",
        recordRef: "record:remaining",
      }],
    });
    expect(rewriteInput).toMatchObject({
      remainingSupportStatements: ["The surviving record statement."],
    });
  });

  test("waits when current support eligibility is temporarily unavailable", async () => {
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: { async check() { return { status: "unavailable" }; } } as never,
      repository: {
        async read() {
          return {
            status: "available",
            record: { ...input.record, recordRef: "record:remaining" },
          };
        },
      } as never,
      source: {} as never,
      invalidation: { async admit() {} },
      statements: {} as never,
    });
    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: { ...input.record.semantic, sourceDependencies: [] },
      },
    })).toEqual({ status: "unavailable" });
  });

  test("regenerates from a current authorized child when its exposed generation advanced", async () => {
    let rewriteInput: unknown;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: { async check() { return { status: "eligible" }; } } as never,
      repository: {
        async read() {
          return {
            status: "available",
            record: { ...input.record, recordRef: "record:remaining" },
          };
        },
        async readSuccessors() {
          return { status: "available", page: { items: [] } };
        },
      } as never,
      source: {
        async readExact() {
          return { status: "available", kind: "memory", content: "Exact source support." };
        },
      },
      invalidation: { async admit() {} },
      statements: {
        async rewrite(value) {
          rewriteInput = value;
          return { status: "available", statement: "Source support remains.", modelCalls: 1 };
        },
      },
    });
    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: {
          ...input.record.semantic,
          modelExposureDependencies: [{
            kind: "record",
            recordRef: "record:remaining",
            observedProcessingGeneration: 2,
            terminalAuthorityLeafHandles: ["namespace:one"],
          }, {
            kind: "source",
            sourceKind: dependency.sourceKind,
            logicalSourceRef: dependency.logicalSourceRef,
            observedRevision: dependency.observedRevision,
            observedContentFingerprint: dependency.observedContentFingerprint,
            terminalAuthorityLeafHandle: dependency.terminalAuthorityLeafHandle,
          }],
        },
      },
    })).toMatchObject({
      status: "partial_loss",
      remainingChildRecordRefs: ["record:remaining"],
      remainingSourceDependencies: [dependency],
      remainingModelExposureDependencies: [
        { kind: "record", recordRef: "record:remaining" },
        { kind: "source", logicalSourceRef: dependency.logicalSourceRef },
      ],
    });
    expect(rewriteInput).toMatchObject({
      remainingSupportStatements: [
        "Postgres won because of durable queries and managed hosting.",
        "Exact source support.",
      ],
    });
  });

  test("does not open an unavailable record disposition as evidence", async () => {
    let reads = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      recordState: {
        async readState() {
          return {
            status: "available",
            lifecycle: "stale",
            processingGeneration: 1,
            disposition: "blocked",
          };
        },
        async readSuccessors() {
          throw new Error("blocked record resolved successors");
        },
      },
      repository: {
        async read() { reads += 1; return { status: "unavailable" }; },
      } as never,
      source: {} as never,
      invalidation: { async admit() {} },
      statements: {} as never,
    });
    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: { ...input.record.semantic, sourceDependencies: [] },
      },
    })).toEqual({ status: "unavailable" });
    expect(reads).toBe(0);
  });

  test("waits for a stale record with no proven successor", async () => {
    let reads = 0;
    const resolver = new ExactGroundedDependencyLossResolver({
      eligibility: {} as never,
      recordState: {
        async readState() {
          return {
            status: "available",
            lifecycle: "stale",
            processingGeneration: 1,
            disposition: "available",
          };
        },
        async readSuccessors() {
          return { status: "available", successorRecordRefs: [], complete: true };
        },
      },
      repository: {
        async read() { reads += 1; return { status: "unavailable" }; },
      } as never,
      source: {} as never,
      invalidation: { async admit() {} },
      statements: {} as never,
    });
    expect(await resolver.resolve({
      ...input,
      record: {
        ...input.record,
        semantic: { ...input.record.semantic, sourceDependencies: [] },
      },
    })).toEqual({ status: "unavailable" });
    expect(reads).toBe(0);
  });
});

test("a group rollup proof still requires each direct Journal Record to be eligible", async () => {
  const message = { ...dependency, sourceKind: "message", logicalSourceRef: "message:1" };
  const rollup = {
    kind: "source" as const, sourceKind: "journal_rollup", logicalSourceRef: "journal-rollup:prior",
    terminalAuthorityLeafHandle: "namespace:one", observedRevision: "through:1:version:v1",
    observedContentFingerprint: "sha256:rollup",
  };
  const direct = ["prior", "other"].map(recordRef => ({
    kind: "record" as const, recordRef, observedProcessingGeneration: 1,
    terminalAuthorityLeafHandles: ["namespace:one"],
  }));
  const record = { ...input.record, structuralHeight: 0, semantic: {
    ...input.record.semantic, childRecordRefs: [], sourceDependencies: [message],
    producer: { producerRef: "stenographer", policyVersion: "v1" },
    sourceOwnedKind: "journal_event:decision", observedLogicalObjectRef: input.record.recordRef,
    modelExposureDependencies: [rollup, ...direct],
  } };
  let proof: "rollups_verified" | "fallback" = "rollups_verified";
  const checked: string[] = [];
  let denied = false;
  const resolver = new ExactGroundedDependencyLossResolver({
    repository: { async read({ recordRef }: { recordRef: string }) {
      return { status: "available", record: { ...input.record, recordRef } };
    } } as never,
    eligibility: { async check({ recordRef }: { recordRef: string }) {
      checked.push(recordRef);
      return { status: denied && recordRef === "other" ? "unavailable" : "eligible" };
    } } as never,
    source: { async readExact({ dependency }) {
      return dependency.sourceKind === "message"
        ? { status: "verified", kind: "message" } : { status: "unavailable", reason: "outside_binding" };
    } },
    replacementAuthority: {
      async verifyJournal() { return proof; },
      async ensureCurrentAuthority() { return { status: "unavailable" }; },
    },
    invalidation: { async admit() { throw new Error("unexpected source invalidation"); } },
    statements: { async rewrite() { throw new Error("unexpected Journal rewrite"); } },
  });
  expect(await resolver.resolve({ ...input, record })).toEqual({ status: "stable" });
  expect(checked).toEqual(["prior", "other"]);
  checked.length = 0;
  denied = true;
  expect(await resolver.resolve({ ...input, record })).toEqual({ status: "journal_repair_required" });
  expect(checked).toEqual(["prior", "other"]);
  proof = "fallback";
  expect(await resolver.resolve({ ...input, record })).toEqual({ status: "unavailable" });
});

test("native joint verification is limited to unchanged messages and the fenced owner", async () => {
  const message = { ...dependency, sourceKind: "message", logicalSourceRef: "message:1" };
  const { authorityBearing, ...uncited } = { ...message, logicalSourceRef: "message:2" };
  const native = { ...input.record, structuralHeight: 0, semantic: {
    ...input.record.semantic, childRecordRefs: [], sourceDependencies: [message],
    producer: { producerRef: "stenographer", policyVersion: "v1" },
    sourceOwnedKind: "journal_event:decision", observedLogicalObjectRef: input.record.recordRef,
    modelExposureDependencies: [
      { kind: "record" as const, recordRef: "prior", observedProcessingGeneration: 1,
        terminalAuthorityLeafHandles: ["namespace:one"] },
      { kind: "source" as const, ...uncited },
    ],
  } };
  const calls: string[] = [];
  let changed = false;
  let proof: "verified" | "invalid" | "fallback" | "capacity" = "verified";
  const resolver = new ExactGroundedDependencyLossResolver({
    repository: { async read() { calls.push("cold"); return { status: "unavailable" }; } } as never,
    eligibility: {} as never,
    source: { async readExact({ dependency }) {
      calls.push(dependency.logicalSourceRef);
      if (changed && dependency.logicalSourceRef === "message:2") return { status: "changed" };
      return { status: "verified", kind: "message" };
    } },
    replacementAuthority: {
      async verifyJournal() { calls.push("joint"); return proof; },
      async ensureCurrentAuthority() { throw new Error("unexpected individual repair"); },
    },
    invalidation: { async admit() { calls.push("invalidated"); } },
    statements: { async rewrite() { throw new Error("unexpected model request"); } },
  });
  const request = { ...input, record: native, assertCurrent: async () => { calls.push("fence"); } };
  expect(await resolver.resolve(request)).toEqual({ status: "stable" });
  expect(calls).toEqual(["message:1", "message:2", "fence", "joint"]);
  calls.length = 0;
  const rollup = { ...request, record: { ...native, semantic: { ...native.semantic,
    modelExposureDependencies: [{ ...uncited, kind: "source" as const,
      sourceKind: "journal_rollup", logicalSourceRef: "journal-rollup:prior" }],
  } } };
  expect(await resolver.resolve(rollup)).toEqual({ status: "stable" });
  expect(calls).toEqual(["message:1", "fence", "joint"]);
  calls.length = 0;
  proof = "capacity";
  expect(await resolver.resolve(request)).toEqual({ status: "journal_capacity_exceeded" });
  expect(calls).toEqual(["message:1", "message:2", "fence", "joint"]);
  calls.length = 0;
  proof = "invalid";
  expect(await resolver.resolve(request)).toEqual({ status: "journal_repair_required" });
  expect(calls).toEqual(["message:1", "message:2", "fence", "joint"]);
  calls.length = 0;
  proof = "fallback";
  expect(await resolver.resolve(request)).toEqual({ status: "unavailable" });
  expect(calls).toContain("cold");
  proof = "verified";
  calls.length = 0;
  changed = true;
  expect((await resolver.resolve(request)).status).not.toBe("stable");
  expect(calls).not.toContain("joint");
  expect(calls.filter(s => s === "invalidated")).toHaveLength(1);
  calls.length = 0;
  changed = false;
  await resolver.resolve({ ...request, claim: { ...input.claim, recordRef: "other" } });
  expect(calls).not.toContain("joint");
});
