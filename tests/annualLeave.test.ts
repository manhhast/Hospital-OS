import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSymbolLookupMap,
  calculateEmployeeAnnualLeaveSummary,
  detectLeaveDateOverlaps,
} from '../src/utils/attendanceEngine';
import {
  DEFAULT_ATTENDANCE_SETTINGS,
  DEFAULT_ATTENDANCE_SYMBOLS,
} from '../src/utils/attendanceSymbolsSeed';
import type { StaffProfile } from '../src/types/hospital';
import type {
  AnnualLeaveBalanceRecord,
  AttendanceLeaveRequest,
  AttendanceRecordCell,
} from '../src/types/attendance';

const mockStaff: StaffProfile = {
  userId: 'NV-01',
  fullName: 'Nguyễn Văn Hải',
  role: 'Technician',
  title: 'KTV Chẩn đoán hình ảnh',
  departmentSection: 'Chẩn đoán hình ảnh',
  room: 'XQ',
  specialty: 'X-Quang',
  experienceYears: 10,
  degrees: ['CĐ KTYH'],
  certificates: [],
  phone: '0900000001',
  email: 'hai.nv@cls.local',
  joinDate: '2016-01-15',
  totalShiftsThisMonth: 0,
  leaveBalanceDays: 12,
  currentStatus: 'Đang làm việc',
};

test('Annual leave summary computes opening + entitlement + seniority + carry-over and prevents double deduction', () => {
  const rulesMap = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS);
  const balance: AnnualLeaveBalanceRecord = {
    id: '2026:NV-01',
    year: 2026,
    userId: 'NV-01',
    openingBalance: 2,
    annualEntitlement: 12,
    seniorityBonus: 2,
    approvedAdjustments: 1,
    eligibleCarryOver: 3, // capped at 5 by DEFAULT_ATTENDANCE_SETTINGS
    version: 1,
    updatedAtMs: 1,
  };

  // Attendance grid has P on 2026-03-10 and 1/2P on 2026-04-05
  const yearCells: AttendanceRecordCell[] = [
    {
      id: '2026-3:NV-01:10',
      year: 2026,
      month: 3,
      userId: 'NV-01',
      dayOfMonth: 10,
      symbolCode: 'P',
      source: 'manual',
      version: 1,
      updatedAtMs: 1,
    },
    {
      id: '2026-4:NV-01:5',
      year: 2026,
      month: 4,
      userId: 'NV-01',
      dayOfMonth: 5,
      symbolCode: '1/2P',
      source: 'manual',
      version: 1,
      updatedAtMs: 1,
    },
  ];

  // Approved leave request ALSO covers 2026-03-10 (overlap!) + 2026-03-11 (new)
  // Submitted leave request covers 2026-06-01 (pending only, must NOT reduce remainingLeave!)
  const leaveRequests: AttendanceLeaveRequest[] = [
    {
      id: 'LR-1',
      userId: 'NV-01',
      userName: 'Nguyễn Văn Hải',
      department: 'XQ',
      year: 2026,
      leaveCategory: 'annual_leave',
      symbolCode: 'P',
      dates: [
        { date: '2026-03-10', duration: 'full', weight: 1 },
        { date: '2026-03-11', duration: 'full', weight: 1 },
      ],
      totalDays: 2,
      reason: 'Việc gia đình',
      status: 'Approved',
      auditHistory: [],
      version: 1,
      createdAt: '2026-03-01T00:00:00Z',
      updatedAtMs: 1,
    },
    {
      id: 'LR-2',
      userId: 'NV-01',
      userName: 'Nguyễn Văn Hải',
      department: 'XQ',
      year: 2026,
      leaveCategory: 'annual_leave',
      symbolCode: 'P',
      dates: [{ date: '2026-06-01', duration: 'full', weight: 1 }],
      totalDays: 1,
      reason: 'Chờ duyệt',
      status: 'Submitted',
      auditHistory: [],
      version: 1,
      createdAt: '2026-05-25T00:00:00Z',
      updatedAtMs: 1,
    },
  ];

  const summary = calculateEmployeeAnnualLeaveSummary({
    staff: mockStaff,
    year: 2026,
    balanceRecord: balance,
    yearAttendanceCells: yearCells,
    leaveRequests,
    allRulesMap: rulesMap,
    settings: DEFAULT_ATTENDANCE_SETTINGS,
  });

  // 2 + 12 + 2 + 1 + 3 = 20
  assert.equal(summary.totalAvailable, 20);
  // Anti-double-deduction: March has 10th (overlap counted once = 1) + 11th (1) = 2.0
  // April has 5th (0.5)
  assert.equal(summary.deduplicatedOverlapCount, 1);
  assert.equal(summary.monthlyUsage[3].totalDays, 2);
  assert.equal(summary.monthlyUsage[3].fullDays, 2);
  assert.equal(summary.monthlyUsage[4].totalDays, 0.5);
  assert.equal(summary.monthlyUsage[4].halfDays, 1);
  assert.equal(summary.actualTaken, 2.5);
  assert.equal(summary.pendingLeaveDays, 1);
  // Remaining MUST be 20 - 2.5 = 17.5 (pending not deducted)
  assert.equal(summary.remainingLeave, 17.5);
});

test('detectLeaveDateOverlaps catches duplicate and overlapping morning/afternoon/full conflicts', () => {
  const existing: AttendanceLeaveRequest[] = [
    {
      id: 'LR-EXISTING',
      userId: 'NV-01',
      userName: 'Nguyễn Văn Hải',
      department: 'XQ',
      year: 2026,
      leaveCategory: 'annual_leave',
      symbolCode: 'P',
      dates: [{ date: '2026-08-12', duration: 'half_morning', weight: 0.5 }],
      totalDays: 0.5,
      reason: 'Nghỉ sáng',
      status: 'Submitted',
      auditHistory: [],
      version: 1,
      createdAt: '2026-08-01T00:00:00Z',
      updatedAtMs: 1,
    },
  ];

  // Afternoon on same day does NOT conflict with morning-only leave
  const okAfternoon = detectLeaveDateOverlaps({
    userId: 'NV-01',
    candidateDates: [{ date: '2026-08-12', duration: 'half_afternoon' }],
    existingRequests: existing,
  });
  assert.equal(okAfternoon.overlappingDates.length, 0);

  // Full day DOES conflict with existing morning leave
  const conflictFull = detectLeaveDateOverlaps({
    userId: 'NV-01',
    candidateDates: [{ date: '2026-08-12', duration: 'full' }],
    existingRequests: existing,
  });
  assert.equal(conflictFull.overlappingDates.length, 1);
});

test('Annual leave entitlement adds base 12 + occupational bonus + 5-year seniority from experienceYears', () => {
  const rulesMap = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS);
  const staffWithOccupation: StaffProfile = {
    ...mockStaff,
    userId: 'NV-02',
    experienceYears: 12,
    occupationalLeaveDays: 2,
    joinDate: '15/06/2020', // experienceYears = 12 takes precedence over joinDate at current hospital
  };

  const summary = calculateEmployeeAnnualLeaveSummary({
    staff: staffWithOccupation,
    year: 2026,
    balanceRecord: null,
    yearAttendanceCells: [],
    leaveRequests: [],
    allRulesMap: rulesMap,
    settings: DEFAULT_ATTENDANCE_SETTINGS,
  });

  // 12 (base) + 2 (occupational) + Math.floor(12 / 5) = 16
  assert.equal(summary.annualEntitlement, 12);
  assert.equal(summary.occupationalBonus, 2);
  assert.equal(summary.serviceYears, 12);
  assert.equal(summary.seniorityBonus, 2);
  assert.equal(summary.totalAvailable, 16);
  assert.equal(summary.remainingLeave, 16);
});

test('Legacy balance record with seniorityBonus=0 auto-computes seniority while explicit manual mode overrides', () => {
  const rulesMap = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS);
  const staffTenYears: StaffProfile = {
    ...mockStaff,
    userId: 'NV-03',
    experienceYears: 0,
    joinDate: '15/01/2016', // DD/MM/YYYY format -> 10 years in 2026
    occupationalLeaveDays: 1,
  };

  const legacyRecord: AnnualLeaveBalanceRecord = {
    id: '2026:NV-03',
    year: 2026,
    userId: 'NV-03',
    openingBalance: 0,
    annualEntitlement: 12,
    seniorityBonus: 0, // legacy default in DB before auto/manual split
    approvedAdjustments: 0,
    eligibleCarryOver: 0,
    version: 1,
    updatedAtMs: 1,
  };

  const autoSummary = calculateEmployeeAnnualLeaveSummary({
    staff: staffTenYears,
    year: 2026,
    balanceRecord: legacyRecord,
    yearAttendanceCells: [],
    leaveRequests: [],
    allRulesMap: rulesMap,
    settings: DEFAULT_ATTENDANCE_SETTINGS,
  });

  assert.equal(autoSummary.serviceYears, 10);
  assert.equal(autoSummary.seniorityBonus, 2);
  assert.equal(autoSummary.occupationalBonus, 1);
  assert.equal(autoSummary.totalAvailable, 15);

  const manualRecord: AnnualLeaveBalanceRecord = {
    ...legacyRecord,
    occupationalBonus: 3,
    seniorityMode: 'manual',
    seniorityBonus: 1,
  };

  const manualSummary = calculateEmployeeAnnualLeaveSummary({
    staff: staffTenYears,
    year: 2026,
    balanceRecord: manualRecord,
    yearAttendanceCells: [],
    leaveRequests: [],
    allRulesMap: rulesMap,
    settings: DEFAULT_ATTENDANCE_SETTINGS,
  });

  assert.equal(manualSummary.occupationalBonus, 3);
  assert.equal(manualSummary.seniorityBonus, 1);
  assert.equal(manualSummary.isSeniorityManual, true);
  assert.equal(manualSummary.totalAvailable, 16);
});

