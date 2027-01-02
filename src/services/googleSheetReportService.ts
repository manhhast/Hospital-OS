import {
  getReportSheetConfigForYear,
  REPORT_ARCHIVE_UPDATED_EVENT,
  reportArchiveService,
  type ArchivedCaseReportItem,
  type RangeAuditDiscrepancy
} from './reportArchiveService';
import { syncLiveContextToServer } from './aiContextService';
import { postgresSyncService } from './postgresSyncService';
import { storageService } from './storageService';
import type {
  SyncHistoryAutoWrittenItem,
  SyncHistoryDiscrepancyItem,
  SyncHistoryEntry
} from '../types/hospital';
import {
  detectMonthInSheetCsv,
  detectYearInSheetCsv,
  fetchRawTabCsv,
  fetchSingleSheetTab,
  fetchSingleSheetTabDetailed,
  getCandidateTabNames,
  getDaysInMonth,
  getMonthNumber,
  isValidServiceName,
  parseCsvTextToItems,
  parseGoogleSheetRowsToCaseReports,
  resolveSpreadsheetId,
  type SheetTabFetchErrorReason,
  type SheetTabFetchResult
} from '../utils/caseReportParser';

export {
  detectMonthInSheetCsv,
  detectYearInSheetCsv,
  fetchRawTabCsv,
  fetchSingleSheetTab,
  fetchSingleSheetTabDetailed,
  getCandidateTabNames,
  getDaysInMonth,
  getMonthNumber,
  isValidServiceName,
  parseCsvTextToItems,
  parseGoogleSheetRowsToCaseReports,
  resolveSpreadsheetId
};
export type { SheetTabFetchErrorReason, SheetTabFetchResult };

/**
 * Smart report tab fetcher:
 * 1) In browser, calls server proxy /api/reports/sheet-tab (/htmlview gid discovery + raw /export?format=csv)
 *    which completely eliminates Google gviz vertical header concatenation and probe guessing.
 * 2) Falls back cleanly to direct gviz fetchSingleSheetTabDetailed (with headers=0 verification)
 *    when backend proxy is unavailable (e.g., offline, unit tests, static preview).
 */
export async function fetchReportSheetTabSmart(
  targetUrl: string,
  targetTab: string,
  probeCsv?: string | null,
  targetYear: number = 2026
): Promise<SheetTabFetchResult> {
  const spreadsheetId = resolveSpreadsheetId(targetUrl);
  if (!spreadsheetId) {
    return {
      items: null,
      reason: 'invalid_url',
      message: `Chưa có liên kết hoặc ID Google Sheet hợp lệ cho Năm ${targetYear}.`
    };
  }

  if (typeof window !== 'undefined' && typeof fetch === 'function') {
    try {
      const apiUrl = `/api/reports/sheet-tab?spreadsheetId=${encodeURIComponent(
        spreadsheetId
      )}&monthKey=${encodeURIComponent(targetTab)}&year=${encodeURIComponent(String(targetYear))}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 18000);
      const res = await fetch(apiUrl, {
        method: 'GET',
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include',
        signal: controller.signal
      }).finally(() => clearTimeout(timer));

      if (res.ok) {
        const json = (await res.json().catch(() => null)) as {
          success?: boolean;
          reason?: SheetTabFetchErrorReason;
          detectedYear?: number | null;
          detectedMonth?: number | null;
          message?: string;
          data?: {
            items?: ArchivedCaseReportItem[];
            detectedYear?: number | null;
            detectedMonth?: number | null;
          };
        } | null;

        if (json?.success && Array.isArray(json.data?.items) && json.data.items.length > 0) {
          return {
            items: json.data.items,
            detectedYear: json.data.detectedYear ?? targetYear,
            detectedMonth: json.data.detectedMonth ?? null
          };
        }

        // Only trust definitive proxy rejections (year_mismatch or tab_not_found with available tabs)
        if (
          json &&
          (json.reason === 'year_mismatch' || json.reason === 'tab_not_found')
        ) {
          return {
            items: null,
            reason: json.reason,
            detectedYear: json.detectedYear ?? null,
            detectedMonth: json.detectedMonth ?? null,
            message: json.message
          };
        }
      }
    } catch {
      // Proxy unavailable -> fall back seamlessly to direct gviz
    }
  }

  return fetchSingleSheetTabDetailed(targetUrl, targetTab, probeCsv, targetYear);
}

export interface ThreeDaySlice {
  year: number;
  monthKey: string;
  startDay: number;
  endDay: number;
}

export interface RecentThreeDaysWindow {
  startDateIso: string;
  endDateIso: string;
  dateRangeLabel: string;
  slices: ThreeDaySlice[];
}

export function getRecentThreeDaysWindow(referenceDate: Date = new Date()): RecentThreeDaysWindow {
  const endObj = new Date(
    referenceDate.getFullYear(),
    referenceDate.getMonth(),
    referenceDate.getDate()
  );
  const startObj = new Date(endObj.getFullYear(), endObj.getMonth(), endObj.getDate() - 2);

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const fmtIso = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const fmtVi = (d: Date) => `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;

  const sliceMap = new Map<string, ThreeDaySlice>();
  for (let offset = 0; offset < 3; offset++) {
    const dayObj = new Date(startObj.getFullYear(), startObj.getMonth(), startObj.getDate() + offset);
    const y = dayObj.getFullYear();
    const m = dayObj.getMonth() + 1;
    const d = dayObj.getDate();
    const monthKey = `Tháng ${m}`;
    const mapKey = `${y}__${monthKey}`;
    const existing = sliceMap.get(mapKey);
    if (!existing) {
      sliceMap.set(mapKey, { year: y, monthKey, startDay: d, endDay: d });
    } else {
      existing.startDay = Math.min(existing.startDay, d);
      existing.endDay = Math.max(existing.endDay, d);
    }
  }

  return {
    startDateIso: fmtIso(startObj),
    endDateIso: fmtIso(endObj),
    dateRangeLabel: `${fmtVi(startObj)} – ${fmtVi(endObj)}`,
    slices: Array.from(sliceMap.values())
  };
}

export type SheetYearLinkIssueReason =
  | 'missing_year_link'
  | 'year_mismatch'
  | 'tab_not_found'
  | 'unreachable';

export interface SheetYearLinkIssue {
  year: number;
  reason: SheetYearLinkIssueReason;
  detectedYear?: number | null;
  monthKeys: string[];
  message: string;
}

export interface ThreeDaySmartSyncOutcome {
  ran: boolean;
  reason?: 'no_sheet_configured' | 'sheet_unreachable' | 'year_link_issue';
  entry?: SyncHistoryEntry;
  autoWrittenCount: number;
  updatedFromSheetCount: number;
  overwrittenItems: SyncHistoryDiscrepancyItem[];
  alertDiscrepancies: SyncHistoryDiscrepancyItem[];
  yearIssues: SheetYearLinkIssue[];
}

export function getCurrentYearSheetStatus(
  settings: ReturnType<typeof storageService.getSettings>,
  referenceDate: Date = new Date()
): {
  currentYear: number;
  prevYear: number;
  hasCurrentYearLink: boolean;
  hasPrevYearLink: boolean;
  isYearTransitionMissingLink: boolean;
} {
  const currentYear = referenceDate.getFullYear();
  const prevYear = currentYear - 1;
  const hasCurrentYearLink = Boolean(
    resolveSpreadsheetId(getReportSheetConfigForYear(settings, currentYear).url)
  );
  const hasPrevYearLink = Boolean(
    resolveSpreadsheetId(getReportSheetConfigForYear(settings, prevYear).url)
  );
  return {
    currentYear,
    prevYear,
    hasCurrentYearLink,
    hasPrevYearLink,
    isYearTransitionMissingLink: !hasCurrentYearLink && hasPrevYearLink
  };
}

const notifiedYearIssueKeysMemory = new Set<string>();

function shouldEmitYearIssueNotification(
  dateIso: string,
  issue: SheetYearLinkIssue,
  forceNotify: boolean
): boolean {
  if (forceNotify) return true;
  const key = `cls_year_sheet_alert_${dateIso}_${issue.year}_${issue.reason}`;
  if (notifiedYearIssueKeysMemory.has(key)) return false;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      if (window.localStorage.getItem(key) === '1') {
        notifiedYearIssueKeysMemory.add(key);
        return false;
      }
      window.localStorage.setItem(key, '1');
    } catch {
      // ignore storage quota errors
    }
  }
  notifiedYearIssueKeysMemory.add(key);
  return true;
}

export function resetYearIssueNotificationDedupeForTests(): void {
  notifiedYearIssueKeysMemory.clear();
}

function buildYearIssueActionMessage(issue: {
  year: number;
  reason: SheetYearLinkIssueReason;
  detectedYear?: number | null;
  monthKeys: string[];
}): string {
  const monthLabel = issue.monthKeys.join(', ');
  if (issue.reason === 'missing_year_link') {
    return `Chưa có liên kết Google Sheet cho Năm ${issue.year} (${monthLabel}). Hệ thống đã chuyển sang năm mới nên không thể tự động cập nhật số liệu — vui lòng vào Menu Cấu Hình → Cấu Hình Hệ Thống, chọn Năm ${issue.year} và dán liên kết Google Sheet mới.`;
  }
  if (issue.reason === 'year_mismatch') {
    const det = issue.detectedYear ? `Năm ${issue.detectedYear}` : 'năm khác';
    return `Liên kết Google Sheet đang gắn cho Năm ${issue.year} (${monthLabel}) lại trỏ tới file ${det}. Đã chặn ghi đè nhầm dữ liệu — vui lòng vào Menu Cấu Hình → Cấu Hình Hệ Thống và cập nhật đúng liên kết Năm ${issue.year}.`;
  }
  if (issue.reason === 'tab_not_found') {
    return `Không tìm thấy tab ${monthLabel} trong Google Sheet Năm ${issue.year}. Vui lòng kiểm tra lại tên tab tháng hoặc đúng file Google Sheet Năm ${issue.year}.`;
  }
  return `Không truy cập được Google Sheet Năm ${issue.year} (${monthLabel}). Vui lòng kiểm tra kết nối mạng, đúng liên kết Năm ${issue.year} và quyền "Người xem có thể tải xuống".`;
}

function isEmptyNumericCell(val?: { bh?: number | string; nd?: number | string }): boolean {
  if (!val) return true;
  const bhStr = String(val.bh ?? '').trim().toUpperCase();
  const ndStr = String(val.nd ?? '').trim().toUpperCase();
  if (bhStr === 'LT' || ndStr === 'LT') return false;
  const bhNum = parseInt(bhStr.replace(/[^0-9]/g, ''), 10) || 0;
  const ndNum = parseInt(ndStr.replace(/[^0-9]/g, ''), 10) || 0;
  return bhNum === 0 && ndNum === 0;
}

/**
 * 3-Day Smart Sync (runs on startup, before report dispatch, or via manual 3-day check):
 * - Audits the 3 most recent calendar days against Google Sheet.
 * - ALWAYS allows overwriting ALL differing cells (empty->filled, value_changed, cleared_on_sheet,
 *   including previously manual-locked cells within the 3-day window) so System & PostgreSQL 100% match Google Sheet.
 * - Records detailed per-service original data (systemBh/Nd) & replacement data (sheetBh/Nd) in Sync History.
 */
export async function runThreeDaySmartSync(
  trigger: 'startup_3d_auto' | 'manual_3d',
  referenceDate: Date = new Date()
): Promise<ThreeDaySmartSyncOutcome> {
  const window3d = getRecentThreeDaysWindow(referenceDate);
  const settings = storageService.getSettings();
  const now = referenceDate;
  const displayTime = now.toLocaleString('sv-SE').replace('T', ' ').slice(0, 16);
  const currentUser = storageService.getCurrentUser();
  const performedBy = currentUser?.name || currentUser?.email || 'Hệ thống tự động';

  const yearIssues: SheetYearLinkIssue[] = [];
  const pushYearIssue = (
    year: number,
    reason: SheetYearLinkIssueReason,
    monthKey: string,
    detectedYear?: number | null,
    detailMessage?: string
  ) => {
    const existing = yearIssues.find((it) => it.year === year && it.reason === reason);
    if (existing) {
      if (!existing.monthKeys.includes(monthKey)) {
        existing.monthKeys.push(monthKey);
        existing.message = detailMessage || buildYearIssueActionMessage(existing);
      }
      if (detectedYear && !existing.detectedYear) {
        existing.detectedYear = detectedYear;
        existing.message = detailMessage || buildYearIssueActionMessage(existing);
      }
      return;
    }
    const created: SheetYearLinkIssue = {
      year,
      reason,
      detectedYear: detectedYear ?? null,
      monthKeys: [monthKey],
      message: detailMessage || ''
    };
    if (!created.message) {
      created.message = buildYearIssueActionMessage(created);
    }
    yearIssues.push(created);
  };

  // Verify whether each slice year has a configured Google Sheet
  const hasAnyConfiguredSheet = window3d.slices.some((s) =>
    Boolean(resolveSpreadsheetId(getReportSheetConfigForYear(settings, s.year).url))
  );

  if (!hasAnyConfiguredSheet) {
    for (const s of window3d.slices) {
      pushYearIssue(s.year, 'missing_year_link', s.monthKey);
    }
    const missingSummary = yearIssues.map((it) => it.message).join(' ');
    const errEntry: SyncHistoryEntry = {
      id: `SYNC-NOLINK-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: now.toISOString(),
      displayTime,
      trigger,
      dateRangeLabel: window3d.dateRangeLabel,
      startDate: window3d.startDateIso,
      endDate: window3d.endDateIso,
      status: 'error',
      checkedCellsCount: 0,
      autoWrittenCount: 0,
      discrepancyCount: 0,
      updatedFromSheetCount: 0,
      savedToDatabase: false,
      databaseNote: `Chưa gắn liên kết Google Sheet cho năm ${yearIssues.map((i) => i.year).join(', ')}`,
      performedBy,
      summary: missingSummary
    };
    storageService.addSyncHistoryEntry(errEntry);

    for (const issue of yearIssues) {
      if (shouldEmitYearIssueNotification(window3d.endDateIso, issue, trigger === 'manual_3d')) {
        storageService.sendNotification({
          recipient: 'Quản trị & Tổ Thống kê CLS',
          targetAddress: 'In-App / Cấu hình hệ thống',
          title: `Cần cập nhật liên kết Google Sheet Năm ${issue.year}`,
          content: issue.message,
          channel: 'In-App',
          status: 'Đã gửi'
        });
      }
    }

    return {
      ran: true,
      reason: 'no_sheet_configured',
      entry: errEntry,
      autoWrittenCount: 0,
      updatedFromSheetCount: 0,
      overwrittenItems: [],
      alertDiscrepancies: [],
      yearIssues
    };
  }

  let totalCheckedCells = 0;
  let processedSlices = 0;
  let dbSavedMonths = 0;
  let dbFailureNote: string | undefined;

  const autoWrittenSamples: SyncHistoryAutoWrittenItem[] = [];
  let autoWrittenCount = 0;
  let updatedFromSheetCount = 0;
  const overwrittenItems: SyncHistoryDiscrepancyItem[] = [];
  const unreachableTabs: string[] = [];

  try {
    const slicesByYear = new Map<number, ThreeDaySlice[]>();
    for (const s of window3d.slices) {
      const list = slicesByYear.get(s.year) || [];
      list.push(s);
      slicesByYear.set(s.year, list);
    }

    for (const [sliceYear, slices] of slicesByYear.entries()) {
      try {
        await reportArchiveService.hydrateYearArchiveFromIDB(sliceYear);
        const sheetUrl = getReportSheetConfigForYear(settings, sliceYear).url;
        const sheetId = resolveSpreadsheetId(sheetUrl);
        if (!sheetId) {
          slices.forEach((s) => {
            unreachableTabs.push(`${s.monthKey}/${sliceYear} (chưa có link năm ${sliceYear})`);
            pushYearIssue(sliceYear, 'missing_year_link', s.monthKey);
          });
          continue;
        }

        for (const slice of slices) {
          const fetchRes = await fetchReportSheetTabSmart(
            sheetUrl,
            slice.monthKey,
            undefined,
            sliceYear
          );

        if (!fetchRes.items || fetchRes.items.length === 0) {
          const reason: SheetYearLinkIssueReason =
            fetchRes.reason === 'year_mismatch'
              ? 'year_mismatch'
              : fetchRes.reason === 'tab_not_found'
                ? 'tab_not_found'
                : fetchRes.reason === 'invalid_url'
                  ? 'missing_year_link'
                  : 'unreachable';
          pushYearIssue(
            sliceYear,
            reason,
            slice.monthKey,
            fetchRes.detectedYear,
            reason === 'tab_not_found' ? fetchRes.message : undefined
          );
          unreachableTabs.push(
            reason === 'year_mismatch' && fetchRes.detectedYear
              ? `${slice.monthKey}/${sliceYear} (link đang là Năm ${fetchRes.detectedYear})`
              : `${slice.monthKey}/${sliceYear}`
          );
          continue;
        }

        const incomingItems = fetchRes.items;

        processedSlices += 1;
        const auditRes = reportArchiveService.auditMonthRangeAgainstSheet({
          year: sliceYear,
          monthKey: slice.monthKey,
          incomingItems,
          startDay: slice.startDay,
          endDay: slice.endDay
        });

        totalCheckedCells += auditRes.checkedCellsCount;

        const allOverwriteItems: RangeAuditDiscrepancy[] = [];
        for (const disc of auditRes.discrepancies) {
          allOverwriteItems.push(disc);

          if (
            (disc.type === 'new_from_sheet' || disc.type === 'new_service') &&
            !disc.isManualLocked &&
            isEmptyNumericCell(disc.systemValue)
          ) {
            autoWrittenCount += 1;
            autoWrittenSamples.push({
              dateLabel: disc.dateLabel,
              category: disc.category,
              serviceName: disc.serviceName,
              bh: disc.sheetValue.bh,
              nd: disc.sheetValue.nd
            });
          } else {
            updatedFromSheetCount += 1;
            overwrittenItems.push({
              id: disc.id,
              year: disc.year,
              monthKey: disc.monthKey,
              day: disc.day,
              dateLabel: disc.dateLabel,
              category: disc.category,
              serviceName: disc.serviceName,
              type: disc.type,
              systemBh: disc.systemValue.bh,
              systemNd: disc.systemValue.nd,
              sheetBh: disc.sheetValue.bh,
              sheetNd: disc.sheetValue.nd,
              isManualLocked: disc.isManualLocked,
              resolutionStatus: 'updated_from_sheet',
              resolvedAt: displayTime,
              resolvedBy: performedBy
            });
          }
        }

        if (allOverwriteItems.length > 0) {
          const updatedMonthItems = reportArchiveService.applyAuditDiscrepanciesForMonth(
            sliceYear,
            slice.monthKey,
            allOverwriteItems
          );
          const dbRes = await postgresSyncService.forceSaveReportMonthToServer(
            sliceYear,
            slice.monthKey,
            updatedMonthItems
          );
          if (dbRes.saved) {
            dbSavedMonths += 1;
          } else if (!dbFailureNote && dbRes.reason) {
            dbFailureNote = dbRes.reason;
          }

          if (typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent(REPORT_ARCHIVE_UPDATED_EVENT, {
                detail: { year: sliceYear, monthKey: slice.monthKey }
              })
            );
          }
          }
        }
      } catch (yearErr) {
        console.warn(`[runThreeDaySmartSync] Year ${sliceYear} error:`, yearErr);
        slices.forEach((s) => {
          pushYearIssue(sliceYear, 'unreachable', s.monthKey);
          unreachableTabs.push(`${s.monthKey}/${sliceYear}`);
        });
      }
    }

    const totalChanges = autoWrittenCount + updatedFromSheetCount;
    if (totalChanges > 0) {
      void syncLiveContextToServer(true);
    }

    const pgState = postgresSyncService.getState();
    const pgConnected = pgState.configured && pgState.authenticated;
    const savedToDatabase =
      totalChanges > 0 ? dbSavedMonths > 0 : pgConnected;

    const hasCriticalYearIssue = yearIssues.some(
      (i) => i.reason === 'missing_year_link' || i.reason === 'year_mismatch'
    );
    const hasAnyIssue = yearIssues.length > 0;

    const status =
      processedSlices === 0 || hasAnyIssue
        ? 'error'
        : totalChanges > 0
          ? 'success'
          : 'no_change';

    let summary = '';
    if (hasCriticalYearIssue) {
      const issueText = yearIssues.map((it) => it.message).join(' ');
      if (processedSlices > 0 && totalChanges > 0) {
        summary = `${issueText} (Các ngày còn lại đã cập nhật: ghi đè ${updatedFromSheetCount} mục, ghi mới ${autoWrittenCount} ô.)`;
      } else {
        summary = issueText;
      }
    } else if (processedSlices === 0) {
      summary = `Không đọc được tab Google Sheet trong 3 ngày gần nhất (${window3d.dateRangeLabel}): ${unreachableTabs.join(', ')}.`;
    } else if (hasAnyIssue) {
      summary = `Đồng bộ 3 ngày gần nhất (${window3d.dateRangeLabel}) chưa hoàn tất: ${yearIssues.map((it) => it.message).join(' ')}`;
    } else if (updatedFromSheetCount > 0 && autoWrittenCount > 0) {
      summary = `Rà soát & đồng bộ 3 ngày gần nhất (${window3d.dateRangeLabel}): đã ghi đè ${updatedFromSheetCount} dịch vụ sai lệch (lưu chi tiết dữ liệu gốc & thay thế) và ghi mới ${autoWrittenCount} ô để khớp 100% Google Sheet.`;
    } else if (updatedFromSheetCount > 0) {
      summary = `Rà soát & đồng bộ 3 ngày gần nhất (${window3d.dateRangeLabel}): đã tự động ghi đè ${updatedFromSheetCount} mục của dịch vụ theo Google Sheet (đã lưu chi tiết dữ liệu gốc & dữ liệu thay thế).`;
    } else if (autoWrittenCount > 0) {
      summary = `Rà soát & đồng bộ 3 ngày gần nhất (${window3d.dateRangeLabel}): đã tự động ghi mới ${autoWrittenCount} ô từ Google Sheet vào Hệ thống.`;
    } else {
      summary = `Rà soát 3 ngày gần nhất (${window3d.dateRangeLabel}): đã kiểm tra ${totalCheckedCells} ô, dữ liệu Hệ thống và Google Sheet hoàn toàn khớp.`;
    }

    const persistenceNote =
      dbFailureNote ||
      (savedToDatabase
        ? 'Đã lưu cố định trên PostgreSQL'
        : pgState.configured
          ? 'Đã lưu cục bộ (chưa đồng bộ PostgreSQL)'
          : 'Đã lưu cục bộ (IndexedDB & LocalStorage)');

    const entry: SyncHistoryEntry = {
      id: `SYNC-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: now.toISOString(),
      displayTime,
      trigger,
      dateRangeLabel: window3d.dateRangeLabel,
      startDate: window3d.startDateIso,
      endDate: window3d.endDateIso,
      status,
      checkedCellsCount: totalCheckedCells,
      autoWrittenCount,
      discrepancyCount: overwrittenItems.length,
      updatedFromSheetCount,
      savedToDatabase,
      databaseNote: persistenceNote,
      performedBy,
      summary,
      autoWrittenSamples: autoWrittenSamples.slice(0, 80),
      discrepancies: overwrittenItems.slice(0, 250)
    };

    storageService.addSyncHistoryEntry(entry);

    if (hasCriticalYearIssue) {
      for (const issue of yearIssues) {
        if (
          (issue.reason === 'missing_year_link' || issue.reason === 'year_mismatch') &&
          shouldEmitYearIssueNotification(window3d.endDateIso, issue, trigger === 'manual_3d')
        ) {
          storageService.sendNotification({
            recipient: 'Quản trị & Tổ Thống kê CLS',
            targetAddress: 'In-App / Cấu hình hệ thống',
            title:
              issue.reason === 'year_mismatch'
                ? `Sai năm liên kết Google Sheet (Năm ${issue.year})`
                : `Cần cập nhật liên kết Google Sheet Năm ${issue.year}`,
            content: issue.message,
            channel: 'In-App',
            status: 'Đã gửi'
          });
        }
      }
    } else if (updatedFromSheetCount > 0) {
      storageService.sendNotification({
        recipient: 'Quản trị & Tổ Thống kê CLS',
        targetAddress: 'In-App / Lịch sử đồng bộ',
        title: `Đã đồng bộ & ghi đè ${updatedFromSheetCount} dịch vụ khớp Google Sheet (3 ngày gần nhất)`,
        content: summary,
        channel: 'In-App',
        status: 'Đã gửi'
      });
    }

    return {
      ran: true,
      reason: hasCriticalYearIssue
        ? 'year_link_issue'
        : processedSlices === 0
          ? 'sheet_unreachable'
          : undefined,
      entry,
      autoWrittenCount,
      updatedFromSheetCount,
      overwrittenItems,
      alertDiscrepancies: [],
      yearIssues
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errEntry: SyncHistoryEntry = {
      id: `SYNC-ERR-${Date.now()}`,
      timestamp: now.toISOString(),
      displayTime,
      trigger,
      dateRangeLabel: window3d.dateRangeLabel,
      startDate: window3d.startDateIso,
      endDate: window3d.endDateIso,
      status: 'error',
      checkedCellsCount: totalCheckedCells,
      autoWrittenCount,
      discrepancyCount: overwrittenItems.length,
      updatedFromSheetCount,
      savedToDatabase: false,
      databaseNote: errMsg,
      performedBy,
      summary: `Lỗi khi rà soát tự động 3 ngày gần nhất (${window3d.dateRangeLabel}): ${errMsg}`
    };
    storageService.addSyncHistoryEntry(errEntry);

    return {
      ran: true,
      reason: 'sheet_unreachable',
      entry: errEntry,
      autoWrittenCount,
      updatedFromSheetCount,
      overwrittenItems,
      alertDiscrepancies: [],
      yearIssues
    };
  }
}
