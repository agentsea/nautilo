import {
  and, asc, createPostgresJsCanonicalBridgeExecutor, desc, eq,
  isNotNull, isNull, memoryRecoveryDeferredItems, memoryRecoveryRuns, or, sql, type DirectDatabase,
  type PostgresJsBridgeExecutor,
} from "@nautilo/db";
import { reflectionExecution } from "./reflection-recovery-progress";
import { RECOVERY_LOCK_TIMEOUT_MS, isRetryableContention } from "./memory-recovery-contention";
import type { MemoryRecoveryLaneResult, MemoryRecoveryRun } from "@nautilo/types";

const processors = ["stenographer", "reflection", "memory"] as const;
type Processor = typeof processors[number];
type RunRow = typeof memoryRecoveryRuns.$inferSelect;
type Transaction = Parameters<Parameters<DirectDatabase["transaction"]>[0]>[0];
type Assessed = Extract<MemoryRecoveryLaneResult, { state: "assessed" }>;
type Recover = (input: {
  db: Transaction; executor: PostgresJsBridgeExecutor; authorizedBy: string; now: Date; observedThrough: Date;
  modelId: string; requestId: string;
  page: { after: string | null; limit: number; onCandidate(cursor: string): void };
}) => Promise<MemoryRecoveryLaneResult & { nextCursor?: string }>;


function report(row: RunRow, includeProgress = false): MemoryRecoveryRun {
  const progress: NonNullable<MemoryRecoveryRun["progress"]> = {};
  if (includeProgress) {
    for (const lane of processors) {
      const partial = row.progress?.[lane];
      if (row[lane] === null && partial) progress[lane] = {
        queued: partial.queued, held: partial.held, revisiting: partial.scanComplete === true,
      };
    }
  }
  return { ...(includeProgress && { progress }), requestId: row.id, observedThrough: row.observedThrough.toISOString(),
    stenographer: row.stenographer, reflection: row.reflection, memory: row.memory };
}

function totals(prior: Assessed | undefined, page: Assessed): Assessed {
  const previous = prior?.derivedRepair;
  const repair = page.derivedRepair;
  return {
    state: "assessed", queued: (prior?.queued ?? 0) + page.queued, held: (prior?.held ?? 0) + page.held,
    ...((previous || repair) && { derivedRepair: {
      retired: (previous?.retired ?? 0) + (repair?.retired ?? 0),
      sourcesQueued: (previous?.sourcesQueued ?? 0) + (repair?.sourcesQueued ?? 0),
      ...((previous?.summariesQueued !== undefined || repair?.summariesQueued !== undefined) && {
        summariesQueued: (previous?.summariesQueued ?? 0) + (repair?.summariesQueued ?? 0),
      }),
    } }),
  };
}

export function createManualMemoryRecovery(options: {
  db: () => DirectDatabase;
  assertAvailable(): Promise<void>;
  resolveTargets(db: DirectDatabase): Promise<Partial<Record<Processor, string>>>;
  pageAvailable(tx: Transaction, now: Date): Promise<boolean>;
  recover: Record<Processor, Recover>;
  pageSize: number;
  pollMs: number;
  /** Bound every global-gate and work-row lock wait held by one recovery page. */
  lockTimeoutMs?: number;
  onError(processor: Processor | "worker"): void;
  wakeMemory?(): void;
}) {
  const lockTimeoutMs = options.lockTimeoutMs ?? RECOVERY_LOCK_TIMEOUT_MS;
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new TypeError("Manual Memory recovery lock timeout must be a positive safe integer");
  }
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let processing: Promise<void> | undefined;

  async function processNextPage(requestId?: string): Promise<boolean> {
    let outcome: { wakeMemory: boolean; continueImmediately: boolean } | null;
    try {
      outcome = await options.db().transaction(async tx => {
        // This precedes the run, policy, maintenance and work locks. A blocked
        // page therefore releases every global gate promptly and can be retried.
        await tx.execute(sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`);
        const [row] = await tx.select().from(memoryRecoveryRuns).where(and(
          requestId ? eq(memoryRecoveryRuns.id, requestId) : undefined,
          or(isNull(memoryRecoveryRuns.stenographer), isNull(memoryRecoveryRuns.reflection), isNull(memoryRecoveryRuns.memory)),
        )).orderBy(
          asc(sql`coalesce((${memoryRecoveryRuns.progress}->>'lastServicedAt')::timestamptz, ${memoryRecoveryRuns.observedThrough})`),
          asc(memoryRecoveryRuns.observedThrough), asc(memoryRecoveryRuns.id),
        ).limit(1).for("update", { skipLocked: true });
        if (!row) return null;
        // A maintenance interval after the click defers dispatch. Keep this
        // checkpoint pending so the worker resumes after maintenance or restart.
        const now = new Date();
        if (now < row.observedThrough || !await options.pageAvailable(tx, now)) return null;
        const progress = { ...row.progress };
        // Give each unfinished processor a turn before advancing a long backlog again.
        const [processor] = processors.filter(key => row[key] === null)
          .sort((a, b) => (progress[a]?.pages ?? 0) - (progress[b]?.pages ?? 0));
        if (!processor) return null;
        const prior = progress[processor];
        const modelId = progress.targets?.[processor]?.trim();
        if (!modelId) {
          // Receipts created before model targets were durable carry no proof
          // of what the operator authorized. Never borrow a later server
          // configuration for them; a new click creates a fully pinned run.
          const result = { state: "unavailable" } as const;
          const remainsPending = processors.some(key => key !== processor && row[key] === null);
          if (remainsPending) progress.lastServicedAt = now.toISOString();
          else delete progress.lastServicedAt;
          await tx.update(memoryRecoveryRuns).set({ [processor]: result, progress })
            .where(eq(memoryRecoveryRuns.id, row.id));
          return { wakeMemory: false, continueImmediately: true };
        }
        const deferredScope = and(eq(memoryRecoveryDeferredItems.requestId, row.id),
          eq(memoryRecoveryDeferredItems.processor, processor));
        const [revisit] = prior?.scanComplete ? await tx.select().from(memoryRecoveryDeferredItems)
          .where(and(deferredScope, isNotNull(memoryRecoveryDeferredItems.retryAt)))
          .orderBy(asc(memoryRecoveryDeferredItems.retryAt), asc(memoryRecoveryDeferredItems.candidate)).limit(1) : [];
        const after = revisit ? revisit.after : prior?.after ?? null;
        const pages = (prior?.pages ?? 0) + 1;
        const limit = prior?.isolate ? 1 : options.pageSize;
        const deferredKey = (candidate: string) => and(deferredScope, eq(memoryRecoveryDeferredItems.candidate, candidate));
        let candidate: string | undefined;
        let page: Awaited<ReturnType<Recover>>;
        const moved = new Error("Deferred recovery candidate is no longer eligible");
        const yieldLane = async (isolate: boolean, cursor: string | null, immediate: boolean) => {
          progress[processor] = { ...(prior ?? { state: "assessed", queued: 0, held: 0 }), pages, after: cursor,
            ...(isolate && { isolate: true }) };
          progress.lastServicedAt = now.toISOString();
          await tx.update(memoryRecoveryRuns).set({ progress }).where(eq(memoryRecoveryRuns.id, row.id));
          const otherReady = processors.some(key => key !== processor && row[key] === null && (progress[key]?.pages ?? 0) < pages);
          return { wakeMemory: false, continueImmediately: immediate || otherReady };
        };
        try {
          if (revisit?.retryAt && revisit.retryAt > now) return yieldLane(true, after, false);
          page = prior?.scanComplete && !revisit ? { state: "assessed", queued: 0, held: 0 }
            : await tx.transaction(async savepoint => {
              const assessment = await options.recover[processor]({
                db: savepoint, executor: createPostgresJsCanonicalBridgeExecutor(savepoint),
                requestId: row.id, authorizedBy: row.authorizedBy, now, observedThrough: row.observedThrough, modelId,
                page: { after, limit, onCandidate(cursor) {
                  if (revisit && revisit.candidate !== cursor) throw moved;
                  candidate = cursor;
                } },
              });
              if (assessment.nextCursor !== undefined && (!assessment.nextCursor || assessment.nextCursor === after)) {
                throw new Error("Recovery cursor did not advance");
              }
              return assessment;
            });
          if (revisit && page.state === "assessed") {
            await tx.delete(memoryRecoveryDeferredItems).where(deferredKey(revisit.candidate));
          }
        } catch (error) {
          if (error === moved && revisit) {
            // The exact unit disappeared. A subsequent candidate never inherits its visit.
            await tx.delete(memoryRecoveryDeferredItems).where(deferredKey(revisit.candidate));
            return yieldLane(true, after, true);
          }
          const contended = isRetryableContention(error);
          if (candidate !== undefined && limit > 1) {
            // The failed page rolled back. Re-read it one unit per transaction so the
            // successful prefix commits and its blocked neighbor can be revisited.
            return yieldLane(true, after, true);
          }
          if (candidate !== undefined) {
            const retryAt = contended ? new Date(now.getTime() + options.pollMs) : null;
            await tx.insert(memoryRecoveryDeferredItems).values({
              requestId: row.id, processor, after, candidate, retryAt,
            }).onConflictDoUpdate({ target: [memoryRecoveryDeferredItems.requestId,
              memoryRecoveryDeferredItems.processor, memoryRecoveryDeferredItems.candidate], set: { retryAt } });
            if (contended) return yieldLane(true, revisit ? after : candidate, !revisit);
            options.onError(processor);
            page = { state: "assessed", queued: 0, held: 1, nextCursor: candidate };
          } else if (contended) {
            return yieldLane(prior?.isolate === true, after, false);
          } else {
            options.onError(processor);
            page = { state: "unavailable" };
          }
        }
        let result: MemoryRecoveryLaneResult | null = page;
        if (page.state === "assessed") {
          const assessed = totals(prior, page);
          const scanning = !prior?.scanComplete && page.nextCursor !== undefined;
          const deferred = !scanning && prior?.isolate && (await tx.select({ key: memoryRecoveryDeferredItems.candidate })
            .from(memoryRecoveryDeferredItems).where(and(deferredScope, isNotNull(memoryRecoveryDeferredItems.retryAt))).limit(1)).length > 0;
          if (scanning || deferred) {
            progress[processor] = { ...assessed, after: scanning ? page.nextCursor ?? null : null, pages,
              ...(prior?.isolate && { isolate: true }), ...(!scanning && { scanComplete: true }) };
            result = null;
          } else {
            delete progress[processor];
            result = assessed;
          }
        }
        const remainsPending = result === null
          || processors.some(key => key !== processor && row[key] === null);
        if (remainsPending) progress.lastServicedAt = now.toISOString();
        else delete progress.lastServicedAt;
        await tx.update(memoryRecoveryRuns).set({ [processor]: result, progress }).where(eq(memoryRecoveryRuns.id, row.id));
        const wakeMemory = processor === "memory" && page.state === "assessed" && page.queued > 0;
        return { wakeMemory, continueImmediately: true };
      });
    } catch (error) {
      // Deadlocks and serialization failures can invalidate the whole outer
      // transaction rather than only the lane savepoint. Nothing is committed;
      // leave the durable cursor/grant untouched and retry after normal backoff.
      if (isRetryableContention(error)) return false;
      throw error;
    }
    if (outcome?.wakeMemory) options.wakeMemory?.();
    return outcome?.continueImmediately ?? false;
  }

  function schedule(delay: number) {
    if (!started || processing) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      processing = processNextPage().then(more => more ? 0 : options.pollMs)
        .catch(() => { options.onError("worker"); return options.pollMs; })
        .then(next => { processing = undefined; schedule(next); });
    }, delay);
    timer.unref();
  }

  return {
    processNextPage,
    start() { started = true; schedule(0); },
    async stop() { started = false; clearTimeout(timer); await processing; },
    async latest(includeProgress = false, includeExecution = false): Promise<MemoryRecoveryRun | null> {
      const [row] = await options.db().select().from(memoryRecoveryRuns)
        .orderBy(desc(memoryRecoveryRuns.observedThrough), desc(memoryRecoveryRuns.id)).limit(1);
      if (!row) return null;
      const receipt = report(row, includeProgress);
      if (includeExecution) {
        const admitted = row.reflection ?? row.progress?.reflection;
        if (admitted?.state === "assessed" && admitted.queued > 0) {
          const progress = await reflectionExecution(options.db(), row.id, row.observedThrough, admitted.queued);
          if (progress) receipt.reflectionExecution = progress;
        }
      }
      return receipt;
    },
    async request(input: { requestId: string; authorizedBy: string; now: Date }): Promise<MemoryRecoveryRun> {
      await options.assertAvailable();
      const db = options.db();
      const [existing] = await db.select().from(memoryRecoveryRuns)
        .where(eq(memoryRecoveryRuns.id, input.requestId)).limit(1);
      if (!existing) {
        const targets = await options.resolveTargets(db);
        await db.insert(memoryRecoveryRuns).values({
          id: input.requestId, authorizedBy: input.authorizedBy, observedThrough: input.now,
          progress: { targets },
        }).onConflictDoNothing({ target: memoryRecoveryRuns.id });
      }
      const [row] = await db.select().from(memoryRecoveryRuns).where(eq(memoryRecoveryRuns.id, input.requestId));
      if (!row) throw new Error("Recovery request unavailable");
      // An explicit replay may resume failed pages. Keep the original grant,
      // cutoff and cursor, including when another operator reopens the receipt.
      for (const processor of processors) {
        if (row[processor]?.state !== "unavailable") continue;
        if (!row.progress?.targets?.[processor]?.trim()) continue;
        await db.update(memoryRecoveryRuns).set({ [processor]: null }).where(and(
          eq(memoryRecoveryRuns.id, row.id), eq(memoryRecoveryRuns[processor], { state: "unavailable" }),
        ));
        row[processor] = null;
      }
      schedule(0);
      return report(row);
    },
  };
}
