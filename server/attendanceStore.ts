import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import type { Express, Request, Response } from "express";
import type { Pool, PoolClient } from "pg";
import { markFallbackWrite } from "./dbSyncSignal";
import type {
  AnnualLeaveBalanceRecord,
  AttendanceAuditLogItem,
  AttendanceImportHistoryItem,
  AttendanceLeaveRequest,
  AttendancePeriodMeta,
  AttendanceRecordCell,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
} from "../src/types/attendance";
import type { ParaclinicalRoom, StaffProfile, User, UserPermissionOverrides } from "../src/types/hospital";
import {
  DEFAULT_ATTENDANCE_SYMBOLS,
  DEFAULT_ATTENDANCE_SETTINGS,
} from "../src/utils/attendanceSymbolsSeed";
import {
  extractWeightsFromRule,
  normalizeAttendanceSymbolKey,
} from "../src/utils/attendanceEngine";
import { detectExactOrOverlappingLeave } from "../src/utils/leaveDeduplication";
import {
  isValidAttendancePeriodKey,
  mergeExcludedSubsetIntoGlobalExcluded,
  mergePeriodExcludedSubsetIntoGlobalMap,
  mergeReorderedSubsetIntoGlobalOrder,
  sanitizeAttendanceExcludedStaffIds,
  sanitizeAttendanceStaffOrder,
  sanitizeExcludedStaffIdsByPeriod,
} from "../src/utils/attendanceStaffOrder";
import {
  DEFAULT_TIER_PERMISSIONS,
  isStaffInAccessScope,
  resolveEffectiveUserAccess,
  type EffectiveUserAccess,
  type ResolvedPermissions,
} from "../src/utils/rbac";
import {
  getSharedPgPool,
  onActivePoolSwitched,
  requireAppAuth,
  resolvePgRequestActor,
  sanitizePublicServerError,
} from "./postgresSync";

interface AttendanceFileStoreData {
  symbols: AttendanceSymbolRule[];
  periods: Record<string, AttendancePeriodMeta>;
  records: Record<string, AttendanceRecordCell>;
  leaveBalances: Record<string, AnnualLeaveBalanceRecord>;
  leaveRequests: Record<string, AttendanceLeaveRequest>;
  importHistory: AttendanceImportHistoryItem[];
  auditLogs: AttendanceAuditLogItem[];
  settings: AttendanceSettingsConfig;
}

const FILE_STORE_PATH = path.join(os.tmpdir(), "cls-attendance-store.json");
let fileStoreCache: AttendanceFileStoreData | null = null;
let fileStoreQueue: Promise<unknown> = Promise.resolve();
let pgAttendanceSchemaReady: Promise<void> | null = null;
onActivePoolSwitched(() => {
  pgAttendanceSchemaReady = null;
});

function createDefaultFileStore(): AttendanceFileStoreData {
  return {
    symbols: DEFAULT_ATTENDANCE_SYMBOLS.map((s) => ({ ...s, updatedAtMs: Date.now() })),
    periods: {},
    records: {},
    leaveBalances: {},
    leaveRequests: {},
    importHistory: [],
    auditLogs: [],
    settings: {
      ...DEFAULT_ATTENDANCE_SETTINGS,
      updatedAtMs: Date.now(),
    },
  };
}

function loadFileStore(): AttendanceFileStoreData {
  if (fileStoreCache) return fileStoreCache;
  try {
    if (fs.existsSync(FILE_STORE_PATH)) {
      const raw = fs.readFileSync(FILE_STORE_PATH, "utf8");
      const parsed = JSON.parse(raw) as Partial<AttendanceFileStoreData>;
      fileStoreCache = {
        symbols:
          Array.isArray(parsed.symbols) && parsed.symbols.length > 0
            ? parsed.symbols
            : DEFAULT_ATTENDANCE_SYMBOLS.map((s) => ({ ...s, updatedAtMs: Date.now() })),
        periods: parsed.periods && typeof parsed.periods === "object" ? parsed.periods : {},
        records: parsed.records && typeof parsed.records === "object" ? parsed.records : {},
        leaveBalances:
          parsed.leaveBalances && typeof parsed.leaveBalances === "object"
            ? parsed.leaveBalances
            : {},
        leaveRequests:
          parsed.leaveRequests && typeof parsed.leaveRequests === "object"
            ? parsed.leaveRequests
            : {},
        importHistory: Array.isArray(parsed.importHistory) ? parsed.importHistory : [],
        auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
        settings: parsed.settings
          ? {
              ...DEFAULT_ATTENDANCE_SETTINGS,
              ...parsed.settings,
              leavePolicy: {
                ...DEFAULT_ATTENDANCE_SETTINGS.leavePolicy,
                ...(parsed.settings.leavePolicy || {}),
              },
              calculationRules: {
                ...DEFAULT_ATTENDANCE_SETTINGS.calculationRules,
                ...(parsed.settings.calculationRules || {}),
              },
              userPermissionOverrides: parsed.settings.userPermissionOverrides || {},
              staffDisplayOrder: sanitizeAttendanceStaffOrder(parsed.settings.staffDisplayOrder),
              excludedStaffIds: sanitizeAttendanceExcludedStaffIds(parsed.settings.excludedStaffIds),
              excludedStaffIdsByPeriod: sanitizeExcludedStaffIdsByPeriod(
                parsed.settings.excludedStaffIdsByPeriod
              ),
            }
          : { ...DEFAULT_ATTENDANCE_SETTINGS, updatedAtMs: Date.now() },
      };
      return fileStoreCache;
    }
  } catch {
    // recreate cleanly if corrupted
  }
  fileStoreCache = createDefaultFileStore();
  return fileStoreCache;
}

function persistFileStore(data: AttendanceFileStoreData): void {
  fileStoreCache = data;
  try {
    const tmp = `${FILE_STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
    fs.renameSync(tmp, FILE_STORE_PATH);
  } catch (err) {
    console.warn("[AttendanceStore] Could not write file store:", (err as Error)?.message);
  }
}

async function runSerializedFileTx<T>(fn: (store: AttendanceFileStoreData) => T): Promise<T> {
  const next = fileStoreQueue.then(() => {
    const store = loadFileStore();
    const res = fn(store);
    persistFileStore(store);
    return res;
  });
  fileStoreQueue = next.catch(() => {});
  return next;
}

async function ensureAttendancePgSchema(pool: Pool): Promise<void> {
  if (!pgAttendanceSchemaReady) {
    pgAttendanceSchemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS his_attendance_symbols (
          id TEXT PRIMARY KEY,
          code TEXT NOT NULL UNIQUE,
          description TEXT NOT NULL,
          day_value_type TEXT NOT NULL DEFAULT 'full',
          category TEXT NOT NULL DEFAULT 'working',
          is_active BOOLEAN NOT NULL DEFAULT true,
          is_system_default BOOLEAN NOT NULL DEFAULT false,
          sort_order INTEGER NOT NULL DEFAULT 100,
          color_token TEXT NOT NULL DEFAULT 'slate',
          aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
          weights JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at_ms BIGINT NOT NULL DEFAULT 0
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS his_attendance_periods (
          period_key TEXT PRIMARY KEY,
          year INTEGER NOT NULL,
          month INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          hospital_name TEXT NOT NULL,
          department_title TEXT NOT NULL,
          signers JSONB NOT NULL DEFAULT '{}'::jsonb,
          version INTEGER NOT NULL DEFAULT 1,
          updated_by_id TEXT,
          updated_by_name TEXT,
          updated_at_ms BIGINT NOT NULL DEFAULT 0
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS his_attendance_records (
          id TEXT PRIMARY KEY,
          year INTEGER NOT NULL,
          month INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          day_of_month INTEGER NOT NULL,
          symbol_code TEXT NOT NULL,
          raw_symbol TEXT,
          note TEXT,
          source TEXT NOT NULL DEFAULT 'manual',
          linked_leave_request_id TEXT,
          rule_snapshot JSONB,
          version INTEGER NOT NULL DEFAULT 1,
          updated_by_id TEXT,
          updated_by_name TEXT,
          updated_at_ms BIGINT NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_his_att_rec_ym ON his_attendance_records (year, month);
        CREATE INDEX IF NOT EXISTS idx_his_att_rec_uid_y ON his_attendance_records (user_id, year);
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS his_annual_leave_balances (
          id TEXT PRIMARY KEY,
          year INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          opening_balance NUMERIC(6,2) NOT NULL DEFAULT 0,
          annual_entitlement NUMERIC(6,2) NOT NULL DEFAULT 12,
          seniority_bonus NUMERIC(6,2) NOT NULL DEFAULT 0,
          approved_adjustments NUMERIC(6,2) NOT NULL DEFAULT 0,
          eligible_carry_over NUMERIC(6,2) NOT NULL DEFAULT 0,
          manual_monthly_override JSONB,
          note TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          updated_by_id TEXT,
          updated_by_name TEXT,
          updated_at_ms BIGINT NOT NULL DEFAULT 0
        );
        ALTER TABLE his_annual_leave_balances ADD COLUMN IF NOT EXISTS occupational_bonus NUMERIC(6,2);
        ALTER TABLE his_annual_leave_balances ADD COLUMN IF NOT EXISTS seniority_mode TEXT NOT NULL DEFAULT 'auto';
        CREATE INDEX IF NOT EXISTS idx_his_leave_bal_year ON his_annual_leave_balances (year);
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS his_attendance_leave_requests (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          user_name TEXT NOT NULL,
          department TEXT NOT NULL,
          room TEXT,
          year INTEGER NOT NULL,
          leave_category TEXT NOT NULL DEFAULT 'annual_leave',
          symbol_code TEXT NOT NULL DEFAULT 'P',
          dates JSONB NOT NULL DEFAULT '[]'::jsonb,
          total_days NUMERIC(6,2) NOT NULL DEFAULT 0,
          reason TEXT NOT NULL DEFAULT '',
          substitute_user_id TEXT,
          substitute_user_name TEXT,
          status TEXT NOT NULL DEFAULT 'Draft',
          submitted_at TEXT,
          reviewed_by_id TEXT,
          reviewed_by_name TEXT,
          reviewed_at TEXT,
          review_note TEXT,
          synced_to_attendance BOOLEAN NOT NULL DEFAULT false,
          audit_history JSONB NOT NULL DEFAULT '[]'::jsonb,
          version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at_ms BIGINT NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_his_leave_req_year ON his_attendance_leave_requests (year);
        CREATE INDEX IF NOT EXISTS idx_his_leave_req_uid ON his_attendance_leave_requests (user_id);
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS his_attendance_import_history (
          id TEXT PRIMARY KEY,
          import_type TEXT NOT NULL,
          file_name TEXT NOT NULL,
          year INTEGER NOT NULL,
          month INTEGER,
          total_rows INTEGER NOT NULL DEFAULT 0,
          imported_count INTEGER NOT NULL DEFAULT 0,
          skipped_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'completed',
          actor_id TEXT NOT NULL,
          actor_name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          created_at_ms BIGINT NOT NULL DEFAULT 0,
          summary_note TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_his_att_imp_ts ON his_attendance_import_history (created_at_ms DESC);
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS his_attendance_audit_logs (
          id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          created_at_ms BIGINT NOT NULL DEFAULT 0,
          actor_id TEXT NOT NULL,
          actor_name TEXT NOT NULL,
          action_type TEXT NOT NULL,
          year INTEGER,
          month INTEGER,
          target_user_id TEXT,
          target_user_name TEXT,
          target_date TEXT,
          previous_value TEXT,
          new_value TEXT,
          import_source TEXT,
          detail TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_his_att_audit_ts ON his_attendance_audit_logs (created_at_ms DESC);
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS his_attendance_settings (
          settings_key TEXT PRIMARY KEY,
          payload JSONB NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          updated_by_id TEXT,
          updated_by_name TEXT,
          updated_at_ms BIGINT NOT NULL DEFAULT 0
        );
      `);

      // Seed default 40 symbols idempotently if table empty
      const countRes = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM his_attendance_symbols`
      );
      if (Number(countRes.rows[0]?.cnt || "0") === 0) {
        const now = Date.now();
        for (const sym of DEFAULT_ATTENDANCE_SYMBOLS) {
          await pool.query(
            `INSERT INTO his_attendance_symbols (
              id, code, description, day_value_type, category, is_active, is_system_default,
              sort_order, color_token, aliases, weights, updated_at_ms
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12)
            ON CONFLICT (id) DO NOTHING`,
            [
              sym.id,
              sym.code,
              sym.description,
              sym.dayValueType,
              sym.category,
              sym.isActive,
              Boolean(sym.isSystemDefault),
              sym.sortOrder,
              sym.colorToken,
              JSON.stringify(sym.aliases || []),
              JSON.stringify(extractWeightsFromRule(sym)),
              now,
            ]
          );
        }
      }

      // Seed default settings idempotently
      const cfgRes = await pool.query<{ settings_key: string }>(
        `SELECT settings_key FROM his_attendance_settings WHERE settings_key = 'default' LIMIT 1`
      );
      if (cfgRes.rows.length === 0) {
        const now = Date.now();
        await pool.query(
          `INSERT INTO his_attendance_settings (settings_key, payload, version, updated_at_ms)
           VALUES ('default', $1::jsonb, 1, $2)
           ON CONFLICT (settings_key) DO NOTHING`,
          [JSON.stringify({ ...DEFAULT_ATTENDANCE_SETTINGS, updatedAtMs: now }), now]
        );
      }
    })().catch((err) => {
      pgAttendanceSchemaReady = null;
      throw err;
    });
  }
  return pgAttendanceSchemaReady;
}

export async function ensureAttendanceSchemaOnPool(pool: Pool): Promise<void> {
  pgAttendanceSchemaReady = null;
  await ensureAttendancePgSchema(pool);
}

function mapPgSymbolRow(r: Record<string, any>): AttendanceSymbolRule {
  const weights = (r.weights && typeof r.weights === "object" ? r.weights : {}) as Record<string, number>;
  return {
    id: String(r.id),
    code: String(r.code),
    description: String(r.description),
    dayValueType: r.day_value_type || "full",
    category: r.category || "working",
    isActive: Boolean(r.is_active),
    isSystemDefault: Boolean(r.is_system_default),
    sortOrder: Number(r.sort_order) || 100,
    colorToken: r.color_token || "slate",
    aliases: Array.isArray(r.aliases) ? r.aliases : [],
    workDaysWeight: Number(weights.workDaysWeight) || 0,
    fieldScreeningWeight: Number(weights.fieldScreeningWeight) || 0,
    prenatalWeight: Number(weights.prenatalWeight) || 0,
    childSickWeight: Number(weights.childSickWeight) || 0,
    annualLeaveWeight: Number(weights.annualLeaveWeight) || 0,
    compensatoryLeaveWeight: Number(weights.compensatoryLeaveWeight) || 0,
    holidayWeight: Number(weights.holidayWeight) || 0,
    sickLeaveWeight: Number(weights.sickLeaveWeight) || 0,
    funeralWeddingWeight: Number(weights.funeralWeddingWeight) || 0,
    businessTripWeight: Number(weights.businessTripWeight) || 0,
    studyWeight: Number(weights.studyWeight) || 0,
    unpaidLeaveWeight: Number(weights.unpaidLeaveWeight) || 0,
    maternityWeight: Number(weights.maternityWeight) || 0,
    practiceWeight: Number(weights.practiceWeight) || 0,
    otherWeight: Number(weights.otherWeight) || 0,
    updatedAtMs: Number(r.updated_at_ms) || 0,
  };
}

function mapPgRecordRow(r: Record<string, any>): AttendanceRecordCell {
  return {
    id: String(r.id),
    year: Number(r.year),
    month: Number(r.month),
    userId: String(r.user_id),
    dayOfMonth: Number(r.day_of_month),
    symbolCode: String(r.symbol_code),
    rawSymbol: r.raw_symbol || undefined,
    note: r.note || undefined,
    source: r.source || "manual",
    linkedLeaveRequestId: r.linked_leave_request_id || undefined,
    ruleSnapshot: r.rule_snapshot || undefined,
    version: Number(r.version) || 1,
    updatedById: r.updated_by_id || undefined,
    updatedByName: r.updated_by_name || undefined,
    updatedAtMs: Number(r.updated_at_ms) || 0,
  };
}

function mapPgBalanceRow(r: Record<string, any>): AnnualLeaveBalanceRecord {
  return {
    id: String(r.id),
    year: Number(r.year),
    userId: String(r.user_id),
    openingBalance: Number(r.opening_balance) || 0,
    annualEntitlement: Number(r.annual_entitlement) || 0,
    occupationalBonus:
      r.occupational_bonus !== null && r.occupational_bonus !== undefined
        ? Number(r.occupational_bonus) || 0
        : undefined,
    seniorityBonus: Number(r.seniority_bonus) || 0,
    seniorityMode: r.seniority_mode === "manual" ? "manual" : "auto",
    approvedAdjustments: Number(r.approved_adjustments) || 0,
    eligibleCarryOver: Number(r.eligible_carry_over) || 0,
    manualMonthlyOverride: r.manual_monthly_override || undefined,
    note: r.note || undefined,
    version: Number(r.version) || 1,
    updatedById: r.updated_by_id || undefined,
    updatedByName: r.updated_by_name || undefined,
    updatedAtMs: Number(r.updated_at_ms) || 0,
  };
}

function mapPgLeaveRequestRow(r: Record<string, any>): AttendanceLeaveRequest {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    userName: String(r.user_name),
    department: String(r.department),
    room: r.room || undefined,
    year: Number(r.year),
    leaveCategory: r.leave_category || "annual_leave",
    symbolCode: String(r.symbol_code || "P"),
    dates: Array.isArray(r.dates) ? r.dates : [],
    totalDays: Number(r.total_days) || 0,
    reason: String(r.reason || ""),
    substituteUserId: r.substitute_user_id || undefined,
    substituteUserName: r.substitute_user_name || undefined,
    status: r.status || "Draft",
    submittedAt: r.submitted_at || undefined,
    reviewedById: r.reviewed_by_id || undefined,
    reviewedByName: r.reviewed_by_name || undefined,
    reviewedAt: r.reviewed_at || undefined,
    reviewNote: r.review_note || undefined,
    syncedToAttendance: Boolean(r.synced_to_attendance),
    auditHistory: Array.isArray(r.audit_history) ? r.audit_history : [],
    version: Number(r.version) || 1,
    createdAt: String(r.created_at),
    updatedAtMs: Number(r.updated_at_ms) || 0,
  };
}

function makeDefaultPeriodMeta(
  year: number,
  month: number,
  settings: AttendanceSettingsConfig
): AttendancePeriodMeta {
  const mStr = String(month).padStart(2, "0");
  const days = new Date(year, month, 0).getDate();
  return {
    periodKey: `${year}-${mStr}`,
    year,
    month,
    status: "open",
    hospitalName: settings.hospitalName,
    departmentTitle: settings.departmentTitle,
    signers: {
      ...settings.defaultSigners,
      signedDateText: `Bắc Giang, ngày ${days} tháng ${mStr} năm ${year}`,
    },
    version: 1,
    updatedAtMs: Date.now(),
  };
}

interface ResolvedAttendanceActor {
  actorId: string;
  actorName: string;
  access: EffectiveUserAccess;
  permissions: ResolvedPermissions;
  staffProfiles: StaffProfile[];
  rooms: ParaclinicalRoom[];
}

function mergeAttendanceOverrides(
  baseAccess: EffectiveUserAccess,
  attendanceOverrides?: UserPermissionOverrides
): ResolvedPermissions {
  if (baseAccess.isSystemAdmin) {
    return { ...DEFAULT_TIER_PERMISSIONS.admin };
  }
  if (!attendanceOverrides) {
    return baseAccess.permissions;
  }
  return {
    ...baseAccess.permissions,
    canViewAttendance:
      attendanceOverrides.canViewAttendance ?? baseAccess.permissions.canViewAttendance,
    canEditAttendance:
      attendanceOverrides.canEditAttendance ?? baseAccess.permissions.canEditAttendance,
    canBulkPasteAttendance:
      attendanceOverrides.canBulkPasteAttendance ?? baseAccess.permissions.canBulkPasteAttendance,
    canImportAttendanceExcel:
      attendanceOverrides.canImportAttendanceExcel ?? baseAccess.permissions.canImportAttendanceExcel,
    canExportAttendanceExcel:
      attendanceOverrides.canExportAttendanceExcel ?? baseAccess.permissions.canExportAttendanceExcel,
    canManageAttendanceSymbols:
      attendanceOverrides.canManageAttendanceSymbols ??
      baseAccess.permissions.canManageAttendanceSymbols,
    canManageLeaveBalances:
      attendanceOverrides.canManageLeaveBalances ?? baseAccess.permissions.canManageLeaveBalances,
    canApproveAttendanceLeave:
      attendanceOverrides.canApproveAttendanceLeave ??
      baseAccess.permissions.canApproveAttendanceLeave,
    canViewAttendanceReports:
      attendanceOverrides.canViewAttendanceReports ??
      baseAccess.permissions.canViewAttendanceReports,
    canConfigureAttendanceRules:
      attendanceOverrides.canConfigureAttendanceRules ??
      baseAccess.permissions.canConfigureAttendanceRules,
  };
}

async function loadAttendanceSettingsInternal(pool: Pool | null): Promise<AttendanceSettingsConfig> {
  if (!pool) {
    return loadFileStore().settings;
  }
  await ensureAttendancePgSchema(pool);
  const res = await pool.query<{ payload: AttendanceSettingsConfig; version: number; updated_at_ms: string }>(
    `SELECT payload, version, updated_at_ms FROM his_attendance_settings WHERE settings_key = 'default' LIMIT 1`
  );
  const row = res.rows[0];
  if (!row?.payload) return { ...DEFAULT_ATTENDANCE_SETTINGS, updatedAtMs: Date.now() };
  return {
    ...DEFAULT_ATTENDANCE_SETTINGS,
    ...row.payload,
    leavePolicy: {
      ...DEFAULT_ATTENDANCE_SETTINGS.leavePolicy,
      ...(row.payload.leavePolicy || {}),
    },
    calculationRules: {
      ...DEFAULT_ATTENDANCE_SETTINGS.calculationRules,
      ...(row.payload.calculationRules || {}),
    },
    userPermissionOverrides: row.payload.userPermissionOverrides || {},
    staffDisplayOrder: sanitizeAttendanceStaffOrder(row.payload.staffDisplayOrder),
    excludedStaffIds: sanitizeAttendanceExcludedStaffIds(row.payload.excludedStaffIds),
    excludedStaffIdsByPeriod: sanitizeExcludedStaffIdsByPeriod(
      row.payload.excludedStaffIdsByPeriod
    ),
    version: Number(row.version) || row.payload.version || 1,
    updatedAtMs: Number(row.updated_at_ms) || row.payload.updatedAtMs || Date.now(),
  };
}

export function resolveNonPgAttendanceActor(
  nodeEnv: string | undefined,
  effectiveSettings: AttendanceSettingsConfig
): ResolvedAttendanceActor {
  if (String(nodeEnv || "").trim().toLowerCase() === "production") {
    throw Object.assign(
      new Error("Phân hệ chấm công yêu cầu cấu hình PostgreSQL (EXTERNAL_DATABASE_URL) trong môi trường vận hành."),
      { statusCode: 503 }
    );
  }
  const actorId = "LOCAL-DEV-PREVIEW";
  const actorName = "Phiên xem trước cục bộ (Dev)";
  const devUser: Partial<User> = {
    id: actorId,
    name: actorName,
    role: "Manager",
    managementLevel: "department_head",
  };
  const baseAccess = resolveEffectiveUserAccess(devUser, [], [], []);
  const extraOverrides = effectiveSettings.userPermissionOverrides?.[actorId];
  const mergedPerms = mergeAttendanceOverrides(baseAccess, extraOverrides);
  return {
    actorId,
    actorName,
    access: { ...baseAccess, permissions: mergedPerms },
    permissions: mergedPerms,
    staffProfiles: [],
    rooms: [],
  };
}

async function resolveAttendanceActor(
  req: Request,
  settings?: AttendanceSettingsConfig
): Promise<ResolvedAttendanceActor> {
  const pool = getSharedPgPool();
  const effectiveSettings = settings || (await loadAttendanceSettingsInternal(pool));

  if (pool) {
    const pgCtx = await resolvePgRequestActor(req);
    if (!pgCtx || !pgCtx.actorAccess.userId || pgCtx.matchedDbUser?.status === "Inactive") {
      throw Object.assign(
        new Error("Phiên làm việc không hợp lệ hoặc tài khoản đã ngừng hoạt động."),
        { statusCode: 403 }
      );
    }
    const extraOverrides = effectiveSettings.userPermissionOverrides?.[pgCtx.actorAccess.userId];
    const mergedPerms = mergeAttendanceOverrides(pgCtx.actorAccess, extraOverrides);
    return {
      actorId: pgCtx.actorAccess.userId,
      actorName: pgCtx.actorAccess.userName || pgCtx.session.name || "Cán bộ CLS",
      access: { ...pgCtx.actorAccess, permissions: mergedPerms },
      permissions: mergedPerms,
      staffProfiles: pgCtx.staffProfiles,
      rooms: pgCtx.rooms,
    };
  }

  return resolveNonPgAttendanceActor(process.env.NODE_ENV, effectiveSettings);
}

function assertStaffEditableByActor(
  actor: ResolvedAttendanceActor,
  targetUserId: string
): boolean {
  if (actor.access.isSystemAdmin || actor.access.isDepartmentWide) return true;
  if (actor.staffProfiles.length === 0) return true;
  const staff = actor.staffProfiles.find((s) => s.userId === targetUserId);
  if (!staff) return true;
  return isStaffInAccessScope(actor.access, staff, actor.rooms);
}

async function appendAuditLogsPg(client: PoolClient, logs: AttendanceAuditLogItem[]): Promise<void> {
  for (const log of logs) {
    await client.query(
      `INSERT INTO his_attendance_audit_logs (
        id, created_at, created_at_ms, actor_id, actor_name, action_type,
        year, month, target_user_id, target_user_name, target_date,
        previous_value, new_value, import_source, detail
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        log.id,
        log.createdAt,
        log.createdAtMs,
        log.actorId,
        log.actorName,
        log.actionType,
        log.year ?? null,
        log.month ?? null,
        log.targetUserId ?? null,
        log.targetUserName ?? null,
        log.targetDate ?? null,
        log.previousValue ?? null,
        log.newValue ?? null,
        log.importSource ?? null,
        log.detail ?? null,
      ]
    );
  }
  if (logs.length > 0) {
    markFallbackWrite("attendance", "his_attendance_audit_logs");
  }
}

function sendRouteError(res: Response, err: unknown, fallback = "Lỗi xử lý dữ liệu chấm công") {
  const statusCode =
    typeof (err as { statusCode?: number })?.statusCode === "number"
      ? (err as { statusCode: number }).statusCode
      : 500;
  if (statusCode >= 500) {
    console.error("[AttendanceStore] Route error:", err);
  }
  res.status(statusCode).json({
    success: false,
    error: sanitizePublicServerError(err, fallback),
  });
}

export async function listAttendanceLeaveRequestsForServer(
  year?: number
): Promise<AttendanceLeaveRequest[]> {
  const pool = getSharedPgPool();
  if (!pool) {
    const all = Object.values(loadFileStore().leaveRequests);
    return (year ? all.filter((r) => r.year === year) : all).sort(
      (a, b) => b.updatedAtMs - a.updatedAtMs
    );
  }
  await ensureAttendancePgSchema(pool);
  const result = year
    ? await pool.query(
        `SELECT * FROM his_attendance_leave_requests WHERE year = $1 ORDER BY updated_at_ms DESC`,
        [year]
      )
    : await pool.query(
        `SELECT * FROM his_attendance_leave_requests ORDER BY updated_at_ms DESC LIMIT 1000`
      );
  return result.rows.map(mapPgLeaveRequestRow);
}

export interface ServerOfficialAttendanceSnapshot {
  year: number;
  symbols: AttendanceSymbolRule[];
  settings: AttendanceSettingsConfig;
  periods: AttendancePeriodMeta[];
  records: AttendanceRecordCell[];
  balances: AnnualLeaveBalanceRecord[];
  leaveRequests: AttendanceLeaveRequest[];
}

export async function getOfficialAttendanceSnapshotForServer(
  year?: number
): Promise<ServerOfficialAttendanceSnapshot> {
  const targetYear =
    Number.isFinite(year) && Number(year) >= 2000 && Number(year) <= 2100
      ? Number(year)
      : new Date().getFullYear();
  const pool = getSharedPgPool();
  const settings = await loadAttendanceSettingsInternal(pool);

  if (!pool) {
    const store = loadFileStore();
    const periods: AttendancePeriodMeta[] = [];
    for (let m = 1; m <= 12; m++) {
      const pKey = `${targetYear}-${String(m).padStart(2, "0")}`;
      if (store.periods[pKey]) {
        periods.push(store.periods[pKey]);
      }
    }
    return {
      year: targetYear,
      symbols: [...store.symbols].sort((a, b) => a.sortOrder - b.sortOrder),
      settings,
      periods,
      records: Object.values(store.records).filter((r) => r.year === targetYear),
      balances: Object.values(store.leaveBalances).filter((b) => b.year === targetYear),
      leaveRequests: Object.values(store.leaveRequests)
        .filter((lr) => lr.year === targetYear)
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    };
  }

  await ensureAttendancePgSchema(pool);
  const [symRes, periodsRes, recRes, balRes, reqRes] = await Promise.all([
    pool.query(`SELECT * FROM his_attendance_symbols ORDER BY sort_order ASC, code ASC`),
    pool.query(
      `SELECT * FROM his_attendance_periods WHERE year = $1 ORDER BY month ASC`,
      [targetYear]
    ),
    pool.query(`SELECT * FROM his_attendance_records WHERE year = $1`, [targetYear]),
    pool.query(`SELECT * FROM his_annual_leave_balances WHERE year = $1`, [targetYear]),
    pool.query(
      `SELECT * FROM his_attendance_leave_requests WHERE year = $1 ORDER BY updated_at_ms DESC`,
      [targetYear]
    ),
  ]);

  const periods: AttendancePeriodMeta[] = periodsRes.rows.map((pRow) => ({
    periodKey: pRow.period_key,
    year: Number(pRow.year),
    month: Number(pRow.month),
    status: pRow.status === "locked" ? "locked" : "open",
    hospitalName: pRow.hospital_name,
    departmentTitle: pRow.department_title,
    signers: pRow.signers || settings.defaultSigners,
    version: Number(pRow.version) || 1,
    updatedById: pRow.updated_by_id || undefined,
    updatedByName: pRow.updated_by_name || undefined,
    updatedAtMs: Number(pRow.updated_at_ms) || Date.now(),
  }));

  return {
    year: targetYear,
    symbols: symRes.rows.map(mapPgSymbolRow),
    settings,
    periods,
    records: recRes.rows.map(mapPgRecordRow),
    balances: balRes.rows.map(mapPgBalanceRow),
    leaveRequests: reqRes.rows.map(mapPgLeaveRequestRow),
  };
}

export function registerAttendanceRoutes(app: Express): void {
  // 1. BOOTSTRAP (Symbols + Settings + Period Meta + Month Cells + Year Leave Data)
  app.get("/api/attendance/bootstrap", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const year = Math.min(2100, Math.max(2000, Number(req.query.year) || new Date().getFullYear()));
      const month = Math.min(12, Math.max(1, Number(req.query.month) || new Date().getMonth() + 1));
      const periodKey = `${year}-${String(month).padStart(2, "0")}`;
      const pool = getSharedPgPool();

      const settings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, settings);
      if (!actor.permissions.canViewAttendance) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền truy cập phân hệ Chấm công & Quản lý phép năm.",
        });
      }

      if (!pool) {
        const store = loadFileStore();
        const periodMeta =
          store.periods[periodKey] || makeDefaultPeriodMeta(year, month, settings);
        const monthCells = Object.values(store.records).filter(
          (r) => r.year === year && r.month === month
        );
        const yearRecords = Object.values(store.records).filter((r) => r.year === year);
        const balances = Object.values(store.leaveBalances).filter((b) => b.year === year);
        const leaveRequests = Object.values(store.leaveRequests).filter((lr) => lr.year === year);
        return res.json({
          success: true,
          data: {
            symbols: [...store.symbols].sort((a, b) => a.sortOrder - b.sortOrder),
            settings,
            periodMeta,
            monthCells,
            yearRecords,
            balances,
            leaveRequests: leaveRequests.sort((a, b) => b.updatedAtMs - a.updatedAtMs),
          },
        });
      }

      await ensureAttendancePgSchema(pool);
      const [symRes, periodRes, yearRecRes, balRes, reqRes] = await Promise.all([
        pool.query(`SELECT * FROM his_attendance_symbols ORDER BY sort_order ASC, code ASC`),
        pool.query(`SELECT * FROM his_attendance_periods WHERE period_key = $1 LIMIT 1`, [periodKey]),
        pool.query(`SELECT * FROM his_attendance_records WHERE year = $1`, [year]),
        pool.query(`SELECT * FROM his_annual_leave_balances WHERE year = $1`, [year]),
        pool.query(
          `SELECT * FROM his_attendance_leave_requests WHERE year = $1 ORDER BY updated_at_ms DESC`,
          [year]
        ),
      ]);

      const symbols = symRes.rows.map(mapPgSymbolRow);
      const pRow = periodRes.rows[0];
      const periodMeta: AttendancePeriodMeta = pRow
        ? {
            periodKey: pRow.period_key,
            year: Number(pRow.year),
            month: Number(pRow.month),
            status: pRow.status === "locked" ? "locked" : "open",
            hospitalName: pRow.hospital_name,
            departmentTitle: pRow.department_title,
            signers: pRow.signers || settings.defaultSigners,
            version: Number(pRow.version) || 1,
            updatedById: pRow.updated_by_id || undefined,
            updatedByName: pRow.updated_by_name || undefined,
            updatedAtMs: Number(pRow.updated_at_ms) || Date.now(),
          }
        : makeDefaultPeriodMeta(year, month, settings);

      const yearRecords = yearRecRes.rows.map(mapPgRecordRow);
      const monthCells = yearRecords.filter((r) => r.month === month);

      return res.json({
        success: true,
        data: {
          symbols,
          settings,
          periodMeta,
          monthCells,
          yearRecords,
          balances: balRes.rows.map(mapPgBalanceRow),
          leaveRequests: reqRes.rows.map(mapPgLeaveRequestRow),
        },
      });
    } catch (err) {
      sendRouteError(res, err, "Không thể tải dữ liệu chấm công.");
    }
  });

  // 2. BATCH SAVE / CLEAR ATTENDANCE CELLS (Transactional + Conflict Detection + Rule Snapshots + Audit Logs)
  app.post("/api/attendance/records/batch", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const year = Number(body.year);
      const month = Number(body.month);
      const mode: "manual" | "bulk_paste" | "excel_import" = body.mode || "manual";
      const expectedPeriodVersion =
        typeof body.expectedPeriodVersion === "number" ? body.expectedPeriodVersion : undefined;
      const forceOverwrite = Boolean(body.forceOverwrite);
      const importSource = typeof body.importSource === "string" ? body.importSource : undefined;
      const importSummary = body.importSummary as
        | { fileName: string; totalRows: number; importedCount: number; skippedCount: number }
        | undefined;
      const rawChanges = Array.isArray(body.changes) ? body.changes : [];

      if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
        return res.status(400).json({ success: false, error: "Tháng/năm chấm công không hợp lệ." });
      }

      const pool = getSharedPgPool();
      const settings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, settings);

      if (mode === "bulk_paste" && !actor.permissions.canBulkPasteAttendance) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền dán dữ liệu hàng loạt từ Excel.",
        });
      }
      if (mode === "excel_import" && !actor.permissions.canImportAttendanceExcel) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền nhập tệp Excel chấm công.",
        });
      }
      if (!actor.permissions.canEditAttendance && mode === "manual") {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền chỉnh sửa bảng chấm công.",
        });
      }

      const daysInMonth = new Date(year, month, 0).getDate();
      const periodKey = `${year}-${String(month).padStart(2, "0")}`;
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();

      // Pre-validate every change has scope permission
      for (const ch of rawChanges) {
        const uid = String(ch?.userId || "").trim();
        const day = Number(ch?.dayOfMonth);
        if (!uid || !Number.isInteger(day) || day < 1 || day > daysInMonth) {
          return res.status(400).json({
            success: false,
            error: `Dữ liệu ô chấm công không hợp lệ (${uid} - ngày ${day}).`,
          });
        }
        if (!assertStaffEditableByActor(actor, uid)) {
          return res.status(403).json({
            success: false,
            error: "Bạn chỉ được chấm công cho nhân sự thuộc Bộ phận/Phòng được phân công.",
          });
        }
      }

      if (!pool) {
        const result = await runSerializedFileTx((store) => {
          const period =
            store.periods[periodKey] || makeDefaultPeriodMeta(year, month, store.settings);
          if (period.status === "locked") {
            throw Object.assign(
              new Error(`Kỳ công ${month}/${year} đã được khóa, không thể chỉnh sửa.`),
              { statusCode: 409 }
            );
          }
          if (
            !forceOverwrite &&
            expectedPeriodVersion !== undefined &&
            period.version !== expectedPeriodVersion
          ) {
            throw Object.assign(
              new Error(
                `Bảng công tháng ${month}/${year} vừa được cập nhật bởi ${period.updatedByName || "người dùng khác"} (v${period.version}). Vui lòng tải lại hoặc xác nhận ghi đè.`
              ),
              { statusCode: 409 }
            );
          }

          const symMap = new Map<string, AttendanceSymbolRule>();
          for (const s of store.symbols) {
            if (!s.isActive) continue;
            symMap.set(normalizeAttendanceSymbolKey(s.code), s);
            (s.aliases || []).forEach((a) => symMap.set(normalizeAttendanceSymbolKey(a), s));
          }

          const updatedCells: AttendanceRecordCell[] = [];
          const clearedIds: string[] = [];
          const newAudits: AttendanceAuditLogItem[] = [];

          for (const ch of rawChanges) {
            const uid = String(ch.userId).trim();
            const empName = String(ch.employeeName || uid);
            const day = Number(ch.dayOfMonth);
            const cellId = `${periodKey}:${uid}:${day}`;
            const existing = store.records[cellId];
            const prevVal = existing?.symbolCode || "";
            const normCode = normalizeAttendanceSymbolKey(ch.symbolCode);

            if (!normCode) {
              if (existing) {
                delete store.records[cellId];
                clearedIds.push(cellId);
                newAudits.push({
                  id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
                  createdAt: nowIso,
                  createdAtMs: nowMs,
                  actorId: actor.actorId,
                  actorName: actor.actorName,
                  actionType: mode === "bulk_paste" ? "BULK_PASTE" : rawChanges.length > 1 ? "BULK_CLEAR" : "CELL_EDIT",
                  year,
                  month,
                  targetUserId: uid,
                  targetUserName: empName,
                  targetDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
                  previousValue: prevVal,
                  newValue: "",
                  importSource,
                });
              }
              continue;
            }

            const rule = symMap.get(normCode);
            if (!rule) {
              throw Object.assign(
                new Error(
                  `Ký hiệu "${ch.symbolCode}" tại ${empName} ngày ${day}/${month}/${year} không có trong danh mục đang hoạt động.`
                ),
                { statusCode: 400 }
              );
            }

            const nextCell: AttendanceRecordCell = {
              id: cellId,
              year,
              month,
              userId: uid,
              dayOfMonth: day,
              symbolCode: rule.code,
              rawSymbol: ch.rawSymbol ? String(ch.rawSymbol) : rule.code,
              note: ch.note ? String(ch.note) : existing?.note,
              source: mode,
              ruleSnapshot: extractWeightsFromRule(rule),
              version: (existing?.version || 0) + 1,
              updatedById: actor.actorId,
              updatedByName: actor.actorName,
              updatedAtMs: nowMs,
            };
            store.records[cellId] = nextCell;
            updatedCells.push(nextCell);

            if (prevVal !== rule.code) {
              newAudits.push({
                id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
                createdAt: nowIso,
                createdAtMs: nowMs,
                actorId: actor.actorId,
                actorName: actor.actorName,
                actionType:
                  mode === "excel_import"
                    ? "EXCEL_IMPORT"
                    : mode === "bulk_paste"
                      ? "BULK_PASTE"
                      : "CELL_EDIT",
                year,
                month,
                targetUserId: uid,
                targetUserName: empName,
                targetDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
                previousValue: prevVal,
                newValue: rule.code,
                importSource,
              });
            }
          }

          if (importSummary) {
            store.importHistory.unshift({
              id: `IMP-${crypto.randomUUID().slice(0, 8)}`,
              importType: "monthly_attendance",
              fileName: importSummary.fileName,
              year,
              month,
              totalRows: importSummary.totalRows,
              importedCellsOrRows: importSummary.importedCount,
              skippedCount: importSummary.skippedCount,
              status: "completed",
              actorId: actor.actorId,
              actorName: actor.actorName,
              createdAt: nowIso,
              createdAtMs: nowMs,
            });
            store.importHistory = store.importHistory.slice(0, 300);
          }

          const nextPeriod: AttendancePeriodMeta = {
            ...period,
            version: period.version + 1,
            updatedById: actor.actorId,
            updatedByName: actor.actorName,
            updatedAtMs: nowMs,
          };
          store.periods[periodKey] = nextPeriod;

          if (newAudits.length > 0) {
            store.auditLogs = [...newAudits.slice(0, 200), ...store.auditLogs].slice(0, 1500);
          }

          return {
            periodMeta: nextPeriod,
            updatedCells,
            clearedIds,
          };
        });

        return res.json({ success: true, data: result });
      }

      // PostgreSQL transactional execution
      await ensureAttendancePgSchema(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        const symRes = await client.query(`SELECT * FROM his_attendance_symbols WHERE is_active = true`);
        const symMap = new Map<string, AttendanceSymbolRule>();
        for (const r of symRes.rows) {
          const rule = mapPgSymbolRow(r);
          symMap.set(normalizeAttendanceSymbolKey(rule.code), rule);
          (rule.aliases || []).forEach((a) => symMap.set(normalizeAttendanceSymbolKey(a), rule));
        }

        const pRes = await client.query(
          `SELECT * FROM his_attendance_periods WHERE period_key = $1 FOR UPDATE`,
          [periodKey]
        );
        const existingPeriod = pRes.rows[0];
        let currentPeriod: AttendancePeriodMeta = existingPeriod
          ? {
              periodKey: existingPeriod.period_key,
              year: Number(existingPeriod.year),
              month: Number(existingPeriod.month),
              status: existingPeriod.status === "locked" ? "locked" : "open",
              hospitalName: existingPeriod.hospital_name,
              departmentTitle: existingPeriod.department_title,
              signers: existingPeriod.signers || settings.defaultSigners,
              version: Number(existingPeriod.version) || 1,
              updatedById: existingPeriod.updated_by_id || undefined,
              updatedByName: existingPeriod.updated_by_name || undefined,
              updatedAtMs: Number(existingPeriod.updated_at_ms) || nowMs,
            }
          : makeDefaultPeriodMeta(year, month, settings);

        if (currentPeriod.status === "locked") {
          await client.query("ROLLBACK");
          return res.status(409).json({
            success: false,
            error: `Kỳ công ${month}/${year} đã được khóa, không thể chỉnh sửa.`,
          });
        }

        if (
          existingPeriod &&
          !forceOverwrite &&
          expectedPeriodVersion !== undefined &&
          currentPeriod.version !== expectedPeriodVersion
        ) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            success: false,
            conflict: true,
            serverPeriodVersion: currentPeriod.version,
            updatedByName: currentPeriod.updatedByName,
            error: `Bảng công tháng ${month}/${year} vừa được cập nhật bởi ${currentPeriod.updatedByName || "người dùng khác"}. Vui lòng tải lại hoặc xác nhận ghi đè.`,
          });
        }

        const existingRecRes = await client.query(
          `SELECT * FROM his_attendance_records WHERE year = $1 AND month = $2`,
          [year, month]
        );
        const existingMap = new Map<string, AttendanceRecordCell>();
        for (const r of existingRecRes.rows) {
          const cell = mapPgRecordRow(r);
          existingMap.set(cell.id, cell);
        }

        const updatedCells: AttendanceRecordCell[] = [];
        const clearedIds: string[] = [];
        const newAudits: AttendanceAuditLogItem[] = [];

        for (const ch of rawChanges) {
          const uid = String(ch.userId).trim();
          const empName = String(ch.employeeName || uid);
          const day = Number(ch.dayOfMonth);
          const cellId = `${periodKey}:${uid}:${day}`;
          const existing = existingMap.get(cellId);
          const prevVal = existing?.symbolCode || "";
          const normCode = normalizeAttendanceSymbolKey(ch.symbolCode);

          if (!normCode) {
            if (existing) {
              await client.query(`DELETE FROM his_attendance_records WHERE id = $1`, [cellId]);
              clearedIds.push(cellId);
              newAudits.push({
                id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
                createdAt: nowIso,
                createdAtMs: nowMs,
                actorId: actor.actorId,
                actorName: actor.actorName,
                actionType: mode === "bulk_paste" ? "BULK_PASTE" : rawChanges.length > 1 ? "BULK_CLEAR" : "CELL_EDIT",
                year,
                month,
                targetUserId: uid,
                targetUserName: empName,
                targetDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
                previousValue: prevVal,
                newValue: "",
                importSource,
              });
            }
            continue;
          }

          const rule = symMap.get(normCode);
          if (!rule) {
            await client.query("ROLLBACK");
            return res.status(400).json({
              success: false,
              error: `Ký hiệu "${ch.symbolCode}" tại ${empName} ngày ${day}/${month}/${year} không tồn tại trong danh mục đang hoạt động.`,
            });
          }

          const snapshot = extractWeightsFromRule(rule);
          const nextVersion = (existing?.version || 0) + 1;
          const rawSym = ch.rawSymbol ? String(ch.rawSymbol) : rule.code;
          const note = ch.note ? String(ch.note) : existing?.note || null;

          await client.query(
            `INSERT INTO his_attendance_records (
              id, year, month, user_id, day_of_month, symbol_code, raw_symbol, note,
              source, linked_leave_request_id, rule_snapshot, version,
              updated_by_id, updated_by_name, updated_at_ms
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15)
            ON CONFLICT (id) DO UPDATE SET
              symbol_code = EXCLUDED.symbol_code,
              raw_symbol = EXCLUDED.raw_symbol,
              note = EXCLUDED.note,
              source = EXCLUDED.source,
              rule_snapshot = EXCLUDED.rule_snapshot,
              version = EXCLUDED.version,
              updated_by_id = EXCLUDED.updated_by_id,
              updated_by_name = EXCLUDED.updated_by_name,
              updated_at_ms = EXCLUDED.updated_at_ms`,
            [
              cellId,
              year,
              month,
              uid,
              day,
              rule.code,
              rawSym,
              note,
              mode,
              null,
              JSON.stringify(snapshot),
              nextVersion,
              actor.actorId,
              actor.actorName,
              nowMs,
            ]
          );

          updatedCells.push({
            id: cellId,
            year,
            month,
            userId: uid,
            dayOfMonth: day,
            symbolCode: rule.code,
            rawSymbol: rawSym,
            note: note || undefined,
            source: mode,
            ruleSnapshot: snapshot,
            version: nextVersion,
            updatedById: actor.actorId,
            updatedByName: actor.actorName,
            updatedAtMs: nowMs,
          });

          if (prevVal !== rule.code) {
            newAudits.push({
              id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
              createdAt: nowIso,
              createdAtMs: nowMs,
              actorId: actor.actorId,
              actorName: actor.actorName,
              actionType:
                mode === "excel_import"
                  ? "EXCEL_IMPORT"
                  : mode === "bulk_paste"
                    ? "BULK_PASTE"
                    : "CELL_EDIT",
              year,
              month,
              targetUserId: uid,
              targetUserName: empName,
              targetDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
              previousValue: prevVal,
              newValue: rule.code,
              importSource,
            });
          }
        }

        if (importSummary) {
          await client.query(
            `INSERT INTO his_attendance_import_history (
              id, import_type, file_name, year, month, total_rows, imported_count,
              skipped_count, status, actor_id, actor_name, created_at, created_at_ms
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [
              `IMP-${crypto.randomUUID().slice(0, 8)}`,
              "monthly_attendance",
              importSummary.fileName,
              year,
              month,
              importSummary.totalRows,
              importSummary.importedCount,
              importSummary.skippedCount,
              "completed",
              actor.actorId,
              actor.actorName,
              nowIso,
              nowMs,
            ]
          );
        }

        const nextPeriodVersion = existingPeriod ? currentPeriod.version + 1 : 2;
        await client.query(
          `INSERT INTO his_attendance_periods (
            period_key, year, month, status, hospital_name, department_title,
            signers, version, updated_by_id, updated_by_name, updated_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)
          ON CONFLICT (period_key) DO UPDATE SET
            version = EXCLUDED.version,
            updated_by_id = EXCLUDED.updated_by_id,
            updated_by_name = EXCLUDED.updated_by_name,
            updated_at_ms = EXCLUDED.updated_at_ms`,
          [
            periodKey,
            year,
            month,
            currentPeriod.status,
            currentPeriod.hospitalName,
            currentPeriod.departmentTitle,
            JSON.stringify(currentPeriod.signers),
            nextPeriodVersion,
            actor.actorId,
            actor.actorName,
            nowMs,
          ]
        );

        await appendAuditLogsPg(client, newAudits.slice(0, 200));
        await client.query("COMMIT");

        currentPeriod = {
          ...currentPeriod,
          version: nextPeriodVersion,
          updatedById: actor.actorId,
          updatedByName: actor.actorName,
          updatedAtMs: nowMs,
        };

        return res.json({
          success: true,
          data: {
            periodMeta: currentPeriod,
            updatedCells,
            clearedIds,
          },
        });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      sendRouteError(res, err, "Không thể lưu dữ liệu chấm công.");
    }
  });

  // 3. UPDATE PERIOD META (Signers / Lock / Unlock)
  app.put("/api/attendance/period/meta", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const year = Number(body.year);
      const month = Number(body.month);
      if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
        return res.status(400).json({ success: false, error: "Kỳ công không hợp lệ." });
      }
      const periodKey = `${year}-${String(month).padStart(2, "0")}`;
      const pool = getSharedPgPool();
      const settings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, settings);

      if (!actor.permissions.canConfigureAttendanceRules && !actor.permissions.canEditAttendance) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền cập nhật thông tin kỳ chấm công.",
        });
      }

      if (body.status && !actor.permissions.canConfigureAttendanceRules) {
        return res.status(403).json({
          success: false,
          error: "Chỉ quản lý có quyền cấu hình mới được khóa/mở khóa kỳ chấm công.",
        });
      }

      const nowMs = Date.now();
      const nowIso = new Date().toISOString();

      if (!pool) {
        const updated = await runSerializedFileTx((store) => {
          const cur = store.periods[periodKey] || makeDefaultPeriodMeta(year, month, store.settings);
          const next: AttendancePeriodMeta = {
            ...cur,
            status: body.status === "locked" ? "locked" : body.status === "open" ? "open" : cur.status,
            hospitalName: body.hospitalName ? String(body.hospitalName) : cur.hospitalName,
            departmentTitle: body.departmentTitle ? String(body.departmentTitle) : cur.departmentTitle,
            signers: body.signers ? { ...cur.signers, ...body.signers } : cur.signers,
            version: cur.version + 1,
            updatedById: actor.actorId,
            updatedByName: actor.actorName,
            updatedAtMs: nowMs,
          };
          store.periods[periodKey] = next;
          if (body.status && body.status !== cur.status) {
            store.auditLogs.unshift({
              id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
              createdAt: nowIso,
              createdAtMs: nowMs,
              actorId: actor.actorId,
              actorName: actor.actorName,
              actionType: next.status === "locked" ? "PERIOD_LOCK" : "PERIOD_UNLOCK",
              year,
              month,
              detail: `Kỳ công ${month}/${year}: ${cur.status} -> ${next.status}`,
            });
          }
          return next;
        });
        return res.json({ success: true, data: updated });
      }

      await ensureAttendancePgSchema(pool);
      const pRes = await pool.query(`SELECT * FROM his_attendance_periods WHERE period_key = $1 LIMIT 1`, [
        periodKey,
      ]);
      const curRow = pRes.rows[0];
      const cur: AttendancePeriodMeta = curRow
        ? {
            periodKey: curRow.period_key,
            year: Number(curRow.year),
            month: Number(curRow.month),
            status: curRow.status === "locked" ? "locked" : "open",
            hospitalName: curRow.hospital_name,
            departmentTitle: curRow.department_title,
            signers: curRow.signers || settings.defaultSigners,
            version: Number(curRow.version) || 1,
            updatedAtMs: Number(curRow.updated_at_ms) || nowMs,
          }
        : makeDefaultPeriodMeta(year, month, settings);

      const next: AttendancePeriodMeta = {
        ...cur,
        status: body.status === "locked" ? "locked" : body.status === "open" ? "open" : cur.status,
        hospitalName: body.hospitalName ? String(body.hospitalName) : cur.hospitalName,
        departmentTitle: body.departmentTitle ? String(body.departmentTitle) : cur.departmentTitle,
        signers: body.signers ? { ...cur.signers, ...body.signers } : cur.signers,
        version: cur.version + 1,
        updatedById: actor.actorId,
        updatedByName: actor.actorName,
        updatedAtMs: nowMs,
      };

      await pool.query(
        `INSERT INTO his_attendance_periods (
          period_key, year, month, status, hospital_name, department_title,
          signers, version, updated_by_id, updated_by_name, updated_at_ms
        ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)
        ON CONFLICT (period_key) DO UPDATE SET
          status = EXCLUDED.status,
          hospital_name = EXCLUDED.hospital_name,
          department_title = EXCLUDED.department_title,
          signers = EXCLUDED.signers,
          version = EXCLUDED.version,
          updated_by_id = EXCLUDED.updated_by_id,
          updated_by_name = EXCLUDED.updated_by_name,
          updated_at_ms = EXCLUDED.updated_at_ms`,
        [
          next.periodKey,
          next.year,
          next.month,
          next.status,
          next.hospitalName,
          next.departmentTitle,
          JSON.stringify(next.signers),
          next.version,
          actor.actorId,
          actor.actorName,
          nowMs,
        ]
      );

      if (body.status && body.status !== cur.status) {
        await pool.query(
          `INSERT INTO his_attendance_audit_logs (
            id, created_at, created_at_ms, actor_id, actor_name, action_type, year, month, detail
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            `AUD-${crypto.randomUUID().slice(0, 8)}`,
            nowIso,
            nowMs,
            actor.actorId,
            actor.actorName,
            next.status === "locked" ? "PERIOD_LOCK" : "PERIOD_UNLOCK",
            year,
            month,
            `Kỳ công ${month}/${year}: ${cur.status} -> ${next.status}`,
          ]
        );
      }

      markFallbackWrite("attendance", "his_attendance_periods");
      return res.json({ success: true, data: next });
    } catch (err) {
      sendRouteError(res, err, "Không thể cập nhật kỳ chấm công.");
    }
  });

  // 4. EXPLICIT AUTHORIZED RECALCULATION OF A PERIOD (updates ruleSnapshot from current active symbol dictionary)
  app.post("/api/attendance/period/recalculate", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const year = Number(req.body?.year);
      const month = Number(req.body?.month);
      if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
        return res.status(400).json({ success: false, error: "Tháng/năm không hợp lệ." });
      }
      const pool = getSharedPgPool();
      const settings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, settings);

      if (!actor.permissions.canManageAttendanceSymbols && !actor.permissions.canConfigureAttendanceRules) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền tính toán lại dữ liệu lịch sử theo từ điển ký hiệu mới.",
        });
      }

      const nowMs = Date.now();
      const nowIso = new Date().toISOString();

      if (!pool) {
        const result = await runSerializedFileTx((store) => {
          const symMap = new Map<string, AttendanceSymbolRule>();
          store.symbols.forEach((s) => {
            symMap.set(normalizeAttendanceSymbolKey(s.code), s);
            (s.aliases || []).forEach((a) => symMap.set(normalizeAttendanceSymbolKey(a), s));
          });

          let updatedCount = 0;
          const updatedCells: AttendanceRecordCell[] = [];
          for (const cell of Object.values(store.records)) {
            if (cell.year === year && cell.month === month) {
              const rule = symMap.get(normalizeAttendanceSymbolKey(cell.symbolCode));
              if (rule) {
                cell.ruleSnapshot = extractWeightsFromRule(rule);
                cell.updatedAtMs = nowMs;
                updatedCells.push(cell);
                updatedCount += 1;
              }
            }
          }
          store.auditLogs.unshift({
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType: "RECALCULATE_PERIOD",
            year,
            month,
            detail: `Tính lại ${updatedCount} ô công tháng ${month}/${year} theo bộ ký hiệu hiện tại`,
          });
          return { updatedCount, cells: updatedCells };
        });
        return res.json({ success: true, data: result });
      }

      await ensureAttendancePgSchema(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const [symRes, recRes] = await Promise.all([
          client.query(`SELECT * FROM his_attendance_symbols`),
          client.query(`SELECT * FROM his_attendance_records WHERE year = $1 AND month = $2`, [year, month]),
        ]);
        const symMap = new Map<string, AttendanceSymbolRule>();
        symRes.rows.map(mapPgSymbolRow).forEach((s) => {
          symMap.set(normalizeAttendanceSymbolKey(s.code), s);
          (s.aliases || []).forEach((a) => symMap.set(normalizeAttendanceSymbolKey(a), s));
        });

        let updatedCount = 0;
        const updatedCells: AttendanceRecordCell[] = [];
        for (const r of recRes.rows) {
          const cell = mapPgRecordRow(r);
          const rule = symMap.get(normalizeAttendanceSymbolKey(cell.symbolCode));
          if (rule) {
            const snap = extractWeightsFromRule(rule);
            await client.query(
              `UPDATE his_attendance_records SET rule_snapshot = $1::jsonb, updated_at_ms = $2 WHERE id = $3`,
              [JSON.stringify(snap), nowMs, cell.id]
            );
            updatedCells.push({ ...cell, ruleSnapshot: snap, updatedAtMs: nowMs });
            updatedCount += 1;
          }
        }

        await appendAuditLogsPg(client, [
          {
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType: "RECALCULATE_PERIOD",
            year,
            month,
            detail: `Tính lại ${updatedCount} ô công tháng ${month}/${year} theo bộ ký hiệu hiện tại`,
          },
        ]);
        await client.query("COMMIT");
        return res.json({ success: true, data: { updatedCount, cells: updatedCells } });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      sendRouteError(res, err, "Không thể tính lại kỳ chấm công.");
    }
  });

  // 5. SYMBOL DICTIONARY CRUD
  app.get("/api/attendance/symbols", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const pool = getSharedPgPool();
      const actor = await resolveAttendanceActor(req);
      if (!actor.permissions.canViewAttendance) {
        return res.status(403).json({ success: false, error: "Không có quyền xem ký hiệu chấm công." });
      }
      if (!pool) {
        const list = [...loadFileStore().symbols].sort((a, b) => a.sortOrder - b.sortOrder);
        return res.json({ success: true, data: list });
      }
      await ensureAttendancePgSchema(pool);
      const result = await pool.query(`SELECT * FROM his_attendance_symbols ORDER BY sort_order ASC, code ASC`);
      return res.json({ success: true, data: result.rows.map(mapPgSymbolRow) });
    } catch (err) {
      sendRouteError(res, err, "Không thể tải danh mục ký hiệu.");
    }
  });

  app.post("/api/attendance/symbols", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const pool = getSharedPgPool();
      const actor = await resolveAttendanceActor(req);
      if (!actor.permissions.canManageAttendanceSymbols) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền quản lý danh mục ký hiệu chấm công.",
        });
      }

      const body = req.body || {};
      const cleanCode = String(body.code || "").trim();
      const cleanDesc = String(body.description || "").trim();
      if (!cleanCode || !cleanDesc) {
        return res.status(400).json({
          success: false,
          error: "Vui lòng nhập đầy đủ mã ký hiệu và diễn giải.",
        });
      }

      const nowMs = Date.now();
      const nowIso = new Date().toISOString();
      const ruleId = String(body.id || `SYM-${crypto.randomUUID().slice(0, 6).toUpperCase()}`);
      const nextRule: AttendanceSymbolRule = {
        id: ruleId,
        code: cleanCode,
        description: cleanDesc,
        dayValueType: body.dayValueType || "full",
        category: body.category || "working",
        isActive: body.isActive !== false,
        isSystemDefault: Boolean(body.isSystemDefault),
        sortOrder: Number(body.sortOrder) || 100,
        colorToken: body.colorToken || "slate",
        aliases: Array.isArray(body.aliases) ? body.aliases.map((a: unknown) => String(a).trim()).filter(Boolean) : [],
        workDaysWeight: Number(body.workDaysWeight) || 0,
        fieldScreeningWeight: Number(body.fieldScreeningWeight) || 0,
        prenatalWeight: Number(body.prenatalWeight) || 0,
        childSickWeight: Number(body.childSickWeight) || 0,
        annualLeaveWeight: Number(body.annualLeaveWeight) || 0,
        compensatoryLeaveWeight: Number(body.compensatoryLeaveWeight) || 0,
        holidayWeight: Number(body.holidayWeight) || 0,
        sickLeaveWeight: Number(body.sickLeaveWeight) || 0,
        funeralWeddingWeight: Number(body.funeralWeddingWeight) || 0,
        businessTripWeight: Number(body.businessTripWeight) || 0,
        studyWeight: Number(body.studyWeight) || 0,
        unpaidLeaveWeight: Number(body.unpaidLeaveWeight) || 0,
        maternityWeight: Number(body.maternityWeight) || 0,
        practiceWeight: Number(body.practiceWeight) || 0,
        otherWeight: Number(body.otherWeight) || 0,
        updatedAtMs: nowMs,
      };

      const normTarget = normalizeAttendanceSymbolKey(nextRule.code);

      if (!pool) {
        const saved = await runSerializedFileTx((store) => {
          const dup = store.symbols.find(
            (s) => s.id !== nextRule.id && normalizeAttendanceSymbolKey(s.code) === normTarget
          );
          if (dup) {
            throw Object.assign(new Error(`Ký hiệu "${nextRule.code}" đã tồn tại.`), { statusCode: 409 });
          }
          const idx = store.symbols.findIndex((s) => s.id === nextRule.id);
          const actionType = idx >= 0 ? "SYMBOL_UPDATE" : "SYMBOL_CREATE";
          if (idx >= 0) {
            store.symbols[idx] = nextRule;
          } else {
            store.symbols.push(nextRule);
          }
          store.auditLogs.unshift({
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType,
            newValue: nextRule.code,
            detail: `${idx >= 0 ? "Cập nhật" : "Thêm mới"} ký hiệu ${nextRule.code} (${nextRule.description})`,
          });
          return nextRule;
        });
        return res.json({ success: true, data: saved });
      }

      await ensureAttendancePgSchema(pool);
      const existingAll = await pool.query(`SELECT id, code FROM his_attendance_symbols`);
      const dup = existingAll.rows.find(
        (r) => r.id !== nextRule.id && normalizeAttendanceSymbolKey(r.code) === normTarget
      );
      if (dup) {
        return res.status(409).json({ success: false, error: `Ký hiệu "${nextRule.code}" đã tồn tại.` });
      }
      const isExisting = existingAll.rows.some((r) => r.id === nextRule.id);

      await pool.query(
        `INSERT INTO his_attendance_symbols (
          id, code, description, day_value_type, category, is_active, is_system_default,
          sort_order, color_token, aliases, weights, updated_at_ms
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12)
        ON CONFLICT (id) DO UPDATE SET
          code = EXCLUDED.code,
          description = EXCLUDED.description,
          day_value_type = EXCLUDED.day_value_type,
          category = EXCLUDED.category,
          is_active = EXCLUDED.is_active,
          sort_order = EXCLUDED.sort_order,
          color_token = EXCLUDED.color_token,
          aliases = EXCLUDED.aliases,
          weights = EXCLUDED.weights,
          updated_at_ms = EXCLUDED.updated_at_ms`,
        [
          nextRule.id,
          nextRule.code,
          nextRule.description,
          nextRule.dayValueType,
          nextRule.category,
          nextRule.isActive,
          Boolean(nextRule.isSystemDefault),
          nextRule.sortOrder,
          nextRule.colorToken,
          JSON.stringify(nextRule.aliases || []),
          JSON.stringify(extractWeightsFromRule(nextRule)),
          nowMs,
        ]
      );

      await pool.query(
        `INSERT INTO his_attendance_audit_logs (
          id, created_at, created_at_ms, actor_id, actor_name, action_type, new_value, detail
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          `AUD-${crypto.randomUUID().slice(0, 8)}`,
          nowIso,
          nowMs,
          actor.actorId,
          actor.actorName,
          isExisting ? "SYMBOL_UPDATE" : "SYMBOL_CREATE",
          nextRule.code,
          `${isExisting ? "Cập nhật" : "Thêm mới"} ký hiệu ${nextRule.code} (${nextRule.description})`,
        ]
      );

      markFallbackWrite("attendance", "his_attendance_symbols");
      return res.json({ success: true, data: nextRule });
    } catch (err) {
      sendRouteError(res, err, "Không thể lưu ký hiệu chấm công.");
    }
  });

  // 6. ANNUAL LEAVE BALANCES (Save individual / Batch Excel Import)
  app.put("/api/attendance/leave-balances", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const pool = getSharedPgPool();
      const actor = await resolveAttendanceActor(req);
      if (!actor.permissions.canManageLeaveBalances) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền điều chỉnh quỹ phép năm nhân viên.",
        });
      }

      const items = Array.isArray(req.body?.items) ? req.body.items : [req.body];
      const importSummary = req.body?.importSummary as
        | { fileName: string; totalRows: number; importedCount: number; skippedCount: number }
        | undefined;
      const nowMs = Date.now();
      const nowIso = new Date().toISOString();

      const validItems: AnnualLeaveBalanceRecord[] = items
        .filter((it: any) => it && it.userId && Number.isInteger(Number(it.year)))
        .map((it: any) => {
          const year = Number(it.year);
          const userId = String(it.userId).trim();
          const hasOcc =
            it.occupationalBonus !== undefined &&
            it.occupationalBonus !== null &&
            it.occupationalBonus !== "";
          return {
            id: `${year}:${userId}`,
            year,
            userId,
            openingBalance: Number(it.openingBalance) || 0,
            annualEntitlement: Number(it.annualEntitlement) || 0,
            occupationalBonus: hasOcc ? Number(it.occupationalBonus) || 0 : undefined,
            seniorityBonus: Number(it.seniorityBonus) || 0,
            seniorityMode: it.seniorityMode === "manual" ? "manual" : "auto",
            approvedAdjustments: Number(it.approvedAdjustments) || 0,
            eligibleCarryOver: Number(it.eligibleCarryOver) || 0,
            manualMonthlyOverride: it.manualMonthlyOverride || undefined,
            note: it.note ? String(it.note) : undefined,
            version: (Number(it.version) || 0) + 1,
            updatedById: actor.actorId,
            updatedByName: actor.actorName,
            updatedAtMs: nowMs,
          };
        });

      if (validItems.length === 0) {
        return res.status(400).json({ success: false, error: "Dữ liệu số dư phép năm không hợp lệ." });
      }

      if (!pool) {
        const saved = await runSerializedFileTx((store) => {
          const out: AnnualLeaveBalanceRecord[] = [];
          for (const rec of validItems) {
            const prev = store.leaveBalances[rec.id];
            const nextRec: AnnualLeaveBalanceRecord = {
              ...rec,
              version: (prev?.version || 0) + 1,
            };
            store.leaveBalances[rec.id] = nextRec;
            out.push(nextRec);
            store.auditLogs.unshift({
              id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
              createdAt: nowIso,
              createdAtMs: nowMs,
              actorId: actor.actorId,
              actorName: actor.actorName,
              actionType: importSummary ? "BALANCE_IMPORT" : "BALANCE_UPDATE",
              year: rec.year,
              targetUserId: rec.userId,
              newValue: `Đầu kỳ=${rec.openingBalance}, Gốc=${rec.annualEntitlement}, Nghề nghiệp=${rec.occupationalBonus ?? "theo HS"}, Thâm niên=${rec.seniorityMode === "manual" ? rec.seniorityBonus : "tự động"}, ĐC=${rec.approvedAdjustments}`,
              importSource: importSummary?.fileName,
            });
          }
          if (importSummary) {
            store.importHistory.unshift({
              id: `IMP-${crypto.randomUUID().slice(0, 8)}`,
              importType: "annual_leave_balances",
              fileName: importSummary.fileName,
              year: validItems[0].year,
              totalRows: importSummary.totalRows,
              importedCellsOrRows: importSummary.importedCount,
              skippedCount: importSummary.skippedCount,
              status: "completed",
              actorId: actor.actorId,
              actorName: actor.actorName,
              createdAt: nowIso,
              createdAtMs: nowMs,
            });
          }
          return out;
        });
        return res.json({ success: true, data: saved });
      }

      await ensureAttendancePgSchema(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out: AnnualLeaveBalanceRecord[] = [];
        const audits: AttendanceAuditLogItem[] = [];
        for (const rec of validItems) {
          const prevRes = await client.query<{ version: number }>(
            `SELECT version FROM his_annual_leave_balances WHERE id = $1`,
            [rec.id]
          );
          const nextVer = (Number(prevRes.rows[0]?.version) || 0) + 1;
          await client.query(
            `INSERT INTO his_annual_leave_balances (
              id, year, user_id, opening_balance, annual_entitlement, occupational_bonus,
              seniority_bonus, seniority_mode, approved_adjustments, eligible_carry_over,
              manual_monthly_override, note, version, updated_by_id, updated_by_name, updated_at_ms
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16)
            ON CONFLICT (id) DO UPDATE SET
              opening_balance = EXCLUDED.opening_balance,
              annual_entitlement = EXCLUDED.annual_entitlement,
              occupational_bonus = EXCLUDED.occupational_bonus,
              seniority_bonus = EXCLUDED.seniority_bonus,
              seniority_mode = EXCLUDED.seniority_mode,
              approved_adjustments = EXCLUDED.approved_adjustments,
              eligible_carry_over = EXCLUDED.eligible_carry_over,
              manual_monthly_override = EXCLUDED.manual_monthly_override,
              note = EXCLUDED.note,
              version = EXCLUDED.version,
              updated_by_id = EXCLUDED.updated_by_id,
              updated_by_name = EXCLUDED.updated_by_name,
              updated_at_ms = EXCLUDED.updated_at_ms`,
            [
              rec.id,
              rec.year,
              rec.userId,
              rec.openingBalance,
              rec.annualEntitlement,
              rec.occupationalBonus !== undefined ? rec.occupationalBonus : null,
              rec.seniorityBonus,
              rec.seniorityMode === "manual" ? "manual" : "auto",
              rec.approvedAdjustments,
              rec.eligibleCarryOver,
              rec.manualMonthlyOverride ? JSON.stringify(rec.manualMonthlyOverride) : null,
              rec.note || null,
              nextVer,
              actor.actorId,
              actor.actorName,
              nowMs,
            ]
          );
          out.push({ ...rec, version: nextVer });
          audits.push({
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType: importSummary ? "BALANCE_IMPORT" : "BALANCE_UPDATE",
            year: rec.year,
            targetUserId: rec.userId,
            newValue: `Đầu kỳ=${rec.openingBalance}, Gốc=${rec.annualEntitlement}, Nghề nghiệp=${rec.occupationalBonus ?? "theo HS"}, Thâm niên=${rec.seniorityMode === "manual" ? rec.seniorityBonus : "tự động"}, ĐC=${rec.approvedAdjustments}`,
            importSource: importSummary?.fileName,
          });
        }
        if (importSummary) {
          await client.query(
            `INSERT INTO his_attendance_import_history (
              id, import_type, file_name, year, total_rows, imported_count,
              skipped_count, status, actor_id, actor_name, created_at, created_at_ms
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
              `IMP-${crypto.randomUUID().slice(0, 8)}`,
              "annual_leave_balances",
              importSummary.fileName,
              validItems[0].year,
              importSummary.totalRows,
              importSummary.importedCount,
              importSummary.skippedCount,
              "completed",
              actor.actorId,
              actor.actorName,
              nowIso,
              nowMs,
            ]
          );
        }
        await appendAuditLogsPg(client, audits.slice(0, 200));
        await client.query("COMMIT");
        return res.json({ success: true, data: out });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      sendRouteError(res, err, "Không thể lưu quỹ phép năm.");
    }
  });

  // 7. LEAVE REQUESTS CREATE / UPDATE & WORKFLOW TRANSITIONS
  app.get("/api/attendance/leave-requests", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const yearParam = req.query.year ? Number(req.query.year) : null;
      const pool = getSharedPgPool();
      const settings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, settings);

      if (!pool) {
        const all = Object.values(loadFileStore().leaveRequests);
        const filtered = yearParam ? all.filter((r) => r.year === yearParam) : all;
        return res.json({
          success: true,
          data: filtered.sort((a, b) => b.updatedAtMs - a.updatedAtMs),
        });
      }

      await ensureAttendancePgSchema(pool);
      const result = yearParam
        ? await pool.query(
            `SELECT * FROM his_attendance_leave_requests WHERE year = $1 ORDER BY updated_at_ms DESC`,
            [yearParam]
          )
        : await pool.query(
            `SELECT * FROM his_attendance_leave_requests ORDER BY updated_at_ms DESC LIMIT 1000`
          );

      let list = result.rows.map(mapPgLeaveRequestRow);
      if (
        !actor.access.isSystemAdmin &&
        !actor.access.isDepartmentWide &&
        !actor.permissions.canViewAttendance &&
        !actor.permissions.canApproveLeave &&
        !actor.permissions.canApproveAttendanceLeave
      ) {
        list = list.filter((r) => r.userId === actor.actorId || r.status === "Approved");
      }

      return res.json({ success: true, data: list });
    } catch (err) {
      sendRouteError(res, err, "Không thể tải danh sách đơn nghỉ phép.");
    }
  });

  app.post("/api/attendance/leave-requests", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const pool = getSharedPgPool();
      const settings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, settings);
      const body = req.body || {};

      const targetUserId = String(body.userId || actor.actorId).trim();
      const canCreateForOthers =
        actor.access.isSystemAdmin ||
        actor.permissions.canEditAttendance ||
        actor.permissions.canManageLeaveBalances ||
        actor.permissions.canApproveAttendanceLeave ||
        actor.permissions.canApproveLeave;
      if (targetUserId !== actor.actorId && !canCreateForOthers) {
        return res.status(403).json({
          success: false,
          error: "Bạn chỉ có thể tạo đơn nghỉ phép cho chính mình.",
        });
      }

      const dates = Array.isArray(body.dates) ? body.dates : [];
      if (dates.length === 0) {
        return res.status(400).json({ success: false, error: "Vui lòng chọn ít nhất một ngày nghỉ." });
      }
      const totalDays = dates.reduce(
        (sum: number, d: any) => sum + (Number(d?.weight) || (d?.duration === "full" ? 1 : 0.5)),
        0
      );
      const year = Number(body.year) || Number(String(dates[0]?.date || "").slice(0, 4)) || new Date().getFullYear();
      const desiredStatus = body.status === "Submitted" ? "Submitted" : "Draft";
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      const reqId = String(body.id || `LR-${crypto.randomUUID().slice(0, 8).toUpperCase()}`);

      const newReq: AttendanceLeaveRequest = {
        id: reqId,
        userId: targetUserId,
        userName: String(body.userName || actor.actorName),
        department: String(body.department || "Khoa Cận Lâm Sàng"),
        room: body.room ? String(body.room) : undefined,
        year,
        leaveCategory: body.leaveCategory || "annual_leave",
        symbolCode: String(body.symbolCode || "P"),
        dates,
        totalDays: Math.round(totalDays * 100) / 100,
        reason: String(body.reason || "").trim(),
        substituteUserId: body.substituteUserId || undefined,
        substituteUserName: body.substituteUserName || undefined,
        status: desiredStatus,
        submittedAt: desiredStatus === "Submitted" ? nowIso : undefined,
        syncedToAttendance: false,
        auditHistory: [
          {
            action: desiredStatus === "Submitted" ? "Tạo & gửi duyệt đơn" : "Lưu nháp đơn nghỉ phép",
            actorId: actor.actorId,
            actorName: actor.actorName,
            timestamp: nowIso,
            nextStatus: desiredStatus,
          },
        ],
        version: 1,
        createdAt: nowIso,
        updatedAtMs: nowMs,
      };

      const canEditApproved =
        actor.access.isSystemAdmin ||
        actor.permissions.canApproveAttendanceLeave ||
        actor.permissions.canApproveLeave ||
        actor.permissions.canEditAttendance;

      const resolveHalfOrFullRule = (
        symMap: Map<string, AttendanceSymbolRule>,
        baseCode: string,
        duration: string
      ): AttendanceSymbolRule | undefined => {
        const cleanBase = (baseCode || "P").trim();
        let targetCode = cleanBase;
        if (duration !== "full") {
          const halfCandidate = cleanBase.startsWith("1/2") ? cleanBase : `1/2${cleanBase}`;
          if (symMap.has(normalizeAttendanceSymbolKey(halfCandidate))) {
            targetCode = halfCandidate;
          } else if (cleanBase === "P") {
            targetCode = "1/2P";
          }
        }
        return (
          symMap.get(normalizeAttendanceSymbolKey(targetCode)) ||
          symMap.get(normalizeAttendanceSymbolKey(cleanBase)) ||
          symMap.get("P")
        );
      };

      if (!pool) {
        const saved = await runSerializedFileTx((store) => {
          const existing = store.leaveRequests[reqId];
          if (existing?.status === "Cancelled") {
            throw Object.assign(
              new Error("Không thể chỉnh sửa đơn đã hủy."),
              { statusCode: 400 }
            );
          }
          if (existing?.status === "Approved" && !canEditApproved) {
            throw Object.assign(
              new Error("Chỉ Admin hoặc người có quyền phê duyệt mới được chỉnh sửa đơn đã duyệt."),
              { statusCode: 403 }
            );
          }
          if (existing && existing.userId !== actor.actorId && !canCreateForOthers) {
            throw Object.assign(
              new Error("Bạn không có quyền chỉnh sửa đơn nghỉ phép của người khác."),
              { statusCode: 403 }
            );
          }

          const dupCheck = detectExactOrOverlappingLeave({
            userId: targetUserId,
            userName: newReq.userName,
            leaveCategory: newReq.leaveCategory,
            dates: newReq.dates,
            reason: newReq.reason,
            existingRequests: Object.values(store.leaveRequests),
            excludeRequestId: existing ? reqId : undefined,
          });
          if (!existing && dupCheck.exactDuplicate) {
            return dupCheck.exactDuplicate;
          }
          if (dupCheck.overlappingDates.length > 0) {
            const uniqueDates = Array.from(new Set(dupCheck.overlappingDates.map((o) => o.date))).join(", ");
            throw Object.assign(
              new Error(`Nhân viên đã có đơn nghỉ phép trùng ngày (${uniqueDates}). Vui lòng kiểm tra hoặc chỉnh sửa đơn hiện có.`),
              { statusCode: 409 }
            );
          }

          const keepApproved = existing?.status === "Approved";
          const nextStatus: AttendanceLeaveRequest["status"] = keepApproved
            ? "Approved"
            : desiredStatus;

          const finalReq: AttendanceLeaveRequest = existing
            ? {
                ...newReq,
                status: nextStatus,
                submittedAt: keepApproved ? existing.submittedAt : newReq.submittedAt,
                reviewedById: keepApproved ? existing.reviewedById : undefined,
                reviewedByName: keepApproved ? existing.reviewedByName : undefined,
                reviewedAt: keepApproved ? existing.reviewedAt : undefined,
                reviewNote: keepApproved ? existing.reviewNote : undefined,
                syncedToAttendance:
                  keepApproved && settings.leavePolicy.syncApprovedLeaveToAttendance
                    ? true
                    : false,
                createdAt: existing.createdAt,
                version: existing.version + 1,
                auditHistory: [
                  ...existing.auditHistory,
                  {
                    action: keepApproved
                      ? "Chỉnh sửa đơn đã duyệt"
                      : desiredStatus === "Submitted"
                        ? "Cập nhật & gửi duyệt"
                        : "Cập nhật bản nháp",
                    actorId: actor.actorId,
                    actorName: actor.actorName,
                    timestamp: nowIso,
                    prevStatus: existing.status,
                    nextStatus,
                  },
                ],
              }
            : newReq;

          if (keepApproved) {
            // Remove previously synced unlocked cells for this request before re-syncing
            for (const [cid, cell] of Object.entries(store.records)) {
              if (cell.linkedLeaveRequestId === reqId) {
                const pKey = `${cell.year}-${String(cell.month).padStart(2, "0")}`;
                if (store.periods[pKey]?.status !== "locked") {
                  delete store.records[cid];
                }
              }
            }
            if (settings.leavePolicy.syncApprovedLeaveToAttendance) {
              const symMap = new Map<string, AttendanceSymbolRule>();
              store.symbols.forEach((s) => symMap.set(normalizeAttendanceSymbolKey(s.code), s));
              for (const d of finalReq.dates) {
                const [yStr, mStr, dayStr] = String(d.date || "").split("-");
                const y = Number(yStr);
                const m = Number(mStr);
                const day = Number(dayStr);
                if (!y || !m || !day) continue;
                const periodKey = `${y}-${String(m).padStart(2, "0")}`;
                if (store.periods[periodKey]?.status === "locked") continue;
                const cellId = `${periodKey}:${finalReq.userId}:${day}`;
                const existingCell = store.records[cellId];
                if (
                  existingCell?.symbolCode &&
                  existingCell.linkedLeaveRequestId !== reqId &&
                  existingCell.source !== "leave_sync"
                ) {
                  continue;
                }
                const rule = resolveHalfOrFullRule(symMap, finalReq.symbolCode, d.duration);
                if (!rule) continue;
                store.records[cellId] = {
                  id: cellId,
                  year: y,
                  month: m,
                  userId: finalReq.userId,
                  dayOfMonth: day,
                  symbolCode: rule.code,
                  rawSymbol: rule.code,
                  note: `Đồng bộ từ đơn nghỉ phép ${finalReq.id}`,
                  source: "leave_sync",
                  linkedLeaveRequestId: finalReq.id,
                  ruleSnapshot: extractWeightsFromRule(rule),
                  version: existingCell ? existingCell.version + 1 : 1,
                  updatedById: actor.actorId,
                  updatedByName: actor.actorName,
                  updatedAtMs: nowMs,
                };
              }
            }
          }

          store.leaveRequests[reqId] = finalReq;
          store.auditLogs.unshift({
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType: keepApproved
              ? "LEAVE_APPROVE"
              : desiredStatus === "Submitted"
                ? "LEAVE_SUBMIT"
                : "LEAVE_CREATE",
            year,
            targetUserId,
            targetUserName: finalReq.userName,
            newValue: `${finalReq.totalDays} ngày (${finalReq.symbolCode})`,
            detail: finalReq.reason,
          });
          return finalReq;
        });
        return res.json({ success: true, data: saved });
      }

      await ensureAttendancePgSchema(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const existingRes = await client.query(
          `SELECT * FROM his_attendance_leave_requests WHERE id = $1 FOR UPDATE`,
          [reqId]
        );
        const existingRow = existingRes.rows[0];
        const existing = existingRow ? mapPgLeaveRequestRow(existingRow) : null;
        if (existing?.status === "Cancelled") {
          await client.query("ROLLBACK");
          return res.status(400).json({ success: false, error: "Không thể chỉnh sửa đơn đã hủy." });
        }
        if (existing?.status === "Approved" && !canEditApproved) {
          await client.query("ROLLBACK");
          return res.status(403).json({
            success: false,
            error: "Chỉ Admin hoặc người có quyền phê duyệt mới được chỉnh sửa đơn đã duyệt.",
          });
        }
        if (existing && existing.userId !== actor.actorId && !canCreateForOthers) {
          await client.query("ROLLBACK");
          return res.status(403).json({
            success: false,
            error: "Bạn không có quyền chỉnh sửa đơn nghỉ phép của người khác.",
          });
        }

        // Serialize concurrent leave creation/updates for the same employee + year
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `attendance_leave:${year}:${targetUserId}`,
        ]);

        const sameUserRes = await client.query(
          `SELECT * FROM his_attendance_leave_requests
           WHERE user_id = $1 AND year = $2 AND status NOT IN ('Cancelled', 'Rejected')`,
          [targetUserId, year]
        );
        const activeUserRequests = sameUserRes.rows.map(mapPgLeaveRequestRow);
        const dupCheck = detectExactOrOverlappingLeave({
          userId: targetUserId,
          userName: newReq.userName,
          leaveCategory: newReq.leaveCategory,
          dates: newReq.dates,
          reason: newReq.reason,
          existingRequests: activeUserRequests,
          excludeRequestId: existing ? reqId : undefined,
        });
        if (!existing && dupCheck.exactDuplicate) {
          await client.query("COMMIT");
          return res.json({
            success: true,
            data: dupCheck.exactDuplicate,
            deduplicated: true,
          });
        }
        if (dupCheck.overlappingDates.length > 0) {
          await client.query("ROLLBACK");
          const uniqueDates = Array.from(new Set(dupCheck.overlappingDates.map((o) => o.date))).join(", ");
          return res.status(409).json({
            success: false,
            error: `Nhân viên đã có đơn nghỉ phép trùng ngày (${uniqueDates}). Vui lòng kiểm tra hoặc chỉnh sửa đơn hiện có.`,
          });
        }

        const keepApproved = existing?.status === "Approved";
        const nextStatus: AttendanceLeaveRequest["status"] = keepApproved
          ? "Approved"
          : desiredStatus;

        const finalReq: AttendanceLeaveRequest = existing
          ? {
              ...newReq,
              status: nextStatus,
              submittedAt: keepApproved ? existing.submittedAt : newReq.submittedAt,
              reviewedById: keepApproved ? existing.reviewedById : undefined,
              reviewedByName: keepApproved ? existing.reviewedByName : undefined,
              reviewedAt: keepApproved ? existing.reviewedAt : undefined,
              reviewNote: keepApproved ? existing.reviewNote : undefined,
              syncedToAttendance:
                keepApproved && settings.leavePolicy.syncApprovedLeaveToAttendance
                  ? true
                  : false,
              createdAt: existing.createdAt,
              version: existing.version + 1,
              auditHistory: [
                ...existing.auditHistory,
                {
                  action: keepApproved
                    ? "Chỉnh sửa đơn đã duyệt"
                    : desiredStatus === "Submitted"
                      ? "Cập nhật & gửi duyệt"
                      : "Cập nhật bản nháp",
                  actorId: actor.actorId,
                  actorName: actor.actorName,
                  timestamp: nowIso,
                  prevStatus: existing.status,
                  nextStatus,
                },
              ],
            }
          : newReq;

        await client.query(
          `INSERT INTO his_attendance_leave_requests (
            id, user_id, user_name, department, room, year, leave_category, symbol_code,
            dates, total_days, reason, substitute_user_id, substitute_user_name,
            status, submitted_at, reviewed_by_id, reviewed_by_name, reviewed_at, review_note,
            synced_to_attendance, audit_history, version, created_at, updated_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22,$23,$24)
          ON CONFLICT (id) DO UPDATE SET
            user_id = EXCLUDED.user_id,
            user_name = EXCLUDED.user_name,
            department = EXCLUDED.department,
            room = EXCLUDED.room,
            year = EXCLUDED.year,
            leave_category = EXCLUDED.leave_category,
            symbol_code = EXCLUDED.symbol_code,
            dates = EXCLUDED.dates,
            total_days = EXCLUDED.total_days,
            reason = EXCLUDED.reason,
            substitute_user_id = EXCLUDED.substitute_user_id,
            substitute_user_name = EXCLUDED.substitute_user_name,
            status = EXCLUDED.status,
            submitted_at = EXCLUDED.submitted_at,
            reviewed_by_id = EXCLUDED.reviewed_by_id,
            reviewed_by_name = EXCLUDED.reviewed_by_name,
            reviewed_at = EXCLUDED.reviewed_at,
            review_note = EXCLUDED.review_note,
            synced_to_attendance = EXCLUDED.synced_to_attendance,
            audit_history = EXCLUDED.audit_history,
            version = EXCLUDED.version,
            updated_at_ms = EXCLUDED.updated_at_ms`,
          [
            finalReq.id,
            finalReq.userId,
            finalReq.userName,
            finalReq.department,
            finalReq.room || null,
            finalReq.year,
            finalReq.leaveCategory,
            finalReq.symbolCode,
            JSON.stringify(finalReq.dates),
            finalReq.totalDays,
            finalReq.reason,
            finalReq.substituteUserId || null,
            finalReq.substituteUserName || null,
            finalReq.status,
            finalReq.submittedAt || null,
            finalReq.reviewedById || null,
            finalReq.reviewedByName || null,
            finalReq.reviewedAt || null,
            finalReq.reviewNote || null,
            Boolean(finalReq.syncedToAttendance),
            JSON.stringify(finalReq.auditHistory),
            finalReq.version,
            finalReq.createdAt,
            nowMs,
          ]
        );

        if (keepApproved) {
          // Clear previously synced cells for this request in unlocked periods
          const oldLinkedRes = await client.query(
            `SELECT id, year, month FROM his_attendance_records WHERE linked_leave_request_id = $1`,
            [reqId]
          );
          for (const oldCell of oldLinkedRes.rows) {
            const pKey = `${oldCell.year}-${String(oldCell.month).padStart(2, "0")}`;
            const pRes = await client.query(
              `SELECT status FROM his_attendance_periods WHERE period_key = $1 LIMIT 1`,
              [pKey]
            );
            if (pRes.rows[0]?.status !== "locked") {
              await client.query(`DELETE FROM his_attendance_records WHERE id = $1`, [oldCell.id]);
            }
          }

          if (settings.leavePolicy.syncApprovedLeaveToAttendance) {
            const symRes = await client.query(`SELECT * FROM his_attendance_symbols`);
            const symMap = new Map<string, AttendanceSymbolRule>();
            symRes.rows.map(mapPgSymbolRow).forEach((s) =>
              symMap.set(normalizeAttendanceSymbolKey(s.code), s)
            );
            for (const d of finalReq.dates) {
              const [yStr, mStr, dayStr] = String(d.date || "").split("-");
              const y = Number(yStr);
              const m = Number(mStr);
              const day = Number(dayStr);
              if (!y || !m || !day) continue;
              const periodKey = `${y}-${String(m).padStart(2, "0")}`;
              const periodRes = await client.query(
                `SELECT status FROM his_attendance_periods WHERE period_key = $1 LIMIT 1`,
                [periodKey]
              );
              if (periodRes.rows[0]?.status === "locked") continue;

              const cellId = `${periodKey}:${finalReq.userId}:${day}`;
              const checkCell = await client.query(
                `SELECT id, symbol_code, source, linked_leave_request_id, version FROM his_attendance_records WHERE id = $1 LIMIT 1`,
                [cellId]
              );
              const existingCell = checkCell.rows[0];
              if (
                existingCell?.symbol_code &&
                existingCell.linked_leave_request_id !== reqId &&
                existingCell.source !== "leave_sync"
              ) {
                continue;
              }
              const rule = resolveHalfOrFullRule(symMap, finalReq.symbolCode, d.duration);
              if (!rule) continue;
              const snapshot = extractWeightsFromRule(rule);
              const nextVer = existingCell ? (Number(existingCell.version) || 1) + 1 : 1;
              await client.query(
                `INSERT INTO his_attendance_records (
                  id, year, month, user_id, day_of_month, symbol_code, raw_symbol, note,
                  source, linked_leave_request_id, rule_snapshot, version,
                  updated_by_id, updated_by_name, updated_at_ms
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15)
                ON CONFLICT (id) DO UPDATE SET
                  symbol_code = EXCLUDED.symbol_code,
                  raw_symbol = EXCLUDED.raw_symbol,
                  note = EXCLUDED.note,
                  source = EXCLUDED.source,
                  linked_leave_request_id = EXCLUDED.linked_leave_request_id,
                  rule_snapshot = EXCLUDED.rule_snapshot,
                  version = EXCLUDED.version,
                  updated_by_id = EXCLUDED.updated_by_id,
                  updated_by_name = EXCLUDED.updated_by_name,
                  updated_at_ms = EXCLUDED.updated_at_ms`,
                [
                  cellId,
                  y,
                  m,
                  finalReq.userId,
                  day,
                  rule.code,
                  rule.code,
                  `Đồng bộ từ đơn nghỉ phép ${finalReq.id}`,
                  "leave_sync",
                  finalReq.id,
                  JSON.stringify(snapshot),
                  nextVer,
                  actor.actorId,
                  actor.actorName,
                  nowMs,
                ]
              );
            }
          }
        }

        await appendAuditLogsPg(client, [
          {
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType: keepApproved
              ? "LEAVE_APPROVE"
              : desiredStatus === "Submitted"
                ? "LEAVE_SUBMIT"
                : "LEAVE_CREATE",
            year,
            targetUserId,
            targetUserName: finalReq.userName,
            newValue: `${finalReq.totalDays} ngày (${finalReq.symbolCode})`,
            detail: finalReq.reason,
          },
        ]);
        await client.query("COMMIT");
        return res.json({ success: true, data: finalReq });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      sendRouteError(res, err, "Không thể lưu đơn đăng ký nghỉ phép.");
    }
  });

  app.post("/api/attendance/leave-requests/:id/status", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const reqId = String(req.params.id || "").trim();
      const nextStatus = String(req.body?.status || "").trim() as AttendanceLeaveRequest["status"];
      const reviewNote = req.body?.reviewNote ? String(req.body.reviewNote).trim() : undefined;
      const overwriteConflicts = Boolean(req.body?.overwriteConflicts);
      if (!["Submitted", "Approved", "Rejected", "Cancelled"].includes(nextStatus)) {
        return res.status(400).json({ success: false, error: "Trạng thái chuyển đổi không hợp lệ." });
      }

      const pool = getSharedPgPool();
      const settings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, settings);
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();

      const applySyncCells = settings.leavePolicy.syncApprovedLeaveToAttendance;
      const canApproveAnyLeave =
        actor.access.isSystemAdmin ||
        actor.permissions.canApproveAttendanceLeave ||
        actor.permissions.canApproveLeave;

      if (!pool) {
        const result = await runSerializedFileTx((store) => {
          const cur = store.leaveRequests[reqId];
          if (!cur) {
            throw Object.assign(new Error("Không tìm thấy đơn nghỉ phép."), { statusCode: 404 });
          }

          if (nextStatus === "Approved" || nextStatus === "Rejected") {
            if (!canApproveAnyLeave) {
              throw Object.assign(
                new Error("Bạn không có quyền phê duyệt hoặc từ chối đơn nghỉ phép."),
                { statusCode: 403 }
              );
            }
          } else if (nextStatus === "Cancelled" || nextStatus === "Submitted") {
            if (cur.userId !== actor.actorId && !canApproveAnyLeave) {
              throw Object.assign(
                new Error("Bạn không có quyền cập nhật trạng thái đơn nghỉ phép của nhân sự khác."),
                { statusCode: 403 }
              );
            }
          }

          const updated: AttendanceLeaveRequest = {
            ...cur,
            status: nextStatus,
            submittedAt: nextStatus === "Submitted" ? nowIso : cur.submittedAt,
            reviewedById:
              nextStatus === "Approved" || nextStatus === "Rejected" ? actor.actorId : cur.reviewedById,
            reviewedByName:
              nextStatus === "Approved" || nextStatus === "Rejected" ? actor.actorName : cur.reviewedByName,
            reviewedAt:
              nextStatus === "Approved" || nextStatus === "Rejected" ? nowIso : cur.reviewedAt,
            reviewNote: reviewNote || cur.reviewNote,
            syncedToAttendance:
              nextStatus === "Approved" && applySyncCells ? true : cur.syncedToAttendance,
            auditHistory: [
              ...cur.auditHistory,
              {
                action:
                  cur.status === "Approved" && nextStatus === "Approved" && overwriteConflicts
                    ? "Ghi đè đồng bộ lại lên bảng chấm công"
                    : `Chuyển trạng thái -> ${nextStatus}`,
                actorId: actor.actorId,
                actorName: actor.actorName,
                timestamp: nowIso,
                note: reviewNote,
                prevStatus: cur.status,
                nextStatus,
              },
            ],
            version: cur.version + 1,
            updatedAtMs: nowMs,
          };

          const syncedCells: AttendanceRecordCell[] = [];
          const skippedConflicts: Array<{ date: string; existingSymbol: string }> = [];
          if (nextStatus === "Approved" && applySyncCells) {
            const symMap = new Map<string, AttendanceSymbolRule>();
            store.symbols.forEach((s) => symMap.set(normalizeAttendanceSymbolKey(s.code), s));
            for (const d of cur.dates) {
              const [yStr, mStr, dayStr] = d.date.split("-");
              const y = Number(yStr);
              const m = Number(mStr);
              const day = Number(dayStr);
              const periodKey = `${y}-${String(m).padStart(2, "0")}`;
              const isPeriodLocked = store.periods[periodKey]?.status === "locked";
              const cellId = `${periodKey}:${cur.userId}:${day}`;
              const existingCell = store.records[cellId];

              let targetCode = cur.symbolCode || "P";
              if (d.duration !== "full" && targetCode === "P") {
                targetCode = "1/2P";
              }
              const rule = symMap.get(normalizeAttendanceSymbolKey(targetCode)) || symMap.get("P");
              if (!rule) continue;

              if (existingCell?.symbolCode) {
                if (existingCell.symbolCode === rule.code) {
                  continue;
                }
                if (isPeriodLocked) {
                  skippedConflicts.push({
                    date: d.date,
                    existingSymbol: `${existingCell.symbolCode} (Kỳ đã khóa)`,
                  });
                  continue;
                }
                if (!overwriteConflicts) {
                  skippedConflicts.push({
                    date: d.date,
                    existingSymbol: existingCell.symbolCode,
                  });
                  continue;
                }
              } else if (isPeriodLocked) {
                skippedConflicts.push({
                  date: d.date,
                  existingSymbol: "Kỳ đã khóa",
                });
                continue;
              }

              const newCell: AttendanceRecordCell = {
                id: cellId,
                year: y,
                month: m,
                userId: cur.userId,
                dayOfMonth: day,
                symbolCode: rule.code,
                rawSymbol: rule.code,
                note: `Đồng bộ từ đơn nghỉ phép ${cur.id}`,
                source: "leave_sync",
                linkedLeaveRequestId: cur.id,
                ruleSnapshot: extractWeightsFromRule(rule),
                version: existingCell ? existingCell.version + 1 : 1,
                updatedById: actor.actorId,
                updatedByName: actor.actorName,
                updatedAtMs: nowMs,
              };
              store.records[cellId] = newCell;
              syncedCells.push(newCell);
            }
          }

          store.leaveRequests[reqId] = updated;
          store.auditLogs.unshift({
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType:
              nextStatus === "Approved"
                ? "LEAVE_APPROVE"
                : nextStatus === "Rejected"
                  ? "LEAVE_REJECT"
                  : nextStatus === "Cancelled"
                    ? "LEAVE_CANCEL"
                    : "LEAVE_SUBMIT",
            year: cur.year,
            targetUserId: cur.userId,
            targetUserName: cur.userName,
            previousValue: cur.status,
            newValue: nextStatus,
            detail:
              (reviewNote || cur.reason) +
              (overwriteConflicts && syncedCells.length > 0 ? " (Ghi đè ô công xung đột)" : ""),
          });

          return { request: updated, syncedCells, skippedConflicts };
        });
        return res.json({ success: true, data: result });
      }

      await ensureAttendancePgSchema(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const curRes = await client.query(
          `SELECT * FROM his_attendance_leave_requests WHERE id = $1 FOR UPDATE`,
          [reqId]
        );
        if (!curRes.rows[0]) {
          await client.query("ROLLBACK");
          return res.status(404).json({ success: false, error: "Không tìm thấy đơn nghỉ phép." });
        }
        const cur = mapPgLeaveRequestRow(curRes.rows[0]);

        if (nextStatus === "Approved" || nextStatus === "Rejected") {
          if (!canApproveAnyLeave) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              success: false,
              error: "Bạn không có quyền phê duyệt hoặc từ chối đơn nghỉ phép.",
            });
          }
        } else if (cur.userId !== actor.actorId && !canApproveAnyLeave) {
          await client.query("ROLLBACK");
          return res.status(403).json({
            success: false,
            error: "Bạn không có quyền cập nhật trạng thái đơn nghỉ phép của nhân sự khác.",
          });
        }

        const updated: AttendanceLeaveRequest = {
          ...cur,
          status: nextStatus,
          submittedAt: nextStatus === "Submitted" ? nowIso : cur.submittedAt,
          reviewedById:
            nextStatus === "Approved" || nextStatus === "Rejected" ? actor.actorId : cur.reviewedById,
          reviewedByName:
            nextStatus === "Approved" || nextStatus === "Rejected" ? actor.actorName : cur.reviewedByName,
          reviewedAt:
            nextStatus === "Approved" || nextStatus === "Rejected" ? nowIso : cur.reviewedAt,
          reviewNote: reviewNote || cur.reviewNote,
          syncedToAttendance:
            nextStatus === "Approved" && applySyncCells ? true : cur.syncedToAttendance,
          auditHistory: [
            ...cur.auditHistory,
            {
              action:
                cur.status === "Approved" && nextStatus === "Approved" && overwriteConflicts
                  ? "Ghi đè đồng bộ lại lên bảng chấm công"
                  : `Chuyển trạng thái -> ${nextStatus}`,
              actorId: actor.actorId,
              actorName: actor.actorName,
              timestamp: nowIso,
              note: reviewNote,
              prevStatus: cur.status,
              nextStatus,
            },
          ],
          version: cur.version + 1,
          updatedAtMs: nowMs,
        };

        await client.query(
          `UPDATE his_attendance_leave_requests SET
            status = $1,
            submitted_at = $2,
            reviewed_by_id = $3,
            reviewed_by_name = $4,
            reviewed_at = $5,
            review_note = $6,
            synced_to_attendance = $7,
            audit_history = $8::jsonb,
            version = $9,
            updated_at_ms = $10
           WHERE id = $11`,
          [
            updated.status,
            updated.submittedAt || null,
            updated.reviewedById || null,
            updated.reviewedByName || null,
            updated.reviewedAt || null,
            updated.reviewNote || null,
            Boolean(updated.syncedToAttendance),
            JSON.stringify(updated.auditHistory),
            updated.version,
            nowMs,
            reqId,
          ]
        );

        const syncedCells: AttendanceRecordCell[] = [];
        const skippedConflicts: Array<{ date: string; existingSymbol: string }> = [];
        if (nextStatus === "Approved" && applySyncCells) {
          const symRes = await client.query(`SELECT * FROM his_attendance_symbols`);
          const symMap = new Map<string, AttendanceSymbolRule>();
          symRes.rows.map(mapPgSymbolRow).forEach((s) =>
            symMap.set(normalizeAttendanceSymbolKey(s.code), s)
          );

          for (const d of cur.dates) {
            const [yStr, mStr, dayStr] = d.date.split("-");
            const y = Number(yStr);
            const m = Number(mStr);
            const day = Number(dayStr);
            const periodKey = `${y}-${String(m).padStart(2, "0")}`;
            const periodRes = await client.query(
              `SELECT status FROM his_attendance_periods WHERE period_key = $1 LIMIT 1`,
              [periodKey]
            );
            const isPeriodLocked = periodRes.rows[0]?.status === "locked";

            const cellId = `${periodKey}:${cur.userId}:${day}`;
            const checkCell = await client.query(
              `SELECT id, symbol_code, version FROM his_attendance_records WHERE id = $1 LIMIT 1`,
              [cellId]
            );
            const existingRow = checkCell.rows[0];

            let targetCode = cur.symbolCode || "P";
            if (d.duration !== "full" && targetCode === "P") {
              targetCode = "1/2P";
            }
            const rule = symMap.get(normalizeAttendanceSymbolKey(targetCode)) || symMap.get("P");
            if (!rule) continue;

            if (existingRow?.symbol_code) {
              if (String(existingRow.symbol_code) === rule.code) {
                continue;
              }
              if (isPeriodLocked) {
                skippedConflicts.push({
                  date: d.date,
                  existingSymbol: `${existingRow.symbol_code} (Kỳ đã khóa)`,
                });
                continue;
              }
              if (!overwriteConflicts) {
                skippedConflicts.push({
                  date: d.date,
                  existingSymbol: String(existingRow.symbol_code),
                });
                continue;
              }
            } else if (isPeriodLocked) {
              skippedConflicts.push({
                date: d.date,
                existingSymbol: "Kỳ đã khóa",
              });
              continue;
            }

            const snapshot = extractWeightsFromRule(rule);
            const nextVer = existingRow ? (Number(existingRow.version) || 1) + 1 : 1;
            await client.query(
              `INSERT INTO his_attendance_records (
                id, year, month, user_id, day_of_month, symbol_code, raw_symbol, note,
                source, linked_leave_request_id, rule_snapshot, version,
                updated_by_id, updated_by_name, updated_at_ms
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15)
              ON CONFLICT (id) DO UPDATE SET
                symbol_code = EXCLUDED.symbol_code,
                raw_symbol = EXCLUDED.raw_symbol,
                note = EXCLUDED.note,
                source = EXCLUDED.source,
                linked_leave_request_id = EXCLUDED.linked_leave_request_id,
                rule_snapshot = EXCLUDED.rule_snapshot,
                version = EXCLUDED.version,
                updated_by_id = EXCLUDED.updated_by_id,
                updated_by_name = EXCLUDED.updated_by_name,
                updated_at_ms = EXCLUDED.updated_at_ms`,
              [
                cellId,
                y,
                m,
                cur.userId,
                day,
                rule.code,
                rule.code,
                `Đồng bộ từ đơn nghỉ phép ${cur.id}`,
                "leave_sync",
                cur.id,
                JSON.stringify(snapshot),
                nextVer,
                actor.actorId,
                actor.actorName,
                nowMs,
              ]
            );
            syncedCells.push({
              id: cellId,
              year: y,
              month: m,
              userId: cur.userId,
              dayOfMonth: day,
              symbolCode: rule.code,
              rawSymbol: rule.code,
              note: `Đồng bộ từ đơn nghỉ phép ${cur.id}`,
              source: "leave_sync",
              linkedLeaveRequestId: cur.id,
              ruleSnapshot: snapshot,
              version: nextVer,
              updatedById: actor.actorId,
              updatedByName: actor.actorName,
              updatedAtMs: nowMs,
            });
          }
        }

        await appendAuditLogsPg(client, [
          {
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType:
              nextStatus === "Approved"
                ? "LEAVE_APPROVE"
                : nextStatus === "Rejected"
                  ? "LEAVE_REJECT"
                  : nextStatus === "Cancelled"
                    ? "LEAVE_CANCEL"
                    : "LEAVE_SUBMIT",
            year: cur.year,
            targetUserId: cur.userId,
            targetUserName: cur.userName,
            previousValue: cur.status,
            newValue: nextStatus,
            detail:
              (reviewNote || cur.reason) +
              (overwriteConflicts && syncedCells.length > 0 ? " (Ghi đè ô công xung đột)" : ""),
          },
        ]);
        await client.query("COMMIT");
        return res.json({ success: true, data: { request: updated, syncedCells, skippedConflicts } });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      sendRouteError(res, err, "Không thể cập nhật trạng thái đơn nghỉ phép.");
    }
  });

  app.delete("/api/attendance/leave-requests/:id", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const reqId = String(req.params.id || "").trim();
      const pool = getSharedPgPool();
      const settings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, settings);
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();

      const canApproveAnyLeave =
        actor.access.isSystemAdmin ||
        actor.permissions.canApproveAttendanceLeave ||
        actor.permissions.canApproveLeave;

      if (!pool) {
        await runSerializedFileTx((store) => {
          const cur = store.leaveRequests[reqId];
          if (!cur) {
            throw Object.assign(new Error("Không tìm thấy đơn nghỉ phép."), { statusCode: 404 });
          }
          const isOwner = cur.userId === actor.actorId;
          if (!canApproveAnyLeave && !(isOwner && cur.status !== "Approved")) {
            throw Object.assign(
              new Error("Bạn không có quyền xóa đơn nghỉ phép này."),
              { statusCode: 403 }
            );
          }
          delete store.leaveRequests[reqId];
          for (const [cid, cell] of Object.entries(store.records)) {
            if (cell.linkedLeaveRequestId === reqId) {
              const pKey = `${cell.year}-${String(cell.month).padStart(2, "0")}`;
              if (store.periods[pKey]?.status !== "locked") {
                delete store.records[cid];
              }
            }
          }
          store.auditLogs.unshift({
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType: "LEAVE_CANCEL",
            year: cur.year,
            targetUserId: cur.userId,
            targetUserName: cur.userName,
            previousValue: cur.status,
            newValue: "DELETED",
            detail: `Xóa đơn nghỉ phép ${cur.id} (${cur.totalDays} ngày)`,
          });
        });
        return res.json({ success: true, data: { deletedId: reqId } });
      }

      await ensureAttendancePgSchema(pool);
      const curRes = await pool.query(
        `SELECT * FROM his_attendance_leave_requests WHERE id = $1 LIMIT 1`,
        [reqId]
      );
      if (!curRes.rows[0]) {
        return res.status(404).json({ success: false, error: "Không tìm thấy đơn nghỉ phép." });
      }
      const cur = mapPgLeaveRequestRow(curRes.rows[0]);
      const isOwner = cur.userId === actor.actorId;
      if (!canApproveAnyLeave && !(isOwner && cur.status !== "Approved")) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền xóa đơn nghỉ phép này.",
        });
      }

      const oldLinkedRes = await pool.query(
        `SELECT id, year, month FROM his_attendance_records WHERE linked_leave_request_id = $1`,
        [reqId]
      );
      for (const oldCell of oldLinkedRes.rows) {
        const pKey = `${oldCell.year}-${String(oldCell.month).padStart(2, "0")}`;
        const pRes = await pool.query(
          `SELECT status FROM his_attendance_periods WHERE period_key = $1 LIMIT 1`,
          [pKey]
        );
        if (pRes.rows[0]?.status !== "locked") {
          await pool.query(`DELETE FROM his_attendance_records WHERE id = $1`, [oldCell.id]);
        }
      }
      await pool.query(`DELETE FROM his_attendance_leave_requests WHERE id = $1`, [reqId]);
      await pool.query(
        `INSERT INTO his_attendance_audit_logs (
          id, created_at, created_at_ms, actor_id, actor_name, action_type,
          year, target_user_id, target_user_name, previous_value, new_value, detail
        ) VALUES ($1,$2,$3,$4,$5,'LEAVE_CANCEL',$6,$7,$8,$9,'DELETED',$10)`,
        [
          `AUD-${crypto.randomUUID().slice(0, 8)}`,
          nowIso,
          nowMs,
          actor.actorId,
          actor.actorName,
          cur.year,
          cur.userId,
          cur.userName,
          cur.status,
          `Xóa đơn nghỉ phép ${cur.id} (${cur.totalDays} ngày)`,
        ]
      );

      markFallbackWrite("attendance", "his_attendance_leave_requests");
      return res.json({ success: true, data: { deletedId: reqId } });
    } catch (err) {
      sendRouteError(res, err, "Không thể xóa đơn nghỉ phép.");
    }
  });

  app.post("/api/attendance/cascade-org-names", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const pool = getSharedPgPool();
      const settings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, settings);
      const body = req.body || {};

      if (
        !actor.access.isSystemAdmin &&
        !actor.access.isDepartmentWide &&
        !actor.permissions.canEditStaff &&
        !actor.permissions.canConfigureAttendanceRules
      ) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền đồng bộ đổi tên danh mục nhân sự/phòng ban.",
        });
      }

      const oldDepartment = typeof body.oldDepartment === "string" ? body.oldDepartment.trim() : "";
      const newDepartment = typeof body.newDepartment === "string" ? body.newDepartment.trim() : "";
      const oldRoom = typeof body.oldRoom === "string" ? body.oldRoom.trim() : "";
      const newRoom = typeof body.newRoom === "string" ? body.newRoom.trim() : "";
      const userId = typeof body.userId === "string" ? body.userId.trim() : "";
      const oldName = typeof body.oldName === "string" ? body.oldName.trim() : "";
      const newName = typeof body.newName === "string" ? body.newName.trim() : "";
      const nowMs = Date.now();

      if (!pool) {
        const updatedCount = await runSerializedFileTx((store) => {
          let count = 0;
          Object.values(store.leaveRequests).forEach((lr) => {
            let changed = false;
            if (oldDepartment && newDepartment && lr.department === oldDepartment) {
              lr.department = newDepartment;
              changed = true;
            }
            if (oldRoom && newRoom && lr.room === oldRoom) {
              lr.room = newRoom;
              changed = true;
            }
            if (oldRoom && newRoom && lr.department === oldRoom) {
              lr.department = newRoom;
              changed = true;
            }
            if (newName && ((userId && lr.userId === userId) || (oldName && lr.userName === oldName))) {
              lr.userName = newName;
              changed = true;
            }
            if (
              newName &&
              ((userId && lr.substituteUserId === userId) || (oldName && lr.substituteUserName === oldName))
            ) {
              lr.substituteUserName = newName;
              changed = true;
            }
            if (changed) {
              lr.updatedAtMs = nowMs;
              count += 1;
            }
          });
          return count;
        });
        return res.json({ success: true, data: { updatedCount } });
      }

      await ensureAttendancePgSchema(pool);
      let updatedCount = 0;

      if (oldDepartment && newDepartment && oldDepartment !== newDepartment) {
        const r = await pool.query(
          `UPDATE his_attendance_leave_requests SET department = $1, updated_at_ms = $2 WHERE department = $3`,
          [newDepartment, nowMs, oldDepartment]
        );
        updatedCount += r.rowCount || 0;
      }
      if (oldRoom && newRoom && oldRoom !== newRoom) {
        const r1 = await pool.query(
          `UPDATE his_attendance_leave_requests SET room = $1, updated_at_ms = $2 WHERE room = $3`,
          [newRoom, nowMs, oldRoom]
        );
        const r2 = await pool.query(
          `UPDATE his_attendance_leave_requests SET department = $1, updated_at_ms = $2 WHERE department = $3`,
          [newRoom, nowMs, oldRoom]
        );
        updatedCount += (r1.rowCount || 0) + (r2.rowCount || 0);
      }
      if (newName && (userId || (oldName && oldName !== newName))) {
        const r1 = userId
          ? await pool.query(
              `UPDATE his_attendance_leave_requests SET user_name = $1, updated_at_ms = $2 WHERE user_id = $3`,
              [newName, nowMs, userId]
            )
          : await pool.query(
              `UPDATE his_attendance_leave_requests SET user_name = $1, updated_at_ms = $2 WHERE user_name = $3`,
              [newName, nowMs, oldName]
            );
        const r2 = userId
          ? await pool.query(
              `UPDATE his_attendance_leave_requests SET substitute_user_name = $1, updated_at_ms = $2 WHERE substitute_user_id = $3`,
              [newName, nowMs, userId]
            )
          : await pool.query(
              `UPDATE his_attendance_leave_requests SET substitute_user_name = $1, updated_at_ms = $2 WHERE substitute_user_name = $3`,
              [newName, nowMs, oldName]
            );
        updatedCount += (r1.rowCount || 0) + (r2.rowCount || 0);
      }

      if (updatedCount > 0) {
        markFallbackWrite("attendance", "his_attendance_leave_requests_sync_rename");
      }
      return res.json({ success: true, data: { updatedCount } });
    } catch (err) {
      sendRouteError(res, err, "Không thể đồng bộ đổi tên sang phân hệ chấm công.");
    }
  });

  // 8. SETTINGS UPDATE (Holidays, Leave Policy, Calculation Rules, Per-User Attendance RBAC Overrides)
  app.put("/api/attendance/settings", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const pool = getSharedPgPool();
      const currentSettings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, currentSettings);
      if (!actor.permissions.canConfigureAttendanceRules && !actor.access.isSystemAdmin) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền cấu hình quy tắc chấm công và phép năm.",
        });
      }

      const incoming = req.body || {};
      const nowMs = Date.now();
      const nowIso = new Date().toISOString();

      const nextSettings: AttendanceSettingsConfig = {
        ...currentSettings,
        hospitalName: incoming.hospitalName ?? currentSettings.hospitalName,
        departmentTitle: incoming.departmentTitle ?? currentSettings.departmentTitle,
        defaultSigners: {
          ...currentSettings.defaultSigners,
          ...(incoming.defaultSigners || {}),
        },
        publicHolidays: Array.isArray(incoming.publicHolidays)
          ? incoming.publicHolidays
          : currentSettings.publicHolidays,
        leavePolicy: {
          ...currentSettings.leavePolicy,
          ...(incoming.leavePolicy || {}),
        },
        calculationRules: {
          ...currentSettings.calculationRules,
          ...(incoming.calculationRules || {}),
        },
        userPermissionOverrides:
          incoming.userPermissionOverrides && typeof incoming.userPermissionOverrides === "object"
            ? incoming.userPermissionOverrides
            : currentSettings.userPermissionOverrides,
        staffDisplayOrder: Array.isArray(incoming.staffDisplayOrder)
          ? sanitizeAttendanceStaffOrder(incoming.staffDisplayOrder)
          : sanitizeAttendanceStaffOrder(currentSettings.staffDisplayOrder),
        excludedStaffIds: Array.isArray(incoming.excludedStaffIds)
          ? sanitizeAttendanceExcludedStaffIds(incoming.excludedStaffIds)
          : sanitizeAttendanceExcludedStaffIds(currentSettings.excludedStaffIds),
        excludedStaffIdsByPeriod:
          incoming.excludedStaffIdsByPeriod &&
          typeof incoming.excludedStaffIdsByPeriod === "object" &&
          !Array.isArray(incoming.excludedStaffIdsByPeriod)
            ? sanitizeExcludedStaffIdsByPeriod(incoming.excludedStaffIdsByPeriod)
            : sanitizeExcludedStaffIdsByPeriod(currentSettings.excludedStaffIdsByPeriod),
        version: currentSettings.version + 1,
        updatedById: actor.actorId,
        updatedByName: actor.actorName,
        updatedAtMs: nowMs,
      };

      if (!pool) {
        await runSerializedFileTx((store) => {
          store.settings = nextSettings;
          store.auditLogs.unshift({
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType: "SETTINGS_UPDATE",
            detail: "Cập nhật cấu hình chấm công, ngày lễ, chính sách phép năm hoặc phân quyền chấm công",
          });
        });
        return res.json({ success: true, data: nextSettings });
      }

      await ensureAttendancePgSchema(pool);
      await pool.query(
        `INSERT INTO his_attendance_settings (settings_key, payload, version, updated_by_id, updated_by_name, updated_at_ms)
         VALUES ('default', $1::jsonb, $2, $3, $4, $5)
         ON CONFLICT (settings_key) DO UPDATE SET
           payload = EXCLUDED.payload,
           version = EXCLUDED.version,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name,
           updated_at_ms = EXCLUDED.updated_at_ms`,
        [JSON.stringify(nextSettings), nextSettings.version, actor.actorId, actor.actorName, nowMs]
      );

      await pool.query(
        `INSERT INTO his_attendance_audit_logs (
          id, created_at, created_at_ms, actor_id, actor_name, action_type, detail
        ) VALUES ($1,$2,$3,$4,$5,'SETTINGS_UPDATE',$6)`,
        [
          `AUD-${crypto.randomUUID().slice(0, 8)}`,
          nowIso,
          nowMs,
          actor.actorId,
          actor.actorName,
          "Cập nhật cấu hình chấm công, ngày lễ, chính sách phép năm hoặc phân quyền chấm công",
        ]
      );

      markFallbackWrite("settings_config", "his_attendance_settings");
      return res.json({ success: true, data: nextSettings });
    } catch (err) {
      sendRouteError(res, err, "Không thể lưu cấu hình chấm công.");
    }
  });

  // 8b. STAFF DISPLAY ORDER UPDATE (Allows authorized timekeepers & managers to save attendance row order)
  app.put("/api/attendance/staff-order", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const pool = getSharedPgPool();
      const currentSettings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, currentSettings);
      if (
        !actor.permissions.canEditAttendance &&
        !actor.permissions.canConfigureAttendanceRules &&
        !actor.access.isSystemAdmin
      ) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền sắp xếp thứ tự nhân viên trên bảng chấm công.",
        });
      }

      const rawStaffOrder = (req.body || {}).staffOrder;
      const rawExcludedStaffIds = (req.body || {}).excludedStaffIds;
      const rawPeriodKey = (req.body || {}).periodKey;
      const rawPeriodExcludedStaffIds = (req.body || {}).periodExcludedStaffIds;
      if (!Array.isArray(rawStaffOrder)) {
        return res.status(400).json({
          success: false,
          error: "Danh sách thứ tự nhân viên không hợp lệ.",
        });
      }
      if (rawExcludedStaffIds !== undefined && !Array.isArray(rawExcludedStaffIds)) {
        return res.status(400).json({
          success: false,
          error: "Danh sách nhân viên ẩn khỏi bảng chấm công không hợp lệ.",
        });
      }
      if (rawPeriodExcludedStaffIds !== undefined) {
        if (!isValidAttendancePeriodKey(rawPeriodKey)) {
          return res.status(400).json({
            success: false,
            error: "Kỳ công áp dụng ẩn nhân viên không hợp lệ (định dạng YYYY-MM).",
          });
        }
        if (!Array.isArray(rawPeriodExcludedStaffIds)) {
          return res.status(400).json({
            success: false,
            error: "Danh sách nhân viên ẩn theo tháng không hợp lệ.",
          });
        }
      }

      const isScopedOnly =
        !actor.access.isSystemAdmin &&
        !actor.access.isDepartmentWide &&
        actor.staffProfiles.length > 0;
      const scopedStaffIds = isScopedOnly
        ? actor.staffProfiles
            .filter((s) => isStaffInAccessScope(actor.access, s, actor.rooms))
            .map((s) => s.userId)
        : [];

      const incomingOrder = sanitizeAttendanceStaffOrder(rawStaffOrder);
      let finalOrder = incomingOrder;
      if (isScopedOnly) {
        const scopedIds = incomingOrder.filter((uid) => {
          const staff = actor.staffProfiles.find((s) => s.userId === uid);
          return !staff || isStaffInAccessScope(actor.access, staff, actor.rooms);
        });
        const existingGlobal = sanitizeAttendanceStaffOrder(currentSettings.staffDisplayOrder);
        const baseline = existingGlobal.length > 0
          ? existingGlobal
          : actor.staffProfiles.map((s) => s.userId);
        finalOrder = mergeReorderedSubsetIntoGlobalOrder(baseline, scopedIds);
      }

      let finalExcluded = sanitizeAttendanceExcludedStaffIds(currentSettings.excludedStaffIds);
      if (rawExcludedStaffIds !== undefined) {
        const incomingExcluded = sanitizeAttendanceExcludedStaffIds(rawExcludedStaffIds);
        finalExcluded = isScopedOnly
          ? mergeExcludedSubsetIntoGlobalExcluded(finalExcluded, scopedStaffIds, incomingExcluded)
          : incomingExcluded;
      }

      let finalExcludedByPeriod = sanitizeExcludedStaffIdsByPeriod(
        currentSettings.excludedStaffIdsByPeriod
      );
      if (rawPeriodExcludedStaffIds !== undefined && isValidAttendancePeriodKey(rawPeriodKey)) {
        finalExcludedByPeriod = mergePeriodExcludedSubsetIntoGlobalMap(
          finalExcludedByPeriod,
          rawPeriodKey,
          isScopedOnly ? scopedStaffIds : [],
          sanitizeAttendanceExcludedStaffIds(rawPeriodExcludedStaffIds)
        );
      }

      const nowMs = Date.now();
      const nowIso = new Date().toISOString();
      const nextSettings: AttendanceSettingsConfig = {
        ...currentSettings,
        staffDisplayOrder: finalOrder,
        excludedStaffIds: finalExcluded,
        excludedStaffIdsByPeriod: finalExcludedByPeriod,
        version: currentSettings.version + 1,
        updatedById: actor.actorId,
        updatedByName: actor.actorName,
        updatedAtMs: nowMs,
      };

      const periodNote =
        rawPeriodExcludedStaffIds !== undefined && isValidAttendancePeriodKey(rawPeriodKey)
          ? `, kỳ ${rawPeriodKey.trim()}: ${(finalExcludedByPeriod[rawPeriodKey.trim()] || []).length} ẩn riêng`
          : "";
      const auditDetail = `Cập nhật danh sách & thứ tự nhân viên trên bảng chấm công (${finalOrder.length} hiển thị, ${finalExcluded.length} ẩn toàn cục${periodNote})`;

      if (!pool) {
        await runSerializedFileTx((store) => {
          store.settings = nextSettings;
          store.auditLogs.unshift({
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType: "SETTINGS_UPDATE",
            detail: auditDetail,
          });
        });
        return res.json({ success: true, data: nextSettings });
      }

      await ensureAttendancePgSchema(pool);
      await pool.query(
        `INSERT INTO his_attendance_settings (settings_key, payload, version, updated_by_id, updated_by_name, updated_at_ms)
         VALUES ('default', $1::jsonb, $2, $3, $4, $5)
         ON CONFLICT (settings_key) DO UPDATE SET
           payload = EXCLUDED.payload,
           version = EXCLUDED.version,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name,
           updated_at_ms = EXCLUDED.updated_at_ms`,
        [JSON.stringify(nextSettings), nextSettings.version, actor.actorId, actor.actorName, nowMs]
      );

      await pool.query(
        `INSERT INTO his_attendance_audit_logs (
          id, created_at, created_at_ms, actor_id, actor_name, action_type, detail
        ) VALUES ($1,$2,$3,$4,$5,'SETTINGS_UPDATE',$6)`,
        [
          `AUD-${crypto.randomUUID().slice(0, 8)}`,
          nowIso,
          nowMs,
          actor.actorId,
          actor.actorName,
          auditDetail,
        ]
      );

      markFallbackWrite("settings_config", "his_attendance_settings_order");
      return res.json({ success: true, data: nextSettings });
    } catch (err) {
      sendRouteError(res, err, "Không thể lưu thứ tự nhân viên trên bảng chấm công.");
    }
  });

  // 8c. HOSPITAL-WIDE HOLIDAYS / CLOSURES UPDATE (Holidays, power outages, maintenance, weather, other)
  app.put("/api/attendance/holidays", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const pool = getSharedPgPool();
      const currentSettings = await loadAttendanceSettingsInternal(pool);
      const actor = await resolveAttendanceActor(req, currentSettings);
      if (
        !actor.permissions.canEditAttendance &&
        !actor.permissions.canConfigureAttendanceRules &&
        !actor.access.isSystemAdmin
      ) {
        return res.status(403).json({
          success: false,
          error: "Bạn không có quyền cập nhật ngày nghỉ toàn viện.",
        });
      }

      const rawList = (req.body || {}).holidays;
      if (!Array.isArray(rawList) || rawList.length > 200) {
        return res.status(400).json({
          success: false,
          error: "Danh sách ngày nghỉ toàn viện không hợp lệ (tối đa 200 mục).",
        });
      }

      const ALLOWED_REASONS = new Set([
        "public_holiday",
        "power_outage",
        "maintenance",
        "weather",
        "other",
      ]);
      const nowMs = Date.now();
      const nowIso = new Date().toISOString();
      const sanitized: AttendanceSettingsConfig["publicHolidays"] = [];
      const seenIds = new Set<string>();

      for (const item of rawList) {
        if (!item || typeof item !== "object") {
          return res.status(400).json({
            success: false,
            error: "Dữ liệu ngày nghỉ toàn viện không hợp lệ.",
          });
        }
        const rec = item as Record<string, unknown>;
        const isRecurring = Boolean(rec.isRecurring);
        const rawDate = String(rec.date || "").trim();
        const rawEndDate = String(rec.endDate || "").trim();
        const name = String(rec.name || "")
          .replace(/[\u0000-\u001F\u007F]/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 140);
        const note = String(rec.note || "")
          .replace(/[\u0000-\u001F\u007F]/g, " ")
          .trim()
          .slice(0, 400);
        const symbolCode = String(rec.symbolCode || "")
          .replace(/[\u0000-\u001F\u007F]/g, "")
          .trim()
          .slice(0, 20);
        const reasonCandidate = String(rec.reasonType || "public_holiday").trim();
        const reasonType = ALLOWED_REASONS.has(reasonCandidate)
          ? (reasonCandidate as NonNullable<AttendanceSettingsConfig["publicHolidays"][number]["reasonType"]>)
          : "other";

        if (!name) {
          return res.status(400).json({
            success: false,
            error: "Vui lòng nhập tên / lý do cho tất cả ngày nghỉ toàn viện.",
          });
        }

        const normalizedDate = isRecurring && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
          ? rawDate.slice(5)
          : rawDate;
        const validDate = isRecurring
          ? /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(normalizedDate)
          : /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(normalizedDate);
        if (!validDate) {
          return res.status(400).json({
            success: false,
            error: `Ngày không hợp lệ ở mục "${name}".`,
          });
        }

        let endDate: string | undefined;
        if (!isRecurring && rawEndDate) {
          if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawEndDate)) {
            return res.status(400).json({
              success: false,
              error: `Ngày kết thúc không hợp lệ ở mục "${name}".`,
            });
          }
          if (rawEndDate < normalizedDate) {
            return res.status(400).json({
              success: false,
              error: `Ngày kết thúc phải sau hoặc bằng ngày bắt đầu ở mục "${name}".`,
            });
          }
          if (rawEndDate > normalizedDate) {
            endDate = rawEndDate;
          }
        }

        let id = String(rec.id || "")
          .replace(/[^a-zA-Z0-9_-]/g, "")
          .slice(0, 64);
        if (!id || seenIds.has(id)) {
          id = `HOL-${crypto.randomUUID().slice(0, 8)}`;
        }
        seenIds.add(id);

        const prevItem = currentSettings.publicHolidays.find((h) => h.id === id);
        sanitized.push({
          id,
          date: normalizedDate,
          ...(endDate ? { endDate } : {}),
          name,
          reasonType,
          ...(note ? { note } : {}),
          ...(symbolCode ? { symbolCode } : {}),
          isRecurring,
          updatedByName: String(rec.updatedByName || prevItem?.updatedByName || actor.actorName).slice(0, 120),
          updatedAtMs:
            typeof rec.updatedAtMs === "number" && Number.isFinite(rec.updatedAtMs) && rec.updatedAtMs > 0
              ? rec.updatedAtMs
              : prevItem?.updatedAtMs || nowMs,
        });
      }

      const nextSettings: AttendanceSettingsConfig = {
        ...currentSettings,
        publicHolidays: sanitized,
        version: currentSettings.version + 1,
        updatedById: actor.actorId,
        updatedByName: actor.actorName,
        updatedAtMs: nowMs,
      };
      const auditDetail = `Cập nhật danh sách ngày nghỉ toàn viện (${sanitized.length} mục)`;

      if (!pool) {
        await runSerializedFileTx((store) => {
          store.settings = nextSettings;
          store.auditLogs.unshift({
            id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
            createdAt: nowIso,
            createdAtMs: nowMs,
            actorId: actor.actorId,
            actorName: actor.actorName,
            actionType: "SETTINGS_UPDATE",
            detail: auditDetail,
          });
        });
        return res.json({ success: true, data: nextSettings });
      }

      await ensureAttendancePgSchema(pool);
      await pool.query(
        `INSERT INTO his_attendance_settings (settings_key, payload, version, updated_by_id, updated_by_name, updated_at_ms)
         VALUES ('default', $1::jsonb, $2, $3, $4, $5)
         ON CONFLICT (settings_key) DO UPDATE SET
           payload = EXCLUDED.payload,
           version = EXCLUDED.version,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name,
           updated_at_ms = EXCLUDED.updated_at_ms`,
        [JSON.stringify(nextSettings), nextSettings.version, actor.actorId, actor.actorName, nowMs]
      );

      await pool.query(
        `INSERT INTO his_attendance_audit_logs (
          id, created_at, created_at_ms, actor_id, actor_name, action_type, detail
        ) VALUES ($1,$2,$3,$4,$5,'SETTINGS_UPDATE',$6)`,
        [
          `AUD-${crypto.randomUUID().slice(0, 8)}`,
          nowIso,
          nowMs,
          actor.actorId,
          actor.actorName,
          auditDetail,
        ]
      );
      markFallbackWrite("settings_config", "his_attendance_settings_holidays");

      return res.json({ success: true, data: nextSettings });
    } catch (err) {
      sendRouteError(res, err, "Không thể lưu danh sách ngày nghỉ toàn viện.");
    }
  });

  // 9. AUDIT LOGS & IMPORT HISTORY
  app.get("/api/attendance/audit-logs", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const limit = Math.min(500, Math.max(10, Number(req.query.limit) || 150));
      const pool = getSharedPgPool();
      const actor = await resolveAttendanceActor(req);
      if (!actor.permissions.canViewAttendance) {
        return res.status(403).json({ success: false, error: "Không có quyền xem lịch sử chấm công." });
      }
      if (!pool) {
        const logs = loadFileStore().auditLogs.slice(0, limit);
        return res.json({ success: true, data: logs });
      }
      await ensureAttendancePgSchema(pool);
      const result = await pool.query(
        `SELECT * FROM his_attendance_audit_logs ORDER BY created_at_ms DESC LIMIT $1`,
        [limit]
      );
      const data: AttendanceAuditLogItem[] = result.rows.map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        createdAtMs: Number(r.created_at_ms) || 0,
        actorId: r.actor_id,
        actorName: r.actor_name,
        actionType: r.action_type,
        year: r.year ?? undefined,
        month: r.month ?? undefined,
        targetUserId: r.target_user_id || undefined,
        targetUserName: r.target_user_name || undefined,
        targetDate: r.target_date || undefined,
        previousValue: r.previous_value || undefined,
        newValue: r.new_value || undefined,
        importSource: r.import_source || undefined,
        detail: r.detail || undefined,
      }));
      return res.json({ success: true, data });
    } catch (err) {
      sendRouteError(res, err, "Không thể tải nhật ký kiểm toán chấm công.");
    }
  });

  app.get("/api/attendance/import-history", requireAppAuth, async (req: Request, res: Response) => {
    try {
      const pool = getSharedPgPool();
      const actor = await resolveAttendanceActor(req);
      if (!actor.permissions.canViewAttendance) {
        return res.status(403).json({ success: false, error: "Không có quyền xem lịch sử nhập Excel." });
      }
      if (!pool) {
        return res.json({ success: true, data: loadFileStore().importHistory.slice(0, 100) });
      }
      await ensureAttendancePgSchema(pool);
      const result = await pool.query(
        `SELECT * FROM his_attendance_import_history ORDER BY created_at_ms DESC LIMIT 100`
      );
      const data: AttendanceImportHistoryItem[] = result.rows.map((r) => ({
        id: r.id,
        importType: r.import_type,
        fileName: r.file_name,
        year: Number(r.year),
        month: r.month ?? undefined,
        totalRows: Number(r.total_rows) || 0,
        importedCellsOrRows: Number(r.imported_count) || 0,
        skippedCount: Number(r.skipped_count) || 0,
        status: r.status || "completed",
        actorId: r.actor_id,
        actorName: r.actor_name,
        createdAt: r.created_at,
        createdAtMs: Number(r.created_at_ms) || 0,
        summaryNote: r.summary_note || undefined,
      }));
      return res.json({ success: true, data });
    } catch (err) {
      sendRouteError(res, err, "Không thể tải lịch sử nhập Excel.");
    }
  });
}
