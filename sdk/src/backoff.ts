export const RETRY_STEPS_MS = [2000, 4000, 8000, 16000, 32000, 60000] as const;

export const MAX_RETRY_DELAY_MS = 60000;

export function backoffDelay(attempt: number, maxDelayMs: number = MAX_RETRY_DELAY_MS): number {
  const index = Math.max(0, Math.min(attempt - 1, RETRY_STEPS_MS.length - 1));
  const step = RETRY_STEPS_MS[index] ?? MAX_RETRY_DELAY_MS;
  return Math.min(step, maxDelayMs);
}

export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const raw = String(value).trim();
  if (raw === "") {
    return null;
  }
  if (/^-?[0-9]+(\.[0-9]+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return null;
    }
    return Math.round(seconds * 1000);
  }
  const timestamp = Date.parse(raw);
  if (Number.isNaN(timestamp)) {
    return null;
  }
  return Math.max(0, timestamp - nowMs);
}
