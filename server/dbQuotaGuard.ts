export const POSTGRES_QUOTA_COOLDOWN_MS = 5 * 60 * 1000;

export const POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI =
  "Cơ sở dữ liệu PostgreSQL (Neon) đã vượt hạn mức dung lượng/lưu lượng tháng (Quota exceeded). Dữ liệu không bị mất — vui lòng kiểm tra Neon Console để nâng cấp gói hoặc chờ sang kỳ hạn mức mới.";

const QUOTA_ERROR_PATTERN =
  /exceeded the quota|data transfer quota|compute time quota|public network transfer|network transfer.*quota|quota.*exceeded|upgrade your plan to increase limits|project.*suspended.*quota/i;

export interface QuotaCircuitState {
  open: boolean;
  retryAfterMs: number;
  blockedUntilMs: number;
  lastRawMessage: string | null;
}

export interface RecordQuotaResult {
  tripped: boolean;
  shouldLog: boolean;
  retryAfterMs: number;
  message: string;
}

export interface PostgresQuotaError extends Error {
  statusCode: number;
  code: string;
  quotaExceeded: true;
}

let blockedUntilMs = 0;
let lastLoggedAtMs = 0;
let lastRawMessage: string | null = null;

function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err.trim();
  if (!err || typeof err !== "object") return "";
  const obj = err as { message?: unknown; cause?: unknown };
  const direct = typeof obj.message === "string" ? obj.message.trim() : "";
  if (direct) return direct;
  if (obj.cause) return extractErrorMessage(obj.cause);
  return "";
}

export function isPostgresQuotaExceededError(err: unknown): boolean {
  if (err && typeof err === "object" && (err as { quotaExceeded?: unknown }).quotaExceeded === true) {
    return true;
  }
  const msg = extractErrorMessage(err);
  if (!msg) return false;
  return QUOTA_ERROR_PATTERN.test(msg);
}

export function createPostgresQuotaError(rawMessage?: string): PostgresQuotaError {
  const err = new Error(rawMessage || POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI) as PostgresQuotaError;
  err.name = "PostgresQuotaExceededError";
  err.statusCode = 503;
  err.code = "PG_QUOTA_EXCEEDED";
  err.quotaExceeded = true;
  return err;
}

export function getPostgresQuotaCircuitState(nowMs = Date.now()): QuotaCircuitState {
  if (blockedUntilMs > nowMs) {
    return {
      open: true,
      retryAfterMs: Math.max(1000, blockedUntilMs - nowMs),
      blockedUntilMs,
      lastRawMessage,
    };
  }
  return {
    open: false,
    retryAfterMs: 0,
    blockedUntilMs: 0,
    lastRawMessage: null,
  };
}

export function isPostgresQuotaCircuitOpen(nowMs = Date.now()): boolean {
  return blockedUntilMs > nowMs;
}

export function recordPostgresQuotaExceeded(
  err: unknown,
  nowMs = Date.now(),
  cooldownMs = POSTGRES_QUOTA_COOLDOWN_MS
): RecordQuotaResult {
  if (!isPostgresQuotaExceededError(err)) {
    return {
      tripped: false,
      shouldLog: false,
      retryAfterMs: 0,
      message: "",
    };
  }

  const safeCooldown = Math.max(1000, Number.isFinite(cooldownMs) ? cooldownMs : POSTGRES_QUOTA_COOLDOWN_MS);
  const wasOpen = blockedUntilMs > nowMs;
  const shouldLog = !wasOpen || nowMs - lastLoggedAtMs >= safeCooldown;

  if (!wasOpen) {
    blockedUntilMs = nowMs + safeCooldown;
  }
  if (shouldLog) {
    lastLoggedAtMs = nowMs;
  }
  const raw = extractErrorMessage(err);
  if (raw) {
    lastRawMessage = raw;
  }

  return {
    tripped: true,
    shouldLog,
    retryAfterMs: Math.max(1000, blockedUntilMs - nowMs),
    message: POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI,
  };
}

export function clearPostgresQuotaCircuit(): void {
  blockedUntilMs = 0;
  lastLoggedAtMs = 0;
  lastRawMessage = null;
}
