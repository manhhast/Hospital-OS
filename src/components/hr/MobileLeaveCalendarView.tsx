import React, { useMemo, useRef, useState } from 'react';
import {
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  Plus,
  Check,
  X,
  Clock,
  UserCheck,
  Building2,
  AlertTriangle,
  Filter,
  FileSpreadsheet,
  ExternalLink,
  Copy,
  Loader2,
  Link2,
  Code2,
  Pencil,
  SlidersHorizontal,
  List,
  ChevronDown,
  ChevronUp,
  Users
} from 'lucide-react';
import type { LeaveRequest, StaffProfile } from '../../types/hospital';
import type { AttendanceHolidayReasonType, AttendancePublicHoliday } from '../../types/attendance';
import type { HolidayVisualMeta } from './LeaveCalendarTab';
import { filterActiveStaffDisplayName } from '../../utils/staffStatus';
import { formatUniqueUnitLabel } from '../../utils/roomDisplay';
import type { GoogleDriveAuthState } from '../../services/googleDriveService';
import type { LeaveSheetAppsScriptConfigState } from '../../services/googleLeaveSheetService';
import { GoogleSignInButton } from '../common/GoogleSignInButton';
import { LeaveAutoSyncControl } from './LeaveAutoSyncControl';

export interface MobileDayCell {
  date: Date;
  iso: string;
  isCurrentMonth: boolean;
  isWeekend: boolean;
}

export type MobileStatusFilter = 'all' | 'Chờ duyệt' | 'Đã phê duyệt' | 'Từ chối';
export type MobileLeaveTypeFilter = 'all' | LeaveRequest['leaveType'];
export type MobileCalendarMode = 'agenda' | 'week-grid';
export type MobileAgendaScope = 'day' | 'week';

interface MobileLeaveCalendarViewProps {
  weekDays: MobileDayCell[];
  todayIso: string;
  selectedDayIso: string;
  onSelectDay: (iso: string) => void;
  onNavigateWeek: (direction: -1 | 1) => void;
  onJumpToday: () => void;
  monthTitle: string;
  weekRangeLabel: string;
  filteredRequests: LeaveRequest[];
  pendingQueue: LeaveRequest[];
  profileByUserId: Map<string, StaffProfile>;
  inactiveStaffNames: Set<string>;
  departmentOptions: string[];
  departmentFilter: string;
  onChangeDepartmentFilter: (val: string) => void;
  leaveTypeFilter: MobileLeaveTypeFilter;
  onChangeLeaveTypeFilter: (val: MobileLeaveTypeFilter) => void;
  leaveTypeOptions: LeaveRequest['leaveType'][];
  statusFilter: MobileStatusFilter;
  onChangeStatusFilter: (val: MobileStatusFilter) => void;
  statusCounts: { all: number; pending: number; approved: number; rejected: number };
  periodMetrics: {
    inPeriodCount: number;
    approvedInPeriod: number;
    pendingTotal: number;
    offToday: number;
    readyCount: number;
    totalActiveStaff: number;
    readinessPct: number;
  };
  canApproveLeave: boolean;
  canEditLeave: (leave: LeaveRequest) => boolean;
  onOpenCreateModal: (prefillDate?: string) => void;
  onOpenEditModal?: (leave: LeaveRequest) => void;
  onOpenDetailLeave: (leave: LeaveRequest) => void;
  onQuickApprove: (leave: LeaveRequest) => void;
  onRejectLeave: (id: string) => void;
  // Google Sheets sync controls (reusing existing props & flows)
  autoSyncGoogleSheet: boolean;
  autoSyncIntervalMinutes?: number;
  onToggleAutoSyncGoogleSheet: (enabled: boolean) => void;
  onChangeAutoSyncIntervalMinutes?: (minutes: number) => void;
  hasAppsScriptReady: boolean;
  hasOAuthReady: boolean;
  canConfigureAppsScript: boolean;
  googleAuthState: GoogleDriveAuthState;
  onOpenAppsScriptModal: () => void;
  onGoogleSignIn: () => Promise<void>;
  safeGoogleSheetUrl: string;
  copiedSheetLink: boolean;
  onCopySheetUrl: () => Promise<void>;
  formattedLastSyncedAt: string;
  effectiveIsSyncingGoogleSheet: boolean;
  onOpenManualSyncModal: () => void;
  // Visual helpers shared from LeaveCalendarTab
  doesLeaveCoverDate: (leave: LeaveRequest, dayIso: string) => boolean;
  toRangeIso: (leave: LeaveRequest) => { startIso: string; endIso: string } | null;
  formatDateShortVN: (raw?: string) => string;
  formatDateCompactVN: (raw?: string) => string;
  getWeekdayLabelVN: (iso: string) => string;
  getInitials: (fullName?: string) => string;
  getHolidayForIso?: (iso: string) => AttendancePublicHoliday | null;
  getHolidayVisualMeta?: (reasonType?: AttendanceHolidayReasonType) => HolidayVisualMeta;
  getLeaveVisualStyle: (leave: LeaveRequest) => {
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    textClass: string;
    dotClass: string;
    subText: string;
    avatar: string;
    isRejected: boolean;
    isPending: boolean;
    bar: string;
    durationMeta: {
      isHalfDay: boolean;
      periodShort: string;
      periodFull: string;
      badgeClass: string;
    };
  };
  appsScriptConfig?: LeaveSheetAppsScriptConfigState;
}

const WEEKDAY_SHORT = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
const WEEKDAY_LABELS = ['Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7', 'Chủ Nhật'];

const MS_PER_DAY = 86_400_000;

function getMultiDayProgress(
  startIso: string,
  endIso: string,
  currentIso: string
): { isMultiDay: boolean; dayIndex: number; spanDays: number } {
  if (startIso === endIso) {
    return { isMultiDay: false, dayIndex: 1, spanDays: 1 };
  }
  const toUtcMs = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
  };
  const sMs = toUtcMs(startIso);
  const eMs = toUtcMs(endIso);
  const cMs = toUtcMs(currentIso);
  const spanDays = Math.max(1, Math.round((eMs - sMs) / MS_PER_DAY) + 1);
  const dayIndex = Math.min(spanDays, Math.max(1, Math.round((cMs - sMs) / MS_PER_DAY) + 1));
  return { isMultiDay: spanDays > 1, dayIndex, spanDays };
}

export const MobileLeaveCalendarView: React.FC<MobileLeaveCalendarViewProps> = ({
  weekDays,
  todayIso,
  selectedDayIso,
  onSelectDay,
  onNavigateWeek,
  onJumpToday,
  monthTitle,
  weekRangeLabel,
  filteredRequests,
  pendingQueue,
  profileByUserId,
  inactiveStaffNames,
  departmentOptions,
  departmentFilter,
  onChangeDepartmentFilter,
  leaveTypeFilter,
  onChangeLeaveTypeFilter,
  leaveTypeOptions,
  statusFilter,
  onChangeStatusFilter,
  statusCounts,
  periodMetrics,
  canApproveLeave,
  canEditLeave,
  onOpenCreateModal,
  onOpenEditModal,
  onOpenDetailLeave,
  onQuickApprove,
  onRejectLeave,
  autoSyncGoogleSheet,
  autoSyncIntervalMinutes,
  onToggleAutoSyncGoogleSheet,
  onChangeAutoSyncIntervalMinutes,
  hasAppsScriptReady,
  hasOAuthReady,
  canConfigureAppsScript,
  googleAuthState,
  onOpenAppsScriptModal,
  onGoogleSignIn,
  safeGoogleSheetUrl,
  copiedSheetLink,
  onCopySheetUrl,
  formattedLastSyncedAt,
  effectiveIsSyncingGoogleSheet,
  onOpenManualSyncModal,
  doesLeaveCoverDate,
  toRangeIso,
  formatDateShortVN,
  formatDateCompactVN,
  getWeekdayLabelVN,
  getInitials,
  getHolidayForIso,
  getHolidayVisualMeta,
  getLeaveVisualStyle
}) => {
  const [mobileMode, setMobileMode] = useState<MobileCalendarMode>('agenda');
  const [agendaScope, setAgendaScope] = useState<MobileAgendaScope>('day');
  const [showFiltersPanel, setShowFiltersPanel] = useState(false);
  const [showPendingSection, setShowPendingSection] = useState(true);

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const activeFilterCount =
    (departmentFilter !== 'all' ? 1 : 0) +
    (leaveTypeFilter !== 'all' ? 1 : 0) +
    (statusFilter !== 'all' ? 1 : 0);

  // Map each day of the active week to its leave requests + pending flag
  const weekLeavesMap = useMemo(() => {
    const map = new Map<string, { items: LeaveRequest[]; hasPending: boolean }>();
    weekDays.forEach((cell) => {
      const items = filteredRequests.filter((req) => doesLeaveCoverDate(req, cell.iso));
      map.set(cell.iso, {
        items,
        hasPending: items.some((r) => r.status === 'Chờ duyệt')
      });
    });
    return map;
  }, [weekDays, filteredRequests, doesLeaveCoverDate]);

  const selectedDayLeaves = useMemo(
    () => filteredRequests.filter((req) => doesLeaveCoverDate(req, selectedDayIso)),
    [filteredRequests, selectedDayIso, doesLeaveCoverDate]
  );

  const weekUniqueCount = useMemo(() => {
    const ids = new Set<string>();
    weekDays.forEach((cell) => {
      const bucket = weekLeavesMap.get(cell.iso);
      bucket?.items.forEach((l) => ids.add(l.id));
    });
    return ids.size;
  }, [weekDays, weekLeavesMap]);

  const getRoomWarningsForLeaves = (list: LeaveRequest[]) => {
    const counts = new Map<string, number>();
    list
      .filter((r) => r.status !== 'Từ chối')
      .forEach((req) => {
        const staff = profileByUserId.get(req.userId);
        const roomName = (staff?.room || staff?.departmentSection || '').trim();
        if (!roomName) return;
        counts.set(roomName, (counts.get(roomName) || 0) + 1);
      });
    return Array.from(counts.entries())
      .filter(([, count]) => count >= 2)
      .map(([room, count]) => ({ room, count }));
  };

  const selectedDayRoomWarnings = useMemo(
    () => getRoomWarningsForLeaves(selectedDayLeaves),
    [selectedDayLeaves, profileByUserId]
  );

  const handleStripTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    touchStartRef.current = { x: t.clientX, y: t.clientY };
  };

  const handleStripTouchEnd = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      onNavigateWeek(dx < 0 ? 1 : -1);
    }
  };

  const renderAgendaCard = (leave: LeaveRequest, contextIso: string, keyPrefix: string) => {
    const st = getLeaveVisualStyle(leave);
    const dur = st.durationMeta;
    const StatusIcon = st.icon;
    const staff = profileByUserId.get(leave.userId);
    const canEdit = canEditLeave(leave);
    const activeSub = filterActiveStaffDisplayName(leave.substituteUserName, inactiveStaffNames);
    const unitLabel = formatUniqueUnitLabel([staff?.room, staff?.departmentSection]);
    const range = toRangeIso(leave);
    const multiInfo = range ? getMultiDayProgress(range.startIso, range.endIso, contextIso) : null;

    const statusBadgeClass =
      leave.status === 'Đã phê duyệt'
        ? 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-200 border-emerald-300 dark:border-emerald-700'
        : leave.status === 'Từ chối'
        ? 'bg-rose-100 dark:bg-rose-950/70 text-rose-800 dark:text-rose-200 border-rose-300 dark:border-rose-700'
        : 'bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-200 border-amber-300 dark:border-amber-700';

    return (
      <article
        key={`${keyPrefix}-${leave.id}`}
        role="button"
        tabIndex={0}
        onClick={() => onOpenDetailLeave(leave)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpenDetailLeave(leave);
          }
        }}
        className={`w-full box-border min-w-0 rounded-xl border p-3.5 space-y-2.5 text-left transition-colors cursor-pointer active:scale-[0.995] ${st.bar}`}
      >
        {/* Top Row: Avatar + Full Readable Vietnamese Name + Status Badge */}
        <div className="flex items-start gap-3 min-w-0">
          <span
            className={`w-9 h-9 rounded-full text-xs font-bold flex items-center justify-center shrink-0 mt-0.5 shadow-2xs ${st.avatar}`}
          >
            {getInitials(leave.userName)}
          </span>

          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-start justify-between gap-2 min-w-0">
              <h5
                className={`text-[15px] font-bold leading-snug text-[#1E293B] dark:text-white break-words min-w-0 flex-1 ${
                  st.isRejected ? 'line-through opacity-75' : ''
                }`}
              >
                {leave.userName}
              </h5>
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-semibold shrink-0 whitespace-nowrap ${statusBadgeClass}`}
              >
                <StatusIcon className="w-3.5 h-3.5 shrink-0" />
                <span>{st.label}</span>
              </span>
            </div>

            <p className={`text-xs leading-snug break-words ${st.subText}`}>
              {[unitLabel || null, leave.userRole || null].filter(Boolean).join(' · ') || 'Nhân viên khoa CLS'}
            </p>
          </div>
        </div>

        {/* Middle Info: Category, Dates, Duration & Multi-day Progress */}
        <div className="pl-12 space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[#1E293B] dark:text-slate-100">
              <span className={`w-2 h-2 rounded-full shrink-0 ${st.dotClass}`} />
              <span>{leave.leaveType}</span>
            </span>
            <span className="opacity-40" aria-hidden="true">·</span>
            <span className="font-semibold tabular-nums text-[#1E293B] dark:text-slate-100">
              {leave.totalDays || 1} ngày
            </span>
            {dur.isHalfDay && (
              <span className={`px-1.5 py-0.5 rounded font-bold text-[11px] ${dur.badgeClass}`}>
                {dur.periodShort}
              </span>
            )}
            {multiInfo?.isMultiDay && (
              <span className="px-1.5 py-0.5 rounded bg-white/80 dark:bg-slate-900/70 border border-slate-300/80 dark:border-slate-600 text-[11px] font-semibold text-[#155A9C] dark:text-sky-300 tabular-nums">
                Ngày {multiInfo.dayIndex}/{multiInfo.spanDays}
              </span>
            )}
          </div>

          <div className={`text-xs tabular-nums leading-snug ${st.subText}`}>
            {multiInfo?.isMultiDay ? (
              <span>
                Từ <strong>{formatDateShortVN(leave.startDate)}</strong> đến{' '}
                <strong>{formatDateShortVN(leave.endDate)}</strong>
              </span>
            ) : (
              <span>
                Ngày <strong>{formatDateShortVN(leave.startDate)}</strong>
              </span>
            )}
          </div>

          {activeSub && (
            <div className={`text-xs flex items-center gap-1.5 min-w-0 ${st.subText}`}>
              <UserCheck className="w-3.5 h-3.5 shrink-0" />
              <span className="break-words">
                Trực thay: <strong className="text-[#1E293B] dark:text-slate-100">{activeSub}</strong>
              </span>
            </div>
          )}

          {leave.reason && (
            <p className={`text-xs leading-relaxed line-clamp-2 break-words ${st.subText}`}>
              Lý do: {leave.reason}
            </p>
          )}
        </div>

        {/* Bottom Actions: Well-spaced Touch-Friendly Controls (min-h 40-44px) */}
        {(canEdit || (canApproveLeave && leave.status === 'Chờ duyệt')) && (
          <div
            className="flex flex-wrap items-center gap-2 pt-2.5 border-t border-black/10 dark:border-white/10"
            onClick={(e) => e.stopPropagation()}
          >
            {canApproveLeave && leave.status === 'Chờ duyệt' && (
              <>
                <button
                  type="button"
                  onClick={() => onQuickApprove(leave)}
                  className="flex-1 min-w-[96px] min-h-[42px] px-3 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Check className="w-4 h-4 shrink-0" />
                  <span>Duyệt</span>
                </button>
                <button
                  type="button"
                  onClick={() => onRejectLeave(leave.id)}
                  className="flex-1 min-w-[96px] min-h-[42px] px-3 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-600 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                >
                  <X className="w-4 h-4 shrink-0" />
                  <span>Từ chối</span>
                </button>
              </>
            )}

            {canEdit && (
              <button
                type="button"
                onClick={() => onOpenEditModal?.(leave)}
                aria-label={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                className="min-h-[42px] px-3.5 bg-white/90 dark:bg-slate-900/80 hover:bg-white dark:hover:bg-slate-800 text-[#155A9C] dark:text-sky-300 border border-[#1976D2]/30 dark:border-sky-700 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors ml-auto"
              >
                <Pencil className="w-3.5 h-3.5 shrink-0" />
                <span>Chỉnh sửa</span>
              </button>
            )}
          </div>
        )}
      </article>
    );
  };

  return (
    <div className="md:hidden space-y-3 min-w-0 max-w-full overflow-x-clip">
      {/* A. COMPACT MOBILE HEADER */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl p-3 space-y-2.5 shadow-2xs">
        {/* Top Row: Month/Year + Week Info + Action Icons */}
        <div className="flex items-start justify-between gap-2 min-w-0">
          <div className="min-w-0 flex-1">
            <h3 className="text-[16px] font-bold text-[#1E293B] dark:text-white leading-tight truncate">
              {monthTitle}
            </h3>
            <p className="text-xs font-medium text-[#64748B] dark:text-slate-300 tabular-nums mt-0.5 truncate">
              {weekRangeLabel}
            </p>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={effectiveIsSyncingGoogleSheet}
              onClick={onOpenManualSyncModal}
              aria-label="Cập nhật Google Sheet"
              title="Cập nhật Google Sheet"
              className="w-11 h-11 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 flex items-center justify-center disabled:opacity-60 cursor-pointer active:scale-95 transition-transform"
            >
              {effectiveIsSyncingGoogleSheet ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <FileSpreadsheet className="w-4 h-4" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setShowFiltersPanel((prev) => !prev)}
              aria-expanded={showFiltersPanel}
              aria-label="Bộ lọc và đồng bộ"
              className={`relative w-11 h-11 rounded-lg border flex items-center justify-center cursor-pointer active:scale-95 transition-colors ${
                showFiltersPanel || activeFilterCount > 0
                  ? 'bg-[#EAF4FF] dark:bg-sky-950/60 border-[#1976D2] text-[#1976D2] dark:text-sky-300'
                  : 'bg-[#F4F7FB] dark:bg-slate-800 border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-200'
              }`}
            >
              <SlidersHorizontal className="w-4 h-4" />
              {activeFilterCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-[#1976D2] text-white text-[10px] font-bold flex items-center justify-center tabular-nums">
                  {activeFilterCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => onOpenCreateModal(selectedDayIso || todayIso)}
              aria-label="Đăng ký nghỉ mới"
              title="Đăng ký nghỉ mới"
              className="w-11 h-11 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] active:bg-[#0F3D73] text-white flex items-center justify-center shadow-xs cursor-pointer active:scale-95 transition-transform"
            >
              <Plus className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Week Navigation Bar (Touch-Friendly 44px Height) */}
        <div className="grid grid-cols-[1fr_auto_1fr] gap-1.5 items-center">
          <button
            type="button"
            onClick={() => onNavigateWeek(-1)}
            className="min-h-[44px] px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 hover:bg-[#EAF4FF] dark:hover:bg-slate-700 text-xs font-semibold text-[#263445] dark:text-slate-100 flex items-center justify-center gap-1 cursor-pointer active:scale-[0.98] transition-transform"
          >
            <ChevronLeft className="w-4 h-4 shrink-0" />
            <span className="truncate">Tuần trước</span>
          </button>

          <button
            type="button"
            onClick={onJumpToday}
            className="min-h-[44px] px-3.5 rounded-lg border border-[#1976D2]/30 dark:border-sky-700 bg-[#EAF4FF] dark:bg-sky-950/60 text-xs font-bold text-[#155A9C] dark:text-sky-200 whitespace-nowrap cursor-pointer active:scale-[0.98] transition-transform"
          >
            Hôm nay
          </button>

          <button
            type="button"
            onClick={() => onNavigateWeek(1)}
            className="min-h-[44px] px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 hover:bg-[#EAF4FF] dark:hover:bg-slate-700 text-xs font-semibold text-[#263445] dark:text-slate-100 flex items-center justify-center gap-1 cursor-pointer active:scale-[0.98] transition-transform"
          >
            <span className="truncate">Tuần sau</span>
            <ChevronRight className="w-4 h-4 shrink-0" />
          </button>
        </div>

        {/* Mode Switcher: Daily Agenda (Default) vs Horizontal Weekly Calendar */}
        <div
          role="group"
          aria-label="Chế độ xem lịch nghỉ di động"
          className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700"
        >
          <button
            type="button"
            onClick={() => setMobileMode('agenda')}
            aria-pressed={mobileMode === 'agenda'}
            className={`min-h-[40px] px-2 rounded-md text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
              mobileMode === 'agenda'
                ? 'bg-white dark:bg-slate-900 text-[#1976D2] dark:text-sky-300 shadow-xs'
                : 'text-[#64748B] dark:text-slate-300'
            }`}
          >
            <List className="w-4 h-4 shrink-0" />
            <span>Lịch ngày</span>
          </button>

          <button
            type="button"
            onClick={() => setMobileMode('week-grid')}
            aria-pressed={mobileMode === 'week-grid'}
            className={`min-h-[40px] px-2 rounded-md text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
              mobileMode === 'week-grid'
                ? 'bg-white dark:bg-slate-900 text-[#1976D2] dark:text-sky-300 shadow-xs'
                : 'text-[#64748B] dark:text-slate-300'
            }`}
          >
            <CalendarRange className="w-4 h-4 shrink-0" />
            <span>Lịch tuần</span>
          </button>
        </div>

        {/* Collapsible Filters & Google Sheet Sync Drawer */}
        {showFiltersPanel && (
          <div className="pt-2.5 border-t border-[#DFE7F0] dark:border-slate-700 space-y-3">
            {/* Compact 2x2 Summary Metrics */}
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="p-2 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700">
                <div className="text-[11px] text-[#64748B] dark:text-slate-400">Trong tuần</div>
                <div className="font-bold text-[#1E293B] dark:text-white tabular-nums mt-0.5">
                  {weekUniqueCount} đơn nghỉ
                </div>
              </div>
              <button
                type="button"
                onClick={() => onChangeStatusFilter(statusFilter === 'Chờ duyệt' ? 'all' : 'Chờ duyệt')}
                className="p-2 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700 text-left cursor-pointer"
              >
                <div className="text-[11px] text-[#64748B] dark:text-slate-400">Chờ duyệt</div>
                <div
                  className={`font-bold tabular-nums mt-0.5 ${
                    periodMetrics.pendingTotal > 0
                      ? 'text-amber-700 dark:text-amber-400'
                      : 'text-[#1E293B] dark:text-white'
                  }`}
                >
                  {periodMetrics.pendingTotal} đơn
                </div>
              </button>
              <div className="p-2 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700">
                <div className="text-[11px] text-[#64748B] dark:text-slate-400">
                  Nghỉ hôm nay ({formatDateCompactVN(todayIso)})
                </div>
                <div className="font-bold text-[#1976D2] dark:text-sky-400 tabular-nums mt-0.5">
                  {periodMetrics.offToday} cán bộ
                </div>
              </div>
              <div className="p-2 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700">
                <div className="text-[11px] text-[#64748B] dark:text-slate-400">Sẵn sàng trực</div>
                <div className="font-bold text-[#1E293B] dark:text-white tabular-nums mt-0.5">
                  {periodMetrics.readyCount}/{periodMetrics.totalActiveStaff} ({periodMetrics.readinessPct}%)
                </div>
              </div>
            </div>

            {/* Department & Leave Type Filters */}
            <div className="grid grid-cols-1 gap-2">
              <label className="flex items-center gap-2 px-3 min-h-[42px] rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800/70 text-xs">
                <Building2 className="w-4 h-4 text-[#64748B] shrink-0" />
                <select
                  value={departmentFilter}
                  onChange={(e) => onChangeDepartmentFilter(e.target.value)}
                  aria-label="Lọc theo phòng hoặc bộ phận"
                  className="flex-1 min-w-0 bg-transparent outline-none font-medium text-[#1E293B] dark:text-slate-100"
                >
                  <option value="all" className="dark:bg-slate-900">Tất cả phòng / bộ phận</option>
                  {departmentOptions.map((dept) => (
                    <option key={dept} value={dept} className="dark:bg-slate-900">
                      {dept}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex items-center gap-2 px-3 min-h-[42px] rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800/70 text-xs">
                <Filter className="w-4 h-4 text-[#64748B] shrink-0" />
                <select
                  value={leaveTypeFilter}
                  onChange={(e) => onChangeLeaveTypeFilter(e.target.value as MobileLeaveTypeFilter)}
                  aria-label="Lọc theo hình thức nghỉ"
                  className="flex-1 min-w-0 bg-transparent outline-none font-medium text-[#1E293B] dark:text-slate-100"
                >
                  <option value="all" className="dark:bg-slate-900">Mọi hình thức nghỉ</option>
                  {leaveTypeOptions.map((lt) => (
                    <option key={lt} value={lt} className="dark:bg-slate-900">
                      {lt}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {/* Status Filter Chips */}
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  { key: 'all', label: 'Tất cả', count: statusCounts.all },
                  { key: 'Chờ duyệt', label: 'Chờ duyệt', count: statusCounts.pending },
                  { key: 'Đã phê duyệt', label: 'Đã duyệt', count: statusCounts.approved },
                  { key: 'Từ chối', label: 'Từ chối', count: statusCounts.rejected }
                ] as Array<{ key: MobileStatusFilter; label: string; count: number }>
              ).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => onChangeStatusFilter(item.key)}
                  aria-pressed={statusFilter === item.key}
                  className={`min-h-[40px] px-2.5 rounded-lg border text-xs font-semibold tabular-nums cursor-pointer transition-colors ${
                    statusFilter === item.key
                      ? 'bg-[#1976D2] border-[#1976D2] text-white'
                      : 'bg-white dark:bg-slate-800 border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-200'
                  }`}
                >
                  {item.label} ({item.count})
                </button>
              ))}
            </div>

            {activeFilterCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  onChangeDepartmentFilter('all');
                  onChangeLeaveTypeFilter('all');
                  onChangeStatusFilter('all');
                }}
                className="w-full min-h-[38px] rounded-lg border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-semibold cursor-pointer"
              >
                Đặt lại tất cả bộ lọc
              </button>
            )}

            {/* Google Sheet Sync Controls (Reusing existing handlers) */}
            <div className="pt-2.5 border-t border-[#DFE7F0] dark:border-slate-700 space-y-2 text-xs">
              <LeaveAutoSyncControl
                enabled={autoSyncGoogleSheet}
                intervalMinutes={autoSyncIntervalMinutes}
                onToggleEnabled={onToggleAutoSyncGoogleSheet}
                onChangeIntervalMinutes={(mins) => onChangeAutoSyncIntervalMinutes?.(mins)}
              />

              <div className="flex flex-wrap items-center gap-2">
                {hasAppsScriptReady ? (
                  <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                    Apps Script: Sẵn sàng
                  </span>
                ) : hasOAuthReady ? (
                  <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 truncate max-w-full">
                    Google: {googleAuthState.userEmail}
                  </span>
                ) : (
                  <GoogleSignInButton
                    compact
                    onClick={() => void onGoogleSignIn()}
                    loading={googleAuthState.isSigningIn}
                    label="Đăng nhập Google"
                  />
                )}

                {canConfigureAppsScript && (
                  <button
                    type="button"
                    onClick={onOpenAppsScriptModal}
                    className="inline-flex items-center gap-1 min-h-[36px] px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-[#263445] dark:text-slate-200 cursor-pointer"
                  >
                    <Code2 className="w-3.5 h-3.5 text-[#1976D2]" />
                    <span>Apps Script</span>
                  </button>
                )}

                {safeGoogleSheetUrl && (
                  <>
                    <a
                      href={safeGoogleSheetUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 min-h-[36px] px-2.5 rounded-lg border border-[#1976D2]/30 bg-[#EAF4FF] dark:bg-sky-950/50 text-xs font-semibold text-[#155A9C] dark:text-sky-300"
                    >
                      <Link2 className="w-3.5 h-3.5" />
                      <span>Mở Sheet</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                    <button
                      type="button"
                      onClick={() => void onCopySheetUrl()}
                      className="inline-flex items-center gap-1 min-h-[36px] px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-[#263445] dark:text-slate-200 cursor-pointer"
                    >
                      {copiedSheetLink ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copiedSheetLink ? 'Đã chép' : 'Chép link'}</span>
                    </button>
                  </>
                )}
              </div>

              {formattedLastSyncedAt && (
                <div className="text-[11px] text-[#64748B] dark:text-slate-400 tabular-nums">
                  Đồng bộ gần nhất: {formattedLastSyncedAt}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* B. HORIZONTAL 7-DAY DATE SELECTOR (Swipe Left/Right to Change Week) */}
      <div
        className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl p-1.5 shadow-2xs select-none"
        onTouchStart={handleStripTouchStart}
        onTouchEnd={handleStripTouchEnd}
      >
        <div className="grid grid-cols-7 gap-1">
          {weekDays.map((cell, idx) => {
            const isToday = cell.iso === todayIso;
            const isSelected = cell.iso === selectedDayIso;
            const bucket = weekLeavesMap.get(cell.iso);
            const count = bucket?.items.length || 0;
            const hasPending = Boolean(bucket?.hasPending);
            const dayHoliday = getHolidayForIso?.(cell.iso) ?? null;
            const holMeta = dayHoliday && getHolidayVisualMeta ? getHolidayVisualMeta(dayHoliday.reasonType) : null;

            return (
              <button
                key={`mstrip-${cell.iso}`}
                type="button"
                onClick={() => {
                  onSelectDay(cell.iso);
                  if (mobileMode === 'agenda') setAgendaScope('day');
                }}
                aria-pressed={isSelected}
                aria-label={`${WEEKDAY_LABELS[idx]} ngày ${formatDateShortVN(cell.iso)}${dayHoliday ? `, nghỉ toàn viện: ${dayHoliday.name}` : ''}, ${count} đơn nghỉ`}
                title={dayHoliday ? `Nghỉ toàn viện: ${dayHoliday.name}` : undefined}
                className={`min-w-0 min-h-[64px] py-1.5 px-0.5 rounded-lg flex flex-col items-center justify-between transition-colors cursor-pointer ${
                  isSelected
                    ? `bg-[#1976D2] text-white shadow-xs ring-2 ring-[#1976D2]/25`
                    : dayHoliday && holMeta
                    ? `${holMeta.headerBg} ${holMeta.dayText} border border-t-2 ${holMeta.headerTopBorder} ${holMeta.headerBottomBorder}`
                    : isToday
                    ? 'bg-[#EAF4FF] dark:bg-sky-950/70 text-[#155A9C] dark:text-sky-200 border border-[#1976D2]/60 dark:border-sky-500'
                    : cell.isWeekend
                    ? 'bg-[#F5F8FC] dark:bg-slate-800/60 text-[#475569] dark:text-slate-300'
                    : 'bg-transparent text-[#263445] dark:text-slate-200 hover:bg-[#F4F7FB] dark:hover:bg-slate-800'
                }`}
              >
                <span
                  className={`text-[11px] font-semibold leading-none ${
                    isSelected ? 'text-blue-100' : 'opacity-80'
                  }`}
                >
                  {WEEKDAY_SHORT[idx]}
                </span>

                <span className="text-[15px] font-extrabold leading-none tabular-nums">
                  {cell.date.getDate()}
                </span>

                <div className="h-[16px] flex items-center justify-center gap-0.5">
                  {dayHoliday && holMeta && (
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        isSelected ? 'bg-rose-200' : holMeta.dotBg
                      }`}
                    />
                  )}
                  {count > 0 ? (
                    <span
                      className={`min-w-[18px] h-[16px] px-1 rounded-full text-[10px] font-bold flex items-center justify-center tabular-nums ${
                        isSelected
                          ? 'bg-white text-[#1976D2]'
                          : hasPending
                          ? 'bg-amber-500 text-white'
                          : 'bg-[#1976D2]/15 dark:bg-sky-800 text-[#155A9C] dark:text-sky-100'
                      }`}
                    >
                      {count}
                    </span>
                  ) : (
                    !dayHoliday && (
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          isToday && !isSelected ? 'bg-[#1976D2]' : 'bg-transparent'
                        }`}
                      />
                    )
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* C1. MODE 1: DAILY AGENDA VIEW (DEFAULT ON MOBILE) */}
      {mobileMode === 'agenda' && (
        <div className="space-y-3 min-w-0">
          {/* Sub-switch: Focused Selected Day vs Full 7-Day Grouped Agenda */}
          <div className="flex items-center justify-between gap-2 px-0.5">
            <div className="inline-flex p-0.5 rounded-lg bg-[#EAF2FA] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700">
              <button
                type="button"
                onClick={() => setAgendaScope('day')}
                aria-pressed={agendaScope === 'day'}
                className={`min-h-[36px] px-3 rounded-md text-xs font-semibold cursor-pointer transition-colors ${
                  agendaScope === 'day'
                    ? 'bg-white dark:bg-slate-900 text-[#155A9C] dark:text-sky-300 shadow-2xs'
                    : 'text-[#475569] dark:text-slate-300'
                }`}
              >
                Ngày chọn ({selectedDayLeaves.length})
              </button>
              <button
                type="button"
                onClick={() => setAgendaScope('week')}
                aria-pressed={agendaScope === 'week'}
                className={`min-h-[36px] px-3 rounded-md text-xs font-semibold cursor-pointer transition-colors ${
                  agendaScope === 'week'
                    ? 'bg-white dark:bg-slate-900 text-[#155A9C] dark:text-sky-300 shadow-2xs'
                    : 'text-[#475569] dark:text-slate-300'
                }`}
              >
                Cả tuần ({weekUniqueCount})
              </button>
            </div>

            {agendaScope === 'day' && (
              <span className="text-xs font-semibold text-[#475569] dark:text-slate-300 tabular-nums truncate">
                {formatDateCompactVN(selectedDayIso)}
              </span>
            )}
          </div>

          {agendaScope === 'day' ? (
            <section className="bg-white dark:bg-[#162033] border border-[#CBD5E1] dark:border-slate-700 rounded-xl overflow-hidden shadow-2xs">
              <div className="px-3.5 py-3 bg-[#EAF2FA] dark:bg-slate-800 border-b border-[#DFE7F0] dark:border-slate-700 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11px] font-bold uppercase tracking-wide text-[#475569] dark:text-slate-300">
                    {getWeekdayLabelVN(selectedDayIso)}
                    {selectedDayIso === todayIso ? ' · Hôm nay' : ''}
                  </div>
                  <h4 className="text-[15px] font-bold text-[#155A9C] dark:text-white tabular-nums">
                    {formatDateShortVN(selectedDayIso)}
                  </h4>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenCreateModal(selectedDayIso)}
                  className="min-h-[40px] px-3 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Đăng ký</span>
                </button>
              </div>

              {(() => {
                const selHol = getHolidayForIso?.(selectedDayIso) ?? null;
                if (!selHol || !getHolidayVisualMeta) return null;
                const holMeta = getHolidayVisualMeta(selHol.reasonType);
                const HolIcon = holMeta.icon;
                return (
                  <div className={`mx-3 mt-3 p-3 rounded-lg text-xs flex items-start gap-2 ${holMeta.bannerBg}`}>
                    <HolIcon className="w-4 h-4 shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5 leading-snug">
                      <div className="font-bold">{selHol.name}</div>
                      <div className="text-[11px] opacity-85">
                        {holMeta.label}
                        {selHol.symbolCode ? ` · Ký hiệu: ${selHol.symbolCode}` : ''}
                      </div>
                      {selHol.note && <div className="text-[11px] opacity-85 break-words">{selHol.note}</div>}
                    </div>
                  </div>
                );
              })()}

              {selectedDayRoomWarnings.length > 0 && (
                <div className="mx-3 mt-3 p-3 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="min-w-0 space-y-0.5 leading-snug">
                    <div className="font-bold">Lưu ý quân số phòng chuyên môn</div>
                    <div className="break-words">
                      {selectedDayRoomWarnings.map((w) => `${w.room} (${w.count} người nghỉ)`).join(', ')}
                    </div>
                  </div>
                </div>
              )}

              <div className="p-3 space-y-2.5">
                {selectedDayLeaves.length === 0 ? (
                  <div className="py-8 px-4 rounded-xl border border-dashed border-[#CBD5E1] dark:border-slate-700 text-center space-y-3">
                    <div className="w-10 h-10 rounded-full bg-[#EAF4FF] dark:bg-sky-950/60 text-[#1976D2] dark:text-sky-300 flex items-center justify-center mx-auto">
                      <Users className="w-5 h-5" />
                    </div>
                    <div className="space-y-1">
                      <p className="text-sm font-semibold text-[#1E293B] dark:text-slate-100">
                        Không có nhân sự nghỉ ngày {formatDateCompactVN(selectedDayIso)}
                      </p>
                      <p className="text-xs text-[#64748B] dark:text-slate-400">
                        Toàn khoa đủ quân số trực theo kế hoạch.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenCreateModal(selectedDayIso)}
                      className="min-h-[42px] px-4 rounded-lg bg-[#EAF4FF] dark:bg-sky-950/60 text-[#155A9C] dark:text-sky-300 border border-[#1976D2]/30 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Plus className="w-4 h-4" />
                      <span>Tạo đăng ký nghỉ ngày này</span>
                    </button>
                  </div>
                ) : (
                  selectedDayLeaves.map((leave) =>
                    renderAgendaCard(leave, selectedDayIso, `mday-${selectedDayIso}`)
                  )
                )}
              </div>
            </section>
          ) : (
            /* Full Week Grouped Vertically by Date (MONDAY - 21/12/2026 ...) */
            <div className="space-y-3">
              {weekDays.map((cell, idx) => {
                const items = weekLeavesMap.get(cell.iso)?.items || [];
                const isToday = cell.iso === todayIso;
                const isSelected = cell.iso === selectedDayIso;
                const roomWarnings = getRoomWarningsForLeaves(items);
                const dayHoliday = getHolidayForIso?.(cell.iso) ?? null;
                const holMeta = dayHoliday && getHolidayVisualMeta ? getHolidayVisualMeta(dayHoliday.reasonType) : null;
                const HolIcon = holMeta?.icon;

                return (
                  <section
                    key={`mgrp-${cell.iso}`}
                    className={`bg-white dark:bg-[#162033] border rounded-xl overflow-hidden shadow-2xs ${
                      isSelected
                        ? 'border-[#1976D2] ring-1 ring-[#1976D2]/30'
                        : 'border-[#CBD5E1] dark:border-slate-700'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectDay(cell.iso)}
                      className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left border-b border-[#DFE7F0] dark:border-slate-700 cursor-pointer ${
                        dayHoliday && holMeta
                          ? `${holMeta.headerBg} ${holMeta.headerBottomBorder}`
                          : isSelected
                          ? 'bg-[#EAF4FF] dark:bg-sky-950/70'
                          : isToday
                          ? 'bg-sky-50 dark:bg-sky-950/40'
                          : cell.isWeekend
                          ? 'bg-[#F5F8FC] dark:bg-slate-800/70'
                          : 'bg-[#F8FAFC] dark:bg-slate-800/40'
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                        <span
                          className={`text-xs font-extrabold uppercase tracking-wide ${
                            dayHoliday && holMeta
                              ? holMeta.dayText
                              : isSelected || isToday
                              ? 'text-[#155A9C] dark:text-sky-300'
                              : 'text-[#263445] dark:text-slate-100'
                          }`}
                        >
                          {WEEKDAY_LABELS[idx]} – {formatDateShortVN(cell.iso)}
                        </span>
                        {isToday && (
                          <span className="px-1.5 py-0.5 rounded bg-[#1976D2] text-white text-[10px] font-bold">
                            Hôm nay
                          </span>
                        )}
                        {dayHoliday && holMeta && HolIcon && (
                          <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold ${holMeta.pillBg}`}>
                            <HolIcon className="w-3 h-3 shrink-0" />
                            <span>{dayHoliday.name}</span>
                          </span>
                        )}
                      </div>
                      <span
                        className={`text-xs font-bold tabular-nums shrink-0 ${
                          items.length > 0 ? 'text-[#155A9C] dark:text-sky-300' : 'text-[#64748B] dark:text-slate-400'
                        }`}
                      >
                        {items.length} lượt
                      </span>
                    </button>

                    {roomWarnings.length > 0 && (
                      <div className="mx-3 mt-2.5 p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 flex items-center gap-2">
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                        <span className="break-words">
                          Lưu ý quân số: {roomWarnings.map((w) => `${w.room} (${w.count})`).join(', ')}
                        </span>
                      </div>
                    )}

                    <div className="p-3 space-y-2.5">
                      {items.length === 0 ? (
                        <div className="flex items-center justify-between gap-2 py-1 text-xs text-[#64748B] dark:text-slate-400">
                          <span>Không có đăng ký nghỉ</span>
                          <button
                            type="button"
                            onClick={() => onOpenCreateModal(cell.iso)}
                            className="min-h-[36px] px-2.5 rounded-lg text-[#1976D2] dark:text-sky-400 font-semibold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Đăng ký</span>
                          </button>
                        </div>
                      ) : (
                        items.map((leave) => renderAgendaCard(leave, cell.iso, `mgrp-item-${cell.iso}`))
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* C2. MODE 2: HORIZONTAL-SCROLL 7-COLUMN WEEKLY CALENDAR VIEW */}
      {mobileMode === 'week-grid' && (
        <div className="space-y-2 min-w-0">
          <div className="px-1 flex items-center justify-between text-[11px] text-[#64748B] dark:text-slate-400">
            <span>Vuốt ngang để xem đầy đủ 7 ngày trong tuần</span>
            <span className="font-semibold text-[#155A9C] dark:text-sky-400 tabular-nums">
              {weekUniqueCount} đơn
            </span>
          </div>

          <div className="border border-[#CBD5E1] dark:border-slate-700 rounded-xl bg-white dark:bg-[#162033] overflow-x-auto overscroll-x-contain touch-pan-x snap-x snap-mandatory shadow-2xs">
            <div className="grid grid-cols-7 min-w-[1260px] divide-x divide-[#DFE7F0] dark:divide-slate-700">
              {weekDays.map((cell, idx) => {
                const items = weekLeavesMap.get(cell.iso)?.items || [];
                const isToday = cell.iso === todayIso;
                const isSelected = cell.iso === selectedDayIso;
                const isSaturday = idx === 5;
                const isSunday = idx === 6;
                const dayHoliday = getHolidayForIso?.(cell.iso) ?? null;
                const holMeta = dayHoliday && getHolidayVisualMeta ? getHolidayVisualMeta(dayHoliday.reasonType) : null;
                const HolIcon = holMeta?.icon;

                return (
                  <div
                    key={`mwg-${cell.iso}`}
                    onClick={() => onSelectDay(cell.iso)}
                    className={`min-w-[180px] snap-start flex flex-col min-h-[300px] ${
                      dayHoliday && holMeta
                        ? `${holMeta.cellBg} ${isSelected ? 'ring-2 ring-inset ring-[#1976D2]' : ''}`
                        : isSelected
                        ? 'bg-[#E6F2FE]/80 dark:bg-sky-950/35'
                        : isToday
                        ? 'bg-[#F0F7FF] dark:bg-sky-950/25'
                        : isSunday
                        ? 'bg-[#E8F1FA] dark:bg-sky-950/30'
                        : isSaturday
                        ? 'bg-[#EFF6FC] dark:bg-slate-800/50'
                        : 'bg-white dark:bg-[#162033]'
                    }`}
                  >
                    {/* Column Header */}
                    <div
                      className={`px-3 py-2.5 border-b border-t-[3px] flex items-center justify-between gap-2 ${
                        isToday && isSelected
                          ? `bg-[#155A9C] text-white ${dayHoliday && holMeta ? holMeta.headerTopBorder : 'border-t-transparent'} border-b-[#0F4680]`
                          : isToday
                          ? `bg-[#1976D2] text-white ${dayHoliday && holMeta ? holMeta.headerTopBorder : 'border-t-transparent'} border-b-[#155A9C]`
                          : dayHoliday && holMeta
                          ? `${holMeta.headerBg} ${holMeta.headerTopBorder} ${holMeta.headerBottomBorder}`
                          : isSelected
                          ? 'bg-[#CBE4FF] dark:bg-sky-900/75 border-t-transparent border-b-[#90C2F7]'
                          : isSunday
                          ? 'bg-[#D6E7F7] dark:bg-sky-900/50 border-t-[#1976D2] border-b-[#DFE7F0] dark:border-b-slate-700'
                          : isSaturday
                          ? 'bg-[#E2EEF9] dark:bg-slate-700/70 border-t-[#64B5F6] border-b-[#DFE7F0] dark:border-b-slate-700'
                          : 'bg-[#EAF3FC] dark:bg-slate-800/80 border-t-transparent border-b-[#DFE7F0] dark:border-b-slate-700'
                      }`}
                    >
                      <div className="min-w-0">
                        <div
                          className={`text-xs font-bold truncate ${
                            isToday
                              ? 'text-white'
                              : dayHoliday && holMeta
                              ? holMeta.dayText
                              : isSelected
                              ? 'text-[#155A9C] dark:text-sky-200'
                              : isSunday
                              ? 'text-[#0F4680] dark:text-sky-200'
                              : isSaturday
                              ? 'text-[#155A9C] dark:text-sky-300'
                              : 'text-[#263445] dark:text-slate-100'
                          }`}
                        >
                          {WEEKDAY_LABELS[idx]}
                        </div>
                        <div
                          className={`text-[11px] font-medium tabular-nums whitespace-nowrap ${
                            isToday
                              ? 'text-white/95'
                              : dayHoliday && holMeta
                              ? `${holMeta.dayText} opacity-85`
                              : 'text-[#475569] dark:text-slate-300'
                          }`}
                        >
                          {formatDateCompactVN(cell.iso)}
                          {isToday ? ' · Hôm nay' : ''}
                        </div>
                      </div>
                      <span
                        className={`min-w-[22px] h-[22px] px-1.5 rounded-full text-[11px] font-bold flex items-center justify-center tabular-nums shrink-0 ${
                          isToday
                            ? 'bg-white/25 text-white'
                            : isSelected
                            ? 'bg-[#1976D2] text-white'
                            : 'bg-white/85 dark:bg-slate-900/70 text-[#155A9C] dark:text-sky-200'
                        }`}
                      >
                        {items.length}
                      </span>
                    </div>

                    {/* Cards inside 180px-wide column */}
                    <div className="flex-1 p-2 space-y-2">
                      {dayHoliday && holMeta && HolIcon && (
                        <div className={`px-2 py-1.5 rounded-lg text-[11px] space-y-0.5 ${holMeta.bannerBg}`}>
                          <div className="flex items-start gap-1.5 font-bold leading-snug">
                            <HolIcon className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span className="break-normal [overflow-wrap:break-word]">{dayHoliday.name}</span>
                          </div>
                          {dayHoliday.note && (
                            <div className="text-[10px] opacity-80 leading-snug">{dayHoliday.note}</div>
                          )}
                        </div>
                      )}
                      {items.length === 0 ? (
                        <div className="h-32 flex items-center justify-center text-center px-2">
                          <span className="text-xs text-[#64748B] dark:text-slate-400">
                            {dayHoliday ? 'Ngày nghỉ toàn viện' : 'Đủ quân số trực'}
                          </span>
                        </div>
                      ) : (
                        items.map((leave) => {
                          const st = getLeaveVisualStyle(leave);
                          const dur = st.durationMeta;
                          const StatusIcon = st.icon;
                          const staff = profileByUserId.get(leave.userId);
                          const canEdit = canEditLeave(leave);
                          const range = toRangeIso(leave);
                          const multiInfo = range
                            ? getMultiDayProgress(range.startIso, range.endIso, cell.iso)
                            : null;
                          const deptLabel =
                            staff?.room || staff?.departmentSection || leave.userRole;

                          return (
                            <div
                              key={`mwg-card-${cell.iso}-${leave.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenDetailLeave(leave);
                              }}
                              className={`p-2.5 rounded-lg border space-y-1.5 cursor-pointer box-border min-w-0 ${st.bar}`}
                            >
                              {/* Row 1: Avatar + Status + Edit Button */}
                              <div className="flex items-center justify-between gap-1.5 min-w-0">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span
                                    className={`w-6 h-6 rounded-full text-[10px] font-bold flex items-center justify-center shrink-0 ${st.avatar}`}
                                  >
                                    {getInitials(leave.userName)}
                                  </span>
                                  <span
                                    className={`inline-flex items-center gap-1 text-[10.5px] font-semibold min-w-0 whitespace-nowrap ${st.textClass}`}
                                  >
                                    <StatusIcon className="w-3.5 h-3.5 shrink-0" />
                                    <span className="truncate">{st.label}</span>
                                  </span>
                                </div>

                                {canEdit && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenEditModal?.(leave);
                                    }}
                                    aria-label={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                                    className="min-w-[30px] min-h-[30px] rounded-md bg-white/80 dark:bg-slate-900/70 hover:bg-white dark:hover:bg-slate-800 border border-black/10 dark:border-white/15 flex items-center justify-center text-[#155A9C] dark:text-sky-300 cursor-pointer shrink-0"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>

                              {/* Row 2: Full-width horizontal employee name */}
                              <div className="space-y-0.5 min-w-0">
                                <div
                                  className={`text-[13px] font-bold leading-snug text-[#1E293B] dark:text-white break-normal [overflow-wrap:break-word] ${
                                    st.isRejected ? 'line-through opacity-75' : ''
                                  }`}
                                >
                                  {leave.userName}
                                </div>
                                {deptLabel && (
                                  <div className={`text-[11px] leading-tight break-normal [overflow-wrap:break-word] ${st.subText}`}>
                                    {deptLabel}
                                  </div>
                                )}
                              </div>

                              {/* Row 3: Leave type & duration */}
                              <div className="flex flex-wrap items-center gap-1 text-[11px] pt-1 border-t border-black/5 dark:border-white/10">
                                <span className="font-semibold">{leave.leaveType}</span>
                                <span className="tabular-nums opacity-80">({leave.totalDays || 1}N)</span>
                                {dur.isHalfDay && (
                                  <span className={`px-1 py-0 rounded font-bold text-[10px] ${dur.badgeClass}`}>
                                    {dur.periodShort}
                                  </span>
                                )}
                              </div>

                              {multiInfo?.isMultiDay && (
                                <div className={`text-[10px] font-semibold tabular-nums ${st.subText}`}>
                                  {formatDateCompactVN(leave.startDate)} → {formatDateCompactVN(leave.endDate)} · N{multiInfo.dayIndex}/{multiInfo.spanDays}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>

                    {/* Quick Add Footer */}
                    <div className="p-2 border-t border-[#DFE7F0] dark:border-slate-700">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenCreateModal(cell.iso);
                        }}
                        className="w-full min-h-[40px] rounded-lg text-xs font-semibold text-[#475569] dark:text-slate-300 hover:bg-[#EAF4FF] dark:hover:bg-sky-950/40 hover:text-[#1976D2] flex items-center justify-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Đăng ký</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* PENDING APPROVAL QUEUE (Mobile-Friendly Collapsible Section) */}
      {pendingQueue.length > 0 && (
        <section className="bg-amber-50/60 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/70 rounded-xl overflow-hidden">
          <button
            type="button"
            onClick={() => setShowPendingSection((v) => !v)}
            className="w-full px-3.5 py-3 flex items-center justify-between gap-2 text-left cursor-pointer"
          >
            <div className="flex items-center gap-2 text-xs font-bold text-amber-900 dark:text-amber-200">
              <Clock className="w-4 h-4 text-amber-600 shrink-0" />
              <span>Hàng chờ phê duyệt ({pendingQueue.length})</span>
            </div>
            {showPendingSection ? (
              <ChevronUp className="w-4 h-4 text-amber-700 shrink-0" />
            ) : (
              <ChevronDown className="w-4 h-4 text-amber-700 shrink-0" />
            )}
          </button>

          {showPendingSection && (
            <div className="px-3 pb-3 space-y-2.5">
              {pendingQueue.map((leave) => {
                const range = toRangeIso(leave);
                return renderAgendaCard(leave, range?.startIso || selectedDayIso, 'mpq');
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
};
