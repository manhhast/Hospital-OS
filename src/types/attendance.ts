import type { UserPermissionOverrides } from './hospital';

export type AttendanceModuleId =
  | 'attendance-overview'
  | 'attendance-monthly'
  | 'attendance-leave-balances'
  | 'attendance-leave-requests'
  | 'attendance-holidays'
  | 'attendance-reports'
  | 'attendance-symbols'
  | 'attendance-settings';

export type AttendanceReportCategory =
  | 'working'
  | 'annual_leave'
  | 'unpaid_leave'
  | 'compensatory_leave'
  | 'holiday'
  | 'sick_leave'
  | 'maternity'
  | 'prenatal_checkup'
  | 'child_sick'
  | 'funeral_wedding'
  | 'business_trip'
  | 'study'
  | 'field_screening'
  | 'practice'
  | 'quarantine'
  | 'stop_work'
  | 'other';

export type AttendanceColorToken =
  | 'emerald'
  | 'sky'
  | 'amber'
  | 'rose'
  | 'indigo'
  | 'teal'
  | 'purple'
  | 'slate';

export interface AttendanceSymbolWeights {
  workDaysWeight: number;          // SC đi làm
  fieldScreeningWeight: number;    // Khám tuyến
  prenatalWeight: number;          // Khám thai
  childSickWeight: number;         // Con ốm
  annualLeaveWeight: number;       // Phép
  compensatoryLeaveWeight: number; // Nghỉ bù
  holidayWeight: number;           // Lễ tết
  sickLeaveWeight: number;         // Nghỉ ốm
  funeralWeddingWeight: number;    // Hiếu, hỉ
  businessTripWeight: number;      // Công tác
  studyWeight: number;             // Học luôn
  unpaidLeaveWeight: number;       // Nghỉ không lương / việc riêng (KL, O, NV)
  maternityWeight: number;         // Thai sản / Dưỡng sức / Vợ sinh
  practiceWeight: number;          // Thực hành (TH, 1/2TH)
  otherWeight: number;             // Khác (CL, TN...)
}

export interface AttendanceSymbolRule extends AttendanceSymbolWeights {
  id: string;
  code: string;
  description: string;
  dayValueType: 'full' | 'half' | 'custom';
  category: AttendanceReportCategory;
  isActive: boolean;
  isSystemDefault?: boolean;
  sortOrder: number;
  colorToken: AttendanceColorToken;
  aliases?: string[];
  updatedAtMs?: number;
}

export interface AttendanceRecordCell {
  id: string; // `${year}-${month}:${userId}:${dayOfMonth}`
  year: number;
  month: number; // 1..12
  userId: string;
  dayOfMonth: number; // 1..31
  symbolCode: string; // Canonical normalized code
  rawSymbol?: string; // Preserved multi-line/raw Excel notation
  note?: string;
  source: 'manual' | 'bulk_paste' | 'excel_import' | 'leave_sync';
  linkedLeaveRequestId?: string;
  ruleSnapshot?: AttendanceSymbolWeights & { description?: string; category?: AttendanceReportCategory };
  version: number;
  updatedById?: string;
  updatedByName?: string;
  updatedAtMs: number;
}

export interface AttendancePeriodMeta {
  periodKey: string; // YYYY-MM
  year: number;
  month: number;
  status: 'open' | 'locked';
  hospitalName: string;
  departmentTitle: string;
  signers: {
    timekeeperName: string;
    deptHeadName: string;
    hrName: string;
    directorName: string;
    signedDateText?: string;
  };
  version: number;
  updatedById?: string;
  updatedByName?: string;
  updatedAtMs: number;
}

export interface AnnualLeaveBalanceRecord {
  id: string; // `${year}:${userId}`
  year: number;
  userId: string;
  openingBalance: number;      // Còn phép đầu kỳ
  annualEntitlement: number;   // Phép năm gốc tiêu chuẩn (mặc định 12)
  occupationalBonus?: number;  // Số ngày phép cộng thêm do đặc điểm nghề nghiệp
  seniorityBonus: number;      // Phép thâm niên (cứ 5 năm +1)
  seniorityMode?: 'auto' | 'manual'; // auto: tự tính theo số năm công tác; manual: nhập tay
  approvedAdjustments: number; // Điều chỉnh tăng/giảm đã phê duyệt
  eligibleCarryOver: number;   // Phép năm trước chuyển sang đủ điều kiện
  manualMonthlyOverride?: Record<string, { fullDays: number; halfDays: number }>;
  note?: string;
  version: number;
  updatedById?: string;
  updatedByName?: string;
  updatedAtMs: number;
}

export type AttendanceLeaveWorkflowStatus =
  | 'Draft'
  | 'Submitted'
  | 'Approved'
  | 'Rejected'
  | 'Cancelled';

export type AttendanceLeaveCategory =
  | 'annual_leave'
  | 'unpaid_leave'
  | 'compensatory_leave'
  | 'sick_leave'
  | 'maternity'
  | 'other';

export interface AttendanceLeaveDateEntry {
  date: string; // YYYY-MM-DD
  duration: 'full' | 'half_morning' | 'half_afternoon';
  weight: number; // 1 | 0.5
}

export interface AttendanceLeaveAuditEntry {
  action: string;
  actorId: string;
  actorName: string;
  timestamp: string;
  note?: string;
  prevStatus?: AttendanceLeaveWorkflowStatus;
  nextStatus?: AttendanceLeaveWorkflowStatus;
}

export interface AttendanceLeaveRequest {
  id: string;
  userId: string;
  userName: string;
  department: string;
  room?: string;
  year: number;
  leaveCategory: AttendanceLeaveCategory;
  symbolCode: string;
  dates: AttendanceLeaveDateEntry[];
  totalDays: number;
  reason: string;
  substituteUserId?: string;
  substituteUserName?: string;
  status: AttendanceLeaveWorkflowStatus;
  submittedAt?: string;
  reviewedById?: string;
  reviewedByName?: string;
  reviewedAt?: string;
  reviewNote?: string;
  syncedToAttendance?: boolean;
  auditHistory: AttendanceLeaveAuditEntry[];
  version: number;
  createdAt: string;
  updatedAtMs: number;
}

export type AttendanceHolidayReasonType =
  | 'public_holiday'
  | 'power_outage'
  | 'maintenance'
  | 'weather'
  | 'other';

export interface AttendancePublicHoliday {
  id: string;
  date: string; // YYYY-MM-DD or MM-DD when recurring
  endDate?: string; // Optional YYYY-MM-DD inclusive end date for multi-day non-recurring closures
  name: string;
  reasonType?: AttendanceHolidayReasonType;
  note?: string;
  symbolCode?: string; // Optional suggested attendance symbol code (e.g. 'LT', '0')
  isRecurring?: boolean;
  updatedByName?: string;
  updatedAtMs?: number;
}

export interface AttendanceSettingsConfig {
  hospitalName: string;
  departmentTitle: string;
  defaultSigners: {
    timekeeperName: string;
    deptHeadName: string;
    hrName: string;
    directorName: string;
  };
  publicHolidays: AttendancePublicHoliday[];
  leavePolicy: {
    defaultAnnualEntitlement: number;
    seniorityEnabled: boolean;
    seniorityYearsPerExtraDay: number;
    allowCarryOver: boolean;
    maxCarryOverDays: number;
    carryOverExpirationMonthDay: string; // MM-DD
    policyEffectiveDate: string; // YYYY-MM-DD
    allowHalfDayLeave: boolean;
    excludeWeekendsFromLeave: boolean;
    excludeHolidaysFromLeave: boolean;
    syncApprovedLeaveToAttendance: boolean;
    requireApprovalBeforeDeduct: boolean;
  };
  calculationRules: {
    autoUseRuleSnapshotForPastRecords: boolean;
    treatWeekendAsHighlightOnly: boolean;
    autoSaveEnabled: boolean;
    autoSaveDebounceMs: number;
  };
  userPermissionOverrides: Record<string, UserPermissionOverrides>;
  staffDisplayOrder?: string[];
  excludedStaffIds?: string[];
  excludedStaffIdsByPeriod?: Record<string, string[]>;
  version: number;
  updatedById?: string;
  updatedByName?: string;
  updatedAtMs: number;
}

export interface AttendanceImportHistoryItem {
  id: string;
  importType:
    | 'monthly_attendance'
    | 'annual_leave_balances'
    | 'leave_opening_balance'
    | 'leave_history'
    | 'leave_registrations';
  fileName: string;
  year: number;
  month?: number;
  totalRows: number;
  importedCellsOrRows: number;
  skippedCount: number;
  status: 'completed' | 'rolled_back' | 'failed';
  actorId: string;
  actorName: string;
  createdAt: string;
  createdAtMs: number;
  summaryNote?: string;
}

export interface AttendanceAuditLogItem {
  id: string;
  createdAt: string;
  createdAtMs: number;
  actorId: string;
  actorName: string;
  actionType:
    | 'CELL_EDIT'
    | 'BULK_PASTE'
    | 'BULK_CLEAR'
    | 'EXCEL_IMPORT'
    | 'LEAVE_CREATE'
    | 'LEAVE_SUBMIT'
    | 'LEAVE_APPROVE'
    | 'LEAVE_REJECT'
    | 'LEAVE_CANCEL'
    | 'BALANCE_UPDATE'
    | 'BALANCE_IMPORT'
    | 'SYMBOL_CREATE'
    | 'SYMBOL_UPDATE'
    | 'SYMBOL_TOGGLE'
    | 'RECALCULATE_PERIOD'
    | 'SETTINGS_UPDATE'
    | 'PERIOD_LOCK'
    | 'PERIOD_UNLOCK';
  year?: number;
  month?: number;
  targetUserId?: string;
  targetUserName?: string;
  targetDate?: string;
  previousValue?: string;
  newValue?: string;
  importSource?: string;
  detail?: string;
}

export interface AttendanceEmployeeSummary {
  userId: string;
  workDays: number;               // SC đi làm
  fieldScreeningDays: number;     // Khám tuyến
  prenatalDays: number;           // Khám thai
  childSickDays: number;          // Con ốm
  annualLeaveDays: number;        // Phép
  compensatoryLeaveDays: number;  // Nghỉ bù
  holidayDays: number;            // Lễ tết
  sickLeaveDays: number;          // Nghỉ ốm
  funeralWeddingDays: number;     // Hiếu, hỉ
  businessTripDays: number;       // Công tác
  studyDays: number;              // Học luôn
  unpaidLeaveDays: number;        // O + KL + NV
  maternityDays: number;          // TS + DS + VS
  practiceDays: number;           // TH + 1/2TH
  otherDays: number;              // CL + TN + ...
  fullWorkDays: number;
  halfWorkDays: number;
  fullAnnualLeaveDays: number;
  halfAnnualLeaveDays: number;
  filledDaysCount: number;
  daysInMonth: number;
  completionRate: number;
  breakdown: Array<{
    code: string;
    description: string;
    count: number;
    workDays: number;
    annualLeaveDays: number;
    unpaidLeaveDays: number;
    compensatoryLeaveDays: number;
    holidayDays: number;
    otherCategoryLabel?: string;
  }>;
}

export interface EmployeeAnnualLeaveSummary {
  userId: string;
  year: number;
  openingBalance: number;
  annualEntitlement: number;
  occupationalBonus: number;
  serviceYears: number;
  seniorityBonus: number;
  isSeniorityManual?: boolean;
  approvedAdjustments: number;
  eligibleCarryOver: number;
  totalAvailable: number;
  monthlyUsage: Record<
    number,
    {
      fullDays: number;
      halfDays: number;
      totalDays: number;
      source: 'attendance' | 'leave_request' | 'mixed' | 'manual_override' | 'none';
    }
  >;
  actualTaken: number;
  fullDaysTaken: number;
  halfDaysTaken: number;
  pendingLeaveDays: number;
  remainingLeave: number;
  deduplicatedOverlapCount: number;
}

export interface ClipboardUnknownOccurrence {
  occurrenceId: string;
  rowOffset: number;
  colOffset: number;
  userId: string;
  employeeName: string;
  department: string;
  dayOfMonth: number;
  dateLabel: string;
  rawSymbol: string;
  normalizedSymbol: string;
}

export interface ClipboardUnknownGroup {
  normalizedSymbol: string;
  rawExamples: string[];
  occurrences: ClipboardUnknownOccurrence[];
}

export interface ClipboardPasteCellChange {
  userId: string;
  employeeName: string;
  department: string;
  dayOfMonth: number;
  dateLabel: string;
  previousSymbol: string;
  newSymbol: string;
  rawSymbol: string;
  rule: AttendanceSymbolRule | null;
  action: 'update' | 'clear' | 'skip';
}

export interface ClipboardPasteValidationResult {
  totalParsedRows: number;
  totalParsedCols: number;
  changes: ClipboardPasteCellChange[];
  unknownGroups: ClipboardUnknownGroup[];
  outOfBoundsCount: number;
  hasUnknowns: boolean;
}
