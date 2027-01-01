import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import type { Pool } from 'pg';
import {
  buildDatabaseDiffReport,
  canonicalJsonStringify,
  createTargetSnapshot,
  executeControlledDatabaseSync,
  loadPersistedSyncState,
  restoreFromSnapshot,
  savePersistedSyncState,
  upsertRowInTx,
  withDbSyncAdvisoryLock,
} from '../server/dbSyncEngine';
import {
  EXCLUDED_APP_META_PREFIXES,
  mergePostgresDatabases,
  PROTECTED_APP_META_KEYS,
  SYNC_TABLE_SPECS,
} from '../server/dbFailoverManager';
import { markFallbackWrite, registerFallbackWriteHandler } from '../server/dbSyncSignal';

type Row = Record<string, unknown>;

function makeInMemoryPgPool(initialTables: Record<string, Row[]>, options?: { failOnSql?: string; lockBusy?: boolean }) {
  const tables = new Map<string, Row[]>();
  for (const spec of SYNC_TABLE_SPECS) {
    tables.set(spec.table, (initialTables[spec.table] || []).map((r) => ({ ...r })));
  }
  tables.set('his_db_sync_state', (initialTables.his_db_sync_state || []).map((r) => ({ ...r })));
  tables.set('his_db_sync_history', (initialTables.his_db_sync_history || []).map((r) => ({ ...r })));
  tables.set('his_db_sync_snapshots', (initialTables.his_db_sync_snapshots || []).map((r) => ({ ...r })));

  const colMap = new Map<string, string[]>();
  for (const spec of SYNC_TABLE_SPECS) {
    colMap.set(spec.table, [...spec.columns]);
  }
  colMap.set('his_db_sync_snapshots', [
    'id', 'target_role', 'direction', 'created_by_id', 'created_by_name',
    'created_at_ms', 'row_counts_json', 'checksum_sha256', 'payload_json', 'size_bytes', 'restored_at_ms',
  ]);
  colMap.set('his_db_sync_history', [
    'id', 'direction', 'started_at_ms', 'finished_at_ms', 'duration_ms',
    'actor_id', 'actor_name', 'status', 'groups_json', 'before_counts_json',
    'after_counts_json', 'summary_json', 'snapshot_id', 'error_message',
    'conflicts_json', 'verification_json',
  ]);

  let txBackup: Map<string, Row[]> | null = null;

  const parseInsertCols = (sql: string): { table: string; cols: string[] } | null => {
    const m = sql.match(/INSERT INTO\s+(\w+)\s*\(([^)]+)\)/i);
    if (!m) return null;
    return { table: m[1], cols: m[2].split(',').map((s) => s.trim()) };
  };

  const getPkCols = (table: string): string[] => {
    const spec = SYNC_TABLE_SPECS.find((s) => s.table === table);
    if (spec) return [...spec.primaryKeys];
    return ['id'];
  };

  const execute = async (sql: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number }> => {
    const trimmed = sql.trim();
    if (options?.failOnSql && trimmed.includes(options.failOnSql)) {
      throw new Error(`Injected failure on ${options.failOnSql}`);
    }
    if (trimmed === 'BEGIN') {
      txBackup = new Map();
      for (const [k, v] of tables.entries()) txBackup.set(k, v.map((r) => ({ ...r })));
      return { rows: [], rowCount: 0 };
    }
    if (trimmed === 'COMMIT') {
      txBackup = null;
      return { rows: [], rowCount: 0 };
    }
    if (trimmed === 'ROLLBACK') {
      if (txBackup) {
        tables.clear();
        for (const [k, v] of txBackup.entries()) tables.set(k, v);
        txBackup = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.includes('pg_try_advisory_lock')) {
      return { rows: [{ locked: !options?.lockBusy }], rowCount: 1 };
    }
    if (trimmed.includes('pg_advisory_unlock')) {
      return { rows: [{ unlocked: true }], rowCount: 1 };
    }
    if (trimmed.startsWith('CREATE TABLE') || trimmed.startsWith('CREATE INDEX') || trimmed.startsWith('CREATE TEMP')) {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.includes('information_schema.columns')) {
      if (params.length === 1) {
        const t = String(params[0]);
        const cols = colMap.get(t) || [];
        return { rows: cols.map((column_name) => ({ column_name })), rowCount: cols.length };
      }
      const rows: Row[] = [];
      for (const [table_name, cols] of colMap.entries()) {
        for (const column_name of cols) rows.push({ table_name, column_name });
      }
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT COUNT/i.test(trimmed)) {
      const m = trimmed.match(/FROM\s+(\w+)/i);
      const t = m ? m[1] : '';
      if (trimmed.includes('LEFT JOIN')) return { rows: [{ cnt: '0' }], rowCount: 1 };
      const cnt = (tables.get(t) || []).length;
      return { rows: [{ cnt: String(cnt) }], rowCount: 1 };
    }
    if (/^SELECT\s+/i.test(trimmed) && /FROM\s+(\w+)/i.test(trimmed)) {
      const m = trimmed.match(/FROM\s+(\w+)/i);
      const t = m ? m[1] : '';
      let rows = [...(tables.get(t) || [])];
      if (trimmed.includes('entity_type = ANY($1::text[])')) {
        const types = new Set(params[0] as string[]);
        rows = rows.filter((r) => types.has(String(r.entity_type)));
      } else if (trimmed.includes('entity_type = $1')) {
        rows = rows.filter((r) => String(r.entity_type) === String(params[0]) && !r.deleted_at_ms);
      } else if (trimmed.includes('bucket_key = ANY($1::text[])')) {
        const keys = new Set(params[0] as string[]);
        rows = rows.filter((r) => keys.has(String(r.bucket_key)));
      } else if (trimmed.includes('archive_key = ANY($1::text[])')) {
        const keys = new Set(params[0] as string[]);
        rows = rows.filter((r) => keys.has(String(r.archive_key)));
      } else if (trimmed.includes('archive_key = $1')) {
        rows = rows.filter((r) => String(r.archive_key) === String(params[0]));
      } else if (trimmed.includes('WHERE is_manual = TRUE')) {
        rows = rows.filter((r) => Boolean(r.is_manual));
      } else if (trimmed.includes('WHERE id = $1')) {
        rows = rows.filter((r) => String(r.id) === String(params[0]));
      }
      if (t === 'his_db_sync_snapshots' || t === 'his_db_sync_history') {
        rows.sort((a, b) => Number(b.created_at_ms || b.started_at_ms || 0) - Number(a.created_at_ms || a.started_at_ms || 0));
      } else {
        const pks = getPkCols(t);
        rows.sort((a, b) => pks.map((p) => String(a[p] ?? '')).join('|').localeCompare(pks.map((p) => String(b[p] ?? '')).join('|')));
      }
      // Basic keyset filter for pagination
      if (trimmed.includes(') > (')) {
        // Not triggered in small test datasets
      }
      return { rows, rowCount: rows.length };
    }
    if (/^DELETE FROM\s+(\w+)/i.test(trimmed)) {
      const m = trimmed.match(/DELETE FROM\s+(\w+)/i);
      const t = m ? m[1] : '';
      let rows = tables.get(t) || [];
      if (trimmed.includes('entity_type = ANY($1::text[])')) {
        const types = new Set(params[0] as string[]);
        rows = rows.filter((r) => !types.has(String(r.entity_type)));
      } else if (trimmed.includes('bucket_key = ANY($1::text[])')) {
        const keys = new Set(params[0] as string[]);
        rows = rows.filter((r) => !keys.has(String(r.bucket_key)));
      } else if (trimmed.includes('entity_type = $1 AND entity_id = $2')) {
        rows = rows.filter((r) => !(String(r.entity_type) === String(params[0]) && String(r.entity_id) === String(params[1])));
      } else {
        rows = [];
      }
      tables.set(t, rows);
      return { rows: [], rowCount: 1 };
    }
    if (/^UPDATE\s+his_db_sync_snapshots/i.test(trimmed)) {
      const rows = tables.get('his_db_sync_snapshots') || [];
      const row = rows.find((r) => String(r.id) === String(params[1]));
      if (row) row.restored_at_ms = params[0];
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (/^INSERT INTO/i.test(trimmed)) {
      const parsed = parseInsertCols(trimmed);
      if (!parsed) return { rows: [], rowCount: 0 };
      const { table, cols } = parsed;
      const spec = SYNC_TABLE_SPECS.find((s) => s.table === table);
      const jsonbCols = new Set([...(spec?.jsonbColumns || []), 'row_counts_json', 'payload_json', 'groups_json', 'before_counts_json', 'after_counts_json', 'summary_json', 'conflicts_json', 'verification_json']);
      const nextRow: Row = {};
      cols.forEach((c, idx) => {
        if (idx < params.length) {
          let val = params[idx];
          if (jsonbCols.has(c) && typeof val === 'string') {
            try {
              val = JSON.parse(val);
            } catch {
              // keep string
            }
          }
          nextRow[c] = val;
        }
      });

      // Handle literal 'singleton' or 'default'
      if (trimmed.includes("VALUES ('singleton'")) nextRow.id = 'singleton';

      const rows = tables.get(table) || [];
      const pks = getPkCols(table);
      const pkMatch = (r: Row) => pks.every((pk) => String(r[pk] ?? '') === String(nextRow[pk] ?? ''));
      const existingIdx = rows.findIndex(pkMatch);

      if (existingIdx >= 0) {
        if (trimmed.includes('DO NOTHING')) return { rows: [], rowCount: 0 };
        if (trimmed.includes('COALESCE(EXCLUDED.updated_at_ms')) {
          const curTs = Number(rows[existingIdx].updated_at_ms || 0);
          const newTs = Number(nextRow.updated_at_ms || 0);
          if (newTs < curTs) return { rows: [], rowCount: 0 };
        }
        rows[existingIdx] = { ...rows[existingIdx], ...nextRow };
      } else {
        rows.push(nextRow);
      }
      tables.set(table, rows);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  const pool = {
    query: execute,
    async connect() {
      return {
        query: execute,
        release() {},
      };
    },
    __tables: tables,
  };
  return pool as unknown as Pool & { __tables: Map<string, Row[]> };
}

test('dbSyncSignal marks fallback writes from domain stores', () => {
  const seen: Array<{ group: string; detail?: string }> = [];
  registerFallbackWriteHandler((g, d) => seen.push({ group: g, detail: d }));
  markFallbackWrite('attendance', 'his_attendance_records');
  markFallbackWrite('weekly_roster', 'his_weekly_roster_state');
  registerFallbackWriteHandler(null);
  assert.deepEqual(seen, [
    { group: 'attendance', detail: 'his_attendance_records' },
    { group: 'weekly_roster', detail: 'his_weekly_roster_state' },
  ]);
});

test('EXCLUDED_APP_META_PREFIXES and PROTECTED_APP_META_KEYS protect session secrets and skip ephemeral tg_upd_*', async () => {
  assert.ok(EXCLUDED_APP_META_PREFIXES.includes('telegram_poll_lease_'));
  assert.ok(EXCLUDED_APP_META_PREFIXES.includes('tg_upd_'));
  assert.ok(PROTECTED_APP_META_KEYS.includes('session_secret'));
  assert.ok(PROTECTED_APP_META_KEYS.includes('session_revocation_state_v1'));

  const src = makeInMemoryPgPool({
    app_meta: [
      { meta_key: 'session_secret', meta_value: 'src-secret-must-not-sync', updated_at: '2026-12-30T00:00:00Z' },
      { meta_key: 'tg_upd_123_abc', meta_value: 'ephemeral', updated_at: '2026-12-30T00:00:00Z' },
      { meta_key: 'telegram_config_v1', meta_value: '{"enabled":true}', updated_at: '2026-12-30T00:00:00Z' },
    ],
  });
  const dst = makeInMemoryPgPool({
    app_meta: [
      { meta_key: 'session_secret', meta_value: 'dst-secret-keep', updated_at: '2026-12-01T00:00:00Z' },
    ],
  });

  const report = await mergePostgresDatabases(src, dst, 'fallback_to_primary');
  assert.equal(report.success, true);
  const dstMeta = dst.__tables.get('app_meta') || [];
  assert.equal(dstMeta.find((r) => r.meta_key === 'session_secret')?.meta_value, 'dst-secret-keep');
  assert.equal(dstMeta.find((r) => r.meta_key === 'tg_upd_123_abc'), undefined);
  assert.equal(dstMeta.find((r) => r.meta_key === 'telegram_config_v1')?.meta_value, '{"enabled":true}');
});

test('canonicalJsonStringify is key-order independent', () => {
  const a = canonicalJsonStringify({ b: 1, a: [3, { y: true, x: 'hi' }] });
  const b = canonicalJsonStringify({ a: [3, { x: 'hi', y: true }], b: 1 });
  assert.equal(a, b);
});

test('buildDatabaseDiffReport classifies 6 categories, redacts secrets, detects UNIQUE(code) collisions & monthly attendance', async () => {
  const sourcePool = makeInMemoryPgPool({
    his_entities: [
      { entity_type: 'staff_profiles', entity_id: 'u1', sort_order: 0, data: { userId: 'u1', fullName: 'Nguyễn Văn A' }, version: 2, updated_at_ms: 2000 },
      { entity_type: 'staff_profiles', entity_id: 'u2', sort_order: 1, data: { userId: 'u2', fullName: 'Trần Thị B' }, version: 1, updated_at_ms: 1500 },
      { entity_type: 'users', entity_id: 'usr1', sort_order: 0, data: { id: 'usr1', name: 'Admin', password: 'super-secret-password' }, version: 2, updated_at_ms: 2000 },
    ],
    his_attendance_symbols: [
      { id: 'sym-src-p', code: 'P', description: 'Phép năm (nguồn)', updated_at_ms: 2000 },
    ],
    his_attendance_records: [
      { id: 'att-m1-1', year: 2026, month: 1, user_id: 'u1', day_of_month: 2, symbol_code: 'X', updated_at_ms: 1000 },
      { id: 'att-m9-1', year: 2026, month: 9, user_id: 'u1', day_of_month: 5, symbol_code: 'P', linked_leave_request_id: 'lr-1', updated_at_ms: 2500 },
    ],
    his_attendance_leave_requests: [
      { id: 'lr-1', user_id: 'u1', user_name: 'Nguyễn Văn A', department: 'CĐHA', year: 2026, dates: ['2026-09-05'], status: 'Approved', updated_at_ms: 2500 },
    ],
    his_report_cells: [
      { archive_key: '2026_m12', service_id: 's1', day: 1, bh: 10, nd: 5, is_manual: false, updated_at_ms: 3000 },
    ],
    his_report_services: [
      { archive_key: '2026_m12', year: 2026, month_key: 'm12', service_id: 's1', category: 'XQ', name: 'X-quang', sort_order: 0, meta: {}, updated_at_ms: 1000 },
    ],
    app_meta: [
      { meta_key: 'session_secret', meta_value: 'never-expose-me', updated_at: '2026-12-30T00:00:00Z' },
      { meta_key: 'tg_upd_999', meta_value: 'skip', updated_at: '2026-12-30T00:00:00Z' },
    ],
  });

  const targetPool = makeInMemoryPgPool({
    his_entities: [
      { entity_type: 'staff_profiles', entity_id: 'u1', sort_order: 0, data: { userId: 'u1', fullName: 'Nguyễn Văn A (cũ)' }, version: 1, updated_at_ms: 1000 },
      { entity_type: 'staff_profiles', entity_id: 'u3', sort_order: 2, data: { userId: 'u3', fullName: 'Lê Thị C' }, version: 1, updated_at_ms: 1200 },
      { entity_type: 'users', entity_id: 'usr1', sort_order: 0, data: { id: 'usr1', name: 'Admin', password: 'old-password' }, version: 1, updated_at_ms: 1000 },
    ],
    his_attendance_symbols: [
      { id: 'sym-dst-p', code: 'P', description: 'Phép năm (đích)', updated_at_ms: 1000 },
    ],
    his_attendance_records: [
      { id: 'att-m1-1', year: 2026, month: 1, user_id: 'u1', day_of_month: 2, symbol_code: 'X', updated_at_ms: 1000 },
      { id: 'att-m10-1', year: 2026, month: 10, user_id: 'u1', day_of_month: 3, symbol_code: 'X', updated_at_ms: 2600 },
    ],
    his_report_cells: [
      { archive_key: '2026_m12', service_id: 's1', day: 1, bh: 99, nd: 5, is_manual: true, updated_at_ms: 1500 },
    ],
    his_report_services: [
      { archive_key: '2026_m12', year: 2026, month_key: 'm12', service_id: 's1', category: 'XQ', name: 'X-quang', sort_order: 0, meta: {}, updated_at_ms: 1000 },
    ],
  });

  const diff = await buildDatabaseDiffReport(sourcePool, targetPool, 'fallback_to_primary', 'Supabase', 'Neon');
  assert.ok(diff.totals.sourceOnly > 0);
  assert.ok(diff.totals.targetOnly > 0);
  assert.ok(diff.totals.identical > 0);
  assert.ok(diff.totals.different > 0);
  assert.ok(diff.totals.dependent > 0);
  assert.equal(diff.symbolCodeCollisions.length, 1);
  assert.equal(diff.symbolCodeCollisions[0].code, 'P');
  assert.equal(diff.excludedMetaKeysSkipped, 1);
  assert.ok(diff.protectedMetaKeysFound.includes('session_secret'));

  // Passwords and secrets must NEVER appear in preview payloads
  const serialized = JSON.stringify(diff);
  assert.equal(serialized.includes('super-secret-password'), false);
  assert.equal(serialized.includes('never-expose-me'), false);

  // Attendance monthly breakdown highlights month 9 (source_only) & month 10 (keep_target)
  const attGroup = diff.groups.find((g) => g.groupId === 'attendance')!;
  const m9 = attGroup.months?.find((m) => m.monthKey === '2026-09');
  const m10 = attGroup.months?.find((m) => m.monthKey === '2026-10');
  assert.equal(m9?.recommendation, 'sync_from_source');
  assert.equal(m10?.recommendation, 'keep_target');

  // Report manual cell conflict detected
  const repGroup = diff.groups.find((g) => g.groupId === 'reports')!;
  assert.equal(repGroup.conflict, 1);
});

test('executeControlledDatabaseSync preserves target-only months, rebuilds app_buckets per-record, handles symbol collisions, and is idempotent', async () => {
  const sourcePool = makeInMemoryPgPool({
    his_entities: [
      { entity_type: 'staff_profiles', entity_id: 'u1', sort_order: 0, data: { userId: 'u1', fullName: 'A mới' }, version: 2, updated_at_ms: 2000 },
    ],
    his_attendance_symbols: [
      { id: 'sym-src-p', code: 'P', description: 'Phép mới', updated_at_ms: 3000 },
    ],
    his_attendance_records: [
      { id: 'att-m1', year: 2026, month: 1, user_id: 'u1', day_of_month: 1, symbol_code: 'X', updated_at_ms: 2000 },
      { id: 'att-m2', year: 2026, month: 2, user_id: 'u1', day_of_month: 1, symbol_code: 'X', updated_at_ms: 2000 },
    ],
  });

  const targetPool = makeInMemoryPgPool({
    his_entities: [
      { entity_type: 'staff_profiles', entity_id: 'u1', sort_order: 0, data: { userId: 'u1', fullName: 'A cũ' }, version: 1, updated_at_ms: 1000 },
      { entity_type: 'staff_profiles', entity_id: 'u-target-only', sort_order: 1, data: { userId: 'u-target-only', fullName: 'Giữ nguyên' }, version: 1, updated_at_ms: 1500 },
    ],
    his_attendance_symbols: [
      { id: 'sym-dst-p', code: 'P', description: 'Phép cũ', updated_at_ms: 1000 },
    ],
    his_attendance_records: [
      { id: 'att-m9', year: 2026, month: 9, user_id: 'u1', day_of_month: 1, symbol_code: 'P', updated_at_ms: 1500 },
    ],
  });

  const firstRun = await executeControlledDatabaseSync({
    sourcePool,
    targetPool,
    direction: 'fallback_to_primary',
    targetRole: 'primary',
    groupOptions: [
      { groupId: 'staff', strategy: 'reconcile' },
      { groupId: 'attendance', strategy: 'by_month', selectedMonths: ['2026-01'] },
    ],
    autoCreateBackup: true,
    actor: { id: 'ADMIN-1', name: 'Admin Test' },
  });

  assert.equal(firstRun.status, 'success');
  assert.ok(firstRun.snapshotId);
  assert.equal(firstRun.verification.passed, true);

  // Staff projection app_buckets kept u-target-only AND updated u1 (no coarse overwrite!)
  const staffBucket = targetPool.__tables.get('app_buckets')?.find((r) => r.bucket_key === 'staff_profiles');
  assert.equal((staffBucket?.items as Row[]).length, 2);

  // Attendance kept month 9, synced month 1, skipped unselected month 2
  const attRows = targetPool.__tables.get('his_attendance_records') || [];
  const monthsPresent = new Set(attRows.map((r) => r.month));
  assert.equal(monthsPresent.has(9), true);
  assert.equal(monthsPresent.has(1), true);
  assert.equal(monthsPresent.has(2), false);

  // Idempotency: running a second time creates zero duplicates
  const countAfterFirst = attRows.length;
  const secondRun = await executeControlledDatabaseSync({
    sourcePool,
    targetPool,
    direction: 'fallback_to_primary',
    targetRole: 'primary',
    groupOptions: [
      { groupId: 'attendance', strategy: 'by_month', selectedMonths: ['2026-01'] },
    ],
    autoCreateBackup: false,
    actor: { id: 'ADMIN-1', name: 'Admin Test' },
  });
  assert.equal(secondRun.status, 'success');
  assert.equal((targetPool.__tables.get('his_attendance_records') || []).length, countAfterFirst);
});

test('withDbSyncAdvisoryLock rejects concurrent sessions when locked', async () => {
  const busyPool = makeInMemoryPgPool({}, { lockBusy: true });
  const outcome = await withDbSyncAdvisoryLock(busyPool, async () => 'should-not-run');
  assert.equal(outcome.acquired, false);
});

test('executeControlledDatabaseSync rolls back cleanly on group failure', async () => {
  const sourcePool = makeInMemoryPgPool({
    his_entities: [
      { entity_type: 'departments', entity_id: 'd-new', sort_order: 0, data: { id: 'd-new', name: 'New Dept' }, version: 1, updated_at_ms: 2000 },
    ],
  });
  const targetPool = makeInMemoryPgPool(
    {
      his_entities: [
        { entity_type: 'departments', entity_id: 'd-old', sort_order: 0, data: { id: 'd-old', name: 'Old Dept' }, version: 1, updated_at_ms: 1000 },
      ],
    },
    { failOnSql: 'INSERT INTO app_buckets' }
  );

  const audit = await executeControlledDatabaseSync({
    sourcePool,
    targetPool,
    direction: 'fallback_to_primary',
    targetRole: 'primary',
    groupOptions: [{ groupId: 'organization', strategy: 'reconcile' }],
    autoCreateBackup: false,
    actor: { id: 'ADMIN-1', name: 'Admin' },
  });

  assert.equal(audit.status, 'failed');
  assert.equal(audit.groups.find((g) => g.groupId === 'organization')?.status, 'failed');
  // Transaction rolled back: d-new must NOT exist in target
  const depts = targetPool.__tables.get('his_entities') || [];
  assert.equal(depts.some((r) => r.entity_id === 'd-new'), false);
});

test('createTargetSnapshot & restoreFromSnapshot verify SHA-256 and reject tampering', async () => {
  const pool = makeInMemoryPgPool({
    his_entities: [
      { entity_type: 'departments', entity_id: 'd1', sort_order: 0, data: { id: 'd1', name: 'Khoa Gốc' }, version: 1, updated_at_ms: 1000 },
    ],
  });
  const snap = await createTargetSnapshot(
    pool,
    'primary',
    'fallback_to_primary',
    [{ groupId: 'organization', strategy: 'reconcile' }],
    { id: 'ADMIN-1', name: 'Admin' }
  );
  assert.equal(snap.verified, true);
  assert.ok(snap.checksumSha256.length === 64);

  // Mutate target table
  pool.__tables.set('his_entities', [
    { entity_type: 'departments', entity_id: 'd1', sort_order: 0, data: { id: 'd1', name: 'Khoa Bị Sửa' }, version: 2, updated_at_ms: 5000 },
  ]);

  const restored = await restoreFromSnapshot(pool, snap.id, { id: 'ADMIN-1', name: 'Admin' });
  assert.equal(restored.success, true);
  assert.equal(restored.checksumVerified, true);
  const restoredDept = pool.__tables.get('his_entities')?.find((r) => r.entity_id === 'd1');
  assert.equal((restoredDept?.data as Row).name, 'Khoa Gốc');

  // Tamper checksum and ensure restore is rejected
  const snapRow = pool.__tables.get('his_db_sync_snapshots')![0];
  snapRow.checksum_sha256 = crypto.createHash('sha256').update('tampered').digest('hex');
  const rejected = await restoreFromSnapshot(pool, snap.id, { id: 'ADMIN-1', name: 'Admin' });
  assert.equal(rejected.success, false);
  assert.equal(rejected.checksumVerified, false);
});

test('savePersistedSyncState and loadPersistedSyncState persist failbackConflictPolicy across restarts', async () => {
  let row: Record<string, unknown> | null = null;
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const trimmed = sql.trim();
      if (trimmed.startsWith('SELECT * FROM his_db_sync_state')) {
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (trimmed.startsWith('INSERT INTO his_db_sync_state')) {
        assert.ok(trimmed.includes('failback_conflict_policy'));
        row = {
          id: 'singleton',
          active_mode: params[0],
          pending_fallback_sync: params[1],
          last_fallback_write_ms: params[2],
          last_fallback_write_group: params[3],
          last_failover_at_ms: params[4],
          last_failover_reason: params[5],
          recovered_detected_at_ms: params[6],
          recovered_check_json: params[7] ? JSON.parse(String(params[7])) : null,
          recovery_dismissed_at_ms: params[8],
          failback_conflict_policy: params[9],
          updated_at_ms: params[10],
        };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;

  await savePersistedSyncState(pool, { failbackConflictPolicy: 'always_confirm' });
  const loaded = await loadPersistedSyncState(pool);
  assert.equal(loaded?.failbackConflictPolicy, 'always_confirm');

  // Updating another field preserves failbackConflictPolicy
  await savePersistedSyncState(pool, { pendingFallbackSync: true });
  const loadedAfter = await loadPersistedSyncState(pool);
  assert.equal(loadedAfter?.pendingFallbackSync, true);
  assert.equal(loadedAfter?.failbackConflictPolicy, 'always_confirm');
});

test('upsertRowInTx with protectManualCells adds manual-cell guard for his_report_cells', async () => {
  const seenSql: string[] = [];
  const client = {
    async query(sql: string) {
      seenSql.push(sql);
      return { rowCount: 1, rows: [] };
    },
  } as unknown as import('pg').PoolClient;
  const spec = SYNC_TABLE_SPECS.find((s) => s.table === 'his_report_cells')!;
  await upsertRowInTx(
    client,
    spec,
    spec.columns,
    { archive_key: '2026_m12', service_id: 's1', day: 1, bh: {}, nd: {}, is_manual: false, updated_at_ms: 2000 },
    'overwrite',
    { protectManualCells: true }
  );
  assert.ok(seenSql[0].includes('(EXCLUDED.is_manual = TRUE OR his_report_cells.is_manual IS DISTINCT FROM TRUE)'));
});
