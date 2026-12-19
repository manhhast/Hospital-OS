import { normalizeRbacText } from '../../src/utils/rbac';
import {
  canActorViewEquipmentOrRoom,
  canActorViewTask,
  extractArraysFromLiveContext,
  type AiActorScope,
} from './rbacFilter';
import { getOfficialAttendanceSnapshotForServer } from '../attendanceStore';
import { loadCloudBucketsForServer } from '../postgresSync';

export interface DataFreshnessStamp {
  retrievedAtIso: string;
  retrievedAtVN: string;
  contextGeneratedAt?: string;
  todayIso: string;
  todayVN: string;
  sourceMode: 'postgres_live' | 'file_store_and_context';
}

export interface DepartmentLeaveStat {
  unitLabel: string;
  employeeCount: number;
  totalQuota: number;
  totalUsed: number;
  totalPending: number;
  totalRemaining: number;
  avgUsed: number;
}

export interface LeaveShiftConflictItem {
  staffUserId: string;
  staffName: string;
  dateIso: string;
  leaveType: string;
  leaveStatus: string;
  shiftTitle: string;
  shiftRoom?: string;
}

export interface ProactiveOperationalInsight {
  id: string;
  category: 'leave' | 'attendance' | 'schedule_conflict' | 'task' | 'equipment' | 'certificate';
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  title: string;
  summary: string;
  recommendedAction?: string;
  targetModule?: string;
  count?: number;
}

export function stripHonorificPrefixForMatch(raw?: string | null): string {
  const norm = normalizeRbacText(raw);
  if (!norm) return '';
  return norm
    .replace(/^(?:p?gs\s*\.?\s*ts|ts\s*\.?\s*bs|ths\s*\.?\s*bs|bs\s*\.?\s*cki+i?|bsc?ki+i?|bs|ths|ts|ds|dd|ktv|cn|ys|cnxd|cndd|ong|ba|anh|chi|em)\b\.?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function getTodayIsoVN(date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value || String(date.getFullYear());
    const m = parts.find((p) => p.type === 'month')?.value || String(date.getMonth() + 1).padStart(2, '0');
    const d = parts.find((p) => p.type === 'day')?.value || String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function formatIsoVN(iso?: string | null): string {
  const clean = String(iso || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean || '—';
  const [y, m, d] = clean.split('-');
  return `${d}/${m}/${y}`;
}

export function formatVnTimestamp(date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function buildDataFreshnessStamp(
  context: Record<string, any> | null | undefined,
  postgresLive: boolean,
  now = new Date()
): DataFreshnessStamp {
  const todayIso = getTodayIsoVN(now);
  return {
    retrievedAtIso: now.toISOString(),
    retrievedAtVN: formatVnTimestamp(now),
    contextGeneratedAt:
      typeof context?.generatedAt === 'string' && context.generatedAt.trim()
        ? context.generatedAt.trim()
        : undefined,
    todayIso,
    todayVN: formatIsoVN(todayIso),
    sourceMode: postgresLive ? 'postgres_live' : 'file_store_and_context',
  };
}

function getEmployeeUnitLabel(emp: Record<string, any>): string {
  const raw = String(
    emp.unitLabel || emp.departmentSection || emp.department || emp.room || 'Chưa phân bộ phận'
  ).trim();
  return raw || 'Chưa phân bộ phận';
}

export async function resolveAuthorizedAnnualLeaveData(params: {
  filteredContext: Record<string, any>;
  scope: AiActorScope;
  year?: number;
  month?: number;
  department?: string;
  sortBy?: 'remaining_desc' | 'used_desc' | 'name_asc';
}): Promise<{
  year: number;
  month?: number;
  retrievedAtVN: string;
  sourceNote: string;
  periodStatuses: any[];
  employees: any[];
  departmentStats: DepartmentLeaveStat[];
  officialSnapshotAvailable: boolean;
}> {
  const { filteredContext, scope } = params;
  const aiIntel = filteredContext?.attendanceIntelligence || {};
  const todayYear = Number(getTodayIsoVN().slice(0, 4)) || new Date().getFullYear();
  const targetYear =
    Number.isFinite(params.year) && Number(params.year) >= 2020 && Number(params.year) <= 2035
      ? Number(params.year)
      : Number(aiIntel.year) || todayYear;
  const requestedMonth =
    Number.isFinite(params.month) && Number(params.month) >= 1 && Number(params.month) <= 12
      ? Number(params.month)
      : undefined;

  const baseEmployees: any[] = Array.isArray(aiIntel.employees) ? [...aiIntel.employees] : [];
  const deptNorm = normalizeRbacText(params.department);

  // When a different year is requested and official snapshot is available in PG, attempt read-only enrichment.
  const officialSnap = await getOfficialAttendanceSnapshotForServer(targetYear).catch(() => null);

  let employees = baseEmployees.map((emp) => {
    const quota = Number(emp.totalLeaveQuota ?? emp.quota?.totalAvailable ?? 0) || 0;
    const used = Number(emp.annualLeaveUsed ?? emp.officialTimesheet?.annualLeaveUsed ?? 0) || 0;
    const pending =
      Number(emp.pendingAnnualLeaveDays ?? emp.registeredLeaveSummary?.pendingAnnualDays ?? 0) || 0;
    const remaining =
      typeof emp.annualLeaveRemaining === 'number'
        ? emp.annualLeaveRemaining
        : typeof emp.remainingByTimesheet === 'number'
        ? emp.remainingByTimesheet
        : Number((quota - used).toFixed(2));
    const unitLabel = getEmployeeUnitLabel(emp);

    const monthEntry =
      requestedMonth && emp.monthlyUsage && emp.monthlyUsage[requestedMonth]
        ? emp.monthlyUsage[requestedMonth]
        : null;

    return {
      ...emp,
      unitLabel,
      totalLeaveQuota: quota,
      annualLeaveUsed: used,
      pendingAnnualLeaveDays: pending,
      annualLeaveRemaining: remaining,
      monthFilteredUsage: monthEntry ? { [requestedMonth!]: monthEntry } : undefined,
    };
  });

  if (deptNorm) {
    employees = employees.filter((e) => {
      const hay = normalizeRbacText(`${e.unitLabel} ${e.room || ''} ${e.department || ''}`);
      return hay.includes(deptNorm);
    });
  }

  // Group department aggregates strictly from RBAC-filtered employees.
  const statsMap = new Map<string, DepartmentLeaveStat>();
  for (const e of employees) {
    const key = e.unitLabel;
    const cur = statsMap.get(key) || {
      unitLabel: key,
      employeeCount: 0,
      totalQuota: 0,
      totalUsed: 0,
      totalPending: 0,
      totalRemaining: 0,
      avgUsed: 0,
    };
    cur.employeeCount += 1;
    cur.totalQuota = Number((cur.totalQuota + (Number(e.totalLeaveQuota) || 0)).toFixed(2));
    cur.totalUsed = Number((cur.totalUsed + (Number(e.annualLeaveUsed) || 0)).toFixed(2));
    cur.totalPending = Number((cur.totalPending + (Number(e.pendingAnnualLeaveDays) || 0)).toFixed(2));
    cur.totalRemaining = Number((cur.totalRemaining + (Number(e.annualLeaveRemaining) || 0)).toFixed(2));
    statsMap.set(key, cur);
  }
  const departmentStats: DepartmentLeaveStat[] = Array.from(statsMap.values())
    .map((d) => ({
      ...d,
      avgUsed: d.employeeCount > 0 ? Number((d.totalUsed / d.employeeCount).toFixed(2)) : 0,
    }))
    .sort((a, b) => b.totalUsed - a.totalUsed || a.unitLabel.localeCompare(b.unitLabel, 'vi'));

  // Sort employees per requested criteria
  if (params.sortBy === 'remaining_desc') {
    employees.sort((a, b) => b.annualLeaveRemaining - a.annualLeaveRemaining);
  } else if (params.sortBy === 'used_desc') {
    employees.sort((a, b) => b.annualLeaveUsed - a.annualLeaveUsed);
  } else if (params.sortBy === 'name_asc') {
    employees.sort((a, b) => String(a.fullName || '').localeCompare(String(b.fullName || ''), 'vi'));
  }

  const stamp = buildDataFreshnessStamp(filteredContext, Boolean(officialSnap));
  const sourceNote = officialSnap
    ? `Dữ liệu chấm công chính thức năm ${targetYear} (PostgreSQL) & phạm vi quyền: ${scope.scopeLabel}`
    : `Dữ liệu phép năm từ bộ nhớ đồng bộ ứng dụng năm ${targetYear} & phạm vi quyền: ${scope.scopeLabel}`;

  return {
    year: targetYear,
    month: requestedMonth,
    retrievedAtVN: stamp.retrievedAtVN,
    sourceNote,
    periodStatuses: Array.isArray(aiIntel.periodStatuses) ? aiIntel.periodStatuses : [],
    employees,
    departmentStats,
    officialSnapshotAvailable: Boolean(officialSnap),
  };
}

function expandLeaveDates(leave: Record<string, any>): string[] {
  const out = new Set<string>();
  if (Array.isArray(leave?.dates) && leave.dates.length > 0) {
    for (const d of leave.dates) {
      const iso = String(typeof d === 'string' ? d : d?.date || '').trim().slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) out.add(iso);
    }
    if (out.size > 0) return Array.from(out);
  }

  const startIso = String(leave?.startDate || '').trim().slice(0, 10);
  const endIso = String(leave?.endDate || startIso).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startIso)) return [];

  const start = new Date(`${startIso}T00:00:00Z`);
  const end = /^\d{4}-\d{2}-\d{2}$/.test(endIso) ? new Date(`${endIso}T00:00:00Z`) : start;
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return [];

  const maxSpan = 60;
  let steps = 0;
  const cursor = new Date(start.getTime());
  while (cursor <= end && steps < maxSpan) {
    out.add(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    steps += 1;
  }
  return Array.from(out);
}

export function detectLeaveShiftConflicts(params: {
  filteredContext: Record<string, any>;
  scope: AiActorScope;
  startDate?: string;
  endDate?: string;
}): LeaveShiftConflictItem[] {
  const { filteredContext, scope } = params;
  if (scope.isUnverifiedTelegram || scope.isGroupChat) return [];

  const { staffProfiles, shifts } = extractArraysFromLiveContext(filteredContext);
  const leaves: any[] = Array.isArray(filteredContext?.staff?.leaveRequests)
    ? filteredContext.staff.leaveRequests
    : Array.isArray(filteredContext?.leaveRequests)
    ? filteredContext.leaveRequests
    : [];

  if (leaves.length === 0 || shifts.length === 0) return [];

  const startBound = String(params.startDate || '').trim().slice(0, 10) || '1970-01-01';
  const endBound = String(params.endDate || '').trim().slice(0, 10) || '2999-12-31';

  const staffById = new Map<string, any>();
  const staffByName = new Map<string, any>();
  for (const rawSp of staffProfiles) {
    const sp = rawSp as any;
    const uid = String(sp?.userId || sp?.id || '').trim();
    if (uid) staffById.set(uid, sp);
    const fullNorm = normalizeRbacText(sp?.fullName || sp?.name);
    if (fullNorm) staffByName.set(fullNorm, sp);
    const stripped = stripHonorificPrefixForMatch(sp?.fullName || sp?.name);
    if (stripped) staffByName.set(stripped, sp);
  }

  // Index shifts by (dateIso -> list)
  const shiftsByDate = new Map<string, any[]>();
  for (const sh of shifts) {
    const dIso = String(sh?.date || sh?.shiftDate || '').trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dIso)) continue;
    if (dIso < startBound || dIso > endBound) continue;
    const arr = shiftsByDate.get(dIso) || [];
    arr.push(sh);
    shiftsByDate.set(dIso, arr);
  }

  const seen = new Set<string>();
  const conflicts: LeaveShiftConflictItem[] = [];

  for (const lv of leaves) {
    const statusNorm = normalizeRbacText(lv?.status);
    if (statusNorm.includes('tu choi') || statusNorm.includes('rejected') || statusNorm.includes('huy') || statusNorm.includes('cancel')) {
      continue;
    }

    const lvUserId = String(lv?.userId || lv?.staffUserId || '').trim();
    const lvNameNorm = normalizeRbacText(lv?.staffName || lv?.employeeName || lv?.fullName);
    const lvNameStripped = stripHonorificPrefixForMatch(lv?.staffName || lv?.employeeName || lv?.fullName);
    const matchedStaff =
      (lvUserId && staffById.get(lvUserId)) ||
      (lvNameNorm && staffByName.get(lvNameNorm)) ||
      (lvNameStripped && staffByName.get(lvNameStripped)) ||
      null;

    const canonicalUserId = String(matchedStaff?.userId || matchedStaff?.id || lvUserId || '').trim();
    const canonicalName = String(
      matchedStaff?.fullName || lv?.staffName || lv?.employeeName || lv?.fullName || 'Nhân sự'
    ).trim();
    const canonicalNameStripped = stripHonorificPrefixForMatch(canonicalName);

    const leaveDates = expandLeaveDates(lv);
    for (const dateIso of leaveDates) {
      if (dateIso < startBound || dateIso > endBound) continue;
      const dayShifts = shiftsByDate.get(dateIso);
      if (!dayShifts || dayShifts.length === 0) continue;

      for (const sh of dayShifts) {
        const shUserId = String(sh?.assignedUserId || sh?.userId || sh?.staffId || '').trim();
        const shName = String(sh?.assignedUserName || sh?.userName || sh?.staffName || '').trim();
        const shNameStripped = stripHonorificPrefixForMatch(shName);

        const sameId = Boolean(canonicalUserId && shUserId && canonicalUserId === shUserId);
        const sameName = Boolean(
          canonicalNameStripped && shNameStripped && canonicalNameStripped === shNameStripped
        );
        if (!sameId && !sameName) continue;

        const shiftTitle = String(sh?.title || sh?.shiftName || sh?.shiftType || sh?.role || 'Ca trực').trim();
        const shiftRoom = String(sh?.room || sh?.roomName || '').trim() || undefined;
        const dedupKey = `${canonicalUserId || canonicalNameStripped}|${dateIso}|${shiftTitle}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        conflicts.push({
          staffUserId: canonicalUserId,
          staffName: canonicalName,
          dateIso,
          leaveType: String(lv?.leaveType || lv?.type || 'Nghỉ phép').trim(),
          leaveStatus: String(lv?.status || 'Đã đăng ký').trim(),
          shiftTitle,
          shiftRoom,
        });
      }
    }
  }

  return conflicts.sort((a, b) => a.dateIso.localeCompare(b.dateIso) || a.staffName.localeCompare(b.staffName, 'vi'));
}

export function buildProactiveOperationalInsights(params: {
  filteredContext: Record<string, any>;
  scope: AiActorScope;
  maxItems?: number;
}): {
  generatedAtIso: string;
  generatedAtVN: string;
  scopeLabel: string;
  insights: ProactiveOperationalInsight[];
} {
  const { filteredContext, scope } = params;
  const maxItems = Math.min(Math.max(Number(params.maxItems) || 6, 1), 12);
  const now = new Date();
  const todayIso = getTodayIsoVN(now);
  const todayMs = new Date(`${todayIso}T00:00:00Z`).getTime();
  const insights: ProactiveOperationalInsight[] = [];

  if (!scope.isUnverifiedTelegram && !scope.isGroupChat) {
    // 1. Shift vs Leave conflicts
    const conflicts = detectLeaveShiftConflicts({
      filteredContext,
      scope,
      startDate: todayIso,
      endDate: '2099-12-31',
    });
    if (conflicts.length > 0) {
      insights.push({
        id: 'insight-leave-shift-conflicts',
        category: 'schedule_conflict',
        severity: 'CRITICAL',
        title: `${conflicts.length} xung đột lịch trực & nghỉ phép`,
        summary: conflicts
          .slice(0, 2)
          .map((c) => `${c.staffName} (${formatIsoVN(c.dateIso)}) trùng "${c.shiftTitle}"`)
          .join('; '),
        recommendedAction: 'Phân công nhân sự trực thay cho các ca trùng lịch.',
        targetModule: 'schedule',
        count: conflicts.length,
      });
    }

    // 2. Pending leave requests
    const leaves: any[] = Array.isArray(filteredContext?.staff?.leaveRequests)
      ? filteredContext.staff.leaveRequests
      : [];
    const pendingLeaves = leaves.filter((lv) => {
      const s = normalizeRbacText(lv?.status);
      return s.includes('cho') || s.includes('pending');
    });
    if (pendingLeaves.length > 0 && (scope.isDepartmentWide || scope.tier !== 'staff')) {
      insights.push({
        id: 'insight-pending-leaves',
        category: 'leave',
        severity: 'WARNING',
        title: `${pendingLeaves.length} đơn nghỉ phép chờ duyệt`,
        summary: 'Cần rà soát nhân lực đảm bảo ca trực trước khi phê duyệt.',
        recommendedAction: 'Kiểm tra danh sách đơn xin nghỉ đang chờ duyệt.',
        targetModule: 'attendance',
        count: pendingLeaves.length,
      });
    }

    // 3. Overdue or due-soon tasks
    const { rooms, departments, equipment, tasks } = extractArraysFromLiveContext(filteredContext);
    const openTasks = tasks
      .filter((t) => canActorViewTask(scope, t, rooms))
      .filter((t) => {
        const st = normalizeRbacText(t?.status);
        return !st.includes('hoan thanh') && !st.includes('huy');
      });
    const overdueTasks = openTasks.filter((t) => {
      const due = String(t?.dueDate || '').trim().slice(0, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(due) && due < todayIso;
    });
    if (overdueTasks.length > 0) {
      insights.push({
        id: 'insight-overdue-tasks',
        category: 'task',
        severity: 'CRITICAL',
        title: `${overdueTasks.length} công việc đã quá hạn`,
        summary: overdueTasks
          .slice(0, 2)
          .map((t) => String(t?.title || 'Công việc').slice(0, 48))
          .join('; '),
        recommendedAction: 'Cập nhật tiến độ hoặc gia hạn/phân công lại các việc quá hạn.',
        targetModule: 'tasks',
        count: overdueTasks.length,
      });
    }

    // 4. Equipment issues / locked out / upcoming expiry
    const visibleEq = equipment.filter((eq) =>
      canActorViewEquipmentOrRoom(scope, eq, rooms, departments)
    );
    const brokenEq = visibleEq.filter((eq) => {
      if (eq?.isLockedOut) return true;
      const st = normalizeRbacText(eq?.status);
      return Boolean(st && !st.includes('hoat dong tot') && !st.includes('binh thuong'));
    });
    if (brokenEq.length > 0) {
      insights.push({
        id: 'insight-equipment-alerts',
        category: 'equipment',
        severity: 'WARNING',
        title: `${brokenEq.length} thiết bị cần theo dõi / sự cố`,
        summary: brokenEq
          .slice(0, 2)
          .map((e) => `${e.name || e.code} (${e.status || 'Cảnh báo'})`)
          .join('; '),
        recommendedAction: 'Kiểm tra nhật ký bảo trì và kế hoạch thay thế/hiệu chuẩn.',
        targetModule: 'equipment',
        count: brokenEq.length,
      });
    }

    // 5. Expiring certificates (within 45 days)
    const { staffProfiles } = extractArraysFromLiveContext(filteredContext);
    let expiringCertCount = 0;
    for (const sp of staffProfiles) {
      const certs: any[] = Array.isArray(sp?.certificates) ? sp.certificates : [];
      for (const c of certs) {
        const exp = String(c?.expiryDate || c?.expirationDate || '').trim().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(exp)) continue;
        const diffDays = Math.ceil((new Date(`${exp}T00:00:00Z`).getTime() - todayMs) / 86400000);
        if (diffDays <= 45) expiringCertCount += 1;
      }
    }
    if (expiringCertCount > 0) {
      insights.push({
        id: 'insight-expiring-certs',
        category: 'certificate',
        severity: 'INFO',
        title: `${expiringCertCount} chứng chỉ sắp / đã hết hạn`,
        summary: 'Trong vòng 45 ngày tới, cần chủ động lên kế hoạch gia hạn hoặc đào tạo CME.',
        recommendedAction: 'Rà soát hồ sơ chứng chỉ hành nghề & ATBX.',
        targetModule: 'staff',
        count: expiringCertCount,
      });
    }

    // 6. Unsynced attendance month hint
    const att = filteredContext?.attendanceIntelligence;
    if (att && Array.isArray(att.periodStatuses)) {
      const missingCount = att.periodStatuses.filter((p: any) => !p?.hasData).length;
      if (missingCount > 0 && scope.isDepartmentWide) {
        insights.push({
          id: 'insight-attendance-gap',
          category: 'attendance',
          severity: 'INFO',
          title: `${missingCount} kỳ chấm công chưa chốt dữ liệu`,
          summary: `Năm ${att.year || todayIso.slice(0, 4)} vẫn còn kỳ chấm công chưa có bảng công chính thức.`,
          recommendedAction: 'Mở phân hệ Chấm công để đối soát và nhập bảng công tháng.',
          targetModule: 'attendance',
          count: missingCount,
        });
      }
    }
  }

  return {
    generatedAtIso: now.toISOString(),
    generatedAtVN: formatVnTimestamp(now),
    scopeLabel: scope.scopeLabel,
    insights: insights.slice(0, maxItems),
  };
}

export async function lookupOutOfScopeStaffName(personQuery: string): Promise<boolean> {
  const buckets = await loadCloudBucketsForServer(['staff_profiles']).catch(() => ({} as any));
  const allStaff = Array.isArray(buckets.staff_profiles) ? buckets.staff_profiles : [];
  const qNorm = normalizeRbacText(personQuery);
  if (!qNorm) return false;
  return allStaff.some((sp: any) => {
    const full = normalizeRbacText(sp?.fullName || sp?.name);
    return Boolean(full && (full.includes(qNorm) || qNorm.includes(full)));
  });
}
