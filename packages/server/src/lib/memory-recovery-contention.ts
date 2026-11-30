export const RECOVERY_LOCK_TIMEOUT_MS = 250;
const RETRYABLE_CONTENTION_SQLSTATES = new Set(["55P03", "40P01", "40001"]);

export function isRetryableContention(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current = error;
  while (current !== null && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === "string" && RETRYABLE_CONTENTION_SQLSTATES.has(candidate.code)) return true;
    current = candidate.cause;
  }
  return false;
}
