import { describe, expect, test } from "bun:test";
import type { DurableRecordEnvelope } from "@nautilo/reflection/durable";

import { DurableRecordSemanticReadiness } from "../../src/server";
import {
  createSyntheticAuthorityCommitments,
  InMemoryAuthorityProjectionStore,
  InMemoryRecordAccessAudiencePort,
} from "../../src/testing";

const record: DurableRecordEnvelope = {
  recordRef: "record:one",
  semantic: {
    observedContentFingerprint: "sha256:one",
    posture: "derived",
    statement: "Use Postgres for durable relational state.",
    sourceDependencies: [],
    anchors: [{ anchorRef: "room:one", kind: "room", role: "origin" }],
    childRecordRefs: [],
    producer: { producerRef: "stenographer", policyVersion: "v1" },
    terminalAuthorityLeafHandles: ["namespace:one"],
  },
  lifecycle: "current",
  structuralHeight: 0,
  processingGeneration: 2,
};

const ROOM_COMMITMENT = `h1.${"a".repeat(43)}`;

const claim = {
  logicalObjectRef: record.recordRef,
  generation: 1,
  recordRef: record.recordRef,
  changeReason: "created",
  stage: "search_projection",
  leaseToken: "lease:one",
} as const;

const vector = Object.freeze(
  Array.from({ length: 1_536 }, (_, index) => index === 0 ? 1 : 0),
);

class HistoricalLifecycleAuthorityStore
extends InMemoryAuthorityProjectionStore {
  constructor(
    historicalRecordRef: string,
    historicalLifecycle: "superseded" | "resolved",
  );
  constructor(
    historicalLifecycles: ReadonlyMap<string, "superseded" | "resolved">,
  );
  constructor(
    historicalRecordOrLifecycles:
      | string
      | ReadonlyMap<string, "superseded" | "resolved">,
    historicalLifecycle?: "superseded" | "resolved",
  ) {
    super();
    this.historicalLifecycles = typeof historicalRecordOrLifecycles === "string"
      ? new Map([[historicalRecordOrLifecycles, historicalLifecycle!]])
      : historicalRecordOrLifecycles;
  }

  private readonly historicalLifecycles:
    ReadonlyMap<string, "superseded" | "resolved">;

  override async readCurrent(recordRef: string) {
    const current = await super.readCurrent(recordRef);
    const lifecycle = this.historicalLifecycles.get(recordRef);
    return current === null || lifecycle === undefined
      ? current
      : { ...current, recordLifecycle: lifecycle };
  }
}

describe("durable semantic readiness", () => {
  test("resumes exact replacement cold proof under the parent lease without touching child work", async () => {
    const calls: unknown[] = [];
    let attempt = 0;
    const readiness = new DurableRecordSemanticReadiness({
      coldProof: {
        async run() { throw new Error("replacement used the child claim path"); },
        async runExactReplacement(owner, target) {
          calls.push({ owner, target });
          attempt += 1;
          return (["progress", "waiting", "changed", "installed"] as const)[attempt - 1]!;
        },
      },
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        async read() {
          return {
            status: "available" as const,
            record: {
              ...record,
              recordRef: "record:replacement",
              processingGeneration: 7,
            },
          };
        },
      } as never,
      bindings: {
        async resolveWork() {
          return {
            readBindingRef: "read:replacement",
            invocationAudience: {
              humanRefs: ["human:one"],
              includesPublicBoundary: false,
            },
          };
        },
      } as never,
      eligibility: {} as never,
      authorityProjections: {
        async isImmediatelyBlocked() { return null; },
        async readCurrent() { return null; },
      } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
      } as never,
      embedding: {} as never,
      searchProjections: {} as never,
      historicalRepairRetryAt: () => 1_234,
    });
    const target = { recordRef: "record:replacement", processingGeneration: 7 };
    expect(await readiness.ensureExactReplacementAuthority(claim, target)).toEqual({
      status: "waiting",
      retryAt: "after_checkpoint",
    });
    for (let i = 0; i < 2; i++) {
      expect(await readiness.ensureExactReplacementAuthority(claim, target)).toEqual({
        status: "waiting",
        retryAt: 1_234,
      });
    }
    expect(await readiness.ensureExactReplacementAuthority(claim, target)).toEqual({ status: "ready" });
    expect(calls).toEqual(Array.from({ length: 4 }, () => ({ owner: claim, target })));
  });

  test.each(["missing", "installed", "revoked", "denied audience", "protected"] as const)(
    "roots historical Journal proof at its current owner for %s authority", async (scenario) => {
      const calls: unknown[] = [];
      const readiness = new DurableRecordSemanticReadiness({
        coldProof: {
          async run() { throw new Error("Expected an exact generation fence"); },
          async runExactReplacement(owner, target) {
            calls.push({ owner, target }); return scenario === "installed" ? "installed" : "progress";
          },
        },
        authorityProjections: {
          async isImmediatelyBlocked() { return scenario === "revoked" ? "revoked" : null; },
          async readCurrent() { return scenario === "denied audience" ? { processingState: "current" } : null; },
        } as never,
        authorityReconciliation: { selection: {
          selectedRepresentation: scenario === "protected" ? "protected" : "ordinary",
        } } as never,
        commitments: { roomAnchor: () => ROOM_COMMITMENT }, repository: {} as never,
        bindings: {} as never, eligibility: {} as never, embedding: {} as never, searchProjections: {} as never,
        historicalRepairRetryAt: () => 321,
      });
      const result = await readiness.ensureHistoricalJournalInput(claim, 8, "retired");
      if (scenario === "missing" || scenario === "installed") {
        expect(calls).toEqual([{ owner: claim, target: { recordRef: claim.recordRef, processingGeneration: 8 } }]);
        expect(result).toEqual({ status: "waiting", retryAt: scenario === "installed" ? 321 : "after_checkpoint" });
      } else {
        expect(calls).toEqual([]);
        expect(result).toEqual({ status: "unavailable", failureCode: "authority_unavailable" });
      }
    },
  );

  test("fails closed before delegated proof for blocked or protected replacements", async () => {
    let proofCalls = 0;
    const value = (representation: "ordinary" | "protected", blocked: boolean) =>
      new DurableRecordSemanticReadiness({
        coldProof: {
          async run() { return "unavailable" as const; },
          async runExactReplacement() {
            proofCalls += 1;
            return "installed" as const;
          },
        },
        commitments: { roomAnchor: () => ROOM_COMMITMENT },
        repository: {} as never,
        bindings: {} as never,
        eligibility: {} as never,
        authorityProjections: {
          async isImmediatelyBlocked() { return blocked ? "blocked" as const : null; },
          async readCurrent() { return null; },
        } as never,
        authorityReconciliation: { selection: { selectedRepresentation: representation } } as never,
        embedding: {} as never,
        searchProjections: {} as never,
      });
    const target = { recordRef: "record:replacement", processingGeneration: 1 };
    expect(await value("ordinary", true).ensureExactReplacementAuthority(claim, target))
      .toEqual({ status: "unavailable", failureCode: "authority_unavailable" });
    expect(await value("protected", false).ensureExactReplacementAuthority(claim, target))
      .toEqual({ status: "unavailable", failureCode: "authority_unavailable" });
    expect(proofCalls).toBe(0);
  });

  test("does not accept a current projection for a changed replacement generation", async () => {
    let projectionReads = 0;
    let proofCalls = 0;
    const readiness = new DurableRecordSemanticReadiness({
      coldProof: {
        async run() { return "unavailable" as const; },
        async runExactReplacement() {
          proofCalls += 1;
          return "installed" as const;
        },
      },
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        async read() {
          return {
            status: "available" as const,
            record: {
              ...record,
              recordRef: "record:replacement",
              processingGeneration: 8,
            },
          };
        },
      } as never,
      bindings: {
        async resolveWork() {
          return {
            readBindingRef: "read:replacement",
            invocationAudience: {
              humanRefs: ["human:one"],
              includesPublicBoundary: false,
            },
          };
        },
      } as never,
      eligibility: {} as never,
      authorityProjections: {
        async isImmediatelyBlocked() { return null; },
        async readCurrent() {
          projectionReads += 1;
          return { processingState: "current" };
        },
      } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
      } as never,
      embedding: {} as never,
      searchProjections: {} as never,
    });
    expect(await readiness.ensureExactReplacementAuthority(claim, {
      recordRef: "record:replacement",
      processingGeneration: 7,
    })).toEqual({ status: "unavailable", failureCode: "authority_unavailable" });
    expect(projectionReads).toBe(0);
    expect(proofCalls).toBe(0);
  });

  test("does not bypass a held or deferred dirty reconciliation when no lease is claimable", async () => {
    let sourceResolutions = 0;
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {} as never,
      bindings: {} as never,
      eligibility: {} as never,
      authorityProjections: {
        readCurrent() {
          return Promise.resolve({
            recordRef: record.recordRef,
            recordLifecycle: "current",
            recordDisposition: "available",
            projectionGeneration: 1,
            sourceChangeGeneration: 1,
            processingState: "dirty",
            alternatives: [],
            terminalAuthorityLeafHandles: ["namespace:one"],
            representationGeneration: 1,
            protectedAuthorityCurrent: false,
          });
        },
        claimDueReconciliations() {
          return Promise.resolve([]);
        },
      } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
        sourceAuthority: {
          resolve() {
            sourceResolutions += 1;
            return Promise.reject(new Error("dirty work ownership was bypassed"));
          },
        },
      } as never,
      historicalRepairRetryAt: () => 1234,
      embedding: {} as never,
      searchProjections: {} as never,
    });

    expect(await readiness.ensureAuthority(claim)).toEqual({
      status: "waiting",
      retryAt: 1234,
    });
    expect(sourceResolutions).toBe(0);
  });

  test("generic protected Records without public closure remain unavailable without opening a body", async () => {
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {read() {throw new Error("no ungranted body read");}} as never,
      bindings: {resolveWork() {throw new Error("no dependency traversal");}} as never,
      eligibility: {} as never, embedding: {} as never, searchProjections: {} as never,
      authorityProjections: {readCurrent() {return Promise.resolve(null);}} as never,
      authorityReconciliation: {selection: {selectedRepresentation: "protected"}} as never,
    });
    expect(await readiness.ensureAuthority(claim)).toEqual({status: "unavailable", failureCode: "authority_unavailable"});
  });
  test("checks exact authority before opening and embedding selected bytes", async () => {
    const calls: string[] = [];
    let published: unknown;
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        async read() {
          calls.push("open");
          return { status: "available", record };
        },
      } as never,
      bindings: {
        async resolveWork() {
          calls.push("binding");
          return {
            readBindingRef: "read:one",
            invocationAudience: {
              humanRefs: ["human:one"],
              includesPublicBoundary: false,
            },
          };
        },
        async resolve() {
          calls.push("room-binding");
          return {
            status: "available",
            binding: {
              roomAnchorRef: "room:one",
              invocationAudience: { humanRefs: ["human:one"], includesPublicBoundary: false },
              readBindingRef: "read:one",
              searchBindingRef: "search:one",
              publicationBindingRef: "publish:one",
            },
          } as const;
        },
      } as never,
      eligibility: {
        async check() {
          calls.push("authority");
          return { status: "eligible" };
        },
      } as never,
      authorityProjections: {} as never,
      authorityReconciliation: {} as never,
      embedding: {
        async embed() {
          calls.push("embed");
          return {
            status: "available",
            embedding: {
              provenance: {
                provider: "openai",
                canonicalModel: "text-embedding-3-small",
                dimensions: 1_536,
                contractVersion: 1,
              },
              vector,
            },
          };
        },
      },
      searchProjections: {
        async readCurrent() {
          calls.push("projection-read");
          return null;
        },
        async publish(value: unknown, commitment: string) {
          calls.push("projection-publish");
          published = { value, commitment };
          return "published";
        },
      } as never,
    });

    expect(await readiness.ensureSearchProjection(claim)).toEqual({ status: "ready" });
    expect(calls).toEqual([
      "binding",
      "authority",
      "open",
      "room-binding",
      "authority",
      "embed",
      "authority",
      "projection-read",
      "projection-publish",
    ]);
    expect(published).toMatchObject({
      commitment: ROOM_COMMITMENT,
      value: {
        recordRef: "record:one",
        recordProcessingGeneration: 2,
        projectionGeneration: 1,
      },
    });
  });

  test.each([
    ["free assessment", { freshAssessmentId: "click" }],
    ["singleton recovery", { singleSummaryRecovery: "click", operatorAuthorizedAttempt: true as const }],
  ] as const)("%s uses only an existing current search projection", async (_label, grant) => {
    let current: {recordProcessingGeneration:number; roomAnchorCommitment:string} | null = null;
    let embeddingCalls = 0;
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: { read: async () => ({ status: "available", record }) } as never,
      bindings: { resolveWork: async () => ({}), resolve: async () => ({ status: "available", binding: { roomAnchorRef: "room" } }) } as never,
      eligibility: { check: async () => ({ status: "eligible" }) } as never,
      authorityProjections: { readCurrent: async () => null } as never,
      authorityReconciliation: {} as never,
      embedding: { embed: async () => { embeddingCalls++; throw new Error("Unexpected paid embedding"); } },
      searchProjections: { readCurrent: async () => current } as never,
    });
    const owner = { ...claim, ...grant };
    if ("freshAssessmentId" in grant) {
      expect((await readiness.ensureAuthority(owner)).status).toBe("unavailable");
    }
    for (const value of [null, {recordProcessingGeneration:1,roomAnchorCommitment:ROOM_COMMITMENT},
      {recordProcessingGeneration:record.processingGeneration,roomAnchorCommitment:"another-room"}]) {
      current = value;
      expect((await readiness.ensureSearchProjection(owner)).status).toBe("unavailable");
    }
    current = {recordProcessingGeneration:record.processingGeneration,roomAnchorCommitment:ROOM_COMMITMENT};
    expect((await readiness.ensureSearchProjection(owner)).status).toBe("ready");
    expect(embeddingCalls).toBe(0);
  });

  test("replaces a legacy projection that lacks an exact Room commitment", async () => {
    let replacement: unknown;
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        async read() {
          return { status: "available", record };
        },
      } as never,
      bindings: {
        async resolveWork() {
          return {
            readBindingRef: "read:one",
            invocationAudience: {
              humanRefs: ["human:one"],
              includesPublicBoundary: false,
            },
          };
        },
        async resolve() {
          return {
            status: "available",
            binding: {
              roomAnchorRef: "room:one",
              invocationAudience: { humanRefs: ["human:one"], includesPublicBoundary: false },
              readBindingRef: "read:one",
              searchBindingRef: "search:one",
              publicationBindingRef: "publish:one",
            },
          } as const;
        },
      } as never,
      eligibility: {
        async check() {
          return { status: "eligible" };
        },
      } as never,
      authorityProjections: {} as never,
      authorityReconciliation: {} as never,
      embedding: {
        async embed() {
          return {
            status: "available",
            embedding: {
              provenance: {
                provider: "openai",
                canonicalModel: "text-embedding-3-small",
                dimensions: 1_536,
                contractVersion: 1,
              },
              vector,
            },
          };
        },
      },
      searchProjections: {
        async readCurrent() {
          return {
            recordRef: record.recordRef,
            recordProcessingGeneration: record.processingGeneration,
            projectionVersion: "record-search-v1",
            projectionGeneration: 4,
            embedding: {
              provenance: {
                provider: "openai",
                canonicalModel: "text-embedding-3-small",
                dimensions: 1_536,
                contractVersion: 1,
              },
              vector,
            },
            roomAnchorCommitment: null,
          };
        },
        async replace(input: unknown) {
          replacement = input;
          return "replaced";
        },
      } as never,
    });

    expect(await readiness.ensureSearchProjection(claim)).toEqual({ status: "ready" });
    expect(replacement).toMatchObject({
      expectedProjectionGeneration: 4,
      roomAnchorCommitment: ROOM_COMMITMENT,
      projection: {
        recordRef: record.recordRef,
        recordProcessingGeneration: record.processingGeneration,
        projectionGeneration: 5,
      },
    });
  });

  test("builds authority closure from cited and exposed sources plus exposed Records", async () => {
    const reads: string[] = [];
    let installed: unknown;
    const child: DurableRecordEnvelope = {
      ...record,
      recordRef: "record:exposed-child",
      processingGeneration: 3,
      semantic: {
        ...record.semantic,
        observedContentFingerprint: "sha256:child",
        statement: "Uncited model context from a Record.",
        sourceDependencies: [{
          sourceKind: "memory",
          logicalSourceRef: "memory:child-source",
          observedRevision: "1",
          observedContentFingerprint: "sha256:child-source",
          terminalAuthorityLeafHandle: "namespace:child",
          authorityBearing: true,
        }],
        terminalAuthorityLeafHandles: ["namespace:child"],
      },
    };
    const root: DurableRecordEnvelope = {
      ...record,
      semantic: {
        ...record.semantic,
        sourceDependencies: [{
          sourceKind: "memory",
          logicalSourceRef: "memory:cited",
          observedRevision: "2",
          observedContentFingerprint: "sha256:cited",
          terminalAuthorityLeafHandle: "namespace:cited",
          authorityBearing: true,
        }],
        modelExposureDependencies: [
          {
            kind: "source",
            sourceKind: "memory",
            logicalSourceRef: "memory:uncited",
            observedRevision: "4",
            observedContentFingerprint: "sha256:uncited",
            terminalAuthorityLeafHandle: "namespace:uncited",
          },
          {
            kind: "record",
            recordRef: child.recordRef,
            observedProcessingGeneration: child.processingGeneration,
            terminalAuthorityLeafHandles: ["namespace:child"],
          },
        ],
        terminalAuthorityLeafHandles: [
          "namespace:child",
          "namespace:cited",
          "namespace:uncited",
        ],
      },
    };
    let closureInstalled = false;
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        async read(input: { recordRef: string }) {
          reads.push(input.recordRef);
          return {
            status: "available",
            record: input.recordRef === root.recordRef ? root : child,
          };
        },
      } as never,
      bindings: {
        async resolveWork(recordRef: string) {
          return { readBindingRef: `read:${recordRef}` };
        },
      } as never,
      eligibility: {} as never,
      embedding: {} as never,
      searchProjections: {} as never,
      authorityProjections: {
        async readCurrent() {
          return closureInstalled ? {
            processingState: "current",
            recordDisposition: "available",
          } : null;
        },
        async installInitialClosure(input: unknown) {
          installed = input;
          closureInstalled = true;
          return "installed";
        },
      } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary" },
      } as never,
    });

    expect(await readiness.ensureAuthority(claim)).toEqual({ status: "ready" });
    expect(reads).toEqual(["record:one", "record:exposed-child"]);
    expect(installed).toEqual({
      recordRef: "record:one",
      closureGeneration: 1,
      terminalAuthorityLeafHandles: [
        "namespace:child",
        "namespace:cited",
        "namespace:uncited",
      ],
    });
  });

  test("repairs only an exact visited structural edge to a proven sunset child", async () => {
    const child: DurableRecordEnvelope = {
      ...record,
      recordRef: "record:terminal-child",
      lifecycle: "sunset",
      processingGeneration: 3,
      semantic: {
        ...record.semantic,
        observedContentFingerprint: "sha256:terminal-child",
      },
    };
    const parent: DurableRecordEnvelope = {
      ...record,
      recordRef: "record:parent",
      processingGeneration: 2,
      structuralHeight: 1,
      semantic: {
        ...record.semantic,
        observedContentFingerprint: "sha256:parent",
        childRecordRefs: [child.recordRef],
      },
    };
    const repairs: unknown[] = [];
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        async read(input: { recordRef: string }) {
          return {
            status: "available" as const,
            record: input.recordRef === parent.recordRef ? parent : child,
          };
        },
        async readSuccessors() {
          return { status: "available" as const, page: { items: [] } };
        },
      } as never,
      bindings: {
        async resolveWork(recordRef: string) {
          return { readBindingRef: `read:${recordRef}` };
        },
      } as never,
      eligibility: {} as never,
      embedding: {} as never,
      searchProjections: {} as never,
      authorityProjections: {
        async readCurrent() { return null; },
        async installInitialClosure() {
          throw new Error("terminal closure must not install");
        },
      } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary" },
      } as never,
      missingTerminalDependencies: {
        async repairMissingTerminalStructuralDependency(input: unknown) {
          repairs.push(input);
          return "repaired" as const;
        },
      },
    });

    expect(await readiness.ensureAuthority({
      ...claim,
      recordRef: parent.recordRef,
      logicalObjectRef: parent.recordRef,
    })).toEqual({
      status: "unavailable",
      failureCode: "authority_unavailable",
    });
    expect(repairs).toEqual([{
      parentRecordRef: parent.recordRef,
      parentProcessingGeneration: 2,
      childRecordRef: child.recordRef,
      childProcessingGeneration: 3,
    }]);
  });

  test("does not repair ambiguous, inaccessible, or non-sunset structural children", async () => {
    for (const mode of ["inaccessible", "successor_unavailable", "superseded"] as const) {
      const child: DurableRecordEnvelope = {
        ...record,
        recordRef: `record:${mode}:child`,
        lifecycle: mode === "superseded" ? "superseded" : "sunset",
        processingGeneration: 3,
      };
      const parent: DurableRecordEnvelope = {
        ...record,
        recordRef: `record:${mode}:parent`,
        structuralHeight: 1,
        semantic: { ...record.semantic, childRecordRefs: [child.recordRef] },
      };
      let repairs = 0;
      const readiness = new DurableRecordSemanticReadiness({
        commitments: { roomAnchor: () => ROOM_COMMITMENT },
        repository: {
          async read(input: { recordRef: string }) {
            if (mode === "inaccessible" && input.recordRef === child.recordRef) {
              return { status: "unavailable" as const };
            }
            return {
              status: "available" as const,
              record: input.recordRef === parent.recordRef ? parent : child,
            };
          },
          async readSuccessors() {
            return mode === "successor_unavailable"
              ? { status: "unavailable" as const }
              : { status: "available" as const, page: { items: [] } };
          },
        } as never,
        bindings: {
          async resolveWork(recordRef: string) {
            return { readBindingRef: `read:${recordRef}` };
          },
        } as never,
        eligibility: {} as never,
        embedding: {} as never,
        searchProjections: {} as never,
        authorityProjections: {
          async readCurrent() { return null; },
        } as never,
        authorityReconciliation: {
          selection: { selectedRepresentation: "ordinary" },
        } as never,
        missingTerminalDependencies: {
          async repairMissingTerminalStructuralDependency() {
            repairs += 1;
            return "repaired" as const;
          },
        },
      });

      expect(await readiness.ensureAuthority({
        ...claim,
        recordRef: parent.recordRef,
        logicalObjectRef: parent.recordRef,
      })).toEqual({
        status: "unavailable",
        failureCode: "authority_unavailable",
      });
      expect(repairs).toBe(0);
    }
  });

  test("keeps an exact retired predecessor exposure as authorized provenance without making it structural ancestry", async () => {
    const predecessor: DurableRecordEnvelope = {
      ...record,
      recordRef: "record:predecessor",
      lifecycle: "superseded",
      processingGeneration: 4,
      semantic: {
        ...record.semantic,
        observedContentFingerprint: "sha256:predecessor",
        sourceDependencies: [{
          sourceKind: "memory",
          logicalSourceRef: "memory:predecessor",
          observedRevision: "3",
          observedContentFingerprint: "sha256:memory-predecessor",
          terminalAuthorityLeafHandle: "namespace:predecessor",
          authorityBearing: true,
        }],
        terminalAuthorityLeafHandles: ["namespace:predecessor"],
      },
    };
    const successor: DurableRecordEnvelope = {
      ...record,
      semantic: {
        ...record.semantic,
        sourceDependencies: [{
          sourceKind: "memory",
          logicalSourceRef: "memory:successor",
          observedRevision: "1",
          observedContentFingerprint: "sha256:memory-successor",
          terminalAuthorityLeafHandle: "namespace:successor",
          authorityBearing: true,
        }],
        modelExposureDependencies: [{
          kind: "record",
          recordRef: predecessor.recordRef,
          observedProcessingGeneration: 3,
          terminalAuthorityLeafHandles: ["namespace:predecessor"],
        }],
        terminalAuthorityLeafHandles: [
          "namespace:predecessor",
          "namespace:successor",
        ],
      },
    };
    let installed: unknown;
    let rootInstalled = false;
    const eligibilityChecks: string[] = [];
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        async read(input: { recordRef: string }) {
          return {
            status: "available" as const,
            record: input.recordRef === predecessor.recordRef
              ? predecessor
              : successor,
          };
        },
        async readSuccessors(input: { recordRef: string }) {
          return {
            status: "available" as const,
            page: {
              items: input.recordRef === predecessor.recordRef
                ? [{
                    predecessorRecordRef: predecessor.recordRef,
                    successorRecordRef: successor.recordRef,
                    relation: "supersedes" as const,
                  }]
                : [],
            },
          };
        },
      } as never,
      bindings: {
        async resolveWork(recordRef: string) {
          return {
            readBindingRef: `read:${recordRef}`,
            invocationAudience: {
              humanRefs: ["human:one"],
              includesPublicBoundary: false,
            },
          };
        },
      } as never,
      eligibility: {
        async check(input: { recordRef: string }) {
          eligibilityChecks.push(input.recordRef);
          return { status: "eligible" as const };
        },
      } as never,
      embedding: {} as never,
      searchProjections: {} as never,
      authorityProjections: {
        async readCurrent(recordRef: string) {
          if (recordRef === predecessor.recordRef) {
            return {
              processingState: "current" as const,
              recordDisposition: "available" as const,
              recordLifecycle: "superseded" as const,
              terminalAuthorityLeafHandles: ["namespace:predecessor"],
            };
          }
          return rootInstalled ? {
            processingState: "current" as const,
            recordDisposition: "available" as const,
          } : null;
        },
        async installInitialClosure(input: unknown) {
          installed = input;
          rootInstalled = true;
          return "installed" as const;
        },
      } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary" },
      } as never,
    });

    expect(await readiness.ensureAuthority(claim)).toEqual({ status: "ready" });
    expect(eligibilityChecks).toEqual([predecessor.recordRef]);
    expect(installed).toEqual({
      recordRef: successor.recordRef,
      closureGeneration: 1,
      terminalAuthorityLeafHandles: [
        "namespace:predecessor",
        "namespace:successor",
      ],
    });
  });

  for (const lifecycle of ["superseded", "resolved"] as const) {
    test(`reconstructs exact ${lifecycle} exposure access from its original attributable sources`, async () => {
      const predecessor: DurableRecordEnvelope = {
        ...record,
        recordRef: `record:${lifecycle}:predecessor`,
        lifecycle,
        processingGeneration: 4,
        semantic: {
          ...record.semantic,
          observedContentFingerprint: `sha256:${lifecycle}:predecessor`,
          sourceDependencies: [{
            sourceKind: "memory",
            logicalSourceRef: `memory:${lifecycle}:source`,
            observedRevision: "3",
            observedContentFingerprint: `sha256:${lifecycle}:source`,
            terminalAuthorityLeafHandle: "namespace:one",
            authorityBearing: true,
          }],
        },
      };
      const successor: DurableRecordEnvelope = {
        ...record,
        semantic: {
          ...record.semantic,
          modelExposureDependencies: [{
            kind: "record",
            recordRef: predecessor.recordRef,
            observedProcessingGeneration: 3,
            terminalAuthorityLeafHandles: ["namespace:one"],
          }],
        },
      };
      const projections = new HistoricalLifecycleAuthorityStore(
        predecessor.recordRef,
        lifecycle,
      );
      if (lifecycle === "resolved") {
        projections.seedProjection({
          recordRef: predecessor.recordRef,
          recordLifecycle: lifecycle,
          recordDisposition: "available",
          projectionGeneration: 1,
          sourceChangeGeneration: 1,
          processingState: "dirty",
          alternatives: [],
          terminalAuthorityLeafHandles: ["namespace:one"],
          representationGeneration: 1,
        });
      }
      const accessAudiences = new InMemoryRecordAccessAudiencePort();
      const resolvedLeaves: string[] = [];
      const sourceAuthority = {
        async resolve(handle: string) {
          resolvedLeaves.push(handle);
          return {
            status: "available" as const,
            leaf: {
              terminalAuthorityLeafHandle: handle,
              alternatives: [{
                humanRefs: ["human:one"],
                includesPublicBoundary: false,
              }],
            },
          };
        },
      };
      const readiness = new DurableRecordSemanticReadiness({
        commitments: { roomAnchor: () => ROOM_COMMITMENT },
        repository: {
          async read(input: { recordRef: string }) {
            return {
              status: "available" as const,
              record: input.recordRef === predecessor.recordRef
                ? predecessor
                : successor,
            };
          },
          async readSuccessors(input: { recordRef: string }) {
            return {
              status: "available" as const,
              page: {
                items: input.recordRef === predecessor.recordRef
                  ? [{
                      predecessorRecordRef: predecessor.recordRef,
                      successorRecordRef: successor.recordRef,
                      relation: lifecycle === "superseded"
                        ? "supersedes" as const
                        : "resolves" as const,
                    }]
                  : [],
              },
            };
          },
        } as never,
        bindings: {
          async resolveWork(recordRef: string) {
            return {
              readBindingRef: `read:${recordRef}`,
              invocationAudience: {
                humanRefs: ["human:one"],
                includesPublicBoundary: false,
              },
            };
          },
        } as never,
        eligibility: {
          async check({ recordRef }: { recordRef: string }) {
            const current = await projections.readCurrent(recordRef);
            return current?.processingState === "current"
              && current.alternatives.length === 1
              ? { status: "eligible" as const }
              : { status: "unavailable" as const, reason: "not_eligible" as const };
          },
        } as never,
        embedding: {} as never,
        searchProjections: {} as never,
        authorityProjections: projections,
        authorityReconciliation: {
          selection: {
            selectedRepresentation: "ordinary",
            migrationGeneration: 1,
          },
          sourceAuthority,
          accessAudiences,
          projections,
          commitments: createSyntheticAuthorityCommitments(),
        },
        historicalRepairRetryAt: () => 1_234,
      });

      expect(await readiness.ensureAuthority(claim)).toEqual({
        status: "waiting",
        retryAt: 1_234,
      });
      expect(await readiness.ensureAuthority(claim)).toEqual({ status: "ready" });
      expect(await projections.readCurrent(predecessor.recordRef)).toMatchObject({
        recordLifecycle: lifecycle,
        processingState: "current",
        terminalAuthorityLeafHandles: ["namespace:one"],
        alternatives: [expect.objectContaining({
          accessNamespaceId: "access-namespace-1",
        })],
      });
      expect(resolvedLeaves).toEqual(["namespace:one", "namespace:one"]);
    });
  }

  for (const sharedFirst of [true, false]) {
    test(`pre-indexes late shared exposure coordinates before ${
      sharedFirst ? "structural-first" : "exposure-first"
    } historical validation`, async () => {
      for (const mode of ["mismatch", "retired"] as const) {
        const predecessorRef = `record:${mode}:historical-parent`;
        const sharedRef = `record:${mode}:shared`;
        const siblingRef = `record:${mode}:sibling`;
        const shared: DurableRecordEnvelope = {
          ...record,
          recordRef: sharedRef,
          lifecycle: mode === "retired" ? "superseded" : "current",
          processingGeneration: mode === "retired" ? 4 : 3,
          semantic: {
            ...record.semantic,
            observedContentFingerprint: `sha256:${mode}:shared`,
            sourceDependencies: [{
              sourceKind: "memory",
              logicalSourceRef: `memory:${mode}:shared`,
              observedRevision: "1",
              observedContentFingerprint: `sha256:${mode}:shared-source`,
              terminalAuthorityLeafHandle: "namespace:one",
              authorityBearing: true,
            }],
          },
        };
        const sibling: DurableRecordEnvelope = {
          ...record,
          recordRef: siblingRef,
          processingGeneration: 1,
          semantic: {
            ...record.semantic,
            observedContentFingerprint: `sha256:${mode}:sibling`,
            modelExposureDependencies: [{
              kind: "record",
              recordRef: sharedRef,
              observedProcessingGeneration: mode === "retired" ? 3 : 4,
              terminalAuthorityLeafHandles: ["namespace:one"],
            }],
          },
        };
        const predecessor: DurableRecordEnvelope = {
          ...record,
          recordRef: predecessorRef,
          lifecycle: "superseded",
          processingGeneration: 2,
          semantic: {
            ...record.semantic,
            observedContentFingerprint: `sha256:${mode}:historical-parent`,
            childRecordRefs: sharedFirst
              ? [sharedRef, siblingRef]
              : [siblingRef, sharedRef],
          },
        };
        const root: DurableRecordEnvelope = {
          ...record,
          semantic: {
            ...record.semantic,
            modelExposureDependencies: [{
              kind: "record",
              recordRef: predecessorRef,
              observedProcessingGeneration: 1,
              terminalAuthorityLeafHandles: ["namespace:one"],
            }],
          },
        };
        const records = new Map([root, predecessor, shared, sibling].map(
          (value) => [value.recordRef, value],
        ));
        const projections = new HistoricalLifecycleAuthorityStore(new Map([
          [predecessorRef, "superseded"],
          ...(mode === "retired"
            ? [[sharedRef, "superseded"] as const]
            : []),
        ]));
        const accessAudiences = new InMemoryRecordAccessAudiencePort();
        const readiness = new DurableRecordSemanticReadiness({
          commitments: { roomAnchor: () => ROOM_COMMITMENT },
          repository: {
            async read({ recordRef }: { recordRef: string }) {
              const value = records.get(recordRef);
              return value === undefined
                ? { status: "unavailable" as const }
                : { status: "available" as const, record: value };
            },
            async readSuccessors({ recordRef }: { recordRef: string }) {
              return {
                status: "available" as const,
                page: { items: recordRef === predecessorRef
                  ? [{
                      predecessorRecordRef: predecessorRef,
                      successorRecordRef: root.recordRef,
                      relation: "supersedes" as const,
                    }]
                  : recordRef === sharedRef && mode === "retired"
                  ? [{
                      predecessorRecordRef: sharedRef,
                      successorRecordRef: `record:${mode}:shared-successor`,
                      relation: "supersedes" as const,
                    }]
                  : [] },
              };
            },
          } as never,
          bindings: {
            resolveWork(recordRef: string) {
              return Promise.resolve({
                readBindingRef: `read:${recordRef}`,
                invocationAudience: {
                  humanRefs: ["human:one"],
                  includesPublicBoundary: false,
                },
              });
            },
          } as never,
          eligibility: {
            async check({ recordRef }: { recordRef: string }) {
              const current = await projections.readCurrent(recordRef);
              return current?.processingState === "current"
                ? { status: "eligible" as const }
                : { status: "unavailable" as const, reason: "not_eligible" as const };
            },
          } as never,
          authorityProjections: projections,
          authorityReconciliation: {
            selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
            sourceAuthority: {
              resolve(handle: string) {
                return Promise.resolve({
                  status: "available" as const,
                  leaf: {
                    terminalAuthorityLeafHandle: handle,
                    alternatives: [{
                      humanRefs: ["human:one"],
                      includesPublicBoundary: false,
                    }],
                  },
                });
              },
            },
            accessAudiences,
            projections,
            commitments: createSyntheticAuthorityCommitments(),
          },
          historicalRepairRetryAt: () => 1_234,
          embedding: {} as never,
          searchProjections: {} as never,
        });

        const first = await readiness.ensureAuthority(claim);
        if (mode === "mismatch") {
          expect(first).toEqual({
            status: "unavailable",
            failureCode: "authority_unavailable",
          });
          expect(await projections.readCurrent(predecessorRef)).toBeNull();
        } else {
          expect(first).toEqual({ status: "waiting", retryAt: 1_234 });
          expect(await readiness.ensureAuthority(claim)).toEqual({ status: "ready" });
        }
      }
    });
  }

  test("stages wide historical projections across bounded retry progress", async () => {
    const predecessorRefs = ["record:wide:one", "record:wide:two"] as const;
    const leaves = ["namespace:wide:one", "namespace:wide:two"] as const;
    const predecessors = predecessorRefs.map((recordRef, index) => ({
      ...record,
      recordRef,
      lifecycle: "superseded" as const,
      processingGeneration: 2,
      semantic: {
        ...record.semantic,
        observedContentFingerprint: `sha256:${recordRef}`,
        sourceDependencies: [{
          sourceKind: "memory",
          logicalSourceRef: `memory:${recordRef}`,
          observedRevision: "1",
          observedContentFingerprint: `sha256:memory:${recordRef}`,
          terminalAuthorityLeafHandle: leaves[index]!,
          authorityBearing: true,
        }],
        terminalAuthorityLeafHandles: [leaves[index]!],
      },
    }));
    const root: DurableRecordEnvelope = {
      ...record,
      semantic: {
        ...record.semantic,
        modelExposureDependencies: predecessors.map((predecessor, index) => ({
          kind: "record" as const,
          recordRef: predecessor.recordRef,
          observedProcessingGeneration: 1,
          terminalAuthorityLeafHandles: [leaves[index]!],
        })),
        terminalAuthorityLeafHandles: [...leaves],
      },
    };
    const records = new Map([root, ...predecessors].map((value) => [
      value.recordRef,
      value,
    ]));
    const projections = new HistoricalLifecycleAuthorityStore(new Map(
      predecessorRefs.map((recordRef) => [recordRef, "superseded" as const]),
    ));
    let materializations = 0;
    const accessAudiences = new class
    extends InMemoryRecordAccessAudiencePort {
      override resolveOrCreateExact(humanRefs: readonly string[]) {
        materializations += 1;
        return super.resolveOrCreateExact(humanRefs);
      }
    }();
    const alternatives = Array.from({ length: 200 }, (_, index) => ({
      humanRefs: [`human:${index}`],
      includesPublicBoundary: false,
    }));
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        async read({ recordRef }: { recordRef: string }) {
          const value = records.get(recordRef);
          return value === undefined
            ? { status: "unavailable" as const }
            : { status: "available" as const, record: value };
        },
        async readSuccessors({ recordRef }: { recordRef: string }) {
          return {
            status: "available" as const,
            page: { items: predecessorRefs.includes(recordRef as never)
              ? [{
                  predecessorRecordRef: recordRef,
                  successorRecordRef: root.recordRef,
                  relation: "supersedes" as const,
                }]
              : [] },
          };
        },
      } as never,
      bindings: {
        resolveWork(recordRef: string) {
          return Promise.resolve({
            readBindingRef: `read:${recordRef}`,
            invocationAudience: {
              humanRefs: ["human:0"],
              includesPublicBoundary: false,
            },
          });
        },
      } as never,
      eligibility: {
        async check({ recordRef }: { recordRef: string }) {
          const current = await projections.readCurrent(recordRef);
          return current?.processingState === "current"
            ? { status: "eligible" as const }
            : { status: "unavailable" as const, reason: "not_eligible" as const };
        },
      } as never,
      authorityProjections: projections,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
        sourceAuthority: {
          resolve(handle: string) {
            return Promise.resolve(leaves.includes(handle as never)
              ? {
                  status: "available" as const,
                  leaf: {
                    terminalAuthorityLeafHandle: handle,
                    alternatives,
                  },
                }
              : { status: "unavailable" as const });
          },
        },
        accessAudiences,
        projections,
        commitments: createSyntheticAuthorityCommitments(),
      },
      historicalRepairRetryAt: () => 1_234,
      embedding: {} as never,
      searchProjections: {} as never,
    });

    const outcomes: string[] = [];
    const materializationsPerInvocation: number[] = [];
    for (let attempt = 0; attempt < 256; attempt += 1) {
      materializations = 0;
      const outcome = (await readiness.ensureAuthority(claim)).status;
      outcomes.push(outcome);
      materializationsPerInvocation.push(materializations);
      if (outcome === "ready") break;
    }
    expect(outcomes.slice(0, 2)).toEqual(["waiting", "waiting"]);
    expect(outcomes.at(-1)).toBe("ready");
    expect(materializationsPerInvocation.filter((count) => count > 0))
      .toEqual([200, 200, 200]);
    expect(materializationsPerInvocation.every((count) => count <= 256)).toBe(true);
    for (const recordRef of [...predecessorRefs, root.recordRef]) {
      expect(await projections.readCurrent(recordRef)).toMatchObject({
        processingState: "current",
        projectionGeneration: 2,
      });
    }
  });

  test("fails closed instead of inventing historical access from revoked or unattributable leaves", async () => {
    for (const mode of ["revoked", "unattributable"] as const) {
      const predecessor: DurableRecordEnvelope = {
        ...record,
        recordRef: `record:${mode}:predecessor`,
        lifecycle: "superseded",
        processingGeneration: 4,
        semantic: {
          ...record.semantic,
          sourceDependencies: mode === "unattributable" ? [] : [{
            sourceKind: "memory",
            logicalSourceRef: `memory:${mode}:source`,
            observedRevision: "3",
            observedContentFingerprint: `sha256:${mode}:source`,
            terminalAuthorityLeafHandle: "namespace:one",
            authorityBearing: true,
          }],
        },
      };
      const successor: DurableRecordEnvelope = {
        ...record,
        semantic: {
          ...record.semantic,
          modelExposureDependencies: [{
            kind: "record",
            recordRef: predecessor.recordRef,
            observedProcessingGeneration: 3,
            terminalAuthorityLeafHandles: ["namespace:one"],
          }],
        },
      };
      const projections = new HistoricalLifecycleAuthorityStore(
        predecessor.recordRef,
        "superseded",
      );
      const accessAudiences = new InMemoryRecordAccessAudiencePort();
      let resolvedLeaves = 0;
      const readiness = new DurableRecordSemanticReadiness({
        commitments: { roomAnchor: () => ROOM_COMMITMENT },
        repository: {
          async read(input: { recordRef: string }) {
            return { status: "available" as const, record:
              input.recordRef === predecessor.recordRef ? predecessor : successor };
          },
          async readSuccessors() {
            return { status: "available" as const, page: { items: [{
              predecessorRecordRef: predecessor.recordRef,
              successorRecordRef: successor.recordRef,
              relation: "supersedes" as const,
            }] } };
          },
        } as never,
        bindings: {
          async resolveWork(recordRef: string) {
            return { readBindingRef: `read:${recordRef}`,
              invocationAudience: { humanRefs: ["human:one"], includesPublicBoundary: false } };
          },
        } as never,
        eligibility: { async check() { return { status: "eligible" as const }; } } as never,
        embedding: {} as never,
        searchProjections: {} as never,
        authorityProjections: projections,
        authorityReconciliation: {
          selection: { selectedRepresentation: "ordinary", migrationGeneration: 1 },
          sourceAuthority: {
            async resolve() {
              resolvedLeaves += 1;
              return { status: "unavailable" as const };
            },
          },
          accessAudiences,
          projections,
          commitments: createSyntheticAuthorityCommitments(),
        },
      });

      expect(await readiness.ensureAuthority(claim)).toEqual({
        status: "unavailable",
        failureCode: "authority_unavailable",
      });
      expect(resolvedLeaves).toBe(mode === "revoked" ? 1 : 0);
      expect(await projections.readCurrent(successor.recordRef)).toBeNull();
    }
  });

  test("fails closed when a retired exposure lacks current authority proof", async () => {
    const staleChild: DurableRecordEnvelope = {
      ...record,
      recordRef: "record:stale-exposure",
      lifecycle: "superseded",
      processingGeneration: 4,
      semantic: {
        ...record.semantic,
        observedContentFingerprint: "sha256:stale-exposure",
      },
    };
    const root: DurableRecordEnvelope = {
      ...record,
      semantic: {
        ...record.semantic,
        modelExposureDependencies: [{
          kind: "record",
          recordRef: staleChild.recordRef,
          observedProcessingGeneration: 3,
          terminalAuthorityLeafHandles: ["namespace:one"],
        }],
      },
    };
    let installations = 0;
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        read(input: { recordRef: string }) {
          return Promise.resolve({
            status: "available" as const,
            record: input.recordRef === root.recordRef ? root : staleChild,
          });
        },
        readSuccessors() {
          return Promise.resolve({
            status: "available" as const,
            page: {
              items: [{
                predecessorRecordRef: staleChild.recordRef,
                successorRecordRef: root.recordRef,
                relation: "supersedes" as const,
              }],
            },
          });
        },
      } as never,
      bindings: {
        resolveWork(recordRef: string) {
          return Promise.resolve({ readBindingRef: `read:${recordRef}` });
        },
      } as never,
      eligibility: {} as never,
      embedding: {} as never,
      searchProjections: {} as never,
      authorityProjections: {
        readCurrent() { return Promise.resolve(null); },
        installInitialClosure() {
          installations += 1;
          return Promise.resolve("installed");
        },
      } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary" },
      } as never,
    });

    expect(await readiness.ensureAuthority(claim)).toEqual({
      status: "unavailable",
      failureCode: "authority_unavailable",
    });
    expect(installations).toBe(0);
  });

  test("bounds cumulative historical exposure opens and successor verification", async () => {
    const dependencies = Array.from({ length: 200 }, (_, index) => ({
      kind: "record" as const,
      recordRef: `record:historical:${index}`,
      observedProcessingGeneration: 1,
      terminalAuthorityLeafHandles: [`namespace:historical:${index}`],
    }));
    const root: DurableRecordEnvelope = {
      ...record,
      semantic: {
        ...record.semantic,
        modelExposureDependencies: dependencies,
        terminalAuthorityLeafHandles: dependencies.flatMap(
          (dependency) => dependency.terminalAuthorityLeafHandles,
        ),
      },
    };
    let recordReads = 0;
    let successorReads = 0;
    let installations = 0;
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        async read(input: { recordRef: string }) {
          recordReads += 1;
          const dependency = dependencies.find((candidate) =>
            candidate.recordRef === input.recordRef
          );
          return {
            status: "available" as const,
            record: dependency === undefined
              ? root
              : {
                  ...record,
                  recordRef: dependency.recordRef,
                  lifecycle: "superseded" as const,
                  processingGeneration: 2,
                  semantic: {
                    ...record.semantic,
                    terminalAuthorityLeafHandles:
                      dependency.terminalAuthorityLeafHandles,
                  },
                },
          };
        },
        async readSuccessors(input: { recordRef: string }) {
          successorReads += 1;
          return {
            status: "available" as const,
            page: { items: [{
              predecessorRecordRef: input.recordRef,
              successorRecordRef: `record:successor:${input.recordRef}`,
              relation: "supersedes" as const,
            }] },
          };
        },
      } as never,
      bindings: {
        async resolveWork(recordRef: string) {
          return {
            readBindingRef: `read:${recordRef}`,
            invocationAudience: {
              humanRefs: ["human:one"],
              includesPublicBoundary: false,
            },
          };
        },
      } as never,
      eligibility: {
        async check() { return { status: "eligible" as const }; },
      } as never,
      embedding: {} as never,
      searchProjections: {} as never,
      authorityProjections: {
        async readCurrent(recordRef: string) {
          if (recordRef === root.recordRef) return null;
          const dependency = dependencies.find((candidate) =>
            candidate.recordRef === recordRef
          )!;
          return {
            processingState: "current" as const,
            recordDisposition: "available" as const,
            recordLifecycle: "superseded" as const,
            terminalAuthorityLeafHandles:
              dependency.terminalAuthorityLeafHandles,
          };
        },
        async installInitialClosure() {
          installations += 1;
          return "installed" as const;
        },
      } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary" },
      } as never,
    });

    expect(await readiness.ensureAuthority(claim)).toEqual({
      status: "unavailable",
      failureCode: "authority_unavailable",
    });
    expect(recordReads + successorReads).toBeLessThanOrEqual(256);
    expect(installations).toBe(0);
  });

  test("rejects conflicting generations for a shared exposure already traversed", async () => {
    const shared: DurableRecordEnvelope = {
      ...record,
      recordRef: "record:shared-exposure",
      processingGeneration: 3,
      semantic: {
        ...record.semantic,
        observedContentFingerprint: "sha256:shared-exposure",
      },
    };
    const branch = (
      recordRef: string,
      observedProcessingGeneration: number,
    ): DurableRecordEnvelope => ({
      ...record,
      recordRef,
      semantic: {
        ...record.semantic,
        observedContentFingerprint: `sha256:${recordRef}`,
        modelExposureDependencies: [{
          kind: "record",
          recordRef: shared.recordRef,
          observedProcessingGeneration,
          terminalAuthorityLeafHandles: ["namespace:one"],
        }],
      },
    });
    const first = branch("record:branch-a", 3);
    const second = branch("record:branch-b", 4);
    const root: DurableRecordEnvelope = {
      ...record,
      semantic: {
        ...record.semantic,
        modelExposureDependencies: [first, second].map((dependency) => ({
          kind: "record" as const,
          recordRef: dependency.recordRef,
          observedProcessingGeneration: dependency.processingGeneration,
          terminalAuthorityLeafHandles: ["namespace:one"],
        })),
      },
    };
    const records = new Map([root, first, second, shared].map((entry) => [
      entry.recordRef,
      entry,
    ]));
    const reads: string[] = [];
    let installations = 0;
    const readiness = new DurableRecordSemanticReadiness({
      commitments: { roomAnchor: () => ROOM_COMMITMENT },
      repository: {
        read(input: { recordRef: string }) {
          reads.push(input.recordRef);
          const value = records.get(input.recordRef)!;
          return Promise.resolve({ status: "available" as const, record: value });
        },
      } as never,
      bindings: {
        resolveWork(recordRef: string) {
          return Promise.resolve({ readBindingRef: `read:${recordRef}` });
        },
      } as never,
      eligibility: {} as never,
      embedding: {} as never,
      searchProjections: {} as never,
      authorityProjections: {
        readCurrent() { return Promise.resolve(null); },
        installInitialClosure() {
          installations += 1;
          return Promise.resolve("installed");
        },
      } as never,
      authorityReconciliation: {
        selection: { selectedRepresentation: "ordinary" },
      } as never,
    });

    expect(await readiness.ensureAuthority(claim)).toEqual({
      status: "unavailable",
      failureCode: "authority_unavailable",
    });
    expect(reads).toEqual([
      "record:one",
      "record:branch-a",
      "record:branch-b",
      "record:shared-exposure",
    ]);
    expect(installations).toBe(0);
  });
});
