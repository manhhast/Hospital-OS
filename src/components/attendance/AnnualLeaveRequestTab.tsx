import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Code2,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  History,
  Loader2,
  Plus,
  Send,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type { AppSettings, StaffProfile, User } from '../../types/hospital';
import type {
  AnnualLeaveBalanceRecord,
  AttendanceLeaveCategory,
  AttendanceLeaveDateEntry,
  AttendanceLeaveRequest,
  AttendanceLeaveWorkflowStatus,
  AttendanceRecordCell,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
} from '../../types/attendance';
import type { ResolvedPermissions } from '../../utils/rbac';
import { storageService } from '../../services/storageService';
import { googleDriveService, type GoogleDriveAuthState } from '../../services/googleDriveService';
import {
  googleLeaveSheetService,
  normalizeAutoSyncIntervalMinutes,
  type LeaveSheetAppsScriptConfigState,
} from '../../services/googleLeaveSheetService';
import { GoogleSignInButton } from '../common/GoogleSignInButton';
import { LeaveSheetAppsScriptModal } from '../hr/LeaveSheetAppsScriptModal';
import { LeaveAutoSyncControl } from '../hr/LeaveAutoSyncControl';
import { sanitizeExternalUrl } from '../../utils/safeUrl';
import { DEFAULT_SHARED_REPORT_SPREADSHEET_URL } from '../../utils/leaveGoogleSheetFormatter';
import { normalizeLinkText } from '../../utils/entityLinking';
import {
  buildSymbolLookupMap,
  calculateEmployeeAnnualLeaveSummary,
  detectLeaveDateOverlaps,
  isWeekendDay,
  matchPublicHoliday,
} from '../../utils/attendanceEngine';
import { deduplicateAttendanceLeaveRequests } from '../../utils/leaveDeduplication';

interface AnnualLeaveRequestTabProps {
  year: number;
  onChangeYear: (year: number) => void;
  currentUser: User;
  staffList: StaffProfile[];
  allActiveStaff: StaffProfile[];
  yearRecords: AttendanceRecordCell[];
  balances: AnnualLeaveBalanceRecord[];
  leaveRequests: AttendanceLeaveRequest[];
  symbols: AttendanceSymbolRule[];
  settings: AttendanceSettingsConfig;
  permissions: ResolvedPermissions;
  isDepartmentWide: boolean;
  onSaveLeaveRequest: (payload: Partial<AttendanceLeaveRequest>) => Promise<AttendanceLeaveRequest>;
  onTransitionStatus: (
    requestId: string,
    status: 'Submitted' | 'Approved' | 'Rejected' | 'Cancelled',
    reviewNote?: string,
    overwriteConflicts?: boolean,
    options?: { syncGoogleSheet?: boolean }
  ) => Promise<{
    request: AttendanceLeaveRequest;
    syncedCells: AttendanceRecordCell[];
    skippedConflicts: Array<{ date: string; existingSymbol: string }>;
  }>;
  onDeleteLeaveRequest?: (requestId: string) => Promise<void>;
  onShowToast: (title: string, message: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

const LEAVE_CATEGORY_OPTIONS: Array<{
  value: AttendanceLeaveCategory;
  label: string;
  symbolCode: string;
}> = [
  { value: 'annual_leave', label: 'Nghỉ phép năm (P / 1/2P)', symbolCode: 'P' },
  { value: 'compensatory_leave', label: 'Nghỉ bù trực (NB)', symbolCode: 'NB' },
  { value: 'unpaid_leave', label: 'Nghỉ việc riêng / Không lương (O)', symbolCode: 'O' },
  { value: 'sick_leave', label: 'Nghỉ ốm / Điều dưỡng (Ô)', symbolCode: 'Ô' },
  { value: 'maternity', label: 'Thai sản / Dưỡng sức (TS)', symbolCode: 'TS' },
  { value: 'other', label: 'Khác / Công tác (CT)', symbolCode: 'CT' },
];

const STATUS_BADGE: Record<AttendanceLeaveWorkflowStatus, { label: string; cls: string }> = {
  Draft: {
    label: 'Bản nháp',
    cls: 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  },
  Submitted: {
    label: 'Chờ duyệt',
    cls: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
  },
  Approved: {
    label: 'Đã duyệt',
    cls: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
  },
  Rejected: {
    label: 'Từ chối',
    cls: 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800',
  },
  Cancelled: {
    label: 'Đã hủy',
    cls: 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800/60 dark:text-slate-400 dark:border-slate-700',
  },
};

export const AnnualLeaveRequestTab: React.FC<AnnualLeaveRequestTabProps> = ({
  year,
  onChangeYear,
  currentUser,
  staffList,
  allActiveStaff,
  yearRecords,
  balances,
  leaveRequests,
  symbols,
  settings,
  permissions,
  onSaveLeaveRequest,
  onTransitionStatus,
  onDeleteLeaveRequest,
  onShowToast,
}) => {
  const canPickAnyEmployee =
    permissions.canEditAttendance || permissions.canApproveAttendanceLeave || staffList.length > 1;

  const ownStaff = useMemo(
    () =>
      staffList.find(
        (s) =>
          s.userId === currentUser.id ||
          s.fullName.trim().toLowerCase() === currentUser.name.trim().toLowerCase()
      ) || staffList[0],
    [staffList, currentUser]
  );

  const [selectedUserId, setSelectedUserId] = useState<string>(() => ownStaff?.userId || '');
  const [leaveCategory, setLeaveCategory] = useState<AttendanceLeaveCategory>('annual_leave');
  const [dateInput, setDateInput] = useState<string>(() => `${year}-${String(new Date().getMonth() + 1).padStart(2, '0')}-01`);
  const [durationInput, setDurationInput] = useState<AttendanceLeaveDateEntry['duration']>('full');
  const [dates, setDates] = useState<AttendanceLeaveDateEntry[]>([]);
  const [reason, setReason] = useState('');
  const [substituteUserId, setSubstituteUserId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [cleaningDuplicates, setCleaningDuplicates] = useState(false);

  const dedupedLeaveState = useMemo(
    () => deduplicateAttendanceLeaveRequests(leaveRequests),
    [leaveRequests]
  );
  const uniqueLeaveRequests = dedupedLeaveState.items;
  const duplicateIdsForYear = useMemo(() => {
    const dupSet = new Set(dedupedLeaveState.duplicateIds);
    return leaveRequests
      .filter((r) => dupSet.has(r.id) && r.year === year)
      .map((r) => r.id);
  }, [dedupedLeaveState.duplicateIds, leaveRequests, year]);

  const [statusFilter, setStatusFilter] = useState<'ALL' | AttendanceLeaveWorkflowStatus>('ALL');
  const [deptFilter, setDeptFilter] = useState('ALL');
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(null);
  const [reviewModal, setReviewModal] = useState<{
    request: AttendanceLeaveRequest;
    nextStatus: 'Approved' | 'Rejected';
  } | null>(null);
  const [reviewNote, setReviewNote] = useState('');
  const [overwriteConflictsOpt, setOverwriteConflictsOpt] = useState(false);
  const [syncGoogleSheetOpt, setSyncGoogleSheetOpt] = useState(false);
  const [submittingReview, setSubmittingReview] = useState(false);
  const [copiedSheetLink, setCopiedSheetLink] = useState(false);
  const [appsScriptModalOpen, setAppsScriptModalOpen] = useState(false);
  const [appSettings, setAppSettings] = useState<AppSettings>(() => storageService.getSettings());
  const [googleAuthState, setGoogleAuthState] = useState<GoogleDriveAuthState>(() =>
    googleDriveService.getState()
  );
  const [appsScriptConfig, setAppsScriptConfig] = useState<LeaveSheetAppsScriptConfigState>(() =>
    googleLeaveSheetService.getAppsScriptConfigSnapshot()
  );
  const [manualSyncingSheet, setManualSyncingSheet] = useState(false);

  useEffect(() => {
    const unsubDrive = googleDriveService.subscribe(() => {
      setGoogleAuthState(googleDriveService.getState());
    });
    const unsubStorage = storageService.subscribe(() => {
      setAppSettings(storageService.getSettings());
    });
    const unsubAppsScript = googleLeaveSheetService.subscribeAppsScriptConfig(() => {
      setAppsScriptConfig(googleLeaveSheetService.getAppsScriptConfigSnapshot());
    });
    const unsubAutoSync = googleLeaveSheetService.subscribeAutoSyncStatus(() => {
      setManualSyncingSheet(googleLeaveSheetService.isSyncInFlight());
    });
    return () => {
      unsubDrive();
      unsubStorage();
      unsubAppsScript();
      unsubAutoSync();
    };
  }, []);

  const hasAppsScriptReady = Boolean(appsScriptConfig.hasAppsScriptUrl);
  const hasOAuthReady = googleAuthState.isSignedIn && googleAuthState.hasSheetsScope;
  const hasSyncChannelReady = hasAppsScriptReady || hasOAuthReady;
  const canConfigureAppsScript =
    Boolean(appsScriptConfig.canEditConfig) || permissions.canApproveAttendanceLeave;

  const safeGoogleSheetUrl = useMemo(
    () =>
      sanitizeExternalUrl(
        appSettings.leaveScheduleGoogleSheetUrl || DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
        { fallback: '' }
      ),
    [appSettings.leaveScheduleGoogleSheetUrl]
  );

  const handleToggleAutoSyncGoogleSheet = (enabled: boolean) => {
    const latest = storageService.getSettings();
    const intervalMinutes = normalizeAutoSyncIntervalMinutes(
      latest.autoSyncLeaveIntervalMinutes
    );
    const next: AppSettings = {
      ...latest,
      autoSyncLeaveToGoogleSheet: enabled,
      autoSyncLeaveIntervalMinutes: intervalMinutes,
    };
    setAppSettings(next);
    void googleLeaveSheetService
      .updateAutoSyncPreference({ enabled, intervalMinutes })
      .then((synced) => {
        setAppSettings(synced);
      })
      .catch((err: any) => {
        setAppSettings(storageService.getSettings());
        onShowToast(
          'Không thể lưu cấu hình tự động cập nhật',
          err?.message || 'Vui lòng thử lại sau.',
          'warning'
        );
      });
  };

  const handleChangeAutoSyncIntervalMinutes = (minutes: number) => {
    const latest = storageService.getSettings();
    const intervalMinutes = normalizeAutoSyncIntervalMinutes(minutes);
    const next: AppSettings = {
      ...latest,
      autoSyncLeaveIntervalMinutes: intervalMinutes,
    };
    setAppSettings(next);
    void googleLeaveSheetService
      .updateAutoSyncPreference({ intervalMinutes })
      .then((synced) => {
        setAppSettings(synced);
      })
      .catch((err: any) => {
        setAppSettings(storageService.getSettings());
        onShowToast(
          'Không thể lưu chu kỳ tự động cập nhật',
          err?.message || 'Vui lòng thử lại sau.',
          'warning'
        );
      });
  };

  const handleManualSyncGoogleSheet = async () => {
    if (!hasSyncChannelReady) {
      await googleLeaveSheetService.fetchAppsScriptConfig().catch(() => null);
    }
    if (!googleLeaveSheetService.hasAnySyncChannelReady()) {
      onShowToast(
        'Chưa sẵn sàng đồng bộ Google Sheet',
        'Vui lòng cài Apps Script (không cần đăng nhập) hoặc đăng nhập Google trước khi cập nhật.',
        'warning'
      );
      return;
    }
    setManualSyncingSheet(true);
    try {
      const res = await googleLeaveSheetService.syncNowFromLocalStores({
        year,
        month: new Date().getMonth() + 1,
      });
      if (res) {
        onShowToast(
          'Đã cập nhật Google Sheet',
          `Đã cập nhật sheet "Lịch đăng ký nghỉ" (${res.syncedStaffCount} nhân sự, ${res.syncedApprovedRequestsCount} đơn năm).`,
          'success'
        );
      }
    } catch (err: any) {
      onShowToast(
        'Lỗi cập nhật Google Sheet',
        err?.message || 'Không thể ghi lịch nghỉ lên Google Sheet.',
        'error'
      );
    } finally {
      setManualSyncingSheet(false);
    }
  };

  const handleGoogleSignIn = async () => {
    const res = await googleDriveService.signInWithGoogle();
    if (!res.success && res.message) {
      onShowToast('Chưa hoàn tất đăng nhập Google', res.message, 'warning');
    } else if (res.success) {
      onShowToast(
        'Đã kết nối Google Sheets & Drive',
        `Tài khoản: ${res.email || 'Google'}`,
        'success'
      );
    }
  };

  const handleCopySheetUrl = async () => {
    if (!safeGoogleSheetUrl) return;
    try {
      await navigator.clipboard.writeText(safeGoogleSheetUrl);
      setCopiedSheetLink(true);
      setTimeout(() => setCopiedSheetLink(false), 2000);
    } catch {
      // Ignore clipboard write errors in restricted contexts
    }
  };

  const [pendingConflictPrompt, setPendingConflictPrompt] = useState<{
    requestId: string;
    userName: string;
    conflicts: Array<{ date: string; existingSymbol: string }>;
  } | null>(null);

  const allRulesMap = useMemo(
    () => buildSymbolLookupMap(symbols, { includeInactive: true }),
    [symbols]
  );

  const balancesMap = useMemo(() => {
    const map = new Map<string, AnnualLeaveBalanceRecord>();
    balances.forEach((b) => map.set(`${b.year}:${b.userId}`, b));
    return map;
  }, [balances]);

  const effectiveEmployee = useMemo(() => {
    const found = staffList.find((s) => s.userId === selectedUserId);
    return found || ownStaff;
  }, [staffList, selectedUserId, ownStaff]);

  const selectedBalanceSummary = useMemo(() => {
    if (!effectiveEmployee) return null;
    return calculateEmployeeAnnualLeaveSummary({
      staff: effectiveEmployee,
      year,
      balanceRecord: balancesMap.get(`${year}:${effectiveEmployee.userId}`),
      yearAttendanceCells: yearRecords,
      leaveRequests: uniqueLeaveRequests,
      allRulesMap,
      settings,
    });
  }, [effectiveEmployee, year, balancesMap, yearRecords, uniqueLeaveRequests, allRulesMap, settings]);

  const totalSelectedDays = useMemo(
    () => dates.reduce((sum, d) => sum + d.weight, 0),
    [dates]
  );

  const overlapCheck = useMemo(() => {
    if (!effectiveEmployee || dates.length === 0) {
      return { duplicateInCandidate: [], overlappingDates: [] };
    }
    return detectLeaveDateOverlaps({
      userId: effectiveEmployee.userId,
      candidateDates: dates,
      existingRequests: uniqueLeaveRequests,
    });
  }, [effectiveEmployee, dates, uniqueLeaveRequests]);

  const shiftConflicts = useMemo(() => {
    if (!effectiveEmployee || dates.length === 0) return [];
    const shifts = storageService.getShifts();
    const empNorm = normalizeLinkText(effectiveEmployee.fullName);
    const selectedDateSet = new Set(dates.map((d) => d.date));
    return shifts.filter((sh) => {
      if (!selectedDateSet.has(sh.date)) return false;
      const shName = normalizeLinkText(sh.assignedUserName || sh.userName);
      const matchesUser =
        (sh.assignedUserId && sh.assignedUserId === effectiveEmployee.userId) ||
        (sh.userId && sh.userId === effectiveEmployee.userId) ||
        (empNorm && shName === empNorm);
      return matchesUser && sh.shiftType !== 'Nghỉ' && sh.shiftType !== 'Nghỉ bù';
    });
  }, [effectiveEmployee, dates]);

  const handleAddDate = () => {
    if (!dateInput) return;
    if (!settings.leavePolicy.allowHalfDayLeave && durationInput !== 'full') {
      onShowToast('Chính sách hiện hành', 'Hệ thống đang tắt đăng ký nghỉ nửa ngày.', 'warning');
      return;
    }
    const [yStr, mStr, dStr] = dateInput.split('-');
    const y = Number(yStr);
    const m = Number(mStr);
    const d = Number(dStr);

    if (settings.leavePolicy.excludeWeekendsFromLeave && isWeekendDay(y, m, d).isWeekend) {
      onShowToast('Ngày cuối tuần', `${dateInput} là Thứ 7/Chủ nhật (đang bật loại trừ cuối tuần).`, 'warning');
      return;
    }
    if (
      settings.leavePolicy.excludeHolidaysFromLeave &&
      matchPublicHoliday(y, m, d, settings.publicHolidays)
    ) {
      onShowToast('Ngày nghỉ lễ', `${dateInput} nằm trong danh mục ngày nghỉ lễ.`, 'warning');
      return;
    }

    const exists = dates.some((item) => item.date === dateInput && (item.duration === 'full' || durationInput === 'full' || item.duration === durationInput));
    if (exists) {
      onShowToast('Trùng ngày', `Ngày ${dateInput} đã được thêm vào danh sách.`, 'warning');
      return;
    }

    const weight = durationInput === 'full' ? 1 : 0.5;
    setDates((prev) =>
      [...prev, { date: dateInput, duration: durationInput, weight }].sort((a, b) =>
        a.date.localeCompare(b.date)
      )
    );
  };

  const handleSaveOrSubmit = async (submitImmediately: boolean) => {
    if (!effectiveEmployee || submittingRef.current) return;
    if (dates.length === 0) {
      onShowToast('Thiếu ngày nghỉ', 'Vui lòng thêm ít nhất 1 ngày nghỉ.', 'warning');
      return;
    }
    if (!reason.trim()) {
      onShowToast('Thiếu lý do', 'Vui lòng nhập lý do xin nghỉ phép.', 'warning');
      return;
    }
    if (
      overlapCheck.duplicateInCandidate.length > 0 ||
      overlapCheck.overlappingDates.length > 0
    ) {
      onShowToast(
        'Trùng lịch nghỉ',
        `Ngày ${overlapCheck.overlappingDates.map((o) => o.date).join(', ')} đã có trong đơn khác.`,
        'error'
      );
      return;
    }

    const catMeta = LEAVE_CATEGORY_OPTIONS.find((c) => c.value === leaveCategory)!;
    const subStaff = allActiveStaff.find((s) => s.userId === substituteUserId);
    const reqYear = Number(dates[0].date.slice(0, 4)) || year;

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const saved = await onSaveLeaveRequest({
        userId: effectiveEmployee.userId,
        userName: effectiveEmployee.fullName,
        department: effectiveEmployee.room || effectiveEmployee.departmentSection,
        room: effectiveEmployee.room,
        year: reqYear,
        leaveCategory,
        symbolCode:
          leaveCategory === 'annual_leave' && dates.length === 1 && dates[0].weight === 0.5
            ? '1/2P'
            : catMeta.symbolCode,
        dates,
        totalDays: totalSelectedDays,
        reason: reason.trim(),
        substituteUserId: subStaff?.userId,
        substituteUserName: subStaff?.fullName,
        status: submitImmediately ? 'Submitted' : 'Draft',
      });
      onShowToast(
        submitImmediately ? 'Đã gửi đơn nghỉ phép' : 'Đã lưu nháp đơn nghỉ phép',
        `${saved.userName} · ${saved.totalDays} ngày`,
        'success'
      );
      setDates([]);
      setReason('');
      setSubstituteUserId('');
    } catch (err: any) {
      onShowToast('Không thể lưu đơn nghỉ phép', err?.message || 'Lỗi máy chủ', 'error');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleCleanupDuplicates = async () => {
    if (!onDeleteLeaveRequest || duplicateIdsForYear.length === 0 || cleaningDuplicates) return;
    setCleaningDuplicates(true);
    let deletedCount = 0;
    try {
      for (const dupId of duplicateIdsForYear) {
        try {
          await onDeleteLeaveRequest(dupId);
          deletedCount += 1;
        } catch {
          // Skip items user cannot delete
        }
      }
      if (deletedCount > 0) {
        onShowToast(
          'Đã dọn bản ghi trùng',
          `Đã xóa ${deletedCount} bản ghi trùng lặp (giữ nguyên đơn chính đã duyệt/mới nhất).`,
          'success'
        );
      }
    } finally {
      setCleaningDuplicates(false);
    }
  };

  const departments = useMemo(() => {
    const set = new Set<string>();
    uniqueLeaveRequests.forEach((r) => {
      if (r.department) set.add(r.department);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [uniqueLeaveRequests]);

  const visibleUserIds = useMemo(() => new Set(staffList.map((s) => s.userId)), [staffList]);

  const filteredRequests = useMemo(() => {
    return uniqueLeaveRequests.filter((r) => {
      if (r.year !== year) return false;
      if (visibleUserIds.size > 0 && !visibleUserIds.has(r.userId)) return false;
      if (statusFilter !== 'ALL' && r.status !== statusFilter) return false;
      if (deptFilter !== 'ALL' && r.department !== deptFilter) return false;
      return true;
    });
  }, [uniqueLeaveRequests, year, visibleUserIds, statusFilter, deptFilter]);

  return (
    <div className="@container">
      <div className="grid grid-cols-1 lg:grid-cols-12 @3xl:grid-cols-12 gap-4 items-start">
        {/* Left: Registration Form ("Đăng ký nghỉ phép năm") */}
        <div className="lg:col-span-5 @3xl:col-span-5 lg:sticky @3xl:sticky lg:top-0 @3xl:top-0 bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs space-y-3.5 h-fit">
        <div className="flex items-center justify-between gap-2 border-b border-[#DFE7F0] dark:border-slate-700/70 pb-2.5">
          <div className="flex items-center gap-2">
            <CalendarPlus className="w-4 h-4 text-[#1976D2]" />
            <h3 className="text-sm font-bold text-[#263445] dark:text-white">
              Đăng ký Nghỉ phép năm
            </h3>
          </div>
          <select
            value={year}
            onChange={(e) => onChangeYear(Number(e.target.value))}
            className="h-8 px-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold"
          >
            {[year - 1, year, year + 1].map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400 mb-1">
            Nhân viên đăng ký
          </label>
          <select
            disabled={!canPickAnyEmployee}
            value={effectiveEmployee?.userId || ''}
            onChange={(e) => setSelectedUserId(e.target.value)}
            className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium disabled:opacity-75"
          >
            {staffList.map((s) => (
              <option key={s.userId} value={s.userId}>
                {s.fullName} — {s.room || s.departmentSection}
              </option>
            ))}
          </select>
        </div>

        {/* Live Balance Summary Banner */}
        {selectedBalanceSummary && (
          <div className="rounded-xl bg-[#F4F7FB] dark:bg-slate-900/70 border border-[#DFE7F0] dark:border-slate-700/70 p-3 space-y-2">
            <div className="grid grid-cols-4 gap-2 text-center text-xs">
              <div>
                <div className="text-[10px] text-[#718096]">Tổng quỹ</div>
                <div className="font-bold tabular-nums">{selectedBalanceSummary.totalAvailable}</div>
              </div>
              <div>
                <div className="text-[10px] text-[#718096]">Đã nghỉ</div>
                <div className="font-bold tabular-nums text-[#1976D2]">
                  {selectedBalanceSummary.actualTaken}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#718096]">Chờ duyệt</div>
                <div className="font-bold tabular-nums text-amber-600">
                  {selectedBalanceSummary.pendingLeaveDays}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#718096]">Còn lại</div>
                <div
                  className={`font-bold tabular-nums ${
                    selectedBalanceSummary.remainingLeave - (leaveCategory === 'annual_leave' ? totalSelectedDays : 0) < 0
                      ? 'text-rose-600'
                      : 'text-emerald-600'
                  }`}
                >
                  {Math.round(
                    (selectedBalanceSummary.remainingLeave -
                      (leaveCategory === 'annual_leave' ? totalSelectedDays : 0)) *
                      10
                  ) / 10}
                </div>
              </div>
            </div>
            <div className="pt-1.5 border-t border-[#DFE7F0] dark:border-slate-700/70 text-[10px] text-[#718096] dark:text-slate-400 text-center tabular-nums">
              Gốc {selectedBalanceSummary.annualEntitlement} + Nghề nghiệp {selectedBalanceSummary.occupationalBonus} + Thâm niên {selectedBalanceSummary.seniorityBonus} ({selectedBalanceSummary.serviceYears} năm CT)
              {selectedBalanceSummary.openingBalance !== 0 ? ` + Đầu kỳ ${selectedBalanceSummary.openingBalance}` : ''}
              {selectedBalanceSummary.eligibleCarryOver > 0 ? ` + Kết chuyển ${selectedBalanceSummary.eligibleCarryOver}` : ''}
              {selectedBalanceSummary.approvedAdjustments !== 0 ? ` + Điều chỉnh ${selectedBalanceSummary.approvedAdjustments}` : ''}
            </div>
          </div>
        )}

        <div>
          <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400 mb-1">
            Loại nghỉ phép / chế độ
          </label>
          <select
            value={leaveCategory}
            onChange={(e) => setLeaveCategory(e.target.value as AttendanceLeaveCategory)}
            className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium"
          >
            {LEAVE_CATEGORY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* Multi-date selector */}
        <div className="space-y-2">
          <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400">
            Chọn ngày nghỉ (hỗ trợ cả ngày 1.0 hoặc nửa ngày 0.5)
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="date"
              value={dateInput}
              onChange={(e) => setDateInput(e.target.value)}
              className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs flex-1 min-w-[135px]"
            />
            <select
              value={durationInput}
              onChange={(e) => setDurationInput(e.target.value as AttendanceLeaveDateEntry['duration'])}
              className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            >
              <option value="full">Cả ngày (1.0)</option>
              {settings.leavePolicy.allowHalfDayLeave && (
                <>
                  <option value="half_morning">Nửa ngày sáng (0.5)</option>
                  <option value="half_afternoon">Nửa ngày chiều (0.5)</option>
                </>
              )}
            </select>
            <button
              type="button"
              onClick={handleAddDate}
              className="h-9 px-3 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Thêm ngày</span>
            </button>
          </div>

          {dates.length > 0 && (
            <div className="border border-[#DFE7F0] dark:border-slate-700 rounded-xl divide-y divide-[#DFE7F0] dark:divide-slate-700/70 max-h-40 overflow-y-auto">
              {dates.map((entry, idx) => (
                <div
                  key={`${entry.date}-${entry.duration}-${idx}`}
                  className="px-3 py-1.5 flex items-center justify-between gap-2 text-xs"
                >
                  <div>
                    <span className="font-mono font-semibold">{entry.date}</span>{' '}
                    <span className="text-[#718096] dark:text-slate-400">
                      (
                      {entry.duration === 'full'
                        ? 'Cả ngày · 1.0'
                        : entry.duration === 'half_morning'
                          ? 'Nửa sáng · 0.5'
                          : 'Nửa chiều · 0.5'}
                      )
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDates((prev) => prev.filter((_, i) => i !== idx))}
                    className="p-1 text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
              <div className="px-3 py-1.5 bg-slate-50 dark:bg-slate-900/60 text-xs font-bold flex items-center justify-between">
                <span>Tổng cộng:</span>
                <span className="text-[#1976D2] tabular-nums">{totalSelectedDays} ngày</span>
              </div>
            </div>
          )}

          {(overlapCheck.duplicateInCandidate.length > 0 || overlapCheck.overlappingDates.length > 0) && (
            <div className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-2.5 text-[11px] text-rose-700 dark:text-rose-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Phát hiện trùng ngày với đơn đã tồn tại:{' '}
                <strong>
                  {overlapCheck.overlappingDates.map((o) => `${o.date} (${o.status})`).join(', ')}
                </strong>
              </span>
            </div>
          )}

          {shiftConflicts.length > 0 && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-2.5 text-[11px] text-amber-800 dark:text-amber-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
              <span>
                Nhân sự đang có lịch phân ca/trực vào ngày đã chọn:{' '}
                <strong>
                  {shiftConflicts.map((s) => `${s.date} (${s.shiftType} · ${s.room || s.roomLocation})`).join(', ')}
                </strong>
                . Vui lòng chọn <strong>Người làm thay</strong> bên dưới để bàn giao ca.
              </span>
            </div>
          )}
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400 mb-1">
            Người làm thay / Bàn giao công việc
          </label>
          <select
            value={substituteUserId}
            onChange={(e) => setSubstituteUserId(e.target.value)}
            className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
          >
            <option value="">-- Không chỉ định / Tự sắp xếp --</option>
            {allActiveStaff
              .filter((s) => s.userId !== effectiveEmployee?.userId)
              .map((s) => (
                <option key={s.userId} value={s.userId}>
                  {s.fullName} ({s.room || s.departmentSection})
                </option>
              ))}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400 mb-1">
            Lý do nghỉ phép
          </label>
          <textarea
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Nhập lý do nghỉ phép cụ thể..."
            className="w-full px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
          />
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting || dates.length === 0}
            onClick={() => void handleSaveOrSubmit(false)}
            className="px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 text-xs font-semibold disabled:opacity-50 cursor-pointer"
          >
            Lưu nháp
          </button>
          <button
            type="button"
            disabled={submitting || dates.length === 0}
            onClick={() => void handleSaveOrSubmit(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
          >
            {submitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
            <span>Gửi phê duyệt</span>
          </button>
        </div>
      </div>

      {/* Right: Leave Requests List & Workflow */}
      <div className="lg:col-span-7 @3xl:col-span-7 bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs space-y-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#DFE7F0] dark:border-slate-700/70 pb-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-bold text-[#263445] dark:text-white">
              Danh sách Đơn đăng ký nghỉ phép ({filteredRequests.length})
            </h3>
            <p className="text-[11px] text-[#718096] dark:text-slate-400">
              Khi phê duyệt đơn phép, hệ thống tự động đồng bộ ký hiệu lên bảng chấm công mà không trừ trùng số dư.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
              className="h-8 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            >
              <option value="ALL">Tất cả trạng thái</option>
              <option value="Submitted">Chờ duyệt</option>
              <option value="Approved">Đã duyệt</option>
              <option value="Draft">Bản nháp</option>
              <option value="Rejected">Từ chối</option>
              <option value="Cancelled">Đã hủy</option>
            </select>
            <select
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
              className="h-8 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            >
              <option value="ALL">Tất cả phòng</option>
              {departments.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Google Sheet Leave Schedule Sync Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#F4F7FB] dark:bg-slate-900/70 border border-[#DFE7F0] dark:border-slate-700/80 text-xs">
          <LeaveAutoSyncControl
            compact
            enabled={Boolean(appSettings.autoSyncLeaveToGoogleSheet)}
            intervalMinutes={normalizeAutoSyncIntervalMinutes(
              appSettings.autoSyncLeaveIntervalMinutes
            )}
            onToggleEnabled={handleToggleAutoSyncGoogleSheet}
            onChangeIntervalMinutes={handleChangeAutoSyncIntervalMinutes}
          />

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={manualSyncingSheet}
              onClick={() => void handleManualSyncGoogleSheet()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 text-emerald-800 dark:text-emerald-200 font-semibold text-[11px] whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
            >
              {manualSyncingSheet ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <FileSpreadsheet className="w-3 h-3" />
              )}
              <span>{manualSyncingSheet ? 'Đang đồng bộ...' : 'Cập nhật Google Sheet'}</span>
            </button>
            {safeGoogleSheetUrl && (
              <>
                <a
                  href={safeGoogleSheetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 font-semibold text-[11px] whitespace-nowrap shrink-0 hover:bg-emerald-100 dark:hover:bg-emerald-900/50"
                >
                  <ExternalLink className="w-3 h-3" />
                  <span>Mở sheet &ldquo;Lịch đăng ký nghỉ&rdquo;</span>
                </a>
                <button
                  type="button"
                  onClick={() => void handleCopySheetUrl()}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-[11px] font-semibold text-[#263445] dark:text-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Copy className="w-3 h-3" />
                  <span>{copiedSheetLink ? 'Đã sao chép' : 'Sao chép link'}</span>
                </button>
              </>
            )}

            {hasAppsScriptReady ? (
              <>
                <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                  Apps Script: Sẵn sàng (Không cần ĐN Google)
                </span>
                {canConfigureAppsScript && (
                  <button
                    type="button"
                    onClick={() => setAppsScriptModalOpen(true)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-[11px] font-semibold text-[#263445] dark:text-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Code2 className="w-3 h-3 text-[#1976D2]" />
                    <span>Cài Apps Script</span>
                  </button>
                )}
              </>
            ) : !hasOAuthReady ? (
              <>
                <button
                  type="button"
                  onClick={() => setAppsScriptModalOpen(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#1976D2]/40 dark:border-sky-700 bg-[#EAF4FF] dark:bg-sky-950/40 text-[#155A9C] dark:text-sky-300 font-semibold text-[11px] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Code2 className="w-3 h-3" />
                  <span>Cài Apps Script (Không cần ĐN)</span>
                </button>
                {Boolean(appSettings.autoSyncLeaveToGoogleSheet) && (
                  <GoogleSignInButton
                    compact
                    onClick={() => void handleGoogleSignIn()}
                    loading={googleAuthState.isSigningIn}
                    label="Đăng nhập Google"
                  />
                )}
              </>
            ) : null}
          </div>
        </div>

        {pendingConflictPrompt && (
          <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <div className="flex items-start gap-2 text-amber-900 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
              <div>
                <div className="font-bold">
                  Đơn của {pendingConflictPrompt.userName} đã duyệt nhưng {pendingConflictPrompt.conflicts.length} ô chấm công đang có ký hiệu khác:
                </div>
                <div className="text-[11px] mt-0.5">
                  {pendingConflictPrompt.conflicts
                    .map((c) => `${c.date} (đang ghi: ${c.existingSymbol})`)
                    .join(', ')}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={async () => {
                  try {
                    const res = await onTransitionStatus(
                      pendingConflictPrompt.requestId,
                      'Approved',
                      undefined,
                      true
                    );
                    onShowToast(
                      'Đã ghi đè lên bảng chấm công',
                      `Đã cập nhật ${res.syncedCells.length} ô công theo đơn nghỉ phép.`,
                      'success'
                    );
                    setPendingConflictPrompt(null);
                  } catch (err: any) {
                    onShowToast('Không thể ghi đè', err?.message || 'Lỗi máy chủ', 'error');
                  }
                }}
                className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold text-[11px] cursor-pointer"
              >
                Ghi đè sang ký hiệu nghỉ
              </button>
              <button
                type="button"
                onClick={() => setPendingConflictPrompt(null)}
                className="px-2 py-1.5 rounded-lg border border-amber-300 text-amber-800 dark:text-amber-200 text-[11px] font-semibold cursor-pointer"
              >
                Bỏ qua
              </button>
            </div>
          </div>
        )}

        {duplicateIdsForYear.length > 0 && (
          <div className="rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/80 dark:bg-amber-950/30 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-amber-900 dark:text-amber-200">
            <span className="flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
              <span>
                Đã tự động gộp <strong>{duplicateIdsForYear.length}</strong> bản ghi đơn nghỉ phép trùng nội dung cũ.
              </span>
            </span>
            {permissions.canApproveAttendanceLeave && onDeleteLeaveRequest && (
              <button
                type="button"
                disabled={cleaningDuplicates}
                onClick={() => void handleCleanupDuplicates()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-60"
              >
                {cleaningDuplicates ? <Loader2 className="w-3 h-3 animate-spin" /> : <Trash2 className="w-3 h-3" />}
                <span>Dọn bản trùng trong DB</span>
              </button>
            )}
          </div>
        )}

        <div className="space-y-2.5 max-h-[620px] lg:max-h-[calc(100dvh-260px)] @3xl:max-h-[calc(100dvh-260px)] overflow-y-auto pr-1 custom-scrollbar">
          {filteredRequests.length === 0 && (
            <div className="py-12 text-center text-xs text-[#718096] dark:text-slate-400">
              Chưa có đơn nghỉ phép nào trong năm {year} theo bộ lọc đã chọn.
            </div>
          )}

          {filteredRequests.map((req) => {
            const badge = STATUS_BADGE[req.status];
            const isAuditOpen = expandedAuditId === req.id;
            const isOwner = req.userId === ownStaff?.userId || req.userId === currentUser.id;
            return (
              <div
                key={req.id}
                className="border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-3 space-y-2 bg-white dark:bg-slate-900/40"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-[#263445] dark:text-white">
                        {req.userName}
                      </span>
                      <span className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold ${badge.cls}`}>
                        {badge.label}
                      </span>
                      <span className="text-[11px] font-mono font-semibold text-[#1976D2]">
                        {req.symbolCode} · {req.totalDays} ngày
                      </span>
                    </div>
                    <p className="text-[11px] text-[#718096] dark:text-slate-400 mt-0.5">
                      {req.department}
                      {req.substituteUserName ? ` · Thay thế: ${req.substituteUserName}` : ''}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {req.status === 'Draft' && isOwner && (
                      <button
                        type="button"
                        onClick={() => void onTransitionStatus(req.id, 'Submitted')}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#1976D2] text-white text-[11px] font-semibold cursor-pointer"
                      >
                        <Send className="w-3 h-3" />
                        <span>Gửi duyệt</span>
                      </button>
                    )}

                    {req.status === 'Submitted' && permissions.canApproveAttendanceLeave && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setReviewNote('');
                            setOverwriteConflictsOpt(false);
                            setSyncGoogleSheetOpt(
                              Boolean(storageService.getSettings().autoSyncLeaveToGoogleSheet)
                            );
                            setReviewModal({ request: req, nextStatus: 'Approved' });
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold cursor-pointer"
                        >
                          <Check className="w-3 h-3" />
                          <span>Phê duyệt</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setReviewNote('');
                            setReviewModal({ request: req, nextStatus: 'Rejected' });
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold cursor-pointer"
                        >
                          <XCircle className="w-3 h-3" />
                          <span>Từ chối</span>
                        </button>
                      </>
                    )}

                    {(req.status === 'Draft' || req.status === 'Submitted') &&
                      (isOwner || permissions.canApproveAttendanceLeave) && (
                        <button
                          type="button"
                          onClick={() => void onTransitionStatus(req.id, 'Cancelled', 'Hủy đơn')}
                          className="px-2 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 cursor-pointer"
                        >
                          Hủy
                        </button>
                      )}
                  </div>
                </div>

                <div className="text-xs text-[#263445] dark:text-slate-200">
                  <span className="font-semibold">Lý do:</span> {req.reason}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {req.dates.map((d, i) => (
                    <span
                      key={`${req.id}-${d.date}-${i}`}
                      className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[11px] font-mono"
                    >
                      {d.date} ({d.weight})
                    </span>
                  ))}
                </div>

                {req.reviewNote && (
                  <div className="text-[11px] text-[#718096] dark:text-slate-400">
                    <strong>Ghi chú duyệt:</strong> {req.reviewNote} ({req.reviewedByName})
                  </div>
                )}

                <div className="pt-1 flex items-center justify-between border-t border-[#DFE7F0]/70 dark:border-slate-800">
                  <span className="text-[10px] text-[#718096] flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    <span>Tạo lúc {new Date(req.createdAt).toLocaleString('vi-VN')}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setExpandedAuditId(isAuditOpen ? null : req.id)}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#1976D2] cursor-pointer"
                  >
                    <History className="w-3 h-3" />
                    <span>Lịch sử ({req.auditHistory?.length || 0})</span>
                    {isAuditOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  </button>
                </div>

                {isAuditOpen && req.auditHistory && (
                  <div className="rounded-lg bg-slate-50 dark:bg-slate-900/70 p-2.5 space-y-1.5 text-[11px]">
                    {req.auditHistory.map((h, i) => (
                      <div key={i} className="flex items-start justify-between gap-2">
                        <span>
                          <strong>{h.actorName}</strong>: {h.action}
                          {h.nextStatus ? ` → ${STATUS_BADGE[h.nextStatus]?.label || h.nextStatus}` : ''}
                          {h.note ? ` (${h.note})` : ''}
                        </span>
                        <span className="text-[10px] text-[#718096] shrink-0">
                          {new Date(h.timestamp).toLocaleString('vi-VN')}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Approve / Reject Modal */}
      {reviewModal && (
        <div className="fixed inset-0 z-[90] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-2xl max-w-md w-full p-5 space-y-3 shadow-2xl">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-bold text-[#263445] dark:text-white">
                {reviewModal.nextStatus === 'Approved' ? 'Phê duyệt đơn nghỉ phép' : 'Từ chối đơn nghỉ phép'}
              </h4>
              <button
                type="button"
                onClick={() => setReviewModal(null)}
                className="p-1 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-[#718096] dark:text-slate-400">
              Nhân viên: <strong>{reviewModal.request.userName}</strong> · {reviewModal.request.totalDays} ngày ({reviewModal.request.symbolCode})
            </p>
            <textarea
              rows={2}
              value={reviewNote}
              onChange={(e) => setReviewNote(e.target.value)}
              placeholder={
                reviewModal.nextStatus === 'Rejected'
                  ? 'Nhập lý do từ chối...'
                  : 'Ghi chú phê duyệt (không bắt buộc)...'
              }
              className="w-full px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            />
            {reviewModal.nextStatus === 'Approved' && settings.leavePolicy.syncApprovedLeaveToAttendance && (
              <label className="flex items-start gap-2 text-[11px] text-[#263445] dark:text-slate-300 cursor-pointer select-none bg-[#F4F7FB] dark:bg-slate-800/60 p-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700">
                <input
                  type="checkbox"
                  checked={overwriteConflictsOpt}
                  onChange={(e) => setOverwriteConflictsOpt(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-[#1976D2]"
                />
                <span>
                  Tự động <strong>ghi đè</strong> nếu ô chấm công ngày đó đã có ký hiệu khác (chỉ áp dụng với tháng chưa khóa sổ).
                </span>
              </label>
            )}
            {reviewModal.nextStatus === 'Approved' && (
              <div className="space-y-2">
                <label className="flex items-start gap-2 text-[11px] text-[#263445] dark:text-slate-300 cursor-pointer select-none bg-[#F4F7FB] dark:bg-slate-800/60 p-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700">
                  <input
                    type="checkbox"
                    checked={syncGoogleSheetOpt}
                    onChange={(e) => setSyncGoogleSheetOpt(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 text-[#1976D2]"
                  />
                  <span>
                    Đồng bộ lên sheet <strong>&ldquo;Lịch đăng ký nghỉ&rdquo;</strong> trong file{' '}
                    <strong>&ldquo;Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm {reviewModal.request.year}&rdquo;</strong>{' '}
                    (tự động xóa lịch cũ và cập nhật lịch mới, chia sẻ công khai có link).
                  </span>
                </label>

                {syncGoogleSheetOpt && !hasSyncChannelReady && (
                  <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 space-y-2 text-[11px]">
                    <div className="text-amber-900 dark:text-amber-200 font-semibold">
                      Chưa cài Apps Script và chưa đăng nhập Google. Chọn một cách hoặc bỏ tích để chỉ duyệt nội bộ:
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setAppsScriptModalOpen(true)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Code2 className="w-3.5 h-3.5" />
                        <span>Cài Apps Script (Không cần ĐN)</span>
                      </button>
                      <GoogleSignInButton
                        compact
                        onClick={() => void handleGoogleSignIn()}
                        loading={googleAuthState.isSigningIn}
                        label="Đăng nhập Google"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={submittingReview}
                onClick={() => setReviewModal(null)}
                className="px-3.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                Đóng
              </button>
              <button
                type="button"
                disabled={
                  submittingReview ||
                  (reviewModal.nextStatus === 'Approved' &&
                    syncGoogleSheetOpt &&
                    !hasSyncChannelReady)
                }
                onClick={async () => {
                  setSubmittingReview(true);
                  try {
                    const res = await onTransitionStatus(
                      reviewModal.request.id,
                      reviewModal.nextStatus,
                      reviewNote,
                      reviewModal.nextStatus === 'Approved' ? overwriteConflictsOpt : false,
                      reviewModal.nextStatus === 'Approved'
                        ? { syncGoogleSheet: syncGoogleSheetOpt }
                        : undefined
                    );
                    if (
                      reviewModal.nextStatus === 'Approved' &&
                      res?.skippedConflicts &&
                      res.skippedConflicts.length > 0
                    ) {
                      setPendingConflictPrompt({
                        requestId: reviewModal.request.id,
                        userName: reviewModal.request.userName,
                        conflicts: res.skippedConflicts,
                      });
                      onShowToast(
                        'Đã duyệt đơn · Có ô công xung đột',
                        `Đã đồng bộ ${res.syncedCells.length} ô; ${res.skippedConflicts.length} ngày đã có dữ liệu trên bảng chấm công.`,
                        'warning'
                      );
                    } else {
                      onShowToast(
                        reviewModal.nextStatus === 'Approved' ? 'Đã phê duyệt đơn' : 'Đã từ chối đơn',
                        `${reviewModal.request.userName} · ${reviewModal.request.totalDays} ngày`,
                        reviewModal.nextStatus === 'Approved' ? 'success' : 'info'
                      );
                    }
                    setReviewModal(null);
                  } catch (err: any) {
                    onShowToast('Không thể cập nhật trạng thái', err?.message || 'Lỗi máy chủ', 'error');
                  } finally {
                    setSubmittingReview(false);
                  }
                }}
                className={`px-4 py-1.5 rounded-lg text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${
                  reviewModal.nextStatus === 'Approved'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                {submittingReview && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Xác nhận</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <LeaveSheetAppsScriptModal
        isOpen={appsScriptModalOpen}
        config={appsScriptConfig}
        targetSpreadsheetUrl={safeGoogleSheetUrl}
        onClose={() => setAppsScriptModalOpen(false)}
        onSaveUrl={async (url) => {
          const saved = await googleLeaveSheetService.saveAppsScriptUrl(url);
          setAppsScriptConfig(saved);
          onShowToast(
            saved.hasAppsScriptUrl ? 'Đã cấu hình Apps Script Lịch nghỉ' : 'Đã xóa cấu hình Apps Script',
            saved.hasAppsScriptUrl
              ? 'Từ nay có thể đồng bộ lịch nghỉ lên Google Sheet mà không cần đăng nhập Google.'
              : 'Hệ thống sẽ sử dụng đăng nhập Google khi đồng bộ.',
            'success'
          );
        }}
      />
      </div>
    </div>
  );
};
