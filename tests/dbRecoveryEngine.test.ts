import test from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import {
  countOpenConflicts,
  listSyncConflicts,
  resolveSyncConflict,
  runSupabaseToNeonRecovery,
} from "../server/dbRecoveryEngine";
import { SYNC_TABLE_SPECS } from "../server/dbFailoverManager";
import type { DbHealthProbeResult } from "../server/dbFailoverEngine";

type Row = Record<string, unknown>;

function makeHealthyProbe(role: "primary" | "fallback"): DbHealthProbeResult {
  return {
    role,
    category: "healthy",
    reachable: true,
    canRead: true,
    canWrite: true,
    latencyMs: 5,
    checkedAtMs: Date.now(),
    errorCode: null,
    summaryVi: "OK",
  };
}

function makeRecoveryTestPool(initial: {
  tables?: Record<string, Row[]>;
  outbox?: Row[];
  conflicts?: Row[];
  checkpoints?: Row[];
  history?: Row[];
}) {
  const tables = new Map<string, Row[]>();
  for (const spec of SYNC_TABLE_SPECS) {
    tables.set(spec.table, (initial.tables?.[spec.table] || []).map((r) => ({ ...r })));
  }
  const outbox: Row[] = (initial.outbox || []).map((r) => ({ ...r }));
  const conflicts: Row[] = (initial.conflicts || []).map((r) => ({ ...r }));
  const checkpoints: Row[] = (initial.checkpoints || []).map((r) => ({ ...r }));
  const history: Row[] = (initial.history || []).map((r) => ({ ...r }));

  const colMap = new Map<string, string[]>();
  for (const spec of SYNC_TABLE_SPECS) colMap.set(spec.table, [...spec.columns]);

  const parseJson = (v: unknown) => {
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
  const getArr = (t: string): Row[] => {
    if (!tables.has(t)) tables.set(t, []);
    return tables.get(t)!;
  };
  const getPks = (t: string): string[] => {
    const spec = SYNC_TABLE_SPECS.find((s) => s.table === t);
    return spec ? [...spec.primaryKeys] : ["id"];
  };

  const execute = async (sql: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number }> => {
    const trimmed = sql.trim();

    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(trimmed) || trimmed.startsWith("SET LOCAL")) {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }], rowCount: 1 };
    if (trimmed.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }], rowCount: 1 };
    if (trimmed.startsWith("CREATE TABLE") || trimmed.startsWith("CREATE INDEX") || trimmed.startsWith("CREATE UNIQUE INDEX")) {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.includes("information_schema.columns")) {
      const t = String(params[0] || "");
      const cols = colMap.get(t) || [];
      return { rows: cols.map((column_name) => ({ column_name })), rowCount: cols.length };
    }

    // Outbox reads/updates
    if (trimmed.includes("FROM his_db_change_outbox") && trimmed.includes("WHERE status IN")) {
      const rows = outbox
        .filter((r) => ["pending", "processing", "failed"].includes(String(r.status)))
        .sort((a, b) => Number(a.id) - Number(b.id));
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }
    if (trimmed.includes("COALESCE(MAX(id), 0) AS max_id")) {
      const maxId = outbox.length ? Math.max(...outbox.map((r) => Number(r.id))) : 0;
      return { rows: [{ max_id: maxId }], rowCount: 1 };
    }
    if (trimmed.startsWith("UPDATE his_db_change_outbox") && trimmed.includes("synced_at_ms")) {
      if (trimmed.includes("table_name = $2 AND pk_key = $3")) {
        const syncedAt = params[0];
        const tn = String(params[1]);
        const pkKey = String(params[2]);
        let cnt = 0;
        for (const r of outbox) {
          if (r.table_name === tn && r.pk_key === pkKey && ["pending", "processing", "failed"].includes(String(r.status))) {
            r.status = "synced";
            r.synced_at_ms = syncedAt;
            cnt += 1;
          }
        }
        return { rows: [], rowCount: cnt };
      }
      const status = trimmed.includes("SET status = 'skipped'") ? "skipped" : "synced";
      const syncedAt = params[0];
      const ids = (params[1] as number[]).map(Number);
      let cnt = 0;
      for (const r of outbox) {
        if (ids.includes(Number(r.id))) {
          r.status = status;
          r.synced_at_ms = syncedAt;
          cnt += 1;
        }
      }
      return { rows: [], rowCount: cnt };
    }

    // Conflicts & dead-letter counts
    if (trimmed.startsWith("SELECT COUNT(*)::bigint AS cnt FROM his_db_sync_conflicts")) {
      const cnt = conflicts.filter((c) => c.status === "open").length;
      return { rows: [{ cnt }], rowCount: 1 };
    }
    if (trimmed.includes("FROM his_db_change_outbox WHERE status = 'dead_letter'")) {
      const cnt = outbox.filter((r) => r.status === "dead_letter").length;
      return { rows: [{ cnt }], rowCount: 1 };
    }
    if (trimmed.startsWith("SELECT id FROM his_db_sync_conflicts")) {
      const found = conflicts.find(
        (c) => c.table_name === params[0] && c.pk_key === params[1] && c.status === "open"
      );
      return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
    }
    if (trimmed.startsWith("UPDATE his_db_sync_conflicts") && trimmed.includes("SET status = $1")) {
      const found = conflicts.find((c) => c.id === params[5]);
      if (found) {
        found.status = params[0];
        found.resolution_note = params[1];
        found.resolved_by_id = params[2];
        found.resolved_by_name = params[3];
        found.resolved_at_ms = params[4];
      }
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    if (trimmed.startsWith("UPDATE his_db_sync_conflicts")) {
      const found = conflicts.find((c) => c.id === params[5]);
      if (found) {
        found.run_id = params[0];
        found.conflict_type = params[1];
        found.source_op = params[2];
        found.source_row_json = parseJson(params[3]);
        found.target_row_json = parseJson(params[4]);
      }
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    if (trimmed.startsWith("INSERT INTO his_db_sync_conflicts")) {
      conflicts.push({
        id: params[0],
        run_id: params[1],
        table_name: params[2],
        pk_key: params[3],
        pk_json: parseJson(params[4]),
        conflict_type: params[5],
        source_op: params[6],
        source_row_json: parseJson(params[7]),
        target_row_json: parseJson(params[8]),
        status: "open",
        created_at_ms: Number(params[9]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith("SELECT * FROM his_db_sync_conflicts")) {
      if (trimmed.includes("WHERE id = $1")) {
        const f = conflicts.find((c) => c.id === params[0]);
        return { rows: f ? [{ ...f }] : [], rowCount: f ? 1 : 0 };
      }
      const list = trimmed.includes("WHERE status = $1")
        ? conflicts.filter((c) => c.status === params[0])
        : [...conflicts];
      return { rows: list.map((c) => ({ ...c })), rowCount: list.length };
    }

    // Checkpoints & history
    if (trimmed.startsWith("INSERT INTO his_db_sync_checkpoints")) {
      checkpoints.push({
        checkpoint_key: params[0],
        last_outbox_id: Number(params[1]),
        last_success_at_ms: Number(params[2]),
        total_synced_rows: Number(params[3]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith("INSERT INTO his_db_sync_history")) {
      history.push({ id: params[0], status: params[7], summary: parseJson(params[11]), verification: parseJson(params[15]) });
      return { rows: [], rowCount: 1 };
    }

    // Logical FK checks
    if (trimmed.includes("LEFT JOIN his_attendance_leave_requests")) {
      const leaveIds = new Set(getArr("his_attendance_leave_requests").map((r) => String(r.id)));
      const orphans = getArr("his_attendance_records").filter(
        (r) => r.linked_leave_request_id && !leaveIds.has(String(r.linked_leave_request_id))
      ).length;
      return { rows: [{ cnt: orphans }], rowCount: 1 };
    }
    if (trimmed.includes("LEFT JOIN his_report_services")) {
      const svcKeys = new Set(getArr("his_report_services").map((r) => `${r.archive_key}::${r.service_id}`));
      const orphans = getArr("his_report_cells").filter(
        (r) => !svcKeys.has(`${r.archive_key}::${r.service_id}`)
      ).length;
      return { rows: [{ cnt: orphans }], rowCount: 1 };
    }
    if (trimmed.includes("LEFT JOIN his_attendance_symbols")) {
      const codes = new Set(getArr("his_attendance_symbols").map((r) => String(r.code)));
      const orphans = getArr("his_attendance_records").filter(
        (r) => r.symbol_code && !codes.has(String(r.symbol_code))
      ).length;
      return { rows: [{ cnt: orphans }], rowCount: 1 };
    }

    // Row count query
    const cntMatch = trimmed.match(/^SELECT COUNT\(\*\)::bigint AS cnt FROM (\w+)$/i);
    if (cntMatch) {
      return { rows: [{ cnt: getArr(cntMatch[1]).length }], rowCount: 1 };
    }

    // Generic INSERT
    const insMatch = trimmed.match(/^INSERT INTO\s+(\w+)\s*\(([^)]+)\)/i);
    if (insMatch) {
      const table = insMatch[1];
      const cols = insMatch[2].split(",").map((s) => s.trim());
      const pks = getPks(table);
      const arr = getArr(table);
      const row: Row = {};
      cols.forEach((c, idx) => { row[c] = parseJson(params[idx]); });
      const idx = arr.findIndex((r) => pks.every((pk) => String(r[pk]) === String(row[pk])));
      if (idx >= 0) {
        if (trimmed.includes("DO NOTHING")) return { rows: [], rowCount: 0 };
        arr[idx] = { ...arr[idx], ...row };
      } else {
        arr.push(row);
      }
      return { rows: [], rowCount: 1 };
    }

    // Generic SELECT by PK
    const selPk = trimmed.match(/^SELECT\s+.+\s+FROM\s+(\w+)\s+WHERE\s+(.+?)\s+LIMIT 1$/i);
    if (selPk) {
      const table = selPk[1];
      const conds = selPk[2].split(/\s+AND\s+/i).map((c) => c.split("=")[0].trim());
      const found = getArr(table).find((r) => conds.every((c, i) => String(r[c]) === String(params[i])));
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
    }

    // Generic DELETE by PK
    const delPk = trimmed.match(/^DELETE FROM\s+(\w+)\s+WHERE\s+(.+)$/i);
    if (delPk) {
      const table = delPk[1];
      const conds = delPk[2].split(/\s+AND\s+/i).map((c) => c.split("=")[0].trim());
      const arr = getArr(table);
      let removed = 0;
      for (let i = arr.length - 1; i >= 0; i--) {
        if (conds.every((c, idx) => String(arr[i][c]) === String(params[idx]))) {
          arr.splice(i, 1);
          removed += 1;
        }
      }
      return { rows: [], rowCount: removed };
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

  return { pool, tables, outbox, conflicts, checkpoints, history };
}

test("clean recovery replays INSERT, UPDATE, and hard DELETE to Neon, reconciles 100%, verifies FK, and switches back", async () => {
  const failoverAt = 1_000;
  const supabase = makeRecoveryTestPool({
    tables: {
      his_attendance_leave_requests: [{ id: "lr_1", user_id: "u1", status: "approved", updated_at_ms: 2_000 }],
      his_attendance_records: [
        { id: "r_new", year: 2026, month: 12, user_id: "u1", day_of_month: 30, symbol_code: "P", linked_leave_request_id: "lr_1", updated_at_ms: 2_000 },
        { id: "r_upd", year: 2026, month: 12, user_id: "u2", day_of_month: 30, symbol_code: "HT", updated_at_ms: 2_100 },
      ],
    },
    outbox: [
      { id: 1, event_key: "e1", table_name: "his_attendance_leave_requests", op: "I", pk_json: { id: "lr_1" }, pk_key: "his_attendance_leave_requests::lr_1", changed_at_ms: 2_000, status: "pending", attempts: 0 },
      { id: 2, event_key: "e2", table_name: "his_attendance_records", op: "I", pk_json: { id: "r_new" }, pk_key: "his_attendance_records::r_new", changed_at_ms: 2_000, status: "pending", attempts: 0 },
      { id: 3, event_key: "e3", table_name: "his_attendance_records", op: "U", pk_json: { id: "r_upd" }, pk_key: "his_attendance_records::r_upd", changed_at_ms: 2_100, status: "pending", attempts: 0 },
      { id: 4, event_key: "e4", table_name: "his_attendance_records", op: "D", pk_json: { id: "r_del" }, pk_key: "his_attendance_records::r_del", changed_at_ms: 2_200, status: "pending", attempts: 0 },
    ],
  });
  const neon = makeRecoveryTestPool({
    tables: {
      his_attendance_records: [
        { id: "r_upd", year: 2026, month: 12, user_id: "u2", day_of_month: 30, symbol_code: "P", updated_at_ms: 500 },
        { id: "r_del", year: 2026, month: 12, user_id: "u3", day_of_month: 30, symbol_code: "P", updated_at_ms: 500 },
      ],
    },
  });

  const res = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: failoverAt,
    conflictPolicy: "auto_when_clean",
    skipSnapshot: true,
    customProbe: async (_p, role) => makeHealthyProbe(role),
  });

  assert.equal(res.success, true);
  assert.equal(res.switchedBackToPrimary, true);
  assert.equal(res.outboxCleared, true);
  assert.equal(res.checkpointPreserved, false);
  assert.equal(res.upserted, 3);
  assert.equal(res.deleted, 1);
  assert.equal(neon.tables.get("his_attendance_records")?.length, 2);
  assert.equal(neon.tables.get("his_attendance_records")?.find((r) => r.id === "r_upd")?.symbol_code, "HT");
  assert.equal(neon.tables.get("his_attendance_records")?.find((r) => r.id === "r_del"), undefined);
  assert.equal(supabase.outbox.every((r) => r.status === "synced"), true);
  assert.equal(supabase.checkpoints.length, 1);
  assert.equal(neon.history.length, 1);
});

test("conflict detection blocks overwrite, keeps Supabase active, preserves outbox/checkpoint, and succeeds after Admin resolves", async () => {
  const failoverAt = 1_000;
  const supabase = makeRecoveryTestPool({
    tables: {
      his_attendance_records: [
        { id: "r_cf", year: 2026, month: 12, user_id: "u1", day_of_month: 5, symbol_code: "HT", updated_at_ms: 2_000 },
      ],
      his_report_cells: [
        { archive_key: "2026_m12", service_id: "s1", day: 1, bh: { count: 1 }, nd: { count: 0 }, is_manual: false, updated_at_ms: 2_000 },
      ],
      his_report_services: [
        { archive_key: "2026_m12", service_id: "s1", name: "XQ", updated_at_ms: 500 },
      ],
    },
    outbox: [
      { id: 1, event_key: "c1", table_name: "his_attendance_records", op: "U", pk_json: { id: "r_cf" }, pk_key: "his_attendance_records::r_cf", changed_at_ms: 2_000, status: "pending", attempts: 0 },
      { id: 2, event_key: "c2", table_name: "his_report_cells", op: "U", pk_json: { archive_key: "2026_m12", service_id: "s1", day: 1 }, pk_key: "his_report_cells::2026_m12::s1::1", changed_at_ms: 2_000, status: "pending", attempts: 0 },
    ],
  });
  const neon = makeRecoveryTestPool({
    tables: {
      his_attendance_records: [
        // Modified AFTER failoverAt -> concurrent_update conflict!
        { id: "r_cf", year: 2026, month: 12, user_id: "u1", day_of_month: 5, symbol_code: "OM", updated_at_ms: 2_500 },
      ],
      his_report_cells: [
        // Manually locked cell -> manual_cell_protected conflict!
        { archive_key: "2026_m12", service_id: "s1", day: 1, bh: { count: 99 }, nd: { count: 0 }, is_manual: true, updated_at_ms: 500 },
      ],
      his_report_services: [
        { archive_key: "2026_m12", service_id: "s1", name: "XQ", updated_at_ms: 500 },
      ],
    },
  });

  const r1 = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: failoverAt,
    conflictPolicy: "auto_when_clean",
    skipSnapshot: true,
    customProbe: async (_p, role) => makeHealthyProbe(role),
  });

  assert.equal(r1.success, false);
  assert.equal(r1.switchedBackToPrimary, false);
  assert.equal(r1.openConflictsCount, 2);
  assert.equal(r1.checkpointPreserved, true);
  assert.equal(r1.outboxCleared, false);
  // Neon values were NOT overwritten!
  assert.equal(neon.tables.get("his_attendance_records")?.find((r) => r.id === "r_cf")?.symbol_code, "OM");
  assert.equal(neon.tables.get("his_report_cells")?.[0]?.is_manual, true);
  // Outbox events remain pending until conflict resolution!
  assert.equal(supabase.outbox.every((r) => r.status === "pending"), true);

  const openList = await listSyncConflicts(supabase.pool, { status: "open" });
  const cUpdate = openList.find((c) => c.conflictType === "concurrent_update")!;
  const cManual = openList.find((c) => c.conflictType === "manual_cell_protected")!;
  assert.ok(cUpdate && cManual);

  // Admin resolves concurrent_update with 'source' (Supabase wins), keeps manual cell ('target')
  await resolveSyncConflict(supabase.pool, neon.pool, cUpdate.id, "source", { id: "ADM", name: "Admin" });
  await resolveSyncConflict(supabase.pool, neon.pool, cManual.id, "target", { id: "ADM", name: "Admin" });
  assert.equal(await countOpenConflicts(supabase.pool), 0);
  assert.equal(neon.tables.get("his_attendance_records")?.find((r) => r.id === "r_cf")?.symbol_code, "HT");
  assert.equal(neon.tables.get("his_report_cells")?.[0]?.is_manual, true);

  // Retry recovery -> succeeds & switches back cleanly!
  const r2 = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: failoverAt,
    conflictPolicy: "auto_when_clean",
    skipSnapshot: true,
    customProbe: async (_p, role) => makeHealthyProbe(role),
  });
  assert.equal(r2.success, true);
  assert.equal(r2.switchedBackToPrimary, true);
});

test("logical FK orphan check blocks failback and preserves Supabase outbox/checkpoint", async () => {
  const supabase = makeRecoveryTestPool({
    tables: {
      his_attendance_records: [
        { id: "r_orphan", year: 2026, month: 12, user_id: "u1", day_of_month: 1, symbol_code: "P", linked_leave_request_id: "missing_lr", updated_at_ms: 2_000 },
      ],
    },
    outbox: [
      { id: 1, event_key: "o1", table_name: "his_attendance_records", op: "I", pk_json: { id: "r_orphan" }, pk_key: "his_attendance_records::r_orphan", changed_at_ms: 2_000, status: "pending", attempts: 0 },
    ],
  });
  const neon = makeRecoveryTestPool({});

  const res = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: 1_000,
    conflictPolicy: "auto_when_clean",
    skipSnapshot: true,
    customProbe: async (_p, role) => makeHealthyProbe(role),
  });

  assert.equal(res.success, false);
  assert.equal(res.switchedBackToPrimary, false);
  assert.equal(res.checkpointPreserved, true);
  assert.equal(res.outboxCleared, false);
  assert.equal(supabase.outbox[0].status, "pending");
  assert.equal(res.integrityChecks.some((c) => c.name.includes("đơn nghỉ phép") && !c.ok), true);
});

test("always_confirm policy verifies 100% without auto-switching or clearing outbox", async () => {
  const supabase = makeRecoveryTestPool({
    tables: {
      his_attendance_records: [
        { id: "r_ok", year: 2026, month: 12, user_id: "u1", day_of_month: 9, symbol_code: "P", updated_at_ms: 2_000 },
      ],
    },
    outbox: [
      { id: 1, event_key: "a1", table_name: "his_attendance_records", op: "I", pk_json: { id: "r_ok" }, pk_key: "his_attendance_records::r_ok", changed_at_ms: 2_000, status: "pending", attempts: 0 },
    ],
  });
  const neon = makeRecoveryTestPool({});

  const res = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: 1_000,
    conflictPolicy: "always_confirm",
    skipSnapshot: true,
    customProbe: async (_p, role) => makeHealthyProbe(role),
  });

  assert.equal(res.success, true);
  assert.equal(res.switchedBackToPrimary, false);
  assert.equal(res.awaitingAdminConfirm, true);
  assert.equal(res.checkpointPreserved, true);
  assert.equal(res.outboxCleared, false);
});

test("Neon failing probe during recovery keeps Supabase active and schedules retry", async () => {
  const supabase = makeRecoveryTestPool({
    outbox: [
      { id: 1, event_key: "p1", table_name: "his_attendance_records", op: "I", pk_json: { id: "x" }, pk_key: "his_attendance_records::x", changed_at_ms: 2_000, status: "pending", attempts: 0 },
    ],
  });
  const neon = makeRecoveryTestPool({});

  const res = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: 1_000,
    conflictPolicy: "auto_when_clean",
    skipSnapshot: true,
    customProbe: async (_p, role) => ({
      role,
      category: "write_failure",
      reachable: true,
      canRead: true,
      canWrite: false,
      latencyMs: 10,
      checkedAtMs: Date.now(),
      errorCode: "25006",
      summaryVi: "Neon read-only",
    }),
  });

  assert.equal(res.success, false);
  assert.equal(res.switchedBackToPrimary, false);
  assert.equal(res.phaseReached, "probe_neon");
  assert.equal(res.checkpointPreserved, true);
  assert.equal(res.outboxCleared, false);
  assert.ok(res.nextRetryAtMs && res.nextRetryAtMs > res.finishedAtMs);
  assert.equal(supabase.outbox[0].status, "pending");
});

test("dead_letter events on Supabase outbox block failback and preserve checkpoint", async () => {
  const supabase = makeRecoveryTestPool({
    tables: {
      his_attendance_records: [
        { id: "r_ok", year: 2026, month: 12, user_id: "u1", day_of_month: 1, symbol_code: "P", updated_at_ms: 2_000 },
      ],
    },
    outbox: [
      { id: 1, event_key: "ok1", table_name: "his_attendance_records", op: "I", pk_json: { id: "r_ok" }, pk_key: "his_attendance_records::r_ok", changed_at_ms: 2_000, status: "pending", attempts: 0 },
      { id: 2, event_key: "dl2", table_name: "his_attendance_records", op: "I", pk_json: { id: "r_lost" }, pk_key: "his_attendance_records::r_lost", changed_at_ms: 2_100, status: "dead_letter", attempts: 5 },
    ],
  });
  const neon = makeRecoveryTestPool({});

  const res = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: 1_000,
    conflictPolicy: "auto_when_clean",
    skipSnapshot: true,
    customProbe: async (_p, role) => makeHealthyProbe(role),
  });

  assert.equal(res.success, false);
  assert.equal(res.switchedBackToPrimary, false);
  assert.equal(res.deadLetterOutboxCount, 1);
  assert.equal(res.checkpointPreserved, true);
  assert.equal(res.outboxCleared, false);
  assert.ok(res.error?.includes("dead-letter"));
});

test("insertOnly table with extra historical rows on Neon does not trap recovery in BACKUP_SUPABASE", async () => {
  const supabase = makeRecoveryTestPool({
    tables: {
      his_attendance_audit_logs: [
        { id: "log_new", created_at: "2026-12-30", created_at_ms: 2_000, actor_id: "u1", actor_name: "A", action_type: "edit" },
      ],
    },
    outbox: [
      { id: 1, event_key: "l1", table_name: "his_attendance_audit_logs", op: "I", pk_json: { id: "log_new" }, pk_key: "his_attendance_audit_logs::log_new", changed_at_ms: 2_000, status: "pending", attempts: 0 },
    ],
  });
  const neon = makeRecoveryTestPool({
    tables: {
      his_attendance_audit_logs: [
        { id: "log_old_neon_only", created_at: "2026-12-01", created_at_ms: 500, actor_id: "u0", actor_name: "Old", action_type: "init" },
      ],
    },
  });

  const res = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: 1_000,
    conflictPolicy: "auto_when_clean",
    skipSnapshot: true,
    customProbe: async (_p, role) => makeHealthyProbe(role),
  });

  assert.equal(res.success, true);
  assert.equal(res.switchedBackToPrimary, true);
  assert.equal(res.reconciliation[0].table, "his_attendance_audit_logs");
  assert.equal(res.reconciliation[0].ok, true);
  assert.equal(res.reconciliation[0].insertOnly, true);
});

test("mutable table row-count drift flags canOverrideDrift and succeeds only with explicit Admin override", async () => {
  const supabase = makeRecoveryTestPool({
    tables: {
      his_attendance_records: [
        { id: "r_new", year: 2026, month: 12, user_id: "u1", day_of_month: 5, symbol_code: "P", updated_at_ms: 2_000 },
      ],
    },
    outbox: [
      { id: 1, event_key: "m1", table_name: "his_attendance_records", op: "I", pk_json: { id: "r_new" }, pk_key: "his_attendance_records::r_new", changed_at_ms: 2_000, status: "pending", attempts: 0 },
    ],
  });
  const neon = makeRecoveryTestPool({
    tables: {
      his_attendance_records: [
        { id: "r_old_extra", year: 2026, month: 11, user_id: "u2", day_of_month: 1, symbol_code: "X", updated_at_ms: 500 },
      ],
    },
  });

  const blocked = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: 1_000,
    conflictPolicy: "auto_when_clean",
    skipSnapshot: true,
    customProbe: async (_p, role) => makeHealthyProbe(role),
  });
  assert.equal(blocked.success, false);
  assert.equal(blocked.switchedBackToPrimary, false);
  assert.equal(blocked.canOverrideDrift, true);

  const overridden = await runSupabaseToNeonRecovery({
    fallbackPool: supabase.pool,
    primaryPool: neon.pool,
    failoverStartedAtMs: 1_000,
    conflictPolicy: "auto_when_clean",
    allowRowCountDriftOverride: true,
    skipSnapshot: true,
    customProbe: async (_p, role) => makeHealthyProbe(role),
  });
  assert.equal(overridden.success, true);
  assert.equal(overridden.switchedBackToPrimary, true);
  assert.equal(overridden.reconciliation[0].ok, true);
});
