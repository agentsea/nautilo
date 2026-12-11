/**
 * Keys identify obligations, not necessarily records. Callers that distinguish
 * role, generation or historical scope must encode those in their keys. Only
 * required, still-unmet inputs belong here. Map and iterable order break ties.
 *
 * These are prospective waves. Only the first can run now. A later wave is
 * released by verified completions, never by a claim or by this calculation.
 */
export function orderRequiredInputs<Key>(inputs: ReadonlyMap<Key, Iterable<Key>>) {
  const required = new Map<Key, Set<Key>>();
  const dependents = new Map<Key, Set<Key>>();
  const pending = new Map<Key, number>();
  const missing = new Set<Key>();
  let ready: Key[] = [];
  for (const [key, edges] of inputs) {
    const unique = new Set(edges);
    required.set(key, unique);
    pending.set(key, unique.size);
    if (!unique.size) ready.push(key);
    for (const input of unique) {
      if (!inputs.has(input)) missing.add(input);
      let waiters = dependents.get(input);
      if (!waiters) dependents.set(input, waiters = new Set());
      waiters.add(key);
    }
  }
  const waves: Key[][] = [];
  while (ready.length) {
    waves.push(ready);
    const next: Key[] = [];
    for (const key of ready) {
      pending.delete(key);
      for (const waiter of dependents.get(key) ?? []) {
        const left = pending.get(waiter)! - 1;
        pending.set(waiter, left);
        if (left === 0) next.push(waiter);
      }
    }
    ready = next;
  }

  // Iterative Kosaraju on the residual. A Kahn residual can include missing
  // inputs and perfectly acyclic downstream jobs, as well as genuine cycles.
  const finish: Key[] = [];
  const visited = new Set<Key>();
  for (const start of pending.keys()) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack = [{ key: start, edges: required.get(start)!.values() }];
    while (stack.length) {
      const frame = stack.at(-1)!;
      const step = frame.edges.next();
      if (step.done) {
        finish.push(frame.key);
        stack.pop();
      } else if (pending.has(step.value) && !visited.has(step.value)) {
        visited.add(step.value);
        stack.push({ key: step.value, edges: required.get(step.value)!.values() });
      }
    }
  }
  const cycles = new Set<Key>();
  visited.clear();
  for (const start of finish.reverse()) {
    if (visited.has(start)) continue;
    const component = [start];
    visited.add(start);
    for (const key of component) {
      for (const waiter of dependents.get(key) ?? []) {
        if (!pending.has(waiter) || visited.has(waiter)) continue;
        visited.add(waiter);
        component.push(waiter);
      }
    }
    if (component.length > 1 || required.get(start)!.has(start)) {
      for (const key of component) cycles.add(key);
    }
  }
  function waitingOn(causes: Set<Key>) {
    const waiting = new Set<Key>();
    const queue = [...causes];
    for (const key of queue) {
      for (const waiter of dependents.get(key) ?? []) {
        if (causes.has(waiter) || waiting.has(waiter)) continue;
        waiting.add(waiter);
        queue.push(waiter);
      }
    }
    return waiting;
  }
  return { waves, dependents, cycles, waitingOnCycle: waitingOn(cycles), missing, waitingOnMissing: waitingOn(missing) };
}
