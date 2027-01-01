import type { Pool } from "pg";
import { isPostgresQuotaExceededError } from "./dbQuotaGuard";

export type DbProviderLabel = "Neon" | "Supabase" | "PostgreSQL" | "none";
export type DbActiveRole = "primary" | "fallback" | "none";
export type DbSwitchMode = "auto" | "primary" | "fallback";
export type DbSyncDirection = "fallback_to_primary" | "primary_to_fallback";

export interface DbEndpointSummary {
  configured: boolean;
  provider: DbProviderLabel;
  hostLabel: string | null;
}

export interface TableSyncStat {
  table: string;
  scanned: number;
  upserted: number;
  skipped: number;
  error?: string;
}

export interface DatabaseSyncReport {
  direction: DbSyncDirection;
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  success: boolean;
  totalScanned: number;
  totalUpserted: number;
  totalSkipped: number;
  tables: TableSyncStat[];
  error?: string;
}

export interface SyncTableSpec {
  table: string;
  primaryKeys: readonly string[];
  columns: readonly string[];
  jsonbColumns?: readonly string[];
  updatedAtMsColumn?: string;
  updatedAtTsColumn?: string;
  insertOnly?: boolean;
  batchSize?: number;
  excludeMetaPrefixes?: readonly string[];
  protectedMetaKeys?: readonly string[];
}

/**
 * Ephemeral app_meta prefixes that must never be replicated across databases.
 */
export const EXCLUDED_APP_META_PREFIXES: readonly string[] = [
  "telegram_poll_lease_",
  "tg_upd_",
];

/**
 * Security-sensitive / DB-local app_meta keys protected from automatic overwrite.
 * Overwriting session_secret or revocation/lock state would invalidate active user logins.
 */
export const PROTECTED_APP_META_KEYS: readonly string[] = [
  "session_secret",
  "session_revocation_state_v1",
  "session_lock_state_v1",
  "normalized_migration_v1",
];

/**
 * Static allowlist of all application PostgreSQL tables synchronized between Neon & Supabase.
 * All identifiers are hardcoded here (never accepted from client input).
 */
export const SYNC_TABLE_SPECS: readonly SyncTableSpec[] = [
  {
    table: "app_buckets",
    primaryKeys: ["bucket_key"],
    columns: [
      "bucket_key",
      "items",
      "item_count",
      "updated_by_id",
      "updated_by_name",
      "updated_at_ms",
      "updated_at",
    ],
    jsonbColumns: ["items"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 10,
  },
  {
    table: "app_report_archives",
    primaryKeys: ["archive_key"],
    columns: [
      "archive_key",
      "year",
      "month_key",
      "items",
      "updated_by_id",
      "updated_by_name",
      "updated_at_ms",
      "updated_at",
    ],
    jsonbColumns: ["items"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 10,
  },
  {
    table: "app_meta",
    primaryKeys: ["meta_key"],
    columns: ["meta_key", "meta_value", "updated_at"],
    updatedAtTsColumn: "updated_at",
    excludeMetaPrefixes: EXCLUDED_APP_META_PREFIXES,
    protectedMetaKeys: PROTECTED_APP_META_KEYS,
    batchSize: 50,
  },
  {
    table: "his_entities",
    primaryKeys: ["entity_type", "entity_id"],
    columns: [
      "entity_type",
      "entity_id",
      "sort_order",
      "data",
      "version",
      "updated_by_id",
      "updated_by_name",
      "updated_at_ms",
      "deleted_at_ms",
      "updated_at",
    ],
    jsonbColumns: ["data"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 100,
  },
  {
    table: "his_report_services",
    primaryKeys: ["archive_key", "service_id"],
    columns: [
      "archive_key",
      "year",
      "month_key",
      "service_id",
      "category",
      "name",
      "sort_order",
      "meta",
      "updated_at_ms",
      "deleted_at_ms",
    ],
    jsonbColumns: ["meta"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 200,
  },
  {
    table: "his_report_cells",
    primaryKeys: ["archive_key", "service_id", "day"],
    columns: [
      "archive_key",
      "service_id",
      "day",
      "bh",
      "nd",
      "is_manual",
      "manual_by",
      "manual_at",
      "updated_at_ms",
    ],
    jsonbColumns: ["bh", "nd"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 400,
  },
  {
    table: "his_file_blobs",
    primaryKeys: ["id"],
    columns: [
      "id",
      "filename",
      "mime_type",
      "size_bytes",
      "sha256",
      "content",
      "uploader_id",
      "uploader_name",
      "scope",
      "created_at_ms",
      "created_at",
    ],
    insertOnly: true,
    batchSize: 5,
  },
  {
    table: "his_user_preferences",
    primaryKeys: ["user_id", "pref_key"],
    columns: ["user_id", "pref_key", "value", "updated_at_ms", "updated_at"],
    jsonbColumns: ["value"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 100,
  },
  {
    table: "his_reminder_logs",
    primaryKeys: ["scope", "target_id"],
    columns: [
      "scope",
      "target_id",
      "last_reminded_at",
      "count",
      "channel",
      "reminded_by_id",
      "updated_at_ms",
    ],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 200,
  },
  {
    table: "his_telegram_notification_logs",
    primaryKeys: ["id"],
    columns: [
      "id",
      "execution_key",
      "rule_id",
      "rule_name",
      "target_date_vn",
      "scheduled_at_vn",
      "triggered_at_vn",
      "triggered_at_ms",
      "trigger_mode",
      "recipient",
      "status",
      "telegram_sent",
      "in_app_saved",
      "message_count",
      "retry_count",
      "retry_of_id",
      "summary",
      "error_message",
      "host_label",
      "updated_at",
    ],
    insertOnly: true,
    batchSize: 100,
  },
  {
    table: "his_telegram_service_snapshots",
    primaryKeys: ["snapshot_key"],
    columns: ["snapshot_key", "date_iso", "captured_at_vn", "payload_json", "updated_at"],
    jsonbColumns: ["payload_json"],
    updatedAtTsColumn: "updated_at",
    batchSize: 20,
  },
  {
    table: "his_attendance_symbols",
    primaryKeys: ["id"],
    columns: [
      "id",
      "code",
      "description",
      "day_value_type",
      "category",
      "is_active",
      "is_system_default",
      "sort_order",
      "color_token",
      "aliases",
      "weights",
      "updated_at_ms",
    ],
    jsonbColumns: ["aliases", "weights"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 100,
  },
  {
    table: "his_attendance_periods",
    primaryKeys: ["period_key"],
    columns: [
      "period_key",
      "year",
      "month",
      "status",
      "hospital_name",
      "department_title",
      "signers",
      "version",
      "updated_by_id",
      "updated_by_name",
      "updated_at_ms",
    ],
    jsonbColumns: ["signers"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 50,
  },
  {
    table: "his_attendance_records",
    primaryKeys: ["id"],
    columns: [
      "id",
      "year",
      "month",
      "user_id",
      "day_of_month",
      "symbol_code",
      "raw_symbol",
      "note",
      "source",
      "linked_leave_request_id",
      "rule_snapshot",
      "version",
      "updated_by_id",
      "updated_by_name",
      "updated_at_ms",
    ],
    jsonbColumns: ["rule_snapshot"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 300,
  },
  {
    table: "his_annual_leave_balances",
    primaryKeys: ["id"],
    columns: [
      "id",
      "year",
      "user_id",
      "opening_balance",
      "annual_entitlement",
      "seniority_bonus",
      "occupational_bonus",
      "seniority_mode",
      "approved_adjustments",
      "eligible_carry_over",
      "manual_monthly_override",
      "note",
      "version",
      "updated_by_id",
      "updated_by_name",
      "updated_at_ms",
    ],
    jsonbColumns: ["manual_monthly_override"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 100,
  },
  {
    table: "his_attendance_leave_requests",
    primaryKeys: ["id"],
    columns: [
      "id",
      "user_id",
      "user_name",
      "department",
      "room",
      "year",
      "leave_category",
      "symbol_code",
      "dates",
      "total_days",
      "reason",
      "substitute_user_id",
      "substitute_user_name",
      "status",
      "submitted_at",
      "reviewed_by_id",
      "reviewed_by_name",
      "reviewed_at",
      "review_note",
      "synced_to_attendance",
      "audit_history",
      "version",
      "created_at",
      "updated_at_ms",
    ],
    jsonbColumns: ["dates", "audit_history"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 100,
  },
  {
    table: "his_attendance_import_history",
    primaryKeys: ["id"],
    columns: [
      "id",
      "import_type",
      "file_name",
      "year",
      "month",
      "total_rows",
      "imported_count",
      "skipped_count",
      "status",
      "actor_id",
      "actor_name",
      "created_at",
      "created_at_ms",
      "summary_note",
    ],
    insertOnly: true,
    batchSize: 100,
  },
  {
    table: "his_attendance_audit_logs",
    primaryKeys: ["id"],
    columns: [
      "id",
      "created_at",
      "created_at_ms",
      "actor_id",
      "actor_name",
      "action_type",
      "year",
      "month",
      "target_user_id",
      "target_user_name",
      "target_date",
      "previous_value",
      "new_value",
      "import_source",
      "detail",
    ],
    insertOnly: true,
    batchSize: 200,
  },
  {
    table: "his_attendance_settings",
    primaryKeys: ["settings_key"],
    columns: [
      "settings_key",
      "payload",
      "version",
      "updated_by_id",
      "updated_by_name",
      "updated_at_ms",
    ],
    jsonbColumns: ["payload"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 50,
  },
  {
    table: "his_weekly_roster_state",
    primaryKeys: ["id"],
    columns: [
      "id",
      "apps_script_url",
      "updated_at_ms",
      "updated_by_id",
      "updated_by_name",
      "overrides",
    ],
    jsonbColumns: ["overrides"],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 20,
  },
  {
    table: "his_leave_sheet_config",
    primaryKeys: ["id"],
    columns: [
      "id",
      "apps_script_url",
      "last_synced_at",
      "last_sync_url",
      "updated_at_ms",
      "updated_by_id",
      "updated_by_name",
      "auto_sync_enabled",
      "auto_sync_interval_minutes",
      "auto_sync_updated_at_ms",
      "last_auto_sync_error",
      "last_auto_sync_attempt_ms",
    ],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 20,
  },
  {
    table: "his_ai_user_memory",
    primaryKeys: ["id"],
    columns: [
      "id",
      "user_id",
      "scope",
      "category",
      "content",
      "source",
      "verified_status",
      "created_at",
      "updated_at",
      "updated_at_ms",
    ],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 100,
  },
  {
    table: "his_ai_user_preferences",
    primaryKeys: ["user_id"],
    columns: [
      "user_id",
      "assistant_name",
      "communication_style",
      "detail_level",
      "date_format",
      "number_format",
      "proactive_alerts_enabled",
      "custom_instructions",
      "updated_at_ms",
    ],
    updatedAtMsColumn: "updated_at_ms",
    batchSize: 100,
  },
  {
    table: "his_ai_feedback",
    primaryKeys: ["id"],
    columns: [
      "id",
      "user_id",
      "user_name",
      "message_id",
      "question",
      "answer_excerpt",
      "rating",
      "comment",
      "correction_text",
      "verification_status",
      "verification_note",
      "created_at",
      "created_at_ms",
    ],
    insertOnly: true,
    batchSize: 100,
  },
];

export function stripEnvUrlQuotes(raw: string | undefined): string {
  let clean = String(raw || "").trim();
  if (
    (clean.startsWith('"') && clean.endsWith('"')) ||
    (clean.startsWith("'") && clean.endsWith("'"))
  ) {
    clean = clean.slice(1, -1).trim();
  }
  return clean;
}

/**
 * Produces an actionable, non-secret Vietnamese diagnostic message for DB connection failures.
 * Never echoes usernames, passwords, query params, or raw connection strings.
 */
export function classifySafePgConnectionError(
  err: unknown,
  provider: DbProviderLabel,
  connStr?: string
): string {
  const label = provider === "none" ? "PostgreSQL" : provider;
  const envHint =
    provider === "Supabase" ? "SUPABASE_DATABASE_URL" : "EXTERNAL_DATABASE_URL";
  const cleanedConn = stripEnvUrlQuotes(connStr);

  if (cleanedConn) {
    if (!/^postgres(ql)?:\/\//i.test(cleanedConn)) {
      return `Định dạng ${envHint} không hợp lệ (phải bắt đầu bằng postgresql:// hoặc postgres://).`;
    }
    if (/\[YOUR-PASSWORD\]/i.test(cleanedConn)) {
      return `Biến ${envHint} vẫn còn chữ [YOUR-PASSWORD]. Vui lòng thay bằng mật khẩu database thật (xóa cả dấu ngoặc vuông).`;
    }
  }

  const rawMsg =
    typeof (err as { message?: unknown })?.message === "string"
      ? (err as { message: string }).message
      : String(err || "");
  const code =
    typeof (err as { code?: unknown })?.code === "string"
      ? (err as { code: string }).code
      : "";
  const lower = rawMsg.toLowerCase();

  if (isPostgresQuotaExceededError(err)) {
    return `Cơ sở dữ liệu ${label} đã vượt hạn mức dung lượng/lưu lượng tháng (Quota exceeded).`;
  }
  if (code === "28P01" || lower.includes("password authentication failed")) {
    return `Sai mật khẩu kết nối ${label} (mã 28P01). Vui lòng kiểm tra lại mật khẩu trong ${envHint} (tránh ký tự đặc biệt chưa mã hóa).`;
  }
  if (lower.includes("tenant or user not found")) {
    return `Sai tên user hoặc máy chủ Pooler của ${label} (Tenant or user not found). Hãy copy lại đúng chuỗi Session pooler trong nút Connect.`;
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || lower.includes("getaddrinfo")) {
    return `Không tìm thấy máy chủ ${label} (${code || "ENOTFOUND"}). Vui lòng kiểm tra ${envHint}${provider === "Supabase" ? " (nên dùng Session pooler thay vì Direct connection)." : "."}`;
  }
  if (code === "ENETUNREACH" || code === "ECONNREFUSED" || lower.includes("connect econnrefused") || lower.includes("enetunreach")) {
    return `Không thể kết nối mạng tới ${label} (${code || "ECONNREFUSED"}).${provider === "Supabase" ? " Nếu đang dùng Direct connection (IPv6), hãy đổi sang Session pooler trong nút Connect." : " Vui lòng kiểm tra máy chủ database."}`;
  }
  if (code === "ETIMEDOUT" || lower.includes("timeout")) {
    return `Hết thời gian chờ kết nối tới ${label} (timeout). Vui lòng kiểm tra dự án ${label} có đang hoạt động (Active) không.`;
  }
  if (lower.includes("invalid url") || lower.includes("cannot parse")) {
    return `Chuỗi kết nối ${envHint} không đúng định dạng URL (nếu mật khẩu có @, #, /, ? hãy URL-encode hoặc đặt mật khẩu chỉ gồm chữ và số).`;
  }
  if (lower.includes("self-signed") || lower.includes("certificate") || lower.includes("ssl")) {
    return `Lỗi xác thực SSL khi kết nối ${label}. Vui lòng kiểm tra tham số sslmode trong ${envHint}.`;
  }
  if (code === "3D000" || lower.includes("database") && lower.includes("does not exist")) {
    return `Tên database trong ${envHint} không tồn tại (${label}).`;
  }
  if (code === "53300" || lower.includes("too many clients")) {
    return `${label} đang hết slot kết nối (too many clients). Hãy dùng Session/Transaction pooler.`;
  }
  const safeCode = code ? ` (mã ${code})` : "";
  return `Không thể kết nối tới ${label}${safeCode}. Vui lòng kiểm tra lại ${envHint}.`;
}

export function detectDbProvider(connStr: string): DbProviderLabel {
  const clean = connStr.trim();
  if (!clean) return "none";
  const lower = clean.toLowerCase();
  if (lower.includes(".neon.tech") || lower.includes("neon.")) return "Neon";
  if (lower.includes("supabase.co") || lower.includes("supabase.com")) return "Supabase";
  return "PostgreSQL";
}

/**
 * Extracts only non-secret hostname metadata for Admin diagnostics (never credentials or paths).
 */
export function summarizeDbEndpoint(connStr: string): DbEndpointSummary {
  const clean = connStr.trim();
  if (!clean) {
    return { configured: false, provider: "none", hostLabel: null };
  }
  const provider = detectDbProvider(clean);
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname || "";
    const safeHost = host.length > 64 ? `${host.slice(0, 61)}...` : host;
    return {
      configured: true,
      provider,
      hostLabel: safeHost || null,
    };
  } catch {
    return {
      configured: true,
      provider,
      hostLabel: "(đã cấu hình)",
    };
  }
}

export function buildUpsertSql(spec: SyncTableSpec, activeColumns: readonly string[]): string {
  const jsonbSet = new Set(spec.jsonbColumns || []);
  const colList = activeColumns.join(", ");
  const placeholders = activeColumns
    .map((c, idx) => (jsonbSet.has(c) ? `$${idx + 1}::jsonb` : `$${idx + 1}`))
    .join(", ");
  const pkList = spec.primaryKeys.join(", ");

  if (spec.insertOnly) {
    return `INSERT INTO ${spec.table} (${colList}) VALUES (${placeholders}) ON CONFLICT (${pkList}) DO NOTHING`;
  }

  const pkSet = new Set(spec.primaryKeys);
  const updateCols = activeColumns.filter((c) => !pkSet.has(c));
  if (updateCols.length === 0) {
    return `INSERT INTO ${spec.table} (${colList}) VALUES (${placeholders}) ON CONFLICT (${pkList}) DO NOTHING`;
  }

  const setClause = updateCols.map((c) => `${c} = EXCLUDED.${c}`).join(", ");
  const conditions: string[] = [];
  if (spec.updatedAtMsColumn && activeColumns.includes(spec.updatedAtMsColumn)) {
    conditions.push(
      `COALESCE(EXCLUDED.${spec.updatedAtMsColumn}, 0) >= COALESCE(${spec.table}.${spec.updatedAtMsColumn}, 0)`
    );
  } else if (spec.updatedAtTsColumn && activeColumns.includes(spec.updatedAtTsColumn)) {
    conditions.push(`EXCLUDED.${spec.updatedAtTsColumn} >= ${spec.table}.${spec.updatedAtTsColumn}`);
  }
  if (spec.table === "his_report_cells" && activeColumns.includes("is_manual")) {
    conditions.push(`(EXCLUDED.is_manual = TRUE OR ${spec.table}.is_manual IS DISTINCT FROM TRUE)`);
  }
  const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";

  return `INSERT INTO ${spec.table} (${colList}) VALUES (${placeholders}) ON CONFLICT (${pkList}) DO UPDATE SET ${setClause}${whereClause}`;
}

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

async function listTableColumns(pool: Pool, tableName: string): Promise<Set<string>> {
  const res = await pool.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1`,
    [tableName]
  );
  return new Set(res.rows.map((r) => r.column_name));
}

function shouldSkipRow(spec: SyncTableSpec, row: Record<string, unknown>): boolean {
  if (spec.table !== "app_meta") return false;
  const key = String(row.meta_key || "");
  if (spec.excludeMetaPrefixes?.some((prefix) => key.startsWith(prefix))) {
    return true;
  }
  if (spec.protectedMetaKeys?.includes(key)) {
    return true;
  }
  return false;
}

/**
 * Safely merges all common tables from sourcePool into targetPool using newest-wins semantics
 * for mutable tables and insert-only semantics for append-only audit/log/blob tables.
 */
export async function mergePostgresDatabases(
  sourcePool: Pool,
  targetPool: Pool,
  direction: DbSyncDirection
): Promise<DatabaseSyncReport> {
  const startedAtMs = Date.now();
  const tables: TableSyncStat[] = [];
  let totalScanned = 0;
  let totalUpserted = 0;
  let totalSkipped = 0;
  let fatalError: string | undefined;

  for (const spec of SYNC_TABLE_SPECS) {
    const stat: TableSyncStat = {
      table: spec.table,
      scanned: 0,
      upserted: 0,
      skipped: 0,
    };

    try {
      const [srcCols, dstCols] = await Promise.all([
        listTableColumns(sourcePool, spec.table),
        listTableColumns(targetPool, spec.table),
      ]);

      // Skip table gracefully if it has not been created on either side yet
      if (srcCols.size === 0 || dstCols.size === 0) {
        tables.push(stat);
        continue;
      }

      const activeColumns = spec.columns.filter((c) => srcCols.has(c) && dstCols.has(c));
      if (spec.primaryKeys.some((pk) => !activeColumns.includes(pk))) {
        stat.error = "Thiếu cột khóa chính tương thích.";
        tables.push(stat);
        continue;
      }

      const jsonbSet = new Set(spec.jsonbColumns || []);
      const batchSize = spec.batchSize || 100;
      const selectCols = activeColumns.join(", ");
      const orderCols = spec.primaryKeys.join(", ");
      const upsertSql = buildUpsertSql(spec, activeColumns);

      let offset = 0;
      while (true) {
        const res = await sourcePool.query<Record<string, unknown>>(
          `SELECT ${selectCols} FROM ${spec.table} ORDER BY ${orderCols} LIMIT $1 OFFSET $2`,
          [batchSize, offset]
        );
        if (res.rows.length === 0) break;

        for (const row of res.rows) {
          stat.scanned += 1;
          if (shouldSkipRow(spec, row)) {
            stat.skipped += 1;
            continue;
          }
          const params = activeColumns.map((col) =>
            serializeParamValue(row[col], jsonbSet.has(col))
          );
          const writeRes = await targetPool.query(upsertSql, params);
          if ((writeRes.rowCount || 0) > 0) {
            stat.upserted += 1;
          } else {
            stat.skipped += 1;
          }
        }

        if (res.rows.length < batchSize) break;
        offset += batchSize;
      }
    } catch (err: unknown) {
      const msg = (err as { message?: string })?.message || String(err);
      if (isPostgresQuotaExceededError(err)) {
        stat.error = "Vượt hạn mức cơ sở dữ liệu trong khi đồng bộ.";
        fatalError = stat.error;
        tables.push(stat);
        break;
      }
      // Handle unique code collision on attendance symbols gracefully
      stat.error = msg.slice(0, 180);
    }

    totalScanned += stat.scanned;
    totalUpserted += stat.upserted;
    totalSkipped += stat.skipped;
    tables.push(stat);
  }

  const finishedAtMs = Date.now();
  const hasTableError = tables.some((t) => Boolean(t.error));
  return {
    direction,
    startedAtMs,
    finishedAtMs,
    durationMs: Math.max(0, finishedAtMs - startedAtMs),
    success: !fatalError && !hasTableError,
    totalScanned,
    totalUpserted,
    totalSkipped,
    tables,
    ...(fatalError ? { error: fatalError } : {}),
  };
}
