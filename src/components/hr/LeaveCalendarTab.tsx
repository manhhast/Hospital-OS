import React, { useEffect, useMemo, useState } from 'react';
import {
  Calendar as CalendarIcon,
  CalendarDays,
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  Plus,
  Check,
  X,
  Clock,
  CheckCircle2,
  XCircle,
  UserCheck,
  Trash2,
  User,
  Users,
  Building2,
  AlertTriangle,
  Filter,
  FileSpreadsheet,
  ExternalLink,
  Copy,
  RefreshCw,
  Loader2,
  Link2,
  Code2,
  Pencil,
  Sparkles,
  ZapOff,
  Wrench,
  CloudRain,
  Info,
  CalendarOff
} from 'lucide-react';
import { LeaveRequest, StaffProfile } from '../../types/hospital';
import type { AttendanceHolidayReasonType, AttendancePublicHoliday } from '../../types/attendance';
import { formatHolidayDateRangeLabel, matchPublicHoliday } from '../../utils/attendanceEngine';
import { removeVietnameseTones } from '../../services/searchService';
import { filterActiveStaffDisplayName, filterActiveStaffProfiles, getInactiveStaffMatchers } from '../../utils/staffStatus';
import { formatUniqueUnitLabel } from '../../utils/roomDisplay';
import type { GoogleDriveAuthState } from '../../services/googleDriveService';
import {
  googleLeaveSheetService,
  type LeaveSheetAppsScriptConfigState,
} from '../../services/googleLeaveSheetService';
import { GoogleSignInButton } from '../common/GoogleSignInButton';
import { LeaveSheetAppsScriptModal } from './LeaveSheetAppsScriptModal';
import { LeaveAutoSyncControl } from './LeaveAutoSyncControl';
import { sanitizeExternalUrl } from '../../utils/safeUrl';
import { DEFAULT_SHARED_REPORT_SPREADSHEET_URL } from '../../utils/leaveGoogleSheetFormatter';
import { MobileLeaveCalendarView } from './MobileLeaveCalendarView';

interface LeaveCalendarTabProps {
  leaveRequests: LeaveRequest[];
  profiles: StaffProfile[];
  hospitalHolidays?: AttendancePublicHoliday[];
  searchTerm: string;
  isAdmin: boolean;
  canApproveLeave: boolean;
  currentUserId: string;
  onOpenCreateModal: (prefillDate?: string) => void;
  onOpenEditModal?: (leave: LeaveRequest) => void;
  onApproveLeave: (
    id: string,
    status: 'Đã phê duyệt' | 'Từ chối',
    options?: { syncGoogleSheet?: boolean }
  ) => Promise<void> | void;
  onDeleteLeave: (
    id: string,
    options?: { syncGoogleSheet?: boolean }
  ) => Promise<void> | void;
  autoSyncGoogleSheet: boolean;
  autoSyncIntervalMinutes?: number;
  onToggleAutoSyncGoogleSheet: (enabled: boolean) => void;
  onChangeAutoSyncIntervalMinutes?: (minutes: number) => void;
  googleSheetUrl?: string;
  googleSheetLastSyncedAt?: string;
  isSyncingGoogleSheet?: boolean;
  googleAuthState: GoogleDriveAuthState;
  appsScriptConfig?: LeaveSheetAppsScriptConfigState;
  onSaveAppsScriptUrl?: (url: string) => Promise<void>;
  onGoogleSignIn: () => Promise<void>;
  onSyncGoogleSheetNow: (year: number, month: number) => Promise<void>;
}

type CalendarViewMode = 'month' | 'week' | 'roster';
type StatusFilter = 'all' | 'Chờ duyệt' | 'Đã phê duyệt' | 'Từ chối';
type LeaveTypeFilter = 'all' | LeaveRequest['leaveType'];

interface DayCell {
  date: Date;
  iso: string;
  isCurrentMonth: boolean;
  isWeekend: boolean;
}

interface WeekSpanSegment {
  leave: LeaveRequest;
  startCol: number;
  endCol: number;
  spanCols: number;
  continuesLeft: boolean;
  continuesRight: boolean;
}

const WEEKDAY_LABELS = ['Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy', 'Chủ Nhật'];
const WEEKDAY_SHORT = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
const LEAVE_TYPE_OPTIONS: LeaveRequest['leaveType'][] = [
  'Phép năm',
  'Nghỉ ốm',
  'Nghỉ thai sản',
  'Học tập',
  'Nghỉ không lương'
];

export interface HolidayVisualMeta {
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
  cellBg: string;
  cellBgMuted: string;
  headerBg: string;
  headerTopBorder: string;
  headerBottomBorder: string;
  dayText: string;
  pillBg: string;
  bannerBg: string;
  dotBg: string;
  rosterHeaderBg: string;
  rosterCellBg: string;
}

const getHolidayVisualMeta = (reasonType?: AttendanceHolidayReasonType): HolidayVisualMeta => {
  switch (reasonType) {
    case 'power_outage':
      return {
        label: 'Mất điện / sự cố điện nước',
        shortLabel: 'Mất điện',
        icon: ZapOff,
        cellBg: 'bg-amber-50/90 dark:bg-amber-950/35 hover:bg-amber-100/80 dark:hover:bg-amber-900/45',
        cellBgMuted: 'bg-amber-50/75 dark:bg-amber-950/30 hover:bg-amber-100/70 dark:hover:bg-amber-900/40',
        headerBg: 'bg-amber-100/95 dark:bg-amber-900/60',
        headerTopBorder: 'border-t-amber-500',
        headerBottomBorder: 'border-b-amber-300/90 dark:border-b-amber-700/80',
        dayText: 'text-amber-900 dark:text-amber-200',
        pillBg: 'bg-amber-100 dark:bg-amber-900/70 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-100',
        bannerBg: 'bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-100',
        dotBg: 'bg-amber-500',
        rosterHeaderBg: 'bg-amber-100 dark:bg-amber-900/65 text-amber-900 dark:text-amber-100',
        rosterCellBg: 'bg-amber-50/90 dark:bg-amber-950/30',
      };
    case 'maintenance':
      return {
        label: 'Bảo trì / kiểm định / khử khuẩn',
        shortLabel: 'Bảo trì',
        icon: Wrench,
        cellBg: 'bg-orange-50/90 dark:bg-orange-950/35 hover:bg-orange-100/80 dark:hover:bg-orange-900/45',
        cellBgMuted: 'bg-orange-50/75 dark:bg-orange-950/30 hover:bg-orange-100/70 dark:hover:bg-orange-900/40',
        headerBg: 'bg-orange-100/95 dark:bg-orange-900/60',
        headerTopBorder: 'border-t-orange-500',
        headerBottomBorder: 'border-b-orange-300/90 dark:border-b-orange-700/80',
        dayText: 'text-orange-900 dark:text-orange-200',
        pillBg: 'bg-orange-100 dark:bg-orange-900/70 border border-orange-300 dark:border-orange-700 text-orange-900 dark:text-orange-100',
        bannerBg: 'bg-orange-50 dark:bg-orange-950/50 border border-orange-300 dark:border-orange-700 text-orange-900 dark:text-orange-100',
        dotBg: 'bg-orange-500',
        rosterHeaderBg: 'bg-orange-100 dark:bg-orange-900/65 text-orange-900 dark:text-orange-100',
        rosterCellBg: 'bg-orange-50/90 dark:bg-orange-950/30',
      };
    case 'weather':
      return {
        label: 'Thời tiết / thiên tai',
        shortLabel: 'Thời tiết',
        icon: CloudRain,
        cellBg: 'bg-violet-50/90 dark:bg-violet-950/35 hover:bg-violet-100/80 dark:hover:bg-violet-900/45',
        cellBgMuted: 'bg-violet-50/75 dark:bg-violet-950/30 hover:bg-violet-100/70 dark:hover:bg-violet-900/40',
        headerBg: 'bg-violet-100/95 dark:bg-violet-900/60',
        headerTopBorder: 'border-t-violet-500',
        headerBottomBorder: 'border-b-violet-300/90 dark:border-b-violet-700/80',
        dayText: 'text-violet-900 dark:text-violet-200',
        pillBg: 'bg-violet-100 dark:bg-violet-900/70 border border-violet-300 dark:border-violet-700 text-violet-900 dark:text-violet-100',
        bannerBg: 'bg-violet-50 dark:bg-violet-950/50 border border-violet-300 dark:border-violet-700 text-violet-900 dark:text-violet-100',
        dotBg: 'bg-violet-500',
        rosterHeaderBg: 'bg-violet-100 dark:bg-violet-900/65 text-violet-900 dark:text-violet-100',
        rosterCellBg: 'bg-violet-50/90 dark:bg-violet-950/30',
      };
    case 'other':
      return {
        label: 'Nguyên nhân khác',
        shortLabel: 'Nghỉ toàn viện',
        icon: Info,
        cellBg: 'bg-rose-50/80 dark:bg-rose-950/30 hover:bg-rose-100/75 dark:hover:bg-rose-900/40',
        cellBgMuted: 'bg-rose-50/65 dark:bg-rose-950/25 hover:bg-rose-100/65 dark:hover:bg-rose-900/35',
        headerBg: 'bg-rose-100/85 dark:bg-rose-900/55',
        headerTopBorder: 'border-t-rose-400',
        headerBottomBorder: 'border-b-rose-300/85 dark:border-b-rose-700/80',
        dayText: 'text-rose-800 dark:text-rose-200',
        pillBg: 'bg-rose-100/90 dark:bg-rose-900/65 border border-rose-300/90 dark:border-rose-700 text-rose-800 dark:text-rose-100',
        bannerBg: 'bg-rose-50 dark:bg-rose-950/45 border border-rose-300/90 dark:border-rose-700 text-rose-900 dark:text-rose-100',
        dotBg: 'bg-rose-400',
        rosterHeaderBg: 'bg-rose-100/90 dark:bg-rose-900/60 text-rose-800 dark:text-rose-100',
        rosterCellBg: 'bg-rose-50/80 dark:bg-rose-950/25',
      };
    case 'public_holiday':
    default:
      return {
        label: 'Nghỉ lễ, Tết',
        shortLabel: 'Lễ / Tết',
        icon: Sparkles,
        cellBg: 'bg-rose-50/90 dark:bg-rose-950/35 hover:bg-rose-100/80 dark:hover:bg-rose-900/45',
        cellBgMuted: 'bg-rose-50/75 dark:bg-rose-950/30 hover:bg-rose-100/70 dark:hover:bg-rose-900/40',
        headerBg: 'bg-rose-100/95 dark:bg-rose-900/60',
        headerTopBorder: 'border-t-rose-500',
        headerBottomBorder: 'border-b-rose-300/90 dark:border-b-rose-700/80',
        dayText: 'text-rose-800 dark:text-rose-200',
        pillBg: 'bg-rose-100 dark:bg-rose-900/70 border border-rose-300 dark:border-rose-700 text-rose-800 dark:text-rose-100',
        bannerBg: 'bg-rose-50 dark:bg-rose-950/50 border border-rose-300 dark:border-rose-700 text-rose-900 dark:text-rose-100',
        dotBg: 'bg-rose-500',
        rosterHeaderBg: 'bg-rose-100 dark:bg-rose-900/65 text-rose-800 dark:text-rose-100',
        rosterCellBg: 'bg-rose-50/90 dark:bg-rose-950/30',
      };
  }
};

const MAX_MONTH_LANES = 3;

const toISODateLocal = (date: Date): string => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

const parseFlexibleDate = (raw?: string): Date | null => {
  if (!raw) return null;
  const trimmed = raw.trim();
  const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const dt = new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
    return isNaN(dt.getTime()) ? null : dt;
  }
  const vnMatch = trimmed.match(/^(\d{1,2})[/\-](\d{1,2})[/\-](\d{4})/);
  if (vnMatch) {
    const dt = new Date(Number(vnMatch[3]), Number(vnMatch[2]) - 1, Number(vnMatch[1]));
    return isNaN(dt.getTime()) ? null : dt;
  }
  const fallback = new Date(trimmed);
  if (isNaN(fallback.getTime())) return null;
  return new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate());
};

const toRangeIso = (leave: LeaveRequest): { startIso: string; endIso: string } | null => {
  const start = parseFlexibleDate(leave.startDate);
  const end = parseFlexibleDate(leave.endDate) || start;
  if (!start || !end) return null;
  const s = toISODateLocal(start);
  const e = toISODateLocal(end);
  return s <= e ? { startIso: s, endIso: e } : { startIso: e, endIso: s };
};

const formatDateShortVN = (raw?: string): string => {
  const dt = parseFlexibleDate(raw);
  if (!dt) return raw || '—';
  const d = String(dt.getDate()).padStart(2, '0');
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const y = dt.getFullYear();
  return `${d}/${m}/${y}`;
};

const formatDateCompactVN = (raw?: string): string => {
  const dt = parseFlexibleDate(raw);
  if (!dt) return '—';
  return `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(2, '0')}`;
};

const getWeekdayLabelVN = (iso: string): string => {
  const dt = parseFlexibleDate(iso);
  if (!dt) return '';
  const jsDay = dt.getDay();
  const idx = jsDay === 0 ? 6 : jsDay - 1;
  return WEEKDAY_LABELS[idx] || '';
};

const getMondayOfWeek = (anchor: Date): Date => {
  const d = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  const day = d.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return d;
};

const getISOWeekNumber = (date: Date): number => {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
};

const addDays = (date: Date, days: number): Date => {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  next.setDate(next.getDate() + days);
  return next;
};

const doesLeaveCoverDate = (leave: LeaveRequest, dayIso: string): boolean => {
  const range = toRangeIso(leave);
  if (!range) return false;
  return dayIso >= range.startIso && dayIso <= range.endIso;
};

const getInitials = (fullName?: string): string => {
  const parts = (fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'NV';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
};

const getStatusStyle = (status: LeaveRequest['status']) => {
  switch (status) {
    case 'Đã phê duyệt':
      return {
        label: 'Đã duyệt',
        icon: CheckCircle2,
        textClass: 'text-emerald-700 dark:text-emerald-300',
        dotClass: 'bg-emerald-500'
      };
    case 'Từ chối':
      return {
        label: 'Từ chối',
        icon: XCircle,
        textClass: 'text-rose-700 dark:text-rose-300',
        dotClass: 'bg-rose-500'
      };
    default:
      return {
        label: 'Chờ duyệt',
        icon: Clock,
        textClass: 'text-amber-700 dark:text-amber-300',
        dotClass: 'bg-amber-500'
      };
  }
};

const getLeaveDurationMeta = (leave: LeaveRequest) => {
  const halfEntry = (leave.dates || []).find(
    (d) => d.duration === 'half_morning' || d.duration === 'half_afternoon'
  );
  const effectiveDuration: 'full' | 'half_morning' | 'half_afternoon' =
    halfEntry?.duration ||
    leave.durationType ||
    (Number(leave.totalDays) > 0 && Number(leave.totalDays) % 1 !== 0
      ? 'half_morning'
      : 'full');
  const isHalfDay =
    effectiveDuration !== 'full' ||
    (Number(leave.totalDays) > 0 && Number(leave.totalDays) % 1 !== 0);
  const isPureHalfDay = Number(leave.totalDays) > 0 && Number(leave.totalDays) < 1;

  if (!isHalfDay) {
    return {
      isHalfDay: false,
      isPureHalfDay: false,
      duration: 'full' as const,
      shortTag: `${leave.totalDays || 1}N`,
      periodShort: 'Cả ngày',
      periodFull: 'Cả ngày',
      badgeClass: '',
    };
  }

  const isAfternoon = effectiveDuration === 'half_afternoon';
  const periodShort = isAfternoon ? '½ Chiều' : '½ Sáng';
  const periodFull = isAfternoon ? 'Nửa ngày chiều' : 'Nửa ngày sáng';

  return {
    isHalfDay: true,
    isPureHalfDay,
    duration: effectiveDuration,
    shortTag: isPureHalfDay ? periodShort : `${leave.totalDays}N · ${periodShort}`,
    periodShort,
    periodFull,
    badgeClass: isAfternoon
      ? 'bg-orange-100 dark:bg-orange-900/70 text-orange-800 dark:text-orange-200 border border-orange-300 dark:border-orange-700'
      : 'bg-indigo-100 dark:bg-indigo-900/70 text-indigo-800 dark:text-indigo-200 border border-indigo-300 dark:border-indigo-700',
  };
};

const getLeaveTypePalette = (leaveType: LeaveRequest['leaveType']) => {
  switch (leaveType) {
    case 'Học tập':
      return {
        code: 'HT',
        shortTypeLabel: 'Học tập',
        fullBar:
          'bg-sky-50 dark:bg-sky-950/60 text-sky-950 dark:text-sky-50 border-sky-300 dark:border-sky-600/70 border-l-4 border-l-sky-600 hover:bg-sky-100/90 dark:hover:bg-sky-900/70',
        halfBar:
          'bg-sky-50/45 dark:bg-sky-950/35 text-sky-950 dark:text-sky-50 border-sky-400 dark:border-sky-500 border-dashed border-l-4 border-l-sky-500 hover:bg-sky-100/70 dark:hover:bg-sky-900/55',
        subText: 'text-sky-800 dark:text-sky-200',
        avatar: 'bg-sky-600 text-white',
        matrixFull: 'bg-sky-600 dark:bg-sky-500 text-white hover:bg-sky-700',
        matrixHalf:
          'bg-sky-100 dark:bg-sky-950/80 text-sky-900 dark:text-sky-200 border border-dashed border-sky-500 hover:bg-sky-200/80',
        dotClass: 'bg-sky-500',
      };
    case 'Nghỉ ốm':
      return {
        code: 'Ô',
        shortTypeLabel: 'Nghỉ ốm',
        fullBar:
          'bg-amber-50 dark:bg-amber-950/60 text-amber-950 dark:text-amber-50 border-amber-300 dark:border-amber-600/70 border-l-4 border-l-amber-600 hover:bg-amber-100/90 dark:hover:bg-amber-900/70',
        halfBar:
          'bg-amber-50/45 dark:bg-amber-950/35 text-amber-950 dark:text-amber-50 border-amber-400 dark:border-amber-500 border-dashed border-l-4 border-l-amber-500 hover:bg-amber-100/70 dark:hover:bg-amber-900/55',
        subText: 'text-amber-800 dark:text-amber-200',
        avatar: 'bg-amber-600 text-white',
        matrixFull: 'bg-amber-500 dark:bg-amber-500 text-white hover:bg-amber-600',
        matrixHalf:
          'bg-amber-100 dark:bg-amber-950/80 text-amber-900 dark:text-amber-200 border border-dashed border-amber-500 hover:bg-amber-200/80',
        dotClass: 'bg-amber-500',
      };
    case 'Nghỉ thai sản':
      return {
        code: 'TS',
        shortTypeLabel: 'Thai sản',
        fullBar:
          'bg-purple-50 dark:bg-purple-950/60 text-purple-950 dark:text-purple-50 border-purple-300 dark:border-purple-600/70 border-l-4 border-l-purple-600 hover:bg-purple-100/90 dark:hover:bg-purple-900/70',
        halfBar:
          'bg-purple-50/45 dark:bg-purple-950/35 text-purple-950 dark:text-purple-50 border-purple-400 dark:border-purple-500 border-dashed border-l-4 border-l-purple-500 hover:bg-purple-100/70 dark:hover:bg-purple-900/55',
        subText: 'text-purple-800 dark:text-purple-200',
        avatar: 'bg-purple-600 text-white',
        matrixFull: 'bg-purple-600 dark:bg-purple-500 text-white hover:bg-purple-700',
        matrixHalf:
          'bg-purple-100 dark:bg-purple-950/80 text-purple-900 dark:text-purple-200 border border-dashed border-purple-500 hover:bg-purple-200/80',
        dotClass: 'bg-purple-500',
      };
    case 'Nghỉ không lương':
      return {
        code: 'KL',
        shortTypeLabel: 'K.Lương',
        fullBar:
          'bg-[#DCEEFF] dark:bg-blue-950/60 text-[#0F3D73] dark:text-blue-50 border-[#64B5F6] dark:border-blue-500/80 border-l-4 border-l-[#1976D2] hover:bg-[#CBE4FF] dark:hover:bg-blue-900/70',
        halfBar:
          'bg-[#DCEEFF]/55 dark:bg-blue-950/35 text-[#0F3D73] dark:text-blue-50 border-[#1976D2] dark:border-blue-400 border-dashed border-l-4 border-l-[#1976D2] hover:bg-[#DCEEFF]/85 dark:hover:bg-blue-900/55',
        subText: 'text-[#155A9C] dark:text-blue-200',
        avatar: 'bg-[#1976D2] text-white',
        matrixFull: 'bg-[#1976D2] dark:bg-blue-500 text-white hover:bg-[#155A9C]',
        matrixHalf:
          'bg-[#DCEEFF] dark:bg-blue-950/80 text-[#155A9C] dark:text-blue-200 border border-dashed border-[#1976D2] hover:bg-blue-200/80',
        dotClass: 'bg-[#1976D2]',
      };
    case 'Phép năm':
    default:
      return {
        code: 'P',
        shortTypeLabel: 'Phép năm',
        fullBar:
          'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-950 dark:text-emerald-50 border-emerald-300 dark:border-emerald-600/70 border-l-4 border-l-emerald-600 hover:bg-emerald-100/90 dark:hover:bg-emerald-900/70',
        halfBar:
          'bg-emerald-50/45 dark:bg-emerald-950/35 text-emerald-950 dark:text-emerald-50 border-emerald-400 dark:border-emerald-500 border-dashed border-l-4 border-l-emerald-500 hover:bg-emerald-100/70 dark:hover:bg-emerald-900/55',
        subText: 'text-emerald-800 dark:text-emerald-200',
        avatar: 'bg-emerald-600 text-white',
        matrixFull: 'bg-emerald-600 dark:bg-emerald-500 text-white hover:bg-emerald-700',
        matrixHalf:
          'bg-emerald-100 dark:bg-emerald-950/80 text-emerald-900 dark:text-emerald-200 border border-dashed border-emerald-500 hover:bg-emerald-200/80',
        dotClass: 'bg-emerald-500',
      };
  }
};

const getLeaveVisualStyle = (leave: LeaveRequest) => {
  const statusStyle = getStatusStyle(leave.status);
  const typePalette = getLeaveTypePalette(leave.leaveType);
  const durationMeta = getLeaveDurationMeta(leave);

  const isRejected = leave.status === 'Từ chối';
  const isPending = leave.status === 'Chờ duyệt';

  const baseBar = durationMeta.isHalfDay ? typePalette.halfBar : typePalette.fullBar;
  const statusDecorator = isRejected
    ? 'opacity-60 saturate-50'
    : isPending
      ? 'ring-1 ring-amber-400/70 dark:ring-amber-500/60'
      : '';

  return {
    ...statusStyle,
    ...typePalette,
    durationMeta,
    isRejected,
    isPending,
    bar: `${baseBar} ${statusDecorator}`.trim(),
    matrixCellForDate: (dateIso: string) => {
      const matchedEntry = (leave.dates || []).find((d) => d.date === dateIso);
      const isDateHalf = matchedEntry
        ? matchedEntry.duration !== 'full' || matchedEntry.weight < 1
        : durationMeta.isHalfDay &&
          (leave.startDate === leave.endDate || dateIso === (leave.endDate || leave.startDate));
      const baseMatrix = isDateHalf ? typePalette.matrixHalf : typePalette.matrixFull;
      const pendingRing = isPending ? 'ring-1 ring-amber-400' : isRejected ? 'opacity-50 line-through' : '';
      return {
        isDateHalf,
        symbolText: isDateHalf ? `1/2${typePalette.code}` : typePalette.code,
        className: `${baseMatrix} ${pendingRing}`.trim(),
      };
    },
  };
};

export const LeaveCalendarTab: React.FC<LeaveCalendarTabProps> = ({
  leaveRequests,
  profiles,
  hospitalHolidays = [],
  searchTerm,
  isAdmin,
  canApproveLeave,
  currentUserId,
  onOpenCreateModal,
  onOpenEditModal,
  onApproveLeave,
  onDeleteLeave,
  autoSyncGoogleSheet,
  autoSyncIntervalMinutes,
  onToggleAutoSyncGoogleSheet,
  onChangeAutoSyncIntervalMinutes,
  googleSheetUrl,
  googleSheetLastSyncedAt,
  isSyncingGoogleSheet = false,
  googleAuthState,
  appsScriptConfig,
  onSaveAppsScriptUrl,
  onGoogleSignIn,
  onSyncGoogleSheetNow
}) => {
  const todayIso = useMemo(() => toISODateLocal(new Date()), []);

  const getHolidayForIso = useMemo(() => {
    const cache = new Map<string, AttendancePublicHoliday | null>();
    return (iso: string): AttendancePublicHoliday | null => {
      if (!hospitalHolidays || hospitalHolidays.length === 0) return null;
      if (cache.has(iso)) return cache.get(iso) ?? null;
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
      if (!m) return null;
      const found = matchPublicHoliday(
        Number(m[1]),
        Number(m[2]),
        Number(m[3]),
        hospitalHolidays
      );
      cache.set(iso, found);
      return found;
    };
  }, [hospitalHolidays]);

  const [calendarView, setCalendarView] = useState<CalendarViewMode>('month');
  const [anchorDate, setAnchorDate] = useState<Date>(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  });
  const [selectedDayIso, setSelectedDayIso] = useState<string>(todayIso);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [departmentFilter, setDepartmentFilter] = useState<string>('all');
  const [leaveTypeFilter, setLeaveTypeFilter] = useState<LeaveTypeFilter>('all');
  const [rosterOnlyWithLeaves, setRosterOnlyWithLeaves] = useState<boolean>(false);

  const [selectedLeave, setSelectedLeave] = useState<LeaveRequest | null>(null);
  const [detailSyncGoogleSheet, setDetailSyncGoogleSheet] = useState<boolean>(autoSyncGoogleSheet);
  const [confirmManualSyncOpen, setConfirmManualSyncOpen] = useState<boolean>(false);
  const [appsScriptModalOpen, setAppsScriptModalOpen] = useState<boolean>(false);
  const [localAppsScriptConfig, setLocalAppsScriptConfig] = useState<LeaveSheetAppsScriptConfigState>(() =>
    googleLeaveSheetService.getAppsScriptConfigSnapshot()
  );
  const [backgroundSyncRunning, setBackgroundSyncRunning] = useState<boolean>(() =>
    googleLeaveSheetService.isSyncInFlight()
  );

  useEffect(() => {
    const unsub = googleLeaveSheetService.subscribeAppsScriptConfig(() => {
      setLocalAppsScriptConfig(googleLeaveSheetService.getAppsScriptConfigSnapshot());
    });
    const unsubAutoSync = googleLeaveSheetService.subscribeAutoSyncStatus(() => {
      setBackgroundSyncRunning(googleLeaveSheetService.isSyncInFlight());
    });
    return () => {
      unsub();
      unsubAutoSync();
    };
  }, []);

  const effectiveIsSyncingGoogleSheet = isSyncingGoogleSheet || backgroundSyncRunning;

  const effectiveAppsScriptConfig = appsScriptConfig || localAppsScriptConfig;
  const hasAppsScriptReady = Boolean(effectiveAppsScriptConfig.hasAppsScriptUrl);
  const hasOAuthReady = googleAuthState.isSignedIn && googleAuthState.hasSheetsScope;
  const hasSyncChannelReady = hasAppsScriptReady || hasOAuthReady;
  const canConfigureAppsScript =
    Boolean(effectiveAppsScriptConfig.canEditConfig) || canApproveLeave || isAdmin;

  const [pendingApproveConfirm, setPendingApproveConfirm] = useState<{
    leave: LeaveRequest;
    syncGoogleSheet: boolean;
  } | null>(null);
  const [pendingDeleteConfirm, setPendingDeleteConfirm] = useState<{
    leave: LeaveRequest;
    syncGoogleSheet: boolean;
  } | null>(null);
  const [copiedSheetLink, setCopiedSheetLink] = useState<boolean>(false);
  const [expandedDayIso, setExpandedDayIso] = useState<string | null>(null);
  const [hoveredDayIso, setHoveredDayIso] = useState<string | null>(null);

  const inactiveStaff = useMemo(() => getInactiveStaffMatchers(profiles), [profiles]);

  const activeProfiles = useMemo(
    () => filterActiveStaffProfiles(profiles),
    [profiles]
  );

  const profileByUserId = useMemo(() => {
    const map = new Map<string, StaffProfile>();
    profiles.forEach((p) => map.set(p.userId, p));
    return map;
  }, [profiles]);

  const activeLeaveRequests = useMemo(
    () =>
      leaveRequests.filter(
        (req) =>
          !inactiveStaff.ids.has(req.userId) &&
          !inactiveStaff.names.has((req.userName || '').trim().toLowerCase())
      ),
    [leaveRequests, inactiveStaff]
  );

  const departmentOptions = useMemo(() => {
    const set = new Set<string>();
    activeProfiles.forEach((p) => {
      const label = (p.room || p.departmentSection || '').trim();
      if (label) set.add(label);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [activeProfiles]);

  // Scope filter (search + department + leave type) used for status counts & metrics
  const scopedRequests = useMemo(() => {
    const q = removeVietnameseTones(searchTerm);
    return activeLeaveRequests.filter((req) => {
      const staff = profileByUserId.get(req.userId);
      const staffLocation = (staff?.room || staff?.departmentSection || '').trim();
      if (departmentFilter !== 'all' && staffLocation !== departmentFilter && (staff?.departmentSection || '').trim() !== departmentFilter) {
        return false;
      }
      if (leaveTypeFilter !== 'all' && req.leaveType !== leaveTypeFilter) {
        return false;
      }
      if (!q) return true;
      const activeSub = filterActiveStaffDisplayName(req.substituteUserName, inactiveStaff.names);
      const hay = removeVietnameseTones(
        `${req.userName} ${req.userRole} ${req.leaveType} ${req.reason} ${activeSub} ${staff?.departmentSection || ''} ${staff?.room || ''}`
      );
      return hay.includes(q);
    });
  }, [activeLeaveRequests, profileByUserId, departmentFilter, leaveTypeFilter, searchTerm, inactiveStaff]);

  const filteredRequests = useMemo(() => {
    if (statusFilter === 'all') return scopedRequests;
    return scopedRequests.filter((req) => req.status === statusFilter);
  }, [scopedRequests, statusFilter]);

  // Period grid builders
  const weekDays = useMemo<DayCell[]>(() => {
    const monday = getMondayOfWeek(anchorDate);
    return Array.from({ length: 7 }, (_, i) => {
      const date = addDays(monday, i);
      return {
        date,
        iso: toISODateLocal(date),
        isCurrentMonth: date.getMonth() === anchorDate.getMonth(),
        isWeekend: i >= 5
      };
    });
  }, [anchorDate]);

  const monthGridDays = useMemo<DayCell[]>(() => {
    const firstOfMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1);
    const gridStart = getMondayOfWeek(firstOfMonth);
    const lastOfMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth() + 1, 0);
    const lastDayOfWeek = lastOfMonth.getDay();
    const trailingDays = lastDayOfWeek === 0 ? 0 : 7 - lastDayOfWeek;
    const gridEnd = addDays(lastOfMonth, trailingDays);

    const cells: DayCell[] = [];
    let cursor = gridStart;
    while (cursor <= gridEnd) {
      const dayOfWeek = cursor.getDay();
      cells.push({
        date: cursor,
        iso: toISODateLocal(cursor),
        isCurrentMonth: cursor.getMonth() === anchorDate.getMonth(),
        isWeekend: dayOfWeek === 0 || dayOfWeek === 6
      });
      cursor = addDays(cursor, 1);
    }
    return cells;
  }, [anchorDate]);

  const monthWeeks = useMemo<DayCell[][]>(() => {
    const weeks: DayCell[][] = [];
    for (let i = 0; i < monthGridDays.length; i += 7) {
      weeks.push(monthGridDays.slice(i, i + 7));
    }
    return weeks;
  }, [monthGridDays]);

  const currentMonthDays = useMemo<DayCell[]>(() => {
    const year = anchorDate.getFullYear();
    const month = anchorDate.getMonth();
    const total = new Date(year, month + 1, 0).getDate();
    return Array.from({ length: total }, (_, idx) => {
      const d = new Date(year, month, idx + 1);
      const dow = d.getDay();
      return {
        date: d,
        iso: toISODateLocal(d),
        isCurrentMonth: true,
        isWeekend: dow === 0 || dow === 6
      };
    });
  }, [anchorDate]);

  const activePeriodDays =
    calendarView === 'week'
      ? weekDays
      : calendarView === 'roster'
      ? currentMonthDays
      : monthGridDays.filter((d) => d.isCurrentMonth);

  const periodRangeBounds = useMemo(() => {
    const first = activePeriodDays[0]?.iso || todayIso;
    const last = activePeriodDays[activePeriodDays.length - 1]?.iso || todayIso;
    return { first, last };
  }, [activePeriodDays, todayIso]);

  const leavesByDayIso = useMemo(() => {
    const targetDays =
      calendarView === 'week'
        ? weekDays
        : calendarView === 'roster'
        ? currentMonthDays
        : monthGridDays;
    const map = new Map<string, LeaveRequest[]>();
    targetDays.forEach((cell) => {
      map.set(
        cell.iso,
        filteredRequests.filter((req) => doesLeaveCoverDate(req, cell.iso))
      );
    });
    return map;
  }, [calendarView, weekDays, currentMonthDays, monthGridDays, filteredRequests]);

  // Continuous multi-day spanning lane layout for each week row in Month View
  const monthWeekLayouts = useMemo(() => {
    return monthWeeks.map((week) => {
      const weekStartIso = week[0]?.iso || '';
      const weekEndIso = week[6]?.iso || '';

      const segments: WeekSpanSegment[] = [];
      filteredRequests.forEach((leave) => {
        const range = toRangeIso(leave);
        if (!range) return;
        if (range.endIso < weekStartIso || range.startIso > weekEndIso) return;

        let startCol = 0;
        let endCol = 6;
        for (let c = 0; c < 7; c++) {
          if (week[c].iso >= range.startIso) {
            startCol = c;
            break;
          }
        }
        for (let c = 6; c >= 0; c--) {
          if (week[c].iso <= range.endIso) {
            endCol = c;
            break;
          }
        }
        if (endCol < startCol) return;

        segments.push({
          leave,
          startCol,
          endCol,
          spanCols: endCol - startCol + 1,
          continuesLeft: range.startIso < weekStartIso,
          continuesRight: range.endIso > weekEndIso
        });
      });

      segments.sort((a, b) => {
        if (a.startCol !== b.startCol) return a.startCol - b.startCol;
        if (a.spanCols !== b.spanCols) return b.spanCols - a.spanCols;
        return (a.leave.userName || '').localeCompare(b.leave.userName || '', 'vi');
      });

      const lanes: WeekSpanSegment[][] = [];
      segments.forEach((seg) => {
        let placed = false;
        for (const lane of lanes) {
          const lastInLane = lane[lane.length - 1];
          if (!lastInLane || lastInLane.endCol < seg.startCol) {
            lane.push(seg);
            placed = true;
            break;
          }
        }
        if (!placed) {
          lanes.push([seg]);
        }
      });

      const visibleLanes = lanes.slice(0, MAX_MONTH_LANES);
      const hiddenByCol = week.map((_, colIdx) => {
        let hiddenCount = 0;
        for (let l = MAX_MONTH_LANES; l < lanes.length; l++) {
          if (lanes[l].some((seg) => colIdx >= seg.startCol && colIdx <= seg.endCol)) {
            hiddenCount++;
          }
        }
        return hiddenCount;
      });

      return {
        week,
        visibleLanes,
        totalLanes: lanes.length,
        hiddenByCol,
        hasAnyOverflow: hiddenByCol.some((n) => n > 0)
      };
    });
  }, [monthWeeks, filteredRequests]);

  // Period metrics
  const periodMetrics = useMemo(() => {
    const inPeriod = filteredRequests.filter((req) => {
      const range = toRangeIso(req);
      if (!range) return false;
      return range.endIso >= periodRangeBounds.first && range.startIso <= periodRangeBounds.last;
    });

    const offTodayList = activeLeaveRequests.filter(
      (req) => req.status === 'Đã phê duyệt' && doesLeaveCoverDate(req, todayIso)
    );
    const uniqueOffToday = new Set(offTodayList.map((r) => r.userId)).size;
    const totalActiveStaff = activeProfiles.length;
    const readyCount = Math.max(0, totalActiveStaff - uniqueOffToday);
    const readinessPct = totalActiveStaff > 0 ? Math.round((readyCount / totalActiveStaff) * 100) : 100;

    return {
      inPeriodCount: inPeriod.length,
      approvedInPeriod: inPeriod.filter((r) => r.status === 'Đã phê duyệt').length,
      pendingTotal: activeLeaveRequests.filter((r) => r.status === 'Chờ duyệt').length,
      offToday: uniqueOffToday,
      readyCount,
      totalActiveStaff,
      readinessPct
    };
  }, [filteredRequests, activeLeaveRequests, activeProfiles.length, periodRangeBounds, todayIso]);

  const statusCounts = useMemo(
    () => ({
      all: scopedRequests.length,
      pending: scopedRequests.filter((r) => r.status === 'Chờ duyệt').length,
      approved: scopedRequests.filter((r) => r.status === 'Đã phê duyệt').length,
      rejected: scopedRequests.filter((r) => r.status === 'Từ chối').length
    }),
    [scopedRequests]
  );

  // Selected Day Inspector data (always respects search/department/type + active status)
  const selectedDayLeaves = useMemo(
    () => filteredRequests.filter((req) => doesLeaveCoverDate(req, selectedDayIso)),
    [filteredRequests, selectedDayIso]
  );

  const selectedDayRoomWarnings = useMemo(() => {
    const counts = new Map<string, number>();
    selectedDayLeaves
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
  }, [selectedDayLeaves, profileByUserId]);

  const pendingQueue = useMemo(
    () => activeLeaveRequests.filter((req) => req.status === 'Chờ duyệt'),
    [activeLeaveRequests]
  );

  // Roster Matrix staff list
  const rosterStaffList = useMemo(() => {
    const q = removeVietnameseTones(searchTerm);
    const withLeavesIds = new Set<string>();
    filteredRequests.forEach((req) => {
      const range = toRangeIso(req);
      if (!range) return;
      if (range.endIso >= periodRangeBounds.first && range.startIso <= periodRangeBounds.last) {
        withLeavesIds.add(req.userId);
      }
    });

    const filteredStaff = activeProfiles.filter((staff) => {
      const loc = (staff.room || staff.departmentSection || '').trim();
      if (
        departmentFilter !== 'all' &&
        loc !== departmentFilter &&
        (staff.departmentSection || '').trim() !== departmentFilter
      ) {
        return false;
      }
      if (rosterOnlyWithLeaves && !withLeavesIds.has(staff.userId)) {
        return false;
      }
      if (!q) return true;
      const hay = removeVietnameseTones(`${staff.fullName} ${staff.title} ${staff.room} ${staff.departmentSection}`);
      return hay.includes(q);
    });

    // Sort staff who have leaves in current month to the top
    return [...filteredStaff].sort((a, b) => {
      const aHas = withLeavesIds.has(a.userId) ? 0 : 1;
      const bHas = withLeavesIds.has(b.userId) ? 0 : 1;
      if (aHas !== bHas) return aHas - bHas;
      return a.fullName.localeCompare(b.fullName, 'vi');
    });
  }, [activeProfiles, filteredRequests, periodRangeBounds, departmentFilter, rosterOnlyWithLeaves, searchTerm]);

  const handleNavigatePeriod = (direction: -1 | 1) => {
    if (calendarView === 'week') {
      const next = addDays(anchorDate, direction * 7);
      setAnchorDate(next);
      setSelectedDayIso(toISODateLocal(next));
    } else {
      const next = new Date(anchorDate.getFullYear(), anchorDate.getMonth() + direction, 1);
      setAnchorDate(next);
      setSelectedDayIso(toISODateLocal(next));
    }
  };

  const handleNavigateWeek = (direction: -1 | 1) => {
    const next = addDays(anchorDate, direction * 7);
    setAnchorDate(next);
    setSelectedDayIso(toISODateLocal(next));
  };

  const handleJumpToday = () => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    setAnchorDate(today);
    setSelectedDayIso(toISODateLocal(today));
  };

  const handleSelectDay = (iso: string) => {
    setSelectedDayIso(iso);
  };

  const mobileMonthTitle = useMemo(
    () => `Tháng ${String(anchorDate.getMonth() + 1).padStart(2, '0')}, ${anchorDate.getFullYear()}`,
    [anchorDate]
  );

  const mobileWeekRangeLabel = useMemo(() => {
    const start = weekDays[0]?.date;
    const end = weekDays[6]?.date;
    if (!start || !end) return '';
    const fmt = (d: Date) =>
      `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
    return `Tuần ${fmt(start)} – ${fmt(end)}/${end.getFullYear()}`;
  }, [weekDays]);

  const periodTitle = useMemo(() => {
    if (calendarView === 'week') {
      return mobileWeekRangeLabel;
    }
    return mobileMonthTitle;
  }, [calendarView, mobileWeekRangeLabel, mobileMonthTitle]);

  const expandedDayLeaves = useMemo(
    () => (expandedDayIso ? filteredRequests.filter((req) => doesLeaveCoverDate(req, expandedDayIso)) : []),
    [expandedDayIso, filteredRequests]
  );

  const hasExtraFilters = departmentFilter !== 'all' || leaveTypeFilter !== 'all' || statusFilter !== 'all';

  const safeGoogleSheetUrl = useMemo(
    () =>
      sanitizeExternalUrl(
        googleSheetUrl || DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
        { fallback: '' }
      ),
    [googleSheetUrl]
  );

  const formattedLastSyncedAt = useMemo(() => {
    if (!googleSheetLastSyncedAt) return '';
    const d = new Date(googleSheetLastSyncedAt);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }, [googleSheetLastSyncedAt]);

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

  const handleOpenDetailLeave = (leave: LeaveRequest) => {
    setDetailSyncGoogleSheet(autoSyncGoogleSheet);
    setSelectedLeave(leave);
  };

  const canEditLeave = (leave: LeaveRequest): boolean =>
    Boolean(onOpenEditModal) &&
    (isAdmin ||
      canApproveLeave ||
      (leave.userId === currentUserId && leave.status === 'Chờ duyệt'));

  const triggerQuickApprove = (leave: LeaveRequest) => {
    if (autoSyncGoogleSheet) {
      setPendingApproveConfirm({
        leave,
        syncGoogleSheet: true,
      });
      return;
    }
    void onApproveLeave(leave.id, 'Đã phê duyệt', { syncGoogleSheet: false });
  };

  return (
    <div className="p-2.5 sm:p-4 space-y-4">
      {/* Dedicated Mobile-First Weekly Leave Registration Calendar (< md) */}
      <MobileLeaveCalendarView
        weekDays={weekDays}
        todayIso={todayIso}
        selectedDayIso={selectedDayIso}
        onSelectDay={handleSelectDay}
        onNavigateWeek={handleNavigateWeek}
        onJumpToday={handleJumpToday}
        monthTitle={mobileMonthTitle}
        weekRangeLabel={mobileWeekRangeLabel}
        filteredRequests={filteredRequests}
        pendingQueue={pendingQueue}
        profileByUserId={profileByUserId}
        inactiveStaffNames={inactiveStaff.names}
        departmentOptions={departmentOptions}
        departmentFilter={departmentFilter}
        onChangeDepartmentFilter={setDepartmentFilter}
        leaveTypeFilter={leaveTypeFilter}
        onChangeLeaveTypeFilter={setLeaveTypeFilter}
        leaveTypeOptions={LEAVE_TYPE_OPTIONS}
        statusFilter={statusFilter}
        onChangeStatusFilter={setStatusFilter}
        statusCounts={statusCounts}
        periodMetrics={periodMetrics}
        canApproveLeave={canApproveLeave}
        canEditLeave={canEditLeave}
        onOpenCreateModal={onOpenCreateModal}
        onOpenEditModal={onOpenEditModal}
        onOpenDetailLeave={handleOpenDetailLeave}
        onQuickApprove={triggerQuickApprove}
        onRejectLeave={(id) => void onApproveLeave(id, 'Từ chối')}
        autoSyncGoogleSheet={autoSyncGoogleSheet}
        autoSyncIntervalMinutes={autoSyncIntervalMinutes}
        onToggleAutoSyncGoogleSheet={onToggleAutoSyncGoogleSheet}
        onChangeAutoSyncIntervalMinutes={onChangeAutoSyncIntervalMinutes}
        hasAppsScriptReady={hasAppsScriptReady}
        hasOAuthReady={hasOAuthReady}
        canConfigureAppsScript={canConfigureAppsScript}
        googleAuthState={googleAuthState}
        appsScriptConfig={effectiveAppsScriptConfig}
        onOpenAppsScriptModal={() => setAppsScriptModalOpen(true)}
        onGoogleSignIn={onGoogleSignIn}
        safeGoogleSheetUrl={safeGoogleSheetUrl}
        copiedSheetLink={copiedSheetLink}
        onCopySheetUrl={handleCopySheetUrl}
        formattedLastSyncedAt={formattedLastSyncedAt}
        effectiveIsSyncingGoogleSheet={effectiveIsSyncingGoogleSheet}
        onOpenManualSyncModal={() => setConfirmManualSyncOpen(true)}
        doesLeaveCoverDate={doesLeaveCoverDate}
        toRangeIso={toRangeIso}
        formatDateShortVN={formatDateShortVN}
        formatDateCompactVN={formatDateCompactVN}
        getWeekdayLabelVN={getWeekdayLabelVN}
        getInitials={getInitials}
        getLeaveVisualStyle={getLeaveVisualStyle}
        getHolidayForIso={getHolidayForIso}
        getHolidayVisualMeta={getHolidayVisualMeta}
      />

      {/* Desktop & Tablet Calendar Workspace (>= md) — 100% preserved */}
      <div className="hidden md:block space-y-4">
      {/* 1. Unified Command Toolbar */}
      <div className="flex flex-col gap-3 pb-3.5 border-b border-[#DFE7F0] dark:border-slate-800">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          {/* Left: Period Nav + Title + Filters */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center border border-[#DFE7F0] dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 overflow-hidden">
              <button
                type="button"
                onClick={() => handleNavigatePeriod(-1)}
                aria-label={calendarView === 'week' ? 'Tuần trước' : 'Tháng trước'}
                className="p-1.5 text-[#263445] dark:text-slate-300 hover:bg-[#EAF4FF] dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={handleJumpToday}
                className="px-2.5 py-1.5 text-xs font-semibold text-[#263445] dark:text-slate-200 hover:bg-[#EAF4FF] dark:hover:bg-slate-800 border-x border-[#DFE7F0] dark:border-slate-700 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              >
                Hôm nay
              </button>
              <button
                type="button"
                onClick={() => handleNavigatePeriod(1)}
                aria-label={calendarView === 'week' ? 'Tuần sau' : 'Tháng sau'}
                className="p-1.5 text-[#263445] dark:text-slate-300 hover:bg-[#EAF4FF] dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            <h3 className="text-base font-bold tracking-tight text-[#263445] dark:text-white tabular-nums whitespace-nowrap pr-1">
              {periodTitle}
            </h3>

            {/* Department / Room Dropdown */}
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800/70 text-xs">
              <Building2 className="w-3.5 h-3.5 text-[#718096] dark:text-slate-500 shrink-0" />
              <select
                value={departmentFilter}
                onChange={(e) => setDepartmentFilter(e.target.value)}
                aria-label="Lọc theo phòng hoặc bộ phận"
                className="bg-transparent outline-none font-medium text-[#263445] dark:text-slate-200 cursor-pointer max-w-[155px] truncate"
              >
                <option value="all" className="dark:bg-slate-900">Tất cả phòng / bộ phận</option>
                {departmentOptions.map((dept) => (
                  <option key={dept} value={dept} className="dark:bg-slate-900">
                    {dept}
                  </option>
                ))}
              </select>
            </div>

            {/* Leave Type Dropdown */}
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800/70 text-xs">
              <Filter className="w-3.5 h-3.5 text-[#718096] dark:text-slate-500 shrink-0" />
              <select
                value={leaveTypeFilter}
                onChange={(e) => setLeaveTypeFilter(e.target.value as LeaveTypeFilter)}
                aria-label="Lọc theo hình thức nghỉ"
                className="bg-transparent outline-none font-medium text-[#263445] dark:text-slate-200 cursor-pointer"
              >
                <option value="all" className="dark:bg-slate-900">Mọi hình thức nghỉ</option>
                {LEAVE_TYPE_OPTIONS.map((lt) => (
                  <option key={lt} value={lt} className="dark:bg-slate-900">
                    {lt}
                  </option>
                ))}
              </select>
            </div>

            {hasExtraFilters && (
              <button
                type="button"
                onClick={() => {
                  setDepartmentFilter('all');
                  setLeaveTypeFilter('all');
                  setStatusFilter('all');
                }}
                className="px-2.5 py-1.5 text-xs font-medium text-[#718096] hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Đặt lại lọc
              </button>
            )}
          </div>

          {/* Right: View Switcher + Primary Action */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div
              role="group"
              aria-label="Chế độ hiển thị lịch nghỉ"
              className="inline-flex items-center p-0.5 bg-[#F4F7FB] dark:bg-slate-800 rounded-lg border border-[#DFE7F0] dark:border-slate-700"
            >
              <button
                type="button"
                onClick={() => setCalendarView('month')}
                aria-pressed={calendarView === 'month'}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap shrink-0 transition-colors flex items-center gap-1.5 cursor-pointer ${
                  calendarView === 'month'
                    ? 'bg-white dark:bg-slate-900 text-[#1976D2] dark:text-white shadow-xs'
                    : 'text-[#718096] dark:text-slate-300 hover:text-[#263445] dark:hover:text-white'
                }`}
              >
                <CalendarDays className="w-3.5 h-3.5" />
                <span>Theo Tháng</span>
              </button>
              <button
                type="button"
                onClick={() => setCalendarView('week')}
                aria-pressed={calendarView === 'week'}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap shrink-0 transition-colors flex items-center gap-1.5 cursor-pointer ${
                  calendarView === 'week'
                    ? 'bg-white dark:bg-slate-900 text-[#1976D2] dark:text-white shadow-xs'
                    : 'text-[#718096] dark:text-slate-300 hover:text-[#263445] dark:hover:text-white'
                }`}
              >
                <CalendarRange className="w-3.5 h-3.5" />
                <span>Theo Tuần</span>
              </button>
              <button
                type="button"
                onClick={() => setCalendarView('roster')}
                aria-pressed={calendarView === 'roster'}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap shrink-0 transition-colors flex items-center gap-1.5 cursor-pointer ${
                  calendarView === 'roster'
                    ? 'bg-white dark:bg-slate-900 text-[#1976D2] dark:text-white shadow-xs'
                    : 'text-[#718096] dark:text-slate-300 hover:text-[#263445] dark:hover:text-white'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span>Theo Nhân Sự</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => onOpenCreateModal(selectedDayIso || todayIso)}
              className="px-3.5 py-1.5 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Đăng Ký Nghỉ</span>
            </button>
          </div>
        </div>

        {/* Row 2: Unboxed Metrics Strip (Left) + Segmented Status Filter (Right) */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-y-2 text-xs divide-x divide-[#DFE7F0] dark:divide-slate-800">
            <div className="pr-4">
              <span className="text-[#718096] dark:text-slate-400">Trong kỳ: </span>
              <span className="font-bold text-[#263445] dark:text-white tabular-nums">
                {periodMetrics.inPeriodCount} lượt
              </span>
              <span className="text-[#718096] dark:text-slate-500 mx-1" aria-hidden="true">·</span>
              <span className="text-emerald-700 dark:text-emerald-400 font-semibold tabular-nums">
                {periodMetrics.approvedInPeriod} đã duyệt
              </span>
            </div>

            <button
              type="button"
              onClick={() => setStatusFilter(statusFilter === 'Chờ duyệt' ? 'all' : 'Chờ duyệt')}
              className="px-4 text-left hover:opacity-80 transition-opacity cursor-pointer"
              title="Nhấn để lọc đơn đang chờ phê duyệt"
            >
              <span className="text-[#718096] dark:text-slate-400">Chờ duyệt: </span>
              <span
                className={`font-bold tabular-nums ${
                  periodMetrics.pendingTotal > 0
                    ? 'text-amber-700 dark:text-amber-400'
                    : 'text-[#263445] dark:text-slate-200'
                }`}
              >
                {periodMetrics.pendingTotal} đơn
              </span>
            </button>

            <div className="px-4">
              <span className="text-[#718096] dark:text-slate-400">Nghỉ hôm nay ({formatDateCompactVN(todayIso)}): </span>
              <span className="font-bold text-[#1976D2] dark:text-blue-400 tabular-nums">
                {periodMetrics.offToday} cán bộ
              </span>
            </div>

            <div className="pl-4">
              <span className="text-[#718096] dark:text-slate-400">Quân số sẵn sàng: </span>
              <span className="font-bold text-[#263445] dark:text-white tabular-nums">
                {periodMetrics.readyCount}/{periodMetrics.totalActiveStaff}
              </span>
              <span className="text-[#718096] dark:text-slate-400 tabular-nums ml-1">
                ({periodMetrics.readinessPct}%)
              </span>
            </div>
          </div>

          {/* Segmented Status Control */}
          <div
            role="group"
            aria-label="Lọc theo trạng thái phê duyệt"
            className="inline-flex items-center p-0.5 bg-[#F4F7FB] dark:bg-slate-800 rounded-lg border border-[#DFE7F0] dark:border-slate-700 self-start lg:self-auto"
          >
            {(
              [
                { key: 'all', label: 'Tất cả', count: statusCounts.all },
                { key: 'Chờ duyệt', label: 'Chờ duyệt', count: statusCounts.pending },
                { key: 'Đã phê duyệt', label: 'Đã duyệt', count: statusCounts.approved },
                { key: 'Từ chối', label: 'Từ chối', count: statusCounts.rejected }
              ] as Array<{ key: StatusFilter; label: string; count: number }>
            ).map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setStatusFilter(item.key)}
                aria-pressed={statusFilter === item.key}
                className={`px-2.5 py-1 rounded-md text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer tabular-nums ${
                  statusFilter === item.key
                    ? 'bg-white dark:bg-slate-900 text-[#1976D2] dark:text-white shadow-xs'
                    : 'text-[#718096] dark:text-slate-300 hover:text-[#263445] dark:hover:text-white'
                }`}
              >
                {item.label} <span className="opacity-70">({item.count})</span>
              </button>
            ))}
          </div>
        </div>

        {/* Row 3: Google Sheet "Lịch đăng ký nghỉ" Sync Strip */}
        <div className="pt-2.5 border-t border-[#DFE7F0]/80 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
            <LeaveAutoSyncControl
              enabled={autoSyncGoogleSheet}
              intervalMinutes={autoSyncIntervalMinutes}
              onToggleEnabled={onToggleAutoSyncGoogleSheet}
              onChangeIntervalMinutes={(mins) => onChangeAutoSyncIntervalMinutes?.(mins)}
            />

            <span className="text-[#CBD5E1] dark:text-slate-700 hidden sm:inline" aria-hidden="true">·</span>

            {hasAppsScriptReady ? (
              <>
                <span className="text-[#475569] dark:text-slate-300 font-medium whitespace-nowrap">
                  Apps Script:{' '}
                  <strong className="text-emerald-700 dark:text-emerald-400">
                    Sẵn sàng (Không cần ĐN Google)
                  </strong>
                </span>
                {canConfigureAppsScript && (
                  <button
                    type="button"
                    onClick={() => setAppsScriptModalOpen(true)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-[#F4F7FB] dark:hover:bg-slate-700 text-[#263445] dark:text-slate-200 font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Code2 className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400" />
                    <span>Cài Apps Script</span>
                  </button>
                )}
              </>
            ) : hasOAuthReady ? (
              <>
                <span className="text-[#475569] dark:text-slate-300 font-medium truncate max-w-[240px]">
                  Google: <strong className="text-emerald-700 dark:text-emerald-400">{googleAuthState.userEmail}</strong>
                </span>
                {canConfigureAppsScript && (
                  <button
                    type="button"
                    onClick={() => setAppsScriptModalOpen(true)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-[#F4F7FB] dark:hover:bg-slate-700 text-[#263445] dark:text-slate-200 font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Code2 className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400" />
                    <span>Dùng Apps Script (Không cần ĐN)</span>
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setAppsScriptModalOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1976D2]/40 dark:border-sky-600/60 bg-[#EAF4FF] dark:bg-sky-950/40 hover:bg-[#DCEEFF] dark:hover:bg-sky-900/50 text-[#155A9C] dark:text-sky-300 font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  <Code2 className="w-3.5 h-3.5" />
                  <span>Cài Apps Script (Không cần ĐN Google)</span>
                </button>
                <GoogleSignInButton
                  compact
                  onClick={() => void onGoogleSignIn()}
                  loading={googleAuthState.isSigningIn}
                  label="Đăng nhập Google"
                />
              </>
            )}

            {safeGoogleSheetUrl && (
              <>
                <span className="text-[#CBD5E1] dark:text-slate-700 hidden sm:inline" aria-hidden="true">·</span>
                <a
                  href={safeGoogleSheetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-semibold text-[#1976D2] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0"
                >
                  <Link2 className="w-3.5 h-3.5" />
                  <span>Mở sheet &ldquo;Lịch đăng ký nghỉ&rdquo;</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
                <button
                  type="button"
                  onClick={() => void handleCopySheetUrl()}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-[#F4F7FB] dark:hover:bg-slate-700 text-[#263445] dark:text-slate-200 font-medium whitespace-nowrap shrink-0 cursor-pointer"
                  title="Sao chép liên kết chia sẻ công khai Google Sheet"
                >
                  {copiedSheetLink ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-600" />
                      <span className="text-emerald-700 dark:text-emerald-400">Đã chép</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Sao chép link</span>
                    </>
                  )}
                </button>
              </>
            )}

            {formattedLastSyncedAt && (
              <>
                <span className="text-[#CBD5E1] dark:text-slate-700 hidden md:inline" aria-hidden="true">·</span>
                <span className="text-[#718096] dark:text-slate-400 tabular-nums whitespace-nowrap">
                  Cập nhật: {formattedLastSyncedAt}
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={effectiveIsSyncingGoogleSheet}
              onClick={() => setConfirmManualSyncOpen(true)}
              className="px-3 py-1.5 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 text-emerald-800 dark:text-emerald-200 font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
            >
              {effectiveIsSyncingGoogleSheet ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FileSpreadsheet className="w-3.5 h-3.5" />
              )}
              <span>{effectiveIsSyncingGoogleSheet ? 'Đang đồng bộ...' : 'Cập nhật Google Sheet'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* 2. Master-Detail Workspace: Primary Calendar Canvas (Left) + Day & Approval Inspector (Right) */}
      <div
        className={
          calendarView === 'week'
            ? 'grid grid-cols-1 gap-4 items-start'
            : 'grid grid-cols-1 xl:grid-cols-[1fr_330px] gap-4 items-start'
        }
      >
        {/* LEFT: CALENDAR VIEWPORT */}
        <div className="min-w-0 space-y-3">
          {/* VIEW 1: MONTH VIEW WITH DISTINCT SEPARATED WEEK CARDS */}
          {calendarView === 'month' && (
            <div className="p-2 space-y-2.5 rounded-xl border border-[#C8D8E8] dark:border-slate-700 bg-[#EBF2F9] dark:bg-slate-900/70">
              {/* Weekday Header Row (pixel-aligned with each week card below) */}
              <div className="grid grid-cols-7 rounded-lg border border-[#B8CCE0] dark:border-slate-600 bg-[#EAF3FC] dark:bg-slate-800 overflow-hidden shadow-[0_1px_2px_rgba(21,90,156,0.05)]">
                {WEEKDAY_LABELS.map((dayName, idx) => {
                  const isSaturday = idx === 5;
                  const isSunday = idx === 6;
                  return (
                    <div
                      key={dayName}
                      className={`h-10 px-1.5 flex items-center justify-center text-center text-xs font-bold tracking-tight border-r last:border-r-0 border-[#D5E1ED] dark:border-slate-700 ${
                        isSunday
                          ? 'bg-[#D4E5F7] dark:bg-sky-900/55 text-[#0F4680] dark:text-sky-100 border-t-[3px] border-t-[#1976D2]'
                          : isSaturday
                          ? 'bg-[#DFECFA] dark:bg-slate-700/75 text-[#155A9C] dark:text-sky-200 border-t-[3px] border-t-[#64B5F6]'
                          : 'bg-[#EAF3FC] dark:bg-slate-800 text-[#155A9C] dark:text-sky-200 border-t-[3px] border-t-transparent'
                      }`}
                    >
                      <span className="hidden sm:inline">{dayName}</span>
                      <span className="sm:hidden">{WEEKDAY_SHORT[idx]}</span>
                    </div>
                  );
                })}
              </div>

              {/* Week-by-week Separated Cards */}
              <div
                className="space-y-2.5"
                onMouseLeave={() => setHoveredDayIso(null)}
              >
                {monthWeekLayouts.map((weekLayout, weekIdx) => {
                  const weekStartCell = weekLayout.week[0];
                  const weekEndCell = weekLayout.week[6];
                  const isoWeekNum = weekStartCell ? getISOWeekNumber(weekStartCell.date) : weekIdx + 1;
                  const isCurrentWeek = weekLayout.week.some((c) => c.iso === todayIso);
                  const hasSelectedDay = weekLayout.week.some((c) => c.iso === selectedDayIso);
                  const weekLeaveIds = new Set<string>();
                  weekLayout.week.forEach((cell) => {
                    (leavesByDayIso.get(cell.iso) || []).forEach((req) => {
                      weekLeaveIds.add(req.id);
                    });
                  });
                  const weekLeaveCount = weekLeaveIds.size;

                  return (
                    <div
                      key={`week-${weekIdx}`}
                      className={`rounded-lg border overflow-hidden bg-white dark:bg-[#162033] transition-shadow ${
                        isCurrentWeek
                          ? 'border-[#1976D2]/60 dark:border-sky-500/70 shadow-[0_2px_6px_rgba(25,118,210,0.10)]'
                          : hasSelectedDay
                          ? 'border-[#7FB4E8] dark:border-sky-600/70 shadow-[0_2px_6px_rgba(25,118,210,0.08)]'
                          : 'border-[#B8CCE0] dark:border-slate-700 shadow-[0_1px_3px_rgba(21,90,156,0.05)]'
                      }`}
                    >
                      {/* Slim Week Identifier Bar (zero width taken from day columns) */}
                      <div
                        className={`h-7 px-2.5 flex items-center justify-between gap-2 text-[11px] border-b ${
                          isCurrentWeek
                            ? 'bg-[#DCEEFF] dark:bg-sky-900/60 border-b-[#9CC7F2] dark:border-b-sky-700 text-[#0F4680] dark:text-sky-100'
                            : 'bg-[#F0F5FB] dark:bg-slate-800/90 border-b-[#D5E1ED] dark:border-b-slate-700 text-[#475569] dark:text-slate-300'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`font-bold whitespace-nowrap tabular-nums ${
                              isCurrentWeek
                                ? 'text-[#155A9C] dark:text-sky-200'
                                : 'text-[#243447] dark:text-slate-100'
                            }`}
                          >
                            Tuần {isoWeekNum}
                          </span>
                          <span className="opacity-45" aria-hidden="true">·</span>
                          <span className="tabular-nums whitespace-nowrap font-medium text-[#66788A] dark:text-slate-300">
                            {weekStartCell ? formatDateCompactVN(weekStartCell.iso) : ''}
                            {' – '}
                            {weekEndCell ? formatDateCompactVN(weekEndCell.iso) : ''}
                          </span>
                          {isCurrentWeek && (
                            <span className="px-1.5 py-0.5 rounded bg-[#1976D2] text-white text-[10px] font-semibold leading-none whitespace-nowrap">
                              Tuần này
                            </span>
                          )}
                        </div>
                        <span
                          className={`text-[10.5px] font-semibold tabular-nums whitespace-nowrap shrink-0 ${
                            weekLeaveCount > 0
                              ? 'text-[#155A9C] dark:text-sky-300'
                              : 'text-[#7E91A6] dark:text-slate-400'
                          }`}
                        >
                          {weekLeaveCount > 0 ? `${weekLeaveCount} lượt nghỉ` : 'Đủ quân số'}
                        </span>
                      </div>

                      {/* 7-Column Week Body */}
                      <div className="relative">
                      {/* Layer 1: Full-height Background 7-Column Day Grid */}
                      <div className="absolute inset-0 grid grid-cols-7 z-0">
                        {weekLayout.week.map((cell) => {
                          const dow = cell.date.getDay();
                          const isSaturday = dow === 6;
                          const isSunday = dow === 0;
                          const isToday = cell.iso === todayIso;
                          const isSelected = cell.iso === selectedDayIso;
                          const dayHoliday = getHolidayForIso(cell.iso);
                          const holMeta = dayHoliday ? getHolidayVisualMeta(dayHoliday.reasonType) : null;
                          return (
                            <div
                              key={`bg-${cell.iso}`}
                              onClick={() => handleSelectDay(cell.iso)}
                              onDoubleClick={() => onOpenCreateModal(cell.iso)}
                              onMouseEnter={() => setHoveredDayIso(cell.iso)}
                              title={
                                dayHoliday
                                  ? `Nghỉ toàn viện (${holMeta?.shortLabel}): ${dayHoliday.name}${dayHoliday.note ? ` — ${dayHoliday.note}` : ''}`
                                  : undefined
                              }
                              className={`border-r last:border-r-0 border-[#D5E1ED] dark:border-slate-700 transition-colors cursor-pointer ${
                                dayHoliday && holMeta
                                  ? isSelected && isToday
                                    ? `${holMeta.cellBg} ring-2 ring-inset ring-[#155A9C] dark:ring-sky-300 shadow-[inset_0_0_12px_rgba(25,118,210,0.14)]`
                                    : isSelected
                                    ? `${holMeta.cellBg} ring-2 ring-inset ring-[#1976D2] dark:ring-sky-400 shadow-[inset_0_0_10px_rgba(25,118,210,0.10)]`
                                    : isToday
                                    ? `${holMeta.cellBg} ring-2 ring-inset ring-[#1976D2]/60 dark:ring-sky-500/70`
                                    : !cell.isCurrentMonth
                                    ? holMeta.cellBgMuted
                                    : holMeta.cellBg
                                  : isSelected && isToday
                                  ? 'bg-[#E3F1FE] dark:bg-sky-950/50 ring-2 ring-inset ring-[#155A9C] dark:ring-sky-300 shadow-[inset_0_0_12px_rgba(25,118,210,0.12)]'
                                  : isSelected
                                  ? 'bg-[#E6F2FE] dark:bg-sky-950/45 ring-2 ring-inset ring-[#1976D2] dark:ring-sky-400 shadow-[inset_0_0_10px_rgba(25,118,210,0.10)]'
                                  : isToday
                                  ? 'bg-[#F0F7FF] dark:bg-sky-950/30 ring-2 ring-inset ring-[#1976D2]/60 dark:ring-sky-500/70'
                                  : !cell.isCurrentMonth
                                  ? isSunday
                                    ? 'bg-[#EAEFF6] dark:bg-slate-900/95'
                                    : isSaturday
                                    ? 'bg-[#EEF2F7] dark:bg-slate-900/95'
                                    : 'bg-[#F1F5F9] dark:bg-slate-900/95'
                                  : isSunday
                                  ? 'bg-[#E8F1FA] dark:bg-sky-950/35 hover:bg-[#DCEAF8] dark:hover:bg-sky-900/45'
                                  : isSaturday
                                  ? 'bg-[#EFF6FC] dark:bg-slate-800/55 hover:bg-[#E2EFFA] dark:hover:bg-slate-700/55'
                                  : 'bg-[#FFFFFF] dark:bg-[#162033] hover:bg-[#F5FAFF] dark:hover:bg-slate-800/75'
                              }`}
                            />
                          );
                        })}
                      </div>

                      {/* Layer 2: Flow Foreground (Dedicated Day Headers + Full-Name Event Lanes + Overflow) */}
                      <div className="relative z-10 pointer-events-none flex flex-col min-h-[92px] pb-2">
                        {/* Dedicated Day Header Strip */}
                        <div className="grid grid-cols-7">
                          {weekLayout.week.map((cell) => {
                            const dayLeaves = leavesByDayIso.get(cell.iso) || [];
                            const dow = cell.date.getDay();
                            const isSaturday = dow === 6;
                            const isSunday = dow === 0;
                            const isToday = cell.iso === todayIso;
                            const isSelected = cell.iso === selectedDayIso;
                            const isHovered = hoveredDayIso === cell.iso;
                            const dayHoliday = getHolidayForIso(cell.iso);
                            const holMeta = dayHoliday ? getHolidayVisualMeta(dayHoliday.reasonType) : null;
                            const HolIcon = holMeta?.icon;

                            return (
                              <div
                                key={`hdr-${cell.iso}`}
                                className={`h-9 px-2 flex items-center justify-between gap-1 border-r last:border-r-0 border-b border-t-2 ${
                                  isToday && isSelected
                                    ? `bg-[#155A9C] dark:bg-sky-800 ${dayHoliday && holMeta ? holMeta.headerTopBorder : 'border-t-[#155A9C]'} border-r-[#155A9C] border-b-[#0F4680]`
                                    : isToday
                                    ? `bg-[#1976D2] dark:bg-[#155A9C] ${dayHoliday && holMeta ? holMeta.headerTopBorder : 'border-t-[#1976D2]'} border-r-[#155A9C]/50 border-b-[#155A9C]`
                                    : dayHoliday && holMeta
                                    ? `${holMeta.headerBg} ${holMeta.headerTopBorder} ${isSelected ? 'border-r-[#1976D2]/60 ring-1 ring-inset ring-[#1976D2]/50' : 'border-r-[#D5E1ED] dark:border-slate-700'} ${holMeta.headerBottomBorder}`
                                    : isSelected
                                    ? 'bg-[#CBE4FF] dark:bg-sky-900/75 border-t-[#1976D2] border-r-[#1976D2]/60 border-b-[#90C2F7] dark:border-b-sky-700'
                                    : !cell.isCurrentMonth
                                    ? 'bg-[#E9EEF4]/85 dark:bg-slate-900/80 border-t-transparent border-r-[#D5E1ED] dark:border-slate-700 border-b-[#D5E1ED]/90 dark:border-b-slate-700/80'
                                    : isSunday
                                    ? 'bg-[#D6E7F7] dark:bg-sky-900/50 border-t-[#1976D2]/80 border-r-[#C6D8EC] dark:border-slate-700 border-b-[#C2D6EB] dark:border-b-slate-700'
                                    : isSaturday
                                    ? 'bg-[#E2EEF9] dark:bg-slate-800/85 border-t-[#64B5F6]/85 border-r-[#C6D8EC] dark:border-slate-700 border-b-[#C9DAEC] dark:border-b-slate-700'
                                    : 'bg-[#F5F9FD] dark:bg-slate-800/50 border-t-transparent border-r-[#D5E1ED] dark:border-slate-700 border-b-[#D5E1ED]/90 dark:border-b-slate-700/80'
                                }`}
                              >
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span
                                    className={`inline-flex items-center justify-center tabular-nums leading-none shrink-0 ${
                                      isToday && isSelected
                                        ? 'w-6 h-6 rounded-full bg-white text-[#155A9C] text-[13px] font-extrabold shadow-xs ring-2 ring-white/50'
                                        : isToday
                                        ? 'w-6 h-6 rounded-full bg-white text-[#1976D2] text-[13px] font-extrabold shadow-xs'
                                        : isSelected
                                        ? 'min-w-[24px] h-6 px-1.5 rounded-md bg-[#1976D2] text-white text-[13px] font-bold shadow-xs'
                                        : dayHoliday && holMeta
                                        ? `text-[13.5px] font-extrabold ${holMeta.dayText}`
                                        : !cell.isCurrentMonth
                                        ? 'text-[12.5px] font-semibold text-[#7E91A6] dark:text-slate-500'
                                        : isSunday
                                        ? 'text-[13.5px] font-bold text-[#0F4680] dark:text-sky-200'
                                        : isSaturday
                                        ? 'text-[13.5px] font-bold text-[#155A9C] dark:text-sky-300'
                                        : 'text-[13px] font-bold text-[#243447] dark:text-slate-100'
                                    }`}
                                  >
                                    {cell.date.getDate()}
                                  </span>
                                  {isToday ? (
                                    <span className="hidden xl:inline text-[10px] font-semibold text-white/95 whitespace-nowrap">
                                      Hôm nay
                                    </span>
                                  ) : dayHoliday && HolIcon && holMeta ? (
                                    <span
                                      className={`hidden xl:inline-flex items-center gap-0.5 text-[10px] font-bold whitespace-nowrap ${holMeta.dayText}`}
                                      title={dayHoliday.name}
                                    >
                                      <HolIcon className="w-3 h-3 shrink-0" />
                                      <span className="truncate max-w-[68px]">{holMeta.shortLabel}</span>
                                    </span>
                                  ) : null}
                                </div>

                                <div className="flex items-center gap-1 shrink-0">
                                  {dayLeaves.length > 0 && (
                                    <span
                                      className={`min-w-[20px] h-[18px] px-1.5 rounded-full text-[10.5px] font-bold tabular-nums inline-flex items-center justify-center ${
                                        isToday
                                          ? 'bg-white/25 text-white ring-1 ring-white/40'
                                          : isSelected
                                          ? 'bg-[#1976D2] text-white'
                                          : isSunday
                                          ? 'bg-[#1976D2]/18 dark:bg-sky-700/60 text-[#0F4680] dark:text-sky-100'
                                          : isSaturday
                                          ? 'bg-[#1976D2]/14 dark:bg-sky-800/60 text-[#155A9C] dark:text-sky-100'
                                          : 'bg-[#EAF3FC] dark:bg-slate-700 text-[#155A9C] dark:text-sky-200 border border-[#C6DAEE] dark:border-slate-600'
                                      }`}
                                      title={`${dayLeaves.length} cán bộ nghỉ`}
                                    >
                                      {dayLeaves.length}
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenCreateModal(cell.iso);
                                    }}
                                    title={`Đăng ký nghỉ ngày ${formatDateShortVN(cell.iso)}`}
                                    aria-label={`Đăng ký nghỉ ngày ${formatDateShortVN(cell.iso)}`}
                                    className={`pointer-events-auto p-0.5 rounded transition-opacity cursor-pointer focus-visible:opacity-100 ${
                                      isToday
                                        ? 'bg-white/20 hover:bg-white/35 text-white'
                                        : 'bg-white dark:bg-sky-900/70 border border-[#C6DAEE] dark:border-sky-700 text-[#1976D2] dark:text-sky-200 hover:bg-[#DCEEFF] dark:hover:bg-sky-800'
                                    } ${isHovered ? 'opacity-100' : 'opacity-0'}`}
                                  >
                                    <Plus className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        {/* Slim Hospital-Wide Holiday Banner Strip (only rendered when this week contains >=1 holiday) */}
                        {weekLayout.week.some((c) => Boolean(getHolidayForIso(c.iso))) && (
                          <div className="grid grid-cols-7 gap-x-1 px-1 pt-1.5 items-start">
                            {weekLayout.week.map((cell) => {
                              const dayHoliday = getHolidayForIso(cell.iso);
                              if (!dayHoliday) return <div key={`hol-empty-${cell.iso}`} />;
                              const holMeta = getHolidayVisualMeta(dayHoliday.reasonType);
                              const HolIcon = holMeta.icon;
                              return (
                                <div
                                  key={`hol-pill-${cell.iso}`}
                                  title={`Nghỉ toàn viện (${holMeta.label}): ${dayHoliday.name}${dayHoliday.note ? ` — ${dayHoliday.note}` : ''}${dayHoliday.symbolCode ? ` [Ký hiệu: ${dayHoliday.symbolCode}]` : ''}`}
                                  className={`pointer-events-auto px-1.5 py-1 rounded-md text-[10.5px] font-bold leading-snug flex items-start gap-1 ${holMeta.pillBg}`}
                                >
                                  <HolIcon className="w-3 h-3 shrink-0 mt-0.5" />
                                  <span className="break-normal [overflow-wrap:break-word] min-w-0">
                                    {dayHoliday.name}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {/* Continuous Spanning Lanes (items-start preserves full names without stretching adjacent bars) */}
                        {weekLayout.visibleLanes.length > 0 && (
                          <div className="px-1.5 space-y-1.5 pt-2">
                            {weekLayout.visibleLanes.map((lane, laneIdx) => (
                              <div
                                key={`week-${weekIdx}-lane-${laneIdx}`}
                                className="grid grid-cols-7 gap-x-1.5 items-start"
                              >
                                {lane.map((seg) => {
                                  const st = getLeaveVisualStyle(seg.leave);
                                  const dur = st.durationMeta;
                                  const StatusIcon = st.icon;
                                  const staff = profileByUserId.get(seg.leave.userId);
                                  const canEdit = canEditLeave(seg.leave);
                                  const roundedClasses = `${
                                    seg.continuesLeft ? 'rounded-l-none border-l-0' : 'rounded-l-md'
                                  } ${seg.continuesRight ? 'rounded-r-none border-r-0' : 'rounded-r-md'}`;

                                  return (
                                    <div
                                      key={`seg-${weekIdx}-${seg.leave.id}`}
                                      role="button"
                                      tabIndex={0}
                                      style={{
                                        gridColumn: `${seg.startCol + 1} / span ${seg.spanCols}`,
                                        gridRow: '1'
                                      }}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setSelectedDayIso(weekLayout.week[seg.startCol].iso);
                                        handleOpenDetailLeave(seg.leave);
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          setSelectedDayIso(weekLayout.week[seg.startCol].iso);
                                          handleOpenDetailLeave(seg.leave);
                                        }
                                      }}
                                      onMouseEnter={() => setHoveredDayIso(weekLayout.week[seg.startCol].iso)}
                                      title={`${seg.leave.userName}${staff?.room ? ` (${staff.room})` : ''} · ${seg.leave.leaveType} · ${formatDateShortVN(seg.leave.startDate)} → ${formatDateShortVN(seg.leave.endDate)} (${seg.leave.totalDays} ngày · ${dur.periodFull}) · ${st.label}`}
                                      className={`pointer-events-auto min-h-[28px] px-1.5 py-1 border shadow-[0_1px_2px_rgba(15,23,42,0.04)] text-[11px] leading-[1.25] flex items-start gap-1 text-left transition-colors cursor-pointer ${st.bar} ${roundedClasses}`}
                                    >
                                      <StatusIcon className={`w-3.5 h-3.5 shrink-0 mt-[1px] ${st.textClass}`} />
                                      {seg.spanCols === 1 ? (
                                        <div className="min-w-0 flex-1 space-y-0.5">
                                          <div className="flex items-start justify-between gap-0.5">
                                            <span
                                              className={`font-semibold whitespace-normal break-words min-w-0 flex-1 ${
                                                st.isRejected ? 'line-through' : ''
                                              }`}
                                            >
                                              {seg.leave.userName}
                                            </span>
                                            {canEdit && (
                                              <button
                                                type="button"
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  onOpenEditModal?.(seg.leave);
                                                }}
                                                title={`Chỉnh sửa đơn nghỉ của ${seg.leave.userName}`}
                                                aria-label={`Chỉnh sửa đơn nghỉ của ${seg.leave.userName}`}
                                                className="shrink-0 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/15 opacity-75 hover:opacity-100 transition-opacity cursor-pointer"
                                              >
                                                <Pencil className="w-3 h-3" />
                                              </button>
                                            )}
                                          </div>
                                          {(seg.leave.leaveType !== 'Nghỉ không lương' || dur.isHalfDay) && (
                                            <div className="flex flex-wrap items-center gap-1 text-[10px]">
                                              {seg.leave.leaveType !== 'Nghỉ không lương' && (
                                                <span className={`font-medium ${st.subText}`}>
                                                  {st.shortTypeLabel}
                                                </span>
                                              )}
                                              {dur.isHalfDay && (
                                                <span className={`px-1 py-0 rounded font-bold text-[9px] ${dur.badgeClass}`}>
                                                  {dur.periodShort}
                                                </span>
                                              )}
                                            </div>
                                          )}
                                        </div>
                                      ) : (
                                        <div className="min-w-0 flex-1 flex items-start justify-between gap-1">
                                          <div className="min-w-0 flex-1 flex flex-wrap items-center gap-x-1 gap-y-0.5">
                                            <span
                                              className={`font-bold whitespace-normal break-words ${
                                                st.isRejected ? 'line-through' : ''
                                              }`}
                                            >
                                              {seg.leave.userName}
                                            </span>
                                            {seg.leave.leaveType !== 'Nghỉ không lương' && (
                                              <span className={`font-medium hidden sm:inline ${st.subText}`}>
                                                · {seg.leave.leaveType} ({seg.leave.totalDays}N)
                                              </span>
                                            )}
                                            {dur.isHalfDay && (
                                              <span className={`px-1.5 py-0 rounded font-bold text-[10px] shrink-0 ${dur.badgeClass}`}>
                                                {dur.periodShort}
                                              </span>
                                            )}
                                            {seg.spanCols >= 3 && staff?.room && (
                                              <span className={`font-medium hidden md:inline ${st.subText}`}>
                                                · {staff.room}
                                              </span>
                                            )}
                                          </div>
                                          {canEdit && (
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                onOpenEditModal?.(seg.leave);
                                              }}
                                              title={`Chỉnh sửa đơn nghỉ của ${seg.leave.userName}`}
                                              aria-label={`Chỉnh sửa đơn nghỉ của ${seg.leave.userName}`}
                                              className="shrink-0 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/15 opacity-75 hover:opacity-100 transition-opacity cursor-pointer"
                                            >
                                              <Pencil className="w-3 h-3" />
                                            </button>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Overflow Row */}
                        {weekLayout.hasAnyOverflow && (
                          <div className="grid grid-cols-7 px-1.5 pt-1.5">
                            {weekLayout.week.map((cell, colIdx) => {
                              const hiddenCount = weekLayout.hiddenByCol[colIdx] || 0;
                              return (
                                <div key={`ovf-${cell.iso}`} className="px-1">
                                  {hiddenCount > 0 && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setExpandedDayIso(cell.iso);
                                      }}
                                      className="pointer-events-auto text-left text-[11px] font-semibold text-[#1976D2] dark:text-blue-400 hover:underline cursor-pointer whitespace-nowrap"
                                    >
                                      +{hiddenCount} lượt khác
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* VIEW 2: WEEK SHIFT & COVERAGE VIEW */}
          {calendarView === 'week' && (() => {
            const weekStartCell = weekDays[0];
            const weekEndCell = weekDays[6];
            const isoWeekNum = weekStartCell ? getISOWeekNumber(weekStartCell.date) : 1;
            const isCurrentWeek = weekDays.some((c) => c.iso === todayIso);
            const weekUniqueLeaves = new Map<string, LeaveRequest>();
            weekDays.forEach((cell) => {
              (leavesByDayIso.get(cell.iso) || []).forEach((req) => {
                weekUniqueLeaves.set(req.id, req);
              });
            });
            const weekUniqueCount = weekUniqueLeaves.size;
            let weekPendingCount = 0;
            weekUniqueLeaves.forEach((req) => {
              if (req.status === 'Chờ duyệt') weekPendingCount += 1;
            });

            return (
              <div className="border border-[#B8CCE0] dark:border-slate-700 rounded-xl overflow-hidden bg-white dark:bg-[#162033] shadow-xs">
                {/* Week Summary Header Bar (harmonized with Month View week cards) */}
                <div
                  className={`px-3.5 py-2 border-b flex flex-wrap items-center justify-between gap-2 text-xs ${
                    isCurrentWeek
                      ? 'bg-[#DCEEFF] dark:bg-sky-900/60 border-b-[#9CC7F2] dark:border-b-sky-700 text-[#0F4680] dark:text-sky-100'
                      : 'bg-[#F0F5FB] dark:bg-slate-800/90 border-b-[#D5E1ED] dark:border-b-slate-700 text-[#475569] dark:text-slate-300'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="font-bold whitespace-nowrap tabular-nums text-[#155A9C] dark:text-sky-200">
                      Tuần {isoWeekNum}
                    </span>
                    <span className="opacity-45" aria-hidden="true">·</span>
                    <span className="tabular-nums whitespace-nowrap font-medium text-[#475569] dark:text-slate-300">
                      {weekStartCell ? formatDateCompactVN(weekStartCell.iso) : ''}
                      {' – '}
                      {weekEndCell ? formatDateCompactVN(weekEndCell.iso) : ''}
                    </span>
                    {isCurrentWeek && (
                      <span className="px-1.5 py-0.5 rounded bg-[#1976D2] text-white text-[10px] font-semibold leading-none whitespace-nowrap">
                        Tuần này
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-3 text-[11px] font-semibold tabular-nums shrink-0">
                    <span className="text-[#718096] dark:text-slate-400 font-normal hidden sm:inline xl:hidden">
                      Cuộn ngang để xem đủ 7 ngày
                    </span>
                    {weekPendingCount > 0 && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200 whitespace-nowrap">
                        <Clock className="w-3 h-3 shrink-0" />
                        {weekPendingCount} chờ duyệt
                      </span>
                    )}
                    <span
                      className={`whitespace-nowrap ${
                        weekUniqueCount > 0
                          ? 'text-[#155A9C] dark:text-sky-300'
                          : 'text-[#7E91A6] dark:text-slate-400'
                      }`}
                    >
                      {weekUniqueCount > 0 ? `${weekUniqueCount} lượt nghỉ` : 'Đủ quân số'}
                    </span>
                  </div>
                </div>

                {/* Scrollable 7-Column Week Grid */}
                <div className="overflow-x-auto overflow-y-auto max-h-[calc(100vh-14rem)] custom-scrollbar">
                  <div className="grid grid-cols-7 min-w-[1120px]">
                    {weekDays.map((cell, idx) => {
                      const dayLeaves = leavesByDayIso.get(cell.iso) || [];
                      const isToday = cell.iso === todayIso;
                      const isSelected = cell.iso === selectedDayIso;
                      const isSaturday = idx === 5;
                      const isSunday = idx === 6;
                      const dayHoliday = getHolidayForIso(cell.iso);
                      const holMeta = dayHoliday ? getHolidayVisualMeta(dayHoliday.reasonType) : null;
                      const HolIcon = holMeta?.icon;

                      return (
                        <div
                          key={cell.iso}
                          onClick={() => handleSelectDay(cell.iso)}
                          className={`min-w-0 border-r last:border-r-0 border-[#D5E1ED] dark:border-slate-700 flex flex-col min-h-[340px] cursor-pointer transition-colors ${
                            dayHoliday && holMeta
                              ? isSelected
                                ? `${holMeta.cellBg} ring-2 ring-inset ring-[#1976D2] dark:ring-sky-400`
                                : isToday
                                ? `${holMeta.cellBg} ring-1 ring-inset ring-[#1976D2]/60`
                                : holMeta.cellBg
                              : isSelected
                              ? 'bg-[#E6F2FE]/80 dark:bg-sky-950/35 ring-2 ring-inset ring-[#1976D2] dark:ring-sky-400'
                              : isToday
                              ? 'bg-[#F0F7FF] dark:bg-sky-950/25 ring-1 ring-inset ring-[#1976D2]/60'
                              : isSunday
                              ? 'bg-[#E8F1FA] dark:bg-sky-950/30'
                              : isSaturday
                              ? 'bg-[#EFF6FC] dark:bg-slate-800/50'
                              : 'bg-white dark:bg-[#162033]'
                          }`}
                        >
                          {/* Sticky Column Header */}
                          <div
                            className={`sticky top-0 z-10 px-2.5 py-2 border-b border-t-[3px] flex items-center justify-between gap-1.5 ${
                              isToday && isSelected
                                ? `bg-[#155A9C] text-white ${dayHoliday && holMeta ? holMeta.headerTopBorder : 'border-t-transparent'} border-b-[#0F4680]`
                                : isToday
                                ? `bg-[#1976D2] text-white ${dayHoliday && holMeta ? holMeta.headerTopBorder : 'border-t-transparent'} border-b-[#155A9C]`
                                : dayHoliday && holMeta
                                ? `${holMeta.headerBg} ${holMeta.headerTopBorder} ${holMeta.headerBottomBorder}`
                                : isSelected
                                ? 'bg-[#CBE4FF] dark:bg-sky-900/75 border-t-transparent border-b-[#90C2F7]'
                                : isSunday
                                ? 'bg-[#D6E7F7] dark:bg-sky-900/50 border-t-[#1976D2] border-b-[#D5E1ED] dark:border-b-slate-700'
                                : isSaturday
                                ? 'bg-[#E2EEF9] dark:bg-slate-700/70 border-t-[#64B5F6] border-b-[#D5E1ED] dark:border-b-slate-700'
                                : 'bg-[#EAF3FC] dark:bg-slate-800/90 border-t-transparent border-b-[#D5E1ED] dark:border-b-slate-700'
                            }`}
                          >
                            <div className="min-w-0">
                              <div
                                className={`text-xs font-bold leading-tight whitespace-nowrap ${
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
                                    : 'text-[#243447] dark:text-slate-100'
                                }`}
                              >
                                {WEEKDAY_LABELS[idx]}
                              </div>
                              <div
                                className={`text-[11px] tabular-nums whitespace-nowrap flex items-center gap-1 mt-0.5 ${
                                  isToday
                                    ? 'text-white/95'
                                    : dayHoliday && holMeta
                                    ? `${holMeta.dayText} opacity-85`
                                    : 'text-[#66788A] dark:text-slate-300'
                                }`}
                              >
                                <span>{formatDateCompactVN(cell.iso)}</span>
                                {isToday && (
                                  <span className="px-1 py-0 rounded bg-white/20 text-white text-[9.5px] font-semibold leading-tight">
                                    Hôm nay
                                  </span>
                                )}
                              </div>
                            </div>
                            <span
                              className={`min-w-[20px] h-[19px] px-1.5 rounded-full text-[10.5px] font-bold tabular-nums inline-flex items-center justify-center shrink-0 ${
                                isToday
                                  ? 'bg-white/25 text-white'
                                  : isSelected
                                  ? 'bg-[#1976D2] text-white'
                                  : 'bg-white/85 dark:bg-slate-700 text-[#155A9C] dark:text-sky-200'
                              }`}
                            >
                              {dayLeaves.length}
                            </span>
                          </div>

                          {/* Cards */}
                          <div className="flex-1 p-1.5 space-y-2 min-w-0">
                            {dayHoliday && holMeta && HolIcon && (
                              <div
                                title={`Nghỉ toàn viện (${holMeta.label}): ${dayHoliday.name}${dayHoliday.note ? ` — ${dayHoliday.note}` : ''}`}
                                className={`px-2 py-1.5 rounded-lg text-[11px] space-y-0.5 ${holMeta.bannerBg}`}
                              >
                                <div className="flex items-start gap-1.5 font-bold leading-snug">
                                  <HolIcon className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                  <span className="break-normal [overflow-wrap:break-word] min-w-0">
                                    {dayHoliday.name}
                                  </span>
                                </div>
                                <div className="text-[10px] opacity-80 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                                  <span>{holMeta.shortLabel}</span>
                                  {dayHoliday.symbolCode && (
                                    <span className="font-semibold">· {dayHoliday.symbolCode}</span>
                                  )}
                                </div>
                                {dayHoliday.note && (
                                  <div className="text-[10px] opacity-80 leading-snug break-normal [overflow-wrap:break-word]">
                                    {dayHoliday.note}
                                  </div>
                                )}
                              </div>
                            )}
                            {dayLeaves.length === 0 ? (
                              <div className="h-full min-h-[120px] flex items-center justify-center px-2">
                                <div className="w-full py-5 px-2 rounded-lg border border-dashed border-[#D5E1ED] dark:border-slate-700/80 text-center">
                                  <span className="text-[11px] font-medium text-[#7E91A6] dark:text-slate-400">
                                    {dayHoliday ? 'Ngày nghỉ toàn viện' : 'Đủ quân số trực'}
                                  </span>
                                </div>
                              </div>
                            ) : (
                              dayLeaves.map((leave) => {
                                const st = getLeaveVisualStyle(leave);
                                const dur = st.durationMeta;
                                const StatusIcon = st.icon;
                                const staff = profileByUserId.get(leave.userId);
                                const canEdit = canEditLeave(leave);
                                const activeSub = filterActiveStaffDisplayName(
                                  leave.substituteUserName,
                                  inactiveStaff.names
                                );
                                const range = toRangeIso(leave);
                                const isMultiDay = Boolean(range && range.startIso !== range.endIso);
                                const deptLabel =
                                  staff?.room || staff?.departmentSection || leave.userRole;

                                return (
                                  <div
                                    key={`${cell.iso}-${leave.id}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleOpenDetailLeave(leave);
                                    }}
                                    className={`px-2.5 py-2 rounded-lg border text-xs space-y-1.5 cursor-pointer transition-all hover:shadow-xs min-w-0 ${st.bar}`}
                                  >
                                    {/* Row 1: Avatar + Status + Quick Edit Pencil */}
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
                                          <StatusIcon className="w-3 h-3 shrink-0" />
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
                                          title={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                                          aria-label={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                                          className="shrink-0 w-6 h-6 rounded-md flex items-center justify-center hover:bg-black/10 dark:hover:bg-white/15 opacity-75 hover:opacity-100 transition-opacity cursor-pointer"
                                        >
                                          <Pencil className="w-3 h-3" />
                                        </button>
                                      )}
                                    </div>

                                    {/* Row 2: Full Horizontal Employee Name (100% card width — zero vertical letter wrapping) */}
                                    <div className="space-y-0.5 min-w-0">
                                      <div
                                        className={`text-[12.5px] font-bold leading-snug break-normal [overflow-wrap:break-word] ${
                                          st.isRejected ? 'line-through opacity-75' : ''
                                        }`}
                                      >
                                        {leave.userName}
                                      </div>
                                      {deptLabel && (
                                        <div className="text-[11px] opacity-80 leading-tight break-normal [overflow-wrap:break-word]">
                                          {deptLabel}
                                        </div>
                                      )}
                                    </div>

                                    {/* Row 3: Leave Type + Duration + Half-Day Badge */}
                                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] font-medium opacity-95 pt-1 border-t border-black/5 dark:border-white/10">
                                      <span className="leading-tight">
                                        {leave.leaveType !== 'Nghỉ không lương' ? `${leave.leaveType} · ` : ''}
                                        <span className="tabular-nums font-semibold">
                                          {leave.totalDays || 1} ngày
                                        </span>
                                      </span>
                                      {dur.isHalfDay && (
                                        <span
                                          className={`px-1.5 py-0.5 rounded font-bold text-[10px] leading-none whitespace-nowrap ${dur.badgeClass}`}
                                        >
                                          {dur.periodShort}
                                        </span>
                                      )}
                                    </div>

                                    {/* Row 4: Multi-Day Date Range */}
                                    {isMultiDay && (
                                      <div className="text-[10.5px] opacity-75 tabular-nums leading-tight">
                                        {formatDateCompactVN(leave.startDate)} → {formatDateCompactVN(leave.endDate)}
                                      </div>
                                    )}

                                    {/* Row 5: Substitute Staff */}
                                    {activeSub && (
                                      <div
                                        className="text-[11px] opacity-85 leading-snug break-normal [overflow-wrap:break-word]"
                                        title={`Trực thay: ${activeSub}`}
                                      >
                                        <span className="opacity-75">Thay:</span>{' '}
                                        <span className="font-medium">{activeSub}</span>
                                      </div>
                                    )}

                                    {/* Row 6: Quick Approve/Reject Actions */}
                                    {canApproveLeave && leave.status === 'Chờ duyệt' && (
                                      <div
                                        className="flex items-center gap-1 pt-1.5 border-t border-amber-300/60 dark:border-amber-800/60"
                                        onClick={(e) => e.stopPropagation()}
                                      >
                                        <button
                                          type="button"
                                          onClick={() => triggerQuickApprove(leave)}
                                          className="flex-1 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[11px] font-semibold transition-colors cursor-pointer"
                                        >
                                          Duyệt
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => onApproveLeave(leave.id, 'Từ chối')}
                                          className="flex-1 py-1 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded text-[11px] font-semibold transition-colors cursor-pointer"
                                        >
                                          Từ chối
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>

                          {/* Quick Add Footer */}
                          <div className="p-1.5 border-t border-[#E6EEF6] dark:border-slate-800">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenCreateModal(cell.iso);
                              }}
                              className="w-full py-1.5 rounded-lg text-[11px] font-semibold text-[#718096] dark:text-slate-400 hover:text-[#1976D2] dark:hover:text-blue-400 hover:bg-[#EAF4FF] dark:hover:bg-blue-950/40 flex items-center justify-center gap-1 transition-colors cursor-pointer"
                            >
                              <Plus className="w-3 h-3" />
                              <span>Đăng ký</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })()}

          {/* VIEW 3: STAFF ROSTER TIMELINE MATRIX (MONTHLY) */}
          {calendarView === 'roster' && (
            <div className="border border-[#CBD5E1] dark:border-slate-700 rounded-xl overflow-hidden bg-white dark:bg-[#162033]">
              <div className="px-4 py-2.5 bg-[#EAF2FA] dark:bg-slate-800 border-b border-[#DFE7F0] dark:border-slate-700 flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-[#155A9C] dark:text-slate-100">
                  Bảng phân bổ nghỉ phép theo từng cán bộ ({rosterStaffList.length} nhân sự)
                </span>
                <label className="inline-flex items-center gap-2 text-[#475569] dark:text-slate-200 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={rosterOnlyWithLeaves}
                    onChange={(e) => setRosterOnlyWithLeaves(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-600 text-[#1976D2] focus:ring-[#1976D2] cursor-pointer"
                  />
                  <span>Chỉ hiển thị cán bộ có lịch nghỉ trong tháng</span>
                </label>
              </div>

              <div className="overflow-x-auto custom-scrollbar">
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="bg-[#EAF2FA] dark:bg-slate-800 border-b border-[#DFE7F0] dark:border-slate-700">
                      <th className="sticky left-0 z-20 bg-[#EAF2FA] dark:bg-slate-800 text-left px-2.5 md:px-3 py-2 font-bold text-[#155A9C] dark:text-slate-100 min-w-[140px] md:min-w-[210px] border-r border-[#DFE7F0] dark:border-slate-700">
                        Cán bộ / Phòng chuyên môn
                      </th>
                      {currentMonthDays.map((cell) => {
                        const jsDay = cell.date.getDay();
                        const shortIdx = jsDay === 0 ? 6 : jsDay - 1;
                        const isSaturday = jsDay === 6;
                        const isSunday = jsDay === 0;
                        const isToday = cell.iso === todayIso;
                        const isSelected = cell.iso === selectedDayIso;
                        const dayHoliday = getHolidayForIso(cell.iso);
                        const holMeta = dayHoliday ? getHolidayVisualMeta(dayHoliday.reasonType) : null;
                        return (
                          <th
                            key={`roster-h-${cell.iso}`}
                            onClick={() => handleSelectDay(cell.iso)}
                            title={
                              dayHoliday && holMeta
                                ? `Nghỉ toàn viện (${holMeta.label}): ${dayHoliday.name}${dayHoliday.note ? ` — ${dayHoliday.note}` : ''}`
                                : undefined
                            }
                            className={`min-w-[30px] py-1.5 px-0.5 text-center border-r last:border-r-0 border-[#D5E1ED] dark:border-slate-700 cursor-pointer tabular-nums ${
                              isToday && isSelected
                                ? 'bg-[#155A9C] text-white'
                                : dayHoliday && holMeta
                                ? `${holMeta.rosterHeaderBg} ${isSelected ? 'ring-1 ring-inset ring-[#1976D2]' : ''}`
                                : isSelected
                                ? 'bg-[#CBE4FF] text-[#155A9C] ring-1 ring-inset ring-[#1976D2]'
                                : isToday
                                ? 'bg-[#1976D2] text-white'
                                : isSunday
                                ? 'bg-[#D4E5F7] dark:bg-sky-900/55 text-[#0F4680] dark:text-sky-200'
                                : isSaturday
                                ? 'bg-[#DFECFA] dark:bg-slate-700/75 text-[#155A9C] dark:text-sky-200'
                                : 'text-[#243447] dark:text-slate-200'
                            }`}
                          >
                            <div className="text-[10px] font-medium opacity-90">{WEEKDAY_SHORT[shortIdx]}</div>
                            <div className="text-[11px] font-bold">{cell.date.getDate()}</div>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-700">
                    {rosterStaffList.length === 0 ? (
                      <tr>
                        <td colSpan={currentMonthDays.length + 1} className="py-10 text-center text-slate-600 dark:text-slate-300">
                          Không có nhân sự phù hợp bộ lọc trong tháng này.
                        </td>
                      </tr>
                    ) : (
                      rosterStaffList.map((staff) => {
                        const staffLeaves = filteredRequests.filter(
                          (r) =>
                            r.userId === staff.userId ||
                            (r.userName || '').trim().toLowerCase() === staff.fullName.trim().toLowerCase()
                        );
                        return (
                          <tr
                            key={`roster-row-${staff.userId}`}
                            className="hover:bg-[#EAF4FF]/50 dark:hover:bg-slate-800/60 transition-colors"
                          >
                            <td className="sticky left-0 z-10 bg-white dark:bg-[#162033] px-2.5 md:px-3 py-2 border-r border-[#DFE7F0] dark:border-slate-700">
                              <div className="font-semibold text-slate-900 dark:text-white truncate max-w-[125px] md:max-w-[195px]">
                                {staff.fullName}
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-300 truncate max-w-[125px] md:max-w-[195px]">
                                {staff.room || staff.departmentSection || staff.title}
                              </div>
                            </td>
                            {currentMonthDays.map((cell) => {
                              const matched = staffLeaves.find((r) => doesLeaveCoverDate(r, cell.iso));
                              const isToday = cell.iso === todayIso;
                              const isSelected = cell.iso === selectedDayIso;
                              if (matched) {
                                const st = getLeaveVisualStyle(matched);
                                const cellMeta = st.matrixCellForDate(cell.iso);
                                return (
                                  <td
                                    key={`rc-${staff.userId}-${cell.iso}`}
                                    className="p-0.5 border-r last:border-r-0 border-[#DFE7F0] dark:border-slate-700 text-center"
                                  >
                                    <button
                                      type="button"
                                      onClick={() => handleOpenDetailLeave(matched)}
                                      title={`${staff.fullName} · ${matched.leaveType} (${cellMeta.isDateHalf ? st.durationMeta.periodFull : 'Cả ngày'} · ${st.label}) · ${formatDateShortVN(matched.startDate)} → ${formatDateShortVN(matched.endDate)}`}
                                      className={`w-full h-7 rounded text-[10px] font-bold flex items-center justify-center transition-colors cursor-pointer ${cellMeta.className}`}
                                    >
                                      {cellMeta.symbolText}
                                    </button>
                                  </td>
                                );
                              }
                              const dayHoliday = getHolidayForIso(cell.iso);
                              const holMeta = dayHoliday ? getHolidayVisualMeta(dayHoliday.reasonType) : null;
                              return (
                                <td
                                  key={`rc-${staff.userId}-${cell.iso}`}
                                  onClick={() => handleSelectDay(cell.iso)}
                                  onDoubleClick={() => onOpenCreateModal(cell.iso)}
                                  title={
                                    dayHoliday && holMeta
                                      ? `${staff.fullName} · Ngày ${formatDateShortVN(cell.iso)} — Nghỉ toàn viện (${holMeta.shortLabel}): ${dayHoliday.name}`
                                      : `${staff.fullName} · Ngày ${formatDateShortVN(cell.iso)} (Nhấn đúp để đăng ký nghỉ)`
                                  }
                                  className={`border-r last:border-r-0 border-[#D5E1ED] dark:border-slate-700 h-8 cursor-pointer ${
                                    dayHoliday && holMeta
                                      ? `${holMeta.rosterCellBg} ${isSelected ? 'ring-1 ring-inset ring-[#1976D2]' : ''}`
                                      : isSelected
                                      ? 'bg-[#DCEEFF] dark:bg-sky-900/50'
                                      : isToday
                                      ? 'bg-[#EAF4FF] dark:bg-sky-950/40'
                                      : cell.date.getDay() === 0
                                      ? 'bg-[#E8F1FA] dark:bg-sky-950/30'
                                      : cell.date.getDay() === 6
                                      ? 'bg-[#EFF6FC] dark:bg-slate-800/55'
                                      : ''
                                  }`}
                                />
                              );
                            })}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Compact Footer Legend */}
          <div className="flex flex-col gap-2 text-xs text-[#475569] dark:text-slate-300 px-1 pt-0.5">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5">
                <span className="font-semibold text-[#263445] dark:text-slate-200">Loại nghỉ:</span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500 border border-emerald-600" />
                  <span>Phép năm (P)</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-sky-500 border border-sky-600" />
                  <span>Học tập / CME (HT)</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-amber-500 border border-amber-600" />
                  <span>Nghỉ ốm (Ô)</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-purple-500 border border-purple-600" />
                  <span>Thai sản (TS)</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-[#1976D2] border border-[#155A9C]" />
                  <span>Không lương (KL)</span>
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3.5 h-2.5 rounded-xs bg-rose-100 border border-rose-500" />
                  <span>Nghỉ lễ / Tết toàn viện</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3.5 h-2.5 rounded-xs bg-amber-100 border border-amber-500" />
                  <span>Mất điện / sự cố toàn viện</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3.5 h-2.5 rounded-xs bg-emerald-100 border border-emerald-500" />
                  <span>Cả ngày (viền liền)</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3.5 h-2.5 rounded-xs bg-indigo-50 border border-dashed border-indigo-500" />
                  <span>Nửa ngày (nét đứt · ½ Sáng / ½ Chiều)</span>
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-4">
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>Đã phê duyệt</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span>Chờ duyệt</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
                  <span>Từ chối</span>
                </span>
              </div>

              <span className="text-[#475569] dark:text-slate-300">
                Nhấn biểu tượng bút cạnh tên để sửa nhanh · Nhấn ngày xem chi tiết · Nhấn đúp hoặc + để đăng ký
              </span>
            </div>
          </div>
        </div>

        {/* RIGHT: DOCKED DAY COVERAGE & APPROVAL INSPECTOR PANEL */}
        <aside
          className={`border border-[#D5E1ED] dark:border-slate-700 rounded-xl bg-white dark:bg-[#162033] overflow-hidden shadow-xs flex flex-col ${
            calendarView === 'week' ? '' : 'xl:sticky xl:top-3 xl:max-h-[calc(100vh-6rem)]'
          }`}
        >
          {/* Selected Date Header */}
          <div className="shrink-0 px-4 py-3 bg-[#EAF3FC] dark:bg-slate-800 border-b border-[#D5E1ED] dark:border-slate-700 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-[#66788A] dark:text-slate-300">
                {getWeekdayLabelVN(selectedDayIso)}
                {selectedDayIso === todayIso ? ' · Hôm nay' : ''}
              </div>
              <h4 className="text-sm font-bold text-[#155A9C] dark:text-white tabular-nums">
                Ngày {formatDateShortVN(selectedDayIso)}
              </h4>
            </div>

            <button
              type="button"
              onClick={() => onOpenCreateModal(selectedDayIso)}
              className="px-3 py-1.5 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg text-xs font-semibold flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Đăng ký</span>
            </button>
          </div>

          <div className="flex-1 overflow-y-auto custom-scrollbar">
          {/* Hospital-Wide Holiday Banner for Selected Date */}
          {(() => {
            const selHol = getHolidayForIso(selectedDayIso);
            if (!selHol) return null;
            const selHolMeta = getHolidayVisualMeta(selHol.reasonType);
            const SelHolIcon = selHolMeta.icon;
            return (
              <div className={`mx-3.5 mt-3.5 p-3 rounded-lg text-xs flex items-start gap-2.5 ${selHolMeta.bannerBg}`}>
                <SelHolIcon className="w-4 h-4 shrink-0 mt-0.5" />
                <div className="min-w-0 space-y-0.5 leading-snug">
                  <div className="font-bold flex flex-wrap items-center gap-1.5">
                    <span>{selHol.name}</span>
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-white/70 dark:bg-black/25">
                      <CalendarOff className="w-3 h-3" />
                      {selHolMeta.shortLabel}
                    </span>
                  </div>
                  <div className="text-[11px] opacity-85 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span>{formatHolidayDateRangeLabel(selHol)}</span>
                    {selHol.symbolCode && (
                      <span className="font-semibold">· Ký hiệu: {selHol.symbolCode}</span>
                    )}
                  </div>
                  {selHol.note && (
                    <div className="text-[11px] opacity-85 break-words">{selHol.note}</div>
                  )}
                </div>
              </div>
            );
          })()}
          {/* Room Overlap Clinical Warning */}
          {selectedDayRoomWarnings.length > 0 && (
            <div className="mx-3.5 mt-3.5 p-3 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/80 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5 leading-snug">
                <div className="font-semibold">Lưu ý quân số phòng chuyên môn</div>
                <div className="text-[11px] opacity-90">
                  {selectedDayRoomWarnings.map((w) => `${w.room} (${w.count} người nghỉ)`).join(', ')}
                </div>
              </div>
            </div>
          )}

          {/* Selected Day Absences List */}
          <div className="p-3.5 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[#243447] dark:text-slate-200">
                Nhân sự nghỉ trong ngày
              </span>
              <span className="px-2 py-0.5 rounded-full bg-[#EAF3FC] dark:bg-sky-900/60 border border-[#C6DAEE] dark:border-sky-700 font-bold text-[#155A9C] dark:text-sky-200 text-[11px] tabular-nums">
                {selectedDayLeaves.length} lượt
              </span>
            </div>

            {selectedDayLeaves.length === 0 ? (
              <div className="py-6 px-3 rounded-lg border border-dashed border-[#D5E1ED] dark:border-slate-700 bg-[#F5F8FC]/60 dark:bg-slate-800/30 text-center space-y-2">
                <p className="text-xs text-[#66788A] dark:text-slate-400">
                  Không có cán bộ đăng ký nghỉ trong ngày {formatDateCompactVN(selectedDayIso)}. Toàn khoa đủ quân số trực.
                </p>
                <button
                  type="button"
                  onClick={() => onOpenCreateModal(selectedDayIso)}
                  className="text-xs font-semibold text-[#1976D2] dark:text-blue-400 hover:underline cursor-pointer"
                >
                  + Tạo đăng ký nghỉ cho ngày này
                </button>
              </div>
            ) : (
              <div
                className={
                  calendarView === 'week'
                    ? 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5 pr-0.5'
                    : 'space-y-2.5 pr-0.5'
                }
              >
                {selectedDayLeaves.map((leave) => {
                  const st = getLeaveVisualStyle(leave);
                  const dur = st.durationMeta;
                  const StatusIcon = st.icon;
                  const staff = profileByUserId.get(leave.userId);
                  const canEdit = canEditLeave(leave);
                  const activeSub = filterActiveStaffDisplayName(
                    leave.substituteUserName,
                    inactiveStaff.names
                  );

                  return (
                    <div
                      key={`insp-${leave.id}`}
                      onClick={() => handleOpenDetailLeave(leave)}
                      className={`p-3 rounded-lg border space-y-2 cursor-pointer transition-colors ${st.bar}`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span
                            className={`w-7 h-7 rounded-full text-[11px] font-bold flex items-center justify-center shrink-0 ${st.avatar}`}
                          >
                            {getInitials(leave.userName)}
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1 min-w-0">
                              <span className={`text-xs font-bold whitespace-normal break-words ${st.isRejected ? 'line-through' : ''}`}>
                                {leave.userName}
                              </span>
                              {canEdit && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenEditModal?.(leave);
                                  }}
                                  title={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                                  aria-label={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                                  className="shrink-0 p-1 rounded hover:bg-black/10 dark:hover:bg-white/15 opacity-75 hover:opacity-100 transition-opacity cursor-pointer"
                                >
                                  <Pencil className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                            <div className={`text-[11px] truncate ${st.subText}`}>
                              {formatUniqueUnitLabel([staff?.room || staff?.departmentSection, leave.userRole])}
                            </div>
                          </div>
                        </div>

                        <span className={`inline-flex items-center gap-1 text-[11px] font-semibold shrink-0 ${st.textClass}`}>
                          <StatusIcon className="w-3.5 h-3.5" />
                          <span>{st.label}</span>
                        </span>
                      </div>

                      <div className="text-[11px] space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold">
                            {leave.leaveType}
                          </span>
                          <span className="opacity-50" aria-hidden="true">·</span>
                          <span className="tabular-nums">
                            {formatDateCompactVN(leave.startDate)} → {formatDateCompactVN(leave.endDate)} ({leave.totalDays} ngày)
                          </span>
                          {dur.isHalfDay && (
                            <span className={`px-1.5 py-0 rounded font-bold text-[10px] ${dur.badgeClass}`}>
                              {dur.periodShort}
                            </span>
                          )}
                        </div>
                        {activeSub && (
                          <div className={st.subText}>
                            Trực thay: <span className="font-medium">{activeSub}</span>
                          </div>
                        )}
                        {leave.reason && (
                          <div className={`line-clamp-2 ${st.subText}`}>
                            Lý do: {leave.reason}
                          </div>
                        )}
                      </div>

                      {canApproveLeave && leave.status === 'Chờ duyệt' && (
                        <div
                          className="flex items-center gap-1.5 pt-1.5 border-t border-slate-200/70 dark:border-slate-700/70"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => triggerQuickApprove(leave)}
                            className="flex-1 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] font-semibold transition-colors flex items-center justify-center gap-1 cursor-pointer"
                          >
                            <Check className="w-3 h-3" /> Duyệt
                          </button>
                          <button
                            type="button"
                            onClick={() => onApproveLeave(leave.id, 'Từ chối')}
                            className="flex-1 py-1.5 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-semibold transition-colors flex items-center justify-center gap-1 cursor-pointer"
                          >
                            <X className="w-3 h-3" /> Từ chối
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Pending Queue inside Inspector */}
          {pendingQueue.length > 0 && (
            <div className="border-t border-slate-200 dark:border-slate-800 p-3.5 space-y-2.5 bg-amber-50/30 dark:bg-amber-950/15">
              <div className="flex items-center justify-between text-xs">
                <span className="font-bold text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" />
                  Hàng chờ phê duyệt
                </span>
                <span className="font-bold text-amber-700 dark:text-amber-300 tabular-nums">
                  {pendingQueue.length}
                </span>
              </div>

              <div className="space-y-2 max-h-60 overflow-y-auto custom-scrollbar">
                {pendingQueue.map((leave) => {
                  const st = getLeaveVisualStyle(leave);
                  const dur = st.durationMeta;
                  const canEdit = canEditLeave(leave);
                  return (
                    <div
                      key={`pq-${leave.id}`}
                      onClick={() => {
                        const range = toRangeIso(leave);
                        if (range) setSelectedDayIso(range.startIso);
                        handleOpenDetailLeave(leave);
                      }}
                      className={`p-2.5 rounded-lg border space-y-1.5 cursor-pointer transition-colors ${st.bar}`}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-1 min-w-0">
                          <span className="font-bold truncate">
                            {leave.userName}
                          </span>
                          {canEdit && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenEditModal?.(leave);
                              }}
                              title={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                              aria-label={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                              className="shrink-0 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/15 opacity-75 hover:opacity-100 cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                        <span className={`text-[11px] font-semibold shrink-0 ${st.subText}`}>
                          {leave.leaveType}
                        </span>
                      </div>
                      <div className={`flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums ${st.subText}`}>
                        <span>
                          {formatDateShortVN(leave.startDate)} → {formatDateShortVN(leave.endDate)} ({leave.totalDays}N)
                        </span>
                        {dur.isHalfDay && (
                          <span className={`px-1.5 py-0 rounded font-bold text-[10px] ${dur.badgeClass}`}>
                            {dur.periodShort}
                          </span>
                        )}
                      </div>
                      {canApproveLeave && (
                        <div
                          className="flex items-center gap-1.5 pt-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => triggerQuickApprove(leave)}
                            className="flex-1 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[11px] font-semibold cursor-pointer"
                          >
                            Duyệt
                          </button>
                          <button
                            type="button"
                            onClick={() => onApproveLeave(leave.id, 'Từ chối')}
                            className="flex-1 py-1 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded text-[11px] font-semibold cursor-pointer"
                          >
                            Từ chối
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          </div>
        </aside>
      </div>
      </div>{/* End Desktop & Tablet Calendar Workspace */}

      {/* Modal: Overflow Day List (+X lượt khác) */}
      {expandedDayIso && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-50 flex items-center justify-center p-4"
          onClick={() => setExpandedDayIso(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 w-full max-w-md max-h-[90vh] flex flex-col shadow-xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div>
                <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                  Danh sách nghỉ ngày {formatDateShortVN(expandedDayIso)}
                </h4>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                  Tổng {expandedDayLeaves.length} cán bộ đăng ký nghỉ
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExpandedDayIso(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-2 max-h-80 overflow-y-auto custom-scrollbar">
              {expandedDayLeaves.map((leave) => {
                const st = getLeaveVisualStyle(leave);
                const dur = st.durationMeta;
                const staff = profileByUserId.get(leave.userId);
                const canEdit = canEditLeave(leave);
                return (
                  <div
                    key={leave.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setExpandedDayIso(null);
                      handleOpenDetailLeave(leave);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setExpandedDayIso(null);
                        handleOpenDetailLeave(leave);
                      }
                    }}
                    className={`w-full text-left p-3 rounded-xl border text-xs space-y-1 transition-colors cursor-pointer ${st.bar}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className={`font-bold truncate ${st.isRejected ? 'line-through' : ''}`}>
                          {leave.userName}
                        </span>
                        {canEdit && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setExpandedDayIso(null);
                              onOpenEditModal?.(leave);
                            }}
                            title={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                            aria-label={`Chỉnh sửa đơn nghỉ của ${leave.userName}`}
                            className="shrink-0 p-1 rounded hover:bg-black/10 dark:hover:bg-white/15 opacity-75 hover:opacity-100 cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                      <span className={`font-semibold shrink-0 ${st.textClass}`}>{st.label}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 opacity-90">
                      <span>
                        {[staff?.room, leave.leaveType, `${formatDateShortVN(leave.startDate)} → ${formatDateShortVN(leave.endDate)} (${leave.totalDays}N)`]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                      {dur.isHalfDay && (
                        <span className={`px-1.5 py-0 rounded font-bold text-[10px] ${dur.badgeClass}`}>
                          {dur.periodShort}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 flex justify-between items-center bg-slate-50 dark:bg-slate-950/40">
              <button
                type="button"
                onClick={() => {
                  const dt = expandedDayIso;
                  setExpandedDayIso(null);
                  onOpenCreateModal(dt);
                }}
                className="px-3.5 py-2 bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Đăng ký thêm
              </button>
              <button
                type="button"
                onClick={() => setExpandedDayIso(null)}
                className="px-3.5 py-2 bg-white dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-200 rounded-lg text-xs font-semibold cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Leave Registration Detail & Approval */}
      {selectedLeave && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-50 flex items-center justify-center p-4"
          onClick={() => setSelectedLeave(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-800 w-full max-w-md max-h-[92vh] flex flex-col shadow-xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-800 bg-[#F4F7FB] dark:bg-slate-800/60 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-[#EAF4FF] dark:bg-blue-950/70 text-[#1976D2] dark:text-blue-400 flex items-center justify-center">
                  <CalendarIcon className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-[#263445] dark:text-white">
                    Chi Tiết Đăng Ký Nghỉ
                  </h4>
                  <p className="text-xs text-[#718096] dark:text-slate-400">
                    {selectedLeave.leaveType} · {selectedLeave.status}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedLeave(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 sm:p-5 space-y-3 text-xs overflow-y-auto flex-1">
              <div className="flex items-start justify-between gap-3 py-1.5 border-b border-[#DFE7F0] dark:border-slate-800">
                <span className="text-[#718096] dark:text-slate-400 flex items-center gap-1.5">
                  <User className="w-3.5 h-3.5" /> Cán bộ đăng ký:
                </span>
                <span className="font-bold text-[#263445] dark:text-white text-right">
                  {selectedLeave.userName} ({selectedLeave.userRole})
                </span>
              </div>

              {(() => {
                const staff = profileByUserId.get(selectedLeave.userId);
                const unitLabel = formatUniqueUnitLabel([staff?.room, staff?.departmentSection]);
                return unitLabel ? (
                  <div className="flex items-start justify-between gap-3 py-1.5 border-b border-[#DFE7F0] dark:border-slate-800">
                    <span className="text-[#718096] dark:text-slate-400 flex items-center gap-1.5">
                      <Building2 className="w-3.5 h-3.5" /> Phòng / Bộ phận:
                    </span>
                    <span className="font-semibold text-[#263445] dark:text-slate-200 text-right">
                      {unitLabel}
                    </span>
                  </div>
                ) : null;
              })()}

              <div className="flex items-start justify-between gap-3 py-1.5 border-b border-[#DFE7F0] dark:border-slate-800">
                <span className="text-[#718096] dark:text-slate-400">Thời gian nghỉ:</span>
                <div className="text-right space-y-1">
                  <span className="font-bold text-[#263445] dark:text-white tabular-nums block">
                    {formatDateShortVN(selectedLeave.startDate)} → {formatDateShortVN(selectedLeave.endDate)} ({selectedLeave.totalDays} ngày)
                  </span>
                  {getLeaveDurationMeta(selectedLeave).isHalfDay && (
                    <span className={`inline-block px-1.5 py-0.5 rounded font-bold text-[10px] ${getLeaveDurationMeta(selectedLeave).badgeClass}`}>
                      {getLeaveDurationMeta(selectedLeave).periodFull}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex items-start justify-between gap-3 py-1.5 border-b border-[#DFE7F0] dark:border-slate-800">
                <span className="text-[#718096] dark:text-slate-400">Hình thức nghỉ:</span>
                <span className="inline-flex items-center gap-1.5 font-semibold text-[#155A9C] dark:text-blue-300 text-right">
                  <span className={`w-2.5 h-2.5 rounded-full ${getLeaveTypePalette(selectedLeave.leaveType).dotClass}`} />
                  {selectedLeave.leaveType}
                </span>
              </div>

              <div className="flex items-start justify-between gap-3 py-1.5 border-b border-slate-100 dark:border-slate-800">
                <span className="text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <UserCheck className="w-3.5 h-3.5" /> Người trực thay:
                </span>
                <span className="font-semibold text-slate-800 dark:text-slate-200 text-right">
                  {filterActiveStaffDisplayName(selectedLeave.substituteUserName, inactiveStaff.names) || 'Chưa chỉ định'}
                </span>
              </div>

              <div className="py-1.5 space-y-1">
                <span className="text-slate-500 dark:text-slate-400 block">Lý do đăng ký:</span>
                <p className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 leading-relaxed">
                  {selectedLeave.reason || 'Không ghi lý do'}
                </p>
              </div>

              {canApproveLeave && selectedLeave.status === 'Chờ duyệt' && (
                <div className="pt-2 space-y-2">
                  <label className="flex items-start gap-2 p-2.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700 text-[11px] text-[#263445] dark:text-slate-200 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={detailSyncGoogleSheet}
                      onChange={(e) => setDetailSyncGoogleSheet(e.target.checked)}
                      className="mt-0.5 w-3.5 h-3.5 rounded border-slate-300 text-[#1976D2] cursor-pointer"
                    />
                    <span>
                      Đồng bộ lên sheet <strong>&ldquo;Lịch đăng ký nghỉ&rdquo;</strong> trong file{' '}
                      <strong>&ldquo;Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm {selectedLeave.startDate?.slice(0, 4) || anchorDate.getFullYear()}&rdquo;</strong>{' '}
                      (tự động xóa lịch cũ và cập nhật lịch mới, chia sẻ công khai có link).
                    </span>
                  </label>
                  {detailSyncGoogleSheet && !hasSyncChannelReady && (
                    <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 space-y-2 text-[11px] text-amber-800 dark:text-amber-200">
                      <div className="font-semibold">
                        Chưa gắn Apps Script Web App và chưa đăng nhập Google. Hãy chọn một trong hai cách để đồng bộ:
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setAppsScriptModalOpen(true)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Code2 className="w-3.5 h-3.5" />
                          <span>Cài Apps Script (Không cần ĐN Google)</span>
                        </button>
                        <GoogleSignInButton
                          compact
                          onClick={() => void onGoogleSignIn()}
                          loading={googleAuthState.isSigningIn}
                          label="Đăng nhập Google"
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {selectedLeave.approvedBy && (
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Người xử lý: <strong className="text-slate-700 dark:text-slate-300">{selectedLeave.approvedBy}</strong>
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {canApproveLeave && selectedLeave.status === 'Chờ duyệt' && (
                  <>
                    <button
                      type="button"
                      disabled={detailSyncGoogleSheet && !hasSyncChannelReady}
                      onClick={() => {
                        void onApproveLeave(selectedLeave.id, 'Đã phê duyệt', {
                          syncGoogleSheet: detailSyncGoogleSheet,
                        });
                        setSelectedLeave(null);
                      }}
                      className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" /> Duyệt
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void onApproveLeave(selectedLeave.id, 'Từ chối');
                        setSelectedLeave(null);
                      }}
                      className="px-3.5 py-2 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" /> Từ chối
                    </button>
                  </>
                )}

                {canEditLeave(selectedLeave) && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = selectedLeave;
                      setSelectedLeave(null);
                      onOpenEditModal?.(target);
                    }}
                    className="px-3 py-2 bg-[#EAF4FF] dark:bg-blue-950/60 hover:bg-blue-100 dark:hover:bg-blue-900/70 text-[#155A9C] dark:text-blue-300 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" /> Chỉnh sửa
                  </button>
                )}

                {(isAdmin || selectedLeave.userId === currentUserId) && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = selectedLeave;
                      setSelectedLeave(null);
                      setPendingDeleteConfirm({
                        leave: target,
                        syncGoogleSheet:
                          autoSyncGoogleSheet && target.status === 'Đã phê duyệt',
                      });
                    }}
                    className="px-3 py-2 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50 rounded-xl text-xs font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Xóa đơn
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => setSelectedLeave(null)}
                className="px-4 py-2 bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-semibold cursor-pointer ml-auto"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Confirmation for Manual Google Sheet Overwrite Sync */}
      {confirmManualSyncOpen && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-50 flex items-center justify-center p-4"
          onClick={() => setConfirmManualSyncOpen(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-800 w-full max-w-md shadow-xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-800 bg-[#F4F7FB] dark:bg-slate-800/60 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center">
                  <FileSpreadsheet className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-[#263445] dark:text-white">
                    Xác nhận cập nhật Google Sheet
                  </h4>
                  <p className="text-xs text-[#718096] dark:text-slate-400 tabular-nums">
                    Tháng {String(anchorDate.getMonth() + 1).padStart(2, '0')}/{anchorDate.getFullYear()}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setConfirmManualSyncOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs text-[#263445] dark:text-slate-200 leading-relaxed">
              <p>
                Hệ thống sẽ mở file Google Sheet{' '}
                <strong>
                  &ldquo;Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm {anchorDate.getFullYear()}&rdquo;
                </strong>{' '}
                (tự tạo nếu chưa có) và xử lý sheet{' '}
                <strong>&ldquo;Lịch đăng ký nghỉ&rdquo;</strong>:
              </p>
              <ul className="space-y-1.5 text-[#475569] dark:text-slate-300 list-disc pl-4">
                <li>
                  Tạo mới sheet <strong>&ldquo;Lịch đăng ký nghỉ&rdquo;</strong> nếu chưa có, hoặc giữ nguyên các sheet báo cáo tháng hiện tại.
                </li>
                <li>Bật chia sẻ công khai ở chế độ xem và đính kèm đường dẫn mở thẳng tới sheet.</li>
                <li>
                  <strong>Xóa lịch nghỉ cũ</strong> trên sheet này và{' '}
                  <strong>cập nhật lịch nghỉ đã duyệt</strong>{' '}
                  <strong>từ ngày hiện tại đến ngày nghỉ sau cùng đã đăng ký</strong>, với danh sách{' '}
                  <strong>Tên nhân viên theo cột dọc</strong> (Phòng/Bộ phận rút gọn) và thanh tiêu đề ngang{' '}
                  <strong>dd/mm (Thứ bên dưới)</strong>.
                </li>
              </ul>

              {!hasSyncChannelReady && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 space-y-2">
                  <div className="text-amber-900 dark:text-amber-200 font-semibold">
                    Chưa có kênh ghi Google Sheet. Bạn có thể cài Apps Script (dùng cho mọi tài khoản, không cần đăng nhập Google) hoặc đăng nhập Google:
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setAppsScriptModalOpen(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Code2 className="w-3.5 h-3.5" />
                      <span>Cài Apps Script (Không cần ĐN Google)</span>
                    </button>
                    <GoogleSignInButton
                      compact
                      onClick={() => void onGoogleSignIn()}
                      loading={googleAuthState.isSigningIn}
                      label="Đăng nhập Google"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-[#DFE7F0] dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmManualSyncOpen(false)}
                className="px-3.5 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-[#263445] dark:text-slate-200 cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={effectiveIsSyncingGoogleSheet || !hasSyncChannelReady}
                onClick={async () => {
                  const y = anchorDate.getFullYear();
                  const m = anchorDate.getMonth() + 1;
                  setConfirmManualSyncOpen(false);
                  await onSyncGoogleSheetNow(y, m);
                }}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Xác nhận xóa lịch cũ &amp; đồng bộ</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Confirmation when Approving while Auto-Sync Google Sheet is Enabled */}
      {pendingApproveConfirm && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-50 flex items-center justify-center p-4"
          onClick={() => setPendingApproveConfirm(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-800 w-full max-w-md shadow-xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-800 bg-[#F4F7FB] dark:bg-slate-800/60 flex items-center justify-between">
              <h4 className="text-sm font-bold text-[#263445] dark:text-white">
                Xác nhận phê duyệt &amp; đồng bộ Google Sheet
              </h4>
              <button
                type="button"
                onClick={() => setPendingApproveConfirm(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs text-[#263445] dark:text-slate-200">
              <p>
                Phê duyệt đơn nghỉ của <strong>{pendingApproveConfirm.leave.userName}</strong> (
                <span className="tabular-nums">
                  {formatDateShortVN(pendingApproveConfirm.leave.startDate)} →{' '}
                  {formatDateShortVN(pendingApproveConfirm.leave.endDate)} ·{' '}
                  {pendingApproveConfirm.leave.totalDays} ngày
                </span>
                ).
              </p>

              <label className="flex items-start gap-2 p-2.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={pendingApproveConfirm.syncGoogleSheet}
                  onChange={(e) =>
                    setPendingApproveConfirm((prev) =>
                      prev ? { ...prev, syncGoogleSheet: e.target.checked } : prev
                    )
                  }
                  className="mt-0.5 w-3.5 h-3.5 rounded border-slate-300 text-[#1976D2] cursor-pointer"
                />
                <span>
                  Tự động xóa lịch cũ và cập nhật lịch mới lên sheet{' '}
                  <strong>&ldquo;Lịch đăng ký nghỉ&rdquo;</strong> trong file{' '}
                  <strong>&ldquo;Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm {pendingApproveConfirm.leave.startDate?.slice(0, 4) || anchorDate.getFullYear()}&rdquo;</strong>.
                </span>
              </label>

              {pendingApproveConfirm.syncGoogleSheet && !hasSyncChannelReady && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 space-y-2">
                  <div className="text-amber-900 dark:text-amber-200 font-semibold">
                    Chưa cài Apps Script và chưa đăng nhập Google. Vui lòng chọn một cách hoặc bỏ tích để chỉ duyệt nội bộ:
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setAppsScriptModalOpen(true)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Code2 className="w-3.5 h-3.5" />
                      <span>Cài Apps Script (Không cần ĐN Google)</span>
                    </button>
                    <GoogleSignInButton
                      compact
                      onClick={() => void onGoogleSignIn()}
                      loading={googleAuthState.isSigningIn}
                      label="Đăng nhập Google"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-[#DFE7F0] dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingApproveConfirm(null)}
                className="px-3.5 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={pendingApproveConfirm.syncGoogleSheet && !hasSyncChannelReady}
                onClick={() => {
                  const target = pendingApproveConfirm;
                  setPendingApproveConfirm(null);
                  void onApproveLeave(target.leave.id, 'Đã phê duyệt', {
                    syncGoogleSheet: target.syncGoogleSheet,
                  });
                }}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>Xác nhận duyệt</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Confirmation for Deleting Leave Request (and updating Google Sheet if approved) */}
      {pendingDeleteConfirm && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-50 flex items-center justify-center p-4"
          onClick={() => setPendingDeleteConfirm(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-800 w-full max-w-md shadow-xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-800 bg-[#F4F7FB] dark:bg-slate-800/60 flex items-center justify-between">
              <h4 className="text-sm font-bold text-[#263445] dark:text-white">
                Xác nhận xóa đơn đăng ký nghỉ
              </h4>
              <button
                type="button"
                onClick={() => setPendingDeleteConfirm(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs text-[#263445] dark:text-slate-200">
              <p>
                Bạn có chắc chắn muốn xóa đơn nghỉ phép của{' '}
                <strong>{pendingDeleteConfirm.leave.userName}</strong> (
                <span className="tabular-nums">
                  {formatDateShortVN(pendingDeleteConfirm.leave.startDate)} →{' '}
                  {formatDateShortVN(pendingDeleteConfirm.leave.endDate)} ·{' '}
                  {pendingDeleteConfirm.leave.totalDays} ngày
                </span>
                )? Thao tác này sẽ gỡ bỏ khỏi lịch nghỉ và bảng chấm công nội bộ.
              </p>

              {pendingDeleteConfirm.leave.status === 'Đã phê duyệt' && (
                <label className="flex items-start gap-2 p-2.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={pendingDeleteConfirm.syncGoogleSheet}
                    onChange={(e) =>
                      setPendingDeleteConfirm((prev) =>
                        prev ? { ...prev, syncGoogleSheet: e.target.checked } : prev
                      )
                    }
                    className="mt-0.5 w-3.5 h-3.5 rounded border-slate-300 text-[#1976D2] cursor-pointer"
                  />
                  <span>
                    Đồng thời xóa lịch cũ và cập nhật lại sheet{' '}
                    <strong>&ldquo;Lịch đăng ký nghỉ&rdquo;</strong> trên Google Sheet.
                  </span>
                </label>
              )}

              {pendingDeleteConfirm.syncGoogleSheet && !hasSyncChannelReady && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 space-y-2">
                  <div className="text-amber-900 dark:text-amber-200 font-semibold">
                    Chưa cài Apps Script và chưa đăng nhập Google. Vui lòng chọn một cách hoặc bỏ tích để chỉ xóa nội bộ:
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setAppsScriptModalOpen(true)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Code2 className="w-3.5 h-3.5" />
                      <span>Cài Apps Script (Không cần ĐN Google)</span>
                    </button>
                    <GoogleSignInButton
                      compact
                      onClick={() => void onGoogleSignIn()}
                      loading={googleAuthState.isSigningIn}
                      label="Đăng nhập Google"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-[#DFE7F0] dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingDeleteConfirm(null)}
                className="px-3.5 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={pendingDeleteConfirm.syncGoogleSheet && !hasSyncChannelReady}
                onClick={() => {
                  const target = pendingDeleteConfirm;
                  setPendingDeleteConfirm(null);
                  void onDeleteLeave(target.leave.id, {
                    syncGoogleSheet: target.syncGoogleSheet,
                  });
                }}
                className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Xác nhận xóa</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Google Apps Script Setup (No Google Login Sync) */}
      <LeaveSheetAppsScriptModal
        isOpen={appsScriptModalOpen}
        config={effectiveAppsScriptConfig}
        targetSpreadsheetUrl={safeGoogleSheetUrl}
        onClose={() => setAppsScriptModalOpen(false)}
        onSaveUrl={async (url) => {
          if (onSaveAppsScriptUrl) {
            await onSaveAppsScriptUrl(url);
          } else {
            const saved = await googleLeaveSheetService.saveAppsScriptUrl(url);
            setLocalAppsScriptConfig(saved);
          }
        }}
      />
    </div>
  );
};
