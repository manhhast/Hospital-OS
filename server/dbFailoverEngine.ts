import crypto from "crypto";
import type { Pool } from "pg";
import { isPostgresQuotaExceededError } from "./dbQuotaGuard";
import { persistAuditEntry } from "./dbSyncEngine";

export type DbHealthCategory =
  | "healthy"
  | "transient_disconnect"
  | "quota_exceeded"
  | "paused_or_suspended"
  | "auth_error"
  | "write_failure"
  | "query_error";

export type HaDbState =
  | "PRIMARY_NEON"
  | "BACKUP_SUPABASE"
  | "RECOVERING"
  | "VERIFYING"
  | "FAILED";

export interface ClassifiedDbError {
  category: DbHealthCategory;
  code: string | null;
  failoverEligible: boolean;
  retryable: boolean;
  severity: "info" | "warning" | "critical";
  summaryVi: string;
  rawRedacted: string;
}

export interface DbHealthProbeResult {
  role: "primary" | "fallback";
  category: DbHealthCategory;
  reachable: boolean;
  canRead: boolean;
  canWrite: boolean;
  latencyMs: number;
  checkedAtMs: number;
  errorCode: string | null;
  summaryVi: string;
}

export interface FailoverTransitionEvent {
  id: string;
  atMs: number;
  fromState: HaDbState;
  toState: HaDbState;
  eventType:
    | "failover_triggered"
    | "failover_blocked_single_check"
    | "failover_blocked_flapping"
    | "failover_blocked_query_error"
    | "failover_blocked_standby_unhealthy"
    | "both_dbs_failed"
    | "primary_recovered_detected"
    | "manual_switch"
    | "state_changed";
  category: DbHealthCategory;
  reason: string;
  detail: string;
  consecutiveFailures: number;
  consecutiveHealthy: number;
  standbyHealthy: boolean | null;
  checksPerformed: number;
}

export interface FailoverPolicyConfig {
  /** Consecutive transient/infra failures required to trigger failover. Never 1! */
  failureThreshold: number;
  /** Minimum confirmed checks even for quota / auth / write failures. Never 1! */
  hardFailureConfirmChecks: number;
  /** Consecutive healthy Neon read+write checks before marking Neon recovered. */
  healthyRecoveryThreshold: number;
  /** Minimum milliseconds to stay on Supabase after failover (anti-flapping). */
  minStandbyDwellMs: number;
  /** Minimum cooldown between state transitions (anti-flapping). */
  transitionCooldownMs: number;
  /** Retry count for verification health probes inside one evaluation cycle. */
  probeRetryCount: number;
  /** Delay between confirmation retry probes in milliseconds. */
  probeRetryDelayMs: number;
  /** Periodic background monitor interval in milliseconds. */
  monitorIntervalMs: number;
  /** Max in-memory transition history retained for quick status responses. */
  maxHistoryEntries: number;
}

export const DEFAULT_FAILOVER_POLICY: FailoverPolicyConfig = {
  failureThreshold: 3,
  hardFailureConfirmChecks: 2,
  healthyRecoveryThreshold: 3,
  minStandbyDwellMs: 2 * 60 * 1000, // 2 minutes
  transitionCooldownMs: 60 * 1000, // 60 seconds
  probeRetryCount: 2,
  probeRetryDelayMs: 600,
  monitorIntervalMs: 30 * 1000, // 30 seconds
  maxHistoryEntries: 50,
};

export interface FailoverEngineSnapshot {
  haState: HaDbState;
  singleWriterDb: "primary" | "fallback" | "none";
  neonCategory: DbHealthCategory;
  supabaseCategory: DbHealthCategory;
  neonLastProbe: DbHealthProbeResult | null;
  supabaseLastProbe: DbHealthProbeResult | null;
  consecutivePrimaryFailures: number;
  consecutivePrimaryHealthy: number;
  lastTransitionAtMs: number | null;
  lastFailoverAtMs: number | null;
  lastFailoverReason: string | null;
  lastFailoverCategory: DbHealthCategory | null;
  standbyEnteredAtMs: number | null;
  standbyDwellRemainingMs: number;
  recentEvents: FailoverTransitionEvent[];
}

export function redactDbErrorText(err: unknown): string {
  const raw =
    typeof err === "string"
      ? err
      : typeof (err as { message?: unknown })?.message === "string"
      ? String((err as { message?: unknown }).message)
      : "";
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[redacted]")
    .replace(/(password|passwd|pwd|token|secret|apikey|api_key)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .trim()
    .slice(0, 320);
}

function extractPgCode(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const obj = err as { code?: unknown; cause?: unknown };
  if (typeof obj.code === "string" && obj.code.trim()) {
    return obj.code.trim().toUpperCase();
  }
  if (obj.cause && typeof obj.cause === "object") {
    return extractPgCode(obj.cause);
  }
  return null;
}

const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "08000", // connection_exception
  "08001", // sqlclient_unable_to_establish_sqlconnection
  "08003", // connection_does_not_exist
  "08004", // sqlserver_rejected_establishment_of_sqlconnection
  "08006", // connection_failure
  "53300", // too_many_connections
  "57014", // query_canceled / statement_timeout
]);

const PAUSED_CODES = new Set([
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

const AUTH_CODES = new Set([
  "28P01", // invalid_password
  "28000", // invalid_authorization_specification
]);

const WRITE_FAILURE_CODES = new Set([
  "25006", // read_only_sql_transaction
  "53100", // disk_full
]);

/**
 * Classifies any PostgreSQL / network error into one of 7 explicit categories.
 * CRITICAL: Application SQL / constraint / syntax errors (`query_error`) are
 * ALWAYS `failoverEligible: false` so a buggy query never causes DB failover.
 */
export function classifyDatabaseError(err: unknown): ClassifiedDbError {
  if (!err) {
    return {
      category: "healthy",
      code: null,
      failoverEligible: false,
      retryable: false,
      severity: "info",
      summaryVi: "Kết nối và hoạt động bình thường.",
      rawRedacted: "",
    };
  }

  const code = extractPgCode(err);
  const rawRedacted = redactDbErrorText(err);
  const msg = rawRedacted.toLowerCase();

  // 1. Quota / compute-time / data-transfer limit
  if (isPostgresQuotaExceededError(err)) {
    return {
      category: "quota_exceeded",
      code: code || "PG_QUOTA_EXCEEDED",
      failoverEligible: true,
      retryable: false,
      severity: "critical",
      summaryVi: "Neon đã vượt hạn mức dung lượng, lưu lượng hoặc compute.",
      rawRedacted,
    };
  }

  // 2. Authentication / authorization failure (must check BEFORE generic 42* SQL class)
  if (
    (code && AUTH_CODES.has(code)) ||
    /password authentication failed|invalid password|role .* does not exist|authentication failed|no pg_hba\.conf entry/i.test(
      msg
    )
  ) {
    return {
      category: "auth_error",
      code,
      failoverEligible: true,
      retryable: false,
      severity: "critical",
      summaryVi: "Lỗi xác thực tài khoản/mật khẩu kết nối Neon.",
      rawRedacted,
    };
  }

  // 3. Paused / suspended / shutting down Neon compute
  if (
    (code && PAUSED_CODES.has(code)) ||
    /endpoint is disabled|compute is suspended|project.*suspended|database system is shutting down|starting up|cannot connect now/i.test(
      msg
    )
  ) {
    return {
      category: "paused_or_suspended",
      code,
      failoverEligible: true,
      retryable: true,
      severity: "critical",
      summaryVi: "Neon đang tạm dừng (paused/suspended) hoặc bảo trì.",
      rawRedacted,
    };
  }

  // 4. Write failure / read-only / disk full
  if (
    (code && WRITE_FAILURE_CODES.has(code)) ||
    /read-only transaction|cannot execute .* in a read-only|disk full|no space left on device|storage limit|permission denied for (schema|database)/i.test(
      msg
    )
  ) {
    return {
      category: "write_failure",
      code,
      failoverEligible: true,
      retryable: false,
      severity: "critical",
      summaryVi: "Neon không thể ghi dữ liệu (read-only, đầy dung lượng hoặc mất quyền ghi).",
      rawRedacted,
    };
  }

  // 5. Query / schema / constraint / data-integrity error -> NEVER failover!
  if (
    code &&
    (code.startsWith("22") || // data_exception
      code.startsWith("23") || // integrity_constraint_violation (unique, fk, not_null)
      code.startsWith("42") || // syntax_error_or_access_rule_violation
      code === "40001" || // serialization_failure
      code === "40P01") // deadlock_detected
  ) {
    return {
      category: "query_error",
      code,
      failoverEligible: false,
      retryable: code === "40001" || code === "40P01",
      severity: "warning",
      summaryVi: "Lỗi truy vấn/ràng buộc dữ liệu (không phải lỗi hạ tầng DB — không failover).",
      rawRedacted,
    };
  }

  // 6. Transient disconnect / timeout / network / pool exhaustion
  if (
    (code && TRANSIENT_CODES.has(code)) ||
    /timeout|timed out|econnrefused|econnreset|enotfound|connection terminated|socket hang up|network|too many clients|too many connections|pool is closed|client has encountered a connection error|server closed the connection/i.test(
      msg
    )
  ) {
    return {
      category: "transient_disconnect",
      code,
      failoverEligible: true,
      retryable: true,
      severity: "warning",
      summaryVi: "Gián đoạn kết nối mạng, timeout hoặc quá tải pool tới Neon.",
      rawRedacted,
    };
  }

  // 7. Unknown message containing common SQL syntax/constraint phrasing -> treat as query_error safely
  if (/syntax error|duplicate key|violates .* constraint|column .* does not exist|relation .* does not exist/i.test(msg)) {
    return {
      category: "query_error",
      code,
      failoverEligible: false,
      retryable: false,
      severity: "warning",
      summaryVi: "Lỗi câu lệnh SQL hoặc ràng buộc bảng (không failover).",
      rawRedacted,
    };
  }

  // Fallback unknown runtime error -> treat as non-failover until verified by probe
  return {
    category: "query_error",
    code,
    failoverEligible: false,
    retryable: false,
    severity: "warning",
    summaryVi: "Lỗi xử lý chưa phân loại — giữ nguyên DB chính và kiểm tra bằng health check.",
    rawRedacted,
  };
}

/**
 * Performs a real read + rolled-back write probe against a pool (never mutates real tables).
 * Uses a session-scoped TEMP table inside a rolled-back transaction so production data is untouched.
 */
export async function probeDatabaseReadWrite(
  pool: Pool | null,
  role: "primary" | "fallback",
  options?: { checkWrite?: boolean }
): Promise<DbHealthProbeResult> {
  const checkedAtMs = Date.now();
  const label = role === "primary" ? "Neon" : "Supabase";
  if (!pool) {
    return {
      role,
      category: "transient_disconnect",
      reachable: false,
      canRead: false,
      canWrite: false,
      latencyMs: 0,
      checkedAtMs,
      errorCode: "NOT_CONFIGURED",
      summaryVi: `Chưa cấu hình kết nối ${label}.`,
    };
  }

  const startedAt = Date.now();
  try {
    await pool.query("SELECT 1 AS ok");
  } catch (err) {
    const cls = classifyDatabaseError(err);
    return {
      role,
      category: cls.category === "healthy" ? "transient_disconnect" : cls.category,
      reachable: false,
      canRead: false,
      canWrite: false,
      latencyMs: Date.now() - startedAt,
      checkedAtMs: Date.now(),
      errorCode: cls.code,
      summaryVi: cls.summaryVi,
    };
  }

  if (options?.checkWrite === false) {
    return {
      role,
      category: "healthy",
      reachable: true,
      canRead: true,
      canWrite: true,
      latencyMs: Date.now() - startedAt,
      checkedAtMs: Date.now(),
      errorCode: null,
      summaryVi: `${label} đọc dữ liệu bình thường.`,
    };
  }

  // Test write capability inside a rolled-back transaction using a temp table
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("CREATE TEMP TABLE IF NOT EXISTS _his_rw_probe (id INT PRIMARY KEY) ON COMMIT DROP");
    await client.query("INSERT INTO _his_rw_probe (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id = 1");
    await client.query("DELETE FROM _his_rw_probe WHERE id = 1");
    await client.query("ROLLBACK");
    return {
      role,
      category: "healthy",
      reachable: true,
      canRead: true,
      canWrite: true,
      latencyMs: Date.now() - startedAt,
      checkedAtMs: Date.now(),
      errorCode: null,
      summaryVi: `${label} đọc/ghi bình thường.`,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    const cls = classifyDatabaseError(err);
    const cat: DbHealthCategory =
      cls.category === "healthy" || cls.category === "query_error"
        ? "write_failure"
        : cls.category;
    return {
      role,
      category: cat,
      reachable: true,
      canRead: true,
      canWrite: false,
      latencyMs: Date.now() - startedAt,
      checkedAtMs: Date.now(),
      errorCode: cls.code,
      summaryVi:
        cat === "write_failure"
          ? `${label} đọc được nhưng KHÔNG thể ghi dữ liệu.`
          : cls.summaryVi,
    };
  } finally {
    client.release();
  }
}

export interface FailoverControllerDeps {
  getPrimaryPool: () => Pool | null;
  getFallbackPool: () => Pool | null;
  isAutoMode: () => boolean;
  hasPendingFallbackSync: () => boolean;
  onEnterBackupSupabase?: (event: FailoverTransitionEvent) => Promise<void> | void;
  onPrimaryRecoveredDetected?: (event: FailoverTransitionEvent, probe: DbHealthProbeResult) => Promise<void> | void;
  onAlert?: (event: FailoverTransitionEvent) => Promise<void> | void;
  onPersistState?: (snapshot: FailoverEngineSnapshot) => Promise<void> | void;
  customProbe?: (pool: Pool | null, role: "primary" | "fallback") => Promise<DbHealthProbeResult>;
  policy?: Partial<FailoverPolicyConfig>;
}

/**
 * Centralized HA State Machine & Anti-Flapping Automatic Failover Controller.
 *
 * Guarantees:
 * 1. Single-writer fencing: PRIMARY_NEON writes only to Neon; BACKUP_SUPABASE /
 *    RECOVERING / VERIFYING write only to Supabase.
 * 2. Never fails over on a single failed check (always retries + confirms via R/W probe).
 * 3. Query / SQL / constraint errors NEVER trigger failover.
 * 4. Anti-flapping: consecutive thresholds, minimum standby dwell time, and transition cooldown.
 * 5. Full audit trail persisted to his_db_sync_history on the surviving database.
 */
export class DbFailoverController {
  private readonly policy: FailoverPolicyConfig;
  private readonly deps: FailoverControllerDeps;
  private readonly probeFn: (
    pool: Pool | null,
    role: "primary" | "fallback"
  ) => Promise<DbHealthProbeResult>;

  private haState: HaDbState = "PRIMARY_NEON";
  private neonLastProbe: DbHealthProbeResult | null = null;
  private supabaseLastProbe: DbHealthProbeResult | null = null;
  private consecutivePrimaryFailures = 0;
  private consecutivePrimaryHealthy = 0;
  private lastTransitionAtMs: number | null = null;
  private lastFailoverAtMs: number | null = null;
  private lastFailoverReason: string | null = null;
  private lastFailoverCategory: DbHealthCategory | null = null;
  private standbyEnteredAtMs: number | null = null;
  private recentEvents: FailoverTransitionEvent[] = [];
  private evalInFlight: Promise<FailoverEvaluationResult> | null = null;
  private monitorTimer: NodeJS.Timeout | null = null;

  constructor(deps: FailoverControllerDeps) {
    this.deps = deps;
    this.policy = { ...DEFAULT_FAILOVER_POLICY, ...(deps.policy || {}) };
    this.probeFn = deps.customProbe || ((pool, role) => probeDatabaseReadWrite(pool, role));
  }

  getState(): HaDbState {
    return this.haState;
  }

  getSingleWriterDb(): "primary" | "fallback" | "none" {
    if (this.haState === "PRIMARY_NEON") {
      return this.deps.getPrimaryPool() ? "primary" : this.deps.getFallbackPool() ? "fallback" : "none";
    }
    if (
      this.haState === "BACKUP_SUPABASE" ||
      this.haState === "RECOVERING" ||
      this.haState === "VERIFYING"
    ) {
      return this.deps.getFallbackPool() ? "fallback" : "none";
    }
    return "none";
  }

  canWriteToPrimary(): boolean {
    return this.getSingleWriterDb() === "primary";
  }

  canWriteToFallback(): boolean {
    return this.getSingleWriterDb() === "fallback";
  }

  hydrate(data: {
    haState?: HaDbState;
    lastFailoverAtMs?: number | null;
    lastFailoverReason?: string | null;
    standbyEnteredAtMs?: number | null;
  }): void {
    if (data.haState) this.haState = data.haState;
    if (data.lastFailoverAtMs !== undefined) this.lastFailoverAtMs = data.lastFailoverAtMs;
    if (data.lastFailoverReason !== undefined) this.lastFailoverReason = data.lastFailoverReason;
    if (data.standbyEnteredAtMs !== undefined) this.standbyEnteredAtMs = data.standbyEnteredAtMs;
  }

  setStateManual(
    nextState: HaDbState,
    reason: string,
    nowMs = Date.now()
  ): FailoverTransitionEvent | null {
    if (nextState === this.haState) return null;
    const prev = this.haState;
    this.haState = nextState;
    this.lastTransitionAtMs = nowMs;
    if (nextState === "BACKUP_SUPABASE") {
      this.standbyEnteredAtMs = nowMs;
      this.lastFailoverAtMs = nowMs;
      this.lastFailoverReason = reason;
      this.consecutivePrimaryHealthy = 0;
    } else if (nextState === "PRIMARY_NEON") {
      this.standbyEnteredAtMs = null;
      this.consecutivePrimaryFailures = 0;
    }
    const evt = this.recordEvent({
      atMs: nowMs,
      fromState: prev,
      toState: nextState,
      eventType: "manual_switch",
      category: nextState === "PRIMARY_NEON" ? "healthy" : this.lastFailoverCategory || "healthy",
      reason,
      detail: `Chuyển trạng thái thủ công: ${prev} -> ${nextState}.`,
      standbyHealthy: this.supabaseLastProbe ? this.supabaseLastProbe.canRead && this.supabaseLastProbe.canWrite : null,
      checksPerformed: 0,
    });
    void this.persistTransition(evt);
    return evt;
  }

  getSnapshot(nowMs = Date.now()): FailoverEngineSnapshot {
    const dwellElapsed =
      this.standbyEnteredAtMs && this.haState !== "PRIMARY_NEON"
        ? Math.max(0, nowMs - this.standbyEnteredAtMs)
        : this.policy.minStandbyDwellMs;
    const standbyDwellRemainingMs =
      this.haState === "BACKUP_SUPABASE" && this.standbyEnteredAtMs
        ? Math.max(0, this.policy.minStandbyDwellMs - dwellElapsed)
        : 0;

    return {
      haState: this.haState,
      singleWriterDb: this.getSingleWriterDb(),
      neonCategory: this.neonLastProbe?.category || "healthy",
      supabaseCategory: this.supabaseLastProbe?.category || "healthy",
      neonLastProbe: this.neonLastProbe,
      supabaseLastProbe: this.supabaseLastProbe,
      consecutivePrimaryFailures: this.consecutivePrimaryFailures,
      consecutivePrimaryHealthy: this.consecutivePrimaryHealthy,
      lastTransitionAtMs: this.lastTransitionAtMs,
      lastFailoverAtMs: this.lastFailoverAtMs,
      lastFailoverReason: this.lastFailoverReason,
      lastFailoverCategory: this.lastFailoverCategory,
      standbyEnteredAtMs: this.standbyEnteredAtMs,
      standbyDwellRemainingMs,
      recentEvents: [...this.recentEvents],
    };
  }

  private recordEvent(
    input: Omit<FailoverTransitionEvent, "id" | "consecutiveFailures" | "consecutiveHealthy">
  ): FailoverTransitionEvent {
    const evt: FailoverTransitionEvent = {
      id: `fo_${input.atMs}_${crypto.randomBytes(3).toString("hex")}`,
      consecutiveFailures: this.consecutivePrimaryFailures,
      consecutiveHealthy: this.consecutivePrimaryHealthy,
      ...input,
    };
    this.recentEvents.unshift(evt);
    if (this.recentEvents.length > this.policy.maxHistoryEntries) {
      this.recentEvents.length = this.policy.maxHistoryEntries;
    }
    return evt;
  }

  private persistQueue: Promise<void> = Promise.resolve();

  private persistTransition(evt: FailoverTransitionEvent): Promise<void> {
    const task = async () => {
      const targetPool =
        evt.toState === "BACKUP_SUPABASE" || evt.toState === "RECOVERING" || evt.toState === "VERIFYING"
          ? this.deps.getFallbackPool()
          : this.deps.getPrimaryPool() || this.deps.getFallbackPool();

      if (targetPool) {
        await persistAuditEntry(targetPool, {
          id: evt.id,
          direction: evt.toState === "PRIMARY_NEON" ? "fallback_to_primary" : "primary_to_fallback",
          startedAtMs: evt.atMs,
          finishedAtMs: evt.atMs,
          durationMs: 0,
          actorId: "SYS-FAILOVER",
          actorName: "Bộ giám sát Automatic Failover",
          status: evt.eventType,
          groups: [],
          beforeCounts: { haState: evt.fromState },
          afterCounts: { haState: evt.toState },
          summary: {
            totalScanned: evt.checksPerformed,
            totalUpserted: 0,
            totalSkipped: 0,
            totalDeleted: 0,
            totalConflictsHandled: 0,
            eventType: evt.eventType,
            category: evt.category,
            consecutiveFailures: evt.consecutiveFailures,
            consecutiveHealthy: evt.consecutiveHealthy,
            standbyHealthy: evt.standbyHealthy,
          },
          snapshotId: null,
          errorMessage: evt.eventType.includes("failover") || evt.eventType === "both_dbs_failed" ? evt.detail : null,
          conflicts: [],
          verification: {
            passed: evt.eventType !== "both_dbs_failed",
            checks: [
              { name: "Phân loại nguyên nhân", ok: true, detail: evt.category },
              { name: "Số lần kiểm tra xác nhận", ok: evt.checksPerformed > 0, detail: `${evt.checksPerformed} lần` },
            ],
          },
        } as never).catch(() => {});
      }

      if (this.deps.onPersistState) {
        await Promise.resolve(this.deps.onPersistState(this.getSnapshot(evt.atMs))).catch(() => {});
      }
    };
    this.persistQueue = this.persistQueue.then(task, task);
    return this.persistQueue;
  }

  /**
   * Called when a runtime error occurs on the active Neon connection.
   * Serializes concurrent evaluations so a burst of failing requests doesn't
   * falsely inflate consecutive failure counters or trigger duplicate failovers.
   */
  async reportPrimaryError(
    err: unknown,
    sourceContext = "runtime_query",
    nowMs = Date.now()
  ): Promise<FailoverEvaluationResult> {
    const classified = classifyDatabaseError(err);

    // Query/constraint/SQL errors NEVER trigger failover!
    if (!classified.failoverEligible) {
      return {
        classified,
        haState: this.haState,
        failedOver: false,
        reason: classified.summaryVi,
        checksPerformed: 0,
      };
    }

    // Already on Standby/Recovering/Verifying/Failed -> don't re-enter failover
    if (this.haState !== "PRIMARY_NEON") {
      return {
        classified,
        haState: this.haState,
        failedOver: false,
        reason: `Hệ thống đang ở trạng thái ${this.haState}.`,
        checksPerformed: 0,
      };
    }

    if (!this.deps.isAutoMode() || !this.deps.getFallbackPool()) {
      return {
        classified,
        haState: this.haState,
        failedOver: false,
        reason: !this.deps.isAutoMode()
          ? "Chế độ tự động chuyển đổi đang tắt."
          : "Chưa cấu hình cơ sở dữ liệu dự phòng Supabase.",
        checksPerformed: 0,
      };
    }

    if (this.evalInFlight) {
      return this.evalInFlight;
    }

    this.evalInFlight = this.runConfirmedEvaluation(classified, sourceContext, nowMs).finally(() => {
      this.evalInFlight = null;
    });
    return this.evalInFlight;
  }

  private async runConfirmedEvaluation(
    initialError: ClassifiedDbError,
    sourceContext: string,
    nowMs: number
  ): Promise<FailoverEvaluationResult> {
    const pPool = this.deps.getPrimaryPool();
    const fbPool = this.deps.getFallbackPool();

    // Anti-flapping cooldown check
    if (
      this.lastTransitionAtMs &&
      nowMs - this.lastTransitionAtMs < this.policy.transitionCooldownMs
    ) {
      const evt = this.recordEvent({
        atMs: nowMs,
        fromState: this.haState,
        toState: this.haState,
        eventType: "failover_blocked_flapping",
        category: initialError.category,
        reason: `${sourceContext}: cooldown_active`,
        detail: "Đang trong thời gian chờ chống chuyển đổi liên tục (cooldown).",
        standbyHealthy: null,
        checksPerformed: 0,
      });
      await this.persistTransition(evt);
      return {
        classified: initialError,
        haState: this.haState,
        failedOver: false,
        reason: evt.detail,
        checksPerformed: 0,
      };
    }

    // Never failover on a single check: record this failure and run retry + R/W verification probe(s)
    this.consecutivePrimaryFailures += 1;
    this.consecutivePrimaryHealthy = 0;

    let checksPerformed = 0;
    let latestPrimaryProbe: DbHealthProbeResult | null = null;
    const neededThreshold =
      initialError.category === "quota_exceeded" ||
      initialError.category === "auth_error" ||
      initialError.category === "write_failure"
        ? this.policy.hardFailureConfirmChecks
        : this.policy.failureThreshold;

    const maxExtraProbes = Math.max(1, this.policy.probeRetryCount);
    for (let i = 0; i < maxExtraProbes; i++) {
      if (this.policy.probeRetryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.policy.probeRetryDelayMs));
      }
      checksPerformed += 1;
      latestPrimaryProbe = await this.probeFn(pPool, "primary");
      this.neonLastProbe = latestPrimaryProbe;

      if (latestPrimaryProbe.reachable && latestPrimaryProbe.canRead && latestPrimaryProbe.canWrite) {
        // Neon recovered on retry! Do NOT failover — reset failure counter!
        this.consecutivePrimaryFailures = 0;
        this.consecutivePrimaryHealthy = 1;
        return {
          classified: {
            category: "healthy",
            code: null,
            failoverEligible: false,
            retryable: false,
            severity: "info",
            summaryVi: "Neon đã phản hồi bình thường sau khi thử lại (lỗi tạm thời).",
            rawRedacted: "",
          },
          haState: this.haState,
          failedOver: false,
          reason: "Neon hoạt động lại sau kiểm tra xác nhận — giữ nguyên DB chính.",
          checksPerformed,
        };
      }

      if (latestPrimaryProbe.category !== "healthy" && latestPrimaryProbe.category !== "query_error") {
        this.consecutivePrimaryFailures += 1;
      }

      if (this.consecutivePrimaryFailures >= neededThreshold) {
        break;
      }
    }

    // Still below threshold -> do NOT switch yet
    if (this.consecutivePrimaryFailures < neededThreshold) {
      const evt = this.recordEvent({
        atMs: Date.now(),
        fromState: this.haState,
        toState: this.haState,
        eventType: "failover_blocked_single_check",
        category: latestPrimaryProbe?.category || initialError.category,
        reason: `${sourceContext}: below_threshold (${this.consecutivePrimaryFailures}/${neededThreshold})`,
        detail: `Chưa đủ ngưỡng xác nhận (${this.consecutivePrimaryFailures}/${neededThreshold}) để chuyển sang Supabase.`,
        standbyHealthy: null,
        checksPerformed,
      });
      await this.persistTransition(evt);
      return {
        classified: initialError,
        haState: this.haState,
        failedOver: false,
        reason: evt.detail,
        checksPerformed,
      };
    }

    // Confirmed Neon failure! Now verify Supabase is healthy & writable BEFORE switching.
    const sbProbe = await this.probeFn(fbPool, "fallback");
    checksPerformed += 1;
    this.supabaseLastProbe = sbProbe;
    const sbHealthy = sbProbe.reachable && sbProbe.canRead && sbProbe.canWrite;
    const finalCategory = latestPrimaryProbe?.category || initialError.category;

    if (!sbHealthy) {
      const prev = this.haState;
      this.haState = "FAILED";
      this.lastTransitionAtMs = Date.now();
      const evt = this.recordEvent({
        atMs: this.lastTransitionAtMs,
        fromState: prev,
        toState: "FAILED",
        eventType: "both_dbs_failed",
        category: finalCategory,
        reason: `neon_${finalCategory}_and_supabase_${sbProbe.category}`,
        detail: `Cả Neon (${finalCategory}) và Supabase (${sbProbe.category}) đều không thể đọc/ghi.`,
        standbyHealthy: false,
        checksPerformed,
      });
      await this.persistTransition(evt);
      if (this.deps.onAlert) {
        await Promise.resolve(this.deps.onAlert(evt)).catch(() => {});
      }
      return {
        classified: initialError,
        haState: this.haState,
        failedOver: false,
        reason: evt.detail,
        checksPerformed,
      };
    }

    // All conditions met -> transition cleanly to BACKUP_SUPABASE (single-writer fenced!)
    const prev = this.haState;
    const transitionAt = Date.now();
    this.haState = "BACKUP_SUPABASE";
    this.standbyEnteredAtMs = transitionAt;
    this.lastTransitionAtMs = transitionAt;
    this.lastFailoverAtMs = transitionAt;
    this.lastFailoverReason = `neon_${finalCategory}`;
    this.lastFailoverCategory = finalCategory;
    this.consecutivePrimaryHealthy = 0;

    const evt = this.recordEvent({
      atMs: transitionAt,
      fromState: prev,
      toState: "BACKUP_SUPABASE",
      eventType: "failover_triggered",
      category: finalCategory,
      reason: `neon_${finalCategory}`,
      detail: `Đã xác nhận sự cố Neon (${finalCategory}, ${this.consecutivePrimaryFailures} lần lỗi) và kiểm tra Supabase đọc/ghi ổn định. Đã chuyển sang Supabase làm DB ghi duy nhất.`,
      standbyHealthy: true,
      checksPerformed,
    });

    if (this.deps.onEnterBackupSupabase) {
      await Promise.resolve(this.deps.onEnterBackupSupabase(evt)).catch(() => {});
    }
    await this.persistTransition(evt);
    if (this.deps.onAlert) {
      await Promise.resolve(this.deps.onAlert(evt)).catch(() => {});
    }

    return {
      classified: {
        ...initialError,
        category: finalCategory,
      },
      haState: this.haState,
      failedOver: true,
      reason: evt.detail,
      checksPerformed,
    };
  }

  /**
   * Periodic health check executed in background or manually by Admin.
   * - In PRIMARY_NEON: verifies Neon R/W and counts consecutive failures safely.
   * - In BACKUP_SUPABASE / FAILED: probes Neon recovery with anti-flapping dwell time.
   */
  async runHealthCheckCycle(
    trigger = "monitor_tick",
    nowMs = Date.now()
  ): Promise<{
    neon: DbHealthProbeResult;
    supabase: DbHealthProbeResult;
    haState: HaDbState;
    transitioned: boolean;
    event: FailoverTransitionEvent | null;
  }> {
    const pPool = this.deps.getPrimaryPool();
    const fbPool = this.deps.getFallbackPool();

    const [neonProbe, sbProbe] = await Promise.all([
      this.probeFn(pPool, "primary"),
      this.probeFn(fbPool, "fallback"),
    ]);
    this.neonLastProbe = neonProbe;
    this.supabaseLastProbe = sbProbe;

    const neonOk = neonProbe.reachable && neonProbe.canRead && neonProbe.canWrite;
    const sbOk = sbProbe.reachable && sbProbe.canRead && sbProbe.canWrite;

    if (this.haState === "PRIMARY_NEON") {
      if (neonOk) {
        this.consecutivePrimaryFailures = 0;
        this.consecutivePrimaryHealthy += 1;
        return { neon: neonProbe, supabase: sbProbe, haState: this.haState, transitioned: false, event: null };
      }
      // Neon failed health check -> pass the exact classified probe result into confirmed evaluation (never switches on 1 blip!)
      const probeClassified: ClassifiedDbError = {
        category: neonProbe.category,
        code: neonProbe.errorCode,
        failoverEligible: neonProbe.category !== "healthy" && neonProbe.category !== "query_error",
        retryable:
          neonProbe.category === "transient_disconnect" ||
          neonProbe.category === "paused_or_suspended",
        severity:
          neonProbe.category === "transient_disconnect" ? "warning" : "critical",
        summaryVi: neonProbe.summaryVi,
        rawRedacted: neonProbe.summaryVi,
      };
      if (!probeClassified.failoverEligible) {
        return { neon: neonProbe, supabase: sbProbe, haState: this.haState, transitioned: false, event: null };
      }
      if (!this.deps.isAutoMode() || !this.deps.getFallbackPool()) {
        return { neon: neonProbe, supabase: sbProbe, haState: this.haState, transitioned: false, event: null };
      }
      const evalRes = this.evalInFlight
        ? await this.evalInFlight
        : await (this.evalInFlight = this.runConfirmedEvaluation(probeClassified, trigger, nowMs).finally(
            () => {
              this.evalInFlight = null;
            }
          ));
      return {
        neon: neonProbe,
        supabase: sbProbe,
        haState: this.haState,
        transitioned: evalRes.failedOver,
        event: this.recentEvents[0] || null,
      };
    }

    // In FAILED state: recover to whichever healthy DB is available (prefer Supabase if pending sync)
    if (this.haState === "FAILED") {
      if (sbOk && (this.deps.hasPendingFallbackSync() || !neonOk)) {
        this.haState = "BACKUP_SUPABASE";
        this.standbyEnteredAtMs = nowMs;
        this.lastTransitionAtMs = nowMs;
        const evt = this.recordEvent({
          atMs: nowMs,
          fromState: "FAILED",
          toState: "BACKUP_SUPABASE",
          eventType: "state_changed",
          category: neonProbe.category,
          reason: "supabase_recovered_from_failed",
          detail: "Supabase đã hoạt động trở lại. Khôi phục phục vụ trên Supabase.",
          standbyHealthy: true,
          checksPerformed: 2,
        });
        await this.persistTransition(evt);
        return { neon: neonProbe, supabase: sbProbe, haState: this.haState, transitioned: true, event: evt };
      }
      if (neonOk && !this.deps.hasPendingFallbackSync()) {
        this.haState = "PRIMARY_NEON";
        this.lastTransitionAtMs = nowMs;
        this.consecutivePrimaryFailures = 0;
        const evt = this.recordEvent({
          atMs: nowMs,
          fromState: "FAILED",
          toState: "PRIMARY_NEON",
          eventType: "state_changed",
          category: "healthy",
          reason: "neon_recovered_from_failed",
          detail: "Neon đã hoạt động trở lại (không có dữ liệu chờ đồng bộ trên Supabase).",
          standbyHealthy: sbOk,
          checksPerformed: 2,
        });
        await this.persistTransition(evt);
        return { neon: neonProbe, supabase: sbProbe, haState: this.haState, transitioned: true, event: evt };
      }
      return { neon: neonProbe, supabase: sbProbe, haState: this.haState, transitioned: false, event: null };
    }

    // In BACKUP_SUPABASE: track consecutive healthy probes + enforce minimum standby dwell time
    if (this.haState === "BACKUP_SUPABASE") {
      if (!neonOk) {
        this.consecutivePrimaryHealthy = 0;
        return { neon: neonProbe, supabase: sbProbe, haState: this.haState, transitioned: false, event: null };
      }
      this.consecutivePrimaryHealthy += 1;
      const dwellOk =
        !this.standbyEnteredAtMs || nowMs - this.standbyEnteredAtMs >= this.policy.minStandbyDwellMs;
      if (this.consecutivePrimaryHealthy >= this.policy.healthyRecoveryThreshold && dwellOk) {
        const evt = this.recordEvent({
          atMs: nowMs,
          fromState: this.haState,
          toState: this.haState,
          eventType: "primary_recovered_detected",
          category: "healthy",
          reason: "neon_stable_recovery_confirmed",
          detail: `Neon đã ổn định qua ${this.consecutivePrimaryHealthy} lần kiểm tra đọc/ghi liên tiếp (giữ Supabase chạy cho tới khi đồng bộ & xác minh xong).`,
          standbyHealthy: sbOk,
          checksPerformed: 2,
        });
        if (this.deps.onPrimaryRecoveredDetected) {
          await Promise.resolve(this.deps.onPrimaryRecoveredDetected(evt, neonProbe)).catch(() => {});
        }
        await this.persistTransition(evt);
        return { neon: neonProbe, supabase: sbProbe, haState: this.haState, transitioned: false, event: evt };
      }
    }

    return { neon: neonProbe, supabase: sbProbe, haState: this.haState, transitioned: false, event: null };
  }

  startMonitor(): void {
    if (this.monitorTimer) return;
    this.monitorTimer = setInterval(() => {
      if (!this.deps.isAutoMode()) return;
      if (!this.deps.getPrimaryPool() || !this.deps.getFallbackPool()) return;
      void this.runHealthCheckCycle("background_monitor").catch(() => {});
    }, this.policy.monitorIntervalMs);
    this.monitorTimer.unref?.();
    console.log(
      `[DbFailoverEngine] HA monitor started (interval=${Math.round(this.policy.monitorIntervalMs / 1000)}s, failureThreshold=${this.policy.failureThreshold}, dwell=${Math.round(this.policy.minStandbyDwellMs / 1000)}s).`
    );
  }

  stopMonitor(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
  }
}

export interface FailoverEvaluationResult {
  classified: ClassifiedDbError;
  haState: HaDbState;
  failedOver: boolean;
  reason: string;
  checksPerformed: number;
}
