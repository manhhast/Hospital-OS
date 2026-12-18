import React, { useState, useEffect, useRef, useMemo } from 'react';
import { 
  Bell, Search, User as UserIcon, Shield, Bug, Sun, Moon,
  Plus, CheckCircle2, AlertTriangle, Hospital, Activity, KeyRound, LogIn,
  X, FileText, CheckSquare, Wrench, Building2, Clock, Users, ArrowRight,
  Sparkles, Command, ChevronRight, LogOut, ArrowLeftRight, Send, BellRing,
  Cloud, CloudOff, RefreshCw, Lock, Menu, Download, Type
} from 'lucide-react';
import { usePWAInstall } from '../../hooks/usePWAInstall';
import { storageService } from '../../services/storageService';
import { postgresSyncService, type PostgresSyncState } from '../../services/postgresSyncService';
import { EquipmentItem, TaskItem, User, UserRole } from '../../types/hospital';
import { medicalSearchEngine, SearchResultItem, removeVietnameseTones } from '../../services/searchService';
import {
  scanEquipmentExpirations,
  scanTaskReminders,
  formatDaysRemainingLabel,
  dispatchEquipmentReminder,
  dispatchTaskReminder
} from '../../utils/operationalAlerts';
import { formatDateVN } from '../../utils/dateUtils';
import {
  DEFAULT_AUTO_LOCK_IDLE_SETTING,
  type AutoLockIdleSetting
} from '../../utils/screenLockSync';
import {
  DEFAULT_FONT_SCALE,
  FONT_SCALE_PRESETS,
  getFontScalePreset,
  type FontScaleMode
} from '../../utils/fontScale';
import headerClsBackdrop from '../../assets/images/header_cls_backdrop_1796218376187.jpg';

interface HeaderProps {
  onSearchChange?: (query: string) => void;
  onOpenSearchModal: (initialQuery?: string) => void;
  onNavigateModule: (module: string, targetId?: string, extraData?: any) => void;
  onOpenNewTask: () => void;
  onOpenNewDoc: () => void;
  onToggleTheme: () => void;
  onChangeThemeMode?: (mode: 'light' | 'dark' | 'system') => void;
  themeMode?: 'light' | 'dark' | 'system';
  fontScale?: FontScaleMode;
  onChangeFontScale?: (mode: FontScaleMode) => void;
  isDarkMode: boolean;
  activeModule: string;
  onOpenAuth: (mode: 'login' | 'change-password' | 'forgot-password') => void;
  onQuickLock?: () => void;
  autoLockIdleSetting?: AutoLockIdleSetting;
  onChangeAutoLockIdleSetting?: (next: AutoLockIdleSetting) => void;
  onShowToast?: (title: string, message: string, type: 'success' | 'error' | 'warning' | 'info') => void;
  onOpenMobileMenu?: () => void;
  onOpenInstallDialog?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  onSearchChange,
  onOpenSearchModal,
  onNavigateModule,
  onOpenNewTask,
  onOpenNewDoc,
  onToggleTheme,
  onChangeThemeMode,
  themeMode = 'system',
  fontScale = DEFAULT_FONT_SCALE,
  onChangeFontScale,
  isDarkMode,
  activeModule,
  onOpenAuth,
  onQuickLock,
  autoLockIdleSetting = DEFAULT_AUTO_LOCK_IDLE_SETTING,
  onChangeAutoLockIdleSetting,
  onShowToast,
  onOpenMobileMenu,
  onOpenInstallDialog
}) => {
  const [currentUser, setCurrentUser] = useState<User>(storageService.getCurrentUser());
  const { isStandalone, isInstalled } = usePWAInstall();
  const [equipmentList, setEquipmentList] = useState<EquipmentItem[]>(() => storageService.getEquipment());
  const [taskList, setTaskList] = useState<TaskItem[]>(() => storageService.getTasks());
  const [pgState, setPgState] = useState<PostgresSyncState>(() => postgresSyncService.getState());
  const [showRoleDropdown, setShowRoleDropdown] = useState(false);
  const [showAlertPopover, setShowAlertPopover] = useState(false);
  const [alertTab, setAlertTab] = useState<'all' | 'equipment' | 'tasks'>('all');
  const [headerBackdropFailed, setHeaderBackdropFailed] = useState(false);
  const roleDropdownRef = useRef<HTMLDivElement>(null);
  const alertPopoverRef = useRef<HTMLDivElement>(null);

  // Live Search States
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const [searchResults, setSearchResults] = useState<SearchResultItem[]>([]);
  const searchContainerRef = useRef<HTMLDivElement>(null);
  const onSearchChangeRef = useRef(onSearchChange);
  onSearchChangeRef.current = onSearchChange;

  // Live System Clock (Section 3.1 HIS Header standard)
  const [nowClock, setNowClock] = useState<Date>(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNowClock(new Date()), 30000);
    return () => window.clearInterval(id);
  }, []);

  const settings = storageService.getSettings();

  useEffect(() => {
    const unsubscribe = storageService.subscribe(() => {
      setCurrentUser(storageService.getCurrentUser());
      setEquipmentList(storageService.getEquipment());
      setTaskList(storageService.getTasks());
    });
    const unsubPg = postgresSyncService.subscribe(() => {
      setPgState(postgresSyncService.getState());
    });
    return () => {
      unsubscribe();
      unsubPg();
    };
  }, []);

  const handleHeaderCloudClick = async () => {
    if (pgState.configured) {
      if (currentUser.role === 'Admin') {
        onNavigateModule('settings');
      } else if (pgState.status === 'synced') {
        try {
          const res = await postgresSyncService.pullAllServerToLocal();
          onShowToast?.(
            'Đã đồng bộ PostgreSQL mới nhất',
            `Đã cập nhật ${res.bucketsPulled} phân hệ từ máy chủ PostgreSQL.`,
            'success'
          );
        } catch (err) {
          onShowToast?.('Lỗi đồng bộ PostgreSQL', err instanceof Error ? err.message : String(err), 'error');
        }
      } else if (pgState.errorMessage) {
        onShowToast?.('Trạng thái PostgreSQL', pgState.errorMessage, 'warning');
      }
      return;
    }

    if (currentUser.role === 'Admin') {
      onNavigateModule('settings');
    } else {
      onShowToast?.(
        'Chế độ Lưu trữ Cục bộ',
        'Dữ liệu đang được lưu trực tiếp trên trình duyệt hiện tại (IndexedDB & LocalStorage).',
        'info'
      );
    }
  };

  const eqCompliance = useMemo(() => scanEquipmentExpirations(equipmentList, 30), [equipmentList]);
  const taskReminders = useMemo(() => scanTaskReminders(taskList, 3), [taskList]);
  const totalUrgentBadge = eqCompliance.alerts.length + taskReminders.alerts.length;

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (searchContainerRef.current && !searchContainerRef.current.contains(event.target as Node)) {
        setIsSearchFocused(false);
      }
      if (roleDropdownRef.current && !roleDropdownRef.current.contains(event.target as Node)) {
        setShowRoleDropdown(false);
      }
      if (alertPopoverRef.current && !alertPopoverRef.current.contains(event.target as Node)) {
        setShowAlertPopover(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Update live search results
  useEffect(() => {
    if (!searchQuery.trim()) {
      setSearchResults([]);
      return;
    }
    const results = medicalSearchEngine.search(searchQuery, 'all', 8);
    setSearchResults(results);
    onSearchChangeRef.current?.(searchQuery);
  }, [searchQuery]);

  const getRoleBadgeColor = (role: UserRole | string) => {
    switch (role) {
      case 'Admin': return 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300 border border-purple-200/50 dark:border-purple-800/40';
      case 'Manager':
      case 'Trưởng khoa':
      case 'Phó khoa':
        return 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 border border-blue-200/50 dark:border-blue-800/40';
      case 'Doctor':
      case 'Bác sĩ':
        return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300 border border-emerald-200/50 dark:border-emerald-800/40';
      case 'Staff':
      case 'Nhân viên':
      default:
        return 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700';
    }
  };

  const getModuleTitle = (mod: string) => {
    switch (mod) {
      case 'dashboard': return 'Tổng quan Dashboard';
      case 'ai-ecosystem': return 'Trợ lý AI Điều hành Khoa';
      case 'tasks': return 'Quản lý Công việc & Y vụ';
      case 'documents': return 'Hồ sơ & Quy trình SOP / ISO';
      case 'equipment': return 'Quản lý Máy móc & Thiết bị';
      case 'rooms': return 'Phòng / Bộ phận Trực thuộc';
      case 'hr': return 'Nhân sự & Đào tạo Khoa';
      case 'schedule': return 'Lịch trực & Ca công tác';
      case 'weekly-roster': return 'Đăng ký & Theo dõi Lịch làm việc';
      case 'meetings': return 'Cuộc họp & Hội chẩn';
      case 'reports': return 'Báo cáo & Thống kê';
      case 'sync-history': return 'Lịch sử Đồng bộ Dữ liệu';
      case 'integration': return 'Cấu hình · Cổng API HIS/LIS/PACS';
      case 'discussion': return 'Kênh Trao đổi Nội bộ';
      case 'notifications': return 'Cấu hình · Thông báo Nội bộ';
      case 'settings': return 'Cấu hình · Thiết lập Hệ thống';
      case 'users': return 'Cấu hình · Phân quyền Hệ thống';
      case 'audit': return 'Cấu hình · Lịch sử Audit Log';
      case 'gas-architecture': return 'Cấu hình · Kiến trúc GAS Code';
      default: return 'Phân hệ Cận Lâm Sàng';
    }
  };

  const handleSelectSearchResult = (item: SearchResultItem) => {
    setIsSearchFocused(false);
    setSearchQuery('');
    onNavigateModule(item.moduleTarget, item.targetId, item.metadata);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      if (searchResults.length > 0) {
        handleSelectSearchResult(searchResults[0]);
      } else {
        onOpenSearchModal(searchQuery);
      }
    } else if (e.key === 'Escape') {
      setIsSearchFocused(false);
    }
  };

  return (
    <header className="md:sticky md:top-0 z-30 flex flex-col bg-white dark:bg-[#162033] border-b border-[#DFE7F0] dark:border-slate-700/80 transition-colors shrink-0 shadow-2xs pt-safe print:hidden">
      {/* Row 1: Top Architectural Banner — Full Horizontal Logo + Module Title + Identity */}
      <div className="relative">
        <div
          aria-hidden="true"
          className="absolute inset-0 overflow-hidden pointer-events-none bg-gradient-to-r from-[#EAF4FF] via-[#F7FAFF] to-[#E6F2FF] dark:from-[#0F172A] dark:via-[#162033] dark:to-[#0F1E36]"
        >
          {!headerBackdropFailed && (
            <img
              src={headerClsBackdrop}
              alt=""
              referrerPolicy="no-referrer"
              onError={() => setHeaderBackdropFailed(true)}
              className="w-full h-full object-cover object-[center_42%] opacity-60 dark:opacity-28"
            />
          )}
          <div className="absolute inset-0 bg-gradient-to-r from-white/88 via-white/68 to-white/88 dark:from-[#0F172A]/90 dark:via-[#162033]/78 dark:to-[#0F172A]/90" />
        </div>

        <div className="relative z-10 flex items-center justify-between gap-2.5 sm:gap-4 px-3 sm:px-4 md:px-6 py-2 md:py-2.5 min-h-[56px] md:min-h-[62px]">
          {/* Left: Mobile Drawer Trigger + Hospital Logo + Horizontal Title & Unit */}
          <div className="flex items-center gap-2.5 sm:gap-3.5 min-w-0 flex-1">
            {onOpenMobileMenu && (
              <button
                type="button"
                onClick={onOpenMobileMenu}
                className="md:hidden min-w-[44px] min-h-[44px] -ml-1.5 flex items-center justify-center rounded-xl text-[#155A9C] dark:text-sky-300 bg-white/80 dark:bg-slate-800/80 hover:bg-[#EAF4FF] dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
                aria-label="Mở menu điều hướng"
                title="Mở menu chức năng"
              >
                <Menu className="w-5 h-5" />
              </button>
            )}
            <div className="flex w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-[#EAF4FF]/95 dark:bg-sky-950/85 border border-[#1976D2]/25 items-center justify-center shrink-0 shadow-2xs backdrop-blur-xs">
              <Hospital className="w-4.5 h-4.5 sm:w-5 sm:h-5 text-[#1976D2] dark:text-sky-400" />
            </div>
            <div className="flex flex-col min-w-0 flex-1 leading-tight">
              <h1 className="text-[15px] sm:text-lg md:text-[19px] font-extrabold text-[#0F355B] dark:text-sky-200 tracking-tight truncate">
                {getModuleTitle(activeModule)}
              </h1>
              <p className="text-[11px] sm:text-xs font-medium text-[#4A5568] dark:text-slate-300 truncate mt-0.5">
                <span className="sm:hidden">Khoa CLS · BVĐK Sông Thương</span>
                <span className="hidden sm:inline">Khoa Cận Lâm Sàng · Bệnh viện Đa khoa Sông Thương</span>
              </p>
            </div>
          </div>

          {/* Right: HIS System Clock & Current User Account Switcher */}
          <div className="flex items-center gap-2.5 sm:gap-3 shrink-0">
            {/* Subtle Ambient System Clock on Desktop */}
            <div className="hidden lg:inline-flex items-center gap-1.5 text-xs font-mono font-semibold text-[#263445]/90 dark:text-slate-200 tabular-nums whitespace-nowrap">
              <Clock className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400 shrink-0" />
              <span>
                {nowClock.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })} &middot;{' '}
                {nowClock.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' })}
              </span>
            </div>

            <span className="hidden lg:block h-5 w-px bg-[#DFE7F0]/90 dark:bg-slate-700/80 shrink-0" aria-hidden="true" />

            {/* Role & User Switcher */}
            <div className="relative" ref={roleDropdownRef}>
              <button
                type="button"
                onClick={() => setShowRoleDropdown(!showRoleDropdown)}
                aria-expanded={showRoleDropdown}
                aria-haspopup="menu"
                aria-label={`Tài khoản ${currentUser.name}`}
                className="flex items-center gap-2 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 justify-center p-1 sm:pr-2.5 bg-white/65 hover:bg-white dark:bg-slate-800/60 dark:hover:bg-slate-800 rounded-xl border border-[#DFE7F0]/80 dark:border-slate-700/70 transition-colors cursor-pointer whitespace-nowrap shadow-2xs"
              >
                <img
                  src={currentUser.avatar}
                  alt={currentUser.name}
                  referrerPolicy="no-referrer"
                  className="w-7 h-7 sm:w-8 sm:h-8 rounded-full object-cover border border-[#DFE7F0] dark:border-slate-700 shrink-0"
                />
                <div className="hidden md:block text-left min-w-0">
                  <div className="text-xs font-semibold text-[#263445] dark:text-slate-100 leading-tight truncate max-w-[180px] xl:max-w-[230px]">
                    {currentUser.name}
                  </div>
                  <div className="text-[10.5px] text-[#5F6E82] dark:text-slate-400 leading-tight truncate max-w-[180px] xl:max-w-[230px]">
                    {currentUser.title ? `${currentUser.title} · ${currentUser.role}` : currentUser.role}
                  </div>
                </div>
              </button>

              {showRoleDropdown && (
                <div className="fixed sm:absolute left-2 right-2 sm:left-auto sm:right-0 top-[calc(3.85rem+env(safe-area-inset-top))] sm:top-auto sm:mt-2 w-auto sm:w-96 max-w-[calc(100vw-1rem)] bg-white dark:bg-slate-900 rounded-2xl shadow-xl border border-slate-200/90 dark:border-slate-700/80 overflow-hidden z-50 animate-in fade-in slide-in-from-top-2 duration-150 p-3.5 max-h-[82dvh] overflow-y-auto overscroll-contain">
                  {/* Active User Information Card */}
                  <div className="flex items-center justify-between mb-3.5 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-800">
                    <div className="flex items-center space-x-3 min-w-0">
                      <img
                        src={currentUser.avatar}
                        alt={currentUser.name}
                        referrerPolicy="no-referrer"
                        className="w-10 h-10 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                          {currentUser.name}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {currentUser.role === 'Admin'
                            ? 'Quản trị hệ thống'
                            : `${currentUser.title || 'Cán bộ'} · ${currentUser.department || 'Khoa CLS'}`}
                        </div>
                        {currentUser.linkedStaffUserId && (() => {
                          const linkedProfile = storageService
                            .getStaffProfiles()
                            .find((s) => s.userId === currentUser.linkedStaffUserId);
                          if (!linkedProfile) return null;
                          return (
                            <div className="text-[11px] font-medium text-[#155A9C] dark:text-blue-400 truncate mt-0.5">
                              Hồ sơ gắn kết: {linkedProfile.fullName}
                            </div>
                          );
                        })()}
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 text-[10px] font-bold rounded-md shrink-0 ${getRoleBadgeColor(currentUser.role)}`}>
                      {currentUser.role}
                    </span>
                  </div>

                  {/* Cloud / PostgreSQL Status Row */}
                  {pgState.configured ? (
                    <div className="mb-3 p-2.5 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-800/60 flex items-center justify-between gap-2 text-[11px]">
                      <div className="min-w-0">
                        <div className="font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
                          {pgState.liveStreamConnected ? (
                            <span className="relative inline-flex h-2.5 w-2.5 shrink-0">
                              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-500" />
                            </span>
                          ) : (
                            <Cloud className="w-3.5 h-3.5 shrink-0 text-emerald-600" />
                          )}
                          <span className="truncate">
                            {pgState.liveStreamConnected
                              ? 'Đồng bộ Live trực tiếp'
                              : 'Đồng bộ tự động định kỳ'}
                          </span>
                        </div>
                        <div className="text-[10px] text-emerald-700/80 dark:text-emerald-400/80 pl-4 tabular-nums">
                          {pgState.pendingChangesCount > 0
                            ? `Đang gửi ${pgState.pendingChangesCount} thay đổi...`
                            : pgState.lastSyncedAt
                            ? `Tự động lưu · ${pgState.lastSyncedAt}`
                            : 'Tự động lưu hai chiều'}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setShowRoleDropdown(false);
                          void postgresSyncService
                            .pullAllServerToLocal()
                            .then((res) =>
                              onShowToast?.(
                                'Đã đồng bộ dữ liệu mới nhất',
                                `Đã tải ${res.bucketsPulled} phân hệ từ máy chủ PostgreSQL.`,
                                'success'
                              )
                            )
                            .catch((err) =>
                              onShowToast?.(
                                'Lỗi đồng bộ PostgreSQL',
                                err instanceof Error ? err.message : String(err),
                                'error'
                              )
                            );
                        }}
                        className="p-1.5 rounded-lg bg-emerald-100 dark:bg-emerald-950/60 hover:bg-emerald-200 text-emerald-700 dark:text-emerald-300 cursor-pointer shrink-0"
                        title="Làm mới thủ công từ PostgreSQL"
                      >
                        <RefreshCw className="w-3 h-3" />
                      </button>
                    </div>
                  ) : (
                    <div className="mb-3 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700/80 flex items-center justify-between gap-2 text-[11px]">
                      <div className="min-w-0">
                        <div className="font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                          <Cloud className="w-3.5 h-3.5 shrink-0 text-blue-500" />
                          <span className="truncate">Lưu trữ Cục bộ (IndexedDB &amp; LocalStorage)</span>
                        </div>
                      </div>
                      {currentUser.role === 'Admin' && (
                        <button
                          type="button"
                          onClick={() => {
                            setShowRoleDropdown(false);
                            onNavigateModule('settings');
                          }}
                          className="px-2.5 py-1 rounded-lg bg-blue-50 dark:bg-blue-950/60 hover:bg-blue-100 text-blue-700 dark:text-blue-300 font-bold shrink-0 cursor-pointer"
                        >
                          Cấu hình
                        </button>
                      )}
                    </div>
                  )}

                  {/* Personal Auto-Lock Idle Quick Setting */}
                  {onChangeAutoLockIdleSetting && (
                    <div className="mb-3 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700/80 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span className="text-[11px] font-bold text-slate-700 dark:text-slate-200 truncate">
                            Tự động khóa khi không dùng
                          </span>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={autoLockIdleSetting.enabled}
                          aria-label="Bật hoặc tắt tự động khóa khi không sử dụng"
                          onClick={() =>
                            onChangeAutoLockIdleSetting({
                              ...autoLockIdleSetting,
                              enabled: !autoLockIdleSetting.enabled
                            })
                          }
                          className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
                            autoLockIdleSetting.enabled
                              ? 'bg-[#1976D2] border-[#1976D2]'
                              : 'bg-slate-200 dark:bg-slate-700 border-slate-300 dark:border-slate-600'
                          }`}
                        >
                          <span
                            className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-2xs transition-transform ${
                              autoLockIdleSetting.enabled ? 'translate-x-4' : 'translate-x-0.5'
                            }`}
                          />
                        </button>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10.5px] text-slate-500 dark:text-slate-400">
                          {autoLockIdleSetting.enabled
                            ? `Đang bật (${autoLockIdleSetting.minutes} phút)`
                            : 'Đang tắt'}
                        </span>
                        <div className="inline-flex items-center gap-1">
                          {([5, 10] as const).map((mins) => {
                            const selected = autoLockIdleSetting.minutes === mins;
                            return (
                              <button
                                key={mins}
                                type="button"
                                onClick={() =>
                                  onChangeAutoLockIdleSetting({
                                    ...autoLockIdleSetting,
                                    minutes: mins
                                  })
                                }
                                className={`px-2 py-0.5 rounded-md text-[10.5px] font-bold border transition-colors cursor-pointer tabular-nums ${
                                  selected
                                    ? autoLockIdleSetting.enabled
                                      ? 'bg-[#1976D2] text-white border-[#1976D2]'
                                      : 'bg-[#EAF4FF] text-[#155A9C] border-[#1976D2]/30 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800'
                                    : 'bg-white text-slate-600 border-slate-200 hover:border-[#1976D2]/40 dark:bg-slate-900 dark:text-slate-300 dark:border-slate-700'
                                }`}
                              >
                                {mins} phút
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Personal Font Size Scale Quick Setting */}
                  {onChangeFontScale && (
                    <div className="mb-3 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700/80 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Type className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400 shrink-0" />
                          <span className="text-[11px] font-bold text-slate-700 dark:text-slate-200 truncate">
                            Cỡ chữ hiển thị
                          </span>
                        </div>
                        <span className="text-[10.5px] font-bold text-[#155A9C] dark:text-sky-300 tabular-nums shrink-0">
                          {getFontScalePreset(fontScale).percentLabel}
                        </span>
                      </div>
                      <div className="grid grid-cols-4 gap-1">
                        {FONT_SCALE_PRESETS.map((preset) => {
                          const selected = fontScale === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() => onChangeFontScale(preset.id)}
                              aria-pressed={selected}
                              className={`py-1 px-1.5 rounded-md text-[10.5px] font-bold border transition-colors cursor-pointer ${
                                selected
                                  ? 'bg-[#1976D2] text-white border-[#1976D2]'
                                  : 'bg-white text-slate-600 border-slate-200 hover:border-[#1976D2]/40 dark:bg-slate-900 dark:text-slate-300 dark:border-slate-700'
                              }`}
                              title={`${preset.label} (${preset.percentLabel})`}
                            >
                              {preset.shortLabel}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* The 3 Required Action Buttons: Đăng xuất, Chuyển tài khoản, Đổi mật khẩu */}
                  <div className="grid grid-cols-3 gap-2">
                    {/* Button 1: Đăng xuất */}
                    <button
                      onClick={() => {
                        setShowRoleDropdown(false);
                        void postgresSyncService.logout();
                        storageService.logout();
                        if (onShowToast) {
                          onShowToast('Đã đăng xuất', `Đã kết thúc phiên làm việc của ${currentUser.name}. Vui lòng đăng nhập lại.`, 'info');
                        }
                      }}
                      className="flex flex-col items-center justify-center gap-1.5 py-3 px-1.5 rounded-xl text-[11px] font-semibold text-rose-600 hover:text-rose-700 bg-rose-50/60 hover:bg-rose-100/70 dark:bg-slate-800 dark:text-rose-400 dark:hover:bg-rose-950/40 border border-rose-200/80 dark:border-rose-900/40 transition-all shadow-2xs group"
                      title="Đăng xuất khỏi hệ thống"
                    >
                      <LogOut className="w-4 h-4 text-rose-500 group-hover:scale-110 transition-transform shrink-0" />
                      <span className="font-bold">Đăng xuất</span>
                    </button>

                    {/* Button 2: Chuyển tài khoản */}
                    <button
                      onClick={() => {
                        setShowRoleDropdown(false);
                        onOpenAuth('login');
                      }}
                      className="flex flex-col items-center justify-center gap-1.5 py-3 px-1.5 rounded-xl text-[11px] font-semibold text-blue-600 hover:text-blue-700 bg-blue-50/60 hover:bg-blue-100/70 dark:bg-slate-800 dark:text-blue-300 dark:hover:bg-blue-950/40 border border-blue-200/80 dark:border-blue-900/40 transition-all shadow-2xs group"
                      title="Chuyển đổi sang tài khoản cán bộ khác"
                    >
                      <ArrowLeftRight className="w-4 h-4 text-blue-500 group-hover:scale-110 transition-transform shrink-0" />
                      <span className="font-bold">Chuyển tài khoản</span>
                    </button>

                    {/* Button 3: Đổi mật khẩu */}
                    <button
                      onClick={() => {
                        setShowRoleDropdown(false);
                        onOpenAuth('change-password');
                      }}
                      className="flex flex-col items-center justify-center gap-1.5 py-3 px-1.5 rounded-xl text-[11px] font-semibold text-amber-700 hover:text-amber-800 bg-amber-50/60 hover:bg-amber-100/70 dark:bg-slate-800 dark:text-amber-300 dark:hover:bg-amber-950/40 border border-amber-200/80 dark:border-amber-900/40 transition-all shadow-2xs group"
                      title="Đổi mật khẩu bảo vệ tài khoản"
                    >
                      <KeyRound className="w-4 h-4 text-amber-500 group-hover:scale-110 transition-transform shrink-0" />
                      <span className="font-bold">Đổi mật khẩu</span>
                    </button>
                  </div>

                  {!isStandalone && !isInstalled && onOpenInstallDialog && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowRoleDropdown(false);
                        onOpenInstallDialog();
                      }}
                      className="mt-2.5 w-full min-h-[40px] px-3 py-2 rounded-xl bg-[#EAF4FF] hover:bg-[#dceeff] dark:bg-sky-950/50 dark:hover:bg-sky-950/80 text-[#155A9C] dark:text-sky-300 border border-[#1976D2]/25 dark:border-sky-800/70 text-xs font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                    >
                      <Download className="w-4 h-4 text-[#1976D2] dark:text-sky-400 shrink-0" />
                      <span>Cài đặt ứng dụng (PWA) lên thiết bị</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Row 2: Rationalized Toolbar — Global Omnisearch, Contextual Actions & Operational Controls */}
      <div className="flex flex-wrap lg:flex-nowrap items-center justify-between gap-2 px-2.5 sm:px-4 md:px-6 py-2 border-t border-[#DFE7F0]/80 dark:border-slate-700/60 bg-[#FAFBFD] dark:bg-[#131C2E]">
        {/* Left: Omnisearch Input & Quick Contextual Action Buttons */}
        <div className="flex items-center gap-1.5 sm:gap-2 w-full lg:w-auto lg:flex-1 min-w-0">
          <div className="relative flex-1 min-w-[140px] lg:min-w-[180px] max-w-xl" ref={searchContainerRef}>
            <div className="relative flex items-center">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#718096] pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onFocus={() => setIsSearchFocused(true)}
                onKeyDown={handleKeyDown}
                placeholder="Tra cứu nhanh SOP, máy móc, phòng ban, công việc..."
                className="w-full min-w-0 pl-9 pr-12 sm:pr-14 py-1.5 min-h-[42px] md:min-h-[36px] text-xs sm:text-[13px] bg-white dark:bg-slate-800/90 border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-[#263445] dark:text-slate-100 placeholder-[#718096] dark:placeholder-slate-400 focus:outline-hidden focus:ring-2 focus:ring-[#1976D2]/20 focus:border-[#1976D2] transition-all"
              />
              <div className="absolute right-2 flex items-center gap-1">
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="p-1 text-[#718096] hover:text-[#263445] dark:hover:text-slate-200 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onOpenSearchModal('')}
                    className="hidden sm:inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-semibold text-[#718096] dark:text-slate-300 bg-[#F4F7FB] dark:bg-slate-700/60 rounded border border-[#DFE7F0] dark:border-slate-600/60 hover:text-[#1976D2] hover:border-[#1976D2] transition-colors cursor-pointer"
                    title="Tìm kiếm nhanh toàn hệ thống (Ctrl + K)"
                  >
                    <Command className="w-2.5 h-2.5" /> K
                  </button>
                )}
              </div>
            </div>

            {/* Live Search Popover Dropdown */}
            {isSearchFocused && searchQuery.trim() !== '' && (
              <div className="absolute left-0 right-0 top-full mt-2 bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700 overflow-hidden z-50 animate-in fade-in slide-in-from-top-2 duration-150 max-h-[75vh] flex flex-col">
                <div className="px-3 py-2 bg-slate-50 dark:bg-slate-800/80 border-b border-slate-100 dark:border-slate-700/80 flex items-center justify-between text-[11px] font-bold text-slate-500 dark:text-slate-400">
                  <span className="flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-blue-500" /> Kết quả khớp ({searchResults.length})
                  </span>
                  <span className="text-[10px] font-normal text-slate-400">Nhấn Enter để mở</span>
                </div>

                <div className="overflow-y-auto p-1.5 space-y-1 custom-scrollbar max-h-96">
                  {searchResults.length === 0 ? (
                    <div className="p-6 text-center text-slate-400 space-y-2">
                      <Search className="w-6 h-6 mx-auto opacity-50 text-slate-400" />
                      <p className="text-xs">Không tìm thấy dữ liệu khớp với "{searchQuery}"</p>
                      <button
                        onClick={() => onOpenSearchModal(searchQuery)}
                        className="text-xs text-blue-600 hover:underline font-semibold"
                      >
                        Mở tìm kiếm nâng cao toàn diện →
                      </button>
                    </div>
                  ) : (
                    searchResults.map((item) => (
                      <div
                        key={item.id}
                        onClick={() => handleSelectSearchResult(item)}
                        className="p-2.5 rounded-xl hover:bg-blue-50/70 dark:hover:bg-slate-800/80 cursor-pointer transition-colors flex items-start gap-2.5 border border-transparent hover:border-blue-100 dark:hover:border-slate-700"
                      >
                        <div className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 shrink-0 mt-0.5">
                          {item.category === 'documents' ? <FileText className="w-3.5 h-3.5 text-emerald-500" /> :
                           item.category === 'tasks' ? <CheckSquare className="w-3.5 h-3.5 text-blue-500" /> :
                           item.category === 'equipment' ? <Wrench className="w-3.5 h-3.5 text-indigo-500" /> :
                           item.category === 'rooms' ? <Building2 className="w-3.5 h-3.5 text-teal-500" /> :
                           item.category === 'staff' ? <UserIcon className="w-3.5 h-3.5 text-purple-500" /> :
                           item.category === 'shifts' ? <Clock className="w-3.5 h-3.5 text-rose-500" /> :
                           <Users className="w-3.5 h-3.5 text-amber-500" />}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5 mb-0.5">
                            <span className={`px-1.5 py-0.2 text-[9px] font-bold rounded ${item.categoryColor}`}>
                              {item.categoryLabel}
                            </span>
                            {item.code && (
                              <span className="text-[10px] font-mono font-bold text-slate-500">
                                #{item.code}
                              </span>
                            )}
                          </div>
                          <h5 className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                            {item.title}
                          </h5>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            {item.subtitle}
                          </p>
                        </div>
                        <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-2" />
                      </div>
                    ))
                  )}
                </div>

                {/* Bottom Expand Button */}
                <div className="p-2 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-100 dark:border-slate-700/80 text-center">
                  <button
                    type="button"
                    onClick={() => onOpenSearchModal(searchQuery)}
                    className="w-full py-1.5 px-3 bg-white dark:bg-slate-800 hover:bg-blue-50 dark:hover:bg-slate-700 text-blue-600 dark:text-blue-400 rounded-xl text-xs font-bold border border-slate-200 dark:border-slate-700 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                  >
                    <span>Mở bảng Tìm Kiếm Toàn Hệ Thống cho "{searchQuery}"</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Contextual Quick Actions */}
          <div className="flex items-center gap-1.5 shrink-0">
            {activeModule === 'tasks' && (
              <button
                type="button"
                onClick={onOpenNewTask}
                className="flex items-center gap-1.5 px-2.5 sm:px-3.5 min-h-[42px] md:min-h-[36px] bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shadow-2xs"
              >
                <Plus className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Tạo việc mới</span>
                <span className="sm:hidden">Tạo mới</span>
              </button>
            )}

            {activeModule === 'documents' && (
              <button
                type="button"
                onClick={onOpenNewDoc}
                className="flex items-center gap-1.5 px-2.5 sm:px-3.5 min-h-[42px] md:min-h-[36px] bg-[#1976D2] hover:bg-[#155A9C] text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shadow-2xs"
              >
                <Plus className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Tải hồ sơ mới</span>
                <span className="sm:hidden">Tải lên</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onOpenSearchModal(searchQuery)}
              className="flex items-center gap-1.5 px-2.5 sm:px-3 min-h-[42px] md:min-h-[36px] bg-white dark:bg-slate-800 hover:bg-[#EAF4FF] dark:hover:bg-slate-700 text-[#263445] dark:text-slate-200 hover:text-[#155A9C] border border-[#DFE7F0] dark:border-slate-700 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
              title="Mở bảng tra cứu nâng cao toàn hệ thống"
            >
              <Search className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400" />
              <span className="hidden sm:inline">Tìm nâng cao</span>
              <span className="sm:hidden">Tìm</span>
            </button>
          </div>
        </div>

        {/* Right: Sync Status, Equipment/Task Alerts, Theme Toggle & Quick Lock */}
        <div className="flex items-center justify-between lg:justify-end gap-1.5 sm:gap-2 w-full lg:w-auto shrink-0">
          {/* Compact Clock for Mobile/Tablet where top-banner clock is hidden */}
          <div className="lg:hidden inline-flex items-center gap-1.5 text-[11px] font-mono font-semibold text-slate-600 dark:text-slate-300 tabular-nums whitespace-nowrap">
            <Clock className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400 shrink-0" />
            <span>
              {nowClock.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })} &middot;{' '}
              {nowClock.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' })}
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 ml-auto">
            {/* Debug Mode Badge */}
            {settings.debugMode && (
              <div className="hidden xl:flex items-center space-x-1 px-2.5 py-1 bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-300 text-xs rounded-lg font-medium whitespace-nowrap">
                <Bug className="w-3.5 h-3.5" />
                <span>Debug</span>
              </div>
            )}

            {/* Database / Cloud Sync Trigger */}
            {pgState.configured ? (() => {
              const isSyncingNow =
                pgState.status === 'syncing' ||
                pgState.status === 'checking' ||
                pgState.pendingChangesCount > 0;
              const isSyncedOk = pgState.status === 'synced' && !isSyncingNow;
              return (
                <button
                  type="button"
                  onClick={() => void handleHeaderCloudClick()}
                  className={`inline-flex items-center gap-1.5 px-2.5 min-w-[42px] min-h-[42px] md:min-w-0 md:min-h-[36px] justify-center rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    isSyncingNow
                      ? 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800/60'
                      : isSyncedOk
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800/60 hover:bg-emerald-100'
                      : 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800/60 hover:bg-rose-100'
                  }`}
                  title={
                    isSyncingNow
                      ? `Đang tự động đồng bộ ${pgState.pendingChangesCount > 0 ? `${pgState.pendingChangesCount} thay đổi ` : ''}lên PostgreSQL...`
                      : isSyncedOk
                      ? `Đồng bộ hai chiều tự động theo thời gian thực (${pgState.liveStreamConnected ? 'Kênh Live SSE đang bật' : 'Tự động định kỳ'}, không cần bấm nút)${pgState.lastSyncedAt ? ` · ${pgState.lastSyncedAt}` : ''}`
                      : pgState.errorMessage || 'Trạng thái đồng bộ PostgreSQL Server'
                  }
                >
                  {isSyncingNow ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                  ) : isSyncedOk ? (
                    <span className="relative inline-flex items-center justify-center shrink-0">
                      <Cloud className="w-3.5 h-3.5 shrink-0" />
                      {pgState.liveStreamConnected && (
                        <span className="absolute -top-0.5 -right-0.5 flex h-2 w-2">
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                          <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
                        </span>
                      )}
                    </span>
                  ) : (
                    <CloudOff className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span className="hidden sm:inline whitespace-nowrap">
                    {isSyncingNow
                      ? 'Đang đồng bộ...'
                      : isSyncedOk
                      ? pgState.liveStreamConnected
                        ? 'Live Sync'
                        : 'PostgreSQL Sync'
                      : 'Lỗi PostgreSQL'}
                  </span>
                </button>
              );
            })() : (
              <button
                type="button"
                onClick={() => void handleHeaderCloudClick()}
                className="inline-flex items-center gap-1.5 px-2.5 min-w-[42px] min-h-[42px] md:min-w-0 md:min-h-[36px] justify-center rounded-lg border text-xs font-semibold transition-colors cursor-pointer bg-white text-slate-600 border-[#DFE7F0] dark:bg-slate-800/70 dark:text-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
                title="Dữ liệu đang lưu cục bộ trên trình duyệt · Quản trị viên có thể cấu hình PostgreSQL Server"
              >
                <Cloud className="w-3.5 h-3.5 text-blue-500 shrink-0" />
                <span className="hidden sm:inline whitespace-nowrap">Lưu Cục Bộ</span>
              </button>
            )}

            {/* Unified Equipment Expiration & Task Reminder Bell */}
            <div className="relative" ref={alertPopoverRef}>
              <button
                type="button"
                onClick={() => setShowAlertPopover((prev) => !prev)}
                aria-expanded={showAlertPopover}
                aria-haspopup="dialog"
                className="relative min-w-[42px] min-h-[42px] md:min-w-[36px] md:min-h-[36px] px-2 text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white bg-white dark:bg-slate-800/80 border border-[#DFE7F0] dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer flex items-center justify-center"
                title="Cảnh báo thời hạn thiết bị & Nhắc việc đến hạn"
                aria-label="Cảnh báo thời hạn thiết bị & Nhắc việc đến hạn"
              >
                <Bell className={`w-4.5 h-4.5 ${totalUrgentBadge > 0 ? 'text-rose-600 dark:text-rose-400' : ''}`} />
                {totalUrgentBadge > 0 && (
                  <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-600 text-white text-[10px] font-bold tabular-nums flex items-center justify-center ring-2 ring-white dark:ring-slate-900">
                    {totalUrgentBadge > 99 ? '99+' : totalUrgentBadge}
                  </span>
                )}
              </button>

              {showAlertPopover && (
                <>
                  <div
                    className="sm:hidden fixed inset-0 z-40 bg-slate-950/35 backdrop-blur-[1px]"
                    onClick={() => setShowAlertPopover(false)}
                    aria-hidden="true"
                  />
                  <div className="fixed sm:absolute inset-x-2 sm:inset-x-auto sm:right-0 top-[calc(4rem+env(safe-area-inset-top))] sm:top-auto sm:mt-2 w-auto sm:w-[420px] max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-6rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] sm:max-h-none flex flex-col bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700 overflow-hidden z-50 animate-in fade-in slide-in-from-top-2 duration-150">
                    <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between shrink-0">
                      <div>
                        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                          <BellRing className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
                          Cảnh Báo Hạn Thiết Bị &amp; Nhắc Việc
                        </h4>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                          {eqCompliance.overdueCount + taskReminders.overdueCount} quá hạn &middot; {eqCompliance.critical7Count + taskReminders.dueTodayCount} khẩn cấp
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowAlertPopover(false)}
                        className="min-w-[36px] min-h-[36px] flex items-center justify-center text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg cursor-pointer"
                        aria-label="Đóng thông báo"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>

                  {/* Filter Tabs */}
                  <div className="px-3 py-2 border-b border-slate-100 dark:border-slate-800 flex items-center gap-1.5 bg-white dark:bg-slate-900">
                    <button
                      type="button"
                      onClick={() => setAlertTab('all')}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer tabular-nums ${
                        alertTab === 'all'
                          ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                          : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      Tất cả ({totalUrgentBadge})
                    </button>
                    <button
                      type="button"
                      onClick={() => setAlertTab('equipment')}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer tabular-nums ${
                        alertTab === 'equipment'
                          ? 'bg-amber-600 text-white'
                          : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      Thiết bị ({eqCompliance.alerts.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setAlertTab('tasks')}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer tabular-nums ${
                        alertTab === 'tasks'
                          ? 'bg-blue-600 text-white'
                          : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      Công việc ({taskReminders.alerts.length})
                    </button>
                  </div>

                  {/* Alert List */}
                  <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 custom-scrollbar">
                    {totalUrgentBadge === 0 ? (
                      <div className="p-8 text-center text-slate-400 space-y-2">
                        <CheckCircle2 className="w-7 h-7 mx-auto text-emerald-500" />
                        <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                          Không có thiết bị sắp hết hạn (≤ 30 ngày) hay công việc quá hạn.
                        </p>
                      </div>
                    ) : (
                      <>
                        {(alertTab === 'all' || alertTab === 'equipment') &&
                          eqCompliance.alerts.slice(0, 6).map((item) => {
                            const isOverdue = item.daysRemaining < 0;
                            return (
                              <div
                                key={item.id}
                                className="p-3 hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors flex items-start justify-between gap-2.5"
                              >
                                <div
                                  className="min-w-0 flex-1 cursor-pointer"
                                  onClick={() => {
                                    setShowAlertPopover(false);
                                    onNavigateModule('equipment', item.equipmentId);
                                  }}
                                >
                                  <div className="flex items-center gap-1.5 text-[11px]">
                                    <Wrench className={`w-3.5 h-3.5 shrink-0 ${isOverdue ? 'text-rose-600' : 'text-amber-600'}`} />
                                    <span className={`font-bold tabular-nums ${isOverdue ? 'text-rose-600 dark:text-rose-400' : 'text-amber-700 dark:text-amber-400'}`}>
                                      {formatDaysRemainingLabel(item.daysRemaining)}
                                    </span>
                                    <span className="text-slate-400">&middot;</span>
                                    <span className="font-mono text-slate-500 dark:text-slate-400 truncate">{item.equipmentCode}</span>
                                  </div>
                                  <p className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate mt-0.5">
                                    {item.trackLabel}: {item.equipmentName}
                                  </p>
                                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5 tabular-nums">
                                    Hạn: {item.expiryDateVN} &middot; {item.assignedTechnician}
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => {
                                    dispatchEquipmentReminder(item, 'Telegram');
                                    onShowToast?.('Đã gửi nhắc hạn thiết bị', `${item.equipmentCode} (${item.trackLabel}) tới ${item.assignedTechnician}`, 'success');
                                  }}
                                  className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 hover:bg-indigo-100 text-slate-700 hover:text-indigo-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-indigo-950/60 shrink-0 cursor-pointer flex items-center gap-1"
                                  title="Gửi nhắc nhở ngay"
                                >
                                  <Send className="w-3 h-3" />
                                  <span>Nhắc</span>
                                </button>
                              </div>
                            );
                          })}

                        {(alertTab === 'all' || alertTab === 'tasks') &&
                          taskReminders.alerts.slice(0, 6).map((item) => {
                            const isOverdue = item.daysRemaining < 0;
                            return (
                              <div
                                key={item.task.id}
                                className="p-3 hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors flex items-start justify-between gap-2.5"
                              >
                                <div
                                  className="min-w-0 flex-1 cursor-pointer"
                                  onClick={() => {
                                    setShowAlertPopover(false);
                                    onNavigateModule('tasks', item.task.id);
                                  }}
                                >
                                  <div className="flex items-center gap-1.5 text-[11px]">
                                    <CheckSquare className={`w-3.5 h-3.5 shrink-0 ${isOverdue ? 'text-rose-600' : 'text-blue-600'}`} />
                                    <span className={`font-bold tabular-nums ${isOverdue ? 'text-rose-600 dark:text-rose-400' : item.daysRemaining === 0 ? 'text-amber-600 dark:text-amber-400' : 'text-blue-600 dark:text-blue-400'}`}>
                                      {formatDaysRemainingLabel(item.daysRemaining)}
                                    </span>
                                    <span className="text-slate-400">&middot;</span>
                                    <span className="font-mono text-slate-500 dark:text-slate-400">{item.task.id}</span>
                                  </div>
                                  <p className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate mt-0.5">
                                    {item.task.title}
                                  </p>
                                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5 tabular-nums">
                                    Hạn: {formatDateVN(item.task.dueDate)} &middot; {item.task.assignee}
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => {
                                    dispatchTaskReminder(item.task, item.daysRemaining, 'Telegram');
                                    onShowToast?.('Đã nhắc việc', `Đã gửi nhắc nhở "${item.task.title}" cho ${item.task.assignee}`, 'success');
                                  }}
                                  className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 hover:bg-blue-100 text-slate-700 hover:text-blue-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-blue-950/60 shrink-0 cursor-pointer flex items-center gap-1"
                                  title="Gửi nhắc việc qua Telegram/In-App"
                                >
                                  <Send className="w-3 h-3" />
                                  <span>Nhắc</span>
                                </button>
                              </div>
                            );
                          })}
                      </>
                    )}
                  </div>

                  {/* Footer Links */}
                  <div className="px-3 py-2.5 bg-slate-50 dark:bg-slate-800/80 border-t border-slate-200 dark:border-slate-700 flex items-center justify-between gap-2 text-[11px] font-bold">
                    <button
                      type="button"
                      onClick={() => {
                        setShowAlertPopover(false);
                        onNavigateModule('equipment');
                      }}
                      className="text-amber-700 dark:text-amber-400 hover:underline cursor-pointer"
                    >
                      Hạn thiết bị &rarr;
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowAlertPopover(false);
                        onNavigateModule('tasks');
                      }}
                      className="text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      Quản lý nhắc việc &rarr;
                    </button>
                    {currentUser.role === 'Admin' && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowAlertPopover(false);
                          onNavigateModule('notifications');
                        }}
                        className="text-slate-600 dark:text-slate-300 hover:underline cursor-pointer"
                      >
                        Trung tâm TB &rarr;
                      </button>
                    )}
                  </div>
                  </div>
                </>
              )}
            </div>

            {/* Direct 1-Click Light / Dark Theme Toggle */}
            <button
              type="button"
              onClick={onToggleTheme}
              className="min-w-[42px] min-h-[42px] md:min-w-[36px] md:min-h-[36px] px-2 text-slate-600 hover:text-[#155A9C] dark:text-slate-200 dark:hover:text-white rounded-lg bg-white hover:bg-[#EAF4FF] dark:bg-slate-800/80 dark:hover:bg-slate-700/80 border border-[#DFE7F0] dark:border-slate-700 transition-colors flex items-center justify-center cursor-pointer"
              title={isDarkMode ? 'Chuyển sang Giao diện Sáng' : 'Chuyển sang Giao diện Tối'}
              aria-label={isDarkMode ? 'Chuyển sang Giao diện Sáng' : 'Chuyển sang Giao diện Tối'}
            >
              {isDarkMode ? (
                <Sun className="w-4.5 h-4.5 text-amber-400" />
              ) : (
                <Moon className="w-4.5 h-4.5 text-[#1976D2]" />
              )}
            </button>

            {/* 1-Click Quick Lock Screen Button */}
            {onQuickLock && (
              <button
                type="button"
                onClick={onQuickLock}
                className="inline-flex items-center justify-center gap-1.5 px-2.5 min-w-[42px] min-h-[42px] md:min-w-0 md:min-h-[36px] rounded-lg border border-[#DFE7F0] dark:border-amber-800/70 bg-white hover:bg-[#EAF4FF] hover:border-[#1976D2]/40 dark:bg-amber-950/40 dark:hover:bg-amber-950/70 text-[#263445] hover:text-[#155A9C] dark:text-amber-300 text-xs font-semibold transition-colors cursor-pointer shrink-0 whitespace-nowrap"
                title="Khóa nhanh màn hình (Alt+L hoặc Ctrl+Shift+L)"
              >
                <Lock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="hidden sm:inline whitespace-nowrap">Khóa nhanh</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </header>
  );
};

