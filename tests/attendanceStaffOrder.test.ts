import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { StaffProfile } from '../src/types/hospital';
import {
  applyAttendanceStaffOrder,
  filterAttendanceVisibleStaff,
  formatAttendancePeriodKey,
  getEffectiveExcludedStaffIdsForPeriod,
  mergeExcludedSubsetIntoGlobalExcluded,
  mergePeriodExcludedSubsetIntoGlobalMap,
  mergeReorderedSubsetIntoGlobalOrder,
  moveStaffOrderItem,
  moveStaffOrderToPosition,
  reorderStaffOrderIds,
  sanitizeAttendanceExcludedStaffIds,
  sanitizeAttendanceStaffOrder,
  sanitizeExcludedStaffIdsByPeriod,
  sortStaffIdsByPreset,
} from '../src/utils/attendanceStaffOrder';

function makeStaff(userId: string, fullName: string, room: string): StaffProfile {
  return {
    userId,
    fullName,
    title: 'Nhân viên',
    role: 'Staff',
    departmentSection: room,
    room,
    specialty: '',
    experienceYears: 3,
    degrees: [],
    certificates: [],
    totalShiftsThisMonth: 0,
    leaveBalanceDays: 12,
    currentStatus: 'Đang làm việc',
  };
}

describe('Attendance Staff Order Helpers (attendanceStaffOrder.ts)', () => {
  it('sanitizes, trims, removes control chars, and deduplicates staff IDs', () => {
    assert.deepEqual(
      sanitizeAttendanceStaffOrder([
        ' NV-01 ',
        'NV-02\n\t',
        'NV-01',
        '',
        '   ',
        123,
        null,
        'NV-03',
      ]),
      ['NV-01', 'NV-02', 'NV-03']
    );
    assert.deepEqual(sanitizeAttendanceStaffOrder('not-an-array'), []);
  });

  it('applies custom order while keeping newly added unlisted staff stably at the bottom', () => {
    const staffList = [
      makeStaff('NV-1', 'Nguyễn A', 'XN'),
      makeStaff('NV-2', 'Trần B', 'NS'),
      makeStaff('NV-3', 'Lê C', 'XQ'),
      makeStaff('NV-4', 'Phạm D', 'SA'),
    ];

    const ordered = applyAttendanceStaffOrder(staffList, ['NV-3', 'NV-1', 'DELETED-NV']);
    assert.deepEqual(
      ordered.map((s) => s.userId),
      ['NV-3', 'NV-1', 'NV-2', 'NV-4']
    );

    // Empty or single-item edge cases
    assert.deepEqual(
      applyAttendanceStaffOrder(staffList, []).map((s) => s.userId),
      ['NV-1', 'NV-2', 'NV-3', 'NV-4']
    );
    assert.equal(applyAttendanceStaffOrder([], ['NV-1']).length, 0);
  });

  it('moves items up and down safely and respects list boundaries', () => {
    const start = ['NV-1', 'NV-2', 'NV-3'];
    assert.deepEqual(moveStaffOrderItem(start, 'NV-1', 'up'), start);
    assert.deepEqual(moveStaffOrderItem(start, 'NV-3', 'down'), start);
    assert.deepEqual(moveStaffOrderItem(start, 'NV-2', 'up'), ['NV-2', 'NV-1', 'NV-3']);
    assert.deepEqual(moveStaffOrderItem(start, 'NV-2', 'down'), ['NV-1', 'NV-3', 'NV-2']);
    assert.deepEqual(moveStaffOrderItem(start, 'MISSING', 'up'), start);
  });

  it('reorders items cleanly for drag-and-drop forward and backward moves', () => {
    const start = ['NV-1', 'NV-2', 'NV-3', 'NV-4'];
    assert.deepEqual(reorderStaffOrderIds(start, 'NV-4', 'NV-1'), ['NV-4', 'NV-1', 'NV-2', 'NV-3']);
    assert.deepEqual(reorderStaffOrderIds(start, 'NV-1', 'NV-3'), ['NV-2', 'NV-3', 'NV-1', 'NV-4']);
    assert.deepEqual(reorderStaffOrderIds(start, 'NV-2', 'NV-2'), start);
    assert.deepEqual(reorderStaffOrderIds(start, 'MISSING', 'NV-2'), start);
  });

  it('moves an employee directly to a typed 1-based STT position with bounds clamping', () => {
    const start = ['NV-1', 'NV-2', 'NV-3', 'NV-4'];
    assert.deepEqual(moveStaffOrderToPosition(start, 'NV-4', 1), ['NV-4', 'NV-1', 'NV-2', 'NV-3']);
    assert.deepEqual(moveStaffOrderToPosition(start, 'NV-1', 3), ['NV-2', 'NV-3', 'NV-1', 'NV-4']);
    assert.deepEqual(moveStaffOrderToPosition(start, 'NV-3', 0), ['NV-3', 'NV-1', 'NV-2', 'NV-4']);
    assert.deepEqual(moveStaffOrderToPosition(start, 'NV-1', 99), ['NV-2', 'NV-3', 'NV-4', 'NV-1']);
    assert.deepEqual(moveStaffOrderToPosition(start, 'NV-2', 2), start);
    assert.deepEqual(moveStaffOrderToPosition(start, 'NV-2', Number.NaN), start);
    assert.deepEqual(moveStaffOrderToPosition(start, 'MISSING', 1), start);
  });

  it('merges a filtered or scoped subset reorder without disturbing hidden staff positions', () => {
    // Global order mixes XN (1, 3, 5) and NS (2, 4)
    const globalOrder = ['NV-1', 'NV-2', 'NV-3', 'NV-4', 'NV-5'];
    // User filters to XN and reorders [NV-5, NV-1, NV-3]
    const merged = mergeReorderedSubsetIntoGlobalOrder(globalOrder, ['NV-5', 'NV-1', 'NV-3']);
    assert.deepEqual(merged, ['NV-5', 'NV-2', 'NV-1', 'NV-4', 'NV-3']);
  });

  it('sorts by room_name and Vietnamese given name presets cleanly', () => {
    const staffList = [
      makeStaff('NV-1', 'Nguyễn Văn Tươi', 'Phòng Xét Nghiệm'),
      makeStaff('NV-2', 'Hoàng Thị Ánh', 'Phòng Nội Soi'),
      makeStaff('NV-3', 'Vũ Văn Bình', 'Phòng Xét Nghiệm'),
      makeStaff('NV-4', 'Lê Minh Dũng', 'Phòng Nội Soi'),
    ];

    const byRoom = sortStaffIdsByPreset(staffList, 'room_name');
    assert.deepEqual(byRoom, ['NV-2', 'NV-4', 'NV-3', 'NV-1']);

    const byName = sortStaffIdsByPreset(staffList, 'name');
    assert.deepEqual(byName, ['NV-2', 'NV-3', 'NV-4', 'NV-1']);
  });

  it('sanitizes excluded staff IDs and filters attendance lists while showing newly hired staff', () => {
    assert.deepEqual(
      sanitizeAttendanceExcludedStaffIds([' NV-2 ', 'NV-2', '', 'NV-4\t', null]),
      ['NV-2', 'NV-4']
    );

    const staffList = [
      makeStaff('NV-1', 'Nguyễn A', 'XN'),
      makeStaff('NV-2', 'Trần B', 'NS'),
      makeStaff('NV-3', 'Lê C', 'XQ'),
      makeStaff('NV-NEW', 'Nhân viên mới', 'SA'),
    ];

    const visible = filterAttendanceVisibleStaff(staffList, ['NV-2', 'DELETED-NV']);
    assert.deepEqual(
      visible.map((s) => s.userId),
      ['NV-1', 'NV-3', 'NV-NEW']
    );

    // Restoring by passing empty exclusion shows all staff again
    assert.deepEqual(
      filterAttendanceVisibleStaff(staffList, []).map((s) => s.userId),
      ['NV-1', 'NV-2', 'NV-3', 'NV-NEW']
    );
  });

  it('merges scoped exclusion changes without wiping exclusions in other rooms/departments', () => {
    // NV-1, NV-2 in XN (manager's scope); NV-9 in XQ (excluded by another manager)
    const globalExcluded = ['NV-2', 'NV-9'];
    const scopedIds = ['NV-1', 'NV-2', 'NV-3'];

    // Manager restores NV-2 and excludes NV-1
    const nextMerged = mergeExcludedSubsetIntoGlobalExcluded(globalExcluded, scopedIds, [
      'NV-1',
      'NV-999',
    ]);
    assert.deepEqual(nextMerged, ['NV-9', 'NV-1']);

    // Manager restores everyone in scope
    const restoredAll = mergeExcludedSubsetIntoGlobalExcluded(globalExcluded, scopedIds, []);
    assert.deepEqual(restoredAll, ['NV-9']);
  });

  it('sanitizes per-period exclusion maps, merges RBAC scopes, and protects staff with recorded cells', () => {
    assert.equal(formatAttendancePeriodKey(2026, 1), '2026-01');
    assert.equal(formatAttendancePeriodKey(2026, 12), '2026-12');

    assert.deepEqual(
      sanitizeExcludedStaffIdsByPeriod({
        '2026-12': [' NV-1 ', 'NV-1', 'NV-2'],
        '2026-13': ['NV-BAD'],
        invalid: ['NV-BAD'],
        '2027-01': [],
      }),
      { '2026-12': ['NV-1', 'NV-2'] }
    );

    const effective = getEffectiveExcludedStaffIdsForPeriod(
      {
        excludedStaffIds: ['NV-GLOBAL'],
        excludedStaffIdsByPeriod: {
          '2026-12': ['NV-DEC-HIDE'],
          '2027-01': ['NV-JAN-HIDE'],
        },
      },
      2026,
      12
    );
    assert.deepEqual(effective, ['NV-GLOBAL', 'NV-DEC-HIDE']);

    const staffList = [
      makeStaff('NV-1', 'Nguyễn A', 'XN'),
      makeStaff('NV-GLOBAL', 'Trần B', 'NS'),
      makeStaff('NV-PERIOD', 'Lê C', 'XQ'),
    ];
    // Global exclusion does NOT hide someone with recorded cells in that historical month;
    // explicit per-period exclusion DOES hide them for that specific month.
    const visible = filterAttendanceVisibleStaff(staffList, ['NV-GLOBAL'], {
      recordedUserIds: new Set(['NV-GLOBAL', 'NV-PERIOD']),
      periodExcludedIds: ['NV-PERIOD'],
    });
    assert.deepEqual(
      visible.map((s) => s.userId),
      ['NV-1', 'NV-GLOBAL']
    );

    // RBAC-safe period map merge leaves other months and out-of-scope staff untouched
    const updatedMap = mergePeriodExcludedSubsetIntoGlobalMap(
      {
        '2026-11': ['NV-KEEP'],
        '2026-12': ['NV-OLD', 'NV-OTHER-ROOM'],
      },
      '2026-12',
      ['NV-OLD', 'NV-NEW-HIDE'],
      ['NV-NEW-HIDE']
    );
    assert.deepEqual(updatedMap, {
      '2026-11': ['NV-KEEP'],
      '2026-12': ['NV-OTHER-ROOM', 'NV-NEW-HIDE'],
    });

    // Clearing last ID deletes the empty period key
    const clearedMap = mergePeriodExcludedSubsetIntoGlobalMap(
      { '2026-12': ['NV-1'] },
      '2026-12',
      ['NV-1'],
      []
    );
    assert.deepEqual(clearedMap, {});
  });
});
