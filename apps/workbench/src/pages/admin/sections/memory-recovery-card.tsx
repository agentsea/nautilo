import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { MemoryAdminStatus, MemoryRecoveryLaneResult, MemoryRecoveryRun, ReflectionAdminStatus, StenographerAdminStatus } from "@nautilo/types";
import { apiClient } from "../../../lib/api";
import { useCan } from "../../../hooks/use-can";
import { useAuth } from "../../../hooks/use-auth";

const buttonClass = "rounded-md border border-border bg-background-element px-2.5 py-1 text-xs font-medium text-foreground hover:bg-background-panel disabled:opacity-50";
const MEMORY_RECOVERY_POLL_MS = 10_000;
const TRANSIENT_REFRESH_RETRY_LIMIT = 3;
const STENOGRAPHER_HELD_STABLE_POLL_LIMIT = 3;
type RecoveryState = "catching_up" | "waiting" | "healthy" | "paused" | "needs_attention";
type RecoverySummary = { state: RecoveryState; detail: string; recovery?: string; counts?: string };
type HeldStenographerObservation = { signature: string; stablePolls: number };

function stateLabel(state: RecoveryState): string {
  switch (state) {
    case "catching_up": return "Catching up";
    case "waiting": return "Waiting";
    case "healthy": return "Healthy";
    case "paused": return "Paused";
    case "needs_attention": return "Needs attention";
  }
}

function stateClass(state: RecoveryState): string {
  switch (state) {
    case "healthy": return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
    case "catching_up":
    case "waiting": return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400";
    case "needs_attention": return "border-error/40 bg-error/10 text-error";
    case "paused": return "border-border bg-background-element text-foreground-muted";
  }
}

function stenographerActiveWork(status: StenographerAdminStatus): number {
  return status.current.processingRooms + status.current.retryingRooms + status.current.dueRooms
    + status.current.rebuildingRooms + status.current.historicalPendingRooms + status.compaction.awaitingRooms
    + status.compaction.processingRooms + status.compaction.retryingRooms;
}

function stenographerHasUnknownOutcome(status: StenographerAdminStatus): boolean {
  return status.unresolvedProviderOutcomes === undefined
    ? status.recentFailures.some(({ errorCode }) => errorCode === "provider_outcome_unknown")
    : status.unresolvedProviderOutcomes > 0;
}

function stenographerHasHeldRecovery(status: StenographerAdminStatus): boolean {
  return stenographerHasUnknownOutcome(status) || (status.changedInputHolds ?? 0) > 0;
}

function observeStenographerActiveWork(
  status: StenographerAdminStatus,
  previous: HeldStenographerObservation | null,
): { active: boolean; observation: HeldStenographerObservation | null } {
  const leasedOrRunnable = status.current.processingRooms + status.current.retryingRooms
    + status.compaction.processingRooms + status.compaction.retryingRooms;
  if (leasedOrRunnable > 0) return { active: true, observation: null };

  const potentiallyHeld = status.current.dueRooms + status.current.rebuildingRooms
    + status.current.historicalPendingRooms + status.compaction.awaitingRooms;
  if (potentiallyHeld === 0) return { active: false, observation: null };
  if (!stenographerHasHeldRecovery(status)) return { active: true, observation: null };

  const signature = [
    status.current.eligibleRooms,
    status.current.caughtUpRooms,
    status.current.dueRooms,
    status.current.rebuildingRooms,
    status.current.historicalPendingRooms,
    status.current.historicalCompletedRooms,
    status.compaction.awaitingRooms,
    status.compaction.lastCompletedAt,
    status.unresolvedProviderOutcomes ?? "legacy",
    status.changedInputHolds ?? "legacy",
  ].join(":");
  const observation = {
    signature,
    stablePolls: previous?.signature === signature ? previous.stablePolls + 1 : 0,
  };
  return {
    active: observation.stablePolls < STENOGRAPHER_HELD_STABLE_POLL_LIMIT,
    observation,
  };
}

function reflectionActiveWork(status: ReflectionAdminStatus): number {
  if (status.scheduler.state === "disabled" || status.scheduler.state === "pressure_paused") {
    return 0;
  }
  const scheduledDeferred = status.scheduler.state === "running"
    || status.scheduler.nextEligiblePollAt !== null
    ? status.current.deferred
    : 0;
  return status.current.claimed
    + Math.max(0, status.current.due + status.current.checkpointed - (status.current.disabledOwnerHolds ?? 0))
    + Math.max(0, status.projections.pending - (status.projections.pendingDisabledOwner ?? 0))
    + status.current.recoveryEligible + scheduledDeferred;
}

function memoryActiveWork(status: MemoryAdminStatus): number {
  const queuedWorkCanRun = status.enabled && status.model.available && status.encryption.available;
  return status.current.processing + (queuedWorkCanRun
    ? status.current.due + status.current.retrying + status.followUpPending
    : 0);
}

export function summarizeStenographer(status: StenographerAdminStatus): RecoverySummary {
  const held = status.disabledSourceOwnerRooms ?? 0;
  const counts = held > 0
    ? `${held.toLocaleString()} ${held === 1 ? "Room is" : "Rooms are"} waiting for a disabled source owner. Journal extraction resumes when source access is restored.`
    : undefined;
  const staleAuthorizedSourceRooms = status.staleAuthorizedSourceRooms ?? 0;
  if (staleAuthorizedSourceRooms > 0) {
    return {
      state: "needs_attention", ...(counts ? { counts } : {}),
      detail: `${staleAuthorizedSourceRooms.toLocaleString()} ${staleAuthorizedSourceRooms === 1 ? "Room needs" : "Rooms need"} a fresh Journal compaction check. The inputs or funding evidence changed. Use Recover all memory to authorize eligible inputs.`,
    };
  }
  const unknownOutcome = stenographerHasUnknownOutcome(status);
  const changedInputs = status.changedInputHolds ?? 0;
  if (changedInputs > 0) return { state: "needs_attention", ...(counts ? { counts } : {}), detail: `${changedInputs.toLocaleString()} ${changedInputs === 1 ? "Journal batch has" : "Journal batches have"} changed model inputs. Use Recover all memory to authorize eligible current inputs.` };
  if (unknownOutcome) return { state: "needs_attention", ...(counts ? { counts } : {}), detail: "A journal batch is held because the provider outcome is unknown." };
  if (status.health === "degraded" || status.current.staleLeases > 0 || status.compaction.staleLeases > 0) {
    return { state: "needs_attention", ...(counts ? { counts } : {}), detail: "Recovery has unresolved failures or stale work. Stenographer details show the blocking stage and reason." };
  }
  const active = stenographerActiveWork(status);
  if (active > 0) return { state: "catching_up", ...(counts ? { counts } : {}), detail: "Journal or compaction work is queued, retrying, or processing automatically." };
  if (counts) return { state: "waiting", detail: counts };
  if (status.current.eligibleRooms === 0 || status.current.accumulatingRooms > 0) {
    return { state: "waiting", detail: "Healthy and waiting for enough eligible conversation to process." };
  }
  return { state: "healthy", detail: "Eligible Room journals are caught up." };
}

export function summarizeReflection(status: ReflectionAdminStatus): RecoverySummary {
  const summary = reflectionHealth(status);
  const held = status.unresolvedProviderOutcomes;
  const result: RecoverySummary = status.providerSucceededResultMissing !== undefined ? summary : {
    ...summary,
    ...(held && { state: "needs_attention", detail: `${held.toLocaleString()} Reflection ${held === 1 ? "job is" : "jobs are"} held pending provider reconciliation.` }),
    recovery: "Detailed recovery evidence is unavailable.",
  };
  const reasons = status.assessmentReasons;
  if (reasons) {
    const count = (n: number) => (reasons.limited ? "at least " : "") + n.toLocaleString();
    const evidence = [
      reasons.disabledSourceOwner && `${count(reasons.disabledSourceOwner)} with a disabled source owner`,
      reasons.incompleteSourceExposure && `${count(reasons.incompleteSourceExposure)} whose source has incomplete memory-access history`,
      reasons.requiresOrganizer && `${count(reasons.requiresOrganizer)} requiring a decision involving other records`,
    ].filter(Boolean).join(", ");
    const stale = reasons.staleAfterDependencyLoss ?? 0;
    if (stale) result.detail += ` ${stale.toLocaleString()} held ${stale === 1 ? "job belongs" : "jobs belong"} to stale records that lost a dependency.`;
    if (evidence) result.detail += ` Current holds include ${evidence}.`;
  }
  const retired = status.retiredProviderOutcomes ?? 0;
  if (retired === 0) return result;
  const history = `${retired.toLocaleString()} retired Reflection ${retired === 1 ? "job retains" : "jobs retain"} provider history. No retry is needed for retired jobs.`;
  return { ...result, recovery: [result.recovery, history].filter(Boolean).join(" ") };
}

function reflectionHealth(status: ReflectionAdminStatus): RecoverySummary {
  const succeededWithoutResult = status.providerSucceededResultMissing ?? 0;
  const unresolved = status.unresolvedProviderOutcomes ?? 0;
  const ambiguous = Math.max(0, unresolved - succeededWithoutResult);
  const holds = status.quarantinedByReason;
  const sourceHolds = [
    holds?.embeddingUnavailable ? `${holds.embeddingUnavailable.toLocaleString()} waiting for search embeddings` : null,
    holds?.invalidSelection ? `${holds.invalidSelection.toLocaleString()} with invalid source links` : null,
    holds?.missingAuthority ? `${holds.missingAuthority.toLocaleString()} missing current access evidence` : null,
    holds?.stalePlan ? `${holds.stalePlan.toLocaleString()} with outdated publication plans` : null,
    holds?.unavailableSource ? `${holds.unavailableSource.toLocaleString()} missing a publication source` : null,
    holds?.capacity ? `${holds.capacity.toLocaleString()} over the publication capacity` : null,
    holds?.journalCapacity ? `${holds.journalCapacity.toLocaleString()} with Journal history too large to verify` : null,
    holds?.unknown ? `${holds.unknown.toLocaleString()} with an unknown failure cause` : null,
  ].filter(Boolean).join(" · ");
  const planAction = holds?.stalePlan
    ? " Recover all memory can request one fresh model attempt per eligible job using the current records."
    : "";
  const capacityAction = (holds?.capacity
    ? " Over-capacity proposals stay held without another model call until their qualifying records change."
    : "") + (holds?.journalCapacity
    ? " Journal checks stay on hold without a model call until the source records or recovery policy change."
    : "");
  const recovery = status.resumedFromSavedProposal === undefined
    ? undefined
    : `${status.resumedFromSavedProposal.toLocaleString()} resumed from a saved proposal. Completed in the past 24 hours: ${status.last24h.completedWork.toLocaleString()}. Held work is excluded.`;
  if (succeededWithoutResult > 0 || ambiguous > 0) {
    const reasons = [
      succeededWithoutResult > 0
        ? `${succeededWithoutResult.toLocaleString()} ${succeededWithoutResult === 1 ? "job has" : "jobs have"} a successful provider call and a missing result`
        : null,
      ambiguous > 0
        ? `${ambiguous.toLocaleString()} ${ambiguous === 1 ? "job has" : "jobs have"} an unknown provider outcome`
        : null,
    ].filter((value): value is string => value !== null).join(". ");
    const paidAction = succeededWithoutResult > 0
      ? " If part of the original batch already finished, Recover all memory checks whether current records can settle the unfinished work without a model call. A record stays held if that check needs a model decision or its sources are inaccessible."
      : "";
    return {
      state: "needs_attention",
      detail: `${reasons}. Automatic retries are on hold.${paidAction}${sourceHolds ? ` Quarantined: ${sourceHolds}.` : ""}${planAction}${capacityAction}`,
      ...(recovery === undefined ? {} : { recovery }),
    };
  }
  if (status.scheduler.state === "disabled" || status.scheduler.state === "pressure_paused") {
    const reason = status.scheduler.pauseReason?.replaceAll("_", " ");
    return { state: "paused", detail: reason ? `Automatic Reflection is paused: ${reason}.` : "Automatic Reflection is paused." };
  }
  if (status.health === "degraded" || status.current.staleLeases > 0 || status.current.quarantined > 0
    || status.current.currentParentViolations > 0 || status.currentFailures.some(({ errorCode }) => errorCode === "retry_exhausted")) {
    return {
      state: "needs_attention",
      detail: sourceHolds ? `Quarantined: ${sourceHolds}.${planAction}${capacityAction}` : "Reflection details show the current failures and their causes.",
      recovery,
    };
  }
  const active = reflectionActiveWork(status);
  if (active > 0) return { state: "catching_up", detail: "Reflection or projection work is waiting, recovering, or processing automatically.", ...(recovery === undefined ? {} : { recovery }) };
  if (status.projections.incompatible > 0) {
    return { state: "needs_attention", detail: "Some Reflection search projections use an outdated record or embedding format.", ...(recovery === undefined ? {} : { recovery }) };
  }
  if ((status.current.disabledOwnerHolds ?? 0) > 0) {
    return { state: "waiting", detail: "Reflection will recheck access for work held by disabled accounts.", ...(recovery === undefined ? {} : { recovery }) };
  }
  if (status.current.totalRecords === 0 || (status.scheduler.state === "cooldown"
    && (status.current.backlog > 0 || status.projections.availableRecords !== status.projections.current))) {
    return { state: "waiting", detail: "Healthy and waiting for eligible Stenographer work or the next scheduler poll.", ...(recovery === undefined ? {} : { recovery }) };
  }
  return { state: "healthy", detail: "Reflection records and search projections are caught up.", ...(recovery === undefined ? {} : { recovery }) };
}

export function summarizeMemory(status: MemoryAdminStatus): RecoverySummary {
  if (!status.enabled) return { state: "paused", detail: "Automatic Memory review is paused; pending conversation is preserved." };
  if (!status.model.available) return { state: "needs_attention", detail: "Select an available Memory review model in Server Models." };
  if (!status.encryption.available) return { state: "waiting", detail: "Waiting for authorized processing access." };
  const holds = status.heldTurns;
  if (holds && (holds.sourceChanged > 0 || holds.inputTooLarge > 0)) {
    const reasons = [
      holds.sourceChanged > 0 && `${holds.sourceChanged.toLocaleString()} held for unavailable sources. Processing can resume when the original sources are available.`,
      holds.inputTooLarge > 0 && `${holds.inputTooLarge.toLocaleString()} ${holds.inputTooLarge === 1 ? "turn exceeds" : "turns exceed"} the review input budget. Check the configured review model's capacity.`,
    ].filter(Boolean);
    return { state: "needs_attention", detail: reasons.join(" ") };
  }
  if (status.current.blocked > 0 || status.health === "degraded" || status.health === "unavailable") {
    return { state: "needs_attention", detail: "Memory details show the current blocked reviews and their recorded failures." };
  }
  const active = memoryActiveWork(status);
  if (active > 0) return { state: "catching_up", detail: "Memory review or follow-up work is queued, retrying, or processing automatically." };
  if (status.current.accumulating > 0 && status.trackedSince !== null && status.lastSuccessfulReviewAt !== null
    && (status.health === "waiting" || status.health === "healthy")) {
    return { state: "healthy", detail: "Memory reviews are caught up. New conversation is accumulating for the next review." };
  }
  if (status.current.accumulating > 0 || status.trackedSince === null || status.health === "waiting") {
    return { state: "waiting", detail: "Healthy and waiting for enough eligible conversation to review." };
  }
  return { state: "healthy", detail: "Tracked Memory review work is caught up." };
}

function ProcessorRow({ name, href, summary }: { name: string; href: string; summary: RecoverySummary }) {
  return (
    <li className="rounded-md border border-border/60 bg-background-element px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold text-foreground">{name}</span>
        <span className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${stateClass(summary.state)}`}>
          {stateLabel(summary.state)}
        </span>
      </div>
      {summary.counts ? <p className="mt-1 text-sm text-foreground">{summary.counts}</p> : null}
      <p className="mt-1 text-xs text-foreground-muted">{summary.detail}</p>
      {summary.recovery ? <p className="mt-1 text-xs text-foreground-muted"><span className="font-medium text-foreground">Recovery evidence:</span> {summary.recovery}</p> : null}
      <Link to={href} className="mt-2 inline-flex text-xs font-medium text-primary hover:underline">View {name} details</Link>
    </li>
  );
}

function ReflectionExecution({ progress }: { progress: NonNullable<MemoryRecoveryRun["reflectionExecution"]> }) {
  const { completed, total, replaced, waiting, retryScheduled, held, requiredInputs, readyInputs, lastProgressAt, nextRetryAt } = progress;
  return <div className="mt-2 space-y-1">
    <p className="font-medium">Reflection · {completed.toLocaleString()} of {total.toLocaleString()} queued jobs finished</p>
    {requiredInputs > 0 && <p>{readyInputs.toLocaleString()} of {requiredInputs.toLocaleString()} shared inputs have current permissions.</p>}
    {waiting > 0 && <p>{waiting.toLocaleString()} waiting for permissions. Affected memories stay hidden while checks run.</p>}
    {retryScheduled > 0 && nextRetryAt && <p>{retryScheduled.toLocaleString()} scheduled to retry. Next retry {new Date(nextRetryAt).toLocaleString()}.</p>}
    {held > 0 && <p>{held.toLocaleString()} on hold. Check Reflection details before authorizing more work.</p>}
    {replaced > 0 && <p>{replaced.toLocaleString()} replaced by newer work. These jobs are excluded from the finished count.</p>}
    <p className="text-foreground-muted">{lastProgressAt
      ? `Last completion or permission check · ${new Date(lastProgressAt).toLocaleString()}`
      : "No completed jobs or new permission checks recorded yet."}</p>
  </div>;
}

function admissionText(lane: MemoryRecoveryLaneResult | null, progress?: { queued: number; held: number; revisiting: boolean }): string {
  if (lane === null && progress) {
    const remaining = progress.revisiting ? "Waiting to reassess busy items" : "Assessing remaining items";
    return `${progress.queued.toLocaleString()} queued · ${progress.held.toLocaleString()} held so far. ${remaining}.`;
  }
  if (lane === null) return "Request in progress";
  if (lane.state === "paused") return "Assessment paused by server policy. Earlier batches may already be queued.";
  if (lane.state === "unavailable") return "Assessment incomplete. Earlier batches may already be queued. Use Recover all memory to assess the remaining failures.";
  const admission = lane.queued || lane.held
    ? `${lane.queued.toLocaleString()} queued · ${lane.held.toLocaleString()} held at request`
    : "No work needed a retry";
  const repair = lane.derivedRepair;
  if (!repair) return admission;
  const details = [
    repair.summariesQueued
      ? `Generated summaries queued for reassessment: ${repair.summariesQueued.toLocaleString()}.`
      : null,
    repair.retired
      ? `Generated summaries retired: ${repair.retired.toLocaleString()}.`
      : null,
    repair.sourcesQueued
      ? `Source records queued for rebuilding: ${repair.sourcesQueued.toLocaleString()}.`
      : null,
  ].filter((detail): detail is string => detail !== null);
  return details.length === 0 ? admission : `${admission}. ${details.join(" ")}`;
}

export function MemoryRecoveryCard() {
  const { viewer } = useAuth();
  return <OperatorMemoryRecoveryCard key={viewer.sessionUserId} operatorId={viewer.sessionUserId} />;
}

function OperatorMemoryRecoveryCard({ operatorId }: { operatorId: string | null }) {
  const can = useCan();
  const canRead = can("read_server_settings");
  const canManage = can("manage_server_operations");
  type Lane = "stenographer" | "reflection" | "memory";
  type Read = Lane | "receipt";
  const [summaries, setSummaries] = useState<Partial<Record<Lane, RecoverySummary | null>>>({});
  const [running, setRunning] = useState(false);
  const [ownerCounts, setOwnerCounts] = useState<MemoryAdminStatus["ownerRetirement"]>();
  const [journalRetirement, setJournalRetirement] = useState<{held: number; retired: number}>();
  const [preview, setPreview] = useState<{lane: "memory" | "journal"; count: number; commitment: string} | null>(null);
  const [retirementBusy, setRetirementBusy] = useState(false);
  const [retirementMessage, setRetirementMessage] = useState("");
  const [receiptKnown, setReceiptKnown] = useState(false);
  const [run, setRun] = useState<MemoryRecoveryRun | null>(null);
  const [activity, setActivity] = useState<Partial<Record<Read, { active: boolean; failures: number }>>>({});
  const storageKey = `nautilo:unconfirmed-memory-recovery:${operatorId}`;
  const [pendingRequest, setPendingRequest] = useState<string | null>(() => {
    try { return sessionStorage.getItem(storageKey); } catch { return null; }
  });
  const submitting = useRef(false);
  const pendingReads = useRef(new Map<Read, AbortController>());
  const heldStenographerObservation = useRef<HeldStenographerObservation | null>(null);
  const refresh = useCallback(() => {
    if (!canRead) return;
    // A slow endpoint keeps its own in-flight read. Other lanes can display
    // subsequent publications and continue polling independently.
    const read = async <T,>(key: Read, load: (signal: AbortSignal) => Promise<T>, apply: (value: T) => boolean) => {
      if (pendingReads.current.has(key)) return;
      const controller = new AbortController();
      pendingReads.current.set(key, controller);
      try {
        const value = await load(controller.signal);
        if (controller.signal.aborted) return;
        const active = apply(value);
        setActivity(previous => ({ ...previous, [key]: { active, failures: 0 } }));
      } catch {
        if (controller.signal.aborted) return;
        if (key === "receipt") setReceiptKnown(false);
        else setSummaries(previous => ({ ...previous, [key]: null }));
        setActivity(previous => ({
          ...previous, [key]: { active: false, failures: Math.min((previous[key]?.failures ?? 0) + 1, TRANSIENT_REFRESH_RETRY_LIMIT + 1) },
        }));
      } finally {
        if (pendingReads.current.get(key) === controller) pendingReads.current.delete(key);
      }
    };
    void read("stenographer", signal => apiClient.admin.stenographerStatus.get({ includeRecovery: true, includeRecoverySources: true, includeAuthorityHolds: true, includeOwnerRetirement: true, signal }), value => {
      setJournalRetirement(value.retiredOwnerWindows === undefined ? undefined : {held: value.disabledSourceOwnerRooms ?? 0, retired: value.retiredOwnerWindows});
      const work = observeStenographerActiveWork(value, heldStenographerObservation.current);
      heldStenographerObservation.current = work.observation;
      const summary = summarizeStenographer(value);
      setSummaries(previous => ({ ...previous, stenographer: {
        ...summary,
        counts: `${value.current.caughtUpRooms.toLocaleString()} of ${value.current.eligibleRooms.toLocaleString()} Rooms caught up · ${value.last24h.eventsWritten.toLocaleString()} events written in 24h`,
        detail: [summary.detail, summary.counts].filter(Boolean).join(" "),
      } }));
      return work.active;
    });
    void read("reflection", signal => apiClient.admin.reflectionStatus.get({ includeRecovery: true, signal }), value => {
      setSummaries(previous => ({ ...previous, reflection: {
        ...summarizeReflection(value),
        counts: [
          value.current.disabledOwnerHolds
            ? `${(value.current.due + value.current.checkpointed - value.current.disabledOwnerHolds).toLocaleString()} queued or checkpointed`
            : `${value.current.due.toLocaleString()} queued`,
          `${value.current.claimed.toLocaleString()} processing`,
          value.current.disabledOwnerHolds
            ? `${value.current.disabledOwnerHolds.toLocaleString()} waiting for disabled accounts`
            : `${value.current.checkpointed.toLocaleString()} at a saved checkpoint`,
          `${value.current.deferred.toLocaleString()} deferred`,
          `${value.current.quarantined.toLocaleString()} quarantined`,
          `${value.last24h.completedWork.toLocaleString()} completed in 24h`,
        ].join(" · "),
      } }));
      return reflectionActiveWork(value) > 0;
    });
    void read("memory", signal => apiClient.admin.memoryStatus.get({ signal, includeRecovery: true }), value => {
      setOwnerCounts(value.ownerRetirement);
      const completed = value.last24h.completedReviews;
      setSummaries(previous => ({ ...previous, memory: {
        ...summarizeMemory(value),
        counts: `${value.current.processing.toLocaleString()} processing · ${value.current.blocked.toLocaleString()} blocked${completed === null ? "" : ` · ${completed.toLocaleString()} completed in 24h`}`,
      } }));
      return memoryActiveWork(value) > 0;
    });
    void read("receipt", signal => apiClient.admin.memoryRecovery.latest({ signal, includeProgress: true, includeExecution: true }), value => {
      setRun(value.run);
      setReceiptKnown(true);
      const execution = value.run?.reflectionExecution;
      const active = execution && execution.completed + execution.replaced + execution.held < execution.total;
      return Boolean(active) || (value.run !== null && [value.run.stenographer, value.run.reflection, value.run.memory].some(lane => lane === null));
    });
  }, [canRead]);
  useEffect(() => {
    const reads = pendingReads.current;
    refresh();
    return () => {
      for (const controller of reads.values()) controller.abort();
      reads.clear();
    };
  }, [refresh]);
  const loading = Object.keys(activity).length === 0;
  useEffect(() => {
    const poll = Object.values(activity).some(lane => lane.active
      || (lane.failures > 0 && lane.failures <= TRANSIENT_REFRESH_RETRY_LIMIT));
    if (!canRead || running || !poll) return;
    let timer: number | undefined;
    function schedule() {
      window.clearTimeout(timer);
      if (document.visibilityState !== "hidden") {
        timer = window.setTimeout(() => { void refresh(); }, MEMORY_RECOVERY_POLL_MS);
      }
    }
    // A fast status read can settle in a single render. Schedule again when
    // active-work or admission state changes even if loading updates batch.
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [activity, canRead, running, refresh]);
  async function reviewRetirement(lane: "memory" | "journal", confirm: boolean) {
    if (!canManage || retirementBusy || (confirm && preview?.lane !== lane)) return;
    setRetirementBusy(true);
    setRetirementMessage("");
    try {
      const retire = lane === "journal" ? apiClient.admin.memoryRecovery.journalOwnerRetirement : apiClient.admin.memoryRecovery.ownerRetirement;
      const result = await retire(confirm ? preview!.commitment : undefined);
      setPreview(confirm || !result.count ? null : {lane, ...result});
      if (confirm) {
        setRetirementMessage(`Retired ${result.count} ${lane === "journal" ? "Journal windows" : "Memory reviews"}. The source messages are preserved.`);
        refresh();
      } else if (!result.count) setRetirementMessage("No eligible disabled-owner holds were found.");
    } catch {
      setPreview(null);
      setRetirementMessage("Retirement could not be verified. Review the eligible holds again.");
    } finally {
      setRetirementBusy(false);
    }
  }
  function refreshNow() {
    for (const controller of pendingReads.current.values()) controller.abort();
    pendingReads.current.clear();
    refresh();
  }
  async function recover() {
    if (!canManage || !receiptKnown || submitting.current) return;
    submitting.current = true;
    setRunning(true);
    const lanes = run && [run.stenographer, run.reflection, run.memory];
    const inProgress = lanes?.includes(null) === true;
    const requestId = pendingRequest ?? (run && inProgress ? run.requestId : crypto.randomUUID());
    setPendingRequest(requestId);
    try { sessionStorage.setItem(storageKey, requestId); } catch { /* In-memory retries remain idempotent. */ }
    try {
      const result = await apiClient.admin.memoryRecovery.run(requestId);
      setPendingRequest(null);
      try { sessionStorage.removeItem(storageKey); } catch { /* The server has confirmed this request. */ }
      setRun(result);
      // A GET started before the POST can return the preceding request.
      pendingReads.current.get("receipt")?.abort();
      pendingReads.current.delete("receipt");
      refresh();
    } catch {
      // Keep the request ID through an ambiguous response, including across a tab reload.
    } finally {
      submitting.current = false;
      setRunning(false);
    }
  }
  if (!canRead) return null;
  const unavailable: RecoverySummary = { state: "needs_attention", detail: "Status is unavailable, so the current recovery outcome is unknown. Open details or refresh before drawing a conclusion." };
  const row = (lane: Lane): RecoverySummary => summaries[lane] === undefined
    ? { state: "waiting", detail: "Reading current status…" } : summaries[lane] ?? unavailable;
  return (
    <div className="mt-4 rounded-lg border border-border bg-background-panel/50 p-4" data-testid="memory-recovery-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h3 className="text-sm font-semibold">Memory recovery</h3>
          <p id="memory-recovery-cost" className="mt-1 max-w-prose text-xs text-foreground-muted">
            Recover stuck work across all Rooms using the configured <Link to="/admin#models" className="text-primary hover:underline">Server Models</Link>. Recovery can queue generated summaries for reassessment. Workers check current sources and access before repairing a generated summary. Starting it authorizes provider calls, including a possible second charge for an earlier attempt.
          </p>
        </div>
        <div className="flex gap-2">
          <button className={buttonClass} type="button" disabled={running} onClick={refreshNow}>Refresh</button>
          {canManage ? <button className={`${buttonClass} border-primary text-primary`} type="button" disabled={running || !receiptKnown}
            aria-describedby="memory-recovery-cost" onClick={() => void recover()}>{running ? "Starting recovery…" : "Recover all memory"}</button> : null}
        </div>
      </div>
      {ownerCounts && ownerCounts.retired > 0 ? <p className="mt-3 text-xs">Memory reviews retired for disabled owners: {ownerCounts.retired}.</p> : null}
      {canManage && !!ownerCounts?.disabledOwnerHolds && !preview ? <button type="button" className={buttonClass} disabled={retirementBusy}
        onClick={() => void reviewRetirement("memory", false)}>Review disabled-owner holds</button> : null}
      {journalRetirement && journalRetirement.retired > 0 ? <p className="mt-3 text-xs">Journal windows retired for disabled owners: {journalRetirement.retired}.</p> : null}
      {canManage && !!journalRetirement?.held && !preview ? <button type="button" className={buttonClass} disabled={retirementBusy}
        onClick={() => void reviewRetirement("journal", false)}>Review disabled-owner Journal holds</button> : null}
      {canManage && preview ? <div className="mt-3 text-xs">
        {preview.lane === "journal" ? <p>{preview.count} Journal windows are eligible. Retirement skips the verified messages in this rebuild generation and preserves their source and billing history. It makes no model calls. A new Journal rebuild can reconsider them after access is restored.</p> : <p>{preview.count} Memory reviews are eligible for retirement. Retirement preserves the source messages and billing history and makes no model calls. If access is restored, Recover all memory can admit a fresh review after checking the sources again.</p>}
        <button className={buttonClass} disabled={retirementBusy} onClick={() => void reviewRetirement(preview.lane, true)}>Retire {preview.count} {preview.lane === "journal" ? "Journal windows" : "Memory reviews"}</button>
        <button className={buttonClass} disabled={retirementBusy} onClick={() => setPreview(null)}>Cancel</button>
      </div> : null}
      {retirementMessage ? <p role="status" className="mt-3 text-xs">{retirementMessage}</p> : null}
      {canManage && activity.receipt !== undefined && !receiptKnown ? <p role="alert" className="mt-3 text-xs text-error">Refresh to load the last recovery request before starting another.</p> : null}
      {canManage && pendingRequest && !running ? <p role="alert" className="mt-3 text-xs text-error">The server could not confirm the request. Press Recover all memory to resume the same request.</p> : null}
      {run ? <div role="status" className="mt-3 text-xs">
        <p className="font-semibold">Last recovery request · {new Date(run.observedThrough).toLocaleString()}</p>
        <ul className="mt-1 text-foreground-muted">
          {(["stenographer", "reflection", "memory"] as const).map(lane => <li key={lane}><span className="capitalize">{lane}</span> — {admissionText(run[lane], run.progress?.[lane])}</li>)}
        </ul>
        {run.reflectionExecution && <ReflectionExecution progress={run.reflectionExecution} />}
        <p className="mt-1 text-foreground-muted">The counts below show activity across the server, including work started outside this request.</p>
      </div> : null}
      {loading && Object.values(summaries).every(value => value === null) ? <p className="mt-3 text-sm text-foreground-muted">Loading recovery status…</p> : (
        <ul className="mt-3 grid gap-2 lg:grid-cols-3" data-testid="memory-recovery-summary">
          <ProcessorRow name="Stenographer" href="/admin#stenographer" summary={row("stenographer")} />
          <ProcessorRow name="Reflection" href="/admin#reflection" summary={row("reflection")} />
          <ProcessorRow name="Memory" href="/admin#memory" summary={row("memory")} />
        </ul>
      )}
    </div>
  );
}
