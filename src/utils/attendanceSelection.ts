export interface AttendanceCellCoord {
  rowIdx: number;
  day: number;
}

export interface AttendanceCellBounds {
  minRow: number;
  maxRow: number;
  minDay: number;
  maxDay: number;
}

export type ActiveRangeMode = 'add' | 'remove';

export function makeAttendanceCellKey(rowIdx: number, day: number): string {
  return `${rowIdx}:${day}`;
}

export function parseAttendanceCellKey(key: string): AttendanceCellCoord | null {
  const parts = key.split(':');
  if (parts.length !== 2) return null;
  const rowIdx = Number.parseInt(parts[0], 10);
  const day = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(rowIdx) || !Number.isFinite(day)) return null;
  return { rowIdx, day };
}

export function buildBoundsFromCoords(
  a: AttendanceCellCoord,
  b: AttendanceCellCoord
): AttendanceCellBounds {
  return {
    minRow: Math.min(a.rowIdx, b.rowIdx),
    maxRow: Math.max(a.rowIdx, b.rowIdx),
    minDay: Math.min(a.day, b.day),
    maxDay: Math.max(a.day, b.day),
  };
}

export function clampCellBounds(
  bounds: AttendanceCellBounds,
  rowCount: number,
  daysInMonth: number
): AttendanceCellBounds | null {
  if (rowCount <= 0 || daysInMonth <= 0) return null;
  const minRow = Math.max(0, Math.min(rowCount - 1, bounds.minRow));
  const maxRow = Math.max(0, Math.min(rowCount - 1, bounds.maxRow));
  const minDay = Math.max(1, Math.min(daysInMonth, bounds.minDay));
  const maxDay = Math.max(1, Math.min(daysInMonth, bounds.maxDay));
  if (minRow > maxRow || minDay > maxDay) return null;
  return { minRow, maxRow, minDay, maxDay };
}

export function isCoordInBounds(
  coord: AttendanceCellCoord,
  bounds: AttendanceCellBounds | null
): boolean {
  if (!bounds) return false;
  return (
    coord.rowIdx >= bounds.minRow &&
    coord.rowIdx <= bounds.maxRow &&
    coord.day >= bounds.minDay &&
    coord.day <= bounds.maxDay
  );
}

export function computeEffectiveSelectedKeys(params: {
  pinnedKeys: ReadonlySet<string>;
  activeRange: AttendanceCellBounds | null;
  activeRangeMode?: ActiveRangeMode;
  rowCount: number;
  daysInMonth: number;
}): Set<string> {
  const result = new Set<string>();
  const { pinnedKeys, activeRange, activeRangeMode = 'add', rowCount, daysInMonth } = params;

  if (rowCount <= 0 || daysInMonth <= 0) return result;

  for (const key of pinnedKeys) {
    const coord = parseAttendanceCellKey(key);
    if (
      coord &&
      coord.rowIdx >= 0 &&
      coord.rowIdx < rowCount &&
      coord.day >= 1 &&
      coord.day <= daysInMonth
    ) {
      result.add(key);
    }
  }

  if (activeRange) {
    const clamped = clampCellBounds(activeRange, rowCount, daysInMonth);
    if (clamped) {
      for (let r = clamped.minRow; r <= clamped.maxRow; r++) {
        for (let d = clamped.minDay; d <= clamped.maxDay; d++) {
          const k = makeAttendanceCellKey(r, d);
          if (activeRangeMode === 'remove') result.delete(k);
          else result.add(k);
        }
      }
    }
  }

  return result;
}

export function sortSelectedCoords(keys: ReadonlySet<string>): AttendanceCellCoord[] {
  const coords: AttendanceCellCoord[] = [];
  for (const k of keys) {
    const parsed = parseAttendanceCellKey(k);
    if (parsed) coords.push(parsed);
  }
  coords.sort((a, b) => (a.rowIdx !== b.rowIdx ? a.rowIdx - b.rowIdx : a.day - b.day));
  return coords;
}

export function getSelectionBoundingBox(
  keys: ReadonlySet<string>
): AttendanceCellBounds | null {
  if (keys.size === 0) return null;
  let minRow = Infinity;
  let maxRow = -Infinity;
  let minDay = Infinity;
  let maxDay = -Infinity;
  let found = false;

  for (const k of keys) {
    const coord = parseAttendanceCellKey(k);
    if (!coord) continue;
    found = true;
    if (coord.rowIdx < minRow) minRow = coord.rowIdx;
    if (coord.rowIdx > maxRow) maxRow = coord.rowIdx;
    if (coord.day < minDay) minDay = coord.day;
    if (coord.day > maxDay) maxDay = coord.day;
  }

  return found ? { minRow, maxRow, minDay, maxDay } : null;
}

export function isSelectionContiguousRect(keys: ReadonlySet<string>): boolean {
  if (keys.size <= 1) return true;
  const box = getSelectionBoundingBox(keys);
  if (!box) return false;
  const expectedSize = (box.maxRow - box.minRow + 1) * (box.maxDay - box.minDay + 1);
  return keys.size === expectedSize;
}

export function collectSelectedRowAndDaySets(keys: ReadonlySet<string>): {
  rows: Set<number>;
  days: Set<number>;
} {
  const rows = new Set<number>();
  const days = new Set<number>();
  for (const k of keys) {
    const coord = parseAttendanceCellKey(k);
    if (!coord) continue;
    rows.add(coord.rowIdx);
    days.add(coord.day);
  }
  return { rows, days };
}

export function buildBulkFillBatch<T extends { userId: string; fullName: string }>(params: {
  selectedKeys: ReadonlySet<string>;
  staffList: readonly T[];
  nextSymbol: string;
  rawSymbol?: string;
  fillEmptyOnly?: boolean;
  getCurrentSymbol?: (userId: string, dayOfMonth: number) => string;
}): {
  batch: Array<{
    userId: string;
    employeeName: string;
    dayOfMonth: number;
    nextSymbol: string;
    rawSymbol?: string;
  }>;
  skippedOccupiedCount: number;
} {
  const {
    selectedKeys,
    staffList,
    nextSymbol,
    rawSymbol,
    fillEmptyOnly = false,
    getCurrentSymbol,
  } = params;

  const coords = sortSelectedCoords(selectedKeys);
  const batch: Array<{
    userId: string;
    employeeName: string;
    dayOfMonth: number;
    nextSymbol: string;
    rawSymbol?: string;
  }> = [];
  let skippedOccupiedCount = 0;

  for (const { rowIdx, day } of coords) {
    const emp = staffList[rowIdx];
    if (!emp) continue;
    if (fillEmptyOnly && nextSymbol && getCurrentSymbol) {
      const existing = getCurrentSymbol(emp.userId, day).trim();
      if (existing) {
        skippedOccupiedCount++;
        continue;
      }
    }
    batch.push({
      userId: emp.userId,
      employeeName: emp.fullName,
      dayOfMonth: day,
      nextSymbol,
      rawSymbol,
    });
  }

  return { batch, skippedOccupiedCount };
}
