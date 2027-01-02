/**
 * Hospital OS - Enterprise Healthcare Application Entry
 * Built with React, Tailwind CSS, Lucide Icons, Recharts, SheetJS & jsPDF
 */

import React, { Suspense, lazy, useState, useEffect, useRef } from 'react';
import { CloudOff, RefreshCw, WifiOff, X } from 'lucide-react';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { Header } from './components/common/Header';
import { Sidebar } from './components/common/Sidebar';
import { BreadcrumbBar } from './components/common/BreadcrumbBar';
import { ToastContainer } from './components/common/ToastContainer';
import { ConfirmModal } from './components/common/ConfirmModal';
import { GlobalSearchModal } from './components/common/GlobalSearchModal';
import { MobileBottomNav } from './components/pwa/MobileBottomNav';
import { PWAInstallBanner } from './components/pwa/PWAInstallBanner';
import { PWAInstallDialog } from './components/pwa/PWAInstallDialog';
import { NeonRecoveryBanner } from './components/settings/NeonRecoveryBanner';
import { DashboardView } from './components/dashboard/DashboardView';
import { ATTENDANCE_MODULE_IDS, CONFIG_MODULE_IDS, type ConfigModuleId } from './utils/moduleIds';
import type { AttendanceModuleId } from './types/attendance';

const TaskManagementView = lazy(() =>
  import('./components/tasks/TaskManagementView').then((m) => ({ default: m.TaskManagementView }))
);
const DocumentManagementView = lazy(() =>
  import('./components/documents/DocumentManagementView').then((m) => ({ default: m.DocumentManagementView }))
);
const SystemConfigHubView = lazy(() =>
  import('./components/settings/SystemConfigHubView').then((m) => ({ default: m.SystemConfigHubView }))
);
const ScheduleView = lazy(() =>
  import('./components/schedule/ScheduleView').then((m) => ({ default: m.ScheduleView }))
);
const WeeklyRosterView = lazy(() =>
  import('./components/schedule/WeeklyRosterView').then((m) => ({ default: m.WeeklyRosterView }))
);
const DiscussionView = lazy(() =>
  import('./components/discussion/DiscussionView').then((m) => ({ default: m.DiscussionView }))
);
const EquipmentManagementView = lazy(() =>
  import('./components/equipment/EquipmentManagementView').then((m) => ({ default: m.EquipmentManagementView }))
);
const RoomManagementView = lazy(() =>
  import('./components/rooms/RoomManagementView').then((m) => ({ default: m.RoomManagementView }))
);
const StaffManagementView = lazy(() =>
  import('./components/hr/StaffManagementView').then((m) => ({ default: m.StaffManagementView }))
);
const MeetingManagementView = lazy(() =>
  import('./components/meetings/MeetingManagementView').then((m) => ({ default: m.MeetingManagementView }))
);
const ReportsAnalyticsView = lazy(() =>
  import('./components/reports/ReportsAnalyticsView').then((m) => ({ default: m.ReportsAnalyticsView }))
);
const SyncHistoryView = lazy(() =>
  import('./components/reports/SyncHistoryView').then((m) => ({ default: m.SyncHistoryView }))
);
const AIEcosystemView = lazy(() =>
  import('./components/ai/AIEcosystemView').then((m) => ({ default: m.AIEcosystemView }))
);
const AttendanceHubView = lazy(() =>
  import('./components/attendance/AttendanceHubView').then((m) => ({ default: m.AttendanceHubView }))
);
import { AuthModal } from './components/auth/AuthModal';
import { LoginScreen } from './components/auth/LoginScreen';
import { QuickLockScreen } from './components/auth/QuickLockScreen';
import { storageService } from './services/storageService';
import { postgresSyncService, PREFERENCES_UPDATED_EVENT, type PostgresSyncState } from './services/postgresSyncService';
import { runThreeDaySmartSync } from './services/googleSheetReportService';
import { googleLeaveSheetService } from './services/googleLeaveSheetService';
import { scheduleLiveContextSync, syncLiveContextToServer } from './services/aiContextService';
import { REPORT_ARCHIVE_UPDATED_EVENT } from './services/reportArchiveService';
import { resolveEffectiveUserAccess } from './utils/rbac';
import { isUserAccountBlockedOrResigned } from './utils/staffStatus';
import {
  AUTO_LOCK_IDLE_STORAGE_KEY,
  clearLocalUnlockGuard,
  clearPendingActiveModule,
  clearPersistedScreenLock,
  clearTabSessionUnlocked,
  computeRemainingIdleMs,
  formatLockTimeLabel,
  markTabSessionUnlocked,
  normalizeAutoLockIdleSetting,
  readPendingActiveModule,
  readPersistedScreenLock,
  readSharedLastActivityAtMs,
  registerUnlockedTabResponder,
  resolveEffectiveAutoLockIdleSetting,
  savePendingActiveModule,
  subscribeAuthSyncEvents,
  writeLocalAutoLockIdleSetting,
  writeSharedLastActivityAtMs,
  type AutoLockIdleMinutes,
  type AutoLockIdleSetting,
  type PersistedScreenLockRecord
} from './utils/screenLockSync';
import {
  clearHttpRateLimit,
  isRateLimitCooldownActive,
  markHttpRateLimited
} from './utils/networkRateLimit';
import {
  applyFontScaleToDocument,
  FONT_SCALE_STORAGE_KEY,
  getFontScalePreset,
  normalizeFontScale,
  readLocalFontScale,
  writeLocalFontScale,
  type FontScaleMode
} from './utils/fontScale';
import { ToastMessage, TaskItem, DocumentItem, NotificationLog, User } from './types/hospital';

const ADMIN_ONLY_MODULES: string[] = CONFIG_MODULE_IDS;

function resolveInitialScreenLock(): {
  locked: boolean;
  record: PersistedScreenLockRecord | null;
  lockedUser: User | null;
} {
  const rec = readPersistedScreenLock();
  if (!rec || !rec.locked) {
    return { locked: false, record: null, lockedUser: null };
  }
  const users = storageService.getUsers();
  const matched = users.find((u) => u.id === rec.userId) || null;
  if (rec.mode === 'local') {
    if (!matched || isUserAccountBlockedOrResigned(matched, storageService.getStaffProfiles())) {
      clearPersistedScreenLock();
      clearPendingActiveModule();
      return { locked: false, record: null, lockedUser: null };
    }
    return { locked: true, record: rec, lockedUser: matched };
  }
  const fallbackUser: User =
    matched ||
    ({
      id: rec.userId,
      name: rec.userName || 'Cán bộ',
      email: '',
      role: (rec.userRole as User['role']) || 'Staff',
      department: rec.userDepartment || 'Khoa Cận Lâm Sàng',
      title: (rec.userTitle as User['title']) || 'Cán bộ',
      avatar: rec.userAvatar || ''
    } as User);
  return { locked: true, record: rec, lockedUser: fallbackUser };
}

export default function App() {
  const [initialLockSnapshot] = useState(() => resolveInitialScreenLock());
  const [currentUser, setCurrentUser] = useState<User>(
    () => initialLockSnapshot.lockedUser || storageService.getCurrentUser()
  );
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(() => storageService.isAuthenticated());
  const [activeModule, setActiveModule] = useState<string>('dashboard');
  const [themeMode, setThemeMode] = useState<'light' | 'dark' | 'system'>(() => {
    const serverPref = postgresSyncService.getPreference<'light' | 'dark' | 'system'>('theme_mode');
    if (serverPref === 'light' || serverPref === 'dark' || serverPref === 'system') return serverPref;
    if (!postgresSyncService.isActiveBackend()) {
      const saved = localStorage.getItem('theme_mode') as 'light' | 'dark' | 'system';
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    }
    const settings = storageService.getSettings();
    return settings.theme === 'dark' ? 'dark' : 'light';
  });

  const [fontScale, setFontScale] = useState<FontScaleMode>(() => {
    const serverPref = postgresSyncService.getPreference('font_scale');
    if (serverPref !== undefined) return normalizeFontScale(serverPref);
    return readLocalFontScale();
  });

  const [isSystemDark, setIsSystemDark] = useState<boolean>(() => {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState<boolean>(false);
  const [isPWAInstallOpen, setIsPWAInstallOpen] = useState<boolean>(false);

  // Global Search Modal State
  const [isGlobalSearchOpen, setIsGlobalSearchOpen] = useState<boolean>(false);
  const [globalSearchQuery, setGlobalSearchQuery] = useState<string>('');

  // Compute actual dark mode boolean
  const isDarkMode = themeMode === 'dark' ? true : themeMode === 'light' ? false : isSystemDark;

  // Listen to OS system dark mode changes
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (e: MediaQueryListEvent) => {
      setIsSystemDark(e.matches);
    };
    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  // Update DOM class and theme-color meta when theme changes
  useEffect(() => {
    if (isDarkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    const themeColor = isDarkMode ? '#0F172A' : '#1976D2';
    let runtimeMeta = document.querySelector('meta[data-runtime-theme-color="true"]') as HTMLMetaElement | null;
    if (!runtimeMeta) {
      runtimeMeta = document.createElement('meta');
      runtimeMeta.name = 'theme-color';
      runtimeMeta.setAttribute('data-runtime-theme-color', 'true');
      document.head.appendChild(runtimeMeta);
    }
    runtimeMeta.content = themeColor;
  }, [isDarkMode]);

  const handleThemeModeChange = (newMode: 'light' | 'dark' | 'system') => {
    setThemeMode(newMode);
    if (postgresSyncService.isActiveBackend()) {
      void postgresSyncService.savePreference('theme_mode', newMode);
    } else {
      localStorage.setItem('theme_mode', newMode);
    }
    const currentSettings = storageService.getSettings();
    storageService.saveSettings({ ...currentSettings, theme: newMode });
    
    const modeLabels = {
      light: 'Giao diện Sáng',
      dark: 'Giao diện Tối',
      system: 'Giao diện Theo hệ thống'
    };
    showToast('Chủ đề giao diện', `Đã chuyển sang ${modeLabels[newMode]}`, 'info');
  };

  useEffect(() => {
    applyFontScaleToDocument(fontScale);
  }, [fontScale]);

  const handleFontScaleChange = (nextScale: FontScaleMode) => {
    const normalized = normalizeFontScale(nextScale);
    setFontScale(normalized);
    applyFontScaleToDocument(normalized);
    writeLocalFontScale(normalized);
    if (postgresSyncService.isActiveBackend()) {
      void postgresSyncService.savePreference('font_scale', normalized);
    }
    const preset = getFontScalePreset(normalized);
    showToast('Cỡ chữ hiển thị', `Đã chuyển sang cỡ chữ ${preset.label} (${preset.percentLabel})`, 'info');
  };

  // Auth Modal & Quick Lock State (initialized synchronously from verified persistent lock record)
  const [isAuthOpen, setIsAuthOpen] = useState<boolean>(false);
  const [authMode, setAuthMode] = useState<'login' | 'change-password' | 'forgot-password'>('login');
  const [isScreenLocked, setIsScreenLocked] = useState<boolean>(() => initialLockSnapshot.locked);
  const [lockedAtLabel, setLockedAtLabel] = useState<string>(
    () => initialLockSnapshot.record?.lockedAtLabel || ''
  );
  const [lockoutUntilMs, setLockoutUntilMs] = useState<number>(
    () => initialLockSnapshot.record?.lockoutUntilMs || 0
  );
  const [autoLockIdleSetting, setAutoLockIdleSetting] = useState<AutoLockIdleSetting>(() =>
    resolveEffectiveAutoLockIdleSetting(
      postgresSyncService.getPreference('auto_lock_idle'),
      (initialLockSnapshot.lockedUser || storageService.getCurrentUser()).id
    )
  );

  // Global Toast Messages
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  // Confirm Modal state
  const [confirmModal, setConfirmModal] = useState<{
    isOpen: boolean;
    title: string;
    message: string;
    onConfirm: () => void;
    isDanger?: boolean;
  }>({
    isOpen: false,
    title: '',
    message: '',
    onConfirm: () => {}
  });

  // Modal Triggers
  const [isCreateTaskOpen, setIsCreateTaskOpen] = useState(false);
  const [isUploadDocOpen, setIsUploadDocOpen] = useState(false);
  const [pendingAuditRequest, setPendingAuditRequest] = useState<{
    startDate?: string;
    endDate?: string;
    year?: number;
    nonce: number;
  } | null>(null);
  const startupThreeDayDoneRef = useRef<boolean>(false);

  // Data States
  const [tasks, setTasks] = useState<TaskItem[]>(storageService.getTasks());
  const [documents, setDocuments] = useState<DocumentItem[]>(storageService.getDocuments());
  const [notifications, setNotifications] = useState<NotificationLog[]>(storageService.getNotifications());
  const [pgState, setPgState] = useState<PostgresSyncState>(() => postgresSyncService.getState());
  const [isCloudBannerDismissed, setIsCloudBannerDismissed] = useState(false);
  const [isBrowserOnline, setIsBrowserOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const lastConflictIdRef = useRef<number>(0);
  const isScreenLockedRef = useRef<boolean>(isScreenLocked);
  const activeModuleRef = useRef<string>(activeModule);
  const currentUserRef = useRef<User>(currentUser);
  const wasPgLockedRef = useRef<boolean>(initialLockSnapshot.locked);
  const lastActivityAtMsRef = useRef<number>(Date.now());

  useEffect(() => {
    isScreenLockedRef.current = isScreenLocked;
  }, [isScreenLocked]);

  useEffect(() => {
    activeModuleRef.current = activeModule;
  }, [activeModule]);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  const canAccessModuleForUser = (mod: string, targetUser: User): boolean => {
    if (ATTENDANCE_MODULE_IDS.includes(mod as AttendanceModuleId)) {
      const access = resolveEffectiveUserAccess(
        targetUser,
        storageService.getStaffProfiles(),
        storageService.getDepartments(),
        storageService.getRooms()
      );
      return access.isSystemAdmin || access.permissions.canViewAttendance !== false;
    }
    if (!ADMIN_ONLY_MODULES.includes(mod)) return true;
    const access = resolveEffectiveUserAccess(
      targetUser,
      storageService.getStaffProfiles(),
      storageService.getDepartments(),
      storageService.getRooms()
    );
    if (access.isSystemAdmin) return true;
    return mod === 'users' && access.permissions.canConfigureRBAC;
  };

  const restorePendingModuleForUser = (userId: string, overrideUser?: User) => {
    const pending = readPendingActiveModule(userId);
    clearPendingActiveModule();
    if (!pending) return;
    const targetUser =
      overrideUser ||
      storageService.getUsers().find((u) => u.id === userId) ||
      currentUserRef.current;
    if (canAccessModuleForUser(pending, targetUser)) {
      setActiveModule(pending);
    } else {
      setActiveModule('dashboard');
    }
  };

  // Storage & PostgreSQL server sync lifecycle
  useEffect(() => {
    void postgresSyncService.init();
    const unsubscribe = storageService.subscribe(() => {
      setTasks(storageService.getTasks());
      setDocuments(storageService.getDocuments());
      setNotifications(storageService.getNotifications());
      if (!isScreenLockedRef.current || storageService.isAuthenticated()) {
        setCurrentUser(storageService.getCurrentUser());
      }
      setIsAuthenticated(storageService.isAuthenticated());
      if (storageService.getIsApplyingRemote()) {
        const remoteTheme =
          postgresSyncService.getPreference<'light' | 'dark' | 'system'>('theme_mode') ||
          storageService.getSettings().theme;
        if (remoteTheme === 'light' || remoteTheme === 'dark' || remoteTheme === 'system') {
          setThemeMode(remoteTheme);
          if (!postgresSyncService.isActiveBackend()) {
            localStorage.setItem('theme_mode', remoteTheme);
          }
        }
      }
      if (
        storageService.isAuthenticated() &&
        !isScreenLockedRef.current &&
        !postgresSyncService.getState().locked
      ) {
        scheduleLiveContextSync(1200);
      }
    });
    const handlePrefsUpdated = () => {
      const prefTheme = postgresSyncService.getPreference<'light' | 'dark' | 'system'>('theme_mode');
      if (prefTheme === 'light' || prefTheme === 'dark' || prefTheme === 'system') {
        setThemeMode(prefTheme);
      }
      const prefFontScale = postgresSyncService.getPreference('font_scale');
      if (prefFontScale !== undefined) {
        const normalizedScale = normalizeFontScale(prefFontScale);
        setFontScale(normalizedScale);
        writeLocalFontScale(normalizedScale);
      }
      const prefAutoLock = postgresSyncService.getPreference('auto_lock_idle');
      if (prefAutoLock !== undefined) {
        const resolved = resolveEffectiveAutoLockIdleSetting(prefAutoLock, currentUserRef.current.id);
        setAutoLockIdleSetting(resolved);
        writeLocalAutoLockIdleSetting(resolved, currentUserRef.current.id);
      } else {
        setAutoLockIdleSetting(
          resolveEffectiveAutoLockIdleSetting(undefined, currentUserRef.current.id)
        );
      }
    };
    const unsubPg = postgresSyncService.subscribe(() => {
      const next = postgresSyncService.getState();
      setPgState(next);
      if (next.status === 'error') {
        setIsCloudBannerDismissed(false);
      }
      if (next.lastConflictNotice && next.lastConflictNotice.id !== lastConflictIdRef.current) {
        lastConflictIdRef.current = next.lastConflictNotice.id;
        showToast('Xung đột đồng bộ dữ liệu', next.lastConflictNotice.message, 'warning');
        postgresSyncService.dismissConflictNotice();
      }
      if (next.configured && !next.authenticated && next.status === 'needs_login') {
        wasPgLockedRef.current = false;
        setIsScreenLocked(false);
        setLockedAtLabel('');
        setLockoutUntilMs(0);
        setIsAuthOpen(false);
        setIsGlobalSearchOpen(false);
        setIsAuthenticated(false);
        return;
      }
      if (next.locked) {
        wasPgLockedRef.current = true;
        if (next.sessionUserId && activeModuleRef.current) {
          savePendingActiveModule(next.sessionUserId, activeModuleRef.current);
        }
        setIsAuthOpen(false);
        setIsGlobalSearchOpen(false);
        setIsMobileSidebarOpen(false);
        setIsScreenLocked(true);
        if (next.lockedAtMs) {
          setLockedAtLabel(formatLockTimeLabel(next.lockedAtMs));
        }
        setLockoutUntilMs(next.lockoutUntilMs || 0);
        return;
      }
      if (
        next.configured &&
        next.authenticated &&
        !next.locked &&
        next.status === 'synced' &&
        (wasPgLockedRef.current || isScreenLockedRef.current)
      ) {
        wasPgLockedRef.current = false;
        setIsScreenLocked(false);
        setLockedAtLabel('');
        setLockoutUntilMs(0);
        const uid = next.sessionUserId || currentUserRef.current.id;
        if (uid) {
          restorePendingModuleForUser(uid);
        }
      }
    });
    const unsubCrossTab = subscribeAuthSyncEvents((evt) => {
      if (evt.type === 'LOCK') {
        const hasSession =
          storageService.isAuthenticated() ||
          postgresSyncService.isAuthenticatedSession() ||
          isScreenLockedRef.current;
        if (!hasSession) return;
        clearTabSessionUnlocked();
        savePendingActiveModule(currentUserRef.current.id, activeModuleRef.current);
        setIsAuthOpen(false);
        setIsGlobalSearchOpen(false);
        setIsMobileSidebarOpen(false);
        setIsScreenLocked(true);
        setLockedAtLabel(evt.lockedAtLabel || formatLockTimeLabel(evt.lockedAtMs));
        postgresSyncService.applyExternalCrossTabLock(evt.lockedAtMs);
        return;
      }
      if (evt.type === 'UNLOCK') {
        if (postgresSyncService.isActiveBackend()) {
          void postgresSyncService.syncAfterExternalUnlock().then((unlocked) => {
            if (unlocked) {
              setIsScreenLocked(false);
              setLockedAtLabel('');
              setLockoutUntilMs(0);
              setIsAuthenticated(true);
              restorePendingModuleForUser(evt.userId);
            }
          });
          return;
        }
        const persisted = readPersistedScreenLock();
        if (persisted?.locked) return;
        if (evt.userId !== currentUserRef.current.id) return;
        const matched = storageService.getUsers().find((u) => u.id === evt.userId);
        if (!matched || isUserAccountBlockedOrResigned(matched, storageService.getStaffProfiles())) {
          return;
        }
        markTabSessionUnlocked('local', matched.id);
        storageService.setCurrentUser(matched);
        storageService.setAuthenticated(true);
        setCurrentUser(matched);
        setIsAuthenticated(true);
        setIsScreenLocked(false);
        setLockedAtLabel('');
        setLockoutUntilMs(0);
        restorePendingModuleForUser(matched.id, matched);
        return;
      }
      if (evt.type === 'LOGOUT') {
        postgresSyncService.resetSessionFromExternalLogout();
        storageService.setAuthenticated(false);
        clearPersistedScreenLock();
        clearLocalUnlockGuard();
        clearPendingActiveModule();
        clearTabSessionUnlocked();
        setIsScreenLocked(false);
        setLockedAtLabel('');
        setLockoutUntilMs(0);
        setIsAuthOpen(false);
        setIsGlobalSearchOpen(false);
        setIsAuthenticated(false);
      }
    });
    const unsubUnlockedResponder = registerUnlockedTabResponder(
      () =>
        storageService.isAuthenticated() &&
        !isScreenLockedRef.current &&
        !postgresSyncService.getState().locked
    );
    const handleReportArchiveUpdated = () => {
      if (
        storageService.isAuthenticated() &&
        !isScreenLockedRef.current &&
        !postgresSyncService.getState().locked
      ) {
        scheduleLiveContextSync(900);
      }
    };
    const handleOnline = () => {
      setIsBrowserOnline(true);
      if (!isScreenLockedRef.current && !postgresSyncService.getState().locked) {
        void postgresSyncService.flushPendingSync();
      }
    };
    const handleOffline = () => {
      setIsBrowserOnline(false);
    };
    const handleStorageAutoLockSync = (e: StorageEvent) => {
      if (e.key === AUTO_LOCK_IDLE_STORAGE_KEY) {
        setAutoLockIdleSetting(
          resolveEffectiveAutoLockIdleSetting(
            postgresSyncService.getPreference('auto_lock_idle'),
            currentUserRef.current.id
          )
        );
      } else if (e.key === FONT_SCALE_STORAGE_KEY && e.newValue) {
        setFontScale(normalizeFontScale(e.newValue));
      }
    };
    window.addEventListener(REPORT_ARCHIVE_UPDATED_EVENT, handleReportArchiveUpdated);
    window.addEventListener(PREFERENCES_UPDATED_EVENT, handlePrefsUpdated);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('storage', handleStorageAutoLockSync);
    return () => {
      unsubscribe();
      unsubPg();
      unsubCrossTab();
      unsubUnlockedResponder();
      window.removeEventListener(REPORT_ARCHIVE_UPDATED_EVENT, handleReportArchiveUpdated);
      window.removeEventListener(PREFERENCES_UPDATED_EVENT, handlePrefsUpdated);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('storage', handleStorageAutoLockSync);
      postgresSyncService.destroy();
    };
  }, []);

  // Trigger AI live context sync only when authenticated AND unlocked
  useEffect(() => {
    if (isAuthenticated && !isScreenLocked && !postgresSyncService.getState().locked) {
      scheduleLiveContextSync(400);
    }
  }, [isAuthenticated, isScreenLocked]);

  useEffect(() => {
    if (!isAuthenticated || isScreenLocked) return;
    let lastHeartbeatAtMs = 0;
    let lastBridgeCheckAtMs = 0;

    const verifyAndResyncBridge = async (force = false) => {
      if (isScreenLockedRef.current || postgresSyncService.getState().locked) return;
      if (!storageService.isAuthenticated() || !postgresSyncService.isAuthenticatedSession()) return;
      if (document.visibilityState !== 'visible') return;
      if (isRateLimitCooldownActive()) return;
      const now = Date.now();
      if (!force && now - lastBridgeCheckAtMs < 20000) return;
      lastBridgeCheckAtMs = now;

      const settings = storageService.getSettings();
      const hasToken =
        (settings.telegramBotToken || '').trim().length > 10 ||
        Boolean(settings.hasTelegramBotToken);
      const qaEnabled = settings.telegramQaEnabled !== false;
      try {
        const res = await fetch('/api/telegram/status', {
          headers: postgresSyncService.getAuthHeaders(),
          credentials: 'include'
        });
        if (res.status === 429) {
          markHttpRateLimited(res.headers.get('retry-after'));
          return;
        }
        if (!res.ok) return;
        clearHttpRateLimit();
        const json = await res.json();
        const st = json?.data;
        if (!st) return;
        const needsContext = !st.hasLiveContext;
        const blockedByGuard = Boolean(
          st.conflictDetected ||
            st.pausedByUser ||
            st.standbyMode ||
            st.webhookUrl ||
            st.startingPolling ||
            st.reconnecting
        );
        const needsBot = hasToken && qaEnabled && (!st.configured || (!st.pollingActive && !blockedByGuard));
        if (needsContext || needsBot) {
          await syncLiveContextToServer(true);
        }

        const nowMs = Date.now();
        if (nowMs - lastHeartbeatAtMs >= 50000) {
          lastHeartbeatAtMs = nowMs;
          await fetch('/api/alerts/heartbeat', {
            method: 'POST',
            headers: postgresSyncService.getAuthHeaders(),
            credentials: 'include'
          }).catch(() => {});
        }
      } catch {
        // ignore transient offline checks
      }
    };

    const startupTimer = window.setTimeout(() => {
      void verifyAndResyncBridge(true);
    }, 2000);

    const handleFocus = () => {
      void verifyAndResyncBridge(false);
    };
    window.addEventListener('focus', handleFocus);
    const intervalId = window.setInterval(() => {
      void verifyAndResyncBridge(false);
    }, 60000);

    return () => {
      window.clearTimeout(startupTimer);
      window.removeEventListener('focus', handleFocus);
      window.clearInterval(intervalId);
    };
  }, [isAuthenticated, isScreenLocked]);

  // Background periodic auto-sync of leave schedule to Google Sheets (paused while locked)
  useEffect(() => {
    if (!isAuthenticated || isScreenLocked) return;
    return googleLeaveSheetService.startAutoSyncScheduler();
  }, [isAuthenticated, isScreenLocked]);

  // Automatic 3-day smart sync on app startup (paused while locked, resumes once unlocked)
  useEffect(() => {
    if (!isAuthenticated || isScreenLocked || startupThreeDayDoneRef.current) return;

    let cancelled = false;
    let fallbackTimer: number | undefined;

    const executeStartupThreeDaySync = async () => {
      if (cancelled || startupThreeDayDoneRef.current || isScreenLockedRef.current) return;
      startupThreeDayDoneRef.current = true;
      if (fallbackTimer) window.clearTimeout(fallbackTimer);

      const startupAccess = resolveEffectiveUserAccess(
        storageService.getCurrentUser(),
        storageService.getStaffProfiles(),
        storageService.getDepartments(),
        storageService.getRooms()
      );
      if (postgresSyncService.isActiveBackend() && startupAccess.tier === 'staff') {
        return;
      }

      const outcome = await runThreeDaySmartSync('startup_3d_auto');
      if (cancelled || !outcome.ran) return;

      const criticalYearIssue = outcome.yearIssues.find(
        (i) => i.reason === 'missing_year_link' || i.reason === 'year_mismatch'
      );

      if (criticalYearIssue) {
        showToast(
          criticalYearIssue.reason === 'year_mismatch'
            ? `Sai năm liên kết Google Sheet (${criticalYearIssue.year})`
            : `Cần cập nhật liên kết Google Sheet Năm ${criticalYearIssue.year}`,
          criticalYearIssue.message,
          'error'
        );
      } else if (outcome.entry?.status === 'error') {
        showToast(
          'Lỗi cập nhật số liệu tự động',
          outcome.entry.summary,
          'warning'
        );
      } else if (outcome.updatedFromSheetCount > 0 || outcome.autoWrittenCount > 0) {
        const parts: string[] = [];
        if (outcome.updatedFromSheetCount > 0) {
          parts.push(`ghi đè ${outcome.updatedFromSheetCount} mục dịch vụ khớp Google Sheet (đã lưu lịch sử dữ liệu gốc & thay thế)`);
        }
        if (outcome.autoWrittenCount > 0) {
          parts.push(`ghi mới ${outcome.autoWrittenCount} ô trống`);
        }
        showToast(
          'Đồng bộ tự động 3 ngày gần nhất',
          `Đã rà soát và ${parts.join(', ')}.`,
          'success'
        );
      } else if (outcome.alertDiscrepancies.length > 0) {
        showToast(
          'Cảnh báo sai lệch 3 ngày gần nhất',
          `Phát hiện ${outcome.alertDiscrepancies.length} mục sai lệch giữa Hệ thống và Google Sheet.`,
          'warning'
        );
      }
    };

    const currentPg = postgresSyncService.getState();
    if (currentPg.status !== 'checking' && currentPg.status !== 'syncing') {
      const quickTimer = window.setTimeout(() => {
        void executeStartupThreeDaySync();
      }, 900);
      return () => {
        cancelled = true;
        window.clearTimeout(quickTimer);
      };
    }

    const unsubPg = postgresSyncService.subscribe(() => {
      const nextPg = postgresSyncService.getState();
      if (nextPg.status !== 'checking' && nextPg.status !== 'syncing') {
        unsubPg();
        void executeStartupThreeDaySync();
      }
    });

    fallbackTimer = window.setTimeout(() => {
      unsubPg();
      void executeStartupThreeDaySync();
    }, 5500);

    return () => {
      cancelled = true;
      unsubPg();
      if (fallbackTimer) window.clearTimeout(fallbackTimer);
    };
  }, [isAuthenticated, isScreenLocked]);

  // Admin / delegated RBAC access guard
  const canOpenAdminModule = (mod: string) => canAccessModuleForUser(mod, currentUser);

  useEffect(() => {
    if (!canOpenAdminModule(activeModule)) {
      setActiveModule('dashboard');
    }
  }, [activeModule, currentUser]);

  const handleChangeAutoLockIdleSetting = (nextSetting: AutoLockIdleSetting) => {
    const normalized = normalizeAutoLockIdleSetting(nextSetting);
    const now = Date.now();
    lastActivityAtMsRef.current = now;
    writeSharedLastActivityAtMs(now);
    setAutoLockIdleSetting(normalized);
    writeLocalAutoLockIdleSetting(normalized, currentUser.id);
    if (postgresSyncService.isActiveBackend()) {
      void postgresSyncService.savePreference('auto_lock_idle', normalized);
    }
    window.dispatchEvent(
      new CustomEvent(PREFERENCES_UPDATED_EVENT, { detail: { autoLockIdle: normalized } })
    );
    if (normalized.enabled) {
      showToast(
        'Đã bật tự động khóa',
        `Hệ thống sẽ tự động khóa màn hình sau ${normalized.minutes} phút không sử dụng.`,
        'success'
      );
    } else {
      showToast('Đã tắt tự động khóa', 'Tính năng tự động khóa màn hình khi không sử dụng đã được tắt.', 'info');
    }
  };

  useEffect(() => {
    setAutoLockIdleSetting(
      resolveEffectiveAutoLockIdleSetting(
        postgresSyncService.getPreference('auto_lock_idle'),
        currentUser.id
      )
    );
  }, [currentUser.id]);

  const handleQuickLock = (
    reason: 'manual' | 'idle_timeout' = 'manual',
    idleMinutes?: AutoLockIdleMinutes
  ) => {
    if (!isAuthenticated || isScreenLockedRef.current) return;
    const activeUser = currentUserRef.current;
    clearTabSessionUnlocked();
    savePendingActiveModule(activeUser.id, activeModuleRef.current);
    const nowLabel = formatLockTimeLabel();
    setLockedAtLabel(nowLabel);
    setLockoutUntilMs(0);
    setIsAuthOpen(false);
    setIsGlobalSearchOpen(false);
    setIsMobileSidebarOpen(false);
    setIsScreenLocked(true);
    void postgresSyncService.lockScreen(activeUser);
    if (reason === 'idle_timeout') {
      showToast(
        'Tự động khóa màn hình',
        `Đã tự động khóa do không sử dụng sau ${idleMinutes || autoLockIdleSetting.minutes} phút.`,
        'warning'
      );
    } else {
      showToast('Đã khóa nhanh màn hình', 'Nhập mật khẩu của bạn để mở khóa lại.', 'info');
    }
  };

  // Idle auto-lock monitor (supports 5 or 10 minutes inactivity, including sleep/background wakeups)
  useEffect(() => {
    if (!isAuthenticated || isScreenLocked || !autoLockIdleSetting.enabled) return;

    const nowInit = Date.now();
    lastActivityAtMsRef.current = nowInit;
    writeSharedLastActivityAtMs(nowInit);
    let lastSharedWriteAtMs = nowInit;

    const recordActivity = () => {
      if (isScreenLockedRef.current) return;
      const now = Date.now();
      if (now - lastActivityAtMsRef.current >= 1000) {
        lastActivityAtMsRef.current = now;
      }
      if (now - lastSharedWriteAtMs >= 15000) {
        lastSharedWriteAtMs = now;
        writeSharedLastActivityAtMs(now);
      }
    };

    const checkIdle = () => {
      if (isScreenLockedRef.current) return;
      const now = Date.now();
      const sharedLast = readSharedLastActivityAtMs();
      const effectiveLast = Math.max(lastActivityAtMsRef.current, sharedLast);
      if (effectiveLast > lastActivityAtMsRef.current) {
        lastActivityAtMsRef.current = effectiveLast;
      }
      if (computeRemainingIdleMs(effectiveLast, autoLockIdleSetting, now) <= 0) {
        handleQuickLock('idle_timeout', autoLockIdleSetting.minutes);
      }
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        checkIdle();
      }
    };

    const events: Array<keyof WindowEventMap> = [
      'mousemove',
      'mousedown',
      'keydown',
      'touchstart',
      'scroll',
      'wheel',
      'click',
      'input'
    ];
    events.forEach((evtName) => window.addEventListener(evtName, recordActivity, { passive: true }));
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    const intervalId = window.setInterval(checkIdle, 5000);

    return () => {
      window.clearInterval(intervalId);
      events.forEach((evtName) => window.removeEventListener(evtName, recordActivity));
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, [isAuthenticated, isScreenLocked, autoLockIdleSetting.enabled, autoLockIdleSetting.minutes]);

  // Global Keyboard Shortcuts: Ctrl+K (Search), Alt+L or Ctrl/Cmd+Shift+L (Quick Lock)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isAuthenticated || isScreenLocked) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsGlobalSearchOpen(prev => !prev);
        return;
      }
      if (
        (e.altKey && e.key.toLowerCase() === 'l') ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l')
      ) {
        e.preventDefault();
        handleQuickLock();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isAuthenticated, isScreenLocked]);

  // Dark mode effect
  useEffect(() => {
    if (isDarkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [isDarkMode]);

  // Navigate from Search
  const handleNavigateWithSearch = (module: string, targetId?: string, extraData?: any) => {
    if (!canOpenAdminModule(module)) {
      showToast('Phân quyền hạn chế', 'Chức năng này chỉ dành riêng cho tài khoản Quản trị viên (Admin).', 'warning');
      return;
    }
    setActiveModule(module);
    showToast('Điều hướng thành công', `Đã chuyển đến phân hệ ${module.toUpperCase()}${targetId ? ` (Mã: #${targetId})` : ''}`, 'info');
  };

  // Toast Helper with guaranteed unique IDs
  const toastCounterRef = useRef<number>(0);
  const showToast = (
    title: string,
    message: string,
    type: 'success' | 'error' | 'warning' | 'info' = 'info',
    options?: { actionLabel?: string; actionUrl?: string; durationMs?: number }
  ) => {
    toastCounterRef.current += 1;
    const uniqueId = `toast-${Date.now()}-${toastCounterRef.current}-${Math.random().toString(36).slice(2, 7)}`;
    const durationMs =
      typeof options?.durationMs === 'number' && options.durationMs > 0
        ? options.durationMs
        : options?.actionUrl
          ? 6500
          : 4000;
    const newToast: ToastMessage = {
      id: uniqueId,
      type,
      title,
      message,
      ...(options?.actionLabel ? { actionLabel: options.actionLabel } : {}),
      ...(options?.actionUrl ? { actionUrl: options.actionUrl } : {}),
      durationMs,
    };
    setToasts(prev => [...prev, newToast]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== uniqueId));
    }, durationMs);
  };

  const handleDismissToast = (id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  // Confirm Modal Helper
  const triggerConfirm = (title: string, message: string, onConfirm: () => void, isDanger = false) => {
    setConfirmModal({
      isOpen: true,
      title,
      message,
      onConfirm: () => {
        onConfirm();
        setConfirmModal(prev => ({ ...prev, isOpen: false }));
      },
      isDanger
    });
  };

  const serverDeniedSession =
    pgState.configured &&
    !pgState.authenticated &&
    pgState.status !== 'checking' &&
    pgState.status !== 'syncing';

  // Avoid flashing LoginScreen while checking/restoring HttpOnly cookie session on F5 or new tabs
  if (
    !isScreenLocked &&
    !isAuthenticated &&
    (pgState.status === 'checking' || (pgState.configured && pgState.authenticated && pgState.status === 'syncing'))
  ) {
    return (
      <div className={`${isDarkMode ? 'dark' : ''} min-h-screen flex items-center justify-center bg-[#F4F7FB] dark:bg-[#0F172A] text-[#263445] dark:text-slate-100 p-6`}>
        <div className="bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-800 rounded-xl px-6 py-5 shadow-2xs flex items-center gap-3.5 max-w-md w-full">
          <RefreshCw className="w-5 h-5 text-[#1976D2] animate-spin shrink-0" />
          <div className="min-w-0">
            <p className="text-sm font-semibold truncate">Đang khôi phục phiên làm việc...</p>
            <p className="text-xs text-[#718096] dark:text-slate-400 truncate mt-0.5">
              Đang kết nối và đồng bộ dữ liệu từ PostgreSQL
            </p>
          </div>
        </div>
      </div>
    );
  }

  // Full-screen Quick Lock Portal MUST run before !isAuthenticated fallback (fail-closed across F5)
  if (isScreenLocked && !serverDeniedSession) {
    return (
      <div className={isDarkMode ? 'dark' : ''}>
        <QuickLockScreen
          user={currentUser}
          lockedAt={lockedAtLabel}
          initialLockoutUntilMs={lockoutUntilMs}
          isDarkMode={isDarkMode}
          onToggleTheme={() => {
            handleThemeModeChange(isDarkMode ? 'light' : 'dark');
          }}
          onUnlockSuccess={(user) => {
            const now = Date.now();
            lastActivityAtMsRef.current = now;
            writeSharedLastActivityAtMs(now);
            setCurrentUser(user);
            setIsAuthenticated(true);
            setIsScreenLocked(false);
            setLockedAtLabel('');
            setLockoutUntilMs(0);
            restorePendingModuleForUser(user.id, user);
          }}
          onSessionRevoked={() => {
            setIsScreenLocked(false);
            setLockedAtLabel('');
            setLockoutUntilMs(0);
            setIsAuthenticated(false);
            void postgresSyncService.refreshServerStatus();
          }}
          onSwitchAccount={async () => {
            setIsScreenLocked(false);
            setLockedAtLabel('');
            setLockoutUntilMs(0);
            setIsAuthenticated(false);
            await postgresSyncService.logout();
            storageService.logout();
            void postgresSyncService.refreshServerStatus();
            showToast('Đã đăng xuất', 'Vui lòng chọn tài khoản khác để đăng nhập.', 'info');
          }}
          onShowToast={showToast}
        />
        <ToastContainer toasts={toasts} onDismiss={handleDismissToast} />
      </div>
    );
  }

  // Full-screen Login Portal when user starts app, logs out, or session revoked
  if (!isAuthenticated) {
    return (
      <div className={isDarkMode ? 'dark' : ''}>
        <LoginScreen
          onLoginSuccess={(user) => {
            const now = Date.now();
            lastActivityAtMsRef.current = now;
            writeSharedLastActivityAtMs(now);
            setCurrentUser(user);
            setIsAuthenticated(true);
            setIsScreenLocked(false);
            setLockedAtLabel('');
            setLockoutUntilMs(0);
            showToast('Đăng nhập thành công', `Chào mừng ${user.name} đã đăng nhập hệ thống!`, 'success');
          }}
          onShowToast={showToast}
          isDarkMode={isDarkMode}
          onToggleTheme={() => {
            handleThemeModeChange(isDarkMode ? 'light' : 'dark');
          }}
        />
        {/* Floating Toast Message System on Login Screen */}
        <ToastContainer toasts={toasts} onDismiss={handleDismissToast} />
      </div>
    );
  }

  return (
    <div className="flex min-h-dvh md:h-dvh bg-[#F4F7FB] dark:bg-[#0F172A] text-[#263445] dark:text-slate-100 font-sans md:overflow-hidden transition-colors print:h-auto print:overflow-visible print:bg-white">
      {/* Sidebar Navigation (Desktop rail + Mobile slide-out drawer) */}
      <Sidebar
        activeModule={activeModule}
        onSelectModule={setActiveModule}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed(!sidebarCollapsed)}
        mobileOpen={isMobileSidebarOpen}
        onCloseMobile={() => setIsMobileSidebarOpen(false)}
        onOpenInstallDialog={() => setIsPWAInstallOpen(true)}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-h-dvh md:h-dvh md:overflow-hidden min-w-0 print:h-auto print:overflow-visible">
        <Header
          onOpenSearchModal={(query) => {
            setGlobalSearchQuery(query || '');
            setIsGlobalSearchOpen(true);
          }}
          onNavigateModule={handleNavigateWithSearch}
          onOpenNewTask={() => {
            setActiveModule('tasks');
            setIsCreateTaskOpen(true);
          }}
          onOpenNewDoc={() => {
            setActiveModule('documents');
            setIsUploadDocOpen(true);
          }}
          onToggleTheme={() => {
            handleThemeModeChange(isDarkMode ? 'light' : 'dark');
          }}
          onChangeThemeMode={handleThemeModeChange}
          themeMode={themeMode}
          fontScale={fontScale}
          onChangeFontScale={handleFontScaleChange}
          isDarkMode={isDarkMode}
          activeModule={activeModule}
          onOpenAuth={(mode) => {
            setAuthMode(mode);
            setIsAuthOpen(true);
          }}
          onQuickLock={() => handleQuickLock('manual')}
          autoLockIdleSetting={autoLockIdleSetting}
          onChangeAutoLockIdleSetting={handleChangeAutoLockIdleSetting}
          onShowToast={showToast}
          onOpenMobileMenu={() => setIsMobileSidebarOpen(true)}
          onOpenInstallDialog={() => setIsPWAInstallOpen(true)}
        />

        {/* HIS Hierarchical Breadcrumb Bar */}
        <BreadcrumbBar
          activeModule={activeModule}
          onNavigateModule={setActiveModule}
          defaultConfigModule={canOpenAdminModule('settings') ? 'settings' : 'users'}
        />

        {(!isBrowserOnline || (pgState.configured && pgState.status === 'error' && !isCloudBannerDismissed)) && (
          <div className="px-3 sm:px-4 md:px-5 py-2 border-b text-xs flex flex-wrap items-center justify-between gap-2 bg-rose-50 dark:bg-rose-950/35 border-rose-200 dark:border-rose-900/60 text-rose-800 dark:text-rose-200 print:hidden">
            <div className="flex items-start sm:items-center gap-2 min-w-0 flex-1">
              {!isBrowserOnline ? <WifiOff className="w-4 h-4 shrink-0 mt-0.5 sm:mt-0" /> : <CloudOff className="w-4 h-4 shrink-0 mt-0.5 sm:mt-0" />}
              <span className="line-clamp-2 sm:truncate leading-relaxed">
                {!isBrowserOnline ? (
                  <>
                    <strong>Mất kết nối mạng:</strong> Các thay đổi đang được lưu tạm cục bộ
                    {pgState.pendingChangesCount > 0 ? ` (${pgState.pendingChangesCount} mục chờ đồng bộ)` : ''} và sẽ tự động gửi khi có mạng trở lại.
                  </>
                ) : (
                  <>
                    <strong>Lỗi đồng bộ PostgreSQL:</strong> {pgState.errorMessage || 'Không thể kết nối tới cơ sở dữ liệu máy chủ.'}
                    {pgState.pendingChangesCount > 0 ? ` (${pgState.pendingChangesCount} thay đổi đang chờ gửi lại)` : ''}
                  </>
                )}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {isBrowserOnline && (
                <button
                  type="button"
                  onClick={() => void postgresSyncService.flushPendingSync().then(() => postgresSyncService.refreshServerStatus())}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-700 text-white font-semibold text-[11px] cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Thử lại</span>
                </button>
              )}
              {isBrowserOnline && (
                <button
                  type="button"
                  onClick={() => setIsCloudBannerDismissed(true)}
                  className="p-1 rounded-md hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
                  title="Ẩn thông báo này"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        <NeonRecoveryBanner isAdmin={canOpenAdminModule('settings') && currentUser.role === 'Admin'} />

        <main className="flex-1 md:overflow-y-auto px-3 pt-3 sm:px-3.5 sm:pt-3.5 md:px-4 md:pt-4 pb-[calc(5.5rem+env(safe-area-inset-bottom))] md:pb-4 custom-scrollbar print:overflow-visible print:p-0">
          {activeModule === 'dashboard' && (
            <PWAInstallBanner
              onOpenInstallDialog={() => setIsPWAInstallOpen(true)}
              onShowToast={showToast}
            />
          )}
          <ErrorBoundary fallbackTitle="Không thể hiển thị phân hệ này">
          <Suspense
            fallback={
              <div className="flex items-center justify-center py-16">
                <div className="flex items-center gap-2.5 text-xs font-semibold text-[#5C6F84] dark:text-slate-300 bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-800 rounded-xl px-4 py-3 shadow-2xs">
                  <RefreshCw className="w-4 h-4 text-[#1976D2] animate-spin" />
                  <span>Đang tải phân hệ...</span>
                </div>
              </div>
            }
          >
          {activeModule === 'dashboard' && (
            <DashboardView
              tasks={tasks}
              documents={documents}
              onNavigateModule={setActiveModule}
              onOpenNewTask={() => {
                setActiveModule('tasks');
                setIsCreateTaskOpen(true);
              }}
              onOpenNewDoc={() => {
                setActiveModule('documents');
                setIsUploadDocOpen(true);
              }}
              onShowToast={showToast}
            />
          )}

          {activeModule === 'ai-ecosystem' && (
            <AIEcosystemView
              onShowToast={showToast}
              onNavigateModule={setActiveModule}
            />
          )}

          {activeModule === 'tasks' && (
            <TaskManagementView
              tasks={tasks}
              onTasksUpdated={() => setTasks(storageService.getTasks())}
              onShowToast={showToast}
              onConfirmAction={triggerConfirm}
              isCreateOpen={isCreateTaskOpen}
              onCloseCreateModal={() => setIsCreateTaskOpen(false)}
            />
          )}

          {activeModule === 'documents' && (
            <DocumentManagementView
              documents={documents}
              onDocumentsUpdated={() => setDocuments(storageService.getDocuments())}
              onShowToast={showToast}
              onConfirmAction={triggerConfirm}
              isUploadOpen={isUploadDocOpen}
              onCloseUploadModal={() => setIsUploadDocOpen(false)}
            />
          )}

          {activeModule === 'reports' && (
            <ReportsAnalyticsView
              pendingAuditRequest={pendingAuditRequest}
              onClearPendingAuditRequest={() => setPendingAuditRequest(null)}
              onShowToast={showToast}
              onOpenSettings={() => setActiveModule('settings')}
            />
          )}

          {activeModule === 'sync-history' && (
            <SyncHistoryView
              onShowToast={showToast}
              onOpenRangeAudit={(startDate, endDate, year) => {
                setPendingAuditRequest({
                  startDate,
                  endDate,
                  year,
                  nonce: Date.now()
                });
                setActiveModule('reports');
              }}
            />
          )}

          {activeModule === 'equipment' && (
            <EquipmentManagementView />
          )}

          {activeModule === 'rooms' && (
            <RoomManagementView />
          )}

          {activeModule === 'hr' && (
            <StaffManagementView onShowToast={showToast} />
          )}

          {activeModule === 'meetings' && (
            <MeetingManagementView onShowToast={showToast} />
          )}

          {activeModule === 'schedule' && (
            <ScheduleView onShowToast={showToast} onConfirmAction={triggerConfirm} />
          )}

          {activeModule === 'weekly-roster' && (
            <WeeklyRosterView onShowToast={showToast} />
          )}

          {activeModule === 'discussion' && (
            <DiscussionView />
          )}

          {ATTENDANCE_MODULE_IDS.includes(activeModule as AttendanceModuleId) && (
            <AttendanceHubView
              activeModule={activeModule as AttendanceModuleId}
              onSelectModule={setActiveModule}
              onShowToast={showToast}
            />
          )}

          {CONFIG_MODULE_IDS.includes(activeModule as ConfigModuleId) && (
            <SystemConfigHubView
              activeTab={activeModule as ConfigModuleId}
              onSelectTab={(tab) => setActiveModule(tab)}
              notifications={notifications}
              onNotificationsUpdated={() => setNotifications(storageService.getNotifications())}
              onShowToast={showToast}
              onConfirmAction={triggerConfirm}
              themeMode={themeMode}
              onChangeThemeMode={handleThemeModeChange}
              fontScale={fontScale}
              onChangeFontScale={handleFontScaleChange}
              autoLockIdleSetting={autoLockIdleSetting}
              onChangeAutoLockIdleSetting={handleChangeAutoLockIdleSetting}
            />
          )}
          </Suspense>
          </ErrorBoundary>
        </main>
      </div>

      {/* Floating Toast Message System */}
      <ToastContainer toasts={toasts} onDismiss={handleDismissToast} />

      {/* Reusable Confirm Modal */}
      <ConfirmModal
        isOpen={confirmModal.isOpen}
        title={confirmModal.title}
        message={confirmModal.message}
        isDanger={confirmModal.isDanger}
        onConfirm={confirmModal.onConfirm}
        onCancel={() => setConfirmModal(prev => ({ ...prev, isOpen: false }))}
      />

      {/* Auth Modal (Login / Change Password / Forgot Password) */}
      <AuthModal
        isOpen={isAuthOpen}
        initialMode={authMode}
        onClose={() => setIsAuthOpen(false)}
        onShowToast={showToast}
      />

      {/* Global Search Modal */}
      <GlobalSearchModal
        isOpen={isGlobalSearchOpen}
        onClose={() => setIsGlobalSearchOpen(false)}
        onNavigate={handleNavigateWithSearch}
        initialQuery={globalSearchQuery}
      />

      {/* Compact Mobile Bottom Quick Navigation */}
      <MobileBottomNav
        activeModule={activeModule}
        onSelectModule={setActiveModule}
        onOpenMenu={() => setIsMobileSidebarOpen(true)}
      />

      {/* PWA Install Guidance / Native Prompt Dialog */}
      <PWAInstallDialog
        isOpen={isPWAInstallOpen}
        onClose={() => setIsPWAInstallOpen(false)}
        onShowToast={showToast}
      />
    </div>
  );
}
