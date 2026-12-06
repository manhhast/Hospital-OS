import type { StaffProfile } from '../types/hospital';
import { formatAttendanceRoomAbbreviation } from './attendanceEngine';

export const MAX_ATTENDANCE_STAFF_ORDER_ITEMS = 500;

export function sanitizeAttendanceStaffOrder(rawOrder: unknown): string[] {
  if (!Array.isArray(rawOrder)) return [];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const item of rawOrder) {
    if (typeof item !== 'string') continue;
    const id = item.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 120);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    cleaned.push(id);
    if (cleaned.length >= MAX_ATTENDANCE_STAFF_ORDER_ITEMS) break;
  }
  return cleaned;
}

export function applyAttendanceStaffOrder(
  staffList: StaffProfile[],
  customOrder?: string[]
): StaffProfile[] {
  if (!Array.isArray(staffList) || staffList.length <= 1) {
    return staffList;
  }
  const cleanOrder = sanitizeAttendanceStaffOrder(customOrder);
  if (cleanOrder.length === 0) {
    return staffList;
  }

  const rankMap = new Map<string, number>();
  cleanOrder.forEach((id, idx) => rankMap.set(id, idx));

  const originalIndexMap = new Map<string, number>();
  staffList.forEach((s, idx) => originalIndexMap.set(s.userId, idx));

  return [...staffList].sort((a, b) => {
    const rankA = rankMap.get(a.userId);
    const rankB = rankMap.get(b.userId);
    if (rankA !== undefined && rankB !== undefined) {
      return rankA - rankB;
    }
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return (originalIndexMap.get(a.userId) ?? 0) - (originalIndexMap.get(b.userId) ?? 0);
  });
}

export function moveStaffOrderItem(
  orderedIds: string[],
  targetId: string,
  direction: 'up' | 'down'
): string[] {
  const idx = orderedIds.indexOf(targetId);
  if (idx < 0) return orderedIds;
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= orderedIds.length) return orderedIds;
  const next = [...orderedIds];
  [next[idx], next[swapIdx]] = [next[swapIdx], next[idx]];
  return next;
}

export function reorderStaffOrderIds(
  orderedIds: string[],
  fromId: string,
  toId: string
): string[] {
  if (!fromId || !toId || fromId === toId) return orderedIds;
  const fromIdx = orderedIds.indexOf(fromId);
  const toIdx = orderedIds.indexOf(toId);
  if (fromIdx < 0 || toIdx < 0) return orderedIds;
  const next = [...orderedIds];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

export function moveStaffOrderToPosition(
  orderedIds: string[],
  targetId: string,
  oneBasedPosition: number
): string[] {
  if (!targetId || orderedIds.length <= 1 || !Number.isFinite(oneBasedPosition)) {
    return orderedIds;
  }
  const fromIdx = orderedIds.indexOf(targetId);
  if (fromIdx < 0) return orderedIds;
  const clampedPos = Math.max(1, Math.min(orderedIds.length, Math.round(oneBasedPosition)));
  const toIdx = clampedPos - 1;
  if (fromIdx === toIdx) return orderedIds;
  const next = [...orderedIds];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

/**
 * Merges a reordered visible subset of userIds back into the full staff order list,
 * preserving the exact relative positions of any hidden/filtered employees.
 */
export function mergeReorderedSubsetIntoGlobalOrder(
  globalOrderedIds: string[],
  reorderedSubsetIds: string[]
): string[] {
  const cleanGlobal = sanitizeAttendanceStaffOrder(globalOrderedIds);
  const cleanSubset = sanitizeAttendanceStaffOrder(reorderedSubsetIds);
  if (cleanSubset.length === 0) return cleanGlobal;

  const subsetSet = new Set(cleanSubset);
  const subsetQueue = cleanSubset.filter((id) => cleanGlobal.includes(id));
  const extraIds = cleanSubset.filter((id) => !cleanGlobal.includes(id));

  let queueIdx = 0;
  const merged = cleanGlobal.map((id) => {
    if (!subsetSet.has(id)) return id;
    const replacement = subsetQueue[queueIdx];
    queueIdx += 1;
    return replacement ?? id;
  });

  return sanitizeAttendanceStaffOrder([...merged, ...extraIds]);
}

function extractVietnameseGivenNameKey(fullName: string): string {
  const clean = String(fullName || '').trim();
  if (!clean) return '';
  const parts = clean.split(/\s+/);
  const givenName = parts[parts.length - 1] || clean;
  return `${givenName} ${clean}`;
}

export function sortStaffIdsByPreset(
  staffList: StaffProfile[],
  preset: 'room_name' | 'name',
  defaultOrderIds?: string[]
): string[] {
  const list = [...staffList];
  if (preset === 'room_name') {
    list.sort((a, b) => {
      const roomA = formatAttendanceRoomAbbreviation(a.room || a.departmentSection);
      const roomB = formatAttendanceRoomAbbreviation(b.room || b.departmentSection);
      const roomCmp = roomA.localeCompare(roomB, 'vi');
      if (roomCmp !== 0) return roomCmp;
      return extractVietnameseGivenNameKey(a.fullName).localeCompare(
        extractVietnameseGivenNameKey(b.fullName),
        'vi'
      );
    });
    return list.map((s) => s.userId);
  }

  list.sort((a, b) =>
    extractVietnameseGivenNameKey(a.fullName).localeCompare(
      extractVietnameseGivenNameKey(b.fullName),
      'vi'
    )
  );
  if (defaultOrderIds && defaultOrderIds.length > 0) {
    // Stable fallback already handled
  }
  return list.map((s) => s.userId);
}

export function sanitizeAttendanceExcludedStaffIds(rawExcluded: unknown): string[] {
  return sanitizeAttendanceStaffOrder(rawExcluded);
}

export function filterAttendanceVisibleStaff(
  staffList: StaffProfile[],
  excludedStaffIds?: string[]
): StaffProfile[] {
  if (!Array.isArray(staffList) || staffList.length === 0) return staffList;
  const cleanExcluded = sanitizeAttendanceExcludedStaffIds(excludedStaffIds);
  if (cleanExcluded.length === 0) return staffList;
  const excludedSet = new Set(cleanExcluded);
  return staffList.filter((s) => !excludedSet.has(s.userId));
}

/**
 * Merges excluded staff changes within a manager's visible scope into the global excluded list,
 * leaving exclusions for out-of-scope employees untouched.
 */
export function mergeExcludedSubsetIntoGlobalExcluded(
  globalExcludedIds: string[],
  scopedStaffIds: string[],
  nextScopedExcludedIds: string[]
): string[] {
  const cleanGlobal = sanitizeAttendanceExcludedStaffIds(globalExcludedIds);
  const cleanScoped = sanitizeAttendanceStaffOrder(scopedStaffIds);
  if (cleanScoped.length === 0) return cleanGlobal;

  const scopedSet = new Set(cleanScoped);
  const nextScopedSet = new Set(sanitizeAttendanceExcludedStaffIds(nextScopedExcludedIds));
  const outOfScopeExcluded = cleanGlobal.filter((id) => !scopedSet.has(id));
  const inScopeExcluded = Array.from(nextScopedSet).filter((id) => scopedSet.has(id));
  return sanitizeAttendanceExcludedStaffIds([...outOfScopeExcluded, ...inScopeExcluded]);
}

