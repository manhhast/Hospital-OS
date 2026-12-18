import React, { useEffect, useState, useCallback, useMemo } from 'react';
import {
  Clock,
  Sun,
  BarChart3,
  TrendingUp,
  Sunset,
  Eye,
  Send,
  Save,
  RefreshCw,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  SlidersHorizontal,
  X
} from 'lucide-react';
import type {
  ScheduledAlertChannel,
  ScheduledAlertContentFilters,
  ScheduledAlertDeliveryStatus,
  ScheduledAlertFrequency,
  ScheduledAlertHistoryItem,
  ScheduledAlertPreviewResult,
  ScheduledAlertRuleConfig,
  ScheduledAlertRuleId
} from '../../types/hospital';
import { aiService } from '../../services/aiService';
import { postgresSyncService } from '../../services/postgresSyncService';
import { REPORT_ARCHIVE_UPDATED_EVENT } from '../../services/reportArchiveService';
import { storageService } from '../../services/storageService';
import {
  DEFAULT_SCHEDULED_ALERT_RULES,
  DEFAULT_TIMEZONE,
  DEFAULT_WARNING_THRESHOLDS,
  DEFAULT_FORECAST_DAYS
} from '../../utils/scheduledAlertDefaults';

interface ScheduledAlertsPanelProps {
  onShowToast: (title: string, message: string, type: 'success' | 'error' | 'warning' | 'info') => void;
  onNotificationsUpdated?: () => void;
  showHistory?: boolean;
}

const RULE_META: Record<
  ScheduledAlertRuleId,
  { icon: React.ReactNode; badgeLabel: string; accentText: string; accentBg: string }
> = {
  morning_0700: {
    icon: <Sun className="w-4 h-4 text-amber-600 dark:text-amber-400" />,
    badgeLabel: 'Đầu ngày',
    accentText: 'text-amber-700 dark:text-amber-300',
    accentBg: 'bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800'
  },
  noon_services_1245: {
    icon: <BarChart3 className="w-4 h-4 text-sky-600 dark:text-sky-400" />,
    badgeLabel: 'Đợt 1 KT',
    accentText: 'text-sky-700 dark:text-sky-300',
    accentBg: 'bg-sky-50 dark:bg-sky-950/50 border-sky-200 dark:border-sky-800'
  },
  noon_services_1302: {
    icon: <TrendingUp className="w-4 h-4 text-teal-600 dark:text-teal-400" />,
    badgeLabel: 'Đợt 2 KT',
    accentText: 'text-teal-700 dark:text-teal-300',
    accentBg: 'bg-teal-50 dark:bg-teal-950/50 border-teal-200 dark:border-teal-800'
  },
  evening_1700: {
    icon: <Sunset className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />,
    badgeLabel: 'Chuẩn bị',
    accentText: 'text-indigo-700 dark:text-indigo-300',
    accentBg: 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-200 dark:border-indigo-800'
  }
};

const WEEKDAY_LABELS: Array<{ day: number; label: string }> = [
  { day: 1, label: 'T2' },
  { day: 2, label: 'T3' },
  { day: 3, label: 'T4' },
  { day: 4, label: 'T5' },
  { day: 5, label: 'T6' },
  { day: 6, label: 'T7' },
  { day: 0, label: 'CN' }
];

const STATUS_LABELS: Record<ScheduledAlertDeliveryStatus, string> = {
  success: 'Thành công',
  partial: 'Một phần',
  retrying: 'Đang thử lại',
  error: 'Lỗi gửi',
  processing: 'Đang xử lý',
  pending: 'Chờ gửi',
  skipped: 'Đã bỏ qua'
};

function parseAndFormatTimeHHmm(raw: string): string | null {
  const clean = String(raw || '').trim();
  const compactMatch = clean.match(/^(\d{2})(\d{2})$/);
  if (compactMatch) {
    const h = parseInt(compactMatch[1], 10);
    const m = parseInt(compactMatch[2], 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
    return null;
  }
  const colonMatch = clean.match(/^(\d{1,2})\s*[:hH.]\s*(\d{1,2})$/);
  if (colonMatch) {
    const h = parseInt(colonMatch[1], 10);
    const m = parseInt(colonMatch[2], 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
    return null;
  }
  return null;
}

function mergeWithDefaults(input?: ScheduledAlertRuleConfig[]): ScheduledAlertRuleConfig[] {
  const list = Array.isArray(input) ? input : [];
  return DEFAULT_SCHEDULED_ALERT_RULES.map((def) => {
    const matched = list.find((r) => r.id === def.id);
    if (!matched) return { ...def, contentFilters: { ...def.contentFilters } };
    const matchedName = String(matched.name || '').trim();
    const isLegacyDefaultName =
      (def.id === 'noon_services_1245' &&
        matchedName === 'Báo cáo Dịch vụ Kỹ thuật Đợt 1 (11:30)') ||
      (def.id === 'noon_services_1302' &&
        matchedName === 'Báo cáo Dịch vụ Kỹ thuật Đợt 2 (13:02)');
    return {
      ...def,
      ...matched,
      name: matchedName && !isLegacyDefaultName ? matchedName : def.name,
      description: def.description,
      frequency: matched.frequency || def.frequency || 'daily',
      weekdays: Array.isArray(matched.weekdays) && matched.weekdays.length > 0 ? matched.weekdays : def.weekdays,
      timezone: matched.timezone || def.timezone || DEFAULT_TIMEZONE,
      contentFilters: {
        ...def.contentFilters,
        ...(matched.contentFilters || {})
      }
    };
  });
}

function extractIsoDateFromHistoryItem(item: ScheduledAlertHistoryItem): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(item.targetDateVN || '').trim())) {
    return item.targetDateVN;
  }
  const vnMatch = String(item.triggeredAt || '').match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (vnMatch) {
    return `${vnMatch[3]}-${vnMatch[2]}-${vnMatch[1]}`;
  }
  return '';
}

export const ScheduledAlertsPanel: React.FC<ScheduledAlertsPanelProps> = ({
  onShowToast,
  onNotificationsUpdated,
  showHistory = true
}) => {
  const [rules, setRules] = useState<ScheduledAlertRuleConfig[]>(() =>
    mergeWithDefaults(storageService.getSettings().scheduledAlertsConfig)
  );
  const [timeDrafts, setTimeDrafts] = useState<Record<string, string>>({});
  const [timeErrors, setTimeErrors] = useState<Record<string, string>>({});
  const [nextRuns, setNextRuns] = useState<Record<string, string>>({});
  const [history, setHistory] = useState<ScheduledAlertHistoryItem[]>([]);
  const [vnNowText, setVnNowText] = useState<string>('');
  const [vnNowDateISO, setVnNowDateISO] = useState<string>('');
  const [telegramConfigured, setTelegramConfigured] = useState<boolean>(false);
  const [defaultChatId, setDefaultChatId] = useState<string>('');
  const [isLoadingStatus, setIsLoadingStatus] = useState<boolean>(false);
  const [isSavingRules, setIsSavingRules] = useState<boolean>(false);
  const [isResettingRules, setIsResettingRules] = useState<boolean>(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState<boolean>(false);
  const [busyRuleId, setBusyRuleId] = useState<ScheduledAlertRuleId | null>(null);
  const [busyAction, setBusyAction] = useState<'preview' | 'run' | null>(null);
  const [retryingHistoryId, setRetryingHistoryId] = useState<string | null>(null);
  const [expandedFiltersRuleId, setExpandedFiltersRuleId] = useState<ScheduledAlertRuleId | null>(null);
  const [previewData, setPreviewData] = useState<ScheduledAlertPreviewResult | null>(null);

  // History filters
  const [historyRuleFilter, setHistoryRuleFilter] = useState<'all' | ScheduledAlertRuleId>('all');
  const [historyStatusFilter, setHistoryStatusFilter] = useState<'all' | ScheduledAlertDeliveryStatus>('all');
  const [historyFromDate, setHistoryFromDate] = useState<string>('');
  const [historyToDate, setHistoryToDate] = useState<string>('');

  const loadStatus = useCallback(async () => {
    setIsLoadingStatus(true);
    try {
      const status = await aiService.getScheduledAlertStatus();
      const mergedRules = mergeWithDefaults(status.rules);
      setRules(mergedRules);
      const nextDrafts: Record<string, string> = {};
      mergedRules.forEach((r) => {
        nextDrafts[r.id] = r.timeHHmm;
      });
      setTimeDrafts(nextDrafts);
      setTimeErrors({});
      setNextRuns(status.nextRuns || {});
      setHistory(Array.isArray(status.history) ? status.history : []);
      setVnNowText(status.vnNow?.dateTimeVN || '');
      setVnNowDateISO(status.vnNow?.dateISO || '');
      setTelegramConfigured(status.telegramConfigured);
      setDefaultChatId(status.defaultChatId || '');
      setHasUnsavedChanges(false);
    } catch {
      // Keep local fallback rules if server status temporarily unavailable
    } finally {
      setIsLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const updateRule = (id: ScheduledAlertRuleId, patch: Partial<ScheduledAlertRuleConfig>) => {
    setRules((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    setHasUnsavedChanges(true);
  };

  const updateRuleFilters = (id: ScheduledAlertRuleId, patch: Partial<ScheduledAlertContentFilters>) => {
    setRules((prev) =>
      prev.map((r) =>
        r.id === id
          ? {
              ...r,
              contentFilters: {
                ...(r.contentFilters || {}),
                ...patch
              }
            }
          : r
      )
    );
    setHasUnsavedChanges(true);
  };

  const toggleRuleWeekday = (id: ScheduledAlertRuleId, weekday: number) => {
    setRules((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const current = Array.isArray(r.weekdays) ? r.weekdays : [1, 2, 3, 4, 5];
        const exists = current.includes(weekday);
        const next = exists ? current.filter((d) => d !== weekday) : [...current, weekday].sort((a, b) => a - b);
        return {
          ...r,
          frequency: 'custom_weekdays',
          weekdays: next.length > 0 ? next : [weekday]
        };
      })
    );
    setHasUnsavedChanges(true);
  };

  const toggleThresholdDay = (id: ScheduledAlertRuleId, day: number) => {
    setRules((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const current = r.contentFilters?.warningThresholdsDays?.length
          ? r.contentFilters.warningThresholdsDays
          : DEFAULT_WARNING_THRESHOLDS;
        const exists = current.includes(day);
        const next = exists ? current.filter((d) => d !== day) : [...current, day].sort((a, b) => a - b);
        const finalDays = next.length > 0 ? next : [day];
        return {
          ...r,
          equipmentWarningDays: Math.max(...finalDays),
          contentFilters: {
            ...(r.contentFilters || {}),
            warningThresholdsDays: finalDays
          }
        };
      })
    );
    setHasUnsavedChanges(true);
  };

  const toggleForecastDay = (id: ScheduledAlertRuleId, day: number) => {
    setRules((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const current = r.contentFilters?.forecastDays?.length
          ? r.contentFilters.forecastDays
          : DEFAULT_FORECAST_DAYS;
        const exists = current.includes(day);
        const next = exists ? current.filter((d) => d !== day) : [...current, day].sort((a, b) => a - b);
        return {
          ...r,
          contentFilters: {
            ...(r.contentFilters || {}),
            forecastDays: next.length > 0 ? next : [day]
          }
        };
      })
    );
    setHasUnsavedChanges(true);
  };

  const handleTimeInputChange = (id: ScheduledAlertRuleId, nextVal: string) => {
    setTimeDrafts((prev) => ({ ...prev, [id]: nextVal }));
    setHasUnsavedChanges(true);
    const parsed = parseAndFormatTimeHHmm(nextVal);
    if (parsed) {
      setRules((prev) => prev.map((r) => (r.id === id ? { ...r, timeHHmm: parsed } : r)));
      setTimeErrors((prev) => {
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
    }
  };

  const handleTimeInputBlur = (id: ScheduledAlertRuleId) => {
    const raw = timeDrafts[id] ?? rules.find((r) => r.id === id)?.timeHHmm ?? '';
    const parsed = parseAndFormatTimeHHmm(raw);
    if (!parsed) {
      setTimeErrors((prev) => ({
        ...prev,
        [id]: 'Giờ không hợp lệ (nhập 00:00 – 23:59, VD: 06:00 hoặc 13:02)'
      }));
      return;
    }
    setTimeDrafts((prev) => ({ ...prev, [id]: parsed }));
    setRules((prev) => prev.map((r) => (r.id === id ? { ...r, timeHHmm: parsed } : r)));
    setTimeErrors((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
  };

  const handleSaveRules = async () => {
    const nextErrors: Record<string, string> = {};
    const validatedRules = rules.map((r) => {
      const raw = timeDrafts[r.id] ?? r.timeHHmm;
      const parsed = parseAndFormatTimeHHmm(raw);
      if (!parsed) {
        nextErrors[r.id] = 'Giờ không hợp lệ (nhập 00:00 – 23:59)';
        return r;
      }
      return { ...r, timeHHmm: parsed };
    });

    if (Object.keys(nextErrors).length > 0) {
      setTimeErrors(nextErrors);
      onShowToast(
        'Giờ báo chưa hợp lệ',
        'Vui lòng nhập đúng định dạng 24 giờ HH:mm (ví dụ 06:00, 11:30, 13:02, 17:00).',
        'error'
      );
      return;
    }

    setIsSavingRules(true);
    try {
      const saved = await aiService.saveScheduledAlertRules(validatedRules);
      await loadStatus();
      onShowToast(
        'Đã lưu lịch báo cáo tự động',
        `Đã cập nhật ${saved.length} lịch phát (UTC+7): ${saved.map((s) => s.timeHHmm).join(' · ')}.`,
        'success'
      );
    } catch (err) {
      onShowToast(
        'Không thể lưu cấu hình',
        err instanceof Error ? err.message : String(err),
        'error'
      );
    } finally {
      setIsSavingRules(false);
    }
  };

  const handleRestoreDefaults = async () => {
    setIsResettingRules(true);
    try {
      const restored = await aiService.restoreDefaultScheduledAlertRules();
      await loadStatus();
      onShowToast(
        'Đã khôi phục cấu hình mặc định',
        `Khôi phục 4 lịch chuẩn (UTC+7): ${restored.map((s) => s.timeHHmm).join(' · ')}.`,
        'success'
      );
    } catch (err) {
      onShowToast(
        'Không thể khôi phục mặc định',
        err instanceof Error ? err.message : String(err),
        'error'
      );
    } finally {
      setIsResettingRules(false);
    }
  };

  const handlePreview = async (rule: ScheduledAlertRuleConfig) => {
    const parsedTime = parseAndFormatTimeHHmm(timeDrafts[rule.id] ?? rule.timeHHmm) || rule.timeHHmm;
    setBusyRuleId(rule.id);
    setBusyAction('preview');
    try {
      const res = await aiService.previewScheduledAlert({
        ruleId: rule.id,
        equipmentWarningDays: rule.equipmentWarningDays,
        timeHHmmOverride: parsedTime
      });
      setPreviewData(res);
    } catch (err) {
      onShowToast(
        'Không thể tạo bản xem trước',
        err instanceof Error ? err.message : String(err),
        'error'
      );
    } finally {
      setBusyRuleId(null);
      setBusyAction(null);
    }
  };

  const handleRunNow = async (rule: ScheduledAlertRuleConfig) => {
    setBusyRuleId(rule.id);
    setBusyAction('run');
    try {
      const { historyItem, preview } = await aiService.runScheduledAlertNow({
        ruleId: rule.id,
        channelOverride: rule.channel,
        customChatId: rule.customChatId
      });
      setPreviewData(preview);
      setHistory((prev) => [historyItem, ...prev.filter((h) => h.id !== historyItem.id)].slice(0, 80));

      if (
        (rule.channel === 'telegram_and_inapp' || rule.channel === 'inapp') &&
        !historyItem.inAppSaved
      ) {
        storageService.sendNotification({
          recipient: rule.recipientLabel || 'Toàn Khoa CLS',
          targetAddress: historyItem.telegramSent ? `Telegram (${rule.customChatId || defaultChatId}) + In-App` : 'Hệ thống CLS WorkHub',
          title: `[Thủ công ${rule.timeHHmm}] ${preview.title}`,
          content: preview.inAppSummary,
          channel: historyItem.telegramSent ? 'Telegram' : 'In-App',
          status: 'Đã gửi'
        });
      }
      onNotificationsUpdated?.();
      void postgresSyncService.pollChanges().then(() => {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(REPORT_ARCHIVE_UPDATED_EVENT, { detail: { fromScheduledAlert: true } }));
        }
      });

      if (historyItem.status === 'success') {
        onShowToast(
          'Đã cập nhật dữ liệu & phát bản tin',
          `${rule.name} đã tự động đồng bộ dữ liệu mới nhất trước khi gửi qua ${historyItem.telegramSent ? 'Telegram' : ''}${
            historyItem.telegramSent && historyItem.inAppSaved ? ' & ' : ''
          }${historyItem.inAppSaved ? 'In-App' : ''}.`,
          'success'
        );
      } else {
        onShowToast(
          'Phát bản tin chưa hoàn tất trọn vẹn',
          historyItem.errorMessage || 'Một số kênh chưa được cấu hình đầy đủ.',
          'warning'
        );
      }
    } catch (err) {
      onShowToast(
        'Không thể gửi bản tin ngay',
        err instanceof Error ? err.message : String(err),
        'error'
      );
    } finally {
      setBusyRuleId(null);
      setBusyAction(null);
    }
  };

  const handleRetryHistoryItem = async (item: ScheduledAlertHistoryItem) => {
    if (item.telegramSent && item.status === 'success') return;
    setRetryingHistoryId(item.id);
    try {
      const { historyItem, preview } = await aiService.retryScheduledAlertHistoryItem(item.id);
      if (preview) setPreviewData(preview);
      setHistory((prev) => [historyItem, ...prev.filter((h) => h.id !== historyItem.id)].slice(0, 80));
      onNotificationsUpdated?.();
      if (historyItem.status === 'success') {
        onShowToast('Thử gửi lại thành công', `Đã phát lại bản tin "${item.ruleName}" qua Telegram.`, 'success');
      } else {
        onShowToast(
          'Thử lại chưa thành công',
          historyItem.errorMessage || 'Vui lòng kiểm tra kết nối Bot Token và Chat ID.',
          'warning'
        );
      }
    } catch (err) {
      onShowToast(
        'Không thể thử gửi lại',
        err instanceof Error ? err.message : String(err),
        'error'
      );
    } finally {
      setRetryingHistoryId(null);
    }
  };

  const filteredHistory = useMemo(() => {
    return history.filter((item) => {
      if (historyRuleFilter !== 'all' && item.ruleId !== historyRuleFilter) return false;
      if (historyStatusFilter !== 'all' && item.status !== historyStatusFilter) return false;
      const itemIsoDate = extractIsoDateFromHistoryItem(item);
      if (historyFromDate && itemIsoDate && itemIsoDate < historyFromDate) return false;
      if (historyToDate && itemIsoDate && itemIsoDate > historyToDate) return false;
      return true;
    });
  }, [history, historyRuleFilter, historyStatusFilter, historyFromDate, historyToDate]);

  const hasActiveHistoryFilters =
    historyRuleFilter !== 'all' || historyStatusFilter !== 'all' || Boolean(historyFromDate) || Boolean(historyToDate);

  return (
    <section className="bg-white dark:bg-slate-900 rounded-xl border border-[#DFE7F0] dark:border-slate-800 shadow-xs overflow-hidden">
      {/* Header */}
      <div className="p-4 sm:p-5 border-b border-[#DFE7F0] dark:border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-lg bg-[#EAF4FF] dark:bg-blue-950/60 border border-[#1976D2]/25 dark:border-blue-800 flex items-center justify-center shrink-0">
            <Clock className="w-4 h-4 text-[#1976D2] dark:text-blue-400" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-[#263445] dark:text-white">
                Lịch Báo Cáo Tự Động &amp; Cảnh Báo Vận Hành (4 Mốc / Ngày)
              </h3>
              <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[#718096] dark:text-slate-300 tabular-nums">
                Asia/Ho_Chi_Minh (UTC+7){vnNowText ? ` · ${vnNowText}` : ''}
              </span>
            </div>
            <p className="text-xs text-[#718096] dark:text-slate-400 mt-0.5">
              Cấu hình linh hoạt giờ gửi (<code className="font-mono">06:00</code>, <code className="font-mono">11:30</code>, <code className="font-mono">13:02</code>, <code className="font-mono">17:00</code>), tần suất, đích nhận và bộ lọc nội dung từng bản tin.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleRestoreDefaults()}
            disabled={isResettingRules || isSavingRules}
            className="px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800 text-[#263445] dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
          >
            <RotateCcw className={`w-3.5 h-3.5 ${isResettingRules ? 'animate-spin' : ''}`} />
            <span>{isResettingRules ? 'Đang khôi phục...' : 'Khôi phục mặc định'}</span>
          </button>

          <button
            type="button"
            onClick={() => void loadStatus()}
            disabled={isLoadingStatus}
            className="px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] hover:bg-[#EAF4FF] dark:bg-slate-800 dark:hover:bg-slate-700 text-[#263445] dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoadingStatus ? 'animate-spin' : ''}`} />
            <span>Làm mới</span>
          </button>

          <button
            type="button"
            onClick={() => void handleSaveRules()}
            disabled={isSavingRules}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors disabled:opacity-50 ${
              hasUnsavedChanges
                ? 'bg-[#1976D2] hover:bg-[#155A9C] text-white shadow-xs'
                : 'bg-[#155A9C] hover:bg-[#1976D2] dark:bg-blue-600 dark:hover:bg-blue-700 text-white'
            }`}
          >
            <Save className="w-3.5 h-3.5" />
            <span>{isSavingRules ? 'Đang lưu...' : hasUnsavedChanges ? 'Lưu thay đổi lịch' : 'Lưu cấu hình lịch'}</span>
          </button>
        </div>
      </div>

      {/* Telegram Config Readiness Banner */}
      {!telegramConfigured && (
        <div className="px-5 py-3 bg-amber-50 dark:bg-amber-950/30 border-b border-amber-200 dark:border-amber-900/60 flex items-center gap-2 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>
            Chưa phát hiện đủ Bot Token &amp; Default Chat ID Telegram. Hệ thống vẫn tổng hợp In-App, nhưng cần gắn Bot Token + Chat ID trong <strong>Cài Đặt Telegram Bot</strong> để gửi tự động qua Telegram.
          </span>
        </div>
      )}

      {/* 4 Configurable Schedules */}
      <div className="divide-y divide-[#DFE7F0] dark:divide-slate-800">
        {rules.map((rule) => {
          const meta = RULE_META[rule.id];
          const isThisBusy = busyRuleId === rule.id;
          const draftTime = timeDrafts[rule.id] ?? rule.timeHHmm;
          const timeErr = timeErrors[rule.id];
          const isFiltersExpanded = expandedFiltersRuleId === rule.id;
          const filters = rule.contentFilters || {};
          const nextRunText = nextRuns[rule.id];

          const todayVNPrefix = vnNowText ? vnNowText.slice(0, 10) : '';
          const todayRuns = history.filter(
            (h) =>
              h.ruleId === rule.id &&
              ((vnNowDateISO && h.targetDateVN === vnNowDateISO) ||
                (todayVNPrefix && String(h.triggeredAt || '').startsWith(todayVNPrefix)))
          );
          const latestTodayAuto = todayRuns.find((h) => h.triggerMode === 'auto_schedule') || todayRuns[0];
          const sentTimeOnly = latestTodayAuto?.triggeredAt?.slice(11, 16) || '';

          return (
            <div
              key={rule.id}
              className="p-4 space-y-3 hover:bg-[#EAF4FF]/25 dark:hover:bg-slate-800/25 transition-colors"
            >
              <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
                <div className="flex items-start gap-3 min-w-0 flex-1">
                  <div className={`w-9 h-9 rounded-lg border flex items-center justify-center shrink-0 ${meta.accentBg}`}>
                    {meta.icon}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-[#263445] dark:text-white">
                        {rule.name}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[11px] font-bold border tabular-nums ${meta.accentBg} ${meta.accentText}`}>
                        {rule.timeHHmm}
                      </span>
                      <span className="text-[11px] font-semibold text-[#718096] dark:text-slate-400">
                        {rule.enabled ? 'Đang bật' : 'Đang tắt'}
                      </span>
                      {latestTodayAuto && (
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold border tabular-nums ${
                            latestTodayAuto.status === 'success'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
                              : latestTodayAuto.status === 'partial' || latestTodayAuto.status === 'retrying'
                              ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800'
                              : 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800'
                          }`}
                          title={latestTodayAuto.errorMessage || latestTodayAuto.summary}
                        >
                          {latestTodayAuto.status === 'success'
                            ? `Đã phát hôm nay${sentTimeOnly ? ` (${sentTimeOnly})` : ''}`
                            : latestTodayAuto.status === 'partial'
                            ? `Phát một phần (${sentTimeOnly || 'hôm nay'})`
                            : latestTodayAuto.status === 'retrying'
                            ? `Đang thử lại (${sentTimeOnly || 'hôm nay'})`
                            : 'Lỗi phát hôm nay'}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-[#718096] dark:text-slate-400 leading-relaxed">
                      {rule.description}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[#718096] dark:text-slate-400 tabular-nums">
                      <span>
                        Lần chạy tiếp theo:{' '}
                        <strong className="text-[#263445] dark:text-slate-200">
                          {rule.enabled ? nextRunText || `${rule.timeHHmm} (UTC+7)` : 'Đang tắt'}
                        </strong>
                      </span>
                      <span>
                        Đích nhận:{' '}
                        <strong className="text-[#263445] dark:text-slate-200">
                          {rule.recipientLabel || (rule.customChatId ? `Chat ${rule.customChatId}` : defaultChatId ? `Nhóm mặc định (${defaultChatId})` : 'Mặc định hệ thống')}
                        </strong>
                      </span>
                    </div>
                    {timeErr && (
                      <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                        {timeErr}
                      </p>
                    )}
                  </div>
                </div>

                {/* Controls: Toggle + Time + Frequency + Channel + Filters + Preview + Run Now */}
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs font-semibold text-[#263445] dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={(e) => updateRule(rule.id, { enabled: e.target.checked })}
                      className="rounded border-[#DFE7F0] text-[#1976D2] focus:ring-[#1976D2]"
                    />
                    <span>Bật</span>
                  </label>

                  <div
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border bg-[#F4F7FB] dark:bg-slate-800 ${
                      timeErr
                        ? 'border-rose-400 dark:border-rose-700'
                        : 'border-[#DFE7F0] dark:border-slate-700 focus-within:border-[#1976D2]'
                    }`}
                  >
                    <span className="text-[11px] font-semibold text-[#718096] dark:text-slate-400 whitespace-nowrap">
                      Giờ:
                    </span>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={5}
                      value={draftTime}
                      onChange={(e) => handleTimeInputChange(rule.id, e.target.value)}
                      onBlur={() => handleTimeInputBlur(rule.id)}
                      placeholder="06:00"
                      aria-label={`Nhập giờ báo cho ${rule.name}`}
                      className="w-14 py-0.5 text-center font-mono text-xs font-bold bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-700 rounded text-[#263445] dark:text-white tabular-nums outline-none focus:ring-2 focus:ring-[#1976D2]/25"
                    />
                  </div>

                  <select
                    value={rule.frequency || 'daily'}
                    onChange={(e) => {
                      const nextFreq = e.target.value as ScheduledAlertFrequency;
                      const nextWeekdays =
                        nextFreq === 'daily'
                          ? [0, 1, 2, 3, 4, 5, 6]
                          : nextFreq === 'weekdays_only'
                          ? [1, 2, 3, 4, 5]
                          : rule.weekdays?.length
                          ? rule.weekdays
                          : [1, 2, 3, 4, 5];
                      updateRule(rule.id, { frequency: nextFreq, weekdays: nextWeekdays });
                    }}
                    className="px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs font-semibold text-[#263445] dark:text-slate-200"
                  >
                    <option value="daily">Hàng ngày</option>
                    <option value="weekdays_only">Thứ 2 – Thứ 6</option>
                    <option value="custom_weekdays">Tùy chọn thứ</option>
                  </select>

                  <select
                    value={rule.channel}
                    onChange={(e) =>
                      updateRule(rule.id, { channel: e.target.value as ScheduledAlertChannel })
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs font-semibold text-[#263445] dark:text-slate-200"
                  >
                    <option value="telegram_and_inapp">Telegram + In-App</option>
                    <option value="telegram">Chỉ Telegram</option>
                    <option value="inapp">Chỉ In-App</option>
                  </select>

                  <button
                    type="button"
                    onClick={() =>
                      setExpandedFiltersRuleId((prev) => (prev === rule.id ? null : rule.id))
                    }
                    className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                      isFiltersExpanded
                        ? 'border-[#1976D2] bg-[#EAF4FF] text-[#155A9C] dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-700'
                        : 'border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] hover:bg-[#EAF4FF] dark:bg-slate-800 dark:hover:bg-slate-700 text-[#263445] dark:text-slate-200'
                    }`}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>Bộ lọc</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handlePreview(rule)}
                    disabled={isThisBusy}
                    className="px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white hover:bg-[#EAF4FF] dark:bg-slate-900 dark:hover:bg-slate-800 text-[#263445] dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                  >
                    <Eye className="w-3.5 h-3.5 text-[#718096]" />
                    <span>{isThisBusy && busyAction === 'preview' ? 'Đang tải...' : 'Xem trước'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleRunNow(rule)}
                    disabled={isThisBusy}
                    className="px-3 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{isThisBusy && busyAction === 'run' ? 'Đang gửi...' : 'Gửi ngay'}</span>
                  </button>
                </div>
              </div>

              {/* Weekday pills when custom_weekdays */}
              {rule.frequency === 'custom_weekdays' && (
                <div className="pl-12 flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-[11px] font-semibold text-[#718096] dark:text-slate-400 mr-1">
                    Các thứ trong tuần:
                  </span>
                  {WEEKDAY_LABELS.map((wd) => {
                    const active = (rule.weekdays || []).includes(wd.day);
                    return (
                      <button
                        key={wd.day}
                        type="button"
                        onClick={() => toggleRuleWeekday(rule.id, wd.day)}
                        className={`px-2 py-0.5 rounded border text-[11px] font-bold cursor-pointer transition-colors ${
                          active
                            ? 'bg-[#1976D2] text-white border-[#1976D2]'
                            : 'bg-white dark:bg-slate-900 text-[#718096] dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700'
                        }`}
                      >
                        {wd.label}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Expanded Rule Content Filters & Target Options */}
              {isFiltersExpanded && (
                <div className="ml-0 sm:ml-12 p-3.5 rounded-xl bg-[#F4F7FB] dark:bg-slate-800/60 border border-[#DFE7F0] dark:border-slate-700 space-y-3 text-xs">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold text-[#263445] dark:text-slate-200 mb-1">
                        Tên người / nhóm nhận (hiển thị nhật ký)
                      </label>
                      <input
                        type="text"
                        value={rule.recipientLabel || ''}
                        onChange={(e) => updateRule(rule.id, { recipientLabel: e.target.value })}
                        placeholder="VD: Ban Chủ nhiệm & Điều hành CLS"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-700 text-xs text-[#263445] dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-[#263445] dark:text-slate-200 mb-1">
                        Chat ID riêng (để trống nếu dùng Default Chat ID)
                      </label>
                      <input
                        type="text"
                        value={rule.customChatId || ''}
                        onChange={(e) => updateRule(rule.id, { customChatId: e.target.value })}
                        placeholder={defaultChatId || '-1001234567890'}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-700 font-mono text-xs text-[#263445] dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-[#263445] dark:text-slate-200 mb-1">
                        Múi giờ thực thi
                      </label>
                      <input
                        type="text"
                        value={rule.timezone || DEFAULT_TIMEZONE}
                        onChange={(e) => updateRule(rule.id, { timezone: e.target.value || DEFAULT_TIMEZONE })}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-[#DFE7F0] dark:border-slate-700 font-mono text-xs text-[#263445] dark:text-slate-100"
                      />
                    </div>
                  </div>

                  {/* Content toggles */}
                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <span className="text-[11px] font-bold text-[#718096] dark:text-slate-400">
                      Nội dung tổng hợp:
                    </span>
                    {(rule.id === 'morning_0700' || rule.id === 'evening_1700') && (
                      <>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={filters.includeTasks !== false}
                            onChange={(e) => updateRuleFilters(rule.id, { includeTasks: e.target.checked })}
                            className="rounded border-[#DFE7F0] text-[#1976D2]"
                          />
                          <span>Công việc &amp; Lịch trực</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={filters.includeLeaves !== false}
                            onChange={(e) => updateRuleFilters(rule.id, { includeLeaves: e.target.checked })}
                            className="rounded border-[#DFE7F0] text-[#1976D2]"
                          />
                          <span>Nhân sự &amp; Nghỉ phép</span>
                        </label>
                        {rule.id === 'morning_0700' && (
                          <label className="inline-flex items-center gap-1.5 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={filters.includeLeaveForecast !== false}
                              onChange={(e) => updateRuleFilters(rule.id, { includeLeaveForecast: e.target.checked })}
                              className="rounded border-[#DFE7F0] text-[#1976D2]"
                            />
                            <span>Dự báo nghỉ phép (7/30 ngày)</span>
                          </label>
                        )}
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={filters.includeDocuments !== false}
                            onChange={(e) => updateRuleFilters(rule.id, { includeDocuments: e.target.checked })}
                            className="rounded border-[#DFE7F0] text-[#1976D2]"
                          />
                          <span>Hồ sơ &amp; Chứng chỉ</span>
                        </label>
                      </>
                    )}
                    {(rule.id === 'noon_services_1245' || rule.id === 'noon_services_1302') && (
                      <>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={filters.includeServices !== false}
                            onChange={(e) => updateRuleFilters(rule.id, { includeServices: e.target.checked })}
                            className="rounded border-[#DFE7F0] text-[#1976D2]"
                          />
                          <span>Số liệu Dịch vụ Kỹ thuật</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={filters.includeTasks !== false}
                            onChange={(e) => updateRuleFilters(rule.id, { includeTasks: e.target.checked })}
                            className="rounded border-[#DFE7F0] text-[#1976D2]"
                          />
                          <span>Công việc mở</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={filters.includeLeaves !== false}
                            onChange={(e) => updateRuleFilters(rule.id, { includeLeaves: e.target.checked })}
                            className="rounded border-[#DFE7F0] text-[#1976D2]"
                          />
                          <span>Người nghỉ hôm nay</span>
                        </label>
                      </>
                    )}
                    {(rule.id === 'morning_0700' || rule.id === 'evening_1700') && (
                      <>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={filters.includeEquipment !== false}
                            onChange={(e) => updateRuleFilters(rule.id, { includeEquipment: e.target.checked })}
                            className="rounded border-[#DFE7F0] text-[#1976D2]"
                          />
                          <span>Thiết bị &amp; Sửa chữa</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={filters.includeOperationalAlerts !== false}
                            onChange={(e) => updateRuleFilters(rule.id, { includeOperationalAlerts: e.target.checked })}
                            className="rounded border-[#DFE7F0] text-[#1976D2]"
                          />
                          <span>Cảnh báo vận hành</span>
                        </label>
                      </>
                    )}
                  </div>

                  {/* Warning threshold & forecast days */}
                  {(rule.id === 'morning_0700' || rule.id === 'evening_1700') && (
                    <div className="flex flex-wrap items-center gap-4 pt-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-bold text-[#718096] dark:text-slate-400">
                          Mốc cảnh báo hết hạn:
                        </span>
                        {DEFAULT_WARNING_THRESHOLDS.map((d) => {
                          const active = (
                            filters.warningThresholdsDays?.length
                              ? filters.warningThresholdsDays
                              : DEFAULT_WARNING_THRESHOLDS
                          ).includes(d);
                          return (
                            <button
                              key={d}
                              type="button"
                              onClick={() => toggleThresholdDay(rule.id, d)}
                              className={`px-2 py-0.5 rounded border text-[11px] font-bold tabular-nums cursor-pointer ${
                                active
                                  ? 'bg-[#1976D2] text-white border-[#1976D2]'
                                  : 'bg-white dark:bg-slate-900 text-[#718096] dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700'
                              }`}
                            >
                              {d} ngày
                            </button>
                          );
                        })}
                      </div>

                      {rule.id === 'morning_0700' && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] font-bold text-[#718096] dark:text-slate-400">
                            Cửa sổ dự báo nghỉ:
                          </span>
                          {DEFAULT_FORECAST_DAYS.map((d) => {
                            const active = (
                              filters.forecastDays?.length ? filters.forecastDays : DEFAULT_FORECAST_DAYS
                            ).includes(d);
                            return (
                              <button
                                key={d}
                                type="button"
                                onClick={() => toggleForecastDay(rule.id, d)}
                                className={`px-2 py-0.5 rounded border text-[11px] font-bold tabular-nums cursor-pointer ${
                                  active
                                    ? 'bg-emerald-600 text-white border-emerald-600'
                                    : 'bg-white dark:bg-slate-900 text-[#718096] dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700'
                                }`}
                              >
                                {d} ngày tới
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Live Preview Panel */}
      {previewData && (
        <div className="p-4 sm:p-5 bg-[#F4F7FB] dark:bg-slate-950/60 border-t border-[#DFE7F0] dark:border-slate-800 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-[#1976D2] dark:text-blue-400">
                  Bản xem trước trực tiếp
                </span>
                <span className="text-xs text-[#718096] dark:text-slate-400 tabular-nums">
                  {previewData.generatedAtVN} · Ngày mục tiêu: {previewData.targetDateVN}
                </span>
              </div>
              <h4 className="text-sm font-bold text-[#263445] dark:text-white mt-0.5">
                {previewData.title}
              </h4>
            </div>
            <button
              type="button"
              onClick={() => setPreviewData(null)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800 cursor-pointer"
              title="Đóng bản xem trước"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {previewData.stats.map((st, idx) => (
              <div
                key={idx}
                className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
              >
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
                  {st.label}
                </div>
                <div
                  className={`text-sm font-bold mt-0.5 tabular-nums truncate ${
                    st.tone === 'danger'
                      ? 'text-rose-600 dark:text-rose-400'
                      : st.tone === 'warn'
                      ? 'text-amber-600 dark:text-amber-400'
                      : st.tone === 'good'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-slate-900 dark:text-white'
                  }`}
                >
                  {st.value}
                </div>
              </div>
            ))}
          </div>

          <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 mb-2.5 border-b border-slate-100 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400">
              <span>Nội dung chi tiết gửi Telegram</span>
              {previewData.dataSourceNotes.length > 0 && (
                <span>Nguồn: {previewData.dataSourceNotes.join(' · ')}</span>
              )}
            </div>
            <pre className="whitespace-pre-wrap font-sans text-xs leading-relaxed text-slate-800 dark:text-slate-200 max-h-[32rem] overflow-y-auto pr-1">
              {previewData.telegramMarkdown}
            </pre>
          </div>
        </div>
      )}

      {/* Notification History Table with Filters & Retry */}
      {showHistory && (
        <div className="p-4 sm:p-5 border-t border-[#DFE7F0] dark:border-slate-800 space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <h4 className="text-xs font-bold uppercase tracking-wider text-[#718096] dark:text-slate-400">
              Lịch sử gửi thông báo &amp; báo cáo tự động ({filteredHistory.length}/{history.length})
            </h4>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <div className="inline-flex items-center gap-1.5">
                <span className="text-[11px] text-[#718096]">Từ:</span>
                <input
                  type="date"
                  value={historyFromDate}
                  onChange={(e) => setHistoryFromDate(e.target.value)}
                  className="px-2 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs tabular-nums"
                />
              </div>
              <div className="inline-flex items-center gap-1.5">
                <span className="text-[11px] text-[#718096]">Đến:</span>
                <input
                  type="date"
                  value={historyToDate}
                  onChange={(e) => setHistoryToDate(e.target.value)}
                  className="px-2 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs tabular-nums"
                />
              </div>
              <select
                value={historyRuleFilter}
                onChange={(e) => setHistoryRuleFilter(e.target.value as 'all' | ScheduledAlertRuleId)}
                className="px-2.5 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs font-medium"
              >
                <option value="all">Tất cả báo cáo</option>
                {DEFAULT_SCHEDULED_ALERT_RULES.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              <select
                value={historyStatusFilter}
                onChange={(e) =>
                  setHistoryStatusFilter(e.target.value as 'all' | ScheduledAlertDeliveryStatus)
                }
                className="px-2.5 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs font-medium"
              >
                <option value="all">Tất cả trạng thái</option>
                <option value="success">Thành công</option>
                <option value="partial">Một phần</option>
                <option value="retrying">Đang thử lại</option>
                <option value="error">Lỗi gửi</option>
                <option value="processing">Đang xử lý</option>
                <option value="skipped">Đã bỏ qua</option>
              </select>
              {hasActiveHistoryFilters && (
                <button
                  type="button"
                  onClick={() => {
                    setHistoryRuleFilter('all');
                    setHistoryStatusFilter('all');
                    setHistoryFromDate('');
                    setHistoryToDate('');
                  }}
                  className="px-2 py-1 rounded-lg text-[11px] font-semibold text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40 cursor-pointer"
                >
                  Xóa lọc
                </button>
              )}
            </div>
          </div>

          {filteredHistory.length === 0 ? (
            <div className="p-5 text-center text-xs text-[#718096] dark:text-slate-400 bg-[#F4F7FB] dark:bg-slate-800/40 rounded-lg border border-[#DFE7F0] dark:border-slate-800">
              {history.length === 0
                ? 'Chưa có lịch sử phát báo cáo tự động nào. Bạn có thể bấm "Gửi ngay" hoặc chờ đến giờ đã đặt.'
                : 'Không có bản ghi lịch sử nào khớp với bộ lọc hiện tại.'}
            </div>
          ) : (
            <>
            {/* Mobile Alert History Cards (<768px) */}
            <div className="md:hidden divide-y divide-[#DFE7F0] dark:divide-slate-800 border border-[#DFE7F0] dark:border-slate-800 rounded-xl overflow-hidden">
              {filteredHistory.slice(0, 25).map((item) => {
                const canRetry =
                  !isLoadingStatus &&
                  (item.status === 'error' ||
                    item.status === 'retrying' ||
                    (item.status === 'partial' && !item.telegramSent));
                const isRetryingThis = retryingHistoryId === item.id;

                return (
                  <div key={`mhist-${item.id}`} className="p-3.5 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-bold text-xs text-[#263445] dark:text-slate-100">{item.ruleName}</div>
                        <div className="text-[11px] text-[#718096] dark:text-slate-400">
                          {item.triggerMode === 'auto_schedule'
                            ? 'Tự động đúng giờ'
                            : item.triggerMode === 'manual_retry'
                            ? 'Thử gửi lại thủ công'
                            : 'Chạy kiểm tra'}
                        </div>
                      </div>
                      <span
                        className={`inline-flex items-center gap-1 text-[11px] font-bold shrink-0 ${
                          item.status === 'success'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : item.status === 'partial' || item.status === 'retrying'
                            ? 'text-amber-600 dark:text-amber-400'
                            : item.status === 'skipped'
                            ? 'text-slate-500 dark:text-slate-400'
                            : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {item.status === 'success' ? (
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        ) : (
                          <AlertTriangle className="w-3.5 h-3.5" />
                        )}
                        <span>{STATUS_LABELS[item.status] || item.status}</span>
                      </span>
                    </div>

                    <div className="text-[11px] text-[#718096] dark:text-slate-400 tabular-nums space-y-0.5">
                      {item.scheduledAtVN && <div>Lịch: {item.scheduledAtVN}</div>}
                      <div>Chạy: {item.triggeredAt} · {item.recipient || defaultChatId || 'Mặc định'}</div>
                    </div>

                    {(item.summary || item.errorMessage) && (
                      <p className="text-[11px] text-[#263445] dark:text-slate-300 bg-[#F4F7FB] dark:bg-slate-800/60 p-2 rounded-lg border border-[#DFE7F0]/70 dark:border-slate-700 leading-relaxed">
                        {item.errorMessage ? `${item.summary} (${item.errorMessage})` : item.summary}
                      </p>
                    )}

                    {canRetry && (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={isRetryingThis}
                          onClick={() => void handleRetryHistoryItem(item)}
                          className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#EAF4FF] hover:bg-blue-100 dark:bg-blue-950/60 text-[#155A9C] dark:text-blue-300 border border-[#1976D2]/25 dark:border-blue-800 text-xs font-bold cursor-pointer disabled:opacity-50"
                        >
                          <RotateCcw className={`w-3.5 h-3.5 ${isRetryingThis ? 'animate-spin' : ''}`} />
                          <span>{isRetryingThis ? 'Đang thử...' : 'Thử lại'}</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-xs text-[#263445] dark:text-slate-200">
                <thead className="bg-[#F4F7FB] dark:bg-slate-800/80 text-[10px] uppercase font-bold text-[#718096]">
                  <tr>
                    <th className="p-2.5">Dự kiến / Thực tế</th>
                    <th className="p-2.5">Báo cáo &amp; Chế độ</th>
                    <th className="p-2.5">Đích nhận &amp; Kênh</th>
                    <th className="p-2.5">Trạng thái</th>
                    <th className="p-2.5">Tóm tắt / Chi tiết lỗi</th>
                    <th className="p-2.5 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-800">
                  {filteredHistory.slice(0, 25).map((item) => {
                    const canRetry =
                      !isLoadingStatus &&
                      (item.status === 'error' ||
                        item.status === 'retrying' ||
                        (item.status === 'partial' && !item.telegramSent));
                    const isRetryingThis = retryingHistoryId === item.id;

                    return (
                      <tr key={item.id} className="hover:bg-[#EAF4FF]/30 dark:hover:bg-slate-800/40">
                        <td className="p-2.5 whitespace-nowrap tabular-nums">
                          {item.scheduledAtVN && (
                            <div className="text-[11px] font-semibold text-[#263445] dark:text-slate-200">
                              Lịch: {item.scheduledAtVN}
                            </div>
                          )}
                          <div className="text-[11px] text-[#718096] dark:text-slate-400">
                            Chạy: {item.triggeredAt}
                          </div>
                        </td>
                        <td className="p-2.5">
                          <div className="font-semibold text-[#263445] dark:text-slate-100">
                            {item.ruleName}
                          </div>
                          <div className="text-[11px] text-[#718096] dark:text-slate-400">
                            {item.triggerMode === 'auto_schedule'
                              ? 'Tự động đúng giờ'
                              : item.triggerMode === 'manual_retry'
                              ? 'Thử gửi lại thủ công'
                              : 'Chạy kiểm tra'}
                          </div>
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          <div className="text-[11px] font-medium text-[#263445] dark:text-slate-200">
                            {item.recipient || defaultChatId || 'Mặc định'}
                          </div>
                          <div className="text-[11px] text-[#718096] dark:text-slate-400 tabular-nums">
                            {[
                              item.telegramSent
                                ? `Telegram${item.messageCount ? ` (${item.messageCount} tin)` : ''}`
                                : null,
                              item.inAppSaved ? 'In-App' : null
                            ]
                              .filter(Boolean)
                              .join(' + ') || 'Chưa phát'}
                          </div>
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1 text-[11px] font-bold ${
                              item.status === 'success'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : item.status === 'partial' || item.status === 'retrying'
                                ? 'text-amber-600 dark:text-amber-400'
                                : item.status === 'skipped'
                                ? 'text-slate-500 dark:text-slate-400'
                                : 'text-rose-600 dark:text-rose-400'
                            }`}
                          >
                            {item.status === 'success' ? (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            ) : (
                              <AlertTriangle className="w-3.5 h-3.5" />
                            )}
                            <span>{STATUS_LABELS[item.status] || item.status}</span>
                          </span>
                          {typeof item.retryCount === 'number' && item.retryCount > 0 && (
                            <div className="text-[10px] text-[#718096] dark:text-slate-400 tabular-nums">
                              Đã thử lại: {item.retryCount} lần
                            </div>
                          )}
                        </td>
                        <td
                          className="p-2.5 text-[#263445] dark:text-slate-300 max-w-md truncate"
                          title={item.errorMessage || item.summary}
                        >
                          {item.errorMessage ? `${item.summary} (${item.errorMessage})` : item.summary}
                        </td>
                        <td className="p-2.5 text-right whitespace-nowrap">
                          {canRetry && (
                            <button
                              type="button"
                              disabled={isRetryingThis}
                              onClick={() => void handleRetryHistoryItem(item)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#EAF4FF] hover:bg-blue-100 dark:bg-blue-950/60 dark:hover:bg-blue-900/60 text-[#155A9C] dark:text-blue-300 border border-[#1976D2]/25 dark:border-blue-800 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                            >
                              <RotateCcw className={`w-3 h-3 ${isRetryingThis ? 'animate-spin' : ''}`} />
                              <span>{isRetryingThis ? 'Đang thử...' : 'Thử lại'}</span>
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </>
          )}
        </div>
      )}
    </section>
  );
};
