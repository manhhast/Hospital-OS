import fs from "fs";
import os from "os";
import path from "path";
import type { Express, Request, Response } from "express";
import type { Pool } from "pg";
import { markFallbackWrite } from "./dbSyncSignal";
import type { AppSettings, LeaveRequest, StaffProfile } from "../src/types/hospital";
import {
  buildLeaveScheduleWorkbookData,
  DEFAULT_SHARED_REPORT_SPREADSHEET_ID,
  DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
  LEAVE_SHEET_TAB_MAIN,
  normalizeUnifiedLeaveRequests,
} from "../src/utils/leaveGoogleSheetFormatter";
import { listAttendanceLeaveRequestsForServer } from "./attendanceStore";
import {
  getSharedPgPool,
  isActiveDbQuotaBlocked,
  loadCloudBucketsForServer,
  onActivePoolSwitched,
  loadSettingsBucketWithMetaForServer,
  requireAppAuth,
  resolvePgRequestActor,
  sanitizePublicServerError,
  updateLeaveSheetStateInSettingsDb,
} from "./postgresSync";
import { validateAppsScriptUrl } from "./weeklyRosterStore";

const SAMPLE_DEMO_SHEET_ID = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
const LEAVE_SHEET_AUTOSYNC_ADVISORY_LOCK_ID = 918273645;
const LEAVE_SHEET_AUTOSYNC_TICK_MS = 60 * 1000;
const LEAVE_SHEET_CONFIG_CACHE_TTL_MS = 10 * 60 * 1000;
const LEAVE_SHEET_RETRY_BACKOFF_CAP_MS = 60 * 1000;
const VN_TIMEZONE = "Asia/Ho_Chi_Minh";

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

export interface LeaveSheetStoreData {
  appsScriptUrl: string;
  lastSyncedAt?: string;
  lastSyncUrl?: string;
  updatedAtMs: number;
  updatedById?: string;
  updatedByName?: string;
  autoSyncEnabled?: boolean | null;
  autoSyncIntervalMinutes?: number | null;
  autoSyncUpdatedAtMs: number;
  lastAutoSyncError?: string;
  lastAutoSyncAttemptMs: number;
}

export interface ComputedLeaveAutoSyncSchedule {
  enabled: boolean;
  intervalMinutes: number;
  hasAppsScriptUrl: boolean;
  serverAutoSyncActive: boolean;
  lastSyncedAt?: string;
  lastSyncedMs: number;
  dueNow: boolean;
  nextSyncAtMs: number | null;
}

const FILE_STORE_PATH = path.join(os.tmpdir(), "cls-leave-sheet-config.json");
const ALLOWED_APPS_SCRIPT_HOSTS = new Set([
  "script.google.com",
  "script.googleusercontent.com",
]);

let fileStoreCache: LeaveSheetStoreData | null = null;
let pgStoreCache: { data: LeaveSheetStoreData; fetchedAtMs: number } | null = null;
let fileStoreQueue: Promise<unknown> = Promise.resolve();
let pgSchemaReady: Promise<void> | null = null;
onActivePoolSwitched(() => {
  pgSchemaReady = null;
  pgStoreCache = null;
});
let autoSyncIntervalTimer: NodeJS.Timeout | null = null;
let autoSyncStartupTimer: NodeJS.Timeout | null = null;
let isAutoSyncTickRunning = false;

export function normalizeServerAutoSyncIntervalMinutes(raw?: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    return 5;
  }
  return Math.min(1440, Math.max(1, Math.round(num)));
}

function getVNYearMonth(nowDate: Date = new Date()): { year: number; month: number } {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: VN_TIMEZONE,
      year: "numeric",
      month: "2-digit",
    }).formatToParts(nowDate);
    const y = Number(parts.find((p) => p.type === "year")?.value);
    const m = Number(parts.find((p) => p.type === "month")?.value);
    if (Number.isInteger(y) && Number.isInteger(m)) {
      return { year: y, month: m };
    }
  } catch {
    // fallback below
  }
  return { year: nowDate.getFullYear(), month: nowDate.getMonth() + 1 };
}

export function computeLeaveSheetAutoSyncSchedule(params: {
  store: Pick<
    LeaveSheetStoreData,
    | "appsScriptUrl"
    | "lastSyncedAt"
    | "autoSyncEnabled"
    | "autoSyncIntervalMinutes"
    | "autoSyncUpdatedAtMs"
    | "lastAutoSyncAttemptMs"
  >;
  settings?: Partial<AppSettings> | null;
  settingsUpdatedAtMs?: number;
  nowMs?: number;
}): ComputedLeaveAutoSyncSchedule {
  const nowMs = params.nowMs ?? Date.now();
  const store = params.store;
  const settings = params.settings || {};
  const settingsUpdatedAtMs = Number(params.settingsUpdatedAtMs) || 0;
  const storeAutoSyncUpdatedAtMs = Number(store.autoSyncUpdatedAtMs) || 0;

  const preferSettings =
    settingsUpdatedAtMs > storeAutoSyncUpdatedAtMs &&
    typeof settings.autoSyncLeaveToGoogleSheet === "boolean";

  let enabled: boolean;
  if (preferSettings) {
    enabled = Boolean(settings.autoSyncLeaveToGoogleSheet);
  } else if (typeof store.autoSyncEnabled === "boolean") {
    enabled = store.autoSyncEnabled;
  } else {
    enabled = Boolean(settings.autoSyncLeaveToGoogleSheet);
  }

  let intervalMinutes: number;
  if (
    settingsUpdatedAtMs > storeAutoSyncUpdatedAtMs &&
    settings.autoSyncLeaveIntervalMinutes !== undefined
  ) {
    intervalMinutes = normalizeServerAutoSyncIntervalMinutes(settings.autoSyncLeaveIntervalMinutes);
  } else if (typeof store.autoSyncIntervalMinutes === "number" && store.autoSyncIntervalMinutes > 0) {
    intervalMinutes = normalizeServerAutoSyncIntervalMinutes(store.autoSyncIntervalMinutes);
  } else {
    intervalMinutes = normalizeServerAutoSyncIntervalMinutes(settings.autoSyncLeaveIntervalMinutes);
  }

  const storeSyncMs = store.lastSyncedAt ? Date.parse(store.lastSyncedAt) : NaN;
  const settingsSyncMs = settings.leaveScheduleLastSyncedAt
    ? Date.parse(String(settings.leaveScheduleLastSyncedAt))
    : NaN;

  let lastSyncedMs = 0;
  let lastSyncedAt: string | undefined = undefined;
  if (Number.isFinite(storeSyncMs) && storeSyncMs > 0) {
    lastSyncedMs = storeSyncMs;
    lastSyncedAt = store.lastSyncedAt;
  }
  if (Number.isFinite(settingsSyncMs) && settingsSyncMs > lastSyncedMs) {
    lastSyncedMs = settingsSyncMs;
    lastSyncedAt = String(settings.leaveScheduleLastSyncedAt);
  }

  const hasAppsScriptUrl = Boolean(String(store.appsScriptUrl || "").trim());
  const serverAutoSyncActive = enabled && hasAppsScriptUrl;

  if (!serverAutoSyncActive) {
    return {
      enabled,
      intervalMinutes,
      hasAppsScriptUrl,
      serverAutoSyncActive: false,
      lastSyncedAt,
      lastSyncedMs,
      dueNow: false,
      nextSyncAtMs: null,
    };
  }

  const intervalMs = intervalMinutes * 60 * 1000;
  const retryBackoffMs = Math.min(intervalMs, LEAVE_SHEET_RETRY_BACKOFF_CAP_MS);
  const lastAttemptMs = Number(store.lastAutoSyncAttemptMs) || 0;

  if (lastSyncedMs <= 0) {
    if (lastAttemptMs > 0 && lastAttemptMs + retryBackoffMs > nowMs) {
      return {
        enabled,
        intervalMinutes,
        hasAppsScriptUrl,
        serverAutoSyncActive: true,
        lastSyncedAt,
        lastSyncedMs: 0,
        dueNow: false,
        nextSyncAtMs: lastAttemptMs + retryBackoffMs,
      };
    }
    return {
      enabled,
      intervalMinutes,
      hasAppsScriptUrl,
      serverAutoSyncActive: true,
      lastSyncedAt,
      lastSyncedMs: 0,
      dueNow: true,
      nextSyncAtMs: nowMs,
    };
  }

  const scheduledAtMs = lastSyncedMs + intervalMs;
  if (nowMs < scheduledAtMs) {
    return {
      enabled,
      intervalMinutes,
      hasAppsScriptUrl,
      serverAutoSyncActive: true,
      lastSyncedAt,
      lastSyncedMs,
      dueNow: false,
      nextSyncAtMs: scheduledAtMs,
    };
  }

  if (lastAttemptMs > lastSyncedMs && lastAttemptMs + retryBackoffMs > nowMs) {
    return {
      enabled,
      intervalMinutes,
      hasAppsScriptUrl,
      serverAutoSyncActive: true,
      lastSyncedAt,
      lastSyncedMs,
      dueNow: false,
      nextSyncAtMs: lastAttemptMs + retryBackoffMs,
    };
  }

  return {
    enabled,
    intervalMinutes,
    hasAppsScriptUrl,
    serverAutoSyncActive: true,
    lastSyncedAt,
    lastSyncedMs,
    dueNow: true,
    nextSyncAtMs: nowMs,
  };
}

function createDefaultStore(): LeaveSheetStoreData {
  return {
    appsScriptUrl: String(process.env.LEAVE_SHEET_APPS_SCRIPT_URL || "").trim(),
    updatedAtMs: 0,
    autoSyncEnabled: null,
    autoSyncIntervalMinutes: null,
    autoSyncUpdatedAtMs: 0,
    lastAutoSyncAttemptMs: 0,
  };
}

function loadFileStore(): LeaveSheetStoreData {
  if (fileStoreCache) return fileStoreCache;
  try {
    if (fs.existsSync(FILE_STORE_PATH)) {
      const raw = fs.readFileSync(FILE_STORE_PATH, "utf8");
      const parsed = JSON.parse(raw) as Partial<LeaveSheetStoreData>;
      fileStoreCache = {
        appsScriptUrl:
          typeof parsed.appsScriptUrl === "string"
            ? parsed.appsScriptUrl
            : String(process.env.LEAVE_SHEET_APPS_SCRIPT_URL || "").trim(),
        lastSyncedAt: typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : undefined,
        lastSyncUrl: typeof parsed.lastSyncUrl === "string" ? parsed.lastSyncUrl : undefined,
        updatedAtMs: Number(parsed.updatedAtMs) || 0,
        updatedById: typeof parsed.updatedById === "string" ? parsed.updatedById : undefined,
        updatedByName: typeof parsed.updatedByName === "string" ? parsed.updatedByName : undefined,
        autoSyncEnabled:
          typeof parsed.autoSyncEnabled === "boolean" ? parsed.autoSyncEnabled : null,
        autoSyncIntervalMinutes:
          typeof parsed.autoSyncIntervalMinutes === "number"
            ? normalizeServerAutoSyncIntervalMinutes(parsed.autoSyncIntervalMinutes)
            : null,
        autoSyncUpdatedAtMs: Number(parsed.autoSyncUpdatedAtMs) || 0,
        lastAutoSyncError:
          typeof parsed.lastAutoSyncError === "string" ? parsed.lastAutoSyncError : undefined,
        lastAutoSyncAttemptMs: Number(parsed.lastAutoSyncAttemptMs) || 0,
      };
      return fileStoreCache;
    }
  } catch {
    // recreate cleanly if corrupted
  }
  fileStoreCache = createDefaultStore();
  return fileStoreCache;
}

function persistFileStore(data: LeaveSheetStoreData): void {
  fileStoreCache = data;
  try {
    const tmp = `${FILE_STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
    fs.renameSync(tmp, FILE_STORE_PATH);
  } catch (err) {
    console.warn("[LeaveSheetStore] Could not write file store:", (err as Error)?.message);
  }
}

async function runSerializedFileTx<T>(fn: (store: LeaveSheetStoreData) => T): Promise<T> {
  const next = fileStoreQueue.then(() => {
    const store = loadFileStore();
    const res = fn(store);
    persistFileStore(store);
    return res;
  });
  fileStoreQueue = next.catch(() => {});
  return next;
}

async function ensurePgSchema(pool: Pool): Promise<void> {
  if (!pgSchemaReady) {
    pgSchemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS his_leave_sheet_config (
          id TEXT PRIMARY KEY,
          apps_script_url TEXT NOT NULL DEFAULT '',
          last_synced_at TEXT,
          last_sync_url TEXT,
          updated_at_ms BIGINT NOT NULL DEFAULT 0,
          updated_by_id TEXT,
          updated_by_name TEXT,
          auto_sync_enabled BOOLEAN,
          auto_sync_interval_minutes INTEGER,
          auto_sync_updated_at_ms BIGINT NOT NULL DEFAULT 0,
          last_auto_sync_error TEXT,
          last_auto_sync_attempt_ms BIGINT NOT NULL DEFAULT 0
        );
      `);
      await pool.query(`
        ALTER TABLE his_leave_sheet_config
          ADD COLUMN IF NOT EXISTS auto_sync_enabled BOOLEAN,
          ADD COLUMN IF NOT EXISTS auto_sync_interval_minutes INTEGER,
          ADD COLUMN IF NOT EXISTS auto_sync_updated_at_ms BIGINT NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS last_auto_sync_error TEXT,
          ADD COLUMN IF NOT EXISTS last_auto_sync_attempt_ms BIGINT NOT NULL DEFAULT 0;
      `);
    })().catch((err) => {
      pgSchemaReady = null;
      throw err;
    });
  }
  await pgSchemaReady;
}

export async function ensureLeaveSheetSchemaOnPool(pool: Pool): Promise<void> {
  pgSchemaReady = null;
  await ensurePgSchema(pool);
}

async function loadStoreState(
  pool: Pool | null,
  options?: { forceFresh?: boolean }
): Promise<LeaveSheetStoreData> {
  if (!pool) {
    return loadFileStore();
  }
  if (
    !options?.forceFresh &&
    pgStoreCache &&
    Date.now() - pgStoreCache.fetchedAtMs < LEAVE_SHEET_CONFIG_CACHE_TTL_MS
  ) {
    return pgStoreCache.data;
  }
  await ensurePgSchema(pool);
  const res = await pool.query<{
    apps_script_url: string;
    last_synced_at: string | null;
    last_sync_url: string | null;
    updated_at_ms: string | number;
    updated_by_id: string | null;
    updated_by_name: string | null;
    auto_sync_enabled: boolean | null;
    auto_sync_interval_minutes: number | null;
    auto_sync_updated_at_ms: string | number | null;
    last_auto_sync_error: string | null;
    last_auto_sync_attempt_ms: string | number | null;
  }>(
    `SELECT apps_script_url, last_synced_at, last_sync_url, updated_at_ms, updated_by_id, updated_by_name,
            auto_sync_enabled, auto_sync_interval_minutes, auto_sync_updated_at_ms,
            last_auto_sync_error, last_auto_sync_attempt_ms
     FROM his_leave_sheet_config
     WHERE id = 'default'
     LIMIT 1`
  );
  const data: LeaveSheetStoreData =
    res.rows.length === 0
      ? createDefaultStore()
      : {
          appsScriptUrl:
            res.rows[0].apps_script_url ||
            String(process.env.LEAVE_SHEET_APPS_SCRIPT_URL || "").trim(),
          lastSyncedAt: res.rows[0].last_synced_at || undefined,
          lastSyncUrl: res.rows[0].last_sync_url || undefined,
          updatedAtMs: Number(res.rows[0].updated_at_ms) || 0,
          updatedById: res.rows[0].updated_by_id || undefined,
          updatedByName: res.rows[0].updated_by_name || undefined,
          autoSyncEnabled:
            typeof res.rows[0].auto_sync_enabled === "boolean"
              ? res.rows[0].auto_sync_enabled
              : null,
          autoSyncIntervalMinutes:
            typeof res.rows[0].auto_sync_interval_minutes === "number" &&
            res.rows[0].auto_sync_interval_minutes > 0
              ? normalizeServerAutoSyncIntervalMinutes(res.rows[0].auto_sync_interval_minutes)
              : null,
          autoSyncUpdatedAtMs: Number(res.rows[0].auto_sync_updated_at_ms) || 0,
          lastAutoSyncError: res.rows[0].last_auto_sync_error || undefined,
          lastAutoSyncAttemptMs: Number(res.rows[0].last_auto_sync_attempt_ms) || 0,
        };
  pgStoreCache = { data, fetchedAtMs: Date.now() };
  return data;
}

async function saveStoreState(
  pool: Pool | null,
  updater: (current: LeaveSheetStoreData) => LeaveSheetStoreData
): Promise<LeaveSheetStoreData> {
  if (!pool) {
    return runSerializedFileTx((store) => {
      const updated = updater(store);
      store.appsScriptUrl = updated.appsScriptUrl;
      store.lastSyncedAt = updated.lastSyncedAt;
      store.lastSyncUrl = updated.lastSyncUrl;
      store.updatedAtMs = updated.updatedAtMs;
      store.updatedById = updated.updatedById;
      store.updatedByName = updated.updatedByName;
      store.autoSyncEnabled = updated.autoSyncEnabled;
      store.autoSyncIntervalMinutes = updated.autoSyncIntervalMinutes;
      store.autoSyncUpdatedAtMs = updated.autoSyncUpdatedAtMs;
      store.lastAutoSyncError = updated.lastAutoSyncError;
      store.lastAutoSyncAttemptMs = updated.lastAutoSyncAttemptMs;
      return updated;
    });
  }
  await ensurePgSchema(pool);
  const current = await loadStoreState(pool, { forceFresh: true });
  const updated = updater(current);
  await pool.query(
    `INSERT INTO his_leave_sheet_config (
      id, apps_script_url, last_synced_at, last_sync_url, updated_at_ms, updated_by_id, updated_by_name,
      auto_sync_enabled, auto_sync_interval_minutes, auto_sync_updated_at_ms, last_auto_sync_error, last_auto_sync_attempt_ms
    ) VALUES ('default', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    ON CONFLICT (id) DO UPDATE SET
      apps_script_url = EXCLUDED.apps_script_url,
      last_synced_at = EXCLUDED.last_synced_at,
      last_sync_url = EXCLUDED.last_sync_url,
      updated_at_ms = EXCLUDED.updated_at_ms,
      updated_by_id = EXCLUDED.updated_by_id,
      updated_by_name = EXCLUDED.updated_by_name,
      auto_sync_enabled = EXCLUDED.auto_sync_enabled,
      auto_sync_interval_minutes = EXCLUDED.auto_sync_interval_minutes,
      auto_sync_updated_at_ms = EXCLUDED.auto_sync_updated_at_ms,
      last_auto_sync_error = EXCLUDED.last_auto_sync_error,
      last_auto_sync_attempt_ms = EXCLUDED.last_auto_sync_attempt_ms`,
    [
      updated.appsScriptUrl,
      updated.lastSyncedAt ?? null,
      updated.lastSyncUrl ?? null,
      updated.updatedAtMs,
      updated.updatedById ?? null,
      updated.updatedByName ?? null,
      updated.autoSyncEnabled ?? null,
      updated.autoSyncIntervalMinutes ?? null,
      updated.autoSyncUpdatedAtMs || 0,
      updated.lastAutoSyncError ?? null,
      updated.lastAutoSyncAttemptMs || 0,
    ]
  );
  pgStoreCache = { data: updated, fetchedAtMs: Date.now() };
  markFallbackWrite("settings_config", "his_leave_sheet_config");
  return updated;
}

async function resolveLeaveSheetActor(req: Request): Promise<{
  actorId: string;
  actorName: string;
  canEditConfig: boolean;
  isSystemAdmin: boolean;
}> {
  const pool = getSharedPgPool();
  if (pool) {
    const pgCtx = await resolvePgRequestActor(req);
    if (!pgCtx || !pgCtx.actorAccess.userId || pgCtx.matchedDbUser?.status === "Inactive") {
      throw Object.assign(
        new Error("Phiên làm việc không hợp lệ hoặc tài khoản đã ngừng hoạt động."),
        { statusCode: 403 }
      );
    }
    const role = pgCtx.matchedDbUser?.role || "";
    const canEditConfig = Boolean(
      pgCtx.actorAccess.isSystemAdmin ||
        pgCtx.actorAccess.isDepartmentWide ||
        pgCtx.actorAccess.permissions.canConfigureRBAC ||
        pgCtx.actorAccess.permissions.canApproveLeave ||
        pgCtx.actorAccess.permissions.canApproveAttendanceLeave ||
        role === "Admin" ||
        role === "Manager"
    );
    return {
      actorId: pgCtx.actorAccess.userId,
      actorName: pgCtx.actorAccess.userName || pgCtx.session.name || "Cán bộ y tế",
      canEditConfig,
      isSystemAdmin: Boolean(pgCtx.actorAccess.isSystemAdmin),
    };
  }

  if (String(process.env.NODE_ENV || "").trim().toLowerCase() === "production") {
    throw Object.assign(
      new Error("Hệ thống yêu cầu cấu hình PostgreSQL trong môi trường vận hành."),
      { statusCode: 503 }
    );
  }

  return {
    actorId: "LOCAL-DEV-PREVIEW",
    actorName: "Cán bộ xem trước (Dev)",
    canEditConfig: true,
    isSystemAdmin: false,
  };
}

function sendError(res: Response, err: unknown, fallback: string) {
  const statusCode =
    typeof (err as { statusCode?: number })?.statusCode === "number"
      ? (err as { statusCode: number }).statusCode
      : 500;
  if (statusCode >= 500) {
    console.error("[LeaveSheetStore] Error:", err);
  }
  res.status(statusCode).json({
    success: false,
    error: sanitizePublicServerError(err, fallback),
  });
}

async function postLeaveSheetToAppsScriptSafely(
  appsScriptUrl: string,
  payload: Record<string, unknown>
): Promise<{
  spreadsheetId: string;
  workbookTitle: string;
  spreadsheetUrl: string;
  leaveSheetGid?: number;
  createdSheetTab: boolean;
}> {
  const urlCheck = validateAppsScriptUrl(appsScriptUrl);
  if (urlCheck.valid === false) {
    throw new Error(urlCheck.error);
  }
  if (!urlCheck.normalizedUrl) {
    throw new Error("Chưa cấu hình URL Google Apps Script Web App.");
  }

  let currentUrl = urlCheck.normalizedUrl;
  let method: "POST" | "GET" = "POST";
  const bodyJson = JSON.stringify(payload);

  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(currentUrl, {
      method,
      headers:
        method === "POST"
          ? { "Content-Type": "application/json", Accept: "application/json, text/plain" }
          : { Accept: "application/json, text/plain" },
      body: method === "POST" ? bodyJson : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(20000),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new Error("Google Apps Script chuyển hướng thiếu địa chỉ đích.");
      }
      const nextUrl = new URL(location, currentUrl);
      if (
        nextUrl.protocol !== "https:" ||
        !ALLOWED_APPS_SCRIPT_HOSTS.has(nextUrl.hostname.toLowerCase())
      ) {
        throw new Error("Google Apps Script chuyển hướng tới tên miền không hợp lệ.");
      }
      currentUrl = nextUrl.toString();
      method = res.status === 307 || res.status === 308 ? "POST" : "GET";
      continue;
    }

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Google Apps Script trả về lỗi HTTP ${res.status}.`);
    }

    let parsed: {
      ok?: boolean;
      success?: boolean;
      error?: string;
      spreadsheetId?: string;
      workbookTitle?: string;
      spreadsheetUrl?: string;
      leaveSheetGid?: number;
      createdSheetTab?: boolean;
    };
    try {
      parsed = JSON.parse(text);
    } catch {
      if (text.toLowerCase().includes("<!doctype html") || text.toLowerCase().includes("servicelogin")) {
        throw new Error(
          "Apps Script đang yêu cầu đăng nhập Google. Vui lòng triển khai lại với quyền 'Bất kỳ ai (Anyone)' và 'Thực thi với tư cách: Tôi'."
        );
      }
      throw new Error("Phản hồi từ Google Apps Script không đúng định dạng JSON.");
    }

    if (!parsed || parsed.success === false || parsed.ok === false) {
      const rawErr = parsed?.error || "Google Apps Script từ chối cập nhật sheet Lịch đăng ký nghỉ.";
      if (
        rawErr.toLowerCase().includes("hợp nhất") ||
        rawErr.toLowerCase().includes("cố định") ||
        rawErr.toLowerCase().includes("frozen")
      ) {
        throw new Error(
          `${rawErr} — Hãy mở "Cài Apps Script" trong ứng dụng, sao chép mã Apps Script mới nhất (đã sửa lỗi cố định/gộp cột), dán vào Google Sheet và chọn Triển khai -> Quản lý các triển khai -> Chỉnh sửa -> Phiên bản mới.`
        );
      }
      throw new Error(rawErr);
    }
    if (parsed.success !== true && typeof parsed.leaveSheetGid !== "number") {
      throw new Error(
        "Apps Script hiện tại chỉ mới xử lý Báo cáo & Thống kê, chưa có phần Lịch đăng ký nghỉ (sync_leave_schedule). Hãy cập nhật mã Apps Script tổng hợp mới và chọn 'Phiên bản mới' khi triển khai."
      );
    }

    const spreadsheetId = String(
      parsed.spreadsheetId || payload.spreadsheetId || DEFAULT_SHARED_REPORT_SPREADSHEET_ID
    ).trim();
    const leaveSheetGid =
      typeof parsed.leaveSheetGid === "number" ? parsed.leaveSheetGid : undefined;
    const baseShareUrl =
      spreadsheetId === DEFAULT_SHARED_REPORT_SPREADSHEET_ID
        ? DEFAULT_SHARED_REPORT_SPREADSHEET_URL
        : `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit?usp=sharing`;
    const resolvedUrl =
      parsed.spreadsheetUrl && parsed.spreadsheetUrl.startsWith("https://docs.google.com/spreadsheets/")
        ? parsed.spreadsheetUrl
        : typeof leaveSheetGid === "number"
          ? `${baseShareUrl.split("#")[0]}#gid=${leaveSheetGid}`
          : baseShareUrl;

    return {
      spreadsheetId,
      workbookTitle: String(parsed.workbookTitle || "Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm 2026"),
      spreadsheetUrl: resolvedUrl,
      leaveSheetGid,
      createdSheetTab: Boolean(parsed.createdSheetTab),
    };
  }

  throw new Error("Google Apps Script chuyển hướng quá nhiều lần.");
}

async function pingLeaveSheetAppsScriptSafely(
  appsScriptUrl: string,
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
  const urlCheck = validateAppsScriptUrl(appsScriptUrl);
  if (urlCheck.valid === false) {
    throw new Error(urlCheck.error);
  }
  if (!urlCheck.normalizedUrl) {
    throw new Error("Vui lòng dán Google Apps Script Web App URL trước khi kiểm tra.");
  }

  const startedAt = Date.now();
  let currentUrl = urlCheck.normalizedUrl;
  let method: "POST" | "GET" = "POST";
  const bodyJson = JSON.stringify({
    action: "ping",
    spreadsheetId: spreadsheetId || DEFAULT_SHARED_REPORT_SPREADSHEET_ID,
  });

  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(currentUrl, {
      method,
      headers:
        method === "POST"
          ? { "Content-Type": "application/json", Accept: "application/json, text/plain" }
          : { Accept: "application/json, text/plain" },
      body: method === "POST" ? bodyJson : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new Error("Google Apps Script chuyển hướng thiếu địa chỉ đích.");
      }
      const nextUrl = new URL(location, currentUrl);
      if (
        nextUrl.protocol !== "https:" ||
        !ALLOWED_APPS_SCRIPT_HOSTS.has(nextUrl.hostname.toLowerCase())
      ) {
        throw new Error("Google Apps Script chuyển hướng tới tên miền không hợp lệ.");
      }
      currentUrl = nextUrl.toString();
      method = res.status === 307 || res.status === 308 ? "POST" : "GET";
      continue;
    }

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Google Apps Script trả về lỗi HTTP ${res.status}.`);
    }

    let parsed: {
      ok?: boolean;
      success?: boolean;
      error?: string;
      message?: string;
      version?: string;
      spreadsheetId?: string;
      workbookTitle?: string;
      capabilities?: unknown;
    };
    try {
      parsed = JSON.parse(text);
    } catch {
      if (text.toLowerCase().includes("<!doctype html") || text.toLowerCase().includes("servicelogin")) {
        throw new Error(
          "Apps Script đang yêu cầu đăng nhập Google. Vui lòng triển khai lại với quyền 'Bất kỳ ai (Anyone)' và 'Thực thi với tư cách: Tôi'."
        );
      }
      throw new Error("Phản hồi từ Google Apps Script không đúng định dạng JSON.");
    }

    if (!parsed || parsed.success === false || parsed.ok === false) {
      throw new Error(parsed?.error || "Google Apps Script trả về trạng thái lỗi.");
    }

    const capabilities = Array.isArray(parsed.capabilities)
      ? parsed.capabilities.map((c) => String(c))
      : [];
    const isUnifiedLatest =
      Boolean(parsed.version) && capabilities.includes("sync_leave_schedule");

    return {
      ok: true,
      version: parsed.version ? String(parsed.version) : undefined,
      isUnifiedLatest,
      spreadsheetId: parsed.spreadsheetId ? String(parsed.spreadsheetId) : undefined,
      workbookTitle: parsed.workbookTitle ? String(parsed.workbookTitle) : undefined,
      capabilities,
      latencyMs: Math.max(1, Date.now() - startedAt),
      note: isUnifiedLatest
        ? undefined
        : "Đã kết nối được nhưng Web App đang chạy phiên bản cũ. Hãy cập nhật mã mới nhất và chọn Triển khai -> Quản lý các triển khai -> Phiên bản mới.",
    };
  }

  throw new Error("Google Apps Script chuyển hướng quá nhiều lần.");
}

function resolvePreferredSpreadsheetIdFromSettings(
  settings: Partial<AppSettings>,
  year: number
): string {
  const leaveId = String(settings.leaveScheduleGoogleSheetId || "").trim();
  if (leaveId && leaveId !== SAMPLE_DEMO_SHEET_ID) {
    return leaveId;
  }
  const yearCfg = settings.reportGoogleSheetsByYear?.[String(year)];
  const yearSheetId = String(yearCfg?.sheetId || "").trim();
  if (yearSheetId && yearSheetId !== SAMPLE_DEMO_SHEET_ID) {
    return yearSheetId;
  }
  const reportId = String(settings.reportGoogleSheetId || "").trim();
  if (reportId && reportId !== SAMPLE_DEMO_SHEET_ID) {
    return reportId;
  }
  return DEFAULT_SHARED_REPORT_SPREADSHEET_ID;
}

function buildConfigStateResponse(params: {
  store: LeaveSheetStoreData;
  schedule: ComputedLeaveAutoSyncSchedule;
  canEditConfig: boolean;
}): LeaveSheetAppsScriptConfigState {
  const { store, schedule, canEditConfig } = params;
  return {
    hasAppsScriptUrl: Boolean(store.appsScriptUrl),
    appsScriptUrl: canEditConfig ? store.appsScriptUrl : "",
    canEditConfig,
    lastSyncedAt: schedule.lastSyncedAt || store.lastSyncedAt,
    lastSyncUrl: store.lastSyncUrl,
    updatedAtMs: store.updatedAtMs || undefined,
    updatedByName: store.updatedByName,
    autoSyncEnabled: schedule.enabled,
    autoSyncIntervalMinutes: schedule.intervalMinutes,
    nextSyncAtMs: schedule.nextSyncAtMs,
    lastAutoSyncError: store.lastAutoSyncError,
    serverAutoSyncActive: schedule.serverAutoSyncActive,
    isAutoSyncRunning: isAutoSyncTickRunning,
  };
}

export async function runLeaveSheetAutoSyncTick(reason = "interval"): Promise<boolean> {
  if (isAutoSyncTickRunning || isActiveDbQuotaBlocked()) return false;
  const pool = getSharedPgPool();
  if (!pool) {
    // Only auto-run background scheduler when PostgreSQL store is active (or file store has both Apps Script & data)
    return false;
  }

  isAutoSyncTickRunning = true;
  let advisoryClient: import("pg").PoolClient | null = null;
  let hasAdvisoryLock = false;

  try {
    // Check cached store & settings FIRST so idle ticks don't open DB connections or advisory locks!
    const [cachedStore, cachedSettingsMeta] = await Promise.all([
      loadStoreState(pool),
      loadSettingsBucketWithMetaForServer(),
    ]);
    const preSchedule = computeLeaveSheetAutoSyncSchedule({
      store: cachedStore,
      settings: cachedSettingsMeta.settings,
      settingsUpdatedAtMs: cachedSettingsMeta.updatedAtMs,
      nowMs: Date.now(),
    });
    if (!preSchedule.serverAutoSyncActive || !preSchedule.dueNow) {
      return false;
    }

    await ensurePgSchema(pool);
    advisoryClient = await pool.connect();
    const lockRes = await advisoryClient.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock($1) AS locked`,
      [LEAVE_SHEET_AUTOSYNC_ADVISORY_LOCK_ID]
    );
    hasAdvisoryLock = Boolean(lockRes.rows[0]?.locked);
    if (!hasAdvisoryLock) {
      return false;
    }

    // Re-read fresh config under advisory lock to guarantee multi-instance correctness
    const [store, settingsMeta] = await Promise.all([
      loadStoreState(pool, { forceFresh: true }),
      loadSettingsBucketWithMetaForServer(),
    ]);
    const schedule = computeLeaveSheetAutoSyncSchedule({
      store,
      settings: settingsMeta.settings,
      settingsUpdatedAtMs: settingsMeta.updatedAtMs,
      nowMs: Date.now(),
    });

    if (!schedule.serverAutoSyncActive || !schedule.dueNow) {
      return false;
    }

    const attemptStartedAtMs = Date.now();
    const [buckets, attLeaves] = await Promise.all([
      loadCloudBucketsForServer(["leave_requests", "staff_profiles", "settings"]),
      listAttendanceLeaveRequestsForServer().catch(() => []),
    ]);
    const hrLeaves = (Array.isArray(buckets.leave_requests)
      ? buckets.leave_requests
      : []) as unknown as LeaveRequest[];
    const profiles = (Array.isArray(buckets.staff_profiles)
      ? buckets.staff_profiles
      : []) as unknown as StaffProfile[];
    const latestSettings =
      Array.isArray(buckets.settings) && buckets.settings[0]
        ? (buckets.settings[0] as Partial<AppSettings>)
        : settingsMeta.settings;

    const unified = normalizeUnifiedLeaveRequests({
      hrLeaveRequests: hrLeaves,
      attendanceLeaveRequests: attLeaves,
      profiles,
    });
    const nowDate = new Date();
    const { year, month } = getVNYearMonth(nowDate);
    const workbook = buildLeaveScheduleWorkbookData({
      year,
      month,
      leaveRequests: unified,
      attendanceLeaveRequests: attLeaves,
      profiles,
      nowDate,
      timeZone: VN_TIMEZONE,
    });
    const mainTab = workbook.tabs[0];
    const preferredSpreadsheetId = resolvePreferredSpreadsheetIdFromSettings(latestSettings, year);

    try {
      const syncResult = await postLeaveSheetToAppsScriptSafely(store.appsScriptUrl, {
        action: "sync_leave_schedule",
        spreadsheetId: preferredSpreadsheetId || DEFAULT_SHARED_REPORT_SPREADSHEET_ID,
        ...mainTab,
      });

      const syncedAtIso = new Date().toISOString();
      await saveStoreState(pool, (current) => ({
        ...current,
        lastSyncedAt: syncedAtIso,
        lastSyncUrl: syncResult.spreadsheetUrl,
        lastAutoSyncError: undefined,
        lastAutoSyncAttemptMs: attemptStartedAtMs,
      }));
      await updateLeaveSheetStateInSettingsDb({
        spreadsheetId: syncResult.spreadsheetId,
        spreadsheetUrl: syncResult.spreadsheetUrl,
        syncedAtIso,
        year,
        autoSyncEnabled: schedule.enabled,
        autoSyncIntervalMinutes: schedule.intervalMinutes,
        actorId: "SYS-LEAVE-SYNC",
        actorName: "Tự động đồng bộ Lịch nghỉ",
      });
      console.log(
        `[LeaveSheetAutoSync] Synced (${reason}) -> ${syncResult.spreadsheetId} (${workbook.syncedStaffCount} nhân sự, ${workbook.syncedApprovedRequestsCount} đơn, chu kỳ ${schedule.intervalMinutes} phút)`
      );
      return true;
    } catch (syncErr) {
      const cleanErr = sanitizePublicServerError(
        syncErr,
        "Không thể tự động cập nhật Google Sheet qua Apps Script."
      );
      await saveStoreState(pool, (current) => ({
        ...current,
        lastAutoSyncError: cleanErr,
        lastAutoSyncAttemptMs: Date.now(),
      }));
      console.warn(`[LeaveSheetAutoSync] Sync failed (${reason}): ${cleanErr}`);
      return false;
    }
  } catch (err) {
    console.warn("[LeaveSheetAutoSync] Tick error:", (err as Error)?.message || err);
    return false;
  } finally {
    if (advisoryClient) {
      if (hasAdvisoryLock) {
        await advisoryClient
          .query(`SELECT pg_advisory_unlock($1)`, [LEAVE_SHEET_AUTOSYNC_ADVISORY_LOCK_ID])
          .catch(() => {});
      }
      advisoryClient.release();
    }
    isAutoSyncTickRunning = false;
  }
}

export function triggerLeaveSheetAutoSyncCatchUp(reason = "catchup"): void {
  void runLeaveSheetAutoSyncTick(reason);
}

export function startLeaveSheetAutoSyncEngine(): void {
  if (autoSyncIntervalTimer) return;
  console.log("[LeaveSheetAutoSync] Server background auto-sync engine started (60s cached check)");
  autoSyncStartupTimer = setTimeout(() => {
    autoSyncStartupTimer = null;
    void runLeaveSheetAutoSyncTick("startup_catchup");
  }, 15000);
  autoSyncStartupTimer.unref();

  autoSyncIntervalTimer = setInterval(() => {
    void runLeaveSheetAutoSyncTick("interval_60s");
  }, LEAVE_SHEET_AUTOSYNC_TICK_MS);
  autoSyncIntervalTimer.unref();
}

export function stopLeaveSheetAutoSyncEngine(): void {
  if (autoSyncStartupTimer) {
    clearTimeout(autoSyncStartupTimer);
    autoSyncStartupTimer = null;
  }
  if (autoSyncIntervalTimer) {
    clearInterval(autoSyncIntervalTimer);
    autoSyncIntervalTimer = null;
  }
}

export function registerLeaveSheetRoutes(app: Express): void {
  app.get("/api/leave-sheet/config", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveLeaveSheetActor(req);
      const pool = getSharedPgPool();
      const [store, settingsMeta] = await Promise.all([
        loadStoreState(pool),
        loadSettingsBucketWithMetaForServer(),
      ]);
      const schedule = computeLeaveSheetAutoSyncSchedule({
        store,
        settings: settingsMeta.settings,
        settingsUpdatedAtMs: settingsMeta.updatedAtMs,
        nowMs: Date.now(),
      });
      if (schedule.dueNow) {
        triggerLeaveSheetAutoSyncCatchUp("config_poll_overdue");
      }
      const data = buildConfigStateResponse({
        store,
        schedule,
        canEditConfig: actor.canEditConfig,
      });
      res.json({ success: true, data });
    } catch (err) {
      sendError(res, err, "Không thể tải cấu hình Apps Script Lịch đăng ký nghỉ.");
    }
  });

  app.put("/api/leave-sheet/config", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveLeaveSheetActor(req);
      if (!actor.canEditConfig) {
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hoặc Lãnh đạo khoa mới có quyền cấu hình Apps Script URL.",
        });
      }
      const check = validateAppsScriptUrl(req.body?.appsScriptUrl);
      if (check.valid === false) {
        return res.status(400).json({ success: false, error: check.error });
      }

      const pool = getSharedPgPool();
      const now = Date.now();
      const [saved, settingsMeta] = await Promise.all([
        saveStoreState(pool, (current) => ({
          ...current,
          appsScriptUrl: check.normalizedUrl,
          updatedAtMs: now,
          updatedById: actor.actorId,
          updatedByName: actor.actorName,
          lastAutoSyncError: undefined,
        })),
        loadSettingsBucketWithMetaForServer(),
      ]);

      const schedule = computeLeaveSheetAutoSyncSchedule({
        store: saved,
        settings: settingsMeta.settings,
        settingsUpdatedAtMs: settingsMeta.updatedAtMs,
        nowMs: now,
      });
      if (schedule.dueNow) {
        triggerLeaveSheetAutoSyncCatchUp("apps_script_saved");
      }

      const data = buildConfigStateResponse({
        store: saved,
        schedule,
        canEditConfig: actor.canEditConfig,
      });
      res.json({ success: true, data });
    } catch (err) {
      sendError(res, err, "Không thể lưu cấu hình Google Apps Script.");
    }
  });

  app.post("/api/leave-sheet/test-apps-script", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveLeaveSheetActor(req);
      if (!actor.canEditConfig) {
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hoặc Lãnh đạo khoa mới có quyền kiểm tra kết nối Apps Script.",
        });
      }
      const pool = getSharedPgPool();
      const rawInput = typeof req.body?.appsScriptUrl === "string" ? req.body.appsScriptUrl.trim() : "";
      let targetUrl = rawInput;
      if (!targetUrl) {
        const store = await loadStoreState(pool);
        targetUrl = store.appsScriptUrl || "";
      }
      const spreadsheetId = String(req.body?.spreadsheetId || DEFAULT_SHARED_REPORT_SPREADSHEET_ID)
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 120);

      const pingResult = await pingLeaveSheetAppsScriptSafely(targetUrl, spreadsheetId);
      res.json({ success: true, data: pingResult });
    } catch (err) {
      sendError(res, err, "Không thể kiểm tra kết nối tới Google Apps Script.");
    }
  });

  app.put("/api/leave-sheet/auto-sync", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveLeaveSheetActor(req);
      if (!actor.canEditConfig) {
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hoặc người có quyền duyệt nghỉ mới được thay đổi lịch tự động đồng bộ Google Sheet.",
        });
      }

      const body = (req.body || {}) as {
        enabled?: unknown;
        intervalMinutes?: unknown;
      };
      const enabled =
        typeof body.enabled === "boolean" ? body.enabled : undefined;
      const intervalMinutes =
        body.intervalMinutes !== undefined
          ? normalizeServerAutoSyncIntervalMinutes(body.intervalMinutes)
          : undefined;

      if (enabled === undefined && intervalMinutes === undefined) {
        return res.status(400).json({
          success: false,
          error: "Thiếu thông số cấu hình tự động cập nhật Google Sheet.",
        });
      }

      const pool = getSharedPgPool();
      const now = Date.now();
      const saved = await saveStoreState(pool, (current) => ({
        ...current,
        autoSyncEnabled: enabled !== undefined ? enabled : current.autoSyncEnabled,
        autoSyncIntervalMinutes:
          intervalMinutes !== undefined ? intervalMinutes : current.autoSyncIntervalMinutes,
        autoSyncUpdatedAtMs: now,
        lastAutoSyncError: enabled === false ? undefined : current.lastAutoSyncError,
      }));

      const settingsUpdate = await updateLeaveSheetStateInSettingsDb({
        autoSyncEnabled:
          typeof saved.autoSyncEnabled === "boolean" ? saved.autoSyncEnabled : undefined,
        autoSyncIntervalMinutes:
          typeof saved.autoSyncIntervalMinutes === "number"
            ? saved.autoSyncIntervalMinutes
            : undefined,
        actorId: actor.actorId,
        actorName: actor.actorName,
        viewerIsAdmin: actor.isSystemAdmin,
      });

      const settingsMeta = await loadSettingsBucketWithMetaForServer();
      const schedule = computeLeaveSheetAutoSyncSchedule({
        store: saved,
        settings: settingsMeta.settings,
        settingsUpdatedAtMs: settingsMeta.updatedAtMs,
        nowMs: now,
      });
      if (schedule.dueNow) {
        triggerLeaveSheetAutoSyncCatchUp("auto_sync_config_updated");
      }

      const data = buildConfigStateResponse({
        store: saved,
        schedule,
        canEditConfig: actor.canEditConfig,
      });
      res.json({
        success: true,
        data: {
          ...data,
          ...(settingsUpdate.settingsEntity ? { settingsEntity: settingsUpdate.settingsEntity } : {}),
        },
      });
    } catch (err) {
      sendError(res, err, "Không thể lưu cấu hình tự động đồng bộ Google Sheet.");
    }
  });

  app.post("/api/leave-sheet/sync", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveLeaveSheetActor(req);
      if (!actor.canEditConfig) {
        return res.status(403).json({
          success: false,
          error:
            "Chỉ Quản trị viên, Lãnh đạo khoa hoặc người có quyền duyệt nghỉ mới được đồng bộ bảng Lịch đăng ký nghỉ lên Google Sheet.",
        });
      }
      const body = (req.body || {}) as Record<string, unknown>;
      const tabTitle = String(body.tabTitle || LEAVE_SHEET_TAB_MAIN)
        .replace(/[\u0000-\u001F\u007F]/g, "")
        .trim()
        .slice(0, 80);
      const spreadsheetId = String(body.spreadsheetId || DEFAULT_SHARED_REPORT_SPREADSHEET_ID)
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 120);

      if (!Array.isArray(body.values) || body.values.length === 0 || body.values.length > 5000) {
        return res.status(400).json({
          success: false,
          error: "Dữ liệu bảng lịch nghỉ gửi lên Google Sheet không hợp lệ.",
        });
      }

      const pool = getSharedPgPool();
      const store = await loadStoreState(pool);
      if (!store.appsScriptUrl) {
        return res.status(400).json({
          success: false,
          code: "APPS_SCRIPT_NOT_CONFIGURED",
          error:
            "Chưa gắn Google Apps Script Web App URL. Vui lòng cài đặt Apps Script hoặc đăng nhập Google để đồng bộ.",
        });
      }

      const syncResult = await postLeaveSheetToAppsScriptSafely(store.appsScriptUrl, {
        action: "sync_leave_schedule",
        spreadsheetId: spreadsheetId || DEFAULT_SHARED_REPORT_SPREADSHEET_ID,
        tabTitle: tabTitle || LEAVE_SHEET_TAB_MAIN,
        orientation: body.orientation,
        values: body.values,
        totalCols: body.totalCols,
        totalRows: body.totalRows,
        matrixColCount: body.matrixColCount,
        headerRowCount: body.headerRowCount,
        matrixHeaderRow1Index: body.matrixHeaderRow1Index,
        matrixHeaderRow2Index: body.matrixHeaderRow2Index,
        frozenColumnCount: body.frozenColumnCount,
        weekendColIndices: body.weekendColIndices,
        weekendRowIndices: body.weekendRowIndices,
        leaveCellCoords: body.leaveCellCoords,
        summaryRowIndex: body.summaryRowIndex,
        detailTitleRowIndex: body.detailTitleRowIndex,
        detailHeaderRowIndex: body.detailHeaderRowIndex,
        detailColCount: body.detailColCount,
        colWidths: body.colWidths,
        mergeTitleCols: body.mergeTitleCols,
      });

      const nowMs = Date.now();
      const syncedAtIso = new Date(nowMs).toISOString();
      await saveStoreState(pool, (current) => ({
        ...current,
        lastSyncedAt: syncedAtIso,
        lastSyncUrl: syncResult.spreadsheetUrl,
        lastAutoSyncError: undefined,
        lastAutoSyncAttemptMs: nowMs,
      }));
      const parsedYear = Number(body.year);
      const targetYear =
        Number.isInteger(parsedYear) && parsedYear >= 1900 && parsedYear <= 2100
          ? parsedYear
          : getVNYearMonth().year;
      const settingsUpdate = await updateLeaveSheetStateInSettingsDb({
        spreadsheetId: syncResult.spreadsheetId,
        spreadsheetUrl: syncResult.spreadsheetUrl,
        syncedAtIso,
        year: targetYear,
        actorId: actor.actorId,
        actorName: actor.actorName,
        viewerIsAdmin: actor.isSystemAdmin,
      });

      res.json({
        success: true,
        data: {
          ...syncResult,
          syncedAtIso,
          ...(settingsUpdate.settingsEntity ? { settingsEntity: settingsUpdate.settingsEntity } : {}),
        },
      });
    } catch (err) {
      sendError(res, err, "Không thể đẩy dữ liệu lên Google Sheet qua Apps Script.");
    }
  });
}
