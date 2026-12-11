import {
  alias, and, asc, eq, exists, gt, inArray, isNull, lt, lte, ne, notExists, or,
  reflectionRecordAuthorityBlocks as block,
  reflectionRecordAuthorityClosure as closure,
  reflectionRecordAuthorityDependencies as exposure,
  reflectionRecordAuthorityProjections as projection,
  reflectionRecordColdProofCells as proof,
  reflectionRecordDependencies as support,
  reflectionRecordPayloadRepresentationHeads as head,
  reflectionRecords as record,
  reflectionRecordSemanticWork as work,
  reflectionRecordSuccessors as successor,
  sql,
} from "@nautilo/db";

import { executeTypedRecordProductQuery as read, recordProductTypedDb as db, type RecordProductPostgresExecutor } from "./product-postgres";
import { orderRequiredInputs } from "./required-input-order";

type Lane = "structural" | "exposure";
type Cursor = { parent: string; input: string };
type Hold = "live_owner" | "future_retry" | "unavailable_source" | "invalid_successor" | "outside_page";
type Job = {
  id: string;
  version: string;
  generation: number;
  processingGeneration: number;
  demanded: boolean;
  required: Set<string>;
  cold: number;
  hold?: Hold;
};
type Batch = {
  jobs: Map<string, Job>;
  cursors: Record<Lane, Cursor | null | undefined>;
  completePrefix: number;
  outsideEdges: number;
};

type Frontier = {
  jobs: Map<string, Job>;
  ready: Set<string>;
  dependents: Map<string, Set<string>>;
};

const consumer = alias(work, "proof_consumer");
const consumingRecord = alias(record, "proof_consumer_record");
const replacement = alias(record, "proof_successor");

function hasDemand(lane: Lane) {
  const parent = lane === "structural" ? support.parentRecordId : exposure.recordId;
  const input = lane === "structural" ? support.childRecordId : exposure.dependencyRecordId;
  return exists(db.select({ id: parent }).from(lane === "structural" ? support : exposure)
    .innerJoin(consumer, eq(consumer.recordId, parent))
    .innerJoin(consumingRecord, eq(consumingRecord.recordId, parent))
    .where(and(eq(input, work.recordId), eq(consumingRecord.lifecycle, "current"),
      eq(consumingRecord.disposition, "available"), gt(consumer.generation, consumer.completedGeneration),
      inArray(consumer.state, ["due", "checkpointed"]),
      or(eq(consumer.waitingReason, "authority"), eq(consumer.stage, "authority_projection")))));
}

async function readJobs(tx: RecordProductPostgresExecutor, now: Date, after: string | undefined,
  maximumStage: number, attempts: number, page: number) {
  const demanded = or(hasDemand("structural"), hasDemand("exposure"));
  return read(tx, db.select({
    record_id: work.recordId,
    generation: work.generation,
    processing_generation: record.processingGeneration,
    work_version: sql<string>`${work}.xmin::text`.as("work_version"),
    proof_demand: sql<boolean>`${demanded}`.as("proof_demand"),
  }).from(work).innerJoin(record, eq(record.recordId, work.recordId))
    .where(and(
      after === undefined ? undefined : gt(work.recordId, after),
      eq(record.lifecycle, "current"), eq(record.disposition, "available"),
      inArray(work.state, ["due", "checkpointed"]), lte(work.nextAttemptAt, now),
      lt(work.attemptCount, attempts), gt(work.generation, work.completedGeneration),
      or(isNull(work.waitingProofGeneration), eq(work.waitingProofGeneration, work.generation)),
      or(and(eq(work.stage, "authority_projection"), or(isNull(work.waitingReason), eq(work.waitingReason, "authority"))),
        and(eq(work.waitingReason, "authority"), eq(work.changeReason, "dependency_lost"))),
      sql`case ${work.stage} when 'authority_projection' then 0 when 'search_projection' then 1
        when 'organization' then 2 else 3 end <= ${maximumStage}`,
      notExists(db.select({ id: head.recordId }).from(head)
        .where(and(eq(head.recordId, work.recordId), eq(head.representation, "protected")))),
      notExists(db.select({ id: block.recordId }).from(block).where(eq(block.recordId, work.recordId))),
      notExists(db.select({ id: projection.recordId }).from(projection)
        .where(and(eq(projection.recordId, work.recordId), eq(projection.current, true)))),
    )).orderBy(asc(work.recordId)).limit(page));
}

function hasBlockedLeaf() {
  return exists(db.select({ id: closure.recordId }).from(closure)
    .innerJoin(block, eq(block.terminalLeafHandle, closure.terminalLeafHandle))
    .where(and(eq(closure.recordId, projection.recordId),
      eq(closure.closureGeneration, projection.projectionGeneration))));
}

// Neither index contains the observed generation, historical scope, exact
// alternatives or authenticated payload. These are scheduling facts only.
// Existence in one lane cannot stand in for an observation in the other.
async function readInputs(tx: RecordProductPostgresExecutor, now: Date, ids: string[],
  lane: Lane, after: Cursor | undefined, page: number) {
  const structural = lane === "structural";
  const parentId = structural ? support.parentRecordId : exposure.recordId;
  const inputId = structural ? support.childRecordId : exposure.dependencyRecordId;
  // Apply the keyset limit *before* joins. A fully projected high-degree node
  // must not force an unbounded number of projection or lifecycle probes.
  const adjacency = db.select({
    parent: sql<string>`${parentId}`.as("parent"),
    input: sql<string>`${inputId}`.as("input"),
  }).from(structural ? support : exposure)
    .where(and(inArray(parentId, ids),
      after === undefined ? undefined : sql`(${parentId}, ${inputId}) > (${after.parent}, ${after.input})`))
    .orderBy(asc(parentId), asc(inputId)).limit(page + 1).as("proof_edges");
  const { parent, input } = adjacency;
  const retired = inArray(record.lifecycle, ["superseded", "resolved"]);
  const target = structural
    ? sql<string>`case when ${retired} then ${successor.successorRecordId} else ${input} end`
    : sql<string>`${input}`;
  const badSuccessor = and(retired, or(isNull(successor.successorRecordId),
    and(eq(record.lifecycle, "superseded"), ne(successor.relation, "supersedes")),
    and(eq(record.lifecycle, "resolved"), ne(successor.relation, "resolves"))));
  const unavailable = or(isNull(record.recordId), ne(record.disposition, "available"),
    sql`${record.lifecycle} not in ('current','resolved','superseded')`,
    structural ? and(retired, or(isNull(replacement.recordId), ne(replacement.lifecycle, "current"),
      ne(replacement.disposition, "available"))) : undefined,
    exists(db.select({ id: block.recordId }).from(block).where(eq(block.recordId, target))), hasBlockedLeaf());
  return read(tx, db.select({
    parent: sql<string>`${parent}`.as("parent"),
    input: sql<string>`${input}`.as("input"),
    target: target.as("target"),
    reason: sql<Hold | "cold" | "job" | "projected">`case
      when ${badSuccessor} then 'invalid_successor'
      when ${unavailable} then 'unavailable_source'
      when ${projection.processingState} = 'current'
        and public.reflection_authority_is_fresh(${projection.recordId}, ${projection.projectionGeneration}) then 'projected'
      when ${record.lifecycle} <> 'current' and ${!structural} then 'cold'
      when ${work.state} = 'claimed' and ${work.leaseExpiresAt} > ${now} then 'live_owner'
      when ${work.nextAttemptAt} > ${now} or ${work.recoverAfter} > ${now} then 'future_retry'
      when ${work.generation} > ${work.completedGeneration} then 'job'
      else 'cold' end`.as("reason"),
  }).from(adjacency)
    .leftJoin(record, eq(record.recordId, input))
    .leftJoin(successor, eq(successor.predecessorRecordId, input))
    .leftJoin(replacement, eq(replacement.recordId, successor.successorRecordId))
    .leftJoin(projection, and(eq(projection.recordId, target), eq(projection.current, true)))
    .leftJoin(work, eq(work.recordId, target))
    .orderBy(asc(parent), asc(input)));
}

// Only committed, current projections can advance the in-memory queue. This
// never marks semantic work complete or supplies authority to the consumer.
async function installedInputs(tx: RecordProductPostgresExecutor, ids: string[]) {
  return read(tx, db.select({ record_id: projection.recordId }).from(projection)
    .innerJoin(record, eq(record.recordId, projection.recordId))
    .where(and(inArray(projection.recordId, ids), eq(projection.current, true),
      eq(projection.processingState, "current"), eq(record.lifecycle, "current"), eq(record.disposition, "available"),
      notExists(db.select({ id: block.recordId }).from(block).where(eq(block.recordId, projection.recordId))),
      sql`not ${hasBlockedLeaf()}`,
      sql`public.reflection_authority_is_fresh(${projection.recordId}, ${projection.projectionGeneration})`)));
}

function hints(jobs: Map<string, Job>, ready: Iterable<string>) {
  return [...ready].map(id => jobs.get(id)!)
    .filter(job => job.demanded || job.cold > 0)
    .map(job => ({ id: job.id, generation: job.generation, version: job.version, cold: job.cold }));
}

// A scheduling cycle is not proof of a corrupt payload. Park only the exact
// observed work, without consuming attempts or replacing a shared proof wait.
// The two non-hex targets cannot match an HMAC owner key. When the timer fires
// they prevent another park until claimNext clears them for a real validation.
async function parkCycleWaiters(tx: RecordProductPostgresExecutor, jobs: Map<string, Job>,
  cycles: Set<string>, waiting: Set<string>, now: Date, retryAt: Date, page: number) {
  // A sparse component can outgrow one work page. Use one array binding
  // instead of expanding a sweep's worth of IDs into protocol parameters.
  const selected = (ids: string[]) => ids.length > page
    ? sql`${work.recordId} = ANY(${sql.param(ids)}::text[])` : inArray(work.recordId, ids);
  const candidates = [...cycles, ...waiting];
  const locked = await read(tx, db.select({
    record_id: work.recordId, generation: work.generation, processing_generation: record.processingGeneration,
    work_version: sql<string>`${work}.xmin::text`.as("work_version"),
  }).from(work).innerJoin(record, eq(record.recordId, work.recordId))
    .where(and(selected(candidates), inArray(work.state, ["due", "checkpointed"]),
      lte(work.nextAttemptAt, now), isNull(work.waitingProofTarget),
      isNull(work.manualRecoveryId), isNull(work.narrowedOrganizerQuestion),
      eq(record.lifecycle, "current"), eq(record.disposition, "available"),
      notExists(db.select({ id: proof.rootRecordId }).from(proof).where(and(
        eq(proof.rootRecordId, work.recordId), eq(proof.generation, work.generation),
        eq(proof.kind, "state"), eq(proof.cellKey, "manifest"), gt(proof.expiresAt, now)))),
      notExists(db.select({ id: projection.recordId }).from(projection)
        .where(and(eq(projection.recordId, work.recordId), eq(projection.current, true)))),
      notExists(db.select({ id: head.recordId }).from(head)
        .where(and(eq(head.recordId, work.recordId), eq(head.representation, "protected")))),
    )).orderBy(asc(work.recordId)).for("update", { of: work, skipLocked: true }));
  // An edge page can span transactions. Dropping a changed or locked member
  // must release its dependents too, without disturbing independent cycles.
  const current = new Map<string, Set<string>>();
  for (const row of locked) {
    const job = jobs.get(row.record_id)!;
    if (job.generation === row.generation && job.version === row.work_version
      && job.processingGeneration === row.processing_generation) current.set(job.id, job.required);
  }
  const residual = orderRequiredInputs(current);
  if (!residual.cycles.size) return;
  await read(tx, db.update(work).set({
    waitingReason: "authority", waitingProofGeneration: work.generation,
    waitingProofTarget: sql`case when ${selected([...residual.cycles])}
      then 'cycle_member' else 'waiting_on_cycle' end`,
    nextAttemptAt: retryAt, updatedAt: sql`greatest(${work.updatedAt}, ${now})`,
  }).where(selected([...residual.cycles, ...residual.waitingOnCycle])));
}

/**
 * Hints and releases are local to one page. Keep only unresolved topology
 * across keysets, never permission or readiness. Each advance reads at
 * most one page per indexed relation. Never treat an unfinished page as a leaf.
 */
export class PostgresProofSchedule {
  #after: string | undefined;
  #batch: Batch | undefined;
  #advancing = false;
  readonly #residual = new Map<string, Job>();
  readonly #targets = new Map<string, number>();
  #weight = 0;
  #skip = 0;
  #position = 0;
  #overflow: number | undefined;
  #scope: string | undefined;

  #finishSweep() {
    // When a sweep fills the budget, start retaining at the first job
    // that did not fit next time. Still visit every page for normal work.
    this.#skip = this.#overflow ?? 0;
    this.#overflow = undefined;
    this.#position = this.#weight = 0;
    this.#residual.clear();
    this.#targets.clear();
  }

  #frontier: Frontier | undefined;
  readonly #counts = {
    plans: 0, jobs: 0, edges: 0, pages: 0, released: 0, coldInputs: 0,
    liveOwners: 0, futureRetries: 0, unavailableSources: 0, invalidSuccessors: 0,
    outsidePage: 0, cycleMembers: 0, waitingOnCycle: 0, planningMilliseconds: 0,
  };

  diagnostics() {
    return { ...this.#counts } as const;
  }

  async #releaseInstalled(tx: RecordProductPostgresExecutor, frontier: Frontier) {
    const { jobs, ready, dependents } = frontier;
    const installed = await installedInputs(tx, [...ready]);
    this.#counts.pages++;
    // No progress can mean an expired claim, an invalidated projection or an
    // unrelated lease. Rotate to the next keyset instead of pinning this page.
    if (!installed.length) return [];
    for (const { record_id: id } of installed) {
      if (!ready.delete(id)) continue;
      for (const parent of dependents.get(id) ?? []) {
        const job = jobs.get(parent)!;
        if (job.required.delete(id) && !job.required.size) {
          job.demanded = true;
          ready.add(parent);
          this.#counts.released++;
        }
      }
    }
    return hints(jobs, ready);
  }

  async advance(tx: RecordProductPostgresExecutor, now: Date, maximumStage: number, attempts: number, page: number, retryAt?: Date) {
    // Concurrent claimers can always use FIFO. They must not advance the same
    // keyset twice or see a partially updated graph.
    if (this.#advancing) return [];
    this.#advancing = true;
    const started = performance.now();
    try {
      const scope = JSON.stringify([maximumStage, attempts, page]);
      if (scope !== this.#scope) {
        this.#scope = scope;
        this.#batch = this.#frontier = this.#after = undefined;
        this.#finishSweep();
        this.#skip = 0;
      }
      if (this.#frontier) {
        const updated = await this.#releaseInstalled(tx, this.#frontier);
        if (updated.length) return updated;
        this.#frontier = undefined;
      }
      if (!this.#batch) {
        const rows = await readJobs(tx, now, this.#after, maximumStage, attempts, page);
        this.#counts.pages++;
        this.#after = rows.length === page ? rows.at(-1)!.record_id : undefined;
        if (!rows.length) {
          this.#finishSweep();
          return [];
        }
        this.#counts.plans++;
        this.#counts.jobs += rows.length;
        this.#batch = {
          completePrefix: 0, outsideEdges: 0,
          jobs: new Map(rows.map(row => [row.record_id, {
            id: row.record_id, generation: row.generation, version: row.work_version,
            processingGeneration: row.processing_generation, demanded: row.proof_demand, required: new Set<string>(), cold: 0,
          }])),
          cursors: { structural: undefined, exposure: undefined },
        };
      }
      const { jobs, cursors } = this.#batch;
      const ids = [...jobs.keys()];
      for (const lane of ["structural", "exposure"] as const) {
        const cursor = cursors[lane];
        if (cursor === null) continue;
        const rows = await readInputs(tx, now, ids, lane, cursor, page);
        this.#counts.pages++;
        this.#counts.edges += Math.min(page, rows.length);
        for (const edge of rows.slice(0, page)) {
          if (edge.reason === "projected") continue;
          const job = jobs.get(edge.parent)!;
          if (edge.reason === "cold") {
            job.cold++;
            this.#counts.coldInputs++;
          } else if (edge.reason !== "job") job.hold = edge.reason;
          else if (!job.required.has(edge.target)) {
            if (jobs.has(edge.target) || this.#batch.outsideEdges < page * page) {
              if (!jobs.has(edge.target)) this.#batch.outsideEdges++;
              job.required.add(edge.target);
            } else job.hold ??= "outside_page";
          }
        }
        cursors[lane] = rows.length > page ? rows[page - 1]! : null;
      }
      // The page order is PostgreSQL's collation, so use the row positions,
      // never JavaScript lexical comparisons, to determine complete prefixes.
      const end = Math.min(...Object.values(cursors).map(cursor =>
        cursor == null ? ids.length : ids.indexOf(cursor.parent)));
      if (end !== ids.length) {
        const finished = ids.slice(this.#batch.completePrefix, end);
        this.#batch.completePrefix = end;
        return hints(jobs, finished.filter(id => !jobs.get(id)!.hold && !jobs.get(id)!.required.size));
      }
      this.#batch = undefined;
      const inputs = new Map<string, Set<string>>();
      for (const job of jobs.values()) {
        switch (job.hold) {
          case "live_owner": this.#counts.liveOwners++; break;
          case "future_retry": this.#counts.futureRetries++; break;
          case "unavailable_source": this.#counts.unavailableSources++; break;
          case "invalid_successor": this.#counts.invalidSuccessors++; break;
          case "outside_page": this.#counts.outsidePage++; break;
          default:
            if ([...job.required].some(id => !jobs.has(id))) this.#counts.outsidePage++;
            inputs.set(job.id, job.required);
        }
      }
      const local = orderRequiredInputs(inputs);
      const { waves, dependents } = local;
      // Only the missing-input residual can participate in a cycle on
      // another page. Keep its edges intact: observing a job elsewhere
      // never makes its parent ready. Revalidate all members under lock.
      // An unrelated page cannot close any earlier path. Avoid copying
      // or traversing the entire residual for each intervening page.
      const connected = ids.some(id => this.#targets.has(id));
      const candidates = connected ? new Map(this.#residual) : jobs;
      if (connected) for (const id of inputs.keys()) candidates.set(id, jobs.get(id)!);
      const { cycles, waitingOnCycle } = connected
        ? orderRequiredInputs(new Map([...candidates].map(([id, job]) => [id, job.required])))
        : local;
      this.#counts.cycleMembers += cycles.size;
      this.#counts.waitingOnCycle += waitingOnCycle.size;
      if (cycles.size && retryAt) await parkCycleWaiters(tx, candidates, cycles, waitingOnCycle, now, retryAt, page);
      for (const id of [...cycles, ...waitingOnCycle]) {
        const previous = this.#residual.get(id);
        if (previous) {
          this.#weight -= 1 + previous.required.size;
          this.#residual.delete(id);
          for (const target of previous.required) {
            const count = this.#targets.get(target)!;
            if (count === 1) this.#targets.delete(target);
            else this.#targets.set(target, count - 1);
          }
        }
      }
      // Two indexed lanes can already contribute a dense page each.
      // Charge one slot per job and per unique edge, so sparse chains can
      // span many unrelated work pages without retaining those pages.
      const capacity = 2 * page * page;
      for (const id of local.waitingOnMissing) {
        if (cycles.has(id) || waitingOnCycle.has(id)) continue;
        const position = this.#position++;
        if (position < this.#skip) continue;
        const job = jobs.get(id)!;
        const weight = 1 + job.required.size;
        if (this.#weight + weight > capacity) {
          this.#overflow ??= position;
          continue;
        }
        this.#weight += weight;
        this.#residual.set(id, { ...job, required: new Set(job.required) });
        for (const target of job.required) this.#targets.set(target, (this.#targets.get(target) ?? 0) + 1);
      }
      if (this.#after === undefined) this.#finishSweep();
      const ready = new Set(waves[0]);
      if (ready.size && waves.length > 1) this.#frontier = { jobs, ready, dependents };
      // A cold no-job input can only advance under its admitted consumer.
      // Prefer fully projected inputs, then the smallest such proof frontier.
      return hints(jobs, ready);
    } catch (error) {
      this.#finishSweep();
      this.#after = undefined;
      this.#batch = undefined;
      this.#frontier = undefined;
      throw error;
    } finally {
      this.#counts.planningMilliseconds += performance.now() - started;
      this.#advancing = false;
    }
  }
}
