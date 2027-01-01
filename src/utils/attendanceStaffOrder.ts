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

export const MAX_ATTENDANCE_PERIOD_EXCLUSION_KEYS = 240;
const PERIOD_KEY_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

export function formatAttendancePeriodKey(year: number, month: number): string {
  const safeYear = Math.max(1970, Math.min(2200, Math.trunc(year)));
  const safeMonth = Math.max(1, Math.min(12, Math.trunc(month)));
  return `${safeYear}-${String(safeMonth).padStart(2, '0')}`;
}

export function isValidAttendancePeriodKey(key: unknown): key is string {
  return typeof key === 'string' && PERIOD_KEY_REGEX.test(key.trim());
}

export function sanitizeAttendanceExcludedStaffIds(rawExcluded: unknown): string[] {
  return sanitizeAttendanceStaffOrder(rawExcluded);
}

export function sanitizeExcludedStaffIdsByPeriod(
  rawMap: unknown
): Record<string, string[]> {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
  const cleaned: Record<string, string[]> = {};
  const entries = Object.entries(rawMap as Record<string, unknown>);
  let count = 0;
  for (const [rawKey, rawIds] of entries) {
    const key = String(rawKey || '').trim();
    if (!isValidAttendancePeriodKey(key)) continue;
    const ids = sanitizeAttendanceExcludedStaffIds(rawIds);
    if (ids.length === 0) continue;
    cleaned[key] = ids;
    count += 1;
    if (count >= MAX_ATTENDANCE_PERIOD_EXCLUSION_KEYS) break;
  }
  return cleaned;
}

export function getEffectiveExcludedStaffIdsForPeriod(
  settings: {
    excludedStaffIds?: string[];
    excludedStaffIdsByPeriod?: Record<string, string[]>;
  },
  year: number,
  month: number
): string[] {
  const periodKey = formatAttendancePeriodKey(year, month);
  const globalIds = sanitizeAttendanceExcludedStaffIds(settings.excludedStaffIds);
  const periodIds = sanitizeAttendanceExcludedStaffIds(
    settings.excludedStaffIdsByPeriod?.[periodKey]
  );
  return sanitizeAttendanceExcludedStaffIds([...globalIds, ...periodIds]);
}

export interface FilterAttendanceVisibleStaffOptions {
  /** Staff IDs that already have recorded cells in the active month (protected from global exclusions). */
  recordedUserIds?: Set<string>;
  /** Staff IDs explicitly excluded for the active month specifically (always hidden even if they have cells). */
  periodExcludedIds?: Set<string> | string[];
}

export function filterAttendanceVisibleStaff(
  staffList: StaffProfile[],
  excludedStaffIds?: string[],
  options?: FilterAttendanceVisibleStaffOptions
): StaffProfile[] {
  if (!Array.isArray(staffList) || staffList.length === 0) return staffList;
  const cleanGlobalExcluded = sanitizeAttendanceExcludedStaffIds(excludedStaffIds);
  const periodExcludedSet =
    options?.periodExcludedIds instanceof Set
      ? options.periodExcludedIds
      : new Set(sanitizeAttendanceExcludedStaffIds(options?.periodExcludedIds));

  if (cleanGlobalExcluded.length === 0 && periodExcludedSet.size === 0) {
    return staffList;
  }
  const globalExcludedSet = new Set(cleanGlobalExcluded);
  const recordedSet = options?.recordedUserIds;

  return staffList.filter((s) => {
    if (periodExcludedSet.has(s.userId)) return false;
    if (globalExcludedSet.has(s.userId)) {
      return Boolean(recordedSet && recordedSet.has(s.userId));
    }
    return true;
  });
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

/**
 * Updates exclusions for a single period ("YYYY-MM") within the caller's RBAC scope,
 * leaving other months and out-of-scope staff untouched.
 */
export function mergePeriodExcludedSubsetIntoGlobalMap(
  existingMap: Record<string, string[]> | undefined,
  periodKey: string,
  scopedStaffIds: string[],
  nextScopedExcludedIds: string[]
): Record<string, string[]> {
  const cleanedMap = sanitizeExcludedStaffIdsByPeriod(existingMap);
  const cleanKey = periodKey.trim();
  if (!isValidAttendancePeriodKey(cleanKey)) return cleanedMap;

  const currentPeriodIds = cleanedMap[cleanKey] || [];
  const mergedPeriodIds =
    scopedStaffIds.length > 0
      ? mergeExcludedSubsetIntoGlobalExcluded(
          currentPeriodIds,
          scopedStaffIds,
          nextScopedExcludedIds
        )
      : sanitizeAttendanceExcludedStaffIds(nextScopedExcludedIds);

  if (mergedPeriodIds.length === 0) {
    delete cleanedMap[cleanKey];
  } else {
    cleanedMap[cleanKey] = mergedPeriodIds;
  }
  return cleanedMap;
}
