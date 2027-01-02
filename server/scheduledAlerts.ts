import crypto from "crypto";
import { ThinkingLevel } from "@google/genai";
import type { Express, Request } from "express";
import type {
  AppSettings,
  DepartmentUnit,
  DocumentItem,
  EquipmentItem,
  LeaveRequest,
  MeetingItem,
  NotificationLog,
  ParaclinicalRoom,
  RoomReservation,
  ScheduledAlertChannel,
  ScheduledAlertContentFilters,
  ScheduledAlertFrequency,
  ScheduledAlertHistoryItem,
  ScheduledAlertPreviewResult,
  ScheduledAlertRuleConfig,
  ScheduledAlertRuleId,
  ShiftDuty,
  StaffProfile,
  SyncHistoryAutoWrittenItem,
  SyncHistoryDiscrepancyItem,
  SyncHistoryEntry,
  TaskItem,
  User,
  WeeklyMeeting,
} from "../src/types/hospital";
import type { AttendanceLeaveRequest } from "../src/types/attendance";
import type { ArchivedCaseReportItem } from "../src/services/reportArchiveService";
import { formatUniqueUnitLabel } from "../src/utils/roomDisplay";
import { DEFAULT_SCHEDULED_ALERT_RULES } from "../src/utils/scheduledAlertDefaults";
import {
  formatTaskRecurrenceBadge,
  isTaskInAdvanceNoticeWindow,
  normalizeAdvanceNoticeDays,
} from "../src/utils/taskRecurrence";
import {
  getGeminiClient,
  VALID_FALLBACK_MODEL,
  VALID_PRIMARY_MODEL,
} from "./assistantEngine";
import {
  isValidServiceName,
  resolveSpreadsheetId,
} from "../src/utils/caseReportParser";
import { fetchReportSheetTabAuthoritative } from "./reportSheetProxy";
import { listAttendanceLeaveRequestsForServer } from "./attendanceStore";
import {
  appendScheduledAlertHistoryToDb,
  appendSyncHistoryEntryToDb,
  appendSystemNotificationToDb,
  canSessionUpdateGlobalContext,
  clearTodayAlertLocksForRule,
  getScheduledAlertHistoryByIdFromDb,
  hasSuccessfulExecutionInDb,
  isActiveDbQuotaBlocked,
  isPostgresConfigured,
  loadCloudBucketsForServer,
  loadCloudBucketsStatusForServer,
  loadReportArchiveMonthForServer,
  loadReportArchiveMonthStatusForServer,
  loadScheduledAlertHistoryFromDb,
  loadServiceSnapshotFromDb,
  loadStoredTelegramSettingsFromDb,
  mergeSheetConfigIntoSettingsDbIfMissing,
  releaseDailyAlertLock,
  requireAdminAuth,
  requireAppAuth,
  sanitizePublicServerError,
  saveScheduledAlertRulesToDb,
  saveServiceSnapshotToDb,
  tryClaimDailyAlertLock,
  upsertReportArchiveMonthFromServer,
} from "./postgresSync";
import { telegramManager } from "./telegramBot";

export { DEFAULT_SCHEDULED_ALERT_RULES };

const VN_TIMEZONE = "Asia/Ho_Chi_Minh";
const VALID_RULE_IDS: ScheduledAlertRuleId[] = [
  "morning_0700",
  "noon_services_1245",
  "noon_services_1302",
  "evening_1700",
];

function isValidRuleId(val: unknown): val is ScheduledAlertRuleId {
  return typeof val === "string" && (VALID_RULE_IDS as string[]).includes(val);
}

let cachedRulesOverlay: ScheduledAlertRuleConfig[] | null = null;
let cachedLiveContextSnapshot: any = null;
let schedulerInterval: NodeJS.Timeout | null = null;
let isTickRunning = false;

// Catch-up windows (minutes after scheduled HH:mm) so container sleep/scale-to-zero never skips a day's report
const RULE_CATCHUP_WINDOW_MIN: Record<ScheduledAlertRuleId, number> = {
  morning_0700: 300, // 06:00 -> 11:00
  noon_services_1245: 540, // 11:30 -> 20:30
  noon_services_1302: 540, // 13:02 -> 22:02
  evening_1700: 330, // 17:00 -> 22:30
};
const RETRY_BACKOFF_MS = [30 * 1000, 2 * 60 * 1000, 5 * 60 * 1000];

// When user saves a schedule time already >15 min in the past for today, skip catch-up for that rule today
const skippedPastEditKeys = new Set<string>();
const failedRetryTracker = new Map<string, { count: number; nextRetryAtMs: number }>();

function pruneDailyAlertTrackers(todayISO: string): void {
  const dateMarker = `_${todayISO}_`;
  for (const key of skippedPastEditKeys) {
    if (!key.includes(dateMarker)) {
      skippedPastEditKeys.delete(key);
    }
  }
  while (skippedPastEditKeys.size > 100) {
    const oldest = skippedPastEditKeys.values().next().value;
    if (oldest === undefined) break;
    skippedPastEditKeys.delete(oldest);
  }
  for (const key of failedRetryTracker.keys()) {
    if (!key.includes(dateMarker)) {
      failedRetryTracker.delete(key);
    }
  }
  while (failedRetryTracker.size > 100) {
    const oldest = failedRetryTracker.keys().next().value;
    if (oldest === undefined) break;
    failedRetryTracker.delete(oldest);
  }
}

export interface VNNowParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekdayIndex: number; // 0=CN, 1=T2 ... 6=T7
  dateISO: string;
  timeHHmm: string;
  dateTimeVN: string;
  dateTimeLog: string;
  minuteOfDay: number;
}

function resolveValidTimezone(tz?: string): string {
  const candidate = String(tz || VN_TIMEZONE).trim() || VN_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: candidate });
    return candidate;
  } catch {
    return VN_TIMEZONE;
  }
}

export function getVNNowParts(now: Date = new Date(), timeZone: string = VN_TIMEZONE): VNNowParts {
  const safeTz = resolveValidTimezone(timeZone);
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const getNum = (type: Intl.DateTimeFormatPartTypes, fallback = 0): number => {
    const raw = parts.find((p) => p.type === type)?.value || "";
    const parsed = parseInt(raw, 10);
    return Number.isNaN(parsed) ? fallback : parsed;
  };

  const year = getNum("year", now.getUTCFullYear());
  const month = getNum("month", now.getUTCMonth() + 1);
  const day = getNum("day", now.getUTCDate());
  let hour = getNum("hour", 0);
  if (hour === 24) hour = 0;
  const minute = getNum("minute", 0);
  const second = getNum("second", 0);

  const weekdayIndex = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const p2 = (n: number) => String(n).padStart(2, "0");
  const dateISO = `${year}-${p2(month)}-${p2(day)}`;
  const timeHHmm = `${p2(hour)}:${p2(minute)}`;
  const dateTimeVN = `${p2(day)}/${p2(month)}/${year} ${p2(hour)}:${p2(minute)}:${p2(second)}`;
  const dateTimeLog = `${dateISO} ${p2(hour)}:${p2(minute)}`;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekdayIndex,
    dateISO,
    timeHHmm,
    dateTimeVN,
    dateTimeLog,
    minuteOfDay: hour * 60 + minute,
  };
}

export function offsetDateISO(baseISO: string, deltaDays: number): string {
  const m = String(baseISO || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return baseISO;
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  const dt = new Date(Date.UTC(y, mo - 1, d + deltaDays));
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${p2(dt.getUTCMonth() + 1)}-${p2(dt.getUTCDate())}`;
}

export function formatDateISOToVN(dateISO?: string): string {
  const clean = String(dateISO || "").trim().slice(0, 10);
  const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return clean || "Chưa rõ";
  return `${m[3]}/${m[2]}/${m[1]}`;
}

export function getVNWeekdayLabel(dateISO: string): string {
  const m = String(dateISO || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return "";
  const dt = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)));
  const names = ["Chủ Nhật", "Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy"];
  return names[dt.getUTCDay()] || "";
}

function getWeekdayIndexForISO(dateISO: string): number {
  const m = String(dateISO || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return 0;
  return new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10))).getUTCDay();
}

function diffDaysBetweenISO(targetISO: string, baseISO: string): number | null {
  const tMatch = String(targetISO || "").trim().slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const bMatch = String(baseISO || "").trim().slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!tMatch || !bMatch) return null;
  const tUtc = Date.UTC(parseInt(tMatch[1], 10), parseInt(tMatch[2], 10) - 1, parseInt(tMatch[3], 10));
  const bUtc = Date.UTC(parseInt(bMatch[1], 10), parseInt(bMatch[2], 10) - 1, parseInt(bMatch[3], 10));
  return Math.round((tUtc - bUtc) / (24 * 60 * 60 * 1000));
}

function parseTimeHHmmToMinutes(hhmm: string): number | null {
  const m = String(hhmm || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const mi = parseInt(m[2], 10);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

export function isRuleScheduledForWeekday(
  rule: Pick<ScheduledAlertRuleConfig, "frequency" | "weekdays">,
  weekdayIndex: number
): boolean {
  const freq = rule.frequency || "daily";
  if (freq === "weekdays_only") {
    return weekdayIndex >= 1 && weekdayIndex <= 5;
  }
  if (freq === "custom_weekdays") {
    const days = Array.isArray(rule.weekdays) ? rule.weekdays : [];
    return days.length === 0 ? true : days.includes(weekdayIndex);
  }
  return true;
}

export function computeNextRunAtVN(rule: ScheduledAlertRuleConfig, now: Date = new Date()): string {
  if (!rule.enabled) return "Đang tắt";
  const targetMin = parseTimeHHmmToMinutes(rule.timeHHmm);
  if (targetMin === null) return "Chưa đặt giờ";
  const tzNow = getVNNowParts(now, rule.timezone || VN_TIMEZONE);
  for (let delta = 0; delta <= 14; delta++) {
    const iso = delta === 0 ? tzNow.dateISO : offsetDateISO(tzNow.dateISO, delta);
    const wd = getWeekdayIndexForISO(iso);
    if (!isRuleScheduledForWeekday(rule, wd)) continue;
    if (delta === 0 && targetMin <= tzNow.minuteOfDay) continue;
    return `${formatDateISOToVN(iso)} ${rule.timeHHmm}`;
  }
  return `${formatDateISOToVN(offsetDateISO(tzNow.dateISO, 1))} ${rule.timeHHmm}`;
}

function normalizeThresholdList(raw: unknown, fallback: number[], min = 1, max = 365): number[] {
  if (!Array.isArray(raw)) return [...fallback];
  const cleaned = Array.from(
    new Set(
      raw
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n) && n >= min && n <= max)
        .map((n) => Math.round(n))
    )
  ).sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned : [...fallback];
}

function normalizeContentFilters(
  raw: Partial<ScheduledAlertContentFilters> | undefined,
  def: ScheduledAlertContentFilters | undefined
): ScheduledAlertContentFilters {
  const base = def || {};
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    includeTasks: typeof src.includeTasks === "boolean" ? src.includeTasks : base.includeTasks,
    includeLeaves: typeof src.includeLeaves === "boolean" ? src.includeLeaves : base.includeLeaves,
    includeLeaveForecast:
      typeof src.includeLeaveForecast === "boolean" ? src.includeLeaveForecast : base.includeLeaveForecast,
    includeDocuments:
      typeof src.includeDocuments === "boolean" ? src.includeDocuments : base.includeDocuments,
    includeEquipment:
      typeof src.includeEquipment === "boolean" ? src.includeEquipment : base.includeEquipment,
    includeServices:
      typeof src.includeServices === "boolean" ? src.includeServices : base.includeServices,
    includeOperationalAlerts:
      typeof src.includeOperationalAlerts === "boolean"
        ? src.includeOperationalAlerts
        : base.includeOperationalAlerts,
    warningThresholdsDays: normalizeThresholdList(
      src.warningThresholdsDays,
      base.warningThresholdsDays || [7, 15, 30, 60],
      1,
      180
    ),
    forecastDays: normalizeThresholdList(src.forecastDays, base.forecastDays || [7, 30], 1, 90),
  };
}

export function normalizeScheduledRules(raw?: unknown): ScheduledAlertRuleConfig[] {
  const incomingList = Array.isArray(raw) ? raw : [];
  return DEFAULT_SCHEDULED_ALERT_RULES.map((def) => {
    const found = incomingList.find(
      (r: any) => r && typeof r === "object" && r.id === def.id
    ) as Partial<ScheduledAlertRuleConfig> | undefined;
    if (!found) {
      return {
        ...def,
        weekdays: def.weekdays ? [...def.weekdays] : [0, 1, 2, 3, 4, 5, 6],
        contentFilters: normalizeContentFilters(undefined, def.contentFilters),
      };
    }

    const validTime =
      parseTimeHHmmToMinutes(String(found.timeHHmm || "")) !== null
        ? String(found.timeHHmm).trim().padStart(5, "0")
        : def.timeHHmm;
    const validChannel: ScheduledAlertChannel =
      found.channel === "telegram" ||
      found.channel === "inapp" ||
      found.channel === "telegram_and_inapp"
        ? found.channel
        : def.channel;
    const validFreq: ScheduledAlertFrequency =
      found.frequency === "daily" ||
      found.frequency === "weekdays_only" ||
      found.frequency === "custom_weekdays"
        ? found.frequency
        : def.frequency || "daily";
    const validWeekdays =
      Array.isArray(found.weekdays) && found.weekdays.length > 0
        ? Array.from(
            new Set(
              found.weekdays
                .map((d) => Number(d))
                .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
            )
          ).sort((a, b) => a - b)
        : def.weekdays
        ? [...def.weekdays]
        : [0, 1, 2, 3, 4, 5, 6];
    const warnDays =
      typeof found.equipmentWarningDays === "number" &&
      Number.isFinite(found.equipmentWarningDays)
        ? Math.min(180, Math.max(1, Math.round(found.equipmentWarningDays)))
        : def.equipmentWarningDays;

    const rawRuleName = typeof found.name === "string" ? found.name.trim() : "";
    const isLegacyDefaultName =
      (def.id === "noon_services_1245" &&
        rawRuleName === "Báo cáo Dịch vụ Kỹ thuật Đợt 1 (11:30)") ||
      (def.id === "noon_services_1302" &&
        rawRuleName === "Báo cáo Dịch vụ Kỹ thuật Đợt 2 (13:02)");

    return {
      id: def.id,
      name:
        rawRuleName && !isLegacyDefaultName
          ? rawRuleName.slice(0, 120)
          : def.name,
      description: def.description,
      enabled: typeof found.enabled === "boolean" ? found.enabled : def.enabled,
      timeHHmm: validTime,
      channel: validChannel,
      frequency: validFreq,
      weekdays: validWeekdays,
      timezone: resolveValidTimezone(found.timezone || def.timezone),
      ...(def.id !== "noon_services_1245" && def.id !== "noon_services_1302"
        ? { equipmentWarningDays: warnDays || 60 }
        : {}),
      customChatId:
        typeof found.customChatId === "string" && found.customChatId.trim()
          ? found.customChatId.trim().slice(0, 64)
          : undefined,
      recipientLabel:
        typeof found.recipientLabel === "string" && found.recipientLabel.trim()
          ? found.recipientLabel.trim().slice(0, 100)
          : undefined,
      contentFilters: normalizeContentFilters(found.contentFilters, def.contentFilters),
    };
  });
}

interface ResolvedHospitalDataset {
  settings: Partial<AppSettings>;
  tasks: TaskItem[];
  equipment: EquipmentItem[];
  documents: DocumentItem[];
  rooms: ParaclinicalRoom[];
  departments: DepartmentUnit[];
  shifts: ShiftDuty[];
  leaveRequests: LeaveRequest[];
  attendanceLeaveRequests: AttendanceLeaveRequest[];
  meetings: WeeklyMeeting[];
  meetingItems: MeetingItem[];
  users: User[];
  staffProfiles: StaffProfile[];
  liveContext: any;
  dataSourceNotes: string[];
  dbConfigured: boolean;
  dbReachable: boolean;
}

function pickNonEmptyArray<T>(dbVal: unknown, ctxVal: unknown): T[] {
  if (Array.isArray(dbVal) && dbVal.length > 0) return dbVal as T[];
  if (Array.isArray(ctxVal) && ctxVal.length > 0) return ctxVal as T[];
  return Array.isArray(dbVal) ? (dbVal as T[]) : Array.isArray(ctxVal) ? (ctxVal as T[]) : [];
}

function mergeSettingsPreservingNonEmpty(
  ctxSettings: Partial<AppSettings>,
  dbSettings: Partial<AppSettings>
): Partial<AppSettings> {
  const merged: Partial<AppSettings> = {
    ...ctxSettings,
    ...dbSettings,
  };
  const ctxUrl = String(ctxSettings.googleSheetUrl || "").trim();
  const dbUrl = String(dbSettings.googleSheetUrl || "").trim();
  if (dbUrl || ctxUrl) {
    merged.googleSheetUrl = dbUrl || ctxUrl;
  }
  const ctxId = String(ctxSettings.reportGoogleSheetId || "").trim();
  const dbId = String(dbSettings.reportGoogleSheetId || "").trim();
  if (dbId || ctxId) {
    merged.reportGoogleSheetId = dbId || ctxId;
  }
  if (!merged.reportSheetYear && ctxSettings.reportSheetYear) {
    merged.reportSheetYear = ctxSettings.reportSheetYear;
  }
  const mergedByYear: Record<string, any> = {
    ...(ctxSettings.reportGoogleSheetsByYear || {}),
  };
  for (const [yr, dbCfg] of Object.entries(dbSettings.reportGoogleSheetsByYear || {})) {
    const ctxCfg = mergedByYear[yr];
    const dbHas = Boolean(dbCfg && (String(dbCfg.url || "").trim() || String(dbCfg.sheetId || "").trim()));
    if (dbHas || !ctxCfg) {
      mergedByYear[yr] = dbCfg;
    }
  }
  if (Object.keys(mergedByYear).length > 0) {
    merged.reportGoogleSheetsByYear = mergedByYear;
  }
  const ctxToken = String(ctxSettings.telegramBotToken || "").trim();
  const dbToken = String(dbSettings.telegramBotToken || "").trim();
  if (dbToken || ctxToken) {
    merged.telegramBotToken = dbToken || ctxToken;
  }
  const ctxChat = String(ctxSettings.defaultTelegramChatId || "").trim();
  const dbChat = String(dbSettings.defaultTelegramChatId || "").trim();
  if (dbChat || ctxChat) {
    merged.defaultTelegramChatId = dbChat || ctxChat;
  }
  return merged;
}

async function resolveHospitalDataset(
  liveContextOverride?: any,
  allowGlobalContextMutation = false
): Promise<ResolvedHospitalDataset> {
  if (allowGlobalContextMutation && liveContextOverride && typeof liveContextOverride === "object") {
    cachedLiveContextSnapshot = liveContextOverride;
    telegramManager.updateLiveContext(liveContextOverride);
  }
  const liveCtx = liveContextOverride || telegramManager.getLiveContext() || cachedLiveContextSnapshot;

  const [dbRes, attendanceLeaveRequests] = await Promise.all([
    loadCloudBucketsStatusForServer([
      "settings",
      "tasks",
      "equipment",
      "documents",
      "rooms",
      "departments",
      "shifts",
      "leave_requests",
      "meetings",
      "meeting_items",
      "users",
      "staff_profiles",
    ]),
    listAttendanceLeaveRequestsForServer().catch(() => [] as AttendanceLeaveRequest[]),
  ]);
  const buckets = dbRes.buckets;

  const dataSourceNotes: string[] = [];
  const hasDbBuckets = Object.keys(buckets).length > 0;
  if (hasDbBuckets) {
    dataSourceNotes.push("Cơ sở dữ liệu PostgreSQL");
  } else if (liveCtx) {
    dataSourceNotes.push("Ảnh đồng bộ trực tiếp từ trình duyệt");
  }

  const settingsFromDb =
    Array.isArray(buckets.settings) && buckets.settings[0]
      ? (buckets.settings[0] as Partial<AppSettings>)
      : {};
  const settingsFromCtx =
    liveCtx?.settings && typeof liveCtx.settings === "object"
      ? (liveCtx.settings as Partial<AppSettings>)
      : {};
  const mergedSettings = mergeSettingsPreservingNonEmpty(settingsFromCtx, settingsFromDb);

  const tasks = pickNonEmptyArray<TaskItem>(
    buckets.tasks,
    liveCtx?.tasks?.activeItems ?? liveCtx?.tasks?.items
  );

  const equipment = pickNonEmptyArray<EquipmentItem>(
    buckets.equipment,
    liveCtx?.equipment?.items
  );

  const documents = pickNonEmptyArray<DocumentItem>(
    buckets.documents,
    liveCtx?.documents?.items
  );

  const rooms = pickNonEmptyArray<ParaclinicalRoom>(
    buckets.rooms,
    liveCtx?.rooms?.items
  );

  const departments = pickNonEmptyArray<DepartmentUnit>(
    buckets.departments,
    liveCtx?.rooms?.departments
  );

  const shifts = pickNonEmptyArray<ShiftDuty>(
    buckets.shifts,
    liveCtx?.shifts?.todayAndUpcoming ?? liveCtx?.shifts?.items
  );

  const leaveRequests = pickNonEmptyArray<LeaveRequest>(
    buckets.leave_requests,
    liveCtx?.staff?.leaveRequests ?? liveCtx?.hr?.leaveRequests
  );

  const meetings = pickNonEmptyArray<WeeklyMeeting>(
    buckets.meetings,
    liveCtx?.meetings?.weeklyPlans ?? liveCtx?.meetings?.weeklyMeetings
  );

  const meetingItems = pickNonEmptyArray<MeetingItem>(
    buckets.meeting_items,
    liveCtx?.meetings?.items
  );

  const users = Array.isArray(buckets.users)
    ? (buckets.users as unknown as User[])
    : [];

  const staffProfiles = pickNonEmptyArray<StaffProfile>(
    buckets.staff_profiles,
    liveCtx?.staff?.items
  );

  return {
    settings: mergedSettings,
    tasks,
    equipment,
    documents,
    rooms,
    departments,
    shifts,
    leaveRequests,
    attendanceLeaveRequests,
    meetings,
    meetingItems,
    users,
    staffProfiles,
    liveContext: liveCtx,
    dataSourceNotes,
    dbConfigured: dbRes.configured,
    dbReachable: dbRes.reachable,
  };
}

interface ExpiringEquipmentFinding {
  equipmentName: string;
  equipmentCode: string;
  room: string;
  trackLabel: string;
  expiryDateISO: string;
  daysRemaining: number;
  technician: string;
}

function scanEquipmentAlertsForDate(
  equipment: EquipmentItem[],
  referenceISO: string,
  warningDays: number
): {
  expiringAlerts: ExpiringEquipmentFinding[];
  brokenOrLocked: EquipmentItem[];
  openRepairs: Array<{ equipmentName: string; equipmentCode: string; room: string; issue: string; status: string; technician: string }>;
  missingComplianceCount: number;
} {
  const expiringAlerts: ExpiringEquipmentFinding[] = [];
  const brokenOrLocked: EquipmentItem[] = [];
  const openRepairs: Array<{ equipmentName: string; equipmentCode: string; room: string; issue: string; status: string; technician: string }> = [];
  let missingComplianceCount = 0;

  for (const eq of equipment) {
    if (!eq || !eq.name) continue;
    if (
      eq.isLockedOut ||
      eq.status === "Sự cố hỏng hóc" ||
      eq.status === "Cần bảo trì" ||
      eq.status === "Tạm ngưng"
    ) {
      brokenOrLocked.push(eq);
    }

    if (Array.isArray(eq.repairHistory)) {
      for (const rep of eq.repairHistory) {
        if (!rep || rep.status === "Đã khôi phục") continue;
        openRepairs.push({
          equipmentName: eq.name,
          equipmentCode: eq.code || eq.id,
          room: eq.room || "Chưa phân phòng",
          issue: rep.issueDescription || "Sự cố kỹ thuật",
          status: rep.status,
          technician: rep.technician || eq.assignedTechnician || "Tổ TBYT",
        });
      }
    }

    const toggles = eq.trackingToggles;
    const permitEnabled = toggles?.permit !== false;
    const calibEnabled = toggles?.calibration !== false;
    const radEnabled = toggles?.radiation !== false;
    const maintEnabled = toggles?.maintenance !== false;

    const hasAnyEnabledComplianceTrack = permitEnabled || calibEnabled || radEnabled || maintEnabled;
    const hasAnyEnabledDate =
      (maintEnabled && Boolean(eq.nextMaintenanceDate)) ||
      (calibEnabled && Boolean(eq.calibrationExpiry)) ||
      (permitEnabled && Boolean(eq.operatingPermitExpiry)) ||
      (radEnabled && Boolean(eq.radiationSurveyExpiry || eq.radiationLicenseExpiry));

    if (hasAnyEnabledComplianceTrack && !hasAnyEnabledDate) {
      missingComplianceCount += 1;
    }

    const tracks: Array<{ label: string; date?: string }> = [
      ...(permitEnabled ? [{ label: "Giấy phép hoạt động", date: eq.operatingPermitExpiry }] : []),
      ...(calibEnabled ? [{ label: "Kiểm chuẩn / Hiệu chuẩn ISO", date: eq.calibrationExpiry }] : []),
      ...(radEnabled
        ? [{
            label: "An toàn bức xạ",
            date: eq.radiationSurveyExpiry || eq.radiationLicenseExpiry,
          }]
        : []),
      ...(maintEnabled ? [{ label: "Bảo trì định kỳ", date: eq.nextMaintenanceDate }] : []),
      { label: "Bảo hành thiết bị", date: eq.warrantyExpiry },
    ];

    for (const tr of tracks) {
      const cleanDate = String(tr.date || "").trim().slice(0, 10);
      if (!cleanDate) continue;
      const daysRemaining = diffDaysBetweenISO(cleanDate, referenceISO);
      if (daysRemaining === null) continue;
      if (daysRemaining <= warningDays) {
        expiringAlerts.push({
          equipmentName: eq.name,
          equipmentCode: eq.code || eq.id,
          room: eq.room || "Chưa phân phòng",
          trackLabel: tr.label,
          expiryDateISO: cleanDate,
          daysRemaining,
          technician: eq.assignedTechnician || eq.managerInCharge || "Tổ TBYT",
        });
      }
    }
  }

  expiringAlerts.sort((a, b) => a.daysRemaining - b.daysRemaining);
  return { expiringAlerts, brokenOrLocked, openRepairs, missingComplianceCount };
}

interface UnifiedLeaveEntry {
  key: string;
  userId?: string;
  name: string;
  department: string;
  detail: string;
  leaveCategory: string;
  substitute?: string;
  statusLabel: string;
  isPending: boolean;
}

function buildStaffDepartmentLookup(staffProfiles: StaffProfile[]): {
  byId: Map<string, string>;
  byName: Map<string, string>;
  activeByDepartment: Map<string, number>;
  activeCount: number;
} {
  const byId = new Map<string, string>();
  const byName = new Map<string, string>();
  const activeByDepartment = new Map<string, number>();
  let activeCount = 0;

  for (const s of staffProfiles) {
    if (!s || !s.fullName) continue;
    const dept = String(s.departmentSection || s.room || "Khoa CLS").trim();
    if (s.userId) byId.set(s.userId.trim(), dept);
    byName.set(s.fullName.trim().toLowerCase(), dept);
    if (!isStaffInactiveStatus(s.currentStatus)) {
      activeCount += 1;
      activeByDepartment.set(dept, (activeByDepartment.get(dept) || 0) + 1);
    }
  }
  return { byId, byName, activeByDepartment, activeCount };
}

function mapAttendanceCategoryLabel(cat: AttendanceLeaveRequest["leaveCategory"], symbolCode: string): string {
  switch (cat) {
    case "annual_leave":
      return `Phép năm (${symbolCode})`;
    case "sick_leave":
      return `Nghỉ ốm (${symbolCode})`;
    case "unpaid_leave":
      return `Không lương (${symbolCode})`;
    case "compensatory_leave":
      return `Nghỉ bù (${symbolCode})`;
    case "maternity":
      return `Thai sản (${symbolCode})`;
    default:
      return `Nghỉ (${symbolCode})`;
  }
}

function collectUnifiedLeavesForDate(
  leaveRequests: LeaveRequest[],
  attendanceLeaveRequests: AttendanceLeaveRequest[],
  shifts: ShiftDuty[],
  staffProfiles: StaffProfile[],
  targetISO: string
): UnifiedLeaveEntry[] {
  const staffLookup = buildStaffDepartmentLookup(staffProfiles);
  const resultMap = new Map<string, UnifiedLeaveEntry>();

  const resolveDept = (userId?: string, userName?: string, explicitDept?: string): string => {
    if (explicitDept && explicitDept.trim()) return explicitDept.trim();
    if (userId && staffLookup.byId.has(userId.trim())) return staffLookup.byId.get(userId.trim())!;
    if (userName && staffLookup.byName.has(userName.trim().toLowerCase())) {
      return staffLookup.byName.get(userName.trim().toLowerCase())!;
    }
    return "Khoa CLS";
  };

  for (const alr of Array.isArray(attendanceLeaveRequests) ? attendanceLeaveRequests : []) {
    if (!alr || !alr.userName || alr.status === "Rejected") continue;
    const matchedDate = Array.isArray(alr.dates)
      ? alr.dates.find((d) => String(d?.date || "").trim().slice(0, 10) === targetISO)
      : undefined;
    if (!matchedDate) continue;

    const cleanName = alr.userName.trim();
    const key = cleanName.toLowerCase();
    const durationNote =
      matchedDate.duration === "half_morning"
        ? "nửa ca sáng"
        : matchedDate.duration === "half_afternoon"
        ? "nửa ca chiều"
        : "";
    const catLabel = mapAttendanceCategoryLabel(alr.leaveCategory, alr.symbolCode || "P");
    resultMap.set(key, {
      key,
      userId: alr.userId,
      name: cleanName,
      department: resolveDept(alr.userId, cleanName, alr.department),
      detail: `${catLabel}${durationNote ? ` · ${durationNote}` : ""}${alr.reason ? ` (${alr.reason})` : ""}`,
      leaveCategory: catLabel,
      substitute: alr.substituteUserName?.trim() || undefined,
      statusLabel: alr.status === "Submitted" ? "Chờ duyệt" : "Đã duyệt",
      isPending: alr.status === "Submitted",
    });
  }

  for (const lr of Array.isArray(leaveRequests) ? leaveRequests : []) {
    if (!lr || !lr.userName || lr.status === "Từ chối") continue;
    const start = String(lr.startDate || "").trim().slice(0, 10);
    const end = String(lr.endDate || start).trim().slice(0, 10);
    if (!start || start > targetISO || end < targetISO) continue;

    const cleanName = lr.userName.trim();
    const key = cleanName.toLowerCase();
    if (resultMap.has(key)) continue;

    resultMap.set(key, {
      key,
      userId: lr.userId,
      name: cleanName,
      department: resolveDept(lr.userId, cleanName),
      detail: `${lr.leaveType}${lr.reason ? ` (${lr.reason})` : ""}`,
      leaveCategory: lr.leaveType,
      substitute: lr.substituteUserName?.trim() || undefined,
      statusLabel: lr.status === "Chờ duyệt" ? "Chờ duyệt" : "Đã duyệt",
      isPending: lr.status === "Chờ duyệt",
    });
  }

  for (const sh of Array.isArray(shifts) ? shifts : []) {
    if (!sh) continue;
    const d = String(sh.date || "").trim().slice(0, 10);
    if (d !== targetISO || sh.workType !== "Nghỉ") continue;
    const staffName = String(sh.userName || sh.assignedUserName || "").trim();
    if (!staffName) continue;
    const key = staffName.toLowerCase();
    if (!resultMap.has(key)) {
      resultMap.set(key, {
        key,
        userId: sh.userId || sh.assignedUserId,
        name: staffName,
        department: resolveDept(sh.userId || sh.assignedUserId, staffName, sh.department || sh.room),
        detail: sh.notes || sh.title || "Nghỉ theo lịch phân ca",
        leaveCategory: "Theo lịch phân ca",
        statusLabel: "Theo lịch trực",
        isPending: false,
      });
    }
  }

  return Array.from(resultMap.values());
}

function collectLeaveForDate(
  leaveRequests: LeaveRequest[],
  shifts: ShiftDuty[],
  targetISO: string,
  attendanceLeaveRequests: AttendanceLeaveRequest[] = [],
  staffProfiles: StaffProfile[] = []
): Array<{ name: string; detail: string; substitute?: string; statusLabel: string }> {
  return collectUnifiedLeavesForDate(
    leaveRequests,
    attendanceLeaveRequests,
    shifts,
    staffProfiles,
    targetISO
  ).map((u) => ({
    name: u.name,
    detail: u.detail,
    substitute: u.substitute,
    statusLabel: u.statusLabel,
  }));
}

interface LeaveForecastSummary {
  horizonDays: number;
  uniqueEmployeesCount: number;
  totalLeaveDaysCount: number;
  peakDay?: { dateISO: string; count: number; names: string[] };
  shortageAlerts: Array<{ dateISO: string; department: string; absent: number; totalStaff: number; remaining: number }>;
  upcomingEntries: Array<{ name: string; department: string; dateISO: string; category: string; statusLabel: string }>;
}

function buildLeaveForecast(
  leaveRequests: LeaveRequest[],
  attendanceLeaveRequests: AttendanceLeaveRequest[],
  shifts: ShiftDuty[],
  staffProfiles: StaffProfile[],
  startISO: string,
  horizonDays: number
): LeaveForecastSummary {
  const staffLookup = buildStaffDepartmentLookup(staffProfiles);
  const uniqueEmployees = new Set<string>();
  let totalLeaveDaysCount = 0;
  let peakDay: { dateISO: string; count: number; names: string[] } | undefined;
  const shortageAlerts: Array<{
    dateISO: string;
    department: string;
    absent: number;
    totalStaff: number;
    remaining: number;
  }> = [];
  const upcomingEntries: Array<{
    name: string;
    department: string;
    dateISO: string;
    category: string;
    statusLabel: string;
  }> = [];
  const seenShortageDept = new Set<string>();

  for (let i = 1; i <= horizonDays; i++) {
    const dISO = offsetDateISO(startISO, i);
    const dayLeaves = collectUnifiedLeavesForDate(
      leaveRequests,
      attendanceLeaveRequests,
      shifts,
      staffProfiles,
      dISO
    );
    if (dayLeaves.length === 0) continue;
    totalLeaveDaysCount += dayLeaves.length;

    const deptAbsentMap = new Map<string, number>();
    for (const l of dayLeaves) {
      uniqueEmployees.add(l.key);
      deptAbsentMap.set(l.department, (deptAbsentMap.get(l.department) || 0) + 1);
      if (upcomingEntries.length < 15) {
        upcomingEntries.push({
          name: l.name,
          department: l.department,
          dateISO: dISO,
          category: l.leaveCategory,
          statusLabel: l.statusLabel,
        });
      }
    }

    if (!peakDay || dayLeaves.length > peakDay.count) {
      peakDay = {
        dateISO: dISO,
        count: dayLeaves.length,
        names: dayLeaves.map((l) => l.name),
      };
    }

    for (const [dept, absent] of deptAbsentMap.entries()) {
      const totalStaff = staffLookup.activeByDepartment.get(dept) || 0;
      if (totalStaff < 2) continue;
      const remaining = Math.max(0, totalStaff - absent);
      const isShort = absent / totalStaff >= 0.3 || remaining <= 1;
      if (isShort && !seenShortageDept.has(`${dISO}:${dept}`)) {
        seenShortageDept.add(`${dISO}:${dept}`);
        shortageAlerts.push({ dateISO: dISO, department: dept, absent, totalStaff, remaining });
      }
    }
  }

  return {
    horizonDays,
    uniqueEmployeesCount: uniqueEmployees.size,
    totalLeaveDaysCount,
    peakDay,
    shortageAlerts,
    upcomingEntries,
  };
}

interface ExpiringComplianceItem {
  kind: "document" | "certificate" | "equipment";
  title: string;
  typeLabel: string;
  code: string;
  ownerOrDept: string;
  expiryDateISO: string;
  daysRemaining: number;
  statusLabel: string;
}

function scanDocumentsAndCertsForDate(
  documents: DocumentItem[],
  staffProfiles: StaffProfile[],
  referenceISO: string,
  maxWarningDays: number
): ExpiringComplianceItem[] {
  const items: ExpiringComplianceItem[] = [];

  for (const doc of documents) {
    if (!doc || !doc.title) continue;
    const cleanDate = String(doc.expirationDate || "").trim().slice(0, 10);
    if (!cleanDate) {
      if (doc.isExpired) {
        items.push({
          kind: "document",
          title: doc.title,
          typeLabel: doc.docType || "Hồ sơ",
          code: doc.code || doc.id,
          ownerOrDept: doc.owner || "Khoa CLS",
          expiryDateISO: referenceISO,
          daysRemaining: -1,
          statusLabel: "Đã hết hạn",
        });
      }
      continue;
    }
    const daysRemaining = diffDaysBetweenISO(cleanDate, referenceISO);
    if (daysRemaining === null || daysRemaining > maxWarningDays) continue;
    items.push({
      kind: "document",
      title: doc.title,
      typeLabel: doc.docType || "Hồ sơ",
      code: doc.code || doc.id,
      ownerOrDept: doc.owner || "Khoa CLS",
      expiryDateISO: cleanDate,
      daysRemaining,
      statusLabel: formatExpiryDeltaLabel(daysRemaining),
    });
  }

  for (const st of staffProfiles) {
    if (!st || isStaffInactiveStatus(st.currentStatus) || !Array.isArray(st.certificates)) continue;
    for (const cert of st.certificates) {
      const cleanDate = String(cert?.expiryDate || "").trim().slice(0, 10);
      if (!cleanDate) continue;
      const daysRemaining = diffDaysBetweenISO(cleanDate, referenceISO);
      if (daysRemaining === null || daysRemaining > maxWarningDays) continue;
      items.push({
        kind: "certificate",
        title: `${st.fullName} — ${cert.name || "Chứng chỉ"}`,
        typeLabel: "Chứng chỉ nhân sự",
        code: cert.code || cert.id,
        ownerOrDept: st.departmentSection || st.room || "Khoa CLS",
        expiryDateISO: cleanDate,
        daysRemaining,
        statusLabel: formatExpiryDeltaLabel(daysRemaining),
      });
    }
  }

  items.sort((a, b) => a.daysRemaining - b.daysRemaining);
  return items;
}

function groupByThresholds<T extends { daysRemaining: number }>(
  items: T[],
  thresholds: number[]
): {
  expired: T[];
  buckets: Array<{ label: string; maxDays: number; items: T[] }>;
} {
  const sortedTh = [...thresholds].sort((a, b) => a - b);
  const expired = items.filter((i) => i.daysRemaining < 0);
  const buckets: Array<{ label: string; maxDays: number; items: T[] }> = [];
  let prev = -1;
  for (const th of sortedTh) {
    const matched = items.filter((i) => i.daysRemaining >= 0 && i.daysRemaining > prev && i.daysRemaining <= th);
    if (matched.length > 0) {
      buckets.push({
        label: `Sắp hết hạn ≤${th} ngày`,
        maxDays: th,
        items: matched,
      });
    }
    prev = th;
  }
  return { expired, buckets };
}

function collectOnDutyForDate(shifts: ShiftDuty[], targetISO: string): ShiftDuty[] {
  return shifts
    .filter((sh) => {
      if (!sh) return false;
      const d = String(sh.date || "").trim().slice(0, 10);
      return d === targetISO && sh.workType !== "Nghỉ";
    })
    .sort((a, b) =>
      String(a.startTime || "99:99").localeCompare(String(b.startTime || "99:99"))
    );
}

function collectMeetingsForDate(
  meetings: WeeklyMeeting[],
  meetingItems: MeetingItem[],
  targetISO: string
): Array<{ title: string; time: string; location: string; chair?: string }> {
  const list: Array<{ title: string; time: string; location: string; chair?: string }> = [];
  const seen = new Set<string>();

  for (const m of Array.isArray(meetingItems) ? meetingItems : []) {
    if (!m || m.status === "Hủy") continue;
    if (String(m.date || "").trim().slice(0, 10) !== targetISO) continue;
    const key = `${m.title}|${m.time}`.toLowerCase();
    seen.add(key);
    list.push({
      title: m.title,
      time: m.time || "Trong ngày",
      location: m.location || "Khoa CLS",
      chair: m.chairperson,
    });
  }

  for (const wm of Array.isArray(meetings) ? meetings : []) {
    if (!wm || wm.status === "Hủy") continue;
    if (String(wm.date || "").trim().slice(0, 10) !== targetISO) continue;
    const key = `${wm.title}|${wm.time || ""}`.toLowerCase();
    if (seen.has(key)) continue;
    list.push({
      title: wm.title,
      time: wm.time || "Trong ngày",
      location: wm.location || "Khoa CLS",
      chair: wm.chairperson,
    });
  }

  return list.sort((a, b) => a.time.localeCompare(b.time));
}

function priorityScore(p?: string): number {
  if (p === "Khẩn cấp") return 0;
  if (p === "Cao") return 1;
  if (p === "Trung bình") return 2;
  return 3;
}

function formatExpiryDeltaLabel(days: number): string {
  if (days < 0) return `Đã quá hạn ${Math.abs(days)} ngày`;
  if (days === 0) return "Hết hạn HÔM NAY";
  return `Còn ${days} ngày`;
}

// ==========================================
// 1. DAILY MORNING OPERATIONAL REPORT (06:00)
// ==========================================
export function buildMorningBriefing(
  data: ResolvedHospitalDataset,
  todayISO: string,
  warningDays = 60,
  generatedAtVN = "",
  scheduleTimeHHmm = "06:00",
  rule?: ScheduledAlertRuleConfig
): ScheduledAlertPreviewResult {
  const filters: ScheduledAlertContentFilters = rule?.contentFilters || {
    includeTasks: true,
    includeLeaves: true,
    includeLeaveForecast: true,
    includeDocuments: true,
    includeEquipment: true,
    includeOperationalAlerts: true,
    warningThresholdsDays: [7, 15, 30, 60],
    forecastDays: [7, 30],
  };
  const thresholds = normalizeThresholdList(filters.warningThresholdsDays, [7, 15, 30, 60], 1, 180);
  const maxThreshold = Math.max(warningDays, ...thresholds);
  const forecastHorizons = normalizeThresholdList(filters.forecastDays, [7, 30], 1, 90);

  const weekday = getVNWeekdayLabel(todayISO);
  const dateVN = formatDateISOToVN(todayISO);
  const staffLookup = buildStaffDepartmentLookup(data.staffProfiles);

  const openTasks = data.tasks.filter(
    (t) => t && t.status !== "Đã hoàn thành" && t.status !== "Hủy"
  );
  const completedTodayCount = data.tasks.filter((t) => {
    if (!t || t.status !== "Đã hoàn thành") return false;
    const upd = String(t.updatedDate || "").trim().slice(0, 10);
    const due = String(t.dueDate || "").trim().slice(0, 10);
    return upd === todayISO || due === todayISO;
  }).length;
  const pendingTasksCount = openTasks.filter((t) => t.status === "Chờ xử lý").length;
  const inProgressTasksCount = openTasks.filter((t) => t.status === "Đang thực hiện").length;

  const tasksDueToday = openTasks
    .filter((t) => String(t.dueDate || "").trim().slice(0, 10) === todayISO)
    .sort((a, b) => priorityScore(a.priority) - priorityScore(b.priority));

  const tasksOverdue = openTasks
    .filter((t) => {
      const d = String(t.dueDate || "").trim().slice(0, 10);
      return Boolean(d) && d < todayISO;
    })
    .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));

  const tasksAdvanceNotice = openTasks
    .filter((t) => isTaskInAdvanceNoticeWindow(t, todayISO))
    .sort((a, b) => {
      const dDiff = String(a.dueDate || "").localeCompare(String(b.dueDate || ""));
      if (dDiff !== 0) return dDiff;
      return priorityScore(a.priority) - priorityScore(b.priority);
    });

  const leaveList = collectUnifiedLeavesForDate(
    data.leaveRequests,
    data.attendanceLeaveRequests,
    data.shifts,
    data.staffProfiles,
    todayISO
  );
  const yesterdayISO = offsetDateISO(todayISO, -1);
  const leaveYesterday = collectUnifiedLeavesForDate(
    data.leaveRequests,
    data.attendanceLeaveRequests,
    data.shifts,
    data.staffProfiles,
    yesterdayISO
  );
  const todayLeaveKeys = new Set(leaveList.map((l) => l.key));
  const returningToday = leaveYesterday.filter((l) => !todayLeaveKeys.has(l.key));

  const totalActiveStaff =
    staffLookup.activeCount > 0 ? staffLookup.activeCount : data.users.filter((u) => u.status === "Active").length;
  const expectedWorking = Math.max(0, totalActiveStaff - leaveList.length);
  const dutyList = collectOnDutyForDate(data.shifts, todayISO);
  const meetingsToday = collectMeetingsForDate(data.meetings, data.meetingItems, todayISO);

  const docCertItems = scanDocumentsAndCertsForDate(
    data.documents,
    data.staffProfiles,
    todayISO,
    maxThreshold
  );
  const docGroups = groupByThresholds(docCertItems, thresholds);
  const eqScan = scanEquipmentAlertsForDate(data.equipment, todayISO, maxThreshold);
  const eqGroups = groupByThresholds(eqScan.expiringAlerts, thresholds);

  const forecast7 = forecastHorizons.includes(7)
    ? buildLeaveForecast(
        data.leaveRequests,
        data.attendanceLeaveRequests,
        data.shifts,
        data.staffProfiles,
        todayISO,
        7
      )
    : null;
  const forecast30 = forecastHorizons.includes(30)
    ? buildLeaveForecast(
        data.leaveRequests,
        data.attendanceLeaveRequests,
        data.shifts,
        data.staffProfiles,
        todayISO,
        30
      )
    : null;

  const pendingModuleLeaves = data.leaveRequests.filter((l) => l.status === "Chờ duyệt").length;
  const pendingAttendanceLeaves = data.attendanceLeaveRequests.filter((l) => l.status === "Submitted").length;
  const totalPendingLeaves = pendingModuleLeaves + pendingAttendanceLeaves;
  const overloadedRooms = data.rooms.filter((r) => r.utilizationRate >= 85 || r.status === "Quá tải");

  const lines: string[] = [];
  lines.push(`☀️ **BÁO CÁO VẬN HÀNH ĐẦU NGÀY KHOA CLS**`);
  lines.push(`📅 **${weekday}, ${dateVN}** · ⏰ Giờ xuất: **${generatedAtVN || `${scheduleTimeHHmm} ${dateVN}`}** (${rule?.timezone || VN_TIMEZONE})`);
  lines.push(`━━━━━━━━━━━━━━━━━━━━━━`);

  if (filters.includeTasks !== false) {
    lines.push(`📋 **1. CÔNG VIỆC & LỊCH TRỰC TRONG NGÀY**`);
    lines.push(
      `• Tổng quan việc: Chưa bắt đầu **${pendingTasksCount}** · Đang làm **${inProgressTasksCount}** · Hoàn thành hôm nay **${completedTodayCount}** · Báo trước **${tasksAdvanceNotice.length}** · Quá hạn **${tasksOverdue.length}**`
    );
    if (tasksDueToday.length > 0) {
      lines.push(`• **Đến hạn hôm nay (${tasksDueToday.length}):**`);
      tasksDueToday.slice(0, 6).forEach((t, idx) => {
        const recBadge = formatTaskRecurrenceBadge(t.recurrence, t.recurrenceInterval);
        const recNote = recBadge ? ` · 🔁 ${recBadge}` : "";
        lines.push(`  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_ (${t.status}${recNote})`);
      });
      if (tasksDueToday.length > 6) lines.push(`  _... và ${tasksDueToday.length - 6} việc khác._`);
    }
    if (tasksOverdue.length > 0) {
      lines.push(`• 🔴 **Công việc quá hạn (${tasksOverdue.length}):**`);
      tasksOverdue.slice(0, 6).forEach((t, idx) => {
        const lateDays = Math.abs(diffDaysBetweenISO(t.dueDate, todayISO) || 0);
        const recBadge = formatTaskRecurrenceBadge(t.recurrence, t.recurrenceInterval);
        const recNote = recBadge ? ` · 🔁 ${recBadge}` : "";
        lines.push(`  ${idx + 1}. ${t.title} — _${t.assignee || "Chưa gán"}_ (Hạn ${formatDateISOToVN(t.dueDate)}, trễ ${lateDays} ngày${recNote})`);
      });
      if (tasksOverdue.length > 6) lines.push(`  _... và ${tasksOverdue.length - 6} việc quá hạn khác._`);
    }
    if (tasksAdvanceNotice.length > 0) {
      lines.push(`• 🔔 **Công việc trong thời hạn báo trước (${tasksAdvanceNotice.length}):**`);
      tasksAdvanceNotice.slice(0, 8).forEach((t, idx) => {
        const remainDays = diffDaysBetweenISO(todayISO, t.dueDate) || 0;
        const advDays = normalizeAdvanceNoticeDays(t.advanceNoticeDays);
        const recBadge = formatTaskRecurrenceBadge(t.recurrence, t.recurrenceInterval);
        const recNote = recBadge ? ` · 🔁 ${recBadge}` : "";
        lines.push(
          `  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_ (Hạn ${formatDateISOToVN(
            t.dueDate
          )}, còn ${remainDays} ngày · báo trước ${advDays} ngày${recNote} · ${t.status})`
        );
      });
      if (tasksAdvanceNotice.length > 8) {
        lines.push(`  _... và ${tasksAdvanceNotice.length - 8} việc báo trước khác._`);
      }
    }
    if (dutyList.length > 0) {
      lines.push(`• 🩺 **Ca trực & phân công hôm nay (${dutyList.length} lượt):**`);
      dutyList.slice(0, 8).forEach((sh, idx) => {
        const name = sh.userName || sh.assignedUserName || "Chưa rõ";
        const timeStr =
          sh.startTime && sh.endTime
            ? `${sh.startTime}–${sh.endTime}`
            : sh.shiftTime || sh.shiftName || sh.workType || "Trong ca";
        const place = formatUniqueUnitLabel([sh.room || sh.roomLocation, sh.machine], " / ");
        lines.push(`  ${idx + 1}. **${name}** (${sh.workType || "Ca trực"} · ${timeStr})${place ? ` — ${place}` : ""}`);
      });
    }
    if (meetingsToday.length > 0) {
      lines.push(`• 📅 **Lịch họp hôm nay (${meetingsToday.length}):**`);
      meetingsToday.slice(0, 4).forEach((m) => {
        lines.push(`  - ${m.time}: **${m.title}** (${m.location})`);
      });
    }
    lines.push("");
  }

  if (filters.includeLeaves !== false || filters.includeLeaveForecast !== false) {
    lines.push(`👥 **2. QUÂN SỐ, LỊCH ĐĂNG KÝ NGHỈ & DỰ BÁO NHÂN LỰC**`);
    lines.push(
      `• Quân số hoạt động: **${totalActiveStaff} người** · Dự kiến đi làm: **${expectedWorking}** · Đăng ký nghỉ hôm nay (theo lịch): **${leaveList.length}**${returningToday.length > 0 ? ` · Đi làm lại hôm nay: **${returningToday.length}**` : ""}`
    );
    if (leaveList.length > 0) {
      leaveList.slice(0, 10).forEach((l, idx) => {
        const subTxt = l.substitute ? ` · Thay: ${l.substitute}` : " · ⚠️ Chưa gán người thay";
        lines.push(`  ${idx + 1}. **${l.name}** (${l.department}) — ${l.detail} [${l.statusLabel}]${subTxt}`);
      });
    }
    if (returningToday.length > 0) {
      lines.push(`• 🔄 **Nhân sự kết thúc nghỉ, trở lại làm việc hôm nay:** ${returningToday.map((r) => r.name).join(", ")}`);
    }
    if (filters.includeLeaveForecast !== false) {
      if (forecast7) {
        const peakTxt = forecast7.peakDay
          ? ` (cao điểm ${formatDateISOToVN(forecast7.peakDay.dateISO)}: ${forecast7.peakDay.count} người)`
          : "";
        lines.push(
          `• 📆 **Dự báo 7 ngày tới:** ${forecast7.uniqueEmployeesCount} nhân sự nghỉ (${forecast7.totalLeaveDaysCount} lượt ngày)${peakTxt}`
        );
        forecast7.shortageAlerts.slice(0, 4).forEach((sa) => {
          lines.push(
            `  - ⚠️ Thiếu hụt **${sa.department}** ngày ${formatDateISOToVN(sa.dateISO)}: nghỉ ${sa.absent}/${sa.totalStaff} (còn ${sa.remaining})`
          );
        });
      }
      if (forecast30) {
        const peak30 = forecast30.peakDay
          ? ` (cao điểm ${formatDateISOToVN(forecast30.peakDay.dateISO)}: ${forecast30.peakDay.count} người)`
          : "";
        lines.push(
          `• 🗓️ **Dự báo 30 ngày tới:** ${forecast30.uniqueEmployeesCount} nhân sự có lịch nghỉ (${forecast30.totalLeaveDaysCount} lượt ngày)${peak30}`
        );
      }
    }
    lines.push("");
  }

  if (filters.includeDocuments !== false) {
    lines.push(`📄 **3. HỒ SƠ, TÀI LIỆU & CHỨNG CHỈ HẾT HẠN (${docCertItems.length} mục ≤${maxThreshold} ngày)**`);
    if (docCertItems.length === 0) {
      lines.push(`• ✅ Tất cả hồ sơ ISO/SOP & chứng chỉ hành nghề còn hạn trên ${maxThreshold} ngày.`);
    } else {
      if (docGroups.expired.length > 0) {
        lines.push(`• 🔴 **Đã hết hạn (${docGroups.expired.length}):**`);
        docGroups.expired.slice(0, 6).forEach((it) => {
          lines.push(
            `  - **${it.title}** (${it.code} · ${it.typeLabel}) · PT: ${it.ownerOrDept} · Hạn ${formatDateISOToVN(it.expiryDateISO)} (${it.statusLabel})`
          );
        });
      }
      docGroups.buckets.forEach((b) => {
        lines.push(`• 🟠 **${b.label} (${b.items.length}):**`);
        b.items.slice(0, 5).forEach((it) => {
          lines.push(
            `  - **${it.title}** (${it.code} · ${it.typeLabel}) · PT: ${it.ownerOrDept} · Hạn ${formatDateISOToVN(it.expiryDateISO)} (${it.statusLabel})`
          );
        });
        if (b.items.length > 5) lines.push(`  _... và ${b.items.length - 5} mục khác._`);
      });
    }
    lines.push("");
  }

  if (filters.includeEquipment !== false) {
    lines.push(
      `🛠️ **4. THIẾT BỊ, BẢO TRÌ, KIỂM ĐỊNH & BẢO HÀNH (${eqScan.expiringAlerts.length} mốc ≤${maxThreshold} ngày · ${eqScan.brokenOrLocked.length} máy cảnh báo)**`
    );
    if (eqScan.brokenOrLocked.length > 0) {
      lines.push(`• ⚠️ **Máy sự cố / Khóa an toàn / Tạm ngưng (${eqScan.brokenOrLocked.length}):**`);
      eqScan.brokenOrLocked.slice(0, 5).forEach((eq) => {
        lines.push(
          `  - **${eq.name}** (${eq.code} · ${eq.room}) — ${eq.isLockedOut ? "ĐANG KHÓA AN TOÀN" : eq.status}`
        );
      });
    }
    if (eqGroups.expired.length > 0) {
      lines.push(`• 🔴 **Mốc thiết bị đã quá hạn (${eqGroups.expired.length}):**`);
      eqGroups.expired.slice(0, 6).forEach((a) => {
        lines.push(
          `  - **${a.equipmentName}** (${a.equipmentCode}) — ${a.trackLabel}: ${formatDateISOToVN(a.expiryDateISO)} (${formatExpiryDeltaLabel(a.daysRemaining)}) · PT: ${a.technician}`
        );
      });
    }
    eqGroups.buckets.forEach((b) => {
      lines.push(`• 🟡 **${b.label} (${b.items.length}):**`);
      b.items.slice(0, 5).forEach((a) => {
        lines.push(
          `  - **${a.equipmentName}** (${a.equipmentCode}) — ${a.trackLabel}: ${formatDateISOToVN(a.expiryDateISO)} (${formatExpiryDeltaLabel(a.daysRemaining)}) · PT: ${a.technician}`
        );
      });
    });
    if (eqScan.brokenOrLocked.length === 0 && eqScan.expiringAlerts.length === 0) {
      lines.push(`• ✅ Toàn bộ thiết bị vận hành ổn định, chưa có hạn kiểm định/bảo trì trong ${maxThreshold} ngày tới.`);
    }
    lines.push("");
  }

  if (filters.includeOperationalAlerts !== false) {
    const opsAlerts: string[] = [];
    if (totalPendingLeaves > 0) {
      opsAlerts.push(`Có **${totalPendingLeaves} đơn xin nghỉ phép** đang chờ lãnh đạo phê duyệt`);
    }
    if (eqScan.openRepairs.length > 0) {
      opsAlerts.push(`Có **${eqScan.openRepairs.length} phiếu sửa chữa thiết bị** chưa khôi phục hoàn tất`);
    }
    if (eqScan.missingComplianceCount > 0) {
      opsAlerts.push(`Có **${eqScan.missingComplianceCount} thiết bị** chưa cập nhật đủ ngày bảo trì/kiểm định`);
    }
    if (overloadedRooms.length > 0) {
      opsAlerts.push(
        `Phòng công suất cao ≥85%: ${overloadedRooms.map((r) => `${r.name} (${r.utilizationRate}%)`).join(", ")}`
      );
    }
    if (opsAlerts.length > 0) {
      lines.push(`🚨 **5. CẢNH BÁO VẬN HÀNH KHÁC**`);
      opsAlerts.forEach((msg) => lines.push(`• ${msg}`));
    }
  }

  const expiredTotal = docGroups.expired.length + eqGroups.expired.length;
  const noticePart = tasksAdvanceNotice.length > 0 ? `, ${tasksAdvanceNotice.length} báo trước` : "";
  const inAppSummary = `Báo cáo 06:00 ngày ${dateVN}: ${tasksDueToday.length} việc hôm nay (${tasksOverdue.length} trễ${noticePart}), ${expectedWorking}/${totalActiveStaff} dự kiến làm (${leaveList.length} nghỉ), ${docCertItems.length} hồ sơ/chứng chỉ & ${eqScan.expiringAlerts.length} mốc thiết bị ≤${maxThreshold} ngày (${expiredTotal} quá hạn).`;

  return {
    ruleId: "morning_0700",
    ruleName: rule?.name || "Báo cáo Vận hành Đầu ngày (06:00)",
    targetDateVN: todayISO,
    generatedAtVN,
    title: `Báo cáo vận hành đầu ngày Khoa CLS (${dateVN})`,
    telegramMarkdown: lines.join("\n").trim(),
    inAppSummary,
    stats: [
      {
        label: "Việc hôm nay / Báo trước",
        value: `${tasksDueToday.length} nay · ${tasksAdvanceNotice.length} báo trước · ${tasksOverdue.length} trễ`,
        tone:
          tasksOverdue.length > 0
            ? "danger"
            : tasksDueToday.length > 0 || tasksAdvanceNotice.length > 0
            ? "warn"
            : "good",
      },
      {
        label: "Quân số hôm nay",
        value: `${expectedWorking} làm · ${leaveList.length} nghỉ`,
        tone: leaveList.length > 0 ? "warn" : "good",
      },
      {
        label: `Hồ sơ & Chứng chỉ`,
        value: `${docCertItems.length} mục (${docGroups.expired.length} trễ)`,
        tone: docGroups.expired.length > 0 ? "danger" : docCertItems.length > 0 ? "warn" : "good",
      },
      {
        label: `Thiết bị ≤${maxThreshold}d`,
        value: `${eqScan.expiringAlerts.length} mốc (${eqScan.brokenOrLocked.length} sự cố)`,
        tone:
          eqScan.brokenOrLocked.length > 0 || eqGroups.expired.length > 0
            ? "danger"
            : eqScan.expiringAlerts.length > 0
            ? "warn"
            : "good",
      },
    ],
    dataSourceNotes: data.dataSourceNotes,
  };
}

// ==========================================
// 2. NOON 12:45 TECHNICAL SERVICES BUILDER
// ==========================================
function toIntSafe(v: number | string | undefined): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (!v) return 0;
  const clean = String(v).trim();
  if (clean.toUpperCase() === "LT") return 0;
  const parsed = parseInt(clean.replace(/[^0-9-]/g, ""), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normCellPartServer(v: number | string | undefined): string {
  if (v === undefined || v === null || v === "") return "0";
  if (String(v).trim().toUpperCase() === "LT") return "LT";
  const n =
    typeof v === "number"
      ? v
      : parseInt(String(v).replace(/[^0-9]/g, ""), 10) || 0;
  return String(n);
}

function toCleanCaseCellServer(val?: { bh?: number | string; nd?: number | string }): {
  bh: number | "LT";
  nd: number | "LT";
} {
  if (!val) return { bh: 0, nd: 0 };
  const bhStr = normCellPartServer(val.bh);
  const ndStr = normCellPartServer(val.nd);
  return {
    bh: bhStr === "LT" ? "LT" : parseInt(bhStr, 10) || 0,
    nd: ndStr === "LT" ? "LT" : parseInt(ndStr, 10) || 0,
  };
}

function hasRecordedCellValueServer(val?: { bh?: number | string; nd?: number | string }): boolean {
  if (!val) return false;
  const bhStr = String(val.bh ?? "").trim().toUpperCase();
  const ndStr = String(val.nd ?? "").trim().toUpperCase();
  if (bhStr === "LT" || ndStr === "LT") return true;
  return toIntSafe(val.bh) > 0 || toIntSafe(val.nd) > 0;
}

function isSameCaseCellServer(
  a?: { bh?: number | string; nd?: number | string },
  b?: { bh?: number | string; nd?: number | string }
): boolean {
  return (
    normCellPartServer(a?.bh) === normCellPartServer(b?.bh) &&
    normCellPartServer(a?.nd) === normCellPartServer(b?.nd)
  );
}

function normalizeSvcKeyServer(category: string, name: string): string {
  const cat = String(category || "Khác")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  const nm = String(name || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return `${cat}__${nm}`;
}

/**
 * Khử trùng các dòng dịch vụ trùng lặp (category, name) trong kho báo cáo:
 * giữ giá trị có dữ liệu/mới nhất cho từng ngày, tuyệt đối không cộng dồn 2 lần.
 */
function deduplicateArchiveItemsServer(items: ArchivedCaseReportItem[]): ArchivedCaseReportItem[] {
  if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? items : [];
  const byKey = new Map<string, ArchivedCaseReportItem>();
  const ordered: ArchivedCaseReportItem[] = [];

  for (const raw of items) {
    if (!raw || !raw.name) continue;
    const key = normalizeSvcKeyServer(raw.category || "Khác", raw.name);
    const existing = byKey.get(key);
    if (!existing) {
      const cloned: ArchivedCaseReportItem = {
        ...raw,
        dailyData: { ...(raw.dailyData || {}) },
        manualDays: raw.manualDays ? { ...raw.manualDays } : undefined,
      };
      byKey.set(key, cloned);
      ordered.push(cloned);
      continue;
    }

    const existingTs = existing.lastSyncedAt ? Date.parse(existing.lastSyncedAt) || 0 : 0;
    const incomingTs = raw.lastSyncedAt ? Date.parse(raw.lastSyncedAt) || 0 : 0;
    const preferIncoming = incomingTs > existingTs;

    for (const [dKey, val] of Object.entries(raw.dailyData || {})) {
      const d = Number(dKey);
      if (!Number.isInteger(d) || d < 1 || d > 31) continue;
      const curVal = existing.dailyData?.[d];
      const curHas = hasRecordedCellValueServer(curVal);
      const nextHas = hasRecordedCellValueServer(val);
      const curManual = Boolean(existing.manualDays?.[d]);
      const nextManual = Boolean(raw.manualDays?.[d]);

      if (nextManual && !curManual && raw.manualDays?.[d]) {
        existing.dailyData[d] = { ...(val as { bh: number | "LT"; nd: number | "LT" }) };
        existing.manualDays = { ...(existing.manualDays || {}), [d]: raw.manualDays[d] };
      } else if (curManual === nextManual) {
        if (preferIncoming ? nextHas || !curHas : nextHas && !curHas) {
          existing.dailyData[d] = { ...(val as { bh: number | "LT"; nd: number | "LT" }) };
        }
      }
    }

    if (preferIncoming) {
      existing.lastSyncedAt = raw.lastSyncedAt;
    }
  }

  return ordered;
}

/**
 * Full-match overwrite of Google Sheet data into stored archive within specified day windows.
 * Records both newly filled empty cells AND detailed original -> replacement data for every overwritten service.
 */
function overwriteArchiveDaysFromSheet(params: {
  year: number;
  monthNum: number;
  monthKey: string;
  existingItems: ArchivedCaseReportItem[];
  sheetItems: ArchivedCaseReportItem[];
  targetDays: number[];
  actorLabel: string;
  resolvedAtDisplay: string;
}): {
  merged: ArchivedCaseReportItem[];
  checkedCellsCount: number;
  autoWrittenCount: number;
  updatedFromSheetCount: number;
  autoWrittenSamples: SyncHistoryAutoWrittenItem[];
  overwrittenDiscrepancies: SyncHistoryDiscrepancyItem[];
} {
  const {
    year,
    monthNum,
    monthKey,
    existingItems,
    sheetItems,
    targetDays,
    actorLabel,
    resolvedAtDisplay,
  } = params;
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const nowIso = new Date().toISOString();
  const uniqueDays = Array.from(
    new Set(targetDays.filter((d) => Number.isInteger(d) && d >= 1 && d <= 31))
  ).sort((a, b) => a - b);

  if (sheetItems.length === 0) {
    return {
      merged: existingItems,
      checkedCellsCount: 0,
      autoWrittenCount: 0,
      updatedFromSheetCount: 0,
      autoWrittenSamples: [],
      overwrittenDiscrepancies: [],
    };
  }

  const nextItems: ArchivedCaseReportItem[] = deduplicateArchiveItemsServer(existingItems).map((it) => ({
    ...it,
    dailyData: { ...(it.dailyData || {}) },
    manualDays: it.manualDays ? { ...it.manualDays } : undefined,
  }));

  const incomingByFullKey = new Map<string, ArchivedCaseReportItem>();
  const incomingByName = new Map<string, ArchivedCaseReportItem>();
  for (const inc of sheetItems) {
    incomingByFullKey.set(normalizeSvcKeyServer(inc.category, inc.name), inc);
    incomingByName.set(String(inc.name || "").trim().toLowerCase(), inc);
  }

  const matchedIncomingKeys = new Set<string>();
  let checkedCellsCount = 0;
  let autoWrittenCount = 0;
  let updatedFromSheetCount = 0;
  const autoWrittenSamples: SyncHistoryAutoWrittenItem[] = [];
  const overwrittenDiscrepancies: SyncHistoryDiscrepancyItem[] = [];

  for (const existing of nextItems) {
    const fullKey = normalizeSvcKeyServer(existing.category, existing.name);
    const nameKey = String(existing.name || "").trim().toLowerCase();
    const matchedIncoming = incomingByFullKey.get(fullKey) || incomingByName.get(nameKey);
    if (matchedIncoming) {
      matchedIncomingKeys.add(
        normalizeSvcKeyServer(matchedIncoming.category, matchedIncoming.name)
      );
    }

    for (const d of uniqueDays) {
      checkedCellsCount += 1;
      const sysVal = existing.dailyData?.[d];
      const shtVal = matchedIncoming?.dailyData?.[d];
      if (isSameCaseCellServer(sysVal, shtVal)) continue;

      const hasSys = hasRecordedCellValueServer(sysVal);
      const hasSht = hasRecordedCellValueServer(shtVal);
      if (!hasSys && !hasSht) continue;

      const sysClean = toCleanCaseCellServer(sysVal);
      const shtClean = toCleanCaseCellServer(shtVal);
      const isManualLocked = Boolean(existing.manualDays?.[d]);
      const dateLabel = `${pad2(d)}/${pad2(monthNum)}/${year}`;

      // Overwrite unconditionally so System === Google Sheet
      existing.dailyData[d] = { bh: shtClean.bh, nd: shtClean.nd };
      if (existing.manualDays && existing.manualDays[d]) {
        delete existing.manualDays[d];
        if (Object.keys(existing.manualDays).length === 0) {
          existing.manualDays = undefined;
        }
      }
      existing.lastSyncedAt = nowIso;

      if (!hasSys && hasSht && !isManualLocked) {
        autoWrittenCount += 1;
        autoWrittenSamples.push({
          dateLabel,
          category: existing.category,
          serviceName: existing.name,
          bh: shtClean.bh,
          nd: shtClean.nd,
        });
      } else {
        updatedFromSheetCount += 1;
        const type: SyncHistoryDiscrepancyItem["type"] = !hasSys && hasSht
          ? "new_from_sheet"
          : hasSys && !hasSht
            ? "cleared_on_sheet"
            : "value_changed";
        overwrittenDiscrepancies.push({
          id: `${year}_${monthNum}_${d}_${fullKey}`,
          year,
          monthKey,
          day: d,
          dateLabel,
          category: existing.category,
          serviceName: existing.name,
          type,
          systemBh: sysClean.bh,
          systemNd: sysClean.nd,
          sheetBh: shtClean.bh,
          sheetNd: shtClean.nd,
          isManualLocked,
          resolutionStatus: "updated_from_sheet",
          resolvedAt: resolvedAtDisplay,
          resolvedBy: actorLabel,
        });
      }
    }
  }

  for (const inc of sheetItems) {
    const fullKey = normalizeSvcKeyServer(inc.category, inc.name);
    if (matchedIncomingKeys.has(fullKey)) continue;
    const existsByName = nextItems.some(
      (m) => String(m.name || "").trim().toLowerCase() === String(inc.name || "").trim().toLowerCase()
    );
    if (existsByName) continue;

    const newDailyData: Record<number, { bh: number | "LT"; nd: number | "LT" }> = {};
    let serviceHasAnyNew = false;

    for (const d of uniqueDays) {
      checkedCellsCount += 1;
      const shtVal = inc.dailyData?.[d];
      if (!hasRecordedCellValueServer(shtVal)) continue;

      const shtClean = toCleanCaseCellServer(shtVal);
      const dateLabel = `${pad2(d)}/${pad2(monthNum)}/${year}`;
      newDailyData[d] = { bh: shtClean.bh, nd: shtClean.nd };
      serviceHasAnyNew = true;
      autoWrittenCount += 1;
      autoWrittenSamples.push({
        dateLabel,
        category: inc.category,
        serviceName: inc.name,
        bh: shtClean.bh,
        nd: shtClean.nd,
      });
    }

    if (serviceHasAnyNew || existingItems.length === 0) {
      // When archive is completely empty, initialize full month rows from sheet
      const seededDaily =
        existingItems.length === 0 ? { ...(inc.dailyData || {}) } : newDailyData;
      nextItems.push({
        ...inc,
        dailyData: seededDaily,
        lastSyncedAt: nowIso,
      });
    }
  }

  return {
    merged: nextItems,
    checkedCellsCount,
    autoWrittenCount,
    updatedFromSheetCount,
    autoWrittenSamples,
    overwrittenDiscrepancies,
  };
}

function resolveSheetUrlForYear(settings: Partial<AppSettings>, year: number): string {
  const byYear = settings.reportGoogleSheetsByYear?.[String(year)];
  if (byYear?.url && String(byYear.url).trim()) return String(byYear.url).trim();
  if (byYear?.sheetId && String(byYear.sheetId).trim()) return String(byYear.sheetId).trim();

  // Chỉ fallback sang URL cũ (legacy) khi đúng năm cấu hình cũ (mặc định 2026),
  // tuyệt đối không dùng link năm 2026 để nạp dữ liệu vào kho năm 2027+.
  const activeLegacyYear = Number(settings.reportSheetYear) || 2026;
  if (year === activeLegacyYear) {
    if (settings.googleSheetUrl && String(settings.googleSheetUrl).trim()) {
      return String(settings.googleSheetUrl).trim();
    }
    if (settings.reportGoogleSheetId && String(settings.reportGoogleSheetId).trim()) {
      return String(settings.reportGoogleSheetId).trim();
    }
  }
  return "";
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} (timeout ${ms}ms)`)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (err) => {
        clearTimeout(t);
        reject(err);
      }
    );
  });
}

type ServerSheetYearIssueReason =
  | "missing_year_link"
  | "year_mismatch"
  | "tab_not_found"
  | "unreachable";

interface ServerSheetYearIssue {
  year: number;
  reason: ServerSheetYearIssueReason;
  detectedYear?: number | null;
  monthKeys: string[];
  message: string;
}

const serverYearIssueInAppNotified = new Set<string>();
const serverYearIssueTelegramNotified = new Set<string>();

function buildServerYearIssueMessage(issue: {
  year: number;
  reason: ServerSheetYearIssueReason;
  detectedYear?: number | null;
  monthKeys: string[];
}): string {
  const monthLabel = issue.monthKeys.join(", ");
  if (issue.reason === "missing_year_link") {
    return `Chưa có liên kết Google Sheet cho Năm ${issue.year} (${monthLabel}). Hệ thống đã chuyển sang năm mới nên không thể tự động cập nhật số liệu — vui lòng vào Menu Cấu Hình → Cấu Hình Hệ Thống, chọn Năm ${issue.year} và cập nhật liên kết Google Sheet mới.`;
  }
  if (issue.reason === "year_mismatch") {
    const det = issue.detectedYear ? `Năm ${issue.detectedYear}` : "năm khác";
    return `Liên kết Google Sheet đang gắn cho Năm ${issue.year} (${monthLabel}) lại trỏ tới file ${det}. Đã chặn ghi đè nhầm dữ liệu — vui lòng vào Menu Cấu Hình → Cấu Hình Hệ Thống và cập nhật đúng liên kết Năm ${issue.year}.`;
  }
  if (issue.reason === "tab_not_found") {
    return `Không tìm thấy tab ${monthLabel} trong Google Sheet Năm ${issue.year}. Vui lòng kiểm tra lại tên tab tháng hoặc đúng file Google Sheet Năm ${issue.year}.`;
  }
  return `Không truy cập được Google Sheet Năm ${issue.year} (${monthLabel}). Vui lòng kiểm tra kết nối mạng, đúng liên kết Năm ${issue.year} và quyền "Người xem có thể tải xuống".`;
}

function shouldEmitServerYearIssueOncePerDay(
  bucket: Set<string>,
  dateISO: string,
  issue: ServerSheetYearIssue
): boolean {
  const key = `${dateISO}__${issue.year}__${issue.reason}`;
  if (bucket.has(key)) return false;
  // Prune old keys so set stays bounded
  if (bucket.size > 120) bucket.clear();
  bucket.add(key);
  return true;
}

interface ServerPreSendSyncSummary {
  ran: boolean;
  sheetConfigured: boolean;
  sheetReachable: boolean;
  autoWrittenCount: number;
  updatedFromSheetCount: number;
  syncedMonthsCount: number;
  yearIssues: ServerSheetYearIssue[];
}

async function syncRecentThreeDaysFromSheetForServer(
  settings: Partial<AppSettings>,
  options?: {
    extraDateISO?: string;
    actorLabel?: string;
    recordHistoryAlways?: boolean;
  }
): Promise<ServerPreSendSyncSummary> {
  const vnNow = getVNNowParts();
  const targetISOs = [
    offsetDateISO(vnNow.dateISO, -2),
    offsetDateISO(vnNow.dateISO, -1),
    vnNow.dateISO,
  ];
  if (
    options?.extraDateISO &&
    /^\d{4}-\d{2}-\d{2}$/.test(options.extraDateISO) &&
    !targetISOs.includes(options.extraDateISO)
  ) {
    targetISOs.push(options.extraDateISO);
  }

  const sliceMap = new Map<
    string,
    { year: number; monthNum: number; monthKey: string; days: number[] }
  >();
  for (const iso of targetISOs) {
    const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) continue;
    const year = parseInt(m[1], 10);
    const monthNum = parseInt(m[2], 10);
    const day = parseInt(m[3], 10);
    const monthKey = `Tháng ${monthNum}`;
    const mapKey = `${year}__${monthNum}`;
    const existing = sliceMap.get(mapKey);
    if (!existing) {
      sliceMap.set(mapKey, { year, monthNum, monthKey, days: [day] });
    } else if (!existing.days.includes(day)) {
      existing.days.push(day);
    }
  }

  const yearIssues: ServerSheetYearIssue[] = [];
  const pushYearIssue = (
    year: number,
    reason: ServerSheetYearIssueReason,
    monthKey: string,
    detectedYear?: number | null
  ) => {
    const existing = yearIssues.find((it) => it.year === year && it.reason === reason);
    if (existing) {
      if (!existing.monthKeys.includes(monthKey)) {
        existing.monthKeys.push(monthKey);
        existing.message = buildServerYearIssueMessage(existing);
      }
      if (detectedYear && !existing.detectedYear) {
        existing.detectedYear = detectedYear;
        existing.message = buildServerYearIssueMessage(existing);
      }
      return;
    }
    const created: ServerSheetYearIssue = {
      year,
      reason,
      detectedYear: detectedYear ?? null,
      monthKeys: [monthKey],
      message: "",
    };
    created.message = buildServerYearIssueMessage(created);
    yearIssues.push(created);
  };

  const slices = Array.from(sliceMap.values());
  const actorLabel =
    options?.actorLabel || "Hệ thống Tự động Đồng bộ (Trước khi gửi báo cáo)";
  const displayTime = vnNow.dateTimeLog;
  const startDateIso = targetISOs[0];
  const endDateIso = targetISOs[2];
  const dateRangeLabel = `${formatDateISOToVN(startDateIso)} – ${formatDateISOToVN(endDateIso)}`;

  const hasAnySheet = slices.some((s) =>
    Boolean(resolveSpreadsheetId(resolveSheetUrlForYear(settings, s.year)))
  );
  if (!hasAnySheet) {
    for (const s of slices) {
      pushYearIssue(s.year, "missing_year_link", s.monthKey);
    }
    const missingSummary = yearIssues.map((it) => it.message).join(" ");
    await appendSyncHistoryEntryToDb({
      id: `SRV-SYNC-NOLINK-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
      timestamp: new Date().toISOString(),
      displayTime,
      trigger: "startup_3d_auto",
      dateRangeLabel,
      startDate: startDateIso,
      endDate: endDateIso,
      status: "error",
      checkedCellsCount: 0,
      autoWrittenCount: 0,
      discrepancyCount: 0,
      updatedFromSheetCount: 0,
      savedToDatabase: false,
      databaseNote: `Thiếu liên kết Google Sheet cho năm ${yearIssues.map((i) => i.year).join(", ")}`,
      performedBy: actorLabel,
      summary: missingSummary,
      autoWrittenSamples: [],
      discrepancies: [],
    }).catch(() => {});

    return {
      ran: true,
      sheetConfigured: false,
      sheetReachable: false,
      autoWrittenCount: 0,
      updatedFromSheetCount: 0,
      syncedMonthsCount: 0,
      yearIssues,
    };
  }

  let checkedCellsCount = 0;
  let autoWrittenCount = 0;
  let updatedFromSheetCount = 0;
  let syncedMonthsCount = 0;
  const autoWrittenSamples: SyncHistoryAutoWrittenItem[] = [];
  const overwrittenDiscrepancies: SyncHistoryDiscrepancyItem[] = [];
  const unreachableTabs: string[] = [];

  try {
    const slicesByYear = new Map<number, typeof slices>();
    for (const s of slices) {
      const arr = slicesByYear.get(s.year) || [];
      arr.push(s);
      slicesByYear.set(s.year, arr);
    }

    for (const [year, yearSlices] of slicesByYear.entries()) {
      try {
        const sheetUrl = resolveSheetUrlForYear(settings, year);
        const sheetId = resolveSpreadsheetId(sheetUrl);
        if (!sheetId) {
          yearSlices.forEach((s) => {
            unreachableTabs.push(`${s.monthKey}/${year} (chưa có link năm ${year})`);
            pushYearIssue(year, "missing_year_link", s.monthKey);
          });
          continue;
        }

        for (const slice of yearSlices) {
          try {
            const fetchRes = await withTimeout(
              fetchReportSheetTabAuthoritative(sheetUrl, slice.monthKey, year),
              20000,
              `Google Sheet ${slice.monthKey}/${year}`
            );

            if (!fetchRes.items || fetchRes.items.length === 0) {
              const reason: ServerSheetYearIssueReason =
                fetchRes.reason === "year_mismatch"
                  ? "year_mismatch"
                  : fetchRes.reason === "tab_not_found"
                    ? "tab_not_found"
                    : fetchRes.reason === "invalid_url"
                      ? "missing_year_link"
                      : "unreachable";
              pushYearIssue(year, reason, slice.monthKey, fetchRes.detectedYear);
              unreachableTabs.push(
                reason === "year_mismatch" && fetchRes.detectedYear
                  ? `${slice.monthKey}/${year} (link đang là Năm ${fetchRes.detectedYear})`
                  : `${slice.monthKey}/${year}`
              );
              continue;
            }

            const sheetItems = fetchRes.items;
            syncedMonthsCount += 1;
            const dbRaw = await loadReportArchiveMonthForServer(year, slice.monthNum);
            const existingItems = dbRaw as unknown as ArchivedCaseReportItem[];

            const diffRes = overwriteArchiveDaysFromSheet({
              year,
              monthNum: slice.monthNum,
              monthKey: slice.monthKey,
              existingItems,
              sheetItems,
              targetDays: slice.days,
              actorLabel,
              resolvedAtDisplay: displayTime,
            });

            checkedCellsCount += diffRes.checkedCellsCount;
            autoWrittenCount += diffRes.autoWrittenCount;
            updatedFromSheetCount += diffRes.updatedFromSheetCount;
            autoWrittenSamples.push(...diffRes.autoWrittenSamples);
            overwrittenDiscrepancies.push(...diffRes.overwrittenDiscrepancies);

            const changedInMonth =
              diffRes.autoWrittenCount > 0 ||
              diffRes.updatedFromSheetCount > 0 ||
              existingItems.length === 0;
            if (changedInMonth) {
              await upsertReportArchiveMonthFromServer(
                year,
                slice.monthNum,
                slice.monthKey,
                diffRes.merged
              );
            }
          } catch (sliceErr: any) {
            console.warn(
              `[ScheduledAlerts] Slice sync error ${slice.monthKey}/${year}:`,
              sliceErr?.message || sliceErr
            );
            pushYearIssue(year, "unreachable", slice.monthKey);
            unreachableTabs.push(`${slice.monthKey}/${year}`);
          }
        }
      } catch (yearErr: any) {
        console.warn(`[ScheduledAlerts] Year sync error ${year}:`, yearErr?.message || yearErr);
        yearSlices.forEach((s) => {
          pushYearIssue(year, "unreachable", s.monthKey);
          unreachableTabs.push(`${s.monthKey}/${year}`);
        });
      }
    }

    const totalChanges = autoWrittenCount + updatedFromSheetCount;
    const hasCriticalYearIssue = yearIssues.some(
      (i) => i.reason === "missing_year_link" || i.reason === "year_mismatch"
    );
    const hasAnyIssue = yearIssues.length > 0;
    const shouldLog =
      Boolean(options?.recordHistoryAlways) ||
      totalChanges > 0 ||
      syncedMonthsCount === 0 ||
      hasAnyIssue;

    if (shouldLog) {
      const status: SyncHistoryEntry["status"] =
        syncedMonthsCount === 0 || hasAnyIssue
          ? "error"
          : totalChanges > 0
            ? "success"
            : "no_change";

      let summary = "";
      if (hasCriticalYearIssue) {
        const issueMsg = yearIssues.map((it) => it.message).join(" ");
        summary =
          syncedMonthsCount > 0 && totalChanges > 0
            ? `${issueMsg} (Các ngày còn lại đã cập nhật: ghi đè ${updatedFromSheetCount} mục, ghi mới ${autoWrittenCount} ô.)`
            : issueMsg;
      } else if (syncedMonthsCount === 0) {
        summary = `Cập nhật trước khi gửi báo cáo (${dateRangeLabel}): không đọc được tab Google Sheet (${unreachableTabs.join(", ")}).`;
      } else if (hasAnyIssue) {
        summary = `Cập nhật trước khi gửi báo cáo (${dateRangeLabel}) chưa hoàn tất: ${yearIssues.map((it) => it.message).join(" ")}`;
      } else if (updatedFromSheetCount > 0 && autoWrittenCount > 0) {
        summary = `Cập nhật 3 ngày gần nhất trước khi gửi báo cáo (${dateRangeLabel}): đã ghi đè ${updatedFromSheetCount} dịch vụ khác biệt (kèm dữ liệu gốc & thay thế) và ghi mới ${autoWrittenCount} ô để khớp 100% Google Sheet.`;
      } else if (updatedFromSheetCount > 0) {
        summary = `Cập nhật 3 ngày gần nhất trước khi gửi báo cáo (${dateRangeLabel}): đã ghi đè ${updatedFromSheetCount} dịch vụ khác biệt theo Google Sheet (đã lưu chi tiết dữ liệu gốc & thay thế).`;
      } else if (autoWrittenCount > 0) {
        summary = `Cập nhật 3 ngày gần nhất trước khi gửi báo cáo (${dateRangeLabel}): đã tự động ghi mới ${autoWrittenCount} ô từ Google Sheet vào PostgreSQL.`;
      } else {
        summary = `Cập nhật trước khi gửi báo cáo (${dateRangeLabel}): đã đối chiếu ${checkedCellsCount} ô, số liệu hoàn toàn khớp Google Sheet.`;
      }

      const historyEntry: SyncHistoryEntry = {
        id: `SRV-SYNC-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
        timestamp: new Date().toISOString(),
        displayTime,
        trigger: "startup_3d_auto",
        dateRangeLabel,
        startDate: startDateIso,
        endDate: endDateIso,
        status,
        checkedCellsCount,
        autoWrittenCount,
        discrepancyCount: overwrittenDiscrepancies.length,
        updatedFromSheetCount,
        savedToDatabase: !hasCriticalYearIssue && syncedMonthsCount > 0,
        databaseNote: hasCriticalYearIssue
          ? `Lỗi liên kết Google Sheet năm ${yearIssues.map((i) => i.year).join(", ")}`
          : "Đã cập nhật & lưu cố định trên PostgreSQL trước khi gửi báo cáo",
        performedBy: actorLabel,
        summary,
        autoWrittenSamples: autoWrittenSamples.slice(0, 80),
        discrepancies: overwrittenDiscrepancies.slice(0, 250),
      };

      await appendSyncHistoryEntryToDb(historyEntry);
    }

    return {
      ran: true,
      sheetConfigured: true,
      sheetReachable: syncedMonthsCount > 0 && !hasCriticalYearIssue,
      autoWrittenCount,
      updatedFromSheetCount,
      syncedMonthsCount,
      yearIssues,
    };
  } catch (err: any) {
    console.warn("[ScheduledAlerts] Pre-send 3-day sync warning:", err?.message || err);
    return {
      ran: true,
      sheetConfigured: true,
      sheetReachable: syncedMonthsCount > 0,
      autoWrittenCount,
      updatedFromSheetCount,
      syncedMonthsCount,
      yearIssues,
    };
  }
}

async function loadArchiveMonthWithSheetSync(
  year: number,
  monthNum: number,
  settings: Partial<AppSettings>,
  allowPersist: boolean,
  focusDay?: number
): Promise<{
  items: ArchivedCaseReportItem[];
  sourceLabel: string;
  dbReachable: boolean;
  sheetConfigured: boolean;
  sheetIssue?: ServerSheetYearIssue;
}> {
  const monthKey = `Tháng ${monthNum}`;
  const dbStatus = await loadReportArchiveMonthStatusForServer(year, monthNum);
  const dbItems = dbStatus.items as unknown as ArchivedCaseReportItem[];

  const sheetUrl = resolveSheetUrlForYear(settings, year);
  const sheetId = resolveSpreadsheetId(sheetUrl);

  if (!sheetId) {
    const missingIssue: ServerSheetYearIssue = {
      year,
      reason: "missing_year_link",
      detectedYear: null,
      monthKeys: [monthKey],
      message: buildServerYearIssueMessage({
        year,
        reason: "missing_year_link",
        monthKeys: [monthKey],
      }),
    };
    return {
      items: dbItems,
      sourceLabel:
        dbItems.length > 0
          ? `Kho báo cáo PostgreSQL (Chưa gắn link Sheet Năm ${year})`
          : `Chưa cấu hình Google Sheet Năm ${year}`,
      dbReachable: dbStatus.reachable,
      sheetConfigured: false,
      sheetIssue: missingIssue,
    };
  }

  let lastFetchIssue: ServerSheetYearIssue | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fetchRes = await withTimeout(
        fetchReportSheetTabAuthoritative(sheetUrl, monthKey, year),
        25000,
        "Google Sheet sync"
      );
      if (fetchRes.items && fetchRes.items.length > 0) {
        const sheetItems = fetchRes.items;
        const vnNow = getVNNowParts();
        const isCurrentVnMonth = year === vnNow.year && monthNum === vnNow.month;
        let hasImpossibleFutureDays = false;
        if (isCurrentVnMonth) {
          const futureDaySet = new Set<number>();
          for (const it of dbItems) {
            for (const [dStr, cell] of Object.entries(it?.dailyData || {})) {
              const d = Number(dStr);
              if (
                Number.isInteger(d) &&
                d > vnNow.day + 1 &&
                d <= 31 &&
                hasRecordedCellValueServer(cell)
              ) {
                futureDaySet.add(d);
              }
            }
          }
          hasImpossibleFutureDays = futureDaySet.size >= 3;
        }

        const targetDays =
          focusDay && !hasImpossibleFutureDays
            ? [Math.max(1, focusDay - 1), focusDay]
            : Array.from({ length: 31 }, (_, i) => i + 1);
        const res = overwriteArchiveDaysFromSheet({
          year,
          monthNum,
          monthKey,
          existingItems: dbItems,
          sheetItems,
          targetDays,
          actorLabel: "Hệ thống Báo cáo Dịch vụ (Khớp Google Sheet)",
          resolvedAtDisplay: vnNow.dateTimeLog,
        });
        const changed = res.autoWrittenCount > 0 || res.updatedFromSheetCount > 0 || dbItems.length === 0;
        if (allowPersist && changed) {
          await upsertReportArchiveMonthFromServer(year, monthNum, monthKey, res.merged);
        }
        return {
          items: res.merged,
          sourceLabel:
            res.updatedFromSheetCount > 0 || res.autoWrittenCount > 0
              ? "Google Sheet (đã cập nhật mới & khớp 100%) + PostgreSQL"
              : "Google Sheet + Kho báo cáo PostgreSQL",
          dbReachable: dbStatus.reachable,
          sheetConfigured: true,
        };
      }

      if (fetchRes.reason) {
        const reason: ServerSheetYearIssueReason =
          fetchRes.reason === "year_mismatch"
            ? "year_mismatch"
            : fetchRes.reason === "tab_not_found"
              ? "tab_not_found"
              : fetchRes.reason === "invalid_url"
                ? "missing_year_link"
                : "unreachable";
        lastFetchIssue = {
          year,
          reason,
          detectedYear: fetchRes.detectedYear ?? null,
          monthKeys: [monthKey],
          message: buildServerYearIssueMessage({
            year,
            reason,
            detectedYear: fetchRes.detectedYear,
            monthKeys: [monthKey],
          }),
        };
        // Không cần retry nếu link đang trỏ sai năm hoặc không hợp lệ
        if (reason === "year_mismatch" || reason === "missing_year_link") {
          break;
        }
      }
    } catch (err: any) {
      console.warn(`[ScheduledAlerts] Google Sheet fetch warning (attempt ${attempt + 1}/2):`, err?.message);
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  return {
    items: dbItems,
    sourceLabel:
      lastFetchIssue?.reason === "year_mismatch"
        ? `Sai năm liên kết Google Sheet (cần Năm ${year}${lastFetchIssue.detectedYear ? `, đang trỏ Năm ${lastFetchIssue.detectedYear}` : ""})`
        : dbItems.length > 0
          ? "Kho báo cáo PostgreSQL (Sheet không phản hồi)"
          : "Không truy cập được Google Sheet",
    dbReachable: dbStatus.reachable,
    sheetConfigured: true,
    sheetIssue: lastFetchIssue,
  };
}

interface DayServiceSummary {
  key: string;
  name: string;
  category: string;
  bh: number;
  nd: number;
  total: number;
  isLt: boolean;
}

interface DayCategorySummary {
  category: string;
  bh: number;
  nd: number;
  total: number;
}

function summarizeMonthDay(items: ArchivedCaseReportItem[], dayNum: number) {
  let totalBh = 0;
  let totalNd = 0;
  let ltCount = 0;
  const byCategory = new Map<string, DayCategorySummary>();
  const serviceTotals: DayServiceSummary[] = [];
  const serviceByKey = new Map<string, DayServiceSummary>();

  const dedupedItems = deduplicateArchiveItemsServer(items);
  for (const item of dedupedItems) {
    if (!item || !item.name || !isValidServiceName(item.name)) continue;
    const cat = item.category || "Khác";
    const key = normalizeSvcKeyServer(cat, item.name);
    if (serviceByKey.has(key)) continue;

    const cell = item?.dailyData?.[dayNum];
    const isLt = Boolean(
      cell &&
        (String(cell.bh).toUpperCase() === "LT" || String(cell.nd).toUpperCase() === "LT")
    );
    if (isLt) ltCount += 1;

    const bh = cell ? toIntSafe(cell.bh) : 0;
    const nd = cell ? toIntSafe(cell.nd) : 0;
    const rowTotal = bh + nd;

    totalBh += bh;
    totalNd += nd;

    const prevCat = byCategory.get(cat) || { category: cat, bh: 0, nd: 0, total: 0 };
    prevCat.bh += bh;
    prevCat.nd += nd;
    prevCat.total += rowTotal;
    byCategory.set(cat, prevCat);

    const entry: DayServiceSummary = {
      key,
      name: item.name.trim(),
      category: cat,
      bh,
      nd,
      total: rowTotal,
      isLt,
    };
    serviceByKey.set(key, entry);
    serviceTotals.push(entry);
  }

  const totalCases = totalBh + totalNd;
  const categories = Array.from(byCategory.values()).sort((a, b) => b.total - a.total);

  return {
    totalBh,
    totalNd,
    totalCases,
    ltCount,
    categories,
    byCategoryMap: byCategory,
    allServices: serviceTotals,
    serviceByKey,
  };
}

function formatComparisonDelta(current: number, prev: number, hasPrevBaseline: boolean): string {
  if (!hasPrevBaseline) {
    return "chưa có số liệu hôm trước";
  }
  const diff = current - prev;
  if (prev === 0 && current === 0) {
    return "➡️ 0% (0 ca)";
  }
  if (prev === 0 && current > 0) {
    return `📈 Mới phát sinh (+${current.toLocaleString("vi-VN")} ca; hôm trước 0)`;
  }
  const pct = (diff / prev) * 100;
  const pctFormatted = `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
  const diffFormatted = `${diff > 0 ? "+" : ""}${diff.toLocaleString("vi-VN")} ca`;
  const icon = diff > 0 ? "📈" : diff < 0 ? "📉" : "➡️";
  if (diff === 0) {
    return `➡️ 0.0% (bằng hôm trước: ${prev.toLocaleString("vi-VN")})`;
  }
  return `${icon} ${pctFormatted} (${diffFormatted}; hôm trước ${prev.toLocaleString("vi-VN")})`;
}

function computeMonthAverageToDay(items: ArchivedCaseReportItem[], maxDay: number): {
  activeDays: number;
  monthTotal: number;
  avgPerDay: number;
} {
  let monthTotal = 0;
  const activeDaySet = new Set<number>();
  for (const item of deduplicateArchiveItemsServer(items)) {
    for (const [dStr, cell] of Object.entries(item.dailyData || {})) {
      const d = parseInt(dStr, 10);
      if (!Number.isInteger(d) || d < 1 || d > maxDay) continue;
      const tot = toIntSafe(cell?.bh) + toIntSafe(cell?.nd);
      if (tot > 0) {
        monthTotal += tot;
        activeDaySet.add(d);
      }
    }
  }
  const activeDays = activeDaySet.size;
  return {
    activeDays,
    monthTotal,
    avgPerDay: activeDays > 0 ? Math.round(monthTotal / activeDays) : 0,
  };
}

interface MergedServiceComparisonRow {
  key: string;
  name: string;
  category: string;
  curBh: number;
  curNd: number;
  curTotal: number;
  prevTotal: number;
  isLt: boolean;
}

interface ComputedServiceReportBundle {
  preview: ScheduledAlertPreviewResult;
  targetISO: string;
  prevISO: string;
  dateVN: string;
  weekday: string;
  prevDateVN: string;
  prevWeekday: string;
  year: number;
  monthNum: number;
  sourceLabel: string;
  syncOriginLabel: string;
  summary: ReturnType<typeof summarizeMonthDay>;
  prevSummary: ReturnType<typeof summarizeMonthDay>;
  mtdStats: ReturnType<typeof computeMonthAverageToDay>;
  categoryNames: string[];
  activeCategories: string[];
  allMergedServices: MergedServiceComparisonRow[];
  activeServicesCount: number;
  hasPrevBaseline: boolean;
  bhPct: number;
  ndPct: number;
}

function formatCategoryHeader(catName: string): { icon: string; title: string } {
  const norm = String(catName || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
  if (norm.includes("noi soi")) return { icon: "👁️", title: "NỘI SOI" };
  if (norm.includes("x quang") || norm.includes("x-quang")) return { icon: "🩻", title: "X-QUANG & CLVT" };
  if (norm.includes("dien tim") || norm.includes("lhn")) return { icon: "📈", title: "ĐIỆN TIM & LHN" };
  if (norm.includes("xet nghiem")) return { icon: "🧪", title: "XÉT NGHIỆM" };
  if (norm.includes("sieu am")) return { icon: "🩺", title: "SIÊU ÂM" };
  if (norm.includes("msct")) return { icon: "🖥️", title: "MSCT" };
  if (norm.includes("mri")) return { icon: "🧲", title: "MRI" };
  return { icon: "📌", title: catName.toUpperCase() };
}

async function computeServiceReportBundle(
  data: ResolvedHospitalDataset,
  yesterdayISO: string,
  allowPersistSync: boolean,
  generatedAtVN = "",
  scheduleTimeHHmm = "12:45",
  syncModeLabel?: string
): Promise<ComputedServiceReportBundle> {
  const m = yesterdayISO.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const yYear = m ? parseInt(m[1], 10) : new Date().getUTCFullYear();
  const yMonth = m ? parseInt(m[2], 10) : new Date().getUTCMonth() + 1;
  const yDay = m ? parseInt(m[3], 10) : new Date().getUTCDate();

  const dayBeforeISO = offsetDateISO(yesterdayISO, -1);
  const dbMatch = dayBeforeISO.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const dbYear = dbMatch ? parseInt(dbMatch[1], 10) : yYear;
  const dbMonth = dbMatch ? parseInt(dbMatch[2], 10) : yMonth;
  const dbDay = dbMatch ? parseInt(dbMatch[3], 10) : Math.max(1, yDay - 1);

  const primaryMonth = await loadArchiveMonthWithSheetSync(
    yYear,
    yMonth,
    data.settings,
    allowPersistSync,
    yDay
  );

  let prevDayMonthItems = primaryMonth.items;
  if (dbYear !== yYear || dbMonth !== yMonth) {
    const prevMonth = await loadArchiveMonthWithSheetSync(
      dbYear,
      dbMonth,
      data.settings,
      false,
      dbDay
    );
    prevDayMonthItems = prevMonth.items;
  }

  let summary = summarizeMonthDay(primaryMonth.items, yDay);
  const prevSummary = summarizeMonthDay(prevDayMonthItems, dbDay);
  const mtdStats = computeMonthAverageToDay(primaryMonth.items, yDay);
  const notes = [...data.dataSourceNotes, primaryMonth.sourceLabel];

  // Fallback to browser-synced liveContext summary only if archive + Sheet returned zero cases
  if (summary.totalCases === 0 && data.liveContext?.caseReports) {
    const liveMonth = Array.isArray(data.liveContext.caseReports.monthlyTotals)
      ? data.liveContext.caseReports.monthlyTotals.find(
          (mt: any) => mt.monthKey === `Tháng ${yMonth}`
        )
      : null;
    const matchedDaily = Array.isArray(liveMonth?.dailyTotals)
      ? liveMonth.dailyTotals.find((d: any) => Number(d.day) === yDay)
      : null;

    if (matchedDaily && Number(matchedDaily.total) > 0) {
      const catList: DayCategorySummary[] = Array.isArray(liveMonth?.byCategory)
        ? liveMonth.byCategory.map((c: any) => ({
            category: c.category,
            bh: 0,
            nd: 0,
            total: Number(c.total || 0),
          }))
        : [];
      summary = {
        totalBh: Number(matchedDaily.bh || 0),
        totalNd: Number(matchedDaily.nd || 0),
        totalCases: Number(matchedDaily.total || 0),
        ltCount: 0,
        categories: catList,
        byCategoryMap: new Map(catList.map((c) => [c.category, c])),
        allServices: [],
        serviceByKey: new Map(),
      };
      notes.push("Dữ liệu tổng hợp trực tiếp từ liveContext");
    }
  }

  const weekday = getVNWeekdayLabel(yesterdayISO);
  const dateVN = formatDateISOToVN(yesterdayISO);
  const prevDateVN = formatDateISOToVN(dayBeforeISO);
  const prevWeekday = getVNWeekdayLabel(dayBeforeISO);
  const bhPct = summary.totalCases > 0 ? Math.round((summary.totalBh / summary.totalCases) * 100) : 0;
  const ndPct = summary.totalCases > 0 ? 100 - bhPct : 0;
  const hasPrevBaseline = prevSummary.totalCases > 0 || prevSummary.ltCount > 0;

  const categoryNames = Array.from(
    new Set([
      ...summary.categories.map((c) => c.category),
      ...prevSummary.categories.map((c) => c.category),
    ])
  ).sort((a, b) => {
    const totA = summary.byCategoryMap.get(a)?.total || 0;
    const totB = summary.byCategoryMap.get(b)?.total || 0;
    return totB - totA;
  });

  const unionServiceMap = new Map<string, MergedServiceComparisonRow>();

  for (const svc of summary.allServices) {
    const prevSvc = prevSummary.serviceByKey.get(svc.key);
    unionServiceMap.set(svc.key, {
      key: svc.key,
      name: svc.name,
      category: svc.category,
      curBh: svc.bh,
      curNd: svc.nd,
      curTotal: svc.total,
      prevTotal: prevSvc?.total || 0,
      isLt: svc.isLt,
    });
  }
  for (const prevSvc of prevSummary.allServices) {
    if (!unionServiceMap.has(prevSvc.key)) {
      unionServiceMap.set(prevSvc.key, {
        key: prevSvc.key,
        name: prevSvc.name,
        category: prevSvc.category,
        curBh: 0,
        curNd: 0,
        curTotal: 0,
        prevTotal: prevSvc.total,
        isLt: false,
      });
    }
  }

  const allMergedServices = Array.from(unionServiceMap.values());
  const activeServicesCount = allMergedServices.filter(
    (s) => s.curTotal > 0 || s.prevTotal > 0 || s.isLt
  ).length;

  const syncBaseLabel = syncModeLabel || `Đồng bộ Tự động ${scheduleTimeHHmm}`;
  const syncOriginLabel = primaryMonth.sourceLabel.startsWith("Google Sheet")
    ? `Hệ thống (${syncBaseLabel} · Google Sheet)`
    : `Hệ thống (${syncBaseLabel} · ${primaryMonth.sourceLabel})`;

  const activeCategories = categoryNames.filter((catName) => {
    const curCat = summary.byCategoryMap.get(catName);
    return (curCat?.total || 0) > 0;
  });

  const lines: string[] = [];
  lines.push(`📊 **BÁO CÁO GIAO BAN SỐ LIỆU SỬ DỤNG AI**`);
  lines.push(`📅 Ngày báo cáo: **${dateVN}** (${weekday})`);
  lines.push(`👤 Đồng bộ từ: ${syncOriginLabel}`);
  lines.push(`━━━━━━━━━━━━━━━━━━━━━━`);

  if (
    primaryMonth.sheetIssue?.reason === "missing_year_link" ||
    primaryMonth.sheetIssue?.reason === "year_mismatch"
  ) {
    lines.push(
      `🚨 **CẢNH BÁO LIÊN KẾT GOOGLE SHEET NĂM ${yYear}**`
    );
    lines.push(`• ${primaryMonth.sheetIssue.message}`);
    lines.push(`━━━━━━━━━━━━━━━━━━━━━━`);
  }

  if (summary.totalCases === 0 && !hasPrevBaseline) {
    lines.push(
      `⚠️ **Chưa ghi nhận số ca nào cho ngày ${dateVN}** (Tháng ${yMonth}/${yYear}).`
    );
    lines.push(
      `• Vui lòng kiểm tra dữ liệu đã nhập lên tab **Tháng ${yMonth}/${yYear}** trên Google Sheet hoặc nhập trực tiếp trong phân hệ Báo Cáo Số Ca.`
    );
    if (mtdStats.monthTotal > 0) {
      lines.push(
        `• Lũy kế Tháng ${yMonth}/${yYear} hiện có: **${mtdStats.monthTotal.toLocaleString(
          "vi-VN"
        )} ca** (${mtdStats.activeDays} ngày có số liệu, TB **${mtdStats.avgPerDay.toLocaleString(
          "vi-VN"
        )} ca/ngày**).`
      );
    }
  } else {
    activeCategories.forEach((catName) => {
      const curCat = summary.byCategoryMap.get(catName) || {
        category: catName,
        bh: 0,
        nd: 0,
        total: 0,
      };
      const { icon, title } = formatCategoryHeader(catName);
      lines.push(`${icon} **${title} (Tổng: ${curCat.total.toLocaleString("vi-VN")} ca)**`);

      const catServices = allMergedServices.filter(
        (s) => s.category === catName && (s.curTotal > 0 || s.isLt)
      );

      catServices.forEach((svc) => {
        const bhPart = svc.curBh > 0 ? `BH: ${svc.curBh.toLocaleString("vi-VN")}` : "";
        const ndPart = svc.curNd > 0 ? `ND: ${svc.curNd.toLocaleString("vi-VN")}` : "";
        const breakdownList = [bhPart, ndPart].filter(Boolean);
        const breakdownTxt = breakdownList.length > 0 ? ` (${breakdownList.join(", ")})` : "";
        const ltSuffix = svc.isLt ? " [LT]" : "";
        lines.push(
          `• ${svc.name}${ltSuffix}: **${svc.curTotal.toLocaleString("vi-VN")} ca**${breakdownTxt}`
        );
      });
    });

    const totalPctDeltaText = formatComparisonDelta(
      summary.totalCases,
      prevSummary.totalCases,
      hasPrevBaseline
    );

    lines.push(`━━━━━━━━━━━━━━━━━━━━━━`);
    lines.push(
      `📈 **TỔNG CỘNG TOÀN KHOA: ${summary.totalCases.toLocaleString("vi-VN")} ca thực hiện**`
    );
    lines.push(`• So với ngày hôm trước (${prevDateVN}): ${totalPctDeltaText}`);
    lines.push(`• Bảo hiểm Y tế (BH): **${summary.totalBh.toLocaleString("vi-VN")} ca**`);
    lines.push(`• Ngoài định mức / Dịch vụ (ND): **${summary.totalNd.toLocaleString("vi-VN")} ca**`);
  }

  const totalDeltaShort = hasPrevBaseline
    ? (() => {
        const d = summary.totalCases - prevSummary.totalCases;
        const pct =
          prevSummary.totalCases > 0
            ? `${d >= 0 ? "+" : ""}${((d / prevSummary.totalCases) * 100).toFixed(1)}%`
            : d > 0
            ? "Mới"
            : "0%";
        return ` (${d >= 0 ? "+" : ""}${d} ca / ${pct} so với ${prevDateVN})`;
      })()
    : "";

  const inAppSummary =
    summary.totalCases > 0
      ? `Số liệu CLS ${dateVN}: ${summary.totalCases.toLocaleString(
          "vi-VN"
        )} ca${totalDeltaShort} · BHYT ${summary.totalBh.toLocaleString(
          "vi-VN"
        )} · ND ${summary.totalNd.toLocaleString("vi-VN")} · ${activeServicesCount} dịch vụ kỹ thuật có số liệu.`
      : `Báo cáo ${scheduleTimeHHmm} ngày ${dateVN}: Chưa ghi nhận phát sinh số ca trong kho lưu trữ/Google Sheet.`;

  const preview: ScheduledAlertPreviewResult = {
    ruleId: "noon_services_1245",
    ruleName: "Tổng hợp Dịch vụ Kỹ thuật Ngày Hôm Trước",
    targetDateVN: yesterdayISO,
    generatedAtVN,
    title: `Số liệu chi tiết dịch vụ kỹ thuật ngày ${dateVN}`,
    telegramMarkdown: lines.join("\n"),
    inAppSummary,
    stats: [
      {
        label: `Tổng ca (${dateVN})`,
        value: `${summary.totalCases.toLocaleString("vi-VN")} ca`,
        tone: summary.totalCases > 0 ? "good" : "warn",
      },
      {
        label: `So với ${prevDateVN}`,
        value: hasPrevBaseline
          ? (() => {
              const d = summary.totalCases - prevSummary.totalCases;
              const pct =
                prevSummary.totalCases > 0
                  ? `${d > 0 ? "+" : ""}${((d / prevSummary.totalCases) * 100).toFixed(1)}%`
                  : "+100%";
              return `${d > 0 ? "+" : ""}${d.toLocaleString("vi-VN")} (${pct})`;
            })()
          : "Chưa có nền",
        tone:
          !hasPrevBaseline
            ? "neutral"
            : summary.totalCases >= prevSummary.totalCases
            ? "good"
            : "warn",
      },
      {
        label: "BHYT / Nhân dân",
        value: `${summary.totalBh.toLocaleString("vi-VN")} / ${summary.totalNd.toLocaleString("vi-VN")}`,
        tone: "neutral",
      },
      {
        label: "Dịch vụ / TB tháng",
        value: `${activeServicesCount} KT · ${mtdStats.avgPerDay.toLocaleString("vi-VN")}/ng`,
        tone: "neutral",
      },
    ],
    dataSourceNotes: Array.from(new Set(notes)),
  };

  return {
    preview,
    targetISO: yesterdayISO,
    prevISO: dayBeforeISO,
    dateVN,
    weekday,
    prevDateVN,
    prevWeekday,
    year: yYear,
    monthNum: yMonth,
    sourceLabel: primaryMonth.sourceLabel,
    syncOriginLabel,
    summary,
    prevSummary,
    mtdStats,
    categoryNames,
    activeCategories,
    allMergedServices,
    activeServicesCount,
    hasPrevBaseline,
    bhPct,
    ndPct,
  };
}

export async function buildNoonServiceReport(
  data: ResolvedHospitalDataset,
  yesterdayISO: string,
  allowPersistSync: boolean,
  generatedAtVN = "",
  scheduleTimeHHmm = "12:45",
  syncModeLabel?: string
): Promise<ScheduledAlertPreviewResult> {
  const bundle = await computeServiceReportBundle(
    data,
    yesterdayISO,
    allowPersistSync,
    generatedAtVN,
    scheduleTimeHHmm,
    syncModeLabel
  );
  return bundle.preview;
}

interface TechnicalServicesSnapshotPayload {
  dateISO: string;
  capturedAtVN: string;
  totalCases: number;
  totalBh: number;
  totalNd: number;
  ltCount: number;
  categories: Array<{ category: string; total: number }>;
  serviceTotals: Record<string, number>;
  reservationsTotal: number;
  completedReservations: number;
  ongoingReservations: number;
  pendingReservations: number;
  canceledReservations: number;
  completedReservationIds: string[];
  brokenEquipmentCodes: string[];
  openRepairCount: number;
  technicalTasksOpen: number;
}

function isTechnicalTaskType(taskType?: string): boolean {
  return (
    taskType === "Bảo trì thiết bị" ||
    taskType === "Kiểm chuẩn ISO" ||
    taskType === "Xét nghiệm khẩn" ||
    taskType === "Chẩn đoán hình ảnh"
  );
}

export async function buildTechnicalServicesReport(params: {
  data: ResolvedHospitalDataset;
  targetDateISO: string;
  mode: "report_1_1130" | "report_2_1302";
  allowPersistSync: boolean;
  saveSnapshot?: boolean;
  generatedAtVN?: string;
  scheduleTimeHHmm?: string;
  rule?: ScheduledAlertRuleConfig;
}): Promise<ScheduledAlertPreviewResult> {
  const { data, targetDateISO, mode, allowPersistSync, saveSnapshot, generatedAtVN = "", rule } = params;
  const filters: ScheduledAlertContentFilters = rule?.contentFilters || {
    includeServices: true,
    includeEquipment: true,
    includeOperationalAlerts: true,
  };
  const scheduleTime = params.scheduleTimeHHmm || (mode === "report_1_1130" ? "11:30" : "13:02");
  const ruleId: ScheduledAlertRuleId = mode === "report_1_1130" ? "noon_services_1245" : "noon_services_1302";
  const vnNow = getVNNowParts();
  const dateVN = formatDateISOToVN(targetDateISO);
  const weekday = getVNWeekdayLabel(targetDateISO);

  const bundle = await computeServiceReportBundle(
    data,
    targetDateISO,
    allowPersistSync,
    generatedAtVN,
    scheduleTime,
    mode === "report_1_1130" ? `Đợt 1 (${scheduleTime})` : `Đợt 2 (${scheduleTime})`
  );

  const dayReservations: Array<RoomReservation & { roomDept?: string }> = [];
  for (const r of data.rooms) {
    if (!Array.isArray(r.reservations)) continue;
    for (const res of r.reservations) {
      if (String(res?.date || "").trim().slice(0, 10) === targetDateISO) {
        dayReservations.push({
          ...res,
          roomName: res.roomName || r.name || r.code || "Phòng kỹ thuật",
          roomDept: r.departmentSection
        });
      }
    }
  }

  const completedRes = dayReservations.filter((r) => r.status === "Hoàn thành");
  const ongoingRes = dayReservations.filter((r) => r.status === "Đang sử dụng");
  const pendingRes = dayReservations.filter((r) => r.status === "Đã xác nhận");
  const canceledRes = dayReservations.filter((r) => r.status === "Hủy");
  const overdueRes = pendingRes.filter(
    (r) => targetDateISO === vnNow.dateISO && r.endTime && r.endTime < vnNow.timeHHmm
  );

  const techTasks = data.tasks.filter(
    (t) =>
      t &&
      t.status !== "Hủy" &&
      (isTechnicalTaskType(t.taskType) || String(t.dueDate || "").trim().slice(0, 10) === targetDateISO)
  );
  const techTasksOpen = techTasks.filter((t) => t.status !== "Đã hoàn thành");
  const techTasksDoneToday = techTasks.filter((t) => t.status === "Đã hoàn thành");

  const eqScan = scanEquipmentAlertsForDate(data.equipment, targetDateISO, 7);
  const snapshotKey = `${targetDateISO}:1130`;
  const serviceTotalsMap: Record<string, number> = {};
  bundle.summary.allServices.forEach((s) => {
    if (s.total > 0) serviceTotalsMap[s.name] = s.total;
  });

  const currentSnapshot: TechnicalServicesSnapshotPayload = {
    dateISO: targetDateISO,
    capturedAtVN: generatedAtVN || vnNow.dateTimeVN,
    totalCases: bundle.summary.totalCases,
    totalBh: bundle.summary.totalBh,
    totalNd: bundle.summary.totalNd,
    ltCount: bundle.summary.ltCount,
    categories: bundle.summary.categories.filter((c) => c.total > 0).map((c) => ({ category: c.category, total: c.total })),
    serviceTotals: serviceTotalsMap,
    reservationsTotal: dayReservations.length,
    completedReservations: completedRes.length,
    ongoingReservations: ongoingRes.length,
    pendingReservations: pendingRes.length,
    canceledReservations: canceledRes.length,
    completedReservationIds: completedRes.map((r) => r.id),
    brokenEquipmentCodes: eqScan.brokenOrLocked.map((e) => e.code || e.id),
    openRepairCount: eqScan.openRepairs.length,
    technicalTasksOpen: techTasksOpen.length,
  };

  if (mode === "report_1_1130") {
    if (saveSnapshot) {
      await saveServiceSnapshotToDb({
        snapshotKey,
        dateISO: targetDateISO,
        capturedAtVN: currentSnapshot.capturedAtVN,
        payload: currentSnapshot,
      });
    }

    const lines: string[] = [];
    lines.push(`📊 **BÁO CÁO DỊCH VỤ KỸ THUẬT ĐỢT 1 (${scheduleTime})**`);
    lines.push(`📅 **${weekday}, ${dateVN}** · ⏰ Xuất lúc: **${generatedAtVN || vnNow.dateTimeVN}**`);
    lines.push(`🔗 Nguồn: ${bundle.syncOriginLabel}`);
    lines.push(`━━━━━━━━━━━━━━━━━━━━━━`);

    if (filters.includeServices !== false) {
      lines.push(
        `🩺 **1. TỔNG HỢP SỐ CA KỸ THUẬT HÔM NAY: ${bundle.summary.totalCases.toLocaleString("vi-VN")} ca**`
      );
      if (bundle.summary.totalCases > 0) {
        lines.push(
          `• Cơ cấu: BHYT **${bundle.summary.totalBh.toLocaleString("vi-VN")} ca** (${bundle.bhPct}%) · Ngoài định mức / DV **${bundle.summary.totalNd.toLocaleString("vi-VN")} ca** (${bundle.ndPct}%)${bundle.summary.ltCount > 0 ? ` · Ghi nhận **${bundle.summary.ltCount} mục [LT]**` : ""}`
        );
        bundle.activeCategories.forEach((catName) => {
          const cat = bundle.summary.byCategoryMap.get(catName);
          if (!cat || cat.total <= 0) return;
          const { icon, title } = formatCategoryHeader(catName);
          lines.push(`• ${icon} **${title}: ${cat.total.toLocaleString("vi-VN")} ca** (BH: ${cat.bh}, ND: ${cat.nd})`);
        });
      } else {
        lines.push(`• Hiện chưa phát sinh số liệu nhập mới trong tab ngày ${dateVN} (sẽ tự đối chiếu lại lúc 13:02).`);
      }

      if (dayReservations.length > 0) {
        lines.push(
          `• 🏥 **Điều phối phòng & ca kỹ thuật đặt lịch (${dayReservations.length} ca):** Hoàn thành **${completedRes.length}** · Đang thực hiện **${ongoingRes.length}** · Chờ xử lý **${pendingRes.length}**${overdueRes.length > 0 ? ` (quá giờ ${overdueRes.length})` : ""}${canceledRes.length > 0 ? ` · Hủy **${canceledRes.length}**` : ""}`
        );
      }
      lines.push(
        `• 📋 **Công việc kỹ thuật / ISO:** Đang mở **${techTasksOpen.length}** · Đã xong **${techTasksDoneToday.length}**`
      );
      lines.push("");
    }

    if (filters.includeEquipment !== false || filters.includeOperationalAlerts !== false) {
      if (eqScan.brokenOrLocked.length > 0 || eqScan.openRepairs.length > 0) {
        lines.push(`🛠️ **2. SỰ CỐ KỸ THUẬT & THIẾT BỊ TRONG CA**`);
        eqScan.brokenOrLocked.slice(0, 5).forEach((eq) => {
          lines.push(`• ⚠️ **${eq.name}** (${eq.code} · ${eq.room}) — ${eq.isLockedOut ? "Đang khóa an toàn" : eq.status}`);
        });
        eqScan.openRepairs.slice(0, 4).forEach((rep) => {
          lines.push(`• 🔧 Phiếu sửa chữa **${rep.equipmentName}**: ${rep.issue} [${rep.status}]`);
        });
      } else {
        lines.push(`🛠️ **2. THIẾT BỊ & SỰ CỐ:** Toàn bộ máy móc chuyên môn hoạt động ổn định.`);
      }
    }

    const inAppSummary = `Báo cáo 11:30 (${dateVN}): ${bundle.summary.totalCases} ca KT (BH ${bundle.summary.totalBh}, ND ${bundle.summary.totalNd}); Đặt phòng: ${completedRes.length} xong / ${ongoingRes.length} đang làm / ${pendingRes.length} chờ; ${eqScan.brokenOrLocked.length} máy cảnh báo.`;

    return {
      ruleId,
      ruleName: rule?.name || "Báo cáo Dịch vụ Kỹ thuật Đợt 1 (11:30)",
      targetDateVN: targetDateISO,
      generatedAtVN,
      title: `Dịch vụ kỹ thuật Đợt 1 (${scheduleTime} · ${dateVN})`,
      telegramMarkdown: lines.join("\n").trim(),
      inAppSummary,
      stats: [
        {
          label: `Tổng ca (${formatShortDM(targetDateISO)})`,
          value: `${bundle.summary.totalCases.toLocaleString("vi-VN")} ca`,
          tone: bundle.summary.totalCases > 0 ? "good" : "neutral",
        },
        {
          label: "BHYT / Dịch vụ",
          value: `${bundle.summary.totalBh} / ${bundle.summary.totalNd}`,
          tone: "neutral",
        },
        {
          label: "Phòng kỹ thuật",
          value: `${completedRes.length} xong · ${ongoingRes.length} chạy · ${pendingRes.length} chờ`,
          tone: overdueRes.length > 0 ? "warn" : "good",
        },
        {
          label: "Sự cố thiết bị",
          value: `${eqScan.brokenOrLocked.length} máy · ${eqScan.openRepairs.length} phiếu`,
          tone: eqScan.brokenOrLocked.length > 0 ? "danger" : "good",
        },
      ],
      dataSourceNotes: bundle.preview.dataSourceNotes,
    };
  }

  // MODE: report_2_1302 — Compare against 11:30 baseline snapshot
  const savedSnap = await loadServiceSnapshotFromDb(snapshotKey);
  const prevSnap = (savedSnap?.payload || null) as TechnicalServicesSnapshotPayload | null;

  const deltaCases = prevSnap ? currentSnapshot.totalCases - prevSnap.totalCases : 0;
  const deltaBh = prevSnap ? currentSnapshot.totalBh - prevSnap.totalBh : 0;
  const deltaNd = prevSnap ? currentSnapshot.totalNd - prevSnap.totalNd : 0;
  const prevDoneIds = new Set(prevSnap?.completedReservationIds || []);
  const newlyCompletedRes = completedRes.filter((r) => !prevDoneIds.has(r.id));
  const prevBrokenSet = new Set(prevSnap?.brokenEquipmentCodes || []);
  const newBrokenCodes = currentSnapshot.brokenEquipmentCodes.filter((c) => !prevBrokenSet.has(c));
  const resolvedBrokenCodes = (prevSnap?.brokenEquipmentCodes || []).filter(
    (c) => !currentSnapshot.brokenEquipmentCodes.includes(c)
  );
  const deltaRepairs = prevSnap ? currentSnapshot.openRepairCount - prevSnap.openRepairCount : 0;

  const changedServices: Array<{ name: string; diff: number; cur: number }> = [];
  if (prevSnap) {
    for (const [svcName, curVal] of Object.entries(serviceTotalsMap)) {
      const prevVal = prevSnap.serviceTotals?.[svcName] || 0;
      if (curVal !== prevVal) {
        changedServices.push({ name: svcName, diff: curVal - prevVal, cur: curVal });
      }
    }
    changedServices.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
  }

  const noSignificantChange = Boolean(
    prevSnap &&
      deltaCases === 0 &&
      newlyCompletedRes.length === 0 &&
      overdueRes.length === 0 &&
      newBrokenCodes.length === 0 &&
      resolvedBrokenCodes.length === 0 &&
      deltaRepairs === 0
  );

  const lines: string[] = [];
  lines.push(`🔄 **BÁO CÁO DỊCH VỤ KỸ THUẬT ĐỢT 2 (${scheduleTime})**`);
  lines.push(`📅 **${weekday}, ${dateVN}** · ⏰ Xuất lúc: **${generatedAtVN || vnNow.dateTimeVN}**`);
  lines.push(
    prevSnap
      ? `📌 Đối chiếu mốc 11:30 (${prevSnap.capturedAtVN})`
      : `📌 Chưa có mốc lưu 11:30 hôm nay — hiển thị số liệu trực tiếp lúc ${scheduleTime}`
  );
  lines.push(`━━━━━━━━━━━━━━━━━━━━━━`);

  if (noSignificantChange && prevSnap) {
    lines.push(
      `✅ **Cập nhật ngắn gọn:** Không có biến động đáng kể về số ca và trạng thái dịch vụ kỹ thuật so với bản tin **11:30** (**${currentSnapshot.totalCases} ca**, ${completedRes.length} ca đặt phòng hoàn thành, ${pendingRes.length} ca chờ, ${eqScan.brokenOrLocked.length} máy cảnh báo).`
    );
  } else {
    if (filters.includeServices !== false) {
      const deltaBadge = prevSnap
        ? ` (${deltaCases >= 0 ? "+" : ""}${deltaCases.toLocaleString("vi-VN")} ca so với 11:30)`
        : "";
      lines.push(
        `🩺 **1. BIẾN ĐỘNG SỐ CA KỸ THUẬT: ${currentSnapshot.totalCases.toLocaleString("vi-VN")} ca${deltaBadge}**`
      );
      lines.push(
        `• BHYT: **${currentSnapshot.totalBh}** (${deltaBh >= 0 ? "+" : ""}${deltaBh}) · Dịch vụ/ND: **${currentSnapshot.totalNd}** (${deltaNd >= 0 ? "+" : ""}${deltaNd})`
      );
      if (changedServices.length > 0) {
        lines.push(`• **Dịch vụ tăng/giảm so với 11:30:**`);
        changedServices.slice(0, 8).forEach((cs) => {
          lines.push(`  - ${cs.name}: **${cs.cur} ca** (${cs.diff >= 0 ? "+" : ""}${cs.diff})`);
        });
      }
      if (dayReservations.length > 0) {
        lines.push(
          `• 🏥 **Tiến độ đặt phòng KT:** Mới hoàn thành thêm **${newlyCompletedRes.length}** (Tổng xong **${completedRes.length}**) · Đang làm **${ongoingRes.length}** · Chờ xử lý **${pendingRes.length}**${overdueRes.length > 0 ? ` · 🔴 Quá giờ **${overdueRes.length}**` : ""}`
        );
        if (overdueRes.length > 0) {
          overdueRes.slice(0, 4).forEach((ov) => {
            const ovPurpose = ov.purpose || (ov as any).serviceName || "Đặt lịch kỹ thuật";
            lines.push(`  - ⏰ Quá giờ: **${ov.roomName || "Phòng KT"}** — ${ovPurpose} (${ov.startTime}–${ov.endTime})`);
          });
        }
      }
      lines.push("");
    }

    if (filters.includeEquipment !== false || filters.includeOperationalAlerts !== false) {
      lines.push(`🛠️ **2. SỰ CỐ & CÔNG VIỆC KỸ THUẬT CẬP NHẬT**`);
      if (newBrokenCodes.length > 0) {
        lines.push(`• 🔴 **Phát sinh sự cố mới từ sau 11:30:** ${newBrokenCodes.join(", ")}`);
      }
      if (resolvedBrokenCodes.length > 0) {
        lines.push(`• ✅ **Đã khắc phục từ sau 11:30:** ${resolvedBrokenCodes.join(", ")}`);
      }
      if (eqScan.brokenOrLocked.length > 0) {
        lines.push(`• ⚠️ Máy đang cảnh báo (${eqScan.brokenOrLocked.length}): ${eqScan.brokenOrLocked.slice(0, 4).map((e) => `${e.name} (${e.status})`).join(", ")}`);
      } else {
        lines.push(`• ✅ Thiết bị vận hành ổn định (${eqScan.openRepairs.length} phiếu sửa đang mở).`);
      }
      lines.push(`• 📋 Công việc kỹ thuật đang mở: **${techTasksOpen.length}** đầu việc`);
    }
  }

  const inAppSummary = noSignificantChange
    ? `Báo cáo 13:02 (${dateVN}): Không phát sinh biến động đáng kể so với mốc 11:30 (${currentSnapshot.totalCases} ca).`
    : `Báo cáo 13:02 (${dateVN}): ${currentSnapshot.totalCases} ca (${deltaCases >= 0 ? "+" : ""}${deltaCases} so với 11:30); Hoàn thành mới ${newlyCompletedRes.length}; Quá giờ ${overdueRes.length}; Máy sự cố ${eqScan.brokenOrLocked.length}.`;

  return {
    ruleId,
    ruleName: rule?.name || "Báo cáo Dịch vụ Kỹ thuật Đợt 2 (13:02)",
    targetDateVN: targetDateISO,
    generatedAtVN,
    title: `Dịch vụ kỹ thuật Đợt 2 (${scheduleTime} · ${dateVN})`,
    telegramMarkdown: lines.join("\n").trim(),
    inAppSummary,
    stats: [
      {
        label: "Tổng ca / Biến động",
        value: prevSnap ? `${currentSnapshot.totalCases} ca (${deltaCases >= 0 ? "+" : ""}${deltaCases})` : `${currentSnapshot.totalCases} ca`,
        tone: deltaCases > 0 ? "good" : "neutral",
      },
      {
        label: "Mới xong sau 11:30",
        value: `${newlyCompletedRes.length} đặt phòng`,
        tone: newlyCompletedRes.length > 0 ? "good" : "neutral",
      },
      {
        label: "Đang xử lý / Quá giờ",
        value: `${ongoingRes.length + pendingRes.length} chờ · ${overdueRes.length} trễ`,
        tone: overdueRes.length > 0 ? "danger" : "neutral",
      },
      {
        label: "Sự cố KT",
        value: `${eqScan.brokenOrLocked.length} máy (${newBrokenCodes.length} mới)`,
        tone: newBrokenCodes.length > 0 ? "danger" : eqScan.brokenOrLocked.length > 0 ? "warn" : "good",
      },
    ],
    dataSourceNotes: Array.from(
      new Set([...bundle.preview.dataSourceNotes, prevSnap ? "Đối chiếu mốc 11:30" : "Số liệu trực tiếp 13:02"])
    ),
  };
}

// ==========================================
// 3. EVENING 17:00 NEXT-DAY PREP BRIEFING BUILDER
// ==========================================
export function buildEveningPrepBriefing(
  data: ResolvedHospitalDataset,
  todayISO: string,
  tomorrowISO: string,
  warningDays = 60,
  generatedAtVN = "",
  scheduleTimeHHmm = "17:00",
  rule?: ScheduledAlertRuleConfig
): ScheduledAlertPreviewResult {
  const filters: ScheduledAlertContentFilters = rule?.contentFilters || {
    includeTasks: true,
    includeLeaves: true,
    includeDocuments: true,
    includeEquipment: true,
    includeOperationalAlerts: true,
    warningThresholdsDays: [7, 15, 30, 60],
  };

  const todayVN = formatDateISOToVN(todayISO);
  const tomorrowVN = formatDateISOToVN(tomorrowISO);
  const tomorrowWeekday = getVNWeekdayLabel(tomorrowISO);
  const staffLookup = buildStaffDepartmentLookup(data.staffProfiles);

  const completedToday = data.tasks.filter((t) => {
    if (!t || t.status !== "Đã hoàn thành") return false;
    const upd = String(t.updatedDate || "").trim().slice(0, 10);
    const due = String(t.dueDate || "").trim().slice(0, 10);
    return upd === todayISO || due === todayISO;
  });

  const openTasks = data.tasks.filter(
    (t) => t && t.status !== "Đã hoàn thành" && t.status !== "Hủy"
  );
  const unfinishedToday = openTasks.filter((t) => {
    const d = String(t.dueDate || "").trim().slice(0, 10);
    return Boolean(d) && d <= todayISO;
  });
  const tasksOverdueEvening = unfinishedToday
    .filter((t) => String(t.dueDate || "").trim().slice(0, 10) < todayISO)
    .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
  const tasksDueTodayEvening = unfinishedToday
    .filter((t) => String(t.dueDate || "").trim().slice(0, 10) === todayISO)
    .sort((a, b) => priorityScore(a.priority) - priorityScore(b.priority));

  const tasksTomorrow = openTasks
    .filter((t) => String(t.dueDate || "").trim().slice(0, 10) === tomorrowISO)
    .sort((a, b) => priorityScore(a.priority) - priorityScore(b.priority));

  const tasksAdvanceNoticeAll = openTasks
    .filter((t) => isTaskInAdvanceNoticeWindow(t, todayISO))
    .sort((a, b) => {
      const dDiff = String(a.dueDate || "").localeCompare(String(b.dueDate || ""));
      if (dDiff !== 0) return dDiff;
      return priorityScore(a.priority) - priorityScore(b.priority);
    });
  const tasksAdvanceNoticeBeyondTomorrow = tasksAdvanceNoticeAll.filter(
    (t) => String(t.dueDate || "").trim().slice(0, 10) !== tomorrowISO
  );

  const dutiesTomorrow = collectOnDutyForDate(data.shifts, tomorrowISO);
  const leaveTomorrow = collectUnifiedLeavesForDate(
    data.leaveRequests,
    data.attendanceLeaveRequests,
    data.shifts,
    data.staffProfiles,
    tomorrowISO
  );
  const meetingsTomorrow = collectMeetingsForDate(data.meetings, data.meetingItems, tomorrowISO);

  const totalActiveStaff =
    staffLookup.activeCount > 0 ? staffLookup.activeCount : data.users.filter((u) => u.status === "Active").length;
  const expectedWorkingTomorrow = Math.max(0, totalActiveStaff - leaveTomorrow.length);
  const missingSubTomorrow = leaveTomorrow.filter((l) => !l.substitute);

  const deptLeaveGroups = new Map<string, UnifiedLeaveEntry[]>();
  for (const l of leaveTomorrow) {
    const arr = deptLeaveGroups.get(l.department) || [];
    arr.push(l);
    deptLeaveGroups.set(l.department, arr);
  }
  const deptShortages: Array<{ dept: string; absent: number; total: number }> = [];
  for (const [dept, list] of deptLeaveGroups.entries()) {
    const tot = staffLookup.activeByDepartment.get(dept) || 0;
    if (tot >= 2 && (list.length / tot >= 0.3 || tot - list.length <= 1)) {
      deptShortages.push({ dept, absent: list.length, total: tot });
    }
  }

  const eqScanTomorrow = scanEquipmentAlertsForDate(data.equipment, tomorrowISO, Math.min(7, warningDays));
  const docAlertsTomorrow = scanDocumentsAndCertsForDate(
    data.documents,
    data.staffProfiles,
    tomorrowISO,
    Math.min(7, warningDays)
  );
  const dueOrExpiredTomorrowDocs = docAlertsTomorrow.filter((d) => d.daysRemaining <= 1);
  const dueOrExpiredTomorrowEq = eqScanTomorrow.expiringAlerts.filter((e) => e.daysRemaining <= 1);

  const lines: string[] = [];
  lines.push(`🌆 **BÁO CÁO CHUẨN BỊ NGÀY MAI (${scheduleTimeHHmm})**`);
  lines.push(`📅 Chốt ngày **${todayVN}** → Chuẩn bị **${tomorrowWeekday}, ${tomorrowVN}**`);
  lines.push(`⏰ Xuất bản tin: **${generatedAtVN || `${scheduleTimeHHmm} ${todayVN}`}**`);
  lines.push(`━━━━━━━━━━━━━━━━━━━━━━`);

  if (filters.includeTasks !== false) {
    lines.push(`✅ **1. TỔNG KẾT HÔM NAY & LỊCH LÀM VIỆC NGÀY MAI**`);
    lines.push(
      `• Hôm nay đã xong **${completedToday.length}** việc · Chưa hoàn thành đến hạn/trễ: **${unfinishedToday.length}** việc · Đang báo trước: **${tasksAdvanceNoticeAll.length}** việc`
    );
    if (tasksOverdueEvening.length > 0) {
      lines.push(`• 🔴 **Việc quá hạn chưa hoàn thành (${tasksOverdueEvening.length}):**`);
      tasksOverdueEvening.slice(0, 6).forEach((t, idx) => {
        const lateDays = Math.abs(diffDaysBetweenISO(t.dueDate, todayISO) || 0);
        const recBadge = formatTaskRecurrenceBadge(t.recurrence, t.recurrenceInterval);
        const recNote = recBadge ? ` · 🔁 ${recBadge}` : "";
        lines.push(
          `  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_ (Hạn ${formatDateISOToVN(
            t.dueDate
          )}, trễ ${lateDays} ngày${recNote} · ${t.status})`
        );
      });
      if (tasksOverdueEvening.length > 6) {
        lines.push(`  _... và ${tasksOverdueEvening.length - 6} việc quá hạn khác._`);
      }
    }
    if (tasksDueTodayEvening.length > 0) {
      lines.push(`• 🟠 **Việc đến hạn hôm nay chưa hoàn thành (${tasksDueTodayEvening.length}):**`);
      tasksDueTodayEvening.slice(0, 6).forEach((t, idx) => {
        const recBadge = formatTaskRecurrenceBadge(t.recurrence, t.recurrenceInterval);
        const recNote = recBadge ? ` · 🔁 ${recBadge}` : "";
        lines.push(
          `  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_ (${t.status}${recNote})`
        );
      });
      if (tasksDueTodayEvening.length > 6) {
        lines.push(`  _... và ${tasksDueTodayEvening.length - 6} việc hôm nay khác._`);
      }
    }
    lines.push(`• Việc đến hạn ngày mai (${tomorrowVN}): **${tasksTomorrow.length}** đầu việc`);
    tasksTomorrow.slice(0, 6).forEach((t, idx) => {
      const advDays = normalizeAdvanceNoticeDays(t.advanceNoticeDays);
      const advNote = advDays > 0 ? ` · 🔔 báo trước ${advDays} ngày` : "";
      const recBadge = formatTaskRecurrenceBadge(t.recurrence, t.recurrenceInterval);
      const recNote = recBadge ? ` · 🔁 ${recBadge}` : "";
      lines.push(`  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_${advNote}${recNote}`);
    });
    if (tasksAdvanceNoticeBeyondTomorrow.length > 0) {
      lines.push(`• 🔔 **Công việc đang trong thời hạn báo trước (${tasksAdvanceNoticeBeyondTomorrow.length}):**`);
      tasksAdvanceNoticeBeyondTomorrow.slice(0, 8).forEach((t, idx) => {
        const remainDays = diffDaysBetweenISO(todayISO, t.dueDate) || 0;
        const advDays = normalizeAdvanceNoticeDays(t.advanceNoticeDays);
        const recBadge = formatTaskRecurrenceBadge(t.recurrence, t.recurrenceInterval);
        const recNote = recBadge ? ` · 🔁 ${recBadge}` : "";
        lines.push(
          `  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_ (Hạn ${formatDateISOToVN(
            t.dueDate
          )}, còn ${remainDays} ngày · báo trước ${advDays} ngày${recNote})`
        );
      });
      if (tasksAdvanceNoticeBeyondTomorrow.length > 8) {
        lines.push(`  _... và ${tasksAdvanceNoticeBeyondTomorrow.length - 8} việc báo trước khác._`);
      }
    }
    if (dutiesTomorrow.length > 0) {
      lines.push(`• 🩺 **Phân công trực / làm việc ngày mai (${dutiesTomorrow.length} lượt):**`);
      dutiesTomorrow.slice(0, 8).forEach((sh, idx) => {
        const name = sh.userName || sh.assignedUserName || "Chưa rõ";
        const timeStr =
          sh.startTime && sh.endTime
            ? `${sh.startTime}–${sh.endTime}`
            : sh.shiftTime || sh.shiftName || sh.workType || "Trong ca";
        const place = formatUniqueUnitLabel([sh.room || sh.roomLocation, sh.machine], " / ");
        lines.push(`  ${idx + 1}. **${name}** (${sh.workType || "Ca trực"} · ${timeStr})${place ? ` — ${place}` : ""}`);
      });
    }
    if (meetingsTomorrow.length > 0) {
      lines.push(`• 📅 **Lịch họp / Hội chẩn ngày mai (${meetingsTomorrow.length}):**`);
      meetingsTomorrow.slice(0, 4).forEach((m) => {
        lines.push(`  - ${m.time}: **${m.title}** (${m.location})`);
      });
    }
    lines.push("");
  }

  if (filters.includeLeaves !== false) {
    lines.push(
      `👥 **2. QUÂN SỐ & LỊCH ĐĂNG KÝ NGHỈ NGÀY MAI (${expectedWorkingTomorrow}/${totalActiveStaff} làm · ${leaveTomorrow.length} đăng ký nghỉ)**`
    );
    if (leaveTomorrow.length === 0) {
      lines.push(`• ✅ Đầy đủ quân số dự kiến cho ngày ${tomorrowVN}.`);
    } else {
      for (const [dept, list] of deptLeaveGroups.entries()) {
        lines.push(`• **${dept}** (${list.length} nghỉ):`);
        list.forEach((l) => {
          const subTxt = l.substitute ? ` · Thay ca: ${l.substitute}` : " · ⚠️ Chưa bố trí thay ca";
          lines.push(`  - **${l.name}** — ${l.detail} [${l.statusLabel}]${subTxt}`);
        });
      }
      deptShortages.forEach((ds) => {
        lines.push(`• 🚨 **Cảnh báo thiếu hụt nhân sự ${ds.dept}:** nghỉ ${ds.absent}/${ds.total} người ngày ${tomorrowVN}.`);
      });
    }
    lines.push("");
  }

  if (filters.includeDocuments !== false || filters.includeEquipment !== false) {
    lines.push(`🛠️ **3. HỒ SƠ & THIẾT BỊ ĐẾN HẠN / CẦN XỬ LÝ NGÀY MAI**`);
    if (
      dueOrExpiredTomorrowDocs.length === 0 &&
      dueOrExpiredTomorrowEq.length === 0 &&
      eqScanTomorrow.brokenOrLocked.length === 0 &&
      eqScanTomorrow.openRepairs.length === 0
    ) {
      lines.push(`• ✅ Không có thiết bị sự cố hoặc hồ sơ/kiểm định hết hạn ngay trong ngày mai.`);
    } else {
      eqScanTomorrow.brokenOrLocked.slice(0, 4).forEach((eq) => {
        lines.push(`• ⚠️ Máy cần xử lý: **${eq.name}** (${eq.code} · ${eq.room}) — ${eq.isLockedOut ? "Khóa an toàn" : eq.status}`);
      });
      eqScanTomorrow.openRepairs.slice(0, 3).forEach((rep) => {
        lines.push(`• 🔧 Phiếu sửa đang mở: **${rep.equipmentName}** — ${rep.issue} [${rep.status}]`);
      });
      dueOrExpiredTomorrowEq.slice(0, 5).forEach((e) => {
        lines.push(`• 🔔 Thiết bị: **${e.equipmentName}** (${e.equipmentCode}) — ${e.trackLabel} (${formatExpiryDeltaLabel(e.daysRemaining)})`);
      });
      dueOrExpiredTomorrowDocs.slice(0, 5).forEach((d) => {
        lines.push(`• 📄 Hồ sơ/CC: **${d.title}** (${d.code}) — ${formatExpiryDeltaLabel(d.daysRemaining)}`);
      });
    }
    lines.push("");
  }

  if (filters.includeOperationalAlerts !== false) {
    const mandatoryItems: string[] = [];
    const importantItems: string[] = [];
    const monitorItems: string[] = [];

    if (eqScanTomorrow.brokenOrLocked.length > 0 || dueOrExpiredTomorrowEq.length > 0 || dueOrExpiredTomorrowDocs.length > 0) {
      mandatoryItems.push(
        `Kiểm tra ${eqScanTomorrow.brokenOrLocked.length} máy sự cố và ${dueOrExpiredTomorrowEq.length + dueOrExpiredTomorrowDocs.length} hồ sơ/kiểm định đến hạn`
      );
    }
    if (missingSubTomorrow.length > 0) {
      mandatoryItems.push(`Bố trí người thay ca cho ${missingSubTomorrow.map((m) => m.name).join(", ")}`);
    }
    if (tasksTomorrow.length > 0 || unfinishedToday.length > 0 || tasksAdvanceNoticeAll.length > 0) {
      const taskParts = [
        unfinishedToday.length > 0 ? `xử lý/bàn giao ${unfinishedToday.length} việc tồn/đến hạn` : "",
        tasksTomorrow.length > 0 ? `rà soát ${tasksTomorrow.length} việc hạn ${tomorrowVN}` : "",
        tasksAdvanceNoticeBeyondTomorrow.length > 0
          ? `theo dõi ${tasksAdvanceNoticeBeyondTomorrow.length} việc đang báo trước`
          : "",
      ].filter(Boolean);
      importantItems.push(`Công việc cần bám sát: ${taskParts.join(", ")}`);
    }
    if (meetingsTomorrow.length > 0) {
      importantItems.push(`Chuẩn bị tài liệu cho ${meetingsTomorrow.length} lịch họp/hội chẩn ngày mai`);
    }
    if (eqScanTomorrow.expiringAlerts.length > dueOrExpiredTomorrowEq.length || docAlertsTomorrow.length > dueOrExpiredTomorrowDocs.length) {
      monitorItems.push(
        `Theo dõi ${eqScanTomorrow.expiringAlerts.length} mốc thiết bị và ${docAlertsTomorrow.length} hồ sơ/chứng chỉ hạn ≤7 ngày`
      );
    }
    if (deptShortages.length > 0) {
      monitorItems.push(`Điều tiết nhân lực hỗ trợ ${deptShortages.map((d) => d.dept).join(", ")}`);
    }
    if (mandatoryItems.length === 0 && importantItems.length === 0 && monitorItems.length === 0) {
      importantItems.push("Rà soát danh sách trực ca sáng & quy trình khởi động máy (IQC) đầu ngày mai.");
    }

    lines.push(`📌 **4. DANH MỤC CHUẨN BỊ NGÀY MAI**`);
    mandatoryItems.forEach((txt) => lines.push(`• **[BẮT BUỘC]** ${txt}`));
    importantItems.forEach((txt) => lines.push(`• **[QUAN TRỌNG]** ${txt}`));
    monitorItems.forEach((txt) => lines.push(`• **[THEO DÕI]** ${txt}`));
  }

  const advSummaryPart = tasksAdvanceNoticeAll.length > 0 ? `, ${tasksAdvanceNoticeAll.length} việc đang báo trước` : "";
  const inAppSummary = `Chuẩn bị ngày mai (${tomorrowVN}): ${expectedWorkingTomorrow}/${totalActiveStaff} nhân sự dự kiến làm (${leaveTomorrow.length} nghỉ), ${tasksTomorrow.length} việc đến hạn${advSummaryPart}, ${dutiesTomorrow.length} lượt trực, ${eqScanTomorrow.brokenOrLocked.length} máy sự cố.`;

  return {
    ruleId: "evening_1700",
    ruleName: rule?.name || "Báo cáo Chuẩn bị Ngày mai (17:00)",
    targetDateVN: tomorrowISO,
    generatedAtVN,
    title: `Chuẩn bị ngày mai (${tomorrowVN}) · Tổng kết ${todayVN}`,
    telegramMarkdown: lines.join("\n").trim(),
    inAppSummary,
    stats: [
      {
        label: `Xong / Tồn (${formatShortDM(todayISO)})`,
        value: `${completedToday.length} xong · ${unfinishedToday.length} tồn`,
        tone: unfinishedToday.length > 0 ? "warn" : "good",
      },
      {
        label: `Việc ngày ${formatShortDM(tomorrowISO)}`,
        value: `${tasksTomorrow.length} việc · ${meetingsTomorrow.length} họp`,
        tone: tasksTomorrow.length > 0 ? "warn" : "neutral",
      },
      {
        label: `Quân số ${formatShortDM(tomorrowISO)}`,
        value: `${expectedWorkingTomorrow} làm · ${leaveTomorrow.length} nghỉ`,
        tone: deptShortages.length > 0 || missingSubTomorrow.length > 0 ? "warn" : "good",
      },
      {
        label: `Sự cố / Hạn ≤7d`,
        value: `${eqScanTomorrow.brokenOrLocked.length} sự cố · ${dueOrExpiredTomorrowEq.length + dueOrExpiredTomorrowDocs.length} hạn gấp`,
        tone: eqScanTomorrow.brokenOrLocked.length > 0 ? "danger" : "neutral",
      },
    ],
    dataSourceNotes: data.dataSourceNotes,
  };
}

// ==========================================
// PREVIEW & DISPATCH ENGINE
// ==========================================
export async function getActiveAlertRules(): Promise<ScheduledAlertRuleConfig[]> {
  const buckets = await loadCloudBucketsForServer(["settings"]);
  const settingsObj =
    Array.isArray(buckets.settings) && buckets.settings[0]
      ? (buckets.settings[0] as Partial<AppSettings>)
      : {};
  if (Array.isArray(settingsObj.scheduledAlertsConfig) && settingsObj.scheduledAlertsConfig.length > 0) {
    const normalized = normalizeScheduledRules(settingsObj.scheduledAlertsConfig);
    cachedRulesOverlay = normalized;
    return normalized;
  }
  if (cachedRulesOverlay) {
    return cachedRulesOverlay;
  }
  return normalizeScheduledRules(settingsObj.scheduledAlertsConfig);
}

export async function generateRulePreview(params: {
  ruleId: ScheduledAlertRuleId;
  targetDateVN?: string;
  equipmentWarningDays?: number;
  timeHHmmOverride?: string;
  liveContext?: any;
  allowPersistSheetSync?: boolean;
  saveServiceSnapshot?: boolean;
  allowGlobalContextMutation?: boolean;
}): Promise<ScheduledAlertPreviewResult> {
  const vnNow = getVNNowParts();
  const data = await resolveHospitalDataset(
    params.liveContext,
    Boolean(params.allowGlobalContextMutation)
  );
  const rules = normalizeScheduledRules(
    cachedRulesOverlay || data.settings.scheduledAlertsConfig
  );
  const matchedRule = rules.find((r) => r.id === params.ruleId);
  const warnDays = params.equipmentWarningDays || matchedRule?.equipmentWarningDays || 60;
  const effectiveTimeHHmm =
    params.timeHHmmOverride && parseTimeHHmmToMinutes(params.timeHHmmOverride) !== null
      ? params.timeHHmmOverride
      : matchedRule?.timeHHmm;

  if (params.ruleId === "morning_0700") {
    const todayISO = params.targetDateVN || vnNow.dateISO;
    return buildMorningBriefing(
      data,
      todayISO,
      warnDays,
      vnNow.dateTimeVN,
      effectiveTimeHHmm || "06:00",
      matchedRule
    );
  }

  if (params.ruleId === "noon_services_1245" || params.ruleId === "noon_services_1302") {
    const defaultTime = params.ruleId === "noon_services_1245" ? "11:30" : "13:02";
    const scheduleTime = effectiveTimeHHmm || defaultTime;
    return generateCompactSummaryReport({
      liveContext: params.liveContext,
      dataOverride: data,
      explicitDateISO: params.targetDateVN,
      allowPersistSync: Boolean(params.allowPersistSheetSync),
      scheduleTimeHHmm: scheduleTime,
      syncModeLabel: `Đồng bộ Tự động ${scheduleTime}`,
      ruleId: params.ruleId,
      ruleName: matchedRule?.name,
      contentFilters: matchedRule?.contentFilters,
    });
  }

  const todayISO = vnNow.dateISO;
  const tomorrowISO = params.targetDateVN || offsetDateISO(vnNow.dateISO, 1);
  return buildEveningPrepBriefing(
    data,
    todayISO,
    tomorrowISO,
    warnDays,
    vnNow.dateTimeVN,
    effectiveTimeHHmm || "17:00",
    matchedRule
  );
}

function isStaffInactiveStatus(status?: string): boolean {
  const norm = String(status || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
  return (
    norm.includes("nghi viec") ||
    norm.includes("nghi huu") ||
    norm.includes("chuyen cong tac")
  );
}

function getActiveStaffAndLeaves(data: ResolvedHospitalDataset) {
  const activeStaff = data.staffProfiles.filter(
    (s) => s && !isStaffInactiveStatus(s.currentStatus)
  );
  const inactiveNames = new Set(
    data.staffProfiles
      .filter((s) => s && isStaffInactiveStatus(s.currentStatus))
      .map((s) => String(s.fullName || "").trim().toLowerCase())
      .filter(Boolean)
  );
  const activeLeaveRequests = data.leaveRequests.filter(
    (l) => l && !inactiveNames.has(String(l.userName || "").trim().toLowerCase())
  );
  const activeAttendanceLeaveRequests = (data.attendanceLeaveRequests || []).filter(
    (l) => l && !inactiveNames.has(String(l.userName || "").trim().toLowerCase())
  );
  return { activeStaff, activeLeaveRequests, activeAttendanceLeaveRequests };
}

function collectUnifiedPendingLeaves(
  activeLeaveRequests: LeaveRequest[],
  activeAttendanceLeaveRequests: AttendanceLeaveRequest[]
): Array<{ userName: string; leaveType: string; startDate: string; endDate: string }> {
  const seen = new Set<string>();
  const out: Array<{ userName: string; leaveType: string; startDate: string; endDate: string }> = [];

  for (const alr of activeAttendanceLeaveRequests) {
    if (!alr || !alr.userName || alr.status !== "Submitted") continue;
    const sortedDates = Array.isArray(alr.dates)
      ? alr.dates
          .map((d) => String(d?.date || "").trim().slice(0, 10))
          .filter(Boolean)
          .sort()
      : [];
    const startDate = sortedDates[0] || "";
    const endDate = sortedDates[sortedDates.length - 1] || startDate;
    const key = `${alr.userName.trim().toLowerCase()}|${startDate}|${endDate}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      userName: alr.userName.trim(),
      leaveType: mapAttendanceCategoryLabel(alr.leaveCategory, alr.symbolCode || "P"),
      startDate,
      endDate,
    });
  }

  for (const lr of activeLeaveRequests) {
    if (!lr || !lr.userName || lr.status !== "Chờ duyệt") continue;
    const startDate = String(lr.startDate || "").trim().slice(0, 10);
    const endDate = String(lr.endDate || startDate).trim().slice(0, 10);
    const key = `${lr.userName.trim().toLowerCase()}|${startDate}|${endDate}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      userName: lr.userName.trim(),
      leaveType: lr.leaveType,
      startDate,
      endDate,
    });
  }

  return out;
}

function scanStaffCertificateAlertsForDate(
  staffList: StaffProfile[],
  referenceISO: string,
  warningDays = 30
): Array<{
  staffName: string;
  certName: string;
  expiryDateISO: string;
  daysRemaining: number;
}> {
  const alerts: Array<{
    staffName: string;
    certName: string;
    expiryDateISO: string;
    daysRemaining: number;
  }> = [];

  for (const s of staffList) {
    if (!Array.isArray(s?.certificates)) continue;
    for (const cert of s.certificates) {
      const cleanDate = String(cert?.expiryDate || "").trim().slice(0, 10);
      if (!cleanDate) continue;
      const daysRemaining = diffDaysBetweenISO(cleanDate, referenceISO);
      if (daysRemaining === null || daysRemaining > warningDays) continue;
      alerts.push({
        staffName: s.fullName,
        certName: cert.name || "Chứng chỉ chuyên môn",
        expiryDateISO: cleanDate,
        daysRemaining,
      });
    }
  }

  alerts.sort((a, b) => a.daysRemaining - b.daysRemaining);
  return alerts;
}

function formatShortDM(dateISO?: string): string {
  const clean = String(dateISO || "").trim().slice(0, 10);
  const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return clean || "Chưa rõ";
  return `${m[3]}/${m[2]}`;
}

async function resolveBestServiceReportBundle(params: {
  data: ResolvedHospitalDataset;
  queryText?: string;
  explicitDateISO?: string;
  allowPersistSync?: boolean;
  scheduleTimeHHmm?: string;
  vnNow: ReturnType<typeof getVNNowParts>;
  syncModeLabel: string;
}): Promise<{
  bundle: ComputedServiceReportBundle;
  explicitISO: string | null;
}> {
  const { data, queryText, vnNow, syncModeLabel } = params;
  const allowSync = Boolean(params.allowPersistSync);
  const schedTime = params.scheduleTimeHHmm || vnNow.timeHHmm;
  const explicitISO =
    (params.explicitDateISO && /^\d{4}-\d{2}-\d{2}$/.test(params.explicitDateISO)
      ? params.explicitDateISO
      : null) || parseExplicitBriefingDateISO(queryText || "", vnNow);

  if (explicitISO) {
    const bundle = await computeServiceReportBundle(
      data,
      explicitISO,
      allowSync,
      vnNow.dateTimeVN,
      schedTime,
      syncModeLabel
    );
    return { bundle, explicitISO };
  }

  const todayBundle = await computeServiceReportBundle(
    data,
    vnNow.dateISO,
    allowSync,
    vnNow.dateTimeVN,
    schedTime,
    syncModeLabel
  );
  if (todayBundle.summary.totalCases > 0) {
    return { bundle: todayBundle, explicitISO: null };
  }

  const yesterdayISO = offsetDateISO(vnNow.dateISO, -1);
  const yesterdayBundle = await computeServiceReportBundle(
    data,
    yesterdayISO,
    false,
    vnNow.dateTimeVN,
    schedTime,
    syncModeLabel
  );
  if (yesterdayBundle.summary.totalCases > 0) {
    return { bundle: yesterdayBundle, explicitISO: null };
  }

  const latestLiveIso = data.liveContext?.caseReports?.latestRecordedDay?.dateIso;
  if (typeof latestLiveIso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(latestLiveIso)) {
    const latestBundle = await computeServiceReportBundle(
      data,
      latestLiveIso,
      false,
      vnNow.dateTimeVN,
      schedTime,
      syncModeLabel
    );
    return { bundle: latestBundle, explicitISO: null };
  }

  return { bundle: yesterdayBundle, explicitISO: null };
}

// ==========================================
// 4A. COMPACT /tomtat REPORT BUILDER
// ==========================================
export async function generateCompactSummaryReport(params: {
  queryText?: string;
  liveContext?: any;
  dataOverride?: ResolvedHospitalDataset;
  explicitDateISO?: string;
  allowPersistSync?: boolean;
  scheduleTimeHHmm?: string;
  syncModeLabel?: string;
  ruleId?: ScheduledAlertRuleId;
  ruleName?: string;
  contentFilters?: ScheduledAlertContentFilters;
}): Promise<ScheduledAlertPreviewResult> {
  const vnNow = getVNNowParts();
  const data = params.dataOverride || (await resolveHospitalDataset(params.liveContext));
  const syncModeLabel = params.syncModeLabel || `Đồng bộ trực tiếp ${vnNow.timeHHmm}`;

  const { bundle, explicitISO } = await resolveBestServiceReportBundle({
    data,
    queryText: params.queryText,
    explicitDateISO: params.explicitDateISO,
    allowPersistSync: params.allowPersistSync,
    scheduleTimeHHmm: params.scheduleTimeHHmm,
    vnNow,
    syncModeLabel,
  });

  const includeServices = params.contentFilters?.includeServices !== false;
  const includeTasks = params.contentFilters?.includeTasks !== false;
  const includeLeaves = params.contentFilters?.includeLeaves !== false;

  const opsDateISO = explicitISO || vnNow.dateISO;
  const opsDateVN = formatDateISOToVN(opsDateISO);
  const opsIsToday = opsDateISO === vnNow.dateISO;

  // Compact open tasks summary
  const openTasks = data.tasks.filter(
    (t) => t && t.status !== "Đã hoàn thành" && t.status !== "Hủy"
  );
  const sortedOpenTasks = [...openTasks].sort((a, b) => {
    const rank = (t: TaskItem) => {
      const d = String(t.dueDate || "").trim().slice(0, 10);
      if (d && d < opsDateISO) return 0;
      if (d === opsDateISO) return 1;
      if (isTaskInAdvanceNoticeWindow(t, opsDateISO)) return 2;
      return 3;
    };
    const rDiff = rank(a) - rank(b);
    if (rDiff !== 0) return rDiff;
    const pDiff = priorityScore(a.priority) - priorityScore(b.priority);
    if (pDiff !== 0) return pDiff;
    return (String(a.dueDate || "").trim().slice(0, 10) || "9999").localeCompare(
      String(b.dueDate || "").trim().slice(0, 10) || "9999"
    );
  });

  const overdueCount = openTasks.filter((t) => {
    const d = String(t.dueDate || "").trim().slice(0, 10);
    return Boolean(d) && d < opsDateISO;
  }).length;
  const dueTodayCount = openTasks.filter(
    (t) => String(t.dueDate || "").trim().slice(0, 10) === opsDateISO
  ).length;
  const advanceNoticeCount = openTasks.filter((t) =>
    isTaskInAdvanceNoticeWindow(t, opsDateISO)
  ).length;

  // Compact leave summary (unified: attendance leave requests + HR leave requests + shifts)
  const { activeLeaveRequests, activeAttendanceLeaveRequests } = getActiveStaffAndLeaves(data);
  const leaveList = collectLeaveForDate(
    activeLeaveRequests,
    data.shifts,
    opsDateISO,
    activeAttendanceLeaveRequests,
    data.staffProfiles
  );
  const pendingLeaveCount = collectUnifiedPendingLeaves(
    activeLeaveRequests,
    activeAttendanceLeaveRequests
  ).length;

  const extraLines: string[] = [];

  if (includeTasks) {
    const taskSummaryTags = [
      `${openTasks.length} mở`,
      ...(overdueCount > 0 ? [`${overdueCount} quá hạn`] : []),
      ...(dueTodayCount > 0 ? [`${dueTodayCount} đến hạn`] : []),
      ...(advanceNoticeCount > 0 ? [`${advanceNoticeCount} báo trước`] : []),
    ].join(" · ");
    extraLines.push(`📋 **CÔNG VIỆC (${taskSummaryTags})**`);

    if (sortedOpenTasks.length === 0) {
      extraLines.push(`• ✅ Không có công việc tồn đọng.`);
    } else {
      sortedOpenTasks.slice(0, 5).forEach((t) => {
        const dueISO = String(t.dueDate || "").trim().slice(0, 10);
        const isAdv = isTaskInAdvanceNoticeWindow(t, opsDateISO);
        const tag =
          dueISO && dueISO < opsDateISO
            ? "🔴 Quá hạn"
            : dueISO === opsDateISO
            ? "🟠 Hôm nay"
            : isAdv
            ? `🔔 Báo trước ${normalizeAdvanceNoticeDays(t.advanceNoticeDays)}d`
            : t.priority;
        const dueShort = dueISO ? ` · ${formatShortDM(dueISO)}` : "";
        extraLines.push(
          `• [${tag}] ${t.title} — _${t.assignee || "Chưa gán"}_${dueShort}`
        );
      });
      if (sortedOpenTasks.length > 5) {
        extraLines.push(`• _... và ${sortedOpenTasks.length - 5} việc khác._`);
      }
    }
  }

  if (includeLeaves) {
    if (includeTasks) extraLines.push("");
    extraLines.push(
      `🏖️ **NGƯỜI NGHỈ (${opsIsToday ? `Hôm nay ${opsDateVN}` : opsDateVN}: ${leaveList.length} người)**`
    );
    if (leaveList.length === 0) {
      extraLines.push(`• ✅ Đủ quân số (không có người nghỉ).`);
    } else {
      leaveList.slice(0, 8).forEach((l) => {
        const subTxt = l.substitute ? ` · Thay: ${l.substitute}` : "";
        const pendTxt = l.statusLabel === "Chờ duyệt" ? " [Chờ duyệt]" : "";
        extraLines.push(`• **${l.name}** — ${l.detail}${subTxt}${pendTxt}`);
      });
      if (leaveList.length > 8) {
        extraLines.push(`• _... và ${leaveList.length - 8} người nghỉ khác._`);
      }
    }
    if (pendingLeaveCount > 0 && leaveList.every((l) => l.statusLabel !== "Chờ duyệt")) {
      extraLines.push(`• _Có ${pendingLeaveCount} đơn xin nghỉ đang chờ duyệt._`);
    }
  }

  const baseMarkdown = includeServices
    ? bundle.preview.telegramMarkdown
    : [
        `📊 **BÁO CÁO GIAO BAN SỐ LIỆU SỬ DỤNG AI**`,
        `📅 Ngày báo cáo: **${bundle.dateVN}** (${bundle.weekday})`,
        `👤 Đồng bộ từ: ${bundle.syncOriginLabel}`,
      ].join("\n");

  const finalMarkdown =
    extraLines.length > 0
      ? `${baseMarkdown}\n━━━━━━━━━━━━━━━━━━━━━━\n${extraLines.join("\n")}`
      : baseMarkdown;

  const summaryParts: string[] = [];
  if (includeServices) summaryParts.push(bundle.preview.inAppSummary);
  if (includeTasks) summaryParts.push(`Công việc mở: ${openTasks.length} (${overdueCount} quá hạn).`);
  if (includeLeaves) summaryParts.push(`Người nghỉ ${opsDateVN}: ${leaveList.length}.`);

  return {
    ...bundle.preview,
    ruleId: params.ruleId || bundle.preview.ruleId,
    ruleName: params.ruleName || bundle.preview.ruleName,
    generatedAtVN: vnNow.dateTimeVN,
    title: params.scheduleTimeHHmm
      ? `Số liệu KT ${bundle.dateVN} (${params.scheduleTimeHHmm}) · Tương đương /tomtat`
      : `Tóm tắt số liệu ${bundle.dateVN}, công việc & người nghỉ (${opsDateVN})`,
    telegramMarkdown: finalMarkdown,
    inAppSummary: summaryParts.join(" ") || bundle.preview.inAppSummary,
    stats: [
      ...bundle.preview.stats.slice(0, 2),
      {
        label: "Công việc mở",
        value: `${openTasks.length} việc (${overdueCount} trễ)`,
        tone: overdueCount > 0 ? "danger" : openTasks.length > 0 ? "warn" : "good",
      },
      {
        label: `Nghỉ (${formatShortDM(opsDateISO)})`,
        value: `${leaveList.length} người`,
        tone: leaveList.length > 0 ? "warn" : "good",
      },
    ],
  };
}

// ==========================================
// 4B. FULL DETAILED & EVALUATED /giaoban BUILDER
// ==========================================
function buildDeterministicComprehensiveEvaluation(ctx: {
  caseDateVN: string;
  prevDateVN: string;
  opsDateVN: string;
  opsIsToday: boolean;
  bundle: ComputedServiceReportBundle;
  roomsTotal: number;
  overloadedRooms: ParaclinicalRoom[];
  maintenanceRooms: ParaclinicalRoom[];
  eqTotal: number;
  eqBrokenCount: number;
  eqExpiringCount: number;
  eqExpiredComplianceCount: number;
  activeStaffCount: number;
  dutyCount: number;
  leaveList: Array<{ name: string; detail: string; substitute?: string; statusLabel: string }>;
  pendingLeavesCount: number;
  certAlertCount: number;
  openTasksCount: number;
  overdueTasksCount: number;
  dueTodayTasksCount: number;
  urgentTasksCount: number;
  completedOpsCount: number;
  meetingsCount: number;
}): string[] {
  const { bundle } = ctx;
  const { summary, prevSummary, mtdStats, hasPrevBaseline, bhPct, ndPct } = bundle;
  const evalLines: string[] = [];

  // 1. Service volume evaluation
  if (summary.totalCases > 0) {
    const prevPctStr =
      hasPrevBaseline && prevSummary.totalCases > 0
        ? (() => {
            const diff = summary.totalCases - prevSummary.totalCases;
            const pct = ((diff / prevSummary.totalCases) * 100).toFixed(1);
            return ` (${diff >= 0 ? "+" : ""}${pct}%, ${diff >= 0 ? "+" : ""}${diff.toLocaleString("vi-VN")} ca so với ${ctx.prevDateVN})`;
          })()
        : "";
    const mtdCompStr =
      mtdStats.avgPerDay > 0
        ? (() => {
            const diffMtd = summary.totalCases - mtdStats.avgPerDay;
            const pctMtd = ((diffMtd / mtdStats.avgPerDay) * 100).toFixed(1);
            return `, ${diffMtd >= 0 ? "vượt" : "thấp hơn"} TB tháng ${Math.abs(Number(pctMtd))}% (TB ${mtdStats.avgPerDay.toLocaleString("vi-VN")} ca/ngày)`;
          })()
        : "";
    const topCat = bundle.activeCategories[0]
      ? summary.byCategoryMap.get(bundle.activeCategories[0])
      : undefined;
    const topCatTxt = topCat
      ? ` Nhóm chủ lực là **${formatCategoryHeader(topCat.category).title}** (${topCat.total.toLocaleString("vi-VN")} ca, chiếm ${Math.round(
          (topCat.total / summary.totalCases) * 100
        )}%).`
      : "";
    evalLines.push(
      `• **Hoạt động chuyên môn & sản lượng:** Tổng khối lượng đạt **${summary.totalCases.toLocaleString(
        "vi-VN"
      )} ca**${prevPctStr}${mtdCompStr}. Cơ cấu BHYT chiếm **${bhPct}%**, Dịch vụ/ND chiếm **${ndPct}%**.${topCatTxt}`
    );
  } else {
    evalLines.push(
      `• **Hoạt động chuyên môn & sản lượng:** Chưa ghi nhận số ca ngày ${ctx.caseDateVN} trên hệ thống/Google Sheet; cần kiểm tra tiến độ cập nhật bảng số liệu.`
    );
  }

  // 2. Rooms & capacity evaluation
  if (ctx.roomsTotal === 0) {
    evalLines.push(
      `• **Phòng chuyên môn & công suất:** Chưa có dữ liệu phòng chuyên môn trong kho đồng bộ.`
    );
  } else if (ctx.overloadedRooms.length > 0 || ctx.maintenanceRooms.length > 0) {
    const parts: string[] = [];
    if (ctx.overloadedRooms.length > 0) {
      parts.push(
        `${ctx.overloadedRooms.length} phòng đang tải cao/quá tải (${ctx.overloadedRooms
          .slice(0, 3)
          .map((r) => `${r.name} ${r.utilizationRate}%`)
          .join(", ")})`
      );
    }
    if (ctx.maintenanceRooms.length > 0) {
      parts.push(
        `${ctx.maintenanceRooms.length} phòng đang bảo trì/tạm ngưng (${ctx.maintenanceRooms
          .slice(0, 2)
          .map((r) => r.name)
          .join(", ")})`
      );
    }
    evalLines.push(
      `• **Phòng chuyên môn & điều phối luồng bệnh nhân:** Trong ${ctx.roomsTotal} phòng có ${parts.join(
        "; "
      )} — cần điều tiết bệnh nhân sang phòng dự phòng trong khung giờ cao điểm.`
    );
  } else {
    evalLines.push(
      `• **Phòng chuyên môn & công suất:** Cả ${ctx.roomsTotal} phòng vận hành ổn định, chưa ghi nhận điểm nghẽn quá tải.`
    );
  }

  // 3. Equipment & compliance evaluation
  if (ctx.eqBrokenCount > 0 || ctx.eqExpiringCount > 0) {
    const riskLevel =
      ctx.eqBrokenCount > 0 || ctx.eqExpiredComplianceCount > 0 ? "Mức cảnh báo cao" : "Cần theo dõi";
    evalLines.push(
      `• **Trang thiết bị & an toàn kiểm định (${riskLevel}):** Hiện có **${ctx.eqBrokenCount}** máy gặp sự cố/khóa an toàn và **${ctx.eqExpiringCount}** mốc kiểm định/bảo trì ≤30 ngày (trong đó **${ctx.eqExpiredComplianceCount}** mốc đã quá hạn), cần tổ TBYT bám sát khắc phục.`
    );
  } else {
    evalLines.push(
      `• **Trang thiết bị & an toàn kiểm định:** Toàn bộ ${ctx.eqTotal} thiết bị hoạt động bình thường, các hạn kiểm chuẩn/ATBX/bảo trì đều an toàn (>30 ngày).`
    );
  }

  // 4. HR, Duty roster, Leaves & Certs evaluation
  const missingSubCount = ctx.leaveList.filter((l) => !l.substitute).length;
  const hrParts: string[] = [
    `Quân số hoạt động **${ctx.activeStaffCount} người**, phân công **${ctx.dutyCount} lượt trực/ca làm việc**`,
    ctx.leaveList.length > 0
      ? `có **${ctx.leaveList.length} người nghỉ**${
          missingSubCount > 0 ? ` (${missingSubCount} người chưa ghi nhận người thay ca)` : " (đã bố trí người thay thế)"
        }`
      : `không có người nghỉ trong ngày`,
  ];
  if (ctx.pendingLeavesCount > 0) {
    hrParts.push(`${ctx.pendingLeavesCount} đơn nghỉ phép chờ duyệt`);
  }
  if (ctx.certAlertCount > 0) {
    hrParts.push(`${ctx.certAlertCount} chứng chỉ nhân sự sắp/đã hết hạn ≤30 ngày`);
  }
  evalLines.push(`• **Nhân sự, lịch trực & chứng chỉ:** ${hrParts.join("; ")}.`);

  // 5. Tasks & Meetings evaluation
  evalLines.push(
    `• **Công việc & lịch họp:** Đang mở **${ctx.openTasksCount}** đầu việc (**${ctx.overdueTasksCount}** quá hạn, **${ctx.dueTodayTasksCount}** đến hạn ${
      ctx.opsIsToday ? "hôm nay" : ctx.opsDateVN
    }, **${ctx.urgentTasksCount}** khẩn cấp/cao; đã xong **${ctx.completedOpsCount}** việc). Lịch họp ghi nhận **${ctx.meetingsCount}** cuộc họp.`
  );

  // 6. Prioritized executive recommendations
  const actions: string[] = [];
  if (ctx.eqBrokenCount > 0 || ctx.eqExpiredComplianceCount > 0) {
    actions.push(
      `Xử lý dứt điểm ${ctx.eqBrokenCount > 0 ? `${ctx.eqBrokenCount} thiết bị sự cố/khóa` : ""}${
        ctx.eqBrokenCount > 0 && ctx.eqExpiredComplianceCount > 0 ? " và " : ""
      }${
        ctx.eqExpiredComplianceCount > 0 ? `${ctx.eqExpiredComplianceCount} hồ sơ kiểm định quá hạn` : ""
      } để đảm bảo thông suốt kỹ thuật & ISO/ATBX.`
    );
  }
  if (ctx.overdueTasksCount > 0 || ctx.dueTodayTasksCount > 0) {
    const taskActionParts = [
      ctx.overdueTasksCount > 0 ? `${ctx.overdueTasksCount} việc quá hạn` : "",
      ctx.dueTodayTasksCount > 0 ? `${ctx.dueTodayTasksCount} việc đến hạn trong ngày ${ctx.opsDateVN}` : "",
    ].filter(Boolean);
    actions.push(`Đôn đốc hoàn thành ${taskActionParts.join(" và ")}.`);
  }
  if (ctx.overloadedRooms.length > 0) {
    actions.push(
      `Điều phối nhân lực hỗ trợ ${ctx.overloadedRooms
        .slice(0, 2)
        .map((r) => r.name)
        .join(", ")} đang công suất cao.`
    );
  }
  if (missingSubCount > 0 || ctx.pendingLeavesCount > 0) {
    actions.push(
      `Rà soát ${missingSubCount > 0 ? "bố trí người thay ca cho nhân sự nghỉ" : ""}${
        missingSubCount > 0 && ctx.pendingLeavesCount > 0 ? " và " : ""
      }${ctx.pendingLeavesCount > 0 ? `phê duyệt ${ctx.pendingLeavesCount} đơn nghỉ tồn` : ""}.`
    );
  }
  if (actions.length === 0) {
    actions.push(
      "Duy trì IQC đầu ngày, giám sát TAT trả kết quả các nhóm kỹ thuật trọng điểm và cập nhật số ca kịp thời lên Google Sheet."
    );
  }

  evalLines.push(`• **Kiến nghị điều hành ưu tiên:** ${actions.join(" ")}`);
  return evalLines;
}

async function generateGeminiBriefingEvaluation(
  digestText: string,
  fallbackLines: string[]
): Promise<{ lines: string[]; usedAi: boolean }> {
  const ai = getGeminiClient();
  if (!ai) {
    return { lines: fallbackLines, usedAi: false };
  }

  const systemInstruction = `Bạn là Trưởng Khoa Cận Lâm Sàng dày dặn kinh nghiệm đang tổng kết báo cáo giao ban toàn khoa.
Hãy viết phần **ĐÁNH GIÁ TỔNG HỢP TẤT CẢ CÁC NỘI DUNG & KHUYẾN NGHỊ ĐIỀU HÀNH** bằng tiếng Việt súc tích, thực chiến dựa HOÀN TOÀN vào DỮ LIỆU THỰC TẾ bên dưới.

QUY TẮC BẮT BUỘC:
1. Chỉ sử dụng số liệu, tên phòng, tên máy, tên nhân sự, tên công việc có thật trong dữ liệu cung cấp. TUYỆT ĐỐI không tự bịa số liệu hay thêm SOP không liên quan.
2. Đánh giá ĐẦY ĐỦ cả 5 mảng nội dung:
   • **Số liệu dịch vụ & biến động** (tổng ca, % tăng/giảm, so với TB tháng, cơ cấu BH/ND, nhóm nổi bật)
   • **Phòng chuyên môn & công suất** (điểm nóng quá tải, phòng bảo trì/tạm ngưng hoặc vận hành ổn)
   • **Trang thiết bị & an toàn kiểm định** (máy sự cố/khóa, mốc sắp/quá hạn ATBX/ISO/bảo trì)
   • **Nhân sự, lịch trực, nghỉ phép & chứng chỉ** (đủ hay thiếu quân số, thay ca, đơn chờ duyệt, chứng chỉ sắp hạn)
   • **Công việc & lịch họp** (việc quá hạn/đến hạn/ưu tiên, cuộc họp trọng tâm)
3. Kết thúc bằng mục **• Khuyến nghị điều hành ưu tiên:** gồm 2-4 hành động cụ thể nhất ngay trong ngày (gắn đúng tên đối tượng thực tế).
4. Định dạng: mỗi mảng 1 gạch đầu dòng \`• **Tên mảng:** nội dung súc tích 1-2 câu\`. Không dùng bảng Markdown \`|...|\`, không viết lời mở đầu hay kết luận thừa.`;

  try {
    const response = await withTimeout(
      ai.models.generateContent({
        model: VALID_PRIMARY_MODEL,
        contents: `DỮ LIỆU GIAO BAN THỰC TẾ:\n${digestText}`,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      }),
      10000,
      "Briefing evaluation AI timeout"
    );

    const text = (response?.text || "").trim();
    if (text.length > 60) {
      const cleanedLines = text
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      return { lines: cleanedLines, usedAi: true };
    }
  } catch {
    // Quick fallback to flash-lite once before deterministic fallback
    try {
      const fallbackRes = await withTimeout(
        ai.models.generateContent({
          model: VALID_FALLBACK_MODEL,
          contents: `DỮ LIỆU GIAO BAN THỰC TẾ:\n${digestText}`,
          config: { systemInstruction },
        }),
        7000,
        "Briefing evaluation fallback timeout"
      );
      const text = (fallbackRes?.text || "").trim();
      if (text.length > 60) {
        const cleanedLines = text
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        return { lines: cleanedLines, usedAi: true };
      }
    } catch {
      // Fall back cleanly to deterministic multi-domain evaluation
    }
  }

  return { lines: fallbackLines, usedAi: false };
}

export async function generateFullBriefingReport(params: {
  queryText?: string;
  liveContext?: any;
}): Promise<ScheduledAlertPreviewResult> {
  const vnNow = getVNNowParts();
  const data = await resolveHospitalDataset(params.liveContext);
  const syncModeLabel = `Đồng bộ trực tiếp ${vnNow.timeHHmm}`;

  const { bundle, explicitISO } = await resolveBestServiceReportBundle({
    data,
    queryText: params.queryText,
    vnNow,
    syncModeLabel,
  });

  const opsDateISO = explicitISO || vnNow.dateISO;
  const opsDateVN = formatDateISOToVN(opsDateISO);
  const opsWeekday = getVNWeekdayLabel(opsDateISO);
  const opsIsToday = opsDateISO === vnNow.dateISO;

  // Operational data
  const { activeStaff, activeLeaveRequests, activeAttendanceLeaveRequests } = getActiveStaffAndLeaves(data);
  const certAlerts = scanStaffCertificateAlertsForDate(activeStaff, opsDateISO, 30);
  const dutyList = collectOnDutyForDate(data.shifts, opsDateISO);
  const leaveList = collectLeaveForDate(
    activeLeaveRequests,
    data.shifts,
    opsDateISO,
    activeAttendanceLeaveRequests,
    data.staffProfiles
  );
  const pendingLeaves = collectUnifiedPendingLeaves(
    activeLeaveRequests,
    activeAttendanceLeaveRequests
  );

  const eqScan = scanEquipmentAlertsForDate(data.equipment, opsDateISO, 30);
  const eqExpiredComplianceCount = eqScan.expiringAlerts.filter((e) => e.daysRemaining < 0).length;

  const rooms = data.rooms || [];
  const overloadedRooms = rooms
    .filter((r) => r.utilizationRate >= 85 || r.status === "Quá tải")
    .sort((a, b) => (b.utilizationRate || 0) - (a.utilizationRate || 0));
  const maintenanceRooms = rooms.filter(
    (r) => r.status === "Bảo trì" || r.status === "Tạm nghỉ" || r.status === "Tạm ngưng"
  );
  const activeRoomsCount = rooms.filter(
    (r) => r.status === "Đang hoạt động" || r.status === "Quá tải"
  ).length;

  const openTasks = data.tasks.filter(
    (t) => t && t.status !== "Đã hoàn thành" && t.status !== "Hủy"
  );
  const completedOps = data.tasks.filter((t) => {
    if (!t || t.status !== "Đã hoàn thành") return false;
    const upd = String(t.updatedDate || "").trim().slice(0, 10);
    const due = String(t.dueDate || "").trim().slice(0, 10);
    return upd === opsDateISO || due === opsDateISO;
  });
  const tasksOverdue = openTasks
    .filter((t) => {
      const d = String(t.dueDate || "").trim().slice(0, 10);
      return Boolean(d) && d < opsDateISO;
    })
    .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
  const tasksDueToday = openTasks
    .filter((t) => String(t.dueDate || "").trim().slice(0, 10) === opsDateISO)
    .sort((a, b) => priorityScore(a.priority) - priorityScore(b.priority));
  const tasksAdvanceNotice = openTasks
    .filter((t) => isTaskInAdvanceNoticeWindow(t, opsDateISO))
    .sort((a, b) => {
      const dDiff = String(a.dueDate || "").localeCompare(String(b.dueDate || ""));
      if (dDiff !== 0) return dDiff;
      return priorityScore(a.priority) - priorityScore(b.priority);
    });
  const advanceNoticeIds = new Set(tasksAdvanceNotice.map((t) => t.id));
  const tasksUrgentOther = openTasks
    .filter((t) => {
      if (advanceNoticeIds.has(t.id)) return false;
      const d = String(t.dueDate || "").trim().slice(0, 10);
      return (!d || d > opsDateISO) && (t.priority === "Khẩn cấp" || t.priority === "Cao");
    })
    .sort((a, b) => priorityScore(a.priority) - priorityScore(b.priority));

  const meetingsOnDate = collectMeetingsForDate(data.meetings, data.meetingItems, opsDateISO);
  const upcomingMeetings: Array<{ dateVN: string; title: string; time: string; location: string }> = [];
  for (let delta = 1; delta <= 2; delta++) {
    const dIso = offsetDateISO(opsDateISO, delta);
    const list = collectMeetingsForDate(data.meetings, data.meetingItems, dIso);
    for (const m of list) {
      upcomingMeetings.push({
        dateVN: formatShortDM(dIso),
        title: m.title,
        time: m.time,
        location: m.location,
      });
    }
  }

  const { summary, prevSummary, mtdStats, hasPrevBaseline, bhPct, ndPct } = bundle;
  const lines: string[] = [];

  // Header
  lines.push(`📋 **BÁO CÁO GIAO BAN CHI TIẾT & ĐÁNH GIÁ TOÀN KHOA CLS**`);
  lines.push(
    `📅 Số liệu kỹ thuật: **${bundle.dateVN}** (${bundle.weekday}) · Điều hành: **${opsDateVN}** (${opsWeekday})`
  );
  lines.push(`👤 Đồng bộ từ: ${bundle.syncOriginLabel}`);
  lines.push(`━━━━━━━━━━━━━━━━━━━━━━`);

  // SECTION 1: Detailed Service Metrics
  lines.push(`📊 **1. CHI TIẾT SỐ LIỆU DỊCH VỤ KỸ THUẬT**`);
  if (summary.totalCases === 0 && !hasPrevBaseline) {
    lines.push(`⚠️ Chưa ghi nhận số ca nào cho ngày **${bundle.dateVN}** (Tháng ${bundle.monthNum}/${bundle.year}).`);
  } else {
    bundle.activeCategories.forEach((catName) => {
      const curCat = summary.byCategoryMap.get(catName) || {
        category: catName,
        bh: 0,
        nd: 0,
        total: 0,
      };
      const prevCat = prevSummary.byCategoryMap.get(catName);
      const { icon, title } = formatCategoryHeader(catName);
      let catDeltaBadge = "";
      if (hasPrevBaseline && prevCat && prevCat.total > 0) {
        const diff = curCat.total - prevCat.total;
        const pct = ((diff / prevCat.total) * 100).toFixed(1);
        catDeltaBadge = ` · ${diff >= 0 ? "+" : ""}${pct}%`;
      }
      lines.push(
        `${icon} **${title} (Tổng: ${curCat.total.toLocaleString("vi-VN")} ca${catDeltaBadge})**`
      );

      const catServices = bundle.allMergedServices.filter(
        (s) => s.category === catName && (s.curTotal > 0 || s.isLt)
      );
      catServices.forEach((svc) => {
        const bhPart = svc.curBh > 0 ? `BH: ${svc.curBh.toLocaleString("vi-VN")}` : "";
        const ndPart = svc.curNd > 0 ? `ND: ${svc.curNd.toLocaleString("vi-VN")}` : "";
        const breakdownList = [bhPart, ndPart].filter(Boolean);
        const breakdownTxt = breakdownList.length > 0 ? ` (${breakdownList.join(", ")})` : "";
        const ltSuffix = svc.isLt ? " [LT]" : "";
        lines.push(
          `• ${svc.name}${ltSuffix}: **${svc.curTotal.toLocaleString("vi-VN")} ca**${breakdownTxt}`
        );
      });
    });

    const totalPctDeltaText = formatComparisonDelta(
      summary.totalCases,
      prevSummary.totalCases,
      hasPrevBaseline
    );
    lines.push(
      `📈 **TỔNG CỘNG TOÀN KHOA: ${summary.totalCases.toLocaleString("vi-VN")} ca**${
        bundle.activeServicesCount > 0 ? ` (${bundle.activeServicesCount} dịch vụ kỹ thuật)` : ""
      }`
    );
    lines.push(`• So với ngày hôm trước (${bundle.prevDateVN}): ${totalPctDeltaText}`);
    lines.push(
      `• Cơ cấu thanh toán: BHYT **${summary.totalBh.toLocaleString(
        "vi-VN"
      )} ca** (${bhPct}%) · Ngoài định mức / DV **${summary.totalNd.toLocaleString(
        "vi-VN"
      )} ca** (${ndPct}%)`
    );
    if (mtdStats.monthTotal > 0) {
      const mtdDeltaTxt =
        mtdStats.avgPerDay > 0
          ? (() => {
              const d = summary.totalCases - mtdStats.avgPerDay;
              const p = ((d / mtdStats.avgPerDay) * 100).toFixed(1);
              return ` (${d >= 0 ? "+" : ""}${p}% so với TB tháng)`;
            })()
          : "";
      lines.push(
        `• Lũy kế Tháng ${bundle.monthNum}/${bundle.year}: **${mtdStats.monthTotal.toLocaleString(
          "vi-VN"
        )} ca** (${mtdStats.activeDays} ngày · TB **${mtdStats.avgPerDay.toLocaleString(
          "vi-VN"
        )} ca/ngày**)${mtdDeltaTxt}`
      );
    }

    if (hasPrevBaseline) {
      const topMoversUp = bundle.allMergedServices
        .filter((s) => s.curTotal - s.prevTotal > 0 && s.prevTotal > 0)
        .sort((a, b) => b.curTotal - b.prevTotal - (a.curTotal - a.prevTotal))
        .slice(0, 3);
      const topMoversDown = bundle.allMergedServices
        .filter((s) => s.curTotal - s.prevTotal < 0 && s.prevTotal > 0)
        .sort((a, b) => a.curTotal - a.prevTotal - (b.curTotal - b.prevTotal))
        .slice(0, 3);
      if (topMoversUp.length > 0) {
        lines.push(
          `• Biến động tăng nổi bật: ${topMoversUp
            .map((s) => `${s.name} (+${s.curTotal - s.prevTotal})`)
            .join(", ")}`
        );
      }
      if (topMoversDown.length > 0) {
        lines.push(
          `• Biến động giảm đáng chú ý: ${topMoversDown
            .map((s) => `${s.name} (${s.curTotal - s.prevTotal})`)
            .join(", ")}`
        );
      }
    }
  }

  lines.push("");

  // SECTION 2: Rooms & Capacity
  lines.push(
    `🏥 **2. PHÒNG CHUYÊN MÔN & CÔNG SUẤT (${rooms.length} phòng · ${activeRoomsCount} đang hoạt động)**`
  );
  if (rooms.length === 0) {
    lines.push(`• Chưa ghi nhận danh sách phòng chuyên môn trong hệ thống.`);
  } else {
    if (overloadedRooms.length > 0) {
      lines.push(`• 🔥 **Phòng tải cao / quá tải (${overloadedRooms.length}):**`);
      overloadedRooms.slice(0, 6).forEach((r) => {
        lines.push(
          `  - **${r.name}** (${r.code}): ${r.currentDayCases}/${r.maxCapacityCasesPerDay} ca (**${r.utilizationRate}%** · ${r.status}) — PT: _${
            r.managerInCharge || "Chưa gán"
          }_`
        );
      });
    }
    if (maintenanceRooms.length > 0) {
      lines.push(`• 🔧 **Phòng bảo trì / tạm ngưng (${maintenanceRooms.length}):**`);
      maintenanceRooms.slice(0, 5).forEach((r) => {
        lines.push(`  - **${r.name}** (${r.code}): ${r.status} — PT: _${r.managerInCharge || "Chưa gán"}_`);
      });
    }
    if (overloadedRooms.length === 0 && maintenanceRooms.length === 0) {
      const topBusyRooms = [...rooms]
        .sort((a, b) => (b.utilizationRate || 0) - (a.utilizationRate || 0))
        .slice(0, 4);
      lines.push(
        `• ✅ Các phòng đều vận hành trong ngưỡng an toàn (<85% công suất). Cao nhất: ${topBusyRooms
          .map((r) => `${r.name} (${r.utilizationRate}%)`)
          .join(", ")}.`
      );
    }
  }

  lines.push("");

  // SECTION 3: Equipment & Compliance
  lines.push(
    `🛠️ **3. THIẾT BỊ Y TẾ & KIỂM ĐỊNH (${data.equipment.length} máy · ${eqScan.brokenOrLocked.length} sự cố/khóa · ${eqScan.expiringAlerts.length} mốc ≤30 ngày)**`
  );
  if (data.equipment.length === 0) {
    lines.push(`• Chưa có dữ liệu máy móc trong hệ thống.`);
  } else {
    if (eqScan.brokenOrLocked.length > 0) {
      lines.push(`• ⚠️ **Máy đang khóa an toàn / sự cố / bảo trì (${eqScan.brokenOrLocked.length}):**`);
      eqScan.brokenOrLocked.slice(0, 8).forEach((eq, idx) => {
        const reason = eq.lockoutReason ? ` (${eq.lockoutReason})` : "";
        lines.push(
          `  ${idx + 1}. **${eq.name}** (${eq.code} · ${eq.room}) — ${
            eq.isLockedOut ? "ĐANG KHÓA AN TOÀN" : eq.status
          }${reason}`
        );
      });
    }
    if (eqScan.expiringAlerts.length > 0) {
      lines.push(`• 🔔 **Mốc hết hạn kiểm định / ATBX / bảo trì ≤30 ngày (${eqScan.expiringAlerts.length}):**`);
      eqScan.expiringAlerts.slice(0, 10).forEach((a, idx) => {
        const icon = a.daysRemaining < 0 ? "🔴" : a.daysRemaining <= 7 ? "🟠" : "🟡";
        lines.push(
          `  ${idx + 1}. ${icon} **${a.equipmentName}** (${a.equipmentCode}) — ${
            a.trackLabel
          }: ${formatDateISOToVN(a.expiryDateISO)} (${formatExpiryDeltaLabel(a.daysRemaining)}) · PT: ${
            a.technician
          }`
        );
      });
      if (eqScan.expiringAlerts.length > 10) {
        lines.push(`  _... và ${eqScan.expiringAlerts.length - 10} mốc khác._`);
      }
    }
    if (eqScan.brokenOrLocked.length === 0 && eqScan.expiringAlerts.length === 0) {
      lines.push(`• ✅ Tất cả ${data.equipment.length} thiết bị hoạt động tốt và còn hạn kiểm định >30 ngày.`);
    }
  }

  lines.push("");

  // SECTION 4: HR, Duty Roster, Leave & Certificates
  lines.push(
    `👥 **4. NHÂN SỰ, LỊCH TRỰC & NGHỈ PHÉP (${opsDateVN} · ${activeStaff.length} nhân sự hoạt động)**`
  );
  lines.push(`• **Lịch trực & phân ca (${dutyList.length} lượt phân công):**`);
  if (dutyList.length > 0) {
    dutyList.slice(0, 15).forEach((sh, idx) => {
      const name = sh.userName || sh.assignedUserName || "Chưa rõ";
      const timeStr =
        sh.startTime && sh.endTime
          ? `${sh.startTime}–${sh.endTime}`
          : sh.shiftTime || sh.shiftName || sh.workType || "Trong ca";
      const place = formatUniqueUnitLabel([sh.room || sh.roomLocation, sh.machine], " / ");
      lines.push(
        `  ${idx + 1}. **${name}** (${sh.workType || "Ca trực"} · ${timeStr})${
          place ? ` — ${place}` : ""
        }`
      );
    });
    if (dutyList.length > 15) {
      lines.push(`  _... và ${dutyList.length - 15} lượt phân ca khác._`);
    }
  } else {
    lines.push(`  - Chưa ghi nhận lịch trực ngày ${opsDateVN}.`);
  }

  lines.push(`• **Nhân sự đăng ký nghỉ ngày ${opsDateVN} (kế hoạch lịch tuần: ${leaveList.length} người):**`);
  if (leaveList.length > 0) {
    leaveList.forEach((l, idx) => {
      const subText = l.substitute ? ` · Thay ca: ${l.substitute}` : " · ⚠️ Chưa ghi nhận người thay";
      lines.push(`  ${idx + 1}. **${l.name}** — ${l.detail} [${l.statusLabel}]${subText}`);
    });
  } else {
    lines.push(`  - ✅ Đầy đủ quân số, không có nhân sự nghỉ ngày ${opsDateVN}.`);
  }

  if (pendingLeaves.length > 0) {
    lines.push(`• ⏳ **Đơn xin nghỉ đang chờ duyệt (${pendingLeaves.length} đơn):**`);
    pendingLeaves.slice(0, 5).forEach((pl) => {
      lines.push(
        `  - **${pl.userName}** — ${pl.leaveType} (${formatShortDM(pl.startDate)}–${formatShortDM(
          pl.endDate
        )})`
      );
    });
  }

  if (certAlerts.length > 0) {
    lines.push(`• 🪪 **Chứng chỉ nhân sự sắp/đã hết hạn ≤30 ngày (${certAlerts.length}):**`);
    certAlerts.slice(0, 5).forEach((c) => {
      const icon = c.daysRemaining < 0 ? "🔴" : "🟠";
      lines.push(
        `  - ${icon} **${c.staffName}** — ${c.certName} (${formatExpiryDeltaLabel(c.daysRemaining)})`
      );
    });
  }

  lines.push("");

  // SECTION 5: Tasks & Meetings
  lines.push(
    `📋 **5. CÔNG VIỆC & LỊCH HỌP (${openTasks.length} việc mở · ${completedOps.length} xong ${
      opsIsToday ? "hôm nay" : opsDateVN
    })**`
  );
  if (tasksOverdue.length > 0) {
    lines.push(`• 🔴 **Công việc quá hạn (${tasksOverdue.length}):**`);
    tasksOverdue.slice(0, 8).forEach((t, idx) => {
      const lateDays = Math.abs(diffDaysBetweenISO(t.dueDate, opsDateISO) || 0);
      lines.push(
        `  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_ (Hạn ${formatDateISOToVN(
          t.dueDate
        )}, trễ ${lateDays} ngày · ${t.status})`
      );
    });
    if (tasksOverdue.length > 8) {
      lines.push(`  _... và ${tasksOverdue.length - 8} việc quá hạn khác._`);
    }
  }
  if (tasksDueToday.length > 0) {
    lines.push(`• 🟠 **Công việc đến hạn ngày ${opsDateVN} (${tasksDueToday.length}):**`);
    tasksDueToday.slice(0, 8).forEach((t, idx) => {
      lines.push(
        `  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_ (${t.status})`
      );
    });
  }
  if (tasksAdvanceNotice.length > 0) {
    lines.push(`• 🔔 **Công việc trong thời hạn báo trước (${tasksAdvanceNotice.length}):**`);
    tasksAdvanceNotice.slice(0, 6).forEach((t, idx) => {
      const remainDays = diffDaysBetweenISO(opsDateISO, t.dueDate) || 0;
      const advDays = normalizeAdvanceNoticeDays(t.advanceNoticeDays);
      const recBadge = formatTaskRecurrenceBadge(t.recurrence, t.recurrenceInterval);
      const recNote = recBadge ? ` · 🔁 ${recBadge}` : "";
      lines.push(
        `  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_ (Hạn ${formatShortDM(
          t.dueDate
        )}, còn ${remainDays} ngày · báo trước ${advDays} ngày${recNote})`
      );
    });
  }
  if (tasksUrgentOther.length > 0) {
    lines.push(`• ⚡ **Việc ưu tiên Cao/Khẩn cấp hạn sắp tới (${tasksUrgentOther.length}):**`);
    tasksUrgentOther.slice(0, 5).forEach((t, idx) => {
      lines.push(
        `  ${idx + 1}. [${t.priority}] ${t.title} — _${t.assignee || "Chưa gán"}_ (Hạn ${formatShortDM(
          t.dueDate
        )})`
      );
    });
  }
  if (openTasks.length === 0) {
    lines.push(`• ✅ Hiện không có công việc tồn đọng hoặc quá hạn.`);
  } else if (
    tasksOverdue.length === 0 &&
    tasksDueToday.length === 0 &&
    tasksAdvanceNotice.length === 0 &&
    tasksUrgentOther.length === 0
  ) {
    lines.push(`• ✅ Không có việc quá hạn hay đến hạn trong ngày; còn ${openTasks.length} việc hạn sau ${opsDateVN}.`);
  }

  if (meetingsOnDate.length > 0) {
    lines.push(`• 📅 **Lịch họp ngày ${opsDateVN} (${meetingsOnDate.length}):**`);
    meetingsOnDate.slice(0, 6).forEach((m) => {
      lines.push(
        `  - ${m.time}: **${m.title}** (${m.location}${m.chair ? ` · Chủ trì: ${m.chair}` : ""})`
      );
    });
  } else {
    lines.push(`• 📅 **Lịch họp ngày ${opsDateVN}:** Không có cuộc họp lên lịch.`);
  }
  if (upcomingMeetings.length > 0) {
    lines.push(
      `• 🗓️ Lịch họp 2 ngày tới: ${upcomingMeetings
        .slice(0, 4)
        .map((m) => `${m.dateVN} ${m.time} (${m.title})`)
        .join("; ")}`
    );
  }

  lines.push("");
  lines.push(`━━━━━━━━━━━━━━━━━━━━━━`);

  // SECTION 6: Comprehensive evaluation across ALL sections
  const deterministicEvalLines = buildDeterministicComprehensiveEvaluation({
    caseDateVN: bundle.dateVN,
    prevDateVN: bundle.prevDateVN,
    opsDateVN,
    opsIsToday,
    bundle,
    roomsTotal: rooms.length,
    overloadedRooms,
    maintenanceRooms,
    eqTotal: data.equipment.length,
    eqBrokenCount: eqScan.brokenOrLocked.length,
    eqExpiringCount: eqScan.expiringAlerts.length,
    eqExpiredComplianceCount,
    activeStaffCount: activeStaff.length,
    dutyCount: dutyList.length,
    leaveList,
    pendingLeavesCount: pendingLeaves.length,
    certAlertCount: certAlerts.length,
    openTasksCount: openTasks.length,
    overdueTasksCount: tasksOverdue.length,
    dueTodayTasksCount: tasksDueToday.length,
    urgentTasksCount: tasksUrgentOther.length,
    completedOpsCount: completedOps.length,
    meetingsCount: meetingsOnDate.length,
  });

  // Compact verified facts snapshot for AI evaluation
  const digestForEval = lines.join("\n").slice(0, 7500);
  const evalResult = await generateGeminiBriefingEvaluation(
    digestForEval,
    deterministicEvalLines
  );

  lines.push(`🧠 **6. ĐÁNH GIÁ TỔNG HỢP TẤT CẢ CÁC NỘI DUNG & KHUYẾN NGHỊ ĐIỀU HÀNH**`);
  evalResult.lines.forEach((el) => lines.push(el));

  const inAppSummary = `${bundle.preview.inAppSummary} Phòng: ${overloadedRooms.length}/${rooms.length} tải cao. Máy: ${eqScan.brokenOrLocked.length} sự cố, ${eqScan.expiringAlerts.length} mốc ≤30 ngày. Trực ${dutyList.length}, nghỉ ${leaveList.length}, việc mở ${openTasks.length} (${tasksOverdue.length} quá hạn).`;

  return {
    ruleId: "morning_0700",
    ruleName: "Giao ban Toàn diện Khoa CLS",
    targetDateVN: bundle.targetISO,
    generatedAtVN: vnNow.dateTimeVN,
    title: `Báo cáo giao ban chi tiết toàn khoa (${bundle.dateVN})`,
    telegramMarkdown: lines.join("\n"),
    inAppSummary,
    stats: [
      {
        label: `Tổng ca (${formatShortDM(bundle.targetISO)})`,
        value: `${summary.totalCases.toLocaleString("vi-VN")} ca`,
        tone: summary.totalCases > 0 ? "good" : "warn",
      },
      {
        label: "Thiết bị / Phòng",
        value: `${eqScan.brokenOrLocked.length} sự cố · ${overloadedRooms.length} phòng nóng`,
        tone:
          eqScan.brokenOrLocked.length > 0 || overloadedRooms.length > 0
            ? "danger"
            : eqScan.expiringAlerts.length > 0
            ? "warn"
            : "good",
      },
      {
        label: "Trực / Nghỉ phép",
        value: `${dutyList.length} trực · ${leaveList.length} nghỉ`,
        tone: "neutral",
      },
      {
        label: "Công việc mở",
        value: `${openTasks.length} việc (${tasksOverdue.length} trễ)`,
        tone: tasksOverdue.length > 0 ? "danger" : openTasks.length > 0 ? "warn" : "good",
      },
    ],
    dataSourceNotes: Array.from(
      new Set([
        ...bundle.preview.dataSourceNotes,
        evalResult.usedAi ? "Đánh giá tổng hợp AI" : "Đánh giá tổng hợp tự động",
      ])
    ),
  };
}

function parseExplicitBriefingDateISO(queryText: string, vnNow: ReturnType<typeof getVNNowParts>): string | null {
  const clean = String(queryText || "").trim();
  const norm = clean
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();

  if (/\bhom kia\b/.test(norm)) return offsetDateISO(vnNow.dateISO, -2);
  if (/\bhom qua\b/.test(norm)) return offsetDateISO(vnNow.dateISO, -1);
  if (/\bhom nay\b/.test(norm)) return vnNow.dateISO;

  const fullMatch = norm.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/);
  if (fullMatch) {
    const d = Math.min(31, Math.max(1, parseInt(fullMatch[1], 10)));
    const m = Math.min(12, Math.max(1, parseInt(fullMatch[2], 10)));
    const y = parseInt(fullMatch[3], 10);
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  const dmMatch = norm.match(/\b(\d{1,2})[\/\-](\d{1,2})\b/);
  if (dmMatch) {
    const d = Math.min(31, Math.max(1, parseInt(dmMatch[1], 10)));
    const m = Math.min(12, Math.max(1, parseInt(dmMatch[2], 10)));
    return `${vnNow.year}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  const dayOnlyMatch = norm.match(/\bngay\s+(\d{1,2})\b/);
  if (dayOnlyMatch) {
    const d = Math.min(31, Math.max(1, parseInt(dayOnlyMatch[1], 10)));
    return `${vnNow.year}-${String(vnNow.month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  return null;
}

export async function generateInteractiveBriefingReport(params: {
  queryText?: string;
  liveContext?: any;
}): Promise<ScheduledAlertPreviewResult> {
  return generateFullBriefingReport(params);
}

export async function executeScheduledAlertRule(params: {
  rule: ScheduledAlertRuleConfig;
  triggerMode: "auto_schedule" | "manual_test" | "manual_retry";
  targetDateVN?: string;
  liveContext?: any;
  channelOverride?: ScheduledAlertChannel;
  customChatId?: string;
  retryCount?: number;
  retryOfId?: string;
  skipTelegramIfAlreadySent?: boolean;
}): Promise<{
  historyItem: ScheduledAlertHistoryItem;
  preview: ScheduledAlertPreviewResult;
}> {
  const vnNow = getVNNowParts(new Date(), params.rule.timezone || VN_TIMEZONE);
  if (params.liveContext?.settings && typeof params.liveContext.settings === "object") {
    await mergeSheetConfigIntoSettingsDbIfMissing(params.liveContext.settings);
  }

  const targetDateKey = params.targetDateVN || vnNow.dateISO;
  const executionKey = `${params.rule.id}:${targetDateKey}:${params.rule.timeHHmm}`;
  const scheduledAtVN = `${formatDateISOToVN(targetDateKey)} ${params.rule.timeHHmm}`;
  const runId = `RUN-${params.rule.id}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;

  // Step 1: ALWAYS update & sync data from PostgreSQL + Google Sheet BEFORE building and sending report
  const initialData = await resolveHospitalDataset(params.liveContext, true);
  const deliveryCfgInit = telegramManager.getDeliveryConfig();

  const effectiveTokenInit =
    String(initialData.settings.telegramBotToken || "").trim() || deliveryCfgInit.botToken;
  const effectiveChatIdInit = String(
    params.customChatId ||
      params.rule.customChatId ||
      initialData.settings.defaultTelegramChatId ||
      deliveryCfgInit.defaultChatId ||
      ""
  ).trim();
  const recipientLabel =
    params.rule.recipientLabel ||
    (effectiveChatIdInit ? `Telegram (${effectiveChatIdInit})` : "Toàn Khoa CLS");

  // Guard 1: On auto_schedule, NEVER dispatch empty/false-alarm Telegram reports when PostgreSQL failed or instance is unlinked
  if (params.triggerMode === "auto_schedule") {
    if (initialData.dbConfigured && !initialData.dbReachable) {
      const errMsg =
        "PostgreSQL tạm thời không phản hồi khi chuẩn bị gửi báo cáo tự động; hủy gửi tin rỗng và tự động thử lại.";
      console.warn(`[ScheduledAlerts] ${errMsg}`);
      const failedPreview: ScheduledAlertPreviewResult = {
        ruleId: params.rule.id,
        ruleName: params.rule.name,
        targetDateVN: targetDateKey,
        generatedAtVN: vnNow.dateTimeVN,
        title: params.rule.name,
        telegramMarkdown: "",
        inAppSummary: errMsg,
        stats: [],
        dataSourceNotes: [],
      };
      const historyItem: ScheduledAlertHistoryItem = {
        id: runId,
        executionKey,
        ruleId: params.rule.id,
        ruleName: params.rule.name,
        targetDateVN: failedPreview.targetDateVN,
        scheduledAtVN,
        triggeredAt: vnNow.dateTimeVN,
        triggerMode: params.triggerMode,
        status: (params.retryCount || 0) < 3 ? "retrying" : "error",
        telegramSent: false,
        inAppSaved: false,
        recipient: recipientLabel,
        messageCount: 0,
        retryCount: params.retryCount || 0,
        retryOfId: params.retryOfId,
        summary: errMsg,
        errorMessage: errMsg,
        hostLabel: deliveryCfgInit.hostLabel,
      };
      return { historyItem, preview: failedPreview };
    }

    const hasAnyHospitalState =
      initialData.dbConfigured ||
      Boolean(initialData.liveContext?.settings) ||
      initialData.equipment.length > 0 ||
      initialData.tasks.length > 0;
    if (!hasAnyHospitalState) {
      const errMsg =
        "Phiên bản máy chủ chưa liên kết PostgreSQL (EXTERNAL_DATABASE_URL) và chưa có dữ liệu trình duyệt nên không tự phát báo cáo.";
      console.warn(`[ScheduledAlerts] ${errMsg}`);
      const skippedPreview: ScheduledAlertPreviewResult = {
        ruleId: params.rule.id,
        ruleName: params.rule.name,
        targetDateVN: targetDateKey,
        generatedAtVN: vnNow.dateTimeVN,
        title: params.rule.name,
        telegramMarkdown: "",
        inAppSummary: errMsg,
        stats: [],
        dataSourceNotes: [],
      };
      const historyItem: ScheduledAlertHistoryItem = {
        id: runId,
        executionKey,
        ruleId: params.rule.id,
        ruleName: params.rule.name,
        targetDateVN: skippedPreview.targetDateVN,
        scheduledAtVN,
        triggeredAt: vnNow.dateTimeVN,
        triggerMode: params.triggerMode,
        status: "skipped",
        telegramSent: false,
        inAppSaved: false,
        recipient: recipientLabel,
        messageCount: 0,
        retryCount: params.retryCount || 0,
        retryOfId: params.retryOfId,
        summary: errMsg,
        errorMessage: errMsg,
        hostLabel: deliveryCfgInit.hostLabel,
      };
      return { historyItem, preview: skippedPreview };
    }
  }

  // Persist initial 'processing' status row
  await appendScheduledAlertHistoryToDb({
    id: runId,
    executionKey,
    ruleId: params.rule.id,
    ruleName: params.rule.name,
    targetDateVN: targetDateKey,
    scheduledAtVN,
    triggeredAt: vnNow.dateTimeVN,
    triggerMode: params.triggerMode,
    status: "processing",
    telegramSent: Boolean(params.skipTelegramIfAlreadySent),
    inAppSaved: false,
    recipient: recipientLabel,
    messageCount: 0,
    retryCount: params.retryCount || 0,
    retryOfId: params.retryOfId,
    summary: `Đang tổng hợp dữ liệu và chuẩn bị gửi ${params.rule.name}...`,
    hostLabel: deliveryCfgInit.hostLabel,
  });

  const isServiceRule =
    params.rule.id === "noon_services_1245" || params.rule.id === "noon_services_1302";
  const preSendExtraIso = isServiceRule ? params.targetDateVN || vnNow.dateISO : undefined;

  const preSyncSummary = await syncRecentThreeDaysFromSheetForServer(initialData.settings, {
    extraDateISO: preSendExtraIso,
    actorLabel:
      params.triggerMode === "auto_schedule"
        ? `Tự động cập nhật trước giờ phát ${params.rule.timeHHmm}`
        : `Cập nhật trước khi gửi báo cáo (${params.rule.name})`,
    recordHistoryAlways: isServiceRule,
  });

  // Reload fresh dataset after sync so any updated DB/Sheet numbers reflect immediately
  const data = await resolveHospitalDataset(params.liveContext, true);
  const channel = params.channelOverride || params.rule.channel;

  const preview = await generateRulePreview({
    ruleId: params.rule.id,
    targetDateVN: params.targetDateVN,
    equipmentWarningDays: params.rule.equipmentWarningDays,
    timeHHmmOverride: params.rule.timeHHmm,
    liveContext: params.liveContext,
    allowPersistSheetSync: !isServiceRule || !preSyncSummary.sheetReachable,
    saveServiceSnapshot: params.rule.id === "noon_services_1245",
    allowGlobalContextMutation: true,
  });

  const criticalYearIssues = preSyncSummary.yearIssues.filter(
    (i) => i.reason === "missing_year_link" || i.reason === "year_mismatch"
  );

  if (criticalYearIssues.length > 0) {
    preview.dataSourceNotes = Array.from(
      new Set([
        ...preview.dataSourceNotes,
        ...criticalYearIssues.map((i) => i.message),
      ])
    );

    // Gửi thông báo In-App một lần/ngày/năm/lý do để quản trị viên biết cần cập nhật liên kết năm mới
    for (const issue of criticalYearIssues) {
      if (shouldEmitServerYearIssueOncePerDay(serverYearIssueInAppNotified, vnNow.dateISO, issue)) {
        const yearAlertNotif: NotificationLog = {
          id: `YR-SHEET-${issue.year}-${Date.now().toString().slice(-6)}`,
          recipient: "Quản trị & Tổ Thống kê CLS",
          targetAddress: "In-App / Cấu hình hệ thống",
          title:
            issue.reason === "year_mismatch"
              ? `Sai năm liên kết Google Sheet (Năm ${issue.year})`
              : `Cần cập nhật liên kết Google Sheet Năm ${issue.year}`,
          content: issue.message,
          channel: "In-App",
          status: "Đã gửi",
          sentAt: vnNow.dateTimeLog,
        };
        await appendSystemNotificationToDb(yearAlertNotif).catch(() => {});
      }
    }
  } else if (
    preSyncSummary.sheetConfigured &&
    (preSyncSummary.updatedFromSheetCount > 0 || preSyncSummary.autoWrittenCount > 0)
  ) {
    preview.dataSourceNotes = Array.from(
      new Set([
        ...preview.dataSourceNotes,
        `Đã đồng bộ trước khi gửi: ghi đè ${preSyncSummary.updatedFromSheetCount} mục & ghi mới ${preSyncSummary.autoWrittenCount} ô từ Google Sheet`,
      ])
    );
  }

  // Hydrate Telegram delivery config from Postgres on cold boot if needed
  let deliveryCfg = telegramManager.getDeliveryConfig();
  if (!deliveryCfg.botToken) {
    const storedTg = await loadStoredTelegramSettingsFromDb().catch(() => null);
    if (storedTg?.botToken) {
      telegramManager.configure(storedTg, false);
      deliveryCfg = telegramManager.getDeliveryConfig();
    }
  }

  const effectiveToken =
    String(data.settings.telegramBotToken || "").trim() || deliveryCfg.botToken || effectiveTokenInit;
  const effectiveChatId = String(
    params.customChatId ||
      params.rule.customChatId ||
      data.settings.defaultTelegramChatId ||
      deliveryCfg.defaultChatId ||
      effectiveChatIdInit ||
      ""
  ).trim();

  const wantsTelegram = channel === "telegram_and_inapp" || channel === "telegram";
  const wantsInApp = channel === "telegram_and_inapp" || channel === "inapp";

  let telegramSent = Boolean(params.skipTelegramIfAlreadySent);
  let messageCount = 0;
  let inAppSaved = false;
  const errors: string[] = [];

  if (wantsTelegram && !params.skipTelegramIfAlreadySent) {
    if (!effectiveToken || !effectiveChatId) {
      errors.push("Chưa cấu hình Telegram Bot Token hoặc Default Chat ID");
    } else {
      try {
        const sendRes = await telegramManager.sendMessage(
          effectiveChatId,
          preview.telegramMarkdown,
          effectiveToken
        );
        telegramSent = true;
        messageCount = sendRes?.messageCount || 1;
      } catch (err: any) {
        errors.push(`Lỗi Telegram: ${err?.message || "Không thể gửi tin nhắn"}`);
      }
    }
  }

  // Nếu không phải báo cáo số ca (vd: nhắc việc/trực) hoặc gửi Telegram không kèm cảnh báo,
  // gửi thêm 1 cảnh báo ngắn gọn 1 lần/ngày qua Telegram khi chuyển sang năm mới bị thiếu/sai link Sheet.
  if (
    criticalYearIssues.length > 0 &&
    !isServiceRule &&
    effectiveToken &&
    effectiveChatId &&
    params.triggerMode === "auto_schedule"
  ) {
    for (const issue of criticalYearIssues) {
      if (shouldEmitServerYearIssueOncePerDay(serverYearIssueTelegramNotified, vnNow.dateISO, issue)) {
        const tgAlert = [
          `🚨 **CẢNH BÁO TỰ ĐỘNG CẬP NHẬT SỐ LIỆU — NĂM ${issue.year}**`,
          `• ${issue.message}`,
        ].join("\n");
        await telegramManager.sendMessage(effectiveChatId, tgAlert, effectiveToken).catch(() => {});
      }
    }
  }

  if (wantsInApp) {
    const notif: NotificationLog = {
      id: `AUTO-${params.rule.id.toUpperCase()}-${Date.now().toString().slice(-6)}`,
      recipient: params.rule.recipientLabel || "Toàn Khoa CLS",
      targetAddress: telegramSent ? `Telegram (${effectiveChatId}) + In-App` : "Hệ thống CLS WorkHub",
      title: `[Tự động ${params.rule.timeHHmm}] ${preview.title}`,
      content: preview.inAppSummary,
      channel: wantsTelegram && telegramSent ? "Telegram" : "In-App",
      status: "Đã gửi",
      sentAt: vnNow.dateTimeLog,
    };
    const savedDb = await appendSystemNotificationToDb(notif);
    inAppSaved = savedDb;
    if (!savedDb && !wantsTelegram) {
      errors.push("PostgreSQL chưa cấu hình nên không thể đẩy In-App từ server.");
    }
  }

  let status: ScheduledAlertHistoryItem["status"] = "success";
  if (errors.length > 0) {
    if (telegramSent || inAppSaved) {
      status = "partial";
    } else if (params.triggerMode === "auto_schedule" && (params.retryCount || 0) < 3) {
      status = "retrying";
    } else {
      status = "error";
    }
  }

  const historyItem: ScheduledAlertHistoryItem = {
    id: runId,
    executionKey,
    ruleId: params.rule.id,
    ruleName: params.rule.name,
    targetDateVN: preview.targetDateVN,
    scheduledAtVN,
    triggeredAt: vnNow.dateTimeVN,
    triggerMode: params.triggerMode,
    status,
    telegramSent,
    inAppSaved,
    recipient: recipientLabel,
    messageCount,
    retryCount: params.retryCount || 0,
    retryOfId: params.retryOfId,
    summary: preview.inAppSummary,
    errorMessage: errors.length > 0 ? errors.join(" | ") : undefined,
    hostLabel: deliveryCfg.hostLabel,
  };

  await appendScheduledAlertHistoryToDb(historyItem);

  return { historyItem, preview };
}

async function runSchedulerTick() {
  if (isTickRunning) return;
  isTickRunning = true;

  try {
    if (isActiveDbQuotaBlocked()) {
      return;
    }
    // Do not auto-dispatch scheduled reports from unlinked containers that have neither Postgres DB nor browser context
    if (!isPostgresConfigured() && !telegramManager.getLiveContext() && !cachedLiveContextSnapshot) {
      return;
    }

    // Ensure Telegram settings from Postgres are loaded before auto-dispatching
    if (!telegramManager.getDeliveryConfig().botToken) {
      const storedTg = await loadStoredTelegramSettingsFromDb().catch(() => null);
      if (storedTg?.botToken && storedTg.enabled) {
        telegramManager.configure(storedTg, false);
      }
    }

    const rules = await getActiveAlertRules();
    const deliveryCfg = telegramManager.getDeliveryConfig();

    for (const rule of rules) {
      if (!rule.enabled) continue;
      const vnNow = getVNNowParts(new Date(), rule.timezone || VN_TIMEZONE);
      pruneDailyAlertTrackers(vnNow.dateISO);

      if (!isRuleScheduledForWeekday(rule, vnNow.weekdayIndex)) continue;

      const targetMin = parseTimeHHmmToMinutes(rule.timeHHmm);
      if (targetMin === null) continue;

      const maxWindow = RULE_CATCHUP_WINDOW_MIN[rule.id] ?? 300;
      const diffMin = vnNow.minuteOfDay - targetMin;
      if (diffMin < 0 || diffMin > maxWindow) continue;

      const editSkipKey = `${rule.id}_${vnNow.dateISO}_${rule.timeHHmm}`;
      if (skippedPastEditKeys.has(editSkipKey)) continue;

      const executionKey = `${rule.id}:${vnNow.dateISO}:${rule.timeHHmm}`;
      if (await hasSuccessfulExecutionInDb(executionKey)) continue;

      const retryKey = `${rule.id}_${vnNow.dateISO}_${rule.timeHHmm}`;
      const retryInfo = failedRetryTracker.get(retryKey);
      if (retryInfo) {
        if (retryInfo.count >= 3 || Date.now() < retryInfo.nextRetryAtMs) {
          continue;
        }
      }

      const lockKeyDate = vnNow.dateISO;
      const claimed = await tryClaimDailyAlertLock(
        rule.id,
        lockKeyDate,
        rule.timeHHmm,
        deliveryCfg.hostLabel || "cls-server"
      );
      if (!claimed) continue;

      console.log(
        `[ScheduledAlerts] Triggering rule "${rule.id}" (${rule.timeHHmm} ${rule.timezone || VN_TIMEZONE}, now=${vnNow.timeHHmm}, lag=${diffMin}m)...`
      );
      const attemptCount = retryInfo?.count || 0;
      const result = await executeScheduledAlertRule({
        rule,
        triggerMode: "auto_schedule",
        retryCount: attemptCount,
      });

      if (result.historyItem.status === "error" || result.historyItem.status === "retrying") {
        // Release today's lock on failure and back off exponentially (30s, 2m, 5m — up to 3 retries)
        await releaseDailyAlertLock(rule.id, lockKeyDate, rule.timeHHmm);
        const nextCount = attemptCount + 1;
        const backoffMs = RETRY_BACKOFF_MS[Math.min(attemptCount, RETRY_BACKOFF_MS.length - 1)] || 120000;
        failedRetryTracker.set(retryKey, {
          count: nextCount,
          nextRetryAtMs: Date.now() + backoffMs,
        });
      } else {
        failedRetryTracker.delete(retryKey);
      }
    }
  } catch (err: any) {
    console.error("[ScheduledAlerts] Tick error:", err?.message || err);
  } finally {
    isTickRunning = false;
  }
}

export function triggerScheduledAlertsCatchUp() {
  void runSchedulerTick();
}

export function startScheduledAlertsEngine() {
  if (schedulerInterval) return;
  const vnNow = getVNNowParts();
  console.log(
    `[ScheduledAlerts] Engine started (VN time: ${vnNow.dateTimeVN} | Default schedules: 06:00, 11:30, 13:02, 17:00)`
  );
  // Allow startup Postgres & Telegram hydration to complete, then run catch-up check every 60 seconds
  setTimeout(() => {
    void runSchedulerTick();
  }, 15000).unref();
  schedulerInterval = setInterval(() => {
    void runSchedulerTick();
  }, 60000);
  schedulerInterval.unref();
}

export function stopScheduledAlertsEngine() {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
  }
}

function getReqHost(req: Request): string {
  const fwd = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = String(req.get("host") || "").trim();
  return fwd || host;
}

export function registerScheduledAlertRoutes(app: Express) {
  app.post("/api/alerts/heartbeat", requireAppAuth, async (req, res) => {
    try {
      telegramManager.updateHostLabel(getReqHost(req));
      const { liveContext } = req.body || {};
      if (liveContext && typeof liveContext === "object" && (await canSessionUpdateGlobalContext(req))) {
        cachedLiveContextSnapshot = liveContext;
        telegramManager.updateLiveContext(liveContext);
        if (liveContext.settings && typeof liveContext.settings === "object") {
          void mergeSheetConfigIntoSettingsDbIfMissing(liveContext.settings);
        }
      }
      triggerScheduledAlertsCatchUp();
      res.json({
        success: true,
        vnNow: getVNNowParts(),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Heartbeat failed"),
      });
    }
  });

  app.get("/api/alerts/schedule-status", requireAppAuth, async (req, res) => {
    try {
      telegramManager.updateHostLabel(getReqHost(req));
      triggerScheduledAlertsCatchUp();
      const vnNow = getVNNowParts();
      const [rules, history, buckets] = await Promise.all([
        getActiveAlertRules(),
        loadScheduledAlertHistoryFromDb(120),
        loadCloudBucketsForServer(["settings"]),
      ]);

      const settingsObj =
        Array.isArray(buckets.settings) && buckets.settings[0]
          ? (buckets.settings[0] as Partial<AppSettings>)
          : {};
      const delivery = telegramManager.getDeliveryConfig();
      const tgStatus = telegramManager.getStatus();
      const hasToken = Boolean(
        String(settingsObj.telegramBotToken || "").trim() || delivery.botToken
      );
      const defaultChatId =
        String(settingsObj.defaultTelegramChatId || "").trim() || delivery.defaultChatId || "";

      const nextRuns: Record<string, string> = {};
      for (const r of rules) {
        nextRuns[r.id] = computeNextRunAtVN(r);
      }

      res.json({
        success: true,
        data: {
          vnNow,
          rules,
          nextRuns,
          history,
          telegramConfigured: hasToken && Boolean(defaultChatId),
          hasBotToken: hasToken,
          defaultChatId,
          telegramLastSuccessfulSentAt: tgStatus.lastSuccessfulSentAt,
          telegramLastError: tgStatus.lastError,
        },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể tải trạng thái lịch cảnh báo tự động"),
      });
    }
  });

  app.put("/api/alerts/schedule-rules", requireAdminAuth, async (req, res) => {
    try {
      telegramManager.updateHostLabel(getReqHost(req));
      const { rules, liveContext } = req.body || {};
      if (!Array.isArray(rules)) {
        return res.status(400).json({
          success: false,
          error: "Danh sách quy tắc lịch cảnh báo không hợp lệ.",
        });
      }

      if (liveContext) {
        cachedLiveContextSnapshot = liveContext;
        telegramManager.updateLiveContext(liveContext);
        if (liveContext.settings && typeof liveContext.settings === "object") {
          await mergeSheetConfigIntoSettingsDbIfMissing(liveContext.settings);
        }
      }

      const prevRules = await getActiveAlertRules();
      const normalized = normalizeScheduledRules(rules);

      for (const nextRule of normalized) {
        const vnNow = getVNNowParts(new Date(), nextRule.timezone || VN_TIMEZONE);
        pruneDailyAlertTrackers(vnNow.dateISO);
        const prevRule = prevRules.find((p) => p.id === nextRule.id);
        if (prevRule && prevRule.timeHHmm !== nextRule.timeHHmm) {
          await clearTodayAlertLocksForRule(nextRule.id, vnNow.dateISO);
          const editKey = `${nextRule.id}_${vnNow.dateISO}_${nextRule.timeHHmm}`;
          failedRetryTracker.delete(editKey);
          const targetMin = parseTimeHHmmToMinutes(nextRule.timeHHmm);
          if (targetMin !== null && vnNow.minuteOfDay - targetMin > 15) {
            skippedPastEditKeys.add(editKey);
          } else {
            skippedPastEditKeys.delete(editKey);
          }
        }
      }

      cachedRulesOverlay = normalized;
      const savedDb = await saveScheduledAlertRulesToDb(normalized);
      triggerScheduledAlertsCatchUp();

      const nextRuns: Record<string, string> = {};
      normalized.forEach((r) => {
        nextRuns[r.id] = computeNextRunAtVN(r);
      });

      res.json({
        success: true,
        savedToPostgres: savedDb,
        rules: normalized,
        nextRuns,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể lưu cấu hình cảnh báo tự động"),
      });
    }
  });

  app.post("/api/alerts/schedule-rules/reset", requireAdminAuth, async (req, res) => {
    try {
      telegramManager.updateHostLabel(getReqHost(req));
      const normalized = normalizeScheduledRules(DEFAULT_SCHEDULED_ALERT_RULES);
      const vnNow = getVNNowParts();
      pruneDailyAlertTrackers(vnNow.dateISO);

      for (const r of normalized) {
        await clearTodayAlertLocksForRule(r.id, vnNow.dateISO);
        const editKey = `${r.id}_${vnNow.dateISO}_${r.timeHHmm}`;
        failedRetryTracker.delete(editKey);
        const targetMin = parseTimeHHmmToMinutes(r.timeHHmm);
        if (targetMin !== null && vnNow.minuteOfDay - targetMin > 15) {
          skippedPastEditKeys.add(editKey);
        }
      }

      cachedRulesOverlay = normalized;
      const savedDb = await saveScheduledAlertRulesToDb(normalized);
      const nextRuns: Record<string, string> = {};
      normalized.forEach((r) => {
        nextRuns[r.id] = computeNextRunAtVN(r);
      });

      res.json({
        success: true,
        savedToPostgres: savedDb,
        rules: normalized,
        nextRuns,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể khôi phục cấu hình mặc định"),
      });
    }
  });

  app.post("/api/alerts/preview", requireAppAuth, async (req, res) => {
    try {
      telegramManager.updateHostLabel(getReqHost(req));
      const { ruleId, targetDateVN, equipmentWarningDays, timeHHmmOverride, liveContext } = req.body || {};
      if (!isValidRuleId(ruleId)) {
        return res.status(400).json({
          success: false,
          error: "Mã lịch cảnh báo không hợp lệ.",
        });
      }

      const allowGlobalContextMutation = await canSessionUpdateGlobalContext(req);
      const preview = await generateRulePreview({
        ruleId,
        targetDateVN: typeof targetDateVN === "string" && targetDateVN ? targetDateVN : undefined,
        equipmentWarningDays:
          typeof equipmentWarningDays === "number" ? equipmentWarningDays : undefined,
        timeHHmmOverride:
          typeof timeHHmmOverride === "string" && timeHHmmOverride ? timeHHmmOverride : undefined,
        liveContext,
        allowPersistSheetSync: false,
        saveServiceSnapshot: false,
        allowGlobalContextMutation,
      });

      res.json({
        success: true,
        data: preview,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể tạo bản xem trước cảnh báo"),
      });
    }
  });

  app.post("/api/alerts/run-now", requireAdminAuth, async (req, res) => {
    try {
      telegramManager.updateHostLabel(getReqHost(req));
      const { ruleId, targetDateVN, channelOverride, customChatId, liveContext } = req.body || {};
      if (!isValidRuleId(ruleId)) {
        return res.status(400).json({
          success: false,
          error: "Mã lịch cảnh báo không hợp lệ.",
        });
      }

      const rules = await getActiveAlertRules();
      const rule = rules.find((r) => r.id === ruleId);
      if (!rule) {
        return res.status(404).json({
          success: false,
          error: "Không tìm thấy quy tắc cảnh báo.",
        });
      }

      const result = await executeScheduledAlertRule({
        rule,
        triggerMode: "manual_test",
        targetDateVN: typeof targetDateVN === "string" && targetDateVN ? targetDateVN : undefined,
        channelOverride,
        customChatId,
        liveContext,
      });

      res.json({
        success: result.historyItem.status !== "error" && result.historyItem.status !== "retrying",
        historyItem: result.historyItem,
        preview: result.preview,
        error: result.historyItem.errorMessage,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể phát cảnh báo ngay"),
      });
    }
  });

  app.post("/api/alerts/history/:id/retry", requireAdminAuth, async (req, res) => {
    try {
      telegramManager.updateHostLabel(getReqHost(req));
      const historyId = String(req.params.id || "").trim();
      const existing = await getScheduledAlertHistoryByIdFromDb(historyId);
      if (!existing) {
        return res.status(404).json({
          success: false,
          error: "Không tìm thấy bản ghi lịch sử gửi thông báo.",
        });
      }

      if (existing.telegramSent && existing.status === "success") {
        return res.status(409).json({
          success: false,
          error: "Thông báo này đã gửi thành công qua Telegram trước đó nên không được phép gửi trùng lặp.",
        });
      }

      const rules = await getActiveAlertRules();
      const rule = rules.find((r) => r.id === existing.ruleId);
      if (!rule) {
        return res.status(404).json({
          success: false,
          error: "Không tìm thấy cấu hình lịch tương ứng để thử lại.",
        });
      }

      const { liveContext } = req.body || {};
      const result = await executeScheduledAlertRule({
        rule,
        triggerMode: "manual_retry",
        targetDateVN: existing.targetDateVN || undefined,
        liveContext,
        retryCount: (existing.retryCount || 0) + 1,
        retryOfId: existing.id,
        skipTelegramIfAlreadySent: Boolean(existing.telegramSent),
      });

      res.json({
        success: result.historyItem.status === "success" || result.historyItem.status === "partial",
        historyItem: result.historyItem,
        preview: result.preview,
        error: result.historyItem.errorMessage,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể thử gửi lại thông báo"),
      });
    }
  });
}
