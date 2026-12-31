import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  Download,
  FileCheck2,
  History,
  Layers,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import { postgresSyncService } from '../../services/postgresSyncService';

export type DbSyncDirection = 'fallback_to_primary' | 'primary_to_fallback';
export type GroupSyncStrategy = 'reconcile' | 'append_missing' | 'replace_all' | 'by_month' | 'skip';
export type ConflictResolutionChoice = 'source' | 'target' | 'skip';

export interface DbConnectionHealth {
  role: 'primary' | 'fallback';
  endpoint: { configured: boolean; provider: string; hostLabel: string | null };
  reachable: boolean;
  canRead: boolean;
  canWrite: boolean;
  quotaBlocked: boolean;
  latencyMs: number;
  existingTablesCount: number;
  expectedTablesCount: number;
  missingTables: string[];
  incompatibleTables: { table: string; missingPrimaryKeys: string[] }[];
  schemaCompatible: boolean;
  checkedAtMs: number;
  error?: string;
}

export interface DiffRecordItem {
  key: string;
  table: string;
  groupId: string;
  entityType?: string;
  monthKey?: string;
  pk: string;
  label: string;
  category: 'source_only' | 'target_only' | 'identical' | 'different' | 'dependent' | 'conflict';
  changedFields: string[];
  sourceUpdatedAtMs: number;
  targetUpdatedAtMs: number;
  sourcePreview: Record<string, unknown> | null;
  targetPreview: Record<string, unknown> | null;
  conflictReason?: string;
  dependencyNote?: string;
  isManualCell?: boolean;
  suggestedAction: ConflictResolutionChoice;
}

export interface MonthDiffSummary {
  monthKey: string;
  label: string;
  sourceCount: number;
  targetCount: number;
  sourceOnly: number;
  targetOnly: number;
  different: number;
  identical: number;
  recommendation: 'sync_from_source' | 'keep_target' | 'reconcile' | 'identical';
  defaultSelected: boolean;
}

export interface GroupDiffSummary {
  groupId: string;
  label: string;
  description: string;
  defaultStrategy: GroupSyncStrategy;
  allowedStrategies: GroupSyncStrategy[];
  supportsMonthSelection: boolean;
  sourceCount: number;
  targetCount: number;
  sourceOnly: number;
  targetOnly: number;
  identical: number;
  different: number;
  dependent: number;
  conflict: number;
  sampleDifferences: DiffRecordItem[];
  conflicts: DiffRecordItem[];
  months?: MonthDiffSummary[];
}

export interface DatabaseDiffReport {
  id: string;
  direction: DbSyncDirection;
  sourceProvider: string;
  targetProvider: string;
  generatedAtMs: number;
  durationMs: number;
  groups: GroupDiffSummary[];
  totals: {
    sourceCount: number;
    targetCount: number;
    sourceOnly: number;
    targetOnly: number;
    identical: number;
    different: number;
    dependent: number;
    conflict: number;
  };
  protectedMetaKeysFound: string[];
  excludedMetaKeysSkipped: number;
  symbolCodeCollisions: Array<{ code: string; sourceId: string; targetId: string }>;
  orphanWarnings: string[];
  hasAnyDifference: boolean;
}

export interface SnapshotSummary {
  id: string;
  targetRole: 'primary' | 'fallback';
  direction: DbSyncDirection;
  createdById: string;
  createdByName: string;
  createdAtMs: number;
  rowCounts: Record<string, number>;
  totalRows: number;
  checksumSha256: string;
  sizeBytes: number;
  verified: boolean;
  restoredAtMs: number | null;
}

export interface ControlledSyncAuditEntry {
  id: string;
  direction: DbSyncDirection;
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  actorId: string;
  actorName: string;
  status: 'success' | 'partial' | 'failed' | 'rolled_back' | 'restored';
  groups: Array<{
    groupId: string;
    label: string;
    strategy: GroupSyncStrategy;
    selectedMonths?: string[];
    status: 'success' | 'skipped' | 'failed';
    scanned: number;
    insertedOrUpdated: number;
    skipped: number;
    deleted: number;
    conflictsHandled: number;
    error?: string;
  }>;
  beforeCounts: Record<string, number>;
  afterCounts: Record<string, number>;
  summary: {
    totalScanned: number;
    totalUpserted: number;
    totalSkipped: number;
    totalDeleted: number;
    totalConflictsHandled: number;
  };
  snapshotId: string | null;
  errorMessage?: string;
  conflicts: Array<{ key: string; reason: string; action: string }>;
  verification: {
    passed: boolean;
    checks: Array<{ name: string; ok: boolean; detail: string }>;
  };
}

interface Props {
  isOpen: boolean;
  initialDirection?: DbSyncDirection;
  initialStep?: number;
  initialTab?: 'wizard' | 'history';
  onClose: () => void;
  onStatusUpdated?: () => void;
}

const STRATEGY_LABELS: Record<GroupSyncStrategy, { label: string; hint: string }> = {
  reconcile: {
    label: 'Đối chiếu từng bản ghi',
    hint: 'So sánh từng bản ghi theo khóa chính, giữ bản mới hơn và bảo vệ ô nhập tay.',
  },
  append_missing: {
    label: 'Chỉ thêm bản thiếu',
    hint: 'Không ghi đè hay xóa dữ liệu đã có ở đích; chỉ bổ sung bản ghi chưa tồn tại.',
  },
  by_month: {
    label: 'Chọn theo từng tháng',
    hint: 'Chỉ đồng bộ các tháng bạn đánh dấu — bảo vệ tuyệt đối các tháng còn lại.',
  },
  replace_all: {
    label: 'Thay thế toàn bộ (cần xác nhận)',
    hint: 'Ghi đè toàn bộ nhóm ở đích cho giống nguồn (xóa bản ghi thừa ở đích).',
  },
  skip: {
    label: 'Bỏ qua nhóm này',
    hint: 'Không đọc/ghi thay đổi vào nhóm dữ liệu này.',
  },
};

const WIZARD_STEPS = [
  { id: 1, label: 'Kết nối' },
  { id: 2, label: 'Phân tích' },
  { id: 3, label: 'Đối chiếu' },
  { id: 4, label: 'Chiến lược' },
  { id: 5, label: 'Sao lưu' },
  { id: 6, label: 'Xác nhận' },
  { id: 7, label: 'Thực thi' },
  { id: 8, label: 'Kiểm chứng' },
  { id: 9, label: 'Tổng kết' },
];

function formatTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('vi-VN');
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const DatabaseSyncWizardModal: React.FC<Props> = ({
  isOpen,
  initialDirection = 'fallback_to_primary',
  initialStep = 1,
  initialTab = 'wizard',
  onClose,
  onStatusUpdated,
}) => {
  const [activeTab, setActiveTab] = useState<'wizard' | 'history'>(initialTab);
  const [step, setStep] = useState<number>(initialStep);
  const [direction, setDirection] = useState<DbSyncDirection>(initialDirection);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [primaryHealth, setPrimaryHealth] = useState<DbConnectionHealth | null>(null);
  const [fallbackHealth, setFallbackHealth] = useState<DbConnectionHealth | null>(null);
  const [diffReport, setDiffReport] = useState<DatabaseDiffReport | null>(null);

  const [groupStrategies, setGroupStrategies] = useState<Record<string, GroupSyncStrategy>>({});
  const [selectedMonthsMap, setSelectedMonthsMap] = useState<Record<string, string[]>>({});
  const [resolutionOverrides, setResolutionOverrides] = useState<Record<string, ConflictResolutionChoice>>({});
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<SnapshotSummary | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [switchToPrimaryAfter, setSwitchToPrimaryAfter] = useState(true);
  const [auditResult, setAuditResult] = useState<ControlledSyncAuditEntry | null>(null);

  const [historyItems, setHistoryItems] = useState<ControlledSyncAuditEntry[]>([]);
  const [snapshotItems, setSnapshotItems] = useState<SnapshotSummary[]>([]);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const sourceLabel = direction === 'fallback_to_primary' ? 'Supabase' : 'Neon';
  const targetLabel = direction === 'fallback_to_primary' ? 'Neon' : 'Supabase';

  const authJsonHeaders = useCallback(
    () => ({
      ...postgresSyncService.getAuthHeaders(),
      'Content-Type': 'application/json',
    }),
    []
  );

  const loadHistoryAndSnapshots = useCallback(async () => {
    try {
      const [hRes, sRes] = await Promise.all([
        fetch('/api/admin/db-sync/history', {
          headers: postgresSyncService.getAuthHeaders(),
          credentials: 'include',
        }),
        fetch('/api/admin/db-sync/snapshots', {
          headers: postgresSyncService.getAuthHeaders(),
          credentials: 'include',
        }),
      ]);
      const hData = await hRes.json().catch(() => null);
      const sData = await sRes.json().catch(() => null);
      if (hData?.success && Array.isArray(hData.items)) setHistoryItems(hData.items);
      if (sData?.success && Array.isArray(sData.items)) setSnapshotItems(sData.items);
    } catch {
      // ignore
    }
  }, []);

  const runInspect = useCallback(async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/db-sync/inspect', {
        method: 'POST',
        headers: authJsonHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setErrorMsg(data?.error || 'Không thể kiểm tra kết nối 2 cơ sở dữ liệu.');
        return false;
      }
      setPrimaryHealth(data.primary);
      setFallbackHealth(data.fallback);
      onStatusUpdated?.();
      return true;
    } catch {
      setErrorMsg('Lỗi mạng khi kiểm tra kết nối cơ sở dữ liệu.');
      return false;
    } finally {
      setBusy(false);
    }
  }, [authJsonHeaders, onStatusUpdated]);

  const runDiff = useCallback(
    async (targetDir: DbSyncDirection = direction, goToStep = 3) => {
      setBusy(true);
      setErrorMsg(null);
      setStep(2);
      try {
        const res = await fetch('/api/admin/db-sync/diff', {
          method: 'POST',
          headers: authJsonHeaders(),
          credentials: 'include',
          body: JSON.stringify({ direction: targetDir }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success || !data?.diff) {
          setErrorMsg(data?.error || 'Không thể phân tích chênh lệch dữ liệu.');
          setStep(1);
          return false;
        }
        const report = data.diff as DatabaseDiffReport;
        setDiffReport(report);

        const nextStrat: Record<string, GroupSyncStrategy> = {};
        const nextMonths: Record<string, string[]> = {};
        const nextOverrides: Record<string, ConflictResolutionChoice> = {};
        for (const g of report.groups) {
          const hasChanges = g.sourceOnly > 0 || g.different > 0 || g.conflict > 0;
          nextStrat[g.groupId] = hasChanges ? g.defaultStrategy : 'skip';
          if (g.supportsMonthSelection && g.months?.length) {
            nextMonths[g.groupId] = g.months.filter((m) => m.defaultSelected).map((m) => m.monthKey);
          }
          for (const c of g.conflicts) {
            nextOverrides[c.key] = c.suggestedAction;
          }
        }
        setGroupStrategies(nextStrat);
        setSelectedMonthsMap(nextMonths);
        setResolutionOverrides(nextOverrides);
        setStep(goToStep);
        return true;
      } catch {
        setErrorMsg('Lỗi kết nối khi phân tích chênh lệch dữ liệu.');
        setStep(1);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [authJsonHeaders, direction]
  );

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(initialTab);
    setDirection(initialDirection);
    setErrorMsg(null);
    setAuditResult(null);
    setSnapshot(null);
    setConfirmText('');
    if (initialTab === 'history') {
      void loadHistoryAndSnapshots();
      return;
    }
    if (initialStep === 2 || initialStep === 3) {
      void runInspect().then((ok) => {
        if (ok) void runDiff(initialDirection, 3);
      });
    } else {
      setStep(1);
      void runInspect();
    }
  }, [isOpen, initialDirection, initialStep, initialTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const buildGroupOptions = useCallback(() => {
    if (!diffReport) return [];
    return diffReport.groups.map((g) => ({
      groupId: g.groupId,
      strategy: groupStrategies[g.groupId] || 'skip',
      ...(g.supportsMonthSelection ? { selectedMonths: selectedMonthsMap[g.groupId] || [] } : {}),
    }));
  }, [diffReport, groupStrategies, selectedMonthsMap]);

  const activeGroupsCount = useMemo(
    () => Object.values(groupStrategies).filter((s) => s !== 'skip').length,
    [groupStrategies]
  );

  const hasReplaceAll = useMemo(
    () => Object.values(groupStrategies).some((s) => s === 'replace_all'),
    [groupStrategies]
  );

  const totalConflictsCount = diffReport?.totals.conflict || 0;
  const requiresTypedConfirmation = hasReplaceAll || totalConflictsCount > 0;

  const runBackup = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/db-sync/backup', {
        method: 'POST',
        headers: authJsonHeaders(),
        credentials: 'include',
        body: JSON.stringify({ direction, groupOptions: buildGroupOptions() }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success || !data?.snapshot) {
        setErrorMsg(data?.error || 'Không thể tạo bản sao lưu trước đồng bộ.');
        return;
      }
      setSnapshot(data.snapshot as SnapshotSummary);
    } catch {
      setErrorMsg('Lỗi mạng khi tạo bản sao lưu.');
    } finally {
      setBusy(false);
    }
  };

  const runExecuteSync = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStep(7);
    try {
      const res = await fetch('/api/admin/db-sync/execute', {
        method: 'POST',
        headers: authJsonHeaders(),
        credentials: 'include',
        body: JSON.stringify({
          direction,
          groupOptions: buildGroupOptions(),
          resolutionOverrides,
          snapshotId: snapshot?.id || null,
          switchToPrimaryAfter: direction === 'fallback_to_primary' ? switchToPrimaryAfter : false,
        }),
      });
      const data = await res.json().catch(() => null);
      if (data?.audit) {
        setAuditResult(data.audit as ControlledSyncAuditEntry);
        onStatusUpdated?.();
        setStep(8);
      } else {
        setErrorMsg(data?.error || 'Đồng bộ gặp lỗi. Hệ thống đã giữ nguyên dữ liệu an toàn.');
        setStep(6);
      }
    } catch {
      setErrorMsg('Mất kết nối trong khi đồng bộ. Hãy kiểm tra Lịch sử đồng bộ để biết trạng thái chính xác.');
      setStep(6);
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreSnapshot = async (snap: SnapshotSummary) => {
    setRestoringId(snap.id);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/db-sync/restore', {
        method: 'POST',
        headers: authJsonHeaders(),
        credentials: 'include',
        body: JSON.stringify({ snapshotId: snap.id, targetRole: snap.targetRole }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setErrorMsg(data?.error || 'Khôi phục bản sao lưu thất bại.');
      } else {
        await loadHistoryAndSnapshots();
        onStatusUpdated?.();
      }
    } catch {
      setErrorMsg('Lỗi kết nối khi khôi phục bản sao lưu.');
    } finally {
      setRestoringId(null);
    }
  };

  const handleExportAuditJson = (entry: ControlledSyncAuditEntry) => {
    downloadTextFile(
      `db-sync-${entry.id}.json`,
      JSON.stringify(entry, null, 2),
      'application/json'
    );
  };

  const handleExportDiffCsv = () => {
    if (!diffReport) return;
    const header = ['Nhom', 'Chi co nguon', 'Chi co dich', 'Giong nhau', 'Khac noi dung', 'Phu thuoc', 'Xung dot'];
    const rows = diffReport.groups.map((g) => [
      `"${g.label.replace(/"/g, '""')}"`,
      g.sourceOnly,
      g.targetOnly,
      g.identical,
      g.different,
      g.dependent,
      g.conflict,
    ]);
    downloadTextFile(
      `db-diff-${diffReport.id}.csv`,
      '\uFEFF' + [header.join(','), ...rows.map((r) => r.join(','))].join('\n'),
      'text/csv;charset=utf-8'
    );
  };

  const toggleMonth = (groupId: string, monthKey: string) => {
    setSelectedMonthsMap((prev) => {
      const current = new Set(prev[groupId] || []);
      if (current.has(monthKey)) current.delete(monthKey);
      else current.add(monthKey);
      return { ...prev, [groupId]: Array.from(current).sort() };
    });
  };

  if (!isOpen) return null;

  const bothReady =
    Boolean(primaryHealth?.reachable && primaryHealth?.canRead && primaryHealth?.canWrite) &&
    Boolean(fallbackHealth?.reachable && fallbackHealth?.canRead);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-0 sm:p-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 w-full h-full sm:h-auto sm:max-h-[92vh] sm:max-w-5xl sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-3.5 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-slate-50/80 dark:bg-slate-900">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-sky-100 dark:bg-sky-900/60 text-sky-700 dark:text-sky-300 flex items-center justify-center shrink-0">
              <ArrowLeftRight className="w-4.5 h-4.5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 truncate">
                Đối chiếu &amp; Đồng bộ dữ liệu an toàn (Neon ↔ Supabase)
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Không tự động ghi đè — kiểm tra, đối chiếu, sao lưu và xác nhận theo từng nhóm dữ liệu.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('wizard')}
              className={`px-2.5 py-1.5 rounded-lg text-[11.5px] font-semibold transition-colors ${
                activeTab === 'wizard'
                  ? 'bg-[#263445] text-white dark:bg-sky-600'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
              }`}
            >
              Trình đồng bộ
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('history');
                void loadHistoryAndSnapshots();
              }}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11.5px] font-semibold transition-colors ${
                activeTab === 'history'
                  ? 'bg-[#263445] text-white dark:bg-sky-600'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Lịch sử &amp; Sao lưu</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng cửa sổ đồng bộ"
              className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800"
            >
              <X className="w-4.5 h-4.5" />
            </button>
          </div>
        </div>

        {/* Stepper (Wizard tab) */}
        {activeTab === 'wizard' && (
          <div className="px-4 sm:px-6 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto shrink-0">
            <div className="flex items-center gap-1.5 min-w-max">
              {WIZARD_STEPS.map((s, idx) => {
                const isDone = step > s.id;
                const isCurrent = step === s.id;
                return (
                  <React.Fragment key={s.id}>
                    <div
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold ${
                        isCurrent
                          ? 'bg-sky-600 text-white'
                          : isDone
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                      }`}
                    >
                      <span>{isDone ? '✓' : s.id}</span>
                      <span>{s.label}</span>
                    </div>
                    {idx < WIZARD_STEPS.length - 1 && (
                      <ChevronRight className="w-3 h-3 text-slate-300 dark:text-slate-600 shrink-0" />
                    )}
                  </React.Fragment>
                );
              })}
            </div>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 space-y-4">
          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2">
              <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {activeTab === 'history' ? (
            <div className="space-y-5">
              {/* Snapshots section */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                    <FileCheck2 className="w-4 h-4 text-emerald-600" />
                    Bản sao lưu trước đồng bộ ({snapshotItems.length})
                  </h3>
                  <button
                    type="button"
                    onClick={() => void loadHistoryAndSnapshots()}
                    className="text-[11px] font-semibold text-sky-600 hover:underline inline-flex items-center gap-1"
                  >
                    <RefreshCw className="w-3 h-3" /> Làm mới
                  </button>
                </div>
                {snapshotItems.length === 0 ? (
                  <p className="text-xs text-slate-500 p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700/80">
                    Chưa có bản sao lưu nào được ghi nhận.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {snapshotItems.map((snap) => (
                      <div
                        key={snap.id}
                        className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 flex flex-wrap items-center justify-between gap-3 text-xs"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
                            <span>{snap.id}</span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                              {snap.targetRole === 'primary' ? 'Neon' : 'Supabase'}
                            </span>
                            {snap.restoredAtMs && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">
                                Đã khôi phục
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {formatTime(snap.createdAtMs)} · {snap.totalRows} bản ghi · {formatBytes(snap.sizeBytes)} · SHA-256: <code className="font-mono">{snap.checksumSha256.slice(0, 12)}…</code>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={Boolean(restoringId)}
                          onClick={() => void handleRestoreSnapshot(snap)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-[11px] font-semibold disabled:opacity-50"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          {restoringId === snap.id ? 'Đang khôi phục...' : 'Khôi phục bản này'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Audit history section */}
              <div className="space-y-2.5">
                <h3 className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                  <Clock className="w-4 h-4 text-sky-600" />
                  Nhật ký các phiên đồng bộ ({historyItems.length})
                </h3>
                {historyItems.length === 0 ? (
                  <p className="text-xs text-slate-500 p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700/80">
                    Chưa có lịch sử đồng bộ có kiểm soát nào.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {historyItems.map((h) => (
                      <div
                        key={h.id}
                        className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-800/30 text-xs space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-bold text-slate-800 dark:text-slate-100">
                            <span>
                              {h.direction === 'fallback_to_primary' ? 'Supabase → Neon' : 'Neon → Supabase'}
                            </span>
                            <span
                              className={`text-[10px] px-2 py-0.5 rounded font-bold ${
                                h.status === 'success' || h.status === 'restored'
                                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300'
                                  : h.status === 'partial'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-rose-100 text-rose-700'
                              }`}
                            >
                              {h.status === 'success'
                                ? 'Thành công'
                                : h.status === 'restored'
                                ? 'Khôi phục'
                                : h.status === 'partial'
                                ? 'Một phần'
                                : 'Lỗi'}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-[11px] text-slate-500">
                            <span>{formatTime(h.startedAtMs)} · {h.durationMs}ms</span>
                            <button
                              type="button"
                              onClick={() => handleExportAuditJson(h)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200"
                            >
                              <Download className="w-3 h-3" /> JSON
                            </button>
                          </div>
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-slate-300">
                          Người thực hiện: <strong>{h.actorName}</strong> · Quét{' '}
                          <strong>{h.summary.totalScanned}</strong> · Cập nhật{' '}
                          <strong>{h.summary.totalUpserted}</strong> · Bỏ qua{' '}
                          <strong>{h.summary.totalSkipped}</strong> · Xóa{' '}
                          <strong>{h.summary.totalDeleted}</strong>
                          {h.snapshotId ? ` · Backup: ${h.snapshotId}` : ''}
                        </div>
                        {h.errorMessage && (
                          <div className="text-[11px] text-rose-600 dark:text-rose-300">{h.errorMessage}</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : step === 1 ? (
            /* STEP 1: CONNECTION, WRITE & SCHEMA CHECK */
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-xl bg-sky-50/70 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800/70">
                <div className="text-xs text-slate-700 dark:text-slate-200 space-y-0.5">
                  <div className="font-bold">Hướng đồng bộ dự kiến:</div>
                  <div className="text-[11px] text-slate-600 dark:text-slate-300">
                    Đọc từ <strong>{sourceLabel}</strong> và đối chiếu để cập nhật an toàn sang <strong>{targetLabel}</strong>.
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {(['fallback_to_primary', 'primary_to_fallback'] as DbSyncDirection[]).map((dir) => (
                    <button
                      key={dir}
                      type="button"
                      onClick={() => setDirection(dir)}
                      className={`px-3 py-1.5 rounded-lg text-[11.5px] font-semibold border transition-colors ${
                        direction === dir
                          ? 'bg-[#263445] text-white border-[#263445] dark:bg-sky-600 dark:border-sky-600'
                          : 'bg-white text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {dir === 'fallback_to_primary' ? 'Supabase → Neon' : 'Neon → Supabase'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                {[primaryHealth, fallbackHealth].map((h, idx) => (
                  <div
                    key={idx}
                    className="p-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/40 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                        <Database className="w-4 h-4 text-sky-600" />
                        {idx === 0 ? 'Nguồn chính (Neon)' : 'Nguồn dự phòng (Supabase)'}
                      </span>
                      {h ? (
                        <span
                          className={`text-[10.5px] font-bold px-2 py-0.5 rounded-md ${
                            h.reachable && h.canWrite
                              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300'
                              : h.reachable
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-rose-100 text-rose-700'
                          }`}
                        >
                          {h.reachable && h.canWrite ? 'Đọc/Ghi OK' : h.reachable ? 'Chỉ đọc' : 'Chưa kết nối'}
                        </span>
                      ) : (
                        <span className="text-[10.5px] text-slate-500">Đang kiểm tra…</span>
                      )}
                    </div>
                    {h && (
                      <div className="space-y-1 text-[11px] text-slate-600 dark:text-slate-300">
                        <div className="font-mono text-slate-500 truncate">{h.endpoint.hostLabel || 'Chưa cấu hình biến môi trường'}</div>
                        <div>Độ trễ: <strong>{h.latencyMs}ms</strong> · Số bảng: <strong>{h.existingTablesCount}/{h.expectedTablesCount}</strong></div>
                        <div>
                          Quyền đọc: <strong>{h.canRead ? 'Có' : 'Không'}</strong> · Quyền ghi thử: <strong>{h.canWrite ? 'Có' : 'Không'}</strong> · Schema tương thích: <strong>{h.schemaCompatible ? 'Đạt' : 'Cần kiểm tra'}</strong>
                        </div>
                        {h.missingTables.length > 0 && (
                          <div className="text-amber-700 dark:text-amber-300">
                            Thiếu {h.missingTables.length} bảng (sẽ tự tạo an toàn khi đối chiếu/đồng bộ).
                          </div>
                        )}
                        {h.error && <div className="text-rose-600 dark:text-rose-300 font-medium">{h.error}</div>}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : step === 2 ? (
            /* STEP 2: DIFFING IN PROGRESS */
            <div className="py-12 flex flex-col items-center justify-center text-center gap-3">
              <RefreshCw className="w-8 h-8 text-sky-600 animate-spin" />
              <div className="text-sm font-bold text-slate-800 dark:text-slate-100">
                Đang đối chiếu từng bản ghi giữa {sourceLabel} và {targetLabel}...
              </div>
              <p className="text-xs text-slate-500 max-w-md">
                Quá trình này chỉ đọc dữ liệu (keyset pagination an toàn), không chỉnh sửa bất kỳ bảng nào trên cả 2 cơ sở dữ liệu.
              </p>
            </div>
          ) : step === 3 && diffReport ? (
            /* STEP 3: 6-CATEGORY RECONCILIATION REPORT */
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-slate-600 dark:text-slate-300">
                  Kết quả đối chiếu <strong>{diffReport.sourceProvider} → {diffReport.targetProvider}</strong> ({diffReport.durationMs}ms)
                </div>
                <button
                  type="button"
                  onClick={handleExportDiffCsv}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <Download className="w-3.5 h-3.5" /> Xuất CSV
                </button>
              </div>

              {/* 6-category summary tiles */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                {[
                  { label: `Chỉ ở ${sourceLabel}`, val: diffReport.totals.sourceOnly, cls: 'bg-sky-50 border-sky-200 text-sky-800 dark:bg-sky-950/40 dark:border-sky-800 dark:text-sky-200' },
                  { label: `Chỉ ở ${targetLabel}`, val: diffReport.totals.targetOnly, cls: 'bg-violet-50 border-violet-200 text-violet-800 dark:bg-violet-950/40 dark:border-violet-800 dark:text-violet-200' },
                  { label: 'Giống nhau', val: diffReport.totals.identical, cls: 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-200' },
                  { label: 'Khác nội dung', val: diffReport.totals.different, cls: 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-200' },
                  { label: 'Phụ thuộc (FK)', val: diffReport.totals.dependent, cls: 'bg-slate-50 border-slate-200 text-slate-800 dark:bg-slate-800/60 dark:border-slate-700 dark:text-slate-200' },
                  { label: 'Xung đột', val: diffReport.totals.conflict, cls: 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-200' },
                ].map((c) => (
                  <div key={c.label} className={`p-2.5 rounded-xl border text-center ${c.cls}`}>
                    <div className="text-lg font-extrabold leading-tight">{c.val}</div>
                    <div className="text-[10.5px] font-semibold mt-0.5">{c.label}</div>
                  </div>
                ))}
              </div>

              {(diffReport.protectedMetaKeysFound.length > 0 || diffReport.excludedMetaKeysSkipped > 0) && (
                <div className="p-2.5 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-[11px] text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
                  <Lock className="w-4 h-4 shrink-0" />
                  <span>
                    Đã tự động bảo vệ <strong>{diffReport.protectedMetaKeysFound.length}</strong> khóa hệ thống nhạy cảm ({diffReport.protectedMetaKeysFound.join(', ') || 'không có'}) và bỏ qua <strong>{diffReport.excludedMetaKeysSkipped}</strong> khóa lease tạm thời.
                  </span>
                </div>
              )}

              {diffReport.orphanWarnings.length > 0 && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-800 dark:text-amber-200 space-y-1">
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4" /> Cảnh báo tham chiếu logic:
                  </div>
                  {diffReport.orphanWarnings.map((w, i) => (
                    <div key={i}>• {w}</div>
                  ))}
                </div>
              )}

              <div className="space-y-2">
                {diffReport.groups.map((g) => {
                  const isExp = expandedGroupId === g.groupId;
                  const diffSamples = [...g.conflicts, ...g.sampleDifferences];
                  return (
                    <div
                      key={g.groupId}
                      className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden"
                    >
                      <button
                        type="button"
                        onClick={() => setExpandedGroupId(isExp ? null : g.groupId)}
                        className="w-full px-3.5 py-2.5 bg-slate-50/80 dark:bg-slate-800/40 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-slate-100/70 dark:hover:bg-slate-800/70"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {isExp ? <ChevronDown className="w-4 h-4 text-slate-400" /> : <ChevronRight className="w-4 h-4 text-slate-400" />}
                          <span className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">{g.label}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] font-semibold">
                          <span className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 dark:bg-sky-950/70 dark:text-sky-300">+{g.sourceOnly}</span>
                          <span className="px-1.5 py-0.5 rounded bg-violet-100 text-violet-800 dark:bg-violet-950/70 dark:text-violet-300">đích {g.targetOnly}</span>
                          <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">khác {g.different}</span>
                          <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300">={g.identical}</span>
                          {g.conflict > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300">xung đột {g.conflict}</span>
                          )}
                        </div>
                      </button>
                      {isExp && (
                        <div className="p-3 space-y-2 border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
                          {diffSamples.length === 0 ? (
                            <p className="text-[11px] text-slate-500">Không có bản ghi chênh lệch nào trong nhóm này.</p>
                          ) : (
                            <div className="space-y-1.5 max-h-60 overflow-y-auto">
                              {diffSamples.map((item) => (
                                <div
                                  key={item.key}
                                  className="p-2 rounded-lg border border-slate-200 dark:border-slate-700/80 text-[11px] space-y-1"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="font-semibold text-slate-800 dark:text-slate-100">{item.label}</span>
                                    <span
                                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                        item.category === 'conflict'
                                          ? 'bg-rose-100 text-rose-700'
                                          : item.category === 'different'
                                          ? 'bg-amber-100 text-amber-800'
                                          : item.category === 'source_only'
                                          ? 'bg-sky-100 text-sky-800'
                                          : 'bg-violet-100 text-violet-800'
                                      }`}
                                    >
                                      {item.category === 'conflict'
                                        ? 'Xung đột'
                                        : item.category === 'different'
                                        ? `Khác: ${item.changedFields.slice(0, 4).join(', ')}`
                                        : item.category === 'source_only'
                                        ? `Chỉ có ở ${sourceLabel}`
                                        : `Chỉ có ở ${targetLabel}`}
                                    </span>
                                  </div>
                                  {item.conflictReason && (
                                    <div className="text-rose-600 dark:text-rose-300">{item.conflictReason}</div>
                                  )}
                                  {item.dependencyNote && (
                                    <div className="text-slate-500">{item.dependencyNote}</div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : step === 4 && diffReport ? (
            /* STEP 4: PER-GROUP & PER-MONTH STRATEGY + CONFLICT RESOLUTION */
            <div className="space-y-4">
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Chọn phương án đồng bộ độc lập cho từng nhóm. Với <strong>Chấm công</strong> và <strong>Báo cáo kỹ thuật</strong>, bạn có thể chọn riêng từng tháng để bảo vệ các tháng chỉ có trên {targetLabel}.
              </p>

              <div className="space-y-3">
                {diffReport.groups.map((g) => {
                  const chosen = groupStrategies[g.groupId] || 'skip';
                  return (
                    <div
                      key={g.groupId}
                      className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/40 dark:bg-slate-800/30 space-y-2.5"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-0.5 min-w-0 flex-1">
                          <div className="text-xs font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                            <Layers className="w-3.5 h-3.5 text-sky-600 shrink-0" />
                            <span>{g.label}</span>
                            {g.conflict > 0 && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-100 text-rose-700">
                                {g.conflict} xung đột
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">{g.description}</p>
                        </div>

                        <select
                          value={chosen}
                          onChange={(e) =>
                            setGroupStrategies((prev) => ({
                              ...prev,
                              [g.groupId]: e.target.value as GroupSyncStrategy,
                            }))
                          }
                          className="text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100"
                        >
                          {g.allowedStrategies.map((st) => (
                            <option key={st} value={st}>
                              {STRATEGY_LABELS[st].label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="text-[11px] text-slate-600 dark:text-slate-300 italic">
                        {STRATEGY_LABELS[chosen].hint}
                      </div>

                      {/* Monthly selector for Attendance & Technical Reports */}
                      {g.supportsMonthSelection && chosen === 'by_month' && g.months && g.months.length > 0 && (
                        <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 space-y-2">
                          <div className="text-[11px] font-bold text-slate-700 dark:text-slate-200">
                            Chọn các tháng sẽ đồng bộ từ {sourceLabel} → {targetLabel}:
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                            {g.months.map((m) => {
                              const checked = (selectedMonthsMap[g.groupId] || []).includes(m.monthKey);
                              return (
                                <label
                                  key={m.monthKey}
                                  className={`flex items-start gap-2 p-2 rounded-lg border cursor-pointer text-[11px] ${
                                    checked
                                      ? 'border-sky-400 bg-sky-50/70 dark:bg-sky-950/40'
                                      : 'border-slate-200 dark:border-slate-700'
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => toggleMonth(g.groupId, m.monthKey)}
                                    className="mt-0.5 rounded text-sky-600"
                                  />
                                  <div className="min-w-0">
                                    <div className="font-bold text-slate-800 dark:text-slate-100">{m.label}</div>
                                    <div className="text-[10.5px] text-slate-500">
                                      +{m.sourceOnly} · khác {m.different} · chỉ đích {m.targetOnly}
                                    </div>
                                    {m.recommendation === 'keep_target' && (
                                      <div className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                                        Bảo vệ tháng chỉ có ở {targetLabel}
                                      </div>
                                    )}
                                  </div>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Conflict resolution controls */}
                      {g.conflicts.length > 0 && chosen !== 'skip' && (
                        <div className="p-2.5 rounded-lg bg-rose-50/70 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 space-y-2">
                          <div className="text-[11px] font-bold text-rose-800 dark:text-rose-200">
                            Xử lý xung đột ({g.conflicts.length} bản ghi):
                          </div>
                          {g.conflicts.slice(0, 10).map((c) => (
                            <div
                              key={c.key}
                              className="flex flex-wrap items-center justify-between gap-2 text-[11px]"
                            >
                              <span className="text-slate-800 dark:text-slate-100 truncate flex-1">{c.label} — {c.conflictReason}</span>
                              <select
                                value={resolutionOverrides[c.key] || c.suggestedAction}
                                onChange={(e) =>
                                  setResolutionOverrides((prev) => ({
                                    ...prev,
                                    [c.key]: e.target.value as ConflictResolutionChoice,
                                  }))
                                }
                                className="px-2 py-1 rounded border border-rose-300 bg-white dark:bg-slate-900 text-[11px] font-semibold"
                              >
                                <option value="target">Giữ {targetLabel}</option>
                                <option value="source">Lấy từ {sourceLabel}</option>
                                <option value="skip">Bỏ qua</option>
                              </select>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : step === 5 ? (
            /* STEP 5: VERIFIABLE BACKUP */
            <div className="space-y-4">
              <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/40 space-y-3">
                <div className="flex items-start gap-2.5">
                  <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                  <div className="space-y-1 text-xs">
                    <h3 className="font-bold text-slate-900 dark:text-slate-100">
                      Tạo bản sao lưu có kiểm chứng SHA-256 trên {targetLabel}
                    </h3>
                    <p className="text-slate-600 dark:text-slate-300">
                      Trước khi ghi bất kỳ dòng nào, hệ thống chụp lại toàn bộ trạng thái hiện tại của các bảng thuộc {activeGroupsCount} nhóm đã chọn để có thể khôi phục bất kỳ lúc nào.
                    </p>
                  </div>
                </div>

                {snapshot ? (
                  <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-900 dark:text-emerald-100 space-y-1">
                    <div className="font-bold flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4" />
                      Đã tạo &amp; xác minh bản sao lưu thành công!
                    </div>
                    <div>Mã snapshot: <code className="font-mono font-bold">{snapshot.id}</code></div>
                    <div>Tổng số bản ghi đã lưu: <strong>{snapshot.totalRows}</strong> ({formatBytes(snapshot.sizeBytes)})</div>
                    <div>Checksum SHA-256: <code className="font-mono">{snapshot.checksumSha256.slice(0, 28)}…</code> ({snapshot.verified ? 'Đã khớp' : 'Chưa khớp'})</div>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={busy || activeGroupsCount === 0}
                    onClick={() => void runBackup()}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50"
                  >
                    <FileCheck2 className="w-4 h-4" />
                    {busy ? 'Đang tạo và xác minh bản sao lưu...' : 'Tạo bản sao lưu ngay'}
                  </button>
                )}
              </div>
            </div>
          ) : step === 6 && diffReport ? (
            /* STEP 6: FINAL CONFIRMATION */
            <div className="space-y-4">
              <div className="p-4 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200 space-y-2">
                <div className="font-bold flex items-center gap-1.5">
                  <ShieldAlert className="w-4 h-4" />
                  Xác nhận trước khi thực thi đồng bộ {sourceLabel} → {targetLabel}
                </div>
                <ul className="list-disc list-inside space-y-1 text-[11.5px]">
                  <li>Số nhóm dữ liệu sẽ xử lý: <strong>{activeGroupsCount}</strong> (các nhóm khác giữ nguyên).</li>
                  <li>Bản sao lưu an toàn: <strong>{snapshot ? snapshot.id : 'Sẽ tự tạo trước khi ghi'}</strong>.</li>
                  <li>Chế độ khóa phiên: <strong>PostgreSQL Advisory Lock</strong> (chặn chạy đè song song).</li>
                  <li>Transaction từng nhóm: nếu có lỗi sẽ tự <strong>ROLLBACK</strong> nhóm đó an toàn.</li>
                </ul>
              </div>

              {direction === 'fallback_to_primary' && (
                <label className="flex items-center gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/40 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={switchToPrimaryAfter}
                    onChange={(e) => setSwitchToPrimaryAfter(e.target.checked)}
                    className="rounded text-emerald-600"
                  />
                  <span>
                    Sau khi đồng bộ &amp; kiểm chứng thành công, tự chuyển ứng dụng về ưu tiên <strong>Neon</strong>.
                  </span>
                </label>
              )}

              {requiresTypedConfirmation && (
                <div className="space-y-1.5 p-3.5 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50/60 dark:bg-rose-950/30 text-xs">
                  <div className="font-bold text-rose-800 dark:text-rose-200">
                    Xác nhận an toàn bổ sung (có chế độ Thay thế toàn bộ hoặc xung đột):
                  </div>
                  <p className="text-[11px] text-rose-700 dark:text-rose-300">
                    Nhập chính xác chữ <code className="font-mono font-bold px-1 bg-white dark:bg-slate-900 rounded">XAC NHAN</code> để mở khóa nút thực thi.
                  </p>
                  <input
                    type="text"
                    value={confirmText}
                    onChange={(e) => setConfirmText(e.target.value)}
                    placeholder="Nhập: XAC NHAN"
                    className="w-full sm:w-64 px-3 py-1.5 rounded-lg border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 text-xs font-mono"
                  />
                </div>
              )}
            </div>
          ) : step === 7 ? (
            /* STEP 7: EXECUTING */
            <div className="py-12 flex flex-col items-center justify-center text-center gap-3">
              <RefreshCw className="w-8 h-8 text-emerald-600 animate-spin" />
              <div className="text-sm font-bold text-slate-800 dark:text-slate-100">
                Đang đồng bộ theo thứ tự phụ thuộc trong transaction an toàn...
              </div>
              <p className="text-xs text-slate-500 max-w-md">
                Vui lòng không đóng cửa sổ này. Hệ thống đang cập nhật từng nhóm dữ liệu và tái tạo projection nhất quán.
              </p>
            </div>
          ) : (step === 8 || step === 9) && auditResult ? (
            /* STEPS 8 & 9: VERIFICATION & SUMMARY */
            <div className="space-y-4">
              <div
                className={`p-4 rounded-xl border text-xs flex items-start gap-2.5 ${
                  auditResult.status === 'success'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-100'
                    : auditResult.status === 'partial'
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-rose-50 border-rose-200 text-rose-900'
                }`}
              >
                {auditResult.status === 'success' ? (
                  <CheckCircle2 className="w-5 h-5 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
                )}
                <div className="space-y-1">
                  <div className="font-bold text-sm">
                    {auditResult.status === 'success'
                      ? 'Đồng bộ và kiểm chứng hoàn tất!'
                      : auditResult.status === 'partial'
                      ? 'Đồng bộ hoàn tất một phần — có nhóm đã hoàn tác an toàn.'
                      : 'Đồng bộ thất bại — dữ liệu đã được bảo vệ.'}
                  </div>
                  <div>
                    Quét <strong>{auditResult.summary.totalScanned}</strong> · Cập nhật/Thêm{' '}
                    <strong>{auditResult.summary.totalUpserted}</strong> · Bỏ qua{' '}
                    <strong>{auditResult.summary.totalSkipped}</strong> · Xóa{' '}
                    <strong>{auditResult.summary.totalDeleted}</strong> · Thời gian:{' '}
                    <strong>{auditResult.durationMs}ms</strong>
                  </div>
                  {auditResult.snapshotId && (
                    <div>Bản sao lưu khôi phục: <code className="font-mono font-bold">{auditResult.snapshotId}</code></div>
                  )}
                </div>
              </div>

              {/* Verification checks */}
              <div className="space-y-1.5">
                <h4 className="text-xs font-bold text-slate-800 dark:text-slate-100">
                  Kết quả kiểm chứng sau đồng bộ (Bước 8):
                </h4>
                {auditResult.verification.checks.map((ch, idx) => (
                  <div
                    key={idx}
                    className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center gap-2 text-xs"
                  >
                    {ch.ok ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                    )}
                    <div>
                      <span className="font-semibold">{ch.name}:</span> {ch.detail}
                    </div>
                  </div>
                ))}
              </div>

              {/* Per-group outcome table */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-x-auto">
                <table className="w-full text-[11px] text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300">
                    <tr>
                      <th className="px-3 py-2 font-bold">Nhóm dữ liệu</th>
                      <th className="px-3 py-2 font-bold">Chiến lược</th>
                      <th className="px-3 py-2 font-bold">Quét</th>
                      <th className="px-3 py-2 font-bold">Cập nhật</th>
                      <th className="px-3 py-2 font-bold">Bỏ qua</th>
                      <th className="px-3 py-2 font-bold">Kết quả</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-700/70">
                    {auditResult.groups.map((g) => (
                      <tr key={g.groupId}>
                        <td className="px-3 py-2 font-semibold text-slate-800 dark:text-slate-100">{g.label}</td>
                        <td className="px-3 py-2">{STRATEGY_LABELS[g.strategy]?.label || g.strategy}</td>
                        <td className="px-3 py-2">{g.scanned}</td>
                        <td className="px-3 py-2 font-semibold text-emerald-700 dark:text-emerald-300">{g.insertedOrUpdated}</td>
                        <td className="px-3 py-2">{g.skipped}</td>
                        <td className="px-3 py-2">
                          <span
                            className={`px-1.5 py-0.5 rounded font-bold ${
                              g.status === 'success'
                                ? 'bg-emerald-100 text-emerald-700'
                                : g.status === 'skipped'
                                ? 'bg-slate-100 text-slate-600'
                                : 'bg-rose-100 text-rose-700'
                            }`}
                          >
                            {g.status === 'success' ? 'OK' : g.status === 'skipped' ? 'Bỏ qua' : 'Lỗi (đã rollback)'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => handleExportAuditJson(auditResult)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <Download className="w-3.5 h-3.5" /> Xuất báo cáo JSON
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('history');
                    void loadHistoryAndSnapshots();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <History className="w-3.5 h-3.5" /> Mở Lịch sử &amp; Sao lưu
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {/* Footer */}
        {activeTab === 'wizard' && (
          <div className="px-4 sm:px-6 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              {step === 1 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runInspect()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
                  Kiểm tra lại
                </button>
              )}
              {(step === 3 || step === 4 || step === 5 || step === 6) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setStep(step === 3 ? 1 : step - 1)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold disabled:opacity-50"
                >
                  <ArrowLeft className="w-3.5 h-3.5" /> Quay lại
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="px-3.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                {step >= 8 ? 'Hoàn tất & Đóng' : 'Đóng'}
              </button>

              {step === 1 && (
                <button
                  type="button"
                  disabled={busy || !bothReady}
                  onClick={() => void runDiff(direction, 3)}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold disabled:opacity-40"
                >
                  Phân tích chênh lệch <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
              {step === 3 && (
                <button
                  type="button"
                  onClick={() => setStep(4)}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold"
                >
                  Chọn phương án từng nhóm <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
              {step === 4 && (
                <button
                  type="button"
                  disabled={activeGroupsCount === 0}
                  onClick={() => {
                    setSnapshot(null);
                    setStep(5);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold disabled:opacity-40"
                >
                  Tiếp: Tạo bản sao lưu <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
              {step === 5 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setStep(6)}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold disabled:opacity-40"
                >
                  Tiếp: Xác nhận cuối <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
              {step === 6 && (
                <button
                  type="button"
                  disabled={
                    busy ||
                    activeGroupsCount === 0 ||
                    (requiresTypedConfirmation && confirmText.trim().toUpperCase() !== 'XAC NHAN')
                  }
                  onClick={() => void runExecuteSync()}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-40"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Bắt đầu đồng bộ an toàn
                </button>
              )}
              {step === 8 && (
                <button
                  type="button"
                  onClick={() => setStep(9)}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
                >
                  Xem tổng kết <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
