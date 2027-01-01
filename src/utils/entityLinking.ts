import type {
  DepartmentUnit,
  EquipmentItem,
  LeaveRequest,
  ParaclinicalRoom,
  ShiftDuty,
  StaffProfile,
  TaskItem,
  TrainingCourse,
  User,
} from '../types/hospital';
import type {
  AttendanceLeaveCategory,
  AttendanceLeaveDateEntry,
  AttendanceLeaveRequest,
} from '../types/attendance';
import {
  getKnownReportYears,
  reportArchiveService,
  type ArchivedCaseReportItem,
} from '../services/reportArchiveService';
import { getTodayISODateVN } from './dateUtils';

export function normalizeLinkText(raw?: string | null): string {
  return (raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function findStaffOrUserIdByName(
  name: string | undefined | null,
  staffProfiles: StaffProfile[],
  users: User[]
): string | undefined {
  const key = normalizeLinkText(name);
  if (!key) return undefined;
  const matchedStaff = staffProfiles.find((s) => normalizeLinkText(s.fullName) === key);
  if (matchedStaff) return matchedStaff.userId;
  const matchedUser = users.find((u) => normalizeLinkText(u.name) === key);
  if (matchedUser) return matchedUser.id;
  return undefined;
}

export function findDepartmentIdByName(
  name: string | undefined | null,
  departments: DepartmentUnit[]
): string | undefined {
  const key = normalizeLinkText(name);
  if (!key) return undefined;
  const exact = departments.find((d) => normalizeLinkText(d.name) === key);
  if (exact) return exact.id;
  const partial = departments.find(
    (d) =>
      normalizeLinkText(d.name).includes(key) ||
      key.includes(normalizeLinkText(d.name))
  );
  return partial?.id;
}

export function findRoomIdByName(
  name: string | undefined | null,
  rooms: ParaclinicalRoom[]
): string | undefined {
  const key = normalizeLinkText(name);
  if (!key) return undefined;
  const exact = rooms.find((r) => normalizeLinkText(r.name) === key);
  if (exact) return exact.id;
  const partial = rooms.find(
    (r) =>
      normalizeLinkText(r.name).includes(key) ||
      key.includes(normalizeLinkText(r.name))
  );
  return partial?.id;
}

/**
 * Maps unified AttendanceLeaveRequest records (PostgreSQL / backend source of truth)
 * into calendar-ready LeaveRequest view objects for LeaveCalendarTab & Dashboard.
 */
export function mapAttendanceLeaveToCalendarItem(
  req: AttendanceLeaveRequest,
  staffProfiles: StaffProfile[]
): LeaveRequest {
  const sortedDates = [...(req.dates || [])]
    .map((d) => d.date)
    .filter(Boolean)
    .sort();
  const startDate = sortedDates[0] || req.createdAt?.slice(0, 10) || getTodayISODateVN();
  const endDate = sortedDates[sortedDates.length - 1] || startDate;
  const staff = staffProfiles.find((s) => s.userId === req.userId);

  const leaveTypeMap: Record<AttendanceLeaveCategory, LeaveRequest['leaveType']> = {
    annual_leave: 'Phép năm',
    sick_leave: 'Nghỉ ốm',
    maternity: 'Nghỉ thai sản',
    unpaid_leave: 'Nghỉ không lương',
    compensatory_leave: 'Phép năm',
    other: 'Học tập',
  };

  let status: LeaveRequest['status'] = 'Chờ duyệt';
  if (req.status === 'Approved') status = 'Đã phê duyệt';
  else if (req.status === 'Rejected' || req.status === 'Cancelled') status = 'Từ chối';

  const halfEntry = (req.dates || []).find(
    (d) => d.duration === 'half_morning' || d.duration === 'half_afternoon'
  );
  const durationType: LeaveRequest['durationType'] = halfEntry
    ? halfEntry.duration
    : Number(req.totalDays) > 0 && Number(req.totalDays) % 1 !== 0
      ? 'half_morning'
      : 'full';

  return {
    id: req.id,
    userId: req.userId,
    userName: req.userName,
    userRole: staff?.title || req.department || 'Nhân viên',
    leaveType: leaveTypeMap[req.leaveCategory] || 'Phép năm',
    startDate,
    endDate,
    totalDays: Number(req.totalDays) || sortedDates.length || 1,
    durationType,
    dates: req.dates,
    reason: req.reason || '',
    substituteUserId: req.substituteUserId,
    substituteUserName: req.substituteUserName,
    status,
    approvedBy: req.reviewedByName,
    createdAt: req.createdAt,
  };
}

export function mapCalendarLeaveCategoryToAttendance(
  leaveType: LeaveRequest['leaveType']
): { category: AttendanceLeaveCategory; symbolCode: string } {
  switch (leaveType) {
    case 'Nghỉ ốm':
      return { category: 'sick_leave', symbolCode: 'Ô' };
    case 'Nghỉ thai sản':
      return { category: 'maternity', symbolCode: 'TS' };
    case 'Nghỉ không lương':
      return { category: 'unpaid_leave', symbolCode: 'O' };
    case 'Học tập':
      return { category: 'other', symbolCode: 'H' };
    case 'Phép năm':
    default:
      return { category: 'annual_leave', symbolCode: 'P' };
  }
}

export function expandIsoRangeToDateEntries(
  startDate: string,
  endDate: string,
  duration: 'full' | 'half_morning' | 'half_afternoon' = 'full'
): AttendanceLeaveDateEntry[] {
  const sMatch = startDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const eMatch = (endDate || startDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!sMatch || !eMatch) return [];
  const start = new Date(Number(sMatch[1]), Number(sMatch[2]) - 1, Number(sMatch[3]));
  const end = new Date(Number(eMatch[1]), Number(eMatch[2]) - 1, Number(eMatch[3]));
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return [];
  const lo = start <= end ? start : end;
  const hi = start <= end ? end : start;

  const out: AttendanceLeaveDateEntry[] = [];
  const cur = new Date(lo.getTime());
  let guard = 0;
  while (cur <= hi && guard < 62) {
    const iso = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(
      cur.getDate()
    ).padStart(2, '0')}`;
    out.push({ date: iso, duration: 'full', weight: 1 });
    cur.setDate(cur.getDate() + 1);
    guard += 1;
  }
  if (out.length > 0 && duration !== 'full') {
    const lastIdx = out.length - 1;
    out[lastIdx] = {
      ...out[lastIdx],
      duration,
      weight: 0.5,
    };
  }
  return out;
}

/**
 * Checks if an employee has an approved leave (in unified AttendanceLeaveRequest or legacy LeaveRequest)
 * or an '0'/'P'/'KL' mark covering a specific YYYY-MM-DD date.
 */
export function checkEmployeeLeaveConflictOnDate(
  userId: string,
  userName: string,
  targetDateIso: string,
  attendanceLeaves: AttendanceLeaveRequest[],
  legacyLeaves: LeaveRequest[]
): { hasConflict: boolean; reason: string; source: 'attendance' | 'hr' | null } {
  const normName = normalizeLinkText(userName);

  for (const req of attendanceLeaves) {
    if (req.status !== 'Approved' && req.status !== 'Submitted') continue;
    const matchesUser =
      (userId && req.userId === userId) ||
      (normName && normalizeLinkText(req.userName) === normName);
    if (!matchesUser) continue;
    if ((req.dates || []).some((d) => d.date === targetDateIso)) {
      return {
        hasConflict: true,
        source: 'attendance',
        reason: `${req.userName} đã có đơn nghỉ (${req.symbolCode || 'P'} · ${
          req.status === 'Approved' ? 'Đã duyệt' : 'Chờ duyệt'
        }) vào ngày ${targetDateIso}`,
      };
    }
  }

  for (const lr of legacyLeaves) {
    if (lr.status !== 'Đã phê duyệt' && lr.status !== 'Chờ duyệt') continue;
    const matchesUser =
      (userId && lr.userId === userId) ||
      (normName && normalizeLinkText(lr.userName) === normName);
    if (!matchesUser) continue;
    if (targetDateIso >= lr.startDate && targetDateIso <= (lr.endDate || lr.startDate)) {
      return {
        hasConflict: true,
        source: 'hr',
        reason: `${lr.userName} đã có lịch nghỉ (${lr.leaveType} · ${lr.status}) ngày ${targetDateIso}`,
      };
    }
  }

  return { hasConflict: false, reason: '', source: null };
}

export interface RoomLiveCaseMetric {
  roomId: string;
  liveDayCases: number;
  liveUtilizationRate: number;
  monthTotalCases: number;
  sourceLabel: string; // e.g. "08/12/2026" or "Số liệu phòng tĩnh"
  isSyncedFromReport: boolean;
}

const REPORT_ROOM_KEYWORDS: Array<{ roomTokens: string[]; reportTokens: string[] }> = [
  { roomTokens: ['sieu am'], reportTokens: ['sieu am'] },
  { roomTokens: ['x-quang', 'x quang', 'xquang', 'ct', 'msct', 'mri', 'cdha'], reportTokens: ['x-quang', 'x quang', 'clvt', 'ct', 'mri', 'cong huong tu'] },
  { roomTokens: ['noi soi'], reportTokens: ['noi soi'] },
  { roomTokens: ['xet nghiem', 'sinh hoa', 'huyet hoc', 'vi sinh'], reportTokens: ['xet nghiem', 'sinh hoa', 'huyet hoc', 'vi sinh', 'mien dich'] },
  { roomTokens: ['dien tim', 'lhn', 'tham do chuc nang', 'tdcn'], reportTokens: ['dien tim', 'ecg', 'luu huyet nao', 'lhn', 'do loang xuong', 'chuc nang ho hap'] },
];

function doesReportItemMatchRoom(item: ArchivedCaseReportItem, room: ParaclinicalRoom): boolean {
  if (room.mappedServiceIds && room.mappedServiceIds.length > 0) {
    if (room.mappedServiceIds.includes(item.id)) return true;
  }
  if (room.mappedReportCategories && room.mappedReportCategories.length > 0) {
    const catNorm = normalizeLinkText(item.category);
    if (room.mappedReportCategories.some((c) => normalizeLinkText(c) === catNorm)) {
      return true;
    }
  }

  const roomHay = normalizeLinkText(`${room.name} ${room.departmentSection} ${room.primaryEquipment}`);
  const itemHay = normalizeLinkText(`${item.category} ${item.name}`);

  for (const rule of REPORT_ROOM_KEYWORDS) {
    const roomMatches = rule.roomTokens.some((t) => roomHay.includes(t));
    const itemMatches = rule.reportTokens.some((t) => itemHay.includes(t));
    if (roomMatches && itemMatches) return true;
  }
  return false;
}

function parseReportNum(val: number | string | undefined): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (!val) return 0;
  return parseInt(String(val).replace(/[^0-9]/g, ''), 10) || 0;
}

/**
 * Computes real daily/monthly case metrics per room from ReportsAnalyticsView (reportArchiveService)
 * falling back cleanly to room.currentDayCases when no report archive match exists.
 */
export function computeRoomLiveMetricsMap(
  rooms: ParaclinicalRoom[],
  settingsKnownYears: number[]
): Map<string, RoomLiveCaseMetric> {
  const result = new Map<string, RoomLiveCaseMetric>();
  const todayIso = getTodayISODateVN();
  const [yStr, mStr, dStr] = todayIso.split('-');
  const targetYear = Number(yStr) || 2026;
  const targetMonth = Number(mStr) || 12;
  const targetDay = Number(dStr) || 1;

  const candidateYears = Array.from(
    new Set([targetYear, ...getKnownReportYears({} as never, settingsKnownYears)].sort((a, b) => b - a))
  );

  let activeMonthItems: ArchivedCaseReportItem[] = [];
  let activeMonthLabel = '';
  let activeDayNum = targetDay;

  outer: for (const yr of candidateYears) {
    const yearStore = reportArchiveService.loadYearArchiveSync(yr);
    const preferredMonths = [
      targetMonth,
      ...Array.from({ length: 12 }, (_, idx) => 12 - idx).filter((m) => m !== targetMonth),
    ];
    for (const m of preferredMonths) {
      const mKey = `Tháng ${m}`;
      const items = yearStore[mKey];
      if (!Array.isArray(items) || items.length === 0) continue;

      // Prefer today's day if yr/m match, else latest day <= 31 with data
      const maxSearchDay = yr === targetYear && m === targetMonth ? targetDay : 31;
      for (let d = maxSearchDay; d >= 1; d--) {
        let daySum = 0;
        for (const it of items) {
          const entry = it?.dailyData?.[d];
          if (entry) daySum += parseReportNum(entry.bh) + parseReportNum(entry.nd);
        }
        if (daySum > 0) {
          activeMonthItems = items;
          activeMonthLabel = `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${yr}`;
          activeDayNum = d;
          break outer;
        }
      }
    }
  }

  for (const room of rooms) {
    const matchedItems = activeMonthItems.filter((it) => doesReportItemMatchRoom(it, room));
    let liveDayCases = 0;
    let monthTotalCases = 0;

    if (matchedItems.length > 0) {
      for (const it of matchedItems) {
        const dayEntry = it.dailyData?.[activeDayNum];
        if (dayEntry) {
          liveDayCases += parseReportNum(dayEntry.bh) + parseReportNum(dayEntry.nd);
        }
        if (it.dailyData) {
          for (const entry of Object.values(it.dailyData)) {
            monthTotalCases += parseReportNum(entry?.bh) + parseReportNum(entry?.nd);
          }
        }
      }
    }

    const isSynced = matchedItems.length > 0 && (liveDayCases > 0 || monthTotalCases > 0);
    const effectiveDay = isSynced ? liveDayCases : room.currentDayCases || 0;
    const cap = Math.max(1, room.maxCapacityCasesPerDay || 100);
    const effectiveUtil = isSynced
      ? Math.min(150, Math.round((effectiveDay / cap) * 100))
      : room.utilizationRate || Math.min(150, Math.round((effectiveDay / cap) * 100));

    result.set(room.id, {
      roomId: room.id,
      liveDayCases: effectiveDay,
      liveUtilizationRate: effectiveUtil,
      monthTotalCases,
      sourceLabel: isSynced ? activeMonthLabel : 'Số liệu phòng tĩnh',
      isSyncedFromReport: isSynced,
    });
  }

  return result;
}

/**
 * Pure backfill helpers to ensure Dual-Field IDs stay synchronized with Name fields.
 */
export function enrichDualForeignKeysForSave(params: {
  staffProfiles: StaffProfile[];
  users: User[];
  departments: DepartmentUnit[];
  rooms: ParaclinicalRoom[];
}) {
  const { staffProfiles, users, departments, rooms } = params;

  return {
    enrichDepartment: (d: DepartmentUnit): DepartmentUnit => ({
      ...d,
      managerUserId:
        d.managerUserId || findStaffOrUserIdByName(d.managerName, staffProfiles, users),
    }),
    enrichRoom: (r: ParaclinicalRoom): ParaclinicalRoom => ({
      ...r,
      departmentId: r.departmentId || findDepartmentIdByName(r.departmentSection, departments),
      managerUserId:
        r.managerUserId || findStaffOrUserIdByName(r.managerInCharge, staffProfiles, users),
      deputyUserId:
        r.deputyUserId || findStaffOrUserIdByName(r.deputyManager, staffProfiles, users),
    }),
    enrichEquipment: (eq: EquipmentItem): EquipmentItem => ({
      ...eq,
      roomId: eq.roomId || findRoomIdByName(eq.room, rooms),
      assignedTechnicianId:
        eq.assignedTechnicianId ||
        findStaffOrUserIdByName(eq.assignedTechnician, staffProfiles, users),
      managerInChargeId:
        eq.managerInChargeId ||
        findStaffOrUserIdByName(eq.managerInCharge, staffProfiles, users),
    }),
    enrichTask: (t: TaskItem): TaskItem => ({
      ...t,
      creatorId: t.creatorId || findStaffOrUserIdByName(t.creator, staffProfiles, users),
      assigneeId: t.assigneeId || findStaffOrUserIdByName(t.assignee, staffProfiles, users),
      departmentId: t.departmentId || findDepartmentIdByName(t.level, departments),
      roomId: t.roomId || findRoomIdByName(t.level, rooms),
    }),
    enrichShift: (s: ShiftDuty): ShiftDuty => ({
      ...s,
      assignedUserId:
        s.assignedUserId ||
        s.userId ||
        findStaffOrUserIdByName(s.assignedUserName || s.userName, staffProfiles, users),
      roomId: s.roomId || findRoomIdByName(s.room || s.roomLocation, rooms),
      departmentId: s.departmentId || findDepartmentIdByName(s.department, departments),
    }),
    enrichTrainingCourse: (c: TrainingCourse): TrainingCourse => ({
      ...c,
      enrolledUserIds:
        c.enrolledUserIds && c.enrolledUserIds.length > 0
          ? c.enrolledUserIds
          : (c.enrolledUsers || [])
              .map((name) => findStaffOrUserIdByName(name, staffProfiles, users))
              .filter((id): id is string => Boolean(id)),
    }),
  };
}

/**
 * Chuẩn hóa tên tiếng Việt giữ nguyên dấu (NFC + chữ thường + gọn khoảng trắng)
 * để tránh tạo bản sao do lệch Unicode NFC/NFD, hoa/thường hoặc dư khoảng trắng,
 * đồng thời không gộp nhầm hai tên khác nhau chỉ vì khác dấu (vd: An vs Ân, Hoa vs Hòa).
 */
export function normalizeExactVietnameseName(raw?: string | null): string {
  return (raw || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const isSyntheticHospitalEmail = (email?: string | null): boolean => {
  const clean = (email || '').trim().toLowerCase();
  if (!clean) return true;
  if (clean === 'admin@hospital.vn') return true;
  return /^(nv|usr)[-_][a-z0-9]+@hospital\.vn$/.test(clean);
};

const normalizePhoneDigits = (phone?: string | null): string => {
  const digits = (phone || '').replace(/\D+/g, '');
  return digits.length >= 8 ? digits : '';
};

const isResignedStatusLabel = (status?: string | null): boolean => {
  const norm = normalizeLinkText(status);
  return norm.includes('nghi viec') || norm.includes('da nghi') || norm.includes('ket thuc');
};

/**
 * Loại bỏ các bản ghi nhân sự trùng lặp trong thanh chọn nhanh / phân công lịch công tác,
 * ưu tiên giữ bản ghi chuẩn gắn với hồ sơ nhân sự (StaffProfile) và đầy đủ thông tin nhất.
 */
export function deduplicateAssignableUsers(
  users: User[],
  staffProfiles: StaffProfile[] = []
): User[] {
  if (!Array.isArray(users) || users.length <= 1) {
    return Array.isArray(users) ? users : [];
  }

  const staffById = new Map<string, StaffProfile>();
  for (const s of staffProfiles) {
    if (s?.userId && !staffById.has(s.userId)) {
      staffById.set(s.userId, s);
    }
  }

  const scoreCandidate = (u: User): number => {
    const profile = staffById.get(u.id);
    let score = 0;
    if (u.status !== 'Inactive') score += 100;
    if (profile) {
      score += 50;
      if (isResignedStatusLabel(profile.currentStatus)) score -= 80;
    }
    if (u.id !== 'USR-ADMIN' && u.role !== 'Admin') score += 20;
    if ((u.room || '').trim()) score += 10;
    if (normalizePhoneDigits(u.phone)) score += 8;
    if (!isSyntheticHospitalEmail(u.email)) score += 6;
    const deptNorm = normalizeLinkText(u.department);
    if (deptNorm && deptNorm !== 'khoa can lam sang') score += 4;
    if ((u.title || '').trim() && normalizeExactVietnameseName(u.title) !== 'nhân viên') score += 2;
    if (u.name && u.name === u.name.trim() && !/\s{2,}/.test(u.name)) score += 1;
    return score;
  };

  const indexed = users.map((user, index) => ({
    user,
    index,
    score: scoreCandidate(user),
    exactName: normalizeExactVietnameseName(user.name),
    titleKey: normalizeExactVietnameseName(user.title || user.role),
    deptKey: normalizeLinkText(user.department),
    roomKey: normalizeLinkText(user.room),
    phoneKey: normalizePhoneDigits(user.phone),
    realEmailKey: isSyntheticHospitalEmail(user.email)
      ? ''
      : (user.email || '').trim().toLowerCase(),
    hasStaffProfile: staffById.has(user.id),
  }));

  // Ưu tiên xét bản ghi có điểm chất lượng cao trước để giữ lại bản ghi chuẩn nhất
  const byPriority = [...indexed].sort((a, b) => b.score - a.score || a.index - b.index);
  const kept: typeof indexed = [];

  for (const cand of byPriority) {
    const isDuplicate = kept.some((existing) => {
      if (cand.user.id && cand.user.id === existing.user.id) return true;
      if (
        (cand.user.linkedStaffUserId && cand.user.linkedStaffUserId === existing.user.id) ||
        (existing.user.linkedStaffUserId && existing.user.linkedStaffUserId === cand.user.id)
      ) {
        return true;
      }

      if (!cand.exactName || cand.exactName !== existing.exactName) return false;

      if (cand.realEmailKey && existing.realEmailKey && cand.realEmailKey !== existing.realEmailKey) {
        return false;
      }
      if (cand.phoneKey && existing.phoneKey && cand.phoneKey !== existing.phoneKey) {
        return false;
      }

      if (cand.titleKey && existing.titleKey && cand.titleKey === existing.titleKey) return true;
      if (cand.phoneKey && existing.phoneKey && cand.phoneKey === existing.phoneKey) return true;
      if (cand.realEmailKey && existing.realEmailKey && cand.realEmailKey === existing.realEmailKey) {
        return true;
      }
      if (cand.roomKey && existing.roomKey && cand.roomKey === existing.roomKey) return true;
      if (
        cand.deptKey &&
        existing.deptKey &&
        cand.deptKey !== 'khoa can lam sang' &&
        cand.deptKey === existing.deptKey
      ) {
        return true;
      }
      // Một bản ghi gắn hồ sơ nhân sự chuẩn, bản còn lại là tài khoản trùng mồ côi
      if (cand.hasStaffProfile !== existing.hasStaffProfile) return true;

      return false;
    });

    if (!isDuplicate) {
      kept.push(cand);
    }
  }

  return kept.sort((a, b) => a.index - b.index).map((item) => item.user);
}

