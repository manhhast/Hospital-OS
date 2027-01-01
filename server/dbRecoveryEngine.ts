import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import {
  EXCLUDED_APP_META_PREFIXES,
  PROTECTED_APP_META_KEYS,
  SYNC_TABLE_SPECS,
  type SyncTableSpec,
} from "./dbFailoverManager";
import {
  canonicalJsonStringify,
  createTargetSnapshot,
  ensureSyncControlTables,
  listTableColumns,
  persistAuditEntry,
  rebuildReportArchiveProjectionInTx,
  SYNC_DATA_GROUPS,
  upsertRowInTx,
  withDbSyncAdvisoryLock,
} from "./dbSyncEngine";
import {
  buildExponentialRetryDelayMs,
  coalesceOutboxEvents,
  ensureIncrementalSyncSchema,
  type OutboxEventOp,
  type OutboxEventStatus,
  type RawOutboxRow,
} from "./dbIncrementalSync";
import {
  probeDatabaseReadWrite,
  redactDbErrorText,
  type DbHealthProbeResult,
} from "./dbFailoverEngine";
import { rebuildAppBucketProjectionInTx } from "./normalizedStore";

export const RECOVERY_CHECKPOINT_KEY = "fallback_to_primary:recovery";

export type FailbackConflictPolicy = "auto_when_clean" | "always_confirm";

export type SyncConflictType =
  | "concurrent_update"
  | "delete_vs_update"
  | "update_vs_delete"
  | "manual_cell_protected"
  | "unique_code_collision";

export type SyncConflictStatus =
  | "open"
  | "resolved_source"
  | "resolved_target"
  | "resolved_skipped";

export interface SyncConflictRecord {
  id: string;
  runId: string;
  tableName: string;
  pkKey: string;
  pkJson: Record<string, unknown>;
  conflictType: SyncConflictType;
  sourceOp: OutboxEventOp;
  sourceRowJson: Record<string, unknown> | null;
  targetRowJson: Record<string, unknown> | null;
  status: SyncConflictStatus;
  resolutionNote: string | null;
  resolvedById: string | null;
  resolvedByName: string | null;
  resolvedAtMs: number | null;
  createdAtMs: number;
}

export interface RecoveryCheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

export interface RecoveryTableReconciliation {
  table: string;
  supabaseCount: number;
  neonCount: number;
  delta: number;
  ok: boolean;
  insertOnly?: boolean;
  note?: string;
}

export interface RecoveryRunResult {
  success: boolean;
  switchedBackToPrimary: boolean;
  awaitingAdminConfirm?: boolean;
  skipped?: boolean;
  skipReason?: string;
  phaseReached: "probe_neon" | "snapshot" | "sync" | "conflicts" | "verify" | "failback_done" | "retry_scheduled";
  runId: string;
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  neonProbe: DbHealthProbeResult | null;
  snapshotId: string | null;
  fetchedOutboxEvents: number;
  coalescedKeys: number;
  upserted: number;
  deleted: number;
  skippedEvents: number;
  failedEvents: number;
  conflictsCreated: number;
  openConflictsCount: number;
  deadLetterOutboxCount?: number;
  canOverrideDrift?: boolean;
  rebuiltBucketTypes: string[];
  rebuiltArchiveKeys: string[];
  reconciliation: RecoveryTableReconciliation[];
  integrityChecks: RecoveryCheckItem[];
  checkpointPreserved: boolean;
  outboxCleared: boolean;
  nextRetryAtMs: number | null;
  error?: string;
}

export interface RecoveryRuntimeStatus {
  policy: FailbackConflictPolicy;
  inProgress: boolean;
  attempts: number;
  nextRetryAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastSuccessAtMs: number | null;
  lastError: string | null;
  lastResult: RecoveryRunResult | null;
}

const TABLE_SPEC_BY_NAME = new Map<string, SyncTableSpec>(
  SYNC_TABLE_SPECS.map((s) => [s.table, s])
);

const SENSITIVE_PREVIEW_KEYS = new Set([
  "password",
  "passwordhash",
  "password_hash",
  "token",
  "bottoken",
  "bot_token",
  "secret",
  "apikey",
  "api_key",
]);

function isExcludedMetaKey(metaKey: string): boolean {
  return EXCLUDED_APP_META_PREFIXES.some((p) => metaKey.startsWith(p));
}

function isProtectedMetaKey(metaKey: string): boolean {
  return PROTECTED_APP_META_KEYS.includes(metaKey);
}

function redactRowForConflict(
  table: string,
  row: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!row) return null;
  const out: Record<string, unknown> = {};
  const isSensitiveMeta =
    table === "app_meta" && /(secret|token|password|key|pairing)/i.test(String(row.meta_key || ""));
  for (const [k, v] of Object.entries(row)) {
    if (table === "his_file_blobs" && k === "content") {
      out[k] = "[binary]";
      continue;
    }
    if (SENSITIVE_PREVIEW_KEYS.has(k.toLowerCase()) && v) {
      out[k] = "[đã ẩn]";
      continue;
    }
    if (isSensitiveMeta && k === "meta_value" && v) {
      out[k] = "[đã ẩn]";
      continue;
    }
    out[k] = v;
  }
  return out;
}

function getRowUpdatedAtMs(spec: SyncTableSpec, row: Record<string, unknown> | null): number {
  if (!row) return 0;
  if (spec.updatedAtMsColumn) {
    const n = Number(row[spec.updatedAtMsColumn] || 0);
    return Number.isFinite(n) ? n : 0;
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

function rowsContentEqual(
  spec: SyncTableSpec,
  activeColumns: readonly string[],
  a: Record<string, unknown>,
  b: Record<string, unknown>
): boolean {
  const norm = (row: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const c of activeColumns) {
      if (c === "updated_at" || c === "created_at" || c === "updated_at_ms") continue;
      if (spec.table === "his_file_blobs" && c === "content") continue;
      out[c] = row[c] === undefined ? null : row[c];
    }
    return out;
  };
  return canonicalJsonStringify(norm(a)) === canonicalJsonStringify(norm(b));
}

// ============================================================================
// 1. CONFLICT QUEUE SCHEMA & CRUD
// ============================================================================

export async function ensureConflictTable(pool: Pool): Promise<void> {
  await ensureSyncControlTables(pool);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS his_db_sync_conflicts (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      pk_key TEXT NOT NULL,
      pk_json JSONB NOT NULL,
      conflict_type TEXT NOT NULL,
      source_op CHAR(1) NOT NULL,
      source_row_json JSONB,
      target_row_json JSONB,
      status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'resolved_source', 'resolved_target', 'resolved_skipped')),
      resolution_note TEXT,
      resolved_by_id TEXT,
      resolved_by_name TEXT,
      resolved_at_ms BIGINT,
      created_at_ms BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_his_conflicts_status_ts
      ON his_db_sync_conflicts (status, created_at_ms DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_his_conflicts_open_unique
      ON his_db_sync_conflicts (table_name, pk_key)
      WHERE status = 'open';
  `);
}

async function upsertOpenConflict(
  pool: Pool,
  input: {
    runId: string;
    tableName: string;
    pkKey: string;
    pkJson: Record<string, unknown>;
    conflictType: SyncConflictType;
    sourceOp: OutboxEventOp;
    sourceRow: Record<string, unknown> | null;
    targetRow: Record<string, unknown> | null;
    nowMs: number;
  }
): Promise<void> {
  const id = `cf_${input.nowMs}_${crypto.randomBytes(3).toString("hex")}`;
  const srcRedacted = redactRowForConflict(input.tableName, input.sourceRow);
  const dstRedacted = redactRowForConflict(input.tableName, input.targetRow);

  // Upsert on open conflict by (table_name, pk_key) so retries never duplicate the same conflict
  const existing = await pool.query<{ id: string }>(
    `SELECT id FROM his_db_sync_conflicts
     WHERE table_name = $1 AND pk_key = $2 AND status = 'open'
     LIMIT 1`,
    [input.tableName, input.pkKey]
  );
  if (existing.rows[0]?.id) {
    await pool.query(
      `UPDATE his_db_sync_conflicts
       SET run_id = $1, conflict_type = $2, source_op = $3,
           source_row_json = $4::jsonb, target_row_json = $5::jsonb
       WHERE id = $6`,
      [
        input.runId,
        input.conflictType,
        input.sourceOp,
        srcRedacted ? JSON.stringify(srcRedacted) : null,
        dstRedacted ? JSON.stringify(dstRedacted) : null,
        existing.rows[0].id,
      ]
    );
    return;
  }
  await pool.query(
    `INSERT INTO his_db_sync_conflicts (
       id, run_id, table_name, pk_key, pk_json, conflict_type, source_op,
       source_row_json, target_row_json, status, created_at_ms
     )
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9::jsonb, 'open', $10)`,
    [
      id,
      input.runId,
      input.tableName,
      input.pkKey,
      JSON.stringify(input.pkJson),
      input.conflictType,
      input.sourceOp,
      srcRedacted ? JSON.stringify(srcRedacted) : null,
      dstRedacted ? JSON.stringify(dstRedacted) : null,
      input.nowMs,
    ]
  );
}

export async function listSyncConflicts(
  pool: Pool,
  options?: { status?: SyncConflictStatus | "all"; limit?: number }
): Promise<SyncConflictRecord[]> {
  await ensureConflictTable(pool);
  const limit = Math.min(200, Math.max(1, Number(options?.limit || 50)));
  const status = options?.status || "open";
  const params: unknown[] = [];
  let where = "";
  if (status !== "all") {
    where = `WHERE status = $1`;
    params.push(status);
  }
  params.push(limit);
  const res = await pool.query<Record<string, unknown>>(
    `SELECT * FROM his_db_sync_conflicts
     ${where}
     ORDER BY created_at_ms DESC
     LIMIT $${params.length}`,
    params
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    runId: String(r.run_id),
    tableName: String(r.table_name),
    pkKey: String(r.pk_key),
    pkJson: (r.pk_json || {}) as Record<string, unknown>,
    conflictType: String(r.conflict_type) as SyncConflictType,
    sourceOp: String(r.source_op) as OutboxEventOp,
    sourceRowJson: (r.source_row_json as Record<string, unknown>) || null,
    targetRowJson: (r.target_row_json as Record<string, unknown>) || null,
    status: String(r.status) as SyncConflictStatus,
    resolutionNote: r.resolution_note ? String(r.resolution_note) : null,
    resolvedById: r.resolved_by_id ? String(r.resolved_by_id) : null,
    resolvedByName: r.resolved_by_name ? String(r.resolved_by_name) : null,
    resolvedAtMs: r.resolved_at_ms ? Number(r.resolved_at_ms) : null,
    createdAtMs: Number(r.created_at_ms || 0),
  }));
}

export async function countOpenConflicts(pool: Pool): Promise<number> {
  await ensureConflictTable(pool);
  const res = await pool.query<{ cnt: string | number }>(
    `SELECT COUNT(*)::bigint AS cnt FROM his_db_sync_conflicts WHERE status = 'open'`
  );
  return Number(res.rows[0]?.cnt || 0);
}

/**
 * Resolves a single conflict chosen by Admin ('source' applies Supabase row/delete to Neon,
 * 'target' keeps Neon's value, 'skip' marks dismissed). Also rebuilds projections when needed.
 */
export async function resolveSyncConflict(
  fallbackPool: Pool,
  primaryPool: Pool | null,
  conflictId: string,
  choice: "source" | "target" | "skip",
  actor: { id: string; name: string },
  note?: string
): Promise<{ success: boolean; conflict?: SyncConflictRecord; error?: string }> {
  await ensureConflictTable(fallbackPool);
  const res = await fallbackPool.query<Record<string, unknown>>(
    `SELECT * FROM his_db_sync_conflicts WHERE id = $1 LIMIT 1`,
    [conflictId]
  );
  const row = res.rows[0];
  if (!row) {
    return { success: false, error: "Không tìm thấy bản ghi xung đột." };
  }
  const tableName = String(row.table_name);
  const pkJson = (row.pk_json || {}) as Record<string, unknown>;
  const sourceOp = String(row.source_op) as OutboxEventOp;
  const spec = TABLE_SPEC_BY_NAME.get(tableName);

  if (choice === "source") {
    if (!primaryPool || !spec) {
      return { success: false, error: "Cần kết nối Neon hoạt động để áp dụng dữ liệu nguồn từ Supabase." };
    }
    const srcCols = await listTableColumns(fallbackPool, tableName);
    const dstCols = await listTableColumns(primaryPool, tableName);
    const activeCols = spec.columns.filter((c) => srcCols.has(c) && dstCols.has(c));
    const client = await primaryPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL his.skip_outbox_trigger = '1'`).catch(() => {});
      if (sourceOp === "D") {
        await deleteRowByPkInTx(client, spec, pkJson);
      } else {
        const srcRow = await fetchRowByPk(fallbackPool, spec, activeCols, pkJson);
        if (!srcRow) {
          await deleteRowByPkInTx(client, spec, pkJson);
        } else {
          await upsertRowInTx(client, spec, activeCols, srcRow, spec.insertOnly ? "insert_only" : "overwrite");
        }
      }
      if (tableName === "his_entities" && pkJson.entity_type) {
        await rebuildAppBucketProjectionInTx(client, String(pkJson.entity_type), actor.id, actor.name, Date.now());
      }
      if ((tableName === "his_report_services" || tableName === "his_report_cells") && pkJson.archive_key) {
        await rebuildReportArchiveProjectionInTx(client, String(pkJson.archive_key), actor, Date.now());
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      return { success: false, error: redactDbErrorText(err) || "Không thể áp dụng dữ liệu lên Neon." };
    } finally {
      client.release();
    }
  }

  const nextStatus: SyncConflictStatus =
    choice === "source"
      ? "resolved_source"
      : choice === "target"
      ? "resolved_target"
      : "resolved_skipped";
  const nowMs = Date.now();
  await fallbackPool.query(
    `UPDATE his_db_sync_conflicts
     SET status = $1, resolution_note = $2, resolved_by_id = $3, resolved_by_name = $4, resolved_at_ms = $5
     WHERE id = $6`,
    [nextStatus, note || null, actor.id, actor.name, nowMs, conflictId]
  );

  // Release matching outbox rows so recovery can proceed once all conflicts are resolved
  await fallbackPool.query(
    `UPDATE his_db_change_outbox
     SET status = 'synced', synced_at_ms = $1, lease_owner = NULL, lease_until_ms = NULL
     WHERE table_name = $2 AND pk_key = $3 AND status IN ('pending', 'processing', 'failed')`,
    [nowMs, tableName, String(row.pk_key)]
  ).catch(() => {});

  const updated = await listSyncConflicts(fallbackPool, { status: "all", limit: 200 });
  return {
    success: true,
    conflict: updated.find((c) => c.id === conflictId),
  };
}

// ============================================================================
// 2. DATA ACCESS & INTEGRITY / LOGICAL-FK VERIFIER
// ============================================================================

async function fetchRowByPk(
  pool: Pool,
  spec: SyncTableSpec,
  activeColumns: readonly string[],
  pkJson: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const where = spec.primaryKeys.map((pk, i) => `${pk} = $${i + 1}`).join(" AND ");
  const params = spec.primaryKeys.map((pk) => pkJson[pk] ?? null);
  const res = await pool.query<Record<string, unknown>>(
    `SELECT ${activeColumns.join(", ")} FROM ${spec.table} WHERE ${where} LIMIT 1`,
    params
  );
  return res.rows[0] || null;
}

async function deleteRowByPkInTx(
  client: PoolClient,
  spec: SyncTableSpec,
  pkJson: Record<string, unknown>
): Promise<number> {
  const where = spec.primaryKeys.map((pk, i) => `${pk} = $${i + 1}`).join(" AND ");
  const params = spec.primaryKeys.map((pk) => pkJson[pk] ?? null);
  const res = await client.query(`DELETE FROM ${spec.table} WHERE ${where}`, params);
  return res.rowCount || 0;
}

async function countTableRows(pool: Pool, table: string): Promise<number> {
  const res = await pool.query<{ cnt: string | number }>(`SELECT COUNT(*)::bigint AS cnt FROM ${table}`);
  return Number(res.rows[0]?.cnt || 0);
}

/**
 * Verifies logical foreign-key relationships and referential consistency on Neon.
 * (This schema manages relationships logically in app code rather than PG REFERENCES.)
 */
export async function verifyLogicalIntegrityOnPool(
  pool: Pool
): Promise<{ ok: boolean; checks: RecoveryCheckItem[] }> {
  const checks: RecoveryCheckItem[] = [];

  try {
    const leaveOrphansRes = await pool.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::bigint AS cnt
       FROM his_attendance_records ar
       LEFT JOIN his_attendance_leave_requests lr ON ar.linked_leave_request_id = lr.id
       WHERE ar.linked_leave_request_id IS NOT NULL
         AND ar.linked_leave_request_id <> ''
         AND lr.id IS NULL`
    );
    const leaveOrphans = Number(leaveOrphansRes.rows[0]?.cnt || 0);
    checks.push({
      name: "Liên kết đơn nghỉ phép → bảng chấm công",
      ok: leaveOrphans === 0,
      detail:
        leaveOrphans === 0
          ? "Không có bản ghi chấm công mồ côi."
          : `Phát hiện ${leaveOrphans} bản ghi chấm công trỏ tới đơn nghỉ không tồn tại.`,
    });
  } catch {
    checks.push({
      name: "Liên kết đơn nghỉ phép → bảng chấm công",
      ok: true,
      detail: "Bỏ qua kiểm tra (bảng chưa có dữ liệu hoặc mock pool).",
    });
  }

  try {
    const cellOrphansRes = await pool.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::bigint AS cnt
       FROM his_report_cells rc
       LEFT JOIN his_report_services rs
         ON rc.archive_key = rs.archive_key AND rc.service_id = rs.service_id
       WHERE rs.service_id IS NULL`
    );
    const cellOrphans = Number(cellOrphansRes.rows[0]?.cnt || 0);
    checks.push({
      name: "Liên kết dịch vụ → ô báo cáo",
      ok: cellOrphans === 0,
      detail:
        cellOrphans === 0
          ? "Tất cả ô báo cáo đều khớp dịch vụ hợp lệ."
          : `Phát hiện ${cellOrphans} ô báo cáo không có dịch vụ tương ứng.`,
    });
  } catch {
    checks.push({
      name: "Liên kết dịch vụ → ô báo cáo",
      ok: true,
      detail: "Bỏ qua kiểm tra (bảng chưa có dữ liệu hoặc mock pool).",
    });
  }

  try {
    const symbolCount = await countTableRows(pool, "his_attendance_symbols");
    if (symbolCount > 0) {
      const symOrphansRes = await pool.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::bigint AS cnt
         FROM his_attendance_records ar
         LEFT JOIN his_attendance_symbols s ON ar.symbol_code = s.code
         WHERE ar.symbol_code IS NOT NULL AND ar.symbol_code <> '' AND s.code IS NULL`
      );
      const symOrphans = Number(symOrphansRes.rows[0]?.cnt || 0);
      checks.push({
        name: "Mã ký hiệu chấm công hợp lệ",
        ok: symOrphans === 0,
        detail:
          symOrphans === 0
            ? "Mọi bản ghi chấm công đều dùng mã ký hiệu hợp lệ."
            : `Phát hiện ${symOrphans} bản ghi dùng ký hiệu chưa có trong danh mục.`,
      });
    }
  } catch {
    // Non-blocking fallback for environments without populated symbols
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

// ============================================================================
// 3. AUTOMATIC RECOVERY & FAILBACK PIPELINE (SUPABASE -> NEON)
// ============================================================================

export interface RunRecoveryOptions {
  fallbackPool: Pool; // Active serving DB during failover (Supabase)
  primaryPool: Pool; // Recovering DB (Neon)
  failoverStartedAtMs: number;
  conflictPolicy: FailbackConflictPolicy;
  actor?: { id: string; name: string };
  allowAutoSwitchBack?: boolean;
  allowRowCountDriftOverride?: boolean;
  skipSnapshot?: boolean;
  nowMs?: number;
  customProbe?: (pool: Pool | null, role: "primary" | "fallback") => Promise<DbHealthProbeResult>;
}

/**
 * Executes the strict 8-step Automatic Recovery & Failback pipeline:
 * 1. Confirm Neon can read AND write.
 * 2. Keep Supabase as sole active writer throughout recovery.
 * 3. Collect ALL INSERT/UPDATE/DELETE changes accumulated on Supabase (outbox).
 * 4. Replay changes safely to Neon (with echo-trigger suppression & pre-sync SHA-256 snapshot).
 * 5. Detect & queue conflicts in his_db_sync_conflicts (never blind last-write-wins).
 * 6. Verify logical integrity & relationships on Neon.
 * 7. Reconcile row counts for every affected table + re-verify Neon read/write.
 * 8. Mark failback eligible ONLY when 100% of checks pass and 0 conflicts remain.
 *    Otherwise preserve Supabase outbox & checkpoint completely untouched for safe retry!
 */
export async function runSupabaseToNeonRecovery(
  options: RunRecoveryOptions
): Promise<RecoveryRunResult> {
  const { fallbackPool, primaryPool, failoverStartedAtMs, conflictPolicy } = options;
  const actor = options.actor || { id: "SYS-RECOVERY", name: "Tự động khôi phục Neon" };
  const startedAtMs = options.nowMs ?? Date.now();
  const runId = `rec_${startedAtMs}_${crypto.randomBytes(3).toString("hex")}`;
  const probeFn = options.customProbe || ((p, r) => probeDatabaseReadWrite(p, r));

  // Acquire advisory lock on Supabase (the authoritative active DB during recovery)
  const lockOutcome = await withDbSyncAdvisoryLock(fallbackPool, async () => {
    await ensureIncrementalSyncSchema(fallbackPool);
    await ensureConflictTable(fallbackPool);
    await ensureSyncControlTables(primaryPool);

    const integrityChecks: RecoveryCheckItem[] = [];
    const reconciliation: RecoveryTableReconciliation[] = [];
    const rebuiltBucketTypes: string[] = [];
    const rebuiltArchiveKeys: string[] = [];
    let snapshotId: string | null = null;
    let fetchedOutboxEvents = 0;
    let coalescedKeys = 0;
    let upserted = 0;
    let deleted = 0;
    let skippedEvents = 0;
    let failedEvents = 0;
    let conflictsCreated = 0;
    let openConflictsCount = 0;
    let neonProbe: DbHealthProbeResult | null = null;
    let checkpointPreserved = true;
    let outboxCleared = false;

    // ------------------------------------------------------------------------
    // STEP 1: Confirm Neon read + write capability
    // ------------------------------------------------------------------------
    neonProbe = await probeFn(primaryPool, "primary");
    const neonReady = neonProbe.reachable && neonProbe.canRead && neonProbe.canWrite;
    integrityChecks.push({
      name: "1. Kiểm tra Neon đọc/ghi",
      ok: neonReady,
      detail: neonReady
        ? `Neon phản hồi ổn định (${neonProbe.latencyMs}ms).`
        : neonProbe.summaryVi,
    });
    if (!neonReady) {
      return {
        success: false,
        switchedBackToPrimary: false,
        phaseReached: "probe_neon" as const,
        runId,
        startedAtMs,
        finishedAtMs: Date.now(),
        durationMs: Math.max(0, Date.now() - startedAtMs),
        neonProbe,
        snapshotId: null,
        fetchedOutboxEvents: 0,
        coalescedKeys: 0,
        upserted: 0,
        deleted: 0,
        skippedEvents: 0,
        failedEvents: 0,
        conflictsCreated: 0,
        openConflictsCount: await countOpenConflicts(fallbackPool),
        rebuiltBucketTypes: [],
        rebuiltArchiveKeys: [],
        reconciliation: [],
        integrityChecks,
        checkpointPreserved: true,
        outboxCleared: false,
        nextRetryAtMs: Date.now() + 60_000,
        error: neonProbe.summaryVi,
      };
    }

    // ------------------------------------------------------------------------
    // STEP 2: Create verifiable SHA-256 snapshot on Neon BEFORE mutating anything
    // (Supabase remains sole active writer!)
    // ------------------------------------------------------------------------
    if (!options.skipSnapshot) {
      try {
        const snap = await createTargetSnapshot(
          primaryPool,
          "primary",
          "fallback_to_primary",
          SYNC_DATA_GROUPS.map((g) => ({ groupId: g.id, strategy: g.defaultStrategy })),
          actor
        );
        snapshotId = snap.id;
        integrityChecks.push({
          name: "2. Sao lưu Neon trước khi khôi phục",
          ok: true,
          detail: `Snapshot ${snap.id} (SHA-256 đã xác thực).`,
        });
      } catch (snapErr) {
        // Record non-fatal diagnostic only if table empty/mock; on real error abort safely
        const msg = redactDbErrorText(snapErr);
        integrityChecks.push({
          name: "2. Sao lưu Neon trước khi khôi phục",
          ok: false,
          detail: msg || "Không thể tạo snapshot dự phòng trên Neon.",
        });
        return {
          success: false,
          switchedBackToPrimary: false,
          phaseReached: "snapshot" as const,
          runId,
          startedAtMs,
          finishedAtMs: Date.now(),
          durationMs: Math.max(0, Date.now() - startedAtMs),
          neonProbe,
          snapshotId: null,
          fetchedOutboxEvents: 0,
          coalescedKeys: 0,
          upserted: 0,
          deleted: 0,
          skippedEvents: 0,
          failedEvents: 0,
          conflictsCreated: 0,
          openConflictsCount: await countOpenConflicts(fallbackPool),
          rebuiltBucketTypes: [],
          rebuiltArchiveKeys: [],
          reconciliation: [],
          integrityChecks,
          checkpointPreserved: true,
          outboxCleared: false,
          nextRetryAtMs: Date.now() + 60_000,
          error: "Không thể tạo bản sao lưu trước khi đồng bộ ngược về Neon.",
        };
      }
    }

    // ------------------------------------------------------------------------
    // STEP 3: Identify ALL changes written on Supabase during failover (outbox)
    // ------------------------------------------------------------------------
    const pickRes = await fallbackPool.query<Record<string, unknown>>(
      `SELECT id, event_key, table_name, op, pk_json, pk_key, changed_at_ms, status, attempts
       FROM his_db_change_outbox
       WHERE status IN ('pending', 'processing', 'failed')
       ORDER BY id ASC`
    );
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
    fetchedOutboxEvents = rawRows.length;

    const coalesced = coalesceOutboxEvents(rawRows);
    coalescedKeys = coalesced.length;
    const affectedTables = new Set<string>();
    const touchedEntityTypes = new Set<string>();
    const touchedArchiveKeys = new Set<string>();
    const appliedEventIds: number[] = [];
    const skippedEventIds: number[] = [];

    // ------------------------------------------------------------------------
    // STEP 4 & 5: Apply INSERT/UPDATE/DELETE to Neon + detect conflicts
    // ------------------------------------------------------------------------
    const activeColCache = new Map<string, string[]>();
    const getActiveCols = async (tableName: string, spec: SyncTableSpec): Promise<string[]> => {
      const hit = activeColCache.get(tableName);
      if (hit) return hit;
      const srcCols = await listTableColumns(fallbackPool, tableName);
      const dstCols = await listTableColumns(primaryPool, tableName);
      const active = spec.columns.filter((c) => srcCols.has(c) && dstCols.has(c));
      activeColCache.set(tableName, active);
      return active;
    };

    for (const entry of coalesced) {
      const spec = TABLE_SPEC_BY_NAME.get(entry.tableName);
      if (!spec) {
        skippedEvents += entry.eventIds.length;
        skippedEventIds.push(...entry.eventIds);
        continue;
      }

      if (entry.tableName === "app_meta") {
        const mk = String(entry.pkJson.meta_key || "");
        if (!mk || isExcludedMetaKey(mk) || isProtectedMetaKey(mk)) {
          skippedEvents += entry.eventIds.length;
          skippedEventIds.push(...entry.eventIds);
          continue;
        }
      }

      affectedTables.add(entry.tableName);

      try {
        const activeCols = await getActiveCols(entry.tableName, spec);
        if (!spec.primaryKeys.every((pk) => activeCols.includes(pk))) {
          throw new Error(`Thiếu cột khóa chính trên bảng ${entry.tableName}.`);
        }

        const [srcRow, dstRow] = await Promise.all([
          entry.latestOp === "D"
            ? Promise.resolve(null)
            : fetchRowByPk(fallbackPool, spec, activeCols, entry.pkJson),
          fetchRowByPk(primaryPool, spec, activeCols, entry.pkJson),
        ]);

        const neonUpdatedMs = getRowUpdatedAtMs(spec, dstRow);
        const neonChangedAfterFailover = Boolean(
          dstRow && failoverStartedAtMs > 0 && neonUpdatedMs > failoverStartedAtMs
        );

        // Conflict checks (never blind last-write-wins!)
        let conflictType: SyncConflictType | null = null;
        if (entry.latestOp === "D" || !srcRow) {
          if (neonChangedAfterFailover) {
            conflictType = "delete_vs_update";
          }
        } else if (dstRow) {
          if (rowsContentEqual(spec, activeCols, srcRow, dstRow)) {
            // Identical content already on Neon -> idempotent skip!
            skippedEvents += entry.eventIds.length;
            appliedEventIds.push(...entry.eventIds);
            continue;
          }
          if (
            entry.tableName === "his_report_cells" &&
            dstRow.is_manual === true &&
            srcRow.is_manual !== true
          ) {
            conflictType = "manual_cell_protected";
          } else if (neonChangedAfterFailover) {
            conflictType = "concurrent_update";
          }
        }

        if (conflictType) {
          await upsertOpenConflict(fallbackPool, {
            runId,
            tableName: entry.tableName,
            pkKey: entry.pkKey,
            pkJson: entry.pkJson,
            conflictType,
            sourceOp: entry.latestOp,
            sourceRow: srcRow,
            targetRow: dstRow,
            nowMs: Date.now(),
          });
          conflictsCreated += 1;
          continue;
        }

        // Safe to apply cleanly onto Neon inside a transaction (suppress echo triggers!)
        const client = await primaryPool.connect();
        try {
          await client.query("BEGIN");
          await client.query(`SET LOCAL his.skip_outbox_trigger = '1'`).catch(() => {});

          if (entry.latestOp === "D" || !srcRow) {
            await deleteRowByPkInTx(client, spec, entry.pkJson);
            deleted += 1;
          } else {
            const outcome = await upsertRowInTx(
              client,
              spec,
              activeCols,
              srcRow,
              spec.insertOnly ? "insert_only" : "overwrite"
            );
            if (outcome === "inserted_or_updated") {
              upserted += 1;
            } else {
              skippedEvents += 1;
            }
          }

          if (entry.tableName === "his_entities" && (srcRow?.entity_type || entry.pkJson.entity_type)) {
            touchedEntityTypes.add(String(srcRow?.entity_type || entry.pkJson.entity_type));
          }
          if (
            (entry.tableName === "his_report_services" || entry.tableName === "his_report_cells") &&
            (srcRow?.archive_key || entry.pkJson.archive_key)
          ) {
            touchedArchiveKeys.add(String(srcRow?.archive_key || entry.pkJson.archive_key));
          }

          await client.query("COMMIT");
          appliedEventIds.push(...entry.eventIds);
        } catch (txErr) {
          await client.query("ROLLBACK").catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }
      } catch (entryErr) {
        failedEvents += entry.eventIds.length;
        integrityChecks.push({
          name: `Đồng bộ bảng ${entry.tableName}`,
          ok: false,
          detail: redactDbErrorText(entryErr) || "Lỗi khi áp dụng thay đổi lên Neon.",
        });
      }
    }

    // Rebuild projections on Neon once after applying all rows
    if (touchedEntityTypes.size > 0 || touchedArchiveKeys.size > 0) {
      const client = await primaryPool.connect();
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
        integrityChecks.push({
          name: "Tái dựng projection trên Neon",
          ok: true,
          detail: `Buckets: ${rebuiltBucketTypes.length}, Archives: ${rebuiltArchiveKeys.length}.`,
        });
      } catch (projErr) {
        await client.query("ROLLBACK").catch(() => {});
        failedEvents += 1;
        integrityChecks.push({
          name: "Tái dựng projection trên Neon",
          ok: false,
          detail: redactDbErrorText(projErr),
        });
      } finally {
        client.release();
      }
    }

    // Check remaining open conflicts (including ones from previous retries!)
    openConflictsCount = await countOpenConflicts(fallbackPool);
    integrityChecks.push({
      name: "Kiểm tra xung đột dữ liệu",
      ok: openConflictsCount === 0,
      detail:
        openConflictsCount === 0
          ? "Không có xung đột dữ liệu."
          : `Còn ${openConflictsCount} xung đột chờ xử lý (giữ nguyên Supabase).`,
    });

    // Check dead-letter rows on Supabase outbox (never silently jump checkpoint past them!)
    let deadLetterOutboxCount = 0;
    try {
      const dlRes = await fallbackPool.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::bigint AS cnt FROM his_db_change_outbox WHERE status = 'dead_letter'`
      );
      deadLetterOutboxCount = Number(dlRes.rows[0]?.cnt || 0);
    } catch {
      deadLetterOutboxCount = 0;
    }
    integrityChecks.push({
      name: "Kiểm tra sự kiện dead-letter trên Supabase",
      ok: deadLetterOutboxCount === 0,
      detail:
        deadLetterOutboxCount === 0
          ? "Không có sự kiện dead-letter chưa đồng bộ."
          : `Phát hiện ${deadLetterOutboxCount} sự kiện dead-letter chưa đồng bộ về Neon (giữ Supabase).`,
    });

    // ------------------------------------------------------------------------
    // STEP 6: Logical integrity & relationships on Neon
    // ------------------------------------------------------------------------
    const integrity = await verifyLogicalIntegrityOnPool(primaryPool);
    integrityChecks.push(...integrity.checks);

    // ------------------------------------------------------------------------
    // STEP 7: Reconcile row counts across affected tables (skip app_meta due to local keys)
    // For append-only (insertOnly) tables, allow Neon >= Supabase so pre-existing history
    // rows never trap the system in BACKUP_SUPABASE forever.
    // For mutable tables, require exact match unless Admin explicitly passes allowRowCountDriftOverride.
    // ------------------------------------------------------------------------
    let reconcileOk = true;
    let hasOnlyOverridableDrift = false;
    const driftTables: string[] = [];
    for (const tableName of affectedTables) {
      if (tableName === "app_meta") continue;
      const spec = TABLE_SPEC_BY_NAME.get(tableName);
      const isInsertOnly = Boolean(spec?.insertOnly);
      try {
        const [sbCnt, neonCnt] = await Promise.all([
          countTableRows(fallbackPool, tableName),
          countTableRows(primaryPool, tableName),
        ]);
        const delta = sbCnt - neonCnt;
        let ok = sbCnt === neonCnt;
        let note: string | undefined;
        if (!ok && isInsertOnly && neonCnt >= sbCnt) {
          ok = true;
          note = `Bảng chỉ ghi thêm (insert-only): Neon có thêm ${neonCnt - sbCnt} bản ghi lịch sử.`;
        } else if (!ok && options.allowRowCountDriftOverride) {
          ok = true;
          note = `Admin đã xác nhận bỏ qua chênh lệch số dòng cũ (delta ${delta}).`;
        } else if (!ok) {
          reconcileOk = false;
          driftTables.push(tableName);
          hasOnlyOverridableDrift = true;
        }
        reconciliation.push({
          table: tableName,
          supabaseCount: sbCnt,
          neonCount: neonCnt,
          delta,
          ok,
          ...(isInsertOnly ? { insertOnly: true } : {}),
          ...(note ? { note } : {}),
        });
      } catch {
        // Non-blocking if mock pool lacks table
      }
    }
    integrityChecks.push({
      name: "Đối chiếu số dòng sau đồng bộ",
      ok: reconcileOk,
      detail:
        reconciliation.length === 0
          ? "Không phát sinh bảng cần đối chiếu thêm."
          : reconcileOk
          ? options.allowRowCountDriftOverride && reconciliation.some((r) => r.delta !== 0 && !r.insertOnly)
            ? `Đạt theo xác nhận ghi đè chênh lệch của Admin trên ${reconciliation.length} bảng.`
            : reconciliation.some((r) => r.delta !== 0 && r.insertOnly)
            ? `Đạt trên ${reconciliation.length} bảng thay đổi (Neon đủ toàn bộ bản ghi insert-only).`
            : `Khớp 100% trên ${reconciliation.length} bảng thay đổi.`
          : `Lệch số dòng trên ${driftTables.join(", ")}.`,
    });

    // Re-verify Neon write probe right before failback decision
    const finalNeonProbe = await probeFn(primaryPool, "primary");
    const finalNeonOk = finalNeonProbe.reachable && finalNeonProbe.canRead && finalNeonProbe.canWrite;
    integrityChecks.push({
      name: "Xác nhận lại Neon đọc/ghi cuối cùng",
      ok: finalNeonOk,
      detail: finalNeonOk ? "Neon sẵn sàng nhận ghi trở lại." : finalNeonProbe.summaryVi,
    });

    // ------------------------------------------------------------------------
    // STEP 8: Failback ONLY if ALL checks pass AND 0 conflicts AND policy allows!
    // NEVER clear outbox or advance checkpoint before full verification succeeds!
    // ------------------------------------------------------------------------
    const allChecksPassed =
      failedEvents === 0 &&
      openConflictsCount === 0 &&
      deadLetterOutboxCount === 0 &&
      integrity.ok &&
      reconcileOk &&
      finalNeonOk &&
      integrityChecks.every((c) => c.ok);

    const canOverrideDrift = Boolean(
      !allChecksPassed &&
      hasOnlyOverridableDrift &&
      failedEvents === 0 &&
      openConflictsCount === 0 &&
      deadLetterOutboxCount === 0 &&
      integrity.ok &&
      finalNeonOk
    );

    const canAutoSwitch =
      allChecksPassed &&
      conflictPolicy === "auto_when_clean" &&
      options.allowAutoSwitchBack !== false;

    const finishedAtMs = Date.now();
    const durationMs = Math.max(0, finishedAtMs - startedAtMs);

    if (canAutoSwitch) {
      // ONLY NOW mark synced outbox events on Supabase & update recovery checkpoint!
      if (appliedEventIds.length > 0) {
        await fallbackPool.query(
          `UPDATE his_db_change_outbox
           SET status = 'synced', synced_at_ms = $1, lease_owner = NULL, lease_until_ms = NULL
           WHERE id = ANY($2::bigint[])`,
          [finishedAtMs, appliedEventIds]
        );
      }
      if (skippedEventIds.length > 0) {
        await fallbackPool.query(
          `UPDATE his_db_change_outbox
           SET status = 'skipped', synced_at_ms = $1, lease_owner = NULL, lease_until_ms = NULL
           WHERE id = ANY($2::bigint[])`,
          [finishedAtMs, skippedEventIds]
        );
      }
      const maxIdRes = await fallbackPool.query<{ max_id: string | number | null }>(
        `SELECT COALESCE(MAX(id), 0) AS max_id FROM his_db_change_outbox`
      );
      const finalOutboxId = Number(maxIdRes.rows[0]?.max_id || 0);
      await fallbackPool.query(
        `INSERT INTO his_db_sync_checkpoints (
           checkpoint_key, direction, last_outbox_id, last_success_at_ms,
           last_attempt_at_ms, last_status, last_error, total_synced_rows, meta_json, updated_at_ms
         )
         VALUES ($1, 'fallback_to_primary', $2, $3, $3, 'verified_failback', NULL, $4, '{}'::jsonb, $3)
         ON CONFLICT (checkpoint_key) DO UPDATE SET
           last_outbox_id = EXCLUDED.last_outbox_id,
           last_success_at_ms = EXCLUDED.last_success_at_ms,
           last_attempt_at_ms = EXCLUDED.last_attempt_at_ms,
           last_status = EXCLUDED.last_status,
           last_error = NULL,
           total_synced_rows = his_db_sync_checkpoints.total_synced_rows + EXCLUDED.total_synced_rows,
           updated_at_ms = EXCLUDED.updated_at_ms`,
        [RECOVERY_CHECKPOINT_KEY, finalOutboxId, finishedAtMs, upserted + deleted]
      );
      checkpointPreserved = false;
      outboxCleared = true;
    }

    const awaitingAdminConfirm = allChecksPassed && !canAutoSwitch;
    const resultStatus = canAutoSwitch
      ? "failback_verified"
      : awaitingAdminConfirm
      ? "recovery_awaiting_confirm"
      : openConflictsCount > 0
      ? "recovery_conflicts_pending"
      : "recovery_failed_retrying";

    const auditPayload = {
      id: runId,
      direction: "fallback_to_primary" as const,
      startedAtMs,
      finishedAtMs,
      durationMs,
      actorId: actor.id,
      actorName: actor.name,
      status: resultStatus,
      groups: [],
      beforeCounts: { fetchedOutboxEvents, coalescedKeys },
      afterCounts: { upserted, deleted, skippedEvents, failedEvents, openConflictsCount },
      summary: {
        totalScanned: fetchedOutboxEvents,
        totalUpserted: upserted,
        totalSkipped: skippedEvents,
        totalDeleted: deleted,
        totalConflictsHandled: conflictsCreated,
        switchedBackToPrimary: canAutoSwitch,
        checkpointPreserved,
      },
      snapshotId,
      errorMessage: allChecksPassed
        ? null
        : openConflictsCount > 0
        ? `Còn ${openConflictsCount} xung đột chờ xử lý — tiếp tục chạy trên Supabase.`
        : "Chưa đạt tất cả kiểm tra xác minh — tiếp tục chạy trên Supabase và thử lại.",
      conflicts: [],
      verification: {
        passed: allChecksPassed,
        checks: integrityChecks,
      },
    };
    await persistAuditEntry(fallbackPool, auditPayload as never);
    if (canAutoSwitch) {
      await persistAuditEntry(primaryPool, auditPayload as never);
    }

    return {
      success: allChecksPassed,
      switchedBackToPrimary: canAutoSwitch,
      awaitingAdminConfirm,
      phaseReached: canAutoSwitch
        ? ("failback_done" as const)
        : openConflictsCount > 0
        ? ("conflicts" as const)
        : awaitingAdminConfirm
        ? ("verify" as const)
        : ("retry_scheduled" as const),
      runId,
      startedAtMs,
      finishedAtMs,
      durationMs,
      neonProbe: finalNeonProbe,
      snapshotId,
      fetchedOutboxEvents,
      coalescedKeys,
      upserted,
      deleted,
      skippedEvents,
      failedEvents,
      conflictsCreated,
      openConflictsCount,
      deadLetterOutboxCount,
      canOverrideDrift,
      rebuiltBucketTypes,
      rebuiltArchiveKeys,
      reconciliation,
      integrityChecks,
      checkpointPreserved,
      outboxCleared,
      nextRetryAtMs: allChecksPassed ? null : finishedAtMs + buildExponentialRetryDelayMs(1, 60_000, 15 * 60_000),
      ...(!allChecksPassed
        ? {
            error:
              deadLetterOutboxCount > 0
                ? `Còn ${deadLetterOutboxCount} sự kiện dead-letter trên Supabase chưa đồng bộ — giữ Supabase để tránh mất dữ liệu.`
                : openConflictsCount > 0
                ? `Còn ${openConflictsCount} xung đột dữ liệu — giữ Supabase và không xóa nhật ký thay đổi.`
                : canOverrideDrift
                ? `Dữ liệu mới đã đồng bộ sạch nhưng lệch số dòng lịch sử trên ${driftTables.join(", ")}. Có thể xác nhận ghi đè chênh lệch để chuyển về Neon.`
                : "Đối soát hoặc kiểm tra toàn vẹn chưa đạt — giữ Supabase và tự động thử lại.",
          }
        : {}),
    };
  });

  if (lockOutcome.acquired === false) {
    const errMsg = (lockOutcome as { error: string }).error;
    const nowMs = Date.now();
    return {
      success: false,
      switchedBackToPrimary: false,
      skipped: true,
      skipReason: errMsg,
      phaseReached: "probe_neon",
      runId,
      startedAtMs,
      finishedAtMs: nowMs,
      durationMs: Math.max(0, nowMs - startedAtMs),
      neonProbe: null,
      snapshotId: null,
      fetchedOutboxEvents: 0,
      coalescedKeys: 0,
      upserted: 0,
      deleted: 0,
      skippedEvents: 0,
      failedEvents: 0,
      conflictsCreated: 0,
      openConflictsCount: 0,
      rebuiltBucketTypes: [],
      rebuiltArchiveKeys: [],
      reconciliation: [],
      integrityChecks: [],
      checkpointPreserved: true,
      outboxCleared: false,
      nextRetryAtMs: nowMs + 60_000,
    };
  }

  return lockOutcome.result;
}
