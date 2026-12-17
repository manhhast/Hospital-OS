import {
  buildLeaveScheduleWorkbookData,
  DEFAULT_SHARED_REPORT_SPREADSHEET_ID,
  DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
  getReportWorkbookTitleForYear,
  LEAVE_SHEET_TAB_MAIN,
  normalizeUnifiedLeaveRequests,
  type SheetTabValuesPayload,
} from '../utils/leaveGoogleSheetFormatter';
import type { AttendanceLeaveRequest } from '../types/attendance';
import type { AppSettings, LeaveRequest, StaffProfile } from '../types/hospital';
import { attendanceService } from './attendanceService';
import { googleDriveService, isValidGoogleDriveId } from './googleDriveService';
import { postgresSyncService } from './postgresSyncService';
import { getReportSheetConfigForYear } from './reportArchiveService';
import { storageService, type ServerEntityChangeItem } from './storageService';

const SAMPLE_DEMO_SHEET_ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';

export const DEFAULT_AUTO_SYNC_INTERVAL_MINUTES = 5;
export const AUTO_SYNC_INTERVAL_PRESETS = [1, 3, 5, 10, 15, 30, 60] as const;

export function normalizeAutoSyncIntervalMinutes(raw?: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    return DEFAULT_AUTO_SYNC_INTERVAL_MINUTES;
  }
  return Math.min(1440, Math.max(1, Math.round(num)));
}

export function computeClientAutoSyncSchedule(params: {
  lastSyncedAtIso?: string;
  intervalMinutes?: number;
  nowMs?: number;
}): {
  dueNow: boolean;
  nextSyncAtMs: number;
  delayMs: number;
} {
  const nowMs = params.nowMs ?? Date.now();
  const intervalMs = normalizeAutoSyncIntervalMinutes(params.intervalMinutes) * 60 * 1000;
  const parsedLastMs = params.lastSyncedAtIso ? Date.parse(params.lastSyncedAtIso) : NaN;
  if (!Number.isFinite(parsedLastMs) || parsedLastMs <= 0) {
    return {
      dueNow: true,
      nextSyncAtMs: nowMs,
      delayMs: 0,
    };
  }
  const nextSyncAtMs = parsedLastMs + intervalMs;
  const delayMs = Math.max(0, nextSyncAtMs - nowMs);
  return {
    dueNow: delayMs === 0,
    nextSyncAtMs,
    delayMs,
  };
}

export interface LeaveSheetAutoSyncStatus {
  enabled: boolean;
  intervalMinutes: number;
  isSyncing: boolean;
  nextSyncAtMs: number | null;
  lastAutoSyncAtIso?: string;
  lastError?: string;
  serverAutoSyncActive?: boolean;
}

export interface LeaveSheetAppsScriptConfigState {
  hasAppsScriptUrl: boolean;
  appsScriptUrl: string;
  canEditConfig: boolean;
  lastSyncedAt?: string;
  lastSyncUrl?: string;
  updatedAtMs?: number;
  updatedByName?: string;
  autoSyncEnabled?: boolean;
  autoSyncIntervalMinutes?: number;
  nextSyncAtMs?: number | null;
  lastAutoSyncError?: string;
  serverAutoSyncActive?: boolean;
  isAutoSyncRunning?: boolean;
}

export interface LeaveGoogleSheetSyncResult {
  spreadsheetId: string;
  spreadsheetUrl: string;
  workbookTitle: string;
  leaveSheetGid?: number;
  createdNew: boolean;
  createdSheetTab: boolean;
  sharedPublicly: boolean;
  shareWarning?: string;
  syncedStaffCount: number;
  syncedApprovedRequestsCount: number;
  syncedAtIso: string;
  year: number;
  month: number;
  syncMethod?: 'apps_script' | 'oauth';
}

interface SpreadsheetSheetMeta {
  properties?: {
    sheetId?: number;
    title?: string;
    index?: number;
    gridProperties?: {
      rowCount?: number;
      columnCount?: number;
    };
  };
}

interface SpreadsheetMetaResponse {
  spreadsheetId?: string;
  spreadsheetUrl?: string;
  properties?: {
    title?: string;
  };
  sheets?: SpreadsheetSheetMeta[];
}

interface DriveFileCandidate {
  id?: string;
  name?: string;
  mimeType?: string;
  trashed?: boolean;
  shared?: boolean;
  webViewLink?: string;
  capabilities?: {
    canEdit?: boolean;
  };
}

function normalizeVietnameseCompare(text?: string): string {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function rgbColor(r: number, g: number, b: number) {
  return { red: r / 255, green: g / 255, blue: b / 255 };
}

function getLeaveSymbolColors(symbol: string): {
  bg: { red: number; green: number; blue: number };
  fg: { red: number; green: number; blue: number };
} {
  const upper = symbol.trim().toUpperCase();
  if (upper.includes('Ô')) {
    return { bg: rgbColor(254, 243, 199), fg: rgbColor(146, 64, 14) };
  }
  if (upper.includes('TS')) {
    return { bg: rgbColor(243, 232, 255), fg: rgbColor(107, 33, 168) };
  }
  if (upper === 'S') {
    return { bg: rgbColor(224, 231, 255), fg: rgbColor(55, 48, 163) };
  }
  if (upper === 'C') {
    return { bg: rgbColor(255, 237, 213), fg: rgbColor(154, 52, 18) };
  }
  if (upper.includes('H')) {
    return { bg: rgbColor(219, 234, 254), fg: rgbColor(30, 64, 175) };
  }
  if (
    upper.includes('KL') ||
    upper === 'O' ||
    upper === '1/2O' ||
    upper.includes('/O')
  ) {
    return { bg: rgbColor(254, 226, 226), fg: rgbColor(153, 27, 27) };
  }
  if (upper.includes('NB')) {
    return { bg: rgbColor(204, 251, 241), fg: rgbColor(17, 94, 89) };
  }
  return { bg: rgbColor(209, 250, 229), fg: rgbColor(6, 95, 70) };
}

function buildSpreadsheetShareUrl(
  spreadsheetId: string,
  webViewLink?: string,
  sheetGid?: number
): string {
  const defaultBase =
    spreadsheetId === DEFAULT_SHARED_REPORT_SPREADSHEET_ID
      ? DEFAULT_SHARED_REPORT_SPREADSHEET_URL
      : `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit?usp=sharing`;
  const base =
    webViewLink && webViewLink.startsWith('https://docs.google.com/spreadsheets/')
      ? webViewLink.split('#')[0]
      : defaultBase;
  return typeof sheetGid === 'number' ? `${base}#gid=${sheetGid}` : base;
}

async function parseGoogleErrorText(res: Response): Promise<string> {
  try {
    const json = (await res.json()) as {
      error?: { message?: string; status?: string };
    };
    const msg = json?.error?.message || '';
    const status = json?.error?.status || '';
    if (
      res.status === 403 &&
      (msg.toLowerCase().includes('insufficient') ||
        msg.toLowerCase().includes('scope') ||
        status === 'PERMISSION_DENIED')
    ) {
      return `Tài khoản Google chưa cấp đủ quyền chỉnh sửa Google Sheets (${msg || res.status}). Vui lòng nhấn "Đăng nhập Google" lại và tích chọn đầy đủ quyền Google Sheets & Google Drive.`;
    }
    return msg || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

class GoogleLeaveSheetService {
  private appsScriptConfig: LeaveSheetAppsScriptConfigState = {
    hasAppsScriptUrl: false,
    appsScriptUrl: '',
    canEditConfig: false,
  };
  private configLoadedOnce = false;
  private fetchInFlight: Promise<LeaveSheetAppsScriptConfigState> | null = null;
  private configListeners = new Set<() => void>();

  // Serialized sync lock + periodic background auto-sync state
  private activeSyncPromise: Promise<LeaveGoogleSheetSyncResult> | null = null;
  private autoSyncListeners = new Set<() => void>();
  private autoSyncTimerId: number | null = null;
  private autoSyncWatchdogId: number | null = null;
  private schedulerStartedCount = 0;
  private schedulerUnsubStorage: (() => void) | null = null;
  private schedulerVisibilityHandler: (() => void) | null = null;
  private scheduledConfigKey = '';
  private nextAutoSyncAtMs: number | null = null;
  private lastAutoSyncAtIso: string | undefined = undefined;
  private lastAutoSyncError: string | undefined = undefined;

  private notifyConfigListeners(): void {
    for (const listener of this.configListeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  }

  private notifyAutoSyncListeners(): void {
    for (const listener of this.autoSyncListeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  }

  public getAppsScriptConfigSnapshot(): LeaveSheetAppsScriptConfigState {
    return { ...this.appsScriptConfig };
  }

  private resolveLatestSyncedIso(settingsLastSyncedAt?: string): string | undefined {
    const candidates = [
      this.lastAutoSyncAtIso,
      settingsLastSyncedAt,
      this.appsScriptConfig.lastSyncedAt,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

    let bestIso: string | undefined = undefined;
    let bestMs = 0;
    for (const iso of candidates) {
      const ms = Date.parse(iso);
      if (Number.isFinite(ms) && ms > bestMs) {
        bestMs = ms;
        bestIso = iso;
      }
    }
    return bestIso;
  }

  public getAutoSyncStatusSnapshot(): LeaveSheetAutoSyncStatus {
    const settings = storageService.getSettings();
    const serverManaged = Boolean(this.appsScriptConfig.hasAppsScriptUrl);
    const enabled = serverManaged && typeof this.appsScriptConfig.autoSyncEnabled === 'boolean'
      ? this.appsScriptConfig.autoSyncEnabled
      : Boolean(settings.autoSyncLeaveToGoogleSheet);
    const intervalMinutes = normalizeAutoSyncIntervalMinutes(
      serverManaged && this.appsScriptConfig.autoSyncIntervalMinutes
        ? this.appsScriptConfig.autoSyncIntervalMinutes
        : settings.autoSyncLeaveIntervalMinutes
    );
    const lastAutoSyncAtIso = this.resolveLatestSyncedIso(settings.leaveScheduleLastSyncedAt);
    const serverNextMs =
      serverManaged && typeof this.appsScriptConfig.nextSyncAtMs === 'number'
        ? this.appsScriptConfig.nextSyncAtMs
        : null;

    return {
      enabled,
      intervalMinutes,
      isSyncing: Boolean(this.activeSyncPromise || (serverManaged && this.appsScriptConfig.isAutoSyncRunning)),
      nextSyncAtMs: enabled ? (serverNextMs ?? this.nextAutoSyncAtMs) : null,
      lastAutoSyncAtIso,
      lastError: (serverManaged ? this.appsScriptConfig.lastAutoSyncError : undefined) || this.lastAutoSyncError,
      serverAutoSyncActive: Boolean(serverManaged && enabled && this.appsScriptConfig.serverAutoSyncActive !== false),
    };
  }

  public subscribeAutoSyncStatus(listener: () => void): () => void {
    this.autoSyncListeners.add(listener);
    return () => {
      this.autoSyncListeners.delete(listener);
    };
  }

  public isSyncInFlight(): boolean {
    return Boolean(this.activeSyncPromise || this.appsScriptConfig.isAutoSyncRunning);
  }

  public hasAppsScriptConfigured(): boolean {
    return Boolean(this.appsScriptConfig.hasAppsScriptUrl);
  }

  public hasAnySyncChannelReady(): boolean {
    return this.hasAppsScriptConfigured() || googleDriveService.hasActiveSheetsSession();
  }

  public subscribeAppsScriptConfig(listener: () => void): () => void {
    this.configListeners.add(listener);
    if (!this.configLoadedOnce && !this.fetchInFlight) {
      void this.fetchAppsScriptConfig().catch(() => null);
    }
    return () => {
      this.configListeners.delete(listener);
    };
  }

  private clearAutoSyncTimer(): void {
    if (this.autoSyncTimerId !== null) {
      window.clearTimeout(this.autoSyncTimerId);
      this.autoSyncTimerId = null;
    }
  }

  private scheduleNextAutoSyncCycle(forceResetCountdown = false): void {
    if (this.schedulerStartedCount <= 0) return;

    const settings = storageService.getSettings();
    const serverManaged = Boolean(this.appsScriptConfig.hasAppsScriptUrl);
    const enabled = serverManaged && typeof this.appsScriptConfig.autoSyncEnabled === 'boolean'
      ? this.appsScriptConfig.autoSyncEnabled
      : Boolean(settings.autoSyncLeaveToGoogleSheet);
    const intervalMinutes = normalizeAutoSyncIntervalMinutes(
      serverManaged && this.appsScriptConfig.autoSyncIntervalMinutes
        ? this.appsScriptConfig.autoSyncIntervalMinutes
        : settings.autoSyncLeaveIntervalMinutes
    );
    const isAuth = storageService.isAuthenticated();

    if (!enabled || !isAuth) {
      this.clearAutoSyncTimer();
      this.scheduledConfigKey = `off:${intervalMinutes}`;
      if (this.nextAutoSyncAtMs !== null || this.lastAutoSyncError !== undefined) {
        this.nextAutoSyncAtMs = null;
        this.lastAutoSyncError = undefined;
        this.notifyAutoSyncListeners();
      }
      return;
    }

    const lastSyncedIso = this.resolveLatestSyncedIso(settings.leaveScheduleLastSyncedAt);

    // When Apps Script is configured on the server, the server runs the authoritative 24/7 periodic sync.
    // The browser only polls status cleanly around the expected server tick instead of duplicating writes.
    if (serverManaged) {
      const calc = computeClientAutoSyncSchedule({
        lastSyncedAtIso: lastSyncedIso,
        intervalMinutes,
      });
      const serverNextMs =
        typeof this.appsScriptConfig.nextSyncAtMs === 'number'
          ? this.appsScriptConfig.nextSyncAtMs
          : calc.nextSyncAtMs;
      const nextKey = `srv:${intervalMinutes}:${serverNextMs}:${lastSyncedIso || ''}`;
      if (!forceResetCountdown && this.scheduledConfigKey === nextKey && this.autoSyncTimerId !== null) {
        return;
      }
      this.scheduledConfigKey = nextKey;
      this.clearAutoSyncTimer();
      this.nextAutoSyncAtMs = serverNextMs;
      const msUntilPoll = Math.max(2500, Math.min(30000, serverNextMs - Date.now() + 2500));
      this.autoSyncTimerId = window.setTimeout(() => {
        this.autoSyncTimerId = null;
        void this.fetchAppsScriptConfig(true)
          .catch(() => null)
          .finally(() => {
            this.scheduleNextAutoSyncCycle(true);
          });
      }, msUntilPoll);
      this.notifyAutoSyncListeners();
      return;
    }

    // Browser OAuth-only fallback: anchor countdown to lastSyncedAt so overdue syncs run promptly
    const calc = computeClientAutoSyncSchedule({
      lastSyncedAtIso: lastSyncedIso,
      intervalMinutes,
    });
    const nextKey = `oauth:${intervalMinutes}:${lastSyncedIso || ''}`;
    const configChanged = this.scheduledConfigKey !== nextKey;
    if (!configChanged && !forceResetCountdown && this.autoSyncTimerId !== null) {
      return;
    }

    this.scheduledConfigKey = nextKey;
    this.clearAutoSyncTimer();
    this.nextAutoSyncAtMs = calc.nextSyncAtMs;
    const delayMs = calc.dueNow ? 1500 : Math.min(calc.delayMs, 2147483647);
    this.autoSyncTimerId = window.setTimeout(() => {
      this.autoSyncTimerId = null;
      void this.executeBackgroundAutoSyncTick();
    }, delayMs);
    this.notifyAutoSyncListeners();
  }

  private async executeBackgroundAutoSyncTick(): Promise<void> {
    if (this.schedulerStartedCount <= 0) return;

    const settings = storageService.getSettings();
    if (!settings.autoSyncLeaveToGoogleSheet || !storageService.isAuthenticated()) {
      this.scheduleNextAutoSyncCycle(true);
      return;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.lastAutoSyncError = 'Đang ngoại tuyến, chờ kết nối mạng lại để đồng bộ tự động.';
      this.scheduleNextAutoSyncCycle(true);
      return;
    }

    // Never overlap an in-flight manual or automatic sync
    if (this.activeSyncPromise) {
      this.scheduleNextAutoSyncCycle(true);
      return;
    }

    try {
      if (!this.configLoadedOnce) {
        await this.fetchAppsScriptConfig().catch(() => null);
      }
      if (this.appsScriptConfig.hasAppsScriptUrl) {
        // Server handles Apps Script sync automatically; refresh status instead of running duplicate client sync
        await this.fetchAppsScriptConfig(true).catch(() => null);
        this.scheduleNextAutoSyncCycle(true);
        return;
      }
      if (!this.hasAnySyncChannelReady()) {
        this.lastAutoSyncError = 'Chưa cài Apps Script hoặc chưa đăng nhập Google để ghi Sheet.';
        this.scheduleNextAutoSyncCycle(true);
        return;
      }

      const now = new Date();
      const result = await this.syncNowFromLocalStores({
        year: now.getFullYear(),
        month: now.getMonth() + 1,
      });
      if (result) {
        this.lastAutoSyncAtIso = result.syncedAtIso;
        this.lastAutoSyncError = undefined;
      }
    } catch (err) {
      this.lastAutoSyncError =
        err instanceof Error ? err.message : 'Lỗi tự động cập nhật Google Sheet theo chu kỳ.';
    } finally {
      this.scheduleNextAutoSyncCycle(true);
    }
  }

  public startAutoSyncScheduler(): () => void {
    this.schedulerStartedCount += 1;

    if (this.schedulerStartedCount === 1) {
      this.schedulerUnsubStorage = storageService.subscribe(() => {
        this.scheduleNextAutoSyncCycle(false);
      });
      this.schedulerVisibilityHandler = () => {
        if (document.visibilityState !== 'visible') return;
        const status = this.getAutoSyncStatusSnapshot();
        if (!status.enabled || !storageService.isAuthenticated()) return;
        if (this.appsScriptConfig.hasAppsScriptUrl) {
          void this.fetchAppsScriptConfig(true).then(() => {
            this.scheduleNextAutoSyncCycle(true);
          });
          return;
        }
        if (
          status.nextSyncAtMs !== null &&
          Date.now() >= status.nextSyncAtMs &&
          !this.activeSyncPromise
        ) {
          void this.executeBackgroundAutoSyncTick();
        }
      };
      document.addEventListener('visibilitychange', this.schedulerVisibilityHandler);

      this.autoSyncWatchdogId = window.setInterval(() => {
        if (this.schedulerStartedCount <= 0 || !storageService.isAuthenticated()) return;
        const status = this.getAutoSyncStatusSnapshot();
        if (!status.enabled) return;
        if (this.appsScriptConfig.hasAppsScriptUrl) {
          if (status.nextSyncAtMs !== null && Date.now() >= status.nextSyncAtMs - 1000) {
            void this.fetchAppsScriptConfig(true).then(() => {
              this.scheduleNextAutoSyncCycle(true);
            });
          }
          return;
        }
        if (
          status.nextSyncAtMs !== null &&
          Date.now() >= status.nextSyncAtMs &&
          !this.activeSyncPromise
        ) {
          void this.executeBackgroundAutoSyncTick();
        }
      }, 20000);

      void this.fetchAppsScriptConfig(true)
        .catch(() => null)
        .finally(() => {
          this.scheduleNextAutoSyncCycle(true);
        });
      this.scheduleNextAutoSyncCycle(true);
    }

    let cleanedUp = false;
    return () => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.schedulerStartedCount = Math.max(0, this.schedulerStartedCount - 1);
      if (this.schedulerStartedCount === 0) {
        this.clearAutoSyncTimer();
        if (this.autoSyncWatchdogId !== null) {
          window.clearInterval(this.autoSyncWatchdogId);
          this.autoSyncWatchdogId = null;
        }
        if (this.schedulerUnsubStorage) {
          this.schedulerUnsubStorage();
          this.schedulerUnsubStorage = null;
        }
        if (this.schedulerVisibilityHandler) {
          document.removeEventListener('visibilitychange', this.schedulerVisibilityHandler);
          this.schedulerVisibilityHandler = null;
        }
        this.scheduledConfigKey = '';
        this.nextAutoSyncAtMs = null;
        this.notifyAutoSyncListeners();
      }
    };
  }

  public async syncNowFromLocalStores(options?: {
    year?: number;
    month?: number;
  }): Promise<LeaveGoogleSheetSyncResult | null> {
    const now = new Date();
    const year = options?.year || now.getFullYear();
    const month = options?.month || now.getMonth() + 1;
    const hrLeaves = storageService.getLeaveRequests();
    const profiles = storageService.getStaffProfiles();
    let attLeaves: AttendanceLeaveRequest[] = [];
    try {
      attLeaves = await attendanceService.fetchLeaveRequests();
    } catch {
      attLeaves = [];
    }
    const unified = normalizeUnifiedLeaveRequests({
      hrLeaveRequests: hrLeaves,
      attendanceLeaveRequests: attLeaves,
      profiles,
    });
    return this.syncLeaveScheduleToGoogleSheet({
      year,
      month,
      leaveRequests: unified,
      attendanceLeaveRequests: attLeaves,
      profiles,
    });
  }

  private applyServerConfigPayload(data: Record<string, unknown>): void {
    this.appsScriptConfig = {
      hasAppsScriptUrl: Boolean(data.hasAppsScriptUrl),
      appsScriptUrl: String(data.appsScriptUrl || ''),
      canEditConfig: Boolean(data.canEditConfig),
      lastSyncedAt: typeof data.lastSyncedAt === 'string' && data.lastSyncedAt ? data.lastSyncedAt : undefined,
      lastSyncUrl: typeof data.lastSyncUrl === 'string' && data.lastSyncUrl ? data.lastSyncUrl : undefined,
      updatedAtMs: typeof data.updatedAtMs === 'number' ? data.updatedAtMs : undefined,
      updatedByName: typeof data.updatedByName === 'string' && data.updatedByName ? data.updatedByName : undefined,
      autoSyncEnabled: typeof data.autoSyncEnabled === 'boolean' ? data.autoSyncEnabled : undefined,
      autoSyncIntervalMinutes:
        typeof data.autoSyncIntervalMinutes === 'number'
          ? normalizeAutoSyncIntervalMinutes(data.autoSyncIntervalMinutes)
          : undefined,
      nextSyncAtMs: typeof data.nextSyncAtMs === 'number' ? data.nextSyncAtMs : null,
      lastAutoSyncError:
        typeof data.lastAutoSyncError === 'string' && data.lastAutoSyncError
          ? data.lastAutoSyncError
          : undefined,
      serverAutoSyncActive: Boolean(data.serverAutoSyncActive),
      isAutoSyncRunning: Boolean(data.isAutoSyncRunning),
    };
    if (this.appsScriptConfig.lastSyncedAt) {
      const serverMs = Date.parse(this.appsScriptConfig.lastSyncedAt);
      const localMs = this.lastAutoSyncAtIso ? Date.parse(this.lastAutoSyncAtIso) : 0;
      if (Number.isFinite(serverMs) && serverMs > (Number.isFinite(localMs) ? localMs : 0)) {
        this.lastAutoSyncAtIso = this.appsScriptConfig.lastSyncedAt;
      }
    }
    this.configLoadedOnce = true;
    this.notifyConfigListeners();
    this.notifyAutoSyncListeners();
    if (this.schedulerStartedCount > 0) {
      this.scheduleNextAutoSyncCycle(true);
    }
  }

  public async fetchAppsScriptConfig(
    forceRefresh = false
  ): Promise<LeaveSheetAppsScriptConfigState> {
    if (!forceRefresh && this.configLoadedOnce) {
      return this.getAppsScriptConfigSnapshot();
    }
    if (this.fetchInFlight && !forceRefresh) {
      return this.fetchInFlight;
    }

    this.fetchInFlight = (async () => {
      try {
        const res = await fetch('/api/leave-sheet/config', {
          method: 'GET',
          headers: postgresSyncService.getAuthHeaders(),
          credentials: 'include',
        });
        const json = await res.json().catch(() => null);
        if (res.ok && json?.success && json?.data) {
          this.applyServerConfigPayload(json.data as Record<string, unknown>);
        } else if (res.status === 401 || res.status === 403) {
          this.configLoadedOnce = true;
        }
      } catch {
        // Ignore network errors cleanly in offline/local preview
      } finally {
        this.fetchInFlight = null;
      }
      return this.getAppsScriptConfigSnapshot();
    })();

    return this.fetchInFlight;
  }

  public async saveAppsScriptUrl(url: string): Promise<LeaveSheetAppsScriptConfigState> {
    const res = await fetch('/api/leave-sheet/config', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...postgresSyncService.getAuthHeaders(),
      },
      credentials: 'include',
      body: JSON.stringify({ appsScriptUrl: url }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success || !json?.data) {
      throw new Error(json?.error || `Không thể lưu cấu hình Apps Script (HTTP ${res.status}).`);
    }
    this.applyServerConfigPayload(json.data as Record<string, unknown>);
    return this.getAppsScriptConfigSnapshot();
  }

  public async testAppsScriptUrl(
    url: string,
    spreadsheetId?: string
  ): Promise<{
    ok: boolean;
    version?: string;
    isUnifiedLatest: boolean;
    spreadsheetId?: string;
    workbookTitle?: string;
    capabilities: string[];
    latencyMs: number;
    note?: string;
  }> {
    const res = await fetch('/api/leave-sheet/test-apps-script', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...postgresSyncService.getAuthHeaders(),
      },
      credentials: 'include',
      body: JSON.stringify({
        appsScriptUrl: url,
        ...(spreadsheetId ? { spreadsheetId } : {}),
      }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success || !json?.data) {
      throw new Error(json?.error || `Không thể kết nối tới Apps Script (HTTP ${res.status}).`);
    }
    return json.data;
  }

  public async saveAutoSyncConfig(params: {
    enabled?: boolean;
    intervalMinutes?: number;
  }): Promise<LeaveSheetAppsScriptConfigState | null> {
    if (!postgresSyncService.isActiveBackend() || !storageService.isAuthenticated()) {
      return null;
    }
    await postgresSyncService.flushPendingSync().catch(() => {});
    const res = await fetch('/api/leave-sheet/auto-sync', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...postgresSyncService.getAuthHeaders(),
      },
      credentials: 'include',
      body: JSON.stringify({
        ...(typeof params.enabled === 'boolean' ? { enabled: params.enabled } : {}),
        ...(params.intervalMinutes !== undefined
          ? { intervalMinutes: normalizeAutoSyncIntervalMinutes(params.intervalMinutes) }
          : {}),
      }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success || !json?.data) {
      if (res.status === 403 || res.status === 401) {
        return null;
      }
      throw new Error(json?.error || `Không thể lưu lịch tự động đồng bộ (HTTP ${res.status}).`);
    }
    const payload = json.data as Record<string, unknown> & {
      settingsEntity?: ServerEntityChangeItem;
    };
    if (payload.settingsEntity) {
      postgresSyncService.applyExternalServerEntityChange(payload.settingsEntity);
    }
    this.applyServerConfigPayload(payload);
    return this.getAppsScriptConfigSnapshot();
  }

  public async updateAutoSyncPreference(params: {
    enabled?: boolean;
    intervalMinutes?: number;
  }): Promise<AppSettings> {
    const latest = storageService.getSettings();
    const intervalMinutes =
      params.intervalMinutes !== undefined
        ? normalizeAutoSyncIntervalMinutes(params.intervalMinutes)
        : normalizeAutoSyncIntervalMinutes(latest.autoSyncLeaveIntervalMinutes);
    const enabled =
      typeof params.enabled === 'boolean'
        ? params.enabled
        : Boolean(latest.autoSyncLeaveToGoogleSheet);

    if (postgresSyncService.isActiveBackend() && storageService.isAuthenticated()) {
      const serverCfg = await this.saveAutoSyncConfig({
        ...(typeof params.enabled === 'boolean' ? { enabled } : {}),
        ...(params.intervalMinutes !== undefined ? { intervalMinutes } : {}),
      });
      if (serverCfg === null) {
        throw new Error(
          'Bạn không có quyền thay đổi lịch tự động đồng bộ Google Sheet.'
        );
      }
      return storageService.getSettings();
    }

    const next: AppSettings = {
      ...latest,
      autoSyncLeaveToGoogleSheet: enabled,
      autoSyncLeaveIntervalMinutes: intervalMinutes,
    };
    storageService.saveSettings(next);
    return next;
  }

  private persistLeaveSyncSettings(
    spreadsheetId: string,
    spreadsheetUrl: string,
    syncedAtIso: string,
    year: number
  ): void {
    const latestSettings = storageService.getSettings();
    const yearKey = String(year);
    const existingYearCfg = latestSettings.reportGoogleSheetsByYear?.[yearKey];
    const hasConfiguredYearSheet = Boolean(
      existingYearCfg?.sheetId && existingYearCfg.sheetId !== SAMPLE_DEMO_SHEET_ID
    );
    const workbookBaseUrl = spreadsheetUrl.split('#')[0];

    storageService.saveSettings({
      ...latestSettings,
      leaveScheduleGoogleSheetId: spreadsheetId,
      leaveScheduleGoogleSheetUrl: spreadsheetUrl,
      leaveScheduleLastSyncedAt: syncedAtIso,
      ...(!hasConfiguredYearSheet
        ? {
            reportGoogleSheetsByYear: {
              ...(latestSettings.reportGoogleSheetsByYear || {}),
              [yearKey]: {
                url: workbookBaseUrl,
                sheetId: spreadsheetId,
                updatedAt: syncedAtIso,
              },
            },
            ...(!latestSettings.reportGoogleSheetId ||
            latestSettings.reportGoogleSheetId === SAMPLE_DEMO_SHEET_ID
              ? {
                  reportGoogleSheetId: spreadsheetId,
                  googleSheetUrl: workbookBaseUrl,
                }
              : {}),
          }
        : {}),
    });
  }

  private async inspectSpreadsheetViaSheetsApi(fileId: string): Promise<{
    spreadsheetId: string;
    spreadsheetUrl?: string;
    title?: string;
    sheetTitles: string[];
  } | null> {
    if (!isValidGoogleDriveId(fileId) || fileId === SAMPLE_DEMO_SHEET_ID) {
      return null;
    }
    try {
      const res = await googleDriveService.googleApiFetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          fileId
        )}?fields=spreadsheetId,spreadsheetUrl,properties(title),sheets(properties(sheetId,title))`
      );
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          const errDetail = await parseGoogleErrorText(res);
          if (errDetail.includes('quyền chỉnh sửa Google Sheets')) {
            googleDriveService.invalidateAccessToken();
            throw new Error(errDetail);
          }
        }
        return null;
      }
      const meta = (await res.json()) as SpreadsheetMetaResponse;
      if (!meta.spreadsheetId) return null;
      const sheetTitles = (meta.sheets || [])
        .map((s) => s.properties?.title || '')
        .filter(Boolean);
      return {
        spreadsheetId: meta.spreadsheetId,
        spreadsheetUrl: meta.spreadsheetUrl,
        title: meta.properties?.title,
        sheetTitles,
      };
    } catch (err) {
      if (err instanceof Error && err.message.includes('quyền chỉnh sửa Google Sheets')) {
        throw err;
      }
      return null;
    }
  }

  private async inspectDriveSpreadsheet(fileId: string): Promise<DriveFileCandidate | null> {
    if (!isValidGoogleDriveId(fileId) || fileId === SAMPLE_DEMO_SHEET_ID) {
      return null;
    }
    try {
      const checkRes = await googleDriveService.googleApiFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          fileId
        )}?fields=id,name,mimeType,trashed,shared,webViewLink,capabilities/canEdit&supportsAllDrives=true`
      );
      if (!checkRes.ok) return null;
      const meta = (await checkRes.json()) as DriveFileCandidate;
      if (
        meta.id &&
        !meta.trashed &&
        meta.mimeType === 'application/vnd.google-apps.spreadsheet'
      ) {
        return meta;
      }
      return null;
    } catch {
      return null;
    }
  }

  private isLegacyAutoStub(meta: { title?: string; sheetTitles: string[] }): boolean {
    const normTitle = normalizeVietnameseCompare(meta.title);
    if (normTitle === normalizeVietnameseCompare(LEAVE_SHEET_TAB_MAIN)) {
      return true;
    }
    // Single-sheet stub containing only "Lịch đăng ký nghỉ" when user also has the main shared workbook
    if (
      meta.sheetTitles.length <= 1 &&
      meta.sheetTitles[0] === LEAVE_SHEET_TAB_MAIN
    ) {
      return true;
    }
    return false;
  }

  /**
   * Locate or create the target Google Spreadsheet workbook:
   * Defaults to the publicly shared & editable workbook
   * `1n7yQQmninnDTVNtIZqCzUEiAI1jRHSj4VTr7pVs3KMM` ("Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm 2026")
   * and verifies directly via Sheets API so link-shared files work even when not in My Drive search.
   */
  public async findOrCreateLeaveSpreadsheet(params?: {
    year?: number;
    configuredReportSpreadsheetId?: string;
    configuredLeaveSpreadsheetId?: string;
    configuredFolderId?: string;
  }): Promise<{
    spreadsheetId: string;
    spreadsheetUrl: string;
    workbookTitle: string;
    createdNew: boolean;
  }> {
    await googleDriveService.ensureSheetsAccessToken();
    const targetYear = params?.year || 2026;
    const targetTitle = getReportWorkbookTitleForYear(targetYear);
    const targetNorm = normalizeVietnameseCompare(targetTitle);

    const configuredLeaveId = (params?.configuredLeaveSpreadsheetId || '').trim();
    const configuredReportId = (params?.configuredReportSpreadsheetId || '').trim();

    // 1. If user explicitly configured a non-stub spreadsheet ID (including the default shared link), check it via Sheets API
    const explicitCandidates = [configuredLeaveId, configuredReportId].filter(
      (id, idx, arr) =>
        Boolean(id) &&
        id !== SAMPLE_DEMO_SHEET_ID &&
        arr.indexOf(id) === idx
    );

    for (const candidateId of explicitCandidates) {
      if (candidateId === DEFAULT_SHARED_REPORT_SPREADSHEET_ID) {
        const directDefault = await this.inspectSpreadsheetViaSheetsApi(candidateId);
        if (directDefault) {
          return {
            spreadsheetId: directDefault.spreadsheetId,
            spreadsheetUrl: buildSpreadsheetShareUrl(
              directDefault.spreadsheetId,
              DEFAULT_SHARED_REPORT_SPREADSHEET_URL
            ),
            workbookTitle: directDefault.title || targetTitle,
            createdNew: false,
          };
        }
      } else {
        const sheetsMeta = await this.inspectSpreadsheetViaSheetsApi(candidateId);
        if (sheetsMeta && !this.isLegacyAutoStub(sheetsMeta)) {
          return {
            spreadsheetId: sheetsMeta.spreadsheetId,
            spreadsheetUrl: buildSpreadsheetShareUrl(
              sheetsMeta.spreadsheetId,
              sheetsMeta.spreadsheetUrl
            ),
            workbookTitle: sheetsMeta.title || targetTitle,
            createdNew: false,
          };
        }
      }
    }

    // 2. Always check the provided publicly shared & editable Google Sheet directly via Sheets API
    if (
      targetYear === 2026 ||
      !explicitCandidates.includes(DEFAULT_SHARED_REPORT_SPREADSHEET_ID)
    ) {
      const sharedDefaultMeta = await this.inspectSpreadsheetViaSheetsApi(
        DEFAULT_SHARED_REPORT_SPREADSHEET_ID
      );
      if (sharedDefaultMeta) {
        return {
          spreadsheetId: sharedDefaultMeta.spreadsheetId,
          spreadsheetUrl: buildSpreadsheetShareUrl(
            sharedDefaultMeta.spreadsheetId,
            DEFAULT_SHARED_REPORT_SPREADSHEET_URL
          ),
          workbookTitle: sharedDefaultMeta.title || targetTitle,
          createdNew: false,
        };
      }
    }

    // 3. Search Google Drive by exact title "Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm {year}"
    const escapedExact = targetTitle.replace(/'/g, "\\'");
    const exactQuery = `name = '${escapedExact}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`;
    const exactRes = await googleDriveService.googleApiFetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
        exactQuery
      )}&fields=files(id,name,webViewLink,modifiedTime,capabilities/canEdit)&orderBy=modifiedTime desc&pageSize=10&supportsAllDrives=true&includeItemsFromAllDrives=true`
    );

    if (exactRes.ok) {
      const exactJson = (await exactRes.json()) as { files?: DriveFileCandidate[] };
      const editableExact = (exactJson.files || []).find(
        (f) => f.id && f.capabilities?.canEdit !== false
      );
      if (editableExact?.id) {
        return {
          spreadsheetId: editableExact.id,
          spreadsheetUrl: buildSpreadsheetShareUrl(editableExact.id, editableExact.webViewLink),
          workbookTitle: editableExact.name || targetTitle,
          createdNew: false,
        };
      }
    }

    // 3b. Fallback broader Drive search for minor spacing/capitalization/year variations
    const broadQuery = `name contains 'Báo Cáo Giao Ban' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`;
    const broadRes = await googleDriveService.googleApiFetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
        broadQuery
      )}&fields=files(id,name,webViewLink,modifiedTime,capabilities/canEdit)&orderBy=modifiedTime desc&pageSize=20&supportsAllDrives=true&includeItemsFromAllDrives=true`
    );
    if (broadRes.ok) {
      const broadJson = (await broadRes.json()) as { files?: DriveFileCandidate[] };
      const editableCandidates = (broadJson.files || []).filter(
        (f) => f.id && f.capabilities?.canEdit !== false
      );
      const exactNormMatch = editableCandidates.find(
        (f) => normalizeVietnameseCompare(f.name) === targetNorm
      );
      const yearMatch =
        exactNormMatch ||
        editableCandidates.find((f) =>
          normalizeVietnameseCompare(f.name).includes(String(targetYear))
        );
      if (yearMatch?.id) {
        return {
          spreadsheetId: yearMatch.id,
          spreadsheetUrl: buildSpreadsheetShareUrl(yearMatch.id, yearMatch.webViewLink),
          workbookTitle: yearMatch.name || targetTitle,
          createdNew: false,
        };
      }
    }

    // 4. Create new Google Spreadsheet named "Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm {year}" with sheet "Lịch đăng ký nghỉ"
    const createRes = await googleDriveService.googleApiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          properties: {
            title: targetTitle,
            locale: 'vi_VN',
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          sheets: [
            {
              properties: {
                title: LEAVE_SHEET_TAB_MAIN,
                index: 0,
                gridProperties: { rowCount: 250, columnCount: 30 },
              },
            },
          ],
        }),
      }
    );

    if (!createRes.ok) {
      const errDetail = await parseGoogleErrorText(createRes);
      if (createRes.status === 403 && errDetail.includes('quyền')) {
        googleDriveService.invalidateAccessToken();
      }
      throw new Error(`Không thể tạo Google Sheet "${targetTitle}": ${errDetail}`);
    }

    const created = (await createRes.json()) as SpreadsheetMetaResponse;
    const spreadsheetId = created.spreadsheetId;
    if (!spreadsheetId) {
      throw new Error('Google Sheets API không trả về Spreadsheet ID sau khi khởi tạo.');
    }

    // Best-effort: move newly created spreadsheet into configured Google Drive folder if valid
    const folderId = (params?.configuredFolderId || '').trim();
    if (isValidGoogleDriveId(folderId)) {
      try {
        const metaRes = await googleDriveService.googleApiFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            spreadsheetId
          )}?fields=parents&supportsAllDrives=true`
        );
        if (metaRes.ok) {
          const metaJson = (await metaRes.json()) as { parents?: string[] };
          const prevParents = Array.isArray(metaJson.parents) ? metaJson.parents.join(',') : '';
          await googleDriveService.googleApiFetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
              spreadsheetId
            )}?addParents=${encodeURIComponent(folderId)}${
              prevParents ? `&removeParents=${encodeURIComponent(prevParents)}` : ''
            }&supportsAllDrives=true`,
            { method: 'PATCH' }
          );
        }
      } catch {
        // Keep spreadsheet in Drive root if moving fails
      }
    }

    return {
      spreadsheetId,
      spreadsheetUrl: buildSpreadsheetShareUrl(spreadsheetId, created.spreadsheetUrl),
      workbookTitle: created.properties?.title || targetTitle,
      createdNew: true,
    };
  }

  /**
   * Ensure "anyone with the link" can view the spreadsheet publicly,
   * and build a direct URL pointing to the "Lịch đăng ký nghỉ" sheet tab (#gid=...).
   */
  public async ensurePublicSharePermission(
    spreadsheetId: string,
    leaveSheetGid?: number
  ): Promise<{
    sharedPublicly: boolean;
    shareWarning?: string;
    spreadsheetUrl: string;
  }> {
    let sharedPublicly = spreadsheetId === DEFAULT_SHARED_REPORT_SPREADSHEET_ID;
    let shareWarning: string | undefined;
    let fileWebViewLink: string | undefined =
      spreadsheetId === DEFAULT_SHARED_REPORT_SPREADSHEET_ID
        ? DEFAULT_SHARED_REPORT_SPREADSHEET_URL
        : undefined;

    try {
      const fileInfoRes = await googleDriveService.googleApiFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          spreadsheetId
        )}?fields=shared,webViewLink&supportsAllDrives=true`
      );
      if (fileInfoRes.ok) {
        const fileInfo = (await fileInfoRes.json()) as DriveFileCandidate;
        if (fileInfo.webViewLink) {
          fileWebViewLink = fileInfo.webViewLink;
        }
        if (fileInfo.shared) {
          sharedPublicly = true;
        }
      }

      if (!sharedPublicly) {
        const listRes = await googleDriveService.googleApiFetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            spreadsheetId
          )}/permissions?fields=permissions(id,type,role)&supportsAllDrives=true`
        );
        if (listRes.ok) {
          const listData = (await listRes.json()) as {
            permissions?: Array<{ id?: string; type?: string; role?: string }>;
          };
          const hasAnyone = Boolean(
            listData.permissions?.some(
              (p) =>
                p.type === 'anyone' &&
                (p.role === 'reader' || p.role === 'writer' || p.role === 'commenter')
            )
          );
          if (hasAnyone) {
            sharedPublicly = true;
          } else {
            const permRes = await googleDriveService.googleApiFetch(
              `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                spreadsheetId
              )}/permissions?supportsAllDrives=true`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  role: 'reader',
                  type: 'anyone',
                }),
              }
            );
            if (permRes.ok) {
              sharedPublicly = true;
            } else {
              const errText = await parseGoogleErrorText(permRes);
              shareWarning = `Đã cập nhật sheet "${LEAVE_SHEET_TAB_MAIN}" nhưng không thể bật chia sẻ công khai tự động (${errText}).`;
            }
          }
        }
      }
    } catch (err) {
      if (!sharedPublicly) {
        shareWarning = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      sharedPublicly,
      shareWarning,
      spreadsheetUrl: buildSpreadsheetShareUrl(spreadsheetId, fileWebViewLink, leaveSheetGid),
    };
  }

  private buildTabFormatRequests(
    sheetId: number,
    tab: SheetTabValuesPayload,
    gridRowCount: number,
    gridColCount: number
  ): unknown[] {
    const requests: unknown[] = [];
    const orientation = tab.orientation === 'vertical_dates' ? 'vertical_dates' : 'horizontal_dates';
    const maxCols = Math.max(tab.totalCols, 1);
    const maxRows = Math.max(tab.totalRows, tab.headerRowCount + 2);
    const clearEndRow = Math.min(gridRowCount, Math.max(maxRows + 80, 300));
    const clearEndCol = Math.min(gridColCount, Math.max(maxCols + 20, 45));

    const hdr1Idx =
      typeof tab.matrixHeaderRow1Index === 'number'
        ? tab.matrixHeaderRow1Index
        : orientation === 'horizontal_dates'
          ? Math.max(0, tab.headerRowCount - 2)
          : Math.max(0, tab.headerRowCount - 1);
    const hdr2Idx =
      typeof tab.matrixHeaderRow2Index === 'number'
        ? tab.matrixHeaderRow2Index
        : Math.max(0, tab.headerRowCount - 1);

    // 1. Temporarily clear frozen rows/columns before unmerging and reformatting
    requests.push({
      updateSheetProperties: {
        properties: {
          sheetId,
          gridProperties: {
            frozenRowCount: 0,
            frozenColumnCount: 0,
          },
        },
        fields: 'gridProperties.frozenRowCount,gridProperties.frozenColumnCount',
      },
    });

    // 2. Clear prior merges and formatting ONLY inside this "Lịch đăng ký nghỉ" tab
    requests.push({
      unmergeCells: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: clearEndRow,
          startColumnIndex: 0,
          endColumnIndex: clearEndCol,
        },
      },
    });

    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: clearEndRow,
          startColumnIndex: 0,
          endColumnIndex: clearEndCol,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: rgbColor(255, 255, 255),
            textFormat: {
              fontFamily: 'Arial',
              fontSize: 10,
              bold: false,
              foregroundColor: rgbColor(30, 41, 59),
            },
            verticalAlignment: 'MIDDLE',
            wrapStrategy: 'WRAP',
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat,verticalAlignment,wrapStrategy)',
      },
    });

    // Clear stale borders inside active clearing zone
    requests.push({
      updateBorders: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: clearEndRow,
          startColumnIndex: 0,
          endColumnIndex: clearEndCol,
        },
        top: { style: 'NONE' },
        bottom: { style: 'NONE' },
        left: { style: 'NONE' },
        right: { style: 'NONE' },
        innerHorizontal: { style: 'NONE' },
        innerVertical: { style: 'NONE' },
      },
    });

    // 3. Style title/subtitle rows (avoid merging across frozen column boundary)
    const mergeCols = Math.max(1, tab.mergeTitleCols || maxCols);
    if (tab.frozenColumnCount === 0 && mergeCols > 1) {
      for (let r = 0; r < hdr1Idx; r++) {
        requests.push({
          mergeCells: {
            range: {
              sheetId,
              startRowIndex: r,
              endRowIndex: r + 1,
              startColumnIndex: 0,
              endColumnIndex: mergeCols,
            },
            mergeType: 'MERGE_ALL',
          },
        });
      }
    }

    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: 1,
          startColumnIndex: 0,
          endColumnIndex: mergeCols,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: rgbColor(21, 90, 156),
            horizontalAlignment: 'LEFT',
            wrapStrategy: 'OVERFLOW_CELL',
            textFormat: {
              fontFamily: 'Arial',
              fontSize: 13,
              bold: true,
              foregroundColor: rgbColor(255, 255, 255),
            },
          },
        },
        fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,wrapStrategy,textFormat)',
      },
    });

    if (hdr1Idx > 1) {
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: 1,
            endRowIndex: hdr1Idx,
            startColumnIndex: 0,
            endColumnIndex: mergeCols,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: rgbColor(234, 244, 255),
              horizontalAlignment: 'LEFT',
              wrapStrategy: 'OVERFLOW_CELL',
              textFormat: {
                fontFamily: 'Arial',
                fontSize: 9,
                italic: true,
                foregroundColor: rgbColor(38, 52, 69),
              },
            },
          },
          fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,wrapStrategy,textFormat)',
        },
      });
    }

    // 4. Upper Matrix Header rows
    if (orientation === 'horizontal_dates' && hdr2Idx > hdr1Idx) {
      const fixedCols = Math.min(Math.max(1, tab.frozenColumnCount), tab.matrixColCount);
      for (let fc = 0; fc < fixedCols; fc++) {
        requests.push({
          mergeCells: {
            range: {
              sheetId,
              startRowIndex: hdr1Idx,
              endRowIndex: hdr2Idx + 1,
              startColumnIndex: fc,
              endColumnIndex: fc + 1,
            },
            mergeType: 'MERGE_ALL',
          },
        });
      }

      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: hdr1Idx,
            endRowIndex: hdr2Idx + 1,
            startColumnIndex: 0,
            endColumnIndex: fixedCols,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: rgbColor(25, 118, 210),
              horizontalAlignment: 'CENTER',
              verticalAlignment: 'MIDDLE',
              textFormat: {
                fontFamily: 'Arial',
                fontSize: 10,
                bold: true,
                foregroundColor: rgbColor(255, 255, 255),
              },
            },
          },
          fields:
            'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,textFormat)',
        },
      });

      if (tab.matrixColCount > fixedCols) {
        requests.push({
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: hdr1Idx,
              endRowIndex: hdr1Idx + 1,
              startColumnIndex: fixedCols,
              endColumnIndex: tab.matrixColCount,
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: rgbColor(25, 118, 210),
                horizontalAlignment: 'CENTER',
                verticalAlignment: 'MIDDLE',
                wrapStrategy: 'CLIP',
                numberFormat: { type: 'TEXT' },
                textFormat: {
                  fontFamily: 'Arial',
                  fontSize: 10,
                  bold: true,
                  foregroundColor: rgbColor(255, 255, 255),
                },
              },
            },
            fields:
              'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy,numberFormat,textFormat)',
          },
        });

        requests.push({
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: hdr2Idx,
              endRowIndex: hdr2Idx + 1,
              startColumnIndex: fixedCols,
              endColumnIndex: tab.matrixColCount,
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: rgbColor(234, 244, 255),
                horizontalAlignment: 'CENTER',
                verticalAlignment: 'MIDDLE',
                wrapStrategy: 'CLIP',
                textFormat: {
                  fontFamily: 'Arial',
                  fontSize: 9,
                  bold: true,
                  foregroundColor: rgbColor(21, 90, 156),
                },
              },
            },
            fields:
              'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy,textFormat)',
          },
        });
      }
    } else {
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: hdr2Idx,
            endRowIndex: hdr2Idx + 1,
            startColumnIndex: 0,
            endColumnIndex: tab.matrixColCount,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: rgbColor(25, 118, 210),
              horizontalAlignment: 'CENTER',
              verticalAlignment: 'MIDDLE',
              textFormat: {
                fontFamily: 'Arial',
                fontSize: 10,
                bold: true,
                foregroundColor: rgbColor(255, 255, 255),
              },
            },
          },
          fields:
            'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,textFormat)',
        },
      });
    }

    // Matrix body alignment & styling
    const bodyStartIdx = tab.headerRowCount;
    const matrixEndRow =
      typeof tab.summaryRowIndex === 'number' ? tab.summaryRowIndex : maxRows;
    if (matrixEndRow > bodyStartIdx) {
      if (orientation === 'horizontal_dates') {
        requests.push({
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: bodyStartIdx,
              endRowIndex: matrixEndRow,
              startColumnIndex: 0,
              endColumnIndex: 1,
            },
            cell: {
              userEnteredFormat: {
                horizontalAlignment: 'CENTER',
                textFormat: {
                  fontFamily: 'Arial',
                  fontSize: 10,
                  foregroundColor: rgbColor(71, 85, 105),
                },
              },
            },
            fields: 'userEnteredFormat(horizontalAlignment,textFormat)',
          },
        });
        if (tab.matrixColCount >= 2) {
          requests.push({
            repeatCell: {
              range: {
                sheetId,
                startRowIndex: bodyStartIdx,
                endRowIndex: matrixEndRow,
                startColumnIndex: 1,
                endColumnIndex: 2,
              },
              cell: {
                userEnteredFormat: {
                  horizontalAlignment: 'LEFT',
                  textFormat: {
                    fontFamily: 'Arial',
                    fontSize: 10,
                    bold: true,
                    foregroundColor: rgbColor(30, 41, 59),
                  },
                },
              },
              fields: 'userEnteredFormat(horizontalAlignment,textFormat)',
            },
          });
        }
        if (tab.matrixColCount >= 3) {
          requests.push({
            repeatCell: {
              range: {
                sheetId,
                startRowIndex: bodyStartIdx,
                endRowIndex: matrixEndRow,
                startColumnIndex: 2,
                endColumnIndex: 3,
              },
              cell: {
                userEnteredFormat: {
                  horizontalAlignment: 'LEFT',
                  textFormat: {
                    fontFamily: 'Arial',
                    fontSize: 9,
                    foregroundColor: rgbColor(71, 85, 105),
                  },
                },
              },
              fields: 'userEnteredFormat(horizontalAlignment,textFormat)',
            },
          });
        }
        if (tab.matrixColCount >= 4) {
          requests.push({
            repeatCell: {
              range: {
                sheetId,
                startRowIndex: bodyStartIdx,
                endRowIndex: matrixEndRow,
                startColumnIndex: 3,
                endColumnIndex: 4,
              },
              cell: {
                userEnteredFormat: {
                  horizontalAlignment: 'CENTER',
                  textFormat: {
                    fontFamily: 'Arial',
                    fontSize: 10,
                    bold: true,
                    foregroundColor: rgbColor(21, 90, 156),
                  },
                },
              },
              fields: 'userEnteredFormat(horizontalAlignment,textFormat)',
            },
          });
        }
        if (tab.matrixColCount > 4) {
          requests.push({
            repeatCell: {
              range: {
                sheetId,
                startRowIndex: bodyStartIdx,
                endRowIndex: matrixEndRow,
                startColumnIndex: 4,
                endColumnIndex: tab.matrixColCount,
              },
              cell: {
                userEnteredFormat: {
                  horizontalAlignment: 'CENTER',
                },
              },
              fields: 'userEnteredFormat(horizontalAlignment)',
            },
          });
        }
        requests.push({
          updateDimensionProperties: {
            range: {
              sheetId,
              dimension: 'ROWS',
              startIndex: bodyStartIdx,
              endIndex: matrixEndRow,
            },
            properties: { pixelSize: 26 },
            fields: 'pixelSize',
          },
        });
      } else {
        requests.push({
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: bodyStartIdx,
              endRowIndex: matrixEndRow,
              startColumnIndex: 0,
              endColumnIndex: 1,
            },
            cell: {
              userEnteredFormat: {
                horizontalAlignment: 'LEFT',
                textFormat: { fontFamily: 'Arial', fontSize: 10, bold: true },
              },
            },
            fields: 'userEnteredFormat(horizontalAlignment,textFormat)',
          },
        });
        requests.push({
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: bodyStartIdx,
              endRowIndex: matrixEndRow,
              startColumnIndex: 1,
              endColumnIndex: tab.matrixColCount,
            },
            cell: {
              userEnteredFormat: {
                horizontalAlignment: 'CENTER',
              },
            },
            fields: 'userEnteredFormat(horizontalAlignment)',
          },
        });
      }
    }

    // 5. Weekend column / row shading across upper matrix
    for (const colIdx of tab.weekendColIndices || []) {
      if (orientation === 'horizontal_dates' && hdr2Idx > hdr1Idx) {
        requests.push({
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: hdr2Idx,
              endRowIndex: hdr2Idx + 1,
              startColumnIndex: colIdx,
              endColumnIndex: colIdx + 1,
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: rgbColor(226, 232, 240),
                textFormat: {
                  fontFamily: 'Arial',
                  fontSize: 9,
                  bold: true,
                  foregroundColor: rgbColor(71, 85, 105),
                },
              },
            },
            fields: 'userEnteredFormat(backgroundColor,textFormat)',
          },
        });
      }
      if (matrixEndRow > bodyStartIdx) {
        requests.push({
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: bodyStartIdx,
              endRowIndex: matrixEndRow,
              startColumnIndex: colIdx,
              endColumnIndex: colIdx + 1,
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: rgbColor(241, 245, 249),
              },
            },
            fields: 'userEnteredFormat(backgroundColor)',
          },
        });
      }
    }

    for (const rowIdx of tab.weekendRowIndices || []) {
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: rowIdx,
            endRowIndex: rowIdx + 1,
            startColumnIndex: 0,
            endColumnIndex: tab.matrixColCount,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: rgbColor(241, 245, 249),
            },
          },
          fields: 'userEnteredFormat(backgroundColor)',
        },
      });
    }

    // 6. Color-highlight active leave cells
    for (const cell of tab.leaveCellCoords || []) {
      const palette = getLeaveSymbolColors(cell.symbol);
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: cell.rowIndex,
            endRowIndex: cell.rowIndex + 1,
            startColumnIndex: cell.colIndex,
            endColumnIndex: cell.colIndex + 1,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: palette.bg,
              horizontalAlignment: 'CENTER',
              textFormat: {
                bold: true,
                foregroundColor: palette.fg,
              },
            },
          },
          fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,textFormat)',
        },
      });
    }

    // 7. Summary row styling
    if (typeof tab.summaryRowIndex === 'number') {
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: tab.summaryRowIndex,
            endRowIndex: tab.summaryRowIndex + 1,
            startColumnIndex: 0,
            endColumnIndex: tab.matrixColCount,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: rgbColor(239, 246, 255),
              horizontalAlignment: 'CENTER',
              textFormat: {
                bold: true,
                foregroundColor: rgbColor(21, 90, 156),
              },
            },
          },
          fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,textFormat)',
        },
      });

      const summaryLabelCol = orientation === 'horizontal_dates' && tab.matrixColCount >= 2 ? 1 : 0;
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: tab.summaryRowIndex,
            endRowIndex: tab.summaryRowIndex + 1,
            startColumnIndex: summaryLabelCol,
            endColumnIndex: summaryLabelCol + 1,
          },
          cell: {
            userEnteredFormat: {
              horizontalAlignment: 'LEFT',
            },
          },
          fields: 'userEnteredFormat(horizontalAlignment)',
        },
      });

      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: 'ROWS',
            startIndex: tab.summaryRowIndex,
            endIndex: tab.summaryRowIndex + 1,
          },
          properties: { pixelSize: 28 },
          fields: 'pixelSize',
        },
      });

      // Grid borders around upper matrix table
      requests.push({
        updateBorders: {
          range: {
            sheetId,
            startRowIndex: hdr1Idx,
            endRowIndex: tab.summaryRowIndex + 1,
            startColumnIndex: 0,
            endColumnIndex: tab.matrixColCount,
          },
          top: { style: 'SOLID', width: 1, color: rgbColor(148, 163, 184) },
          bottom: { style: 'SOLID', width: 1, color: rgbColor(148, 163, 184) },
          left: { style: 'SOLID', width: 1, color: rgbColor(148, 163, 184) },
          right: { style: 'SOLID', width: 1, color: rgbColor(148, 163, 184) },
          innerHorizontal: { style: 'SOLID', width: 1, color: rgbColor(223, 231, 240) },
          innerVertical: { style: 'SOLID', width: 1, color: rgbColor(223, 231, 240) },
        },
      });
    }

    // 8. Lower detail table section (same sheet)
    if (
      typeof tab.detailTitleRowIndex === 'number' &&
      typeof tab.detailHeaderRowIndex === 'number' &&
      typeof tab.detailColCount === 'number'
    ) {
      const detailCols = tab.detailColCount;
      if (tab.frozenColumnCount === 0 && detailCols > 1) {
        requests.push({
          mergeCells: {
            range: {
              sheetId,
              startRowIndex: tab.detailTitleRowIndex,
              endRowIndex: tab.detailTitleRowIndex + 1,
              startColumnIndex: 0,
              endColumnIndex: detailCols,
            },
            mergeType: 'MERGE_ALL',
          },
        });
      }

      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: tab.detailTitleRowIndex,
            endRowIndex: tab.detailTitleRowIndex + 1,
            startColumnIndex: 0,
            endColumnIndex: detailCols,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: rgbColor(234, 244, 255),
              horizontalAlignment: 'LEFT',
              wrapStrategy: 'OVERFLOW_CELL',
              textFormat: {
                fontFamily: 'Arial',
                fontSize: 11,
                bold: true,
                foregroundColor: rgbColor(21, 90, 156),
              },
            },
          },
          fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,wrapStrategy,textFormat)',
        },
      });

      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: tab.detailHeaderRowIndex,
            endRowIndex: tab.detailHeaderRowIndex + 1,
            startColumnIndex: 0,
            endColumnIndex: detailCols,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: rgbColor(38, 52, 69),
              horizontalAlignment: 'CENTER',
              textFormat: {
                fontFamily: 'Arial',
                fontSize: 10,
                bold: true,
                foregroundColor: rgbColor(255, 255, 255),
              },
            },
          },
          fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,textFormat)',
        },
      });

      requests.push({
        updateBorders: {
          range: {
            sheetId,
            startRowIndex: tab.detailHeaderRowIndex,
            endRowIndex: maxRows,
            startColumnIndex: 0,
            endColumnIndex: detailCols,
          },
          top: { style: 'SOLID', width: 1, color: rgbColor(148, 163, 184) },
          bottom: { style: 'SOLID', width: 1, color: rgbColor(148, 163, 184) },
          left: { style: 'SOLID', width: 1, color: rgbColor(148, 163, 184) },
          right: { style: 'SOLID', width: 1, color: rgbColor(148, 163, 184) },
          innerHorizontal: { style: 'SOLID', width: 1, color: rgbColor(223, 231, 240) },
          innerVertical: { style: 'SOLID', width: 1, color: rgbColor(223, 231, 240) },
        },
      });

      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: 'ROWS',
            startIndex: tab.detailHeaderRowIndex,
            endIndex: tab.detailHeaderRowIndex + 1,
          },
          properties: { pixelSize: 32 },
          fields: 'pixelSize',
        },
      });
    }

    // 9. Explicit column widths
    for (const cw of tab.colWidths || []) {
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: 'COLUMNS',
            startIndex: cw.colIndex,
            endIndex: cw.colIndex + 1,
          },
          properties: { pixelSize: cw.pixelSize },
          fields: 'pixelSize',
        },
      });
    }

    // 10. Row heights for readable headers
    requests.push({
      updateDimensionProperties: {
        range: {
          sheetId,
          dimension: 'ROWS',
          startIndex: 0,
          endIndex: 1,
        },
        properties: { pixelSize: 34 },
        fields: 'pixelSize',
      },
    });
    if (orientation === 'horizontal_dates' && hdr2Idx > hdr1Idx) {
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: 'ROWS',
            startIndex: hdr1Idx,
            endIndex: hdr1Idx + 1,
          },
          properties: { pixelSize: 28 },
          fields: 'pixelSize',
        },
      });
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: 'ROWS',
            startIndex: hdr2Idx,
            endIndex: hdr2Idx + 1,
          },
          properties: { pixelSize: 24 },
          fields: 'pixelSize',
        },
      });
    } else {
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId,
            dimension: 'ROWS',
            startIndex: hdr2Idx,
            endIndex: hdr2Idx + 1,
          },
          properties: { pixelSize: 34 },
          fields: 'pixelSize',
        },
      });
    }

    // 11. Re-apply frozen header rows & left employee columns at the end
    requests.push({
      updateSheetProperties: {
        properties: {
          sheetId,
          gridProperties: {
            frozenRowCount: tab.headerRowCount,
            frozenColumnCount: tab.frozenColumnCount,
          },
        },
        fields: 'gridProperties.frozenRowCount,gridProperties.frozenColumnCount',
      },
    });

    return requests;
  }

  /**
   * Full overwrite sync of the "Lịch đăng ký nghỉ" sheet tab inside
   * "Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm {year}" (e.g., 2026):
   * 1. Finds existing "Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm {year}" (or creates & shares it)
   * 2. Finds or adds the "Lịch đăng ký nghỉ" tab inside that workbook (leaving other report tabs untouched)
   * 3. Clears old schedule rows on "Lịch đăng ký nghỉ" and writes newly updated approved schedule
   * 4. Ensures public share link pointing directly to #gid={leaveSheetId} and saves in AppSettings
   */
  public async syncLeaveScheduleToGoogleSheet(params: {
    year: number;
    month: number;
    leaveRequests: LeaveRequest[];
    attendanceLeaveRequests?: AttendanceLeaveRequest[];
    profiles: StaffProfile[];
  }): Promise<LeaveGoogleSheetSyncResult> {
    if (this.activeSyncPromise) {
      await this.activeSyncPromise.catch(() => null);
    }

    const runPromise = this.executeLeaveScheduleSync(params);
    this.activeSyncPromise = runPromise;
    this.notifyAutoSyncListeners();

    try {
      const result = await runPromise;
      this.lastAutoSyncAtIso = result.syncedAtIso;
      this.lastAutoSyncError = undefined;
      if (
        this.schedulerStartedCount > 0 &&
        (storageService.getSettings().autoSyncLeaveToGoogleSheet ||
          this.appsScriptConfig.autoSyncEnabled)
      ) {
        this.scheduleNextAutoSyncCycle(true);
      }
      return result;
    } finally {
      if (this.activeSyncPromise === runPromise) {
        this.activeSyncPromise = null;
      }
      this.notifyAutoSyncListeners();
    }
  }

  private async executeLeaveScheduleSync(params: {
    year: number;
    month: number;
    leaveRequests: LeaveRequest[];
    attendanceLeaveRequests?: AttendanceLeaveRequest[];
    profiles: StaffProfile[];
  }): Promise<LeaveGoogleSheetSyncResult> {
    if (postgresSyncService.isActiveBackend() && storageService.isAuthenticated()) {
      await postgresSyncService.flushPendingSync().catch(() => {});
    }

    if (!this.configLoadedOnce) {
      await this.fetchAppsScriptConfig().catch(() => null);
    }

    const settings = storageService.getSettings();
    const workbook = buildLeaveScheduleWorkbookData({
      year: params.year,
      month: params.month,
      leaveRequests: params.leaveRequests,
      attendanceLeaveRequests: params.attendanceLeaveRequests,
      profiles: params.profiles,
    });

    const reportCfg = getReportSheetConfigForYear(settings, params.year);
    const configuredReportSpreadsheetId =
      reportCfg.sheetId && reportCfg.sheetId !== SAMPLE_DEMO_SHEET_ID
        ? reportCfg.sheetId
        : settings.reportGoogleSheetId && settings.reportGoogleSheetId !== SAMPLE_DEMO_SHEET_ID
          ? settings.reportGoogleSheetId
          : '';

    const preferredSpreadsheetId = (
      settings.leaveScheduleGoogleSheetId &&
      settings.leaveScheduleGoogleSheetId !== SAMPLE_DEMO_SHEET_ID
        ? settings.leaveScheduleGoogleSheetId
        : configuredReportSpreadsheetId || DEFAULT_SHARED_REPORT_SPREADSHEET_ID
    ).trim();

    // Branch 1: No-Google-Login mode via configured Google Apps Script Web App URL
    if (this.appsScriptConfig.hasAppsScriptUrl) {
      const mainTab = workbook.tabs[0];
      const res = await fetch('/api/leave-sheet/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...postgresSyncService.getAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({
          year: params.year,
          spreadsheetId: preferredSpreadsheetId || DEFAULT_SHARED_REPORT_SPREADSHEET_ID,
          ...mainTab,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(
          json?.error || `Không thể cập nhật Google Sheet qua Apps Script (HTTP ${res.status}).`
        );
      }
      const data = json.data as {
        spreadsheetId: string;
        workbookTitle: string;
        spreadsheetUrl: string;
        leaveSheetGid?: number;
        createdSheetTab: boolean;
        syncedAtIso: string;
        settingsEntity?: ServerEntityChangeItem;
      };
      const syncedAtIso = data.syncedAtIso || new Date().toISOString();
      const syncedMs = Date.parse(syncedAtIso) || Date.now();
      const intervalMins = normalizeAutoSyncIntervalMinutes(
        this.appsScriptConfig.autoSyncIntervalMinutes ?? settings.autoSyncLeaveIntervalMinutes
      );
      const isEnabled =
        typeof this.appsScriptConfig.autoSyncEnabled === 'boolean'
          ? this.appsScriptConfig.autoSyncEnabled
          : Boolean(settings.autoSyncLeaveToGoogleSheet);
      this.appsScriptConfig = {
        ...this.appsScriptConfig,
        lastSyncedAt: syncedAtIso,
        lastSyncUrl: data.spreadsheetUrl,
        lastAutoSyncError: undefined,
        nextSyncAtMs: isEnabled ? syncedMs + intervalMins * 60 * 1000 : null,
      };
      this.notifyConfigListeners();
      if (postgresSyncService.isActiveBackend() && storageService.isAuthenticated()) {
        if (data.settingsEntity) {
          postgresSyncService.applyExternalServerEntityChange(data.settingsEntity);
        }
      } else {
        this.persistLeaveSyncSettings(
          data.spreadsheetId,
          data.spreadsheetUrl,
          syncedAtIso,
          params.year
        );
      }
      return {
        spreadsheetId: data.spreadsheetId,
        spreadsheetUrl: data.spreadsheetUrl,
        workbookTitle: data.workbookTitle,
        leaveSheetGid: data.leaveSheetGid,
        createdNew: false,
        createdSheetTab: Boolean(data.createdSheetTab),
        sharedPublicly: true,
        syncedStaffCount: workbook.syncedStaffCount,
        syncedApprovedRequestsCount: workbook.syncedApprovedRequestsCount,
        syncedAtIso,
        year: params.year,
        month: params.month,
        syncMethod: 'apps_script',
      };
    }

    // Branch 2: Direct Google Sheets + Drive API with user OAuth sign-in
    const { spreadsheetId, workbookTitle, createdNew } =
      await this.findOrCreateLeaveSpreadsheet({
        year: params.year,
        configuredReportSpreadsheetId,
        configuredLeaveSpreadsheetId: settings.leaveScheduleGoogleSheetId,
        configuredFolderId: settings.googleDriveFolderId,
      });

    // Fetch existing tabs in the workbook without disturbing monthly report tabs
    const metaRes = await googleDriveService.googleApiFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}?fields=spreadsheetId,spreadsheetUrl,properties(title),sheets(properties(sheetId,title,index,gridProperties))`
    );
    if (!metaRes.ok) {
      const errDetail = await parseGoogleErrorText(metaRes);
      if (metaRes.status === 403 && errDetail.includes('quyền')) {
        googleDriveService.invalidateAccessToken();
      }
      throw new Error(`Không thể đọc cấu trúc file "${workbookTitle}": ${errDetail}`);
    }
    const meta = (await metaRes.json()) as SpreadsheetMetaResponse;
    const resolvedTitle = meta.properties?.title || workbookTitle;

    const existingSheetsByTitle = new Map<string, SpreadsheetSheetMeta['properties']>();
    for (const s of meta.sheets || []) {
      if (s.properties?.title) {
        existingSheetsByTitle.set(s.properties.title, s.properties);
      }
    }

    const mainTab = workbook.tabs[0];
    const existingLeaveTab = existingSheetsByTitle.get(mainTab.tabTitle);
    const createdSheetTab = !existingLeaveTab;

    const prepRequests: unknown[] = [];
    if (!existingLeaveTab) {
      prepRequests.push({
        addSheet: {
          properties: {
            title: mainTab.tabTitle,
            gridProperties: {
              rowCount: Math.max(mainTab.totalRows + 60, 250),
              columnCount: Math.max(mainTab.totalCols + 15, 30),
            },
          },
        },
      });
    } else {
      const curRows = existingLeaveTab.gridProperties?.rowCount || 0;
      const curCols = existingLeaveTab.gridProperties?.columnCount || 0;
      const neededRows = Math.max(mainTab.totalRows + 60, curRows);
      const neededCols = Math.max(mainTab.totalCols + 15, curCols);
      if (neededRows > curRows || neededCols > curCols) {
        prepRequests.push({
          updateSheetProperties: {
            properties: {
              sheetId: existingLeaveTab.sheetId,
              gridProperties: {
                rowCount: neededRows,
                columnCount: neededCols,
              },
            },
            fields: 'gridProperties.rowCount,gridProperties.columnCount',
          },
        });
      }
    }

    if (prepRequests.length > 0) {
      const prepRes = await googleDriveService.googleApiFetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          spreadsheetId
        )}:batchUpdate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requests: prepRequests }),
        }
      );
      if (!prepRes.ok) {
        const errDetail = await parseGoogleErrorText(prepRes);
        throw new Error(`Không thể tạo/mở rộng sheet "${mainTab.tabTitle}": ${errDetail}`);
      }
    }

    // Re-fetch exact sheetId & gridProperties for "Lịch đăng ký nghỉ"
    const refreshedMetaRes = await googleDriveService.googleApiFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}?fields=sheets(properties(sheetId,title,gridProperties))`
    );
    const refreshedMeta = refreshedMetaRes.ok
      ? ((await refreshedMetaRes.json()) as SpreadsheetMetaResponse)
      : meta;
    const leaveSheetProps = (refreshedMeta.sheets || []).find(
      (s) => s.properties?.title === mainTab.tabTitle
    )?.properties;
    const leaveSheetGid = leaveSheetProps?.sheetId;
    const gridRowCount = leaveSheetProps?.gridProperties?.rowCount || Math.max(mainTab.totalRows + 60, 250);
    const gridColCount = leaveSheetProps?.gridProperties?.columnCount || Math.max(mainTab.totalCols + 15, 30);

    const safeTabTitle = mainTab.tabTitle.replace(/'/g, "''");

    // 1. Clear ONLY old values inside "Lịch đăng ký nghỉ" (never touches report monthly tabs)
    const clearRes = await googleDriveService.googleApiFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values:batchClear`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ranges: [`'${safeTabTitle}'`] }),
      }
    );
    if (!clearRes.ok) {
      const errDetail = await parseGoogleErrorText(clearRes);
      throw new Error(`Không thể xóa lịch cũ trên sheet "${mainTab.tabTitle}": ${errDetail}`);
    }

    // 2. Write newly updated leave schedule values into "Lịch đăng ký nghỉ"
    const writeRes = await googleDriveService.googleApiFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values:batchUpdate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          valueInputOption: 'RAW',
          data: [
            {
              range: `'${safeTabTitle}'!A1`,
              majorDimension: 'ROWS',
              values: mainTab.values,
            },
          ],
        }),
      }
    );
    if (!writeRes.ok) {
      const errDetail = await parseGoogleErrorText(writeRes);
      throw new Error(`Không thể ghi lịch nghỉ mới lên sheet "${mainTab.tabTitle}": ${errDetail}`);
    }

    // 3. Apply clean formatting, frozen headers, borders, and column widths on "Lịch đăng ký nghỉ"
    if (typeof leaveSheetGid === 'number') {
      const formatRequests = this.buildTabFormatRequests(
        leaveSheetGid,
        mainTab,
        gridRowCount,
        gridColCount
      );
      if (formatRequests.length > 0) {
        const fmtRes = await googleDriveService.googleApiFetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
            spreadsheetId
          )}:batchUpdate`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ requests: formatRequests }),
          }
        );
        if (!fmtRes.ok) {
          console.warn('[GoogleLeaveSheetService] Format warning:', await parseGoogleErrorText(fmtRes));
        }
      }
    }

    // 4. Ensure public share link pointing directly to the "Lịch đăng ký nghỉ" tab (#gid=...)
    const shareRes = await this.ensurePublicSharePermission(spreadsheetId, leaveSheetGid);
    const syncedAtIso = new Date().toISOString();

    // 5. Persist target spreadsheet ID, direct tab link, and last sync time in AppSettings
    if (postgresSyncService.isActiveBackend() && storageService.isAuthenticated()) {
      await postgresSyncService.pollChanges(true).catch(() => {});
    }
    this.persistLeaveSyncSettings(
      spreadsheetId,
      shareRes.spreadsheetUrl,
      syncedAtIso,
      params.year
    );

    return {
      spreadsheetId,
      spreadsheetUrl: shareRes.spreadsheetUrl,
      workbookTitle: resolvedTitle,
      leaveSheetGid,
      createdNew,
      createdSheetTab,
      sharedPublicly: shareRes.sharedPublicly,
      shareWarning: shareRes.shareWarning,
      syncedStaffCount: workbook.syncedStaffCount,
      syncedApprovedRequestsCount: workbook.syncedApprovedRequestsCount,
      syncedAtIso,
      year: params.year,
      month: params.month,
      syncMethod: 'oauth',
    };
  }
}

export const googleLeaveSheetService = new GoogleLeaveSheetService();
