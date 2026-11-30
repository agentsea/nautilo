import { checkpointSaverForConversationExecution } from "../conversation/conversation-execution-services";
import { and, asc, eq, gt, inArray, isNull, lt, memoryReviewTurns, ne, notInArray, type DirectDatabase } from "@nautilo/db";

/** Only a matching interrupt proves a paused turn; callers fence active execution. */
export function recoveredMemoryReviewTurnState(
  turnId: string,
  tuple: unknown,
): "awaiting" | "interrupted" | "pending" {
  if (!tuple || typeof tuple !== "object") return "pending";
  const checkpoint = "checkpoint" in tuple ? tuple.checkpoint : undefined;
  if (!checkpoint || typeof checkpoint !== "object") return "pending";
  const values = "channel_values" in checkpoint ? checkpoint.channel_values : undefined;
  if (!values || typeof values !== "object" || !("turnId" in values) || values.turnId !== turnId) return "pending";
  const writes = "pendingWrites" in tuple ? tuple.pendingWrites : undefined;
  return Array.isArray(writes) && writes.some((write: unknown) =>
    Array.isArray(write) && write[1] === "__interrupt__"
      && (!Array.isArray(write[2]) || write[2].length > 0))
    ? "awaiting" : "interrupted";
}

export interface MemoryReviewCheckpointReconciliationRow {
  readonly id: string;
  readonly checkpointThreadId: string;
  readonly turnId: string;
  readonly updatedAt: Date;
}

/** Reconcile one already-selected row without widening the caller's bounded scan. */
export async function reconcileMemoryReviewTurnCheckpoint(options: {
  db: DirectDatabase;
  row: MemoryReviewCheckpointReconciliationRow;
  isTurnActive(turnId: string): boolean;
  isTurnTerminal?(turnId: string): Promise<boolean>;
  checkAvailable?(): Promise<boolean>;
  readCheckpoint(threadId: string): Promise<unknown>;
  now?: Date;
}): Promise<"active" | "changed" | "unchanged"> {
  const { row } = options;
  if (options.isTurnActive(row.turnId)) return "active";
  if (options.checkAvailable && !(await options.checkAvailable())) return "unchanged";
  // Read failure leaves durable pending state unchanged for honest recovery.
  const tuple = await options.readCheckpoint(row.checkpointThreadId);
  if (options.isTurnActive(row.turnId)) return "active";
  const recovered = recoveredMemoryReviewTurnState(row.turnId, tuple);
  if (recovered === "pending") return "unchanged";
  if (recovered === "interrupted" && options.isTurnTerminal
    && !(await options.isTurnTerminal(row.turnId))) return "unchanged";
  if (options.checkAvailable && !(await options.checkAvailable())) return "unchanged";
  if (options.isTurnActive(row.turnId)) return "active";
  const updated = await options.db.update(memoryReviewTurns).set({
    state: recovered,
    updatedAt: options.now ?? new Date(),
  }).where(and(
    eq(memoryReviewTurns.id, row.id),
    inArray(memoryReviewTurns.state, ["pending", "awaiting"]),
    isNull(memoryReviewTurns.receiptId),
    eq(memoryReviewTurns.updatedAt, row.updatedAt),
    ne(memoryReviewTurns.state, recovered),
  )).returning({ id: memoryReviewTurns.id });
  return updated.length === 1 ? "changed" : "unchanged";
}

/**
 * Run at startup after opening the canonical ordinary
 * availability gate. A checkpoint load is confidential and never precedes it.
 * The caller owns page policy and the existing checkpoint saver lifetime.
 */
export async function recoverMemoryReviewTurnsAtStartup(options: {
  db: DirectDatabase;
  pageSize: number;
  bootCutoff: Date;
  isTurnActive(turnId: string): boolean;
  isTurnTerminal(turnId: string): Promise<boolean>;
  checkAvailable(): Promise<boolean>;
  readCheckpoint(threadId: string): Promise<unknown>;
}): Promise<{ recovered: number; unavailable: boolean }> {
  let cursor: string | undefined;
  let recovered = 0;
  for (;;) {
    if (!(await options.checkAvailable())) return { recovered, unavailable: true };
    const rows = await options.db.select({
      id: memoryReviewTurns.id,
      checkpointThreadId: memoryReviewTurns.checkpointThreadId,
      turnId: memoryReviewTurns.turnId,
      updatedAt: memoryReviewTurns.updatedAt,
    }).from(memoryReviewTurns).where(and(
      inArray(memoryReviewTurns.state, ["pending", "awaiting"]),
      isNull(memoryReviewTurns.receiptId),
      lt(memoryReviewTurns.updatedAt, options.bootCutoff),
      ...(cursor === undefined ? [] : [gt(memoryReviewTurns.id, cursor)]),
    )).orderBy(asc(memoryReviewTurns.id)).limit(options.pageSize);
    if (!rows.length) return { recovered, unavailable: false };
    for (const row of rows) {
      if (!(await options.checkAvailable())) return { recovered, unavailable: true };
      cursor = row.id;
      const result = await reconcileMemoryReviewTurnCheckpoint({
        db: options.db,
        row,
        isTurnActive: turnId => options.isTurnActive(turnId),
        isTurnTerminal: turnId => options.isTurnTerminal(turnId),
        checkAvailable: () => options.checkAvailable(),
        readCheckpoint: threadId => options.readCheckpoint(threadId),
      });
      if (result === "changed") recovered++;
    }
  }
}

/** Uses the existing shared checkpoint saver and its registered pool lifetime. */
export async function readOrdinaryMemoryReviewCheckpoint(threadId: string): Promise<unknown> {
  return checkpointSaverForConversationExecution(undefined).getTuple({ configurable: { thread_id: threadId } });
}

/**
 * Ordinary reconciliation is an independently scheduled opportunity. One
 * unreadable or slow checkpoint keeps only its own row in flight; it never
 * gates Memory review availability or another checkpoint read.
 */
export class MemoryReviewCheckpointReconciler {
  private scanning: Promise<void> | null = null;
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Stable keyset continuation lets every eligible row receive a visit, including after an unchanged checkpoint. */
  private afterId: string | undefined;
  private stopped = false;

  constructor(private readonly options: {
    db: DirectDatabase;
    pageSize: number;
    isTurnActive(turnId: string): boolean;
    checkAvailable(): Promise<boolean>;
    isTurnTerminal(turnId: string): Promise<boolean>;
    readCheckpoint(threadId: string): Promise<unknown>;
    onError?(error: unknown): void;
  }) {}

  inFlightCount(): number { return this.inFlight.size; }

  async wake(): Promise<void> {
    if (this.stopped) return;
    if (this.scanning) return this.scanning;
    const scan = this.scanOnce().finally(() => {
      if (this.scanning === scan) this.scanning = null;
    });
    this.scanning = scan;
    return scan;
  }

  private async scanOnce(): Promise<void> {
    if (!(await this.options.checkAvailable())) return;
    const available = Math.max(0, this.options.pageSize - this.inFlight.size);
    if (available === 0) return;
    const excluded = [...this.inFlight.keys()];
    const rows = await this.options.db.select({
      id: memoryReviewTurns.id,
      checkpointThreadId: memoryReviewTurns.checkpointThreadId,
      turnId: memoryReviewTurns.turnId,
      updatedAt: memoryReviewTurns.updatedAt,
    }).from(memoryReviewTurns).where(and(
      inArray(memoryReviewTurns.state, ["pending", "awaiting"]),
      isNull(memoryReviewTurns.receiptId),
      ...(excluded.length === 0 ? [] : [notInArray(memoryReviewTurns.id, excluded)]),
      ...(this.afterId ? [gt(memoryReviewTurns.id, this.afterId)] : []),
    )).orderBy(asc(memoryReviewTurns.id)).limit(available);
    this.afterId = rows.length === available ? rows.at(-1)?.id : undefined;
    for (const row of rows) {
      if (this.inFlight.has(row.id)) continue;
      if (this.options.isTurnActive(row.turnId)) {
        continue;
      }
      const run = reconcileMemoryReviewTurnCheckpoint({
        db: this.options.db,
        row,
        isTurnActive: turnId => this.options.isTurnActive(turnId),
        isTurnTerminal: turnId => this.options.isTurnTerminal(turnId),
        checkAvailable: () => this.options.checkAvailable(),
        readCheckpoint: threadId => this.options.readCheckpoint(threadId),
      }).then(() => undefined, (error: unknown) => {
        try { this.options.onError?.(error); } catch { /* diagnostics are isolated */ }
      }).finally(() => {
        if (this.inFlight.get(row.id) === run) this.inFlight.delete(row.id);
      });
      this.inFlight.set(row.id, run);
    }
  }

  stop(): void { this.stopped = true; }
}
