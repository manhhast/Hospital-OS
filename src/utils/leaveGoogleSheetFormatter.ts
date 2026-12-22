import type { AttendanceLeaveRequest } from '../types/attendance';
import type { LeaveRequest, StaffProfile } from '../types/hospital';
import { formatUniqueUnitLabel } from './roomDisplay';
import { getInactiveStaffMatchers } from './staffStatus';
import { deduplicateCalendarLeaveRequests } from './leaveDeduplication';

const DEFAULT_VN_TIMEZONE = 'Asia/Ho_Chi_Minh';

function getTodayIsoInTimeZone(nowDate: Date, timeZone: string): {
  todayIso: string;
  year: number;
  month: number;
  day: number;
} {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(nowDate);
    const y = Number(parts.find((p) => p.type === 'year')?.value);
    const m = Number(parts.find((p) => p.type === 'month')?.value);
    const d = Number(parts.find((p) => p.type === 'day')?.value);
    if (Number.isInteger(y) && Number.isInteger(m) && Number.isInteger(d)) {
      return {
        todayIso: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        year: y,
        month: m,
        day: d,
      };
    }
  } catch {
    // Fallback to local date if invalid timezone
  }
  const y = nowDate.getFullYear();
  const m = nowDate.getMonth() + 1;
  const d = nowDate.getDate();
  return {
    todayIso: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    year: y,
    month: m,
    day: d,
  };
}

export const REPORT_WORKBOOK_TITLE_PREFIX = 'Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm';
export const DEFAULT_LEAVE_WORKBOOK_TITLE = 'Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm 2026';
export const LEAVE_SCHEDULE_SPREADSHEET_TITLE = DEFAULT_LEAVE_WORKBOOK_TITLE;
export const LEAVE_SHEET_TAB_MAIN = 'Lịch đăng ký nghỉ';
export const DEFAULT_SHARED_REPORT_SPREADSHEET_ID =
  '1n7yQQmninnDTVNtIZqCzUEiAI1jRHSj4VTr7pVs3KMM';
export const DEFAULT_SHARED_REPORT_SPREADSHEET_URL =
  'https://docs.google.com/spreadsheets/d/1n7yQQmninnDTVNtIZqCzUEiAI1jRHSj4VTr7pVs3KMM/edit?usp=sharing';

export function getReportWorkbookTitleForYear(year: number): string {
  const safeYear = Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : 2026;
  return `${REPORT_WORKBOOK_TITLE_PREFIX} ${safeYear}`;
}

const WEEKDAY_SHORT_VN = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'] as const;
const WEEKDAY_FULL_VN = [
  'Chủ Nhật',
  'Thứ 2',
  'Thứ 3',
  'Thứ 4',
  'Thứ 5',
  'Thứ 6',
  'Thứ 7',
] as const;

export interface SheetTabValuesPayload {
  tabTitle: string;
  orientation?: 'horizontal_dates' | 'vertical_dates';
  values: (string | number)[][];
  totalCols: number;
  totalRows: number;
  matrixColCount: number;
  headerRowCount: number;
  matrixHeaderRow1Index?: number;
  matrixHeaderRow2Index?: number;
  frozenColumnCount: number;
  weekendColIndices?: number[];
  weekendRowIndices?: number[];
  leaveCellCoords?: Array<{ rowIndex: number; colIndex: number; symbol: string }>;
  summaryRowIndex?: number;
  detailTitleRowIndex?: number;
  detailHeaderRowIndex?: number;
  detailColCount?: number;
  colWidths?: Array<{ colIndex: number; pixelSize: number }>;
  mergeTitleCols?: number;
}

export interface BuiltLeaveScheduleSheetWorkbook {
  year: number;
  month: number;
  workbookTitle: string;
  syncedStaffCount: number;
  syncedApprovedRequestsCount: number;
  pendingCount: number;
  tabs: SheetTabValuesPayload[];
}

function parseFlexibleDateLocal(raw?: string): Date | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const dt = new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const vnMatch = trimmed.match(/^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})/);
  if (vnMatch) {
    const dt = new Date(Number(vnMatch[3]), Number(vnMatch[2]) - 1, Number(vnMatch[1]));
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const fallback = new Date(trimmed);
  if (Number.isNaN(fallback.getTime())) return null;
  return new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate());
}

function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatVnDateShort(raw?: string): string {
  const dt = parseFlexibleDateLocal(raw);
  if (!dt) return raw || '—';
  return `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(
    2,
    '0'
  )}/${dt.getFullYear()}`;
}

export function formatDayWithWeekdayHeader(year: number, month: number, day: number): {
  iso: string;
  ddMm: string;
  shortWeekday: string;
  compactHeader: string;
  fullHeader: string;
  isWeekend: boolean;
} {
  const dt = new Date(year, month - 1, day);
  const dow = dt.getDay();
  const dd = String(day).padStart(2, '0');
  const mm = String(month).padStart(2, '0');
  return {
    iso: toIsoDate(dt),
    ddMm: `${dd}/${mm}`,
    shortWeekday: dow === 0 ? 'CN' : WEEKDAY_FULL_VN[dow],
    compactHeader: `${dd}/${mm} (${WEEKDAY_SHORT_VN[dow]})`,
    fullHeader: `${dd}/${mm}/${year} (${WEEKDAY_FULL_VN[dow]})`,
    isWeekend: dow === 0 || dow === 6,
  };
}

function mapAttendanceCategoryToLeaveType(
  cat: AttendanceLeaveRequest['leaveCategory'],
  symbolCode?: string
): LeaveRequest['leaveType'] {
  if (cat === 'annual_leave') return 'Phép năm';
  if (cat === 'sick_leave') return 'Nghỉ ốm';
  if (cat === 'maternity') return 'Nghỉ thai sản';
  if (cat === 'unpaid_leave') return 'Nghỉ không lương';
  if (symbolCode?.toUpperCase() === 'H') return 'Học tập';
  if (cat === 'compensatory_leave') return 'Nghỉ không lương';
  return 'Phép năm';
}

function getLeaveSymbolCode(leave: LeaveRequest): string {
  switch (leave.leaveType) {
    case 'Phép năm':
      return 'P';
    case 'Nghỉ ốm':
      return 'Ô';
    case 'Nghỉ thai sản':
      return 'TS';
    case 'Học tập':
      return 'H';
    case 'Nghỉ không lương':
      return 'O';
    default:
      return 'P';
  }
}

export function normalizeUnifiedLeaveRequests(params: {
  hrLeaveRequests?: LeaveRequest[];
  attendanceLeaveRequests?: AttendanceLeaveRequest[];
  profiles: StaffProfile[];
}): LeaveRequest[] {
  const { hrLeaveRequests = [], attendanceLeaveRequests = [], profiles } = params;
  const profileMap = new Map<string, StaffProfile>();
  profiles.forEach((p) => profileMap.set(p.userId, p));

  const map = new Map<string, LeaveRequest>();
  for (const attReq of attendanceLeaveRequests) {
    if (attReq.status === 'Cancelled' || attReq.status === 'Draft') continue;
    const sortedDates = [...(attReq.dates || [])].sort((a, b) => a.date.localeCompare(b.date));
    const startDate = sortedDates[0]?.date || `${attReq.year}-01-01`;
    const endDate = sortedDates[sortedDates.length - 1]?.date || startDate;
    const staff = profileMap.get(attReq.userId);
    const status: LeaveRequest['status'] =
      attReq.status === 'Approved'
        ? 'Đã phê duyệt'
        : attReq.status === 'Rejected'
          ? 'Từ chối'
          : 'Chờ duyệt';

    const halfEntry = (attReq.dates || []).find(
      (d) => d.duration === 'half_morning' || d.duration === 'half_afternoon'
    );
    const durationType: LeaveRequest['durationType'] = halfEntry
      ? halfEntry.duration
      : Number(attReq.totalDays) > 0 && Number(attReq.totalDays) % 1 !== 0
        ? 'half_morning'
        : 'full';

    map.set(attReq.id, {
      id: attReq.id,
      userId: attReq.userId,
      userName: attReq.userName || staff?.fullName || attReq.userId,
      userRole: staff?.title || attReq.department || 'Nhân viên',
      leaveType: mapAttendanceCategoryToLeaveType(attReq.leaveCategory, attReq.symbolCode),
      startDate,
      endDate,
      totalDays: attReq.totalDays || sortedDates.length || 1,
      durationType,
      dates: attReq.dates,
      reason: attReq.reason || '',
      substituteUserId: attReq.substituteUserId,
      substituteUserName: attReq.substituteUserName,
      status,
      approvedBy: attReq.reviewedByName,
      createdAt: attReq.createdAt || new Date().toISOString(),
    });
  }

  for (const lr of hrLeaveRequests) {
    if (!map.has(lr.id)) {
      map.set(lr.id, lr);
    }
  }

  return deduplicateCalendarLeaveRequests(Array.from(map.values())).sort((a, b) =>
    (a.startDate || '').localeCompare(b.startDate || '')
  );
}

function normalizeStaffNameForKey(raw?: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[.,;:!?()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchShortUnitKeyword(raw?: string): string | null {
  const norm = normalizeStaffNameForKey(raw)
    .replace(/[-/\\•·–]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return null;

  if (norm.includes('noi soi')) return 'Nội Soi';
  if (norm.includes('sieu am')) return 'Siêu Âm';
  if (norm.includes('dien tim') || norm.includes('dien tam do') || /\becg\b/.test(norm)) {
    return 'Điện tim';
  }
  if (
    norm.includes('xet nghiem') ||
    norm.includes('sinh hoa') ||
    norm.includes('huyet hoc') ||
    norm.includes('vi sinh') ||
    norm.includes('mien dich') ||
    norm.includes('giai phau benh') ||
    norm.includes('lay mau')
  ) {
    return 'Xét Nghiệm';
  }
  if (
    norm.includes('clvt') ||
    norm.includes('cat lop') ||
    norm.includes('msct') ||
    /\bct\b/.test(norm)
  ) {
    if (
      norm.includes('x quang') &&
      !norm.includes('cat lop') &&
      !norm.includes('clvt') &&
      !norm.includes('msct')
    ) {
      return 'X quang';
    }
    return 'CLVT';
  }
  if (norm.includes('x quang') || norm.includes('xquang') || /\bxq\b/.test(norm)) {
    return 'X quang';
  }
  return null;
}

export function formatCompactUnitLabel(params: {
  room?: string;
  departmentSection?: string;
  fallbackRole?: string;
}): string {
  const candidates = [params.room, params.departmentSection, params.fallbackRole];
  for (const cand of candidates) {
    const matched = matchShortUnitKeyword(cand);
    if (matched) return matched;
  }
  return (
    formatUniqueUnitLabel([params.room, params.departmentSection]) ||
    params.fallbackRole ||
    'Khoa CLS'
  );
}

function buildStaffLookupIndexes(profiles: StaffProfile[]): {
  byId: Map<string, StaffProfile>;
  byNormName: Map<string, StaffProfile>;
} {
  const byId = new Map<string, StaffProfile>();
  const byNormName = new Map<string, StaffProfile>();
  for (const p of profiles) {
    if (p.userId) byId.set(p.userId, p);
    const norm = normalizeStaffNameForKey(p.fullName);
    if (norm && !byNormName.has(norm)) {
      byNormName.set(norm, p);
    }
  }
  return { byId, byNormName };
}

function stripTrailingNamePunctuation(raw?: string): string {
  return String(raw || '').replace(/[.,;:!?]+$/g, '').trim();
}

function resolveCanonicalStaffIdentity(
  leave: Pick<LeaveRequest, 'userId' | 'userName'>,
  indexes: { byId: Map<string, StaffProfile>; byNormName: Map<string, StaffProfile> }
): { staffKey: string; profile?: StaffProfile; displayName: string } {
  const byId = leave.userId ? indexes.byId.get(leave.userId) : undefined;
  const normName = normalizeStaffNameForKey(leave.userName);
  const matchedProfile = byId || (normName ? indexes.byNormName.get(normName) : undefined);
  const staffKey = matchedProfile?.userId || (normName ? `name:${normName}` : leave.userId);
  return {
    staffKey,
    profile: matchedProfile,
    displayName:
      stripTrailingNamePunctuation(matchedProfile?.fullName) ||
      stripTrailingNamePunctuation(leave.userName) ||
      leave.userId,
  };
}

function resolveLeaveDayEntriesMap(params: {
  approvedLeaves: LeaveRequest[];
  attendanceLeaveRequests?: AttendanceLeaveRequest[];
  staffIndexes: { byId: Map<string, StaffProfile>; byNormName: Map<string, StaffProfile> };
}): Map<string, Map<string, string>> {
  const { approvedLeaves, attendanceLeaveRequests = [], staffIndexes } = params;
  const attById = new Map<string, AttendanceLeaveRequest>();
  attendanceLeaveRequests.forEach((r) => attById.set(r.id, r));

  const perStaffDates = new Map<string, Map<string, string>>();

  for (const leave of approvedLeaves) {
    const { staffKey } = resolveCanonicalStaffIdentity(leave, staffIndexes);
    if (!perStaffDates.has(staffKey)) {
      perStaffDates.set(staffKey, new Map<string, string>());
    }
    const dayMap = perStaffDates.get(staffKey)!;

    const resolveSheetCellSymbol = (
      fullCode: string,
      duration?: string,
      weight?: number
    ): string => {
      if (duration === 'half_morning') return 'S';
      if (duration === 'half_afternoon') return 'C';
      if ((weight !== undefined && weight < 1) || (duration && duration !== 'full')) {
        return leave.durationType === 'half_afternoon' ? 'C' : 'S';
      }
      return fullCode;
    };

    const attMatch = attById.get(leave.id);
    if (attMatch && Array.isArray(attMatch.dates) && attMatch.dates.length > 0) {
      const mappedFullCode = getLeaveSymbolCode(leave);
      const rawAttCode = (attMatch.symbolCode || '').trim();
      const baseCode =
        mappedFullCode === 'O' || !rawAttCode || rawAttCode.toUpperCase() === 'KL'
          ? mappedFullCode
          : rawAttCode;
      for (const d of attMatch.dates) {
        if (!d.date) continue;
        const cellCode = resolveSheetCellSymbol(baseCode, d.duration, d.weight);
        const existing = dayMap.get(d.date);
        dayMap.set(d.date, existing && existing !== cellCode ? `${existing}/${cellCode}` : cellCode);
      }
      continue;
    }

    const code = getLeaveSymbolCode(leave);
    if (Array.isArray(leave.dates) && leave.dates.length > 0) {
      for (const d of leave.dates) {
        if (!d.date) continue;
        const cellCode = resolveSheetCellSymbol(code, d.duration, d.weight);
        const existing = dayMap.get(d.date);
        dayMap.set(d.date, existing && existing !== cellCode ? `${existing}/${cellCode}` : cellCode);
      }
      continue;
    }

    const start = parseFlexibleDateLocal(leave.startDate);
    const end = parseFlexibleDateLocal(leave.endDate) || start;
    if (!start || !end) continue;
    const from = start <= end ? start : end;
    const to = start <= end ? end : start;
    const fromIso = toIsoDate(from);
    const toIso = toIsoDate(to);
    const hasFractionalHalf =
      (leave.durationType && leave.durationType !== 'full') ||
      (Number(leave.totalDays) > 0 && Number(leave.totalDays) % 1 !== 0);

    const cursor = new Date(from.getFullYear(), from.getMonth(), from.getDate());
    let guard = 0;
    while (cursor <= to && guard < 366) {
      const iso = toIsoDate(cursor);
      const isHalfCell =
        hasFractionalHalf && (fromIso === toIso || iso === toIso);
      const cellCode = isHalfCell
        ? leave.durationType === 'half_afternoon'
          ? 'C'
          : 'S'
        : code;
      const existing = dayMap.get(iso);
      dayMap.set(iso, existing && existing !== cellCode ? `${existing}/${cellCode}` : cellCode);
      cursor.setDate(cursor.getDate() + 1);
      guard++;
    }
  }

  return perStaffDates;
}

function doesLeaveOverlapRange(
  leave: LeaveRequest,
  attMatch: AttendanceLeaveRequest | undefined,
  rangeStartIso: string,
  rangeEndIso: string
): boolean {
  if (attMatch && Array.isArray(attMatch.dates) && attMatch.dates.length > 0) {
    return attMatch.dates.some(
      (d) => Boolean(d.date) && d.date >= rangeStartIso && d.date <= rangeEndIso
    );
  }
  const start = parseFlexibleDateLocal(leave.startDate);
  const end = parseFlexibleDateLocal(leave.endDate) || start;
  if (!start || !end) return false;
  const fromIso = toIsoDate(start <= end ? start : end);
  const toIso = toIsoDate(start <= end ? end : start);
  return toIso >= rangeStartIso && fromIso <= rangeEndIso;
}

/**
 * Builds the single "Lịch đăng ký nghỉ" sheet tab placed inside
 * the "Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm {year}" Google Spreadsheet:
 * - Fixed left columns (STT, Họ và tên, Phòng/Bộ phận, Tổng)
 * - Horizontal 2-row date header (dd/mm on row 4 + Thứ on row 5)
 *   spanning from the current date (today) through the last registered approved leave date.
 */
export function buildLeaveScheduleWorkbookData(params: {
  year: number;
  month: number;
  leaveRequests: LeaveRequest[];
  attendanceLeaveRequests?: AttendanceLeaveRequest[];
  profiles: StaffProfile[];
  nowDate?: Date;
  timeZone?: string;
}): BuiltLeaveScheduleSheetWorkbook {
  const {
    year,
    month,
    leaveRequests,
    attendanceLeaveRequests = [],
    profiles,
    nowDate = new Date(),
    timeZone = DEFAULT_VN_TIMEZONE,
  } = params;

  const inactiveMatchers = getInactiveStaffMatchers(profiles);
  const staffIndexes = buildStaffLookupIndexes(profiles);

  const activeLeaves = leaveRequests.filter(
    (req) =>
      !inactiveMatchers.ids.has(req.userId) &&
      !inactiveMatchers.names.has((req.userName || '').trim().toLowerCase()) &&
      !inactiveMatchers.names.has(normalizeStaffNameForKey(req.userName))
  );

  const approvedLeaves = activeLeaves
    .filter((req) => req.status === 'Đã phê duyệt')
    .sort((a, b) => (a.startDate || '').localeCompare(b.startDate || ''));

  const pendingCount = activeLeaves.filter((req) => req.status === 'Chờ duyệt').length;

  const attById = new Map<string, AttendanceLeaveRequest>();
  attendanceLeaveRequests.forEach((r) => attById.set(r.id, r));

  const perStaffDates = resolveLeaveDayEntriesMap({
    approvedLeaves,
    attendanceLeaveRequests,
    staffIndexes,
  });

  const vnToday = getTodayIsoInTimeZone(nowDate, timeZone);
  const normalizedToday = new Date(vnToday.year, vnToday.month - 1, vnToday.day);
  const todayIso = vnToday.todayIso;

  let latestRegisteredIso = '';
  for (const dayMap of perStaffDates.values()) {
    for (const iso of dayMap.keys()) {
      if (iso >= todayIso && iso > latestRegisteredIso) {
        latestRegisteredIso = iso;
      }
    }
  }

  const hasUpcomingDates = Boolean(latestRegisteredIso);
  const rangeStartIso = todayIso;
  const rangeEndIso = latestRegisteredIso || todayIso;

  const startDt = parseFlexibleDateLocal(rangeStartIso) || normalizedToday;
  const endDt = parseFlexibleDateLocal(rangeEndIso) || startDt;
  const dayColumns: ReturnType<typeof formatDayWithWeekdayHeader>[] = [];
  {
    const cursor = new Date(startDt.getFullYear(), startDt.getMonth(), startDt.getDate());
    while (cursor <= endDt && dayColumns.length < 366) {
      dayColumns.push(
        formatDayWithWeekdayHeader(cursor.getFullYear(), cursor.getMonth() + 1, cursor.getDate())
      );
      cursor.setDate(cursor.getDate() + 1);
    }
  }
  const effectiveRangeEndIso = dayColumns[dayColumns.length - 1]?.iso || rangeEndIso;

  interface EmployeeMonthEntry {
    staffKey: string;
    fullName: string;
    unitLabel: string;
    leaveTypesLabel: string;
    monthDaysWeight: number;
    dayCells: Record<string, string>;
  }

  const employeeEntriesMap = new Map<string, EmployeeMonthEntry>();
  const leaveTypesByStaff = new Map<string, Set<string>>();

  for (const leave of approvedLeaves) {
    const { staffKey, profile, displayName } = resolveCanonicalStaffIdentity(leave, staffIndexes);
    const dayMap = perStaffDates.get(staffKey);
    if (!dayMap) continue;

    const rangeDayEntries = Array.from(dayMap.entries()).filter(
      ([iso]) => iso >= rangeStartIso && iso <= effectiveRangeEndIso
    );
    if (rangeDayEntries.length === 0) continue;

    if (!leaveTypesByStaff.has(staffKey)) {
      leaveTypesByStaff.set(staffKey, new Set<string>());
    }
    leaveTypesByStaff.get(staffKey)!.add(leave.leaveType);

    if (!employeeEntriesMap.has(staffKey)) {
      const unitLabel = formatCompactUnitLabel({
        room: profile?.room,
        departmentSection: profile?.departmentSection,
        fallbackRole: leave.userRole,
      });
      const dayCells: Record<string, string> = {};
      let monthDaysWeight = 0;
      for (const [iso, code] of rangeDayEntries) {
        dayCells[iso] = code;
        const upperCode = code.trim().toUpperCase();
        if (upperCode === 'S' || upperCode === 'C' || /^1\/2[^/]+$/i.test(upperCode)) {
          monthDaysWeight += 0.5;
        } else if (upperCode === 'S/C' || upperCode === 'C/S') {
          monthDaysWeight += 1;
        } else {
          monthDaysWeight += 1;
        }
      }
      employeeEntriesMap.set(staffKey, {
        staffKey,
        fullName: displayName,
        unitLabel,
        leaveTypesLabel: Array.from(leaveTypesByStaff.get(staffKey)!).join(', '),
        monthDaysWeight,
        dayCells,
      });
    } else {
      const existing = employeeEntriesMap.get(staffKey)!;
      existing.leaveTypesLabel = Array.from(leaveTypesByStaff.get(staffKey)!).join(', ');
    }
  }

  const employeeEntries = Array.from(employeeEntriesMap.values()).sort((a, b) =>
    a.fullName.localeCompare(b.fullName, 'vi')
  );

  const upcomingApprovedLeaves = approvedLeaves.filter((l) =>
    doesLeaveOverlapRange(l, attById.get(l.id), rangeStartIso, effectiveRangeEndIso)
  );

  const syncedTimeLabel = nowDate.toLocaleString('vi-VN', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const rangeStartShort = formatVnDateShort(rangeStartIso);
  const rangeEndShort = formatVnDateShort(effectiveRangeEndIso);

  const employeeRows =
    employeeEntries.length > 0
      ? employeeEntries
      : [
          {
            staffKey: 'empty',
            fullName: `(Chưa có nhân sự đăng ký nghỉ từ ngày ${rangeStartShort})`,
            unitLabel: '',
            leaveTypesLabel: '',
            monthDaysWeight: 0,
            dayCells: {},
          },
        ];

  const fixedMatrixCols = 4; // Col A: STT, Col B: Họ và tên, Col C: Phòng / Bộ phận, Col D: Tổng
  const matrixColCount = fixedMatrixCols + dayColumns.length;
  const totalCols = matrixColCount;

  const padRow = (cells: (string | number)[]): (string | number)[] => {
    const out = [...cells];
    while (out.length < totalCols) out.push('');
    return out;
  };

  // Rows 0..2: Banner, metadata, legend;
  // Row 3: Date horizontal bar (dd/mm); Row 4: Weekday subheader bar (Thứ 2..CN)
  const matrixHeaderRow1Index = 3;
  const matrixHeaderRow2Index = 4;
  const bannerRangeText = hasUpcomingDates
    ? `TỪ ${rangeStartShort} ĐẾN ${rangeEndShort}`
    : `TỪ ${rangeStartShort}`;
  const values: (string | number)[][] = [
    padRow([`LỊCH ĐĂNG KÝ NGHỈ KHOA CẬN LÂM SÀNG — ${bannerRangeText}`]),
    padRow([
      `Cập nhật tự động lúc: ${syncedTimeLabel} · Nhân sự có lịch nghỉ (${rangeStartShort} – ${rangeEndShort}): ${employeeEntries.length} người · Số đơn hiệu lực: ${upcomingApprovedLeaves.length} đơn${pendingCount > 0 ? ` · Chờ duyệt: ${pendingCount}` : ''}`,
    ]),
    padRow([
      'Ký hiệu: P = Phép năm · S = Nghỉ sáng · C = Nghỉ chiều · Ô = Nghỉ ốm · TS = Thai sản · H = Học tập/CME · NB = Nghỉ bù · O = Nghỉ không lương',
    ]),
    padRow(['STT', 'Họ và tên', 'Phòng / Bộ phận', 'Tổng', ...dayColumns.map((d) => d.ddMm)]),
    padRow(['', '', '', '', ...dayColumns.map((d) => d.shortWeekday)]),
  ];

  const weekendColIndices: number[] = [];
  dayColumns.forEach((d, dayIdx) => {
    if (d.isWeekend) weekendColIndices.push(fixedMatrixCols + dayIdx);
  });

  const leaveCellCoords: Array<{ rowIndex: number; colIndex: number; symbol: string }> = [];
  const totalMonthDaysSum = employeeEntries.reduce((acc, e) => acc + e.monthDaysWeight, 0);
  const dayOffCounts = new Array<number>(dayColumns.length).fill(0);

  employeeRows.forEach((emp, empIdx) => {
    const rowIndex = values.length;
    const isPlaceholder = emp.staffKey === 'empty';
    const dayValues = dayColumns.map((d, dayIdx) => {
      const code = emp.dayCells[d.iso] || '';
      if (code) {
        dayOffCounts[dayIdx] += 1;
        leaveCellCoords.push({
          rowIndex,
          colIndex: fixedMatrixCols + dayIdx,
          symbol: code,
        });
      }
      return code;
    });

    values.push(
      padRow([
        isPlaceholder ? '—' : empIdx + 1,
        emp.fullName,
        emp.unitLabel,
        emp.monthDaysWeight > 0 ? emp.monthDaysWeight : '',
        ...dayValues,
      ])
    );
  });

  const summaryRowIndex = values.length;
  values.push(
    padRow([
      '',
      'TỔNG SỐ NV NGHỈ THEO NGÀY',
      '',
      totalMonthDaysSum > 0 ? totalMonthDaysSum : 0,
      ...dayOffCounts.map((cnt) => (cnt > 0 ? cnt : '')),
    ])
  );

  // Compact column widths for horizontal day headers (dd/mm + Thứ) & fixed employee list columns
  const colWidths: Array<{ colIndex: number; pixelSize: number }> = [];
  for (let c = 0; c < totalCols; c++) {
    if (c === 0) {
      colWidths.push({ colIndex: 0, pixelSize: 46 });
    } else if (c === 1) {
      colWidths.push({ colIndex: 1, pixelSize: 185 });
    } else if (c === 2) {
      colWidths.push({ colIndex: 2, pixelSize: 108 });
    } else if (c === 3) {
      colWidths.push({ colIndex: 3, pixelSize: 58 });
    } else {
      colWidths.push({ colIndex: c, pixelSize: 56 });
    }
  }

  return {
    year,
    month,
    workbookTitle: getReportWorkbookTitleForYear(year),
    syncedStaffCount: employeeEntries.length,
    syncedApprovedRequestsCount: upcomingApprovedLeaves.length,
    pendingCount,
    tabs: [
      {
        tabTitle: LEAVE_SHEET_TAB_MAIN,
        orientation: 'horizontal_dates',
        values,
        totalCols,
        totalRows: values.length,
        matrixColCount,
        headerRowCount: 5,
        matrixHeaderRow1Index,
        matrixHeaderRow2Index,
        frozenColumnCount: fixedMatrixCols,
        weekendColIndices,
        leaveCellCoords,
        summaryRowIndex,
        colWidths,
        mergeTitleCols: matrixColCount,
      },
    ],
  };
}

export const RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE = `/**
 * ============================================================================
 * CLS WorkHub - Google Apps Script Web App TỔNG HỢP (Phiên bản 2026.12.2)
 * Dùng chung 1 URL duy nhất cho cả 2 phân hệ:
 *   1) Báo cáo & Thống kê: ping, get_sheets_and_values, ensure_sheets, batch_write, doGet
 *   2) Lịch đăng ký nghỉ:  sync_leave_schedule (chỉ cập nhật riêng tab lịch nghỉ)
 *
 * HƯỚNG DẪN TRIỂN KHAI TRÊN GOOGLE SHEET:
 *   1. Mở Google Sheet -> Tiện ích mở rộng -> Apps Script.
 *   2. Xóa toàn bộ mã cũ, dán toàn bộ mã này vào trình soạn thảo -> nhấn Lưu (Ctrl+S).
 *   3. Triển khai lần đầu:
 *      Triển khai -> Triển khai mới -> Loại: Ứng dụng web
 *      - Thực thi với tư cách: Tôi (Me)
 *      - Ai có quyền truy cập: Bất kỳ ai (Anyone)
 *   4. Nếu ĐÃ CÓ URL Apps Script cũ và muốn nâng cấp (giữ nguyên URL đang dùng):
 *      Triển khai -> Quản lý các triển khai -> Chỉnh sửa (biểu tượng bút chì)
 *      -> Phiên bản: Chọn "Phiên bản mới" -> Triển khai.
 *   5. Sao chép URL Web App dạng https://script.google.com/macros/s/.../exec dán vào ứng dụng.
 * ============================================================================
 */
var CLS_APPS_SCRIPT_VERSION = "2026.12.2";
var DEFAULT_SPREADSHEET_ID = "${DEFAULT_SHARED_REPORT_SPREADSHEET_ID}";
var DEFAULT_LEAVE_TAB_NAME = "${LEAVE_SHEET_TAB_MAIN}";

function extractSpreadsheetId_(rawInput) {
  var raw = String(rawInput || "").trim();
  if (!raw) return "";
  var match = raw.match(/\\/d\\/([a-zA-Z0-9-_]+)/);
  if (match && match[1]) {
    return match[1];
  }
  return raw;
}

function resolveTargetSpreadsheet_(requestedId) {
  var activeSs = SpreadsheetApp.getActiveSpreadsheet();
  var cleanId = extractSpreadsheetId_(requestedId);
  if (activeSs && (!cleanId || activeSs.getId() === cleanId)) {
    return activeSs;
  }
  if (cleanId) {
    return SpreadsheetApp.openById(cleanId);
  }
  return activeSs || SpreadsheetApp.openById(DEFAULT_SPREADSHEET_ID);
}

function sanitizeSheetCellValue_(val) {
  if (typeof val === "number" || typeof val === "boolean") {
    return val;
  }
  if (val === null || val === undefined) {
    return "";
  }
  var str = String(val);
  if (/^[=+@]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function setColumnWidthsBatched_(sheet, colWidths) {
  if (!Array.isArray(colWidths) || !colWidths.length) return;
  var sorted = colWidths
    .filter(function (item) {
      return item && typeof item.colIndex === "number" && typeof item.pixelSize === "number";
    })
    .slice()
    .sort(function (a, b) {
      return a.colIndex - b.colIndex;
    });
  if (!sorted.length) return;

  var runStartCol1 = sorted[0].colIndex + 1;
  var runWidth = Math.max(40, Math.round(sorted[0].pixelSize));
  var runCount = 1;

  for (var i = 1; i < sorted.length; i++) {
    var col1 = sorted[i].colIndex + 1;
    var width = Math.max(40, Math.round(sorted[i].pixelSize));
    if (col1 === runStartCol1 + runCount && width === runWidth) {
      runCount++;
    } else {
      sheet.setColumnWidths(runStartCol1, runCount, runWidth);
      runStartCol1 = col1;
      runWidth = width;
      runCount = 1;
    }
  }
  sheet.setColumnWidths(runStartCol1, runCount, runWidth);
}

function resolveLeaveSymbolStyle_(symbol) {
  var sym = String(symbol || "").toUpperCase();
  if (sym.indexOf("Ô") >= 0) return { bg: "#FEF3C7", fg: "#92400E" };
  if (sym.indexOf("TS") >= 0) return { bg: "#F3E8FF", fg: "#6B21A8" };
  if (sym === "S") return { bg: "#E0E7FF", fg: "#3730A3" };
  if (sym === "C") return { bg: "#FFEDD5", fg: "#9A3412" };
  if (sym.indexOf("H") >= 0) return { bg: "#DBEAFE", fg: "#1E40AF" };
  if (sym.indexOf("KL") >= 0 || sym === "O" || sym === "1/2O" || sym.indexOf("/O") >= 0) {
    return { bg: "#FEE2E2", fg: "#991B1B" };
  }
  if (sym.indexOf("NB") >= 0) return { bg: "#CCFBF1", fg: "#115E59" };
  return { bg: "#D1FAE5", fg: "#065F46" };
}

function handleLeaveScheduleSync_(ss, payload) {
  var tabTitle = String(payload.tabTitle || DEFAULT_LEAVE_TAB_NAME).trim() || DEFAULT_LEAVE_TAB_NAME;
  var values = Array.isArray(payload.values) ? payload.values : [];
  if (!values.length) {
    return jsonResponse({ ok: false, success: false, error: "Dữ liệu lịch nghỉ trống." });
  }

  var sheet = ss.getSheetByName(tabTitle);
  var createdSheetTab = false;
  if (!sheet) {
    sheet = ss.insertSheet(tabTitle);
    createdSheetTab = true;
  }

  var orientation = payload.orientation === "vertical_dates" ? "vertical_dates" : "horizontal_dates";
  var totalRows = values.length;
  var totalCols = Math.max(Number(payload.totalCols) || 1, (values[0] && values[0].length) || 1);
  var matrixColCount = Math.max(1, Math.min(totalCols, Number(payload.matrixColCount) || 4));
  var headerRowCount = Math.max(1, Number(payload.headerRowCount) || (orientation === "horizontal_dates" ? 5 : 4));
  var frozenColumnCount =
    typeof payload.frozenColumnCount === "number"
      ? Math.max(0, Math.min(matrixColCount, payload.frozenColumnCount))
      : (orientation === "horizontal_dates" ? Math.min(4, matrixColCount) : Math.min(2, matrixColCount));
  var mergeTitleCols = Math.max(1, Math.min(totalCols, Number(payload.mergeTitleCols) || totalCols));
  var hdr1Row1 =
    typeof payload.matrixHeaderRow1Index === "number"
      ? payload.matrixHeaderRow1Index + 1
      : (orientation === "horizontal_dates" ? Math.max(1, headerRowCount - 1) : headerRowCount);
  var hdr2Row1 =
    typeof payload.matrixHeaderRow2Index === "number"
      ? payload.matrixHeaderRow2Index + 1
      : headerRowCount;

  if (sheet.getMaxRows() < totalRows + 40) {
    sheet.insertRowsAfter(sheet.getMaxRows(), totalRows + 40 - sheet.getMaxRows());
  }
  if (sheet.getMaxColumns() < totalCols + 5) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), totalCols + 5 - sheet.getMaxColumns());
  }

  // 1. Gỡ cố định hàng/cột và hủy gộp ô cũ CHỈ trên tab lịch nghỉ trước khi xóa trắng
  sheet.setFrozenRows(0);
  sheet.setFrozenColumns(0);
  SpreadsheetApp.flush();

  var usedRange = sheet.getDataRange();
  if (usedRange && usedRange.getNumRows() > 0 && usedRange.getNumColumns() > 0) {
    usedRange.breakApart();
  }
  var clearRows = Math.min(sheet.getMaxRows(), Math.max(totalRows + 80, 260));
  var clearCols = Math.min(sheet.getMaxColumns(), Math.max(totalCols + 15, 45));
  var resetRange = sheet.getRange(1, 1, clearRows, clearCols);
  resetRange.breakApart();
  sheet.clear();
  resetRange
    .setBackground("#FFFFFF")
    .setFontFamily("Arial")
    .setFontSize(10)
    .setFontWeight("normal")
    .setFontStyle("normal")
    .setFontColor("#1E293B")
    .setVerticalAlignment("middle")
    .setWrap(true)
    .setBorder(false, false, false, false, false, false);

  var summaryRowIdx = typeof payload.summaryRowIndex === "number" ? payload.summaryRowIndex : totalRows;
  var bodyStartRow = headerRowCount + 1;
  var bodyRowCount = Math.max(0, summaryRowIdx - headerRowCount);

  // Giữ định dạng Text (@) cho tiêu đề dd/mm và các ô ký hiệu nghỉ (tránh "1/2" bị Google Sheet đổi thành ngày)
  if (orientation === "horizontal_dates" && matrixColCount > frozenColumnCount) {
    var dateColsCount = matrixColCount - frozenColumnCount;
    sheet.getRange(hdr1Row1, frozenColumnCount + 1, 1, dateColsCount).setNumberFormat("@");
    if (bodyRowCount > 0) {
      sheet.getRange(bodyStartRow, frozenColumnCount + 1, bodyRowCount, dateColsCount).setNumberFormat("@");
    }
  }

  // 2. Chuẩn hóa & ghi toàn bộ giá trị 1 lần
  var normalizedValues = values.map(function (row) {
    var arr = Array.isArray(row) ? row.slice(0, totalCols).map(sanitizeSheetCellValue_) : [];
    while (arr.length < totalCols) arr.push("");
    return arr;
  });
  sheet.getRange(1, 1, totalRows, totalCols).setValues(normalizedValues);

  // 3. Hàng tiêu đề banner & chú thích (không merge cắt ngang ranh giới cột cố định)
  var introEndRow = Math.max(1, hdr1Row1 - 1);
  if (frozenColumnCount === 0 && mergeTitleCols > 1) {
    for (var r = 1; r <= introEndRow; r++) {
      sheet.getRange(r, 1, 1, mergeTitleCols).merge();
    }
  }
  sheet.getRange(1, 1, 1, mergeTitleCols)
    .setBackground("#155A9C")
    .setFontColor("#FFFFFF")
    .setFontSize(13)
    .setFontWeight("bold")
    .setHorizontalAlignment("left")
    .setWrap(false);
  sheet.setRowHeight(1, 34);

  if (introEndRow >= 2) {
    sheet.getRange(2, 1, introEndRow - 1, mergeTitleCols)
      .setBackground("#EAF4FF")
      .setFontColor("#263445")
      .setFontSize(9)
      .setFontStyle("italic")
      .setHorizontalAlignment("left")
      .setWrap(false);
  }

  // 4. Tiêu đề bảng ma trận
  var weekendCols = Array.isArray(payload.weekendColIndices) ? payload.weekendColIndices : [];
  var weekendColSet = {};
  for (var wc0 = 0; wc0 < weekendCols.length; wc0++) {
    weekendColSet[Number(weekendCols[wc0])] = true;
  }

  if (orientation === "horizontal_dates" && hdr2Row1 > hdr1Row1) {
    var fixedCols = Math.min(Math.max(1, frozenColumnCount), matrixColCount);
    for (var fc = 1; fc <= fixedCols; fc++) {
      var fixedHdrCell = sheet.getRange(hdr1Row1, fc, hdr2Row1 - hdr1Row1 + 1, 1);
      fixedHdrCell.merge();
      fixedHdrCell
        .setBackground("#1976D2")
        .setFontColor("#FFFFFF")
        .setFontWeight("bold")
        .setFontSize(10)
        .setHorizontalAlignment("center")
        .setVerticalAlignment("middle");
    }

    var dateColCount = matrixColCount - fixedCols;
    if (dateColCount > 0) {
      sheet.getRange(hdr1Row1, fixedCols + 1, 1, dateColCount)
        .setBackground("#1976D2")
        .setFontColor("#FFFFFF")
        .setFontWeight("bold")
        .setFontSize(10)
        .setHorizontalAlignment("center")
        .setVerticalAlignment("middle")
        .setWrap(false);

      var hdr2BgRow = [];
      var hdr2FgRow = [];
      for (var dc = 0; dc < dateColCount; dc++) {
        var colIdx0 = fixedCols + dc;
        if (weekendColSet[colIdx0]) {
          hdr2BgRow.push("#E2E8F0");
          hdr2FgRow.push("#475569");
        } else {
          hdr2BgRow.push("#EAF4FF");
          hdr2FgRow.push("#155A9C");
        }
      }
      sheet.getRange(hdr2Row1, fixedCols + 1, 1, dateColCount)
        .setBackgrounds([hdr2BgRow])
        .setFontColors([hdr2FgRow])
        .setFontWeight("bold")
        .setFontSize(9)
        .setHorizontalAlignment("center")
        .setVerticalAlignment("middle")
        .setWrap(false);
    }

    sheet.setRowHeight(hdr1Row1, 28);
    sheet.setRowHeight(hdr2Row1, 24);
  } else {
    sheet.getRange(headerRowCount, 1, 1, matrixColCount)
      .setBackground("#1976D2")
      .setFontColor("#FFFFFF")
      .setFontWeight("bold")
      .setFontSize(10)
      .setHorizontalAlignment("center")
      .setVerticalAlignment("middle");
    sheet.setRowHeight(headerRowCount, 34);
  }

  // 5. Tô màu & căn lề hàng loạt cho toàn bộ phần thân nhân sự (chỉ 4 lệnh Batch API)
  if (bodyRowCount > 0) {
    sheet.setRowHeights(bodyStartRow, bodyRowCount, 26);

    var bgMatrix = [];
    var fgMatrix = [];
    var weightMatrix = [];
    var alignMatrix = [];

    for (var rIdx = 0; rIdx < bodyRowCount; rIdx++) {
      var bgRow = [];
      var fgRow = [];
      var wtRow = [];
      var alRow = [];

      for (var cIdx = 0; cIdx < matrixColCount; cIdx++) {
        var bg = weekendColSet[cIdx] ? "#F1F5F9" : "#FFFFFF";
        var fg = "#1E293B";
        var wt = "normal";
        var al = "center";

        if (orientation === "horizontal_dates") {
          if (cIdx === 0) {
            fg = "#475569";
          } else if (cIdx === 1) {
            wt = "bold";
            al = "left";
          } else if (cIdx === 2) {
            fg = "#475569";
            al = "left";
          } else if (cIdx === 3) {
            fg = "#155A9C";
            wt = "bold";
          }
        } else if (cIdx === 0) {
          wt = "bold";
          al = "left";
        }

        bgRow.push(bg);
        fgRow.push(fg);
        wtRow.push(wt);
        alRow.push(al);
      }

      bgMatrix.push(bgRow);
      fgMatrix.push(fgRow);
      weightMatrix.push(wtRow);
      alignMatrix.push(alRow);
    }

    var weekendRows = Array.isArray(payload.weekendRowIndices) ? payload.weekendRowIndices : [];
    for (var w = 0; w < weekendRows.length; w++) {
      var wrOffset = Number(weekendRows[w]) + 1 - bodyStartRow;
      if (wrOffset >= 0 && wrOffset < bodyRowCount) {
        for (var wcCol = 0; wcCol < matrixColCount; wcCol++) {
          bgMatrix[wrOffset][wcCol] = "#F1F5F9";
        }
      }
    }

    var leaveCells = Array.isArray(payload.leaveCellCoords) ? payload.leaveCellCoords : [];
    for (var lc = 0; lc < leaveCells.length; lc++) {
      var cell = leaveCells[lc];
      if (!cell) continue;
      var rowOffset = Number(cell.rowIndex) + 1 - bodyStartRow;
      var colOffset = Number(cell.colIndex);
      if (rowOffset >= 0 && rowOffset < bodyRowCount && colOffset >= 0 && colOffset < matrixColCount) {
        var style = resolveLeaveSymbolStyle_(cell.symbol);
        bgMatrix[rowOffset][colOffset] = style.bg;
        fgMatrix[rowOffset][colOffset] = style.fg;
        weightMatrix[rowOffset][colOffset] = "bold";
        alignMatrix[rowOffset][colOffset] = "center";
      }
    }

    var bodyRange = sheet.getRange(bodyStartRow, 1, bodyRowCount, matrixColCount);
    bodyRange.setBackgrounds(bgMatrix);
    bodyRange.setFontColors(fgMatrix);
    bodyRange.setFontWeights(weightMatrix);
    bodyRange.setHorizontalAlignments(alignMatrix);

    if (orientation === "horizontal_dates" && matrixColCount >= 3) {
      sheet.getRange(bodyStartRow, 3, bodyRowCount, 1).setFontSize(9);
    }
  }

  // 6. Hàng tổng cộng & khung viền bảng ma trận
  if (typeof payload.summaryRowIndex === "number") {
    var sumRow1 = payload.summaryRowIndex + 1;
    sheet.getRange(sumRow1, 1, 1, matrixColCount)
      .setBackground("#EFF6FF")
      .setFontColor("#155A9C")
      .setFontWeight("bold")
      .setHorizontalAlignment("center");
    sheet.getRange(sumRow1, orientation === "horizontal_dates" && matrixColCount >= 2 ? 2 : 1)
      .setHorizontalAlignment("left");
    sheet.setRowHeight(sumRow1, 28);
    sheet.getRange(hdr1Row1, 1, sumRow1 - hdr1Row1 + 1, matrixColCount)
      .setBorder(true, true, true, true, true, true, "#94A3B8", SpreadsheetApp.BorderStyle.SOLID);
  }

  // 7. Bảng chi tiết bổ sung nếu payload có truyền (không merge cắt ngang cột cố định)
  if (
    typeof payload.detailTitleRowIndex === "number" &&
    typeof payload.detailHeaderRowIndex === "number" &&
    typeof payload.detailColCount === "number"
  ) {
    var detTitleRow1 = payload.detailTitleRowIndex + 1;
    var detHeaderRow1 = payload.detailHeaderRowIndex + 1;
    var detCols = Math.max(1, payload.detailColCount);

    var detTitleRange = sheet.getRange(detTitleRow1, 1, 1, detCols);
    if (frozenColumnCount === 0 && detCols > 1) {
      detTitleRange.merge();
    }
    detTitleRange
      .setBackground("#EAF4FF")
      .setFontColor("#155A9C")
      .setFontSize(11)
      .setFontWeight("bold")
      .setHorizontalAlignment("left")
      .setWrap(false);
    sheet.setRowHeight(detTitleRow1, 28);

    sheet.getRange(detHeaderRow1, 1, 1, detCols)
      .setBackground("#263445")
      .setFontColor("#FFFFFF")
      .setFontSize(10)
      .setFontWeight("bold")
      .setHorizontalAlignment("center");
    sheet.setRowHeight(detHeaderRow1, 32);

    if (totalRows >= detHeaderRow1) {
      sheet.getRange(detHeaderRow1, 1, totalRows - detHeaderRow1 + 1, detCols)
        .setBorder(true, true, true, true, true, true, "#CBD5E1", SpreadsheetApp.BorderStyle.SOLID);
    }
  }

  // 8. Cố định hàng tiêu đề ngày & các cột cố định nhân sự ở bước cuối cùng
  sheet.setFrozenRows(headerRowCount);
  sheet.setFrozenColumns(frozenColumnCount);

  // 9. Độ rộng cột theo từng cụm (nhanh gấp 5 lần gọi từng cột)
  setColumnWidthsBatched_(sheet, payload.colWidths);

  SpreadsheetApp.flush();
  var gid = sheet.getSheetId();
  var baseUrl = String(ss.getUrl() || "").split("#")[0];
  return jsonResponse({
    ok: true,
    success: true,
    version: CLS_APPS_SCRIPT_VERSION,
    spreadsheetId: ss.getId(),
    workbookTitle: ss.getName(),
    spreadsheetUrl: baseUrl ? baseUrl + "#gid=" + gid : "",
    leaveSheetGid: gid,
    createdSheetTab: createdSheetTab
  });
}

function handleGetSheetsAndValues_(ss, payload) {
  var sheets = ss.getSheets().map(function (s) {
    return {
      title: s.getName(),
      sheetId: s.getSheetId(),
      columnCount: s.getMaxColumns(),
      rowCount: s.getMaxRows()
    };
  });
  var valuesByRange = {};
  var ranges = Array.isArray(payload.ranges) ? payload.ranges : [];
  for (var i = 0; i < ranges.length; i++) {
    var r = String(ranges[i] || "").trim();
    if (!r) continue;
    try {
      valuesByRange[r] = ss.getRange(r).getValues();
    } catch (errRange) {
      valuesByRange[r] = [];
    }
  }
  return jsonResponse({
    ok: true,
    success: true,
    version: CLS_APPS_SCRIPT_VERSION,
    sheets: sheets,
    valuesByRange: valuesByRange
  });
}

function handleEnsureSheets_(ss, payload) {
  var reqSheets = Array.isArray(payload.sheetNames) ? payload.sheetNames : [];
  var resultSheets = [];
  for (var j = 0; j < reqSheets.length; j++) {
    var name = String(reqSheets[j] || "").trim();
    if (!name) continue;
    var sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
    }
    if (sh.getMaxRows() < 100) {
      sh.insertRowsAfter(sh.getMaxRows(), 100 - sh.getMaxRows());
    }
    if (sh.getMaxColumns() < 70) {
      sh.insertColumnsAfter(sh.getMaxColumns(), 70 - sh.getMaxColumns());
    }
    resultSheets.push({
      title: sh.getName(),
      sheetId: sh.getSheetId(),
      columnCount: sh.getMaxColumns(),
      rowCount: sh.getMaxRows()
    });
  }
  SpreadsheetApp.flush();
  return jsonResponse({
    ok: true,
    success: true,
    version: CLS_APPS_SCRIPT_VERSION,
    sheets: resultSheets
  });
}

function handleBatchWrite_(ss, payload) {
  var updates = Array.isArray(payload.updates) ? payload.updates : [];
  var applied = 0;
  for (var k = 0; k < updates.length; k++) {
    var u = updates[k];
    if (!u || !u.sheetName || !Array.isArray(u.values) || !u.values.length) {
      continue;
    }
    var sheet = ss.getSheetByName(String(u.sheetName));
    if (!sheet) {
      sheet = ss.insertSheet(String(u.sheetName));
    }
    var startRow = Math.max(1, Number(u.startRow) || 1);
    var startCol = Math.max(1, Number(u.startCol) || 1);
    var numRows = u.values.length;
    var numCols = 1;
    for (var r = 0; r < numRows; r++) {
      if (Array.isArray(u.values[r]) && u.values[r].length > numCols) {
        numCols = u.values[r].length;
      }
    }
    var normalizedRows = u.values.map(function (row) {
      var arr = Array.isArray(row) ? row.slice(0, numCols) : [];
      while (arr.length < numCols) arr.push("");
      return arr;
    });
    var neededRows = startRow + numRows - 1;
    var neededCols = startCol + numCols - 1;
    if (sheet.getMaxRows() < neededRows) {
      sheet.insertRowsAfter(sheet.getMaxRows(), neededRows - sheet.getMaxRows());
    }
    if (sheet.getMaxColumns() < neededCols) {
      sheet.insertColumnsAfter(sheet.getMaxColumns(), neededCols - sheet.getMaxColumns());
    }
    sheet.getRange(startRow, startCol, numRows, numCols).setValues(normalizedRows);
    applied++;
  }
  SpreadsheetApp.flush();
  return jsonResponse({
    ok: true,
    success: true,
    version: CLS_APPS_SCRIPT_VERSION,
    updatedCount: applied
  });
}

function doPost(e) {
  var lock = null;
  try {
    var rawBody = (e && e.postData && e.postData.contents) || "{}";
    var payload = JSON.parse(rawBody);
    var ss = resolveTargetSpreadsheet_(payload.spreadsheetId);
    if (!ss) {
      return jsonResponse({ ok: false, success: false, error: "Không mở được Google Spreadsheet đích." });
    }
    var action = String(payload.action || "").trim();

    if (action === "ping") {
      return jsonResponse({
        ok: true,
        success: true,
        action: "ping",
        version: CLS_APPS_SCRIPT_VERSION,
        spreadsheetId: ss.getId(),
        workbookTitle: ss.getName(),
        capabilities: [
          "ping",
          "sync_leave_schedule",
          "get_sheets_and_values",
          "ensure_sheets",
          "batch_write"
        ]
      });
    }

    if (action === "get_sheets_and_values") {
      return handleGetSheetsAndValues_(ss, payload);
    }

    // Các thao tác ghi dữ liệu sử dụng ScriptLock để tránh xung đột đồng thời
    lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) {
      return jsonResponse({
        ok: false,
        success: false,
        error: "Google Sheet đang bận đồng bộ ở tác vụ khác. Vui lòng thử lại sau vài giây."
      });
    }

    if (action === "sync_leave_schedule" || (!action && Array.isArray(payload.values))) {
      return handleLeaveScheduleSync_(ss, payload);
    }

    if (action === "ensure_sheets") {
      return handleEnsureSheets_(ss, payload);
    }

    if (action === "batch_write") {
      return handleBatchWrite_(ss, payload);
    }

    return jsonResponse({
      ok: true,
      success: true,
      version: CLS_APPS_SCRIPT_VERSION,
      message: "CLS Unified Apps Script Webhook Ready"
    });
  } catch (err) {
    var msg = err && err.message ? err.message : String(err);
    return jsonResponse({ ok: false, success: false, error: msg });
  } finally {
    if (lock) {
      try {
        lock.releaseLock();
      } catch (ignoreLock) {}
    }
  }
}

function doGet(e) {
  return jsonResponse({
    ok: true,
    success: true,
    version: CLS_APPS_SCRIPT_VERSION,
    message: "CLS WorkHub Unified Google Sheets Webhook đang hoạt động",
    supportedActions: [
      "ping",
      "sync_leave_schedule",
      "get_sheets_and_values",
      "ensure_sheets",
      "batch_write"
    ]
  });
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
`;


