import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBoundsFromCoords,
  buildBulkFillBatch,
  collectSelectedRowAndDaySets,
  computeEffectiveSelectedKeys,
  getSelectionBoundingBox,
  isSelectionContiguousRect,
  makeAttendanceCellKey,
  sortSelectedCoords,
} from '../src/utils/attendanceSelection';

describe('attendanceSelection utilities', () => {
  it('computes rectangular drag/shift selection clamped to grid bounds', () => {
    const keys = computeEffectiveSelectedKeys({
      pinnedKeys: new Set(),
      activeRange: buildBoundsFromCoords({ rowIdx: 0, day: 1 }, { rowIdx: 4, day: 21 }),
      rowCount: 10,
      daysInMonth: 31,
    });
    assert.equal(keys.size, 5 * 21);
    assert.equal(isSelectionContiguousRect(keys), true);
    assert.deepEqual(getSelectionBoundingBox(keys), {
      minRow: 0,
      maxRow: 4,
      minDay: 1,
      maxDay: 21,
    });
  });

  it('supports Ctrl+Click non-contiguous addition and subtraction', () => {
    const base = new Set<string>([
      makeAttendanceCellKey(0, 1),
      makeAttendanceCellKey(0, 2),
      makeAttendanceCellKey(1, 1),
    ]);

    const added = computeEffectiveSelectedKeys({
      pinnedKeys: base,
      activeRange: buildBoundsFromCoords({ rowIdx: 3, day: 5 }, { rowIdx: 3, day: 6 }),
      activeRangeMode: 'add',
      rowCount: 5,
      daysInMonth: 10,
    });
    assert.equal(added.size, 5);
    assert.equal(isSelectionContiguousRect(added), false);
    assert.equal(added.has(makeAttendanceCellKey(3, 5)), true);
    assert.equal(added.has(makeAttendanceCellKey(3, 6)), true);

    const removed = computeEffectiveSelectedKeys({
      pinnedKeys: added,
      activeRange: buildBoundsFromCoords({ rowIdx: 0, day: 2 }, { rowIdx: 0, day: 2 }),
      activeRangeMode: 'remove',
      rowCount: 5,
      daysInMonth: 10,
    });
    assert.equal(removed.size, 4);
    assert.equal(removed.has(makeAttendanceCellKey(0, 2)), false);
  });

  it('filters out-of-bounds pinned keys safely after search/filter changes', () => {
    const pinned = new Set<string>([
      makeAttendanceCellKey(0, 1),
      makeAttendanceCellKey(8, 2),
      makeAttendanceCellKey(1, 31),
    ]);
    const effective = computeEffectiveSelectedKeys({
      pinnedKeys: pinned,
      activeRange: null,
      rowCount: 3,
      daysInMonth: 30,
    });
    assert.deepEqual(Array.from(effective), [makeAttendanceCellKey(0, 1)]);
  });

  it('collects row/day highlight sets and sorts coordinates row-major', () => {
    const keys = new Set<string>([
      makeAttendanceCellKey(2, 5),
      makeAttendanceCellKey(0, 9),
      makeAttendanceCellKey(0, 1),
    ]);
    const sorted = sortSelectedCoords(keys);
    assert.deepEqual(sorted, [
      { rowIdx: 0, day: 1 },
      { rowIdx: 0, day: 9 },
      { rowIdx: 2, day: 5 },
    ]);
    const { rows, days } = collectSelectedRowAndDaySets(keys);
    assert.deepEqual(Array.from(rows).sort(), [0, 2]);
    assert.deepEqual(Array.from(days).sort(), [1, 5, 9]);
  });

  it('builds bulk-fill batches with optional fillEmptyOnly protection', () => {
    const staffList = [
      { userId: 'u1', fullName: 'Nguyễn Văn A' },
      { userId: 'u2', fullName: 'Trần Thị B' },
    ];
    const existing = new Map<string, string>([
      ['u1:2', 'P'],
      ['u2:1', 'CT'],
    ]);
    const keys = new Set<string>([
      makeAttendanceCellKey(0, 1),
      makeAttendanceCellKey(0, 2),
      makeAttendanceCellKey(1, 1),
      makeAttendanceCellKey(1, 2),
    ]);

    const overwriteRes = buildBulkFillBatch({
      selectedKeys: keys,
      staffList,
      nextSymbol: 'X',
      rawSymbol: 'X',
      fillEmptyOnly: false,
      getCurrentSymbol: (uid, d) => existing.get(`${uid}:${d}`) || '',
    });
    assert.equal(overwriteRes.batch.length, 4);
    assert.equal(overwriteRes.skippedOccupiedCount, 0);

    const emptyOnlyRes = buildBulkFillBatch({
      selectedKeys: keys,
      staffList,
      nextSymbol: 'X',
      rawSymbol: 'X',
      fillEmptyOnly: true,
      getCurrentSymbol: (uid, d) => existing.get(`${uid}:${d}`) || '',
    });
    assert.equal(emptyOnlyRes.batch.length, 2);
    assert.equal(emptyOnlyRes.skippedOccupiedCount, 2);
    assert.deepEqual(
      emptyOnlyRes.batch.map((b) => `${b.userId}:${b.dayOfMonth}`),
      ['u1:1', 'u2:2']
    );
  });
});
