import type { AttendanceLeaveDateEntry, AttendanceLeaveRequest } from '../types/attendance';
import type { LeaveRequest } from '../types/hospital';
import { normalizeLinkText } from './entityLinking';

const STATUS_PRIORITY_ATTENDANCE: Record<AttendanceLeaveRequest['status'], number> = {
  Approved: 4,
  Submitted: 3,
  Draft: 2,
  Rejected: 1,
  Cancelled: 0,
};

const STATUS_PRIORITY_CALENDAR: Record<LeaveRequest['status'], number> = {
  'Đã phê duyệt': 3,
  'Chờ duyệt': 2,
  'Từ chối': 1,
};

function normalizeReason(raw?: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeUserKey(userId?: string, userName?: string): string {
  const cleanId = String(userId || '').trim().toLowerCase();
  if (cleanId) return `id:${cleanId}`;
  return `name:${normalizeLinkText(userName || '')}`;
}

function normalizeDateEntries(
  dates: Array<{ date?: string; duration?: string }> | undefined
): string {
  if (!Array.isArray(dates) || dates.length === 0) return '';
  return dates
    .filter((d) => Boolean(d?.date))
    .map((d) => `${String(d.date).trim()}:${String(d.duration || 'full').trim()}`)
    .sort()
    .join('|');
}

function expandIsoDatesForCalendar(req: LeaveRequest): string {
  if (Array.isArray(req.dates) && req.dates.length > 0) {
    return normalizeDateEntries(req.dates);
  }
  const start = String(req.startDate || '').trim().slice(0, 10);
  const end = String(req.endDate || start).trim().slice(0, 10);
  const dur =
    req.durationType ||
    (Number(req.totalDays) > 0 && Number(req.totalDays) % 1 !== 0 ? 'half_morning' : 'full');
  if (!start) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || end < start) {
    return `${start}:${dur}`;
  }
  const entries: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const endDate = new Date(`${end}T00:00:00Z`);
  let guard = 0;
  while (cursor <= endDate && guard < 366) {
    entries.push(`${cursor.toISOString().slice(0, 10)}:${dur}`);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    guard += 1;
  }
  return entries.sort().join('|');
}

export function buildAttendanceLeaveSignature(req: Pick<
  AttendanceLeaveRequest,
  'userId' | 'userName' | 'leaveCategory' | 'dates' | 'reason'
>): string {
  return [
    normalizeUserKey(req.userId, req.userName),
    String(req.leaveCategory || 'annual_leave').trim().toLowerCase(),
    normalizeDateEntries(req.dates),
    normalizeReason(req.reason),
  ].join('||');
}

function mapCalendarTypeKey(leaveType?: string): string {
  const norm = normalizeLinkText(leaveType || '');
  if (norm.includes('phep nam')) return 'annual_leave';
  if (norm.includes('om')) return 'sick_leave';
  if (norm.includes('thai san')) return 'maternity';
  if (norm.includes('hoc')) return 'other';
  if (norm.includes('khong luong') || norm.includes('viec rieng')) return 'unpaid_leave';
  return norm || 'annual_leave';
}

export function buildCalendarLeaveSignature(req: LeaveRequest): string {
  const dateSig = expandIsoDatesForCalendar(req);
  return [
    normalizeUserKey(undefined, req.userName || req.userId),
    mapCalendarTypeKey(req.leaveType),
    dateSig,
    normalizeReason(req.reason),
  ].join('||');
}

function pickPreferredAttendanceLeave(
  a: AttendanceLeaveRequest,
  b: AttendanceLeaveRequest
): AttendanceLeaveRequest {
  const prioA = STATUS_PRIORITY_ATTENDANCE[a.status] ?? 0;
  const prioB = STATUS_PRIORITY_ATTENDANCE[b.status] ?? 0;
  if (prioA !== prioB) return prioA > prioB ? a : b;

  const auditA = Array.isArray(a.auditHistory) ? a.auditHistory.length : 0;
  const auditB = Array.isArray(b.auditHistory) ? b.auditHistory.length : 0;
  if (auditA !== auditB) return auditA > auditB ? a : b;

  const updA = Number(a.updatedAtMs || 0);
  const updB = Number(b.updatedAtMs || 0);
  if (updA !== updB) return updA > updB ? a : b;

  return String(a.createdAt || '').localeCompare(String(b.createdAt || '')) <= 0 ? a : b;
}

function pickPreferredCalendarLeave(a: LeaveRequest, b: LeaveRequest): LeaveRequest {
  const prioA = STATUS_PRIORITY_CALENDAR[a.status] ?? 0;
  const prioB = STATUS_PRIORITY_CALENDAR[b.status] ?? 0;
  if (prioA !== prioB) return prioA > prioB ? a : b;

  // Prefer entries carrying richer metadata (dates array / approvedBy)
  const scoreA = (a.dates?.length ? 2 : 0) + (a.approvedBy ? 1 : 0);
  const scoreB = (b.dates?.length ? 2 : 0) + (b.approvedBy ? 1 : 0);
  if (scoreA !== scoreB) return scoreA > scoreB ? a : b;

  return a;
}

/**
 * Collapses exact duplicate active AttendanceLeaveRequests (same employee, category,
 * exact dates+durations, and reason) — e.g. from historical double-clicks.
 * Never merges different dates, different half-day periods, or different reasons.
 * Leaves Cancelled/Rejected records untouched unless literally identical to another Cancelled/Rejected.
 */
export function deduplicateAttendanceLeaveRequests(
  list: AttendanceLeaveRequest[]
): {
  items: AttendanceLeaveRequest[];
  duplicateIds: string[];
  duplicateCount: number;
} {
  if (!Array.isArray(list) || list.length <= 1) {
    return { items: Array.isArray(list) ? list : [], duplicateIds: [], duplicateCount: 0 };
  }

  const byId = new Map<string, AttendanceLeaveRequest>();
  for (const r of list) {
    if (!r?.id) continue;
    const prev = byId.get(r.id);
    byId.set(r.id, prev ? pickPreferredAttendanceLeave(prev, r) : r);
  }

  const activeGroups = new Map<string, AttendanceLeaveRequest[]>();
  const finalItems: AttendanceLeaveRequest[] = [];
  const duplicateIds: string[] = [];

  for (const req of byId.values()) {
    if (req.status === 'Cancelled' || req.status === 'Rejected') {
      finalItems.push(req);
      continue;
    }
    const sig = buildAttendanceLeaveSignature(req);
    const group = activeGroups.get(sig) || [];
    group.push(req);
    activeGroups.set(sig, group);
  }

  for (const group of activeGroups.values()) {
    if (group.length === 1) {
      finalItems.push(group[0]);
      continue;
    }
    let winner = group[0];
    for (let i = 1; i < group.length; i++) {
      winner = pickPreferredAttendanceLeave(winner, group[i]);
    }
    finalItems.push(winner);
    for (const item of group) {
      if (item.id !== winner.id) {
        duplicateIds.push(item.id);
      }
    }
  }

  // Preserve recent-first ordering
  finalItems.sort((a, b) => Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0));

  return {
    items: finalItems,
    duplicateIds,
    duplicateCount: duplicateIds.length,
  };
}

/**
 * Collapses exact duplicate LeaveRequest items on the unified HR leave calendar.
 * Also collapses legacy local records that mirror the exact same active leave request
 * under a different ID.
 */
export function deduplicateCalendarLeaveRequests(list: LeaveRequest[]): LeaveRequest[] {
  if (!Array.isArray(list) || list.length <= 1) {
    return Array.isArray(list) ? list : [];
  }

  const byId = new Map<string, LeaveRequest>();
  for (const r of list) {
    if (!r?.id) continue;
    const prev = byId.get(r.id);
    byId.set(r.id, prev ? pickPreferredCalendarLeave(prev, r) : r);
  }

  const activeBySig = new Map<string, LeaveRequest>();
  const rejected: LeaveRequest[] = [];

  for (const req of byId.values()) {
    if (req.status === 'Từ chối') {
      rejected.push(req);
      continue;
    }
    const sig = buildCalendarLeaveSignature(req);
    // Also match by exact userId if present and names differ slightly in spacing
    const prev = activeBySig.get(sig);
    activeBySig.set(sig, prev ? pickPreferredCalendarLeave(prev, req) : req);
  }

  return [...activeBySig.values(), ...rejected].sort((a, b) =>
    (b.startDate || '').localeCompare(a.startDate || '')
  );
}

/**
 * Server & client helper to detect exact duplicates (idempotent double-submit)
 * vs conflicting overlapping active leave requests for the same employee.
 */
export function detectExactOrOverlappingLeave(params: {
  userId: string;
  userName?: string;
  leaveCategory: string;
  dates: AttendanceLeaveDateEntry[];
  reason?: string;
  existingRequests: AttendanceLeaveRequest[];
  excludeRequestId?: string;
}): {
  exactDuplicate: AttendanceLeaveRequest | null;
  overlappingDates: Array<{ date: string; requestId: string; status: string }>;
} {
  const targetUserId = String(params.userId || '').trim();
  const targetUserNorm = normalizeLinkText(params.userName || '');
  const candSig = buildAttendanceLeaveSignature({
    userId: targetUserId,
    userName: params.userName || '',
    leaveCategory: params.leaveCategory as AttendanceLeaveRequest['leaveCategory'],
    dates: params.dates,
    reason: params.reason || '',
  });

  let exactDuplicate: AttendanceLeaveRequest | null = null;
  const overlappingDates: Array<{ date: string; requestId: string; status: string }> = [];

  for (const req of params.existingRequests) {
    if (!req) continue;
    if (params.excludeRequestId && req.id === params.excludeRequestId) continue;
    if (req.status === 'Cancelled' || req.status === 'Rejected') continue;

    const sameUser =
      (targetUserId && req.userId === targetUserId) ||
      (targetUserNorm && normalizeLinkText(req.userName) === targetUserNorm);
    if (!sameUser) continue;

    const existingSig = buildAttendanceLeaveSignature(req);
    if (existingSig === candSig) {
      exactDuplicate = exactDuplicate ? pickPreferredAttendanceLeave(exactDuplicate, req) : req;
      continue;
    }

    for (const cand of params.dates) {
      if (!cand?.date) continue;
      const matched = (req.dates || []).find((ed) => ed.date === cand.date);
      if (!matched) continue;
      const isConflict =
        matched.duration === 'full' ||
        cand.duration === 'full' ||
        matched.duration === cand.duration;
      if (isConflict) {
        overlappingDates.push({
          date: cand.date,
          requestId: req.id,
          status: req.status,
        });
      }
    }
  }

  return { exactDuplicate, overlappingDates };
}
