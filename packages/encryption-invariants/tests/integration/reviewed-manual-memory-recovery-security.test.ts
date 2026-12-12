import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";

import {
  BASELINE_REGISTRY,
  CURRENT_FROZEN_BASELINE_DEBT,
} from "../../baseline/existing-debt";
import {
  MANUAL_MEMORY_RECOVERY_DATABASE_LOCATORS,
  REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE,
  REVIEWED_MANUAL_RECOVERY_DTO_DECLARATIONS,
} from "../../baseline/reviewed-manual-memory-recovery";
import { validateCoverageEntry } from "../../src/model";

const repoRoot = resolve(import.meta.dir, "../../../..");

async function source(path: string): Promise<string> {
  return Bun.file(resolve(repoRoot, path)).text();
}

describe("manual Memory recovery encryption review", () => {
  test("the Room scan checkpoint carries only closed scheduling coordinates", async () => {
    const schema = await source("packages/db/src/schema/room-journal.ts");
    const envelopeFields = /export type StenographerExtractionScanProgress = Readonly<\{([\s\S]*?)^\}>;/mu.exec(schema)?.[1];
    // Pin the nested schema as well as the envelope so source content cannot
    // enter the ordinary scheduling checkpoint via the authority-wait marker.
    expect(envelopeFields?.split("\n").map(line => line.trim())
      .filter(line => line && !line.startsWith("/**"))).toEqual([
      "version: 1;",
      "live: StenographerExtractionLaneScanProgress | null;",
      "historical: StenographerExtractionLaneScanProgress | null;",
      "authorityHold?: Readonly<{",
      'lane: "live" | "historical" | "rebuild";',
      "sources: readonly Readonly<{",
      "messageId: number;",
      "sourceOwnerId: string;",
      "}>[];",
      "}>;",
    ]);
    const laneFields = /export type StenographerExtractionLaneScanProgress = Readonly<\{([^}]+)\}>/u.exec(schema)?.[1];
    expect(laneFields?.trim().split("\n").filter(line =>
      !line.trim().startsWith("/**")
    ).map(line => line.trim().split(":")[0])).toEqual([
      "cursorMessageId", "upperBoundMessageId", "scannedThroughMessageId",
      "totalMessageCount", "conversationalMessageCount", "newestEligibleSourceAt",
      "completedThroughMessageId", "sourceAuthorityToken",
    ]);
    expect(REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE.find(entry =>
      entry.locator === "public.room_journal_state.extraction_scan_progress")?.classification).toBe("bounded_metadata");

    const repository = await source("packages/runtime/src/stenographer/repository.ts");
    const metadataScan = repository.slice(
      repository.indexOf("export async function advanceExtractionMetadataScan"),
      repository.indexOf("export async function tryClaimRoom"),
    );
    expect(metadataScan).toContain(
      "extractionScanProgress: { ...envelope, [lane]: progress }",
    );
    const claim = repository.slice(
      repository.indexOf("export async function tryClaimRoom"),
      repository.indexOf("export async function", repository.indexOf(
        "export async function tryClaimRoom",
      ) + 1),
    );
    expect(claim).toContain("authorityHold: _authorityHold, ...rest");
    expect(claim).toContain("extractionScanProgress: scanWithoutAuthorityHold === null");
    for (const write of [metadataScan, claim]) {
      expect(write).not.toMatch(/\.set\(\{[^}]*\b(?:content|fingerprint|metadata)\s*:/su);
    }
  });

  test("keeps capacity holds content-free and closed to recheck coordinates", async () => {
    const repository = await source("packages/runtime/src/memory-review/repository.ts");
    const holdFields = /type MemoryReviewInputHold = Readonly<\{([^}]+)\}>/u.exec(repository)?.[1];
    expect(holdFields?.trim().split("\n").map(line =>
      line.trim().split(":")[0]
    )).toEqual([
      "version", "modelId", "inputBudget", "serviceFunded",
      "sourceRevisionFingerprint",
    ]);
    const holdCodec = repository.slice(
      repository.indexOf("function memoryReviewInputHoldFingerprint"),
      repository.indexOf("export type MemoryReviewSourceTurn"),
    );
    expect(holdCodec).toContain('value?.startsWith("memory-input-v1:")');
    expect(holdCodec).toContain('/^[0-9a-f]{64}$/.test(parsed.sourceRevisionFingerprint)');
    for (const forbidden of [
      "content", "prompt", "output", "credentialId", "credentialValue", "payerHumanId",
    ]) expect(holdCodec).not.toContain(forbidden);

    const capacityRecheck = repository.slice(
      repository.indexOf("let capacityRecheck:"),
      repository.indexOf("if (!recovering && !legacyRecoveryNeedsHold\n        && head.failureCode === \"source_changed\""),
    );
    expect(capacityRecheck).toContain("snapshot.fingerprint !== held.sourceRevisionFingerprint");
    expect(capacityRecheck).toContain("held.modelId !== currentServiceModelId");
    expect(capacityRecheck).toContain("held.inputBudget !== currentServiceInputBudget");
    expect(capacityRecheck).toContain("retryAt: new Date(now.getTime() + this.policy.retryMs)");
    expect(capacityRecheck).not.toContain("tx.insert(memoryReviewReceipts)");

    const failedRecheck = repository.slice(
      repository.indexOf("if (input.claim.capacityRecheck === true"),
      repository.indexOf("await tx.insert(memoryReviewReceipts)",
        repository.indexOf("if (input.claim.capacityRecheck === true")),
    );
    for (const field of [
      "attemptId", "leaseUntil", "retryAt", "failurePhase", "failureCode",
      "holdFingerprint",
    ]) expect(failedRecheck).toContain(`${field}:`);
    expect(failedRecheck).not.toContain("content");
  });

  test("classifies only the exact new operational metadata surfaces", () => {
    expect(MANUAL_MEMORY_RECOVERY_DATABASE_LOCATORS).toHaveLength(162);
    expect(new Set(MANUAL_MEMORY_RECOVERY_DATABASE_LOCATORS).size).toBe(162);
    expect(REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE).toHaveLength(166);

    for (const entry of REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE) {
      expect(validateCoverageEntry(entry)).toEqual({ ok: true });
      expect(BASELINE_REGISTRY.entries).toContainEqual(entry);
      expect(CURRENT_FROZEN_BASELINE_DEBT.some((debt) =>
        debt.locator === entry.locator
      )).toBe(false);
    }

    const checkpoint = REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE.find((entry) =>
      entry.locator === "public.reflection_record_semantic_work.organizer_proposal_checkpoint"
    );
    expect(checkpoint?.classification).toBe("server_encrypted");
    if (checkpoint?.classification !== "server_encrypted") throw new Error("Missing checkpoint coverage");
    expect(checkpoint).toMatchObject({
      surface: "db",
      migrationState: "ciphertext_only",
      representationScope: "ordinary_only",
      supportsEncryptedMode: false,
      keyCustody: "server_instance_commitment_key",
      algorithm: "AES-256-GCM",
      envelopeVersion: 1,
      nonceBytes: 12,
      authenticationTagBytes: 16,
      additionalAuthenticatedData: "nautilo-reflection-authority-checkpoint-v1",
      maximumStoredBytes: 3_407_872,
    });
    const coldCell = REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE.find(entry =>
      entry.locator === "public.reflection_record_cold_proof_cells.sealed_value"
    );
    expect(coldCell).toMatchObject({
      classification: "server_encrypted", keyCustody: "server_instance_commitment_key",
      maximumStoredBytes: 262_144, supportsEncryptedMode: false, algorithm: "AES-256-GCM",
    });
    expect(new Set(REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE
      .filter(entry => entry.surface === "db").map(entry => entry.locator)))
      .toEqual(new Set(MANUAL_MEMORY_RECOVERY_DATABASE_LOCATORS));
    const syntheticIntegrationWriters = REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE.filter(
      (entry) => entry.id.startsWith(
        "db.manual-memory-recovery.synthetic-integration-writer.",
      ),
    );
    expect(syntheticIntegrationWriters).toHaveLength(29);
    expect(syntheticIntegrationWriters.filter(
      (entry) => entry.classification === "public",
    )).toHaveLength(19);
    expect(syntheticIntegrationWriters.filter(
      (entry) => entry.classification === "bounded_metadata",
    )).toHaveLength(10);
    expect(REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE.filter((entry) =>
      entry !== checkpoint
      && entry !== coldCell
      && !syntheticIntegrationWriters.includes(entry)
    ).every((entry) => entry.classification === "bounded_metadata")).toBe(true);

    const allowlist = REVIEWED_MANUAL_MEMORY_RECOVERY_COVERAGE.flatMap(
      (entry) => entry.classification === "bounded_metadata"
        ? entry.metadataAllowlist
        : [],
    );
    for (const forbidden of [
      "content",
      "prompt",
      "output",
      "providerResponse",
      "credentialValue",
      "commitmentKey",
    ]) {
      expect(allowlist).not.toContain(forbidden);
    }
  });

  test("declares the exact closed GET and POST wire shapes", () => {
    expect(REVIEWED_MANUAL_RECOVERY_DTO_DECLARATIONS).toHaveLength(7);
    expect(REVIEWED_MANUAL_RECOVERY_DTO_DECLARATIONS.map((entry) =>
      entry.locator
    )).toEqual([
      "http:request_response:GET /api/admin/memory-recovery",
      "http:request_response:POST /api/admin/memory-recovery",
      "http:request_response:GET /api/admin/memory-status",
      "http:request_response:GET /api/admin/reflection-status",
      "http:request_response:GET /api/admin/stenographer-status",
      "http:request_response:POST /api/admin/memory-owner-retirement",
      "http:request_response:POST /api/admin/journal-owner-retirement",
    ]);
    for (const declaration of REVIEWED_MANUAL_RECOVERY_DTO_DECLARATIONS) {
      expect(declaration.arbitraryPayloads).toEqual([]);
      if (declaration.locator.endsWith("-owner-retirement")) {
        expect(declaration.structuralSignatures).toEqual(["response.body:{commitment:string;count:number}", "response.body:{error:string}"]);
        continue;
      }
      if (declaration.locator.endsWith("memory-status")) {
        expect(declaration.structuralSignatures).toContain(
          "request.query:{ownerRetirement?:string;recovery?:string}",
        );
        expect(declaration.structuralSignatures?.join("\n")).toContain(
          "heldTurns?:{inputTooLarge:number;sourceChanged:number}",
        );
        expect(declaration.structuralSignatures?.join("\n")).toContain(
          '"input_too_large"',
        );
        continue;
      }
      if (declaration.locator.endsWith("reflection-status")) {
        expect(declaration.structuralSignatures?.join("\n")).toContain("disabledOwnerHolds?:number");
        expect(declaration.structuralSignatures?.join("\n")).toContain("pendingDisabledOwner?:number");
        expect(declaration.structuralSignatures).toContain("request.query:{assessment?:string;embeddings?:string;ownerHolds?:string;recovery?:string;retired?:string}");
        expect(declaration.structuralSignatures?.join("\n")).toContain(
          "assessmentReasons?:{disabledSourceOwner:number;incompleteSourceExposure:number;limited:boolean;requiresOrganizer:number;staleAfterDependencyLoss?:number}",
        );
        expect(declaration.structuralSignatures?.join("\n")).toContain(
          'phase?:"authority"|"candidate"|"model"|"organization"|"projection"|"publication"|"unknown"',
        );
        expect(declaration.structuralSignatures?.join("\n")).toContain(
          'cause?:"access_unavailable"|"capacity"',
        );
        expect(declaration.structuralSignatures?.join("\n")).toContain(
          "capacity?:number",
        );
        expect(declaration.structuralSignatures?.join("\n")).toContain(
          "unknown?:number",
        );
        continue;
      }
      if (declaration.locator.endsWith("stenographer-status")) {
        expect(declaration.structuralSignatures).toContain("request.query:{holds?:string;isolatedEvents?:string;recovery?:string;retirements?:string;sources?:string}");
        expect(declaration.structuralSignatures?.join("\n")).toContain("isolatedHistoryEvents?:number");
        expect(declaration.structuralSignatures?.join("\n")).toContain("retiredOwnerWindows?:number");
        expect(declaration.structuralSignatures?.join("\n")).toContain(
          "disabledSourceOwnerRooms?:number",
        );
        expect(declaration.structuralSignatures?.join("\n")).toContain(
          "staleAuthorizedSourceRooms?:number",
        );
        continue;
      }
      expect(declaration.structuralSignatures?.join("\n")).toContain(
        "derivedRepair?:{retired:number;sourcesQueued:number;summariesQueued?:number}",
      );
      expect(declaration.structuralSignatures?.join("\n")).toContain(
        "observedThrough:string",
      );
      expect(declaration.structuralSignatures?.join("\n")).toContain(
        "held:number;queued:number;state:\"assessed\"",
      );
      expect(declaration.structuralSignatures?.join("\n")).toContain(
        "revisiting:boolean",
      );
      if (declaration.locator.endsWith("GET /api/admin/memory-recovery")) {
        expect(declaration.structuralSignatures).toContain(
          "request.query:{progress?:string}",
        );
      }
      expect(declaration.structuralSignatures?.join("\n")).not.toContain(
        "unknown",
      );
    }
  });

  test("confines synthetic writers to the guarded disposable integration runner", async () => {
    const coldAuthorityScript = await source(
      "packages/reflection-bridge/scripts/cold-authority-proof.integration.ts",
    );
    const integrationRunner = await source(
      "packages/reflection-bridge/scripts/run-postgres-integration.ts",
    );

    expect(integrationRunner).toContain(
      'import { assertColdAuthorityProof } from "./cold-authority-proof.integration"',
    );
    expect(integrationRunner).toContain(
      "if (!/test|cruft|qa/iu.test(connectionString))",
    );
    expect(integrationRunner).toContain(
      "Reflection bridge integration refuses a non-test-looking database URL",
    );
    expect(coldAuthorityScript).toContain("cold-${run}@integration.test");
    expect(coldAuthorityScript).toContain("Synthetic cold authority input ${id}");

    const bridgeSourceRoot = resolve(repoRoot, "packages/reflection-bridge/src");
    const bridgeSourceFiles = (await readdir(bridgeSourceRoot, {
      recursive: true,
    })).filter((path) => path.endsWith(".ts"));
    const productSources = await Promise.all(bridgeSourceFiles.map(
      (path) => Bun.file(resolve(bridgeSourceRoot, path)).text(),
    ));
    expect(productSources.some((text) =>
      text.includes("cold-authority-proof.integration")
    )).toBe(false);
  });

  test("keeps recovery writers limited to claims and expiry deletion", async () => {
    const coldProofStore = await source(
      "packages/reflection-bridge/src/server/postgres-cold-authority-proof.ts",
    );
    const sweep = coldProofStore.slice(
      coldProofStore.indexOf("async sweepExpired"),
      coldProofStore.indexOf("async run(", coldProofStore.indexOf("async sweepExpired")),
    );
    expect(sweep).toContain("DELETE FROM reflection_record_cold_proof_cells");
    expect(sweep).toContain("m.expires_at<=statement_timestamp()");
    expect(sweep).toContain("LIMIT $1");
    expect(sweep).toContain("[Math.min(limit, PAGE)]");
    expect(sweep).not.toContain("sealed_value =");

    const repository = await source(
      "packages/runtime/src/memory-review/repository.ts",
    );
    const drain = repository.slice(
      repository.indexOf("async drainEffects"),
      repository.indexOf("async completeEffect"),
    );
    expect(drain).toContain("claim_id=${claimId}::uuid");
    expect(drain).toContain("lease_until=${leaseUntil.toISOString()}::timestamptz");
    expect(drain).toContain("retry_at=NULL");
    expect(drain).toContain("attempt_count=delivery.attempt_count+1");
    expect(drain).not.toContain("effect_payload =");
  });

  test("gates status and billable recovery behind separate capabilities", async () => {
    const route = await source("packages/server/src/routes/memory-status.ts");
    const getRoute = route.slice(
      route.indexOf('app.get("/api/admin/memory-recovery"'),
      route.indexOf('app.post("/api/admin/memory-recovery"'),
    );
    const postRoute = route.slice(
      route.indexOf('app.post("/api/admin/memory-recovery"'),
      route.indexOf('app.post("/api/admin/memory-review-recovery"'),
    );
    expect(getRoute).toContain('authorize(request, reply, "read_server_settings")');
    expect(postRoute).toContain('authorize(request, reply, "manage_server_operations")');
    expect(postRoute).toContain("confirmBillableRerun: z.literal(true)");
  });

  test("keeps recovery receipts product-only in schema, migration, and grant repair", async () => {
    const runSchema = await source("packages/db/src/schema/memory-recovery-runs.ts");
    expect(runSchema).toContain('pgPolicy("memory_recovery_runs_product"');
    expect(runSchema).toContain('to: pgRole("nautilo").existing()');
    expect(runSchema).not.toContain("nautilo_agent");

    const journalSchema = await source("packages/db/src/schema/room-journal.ts");
    const recoverySchema = journalSchema.slice(
      journalSchema.indexOf('"room_journal_model_recoveries"'),
      journalSchema.indexOf("export const roomEvents"),
    );
    expect(recoverySchema).toContain('productPolicy("room_journal_model_recoveries")');
    expect(recoverySchema).not.toContain("nautilo_agent");

    const grantRepair = await source("packages/db/src/utils/agent-role-grants.ts");
    for (const table of ["memory_recovery_runs", "room_journal_model_recoveries"]) {
      expect(grantRepair).toContain(`"${table}"`);
    }

    const migrationDirectory = resolve(repoRoot, "packages/db/src/migrations");
    const migrationNames = (await readdir(migrationDirectory))
      .filter((name) => /^[0-9]{4}_.+[.]sql$/u.test(name));
    const migrations = await Promise.all(migrationNames.map(async (name) => ({
      name,
      text: await Bun.file(resolve(migrationDirectory, name)).text(),
    })));
    const matching = migrations.filter(({ text }) =>
      text.includes('CREATE TABLE "memory_recovery_runs"')
      && text.includes('CREATE TABLE "room_journal_model_recoveries"')
    );
    expect(matching.map(({ name }) => name)).toHaveLength(1);
    const migration = matching[0]!.text;
    expect(migration).toContain(
      'REVOKE ALL ON TABLE "memory_recovery_runs", "room_journal_model_recoveries" FROM PUBLIC, "nautilo_agent", "nautilo_crypto"',
    );
    expect(migration).toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "memory_recovery_runs", "room_journal_model_recoveries" TO "nautilo"',
    );
    expect(migration).not.toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "memory_recovery_runs", "room_journal_model_recoveries" TO "nautilo_agent"',
    );
  });

  test("anchors ordinary checkpoint coverage to the authenticated server-keyed implementation", async () => {
    const runtime = await source(
      "packages/runtime/src/reflection/production-reflection-memory.ts",
    );
    expect(runtime).toContain("Only ordinary execution is admitted to this server-keyed store");
    expect(runtime).toContain('update("nautilo-reflection-organizer-proposal-v1")');
    expect(runtime).toContain("ORGANIZER_BATCH_MAX_ITEMS\n    * CROSS_ROOM_EXECUTION_PLAN_LIMITS.applicationPlanTokenBytes\n    + CROSS_ROOM_EXECUTION_PLAN_LIMITS.inputBytes\n    + CROSS_ROOM_EXECUTION_PLAN_LIMITS.outputBytes");
    expect(runtime).toContain("if (ciphertext.byteLength > organizerCheckpointMaxBytes)");
    expect(runtime).toContain("checkpointIdentity(claim, admitted.binding)");

    const seal = await source(
      "packages/reflection-bridge/src/server/authority-commitment.ts",
    );
    expect(seal).toContain('"nautilo-reflection-authority-checkpoint-key-v1"');
    expect(seal).toContain('"nautilo-reflection-authority-checkpoint-v1"');
    expect(seal).toContain('createCipheriv("aes-256-gcm", encryptionKey, nonce)');
    expect(seal).toContain("const nonce = randomBytes(12)");
    expect(seal).toContain("Buffer.from([1])");
    expect(seal).toContain("const tag = cipher.getAuthTag()");

    const schema = await source("packages/db/src/schema/reflection-records.ts");
    expect(schema).toContain('organizerProposalCheckpoint: bytea("organizer_proposal_checkpoint")');
  });
});
