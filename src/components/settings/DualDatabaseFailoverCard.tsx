import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  Database,
  GitCompare,
  History,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { postgresSyncService } from '../../services/postgresSyncService';
import { DatabaseSyncWizardModal, type DbSyncDirection } from './DatabaseSyncWizardModal';

type DbProviderLabel = 'Neon' | 'Supabase' | 'PostgreSQL' | 'none';
type DbActiveRole = 'primary' | 'fallback' | 'none';
type DbSwitchMode = 'auto' | 'primary' | 'fallback';

interface DbEndpointSummary {
  configured: boolean;
  provider: DbProviderLabel;
  hostLabel: string | null;
}

interface TableSyncStat {
  table: string;
  scanned: number;
  upserted: number;
  skipped: number;
  error?: string;
}

interface DatabaseSyncReport {
  direction: 'fallback_to_primary' | 'primary_to_fallback';
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  success: boolean;
  totalScanned: number;
  totalUpserted: number;
  totalSkipped: number;
  tables: TableSyncStat[];
  error?: string;
}

interface FailoverStatusResponse {
  mode: DbSwitchMode;
  activeDbRole: DbActiveRole;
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
  lastSyncReport: DatabaseSyncReport | null;
}

function formatTime(ms: number | null): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('vi-VN');
}

export const DualDatabaseFailoverCard: React.FC = () => {
  const [status, setStatus] = useState<FailoverStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [wizardState, setWizardState] = useState<{
    open: boolean;
    direction: DbSyncDirection;
    initialStep: number;
    tab: 'wizard' | 'history';
  }>({ open: false, direction: 'fallback_to_primary', initialStep: 1, tab: 'wizard' });

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/db-failover/status', {
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return;
      }
      setStatus(data as FailoverStatusResponse);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleProbePrimary = async () => {
    setBusyAction('probe');
    setMessage(null);
    try {
      const res = await fetch('/api/admin/db-failover/probe-primary', {
        method: 'POST',
        headers: postgresSyncService.getAuthHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (data?.status) setStatus(data.status as FailoverStatusResponse);
      if (data?.awaitingReview) {
        setMessage({
          type: 'warn',
          text: 'Neon đã hoạt động lại! Hệ thống KHÔNG tự động ghi đè để bảo vệ dữ liệu đang có trên Supabase. Hãy mở Trình đối chiếu 9 bước để xem chênh lệch và xác nhận.',
        });
      } else if (data?.recovered) {
        setMessage({
          type: 'ok',
          text: 'Neon đã hoạt động lại (không có dữ liệu chờ đồng bộ từ Supabase) và đã chuyển về nguồn chính.',
        });
      } else if (data?.primaryReachable) {
        setMessage({
          type: 'ok',
          text: 'Kết nối Neon ổn định và đã sẵn sàng.',
        });
      } else {
        setMessage({
          type: 'warn',
          text: data?.error || 'Neon vẫn đang tạm bị giới hạn hạn mức.',
        });
      }
    } catch {
      setMessage({ type: 'err', text: 'Không thể gửi yêu cầu kiểm tra Neon.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleModeChange = async (mode: DbSwitchMode) => {
    setBusyAction(`mode_${mode}`);
    setMessage(null);
    try {
      const res = await fetch('/api/admin/db-failover/mode', {
        method: 'POST',
        headers: {
          ...postgresSyncService.getAuthHeaders(),
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ mode }),
      });
      const data = await res.json().catch(() => null);
      if (data?.status) setStatus(data.status as FailoverStatusResponse);
      if (!res.ok || !data?.success) {
        setMessage({ type: 'err', text: data?.error || 'Không thể đổi chế độ chuyển đổi.' });
      } else {
        setMessage({
          type: 'ok',
          text:
            mode === 'auto'
              ? 'Đã bật chế độ Tự động (ưu tiên Neon, tự chuyển Supabase khi hết hạn mức; khi Neon mở lại sẽ cảnh báo để bạn đối chiếu trước khi đồng bộ).'
              : mode === 'fallback'
              ? 'Đã chuyển tạm sang dùng Supabase.'
              : 'Đã chuyển về ưu tiên Neon.',
        });
      }
    } catch {
      setMessage({ type: 'err', text: 'Không thể cập nhật chế độ cơ sở dữ liệu.' });
    } finally {
      setBusyAction(null);
    }
  };

  if (!status && !loading) {
    return null;
  }

  const activeProviderLabel =
    status?.activeDbRole === 'fallback'
      ? status.fallback.provider
      : status?.activeDbRole === 'primary'
      ? status.primary.provider
      : 'Chưa kết nối';

  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl p-5 border border-[#DFE7F0] dark:border-slate-700/80 shadow-xs space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DFE7F0] dark:border-slate-800 pb-3">
        <div className="flex items-center gap-2">
          <ArrowLeftRight className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
          <h3 className="text-sm font-bold text-[#263445] dark:text-slate-100">
            Dự phòng &amp; Đồng bộ 2 nguồn PostgreSQL (Neon ↔ Supabase)
          </h3>
        </div>
        <div className="flex items-center gap-2">
          {status && (
            <span
              className={`text-[11px] font-bold px-2.5 py-0.5 rounded-md border ${
                status.activeDbRole === 'fallback'
                  ? 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800'
                  : status.activeDbRole === 'primary'
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800'
                  : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
              }`}
            >
              Đang dùng: {activeProviderLabel}
            </span>
          )}
          <button
            type="button"
            onClick={() => void loadStatus()}
            disabled={loading || Boolean(busyAction)}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
        </div>
      </div>

      {status && (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {/* Primary Endpoint */}
            <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                  <Database className="w-3.5 h-3.5 text-emerald-600" />
                  Nguồn chính: {status.primary.configured ? status.primary.provider : 'Chưa cấu hình'}
                </span>
                {status.primary.configured && (
                  <span
                    className={`text-[10.5px] font-bold px-2 py-0.5 rounded-md ${
                      status.primaryQuotaBlocked
                        ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300'
                        : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300'
                    }`}
                  >
                    {status.primaryQuotaBlocked ? 'Đang chạm giới hạn' : 'Sẵn sàng'}
                  </span>
                )}
              </div>
              <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                {status.primary.hostLabel || 'EXTERNAL_DATABASE_URL chưa được đặt'}
              </div>
            </div>

            {/* Fallback Endpoint */}
            <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-sky-600" />
                  Nguồn dự phòng: {status.fallback.configured ? status.fallback.provider : 'Chưa cấu hình'}
                </span>
                <span
                  className={`text-[10.5px] font-bold px-2 py-0.5 rounded-md ${
                    status.fallback.configured
                      ? 'bg-sky-100 text-sky-700 dark:bg-sky-950/70 dark:text-sky-300'
                      : 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
                  }`}
                >
                  {status.fallback.configured ? 'Đã kết nối biến' : 'Chưa kích hoạt'}
                </span>
              </div>
              <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                {status.fallback.hostLabel || 'SUPABASE_DATABASE_URL chưa được đặt'}
              </div>
            </div>
          </div>

          {status.primaryRecoveredAwaitingReview && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 flex flex-wrap items-center justify-between gap-2.5 text-xs text-amber-900 dark:text-amber-100">
              <div className="flex items-start gap-2 flex-1 min-w-[220px]">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                <div>
                  <strong>Neon đã phục hồi — đang chờ Quản trị viên đối chiếu!</strong> Hệ thống tạm giữ Supabase để không làm mất dữ liệu phát sinh và <strong>không tự động ghi đè</strong>.
                </div>
              </div>
              <button
                type="button"
                onClick={() =>
                  setWizardState({
                    open: true,
                    direction: 'fallback_to_primary',
                    initialStep: 2,
                    tab: 'wizard',
                  })
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold"
              >
                <GitCompare className="w-3.5 h-3.5" />
                Kiểm tra chênh lệch ngay
              </button>
            </div>
          )}

          {status.pendingSyncToPrimary && !status.primaryRecoveredAwaitingReview && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <strong>Có dữ liệu mới đang lưu trên Supabase</strong>{status.lastFallbackWriteGroup ? ` (gần nhất: ${status.lastFallbackWriteGroup})` : ''} — khi Neon mở lại, hệ thống sẽ <strong>cảnh báo để bạn kiểm tra chênh lệch và xác nhận</strong> trước khi đồng bộ (không tự động ghi đè).
              </div>
            </div>
          )}

          {!status.fallback.configured && (
            <div className="p-3.5 rounded-xl bg-sky-50/70 dark:bg-sky-950/30 border border-sky-200/80 dark:border-sky-800/60 text-[11.5px] text-slate-700 dark:text-slate-300 space-y-1">
              <div className="font-bold text-slate-900 dark:text-slate-100">
                Cách kích hoạt Supabase làm nguồn dự phòng:
              </div>
              <ol className="list-decimal list-inside space-y-0.5 leading-relaxed">
                <li>Tạo dự án PostgreSQL miễn phí trên <strong>supabase.com</strong> và sao chép chuỗi kết nối Session/Transaction Pooler (<code className="font-mono">postgresql://...</code>).</li>
                <li>Thêm biến môi trường <code className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-800 font-mono font-bold border border-sky-200 dark:border-slate-700">SUPABASE_DATABASE_URL</code> vào mục <strong>Secrets</strong> trên máy chủ.</li>
                <li>Khởi động lại ứng dụng: khi Neon hết hạn mức, hệ thống tự chuyển sang Supabase; khi Neon mở lại sẽ cảnh báo để bạn đối chiếu theo từng nhóm/tháng trước khi đồng bộ về Neon.</li>
              </ol>
            </div>
          )}

          {/* Mode Selector & Actions */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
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
                  onClick={() => void handleModeChange(m)}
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
                disabled={!status.primary.configured || Boolean(busyAction)}
                onClick={() => void handleProbePrimary()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11.5px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'probe' ? 'animate-spin' : ''}`} />
                Kiểm tra Neon ngay
              </button>
              <button
                type="button"
                disabled={!status.primary.configured || !status.fallback.configured || Boolean(busyAction)}
                onClick={() =>
                  setWizardState({
                    open: true,
                    direction: 'fallback_to_primary',
                    initialStep: 1,
                    tab: 'wizard',
                  })
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11.5px] font-bold rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-40"
              >
                <GitCompare className="w-3.5 h-3.5" />
                Đối chiếu &amp; Đồng bộ 9 bước (Supabase → Neon)
              </button>
              <button
                type="button"
                disabled={!status.primary.configured || !status.fallback.configured || Boolean(busyAction)}
                onClick={() =>
                  setWizardState({
                    open: true,
                    direction: 'primary_to_fallback',
                    initialStep: 1,
                    tab: 'wizard',
                  })
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11.5px] font-semibold rounded-lg border border-sky-200 bg-sky-50 hover:bg-sky-100 text-sky-800 dark:border-sky-800 dark:bg-sky-950/60 dark:text-sky-200 disabled:opacity-40"
              >
                <ArrowRight className="w-3.5 h-3.5" />
                Sao lưu có kiểm soát (Neon → Supabase)
              </button>
              <button
                type="button"
                onClick={() =>
                  setWizardState({
                    open: true,
                    direction: 'fallback_to_primary',
                    initialStep: 1,
                    tab: 'history',
                  })
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11.5px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <History className="w-3.5 h-3.5" />
                Lịch sử &amp; Sao lưu
              </button>
            </div>
          </div>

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
              {message.type === 'ok' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              )}
              <span>{message.text}</span>
            </div>
          )}

          {status.lastSyncReport && (
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700/80 text-[11px] space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 font-semibold text-slate-700 dark:text-slate-200">
                <span>
                  Lần đồng bộ gần nhất:{' '}
                  {status.lastSyncReport.direction === 'fallback_to_primary'
                    ? 'Supabase → Neon'
                    : 'Neon → Supabase'}
                </span>
                <span className="text-slate-500 dark:text-slate-400">
                  {formatTime(status.lastSyncReport.finishedAtMs)} · {status.lastSyncReport.durationMs}ms
                </span>
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                Đã quét <strong>{status.lastSyncReport.totalScanned}</strong> · Cập nhật{' '}
                <strong>{status.lastSyncReport.totalUpserted}</strong> · Bỏ qua bản cũ/trùng{' '}
                <strong>{status.lastSyncReport.totalSkipped}</strong>
              </div>
              {status.lastSyncReport.error && (
                <div className="text-rose-600 dark:text-rose-300">{status.lastSyncReport.error}</div>
              )}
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
        onStatusUpdated={() => void loadStatus()}
      />
    </div>
  );
};
