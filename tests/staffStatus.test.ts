import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EMPLOYMENT_STATUS_OPTIONS,
  buildStatusTransitionHistory,
  filterActiveLoginUsers,
  filterStaffForAttendancePeriod,
  getStaffPeriodStatusInfo,
  getStaffTerminationYearMonth,
  getStatusTransitionMeta,
  isResignedOrEndedStaff,
  isStaffVisibleInAttendancePeriod,
  isTerminationEmploymentStatus,
  isUserAccountBlockedOrResigned,
  normalizeDegreeList,
  normalizeEmploymentStatus,
  validateStatusTransitionDates,
} from '../src/utils/staffStatus';
import type { StaffProfile } from '../src/types/hospital';

describe('Login Account Active / Resigned Filtering (staffStatus.ts)', () => {
  it('detects resigned, contract-ended, and unpaid-leave statuses on either currentStatus or status', () => {
    assert.equal(isResignedOrEndedStaff({ currentStatus: 'Đã nghỉ việc' }), true);
    assert.equal(isResignedOrEndedStaff({ currentStatus: 'Nghỉ không lương' }), true);
    assert.equal(isResignedOrEndedStaff({ currentStatus: undefined, status: 'Đã nghỉ việc' }), true);
    assert.equal(isResignedOrEndedStaff({ currentStatus: 'Đang làm việc' }), false);
    assert.equal(isResignedOrEndedStaff({ currentStatus: 'Part-time' }), false);
    assert.equal(isResignedOrEndedStaff({ currentStatus: 'Nghỉ thai sản' }), false);
  });

  it('excludes Inactive users and staff marked resigned in StaffProfiles from login picker while keeping Admin and active staff', () => {
    const users = [
      { id: 'USR-ADMIN', name: 'Quản trị viên Hệ thống', role: 'Admin' as const, status: 'Active' },
      { id: 'USR-01', name: 'Nguyễn Văn A', role: 'Staff' as const, status: 'Inactive' },
      { id: 'USR-02', name: 'Trần Thị B', role: 'Doctor' as const, status: 'Active' },
      { id: 'USR-03', name: 'Lê Văn C', role: 'Staff' as const, status: 'Active' },
      { id: 'USR-04', name: 'Phạm Thị D', role: 'Staff' as const, status: 'Active' },
    ];

    const profiles = [
      { userId: 'USR-02', fullName: 'Trần Thị B', currentStatus: 'Đã nghỉ việc' as const },
      { userId: 'STF-OTHER', fullName: 'lê   văn c', currentStatus: 'Nghỉ không lương' as const },
      { userId: 'USR-04', fullName: 'Phạm Thị D', currentStatus: 'Đang làm việc' as const },
    ];

    const active = filterActiveLoginUsers(users, profiles);
    assert.deepEqual(
      active.map((u) => u.id),
      ['USR-ADMIN', 'USR-04']
    );

    assert.equal(isUserAccountBlockedOrResigned(users[0], profiles), false);
    assert.equal(isUserAccountBlockedOrResigned(users[1], profiles), true);
    assert.equal(isUserAccountBlockedOrResigned(users[2], profiles), true);
    assert.equal(isUserAccountBlockedOrResigned(users[3], profiles), true);
    assert.equal(isUserAccountBlockedOrResigned(users[4], profiles), false);
  });

  it('normalizes, trims, and deduplicates staff degree/qualification lists', () => {
    assert.deepEqual(
      normalizeDegreeList(
        ['  Cử nhân   Kỹ thuật Y học ', '', 'cử nhân kỹ thuật y học', 'Thạc sĩ Y Khoa'],
        ' Bác sĩ CKI '
      ),
      ['Cử nhân Kỹ thuật Y học', 'Thạc sĩ Y Khoa', 'Bác sĩ CKI']
    );
    assert.deepEqual(normalizeDegreeList([], '   '), []);
  });

  it('includes Part-time in EMPLOYMENT_STATUS_OPTIONS and normalizes part-time status variants', () => {
    assert.ok(EMPLOYMENT_STATUS_OPTIONS.some((opt) => opt.value === 'Part-time'));
    assert.equal(normalizeEmploymentStatus('Part-time'), 'Part-time');
    assert.equal(normalizeEmploymentStatus('parttime'), 'Part-time');
    assert.equal(normalizeEmploymentStatus('Làm việc bán thời gian'), 'Part-time');
    assert.equal(normalizeEmploymentStatus('Đang thử việc'), 'Đang thử việc');
    assert.equal(normalizeEmploymentStatus('Nghỉ thai sản'), 'Nghỉ thai sản');
    assert.equal(normalizeEmploymentStatus(''), 'Đang làm việc');
  });

  it('validates status transition date ranges properly', () => {
    assert.ok(validateStatusTransitionDates('', ''));
    assert.equal(validateStatusTransitionDates('2026-12-01', ''), null);
    assert.equal(validateStatusTransitionDates('2026-12-01', '2027-05-31'), null);
    assert.ok(validateStatusTransitionDates('2026-12-10', '2026-12-01'));
  });

  it('records maternity leave, unpaid leave, and resignation periods into statusHistory and closes open entries', () => {
    const fixedNow = new Date('2026-12-06T04:00:00.000Z');
    const existing = [
      {
        id: 'SH-1',
        startDate: '03/11/2025',
        endDate: 'Hiện tại',
        status: 'Đang làm việc' as const,
        departmentSection: 'Xét nghiệm',
        room: 'Phòng Xét nghiệm',
        positionOrTitle: 'Kỹ thuật viên',
      },
    ];

    const maternityHistory = buildStatusTransitionHistory({
      existingHistory: existing,
      nextStatus: 'Nghỉ thai sản',
      departmentSection: 'Xét nghiệm',
      room: 'Phòng Xét nghiệm',
      positionOrTitle: 'Kỹ thuật viên',
      startDateInput: '2026-12-01',
      endDateInput: '2027-05-31',
      note: 'Nghỉ thai sản 6 tháng',
      updatedBy: 'Quản trị viên',
      now: fixedNow,
    });

    assert.equal(maternityHistory.length, 2);
    assert.equal(maternityHistory[0].status, 'Nghỉ thai sản');
    assert.equal(maternityHistory[0].startDate, '01/12/2026');
    assert.equal(maternityHistory[0].endDate, '31/05/2027');
    assert.equal(maternityHistory[0].note, 'Nghỉ thai sản 6 tháng');
    assert.equal(maternityHistory[1].endDate, '30/11/2026');

    const unpaidHistory = buildStatusTransitionHistory({
      existingHistory: maternityHistory,
      nextStatus: 'Nghỉ không lương',
      departmentSection: 'Xét nghiệm',
      startDateInput: '2027-06-01',
      endDateInput: '2027-07-01',
      now: fixedNow,
    });
    assert.equal(unpaidHistory[0].status, 'Nghỉ không lương');
    assert.equal(unpaidHistory[0].startDate, '01/06/2027');
    assert.equal(unpaidHistory[0].endDate, '01/07/2027');
    // Explicit end dates from earlier finished periods must stay untouched
    assert.equal(unpaidHistory[1].endDate, '31/05/2027');

    const resignedHistory = buildStatusTransitionHistory({
      existingHistory: existing,
      nextStatus: 'Đã nghỉ việc',
      departmentSection: 'Xét nghiệm',
      startDateInput: '2026-12-15',
      endDateInput: '',
      now: fixedNow,
    });
    assert.equal(resignedHistory[0].status, 'Đã nghỉ việc');
    assert.equal(resignedHistory[0].startDate, '15/12/2026');
    assert.equal(resignedHistory[0].endDate, getStatusTransitionMeta('Đã nghỉ việc').defaultEndText);
    assert.equal(resignedHistory[1].endDate, '14/12/2026');
  });

  it('hides resigned or contract-ended employees from attendance lists starting the month after their resignation month', () => {
    assert.equal(isTerminationEmploymentStatus('Đã nghỉ việc'), true);
    assert.equal(isTerminationEmploymentStatus('Đã kết thúc hợp đồng / Nghỉ việc'), true);
    assert.equal(isTerminationEmploymentStatus('Nghỉ việc không hưởng lương'), false);
    assert.equal(isTerminationEmploymentStatus('Nghỉ không lương'), false);
    assert.equal(isTerminationEmploymentStatus('Nghỉ thai sản'), false);

    const makeProfile = (
      userId: string,
      currentStatus: StaffProfile['currentStatus'],
      statusHistory: StaffProfile['statusHistory'] = []
    ): StaffProfile => ({
      userId,
      fullName: `Nhân sự ${userId}`,
      title: 'Nhân viên',
      role: 'Staff',
      departmentSection: 'Xét nghiệm',
      room: 'Phòng Xét nghiệm',
      specialty: '',
      experienceYears: 2,
      degrees: [],
      certificates: [],
      totalShiftsThisMonth: 0,
      leaveBalanceDays: 12,
      currentStatus,
      statusHistory,
    });

    const resignedNov = makeProfile('NV-NOV', 'Đã nghỉ việc', [
      {
        id: 'SH-NOV',
        startDate: '15/11/2026',
        endDate: 'Đã kết thúc',
        status: 'Đã nghỉ việc',
        departmentSection: 'Xét nghiệm',
      },
    ]);

    const resignedDec = makeProfile('NV-DEC', 'Đã nghỉ việc', [
      {
        id: 'SH-DEC',
        startDate: '2026-12-20',
        endDate: 'Đã kết thúc',
        status: 'Đã nghỉ việc',
        departmentSection: 'Xét nghiệm',
      },
    ]);

    const resignedNoHistory = makeProfile('NV-NODATE', 'Đã nghỉ việc', []);

    const rehired = makeProfile('NV-REHIRE', 'Đang làm việc', [
      {
        id: 'SH-2',
        startDate: '01/03/2026',
        endDate: 'Hiện tại',
        status: 'Đang làm việc',
        departmentSection: 'Xét nghiệm',
      },
      {
        id: 'SH-1',
        startDate: '15/05/2025',
        endDate: 'Đã kết thúc',
        status: 'Đã nghỉ việc',
        departmentSection: 'Xét nghiệm',
      },
    ]);

    const active = makeProfile('NV-ACT', 'Part-time');
    const unpaid = makeProfile('NV-UNPAID', 'Nghỉ không lương');

    assert.deepEqual(getStaffTerminationYearMonth(resignedNov), { year: 2026, month: 11 });
    assert.deepEqual(getStaffTerminationYearMonth(resignedDec), { year: 2026, month: 12 });
    assert.equal(getStaffTerminationYearMonth(resignedNoHistory), null);
    assert.equal(getStaffTerminationYearMonth(rehired), null);

    // Resigned in Nov 2026: visible in 11/2026, hidden in 12/2026 & 01/2027
    assert.equal(isStaffVisibleInAttendancePeriod(resignedNov, 2026, 11), true);
    assert.equal(isStaffVisibleInAttendancePeriod(resignedNov, 2026, 12), false);
    assert.equal(isStaffVisibleInAttendancePeriod(resignedNov, 2027, 1), false);

    // Resigned in Dec 2026: visible in 12/2026, hidden in 01/2027 (year boundary)
    assert.equal(isStaffVisibleInAttendancePeriod(resignedDec, 2026, 12), true);
    assert.equal(isStaffVisibleInAttendancePeriod(resignedDec, 2027, 1), false);

    const pool = [resignedNov, resignedDec, resignedNoHistory, rehired, active, unpaid];

    assert.deepEqual(
      filterStaffForAttendancePeriod(pool, 2026, 11).map((s) => s.userId),
      ['NV-NOV', 'NV-DEC', 'NV-REHIRE', 'NV-ACT']
    );
    assert.deepEqual(
      filterStaffForAttendancePeriod(pool, 2026, 12).map((s) => s.userId),
      ['NV-DEC', 'NV-REHIRE', 'NV-ACT']
    );
    assert.deepEqual(
      filterStaffForAttendancePeriod(pool, 2027, 1).map((s) => s.userId),
      ['NV-REHIRE', 'NV-ACT']
    );
  });

  it('handles joinDate, rehire gap months, dated unpaid/maternity leave, and recorded-cell preservation', () => {
    const makeProfile = (
      userId: string,
      currentStatus: StaffProfile['currentStatus'],
      joinDate?: string,
      statusHistory: StaffProfile['statusHistory'] = []
    ): StaffProfile => ({
      userId,
      fullName: `Nhân sự ${userId}`,
      title: 'Nhân viên',
      role: 'Staff',
      departmentSection: 'Xét nghiệm',
      room: 'Phòng Xét nghiệm',
      specialty: '',
      experienceYears: 1,
      degrees: [],
      certificates: [],
      totalShiftsThisMonth: 0,
      leaveBalanceDays: 12,
      currentStatus,
      joinDate,
      statusHistory,
    });

    // 1. Future hire & mid-month joinDate
    const newHire = makeProfile('NV-NEW', 'Đang thử việc', '2026-12-15');
    assert.equal(getStaffPeriodStatusInfo(newHire, 2026, 11).visible, false);
    assert.equal(
      getStaffPeriodStatusInfo(newHire, 2026, 11, { hasRecordedCells: true }).visible,
      true
    );
    const joinDec = getStaffPeriodStatusInfo(newHire, 2026, 12);
    assert.equal(joinDec.visible, true);
    assert.equal(joinDec.kind, 'joined');
    assert.equal(joinDec.shortBadge, 'Mới 15/12');
    assert.equal(joinDec.inactiveBeforeDay, 15);
    const joinJan = getStaffPeriodStatusInfo(newHire, 2027, 1);
    assert.equal(joinJan.visible, true);
    assert.equal(joinJan.kind, 'probation');
    assert.equal(joinJan.shortBadge, 'Thử việc');

    // 2. Rehire gap months
    const rehired = makeProfile('NV-REHIRE', 'Đang làm việc', '2024-01-01', [
      {
        id: 'SH-1',
        startDate: '15/05/2025',
        endDate: 'Đã kết thúc',
        status: 'Đã nghỉ việc',
        departmentSection: 'Xét nghiệm',
      },
      {
        id: 'SH-2',
        startDate: '10/03/2026',
        endDate: 'Hiện tại',
        status: 'Đang làm việc',
        departmentSection: 'Xét nghiệm',
      },
    ]);
    const may25 = getStaffPeriodStatusInfo(rehired, 2025, 5);
    assert.equal(may25.visible, true);
    assert.equal(may25.kind, 'resigned');
    assert.equal(may25.inactiveAfterDay, 15);
    assert.equal(getStaffPeriodStatusInfo(rehired, 2025, 6).visible, false);
    assert.equal(getStaffPeriodStatusInfo(rehired, 2026, 2).visible, false);
    const mar26 = getStaffPeriodStatusInfo(rehired, 2026, 3);
    assert.equal(mar26.visible, true);
    assert.equal(mar26.kind, 'rehired');
    assert.equal(mar26.shortBadge, 'Vào lại 10/03');
    assert.equal(mar26.inactiveBeforeDay, 10);
    assert.equal(getStaffPeriodStatusInfo(rehired, 2026, 4).kind, 'active');

    // 3. Dated temporary unpaid leave (visible with KL badge during window, active before/after)
    const unpaidDated = makeProfile('NV-KL', 'Nghỉ không lương', '2023-01-01', [
      {
        id: 'SH-KL',
        startDate: '10/12/2026',
        endDate: '31/01/2027',
        status: 'Nghỉ không lương',
        departmentSection: 'Xét nghiệm',
      },
    ]);
    assert.equal(getStaffPeriodStatusInfo(unpaidDated, 2026, 11).kind, 'active');
    const klDec = getStaffPeriodStatusInfo(unpaidDated, 2026, 12);
    assert.equal(klDec.visible, true);
    assert.equal(klDec.kind, 'unpaid_leave');
    assert.equal(klDec.shortBadge, 'KL từ 10/12');
    assert.equal(klDec.inactiveAfterDay, 9);
    const klJan = getStaffPeriodStatusInfo(unpaidDated, 2027, 1);
    assert.equal(klJan.visible, true);
    assert.equal(klJan.shortBadge, 'KL đến 31/01');
    assert.equal(getStaffPeriodStatusInfo(unpaidDated, 2027, 2).kind, 'active');

    // 4. Dated maternity leave
    const maternity = makeProfile('NV-TS', 'Nghỉ thai sản', '2023-01-01', [
      {
        id: 'SH-TS',
        startDate: '15/12/2026',
        endDate: '14/06/2027',
        status: 'Nghỉ thai sản',
        departmentSection: 'Xét nghiệm',
      },
    ]);
    assert.equal(getStaffPeriodStatusInfo(maternity, 2026, 11).kind, 'active');
    assert.equal(getStaffPeriodStatusInfo(maternity, 2026, 12).shortBadge, 'TS từ 15/12');
    assert.equal(getStaffPeriodStatusInfo(maternity, 2027, 3).shortBadge, 'TS');
    assert.equal(getStaffPeriodStatusInfo(maternity, 2027, 6).shortBadge, 'TS đến 14/06');
    assert.equal(getStaffPeriodStatusInfo(maternity, 2027, 7).kind, 'active');

    // 5. Resigned without date still stays visible in historical month if recorded cells exist
    const resignedNoDate = makeProfile('NV-OLD', 'Đã nghỉ việc');
    assert.equal(isStaffVisibleInAttendancePeriod(resignedNoDate, 2026, 10), false);
    const legacy = getStaffPeriodStatusInfo(resignedNoDate, 2026, 10, {
      recordedUserIds: new Set(['NV-OLD']),
    });
    assert.equal(legacy.visible, true);
    assert.equal(legacy.kind, 'resigned_legacy');
    assert.equal(legacy.shortBadge, 'Có công');

    // 6. filterStaffForAttendancePeriod preserves staff with recordedUserIds
    const filtered = filterStaffForAttendancePeriod([newHire, resignedNoDate], 2026, 10, {
      recordedUserIds: new Set(['NV-OLD']),
    });
    assert.deepEqual(
      filtered.map((s) => s.userId),
      ['NV-OLD']
    );
  });
});

