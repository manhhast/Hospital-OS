import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deduplicateAttendanceLeaveRequests,
  deduplicateCalendarLeaveRequests,
  detectExactOrOverlappingLeave,
} from '../src/utils/leaveDeduplication';
import type { AttendanceLeaveRequest } from '../src/types/attendance';
import type { LeaveRequest } from '../src/types/hospital';

function makeAttReq(overrides: Partial<AttendanceLeaveRequest>): AttendanceLeaveRequest {
  return {
    id: overrides.id || 'LR-1',
    userId: overrides.userId || 'U-HA',
    userName: overrides.userName || 'Nguyễn Mạnh Hà',
    department: overrides.department || 'Phòng X-Quang',
    year: overrides.year || 2026,
    leaveCategory: overrides.leaveCategory || 'annual_leave',
    symbolCode: overrides.symbolCode || '1/2P',
    dates: overrides.dates || [{ date: '2026-12-19', duration: 'half_afternoon', weight: 0.5 }],
    totalDays: overrides.totalDays ?? 0.5,
    reason: overrides.reason || 'Việc riêng',
    status: overrides.status || 'Submitted',
    syncedToAttendance: false,
    auditHistory: overrides.auditHistory || [],
    version: 1,
    createdAt: overrides.createdAt || '2026-12-19T11:28:01.000Z',
    updatedAtMs: overrides.updatedAtMs || 1700000000000,
  };
}

test('deduplicateAttendanceLeaveRequests: collapses triple-submitted identical request keeping Approved winner', () => {
  const r1 = makeAttReq({ id: 'LR-A', status: 'Approved', auditHistory: [{ action: 'Tạo', actorId: '1', actorName: 'Hà', timestamp: '' }, { action: 'Duyệt', actorId: '1', actorName: 'Admin', timestamp: '' }] });
  const r2 = makeAttReq({ id: 'LR-B', status: 'Approved', auditHistory: [{ action: 'Tạo', actorId: '1', actorName: 'Hà', timestamp: '' }] });
  const r3 = makeAttReq({ id: 'LR-C', status: 'Submitted', auditHistory: [{ action: 'Tạo', actorId: '1', actorName: 'Hà', timestamp: '' }] });

  const result = deduplicateAttendanceLeaveRequests([r1, r2, r3]);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'LR-A');
  assert.equal(result.duplicateCount, 2);
  assert.deepEqual(result.duplicateIds.sort(), ['LR-B', 'LR-C']);
});

test('deduplicateAttendanceLeaveRequests: preserves distinct half_morning and half_afternoon on same day', () => {
  const morning = makeAttReq({
    id: 'LR-AM',
    dates: [{ date: '2026-12-19', duration: 'half_morning', weight: 0.5 }],
    reason: 'Khám bệnh',
  });
  const afternoon = makeAttReq({
    id: 'LR-PM',
    dates: [{ date: '2026-12-19', duration: 'half_afternoon', weight: 0.5 }],
    reason: 'Việc riêng',
  });

  const result = deduplicateAttendanceLeaveRequests([morning, afternoon]);
  assert.equal(result.items.length, 2);
  assert.equal(result.duplicateCount, 0);
});

test('deduplicateCalendarLeaveRequests: collapses legacy mirror + duplicate active calendar cards', () => {
  const c1: LeaveRequest = {
    id: 'LR-PG-1',
    userId: 'U-HA',
    userName: 'Nguyễn Mạnh Hà',
    userRole: 'Điều dưỡng',
    leaveType: 'Phép năm',
    startDate: '2026-12-19',
    endDate: '2026-12-19',
    totalDays: 0.5,
    durationType: 'half_afternoon',
    dates: [{ date: '2026-12-19', duration: 'half_afternoon', weight: 0.5 }],
    reason: 'Việc riêng',
    status: 'Đã phê duyệt',
    createdAt: '2026-12-19T11:28:01.000Z',
  };
  const c2: LeaveRequest = {
    ...c1,
    id: 'LR-PG-2',
    status: 'Chờ duyệt',
  };
  const c3: LeaveRequest = {
    ...c1,
    id: 'LR-LEGACY-99',
    status: 'Chờ duyệt',
    dates: undefined,
  };

  const out = deduplicateCalendarLeaveRequests([c2, c1, c3]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'LR-PG-1');
  assert.equal(out[0].status, 'Đã phê duyệt');
});

test('detectExactOrOverlappingLeave: identifies idempotent exact duplicate vs conflicting overlap', () => {
  const existing = [
    makeAttReq({
      id: 'LR-EXIST',
      status: 'Submitted',
      dates: [{ date: '2026-12-19', duration: 'half_afternoon', weight: 0.5 }],
      reason: 'Việc riêng',
    }),
  ];

  // Exact duplicate
  const exact = detectExactOrOverlappingLeave({
    userId: 'U-HA',
    userName: 'Nguyễn Mạnh Hà',
    leaveCategory: 'annual_leave',
    dates: [{ date: '2026-12-19', duration: 'half_afternoon', weight: 0.5 }],
    reason: '  việc   riêng ',
    existingRequests: existing,
  });
  assert.equal(exact.exactDuplicate?.id, 'LR-EXIST');
  assert.equal(exact.overlappingDates.length, 0);

  // Full day overlapping half_afternoon -> conflict
  const conflict = detectExactOrOverlappingLeave({
    userId: 'U-HA',
    userName: 'Nguyễn Mạnh Hà',
    leaveCategory: 'annual_leave',
    dates: [{ date: '2026-12-19', duration: 'full', weight: 1 }],
    reason: 'Lý do khác',
    existingRequests: existing,
  });
  assert.equal(conflict.exactDuplicate, null);
  assert.equal(conflict.overlappingDates.length, 1);
  assert.equal(conflict.overlappingDates[0].date, '2026-12-19');

  // Opposite half-day -> allowed!
  const allowed = detectExactOrOverlappingLeave({
    userId: 'U-HA',
    userName: 'Nguyễn Mạnh Hà',
    leaveCategory: 'annual_leave',
    dates: [{ date: '2026-12-19', duration: 'half_morning', weight: 0.5 }],
    reason: 'Khám sức khỏe',
    existingRequests: existing,
  });
  assert.equal(allowed.exactDuplicate, null);
  assert.equal(allowed.overlappingDates.length, 0);

  // Editing self -> excluded
  const editing = detectExactOrOverlappingLeave({
    userId: 'U-HA',
    userName: 'Nguyễn Mạnh Hà',
    leaveCategory: 'annual_leave',
    dates: [{ date: '2026-12-19', duration: 'half_afternoon', weight: 0.5 }],
    reason: 'Cập nhật lý do',
    existingRequests: existing,
    excludeRequestId: 'LR-EXIST',
  });
  assert.equal(editing.exactDuplicate, null);
  assert.equal(editing.overlappingDates.length, 0);
});
