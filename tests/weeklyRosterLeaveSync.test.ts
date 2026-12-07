import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AttendanceLeaveRequest } from '../src/types/attendance';
import type { LeaveRequest } from '../src/types/hospital';
import type { WeeklyRosterEmployeeRow } from '../src/types/weeklyRoster';
import {
  buildClsBatchSubmitPayloads,
  buildClsLeaveReviewIndex,
  collectMonthLeaveEntries,
  isClsDepartment,
  normalizeClsMatchName,
} from '../src/utils/weeklyRosterLeaveSync';

function makeEmployee(
  overrides: Partial<WeeklyRosterEmployeeRow>
): WeeklyRosterEmployeeRow {
  return {
    rowNumber: 11,
    stt: 1,
    department: 'CLS',
    fullName: 'Nguyễn Mạnh Hà',
    gender: 'Nam',
    specialty: 'CNĐD',
    days: {},
    totalWorkDays: 0,
    totalLeaveDays: 0,
    note: '',
    ...overrides,
  };
}

describe('weeklyRosterLeaveSync', () => {
  it('identifies CLS departments and normalizes employee names with punctuation', () => {
    assert.equal(isClsDepartment('CLS'), true);
    assert.equal(isClsDepartment('Khoa Cận Lâm Sàng'), true);
    assert.equal(isClsDepartment('khoa cls'), true);
    assert.equal(isClsDepartment('Nội - Nhi'), false);
    assert.equal(isClsDepartment('Ngoại'), false);

    assert.equal(
      normalizeClsMatchName('Hoàng Thị Linh San.'),
      normalizeClsMatchName('Hoàng Thị Linh San')
    );
    assert.equal(normalizeClsMatchName('  Đỗ   Thị Kiều Lâm '), 'do thi kieu lam');
  });

  it('collects leave entries from both HR Leave Calendar and Attendance Leave Requests', () => {
    const hrLeaveRequests: LeaveRequest[] = [
      {
        id: 'LR-1',
        userId: 'U-1',
        userName: 'Nguyễn Mạnh Hà',
        userRole: 'Điều dưỡng',
        leaveType: 'Phép năm',
        startDate: '30/11/2026',
        endDate: '02/12/2026',
        totalDays: 3,
        reason: 'Việc gia đình',
        status: 'Đã phê duyệt',
        createdAt: '2026-11-25',
      },
      {
        id: 'LR-2',
        userId: 'U-2',
        userName: 'Vũ Thị Thư',
        userRole: 'KTV',
        leaveType: 'Nghỉ ốm',
        startDate: '2026-12-10',
        endDate: '2026-12-10',
        totalDays: 1,
        reason: 'Khám bệnh',
        status: 'Từ chối',
        createdAt: '2026-12-01',
      },
      {
        id: 'LR-3',
        userId: 'U-3',
        userName: 'Đỗ Thị Kiều Lâm',
        userRole: 'KTV',
        leaveType: 'Học tập',
        startDate: '2026-12-19',
        endDate: '2026-12-20',
        totalDays: 2,
        reason: 'Học T7, CN',
        status: 'Chờ duyệt',
        createdAt: '2026-12-01',
      },
    ];

    const attendanceLeaveRequests: AttendanceLeaveRequest[] = [
      {
        id: 'AL-1',
        userId: 'U-4',
        userName: 'Hoàng Thị Linh San',
        department: 'CLS',
        year: 2026,
        leaveCategory: 'annual_leave',
        symbolCode: 'P',
        dates: [
          { date: '2026-12-15', duration: 'half_morning', weight: 0.5 },
          { date: '2026-12-16', duration: 'half_afternoon', weight: 0.5 },
        ],
        totalDays: 1,
        reason: 'Xin nghỉ nửa ngày',
        status: 'Approved',
        createdAt: '2026-12-01T08:00:00.000Z',
        auditHistory: [],
        version: 1,
        updatedAtMs: 1000,
      },
      {
        id: 'AL-2',
        userId: 'U-5',
        userName: 'Nguyễn Thu Hà',
        department: 'CLS',
        year: 2026,
        leaveCategory: 'sick_leave',
        symbolCode: 'Ô',
        dates: [{ date: '2026-12-18', duration: 'full', weight: 1 }],
        totalDays: 1,
        reason: 'Hủy',
        status: 'Rejected',
        createdAt: '2026-12-01T08:00:00.000Z',
        auditHistory: [],
        version: 1,
        updatedAtMs: 1000,
      },
    ];

    const entries = collectMonthLeaveEntries({
      year: 2026,
      month: 12,
      hrLeaveRequests,
      attendanceLeaveRequests,
    });

    assert.deepEqual(
      entries.map((e) => `${e.normalizedName}:${e.day}:${e.suggestedCode}`),
      [
        'nguyen manh ha:01:P',
        'nguyen manh ha:02:P',
        'do thi kieu lam:19:H',
        'do thi kieu lam:20:H',
        'hoang thi linh san:15:C/P',
        'hoang thi linh san:16:S/P',
      ]
    );
  });

  it('matches only CLS employees and distinguishes unmarked vs already marked leaves defaulting to 0', () => {
    const employees: WeeklyRosterEmployeeRow[] = [
      makeEmployee({
        rowNumber: 11,
        department: 'CLS',
        fullName: 'Nguyễn Mạnh Hà',
        days: { '01': '0', '02': 'X' },
      }),
      makeEmployee({
        rowNumber: 12,
        department: 'CLS',
        fullName: 'Hoàng Thị Linh San.',
        days: { '15': '' },
      }),
      makeEmployee({
        rowNumber: 13,
        department: 'Nội - Nhi',
        fullName: 'Trần Văn Bình',
        days: { '01': '' },
      }),
    ];

    const entries = collectMonthLeaveEntries({
      year: 2026,
      month: 12,
      hrLeaveRequests: [
        {
          id: 'LR-1',
          userId: 'U-1',
          userName: 'Nguyễn Mạnh Hà',
          userRole: 'Điều dưỡng',
          leaveType: 'Phép năm',
          startDate: '2026-12-01',
          endDate: '2026-12-02',
          totalDays: 2,
          reason: 'Nghỉ phép',
          status: 'Đã phê duyệt',
          createdAt: '2026-11-28',
        },
        {
          id: 'LR-2',
          userId: 'U-2',
          userName: 'Hoàng Thị Linh San',
          userRole: 'Điều dưỡng',
          leaveType: 'Phép năm',
          startDate: '2026-12-15',
          endDate: '2026-12-15',
          totalDays: 1,
          reason: 'Việc riêng',
          status: 'Đã phê duyệt',
          createdAt: '2026-12-01',
        },
        {
          id: 'LR-3',
          userId: 'U-3',
          userName: 'Trần Văn Bình',
          userRole: 'Điều dưỡng',
          leaveType: 'Phép năm',
          startDate: '2026-12-01',
          endDate: '2026-12-01',
          totalDays: 1,
          reason: 'Không thuộc CLS',
          status: 'Đã phê duyệt',
          createdAt: '2026-12-01',
        },
      ],
    });

    const index = buildClsLeaveReviewIndex({
      year: 2026,
      month: 12,
      employees,
      leaveEntries: entries,
    });

    assert.equal(index.totalMatchedDays, 3);
    assert.equal(index.unmarkedApprovedCount, 2);

    const day01Ha = index.cellMap.get('nguyen manh ha::01');
    assert.equal(day01Ha?.alreadyMarkedSame, true);
    assert.equal(day01Ha?.needsReview, false);
    assert.equal(day01Ha?.suggestedCode, '0');
    assert.equal(day01Ha?.originLeaveCode, 'P');

    const day02Ha = index.cellMap.get('nguyen manh ha::02');
    assert.equal(day02Ha?.alreadyMarkedSame, false);
    assert.equal(day02Ha?.needsReview, true);
    assert.equal(day02Ha?.suggestedCode, '0');

    const day15San = index.cellMap.get('hoang thi linh san::15');
    assert.equal(day15San?.employee.fullName, 'Hoàng Thị Linh San.');
    assert.equal(day15San?.suggestedCode, '0');
    assert.equal(day15San?.originLeaveCode, 'P');
  });

  it('builds grouped batch submit payloads and merges leave notes without duplication', () => {
    const ha = makeEmployee({
      fullName: 'Nguyễn Mạnh Hà',
      note: 'Trực đêm T5',
    });

    const payloads = buildClsBatchSubmitPayloads({
      sheetName: 'Tháng 12.2026',
      selectedItems: [
        {
          employee: ha,
          day: '01',
          code: 'P',
          reasonNote: 'Phép năm 01/12 (Việc gia đình)',
        },
        {
          employee: ha,
          day: '02',
          code: 'P',
          reasonNote: 'Phép năm 02/12',
        },
        {
          employee: ha,
          day: '03',
          code: 'P',
          reasonNote: 'Trực đêm T5',
        },
      ],
    });

    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].employeeName, 'Nguyễn Mạnh Hà');
    assert.deepEqual(payloads[0].updates, [
      { day: '01', code: 'P' },
      { day: '02', code: 'P' },
      { day: '03', code: 'P' },
    ]);
    assert.equal(
      payloads[0].note,
      'Trực đêm T5; Phép năm 01/12 (Việc gia đình); Phép năm 02/12'
    );
  });
});
