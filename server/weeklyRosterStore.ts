import fs from "fs";
import os from "os";
import path from "path";
import type { Express, Request, Response } from "express";
import type { Pool } from "pg";
import { markFallbackWrite } from "./dbSyncSignal";
import type {
  WeeklyRosterConfigState,
  WeeklyRosterDayUpdate,
  WeeklyRosterOverrideEntry,
  WeeklyRosterSubmitPayload,
} from "../src/types/weeklyRoster";
import {
  applyOverridesToParsedSheet,
  buildWeeklyRosterGvizUrl,
  buildWeeklyRosterSheetNameCandidates,
  formatWeeklyRosterSheetName,
  matchActualSheetTabName,
  normalizeRosterNameKey,
  normalizeRosterShiftCode,
  parseGvizResponseText,
  WEEKLY_ROSTER_SPREADSHEET_ID,
} from "../src/utils/weeklyRosterEngine";
import {
  getSharedPgPool,
  onActivePoolSwitched,
  requireAppAuth,
  resolvePgRequestActor,
  sanitizePublicServerError,
} from "./postgresSync";

interface WeeklyRosterStoreData {
  appsScriptUrl: string;
  updatedAtMs: number;
  updatedById?: string;
  updatedByName?: string;
  overrides: Record<string, WeeklyRosterOverrideEntry>;
}

const FILE_STORE_PATH = path.join(os.tmpdir(), "cls-weekly-roster-store.json");
let fileStoreCache: WeeklyRosterStoreData | null = null;
let fileStoreQueue: Promise<unknown> = Promise.resolve();
let pgSchemaReady: Promise<void> | null = null;
onActivePoolSwitched(() => {
  pgSchemaReady = null;
});

function createDefaultStore(): WeeklyRosterStoreData {
  return {
    appsScriptUrl: String(process.env.WEEKLY_ROSTER_APPS_SCRIPT_URL || "").trim(),
    updatedAtMs: 0,
    overrides: {},
  };
}

function loadFileStore(): WeeklyRosterStoreData {
  if (fileStoreCache) return fileStoreCache;
  try {
    if (fs.existsSync(FILE_STORE_PATH)) {
      const raw = fs.readFileSync(FILE_STORE_PATH, "utf8");
      const parsed = JSON.parse(raw) as Partial<WeeklyRosterStoreData>;
      fileStoreCache = {
        appsScriptUrl:
          typeof parsed.appsScriptUrl === "string"
            ? parsed.appsScriptUrl
            : String(process.env.WEEKLY_ROSTER_APPS_SCRIPT_URL || "").trim(),
        updatedAtMs: Number(parsed.updatedAtMs) || 0,
        updatedById: typeof parsed.updatedById === "string" ? parsed.updatedById : undefined,
        updatedByName: typeof parsed.updatedByName === "string" ? parsed.updatedByName : undefined,
        overrides:
          parsed.overrides && typeof parsed.overrides === "object" ? parsed.overrides : {},
      };
      return fileStoreCache;
    }
  } catch {
    // recreate cleanly if corrupted
  }
  fileStoreCache = createDefaultStore();
  return fileStoreCache;
}

function persistFileStore(data: WeeklyRosterStoreData): void {
  fileStoreCache = data;
  try {
    const tmp = `${FILE_STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
    fs.renameSync(tmp, FILE_STORE_PATH);
  } catch (err) {
    console.warn("[WeeklyRosterStore] Could not write file store:", (err as Error)?.message);
  }
}

async function runSerializedFileTx<T>(fn: (store: WeeklyRosterStoreData) => T): Promise<T> {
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
        CREATE TABLE IF NOT EXISTS his_weekly_roster_state (
          id TEXT PRIMARY KEY,
          apps_script_url TEXT NOT NULL DEFAULT '',
          updated_at_ms BIGINT NOT NULL DEFAULT 0,
          updated_by_id TEXT,
          updated_by_name TEXT,
          overrides JSONB NOT NULL DEFAULT '{}'::jsonb
        );
      `);
    })().catch((err) => {
      pgSchemaReady = null;
      throw err;
    });
  }
  await pgSchemaReady;
}

export async function ensureWeeklyRosterSchemaOnPool(pool: Pool): Promise<void> {
  pgSchemaReady = null;
  await ensurePgSchema(pool);
}

async function loadStoreState(pool: Pool | null): Promise<WeeklyRosterStoreData> {
  if (!pool) {
    return loadFileStore();
  }
  await ensurePgSchema(pool);
  const res = await pool.query<{
    apps_script_url: string;
    updated_at_ms: string | number;
    updated_by_id: string | null;
    updated_by_name: string | null;
    overrides: Record<string, WeeklyRosterOverrideEntry> | null;
  }>(
    `SELECT apps_script_url, updated_at_ms, updated_by_id, updated_by_name, overrides
     FROM his_weekly_roster_state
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
      String(process.env.WEEKLY_ROSTER_APPS_SCRIPT_URL || "").trim(),
    updatedAtMs: Number(row.updated_at_ms) || 0,
    updatedById: row.updated_by_id || undefined,
    updatedByName: row.updated_by_name || undefined,
    overrides:
      row.overrides && typeof row.overrides === "object" ? row.overrides : {},
  };
}

async function saveStoreState(
  pool: Pool | null,
  updater: (current: WeeklyRosterStoreData) => WeeklyRosterStoreData
): Promise<WeeklyRosterStoreData> {
  if (!pool) {
    return runSerializedFileTx((store) => {
      const updated = updater(store);
      store.appsScriptUrl = updated.appsScriptUrl;
      store.updatedAtMs = updated.updatedAtMs;
      store.updatedById = updated.updatedById;
      store.updatedByName = updated.updatedByName;
      store.overrides = updated.overrides;
      return updated;
    });
  }
  await ensurePgSchema(pool);
  const current = await loadStoreState(pool);
  const updated = updater(current);
  await pool.query(
    `INSERT INTO his_weekly_roster_state (
      id, apps_script_url, updated_at_ms, updated_by_id, updated_by_name, overrides
    ) VALUES ('default', $1, $2, $3, $4, $5::jsonb)
    ON CONFLICT (id) DO UPDATE SET
      apps_script_url = EXCLUDED.apps_script_url,
      updated_at_ms = EXCLUDED.updated_at_ms,
      updated_by_id = EXCLUDED.updated_by_id,
      updated_by_name = EXCLUDED.updated_by_name,
      overrides = EXCLUDED.overrides`,
    [
      updated.appsScriptUrl,
      updated.updatedAtMs,
      updated.updatedById ?? null,
      updated.updatedByName ?? null,
      JSON.stringify(updated.overrides || {}),
    ]
  );
  markFallbackWrite("weekly_roster", "his_weekly_roster_state");
  return updated;
}

const ALLOWED_APPS_SCRIPT_HOSTS = new Set([
  "script.google.com",
  "script.googleusercontent.com",
]);

export function validateAppsScriptUrl(
  rawUrl: unknown
): { valid: true; normalizedUrl: string } | { valid: false; error: string } {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    return { valid: true, normalizedUrl: "" };
  }
  if (/[\u0000-\u001F\u007F\s]/.test(trimmed)) {
    return {
      valid: false,
      error: "URL Google Apps Script không được chứa khoảng trắng hoặc ký tự điều khiển.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: "Định dạng URL Google Apps Script không hợp lệ." };
  }
  if (parsed.protocol !== "https:") {
    return { valid: false, error: "URL Google Apps Script bắt buộc phải dùng giao thức HTTPS." };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: "URL Google Apps Script không hợp lệ." };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_APPS_SCRIPT_HOSTS.has(hostname)) {
    return {
      valid: false,
      error: "Chỉ chấp nhận URL Web App chính thức từ script.google.com.",
    };
  }
  if (
    hostname === "script.google.com" &&
    !/^\/(?:a\/[^/]+\/)?macros\/s\/[a-zA-Z0-9_-]{10,}\/exec\/?$/.test(parsed.pathname)
  ) {
    return {
      valid: false,
      error: "URL Apps Script phải có dạng https://script.google.com/macros/s/.../exec",
    };
  }
  return { valid: true, normalizedUrl: parsed.toString() };
}

function makeOverrideKey(sheetName: string, employeeName: string, department?: string): string {
  const deptNorm = normalizeRosterNameKey(department);
  return deptNorm
    ? `${sheetName.trim()}::${deptNorm}::${normalizeRosterNameKey(employeeName)}`
    : `${sheetName.trim()}::${normalizeRosterNameKey(employeeName)}`;
}

function parseYearMonthFromSheetName(sheetName: string): { year: number; month: number } {
  const match = sheetName.match(/(\d{1,2})\s*[./-]\s*(20\d{2})/);
  if (match) {
    const month = Math.min(12, Math.max(1, Number.parseInt(match[1], 10)));
    const year = Math.min(2100, Math.max(2020, Number.parseInt(match[2], 10)));
    return { year, month };
  }
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

function validateSubmitPayload(
  raw: unknown
): { valid: true; payload: WeeklyRosterSubmitPayload } | { valid: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, error: "Dữ liệu đăng ký không hợp lệ." };
  }
  const obj = raw as Record<string, unknown>;
  const sheetName = String(obj.sheetName || "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim();
  const employeeName = String(obj.employeeName || "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim();
  const department =
    obj.department !== undefined && obj.department !== null
      ? String(obj.department).replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 120)
      : undefined;
  const note =
    obj.note !== undefined && obj.note !== null
      ? String(obj.note).replace(/[\u0000-\u001F\u007F]/g, "").trim()
      : undefined;

  if (!sheetName || sheetName.length > 60) {
    return { valid: false, error: "Tên sheet tháng/năm không hợp lệ." };
  }
  if (!employeeName || employeeName.length > 120) {
    return { valid: false, error: "Vui lòng chọn Họ và tên nhân viên hợp lệ." };
  }
  if (note !== undefined && note.length > 500) {
    return { valid: false, error: "Ghi chú không được vượt quá 500 ký tự." };
  }
  if (!Array.isArray(obj.updates) || obj.updates.length === 0 || obj.updates.length > 31) {
    return { valid: false, error: "Danh sách ngày đăng ký không hợp lệ." };
  }

  const normalizedUpdates: WeeklyRosterDayUpdate[] = [];
  for (const item of obj.updates) {
    if (!item || typeof item !== "object") {
      return { valid: false, error: "Cấu trúc ngày cập nhật không hợp lệ." };
    }
    const dayInt = Number.parseInt(String((item as { day?: unknown }).day || ""), 10);
    if (!Number.isInteger(dayInt) || dayInt < 1 || dayInt > 31) {
      return { valid: false, error: "Số ngày trong tháng phải nằm trong khoảng 01–31." };
    }
    const code = normalizeRosterShiftCode(String((item as { code?: unknown }).code ?? ""));
    if (code.length > 12) {
      return { valid: false, error: "Ký hiệu lịch làm việc quá dài." };
    }
    normalizedUpdates.push({
      day: String(dayInt).padStart(2, "0"),
      code,
    });
  }

  return {
    valid: true,
    payload: {
      sheetName,
      employeeName,
      ...(department ? { department } : {}),
      updates: normalizedUpdates,
      ...(note !== undefined ? { note } : {}),
    },
  };
}

function formatSafeAppsScriptError(
  err: unknown,
  fallback = "Không thể đồng bộ trực tiếp lên Google Sheet qua Apps Script."
): string {
  const errName = typeof (err as { name?: unknown })?.name === "string" ? (err as { name: string }).name : "";
  const rawMsg =
    typeof (err as { message?: unknown })?.message === "string"
      ? (err as { message: string }).message.trim()
      : String(err || "").trim();
  const lower = rawMsg.toLowerCase();

  if (errName === "TimeoutError" || errName === "AbortError" || lower.includes("aborted") || lower.includes("timeout")) {
    return "Quá thời gian chờ Google Apps Script phản hồi (timeout). Vui lòng thử lại hoặc lưu ít nhân sự hơn mỗi lần.";
  }
  if (lower.includes("fetch failed") || lower.includes("enotfound") || lower.includes("econnreset") || lower.includes("etimedout")) {
    return "Không thể kết nối mạng tới Google Apps Script. Vui lòng thử lại sau ít giây.";
  }

  // Never expose Apps Script deployment URLs or tokens back to client
  const scrubbed = rawMsg.replace(/https?:\/\/\S+/gi, "[URL]").trim();
  if (!scrubbed) return fallback;

  if (
    scrubbed.startsWith("Apps Script") ||
    scrubbed.startsWith("Google Apps Script") ||
    scrubbed.startsWith("Chưa cấu hình URL Apps Script") ||
    scrubbed.startsWith("URL Apps Script") ||
    scrubbed.includes("Không tìm thấy") ||
    scrubbed.includes("Bất kỳ ai") ||
    scrubbed.includes("cột ngày")
  ) {
    return scrubbed.slice(0, 260);
  }

  return `${fallback} (${scrubbed.slice(0, 160)})`;
}

function isRetryableAppsScriptError(err: unknown): boolean {
  const errName = typeof (err as { name?: unknown })?.name === "string" ? (err as { name: string }).name : "";
  const msg =
    typeof (err as { message?: unknown })?.message === "string"
      ? (err as { message: string }).message.toLowerCase()
      : "";
  if (errName === "TimeoutError" || errName === "AbortError") return true;
  if (msg.includes("http 429") || msg.includes("http 500") || msg.includes("http 502") || msg.includes("http 503") || msg.includes("http 504")) {
    return true;
  }
  if (msg.includes("fetch failed") || msg.includes("econnreset") || msg.includes("timeout")) {
    return true;
  }
  return false;
}

async function postToAppsScriptSafelyOnce(
  appsScriptUrl: string,
  payload: WeeklyRosterSubmitPayload
): Promise<{ success: boolean; message?: string; raw?: unknown }> {
  const urlCheck = validateAppsScriptUrl(appsScriptUrl);
  if (urlCheck.valid === false) {
    throw new Error(urlCheck.error);
  }
  if (!urlCheck.normalizedUrl) {
    throw new Error("Chưa cấu hình URL Apps Script.");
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
      signal: AbortSignal.timeout(25000),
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
    try {
      const parsed = JSON.parse(text) as {
        success?: boolean;
        error?: string;
        message?: string;
        updatedCount?: number;
      };
      if (parsed && parsed.success === false) {
        throw new Error(parsed.error || "Google Apps Script từ chối cập nhật dữ liệu.");
      }
      if (
        typeof parsed?.updatedCount === "number" &&
        parsed.updatedCount === 0 &&
        payload.updates.length > 0
      ) {
        throw new Error(
          "Apps Script không tìm thấy cột ngày (01–31) để điền ký tự. Vui lòng sao chép mã Apps Script mới trong Cài đặt kết nối và triển khai lại phiên bản mới."
        );
      }
      return {
        success: true,
        message: parsed?.message,
        raw: parsed,
      };
    } catch (err) {
      if (err instanceof SyntaxError) {
        if (text.toLowerCase().includes("<!doctype html") || text.toLowerCase().includes("servicelogin")) {
          throw new Error(
            "Apps Script đang yêu cầu đăng nhập Google. Vui lòng triển khai lại với quyền 'Bất kỳ ai (Anyone)'."
          );
        }
        return { success: true };
      }
      throw err;
    }
  }

  throw new Error("Google Apps Script chuyển hướng quá nhiều lần.");
}

const SHEET_TAB_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedSheetTabs: { tabs: string[]; fetchedAtMs: number } | null = null;

async function fetchAvailableGoogleSheetTabs(forceRefresh = false): Promise<string[]> {
  const now = Date.now();
  if (!forceRefresh && cachedSheetTabs && now - cachedSheetTabs.fetchedAtMs < SHEET_TAB_CACHE_TTL_MS) {
    return cachedSheetTabs.tabs;
  }
  try {
    const htmlUrl = `https://docs.google.com/spreadsheets/d/${WEEKLY_ROSTER_SPREADSHEET_ID}/htmlview`;
    const res = await fetch(htmlUrl, {
      method: "GET",
      signal: AbortSignal.timeout(5000),
      headers: { Accept: "text/html" },
    });
    if (!res.ok) return cachedSheetTabs?.tabs || [];
    const html = await res.text();
    const tabs: string[] = [];
    const seen = new Set<string>();
    const re = /items\.push\(\{name:\s*"((?:\\.|[^"\\])*)"/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
      let decoded = match[1];
      try {
        decoded = JSON.parse(`"${match[1]}"`) as string;
      } catch {
        // keep raw matched string
      }
      if (decoded && !seen.has(decoded)) {
        seen.add(decoded);
        tabs.push(decoded);
      }
    }
    if (tabs.length > 0) {
      cachedSheetTabs = { tabs, fetchedAtMs: now };
      return tabs;
    }
  } catch {
    // Non-fatal: fallback to candidate matching
  }
  return cachedSheetTabs?.tabs || [];
}

async function resolveActualGoogleSheetTab(
  requestedSheetName: string,
  forceRefresh = false
): Promise<{ actualTabName: string | null; availableTabs: string[] }> {
  const tabs = await fetchAvailableGoogleSheetTabs(forceRefresh);
  if (tabs.length === 0) {
    return { actualTabName: requestedSheetName, availableTabs: [] };
  }
  const matched = matchActualSheetTabName(requestedSheetName, tabs);
  return { actualTabName: matched, availableTabs: tabs };
}

function isSheetNotFoundError(err: unknown): boolean {
  const msg =
    typeof (err as { message?: unknown })?.message === "string"
      ? (err as { message: string }).message.toLowerCase()
      : "";
  return msg.includes("không tìm thấy sheet");
}

async function postToAppsScriptSafely(
  appsScriptUrl: string,
  payload: WeeklyRosterSubmitPayload
): Promise<{ success: boolean; message?: string; raw?: unknown }> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (name: string | null | undefined) => {
    const clean = String(name || "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      candidates.push(clean);
    }
  };

  // Prefer the real Google Sheet tab name (e.g., "Tháng 1.2027" for "Tháng 01.2027")
  const resolved = await resolveActualGoogleSheetTab(payload.sheetName);
  addCandidate(resolved.actualTabName);
  for (const c of buildWeeklyRosterSheetNameCandidates(payload.sheetName)) {
    addCandidate(c);
  }

  let lastError: unknown;
  for (let ci = 0; ci < candidates.length; ci++) {
    const sheetNameCandidate = candidates[ci];
    const effectivePayload: WeeklyRosterSubmitPayload =
      sheetNameCandidate === payload.sheetName
        ? payload
        : { ...payload, sheetName: sheetNameCandidate };

    const maxAttempts = 2;
    let tryNextCandidate = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await postToAppsScriptSafelyOnce(appsScriptUrl, effectivePayload);
      } catch (err) {
        lastError = err;
        if (isSheetNotFoundError(err) && ci + 1 < candidates.length) {
          tryNextCandidate = true;
          break;
        }
        if (attempt < maxAttempts && isRetryableAppsScriptError(err)) {
          await new Promise((r) => setTimeout(r, 450 * attempt));
          continue;
        }
        throw err;
      }
    }
    if (!tryNextCandidate) {
      break;
    }
  }
  throw lastError;
}

async function resolveWeeklyRosterActor(req: Request): Promise<{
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

function normalizeRosterActorName(name: string): string {
  return String(name || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function sendError(res: Response, err: unknown, fallback: string) {
  const statusCode =
    typeof (err as { statusCode?: number })?.statusCode === "number"
      ? (err as { statusCode: number }).statusCode
      : 500;
  if (statusCode >= 500) {
    console.error("[WeeklyRosterStore] Error:", err);
  }
  res.status(statusCode).json({
    success: false,
    error: sanitizePublicServerError(err, fallback),
  });
}

export async function listWeeklyRosterOverridesForServer(
  sheetName?: string
): Promise<WeeklyRosterOverrideEntry[]> {
  const pool = getSharedPgPool();
  const state = await loadStoreState(pool);
  const values = Object.values(state.overrides || {});
  const filtered = sheetName ? values.filter((ov) => ov.sheetName === sheetName) : values;
  return filtered.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
}

export function registerWeeklyRosterRoutes(app: Express): void {
  app.get("/api/weekly-roster/config", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveWeeklyRosterActor(req);
      const pool = getSharedPgPool();
      const state = await loadStoreState(pool);
      const data: WeeklyRosterConfigState = {
        hasAppsScriptUrl: Boolean(state.appsScriptUrl),
        appsScriptUrl: actor.canEditConfig ? state.appsScriptUrl : "",
        canEditConfig: actor.canEditConfig,
        updatedAtMs: state.updatedAtMs || undefined,
        updatedByName: state.updatedByName,
      };
      res.json({ success: true, data });
    } catch (err) {
      sendError(res, err, "Không thể tải cấu hình kết nối Google Sheet.");
    }
  });

  app.put("/api/weekly-roster/config", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveWeeklyRosterActor(req);
      if (!actor.canEditConfig) {
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hoặc Lãnh đạo khoa mới có quyền thay đổi Apps Script URL.",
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
      const data: WeeklyRosterConfigState = {
        hasAppsScriptUrl: Boolean(saved.appsScriptUrl),
        appsScriptUrl: saved.appsScriptUrl,
        canEditConfig: actor.canEditConfig,
        updatedAtMs: saved.updatedAtMs,
        updatedByName: saved.updatedByName,
      };
      res.json({ success: true, data });
    } catch (err) {
      sendError(res, err, "Không thể lưu cấu hình Apps Script URL.");
    }
  });

  app.get("/api/weekly-roster/sheet", requireAppAuth, async (req: Request, res: Response) => {
    try {
      await resolveWeeklyRosterActor(req);
      const now = new Date();
      const rawSheetName = String(
        req.query.sheetName ||
          formatWeeklyRosterSheetName(
            Number(req.query.year) || now.getFullYear(),
            Number(req.query.month) || now.getMonth() + 1
          )
      )
        .replace(/[\u0000-\u001F\u007F]/g, "")
        .trim();

      if (!rawSheetName || rawSheetName.length > 60) {
        return res.status(400).json({
          success: false,
          error: "Tên tab tháng/năm trên Google Sheet không hợp lệ.",
        });
      }

      const derived = parseYearMonthFromSheetName(rawSheetName);
      const year = Math.min(2100, Math.max(2020, Number(req.query.year) || derived.year));
      const month = Math.min(12, Math.max(1, Number(req.query.month) || derived.month));

      let { actualTabName, availableTabs } = await resolveActualGoogleSheetTab(rawSheetName);
      if (!actualTabName && availableTabs.length > 0) {
        // Retry once bypassing cache in case a new monthly tab was just created in Google Sheet
        ({ actualTabName, availableTabs } = await resolveActualGoogleSheetTab(rawSheetName, true));
      }
      if (!actualTabName && availableTabs.length > 0) {
        return res.status(404).json({
          success: false,
          error: `Không tìm thấy sheet "${rawSheetName}" trong bảng tính Google Sheet (Hiện có: ${availableTabs.join(", ")}).`,
        });
      }

      const gvizUrl = buildWeeklyRosterGvizUrl(actualTabName || rawSheetName);
      const response = await fetch(gvizUrl, {
        method: "GET",
        signal: AbortSignal.timeout(12000),
        headers: {
          Accept: "application/json, text/plain, */*",
        },
      });
      if (!response.ok) {
        return res.status(502).json({
          success: false,
          error: `Google Sheet phản hồi lỗi HTTP ${response.status}.`,
        });
      }
      const rawText = await response.text();
      const parsed = parseGvizResponseText({
        rawText,
        sheetName: rawSheetName,
        year,
        month,
      });

      const pool = getSharedPgPool();
      const store = await loadStoreState(pool);
      const overridesForSheet = Object.values(store.overrides || {}).filter(
        (ov) => ov.sheetName === rawSheetName
      );
      const mergedSheet = applyOverridesToParsedSheet(parsed, overridesForSheet);

      res.json({
        success: true,
        data: {
          sheet: mergedSheet,
          hasAppsScriptUrl: Boolean(store.appsScriptUrl),
          overridesForSheet,
        },
      });
    } catch (err) {
      const msg = (err as Error)?.message || "";
      if (msg.includes("Không tìm thấy sheet") || msg.includes("Không thể tải sheet")) {
        return res.status(404).json({ success: false, error: msg });
      }
      sendError(res, err, "Không thể tải dữ liệu Lịch làm việc từ Google Sheet.");
    }
  });

  app.post("/api/weekly-roster/submit", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveWeeklyRosterActor(req);
      const validation = validateSubmitPayload(req.body);
      if (validation.valid === false) {
        return res.status(400).json({ success: false, error: validation.error });
      }

      const payload = validation.payload;
      if (
        !actor.canEditConfig &&
        normalizeRosterActorName(payload.employeeName) !== normalizeRosterActorName(actor.actorName)
      ) {
        return res.status(403).json({
          success: false,
          error: "Bạn chỉ có quyền đăng ký lịch làm việc của chính mình. Quản trị viên hoặc Lãnh đạo khoa mới được chỉnh sửa lịch của nhân sự khác.",
        });
      }
      const pool = getSharedPgPool();
      const store = await loadStoreState(pool);

      let syncedToGoogleSheet = false;
      if (store.appsScriptUrl) {
        try {
          await postToAppsScriptSafely(store.appsScriptUrl, payload);
          syncedToGoogleSheet = true;
        } catch (syncErr) {
          console.error(
            `[WeeklyRoster] Apps Script single sync failed (${payload.sheetName} / ${payload.employeeName}):`,
            (syncErr as Error)?.message || syncErr
          );
          return res.status(502).json({
            success: false,
            error: formatSafeAppsScriptError(
              syncErr,
              "Không thể đồng bộ trực tiếp lên Google Sheet qua Apps Script."
            ),
          });
        }
      }

      const now = Date.now();
      const key = makeOverrideKey(payload.sheetName, payload.employeeName, payload.department);
      const legacyKey = makeOverrideKey(payload.sheetName, payload.employeeName);
      let savedEntry: WeeklyRosterOverrideEntry | null = null;

      await saveStoreState(pool, (current) => {
        const prev = current.overrides[key] || (legacyKey !== key ? current.overrides[legacyKey] : undefined);
        const nextDays: Record<string, string> = { ...(prev?.days || {}) };
        for (const u of payload.updates) {
          const dayKey = String(Number.parseInt(u.day, 10)).padStart(2, "0");
          if (u.code) {
            nextDays[dayKey] = u.code;
          } else {
            delete nextDays[dayKey];
          }
        }
        savedEntry = {
          sheetName: payload.sheetName,
          employeeName: payload.employeeName,
          ...(payload.department ? { department: payload.department } : prev?.department ? { department: prev.department } : {}),
          days: nextDays,
          note: payload.note !== undefined ? payload.note : prev?.note,
          updatedAtMs: now,
          updatedById: actor.actorId,
          updatedByName: actor.actorName,
          syncedToGoogleSheet,
        };
        return {
          ...current,
          overrides: {
            ...current.overrides,
            [key]: savedEntry,
          },
        };
      });

      res.json({
        success: true,
        data: {
          syncedToGoogleSheet,
          mode: syncedToGoogleSheet ? "google_sheet_synced" : "local_saved",
          override: savedEntry,
        },
      });
    } catch (err) {
      sendError(res, err, "Không thể lưu đăng ký lịch làm việc tuần.");
    }
  });

  app.post("/api/weekly-roster/submit-batch", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveWeeklyRosterActor(req);
      if (!actor.canEditConfig) {
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hoặc Lãnh đạo khoa mới có quyền cập nhật hàng loạt lịch làm việc.",
        });
      }
      const rawItems = (req.body as { items?: unknown })?.items;
      if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 200) {
        return res.status(400).json({
          success: false,
          error: "Danh sách cập nhật hàng loạt không hợp lệ (1–200 nhân sự).",
        });
      }

      const validatedPayloads: WeeklyRosterSubmitPayload[] = [];
      for (const rawItem of rawItems) {
        const validation = validateSubmitPayload(rawItem);
        if (validation.valid === false) {
          return res.status(400).json({ success: false, error: validation.error });
        }
        validatedPayloads.push(validation.payload);
      }

      const pool = getSharedPgPool();
      const store = await loadStoreState(pool);

      let syncedToGoogleSheet = false;
      const payloadsToPersist: WeeklyRosterSubmitPayload[] = [];
      let batchSyncError: { message: string; failedEmployee: string; syncedCount: number } | null = null;

      if (store.appsScriptUrl) {
        for (let i = 0; i < validatedPayloads.length; i++) {
          const payload = validatedPayloads[i];
          try {
            await postToAppsScriptSafely(store.appsScriptUrl, payload);
            payloadsToPersist.push(payload);
            if (i + 1 < validatedPayloads.length) {
              await new Promise((r) => setTimeout(r, 120));
            }
          } catch (syncErr) {
            const safeMsg = formatSafeAppsScriptError(
              syncErr,
              "Không thể đồng bộ hàng loạt lên Google Sheet qua Apps Script."
            );
            console.error(
              `[WeeklyRoster] Apps Script batch sync failed (${i + 1}/${validatedPayloads.length}, ${payload.sheetName} / ${payload.employeeName}):`,
              (syncErr as Error)?.message || syncErr
            );
            batchSyncError = {
              message: safeMsg,
              failedEmployee: payload.employeeName,
              syncedCount: payloadsToPersist.length,
            };
            break;
          }
        }
        syncedToGoogleSheet = !batchSyncError;
      } else {
        payloadsToPersist.push(...validatedPayloads);
      }

      const now = Date.now();
      const savedOverrides: WeeklyRosterOverrideEntry[] = [];

      if (payloadsToPersist.length > 0) {
        await saveStoreState(pool, (current) => {
          const nextOverrides = { ...current.overrides };
          for (const payload of payloadsToPersist) {
            const key = makeOverrideKey(payload.sheetName, payload.employeeName, payload.department);
            const legacyKey = makeOverrideKey(payload.sheetName, payload.employeeName);
            const prev = nextOverrides[key] || (legacyKey !== key ? nextOverrides[legacyKey] : undefined);
            const nextDays: Record<string, string> = { ...(prev?.days || {}) };
            for (const u of payload.updates) {
              const dayKey = String(Number.parseInt(u.day, 10)).padStart(2, "0");
              if (u.code) {
                nextDays[dayKey] = u.code;
              } else {
                delete nextDays[dayKey];
              }
            }
            const entry: WeeklyRosterOverrideEntry = {
              sheetName: payload.sheetName,
              employeeName: payload.employeeName,
              ...(payload.department ? { department: payload.department } : prev?.department ? { department: prev.department } : {}),
              days: nextDays,
              note: payload.note !== undefined ? payload.note : prev?.note,
              updatedAtMs: now,
              updatedById: actor.actorId,
              updatedByName: actor.actorName,
              syncedToGoogleSheet: Boolean(store.appsScriptUrl),
            };
            nextOverrides[key] = entry;
            savedOverrides.push(entry);
          }
          return {
            ...current,
            overrides: nextOverrides,
          };
        });
      }

      if (batchSyncError) {
        const prefix =
          batchSyncError.syncedCount > 0
            ? `Đã đồng bộ ${batchSyncError.syncedCount}/${validatedPayloads.length} nhân sự. Lỗi tại ${batchSyncError.failedEmployee}: `
            : `Lỗi tại ${batchSyncError.failedEmployee}: `;
        return res.status(502).json({
          success: false,
          error: `${prefix}${batchSyncError.message}`,
          partialSyncedCount: batchSyncError.syncedCount,
        });
      }

      res.json({
        success: true,
        data: {
          syncedToGoogleSheet,
          mode: syncedToGoogleSheet ? "google_sheet_synced" : "local_saved",
          totalEmployees: savedOverrides.length,
          overrides: savedOverrides,
        },
      });
    } catch (err) {
      sendError(res, err, "Không thể lưu hàng loạt lịch làm việc.");
    }
  });

  app.post("/api/weekly-roster/reset", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveWeeklyRosterActor(req);
      if (!actor.canEditConfig) {
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hoặc Lãnh đạo khoa mới có quyền khôi phục dữ liệu gốc của bảng lịch.",
        });
      }
      const rawSheetName = String((req.body as { sheetName?: unknown })?.sheetName || "")
        .replace(/[\u0000-\u001F\u007F]/g, "")
        .trim();

      if (!rawSheetName || rawSheetName.length > 60) {
        return res.status(400).json({
          success: false,
          error: "Tên tab tháng/năm trên Google Sheet không hợp lệ.",
        });
      }

      const pool = getSharedPgPool();
      let removedCount = 0;

      await saveStoreState(pool, (current) => {
        const nextOverrides: Record<string, WeeklyRosterOverrideEntry> = {};
        for (const [k, entry] of Object.entries(current.overrides || {})) {
          if (entry && entry.sheetName === rawSheetName) {
            removedCount += 1;
          } else if (entry) {
            nextOverrides[k] = entry;
          }
        }
        return {
          ...current,
          overrides: nextOverrides,
        };
      });

      res.json({
        success: true,
        data: {
          sheetName: rawSheetName,
          removedCount,
        },
      });
    } catch (err) {
      sendError(res, err, "Không thể khôi phục dữ liệu gốc của bảng lịch.");
    }
  });

  app.post("/api/weekly-roster/sync-google", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const actor = await resolveWeeklyRosterActor(req);
      if (!actor.canEditConfig) {
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hoặc Lãnh đạo khoa mới có quyền đồng bộ bảng lịch làm việc lên Google Sheet.",
        });
      }
      const body = (req.body || {}) as {
        sheetName?: unknown;
        scope?: unknown;
        department?: unknown;
        items?: unknown;
      };

      const sheetName = String(body.sheetName || "")
        .replace(/[\u0000-\u001F\u007F]/g, "")
        .trim();
      const scope = body.scope === "month" ? "month" : body.scope === "week" ? "week" : "";
      const department = String(body.department || "CLS")
        .replace(/[\u0000-\u001F\u007F]/g, "")
        .trim()
        .slice(0, 100);

      if (!sheetName || sheetName.length > 60) {
        return res.status(400).json({
          success: false,
          error: "Tên tab tháng/năm trên Google Sheet không hợp lệ.",
        });
      }
      if (!scope) {
        return res.status(400).json({
          success: false,
          error: "Phạm vi đồng bộ phải là tuần (week) hoặc tháng (month).",
        });
      }
      if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 200) {
        return res.status(400).json({
          success: false,
          error: "Không có nhân sự phù hợp trong khoa đã chọn để đồng bộ (1–200 nhân sự).",
        });
      }

      const validatedPayloads: WeeklyRosterSubmitPayload[] = [];
      let totalCellsUpdated = 0;
      for (const rawItem of body.items) {
        const validation = validateSubmitPayload(rawItem);
        if (validation.valid === false) {
          return res.status(400).json({ success: false, error: validation.error });
        }
        if (validation.payload.sheetName !== sheetName) {
          return res.status(400).json({
            success: false,
            error: "Dữ liệu nhân sự không khớp với tháng/năm đang chọn.",
          });
        }
        totalCellsUpdated += validation.payload.updates.length;
        validatedPayloads.push(validation.payload);
      }

      const pool = getSharedPgPool();
      const store = await loadStoreState(pool);

      if (!store.appsScriptUrl) {
        return res.status(400).json({
          success: false,
          code: "APPS_SCRIPT_NOT_CONFIGURED",
          error:
            "Chưa cấu hình URL Google Apps Script Web App. Vui lòng gắn URL Apps Script trong phần Cài đặt kết nối để đồng bộ lên Google Sheet.",
        });
      }

      const succeededPayloads: WeeklyRosterSubmitPayload[] = [];
      let firstSyncError: unknown = null;
      const concurrency = 3;
      let cursor = 0;

      const worker = async () => {
        while (cursor < validatedPayloads.length) {
          const idx = cursor++;
          const payload = validatedPayloads[idx];
          try {
            await postToAppsScriptSafely(store.appsScriptUrl, payload);
            succeededPayloads.push(payload);
          } catch (err) {
            if (!firstSyncError) {
              firstSyncError = err;
            }
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, validatedPayloads.length) }, () => worker())
      );

      const now = Date.now();
      const savedOverrides: WeeklyRosterOverrideEntry[] = [];

      if (succeededPayloads.length > 0) {
        await saveStoreState(pool, (current) => {
          const nextOverrides = { ...current.overrides };
          for (const payload of succeededPayloads) {
            const key = makeOverrideKey(payload.sheetName, payload.employeeName, payload.department);
            const legacyKey = makeOverrideKey(payload.sheetName, payload.employeeName);
            const prev = nextOverrides[key] || (legacyKey !== key ? nextOverrides[legacyKey] : undefined);
            const nextDays: Record<string, string> = { ...(prev?.days || {}) };
            for (const u of payload.updates) {
              const dayKey = String(Number.parseInt(u.day, 10)).padStart(2, "0");
              if (u.code) {
                nextDays[dayKey] = u.code;
              } else {
                delete nextDays[dayKey];
              }
            }
            const entry: WeeklyRosterOverrideEntry = {
              sheetName: payload.sheetName,
              employeeName: payload.employeeName,
              ...(payload.department ? { department: payload.department } : prev?.department ? { department: prev.department } : {}),
              days: nextDays,
              note: payload.note !== undefined ? payload.note : prev?.note,
              updatedAtMs: now,
              updatedById: actor.actorId,
              updatedByName: actor.actorName,
              syncedToGoogleSheet: true,
            };
            nextOverrides[key] = entry;
            savedOverrides.push(entry);
          }
          return {
            ...current,
            overrides: nextOverrides,
          };
        });
      }

      if (firstSyncError) {
        const safeMsg = formatSafeAppsScriptError(
          firstSyncError,
          "Không thể đồng bộ lên Google Sheet qua Apps Script."
        );
        console.error(
          `[WeeklyRoster] Apps Script sync-google failed (${succeededPayloads.length}/${validatedPayloads.length}, ${sheetName}):`,
          (firstSyncError as Error)?.message || firstSyncError
        );
        return res.status(502).json({
          success: false,
          error: `Đồng bộ gián đoạn (${succeededPayloads.length}/${validatedPayloads.length} nhân sự đã ghi lên Google Sheet): ${safeMsg}`,
        });
      }

      res.json({
        success: true,
        data: {
          syncedToGoogleSheet: true,
          scope,
          department,
          sheetName,
          totalEmployees: savedOverrides.length,
          totalCellsUpdated,
          overrides: savedOverrides,
        },
      });
    } catch (err) {
      sendError(res, err, "Không thể đồng bộ lịch làm việc lên Google Sheet.");
    }
  });
}
