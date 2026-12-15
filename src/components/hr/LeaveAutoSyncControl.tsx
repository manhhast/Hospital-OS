import React, { useEffect, useState } from 'react';
import { Clock, Loader2 } from 'lucide-react';
import {
  AUTO_SYNC_INTERVAL_PRESETS,
  googleLeaveSheetService,
  normalizeAutoSyncIntervalMinutes,
  type LeaveSheetAutoSyncStatus,
} from '../../services/googleLeaveSheetService';

interface LeaveAutoSyncControlProps {
  enabled: boolean;
  intervalMinutes?: number;
  onToggleEnabled: (enabled: boolean) => void;
  onChangeIntervalMinutes: (minutes: number) => void;
  compact?: boolean;
}

const formatNextRunTime = (ms: number | null): string => {
  if (!ms) return '';
  const dt = new Date(ms);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
  });
};

export const LeaveAutoSyncControl: React.FC<LeaveAutoSyncControlProps> = ({
  enabled,
  intervalMinutes,
  onToggleEnabled,
  onChangeIntervalMinutes,
  compact = false,
}) => {
  const normalizedInterval = normalizeAutoSyncIntervalMinutes(intervalMinutes);
  const isPreset = (AUTO_SYNC_INTERVAL_PRESETS as readonly number[]).includes(normalizedInterval);

  const [isCustomMode, setIsCustomMode] = useState<boolean>(() => !isPreset);
  const [customDraft, setCustomDraft] = useState<string>(() => String(normalizedInterval));
  const [runtimeStatus, setRuntimeStatus] = useState<LeaveSheetAutoSyncStatus>(() =>
    googleLeaveSheetService.getAutoSyncStatusSnapshot()
  );

  useEffect(() => {
    setCustomDraft(String(normalizedInterval));
    if (!isPreset) {
      setIsCustomMode(true);
    }
  }, [normalizedInterval, isPreset]);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const syncState = () => {
      setRuntimeStatus(googleLeaveSheetService.getAutoSyncStatusSnapshot());
      setNowMs(Date.now());
    };
    syncState();
    const unsub = googleLeaveSheetService.subscribeAutoSyncStatus(syncState);
    const unsubCfg = googleLeaveSheetService.subscribeAppsScriptConfig(syncState);
    return () => {
      unsub();
      unsubCfg();
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 10000);
    return () => window.clearInterval(id);
  }, [enabled]);

  const commitCustomDraft = (raw: string) => {
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setCustomDraft(String(normalizedInterval));
      return;
    }
    const clamped = normalizeAutoSyncIntervalMinutes(parsed);
    setCustomDraft(String(clamped));
    if (clamped !== normalizedInterval) {
      onChangeIntervalMinutes(clamped);
    }
  };

  const selectValue = isCustomMode || !isPreset ? 'custom' : String(normalizedInterval);
  const nextSyncMs = runtimeStatus.nextSyncAtMs;
  const isDueOrOverdue = Boolean(enabled && nextSyncMs !== null && nextSyncMs <= nowMs);
  const nextRunText = enabled && !isDueOrOverdue ? formatNextRunTime(nextSyncMs) : '';

  return (
    <div className="inline-flex flex-wrap items-center gap-2 text-xs">
      <label className="inline-flex items-center gap-2 cursor-pointer select-none font-semibold text-[#263445] dark:text-slate-100 whitespace-nowrap shrink-0">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onToggleEnabled(e.target.checked)}
          className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-[#1976D2] focus:ring-[#1976D2] cursor-pointer"
        />
        <span>
          {compact
            ? 'Tự động cập nhật Google Sheet theo chu kỳ'
            : 'Tự động cập nhật Google Sheet theo chu kỳ'}
        </span>
      </label>

      {enabled ? (
        <div className="inline-flex flex-wrap items-center gap-1.5">
          <select
            value={selectValue}
            onChange={(e) => {
              const val = e.target.value;
              if (val === 'custom') {
                setIsCustomMode(true);
                setCustomDraft(String(normalizedInterval));
              } else {
                const nextMins = normalizeAutoSyncIntervalMinutes(Number(val));
                setIsCustomMode(false);
                setCustomDraft(String(nextMins));
                onChangeIntervalMinutes(nextMins);
              }
            }}
            aria-label="Chọn chu kỳ tự động cập nhật Google Sheet"
            className="h-7 px-2 rounded-md border border-[#CBD5E1] dark:border-slate-600 bg-white dark:bg-slate-800 text-[#155A9C] dark:text-sky-300 font-semibold text-[11px] outline-none focus:border-[#1976D2] cursor-pointer"
          >
            <option value="1">Mỗi 1 phút</option>
            <option value="3">Mỗi 3 phút</option>
            <option value="5">Mỗi 5 phút</option>
            <option value="10">Mỗi 10 phút</option>
            <option value="15">Mỗi 15 phút</option>
            <option value="30">Mỗi 30 phút</option>
            <option value="60">Mỗi 1 giờ</option>
            <option value="custom">Tùy chỉnh...</option>
          </select>

          {selectValue === 'custom' && (
            <div className="inline-flex items-center gap-1">
              <input
                type="number"
                min={1}
                max={1440}
                step={1}
                value={customDraft}
                onChange={(e) => {
                  const raw = e.target.value;
                  setCustomDraft(raw);
                  const n = Number(raw);
                  if (Number.isInteger(n) && n >= 1 && n <= 1440) {
                    onChangeIntervalMinutes(n);
                  }
                }}
                onBlur={() => commitCustomDraft(customDraft)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitCustomDraft(customDraft);
                  }
                }}
                aria-label="Số phút chu kỳ tự động cập nhật"
                className="w-14 h-7 px-1.5 rounded-md border border-[#CBD5E1] dark:border-slate-600 bg-white dark:bg-slate-800 text-[#263445] dark:text-slate-100 text-[11px] font-semibold text-center tabular-nums outline-none focus:border-[#1976D2]"
              />
              <span className="text-[11px] text-[#475569] dark:text-slate-300 font-medium">
                phút
              </span>
            </div>
          )}

          {runtimeStatus.isSyncing ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#1976D2] dark:text-sky-400 whitespace-nowrap">
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>Đang đồng bộ...</span>
            </span>
          ) : runtimeStatus.lastError ? (
            <span
              title={runtimeStatus.lastError}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap max-w-[200px] truncate"
            >
              <Clock className="w-3 h-3 shrink-0" />
              <span className="truncate">{runtimeStatus.lastError}</span>
            </span>
          ) : isDueOrOverdue ? (
            <span
              title={
                runtimeStatus.serverAutoSyncActive
                  ? 'Hệ thống máy chủ đang tự động xử lý đồng bộ theo chu kỳ (kể cả khi đóng ứng dụng).'
                  : 'Đang chuẩn bị đồng bộ theo chu kỳ...'
              }
              className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1976D2] dark:text-sky-400 whitespace-nowrap"
            >
              <Clock className="w-3 h-3 shrink-0" />
              <span>Đang đến hạn đồng bộ...</span>
            </span>
          ) : nextRunText ? (
            <span
              title={
                runtimeStatus.serverAutoSyncActive
                  ? `Máy chủ tự động cập nhật nền mỗi ${normalizedInterval} phút (ngay cả khi đóng ứng dụng hoặc khóa màn hình).`
                  : `Hệ thống tự động cập nhật lại sau mỗi ${normalizedInterval} phút (vẫn có thể nhấn "Cập nhật Google Sheet" thủ công bất cứ lúc nào)`
              }
              className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 tabular-nums whitespace-nowrap"
            >
              <Clock className="w-3 h-3 shrink-0" />
              <span>
                Tự động lúc {nextRunText}
                {runtimeStatus.serverAutoSyncActive ? ' (chạy nền 24/7)' : ''}
              </span>
            </span>
          ) : null}
        </div>
      ) : (
        <span className="text-[11px] font-medium text-[#718096] dark:text-slate-400 whitespace-nowrap">
          (Đang tắt · Chỉ cập nhật thủ công)
        </span>
      )}
    </div>
  );
};
