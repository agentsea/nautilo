import { sql } from "drizzle-orm";
import { index, jsonb, primaryKey, text, pgPolicy, pgRole, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import type { MemoryRecoveryLaneResult } from "@nautilo/types";

type Lane = "stenographer" | "reflection" | "memory";
type PageReceipt = Extract<MemoryRecoveryLaneResult, { state: "assessed" }> & { after: string | null; pages: number; isolate?: boolean; scanComplete?: boolean };
type RecoveryProgress = Partial<Record<Lane, PageReceipt>> & {
  /** Exact service-funded model selection authorized by the operator click. */
  targets?: Partial<Record<Lane, string>>;
  lastServicedAt?: string;
};

/** Each operator click authorizes one snapshot of existing failures. */
export const memoryRecoveryRuns = pgTable("memory_recovery_runs", {
  id: uuid("id").primaryKey(),
  authorizedBy: uuid("authorized_by").notNull(),
  observedThrough: timestamp("observed_through", { withTimezone: true }).notNull(),
  progress: jsonb("progress").$type<RecoveryProgress>(),
  stenographer: jsonb("stenographer").$type<MemoryRecoveryLaneResult>(),
  reflection: jsonb("reflection").$type<MemoryRecoveryLaneResult>(),
  memory: jsonb("memory").$type<MemoryRecoveryLaneResult>(),
}, table => [
  index("memory_recovery_runs_latest").on(table.observedThrough),
  index("memory_recovery_runs_pending").on(table.observedThrough, table.id)
    .where(sql`${table.stenographer} IS NULL OR ${table.reflection} IS NULL OR ${table.memory} IS NULL`),
  pgPolicy("memory_recovery_runs_product", {
    for: "all", to: pgRole("nautilo").existing(), using: sql`true`, withCheck: sql`true`,
  }),
]).enableRLS();

/** A skipped item belongs to one click and is retried only against that click's original cutoff. */
export const memoryRecoveryDeferredItems = pgTable("memory_recovery_deferred_items", {
  requestId: uuid("request_id").notNull().references(() => memoryRecoveryRuns.id, { onDelete: "cascade" }),
  processor: text("processor").$type<Lane>().notNull(),
  candidate: text("candidate").notNull(),
  after: text("after"),
  /** Null marks an item whose assessment failed and needs a new request. */
  retryAt: timestamp("retry_at", { withTimezone: true }),
}, table => [
  primaryKey({ columns: [table.requestId, table.processor, table.candidate] }),
  index("memory_recovery_deferred_due").on(table.requestId, table.processor, table.retryAt),
  pgPolicy("memory_recovery_deferred_product", {
    for: "all", to: pgRole("nautilo").existing(), using: sql`true`, withCheck: sql`true`,
  }),
]).enableRLS();
