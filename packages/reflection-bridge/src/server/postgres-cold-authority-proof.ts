import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  and, asc, encryptionTransitionPolicy, eq, gt, inArray, ne, or, reflectionRecordColdProofCells as table,
  reflectionRecordAuthorityBlocks as blocks, reflectionRecordPayloadRepresentationHeads as heads, REFLECTION_RECORD_SEMANTIC_WORK_STAGES,
  reflectionRecordSemanticWork as work, reflectionRecordAuthorityProjections as projections, reflectionRecords, REFLECTION_RECORD_BYTE_LIMITS, sql,
} from "@nautilo/db";
import { selectLiveEncryptionRepresentationPolicy } from "@nautilo/lattice-bridge";
import type { DurableSleepClaim } from "@nautilo/reflection/durable";

import { InvalidColdProofCell, openColdProofCell, sealColdProofCell } from "./cold-proof-cell-codec";
import type { AuthorityProjectionCommitmentPort } from "./authority-contracts";
import { sharedProofOwnerIsLive, sharedProofOwnerWithinGrace } from "./postgres-shared-proof-owner";
import type { ColdCellKind, ColdProofCells, ColdProofObservation, ColdProofResult, ColdProofStore, ColdSource } from "./cold-authority-proof";
import type { RecordRepositorySelection } from "./contracts";
import { JournalProofConflict, PostgresJournalProof, type JournalProofRequest } from "./postgres-journal-proof";
import { installInitialAuthorityClosureWithinTransaction } from "./postgres-authority-store";
import { readColdProofSources, readColdRollup, type ColdSourceFingerprints } from "./postgres-cold-proof-sources";
import { ColdProofEvidence, ColdProofPayloadCache, readColdProofRecordStamps, readColdProofRooms, roomStampsMatch } from "./postgres-cold-proof-evidence";
import { executeTypedRecordProductQuery, recordProductTypedDb as db, verifyRecordProductPostgresHandle, type RecordProductPostgresHandle } from "./product-postgres";

const PAGE = 256;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const IDLE_REPLACEMENT_PROBE_MS = 60_000;
const RESUME_READSET_SAMPLE = 32;

class LostClaim extends Error {}

function transactionConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error.code === "40001" || error.code === "40P01" || error.code === "55P03");
}

class NeedsSerializableInstallation extends Error {}

export class PostgresColdAuthorityProof implements ColdProofStore {
  // Bound the process-local cache by the existing resume read-set page budget.
  private readonly payloads = new ColdProofPayloadCache(RESUME_READSET_SAMPLE * REFLECTION_RECORD_BYTE_LIMITS.sealedCheckpoint);

  constructor(private readonly options: Readonly<{
    handle: RecordProductPostgresHandle;
    key: Uint8Array;
    sourceFingerprints: ColdSourceFingerprints;
    commitments: AuthorityProjectionCommitmentPort;
    selection: RecordRepositorySelection;
  }>) {}

  private readonly journal = new PostgresJournalProof();

  journalDiagnostics() { return this.journal.diagnostics; }

  /** A native no-change repair may verify its exact exposure set as a unit.
   * This path can neither dispatch a model nor modify another work lease. */
  async verifyJournal(claim: DurableSleepClaim, input: JournalProofRequest): Promise<"verified" | "rollups_verified" | "progress" | "waiting" | "fallback" | "invalid" | "capacity"> {
    const { handle, selection, commitments, sourceFingerprints } = this.options;
    if (selection.selectedRepresentation !== "ordinary" || claim.changeReason !== "dependency_lost"
      || claim.stage !== "organization" || claim.recordRef !== input.record.recordRef
      || claim.recordRef !== claim.logicalObjectRef || claim.freshAssessmentId) return "fallback";
    const live = and(eq(work.recordId, claim.recordRef), eq(work.generation, claim.generation),
      eq(work.claimGeneration, claim.generation), eq(work.changeReason, claim.changeReason), eq(work.stage, claim.stage),
      eq(work.state, "claimed"), eq(work.leaseToken, claim.leaseToken), gt(work.leaseExpiresAt, sql`clock_timestamp()`));
    try {
      return await handle.transaction(async tx => {
        const fence = db.select({ id: work.recordId }).from(work).where(live);
        const [owner] = await executeTypedRecordProductQuery(tx, fence.for("update", { skipLocked: true }));
        if (!owner) return "waiting";
        const [policy] = await executeTypedRecordProductQuery(tx, db.select({
          mode: encryptionTransitionPolicy.mode, shadowBehavior: encryptionTransitionPolicy.shadowBehavior,
        }).from(encryptionTransitionPolicy).where(eq(encryptionTransitionPolicy.id, "server")).for("share", {noWait:true}));
        if (!policy || selectLiveEncryptionRepresentationPolicy({
          mode: policy.mode, shadowBehavior: policy.shadow_behavior,
        }).read !== "ordinary_only") return "fallback";
        const snapshot = await verifyRecordProductPostgresHandle({
          query: tx.query.bind(tx),
          async transaction(callback) {
            try { return await callback(tx); }
            catch (error) {
              if (transactionConflict(error)) throw new JournalProofConflict();
              throw error;
            }
          },
        });
        const result = await this.journal.advance(snapshot, input, selection, commitments, sourceFingerprints);
        input.signal?.throwIfAborted();
        if (!(await executeTypedRecordProductQuery(tx, fence)).length) throw new JournalProofConflict();
        if (result === "verified") {
          // This owner has a fresh complete proof. Superseded scratch cannot
          // continue reserving a prerequisite after the work completes.
          await executeTypedRecordProductQuery(tx, db.delete(table).where(and(
            eq(table.rootRecordId, claim.recordRef), eq(table.generation, claim.generation))));
        }
        return result;
      }, { isolationLevel: "serializable" });
    } catch (error) {
      if (error instanceof JournalProofConflict || transactionConflict(error)) return "waiting";
      throw error;
    }
  }

  /** A live manifest owns every constituent cell, including older chunks.
   * The last deletion removes the manifest itself. Work-row deletion cascades.
   * Idle worker maintenance services abandoned roots one bounded page at a time. */
  async sweepExpired(limit: number): Promise<void> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid cold proof sweep limit");
    await this.options.handle.query(`WITH expired AS MATERIALIZED (
      SELECT m.root_record_id,m.generation FROM reflection_record_cold_proof_cells m
      WHERE m.kind='state' AND m.cell_key='manifest' AND m.expires_at<=statement_timestamp()
      ORDER BY m.expires_at,m.root_record_id,m.generation LIMIT 1 FOR UPDATE SKIP LOCKED
    ), victims AS MATERIALIZED (
      SELECT c.ctid FROM reflection_record_cold_proof_cells c JOIN expired e USING(root_record_id,generation)
      ORDER BY (c.kind='state' AND c.cell_key='manifest'),c.kind,c.cell_key LIMIT $1
    ) DELETE FROM reflection_record_cold_proof_cells c USING victims v WHERE c.ctid=v.ctid`,
      [Math.min(limit, PAGE)]);
  }

  async run(
    claim: DurableSleepClaim,
    visit: (cells: ColdProofCells) => Promise<ColdProofResult>,
    options?: Readonly<{ replayableTraversal: true }>,
  ): Promise<ColdProofResult> {
    return this.#run(claim, {
      recordRef: claim.recordRef,
      processingGeneration: claim.generation,
    }, visit, false, options?.replayableTraversal === true);
  }

  runExactReplacement(
    owner: DurableSleepClaim,
    target: Readonly<{ recordRef: string; processingGeneration: number }>,
    visit: (cells: ColdProofCells) => Promise<ColdProofResult>,
    options?: Readonly<{ replayableTraversal: true }>,
  ): Promise<ColdProofResult> {
    if (
      target.recordRef.trim().length === 0
      || !Number.isSafeInteger(target.processingGeneration)
      || target.processingGeneration < 1
    ) return Promise.resolve("unavailable");
    const scratchOnly = options?.replayableTraversal === true && owner.recordRef !== target.recordRef;
    return this.#run(owner, target, visit, true, scratchOnly);
  }

  async #run(
    claim: DurableSleepClaim,
    target: Readonly<{ recordRef: string; processingGeneration: number }>,
    visit: (cells: ColdProofCells) => Promise<ColdProofResult>,
    delegated: boolean,
    scratchOnly = false,
  ): Promise<ColdProofResult> {
    const { handle, selection, key, commitments, sourceFingerprints } = this.options;
    if (selection.selectedRepresentation !== "ordinary" || claim.logicalObjectRef !== claim.recordRef) return "unavailable";
    const scope = and(eq(table.rootRecordId, claim.recordRef), eq(table.generation, claim.generation));
    const live = and(eq(work.recordId, claim.recordRef), eq(work.generation, claim.generation),
      eq(work.claimGeneration, claim.generation), eq(work.changeReason, claim.changeReason), eq(work.stage, claim.stage),
      eq(work.state, "claimed"), eq(work.leaseToken, claim.leaseToken), gt(work.leaseExpiresAt, sql`clock_timestamp()`));
    try {
      return await handle.transaction(async tx => {
        // Ordinary self proofs only follow an existing, committed exact owner. An
        // empty ownership index short-circuits the per-record probes on small servers.
        const selfGeneration = delegated ? sql<null>`null::integer` : sql<number | null>`CASE WHEN EXISTS (
          SELECT 1 FROM ${table} WHERE ${table.proofTargetKey} IS NOT NULL
        ) THEN (
          SELECT ${reflectionRecords.processingGeneration} FROM ${reflectionRecords}
          WHERE ${reflectionRecords.recordId} = ${claim.recordRef} AND ${reflectionRecords.lifecycle} = 'current'
            AND ${reflectionRecords.disposition} = 'available'
            AND NOT EXISTS (SELECT 1 FROM ${blocks} WHERE ${blocks.recordId} = ${claim.recordRef})
            AND NOT EXISTS (SELECT 1 FROM ${heads} WHERE ${heads.recordId} = ${claim.recordRef} AND ${heads.representation} = 'protected')
            AND NOT EXISTS (
              SELECT 1 FROM ${projections} WHERE ${projections.recordId} = ${claim.recordRef} AND ${projections.current}
            )
        ) END`;
        const query = db.select({ id: work.recordId, self_generation: selfGeneration.as("self_generation"), grant: sql<string>`encode(sha256(convert_to(jsonb_build_array(
          ${work.acceptedModelBinding},${work.acceptedModelBindingGeneration},
          ${work.manualRecoveryId},${work.manualRecoverySourceGeneration},${work.manualRecoveryAuthorizedBy},
          ${work.manualRecoveryAuthorizedAt},${work.manualRecoveryObservedThrough},${work.manualRecoveryServiceModelId},
          ${work.manualRecoverySpentAt},${work.projectionRefreshOnly},${work.ordinaryFallbackReason}
        )::text,'UTF8')),'hex')`.as("grant") }).from(work).where(live);
        const [owner] = await executeTypedRecordProductQuery(tx, query.for("update", { skipLocked: true }));
        if (!owner) return "waiting";
        const [policy] = await executeTypedRecordProductQuery(tx, db.select({
          mode: encryptionTransitionPolicy.mode, shadowBehavior: encryptionTransitionPolicy.shadowBehavior,
          revision: encryptionTransitionPolicy.revision,
        }).from(encryptionTransitionPolicy).where(eq(encryptionTransitionPolicy.id, "server")).for("share", {noWait:true}));
        if (!policy) return "unavailable";
        const admission = selectLiveEncryptionRepresentationPolicy({mode: policy.mode, shadowBehavior: policy.shadow_behavior});
        if (admission.read !== "ordinary_only" && !admission.allowOrdinaryFallback) return "unavailable";
        const manifest = and(scope, eq(table.kind, "state"), eq(table.cellKey, "manifest"));
        // Coordinate scheduling only. Each parent keeps its own authenticated
        // evidence. Completion still requires fresh admission by the caller.
        const exactKey = (generation: number) => createHmac("sha256", key).update(JSON.stringify([
          "ordinary-exact-proof-owner-v1", target.recordRef, generation,
        ])).digest("hex");
        const targetKey = delegated && claim.recordRef !== target.recordRef ? exactKey(target.processingGeneration) : null;
        // The semantic work generation scopes checkpoints, but need not be the
        // record's processing generation. Self proofs never reserve this key.
        const waitingKey = targetKey ?? (owner.self_generation == null ? null : exactKey(owner.self_generation));
        if (waitingKey !== null) {
          const waitForOwner = async () => {
            // A different prerequisite can become the first missing input.
            // Release this parent's old scheduling priority in the same commit.
            await executeTypedRecordProductQuery(tx, db.update(table)
              .set({ proofTargetKey: null, proofOwnerUntil: null }).where(and(manifest, ne(table.proofTargetKey, waitingKey))));
            const parked = await executeTypedRecordProductQuery(tx, db.update(work)
              .set({waitingProofTarget: waitingKey, waitingProofGeneration: claim.generation}).where(live).returning({ id: work.recordId }));
            if (parked.length !== 1) throw new LostClaim();
            return "waiting" as const;
          };
          if (targetKey !== null) {
            const [lock] = await tx.query<{acquired: boolean}>(
              "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 1)) AS acquired", [targetKey]);
            // A concurrent first slice may not have committed a manifest yet.
            // Leave its serializable election free to commit before recording a waiter.
            if (!lock?.acquired) return "waiting";
          }
          // A lower-stage self claim proves its own stage is admitted. An
          // organization owner may be parked while the model is unavailable.
          // Without the executor's current ceiling, follow higher-stage owners
          // only through the normal progress grace, even if their scratch lives on.
          const selfWaitLimit = !delegated && claim.stage !== "organization" ? or(
            inArray(work.stage, REFLECTION_RECORD_SEMANTIC_WORK_STAGES.slice(0, REFLECTION_RECORD_SEMANTIC_WORK_STAGES.indexOf(claim.stage) + 1)),
            sharedProofOwnerWithinGrace(sql`clock_timestamp()`),
          ) : undefined;
          const [holder] = await executeTypedRecordProductQuery(tx, db.select({
            rootRecordId: table.rootRecordId, generation: table.generation,
            live: sharedProofOwnerIsLive(sql`clock_timestamp()`,
              admission.read === "ordinary_only" ? sql`'any'` : sql`'without_protected_head'`).as("live"),
          }).from(table).innerJoin(work, eq(work.recordId, table.rootRecordId))
            .innerJoin(reflectionRecords, eq(reflectionRecords.recordId, work.recordId))
            .where(and(eq(table.proofTargetKey, waitingKey), selfWaitLimit)));
          if (holder && (holder.root_record_id !== claim.recordRef || holder.generation !== claim.generation)) {
            if (holder.live) return waitForOwner();
            // Relinquish scheduling priority only. A successor worker cannot
            // open another parent's cells or publish from its partial proof.
            if (targetKey !== null) await executeTypedRecordProductQuery(tx, db.update(table)
              .set({ proofTargetKey: null, proofOwnerUntil: null }).where(eq(table.proofTargetKey, targetKey)));
          }
          if (targetKey !== null) {
            const installed = await executeTypedRecordProductQuery(tx, db.select({ id: projections.recordId })
              .from(projections).where(and(eq(projections.recordId, target.recordRef),
                eq(projections.current, true), eq(projections.processingState, "current"))));
            if (installed.length) return "changed";
          }
        }
        const [prior] = await executeTypedRecordProductQuery(tx, db.select({
          value: table.sealedValue, expires: sql<number>`extract(epoch from ${table.expiresAt}) * 1000`.as("expires"),
        }).from(table).where(manifest));
        const domain = JSON.stringify(["ordinary-cold-authority-v1", claim.recordRef, claim.generation, claim.stage,
          claim.changeReason, selection.migrationGeneration, policy.revision, policy.mode, policy.shadow_behavior, owner.grant,
          ...(delegated ? ["exact-replacement", target.recordRef, target.processingGeneration] : [])]);
        const open = (bytes: Uint8Array, binding: string): unknown => {
          try {
            const opened: unknown = JSON.parse(commitments.openSealedCheckpoint(bytes));
            if (Array.isArray(opened) && opened[0] === binding) return opened[1] as unknown;
          } catch { /* A corrupted or differently bound cell grants no authority. */ }
          throw new InvalidColdProofCell();
        };
        const seal = (binding: string, value: unknown) => commitments.sealCheckpoint(JSON.stringify([binding, value]));
        const expiresAt = new Date(Date.now() + RETENTION_MS);
        let epoch: string;
        let expectedInventory = Buffer.alloc(32);
        if (!prior || Number(prior.expires) <= Date.now()) {
          await executeTypedRecordProductQuery(tx, db.delete(table).where(scope));
          epoch = randomUUID();
        } else {
          try {
            const manifestValue = open(prior.sealed_value, domain);
            if (!Array.isArray(manifestValue) || typeof manifestValue[0] !== "string" || typeof manifestValue[1] !== "string"
              || !/^[0-9a-f]{64}$/.test(manifestValue[1])) throw new InvalidColdProofCell();
            epoch = manifestValue[0];
            expectedInventory = Buffer.from(manifestValue[1], "hex");
          } catch (error) {
            if (!(error instanceof InvalidColdProofCell)) throw error;
            await executeTypedRecordProductQuery(tx, db.delete(table).where(scope));
            return "changed";
          }
        }
        const prefix = JSON.stringify([domain, epoch]);
        const opaque = (kind: ColdCellKind, k: string) =>
          createHmac("sha256", key).update(JSON.stringify([prefix, kind, k])).digest("hex");
        const bound = (kind: ColdCellKind, k: string) => opaque(kind, k);
        // Authenticated incremental set digest. Updating a replayed/deleted
        // cell preserves the discrepancy between the signed manifest and the
        // physical rows. Final installation checks the complete inventory.
        const accumulate = (sum: Buffer, kind: ColdCellKind, id: string, ciphertextHash: Uint8Array) => {
          const entry = createHmac("sha256", key).update(JSON.stringify([prefix, "inventory", kind, id]))
            .update(ciphertextHash).digest();
          for (let i = 0; i < sum.length; i++) sum[i] = sum[i]! ^ entry[i]!;
        };
        const digestColumns = { kind: table.kind, cell_key: table.cellKey,
          digest: sql<Uint8Array>`sha256(${table.sealedValue})`.as("digest") };
        type Stored = { kind: ColdCellKind; cellKey: string; sealedValue: Uint8Array };
        const writePage = async (page: Stored[]) => {
          if (!page.length) return;
          try {
            if (page.some(row => row.sealedValue.byteLength > REFLECTION_RECORD_BYTE_LIMITS.sealedCheckpoint)) {
              throw new RangeError("Cold proof cell exceeds storage budget");
            }
            if (page[0]!.cellKey !== "manifest") {
              for (const kind of new Set(page.map(row => row.kind))) {
                const ids = page.filter(row => row.kind === kind).map(row => row.cellKey);
                const old = await executeTypedRecordProductQuery(tx, db.select(digestColumns).from(table)
                  .where(and(scope, eq(table.kind, kind), inArray(table.cellKey, ids))));
                for (const row of old) accumulate(expectedInventory, row.kind, row.cell_key, row.digest);
              }
              for (const row of page) accumulate(expectedInventory, row.kind, row.cellKey, createHash("sha256").update(row.sealedValue).digest());
            }
            await executeTypedRecordProductQuery(tx, db.insert(table).values(page.map(row => ({
              ...row, rootRecordId: claim.recordRef, generation: claim.generation, expiresAt,
            }))).onConflictDoUpdate({ target: [table.rootRecordId, table.generation, table.kind, table.cellKey],
              set: { sealedValue: sql`excluded.sealed_value`, expiresAt } }));
          } finally {
            for (const row of page) row.sealedValue.fill(0);
          }
        };
        const inventoryMatches = async () => {
          let cursor: { kind: ColdCellKind; id: string } | undefined;
          const actual = Buffer.alloc(32);
          for (;;) {
            const after = cursor && or(gt(table.kind, cursor.kind),
              and(eq(table.kind, cursor.kind), gt(table.cellKey, cursor.id)));
            const rows = await executeTypedRecordProductQuery(tx, db.select(digestColumns).from(table)
              .where(and(scope, ne(table.cellKey, "manifest"), after)).orderBy(asc(table.kind), asc(table.cellKey)).limit(PAGE));
            for (const row of rows) accumulate(actual, row.kind, row.cell_key, row.digest);
            if (rows.length < PAGE) return actual.equals(expectedInventory);
            const last = rows.at(-1)!;
            cursor = { kind: last.kind, id: last.cell_key };
          }
        };
        const readStored = async (kind: ColdCellKind, id: string) => {
          const [row] = await executeTypedRecordProductQuery(tx, db.select({ value: table.sealedValue })
            .from(table).where(and(scope, eq(table.kind, kind), eq(table.cellKey, id))));
          return row?.sealed_value ?? null;
        };
        const chunkId = (id: string, i: number) => opaque("chunk", JSON.stringify([id, i]));
        const decode = (kind: ColdCellKind, id: string, value: Uint8Array) =>
          openColdProofCell(commitments, bound(kind, id), value, i => readStored("chunk", chunkId(id, i)));
        // Canonical publication, payload and projection adapters all execute
        // on this same snapshot, including their nested read transactions.
        const snapshot = await verifyRecordProductPostgresHandle({
          query: tx.query.bind(tx),
          async transaction(callback) {
            try { return await callback(tx); }
            catch (error) {
              // Only the outer owner can retry a serialization failure on this connection.
              if (transactionConflict(error)) throw new LostClaim();
              throw error;
            }
          },
        });
        const evidence = new ColdProofEvidence(snapshot, selection, admission.read !== "ordinary_only", this.payloads);
        // This transaction owns one bounded traversal slice. Repeated visits to
        // a hot parent frame need one database write at the end of that slice.
        const cache = new Map<string, unknown>();
        const pending = new Map<string, {kind: ColdCellKind; id: string; value: unknown}>();
        const flush = async () => {
          let page: Stored[] = [];
          let bytes = 0;
          const add = async (row: Stored) => {
            if (page.length >= PAGE || bytes + row.sealedValue.length > REFLECTION_RECORD_BYTE_LIMITS.sealedCheckpoint) {
              await writePage(page);
              page = [];
              bytes = 0;
            }
            page.push(row);
            bytes += row.sealedValue.length;
          };
          for (const {kind, id, value} of pending.values()) {
            const sealed = sealColdProofCell(commitments, bound(kind, id), value);
            for (const [i, chunk] of sealed.chunks.entries()) await add({kind: "chunk", cellKey: chunkId(id, i), sealedValue: chunk});
            await add({kind, cellKey: id, sealedValue: sealed.head});
          }
          await writePage(page);
          pending.clear();
        };
        type Receipt = Pick<ColdProofObservation, "recordRef" | "stamp" | "rooms">;
        const receiptsStillMatch = async (receipts: readonly Receipt[]): Promise<boolean> => {
          const stamps = await readColdProofRecordStamps(tx, receipts.map(receipt => receipt.recordRef));
          for (const receipt of receipts) {
            const current = stamps.get(receipt.recordRef);
            if (current?.stamp === receipt.stamp) continue;
            if (targetKey === null || !current?.projectionCurrent || current.initialStamp !== receipt.stamp) return false;
            // Installing a neighboring current projection can select a newly
            // materialized room with exactly the same effective audience.
            // Re-open the complete record on this snapshot before accepting
            // that transition. A retired record, changed source, revoked room
            // or different invocation audience invalidates the traversal.
            const saved = await cells.get<ColdProofObservation>("observation", receipt.recordRef);
            if (!saved || saved.recordRef !== receipt.recordRef || saved.stamp !== receipt.stamp
              || saved.lifecycle !== "current" || saved.immutableStamp !== current.immutableStamp
              || !roomStampsMatch(receipt.rooms, await readColdProofRooms(tx, receipt.rooms.map(room => room.handle), { reportDisabledOwner: true }))) return false;
            const fresh = await evidence.observe(receipt.recordRef);
            if (!fresh || fresh.stamp !== current.stamp) return false;
            const {stamp: oldStamp, rooms: oldRooms, ...oldFacts} = saved;
            const {stamp: newStamp, rooms: newRooms, ...newFacts} = fresh;
            if (JSON.stringify(oldFacts) !== JSON.stringify(newFacts)) return false;
          }
          return true;
        };
        const prefetch: NonNullable<ColdProofCells["prefetch"]> = async coordinates => {
          const missing = new Map<string, ColdCellKind>();
          for (const [kind, k] of coordinates) {
            const id = opaque(kind, k);
            if (!cache.has(id)) missing.set(id, kind);
          }
          if (!missing.size) return;
          const byKind = [...new Set(missing.values())].map(kind =>
            and(eq(table.kind, kind), inArray(table.cellKey,
              [...missing].filter(([, value]) => value === kind).map(([id]) => id))));
          const rows = await executeTypedRecordProductQuery(tx, db.select({
            kind: table.kind, key: table.cellKey, value: table.sealedValue,
          }).from(table).where(and(scope, or(...byKind))));
          for (const id of missing.keys()) cache.set(id, null);
          for (const row of rows) cache.set(row.cell_key, await decode(row.kind, row.cell_key, row.sealed_value));
        };
        const cells: ColdProofCells = {
          ...(targetKey === null ? {} : {prefetch}),
          async get<T>(kind: ColdCellKind, k: string) {
            const id = opaque(kind, k);
            if (!cache.has(id)) {
              const stored = await readStored(kind, id);
              cache.set(id, stored ? await decode(kind, id, stored) : null);
            }
            return cache.get(id) as T | null;
          },
          set(kind, k, value) {
            const id = opaque(kind, k);
            cache.set(id, value);
            pending.set(id, {kind, id, value});
            if (kind === "observation") {
              const { recordRef, stamp, rooms } = value as ColdProofObservation;
              const receiptId = opaque("readset", k);
              pending.set(receiptId, {kind: "readset", id: receiptId, value: {recordRef, stamp, rooms}});
            }
            return Promise.resolve();
          },
          async accessVisible(access) {
            return (await readColdProofRooms(tx, [access.accessNamespaceId], { reportDisabledOwner: true })).get(access.accessNamespaceId)?.id === access.accessRoomId;
          },
          async observe(ref) {
            const observed = await evidence.observe(ref);
            if (
              delegated
              && observed !== null
              && ref === target.recordRef
              && (
                observed.lifecycle !== "current"
                || observed.generation !== target.processingGeneration
              )
            ) return null;
            return observed;
          },
          async source(source) {
            // Recheck the source-owned namespace on this snapshot before
            // opening its body, even if a prior slice sealed the same leaf.
            const access = (await readColdProofRooms(tx, [source.terminalAuthorityLeafHandle], { reportDisabledOwner: true })).get(source.terminalAuthorityLeafHandle);
            if (!access || access.external || !access.audience.humanRefs.length) return null;
            if (source.sourceKind === "journal_rollup") return readColdRollup(tx, source);
            return (await readColdProofSources(tx, [source], sourceFingerprints, {
              reportDisabledOwner: true, ...(source.originRoomId ? { originRoomId: source.originRoomId } : {}),
            }))[0] ?? null;
          },
          async leaf(handle) {
            const current = (await readColdProofRooms(tx, [handle], { reportDisabledOwner: true })).get(handle);
            return current && !current.external ? { handle, stamp: current.stamp, audience: current.audience } : null;
          },
          async install(input) {
            // Scratch transactions cannot publish. Roll back their last slice
            // and reopen all fences and evidence on a serializable snapshot.
            if (scratchOnly) throw new NeedsSerializableInstallation();
            // The canonical installer acquires this same advisory lock and
            // inserts rows referencing the Record. Skip a busy candidate so
            // an unrelated semantic item can finish while the lock is held.
            const [target] = await executeTypedRecordProductQuery(tx, db.select({
              locked: sql<boolean>`pg_try_advisory_xact_lock(hashtextextended(${reflectionRecords.recordId},0))`.as("locked"),
            }).from(reflectionRecords).where(eq(reflectionRecords.recordId, input.recordRef))
              .for("update", {skipLocked:true}));
            if (!target?.locked) return "busy";
            await flush();
            if (!await inventoryMatches()) return "changed";
            for (const kind of ["readset", "leaf", "source"] as const) {
              let after = "";
              let count = 0;
              for (;;) {
                const page = await executeTypedRecordProductQuery(tx, db.select({ key: table.cellKey, value: table.sealedValue })
                  .from(table).where(and(scope, eq(table.kind, kind), gt(table.cellKey, after)))
                  .orderBy(asc(table.cellKey)).limit(PAGE));
                if (!page.length) break;
                const rooms = [];
                if (kind === "readset") {
                  const observed = (await Promise.all(page.map(row => decode(kind, row.cell_key, row.sealed_value)))) as Pick<ColdProofObservation, "recordRef" | "stamp" | "rooms">[];
                  if (!await receiptsStillMatch(observed)) return "changed";
                  rooms.push(...observed.flatMap(o => o.rooms));
                } else if (kind === "source") {
                  const observed = (await Promise.all(page.map(row => decode(kind, row.cell_key, row.sealed_value)))) as { source: ColdSource; stamp: string }[];
                  // Earlier proofs recorded only the outer fingerprint. Restart
                  // those proofs without dropping unrelated valid checkpoints.
                  if (observed.some(o => o.source.sourceKind === "journal_rollup" && !o.source.originRoomId)) return "changed";
                  const stamps = await readColdProofSources(tx, observed.map(o => o.source), undefined, { reportDisabledOwner: true });
                  if (observed.some((o, i) => stamps[i] !== o.stamp)) return "changed";
                } else {
                  rooms.push(...(await Promise.all(page.map(row => decode(kind, row.cell_key, row.sealed_value)))) as { handle: string; stamp: string }[]);
                }
                if (!roomStampsMatch(rooms, await readColdProofRooms(tx, rooms.map(r => r.handle), { reportDisabledOwner: true }))) return "changed";
                count += page.length;
                after = page.at(-1)!.cell_key;
                if (page.length < PAGE) break;
              }
              if (count !== (kind === "readset" ? input.observations : kind === "source" ? input.sources : input.leaves)) return "changed";
            }
            const access = (await readColdProofRooms(tx, [input.access.accessNamespaceId], { reportDisabledOwner: true })).get(input.access.accessNamespaceId);
            if (!access || access.id !== input.access.accessRoomId || access.kind !== "access" || access.external
              || JSON.stringify(access.humans) !== JSON.stringify(input.audience.humanRefs)) return "changed";
            // Install and materialize as one transaction. A partial closure
            // cannot be claimed by another reconciliation worker.
            const prior = await evidence.authority.readCurrent(input.recordRef);
            let expectedProjectionGeneration = 1;
            let sourceChangeGeneration = 1;
            let leaseToken: string | undefined;
            if (prior) {
              if ((prior.processingState !== "dirty" && prior.processingState !== "reconciling")
                || JSON.stringify([...prior.terminalAuthorityLeafHandles].sort()) !== JSON.stringify([...input.handles].sort())) return "changed";
              const [lease] = await evidence.authority.claimDueReconciliations(1, { recordRef: input.recordRef,
                sourceChangeGeneration: prior.sourceChangeGeneration });
              if (!lease) {
                const receipt = await evidence.authority.readProtectedReconciliation({recordRef: input.recordRef,
                  sourceChangeGeneration: prior.sourceChangeGeneration});
                return receipt?.state === "quarantined" ? "unavailable" : "busy";
              }
              expectedProjectionGeneration = lease.expectedProjectionGeneration;
              sourceChangeGeneration = lease.sourceChangeGeneration;
              leaseToken = lease.leaseToken;
            } else {
              const installed = await installInitialAuthorityClosureWithinTransaction(tx, {recordRef: input.recordRef,
                closureGeneration: 1, terminalAuthorityLeafHandles: input.handles});
              if (installed !== "installed") throw new LostClaim();
            }
            const applied = await evidence.authority.applyProjectionCas({ recordRef: input.recordRef,
              expectedProjectionGeneration, sourceChangeGeneration, terminalAuthorityLeafHandles: input.handles,
              ...(leaseToken === undefined ? {} : { leaseToken }),
              audienceSetCommitment: commitments.commitSet([input.audience]),
              alternatives: [{ accessNamespaceId: access.handle, includesPublicBoundary: input.audience.includesPublicBoundary,
                alternativeCommitment: commitments.commitAlternative(input.audience) }] });
            if (applied !== "applied") throw new LostClaim();
            return "installed";
          },
        };
        // A paused replacement can have many peers installing the same prerequisites.
        // Reject an already-stale sample before spending another slice on it. A matching
        // sample grants nothing. Installation must still recheck the complete inventory.
        const staleOnResume = async () => {
          if (!delegated || !prior) return false;
          const remainingRetention = Number(prior.expires) - Date.now();
          if (remainingRetention <= 0 || remainingRetention > RETENTION_MS - IDLE_REPLACEMENT_PROBE_MS) return false;
          const page = await executeTypedRecordProductQuery(tx, db.select({ key: table.cellKey, value: table.sealedValue })
            .from(table).where(and(scope, eq(table.kind, "readset")))
            .orderBy(asc(table.cellKey)).limit(RESUME_READSET_SAMPLE));
          if (!page.length) return false;
          const cursor = await cells.get<{refresh: string | null}>("state", "cursor");
          const receipts = await Promise.all(page.map(async row =>
            await decode("readset", row.cell_key, row.sealed_value) as Receipt));
          // A successful historical installation changes its own access stamp. The
          // next traversal step checks its immutable stamp and refreshes the receipt.
          const sampled = receipts.filter(receipt => receipt.recordRef !== cursor?.refresh);
          return !await receiptsStillMatch(sampled);
        };
        let result;
        try {
          result = await staleOnResume() ? "changed" : await visit(cells);
        } catch (error) {
          if (!(error instanceof InvalidColdProofCell)) throw error;
          result = "changed" as const;
        }
        if (result === "progress" || result === "waiting") {
          await flush();
          await writePage([{kind: "state", cellKey: "manifest", sealedValue: seal(domain, [epoch, expectedInventory.toString("hex")])}]);
          if (targetKey !== null && result === "progress") {
            await executeTypedRecordProductQuery(tx, db.update(table).set({ proofTargetKey: targetKey,
              proofOwnerUntil: sql`clock_timestamp() + interval '45 seconds'` }).where(manifest));
          }
        } else await executeTypedRecordProductQuery(tx, db.delete(table).where(scope));
        if ((await executeTypedRecordProductQuery(tx, db.select({ id: work.recordId }).from(work).where(live))).length !== 1) throw new LostClaim();
        return result;
      }, { isolationLevel: scratchOnly ? "repeatable read" : "serializable" });
    } catch (error) {
      if (scratchOnly && error instanceof NeedsSerializableInstallation) {
        return this.#run(claim, target, visit, delegated);
      }
      if (error instanceof LostClaim || transactionConflict(error)) return "waiting";
      // A competing serializable snapshot can win the first manifest insert
      // before this snapshot sees it. Only this scheduling constraint is retryable.
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505"
        && "constraint_name" in error && error.constraint_name === "uq_reflection_cold_proof_owner") return "waiting";
      throw error;
    }
  }
}
