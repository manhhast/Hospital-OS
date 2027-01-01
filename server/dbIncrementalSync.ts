import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import {
  EXCLUDED_APP_META_PREFIXES,
  PROTECTED_APP_META_KEYS,
  SYNC_TABLE_SPECS,
  type SyncTableSpec,
} from "./dbFailoverManager";
import {
  ensureSyncControlTables,
  listTableColumns,
  persistAuditEntry,
  rebuildReportArchiveProjectionInTx,
  upsertRowInTx,
  withDbSyncAdvisoryLock,
} from "./dbSyncEngine";
import { rebuildAppBucketProjectionInTx } from "./normalizedStore";

export const INCREMENTAL_CHECKPOINT_KEY = "primary_to_fallback:outbox";
export const INCREMENTAL_TIMEZONE = "Asia/Ho_Chi_Minh";
export const DEFAULT_SYNC_HOUR_VN = 1;
export const DEFAULT_SYNC_MINUTE_VN = 0;
export const DEFAULT_OUTBOX_BATCH_SIZE = 200;
export const DEFAULT_MAX_EVENTS_PER_RUN = 5000;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_BASE_RETRY_MS = 60_000; // 1 min -> 2m -> 4m -> 8m -> 16m
export const DEFAULT_MAX_RETRY_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_LEASE_TTL_MS = 2 * 60 * 1000; // 2 minutes
export const DEFAULT_RETENTION_DAYS = 14;

export type IncrementalTriggerMode =
  | "scheduled_cron"
  | "backend_scheduler"
  | "catch_up"
  | "admin_manual"
  | "admin_bootstrap"
  | "retry_sweep";

export type OutboxEventOp = "I" | "U" | "D";
export type OutboxEventStatus =
  | "pending"
  | "processing"
  | "synced"
  | "failed"
  | "dead_letter"
  | "skipped";

export interface IncrementalSyncConfig {
  enabled: boolean;
  hourVn: number;
  minuteVn: number;
  batchSize: number;
  maxEventsPerRun: number;
  maxAttempts: number;
  baseRetryMs: number;
  retentionDays: number;
  bootstrapCompleted: boolean;
}

export interface IncrementalSyncCheckpoint {
  checkpointKey: string;
  direction: "primary_to_fallback";
  lastOutboxId: number;
  lastRunDateVn: string | null;
  lastSuccessAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastStatus: string | null;
  lastError: string | null;
  totalSyncedRows: number;
  config: IncrementalSyncConfig;
  updatedAtMs: number;
}

export interface OutboxQueueSummary {
  pending: number;
  processing: number;
  failed: number;
  deadLetter: number;
  synced: number;
  skipped: number;
  oldestPendingAtMs: number | null;
  nextRetryAtMs: number | null;
  staleLeases: number;
}

export interface IncrementalSyncRunResult {
  success: boolean;
  skipped?: boolean;
  skipReason?: string;
  runId: string;
  triggerMode: IncrementalTriggerMode;
  mode: "incremental" | "bootstrap";
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  checkpointBefore: number;
  checkpointAfter: number;
  reclaimedStaleLeases: number;
  fetchedEvents: number;
  coalescedKeys: number;
  insertedOrUpdated: number;
  deleted: number;
  skippedEvents: number;
  failedEvents: number;
  deadLetterEvents: number;
  prunedSyncedRows: number;
  rebuiltBucketTypes: string[];
  rebuiltArchiveKeys: string[];
  tableStats: Record<
    string,
    { upserted: number; deleted: number; skipped: number; failed: number }
  >;
  error?: string;
}

export interface OutboxRowPreview {
  id: number;
  eventKey: string;
  tableName: string;
  op: OutboxEventOp;
  pkKey: string;
  status: OutboxEventStatus;
  attempts: number;
  nextRetryAtMs: number;
  changedAtMs: number;
  lastError: string | null;
  syncedAtMs: number | null;
}

export interface TriggerInstallResult {
  installedCount: number;
  skippedTables: string[];
  tables: string[];
  error?: string;
}

export interface VietnamClockParts {
  dateIso: string; // YYYY-MM-DD
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const TABLE_SPEC_BY_NAME = new Map<string, SyncTableSpec>(
  SYNC_TABLE_SPECS.map((s) => [s.table, s])
);

const SENSITIVE_META_KEY_REGEX = /(secret|token|password|pairing|apikey|api_key)/i;

export function getDefaultIncrementalConfig(): IncrementalSyncConfig {
  return {
    enabled: true,
    hourVn: DEFAULT_SYNC_HOUR_VN,
    minuteVn: DEFAULT_SYNC_MINUTE_VN,
    batchSize: DEFAULT_OUTBOX_BATCH_SIZE,
    maxEventsPerRun: DEFAULT_MAX_EVENTS_PER_RUN,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    baseRetryMs: DEFAULT_BASE_RETRY_MS,
    retentionDays: DEFAULT_RETENTION_DAYS,
    bootstrapCompleted: false,
  };
}

export function normalizeIncrementalConfig(
  raw: Partial<IncrementalSyncConfig> | null | undefined,
  fallback?: IncrementalSyncConfig
): IncrementalSyncConfig {
  const base = fallback ?? getDefaultIncrementalConfig();
  const clampInt = (val: unknown, min: number, max: number, def: number): number => {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  };
  return {
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : base.enabled,
    hourVn: clampInt(raw?.hourVn, 0, 23, base.hourVn),
    minuteVn: clampInt(raw?.minuteVn, 0, 59, base.minuteVn),
    batchSize: clampInt(raw?.batchSize, 10, 500, base.batchSize),
    maxEventsPerRun: clampInt(raw?.maxEventsPerRun, 50, 25000, base.maxEventsPerRun),
    maxAttempts: clampInt(raw?.maxAttempts, 1, 20, base.maxAttempts),
    baseRetryMs: clampInt(raw?.baseRetryMs, 5_000, 3_600_000, base.baseRetryMs),
    retentionDays: clampInt(raw?.retentionDays, 1, 90, base.retentionDays),
    bootstrapCompleted:
      typeof raw?.bootstrapCompleted === "boolean"
        ? raw.bootstrapCompleted
        : base.bootstrapCompleted,
  };
}

function isProtectedMetaKey(metaKey: string): boolean {
  return PROTECTED_APP_META_KEYS.includes(metaKey);
}

function isExcludedMetaKey(metaKey: string): boolean {
  return EXCLUDED_APP_META_PREFIXES.some((prefix) => metaKey.startsWith(prefix));
}

function sanitizeSyncError(err: unknown): string {
  const raw =
    typeof err === "string"
      ? err
      : typeof (err as { message?: unknown })?.message === "string"
      ? String((err as { message?: unknown }).message)
      : "Lỗi đồng bộ không xác định.";
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[redacted]")
    .replace(/(password|token|secret|apikey|api_key)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .slice(0, 500);
}

function makePkKey(tableName: string, pks: readonly string[], pkObj: Record<string, unknown>): string {
  const parts = pks.map((k) => {
    const v = pkObj[k];
    return v === null || v === undefined ? "" : String(v);
  });
  return `${tableName}::${parts.join("::")}`;
}

export function buildExponentialRetryDelayMs(
  attempts: number,
  baseRetryMs = DEFAULT_BASE_RETRY_MS,
  maxRetryMs = DEFAULT_MAX_RETRY_MS
): number {
  const exp = Math.max(0, Math.min(12, attempts - 1));
  return Math.min(maxRetryMs, Math.max(1000, baseRetryMs * Math.pow(2, exp)));
}

/**
 * Constant-time verification for external cron webhook calls (e.g. Supabase pg_cron + pg_net,
 * GitHub Actions, Cloud Scheduler). Fails closed when DB_SYNC_CRON_SECRET is unset.
 */
export function verifyCronWebhookSecret(
  providedSecret: string | undefined | null,
  expectedSecret: string | undefined | null = process.env.DB_SYNC_CRON_SECRET
): { ok: true } | { ok: false; status: number; error: string } {
  const expected = String(expectedSecret || "").trim();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      error: "Chưa cấu hình DB_SYNC_CRON_SECRET trên máy chủ. Endpoint lịch tự động đang tạm khóa để bảo mật.",
    };
  }
  const provided = String(providedSecret || "").trim();
  if (!provided) {
    return { ok: false, status: 401, error: "Thiếu mã xác thực lịch đồng bộ." };
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 403, error: "Mã xác thực lịch đồng bộ không hợp lệ." };
  }
  return { ok: true };
}

// ============================================================================
// 1. VIETNAM TIMEZONE (Asia/Ho_Chi_Minh, UTC+7) SCHEDULE HELPERS
// ============================================================================

const vnDateTimeFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: INCREMENTAL_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function getVietnamClockParts(nowMs = Date.now()): VietnamClockParts {
  const parts = vnDateTimeFormatter.formatToParts(new Date(nowMs));
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const year = Number(map.year || 1970);
  const month = Number(map.month || 1);
  const day = Number(map.day || 1);
  const hour = Number(map.hour || 0) % 24;
  const minute = Number(map.minute || 0);
  const second = Number(map.second || 0);
  const dateIso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(
    day
  ).padStart(2, "0")}`;
  return { dateIso, year, month, day, hour, minute, second };
}

/**
 * Asia/Ho_Chi_Minh has no DST (permanent UTC+7).
 * Converts a local Vietnam date+time into exact UTC epoch milliseconds.
 */
export function vnDateTimeToEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0
): number {
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  return utcMs - 7 * 60 * 60 * 1000;
}

export function computeNextScheduledRunAtMs(
  config: Pick<IncrementalSyncConfig, "enabled" | "hourVn" | "minuteVn">,
  lastRunDateVn: string | null,
  nowMs = Date.now()
): number | null {
  if (!config.enabled) return null;
  const vn = getVietnamClockParts(nowMs);
  const todayTargetMs = vnDateTimeToEpochMs(
    vn.year,
    vn.month,
    vn.day,
    config.hourVn,
    config.minuteVn,
    0
  );
  if (lastRunDateVn !== vn.dateIso && nowMs <= todayTargetMs) {
    return todayTargetMs;
  }
  if (lastRunDateVn !== vn.dateIso && nowMs > todayTargetMs) {
    // Already past today's slot and hasn't run yet -> due immediately (catch-up)
    return nowMs;
  }
  // Already ran today -> tomorrow at HH:mm VN
  const tomorrowDate = new Date(Date.UTC(vn.year, vn.month - 1, vn.day + 1));
  return vnDateTimeToEpochMs(
    tomorrowDate.getUTCFullYear(),
    tomorrowDate.getUTCMonth() + 1,
    tomorrowDate.getUTCDate(),
    config.hourVn,
    config.minuteVn,
    0
  );
}

export function isScheduledSyncDue(
  config: Pick<IncrementalSyncConfig, "enabled" | "hourVn" | "minuteVn">,
  lastRunDateVn: string | null,
  nowMs = Date.now()
): boolean {
  if (!config.enabled) return false;
  const vn = getVietnamClockParts(nowMs);
  if (lastRunDateVn === vn.dateIso) return false;
  const nowMinOfDay = vn.hour * 60 + vn.minute;
  const targetMinOfDay = config.hourVn * 60 + config.minuteVn;
  return nowMinOfDay >= targetMinOfDay;
}

// ============================================================================
// 2. OUTBOX & CHECKPOINT SCHEMA + IDEMPOTENT TRIGGERS
// ============================================================================

export async function ensureIncrementalSyncSchema(pool: Pool): Promise<void> {
  await ensureSyncControlTables(pool);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS his_db_change_outbox (
      id BIGSERIAL PRIMARY KEY,
      event_key TEXT NOT NULL UNIQUE,
      table_name TEXT NOT NULL,
      op CHAR(1) NOT NULL CHECK (op IN ('I', 'U', 'D')),
      pk_json JSONB NOT NULL,
      pk_key TEXT NOT NULL,
      changed_at_ms BIGINT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'synced', 'failed', 'dead_letter', 'skipped')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at_ms BIGINT NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_until_ms BIGINT,
      last_error TEXT,
      synced_at_ms BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_his_outbox_status_retry_id
      ON his_db_change_outbox (status, next_retry_at_ms, id);
    CREATE INDEX IF NOT EXISTS idx_his_outbox_table_pk_id
      ON his_db_change_outbox (table_name, pk_key, id DESC);
    CREATE INDEX IF NOT EXISTS idx_his_outbox_lease
      ON his_db_change_outbox (lease_until_ms)
      WHERE status = 'processing';

    CREATE TABLE IF NOT EXISTS his_db_sync_checkpoints (
      checkpoint_key TEXT PRIMARY KEY,
      direction TEXT NOT NULL,
      last_outbox_id BIGINT NOT NULL DEFAULT 0,
      last_run_date_vn TEXT,
      last_success_at_ms BIGINT,
      last_attempt_at_ms BIGINT,
      last_status TEXT,
      last_error TEXT,
      total_synced_rows BIGINT NOT NULL DEFAULT 0,
      meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at_ms BIGINT NOT NULL DEFAULT 0
    );
  `);
}

function buildTriggerFunctionSql(): string {
  const excludedChecks = EXCLUDED_APP_META_PREFIXES.map(
    (p) => `v_meta_key LIKE '${p.replace(/'/g, "''")}%'`
  ).join(" OR ");
  const protectedList = PROTECTED_APP_META_KEYS.map(
    (k) => `'${k.replace(/'/g, "''")}'`
  ).join(", ");

  return `
CREATE OR REPLACE FUNCTION his_capture_outbox_event()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_row JSONB;
  v_pk JSONB := '{}'::jsonb;
  v_pk_parts TEXT[] := ARRAY[]::TEXT[];
  v_col TEXT;
  v_val TEXT;
  v_op CHAR(1);
  v_meta_key TEXT;
  v_now_ms BIGINT;
  v_event_key TEXT;
  v_pk_key TEXT;
  i INT;
BEGIN
  -- Allow intentional bidirectional sync suppression (no echo loops)
  IF current_setting('his.skip_outbox_trigger', true) = '1' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_op := 'I';
    v_row := to_jsonb(NEW);
  ELSIF TG_OP = 'UPDATE' THEN
    v_op := 'U';
    v_row := to_jsonb(NEW);
  ELSIF TG_OP = 'DELETE' THEN
    v_op := 'D';
    v_row := to_jsonb(OLD);
  ELSE
    RETURN NEW;
  END IF;

  -- Skip ephemeral/protected app_meta keys directly at trigger level
  IF TG_TABLE_NAME = 'app_meta' THEN
    v_meta_key := COALESCE(v_row->>'meta_key', '');
    IF ${excludedChecks || "FALSE"} OR v_meta_key IN (${protectedList || "''"}) THEN
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  FOR i IN 0..(TG_NARGS - 1) LOOP
    v_col := TG_ARGV[i];
    v_val := v_row->>v_col;
    v_pk := jsonb_set(v_pk, ARRAY[v_col], to_jsonb(v_val), true);
    v_pk_parts := array_append(v_pk_parts, COALESCE(v_val, ''));
  END LOOP;

  v_pk_key := TG_TABLE_NAME || '::' || array_to_string(v_pk_parts, '::');
  v_now_ms := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
  v_event_key := txid_current()::TEXT || ':' || v_op || ':' || md5(v_pk_key || ':' || clock_timestamp()::TEXT || ':' || random()::TEXT);

  INSERT INTO his_db_change_outbox (
    event_key, table_name, op, pk_json, pk_key, changed_at_ms, status, attempts, next_retry_at_ms
  )
  VALUES (
    v_event_key, TG_TABLE_NAME, v_op, v_pk, v_pk_key, v_now_ms, 'pending', 0, 0
  )
  ON CONFLICT (event_key) DO NOTHING;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
`.trim();
}

/**
 * Installs idempotent AFTER INSERT/UPDATE/DELETE triggers on all 24 domain tables
 * in SYNC_TABLE_SPECS. Table/column identifiers come strictly from hardcoded specs.
 */
export async function installOutboxTriggersOnPool(
  pool: Pool,
  options?: { onlyMissing?: boolean }
): Promise<TriggerInstallResult> {
  await ensureIncrementalSyncSchema(pool);
  const installed: string[] = [];
  const skippedTables: string[] = [];
  const onlyMissing = Boolean(options?.onlyMissing);

  try {
    const existingTablesRes = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
    );
    const existingTables = new Set(existingTablesRes.rows.map((r) => r.table_name));

    let existingTriggers = new Set<string>();
    if (onlyMissing) {
      try {
        const trgRes = await pool.query<{ tgname: string }>(
          `SELECT t.tgname
           FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE NOT t.tgisinternal
             AND n.nspname = 'public'
             AND t.tgname LIKE 'his_trg_outbox_%'`
        );
        existingTriggers = new Set(trgRes.rows.map((r) => r.tgname));
      } catch {
        // If catalog query is unavailable (e.g., minimal mock pool), fall through to full install
        existingTriggers = new Set();
      }
    }

    const toInstall: SyncTableSpec[] = [];
    for (const spec of SYNC_TABLE_SPECS) {
      if (!existingTables.has(spec.table)) {
        skippedTables.push(spec.table);
        continue;
      }
      const trgName = `his_trg_outbox_${spec.table}`;
      if (onlyMissing && existingTriggers.has(trgName)) {
        installed.push(spec.table);
        continue;
      }
      toInstall.push(spec);
    }

    if (toInstall.length > 0 || !onlyMissing) {
      await pool.query(buildTriggerFunctionSql());
      for (const spec of toInstall) {
        const trgName = `his_trg_outbox_${spec.table}`;
        const pkArgs = spec.primaryKeys.map((k) => `'${k}'`).join(", ");
        const ops = spec.insertOnly ? "INSERT" : "INSERT OR UPDATE OR DELETE";
        await pool.query(`DROP TRIGGER IF EXISTS ${trgName} ON ${spec.table}`);
        await pool.query(`
          CREATE TRIGGER ${trgName}
          AFTER ${ops} ON ${spec.table}
          FOR EACH ROW
          EXECUTE FUNCTION his_capture_outbox_event(${pkArgs})
        `);
        installed.push(spec.table);
      }
    }

    return {
      installedCount: installed.length,
      skippedTables,
      tables: installed,
    };
  } catch (err) {
    return {
      installedCount: installed.length,
      skippedTables,
      tables: installed,
      error: sanitizeSyncError(err),
    };
  }
}

// ============================================================================
// 3. CHECKPOINT & OUTBOX INSPECTION / RETRY HELPERS
// ============================================================================

export async function loadIncrementalCheckpoint(
  pool: Pool,
  checkpointKey = INCREMENTAL_CHECKPOINT_KEY
): Promise<IncrementalSyncCheckpoint> {
  await ensureIncrementalSyncSchema(pool);
  const res = await pool.query<Record<string, unknown>>(
    `SELECT * FROM his_db_sync_checkpoints WHERE checkpoint_key = $1 LIMIT 1`,
    [checkpointKey]
  );
  const row = res.rows[0];
  if (!row) {
    return {
      checkpointKey,
      direction: "primary_to_fallback",
      lastOutboxId: 0,
      lastRunDateVn: null,
      lastSuccessAtMs: null,
      lastAttemptAtMs: null,
      lastStatus: null,
      lastError: null,
      totalSyncedRows: 0,
      config: getDefaultIncrementalConfig(),
      updatedAtMs: 0,
    };
  }
  const meta = (row.meta_json || {}) as Partial<IncrementalSyncConfig>;
  return {
    checkpointKey: String(row.checkpoint_key),
    direction: "primary_to_fallback",
    lastOutboxId: Number(row.last_outbox_id || 0),
    lastRunDateVn: row.last_run_date_vn ? String(row.last_run_date_vn) : null,
    lastSuccessAtMs: row.last_success_at_ms ? Number(row.last_success_at_ms) : null,
    lastAttemptAtMs: row.last_attempt_at_ms ? Number(row.last_attempt_at_ms) : null,
    lastStatus: row.last_status ? String(row.last_status) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    totalSyncedRows: Number(row.total_synced_rows || 0),
    config: normalizeIncrementalConfig(meta),
    updatedAtMs: Number(row.updated_at_ms || 0),
  };
}

export async function saveIncrementalCheckpoint(
  pool: Pool,
  cp: IncrementalSyncCheckpoint
): Promise<void> {
  await ensureIncrementalSyncSchema(pool);
  const nowMs = Date.now();
  await pool.query(
    `INSERT INTO his_db_sync_checkpoints (
       checkpoint_key, direction, last_outbox_id, last_run_date_vn,
       last_success_at_ms, last_attempt_at_ms, last_status, last_error,
       total_synced_rows, meta_json, updated_at_ms
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
     ON CONFLICT (checkpoint_key) DO UPDATE SET
       direction = EXCLUDED.direction,
       last_outbox_id = EXCLUDED.last_outbox_id,
       last_run_date_vn = EXCLUDED.last_run_date_vn,
       last_success_at_ms = EXCLUDED.last_success_at_ms,
       last_attempt_at_ms = EXCLUDED.last_attempt_at_ms,
       last_status = EXCLUDED.last_status,
       last_error = EXCLUDED.last_error,
       total_synced_rows = EXCLUDED.total_synced_rows,
       meta_json = EXCLUDED.meta_json,
       updated_at_ms = EXCLUDED.updated_at_ms`,
    [
      cp.checkpointKey,
      cp.direction,
      cp.lastOutboxId,
      cp.lastRunDateVn,
      cp.lastSuccessAtMs,
      cp.lastAttemptAtMs,
      cp.lastStatus,
      cp.lastError,
      cp.totalSyncedRows,
      JSON.stringify(cp.config),
      nowMs,
    ]
  );
}

export async function getOutboxQueueSummary(
  pool: Pool,
  nowMs = Date.now()
): Promise<OutboxQueueSummary> {
  await ensureIncrementalSyncSchema(pool);
  const res = await pool.query<{
    status: string;
    cnt: string | number;
    oldest_ms: string | number | null;
    next_retry_ms: string | number | null;
  }>(
    `SELECT status,
            COUNT(*)::bigint AS cnt,
            MIN(changed_at_ms) AS oldest_ms,
            MIN(NULLIF(next_retry_at_ms, 0)) AS next_retry_ms
     FROM his_db_change_outbox
     GROUP BY status`
  );
  const summary: OutboxQueueSummary = {
    pending: 0,
    processing: 0,
    failed: 0,
    deadLetter: 0,
    synced: 0,
    skipped: 0,
    oldestPendingAtMs: null,
    nextRetryAtMs: null,
    staleLeases: 0,
  };
  for (const r of res.rows) {
    const cnt = Number(r.cnt || 0);
    if (r.status === "pending") {
      summary.pending = cnt;
      if (r.oldest_ms) summary.oldestPendingAtMs = Number(r.oldest_ms);
    } else if (r.status === "processing") {
      summary.processing = cnt;
    } else if (r.status === "failed") {
      summary.failed = cnt;
      if (r.next_retry_ms) {
        const nr = Number(r.next_retry_ms);
        summary.nextRetryAtMs =
          summary.nextRetryAtMs === null ? nr : Math.min(summary.nextRetryAtMs, nr);
      }
    } else if (r.status === "dead_letter") {
      summary.deadLetter = cnt;
    } else if (r.status === "synced") {
      summary.synced = cnt;
    } else if (r.status === "skipped") {
      summary.skipped = cnt;
    }
  }
  const staleRes = await pool.query<{ cnt: string | number }>(
    `SELECT COUNT(*)::bigint AS cnt
     FROM his_db_change_outbox
     WHERE status = 'processing' AND COALESCE(lease_until_ms, 0) < $1`,
    [nowMs]
  );
  summary.staleLeases = Number(staleRes.rows[0]?.cnt || 0);
  return summary;
}

export async function listOutboxEvents(
  pool: Pool,
  options?: { status?: OutboxEventStatus | "actionable"; limit?: number }
): Promise<OutboxRowPreview[]> {
  await ensureIncrementalSyncSchema(pool);
  const limit = Math.min(200, Math.max(1, Number(options?.limit || 50)));
  const status = options?.status;
  let whereSql = "";
  const params: unknown[] = [];
  if (status === "actionable") {
    whereSql = `WHERE status IN ('pending', 'processing', 'failed', 'dead_letter')`;
  } else if (status) {
    whereSql = `WHERE status = $1`;
    params.push(status);
  }
  params.push(limit);
  const res = await pool.query<Record<string, unknown>>(
    `SELECT id, event_key, table_name, op, pk_key, status, attempts,
            next_retry_at_ms, changed_at_ms, last_error, synced_at_ms
     FROM his_db_change_outbox
     ${whereSql}
     ORDER BY id DESC
     LIMIT $${params.length}`,
    params
  );
  return res.rows.map((r) => {
    const tableName = String(r.table_name);
    let pkKey = String(r.pk_key);
    if (tableName === "app_meta" && SENSITIVE_META_KEY_REGEX.test(pkKey)) {
      pkKey = "app_meta::[sensitive_key]";
    }
    return {
      id: Number(r.id),
      eventKey: String(r.event_key),
      tableName,
      op: String(r.op) as OutboxEventOp,
      pkKey,
      status: String(r.status) as OutboxEventStatus,
      attempts: Number(r.attempts || 0),
      nextRetryAtMs: Number(r.next_retry_at_ms || 0),
      changedAtMs: Number(r.changed_at_ms || 0),
      lastError: r.last_error ? String(r.last_error) : null,
      syncedAtMs: r.synced_at_ms ? Number(r.synced_at_ms) : null,
    };
  });
}

export async function requeueFailedOutboxEvents(
  pool: Pool,
  options?: { includeDeadLetter?: boolean; ids?: number[] }
): Promise<{ requeuedCount: number }> {
  await ensureIncrementalSyncSchema(pool);
  const statuses = options?.includeDeadLetter
    ? ["failed", "dead_letter"]
    : ["failed"];
  if (options?.ids && options.ids.length > 0) {
    const safeIds = options.ids.filter((n) => Number.isInteger(n) && n > 0);
    if (safeIds.length === 0) return { requeuedCount: 0 };
    const res = await pool.query(
      `UPDATE his_db_change_outbox
       SET status = 'pending', next_retry_at_ms = 0, lease_owner = NULL, lease_until_ms = NULL,
           attempts = CASE WHEN status = 'dead_letter' THEN 0 ELSE attempts END
       WHERE id = ANY($1::bigint[]) AND status = ANY($2::text[])`,
      [safeIds, statuses]
    );
    return { requeuedCount: res.rowCount || 0 };
  }
  const res = await pool.query(
    `UPDATE his_db_change_outbox
     SET status = 'pending', next_retry_at_ms = 0, lease_owner = NULL, lease_until_ms = NULL,
         attempts = CASE WHEN status = 'dead_letter' THEN 0 ELSE attempts END
     WHERE status = ANY($1::text[])`,
    [statuses]
  );
  return { requeuedCount: res.rowCount || 0 };
}

// ============================================================================
// 4. EVENT COALESCING (EXPORTED FOR UNIT TESTING)
// ============================================================================

export interface RawOutboxRow {
  id: number;
  event_key: string;
  table_name: string;
  op: OutboxEventOp;
  pk_json: Record<string, unknown>;
  pk_key: string;
  changed_at_ms: number;
  status: OutboxEventStatus;
  attempts: number;
}

export interface CoalescedOutboxEntry {
  tableName: string;
  pkKey: string;
  pkJson: Record<string, unknown>;
  latestOp: OutboxEventOp;
  maxId: number;
  eventIds: number[];
  maxAttempts: number;
}

/**
 * Coalesces multiple outbox events for the same (table_name, pk_key) in ascending id order.
 * The highest id determines the final operation (I/U -> upsert authoritative row, D -> delete).
 */
export function coalesceOutboxEvents(rows: readonly RawOutboxRow[]): CoalescedOutboxEntry[] {
  const ordered = [...rows].sort((a, b) => a.id - b.id);
  const byKey = new Map<string, CoalescedOutboxEntry>();

  for (const r of ordered) {
    const mapKey = `${r.table_name}::${r.pk_key}`;
    const existing = byKey.get(mapKey);
    if (!existing) {
      byKey.set(mapKey, {
        tableName: r.table_name,
        pkKey: r.pk_key,
        pkJson: r.pk_json,
        latestOp: r.op,
        maxId: r.id,
        eventIds: [r.id],
        maxAttempts: r.attempts,
      });
    } else {
      existing.latestOp = r.op;
      existing.pkJson = r.pk_json;
      existing.maxId = r.id;
      existing.eventIds.push(r.id);
      existing.maxAttempts = Math.max(existing.maxAttempts, r.attempts);
    }
  }

  return [...byKey.values()].sort((a, b) => a.maxId - b.maxId);
}

// ============================================================================
// 5. CORE INCREMENTAL SYNC EXECUTION (NEON -> SUPABASE)
// ============================================================================

async function fetchRowByPk(
  pool: Pool,
  spec: SyncTableSpec,
  activeColumns: readonly string[],
  pkJson: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const whereClauses = spec.primaryKeys.map((pk, idx) => `${pk} = $${idx + 1}`);
  const params = spec.primaryKeys.map((pk) => pkJson[pk] ?? null);
  const colList = activeColumns.join(", ");
  const res = await pool.query<Record<string, unknown>>(
    `SELECT ${colList} FROM ${spec.table} WHERE ${whereClauses.join(" AND ")} LIMIT 1`,
    params
  );
  return res.rows[0] || null;
}

async function deleteRowByPkInTx(
  client: PoolClient,
  spec: SyncTableSpec,
  pkJson: Record<string, unknown>
): Promise<number> {
  const whereClauses = spec.primaryKeys.map((pk, idx) => `${pk} = $${idx + 1}`);
  const params = spec.primaryKeys.map((pk) => pkJson[pk] ?? null);
  const res = await client.query(
    `DELETE FROM ${spec.table} WHERE ${whereClauses.join(" AND ")}`,
    params
  );
  return res.rowCount || 0;
}

async function markOutboxStatus(
  pool: Pool,
  ids: number[],
  status: OutboxEventStatus,
  extra?: { lastError?: string | null; syncedAtMs?: number | null }
): Promise<void> {
  if (ids.length === 0) return;
  await pool.query(
    `UPDATE his_db_change_outbox
     SET status = $1,
         lease_owner = NULL,
         lease_until_ms = NULL,
         last_error = $2,
         synced_at_ms = $3,
         next_retry_at_ms = CASE WHEN $1::text IN ('synced', 'skipped') THEN 0 ELSE next_retry_at_ms END
     WHERE id = ANY($4::bigint[])`,
    [status, extra?.lastError ?? null, extra?.syncedAtMs ?? null, ids]
  );
}

async function markOutboxFailedWithBackoff(
  pool: Pool,
  ids: number[],
  errorMsg: string,
  config: IncrementalSyncConfig,
  nowMs: number
): Promise<{ failedCount: number; deadLetterCount: number }> {
  if (ids.length === 0) return { failedCount: 0, deadLetterCount: 0 };
  let failedCount = 0;
  let deadLetterCount = 0;

  const curRes = await pool.query<{ id: string | number; attempts: string | number }>(
    `SELECT id, attempts FROM his_db_change_outbox WHERE id = ANY($1::bigint[])`,
    [ids]
  );
  for (const row of curRes.rows) {
    const id = Number(row.id);
    const nextAttempts = Number(row.attempts || 0) + 1;
    const isDead = nextAttempts >= config.maxAttempts;
    const delayMs = buildExponentialRetryDelayMs(nextAttempts, config.baseRetryMs);
    const nextRetryAt = isDead ? 0 : nowMs + delayMs;
    await pool.query(
      `UPDATE his_db_change_outbox
       SET status = $1,
           attempts = $2,
           next_retry_at_ms = $3,
           lease_owner = NULL,
           lease_until_ms = NULL,
           last_error = $4
       WHERE id = $5`,
      [isDead ? "dead_letter" : "failed", nextAttempts, nextRetryAt, errorMsg, id]
    );
    if (isDead) deadLetterCount += 1;
    else failedCount += 1;
  }
  return { failedCount, deadLetterCount };
}

async function computeContiguousCheckpoint(
  pool: Pool,
  currentCheckpointId: number
): Promise<number> {
  // Highest ID that is NOT preceded by any unresolved (pending/processing/failed) row.
  // Dead-letter rows do not block checkpoint advancement once quarantined for Admin review.
  const blockerRes = await pool.query<{ min_id: string | number | null }>(
    `SELECT MIN(id) AS min_id
     FROM his_db_change_outbox
     WHERE status IN ('pending', 'processing', 'failed')`
  );
  const maxSyncedRes = await pool.query<{ max_id: string | number | null }>(
    `SELECT MAX(id) AS max_id
     FROM his_db_change_outbox
     WHERE status IN ('synced', 'skipped', 'dead_letter')`
  );
  const maxSyncedId = Number(maxSyncedRes.rows[0]?.max_id || 0);
  const minBlockerRaw = blockerRes.rows[0]?.min_id;
  if (minBlockerRaw === null || minBlockerRaw === undefined) {
    return Math.max(currentCheckpointId, maxSyncedId);
  }
  const minBlockerId = Number(minBlockerRaw);
  const safeFloor = Math.max(0, minBlockerId - 1);
  return Math.max(currentCheckpointId, Math.min(safeFloor, maxSyncedId));
}

async function runBaselineBootstrap(
  sourcePool: Pool,
  targetPool: Pool,
  actor: { id: string; name: string },
  startedAtMs: number,
  tableStats: IncrementalSyncRunResult["tableStats"]
): Promise<{
  upserted: number;
  skipped: number;
  failed: number;
  rebuiltBucketTypes: string[];
  rebuiltArchiveKeys: string[];
  projectionError?: string;
}> {
  let upserted = 0;
  let skipped = 0;
  let failed = 0;
  const touchedEntityTypes = new Set<string>();
  const touchedArchiveKeys = new Set<string>();

  for (const spec of SYNC_TABLE_SPECS) {
    const srcCols = await listTableColumns(sourcePool, spec.table);
    const dstCols = await listTableColumns(targetPool, spec.table);
    if (srcCols.size === 0 || dstCols.size === 0) continue;
    const activeCols = spec.columns.filter((c) => srcCols.has(c) && dstCols.has(c));
    if (!spec.primaryKeys.every((pk) => activeCols.includes(pk))) continue;

    const batchSize = Math.min(200, Math.max(5, spec.batchSize || 100));
    const stat = { upserted: 0, deleted: 0, skipped: 0, failed: 0 };
    tableStats[spec.table] = stat;

    let lastPkTuple: string[] | null = null;
    while (true) {
      const orderBy = spec.primaryKeys.map((pk) => `${pk} ASC`).join(", ");
      const colList = activeCols.join(", ");
      let res: { rows: Record<string, unknown>[] };
      if (!lastPkTuple) {
        res = await sourcePool.query<Record<string, unknown>>(
          `SELECT ${colList} FROM ${spec.table} ORDER BY ${orderBy} LIMIT $1`,
          [batchSize]
        );
      } else {
        const tupleCols = `(${spec.primaryKeys.join(", ")})`;
        const tuplePlaceholders = `(${spec.primaryKeys.map((_, idx) => `$${idx + 1}`).join(", ")})`;
        res = await sourcePool.query<Record<string, unknown>>(
          `SELECT ${colList} FROM ${spec.table}
           WHERE ${tupleCols} > ${tuplePlaceholders}
           ORDER BY ${orderBy}
           LIMIT $${spec.primaryKeys.length + 1}`,
          [...lastPkTuple, batchSize]
        );
      }
      if (res.rows.length === 0) break;

      const client = await targetPool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SET LOCAL his.skip_outbox_trigger = '1'`).catch(() => {});
        for (const row of res.rows) {
          if (spec.table === "app_meta") {
            const mk = String(row.meta_key || "");
            if (isExcludedMetaKey(mk) || isProtectedMetaKey(mk)) {
              stat.skipped += 1;
              skipped += 1;
              continue;
            }
          }
          const outcome = await upsertRowInTx(
            client,
            spec,
            activeCols,
            row,
            spec.insertOnly ? "insert_only" : "overwrite",
            { protectManualCells: true }
          );
          if (outcome === "inserted_or_updated") {
            stat.upserted += 1;
            upserted += 1;
            if (spec.table === "his_entities" && row.entity_type) {
              touchedEntityTypes.add(String(row.entity_type));
            }
            if (
              (spec.table === "his_report_services" || spec.table === "his_report_cells") &&
              row.archive_key
            ) {
              touchedArchiveKeys.add(String(row.archive_key));
            }
          } else {
            stat.skipped += 1;
            skipped += 1;
          }
        }
        await client.query("COMMIT");
      } catch {
        await client.query("ROLLBACK").catch(() => {});
        stat.failed += res.rows.length;
        failed += res.rows.length;
        throw new Error(`Lỗi đồng bộ khởi tạo bảng ${spec.table}.`);
      } finally {
        client.release();
      }

      const lastRow = res.rows[res.rows.length - 1];
      lastPkTuple = spec.primaryKeys.map((pk) => String(lastRow[pk] ?? ""));
      if (res.rows.length < batchSize) break;
    }
  }

  // Rebuild projections cleanly on Supabase if domain rows were seeded
  const rebuiltBucketTypes: string[] = [];
  const rebuiltArchiveKeys: string[] = [];
  let projectionError: string | undefined;
  if (touchedEntityTypes.size > 0 || touchedArchiveKeys.size > 0) {
    const client = await targetPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL his.skip_outbox_trigger = '1'`).catch(() => {});
      for (const et of touchedEntityTypes) {
        await rebuildAppBucketProjectionInTx(client, et, actor.id, actor.name, startedAtMs);
        rebuiltBucketTypes.push(et);
      }
      for (const ak of touchedArchiveKeys) {
        await rebuildReportArchiveProjectionInTx(client, ak, actor, startedAtMs);
        rebuiltArchiveKeys.push(ak);
      }
      await client.query("COMMIT");
    } catch (projErr) {
      await client.query("ROLLBACK").catch(() => {});
      failed += 1;
      projectionError = `Lỗi tái dựng projection sau khởi tạo: ${sanitizeSyncError(projErr)}`;
    } finally {
      client.release();
    }
  }

  return { upserted, skipped, failed, rebuiltBucketTypes, rebuiltArchiveKeys, projectionError };
}

export interface RunIncrementalSyncOptions {
  sourcePool: Pool;
  targetPool: Pool;
  triggerMode: IncrementalTriggerMode;
  actor?: { id: string; name: string };
  forceBootstrap?: boolean;
  ensureTriggers?: boolean;
  nowMs?: number;
}

/**
 * Executes an idempotent, checkpointed, lease-protected incremental sync from Neon -> Supabase.
 * - Uses PostgreSQL Advisory Lock (74281901) to prevent overlapping runs.
 * - Reclaims stale leases from interrupted/crashed workers.
 * - Supports INSERT, UPDATE, and hard DELETE captured in his_db_change_outbox.
 * - Never deletes source data from Neon.
 * - Logs every run to his_db_sync_history.
 */
export async function runNeonToSupabaseIncrementalSync(
  options: RunIncrementalSyncOptions
): Promise<IncrementalSyncRunResult> {
  const { sourcePool, targetPool, triggerMode } = options;
  const actor = options.actor || { id: "SYS-CRON", name: "Đồng bộ tự động" };
  const startedAtMs = options.nowMs ?? Date.now();
  const runId = `inc_${startedAtMs}_${crypto.randomBytes(3).toString("hex")}`;

  const lockOutcome = await withDbSyncAdvisoryLock(sourcePool, async () => {
    await ensureIncrementalSyncSchema(sourcePool);
    await ensureSyncControlTables(targetPool);

    if (options.ensureTriggers) {
      await installOutboxTriggersOnPool(sourcePool, { onlyMissing: true });
    }

    const checkpoint = await loadIncrementalCheckpoint(sourcePool);
    const config = checkpoint.config;
    const vnToday = getVietnamClockParts(startedAtMs).dateIso;

    // 1. Crash / interruption recovery: reclaim expired processing leases & count attempts
    const reclaimRes = await sourcePool.query<{ status: string }>(
      `UPDATE his_db_change_outbox
       SET attempts = attempts + 1,
           status = CASE WHEN attempts + 1 >= $2 THEN 'dead_letter' ELSE 'pending' END,
           lease_owner = NULL,
           lease_until_ms = NULL,
           next_retry_at_ms = 0,
           last_error = CASE
             WHEN attempts + 1 >= $2 THEN 'Quá thời gian giữ khóa (lease) vượt quá số lần thử tối đa.'
             ELSE 'Thu hồi khóa giữ quá hạn (stale lease) để thử lại.'
           END
       WHERE status = 'processing' AND COALESCE(lease_until_ms, 0) < $1
       RETURNING status`,
      [startedAtMs, config.maxAttempts]
    );
    const reclaimedStaleLeases = reclaimRes.rowCount || 0;
    const reclaimedDeadLetters = (reclaimRes.rows || []).filter((r) => r.status === "dead_letter").length;

    const tableStats: IncrementalSyncRunResult["tableStats"] = {};
    let mode: "incremental" | "bootstrap" = "incremental";
    let insertedOrUpdated = 0;
    let deleted = 0;
    let skippedEvents = 0;
    let failedEvents = 0;
    let deadLetterEvents = reclaimedDeadLetters;
    let fetchedEvents = 0;
    let coalescedKeys = 0;
    let prunedSyncedRows = 0;
    const rebuiltBucketTypes: string[] = [];
    const rebuiltArchiveKeys: string[] = [];
    let checkpointAfter = checkpoint.lastOutboxId;
    let runError: string | undefined;

    try {
      const shouldBootstrap =
        Boolean(options.forceBootstrap) ||
        (!config.bootstrapCompleted && checkpoint.lastOutboxId === 0);

      if (shouldBootstrap) {
        mode = "bootstrap";
        // Capture current max outbox id before scanning baseline rows so concurrent writes
        // arriving during bootstrap are still replayed on the very next incremental pass.
        const maxIdRes = await sourcePool.query<{ max_id: string | number | null }>(
          `SELECT COALESCE(MAX(id), 0) AS max_id FROM his_db_change_outbox`
        );
        const baselineOutboxId = Number(maxIdRes.rows[0]?.max_id || 0);

        const bs = await runBaselineBootstrap(
          sourcePool,
          targetPool,
          actor,
          startedAtMs,
          tableStats
        );
        insertedOrUpdated = bs.upserted;
        skippedEvents = bs.skipped;
        failedEvents = bs.failed;
        rebuiltBucketTypes.push(...bs.rebuiltBucketTypes);
        rebuiltArchiveKeys.push(...bs.rebuiltArchiveKeys);
        if (bs.projectionError) {
          runError = bs.projectionError;
        }

        // Only advance bootstrapCompleted if baseline had 0 failures
        config.bootstrapCompleted = bs.failed === 0;
        checkpointAfter = Math.max(checkpoint.lastOutboxId, baselineOutboxId);
        // Mark outbox events already covered by the baseline snapshot as synced
        if (baselineOutboxId > 0 && bs.failed === 0) {
          await sourcePool.query(
            `UPDATE his_db_change_outbox
             SET status = 'synced', synced_at_ms = $1, lease_owner = NULL, lease_until_ms = NULL
             WHERE id <= $2 AND status IN ('pending', 'failed')`,
            [Date.now(), baselineOutboxId]
          );
        }
      } else {
        // 2. Normal incremental loop over pending + due-retry outbox events
        const touchedEntityTypes = new Set<string>();
        const touchedArchiveKeys = new Set<string>();
        const activeColCache = new Map<string, { src: string[]; active: string[] }>();

        const getActiveCols = async (tableName: string, spec: SyncTableSpec) => {
          const cached = activeColCache.get(tableName);
          if (cached) return cached;
          const srcCols = await listTableColumns(sourcePool, tableName);
          const dstCols = await listTableColumns(targetPool, tableName);
          const active = spec.columns.filter((c) => srcCols.has(c) && dstCols.has(c));
          const info = { src: [...srcCols], active };
          activeColCache.set(tableName, info);
          return info;
        };

        while (fetchedEvents < config.maxEventsPerRun) {
          const remaining = config.maxEventsPerRun - fetchedEvents;
          const fetchLimit = Math.min(config.batchSize, remaining);
          const nowLoopMs = Date.now();

          const pickRes = await sourcePool.query<Record<string, unknown>>(
            `SELECT id, event_key, table_name, op, pk_json, pk_key, changed_at_ms, status, attempts
             FROM his_db_change_outbox
             WHERE status = 'pending'
                OR (status = 'failed' AND COALESCE(next_retry_at_ms, 0) <= $1)
             ORDER BY id ASC
             LIMIT $2`,
            [nowLoopMs, fetchLimit]
          );
          if (pickRes.rows.length === 0) break;

          const rawRows: RawOutboxRow[] = pickRes.rows.map((r) => ({
            id: Number(r.id),
            event_key: String(r.event_key),
            table_name: String(r.table_name),
            op: String(r.op) as OutboxEventOp,
            pk_json: (r.pk_json || {}) as Record<string, unknown>,
            pk_key: String(r.pk_key),
            changed_at_ms: Number(r.changed_at_ms || 0),
            status: String(r.status) as OutboxEventStatus,
            attempts: Number(r.attempts || 0),
          }));
          fetchedEvents += rawRows.length;

          // Claim lease on picked rows before touching target DB
          const pickedIds = rawRows.map((r) => r.id);
          await sourcePool.query(
            `UPDATE his_db_change_outbox
             SET status = 'processing', lease_owner = $1, lease_until_ms = $2
             WHERE id = ANY($3::bigint[])`,
            [runId, nowLoopMs + DEFAULT_LEASE_TTL_MS, pickedIds]
          );

          const coalesced = coalesceOutboxEvents(rawRows);
          coalescedKeys += coalesced.length;

          // Group by table inside a single target transaction per batch for efficiency & atomicity
          const syncedIds: number[] = [];
          const skippedIds: number[] = [];
          const failedEntries: { ids: number[]; error: string }[] = [];

          for (const entry of coalesced) {
            const spec = TABLE_SPEC_BY_NAME.get(entry.tableName);
            const stat =
              tableStats[entry.tableName] ||
              (tableStats[entry.tableName] = {
                upserted: 0,
                deleted: 0,
                skipped: 0,
                failed: 0,
              });

            if (!spec) {
              skippedIds.push(...entry.eventIds);
              skippedEvents += entry.eventIds.length;
              stat.skipped += 1;
              continue;
            }

            if (entry.tableName === "app_meta") {
              const mk = String(entry.pkJson.meta_key || "");
              if (!mk || isExcludedMetaKey(mk) || isProtectedMetaKey(mk)) {
                skippedIds.push(...entry.eventIds);
                skippedEvents += entry.eventIds.length;
                stat.skipped += 1;
                continue;
              }
            }

            try {
              const { active } = await getActiveCols(entry.tableName, spec);
              if (!spec.primaryKeys.every((pk) => active.includes(pk))) {
                throw new Error(`Thiếu cột khóa chính trên bảng đích ${entry.tableName}.`);
              }

              // Fetch authoritative row from Neon BEFORE opening target TX
              let latestRow: Record<string, unknown> | null = null;
              if (entry.latestOp !== "D") {
                latestRow = await fetchRowByPk(sourcePool, spec, active, entry.pkJson);
              }

              const client = await targetPool.connect();
              try {
                await client.query("BEGIN");
                await client.query(`SET LOCAL his.skip_outbox_trigger = '1'`).catch(() => {});

                if (entry.latestOp === "D" || !latestRow) {
                  // Hard delete OR row already removed after I/U event -> idempotent delete
                  await deleteRowByPkInTx(client, spec, entry.pkJson);
                  deleted += 1;
                  stat.deleted += 1;
                  if (entry.tableName === "his_entities" && entry.pkJson.entity_type) {
                    touchedEntityTypes.add(String(entry.pkJson.entity_type));
                  }
                  if (
                    (entry.tableName === "his_report_services" ||
                      entry.tableName === "his_report_cells") &&
                    entry.pkJson.archive_key
                  ) {
                    touchedArchiveKeys.add(String(entry.pkJson.archive_key));
                  }
                } else {
                  const outcome = await upsertRowInTx(
                    client,
                    spec,
                    active,
                    latestRow,
                    spec.insertOnly ? "insert_only" : "overwrite"
                  );
                  if (outcome === "inserted_or_updated") {
                    insertedOrUpdated += 1;
                    stat.upserted += 1;
                    if (entry.tableName === "his_entities" && latestRow.entity_type) {
                      touchedEntityTypes.add(String(latestRow.entity_type));
                    }
                    if (
                      (entry.tableName === "his_report_services" ||
                        entry.tableName === "his_report_cells") &&
                      latestRow.archive_key
                    ) {
                      touchedArchiveKeys.add(String(latestRow.archive_key));
                    }
                  } else {
                    skippedEvents += 1;
                    stat.skipped += 1;
                  }
                }

                await client.query("COMMIT");
                syncedIds.push(...entry.eventIds);
              } catch (txErr) {
                await client.query("ROLLBACK").catch(() => {});
                throw txErr;
              } finally {
                client.release();
              }
            } catch (entryErr) {
              const safeMsg = sanitizeSyncError(entryErr);
              failedEntries.push({ ids: entry.eventIds, error: safeMsg });
              stat.failed += entry.eventIds.length;
            }
          }

          const finishBatchMs = Date.now();
          if (syncedIds.length > 0) {
            await markOutboxStatus(sourcePool, syncedIds, "synced", {
              syncedAtMs: finishBatchMs,
            });
          }
          if (skippedIds.length > 0) {
            await markOutboxStatus(sourcePool, skippedIds, "skipped", {
              syncedAtMs: finishBatchMs,
            });
          }
          for (const f of failedEntries) {
            const resFail = await markOutboxFailedWithBackoff(
              sourcePool,
              f.ids,
              f.error,
              config,
              finishBatchMs
            );
            failedEvents += resFail.failedCount;
            deadLetterEvents += resFail.deadLetterCount;
          }

          if (pickRes.rows.length < fetchLimit) break;
          // Avoid spinning forever when all picked rows just failed in this run
          if (syncedIds.length === 0 && skippedIds.length === 0 && failedEntries.length > 0) {
            break;
          }
        }

        // Rebuild affected projections once after all batches
        if (touchedEntityTypes.size > 0 || touchedArchiveKeys.size > 0) {
          const client = await targetPool.connect();
          try {
            await client.query("BEGIN");
            await client.query(`SET LOCAL his.skip_outbox_trigger = '1'`).catch(() => {});
            const nowRebuildMs = Date.now();
            for (const et of touchedEntityTypes) {
              await rebuildAppBucketProjectionInTx(client, et, actor.id, actor.name, nowRebuildMs);
              rebuiltBucketTypes.push(et);
            }
            for (const ak of touchedArchiveKeys) {
              await rebuildReportArchiveProjectionInTx(client, ak, actor, nowRebuildMs);
              rebuiltArchiveKeys.push(ak);
            }
            await client.query("COMMIT");
          } catch (projErr) {
            await client.query("ROLLBACK").catch(() => {});
            runError = `Lỗi tái dựng projection trên Supabase: ${sanitizeSyncError(projErr)}`;
          } finally {
            client.release();
          }
        }

        checkpointAfter = await computeContiguousCheckpoint(sourcePool, checkpoint.lastOutboxId);
      }

      // 3. Prune aged synced/skipped outbox rows safely behind the contiguous checkpoint
      const pruneCutoffMs = Date.now() - config.retentionDays * 24 * 60 * 60 * 1000;
      const pruneRes = await sourcePool.query(
        `DELETE FROM his_db_change_outbox
         WHERE status IN ('synced', 'skipped')
           AND id <= $1
           AND COALESCE(synced_at_ms, changed_at_ms) < $2`,
        [checkpointAfter, pruneCutoffMs]
      );
      prunedSyncedRows = pruneRes.rowCount || 0;
    } catch (err) {
      runError = sanitizeSyncError(err);
    }

    const finishedAtMs = Date.now();
    const durationMs = Math.max(0, finishedAtMs - startedAtMs);
    const hasFailures = Boolean(runError) || failedEvents > 0 || deadLetterEvents > 0;
    const isScheduledTrigger =
      triggerMode === "scheduled_cron" ||
      triggerMode === "backend_scheduler" ||
      triggerMode === "catch_up";
    const statusLabel = runError
      ? "failed"
      : hasFailures
      ? "partial"
      : "success";

    const nextCheckpoint: IncrementalSyncCheckpoint = {
      ...checkpoint,
      lastOutboxId: checkpointAfter,
      lastRunDateVn:
        !runError && (isScheduledTrigger || mode === "bootstrap")
          ? vnToday
          : checkpoint.lastRunDateVn,
      lastSuccessAtMs: !runError && !hasFailures ? finishedAtMs : checkpoint.lastSuccessAtMs,
      lastAttemptAtMs: finishedAtMs,
      lastStatus: statusLabel,
      lastError: runError || (hasFailures ? `Còn ${failedEvents} lỗi, ${deadLetterEvents} dead-letter.` : null),
      totalSyncedRows: checkpoint.totalSyncedRows + insertedOrUpdated + deleted,
      config,
      updatedAtMs: finishedAtMs,
    };
    await saveIncrementalCheckpoint(sourcePool, nextCheckpoint);

    // Log every run to existing his_db_sync_history (reusing existing table)
    const auditEntry = {
      id: runId,
      direction: "primary_to_fallback" as const,
      startedAtMs,
      finishedAtMs,
      durationMs,
      actorId: actor.id,
      actorName: actor.name,
      status: statusLabel,
      groups: Object.entries(tableStats).map(([table, st]) => ({
        groupId: "ai_and_logs" as const,
        table,
        ...st,
      })),
      beforeCounts: { outboxCheckpoint: checkpoint.lastOutboxId },
      afterCounts: { outboxCheckpoint: checkpointAfter },
      summary: {
        totalScanned: fetchedEvents,
        totalUpserted: insertedOrUpdated,
        totalSkipped: skippedEvents,
        totalDeleted: deleted,
        totalConflictsHandled: 0,
        mode,
        triggerMode,
        coalescedKeys,
        reclaimedStaleLeases,
        failedEvents,
        deadLetterEvents,
        prunedSyncedRows,
        rebuiltBucketTypes,
        rebuiltArchiveKeys,
      },
      snapshotId: null,
      errorMessage: runError || null,
      conflicts: [],
      verification: {
        passed: !runError && failedEvents === 0 && deadLetterEvents === 0,
        checks: [
          {
            name: "Checkpoint tuần tự",
            ok: checkpointAfter >= checkpoint.lastOutboxId,
            detail: `ID ${checkpoint.lastOutboxId} -> ${checkpointAfter}`,
          },
          {
            name: "Khôi phục tác vụ gián đoạn",
            ok: true,
            detail: reclaimedStaleLeases > 0 ? `Đã thu hồi ${reclaimedStaleLeases} lease hết hạn.` : "Không có lease treo.",
          },
        ],
      },
    };
    await persistAuditEntry(sourcePool, auditEntry as never);
    // Mirror summary log to Supabase (best-effort) so Standby always retains recent run logs
    await persistAuditEntry(targetPool, auditEntry as never);

    return {
      success: !runError && failedEvents === 0 && deadLetterEvents === 0,
      runId,
      triggerMode,
      mode,
      startedAtMs,
      finishedAtMs,
      durationMs,
      checkpointBefore: checkpoint.lastOutboxId,
      checkpointAfter,
      reclaimedStaleLeases,
      fetchedEvents,
      coalescedKeys,
      insertedOrUpdated,
      deleted,
      skippedEvents,
      failedEvents,
      deadLetterEvents,
      prunedSyncedRows,
      rebuiltBucketTypes,
      rebuiltArchiveKeys,
      tableStats,
      ...(runError ? { error: runError } : {}),
    };
  });

  if (lockOutcome.acquired === false) {
    const errMsg = (lockOutcome as { error: string }).error;
    const nowMs = Date.now();
    return {
      success: false,
      skipped: true,
      skipReason: errMsg,
      runId,
      triggerMode,
      mode: "incremental",
      startedAtMs,
      finishedAtMs: nowMs,
      durationMs: Math.max(0, nowMs - startedAtMs),
      checkpointBefore: 0,
      checkpointAfter: 0,
      reclaimedStaleLeases: 0,
      fetchedEvents: 0,
      coalescedKeys: 0,
      insertedOrUpdated: 0,
      deleted: 0,
      skippedEvents: 0,
      failedEvents: 0,
      deadLetterEvents: 0,
      prunedSyncedRows: 0,
      rebuiltBucketTypes: [],
      rebuiltArchiveKeys: [],
      tableStats: {},
    };
  }

  return lockOutcome.result;
}

// ============================================================================
// 6. BACKEND SCHEDULER (01:00 ASIA/HO_CHI_MINH) + CATCH-UP RUNNER
// ============================================================================

export interface IncrementalSchedulerDeps {
  getPrimaryPool: () => Pool | null;
  getFallbackPool: () => Pool | null;
  canRunPrimaryToFallback: () => boolean;
}

let schedulerTimer: NodeJS.Timeout | null = null;
let schedulerRunning = false;
let lastCatchUpCheckAtMs = 0;

export function createIncrementalSyncScheduler(deps: IncrementalSchedulerDeps) {
  const tick = async (triggerMode: IncrementalTriggerMode): Promise<IncrementalSyncRunResult | null> => {
    if (schedulerRunning) return null;
    if (!deps.canRunPrimaryToFallback()) return null;
    const sourcePool = deps.getPrimaryPool();
    const targetPool = deps.getFallbackPool();
    if (!sourcePool || !targetPool) return null;

    schedulerRunning = true;
    try {
      const cp = await loadIncrementalCheckpoint(sourcePool);
      const nowMs = Date.now();
      const dueBySchedule = isScheduledSyncDue(cp.config, cp.lastRunDateVn, nowMs);

      let hasDueRetry = false;
      if (!dueBySchedule) {
        const retryRes = await sourcePool.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::bigint AS cnt
           FROM his_db_change_outbox
           WHERE (status = 'failed' AND COALESCE(next_retry_at_ms, 0) <= $1)
              OR (status = 'processing' AND COALESCE(lease_until_ms, 0) < $1)
           LIMIT 1`,
          [nowMs]
        );
        hasDueRetry = Number(retryRes.rows[0]?.cnt || 0) > 0;
      }

      if (!dueBySchedule && !hasDueRetry) {
        return null;
      }

      return await runNeonToSupabaseIncrementalSync({
        sourcePool,
        targetPool,
        triggerMode: dueBySchedule ? triggerMode : "retry_sweep",
        actor: {
          id: "SYS-INCREMENTAL-SYNC",
          name: dueBySchedule
            ? `Lịch đồng bộ ${String(cp.config.hourVn).padStart(2, "0")}:${String(cp.config.minuteVn).padStart(2, "0")} (VN)`
            : "Tự động thử lại đồng bộ",
        },
        ensureTriggers: true,
        nowMs,
      });
    } catch (err) {
      console.error("[DbIncrementalSync] Scheduler tick error:", sanitizeSyncError(err));
      return null;
    } finally {
      schedulerRunning = false;
    }
  };

  const start = () => {
    if (schedulerTimer) return;
    // Check once shortly after boot (cold-start catch-up)
    setTimeout(() => {
      void tick("catch_up");
    }, 8_000).unref?.();
    // Then check every 60s against Asia/Ho_Chi_Minh schedule & retry queue
    schedulerTimer = setInterval(() => {
      void tick("backend_scheduler");
    }, 60_000);
    schedulerTimer.unref?.();
    console.log("[DbIncrementalSync] Backend scheduler started (Asia/Ho_Chi_Minh).");
  };

  const stop = () => {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  };

  const triggerCatchUp = (reason = "health_ping") => {
    const nowMs = Date.now();
    if (nowMs - lastCatchUpCheckAtMs < 60_000) return;
    lastCatchUpCheckAtMs = nowMs;
    void tick(reason === "startup" ? "catch_up" : "catch_up");
  };

  return { start, stop, triggerCatchUp, tick };
}
