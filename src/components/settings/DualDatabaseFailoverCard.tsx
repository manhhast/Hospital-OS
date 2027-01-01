import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Clock,
  Database,
  GitCompare,
  History,
  Layers,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Wrench,
} from 'lucide-react';
import { postgresSyncService } from '../../services/postgresSyncService';
import { DatabaseSyncWizardModal, type DbSyncDirection } from './DatabaseSyncWizardModal';

type DbProviderLabel = 'Neon' | 'Supabase' | 'PostgreSQL' | 'none';
type DbActiveRole = 'primary' | 'fallback' | 'none';
type DbSwitchMode = 'auto' | 'primary' | 'fallback';
type HaDbState = 'PRIMARY_NEON' | 'BACKUP_SUPABASE' | 'RECOVERING' | 'VERIFYING' | 'FAILED';
type FailbackPolicy = 'auto_when_clean' | 'always_confirm';
type PanelTab = 'schedule' | 'outbox' | 'conflicts' | 'history';

interface DbEndpointSummary {
  configured: boolean;
  provider: DbProviderLabel;
  hostLabel: string | null;
}

interface ProbeSummary {
  category: string;
  reachable: boolean;
  canRead: boolean;
  canWrite: boolean;
  latencyMs: number;
  checkedAtMs: number;
  summaryVi: string;
}

interface FailoverEventItem {
  id: string;
  atMs: number;
  fromState: HaDbState;
  toState: HaDbState;
  eventType: string;
  category: string;
  reason: string;
  detail: string;
  checksPerformed: number;
}

interface FailoverEngineSnapshot {
  haState: HaDbState;
  singleWriterDb: 'primary' | 'fallback' | 'none';
  neonCategory: string;
  supabaseCategory: string;
  neonLastProbe: ProbeSummary | null;
  supabaseLastProbe: ProbeSummary | null;
  consecutivePrimaryFailures: number;
  consecutivePrimaryHealthy: number;
  lastTransitionAtMs: number | null;
  lastFailoverAtMs: number | null;
  lastFailoverReason: string | null;
  lastFailoverCategory: string | null;
  standbyEnteredAtMs: number | null;
  standbyDwellRemainingMs: number;
  recentEvents: FailoverEventItem[];
}

interface RecoveryRuntime {
  policy: FailbackPolicy;
  inProgress: boolean;
  attempts: number;
  nextRetryAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastSuccessAtMs: number | null;
  lastError: string | null;
}

interface FailoverStatusResponse {
  mode: DbSwitchMode;
  activeDbRole: DbActiveRole;
  haState?: HaDbState;
  singleWriterDb?: 'primary' | 'fallback' | 'none';
  failoverEngine?: FailoverEngineSnapshot;
  recovery?: RecoveryRuntime;
  primary: DbEndpointSummary;
  fallback: DbEndpointSummary;
  primaryQuotaBlocked: boolean;
  primaryRetryAfterMs: number;
  lastFailoverAtMs: number | null;
  lastFailoverReason: string | null;
  pendingSyncToPrimary: boolean;
  primaryRecoveredAwaitingReview?: boolean;
  lastFallbackWriteMs?: number | null;
  lastFallbackWriteGroup?: string | null;
  recoveredDetectedAtMs?: number | null;
  syncInProgress: boolean;
  lastSyncReport: {
    direction: 'fallback_to_primary' | 'primary_to_fallback';
    finishedAtMs: number;
    durationMs: number;
    success: boolean;
    totalScanned: number;
    totalUpserted: number;
    totalSkipped: number;
    error?: string;
  } | null;
}

interface IncrementalStatusResponse {
  configured: boolean;
  dualDbReady: boolean;
  timezone?: string;
  cronSecretConfigured?: boolean;
  nextScheduledRunAtMs?: number | null;
  checkpoint?: {
    lastOutboxId: number;
    lastRunDateVn: string | null;
    lastSuccessAtMs: number | null;
    lastAttemptAtMs: number | null;
    lastStatus: string | null;
    lastError: string | null;
    totalSyncedRows: number;
    config: {
      enabled: boolean;
      hourVn: number;
      minuteVn: number;
      batchSize: number;
      maxEventsPerRun: number;
      maxAttempts: number;
      baseRetryMs: number;
      retentionDays: number;
      bootstrapCompleted: boolean;
    };
  };
  queue?: {
    pending: number;
    processing: number;
    failed: number;
    deadLetter: number;
    synced: number;
    skipped: number;
    staleLeases: number;
  };
}

interface OutboxRow {
  id: number;
  tableName: string;
  op: 'I' | 'U' | 'D';
  pkKey: string;
  status: string;
  attempts: number;
  changedAtMs: number;
  lastError: string | null;
}

interface ConflictRow {
  id: string;
  tableName: string;
  pkKey: string;
  conflictType: string;
  sourceOp: 'I' | 'U' | 'D';
  sourceRowJson: Record<string, unknown> | null;
  targetRowJson: Record<string, unknown> | null;
  status: string;
  createdAtMs: number;
}

interface HistoryRow {
  id: string;
  direction: string;
  startedAtMs: number;
  durationMs: number;
  actorName: string;
  status: string;
  summary?: {
    totalUpserted?: number;
    totalDeleted?: number;
    totalSkipped?: number;
    failedEvents?: number;
  };
  errorMessage?: string | null;
}

const HEALTH_LABEL_VI: Record<string, { label: string; cls: string }> = {
  healthy: { label: 'Ổn định', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800' },
  quota_exceeded: { label: 'Hết quota', cls: 'bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800' },
  transient_disconnect: { label: 'Mất kết nối', cls: 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800' },
  paused_or_suspended: { label: 'Tạm dừng', cls: 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800' },
  auth_error: { label: 'Lỗi xác thực', cls: 'bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800' },
  write_failure: { label: 'Lỗi ghi', cls: 'bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800' },
  query_error: { label: 'Lỗi truy vấn', cls: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700' },
};

const HA_STATE_META: Record<HaDbState, { label: string; cls: string }> = {
  PRIMARY_NEON: { label: 'PRIMARY_NEON', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800' },
  BACKUP_SUPABASE: { label: 'BACKUP_SUPABASE', cls: 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-700' },
  RECOVERING: { label: 'RECOVERING', cls: 'bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800' },
  VERIFYING: { label: 'VERIFYING', cls: 'bg-indigo-50 text-indigo-800 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800' },
  FAILED: { label: 'FAILED', cls: 'bg-rose-50 text-rose-800 border-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-700' },
};

const CONFLICT_TYPE_VI: Record<string, string> = {
  concurrent_update: 'Sửa song song ở 2 DB',
  delete_vs_update: 'Xóa trên Supabase / sửa trên Neon',
  update_vs_delete: 'Sửa trên Supabase / xóa trên Neon',
  manual_cell_protected: 'Ô nhập tay được bảo vệ',
  unique_code_collision: 'Trùng mã duy nhất',
};

function formatTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
}

function pad2(n: number): string {
  return String(Math.max(0, n)).padStart(2, '0');
}

function previewCompactJson(obj: Record<string, unknown> | null): string {
  if (!obj) return '(đã xóa / không tồn tại)';
  try {
    const s = JSON.stringify(obj);
    return s.length > 220 ? `${s.slice(0, 217)}...` : s;
  } catch {
    return '[dữ liệu]';
  }
}

export const DualDatabaseFailoverCard: React.FC = () => {
  const [status, setStatus] = useState<FailoverStatusResponse | null>(null);
  const [incStatus, setIncStatus] = useState<IncrementalStatusResponse | null>(null);
  const [outboxEvents, setOutboxEvents] = useState<OutboxRow[]>([]);
  const [outboxFilter, setOutboxFilter] = useState<'actionable' | 'failed' | 'dead_letter' | 'synced'>('actionable');
  const [conflicts, setConflicts] = useState<ConflictRow[]>([]);
  const [openConflictsCount, setOpenConflictsCount] = useState(0);
  const [historyRows, setHistoryRows] = useState<HistoryRow[]>([]);
  const [failoverEvents, setFailoverEvents] = useState<FailoverEventItem[]>([]);
  const [activeTab, setActiveTab] = useState<PanelTab>('schedule');
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [confirmMode, setConfirmMode] = useState<DbSwitchMode | null>(null);
  const [confirmInput, setConfirmInput] = useState('');
  const [scheduleDraft, setScheduleDraft] = useState({
    enabled: true,
    hourVn: 1,
    minuteVn: 0,
    batchSize: 200,
    maxAttempts: 5,
    retentionDays: 14,
  });
  const [wizardState, setWizardState] = useState<{
    open: boolean;
    direction: DbSyncDirection;
    initialStep: number;
    tab: 'wizard' | 'history';
  }>({ open: false, direction: 'fallback_to_primary', initialStep: 1, tab: 'wizard' });

  const authHeaders = () => postgresSyncService.getAuthHeaders();

  const loadAll = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const fetchJson = async (url: string, label: string) => {
        const res = await fetch(url, { headers: authHeaders(), credentials: 'include' });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          return {
            ok: false as const,
            label,
            error: data?.error || `HTTP ${res.status}`,
            data: null,
          };
        }
        return { ok: true as const, label, error: null, data };
      };

      const settled = await Promise.allSettled([
        fetchJson('/api/admin/db-failover/status', 'trạng thái failover'),
        fetchJson('/api/admin/db-sync/incremental/status', 'trạng thái đồng bộ gia tăng'),
        fetchJson('/api/admin/db-sync/conflicts?status=open&limit=50', 'danh sách xung đột'),
        fetchJson('/api/admin/db-failover/events', 'sự kiện failover'),
        fetchJson('/api/admin/db-sync/history?limit=20', 'lịch sử đồng bộ'),
      ]);

      const failures: string[] = [];
      const unwrap = (idx: number, fallbackLabel: string) => {
        const item = settled[idx];
        if (item.status === 'rejected') {
          failures.push(fallbackLabel);
          return null;
        }
        if (!item.value.ok) {
          failures.push(`${item.value.label} (${item.value.error})`);
          return null;
        }
        return item.value.data;
      };

      const foRes = unwrap(0, 'trạng thái failover');
      const incRes = unwrap(1, 'trạng thái đồng bộ gia tăng');
      const cfRes = unwrap(2, 'danh sách xung đột');
      const evRes = unwrap(3, 'sự kiện failover');
      const histRes = unwrap(4, 'lịch sử đồng bộ');

      if (foRes?.success) setStatus(foRes as FailoverStatusResponse);
      if (incRes?.success) {
        const typed = incRes as IncrementalStatusResponse;
        setIncStatus(typed);
        if (typed.checkpoint?.config) {
          const c = typed.checkpoint.config;
          setScheduleDraft({
            enabled: c.enabled,
            hourVn: c.hourVn,
            minuteVn: c.minuteVn,
            batchSize: c.batchSize,
            maxAttempts: c.maxAttempts,
            retentionDays: c.retentionDays,
          });
        }
      }
      if (cfRes?.success) {
        setConflicts((cfRes.conflicts || []) as ConflictRow[]);
        setOpenConflictsCount(Number(cfRes.openConflictsCount || 0));
      }
      if (evRes?.success) {
        setFailoverEvents((evRes.events || []) as FailoverEventItem[]);
      }
      if (histRes?.success) {
        setHistoryRows((histRes.items || []) as HistoryRow[]);
      }

      if (failures.length > 0 && !quiet) {
        setMessage({
          type: 'warn',
          text: `Không thể tải đầy đủ: ${failures.join(', ')}.`,
        });
      }
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  const loadOutbox = useCallback(async (filter: typeof outboxFilter) => {
    try {
      const res = await fetch(`/api/admin/db-sync/incremental/outbox?status=${filter}&limit=50`, {
        headers: authHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setMessage({
          type: 'warn',
          text: data?.error || `Không thể tải hàng chờ Outbox (HTTP ${res.status}).`,
        });
        return;
      }
      setOutboxEvents((data.events || []) as OutboxRow[]);
    } catch {
      setMessage({
        type: 'warn',
        text: 'Không thể kết nối để tải hàng chờ Outbox.',
      });
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (activeTab === 'outbox') {
      void loadOutbox(outboxFilter);
    }
  }, [activeTab, outboxFilter, loadOutbox]);

  const runAction = async (
    key: string,
    fn: () => Promise<{ type: 'ok' | 'warn' | 'err'; text: string }>
  ) => {
    setBusyAction(key);
    setMessage(null);
    try {
      const msg = await fn();
      setMessage(msg);
      await loadAll(true);
      if (activeTab === 'outbox') await loadOutbox(outboxFilter);
    } catch {
      setMessage({ type: 'err', text: 'Không thể hoàn tất thao tác. Vui lòng thử lại.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleHealthCheckBoth = () =>
    runAction('health', async () => {
      const res = await fetch('/api/admin/db-failover/health-check', {
        method: 'POST',
        headers: authHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return { type: 'err', text: data?.error || 'Không thể kiểm tra sức khỏe DB.' };
      }
      if (data.transitioned) {
        return { type: 'warn', text: `Đã phát hiện sự cố và chuyển trạng thái sang ${data.haState}.` };
      }
      return {
        type: data.neon?.canWrite && data.supabase?.canWrite ? 'ok' : 'warn',
        text: `Neon: ${data.neon?.summaryVi || '—'} · Supabase: ${data.supabase?.summaryVi || '—'}`,
      };
    });

  const handleRunIncremental = (mode: 'incremental' | 'bootstrap' = 'incremental') =>
    runAction('inc_run', async () => {
      const res = await fetch('/api/admin/db-sync/incremental/run', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ mode }),
      });
      const data = await res.json().catch(() => null);
      if (data?.skipped) {
        return { type: 'warn', text: data.skipReason || 'Đang có phiên đồng bộ khác giữ khóa.' };
      }
      if (!res.ok || !data?.success) {
        return { type: 'err', text: data?.error || `Đồng bộ chưa hoàn tất (lỗi: ${data?.failedEvents || 0}, dead-letter: ${data?.deadLetterEvents || 0}).` };
      }
      return {
        type: 'ok',
        text: `Đồng bộ thành công: ${data.insertedOrUpdated || 0} ghi/cập nhật, ${data.deleted || 0} xóa, ${data.skippedEvents || 0} bỏ qua (checkpoint ${data.checkpointAfter}).`,
      };
    });

  const handleInstallTriggers = () =>
    runAction('triggers', async () => {
      const res = await fetch('/api/admin/db-sync/incremental/install-triggers', {
        method: 'POST',
        headers: authHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return { type: 'err', text: data?.error || 'Không thể cài đặt trigger outbox.' };
      }
      return { type: 'ok', text: `Đã cài đặt/cập nhật trigger outbox cho ${data.installedCount} bảng trên Neon.` };
    });

  const handleSaveSchedule = () =>
    runAction('schedule', async () => {
      const res = await fetch('/api/admin/db-sync/incremental/config', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(scheduleDraft),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return { type: 'err', text: data?.error || 'Không thể lưu lịch đồng bộ.' };
      }
      const saved = data.checkpoint?.config;
      const savedHour = typeof saved?.hourVn === 'number' ? saved.hourVn : scheduleDraft.hourVn;
      const savedMin = typeof saved?.minuteVn === 'number' ? saved.minuteVn : scheduleDraft.minuteVn;
      if (saved) {
        setScheduleDraft({
          enabled: Boolean(saved.enabled),
          hourVn: saved.hourVn,
          minuteVn: saved.minuteVn,
          batchSize: saved.batchSize,
          maxAttempts: saved.maxAttempts,
          retentionDays: saved.retentionDays,
        });
      }
      return {
        type: 'ok',
        text: `Đã lưu lịch đồng bộ ${pad2(savedHour)}:${pad2(savedMin)} (giờ Việt Nam).`,
      };
    });

  const handleRetryFailed = () =>
    runAction('retry', async () => {
      const res = await fetch('/api/admin/db-sync/incremental/retry-failed', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ includeDeadLetter: true, runImmediately: true }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return { type: 'err', text: data?.error || 'Không thể thử lại tác vụ lỗi.' };
      }
      return {
        type: data.requeuedCount > 0 ? 'ok' : 'warn',
        text: data.requeuedCount > 0 ? `Đã xếp lại và thử chạy ${data.requeuedCount} sự kiện lỗi/dead-letter.` : 'Không có tác vụ lỗi nào cần thử lại.',
      };
    });

  const handleRunRecovery = () =>
    runAction('recovery', async () => {
      const res = await fetch('/api/admin/db-sync/recovery/run', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ allowAutoSwitchBack: true }),
      });
      const data = await res.json().catch(() => null);
      if (data?.switchedBackToPrimary) {
        return { type: 'ok', text: `Khôi phục & xác minh đạt 100% (${data.upserted || 0} ghi, ${data.deleted || 0} xóa). Đã chuyển về Neon.` };
      }
      if (data?.awaitingAdminConfirm) {
        return { type: 'warn', text: 'Tất cả kiểm tra đều đạt. Do chính sách luôn hỏi Admin, hệ thống giữ Supabase chờ bạn xác nhận chuyển về Neon.' };
      }
      return { type: 'warn', text: data?.error || 'Chưa chuyển về Neon — hệ thống giữ nguyên Supabase và bảo toàn nhật ký.' };
    });

  const handlePolicyChange = (policy: FailbackPolicy) =>
    runAction('policy', async () => {
      const res = await fetch('/api/admin/db-sync/recovery/policy', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ policy }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return { type: 'err', text: data?.error || 'Không thể cập nhật chính sách.' };
      }
      return {
        type: 'ok',
        text: policy === 'auto_when_clean'
          ? 'Đã bật chính sách tự chuyển về Neon khi 0 xung đột và đối soát đạt 100%.'
          : 'Đã bật chính sách luôn giữ Supabase chờ Admin xác nhận trước khi failback.',
      };
    });

  const handleResolveConflict = (id: string, choice: 'source' | 'target' | 'skip') =>
    runAction(`cf_${id}`, async () => {
      const res = await fetch(`/api/admin/db-sync/conflicts/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ choice }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return { type: 'err', text: data?.error || 'Không thể xử lý xung đột.' };
      }
      return {
        type: 'ok',
        text: `Đã xử lý xung đột (${choice === 'source' ? 'chọn Supabase' : choice === 'target' ? 'giữ Neon' : 'bỏ qua'}). Còn ${data.openConflictsCount} xung đột mở.`,
      };
    });

  const handleExecuteModeSwitch = (mode: DbSwitchMode) =>
    runAction(`mode_${mode}`, async () => {
      const res = await fetch('/api/admin/db-failover/mode', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ mode }),
      });
      const data = await res.json().catch(() => null);
      setConfirmMode(null);
      setConfirmInput('');
      if (!res.ok || !data?.success) {
        return { type: 'err', text: data?.error || 'Không thể đổi chế độ chuyển đổi.' };
      }
      return {
        type: 'ok',
        text: mode === 'auto' ? 'Đã bật chế độ Tự động.' : mode === 'fallback' ? 'Đã chuyển thủ công sang Supabase.' : 'Đã chuyển thủ công về Neon.',
      };
    });

  if (!status && !loading) return null;

  const haState: HaDbState = status?.haState || status?.failoverEngine?.haState || (status?.activeDbRole === 'fallback' ? 'BACKUP_SUPABASE' : 'PRIMARY_NEON');
  const haMeta = HA_STATE_META[haState];
  const neonCat = status?.primaryQuotaBlocked ? 'quota_exceeded' : status?.failoverEngine?.neonCategory || 'healthy';
  const sbCat = status?.failoverEngine?.supabaseCategory || 'healthy';
  const neonHealth = HEALTH_LABEL_VI[neonCat] || HEALTH_LABEL_VI.healthy;
  const sbHealth = HEALTH_LABEL_VI[sbCat] || HEALTH_LABEL_VI.healthy;
  const pendingTotal = (incStatus?.queue?.pending || 0) + (incStatus?.queue?.processing || 0);
  const failedTotal = (incStatus?.queue?.failed || 0) + (incStatus?.queue?.deadLetter || 0);
  const dwellSec = Math.ceil((status?.failoverEngine?.standbyDwellRemainingMs || 0) / 1000);
  const lastSyncMs = incStatus?.checkpoint?.lastSuccessAtMs || status?.lastSyncReport?.finishedAtMs || null;
  const latestErr = incStatus?.checkpoint?.lastError || status?.recovery?.lastError || status?.lastSyncReport?.error || null;
  const activeWriterLabel = status?.singleWriterDb === 'fallback' ? 'Supabase' : status?.singleWriterDb === 'primary' ? 'Neon' : 'Chưa kết nối';
  const currentPolicy: FailbackPolicy = status?.recovery?.policy || 'auto_when_clean';

  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl p-5 border border-[#DFE7F0] dark:border-slate-700/80 shadow-xs space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DFE7F0] dark:border-slate-800 pb-3">
        <div className="flex items-center gap-2">
          <ArrowLeftRight className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
          <h3 className="text-sm font-bold text-[#263445] dark:text-slate-100 uppercase tracking-wide">
            Quản lý đồng bộ cơ sở dữ liệu
          </h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`text-[11px] font-bold px-2.5 py-0.5 rounded-md border ${haMeta.cls}`}>
            {haMeta.label}
          </span>
          <span className="text-[11px] font-semibold px-2.5 py-0.5 rounded-md border bg-slate-50 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700">
            Ghi đơn: {activeWriterLabel}
          </span>
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading || Boolean(busyAction)}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
        </div>
      </div>

      {/* 12 Metrics Grid */}
      {status && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            {/* 1. Neon Status */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="flex items-center justify-between gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                <span className="flex items-center gap-1 font-semibold"><Database className="w-3.5 h-3.5 text-emerald-600" />1. Trạng thái Neon</span>
                {status.primary.configured && <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${neonHealth.cls}`}>{neonHealth.label}</span>}
              </div>
              <div className="text-[11px] font-mono text-slate-700 dark:text-slate-200 truncate">
                {status.primary.configured ? (status.primary.hostLabel || 'Đã cấu hình') : 'Chưa cấu hình'}
              </div>
              {status.failoverEngine?.neonLastProbe && (
                <div className="text-[10px] text-slate-500 tabular-nums">Độ trễ: {status.failoverEngine.neonLastProbe.latencyMs}ms · Lỗi liên tiếp: {status.failoverEngine.consecutivePrimaryFailures}</div>
              )}
            </div>

            {/* 2. Supabase Status */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="flex items-center justify-between gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                <span className="flex items-center gap-1 font-semibold"><ShieldCheck className="w-3.5 h-3.5 text-sky-600" />2. Trạng thái Supabase</span>
                {status.fallback.configured && <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${sbHealth.cls}`}>{sbHealth.label}</span>}
              </div>
              <div className="text-[11px] font-mono text-slate-700 dark:text-slate-200 truncate">
                {status.fallback.configured ? (status.fallback.hostLabel || 'Đã cấu hình') : 'Chưa cấu hình'}
              </div>
              {status.failoverEngine?.supabaseLastProbe && (
                <div className="text-[10px] text-slate-500 tabular-nums">Độ trễ: {status.failoverEngine.supabaseLastProbe.latencyMs}ms</div>
              )}
            </div>

            {/* 3. Active DB */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1"><Activity className="w-3.5 h-3.5 text-indigo-600" />3. DB đang hoạt động</div>
              <div className="text-sm font-bold text-slate-900 dark:text-slate-100">{activeWriterLabel}</div>
              <div className="text-[10px] text-slate-500">Chế độ: {status.mode === 'auto' ? 'Tự động' : status.mode === 'primary' ? 'Ưu tiên Neon' : 'Cố định Supabase'}</div>
            </div>

            {/* 4. Last Sync */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />4. Đồng bộ gần nhất</div>
              <div className="text-xs font-bold text-slate-800 dark:text-slate-100 tabular-nums">{formatTime(lastSyncMs)}</div>
              <div className="text-[10px] text-slate-500">Checkpoint: #{incStatus?.checkpoint?.lastOutboxId ?? 0}</div>
            </div>

            {/* 5. Next Scheduled Sync */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1"><CalendarClock className="w-3.5 h-3.5 text-sky-600" />5. Lịch đồng bộ kế tiếp</div>
              <div className="text-xs font-bold text-slate-800 dark:text-slate-100 tabular-nums">
                {incStatus?.checkpoint?.config.enabled ? formatTime(incStatus.nextScheduledRunAtMs) : 'Đang tắt'}
              </div>
              <div className="text-[10px] text-slate-500">Hằng ngày {pad2(scheduleDraft.hourVn)}:{pad2(scheduleDraft.minuteVn)} (VN)</div>
            </div>

            {/* 6. Total Synced */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1"><Layers className="w-3.5 h-3.5 text-emerald-600" />6. Tổng bản ghi đã đồng bộ</div>
              <div className="text-base font-bold text-slate-900 dark:text-slate-100 tabular-nums">{(incStatus?.checkpoint?.totalSyncedRows || 0).toLocaleString('vi-VN')}</div>
              <div className="text-[10px] text-slate-500">Outbox đã xong: {incStatus?.queue?.synced || 0}</div>
            </div>

            {/* 7. Pending Queue */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1"><Clock className="w-3.5 h-3.5 text-amber-600" />7. Hàng chờ Pending</div>
              <div className={`text-base font-bold tabular-nums ${pendingTotal > 0 ? 'text-amber-700 dark:text-amber-300' : 'text-slate-900 dark:text-slate-100'}`}>{pendingTotal}</div>
              <div className="text-[10px] text-slate-500">Đang xử lý: {incStatus?.queue?.processing || 0} · Treo lease: {incStatus?.queue?.staleLeases || 0}</div>
            </div>

            {/* 8. Failed / Dead-letter */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1"><ShieldAlert className="w-3.5 h-3.5 text-rose-600" />8. Lỗi / Dead-letter</div>
              <div className={`text-base font-bold tabular-nums ${failedTotal > 0 ? 'text-rose-700 dark:text-rose-300' : 'text-slate-900 dark:text-slate-100'}`}>{failedTotal}</div>
              <div className="text-[10px] text-slate-500">Retry: {incStatus?.queue?.failed || 0} · Dead-letter: {incStatus?.queue?.deadLetter || 0}</div>
            </div>

            {/* 9. Outage Start */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">9. Thời điểm sự cố gần nhất</div>
              <div className="text-xs font-bold text-slate-800 dark:text-slate-100 tabular-nums">{formatTime(status.lastFailoverAtMs)}</div>
              <div className="text-[10px] text-slate-500 truncate">{status.lastFailoverReason || 'Chưa ghi nhận sự cố'}</div>
            </div>

            {/* 10. Failover Window */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">10. Phiên Failover</div>
              <div className="text-xs font-bold text-slate-800 dark:text-slate-100 tabular-nums">
                {status.failoverEngine?.standbyEnteredAtMs ? formatTime(status.failoverEngine.standbyEnteredAtMs) : 'Không hoạt động'}
              </div>
              <div className="text-[10px] text-slate-500 tabular-nums">
                {dwellSec > 0 ? `Giữ tối thiểu: còn ${dwellSec}s` : `Ổn định Neon liên tiếp: ${status.failoverEngine?.consecutivePrimaryHealthy || 0}`}
              </div>
            </div>

            {/* 11. Recovery & Conflicts */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">11. Khôi phục &amp; Xung đột</div>
              <div className={`text-xs font-bold ${openConflictsCount > 0 ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'}`}>
                {openConflictsCount > 0 ? `${openConflictsCount} xung đột mở` : '0 xung đột mở'}
              </div>
              <div className="text-[10px] text-slate-500">
                {currentPolicy === 'auto_when_clean' ? 'Tự failback khi sạch' : 'Luôn chờ Admin'} · Lần thử: {status.recovery?.attempts || 0}
              </div>
            </div>

            {/* 12. Latest Error */}
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1">
              <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">12. Cảnh báo / Lỗi gần nhất</div>
              <div className={`text-[11px] font-medium line-clamp-2 ${latestErr ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-700 dark:text-emerald-300'}`}>
                {latestErr || 'Không có lỗi đang chờ xử lý.'}
              </div>
            </div>
          </div>

          {/* Alerts */}
          {(status.pendingSyncToPrimary || status.primaryRecoveredAwaitingReview) && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-100">
              <div className="flex items-start gap-2 flex-1 min-w-[220px]">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                <span>
                  <strong>Có thay đổi đang lưu trên Supabase chờ đồng bộ về Neon</strong>
                  {status.lastFallbackWriteGroup ? ` (gần nhất: ${status.lastFallbackWriteGroup})` : ''}. Hệ thống luôn giữ Supabase phục vụ chính cho tới khi xác minh đạt 100%.
                </span>
              </div>
              <button
                type="button"
                disabled={Boolean(busyAction)}
                onClick={() => void handleRunRecovery()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Khôi phục &amp; Đối soát về Neon
              </button>
            </div>
          )}

          {/* Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-100 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-semibold text-slate-600 dark:text-slate-400 mr-1">Chế độ:</span>
              {(['auto', 'primary', 'fallback'] as DbSwitchMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  disabled={
                    Boolean(busyAction) ||
                    (m === 'primary' && !status.primary.configured) ||
                    (m === 'fallback' && !status.fallback.configured)
                  }
                  onClick={() => {
                    if (m === 'auto') void handleExecuteModeSwitch('auto');
                    else {
                      setConfirmMode(m);
                      setConfirmInput('');
                    }
                  }}
                  className={`px-2.5 py-1 rounded-lg font-semibold border transition-colors disabled:opacity-40 ${
                    status.mode === m
                      ? 'bg-[#263445] text-white border-[#263445] dark:bg-sky-600 dark:border-sky-600'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700'
                  }`}
                >
                  {m === 'auto' ? 'Tự động' : m === 'primary' ? 'Ưu tiên Neon' : 'Dùng Supabase'}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={Boolean(busyAction)}
                onClick={() => void handleHealthCheckBoth()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11.5px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40"
              >
                <Activity className="w-3.5 h-3.5" />
                Kiểm tra Neon &amp; Supabase
              </button>
              <button
                type="button"
                disabled={!incStatus?.dualDbReady || Boolean(busyAction)}
                onClick={() => void handleRunIncremental('incremental')}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11.5px] font-bold rounded-lg bg-sky-600 hover:bg-sky-700 text-white disabled:opacity-40"
              >
                <Play className="w-3.5 h-3.5" />
                Đồng bộ ngay
              </button>
              <button
                type="button"
                disabled={failedTotal === 0 || Boolean(busyAction)}
                onClick={() => void handleRetryFailed()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11.5px] font-semibold rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-800 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200 disabled:opacity-40"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Thử lại lỗi ({failedTotal})
              </button>
              <button
                type="button"
                disabled={!status.primary.configured || !status.fallback.configured || Boolean(busyAction)}
                onClick={() => setWizardState({ open: true, direction: 'fallback_to_primary', initialStep: 1, tab: 'wizard' })}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11.5px] font-bold rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-40"
              >
                <GitCompare className="w-3.5 h-3.5" />
                Đối soát 9 bước
              </button>
              <button
                type="button"
                onClick={() => setWizardState({ open: true, direction: 'fallback_to_primary', initialStep: 1, tab: 'history' })}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11.5px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <History className="w-3.5 h-3.5" />
                Sao lưu SHA-256
              </button>
            </div>
          </div>

          {/* Inline Safe Confirmation for Manual Mode Switch */}
          {confirmMode && (
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="text-rose-900 dark:text-rose-200">
                Xác nhận chuyển thủ công sang <strong>{confirmMode === 'primary' ? 'Neon' : 'Supabase'}</strong>? Nhập <code className="font-mono font-bold px-1 bg-white dark:bg-slate-900 rounded">XAC NHAN</code> để tiếp tục:
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={confirmInput}
                  onChange={(e) => setConfirmInput(e.target.value)}
                  placeholder="XAC NHAN"
                  className="px-2 py-1 text-xs rounded border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 w-28 font-mono"
                />
                <button
                  type="button"
                  disabled={confirmInput.trim().toUpperCase() !== 'XAC NHAN' || Boolean(busyAction)}
                  onClick={() => void handleExecuteModeSwitch(confirmMode)}
                  className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white font-bold disabled:opacity-40"
                >
                  Xác nhận
                </button>
                <button
                  type="button"
                  onClick={() => { setConfirmMode(null); setConfirmInput(''); }}
                  className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200"
                >
                  Hủy
                </button>
              </div>
            </div>
          )}

          {message && (
            <div
              className={`p-2.5 rounded-lg text-xs border flex items-center gap-2 ${
                message.type === 'ok'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200'
                  : message.type === 'warn'
                  ? 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200'
                  : 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-200'
              }`}
            >
              {message.type === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
              <span>{message.text}</span>
            </div>
          )}

          {/* Sub-Tabs */}
          <div className="border-b border-slate-200 dark:border-slate-800 flex flex-wrap gap-1 pt-1">
            {([
              {
                id: 'schedule',
                label: `Lịch ${pad2(incStatus?.checkpoint?.config?.hourVn ?? scheduleDraft.hourVn)}:${pad2(incStatus?.checkpoint?.config?.minuteVn ?? scheduleDraft.minuteVn)} VN & Chính sách`,
                icon: SlidersHorizontal,
              },
              { id: 'outbox', label: `Hàng chờ Outbox (${pendingTotal + failedTotal})`, icon: Layers },
              { id: 'conflicts', label: `Xung đột dữ liệu (${openConflictsCount})`, icon: AlertTriangle },
              { id: 'history', label: 'Lịch sử hoạt động & Failover', icon: History },
            ] as const).map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTab(t.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border-b-2 transition-colors ${
                    activeTab === t.id
                      ? 'border-sky-600 text-sky-700 dark:text-sky-300'
                      : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {t.label}
                </button>
              );
            })}
          </div>

          {/* Tab 1: Schedule & Policy */}
          {activeTab === 'schedule' && (
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/30 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-800 dark:text-slate-100">Lịch đồng bộ gia tăng (Neon → Supabase)</span>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={scheduleDraft.enabled}
                        onChange={(e) => setScheduleDraft((p) => ({ ...p, enabled: e.target.checked }))}
                        className="rounded border-slate-300"
                      />
                      <span>Bật tự động</span>
                    </label>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <label className="space-y-1">
                      <span className="text-[10.5px] text-slate-500">Giờ (VN)</span>
                      <input type="number" min={0} max={23} value={scheduleDraft.hourVn} onChange={(e) => setScheduleDraft((p) => ({ ...p, hourVn: Number(e.target.value) }))} className="w-full px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 tabular-nums" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[10.5px] text-slate-500">Phút</span>
                      <input type="number" min={0} max={59} value={scheduleDraft.minuteVn} onChange={(e) => setScheduleDraft((p) => ({ ...p, minuteVn: Number(e.target.value) }))} className="w-full px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 tabular-nums" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[10.5px] text-slate-500">Cỡ lô</span>
                      <input type="number" min={10} max={500} value={scheduleDraft.batchSize} onChange={(e) => setScheduleDraft((p) => ({ ...p, batchSize: Number(e.target.value) }))} className="w-full px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 tabular-nums" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[10.5px] text-slate-500">Lưu outbox (ngày)</span>
                      <input type="number" min={1} max={90} value={scheduleDraft.retentionDays} onChange={(e) => setScheduleDraft((p) => ({ ...p, retentionDays: Number(e.target.value) }))} className="w-full px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 tabular-nums" />
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={!incStatus?.configured || Boolean(busyAction)}
                      onClick={() => void handleSaveSchedule()}
                      className="px-3 py-1.5 rounded-lg bg-[#263445] hover:bg-slate-800 text-white font-semibold disabled:opacity-40"
                    >
                      Lưu lịch
                    </button>
                    <button
                      type="button"
                      disabled={!incStatus?.configured || Boolean(busyAction)}
                      onClick={() => void handleInstallTriggers()}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold disabled:opacity-40"
                    >
                      <Wrench className="w-3.5 h-3.5" />
                      Cài trigger 24 bảng
                    </button>
                    <button
                      type="button"
                      disabled={!incStatus?.dualDbReady || Boolean(busyAction)}
                      onClick={() => void handleRunIncremental('bootstrap')}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-sky-200 bg-sky-50 hover:bg-sky-100 text-sky-800 font-semibold disabled:opacity-40"
                    >
                      <ArrowRight className="w-3.5 h-3.5" />
                      Đồng bộ nền lần đầu
                    </button>
                  </div>
                  <div className="text-[10.5px] text-slate-500">
                    Webhook lịch ngoài (`DB_SYNC_CRON_SECRET`):{' '}
                    <strong className={incStatus?.cronSecretConfigured ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}>
                      {incStatus?.cronSecretConfigured ? 'Đã cấu hình' : 'Chưa đặt biến môi trường'}
                    </strong>
                  </div>
                </div>

                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/30 space-y-2.5">
                  <div className="font-bold text-slate-800 dark:text-slate-100">Chính sách khôi phục về Neon (Failback)</div>
                  <div className="space-y-2">
                    <label className="flex items-start gap-2 cursor-pointer p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
                      <input
                        type="radio"
                        name="failbackPolicy"
                        checked={currentPolicy === 'auto_when_clean'}
                        onChange={() => void handlePolicyChange('auto_when_clean')}
                        className="mt-0.5"
                      />
                      <div>
                        <div className="font-semibold text-slate-800 dark:text-slate-100">Tự động chuyển khi sạch (auto_when_clean)</div>
                        <div className="text-[10.5px] text-slate-500">Chỉ tự động chuyển về Neon khi 0 xung đột và 100% kiểm tra toàn vẹn + đối chiếu đạt. Nếu có xung đột sẽ giữ Supabase.</div>
                      </div>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
                      <input
                        type="radio"
                        name="failbackPolicy"
                        checked={currentPolicy === 'always_confirm'}
                        onChange={() => void handlePolicyChange('always_confirm')}
                        className="mt-0.5"
                      />
                      <div>
                        <div className="font-semibold text-slate-800 dark:text-slate-100">Luôn chờ Admin xác nhận (always_confirm)</div>
                        <div className="text-[10.5px] text-slate-500">Tự đồng bộ &amp; đối soát kiểm tra nhưng luôn giữ Supabase cho tới khi Quản trị viên bấm xác nhận chuyển về Neon.</div>
                      </div>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Tab 2: Outbox Queue */}
          {activeTab === 'outbox' && (
            <div className="space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1">
                  {(['actionable', 'failed', 'dead_letter', 'synced'] as const).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setOutboxFilter(st)}
                      className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold ${
                        outboxFilter === st
                          ? 'bg-sky-600 text-white border-sky-600'
                          : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {st === 'actionable' ? 'Cần xử lý' : st === 'failed' ? 'Đang retry' : st === 'dead_letter' ? 'Dead-letter' : 'Đã đồng bộ'}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => void loadOutbox(outboxFilter)}
                  className="text-[11px] font-semibold text-sky-700 hover:underline"
                >
                  Tải lại hàng chờ
                </button>
              </div>
              <div className="overflow-x-auto border border-slate-200 dark:border-slate-700 rounded-xl">
                <table className="w-full text-left text-[11.5px]">
                  <thead className="bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                    <tr>
                      <th className="px-3 py-2 font-semibold">ID</th>
                      <th className="px-3 py-2 font-semibold">Bảng</th>
                      <th className="px-3 py-2 font-semibold">Thao tác</th>
                      <th className="px-3 py-2 font-semibold">Khóa</th>
                      <th className="px-3 py-2 font-semibold">Trạng thái</th>
                      <th className="px-3 py-2 font-semibold">Lần thử</th>
                      <th className="px-3 py-2 font-semibold">Thời gian</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {outboxEvents.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-3 py-6 text-center text-slate-400">Không có sự kiện nào trong mục này.</td>
                      </tr>
                    ) : outboxEvents.map((ev) => (
                      <tr key={ev.id} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/30">
                        <td className="px-3 py-2 font-mono tabular-nums">#{ev.id}</td>
                        <td className="px-3 py-2 font-mono">{ev.tableName}</td>
                        <td className="px-3 py-2 font-bold">{ev.op === 'I' ? 'INSERT' : ev.op === 'U' ? 'UPDATE' : 'DELETE'}</td>
                        <td className="px-3 py-2 font-mono max-w-[200px] truncate">{ev.pkKey}</td>
                        <td className="px-3 py-2">
                          <span className="font-semibold">{ev.status}</span>
                          {ev.lastError && <div className="text-[10px] text-rose-600 truncate max-w-[200px]">{ev.lastError}</div>}
                        </td>
                        <td className="px-3 py-2 tabular-nums">{ev.attempts}</td>
                        <td className="px-3 py-2 tabular-nums whitespace-nowrap">{formatTime(ev.changedAtMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Tab 3: Conflicts */}
          {activeTab === 'conflicts' && (
            <div className="space-y-2.5 text-xs">
              {conflicts.length === 0 ? (
                <div className="p-6 text-center rounded-xl border border-dashed border-slate-200 dark:border-slate-700 text-slate-500">
                  Không có xung đột dữ liệu đang chờ xử lý.
                </div>
              ) : conflicts.map((cf) => (
                <div key={cf.id} className="p-3.5 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/40 dark:bg-amber-950/20 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-bold text-slate-900 dark:text-slate-100">
                      {CONFLICT_TYPE_VI[cf.conflictType] || cf.conflictType} · <span className="font-mono text-[11px]">{cf.tableName}</span>
                    </div>
                    <span className="text-[10.5px] text-slate-500 tabular-nums">{formatTime(cf.createdAtMs)}</span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-600 dark:text-slate-300">Khóa: {cf.pkKey}</div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[10.5px]">
                    <div className="p-2 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                      <div className="font-bold text-sky-700 dark:text-sky-300 mb-0.5">Supabase ({cf.sourceOp})</div>
                      <div className="font-mono break-all text-slate-600 dark:text-slate-300">{previewCompactJson(cf.sourceRowJson)}</div>
                    </div>
                    <div className="p-2 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                      <div className="font-bold text-emerald-700 dark:text-emerald-300 mb-0.5">Neon (hiện tại)</div>
                      <div className="font-mono break-all text-slate-600 dark:text-slate-300">{previewCompactJson(cf.targetRowJson)}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button type="button" disabled={Boolean(busyAction)} onClick={() => void handleResolveConflict(cf.id, 'source')} className="px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-700 text-white font-semibold disabled:opacity-40">
                      Chọn Supabase
                    </button>
                    <button type="button" disabled={Boolean(busyAction)} onClick={() => void handleResolveConflict(cf.id, 'target')} className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold disabled:opacity-40">
                      Giữ Neon
                    </button>
                    <button type="button" disabled={Boolean(busyAction)} onClick={() => void handleResolveConflict(cf.id, 'skip')} className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-semibold disabled:opacity-40">
                      Bỏ qua
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Tab 4: History & Failover Events */}
          {activeTab === 'history' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
              <div className="border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 dark:bg-slate-800 font-bold text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700">
                  Sự kiện Failover &amp; Health Check
                </div>
                <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-72 overflow-y-auto">
                  {failoverEvents.length === 0 ? (
                    <div className="p-4 text-center text-slate-400">Chưa ghi nhận chuyển đổi nào.</div>
                  ) : failoverEvents.map((ev) => (
                    <div key={ev.id} className="p-2.5 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-slate-800 dark:text-slate-100">{ev.fromState} → {ev.toState}</span>
                        <span className="text-[10px] text-slate-500 tabular-nums">{formatTime(ev.atMs)}</span>
                      </div>
                      <div className="text-[11px] text-slate-600 dark:text-slate-300">{ev.detail}</div>
                      <div className="text-[10px] font-mono text-slate-400">{ev.category} · {ev.checksPerformed} check</div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden">
                <div className="px-3 py-2 bg-slate-50 dark:bg-slate-800 font-bold text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700">
                  Nhật ký các phiên đồng bộ
                </div>
                <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-72 overflow-y-auto">
                  {historyRows.length === 0 ? (
                    <div className="p-4 text-center text-slate-400">Chưa có lịch sử đồng bộ.</div>
                  ) : historyRows.map((h) => (
                    <div key={h.id} className="p-2.5 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-slate-800 dark:text-slate-100">
                          {h.direction === 'fallback_to_primary' ? 'Supabase → Neon' : 'Neon → Supabase'} · {h.status}
                        </span>
                        <span className="text-[10px] text-slate-500 tabular-nums">{formatTime(h.startedAtMs)}</span>
                      </div>
                      <div className="text-[11px] text-slate-600 dark:text-slate-300">
                        {h.actorName} · {h.durationMs}ms · +{h.summary?.totalUpserted || 0} / -{h.summary?.totalDeleted || 0} / skip {h.summary?.totalSkipped || 0}
                      </div>
                      {h.errorMessage && <div className="text-[10.5px] text-rose-600 dark:text-rose-300">{h.errorMessage}</div>}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <DatabaseSyncWizardModal
        isOpen={wizardState.open}
        initialDirection={wizardState.direction}
        initialStep={wizardState.initialStep}
        initialTab={wizardState.tab}
        onClose={() => setWizardState((prev) => ({ ...prev, open: false }))}
        onStatusUpdated={() => void loadAll(true)}
      />
    </div>
  );
};
