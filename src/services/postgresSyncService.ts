import {
  CLOUD_BUCKET_STORAGE_MAP,
  storageService,
  type CloudBucketKey,
  type EntityMutationOp,
  type ServerEntityChangeItem
} from './storageService';
import {
  applyServerKnownYears,
  clearReportArchiveMemoryCache,
  DEFAULT_REPORT_YEAR,
  getKnownReportYears,
  isValidReportYear,
  registerCloudKnownYearsHandler,
  registerCloudReportArchiveHandler,
  registerCloudReportCellsHandler,
  reportArchiveService,
  REPORT_MONTHS,
  setServerReportArchiveMode,
  toReportArchiveKey,
  type ArchivedCaseReportItem,
  type ReportCellPatchInput
} from './reportArchiveService';
import {
  hydrateServerQuickAccessPins,
  registerCloudQuickAccessPinsHandler,
  setServerQuickAccessMode
} from '../utils/quickAccessMenu';
import {
  hydrateServerPinnedServiceNames,
  registerCloudPinnedServicesHandler,
  setServerPinnedServicesMode
} from '../utils/clinicalAnalytics';
import {
  applyServerReminderEntry,
  hydrateServerReminderLogs,
  registerCloudReminderHandler,
  setServerReminderMode
} from '../utils/operationalAlerts';
import type { User, UserRole } from '../types/hospital';
import { parseDbStatusPayload } from '../utils/postgresStatus';
import {
  clearHttpRateLimit,
  getRateLimitRemainingMs,
  isRateLimitCooldownActive,
  markHttpRateLimited
} from '../utils/networkRateLimit';
import {
  broadcastAuthSyncEvent,
  clearLocalUnlockGuard,
  clearPendingActiveModule,
  clearPersistedScreenLock,
  clearTabSessionUnlocked,
  formatLockTimeLabel,
  hasTabSessionUnlocked,
  markTabSessionUnlocked,
  probeOtherUnlockedTabs,
  readPersistedScreenLock,
  writePersistedScreenLock
} from '../utils/screenLockSync';

export const PREFERENCES_UPDATED_EVENT = 'cls-workhub-preferences-updated';

export type PostgresSyncStatus =
  | 'unconfigured'
  | 'checking'
  | 'needs_login'
  | 'syncing'
  | 'synced'
  | 'error';

export interface PublicStaffDirectoryItem {
  id: string;
  name: string;
  role: UserRole;
  department?: string;
  title?: string;
  avatar?: string;
}

export interface ServerUploadedFileMeta {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  url: string;
  createdAtMs: number;
}

export interface PostgresSyncState {
  configured: boolean;
  connected: boolean;
  authenticated: boolean;
  locked: boolean;
  lockedAtMs: number | null;
  lockoutUntilMs: number;
  failedUnlockAttempts: number;
  sessionId: string | null;
  driver: 'postgres' | 'none';
  status: PostgresSyncStatus;
  lastSyncedAt: string | null;
  syncedBucketsCount: number;
  syncedReportMonthsCount: number;
  serverBucketCount: number;
  serverReportArchiveCount: number;
  publicStaffDirectory: PublicStaffDirectoryItem[];
  requiresInitialSetup: boolean;
  sessionUserId: string | null;
  sessionUserName: string | null;
  sessionUserRole: string | null;
  errorMessage: string | null;
  liveStreamConnected: boolean;
  pendingChangesCount: number;
  lastConflictNotice: { id: number; message: string } | null;
}

function formatNowShort(): string {
  return new Date().toLocaleString('sv-SE').replace('T', ' ').slice(0, 16);
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Không thể đọc nội dung tệp.'));
      }
    };
    reader.onerror = () => reject(new Error('Lỗi đọc tệp từ thiết bị.'));
    reader.readAsDataURL(file);
  });
}

class PostgresSyncService {
  private initialized = false;
  private listeners: Array<() => void> = [];
  private pollTimer: number | null = null;
  private pendingBucketTimers: Partial<Record<CloudBucketKey, number>> = {};
  private pendingReportTimers: Record<string, number> = {};
  private pendingReportPayloads: Record<
    string,
    { year: number; monthKey: string; items: ArchivedCaseReportItem[] }
  > = {};
  private pendingCellTimers: Record<string, number> = {};
  private pendingCellPayloads: Record<
    string,
    { year: number; monthKey: string; cells: Map<string, ReportCellPatchInput>; fullItems: ArchivedCaseReportItem[] }
  > = {};
  private pendingEntityOps = new Map<string, EntityMutationOp>();
  private inFlightEntityKeys = new Set<string>();
  private pendingMutationsTimer: number | null = null;
  private inFlightBuckets = new Set<CloudBucketKey>();
  private failedRetryBuckets = new Set<CloudBucketKey>();
  private bucketVersions: Partial<Record<CloudBucketKey, number>> = {};
  private reportArchiveVersions: Record<string, number> = {};
  private preferencesCache: Record<string, unknown> = {};
  private inFlightPreferenceSaves = new Set<string>();
  private recentPreferenceSaveAtMs: Record<string, number> = {};
  private blobUrlCache = new Map<string, string>();
  private lastServerTimeMs = 0;
  private isHydrating = false;
  private isFlushingMutations = false;
  private activeFlushMutationsPromise: Promise<void> | null = null;
  private inMemorySessionToken = '';
  private streamAbortController: AbortController | null = null;
  private sseReconnectTimer: number | null = null;
  private sseReconnectAttempt = 0;
  private ssePullTimer: number | null = null;
  private focusHandler: (() => void) | null = null;
  private visibilityHandler: (() => void) | null = null;
  private onlineHandler: (() => void) | null = null;
  private pageHideHandler: (() => void) | null = null;
  private statusRetryTimer: number | null = null;
  private statusRetryAttempt = 0;
  private lastChangesPollAtMs = 0;
  private isPollingChanges = false;
  private hasHydratedState = false;
  private lockMutationSeq = 0;
  private lastStateEtag = '';
  private pollConsecutiveFailures = 0;

  private state: PostgresSyncState = {
    configured: false,
    connected: false,
    authenticated: false,
    locked: false,
    lockedAtMs: null,
    lockoutUntilMs: 0,
    failedUnlockAttempts: 0,
    sessionId: null,
    driver: 'none',
    status: 'checking',
    lastSyncedAt: null,
    syncedBucketsCount: 0,
    syncedReportMonthsCount: 0,
    serverBucketCount: 0,
    serverReportArchiveCount: 0,
    publicStaffDirectory: [],
    requiresInitialSetup: false,
    sessionUserId: null,
    sessionUserName: null,
    sessionUserRole: null,
    errorMessage: null,
    liveStreamConnected: false,
    pendingChangesCount: 0,
    lastConflictNotice: null
  };

  public subscribe(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  public getState(): PostgresSyncState {
    return this.state;
  }

  public isActiveBackend(): boolean {
    return this.state.configured;
  }

  public isAuthenticatedSession(): boolean {
    return !this.state.configured || this.state.authenticated;
  }

  public hasHydratedServerState(): boolean {
    return this.hasHydratedState;
  }

  private setState(patch: Partial<PostgresSyncState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }

  public dismissConflictNotice(): void {
    if (this.state.lastConflictNotice) {
      this.setState({ lastConflictNotice: null });
    }
  }

  private getSessionToken(): string {
    return this.inMemorySessionToken;
  }

  private saveSessionToken(token: string): void {
    this.inMemorySessionToken = token || '';
    try {
      localStorage.removeItem('cls_workhub_pg_session_token_v1');
    } catch {
      // ignore storage errors
    }
  }

  public getAuthHeaders(extra?: Record<string, string>): Record<string, string> {
    const token = this.getSessionToken();
    return {
      'X-Requested-With': 'CLSWorkHub',
      ...(extra || {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return this.getAuthHeaders(extra);
  }

  private activateStorageHooks(): void {
    storageService.setServerMode(true);
    setServerReportArchiveMode(true);
    setServerQuickAccessMode(true);
    setServerPinnedServicesMode(true);
    setServerReminderMode(true);

    storageService.registerCloudConnectedChecker(
      () =>
        this.state.configured &&
        this.state.authenticated &&
        !this.state.locked &&
        this.state.connected
    );
    storageService.registerCloudMutationsHandler((ops) => {
      this.queueEntityMutations(ops);
    });
    storageService.registerCloudBucketChangeHandler((bucketKey) => {
      this.queueBucketPush(bucketKey);
    });
    registerCloudReportArchiveHandler((year, monthKey, items) => {
      this.queueReportArchivePush(year, monthKey, items);
    });
    registerCloudReportCellsHandler((year, monthKey, cells, fullItems) => {
      this.queueReportCellsPush(year, monthKey, cells, fullItems);
    });
    registerCloudKnownYearsHandler((years) => {
      if (this.state.configured && this.state.authenticated) {
        void this.savePreference('known_report_years', years);
      }
    });
    registerCloudQuickAccessPinsHandler((ids) => {
      if (this.state.configured && this.state.authenticated) {
        return this.savePreference('quick_access_pins', ids);
      }
      return true;
    });
    registerCloudPinnedServicesHandler((names) => {
      if (this.state.configured && this.state.authenticated) {
        void this.savePreference('pinned_clinical_services', names);
      }
    });
    registerCloudReminderHandler((scope, targetId, lastRemindedAt, channel) => {
      if (this.state.configured && this.state.authenticated) {
        void this.saveReminder(scope, targetId, lastRemindedAt, channel);
      }
    });
  }

  private deactivateServerHooks(): void {
    storageService.setServerMode(false);
    setServerReportArchiveMode(false);
    setServerQuickAccessMode(false);
    setServerPinnedServicesMode(false);
    setServerReminderMode(false);
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.refreshServerStatus();
  }

  public destroy(): void {
    this.stopPolling();
    this.clearPendingTimers();
    this.revokeCachedBlobUrls();
    if (this.statusRetryTimer !== null) {
      window.clearTimeout(this.statusRetryTimer);
      this.statusRetryTimer = null;
    }
    this.initialized = false;
  }

  private revokeCachedBlobUrls(): void {
    for (const blobUrl of this.blobUrlCache.values()) {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
    }
    this.blobUrlCache.clear();
  }

  private updatePendingChangesCount(): void {
    const bucketPending = new Set<string>([
      ...Object.keys(this.pendingBucketTimers),
      ...Array.from(this.inFlightBuckets),
      ...Array.from(this.failedRetryBuckets)
    ]);
    const reportPending =
      Object.keys(this.pendingReportTimers).length + Object.keys(this.pendingCellTimers).length;
    const entityPending = this.pendingEntityOps.size + this.inFlightEntityKeys.size;
    const total = bucketPending.size + reportPending + entityPending;
    if (total !== this.state.pendingChangesCount) {
      this.setState({ pendingChangesCount: total });
    }
  }

  private clearPendingTimers(): void {
    if (this.pendingMutationsTimer !== null) {
      window.clearTimeout(this.pendingMutationsTimer);
      this.pendingMutationsTimer = null;
    }
    this.pendingEntityOps.clear();
    this.inFlightEntityKeys.clear();

    (Object.keys(this.pendingBucketTimers) as CloudBucketKey[]).forEach((k) => {
      const t = this.pendingBucketTimers[k];
      if (t) window.clearTimeout(t);
    });
    this.pendingBucketTimers = {};
    Object.values(this.pendingReportTimers).forEach((t) => {
      if (t) window.clearTimeout(t);
    });
    this.pendingReportTimers = {};
    this.pendingReportPayloads = {};

    Object.values(this.pendingCellTimers).forEach((t) => {
      if (t) window.clearTimeout(t);
    });
    this.pendingCellTimers = {};
    this.pendingCellPayloads = {};

    this.failedRetryBuckets.clear();
    this.updatePendingChangesCount();
  }

  private scheduleStatusRetryIfNeeded(overrideDelayMs?: number): void {
    if (typeof window === 'undefined' || this.statusRetryTimer !== null) return;
    const delays = [5000, 10000, 20000, 40000, 60000];
    const baseDelay =
      typeof overrideDelayMs === 'number' && Number.isFinite(overrideDelayMs) && overrideDelayMs > 0
        ? overrideDelayMs
        : delays[Math.min(this.statusRetryAttempt, delays.length - 1)];
    if (!(typeof overrideDelayMs === 'number' && overrideDelayMs > 0)) {
      this.statusRetryAttempt += 1;
    }
    const waitMs = Math.max(baseDelay, getRateLimitRemainingMs());
    this.statusRetryTimer = window.setTimeout(() => {
      this.statusRetryTimer = null;
      void this.refreshServerStatus();
    }, waitMs);
  }

  public async refreshServerStatus(): Promise<PostgresSyncState> {
    if (this.statusRetryTimer !== null) {
      window.clearTimeout(this.statusRetryTimer);
      this.statusRetryTimer = null;
    }

    if (isRateLimitCooldownActive()) {
      this.scheduleStatusRetryIfNeeded();
      return this.state;
    }

    const lockSeqAtStart = this.lockMutationSeq;

    try {
      const [statusRes, dirRes] = await Promise.all([
        fetch('/api/db/status', {
          headers: this.authHeaders(),
          credentials: 'include'
        }),
        fetch('/api/auth/staff-directory', {
          headers: this.authHeaders(),
          credentials: 'include'
        })
      ]);

      if (statusRes.status === 429 || dirRes.status === 429) {
        markHttpRateLimited(
          statusRes.headers.get('retry-after') || dirRes.headers.get('retry-after')
        );
      }

      const rawStatusData = await statusRes.json().catch(() => null);
      const parsed = parseDbStatusPayload(statusRes.ok, statusRes.status, rawStatusData);

      if (parsed.kind === 'http_error') {
        this.setState({
          configured: this.state.configured,
          connected: false,
          driver: this.state.configured ? 'postgres' : 'none',
          status: 'error',
          errorMessage:
            statusRes.status === 429
              ? 'Kết nối tạm thời vượt ngưỡng giới hạn tần suất (429), hệ thống sẽ tự thử lại sau ít giây.'
              : parsed.errorMessage
        });
        this.scheduleStatusRetryIfNeeded();
        return this.state;
      }

      const isQuotaBlocked = parsed.kind === 'configured' && !parsed.connected && Boolean(parsed.quotaExceeded);
      if (statusRes.ok && dirRes.ok && !isQuotaBlocked) {
        clearHttpRateLimit();
        this.statusRetryAttempt = 0;
      }

      if (parsed.kind === 'unconfigured') {
        this.stopPolling();
        this.deactivateServerHooks();
        this.hasHydratedState = false;
        this.setState({
          configured: false,
          connected: false,
          authenticated: false,
          locked: false,
          lockedAtMs: null,
          lockoutUntilMs: 0,
          failedUnlockAttempts: 0,
          sessionId: null,
          driver: 'none',
          status: 'unconfigured',
          publicStaffDirectory: [],
          requiresInitialSetup: false,
          sessionUserId: null,
          sessionUserName: null,
          sessionUserRole: null,
          errorMessage: null
        });
        return this.state;
      }

      const dirData = await dirRes.json().catch(() => ({ staff: [] }));
      this.activateStorageHooks();

      const directory: PublicStaffDirectoryItem[] = Array.isArray(dirData?.staff)
        ? dirData.staff
        : [];
      const requiresInitialSetup = Boolean(dirData?.requiresInitialSetup);

      if (!parsed.connected) {
        this.setState({
          configured: true,
          connected: false,
          authenticated: false,
          locked: false,
          lockedAtMs: null,
          driver: 'postgres',
          status: 'error',
          serverBucketCount: parsed.bucketCount,
          serverReportArchiveCount: parsed.reportArchiveCount,
          publicStaffDirectory: directory,
          requiresInitialSetup: false,
          errorMessage: parsed.errorMessage || 'Không thể kết nối tới PostgreSQL.'
        });
        if (parsed.quotaExceeded) {
          this.stopPolling();
          this.scheduleStatusRetryIfNeeded(Math.max(60_000, parsed.retryAfterMs || 300_000));
        }
        return this.state;
      }

      // Restore HttpOnly cookie session across F5 / new tabs cleanly via /api/auth/session
      const rawStatusObj =
        rawStatusData && typeof rawStatusData === 'object' ? (rawStatusData as Record<string, unknown>) : {};
      let sessionUser = parsed.sessionUser;
      let sessionValid = parsed.authenticated;
      let sessionLocked = Boolean(rawStatusObj.locked);
      let lockedAtMs =
        typeof rawStatusObj.lockedAtMs === 'number' && rawStatusObj.lockedAtMs > 0
          ? rawStatusObj.lockedAtMs
          : null;
      let lockoutUntilMs =
        typeof rawStatusObj.lockoutUntilMs === 'number' ? rawStatusObj.lockoutUntilMs : 0;
      let failedAttempts = 0;
      let sessionId = typeof rawStatusObj.sessionId === 'string' ? rawStatusObj.sessionId : null;

      if (sessionValid || this.inMemorySessionToken) {
        try {
          const sessionRes = await fetch('/api/auth/session', {
            headers: this.authHeaders(),
            credentials: 'include'
          });
          const sessionJson = await sessionRes.json().catch(() => null);
          if (sessionJson?.authenticated && sessionJson?.token) {
            this.saveSessionToken(String(sessionJson.token));
            sessionUser = sessionJson.sessionUser || sessionUser;
            sessionValid = true;
            sessionLocked = Boolean(sessionJson.locked);
            lockedAtMs =
              typeof sessionJson.lockedAtMs === 'number' && sessionJson.lockedAtMs > 0
                ? sessionJson.lockedAtMs
                : null;
            lockoutUntilMs =
              typeof sessionJson.lockoutUntilMs === 'number' ? sessionJson.lockoutUntilMs : 0;
            failedAttempts =
              typeof sessionJson.failedAttempts === 'number' ? sessionJson.failedAttempts : 0;
            sessionId =
              typeof sessionJson.sessionId === 'string' ? sessionJson.sessionId : sessionId;
          } else {
            sessionValid = false;
            sessionUser = null;
            sessionLocked = false;
            lockedAtMs = null;
            lockoutUntilMs = 0;
            failedAttempts = 0;
            sessionId = null;
          }
        } catch {
          // If transient error while checking cookie, fallback to status parsed result
        }
      }

      if (!sessionValid || !sessionUser) {
        this.saveSessionToken('');
        this.hasHydratedState = false;
        clearPersistedScreenLock();
        clearPendingActiveModule();
        clearTabSessionUnlocked();
        storageService.setAuthenticated(false);
        this.stopPolling();
        this.setState({
          configured: true,
          connected: true,
          authenticated: false,
          locked: false,
          lockedAtMs: null,
          lockoutUntilMs: 0,
          failedUnlockAttempts: 0,
          sessionId: null,
          driver: 'postgres',
          status: 'needs_login',
          serverBucketCount: parsed.bucketCount,
          serverReportArchiveCount: parsed.reportArchiveCount,
          publicStaffDirectory: directory,
          requiresInitialSetup,
          sessionUserId: null,
          sessionUserName: null,
          sessionUserRole: null,
          errorMessage: null
        });
        return this.state;
      }

      // Preserve optimistic lock triggered by the user while startup status check was in flight
      if (this.lockMutationSeq !== lockSeqAtStart && this.state.locked) {
        sessionLocked = true;
        lockedAtMs = this.state.lockedAtMs || Date.now();
      }

      // Sync basic user identity safely without hydrating protected buckets when locked
      const dirProfile = directory.find((d) => d.id === sessionUser!.id);
      if (dirProfile) {
        storageService.setCurrentUser({
          ...storageService.getCurrentUser(),
          id: dirProfile.id,
          name: dirProfile.name,
          role: dirProfile.role,
          department: dirProfile.department || 'Khoa Cận Lâm Sàng',
          title: (dirProfile.title as User['title']) || (dirProfile.role as User['title']),
          avatar: dirProfile.avatar || ''
        });
      }

      const persistedBefore = readPersistedScreenLock();
      const tabUnlocked = hasTabSessionUnlocked(sessionId, sessionUser.id);
      if (sessionLocked || !tabUnlocked) {
        const shouldEnforceServerLock = !sessionLocked && !tabUnlocked;
        const resolvedLockAt =
          lockedAtMs ||
          (persistedBefore?.locked && persistedBefore.userId === sessionUser.id && persistedBefore.lockedAtMs > 0
            ? persistedBefore.lockedAtMs
            : Date.now());
        this.stopPolling();
        clearTabSessionUnlocked();
        writePersistedScreenLock({
          locked: true,
          mode: 'server',
          userId: sessionUser.id,
          userName: dirProfile?.name || sessionUser.name,
          userRole: dirProfile?.role || sessionUser.role,
          userTitle: dirProfile?.title,
          userDepartment: dirProfile?.department,
          userAvatar: dirProfile?.avatar,
          lockedAtMs: resolvedLockAt,
          failedAttempts,
          lockoutUntilMs
        });
        this.setState({
          configured: true,
          connected: true,
          authenticated: true,
          locked: true,
          lockedAtMs: resolvedLockAt,
          lockoutUntilMs,
          failedUnlockAttempts: failedAttempts,
          sessionId,
          driver: 'postgres',
          status: 'synced',
          serverBucketCount: parsed.bucketCount,
          serverReportArchiveCount: parsed.reportArchiveCount,
          publicStaffDirectory: directory,
          sessionUserId: sessionUser.id || null,
          sessionUserName: sessionUser.name || null,
          sessionUserRole: sessionUser.role || null,
          errorMessage: null
        });
        storageService.setAuthenticated(true);

        if (shouldEnforceServerLock) {
          const seqAtProbe = this.lockMutationSeq;
          void probeOtherUnlockedTabs(70).then((hasActiveUnlockedPeer) => {
            if (
              hasActiveUnlockedPeer ||
              this.lockMutationSeq !== seqAtProbe ||
              !this.state.locked ||
              !this.state.authenticated
            ) {
              return;
            }
            void fetch('/api/auth/lock', {
              method: 'POST',
              headers: this.authHeaders({ 'Content-Type': 'application/json' }),
              credentials: 'include',
              keepalive: true
            }).catch(() => {});
          });
        }
        return this.state;
      }

      if (persistedBefore?.mode === 'server' && persistedBefore.userId === sessionUser.id) {
        clearPersistedScreenLock();
      }

      this.setState({
        configured: true,
        connected: true,
        authenticated: true,
        locked: false,
        lockedAtMs: null,
        lockoutUntilMs: 0,
        failedUnlockAttempts: 0,
        sessionId,
        driver: 'postgres',
        status: 'syncing',
        serverBucketCount: parsed.bucketCount,
        serverReportArchiveCount: parsed.reportArchiveCount,
        publicStaffDirectory: directory,
        sessionUserId: sessionUser.id || null,
        sessionUserName: sessionUser.name || null,
        sessionUserRole: sessionUser.role || null,
        errorMessage: null
      });

      await this.hydrateInitialFromServer(sessionUser.id);
      storageService.setAuthenticated(true);
      if (!this.state.locked) {
        this.startPolling();
      }
      return this.state;
    } catch {
      this.setState({
        configured: this.state.configured,
        connected: false,
        driver: this.state.configured ? 'postgres' : 'none',
        status: 'error',
        errorMessage: 'Không thể kết nối tới máy chủ ứng dụng để kiểm tra PostgreSQL. Vui lòng thử lại.'
      });
      this.scheduleStatusRetryIfNeeded();
      return this.state;
    }
  }

  public async login(
    userId: string,
    password: string
  ): Promise<{ success: boolean; message: string; user?: User }> {
    if (!this.state.configured) {
      return storageService.loginById(userId, password);
    }

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CLSWorkHub'
        },
        credentials: 'include',
        body: JSON.stringify({ userId, password })
      });
      const json = await res.json();

      if (!res.ok || !json?.success || !json?.token) {
        return {
          success: false,
          message: json?.error || 'Đăng nhập thất bại.'
        };
      }

      this.lockMutationSeq += 1;
      clearPersistedScreenLock();
      clearLocalUnlockGuard();
      const loginSessionId = typeof json.sessionId === 'string' ? json.sessionId : null;
      markTabSessionUnlocked(loginSessionId, json.user?.id || userId);
      this.saveSessionToken(json.token);
      this.activateStorageHooks();

      this.setState({
        authenticated: true,
        locked: false,
        lockedAtMs: null,
        lockoutUntilMs: 0,
        failedUnlockAttempts: 0,
        sessionId: loginSessionId,
        connected: true,
        status: 'syncing',
        sessionUserId: json.user?.id || userId,
        sessionUserName: json.user?.name || null,
        sessionUserRole: json.user?.role || null,
        errorMessage: null
      });

      await this.hydrateInitialFromServer(json.user?.id || userId);
      this.startPolling();

      const allUsers = storageService.getUsers();
      const matched =
        allUsers.find((u) => u.id === userId) ||
        ({
          id: json.user.id,
          name: json.user.name,
          email: '',
          role: json.user.role,
          department: json.user.department || 'Khoa Cận Lâm Sàng',
          title: json.user.title || json.user.role,
          avatar: json.user.avatar || ''
        } as User);

      storageService.setCurrentUser(matched);
      storageService.setAuthenticated(true);

      return {
        success: true,
        message: `Đăng nhập thành công: ${matched.name} (Đã đồng bộ PostgreSQL)`,
        user: matched
      };
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : 'Lỗi kết nối máy chủ PostgreSQL.'
      };
    }
  }

  public async setupInitialAdmin(
    password: string
  ): Promise<{ success: boolean; message: string; user?: User }> {
    if (!this.state.configured) {
      return storageService.setupInitialLocalAdmin(password);
    }

    try {
      const res = await fetch('/api/auth/setup-initial-admin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CLSWorkHub'
        },
        credentials: 'include',
        body: JSON.stringify({ password })
      });
      const json = await res.json();

      if (!res.ok || !json?.success || !json?.token) {
        return {
          success: false,
          message: json?.error || 'Không thể thiết lập mật khẩu Quản trị viên ban đầu.'
        };
      }

      this.lockMutationSeq += 1;
      clearPersistedScreenLock();
      clearLocalUnlockGuard();
      const adminSessionId = typeof json.sessionId === 'string' ? json.sessionId : null;
      markTabSessionUnlocked(adminSessionId, json.user?.id || 'USR-ADMIN');
      this.saveSessionToken(json.token);
      this.activateStorageHooks();
      this.setState({
        authenticated: true,
        locked: false,
        lockedAtMs: null,
        lockoutUntilMs: 0,
        failedUnlockAttempts: 0,
        sessionId: adminSessionId,
        connected: true,
        requiresInitialSetup: false,
        status: 'syncing',
        sessionUserId: json.user?.id || 'USR-ADMIN',
        sessionUserName: json.user?.name || 'Quản trị Hệ thống',
        sessionUserRole: json.user?.role || 'Admin',
        errorMessage: null
      });

      await this.hydrateInitialFromServer(json.user?.id || 'USR-ADMIN');
      this.startPolling();

      const allUsers = storageService.getUsers();
      const matched =
        allUsers.find((u) => u.id === (json.user?.id || 'USR-ADMIN')) ||
        ({
          id: json.user?.id || 'USR-ADMIN',
          name: json.user?.name || 'Quản trị Hệ thống',
          email: 'admin@hospital.vn',
          role: 'Admin',
          department: json.user?.department || 'Bộ phận CNTT & Quản trị Hệ thống',
          title: json.user?.title || 'Quản trị ứng dụng',
          avatar: json.user?.avatar || ''
        } as User);

      storageService.setCurrentUser(matched);
      storageService.setAuthenticated(true);

      return {
        success: true,
        message: 'Đã thiết lập mật khẩu Quản trị viên và đăng nhập thành công!',
        user: matched
      };
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : 'Lỗi kết nối máy chủ PostgreSQL.'
      };
    }
  }

  private handleServerLockedSignal(data?: { lockedAtMs?: number; lockoutUntilMs?: number }): void {
    const lockedAtMs =
      typeof data?.lockedAtMs === 'number' && data.lockedAtMs > 0 ? data.lockedAtMs : Date.now();
    const lockoutUntilMs =
      typeof data?.lockoutUntilMs === 'number' ? data.lockoutUntilMs : 0;
    this.lockMutationSeq += 1;
    this.stopPolling();
    clearTabSessionUnlocked();
    const curUser = storageService.getCurrentUser();
    const userId = this.state.sessionUserId || curUser.id;
    if (userId) {
      writePersistedScreenLock({
        locked: true,
        mode: 'server',
        userId,
        userName: curUser.name || this.state.sessionUserName || undefined,
        userRole: curUser.role || this.state.sessionUserRole || undefined,
        userTitle: curUser.title,
        userDepartment: curUser.department,
        userAvatar: curUser.avatar,
        lockedAtMs,
        failedAttempts: this.state.failedUnlockAttempts || 0,
        lockoutUntilMs
      });
    }
    this.setState({
      locked: true,
      lockedAtMs,
      lockoutUntilMs
    });
  }

  public async lockScreen(user?: User): Promise<{ success: boolean; lockedAtMs: number }> {
    const activeUser = user || storageService.getCurrentUser();
    const nowMs = Date.now();
    this.lockMutationSeq += 1;
    clearTabSessionUnlocked();

    if (!this.state.configured) {
      writePersistedScreenLock({
        locked: true,
        mode: 'local',
        userId: activeUser.id,
        userName: activeUser.name,
        userRole: activeUser.role,
        userTitle: activeUser.title,
        userDepartment: activeUser.department,
        userAvatar: activeUser.avatar,
        lockedAtMs: nowMs,
        failedAttempts: 0,
        lockoutUntilMs: 0
      });
      storageService.logAudit('SCREEN_LOCK', 'User', undefined, {
        userId: activeUser.id,
        name: activeUser.name,
        lockedAt: formatLockTimeLabel(nowMs)
      });
      broadcastAuthSyncEvent({
        type: 'LOCK',
        userId: activeUser.id,
        userName: activeUser.name,
        userRole: activeUser.role,
        userTitle: activeUser.title,
        userDepartment: activeUser.department,
        userAvatar: activeUser.avatar,
        mode: 'local',
        lockedAtMs: nowMs,
        lockedAtLabel: formatLockTimeLabel(nowMs)
      });
      this.setState({ locked: true, lockedAtMs: nowMs });
      return { success: true, lockedAtMs: nowMs };
    }

    // Flush pending sync mutations BEFORE locking the server session so final changes are saved
    await this.flushPendingSync().catch(() => {});
    this.stopPolling();

    writePersistedScreenLock({
      locked: true,
      mode: 'server',
      userId: activeUser.id,
      userName: activeUser.name,
      userRole: activeUser.role,
      userTitle: activeUser.title,
      userDepartment: activeUser.department,
      userAvatar: activeUser.avatar,
      lockedAtMs: nowMs,
      failedAttempts: this.state.failedUnlockAttempts || 0,
      lockoutUntilMs: this.state.lockoutUntilMs || 0
    });
    this.setState({
      locked: true,
      lockedAtMs: nowMs
    });

    broadcastAuthSyncEvent({
      type: 'LOCK',
      userId: activeUser.id,
      userName: activeUser.name,
      userRole: activeUser.role,
      userTitle: activeUser.title,
      userDepartment: activeUser.department,
      userAvatar: activeUser.avatar,
      mode: 'server',
      lockedAtMs: nowMs,
      lockedAtLabel: formatLockTimeLabel(nowMs)
    });

    try {
      const res = await fetch('/api/auth/lock', {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        keepalive: true
      });
      const json = await res.json().catch(() => null);
      if (res.status === 401) {
        await this.logout();
        return { success: false, lockedAtMs: nowMs };
      }
      if (res.ok && json?.lockedAtMs) {
        const srvLockedAt = Number(json.lockedAtMs);
        writePersistedScreenLock({
          locked: true,
          mode: 'server',
          userId: activeUser.id,
          userName: activeUser.name,
          userRole: activeUser.role,
          userTitle: activeUser.title,
          userDepartment: activeUser.department,
          userAvatar: activeUser.avatar,
          lockedAtMs: srvLockedAt,
          failedAttempts: this.state.failedUnlockAttempts || 0,
          lockoutUntilMs: this.state.lockoutUntilMs || 0
        });
        this.setState({
          locked: true,
          lockedAtMs: srvLockedAt,
          sessionId: typeof json.sessionId === 'string' ? json.sessionId : this.state.sessionId
        });
        return { success: true, lockedAtMs: srvLockedAt };
      }
    } catch {
      // Keep client lock active fail-closed even on transient network hiccup
    }
    return { success: true, lockedAtMs: nowMs };
  }

  public async unlockScreen(password: string): Promise<{
    success: boolean;
    message: string;
    user?: User;
    sessionRevoked?: boolean;
    retryAfterSeconds?: number;
    lockoutUntilMs?: number;
    failedAttempts?: number;
  }> {
    if (!this.state.configured) {
      return { success: false, message: 'Chế độ cục bộ xử lý mở khóa nội bộ.' };
    }

    try {
      const res = await fetch('/api/auth/unlock', {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({ password })
      });
      const json = await res.json().catch(() => null);

      if (res.status === 429) {
        const lockoutUntilMs =
          typeof json?.lockoutUntilMs === 'number'
            ? json.lockoutUntilMs
            : Date.now() + (Number(json?.retryAfterSeconds || 30) * 1000);
        const failedAttempts = Number(json?.failedAttempts || this.state.failedUnlockAttempts || 5);
        const curUser = storageService.getCurrentUser();
        writePersistedScreenLock({
          locked: true,
          mode: 'server',
          userId: this.state.sessionUserId || curUser.id,
          userName: curUser.name,
          userRole: curUser.role,
          userTitle: curUser.title,
          userDepartment: curUser.department,
          userAvatar: curUser.avatar,
          lockedAtMs: this.state.lockedAtMs || Date.now(),
          failedAttempts,
          lockoutUntilMs
        });
        this.setState({ lockoutUntilMs, failedUnlockAttempts: failedAttempts });
        return {
          success: false,
          message: json?.error || 'Quá nhiều lần nhập sai mật khẩu.',
          retryAfterSeconds: Number(json?.retryAfterSeconds || 30),
          lockoutUntilMs,
          failedAttempts
        };
      }

      if (res.status === 401 && !json?.unlockFailed) {
        await this.logout();
        return {
          success: false,
          sessionRevoked: true,
          message:
            json?.error ||
            'Phiên đăng nhập đã hết hạn hoặc bị thu hồi. Vui lòng đăng nhập lại từ đầu.'
        };
      }

      if (!res.ok || !json?.success || !json?.token) {
        const failedAttempts = Number(json?.failedAttempts || 0);
        const curUser = storageService.getCurrentUser();
        if (failedAttempts > 0) {
          writePersistedScreenLock({
            locked: true,
            mode: 'server',
            userId: this.state.sessionUserId || curUser.id,
            userName: curUser.name,
            userRole: curUser.role,
            userTitle: curUser.title,
            userDepartment: curUser.department,
            userAvatar: curUser.avatar,
            lockedAtMs: this.state.lockedAtMs || Date.now(),
            failedAttempts,
            lockoutUntilMs: 0
          });
          this.setState({ failedUnlockAttempts: failedAttempts });
        }
        return {
          success: false,
          message: json?.error || 'Mật khẩu mở khóa không chính xác.',
          failedAttempts
        };
      }

      this.lockMutationSeq += 1;
      clearPersistedScreenLock();
      clearLocalUnlockGuard();
      this.saveSessionToken(String(json.token));
      this.activateStorageHooks();

      const unlockedUserId = json.user?.id || this.state.sessionUserId || storageService.getCurrentUser().id;
      const unlockedSessionId =
        typeof json.sessionId === 'string' ? json.sessionId : this.state.sessionId;
      markTabSessionUnlocked(unlockedSessionId, unlockedUserId);
      this.setState({
        authenticated: true,
        locked: false,
        lockedAtMs: null,
        lockoutUntilMs: 0,
        failedUnlockAttempts: 0,
        sessionId: unlockedSessionId,
        connected: true,
        status: this.hasHydratedState ? 'synced' : 'syncing',
        sessionUserId: unlockedUserId,
        sessionUserName: json.user?.name || this.state.sessionUserName,
        sessionUserRole: json.user?.role || this.state.sessionUserRole,
        errorMessage: null
      });

      if (!this.hasHydratedState) {
        await this.hydrateInitialFromServer(unlockedUserId);
      } else {
        void this.pollChanges(true);
      }
      this.startPolling();

      const allUsers = storageService.getUsers();
      const matched =
        allUsers.find((u) => u.id === unlockedUserId) ||
        ({
          id: unlockedUserId,
          name: json.user?.name || storageService.getCurrentUser().name,
          email: '',
          role: json.user?.role || storageService.getCurrentUser().role,
          department: json.user?.department || 'Khoa Cận Lâm Sàng',
          title: json.user?.title || json.user?.role || 'Cán bộ',
          avatar: json.user?.avatar || ''
        } as User);

      storageService.setCurrentUser(matched);
      storageService.setAuthenticated(true);

      broadcastAuthSyncEvent({
        type: 'UNLOCK',
        userId: matched.id
      });

      return {
        success: true,
        message: `Đã mở khóa phiên làm việc của ${matched.name}.`,
        user: matched
      };
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : 'Lỗi kết nối khi mở khóa màn hình.'
      };
    }
  }

  public async syncAfterExternalUnlock(): Promise<boolean> {
    if (!this.state.configured) {
      this.setState({ locked: false, lockedAtMs: null, lockoutUntilMs: 0, failedUnlockAttempts: 0 });
      return true;
    }
    try {
      const sessionRes = await fetch('/api/auth/session', {
        headers: this.authHeaders(),
        credentials: 'include'
      });
      const sessionJson = await sessionRes.json().catch(() => null);
      if (!sessionJson?.authenticated || !sessionJson?.token) {
        await this.logout();
        return false;
      }
      if (sessionJson.locked) {
        return false;
      }
      this.lockMutationSeq += 1;
      clearPersistedScreenLock();
      this.saveSessionToken(String(sessionJson.token));
      const extSessionId =
        typeof sessionJson.sessionId === 'string' ? sessionJson.sessionId : this.state.sessionId;
      markTabSessionUnlocked(extSessionId, sessionJson.sessionUser?.id || this.state.sessionUserId || '');
      this.setState({
        authenticated: true,
        locked: false,
        lockedAtMs: null,
        lockoutUntilMs: 0,
        failedUnlockAttempts: 0,
        sessionId: extSessionId
      });
      if (!this.hasHydratedState) {
        await this.hydrateInitialFromServer(sessionJson.sessionUser?.id || undefined);
      } else {
        void this.pollChanges(true);
      }
      this.startPolling();
      storageService.setAuthenticated(true);
      return true;
    } catch {
      return false;
    }
  }

  public applyExternalCrossTabLock(lockedAtMs?: number, lockoutUntilMs?: number): void {
    const resolvedLockedAt =
      typeof lockedAtMs === 'number' && lockedAtMs > 0 ? lockedAtMs : Date.now();
    this.lockMutationSeq += 1;
    this.stopPolling();
    clearTabSessionUnlocked();
    if (!this.state.configured) {
      this.setState({
        locked: true,
        lockedAtMs: resolvedLockedAt,
        lockoutUntilMs: typeof lockoutUntilMs === 'number' ? lockoutUntilMs : this.state.lockoutUntilMs
      });
      return;
    }
    this.handleServerLockedSignal({
      lockedAtMs: resolvedLockedAt,
      lockoutUntilMs: typeof lockoutUntilMs === 'number' ? lockoutUntilMs : this.state.lockoutUntilMs
    });
  }

  public resetSessionFromExternalLogout(): void {
    this.lockMutationSeq += 1;
    this.stopPolling();
    this.clearPendingTimers();
    this.revokeCachedBlobUrls();
    this.preferencesCache = {};
    this.hasHydratedState = false;
    clearPersistedScreenLock();
    clearLocalUnlockGuard();
    clearPendingActiveModule();
    clearTabSessionUnlocked();
    this.saveSessionToken('');
    storageService.setAuthenticated(false);
    if (this.state.configured) {
      this.setState({
        authenticated: false,
        locked: false,
        lockedAtMs: null,
        lockoutUntilMs: 0,
        failedUnlockAttempts: 0,
        sessionId: null,
        status: 'needs_login',
        sessionUserId: null,
        sessionUserName: null,
        sessionUserRole: null
      });
    } else {
      this.setState({
        locked: false,
        lockedAtMs: null,
        lockoutUntilMs: 0,
        failedUnlockAttempts: 0
      });
    }
  }

  public async logout(): Promise<void> {
    const logoutHeaders = this.authHeaders();
    const prevUserId = this.state.sessionUserId || storageService.getCurrentUser()?.id;
    this.lockMutationSeq += 1;
    this.stopPolling();
    this.clearPendingTimers();
    this.revokeCachedBlobUrls();
    this.preferencesCache = {};
    this.hasHydratedState = false;
    clearPersistedScreenLock();
    clearLocalUnlockGuard();
    clearPendingActiveModule();
    clearTabSessionUnlocked();
    this.saveSessionToken('');
    storageService.setAuthenticated(false);
    broadcastAuthSyncEvent({
      type: 'LOGOUT',
      userId: prevUserId
    });
    void import('../utils/pwaUtils').then(({ clearProtectedRuntimeCaches }) =>
      clearProtectedRuntimeCaches()
    );
    if (this.state.configured) {
      this.setState({
        authenticated: false,
        locked: false,
        lockedAtMs: null,
        lockoutUntilMs: 0,
        failedUnlockAttempts: 0,
        sessionId: null,
        status: 'needs_login',
        sessionUserId: null,
        sessionUserName: null,
        sessionUserRole: null
      });
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: logoutHeaders,
          credentials: 'include'
        });
      } catch {
        // ignore network errors during logout
      }
    } else {
      this.setState({
        locked: false,
        lockedAtMs: null,
        lockoutUntilMs: 0,
        failedUnlockAttempts: 0
      });
    }
  }

  public async refreshDirectory(): Promise<void> {
    if (!this.state.configured) {
      if (this.state.status === 'error') {
        await this.refreshServerStatus();
      }
      return;
    }
    try {
      const res = await fetch('/api/auth/staff-directory', {
        headers: this.authHeaders(),
        credentials: 'include'
      });
      const json = await res.json();
      if (Array.isArray(json?.staff)) {
        this.setState({
          publicStaffDirectory: json.staff,
          requiresInitialSetup: Boolean(json?.requiresInitialSetup)
        });
      }
    } catch {
      // ignore
    }
  }

  private applyServerPreferences(
    prefs: Record<string, unknown> | undefined | null,
    targetUserId?: string | null,
    respectLocalGuards = false
  ): void {
    if (!prefs || typeof prefs !== 'object') return;
    let changed = false;
    const nowMs = Date.now();
    for (const [k, v] of Object.entries(prefs)) {
      if (
        respectLocalGuards &&
        (this.inFlightPreferenceSaves.has(k) ||
          nowMs - Number(this.recentPreferenceSaveAtMs[k] || 0) < 5000)
      ) {
        continue;
      }
      this.preferencesCache[k] = v;
      changed = true;
      if (k === 'quick_access_pins') {
        hydrateServerQuickAccessPins(targetUserId || this.state.sessionUserId, v);
      } else if (k === 'pinned_clinical_services') {
        hydrateServerPinnedServiceNames(v);
      } else if (k === 'known_report_years' && Array.isArray(v)) {
        applyServerKnownYears(v.map(Number));
      }
    }
    if (changed && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(PREFERENCES_UPDATED_EVENT, { detail: { preferences: this.preferencesCache } })
      );
    }
  }

  public getPreference<T = unknown>(key: string, fallback?: T): T | undefined {
    if (Object.prototype.hasOwnProperty.call(this.preferencesCache, key)) {
      return this.preferencesCache[key] as T;
    }
    return fallback;
  }

  public async savePreference(key: string, value: unknown): Promise<boolean> {
    this.preferencesCache[key] = value;
    this.recentPreferenceSaveAtMs[key] = Date.now();
    this.inFlightPreferenceSaves.add(key);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(PREFERENCES_UPDATED_EVENT, { detail: { key, value, preferences: this.preferencesCache } })
      );
    }
    if (!this.state.configured || !this.state.authenticated) {
      this.inFlightPreferenceSaves.delete(key);
      return true;
    }
    try {
      const res = await fetch(`/api/v2/preferences/${encodeURIComponent(key)}`, {
        method: 'PUT',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({ value })
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.updatedAtMs && Number(data.updatedAtMs) > this.lastServerTimeMs) {
          this.lastServerTimeMs = Number(data.updatedAtMs);
        }
        this.recentPreferenceSaveAtMs[key] = Date.now();
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      this.inFlightPreferenceSaves.delete(key);
    }
  }

  public async saveReminder(
    scope: 'task' | 'equipment',
    targetId: string,
    lastRemindedAt: string,
    channel?: string
  ): Promise<void> {
    if (!this.state.configured || !this.state.authenticated) return;
    try {
      const res = await fetch('/api/v2/reminders', {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({ scope, targetId, lastRemindedAt, channel })
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (json?.success) {
          applyServerReminderEntry({
            scope,
            targetId,
            lastRemindedAt: String(json.lastRemindedAt || lastRemindedAt),
            count: Number(json.count || 1),
            channel: json.channel || channel
          });
        }
      }
    } catch {
      // ignore transient error
    }
  }

  public async uploadFile(file: File, scope = 'general'): Promise<ServerUploadedFileMeta> {
    const maxBytes = 15 * 1024 * 1024;
    if (file.size > maxBytes) {
      throw new Error('Dung lượng tệp vượt quá giới hạn 15MB cho lưu trữ trên máy chủ.');
    }
    const dataBase64 = await readFileAsBase64(file);
    const res = await fetch('/api/files/upload', {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        scope,
        dataBase64
      })
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success || !json?.file) {
      throw new Error(json?.error || 'Không thể tải tệp lên máy chủ.');
    }
    return json.file as ServerUploadedFileMeta;
  }

  public async fetchFileAsBlobUrl(url: string): Promise<string> {
    if (!url || !url.startsWith('/api/files/')) return url;
    const cached = this.blobUrlCache.get(url);
    if (cached) return cached;
    const res = await fetch(url, {
      headers: this.authHeaders(),
      credentials: 'include'
    });
    if (!res.ok) {
      throw new Error(`Không thể tải tệp (${res.status}).`);
    }
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    this.blobUrlCache.set(url, objUrl);
    return objUrl;
  }

  public async downloadServerFile(url: string, filename: string): Promise<void> {
    const targetUrl = url.startsWith('/api/files/')
      ? `${url}${url.includes('?') ? '&' : '?'}download=1`
      : url;
    const res = await fetch(targetUrl, {
      headers: this.authHeaders(),
      credentials: 'include'
    });
    if (!res.ok) {
      throw new Error(`Không thể tải xuống tệp (${res.status}).`);
    }
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = filename || 'download';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
    }
  }

  public async hydrateInitialFromServer(sessionUserId?: string): Promise<void> {
    if (!this.state.configured || !this.state.authenticated || this.state.locked || this.isHydrating) return;
    this.isHydrating = true;

    try {
      const reqHeaders =
        this.hasHydratedState && this.lastStateEtag
          ? this.authHeaders({ 'If-None-Match': this.lastStateEtag })
          : this.authHeaders();
      const res = await fetch('/api/db/state', {
        headers: reqHeaders,
        credentials: 'include'
      });

      if (res.status === 304 && this.hasHydratedState) {
        this.setState({
          status: 'synced',
          connected: true,
          lastSyncedAt: formatNowShort(),
          errorMessage: null
        });
        return;
      }

      if (res.status === 423) {
        const lockedData = await res.json().catch(() => null);
        this.handleServerLockedSignal(lockedData || undefined);
        return;
      }

      if (res.status === 401) {
        this.saveSessionToken('');
        this.hasHydratedState = false;
        this.lastStateEtag = '';
        clearPersistedScreenLock();
        clearPendingActiveModule();
        storageService.setAuthenticated(false);
        this.stopPolling();
        this.setState({
          authenticated: false,
          locked: false,
          lockedAtMs: null,
          status: 'needs_login',
          sessionUserId: null,
          sessionUserName: null,
          sessionUserRole: null,
          errorMessage: 'Phiên đăng nhập PostgreSQL đã hết hạn.'
        });
        return;
      }

      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || 'Không thể tải dữ liệu từ PostgreSQL.');
      }

      const etag = res.headers.get('etag');
      if (etag) this.lastStateEtag = etag;

      this.lastServerTimeMs = Number(data.serverTimeMs || Date.now());
      const remoteBuckets = (data.buckets || {}) as Record<
        string,
        { items: Record<string, unknown>[]; updatedAtMs: number }
      >;
      const remoteVersions = (data.versions || {}) as Record<string, number>;
      const resolvedUserId = sessionUserId || data.actorId || this.state.sessionUserId || undefined;

      for (const bucketKey of Object.keys(remoteBuckets) as CloudBucketKey[]) {
        const rb = remoteBuckets[bucketKey];
        if (rb?.updatedAtMs) {
          this.bucketVersions[bucketKey] = Number(rb.updatedAtMs);
        }
      }

      // Server is authoritative: initialize in-memory storage strictly from PostgreSQL + remove legacy local buckets
      storageService.applyServerInitialState(remoteBuckets, remoteVersions, resolvedUserId);

      // Hydrate monthly report archives cleanly into memory
      clearReportArchiveMemoryCache();
      this.reportArchiveVersions = {};
      const remoteArchives = Array.isArray(data.reportArchives) ? data.reportArchives : [];
      for (const arch of remoteArchives) {
        if (!arch?.archiveKey || !Array.isArray(arch.items)) continue;
        this.reportArchiveVersions[arch.archiveKey] = Number(arch.updatedAtMs || 0);
        if (arch.items.length > 0) {
          reportArchiveService.applyCloudMonthArchive(arch.year, arch.monthKey, arch.items);
        }
      }

      // Hydrate user/global preferences and reminder logs
      this.preferencesCache = {};
      this.applyServerPreferences(data.preferences, resolvedUserId);
      if (data.reminderLogs && typeof data.reminderLogs === 'object') {
        hydrateServerReminderLogs(data.reminderLogs);
      }

      this.hasHydratedState = true;
      this.setState({
        status: 'synced',
        connected: true,
        lastSyncedAt: formatNowShort(),
        syncedBucketsCount: Object.keys(remoteBuckets).length,
        syncedReportMonthsCount: remoteArchives.length,
        serverBucketCount: Object.keys(remoteBuckets).length,
        serverReportArchiveCount: remoteArchives.length,
        errorMessage: null
      });
    } catch (err) {
      this.setState({
        status: 'error',
        errorMessage: err instanceof Error ? err.message : 'Lỗi đồng bộ PostgreSQL.'
      });
    } finally {
      this.isHydrating = false;
    }
  }

  private connectLiveStream(): void {
    if (
      typeof fetch === 'undefined' ||
      typeof AbortController === 'undefined' ||
      !this.state.configured ||
      !this.state.authenticated ||
      this.state.locked ||
      this.streamAbortController
    ) {
      return;
    }

    if (this.sseReconnectTimer !== null) {
      window.clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }

    const scheduleReconnect = () => {
      if (this.streamAbortController === controller) {
        this.streamAbortController = null;
      }
      if (this.state.liveStreamConnected) {
        this.setState({ liveStreamConnected: false });
      }
      if (
        controller.signal.aborted ||
        !this.state.configured ||
        !this.state.authenticated ||
        this.state.locked
      ) {
        return;
      }
      const delays = [3000, 6000, 12000, 25000, 45000];
      const baseDelay = delays[Math.min(this.sseReconnectAttempt, delays.length - 1)];
      const delay = Math.max(baseDelay, getRateLimitRemainingMs());
      this.sseReconnectAttempt += 1;
      if (this.sseReconnectTimer === null) {
        this.sseReconnectTimer = window.setTimeout(() => {
          this.sseReconnectTimer = null;
          this.connectLiveStream();
        }, delay);
      }
    };

    if (isRateLimitCooldownActive()) {
      const dummyController = new AbortController();
      this.streamAbortController = dummyController;
      if (this.sseReconnectTimer === null) {
        this.sseReconnectTimer = window.setTimeout(() => {
          if (this.streamAbortController === dummyController) {
            this.streamAbortController = null;
          }
          this.sseReconnectTimer = null;
          this.connectLiveStream();
        }, getRateLimitRemainingMs());
      }
      return;
    }

    const controller = new AbortController();
    this.streamAbortController = controller;

    const handleSseBlock = (rawBlock: string) => {
      const normalized = rawBlock.replace(/\r\n/g, '\n');
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of normalized.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      const dataText = dataLines.join('\n');
      if (eventName === 'ready') {
        clearHttpRateLimit();
        this.sseReconnectAttempt = 0;
        this.setState({ liveStreamConnected: true, errorMessage: null });
        void this.flushFailedRetries();
      } else if (eventName === 'change') {
        try {
          const payload = JSON.parse(dataText || '{}') as {
            type?: string;
            updatedAtMs?: number;
            meta?: Record<string, string>;
          };
          if (payload?.type === 'session_lock') {
            if (!this.state.sessionId || !payload.meta?.sid || payload.meta.sid === this.state.sessionId) {
              this.handleServerLockedSignal({
                lockedAtMs: payload.meta?.lockedAtMs ? Number(payload.meta.lockedAtMs) : Date.now()
              });
            }
            return;
          }
          if (payload?.type === 'session_unlock') {
            if (!this.state.sessionId || !payload.meta?.sid || payload.meta.sid === this.state.sessionId) {
              void this.syncAfterExternalUnlock();
            }
            return;
          }
          if (payload?.updatedAtMs && payload.updatedAtMs <= this.lastServerTimeMs) {
            return;
          }
        } catch {
          // ignore parse error and still poll
        }
        if (this.ssePullTimer !== null) {
          window.clearTimeout(this.ssePullTimer);
        }
        this.ssePullTimer = window.setTimeout(() => {
          this.ssePullTimer = null;
          void this.pollChanges(true);
        }, 120);
      }
    };

    void (async () => {
      try {
        const res = await fetch('/api/db/stream', {
          method: 'GET',
          headers: this.authHeaders({ Accept: 'text/event-stream' }),
          credentials: 'include',
          cache: 'no-store',
          signal: controller.signal
        });

        if (res.status === 423) {
          if (this.streamAbortController === controller) {
            this.streamAbortController = null;
          }
          const lockedData = await res.json().catch(() => null);
          this.handleServerLockedSignal(lockedData || undefined);
          return;
        }

        if (res.status === 401) {
          if (this.streamAbortController === controller) {
            this.streamAbortController = null;
          }
          this.saveSessionToken('');
          this.hasHydratedState = false;
          clearPersistedScreenLock();
          clearPendingActiveModule();
          storageService.setAuthenticated(false);
          this.stopPolling();
          this.setState({
            authenticated: false,
            locked: false,
            lockedAtMs: null,
            liveStreamConnected: false,
            status: 'needs_login',
            sessionUserId: null,
            sessionUserName: null,
            sessionUserRole: null,
            errorMessage: 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.'
          });
          return;
        }

        if (res.status === 429) {
          markHttpRateLimited(res.headers.get('retry-after'));
          scheduleReconnect();
          return;
        }

        if (!res.ok || !res.body) {
          scheduleReconnect();
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundaryIdx = buffer.search(/\r?\n\r?\n/);
          while (boundaryIdx !== -1) {
            const sepMatch = buffer.slice(boundaryIdx).match(/^\r?\n\r?\n/);
            const sepLen = sepMatch ? sepMatch[0].length : 2;
            const block = buffer.slice(0, boundaryIdx);
            buffer = buffer.slice(boundaryIdx + sepLen);
            if (block.trim()) {
              handleSseBlock(block);
            }
            boundaryIdx = buffer.search(/\r?\n\r?\n/);
          }
        }
        scheduleReconnect();
      } catch {
        scheduleReconnect();
      }
    })();
  }

  private disconnectLiveStream(): void {
    if (this.sseReconnectTimer !== null) {
      window.clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    if (this.ssePullTimer !== null) {
      window.clearTimeout(this.ssePullTimer);
      this.ssePullTimer = null;
    }
    if (this.streamAbortController) {
      this.streamAbortController.abort();
      this.streamAbortController = null;
    }
    if (this.state.liveStreamConnected) {
      this.setState({ liveStreamConnected: false });
    }
  }

  public async flushPendingSync(useKeepalive = false): Promise<void> {
    await this.flushFailedRetries(useKeepalive);
  }

  public applyExternalServerEntityChange(
    change: ServerEntityChangeItem | null | undefined
  ): boolean {
    if (!change || !change.entityType || !change.id) return false;
    const opKey = `${change.entityType}:${change.id}`;
    if (this.pendingEntityOps.has(opKey) || this.inFlightEntityKeys.has(opKey)) {
      return false;
    }
    return storageService.applyServerEntityChanges([change]);
  }

  private async flushFailedRetries(useKeepalive = false): Promise<void> {
    if (!this.state.configured || !this.state.authenticated) return;

    const tasks: Array<Promise<unknown>> = [];

    if (this.pendingMutationsTimer !== null) {
      window.clearTimeout(this.pendingMutationsTimer);
      this.pendingMutationsTimer = null;
    }
    if (this.pendingEntityOps.size > 0) {
      tasks.push(this.flushEntityMutations(useKeepalive).catch(() => {}));
    }

    const pendingBucketKeys = Object.keys(this.pendingBucketTimers) as CloudBucketKey[];
    for (const bucketKey of pendingBucketKeys) {
      const t = this.pendingBucketTimers[bucketKey];
      if (t) window.clearTimeout(t);
      delete this.pendingBucketTimers[bucketKey];
      const items = storageService.getBucketItemsForCloud(bucketKey);
      tasks.push(this.pushBucket(bucketKey, items, useKeepalive).catch(() => {}));
    }

    const retryKeys = Array.from(this.failedRetryBuckets);
    for (const bucketKey of retryKeys) {
      const items = storageService.getBucketItemsForCloud(bucketKey);
      tasks.push(this.pushBucket(bucketKey, items, useKeepalive).catch(() => {}));
    }

    const pendingCellKeys = Object.keys(this.pendingCellTimers);
    for (const archiveKey of pendingCellKeys) {
      const t = this.pendingCellTimers[archiveKey];
      if (t) window.clearTimeout(t);
      delete this.pendingCellTimers[archiveKey];
      const entry = this.pendingCellPayloads[archiveKey];
      delete this.pendingCellPayloads[archiveKey];
      if (entry) {
        tasks.push(
          this.pushReportCells(
            archiveKey,
            entry.year,
            entry.monthKey,
            Array.from(entry.cells.values()),
            entry.fullItems,
            useKeepalive
          ).catch(() => {})
        );
      }
    }

    const pendingReportKeys = Object.keys(this.pendingReportTimers);
    for (const archiveKey of pendingReportKeys) {
      const t = this.pendingReportTimers[archiveKey];
      if (t) window.clearTimeout(t);
      delete this.pendingReportTimers[archiveKey];
      const payload = this.pendingReportPayloads[archiveKey];
      delete this.pendingReportPayloads[archiveKey];
      if (payload) {
        tasks.push(
          this.pushReportArchive(payload.year, payload.monthKey, payload.items, useKeepalive).catch(() => {})
        );
      }
    }
    this.updatePendingChangesCount();

    if (!useKeepalive && tasks.length > 0) {
      await Promise.allSettled(tasks);
      this.updatePendingChangesCount();
    }
  }

  private startPolling(): void {
    if (this.state.locked) return;
    this.connectLiveStream();
    if (this.pollTimer !== null) return;

    // Adaptive safety-net poll: 300s (5m) when SSE live stream is connected, 30s fallback when disconnected
    this.pollTimer = window.setInterval(() => {
      if (this.state.locked || document.visibilityState !== 'visible' || isRateLimitCooldownActive()) return;
      void this.flushFailedRetries();
      const baseCadenceMs = this.state.liveStreamConnected ? 300000 : 30000;
      const backoffMultiplier = Math.min(4, Math.pow(2, this.pollConsecutiveFailures));
      const minCadenceMs = baseCadenceMs * backoffMultiplier;
      if (Date.now() - this.lastChangesPollAtMs >= minCadenceMs) {
        void this.pollChanges(false);
      }
    }, 30000);

    if (!this.focusHandler) {
      this.focusHandler = () => {
        if (isRateLimitCooldownActive()) return;
        if (!this.streamAbortController) this.connectLiveStream();
        void this.flushFailedRetries();
        const minDebounceMs = this.state.liveStreamConnected ? 30000 : 15000;
        if (Date.now() - this.lastChangesPollAtMs >= minDebounceMs) {
          void this.pollChanges(false);
        }
      };
      window.addEventListener('focus', this.focusHandler);
    }

    if (!this.onlineHandler) {
      this.onlineHandler = () => {
        if (isRateLimitCooldownActive()) return;
        this.connectLiveStream();
        void this.flushFailedRetries();
        void this.pollChanges(true);
      };
      window.addEventListener('online', this.onlineHandler);
    }

    if (!this.visibilityHandler) {
      this.visibilityHandler = () => {
        if (document.visibilityState === 'visible') {
          if (isRateLimitCooldownActive()) return;
          if (!this.streamAbortController) this.connectLiveStream();
          void this.flushFailedRetries();
          const minDebounceMs = this.state.liveStreamConnected ? 30000 : 15000;
          if (Date.now() - this.lastChangesPollAtMs >= minDebounceMs) {
            void this.pollChanges(false);
          }
        } else {
          void this.flushFailedRetries(true);
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }

    if (!this.pageHideHandler) {
      this.pageHideHandler = () => {
        void this.flushFailedRetries(true);
      };
      window.addEventListener('pagehide', this.pageHideHandler);
    }
  }

  private stopPolling(): void {
    this.disconnectLiveStream();
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.focusHandler) {
      window.removeEventListener('focus', this.focusHandler);
      this.focusHandler = null;
    }
    if (this.onlineHandler) {
      window.removeEventListener('online', this.onlineHandler);
      this.onlineHandler = null;
    }
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.pageHideHandler) {
      window.removeEventListener('pagehide', this.pageHideHandler);
      this.pageHideHandler = null;
    }
  }

  public async pollChanges(force = true): Promise<void> {
    if (
      !this.state.configured ||
      !this.state.authenticated ||
      this.state.locked ||
      this.isHydrating ||
      this.isPollingChanges
    ) {
      return;
    }
    if (isRateLimitCooldownActive()) return;
    if (!force && Date.now() - this.lastChangesPollAtMs < 5000) return;

    this.isPollingChanges = true;
    this.lastChangesPollAtMs = Date.now();
    try {
      const res = await fetch(`/api/v2/changes?since=${this.lastServerTimeMs}&reportDelta=1`, {
        headers: this.authHeaders(),
        credentials: 'include'
      });

      if (res.status === 423) {
        const lockedData = await res.json().catch(() => null);
        this.handleServerLockedSignal(lockedData || undefined);
        return;
      }

      if (res.status === 429) {
        this.pollConsecutiveFailures = Math.min(4, this.pollConsecutiveFailures + 1);
        markHttpRateLimited(res.headers.get('retry-after'));
        return;
      }

      if (res.status === 401) {
        this.saveSessionToken('');
        this.hasHydratedState = false;
        this.lastStateEtag = '';
        clearPersistedScreenLock();
        clearPendingActiveModule();
        storageService.setAuthenticated(false);
        this.stopPolling();
        this.setState({
          authenticated: false,
          locked: false,
          lockedAtMs: null,
          status: 'needs_login',
          sessionUserId: null,
          sessionUserName: null,
          sessionUserRole: null,
          errorMessage: 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.'
        });
        return;
      }

      const data = await res.json();
      if (!res.ok || !data?.success) {
        this.pollConsecutiveFailures = Math.min(4, this.pollConsecutiveFailures + 1);
        return;
      }
      this.pollConsecutiveFailures = 0;
      clearHttpRateLimit();

      this.lastServerTimeMs = Number(data.serverTimeMs || this.lastServerTimeMs);
      let appliedSomething = false;

      if (Array.isArray(data.entities) && data.entities.length > 0) {
        const incomingChanges = (data.entities as ServerEntityChangeItem[]).filter((item) => {
          const opKey = `${item.entityType}:${item.id}`;
          return !this.pendingEntityOps.has(opKey) && !this.inFlightEntityKeys.has(opKey);
        });
        if (incomingChanges.length > 0) {
          const changed = storageService.applyServerEntityChanges(incomingChanges);
          if (changed) appliedSomething = true;
        }
      }

      if (Array.isArray(data.reportCellChanges) && data.reportCellChanges.length > 0) {
        for (const delta of data.reportCellChanges) {
          if (delta?.archiveKey && delta?.updatedAtMs) {
            this.reportArchiveVersions[delta.archiveKey] = Number(delta.updatedAtMs);
          }
          if (
            delta?.year &&
            delta?.monthKey &&
            Array.isArray(delta.cells) &&
            delta.cells.length > 0 &&
            !this.pendingCellTimers[delta.archiveKey] &&
            !this.pendingReportTimers[delta.archiveKey]
          ) {
            reportArchiveService.applyCloudReportCellDeltas(delta.year, delta.monthKey, delta.cells);
            appliedSomething = true;
          }
        }
      }

      if (Array.isArray(data.reportArchives)) {
        for (const arch of data.reportArchives) {
          if (arch?.archiveKey && arch?.updatedAtMs) {
            this.reportArchiveVersions[arch.archiveKey] = Number(arch.updatedAtMs);
          }
          if (
            arch?.year &&
            arch?.monthKey &&
            Array.isArray(arch.items) &&
            arch.items.length > 0 &&
            !this.pendingCellTimers[arch.archiveKey] &&
            !this.pendingReportTimers[arch.archiveKey]
          ) {
            reportArchiveService.applyCloudMonthArchive(arch.year, arch.monthKey, arch.items);
            appliedSomething = true;
          }
        }
      }

      if (data.preferences && typeof data.preferences === 'object') {
        this.applyServerPreferences(data.preferences, this.state.sessionUserId, true);
      }

      if (Array.isArray(data.reminderLogs)) {
        for (const r of data.reminderLogs) {
          if (r && (r.scope === 'task' || r.scope === 'equipment') && r.targetId) {
            applyServerReminderEntry({
              scope: r.scope,
              targetId: r.targetId,
              lastRemindedAt: r.lastRemindedAt,
              count: Number(r.count || 1),
              channel: r.channel
            });
          }
        }
      }

      if (appliedSomething) {
        this.setState({
          status: 'synced',
          lastSyncedAt: formatNowShort(),
          errorMessage: null
        });
      }
    } catch {
      this.pollConsecutiveFailures = Math.min(4, this.pollConsecutiveFailures + 1);
    } finally {
      this.isPollingChanges = false;
    }
  }

  public async ensureReportArchiveLoaded(archiveKey: string): Promise<boolean> {
    if (!this.state.configured || !this.state.authenticated || this.state.locked) return false;
    if (!/^(19|20|21)[0-9]{2}_m(0[1-9]|1[0-2])$/.test(archiveKey)) return false;
    try {
      const res = await fetch(`/api/db/report-archive/${encodeURIComponent(archiveKey)}`, {
        headers: this.authHeaders(),
        credentials: 'include'
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (!data?.success || !Array.isArray(data.items)) return false;
      if (data.updatedAtMs) {
        this.reportArchiveVersions[archiveKey] = Number(data.updatedAtMs);
      }
      reportArchiveService.applyCloudMonthArchive(Number(data.year), String(data.monthKey), data.items);
      return true;
    } catch {
      return false;
    }
  }

  private queueEntityMutations(ops: EntityMutationOp[]): void {
    if (!this.state.configured || !this.state.authenticated || ops.length === 0) return;

    for (const op of ops) {
      const opKey = `${op.entityType}:${op.id}`;
      const existing = this.pendingEntityOps.get(opKey);
      this.pendingEntityOps.set(opKey, {
        ...op,
        expectedVersion: existing ? existing.expectedVersion : op.expectedVersion
      });
    }

    if (this.pendingMutationsTimer !== null) {
      window.clearTimeout(this.pendingMutationsTimer);
    }

    this.pendingMutationsTimer = window.setTimeout(() => {
      this.pendingMutationsTimer = null;
      void this.flushEntityMutations().catch((err) => {
        this.setState({
          errorMessage: err instanceof Error ? err.message : String(err)
        });
      });
    }, 120);
    this.updatePendingChangesCount();
  }

  private async flushEntityMutations(keepalive = false): Promise<void> {
    if (!this.state.configured || !this.state.authenticated) {
      return;
    }
    if (this.isFlushingMutations && this.activeFlushMutationsPromise) {
      if (!keepalive) {
        await this.activeFlushMutationsPromise.catch(() => {});
      } else {
        return;
      }
    }
    if (this.isFlushingMutations || this.pendingEntityOps.size === 0) {
      return;
    }

    this.isFlushingMutations = true;
    const allOps = Array.from(this.pendingEntityOps.entries());
    const batchEntries = allOps.slice(0, 1000);
    for (const [k] of batchEntries) {
      this.pendingEntityOps.delete(k);
      this.inFlightEntityKeys.add(k);
    }
    const batchOps = batchEntries.map(([, op]) => op);
    this.updatePendingChangesCount();

    const runPromise = (async () => {

    try {
      const res = await fetch('/api/v2/mutations', {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        keepalive,
        body: JSON.stringify({ operations: batchOps })
      });

      if (res.status === 401) {
        this.saveSessionToken('');
        storageService.setAuthenticated(false);
        this.stopPolling();
        this.setState({ authenticated: false, status: 'needs_login' });
        throw new Error('Phiên làm việc hết hạn, vui lòng đăng nhập lại.');
      }

      const data = await res.json().catch(() => null);

      if (res.status === 409 && Array.isArray(data?.conflicts)) {
        const conflictChanges: ServerEntityChangeItem[] = data.conflicts.map((c: any) => ({
          entityType: String(c.entityType || ''),
          id: String(c.id || ''),
          version: Number(c.serverVersion || 1),
          updatedAtMs: Date.now(),
          deletedAtMs: c.deletedAtMs ? Number(c.deletedAtMs) : null,
          record: c.serverRecord || null
        }));
        storageService.applyServerEntityChanges(conflictChanges);
        const conflictMsg =
          data?.error ||
          'Bản ghi bạn đang sửa vừa được người khác cập nhật trước đó. Hệ thống đã tải bản mới nhất.';
        this.setState({
          lastConflictNotice: { id: Date.now(), message: conflictMsg },
          errorMessage: conflictMsg
        });
        return;
      }

      if (res.status === 403 || res.status === 400) {
        const errMsg = data?.error || 'Thao tác không hợp lệ hoặc bị từ chối quyền hạn.';
        this.setState({
          lastConflictNotice: { id: Date.now(), message: errMsg },
          errorMessage: errMsg
        });
        // Re-sync from server so optimistic local change does not diverge from DB
        await this.hydrateInitialFromServer(this.state.sessionUserId || undefined);
        return;
      }

      if (!res.ok || !data?.success) {
        if (res.status >= 500) {
          for (const [k, op] of batchEntries) {
            if (!this.pendingEntityOps.has(k)) {
              this.pendingEntityOps.set(k, op);
            }
          }
        }
        throw new Error(data?.error || 'Không thể lưu thay đổi lên PostgreSQL.');
      }

      if (Array.isArray(data.results)) {
        storageService.updateEntityVersionsFromResults(data.results);
      }

      const savedAt = Number(data.serverTimeMs || Date.now());
      if (savedAt > this.lastServerTimeMs) {
        this.lastServerTimeMs = savedAt;
      }

      this.setState({
        status: 'synced',
        lastSyncedAt: formatNowShort(),
        errorMessage: null
      });
    } catch (err) {
      if (err instanceof TypeError) {
        // Network disconnect: re-queue for retry
        for (const [k, op] of batchEntries) {
          if (!this.pendingEntityOps.has(k)) {
            this.pendingEntityOps.set(k, op);
          }
        }
      }
      throw err;
    } finally {
      for (const [k] of batchEntries) {
        this.inFlightEntityKeys.delete(k);
      }
      this.isFlushingMutations = false;
      this.activeFlushMutationsPromise = null;
      this.updatePendingChangesCount();

      if (this.pendingEntityOps.size > 0 && !this.pendingMutationsTimer && !keepalive) {
        this.pendingMutationsTimer = window.setTimeout(() => {
          this.pendingMutationsTimer = null;
          void this.flushEntityMutations().catch(() => {});
        }, 120);
      }
    }
    })();

    this.activeFlushMutationsPromise = runPromise;
    await runPromise;
  }

  private async pushBucket(
    bucketKey: CloudBucketKey,
    items: Record<string, unknown>[],
    keepalive = false
  ): Promise<void> {
    if (!this.state.configured || !this.state.authenticated) return;

    this.inFlightBuckets.add(bucketKey);
    this.updatePendingChangesCount();

    try {
      const expectedUpdatedAtMs = this.bucketVersions[bucketKey] || 0;
      const res = await fetch(`/api/db/bucket/${encodeURIComponent(bucketKey)}`, {
        method: 'PUT',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        keepalive,
        body: JSON.stringify({ items, expectedUpdatedAtMs })
      });

      if (res.status === 401) {
        this.saveSessionToken('');
        storageService.setAuthenticated(false);
        this.stopPolling();
        this.setState({ authenticated: false, status: 'needs_login' });
        throw new Error('Phiên làm việc hết hạn, vui lòng đăng nhập lại.');
      }

      const data = await res.json();
      if (res.status === 409 && data?.serverBucket) {
        const srv = data.serverBucket;
        if (srv.updatedAtMs) {
          this.bucketVersions[bucketKey] = Number(srv.updatedAtMs);
        }
        if (Array.isArray(srv.items)) {
          storageService.applyRemoteBucketData(bucketKey, srv.items);
        }
        storageService.clearBucketDirty(bucketKey);
        this.failedRetryBuckets.delete(bucketKey);
        const conflictMsg =
          data?.error || 'Dữ liệu vừa được cán bộ khác cập nhật. Hệ thống đã tải bản mới nhất.';
        this.setState({
          lastConflictNotice: { id: Date.now(), message: conflictMsg },
          errorMessage: conflictMsg
        });
        throw new Error(conflictMsg);
      }

      if (!res.ok || !data?.success) {
        if (res.status >= 500) {
          this.failedRetryBuckets.add(bucketKey);
        }
        throw new Error(data?.error || `Lỗi lưu ${bucketKey} lên PostgreSQL.`);
      }

      this.failedRetryBuckets.delete(bucketKey);
      const savedAt = Number(data.updatedAtMs || Date.now());
      this.bucketVersions[bucketKey] = savedAt;
      if (savedAt > this.lastServerTimeMs) {
        this.lastServerTimeMs = savedAt;
      }
      this.setState({
        status: 'synced',
        lastSyncedAt: formatNowShort(),
        errorMessage: null
      });
    } catch (err) {
      if (err instanceof TypeError) {
        this.failedRetryBuckets.add(bucketKey);
      }
      throw err;
    } finally {
      this.inFlightBuckets.delete(bucketKey);
      this.updatePendingChangesCount();
    }
  }

  private queueBucketPush(bucketKey: CloudBucketKey): void {
    if (!this.state.configured || !this.state.authenticated) return;

    const existingTimer = this.pendingBucketTimers[bucketKey];
    if (existingTimer) {
      window.clearTimeout(existingTimer);
    }

    this.pendingBucketTimers[bucketKey] = window.setTimeout(() => {
      delete this.pendingBucketTimers[bucketKey];
      const items = storageService.getBucketItemsForCloud(bucketKey);
      void this.pushBucket(bucketKey, items).catch((err) => {
        this.setState({
          errorMessage: err instanceof Error ? err.message : String(err)
        });
      });
    }, 250);
    this.updatePendingChangesCount();
  }

  private async pushReportCells(
    archiveKey: string,
    year: number,
    monthKey: string,
    cells: ReportCellPatchInput[],
    fullItems: ArchivedCaseReportItem[],
    keepalive = false
  ): Promise<void> {
    if (!this.state.configured || !this.state.authenticated || cells.length === 0) return;

    const res = await fetch(`/api/v2/reports/${encodeURIComponent(archiveKey)}/cells`, {
      method: 'PUT',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      keepalive,
      body: JSON.stringify({ year, monthKey, cells })
    });

    if (res.status === 401) {
      this.saveSessionToken('');
      storageService.setAuthenticated(false);
      this.stopPolling();
      this.setState({ authenticated: false, status: 'needs_login' });
      throw new Error('Phiên làm việc hết hạn, vui lòng đăng nhập lại.');
    }

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      // Fallback full-month push only if endpoint didn't succeed and not 4xx client error
      if (res.status >= 500) {
        this.queueReportArchivePush(year, monthKey, fullItems);
      }
      throw new Error(data?.error || 'Lỗi lưu ô số liệu báo cáo lên PostgreSQL.');
    }

    const data = await res.json();
    const savedAt = Number(data?.updatedAtMs || Date.now());
    this.reportArchiveVersions[archiveKey] = savedAt;
    if (savedAt > this.lastServerTimeMs) {
      this.lastServerTimeMs = savedAt;
    }
    if (Array.isArray(data?.items) && data.items.length > 0) {
      reportArchiveService.applyCloudMonthArchive(year, monthKey, data.items);
    }
    this.setState({
      status: 'synced',
      lastSyncedAt: formatNowShort(),
      errorMessage: null
    });
  }

  private queueReportCellsPush(
    year: number,
    monthKey: string,
    cells: ReportCellPatchInput[],
    fullItems: ArchivedCaseReportItem[]
  ): void {
    if (!this.state.configured || !this.state.authenticated || cells.length === 0) return;
    const archiveKey = toReportArchiveKey(year, monthKey);

    if (this.pendingCellTimers[archiveKey]) {
      window.clearTimeout(this.pendingCellTimers[archiveKey]);
    }

    const existing = this.pendingCellPayloads[archiveKey] || {
      year,
      monthKey,
      cells: new Map<string, ReportCellPatchInput>(),
      fullItems
    };
    existing.fullItems = fullItems;
    for (const c of cells) {
      existing.cells.set(`${c.serviceId}:${c.day}`, c);
    }
    this.pendingCellPayloads[archiveKey] = existing;

    this.pendingCellTimers[archiveKey] = window.setTimeout(() => {
      delete this.pendingCellTimers[archiveKey];
      const payload = this.pendingCellPayloads[archiveKey];
      delete this.pendingCellPayloads[archiveKey];
      if (!payload) return;
      void this.pushReportCells(
        archiveKey,
        payload.year,
        payload.monthKey,
        Array.from(payload.cells.values()),
        payload.fullItems
      )
        .catch((err) => {
          this.setState({
            errorMessage: err instanceof Error ? err.message : String(err)
          });
        })
        .finally(() => this.updatePendingChangesCount());
    }, 200);
    this.updatePendingChangesCount();
  }

  private async pushReportArchive(
    year: number,
    monthKey: string,
    items: ArchivedCaseReportItem[],
    keepalive = false,
    forceOverwrite = false
  ): Promise<void> {
    if (!this.state.configured || !this.state.authenticated) return;
    const archiveKey = toReportArchiveKey(year, monthKey);
    const expectedUpdatedAtMs = this.reportArchiveVersions[archiveKey] || 0;

    const res = await fetch(`/api/db/report-archive/${encodeURIComponent(archiveKey)}`, {
      method: 'PUT',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'include',
      keepalive,
      body: JSON.stringify({ year, monthKey, items, expectedUpdatedAtMs, forceOverwrite })
    });

    if (res.status === 409) {
      const data = await res.json().catch(() => ({}));
      if (data?.serverArchive && Array.isArray(data.serverArchive.items)) {
        this.reportArchiveVersions[archiveKey] = Number(data.serverArchive.updatedAtMs || Date.now());
        reportArchiveService.applyCloudMonthArchive(
          data.serverArchive.year,
          data.serverArchive.monthKey,
          data.serverArchive.items
        );
      }
      const conflictMsg =
        data?.error || 'Báo cáo tháng vừa được cập nhật ở nơi khác. Hệ thống đã tải bản mới nhất.';
      this.setState({
        lastConflictNotice: { id: Date.now(), message: conflictMsg },
        errorMessage: conflictMsg
      });
      throw new Error(conflictMsg);
    }

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data?.error || 'Lỗi lưu báo cáo tháng lên PostgreSQL.');
    }

    const data = await res.json();
    const savedAt = Number(data?.updatedAtMs || Date.now());
    this.reportArchiveVersions[archiveKey] = savedAt;
    if (savedAt > this.lastServerTimeMs) {
      this.lastServerTimeMs = savedAt;
    }
    this.setState({
      status: 'synced',
      lastSyncedAt: formatNowShort(),
      errorMessage: null
    });
  }

  private queueReportArchivePush(
    year: number,
    monthKey: string,
    items: ArchivedCaseReportItem[]
  ): void {
    if (!this.state.configured || !this.state.authenticated) return;

    const archiveKey = toReportArchiveKey(year, monthKey);
    if (this.pendingReportTimers[archiveKey]) {
      window.clearTimeout(this.pendingReportTimers[archiveKey]);
    }

    this.pendingReportPayloads[archiveKey] = { year, monthKey, items };
    this.pendingReportTimers[archiveKey] = window.setTimeout(() => {
      delete this.pendingReportTimers[archiveKey];
      delete this.pendingReportPayloads[archiveKey];
      void this.pushReportArchive(year, monthKey, items)
        .catch((err) => {
          this.setState({
            errorMessage: err instanceof Error ? err.message : String(err)
          });
        })
        .finally(() => this.updatePendingChangesCount());
    }, 250);
    this.updatePendingChangesCount();
  }

  public async forceSaveReportMonthToServer(
    year: number,
    monthKey: string,
    items: ArchivedCaseReportItem[]
  ): Promise<{ saved: boolean; reason?: string }> {
    if (!this.state.configured) {
      return { saved: false, reason: 'PostgreSQL chưa được cấu hình.' };
    }
    if (!this.state.authenticated) {
      return { saved: false, reason: 'Chưa đăng nhập phiên PostgreSQL.' };
    }
    const archiveKey = toReportArchiveKey(year, monthKey);
    if (this.pendingReportTimers[archiveKey]) {
      window.clearTimeout(this.pendingReportTimers[archiveKey]);
      delete this.pendingReportTimers[archiveKey];
    }
    if (this.pendingCellTimers[archiveKey]) {
      window.clearTimeout(this.pendingCellTimers[archiveKey]);
      delete this.pendingCellTimers[archiveKey];
      delete this.pendingCellPayloads[archiveKey];
    }

    try {
      await this.pushReportArchive(year, monthKey, items, false, true);
      return { saved: true };
    } catch (err) {
      return {
        saved: false,
        reason: err instanceof Error ? err.message : String(err)
      };
    }
  }

  public async changePassword(
    oldPassword: string,
    newPassword: string
  ): Promise<{ success: boolean; message: string }> {
    if (!this.state.configured) {
      const cur = storageService.getCurrentUser();
      return storageService.changePassword(cur.id, oldPassword, newPassword);
    }
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({ oldPassword, newPassword })
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        return { success: false, message: json?.error || 'Không thể đổi mật khẩu.' };
      }
      if (typeof json.token === 'string' && json.token) {
        this.saveSessionToken(json.token);
      }
      if (json.updatedAtMs) {
        this.bucketVersions.users = Number(json.updatedAtMs);
      }
      return { success: true, message: json.message || 'Đổi mật khẩu thành công!' };
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : 'Lỗi kết nối khi đổi mật khẩu.'
      };
    }
  }

  public async adminResetPassword(
    userId: string,
    newPassword: string
  ): Promise<{ success: boolean; message: string }> {
    if (!this.state.configured) {
      return storageService.resetUserPassword(userId, newPassword);
    }
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({ userId, newPassword })
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        return { success: false, message: json?.error || 'Không thể đặt lại mật khẩu.' };
      }
      if (json.updatedAtMs) {
        this.bucketVersions.users = Number(json.updatedAtMs);
      }
      await this.pollChanges();
      return { success: true, message: json.message || 'Đã đặt lại mật khẩu thành công.' };
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : 'Lỗi kết nối khi đặt lại mật khẩu.'
      };
    }
  }

  public async requestPasswordReset(
    email: string,
    note?: string
  ): Promise<{ success: boolean; message: string }> {
    if (!this.state.configured) {
      return storageService.requestPasswordReset(email, note);
    }
    try {
      const res = await fetch('/api/auth/request-reset', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CLSWorkHub'
        },
        credentials: 'include',
        body: JSON.stringify({ email, note })
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        return { success: false, message: json?.error || 'Không thể gửi yêu cầu reset mật khẩu.' };
      }
      return {
        success: true,
        message:
          json.message ||
          'Đã gửi yêu cầu khôi phục mật khẩu tới Admin. Vui lòng liên hệ Quản trị viên để nhận mật khẩu mới.'
      };
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : 'Lỗi gửi yêu cầu reset mật khẩu.'
      };
    }
  }

  public async syncAllLocalToServer(): Promise<{
    bucketsPushed: number;
    reportMonthsPushed: number;
  }> {
    if (!this.state.configured || !this.state.authenticated) {
      throw new Error('Vui lòng đăng nhập tài khoản ứng dụng trước khi đồng bộ lên PostgreSQL.');
    }

    this.setState({ status: 'syncing', errorMessage: null });
    try {
      const bucketsPayload: Record<string, Record<string, unknown>[]> = {};
      const bucketKeys = Object.keys(CLOUD_BUCKET_STORAGE_MAP) as CloudBucketKey[];
      for (const bucketKey of bucketKeys) {
        bucketsPayload[bucketKey] = storageService.getBucketItemsForCloud(bucketKey);
      }

      const idbYears = await reportArchiveService.getAllKnownYearsFromIDB();
      const settings = storageService.getSettings();
      const yearsToSync = getKnownReportYears(settings, [
        ...idbYears,
        settings.reportSheetYear || DEFAULT_REPORT_YEAR
      ]);

      const reportArchivesPayload: Array<{
        archiveKey: string;
        year: number;
        monthKey: string;
        items: ArchivedCaseReportItem[];
      }> = [];

      for (const year of yearsToSync) {
        if (!isValidReportYear(year)) continue;
        const yearStore = await reportArchiveService.hydrateYearArchiveFromIDB(year);
        for (const monthKey of REPORT_MONTHS) {
          const items = yearStore[monthKey];
          if (items && items.length > 0) {
            reportArchivesPayload.push({
              archiveKey: toReportArchiveKey(year, monthKey),
              year,
              monthKey,
              items
            });
          }
        }
      }

      const res = await fetch('/api/db/bulk-push', {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify({
          buckets: bucketsPayload,
          reportArchives: reportArchivesPayload
        })
      });

      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || 'Lỗi đẩy dữ liệu lên PostgreSQL.');
      }

      storageService.clearBucketDirty();
      this.lastServerTimeMs = Number(data.updatedAtMs || Date.now());
      this.setState({
        status: 'synced',
        lastSyncedAt: formatNowShort(),
        syncedBucketsCount: Number(data.bucketsPushed || 0),
        syncedReportMonthsCount: Number(data.reportMonthsPushed || 0),
        errorMessage: null
      });

      return {
        bucketsPushed: Number(data.bucketsPushed || 0),
        reportMonthsPushed: Number(data.reportMonthsPushed || 0)
      };
    } catch (err) {
      this.setState({
        status: 'error',
        errorMessage: err instanceof Error ? err.message : String(err)
      });
      throw err;
    }
  }

  public async pullAllServerToLocal(): Promise<{
    bucketsPulled: number;
    reportMonthsPulled: number;
  }> {
    if (!this.state.configured || !this.state.authenticated) {
      throw new Error('Vui lòng đăng nhập tài khoản ứng dụng trước khi tải từ PostgreSQL.');
    }

    this.setState({ status: 'syncing', errorMessage: null });
    try {
      await this.hydrateInitialFromServer(this.state.sessionUserId || undefined);
      return {
        bucketsPulled: this.state.syncedBucketsCount,
        reportMonthsPulled: this.state.syncedReportMonthsCount
      };
    } catch (err) {
      this.setState({
        status: 'error',
        errorMessage: err instanceof Error ? err.message : String(err)
      });
      throw err;
    }
  }
}

export const postgresSyncService = new PostgresSyncService();
