/**
 * Shared client-side backoff coordinator for HTTP 429 ("Rate exceeded") responses
 * so background pollers & SSE reconnect loops pause gracefully instead of hammering ingress.
 */
const DEFAULT_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 120_000;

let rateLimitedUntilMs = 0;
let consecutiveRateLimitCount = 0;

export const parseRetryAfterMs = (retryAfterHeader?: string | null): number | null => {
  const raw = (retryAfterHeader || '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const seconds = parseInt(raw, 10);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  }
  const parsedDate = Date.parse(raw);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - Date.now();
    return delta > 0 ? delta : null;
  }
  return null;
};

export const markHttpRateLimited = (retryAfterHeader?: string | null, nowMs = Date.now()): number => {
  consecutiveRateLimitCount += 1;
  const headerDelay = parseRetryAfterMs(retryAfterHeader);
  const exponentialDelay = Math.min(
    MAX_COOLDOWN_MS,
    DEFAULT_COOLDOWN_MS * Math.pow(2, Math.min(consecutiveRateLimitCount - 1, 2))
  );
  const delayMs = Math.min(MAX_COOLDOWN_MS, Math.max(headerDelay ?? 0, exponentialDelay));
  rateLimitedUntilMs = Math.max(rateLimitedUntilMs, nowMs + delayMs);
  return rateLimitedUntilMs - nowMs;
};

export const clearHttpRateLimit = (): void => {
  rateLimitedUntilMs = 0;
  consecutiveRateLimitCount = 0;
};

export const getRateLimitRemainingMs = (nowMs = Date.now()): number =>
  Math.max(0, rateLimitedUntilMs - nowMs);

export const isRateLimitCooldownActive = (nowMs = Date.now()): boolean =>
  getRateLimitRemainingMs(nowMs) > 0;
