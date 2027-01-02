import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import {
  detectMonthInSheetCsv,
  detectYearInSheetCsv,
  fetchSingleSheetTabDetailed
} from '../src/utils/caseReportParser';
import {
  getCurrentYearSheetStatus,
  resetYearIssueNotificationDedupeForTests,
  runThreeDaySmartSync
} from '../src/services/googleSheetReportService';
import { reportArchiveService } from '../src/services/reportArchiveService';
import { storageService } from '../src/services/storageService';
import { matchReportMonthTab, parseHtmlViewTabs } from '../server/reportSheetProxy';
import type { NotificationLog, SyncHistoryEntry } from '../src/types/hospital';

const CSV_2026_SAMPLE = [
  'BÁO CÁO GIAO BAN KHOA CẬN LÂM SÀNG,,Tháng,1,Năm,2026',
  'Ngày,1,1,2,2',
  ',BH,ND,BH,ND',
  'Điện tim,Điện tim,20,0,38,0',
  'Xét nghiệm,Sinh hóa,100,20,217,121'
].join('\n');

const CSV_2026_DEC_SAMPLE = [
  'BÁO CÁO GIAO BAN KHOA CẬN LÂM SÀNG,,Tháng,12,Năm,2026',
  'Ngày,31,31',
  ',BH,ND',
  'Điện tim,Điện tim,25,5'
].join('\n');

describe('Year-transition Google Sheet error detection & alerts', () => {
  const originalFetch = globalThis.fetch;
  const origGetSettings = storageService.getSettings.bind(storageService);
  const origAddHistory = storageService.addSyncHistoryEntry.bind(storageService);
  const origSendNotif = storageService.sendNotification.bind(storageService);

  let recordedHistory: SyncHistoryEntry[] = [];
  let recordedNotifications: Array<Omit<NotificationLog, 'id' | 'sentAt'>> = [];

  beforeEach(() => {
    resetYearIssueNotificationDedupeForTests();
    recordedHistory = [];
    recordedNotifications = [];
    storageService.addSyncHistoryEntry = (entry: SyncHistoryEntry) => {
      recordedHistory.push(entry);
      return recordedHistory;
    };
    storageService.sendNotification = (payload) => {
      recordedNotifications.push(payload);
      return {
        ...payload,
        id: `TEST-NOTIF-${recordedNotifications.length}`,
        sentAt: '2027-01-02 09:00'
      };
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    storageService.getSettings = origGetSettings;
    storageService.addSyncHistoryEntry = origAddHistory;
    storageService.sendNotification = origSendNotif;
  });

  it('fetchSingleSheetTabDetailed returns invalid_url for empty link', async () => {
    const res = await fetchSingleSheetTabDetailed('', 'Tháng 1', null, 2027);
    assert.equal(res.items, null);
    assert.equal(res.reason, 'invalid_url');
    assert.match(res.message || '', /Năm 2027/);
  });

  it('fetchSingleSheetTabDetailed reports year_mismatch with detectedYear 2026 when fetching 2027', async () => {
    globalThis.fetch = (async () =>
      new Response(CSV_2026_SAMPLE, { status: 200 })) as typeof fetch;

    const res = await fetchSingleSheetTabDetailed(
      'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit',
      'Tháng 1',
      CSV_2026_SAMPLE,
      2027
    );

    assert.equal(res.items, null);
    assert.equal(res.reason, 'year_mismatch');
    assert.equal(res.detectedYear, 2026);
    assert.match(res.message || '', /Năm 2026/);
    assert.match(res.message || '', /Năm 2027/);
  });

  it('getCurrentYearSheetStatus flags rollover when 2026 is linked and 2027 is missing', () => {
    const base = origGetSettings();
    const status = getCurrentYearSheetStatus(
      {
        ...base,
        reportSheetYear: 2026,
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit',
        reportGoogleSheetsByYear: {
          '2026': {
            url: 'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit',
            sheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'
          }
        }
      },
      new Date(2027, 0, 2)
    );
    assert.equal(status.currentYear, 2027);
    assert.equal(status.prevYear, 2026);
    assert.equal(status.hasCurrentYearLink, false);
    assert.equal(status.hasPrevYearLink, true);
    assert.equal(status.isYearTransitionMissingLink, true);
  });

  it('runThreeDaySmartSync alerts missing 2027 link during 2026->2027 rollover even when 2026 succeeds, and deduplicates notifications', async () => {
    const base = origGetSettings();
    storageService.getSettings = () => ({
      ...base,
      reportSheetYear: 2026,
      googleSheetUrl: 'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit',
      reportGoogleSheetsByYear: {
        '2026': {
          url: 'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit',
          sheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'
        }
      }
    });

    globalThis.fetch = (async () =>
      new Response(CSV_2026_DEC_SAMPLE, { status: 200 })) as typeof fetch;

    const first = await runThreeDaySmartSync('startup_3d_auto', new Date(2027, 0, 2, 9, 0));
    assert.equal(first.ran, true);
    assert.equal(first.reason, 'year_link_issue');
    assert.equal(first.entry?.status, 'error');
    assert.ok(first.yearIssues.some((i) => i.year === 2027 && i.reason === 'missing_year_link'));
    assert.match(first.entry?.summary || '', /Năm 2027/);
    assert.match(first.entry?.summary || '', /Cấu Hình Hệ Thống/);
    assert.equal(recordedNotifications.length, 1);
    assert.match(recordedNotifications[0].title, /Năm 2027/);

    // Repeat startup auto-sync on the same calendar day should NOT spam In-App notification
    await runThreeDaySmartSync('startup_3d_auto', new Date(2027, 0, 2, 10, 0));
    assert.equal(recordedNotifications.length, 1);
  });

  it('runThreeDaySmartSync logs error and notifies when no links are configured at all', async () => {
    const base = origGetSettings();
    storageService.getSettings = () => ({
      ...base,
      reportSheetYear: 2027,
      googleSheetUrl: '',
      reportGoogleSheetId: '',
      reportGoogleSheetsByYear: {}
    });

    const outcome = await runThreeDaySmartSync('startup_3d_auto', new Date(2027, 0, 5, 9, 0));
    assert.equal(outcome.ran, true);
    assert.equal(outcome.reason, 'no_sheet_configured');
    assert.equal(outcome.entry?.status, 'error');
    assert.ok(outcome.yearIssues.some((i) => i.year === 2027 && i.reason === 'missing_year_link'));
    assert.equal(recordedHistory.length, 1);
    assert.equal(recordedNotifications.length, 1);
  });

  it('detectMonthInSheetCsv & detectYearInSheetCsv handle separated CSV cells, NBSP, NFD, and Tháng 12', () => {
    const separated2027 =
      '"","","","","","","","","","","Tháng","1","Năm","2027"';
    assert.equal(detectMonthInSheetCsv(separated2027), 1);
    assert.equal(detectYearInSheetCsv(separated2027), 2027);

    const blankSep = '"Tháng","","01","","Năm","","2027"';
    assert.equal(detectMonthInSheetCsv(blankSep), 1);
    assert.equal(detectYearInSheetCsv(blankSep), 2027);

    const nfdNbsp = '"Tha\u0301ng\u00A01\u00A0Na\u0306m\u00A02027"';
    assert.equal(detectMonthInSheetCsv(nfdNbsp), 1);
    assert.equal(detectYearInSheetCsv(nfdNbsp), 2027);

    const compact = '"Tháng1Năm2027"';
    assert.equal(detectMonthInSheetCsv(compact), 1);
    assert.equal(detectYearInSheetCsv(compact), 2027);

    const dec2026 = '"","BÁO CÁO","Tháng","12","Năm","2026"';
    assert.equal(detectMonthInSheetCsv(dec2026), 12);
    assert.equal(detectYearInSheetCsv(dec2026), 2026);
  });

  it('fetchSingleSheetTabDetailed accepts tab #1 Tháng 1/2027 with separated CSV header cells and rejects Tháng 2', async () => {
    const csv2027Tab1 = [
      '"","","BÁO CÁO GIAO BAN KHOA CẬN LÂM SÀNG"',
      '"","","","","","","","","","","Tháng","1","Năm","2027"',
      '"Ngày","","1","","2","","3",""',
      '"","","BH","ND","BH","ND","BH","ND"',
      '"Nội Soi","Nội soi dạ dày","","","","","6","2"',
      '"Điện tim & LHN","Điện tim","","","","","20",""'
    ].join('\n');

    globalThis.fetch = (async () =>
      new Response(csv2027Tab1, { status: 200 })) as typeof fetch;

    const okRes = await fetchSingleSheetTabDetailed(
      'https://docs.google.com/spreadsheets/d/1A2B3C4D5E6F7G8H9I0J1K2L3M4N5O6P7Q8R9S0T/edit',
      'Tháng 1',
      csv2027Tab1,
      2027
    );
    assert.ok(okRes.items && okRes.items.length > 0);
    assert.equal(okRes.detectedYear, 2027);
    assert.equal(okRes.detectedMonth, 1);

    const missingMonthRes = await fetchSingleSheetTabDetailed(
      'https://docs.google.com/spreadsheets/d/1A2B3C4D5E6F7G8H9I0J1K2L3M4N5O6P7Q8R9S0T/edit',
      'Tháng 2',
      csv2027Tab1,
      2027
    );
    assert.equal(missingMonthRes.items, null);
    assert.equal(missingMonthRes.reason, 'tab_not_found');
  });

  it('runThreeDaySmartSync succeeds across 2026->2027 rollover using two separate Google Sheets when Tháng 1/2027 is tab #1', async () => {
    const id2026 = '1Sheet2026TestIdForCrossYearSyncVerificationX';
    const id2027 = '1Sheet2027TestIdForCrossYearSyncVerificationY';
    const csv2026Dec = [
      '"","","BÁO CÁO GIAO BAN KHOA CẬN LÂM SÀNG"',
      '"","","","","","Tháng","12","Năm","2026"',
      '"Ngày","","30","","31","","1",""',
      '"","","BH","ND","BH","ND","BH","ND"',
      '"Điện tim & LHN","Điện tim","10","1","25","5","",""'
    ].join('\n');
    const csv2027Jan = [
      '"","","BÁO CÁO GIAO BAN KHOA CẬN LÂM SÀNG"',
      '"","","","","","Tháng","1","Năm","2027"',
      '"Ngày","","1","","2","","3",""',
      '"","","BH","ND","BH","ND","BH","ND"',
      '"Nội Soi","Nội soi dạ dày","","","6","2","",""',
      '"Điện tim & LHN","Điện tim","","","20","","",""'
    ].join('\n');

    const base = origGetSettings();
    storageService.getSettings = () => ({
      ...base,
      reportSheetYear: 2027,
      googleSheetUrl: `https://docs.google.com/spreadsheets/d/${id2027}/edit`,
      reportGoogleSheetsByYear: {
        '2026': {
          url: `https://docs.google.com/spreadsheets/d/${id2026}/edit`,
          sheetId: id2026
        },
        '2027': {
          url: `https://docs.google.com/spreadsheets/d/${id2027}/edit`,
          sheetId: id2027
        }
      }
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(id2026)) {
        return new Response(csv2026Dec, { status: 200 });
      }
      if (url.includes(id2027)) {
        return new Response(csv2027Jan, { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const outcome = await runThreeDaySmartSync('manual_3d', new Date(2027, 0, 2, 9, 0));
    assert.equal(outcome.ran, true);
    assert.equal(outcome.yearIssues.length, 0);
    assert.notEqual(outcome.entry?.status, 'error');

    const archive2026 = reportArchiveService.loadYearArchiveSync(2026);
    const archive2027 = reportArchiveService.loadYearArchiveSync(2027);
    const ecg2026 = (archive2026['Tháng 12'] || []).find((i) => i.name.includes('Điện tim'));
    const gastro2027 = (archive2027['Tháng 1'] || []).find((i) => i.name.includes('Nội soi dạ dày'));
    const ecg2027 = (archive2027['Tháng 1'] || []).find((i) => i.name.includes('Điện tim'));

    assert.equal(ecg2026?.dailyData?.[31]?.bh, 25);
    assert.equal(ecg2026?.dailyData?.[31]?.nd, 5);
    assert.equal(gastro2027?.dailyData?.[2]?.bh, 6);
    assert.equal(gastro2027?.dailyData?.[2]?.nd, 2);
    assert.equal(ecg2027?.dailyData?.[2]?.bh, 20);
  });

  it('fetchSingleSheetTabDetailed recovers via headers=0 when gviz auto-header merges Row 3 vertically into "Tháng 10 BH"', async () => {
    const poisonedGvizAutoHeader = [
      '"Ngày","Ngày","1 BH","ND","2 BH","ND","10 Tháng BH","ND","11 Năm BH","2027 12 BH"',
      '"Nội Soi","Nội soi dạ dày","","","6","2","","","",""',
      '"Điện tim & LHN","Điện tim","","","20","","","","",""'
    ].join('\n');

    const cleanNoHeaderCsv = [
      '"","","BÁO CÁO GIAO BAN KHOA CẬN LÂM SÀNG"',
      '"","","","","","","Tháng","1","Năm","2027"',
      '"Ngày","","1","","2","","10","","11","12"',
      '"","","BH","ND","BH","ND","BH","ND","BH","BH"',
      '"Nội Soi","Nội soi dạ dày","","","6","2","","","",""',
      '"Điện tim & LHN","Điện tim","","","20","","","","",""'
    ].join('\n');

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('headers=0')) {
        return new Response(cleanNoHeaderCsv, { status: 200 });
      }
      return new Response(poisonedGvizAutoHeader, { status: 200 });
    }) as typeof fetch;

    const res = await fetchSingleSheetTabDetailed(
      'https://docs.google.com/spreadsheets/d/1A2B3C4D5E6F7G8H9I0J1K2L3M4N5O6P7Q8R9S0T/edit',
      'Tháng 1',
      poisonedGvizAutoHeader,
      2027
    );

    assert.ok(res.items && res.items.length > 0, `Expected items, got error: ${res.message}`);
    assert.equal(res.detectedMonth, 1);
    assert.equal(res.detectedYear, 2027);
    const gastro = res.items.find((i) => i.name.includes('Nội soi dạ dày'));
    assert.equal(gastro?.dailyData?.[2]?.bh, 6);
    assert.equal(gastro?.dailyData?.[2]?.nd, 2);
  });

  it('parseHtmlViewTabs & matchReportMonthTab extract exact gids without confusing Tháng 1 with Tháng 10/12', () => {
    const sampleHtml = `
      <script>
        items.push({name: "Th\\u00e1ng 1 ", pageUrl: "https://docs.google.com/spreadsheets/d/abc/htmlembed/sheet?gid=111222333", gid: "111222333",initialSheet: true});
        items.push({name: "Th\\u00e1ng 12", pageUrl: "https://docs.google.com/spreadsheets/d/abc/htmlembed/sheet?gid=444555666", gid: "444555666",initialSheet: false});
        items.push({name: "Th\\u00e1ng 10", pageUrl: "https://docs.google.com/spreadsheets/d/abc/htmlembed/sheet?gid=777888999"});
        items.push({name: "B\\u00e1o c\\u00e1o ng\\u00e0y", pageUrl: "...", gid: "999"});
      </script>
    `;
    const tabs = parseHtmlViewTabs(sampleHtml);
    assert.equal(tabs.length, 4);
    assert.equal(tabs[0].gid, '111222333');
    assert.equal(tabs[1].gid, '444555666');
    assert.equal(tabs[2].gid, '777888999');

    const m1 = matchReportMonthTab('Tháng 1', 2027, tabs);
    assert.equal(m1?.gid, '111222333');
    const m12 = matchReportMonthTab('Tháng 12', 2026, tabs);
    assert.equal(m12?.gid, '444555666');
    const m10 = matchReportMonthTab('Tháng 10', 2027, tabs);
    assert.equal(m10?.gid, '777888999');
    const m2 = matchReportMonthTab('Tháng 2', 2027, tabs);
    assert.equal(m2, null);
  });
});
