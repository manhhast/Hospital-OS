import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildStableReportServiceId,
  detectYearInSheetCsv,
  parseGoogleSheetRowsToCaseReports,
} from '../src/utils/caseReportParser';
import {
  composeReportItemsFromRows,
  decomposeReportItemsToRows,
} from '../server/normalizedStore';
import {
  deduplicateArchiveItems,
  reportArchiveService,
} from '../src/services/reportArchiveService';

describe('detectYearInSheetCsv', () => {
  it('detects year from Vietnamese spreadsheet header formats', () => {
    assert.equal(
      detectYearInSheetCsv(',BÁO CÁO GIAO BAN KHOA CẬN LÂM SÀNG\n,,,,Tháng,1,Năm,2027\nNgày,1,2'),
      2027
    );
    assert.equal(
      detectYearInSheetCsv('BÁO CÁO GIAO BAN\n"Tháng 1 Năm 2026"\n'),
      2026
    );
    assert.equal(detectYearInSheetCsv('BÁO CÁO SỐ LIỆU THÁNG 11/2026\n'), 2026);
    assert.equal(detectYearInSheetCsv('KHOA CLS - 01/2027\n'), 2027);
    assert.equal(detectYearInSheetCsv('Bảng tổng hợp không ghi năm\n'), null);
  });
});

describe('buildStableReportServiceId & parseGoogleSheetRowsToCaseReports', () => {
  it('generates deterministic service IDs independent of random calls, casing, or NFC/NFD', () => {
    const id1 = buildStableReportServiceId('Nội Soi', 'Nội soi dạ dày');
    const id2 = buildStableReportServiceId('nội soi', '  Nội soi   dạ dày '.normalize('NFD'));
    assert.equal(id1, id2);
    assert.match(id1, /^svc__/);
  });

  it('keeps single deduplicated row with stable IDs when parsing identical sheet rows twice', () => {
    const rows = [
      ['BÁO CÁO GIAO BAN KHOA CẬN LÂM SÀNG'],
      ['', '', 'Tháng', '1', 'Năm', '2027'],
      ['Ngày', '', '1', '', '2', '', '3', ''],
      ['', '', 'BH', 'ND', 'BH', 'ND', 'BH', 'ND'],
      ['Nội Soi', 'Nội soi dạ dày', '', '', '6', '2', '', ''],
      ['Nội Soi', 'Nội soi dạ dày', '', '', '6', '2', '', ''],
      ['Nội Soi', 'Nội soi đại trực tràng', '', '', '3', '0', '', ''],
    ];
    const itemsA = parseGoogleSheetRowsToCaseReports(rows);
    const itemsB = parseGoogleSheetRowsToCaseReports(rows);

    assert.equal(itemsA.length, 2);
    assert.equal(itemsA[0].id, itemsB[0].id);
    assert.deepEqual(itemsA[0].dailyData[2], { bh: 6, nd: 2 });
    assert.deepEqual(itemsA[1].dailyData[2], { bh: 3, nd: 0 });
  });
});

describe('normalizedStore report service deduplication', () => {
  it('collapses duplicate (category, name) rows with random service IDs instead of doubling', () => {
    const input = [
      {
        id: 'item-10-0-abc11',
        category: 'Xét nghiệm',
        name: 'Sinh hóa',
        dailyData: { 2: { bh: 217, nd: 121 } },
      },
      {
        id: 'item-10-0-xyz99',
        category: 'Xét nghiệm',
        name: 'Sinh hóa',
        dailyData: { 2: { bh: 217, nd: 121 } },
      },
    ];

    const { services, cells } = decomposeReportItemsToRows(
      '2027_m01',
      2027,
      'Tháng 1',
      input,
      1000
    );
    assert.equal(services.length, 1);
    assert.equal(cells.length, 1);
    assert.equal(cells[0].bh, 217);
    assert.equal(cells[0].nd, 121);

    // Also test composeReportItemsFromRows directly when DB already has 2 stale rows
    const recomposed = composeReportItemsFromRows(
      [
        {
          archiveKey: '2027_m01',
          year: 2027,
          monthKey: 'Tháng 1',
          serviceId: 'old-rand-1',
          category: 'Nội Soi',
          name: 'Nội soi dạ dày',
          sortOrder: 0,
          meta: {},
          updatedAtMs: 1000,
          deletedAtMs: null,
        },
        {
          archiveKey: '2027_m01',
          year: 2027,
          monthKey: 'Tháng 1',
          serviceId: 'new-rand-2',
          category: 'Nội Soi',
          name: 'Nội soi dạ dày',
          sortOrder: 1,
          meta: {},
          updatedAtMs: 2000,
          deletedAtMs: null,
        },
      ],
      [
        {
          archiveKey: '2027_m01',
          serviceId: 'old-rand-1',
          day: 2,
          bh: 2,
          nd: 3,
          isManual: false,
          manualBy: null,
          manualAt: null,
          updatedAtMs: 1000,
        },
        {
          archiveKey: '2027_m01',
          serviceId: 'new-rand-2',
          day: 2,
          bh: 6,
          nd: 2,
          isManual: false,
          manualBy: null,
          manualAt: null,
          updatedAtMs: 2000,
        },
      ]
    );

    assert.equal(recomposed.length, 1);
    assert.equal(recomposed[0].id, 'new-rand-2');
    assert.deepEqual((recomposed[0].dailyData as Record<number, unknown>)[2], { bh: 6, nd: 2 });
  });
});

describe('client reportArchiveService deduplication & cell delta convergence', () => {
  it('merges partial 3-day cell deltas into legacy rows by identity instead of doubling day 31 (1666 -> 833)', () => {
    const legacyRows = [
      {
        id: 'audit-legacy-sh-1',
        category: 'Xét nghiệm',
        name: 'Sinh hóa',
        dailyData: {
          1: { bh: 200, nd: 100 },
          29: { bh: 168, nd: 280 },
          30: { bh: 297, nd: 170 },
          31: { bh: 287, nd: 115 },
        },
      },
      {
        id: 'audit-legacy-xq-2',
        category: 'X quang',
        name: 'X quang',
        dailyData: {
          1: { bh: 70, nd: 20 },
          30: { bh: 90, nd: 25 },
          31: { bh: 89, nd: 11 },
        },
      },
      {
        id: 'audit-legacy-dt-3',
        category: 'Điện tim & LHN',
        name: 'Điện tim',
        dailyData: {
          1: { bh: 25, nd: 0 },
          30: { bh: 28, nd: 0 },
          31: { bh: 30, nd: 0 },
        },
      },
    ];

    reportArchiveService.applyCloudMonthArchive(2026, 'Tháng 12', legacyRows);

    // Server sends 3-day sync delta with new canonical svc__ IDs (exact 31/12/2026 bug trigger)
    const afterDelta = reportArchiveService.applyCloudReportCellDeltas(2026, 'Tháng 12', [
      {
        serviceId: buildStableReportServiceId('Xét nghiệm', 'Sinh hóa'),
        category: 'Xét nghiệm',
        name: 'Sinh hóa',
        day: 30,
        bh: 297,
        nd: 170,
      },
      {
        serviceId: buildStableReportServiceId('Xét nghiệm', 'Sinh hóa'),
        category: 'Xét nghiệm',
        name: 'Sinh hóa',
        day: 31,
        bh: 287,
        nd: 115,
      },
      {
        serviceId: buildStableReportServiceId('X quang', 'X quang'),
        category: 'X quang',
        name: 'X quang',
        day: 31,
        bh: 89,
        nd: 11,
      },
      {
        serviceId: buildStableReportServiceId('Điện tim & LHN', 'Điện tim'),
        category: 'Khác', // even if fallback category differs, exact name must converge
        name: 'Điện  tim'.normalize('NFD'),
        day: 31,
        bh: 30,
        nd: 0,
      },
    ]);

    assert.equal(afterDelta.length, 3);
    const totalDay31 = afterDelta.reduce(
      (sum, it) => sum + Number(it.dailyData[31]?.bh || 0) + Number(it.dailyData[31]?.nd || 0),
      0
    );
    assert.equal(totalDay31, 402 + 100 + 30);

    const sh = afterDelta.find((it) => it.name === 'Sinh hóa')!;
    assert.equal(sh.id, buildStableReportServiceId('Xét nghiệm', 'Sinh hóa'));
    assert.deepEqual(sh.dailyData[1], { bh: 200, nd: 100 }); // earlier days preserved
    assert.deepEqual(sh.dailyData[31], { bh: 287, nd: 115 }); // not doubled

    const dt = afterDelta.find((it) => it.name === 'Điện tim')!;
    assert.equal(dt.category, 'Điện tim & LHN'); // specific category kept over generic 'Khác'
  });

  it('collapses pre-poisoned duplicate rows in archive snapshots and preserves manual locks', () => {
    const poisoned = [
      {
        id: 'legacy-1',
        category: 'Xét nghiệm',
        name: 'Sinh hóa',
        lastSyncedAt: '2026-12-30T10:00:00.000Z',
        dailyData: {
          1: { bh: 200, nd: 100 },
          31: { bh: 287, nd: 115 },
        },
        manualDays: {
          1: { updatedAt: '2026-12-02T00:00:00.000Z', updatedBy: 'Admin' },
        },
      },
      {
        id: buildStableReportServiceId('Xét nghiệm', 'Sinh hóa'),
        category: 'Xét nghiệm',
        name: 'Sinh hóa',
        lastSyncedAt: '2026-12-31T17:00:00.000Z',
        dailyData: {
          1: { bh: 150, nd: 80 },
          31: { bh: 287, nd: 115 },
        },
      },
    ];

    const clean = deduplicateArchiveItems(poisoned);
    assert.equal(clean.length, 1);
    assert.equal(clean[0].id, buildStableReportServiceId('Xét nghiệm', 'Sinh hóa'));
    assert.deepEqual(clean[0].dailyData[1], { bh: 200, nd: 100 }); // manual day protected
    assert.deepEqual(clean[0].dailyData[31], { bh: 287, nd: 115 }); // never doubled
  });
});
