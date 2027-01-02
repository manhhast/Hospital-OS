import crypto from "crypto";
import type { Express, Request, Response, NextFunction } from "express";
import { Pool, type PoolClient } from "pg";
import type {
  AppSettings,
  DepartmentUnit,
  EquipmentItem,
  NotificationLog,
  ParaclinicalRoom,
  RepairLog,
  ScheduledAlertHistoryItem,
  ScheduledAlertRuleConfig,
  StaffProfile,
  SyncHistoryEntry,
  User,
} from "../src/types/hospital";
import {
  canManageEquipmentTarget,
  canManageRoomTarget,
  canManageStaffTarget,
  isAdminIdentity,
  resolveEffectiveUserAccess,
} from "../src/utils/rbac";
import {
  filterActiveLoginUsers,
  isUserAccountBlockedOrResigned,
} from "../src/utils/staffStatus";
import {
  clearPostgresQuotaCircuit,
  createPostgresQuotaError,
  getPostgresQuotaCircuitState,
  isPostgresQuotaCircuitOpen,
  isPostgresQuotaExceededError,
  POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI,
  recordPostgresQuotaExceeded,
} from "./dbQuotaGuard";
import {
  classifySafePgConnectionError,
  mergePostgresDatabases,
  stripEnvUrlQuotes,
  summarizeDbEndpoint,
  type DatabaseSyncReport,
  type DbActiveRole,
  type DbSwitchMode,
  type DbSyncDirection,
} from "./dbFailoverManager";
import {
  ensureNormalizedTablesAndMigrate,
  extractEntityRecordId,
  loadEntityVersionMap,
  loadFileBlobFromDb,
  rebuildAppBucketProjectionInTx,
  saveFileBlobToDb,
  syncNormalizedReportMonthInTx,
  syncNormalizedRowsFromBucketInTx,
  upsertReportCellsAndRebuildArchiveInTx,
  type CellUpdateInput,
  type StoredFileMeta,
} from "./normalizedStore";
import { dataTransferMonitor, estimateJsonBytes } from "./dataTransferMonitor";
import { serverReadCache } from "./serverReadCache";
import { markFallbackWrite, registerFallbackWriteHandler } from "./dbSyncSignal";
import {
  buildDatabaseDiffReport,
  createTargetSnapshot,
  ensureSyncControlTables,
  executeControlledDatabaseSync,
  inspectDatabaseConnection,
  listSnapshots,
  listSyncHistory,
  loadPersistedSyncState,
  restoreFromSnapshot,
  savePersistedSyncState,
  SYNC_DATA_GROUPS,
  withDbSyncAdvisoryLock,
  type ConflictResolutionChoice,
  type DbConnectionHealth,
  type GroupSyncStrategy,
  type SyncGroupExecutionOption,
  type SyncGroupId,
} from "./dbSyncEngine";
import {
  computeNextScheduledRunAtMs,
  createIncrementalSyncScheduler,
  getOutboxQueueSummary,
  installOutboxTriggersOnPool,
  listOutboxEvents,
  loadIncrementalCheckpoint,
  normalizeIncrementalConfig,
  requeueFailedOutboxEvents,
  runNeonToSupabaseIncrementalSync,
  saveIncrementalCheckpoint,
  verifyCronWebhookSecret,
  type OutboxEventStatus,
} from "./dbIncrementalSync";
import {
  classifyDatabaseError,
  DbFailoverController,
  type FailoverTransitionEvent,
} from "./dbFailoverEngine";
import {
  countOpenConflicts,
  ensureConflictTable,
  listSyncConflicts,
  resolveSyncConflict,
  runSupabaseToNeonRecovery,
  type FailbackConflictPolicy,
  type RecoveryRuntimeStatus,
  type SyncConflictStatus,
} from "./dbRecoveryEngine";

export const ALLOWED_CLOUD_BUCKETS = new Set<string>([
  "tasks",
  "documents",
  "users",
  "notifications",
  "audit_logs",
  "settings",
  "shifts",
  "work_task_rows",
  "meetings",
  "meeting_items",
  "messages",
  "channels",
  "announcements",
  "equipment",
  "departments",
  "rooms",
  "staff_profiles",
  "leave_requests",
  "training_courses",
  "integration_endpoints",
  "integration_payloads",
  "equipment_duration_defaults",
  "sync_history",
]);

const ARCHIVE_KEY_REGEX = /^(19|20|21)[0-9]{2}_m(0[1-9]|1[0-2])$/;
const SESSION_COOKIE_NAME = "cls_pg_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface PgSessionPayload {
  userId: string;
  role: string;
  name: string;
  exp: number;
  iat?: number;
  jti?: string;
  sid?: string;
}

export interface SessionRevocationState {
  revokedJtis: Record<string, number>;
  userMinIatMs: Record<string, number>;
}

export interface SessionLockEntry {
  sid: string;
  userId: string;
  locked: boolean;
  lockedAtMs: number;
  updatedAtMs: number;
  expMs: number;
  failedUnlockAttempts: number;
  lockoutUntilMs: number;
}

export interface SessionLockState {
  locks: Record<string, SessionLockEntry>;
}

interface AuthedRequest extends Request {
  pgSession?: PgSessionPayload;
}

interface StaffLoginRecord {
  id: string;
  name: string;
  email?: string;
  password?: string;
  role: string;
  department?: string;
  title?: string;
  avatar?: string;
  resetRequested?: boolean;
  resetRequestNote?: string;
  [key: string]: unknown;
}

const FALLBACK_ADMIN_RECORD: StaffLoginRecord = {
  id: "USR-ADMIN",
  name: "Quản trị Hệ thống",
  email: "admin@hospital.vn",
  role: "Admin",
  department: "Bộ phận CNTT & Quản trị Hệ thống",
  title: "Quản trị ứng dụng",
};

let primaryPool: Pool | null = null;
let fallbackPool: Pool | null = null;
let cachedPrimaryConnStr = "";
let cachedFallbackConnStr = "";
let activeDbRole: DbActiveRole = "none";
let dbSwitchMode: DbSwitchMode = "auto";
let schemaReadyPromise: Promise<void> | null = null;
let schemaReadyPoolRef: Pool | null = null;
let cachedSessionSecret: string | null = null;
let lastFailoverAtMs: number | null = null;
let lastFailoverReason: string | null = null;
let pendingFallbackSyncToPrimary = false;
let lastFallbackWriteMs: number | null = null;
let lastFallbackWriteGroup: string | null = null;
let recoveredDetectedAtMs: number | null = null;
let recoveredCheck: DbConnectionHealth | null = null;
let recoveryDismissedAtMs: number | null = null;
let hydratedSyncStatePoolRef: Pool | null = null;
let persistStateTimer: NodeJS.Timeout | null = null;
let lastSyncReport: DatabaseSyncReport | null = null;
let activeSyncInProgress = false;
let primaryProbeTimer: NodeJS.Timeout | null = null;
const poolSwitchListeners = new Set<() => void>();

function schedulePersistSyncState(targetPool?: Pool | null): void {
  const pool = targetPool ?? (activeDbRole === "fallback" ? getFallbackPool() : getPrimaryPool());
  if (!pool) return;
  if (persistStateTimer) return;
  persistStateTimer = setTimeout(() => {
    persistStateTimer = null;
    void savePersistedSyncState(pool, {
      activeMode: dbSwitchMode,
      pendingFallbackSync: pendingFallbackSyncToPrimary,
      lastFallbackWriteMs,
      lastFallbackWriteGroup,
      lastFailoverAtMs,
      lastFailoverReason,
      recoveredDetectedAtMs,
      recoveredCheck,
      recoveryDismissedAtMs,
      failbackConflictPolicy,
    });
  }, 500);
  persistStateTimer.unref();
}

async function hydrateSyncStateFromPool(pool: Pool): Promise<void> {
  if (hydratedSyncStatePoolRef === pool) return;
  hydratedSyncStatePoolRef = pool;
  const saved = await loadPersistedSyncState(pool);
  if (!saved) return;
  if (saved.pendingFallbackSync) {
    pendingFallbackSyncToPrimary = true;
  }
  if (saved.lastFallbackWriteMs && (!lastFallbackWriteMs || saved.lastFallbackWriteMs > lastFallbackWriteMs)) {
    lastFallbackWriteMs = saved.lastFallbackWriteMs;
    lastFallbackWriteGroup = saved.lastFallbackWriteGroup;
  }
  if (saved.lastFailoverAtMs && !lastFailoverAtMs) {
    lastFailoverAtMs = saved.lastFailoverAtMs;
    lastFailoverReason = saved.lastFailoverReason;
  }
  if (saved.recoveredDetectedAtMs && !recoveredDetectedAtMs) {
    recoveredDetectedAtMs = saved.recoveredDetectedAtMs;
    recoveredCheck = saved.recoveredCheck;
  }
  if (saved.recoveryDismissedAtMs && !recoveryDismissedAtMs) {
    recoveryDismissedAtMs = saved.recoveryDismissedAtMs;
  }
  if (saved.failbackConflictPolicy) {
    failbackConflictPolicy = saved.failbackConflictPolicy;
    recoveryStatus.policy = saved.failbackConflictPolicy;
  }
  if (saved.pendingFallbackSync && activeDbRole === "fallback") {
    dbFailoverController.hydrate({
      haState: "BACKUP_SUPABASE",
      lastFailoverAtMs: saved.lastFailoverAtMs,
      lastFailoverReason: saved.lastFailoverReason,
      standbyEnteredAtMs: saved.lastFailoverAtMs,
    });
  }
}

let failoverAlertNotifier: ((evt: FailoverTransitionEvent) => Promise<void> | void) | null = null;

export function setDbFailoverAlertNotifier(
  notifier: ((evt: FailoverTransitionEvent) => Promise<void> | void) | null
): void {
  failoverAlertNotifier = notifier;
}

const dbFailoverController = new DbFailoverController({
  getPrimaryPool,
  getFallbackPool,
  isAutoMode: () => dbSwitchMode === "auto",
  hasPendingFallbackSync: () => pendingFallbackSyncToPrimary,
  onEnterBackupSupabase: async (evt) => {
    activateFallbackRole(evt.reason);
    const fb = getFallbackPool();
    if (fb) {
      // Ensure outbox triggers capture all INSERT/UPDATE/DELETE performed on Supabase during failover
      await installOutboxTriggersOnPool(fb).catch(() => {});
      await savePersistedSyncState(fb, {
        activeMode: dbSwitchMode,
        pendingFallbackSync: true,
        lastFailoverAtMs: evt.atMs,
        lastFailoverReason: evt.reason,
        lastFallbackWriteMs: lastFallbackWriteMs || evt.atMs,
      }).catch(() => {});
    }
  },
  onPrimaryRecoveredDetected: async (evt, probe) => {
    recoveredDetectedAtMs = recoveredDetectedAtMs || evt.atMs;
    const primaryConn = getExternalDatabaseUrl();
    recoveredCheck = {
      role: "primary",
      endpoint: summarizeDbEndpoint(primaryConn),
      reachable: probe.reachable,
      canRead: probe.canRead,
      canWrite: probe.canWrite,
      quotaBlocked: false,
      latencyMs: probe.latencyMs,
      existingTablesCount: 0,
      expectedTablesCount: 24,
      missingTables: [],
      incompatibleTables: [],
      schemaCompatible: probe.canRead && probe.canWrite,
      checkedAtMs: probe.checkedAtMs,
    };
    const fb = getFallbackPool();
    if (fb) {
      await savePersistedSyncState(fb, {
        pendingFallbackSync: pendingFallbackSyncToPrimary,
        recoveredDetectedAtMs,
        recoveredCheck,
      }).catch(() => {});
    }
    // Automatically run Stage 4 recovery pipeline while keeping Supabase serving
    if (dbSwitchMode === "auto" && pendingFallbackSyncToPrimary && !recoveryStatus.inProgress) {
      void executeVerifiedRecovery("auto_detected_recovery");
    }
  },
  onAlert: async (evt) => {
    if (failoverAlertNotifier) {
      await Promise.resolve(failoverAlertNotifier(evt)).catch(() => {});
    }
  },
});

let failbackConflictPolicy: FailbackConflictPolicy = "auto_when_clean";
let recoveryRetryTimer: NodeJS.Timeout | null = null;
const recoveryStatus: RecoveryRuntimeStatus = {
  policy: failbackConflictPolicy,
  inProgress: false,
  attempts: 0,
  nextRetryAtMs: null,
  lastAttemptAtMs: null,
  lastSuccessAtMs: null,
  lastError: null,
  lastResult: null,
};

function clearRecoveryRetryTimer(): void {
  if (recoveryRetryTimer) {
    clearTimeout(recoveryRetryTimer);
    recoveryRetryTimer = null;
  }
}

function scheduleRecoveryRetry(delayMs: number): void {
  clearRecoveryRetryTimer();
  const safeDelay = Math.min(15 * 60_000, Math.max(15_000, delayMs));
  recoveryStatus.nextRetryAtMs = Date.now() + safeDelay;
  recoveryRetryTimer = setTimeout(() => {
    recoveryRetryTimer = null;
    if (dbSwitchMode === "auto" && activeDbRole === "fallback" && pendingFallbackSyncToPrimary) {
      void executeVerifiedRecovery("auto_retry");
    }
  }, safeDelay);
  recoveryRetryTimer.unref?.();
}

async function executeVerifiedRecovery(
  trigger: string,
  options?: {
    actor?: { id: string; name: string };
    allowAutoSwitchBack?: boolean;
    allowRowCountDriftOverride?: boolean;
    policyOverride?: FailbackConflictPolicy;
  }
) {
  const pPool = getPrimaryPool();
  const fbPool = getFallbackPool();
  if (!pPool || !fbPool) {
    return {
      success: false,
      switchedBackToPrimary: false,
      error: "Chưa cấu hình đầy đủ Neon và Supabase để thực hiện khôi phục.",
    };
  }
  if (recoveryStatus.inProgress) {
    return {
      success: false,
      switchedBackToPrimary: false,
      skipped: true,
      skipReason: "Một phiên khôi phục dữ liệu khác đang chạy.",
    };
  }

  recoveryStatus.inProgress = true;
  recoveryStatus.attempts += 1;
  recoveryStatus.lastAttemptAtMs = Date.now();
  recoveryStatus.policy = options?.policyOverride || failbackConflictPolicy;
  clearRecoveryRetryTimer();

  // Enter RECOVERING while strictly keeping Supabase as sole active writer!
  if (dbFailoverController.getState() === "BACKUP_SUPABASE") {
    dbFailoverController.setStateManual("RECOVERING", `recovery_started_${trigger}`);
  }

  try {
    const result = await runSupabaseToNeonRecovery({
      fallbackPool: fbPool,
      primaryPool: pPool,
      failoverStartedAtMs: lastFailoverAtMs || 0,
      conflictPolicy: options?.policyOverride || failbackConflictPolicy,
      actor: options?.actor || { id: "SYS-RECOVERY", name: "Tự động khôi phục Neon" },
      allowAutoSwitchBack: options?.allowAutoSwitchBack ?? true,
      allowRowCountDriftOverride: Boolean(options?.allowRowCountDriftOverride),
    });
    recoveryStatus.lastResult = result;

    if (result.switchedBackToPrimary) {
      dbFailoverController.setStateManual("VERIFYING", "recovery_final_verification_passed");
      clearPostgresQuotaCircuit();
      activeDbRole = "primary";
      pendingFallbackSyncToPrimary = false;
      recoveredDetectedAtMs = null;
      recoveredCheck = null;
      recoveryDismissedAtMs = null;
      recoveryStatus.attempts = 0;
      recoveryStatus.nextRetryAtMs = null;
      recoveryStatus.lastSuccessAtMs = Date.now();
      recoveryStatus.lastError = null;
      dbFailoverController.setStateManual("PRIMARY_NEON", "verified_auto_failback");
      stopPrimaryProbeTimer();
      notifyPoolSwitched();
      serverReadCache.invalidateAll();
      await installOutboxTriggersOnPool(pPool).catch(() => {});
      await savePersistedSyncState(pPool, {
        activeMode: dbSwitchMode,
        pendingFallbackSync: false,
        recoveredDetectedAtMs: null,
        recoveredCheck: null,
        recoveryDismissedAtMs: null,
      }).catch(() => {});
      await savePersistedSyncState(fbPool, {
        activeMode: dbSwitchMode,
        pendingFallbackSync: false,
        recoveredDetectedAtMs: null,
        recoveredCheck: null,
        recoveryDismissedAtMs: null,
      }).catch(() => {});
      if (failoverAlertNotifier) {
        void Promise.resolve(
          failoverAlertNotifier({
            id: result.runId,
            atMs: Date.now(),
            fromState: "VERIFYING",
            toState: "PRIMARY_NEON",
            eventType: "state_changed",
            category: "healthy",
            reason: "verified_auto_failback",
            detail: `Đã đồng bộ & xác minh toàn vẹn thành công (${result.upserted} ghi, ${result.deleted} xóa). Ứng dụng đã chuyển an toàn về Neon.`,
            consecutiveFailures: 0,
            consecutiveHealthy: 3,
            standbyHealthy: true,
            checksPerformed: result.integrityChecks.length,
          })
        ).catch(() => {});
      }
      return result;
    }

    // Did NOT switch back -> keep Supabase serving as sole writer!
    if (dbFailoverController.getState() !== "BACKUP_SUPABASE") {
      dbFailoverController.setStateManual("BACKUP_SUPABASE", result.error || "recovery_kept_supabase");
    }
    recoveryStatus.lastError = result.error || null;
    if (result.awaitingAdminConfirm) {
      recoveryStatus.nextRetryAtMs = null;
    } else {
      const backoffMs = Math.min(15 * 60_000, 60_000 * Math.pow(2, Math.min(4, recoveryStatus.attempts - 1)));
      scheduleRecoveryRetry(backoffMs);
      if (failoverAlertNotifier && result.openConflictsCount > 0) {
        void Promise.resolve(
          failoverAlertNotifier({
            id: result.runId,
            atMs: Date.now(),
            fromState: "RECOVERING",
            toState: "BACKUP_SUPABASE",
            eventType: "state_changed",
            category: "healthy",
            reason: "recovery_conflicts_pending",
            detail: `Phát hiện ${result.openConflictsCount} xung đột khi khôi phục về Neon. Hệ thống tiếp tục giữ Supabase hoạt động và không xóa nhật ký thay đổi.`,
            consecutiveFailures: 0,
            consecutiveHealthy: 3,
            standbyHealthy: true,
            checksPerformed: result.integrityChecks.length,
          })
        ).catch(() => {});
      }
    }
    return result;
  } catch (err) {
    if (dbFailoverController.getState() !== "BACKUP_SUPABASE") {
      dbFailoverController.setStateManual("BACKUP_SUPABASE", "recovery_exception");
    }
    const msg = (err as { message?: string })?.message || "Lỗi trong quá trình khôi phục Neon.";
    recoveryStatus.lastError = msg;
    const backoffMs = Math.min(15 * 60_000, 60_000 * Math.pow(2, Math.min(4, recoveryStatus.attempts - 1)));
    scheduleRecoveryRetry(backoffMs);
    return {
      success: false,
      switchedBackToPrimary: false,
      error: msg,
    };
  } finally {
    recoveryStatus.inProgress = false;
  }
}

export function startDbFailoverMonitor(): void {
  if (!getExternalDatabaseUrl() || !getFallbackDatabaseUrl()) return;
  dbFailoverController.startMonitor();
}

export function stopDbFailoverMonitor(): void {
  clearRecoveryRetryTimer();
  dbFailoverController.stopMonitor();
}

registerFallbackWriteHandler((groupKey) => {
  if (activeDbRole === "fallback" && getExternalDatabaseUrl()) {
    pendingFallbackSyncToPrimary = true;
    lastFallbackWriteMs = Date.now();
    lastFallbackWriteGroup = groupKey;
    schedulePersistSyncState(getFallbackPool());
  }
});

export function onActivePoolSwitched(cb: () => void): () => void {
  poolSwitchListeners.add(cb);
  return () => {
    poolSwitchListeners.delete(cb);
  };
}

function notifyPoolSwitched(): void {
  schemaReadyPromise = null;
  schemaReadyPoolRef = null;
  cachedSessionSecret = null;
  if (notifyListenerClient) {
    try {
      notifyListenerClient.release();
    } catch {
      // ignore
    }
    notifyListenerClient = null;
  }
  serverReadCache.invalidateAll();
  poolSwitchListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  });
}

interface PostgresLiveChangeEvent {
  type:
    | "bucket"
    | "report_archive"
    | "bulk"
    | "telegram_takeover"
    | "entities"
    | "preferences"
    | "reminders"
    | "session_lock"
    | "session_unlock";
  key: string;
  updatedAtMs: number;
  actorId: string;
  emitterId?: string;
  entityTypes?: string[];
  meta?: Record<string, string>;
}

const SERVER_EMITTER_ID = crypto.randomUUID().slice(0, 8);
const memoryFileBlobFallback = new Map<string, { meta: StoredFileMeta; content: Buffer }>();
const syncStreamClients = new Set<(evt: PostgresLiveChangeEvent) => void>();
const activeSseStreamsByUser = new Map<string, Set<() => void>>();
const telegramTakeoverSubscribers = new Set<
  (evt: { tokenHash: string; winnerInstanceId: string; winnerHost?: string }) => void
>();
let notifyListenerClient: PoolClient | null = null;
let notifyListenerStarting = false;

export const MAX_SSE_STREAMS_PER_USER = 8;
export const MAX_TOTAL_SSE_STREAMS = 200;

export function registerActiveSseStream(
  userId: string,
  closeFn: () => void,
  registry: Map<string, Set<() => void>> = activeSseStreamsByUser,
  maxPerUser = MAX_SSE_STREAMS_PER_USER
): () => void {
  if (!userId) return () => {};
  let set = registry.get(userId);
  if (!set) {
    set = new Set();
    registry.set(userId, set);
  }
  while (set.size >= Math.max(1, maxPerUser)) {
    const oldestClose = set.values().next().value;
    if (!oldestClose) break;
    set.delete(oldestClose);
    try {
      oldestClose();
    } catch {
      // ignore stale stream close error
    }
  }
  set.add(closeFn);
  return () => {
    const cur = registry.get(userId);
    if (!cur) return;
    cur.delete(closeFn);
    if (cur.size === 0) registry.delete(userId);
  };
}

export function closeActiveStreamsForUser(userId: string): void {
  if (!userId) return;
  const set = activeSseStreamsByUser.get(userId);
  if (!set) return;
  for (const closeFn of Array.from(set)) {
    try {
      closeFn();
    } catch {
      // ignore stream close error
    }
  }
  activeSseStreamsByUser.delete(userId);
}

function invalidateCacheForChangeEvent(evt: PostgresLiveChangeEvent): void {
  if (evt.type === "bucket" && evt.key) {
    serverReadCache.invalidateBucket(evt.key, evt.updatedAtMs);
    return;
  }
  if (evt.type === "report_archive" && evt.key) {
    serverReadCache.invalidateArchive(evt.key, evt.updatedAtMs);
    return;
  }
  if (evt.type === "entities") {
    const types = Array.isArray(evt.entityTypes) && evt.entityTypes.length > 0
      ? evt.entityTypes
      : evt.key
      ? evt.key.split(",").map((k) => k.trim()).filter(Boolean)
      : [];
    if (types.length > 0) {
      types.forEach((t) => serverReadCache.invalidateBucket(t, evt.updatedAtMs));
    } else {
      serverReadCache.invalidateAllBuckets(evt.updatedAtMs);
    }
    return;
  }
  if (evt.type === "reminders") {
    serverReadCache.invalidateReminders(evt.updatedAtMs);
    return;
  }
  if (evt.type === "bulk") {
    serverReadCache.invalidateAll(evt.updatedAtMs);
    return;
  }
  if (evt.type === "preferences" || evt.type === "session_lock" || evt.type === "session_unlock") {
    serverReadCache.bumpRevision(evt.updatedAtMs);
  }
}

async function ensurePgNotifyListener(pool: Pool): Promise<void> {
  if (notifyListenerClient || notifyListenerStarting || isActiveDbQuotaBlocked()) return;
  notifyListenerStarting = true;
  try {
    const client = await pool.connect();
    client.on("notification", (msg) => {
      if (msg.channel !== "cls_bucket_changes" || !msg.payload) return;
      try {
        const parsed = JSON.parse(msg.payload) as PostgresLiveChangeEvent;
        if (parsed.emitterId && parsed.emitterId === SERVER_EMITTER_ID) return;
        if (parsed.type === "telegram_takeover") {
          telegramTakeoverSubscribers.forEach((cb) =>
            cb({
              tokenHash: parsed.key,
              winnerInstanceId: parsed.actorId,
              winnerHost: parsed.meta?.winnerHost,
            })
          );
          return;
        }
        invalidateCacheForChangeEvent(parsed);
        syncStreamClients.forEach((cb) => cb(parsed));
      } catch {
        // ignore malformed notification payload
      }
    });
    client.on("error", () => {
      try {
        client.release();
      } catch {
        // ignore
      }
      if (notifyListenerClient === client) {
        notifyListenerClient = null;
      }
    });
    client.on("end", () => {
      if (notifyListenerClient === client) {
        notifyListenerClient = null;
      }
    });
    await client.query("LISTEN cls_bucket_changes");
    notifyListenerClient = client;
  } catch (err) {
    const quota = recordPrimaryOrFallbackQuota(err);
    if (quota.shouldLog) {
      console.warn(
        "[PostgresSync] PostgreSQL quota exceeded (LISTEN paused):",
        (err as Error)?.message || err
      );
    }
    // Pooler environments without LISTEN support gracefully fall back to in-process SSE + polling
  } finally {
    notifyListenerStarting = false;
  }
}

export function subscribeTelegramTakeover(
  cb: (evt: { tokenHash: string; winnerInstanceId: string; winnerHost?: string }) => void
): () => void {
  telegramTakeoverSubscribers.add(cb);
  const pool = getPool();
  if (pool) {
    void ensurePgNotifyListener(pool);
  }
  return () => {
    telegramTakeoverSubscribers.delete(cb);
  };
}

function broadcastPostgresChange(pool: Pool, evt: PostgresLiveChangeEvent): void {
  const fullEvent: PostgresLiveChangeEvent = { ...evt, emitterId: SERVER_EMITTER_ID };
  if (
    activeDbRole === "fallback" &&
    getExternalDatabaseUrl() &&
    evt.type !== "telegram_takeover"
  ) {
    pendingFallbackSyncToPrimary = true;
    lastFallbackWriteMs = Date.now();
    lastFallbackWriteGroup = evt.key || evt.type;
    schedulePersistSyncState(getFallbackPool());
  }
  if (evt.type !== "telegram_takeover") {
    invalidateCacheForChangeEvent(fullEvent);
    syncStreamClients.forEach((cb) => cb(fullEvent));
  }
  const payload = JSON.stringify(fullEvent).slice(0, 7000);
  void pool.query(`SELECT pg_notify('cls_bucket_changes', $1)`, [payload]).catch(() => {});
}

function getExternalDatabaseUrl(): string {
  return stripEnvUrlQuotes(
    process.env.EXTERNAL_DATABASE_URL ||
      process.env.POSTGRES_URL ||
      process.env.DATABASE_URL ||
      ""
  );
}

function getFallbackDatabaseUrl(): string {
  return stripEnvUrlQuotes(
    process.env.SUPABASE_DATABASE_URL ||
      process.env.EXTERNAL_DATABASE_URL_FALLBACK ||
      ""
  );
}

function shouldUseSsl(connStr: string): boolean {
  const lower = connStr.toLowerCase();
  if (lower.includes("sslmode=disable")) return false;
  if (lower.includes("localhost") || lower.includes("127.0.0.1")) {
    return lower.includes("sslmode=require");
  }
  return true;
}

function createPgPool(connStr: string, label: string): Pool {
  const pool = new Pool({
    connectionString: connStr,
    ssl: shouldUseSsl(connStr) ? { rejectUnauthorized: false } : undefined,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 12000,
  });
  pool.on("error", (err) => {
    console.error(`[PostgresSync:${label}] Idle pool error:`, err.message);
  });
  return pool;
}

function getPrimaryPool(): Pool | null {
  const connStr = getExternalDatabaseUrl();
  if (!connStr) {
    if (primaryPool) {
      void primaryPool.end().catch(() => {});
      primaryPool = null;
      cachedPrimaryConnStr = "";
      clearPostgresQuotaCircuit();
    }
    return null;
  }
  if (primaryPool && cachedPrimaryConnStr === connStr) {
    return primaryPool;
  }
  if (primaryPool) {
    void primaryPool.end().catch(() => {});
    clearPostgresQuotaCircuit();
  }
  cachedPrimaryConnStr = connStr;
  primaryPool = createPgPool(connStr, "primary");
  return primaryPool;
}

function getFallbackPool(): Pool | null {
  const connStr = getFallbackDatabaseUrl();
  if (!connStr) {
    if (fallbackPool) {
      void fallbackPool.end().catch(() => {});
      fallbackPool = null;
      cachedFallbackConnStr = "";
    }
    return null;
  }
  if (fallbackPool && cachedFallbackConnStr === connStr) {
    return fallbackPool;
  }
  if (fallbackPool) {
    void fallbackPool.end().catch(() => {});
  }
  cachedFallbackConnStr = connStr;
  fallbackPool = createPgPool(connStr, "fallback");
  return fallbackPool;
}

function stopPrimaryProbeTimer(): void {
  if (primaryProbeTimer) {
    clearInterval(primaryProbeTimer);
    primaryProbeTimer = null;
  }
}

function startPrimaryProbeTimer(): void {
  if (primaryProbeTimer) return;
  primaryProbeTimer = setInterval(() => {
    if (dbSwitchMode !== "auto" || activeDbRole !== "fallback") {
      stopPrimaryProbeTimer();
      return;
    }
    if (isPostgresQuotaCircuitOpen()) {
      return;
    }
    void probePrimaryAndRecoverIfReady("auto_probe");
  }, 60_000);
  primaryProbeTimer.unref();
}

function activateFallbackRole(reason: string): boolean {
  const fb = getFallbackPool();
  if (!fb) return false;
  const changed = activeDbRole !== "fallback";
  activeDbRole = "fallback";
  if (changed) {
    lastFailoverAtMs = Date.now();
    lastFailoverReason = reason;
    if (getExternalDatabaseUrl()) {
      pendingFallbackSyncToPrimary = true;
      lastFallbackWriteMs = lastFallbackWriteMs || Date.now();
      schedulePersistSyncState(fb);
    }
    notifyPoolSwitched();
    const ep = summarizeDbEndpoint(getFallbackDatabaseUrl());
    console.warn(`[PostgresSync] Switched active DB to fallback ${ep.provider} (${reason}).`);
  }
  if (dbSwitchMode === "auto" && getExternalDatabaseUrl()) {
    startPrimaryProbeTimer();
  }
  return true;
}

function recordPrimaryOrFallbackQuota(err: unknown) {
  if (!isPostgresQuotaExceededError(err)) {
    return { tripped: false, shouldLog: false, retryAfterMs: 0, message: "", failedOver: false };
  }
  if (activeDbRole === "primary" || activeDbRole === "none") {
    const quota = recordPostgresQuotaExceeded(err);
    if (dbSwitchMode === "auto" && getFallbackPool()) {
      const alreadyOnStandby = dbFailoverController.getState() === "BACKUP_SUPABASE";
      if (!alreadyOnStandby) {
        void dbFailoverController.reportPrimaryError(err, "quota_guard_event");
      }
      return { ...quota, failedOver: alreadyOnStandby };
    }
    return { ...quota, failedOver: false };
  }
  // When already on fallback (Supabase), log without poisoning Neon circuit breaker
  return {
    tripped: true,
    shouldLog: true,
    retryAfterMs: 60_000,
    message: "Cơ sở dữ liệu dự phòng (Supabase) đang tạm chạm giới hạn dung lượng/lưu lượng.",
    failedOver: false,
  };
}

export function isActiveDbQuotaBlocked(): boolean {
  const pPool = getPrimaryPool();
  const fbPool = getFallbackPool();
  if (dbSwitchMode === "fallback" && fbPool) return false;
  if (dbSwitchMode === "auto" && fbPool) return false;
  if (!pPool) return false;
  return isPostgresQuotaCircuitOpen();
}

function getPool(): Pool | null {
  const pPool = getPrimaryPool();
  const fbPool = getFallbackPool();

  if (dbSwitchMode === "fallback" && fbPool) {
    if (activeDbRole !== "fallback") {
      activeDbRole = "fallback";
      notifyPoolSwitched();
    }
    return fbPool;
  }

  if (dbSwitchMode === "primary" && pPool) {
    if (activeDbRole !== "primary") {
      activeDbRole = "primary";
      notifyPoolSwitched();
      stopPrimaryProbeTimer();
    }
    return pPool;
  }

  // Single-writer fencing: while in BACKUP_SUPABASE / RECOVERING / VERIFYING (or pending sync),
  // strictly keep serving from Supabase so both DBs never accept independent writes.
  const haState = dbFailoverController.getState();
  if (
    fbPool &&
    (haState === "BACKUP_SUPABASE" ||
      haState === "RECOVERING" ||
      haState === "VERIFYING" ||
      (activeDbRole === "fallback" && pendingFallbackSyncToPrimary))
  ) {
    if (activeDbRole !== "fallback") {
      activeDbRole = "fallback";
      notifyPoolSwitched();
    }
    return fbPool;
  }

  // Automatic mode: prefer primary unless quota-blocked; seamlessly failover to Supabase fallback
  if (pPool && (!isPostgresQuotaCircuitOpen() || !fbPool)) {
    if (activeDbRole !== "primary") {
      activeDbRole = "primary";
      notifyPoolSwitched();
      stopPrimaryProbeTimer();
    }
    return pPool;
  }

  if (fbPool) {
    if (activeDbRole !== "fallback") {
      dbFailoverController.setStateManual("BACKUP_SUPABASE", pPool ? "neon_quota_exceeded" : "only_fallback_configured");
      activateFallbackRole(pPool ? "neon_quota_exceeded" : "only_fallback_configured");
    }
    return fbPool;
  }

  activeDbRole = "none";
  return null;
}

async function runDatabaseSync(direction: DbSyncDirection): Promise<DatabaseSyncReport> {
  if (activeSyncInProgress) {
    return {
      direction,
      startedAtMs: Date.now(),
      finishedAtMs: Date.now(),
      durationMs: 0,
      success: false,
      totalScanned: 0,
      totalUpserted: 0,
      totalSkipped: 0,
      tables: [],
      error: "Đang có một phiên đồng bộ khác đang chạy. Vui lòng chờ hoàn tất.",
    };
  }
  const pPool = getPrimaryPool();
  const fbPool = getFallbackPool();
  if (!pPool || !fbPool) {
    return {
      direction,
      startedAtMs: Date.now(),
      finishedAtMs: Date.now(),
      durationMs: 0,
      success: false,
      totalScanned: 0,
      totalUpserted: 0,
      totalSkipped: 0,
      tables: [],
      error: "Cần cấu hình cả Neon (EXTERNAL_DATABASE_URL) và Supabase (SUPABASE_DATABASE_URL) để đồng bộ.",
    };
  }

  const sourcePool = direction === "fallback_to_primary" ? fbPool : pPool;
  const targetPool = direction === "fallback_to_primary" ? pPool : fbPool;

  activeSyncInProgress = true;
  try {
    await ensureAll24DomainTablesOnPool(sourcePool);
    await ensureAll24DomainTablesOnPool(targetPool);
    const report = await mergePostgresDatabases(sourcePool, targetPool, direction);
    lastSyncReport = report;
    if (report.success && direction === "fallback_to_primary") {
      pendingFallbackSyncToPrimary = false;
      serverReadCache.invalidateAll();
    }
    return report;
  } finally {
    activeSyncInProgress = false;
  }
}

async function ensureAll24DomainTablesOnPool(pool: Pool): Promise<void> {
  await ensureCoreSchemaOnPool(pool);
  await ensureSyncControlTables(pool);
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
    CREATE TABLE IF NOT EXISTS his_annual_leave_balances (
      id TEXT PRIMARY KEY,
      year INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      opening_balance NUMERIC(6,2) NOT NULL DEFAULT 0,
      annual_entitlement NUMERIC(6,2) NOT NULL DEFAULT 12,
      seniority_bonus NUMERIC(6,2) NOT NULL DEFAULT 0,
      occupational_bonus NUMERIC(6,2),
      seniority_mode TEXT NOT NULL DEFAULT 'auto',
      approved_adjustments NUMERIC(6,2) NOT NULL DEFAULT 0,
      eligible_carry_over NUMERIC(6,2) NOT NULL DEFAULT 0,
      manual_monthly_override JSONB,
      note TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      updated_by_id TEXT,
      updated_by_name TEXT,
      updated_at_ms BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_his_leave_bal_year ON his_annual_leave_balances (year);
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
    CREATE TABLE IF NOT EXISTS his_attendance_settings (
      settings_key TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_by_id TEXT,
      updated_by_name TEXT,
      updated_at_ms BIGINT NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS his_weekly_roster_state (
      id TEXT PRIMARY KEY,
      apps_script_url TEXT NOT NULL DEFAULT '',
      updated_at_ms BIGINT NOT NULL DEFAULT 0,
      updated_by_id TEXT,
      updated_by_name TEXT,
      overrides JSONB NOT NULL DEFAULT '{}'::jsonb
    );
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
    CREATE TABLE IF NOT EXISTS his_ai_user_memory (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'personal',
      category TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'user',
      verified_status TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_at_ms BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_his_ai_user_memory_user ON his_ai_user_memory(user_id);
    CREATE TABLE IF NOT EXISTS his_ai_user_preferences (
      user_id TEXT PRIMARY KEY,
      assistant_name TEXT NOT NULL,
      communication_style TEXT NOT NULL,
      detail_level TEXT NOT NULL,
      date_format TEXT NOT NULL,
      number_format TEXT NOT NULL,
      proactive_alerts_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      custom_instructions TEXT NOT NULL DEFAULT '',
      updated_at_ms BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS his_ai_feedback (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      user_name TEXT,
      message_id TEXT NOT NULL,
      question TEXT,
      answer_excerpt TEXT,
      rating TEXT NOT NULL,
      comment TEXT,
      correction_text TEXT,
      verification_status TEXT NOT NULL,
      verification_note TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_at_ms BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_his_ai_feedback_user ON his_ai_feedback(user_id);
  `);
}

/**
 * Safely probes Neon primary connectivity, write privileges, and schema compatibility.
 * IMPORTANT: NEVER auto-merges or overwrites data when unsynced Supabase writes exist —
 * instead records recovery status and awaits explicit Admin confirmation via the 9-step Wizard.
 */
async function probePrimaryAndRecoverIfReady(trigger: string): Promise<{
  primaryReachable: boolean;
  recovered: boolean;
  awaitingReview: boolean;
  primaryHealth?: DbConnectionHealth;
  syncReport: DatabaseSyncReport | null;
  error?: string;
}> {
  const pPool = getPrimaryPool();
  const primaryUrl = getExternalDatabaseUrl();
  if (!pPool || !primaryUrl) {
    return {
      primaryReachable: false,
      recovered: false,
      awaitingReview: false,
      syncReport: null,
      error: "Chưa cấu hình EXTERNAL_DATABASE_URL (Neon).",
    };
  }

  const fbPool = getFallbackPool();
  if (fbPool) {
    await hydrateSyncStateFromPool(fbPool);
  }

  const health = await inspectDatabaseConnection(pPool, "primary", primaryUrl);
  if (!health.reachable || !health.canRead) {
    if (health.quotaBlocked) {
      recordPostgresQuotaExceeded(new Error("Neon quota exceeded during probe"));
    }
    return {
      primaryReachable: false,
      recovered: false,
      awaitingReview: false,
      primaryHealth: health,
      syncReport: null,
      error: health.error || "Không thể kết nối tới Neon PostgreSQL.",
    };
  }

  clearPostgresQuotaCircuit();

  // If currently on fallback and there are unsynced writes (or fallback is actively in use with dual DBs),
  // NEVER auto-overwrite Neon! Record awaiting-review status and notify Admin.
  if (fbPool && pendingFallbackSyncToPrimary) {
    recoveredDetectedAtMs = recoveredDetectedAtMs || Date.now();
    recoveredCheck = health;
    await savePersistedSyncState(fbPool, {
      pendingFallbackSync: true,
      recoveredDetectedAtMs,
      recoveredCheck: health,
    });
    console.log(
      `[PostgresSync] Neon is reachable again (${trigger}), awaiting Admin review/confirmation before syncing fallback data.`
    );
    return {
      primaryReachable: true,
      recovered: false,
      awaitingReview: true,
      primaryHealth: health,
      syncReport: null,
      ...(!health.canWrite
        ? { error: "Neon đã kết nối nhưng chưa có quyền ghi. Vui lòng kiểm tra quyền tài khoản Neon." }
        : {}),
    };
  }

  // Zero unsynced writes on fallback: safe to switch back automatically in auto mode if writable & schema OK
  if (dbSwitchMode === "auto" && health.canWrite && health.schemaCompatible) {
    const wasFallback = activeDbRole === "fallback";
    dbFailoverController.setStateManual("PRIMARY_NEON", "neon_recovered_no_pending_writes");
    activeDbRole = "primary";
    recoveredDetectedAtMs = null;
    recoveredCheck = null;
    recoveryDismissedAtMs = null;
    stopPrimaryProbeTimer();
    if (wasFallback) {
      notifyPoolSwitched();
      broadcastPostgresChange(pPool, {
        type: "bulk",
        key: "db_recovered_to_primary",
        updatedAtMs: Date.now(),
        actorId: "SYS-FAILOVER",
      });
      console.log(`[PostgresSync] Neon recovered (${trigger}) with no pending fallback writes — switched back to primary.`);
    }
    return { primaryReachable: true, recovered: wasFallback, awaitingReview: false, primaryHealth: health, syncReport: null };
  }

  return {
    primaryReachable: true,
    recovered: false,
    awaitingReview: activeDbRole === "fallback",
    primaryHealth: health,
    syncReport: null,
  };
}

async function ensureCoreSchemaOnPool(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_buckets (
      bucket_key TEXT PRIMARY KEY,
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      item_count INTEGER NOT NULL DEFAULT 0,
      updated_by_id TEXT,
      updated_by_name TEXT,
      updated_at_ms BIGINT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_report_archives (
      archive_key TEXT PRIMARY KEY,
      year INTEGER NOT NULL,
      month_key TEXT NOT NULL,
      items JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_by_id TEXT,
      updated_by_name TEXT,
      updated_at_ms BIGINT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_meta (
      meta_key TEXT PRIMARY KEY,
      meta_value TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS his_telegram_notification_logs (
      id TEXT PRIMARY KEY,
      execution_key TEXT,
      rule_id TEXT NOT NULL,
      rule_name TEXT NOT NULL,
      target_date_vn TEXT NOT NULL,
      scheduled_at_vn TEXT,
      triggered_at_vn TEXT NOT NULL,
      triggered_at_ms BIGINT NOT NULL,
      trigger_mode TEXT NOT NULL,
      recipient TEXT,
      status TEXT NOT NULL,
      telegram_sent BOOLEAN NOT NULL DEFAULT FALSE,
      in_app_saved BOOLEAN NOT NULL DEFAULT FALSE,
      message_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      retry_of_id TEXT,
      summary TEXT NOT NULL,
      error_message TEXT,
      host_label TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tg_notif_logs_exec_key
    ON his_telegram_notification_logs (execution_key);
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tg_notif_logs_time_ms
    ON his_telegram_notification_logs (triggered_at_ms DESC);
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS his_telegram_service_snapshots (
      snapshot_key TEXT PRIMARY KEY,
      date_iso TEXT NOT NULL,
      captured_at_vn TEXT NOT NULL,
      payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await ensureNormalizedTablesAndMigrate(pool);
}

async function ensureSchema(pool: Pool): Promise<void> {
  if (isActiveDbQuotaBlocked()) {
    throw createPostgresQuotaError();
  }
  if (!schemaReadyPromise || schemaReadyPoolRef !== pool) {
    schemaReadyPoolRef = pool;
    schemaReadyPromise = ensureCoreSchemaOnPool(pool).catch((err) => {
      if (schemaReadyPoolRef === pool) {
        schemaReadyPromise = null;
        schemaReadyPoolRef = null;
      }
      recordPrimaryOrFallbackQuota(err);
      throw err;
    });
  }
  return schemaReadyPromise;
}

export interface TelegramPollLeaseResult {
  supported: boolean;
  acquired: boolean;
  holderInstanceId?: string;
  holderLabel?: string;
  tookOverFromInstanceId?: string;
  tookOverFromHost?: string;
}

export async function acquireTelegramPollLease(
  tokenHash: string,
  instanceId: string,
  hostLabel: string,
  ttlMs = 45000,
  forceTakeover = false
): Promise<TelegramPollLeaseResult> {
  const pool = getPool();
  if (!pool || !tokenHash) {
    return { supported: false, acquired: true, holderInstanceId: instanceId, holderLabel: hostLabel };
  }

  try {
    await ensureSchema(pool);
    void ensurePgNotifyListener(pool);
    const metaKey = `telegram_poll_lease_${tokenHash}`;
    const now = Date.now();
    const expiresAtMs = now + Math.max(15000, ttlMs);
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      const existingRes = await client.query<{ meta_value: string }>(
        `SELECT meta_value FROM app_meta WHERE meta_key = $1 FOR UPDATE`,
        [metaKey]
      );

      let current: {
        instanceId?: string;
        hostLabel?: string;
        updatedAtMs?: number;
        expiresAtMs?: number;
      } | null = null;
      if (existingRes.rows[0]?.meta_value) {
        try {
          current = JSON.parse(existingRes.rows[0].meta_value);
        } catch {
          current = null;
        }
      }

      const isExpired =
        typeof current?.expiresAtMs !== "number" || current.expiresAtMs <= now;
      // Active holders heartbeat every 5s; >10s stale on the exact same explicit domain means container restarted
      const isSameExplicitHostRestart =
        Boolean(hostLabel && current?.hostLabel) &&
        current!.hostLabel === hostLabel &&
        !/^(localhost|127\.0\.0\.1|0\.0\.0\.0|server)$/i.test(hostLabel) &&
        typeof current?.updatedAtMs === "number" &&
        now - current.updatedAtMs > 10000;

      const isActiveOtherHolder =
        Boolean(current?.instanceId) &&
        current!.instanceId !== instanceId &&
        !isExpired &&
        !isSameExplicitHostRestart;

      if (isActiveOtherHolder && !forceTakeover) {
        await client.query("COMMIT");
        return {
          supported: true,
          acquired: false,
          holderInstanceId: current!.instanceId,
          holderLabel: current!.hostLabel || "Phiên bản máy chủ khác",
        };
      }

      const tookOverFromInstanceId =
        isActiveOtherHolder && forceTakeover ? current!.instanceId : undefined;
      const tookOverFromHost =
        isActiveOtherHolder && forceTakeover ? current!.hostLabel : undefined;

      const nextPayload = JSON.stringify({
        instanceId,
        hostLabel: hostLabel || "server",
        updatedAtMs: now,
        expiresAtMs,
      });

      await client.query(
        `INSERT INTO app_meta (meta_key, meta_value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (meta_key)
         DO UPDATE SET meta_value = EXCLUDED.meta_value, updated_at = NOW()`,
        [metaKey, nextPayload]
      );

      await client.query("COMMIT");

      if (tookOverFromInstanceId) {
        broadcastPostgresChange(pool, {
          type: "telegram_takeover",
          key: tokenHash,
          updatedAtMs: now,
          actorId: instanceId,
          meta: {
            winnerHost: hostLabel || "server",
          },
        });
      }

      return {
        supported: true,
        acquired: true,
        holderInstanceId: instanceId,
        holderLabel: hostLabel,
        tookOverFromInstanceId,
        tookOverFromHost,
      };
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err) {
    console.warn("[PostgresSync] Telegram poll lease check fallback:", (err as Error)?.message);
    return { supported: false, acquired: true, holderInstanceId: instanceId, holderLabel: hostLabel };
  }
}

/**
 * Strictly renews an already-held lease without stealing if another instance forcibly took over.
 */
export async function renewTelegramPollLease(
  tokenHash: string,
  instanceId: string,
  hostLabel: string,
  ttlMs = 45000
): Promise<TelegramPollLeaseResult> {
  const pool = getPool();
  if (!pool || !tokenHash) {
    return { supported: false, acquired: true, holderInstanceId: instanceId, holderLabel: hostLabel };
  }

  try {
    await ensureSchema(pool);
    const metaKey = `telegram_poll_lease_${tokenHash}`;
    const now = Date.now();
    const expiresAtMs = now + Math.max(15000, ttlMs);
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      const existingRes = await client.query<{ meta_value: string }>(
        `SELECT meta_value FROM app_meta WHERE meta_key = $1 FOR UPDATE`,
        [metaKey]
      );

      let current: {
        instanceId?: string;
        hostLabel?: string;
        updatedAtMs?: number;
        expiresAtMs?: number;
      } | null = null;
      if (existingRes.rows[0]?.meta_value) {
        try {
          current = JSON.parse(existingRes.rows[0].meta_value);
        } catch {
          current = null;
        }
      }

      const isExpired =
        !current ||
        !current.instanceId ||
        typeof current.expiresAtMs !== "number" ||
        current.expiresAtMs <= now;

      if (!isExpired && current!.instanceId !== instanceId) {
        await client.query("COMMIT");
        return {
          supported: true,
          acquired: false,
          holderInstanceId: current!.instanceId,
          holderLabel: current!.hostLabel || "Phiên bản máy chủ khác",
        };
      }

      const nextPayload = JSON.stringify({
        instanceId,
        hostLabel: hostLabel || current?.hostLabel || "server",
        updatedAtMs: now,
        expiresAtMs,
      });

      await client.query(
        `INSERT INTO app_meta (meta_key, meta_value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (meta_key)
         DO UPDATE SET meta_value = EXCLUDED.meta_value, updated_at = NOW()`,
        [metaKey, nextPayload]
      );

      await client.query("COMMIT");
      return {
        supported: true,
        acquired: true,
        holderInstanceId: instanceId,
        holderLabel: hostLabel,
      };
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }
  } catch {
    return { supported: false, acquired: true, holderInstanceId: instanceId, holderLabel: hostLabel };
  }
}

export interface TelegramPollLeaseInfo {
  supported: boolean;
  active: boolean;
  holderInstanceId?: string;
  holderLabel?: string;
  expiresAtMs?: number;
}

export async function getTelegramPollLeaseInfo(tokenHash: string): Promise<TelegramPollLeaseInfo> {
  const pool = getPool();
  if (!pool || !tokenHash) {
    return { supported: false, active: false };
  }
  try {
    await ensureSchema(pool);
    const metaKey = `telegram_poll_lease_${tokenHash}`;
    const existingRes = await pool.query<{ meta_value: string }>(
      `SELECT meta_value FROM app_meta WHERE meta_key = $1 LIMIT 1`,
      [metaKey]
    );
    if (!existingRes.rows[0]?.meta_value) {
      return { supported: true, active: false };
    }
    const parsed = JSON.parse(existingRes.rows[0].meta_value);
    const now = Date.now();
    const active = Boolean(parsed?.instanceId) && typeof parsed?.expiresAtMs === "number" && parsed.expiresAtMs > now;
    return {
      supported: true,
      active,
      holderInstanceId: parsed?.instanceId,
      holderLabel: parsed?.hostLabel || undefined,
      expiresAtMs: parsed?.expiresAtMs,
    };
  } catch {
    return { supported: false, active: false };
  }
}

export async function loadStoredTelegramSettingsFromDb(): Promise<{
  botToken: string;
  defaultChatId: string;
  enabled: boolean;
} | null> {
  const pool = getPool();
  if (!pool) return null;
  try {
    const cached = serverReadCache.getBucket("settings");
    let first: unknown = null;
    if (cached) {
      dataTransferMonitor.recordDbRead({
        operation: "app_buckets:settings_telegram",
        cacheHit: true,
        estimatedBytes: cached.estimatedBytes,
      });
      first = Array.isArray(cached.items) ? cached.items[0] : null;
    } else {
      await ensureSchema(pool);
      const res = await pool.query<{ items: unknown; updated_at_ms: string | number }>(
        `SELECT items, updated_at_ms FROM app_buckets WHERE bucket_key = 'settings' LIMIT 1`
      );
      const row = res.rows[0];
      const items = Array.isArray(row?.items) ? (row.items as Record<string, unknown>[]) : [];
      const saved = serverReadCache.setBucket({
        bucketKey: "settings",
        items,
        updatedAtMs: Number(row?.updated_at_ms || 0),
      });
      dataTransferMonitor.recordDbRead({
        operation: "app_buckets:settings_telegram",
        cacheHit: false,
        estimatedBytes: saved.estimatedBytes,
        rowsReturned: res.rows.length,
      });
      first = items[0] ?? null;
    }
    if (!first || typeof first !== "object") return null;
    const obj = first as Record<string, unknown>;
    const botToken = typeof obj.telegramBotToken === "string" ? obj.telegramBotToken.trim() : "";
    if (!botToken) return null;
    const defaultChatId =
      typeof obj.defaultTelegramChatId === "string" ? obj.defaultTelegramChatId.trim() : "";
    const enabled = obj.telegramQaEnabled !== false;
    return { botToken, defaultChatId, enabled };
  } catch {
    return null;
  }
}

export async function releaseTelegramPollLease(tokenHash: string, instanceId: string): Promise<void> {
  const pool = getPool();
  if (!pool || !tokenHash) return;

  try {
    await ensureSchema(pool);
    const metaKey = `telegram_poll_lease_${tokenHash}`;
    const existingRes = await pool.query<{ meta_value: string }>(
      `SELECT meta_value FROM app_meta WHERE meta_key = $1 LIMIT 1`,
      [metaKey]
    );
    if (!existingRes.rows[0]?.meta_value) return;

    const current = JSON.parse(existingRes.rows[0].meta_value);
    if (current?.instanceId === instanceId) {
      await pool.query(`DELETE FROM app_meta WHERE meta_key = $1`, [metaKey]);
    }
  } catch {
    // ignore release errors on shutdown
  }
}

export async function loadTelegramUpdateOffsetFromDb(tokenHash: string): Promise<number> {
  const pool = getPool();
  if (!pool || !tokenHash) return 0;
  try {
    await ensureSchema(pool);
    const metaKey = `telegram_update_offset_${tokenHash}`;
    const res = await pool.query<{ meta_value: string }>(
      `SELECT meta_value FROM app_meta WHERE meta_key = $1 LIMIT 1`,
      [metaKey]
    );
    const parsed = parseInt(res.rows[0]?.meta_value || "0", 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export async function saveTelegramUpdateOffsetToDb(tokenHash: string, offset: number): Promise<void> {
  const pool = getPool();
  if (!pool || !tokenHash || !Number.isFinite(offset) || offset <= 0) return;
  try {
    await ensureSchema(pool);
    const metaKey = `telegram_update_offset_${tokenHash}`;
    await pool.query(
      `INSERT INTO app_meta (meta_key, meta_value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (meta_key)
       DO UPDATE SET meta_value = EXCLUDED.meta_value, updated_at = NOW()`,
      [metaKey, String(Math.floor(offset))]
    );
  } catch {
    // non-fatal
  }
}

export async function claimTelegramUpdateOnce(
  tokenHash: string,
  updateId: number,
  chatId: string | number,
  messageId?: number
): Promise<boolean> {
  const pool = getPool();
  if (!pool || !tokenHash || !Number.isFinite(updateId) || updateId <= 0) return true;
  try {
    await ensureSchema(pool);
    const metaKey = `tg_upd_${tokenHash}_${Math.floor(updateId)}_${String(chatId)}_${
      Number.isFinite(messageId) ? Math.floor(Number(messageId)) : 0
    }`;
    const res = await pool.query(
      `INSERT INTO app_meta (meta_key, meta_value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (meta_key) DO NOTHING
       RETURNING meta_key`,
      [metaKey, new Date().toISOString()]
    );
    if (Math.random() < 0.04) {
      await pool
        .query(
          `DELETE FROM app_meta WHERE meta_key LIKE 'tg_upd_%' AND updated_at < NOW() - INTERVAL '2 days'`
        )
        .catch(() => {});
    }
    return (res.rowCount || 0) > 0;
  } catch {
    // If DB temporarily fails, let in-memory Set handle deduplication
    return true;
  }
}

async function getSessionSecret(pool: Pool): Promise<string> {
  const envSecret = (process.env.AUTH_SESSION_SECRET || "").trim();
  if (envSecret.length >= 16) {
    return envSecret;
  }
  if (cachedSessionSecret) return cachedSessionSecret;

  await ensureSchema(pool);
  const existing = await pool.query<{ meta_value: string }>(
    `SELECT meta_value FROM app_meta WHERE meta_key = 'session_secret' LIMIT 1`
  );
  if (existing.rows[0]?.meta_value) {
    cachedSessionSecret = existing.rows[0].meta_value;
    return cachedSessionSecret;
  }

  const generated = crypto.randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO app_meta (meta_key, meta_value)
     VALUES ('session_secret', $1)
     ON CONFLICT (meta_key) DO NOTHING`,
    [generated]
  );

  const recheck = await pool.query<{ meta_value: string }>(
    `SELECT meta_value FROM app_meta WHERE meta_key = 'session_secret' LIMIT 1`
  );
  cachedSessionSecret = recheck.rows[0]?.meta_value || generated;
  return cachedSessionSecret;
}

function signSessionToken(payload: PgSessionPayload, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

function verifySessionToken(token: string, secret: string): PgSessionPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as PgSessionPayload;
    if (!decoded || !decoded.userId || !decoded.exp || decoded.exp < Date.now()) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

const SESSION_REVOCATION_META_KEY = "session_revocation_state_v1";

export function getTokenRevocationKey(session: Pick<PgSessionPayload, "jti">, rawToken: string): string {
  if (typeof session.jti === "string" && session.jti.trim()) {
    return session.jti.trim();
  }
  return `legacy_${crypto.createHash("sha256").update(rawToken, "utf8").digest("hex").slice(0, 32)}`;
}

export function pruneRevocationState(
  state: Partial<SessionRevocationState> | null | undefined,
  nowMs = Date.now()
): SessionRevocationState {
  const revokedJtis: Record<string, number> = {};
  const rawRevoked = state?.revokedJtis && typeof state.revokedJtis === "object" ? state.revokedJtis : {};
  const activeEntries = Object.entries(rawRevoked)
    .filter(([, exp]) => typeof exp === "number" && exp > nowMs)
    .sort((a, b) => a[1] - b[1])
    .slice(-1000);
  for (const [k, exp] of activeEntries) {
    revokedJtis[k] = exp;
  }

  const userMinIatMs: Record<string, number> = {};
  const rawMin = state?.userMinIatMs && typeof state.userMinIatMs === "object" ? state.userMinIatMs : {};
  for (const [uid, minIat] of Object.entries(rawMin)) {
    if (uid && typeof minIat === "number" && minIat > 0) {
      userMinIatMs[uid] = minIat;
    }
  }
  return { revokedJtis, userMinIatMs };
}

export function evaluateSessionValidity(params: {
  token: string;
  session: PgSessionPayload | null;
  state: SessionRevocationState;
  users: StaffLoginRecord[];
  usersExistInDb: boolean;
  staffProfiles: StaffProfile[];
  nowMs?: number;
}):
  | { valid: true; session: PgSessionPayload }
  | { valid: false; reason: string } {
  const nowMs = params.nowMs ?? Date.now();
  const { token, session, state, users, usersExistInDb, staffProfiles } = params;
  if (!session || !session.userId || !session.exp || session.exp < nowMs) {
    return { valid: false, reason: "Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại." };
  }

  const tokenKey = getTokenRevocationKey(session, token);
  const revokedUntil = state.revokedJtis[tokenKey];
  if (typeof revokedUntil === "number" && revokedUntil > nowMs) {
    return { valid: false, reason: "Phiên đăng nhập đã đăng xuất hoặc bị thu hồi." };
  }

  const minIat = state.userMinIatMs[session.userId];
  const tokenIat = typeof session.iat === "number" && Number.isFinite(session.iat) ? session.iat : 0;
  if (typeof minIat === "number" && minIat > 0 && tokenIat < minIat) {
    return {
      valid: false,
      reason: "Phiên đăng nhập không còn hiệu lực do thay đổi mật khẩu hoặc trạng thái tài khoản.",
    };
  }

  if (usersExistInDb) {
    const matched = users.find((u) => u.id === session.userId);
    if (!matched) {
      return { valid: false, reason: "Tài khoản không còn tồn tại trong hệ thống." };
    }
    if (
      isUserAccountBlockedOrResigned(
        {
          id: matched.id,
          name: matched.name,
          role: matched.role as User["role"],
          status: typeof matched.status === "string" ? matched.status : undefined,
        },
        staffProfiles
      )
    ) {
      return {
        valid: false,
        reason: "Tài khoản nhân viên đã nghỉ việc hoặc ngừng hoạt động.",
      };
    }
    return {
      valid: true,
      session: {
        ...session,
        role: matched.role || session.role,
        name: matched.name || session.name,
      },
    };
  }

  if (session.userId !== "USR-ADMIN" && session.role !== "Admin") {
    return { valid: false, reason: "Phiên làm việc chưa được kích hoạt hợp lệ." };
  }
  return { valid: true, session };
}

async function loadSessionRevocationState(pool: Pool): Promise<SessionRevocationState> {
  await ensureSchema(pool);
  const res = await pool.query<{ meta_value: string }>(
    `SELECT meta_value FROM app_meta WHERE meta_key = $1 LIMIT 1`,
    [SESSION_REVOCATION_META_KEY]
  );
  if (!res.rows[0]?.meta_value) {
    return { revokedJtis: {}, userMinIatMs: {} };
  }
  try {
    return pruneRevocationState(JSON.parse(res.rows[0].meta_value) as SessionRevocationState);
  } catch {
    return { revokedJtis: {}, userMinIatMs: {} };
  }
}

async function mutateSessionRevocationState(
  pool: Pool,
  mutator: (state: SessionRevocationState, nowMs: number) => void
): Promise<SessionRevocationState> {
  await ensureSchema(pool);
  const nowMs = Date.now();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existingRes = await client.query<{ meta_value: string }>(
      `SELECT meta_value FROM app_meta WHERE meta_key = $1 FOR UPDATE`,
      [SESSION_REVOCATION_META_KEY]
    );
    let parsed: SessionRevocationState = { revokedJtis: {}, userMinIatMs: {} };
    if (existingRes.rows[0]?.meta_value) {
      try {
        parsed = pruneRevocationState(JSON.parse(existingRes.rows[0].meta_value), nowMs);
      } catch {
        parsed = { revokedJtis: {}, userMinIatMs: {} };
      }
    }
    mutator(parsed, nowMs);
    const cleaned = pruneRevocationState(parsed, nowMs);
    await client.query(
      `INSERT INTO app_meta (meta_key, meta_value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (meta_key)
       DO UPDATE SET meta_value = EXCLUDED.meta_value, updated_at = NOW()`,
      [SESSION_REVOCATION_META_KEY, JSON.stringify(cleaned)]
    );
    await client.query("COMMIT");
    return cleaned;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function recordRevokedTokenInDb(pool: Pool, tokenKey: string, expMs: number): Promise<void> {
  if (!tokenKey) return;
  await mutateSessionRevocationState(pool, (state, nowMs) => {
    state.revokedJtis[tokenKey] = Math.max(expMs || 0, nowMs + SESSION_TTL_MS);
  });
}

const SESSION_LOCK_META_KEY = "session_lock_state_v1";

export function resolveSessionSid(
  session: Pick<PgSessionPayload, "sid" | "jti">,
  rawToken = ""
): string {
  if (typeof session.sid === "string" && session.sid.trim()) {
    return session.sid.trim();
  }
  if (typeof session.jti === "string" && session.jti.trim()) {
    return `legacy_jti_${session.jti.trim()}`;
  }
  return `legacy_${crypto.createHash("sha256").update(rawToken, "utf8").digest("hex").slice(0, 32)}`;
}

export function pruneSessionLockState(
  state: Partial<SessionLockState> | null | undefined,
  nowMs = Date.now()
): SessionLockState {
  const locks: Record<string, SessionLockEntry> = {};
  const rawLocks = state?.locks && typeof state.locks === "object" ? state.locks : {};
  const entries = Object.entries(rawLocks)
    .filter(([, entry]) => {
      if (!entry || typeof entry !== "object") return false;
      if (typeof entry.expMs !== "number" || entry.expMs <= nowMs) return false;
      if (!entry.locked && (entry.failedUnlockAttempts || 0) === 0 && entry.updatedAtMs < nowMs - 24 * 60 * 60 * 1000) {
        return false;
      }
      return Boolean(entry.sid && entry.userId);
    })
    .sort((a, b) => (b[1].updatedAtMs || 0) - (a[1].updatedAtMs || 0))
    .slice(0, 1000);

  for (const [k, entry] of entries) {
    locks[k] = {
      sid: String(entry.sid),
      userId: String(entry.userId),
      locked: Boolean(entry.locked),
      lockedAtMs: Number(entry.lockedAtMs || 0),
      updatedAtMs: Number(entry.updatedAtMs || nowMs),
      expMs: Number(entry.expMs),
      failedUnlockAttempts: Math.max(0, Math.floor(Number(entry.failedUnlockAttempts || 0))),
      lockoutUntilMs: Math.max(0, Math.floor(Number(entry.lockoutUntilMs || 0))),
    };
  }
  return { locks };
}

export function getActiveSessionLock(
  state: SessionLockState | null | undefined,
  sid: string,
  nowMs = Date.now()
): SessionLockEntry | null {
  if (!state || !sid) return null;
  const entry = state.locks[sid];
  if (!entry || !entry.locked) return null;
  if (entry.expMs <= nowMs) return null;
  return entry;
}

export function evaluateUnlockAttemptPolicy(
  entry: Pick<SessionLockEntry, "failedUnlockAttempts" | "lockoutUntilMs"> | null | undefined,
  nowMs = Date.now()
):
  | { allowed: true }
  | {
      allowed: false;
      status: 429;
      retryAfterSeconds: number;
      lockoutUntilMs: number;
      failedAttempts: number;
      error: string;
    } {
  if (entry && typeof entry.lockoutUntilMs === "number" && entry.lockoutUntilMs > nowMs) {
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.lockoutUntilMs - nowMs) / 1000));
    return {
      allowed: false,
      status: 429,
      retryAfterSeconds,
      lockoutUntilMs: entry.lockoutUntilMs,
      failedAttempts: entry.failedUnlockAttempts || 0,
      error: `Nhập sai mật khẩu nhiều lần. Vui lòng chờ ${retryAfterSeconds} giây trước khi thử mở khóa lại.`,
    };
  }
  return { allowed: true };
}

export function computeUnlockFailureTransition(
  prevAttempts: number,
  nowMs = Date.now()
): {
  action: "warn" | "cooldown" | "revoke";
  failedAttempts: number;
  lockoutUntilMs: number;
  retryAfterSeconds: number;
  remainingBeforeCooldown: number;
} {
  const nextAttempts = Math.max(0, Math.floor(prevAttempts)) + 1;
  if (nextAttempts >= 10) {
    return {
      action: "revoke",
      failedAttempts: nextAttempts,
      lockoutUntilMs: 0,
      retryAfterSeconds: 0,
      remainingBeforeCooldown: 0,
    };
  }
  if (nextAttempts >= 8) {
    return {
      action: "cooldown",
      failedAttempts: nextAttempts,
      lockoutUntilMs: nowMs + 120_000,
      retryAfterSeconds: 120,
      remainingBeforeCooldown: 0,
    };
  }
  if (nextAttempts >= 5) {
    return {
      action: "cooldown",
      failedAttempts: nextAttempts,
      lockoutUntilMs: nowMs + 30_000,
      retryAfterSeconds: 30,
      remainingBeforeCooldown: 0,
    };
  }
  return {
    action: "warn",
    failedAttempts: nextAttempts,
    lockoutUntilMs: 0,
    retryAfterSeconds: 0,
    remainingBeforeCooldown: 5 - nextAttempts,
  };
}

async function loadSessionLockState(pool: Pool): Promise<SessionLockState> {
  await ensureSchema(pool);
  const res = await pool.query<{ meta_value: string }>(
    `SELECT meta_value FROM app_meta WHERE meta_key = $1 LIMIT 1`,
    [SESSION_LOCK_META_KEY]
  );
  if (!res.rows[0]?.meta_value) {
    return { locks: {} };
  }
  try {
    return pruneSessionLockState(JSON.parse(res.rows[0].meta_value) as SessionLockState);
  } catch {
    return { locks: {} };
  }
}

async function mutateSessionLockState(
  pool: Pool,
  mutator: (state: SessionLockState, nowMs: number) => void
): Promise<SessionLockState> {
  await ensureSchema(pool);
  const nowMs = Date.now();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existingRes = await client.query<{ meta_value: string }>(
      `SELECT meta_value FROM app_meta WHERE meta_key = $1 FOR UPDATE`,
      [SESSION_LOCK_META_KEY]
    );
    let parsed: SessionLockState = { locks: {} };
    if (existingRes.rows[0]?.meta_value) {
      try {
        parsed = pruneSessionLockState(JSON.parse(existingRes.rows[0].meta_value), nowMs);
      } catch {
        parsed = { locks: {} };
      }
    }
    mutator(parsed, nowMs);
    const cleaned = pruneSessionLockState(parsed, nowMs);
    await client.query(
      `INSERT INTO app_meta (meta_key, meta_value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (meta_key)
       DO UPDATE SET meta_value = EXCLUDED.meta_value, updated_at = NOW()`,
      [SESSION_LOCK_META_KEY, JSON.stringify(cleaned)]
    );
    await client.query("COMMIT");
    return cleaned;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function clearSessionLockForUsersInDb(pool: Pool, userIds: string[]): Promise<void> {
  const idSet = new Set(userIds.map((u) => u.trim()).filter(Boolean));
  if (idSet.size === 0) return;
  await mutateSessionLockState(pool, (state) => {
    for (const [sid, entry] of Object.entries(state.locks)) {
      if (idSet.has(entry.userId)) {
        delete state.locks[sid];
      }
    }
  }).catch(() => {});
}

async function appendServerSecurityAuditLog(
  pool: Pool,
  req: Request,
  session: Pick<PgSessionPayload, "userId" | "name" | "role">,
  action: string,
  details?: Record<string, unknown>
): Promise<void> {
  const client = await pool.connect();
  try {
    await ensureSchema(pool);
    await client.query("BEGIN");
    const existingRes = await client.query<{ items: unknown }>(
      `SELECT items FROM app_buckets WHERE bucket_key = 'audit_logs' FOR UPDATE`
    );
    const currentLogs: Record<string, unknown>[] = Array.isArray(existingRes.rows[0]?.items)
      ? (existingRes.rows[0].items as Record<string, unknown>[])
      : [];
    const nowMs = Date.now();
    const logItem: Record<string, unknown> = {
      id: `LOG-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
      userEmail: `${session.userId.toLowerCase()}@hospital.vn`,
      userName: session.name || session.userId,
      userRole: session.role || "Staff",
      action,
      module: "User",
      timestamp: new Date(nowMs).toLocaleString("sv-SE").replace("T", " "),
      ipAddress: resolveTrustedClientIp(req),
      device: String(req.headers["user-agent"] || "Server Auth").slice(0, 80),
      newData: details ? JSON.stringify(details) : undefined,
    };
    const nextLogs = [logItem, ...currentLogs].slice(0, 250);
    await client.query(
      `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
       VALUES ('audit_logs', $1::jsonb, $2, $3, $4, $5, NOW())
       ON CONFLICT (bucket_key)
       DO UPDATE SET items = EXCLUDED.items, item_count = EXCLUDED.item_count, updated_by_id = EXCLUDED.updated_by_id, updated_by_name = EXCLUDED.updated_by_name, updated_at_ms = EXCLUDED.updated_at_ms, updated_at = NOW()`,
      [JSON.stringify(nextLogs), nextLogs.length, session.userId, session.name || session.userId, nowMs]
    );
    await syncNormalizedRowsFromBucketInTx(
      client,
      "audit_logs",
      nextLogs,
      session.userId,
      session.name || session.userId,
      nowMs,
      false
    );
    await client.query("COMMIT");
    broadcastPostgresChange(pool, {
      type: "bucket",
      key: "audit_logs",
      updatedAtMs: nowMs,
      actorId: session.userId,
    });
  } catch {
    await client.query("ROLLBACK").catch(() => {});
  } finally {
    client.release();
  }
}

async function revokeUserSessionsInDb(pool: Pool, userIds: string[]): Promise<number> {
  const uniqueIds = Array.from(new Set(userIds.map((u) => u.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return Date.now() + 1;
  let cutoffMs = Date.now() + 1;
  await mutateSessionRevocationState(pool, (state, nowMs) => {
    const maxPrev = uniqueIds.reduce(
      (maxVal, uid) => Math.max(maxVal, state.userMinIatMs[uid] || 0),
      0
    );
    cutoffMs = Math.max(nowMs + 1, maxPrev + 1);
    for (const uid of uniqueIds) {
      state.userMinIatMs[uid] = cutoffMs;
    }
  });
  await clearSessionLockForUsersInDb(pool, uniqueIds);
  return cutoffMs;
}

function parseCookies(req: Request): Record<string, string> {
  const raw = req.headers.cookie;
  if (!raw) return {};
  const result: Record<string, string> = {};
  raw.split(";").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx <= 0) return;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  });
  return result;
}

const SCRYPT_PREFIX = "scrypt$";
const LOGIN_RATE_WINDOW_MS = 2 * 60 * 1000;
const LOGIN_RATE_MAX_PAIR = 10;
const LOGIN_RATE_MAX_IP = 30;
const LOGIN_RATE_MAX_ID = 20;
const authFailureTracker = new Map<string, { count: number; resetAt: number }>();
const resetRequestIpTracker = new Map<string, { count: number; resetAt: number }>();
const RESET_REQUEST_IP_WINDOW_MS = 10 * 60 * 1000;
const RESET_REQUEST_IP_MAX = 5;
const RESET_REQUEST_ACCOUNT_COOLDOWN_MS = 5 * 60 * 1000;

export interface AuthRateDescriptor {
  pairKey: string;
  ipKey: string;
  idKey: string;
}

export function resolveTrustedClientIp(req: Pick<Request, "ip" | "socket">): string {
  const raw = String(req.ip || req.socket?.remoteAddress || "").trim();
  const normalized = raw.replace(/^::ffff:/i, "").slice(0, 64);
  return normalized || "unknown";
}

export function buildAuthRateKeys(ip: string, identifier: string): AuthRateDescriptor {
  const safeIp = String(ip || "unknown").trim().slice(0, 64) || "unknown";
  const safeId = String(identifier || "unknown").trim().toLowerCase().slice(0, 80) || "unknown";
  return {
    pairKey: `pair::${safeIp}::${safeId}`,
    ipKey: `ip::${safeIp}`,
    idKey: `id::${safeId}`,
  };
}

function getAuthRateKey(req: Request, identifier: string): AuthRateDescriptor {
  return buildAuthRateKeys(resolveTrustedClientIp(req), identifier);
}

export function consumeFixedWindowRateLimit(
  tracker: Map<string, { count: number; resetAt: number }>,
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now()
): boolean {
  if (tracker.size > 4000) {
    for (const [k, v] of tracker.entries()) {
      if (v.resetAt <= now) tracker.delete(k);
    }
    if (tracker.size > 4000) tracker.clear();
  }
  const existing = tracker.get(key);
  if (!existing || existing.resetAt <= now) {
    tracker.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (existing.count >= limit) {
    return false;
  }
  existing.count += 1;
  return true;
}

function isTrackerOverLimit(key: string, limit: number, now = Date.now()): boolean {
  const entry = authFailureTracker.get(key);
  if (!entry) return false;
  if (entry.resetAt <= now) {
    authFailureTracker.delete(key);
    return false;
  }
  return entry.count >= limit;
}

export function checkAuthRateLimited(
  rateKey: AuthRateDescriptor,
  now = Date.now()
): boolean {
  return (
    isTrackerOverLimit(rateKey.pairKey, LOGIN_RATE_MAX_PAIR, now) ||
    isTrackerOverLimit(rateKey.ipKey, LOGIN_RATE_MAX_IP, now) ||
    isTrackerOverLimit(rateKey.idKey, LOGIN_RATE_MAX_ID, now)
  );
}

function incrementFailureKey(key: string, now = Date.now()): void {
  if (authFailureTracker.size > 4000) {
    for (const [k, v] of authFailureTracker.entries()) {
      if (v.resetAt <= now) authFailureTracker.delete(k);
    }
    if (authFailureTracker.size > 4000) authFailureTracker.clear();
  }
  const existing = authFailureTracker.get(key);
  if (!existing || existing.resetAt <= now) {
    authFailureTracker.set(key, { count: 1, resetAt: now + LOGIN_RATE_WINDOW_MS });
  } else {
    existing.count += 1;
  }
}

export function recordAuthFailure(rateKey: AuthRateDescriptor, now = Date.now()): void {
  incrementFailureKey(rateKey.pairKey, now);
  incrementFailureKey(rateKey.ipKey, now);
  incrementFailureKey(rateKey.idKey, now);
}

export function clearAuthFailures(rateKey: AuthRateDescriptor): void {
  authFailureTracker.delete(rateKey.pairKey);
}

export function sanitizePublicServerError(
  err: unknown,
  fallback = "Đã xảy ra lỗi xử lý trên máy chủ."
): string {
  if (isPostgresQuotaExceededError(err)) {
    return POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI;
  }

  const explicitStatus = Number((err as { statusCode?: number; status?: number })?.statusCode ?? (err as { status?: number })?.status);
  const rawMessage = typeof (err as { message?: unknown })?.message === "string"
    ? (err as { message: string }).message.trim()
    : "";

  if (!rawMessage) return fallback;

  // Never leak SQL schema/driver internals, file paths, or connection strings on 5xx errors
  const looksInternalOrSql =
    /(SELECT|INSERT|UPDATE|DELETE|FROM|WHERE|JOIN|CONSTRAINT|PG_|SQL|ECONN|ETIMEDOUT|ENOTFOUND|relation\s+"|column\s+"|syntax error|duplicate key|violates|postgres|scrypt|stack|\bat\s+\S+\.(ts|js|cjs):\d+)/i.test(
      rawMessage
    );

  if (looksInternalOrSql) {
    return fallback;
  }

  if (Number.isFinite(explicitStatus) && explicitStatus >= 400 && explicitStatus < 500) {
    return rawMessage.slice(0, 240);
  }

  return fallback;
}

export function isHashedPassword(stored?: unknown): stored is string {
  if (typeof stored !== "string" || !stored.startsWith(SCRYPT_PREFIX)) return false;
  const parts = stored.split("$");
  return parts.length === 3 && Boolean(parts[1]) && Boolean(parts[2]);
}

export function hashPasswordScrypt(plain: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(plain, salt, 64).toString("hex");
  return `${SCRYPT_PREFIX}${salt}$${derived}`;
}

export function verifyPasswordConstantTime(plain: string, stored: string): boolean {
  if (isHashedPassword(stored)) {
    const [, saltHex, hashHex] = stored.split("$");
    try {
      const expectedBuf = Buffer.from(hashHex, "hex");
      const actualBuf = crypto.scryptSync(plain, saltHex, 64);
      if (expectedBuf.length !== actualBuf.length) return false;
      return crypto.timingSafeEqual(expectedBuf, actualBuf);
    } catch {
      return false;
    }
  }
  const plainDigest = crypto.createHash("sha256").update(plain, "utf8").digest();
  const storedDigest = crypto.createHash("sha256").update(stored, "utf8").digest();
  return crypto.timingSafeEqual(plainDigest, storedDigest);
}

export function verifyStoredCredentialStrict(
  storedPassword: unknown,
  inputPassword: string
): { valid: boolean; reason?: "MISSING_PASSWORD" | "MISMATCH" } {
  const stored = typeof storedPassword === "string" ? storedPassword.trim() : "";
  if (!stored) {
    return { valid: false, reason: "MISSING_PASSWORD" };
  }
  if (!inputPassword || !verifyPasswordConstantTime(inputPassword, stored)) {
    return { valid: false, reason: "MISMATCH" };
  }
  return { valid: true };
}

export function verifyBootstrapAdminCredential(
  inputPassword: string,
  envInitialPassword?: string
): { valid: boolean; reason?: "BOOTSTRAP_PASSWORD_NOT_SET" | "MISMATCH" } {
  const configured = (envInitialPassword || "").trim();
  if (configured.length < 6) {
    return { valid: false, reason: "BOOTSTRAP_PASSWORD_NOT_SET" };
  }
  if (!inputPassword || !verifyPasswordConstantTime(inputPassword, configured)) {
    return { valid: false, reason: "MISMATCH" };
  }
  return { valid: true };
}

export function evaluateNonPgAccessPolicy(
  nodeEnv: string | undefined,
  hasPool: boolean
): "use_pg_auth" | "fail_closed" | "dev_preview" {
  if (hasPool) return "use_pg_auth";
  if (String(nodeEnv || "").trim().toLowerCase() === "production") {
    return "fail_closed";
  }
  return "dev_preview";
}

function scrubBucketItemsForClient(
  bucketKey: string,
  items: unknown,
  viewerIsAdmin: boolean
): Record<string, unknown>[] {
  if (!Array.isArray(items)) return [];
  if (bucketKey === "users") {
    return items.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return {};
      const copy = { ...(item as Record<string, unknown>) };
      const hasPw = typeof copy.password === "string" && copy.password.length > 0;
      delete copy.password;
      copy.hasPassword = hasPw;
      return copy;
    });
  }
  if (bucketKey === "settings") {
    return items.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return {};
      const copy = { ...(item as Record<string, unknown>) };
      const rawToken = typeof copy.telegramBotToken === "string" ? copy.telegramBotToken.trim() : "";
      delete copy.telegramBotToken;
      copy.hasTelegramBotToken = Boolean(rawToken);
      if (viewerIsAdmin && rawToken.length >= 8) {
        copy.telegramBotTokenHint = `••••${rawToken.slice(-6)}`;
      } else {
        delete copy.telegramBotTokenHint;
      }
      return copy;
    });
  }
  return items as Record<string, unknown>[];
}

function extractTokenFromRequest(req: Request): string {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const t = authHeader.slice(7).trim();
    if (t) return t;
  }
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  return "";
}

function isHttpsRequest(req: Request): boolean {
  const fwdProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return Boolean(req.secure || fwdProto === "https");
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps = isHttpsRequest(req);
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    "HttpOnly",
  ];
  if (isHttps) {
    attrs.push("Secure", "SameSite=None", "Partitioned");
  } else {
    attrs.push("SameSite=Lax");
  }
  res.append("Set-Cookie", attrs.join("; "));
}

function clearSessionCookie(req: Request, res: Response): void {
  const isHttps = isHttpsRequest(req);
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "Max-Age=0",
    "HttpOnly",
  ];
  if (isHttps) {
    attrs.push("Secure", "SameSite=None", "Partitioned");
  } else {
    attrs.push("SameSite=Lax");
  }
  res.append("Set-Cookie", attrs.join("; "));
}

function sanitizeBucketItems(rawItems: unknown, bucketKey?: string): Record<string, unknown>[] {
  if (!Array.isArray(rawItems)) return [];
  const cap = bucketKey === "audit_logs" ? 250 : 2000;
  return rawItems.slice(0, cap).map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {};
    }
    const copy = { ...(item as Record<string, unknown>) };
    delete copy.rawFileData;
    return copy;
  });
}

async function getStoredUsers(pool: Pool): Promise<{ users: StaffLoginRecord[]; existsInDb: boolean }> {
  await ensureSchema(pool);
  const res = await pool.query<{ items: unknown }>(
    `SELECT items FROM app_buckets WHERE bucket_key = 'users' LIMIT 1`
  );
  if (!res.rows[0] || !Array.isArray(res.rows[0].items) || res.rows[0].items.length === 0) {
    return { users: [], existsInDb: false };
  }
  const list = res.rows[0].items.filter(
    (u): u is StaffLoginRecord => Boolean(u && typeof u === "object" && (u as StaffLoginRecord).id)
  );
  return { users: list, existsInDb: list.length > 0 };
}

async function getStoredStaffProfiles(pool: Pool): Promise<StaffProfile[]> {
  await ensureSchema(pool);
  const res = await pool.query<{ items: unknown }>(
    `SELECT items FROM app_buckets WHERE bucket_key = 'staff_profiles' LIMIT 1`
  );
  if (!res.rows[0] || !Array.isArray(res.rows[0].items)) {
    return [];
  }
  return res.rows[0].items.filter(
    (s): s is StaffProfile => Boolean(s && typeof s === "object")
  );
}

const RBAC_GUARDED_BUCKETS = new Set<string>([
  "users",
  "staff_profiles",
  "equipment",
  "departments",
  "rooms",
  "settings",
  "leave_requests",
  "audit_logs",
  "sync_history",
  "integration_endpoints",
  "integration_payloads",
  "tasks",
  "documents",
  "notifications",
  "shifts",
  "work_task_rows",
  "meetings",
  "meeting_items",
  "messages",
  "channels",
  "announcements",
  "training_courses",
  "equipment_duration_defaults",
]);

const SETTINGS_NON_PRIVILEGED_KEYS = [
  "theme",
  "aiWebSearchEnabled",
  "assistantMemories",
  "telegramBotToken",
  "hasTelegramBotToken",
  "telegramBotTokenHint",
];

const AUDIT_LOG_CAP = 250;
const SYNC_HISTORY_CAP = 80;

function stableStringify(val: unknown): string {
  if (val === null || val === undefined) return String(val);
  if (typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map(stableStringify).join(",") + "]";
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
}

function stripObjectKeys(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const copy = { ...obj };
  for (const k of keys) {
    delete copy[k];
  }
  return copy;
}

function isPureNewIssueReport(prevEq: EquipmentItem, nextEq: EquipmentItem): boolean {
  const prevLogs: RepairLog[] = Array.isArray(prevEq.repairHistory) ? prevEq.repairHistory : [];
  const nextLogs: RepairLog[] = Array.isArray(nextEq.repairHistory) ? nextEq.repairHistory : [];
  if (nextLogs.length <= prevLogs.length) return false;

  const nextMap = new Map<string, RepairLog>();
  for (const log of nextLogs) {
    if (log && log.id) nextMap.set(log.id, log);
  }
  for (const prevLog of prevLogs) {
    const matched = prevLog?.id ? nextMap.get(prevLog.id) : undefined;
    if (!matched || stableStringify(matched) !== stableStringify(prevLog)) {
      return false;
    }
  }
  const statusAllowed =
    nextEq.status === prevEq.status ||
    nextEq.status === "Sự cố hỏng hóc" ||
    nextEq.status === "Tạm ngưng";
  return statusAllowed;
}

function getPrivilegeEscalationError(
  prevObj: Record<string, unknown> | undefined,
  nextObj: Record<string, unknown>
): string | null {
  if (isAdminIdentity(nextObj as unknown as User, nextObj as unknown as StaffProfile)) {
    return "Chỉ Admin hệ thống mới có quyền gán hoặc chỉnh sửa tài khoản vai trò Admin.";
  }
  const prevOverrides =
    prevObj && typeof prevObj.permissionOverrides === "object" && prevObj.permissionOverrides
      ? (prevObj.permissionOverrides as Record<string, unknown>)
      : {};
  const nextOverrides =
    typeof nextObj.permissionOverrides === "object" && nextObj.permissionOverrides
      ? (nextObj.permissionOverrides as Record<string, unknown>)
      : {};

  if (nextOverrides.canConfigureRBAC === true && prevOverrides.canConfigureRBAC !== true) {
    return "Chỉ Admin hệ thống mới được cấp quyền điều chỉnh phân quyền (RBAC).";
  }
  if (nextOverrides.allowCrossScopeEdit === true && prevOverrides.allowCrossScopeEdit !== true) {
    return "Chỉ Admin hệ thống mới được cấp quyền mở rộng quản lý vượt phạm vi Bộ phận/Phòng.";
  }
  return null;
}

async function resolveServerRbacContext(
  pool: Pool,
  session: PgSessionPayload,
  extraBucketKey?: string
) {
  const keys = Array.from(
    new Set(["users", "staff_profiles", "departments", "rooms", ...(extraBucketKey ? [extraBucketKey] : [])])
  );
  const rowsRes = await pool.query<{ bucket_key: string; items: unknown }>(
    `SELECT bucket_key, items FROM app_buckets WHERE bucket_key = ANY($1::text[])`,
    [keys]
  );

  const rowMap = new Map<string, Record<string, unknown>[]>();
  for (const row of rowsRes.rows) {
    rowMap.set(row.bucket_key, Array.isArray(row.items) ? (row.items as Record<string, unknown>[]) : []);
  }

  const users = (rowMap.get("users") || []) as unknown as User[];
  const staffProfiles = (rowMap.get("staff_profiles") || []) as unknown as StaffProfile[];
  const departments = (rowMap.get("departments") || []) as unknown as DepartmentUnit[];
  const rooms = (rowMap.get("rooms") || []) as unknown as ParaclinicalRoom[];

  const matchedDbUser = users.find((u) => u.id === session.userId);
  const effectiveUser: Partial<User> | null = matchedDbUser
    ? matchedDbUser
    : users.length === 0 && (session.userId === "USR-ADMIN" || session.role === "Admin")
      ? { id: session.userId, name: session.name, role: "Admin", managementLevel: "admin" }
      : null;

  const actorAccess = resolveEffectiveUserAccess(effectiveUser, staffProfiles, departments, rooms);

  return {
    rowMap,
    users,
    staffProfiles,
    departments,
    rooms,
    matchedDbUser,
    actorAccess,
  };
}

export function evaluateBucketRbacPolicy(params: {
  sessionUserId: string;
  actorAccess: ReturnType<typeof resolveEffectiveUserAccess>;
  matchedDbUser?: User | StaffLoginRecord;
  bucketKey: string;
  safeItems: Record<string, unknown>[];
  prevItems: Record<string, unknown>[];
  usersExistInDb: boolean;
  users: User[];
  staffProfiles: StaffProfile[];
  departments: DepartmentUnit[];
  rooms: ParaclinicalRoom[];
}): { allowed: true } | { allowed: false; status: number; error: string } {
  const {
    sessionUserId,
    actorAccess,
    matchedDbUser,
    bucketKey,
    safeItems,
    prevItems,
    usersExistInDb,
    users,
    staffProfiles,
    rooms,
    departments,
  } = params;

  if (!RBAC_GUARDED_BUCKETS.has(bucketKey)) {
    return { allowed: true };
  }

  if (!actorAccess.userId) {
    return {
      allowed: false,
      status: 403,
      error: "Tài khoản không tồn tại trong cơ sở dữ liệu hoặc không đủ quyền thực hiện thao tác.",
    };
  }

  if (matchedDbUser && String(matchedDbUser.status || "").trim().toLowerCase() === "inactive") {
    return {
      allowed: false,
      status: 403,
      error: "Tài khoản đã ngừng hoạt động, không thể cập nhật dữ liệu.",
    };
  }

  if (actorAccess.isSystemAdmin) {
    return { allowed: true };
  }

  // Initial empty DB migration must be done by Admin
  if (!usersExistInDb || users.length === 0) {
    return {
      allowed: false,
      status: 403,
      error: "Chỉ Admin mới có quyền khởi tạo dữ liệu phân quyền ban đầu.",
    };
  }

  if (bucketKey === "settings") {
    if (actorAccess.isDepartmentWide) {
      return { allowed: true };
    }
    const prevFirst =
      prevItems[0] && typeof prevItems[0] === "object" ? (prevItems[0] as Record<string, unknown>) : {};
    const nextFirst =
      safeItems[0] && typeof safeItems[0] === "object" ? (safeItems[0] as Record<string, unknown>) : {};
    if (prevItems.length > 0 && safeItems.length === 0) {
      return {
        allowed: false,
        status: 403,
        error: "Chỉ Quản trị viên (Admin) hoặc Trưởng khoa mới có quyền xóa cấu hình hệ thống.",
      };
    }
    const prevSystemOnly = stripObjectKeys(prevFirst, SETTINGS_NON_PRIVILEGED_KEYS);
    const nextSystemOnly = stripObjectKeys(nextFirst, SETTINGS_NON_PRIVILEGED_KEYS);
    if (stableStringify(prevSystemOnly) !== stableStringify(nextSystemOnly)) {
      return {
        allowed: false,
        status: 403,
        error: "Chỉ Quản trị viên (Admin) hoặc Trưởng khoa mới có quyền thay đổi cấu hình hệ thống.",
      };
    }
    return { allowed: true };
  }

  if (bucketKey === "leave_requests") {
    const canApproveLeave =
      actorAccess.isDepartmentWide ||
      Boolean(actorAccess.permissions.canApproveLeave || actorAccess.permissions.canApproveAttendanceLeave);
    if (canApproveLeave) {
      return { allowed: true };
    }
    if (stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }

    const prevById = new Map<string, Record<string, unknown>>();
    for (const item of prevItems) {
      const id = typeof item?.id === "string" ? item.id.trim() : "";
      if (id) prevById.set(id, item);
    }
    const nextIds = new Set<string>();

    for (const nextReq of safeItems) {
      const id = typeof nextReq?.id === "string" ? nextReq.id.trim() : "";
      if (!id) continue;
      nextIds.add(id);
      const prevReq = prevById.get(id);
      if (prevReq && stableStringify(prevReq) === stableStringify(nextReq)) {
        continue;
      }

      const nextUserId = typeof nextReq.userId === "string" ? nextReq.userId.trim() : "";
      if (!nextUserId || nextUserId !== sessionUserId) {
        return {
          allowed: false,
          status: 403,
          error: "Bạn chỉ có quyền tạo hoặc chỉnh sửa đơn nghỉ phép của chính mình.",
        };
      }
      if (prevReq) {
        const prevUserId = typeof prevReq.userId === "string" ? prevReq.userId.trim() : "";
        if (prevUserId && prevUserId !== sessionUserId) {
          return {
            allowed: false,
            status: 403,
            error: "Bạn không có quyền chỉnh sửa đơn nghỉ phép của nhân sự khác.",
          };
        }
        const prevStatus = String(prevReq.status || "").trim();
        if (prevStatus === "Đã phê duyệt" || prevStatus === "Từ chối") {
          return {
            allowed: false,
            status: 403,
            error: "Không thể chỉnh sửa đơn nghỉ phép đã được phê duyệt hoặc từ chối.",
          };
        }
      }

      const nextStatus = String(nextReq.status || "Chờ duyệt").trim();
      if (nextStatus === "Đã phê duyệt" || nextStatus === "Từ chối" || String(nextReq.approvedBy || "").trim()) {
        return {
          allowed: false,
          status: 403,
          error: "Chỉ Admin hoặc Trưởng / Phó khoa mới có quyền phê duyệt hoặc từ chối đơn nghỉ phép.",
        };
      }
    }

    for (const [prevId, prevReq] of prevById.entries()) {
      if (!nextIds.has(prevId)) {
        const prevUserId = typeof prevReq.userId === "string" ? prevReq.userId.trim() : "";
        const prevStatus = String(prevReq.status || "").trim();
        if (prevUserId !== sessionUserId) {
          return {
            allowed: false,
            status: 403,
            error: "Bạn không có quyền xóa đơn nghỉ phép của nhân sự khác.",
          };
        }
        if (prevStatus === "Đã phê duyệt") {
          return {
            allowed: false,
            status: 403,
            error: "Không thể xóa đơn nghỉ phép đã được phê duyệt.",
          };
        }
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "audit_logs") {
    if (stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    const prevById = new Map<string, Record<string, unknown>>();
    const prevIdOrder: string[] = [];
    for (let i = 0; i < prevItems.length; i++) {
      const item = prevItems[i];
      const id = extractEntityRecordId("audit_logs", item, i);
      if (!prevById.has(id)) {
        prevById.set(id, item);
        prevIdOrder.push(id);
      }
    }
    const nextIds = new Set<string>();
    let addedCount = 0;
    for (let i = 0; i < safeItems.length; i++) {
      const nextLog = safeItems[i];
      const id = extractEntityRecordId("audit_logs", nextLog, i);
      nextIds.add(id);
      const prevLog = prevById.get(id);
      if (prevLog) {
        if (stableStringify(prevLog) !== stableStringify(nextLog)) {
          return {
            allowed: false,
            status: 403,
            error: "Chỉ Quản trị viên hệ thống mới có quyền chỉnh sửa nhật ký kiểm toán.",
          };
        }
      } else {
        addedCount++;
      }
    }

    const deletedIds = prevIdOrder.filter((id) => !nextIds.has(id));
    if (deletedIds.length > 0) {
      const tailAllowed = new Set(prevIdOrder.slice(-deletedIds.length));
      const isNaturalRollingEviction =
        safeItems.length >= AUDIT_LOG_CAP &&
        deletedIds.length <= addedCount &&
        deletedIds.every((id) => tailAllowed.has(id));
      if (!isNaturalRollingEviction) {
        return {
          allowed: false,
          status: 403,
          error: "Chỉ Quản trị viên hệ thống mới có quyền xóa nhật ký kiểm toán.",
        };
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "sync_history") {
    if (actorAccess.isDepartmentWide) {
      return { allowed: true };
    }
    if (stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    const prevIdOrder: string[] = [];
    const prevIdSet = new Set<string>();
    for (let i = 0; i < prevItems.length; i++) {
      const id = extractEntityRecordId("sync_history", prevItems[i], i);
      if (!prevIdSet.has(id)) {
        prevIdSet.add(id);
        prevIdOrder.push(id);
      }
    }
    const nextIds = new Set<string>();
    let addedCount = 0;
    for (let i = 0; i < safeItems.length; i++) {
      const id = extractEntityRecordId("sync_history", safeItems[i], i);
      nextIds.add(id);
      if (!prevIdSet.has(id)) addedCount++;
    }
    const deletedIds = prevIdOrder.filter((id) => !nextIds.has(id));
    if (deletedIds.length > 0) {
      const tailAllowed = new Set(prevIdOrder.slice(-deletedIds.length));
      const isNaturalRollingEviction =
        safeItems.length >= SYNC_HISTORY_CAP &&
        deletedIds.length <= addedCount &&
        deletedIds.every((id) => tailAllowed.has(id));
      if (!isNaturalRollingEviction) {
        return {
          allowed: false,
          status: 403,
          error: "Chỉ Admin hoặc Trưởng khoa mới có quyền xóa lịch sử đồng bộ.",
        };
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "integration_endpoints" || bucketKey === "integration_payloads") {
    if (stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    if (!actorAccess.isDepartmentWide && !actorAccess.permissions.canConfigureRBAC) {
      return {
        allowed: false,
        status: 403,
        error: "Chỉ Admin hoặc Trưởng khoa mới có quyền cấu hình hoặc chỉnh sửa dữ liệu tích hợp HIS/LIS.",
      };
    }
    return { allowed: true };
  }

  if (bucketKey === "departments") {
    if (stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    if (!canManageRoomTarget(actorAccess, "manage_departments", undefined, rooms)) {
      return {
        allowed: false,
        status: 403,
        error: "Bạn không có quyền thêm, sửa hoặc xóa cơ cấu Bộ phận (chỉ Admin / Trưởng khoa).",
      };
    }
    return { allowed: true };
  }

  if (bucketKey === "rooms") {
    const prevById = new Map<string, ParaclinicalRoom>();
    for (const item of prevItems as unknown as ParaclinicalRoom[]) {
      if (item?.id) prevById.set(item.id, item);
    }
    const nextIds = new Set<string>();
    const ROOM_RESOURCE_KEYS = [
      "managerInCharge",
      "deputyManager",
      "assignedStaff",
      "equipment",
      "updatedAt",
    ];

    for (const rawNext of safeItems) {
      const nextRoom = rawNext as unknown as ParaclinicalRoom;
      if (!nextRoom?.id) continue;
      nextIds.add(nextRoom.id);
      const prevRoom = prevById.get(nextRoom.id);

      if (!prevRoom) {
        if (
          !canManageRoomTarget(
            actorAccess,
            "create_room",
            { departmentName: nextRoom.departmentSection, room: nextRoom },
            rooms
          )
        ) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền tạo phòng "${nextRoom.name || nextRoom.id}" ngoài phạm vi phụ trách.`,
          };
        }
        continue;
      }

      if (stableStringify(prevRoom) === stableStringify(nextRoom)) continue;

      const onlyResourcesChanged =
        stableStringify(stripObjectKeys(prevRoom as unknown as Record<string, unknown>, ROOM_RESOURCE_KEYS)) ===
        stableStringify(stripObjectKeys(rawNext, ROOM_RESOURCE_KEYS));

      if (onlyResourcesChanged) {
        if (
          !canManageRoomTarget(
            actorAccess,
            "manage_room_resources",
            { departmentName: prevRoom.departmentSection, room: prevRoom },
            rooms
          )
        ) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền điều chỉnh nhân sự/thiết bị của phòng "${prevRoom.name}" (ngoài phạm vi).`,
          };
        }
      } else {
        const canEditPrev = canManageRoomTarget(
          actorAccess,
          "edit_room",
          { departmentName: prevRoom.departmentSection, room: prevRoom },
          rooms
        );
        const canEditNext =
          actorAccess.isDepartmentWide ||
          canManageRoomTarget(
            actorAccess,
            "edit_room",
            { departmentName: nextRoom.departmentSection, room: nextRoom },
            rooms
          );
        if (!canEditPrev || !canEditNext) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền chỉnh sửa thông tin phòng "${prevRoom.name}" ngoài phạm vi quản lý.`,
          };
        }
      }
    }

    for (const prevRoom of prevById.values()) {
      if (!nextIds.has(prevRoom.id)) {
        if (
          !canManageRoomTarget(
            actorAccess,
            "delete_room",
            { departmentName: prevRoom.departmentSection, room: prevRoom },
            rooms
          )
        ) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền xóa phòng "${prevRoom.name}" ngoài phạm vi quản lý.`,
          };
        }
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "equipment") {
    const prevById = new Map<string, EquipmentItem>();
    for (const item of prevItems as unknown as EquipmentItem[]) {
      if (item?.id) prevById.set(item.id, item);
    }
    const nextIds = new Set<string>();
    const LOTO_KEYS = [
      "isLockedOut",
      "lockoutReason",
      "lockoutTriggeredAt",
      "lockoutTriggeredBy",
      "lastSafetyCheck",
      "updatedAt",
    ];
    const MAINT_KEYS = [
      "maintenanceHistory",
      "lastMaintenanceDate",
      "nextMaintenanceDate",
      "status",
      "updatedAt",
    ];
    const REPAIR_KEYS = ["repairHistory", "status", "updatedAt"];

    for (const rawNext of safeItems) {
      const nextEq = rawNext as unknown as EquipmentItem;
      if (!nextEq?.id) continue;
      nextIds.add(nextEq.id);
      const prevEq = prevById.get(nextEq.id);

      if (!prevEq) {
        if (!canManageEquipmentTarget(actorAccess, "create", nextEq, rooms, departments)) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền thêm thiết bị "${nextEq.name || nextEq.id}" vào vị trí này.`,
          };
        }
        continue;
      }

      if (stableStringify(prevEq) === stableStringify(nextEq)) continue;

      const prevRaw = prevEq as unknown as Record<string, unknown>;
      const onlyLotoChanged =
        stableStringify(stripObjectKeys(prevRaw, LOTO_KEYS)) ===
        stableStringify(stripObjectKeys(rawNext, LOTO_KEYS));

      if (onlyLotoChanged) {
        if (!canManageEquipmentTarget(actorAccess, "lockout", prevEq, rooms, departments)) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền Khóa/Mở khóa an toàn (LOTO) cho thiết bị "${prevEq.name}".`,
          };
        }
        continue;
      }

      const onlyMaintChanged =
        stableStringify(stripObjectKeys(prevRaw, MAINT_KEYS)) ===
        stableStringify(stripObjectKeys(rawNext, MAINT_KEYS));

      if (onlyMaintChanged) {
        if (!canManageEquipmentTarget(actorAccess, "maintenance", prevEq, rooms, departments)) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền ghi/sửa nhật ký bảo trì cho thiết bị "${prevEq.name}" (ngoài phạm vi).`,
          };
        }
        continue;
      }

      const onlyRepairChanged =
        stableStringify(stripObjectKeys(prevRaw, REPAIR_KEYS)) ===
        stableStringify(stripObjectKeys(rawNext, REPAIR_KEYS));

      if (onlyRepairChanged) {
        if (isPureNewIssueReport(prevEq, nextEq)) {
          if (!canManageEquipmentTarget(actorAccess, "report_issue", prevEq, rooms, departments)) {
            return {
              allowed: false,
              status: 403,
              error: `Bạn không có quyền báo cáo sự cố thiết bị "${prevEq.name}".`,
            };
          }
        } else if (
          !canManageEquipmentTarget(actorAccess, "repair_manage", prevEq, rooms, departments)
        ) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền sửa/xóa nhật ký sự cố thiết bị "${prevEq.name}" (ngoài phạm vi).`,
          };
        }
        continue;
      }

      const canEditPrev = canManageEquipmentTarget(actorAccess, "edit", prevEq, rooms, departments);
      const canEditNext =
        actorAccess.isDepartmentWide ||
        canManageEquipmentTarget(actorAccess, "edit", nextEq, rooms, departments);
      if (!canEditPrev || !canEditNext) {
        return {
          allowed: false,
          status: 403,
          error: `Bạn không có quyền chỉnh sửa thông tin thiết bị "${prevEq.name}" ngoài phạm vi phụ trách.`,
        };
      }
    }

    for (const prevEq of prevById.values()) {
      if (!nextIds.has(prevEq.id)) {
        if (!canManageEquipmentTarget(actorAccess, "delete", prevEq, rooms, departments)) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền xóa thiết bị "${prevEq.name}" khỏi hệ thống.`,
          };
        }
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "staff_profiles") {
    const prevById = new Map<string, StaffProfile>();
    for (const item of staffProfiles) {
      if (item?.userId) prevById.set(item.userId, item);
    }
    const nextIds = new Set<string>();
    const RBAC_KEYS = [
      "role",
      "managementLevel",
      "managedDepartments",
      "managedRooms",
      "permissionOverrides",
    ];

    for (const rawNext of safeItems) {
      const nextStaff = rawNext as unknown as StaffProfile;
      if (!nextStaff?.userId) continue;
      nextIds.add(nextStaff.userId);
      const prevStaff = prevById.get(nextStaff.userId);

      if (!prevStaff) {
        const escErr = getPrivilegeEscalationError(undefined, rawNext);
        if (escErr) return { allowed: false, status: 403, error: escErr };
        if (!canManageStaffTarget(actorAccess, "create", nextStaff, rooms)) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền thêm nhân viên "${nextStaff.fullName || nextStaff.userId}" vào bộ phận/phòng này.`,
          };
        }
        continue;
      }

      if (stableStringify(prevStaff) === stableStringify(nextStaff)) continue;

      const prevRaw = prevStaff as unknown as Record<string, unknown>;
      const rbacChanged = RBAC_KEYS.some(
        (k) => stableStringify(prevRaw[k]) !== stableStringify(rawNext[k])
      );

      if (rbacChanged) {
        if (!canManageStaffTarget(actorAccess, "rbac", prevStaff, rooms)) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền thay đổi vai trò hoặc phân quyền của "${prevStaff.fullName}".`,
          };
        }
        const escErr = getPrivilegeEscalationError(prevRaw, rawNext);
        if (escErr) return { allowed: false, status: 403, error: escErr };
      }

      const onlyCertAndRbacChanged =
        stableStringify(stripObjectKeys(prevRaw, [...RBAC_KEYS, "certificates"])) ===
        stableStringify(stripObjectKeys(rawNext, [...RBAC_KEYS, "certificates"]));
      const certsChanged =
        stableStringify(prevRaw.certificates) !== stableStringify(rawNext.certificates);

      if (certsChanged && !canManageStaffTarget(actorAccess, "cert", prevStaff, rooms)) {
        return {
          allowed: false,
          status: 403,
          error: `Bạn không có quyền cập nhật chứng chỉ của nhân viên "${prevStaff.fullName}" (ngoài phạm vi).`,
        };
      }

      if (!onlyCertAndRbacChanged) {
        const canEditPrev = canManageStaffTarget(actorAccess, "edit", prevStaff, rooms);
        const canEditNext =
          actorAccess.isDepartmentWide ||
          canManageStaffTarget(actorAccess, "edit", nextStaff, rooms);
        if (!canEditPrev || !canEditNext) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền chỉnh sửa hồ sơ nhân viên "${prevStaff.fullName}" ngoài phạm vi phụ trách.`,
          };
        }
      }
    }

    for (const prevStaff of prevById.values()) {
      if (!nextIds.has(prevStaff.userId)) {
        if (!canManageStaffTarget(actorAccess, "delete", prevStaff, rooms)) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền xóa hồ sơ nhân viên "${prevStaff.fullName}".`,
          };
        }
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "users") {
    const prevById = new Map<string, User>();
    for (const u of users) {
      if (u?.id) prevById.set(u.id, u);
    }
    const nextIds = new Set<string>();
    const canConfigureRBAC = canManageStaffTarget(actorAccess, "rbac", null, rooms);
    const SELF_SAFE_KEYS = ["password", "hasPassword", "avatar", "resetRequested", "resetRequestNote"];
    const USER_RBAC_KEYS = [
      "role",
      "managementLevel",
      "managedDepartments",
      "managedRooms",
      "permissionOverrides",
    ];

    for (const rawNext of safeItems) {
      const nextUser = rawNext as unknown as User;
      if (!nextUser?.id) continue;
      nextIds.add(nextUser.id);
      const prevUser = prevById.get(nextUser.id);
      const incomingPlainPass = typeof rawNext.password === "string" ? rawNext.password.trim() : "";

      if (!prevUser) {
        if (!actorAccess.isSystemAdmin) {
          const escErr = getPrivilegeEscalationError(undefined, rawNext);
          if (escErr) return { allowed: false, status: 403, error: escErr };
        }
        if (!canConfigureRBAC && !canManageStaffTarget(actorAccess, "create", nextUser, rooms)) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền tạo tài khoản người dùng "${nextUser.name || nextUser.id}".`,
          };
        }
        continue;
      }

      const prevClean = stripObjectKeys(prevUser as unknown as Record<string, unknown>, ["password", "hasPassword"]);
      const nextClean = stripObjectKeys(rawNext, ["password", "hasPassword"]);
      if (stableStringify(prevClean) === stableStringify(nextClean) && !incomingPlainPass) continue;

      const prevRaw = prevUser as unknown as Record<string, unknown>;

      // Allow own safe profile updates (passwords should use /api/auth/change-password)
      if (prevUser.id === sessionUserId) {
        const onlySelfSafeChanged =
          stableStringify(stripObjectKeys(prevRaw, SELF_SAFE_KEYS)) ===
          stableStringify(stripObjectKeys(rawNext, SELF_SAFE_KEYS));
        if (onlySelfSafeChanged && !incomingPlainPass) continue;
      }

      if ((isAdminIdentity(prevUser) || isAdminIdentity(nextUser)) && !actorAccess.isSystemAdmin) {
        return {
          allowed: false,
          status: 403,
          error: "Chỉ Admin hệ thống mới có quyền chỉnh sửa hoặc gán vai trò tài khoản Admin.",
        };
      }

      const rbacOrCredsChanged =
        Boolean(incomingPlainPass) ||
        USER_RBAC_KEYS.some((k) => stableStringify(prevRaw[k]) !== stableStringify(rawNext[k]));
      if (rbacOrCredsChanged) {
        if (!canConfigureRBAC) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền thay đổi phân quyền hoặc mật khẩu tài khoản "${prevUser.name}".`,
          };
        }
        if (!actorAccess.isSystemAdmin) {
          const escErr = getPrivilegeEscalationError(prevRaw, rawNext);
          if (escErr) return { allowed: false, status: 403, error: escErr };
        }
      }

      const otherUserFieldsChanged =
        stableStringify(stripObjectKeys(prevRaw, [...USER_RBAC_KEYS, "password", "hasPassword"])) !==
        stableStringify(stripObjectKeys(rawNext, [...USER_RBAC_KEYS, "password", "hasPassword"]));

      if (otherUserFieldsChanged) {
        const canEditTarget =
          canConfigureRBAC ||
          (canManageStaffTarget(actorAccess, "edit", prevUser, rooms) &&
            (actorAccess.isDepartmentWide ||
              canManageStaffTarget(actorAccess, "edit", nextUser, rooms)));
        if (!canEditTarget) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền chỉnh sửa thông tin tài khoản "${prevUser.name}" ngoài phạm vi phụ trách.`,
          };
        }
      }
    }

    for (const prevUser of prevById.values()) {
      if (!nextIds.has(prevUser.id)) {
        if (
          prevUser.id === sessionUserId ||
          isAdminIdentity(prevUser) ||
          !canConfigureRBAC
        ) {
          return {
            allowed: false,
            status: 403,
            error: `Bạn không có quyền xóa tài khoản người dùng "${prevUser.name}".`,
          };
        }
      }
    }

    return { allowed: true };
  }

  const isManagerOrHigher =
    actorAccess.isDepartmentWide ||
    actorAccess.tier !== "staff" ||
    Boolean(actorAccess.permissions.canConfigureRBAC);
  const actorNameNorm = String(actorAccess.userName || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  const isSelfIdOrName = (record: Record<string, unknown>, idKeys: string[], nameKeys: string[] = []): boolean => {
    for (const k of idKeys) {
      const val = typeof record[k] === "string" ? String(record[k]).trim() : "";
      if (val && val === sessionUserId) return true;
    }
    if (actorNameNorm) {
      for (const k of nameKeys) {
        const val = typeof record[k] === "string"
          ? String(record[k]).normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim()
          : "";
        if (val && val === actorNameNorm) return true;
      }
    }
    return false;
  };
  const buildIdMap = (items: Record<string, unknown>[], bucket: string) => {
    const map = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== "object") continue;
      map.set(extractEntityRecordId(bucket, item, i), item);
    }
    return map;
  };

  if (
    bucketKey === "announcements" ||
    bucketKey === "equipment_duration_defaults" ||
    bucketKey === "training_courses" ||
    bucketKey === "documents"
  ) {
    if (stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    if (!isManagerOrHigher) {
      return {
        allowed: false,
        status: 403,
        error: `Chỉ Quản trị viên hoặc cấp Quản lý mới có quyền thêm, sửa hoặc xóa dữ liệu trong phân hệ "${bucketKey}".`,
      };
    }
    return { allowed: true };
  }

  if (bucketKey === "meetings" || bucketKey === "meeting_items" || bucketKey === "channels") {
    if (isManagerOrHigher || stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    const prevById = buildIdMap(prevItems, bucketKey);
    const nextById = buildIdMap(safeItems, bucketKey);
    const ownerIdKeys = ["creatorId", "createdBy", "createdById", "ownerId", "assigneeId", "authorId", "userId"];
    const ownerNameKeys = ["creatorName", "creator", "ownerName", "assignee", "authorName"];

    for (const [id, nextRec] of nextById.entries()) {
      const prevRec = prevById.get(id);
      if (prevRec && stableStringify(prevRec) === stableStringify(nextRec)) continue;
      if (!prevRec) {
        if (!isSelfIdOrName(nextRec, ownerIdKeys, ownerNameKeys)) {
          const hasAnyOwner = ownerIdKeys.some((k) => Boolean(nextRec[k]));
          if (hasAnyOwner) {
            return {
              allowed: false,
              status: 403,
              error: `Bạn không có quyền tạo dữ liệu thay mặt nhân sự khác trong "${bucketKey}".`,
            };
          }
        }
        continue;
      }
      if (!isSelfIdOrName(prevRec, ownerIdKeys, ownerNameKeys)) {
        return {
          allowed: false,
          status: 403,
          error: `Bạn không có quyền chỉnh sửa mục của nhân sự khác trong "${bucketKey}".`,
        };
      }
    }
    for (const [id, prevRec] of prevById.entries()) {
      if (!nextById.has(id) && !isSelfIdOrName(prevRec, ownerIdKeys, ownerNameKeys)) {
        return {
          allowed: false,
          status: 403,
          error: `Bạn không có quyền xóa mục của nhân sự khác trong "${bucketKey}".`,
        };
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "messages") {
    if (isManagerOrHigher || stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    const prevById = buildIdMap(prevItems, bucketKey);
    const nextById = buildIdMap(safeItems, bucketKey);
    const REACTION_READ_KEYS = ["reactions", "readBy", "seenBy", "updatedAt"];

    for (const [id, nextMsg] of nextById.entries()) {
      const prevMsg = prevById.get(id);
      if (prevMsg && stableStringify(prevMsg) === stableStringify(nextMsg)) continue;
      if (!prevMsg) {
        const senderId = typeof nextMsg.senderId === "string" ? nextMsg.senderId.trim() : "";
        if (senderId && senderId !== sessionUserId) {
          return {
            allowed: false,
            status: 403,
            error: "Bạn không thể gửi tin nhắn mạo danh tài khoản khác.",
          };
        }
        continue;
      }
      const isOwnMsg = isSelfIdOrName(prevMsg, ["senderId", "userId"], ["senderName"]);
      if (isOwnMsg) continue;
      const onlyReactionsChanged =
        stableStringify(stripObjectKeys(prevMsg, REACTION_READ_KEYS)) ===
        stableStringify(stripObjectKeys(nextMsg, REACTION_READ_KEYS));
      if (!onlyReactionsChanged) {
        return {
          allowed: false,
          status: 403,
          error: "Bạn không có quyền chỉnh sửa nội dung tin nhắn của người khác.",
        };
      }
    }
    for (const [id, prevMsg] of prevById.entries()) {
      if (!nextById.has(id) && !isSelfIdOrName(prevMsg, ["senderId", "userId"], ["senderName"])) {
        return {
          allowed: false,
          status: 403,
          error: "Bạn không có quyền xóa tin nhắn của người khác.",
        };
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "notifications") {
    if (isManagerOrHigher || stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    const prevById = buildIdMap(prevItems, bucketKey);
    const nextById = buildIdMap(safeItems, bucketKey);
    const READ_KEYS = ["isRead", "read", "readBy", "readAt", "updatedAt"];

    for (const [id, nextNote] of nextById.entries()) {
      const prevNote = prevById.get(id);
      if (!prevNote || stableStringify(prevNote) === stableStringify(nextNote)) continue;
      const isOwn = isSelfIdOrName(prevNote, ["userId", "targetUserId", "recipientId"], []);
      if (isOwn) continue;
      const onlyReadStateChanged =
        stableStringify(stripObjectKeys(prevNote, READ_KEYS)) ===
        stableStringify(stripObjectKeys(nextNote, READ_KEYS));
      if (!onlyReadStateChanged) {
        return {
          allowed: false,
          status: 403,
          error: "Bạn không có quyền sửa nội dung thông báo của người khác.",
        };
      }
    }
    for (const [id, prevNote] of prevById.entries()) {
      if (!nextById.has(id)) {
        const isOwn = isSelfIdOrName(prevNote, ["userId", "targetUserId", "recipientId"], []);
        if (!isOwn) {
          return {
            allowed: false,
            status: 403,
            error: "Bạn không có quyền xóa thông báo của hệ thống hoặc người khác.",
          };
        }
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "tasks" || bucketKey === "work_task_rows") {
    if (isManagerOrHigher || stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    const prevById = buildIdMap(prevItems, bucketKey);
    const nextById = buildIdMap(safeItems, bucketKey);
    const ownerIdKeys = ["assigneeId", "creatorId", "createdById", "ownerId", "userId"];
    const ownerNameKeys = ["assignee", "creator", "creatorName", "staffName"];

    for (const [id, nextTask] of nextById.entries()) {
      const prevTask = prevById.get(id);
      if (!prevTask || stableStringify(prevTask) === stableStringify(nextTask)) continue;
      if (!isSelfIdOrName(prevTask, ownerIdKeys, ownerNameKeys)) {
        return {
          allowed: false,
          status: 403,
          error: "Bạn chỉ có quyền cập nhật công việc được giao cho mình hoặc do mình tạo.",
        };
      }
    }
    for (const [id, prevTask] of prevById.entries()) {
      if (!nextById.has(id) && !isSelfIdOrName(prevTask, ["creatorId", "createdById", "ownerId", "userId"], ["creator", "creatorName"])) {
        return {
          allowed: false,
          status: 403,
          error: "Chỉ Quản trị viên, Quản lý hoặc người tạo mới có quyền xóa công việc này.",
        };
      }
    }
    return { allowed: true };
  }

  if (bucketKey === "shifts") {
    if (isManagerOrHigher || stableStringify(prevItems) === stableStringify(safeItems)) {
      return { allowed: true };
    }
    const prevById = buildIdMap(prevItems, bucketKey);
    const nextById = buildIdMap(safeItems, bucketKey);
    const SWAP_SAFE_KEYS = ["swapRequest", "swapStatus", "swapWithUserId", "swapNote", "note", "updatedAt"];
    const shiftOwnerIds = ["userId", "staffId", "employeeId", "assignedUserId"];
    const shiftOwnerNames = ["staffName", "employeeName", "userName"];

    for (const [id, nextShift] of nextById.entries()) {
      const prevShift = prevById.get(id);
      if (prevShift && stableStringify(prevShift) === stableStringify(nextShift)) continue;
      if (!prevShift) {
        if (!isSelfIdOrName(nextShift, shiftOwnerIds, shiftOwnerNames)) {
          return {
            allowed: false,
            status: 403,
            error: "Chỉ Quản trị viên hoặc Quản lý mới có quyền phân công lịch trực cho nhân sự khác.",
          };
        }
        continue;
      }
      if (isSelfIdOrName(prevShift, shiftOwnerIds, shiftOwnerNames)) continue;
      const onlySwapChanged =
        stableStringify(stripObjectKeys(prevShift, SWAP_SAFE_KEYS)) ===
        stableStringify(stripObjectKeys(nextShift, SWAP_SAFE_KEYS));
      if (!onlySwapChanged) {
        return {
          allowed: false,
          status: 403,
          error: "Bạn không có quyền chỉnh sửa lịch trực của nhân sự khác.",
        };
      }
    }
    for (const [id, prevShift] of prevById.entries()) {
      if (!nextById.has(id) && !isSelfIdOrName(prevShift, shiftOwnerIds, shiftOwnerNames)) {
        return {
          allowed: false,
          status: 403,
          error: "Chỉ Quản trị viên hoặc Quản lý mới có quyền xóa lịch trực của nhân sự khác.",
        };
      }
    }
    return { allowed: true };
  }

  return { allowed: true };
}

async function enforceServerBucketRbac(
  pool: Pool,
  session: PgSessionPayload,
  bucketKey: string,
  safeItems: Record<string, unknown>[]
): Promise<{ allowed: true } | { allowed: false; status: number; error: string }> {
  if (!RBAC_GUARDED_BUCKETS.has(bucketKey)) {
    return { allowed: true };
  }

  const { rowMap, users, staffProfiles, departments, rooms, matchedDbUser, actorAccess } =
    await resolveServerRbacContext(pool, session, bucketKey);

  return evaluateBucketRbacPolicy({
    sessionUserId: session.userId,
    actorAccess,
    matchedDbUser,
    bucketKey,
    safeItems,
    prevItems: rowMap.get(bucketKey) || [],
    usersExistInDb: rowMap.has("users") && users.length > 0,
    users,
    staffProfiles,
    departments,
    rooms,
  });
}

export function evaluateMutationCsrfCheck(input: {
  method?: string;
  authorization?: string;
  xRequestedWith?: string;
  origin?: string;
  referer?: string;
  host?: string;
}): boolean {
  const method = String(input.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return true;
  }
  const authHeader = String(input.authorization || "").trim();
  if (authHeader.startsWith("Bearer ") && authHeader.slice(7).trim().length > 10) {
    return true;
  }
  if (String(input.xRequestedWith || "").trim() === "CLSWorkHub") {
    return true;
  }

  const expectedHost = String(input.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (!expectedHost) return false;

  const origin = String(input.origin || "").trim();
  if (origin) {
    if (origin.toLowerCase() === "null") return false;
    try {
      return new URL(origin).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const referer = String(input.referer || "").trim();
  if (referer) {
    try {
      return new URL(referer).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  return false;
}

function verifyMutationOriginOrHeader(req: Request): boolean {
  const rawXrw = req.headers["x-requested-with"];
  const xrw = Array.isArray(rawXrw) ? rawXrw[0] : rawXrw;
  const rawHost = req.headers["x-forwarded-host"] || req.get("host") || "";
  const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  return evaluateMutationCsrfCheck({
    method: req.method,
    authorization: req.headers.authorization,
    xRequestedWith: xrw,
    origin: String(req.headers.origin || ""),
    referer: String(req.headers.referer || ""),
    host: String(host || ""),
  });
}

async function verifySessionAgainstDb(
  pool: Pool,
  session: PgSessionPayload,
  rawToken: string
): Promise<{ valid: true; session: PgSessionPayload } | { valid: false; reason: string }> {
  const [{ users, existsInDb }, staffProfiles, revocationState] = await Promise.all([
    getStoredUsers(pool),
    getStoredStaffProfiles(pool),
    loadSessionRevocationState(pool),
  ]);
  return evaluateSessionValidity({
    token: rawToken,
    session,
    state: revocationState,
    users,
    usersExistInDb: existsInDb,
    staffProfiles,
  });
}

async function resolveSession(req: Request): Promise<{
  pool: Pool | null;
  session: PgSessionPayload | null;
  revocationState?: SessionRevocationState;
}> {
  const pool = getPool();
  if (!pool) return { pool: null, session: null };

  const token = extractTokenFromRequest(req);
  if (!token) return { pool, session: null };

  const secret = await getSessionSecret(pool);
  const parsedSession = verifySessionToken(token, secret);
  if (!parsedSession) return { pool, session: null };

  try {
    const check = await verifySessionAgainstDb(pool, parsedSession, token);
    if (check.valid === false) {
      return { pool, session: null };
    }
    return { pool, session: check.session };
  } catch {
    return { pool, session: null };
  }
}

async function requirePgAuthWithOptions(
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
  options: { allowLocked?: boolean } = {}
) {
  try {
    const pool = getPool();
    if (!pool) {
      return res.status(503).json({
        success: false,
        error: "EXTERNAL_DATABASE_URL chưa được cấu hình trên server.",
      });
    }
    if (!verifyMutationOriginOrHeader(req)) {
      return res.status(403).json({
        success: false,
        error: "Yêu cầu không hợp lệ (Origin CSRF check).",
      });
    }
    const token = extractTokenFromRequest(req);
    if (!token) {
      return res.status(401).json({
        success: false,
        error: "Chưa đăng nhập phiên làm việc PostgreSQL.",
      });
    }
    const secret = await getSessionSecret(pool);
    const parsedSession = verifySessionToken(token, secret);
    if (!parsedSession) {
      clearSessionCookie(req, res);
      return res.status(401).json({
        success: false,
        error: "Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.",
      });
    }

    const dbCheck = await verifySessionAgainstDb(pool, parsedSession, token);
    if (dbCheck.valid === false) {
      clearSessionCookie(req, res);
      return res.status(401).json({
        success: false,
        error: dbCheck.reason,
      });
    }

    const sid = resolveSessionSid(dbCheck.session, token);
    if (!options.allowLocked) {
      const lockState = await loadSessionLockState(pool);
      const activeLock = getActiveSessionLock(lockState, sid, Date.now());
      if (activeLock) {
        return res.status(423).json({
          success: false,
          locked: true,
          sessionId: sid,
          lockedAtMs: activeLock.lockedAtMs,
          lockoutUntilMs: activeLock.lockoutUntilMs || 0,
          error: "Phiên làm việc đang ở trạng thái khóa màn hình. Vui lòng nhập mật khẩu để mở khóa.",
        });
      }
    }

    req.pgSession = { ...dbCheck.session, sid };
    next();
  } catch (err: any) {
    console.error("[PostgresSync] Auth error:", err);
    res.status(500).json({
      success: false,
      error: sanitizePublicServerError(err, "Lỗi xác thực phiên PostgreSQL."),
    });
  }
}

async function requirePgAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  return requirePgAuthWithOptions(req, res, next, { allowLocked: false });
}

export async function requireAppAuth(req: Request, res: Response, next: NextFunction) {
  const pool = getPool();
  const policy = evaluateNonPgAccessPolicy(process.env.NODE_ENV, Boolean(pool));
  if (policy === "fail_closed") {
    return res.status(503).json({
      success: false,
      error: "Hệ thống yêu cầu cấu hình PostgreSQL (EXTERNAL_DATABASE_URL) trong môi trường vận hành.",
    });
  }
  if (policy === "dev_preview") {
    const method = (req.method || "GET").toUpperCase();
    const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    if (isMutating && String(req.headers["x-requested-with"] || "").trim() !== "CLSWorkHub") {
      return res.status(403).json({
        success: false,
        error: "Thiếu header xác thực yêu cầu nội bộ (X-Requested-With).",
      });
    }
    return next();
  }
  return requirePgAuth(req as AuthedRequest, res, next);
}

export function canUpdateGlobalContextPolicy(
  actorAccess: Pick<ReturnType<typeof resolveEffectiveUserAccess>, "userId" | "isSystemAdmin" | "isDepartmentWide">,
  matchedDbUser?: Pick<StaffLoginRecord, "status"> | null
): boolean {
  if (!actorAccess.userId) return false;
  if (matchedDbUser && String(matchedDbUser.status || "").trim().toLowerCase() === "inactive") {
    return false;
  }
  return Boolean(actorAccess.isSystemAdmin || actorAccess.isDepartmentWide);
}

export async function canSessionUpdateGlobalContext(req: Request): Promise<boolean> {
  const pool = getPool();
  const policy = evaluateNonPgAccessPolicy(process.env.NODE_ENV, Boolean(pool));
  if (policy === "fail_closed") return false;
  if (policy === "dev_preview") return true;
  if (!pool) return false;
  const session = (req as AuthedRequest).pgSession;
  if (!session) return false;
  try {
    const { actorAccess, matchedDbUser } = await resolveServerRbacContext(pool, session);
    return canUpdateGlobalContextPolicy(actorAccess, matchedDbUser);
  } catch {
    return false;
  }
}

export function evaluateReportArchiveWritePolicy(
  actorAccess: Pick<ReturnType<typeof resolveEffectiveUserAccess>, "userId" | "isSystemAdmin" | "isDepartmentWide" | "tier">,
  matchedDbUser?: Pick<StaffLoginRecord, "status"> | null
): { allowed: true } | { allowed: false; status: number; error: string } {
  if (!actorAccess.userId) {
    return {
      allowed: false,
      status: 403,
      error: "Tài khoản không tồn tại trong hệ thống hoặc không có quyền cập nhật báo cáo.",
    };
  }
  if (matchedDbUser && String(matchedDbUser.status || "").trim().toLowerCase() === "inactive") {
    return {
      allowed: false,
      status: 403,
      error: "Tài khoản đã ngừng hoạt động, không thể cập nhật số liệu báo cáo.",
    };
  }
  if (actorAccess.isSystemAdmin || actorAccess.isDepartmentWide || actorAccess.tier !== "staff") {
    return { allowed: true };
  }
  return {
    allowed: false,
    status: 403,
    error: "Chỉ Quản trị viên hoặc Quản lý khoa/bộ phận/phòng mới có quyền chỉnh sửa hoặc ghi đè số liệu báo cáo.",
  };
}

function sanitizeReportCellValue(val: unknown): number | "LT" {
  if (val === "LT") return "LT";
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.min(1_000_000, Math.round(num));
}

function normalizeArchiveTextKey(raw: unknown): string {
  return String(raw ?? "")
    .normalize("NFC")
    .replace(/[\u00A0\u200B-\u200D\uFEFF]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function hasArchiveCellValue(cell: unknown): boolean {
  if (!cell || typeof cell !== "object" || Array.isArray(cell)) return false;
  const c = cell as Record<string, unknown>;
  const bhStr = String(c.bh ?? "").trim().toUpperCase();
  const ndStr = String(c.nd ?? "").trim().toUpperCase();
  if (bhStr === "LT" || ndStr === "LT") return true;
  return Number(c.bh || 0) > 0 || Number(c.nd || 0) > 0;
}

/**
 * Deduplicates report archive JSON records by (category, name) and exact normalized service name.
 * Never sums duplicate rows: prefers manual locks, then newer lastSyncedAt, then non-empty cells.
 */
function deduplicateReportArchiveRecords(rawItems: unknown): Record<string, unknown>[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];

  const byFullKey = new Map<string, Record<string, unknown>>();
  const byNameKey = new Map<string, Record<string, unknown>>();
  const ordered: Record<string, unknown>[] = [];

  const countRecorded = (it: Record<string, unknown>): number => {
    const daily = it.dailyData;
    if (!daily || typeof daily !== "object" || Array.isArray(daily)) return 0;
    return Object.values(daily as Record<string, unknown>).filter(hasArchiveCellValue).length;
  };

  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const rawName = String(item.name || "").trim();
    if (!rawName) continue;
    const rawCat = String(item.category || "Khác").trim() || "Khác";
    const fullKey = `${normalizeArchiveTextKey(rawCat)}___${normalizeArchiveTextKey(rawName)}`;
    const nameKey = normalizeArchiveTextKey(rawName);
    const existing = byFullKey.get(fullKey) || byNameKey.get(nameKey);

    const incomingDaily =
      item.dailyData && typeof item.dailyData === "object" && !Array.isArray(item.dailyData)
        ? (item.dailyData as Record<string, Record<string, unknown>>)
        : {};
    const incomingManual =
      item.manualDays && typeof item.manualDays === "object" && !Array.isArray(item.manualDays)
        ? (item.manualDays as Record<string, unknown>)
        : {};

    if (!existing) {
      const cloned: Record<string, unknown> = {
        ...item,
        category: rawCat,
        name: rawName,
        dailyData: { ...incomingDaily },
      };
      if (Object.keys(incomingManual).length > 0) {
        cloned.manualDays = { ...incomingManual };
      }
      byFullKey.set(fullKey, cloned);
      byNameKey.set(nameKey, cloned);
      ordered.push(cloned);
      continue;
    }

    const existingTs = typeof existing.lastSyncedAt === "string" ? Date.parse(existing.lastSyncedAt) || 0 : 0;
    const incomingTs = typeof item.lastSyncedAt === "string" ? Date.parse(item.lastSyncedAt) || 0 : 0;
    const preferIncoming =
      incomingTs !== existingTs
        ? incomingTs > existingTs
        : countRecorded(item) > countRecorded(existing);

    const existingCatIsGeneric = normalizeArchiveTextKey(existing.category) === "khác" || !existing.category;
    const incomingCatIsGeneric = normalizeArchiveTextKey(rawCat) === "khác";
    if (existingCatIsGeneric && !incomingCatIsGeneric) {
      existing.category = rawCat;
      byFullKey.set(`${normalizeArchiveTextKey(rawCat)}___${nameKey}`, existing);
    }

    const existingId = String(existing.id || "");
    const incomingId = String(item.id || "");
    if (!existingId.startsWith("svc__") && incomingId.startsWith("svc__")) {
      existing.id = incomingId;
    }

    const mergedDaily: Record<string, Record<string, unknown>> = {
      ...((existing.dailyData && typeof existing.dailyData === "object" && !Array.isArray(existing.dailyData)
        ? existing.dailyData
        : {}) as Record<string, Record<string, unknown>>),
    };
    const mergedManual: Record<string, unknown> = {
      ...((existing.manualDays && typeof existing.manualDays === "object" && !Array.isArray(existing.manualDays)
        ? existing.manualDays
        : {}) as Record<string, unknown>),
    };

    for (const [dKey, val] of Object.entries(incomingDaily)) {
      const dayNum = Number(dKey);
      if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) continue;
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const curVal = mergedDaily[String(dayNum)];
      const curHas = hasArchiveCellValue(curVal);
      const nextHas = hasArchiveCellValue(val);
      const curManual = Boolean(mergedManual[String(dayNum)]);
      const nextManual = Boolean(incomingManual[String(dayNum)]);

      if (nextManual && !curManual) {
        mergedDaily[String(dayNum)] = { ...val };
        mergedManual[String(dayNum)] = incomingManual[String(dayNum)];
      } else if (curManual === nextManual) {
        if (preferIncoming ? nextHas || !curHas : nextHas && !curHas) {
          mergedDaily[String(dayNum)] = { ...val };
        }
      }
    }

    for (const [dKey, mVal] of Object.entries(incomingManual)) {
      if (mVal && !mergedManual[dKey]) {
        mergedManual[dKey] = mVal;
      }
    }

    existing.dailyData = mergedDaily;
    if (Object.keys(mergedManual).length > 0) {
      existing.manualDays = mergedManual;
    } else {
      delete existing.manualDays;
    }
    if (incomingTs > existingTs && typeof item.lastSyncedAt === "string") {
      existing.lastSyncedAt = item.lastSyncedAt;
    }
    byFullKey.set(fullKey, existing);
  }

  return ordered;
}

function sanitizeReportArchiveItems(rawItems: unknown): Record<string, unknown>[] {
  if (!Array.isArray(rawItems)) return [];
  const cleaned = rawItems
    .slice(0, 500)
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    .map((item, idx) => {
      const id = String(item.id || `SRV-${idx + 1}`).trim().slice(0, 120);
      const category = String(item.category || "Khác").trim().slice(0, 120);
      const name = String(item.name || id).trim().slice(0, 200);
      const cleanDaily: Record<string, { bh: number | "LT"; nd: number | "LT" }> = {};
      if (item.dailyData && typeof item.dailyData === "object" && !Array.isArray(item.dailyData)) {
        for (const [k, v] of Object.entries(item.dailyData as Record<string, unknown>)) {
          const dayNum = Number(k);
          if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) continue;
          if (!v || typeof v !== "object" || Array.isArray(v)) continue;
          const cellObj = v as Record<string, unknown>;
          cleanDaily[String(dayNum)] = {
            bh: sanitizeReportCellValue(cellObj.bh),
            nd: sanitizeReportCellValue(cellObj.nd),
          };
        }
      }
      const cleanManual: Record<string, { updatedAt: string; updatedBy: string }> = {};
      if (item.manualDays && typeof item.manualDays === "object" && !Array.isArray(item.manualDays)) {
        for (const [k, v] of Object.entries(item.manualDays as Record<string, unknown>)) {
          const dayNum = Number(k);
          if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) continue;
          if (!v || typeof v !== "object" || Array.isArray(v)) continue;
          const m = v as Record<string, unknown>;
          cleanManual[String(dayNum)] = {
            updatedAt: String(m.updatedAt || "").trim().slice(0, 48),
            updatedBy: String(m.updatedBy || "").trim().slice(0, 120),
          };
        }
      }
      const out: Record<string, unknown> = {
        id,
        category,
        name,
        dailyData: cleanDaily,
      };
      if (Object.keys(cleanManual).length > 0) {
        out.manualDays = cleanManual;
      }
      if (typeof item.lastSyncedAt === "string" && item.lastSyncedAt.trim()) {
        out.lastSyncedAt = item.lastSyncedAt.trim().slice(0, 48);
      }
      return out;
    });
  return deduplicateReportArchiveRecords(cleaned);
}

export async function isSessionSystemAdmin(req: Request): Promise<boolean> {
  const pool = getPool();
  const policy = evaluateNonPgAccessPolicy(process.env.NODE_ENV, Boolean(pool));
  if (policy === "fail_closed") return false;
  if (policy === "dev_preview") return true;
  if (!pool) return false;
  const session = (req as AuthedRequest).pgSession;
  if (!session) return false;
  try {
    const { actorAccess, matchedDbUser } = await resolveServerRbacContext(pool, session);
    if (matchedDbUser?.status === "Inactive") return false;
    return Boolean(actorAccess.isSystemAdmin);
  } catch {
    return false;
  }
}

export async function requireAdminAuth(req: Request, res: Response, next: NextFunction) {
  const pool = getPool();
  const policy = evaluateNonPgAccessPolicy(process.env.NODE_ENV, Boolean(pool));
  if (policy === "fail_closed") {
    return res.status(503).json({
      success: false,
      error: "Hệ thống yêu cầu cấu hình PostgreSQL (EXTERNAL_DATABASE_URL) trong môi trường vận hành.",
    });
  }
  if (policy === "dev_preview") {
    if (String(req.headers["x-requested-with"] || "").trim() !== "CLSWorkHub") {
      return res.status(403).json({
        success: false,
        error: "Thiếu header xác thực yêu cầu nội bộ (X-Requested-With).",
      });
    }
    return next();
  }
  if (!pool) return;
  return requirePgAuth(req as AuthedRequest, res, async () => {
    try {
      const session = (req as AuthedRequest).pgSession!;
      const { actorAccess, matchedDbUser } = await resolveServerRbacContext(pool, session);
      if (matchedDbUser?.status === "Inactive" || !actorAccess.isSystemAdmin) {
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hệ thống (Admin) mới có quyền thực hiện thao tác này.",
        });
      }
      next();
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Lỗi kiểm tra phân quyền Admin."),
      });
    }
  });
}

const APPEND_MERGE_BUCKETS = new Set<string>(["audit_logs", "sync_history"]);

function mergeAppendBucketItems(
  bucketKey: string,
  existingItems: Record<string, unknown>[],
  incomingItems: Record<string, unknown>[]
): Record<string, unknown>[] {
  const cap = bucketKey === "audit_logs" ? 250 : 500;
  const seenIds = new Set<string>();
  const merged: Record<string, unknown>[] = [];
  for (const item of incomingItems) {
    const id = typeof item?.id === "string" ? item.id : "";
    if (id) seenIds.add(id);
    merged.push(item);
  }
  for (const oldItem of existingItems) {
    const id = typeof oldItem?.id === "string" ? oldItem.id : "";
    if (id && seenIds.has(id)) continue;
    if (id) seenIds.add(id);
    merged.push(oldItem);
  }
  return merged.slice(0, cap);
}

function reconcileSensitiveBucketOnSave(
  bucketKey: string,
  safeItems: Record<string, unknown>[],
  existingItems: Record<string, unknown>[],
  actorIsAdmin: boolean
): Record<string, unknown>[] {
  if (bucketKey === "users") {
    const prevPassMap = new Map<string, string>();
    for (const prev of existingItems) {
      if (prev && typeof prev.id === "string" && typeof prev.password === "string" && prev.password) {
        prevPassMap.set(prev.id, prev.password);
      }
    }
    return safeItems.map((item) => {
      const copy = { ...item };
      delete copy.hasPassword;
      const uid = typeof copy.id === "string" ? copy.id : "";
      const incomingPass = typeof copy.password === "string" ? copy.password : "";
      if (incomingPass.trim()) {
        copy.password = isHashedPassword(incomingPass)
          ? incomingPass
          : hashPasswordScrypt(incomingPass);
      } else {
        const prevPass = uid ? prevPassMap.get(uid) : undefined;
        if (prevPass) {
          copy.password = isHashedPassword(prevPass)
            ? prevPass
            : hashPasswordScrypt(prevPass);
        } else {
          const randomSecret = crypto.randomBytes(24).toString("base64url");
          copy.password = hashPasswordScrypt(randomSecret);
        }
      }
      return copy;
    });
  }

  if (bucketKey === "settings") {
    const prevFirst =
      existingItems[0] && typeof existingItems[0] === "object" ? existingItems[0] : {};
    const prevToken =
      typeof prevFirst.telegramBotToken === "string" ? prevFirst.telegramBotToken.trim() : "";

    return safeItems.slice(0, 1).map((item) => {
      const copy = { ...item };
      delete copy.hasTelegramBotToken;
      delete copy.telegramBotTokenHint;
      const incomingToken =
        typeof copy.telegramBotToken === "string" ? copy.telegramBotToken.trim() : "";
      if (actorIsAdmin && incomingToken.length > 10) {
        copy.telegramBotToken = incomingToken;
      } else {
        copy.telegramBotToken = prevToken;
      }
      return copy;
    });
  }

  return safeItems;
}

export async function saveTelegramConfigToDb(params: {
  botToken?: string;
  clearToken?: boolean;
  defaultChatId?: string;
  qaEnabled?: boolean;
  actorId: string;
  actorName: string;
}): Promise<{
  effectiveToken: string;
  defaultChatId: string;
  enabled: boolean;
  updatedAtMs: number;
}> {
  const pool = getPool();
  const cleanChatId = String(params.defaultChatId || "").trim();
  const nextQaEnabled = params.qaEnabled !== false;

  if (!pool) {
    const effectiveToken = params.clearToken ? "" : String(params.botToken || "").trim();
    return {
      effectiveToken,
      defaultChatId: cleanChatId,
      enabled: nextQaEnabled && effectiveToken.length > 10,
      updatedAtMs: Date.now(),
    };
  }

  await ensureSchema(pool);
  const client = await pool.connect();
  let effectiveToken = "";
  const nowMs = Date.now();
  try {
    await client.query("BEGIN");
    const existingRes = await client.query<{ items: unknown }>(
      `SELECT items FROM app_buckets WHERE bucket_key = 'settings' FOR UPDATE`
    );
    const existingObj =
      Array.isArray(existingRes.rows[0]?.items) &&
      existingRes.rows[0].items[0] &&
      typeof existingRes.rows[0].items[0] === "object"
        ? { ...(existingRes.rows[0].items[0] as Record<string, unknown>) }
        : {};

    const prevToken =
      typeof existingObj.telegramBotToken === "string" ? existingObj.telegramBotToken.trim() : "";
    if (params.clearToken) {
      effectiveToken = "";
    } else if (typeof params.botToken === "string" && params.botToken.trim().length > 10) {
      effectiveToken = params.botToken.trim();
    } else {
      effectiveToken = prevToken;
    }

    const nextSettings: Record<string, unknown> = {
      ...existingObj,
      telegramBotToken: effectiveToken,
      defaultTelegramChatId:
        params.defaultChatId !== undefined
          ? cleanChatId
          : String(existingObj.defaultTelegramChatId || "").trim(),
      telegramQaEnabled: nextQaEnabled,
    };
    delete nextSettings.hasTelegramBotToken;
    delete nextSettings.telegramBotTokenHint;

    await client.query(
      `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
       VALUES ('settings', $1::jsonb, 1, $2, $3, $4, NOW())
       ON CONFLICT (bucket_key)
       DO UPDATE SET
         items = EXCLUDED.items,
         item_count = EXCLUDED.item_count,
         updated_by_id = EXCLUDED.updated_by_id,
         updated_by_name = EXCLUDED.updated_by_name,
         updated_at_ms = EXCLUDED.updated_at_ms,
         updated_at = NOW()`,
      [JSON.stringify([nextSettings]), params.actorId, params.actorName, nowMs]
    );
    await syncNormalizedRowsFromBucketInTx(
      client,
      "settings",
      [nextSettings],
      params.actorId,
      params.actorName,
      nowMs,
      true
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  broadcastPostgresChange(pool, {
    type: "bucket",
    key: "settings",
    updatedAtMs: nowMs,
    actorId: params.actorId,
  });

  return {
    effectiveToken,
    defaultChatId: cleanChatId,
    enabled: nextQaEnabled && effectiveToken.length > 10,
    updatedAtMs: nowMs,
  };
}

const MAX_UPLOAD_FILE_BYTES = 15 * 1024 * 1024;
const ALLOWED_UPLOAD_SCOPES = new Set<string>([
  "general",
  "chat",
  "documents",
  "equipment",
  "certificates",
  "reports",
  "avatar",
]);
const BLOCKED_UPLOAD_EXTENSIONS = new Set<string>([
  "html",
  "htm",
  "xhtml",
  "svg",
  "svgz",
  "js",
  "mjs",
  "cjs",
  "ts",
  "jsx",
  "tsx",
  "php",
  "phtml",
  "jsp",
  "asp",
  "aspx",
  "exe",
  "dll",
  "bat",
  "cmd",
  "ps1",
  "vbs",
  "vbe",
  "sh",
  "bash",
  "msi",
  "scr",
  "jar",
  "hta",
  "swf",
  "xml",
  "xsl",
  "xslt",
]);
const BLOCKED_UPLOAD_MIMES = new Set<string>([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/x-msdownload",
  "application/x-msdos-program",
  "application/x-sh",
  "application/x-csh",
  "application/xml",
  "text/xml",
  "application/x-shockwave-flash",
]);
const SAFE_INLINE_PREVIEW_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
]);

export function validatePreferenceValue(
  prefKey: string,
  rawValue: unknown
): { valid: true; value: unknown } | { valid: false; error: string } {
  if (prefKey === "theme_mode") {
    if (rawValue === "light" || rawValue === "dark" || rawValue === "system") {
      return { valid: true, value: rawValue };
    }
    return { valid: false, error: "Giá trị giao diện (theme_mode) không hợp lệ." };
  }

  if (prefKey === "font_scale") {
    if (
      rawValue === "small" ||
      rawValue === "normal" ||
      rawValue === "large" ||
      rawValue === "xlarge"
    ) {
      return { valid: true, value: rawValue };
    }
    return { valid: false, error: "Giá trị cỡ chữ (font_scale) không hợp lệ." };
  }

  if (prefKey === "auto_lock_idle") {
    if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
      return { valid: false, error: "Cấu hình tự động khóa màn hình không hợp lệ." };
    }
    const obj = rawValue as Record<string, unknown>;
    if (typeof obj.enabled !== "boolean") {
      return { valid: false, error: "Trạng thái bật/tắt tự động khóa phải hợp lệ." };
    }
    const minutes = Number(obj.minutes);
    if (minutes !== 5 && minutes !== 10) {
      return { valid: false, error: "Thời gian tự động khóa chỉ hỗ trợ 5 phút hoặc 10 phút." };
    }
    return { valid: true, value: { enabled: obj.enabled, minutes } };
  }

  if (prefKey === "known_report_years") {
    if (!Array.isArray(rawValue)) {
      return { valid: false, error: "Danh sách năm báo cáo không hợp lệ." };
    }
    const years = Array.from(
      new Set(
        rawValue
          .map((y) => Number(y))
          .filter((y) => Number.isInteger(y) && y >= 1900 && y <= 2100)
      )
    )
      .sort((a, b) => a - b)
      .slice(0, 30);
    return { valid: true, value: years };
  }

  if (
    prefKey === "quick_access_pins" ||
    prefKey === "pinned_clinical_services" ||
    prefKey === "recent_searches"
  ) {
    if (!Array.isArray(rawValue)) {
      return { valid: false, error: `Giá trị tùy chọn "${prefKey}" phải là một danh sách.` };
    }
    const cap = prefKey === "pinned_clinical_services" ? 80 : prefKey === "quick_access_pins" ? 40 : 30;
    const cleaned = rawValue
      .slice(0, cap)
      .map((item) => (typeof item === "string" ? item.trim().slice(0, 120) : ""))
      .filter(Boolean);
    return { valid: true, value: cleaned };
  }

  return { valid: false, error: "Preference key không hợp lệ." };
}

export function validateUploadFileInput(input: {
  filename?: unknown;
  mimeType?: unknown;
  scope?: unknown;
  dataBase64?: unknown;
}):
  | { valid: true; filename: string; mimeType: string; scope: string; content: Buffer }
  | { valid: false; status: number; error: string } {
  const rawName = String(input.filename || "attachment.bin").trim();
  const baseName = rawName.split(/[\\/]/).pop() || "attachment.bin";
  const filename =
    baseName
      .replace(/[\r\n\0"<>|:*?]+/g, "_")
      .trim()
      .slice(0, 180) || "attachment.bin";

  const extMatch = filename.toLowerCase().match(/\.([a-z0-9]{1,12})$/);
  const ext = extMatch ? extMatch[1] : "";
  const cleanMime =
    String(input.mimeType || "application/octet-stream")
      .split(";")[0]
      .trim()
      .toLowerCase()
      .slice(0, 120) || "application/octet-stream";

  if (
    (ext && BLOCKED_UPLOAD_EXTENSIONS.has(ext)) ||
    BLOCKED_UPLOAD_MIMES.has(cleanMime) ||
    cleanMime.includes("html") ||
    cleanMime.includes("svg") ||
    cleanMime.includes("javascript") ||
    cleanMime.includes("xml")
  ) {
    return {
      valid: false,
      status: 400,
      error: "Định dạng tệp chứa mã thực thi hoặc script không được phép tải lên hệ thống.",
    };
  }

  const rawScope = String(input.scope || "general").trim().toLowerCase().slice(0, 40);
  const scope = ALLOWED_UPLOAD_SCOPES.has(rawScope) ? rawScope : "general";

  const rawBase64 = typeof input.dataBase64 === "string" ? input.dataBase64.trim() : "";
  if (!rawBase64) {
    return { valid: false, status: 400, error: "Thiếu dữ liệu tệp tải lên." };
  }
  const commaIdx = rawBase64.indexOf(",");
  const cleanB64 = (
    rawBase64.startsWith("data:") && commaIdx >= 0 ? rawBase64.slice(commaIdx + 1) : rawBase64
  ).replace(/\s+/g, "");

  if (!cleanB64 || cleanB64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
    return { valid: false, status: 400, error: "Dữ liệu mã hóa tệp (base64) không hợp lệ." };
  }

  const content = Buffer.from(cleanB64, "base64");
  if (content.length === 0) {
    return { valid: false, status: 400, error: "Tệp trống hoặc mã hóa không hợp lệ." };
  }
  if (content.length > MAX_UPLOAD_FILE_BYTES) {
    return {
      valid: false,
      status: 413,
      error: "Kích thước tệp vượt quá giới hạn 15MB cho lưu trữ trực tiếp trên máy chủ.",
    };
  }

  return {
    valid: true,
    filename,
    mimeType: cleanMime,
    scope,
    content,
  };
}

const RESTRICTED_FILE_SCOPES = new Set<string>([
  "certificates",
  "private",
  "hr",
  "leave",
  "attendance",
  "admin",
  "backup",
]);

export function evaluateFileBlobAccessPolicy(params: {
  scope?: string | null;
  uploaderId?: string | null;
  actorUserId?: string | null;
  actorStatus?: string | null;
  actorIsSystemAdmin?: boolean;
  actorIsDepartmentWide?: boolean;
}): { allowed: true } | { allowed: false; status: number; error: string } {
  if (String(params.actorStatus || "").trim().toLowerCase() === "inactive") {
    return {
      allowed: false,
      status: 403,
      error: "Tài khoản đã ngừng hoạt động, không thể truy cập tệp.",
    };
  }
  const cleanScope = String(params.scope || "general").trim().toLowerCase();
  if (!RESTRICTED_FILE_SCOPES.has(cleanScope)) {
    return { allowed: true };
  }
  if (params.actorIsSystemAdmin || params.actorIsDepartmentWide) {
    return { allowed: true };
  }
  const actorId = String(params.actorUserId || "").trim();
  const ownerId = String(params.uploaderId || "").trim();
  if (actorId && ownerId && actorId === ownerId) {
    return { allowed: true };
  }
  return {
    allowed: false,
    status: 403,
    error: "Bạn không có quyền truy cập tệp thuộc phạm vi nhạy cảm này.",
  };
}

export function resolveFileDownloadHeaders(params: {
  filename: string;
  mimeType: string;
  forceDownload?: boolean;
}): Record<string, string> {
  const cleanName = (params.filename || "attachment.bin").replace(/[\r\n\0/\\]+/g, "_").slice(0, 180);
  const asciiFallback = cleanName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_") || "download";
  const lowerMime = String(params.mimeType || "application/octet-stream")
    .split(";")[0]
    .trim()
    .toLowerCase();

  const isUnsafeActiveType =
    lowerMime.includes("html") ||
    lowerMime.includes("svg") ||
    lowerMime.includes("xml") ||
    lowerMime.includes("javascript") ||
    /\.(html?|xhtml|svgz?|m?js|cjs|xml|xslt?|php|sh|bat|cmd|ps1|exe|dll)$/i.test(cleanName);

  const canInlinePreview =
    !params.forceDownload && !isUnsafeActiveType && SAFE_INLINE_PREVIEW_MIMES.has(lowerMime);

  const safeContentType = isUnsafeActiveType
    ? "application/octet-stream"
    : lowerMime || "application/octet-stream";
  const dispositionType = canInlinePreview ? "inline" : "attachment";
  const encodedName = encodeURIComponent(cleanName);

  return {
    "Content-Type": safeContentType,
    "Content-Disposition": `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "private, max-age=86400",
  };
}

export function registerPostgresSyncRoutes(app: Express): void {
  const bootPrimary = summarizeDbEndpoint(getExternalDatabaseUrl());
  const bootFallback = summarizeDbEndpoint(getFallbackDatabaseUrl());
  console.log(
    `[PostgresSync] Dual-DB config: primary=${bootPrimary.configured ? bootPrimary.provider : "none"}, fallback=${bootFallback.configured ? bootFallback.provider : "none"}`
  );

  // 1. Database configuration & health status (safe metadata only)
  app.get("/api/db/status", async (req, res) => {
    const primaryConnStr = getExternalDatabaseUrl();
    const fallbackConnStr = getFallbackDatabaseUrl();
    if (!primaryConnStr && !fallbackConnStr) {
      return res.json({
        configured: false,
        driver: "none",
        connected: false,
        schemaReady: false,
        bucketCount: 0,
        reportArchiveCount: 0,
        authenticated: false,
        activeDbRole: "none",
        activeDbProvider: "none",
        usingFallbackDb: false,
        fallbackConfigured: false,
        serverTimeMs: Date.now(),
      });
    }

    if (isActiveDbQuotaBlocked()) {
      const quotaState = getPostgresQuotaCircuitState();
      const missingFallbackHint = !fallbackConnStr
        ? " (Máy chủ hiện chưa nhận được biến SUPABASE_DATABASE_URL để chuyển sang dự phòng.)"
        : "";
      return res.json({
        configured: true,
        driver: "postgres",
        connected: false,
        schemaReady: false,
        quotaExceeded: true,
        retryAfterMs: quotaState.retryAfterMs,
        bucketCount: 0,
        reportArchiveCount: 0,
        authenticated: false,
        activeDbRole,
        activeDbProvider: summarizeDbEndpoint(primaryConnStr).provider,
        usingFallbackDb: false,
        fallbackConfigured: Boolean(fallbackConnStr),
        pendingSyncToPrimary: pendingFallbackSyncToPrimary,
        serverTimeMs: Date.now(),
        error: `${POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI}${missingFallbackHint}`,
      });
    }

    const inspectPool = async (pool: Pool) => {
      await ensureSchema(pool);
      const [bucketCountRes, archiveCountRes] = await Promise.all([
        pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM app_buckets`),
        pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM app_report_archives`),
      ]);
      if (activeDbRole === "primary") {
        clearPostgresQuotaCircuit();
      }
      const { session } = await resolveSession(req);
      let activeLock: SessionLockEntry | null = null;
      let sessionSid: string | null = null;
      if (session) {
        const rawToken = extractTokenFromRequest(req);
        sessionSid = resolveSessionSid(session, rawToken);
        const lockState = await loadSessionLockState(pool).catch(() => ({ locks: {} }));
        activeLock = getActiveSessionLock(lockState, sessionSid, Date.now());
      }
      const activeConn = activeDbRole === "fallback" ? fallbackConnStr : primaryConnStr;
      return {
        configured: true,
        driver: "postgres",
        connected: true,
        schemaReady: true,
        bucketCount: parseInt(bucketCountRes.rows[0]?.cnt || "0", 10),
        reportArchiveCount: parseInt(archiveCountRes.rows[0]?.cnt || "0", 10),
        authenticated: Boolean(session),
        locked: Boolean(activeLock),
        lockedAtMs: activeLock?.lockedAtMs || null,
        lockoutUntilMs: activeLock?.lockoutUntilMs || 0,
        sessionId: sessionSid,
        sessionUser: session
          ? { id: session.userId, name: session.name, role: session.role }
          : null,
        activeDbRole,
        activeDbProvider: summarizeDbEndpoint(activeConn).provider,
        usingFallbackDb: activeDbRole === "fallback",
        neonQuotaExceeded: isPostgresQuotaCircuitOpen(),
        fallbackConfigured: Boolean(fallbackConnStr),
        pendingSyncToPrimary: pendingFallbackSyncToPrimary,
        serverTimeMs: Date.now(),
      };
    };

    try {
      const pool = getPool();
      if (!pool) {
        return res.json({
          configured: false,
          driver: "none",
          connected: false,
          schemaReady: false,
          bucketCount: 0,
          reportArchiveCount: 0,
          authenticated: false,
          serverTimeMs: Date.now(),
        });
      }
      const payload = await inspectPool(pool);
      return res.json(payload);
    } catch (err: any) {
      const quota = recordPrimaryOrFallbackQuota(err);
      if (quota.failedOver) {
        const fb = getPool();
        if (fb) {
          try {
            const payload = await inspectPool(fb);
            return res.json(payload);
          } catch (fbErr: any) {
            const fbProvider = summarizeDbEndpoint(fallbackConnStr).provider;
            const fbDiag = classifySafePgConnectionError(fbErr, fbProvider, fallbackConnStr);
            console.error("[PostgresSync] Fallback status check failed:", fbErr?.code || "", fbErr?.message || fbErr);
            return res.json({
              configured: true,
              driver: "postgres",
              connected: false,
              schemaReady: false,
              bucketCount: 0,
              reportArchiveCount: 0,
              authenticated: false,
              activeDbRole: "fallback",
              activeDbProvider: fbProvider,
              usingFallbackDb: true,
              neonQuotaExceeded: true,
              fallbackConfigured: Boolean(fallbackConnStr),
              pendingSyncToPrimary: pendingFallbackSyncToPrimary,
              serverTimeMs: Date.now(),
              error: `Neon đã hết hạn mức và dự phòng ${fbProvider} chưa kết nối được: ${fbDiag}`,
            });
          }
        }
      }
      if (quota.tripped) {
        if (quota.shouldLog) {
          console.warn(
            "[PostgresSync] PostgreSQL quota exceeded:",
            err?.message || err
          );
        }
        return res.json({
          configured: true,
          driver: "postgres",
          connected: false,
          schemaReady: false,
          quotaExceeded: true,
          retryAfterMs: quota.retryAfterMs,
          bucketCount: 0,
          reportArchiveCount: 0,
          authenticated: false,
          activeDbRole,
          activeDbProvider: summarizeDbEndpoint(
            activeDbRole === "fallback" ? fallbackConnStr : primaryConnStr
          ).provider,
          usingFallbackDb: activeDbRole === "fallback",
          fallbackConfigured: Boolean(fallbackConnStr),
          pendingSyncToPrimary: pendingFallbackSyncToPrimary,
          serverTimeMs: Date.now(),
          error: quota.message,
        });
      }
      const activeConn = activeDbRole === "fallback" ? fallbackConnStr : primaryConnStr;
      const activeProvider = summarizeDbEndpoint(activeConn).provider;
      const diagnosticMsg = classifySafePgConnectionError(err, activeProvider, activeConn);
      console.error("[PostgresSync] Status check failed:", err?.code || "", err?.message || err);
      return res.json({
        configured: true,
        driver: "postgres",
        connected: false,
        schemaReady: false,
        bucketCount: 0,
        reportArchiveCount: 0,
        authenticated: false,
        activeDbRole,
        activeDbProvider: activeProvider,
        usingFallbackDb: activeDbRole === "fallback",
        neonQuotaExceeded: isPostgresQuotaCircuitOpen(),
        fallbackConfigured: Boolean(fallbackConnStr),
        serverTimeMs: Date.now(),
        error: diagnosticMsg,
      });
    }
  });

  // 2. Non-sensitive public staff picker directory for LoginScreen (NO passwords/emails/phones/tokens)
  app.get("/api/auth/staff-directory", async (req, res) => {
    const pool = getPool();
    if (!pool) {
      return res.json({
        configured: false,
        hasCloudUsers: false,
        authenticated: false,
        staff: [],
      });
    }

    if (isActiveDbQuotaBlocked()) {
      const quotaState = getPostgresQuotaCircuitState();
      return res.status(503).json({
        configured: true,
        hasCloudUsers: false,
        requiresInitialSetup: false,
        authenticated: false,
        quotaExceeded: true,
        retryAfterMs: quotaState.retryAfterMs,
        staff: [],
        error: POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI,
      });
    }

    try {
      const [{ users, existsInDb }, staffProfiles] = await Promise.all([
        getStoredUsers(pool),
        getStoredStaffProfiles(pool),
      ]);
      const { session } = await resolveSession(req);

      const activeUsers = existsInDb
        ? filterActiveLoginUsers(
            users.map((u) => ({
              ...u,
              status: typeof u.status === "string" ? u.status : undefined,
            })),
            staffProfiles
          )
        : [FALLBACK_ADMIN_RECORD];

      const safeStaff = activeUsers.map((u) => ({
        id: u.id,
        name: u.name,
        role: u.role,
        department: u.department || "Khoa Cận Lâm Sàng",
        title: u.title || u.role,
        avatar: u.avatar || "",
        linkedStaffUserId: (u as any).linkedStaffUserId || undefined,
      }));

      const hasEnvBootstrapPassword = (process.env.INITIAL_ADMIN_PASSWORD || "").trim().length >= 6;
      return res.json({
        configured: true,
        hasCloudUsers: existsInDb,
        requiresInitialSetup: !existsInDb && !hasEnvBootstrapPassword,
        authenticated: Boolean(session),
        sessionUser: session
          ? { id: session.userId, name: session.name, role: session.role }
          : null,
        staff: safeStaff,
      });
    } catch (err: any) {
      const quota = recordPrimaryOrFallbackQuota(err);
      if (quota.tripped) {
        return res.status(503).json({
          configured: true,
          hasCloudUsers: false,
          requiresInitialSetup: false,
          authenticated: false,
          quotaExceeded: true,
          retryAfterMs: quota.retryAfterMs,
          staff: [],
          error: quota.failedOver
            ? "Đã tự động chuyển sang cơ sở dữ liệu dự phòng (Supabase). Vui lòng thử lại sau giây lát."
            : quota.message,
        });
      }
      return res.status(500).json({
        configured: true,
        hasCloudUsers: false,
        requiresInitialSetup: false,
        authenticated: false,
        staff: [],
        error: sanitizePublicServerError(err, "Không thể đọc danh sách cán bộ từ PostgreSQL."),
      });
    }
  });

  // 2B. One-Time Initial Admin Password Setup (ONLY allowed when PostgreSQL users bucket is empty)
  app.post("/api/auth/setup-initial-admin", async (req, res) => {
    const pool = getPool();
    if (!pool) {
      return res.status(503).json({
        success: false,
        error: "EXTERNAL_DATABASE_URL chưa được cấu hình trên server.",
      });
    }

    const rateKey = getAuthRateKey(req, "initial_setup");
    if (checkAuthRateLimited(rateKey)) {
      return res.status(429).json({
        success: false,
        error: "Quá nhiều lần thử thiết lập mật khẩu ban đầu. Vui lòng thử lại sau ít phút.",
      });
    }

    const cleanPass = String(req.body?.password || "");
    if (cleanPass.length < 6 || cleanPass.length > 128) {
      recordAuthFailure(rateKey);
      return res.status(400).json({
        success: false,
        error: "Mật khẩu Quản trị viên ban đầu phải từ 6 đến 128 ký tự.",
      });
    }

    const client = await pool.connect();
    try {
      await ensureSchema(pool);
      await client.query("BEGIN");
      const existingRes = await client.query<{ items: unknown }>(
        `SELECT items FROM app_buckets WHERE bucket_key = 'users' FOR UPDATE`
      );
      const existingUsers = Array.isArray(existingRes.rows[0]?.items)
        ? existingRes.rows[0].items
        : [];
      if (existingUsers.length > 0) {
        recordAuthFailure(rateKey);
        await client.query("ROLLBACK");
        return res.status(409).json({
          success: false,
          error: "Hệ thống đã có tài khoản Quản trị viên. Vui lòng đăng nhập bằng mật khẩu hiện tại.",
        });
      }

      const initialAdmin: Record<string, unknown> = {
        ...FALLBACK_ADMIN_RECORD,
        status: "Active",
        managementLevel: "admin",
        password: hashPasswordScrypt(cleanPass),
      };
      const nowMs = Date.now();
      await client.query(
        `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
         VALUES ('users', $1::jsonb, 1, $2, $3, $4, NOW())
         ON CONFLICT (bucket_key)
         DO UPDATE SET
           items = EXCLUDED.items,
           item_count = EXCLUDED.item_count,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name,
           updated_at_ms = EXCLUDED.updated_at_ms,
           updated_at = NOW()`,
        [JSON.stringify([initialAdmin]), FALLBACK_ADMIN_RECORD.id, FALLBACK_ADMIN_RECORD.name, nowMs]
      );
      await syncNormalizedRowsFromBucketInTx(
        client,
        "users",
        [initialAdmin],
        FALLBACK_ADMIN_RECORD.id,
        FALLBACK_ADMIN_RECORD.name,
        nowMs,
        true
      );
      await client.query("COMMIT");
      serverReadCache.invalidateBucket("users", nowMs);
      clearAuthFailures(rateKey);

      const [secret, revocationState] = await Promise.all([
        getSessionSecret(pool),
        loadSessionRevocationState(pool),
      ]);
      const minUserIat = revocationState.userMinIatMs[FALLBACK_ADMIN_RECORD.id] || 0;
      const issuedAtMs = Math.max(Date.now(), minUserIat);
      const sessionId = crypto.randomUUID();
      const token = signSessionToken(
        {
          userId: FALLBACK_ADMIN_RECORD.id,
          role: FALLBACK_ADMIN_RECORD.role,
          name: FALLBACK_ADMIN_RECORD.name,
          iat: issuedAtMs,
          exp: Date.now() + SESSION_TTL_MS,
          jti: crypto.randomUUID(),
          sid: sessionId,
        },
        secret
      );
      setSessionCookie(req, res, token);

      return res.json({
        success: true,
        token,
        sessionId,
        locked: false,
        user: {
          id: FALLBACK_ADMIN_RECORD.id,
          name: FALLBACK_ADMIN_RECORD.name,
          role: FALLBACK_ADMIN_RECORD.role,
          department: FALLBACK_ADMIN_RECORD.department,
          title: FALLBACK_ADMIN_RECORD.title,
          avatar: FALLBACK_ADMIN_RECORD.avatar,
        },
      });
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể khởi tạo mật khẩu Quản trị viên ban đầu."),
      });
    } finally {
      client.release();
    }
  });

  // 3. App Login (verifies Hospital OS userId/email + password against PostgreSQL users bucket)
  app.post("/api/auth/login", async (req, res) => {
    const pool = getPool();
    if (!pool) {
      return res.status(503).json({
        success: false,
        error: "EXTERNAL_DATABASE_URL chưa được cấu hình trên server.",
      });
    }

    try {
      const { userId, email, password } = req.body || {};
      const cleanPass = String(password || "");
      const identifier =
        typeof userId === "string" && userId.trim()
          ? userId.trim()
          : typeof email === "string" && email.trim()
            ? email.trim()
            : "unknown";
      const rateKey = getAuthRateKey(req, identifier);
      if (checkAuthRateLimited(rateKey)) {
        return res.status(429).json({
          success: false,
          error: "Quá nhiều lần nhập sai mật khẩu. Vui lòng thử lại sau 1–2 phút.",
        });
      }
      if (!cleanPass) {
        return res.status(400).json({ success: false, error: "Vui lòng nhập mật khẩu." });
      }

      const [{ users, existsInDb }, staffProfiles] = await Promise.all([
        getStoredUsers(pool),
        getStoredStaffProfiles(pool),
      ]);
      const candidatePool = existsInDb ? users : [FALLBACK_ADMIN_RECORD];

      let matched: StaffLoginRecord | undefined;
      if (typeof userId === "string" && userId.trim()) {
        matched = candidatePool.find((u) => u.id === userId.trim());
      } else if (typeof email === "string" && email.trim()) {
        const lower = email.trim().toLowerCase();
        matched = candidatePool.find((u) => (u.email || "").toLowerCase() === lower);
      }

      if (!matched) {
        recordAuthFailure(rateKey);
        return res.status(401).json({
          success: false,
          error: "Không tìm thấy tài khoản cán bộ trong cơ sở dữ liệu.",
        });
      }

      if (
        isUserAccountBlockedOrResigned(
          {
            id: matched.id,
            name: matched.name,
            role: matched.role as User["role"],
            status: typeof matched.status === "string" ? matched.status : undefined,
          },
          staffProfiles
        )
      ) {
        return res.status(403).json({
          success: false,
          error: "Tài khoản nhân viên đã nghỉ việc hoặc ngừng hoạt động. Vui lòng liên hệ Quản trị viên.",
        });
      }

      if (existsInDb) {
        const credCheck = verifyStoredCredentialStrict(matched.password, cleanPass);
        if (!credCheck.valid) {
          recordAuthFailure(rateKey);
          return res.status(401).json({
            success: false,
            error:
              credCheck.reason === "MISSING_PASSWORD"
                ? "Tài khoản chưa được thiết lập mật khẩu. Vui lòng liên hệ Quản trị viên để cấp mật khẩu mới."
                : "Mật khẩu không chính xác.",
          });
        }
      } else {
        const bootstrapCheck = verifyBootstrapAdminCredential(
          cleanPass,
          process.env.INITIAL_ADMIN_PASSWORD
        );
        if (!bootstrapCheck.valid) {
          recordAuthFailure(rateKey);
          return res.status(401).json({
            success: false,
            error:
              bootstrapCheck.reason === "BOOTSTRAP_PASSWORD_NOT_SET"
                ? "Hệ thống chưa thiết lập mật khẩu Quản trị viên ban đầu. Vui lòng thiết lập mật khẩu Admin lần đầu."
                : "Mật khẩu không chính xác.",
          });
        }
      }

      clearAuthFailures(rateKey);

      // Persist hashed scrypt password in DB (initial bootstrap or legacy plaintext upgrade)
      if (!existsInDb || !isHashedPassword(matched.password)) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const curRes = await client.query<{ items: unknown }>(
            `SELECT items FROM app_buckets WHERE bucket_key = 'users' FOR UPDATE`
          );
          if (Array.isArray(curRes.rows[0]?.items) && curRes.rows[0].items.length > 0) {
            const nextUsers = curRes.rows[0].items.map((item: any) =>
              item && item.id === matched!.id
                ? { ...item, password: hashPasswordScrypt(cleanPass) }
                : item
            );
            await client.query(
              `UPDATE app_buckets SET items = $1::jsonb WHERE bucket_key = 'users'`,
              [JSON.stringify(nextUsers)]
            );
            await syncNormalizedRowsFromBucketInTx(
              client,
              "users",
              nextUsers as Record<string, unknown>[],
              matched!.id,
              matched!.name || "User",
              Date.now(),
              false
            );
          } else if (!existsInDb) {
            const seededAdmin: Record<string, unknown> = {
              ...FALLBACK_ADMIN_RECORD,
              status: "Active",
              managementLevel: "admin",
              password: hashPasswordScrypt(cleanPass),
            };
            const seedNow = Date.now();
            await client.query(
              `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
               VALUES ('users', $1::jsonb, 1, $2, $3, $4, NOW())
               ON CONFLICT (bucket_key) DO NOTHING`,
              [JSON.stringify([seededAdmin]), matched!.id, matched!.name || "Admin", seedNow]
            );
            await syncNormalizedRowsFromBucketInTx(
              client,
              "users",
              [seededAdmin],
              matched!.id,
              matched!.name || "Admin",
              seedNow,
              false
            );
          }
          await client.query("COMMIT");
          serverReadCache.invalidateBucket("users", Date.now());
        } catch {
          await client.query("ROLLBACK").catch(() => {});
        } finally {
          client.release();
        }
      }

      const [secret, revocationState] = await Promise.all([
        getSessionSecret(pool),
        loadSessionRevocationState(pool),
      ]);
      const nowMs = Date.now();
      const minUserIat = revocationState.userMinIatMs[matched.id] || 0;
      const issuedAtMs = Math.max(nowMs, minUserIat);
      const sessionId = crypto.randomUUID();
      const sessionPayload: PgSessionPayload = {
        userId: matched.id,
        role: matched.role || "Staff",
        name: matched.name || "Cán bộ CLS",
        iat: issuedAtMs,
        exp: nowMs + SESSION_TTL_MS,
        jti: crypto.randomUUID(),
        sid: sessionId,
      };
      const token = signSessionToken(sessionPayload, secret);
      setSessionCookie(req, res, token);

      return res.json({
        success: true,
        token,
        sessionId,
        locked: false,
        dbBootstrapped: existsInDb,
        user: {
          id: matched.id,
          name: matched.name,
          role: matched.role,
          department: matched.department,
          title: matched.title,
          avatar: matched.avatar,
          linkedStaffUserId: (matched as any).linkedStaffUserId || undefined,
        },
      });
    } catch (err: any) {
      const quota = recordPrimaryOrFallbackQuota(err);
      if (quota.tripped) {
        if (quota.shouldLog) {
          console.warn("[PostgresSync] Login hit PostgreSQL quota limit:", err?.message || err);
        }
        return res.status(503).json({
          success: false,
          quotaExceeded: true,
          retryAfterMs: quota.retryAfterMs,
          error: quota.failedOver
            ? "Nguồn Neon vừa chạm giới hạn — hệ thống đã tự chuyển sang Supabase. Vui lòng bấm Đăng nhập lại."
            : quota.message,
        });
      }
      console.error("[PostgresSync] Login error:", err);
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Lỗi đăng nhập với PostgreSQL."),
      });
    }
  });

  // 3B. Self Password Change (authenticated, verifies oldPassword server-side via scrypt)
  app.post("/api/auth/change-password", requirePgAuth, async (req: AuthedRequest, res) => {
    const pool = getPool()!;
    const session = req.pgSession!;
    const { oldPassword, newPassword } = req.body || {};
    const cleanOld = String(oldPassword || "");
    const cleanNew = String(newPassword || "");

    const rateKey = getAuthRateKey(req, `cp_${session.userId}`);
    if (checkAuthRateLimited(rateKey)) {
      return res.status(429).json({
        success: false,
        error: "Quá nhiều lần nhập sai mật khẩu hiện tại. Vui lòng thử lại sau ít phút.",
      });
    }

    if (!cleanOld || cleanNew.length < 6 || cleanNew.length > 128) {
      return res.status(400).json({
        success: false,
        error: "Mật khẩu mới phải từ 6 đến 128 ký tự.",
      });
    }

    const client = await pool.connect();
    try {
      await ensureSchema(pool);
      await client.query("BEGIN");
      const usersRes = await client.query<{ items: unknown }>(
        `SELECT items FROM app_buckets WHERE bucket_key = 'users' FOR UPDATE`
      );
      const list: StaffLoginRecord[] = Array.isArray(usersRes.rows[0]?.items)
        ? (usersRes.rows[0].items as StaffLoginRecord[])
        : [];
      const idx = list.findIndex((u) => u && u.id === session.userId);
      if (idx < 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          success: false,
          error: "Không tìm thấy tài khoản trong cơ sở dữ liệu.",
        });
      }

      const target = list[idx];
      const credCheck = verifyStoredCredentialStrict(target.password, cleanOld);

      if (!credCheck.valid) {
        recordAuthFailure(rateKey);
        await client.query("ROLLBACK");
        return res.status(401).json({
          success: false,
          error:
            credCheck.reason === "MISSING_PASSWORD"
              ? "Tài khoản chưa có mật khẩu hiện tại hợp lệ. Vui lòng liên hệ Quản trị viên để đặt lại mật khẩu."
              : "Mật khẩu hiện tại không đúng.",
        });
      }

      clearAuthFailures(rateKey);
      const nextUsers = [...list];
      nextUsers[idx] = {
        ...target,
        password: hashPasswordScrypt(cleanNew),
        resetRequested: false,
        resetRequestNote: undefined,
      };
      const nowMs = Date.now();
      await client.query(
        `UPDATE app_buckets
         SET items = $1::jsonb, item_count = $2, updated_by_id = $3, updated_by_name = $4, updated_at_ms = $5, updated_at = NOW()
         WHERE bucket_key = 'users'`,
        [JSON.stringify(nextUsers), nextUsers.length, session.userId, session.name, nowMs]
      );
      await syncNormalizedRowsFromBucketInTx(
        client,
        "users",
        nextUsers as Record<string, unknown>[],
        session.userId,
        session.name,
        nowMs,
        false
      );
      await client.query("COMMIT");

      const cutoffMs = await revokeUserSessionsInDb(pool, [session.userId]);
      const secret = await getSessionSecret(pool);
      const nextSid = session.sid || crypto.randomUUID();
      const rotatedToken = signSessionToken(
        {
          userId: session.userId,
          role: session.role,
          name: session.name,
          iat: cutoffMs,
          exp: Date.now() + SESSION_TTL_MS,
          jti: crypto.randomUUID(),
          sid: nextSid,
        },
        secret
      );
      setSessionCookie(req, res, rotatedToken);

      broadcastPostgresChange(pool, {
        type: "bucket",
        key: "users",
        updatedAtMs: nowMs,
        actorId: session.userId,
      });

      return res.json({
        success: true,
        message: "Đổi mật khẩu thành công!",
        token: rotatedToken,
        updatedAtMs: nowMs,
      });
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[PostgresSync] change-password error:", err);
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Lỗi cập nhật mật khẩu."),
      });
    } finally {
      client.release();
    }
  });

  // 3C. Admin / RBAC Manager Reset Password (authenticated + RBAC checked)
  app.post("/api/auth/reset-password", requirePgAuth, async (req: AuthedRequest, res) => {
    const pool = getPool()!;
    const session = req.pgSession!;
    const { userId, newPassword } = req.body || {};
    const targetId = String(userId || "").trim();
    const cleanNew = String(newPassword || "");

    if (!targetId || cleanNew.length < 6 || cleanNew.length > 128) {
      return res.status(400).json({
        success: false,
        error: "Thiếu mã tài khoản hoặc mật khẩu mới không hợp lệ (tối thiểu 6 ký tự).",
      });
    }

    const { actorAccess, rooms, matchedDbUser } = await resolveServerRbacContext(pool, session);
    if (matchedDbUser?.status === "Inactive") {
      return res.status(403).json({ success: false, error: "Tài khoản đã ngừng hoạt động." });
    }
    const canConfigureRBAC =
      actorAccess.isSystemAdmin || canManageStaffTarget(actorAccess, "rbac", null, rooms);
    if (!canConfigureRBAC) {
      return res.status(403).json({
        success: false,
        error: "Bạn không có quyền cấp lại mật khẩu tài khoản.",
      });
    }

    const client = await pool.connect();
    try {
      await ensureSchema(pool);
      await client.query("BEGIN");
      const usersRes = await client.query<{ items: unknown }>(
        `SELECT items FROM app_buckets WHERE bucket_key = 'users' FOR UPDATE`
      );
      const list: StaffLoginRecord[] = Array.isArray(usersRes.rows[0]?.items)
        ? (usersRes.rows[0].items as StaffLoginRecord[])
        : [];
      const idx = list.findIndex((u) => u && u.id === targetId);
      if (idx < 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          success: false,
          error: "Không tìm thấy tài khoản người dùng.",
        });
      }

      const target = list[idx];
      if (isAdminIdentity(target as unknown as User) && !actorAccess.isSystemAdmin) {
        await client.query("ROLLBACK");
        return res.status(403).json({
          success: false,
          error: "Chỉ Quản trị viên hệ thống (Admin) mới có quyền đổi mật khẩu tài khoản Admin.",
        });
      }

      const nextUsers = [...list];
      nextUsers[idx] = {
        ...target,
        password: hashPasswordScrypt(cleanNew),
        resetRequested: false,
        resetRequestNote: undefined,
      };
      const nowMs = Date.now();
      await client.query(
        `UPDATE app_buckets
         SET items = $1::jsonb, item_count = $2, updated_by_id = $3, updated_by_name = $4, updated_at_ms = $5, updated_at = NOW()
         WHERE bucket_key = 'users'`,
        [JSON.stringify(nextUsers), nextUsers.length, session.userId, session.name, nowMs]
      );
      await syncNormalizedRowsFromBucketInTx(
        client,
        "users",
        nextUsers as Record<string, unknown>[],
        session.userId,
        session.name,
        nowMs,
        false
      );
      await client.query("COMMIT");

      await revokeUserSessionsInDb(pool, [targetId]);
      closeActiveStreamsForUser(targetId);

      broadcastPostgresChange(pool, {
        type: "bucket",
        key: "users",
        updatedAtMs: nowMs,
        actorId: session.userId,
      });

      return res.json({
        success: true,
        message: `Đã đặt lại mật khẩu thành công cho tài khoản ${target.name}`,
        updatedAtMs: nowMs,
      });
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[PostgresSync] reset-password error:", err);
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Lỗi đặt lại mật khẩu."),
      });
    } finally {
      client.release();
    }
  });

  // 3D. Password Reset Request (persists reset flag without disclosing user existence)
  app.post("/api/auth/request-reset", async (req, res) => {
    const pool = getPool();
    if (!pool) {
      return res.status(503).json({
        success: false,
        error: "EXTERNAL_DATABASE_URL chưa được cấu hình.",
      });
    }
    const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
    const note = String(req.body?.note || "Yêu cầu khôi phục mật khẩu từ trang đăng nhập")
      .replace(/[\u0000-\u001F\u007F]/g, " ")
      .trim()
      .slice(0, 200);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ success: false, error: "Vui lòng cung cấp email tài khoản hợp lệ." });
    }

    const clientIp = resolveTrustedClientIp(req);
    const ipAllowed = consumeFixedWindowRateLimit(
      resetRequestIpTracker,
      `rr_ip::${clientIp}`,
      RESET_REQUEST_IP_MAX,
      RESET_REQUEST_IP_WINDOW_MS
    );
    const rateKey = getAuthRateKey(req, `rr_${email}`);
    if (!ipAllowed || checkAuthRateLimited(rateKey)) {
      return res.status(429).json({
        success: false,
        error: "Quá nhiều yêu cầu. Vui lòng thử lại sau ít phút.",
      });
    }
    recordAuthFailure(rateKey);

    const startedAt = Date.now();
    const uniformMessage =
      "Nếu email tồn tại trong hệ thống, yêu cầu khôi phục mật khẩu đã được gửi tới Quản trị viên.";
    const client = await pool.connect();
    try {
      await ensureSchema(pool);
      await client.query("BEGIN");
      const usersRes = await client.query<{ items: unknown }>(
        `SELECT items FROM app_buckets WHERE bucket_key = 'users' FOR UPDATE`
      );
      const list: StaffLoginRecord[] = Array.isArray(usersRes.rows[0]?.items)
        ? (usersRes.rows[0].items as StaffLoginRecord[])
        : [];
      const idx = list.findIndex((u) => (u?.email || "").toLowerCase().trim() === email);
      const nowMs = Date.now();
      let didUpdate = false;
      if (idx >= 0) {
        const current = list[idx];
        const lastReqAt =
          typeof (current as Record<string, unknown>).resetRequestedAtMs === "number"
            ? Number((current as Record<string, unknown>).resetRequestedAtMs)
            : 0;
        if (!current.resetRequested || nowMs - lastReqAt >= RESET_REQUEST_ACCOUNT_COOLDOWN_MS) {
          const nextUsers = [...list];
          nextUsers[idx] = {
            ...current,
            resetRequested: true,
            resetRequestNote: note,
            resetRequestedAtMs: nowMs,
          };
          await client.query(
            `UPDATE app_buckets SET items = $1::jsonb, updated_at_ms = $2, updated_at = NOW() WHERE bucket_key = 'users'`,
            [JSON.stringify(nextUsers), nowMs]
          );
          await syncNormalizedRowsFromBucketInTx(
            client,
            "users",
            nextUsers as Record<string, unknown>[],
            "RESET_REQ",
            "Password Reset Request",
            nowMs,
            false
          );
          await client.query("COMMIT");
          didUpdate = true;
          broadcastPostgresChange(pool, {
            type: "bucket",
            key: "users",
            updatedAtMs: nowMs,
            actorId: "RESET_REQ",
          });
        } else {
          await client.query("ROLLBACK");
        }
      } else {
        await client.query("ROLLBACK");
      }

      // Reduce timing discrepancy between existing and non-existing email lookups
      const elapsed = Date.now() - startedAt;
      if (!didUpdate && elapsed < 60) {
        await new Promise((r) => setTimeout(r, 60 - elapsed));
      }

      return res.json({
        success: true,
        message: uniformMessage,
      });
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể ghi nhận yêu cầu khôi phục mật khẩu."),
      });
    } finally {
      client.release();
    }
  });

  // 3E. Session Validation & Memory Token Refresh on F5/New Tab (uses HttpOnly cookie)
  app.get("/api/auth/session", async (req, res) => {
    const pool = getPool();
    if (!pool) {
      return res.json({ configured: false, authenticated: false, locked: false, sessionUser: null });
    }
    const { session } = await resolveSession(req);
    if (!session) {
      clearSessionCookie(req, res);
      return res.json({ configured: true, authenticated: false, locked: false, sessionUser: null });
    }
    const rawToken = extractTokenFromRequest(req);
    const sid = resolveSessionSid(session, rawToken);
    const [{ existsInDb }, secret, revocationState, lockState] = await Promise.all([
      getStoredUsers(pool),
      getSessionSecret(pool),
      loadSessionRevocationState(pool),
      loadSessionLockState(pool).catch(() => ({ locks: {} })),
    ]);
    const hasEnvBootstrapPassword = (process.env.INITIAL_ADMIN_PASSWORD || "").trim().length >= 6;
    if (!existsInDb && !hasEnvBootstrapPassword) {
      clearSessionCookie(req, res);
      return res.json({
        configured: true,
        authenticated: false,
        locked: false,
        requiresInitialSetup: true,
        sessionUser: null,
      });
    }
    const nowMs = Date.now();
    const lockEntry = lockState.locks[sid];
    const activeLock = getActiveSessionLock(lockState, sid, nowMs);
    const minUserIat = revocationState.userMinIatMs[session.userId] || 0;
    const refreshedPayload: PgSessionPayload = {
      userId: session.userId,
      role: session.role,
      name: session.name,
      iat: Math.max(nowMs, minUserIat),
      exp: nowMs + SESSION_TTL_MS,
      jti: crypto.randomUUID(),
      sid,
    };
    const token = signSessionToken(refreshedPayload, secret);
    setSessionCookie(req, res, token);
    return res.json({
      configured: true,
      authenticated: true,
      locked: Boolean(activeLock),
      lockedAtMs: activeLock?.lockedAtMs || null,
      lockoutUntilMs: lockEntry?.lockoutUntilMs || 0,
      failedAttempts: lockEntry?.failedUnlockAttempts || 0,
      sessionId: sid,
      token,
      sessionUser: { id: session.userId, name: session.name, role: session.role },
    });
  });

  // 3F. Server-Authoritative Screen Lock (marks active session as locked in PostgreSQL)
  app.post(
    "/api/auth/lock",
    (req, res, next) => requirePgAuthWithOptions(req as AuthedRequest, res, next, { allowLocked: true }),
    async (req: AuthedRequest, res) => {
      const pool = getPool()!;
      const session = req.pgSession!;
      const sid = session.sid || resolveSessionSid(session, extractTokenFromRequest(req));
      const nowMs = Date.now();

      try {
        let lockedAtMs = nowMs;
        await mutateSessionLockState(pool, (state) => {
          const existing = state.locks[sid];
          lockedAtMs = existing?.locked && existing.lockedAtMs > 0 ? existing.lockedAtMs : nowMs;
          state.locks[sid] = {
            sid,
            userId: session.userId,
            locked: true,
            lockedAtMs,
            updatedAtMs: nowMs,
            expMs: session.exp,
            failedUnlockAttempts: existing?.failedUnlockAttempts || 0,
            lockoutUntilMs: existing?.lockoutUntilMs || 0,
          };
        });

        await appendServerSecurityAuditLog(pool, req, session, "SCREEN_LOCK", {
          userId: session.userId,
          sessionId: sid,
          lockedAtMs,
        });

        broadcastPostgresChange(pool, {
          type: "session_lock",
          key: sid,
          updatedAtMs: nowMs,
          actorId: session.userId,
          meta: {
            sid,
            userId: session.userId,
            lockedAtMs: String(lockedAtMs),
          },
        });

        return res.json({
          success: true,
          locked: true,
          lockedAtMs,
          sessionId: sid,
        });
      } catch (err: any) {
        console.error("[PostgresSync] Lock screen error:", err);
        return res.status(500).json({
          success: false,
          error: sanitizePublicServerError(err, "Không thể khóa phiên làm việc trên máy chủ."),
        });
      }
    }
  );

  // 3G. Server-Authoritative Screen Unlock (verifies password against locked session user)
  app.post(
    "/api/auth/unlock",
    (req, res, next) => requirePgAuthWithOptions(req as AuthedRequest, res, next, { allowLocked: true }),
    async (req: AuthedRequest, res) => {
      const pool = getPool()!;
      const session = req.pgSession!;
      const sid = session.sid || resolveSessionSid(session, extractTokenFromRequest(req));
      const cleanPass = String(req.body?.password || "");
      const nowMs = Date.now();

      if (!cleanPass) {
        return res.status(400).json({
          success: false,
          locked: true,
          error: "Vui lòng nhập mật khẩu để mở khóa.",
        });
      }

      const ipRateKey = getAuthRateKey(req, `unlock_${session.userId}`);
      if (checkAuthRateLimited(ipRateKey, nowMs)) {
        return res.status(429).json({
          success: false,
          locked: true,
          retryAfterSeconds: 60,
          lockoutUntilMs: nowMs + 60_000,
          error: "Quá nhiều lần thử mở khóa từ thiết bị này. Vui lòng thử lại sau ít phút.",
        });
      }

      try {
        const lockState = await loadSessionLockState(pool);
        const existingLock = lockState.locks[sid];
        const cooldownCheck = evaluateUnlockAttemptPolicy(existingLock, nowMs);
        if (cooldownCheck.allowed === false) {
          return res.status(429).json({
            success: false,
            locked: true,
            failedAttempts: cooldownCheck.failedAttempts,
            lockoutUntilMs: cooldownCheck.lockoutUntilMs,
            retryAfterSeconds: cooldownCheck.retryAfterSeconds,
            error: cooldownCheck.error,
          });
        }

        const [{ users, existsInDb }, staffProfiles] = await Promise.all([
          getStoredUsers(pool),
          getStoredStaffProfiles(pool),
        ]);
        const candidatePool = existsInDb ? users : [FALLBACK_ADMIN_RECORD];
        const matched = candidatePool.find((u) => u.id === session.userId);

        if (!matched) {
          recordAuthFailure(ipRateKey, nowMs);
          clearSessionCookie(req, res);
          return res.status(401).json({
            success: false,
            sessionRevoked: true,
            error: "Tài khoản không còn tồn tại. Vui lòng đăng nhập lại.",
          });
        }

        if (
          isUserAccountBlockedOrResigned(
            {
              id: matched.id,
              name: matched.name,
              role: matched.role as User["role"],
              status: typeof matched.status === "string" ? matched.status : undefined,
            },
            staffProfiles
          )
        ) {
          clearSessionCookie(req, res);
          return res.status(401).json({
            success: false,
            sessionRevoked: true,
            error: "Tài khoản nhân viên đã nghỉ việc hoặc ngừng hoạt động.",
          });
        }

        let passwordValid = false;
        if (existsInDb) {
          passwordValid = verifyStoredCredentialStrict(matched.password, cleanPass).valid;
        } else {
          const bootstrapCheck = verifyBootstrapAdminCredential(
            cleanPass,
            process.env.INITIAL_ADMIN_PASSWORD
          );
          if (bootstrapCheck.reason === "BOOTSTRAP_PASSWORD_NOT_SET") {
            clearSessionCookie(req, res);
            return res.status(401).json({
              success: false,
              sessionRevoked: true,
              requiresInitialSetup: true,
              error:
                "Cơ sở dữ liệu hiện tại chưa có tài khoản Quản trị viên (do vừa chuyển sang Supabase mới). Vui lòng thiết lập mật khẩu Quản trị ban đầu để tiếp tục.",
            });
          }
          passwordValid = bootstrapCheck.valid;
        }

        if (!passwordValid) {
          recordAuthFailure(ipRateKey, nowMs);
          const transition = computeUnlockFailureTransition(existingLock?.failedUnlockAttempts || 0, nowMs);

          await mutateSessionLockState(pool, (state) => {
            if (transition.action === "revoke") {
              delete state.locks[sid];
              return;
            }
            const cur = state.locks[sid];
            state.locks[sid] = {
              sid,
              userId: session.userId,
              locked: true,
              lockedAtMs: cur?.lockedAtMs || nowMs,
              updatedAtMs: nowMs,
              expMs: session.exp,
              failedUnlockAttempts: transition.failedAttempts,
              lockoutUntilMs: transition.lockoutUntilMs,
            };
          });

          await appendServerSecurityAuditLog(pool, req, session, "SCREEN_UNLOCK_FAILED", {
            userId: session.userId,
            sessionId: sid,
            failedAttempts: transition.failedAttempts,
            action: transition.action,
          });

          if (transition.action === "revoke") {
            const rawToken = extractTokenFromRequest(req);
            if (rawToken) {
              await recordRevokedTokenInDb(pool, getTokenRevocationKey(session, rawToken), session.exp).catch(() => {});
            }
            clearSessionCookie(req, res);
            return res.status(401).json({
              success: false,
              sessionRevoked: true,
              failedAttempts: transition.failedAttempts,
              error: "Nhập sai mật khẩu mở khóa 10 lần. Phiên làm việc đã bị đăng xuất để bảo vệ dữ liệu.",
            });
          }

          if (transition.action === "cooldown") {
            return res.status(429).json({
              success: false,
              locked: true,
              failedAttempts: transition.failedAttempts,
              lockoutUntilMs: transition.lockoutUntilMs,
              retryAfterSeconds: transition.retryAfterSeconds,
              error: `Mật khẩu không chính xác (${transition.failedAttempts} lần). Tạm khóa mở màn hình trong ${transition.retryAfterSeconds} giây.`,
            });
          }

          const warnSuffix =
            transition.remainingBeforeCooldown <= 2
              ? ` (Còn ${transition.remainingBeforeCooldown} lần trước khi tạm khóa)`
              : "";
          return res.status(401).json({
            success: false,
            locked: true,
            unlockFailed: true,
            failedAttempts: transition.failedAttempts,
            remainingBeforeCooldown: transition.remainingBeforeCooldown,
            error: `Mật khẩu mở khóa không chính xác.${warnSuffix}`,
          });
        }

        clearAuthFailures(ipRateKey);
        await mutateSessionLockState(pool, (state) => {
          state.locks[sid] = {
            sid,
            userId: session.userId,
            locked: false,
            lockedAtMs: 0,
            updatedAtMs: nowMs,
            expMs: session.exp,
            failedUnlockAttempts: 0,
            lockoutUntilMs: 0,
          };
        });

        const [secret, revocationState] = await Promise.all([
          getSessionSecret(pool),
          loadSessionRevocationState(pool),
        ]);
        const minUserIat = revocationState.userMinIatMs[matched.id] || 0;
        const unlockedPayload: PgSessionPayload = {
          userId: matched.id,
          role: matched.role || session.role,
          name: matched.name || session.name,
          iat: Math.max(nowMs, minUserIat),
          exp: nowMs + SESSION_TTL_MS,
          jti: crypto.randomUUID(),
          sid,
        };
        const token = signSessionToken(unlockedPayload, secret);
        setSessionCookie(req, res, token);

        await appendServerSecurityAuditLog(pool, req, session, "SCREEN_UNLOCK_SUCCESS", {
          userId: session.userId,
          sessionId: sid,
        });

        broadcastPostgresChange(pool, {
          type: "session_unlock",
          key: sid,
          updatedAtMs: nowMs,
          actorId: session.userId,
          meta: {
            sid,
            userId: session.userId,
          },
        });

        return res.json({
          success: true,
          locked: false,
          sessionId: sid,
          token,
          user: {
            id: matched.id,
            name: matched.name,
            role: matched.role,
            department: matched.department,
            title: matched.title,
            avatar: matched.avatar,
            linkedStaffUserId: (matched as any).linkedStaffUserId || undefined,
          },
        });
      } catch (err: any) {
        console.error("[PostgresSync] Unlock screen error:", err);
        return res.status(500).json({
          success: false,
          error: sanitizePublicServerError(err, "Lỗi xác thực mở khóa màn hình."),
        });
      }
    }
  );

  // 4. Logout (revokes current session token server-side, clears lock & cookie)
  app.post("/api/auth/logout", async (req, res) => {
    if (!verifyMutationOriginOrHeader(req)) {
      return res.status(403).json({
        success: false,
        error: "Yêu cầu đăng xuất không hợp lệ (Origin CSRF check).",
      });
    }
    const pool = getPool();
    const rawToken = extractTokenFromRequest(req);
    if (pool && rawToken) {
      try {
        const secret = await getSessionSecret(pool);
        const parsed = verifySessionToken(rawToken, secret);
        if (parsed) {
          const sid = resolveSessionSid(parsed, rawToken);
          await recordRevokedTokenInDb(pool, getTokenRevocationKey(parsed, rawToken), parsed.exp);
          await mutateSessionLockState(pool, (state) => {
            delete state.locks[sid];
          }).catch(() => {});
          await appendServerSecurityAuditLog(pool, req, parsed, "USER_LOGOUT", {
            userId: parsed.userId,
            sessionId: sid,
          });
        }
      } catch {
        // ignore revocation lookup error during logout cleanup
      }
    }
    clearSessionCookie(req, res);
    res.json({ success: true });
  });

  // 5. Full State Pull (authenticated + cached + ETag/304 + scrubbed credentials & secrets)
  app.get("/api/db/state", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const pool = getPool()!;
      const session = req.pgSession!;
      const viewerIsAdmin = await isSessionSystemAdmin(req);
      const includeArchivesMode = String(req.query.includeArchives || "all").trim().toLowerCase();
      const archiveYearsParam = String(req.query.archiveYears || "").trim();
      const archiveYearSet = archiveYearsParam
        ? new Set(
            archiveYearsParam
              .split(",")
              .map((y) => parseInt(y.trim(), 10))
              .filter((y) => Number.isInteger(y) && y >= 1900 && y <= 2100)
          )
        : null;

      const stateRevision = serverReadCache.getRevision();
      const stateEtag = `W/"state-r${stateRevision}-${viewerIsAdmin ? "a" : "u"}-${session.userId}-${includeArchivesMode}-${archiveYearsParam}"`;
      res.setHeader("ETag", stateEtag);
      const ifNoneMatch = String(req.headers["if-none-match"] || "").trim();
      if (ifNoneMatch && ifNoneMatch === stateEtag) {
        res.setHeader("X-CLS-Cache", "HIT");
        res.setHeader("X-CLS-Zero-DB", "1");
        return res.status(304).end();
      }

      await ensureSchema(pool);

      let servedFromCache = true;
      const cachedBuckets = serverReadCache.getAllBucketsIfFresh();
      const cachedArchives =
        includeArchivesMode === "metadata" ? null : serverReadCache.getAllArchivesIfFresh();
      const cachedVersions = serverReadCache.getVersions();
      const cachedReminders = serverReadCache.getReminders();

      const [bucketsRows, archivesRows, versionMap, prefsRes, reminderRows] = await Promise.all([
        (async () => {
          if (cachedBuckets) {
            dataTransferMonitor.recordDbRead({
              operation: "app_buckets:state_all",
              cacheHit: true,
              estimatedBytes: cachedBuckets.reduce((s, b) => s + b.estimatedBytes, 0),
            });
            return cachedBuckets;
          }
          servedFromCache = false;
          const q = await pool.query<{
            bucket_key: string;
            items: Record<string, unknown>[];
            updated_at_ms: string;
            updated_by_name: string | null;
          }>(`SELECT bucket_key, items, updated_at_ms::text, updated_by_name FROM app_buckets`);
          const mapped = q.rows
            .filter((r) => ALLOWED_CLOUD_BUCKETS.has(r.bucket_key))
            .map((r) => ({
              bucketKey: r.bucket_key,
              items: Array.isArray(r.items) ? r.items : [],
              updatedAtMs: Number(r.updated_at_ms || 0),
              updatedByName: r.updated_by_name,
            }));
          serverReadCache.setAllBuckets(mapped);
          const est = mapped.reduce((s, b) => s + estimateJsonBytes(b.items), 0);
          dataTransferMonitor.recordDbRead({
            operation: "app_buckets:state_all",
            cacheHit: false,
            estimatedBytes: est,
            rowsReturned: q.rows.length,
          });
          return serverReadCache.getAllBucketsIfFresh() || [];
        })(),
        (async () => {
          if (includeArchivesMode === "metadata") {
            const q = await pool.query<{
              archive_key: string;
              year: number;
              month_key: string;
              updated_at_ms: string;
            }>(`SELECT archive_key, year, month_key, updated_at_ms::text FROM app_report_archives`);
            dataTransferMonitor.recordDbRead({
              operation: "app_report_archives:index",
              cacheHit: false,
              estimatedBytes: estimateJsonBytes(q.rows),
              rowsReturned: q.rows.length,
            });
            return q.rows.map((r) => ({
              archiveKey: r.archive_key,
              year: Number(r.year),
              monthKey: r.month_key,
              items: [] as unknown[],
              updatedAtMs: Number(r.updated_at_ms || 0),
            }));
          }
          if (cachedArchives) {
            dataTransferMonitor.recordDbRead({
              operation: "app_report_archives:state_all",
              cacheHit: true,
              estimatedBytes: cachedArchives.reduce((s, a) => s + a.estimatedBytes, 0),
            });
            return cachedArchives;
          }
          servedFromCache = false;
          const q = await pool.query<{
            archive_key: string;
            year: number;
            month_key: string;
            items: unknown[];
            updated_at_ms: string;
          }>(`SELECT archive_key, year, month_key, items, updated_at_ms::text FROM app_report_archives`);
          const mapped = q.rows.map((r) => ({
            archiveKey: r.archive_key,
            year: Number(r.year),
            monthKey: r.month_key,
            items: deduplicateReportArchiveRecords(r.items),
            updatedAtMs: Number(r.updated_at_ms || 0),
          }));
          serverReadCache.setAllArchives(mapped);
          const est = mapped.reduce((s, a) => s + estimateJsonBytes(a.items), 0);
          dataTransferMonitor.recordDbRead({
            operation: "app_report_archives:state_all",
            cacheHit: false,
            estimatedBytes: est,
            rowsReturned: q.rows.length,
          });
          return serverReadCache.getAllArchivesIfFresh() || [];
        })(),
        (async () => {
          if (cachedVersions) {
            dataTransferMonitor.recordDbRead({
              operation: "his_entities:versions",
              cacheHit: true,
              estimatedBytes: cachedVersions.estimatedBytes,
            });
            return cachedVersions.data;
          }
          servedFromCache = false;
          const vm = await loadEntityVersionMap(pool);
          serverReadCache.setVersions(vm);
          dataTransferMonitor.recordDbRead({
            operation: "his_entities:versions",
            cacheHit: false,
            estimatedBytes: estimateJsonBytes(vm),
          });
          return vm;
        })(),
        pool.query<{ user_id: string; pref_key: string; value: unknown; updated_at_ms: string }>(
          `SELECT user_id, pref_key, value, updated_at_ms::text
           FROM his_user_preferences
           WHERE user_id = $1 OR user_id = '__global__'`,
          [session.userId]
        ),
        (async () => {
          if (cachedReminders) {
            dataTransferMonitor.recordDbRead({
              operation: "his_reminder_logs:all",
              cacheHit: true,
              estimatedBytes: cachedReminders.estimatedBytes,
            });
            return cachedReminders.data;
          }
          servedFromCache = false;
          const q = await pool.query<{
            scope: string;
            target_id: string;
            last_reminded_at: string;
            count: number;
            channel: string | null;
            updated_at_ms: string;
          }>(`SELECT scope, target_id, last_reminded_at, count, channel, updated_at_ms::text FROM his_reminder_logs`);
          serverReadCache.setReminders(q.rows);
          dataTransferMonitor.recordDbRead({
            operation: "his_reminder_logs:all",
            cacheHit: false,
            estimatedBytes: estimateJsonBytes(q.rows),
            rowsReturned: q.rows.length,
          });
          return q.rows;
        })(),
      ]);

      if (servedFromCache) {
        res.setHeader("X-CLS-Cache", "HIT");
      }

      const buckets: Record<
        string,
        { items: Record<string, unknown>[]; updatedAtMs: number; updatedByName?: string | null }
      > = {};
      for (const row of bucketsRows) {
        if (!ALLOWED_CLOUD_BUCKETS.has(row.bucketKey)) continue;
        buckets[row.bucketKey] = {
          items: scrubBucketItemsForClient(row.bucketKey, row.items, viewerIsAdmin),
          updatedAtMs: row.updatedAtMs,
          updatedByName: row.updatedByName,
        };
      }

      const reportArchives = archivesRows.map((r) => ({
        archiveKey: r.archiveKey,
        year: Number(r.year),
        monthKey: r.monthKey,
        items:
          includeArchivesMode === "metadata" || (archiveYearSet && !archiveYearSet.has(Number(r.year)))
            ? []
            : Array.isArray(r.items)
            ? r.items
            : [],
        updatedAtMs: Number(r.updatedAtMs || 0),
        deferred:
          includeArchivesMode === "metadata" ||
          Boolean(archiveYearSet && !archiveYearSet.has(Number(r.year))),
      }));

      const preferences: Record<string, unknown> = {};
      for (const p of prefsRes.rows) {
        preferences[p.pref_key] = p.value;
      }

      const reminderLogs: {
        task: Record<string, { lastRemindedAt: string; count: number; channel?: string }>;
        equipment: Record<string, { lastRemindedAt: string; count: number; channel?: string }>;
      } = { task: {}, equipment: {} };
      for (const r of reminderRows) {
        if (r.scope === "task" || r.scope === "equipment") {
          reminderLogs[r.scope][r.target_id] = {
            lastRemindedAt: r.last_reminded_at,
            count: Number(r.count || 1),
            channel: r.channel || undefined,
          };
        }
      }

      const nowMs = Date.now();
      serverReadCache.setWatermark(nowMs);

      res.json({
        success: true,
        buckets,
        versions: versionMap,
        reportArchives,
        preferences,
        reminderLogs,
        serverTimeMs: nowMs,
        actorId: session.userId,
        revision: stateRevision,
      });
    } catch (err: any) {
      console.error("[PostgresSync] /api/db/state error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể tải dữ liệu từ PostgreSQL."),
      });
    }
  });

  // 5b. Report Archive Index (metadata only — zero heavy JSON items)
  app.get("/api/db/report-archives/index", requirePgAuth, async (_req: AuthedRequest, res) => {
    try {
      const pool = getPool()!;
      const cached = serverReadCache.getAllArchivesIfFresh();
      if (cached) {
        res.setHeader("X-CLS-Cache", "HIT");
        res.setHeader("X-CLS-Zero-DB", "1");
        dataTransferMonitor.recordDbRead({
          operation: "app_report_archives:index",
          cacheHit: true,
          estimatedBytes: cached.reduce((s, a) => s + a.estimatedBytes, 0),
        });
        return res.json({
          success: true,
          archives: cached.map((a) => ({
            archiveKey: a.archiveKey,
            year: a.year,
            monthKey: a.monthKey,
            updatedAtMs: a.updatedAtMs,
            itemCount: Array.isArray(a.items) ? a.items.length : 0,
          })),
        });
      }
      await ensureSchema(pool);
      const q = await pool.query<{
        archive_key: string;
        year: number;
        month_key: string;
        updated_at_ms: string;
        item_count: number;
      }>(
        `SELECT archive_key, year, month_key, updated_at_ms::text,
                COALESCE(jsonb_array_length(items), 0)::int AS item_count
         FROM app_report_archives
         ORDER BY year DESC, archive_key DESC`
      );
      dataTransferMonitor.recordDbRead({
        operation: "app_report_archives:index",
        cacheHit: false,
        estimatedBytes: estimateJsonBytes(q.rows),
        rowsReturned: q.rows.length,
      });
      res.json({
        success: true,
        archives: q.rows.map((r) => ({
          archiveKey: r.archive_key,
          year: Number(r.year),
          monthKey: r.month_key,
          updatedAtMs: Number(r.updated_at_ms || 0),
          itemCount: Number(r.item_count || 0),
        })),
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể tải danh mục báo cáo."),
      });
    }
  });

  // 5c. On-Demand Single Report Archive Pull (cached + ETag/304)
  app.get("/api/db/report-archive/:archiveKey", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const archiveKey = String(req.params.archiveKey || "").trim();
      if (!ARCHIVE_KEY_REGEX.test(archiveKey)) {
        return res.status(400).json({ success: false, error: "Archive key không hợp lệ." });
      }
      const cached = serverReadCache.getArchive(archiveKey);
      let entry = cached;
      if (cached) {
        res.setHeader("X-CLS-Cache", "HIT");
        res.setHeader("X-CLS-Zero-DB", "1");
        dataTransferMonitor.recordDbRead({
          operation: "app_report_archives:single",
          cacheHit: true,
          estimatedBytes: cached.estimatedBytes,
        });
      } else {
        const pool = getPool()!;
        await ensureSchema(pool);
        const q = await pool.query<{
          archive_key: string;
          year: number;
          month_key: string;
          items: unknown[];
          updated_at_ms: string;
        }>(
          `SELECT archive_key, year, month_key, items, updated_at_ms::text
           FROM app_report_archives
           WHERE archive_key = $1
           LIMIT 1`,
          [archiveKey]
        );
        const row = q.rows[0];
        if (!row) {
          return res.status(404).json({ success: false, error: "Không tìm thấy báo cáo tháng." });
        }
        entry = serverReadCache.setArchive({
          archiveKey: row.archive_key,
          year: Number(row.year),
          monthKey: row.month_key,
          items: deduplicateReportArchiveRecords(row.items),
          updatedAtMs: Number(row.updated_at_ms || 0),
        });
        dataTransferMonitor.recordDbRead({
          operation: "app_report_archives:single",
          cacheHit: false,
          estimatedBytes: entry.estimatedBytes,
          rowsReturned: 1,
        });
      }

      const etag = `W/"arch-${archiveKey}-${entry.updatedAtMs}"`;
      res.setHeader("ETag", etag);
      if (String(req.headers["if-none-match"] || "").trim() === etag) {
        return res.status(304).end();
      }

      res.json({
        success: true,
        archiveKey: entry.archiveKey,
        year: entry.year,
        monthKey: entry.monthKey,
        items: entry.items,
        updatedAtMs: entry.updatedAtMs,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể tải báo cáo tháng."),
      });
    }
  });

  // 6. Incremental Changes Polling (with zero-DB watermark short-circuit + scrubbed secrets)
  app.get("/api/db/changes", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const pool = getPool()!;
      const since = Math.max(0, Number(req.query.since || 0) || 0);
      const maxVerifyAgeMs = notifyListenerClient ? 5 * 60 * 1000 : 30 * 1000;
      if (serverReadCache.canShortCircuitChangesPoll(since, maxVerifyAgeMs)) {
        res.setHeader("X-CLS-Zero-DB", "1");
        res.setHeader("X-CLS-Cache", "HIT");
        return res.json({
          success: true,
          buckets: [],
          reportArchives: [],
          serverTimeMs: Date.now(),
          unchanged: true,
        });
      }

      await ensureSchema(pool);

      const [bucketsRes, archivesRes, viewerIsAdmin] = await Promise.all([
        pool.query<{
          bucket_key: string;
          items: Record<string, unknown>[];
          updated_at_ms: string;
        }>(
          `SELECT bucket_key, items, updated_at_ms::text
           FROM app_buckets
           WHERE updated_at_ms > $1`,
          [since]
        ),
        pool.query<{
          archive_key: string;
          year: number;
          month_key: string;
          items: unknown[];
          updated_at_ms: string;
        }>(
          `SELECT archive_key, year, month_key, items, updated_at_ms::text
           FROM app_report_archives
           WHERE updated_at_ms > $1`,
          [since]
        ),
        isSessionSystemAdmin(req),
      ]);

      const nowMs = Date.now();
      serverReadCache.setWatermark(nowMs);
      dataTransferMonitor.recordDbRead({
        operation: "app_buckets:changes_poll",
        cacheHit: false,
        estimatedBytes: estimateJsonBytes(bucketsRes.rows) + estimateJsonBytes(archivesRes.rows),
        rowsReturned: bucketsRes.rows.length + archivesRes.rows.length,
      });

      res.json({
        success: true,
        buckets: bucketsRes.rows
          .filter((r) => ALLOWED_CLOUD_BUCKETS.has(r.bucket_key))
          .map((r) => ({
            bucketKey: r.bucket_key,
            items: scrubBucketItemsForClient(r.bucket_key, r.items, viewerIsAdmin),
            updatedAtMs: Number(r.updated_at_ms || 0),
          })),
        reportArchives: archivesRes.rows.map((r) => ({
          archiveKey: r.archive_key,
          year: Number(r.year),
          monthKey: r.month_key,
          items: Array.isArray(r.items) ? r.items : [],
          updatedAtMs: Number(r.updated_at_ms || 0),
        })),
        serverTimeMs: nowMs,
      });
    } catch (err: any) {
      console.error("[PostgresSync] /api/db/changes error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Lỗi kiểm tra đồng bộ PostgreSQL."),
      });
    }
  });

  // 7. Upsert Single Bucket (authenticated + RBAC + optimistic concurrency + credential preservation)
  app.put("/api/db/bucket/:bucketKey", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const bucketKey = String(req.params.bucketKey || "").trim();
      if (!ALLOWED_CLOUD_BUCKETS.has(bucketKey)) {
        return res.status(400).json({ success: false, error: "Bucket key không hợp lệ." });
      }

      const pool = getPool()!;
      await ensureSchema(pool);
      const session = req.pgSession!;
      const safeItems = sanitizeBucketItems(req.body?.items, bucketKey);
      const expectedUpdatedAtMs = Number(req.body?.expectedUpdatedAtMs || 0) || 0;

      const rbacCheck = await enforceServerBucketRbac(pool, session, bucketKey, safeItems);
      if (rbacCheck.allowed === false) {
        return res.status(rbacCheck.status).json({
          success: false,
          error: rbacCheck.error,
        });
      }

      const { actorAccess } = await resolveServerRbacContext(pool, session);
      const actorIsAdmin = Boolean(actorAccess.isSystemAdmin);

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const existingRes = await client.query<{
          items: Record<string, unknown>[];
          updated_at_ms: string;
        }>(
          `SELECT items, updated_at_ms::text FROM app_buckets WHERE bucket_key = $1 FOR UPDATE`,
          [bucketKey]
        );
        const existingRow = existingRes.rows[0];
        const existingItems = Array.isArray(existingRow?.items) ? existingRow.items : [];
        const existingUpdatedAtMs = Number(existingRow?.updated_at_ms || 0);

        let itemsToSave = reconcileSensitiveBucketOnSave(
          bucketKey,
          safeItems,
          existingItems,
          actorIsAdmin
        );

        if (
          existingRow &&
          expectedUpdatedAtMs > 0 &&
          existingUpdatedAtMs > expectedUpdatedAtMs
        ) {
          if (APPEND_MERGE_BUCKETS.has(bucketKey)) {
            itemsToSave = mergeAppendBucketItems(bucketKey, existingItems, itemsToSave);
          } else {
            await client.query("ROLLBACK");
            return res.status(409).json({
              success: false,
              conflict: true,
              error: `Dữ liệu "${bucketKey}" vừa được cán bộ khác cập nhật trước đó. Đã đồng bộ bản mới nhất từ máy chủ.`,
              serverBucket: {
                bucketKey,
                items: scrubBucketItemsForClient(bucketKey, existingItems, actorIsAdmin),
                updatedAtMs: existingUpdatedAtMs,
              },
            });
          }
        }

        const nowMs = Date.now();
        await client.query(
          `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
           VALUES ($1, $2::jsonb, $3, $4, $5, $6, NOW())
           ON CONFLICT (bucket_key)
           DO UPDATE SET
             items = EXCLUDED.items,
             item_count = EXCLUDED.item_count,
             updated_by_id = EXCLUDED.updated_by_id,
             updated_by_name = EXCLUDED.updated_by_name,
             updated_at_ms = EXCLUDED.updated_at_ms,
             updated_at = NOW()`,
          [bucketKey, JSON.stringify(itemsToSave), itemsToSave.length, session.userId, session.name, nowMs]
        );
        await syncNormalizedRowsFromBucketInTx(
          client,
          bucketKey,
          itemsToSave,
          session.userId,
          session.name,
          nowMs,
          !APPEND_MERGE_BUCKETS.has(bucketKey)
        );
        await client.query("COMMIT");

        if (bucketKey === "users" || bucketKey === "staff_profiles") {
          const [{ users, existsInDb }, staffProfiles] = await Promise.all([
            getStoredUsers(pool),
            getStoredStaffProfiles(pool),
          ]);
          const blockedUserIds: string[] = [];
          if (bucketKey === "users" && existsInDb) {
            const nextIdSet = new Set(users.map((u) => u.id));
            for (const prev of existingItems) {
              const pid = typeof prev?.id === "string" ? prev.id.trim() : "";
              if (pid && !nextIdSet.has(pid)) blockedUserIds.push(pid);
            }
          }
          for (const u of users) {
            if (
              isUserAccountBlockedOrResigned(
                { id: u.id, name: u.name, role: u.role as User["role"], status: typeof u.status === "string" ? u.status : undefined },
                staffProfiles
              )
            ) {
              blockedUserIds.push(u.id);
            }
          }
          if (blockedUserIds.length > 0) {
            await revokeUserSessionsInDb(pool, blockedUserIds);
            blockedUserIds.forEach((uid) => closeActiveStreamsForUser(uid));
          }
        }

        res.json({
          success: true,
          bucketKey,
          itemCount: itemsToSave.length,
          updatedAtMs: nowMs,
        });

        broadcastPostgresChange(pool, {
          type: "bucket",
          key: bucketKey,
          updatedAtMs: nowMs,
          actorId: session.userId,
        });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err: any) {
      console.error("[PostgresSync] PUT bucket error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể lưu dữ liệu vào PostgreSQL."),
      });
    }
  });

  // 8. Upsert Single Report Archive Month (authenticated + RBAC + optimistic concurrency)
  app.put("/api/db/report-archive/:archiveKey", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const archiveKey = String(req.params.archiveKey || "").trim();
      if (!ARCHIVE_KEY_REGEX.test(archiveKey)) {
        return res.status(400).json({ success: false, error: "Archive key không hợp lệ." });
      }

      const year = Number(req.body?.year);
      const monthKey = String(req.body?.monthKey || "").trim().slice(0, 24);
      const safeItems = sanitizeReportArchiveItems(req.body?.items);
      const expectedUpdatedAtMs = Number(req.body?.expectedUpdatedAtMs || 0) || 0;
      const forceOverwrite = Boolean(req.body?.forceOverwrite);
      if (!Number.isInteger(year) || year < 1900 || year > 2100 || !monthKey) {
        return res.status(400).json({ success: false, error: "Thông tin năm/tháng báo cáo không hợp lệ." });
      }

      const pool = getPool()!;
      await ensureSchema(pool);
      const session = req.pgSession!;
      const { actorAccess, matchedDbUser } = await resolveServerRbacContext(pool, session);
      const reportRbac = evaluateReportArchiveWritePolicy(actorAccess, matchedDbUser);
      if (reportRbac.allowed === false) {
        return res.status(reportRbac.status).json({
          success: false,
          error: reportRbac.error,
        });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const existingRes = await client.query<{
          items: unknown[];
          updated_at_ms: string;
        }>(
          `SELECT items, updated_at_ms::text FROM app_report_archives WHERE archive_key = $1 FOR UPDATE`,
          [archiveKey]
        );
        const existingRow = existingRes.rows[0];
        const existingUpdatedAtMs = Number(existingRow?.updated_at_ms || 0);
        if (
          existingRow &&
          !forceOverwrite &&
          expectedUpdatedAtMs > 0 &&
          existingUpdatedAtMs > expectedUpdatedAtMs
        ) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            success: false,
            conflict: true,
            error: `Kho báo cáo tháng "${archiveKey}" vừa được cập nhật ở nơi khác. Đã tải bản mới nhất.`,
            serverArchive: {
              archiveKey,
              year,
              monthKey,
              items: Array.isArray(existingRow.items) ? existingRow.items : [],
              updatedAtMs: existingUpdatedAtMs,
            },
          });
        }

        const nowMs = Date.now();
        await client.query(
          `INSERT INTO app_report_archives (archive_key, year, month_key, items, updated_by_id, updated_by_name, updated_at_ms, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, NOW())
           ON CONFLICT (archive_key)
           DO UPDATE SET
             year = EXCLUDED.year,
             month_key = EXCLUDED.month_key,
             items = EXCLUDED.items,
             updated_by_id = EXCLUDED.updated_by_id,
             updated_by_name = EXCLUDED.updated_by_name,
             updated_at_ms = EXCLUDED.updated_at_ms,
             updated_at = NOW()`,
          [archiveKey, year, monthKey, JSON.stringify(safeItems), session.userId, session.name, nowMs]
        );
        await syncNormalizedReportMonthInTx(client, archiveKey, year, monthKey, safeItems, nowMs);
        await client.query("COMMIT");

        res.json({
          success: true,
          archiveKey,
          updatedAtMs: nowMs,
        });

        broadcastPostgresChange(pool, {
          type: "report_archive",
          key: archiveKey,
          updatedAtMs: nowMs,
          actorId: session.userId,
        });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err: any) {
      console.error("[PostgresSync] PUT report archive error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể lưu báo cáo tháng lên PostgreSQL."),
      });
    }
  });

  // 9. Bulk Push All Buckets & Report Archives (Admin or initial migration)
  app.post("/api/db/bulk-push", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const pool = getPool()!;
      await ensureSchema(pool);
      const session = req.pgSession!;

      const { actorAccess, matchedDbUser } = await resolveServerRbacContext(pool, session);
      if (
        (matchedDbUser && String(matchedDbUser.status || "").trim().toLowerCase() === "inactive") ||
        !actorAccess.isSystemAdmin
      ) {
        return res.status(403).json({
          success: false,
          error: "Chỉ Admin hệ thống mới có quyền ghi đè hàng loạt cơ sở dữ liệu PostgreSQL.",
        });
      }

      const rawBuckets = (req.body?.buckets || {}) as Record<string, unknown>;
      const rawArchives = Array.isArray(req.body?.reportArchives) ? req.body.reportArchives : [];
      const nowMs = Date.now();

      let bucketsPushed = 0;
      let reportMonthsPushed = 0;

      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        const existingRowsRes = await client.query<{
          bucket_key: string;
          items: Record<string, unknown>[];
        }>(`SELECT bucket_key, items FROM app_buckets WHERE bucket_key = ANY($1::text[]) FOR UPDATE`, [
          ["users", "settings"],
        ]);
        const existingSensitiveMap = new Map<string, Record<string, unknown>[]>();
        for (const r of existingRowsRes.rows) {
          existingSensitiveMap.set(r.bucket_key, Array.isArray(r.items) ? r.items : []);
        }

        for (const [bucketKey, rawItems] of Object.entries(rawBuckets)) {
          if (!ALLOWED_CLOUD_BUCKETS.has(bucketKey)) continue;
          const sanitized = sanitizeBucketItems(rawItems, bucketKey);
          const safeItems = reconcileSensitiveBucketOnSave(
            bucketKey,
            sanitized,
            existingSensitiveMap.get(bucketKey) || [],
            true
          );
          await client.query(
            `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
             VALUES ($1, $2::jsonb, $3, $4, $5, $6, NOW())
             ON CONFLICT (bucket_key)
             DO UPDATE SET
               items = EXCLUDED.items,
               item_count = EXCLUDED.item_count,
               updated_by_id = EXCLUDED.updated_by_id,
               updated_by_name = EXCLUDED.updated_by_name,
               updated_at_ms = EXCLUDED.updated_at_ms,
               updated_at = NOW()`,
            [bucketKey, JSON.stringify(safeItems), safeItems.length, session.userId, session.name, nowMs]
          );
          await syncNormalizedRowsFromBucketInTx(
            client,
            bucketKey,
            safeItems,
            session.userId,
            session.name,
            nowMs,
            true
          );
          bucketsPushed++;
        }

        for (const arch of rawArchives) {
          if (!arch || typeof arch !== "object") continue;
          const archiveKey = String(arch.archiveKey || "").trim();
          const year = Number(arch.year);
          const monthKey = String(arch.monthKey || "").trim().slice(0, 24);
          const safeItems = deduplicateReportArchiveRecords(
            Array.isArray(arch.items) ? arch.items.slice(0, 500) : []
          );
          if (!ARCHIVE_KEY_REGEX.test(archiveKey) || !Number.isInteger(year) || !monthKey) continue;

          await client.query(
            `INSERT INTO app_report_archives (archive_key, year, month_key, items, updated_by_id, updated_by_name, updated_at_ms, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, NOW())
             ON CONFLICT (archive_key)
             DO UPDATE SET
               year = EXCLUDED.year,
               month_key = EXCLUDED.month_key,
               items = EXCLUDED.items,
               updated_by_id = EXCLUDED.updated_by_id,
               updated_by_name = EXCLUDED.updated_by_name,
               updated_at_ms = EXCLUDED.updated_at_ms,
               updated_at = NOW()`,
            [archiveKey, year, monthKey, JSON.stringify(safeItems), session.userId, session.name, nowMs]
          );
          await syncNormalizedReportMonthInTx(client, archiveKey, year, monthKey, safeItems, nowMs);
          reportMonthsPushed++;
        }

        await client.query("COMMIT");

        if (Object.prototype.hasOwnProperty.call(rawBuckets, "users") || Object.prototype.hasOwnProperty.call(rawBuckets, "staff_profiles")) {
          const [{ users }, staffProfiles] = await Promise.all([
            getStoredUsers(pool),
            getStoredStaffProfiles(pool),
          ]);
          const prevUsers = existingSensitiveMap.get("users") || [];
          const nextIdSet = new Set(users.map((u) => u.id));
          const blockedUserIds: string[] = [];
          for (const prev of prevUsers) {
            const pid = typeof prev?.id === "string" ? prev.id.trim() : "";
            if (pid && !nextIdSet.has(pid)) blockedUserIds.push(pid);
          }
          for (const u of users) {
            if (
              isUserAccountBlockedOrResigned(
                { id: u.id, name: u.name, role: u.role as User["role"], status: typeof u.status === "string" ? u.status : undefined },
                staffProfiles
              )
            ) {
              blockedUserIds.push(u.id);
            }
          }
          if (blockedUserIds.length > 0) {
            await revokeUserSessionsInDb(pool, blockedUserIds);
            blockedUserIds.forEach((uid) => closeActiveStreamsForUser(uid));
          }
        }
      } catch (txErr) {
        await client.query("ROLLBACK");
        throw txErr;
      } finally {
        client.release();
      }

      res.json({
        success: true,
        bucketsPushed,
        reportMonthsPushed,
        updatedAtMs: nowMs,
      });

      broadcastPostgresChange(pool, {
        type: "bulk",
        key: "all",
        updatedAtMs: nowMs,
        actorId: session.userId,
      });
    } catch (err: any) {
      console.error("[PostgresSync] Bulk push error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Lỗi đồng bộ hàng loạt lên PostgreSQL."),
      });
    }
  });

  // 10. Real-Time Live Sync Server-Sent Events Stream (authenticated)
  app.get("/api/db/stream", requirePgAuth, async (req: AuthedRequest, res) => {
    if (syncStreamClients.size >= MAX_TOTAL_SSE_STREAMS) {
      return res.status(429).json({
        success: false,
        error: "Số lượng kết nối đồng bộ trực tiếp đang đạt ngưỡng tối đa. Vui lòng đóng bớt tab không dùng.",
      });
    }
    const pool = getPool();
    if (!pool) {
      return res.status(503).end();
    }

    await ensureSchema(pool);
    void ensurePgNotifyListener(pool);

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const sendEvent = (eventName: string, payload: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    sendEvent("ready", {
      live: true,
      serverTimeMs: Date.now(),
      pgNotifyActive: Boolean(notifyListenerClient),
    });

    const onChange = (evt: PostgresLiveChangeEvent) => {
      sendEvent("change", evt);
    };
    syncStreamClients.add(onChange);

    const keepAliveTimer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(`: ping ${Date.now()}\n\n`);
      }
    }, 25000);

    const sessionUserId = req.pgSession?.userId || "";
    const closeStream = () => {
      clearInterval(keepAliveTimer);
      syncStreamClients.delete(onChange);
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore stream end error
        }
      }
    };
    const unregisterStream = registerActiveSseStream(sessionUserId, closeStream);

    req.on("close", () => {
      unregisterStream();
      clearInterval(keepAliveTimer);
      syncStreamClients.delete(onChange);
    });
  });

  // 11. V2 Normalized Delta Changes Endpoint (zero-DB watermark fast path + optional cell-level report deltas)
  app.get("/api/v2/changes", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const pool = getPool()!;
      const session = req.pgSession!;
      const since = Math.max(0, Number(req.query.since || 0) || 0);
      const wantReportDelta = String(req.query.reportDelta || "") === "1";
      const maxVerifyAgeMs = notifyListenerClient ? 5 * 60 * 1000 : 30 * 1000;

      if (serverReadCache.canShortCircuitChangesPoll(since, maxVerifyAgeMs)) {
        res.setHeader("X-CLS-Zero-DB", "1");
        res.setHeader("X-CLS-Cache", "HIT");
        return res.json({
          success: true,
          entities: [],
          reportArchives: [],
          reportCellChanges: [],
          preferences: {},
          reminderLogs: [],
          serverTimeMs: Date.now(),
          unchanged: true,
        });
      }

      await ensureSchema(pool);

      const [entitiesRes, archiveMetaRes, prefsRes, remindersRes, viewerIsAdmin] = await Promise.all([
        pool.query<{
          entity_type: string;
          entity_id: string;
          sort_order: number;
          data: Record<string, unknown>;
          version: number;
          updated_at_ms: string;
          deleted_at_ms: string | null;
        }>(
          `SELECT entity_type, entity_id, sort_order, data, version, updated_at_ms::text, deleted_at_ms::text
           FROM his_entities
           WHERE updated_at_ms > $1
           ORDER BY updated_at_ms ASC, sort_order ASC`,
          [since]
        ),
        wantReportDelta
          ? pool.query<{
              archive_key: string;
              year: number;
              month_key: string;
              items: unknown[];
              updated_at_ms: string;
            }>(
              `SELECT archive_key, year, month_key, NULL::jsonb AS items, updated_at_ms::text
               FROM app_report_archives
               WHERE updated_at_ms > $1`,
              [since]
            )
          : pool.query<{
              archive_key: string;
              year: number;
              month_key: string;
              items: unknown[];
              updated_at_ms: string;
            }>(
              `SELECT archive_key, year, month_key, items, updated_at_ms::text
               FROM app_report_archives
               WHERE updated_at_ms > $1`,
              [since]
            ),
        pool.query<{ pref_key: string; value: unknown; updated_at_ms: string }>(
          `SELECT pref_key, value, updated_at_ms::text
           FROM his_user_preferences
           WHERE (user_id = $1 OR user_id = '__global__') AND updated_at_ms > $2`,
          [session.userId, since]
        ),
        pool.query<{
          scope: string;
          target_id: string;
          last_reminded_at: string;
          count: number;
          channel: string | null;
          updated_at_ms: string;
        }>(
          `SELECT scope, target_id, last_reminded_at, count, channel, updated_at_ms::text
           FROM his_reminder_logs
           WHERE updated_at_ms > $1`,
          [since]
        ),
        isSessionSystemAdmin(req),
      ]);

      let reportArchivesOut: Array<{
        archiveKey: string;
        year: number;
        monthKey: string;
        items: unknown[];
        updatedAtMs: number;
      }> = [];
      const reportCellChangesOut: Array<{
        archiveKey: string;
        year: number;
        monthKey: string;
        updatedAtMs: number;
        cells: Array<{
          serviceId: string;
          category: string;
          name: string;
          day: number;
          bh: number | string;
          nd: number | string;
          isManual: boolean;
          manualBy?: string | null;
          manualAt?: string | null;
        }>;
      }> = [];

      if (!wantReportDelta) {
        reportArchivesOut = archiveMetaRes.rows.map((r) => ({
          archiveKey: r.archive_key,
          year: Number(r.year),
          monthKey: r.month_key,
          items: deduplicateReportArchiveRecords(r.items),
          updatedAtMs: Number(r.updated_at_ms || 0),
        }));
      } else if (archiveMetaRes.rows.length > 0) {
        const changedArchiveKeys = archiveMetaRes.rows.map((r) => r.archive_key);
        const [changedServicesRes, changedCellsRes] = await Promise.all([
          pool.query<{ archive_key: string; service_id: string; deleted_at_ms: string | null }>(
            `SELECT archive_key, service_id, deleted_at_ms::text
             FROM his_report_services
             WHERE archive_key = ANY($1::text[]) AND updated_at_ms > $2`,
            [changedArchiveKeys, since]
          ),
          pool.query<{
            archive_key: string;
            service_id: string;
            day: number;
            bh: string;
            nd: string;
            is_manual: boolean;
            manual_by: string | null;
            manual_at: string | null;
            category: string;
            name: string;
          }>(
            `SELECT c.archive_key, c.service_id, c.day, c.bh, c.nd, c.is_manual, c.manual_by, c.manual_at,
                    s.category, s.name
             FROM his_report_cells c
             INNER JOIN his_report_services s
               ON s.archive_key = c.archive_key AND s.service_id = c.service_id AND s.deleted_at_ms IS NULL
             WHERE c.archive_key = ANY($1::text[]) AND c.updated_at_ms > $2`,
            [changedArchiveKeys, since]
          ),
        ]);

        const keysWithStructuralChange = new Set<string>();
        for (const s of changedServicesRes.rows) {
          if (s.deleted_at_ms) keysWithStructuralChange.add(s.archive_key);
        }

        const cellsByArchive = new Map<string, typeof changedCellsRes.rows>();
        for (const c of changedCellsRes.rows) {
          const arr = cellsByArchive.get(c.archive_key) || [];
          arr.push(c);
          cellsByArchive.set(c.archive_key, arr);
        }

        const fallbackKeys: string[] = [];
        for (const meta of archiveMetaRes.rows) {
          const cellsForKey = cellsByArchive.get(meta.archive_key) || [];
          if (
            keysWithStructuralChange.has(meta.archive_key) ||
            cellsForKey.length === 0 ||
            cellsForKey.length > 400
          ) {
            fallbackKeys.push(meta.archive_key);
          } else {
            reportCellChangesOut.push({
              archiveKey: meta.archive_key,
              year: Number(meta.year),
              monthKey: meta.month_key,
              updatedAtMs: Number(meta.updated_at_ms || 0),
              cells: cellsForKey.map((c) => ({
                serviceId: c.service_id,
                category: c.category,
                name: c.name,
                day: Number(c.day),
                bh: c.bh === "LT" ? "LT" : Number(c.bh || 0),
                nd: c.nd === "LT" ? "LT" : Number(c.nd || 0),
                isManual: Boolean(c.is_manual),
                manualBy: c.manual_by,
                manualAt: c.manual_at,
              })),
            });
          }
        }

        if (fallbackKeys.length > 0) {
          const fallbackRes = await pool.query<{
            archive_key: string;
            year: number;
            month_key: string;
            items: unknown[];
            updated_at_ms: string;
          }>(
            `SELECT archive_key, year, month_key, items, updated_at_ms::text
             FROM app_report_archives
             WHERE archive_key = ANY($1::text[])`,
            [fallbackKeys]
          );
          reportArchivesOut = fallbackRes.rows.map((r) => ({
            archiveKey: r.archive_key,
            year: Number(r.year),
            monthKey: r.month_key,
            items: deduplicateReportArchiveRecords(r.items),
            updatedAtMs: Number(r.updated_at_ms || 0),
          }));
        }
      }

      const entityChanges = entitiesRes.rows
        .filter((r) => ALLOWED_CLOUD_BUCKETS.has(r.entity_type))
        .map((r) => {
          const scrubbed = r.deleted_at_ms
            ? null
            : scrubBucketItemsForClient(r.entity_type, [r.data || {}], viewerIsAdmin)[0] || null;
          return {
            entityType: r.entity_type,
            id: r.entity_id,
            version: Number(r.version || 1),
            updatedAtMs: Number(r.updated_at_ms || 0),
            deletedAtMs: r.deleted_at_ms ? Number(r.deleted_at_ms) : null,
            record: scrubbed,
          };
        });

      const preferences: Record<string, unknown> = {};
      for (const p of prefsRes.rows) {
        preferences[p.pref_key] = p.value;
      }

      const reminderLogs: Array<{
        scope: "task" | "equipment";
        targetId: string;
        lastRemindedAt: string;
        count: number;
        channel?: string;
      }> = [];
      for (const r of remindersRes.rows) {
        if (r.scope === "task" || r.scope === "equipment") {
          reminderLogs.push({
            scope: r.scope,
            targetId: r.target_id,
            lastRemindedAt: r.last_reminded_at,
            count: Number(r.count || 1),
            channel: r.channel || undefined,
          });
        }
      }

      const nowMs = Date.now();
      serverReadCache.setWatermark(nowMs);
      dataTransferMonitor.recordDbRead({
        operation: "v2_changes:poll",
        cacheHit: false,
        estimatedBytes:
          estimateJsonBytes(entityChanges) +
          estimateJsonBytes(reportArchivesOut) +
          estimateJsonBytes(reportCellChangesOut) +
          estimateJsonBytes(preferences) +
          estimateJsonBytes(reminderLogs),
        rowsReturned:
          entitiesRes.rows.length +
          archiveMetaRes.rows.length +
          prefsRes.rows.length +
          remindersRes.rows.length,
      });

      res.json({
        success: true,
        entities: entityChanges,
        reportArchives: reportArchivesOut,
        reportCellChanges: reportCellChangesOut,
        preferences,
        reminderLogs,
        serverTimeMs: nowMs,
      });
    } catch (err: any) {
      console.error("[PostgresSync] /api/v2/changes error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Lỗi kiểm tra thay đổi từ PostgreSQL."),
      });
    }
  });

  // 12. V2 Atomic Row-Level Transactional Mutations (supports cross-entity batch + row version lock)
  app.post("/api/v2/mutations", requirePgAuth, async (req: AuthedRequest, res) => {
    const rawOps = Array.isArray(req.body?.operations) ? req.body.operations : [];
    if (rawOps.length === 0) {
      return res.json({ success: true, results: [], serverTimeMs: Date.now() });
    }
    if (rawOps.length > 1000) {
      return res.status(400).json({
        success: false,
        error: "Số lượng thao tác trong một giao dịch vượt quá giới hạn (tối đa 1000).",
      });
    }

    interface ParsedOp {
      entityType: string;
      op: "upsert" | "delete";
      id: string;
      record?: Record<string, unknown>;
      expectedVersion: number;
    }

    const ops: ParsedOp[] = [];
    for (const rawOp of rawOps) {
      if (!rawOp || typeof rawOp !== "object") continue;
      const entityType = String(rawOp.entityType || "").trim();
      const op = rawOp.op === "delete" ? "delete" : "upsert";
      if (!ALLOWED_CLOUD_BUCKETS.has(entityType)) {
        return res.status(400).json({
          success: false,
          error: `Loại dữ liệu "${entityType}" không hợp lệ.`,
        });
      }
      const record =
        rawOp.record && typeof rawOp.record === "object" && !Array.isArray(rawOp.record)
          ? { ...(rawOp.record as Record<string, unknown>) }
          : undefined;
      if (record) delete record.rawFileData;

      const id = String(
        rawOp.id || (record ? extractEntityRecordId(entityType, record, 0) : "")
      ).trim();
      if (!id) {
        return res.status(400).json({
          success: false,
          error: `Thiếu định danh bản ghi cho "${entityType}".`,
        });
      }
      if (op === "upsert" && !record) {
        return res.status(400).json({
          success: false,
          error: `Thiếu nội dung bản ghi cho thao tác cập nhật "${entityType}/${id}".`,
        });
      }
      ops.push({
        entityType,
        op,
        id,
        record,
        expectedVersion: Math.max(0, Number(rawOp.expectedVersion || 0) || 0),
      });
    }

    const pool = getPool()!;
    await ensureSchema(pool);
    const session = req.pgSession!;
    const { actorAccess } = await resolveServerRbacContext(pool, session);
    const actorIsAdmin = Boolean(actorAccess.isSystemAdmin);
    const nowMs = Date.now();

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Group touched RBAC buckets & verify per-bucket RBAC on projected candidate lists before mutating
      const touchedTypes = Array.from(new Set(ops.map((o) => o.entityType)));
      const rbacTouchedTypes = touchedTypes.filter((t) => RBAC_GUARDED_BUCKETS.has(t));

      for (const bucketKey of rbacTouchedTypes) {
        const currentRowsRes = await client.query<{
          entity_id: string;
          data: Record<string, unknown>;
        }>(
          `SELECT entity_id, data FROM his_entities WHERE entity_type = $1 AND deleted_at_ms IS NULL ORDER BY sort_order ASC, updated_at_ms DESC`,
          [bucketKey]
        );
        const candidateMap = new Map<string, Record<string, unknown>>();
        for (const row of currentRowsRes.rows) {
          candidateMap.set(row.entity_id, row.data);
        }
        for (const op of ops) {
          if (op.entityType !== bucketKey) continue;
          if (op.op === "delete") {
            candidateMap.delete(op.id);
          } else if (op.record) {
            candidateMap.set(op.id, op.record);
          }
        }
        const rbacCheck = await enforceServerBucketRbac(
          pool,
          session,
          bucketKey,
          Array.from(candidateMap.values())
        );
        if (rbacCheck.allowed === false) {
          await client.query("ROLLBACK");
          return res.status(rbacCheck.status).json({
            success: false,
            error: rbacCheck.error,
          });
        }
      }

      const conflicts: Array<{
        entityType: string;
        id: string;
        serverVersion: number;
        deletedAtMs: number | null;
        serverRecord: Record<string, unknown> | null;
      }> = [];
      const results: Array<{
        entityType: string;
        id: string;
        op: "upsert" | "delete";
        version: number;
        updatedAtMs: number;
        deletedAtMs: number | null;
        record: Record<string, unknown> | null;
      }> = [];

      for (const itemOp of ops) {
        const existingRes = await client.query<{
          data: Record<string, unknown>;
          version: number;
          sort_order: number;
          deleted_at_ms: string | null;
        }>(
          `SELECT data, version, sort_order, deleted_at_ms::text
           FROM his_entities
           WHERE entity_type = $1 AND entity_id = $2
           FOR UPDATE`,
          [itemOp.entityType, itemOp.id]
        );
        const existingRow = existingRes.rows[0];
        const currentVersion = existingRow ? Number(existingRow.version || 1) : 0;

        if (
          existingRow &&
          itemOp.expectedVersion > 0 &&
          currentVersion > itemOp.expectedVersion &&
          !APPEND_MERGE_BUCKETS.has(itemOp.entityType)
        ) {
          conflicts.push({
            entityType: itemOp.entityType,
            id: itemOp.id,
            serverVersion: currentVersion,
            deletedAtMs: existingRow.deleted_at_ms ? Number(existingRow.deleted_at_ms) : null,
            serverRecord: existingRow.deleted_at_ms
              ? null
              : scrubBucketItemsForClient(itemOp.entityType, [existingRow.data], actorIsAdmin)[0] ||
                null,
          });
          continue;
        }

        if (itemOp.op === "delete") {
          const nextVer = existingRow ? currentVersion + 1 : 1;
          if (existingRow) {
            await client.query(
              `UPDATE his_entities
               SET deleted_at_ms = $3, updated_at_ms = $3, version = $4,
                   updated_by_id = $5, updated_by_name = $6, updated_at = NOW()
               WHERE entity_type = $1 AND entity_id = $2`,
              [itemOp.entityType, itemOp.id, nowMs, nextVer, session.userId, session.name]
            );
          } else {
            await client.query(
              `INSERT INTO his_entities (
                 entity_type, entity_id, sort_order, data, version,
                 updated_by_id, updated_by_name, updated_at_ms, deleted_at_ms, updated_at
               )
               VALUES ($1, $2, 0, '{}'::jsonb, 1, $3, $4, $5, $5, NOW())`,
              [itemOp.entityType, itemOp.id, session.userId, session.name, nowMs]
            );
          }
          results.push({
            entityType: itemOp.entityType,
            id: itemOp.id,
            op: "delete",
            version: nextVer,
            updatedAtMs: nowMs,
            deletedAtMs: nowMs,
            record: null,
          });
          continue;
        }

        // Upsert
        const reconciledList = reconcileSensitiveBucketOnSave(
          itemOp.entityType,
          [itemOp.record!],
          existingRow?.data ? [existingRow.data] : [],
          actorIsAdmin
        );
        const safeRecord = reconciledList[0] || itemOp.record!;
        const sortOrder =
          existingRow && Number.isFinite(existingRow.sort_order)
            ? existingRow.sort_order
            : itemOp.entityType === "notifications" ||
                itemOp.entityType === "audit_logs" ||
                itemOp.entityType === "sync_history" ||
                itemOp.entityType === "announcements"
              ? -Math.floor(nowMs / 1000)
              : 1000;

        const upsertRes = await client.query<{ version: number }>(
          `INSERT INTO his_entities (
             entity_type, entity_id, sort_order, data, version,
             updated_by_id, updated_by_name, updated_at_ms, deleted_at_ms, updated_at
           )
           VALUES ($1, $2, $3, $4::jsonb, 1, $5, $6, $7, NULL, NOW())
           ON CONFLICT (entity_type, entity_id)
           DO UPDATE SET
             data = EXCLUDED.data,
             version = his_entities.version + 1,
             updated_by_id = EXCLUDED.updated_by_id,
             updated_by_name = EXCLUDED.updated_by_name,
             updated_at_ms = EXCLUDED.updated_at_ms,
             deleted_at_ms = NULL,
             updated_at = NOW()
           RETURNING version`,
          [
            itemOp.entityType,
            itemOp.id,
            sortOrder,
            JSON.stringify(safeRecord),
            session.userId,
            session.name,
            nowMs,
          ]
        );
        const savedVersion = Number(upsertRes.rows[0]?.version || currentVersion + 1);
        const scrubbed =
          scrubBucketItemsForClient(itemOp.entityType, [safeRecord], actorIsAdmin)[0] ||
          safeRecord;
        results.push({
          entityType: itemOp.entityType,
          id: itemOp.id,
          op: "upsert",
          version: savedVersion,
          updatedAtMs: nowMs,
          deletedAtMs: null,
          record: scrubbed,
        });
      }

      if (conflicts.length > 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          success: false,
          conflict: true,
          error:
            "Bản ghi bạn đang sửa vừa được người khác cập nhật trước đó. Hệ thống đã tải phiên bản mới nhất.",
          conflicts,
        });
      }

      for (const bucketKey of touchedTypes) {
        await rebuildAppBucketProjectionInTx(
          client,
          bucketKey,
          session.userId,
          session.name,
          nowMs
        );
      }

      await client.query("COMMIT");

      if (touchedTypes.includes("users") || touchedTypes.includes("staff_profiles")) {
        const [{ users }, staffProfiles] = await Promise.all([
          getStoredUsers(pool),
          getStoredStaffProfiles(pool),
        ]);
        const blockedUserIds: string[] = [];
        for (const op of ops) {
          if (op.entityType === "users" && op.op === "delete" && op.id) {
            blockedUserIds.push(op.id);
          }
        }
        for (const u of users) {
          if (
            isUserAccountBlockedOrResigned(
              { id: u.id, name: u.name, role: u.role as User["role"], status: typeof u.status === "string" ? u.status : undefined },
              staffProfiles
            )
          ) {
            blockedUserIds.push(u.id);
          }
        }
        if (blockedUserIds.length > 0) {
          await revokeUserSessionsInDb(pool, blockedUserIds);
          blockedUserIds.forEach((uid) => closeActiveStreamsForUser(uid));
        }
      }

      res.json({
        success: true,
        results,
        serverTimeMs: nowMs,
      });

      broadcastPostgresChange(pool, {
        type: "entities",
        key: touchedTypes.join(","),
        entityTypes: touchedTypes,
        updatedAtMs: nowMs,
        actorId: session.userId,
      });
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[PostgresSync] /api/v2/mutations error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể ghi giao dịch dữ liệu vào PostgreSQL."),
      });
    } finally {
      client.release();
    }
  });

  // 13. V2 Cell-Level Report Archive Update (avoids whole-month overwrites across browsers)
  app.put("/api/v2/reports/:archiveKey/cells", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const archiveKey = String(req.params.archiveKey || "").trim();
      if (!ARCHIVE_KEY_REGEX.test(archiveKey)) {
        return res.status(400).json({ success: false, error: "Archive key không hợp lệ." });
      }
      const year = Number(req.body?.year);
      const monthKey = String(req.body?.monthKey || "").trim().slice(0, 24);
      const rawCells = Array.isArray(req.body?.cells) ? req.body.cells : [];
      if (!Number.isInteger(year) || year < 1900 || year > 2100 || !monthKey) {
        return res.status(400).json({ success: false, error: "Thông tin năm/tháng không hợp lệ." });
      }
      const cells: CellUpdateInput[] = rawCells
        .filter((c: unknown): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
        .slice(0, 1500)
        .map((c) => ({
          serviceId: String(c.serviceId || "").trim().slice(0, 120),
          category: String(c.category || "Khác").trim().slice(0, 120) || "Khác",
          name: String(c.name || "").trim().slice(0, 200),
          sortOrder: typeof c.sortOrder === "number" && Number.isFinite(c.sortOrder) ? c.sortOrder : undefined,
          day: Number(c.day),
          bh: sanitizeReportCellValue(c.bh),
          nd: sanitizeReportCellValue(c.nd),
          isManual: Boolean(c.isManual),
          manualBy: typeof c.manualBy === "string" ? c.manualBy.trim().slice(0, 120) : undefined,
          manualAt: typeof c.manualAt === "string" ? c.manualAt.trim().slice(0, 48) : undefined,
          forceOverwrite: Boolean(c.forceOverwrite),
        }))
        .filter((c) => c.serviceId && Number.isInteger(c.day) && c.day >= 1 && c.day <= 31);

      const pool = getPool()!;
      await ensureSchema(pool);
      const session = req.pgSession!;
      const { actorAccess, matchedDbUser } = await resolveServerRbacContext(pool, session);
      const reportRbac = evaluateReportArchiveWritePolicy(actorAccess, matchedDbUser);
      if (reportRbac.allowed === false) {
        return res.status(reportRbac.status).json({
          success: false,
          error: reportRbac.error,
        });
      }
      const nowMs = Date.now();
      const client = await pool.connect();
      let updatedItems: Record<string, unknown>[] = [];
      try {
        await client.query("BEGIN");
        updatedItems = await upsertReportCellsAndRebuildArchiveInTx(client, {
          archiveKey,
          year,
          monthKey,
          cells,
          actorId: session.userId,
          actorName: session.name,
          nowMs,
        });
        await client.query("COMMIT");
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }

      const minimal = String(req.query.minimal || "") === "1";
      res.json({
        success: true,
        archiveKey,
        ...(minimal ? {} : { items: updatedItems }),
        updatedAtMs: nowMs,
      });

      broadcastPostgresChange(pool, {
        type: "report_archive",
        key: archiveKey,
        updatedAtMs: nowMs,
        actorId: session.userId,
        meta: { deltaMode: "cells", cellCount: String(cells.length) },
      });
    } catch (err: any) {
      console.error("[PostgresSync] PUT /api/v2/reports cells error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể lưu ô số liệu báo cáo."),
      });
    }
  });

  // 14. User Preferences & Global App UI Config (replaces client-only localStorage settings)
  const ALLOWED_PREF_KEYS = new Set<string>([
    "quick_access_pins",
    "pinned_clinical_services",
    "recent_searches",
    "theme_mode",
    "font_scale",
    "known_report_years",
    "auto_lock_idle",
  ]);
  const GLOBAL_PREF_KEYS = new Set<string>(["known_report_years"]);

  app.get("/api/v2/preferences", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const pool = getPool()!;
      await ensureSchema(pool);
      const session = req.pgSession!;
      const rowsRes = await pool.query<{ pref_key: string; value: unknown; updated_at_ms: string }>(
        `SELECT pref_key, value, updated_at_ms::text
         FROM his_user_preferences
         WHERE user_id = $1 OR user_id = '__global__'`,
        [session.userId]
      );
      const preferences: Record<string, unknown> = {};
      for (const r of rowsRes.rows) {
        preferences[r.pref_key] = r.value;
      }
      res.json({ success: true, preferences });
    } catch (err: any) {
      res.status(500).json({ success: false, error: sanitizePublicServerError(err, "Lỗi tải tùy chọn người dùng.") });
    }
  });

  app.put("/api/v2/preferences/:prefKey", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const prefKey = String(req.params.prefKey || "").trim();
      if (!ALLOWED_PREF_KEYS.has(prefKey)) {
        return res.status(400).json({ success: false, error: "Preference key không hợp lệ." });
      }
      const validated = validatePreferenceValue(prefKey, req.body?.value);
      if (validated.valid === false) {
        return res.status(400).json({ success: false, error: validated.error });
      }
      const pool = getPool()!;
      await ensureSchema(pool);
      const session = req.pgSession!;
      const isGlobalPref = GLOBAL_PREF_KEYS.has(prefKey);
      if (isGlobalPref) {
        const { actorAccess, matchedDbUser } = await resolveServerRbacContext(pool, session);
        const globalWritePolicy = evaluateReportArchiveWritePolicy(actorAccess, matchedDbUser);
        if (globalWritePolicy.allowed === false) {
          return res.status(403).json({
            success: false,
            error: "Chỉ Quản trị viên hoặc Quản lý khoa/bộ phận/phòng mới có quyền cập nhật tùy chọn dùng chung toàn khoa.",
          });
        }
      }
      const targetUserId = isGlobalPref ? "__global__" : session.userId;
      const value = validated.value;
      const nowMs = Date.now();

      await pool.query(
        `INSERT INTO his_user_preferences (user_id, pref_key, value, updated_at_ms, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, NOW())
         ON CONFLICT (user_id, pref_key)
         DO UPDATE SET value = EXCLUDED.value, updated_at_ms = EXCLUDED.updated_at_ms, updated_at = NOW()`,
        [targetUserId, prefKey, JSON.stringify(value), nowMs]
      );

      res.json({ success: true, prefKey, value, updatedAtMs: nowMs });
      broadcastPostgresChange(pool, {
        type: "preferences",
        key: prefKey,
        updatedAtMs: nowMs,
        actorId: session.userId,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: sanitizePublicServerError(err, "Lỗi lưu tùy chọn người dùng.") });
    }
  });

  // 15. Reminder Logs Sync (replaces localStorage operationalAlerts logs)
  app.get("/api/v2/reminders", requirePgAuth, async (_req: AuthedRequest, res) => {
    try {
      const pool = getPool()!;
      await ensureSchema(pool);
      const rowsRes = await pool.query<{
        scope: string;
        target_id: string;
        last_reminded_at: string;
        count: number;
        channel: string | null;
      }>(`SELECT scope, target_id, last_reminded_at, count, channel FROM his_reminder_logs`);
      const task: Record<string, { lastRemindedAt: string; count: number; channel?: string }> = {};
      const equipment: Record<string, { lastRemindedAt: string; count: number; channel?: string }> = {};
      for (const r of rowsRes.rows) {
        const entry = {
          lastRemindedAt: r.last_reminded_at,
          count: Number(r.count || 1),
          channel: r.channel || undefined,
        };
        if (r.scope === "task") task[r.target_id] = entry;
        else if (r.scope === "equipment") equipment[r.target_id] = entry;
      }
      res.json({ success: true, task, equipment });
    } catch (err: any) {
      res.status(500).json({ success: false, error: sanitizePublicServerError(err, "Lỗi tải nhật ký nhắc nhở.") });
    }
  });

  app.post("/api/v2/reminders", requirePgAuth, async (req: AuthedRequest, res) => {
    try {
      const scope = req.body?.scope === "equipment" ? "equipment" : req.body?.scope === "task" ? "task" : "";
      const targetId = String(req.body?.targetId || "").trim().slice(0, 120);
      const rawTimestamp = String(req.body?.lastRemindedAt || "").trim().slice(0, 48);
      const parsedTs = rawTimestamp ? Date.parse(rawTimestamp) : NaN;
      const lastRemindedAt = Number.isFinite(parsedTs)
        ? new Date(parsedTs).toISOString()
        : new Date().toISOString();
      const channel =
        typeof req.body?.channel === "string"
          ? req.body.channel.replace(/[\r\n\0<>]+/g, "").trim().slice(0, 40) || null
          : null;
      if (!scope || !targetId || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(targetId)) {
        return res.status(400).json({ success: false, error: "Thông tin scope hoặc targetId nhắc nhở không hợp lệ." });
      }
      const pool = getPool()!;
      await ensureSchema(pool);
      const session = req.pgSession!;
      const nowMs = Date.now();
      const upsertRes = await pool.query<{ count: number }>(
        `INSERT INTO his_reminder_logs (scope, target_id, last_reminded_at, count, channel, reminded_by_id, updated_at_ms)
         VALUES ($1, $2, $3, 1, $4, $5, $6)
         ON CONFLICT (scope, target_id)
         DO UPDATE SET
           last_reminded_at = EXCLUDED.last_reminded_at,
           count = his_reminder_logs.count + 1,
           channel = COALESCE(EXCLUDED.channel, his_reminder_logs.channel),
           reminded_by_id = EXCLUDED.reminded_by_id,
           updated_at_ms = EXCLUDED.updated_at_ms
         RETURNING count`,
        [scope, targetId, lastRemindedAt, channel, session.userId, nowMs]
      );
      const count = Number(upsertRes.rows[0]?.count || 1);
      res.json({ success: true, scope, targetId, lastRemindedAt, count, channel });
      broadcastPostgresChange(pool, {
        type: "reminders",
        key: `${scope}:${targetId}`,
        updatedAtMs: nowMs,
        actorId: session.userId,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: sanitizePublicServerError(err, "Lỗi lưu nhật ký nhắc nhở.") });
    }
  });

  // 16. Server File Upload & Download (supports Chat Attachments & Documents across devices)
  app.post("/api/files/upload", requireAppAuth, async (req, res) => {
    try {
      const pool = getPool();
      if (pool) await ensureSchema(pool);
      const session = (req as AuthedRequest).pgSession;

      const validated = validateUploadFileInput({
        filename: req.body?.filename,
        mimeType: req.body?.mimeType,
        scope: req.body?.scope,
        dataBase64: req.body?.dataBase64,
      });
      if (validated.valid === false) {
        return res.status(validated.status).json({
          success: false,
          error: validated.error,
        });
      }

      const meta = await saveFileBlobToDb(pool, memoryFileBlobFallback, {
        filename: validated.filename,
        mimeType: validated.mimeType,
        content: validated.content,
        uploaderId: session?.userId,
        uploaderName: session?.name,
        scope: validated.scope,
      });

      res.json({
        success: true,
        file: {
          id: meta.id,
          filename: meta.filename,
          mimeType: meta.mimeType,
          sizeBytes: meta.sizeBytes,
          sha256: meta.sha256,
          url: `/api/files/${meta.id}`,
          createdAtMs: meta.createdAtMs,
        },
      });
    } catch (err: any) {
      console.error("[PostgresSync] File upload error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể lưu tệp lên máy chủ."),
      });
    }
  });

  app.get("/api/files/:id", requireAppAuth, async (req, res) => {
    try {
      const fileId = String(req.params.id || "").trim();
      if (!fileId || !/^[a-zA-Z0-9_-]{4,80}$/.test(fileId)) {
        return res.status(400).json({ success: false, error: "Mã tệp không hợp lệ." });
      }
      const pool = getPool();
      if (pool) await ensureSchema(pool);
      const found = await loadFileBlobFromDb(pool, memoryFileBlobFallback, fileId);
      if (!found) {
        return res.status(404).json({ success: false, error: "Không tìm thấy tệp trên máy chủ." });
      }

      const { meta, content } = found;
      if (pool) {
        const session = (req as AuthedRequest).pgSession;
        if (!session) {
          return res.status(401).json({ success: false, error: "Cần đăng nhập để truy cập tệp." });
        }
        const actorCtx = await resolveServerRbacContext(pool, session);
        const accessCheck = evaluateFileBlobAccessPolicy({
          scope: meta.scope,
          uploaderId: meta.uploaderId,
          actorUserId: actorCtx.actorAccess.userId || session.userId,
          actorStatus: actorCtx.matchedDbUser?.status,
          actorIsSystemAdmin: actorCtx.actorAccess.isSystemAdmin,
          actorIsDepartmentWide: actorCtx.actorAccess.isDepartmentWide,
        });
        if (accessCheck.allowed === false) {
          return res.status(accessCheck.status).json({
            success: false,
            error: accessCheck.error,
          });
        }
      }

      const forceDownload = req.query.download === "1" || req.query.download === "true";
      const headers = resolveFileDownloadHeaders({
        filename: meta.filename,
        mimeType: meta.mimeType,
        forceDownload,
      });

      for (const [k, v] of Object.entries(headers)) {
        res.setHeader(k, v);
      }
      res.send(content);
    } catch (err: any) {
      console.error("[PostgresSync] File download error:", err);
      res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể tải tệp từ máy chủ."),
      });
    }
  });

  // 17. Admin-Only Data Transfer & Cache Telemetry Routes
  app.get("/api/admin/data-transfer-stats", requireAdminAuth, (_req, res) => {
    res.json({
      success: true,
      hasDatabaseUrl: isPostgresConfigured(),
      stats: dataTransferMonitor.getSnapshot(),
      cacheWatermark: serverReadCache.getWatermark(),
      cacheRevision: serverReadCache.getRevision(),
    });
  });

  app.post("/api/admin/data-transfer-stats/reset", requireAdminAuth, (_req, res) => {
    dataTransferMonitor.reset();
    res.json({
      success: true,
      stats: dataTransferMonitor.getSnapshot(),
    });
  });

  // 18. Admin-Only Dual-Database Failover & Safe Sync Routes (Neon Primary <-> Supabase Fallback)
  const buildFailoverStatusPayload = () => {
    const primaryConn = getExternalDatabaseUrl();
    const fallbackConn = getFallbackDatabaseUrl();
    const quotaState = getPostgresQuotaCircuitState();
    const awaitingReview = Boolean(
      activeDbRole === "fallback" &&
      primaryConn &&
      fallbackConn &&
      recoveredDetectedAtMs &&
      pendingFallbackSyncToPrimary
    );
    const bannerDismissed = Boolean(
      recoveryDismissedAtMs &&
      recoveredDetectedAtMs &&
      recoveryDismissedAtMs >= recoveredDetectedAtMs
    );
    return {
      mode: dbSwitchMode,
      activeDbRole,
      haState: dbFailoverController.getState(),
      singleWriterDb: dbFailoverController.getSingleWriterDb(),
      failoverEngine: dbFailoverController.getSnapshot(),
      recovery: { ...recoveryStatus },
      primary: summarizeDbEndpoint(primaryConn),
      fallback: summarizeDbEndpoint(fallbackConn),
      primaryQuotaBlocked: quotaState.open,
      primaryRetryAfterMs: quotaState.retryAfterMs,
      lastFailoverAtMs,
      lastFailoverReason,
      pendingSyncToPrimary: pendingFallbackSyncToPrimary,
      lastFallbackWriteMs,
      lastFallbackWriteGroup,
      primaryRecoveredAwaitingReview: awaitingReview,
      recoveryBannerVisible: awaitingReview && !bannerDismissed,
      recoveredDetectedAtMs,
      recoveredCheck,
      recoveryDismissedAtMs,
      syncInProgress: activeSyncInProgress,
      lastSyncReport,
      availableGroups: SYNC_DATA_GROUPS.map((g) => ({
        id: g.id,
        label: g.label,
        description: g.description,
        defaultStrategy: g.defaultStrategy,
        allowedStrategies: g.allowedStrategies,
        supportsMonthSelection: g.supportsMonthSelection,
        sensitiveGroup: Boolean(g.sensitiveGroup),
      })),
    };
  };

  const resolveSyncActor = async (req: Request): Promise<{ id: string; name: string }> => {
    const session = (req as AuthedRequest).pgSession;
    if (session?.userId) {
      return {
        id: session.userId,
        name: session.name || session.userId,
      };
    }
    return { id: "ADMIN", name: "Quản trị viên" };
  };

  const resolvePoolsForDirection = (rawDir: unknown) => {
    const dirStr = String(rawDir || "fallback_to_primary").trim();
    if (dirStr !== "fallback_to_primary" && dirStr !== "primary_to_fallback") {
      return null;
    }
    const direction: DbSyncDirection = dirStr;
    const pPool = getPrimaryPool();
    const fbPool = getFallbackPool();
    if (!pPool || !fbPool) {
      return { direction, pPool, fbPool, sourcePool: null, targetPool: null, targetRole: "primary" as const };
    }
    return {
      direction,
      pPool,
      fbPool,
      sourcePool: direction === "fallback_to_primary" ? fbPool : pPool,
      targetPool: direction === "fallback_to_primary" ? pPool : fbPool,
      targetRole: direction === "fallback_to_primary" ? ("primary" as const) : ("fallback" as const),
    };
  };

  app.get("/api/admin/db-failover/status", requireAdminAuth, async (_req, res) => {
    const active = getPool();
    if (active) await hydrateSyncStateFromPool(active);
    res.json({
      success: true,
      ...buildFailoverStatusPayload(),
    });
  });

  app.get("/api/admin/db-sync/status", requireAdminAuth, async (_req, res) => {
    const active = getPool();
    if (active) await hydrateSyncStateFromPool(active);
    res.json({
      success: true,
      ...buildFailoverStatusPayload(),
    });
  });

  app.post("/api/admin/db-failover/probe-primary", requireAdminAuth, async (_req, res) => {
    const result = await probePrimaryAndRecoverIfReady("admin_manual_probe");
    res.json({
      success: result.primaryReachable,
      ...result,
      status: buildFailoverStatusPayload(),
    });
  });

  app.post("/api/admin/db-failover/health-check", requireAdminAuth, async (_req, res) => {
    const check = await dbFailoverController.runHealthCheckCycle("admin_manual_health_check");
    res.json({
      success: true,
      ...check,
      status: buildFailoverStatusPayload(),
    });
  });

  app.get("/api/admin/db-failover/events", requireAdminAuth, (_req, res) => {
    const snap = dbFailoverController.getSnapshot();
    res.json({
      success: true,
      haState: snap.haState,
      singleWriterDb: snap.singleWriterDb,
      consecutivePrimaryFailures: snap.consecutivePrimaryFailures,
      consecutivePrimaryHealthy: snap.consecutivePrimaryHealthy,
      standbyDwellRemainingMs: snap.standbyDwellRemainingMs,
      events: snap.recentEvents,
    });
  });

  // ========================================================================
  // 20. STAGE 4: AUTOMATIC RECOVERY, FAILBACK & CONFLICT QUEUE
  // ========================================================================

  app.get("/api/admin/db-sync/recovery/status", requireAdminAuth, async (_req, res) => {
    try {
      const fb = getFallbackPool();
      const openConflictsCount = fb ? await countOpenConflicts(fb).catch(() => 0) : 0;
      return res.json({
        success: true,
        haState: dbFailoverController.getState(),
        singleWriterDb: dbFailoverController.getSingleWriterDb(),
        pendingFallbackSync: pendingFallbackSyncToPrimary,
        openConflictsCount,
        recovery: { ...recoveryStatus, policy: failbackConflictPolicy },
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể đọc trạng thái khôi phục."),
      });
    }
  });

  app.post("/api/admin/db-sync/recovery/policy", requireAdminAuth, async (req, res) => {
    try {
      const raw = String(req.body?.policy || "").trim();
      if (raw !== "auto_when_clean" && raw !== "always_confirm") {
        return res.status(400).json({
          success: false,
          error: "Chính sách không hợp lệ (chỉ chấp nhận auto_when_clean hoặc always_confirm).",
        });
      }
      failbackConflictPolicy = raw;
      recoveryStatus.policy = raw;
      const pPool = getPrimaryPool();
      const fbPool = getFallbackPool();
      await Promise.all([
        pPool ? savePersistedSyncState(pPool, { failbackConflictPolicy: raw }).catch(() => {}) : null,
        fbPool ? savePersistedSyncState(fbPool, { failbackConflictPolicy: raw }).catch(() => {}) : null,
      ]);
      return res.json({ success: true, policy: failbackConflictPolicy });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể lưu chính sách khôi phục."),
      });
    }
  });

  app.post("/api/admin/db-sync/recovery/run", requireAdminAuth, async (req, res) => {
    try {
      const actor = await resolveSyncActor(req);
      const allowAutoSwitchBack = req.body?.allowAutoSwitchBack !== false;
      const allowRowCountDriftOverride = Boolean(req.body?.allowRowCountDriftOverride);
      const rawPolicy = String(req.body?.policy || "").trim();
      const policyOverride =
        rawPolicy === "auto_when_clean" || rawPolicy === "always_confirm"
          ? (rawPolicy as FailbackConflictPolicy)
          : undefined;
      const result = await executeVerifiedRecovery("admin_manual_recovery", {
        actor,
        allowAutoSwitchBack,
        allowRowCountDriftOverride,
        policyOverride,
      });
      return res.status(result.success ? 200 : 409).json({
        ...result,
        status: buildFailoverStatusPayload(),
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể chạy quy trình khôi phục về Neon."),
      });
    }
  });

  app.get("/api/admin/db-sync/conflicts", requireAdminAuth, async (req, res) => {
    try {
      const fb = getFallbackPool();
      if (!fb) {
        return res.json({ success: true, openConflictsCount: 0, conflicts: [] });
      }
      await ensureConflictTable(fb);
      const rawStatus = String(req.query.status || "open").trim();
      const allowed = new Set(["open", "resolved_source", "resolved_target", "resolved_skipped", "all"]);
      const status = (allowed.has(rawStatus) ? rawStatus : "open") as SyncConflictStatus | "all";
      const limit = Number(req.query.limit || 50);
      const [conflicts, openConflictsCount] = await Promise.all([
        listSyncConflicts(fb, { status, limit }),
        countOpenConflicts(fb),
      ]);
      return res.json({ success: true, openConflictsCount, conflicts });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể tải danh sách xung đột dữ liệu."),
      });
    }
  });

  app.post("/api/admin/db-sync/conflicts/:id/resolve", requireAdminAuth, async (req, res) => {
    const fb = getFallbackPool();
    if (!fb) {
      return res.status(400).json({ success: false, error: "Chưa cấu hình Supabase." });
    }
    const conflictId = String(req.params.id || "").trim();
    const choice = String(req.body?.choice || "").trim();
    if (choice !== "source" && choice !== "target" && choice !== "skip") {
      return res.status(400).json({
        success: false,
        error: "Lựa chọn xử lý không hợp lệ (source, target hoặc skip).",
      });
    }
    const actor = await resolveSyncActor(req);
    const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 300) : undefined;
    const outcome = await resolveSyncConflict(fb, getPrimaryPool(), conflictId, choice, actor, note);
    if (!outcome.success) {
      return res.status(400).json(outcome);
    }
    const openConflictsCount = await countOpenConflicts(fb);
    return res.json({ ...outcome, openConflictsCount });
  });

  app.post("/api/admin/db-sync/dismiss-recovery", requireAdminAuth, async (_req, res) => {
    recoveryDismissedAtMs = Date.now();
    const active = getFallbackPool() || getPool();
    if (active) {
      await savePersistedSyncState(active, { recoveryDismissedAtMs });
    }
    res.json({ success: true, status: buildFailoverStatusPayload() });
  });

  app.post("/api/admin/db-sync/inspect", requireAdminAuth, async (_req, res) => {
    const pPool = getPrimaryPool();
    const fbPool = getFallbackPool();
    const [primary, fallback] = await Promise.all([
      inspectDatabaseConnection(pPool, "primary", getExternalDatabaseUrl()),
      inspectDatabaseConnection(fbPool, "fallback", getFallbackDatabaseUrl()),
    ]);
    if (primary.reachable && primary.canRead) {
      clearPostgresQuotaCircuit();
      if (fbPool && pendingFallbackSyncToPrimary) {
        recoveredDetectedAtMs = recoveredDetectedAtMs || Date.now();
        recoveredCheck = primary;
        await savePersistedSyncState(fbPool, {
          pendingFallbackSync: true,
          recoveredDetectedAtMs,
          recoveredCheck: primary,
        });
      }
    }
    res.json({
      success: true,
      primary,
      fallback,
      status: buildFailoverStatusPayload(),
    });
  });

  app.post("/api/admin/db-sync/diff", requireAdminAuth, async (req, res) => {
    const resolved = resolvePoolsForDirection(req.body?.direction);
    if (!resolved) {
      return res.status(400).json({ success: false, error: "Hướng đối chiếu không hợp lệ." });
    }
    if (!resolved.sourcePool || !resolved.targetPool) {
      return res.status(400).json({
        success: false,
        error: "Cần cấu hình cả Neon (EXTERNAL_DATABASE_URL) và Supabase (SUPABASE_DATABASE_URL).",
      });
    }
    try {
      const lockOutcome = await withDbSyncAdvisoryLock(resolved.targetPool, async () => {
        await ensureAll24DomainTablesOnPool(resolved.sourcePool!);
        await ensureAll24DomainTablesOnPool(resolved.targetPool!);
        const srcSummary = summarizeDbEndpoint(
          resolved.direction === "fallback_to_primary"
            ? getFallbackDatabaseUrl()
            : getExternalDatabaseUrl()
        );
        const dstSummary = summarizeDbEndpoint(
          resolved.direction === "fallback_to_primary"
            ? getExternalDatabaseUrl()
            : getFallbackDatabaseUrl()
        );
        return buildDatabaseDiffReport(
          resolved.sourcePool!,
          resolved.targetPool!,
          resolved.direction,
          srcSummary.provider,
          dstSummary.provider
        );
      });
      if (lockOutcome.acquired === false) {
        return res.status(409).json({ success: false, error: (lockOutcome as { error: string }).error });
      }
      return res.json({
        success: true,
        diff: lockOutcome.result,
        status: buildFailoverStatusPayload(),
      });
    } catch (err: unknown) {
      const msg = isPostgresQuotaExceededError(err)
        ? POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI
        : sanitizePublicServerError(err as Error, "Không thể phân tích chênh lệch dữ liệu.");
      return res.status(500).json({ success: false, error: msg });
    }
  });

  app.post("/api/admin/db-sync/backup", requireAdminAuth, async (req, res) => {
    const resolved = resolvePoolsForDirection(req.body?.direction);
    if (!resolved) {
      return res.status(400).json({ success: false, error: "Hướng sao lưu không hợp lệ." });
    }
    if (!resolved.targetPool) {
      return res.status(400).json({ success: false, error: "Cơ sở dữ liệu đích chưa sẵn sàng." });
    }
    const rawOptions = Array.isArray(req.body?.groupOptions) ? req.body.groupOptions : [];
    const groupOptions: SyncGroupExecutionOption[] = rawOptions
      .filter((o: any) => o && typeof o.groupId === "string" && typeof o.strategy === "string")
      .map((o: any) => ({
        groupId: o.groupId as SyncGroupId,
        strategy: o.strategy as GroupSyncStrategy,
        ...(Array.isArray(o.selectedMonths)
          ? { selectedMonths: o.selectedMonths.map((m: unknown) => String(m)) }
          : {}),
      }));
    const effectiveOptions =
      groupOptions.length > 0
        ? groupOptions
        : SYNC_DATA_GROUPS.map((g) => ({ groupId: g.id, strategy: g.defaultStrategy }));
    const actor = await resolveSyncActor(req);

    try {
      const lockOutcome = await withDbSyncAdvisoryLock(resolved.targetPool, async () => {
        await ensureAll24DomainTablesOnPool(resolved.targetPool!);
        return createTargetSnapshot(
          resolved.targetPool!,
          resolved.targetRole,
          resolved.direction,
          effectiveOptions,
          actor
        );
      });
      if (lockOutcome.acquired === false) {
        return res.status(409).json({ success: false, error: (lockOutcome as { error: string }).error });
      }
      return res.json({ success: true, snapshot: lockOutcome.result });
    } catch (err: unknown) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err as Error, "Không thể tạo bản sao lưu trước đồng bộ."),
      });
    }
  });

  app.post("/api/admin/db-sync/execute", requireAdminAuth, async (req, res) => {
    const resolved = resolvePoolsForDirection(req.body?.direction);
    if (!resolved) {
      return res.status(400).json({ success: false, error: "Hướng đồng bộ không hợp lệ." });
    }
    if (!resolved.sourcePool || !resolved.targetPool) {
      return res.status(400).json({
        success: false,
        error: "Cần cấu hình cả Neon (EXTERNAL_DATABASE_URL) và Supabase (SUPABASE_DATABASE_URL).",
      });
    }

    const rawOptions = Array.isArray(req.body?.groupOptions) ? req.body.groupOptions : [];
    const allowedGroupIds = new Set<string>(SYNC_DATA_GROUPS.map((g) => g.id));
    const allowedStrategies = new Set<string>(["reconcile", "append_missing", "replace_all", "by_month", "skip"]);
    const groupOptions: SyncGroupExecutionOption[] = rawOptions
      .filter(
        (o: any) =>
          o &&
          allowedGroupIds.has(String(o.groupId || "")) &&
          allowedStrategies.has(String(o.strategy || ""))
      )
      .map((o: any) => ({
        groupId: String(o.groupId) as SyncGroupId,
        strategy: String(o.strategy) as GroupSyncStrategy,
        ...(Array.isArray(o.selectedMonths)
          ? { selectedMonths: o.selectedMonths.map((m: unknown) => String(m)).slice(0, 60) }
          : {}),
      }));

    if (groupOptions.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Vui lòng chọn ít nhất một nhóm dữ liệu để đồng bộ.",
      });
    }

    const rawOverrides =
      req.body?.resolutionOverrides && typeof req.body.resolutionOverrides === "object"
        ? (req.body.resolutionOverrides as Record<string, unknown>)
        : {};
    const resolutionOverrides: Record<string, ConflictResolutionChoice> = {};
    for (const [k, v] of Object.entries(rawOverrides)) {
      if (v === "source" || v === "target" || v === "skip") {
        resolutionOverrides[k] = v;
      }
    }

    const snapshotId = typeof req.body?.snapshotId === "string" && req.body.snapshotId.trim()
      ? req.body.snapshotId.trim()
      : null;
    const switchToPrimaryAfter = Boolean(req.body?.switchToPrimaryAfter);
    const actor = await resolveSyncActor(req);

    activeSyncInProgress = true;
    try {
      const lockOutcome = await withDbSyncAdvisoryLock(resolved.targetPool, async () => {
        await ensureAll24DomainTablesOnPool(resolved.sourcePool!);
        await ensureAll24DomainTablesOnPool(resolved.targetPool!);
        return executeControlledDatabaseSync({
          sourcePool: resolved.sourcePool!,
          targetPool: resolved.targetPool!,
          direction: resolved.direction,
          targetRole: resolved.targetRole,
          groupOptions,
          resolutionOverrides,
          snapshotId,
          autoCreateBackup: !snapshotId,
          actor,
        });
      });

      if (lockOutcome.acquired === false) {
        return res.status(409).json({ success: false, error: (lockOutcome as { error: string }).error });
      }

      const audit = lockOutcome.result;
      lastSyncReport = {
        direction: audit.direction,
        startedAtMs: audit.startedAtMs,
        finishedAtMs: audit.finishedAtMs,
        durationMs: audit.durationMs,
        success: audit.status === "success",
        totalScanned: audit.summary.totalScanned,
        totalUpserted: audit.summary.totalUpserted,
        totalSkipped: audit.summary.totalSkipped,
        tables: audit.groups.map((g) => ({
          table: g.label,
          scanned: g.scanned,
          upserted: g.insertedOrUpdated,
          skipped: g.skipped,
          ...(g.error ? { error: g.error } : {}),
        })),
        ...(audit.errorMessage ? { error: audit.errorMessage } : {}),
      };

      if (audit.status === "success" && resolved.direction === "fallback_to_primary") {
        pendingFallbackSyncToPrimary = false;
        recoveredDetectedAtMs = null;
        recoveredCheck = null;
        recoveryDismissedAtMs = null;
        serverReadCache.invalidateAll();
        if (resolved.fbPool) {
          await savePersistedSyncState(resolved.fbPool, {
            pendingFallbackSync: false,
            recoveredDetectedAtMs: null,
            recoveredCheck: null,
            recoveryDismissedAtMs: null,
          });
        }
        await savePersistedSyncState(resolved.pPool!, {
          pendingFallbackSync: false,
          recoveredDetectedAtMs: null,
          recoveredCheck: null,
          recoveryDismissedAtMs: null,
        });
        if (switchToPrimaryAfter && !isPostgresQuotaCircuitOpen()) {
          activeDbRole = "primary";
          dbSwitchMode = "auto";
          stopPrimaryProbeTimer();
          notifyPoolSwitched();
          broadcastPostgresChange(resolved.pPool!, {
            type: "bulk",
            key: "db_recovered_to_primary",
            updatedAtMs: Date.now(),
            actorId: actor.id,
          });
        }
      }

      return res.status(audit.status === "failed" ? 500 : 200).json({
        success: audit.status !== "failed",
        audit,
        status: buildFailoverStatusPayload(),
      });
    } catch (err: unknown) {
      return res.status(500).json({
        success: false,
        error: isPostgresQuotaExceededError(err)
          ? POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI
          : sanitizePublicServerError(err as Error, "Lỗi khi thực thi đồng bộ có kiểm soát."),
      });
    } finally {
      activeSyncInProgress = false;
    }
  });

  app.post("/api/admin/db-sync/switch-to-primary", requireAdminAuth, async (_req, res) => {
    const pPool = getPrimaryPool();
    if (!pPool) {
      return res.status(400).json({ success: false, error: "Chưa cấu hình EXTERNAL_DATABASE_URL (Neon)." });
    }
    const health = await inspectDatabaseConnection(pPool, "primary", getExternalDatabaseUrl());
    if (!health.reachable || !health.canWrite) {
      return res.status(409).json({
        success: false,
        error: health.error || "Neon chưa sẵn sàng để chuyển làm nguồn chính.",
        health,
      });
    }
    clearPostgresQuotaCircuit();
    activeDbRole = "primary";
    dbSwitchMode = "auto";
    dbFailoverController.setStateManual("PRIMARY_NEON", "admin_verified_switch_to_primary");
    stopPrimaryProbeTimer();
    notifyPoolSwitched();
    serverReadCache.invalidateAll();
    return res.json({ success: true, status: buildFailoverStatusPayload() });
  });

  app.get("/api/admin/db-sync/history", requireAdminAuth, async (req, res) => {
    const target = String(req.query?.db || "").trim();
    const pool =
      target === "primary"
        ? getPrimaryPool()
        : target === "fallback"
        ? getFallbackPool()
        : getPrimaryPool() || getFallbackPool();
    if (!pool) return res.json({ success: true, items: [] });
    const rawLimit = Number(req.query?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 40;
    try {
      const items = await listSyncHistory(pool, limit);
      return res.json({ success: true, items });
    } catch {
      return res.json({ success: true, items: [] });
    }
  });

  app.get("/api/admin/db-sync/snapshots", requireAdminAuth, async (req, res) => {
    const target = String(req.query?.db || "").trim();
    const pool =
      target === "primary"
        ? getPrimaryPool()
        : target === "fallback"
        ? getFallbackPool()
        : getPrimaryPool() || getFallbackPool();
    if (!pool) return res.json({ success: true, items: [] });
    try {
      const items = await listSnapshots(pool, 25);
      return res.json({ success: true, items });
    } catch {
      return res.json({ success: true, items: [] });
    }
  });

  app.post("/api/admin/db-sync/restore", requireAdminAuth, async (req, res) => {
    const snapshotId = String(req.body?.snapshotId || "").trim();
    const targetRole = String(req.body?.targetRole || "primary").trim() === "fallback" ? "fallback" : "primary";
    if (!snapshotId) {
      return res.status(400).json({ success: false, error: "Thiếu mã bản sao lưu (snapshotId)." });
    }
    const targetPool = targetRole === "fallback" ? getFallbackPool() : getPrimaryPool();
    if (!targetPool) {
      return res.status(400).json({ success: false, error: "Cơ sở dữ liệu cần khôi phục chưa được cấu hình." });
    }
    const actor = await resolveSyncActor(req);
    const lockOutcome = await withDbSyncAdvisoryLock(targetPool, async () =>
      restoreFromSnapshot(targetPool, snapshotId, actor)
    );
    if (lockOutcome.acquired === false) {
      return res.status(409).json({ success: false, error: (lockOutcome as { error: string }).error });
    }
    if (lockOutcome.result.success) {
      serverReadCache.invalidateAll();
    }
    return res.status(lockOutcome.result.success ? 200 : 400).json({
      ...lockOutcome.result,
      status: buildFailoverStatusPayload(),
    });
  });

  app.post("/api/admin/db-failover/sync", requireAdminAuth, async (req, res) => {
    const rawDirection = String(req.body?.direction || "fallback_to_primary").trim();
    if (
      rawDirection !== "fallback_to_primary" &&
      rawDirection !== "primary_to_fallback"
    ) {
      return res.status(400).json({
        success: false,
        error: "Hướng đồng bộ không hợp lệ.",
      });
    }
    const direction: DbSyncDirection = rawDirection;
    const report = await runDatabaseSync(direction);
    return res.status(report.success ? 200 : 409).json({
      success: report.success,
      report,
      status: buildFailoverStatusPayload(),
      ...(report.error ? { error: report.error } : {}),
    });
  });

  app.post("/api/admin/db-failover/mode", requireAdminAuth, (req, res) => {
    const mode = String(req.body?.mode || "").trim() as DbSwitchMode;
    if (mode !== "auto" && mode !== "primary" && mode !== "fallback") {
      return res.status(400).json({
        success: false,
        error: "Chế độ chuyển đổi không hợp lệ (chỉ chấp nhận auto, primary, fallback).",
      });
    }
    if (mode === "primary" && !getExternalDatabaseUrl()) {
      return res.status(400).json({
        success: false,
        error: "Chưa cấu hình EXTERNAL_DATABASE_URL (Neon).",
      });
    }
    if (mode === "fallback" && !getFallbackDatabaseUrl()) {
      return res.status(400).json({
        success: false,
        error: "Chưa cấu hình SUPABASE_DATABASE_URL (Supabase).",
      });
    }
    dbSwitchMode = mode;
    if (mode === "fallback") {
      dbFailoverController.setStateManual("BACKUP_SUPABASE", "admin_manual_switch");
      activateFallbackRole("admin_manual_switch");
      pendingFallbackSyncToPrimary = true;
      lastFailoverAtMs = Date.now();
      lastFailoverReason = "admin_manual_switch";
      stopPrimaryProbeTimer();
      const fb = getFallbackPool();
      if (fb) {
        void installOutboxTriggersOnPool(fb, { onlyMissing: true }).catch(() => {});
      }
    } else if (mode === "primary") {
      dbFailoverController.setStateManual("PRIMARY_NEON", "admin_manual_switch");
      activeDbRole = "primary";
      stopPrimaryProbeTimer();
      notifyPoolSwitched();
    } else {
      getPool();
    }
    schedulePersistSyncState(getFallbackPool() || getPrimaryPool());
    return res.json({
      success: true,
      status: buildFailoverStatusPayload(),
    });
  });

  // ========================================================================
  // 19. STAGE 2: INCREMENTAL SYNC (NEON -> SUPABASE, 01:00 ASIA/HO_CHI_MINH)
  // ========================================================================

  app.get("/api/admin/db-sync/incremental/status", requireAdminAuth, async (_req, res) => {
    const pPool = getPrimaryPool();
    const fbPool = getFallbackPool();
    if (!pPool) {
      return res.json({
        success: true,
        configured: false,
        dualDbReady: false,
        reason: "Chưa cấu hình EXTERNAL_DATABASE_URL (Neon).",
      });
    }
    try {
      const checkpoint = await loadIncrementalCheckpoint(pPool);
      const queue = await getOutboxQueueSummary(pPool);
      const nextScheduledRunAtMs = computeNextScheduledRunAtMs(
        checkpoint.config,
        checkpoint.lastRunDateVn
      );
      return res.json({
        success: true,
        configured: true,
        dualDbReady: Boolean(pPool && fbPool),
        activeDbRole,
        timezone: "Asia/Ho_Chi_Minh",
        cronSecretConfigured: Boolean(String(process.env.DB_SYNC_CRON_SECRET || "").trim()),
        nextScheduledRunAtMs,
        checkpoint,
        queue,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể đọc trạng thái đồng bộ gia tăng."),
      });
    }
  });

  app.post("/api/admin/db-sync/incremental/install-triggers", requireAdminAuth, async (_req, res) => {
    try {
      const pPool = getPrimaryPool();
      if (!pPool) {
        return res.status(400).json({
          success: false,
          error: "Chưa cấu hình EXTERNAL_DATABASE_URL (Neon).",
        });
      }
      await ensureAll24DomainTablesOnPool(pPool);
      const result = await installOutboxTriggersOnPool(pPool);
      return res.status(result.error ? 500 : 200).json({
        success: !result.error,
        ...result,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể cài đặt trigger outbox trên Neon."),
      });
    }
  });

  app.post("/api/admin/db-sync/incremental/config", requireAdminAuth, async (req, res) => {
    try {
      const pPool = getPrimaryPool();
      if (!pPool) {
        return res.status(400).json({
          success: false,
          error: "Chưa cấu hình EXTERNAL_DATABASE_URL (Neon).",
        });
      }
      const existing = await loadIncrementalCheckpoint(pPool);
      const body = req.body || {};
      const parseOptionalNum = (val: unknown, fallback: number): number => {
        if (val === undefined || val === null || val === "") return fallback;
        const n = Number(val);
        return Number.isFinite(n) ? n : fallback;
      };
      const nextConfig = normalizeIncrementalConfig(
        {
          enabled: typeof body.enabled === "boolean" ? body.enabled : existing.config.enabled,
          hourVn: parseOptionalNum(body.hourVn, existing.config.hourVn),
          minuteVn: parseOptionalNum(body.minuteVn, existing.config.minuteVn),
          batchSize: parseOptionalNum(body.batchSize, existing.config.batchSize),
          maxEventsPerRun: parseOptionalNum(body.maxEventsPerRun, existing.config.maxEventsPerRun),
          maxAttempts: parseOptionalNum(body.maxAttempts, existing.config.maxAttempts),
          baseRetryMs: parseOptionalNum(body.baseRetryMs, existing.config.baseRetryMs),
          retentionDays: parseOptionalNum(body.retentionDays, existing.config.retentionDays),
          bootstrapCompleted: existing.config.bootstrapCompleted,
        },
        existing.config
      );
      const updated = { ...existing, config: nextConfig };
      await saveIncrementalCheckpoint(pPool, updated);
      return res.json({
        success: true,
        checkpoint: updated,
        nextScheduledRunAtMs: computeNextScheduledRunAtMs(nextConfig, updated.lastRunDateVn),
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể lưu lịch đồng bộ."),
      });
    }
  });

  app.post("/api/admin/db-sync/incremental/run", requireAdminAuth, async (req, res) => {
    try {
      const pPool = getPrimaryPool();
      const fbPool = getFallbackPool();
      if (!pPool || !fbPool) {
        return res.status(400).json({
          success: false,
          error: "Cần cấu hình đầy đủ cả Neon (Primary) và Supabase (Standby) để đồng bộ gia tăng.",
        });
      }
      const mode = String(req.body?.mode || "incremental").trim();
      const forceBootstrap = mode === "bootstrap";
      const actor = await resolveSyncActor(req);
      await ensureAll24DomainTablesOnPool(pPool);
      await ensureAll24DomainTablesOnPool(fbPool);
      const result = await runNeonToSupabaseIncrementalSync({
        sourcePool: pPool,
        targetPool: fbPool,
        triggerMode: forceBootstrap ? "admin_bootstrap" : "admin_manual",
        actor,
        forceBootstrap,
        ensureTriggers: true,
      });
      return res.status(result.skipped ? 409 : result.success ? 200 : 500).json({
        ...result,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể chạy đồng bộ Neon -> Supabase."),
      });
    }
  });

  app.get("/api/admin/db-sync/incremental/outbox", requireAdminAuth, async (req, res) => {
    try {
      const pPool = getPrimaryPool();
      if (!pPool) {
        return res.status(400).json({
          success: false,
          error: "Chưa cấu hình EXTERNAL_DATABASE_URL (Neon).",
        });
      }
      const rawStatus = String(req.query.status || "actionable").trim();
      const allowed = new Set([
        "actionable",
        "pending",
        "processing",
        "synced",
        "failed",
        "dead_letter",
        "skipped",
      ]);
      const status = (allowed.has(rawStatus) ? rawStatus : "actionable") as
        | OutboxEventStatus
        | "actionable";
      const limit = Number(req.query.limit || 50);
      const [queue, events] = await Promise.all([
        getOutboxQueueSummary(pPool),
        listOutboxEvents(pPool, { status, limit }),
      ]);
      return res.json({ success: true, queue, events });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể đọc hàng chờ Outbox."),
      });
    }
  });

  app.post("/api/admin/db-sync/incremental/retry-failed", requireAdminAuth, async (req, res) => {
    try {
      const pPool = getPrimaryPool();
      const fbPool = getFallbackPool();
      if (!pPool) {
        return res.status(400).json({
          success: false,
          error: "Chưa cấu hình EXTERNAL_DATABASE_URL (Neon).",
        });
      }
      const includeDeadLetter = Boolean(req.body?.includeDeadLetter);
      const ids = Array.isArray(req.body?.ids)
        ? req.body.ids.map((n: unknown) => Number(n)).filter((n: number) => Number.isInteger(n) && n > 0)
        : undefined;
      const { requeuedCount } = await requeueFailedOutboxEvents(pPool, { includeDeadLetter, ids });
      let runResult = null;
      if (req.body?.runImmediately && fbPool && requeuedCount > 0) {
        const actor = await resolveSyncActor(req);
        runResult = await runNeonToSupabaseIncrementalSync({
          sourcePool: pPool,
          targetPool: fbPool,
          triggerMode: "admin_manual",
          actor,
          ensureTriggers: false,
        });
      }
      return res.json({ success: true, requeuedCount, runResult });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Không thể xếp lại các sự kiện lỗi."),
      });
    }
  });

  // External Cron Webhook (Supabase pg_cron + pg_net, GitHub Actions, Cloud Scheduler)
  // Protected strictly by DB_SYNC_CRON_SECRET using constant-time comparison; fails closed (503) if unset.
  app.post("/api/internal/db-sync/scheduled-run", async (req, res) => {
    try {
      const authHeader = String(req.headers.authorization || "");
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const provided = String(req.headers["x-cron-secret"] || bearer || "");
      const check = verifyCronWebhookSecret(provided);
      if (check.ok === false) {
        return res.status(check.status).json({ success: false, error: check.error });
      }
      const pPool = getPrimaryPool();
      const fbPool = getFallbackPool();
      if (!pPool || !fbPool) {
        return res.status(503).json({
          success: false,
          error: "Cơ sở dữ liệu kép Neon/Supabase chưa được cấu hình đầy đủ.",
        });
      }
      if (activeDbRole === "fallback" || isPostgresQuotaCircuitOpen()) {
        return res.status(409).json({
          success: false,
          skipped: true,
          error: "Hệ thống đang chạy trên Supabase (Standby) nên tạm bỏ qua đồng bộ Neon -> Supabase.",
        });
      }
      await ensureAll24DomainTablesOnPool(pPool);
      await ensureAll24DomainTablesOnPool(fbPool);
      const result = await runNeonToSupabaseIncrementalSync({
        sourcePool: pPool,
        targetPool: fbPool,
        triggerMode: "scheduled_cron",
        actor: { id: "SYS-PG-CRON", name: "Lịch ngoài (VN)" },
        ensureTriggers: true,
      });
      return res.status(result.skipped ? 409 : result.success ? 200 : 500).json({
        ...result,
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizePublicServerError(err, "Lỗi xử lý webhook đồng bộ tự động."),
      });
    }
  });
}

// ==========================================
// STAGE 2 INCREMENTAL SYNC SCHEDULER EXPORTS
// ==========================================

const dbIncrementalScheduler = createIncrementalSyncScheduler({
  getPrimaryPool,
  getFallbackPool,
  canRunPrimaryToFallback: () =>
    Boolean(getExternalDatabaseUrl() && getFallbackDatabaseUrl()) &&
    activeDbRole !== "fallback" &&
    dbFailoverController.getState() === "PRIMARY_NEON" &&
    !isPostgresQuotaCircuitOpen(),
});

export function startDbIncrementalSyncEngine(): void {
  if (!getExternalDatabaseUrl() || !getFallbackDatabaseUrl()) return;
  dbIncrementalScheduler.start();
}

export function stopDbIncrementalSyncEngine(): void {
  dbIncrementalScheduler.stop();
}

export function triggerDbIncrementalSyncCatchUp(reason = "health_ping"): void {
  if (!getExternalDatabaseUrl() || !getFallbackDatabaseUrl()) return;
  dbIncrementalScheduler.triggerCatchUp(reason);
}

// ==========================================
// SERVER-SIDE HELPERS FOR SCHEDULED ALERTS
// ==========================================

export { isPostgresQuotaCircuitOpen, POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI };

export function isPostgresConfigured(): boolean {
  return Boolean(getPool());
}

async function withServerDbRetry<T>(fn: () => Promise<T>, attempts = 2, delayMs = 1200): Promise<T> {
  if (isActiveDbQuotaBlocked()) {
    throw createPostgresQuotaError();
  }
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const classified = classifyDatabaseError(err);
      if (classified.category === "quota_exceeded") {
        // Confirm via failover engine (retry + health check, never single-blip flip)
        if (activeDbRole === "primary" || activeDbRole === "none") {
          const evalRes = await dbFailoverController.reportPrimaryError(err, "server_db_quota");
          if (evalRes.failedOver && i + 1 < attempts) {
            continue;
          }
          if (!evalRes.failedOver) {
            recordPostgresQuotaExceeded(err);
          }
        }
        throw err;
      }
      if (!classified.failoverEligible) {
        // Query/SQL/constraint errors never trigger failover
        if (classified.retryable && i + 1 < attempts) {
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw err;
      }
      if (activeDbRole === "primary" && dbSwitchMode === "auto" && getFallbackPool()) {
        const evalRes = await dbFailoverController.reportPrimaryError(err, "server_db_retry");
        if (evalRes.failedOver && i + 1 < attempts) {
          continue;
        }
      }
      if (i + 1 < attempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

export async function loadCloudBucketsStatusForServer(bucketKeys: string[]): Promise<{
  configured: boolean;
  reachable: boolean;
  buckets: Record<string, Record<string, unknown>[]>;
  error?: string;
}> {
  const pool = getPool();
  if (!pool) {
    return { configured: false, reachable: false, buckets: {} };
  }
  if (bucketKeys.length === 0) {
    return { configured: true, reachable: true, buckets: {} };
  }

  try {
    const validKeys = bucketKeys.filter((k) => ALLOWED_CLOUD_BUCKETS.has(k));
    if (validKeys.length === 0) {
      return { configured: true, reachable: true, buckets: {} };
    }

    const out: Record<string, Record<string, unknown>[]> = {};
    const missingKeys: string[] = [];
    for (const k of validKeys) {
      const cached = serverReadCache.getBucket(k);
      if (cached) {
        out[k] = cached.items;
        dataTransferMonitor.recordDbRead({
          operation: `app_buckets:server_${k}`,
          cacheHit: true,
          estimatedBytes: cached.estimatedBytes,
        });
      } else {
        missingKeys.push(k);
      }
    }

    if (missingKeys.length > 0) {
      const res = await withServerDbRetry(async () => {
        await ensureSchema(pool);
        return pool.query<{
          bucket_key: string;
          items: Record<string, unknown>[];
          updated_at_ms: string | number;
        }>(
          `SELECT bucket_key, items, updated_at_ms FROM app_buckets WHERE bucket_key = ANY($1::text[])`,
          [missingKeys]
        );
      });

      const foundKeys = new Set<string>();
      for (const row of res.rows) {
        foundKeys.add(row.bucket_key);
        const items = Array.isArray(row.items) ? row.items : [];
        const saved = serverReadCache.setBucket({
          bucketKey: row.bucket_key,
          items,
          updatedAtMs: Number(row.updated_at_ms || 0),
        });
        out[row.bucket_key] = items;
        dataTransferMonitor.recordDbRead({
          operation: `app_buckets:server_${row.bucket_key}`,
          cacheHit: false,
          estimatedBytes: saved.estimatedBytes,
          rowsReturned: 1,
        });
      }
      for (const k of missingKeys) {
        if (!foundKeys.has(k)) {
          serverReadCache.setBucket({ bucketKey: k, items: [], updatedAtMs: 0 });
        }
      }
    }

    return { configured: true, reachable: true, buckets: out };
  } catch (err: any) {
    console.error("[PostgresSync] loadCloudBucketsStatusForServer error:", err?.message);
    return {
      configured: true,
      reachable: false,
      buckets: {},
      error: err?.message || "Database read failed",
    };
  }
}

export async function loadCloudBucketsForServer(
  bucketKeys: string[]
): Promise<Record<string, Record<string, unknown>[]>> {
  const res = await loadCloudBucketsStatusForServer(bucketKeys);
  return res.buckets;
}

export async function loadReportArchiveMonthStatusForServer(
  year: number,
  monthNum: number
): Promise<{
  configured: boolean;
  reachable: boolean;
  items: Record<string, unknown>[];
  error?: string;
}> {
  const pool = getPool();
  if (!pool) {
    return { configured: false, reachable: false, items: [] };
  }
  const archiveKey = `${year}_m${String(Math.min(12, Math.max(1, monthNum))).padStart(2, "0")}`;
  try {
    const res = await withServerDbRetry(async () => {
      await ensureSchema(pool);
      return pool.query<{ items: Record<string, unknown>[] }>(
        `SELECT items FROM app_report_archives WHERE archive_key = $1`,
        [archiveKey]
      );
    });
    const items = res.rows[0]?.items;
    return {
      configured: true,
      reachable: true,
      items: Array.isArray(items) ? items : [],
    };
  } catch (err: any) {
    console.error("[PostgresSync] loadReportArchiveMonthStatusForServer error:", err?.message);
    return {
      configured: true,
      reachable: false,
      items: [],
      error: err?.message || "Archive read failed",
    };
  }
}

export async function loadReportArchiveMonthForServer(
  year: number,
  monthNum: number
): Promise<Record<string, unknown>[]> {
  const res = await loadReportArchiveMonthStatusForServer(year, monthNum);
  return res.items;
}

export async function upsertReportArchiveMonthFromServer(
  year: number,
  monthNum: number,
  monthKey: string,
  items: unknown[]
): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;
  const archiveKey = `${year}_m${String(Math.min(12, Math.max(1, monthNum))).padStart(2, "0")}`;
  if (!ARCHIVE_KEY_REGEX.test(archiveKey)) return false;

  try {
    await ensureSchema(pool);
    const safeItems = deduplicateReportArchiveRecords(
      Array.isArray(items) ? items.slice(0, 500) : []
    );
    const nowMs = Date.now();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO app_report_archives (archive_key, year, month_key, items, updated_by_id, updated_by_name, updated_at_ms, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, NOW())
         ON CONFLICT (archive_key)
         DO UPDATE SET
           year = EXCLUDED.year,
           month_key = EXCLUDED.month_key,
           items = EXCLUDED.items,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name,
           updated_at_ms = EXCLUDED.updated_at_ms,
           updated_at = NOW()`,
        [
          archiveKey,
          year,
          monthKey,
          JSON.stringify(safeItems),
          "SYS-SCHEDULER",
          "Hệ thống Cảnh báo Tự động",
          nowMs,
        ]
      );
      await syncNormalizedReportMonthInTx(client, archiveKey, year, monthKey, safeItems, nowMs);
      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    broadcastPostgresChange(pool, {
      type: "report_archive",
      key: archiveKey,
      updatedAtMs: nowMs,
      actorId: "SYS-SCHEDULER",
    });
    return true;
  } catch (err: any) {
    console.error("[PostgresSync] upsertReportArchiveMonthFromServer error:", err?.message);
    return false;
  }
}

export async function appendSystemNotificationToDb(
  notif: NotificationLog
): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;

  try {
    await ensureSchema(pool);
    const nowMs = Date.now();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query<{ items: Record<string, unknown>[] }>(
        `SELECT items FROM app_buckets WHERE bucket_key = 'notifications' FOR UPDATE`
      );
      const existing = Array.isArray(res.rows[0]?.items) ? res.rows[0].items : [];
      const next = [notif, ...existing].slice(0, 200);
      await client.query(
        `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
         VALUES ('notifications', $1::jsonb, $2, 'SYS-SCHEDULER', 'Hệ thống Cảnh báo Tự động', $3, NOW())
         ON CONFLICT (bucket_key)
         DO UPDATE SET
           items = EXCLUDED.items,
           item_count = EXCLUDED.item_count,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name,
           updated_at_ms = EXCLUDED.updated_at_ms,
           updated_at = NOW()`,
        [JSON.stringify(next), next.length, nowMs]
      );
      await syncNormalizedRowsFromBucketInTx(
        client,
        "notifications",
        next as unknown as Record<string, unknown>[],
        "SYS-SCHEDULER",
        "Hệ thống Cảnh báo Tự động",
        nowMs,
        true
      );
      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    broadcastPostgresChange(pool, {
      type: "bucket",
      key: "notifications",
      updatedAtMs: nowMs,
      actorId: "SYS-SCHEDULER",
    });
    return true;
  } catch (err: any) {
    console.error("[PostgresSync] appendSystemNotificationToDb error:", err?.message);
    return false;
  }
}

export async function saveScheduledAlertRulesToDb(
  rules: ScheduledAlertRuleConfig[]
): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;

  try {
    await ensureSchema(pool);
    const nowMs = Date.now();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query<{ items: Record<string, unknown>[] }>(
        `SELECT items FROM app_buckets WHERE bucket_key = 'settings' FOR UPDATE`
      );
      const currentList = Array.isArray(res.rows[0]?.items) ? res.rows[0].items : [];
      const baseSettings =
        currentList[0] && typeof currentList[0] === "object"
          ? { ...currentList[0] }
          : {};
      const nextSettings = [{ ...baseSettings, scheduledAlertsConfig: rules }];
      await client.query(
        `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
         VALUES ('settings', $1::jsonb, 1, 'SYS-SCHEDULER', 'Cấu hình Cảnh báo Tự động', $2, NOW())
         ON CONFLICT (bucket_key)
         DO UPDATE SET
           items = EXCLUDED.items,
           item_count = EXCLUDED.item_count,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name,
           updated_at_ms = EXCLUDED.updated_at_ms,
           updated_at = NOW()`,
        [JSON.stringify(nextSettings), nowMs]
      );
      await syncNormalizedRowsFromBucketInTx(
        client,
        "settings",
        nextSettings,
        "SYS-SCHEDULER",
        "Cấu hình Cảnh báo Tự động",
        nowMs,
        true
      );
      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    broadcastPostgresChange(pool, {
      type: "bucket",
      key: "settings",
      updatedAtMs: nowMs,
      actorId: "SYS-SCHEDULER",
    });
    return true;
  } catch (err: any) {
    console.error("[PostgresSync] saveScheduledAlertRulesToDb error:", err?.message);
    return false;
  }
}

export async function appendSyncHistoryEntryToDb(
  entry: SyncHistoryEntry
): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;

  try {
    await ensureSchema(pool);
    const nowMs = Date.now();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query<{ items: Record<string, unknown>[] }>(
        `SELECT items FROM app_buckets WHERE bucket_key = 'sync_history' FOR UPDATE`
      );
      const existing = Array.isArray(res.rows[0]?.items) ? res.rows[0].items : [];
      const trimmedEntry: SyncHistoryEntry = {
        ...entry,
        autoWrittenSamples: entry.autoWrittenSamples?.slice(0, 80),
        discrepancies: entry.discrepancies?.slice(0, 250),
      };
      const next = [
        trimmedEntry,
        ...existing.filter((e: any) => e && e.id !== entry.id),
      ].slice(0, 80);

      await client.query(
        `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
         VALUES ('sync_history', $1::jsonb, $2, 'SYS-SCHEDULER', 'Hệ thống Đồng bộ Tự động', $3, NOW())
         ON CONFLICT (bucket_key)
         DO UPDATE SET
           items = EXCLUDED.items,
           item_count = EXCLUDED.item_count,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name,
           updated_at_ms = EXCLUDED.updated_at_ms,
           updated_at = NOW()`,
        [JSON.stringify(next), next.length, nowMs]
      );
      await syncNormalizedRowsFromBucketInTx(
        client,
        "sync_history",
        next as unknown as Record<string, unknown>[],
        "SYS-SCHEDULER",
        "Hệ thống Đồng bộ Tự động",
        nowMs,
        true
      );
      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    broadcastPostgresChange(pool, {
      type: "bucket",
      key: "sync_history",
      updatedAtMs: nowMs,
      actorId: "SYS-SCHEDULER",
    });
    return true;
  } catch (err: any) {
    console.error("[PostgresSync] appendSyncHistoryEntryToDb error:", err?.message);
    return false;
  }
}

export async function mergeSheetConfigIntoSettingsDbIfMissing(
  incomingSettings?: Partial<AppSettings> | null
): Promise<boolean> {
  if (!incomingSettings || typeof incomingSettings !== "object") return false;
  const incomingUrl = String(incomingSettings.googleSheetUrl || "").trim();
  const incomingSheetId = String(incomingSettings.reportGoogleSheetId || "").trim();
  const incomingByYear =
    incomingSettings.reportGoogleSheetsByYear &&
    typeof incomingSettings.reportGoogleSheetsByYear === "object"
      ? incomingSettings.reportGoogleSheetsByYear
      : null;

  const hasIncomingByYear = Boolean(
    incomingByYear &&
      Object.values(incomingByYear).some(
        (cfg) => cfg && (String(cfg.url || "").trim() || String(cfg.sheetId || "").trim())
      )
  );
  if (!incomingUrl && !incomingSheetId && !hasIncomingByYear) {
    return false;
  }

  const pool = getPool();
  if (!pool) return false;

  try {
    await ensureSchema(pool);
    const nowMs = Date.now();
    const client = await pool.connect();
    let changed = false;
    try {
      await client.query("BEGIN");
      const res = await client.query<{ items: Record<string, unknown>[] }>(
        `SELECT items FROM app_buckets WHERE bucket_key = 'settings' FOR UPDATE`
      );
      const currentList = Array.isArray(res.rows[0]?.items) ? res.rows[0].items : [];
      const baseSettings =
        currentList[0] && typeof currentList[0] === "object"
          ? ({ ...currentList[0] } as Partial<AppSettings>)
          : ({} as Partial<AppSettings>);

      if (!String(baseSettings.googleSheetUrl || "").trim() && incomingUrl) {
        baseSettings.googleSheetUrl = incomingUrl;
        changed = true;
      }
      if (!String(baseSettings.reportGoogleSheetId || "").trim() && incomingSheetId) {
        baseSettings.reportGoogleSheetId = incomingSheetId;
        changed = true;
      }
      if (!baseSettings.reportSheetYear && incomingSettings.reportSheetYear) {
        baseSettings.reportSheetYear = incomingSettings.reportSheetYear;
        changed = true;
      }

      if (incomingByYear) {
        const mergedByYear = { ...(baseSettings.reportGoogleSheetsByYear || {}) };
        for (const [yr, cfg] of Object.entries(incomingByYear)) {
          if (!cfg || (!String(cfg.url || "").trim() && !String(cfg.sheetId || "").trim())) {
            continue;
          }
          const existingCfg = mergedByYear[yr];
          const existingHas = Boolean(
            existingCfg && (String(existingCfg.url || "").trim() || String(existingCfg.sheetId || "").trim())
          );
          if (!existingHas) {
            mergedByYear[yr] = cfg;
            changed = true;
          }
        }
        if (changed) {
          baseSettings.reportGoogleSheetsByYear = mergedByYear;
        }
      }

      if (!changed) {
        await client.query("ROLLBACK");
        return false;
      }

      await client.query(
        `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
         VALUES ('settings', $1::jsonb, 1, 'SYS-SCHEDULER', 'Đồng bộ Cấu hình Sheet', $2, NOW())
         ON CONFLICT (bucket_key)
         DO UPDATE SET
           items = EXCLUDED.items,
           item_count = EXCLUDED.item_count,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name,
           updated_at_ms = EXCLUDED.updated_at_ms,
           updated_at = NOW()`,
        [JSON.stringify([baseSettings]), nowMs]
      );
      await syncNormalizedRowsFromBucketInTx(
        client,
        "settings",
        [baseSettings as Record<string, unknown>],
        "SYS-SCHEDULER",
        "Đồng bộ Cấu hình Sheet",
        nowMs,
        true
      );
      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    broadcastPostgresChange(pool, {
      type: "bucket",
      key: "settings",
      updatedAtMs: nowMs,
      actorId: "SYS-SCHEDULER",
    });
    return true;
  } catch (err: any) {
    console.error("[PostgresSync] mergeSheetConfigIntoSettingsDbIfMissing error:", err?.message);
    return false;
  }
}

export async function loadSettingsBucketWithMetaForServer(): Promise<{
  settings: Partial<AppSettings>;
  updatedAtMs: number;
}> {
  const pool = getPool();
  if (!pool) {
    return { settings: {}, updatedAtMs: 0 };
  }
  try {
    const cached = serverReadCache.getBucket("settings");
    if (cached) {
      dataTransferMonitor.recordDbRead({
        operation: "app_buckets:settings_meta",
        cacheHit: true,
        estimatedBytes: cached.estimatedBytes,
      });
      const first =
        cached.items[0] && typeof cached.items[0] === "object" && !Array.isArray(cached.items[0])
          ? (cached.items[0] as Partial<AppSettings>)
          : {};
      return { settings: first, updatedAtMs: cached.updatedAtMs };
    }

    const res = await withServerDbRetry(async () => {
      await ensureSchema(pool);
      return pool.query<{ items: unknown; updated_at_ms: string | number }>(
        `SELECT items, updated_at_ms FROM app_buckets WHERE bucket_key = 'settings' LIMIT 1`
      );
    });
    const row = res.rows[0];
    const items = Array.isArray(row?.items) ? (row.items as Record<string, unknown>[]) : [];
    const updatedAtMs = Number(row?.updated_at_ms) || 0;
    const saved = serverReadCache.setBucket({
      bucketKey: "settings",
      items,
      updatedAtMs,
    });
    dataTransferMonitor.recordDbRead({
      operation: "app_buckets:settings_meta",
      cacheHit: false,
      estimatedBytes: saved.estimatedBytes,
      rowsReturned: res.rows.length,
    });
    const first =
      items[0] && typeof items[0] === "object" && !Array.isArray(items[0])
        ? (items[0] as Partial<AppSettings>)
        : {};
    return {
      settings: first,
      updatedAtMs,
    };
  } catch (err: any) {
    console.error("[PostgresSync] loadSettingsBucketWithMetaForServer error:", err?.message);
    return { settings: {}, updatedAtMs: 0 };
  }
}

export interface LeaveSheetSettingsEntitySnapshot {
  entityType: "settings";
  id: string;
  version: number;
  updatedAtMs: number;
  deletedAtMs: null;
  record: Record<string, unknown>;
}

export interface UpdateLeaveSheetSettingsResult {
  updated: boolean;
  settingsEntity?: LeaveSheetSettingsEntitySnapshot;
}

export async function updateLeaveSheetStateInSettingsDb(params: {
  spreadsheetId?: string;
  spreadsheetUrl?: string;
  syncedAtIso?: string;
  year?: number;
  autoSyncEnabled?: boolean;
  autoSyncIntervalMinutes?: number;
  actorId?: string;
  actorName?: string;
  viewerIsAdmin?: boolean;
}): Promise<UpdateLeaveSheetSettingsResult> {
  const pool = getPool();
  if (!pool) return { updated: false };

  try {
    await ensureSchema(pool);
    const nowMs = Date.now();
    const actorId = String(params.actorId || "SYS-LEAVE-SYNC").trim() || "SYS-LEAVE-SYNC";
    const actorName = String(params.actorName || "Tự động đồng bộ Lịch nghỉ").trim();
    const SAMPLE_DEMO_SHEET_ID = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
    let changed = false;
    let settingsEntity: LeaveSheetSettingsEntitySnapshot | undefined;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query<{ items: Record<string, unknown>[] }>(
        `SELECT items FROM app_buckets WHERE bucket_key = 'settings' FOR UPDATE`
      );
      const currentList = Array.isArray(res.rows[0]?.items) ? res.rows[0].items : [];
      const baseSettings =
        currentList[0] && typeof currentList[0] === "object"
          ? ({ ...currentList[0] } as Partial<AppSettings>)
          : ({} as Partial<AppSettings>);

      if (typeof params.autoSyncEnabled === "boolean") {
        if (baseSettings.autoSyncLeaveToGoogleSheet !== params.autoSyncEnabled) {
          baseSettings.autoSyncLeaveToGoogleSheet = params.autoSyncEnabled;
          changed = true;
        }
      }
      if (
        typeof params.autoSyncIntervalMinutes === "number" &&
        Number.isFinite(params.autoSyncIntervalMinutes)
      ) {
        const clampedMins = Math.min(1440, Math.max(1, Math.round(params.autoSyncIntervalMinutes)));
        if (baseSettings.autoSyncLeaveIntervalMinutes !== clampedMins) {
          baseSettings.autoSyncLeaveIntervalMinutes = clampedMins;
          changed = true;
        }
      }
      if (params.spreadsheetId && params.spreadsheetId.trim()) {
        const cleanId = params.spreadsheetId.trim();
        if (baseSettings.leaveScheduleGoogleSheetId !== cleanId) {
          baseSettings.leaveScheduleGoogleSheetId = cleanId;
          changed = true;
        }
      }
      if (params.spreadsheetUrl && params.spreadsheetUrl.trim()) {
        const cleanUrl = params.spreadsheetUrl.trim();
        if (baseSettings.leaveScheduleGoogleSheetUrl !== cleanUrl) {
          baseSettings.leaveScheduleGoogleSheetUrl = cleanUrl;
          changed = true;
        }
      }
      if (params.syncedAtIso && params.syncedAtIso.trim()) {
        const cleanIso = params.syncedAtIso.trim();
        if (baseSettings.leaveScheduleLastSyncedAt !== cleanIso) {
          baseSettings.leaveScheduleLastSyncedAt = cleanIso;
          changed = true;
        }
      }
      if (
        params.year &&
        params.spreadsheetId &&
        params.spreadsheetUrl &&
        params.syncedAtIso
      ) {
        const yearKey = String(params.year);
        const existingCfg = baseSettings.reportGoogleSheetsByYear?.[yearKey];
        const hasValidExisting = Boolean(
          existingCfg?.sheetId && existingCfg.sheetId !== SAMPLE_DEMO_SHEET_ID
        );
        if (!hasValidExisting) {
          const baseUrl = params.spreadsheetUrl.split("#")[0];
          baseSettings.reportGoogleSheetsByYear = {
            ...(baseSettings.reportGoogleSheetsByYear || {}),
            [yearKey]: {
              url: baseUrl,
              sheetId: params.spreadsheetId,
              updatedAt: params.syncedAtIso,
            },
          };
          if (
            !baseSettings.reportGoogleSheetId ||
            baseSettings.reportGoogleSheetId === SAMPLE_DEMO_SHEET_ID
          ) {
            baseSettings.reportGoogleSheetId = params.spreadsheetId;
            baseSettings.googleSheetUrl = baseUrl;
          }
          changed = true;
        }
      }

      if (changed) {
        await client.query(
          `INSERT INTO app_buckets (bucket_key, items, item_count, updated_by_id, updated_by_name, updated_at_ms, updated_at)
           VALUES ('settings', $1::jsonb, 1, $2, $3, $4, NOW())
           ON CONFLICT (bucket_key)
           DO UPDATE SET
             items = EXCLUDED.items,
             item_count = EXCLUDED.item_count,
             updated_by_id = EXCLUDED.updated_by_id,
             updated_by_name = EXCLUDED.updated_by_name,
             updated_at_ms = EXCLUDED.updated_at_ms,
             updated_at = NOW()`,
          [JSON.stringify([baseSettings]), actorId, actorName, nowMs]
        );
        await syncNormalizedRowsFromBucketInTx(
          client,
          "settings",
          [baseSettings as Record<string, unknown>],
          actorId,
          actorName,
          nowMs,
          true
        );
      }

      const entityRes = await client.query<{
        entity_id: string;
        data: Record<string, unknown>;
        version: number;
        updated_at_ms: string;
      }>(
        `SELECT entity_id, data, version, updated_at_ms::text
         FROM his_entities
         WHERE entity_type = 'settings' AND entity_id = 'default' AND deleted_at_ms IS NULL
         LIMIT 1`
      );
      const entityRow = entityRes.rows[0];
      if (entityRow) {
        const scrubbedRecord =
          scrubBucketItemsForClient("settings", [entityRow.data || {}], Boolean(params.viewerIsAdmin))[0] ||
          null;
        if (scrubbedRecord) {
          settingsEntity = {
            entityType: "settings",
            id: entityRow.entity_id || "default",
            version: Number(entityRow.version || 1),
            updatedAtMs: Number(entityRow.updated_at_ms || nowMs),
            deletedAtMs: null,
            record: scrubbedRecord,
          };
        }
      }

      if (changed) {
        await client.query("COMMIT");
      } else {
        await client.query("ROLLBACK");
      }
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    if (changed) {
      broadcastPostgresChange(pool, {
        type: "bucket",
        key: "settings",
        updatedAtMs: nowMs,
        actorId,
      });
    }
    return { updated: changed, settingsEntity };
  } catch (err: any) {
    console.error("[PostgresSync] updateLeaveSheetStateInSettingsDb error:", err?.message);
    return { updated: false };
  }
}

const inMemoryDailyAlertClaims = new Set<string>();

function pruneInMemoryDailyAlertClaims(currentDateVN: string): void {
  const dateSegment = `_${currentDateVN}`;
  for (const k of inMemoryDailyAlertClaims) {
    if (!k.includes(dateSegment)) {
      inMemoryDailyAlertClaims.delete(k);
    }
  }
  while (inMemoryDailyAlertClaims.size > 100) {
    const oldest = inMemoryDailyAlertClaims.values().next().value;
    if (oldest === undefined) break;
    inMemoryDailyAlertClaims.delete(oldest);
  }
}

function buildDailyAlertLockKey(ruleId: string, dateVN: string, timeHHmm?: string): string {
  const timeSuffix = timeHHmm ? `_${String(timeHHmm).replace(/[^0-9]/g, "")}` : "";
  return `scheduled_alert_lock_${ruleId}_${dateVN}${timeSuffix}`;
}

export async function tryClaimDailyAlertLock(
  ruleId: string,
  dateVN: string,
  timeHHmm: string,
  hostLabel: string
): Promise<boolean> {
  pruneInMemoryDailyAlertClaims(dateVN);
  const lockKey = buildDailyAlertLockKey(ruleId, dateVN, timeHHmm);
  const legacyKey = buildDailyAlertLockKey(ruleId, dateVN);
  const pool = getPool();
  if (!pool) {
    if (inMemoryDailyAlertClaims.has(lockKey)) return false;
    inMemoryDailyAlertClaims.add(lockKey);
    return true;
  }

  try {
    await ensureSchema(pool);
    // Respect legacy key too if exact default time hasn't changed
    const legacyRes = await pool.query<{ meta_key: string }>(
      `SELECT meta_key FROM app_meta WHERE meta_key = $1 LIMIT 1`,
      [legacyKey]
    );
    if (legacyRes.rows.length > 0) {
      return false;
    }

    const payload = JSON.stringify({
      claimedAt: new Date().toISOString(),
      timeHHmm,
      hostLabel: hostLabel || "cls-server",
    });
    const res = await pool.query<{ meta_key: string }>(
      `INSERT INTO app_meta (meta_key, meta_value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (meta_key) DO NOTHING
       RETURNING meta_key`,
      [lockKey, payload]
    );
    return res.rows.length > 0;
  } catch (err: any) {
    console.error("[PostgresSync] tryClaimDailyAlertLock error:", err?.message);
    if (inMemoryDailyAlertClaims.has(lockKey)) return false;
    inMemoryDailyAlertClaims.add(lockKey);
    return true;
  }
}

export async function releaseDailyAlertLock(
  ruleId: string,
  dateVN: string,
  timeHHmm: string
): Promise<void> {
  const lockKey = buildDailyAlertLockKey(ruleId, dateVN, timeHHmm);
  const legacyKey = buildDailyAlertLockKey(ruleId, dateVN);
  inMemoryDailyAlertClaims.delete(lockKey);
  inMemoryDailyAlertClaims.delete(legacyKey);
  const pool = getPool();
  if (!pool) return;

  try {
    await ensureSchema(pool);
    await pool.query(`DELETE FROM app_meta WHERE meta_key = ANY($1::text[])`, [
      [lockKey, legacyKey],
    ]);
  } catch {
    // ignore cleanup error
  }
}

export async function clearTodayAlertLocksForRule(ruleId: string, dateVN: string): Promise<void> {
  const prefix = `scheduled_alert_lock_${ruleId}_${dateVN}`;
  for (const k of Array.from(inMemoryDailyAlertClaims)) {
    if (k.startsWith(prefix)) inMemoryDailyAlertClaims.delete(k);
  }
  const pool = getPool();
  if (!pool) return;

  try {
    await ensureSchema(pool);
    await pool.query(`DELETE FROM app_meta WHERE meta_key LIKE $1`, [`${prefix}%`]);
  } catch {
    // ignore
  }
}

const SCHEDULED_ALERT_HISTORY_META_KEY = "scheduled_alert_history_v1";
let inMemoryAlertHistory: ScheduledAlertHistoryItem[] = [];
const inMemoryServiceSnapshots = new Map<string, { dateISO: string; capturedAtVN: string; payload: any }>();

function mapPgNotificationLogRow(row: any): ScheduledAlertHistoryItem {
  return {
    id: String(row.id),
    executionKey: row.execution_key ? String(row.execution_key) : undefined,
    ruleId: row.rule_id,
    ruleName: String(row.rule_name || ""),
    targetDateVN: String(row.target_date_vn || ""),
    scheduledAtVN: row.scheduled_at_vn ? String(row.scheduled_at_vn) : undefined,
    triggeredAt: String(row.triggered_at_vn || ""),
    triggerMode: row.trigger_mode || "auto_schedule",
    status: row.status || "error",
    telegramSent: Boolean(row.telegram_sent),
    inAppSaved: Boolean(row.in_app_saved),
    recipient: row.recipient ? String(row.recipient) : undefined,
    messageCount: typeof row.message_count === "number" ? row.message_count : Number(row.message_count || 0),
    retryCount: typeof row.retry_count === "number" ? row.retry_count : Number(row.retry_count || 0),
    retryOfId: row.retry_of_id ? String(row.retry_of_id) : undefined,
    summary: String(row.summary || ""),
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    hostLabel: row.host_label ? String(row.host_label) : undefined,
  };
}

export async function loadScheduledAlertHistoryFromDb(limit = 120): Promise<ScheduledAlertHistoryItem[]> {
  const pool = getPool();
  if (!pool) return inMemoryAlertHistory.slice(0, limit);

  try {
    await ensureSchema(pool);
    const tableRes = await pool.query(
      `SELECT * FROM his_telegram_notification_logs ORDER BY triggered_at_ms DESC LIMIT $1`,
      [Math.min(500, Math.max(10, limit))]
    );
    if (tableRes.rows.length > 0) {
      return tableRes.rows.map(mapPgNotificationLogRow);
    }

    const res = await pool.query<{ meta_value: string }>(
      `SELECT meta_value FROM app_meta WHERE meta_key = $1`,
      [SCHEDULED_ALERT_HISTORY_META_KEY]
    );
    const raw = res.rows[0]?.meta_value;
    if (!raw) return inMemoryAlertHistory.slice(0, limit);
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ScheduledAlertHistoryItem[]).slice(0, limit) : [];
  } catch {
    return inMemoryAlertHistory.slice(0, limit);
  }
}

export async function getScheduledAlertHistoryByIdFromDb(
  id: string
): Promise<ScheduledAlertHistoryItem | null> {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;
  const pool = getPool();
  if (!pool) {
    return inMemoryAlertHistory.find((h) => h.id === cleanId) || null;
  }

  try {
    await ensureSchema(pool);
    const res = await pool.query(
      `SELECT * FROM his_telegram_notification_logs WHERE id = $1 LIMIT 1`,
      [cleanId]
    );
    if (res.rows[0]) {
      return mapPgNotificationLogRow(res.rows[0]);
    }
    const all = await loadScheduledAlertHistoryFromDb(200);
    return all.find((h) => h.id === cleanId) || null;
  } catch {
    return inMemoryAlertHistory.find((h) => h.id === cleanId) || null;
  }
}

export async function hasSuccessfulExecutionInDb(executionKey: string): Promise<boolean> {
  const cleanKey = String(executionKey || "").trim();
  if (!cleanKey) return false;
  if (serverReadCache.hasAlertExecutedSuccess(cleanKey)) {
    dataTransferMonitor.recordDbRead({
      operation: "his_telegram_notification_logs:exec_check",
      cacheHit: true,
      estimatedBytes: 128,
    });
    return true;
  }
  const pool = getPool();
  if (!pool) {
    const found = inMemoryAlertHistory.some(
      (h) =>
        h.executionKey === cleanKey &&
        (h.status === "success" || h.status === "processing" || (h.status === "partial" && h.telegramSent))
    );
    if (found) serverReadCache.markAlertExecutedSuccess(cleanKey);
    return found;
  }

  try {
    await ensureSchema(pool);
    const res = await pool.query(
      `SELECT id FROM his_telegram_notification_logs
       WHERE execution_key = $1
         AND (status IN ('success', 'processing') OR (status = 'partial' AND telegram_sent = TRUE))
       LIMIT 1`,
      [cleanKey]
    );
    dataTransferMonitor.recordDbRead({
      operation: "his_telegram_notification_logs:exec_check",
      cacheHit: false,
      estimatedBytes: res.rows.length > 0 ? 128 : 32,
      rowsReturned: res.rows.length,
    });
    if (res.rows.length > 0) {
      serverReadCache.markAlertExecutedSuccess(cleanKey);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function appendScheduledAlertHistoryToDb(
  entry: ScheduledAlertHistoryItem
): Promise<ScheduledAlertHistoryItem[]> {
  if (
    entry.executionKey &&
    (entry.status === "success" || (entry.status === "partial" && entry.telegramSent))
  ) {
    serverReadCache.markAlertExecutedSuccess(entry.executionKey);
  }
  const currentMem = inMemoryAlertHistory.filter((h) => h.id !== entry.id);
  inMemoryAlertHistory = [entry, ...currentMem].slice(0, 150);

  const pool = getPool();
  if (!pool) return inMemoryAlertHistory.slice(0, 120);

  try {
    await ensureSchema(pool);
    await pool.query(
      `INSERT INTO his_telegram_notification_logs (
         id, execution_key, rule_id, rule_name, target_date_vn, scheduled_at_vn,
         triggered_at_vn, triggered_at_ms, trigger_mode, recipient, status,
         telegram_sent, in_app_saved, message_count, retry_count, retry_of_id,
         summary, error_message, host_label, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,NOW())
       ON CONFLICT (id)
       DO UPDATE SET
         execution_key = EXCLUDED.execution_key,
         status = EXCLUDED.status,
         telegram_sent = EXCLUDED.telegram_sent,
         in_app_saved = EXCLUDED.in_app_saved,
         message_count = EXCLUDED.message_count,
         retry_count = EXCLUDED.retry_count,
         summary = EXCLUDED.summary,
         error_message = EXCLUDED.error_message,
         host_label = EXCLUDED.host_label,
         triggered_at_vn = EXCLUDED.triggered_at_vn,
         triggered_at_ms = EXCLUDED.triggered_at_ms,
         updated_at = NOW()`,
      [
        entry.id,
        entry.executionKey || null,
        entry.ruleId,
        entry.ruleName,
        entry.targetDateVN,
        entry.scheduledAtVN || null,
        entry.triggeredAt,
        Date.now(),
        entry.triggerMode,
        entry.recipient || null,
        entry.status,
        Boolean(entry.telegramSent),
        Boolean(entry.inAppSaved),
        entry.messageCount ?? 0,
        entry.retryCount ?? 0,
        entry.retryOfId || null,
        entry.summary,
        entry.errorMessage || null,
        entry.hostLabel || null,
      ]
    );

    const latest = await loadScheduledAlertHistoryFromDb(120);
    await pool.query(
      `INSERT INTO app_meta (meta_key, meta_value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (meta_key)
       DO UPDATE SET meta_value = EXCLUDED.meta_value, updated_at = NOW()`,
      [SCHEDULED_ALERT_HISTORY_META_KEY, JSON.stringify(latest.slice(0, 60))]
    );
    return latest;
  } catch (err: any) {
    console.error("[PostgresSync] appendScheduledAlertHistoryToDb error:", err?.message);
    return inMemoryAlertHistory.slice(0, 120);
  }
}

export async function saveServiceSnapshotToDb(params: {
  snapshotKey: string;
  dateISO: string;
  capturedAtVN: string;
  payload: any;
}): Promise<void> {
  inMemoryServiceSnapshots.set(params.snapshotKey, {
    dateISO: params.dateISO,
    capturedAtVN: params.capturedAtVN,
    payload: params.payload,
  });
  while (inMemoryServiceSnapshots.size > 30) {
    const oldest = inMemoryServiceSnapshots.keys().next().value;
    if (oldest === undefined) break;
    inMemoryServiceSnapshots.delete(oldest);
  }

  const pool = getPool();
  if (!pool) return;

  try {
    await ensureSchema(pool);
    await pool.query(
      `INSERT INTO his_telegram_service_snapshots (snapshot_key, date_iso, captured_at_vn, payload_json, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, NOW())
       ON CONFLICT (snapshot_key)
       DO UPDATE SET
         date_iso = EXCLUDED.date_iso,
         captured_at_vn = EXCLUDED.captured_at_vn,
         payload_json = EXCLUDED.payload_json,
         updated_at = NOW()`,
      [params.snapshotKey, params.dateISO, params.capturedAtVN, JSON.stringify(params.payload || {})]
    );
  } catch (err: any) {
    console.error("[PostgresSync] saveServiceSnapshotToDb error:", err?.message);
  }
}

export async function loadServiceSnapshotFromDb(snapshotKey: string): Promise<{
  dateISO: string;
  capturedAtVN: string;
  payload: any;
} | null> {
  const pool = getPool();
  if (!pool) {
    return inMemoryServiceSnapshots.get(snapshotKey) || null;
  }

  try {
    await ensureSchema(pool);
    const res = await pool.query<{
      date_iso: string;
      captured_at_vn: string;
      payload_json: any;
    }>(
      `SELECT date_iso, captured_at_vn, payload_json FROM his_telegram_service_snapshots WHERE snapshot_key = $1 LIMIT 1`,
      [snapshotKey]
    );
    if (!res.rows[0]) {
      return inMemoryServiceSnapshots.get(snapshotKey) || null;
    }
    return {
      dateISO: res.rows[0].date_iso,
      capturedAtVN: res.rows[0].captured_at_vn,
      payload: res.rows[0].payload_json,
    };
  } catch {
    return inMemoryServiceSnapshots.get(snapshotKey) || null;
  }
}

export function getSharedPgPool(): Pool | null {
  return getPool();
}

export async function resolvePgRequestActor(req: Request) {
  const pool = getPool();
  if (!pool) return null;
  const session = (req as AuthedRequest).pgSession;
  if (!session) return null;
  const ctx = await resolveServerRbacContext(pool, session);
  return {
    session,
    ...ctx,
  };
}

export async function loadAppMetaJsonForServer<T = any>(metaKey: string): Promise<T | null> {
  const cleanKey = String(metaKey || "").trim();
  const pool = getPool();
  if (!pool || !cleanKey) return null;
  try {
    await ensureSchema(pool);
    const res = await pool.query<{ meta_value: string }>(
      `SELECT meta_value FROM app_meta WHERE meta_key = $1 LIMIT 1`,
      [cleanKey]
    );
    const raw = res.rows[0]?.meta_value;
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function saveAppMetaJsonForServer(metaKey: string, value: unknown): Promise<void> {
  const cleanKey = String(metaKey || "").trim();
  const pool = getPool();
  if (!pool || !cleanKey) return;
  try {
    await ensureSchema(pool);
    await pool.query(
      `INSERT INTO app_meta (meta_key, meta_value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (meta_key)
       DO UPDATE SET meta_value = EXCLUDED.meta_value, updated_at = NOW()`,
      [cleanKey, JSON.stringify(value)]
    );
    markFallbackWrite("meta_telegram", cleanKey);
  } catch (err: any) {
    console.error("[PostgresSync] saveAppMetaJsonForServer error:", err?.message);
  }
}



