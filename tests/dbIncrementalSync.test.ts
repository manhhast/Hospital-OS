import test from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import {
  buildExponentialRetryDelayMs,
  coalesceOutboxEvents,
  computeNextScheduledRunAtMs,
  getDefaultIncrementalConfig,
  getVietnamClockParts,
  INCREMENTAL_CHECKPOINT_KEY,
  installOutboxTriggersOnPool,
  isScheduledSyncDue,
  requeueFailedOutboxEvents,
  runNeonToSupabaseIncrementalSync,
  verifyCronWebhookSecret,
  vnDateTimeToEpochMs,
} from "../server/dbIncrementalSync";
import { SYNC_TABLE_SPECS } from "../server/dbFailoverManager";

type Row = Record<string, unknown>;

function makeIncrementalTestPool(
  initial: {
    tables?: Record<string, Row[]>;
    outbox?: Row[];
    checkpoints?: Row[];
    history?: Row[];
  },
  options?: { lockBusy?: boolean; failTable?: string }
) {
  const tables = new Map<string, Row[]>();
  for (const spec of SYNC_TABLE_SPECS) {
    tables.set(spec.table, (initial.tables?.[spec.table] || []).map((r) => ({ ...r })));
  }
  const outbox: Row[] = (initial.outbox || []).map((r) => ({ ...r }));
  const checkpoints: Row[] = (initial.checkpoints || []).map((r) => ({ ...r }));
  const history: Row[] = (initial.history || []).map((r) => ({ ...r }));

  const colMap = new Map<string, string[]>();
  for (const spec of SYNC_TABLE_SPECS) {
    colMap.set(spec.table, [...spec.columns]);
  }

  let txSnapshot: Map<string, Row[]> | null = null;
  let failOnceUsed = false;

  const getTableArr = (name: string): Row[] => {
    if (name === "his_db_change_outbox") return outbox;
    if (name === "his_db_sync_checkpoints") return checkpoints;
    if (name === "his_db_sync_history") return history;
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name)!;
  };

  const getPks = (name: string): string[] => {
    const spec = SYNC_TABLE_SPECS.find((s) => s.table === name);
    if (spec) return [...spec.primaryKeys];
    if (name === "his_db_sync_checkpoints") return ["checkpoint_key"];
    return ["id"];
  };

  const parseJson = (v: unknown) => {
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };

  const execute = async (sql: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number }> => {
    const trimmed = sql.trim();

    if (trimmed === "BEGIN") {
      txSnapshot = new Map();
      for (const [k, v] of tables.entries()) {
        txSnapshot.set(k, v.map((r) => ({ ...r })));
      }
      return { rows: [], rowCount: 0 };
    }
    if (trimmed === "COMMIT") {
      txSnapshot = null;
      return { rows: [], rowCount: 0 };
    }
    if (trimmed === "ROLLBACK") {
      if (txSnapshot) {
        tables.clear();
        for (const [k, v] of txSnapshot.entries()) tables.set(k, v);
        txSnapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith("SET LOCAL")) return { rows: [], rowCount: 0 };
    if (trimmed.includes("pg_try_advisory_lock")) {
      return { rows: [{ locked: !options?.lockBusy }], rowCount: 1 };
    }
    if (trimmed.includes("pg_advisory_unlock")) {
      return { rows: [{ unlocked: true }], rowCount: 1 };
    }
    if (trimmed.startsWith("CREATE TABLE") || trimmed.startsWith("CREATE INDEX")) {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.includes("information_schema.columns")) {
      const t = String(params[0] || "");
      const cols = colMap.get(t) || [];
      return { rows: cols.map((column_name) => ({ column_name })), rowCount: cols.length };
    }

    // Update outbox status synced/skipped
    if (trimmed.includes("UPDATE his_db_change_outbox") && trimmed.includes("synced_at_ms")) {
      const status = String(params[0]);
      const lastError = params[1] ?? null;
      const syncedAt = params[2] ?? null;
      const ids = (params[3] as number[]).map(Number);
      let cnt = 0;
      for (const r of outbox) {
        if (ids.includes(Number(r.id))) {
          r.status = status;
          r.lease_owner = null;
          r.lease_until_ms = null;
          r.last_error = lastError;
          r.synced_at_ms = syncedAt;
          if (status === "synced" || status === "skipped") r.next_retry_at_ms = 0;
          cnt += 1;
        }
      }
      return { rows: [], rowCount: cnt };
    }

    // Update outbox failed/dead_letter with backoff
    if (trimmed.includes("UPDATE his_db_change_outbox") && trimmed.includes("SET status = $1") && trimmed.includes("attempts = $2")) {
      const status = String(params[0]);
      const attempts = Number(params[1]);
      const nextRetry = Number(params[2]);
      const lastError = params[3] ?? null;
      const id = Number(params[4]);
      for (const r of outbox) {
        if (Number(r.id) === id) {
          r.status = status;
          r.attempts = attempts;
          r.next_retry_at_ms = nextRetry;
          r.lease_owner = null;
          r.lease_until_ms = null;
          r.last_error = lastError;
        }
      }
      return { rows: [], rowCount: 1 };
    }

    // Claim lease / manual requeue / reclaim stale leases
    if (trimmed.includes("UPDATE his_db_change_outbox") && trimmed.includes("lease_until_ms")) {
      if (trimmed.includes("SET status = 'processing'")) {
        const owner = String(params[0]);
        const until = Number(params[1]);
        const ids = (params[2] as number[]).map(Number);
        let cnt = 0;
        for (const r of outbox) {
          if (ids.includes(Number(r.id))) {
            r.status = "processing";
            r.lease_owner = owner;
            r.lease_until_ms = until;
            cnt += 1;
          }
        }
        return { rows: [], rowCount: cnt };
      }
      if (trimmed.includes("attempts = CASE WHEN status = 'dead_letter'")) {
        const statuses = (params[params.length - 1] as string[]).map(String);
        const ids = params.length === 2 ? (params[0] as number[]).map(Number) : null;
        let cnt = 0;
        for (const r of outbox) {
          if (statuses.includes(String(r.status)) && (!ids || ids.includes(Number(r.id)))) {
            if (r.status === "dead_letter") r.attempts = 0;
            r.status = "pending";
            r.next_retry_at_ms = 0;
            r.lease_owner = null;
            r.lease_until_ms = null;
            cnt += 1;
          }
        }
        return { rows: [], rowCount: cnt };
      }
      const nowMs = Number(params[0]);
      const maxAttempts = params.length >= 2 ? Number(params[1]) : 5;
      const returningRows: Row[] = [];
      for (const r of outbox) {
        if (r.status === "processing" && Number(r.lease_until_ms || 0) < nowMs) {
          const nextAttempts = Number(r.attempts || 0) + 1;
          r.attempts = nextAttempts;
          r.status = nextAttempts >= maxAttempts ? "dead_letter" : "pending";
          r.lease_owner = null;
          r.lease_until_ms = null;
          r.next_retry_at_ms = 0;
          returningRows.push({ status: r.status });
        }
      }
      return { rows: returningRows, rowCount: returningRows.length };
    }

    // Select attempts from outbox
    if (trimmed.startsWith("SELECT id, attempts FROM his_db_change_outbox")) {
      const ids = (params[0] as number[]).map(Number);
      return {
        rows: outbox
          .filter((r) => ids.includes(Number(r.id)))
          .map((r) => ({ id: r.id, attempts: r.attempts })),
        rowCount: ids.length,
      };
    }

    // Select actionable outbox batch
    if (trimmed.startsWith("SELECT id, event_key, table_name, op, pk_json")) {
      const nowMs = Number(params[0]);
      const limit = Number(params[1]);
      const picked = outbox
        .filter(
          (r) =>
            r.status === "pending" ||
            (r.status === "failed" && Number(r.next_retry_at_ms || 0) <= nowMs)
        )
        .sort((a, b) => Number(a.id) - Number(b.id))
        .slice(0, limit);
      return { rows: picked.map((r) => ({ ...r })), rowCount: picked.length };
    }

    // Contiguous checkpoint queries
    if (trimmed.includes("SELECT MIN(id) AS min_id") && trimmed.includes("his_db_change_outbox")) {
      const blockers = outbox.filter((r) =>
        ["pending", "processing", "failed"].includes(String(r.status))
      );
      if (blockers.length === 0) return { rows: [{ min_id: null }], rowCount: 1 };
      const minId = Math.min(...blockers.map((r) => Number(r.id)));
      return { rows: [{ min_id: minId }], rowCount: 1 };
    }
    if (trimmed.includes("SELECT MAX(id) AS max_id") && trimmed.includes("his_db_change_outbox")) {
      const done = outbox.filter((r) =>
        ["synced", "skipped", "dead_letter"].includes(String(r.status))
      );
      if (done.length === 0) return { rows: [{ max_id: null }], rowCount: 1 };
      const maxId = Math.max(...done.map((r) => Number(r.id)));
      return { rows: [{ max_id: maxId }], rowCount: 1 };
    }
    if (trimmed.includes("COALESCE(MAX(id), 0) AS max_id")) {
      const maxId = outbox.length ? Math.max(...outbox.map((r) => Number(r.id))) : 0;
      return { rows: [{ max_id: maxId }], rowCount: 1 };
    }

    // Prune synced outbox rows
    if (trimmed.startsWith("DELETE FROM his_db_change_outbox")) {
      const maxId = Number(params[0]);
      const cutoffMs = Number(params[1]);
      let removed = 0;
      for (let i = outbox.length - 1; i >= 0; i--) {
        const r = outbox[i];
        const ts = Number(r.synced_at_ms ?? r.changed_at_ms ?? 0);
        if (["synced", "skipped"].includes(String(r.status)) && Number(r.id) <= maxId && ts < cutoffMs) {
          outbox.splice(i, 1);
          removed += 1;
        }
      }
      return { rows: [], rowCount: removed };
    }

    // Checkpoint load / save
    if (trimmed.startsWith("SELECT * FROM his_db_sync_checkpoints")) {
      const key = String(params[0]);
      const found = checkpoints.find((c) => c.checkpoint_key === key);
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
    }
    if (trimmed.startsWith("INSERT INTO his_db_sync_checkpoints")) {
      const row: Row = {
        checkpoint_key: params[0],
        direction: params[1],
        last_outbox_id: Number(params[2]),
        last_run_date_vn: params[3],
        last_success_at_ms: params[4],
        last_attempt_at_ms: params[5],
        last_status: params[6],
        last_error: params[7],
        total_synced_rows: Number(params[8]),
        meta_json: parseJson(params[9]),
        updated_at_ms: Number(params[10]),
      };
      const idx = checkpoints.findIndex((c) => c.checkpoint_key === row.checkpoint_key);
      if (idx >= 0) checkpoints[idx] = row;
      else checkpoints.push(row);
      return { rows: [], rowCount: 1 };
    }

    // History log insert
    if (trimmed.startsWith("INSERT INTO his_db_sync_history")) {
      history.push({
        id: params[0],
        direction: params[1],
        started_at_ms: params[2],
        finished_at_ms: params[3],
        duration_ms: params[4],
        actor_id: params[5],
        actor_name: params[6],
        status: params[7],
        summary_json: parseJson(params[11]),
        error_message: params[13],
      });
      return { rows: [], rowCount: 1 };
    }

    // Projection rebuild reads (his_entities, his_report_services, his_report_cells)
    if (trimmed.startsWith("SELECT data, sort_order FROM his_entities") || trimmed.includes("FROM his_entities WHERE entity_type = $1")) {
      const et = String(params[0]);
      const rows = (tables.get("his_entities") || []).filter(
        (r) => r.entity_type === et && !r.deleted_at_ms
      );
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }
    if (trimmed.includes("FROM his_report_services") && trimmed.includes("archive_key = $1")) {
      const ak = String(params[0]);
      const rows = (tables.get("his_report_services") || []).filter((r) => r.archive_key === ak);
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }
    if (trimmed.includes("FROM his_report_cells") && trimmed.includes("archive_key = $1")) {
      const ak = String(params[0]);
      const rows = (tables.get("his_report_cells") || []).filter((r) => r.archive_key === ak);
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }

    // Generic INSERT INTO <table> (...) VALUES (...) ON CONFLICT (...)
    const insMatch = trimmed.match(/^INSERT INTO\s+(\w+)\s*\(([^)]+)\)/i);
    if (insMatch) {
      const table = insMatch[1];
      if (options?.failTable === table && !failOnceUsed) {
        failOnceUsed = true;
        throw new Error(`Injected write failure on ${table}`);
      }
      const cols = insMatch[2].split(",").map((s) => s.trim());
      const pks = getPks(table);
      const arr = getTableArr(table);
      const row: Row = {};
      cols.forEach((c, idx) => {
        row[c] = parseJson(params[idx]);
      });
      const existingIdx = arr.findIndex((r) => pks.every((pk) => String(r[pk]) === String(row[pk])));
      if (existingIdx >= 0) {
        if (trimmed.includes("DO NOTHING")) {
          return { rows: [], rowCount: 0 };
        }
        arr[existingIdx] = { ...arr[existingIdx], ...row };
        return { rows: [], rowCount: 1 };
      }
      arr.push(row);
      return { rows: [], rowCount: 1 };
    }

    // Generic SELECT by PK
    const selPkMatch = trimmed.match(/^SELECT\s+.+\s+FROM\s+(\w+)\s+WHERE\s+(.+?)\s+LIMIT 1$/i);
    if (selPkMatch) {
      const table = selPkMatch[1];
      const conds = selPkMatch[2].split(/\s+AND\s+/i).map((c) => c.split("=")[0].trim());
      const arr = getTableArr(table);
      const found = arr.find((r) => conds.every((c, idx) => String(r[c]) === String(params[idx])));
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
    }

    // Generic DELETE by PK
    const delPkMatch = trimmed.match(/^DELETE FROM\s+(\w+)\s+WHERE\s+(.+)$/i);
    if (delPkMatch) {
      const table = delPkMatch[1];
      const conds = delPkMatch[2].split(/\s+AND\s+/i).map((c) => c.split("=")[0].trim());
      const arr = getTableArr(table);
      let removed = 0;
      for (let i = arr.length - 1; i >= 0; i--) {
        if (conds.every((c, idx) => String(arr[i][c]) === String(params[idx]))) {
          arr.splice(i, 1);
          removed += 1;
        }
      }
      return { rows: [], rowCount: removed };
    }

    // Generic SELECT baseline scan
    const selAllMatch = trimmed.match(/^SELECT\s+.+\s+FROM\s+(\w+)\s+ORDER BY/i);
    if (selAllMatch) {
      const table = selAllMatch[1];
      const arr = getTableArr(table);
      return { rows: arr.map((r) => ({ ...r })), rowCount: arr.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const pool = {
    query: (sql: string, params?: unknown[]) => execute(sql, params),
    connect: async () => ({
      query: (sql: string, params?: unknown[]) => execute(sql, params),
      release: () => {},
    }),
  } as unknown as Pool;

  return { pool, tables, outbox, checkpoints, history };
}

test("Vietnam timezone 01:00 scheduler handles due check, no duplicate same-day run, and next run", () => {
  const cfg = getDefaultIncrementalConfig(); // 01:00 Asia/Ho_Chi_Minh
  // 2026-12-30 00:59 VN -> not due yet
  const before = vnDateTimeToEpochMs(2026, 12, 30, 0, 59, 0);
  assert.equal(getVietnamClockParts(before).hour, 0);
  assert.equal(isScheduledSyncDue(cfg, null, before), false);
  const nextBefore = computeNextScheduledRunAtMs(cfg, null, before);
  assert.equal(nextBefore, vnDateTimeToEpochMs(2026, 12, 30, 1, 0, 0));

  // 2026-12-30 01:00 VN -> due now
  const exact = vnDateTimeToEpochMs(2026, 12, 30, 1, 0, 0);
  assert.equal(isScheduledSyncDue(cfg, null, exact), true);
  // Already ran today -> not due again, next run is 2026-12-31 01:00 VN
  assert.equal(isScheduledSyncDue(cfg, "2026-12-30", exact), false);
  assert.equal(
    computeNextScheduledRunAtMs(cfg, "2026-12-30", exact),
    vnDateTimeToEpochMs(2026, 12, 31, 1, 0, 0)
  );
  // Cold-start catch-up at 03:20 VN when today hasn't run -> due immediately
  const late = vnDateTimeToEpochMs(2026, 12, 30, 3, 20, 0);
  assert.equal(isScheduledSyncDue(cfg, "2026-12-29", late), true);
  assert.equal(computeNextScheduledRunAtMs(cfg, "2026-12-29", late), late);
});

test("coalesceOutboxEvents collapses I/U/D sequences per PK to latest operation", () => {
  const coalesced = coalesceOutboxEvents([
    { id: 1, event_key: "e1", table_name: "his_attendance_records", op: "I", pk_json: { id: "a1" }, pk_key: "his_attendance_records::a1", changed_at_ms: 1, status: "pending", attempts: 0 },
    { id: 2, event_key: "e2", table_name: "his_attendance_records", op: "U", pk_json: { id: "a1" }, pk_key: "his_attendance_records::a1", changed_at_ms: 2, status: "pending", attempts: 0 },
    { id: 3, event_key: "e3", table_name: "his_attendance_records", op: "D", pk_json: { id: "a2" }, pk_key: "his_attendance_records::a2", changed_at_ms: 3, status: "pending", attempts: 0 },
    { id: 4, event_key: "e4", table_name: "his_attendance_records", op: "I", pk_json: { id: "a2" }, pk_key: "his_attendance_records::a2", changed_at_ms: 4, status: "pending", attempts: 0 },
    { id: 5, event_key: "e5", table_name: "his_attendance_records", op: "I", pk_json: { id: "a3" }, pk_key: "his_attendance_records::a3", changed_at_ms: 5, status: "pending", attempts: 0 },
    { id: 6, event_key: "e6", table_name: "his_attendance_records", op: "D", pk_json: { id: "a3" }, pk_key: "his_attendance_records::a3", changed_at_ms: 6, status: "pending", attempts: 0 },
  ]);
  assert.equal(coalesced.length, 3);
  const byPk = new Map(coalesced.map((c) => [c.pkKey, c]));
  assert.equal(byPk.get("his_attendance_records::a1")?.latestOp, "U");
  assert.deepEqual(byPk.get("his_attendance_records::a1")?.eventIds, [1, 2]);
  assert.equal(byPk.get("his_attendance_records::a2")?.latestOp, "I");
  assert.equal(byPk.get("his_attendance_records::a3")?.latestOp, "D");
});

test("incremental sync replicates INSERT, UPDATE, and hard DELETE while skipping protected app_meta keys and keeping Neon untouched", async () => {
  const neon = makeIncrementalTestPool({
    tables: {
      his_attendance_records: [
        { id: "rec_1", year: 2026, month: 12, user_id: "u1", day_of_month: 30, symbol_code: "P", updated_at_ms: 100 },
      ],
      his_attendance_audit_logs: [
        { id: "log_1", created_at: "2026-12-30", created_at_ms: 100, actor_id: "u1", actor_name: "A", action_type: "edit" },
      ],
      app_meta: [
        { meta_key: "session_secret", meta_value: "neon-secret" },
        { meta_key: "telegram_poll_lease_1", meta_value: "lease" },
        { meta_key: "hospital_banner", meta_value: "v2" },
      ],
    },
    outbox: [
      { id: 1, event_key: "k1", table_name: "his_attendance_records", op: "I", pk_json: { id: "rec_1" }, pk_key: "his_attendance_records::rec_1", changed_at_ms: 100, status: "pending", attempts: 0 },
      { id: 2, event_key: "k2", table_name: "his_attendance_records", op: "D", pk_json: { id: "rec_old" }, pk_key: "his_attendance_records::rec_old", changed_at_ms: 101, status: "pending", attempts: 0 },
      { id: 3, event_key: "k3", table_name: "his_attendance_audit_logs", op: "I", pk_json: { id: "log_1" }, pk_key: "his_attendance_audit_logs::log_1", changed_at_ms: 102, status: "pending", attempts: 0 },
      { id: 4, event_key: "k4", table_name: "app_meta", op: "U", pk_json: { meta_key: "session_secret" }, pk_key: "app_meta::session_secret", changed_at_ms: 103, status: "pending", attempts: 0 },
      { id: 5, event_key: "k5", table_name: "app_meta", op: "U", pk_json: { meta_key: "telegram_poll_lease_1" }, pk_key: "app_meta::telegram_poll_lease_1", changed_at_ms: 104, status: "pending", attempts: 0 },
      { id: 6, event_key: "k6", table_name: "app_meta", op: "U", pk_json: { meta_key: "hospital_banner" }, pk_key: "app_meta::hospital_banner", changed_at_ms: 105, status: "pending", attempts: 0 },
    ],
    checkpoints: [
      {
        checkpoint_key: INCREMENTAL_CHECKPOINT_KEY,
        direction: "primary_to_fallback",
        last_outbox_id: 0,
        last_run_date_vn: null,
        total_synced_rows: 0,
        meta_json: { ...getDefaultIncrementalConfig(), bootstrapCompleted: true },
        updated_at_ms: 0,
      },
    ],
  });

  const supabase = makeIncrementalTestPool({
    tables: {
      his_attendance_records: [
        { id: "rec_old", year: 2026, month: 12, user_id: "u1", day_of_month: 1, symbol_code: "P", updated_at_ms: 50 },
      ],
      his_attendance_audit_logs: [
        // Already exists on Supabase -> insertOnly must not duplicate
        { id: "log_1", created_at: "2026-12-30", created_at_ms: 100, actor_id: "u1", actor_name: "A", action_type: "edit" },
      ],
      app_meta: [
        { meta_key: "session_secret", meta_value: "supabase-secret" },
        { meta_key: "hospital_banner", meta_value: "v1" },
      ],
    },
  });

  const nowMs = vnDateTimeToEpochMs(2026, 12, 30, 1, 0, 5);
  const res = await runNeonToSupabaseIncrementalSync({
    sourcePool: neon.pool,
    targetPool: supabase.pool,
    triggerMode: "scheduled_cron",
    nowMs,
  });

  assert.equal(res.success, true);
  assert.equal(res.mode, "incremental");
  assert.equal(res.insertedOrUpdated, 2); // rec_1 + hospital_banner
  assert.equal(res.deleted, 1); // rec_old
  assert.equal(res.skippedEvents, 3); // log_1 (insertOnly dup) + session_secret + lease
  assert.equal(res.checkpointAfter, 6);

  // Verify target state
  assert.deepEqual(
    supabase.tables.get("his_attendance_records")?.map((r) => r.id),
    ["rec_1"]
  );
  assert.equal(supabase.tables.get("his_attendance_audit_logs")?.length, 1);
  assert.equal(
    supabase.tables.get("app_meta")?.find((r) => r.meta_key === "session_secret")?.meta_value,
    "supabase-secret"
  );
  assert.equal(
    supabase.tables.get("app_meta")?.find((r) => r.meta_key === "hospital_banner")?.meta_value,
    "v2"
  );

  // Verify source Neon record is preserved & run logged to history on both DBs
  assert.equal(neon.tables.get("his_attendance_records")?.length, 1);
  assert.equal(neon.history.length, 1);
  assert.equal(supabase.history.length, 1);
  assert.equal(neon.checkpoints[0].last_run_date_vn, "2026-12-30");
});

test("stale lease recovery reclaims interrupted processing event and completes safely", async () => {
  const nowMs = vnDateTimeToEpochMs(2026, 12, 30, 1, 5, 0);
  const neon = makeIncrementalTestPool({
    tables: {
      his_attendance_records: [
        { id: "rec_9", year: 2026, month: 12, user_id: "u9", day_of_month: 29, symbol_code: "HT", updated_at_ms: 900 },
      ],
    },
    outbox: [
      {
        id: 10,
        event_key: "k10",
        table_name: "his_attendance_records",
        op: "I",
        pk_json: { id: "rec_9" },
        pk_key: "his_attendance_records::rec_9",
        changed_at_ms: nowMs - 300_000,
        status: "processing",
        attempts: 0,
        lease_owner: "crashed_worker",
        lease_until_ms: nowMs - 60_000, // expired!
      },
    ],
    checkpoints: [
      {
        checkpoint_key: INCREMENTAL_CHECKPOINT_KEY,
        direction: "primary_to_fallback",
        last_outbox_id: 9,
        last_run_date_vn: null,
        total_synced_rows: 0,
        meta_json: { ...getDefaultIncrementalConfig(), bootstrapCompleted: true },
        updated_at_ms: 0,
      },
    ],
  });
  const supabase = makeIncrementalTestPool({});

  const res = await runNeonToSupabaseIncrementalSync({
    sourcePool: neon.pool,
    targetPool: supabase.pool,
    triggerMode: "catch_up",
    nowMs,
  });

  assert.equal(res.success, true);
  assert.equal(res.reclaimedStaleLeases, 1);
  assert.equal(res.checkpointAfter, 10);
  assert.equal(supabase.tables.get("his_attendance_records")?.length, 1);
});

test("failed event uses exponential backoff, blocks checkpoint advance, and transitions to dead_letter", async () => {
  assert.equal(buildExponentialRetryDelayMs(1, 60_000), 60_000);
  assert.equal(buildExponentialRetryDelayMs(2, 60_000), 120_000);
  assert.equal(buildExponentialRetryDelayMs(3, 60_000), 240_000);

  const neon = makeIncrementalTestPool({
    tables: {
      his_attendance_records: [
        { id: "rec_fail", year: 2026, month: 12, user_id: "u1", day_of_month: 2, symbol_code: "P" },
        { id: "rec_ok", year: 2026, month: 12, user_id: "u2", day_of_month: 3, symbol_code: "P" },
      ],
    },
    outbox: [
      { id: 1, event_key: "f1", table_name: "his_attendance_records", op: "I", pk_json: { id: "rec_fail" }, pk_key: "his_attendance_records::rec_fail", changed_at_ms: 100, status: "pending", attempts: 4 },
      { id: 2, event_key: "f2", table_name: "his_attendance_records", op: "I", pk_json: { id: "rec_ok" }, pk_key: "his_attendance_records::rec_ok", changed_at_ms: 101, status: "pending", attempts: 0 },
    ],
    checkpoints: [
      {
        checkpoint_key: INCREMENTAL_CHECKPOINT_KEY,
        direction: "primary_to_fallback",
        last_outbox_id: 0,
        last_run_date_vn: null,
        total_synced_rows: 0,
        meta_json: { ...getDefaultIncrementalConfig(), maxAttempts: 5, bootstrapCompleted: true },
        updated_at_ms: 0,
      },
    ],
  });
  // Fail once on target insert -> event #1 hits attempts=5 -> dead_letter, event #2 succeeds!
  const supabase = makeIncrementalTestPool({}, { failTable: "his_attendance_records" });

  const res = await runNeonToSupabaseIncrementalSync({
    sourcePool: neon.pool,
    targetPool: supabase.pool,
    triggerMode: "admin_manual",
  });

  assert.equal(res.success, false);
  assert.equal(res.deadLetterEvents, 1);
  assert.equal(res.insertedOrUpdated, 1);
  assert.equal(neon.outbox.find((r) => r.id === 1)?.status, "dead_letter");
  assert.equal(neon.outbox.find((r) => r.id === 2)?.status, "synced");

  // Requeue dead letter for retry
  const rq = await requeueFailedOutboxEvents(neon.pool, { includeDeadLetter: true });
  assert.equal(rq.requeuedCount, 1);
  assert.equal(neon.outbox.find((r) => r.id === 1)?.status, "pending");
  assert.equal(neon.outbox.find((r) => r.id === 1)?.attempts, 0);
});

test("advisory lock busy skips run cleanly without modifying target DB", async () => {
  const neon = makeIncrementalTestPool({}, { lockBusy: true });
  const supabase = makeIncrementalTestPool({});

  const res = await runNeonToSupabaseIncrementalSync({
    sourcePool: neon.pool,
    targetPool: supabase.pool,
    triggerMode: "scheduled_cron",
  });
  assert.equal(res.success, false);
  assert.equal(res.skipped, true);
});

test("verifyCronWebhookSecret fails closed when unset and verifies exact secret", () => {
  const unset = verifyCronWebhookSecret("abc", "");
  assert.equal(unset.ok, false);
  if (!unset.ok) assert.equal(unset.status, 503);

  const missing = verifyCronWebhookSecret("", "super-secret-cron-token-123456");
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.status, 401);

  const wrong = verifyCronWebhookSecret("wrong-secret-cron-token-123456", "super-secret-cron-token-123456");
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.equal(wrong.status, 403);

  const valid = verifyCronWebhookSecret("super-secret-cron-token-123456", "super-secret-cron-token-123456");
  assert.equal(valid.ok, true);
});

test("stale lease hitting maxAttempts quarantines event to dead_letter instead of crash-looping", async () => {
  const nowMs = vnDateTimeToEpochMs(2026, 12, 30, 18, 5, 0);
  const neon = makeIncrementalTestPool({
    tables: {
      his_attendance_records: [
        { id: "rec_crash", year: 2026, month: 12, user_id: "u1", day_of_month: 30, symbol_code: "P", updated_at_ms: 900 },
      ],
    },
    outbox: [
      {
        id: 20,
        event_key: "crash20",
        table_name: "his_attendance_records",
        op: "I",
        pk_json: { id: "rec_crash" },
        pk_key: "his_attendance_records::rec_crash",
        changed_at_ms: nowMs - 300_000,
        status: "processing",
        attempts: 4,
        lease_owner: "dead_worker",
        lease_until_ms: nowMs - 60_000,
      },
    ],
    checkpoints: [
      {
        checkpoint_key: INCREMENTAL_CHECKPOINT_KEY,
        direction: "primary_to_fallback",
        last_outbox_id: 19,
        last_run_date_vn: null,
        total_synced_rows: 0,
        meta_json: { ...getDefaultIncrementalConfig(), maxAttempts: 5, bootstrapCompleted: true },
        updated_at_ms: 0,
      },
    ],
  });
  const supabase = makeIncrementalTestPool({});

  const res = await runNeonToSupabaseIncrementalSync({
    sourcePool: neon.pool,
    targetPool: supabase.pool,
    triggerMode: "retry_sweep",
    nowMs,
  });

  assert.equal(res.reclaimedStaleLeases, 1);
  assert.equal(res.deadLetterEvents, 1);
  assert.equal(res.success, false);
  assert.equal(neon.outbox[0].status, "dead_letter");
  assert.equal(neon.outbox[0].attempts, 5);
  assert.equal(supabase.tables.get("his_attendance_records")?.length, 0);
});

test("installOutboxTriggersOnPool with onlyMissing skips existing triggers and avoids nextval burn", async () => {
  const executedSql: string[] = [];
  const pool = {
    async query(sql: string) {
      executedSql.push(sql);
      if (sql.includes("information_schema.tables")) {
        return {
          rows: [
            { table_name: "his_attendance_records" },
            { table_name: "his_ai_user_memory" },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes("FROM pg_trigger")) {
        return {
          rows: [{ tgname: "his_trg_outbox_his_attendance_records" }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;

  const res = await installOutboxTriggersOnPool(pool, { onlyMissing: true });
  assert.equal(res.error, undefined);
  assert.equal(res.installedCount, 2);
  const dropped = executedSql.filter((s) => s.includes("DROP TRIGGER"));
  assert.equal(dropped.length, 1);
  assert.ok(dropped[0].includes("his_ai_user_memory"));
  const fnSql = executedSql.find((s) => s.includes("CREATE OR REPLACE FUNCTION his_capture_outbox_event"));
  assert.ok(fnSql);
  assert.equal(fnSql!.includes("nextval("), false);

  // When all triggers already exist, no CREATE OR REPLACE FUNCTION or DROP/CREATE TRIGGER runs
  const executedSecond: string[] = [];
  const allPresentPool = {
    async query(sql: string) {
      executedSecond.push(sql);
      if (sql.includes("information_schema.tables")) {
        return { rows: [{ table_name: "his_attendance_records" }], rowCount: 1 };
      }
      if (sql.includes("FROM pg_trigger")) {
        return { rows: [{ tgname: "his_trg_outbox_his_attendance_records" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;
  await installOutboxTriggersOnPool(allPresentPool, { onlyMissing: true });
  assert.equal(executedSecond.some((s) => s.includes("DROP TRIGGER")), false);
  assert.equal(executedSecond.some((s) => s.includes("CREATE OR REPLACE FUNCTION")), false);
});

test("projection rebuild error during incremental sync fails visibly instead of returning success", async () => {
  const nowMs = vnDateTimeToEpochMs(2026, 12, 30, 18, 0, 0);
  const neon = makeIncrementalTestPool({
    tables: {
      his_entities: [
        {
          entity_type: "patients",
          entity_id: "p1",
          sort_order: 1,
          data: { id: "p1", name: "Nguyen Van A" },
          version: 1,
          updated_by_id: "u1",
          updated_by_name: "Admin",
          updated_at_ms: 1000,
          deleted_at_ms: null,
        },
      ],
    },
    outbox: [
      {
        id: 1,
        event_key: "e1",
        table_name: "his_entities",
        op: "I",
        pk_json: { entity_type: "patients", entity_id: "p1" },
        pk_key: "his_entities::patients::p1",
        changed_at_ms: 1000,
        status: "pending",
        attempts: 0,
      },
    ],
    checkpoints: [
      {
        checkpoint_key: INCREMENTAL_CHECKPOINT_KEY,
        direction: "primary_to_fallback",
        last_outbox_id: 0,
        last_run_date_vn: null,
        total_synced_rows: 0,
        meta_json: { ...getDefaultIncrementalConfig(), bootstrapCompleted: true },
        updated_at_ms: 0,
      },
    ],
  });

  const baseSupabase = makeIncrementalTestPool({});
  const origConnect = baseSupabase.pool.connect.bind(baseSupabase.pool);
  const failingSupabase = {
    query: baseSupabase.pool.query.bind(baseSupabase.pool),
    async connect() {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      return {
        release: () => client.release(),
        async query(sql: string, params?: unknown[]) {
          if (sql.includes("FROM his_entities") && sql.includes("WHERE entity_type")) {
            throw new Error("Simulated projection rebuild failure");
          }
          return origQuery(sql, params);
        },
      };
    },
  } as unknown as Pool;

  const res = await runNeonToSupabaseIncrementalSync({
    sourcePool: neon.pool,
    targetPool: failingSupabase,
    triggerMode: "admin_manual",
    nowMs,
  });

  assert.equal(res.success, false);
  assert.ok(res.error?.includes("projection"));
});
