import type { AttendanceLeaveRequest } from '../types/attendance';
import type { LeaveRequest, StaffProfile } from '../types/hospital';
import { formatUniqueUnitLabel } from './roomDisplay';
import { getInactiveStaffMatchers } from './staffStatus';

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

  return Array.from(map.values()).sort((a, b) =>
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
 * Google Apps Script Web App TỔNG HỢP (Dùng chung cho cả 2 phân hệ):
 * 1) Menu "Báo cáo & Thống kê" (get_sheets_and_values, ensure_sheets, batch_write, ping, doGet)
 * 2) Đồng bộ sheet "Lịch đăng ký nghỉ" (sync_leave_schedule)
 *
 * Hướng dẫn triển khai trong file Google Sheet "Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm 2026":
 * - Vào Tiện ích mở rộng -> Apps Script -> Dán toàn bộ mã này -> Lưu
 * - Nếu chưa từng triển khai: Triển khai -> Triển khai mới -> Loại: Ứng dụng web
 *   + Thực thi với tư cách: Tôi (Me)
 *   + Ai có quyền truy cập: Bất kỳ ai (Anyone)
 * - Nếu ĐÃ CÓ URL Apps Script của "Báo cáo & Thống kê":
 *   Chọn Triển khai -> Quản lý các triển khai -> Biểu tượng Chỉnh sửa -> Phiên bản mới -> Triển khai
 *   (Giữ nguyên URL cũ, không cần đổi đường dẫn!)
 */
function resolveTargetSpreadsheet_(requestedId) {
  var activeSs = SpreadsheetApp.getActiveSpreadsheet();
  var cleanId = requestedId ? String(requestedId).trim() : "";
  if (activeSs && (!cleanId || activeSs.getId() === cleanId)) {
    return activeSs;
  }
  if (cleanId) {
    return SpreadsheetApp.openById(cleanId);
  }
  return activeSs || SpreadsheetApp.openById("${DEFAULT_SHARED_REPORT_SPREADSHEET_ID}");
}

function handleLeaveScheduleSync_(ss, payload) {
  var tabTitle = String(payload.tabTitle || "${LEAVE_SHEET_TAB_MAIN}").trim() || "${LEAVE_SHEET_TAB_MAIN}";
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
  var matrixColCount = Math.max(1, Number(payload.matrixColCount) || 4);
  var headerRowCount = Math.max(1, Number(payload.headerRowCount) || (orientation === "horizontal_dates" ? 5 : 4));
  var frozenColumnCount =
    typeof payload.frozenColumnCount === "number"
      ? Math.max(0, payload.frozenColumnCount)
      : (orientation === "horizontal_dates" ? 4 : 2);
  var mergeTitleCols = Math.max(1, Number(payload.mergeTitleCols) || totalCols);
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

  // 1. Bỏ cố định hàng/cột cũ trước khi hủy gộp ô & xóa sạch lịch cũ CHỈ bên trong sheet "Lịch đăng ký nghỉ"
  sheet.setFrozenRows(0);
  sheet.setFrozenColumns(0);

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

  // Giữ nguyên định dạng văn bản cho hàng dd/mm để Google Sheet không tự đổi "01/12" thành ngày khác
  if (orientation === "horizontal_dates" && matrixColCount > frozenColumnCount) {
    sheet.getRange(hdr1Row1, frozenColumnCount + 1, 1, matrixColCount - frozenColumnCount).setNumberFormat("@");
  }

  // 2. Ghi bảng giá trị lịch nghỉ mới
  var normalizedValues = values.map(function (row) {
    var arr = Array.isArray(row) ? row.slice(0, totalCols) : [];
    while (arr.length < totalCols) arr.push("");
    return arr;
  });
  sheet.getRange(1, 1, totalRows, totalCols).setValues(normalizedValues);

  // 3. Định dạng hàng tiêu đề banner & hướng dẫn (không merge cắt ngang ranh giới cột cố định)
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

  // 4. Tiêu đề bảng ma trận (ngang: dd/mm + Thứ | dọc: STT · Họ và tên · Phòng/Bộ phận · Tổng)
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

      sheet.getRange(hdr2Row1, fixedCols + 1, 1, dateColCount)
        .setBackground("#EAF4FF")
        .setFontColor("#155A9C")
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

  var summaryRowIdx = typeof payload.summaryRowIndex === "number" ? payload.summaryRowIndex : totalRows;
  var bodyStartRow = headerRowCount + 1;
  var bodyRowCount = summaryRowIdx - headerRowCount;
  if (bodyRowCount > 0) {
    if (orientation === "horizontal_dates") {
      for (var br = 0; br < bodyRowCount; br++) {
        sheet.setRowHeight(bodyStartRow + br, 26);
      }
      sheet.getRange(bodyStartRow, 1, bodyRowCount, 1)
        .setHorizontalAlignment("center")
        .setFontColor("#475569");
      if (matrixColCount >= 2) {
        sheet.getRange(bodyStartRow, 2, bodyRowCount, 1)
          .setHorizontalAlignment("left")
          .setFontWeight("bold")
          .setFontColor("#1E293B");
      }
      if (matrixColCount >= 3) {
        sheet.getRange(bodyStartRow, 3, bodyRowCount, 1)
          .setHorizontalAlignment("left")
          .setFontSize(9)
          .setFontColor("#475569");
      }
      if (matrixColCount >= 4) {
        sheet.getRange(bodyStartRow, 4, bodyRowCount, 1)
          .setHorizontalAlignment("center")
          .setFontWeight("bold")
          .setFontColor("#155A9C");
      }
      if (matrixColCount > 4) {
        sheet.getRange(bodyStartRow, 5, bodyRowCount, matrixColCount - 4)
          .setHorizontalAlignment("center");
      }
    } else {
      sheet.getRange(bodyStartRow, 1, bodyRowCount, 1)
        .setHorizontalAlignment("left")
        .setFontWeight("bold");
      if (matrixColCount > 1) {
        sheet.getRange(bodyStartRow, 2, bodyRowCount, matrixColCount - 1)
          .setHorizontalAlignment("center");
      }
    }
  }

  // 5. Tô nền cuối tuần (cột cuối tuần cho ma trận ngang hoặc hàng cuối tuần cho ma trận dọc)
  var weekendCols = Array.isArray(payload.weekendColIndices) ? payload.weekendColIndices : [];
  for (var wc = 0; wc < weekendCols.length; wc++) {
    var col1 = Number(weekendCols[wc]) + 1;
    if (orientation === "horizontal_dates" && hdr2Row1 > hdr1Row1) {
      sheet.getRange(hdr2Row1, col1)
        .setBackground("#E2E8F0")
        .setFontColor("#475569");
    }
    if (bodyRowCount > 0) {
      sheet.getRange(bodyStartRow, col1, bodyRowCount, 1).setBackground("#F1F5F9");
    }
  }

  var weekendRows = Array.isArray(payload.weekendRowIndices) ? payload.weekendRowIndices : [];
  for (var w = 0; w < weekendRows.length; w++) {
    var wr = Number(weekendRows[w]) + 1;
    sheet.getRange(wr, 1, 1, matrixColCount).setBackground("#F1F5F9");
  }

  // 6. Tô màu từng ô ký hiệu nghỉ
  var leaveCells = Array.isArray(payload.leaveCellCoords) ? payload.leaveCellCoords : [];
  for (var lc = 0; lc < leaveCells.length; lc++) {
    var cell = leaveCells[lc];
    var sym = String(cell.symbol || "").toUpperCase();
    var bg = "#D1FAE5";
    var fg = "#065F46";
    if (sym.indexOf("Ô") >= 0) { bg = "#FEF3C7"; fg = "#92400E"; }
    else if (sym.indexOf("TS") >= 0) { bg = "#F3E8FF"; fg = "#6B21A8"; }
    else if (sym === "S") { bg = "#E0E7FF"; fg = "#3730A3"; }
    else if (sym === "C") { bg = "#FFEDD5"; fg = "#9A3412"; }
    else if (sym.indexOf("H") >= 0) { bg = "#DBEAFE"; fg = "#1E40AF"; }
    else if (sym.indexOf("KL") >= 0 || sym === "O" || sym === "1/2O" || sym.indexOf("/O") >= 0) { bg = "#FEE2E2"; fg = "#991B1B"; }
    else if (sym.indexOf("NB") >= 0) { bg = "#CCFBF1"; fg = "#115E59"; }

    sheet.getRange(Number(cell.rowIndex) + 1, Number(cell.colIndex) + 1)
      .setBackground(bg)
      .setFontColor(fg)
      .setFontWeight("bold")
      .setHorizontalAlignment("center");
  }

  // 7. Hàng tổng cộng & khung viền bảng ma trận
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

  // 8. Bảng danh sách chi tiết đơn đã duyệt bên dưới (không merge cắt ngang cột cố định)
  if (
    typeof payload.detailTitleRowIndex === "number" &&
    typeof payload.detailHeaderRowIndex === "number" &&
    typeof payload.detailColCount === "number"
  ) {
    var detTitleRow1 = payload.detailTitleRowIndex + 1;
    var detHeaderRow1 = payload.detailHeaderRowIndex + 1;
    var detCols = payload.detailColCount;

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

  // 9. Cố định hàng tiêu đề ngày & các cột cố định danh sách nhân viên ở bước cuối cùng
  sheet.setFrozenRows(headerRowCount);
  sheet.setFrozenColumns(frozenColumnCount);

  // 10. Độ rộng cột (hỗ trợ cột STT/ngày gọn 48-56px)
  var colWidths = Array.isArray(payload.colWidths) ? payload.colWidths : [];
  for (var cw = 0; cw < colWidths.length; cw++) {
    var item = colWidths[cw];
    if (typeof item.colIndex === "number" && typeof item.pixelSize === "number") {
      sheet.setColumnWidth(item.colIndex + 1, Math.max(40, item.pixelSize));
    }
  }

  SpreadsheetApp.flush();
  var gid = sheet.getSheetId();
  var baseUrl = String(ss.getUrl() || "").split("#")[0];
  return jsonResponse({
    ok: true,
    success: true,
    spreadsheetId: ss.getId(),
    workbookTitle: ss.getName(),
    spreadsheetUrl: baseUrl ? baseUrl + "#gid=" + gid : "",
    leaveSheetGid: gid,
    createdSheetTab: createdSheetTab
  });
}

function doPost(e) {
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    var ss = resolveTargetSpreadsheet_(payload.spreadsheetId);
    if (!ss) {
      return jsonResponse({ ok: false, success: false, error: "Không mở được Google Spreadsheet đích." });
    }
    var action = payload.action || "";

    // =========================================================
    // LUỒNG 1: ĐỒNG BỘ LỊCH ĐĂNG KÝ NGHỈ ("Lịch đăng ký nghỉ")
    // =========================================================
    if (
      action === "sync_leave_schedule" ||
      (!action && Array.isArray(payload.values))
    ) {
      return handleLeaveScheduleSync_(ss, payload);
    }

    // =========================================================
    // LUỒNG 2: BÁO CÁO & THỐNG KÊ (Lấy & ghi số liệu báo cáo)
    // =========================================================
    if (action === "get_sheets_and_values") {
      var sheets = ss.getSheets().map(function (s) {
        return {
          title: s.getName(),
          sheetId: s.getSheetId(),
          columnCount: s.getMaxColumns(),
          rowCount: s.getMaxRows()
        };
      });
      var valuesByRange = {};
      var ranges = payload.ranges || [];
      for (var i = 0; i < ranges.length; i++) {
        var r = ranges[i];
        try {
          valuesByRange[r] = ss.getRange(r).getValues();
        } catch (errRange) {
          valuesByRange[r] = [];
        }
      }
      return jsonResponse({ ok: true, sheets: sheets, valuesByRange: valuesByRange });
    }

    if (action === "ensure_sheets") {
      var reqSheets = payload.sheetNames || [];
      var resultSheets = [];
      for (var j = 0; j < reqSheets.length; j++) {
        var name = reqSheets[j];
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
      return jsonResponse({ ok: true, sheets: resultSheets });
    }

    if (action === "batch_write") {
      var updates = payload.updates || [];
      for (var k = 0; k < updates.length; k++) {
        var u = updates[k];
        var sheet = ss.getSheetByName(u.sheetName);
        if (!sheet) {
          sheet = ss.insertSheet(u.sheetName);
        }
        var numRows = u.values.length;
        var numCols = (u.values[0] && u.values[0].length) || 2;
        var neededRows = u.startRow + numRows - 1;
        var neededCols = u.startCol + numCols - 1;
        if (sheet.getMaxRows() < neededRows) {
          sheet.insertRowsAfter(sheet.getMaxRows(), neededRows - sheet.getMaxRows());
        }
        if (sheet.getMaxColumns() < neededCols) {
          sheet.insertColumnsAfter(sheet.getMaxColumns(), neededCols - sheet.getMaxColumns());
        }
        sheet.getRange(u.startRow, u.startCol, numRows, numCols).setValues(u.values);
      }
      return jsonResponse({ ok: true, updatedCount: updates.length });
    }

    return jsonResponse({ ok: true, success: true, message: "CLS Unified Apps Script Webhook Ready" });
  } catch (err) {
    var msg = err && err.message ? err.message : String(err);
    return jsonResponse({ ok: false, success: false, error: msg });
  }
}

function doGet(e) {
  return jsonResponse({ ok: true, message: "Clinis & Lich Nghi Google Sheets Webhook đang hoạt động" });
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
`;


