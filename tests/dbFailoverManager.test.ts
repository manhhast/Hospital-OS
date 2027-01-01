import test from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import {
  buildUpsertSql,
  classifySafePgConnectionError,
  detectDbProvider,
  mergePostgresDatabases,
  stripEnvUrlQuotes,
  summarizeDbEndpoint,
  SYNC_TABLE_SPECS,
} from '../server/dbFailoverManager';

test('detectDbProvider and summarizeDbEndpoint detect Neon/Supabase and never expose credentials', () => {
  assert.equal(detectDbProvider('postgresql://u:secretpass@ep-cool-123.us-east-1.aws.neon.tech/neondb?sslmode=require'), 'Neon');
  assert.equal(detectDbProvider('postgresql://postgres.abc:supersecret@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres'), 'Supabase');
  assert.equal(detectDbProvider('postgresql://admin:pw@db.example.org:5432/his'), 'PostgreSQL');
  assert.equal(detectDbProvider(''), 'none');

  const neonSummary = summarizeDbEndpoint('postgresql://u:secretpass@ep-cool-123.us-east-1.aws.neon.tech/neondb?sslmode=require');
  assert.deepEqual(neonSummary, {
    configured: true,
    provider: 'Neon',
    hostLabel: 'ep-cool-123.us-east-1.aws.neon.tech',
  });
  assert.equal(JSON.stringify(neonSummary).includes('secretpass'), false);

  const supaSummary = summarizeDbEndpoint('postgresql://postgres.abc:supersecret@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres');
  assert.equal(supaSummary.provider, 'Supabase');
  assert.equal(JSON.stringify(supaSummary).includes('supersecret'), false);
  assert.equal(JSON.stringify(supaSummary).includes('postgres.abc'), false);
});

test('buildUpsertSql uses parameterized queries, newest-wins guard, jsonb casts, and insert-only mode', () => {
  const bucketsSpec = SYNC_TABLE_SPECS.find((s) => s.table === 'app_buckets')!;
  const bucketSql = buildUpsertSql(bucketsSpec, bucketsSpec.columns);
  assert.ok(bucketSql.includes('INSERT INTO app_buckets'));
  assert.ok(bucketSql.includes('$2::jsonb'));
  assert.ok(bucketSql.includes('ON CONFLICT (bucket_key) DO UPDATE SET'));
  assert.ok(bucketSql.includes('WHERE COALESCE(EXCLUDED.updated_at_ms, 0) >= COALESCE(app_buckets.updated_at_ms, 0)'));

  const auditSpec = SYNC_TABLE_SPECS.find((s) => s.table === 'his_attendance_audit_logs')!;
  const auditSql = buildUpsertSql(auditSpec, auditSpec.columns);
  assert.ok(auditSql.includes('ON CONFLICT (id) DO NOTHING'));

  const cellSpec = SYNC_TABLE_SPECS.find((s) => s.table === 'his_report_cells')!;
  const cellSql = buildUpsertSql(cellSpec, cellSpec.columns);
  assert.ok(
    cellSql.includes('(EXCLUDED.is_manual = TRUE OR his_report_cells.is_manual IS DISTINCT FROM TRUE)')
  );
});

test('mergePostgresDatabases merges rows cleanly, skips ephemeral leases, and handles quota errors', async () => {
  const bucketCols = ['bucket_key', 'items', 'item_count', 'updated_by_id', 'updated_by_name', 'updated_at_ms', 'updated_at'];
  const metaCols = ['meta_key', 'meta_value', 'updated_at'];

  const targetBuckets = new Map<string, { updated_at_ms: number; items: unknown[] }>([
    ['tasks', { updated_at_ms: 2000, items: [{ id: 'existing-newer' }] }],
    ['notes', { updated_at_ms: 1000, items: [{ id: 'old-note' }] }],
  ]);

  const sourcePool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('information_schema.columns')) {
        const tbl = String(params[0]);
        if (tbl === 'app_buckets') return { rows: bucketCols.map((column_name) => ({ column_name })) };
        if (tbl === 'app_meta') return { rows: metaCols.map((column_name) => ({ column_name })) };
        return { rows: [] };
      }
      if (sql.includes('FROM app_buckets')) {
        return {
          rows: [
            {
              bucket_key: 'tasks',
              items: [{ id: 'stale-from-source' }],
              item_count: 1,
              updated_by_id: 'u1',
              updated_by_name: 'A',
              updated_at_ms: 1500,
              updated_at: '2026-12-22T00:00:00Z',
            },
            {
              bucket_key: 'notes',
              items: [{ id: 'newer-from-supabase' }],
              item_count: 1,
              updated_by_id: 'u2',
              updated_by_name: 'B',
              updated_at_ms: 3000,
              updated_at: '2026-12-22T01:00:00Z',
            },
          ],
        };
      }
      if (sql.includes('FROM app_meta')) {
        return {
          rows: [
            { meta_key: 'telegram_poll_lease_abc', meta_value: 'ephemeral', updated_at: '2026-12-22T00:00:00Z' },
            { meta_key: 'schema_note', meta_value: 'ok', updated_at: '2026-12-22T00:00:00Z' },
          ],
        };
      }
      return { rows: [] };
    },
  } as unknown as Pool;

  const targetPool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('information_schema.columns')) {
        const tbl = String(params[0]);
        if (tbl === 'app_buckets') return { rows: bucketCols.map((column_name) => ({ column_name })) };
        if (tbl === 'app_meta') return { rows: metaCols.map((column_name) => ({ column_name })) };
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO app_buckets')) {
        const key = String(params[0]);
        const items = JSON.parse(String(params[1]));
        const ts = Number(params[5]);
        const prev = targetBuckets.get(key);
        if (!prev || ts >= prev.updated_at_ms) {
          targetBuckets.set(key, { updated_at_ms: ts, items });
          return { rowCount: 1 };
        }
        return { rowCount: 0 };
      }
      if (sql.includes('INSERT INTO app_meta')) {
        assert.notEqual(params[0], 'telegram_poll_lease_abc');
        return { rowCount: 1 };
      }
      return { rowCount: 0 };
    },
  } as unknown as Pool;

  const report = await mergePostgresDatabases(sourcePool, targetPool, 'fallback_to_primary');
  assert.equal(report.success, true);
  assert.equal(report.totalScanned, 4);
  assert.equal(report.totalUpserted, 2); // notes updated + schema_note upserted
  assert.equal(report.totalSkipped, 2); // stale tasks skipped + ephemeral lease skipped
  assert.deepEqual(targetBuckets.get('tasks')?.items, [{ id: 'existing-newer' }]);
  assert.deepEqual(targetBuckets.get('notes')?.items, [{ id: 'newer-from-supabase' }]);

  const quotaPool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('information_schema.columns')) {
        return params[0] === 'app_buckets'
          ? { rows: bucketCols.map((column_name) => ({ column_name })) }
          : { rows: [] };
      }
      throw new Error('Your account or project has exceeded the quota. Upgrade your plan to increase limits.');
    },
  } as unknown as Pool;

  const failedReport = await mergePostgresDatabases(quotaPool, targetPool, 'fallback_to_primary');
  assert.equal(failedReport.success, false);
  assert.ok(failedReport.error?.includes('hạn mức'));
});

test('stripEnvUrlQuotes and classifySafePgConnectionError return safe actionable messages without leaking secrets', () => {
  assert.equal(stripEnvUrlQuotes(' "postgresql://u:p@host/db" '), 'postgresql://u:p@host/db');
  assert.equal(stripEnvUrlQuotes("'postgresql://u:p@host/db'"), 'postgresql://u:p@host/db');

  assert.ok(
    classifySafePgConnectionError(
      new Error('ignored'),
      'Supabase',
      'postgresql://postgres.abc:[YOUR-PASSWORD]@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres'
    ).includes('[YOUR-PASSWORD]')
  );

  const authMsg = classifySafePgConnectionError(
    Object.assign(new Error('password authentication failed for user "postgres.abc" with secretpw'), { code: '28P01' }),
    'Supabase',
    'postgresql://postgres.abc:secretpw@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres'
  );
  assert.ok(authMsg.includes('28P01'));
  assert.equal(authMsg.includes('secretpw'), false);

  const tenantMsg = classifySafePgConnectionError(
    new Error('Tenant or user not found'),
    'Supabase',
    'postgresql://postgres.wrong:pw@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres'
  );
  assert.ok(tenantMsg.includes('Session pooler'));

  const netMsg = classifySafePgConnectionError(
    Object.assign(new Error('connect ENETUNREACH 2406:da18::1:5432'), { code: 'ENETUNREACH' }),
    'Supabase',
    'postgresql://postgres:pw@db.abc.supabase.co:5432/postgres'
  );
  assert.ok(netMsg.includes('Session pooler'));
});
