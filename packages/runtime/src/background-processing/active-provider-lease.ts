import { MemoryProviderOutcomeUnknownError } from "@nautilo/agent";
import { runBackgroundModelWithDeadline } from "./model-invocation";

/** Keep the existing lease only while an admitted wire call is outstanding. */
export async function withActiveProviderLease<T>(input: {
  readonly signal: AbortSignal;
  readonly leaseMs: number;
  readonly leaseExpiresAt: Date;
  readonly renew: () => Promise<boolean>;
  readonly invoke: (signal: AbortSignal, onDispatch: () => void) => Promise<T>;
}): Promise<T> {
  const lost = new AbortController();
  const signal = AbortSignal.any([input.signal, lost.signal]);
  const interval = Math.max(1, Math.floor(input.leaseMs / 3));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dispatched = false;
  let closed = false;
  let renewing: Promise<void> | undefined;
  const schedule = (delay: number): void => {
    timer = setTimeout(() => {
      if (closed || signal.aborted) return;
      renewing = input.renew().then(current => {
        if (!current) lost.abort();
        else if (!closed && !signal.aborted) schedule(interval);
      }).catch(() => lost.abort());
    }, delay);
    timer.unref?.();
  };
  const onDispatch = (): void => {
    if (dispatched || closed || signal.aborted) return;
    dispatched = true;
    // Admission may have consumed most of the original lease before dispatch.
    const remaining = input.leaseExpiresAt.getTime() - Date.now();
    schedule(Math.min(interval, Math.max(0, remaining - 2 * interval)));
  };
  let result: T;
  try {
    // An unresponsive transport must eventually relinquish the room, even
    // while this process and its database connection are still responsive.
    result = await runBackgroundModelWithDeadline(active => input.invoke(active, onDispatch), signal, 15 * 60_000);
  } catch (error) {
    if (dispatched && (signal.aborted || (error instanceof Error && error.message === "room_side_model_deadline_exceeded"))) {
      throw new MemoryProviderOutcomeUnknownError();
    }
    throw error;
  } finally {
    closed = true;
    clearTimeout(timer);
    await renewing;
  }
  // A concurrent loss of the lease may have finished during the final
  // renewal. The billed response cannot be published under this holder.
  if (dispatched && signal.aborted) throw new MemoryProviderOutcomeUnknownError();
  signal.throwIfAborted();
  return result;
}
