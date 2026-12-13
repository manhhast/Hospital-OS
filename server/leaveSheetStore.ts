import fs from "fs";
import os from "os";
import path from "path";
import type { Express, Request, Response } from "express";
import type { Pool } from "pg";
import {
  DEFAULT_SHARED_REPORT_SPREADSHEET_ID,
  DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
  LEAVE_SHEET_TAB_MAIN,
} from "../src/utils/leaveGoogleSheetFormatter";
import {
  getSharedPgPool,
  requireAppAuth,
  resolvePgRequestActor,
  sanitizePublicServerError,
} from "./postgresSync";
import { validateAppsScriptUrl } from "./weeklyRosterStore";

export interface LeaveSheetAppsScriptConfigState {
  hasAppsScriptUrl: boolean;
  appsScriptUrl: string;
  canEditConfig: boolean;
  lastSyncedAt?: string;
  lastSyncUrl?: string;
  updatedAtMs?: number;
  updatedByName?: string;
}

interface LeaveSheetStoreData {
  appsScriptUrl: string;
  lastSyncedAt?: string;
  lastSyncUrl?: string;
  updatedAtMs: number;
  updatedById?: string;
  updatedByName?: string;
}

const FILE_STORE_PATH = path.join(os.tmpdir(), "cls-leave-sheet-config.json");
const ALLOWED_APPS_SCRIPT_HOSTS = new Set([
  "script.google.com",
  "script.googleusercontent.com",
]);

let fileStoreCache: LeaveSheetStoreData | null = null;
let fileStoreQueue: Promise<unknown> = Promise.resolve();
let pgSchemaReady: Promise<void> | null = null;

function createDefaultStore(): LeaveSheetStoreData {
  return {
    appsScriptUrl: String(process.env.LEAVE_SHEET_APPS_SCRIPT_URL || "").trim(),
    updatedAtMs: 0,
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
          updated_by_name TEXT
        );
      `);
    })().catch((err) => {
      pgSchemaReady = null;
      throw err;
    });
  }
  await pgSchemaReady;
}

async function loadStoreState(pool: Pool | null): Promise<LeaveSheetStoreData> {
  if (!pool) {
    return loadFileStore();
  }
  await ensurePgSchema(pool);
  const res = await pool.query<{
    apps_script_url: string;
    last_synced_at: string | null;
    last_sync_url: string | null;
    updated_at_ms: string | number;
    updated_by_id: string | null;
    updated_by_name: string | null;
  }>(
    `SELECT apps_script_url, last_synced_at, last_sync_url, updated_at_ms, updated_by_id, updated_by_name
     FROM his_leave_sheet_config
     WHERE id = 'default'
     LIMIT 1`
  );
  if (res.rows.length === 0) {
    return createDefaultStore();
  }
  const row = res.rows[0];
  return {
    appsScriptUrl:
      row.apps_script_url ||
      String(process.env.LEAVE_SHEET_APPS_SCRIPT_URL || "").trim(),
    lastSyncedAt: row.last_synced_at || undefined,
    lastSyncUrl: row.last_sync_url || undefined,
    updatedAtMs: Number(row.updated_at_ms) || 0,
    updatedById: row.updated_by_id || undefined,
    updatedByName: row.updated_by_name || undefined,
  };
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
      return updated;
    });
  }
  await ensurePgSchema(pool);
  const current = await loadStoreState(pool);
  const updated = updater(current);
  await pool.query(
    `INSERT INTO his_leave_sheet_config (
      id, apps_script_url, last_synced_at, last_sync_url, updated_at_ms, updated_by_id, updated_by_name
    ) VALUES ('default', $1, $2, $3, $4, $5, $6)
    ON CONFLICT (id) DO UPDATE SET
      apps_script_url = EXCLUDED.apps_script_url,
      last_synced_at = EXCLUDED.last_synced_at,
      last_sync_url = EXCLUDED.last_sync_url,
      updated_at_ms = EXCLUDED.updated_at_ms,
      updated_by_id = EXCLUDED.updated_by_id,
      updated_by_name = EXCLUDED.updated_by_name`,
    [
      updated.appsScriptUrl,
      updated.lastSyncedAt ?? null,
      updated.lastSyncUrl ?? null,
      updated.updatedAtMs,
      updated.updatedById ?? null,
      updated.updatedByName ?? null,
    ]
  );
  return updated;
}

async function resolveLeaveSheetActor(req: Request): Promise<{
  actorId: string;
  actorName: string;
  canEditConfig: boolean;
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

export function registerLeaveSheetRoutes(app: Express): void {
  app.get("/api/leave-sheet/config", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveLeaveSheetActor(req);
      const pool = getSharedPgPool();
      const state = await loadStoreState(pool);
      const data: LeaveSheetAppsScriptConfigState = {
        hasAppsScriptUrl: Boolean(state.appsScriptUrl),
        appsScriptUrl: actor.canEditConfig ? state.appsScriptUrl : "",
        canEditConfig: actor.canEditConfig,
        lastSyncedAt: state.lastSyncedAt,
        lastSyncUrl: state.lastSyncUrl,
        updatedAtMs: state.updatedAtMs || undefined,
        updatedByName: state.updatedByName,
      };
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
      const saved = await saveStoreState(pool, (current) => ({
        ...current,
        appsScriptUrl: check.normalizedUrl,
        updatedAtMs: now,
        updatedById: actor.actorId,
        updatedByName: actor.actorName,
      }));

      const data: LeaveSheetAppsScriptConfigState = {
        hasAppsScriptUrl: Boolean(saved.appsScriptUrl),
        appsScriptUrl: saved.appsScriptUrl,
        canEditConfig: actor.canEditConfig,
        lastSyncedAt: saved.lastSyncedAt,
        lastSyncUrl: saved.lastSyncUrl,
        updatedAtMs: saved.updatedAtMs,
        updatedByName: saved.updatedByName,
      };
      res.json({ success: true, data });
    } catch (err) {
      sendError(res, err, "Không thể lưu cấu hình Google Apps Script.");
    }
  });

  app.post("/api/leave-sheet/sync", requireAppAuth, async (req: Request, res: Response) => {
    try {
      await resolveLeaveSheetActor(req);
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

      const syncedAtIso = new Date().toISOString();
      await saveStoreState(pool, (current) => ({
        ...current,
        lastSyncedAt: syncedAtIso,
        lastSyncUrl: syncResult.spreadsheetUrl,
      }));

      res.json({
        success: true,
        data: {
          ...syncResult,
          syncedAtIso,
        },
      });
    } catch (err) {
      sendError(res, err, "Không thể đẩy dữ liệu lên Google Sheet qua Apps Script.");
    }
  });
}
