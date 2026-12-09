import type {
  WeeklyRosterConfigState,
  WeeklyRosterOverrideEntry,
  WeeklyRosterParsedSheet,
  WeeklyRosterSubmitPayload,
} from '../types/weeklyRoster';
import {
  applyOverridesToParsedSheet,
  buildWeeklyRosterGvizUrl,
  formatWeeklyRosterSheetName,
  normalizeRosterNameKey,
  normalizeRosterShiftCode,
  parseGvizResponseText,
} from '../utils/weeklyRosterEngine';
import { postgresSyncService } from './postgresSyncService';
import { storageService } from './storageService';

const LOCAL_APPS_SCRIPT_URL_KEY = 'cls_weekly_roster_apps_script_url_v1';
const LOCAL_OVERRIDES_KEY = 'cls_weekly_roster_overrides_v1';

export interface WeeklyRosterFetchResult {
  sheet: WeeklyRosterParsedSheet;
  hasAppsScriptUrl: boolean;
  sourceMode: 'backend' | 'direct_gviz';
}

export interface WeeklyRosterSubmitResult {
  syncedToGoogleSheet: boolean;
  mode: 'google_sheet_synced' | 'local_saved';
  override: WeeklyRosterOverrideEntry;
}

export interface WeeklyRosterBatchSubmitResult {
  syncedToGoogleSheet: boolean;
  mode: 'google_sheet_synced' | 'local_saved';
  totalEmployees: number;
  overrides: WeeklyRosterOverrideEntry[];
}

function readLocalOverrides(): WeeklyRosterOverrideEntry[] {
  try {
    const raw = localStorage.getItem(LOCAL_OVERRIDES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalOverrides(items: WeeklyRosterOverrideEntry[]): void {
  try {
    localStorage.setItem(LOCAL_OVERRIDES_KEY, JSON.stringify(items));
  } catch {
    // ignore storage quota errors
  }
}

function upsertLocalOverride(entry: WeeklyRosterOverrideEntry): void {
  upsertLocalOverridesBatch([entry]);
}

function makeLocalOverrideKey(item: {
  sheetName: string;
  employeeName: string;
  department?: string;
}): string {
  const deptNorm = normalizeRosterNameKey(item.department);
  return deptNorm
    ? `${item.sheetName.trim()}::${deptNorm}::${normalizeRosterNameKey(item.employeeName)}`
    : `${item.sheetName.trim()}::${normalizeRosterNameKey(item.employeeName)}`;
}

function upsertLocalOverridesBatch(entries: WeeklyRosterOverrideEntry[]): void {
  if (entries.length === 0) return;
  const existing = readLocalOverrides();
  const byKey = new Map<string, WeeklyRosterOverrideEntry>();
  for (const item of existing) {
    byKey.set(makeLocalOverrideKey(item), item);
  }
  for (const entry of entries) {
    byKey.set(makeLocalOverrideKey(entry), entry);
  }
  writeLocalOverrides(Array.from(byKey.values()));
}

function buildHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...postgresSyncService.getAuthHeaders(extra),
  };
}

export const weeklyRosterService = {
  getLocalOverrides(): WeeklyRosterOverrideEntry[] {
    return readLocalOverrides();
  },

  async fetchSheet(params: {
    year: number;
    month: number;
    sheetName?: string;
  }): Promise<WeeklyRosterFetchResult> {
    const sheetName =
      params.sheetName?.trim() || formatWeeklyRosterSheetName(params.year, params.month);

    try {
      const url = `/api/weekly-roster/sheet?sheetName=${encodeURIComponent(
        sheetName
      )}&year=${params.year}&month=${params.month}`;
      const res = await fetch(url, {
        method: 'GET',
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include',
      });

      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && json?.data?.sheet) {
        const sheet = json.data.sheet as WeeklyRosterParsedSheet;
        const localOnlyPending = readLocalOverrides().filter(
          (ov) => ov.sheetName === sheetName && !ov.syncedToGoogleSheet
        );
        const merged =
          localOnlyPending.length > 0
            ? applyOverridesToParsedSheet(sheet, localOnlyPending)
            : sheet;

        return {
          sheet: merged,
          hasAppsScriptUrl: Boolean(json.data.hasAppsScriptUrl),
          sourceMode: 'backend',
        };
      }

      if (res.status === 404 || res.status === 400 || res.status === 401 || res.status === 403 || res.status === 502) {
        throw new Error(json?.error || `Không thể tải sheet "${sheetName}" (${res.status}).`);
      }
    } catch (err) {
      const msg = (err as Error)?.message || '';
      if (
        msg.includes('Không tìm thấy sheet') ||
        msg.includes('Không thể tải sheet') ||
        msg.includes('Phiên đăng nhập') ||
        msg.includes('Google Sheet phản hồi')
      ) {
        throw err;
      }
      // Fallback to direct public gviz fetch when API proxy is unavailable
    }

    const gvizUrl = buildWeeklyRosterGvizUrl(sheetName);
    const directRes = await fetch(gvizUrl, { method: 'GET' });
    if (!directRes.ok) {
      throw new Error(`Không thể kết nối Google Sheet (HTTP ${directRes.status}).`);
    }
    const rawText = await directRes.text();
    const parsed = parseGvizResponseText({
      rawText,
      sheetName,
      year: params.year,
      month: params.month,
    });
    const localOverrides = readLocalOverrides().filter((ov) => ov.sheetName === sheetName);
    return {
      sheet: applyOverridesToParsedSheet(parsed, localOverrides),
      hasAppsScriptUrl: Boolean(localStorage.getItem(LOCAL_APPS_SCRIPT_URL_KEY)),
      sourceMode: 'direct_gviz',
    };
  },

  async fetchConfig(): Promise<WeeklyRosterConfigState> {
    try {
      const res = await fetch('/api/weekly-roster/config', {
        method: 'GET',
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include',
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && json?.data) {
        return json.data as WeeklyRosterConfigState;
      }
    } catch {
      // fall through to local config fallback
    }
    const localUrl = localStorage.getItem(LOCAL_APPS_SCRIPT_URL_KEY) || '';
    const currentUser = storageService.getCurrentUser();
    const canEdit = currentUser.role === 'Admin' || currentUser.role === 'Manager';
    return {
      hasAppsScriptUrl: Boolean(localUrl),
      appsScriptUrl: canEdit ? localUrl : '',
      canEditConfig: canEdit,
    };
  },

  async saveAppsScriptUrl(appsScriptUrl: string): Promise<WeeklyRosterConfigState> {
    const trimmed = appsScriptUrl.trim();
    const res = await fetch('/api/weekly-roster/config', {
      method: 'PUT',
      headers: buildHeaders(),
      credentials: 'include',
      body: JSON.stringify({ appsScriptUrl: trimmed }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || `Không thể lưu cấu hình Apps Script (${res.status}).`);
    }
    if (trimmed) {
      localStorage.setItem(LOCAL_APPS_SCRIPT_URL_KEY, trimmed);
    } else {
      localStorage.removeItem(LOCAL_APPS_SCRIPT_URL_KEY);
    }
    return json.data as WeeklyRosterConfigState;
  },

  async submitRegistration(
    payload: WeeklyRosterSubmitPayload
  ): Promise<WeeklyRosterSubmitResult> {
    const res = await fetch('/api/weekly-roster/submit', {
      method: 'POST',
      headers: buildHeaders(),
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || `Không thể gửi đăng ký lịch tuần (${res.status}).`);
    }

    const result = json.data as WeeklyRosterSubmitResult;
    const nextDays: Record<string, string> = {};
    for (const u of payload.updates) {
      const k = String(Number.parseInt(u.day, 10)).padStart(2, '0');
      nextDays[k] = normalizeRosterShiftCode(u.code);
    }

    // Mirror locally so offline/same-browser refreshes remain consistent
    const currentUser = storageService.getCurrentUser();
    upsertLocalOverride(
      result.override || {
        sheetName: payload.sheetName,
        employeeName: payload.employeeName,
        ...(payload.department ? { department: payload.department } : {}),
        days: nextDays,
        note: payload.note,
        updatedAtMs: Date.now(),
        updatedById: currentUser.id,
        updatedByName: currentUser.name,
        syncedToGoogleSheet: result.syncedToGoogleSheet,
      }
    );

    return result;
  },

  async submitBatchRegistrations(
    items: WeeklyRosterSubmitPayload[]
  ): Promise<WeeklyRosterBatchSubmitResult> {
    if (items.length === 0) {
      return {
        syncedToGoogleSheet: false,
        mode: 'local_saved',
        totalEmployees: 0,
        overrides: [],
      };
    }

    const res = await fetch('/api/weekly-roster/submit-batch', {
      method: 'POST',
      headers: buildHeaders(),
      credentials: 'include',
      body: JSON.stringify({ items }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || `Không thể lưu hàng loạt lịch làm việc (${res.status}).`);
    }

    const result = json.data as WeeklyRosterBatchSubmitResult;
    if (Array.isArray(result.overrides) && result.overrides.length > 0) {
      upsertLocalOverridesBatch(result.overrides);
    }
    return result;
  },

  async resetSheetOverrides(
    sheetName: string
  ): Promise<{ sheetName: string; removedCount: number }> {
    const targetSheet = sheetName.trim();
    const existingLocal = readLocalOverrides();
    const remainingLocal = existingLocal.filter((ov) => ov.sheetName.trim() !== targetSheet);
    const localRemovedCount = existingLocal.length - remainingLocal.length;
    writeLocalOverrides(remainingLocal);

    const res = await fetch('/api/weekly-roster/reset', {
      method: 'POST',
      headers: buildHeaders(),
      credentials: 'include',
      body: JSON.stringify({ sheetName: targetSheet }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || `Không thể khôi phục dữ liệu gốc (${res.status}).`);
    }
    return {
      sheetName: targetSheet,
      removedCount: Math.max(Number(json?.data?.removedCount) || 0, localRemovedCount),
    };
  },

  async syncDepartmentToGoogle(params: {
    sheetName: string;
    scope: 'week' | 'month';
    department: string;
    items: WeeklyRosterSubmitPayload[];
  }): Promise<{
    syncedToGoogleSheet: boolean;
    scope: 'week' | 'month';
    department: string;
    sheetName: string;
    totalEmployees: number;
    totalCellsUpdated: number;
    overrides: WeeklyRosterOverrideEntry[];
  }> {
    const res = await fetch('/api/weekly-roster/sync-google', {
      method: 'POST',
      headers: buildHeaders(),
      credentials: 'include',
      body: JSON.stringify(params),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      const err = new Error(
        json?.error || `Không thể đồng bộ lịch lên Google Sheet (${res.status}).`
      ) as Error & { code?: string };
      if (json?.code) {
        err.code = String(json.code);
      }
      throw err;
    }

    const result = json.data as {
      syncedToGoogleSheet: boolean;
      scope: 'week' | 'month';
      department: string;
      sheetName: string;
      totalEmployees: number;
      totalCellsUpdated: number;
      overrides: WeeklyRosterOverrideEntry[];
    };

    if (Array.isArray(result.overrides) && result.overrides.length > 0) {
      upsertLocalOverridesBatch(result.overrides);
    }
    return result;
  },
};
