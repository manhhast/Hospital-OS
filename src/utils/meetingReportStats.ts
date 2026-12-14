import type { ArchivedCaseReportItem } from '../services/reportArchiveService';
import type { MeetingReportGranularity } from '../types/hospital';
import { getDaysInMonth, isValidServiceName } from './caseReportParser';

const WEEKDAY_NAMES_VI = [
  'Chủ Nhật',
  'Thứ Hai',
  'Thứ Ba',
  'Thứ Tư',
  'Thứ Năm',
  'Thứ Sáu',
  'Thứ Bảy',
];

export interface MonthLoadTarget {
  year: number;
  monthNumber: number;
}

export interface MeetingReportPlan {
  granularity: MeetingReportGranularity;
  meetingDateIso: string;
  explicitDateIso?: string;
  startDateIso: string;
  endDateIso: string;
  comparisonStartIso?: string;
  comparisonEndIso?: string;
  periodLabel: string;
  periodReason: string;
  monthsToLoad: MonthLoadTarget[];
}

export interface AggregatedCategoryStat {
  category: string;
  total: number;
  bh: number;
  nd: number;
  sharePct: number;
  techniqueCount: number;
}

export interface AggregatedTechniqueStat {
  category: string;
  name: string;
  total: number;
  bh: number;
  nd: number;
  sharePct: number;
}

export interface AggregatedDayStat {
  dateIso: string;
  dateLabel: string;
  dayOfWeek: string;
  total: number;
  bh: number;
  nd: number;
}

export interface MeetingTechniqueStatsBundle {
  granularity: MeetingReportGranularity;
  meetingDateIso: string;
  startDateIso: string;
  endDateIso: string;
  periodLabel: string;
  periodReason: string;
  totalCases: number;
  bhytCases: number;
  nhanDanCases: number;
  activeDaysCount: number;
  comparisonLabel?: string;
  comparisonTotalCases?: number;
  diffPercentage?: number;
  byCategory: AggregatedCategoryStat[];
  techniques: AggregatedTechniqueStat[];
  dailyBreakdown: AggregatedDayStat[];
}

export function normalizeVietnameseMatchText(input?: string | null): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeMeetingDateIso(rawDate?: string | null, fallbackIso?: string): string {
  const raw = String(rawDate || '').trim();
  const isoMatch = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const y = isoMatch[1];
    const m = isoMatch[2].padStart(2, '0');
    const d = isoMatch[3].padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const vnMatch = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (vnMatch) {
    const d = vnMatch[1].padStart(2, '0');
    const m = vnMatch[2].padStart(2, '0');
    const y = vnMatch[3];
    return `${y}-${m}-${d}`;
  }
  if (fallbackIso && /^\d{4}-\d{2}-\d{2}$/.test(fallbackIso)) {
    return fallbackIso;
  }
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return parts;
}

export function formatIsoToVNDate(isoDate: string): string {
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return isoDate;
  return `${m[3]}/${m[2]}/${m[1]}`;
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return isoDate;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export function getIsoWeekdayIndex(isoDate: string): number {
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return 1;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return dt.getUTCDay();
}

export function getIsoWeekdayNameVN(isoDate: string): string {
  return WEEKDAY_NAMES_VI[getIsoWeekdayIndex(isoDate)] || '';
}

export function listMonthsBetweenIsoDates(startIso: string, endIso: string): MonthLoadTarget[] {
  const sM = startIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const eM = endIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!sM || !eM) return [];
  let y = Number(sM[1]);
  let m = Number(sM[2]);
  const endY = Number(eM[1]);
  const endMo = Number(eM[2]);
  const out: MonthLoadTarget[] = [];
  let safety = 0;
  while ((y < endY || (y === endY && m <= endMo)) && safety < 36) {
    out.push({ year: y, monthNumber: m });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    safety += 1;
  }
  return out;
}

function enumerateIsoDates(startIso: string, endIso: string): string[] {
  if (!startIso || !endIso || startIso > endIso) return [];
  const dates: string[] = [];
  let cursor = startIso;
  let guard = 0;
  while (cursor <= endIso && guard < 400) {
    dates.push(cursor);
    cursor = shiftIsoDate(cursor, 1);
    guard += 1;
  }
  return dates;
}

export function parseReportCountNumber(val: unknown): number {
  if (typeof val === 'number') return Number.isFinite(val) && val > 0 ? val : 0;
  if (!val || val === 'LT') return 0;
  const parsed = parseInt(String(val).replace(/[^0-9]/g, ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function makeYearMonthKey(year: number, monthNumber: number): string {
  return `${year}-${String(monthNumber).padStart(2, '0')}`;
}

/**
 * Resolves whether a meeting requires daily, weekly (7 days prior), monthly, or yearly
 * technique statistics based on its title and scheduled date.
 */
export function detectMeetingReportPlan(
  meetingTitle: string,
  meetingDate?: string,
  fallbackTodayIso?: string
): MeetingReportPlan {
  const meetingDateIso = normalizeMeetingDateIso(meetingDate, fallbackTodayIso);
  const [yStr, mStr, dStr] = meetingDateIso.split('-');
  const mYear = Number(yStr);
  const mMonth = Number(mStr);
  const mDay = Number(dStr);
  const tNorm = normalizeVietnameseMatchText(meetingTitle);

  const hasDailyWord =
    /\b(hang ngay|giao ban ngay|giao ban sang|theo ngay|ngay \d{1,2})\b/.test(tNorm);
  const hasWeeklyWord =
    /\b(tuan|hang tuan|giao ban tuan|so ket tuan|bao cao tuan)\b/.test(tNorm);
  const hasMonthlyWord =
    /\b(thang|hang thang|giao ban thang|so ket thang|bao cao thang)\b/.test(tNorm);
  const hasYearlyWord =
    /\b(tong ket nam|giao ban nam|bao cao nam|hang nam|ca nam)\b/.test(tNorm) ||
    (/\bnam\s*(20\d{2})\b/.test(tNorm) && !hasMonthlyWord && !hasWeeklyWord && !hasDailyWord);

  // 1. Yearly meeting
  if (hasYearlyWord && !hasWeeklyWord && !hasMonthlyWord && !hasDailyWord) {
    const yearMatch = tNorm.match(/\b(20\d{2})\b/);
    let targetYear = yearMatch ? Number(yearMatch[1]) : mYear;
    if (!yearMatch && tNorm.includes('tong ket nam') && mMonth === 1 && mDay <= 15) {
      targetYear = mYear - 1;
    }
    const startDateIso = `${targetYear}-01-01`;
    const naturalEnd = `${targetYear}-12-31`;
    const dayBeforeMeeting = shiftIsoDate(meetingDateIso, -1);
    const endDateIso =
      targetYear < mYear
        ? naturalEnd
        : dayBeforeMeeting >= startDateIso
        ? dayBeforeMeeting
        : naturalEnd;

    const prevYear = targetYear - 1;
    const monthsToLoad = listMonthsBetweenIsoDates(startDateIso, endDateIso);

    return {
      granularity: 'year',
      meetingDateIso,
      startDateIso,
      endDateIso,
      comparisonStartIso: `${prevYear}-01-01`,
      comparisonEndIso: `${prevYear}-12-31`,
      periodLabel: `Năm ${targetYear} (${formatIsoToVNDate(startDateIso)} – ${formatIsoToVNDate(endDateIso)})`,
      periodReason: `Tên cuộc họp thuộc kỳ tổng kết/giao ban năm → tổng hợp chi tiết kỹ thuật năm ${targetYear}.`,
      monthsToLoad,
    };
  }

  // 2. Monthly meeting
  if (hasMonthlyWord && !hasWeeklyWord && !hasDailyWord) {
    const explicitMonthYear = tNorm.match(/\b0?(\d{1,2})\s*[\/\-]\s*(20\d{2})\b/);
    const explicitMonthWord = tNorm.match(/\b(?:thang|t)\s*0?(\d{1,2})\b/);

    let targetYear = mYear;
    let targetMonth = mMonth;

    if (explicitMonthYear) {
      const mo = Number(explicitMonthYear[1]);
      const yr = Number(explicitMonthYear[2]);
      if (mo >= 1 && mo <= 12) {
        targetMonth = mo;
        targetYear = yr;
      }
    } else if (explicitMonthWord) {
      const mo = Number(explicitMonthWord[1]);
      if (mo >= 1 && mo <= 12) {
        targetMonth = mo;
        if (mo > mMonth && mMonth <= 2) {
          targetYear = mYear - 1;
        }
      }
    } else if (mDay <= 10) {
      // Early-month briefing reviews the immediately completed calendar month
      targetMonth = mMonth === 1 ? 12 : mMonth - 1;
      targetYear = mMonth === 1 ? mYear - 1 : mYear;
    }

    const padM = String(targetMonth).padStart(2, '0');
    const maxDay = getDaysInMonth(`Tháng ${targetMonth}`, targetYear);
    const startDateIso = `${targetYear}-${padM}-01`;
    const monthEndIso = `${targetYear}-${padM}-${String(maxDay).padStart(2, '0')}`;
    const dayBeforeMeeting = shiftIsoDate(meetingDateIso, -1);
    const endDateIso =
      targetYear === mYear && targetMonth === mMonth && dayBeforeMeeting >= startDateIso
        ? dayBeforeMeeting
        : monthEndIso;

    const prevMonth = targetMonth === 1 ? 12 : targetMonth - 1;
    const prevYear = targetMonth === 1 ? targetYear - 1 : targetYear;
    const prevPadM = String(prevMonth).padStart(2, '0');
    const prevMaxDay = getDaysInMonth(`Tháng ${prevMonth}`, prevYear);
    const compStart = `${prevYear}-${prevPadM}-01`;
    const compEnd = `${prevYear}-${prevPadM}-${String(prevMaxDay).padStart(2, '0')}`;

    const monthsToLoad = listMonthsBetweenIsoDates(compStart, endDateIso);

    return {
      granularity: 'month',
      meetingDateIso,
      startDateIso,
      endDateIso,
      comparisonStartIso: compStart,
      comparisonEndIso: compEnd,
      periodLabel: `Tháng ${targetMonth}/${targetYear} (${formatIsoToVNDate(startDateIso)} – ${formatIsoToVNDate(endDateIso)})`,
      periodReason: `Tên cuộc họp thuộc kỳ giao ban tháng → tổng hợp chi tiết kỹ thuật Tháng ${targetMonth}/${targetYear}.`,
      monthsToLoad,
    };
  }

  // 3. Weekly meeting: 7 days prior to meeting date
  if (hasWeeklyWord) {
    const endDateIso = shiftIsoDate(meetingDateIso, -1);
    const startDateIso = shiftIsoDate(meetingDateIso, -7);
    const compEndIso = shiftIsoDate(meetingDateIso, -8);
    const compStartIso = shiftIsoDate(meetingDateIso, -14);

    return {
      granularity: 'week',
      meetingDateIso,
      startDateIso,
      endDateIso,
      comparisonStartIso: compStartIso,
      comparisonEndIso: compEndIso,
      periodLabel: `Tuần 7 ngày trước họp (${formatIsoToVNDate(startDateIso)} – ${formatIsoToVNDate(endDateIso)})`,
      periodReason: `Họp giao ban tuần → tổng hợp số liệu 7 ngày liên tiếp trước ngày họp (${formatIsoToVNDate(startDateIso)} – ${formatIsoToVNDate(endDateIso)}).`,
      monthsToLoad: listMonthsBetweenIsoDates(compStartIso, endDateIso),
    };
  }

  // 4. Daily meeting (default): nearest working day before meeting date
  const explicitDateMatch = tNorm.match(/\b0?(\d{1,2})\s*[\/\-]\s*0?(\d{1,2})(?:\s*[\/\-]\s*(20\d{2}))?\b/);
  let explicitDateIso: string | undefined;
  if (explicitDateMatch) {
    const ed = Number(explicitDateMatch[1]);
    const em = Number(explicitDateMatch[2]);
    const ey = explicitDateMatch[3] ? Number(explicitDateMatch[3]) : mYear;
    if (em >= 1 && em <= 12 && ed >= 1 && ed <= getDaysInMonth(`Tháng ${em}`, ey)) {
      explicitDateIso = `${ey}-${String(em).padStart(2, '0')}-${String(ed).padStart(2, '0')}`;
    }
  }

  const scanStartIso = shiftIsoDate(meetingDateIso, -31);
  const scanEndIso = shiftIsoDate(meetingDateIso, -1);
  const loadStart = explicitDateIso && explicitDateIso < scanStartIso ? shiftIsoDate(explicitDateIso, -7) : scanStartIso;

  return {
    granularity: 'day',
    meetingDateIso,
    explicitDateIso,
    startDateIso: explicitDateIso || scanEndIso,
    endDateIso: explicitDateIso || scanEndIso,
    periodLabel: explicitDateIso
      ? `${getIsoWeekdayNameVN(explicitDateIso)}, ${formatIsoToVNDate(explicitDateIso)}`
      : `Ngày làm việc gần nhất trước ${formatIsoToVNDate(meetingDateIso)}`,
    periodReason: explicitDateIso
      ? `Lấy số liệu theo ngày được nêu trong tên cuộc họp (${formatIsoToVNDate(explicitDateIso)}).`
      : `Họp giao ban hằng ngày → tự động tìm ngày làm việc gần nhất có số liệu trước ${formatIsoToVNDate(meetingDateIso)}.`,
    monthsToLoad: listMonthsBetweenIsoDates(loadStart, explicitDateIso || scanEndIso),
  };
}

function summarizeSingleIsoDate(
  itemsByYearMonth: Record<string, ArchivedCaseReportItem[]>,
  isoDate: string
): {
  total: number;
  bh: number;
  nd: number;
  byCategory: Map<string, { total: number; bh: number; nd: number; techniqueCount: number }>;
  services: Map<string, { category: string; name: string; total: number; bh: number; nd: number }>;
} {
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const byCategory = new Map<string, { total: number; bh: number; nd: number; techniqueCount: number }>();
  const services = new Map<string, { category: string; name: string; total: number; bh: number; nd: number }>();
  if (!m) {
    return { total: 0, bh: 0, nd: 0, byCategory, services };
  }
  const year = Number(m[1]);
  const monthNumber = Number(m[2]);
  const day = Number(m[3]);
  const items = itemsByYearMonth[makeYearMonthKey(year, monthNumber)] || [];

  let total = 0;
  let bhSum = 0;
  let ndSum = 0;

  for (const item of items) {
    const rawName = String(item?.name || '').trim();
    if (!rawName || !isValidServiceName(rawName)) continue;
    const cat = String(item?.category || 'Khác').trim() || 'Khác';
    const dayEntry = item?.dailyData?.[day] || (item?.dailyData as Record<string, any> | undefined)?.[String(day)];
    if (!dayEntry) continue;

    const bh = parseReportCountNumber(dayEntry.bh);
    const nd = parseReportCountNumber(dayEntry.nd);
    const rowTotal = bh + nd;
    if (rowTotal <= 0) continue;

    total += rowTotal;
    bhSum += bh;
    ndSum += nd;

    const catAcc = byCategory.get(cat) || { total: 0, bh: 0, nd: 0, techniqueCount: 0 };
    catAcc.total += rowTotal;
    catAcc.bh += bh;
    catAcc.nd += nd;
    catAcc.techniqueCount += 1;
    byCategory.set(cat, catAcc);

    const sKey = `${cat}|||${rawName}`;
    const sAcc = services.get(sKey) || { category: cat, name: rawName, total: 0, bh: 0, nd: 0 };
    sAcc.total += rowTotal;
    sAcc.bh += bh;
    sAcc.nd += nd;
    services.set(sKey, sAcc);
  }

  return { total, bh: bhSum, nd: ndSum, byCategory, services };
}

function aggregateDateRange(
  itemsByYearMonth: Record<string, ArchivedCaseReportItem[]>,
  startIso: string,
  endIso: string
): {
  totalCases: number;
  bhytCases: number;
  nhanDanCases: number;
  activeDaysCount: number;
  byCategory: AggregatedCategoryStat[];
  techniques: AggregatedTechniqueStat[];
  dailyBreakdown: AggregatedDayStat[];
} {
  const dates = enumerateIsoDates(startIso, endIso);
  const catMap = new Map<string, { total: number; bh: number; nd: number; techSet: Set<string> }>();
  const techMap = new Map<string, { category: string; name: string; total: number; bh: number; nd: number }>();
  const dailyBreakdown: AggregatedDayStat[] = [];

  let totalCases = 0;
  let bhytCases = 0;
  let nhanDanCases = 0;
  let activeDaysCount = 0;

  for (const iso of dates) {
    const daySum = summarizeSingleIsoDate(itemsByYearMonth, iso);
    if (daySum.total <= 0) continue;

    activeDaysCount += 1;
    totalCases += daySum.total;
    bhytCases += daySum.bh;
    nhanDanCases += daySum.nd;

    dailyBreakdown.push({
      dateIso: iso,
      dateLabel: formatIsoToVNDate(iso),
      dayOfWeek: getIsoWeekdayNameVN(iso),
      total: daySum.total,
      bh: daySum.bh,
      nd: daySum.nd,
    });

    daySum.services.forEach((svc, sKey) => {
      const prevSvc = techMap.get(sKey) || {
        category: svc.category,
        name: svc.name,
        total: 0,
        bh: 0,
        nd: 0,
      };
      prevSvc.total += svc.total;
      prevSvc.bh += svc.bh;
      prevSvc.nd += svc.nd;
      techMap.set(sKey, prevSvc);

      const prevCat = catMap.get(svc.category) || {
        total: 0,
        bh: 0,
        nd: 0,
        techSet: new Set<string>(),
      };
      prevCat.total += svc.total;
      prevCat.bh += svc.bh;
      prevCat.nd += svc.nd;
      prevCat.techSet.add(svc.name);
      catMap.set(svc.category, prevCat);
    });
  }

  const byCategory: AggregatedCategoryStat[] = Array.from(catMap.entries())
    .map(([category, v]) => ({
      category,
      total: v.total,
      bh: v.bh,
      nd: v.nd,
      sharePct: totalCases > 0 ? Number(((v.total / totalCases) * 100).toFixed(1)) : 0,
      techniqueCount: v.techSet.size,
    }))
    .sort((a, b) => b.total - a.total);

  const techniques: AggregatedTechniqueStat[] = Array.from(techMap.values())
    .map((t) => ({
      ...t,
      sharePct: totalCases > 0 ? Number(((t.total / totalCases) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.total - a.total);

  return {
    totalCases,
    bhytCases,
    nhanDanCases,
    activeDaysCount,
    byCategory,
    techniques,
    dailyBreakdown,
  };
}

function findNearestWorkingDayFallback(meetingDateIso: string): string {
  for (let offset = 1; offset <= 7; offset++) {
    const candidate = shiftIsoDate(meetingDateIso, -offset);
    const dow = getIsoWeekdayIndex(candidate);
    if (dow !== 0 && dow !== 6) {
      return candidate;
    }
  }
  return shiftIsoDate(meetingDateIso, -1);
}

/**
 * Aggregates full "CHI TIẾT CÁC KỸ THUẬT THỰC HIỆN" statistics matching the meeting plan.
 */
export function aggregateTechniqueStatsForPlan(
  itemsByYearMonth: Record<string, ArchivedCaseReportItem[]>,
  plan: MeetingReportPlan
): MeetingTechniqueStatsBundle {
  if (plan.granularity === 'day') {
    let targetDayIso = plan.explicitDateIso;

    if (!targetDayIso) {
      // Nearest prior day strictly before meetingDateIso that has recorded technique cases (> 0)
      for (let offset = 1; offset <= 31; offset++) {
        const candidate = shiftIsoDate(plan.meetingDateIso, -offset);
        const sum = summarizeSingleIsoDate(itemsByYearMonth, candidate);
        if (sum.total > 0) {
          targetDayIso = candidate;
          break;
        }
      }

      // Calendar fallback when archive has zero recorded days in the prior 31 days
      if (!targetDayIso) {
        targetDayIso = findNearestWorkingDayFallback(plan.meetingDateIso);
      }
    }

    // Find prior comparison day strictly before targetDayIso
    let comparisonIso: string | undefined;
    let comparisonTotal = 0;
    for (let offset = 1; offset <= 14; offset++) {
      const candidate = shiftIsoDate(targetDayIso, -offset);
      const sum = summarizeSingleIsoDate(itemsByYearMonth, candidate);
      if (sum.total > 0) {
        comparisonIso = candidate;
        comparisonTotal = sum.total;
        break;
      }
    }

    const agg = aggregateDateRange(itemsByYearMonth, targetDayIso, targetDayIso);
    const dowName = getIsoWeekdayNameVN(targetDayIso);
    const vnDate = formatIsoToVNDate(targetDayIso);

    const diffPercentage =
      comparisonTotal > 0 && agg.totalCases > 0
        ? Number((((agg.totalCases - comparisonTotal) / comparisonTotal) * 100).toFixed(1))
        : undefined;

    return {
      granularity: 'day',
      meetingDateIso: plan.meetingDateIso,
      startDateIso: targetDayIso,
      endDateIso: targetDayIso,
      periodLabel: `${dowName}, ngày ${vnDate}`,
      periodReason: plan.explicitDateIso
        ? plan.periodReason
        : `Họp giao ban hằng ngày → lấy số liệu ngày làm việc gần nhất trước ngày họp (${dowName}, ${vnDate}).`,
      ...agg,
      comparisonLabel: comparisonIso
        ? `${getIsoWeekdayNameVN(comparisonIso)}, ${formatIsoToVNDate(comparisonIso)}`
        : undefined,
      comparisonTotalCases: comparisonTotal > 0 ? comparisonTotal : undefined,
      diffPercentage,
    };
  }

  // Week / Month / Year aggregation
  const agg = aggregateDateRange(itemsByYearMonth, plan.startDateIso, plan.endDateIso);
  let comparisonLabel: string | undefined;
  let comparisonTotalCases: number | undefined;
  let diffPercentage: number | undefined;

  if (plan.comparisonStartIso && plan.comparisonEndIso) {
    const compAgg = aggregateDateRange(
      itemsByYearMonth,
      plan.comparisonStartIso,
      plan.comparisonEndIso
    );
    if (compAgg.totalCases > 0) {
      comparisonTotalCases = compAgg.totalCases;
      comparisonLabel = `${formatIsoToVNDate(plan.comparisonStartIso)} – ${formatIsoToVNDate(plan.comparisonEndIso)}`;
      if (agg.totalCases > 0) {
        diffPercentage = Number(
          (((agg.totalCases - compAgg.totalCases) / compAgg.totalCases) * 100).toFixed(1)
        );
      }
    }
  }

  return {
    granularity: plan.granularity,
    meetingDateIso: plan.meetingDateIso,
    startDateIso: plan.startDateIso,
    endDateIso: plan.endDateIso,
    periodLabel: plan.periodLabel,
    periodReason: plan.periodReason,
    ...agg,
    comparisonLabel,
    comparisonTotalCases,
    diffPercentage,
  };
}
