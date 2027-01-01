import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { StaffProfile, User } from '../../types/hospital';
import type {
  AnnualLeaveBalanceRecord,
  AttendanceLeaveRequest,
  AttendanceModuleId,
  AttendancePeriodMeta,
  AttendancePublicHoliday,
  AttendanceRecordCell,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
} from '../../types/attendance';
import {
  attendanceService,
  type BatchRecordChangeInput,
} from '../../services/attendanceService';
import { storageService } from '../../services/storageService';
import { googleLeaveSheetService } from '../../services/googleLeaveSheetService';
import { normalizeUnifiedLeaveRequests } from '../../utils/leaveGoogleSheetFormatter';
import { filterActiveStaffProfiles, filterStaffForAttendancePeriod } from '../../utils/staffStatus';
import { isStaffInAccessScope, resolveEffectiveUserAccess } from '../../utils/rbac';
import {
  applyAttendanceStaffOrder,
  filterAttendanceVisibleStaff,
  formatAttendancePeriodKey,
  mergeExcludedSubsetIntoGlobalExcluded,
  mergeReorderedSubsetIntoGlobalOrder,
} from '../../utils/attendanceStaffOrder';
import { DEFAULT_ATTENDANCE_SETTINGS, DEFAULT_ATTENDANCE_SYMBOLS } from '../../utils/attendanceSymbolsSeed';
import { AttendanceOverviewTab } from './AttendanceOverviewTab';
import { AttendanceMonthlyGrid } from './AttendanceMonthlyGrid';
import { AnnualLeaveBalanceTab } from './AnnualLeaveBalanceTab';
import { AttendanceReportsTab } from './AttendanceReportsTab';
import { AttendanceSymbolDictionaryTab } from './AttendanceSymbolDictionaryTab';
import { AttendanceSettingsTab } from './AttendanceSettingsTab';
import { HospitalHolidaysTab } from './HospitalHolidaysTab';
import { StaffManagementView } from '../hr/StaffManagementView';

import { ATTENDANCE_MODULE_IDS } from '../../utils/moduleIds';
export { ATTENDANCE_MODULE_IDS };

interface AttendanceHubViewProps {
  activeModule: AttendanceModuleId;
  onSelectModule: (moduleId: string) => void;
  onShowToast: (
    title: string,
    message: string,
    type?: 'success' | 'error' | 'warning' | 'info',
    options?: { actionLabel?: string; actionUrl?: string; durationMs?: number }
  ) => void;
}

export const AttendanceHubView: React.FC<AttendanceHubViewProps> = ({
  activeModule,
  onSelectModule,
  onShowToast,
}) => {
  const now = new Date();
  const [year, setYear] = useState<number>(() => now.getFullYear());
  const [month, setMonth] = useState<number>(() => now.getMonth() + 1);

  const [currentUser, setCurrentUser] = useState<User>(() => storageService.getCurrentUser());
  const [allStaffProfiles, setAllStaffProfiles] = useState<StaffProfile[]>(() =>
    storageService.getStaffProfiles()
  );

  const [symbols, setSymbols] = useState<AttendanceSymbolRule[]>(DEFAULT_ATTENDANCE_SYMBOLS);
  const [settings, setSettings] = useState<AttendanceSettingsConfig>(DEFAULT_ATTENDANCE_SETTINGS);
  const [periodMeta, setPeriodMeta] = useState<AttendancePeriodMeta>(() => ({
    periodKey: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    status: 'open',
    hospitalName: DEFAULT_ATTENDANCE_SETTINGS.hospitalName,
    departmentTitle: DEFAULT_ATTENDANCE_SETTINGS.departmentTitle,
    signers: { ...DEFAULT_ATTENDANCE_SETTINGS.defaultSigners },
    version: 1,
    updatedAtMs: Date.now(),
  }));
  const [monthCells, setMonthCells] = useState<AttendanceRecordCell[]>([]);
  const [yearRecords, setYearRecords] = useState<AttendanceRecordCell[]>([]);
  const [balances, setBalances] = useState<AnnualLeaveBalanceRecord[]>([]);
  const [leaveRequests, setLeaveRequests] = useState<AttendanceLeaveRequest[]>([]);

  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Live subscription to shared HIS Staff Directory (read-only)
  useEffect(() => {
    const unsub = storageService.subscribe(() => {
      setCurrentUser(storageService.getCurrentUser());
      setAllStaffProfiles(storageService.getStaffProfiles());
    });
    return () => unsub();
  }, []);

  const loadBootstrap = useCallback(async (targetYear: number, targetMonth: number) => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await attendanceService.fetchBootstrap(targetYear, targetMonth);
      setSymbols(data.symbols);
      setSettings(data.settings);
      setPeriodMeta(data.periodMeta);
      setMonthCells(data.monthCells);
      setYearRecords(data.yearRecords);
      setBalances(data.balances);
      setLeaveRequests(data.leaveRequests);
    } catch (err: any) {
      setLoadError(err?.message || 'Không thể tải dữ liệu chấm công từ máy chủ.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBootstrap(year, month);
  }, [year, month, loadBootstrap]);

  const activeStaffDirectory = useMemo(
    () => filterActiveStaffProfiles(allStaffProfiles),
    [allStaffProfiles]
  );

  const periodKey = useMemo(() => formatAttendancePeriodKey(year, month), [year, month]);

  const recordedUserIdsInMonth = useMemo(() => {
    const set = new Set<string>();
    for (const c of monthCells) {
      if (c.year === year && c.month === month && c.symbolCode) {
        set.add(c.userId);
      }
    }
    return set;
  }, [monthCells, year, month]);

  const periodAttendanceStaffDirectory = useMemo(
    () =>
      filterStaffForAttendancePeriod(allStaffProfiles, year, month, {
        recordedUserIds: recordedUserIdsInMonth,
      }),
    [allStaffProfiles, year, month, recordedUserIdsInMonth]
  );

  // Merge per-user Attendance permission overrides configured in AttendanceSettingsTab
  const effectiveAccess = useMemo(() => {
    const matchedStaff = activeStaffDirectory.find(
      (s) =>
        s.userId === currentUser.id ||
        s.fullName.trim().toLowerCase() === currentUser.name.trim().toLowerCase()
    );
    const settingsOverride =
      settings.userPermissionOverrides?.[currentUser.id] ||
      (matchedStaff ? settings.userPermissionOverrides?.[matchedStaff.userId] : undefined);

    const augmentedUser: User = settingsOverride
      ? {
          ...currentUser,
          permissionOverrides: {
            ...(currentUser.permissionOverrides || {}),
            ...settingsOverride,
          },
        }
      : currentUser;

    return resolveEffectiveUserAccess(
      augmentedUser,
      activeStaffDirectory,
      storageService.getDepartments(),
      storageService.getRooms()
    );
  }, [currentUser, activeStaffDirectory, settings.userPermissionOverrides]);

  // Scope visible staff according to RBAC rules + selected attendance period (before custom order)
  const baseScopedStaffList = useMemo(() => {
    if (effectiveAccess.isDepartmentWide) {
      return periodAttendanceStaffDirectory;
    }
    if (effectiveAccess.tier === 'section_head' || effectiveAccess.tier === 'room_head') {
      const deptScoped = periodAttendanceStaffDirectory.filter((s) =>
        isStaffInAccessScope(effectiveAccess, s, storageService.getRooms())
      );
      if (deptScoped.length > 0) return deptScoped;
    }
    // Regular staff: own record first (or fallback to full list if matched profile not found for read-only views)
    const own = periodAttendanceStaffDirectory.filter(
      (s) =>
        s.userId === currentUser.id ||
        s.fullName.trim().toLowerCase() === currentUser.name.trim().toLowerCase()
    );
    return own.length > 0 ? own : periodAttendanceStaffDirectory;
  }, [periodAttendanceStaffDirectory, effectiveAccess, currentUser]);

  const orderedScopedStaffList = useMemo(
    () => applyAttendanceStaffOrder(baseScopedStaffList, settings.staffDisplayOrder),
    [baseScopedStaffList, settings.staffDisplayOrder]
  );

  const periodExcludedIds = useMemo(
    () => settings.excludedStaffIdsByPeriod?.[periodKey] || [],
    [settings.excludedStaffIdsByPeriod, periodKey]
  );

  const effectiveExcludedIdsForMonth = useMemo(() => {
    const merged = new Set<string>(periodExcludedIds);
    for (const id of settings.excludedStaffIds || []) {
      if (!recordedUserIdsInMonth.has(id)) {
        merged.add(id);
      }
    }
    return Array.from(merged);
  }, [periodExcludedIds, settings.excludedStaffIds, recordedUserIdsInMonth]);

  const scopedStaffList = useMemo(
    () =>
      filterAttendanceVisibleStaff(orderedScopedStaffList, settings.excludedStaffIds, {
        recordedUserIds: recordedUserIdsInMonth,
        periodExcludedIds,
      }),
    [orderedScopedStaffList, settings.excludedStaffIds, recordedUserIdsInMonth, periodExcludedIds]
  );

  const defaultScopedStaffOrderIds = useMemo(
    () => baseScopedStaffList.map((s) => s.userId),
    [baseScopedStaffList]
  );

  const handleSaveBatch = async (payload: {
    mode: 'manual' | 'bulk_paste' | 'excel_import';
    changes: BatchRecordChangeInput[];
    forceOverwrite?: boolean;
    importSource?: string;
    importSummary?: {
      fileName: string;
      totalRows: number;
      importedCount: number;
      skippedCount: number;
    };
  }) => {
    const res = await attendanceService.saveRecordBatch({
      year,
      month,
      mode: payload.mode,
      changes: payload.changes,
      expectedPeriodVersion: periodMeta.version,
      forceOverwrite: payload.forceOverwrite,
      importSource: payload.importSource,
      importSummary: payload.importSummary,
    });

    setPeriodMeta(res.periodMeta);
    const clearedSet = new Set(res.clearedIds);
    const updatedMap = new Map(res.updatedCells.map((c) => [c.id, c]));

    setMonthCells((prev) => {
      const kept = prev.filter((c) => !clearedSet.has(c.id) && !updatedMap.has(c.id));
      return [...kept, ...res.updatedCells];
    });
    setYearRecords((prev) => {
      const kept = prev.filter((c) => !clearedSet.has(c.id) && !updatedMap.has(c.id));
      return [...kept, ...res.updatedCells];
    });
  };

  const handleUpdatePeriodMeta = async (patch: {
    status?: 'open' | 'locked';
    hospitalName?: string;
    departmentTitle?: string;
    signers?: Partial<AttendancePeriodMeta['signers']>;
  }) => {
    const updated = await attendanceService.updatePeriodMeta({
      year,
      month,
      ...patch,
    });
    setPeriodMeta(updated);
  };

  const handleRecalculatePeriod = async (targetYear: number, targetMonth: number) => {
    const res = await attendanceService.recalculatePeriod(targetYear, targetMonth);
    await loadBootstrap(year, month);
    onShowToast(
      'Đã tính toán lại kỳ công',
      `Đã cập nhật ${res.updatedCount} ô công theo bộ quy tắc ký hiệu mới nhất.`,
      'success'
    );
  };

  const handleSaveSymbol = async (rule: Partial<AttendanceSymbolRule>) => {
    const saved = await attendanceService.saveSymbolRule(rule);
    setSymbols((prev) => {
      const idx = prev.findIndex((s) => s.id === saved.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = saved;
        return next;
      }
      return [...prev, saved];
    });
  };

  const handleSaveBalances = async (
    items: Array<Partial<AnnualLeaveBalanceRecord> & { year: number; userId: string }>,
    importSummary?: {
      fileName: string;
      totalRows: number;
      importedCount: number;
      skippedCount: number;
    }
  ) => {
    const updated = await attendanceService.saveLeaveBalances(items, importSummary);
    setBalances((prev) => {
      const map = new Map(prev.map((b) => [b.id, b]));
      updated.forEach((b) => map.set(b.id, b));
      return Array.from(map.values());
    });
  };

  const handleSaveLeaveRequest = async (payload: Partial<AttendanceLeaveRequest>) => {
    const saved = await attendanceService.saveLeaveRequest(payload);
    setLeaveRequests((prev) => {
      const idx = prev.findIndex((r) => r.id === saved.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = saved;
        return next;
      }
      return [saved, ...prev];
    });
    return saved;
  };

  const handleDeleteLeaveRequest = async (requestId: string) => {
    await attendanceService.deleteLeaveRequest(requestId);
    setLeaveRequests((prev) => prev.filter((r) => r.id !== requestId));
  };

  const handleTransitionLeaveStatus = async (
    requestId: string,
    status: 'Submitted' | 'Approved' | 'Rejected' | 'Cancelled',
    reviewNote?: string,
    overwriteConflicts = false,
    options?: { syncGoogleSheet?: boolean }
  ) => {
    const res = await attendanceService.transitionLeaveRequestStatus(
      requestId,
      status,
      reviewNote,
      overwriteConflicts
    );
    const nextLeaveRequests = leaveRequests.map((r) =>
      r.id === res.request.id ? res.request : r
    );
    setLeaveRequests(nextLeaveRequests);
    if (res.syncedCells.length > 0) {
      const syncedMap = new Map(res.syncedCells.map((c) => [c.id, c]));
      setYearRecords((prev) => [
        ...prev.filter((c) => !syncedMap.has(c.id)),
        ...res.syncedCells,
      ]);
      setMonthCells((prev) => [
        ...prev.filter((c) => !syncedMap.has(c.id)),
        ...res.syncedCells.filter((c) => c.year === year && c.month === month),
      ]);
    }

    if (status === 'Approved' && options?.syncGoogleSheet) {
      if (!googleLeaveSheetService.hasAnySyncChannelReady()) {
        await googleLeaveSheetService.fetchAppsScriptConfig().catch(() => null);
      }
      if (!googleLeaveSheetService.hasAnySyncChannelReady()) {
        onShowToast(
          'Chưa đồng bộ Google Sheet',
          'Đơn đã duyệt nội bộ, nhưng chưa cài Apps Script hoặc chưa đăng nhập Google (Drive & Sheets) để ghi lên Google Sheet.',
          'warning'
        );
      } else {
        try {
          const firstDate = res.request.dates?.[0]?.date || '';
          const match = firstDate.match(/^(\d{4})-(\d{1,2})/);
          const targetYear = match ? Number(match[1]) : res.request.year || year;
          const targetMonth = match ? Number(match[2]) : month;
          const unified = normalizeUnifiedLeaveRequests({
            hrLeaveRequests: storageService.getLeaveRequests(),
            attendanceLeaveRequests: nextLeaveRequests,
            profiles: allStaffProfiles,
          });
          const syncRes = await googleLeaveSheetService.syncLeaveScheduleToGoogleSheet({
            year: targetYear,
            month: targetMonth,
            leaveRequests: unified,
            attendanceLeaveRequests: nextLeaveRequests,
            profiles: allStaffProfiles,
          });
          onShowToast(
            syncRes.createdNew
              ? `Đã tạo "${syncRes.workbookTitle}" & sheet "Lịch đăng ký nghỉ"`
              : syncRes.createdSheetTab
                ? `Đã thêm sheet "Lịch đăng ký nghỉ" vào "${syncRes.workbookTitle}"`
                : `Đã cập nhật sheet "Lịch đăng ký nghỉ" trong "${syncRes.workbookTitle}"`,
            `Tháng ${String(syncRes.month).padStart(2, '0')}/${syncRes.year} (${syncRes.syncedStaffCount} nhân sự, ${syncRes.syncedApprovedRequestsCount} đơn năm).`,
            'success'
          );
        } catch (err: any) {
          onShowToast(
            'Duyệt thành công · Lỗi đồng bộ Google Sheet',
            err?.message || 'Không thể ghi lịch nghỉ lên Google Sheet.',
            'warning'
          );
        }
      }
    }

    return res;
  };

  const handleUpdateSettings = async (patch: Partial<AttendanceSettingsConfig>) => {
    const saved = await attendanceService.updateSettings(patch);
    setSettings(saved);
  };

  const handleSaveHolidays = async (holidays: AttendancePublicHoliday[]) => {
    const saved = await attendanceService.saveHospitalHolidays(holidays);
    setSettings(saved);
  };

  const handleSaveStaffOrder = async (
    reorderedVisibleIds: string[],
    resetToDefault = false,
    nextExcludedIds?: string[],
    options?: { scope?: 'period' | 'all' }
  ) => {
    const nextGlobalOrder = resetToDefault
      ? []
      : mergeReorderedSubsetIntoGlobalOrder(
          applyAttendanceStaffOrder(allStaffProfiles, settings.staffDisplayOrder).map(
            (s) => s.userId
          ),
          reorderedVisibleIds
        );

    const scopedIds = baseScopedStaffList.map((s) => s.userId);
    const scope = options?.scope || 'all';
    let nextGlobalExcluded = settings.excludedStaffIds || [];
    let periodOptions: { periodKey: string; periodExcludedStaffIds: string[] } | undefined;

    if (nextExcludedIds !== undefined) {
      const nextExcludedSet = new Set(nextExcludedIds);
      const scopedSet = new Set(scopedIds);
      if (scope === 'period') {
        const nextPeriodExcluded = mergeExcludedSubsetIntoGlobalExcluded(
          periodExcludedIds,
          scopedIds,
          nextExcludedIds
        );
        // If user explicitly restored someone who was globally excluded, remove them from global list so they appear right away
        nextGlobalExcluded = nextGlobalExcluded.filter(
          (id) => !(scopedSet.has(id) && !nextExcludedSet.has(id))
        );
        periodOptions = {
          periodKey,
          periodExcludedStaffIds: nextPeriodExcluded,
        };
      } else {
        nextGlobalExcluded = mergeExcludedSubsetIntoGlobalExcluded(
          nextGlobalExcluded,
          scopedIds,
          nextExcludedIds
        );
        // Also clear newly restored staff from the active month's period override so they reappear immediately
        const cleanedCurrentPeriod = periodExcludedIds.filter(
          (id) => !(scopedSet.has(id) && !nextExcludedSet.has(id))
        );
        if (cleanedCurrentPeriod.length !== periodExcludedIds.length) {
          periodOptions = {
            periodKey,
            periodExcludedStaffIds: cleanedCurrentPeriod,
          };
        }
      }
    }

    const saved = await attendanceService.saveStaffOrder(
      nextGlobalOrder,
      nextGlobalExcluded,
      periodOptions
    );
    setSettings(saved);
  };

  const handleChangePeriod = (nextYear: number, nextMonth: number) => {
    setYear(nextYear);
    setMonth(nextMonth);
  };

  return (
    <div className="space-y-4">
      {loadError && (
        <div className="rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 px-4 py-3 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void loadBootstrap(year, month)}
            className="px-3 py-1 rounded-lg bg-rose-600 text-white font-semibold cursor-pointer"
          >
            Thử lại
          </button>
        </div>
      )}

      {activeModule === 'attendance-leave-requests' ? (
        <StaffManagementView
          viewModeSection="leave-only"
          onShowToast={onShowToast}
          onLeaveDataChanged={() => void loadBootstrap(year, month)}
          hospitalHolidays={settings.publicHolidays}
        />
      ) : loading && monthCells.length === 0 && yearRecords.length === 0 ? (
        <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-12 flex items-center justify-center gap-3 text-sm text-[#718096]">
          <Loader2 className="w-5 h-5 animate-spin text-[#1976D2]" />
          <span>Đang tải dữ liệu Chấm công &amp; Phép năm T{month}/{year}...</span>
        </div>
      ) : (
        <>
          {activeModule === 'attendance-overview' && (
            <AttendanceOverviewTab
              year={year}
              month={month}
              onChangePeriod={handleChangePeriod}
              staffList={scopedStaffList}
              monthCells={monthCells}
              yearRecords={yearRecords}
              symbols={symbols}
              balances={balances}
              leaveRequests={leaveRequests}
              settings={settings}
              onNavigateSubmenu={(id) => onSelectModule(id)}
            />
          )}

          {activeModule === 'attendance-monthly' && (
            <AttendanceMonthlyGrid
              year={year}
              month={month}
              onChangePeriod={handleChangePeriod}
              staffList={scopedStaffList}
              allScopedStaffList={orderedScopedStaffList}
              excludedStaffIds={effectiveExcludedIdsForMonth}
              recordedUserIds={recordedUserIdsInMonth}
              defaultStaffOrderIds={defaultScopedStaffOrderIds}
              cells={monthCells}
              symbols={symbols}
              settings={settings}
              periodMeta={periodMeta}
              permissions={effectiveAccess.permissions}
              onSaveBatch={handleSaveBatch}
              onSaveStaffOrder={handleSaveStaffOrder}
              onUpdatePeriodMeta={handleUpdatePeriodMeta}
              onReloadMonth={() => loadBootstrap(year, month)}
              onShowToast={onShowToast}
            />
          )}

          {activeModule === 'attendance-leave-balances' && (
            <AnnualLeaveBalanceTab
              year={year}
              onChangeYear={(y) => setYear(y)}
              staffList={scopedStaffList}
              yearRecords={yearRecords}
              balances={balances}
              leaveRequests={leaveRequests}
              symbols={symbols}
              settings={settings}
              permissions={effectiveAccess.permissions}
              onSaveBalances={handleSaveBalances}
              onShowToast={onShowToast}
            />
          )}

          {activeModule === 'attendance-holidays' && (
            <HospitalHolidaysTab
              year={year}
              onChangeYear={(y) => setYear(y)}
              settings={settings}
              symbols={symbols}
              permissions={effectiveAccess.permissions}
              isSystemAdmin={effectiveAccess.isSystemAdmin}
              onSaveHolidays={handleSaveHolidays}
              onShowToast={onShowToast}
            />
          )}

          {activeModule === 'attendance-reports' && (
            <AttendanceReportsTab
              year={year}
              month={month}
              onChangePeriod={handleChangePeriod}
              staffList={scopedStaffList}
              monthCells={monthCells}
              yearRecords={yearRecords}
              symbols={symbols}
              balances={balances}
              leaveRequests={leaveRequests}
              settings={settings}
              permissions={effectiveAccess.permissions}
              onShowToast={onShowToast}
            />
          )}

          {activeModule === 'attendance-symbols' && (
            <AttendanceSymbolDictionaryTab
              year={year}
              month={month}
              symbols={symbols}
              permissions={effectiveAccess.permissions}
              onSaveSymbol={handleSaveSymbol}
              onRecalculatePeriod={handleRecalculatePeriod}
              onShowToast={onShowToast}
            />
          )}

          {activeModule === 'attendance-settings' && (
            <AttendanceSettingsTab
              year={year}
              month={month}
              settings={settings}
              periodMeta={periodMeta}
              staffList={activeStaffDirectory}
              permissions={effectiveAccess.permissions}
              isSystemAdmin={effectiveAccess.isSystemAdmin}
              onUpdateSettings={handleUpdateSettings}
              onUpdatePeriodMeta={handleUpdatePeriodMeta}
              onShowToast={onShowToast}
            />
          )}
        </>
      )}
    </div>
  );
};
