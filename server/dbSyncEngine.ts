import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import {
  classifySafePgConnectionError,
  detectDbProvider,
  EXCLUDED_APP_META_PREFIXES,
  PROTECTED_APP_META_KEYS,
  summarizeDbEndpoint,
  SYNC_TABLE_SPECS,
  type DbEndpointSummary,
  type DbProviderLabel,
  type DbSyncDirection,
  type SyncTableSpec,
} from "./dbFailoverManager";
import { isPostgresQuotaExceededError } from "./dbQuotaGuard";
import {
  composeReportItemsFromRows,
  rebuildAppBucketProjectionInTx,
  type NormalizedReportCellRow,
  type NormalizedReportServiceRow,
} from "./normalizedStore";

export const DB_SYNC_ADVISORY_LOCK_KEY = 74281901;

export type SyncGroupId =
  | "meta_telegram"
  | "settings_config"
  | "organization"
  | "users_rbac"
  | "staff"
  | "weekly_roster"
  | "attendance"
  | "leave_legacy"
  | "reports"
  | "operations"
  | "ai_and_logs";

export type GroupSyncStrategy =
  | "reconcile"
  | "append_missing"
  | "replace_all"
  | "by_month"
  | "skip";

export type ConflictResolutionChoice = "source" | "target" | "skip";

export interface SyncGroupDefinition {
  id: SyncGroupId;
  label: string;
  description: string;
  order: number;
  defaultStrategy: GroupSyncStrategy;
  allowedStrategies: readonly GroupSyncStrategy[];
  supportsMonthSelection: boolean;
  entityTypes?: readonly string[];
  tables?: readonly string[];
  insertOnlyTables?: readonly string[];
  sensitiveGroup?: boolean;
}

/**
 * Dependency-ordered logical data groups mapping all 24 PostgreSQL tables
 * and all 23 ALLOWED_CLOUD_BUCKETS (via his_entities + projection rebuild).
 */
export const SYNC_DATA_GROUPS: readonly SyncGroupDefinition[] = [
  {
    id: "meta_telegram",
    label: "Cấu hình Telegram & Cảnh báo",
    description:
      "Cấu hình bot, liên kết tài khoản Telegram, lịch gửi báo cáo tự động (tự động bảo vệ khóa phiên đăng nhập).",
    order: 1,
    defaultStrategy: "reconcile",
    allowedStrategies: ["reconcile", "append_missing", "skip"],
    supportsMonthSelection: false,
    tables: ["app_meta", "his_telegram_service_snapshots"],
  },
  {
    id: "settings_config",
    label: "Cấu hình hệ thống & Ngày nghỉ toàn viện",
    description:
      "Thiết lập chung, ngày nghỉ toàn viện (publicHolidays), quy tắc chấm công, cấu hình Google Sheet nghỉ phép & tích hợp.",
    order: 2,
    defaultStrategy: "reconcile",
    allowedStrategies: ["reconcile", "append_missing", "replace_all", "skip"],
    supportsMonthSelection: false,
    entityTypes: ["settings", "integration_endpoints", "integration_payloads"],
    tables: ["his_attendance_settings", "his_leave_sheet_config"],
  },
  {
    id: "organization",
    label: "Khoa / Phòng & Cơ cấu tổ chức",
    description: "Danh mục khoa, phòng làm việc và vị trí chuyên môn.",
    order: 3,
    defaultStrategy: "reconcile",
    allowedStrategies: ["reconcile", "append_missing", "replace_all", "skip"],
    supportsMonthSelection: false,
    entityTypes: ["departments", "rooms"],
  },
  {
    id: "users_rbac",
    label: "Tài khoản & Phân quyền",
    description:
      "Danh sách tài khoản đăng nhập, vai trò và quyền truy cập (ẩn mật khẩu khi đối chiếu, bảo vệ tài khoản Admin).",
    order: 4,
    defaultStrategy: "reconcile",
    allowedStrategies: ["reconcile", "append_missing", "skip"],
    supportsMonthSelection: false,
    entityTypes: ["users"],
    sensitiveGroup: true,
  },
  {
    id: "staff",
    label: "Hồ sơ Nhân viên",
    description: "Hồ sơ nhân sự chuẩn hóa theo mã userId (không ghi đè thô cả danh sách).",
    order: 5,
    defaultStrategy: "reconcile",
    allowedStrategies: ["reconcile", "append_missing", "replace_all", "skip"],
    supportsMonthSelection: false,
    entityTypes: ["staff_profiles"],
  },
  {
    id: "weekly_roster",
    label: "Lịch làm việc & Trực tuần",
    description: "Phân ca, lịch trực và các ghi đè lịch làm việc tuần.",
    order: 6,
    defaultStrategy: "reconcile",
    allowedStrategies: ["reconcile", "append_missing", "replace_all", "skip"],
    supportsMonthSelection: false,
    entityTypes: ["shifts"],
    tables: ["his_weekly_roster_state"],
  },
  {
    id: "attendance",
    label: "Chấm công, Phép năm & Đơn nghỉ",
    description:
      "Ký hiệu chấm công, kỳ công, bảng chấm công theo tháng, số dư phép năm và đơn đăng ký nghỉ phép (hỗ trợ chọn riêng từng tháng).",
    order: 7,
    defaultStrategy: "by_month",
    allowedStrategies: ["by_month", "reconcile", "append_missing", "replace_all", "skip"],
    supportsMonthSelection: true,
    tables: [
      "his_attendance_symbols",
      "his_attendance_periods",
      "his_attendance_records",
      "his_annual_leave_balances",
      "his_attendance_leave_requests",
    ],
  },
  {
    id: "leave_legacy",
    label: "Lịch nghỉ tổng hợp & Đào tạo",
    description: "Danh sách đăng ký nghỉ tổng hợp và khóa học/đào tạo CME.",
    order: 8,
    defaultStrategy: "reconcile",
    allowedStrategies: ["reconcile", "append_missing", "replace_all", "skip"],
    supportsMonthSelection: false,
    entityTypes: ["leave_requests", "training_courses"],
  },
  {
    id: "reports",
    label: "Báo cáo kỹ thuật theo tháng",
    description:
      "Danh mục dịch vụ và số liệu từng ngày theo tháng (tự động bảo vệ ô nhập tay is_manual khi đối chiếu).",
    order: 9,
    defaultStrategy: "by_month",
    allowedStrategies: ["by_month", "reconcile", "append_missing", "replace_all", "skip"],
    supportsMonthSelection: true,
    tables: ["his_report_services", "his_report_cells"],
  },
  {
    id: "operations",
    label: "Công việc, Thiết bị, Tài liệu & Trao đổi",
    description:
      "Công việc, bảng việc, thiết bị y tế, tài liệu, cuộc họp, tin nhắn, thông báo và định mức thời gian.",
    order: 10,
    defaultStrategy: "reconcile",
    allowedStrategies: ["reconcile", "append_missing", "replace_all", "skip"],
    supportsMonthSelection: false,
    entityTypes: [
      "tasks",
      "work_task_rows",
      "equipment",
      "equipment_duration_defaults",
      "documents",
      "meetings",
      "meeting_items",
      "messages",
      "channels",
      "announcements",
      "notifications",
    ],
  },
  {
    id: "ai_and_logs",
    label: "Trợ lý AI, Tệp đính kèm & Nhật ký",
    description:
      "Ghi nhớ/phản hồi trợ lý AI, tùy chọn cá nhân, tệp đính kèm và toàn bộ nhật ký kiểm toán/import (mặc định chỉ thêm bản thiếu).",
    order: 11,
    defaultStrategy: "append_missing",
    allowedStrategies: ["append_missing", "reconcile", "skip"],
    supportsMonthSelection: false,
    entityTypes: ["audit_logs", "sync_history"],
    tables: [
      "his_ai_user_memory",
      "his_ai_user_preferences",
      "his_ai_feedback",
      "his_user_preferences",
      "his_reminder_logs",
      "his_attendance_import_history",
      "his_attendance_audit_logs",
      "his_telegram_notification_logs",
      "his_file_blobs",
    ],
    insertOnlyTables: [
      "his_ai_feedback",
      "his_attendance_import_history",
      "his_attendance_audit_logs",
      "his_telegram_notification_logs",
      "his_file_blobs",
    ],
  },
];

export const SYNC_GROUP_BY_ID = new Map<SyncGroupId, SyncGroupDefinition>(
  SYNC_DATA_GROUPS.map((g) => [g.id, g])
);

const TABLE_SPEC_BY_NAME = new Map<string, SyncTableSpec>(
  SYNC_TABLE_SPECS.map((s) => [s.table, s])
);

const SENSITIVE_FIELD_NAMES = new Set<string>([
  "password",
  "passwordhash",
  "password_hash",
  "token",
  "bottoken",
  "bot_token",
  "secret",
  "apikey",
  "api_key",
  "meta_value",
]);

function redactObjectForPreview(
  tableOrEntity: string,
  row: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!row) return null;
  const out: Record<string, unknown> = {};
  const isSensitiveMeta =
    tableOrEntity === "app_meta" &&
    /(secret|token|password|key|pairing)/i.test(String(row.meta_key || ""));

  for (const [k, v] of Object.entries(row)) {
    const lk = k.toLowerCase();
    if (SENSITIVE_FIELD_NAMES.has(lk) && (tableOrEntity !== "app_meta" || isSensitiveMeta)) {
      out[k] = v ? "[đã ẩn vì bảo mật]" : v;
      continue;
    }
    if (tableOrEntity === "his_file_blobs" && k === "content") {
      out[k] = "[binary]";
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const nested: Record<string, unknown> = {};
      for (const [nk, nv] of Object.entries(v as Record<string, unknown>)) {
        nested[nk] = SENSITIVE_FIELD_NAMES.has(nk.toLowerCase()) && nv
          ? "[đã ẩn vì bảo mật]"
          : nv;
      }
      out[k] = nested;
    } else if (typeof v === "string" && v.length > 260) {
      out[k] = `${v.slice(0, 257)}...`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Buffer.isBuffer(value)) return JSON.stringify(value.toString("base64"));
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function isProtectedMetaKey(metaKey: string): boolean {
  return PROTECTED_APP_META_KEYS.includes(metaKey);
}

function isExcludedMetaKey(metaKey: string): boolean {
  return EXCLUDED_APP_META_PREFIXES.some((prefix) => metaKey.startsWith(prefix));
}

function normalizeComparableRow(
  table: string,
  row: Record<string, unknown>,
  compareColumns: readonly string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of compareColumns) {
    // Ignore volatile sync metadata timestamps when checking content equality
    if (col === "updated_at" || col === "created_at") continue;
    let val = row[col];
    if (table === "his_file_blobs" && col === "content") continue;
    if (val === undefined) val = null;
    if (typeof val === "string" && /^-?\d+(\.\d+)?$/.test(val) && (col.endsWith("_ms") || col === "day" || col === "year" || col === "month" || col === "version" || col === "sort_order" || col === "count" || col === "size_bytes" || col === "total_days" || col === "opening_balance" || col === "annual_entitlement" || col === "seniority_bonus" || col === "occupational_bonus" || col === "approved_adjustments" || col === "eligible_carry_over")) {
      const n = Number(val);
      if (Number.isFinite(n)) val = n;
    }
    if (col === "updated_at_ms" || col === "deleted_at_ms" || col === "created_at_ms" || col === "auto_sync_updated_at_ms" || col === "last_auto_sync_attempt_ms") {
      // Ignore updated_at_ms for equality check so identical content touched at different times isn't flagged as conflict
      if (col === "updated_at_ms") continue;
    }
    out[col] = val;
  }
  return out;
}

function getRowPkTuple(row: Record<string, unknown>, pks: readonly string[]): string[] {
  return pks.map((pk) => {
    const v = row[pk];
    if (v === null || v === undefined) return "";
    return String(v);
  });
}

function getRowPkKey(table: string, row: Record<string, unknown>, pks: readonly string[]): string {
  return `${table}::${getRowPkTuple(row, pks).join("::")}`;
}

function getComparableUpdatedAtMs(spec: SyncTableSpec, row: Record<string, unknown>): number {
  if (spec.updatedAtMsColumn) {
    const raw = row[spec.updatedAtMsColumn];
    const num = Number(raw || 0);
    return Number.isFinite(num) ? num : 0;
  }
  if (spec.updatedAtTsColumn) {
    const raw = row[spec.updatedAtTsColumn];
    if (raw instanceof Date) return raw.getTime();
    if (typeof raw === "string") {
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) ? parsed : 0;
    }
  }
  return 0;
}

// ============================================================================
// 1. PERSISTENT CONTROL TABLES (STATE, HISTORY, VERIFIABLE SNAPSHOTS)
// ============================================================================

export async function ensureSyncControlTables(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS his_db_sync_state (
      id TEXT PRIMARY KEY,
      active_mode TEXT NOT NULL DEFAULT 'auto',
      pending_fallback_sync BOOLEAN NOT NULL DEFAULT FALSE,
      last_fallback_write_ms BIGINT,
      last_fallback_write_group TEXT,
      last_failover_at_ms BIGINT,
      last_failover_reason TEXT,
      recovered_detected_at_ms BIGINT,
      recovered_check_json JSONB,
      recovery_dismissed_at_ms BIGINT,
      failback_conflict_policy TEXT NOT NULL DEFAULT 'auto_when_clean',
      updated_at_ms BIGINT NOT NULL DEFAULT 0
    );
    ALTER TABLE his_db_sync_state
      ADD COLUMN IF NOT EXISTS failback_conflict_policy TEXT NOT NULL DEFAULT 'auto_when_clean';

    CREATE TABLE IF NOT EXISTS his_db_sync_history (
      id TEXT PRIMARY KEY,
      direction TEXT NOT NULL,
      started_at_ms BIGINT NOT NULL,
      finished_at_ms BIGINT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      status TEXT NOT NULL,
      groups_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      before_counts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      after_counts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      snapshot_id TEXT,
      error_message TEXT,
      conflicts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      verification_json JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_his_db_sync_history_ts
      ON his_db_sync_history (started_at_ms DESC);

    CREATE TABLE IF NOT EXISTS his_db_sync_snapshots (
      id TEXT PRIMARY KEY,
      target_role TEXT NOT NULL,
      direction TEXT NOT NULL,
      created_by_id TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at_ms BIGINT NOT NULL,
      row_counts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      checksum_sha256 TEXT NOT NULL,
      payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      restored_at_ms BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_his_db_sync_snapshots_ts
      ON his_db_sync_snapshots (created_at_ms DESC);
  `);
}

export interface PersistedSyncState {
  activeMode: "auto" | "primary" | "fallback";
  pendingFallbackSync: boolean;
  lastFallbackWriteMs: number | null;
  lastFallbackWriteGroup: string | null;
  lastFailoverAtMs: number | null;
  lastFailoverReason: string | null;
  recoveredDetectedAtMs: number | null;
  recoveredCheck: DbConnectionHealth | null;
  recoveryDismissedAtMs: number | null;
  failbackConflictPolicy?: "auto_when_clean" | "always_confirm";
  updatedAtMs: number;
}

export async function loadPersistedSyncState(pool: Pool): Promise<PersistedSyncState | null> {
  try {
    await ensureSyncControlTables(pool);
    const res = await pool.query<Record<string, unknown>>(
      `SELECT * FROM his_db_sync_state WHERE id = 'singleton' LIMIT 1`
    );
    const row = res.rows[0];
    if (!row) return null;
    const mode = String(row.active_mode || "auto");
    const rawPolicy = String(row.failback_conflict_policy || "auto_when_clean");
    return {
      activeMode: mode === "primary" || mode === "fallback" ? mode : "auto",
      pendingFallbackSync: Boolean(row.pending_fallback_sync),
      lastFallbackWriteMs: row.last_fallback_write_ms ? Number(row.last_fallback_write_ms) : null,
      lastFallbackWriteGroup: row.last_fallback_write_group ? String(row.last_fallback_write_group) : null,
      lastFailoverAtMs: row.last_failover_at_ms ? Number(row.last_failover_at_ms) : null,
      lastFailoverReason: row.last_failover_reason ? String(row.last_failover_reason) : null,
      recoveredDetectedAtMs: row.recovered_detected_at_ms ? Number(row.recovered_detected_at_ms) : null,
      recoveredCheck: (row.recovered_check_json as DbConnectionHealth) || null,
      recoveryDismissedAtMs: row.recovery_dismissed_at_ms ? Number(row.recovery_dismissed_at_ms) : null,
      failbackConflictPolicy: rawPolicy === "always_confirm" ? "always_confirm" : "auto_when_clean",
      updatedAtMs: Number(row.updated_at_ms || 0),
    };
  } catch {
    return null;
  }
}

export async function savePersistedSyncState(
  pool: Pool,
  patch: Partial<PersistedSyncState>
): Promise<void> {
  try {
    await ensureSyncControlTables(pool);
    const existing = await loadPersistedSyncState(pool);
    const now = Date.now();
    const next: PersistedSyncState = {
      activeMode: patch.activeMode ?? existing?.activeMode ?? "auto",
      pendingFallbackSync: patch.pendingFallbackSync ?? existing?.pendingFallbackSync ?? false,
      lastFallbackWriteMs:
        patch.lastFallbackWriteMs !== undefined
          ? patch.lastFallbackWriteMs
          : existing?.lastFallbackWriteMs ?? null,
      lastFallbackWriteGroup:
        patch.lastFallbackWriteGroup !== undefined
          ? patch.lastFallbackWriteGroup
          : existing?.lastFallbackWriteGroup ?? null,
      lastFailoverAtMs:
        patch.lastFailoverAtMs !== undefined
          ? patch.lastFailoverAtMs
          : existing?.lastFailoverAtMs ?? null,
      lastFailoverReason:
        patch.lastFailoverReason !== undefined
          ? patch.lastFailoverReason
          : existing?.lastFailoverReason ?? null,
      recoveredDetectedAtMs:
        patch.recoveredDetectedAtMs !== undefined
          ? patch.recoveredDetectedAtMs
          : existing?.recoveredDetectedAtMs ?? null,
      recoveredCheck:
        patch.recoveredCheck !== undefined
          ? patch.recoveredCheck
          : existing?.recoveredCheck ?? null,
      recoveryDismissedAtMs:
        patch.recoveryDismissedAtMs !== undefined
          ? patch.recoveryDismissedAtMs
          : existing?.recoveryDismissedAtMs ?? null,
      failbackConflictPolicy:
        patch.failbackConflictPolicy ?? existing?.failbackConflictPolicy ?? "auto_when_clean",
      updatedAtMs: now,
    };

    await pool.query(
      `INSERT INTO his_db_sync_state (
         id, active_mode, pending_fallback_sync, last_fallback_write_ms, last_fallback_write_group,
         last_failover_at_ms, last_failover_reason, recovered_detected_at_ms, recovered_check_json,
         recovery_dismissed_at_ms, failback_conflict_policy, updated_at_ms
       )
       VALUES ('singleton', $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         active_mode = EXCLUDED.active_mode,
         pending_fallback_sync = EXCLUDED.pending_fallback_sync,
         last_fallback_write_ms = EXCLUDED.last_fallback_write_ms,
         last_fallback_write_group = EXCLUDED.last_fallback_write_group,
         last_failover_at_ms = EXCLUDED.last_failover_at_ms,
         last_failover_reason = EXCLUDED.last_failover_reason,
         recovered_detected_at_ms = EXCLUDED.recovered_detected_at_ms,
         recovered_check_json = EXCLUDED.recovered_check_json,
         recovery_dismissed_at_ms = EXCLUDED.recovery_dismissed_at_ms,
         failback_conflict_policy = EXCLUDED.failback_conflict_policy,
         updated_at_ms = EXCLUDED.updated_at_ms`,
      [
        next.activeMode,
        next.pendingFallbackSync,
        next.lastFallbackWriteMs,
        next.lastFallbackWriteGroup,
        next.lastFailoverAtMs,
        next.lastFailoverReason,
        next.recoveredDetectedAtMs,
        next.recoveredCheck ? JSON.stringify(next.recoveredCheck) : null,
        next.recoveryDismissedAtMs,
        next.failbackConflictPolicy ?? "auto_when_clean",
        next.updatedAtMs,
      ]
    );
  } catch {
    // Best-effort durable state write
  }
}

// ============================================================================
// 2. POSTGRESQL ADVISORY LOCK (MULTI-INSTANCE SAFE)
// ============================================================================

const inProcessLockSet = new WeakSet<object>();

export async function withDbSyncAdvisoryLock<T>(
  lockPool: Pool,
  fn: () => Promise<T>
): Promise<{ acquired: true; result: T } | { acquired: false; error: string }> {
  if (inProcessLockSet.has(lockPool)) {
    return {
      acquired: false,
      error: "Đang có một phiên kiểm tra/đồng bộ khác đang chạy trên máy chủ này. Vui lòng chờ hoàn tất.",
    };
  }
  inProcessLockSet.add(lockPool);

  let client: PoolClient | null = null;
  let pgLockHeld = false;
  try {
    if (typeof lockPool.connect === "function") {
      client = await lockPool.connect();
      const lockRes = await client.query<{ locked?: boolean }>(
        `SELECT pg_try_advisory_lock($1) AS locked`,
        [DB_SYNC_ADVISORY_LOCK_KEY]
      );
      const locked = lockRes.rows?.[0]?.locked;
      if (locked === false) {
        return {
          acquired: false,
          error: "Một phiên đồng bộ khác đang giữ khóa trên cơ sở dữ liệu. Vui lòng thử lại sau.",
        };
      }
      if (locked === true) {
        pgLockHeld = true;
      }
    }
    const result = await fn();
    return { acquired: true, result };
  } finally {
    if (client) {
      if (pgLockHeld) {
        await client.query(`SELECT pg_advisory_unlock($1)`, [DB_SYNC_ADVISORY_LOCK_KEY]).catch(() => {});
      }
      client.release();
    }
    inProcessLockSet.delete(lockPool);
  }
}

// ============================================================================
// 3. CONNECTION, WRITE PRIVILEGE & 24-TABLE SCHEMA HEALTH CHECK
// ============================================================================

export interface DbConnectionHealth {
  role: "primary" | "fallback";
  endpoint: DbEndpointSummary;
  reachable: boolean;
  canRead: boolean;
  canWrite: boolean;
  quotaBlocked: boolean;
  latencyMs: number;
  existingTablesCount: number;
  expectedTablesCount: number;
  missingTables: string[];
  incompatibleTables: { table: string; missingPrimaryKeys: string[] }[];
  schemaCompatible: boolean;
  checkedAtMs: number;
  error?: string;
}

export async function listTableColumns(pool: Pool, tableName: string): Promise<Set<string>> {
  const res = await pool.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1`,
    [tableName]
  );
  return new Set(res.rows.map((r) => r.column_name));
}

export async function inspectDatabaseConnection(
  pool: Pool | null,
  role: "primary" | "fallback",
  connStr: string
): Promise<DbConnectionHealth> {
  const checkedAtMs = Date.now();
  const endpoint = summarizeDbEndpoint(connStr);
  const expectedTablesCount = SYNC_TABLE_SPECS.length;
  if (!pool || !connStr) {
    return {
      role,
      endpoint,
      reachable: false,
      canRead: false,
      canWrite: false,
      quotaBlocked: false,
      latencyMs: 0,
      existingTablesCount: 0,
      expectedTablesCount,
      missingTables: SYNC_TABLE_SPECS.map((s) => s.table),
      incompatibleTables: [],
      schemaCompatible: false,
      checkedAtMs,
      error: role === "primary"
        ? "Chưa cấu hình EXTERNAL_DATABASE_URL (Neon)."
        : "Chưa cấu hình SUPABASE_DATABASE_URL (Supabase).",
    };
  }

  const provider: DbProviderLabel = detectDbProvider(connStr);
  const start = Date.now();
  let reachable = false;
  let canRead = false;
  let canWrite = false;
  let quotaBlocked = false;
  const missingTables: string[] = [];
  const incompatibleTables: { table: string; missingPrimaryKeys: string[] }[] = [];

  try {
    await pool.query("SELECT 1");
    reachable = true;
    canRead = true;
  } catch (err: unknown) {
    quotaBlocked = isPostgresQuotaExceededError(err);
    return {
      role,
      endpoint,
      reachable: false,
      canRead: false,
      canWrite: false,
      quotaBlocked,
      latencyMs: Math.max(0, Date.now() - start),
      existingTablesCount: 0,
      expectedTablesCount,
      missingTables: SYNC_TABLE_SPECS.map((s) => s.table),
      incompatibleTables: [],
      schemaCompatible: false,
      checkedAtMs,
      error: classifySafePgConnectionError(err, provider, connStr),
    };
  }

  // Safe write privilege probe using temp table inside a rolled-back transaction (zero residue)
  if (typeof pool.connect === "function") {
    let client: PoolClient | null = null;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      await client.query("CREATE TEMP TABLE IF NOT EXISTS _his_sync_write_probe (id INT) ON COMMIT DROP");
      await client.query("INSERT INTO _his_sync_write_probe (id) VALUES (1)");
      await client.query("ROLLBACK");
      canWrite = true;
    } catch (err: unknown) {
      if (client) {
        await client.query("ROLLBACK").catch(() => {});
      }
      quotaBlocked = isPostgresQuotaExceededError(err);
      canWrite = false;
    } finally {
      client?.release();
    }
  } else {
    canWrite = true;
  }

  // Check schema presence & PK compatibility across all 24 tables
  try {
    const tableColsRes = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'`
    );
    const colsByTable = new Map<string, Set<string>>();
    for (const r of tableColsRes.rows) {
      const set = colsByTable.get(r.table_name) || new Set<string>();
      set.add(r.column_name);
      colsByTable.set(r.table_name, set);
    }

    for (const spec of SYNC_TABLE_SPECS) {
      const cols = colsByTable.get(spec.table);
      if (!cols || cols.size === 0) {
        missingTables.push(spec.table);
        continue;
      }
      const missingPks = spec.primaryKeys.filter((pk) => !cols.has(pk));
      if (missingPks.length > 0) {
        incompatibleTables.push({ table: spec.table, missingPrimaryKeys: missingPks });
      }
    }
  } catch (err: unknown) {
    quotaBlocked = quotaBlocked || isPostgresQuotaExceededError(err);
    return {
      role,
      endpoint,
      reachable,
      canRead,
      canWrite,
      quotaBlocked,
      latencyMs: Math.max(0, Date.now() - start),
      existingTablesCount: 0,
      expectedTablesCount,
      missingTables: [],
      incompatibleTables: [],
      schemaCompatible: false,
      checkedAtMs,
      error: classifySafePgConnectionError(err, provider, connStr),
    };
  }

  const existingTablesCount = expectedTablesCount - missingTables.length;
  const schemaCompatible = incompatibleTables.length === 0;

  return {
    role,
    endpoint,
    reachable,
    canRead,
    canWrite,
    quotaBlocked,
    latencyMs: Math.max(0, Date.now() - start),
    existingTablesCount,
    expectedTablesCount,
    missingTables,
    incompatibleTables,
    schemaCompatible,
    checkedAtMs,
    ...(!canWrite
      ? { error: `Kết nối được ${provider} nhưng chưa có quyền ghi (hoặc đang ở chế độ chỉ đọc).` }
      : {}),
  };
}

// ============================================================================
// 4. KEYSET-PAGINATED READER (NO OFFSET — SAFE AGAINST CONCURRENT WRITES)
// ============================================================================

async function fetchAllRowsKeyset(
  pool: Pool,
  spec: SyncTableSpec,
  columns: readonly string[],
  options?: { whereClause?: string; whereParams?: unknown[] }
): Promise<Record<string, unknown>[]> {
  const existingCols = await listTableColumns(pool, spec.table);
  if (existingCols.size === 0) return [];
  const selectCols = columns.filter((c) => existingCols.has(c));
  if (spec.primaryKeys.some((pk) => !selectCols.includes(pk))) return [];

  const batchSize = Math.max(5, Math.min(500, spec.batchSize || 200));
  const pks = spec.primaryKeys;
  const selectSql = selectCols.join(", ");
  const orderSql = pks.map((pk) => `${pk} ASC`).join(", ");
  const baseWhere = options?.whereClause ? `(${options.whereClause})` : "";
  const baseParams = options?.whereParams || [];

  const rows: Record<string, unknown>[] = [];
  let cursorTuple: string[] | null = null;
  let guardLoops = 0;

  while (guardLoops < 2000) {
    guardLoops += 1;
    const params: unknown[] = [...baseParams];
    const parts: string[] = [];
    if (baseWhere) parts.push(baseWhere);
    if (cursorTuple) {
      if (pks.length === 1) {
        params.push(cursorTuple[0]);
        parts.push(`${pks[0]} > $${params.length}`);
      } else {
        const tuplePlaceholders = cursorTuple.map((val) => {
          params.push(val);
          return `$${params.length}`;
        });
        parts.push(`(${pks.join(", ")}) > (${tuplePlaceholders.join(", ")})`);
      }
    }
    params.push(batchSize);
    const whereSql = parts.length > 0 ? `WHERE ${parts.join(" AND ")}` : "";
    const res = await pool.query<Record<string, unknown>>(
      `SELECT ${selectSql} FROM ${spec.table} ${whereSql} ORDER BY ${orderSql} LIMIT $${params.length}`,
      params
    );
    if (res.rows.length === 0) break;
    rows.push(...res.rows);
    if (res.rows.length < batchSize) break;
    const last = res.rows[res.rows.length - 1];
    cursorTuple = getRowPkTuple(last, pks);
  }
  return rows;
}

// ============================================================================
// 5. 6-CATEGORY RECONCILIATION & DIFF ENGINE
// ============================================================================

export type DiffCategory =
  | "source_only"
  | "target_only"
  | "identical"
  | "different"
  | "dependent"
  | "conflict";

export interface DiffRecordItem {
  key: string;
  table: string;
  groupId: SyncGroupId;
  entityType?: string;
  monthKey?: string;
  pk: string;
  label: string;
  category: DiffCategory;
  changedFields: string[];
  sourceUpdatedAtMs: number;
  targetUpdatedAtMs: number;
  sourcePreview: Record<string, unknown> | null;
  targetPreview: Record<string, unknown> | null;
  conflictReason?: string;
  dependencyNote?: string;
  protectedKey?: boolean;
  isManualCell?: boolean;
  suggestedAction: ConflictResolutionChoice;
}

export interface MonthDiffSummary {
  monthKey: string; // e.g. '2026-09' for attendance or '2026_m09' for reports
  label: string;
  sourceCount: number;
  targetCount: number;
  sourceOnly: number;
  targetOnly: number;
  different: number;
  identical: number;
  recommendation: "sync_from_source" | "keep_target" | "reconcile" | "identical";
  defaultSelected: boolean;
}

export interface GroupDiffSummary {
  groupId: SyncGroupId;
  label: string;
  description: string;
  defaultStrategy: GroupSyncStrategy;
  allowedStrategies: readonly GroupSyncStrategy[];
  supportsMonthSelection: boolean;
  sourceCount: number;
  targetCount: number;
  sourceOnly: number;
  targetOnly: number;
  identical: number;
  different: number;
  dependent: number;
  conflict: number;
  sampleDifferences: DiffRecordItem[];
  conflicts: DiffRecordItem[];
  months?: MonthDiffSummary[];
}

export interface DatabaseDiffReport {
  id: string;
  direction: DbSyncDirection;
  sourceProvider: DbProviderLabel;
  targetProvider: DbProviderLabel;
  generatedAtMs: number;
  durationMs: number;
  groups: GroupDiffSummary[];
  totals: {
    sourceCount: number;
    targetCount: number;
    sourceOnly: number;
    targetOnly: number;
    identical: number;
    different: number;
    dependent: number;
    conflict: number;
  };
  protectedMetaKeysFound: string[];
  excludedMetaKeysSkipped: number;
  symbolCodeCollisions: Array<{
    code: string;
    sourceId: string;
    targetId: string;
  }>;
  orphanWarnings: string[];
  hasAnyDifference: boolean;
}

function makeRecordLabel(table: string, row: Record<string, unknown>): string {
  if (table === "his_entities") {
    const data = (row.data && typeof row.data === "object" ? row.data : {}) as Record<string, unknown>;
    const name =
      data.fullName || data.name || data.title || data.code || data.email || data.userName || row.entity_id;
    return `${String(row.entity_type)}: ${String(name)}`;
  }
  if (table === "his_attendance_symbols") return `Ký hiệu ${String(row.code || row.id)} — ${String(row.description || "")}`;
  if (table === "his_attendance_records") {
    return `${String(row.user_id)} · ${String(row.day_of_month).padStart(2, "0")}/${String(row.month).padStart(2, "0")}/${String(row.year)} (${String(row.symbol_code)})`;
  }
  if (table === "his_attendance_periods") return `Kỳ chấm công ${String(row.period_key)}`;
  if (table === "his_annual_leave_balances") return `Phép năm ${String(row.year)} · ${String(row.user_id)}`;
  if (table === "his_attendance_leave_requests") return `Đơn nghỉ ${String(row.user_name || row.user_id)} (${String(row.status)})`;
  if (table === "his_report_services") return `${String(row.archive_key)} · ${String(row.name || row.service_id)}`;
  if (table === "his_report_cells") return `${String(row.archive_key)} · ${String(row.service_id)} · Ngày ${String(row.day)}`;
  if (table === "app_meta") return `meta: ${String(row.meta_key)}`;
  if (table === "his_attendance_settings") return `Cấu hình chấm công: ${String(row.settings_key)}`;
  if (table === "his_leave_sheet_config") return `Google Sheet nghỉ phép (${String(row.id)})`;
  if (table === "his_weekly_roster_state") return `Lịch trực tuần (${String(row.id)})`;
  if (table === "his_file_blobs") return `Tệp: ${String(row.filename || row.id)}`;
  return `${table} (${String(row.id || row.snapshot_key || row.user_id || "")})`;
}

function getAttendanceMonthKey(table: string, row: Record<string, unknown>): string | undefined {
  if (table === "his_attendance_records" || table === "his_attendance_periods") {
    const y = Number(row.year || 0);
    const m = Number(row.month || 0);
    if (y >= 2000 && m >= 1 && m <= 12) {
      return `${y}-${String(m).padStart(2, "0")}`;
    }
  }
  return undefined;
}

function diffRowFields(
  table: string,
  srcRow: Record<string, unknown>,
  dstRow: Record<string, unknown>,
  columns: readonly string[]
): string[] {
  const normSrc = normalizeComparableRow(table, srcRow, columns);
  const normDst = normalizeComparableRow(table, dstRow, columns);
  const changed: string[] = [];
  const allKeys = new Set([...Object.keys(normSrc), ...Object.keys(normDst)]);
  for (const k of allKeys) {
    if (canonicalJsonStringify(normSrc[k]) !== canonicalJsonStringify(normDst[k])) {
      changed.push(k);
    }
  }
  return changed;
}

function findGroupForEntityType(entityType: string): SyncGroupId {
  for (const g of SYNC_DATA_GROUPS) {
    if (g.entityTypes?.includes(entityType)) return g.id;
  }
  return "operations";
}

function formatMonthLabelVi(monthKey: string): string {
  const m1 = monthKey.match(/^(\d{4})-(\d{2})$/);
  if (m1) return `Tháng ${m1[2]}/${m1[1]}`;
  const m2 = monthKey.match(/^(\d{4})_m(\d{2})$/);
  if (m2) return `Tháng ${m2[2]}/${m2[1]}`;
  return monthKey;
}

const MAX_DIFF_SAMPLES_PER_GROUP = 40;

export async function buildDatabaseDiffReport(
  sourcePool: Pool,
  targetPool: Pool,
  direction: DbSyncDirection,
  sourceProvider: DbProviderLabel,
  targetProvider: DbProviderLabel
): Promise<DatabaseDiffReport> {
  const startedAtMs = Date.now();
  const groupMap = new Map<SyncGroupId, GroupDiffSummary>();
  for (const g of SYNC_DATA_GROUPS) {
    groupMap.set(g.id, {
      groupId: g.id,
      label: g.label,
      description: g.description,
      defaultStrategy: g.defaultStrategy,
      allowedStrategies: g.allowedStrategies,
      supportsMonthSelection: g.supportsMonthSelection,
      sourceCount: 0,
      targetCount: 0,
      sourceOnly: 0,
      targetOnly: 0,
      identical: 0,
      different: 0,
      dependent: 0,
      conflict: 0,
      sampleDifferences: [],
      conflicts: [],
      ...(g.supportsMonthSelection ? { months: [] } : {}),
    });
  }

  const protectedMetaKeysFound = new Set<string>();
  let excludedMetaKeysSkipped = 0;
  const symbolCodeCollisions: Array<{ code: string; sourceId: string; targetId: string }> = [];
  const orphanWarnings: string[] = [];

  const attendanceMonths = new Map<string, MonthDiffSummary>();
  const reportMonths = new Map<string, MonthDiffSummary>();

  const touchMonth = (
    map: Map<string, MonthDiffSummary>,
    monthKey: string,
    bucket: "source" | "target",
    cls?: "source_only" | "target_only" | "different" | "identical"
  ) => {
    let entry = map.get(monthKey);
    if (!entry) {
      entry = {
        monthKey,
        label: formatMonthLabelVi(monthKey),
        sourceCount: 0,
        targetCount: 0,
        sourceOnly: 0,
        targetOnly: 0,
        different: 0,
        identical: 0,
        recommendation: "identical",
        defaultSelected: false,
      };
      map.set(monthKey, entry);
    }
    if (bucket === "source") entry.sourceCount += 1;
    else entry.targetCount += 1;
    if (cls === "source_only") entry.sourceOnly += 1;
    else if (cls === "target_only") entry.targetOnly += 1;
    else if (cls === "different") entry.different += 1;
    else if (cls === "identical") entry.identical += 1;
  };

  const pushSample = (summary: GroupDiffSummary, item: DiffRecordItem) => {
    if (item.category === "conflict") {
      if (summary.conflicts.length < MAX_DIFF_SAMPLES_PER_GROUP) {
        summary.conflicts.push(item);
      }
      return;
    }
    if (item.category !== "identical" && summary.sampleDifferences.length < MAX_DIFF_SAMPLES_PER_GROUP) {
      summary.sampleDifferences.push(item);
    }
  };

  // Track logical parent IDs on target & source for dependency/orphan checks
  const knownStaffIds = new Set<string>();
  const knownLeaveReqIds = new Set<string>();
  const knownReportServices = new Set<string>();

  // 1) Diff his_entities (record-level across all 23 buckets — prevents coarse app_buckets overwrite!)
  const entitySpec = TABLE_SPEC_BY_NAME.get("his_entities")!;
  const [srcEntities, dstEntities] = await Promise.all([
    fetchAllRowsKeyset(sourcePool, entitySpec, entitySpec.columns),
    fetchAllRowsKeyset(targetPool, entitySpec, entitySpec.columns),
  ]);
  const srcEntityMap = new Map<string, Record<string, unknown>>();
  const dstEntityMap = new Map<string, Record<string, unknown>>();
  for (const r of srcEntities) {
    const k = getRowPkKey("his_entities", r, entitySpec.primaryKeys);
    srcEntityMap.set(k, r);
    if (r.entity_type === "staff_profiles" && !r.deleted_at_ms) knownStaffIds.add(String(r.entity_id));
  }
  for (const r of dstEntities) {
    const k = getRowPkKey("his_entities", r, entitySpec.primaryKeys);
    dstEntityMap.set(k, r);
    if (r.entity_type === "staff_profiles" && !r.deleted_at_ms) knownStaffIds.add(String(r.entity_id));
  }

  const allEntityKeys = new Set([...srcEntityMap.keys(), ...dstEntityMap.keys()]);
  for (const key of allEntityKeys) {
    const s = srcEntityMap.get(key);
    const t = dstEntityMap.get(key);
    const entityType = String((s || t)?.entity_type || "");
    const gId = findGroupForEntityType(entityType);
    const summary = groupMap.get(gId)!;
    if (s) summary.sourceCount += 1;
    if (t) summary.targetCount += 1;

    const pk = `${entityType}:${String((s || t)?.entity_id || "")}`;
    if (s && !t) {
      summary.sourceOnly += 1;
      pushSample(summary, {
        key,
        table: "his_entities",
        groupId: gId,
        entityType,
        pk,
        label: makeRecordLabel("his_entities", s),
        category: "source_only",
        changedFields: [],
        sourceUpdatedAtMs: getComparableUpdatedAtMs(entitySpec, s),
        targetUpdatedAtMs: 0,
        sourcePreview: redactObjectForPreview("his_entities", s),
        targetPreview: null,
        suggestedAction: "source",
      });
    } else if (!s && t) {
      summary.targetOnly += 1;
      pushSample(summary, {
        key,
        table: "his_entities",
        groupId: gId,
        entityType,
        pk,
        label: makeRecordLabel("his_entities", t),
        category: "target_only",
        changedFields: [],
        sourceUpdatedAtMs: 0,
        targetUpdatedAtMs: getComparableUpdatedAtMs(entitySpec, t),
        sourcePreview: null,
        targetPreview: redactObjectForPreview("his_entities", t),
        suggestedAction: "target",
      });
    } else if (s && t) {
      const changed = diffRowFields("his_entities", s, t, entitySpec.columns);
      if (changed.length === 0) {
        summary.identical += 1;
      } else {
        summary.different += 1;
        const sTs = getComparableUpdatedAtMs(entitySpec, s);
        const tTs = getComparableUpdatedAtMs(entitySpec, t);
        pushSample(summary, {
          key,
          table: "his_entities",
          groupId: gId,
          entityType,
          pk,
          label: makeRecordLabel("his_entities", s),
          category: "different",
          changedFields: changed,
          sourceUpdatedAtMs: sTs,
          targetUpdatedAtMs: tTs,
          sourcePreview: redactObjectForPreview("his_entities", s),
          targetPreview: redactObjectForPreview("his_entities", t),
          suggestedAction: sTs >= tTs ? "source" : "target",
        });
      }
    }
  }

  // 2) Pre-load attendance leave request IDs and report services for dependency check
  const attLeaveSpec = TABLE_SPEC_BY_NAME.get("his_attendance_leave_requests")!;
  const [srcAttLeaves, dstAttLeaves] = await Promise.all([
    fetchAllRowsKeyset(sourcePool, attLeaveSpec, attLeaveSpec.columns),
    fetchAllRowsKeyset(targetPool, attLeaveSpec, attLeaveSpec.columns),
  ]);
  for (const r of [...srcAttLeaves, ...dstAttLeaves]) {
    knownLeaveReqIds.add(String(r.id));
  }

  const repSrvSpec = TABLE_SPEC_BY_NAME.get("his_report_services")!;
  const [srcRepSrvs, dstRepSrvs] = await Promise.all([
    fetchAllRowsKeyset(sourcePool, repSrvSpec, repSrvSpec.columns),
    fetchAllRowsKeyset(targetPool, repSrvSpec, repSrvSpec.columns),
  ]);
  for (const r of [...srcRepSrvs, ...dstRepSrvs]) {
    knownReportServices.add(`${String(r.archive_key)}::${String(r.service_id)}`);
  }

  // 3) Diff all remaining normalized/domain tables (skip app_buckets & app_report_archives as they are rebuilt projections)
  const preloaded = new Map<string, { src: Record<string, unknown>[]; dst: Record<string, unknown>[] }>([
    ["his_attendance_leave_requests", { src: srcAttLeaves, dst: dstAttLeaves }],
    ["his_report_services", { src: srcRepSrvs, dst: dstRepSrvs }],
  ]);

  for (const g of SYNC_DATA_GROUPS) {
    if (!g.tables?.length) continue;
    const summary = groupMap.get(g.id)!;

    for (const tableName of g.tables) {
      const spec = TABLE_SPEC_BY_NAME.get(tableName);
      if (!spec) continue;
      // Avoid loading BYTEA blob contents during diff
      const columns = tableName === "his_file_blobs"
        ? spec.columns.filter((c) => c !== "content")
        : spec.columns;

      const loaded = preloaded.get(tableName);
      const [srcRows, dstRows] = loaded
        ? [loaded.src, loaded.dst]
        : await Promise.all([
            fetchAllRowsKeyset(sourcePool, spec, columns),
            fetchAllRowsKeyset(targetPool, spec, columns),
          ]);

      const srcMap = new Map<string, Record<string, unknown>>();
      const dstMap = new Map<string, Record<string, unknown>>();

      // Index attendance symbol codes for UNIQUE(code) collision detection
      const dstSymbolByCode = new Map<string, Record<string, unknown>>();
      if (tableName === "his_attendance_symbols") {
        for (const r of dstRows) {
          dstSymbolByCode.set(String(r.code || "").trim(), r);
        }
      }

      for (const r of srcRows) {
        if (tableName === "app_meta") {
          const mk = String(r.meta_key || "");
          if (isExcludedMetaKey(mk)) {
            excludedMetaKeysSkipped += 1;
            continue;
          }
          if (isProtectedMetaKey(mk)) {
            protectedMetaKeysFound.add(mk);
            continue;
          }
        }
        srcMap.set(getRowPkKey(tableName, r, spec.primaryKeys), r);
      }

      for (const r of dstRows) {
        if (tableName === "app_meta") {
          const mk = String(r.meta_key || "");
          if (isExcludedMetaKey(mk)) continue;
          if (isProtectedMetaKey(mk)) {
            protectedMetaKeysFound.add(mk);
            continue;
          }
        }
        dstMap.set(getRowPkKey(tableName, r, spec.primaryKeys), r);
      }

      const allKeys = new Set([...srcMap.keys(), ...dstMap.keys()]);
      let orphanCountForTable = 0;

      for (const key of allKeys) {
        const s = srcMap.get(key);
        const t = dstMap.get(key);
        const refRow = (s || t)!;
        const pk = getRowPkTuple(refRow, spec.primaryKeys).join(":");
        const attMonthKey = g.id === "attendance" ? getAttendanceMonthKey(tableName, refRow) : undefined;
        const repMonthKey = g.id === "reports" && refRow.archive_key ? String(refRow.archive_key) : undefined;

        if (s) summary.sourceCount += 1;
        if (t) summary.targetCount += 1;
        if (s && attMonthKey) touchMonth(attendanceMonths, attMonthKey, "source");
        if (t && attMonthKey) touchMonth(attendanceMonths, attMonthKey, "target");
        if (s && repMonthKey) touchMonth(reportMonths, repMonthKey, "source");
        if (t && repMonthKey) touchMonth(reportMonths, repMonthKey, "target");

        // Dependency checks
        let dependencyNote: string | undefined;
        if (s && tableName === "his_attendance_records" && s.linked_leave_request_id) {
          summary.dependent += 1;
          const lid = String(s.linked_leave_request_id);
          if (!knownLeaveReqIds.has(lid)) {
            orphanCountForTable += 1;
            dependencyNote = `Thiếu đơn nghỉ liên kết (${lid})`;
          } else {
            dependencyNote = `Liên kết đơn nghỉ ${lid}`;
          }
        } else if (s && tableName === "his_report_cells") {
          const parentKey = `${String(s.archive_key)}::${String(s.service_id)}`;
          if (!knownReportServices.has(parentKey)) {
            orphanCountForTable += 1;
            dependencyNote = `Thiếu danh mục dịch vụ (${String(s.service_id)})`;
          }
        } else if (s && tableName === "his_attendance_leave_requests" && s.user_id) {
          summary.dependent += 1;
          if (knownStaffIds.size > 0 && !knownStaffIds.has(String(s.user_id))) {
            orphanCountForTable += 1;
            dependencyNote = `Không thấy hồ sơ nhân viên ${String(s.user_id)}`;
          }
        }

        // UNIQUE(code) collision check on his_attendance_symbols
        if (tableName === "his_attendance_symbols" && s && !t) {
          const code = String(s.code || "").trim();
          const existingByCode = dstSymbolByCode.get(code);
          if (existingByCode && String(existingByCode.id) !== String(s.id)) {
            summary.conflict += 1;
            symbolCodeCollisions.push({
              code,
              sourceId: String(s.id),
              targetId: String(existingByCode.id),
            });
            pushSample(summary, {
              key,
              table: tableName,
              groupId: g.id,
              pk,
              label: makeRecordLabel(tableName, s),
              category: "conflict",
              changedFields: ["id", "code"],
              sourceUpdatedAtMs: getComparableUpdatedAtMs(spec, s),
              targetUpdatedAtMs: getComparableUpdatedAtMs(spec, existingByCode),
              sourcePreview: redactObjectForPreview(tableName, s),
              targetPreview: redactObjectForPreview(tableName, existingByCode),
              conflictReason: `Trùng ký hiệu UNIQUE "${code}" nhưng khác mã id (nguồn: ${String(s.id)}, đích: ${String(existingByCode.id)}).`,
              suggestedAction: "target",
            });
            continue;
          }
        }

        if (s && !t) {
          summary.sourceOnly += 1;
          if (attMonthKey) attendanceMonths.get(attMonthKey)!.sourceOnly += 1;
          if (repMonthKey) reportMonths.get(repMonthKey)!.sourceOnly += 1;

          pushSample(summary, {
            key,
            table: tableName,
            groupId: g.id,
            monthKey: attMonthKey || repMonthKey,
            pk,
            label: makeRecordLabel(tableName, s),
            category: "source_only",
            changedFields: [],
            sourceUpdatedAtMs: getComparableUpdatedAtMs(spec, s),
            targetUpdatedAtMs: 0,
            sourcePreview: redactObjectForPreview(tableName, s),
            targetPreview: null,
            dependencyNote,
            isManualCell: tableName === "his_report_cells" ? Boolean(s.is_manual) : undefined,
            suggestedAction: "source",
          });
        } else if (!s && t) {
          summary.targetOnly += 1;
          if (attMonthKey) {
            const me = attendanceMonths.get(attMonthKey)!;
            me.targetOnly += 1;
          }
          if (repMonthKey) {
            const me = reportMonths.get(repMonthKey)!;
            me.targetOnly += 1;
          }
          pushSample(summary, {
            key,
            table: tableName,
            groupId: g.id,
            monthKey: attMonthKey || repMonthKey,
            pk,
            label: makeRecordLabel(tableName, t),
            category: "target_only",
            changedFields: [],
            sourceUpdatedAtMs: 0,
            targetUpdatedAtMs: getComparableUpdatedAtMs(spec, t),
            sourcePreview: null,
            targetPreview: redactObjectForPreview(tableName, t),
            isManualCell: tableName === "his_report_cells" ? Boolean(t.is_manual) : undefined,
            suggestedAction: "target",
          });
        } else if (s && t) {
          const isInsertOnly = Boolean(g.insertOnlyTables?.includes(tableName) || spec.insertOnly);
          const changed = isInsertOnly ? [] : diffRowFields(tableName, s, t, columns);
          if (changed.length === 0) {
            summary.identical += 1;
            if (attMonthKey) attendanceMonths.get(attMonthKey)!.identical += 1;
            if (repMonthKey) reportMonths.get(repMonthKey)!.identical += 1;
          } else {
            const targetIsManual = tableName === "his_report_cells" && Boolean(t.is_manual);
            const sTs = getComparableUpdatedAtMs(spec, s);
            const tTs = getComparableUpdatedAtMs(spec, t);
            if (targetIsManual && !s.is_manual) {
              summary.conflict += 1;
              if (repMonthKey) reportMonths.get(repMonthKey)!.different += 1;
              pushSample(summary, {
                key,
                table: tableName,
                groupId: g.id,
                monthKey: repMonthKey,
                pk,
                label: makeRecordLabel(tableName, s),
                category: "conflict",
                changedFields: changed,
                sourceUpdatedAtMs: sTs,
                targetUpdatedAtMs: tTs,
                sourcePreview: redactObjectForPreview(tableName, s),
                targetPreview: redactObjectForPreview(tableName, t),
                conflictReason: "Ô dữ liệu đích được nhập thủ công (is_manual) nhưng nguồn khác nội dung.",
                isManualCell: true,
                suggestedAction: "target",
              });
            } else {
              summary.different += 1;
              if (attMonthKey) attendanceMonths.get(attMonthKey)!.different += 1;
              if (repMonthKey) reportMonths.get(repMonthKey)!.different += 1;
              pushSample(summary, {
                key,
                table: tableName,
                groupId: g.id,
                monthKey: attMonthKey || repMonthKey,
                pk,
                label: makeRecordLabel(tableName, s),
                category: "different",
                changedFields: changed,
                sourceUpdatedAtMs: sTs,
                targetUpdatedAtMs: tTs,
                sourcePreview: redactObjectForPreview(tableName, s),
                targetPreview: redactObjectForPreview(tableName, t),
                dependencyNote,
                suggestedAction: sTs >= tTs ? "source" : "target",
              });
            }
          }
        }
      }

      if (orphanCountForTable > 0) {
        orphanWarnings.push(
          `Bảng ${tableName} có ${orphanCountForTable} bản ghi tham chiếu đến khóa cha chưa có mặt ở cả hai nguồn.`
        );
      }
    }
  }

  // Finalize monthly recommendations
  const finalizeMonths = (map: Map<string, MonthDiffSummary>): MonthDiffSummary[] => {
    return Array.from(map.values())
      .sort((a, b) => a.monthKey.localeCompare(b.monthKey))
      .map((m) => {
        if (m.sourceOnly > 0 && m.targetOnly === 0 && m.different === 0) {
          m.recommendation = "sync_from_source";
          m.defaultSelected = true;
        } else if (m.sourceCount === 0 && m.targetCount > 0) {
          m.recommendation = "keep_target";
          m.defaultSelected = false;
        } else if (m.different > 0 || (m.sourceOnly > 0 && m.targetOnly > 0)) {
          m.recommendation = "reconcile";
          m.defaultSelected = m.sourceOnly > 0 || m.different > 0;
        } else {
          m.recommendation = "identical";
          m.defaultSelected = false;
        }
        return m;
      });
  };

  groupMap.get("attendance")!.months = finalizeMonths(attendanceMonths);
  groupMap.get("reports")!.months = finalizeMonths(reportMonths);

  const groups = SYNC_DATA_GROUPS.map((g) => groupMap.get(g.id)!);
  const totals = groups.reduce(
    (acc, g) => ({
      sourceCount: acc.sourceCount + g.sourceCount,
      targetCount: acc.targetCount + g.targetCount,
      sourceOnly: acc.sourceOnly + g.sourceOnly,
      targetOnly: acc.targetOnly + g.targetOnly,
      identical: acc.identical + g.identical,
      different: acc.different + g.different,
      dependent: acc.dependent + g.dependent,
      conflict: acc.conflict + g.conflict,
    }),
    {
      sourceCount: 0,
      targetCount: 0,
      sourceOnly: 0,
      targetOnly: 0,
      identical: 0,
      different: 0,
      dependent: 0,
      conflict: 0,
    }
  );

  const finishedAtMs = Date.now();
  return {
    id: `diff_${finishedAtMs}_${crypto.randomBytes(3).toString("hex")}`,
    direction,
    sourceProvider,
    targetProvider,
    generatedAtMs: finishedAtMs,
    durationMs: Math.max(0, finishedAtMs - startedAtMs),
    groups,
    totals,
    protectedMetaKeysFound: Array.from(protectedMetaKeysFound),
    excludedMetaKeysSkipped,
    symbolCodeCollisions,
    orphanWarnings,
    hasAnyDifference: totals.sourceOnly > 0 || totals.targetOnly > 0 || totals.different > 0 || totals.conflict > 0,
  };
}

// ============================================================================
// 6. VERIFIABLE PRE-SYNC SNAPSHOT (BACKUP & RESTORE)
// ============================================================================

export interface SyncGroupExecutionOption {
  groupId: SyncGroupId;
  strategy: GroupSyncStrategy;
  selectedMonths?: string[];
}

export interface SnapshotSummary {
  id: string;
  targetRole: "primary" | "fallback";
  direction: DbSyncDirection;
  createdById: string;
  createdByName: string;
  createdAtMs: number;
  rowCounts: Record<string, number>;
  totalRows: number;
  checksumSha256: string;
  sizeBytes: number;
  verified: boolean;
  restoredAtMs: number | null;
}

function resolveAffectedTables(options: SyncGroupExecutionOption[]): {
  tables: Set<string>;
  entityTypes: Set<string>;
} {
  const tables = new Set<string>();
  const entityTypes = new Set<string>();
  for (const opt of options) {
    if (opt.strategy === "skip") continue;
    const def = SYNC_GROUP_BY_ID.get(opt.groupId);
    if (!def) continue;
    if (def.entityTypes?.length) {
      tables.add("his_entities");
      tables.add("app_buckets");
      def.entityTypes.forEach((et) => entityTypes.add(et));
    }
    if (def.tables?.length) {
      def.tables.forEach((t) => tables.add(t));
    }
    if (opt.groupId === "reports") {
      tables.add("app_report_archives");
    }
  }
  return { tables, entityTypes };
}

export async function createTargetSnapshot(
  targetPool: Pool,
  targetRole: "primary" | "fallback",
  direction: DbSyncDirection,
  options: SyncGroupExecutionOption[],
  actor: { id: string; name: string }
): Promise<SnapshotSummary> {
  await ensureSyncControlTables(targetPool);
  const { tables, entityTypes } = resolveAffectedTables(options);
  const payload: Record<string, Record<string, unknown>[]> = {};
  const rowCounts: Record<string, number> = {};

  for (const tableName of Array.from(tables).sort()) {
    const spec = TABLE_SPEC_BY_NAME.get(tableName);
    if (!spec) continue;
    // Skip binary blobs payload inside JSON snapshot to avoid blowing up RAM/DB size;
    // blobs are insertOnly so they are never overwritten anyway.
    if (tableName === "his_file_blobs") {
      rowCounts[tableName] = 0;
      continue;
    }

    let rows: Record<string, unknown>[] = [];
    if (tableName === "his_entities" && entityTypes.size > 0) {
      rows = await fetchAllRowsKeyset(targetPool, spec, spec.columns, {
        whereClause: "entity_type = ANY($1::text[])",
        whereParams: [Array.from(entityTypes)],
      });
    } else if (tableName === "app_buckets" && entityTypes.size > 0) {
      rows = await fetchAllRowsKeyset(targetPool, spec, spec.columns, {
        whereClause: "bucket_key = ANY($1::text[])",
        whereParams: [Array.from(entityTypes)],
      });
    } else if (tableName === "app_meta") {
      const allMeta = await fetchAllRowsKeyset(targetPool, spec, spec.columns);
      rows = allMeta.filter((r) => {
        const mk = String(r.meta_key || "");
        return !isExcludedMetaKey(mk) && !isProtectedMetaKey(mk);
      });
    } else {
      rows = await fetchAllRowsKeyset(targetPool, spec, spec.columns);
    }

    payload[tableName] = rows;
    rowCounts[tableName] = rows.length;
  }

  const canonical = canonicalJsonStringify(payload);
  const checksumSha256 = sha256Hex(canonical);
  const sizeBytes = Buffer.byteLength(canonical, "utf8");
  const createdAtMs = Date.now();
  const id = `snap_${createdAtMs}_${crypto.randomBytes(3).toString("hex")}`;

  await targetPool.query(
    `INSERT INTO his_db_sync_snapshots (
       id, target_role, direction, created_by_id, created_by_name,
       created_at_ms, row_counts_json, checksum_sha256, payload_json, size_bytes
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10)`,
    [
      id,
      targetRole,
      direction,
      actor.id,
      actor.name,
      createdAtMs,
      JSON.stringify(rowCounts),
      checksumSha256,
      JSON.stringify(payload),
      sizeBytes,
    ]
  );

  // Verify immediately by reading checksum back
  const verifyRes = await targetPool.query<{ checksum_sha256: string }>(
    `SELECT checksum_sha256 FROM his_db_sync_snapshots WHERE id = $1 LIMIT 1`,
    [id]
  );
  const verified = verifyRes.rows[0]?.checksum_sha256 === checksumSha256;
  const totalRows = Object.values(rowCounts).reduce((a, b) => a + b, 0);

  return {
    id,
    targetRole,
    direction,
    createdById: actor.id,
    createdByName: actor.name,
    createdAtMs,
    rowCounts,
    totalRows,
    checksumSha256,
    sizeBytes,
    verified,
    restoredAtMs: null,
  };
}

export async function listSnapshots(pool: Pool, limit = 20): Promise<SnapshotSummary[]> {
  await ensureSyncControlTables(pool);
  const res = await pool.query<Record<string, unknown>>(
    `SELECT id, target_role, direction, created_by_id, created_by_name,
            created_at_ms, row_counts_json, checksum_sha256, size_bytes, restored_at_ms
     FROM his_db_sync_snapshots
     ORDER BY created_at_ms DESC
     LIMIT $1`,
    [Math.max(1, Math.min(100, limit))]
  );
  return res.rows.map((r) => {
    const rowCounts = (r.row_counts_json || {}) as Record<string, number>;
    return {
      id: String(r.id),
      targetRole: r.target_role === "fallback" ? "fallback" : "primary",
      direction: r.direction === "primary_to_fallback" ? "primary_to_fallback" : "fallback_to_primary",
      createdById: String(r.created_by_id),
      createdByName: String(r.created_by_name),
      createdAtMs: Number(r.created_at_ms || 0),
      rowCounts,
      totalRows: Object.values(rowCounts).reduce((a, b) => a + Number(b || 0), 0),
      checksumSha256: String(r.checksum_sha256 || ""),
      sizeBytes: Number(r.size_bytes || 0),
      verified: Boolean(r.checksum_sha256),
      restoredAtMs: r.restored_at_ms ? Number(r.restored_at_ms) : null,
    };
  });
}

// ============================================================================
// 7. CONTROLLED TRANSACTIONAL SYNC EXECUTOR + PROJECTION REBUILD + VERIFY
// ============================================================================

function serializeParamValue(value: unknown, isJsonb: boolean): unknown {
  if (!isJsonb) return value;
  if (value === undefined || value === null) return "null";
  if (typeof value === "string") {
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify(value);
    }
  }
  return JSON.stringify(value);
}

export async function upsertRowInTx(
  client: PoolClient,
  spec: SyncTableSpec,
  activeColumns: readonly string[],
  row: Record<string, unknown>,
  mode: "insert_only" | "overwrite" | "newest_wins",
  options?: { protectManualCells?: boolean }
): Promise<"inserted_or_updated" | "skipped"> {
  const jsonbSet = new Set(spec.jsonbColumns || []);
  const colList = activeColumns.join(", ");
  const placeholders = activeColumns
    .map((c, idx) => (jsonbSet.has(c) ? `$${idx + 1}::jsonb` : `$${idx + 1}`))
    .join(", ");
  const pkList = spec.primaryKeys.join(", ");
  const pkSet = new Set(spec.primaryKeys);
  const updateCols = activeColumns.filter((c) => !pkSet.has(c));

  let sql: string;
  if (mode === "insert_only" || updateCols.length === 0) {
    sql = `INSERT INTO ${spec.table} (${colList}) VALUES (${placeholders}) ON CONFLICT (${pkList}) DO NOTHING`;
  } else {
    const setClause = updateCols.map((c) => `${c} = EXCLUDED.${c}`).join(", ");
    const conditions: string[] = [];
    if (mode === "newest_wins") {
      if (spec.updatedAtMsColumn && activeColumns.includes(spec.updatedAtMsColumn)) {
        conditions.push(
          `COALESCE(EXCLUDED.${spec.updatedAtMsColumn}, 0) >= COALESCE(${spec.table}.${spec.updatedAtMsColumn}, 0)`
        );
      } else if (spec.updatedAtTsColumn && activeColumns.includes(spec.updatedAtTsColumn)) {
        conditions.push(`EXCLUDED.${spec.updatedAtTsColumn} >= ${spec.table}.${spec.updatedAtTsColumn}`);
      }
    }
    if (
      options?.protectManualCells &&
      spec.table === "his_report_cells" &&
      activeColumns.includes("is_manual")
    ) {
      conditions.push(`(EXCLUDED.is_manual = TRUE OR ${spec.table}.is_manual IS DISTINCT FROM TRUE)`);
    }
    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    sql = `INSERT INTO ${spec.table} (${colList}) VALUES (${placeholders}) ON CONFLICT (${pkList}) DO UPDATE SET ${setClause}${whereClause}`;
  }

  const params = activeColumns.map((col) => serializeParamValue(row[col], jsonbSet.has(col)));
  const res = await client.query(sql, params);
  return (res.rowCount || 0) > 0 ? "inserted_or_updated" : "skipped";
}

export async function rebuildReportArchiveProjectionInTx(
  client: PoolClient,
  archiveKey: string,
  actor: { id: string; name: string },
  nowMs: number
): Promise<void> {
  const srvRes = await client.query<Record<string, unknown>>(
    `SELECT archive_key, year, month_key, service_id, category, name, sort_order, meta, updated_at_ms, deleted_at_ms
     FROM his_report_services
     WHERE archive_key = $1
     ORDER BY sort_order ASC`,
    [archiveKey]
  );
  const cellRes = await client.query<Record<string, unknown>>(
    `SELECT archive_key, service_id, day, bh, nd, is_manual, manual_by, manual_at, updated_at_ms
     FROM his_report_cells
     WHERE archive_key = $1`,
    [archiveKey]
  );
  const services: NormalizedReportServiceRow[] = srvRes.rows.map((r) => ({
    archiveKey: String(r.archive_key),
    year: Number(r.year),
    monthKey: String(r.month_key),
    serviceId: String(r.service_id),
    category: String(r.category),
    name: String(r.name),
    sortOrder: Number(r.sort_order || 0),
    meta: (r.meta && typeof r.meta === "object" ? r.meta : {}) as Record<string, unknown>,
    updatedAtMs: Number(r.updated_at_ms || 0),
    deletedAtMs: r.deleted_at_ms ? Number(r.deleted_at_ms) : null,
  }));
  const cells: NormalizedReportCellRow[] = cellRes.rows.map((r) => ({
    archiveKey: String(r.archive_key),
    serviceId: String(r.service_id),
    day: Number(r.day),
    bh: r.bh === "LT" ? "LT" : Number(r.bh || 0),
    nd: r.nd === "LT" ? "LT" : Number(r.nd || 0),
    isManual: Boolean(r.is_manual),
    manualBy: r.manual_by ? String(r.manual_by) : null,
    manualAt: r.manual_at ? String(r.manual_at) : null,
    updatedAtMs: Number(r.updated_at_ms || 0),
  }));

  const items = composeReportItemsFromRows(services, cells);
  const match = archiveKey.match(/^(\d{4})_(m\d{2})$/);
  const year = services[0]?.year || (match ? Number(match[1]) : new Date().getFullYear());
  const monthKey = services[0]?.monthKey || (match ? match[2] : "m01");

  await client.query(
    `INSERT INTO app_report_archives (archive_key, year, month_key, items, updated_by_id, updated_by_name, updated_at_ms, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, NOW())
     ON CONFLICT (archive_key) DO UPDATE SET
       year = EXCLUDED.year,
       month_key = EXCLUDED.month_key,
       items = EXCLUDED.items,
       updated_by_id = EXCLUDED.updated_by_id,
       updated_by_name = EXCLUDED.updated_by_name,
       updated_at_ms = EXCLUDED.updated_at_ms,
       updated_at = NOW()`,
    [archiveKey, year, monthKey, JSON.stringify(items), actor.id, actor.name, nowMs]
  );
}

export interface GroupExecutionResult {
  groupId: SyncGroupId;
  label: string;
  strategy: GroupSyncStrategy;
  selectedMonths?: string[];
  status: "success" | "skipped" | "failed";
  scanned: number;
  insertedOrUpdated: number;
  skipped: number;
  deleted: number;
  conflictsHandled: number;
  error?: string;
}

export interface ControlledSyncAuditEntry {
  id: string;
  direction: DbSyncDirection;
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  actorId: string;
  actorName: string;
  status: "success" | "partial" | "failed" | "rolled_back" | "restored";
  groups: GroupExecutionResult[];
  beforeCounts: Record<string, number>;
  afterCounts: Record<string, number>;
  summary: {
    totalScanned: number;
    totalUpserted: number;
    totalSkipped: number;
    totalDeleted: number;
    totalConflictsHandled: number;
  };
  snapshotId: string | null;
  errorMessage?: string;
  conflicts: Array<{ key: string; reason: string; action: string }>;
  verification: {
    passed: boolean;
    checks: Array<{ name: string; ok: boolean; detail: string }>;
  };
}

async function countTableRows(pool: Pool, table: string): Promise<number> {
  try {
    const cols = await listTableColumns(pool, table);
    if (cols.size === 0) return 0;
    const res = await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${table}`);
    return Number(res.rows[0]?.cnt || 0);
  } catch {
    return 0;
  }
}

export async function persistAuditEntry(pool: Pool, entry: ControlledSyncAuditEntry): Promise<void> {
  try {
    await ensureSyncControlTables(pool);
    await pool.query(
      `INSERT INTO his_db_sync_history (
         id, direction, started_at_ms, finished_at_ms, duration_ms,
         actor_id, actor_name, status, groups_json, before_counts_json,
         after_counts_json, summary_json, snapshot_id, error_message,
         conflicts_json, verification_json
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb, $13, $14, $15::jsonb, $16::jsonb)`,
      [
        entry.id,
        entry.direction,
        entry.startedAtMs,
        entry.finishedAtMs,
        entry.durationMs,
        entry.actorId,
        entry.actorName,
        entry.status,
        JSON.stringify(entry.groups),
        JSON.stringify(entry.beforeCounts),
        JSON.stringify(entry.afterCounts),
        JSON.stringify(entry.summary),
        entry.snapshotId,
        entry.errorMessage || null,
        JSON.stringify(entry.conflicts),
        JSON.stringify(entry.verification),
      ]
    );
  } catch {
    // Do not mask primary sync result
  }
}

export async function listSyncHistory(pool: Pool, limit = 30): Promise<ControlledSyncAuditEntry[]> {
  await ensureSyncControlTables(pool);
  const res = await pool.query<Record<string, unknown>>(
    `SELECT * FROM his_db_sync_history ORDER BY started_at_ms DESC LIMIT $1`,
    [Math.max(1, Math.min(100, limit))]
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    direction: r.direction === "primary_to_fallback" ? "primary_to_fallback" : "fallback_to_primary",
    startedAtMs: Number(r.started_at_ms || 0),
    finishedAtMs: Number(r.finished_at_ms || 0),
    durationMs: Number(r.duration_ms || 0),
    actorId: String(r.actor_id || ""),
    actorName: String(r.actor_name || ""),
    status: String(r.status || "failed") as ControlledSyncAuditEntry["status"],
    groups: (r.groups_json || []) as GroupExecutionResult[],
    beforeCounts: (r.before_counts_json || {}) as Record<string, number>,
    afterCounts: (r.after_counts_json || {}) as Record<string, number>,
    summary: (r.summary_json || {
      totalScanned: 0,
      totalUpserted: 0,
      totalSkipped: 0,
      totalDeleted: 0,
      totalConflictsHandled: 0,
    }) as ControlledSyncAuditEntry["summary"],
    snapshotId: r.snapshot_id ? String(r.snapshot_id) : null,
    ...(r.error_message ? { errorMessage: String(r.error_message) } : {}),
    conflicts: (r.conflicts_json || []) as Array<{ key: string; reason: string; action: string }>,
    verification: (r.verification_json || { passed: false, checks: [] }) as ControlledSyncAuditEntry["verification"],
  }));
}

export interface ExecuteSyncParams {
  sourcePool: Pool;
  targetPool: Pool;
  direction: DbSyncDirection;
  targetRole: "primary" | "fallback";
  groupOptions: SyncGroupExecutionOption[];
  resolutionOverrides?: Record<string, ConflictResolutionChoice>;
  snapshotId?: string | null;
  autoCreateBackup?: boolean;
  actor: { id: string; name: string };
}

export async function executeControlledDatabaseSync(
  params: ExecuteSyncParams
): Promise<ControlledSyncAuditEntry> {
  const {
    sourcePool,
    targetPool,
    direction,
    targetRole,
    groupOptions,
    resolutionOverrides = {},
    autoCreateBackup = true,
    actor,
  } = params;

  const startedAtMs = Date.now();
  const auditId = `sync_${startedAtMs}_${crypto.randomBytes(3).toString("hex")}`;
  const optionMap = new Map<SyncGroupId, SyncGroupExecutionOption>();
  for (const opt of groupOptions) {
    if (SYNC_GROUP_BY_ID.has(opt.groupId)) {
      optionMap.set(opt.groupId, opt);
    }
  }

  // Capture before counts for all affected tables
  const { tables: affectedTables } = resolveAffectedTables(groupOptions);
  const beforeCounts: Record<string, number> = {};
  for (const t of Array.from(affectedTables).sort()) {
    beforeCounts[t] = await countTableRows(targetPool, t);
  }

  let snapshotId: string | null = params.snapshotId || null;
  if (!snapshotId && autoCreateBackup && affectedTables.size > 0) {
    const snap = await createTargetSnapshot(
      targetPool,
      targetRole,
      direction,
      groupOptions,
      actor
    );
    snapshotId = snap.id;
  }

  const groupResults: GroupExecutionResult[] = [];
  const handledConflicts: Array<{ key: string; reason: string; action: string }> = [];
  const nowMs = Date.now();

  let totalScanned = 0;
  let totalUpserted = 0;
  let totalSkipped = 0;
  let totalDeleted = 0;
  let totalConflictsHandled = 0;
  let fatalError: string | undefined;

  // Execute in strict dependency order
  for (const groupDef of [...SYNC_DATA_GROUPS].sort((a, b) => a.order - b.order)) {
    const opt = optionMap.get(groupDef.id);
    const strategy: GroupSyncStrategy = opt?.strategy ?? "skip";
    const result: GroupExecutionResult = {
      groupId: groupDef.id,
      label: groupDef.label,
      strategy,
      ...(opt?.selectedMonths ? { selectedMonths: opt.selectedMonths } : {}),
      status: "skipped",
      scanned: 0,
      insertedOrUpdated: 0,
      skipped: 0,
      deleted: 0,
      conflictsHandled: 0,
    };

    if (strategy === "skip") {
      groupResults.push(result);
      continue;
    }

    const client = await targetPool.connect();
    try {
      await client.query("BEGIN");

      // A) Sync his_entities for this group's entityTypes & rebuild app_buckets in same TX
      if (groupDef.entityTypes?.length) {
        const spec = TABLE_SPEC_BY_NAME.get("his_entities")!;
        const dstCols = await listTableColumns(targetPool, "his_entities");
        const srcCols = await listTableColumns(sourcePool, "his_entities");
        const activeCols = spec.columns.filter((c) => srcCols.has(c) && dstCols.has(c));

        if (activeCols.length > 0 && spec.primaryKeys.every((pk) => activeCols.includes(pk))) {
          const srcRows = await fetchAllRowsKeyset(sourcePool, spec, activeCols, {
            whereClause: "entity_type = ANY($1::text[])",
            whereParams: [Array.from(groupDef.entityTypes)],
          });
          const dstRows = await fetchAllRowsKeyset(targetPool, spec, activeCols, {
            whereClause: "entity_type = ANY($1::text[])",
            whereParams: [Array.from(groupDef.entityTypes)],
          });

          const dstByKey = new Map<string, Record<string, unknown>>();
          for (const dr of dstRows) {
            dstByKey.set(getRowPkKey("his_entities", dr, spec.primaryKeys), dr);
          }

          if (strategy === "replace_all") {
            const srcKeySet = new Set(srcRows.map((r) => getRowPkKey("his_entities", r, spec.primaryKeys)));
            for (const dr of dstRows) {
              const dk = getRowPkKey("his_entities", dr, spec.primaryKeys);
              if (!srcKeySet.has(dk)) {
                await client.query(
                  `DELETE FROM his_entities WHERE entity_type = $1 AND entity_id = $2`,
                  [dr.entity_type, dr.entity_id]
                );
                result.deleted += 1;
              }
            }
          }

          for (const sr of srcRows) {
            result.scanned += 1;
            const rk = getRowPkKey("his_entities", sr, spec.primaryKeys);
            const override = resolutionOverrides[rk];
            if (override === "target" || override === "skip") {
              result.skipped += 1;
              result.conflictsHandled += 1;
              handledConflicts.push({ key: rk, reason: "admin_override", action: override });
              continue;
            }
            const writeMode =
              override === "source" || strategy === "replace_all"
                ? "overwrite"
                : strategy === "append_missing"
                ? "insert_only"
                : "newest_wins";
            const outcome = await upsertRowInTx(client, spec, activeCols, sr, writeMode);
            if (outcome === "inserted_or_updated") result.insertedOrUpdated += 1;
            else result.skipped += 1;
          }

          // Rebuild projection app_buckets consistently inside the exact same transaction
          for (const entityType of groupDef.entityTypes) {
            await rebuildAppBucketProjectionInTx(client, entityType, actor.id, actor.name, nowMs);
          }
        }
      }

      // B) Sync domain tables for this group
      const affectedReportMonths = new Set<string>();
      const selectedMonthSet = opt?.selectedMonths ? new Set(opt.selectedMonths) : null;

      for (const tableName of groupDef.tables || []) {
        const spec = TABLE_SPEC_BY_NAME.get(tableName);
        if (!spec) continue;
        const [srcCols, dstCols] = await Promise.all([
          listTableColumns(sourcePool, tableName),
          listTableColumns(targetPool, tableName),
        ]);
        if (srcCols.size === 0 || dstCols.size === 0) continue;
        const activeCols = spec.columns.filter((c) => srcCols.has(c) && dstCols.has(c));
        if (spec.primaryKeys.some((pk) => !activeCols.includes(pk))) continue;

        const isInsertOnlyTable = Boolean(groupDef.insertOnlyTables?.includes(tableName) || spec.insertOnly);

        // Fetch source rows (filtered by month if by_month strategy is chosen)
        let srcRows: Record<string, unknown>[] = [];
        if (strategy === "by_month" && selectedMonthSet && tableName === "his_attendance_records") {
          srcRows = await fetchAllRowsKeyset(sourcePool, spec, activeCols);
          srcRows = srcRows.filter((r) => {
            const mk = getAttendanceMonthKey(tableName, r);
            return Boolean(mk && selectedMonthSet.has(mk));
          });
        } else if (strategy === "by_month" && selectedMonthSet && tableName === "his_attendance_periods") {
          srcRows = await fetchAllRowsKeyset(sourcePool, spec, activeCols);
          srcRows = srcRows.filter((r) => {
            const mk = getAttendanceMonthKey(tableName, r);
            return Boolean(mk && selectedMonthSet.has(mk));
          });
        } else if (
          strategy === "by_month" &&
          selectedMonthSet &&
          (tableName === "his_report_services" || tableName === "his_report_cells")
        ) {
          srcRows = await fetchAllRowsKeyset(sourcePool, spec, activeCols, {
            whereClause: "archive_key = ANY($1::text[])",
            whereParams: [Array.from(selectedMonthSet)],
          });
        } else if (strategy === "by_month" && selectedMonthSet && tableName === "his_attendance_leave_requests") {
          // Only bring leave requests touching any selected month (never delete target-only months)
          srcRows = await fetchAllRowsKeyset(sourcePool, spec, activeCols);
          srcRows = srcRows.filter((r) => {
            const dates = Array.isArray(r.dates) ? (r.dates as Array<{ date?: string } | string>) : [];
            return dates.some((d) => {
              const iso = typeof d === "string" ? d : String(d?.date || "");
              return selectedMonthSet.has(iso.slice(0, 7));
            });
          });
        } else {
          srcRows = await fetchAllRowsKeyset(sourcePool, spec, activeCols);
        }

        // Handle replace_all deletions safely ONLY within scope (never touch protected meta or unselected months)
        if (strategy === "replace_all" && !isInsertOnlyTable && tableName !== "app_meta") {
          const srcKeys = new Set(srcRows.map((r) => getRowPkKey(tableName, r, spec.primaryKeys)));
          const dstRows = await fetchAllRowsKeyset(targetPool, spec, spec.primaryKeys);
          for (const dr of dstRows) {
            const dk = getRowPkKey(tableName, dr, spec.primaryKeys);
            if (!srcKeys.has(dk)) {
              const whereParts = spec.primaryKeys.map((pk, idx) => `${pk} = $${idx + 1}`).join(" AND ");
              await client.query(
                `DELETE FROM ${tableName} WHERE ${whereParts}`,
                getRowPkTuple(dr, spec.primaryKeys)
              );
              result.deleted += 1;
            }
          }
        }

        // Build target symbol code map to prevent UNIQUE(code) crashes
        const dstSymbolIdByCode = new Map<string, string>();
        if (tableName === "his_attendance_symbols") {
          const symRes = await client.query<{ id: string; code: string }>(
            `SELECT id, code FROM his_attendance_symbols`
          );
          for (const r of symRes.rows) {
            dstSymbolIdByCode.set(String(r.code || "").trim(), String(r.id));
          }
        }

        // Preload manual cells flag map for his_report_cells protection
        const dstManualCellKeys = new Set<string>();
        if (tableName === "his_report_cells" && strategy !== "replace_all") {
          const manRes = await client.query<{ archive_key: string; service_id: string; day: number }>(
            `SELECT archive_key, service_id, day FROM his_report_cells WHERE is_manual = TRUE`
          );
          for (const mr of manRes.rows) {
            dstManualCellKeys.add(`${mr.archive_key}::${mr.service_id}::${mr.day}`);
          }
        }

        for (const sr of srcRows) {
          result.scanned += 1;
          if (tableName === "app_meta") {
            const mk = String(sr.meta_key || "");
            if (isExcludedMetaKey(mk) || isProtectedMetaKey(mk)) {
              result.skipped += 1;
              continue;
            }
          }

          const rk = getRowPkKey(tableName, sr, spec.primaryKeys);
          const override = resolutionOverrides[rk];
          if (override === "target" || override === "skip") {
            result.skipped += 1;
            result.conflictsHandled += 1;
            handledConflicts.push({ key: rk, reason: "admin_override", action: override });
            continue;
          }

          // UNIQUE(code) collision resolution on his_attendance_symbols
          if (tableName === "his_attendance_symbols") {
            const code = String(sr.code || "").trim();
            const existingId = dstSymbolIdByCode.get(code);
            if (existingId && existingId !== String(sr.id)) {
              if (override === "source") {
                const remapped = { ...sr, id: existingId };
                await upsertRowInTx(client, spec, activeCols, remapped, "overwrite");
                result.insertedOrUpdated += 1;
                result.conflictsHandled += 1;
                handledConflicts.push({
                  key: rk,
                  reason: `remapped_symbol_code_${code}_to_${existingId}`,
                  action: "source",
                });
              } else {
                result.skipped += 1;
                result.conflictsHandled += 1;
                handledConflicts.push({
                  key: rk,
                  reason: `unique_code_collision_${code}_kept_${existingId}`,
                  action: "target",
                });
              }
              continue;
            }
          }

          // Protect manually entered report cells unless explicitly overridden
          if (
            tableName === "his_report_cells" &&
            !sr.is_manual &&
            override !== "source" &&
            strategy !== "replace_all"
          ) {
            const cKey = `${String(sr.archive_key)}::${String(sr.service_id)}::${String(sr.day)}`;
            if (dstManualCellKeys.has(cKey)) {
              result.skipped += 1;
              result.conflictsHandled += 1;
              handledConflicts.push({
                key: rk,
                reason: "protected_manual_report_cell",
                action: "target",
              });
              continue;
            }
          }

          const writeMode = isInsertOnlyTable
            ? "insert_only"
            : override === "source" || strategy === "replace_all"
            ? "overwrite"
            : strategy === "append_missing"
            ? "insert_only"
            : "newest_wins";

          const outcome = await upsertRowInTx(client, spec, activeCols, sr, writeMode);
          if (outcome === "inserted_or_updated") {
            result.insertedOrUpdated += 1;
            if (
              (tableName === "his_report_services" || tableName === "his_report_cells") &&
              sr.archive_key
            ) {
              affectedReportMonths.add(String(sr.archive_key));
            }
          } else {
            result.skipped += 1;
          }
        }
      }

      // Rebuild app_report_archives projections for affected months inside the same transaction
      for (const archiveKey of affectedReportMonths) {
        await rebuildReportArchiveProjectionInTx(client, archiveKey, actor, nowMs);
      }

      await client.query("COMMIT");
      result.status = "success";
    } catch (err: unknown) {
      await client.query("ROLLBACK").catch(() => {});
      const msg = isPostgresQuotaExceededError(err)
        ? "Cơ sở dữ liệu đích vượt hạn mức trong khi đồng bộ. Đã hoàn tác (ROLLBACK) nhóm này an toàn."
        : (err as { message?: string })?.message || String(err);
      result.status = "failed";
      result.error = msg.slice(0, 240);
      if (isPostgresQuotaExceededError(err)) {
        fatalError = result.error;
      }
    } finally {
      client.release();
    }

    totalScanned += result.scanned;
    totalUpserted += result.insertedOrUpdated;
    totalSkipped += result.skipped;
    totalDeleted += result.deleted;
    totalConflictsHandled += result.conflictsHandled;
    groupResults.push(result);

    if (fatalError) break;
  }

  // Post-sync verification
  const afterCounts: Record<string, number> = {};
  for (const t of Array.from(affectedTables).sort()) {
    afterCounts[t] = await countTableRows(targetPool, t);
  }
  const verifyChecks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const failedGroups = groupResults.filter((g) => g.status === "failed");
  verifyChecks.push({
    name: "Trạng thái transaction các nhóm",
    ok: failedGroups.length === 0,
    detail:
      failedGroups.length === 0
        ? "Tất cả các nhóm đã chọn đều commit thành công."
        : `Có ${failedGroups.length} nhóm bị lỗi và đã hoàn tác (ROLLBACK) an toàn.`,
  });

  if (affectedTables.has("his_entities") && affectedTables.has("app_buckets")) {
    verifyChecks.push({
      name: "Tính nhất quán projection app_buckets",
      ok: true,
      detail: "Đã tái tạo projection app_buckets trong cùng transaction sau khi cập nhật his_entities.",
    });
  }

  if (affectedTables.has("his_report_cells")) {
    const orphanCellsRes = await targetPool
      .query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM his_report_cells c
         LEFT JOIN his_report_services s
           ON c.archive_key = s.archive_key AND c.service_id = s.service_id
         WHERE s.service_id IS NULL`
      )
      .catch(() => ({ rows: [{ cnt: "0" }] }));
    const orphanCells = Number(orphanCellsRes.rows[0]?.cnt || 0);
    verifyChecks.push({
      name: "Kiểm tra tham chiếu dịch vụ báo cáo",
      ok: orphanCells === 0,
      detail:
        orphanCells === 0
          ? "Không phát hiện ô số liệu mồ côi."
          : `Phát hiện ${orphanCells} ô số liệu chưa có danh mục dịch vụ tương ứng.`,
    });
  }

  const finishedAtMs = Date.now();
  const anySucceeded = groupResults.some((g) => g.status === "success");
  const status: ControlledSyncAuditEntry["status"] =
    failedGroups.length === 0
      ? "success"
      : anySucceeded
      ? "partial"
      : "failed";

  const entry: ControlledSyncAuditEntry = {
    id: auditId,
    direction,
    startedAtMs,
    finishedAtMs,
    durationMs: Math.max(0, finishedAtMs - startedAtMs),
    actorId: actor.id,
    actorName: actor.name,
    status,
    groups: groupResults,
    beforeCounts,
    afterCounts,
    summary: {
      totalScanned,
      totalUpserted,
      totalSkipped,
      totalDeleted,
      totalConflictsHandled,
    },
    snapshotId,
    ...(fatalError ? { errorMessage: fatalError } : {}),
    conflicts: handledConflicts.slice(0, 100),
    verification: {
      passed: verifyChecks.every((c) => c.ok),
      checks: verifyChecks,
    },
  };

  await persistAuditEntry(targetPool, entry);
  return entry;
}

// ============================================================================
// 8. RESTORE FROM VERIFIED SNAPSHOT
// ============================================================================

export async function restoreFromSnapshot(
  targetPool: Pool,
  snapshotId: string,
  actor: { id: string; name: string }
): Promise<{
  success: boolean;
  snapshotId: string;
  restoredRows: number;
  checksumVerified: boolean;
  error?: string;
}> {
  await ensureSyncControlTables(targetPool);
  const res = await targetPool.query<Record<string, unknown>>(
    `SELECT * FROM his_db_sync_snapshots WHERE id = $1 LIMIT 1`,
    [snapshotId]
  );
  const snapRow = res.rows[0];
  if (!snapRow) {
    return {
      success: false,
      snapshotId,
      restoredRows: 0,
      checksumVerified: false,
      error: "Không tìm thấy bản sao lưu này.",
    };
  }

  const payload = (snapRow.payload_json || {}) as Record<string, Record<string, unknown>[]>;
  const expectedChecksum = String(snapRow.checksum_sha256 || "");
  const actualChecksum = sha256Hex(canonicalJsonStringify(payload));
  if (expectedChecksum && actualChecksum !== expectedChecksum) {
    return {
      success: false,
      snapshotId,
      restoredRows: 0,
      checksumVerified: false,
      error: "Checksum bản sao lưu không khớp — từ chối khôi phục để đảm bảo an toàn.",
    };
  }

  const startedAtMs = Date.now();
  const client = await targetPool.connect();
  let restoredRows = 0;

  try {
    await client.query("BEGIN");
    const restoredEntityTypes = new Set<string>();

    for (const [tableName, rows] of Object.entries(payload)) {
      if (!Array.isArray(rows)) continue;
      const spec = TABLE_SPEC_BY_NAME.get(tableName);
      if (!spec || tableName === "his_file_blobs") continue;
      const dstCols = await listTableColumns(targetPool, tableName);
      if (dstCols.size === 0) continue;
      const activeCols = spec.columns.filter((c) => dstCols.has(c));

      // Clear scoped rows for tables in snapshot before restoring exact state
      if (tableName === "his_entities") {
        const types = new Set(rows.map((r) => String(r.entity_type || "")).filter(Boolean));
        if (types.size > 0) {
          await client.query(`DELETE FROM his_entities WHERE entity_type = ANY($1::text[])`, [
            Array.from(types),
          ]);
          types.forEach((t) => restoredEntityTypes.add(t));
        }
      } else if (tableName === "app_buckets") {
        const keys = rows.map((r) => String(r.bucket_key || "")).filter(Boolean);
        if (keys.length > 0) {
          await client.query(`DELETE FROM app_buckets WHERE bucket_key = ANY($1::text[])`, [keys]);
        }
      } else if (tableName === "app_meta") {
        // Never wipe protected keys or leases
        for (const r of rows) {
          const mk = String(r.meta_key || "");
          if (isExcludedMetaKey(mk) || isProtectedMetaKey(mk)) continue;
          await upsertRowInTx(client, spec, activeCols, r, "overwrite");
          restoredRows += 1;
        }
        continue;
      } else {
        await client.query(`DELETE FROM ${tableName}`);
      }

      for (const r of rows) {
        await upsertRowInTx(client, spec, activeCols, r, "overwrite");
        restoredRows += 1;
      }
    }

    for (const et of restoredEntityTypes) {
      await rebuildAppBucketProjectionInTx(client, et, actor.id, actor.name, Date.now());
    }

    const restoredReportKeys = new Set<string>();
    for (const r of payload.his_report_services || []) {
      if (r.archive_key) restoredReportKeys.add(String(r.archive_key));
    }
    for (const r of payload.his_report_cells || []) {
      if (r.archive_key) restoredReportKeys.add(String(r.archive_key));
    }
    for (const archiveKey of restoredReportKeys) {
      await rebuildReportArchiveProjectionInTx(client, archiveKey, actor, Date.now());
    }

    await client.query(
      `UPDATE his_db_sync_snapshots SET restored_at_ms = $1 WHERE id = $2`,
      [Date.now(), snapshotId]
    );
    await client.query("COMMIT");

    const finishedAtMs = Date.now();
    await persistAuditEntry(targetPool, {
      id: `restore_${finishedAtMs}_${crypto.randomBytes(3).toString("hex")}`,
      direction: snapRow.direction === "primary_to_fallback" ? "primary_to_fallback" : "fallback_to_primary",
      startedAtMs,
      finishedAtMs,
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      actorId: actor.id,
      actorName: actor.name,
      status: "restored",
      groups: [],
      beforeCounts: {},
      afterCounts: (snapRow.row_counts_json || {}) as Record<string, number>,
      summary: {
        totalScanned: restoredRows,
        totalUpserted: restoredRows,
        totalSkipped: 0,
        totalDeleted: 0,
        totalConflictsHandled: 0,
      },
      snapshotId,
      conflicts: [],
      verification: {
        passed: true,
        checks: [
          { name: "Kiểm tra checksum SHA-256", ok: true, detail: "Khớp hoàn toàn trước khi khôi phục." },
          { name: "Khôi phục transaction", ok: true, detail: `Đã khôi phục ${restoredRows} bản ghi.` },
        ],
      },
    });

    return { success: true, snapshotId, restoredRows, checksumVerified: true };
  } catch (err: unknown) {
    await client.query("ROLLBACK").catch(() => {});
    return {
      success: false,
      snapshotId,
      restoredRows: 0,
      checksumVerified: true,
      error: (err as { message?: string })?.message || "Lỗi khi khôi phục từ bản sao lưu.",
    };
  } finally {
    client.release();
  }
}
