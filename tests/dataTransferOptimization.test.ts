import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { serverReadCache } from '../server/serverReadCache';
import { dataTransferMonitor } from '../server/dataTransferMonitor';
import { reportArchiveService } from '../src/services/reportArchiveService';

test('serverReadCache: caches buckets & invalidates coherently on write', () => {
  serverReadCache.invalidateAll();
  const rev0 = serverReadCache.getRevision();

  assert.equal(serverReadCache.getBucket('settings'), null);
  serverReadCache.setBucket({
    bucketKey: 'settings',
    items: [{ telegramQaEnabled: true, hospitalName: 'BVĐK Sông Thương' }],
    updatedAtMs: 1000,
  });

  const cached = serverReadCache.getBucket('settings');
  assert.ok(cached);
  assert.equal(cached.items.length, 1);
  assert.equal(cached.updatedAtMs, 1000);

  serverReadCache.invalidateBucket('settings', 2000);
  assert.equal(serverReadCache.getBucket('settings'), null);
  assert.ok(serverReadCache.getRevision() > rev0);
});

test('serverReadCache: watermark short-circuits idle changes poll cleanly', () => {
  serverReadCache.invalidateAll();
  const baseTs = Date.now();
  serverReadCache.setWatermark(baseTs);

  assert.equal(serverReadCache.canShortCircuitChangesPoll(baseTs, 60_000), true);
  assert.equal(serverReadCache.canShortCircuitChangesPoll(baseTs - 1, 60_000), false);
  assert.equal(serverReadCache.canShortCircuitChangesPoll(0, 60_000), false);

  const nextTs = baseTs + 500;
  serverReadCache.invalidateBucket('tasks', nextTs);
  assert.equal(serverReadCache.canShortCircuitChangesPoll(baseTs, 60_000), false);
  assert.equal(serverReadCache.canShortCircuitChangesPoll(nextTs, 60_000), true);
});

test('serverReadCache: alert execution key deduplicates checks in memory', () => {
  const key = `test-alert-${Date.now()}`;
  assert.equal(serverReadCache.hasAlertExecutedSuccess(key), false);
  serverReadCache.markAlertExecutedSuccess(key);
  assert.equal(serverReadCache.hasAlertExecutedSuccess(key), true);
});

test('dataTransferMonitor: records HTTP gzip savings, zero-DB polls, DB cache hits, and resets cleanly', () => {
  dataTransferMonitor.reset();

  dataTransferMonitor.recordHttpRequest({
    path: '/api/db/state',
    statusCode: 200,
    rawBytes: 100_000,
    wireBytes: 18_000,
    cacheHit: true,
    zeroDb: false,
  });
  dataTransferMonitor.recordHttpRequest({
    path: '/api/v2/changes',
    statusCode: 200,
    rawBytes: 140,
    wireBytes: 140,
    cacheHit: true,
    zeroDb: true,
  });
  dataTransferMonitor.recordHttpRequest({
    path: '/api/db/state',
    statusCode: 304,
    rawBytes: 0,
    wireBytes: 0,
    cacheHit: true,
    zeroDb: true,
  });
  dataTransferMonitor.recordDbRead({
    operation: 'app_buckets:settings_meta',
    cacheHit: false,
    estimatedBytes: 4000,
    rowsReturned: 1,
  });
  dataTransferMonitor.recordDbRead({
    operation: 'app_buckets:settings_meta',
    cacheHit: true,
    estimatedBytes: 4000,
  });

  const snap = dataTransferMonitor.getSnapshot();
  assert.equal(snap.totals.httpRequests, 3);
  assert.equal(snap.totals.savedByGzipBytes, 82_000);
  assert.equal(snap.totals.pollingRequests, 1);
  assert.equal(snap.totals.pollingZeroDbHits, 1);
  assert.equal(snap.totals.state304Hits, 1);
  assert.equal(snap.totals.stateFullLoads, 1);
  assert.equal(snap.totals.dbQueriesExecuted, 1);
  assert.equal(snap.totals.dbCacheHits, 1);
  assert.equal(snap.totals.dbCacheHitRatePercent, 50);
  assert.ok(snap.disclaimer.includes('Neon Console'));

  dataTransferMonitor.reset();
  const afterReset = dataTransferMonitor.getSnapshot();
  assert.equal(afterReset.totals.httpRequests, 0);
  assert.equal(afterReset.totals.dbQueriesExecuted, 0);
});

test('reportArchiveService.applyCloudReportCellDeltas: merges modified cells without losing untouched days or services', () => {
  const testYear = 2099;
  const testMonth = 'Tháng 1';

  reportArchiveService.applyCloudMonthArchive(testYear, testMonth, [
    {
      id: 'srv-xn-1',
      category: 'Xét nghiệm',
      name: 'Tổng phân tích tế bào máu',
      dailyData: {
        1: { bh: 10, nd: 2 },
        2: { bh: 15, nd: 3 },
      },
    },
    {
      id: 'srv-cdha-1',
      category: 'Chẩn đoán hình ảnh',
      name: 'Chụp X-quang ngực',
      dailyData: {
        1: { bh: 20, nd: 5 },
      },
    },
  ]);

  const updated = reportArchiveService.applyCloudReportCellDeltas(testYear, testMonth, [
    {
      serviceId: 'srv-xn-1',
      category: 'Xét nghiệm',
      name: 'Tổng phân tích tế bào máu',
      day: 2,
      bh: 19,
      nd: 4,
      isManual: true,
      manualBy: 'BS Test',
      manualAt: '2026-12-19T05:00:00Z',
    },
    {
      serviceId: 'srv-sa-1',
      category: 'Siêu âm',
      name: 'Siêu âm bụng tổng quát',
      day: 3,
      bh: 8,
      nd: 1,
    },
  ]);

  assert.equal(updated.length, 3);
  const xn = updated.find((s) => s.id === 'srv-xn-1');
  assert.deepEqual(xn?.dailyData[1], { bh: 10, nd: 2 });
  assert.deepEqual(xn?.dailyData[2], { bh: 19, nd: 4 });
  assert.equal(xn?.manualDays?.[2]?.updatedBy, 'BS Test');

  const cdha = updated.find((s) => s.id === 'srv-cdha-1');
  assert.deepEqual(cdha?.dailyData[1], { bh: 20, nd: 5 });

  const sa = updated.find((s) => s.id === 'srv-sa-1');
  assert.deepEqual(sa?.dailyData[3], { bh: 8, nd: 1 });
});

test('compression benchmark: JSON state payload achieves strong gzip reduction', () => {
  const sampleItems = Array.from({ length: 120 }, (_, i) => ({
    id: `SRV-${i + 1}`,
    category: i % 2 === 0 ? 'Xét nghiệm Huyết học' : 'Chẩn đoán hình ảnh',
    name: `Dịch vụ cận lâm sàng số ${i + 1}`,
    dailyData: Object.fromEntries(
      Array.from({ length: 30 }, (_, d) => [d + 1, { bh: (i + d) % 25, nd: d % 5 }])
    ),
  }));
  const raw = Buffer.from(JSON.stringify({ success: true, reportArchives: [{ archiveKey: '2026_m12', items: sampleItems }] }), 'utf8');
  const gz = zlib.gzipSync(raw, { level: zlib.constants.Z_BEST_SPEED });
  const savingsPct = Math.round(((raw.length - gz.length) / raw.length) * 1000) / 10;
  console.log(`[BENCH] Sample report archive JSON: raw=${raw.length}B, gzip=${gz.length}B, saved=${savingsPct}%`);
  assert.ok(savingsPct >= 70, `Expected >=70% gzip savings on repetitive JSON, got ${savingsPct}%`);
});
