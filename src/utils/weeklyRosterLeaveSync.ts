import type { AttendanceLeaveRequest } from '../types/attendance';
import type { LeaveRequest } from '../types/hospital';
import type {
  WeeklyRosterEmployeeRow,
  WeeklyRosterSubmitPayload,
} from '../types/weeklyRoster';
import {
  isClsDepartmentName,
  normalizeRosterNameKey,
  normalizeRosterShiftCode,
} from './weeklyRosterEngine';

export interface ClsLeaveCalendarEntry {
  source: 'hr_leave_calendar' | 'attendance_leave';
  sourceLabel: string;
  requestId: string;
  employeeName: string;
  normalizedName: string;
  dateIso: string; // YYYY-MM-DD
  day: string; // '01'..'31'
  leaveTypeLabel: string;
  suggestedCode: string;
  approvalStatus: 'approved' | 'pending';
  approvalStatusLabel: string;
  reason: string;
}

export interface ClsLeaveReviewItem {
  key: string; // `${normalizedName}::${day}`
  employee: WeeklyRosterEmployeeRow;
  dateIso: string;
  day: string;
  dateDisplay: string;
  weekdayLabel: string;
  currentSheetCode: string;
  suggestedCode: string;
  originLeaveCode: string;
  alreadyMarkedSame: boolean;
  needsReview: boolean;
  entries: ClsLeaveCalendarEntry[];
}

export function normalizeClsMatchName(raw?: string | null): string {
  return normalizeRosterNameKey(raw)
    .replace(/[.,;:()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isClsDepartment(department?: string | null): boolean {
  return isClsDepartmentName(department);
}

function parseFlexibleDate(raw?: string | null): Date | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const dt = new Date(
      Number(isoMatch[1]),
      Number(isoMatch[2]) - 1,
      Number(isoMatch[3])
    );
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const vnMatch = trimmed.match(/^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})/);
  if (vnMatch) {
    const dt = new Date(
      Number(vnMatch[3]),
      Number(vnMatch[2]) - 1,
      Number(vnMatch[1])
    );
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  return null;
}

function toIsoDate(dt: Date): string {
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(
    dt.getDate()
  ).padStart(2, '0')}`;
}

export function mapHrLeaveTypeToRosterCode(leaveType?: string | null): string {
  const norm = normalizeRosterNameKey(leaveType);
  if (norm.includes('phep')) return 'P';
  if (norm.includes('om')) return 'Ô';
  if (norm.includes('thai san')) return 'TS';
  if (norm.includes('hoc')) return 'H';
  if (norm.includes('nghi bu')) return 'NB';
  if (norm.includes('khong luong')) return 'KL';
  if (norm.includes('cong tac') || norm.includes('kham tuyen')) return 'T';
  return 'P';
}

export function mapAttendanceLeaveToRosterCode(req: AttendanceLeaveRequest): string {
  const rawSym = normalizeRosterShiftCode(req.symbolCode);
  if (
    rawSym === 'P' ||
    rawSym === 'S/P' ||
    rawSym === 'C/P' ||
    rawSym === 'NB' ||
    rawSym === 'S/NB' ||
    rawSym === 'C/NB' ||
    rawSym === 'Ô' ||
    rawSym === 'TS' ||
    rawSym === 'H' ||
    rawSym === 'T' ||
    rawSym === '0' ||
    rawSym === 'KL'
  ) {
    return rawSym;
  }
  if (req.leaveCategory === 'sick_leave') return 'Ô';
  if (req.leaveCategory === 'maternity') return 'TS';
  if (req.leaveCategory === 'compensatory_leave') return 'NB';
  if (req.leaveCategory === 'unpaid_leave') return 'KL';
  return 'P';
}

function resolveDurationAdjustedCode(
  baseCode: string,
  duration?: 'full' | 'half_morning' | 'half_afternoon'
): string {
  if (!duration || duration === 'full') return baseCode;
  if (baseCode === 'P') {
    return duration === 'half_morning' ? 'C/P' : 'S/P';
  }
  if (baseCode === 'NB') {
    return duration === 'half_morning' ? 'C/NB' : 'S/NB';
  }
  return baseCode;
}

export function collectMonthLeaveEntries(params: {
  year: number;
  month: number;
  hrLeaveRequests: LeaveRequest[];
  attendanceLeaveRequests?: AttendanceLeaveRequest[];
}): ClsLeaveCalendarEntry[] {
  const { year, month, hrLeaveRequests, attendanceLeaveRequests = [] } = params;
  const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;
  const daysInMonth = new Date(year, month, 0).getDate();
  const monthStartIso = `${monthPrefix}01`;
  const monthEndIso = `${monthPrefix}${String(daysInMonth).padStart(2, '0')}`;

  const entries: ClsLeaveCalendarEntry[] = [];
  const dedupeKeys = new Set<string>();

  // 1. HR Leave Calendar ("Lịch đăng ký nghỉ" - storageService.getLeaveRequests)
  for (const req of hrLeaveRequests) {
    if (!req || req.status === 'Từ chối') continue;
    const startDt = parseFlexibleDate(req.startDate);
    const endDt = parseFlexibleDate(req.endDate) || startDt;
    if (!startDt || !endDt) continue;

    const minDt = startDt <= endDt ? startDt : endDt;
    const maxDt = startDt <= endDt ? endDt : startDt;

    const normName = normalizeClsMatchName(req.userName);
    if (!normName) continue;

    const approvalStatus = req.status === 'Đã phê duyệt' ? 'approved' : 'pending';
    const approvalStatusLabel =
      req.status === 'Đã phê duyệt' ? 'Đã phê duyệt' : 'Chờ duyệt';
    const code = mapHrLeaveTypeToRosterCode(req.leaveType);

    const cursor = new Date(minDt.getFullYear(), minDt.getMonth(), minDt.getDate());
    let guard = 0;
    while (cursor <= maxDt && guard < 180) {
      guard += 1;
      const iso = toIsoDate(cursor);
      if (iso >= monthStartIso && iso <= monthEndIso) {
        const day = iso.slice(8, 10);
        const dedupeKey = `hr:${req.id}:${normName}:${day}`;
        if (!dedupeKeys.has(dedupeKey)) {
          dedupeKeys.add(dedupeKey);
          entries.push({
            source: 'hr_leave_calendar',
            sourceLabel: 'Lịch đăng ký nghỉ',
            requestId: req.id,
            employeeName: req.userName,
            normalizedName: normName,
            dateIso: iso,
            day,
            leaveTypeLabel: req.leaveType || 'Nghỉ phép',
            suggestedCode: code,
            approvalStatus,
            approvalStatusLabel,
            reason: (req.reason || '').trim(),
          });
        }
      }
      cursor.setDate(cursor.getDate() + 1);
    }
  }

  // 2. Attendance Leave Requests ("Đăng ký nghỉ phép")
  for (const req of attendanceLeaveRequests) {
    if (!req || req.status === 'Rejected' || req.status === 'Cancelled' || req.status === 'Draft') {
      continue;
    }
    const normName = normalizeClsMatchName(req.userName);
    if (!normName) continue;

    const baseCode = mapAttendanceLeaveToRosterCode(req);
    const approvalStatus = req.status === 'Approved' ? 'approved' : 'pending';
    const approvalStatusLabel = req.status === 'Approved' ? 'Đã phê duyệt' : 'Chờ duyệt';

    for (const d of req.dates || []) {
      const iso = String(d.date || '').trim();
      if (!iso.startsWith(monthPrefix)) continue;
      const day = iso.slice(8, 10);
      const suggestedCode = resolveDurationAdjustedCode(baseCode, d.duration);
      const dedupeKey = `att:${req.id}:${normName}:${day}`;
      if (!dedupeKeys.has(dedupeKey)) {
        dedupeKeys.add(dedupeKey);
        entries.push({
          source: 'attendance_leave',
          sourceLabel: 'Đăng ký nghỉ phép',
          requestId: req.id,
          employeeName: req.userName,
          normalizedName: normName,
          dateIso: iso,
          day,
          leaveTypeLabel:
            req.leaveCategory === 'annual_leave'
              ? 'Phép năm'
              : req.leaveCategory === 'sick_leave'
              ? 'Nghỉ ốm'
              : req.leaveCategory === 'compensatory_leave'
              ? 'Nghỉ bù'
              : req.leaveCategory === 'unpaid_leave'
              ? 'Nghỉ không lương'
              : req.leaveCategory === 'maternity'
              ? 'Nghỉ thai sản'
              : 'Nghỉ phép',
          suggestedCode,
          approvalStatus,
          approvalStatusLabel,
          reason: (req.reason || '').trim(),
        });
      }
    }
  }

  return entries;
}

const WEEKDAY_VI_FULL = [
  'Chủ Nhật',
  'Thứ 2',
  'Thứ 3',
  'Thứ 4',
  'Thứ 5',
  'Thứ 6',
  'Thứ 7',
];

export function buildClsLeaveReviewIndex(params: {
  year: number;
  month: number;
  employees: WeeklyRosterEmployeeRow[];
  leaveEntries: ClsLeaveCalendarEntry[];
}): {
  cellMap: Map<string, ClsLeaveReviewItem>;
  reviewItems: ClsLeaveReviewItem[];
  unmarkedApprovedCount: number;
  totalMatchedDays: number;
} {
  const { year, month, employees, leaveEntries } = params;
  const clsEmployees = employees.filter((emp) => isClsDepartment(emp.department));
  const empByNormName = new Map<string, WeeklyRosterEmployeeRow>();
  for (const emp of clsEmployees) {
    const norm = normalizeClsMatchName(emp.fullName);
    if (norm && !empByNormName.has(norm)) {
      empByNormName.set(norm, emp);
    }
  }

  const groupedEntries = new Map<string, { emp: WeeklyRosterEmployeeRow; entries: ClsLeaveCalendarEntry[] }>();

  for (const entry of leaveEntries) {
    const matchedEmp = empByNormName.get(entry.normalizedName);
    if (!matchedEmp) continue;
    const key = `${normalizeClsMatchName(matchedEmp.fullName)}::${entry.day}`;
    const bucket = groupedEntries.get(key);
    if (bucket) {
      bucket.entries.push(entry);
    } else {
      groupedEntries.set(key, { emp: matchedEmp, entries: [entry] });
    }
  }

  const cellMap = new Map<string, ClsLeaveReviewItem>();
  const reviewItems: ClsLeaveReviewItem[] = [];
  let unmarkedApprovedCount = 0;

  groupedEntries.forEach(({ emp, entries }, key) => {
    // Sort approved first so approved leave dictates suggestedCode
    const sortedEntries = [...entries].sort((a, b) => {
      if (a.approvalStatus !== b.approvalStatus) {
        return a.approvalStatus === 'approved' ? -1 : 1;
      }
      return a.source === 'hr_leave_calendar' ? -1 : 1;
    });

    const primary = sortedEntries[0];
    const dayNum = Number.parseInt(primary.day, 10);
    const dt = new Date(year, month - 1, dayNum);
    const weekdayLabel = WEEKDAY_VI_FULL[dt.getDay()] || '';
    const dateDisplay = `${primary.day}/${String(month).padStart(2, '0')}/${year}`;
    const currentSheetCode = normalizeRosterShiftCode(emp.days[primary.day] || '');
    const originLeaveCode = normalizeRosterShiftCode(primary.suggestedCode) || 'P';
    const suggestedCode = '0';
    const alreadyMarkedSame = currentSheetCode === suggestedCode;
    const needsReview = !alreadyMarkedSame;

    if (
      needsReview &&
      sortedEntries.some((e) => e.approvalStatus === 'approved')
    ) {
      unmarkedApprovedCount += 1;
    }

    const item: ClsLeaveReviewItem = {
      key,
      employee: emp,
      dateIso: primary.dateIso,
      day: primary.day,
      dateDisplay,
      weekdayLabel,
      currentSheetCode,
      suggestedCode,
      originLeaveCode,
      alreadyMarkedSame,
      needsReview,
      entries: sortedEntries,
    };

    cellMap.set(key, item);
    reviewItems.push(item);
  });

  reviewItems.sort((a, b) => {
    if (a.day !== b.day) return a.day.localeCompare(b.day);
    return a.employee.fullName.localeCompare(b.employee.fullName, 'vi');
  });

  return {
    cellMap,
    reviewItems,
    unmarkedApprovedCount,
    totalMatchedDays: reviewItems.length,
  };
}

export function buildClsBatchSubmitPayloads(params: {
  sheetName: string;
  selectedItems: Array<{
    employee: WeeklyRosterEmployeeRow;
    day: string;
    code: string;
    reasonNote?: string;
  }>;
}): WeeklyRosterSubmitPayload[] {
  const byEmployee = new Map<
    string,
    {
      employee: WeeklyRosterEmployeeRow;
      updates: Array<{ day: string; code: string }>;
      noteAdditions: string[];
    }
  >();

  for (const item of params.selectedItems) {
    const key = `${normalizeClsMatchName(item.employee.department)}::${normalizeClsMatchName(item.employee.fullName)}`;
    let group = byEmployee.get(key);
    if (!group) {
      group = {
        employee: item.employee,
        updates: [],
        noteAdditions: [],
      };
      byEmployee.set(key, group);
    }
    group.updates.push({ day: item.day, code: item.code });
    if (item.reasonNote) {
      group.noteAdditions.push(item.reasonNote);
    }
  }

  const payloads: WeeklyRosterSubmitPayload[] = [];
  byEmployee.forEach((group) => {
    const baseNote = (group.employee.note || '').trim();
    const uniqueExtraNotes = Array.from(new Set(group.noteAdditions)).filter(
      (txt) => txt && !baseNote.includes(txt)
    );
    const mergedNote =
      uniqueExtraNotes.length > 0
        ? [baseNote, ...uniqueExtraNotes].filter(Boolean).join('; ').slice(0, 500)
        : undefined;

    payloads.push({
      sheetName: params.sheetName,
      employeeName: group.employee.fullName,
      department: group.employee.department,
      updates: group.updates,
      ...(mergedNote !== undefined ? { note: mergedNote } : {}),
    });
  });

  return payloads;
}
