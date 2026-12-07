import React, { useEffect, useMemo, useState } from 'react';
import {
  CalendarCheck,
  CalendarOff,
  Check,
  Loader2,
  SearchCheck,
  X,
} from 'lucide-react';
import type { ClsLeaveReviewItem } from '../../utils/weeklyRosterLeaveSync';
import {
  getRosterBadgeDisplay,
  WEEKLY_ROSTER_SYMBOLS,
} from '../../utils/weeklyRosterEngine';

interface WeeklyRosterLeaveReviewModalProps {
  isOpen: boolean;
  sheetName: string;
  scopeLabel: string;
  items: ClsLeaveReviewItem[];
  onClose: () => void;
  onApplySelections: (
    selections: Array<{
      item: ClsLeaveReviewItem;
      code: string;
      includeReasonInNote: boolean;
    }>
  ) => Promise<void>;
}

export const WeeklyRosterLeaveReviewModal: React.FC<WeeklyRosterLeaveReviewModalProps> = ({
  isOpen,
  sheetName,
  scopeLabel,
  items,
  onClose,
  onApplySelections,
}) => {
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [customCodes, setCustomCodes] = useState<Record<string, string>>({});
  const [includeReasonInNote, setIncludeReasonInNote] = useState<boolean>(false);
  const [filterMode, setFilterMode] = useState<'all' | 'needs_review'>('all');
  const [isApplying, setIsApplying] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMsg(null);
    const defaultSelected = new Set<string>();
    const initCodes: Record<string, string> = {};
    for (const item of items) {
      initCodes[item.key] = item.suggestedCode;
      if (
        item.needsReview &&
        item.entries.some((e) => e.approvalStatus === 'approved')
      ) {
        defaultSelected.add(item.key);
      }
    }
    setSelectedKeys(defaultSelected);
    setCustomCodes(initCodes);
  }, [isOpen, items]);

  const visibleItems = useMemo(() => {
    if (filterMode === 'needs_review') {
      return items.filter((item) => item.needsReview);
    }
    return items;
  }, [items, filterMode]);

  const needsReviewCount = useMemo(
    () => items.filter((i) => i.needsReview).length,
    [items]
  );

  if (!isOpen) return null;

  const toggleKey = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectAllVisibleNeedsReview = () => {
    const next = new Set<string>();
    for (const item of items) {
      if (item.needsReview) next.add(item.key);
    }
    setSelectedKeys(next);
  };

  const clearSelections = () => setSelectedKeys(new Set());

  const handleApply = async () => {
    setErrorMsg(null);
    const chosen = items
      .filter((item) => selectedKeys.has(item.key))
      .map((item) => ({
        item,
        code: customCodes[item.key] || item.suggestedCode,
        includeReasonInNote,
      }));

    if (chosen.length === 0) {
      setErrorMsg('Vui lòng chọn ít nhất 1 ngày nghỉ để đánh dấu vào bảng.');
      return;
    }

    setIsApplying(true);
    try {
      await onApplySelections(chosen);
      onClose();
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Không thể đánh dấu lịch nghỉ vào bảng.');
    } finally {
      setIsApplying(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[85] flex items-end sm:items-center justify-center bg-slate-950/60 backdrop-blur-xs p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cls-leave-review-title"
    >
      <div className="w-full sm:max-w-4xl max-h-[92dvh] flex flex-col bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-t-2xl sm:rounded-xl shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 bg-[#0F355B] dark:bg-[#0D1628] text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-amber-500/90 text-slate-950 flex items-center justify-center shrink-0">
              <SearchCheck className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 id="cls-leave-review-title" className="text-sm sm:text-base font-bold truncate">
                Rà Soát &amp; Đánh Dấu Ngày Nghỉ Nhân Viên Khoa CLS
              </h2>
              <p className="text-[11px] text-sky-200 truncate">
                Đối chiếu theo tên từ Lịch đăng ký nghỉ &amp; Đơn nghỉ phép · {scopeLabel} ({sheetName})
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-10 h-10 flex items-center justify-center rounded-lg text-sky-100 hover:text-white hover:bg-white/15 cursor-pointer shrink-0"
            aria-label="Đóng rà soát lịch nghỉ"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Toolbar */}
        <div className="px-4 sm:px-5 py-2.5 border-b border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800/70 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setFilterMode('all')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer transition-colors ${
                filterMode === 'all'
                  ? 'bg-[#1976D2] text-white border-[#155A9C]'
                  : 'bg-white dark:bg-slate-900 text-[#475569] dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700'
              }`}
            >
              Tất cả ({items.length})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('needs_review')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer transition-colors ${
                filterMode === 'needs_review'
                  ? 'bg-amber-600 text-white border-amber-700'
                  : 'bg-white dark:bg-slate-900 text-[#475569] dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700'
              }`}
            >
              Chưa đánh dấu / Lệch mã ({needsReviewCount})
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={selectAllVisibleNeedsReview}
              className="px-2.5 py-1.5 rounded-lg his-btn-secondary cursor-pointer whitespace-nowrap"
            >
              Chọn tất cả cần đánh dấu ({needsReviewCount})
            </button>
            <button
              type="button"
              onClick={clearSelections}
              className="px-2.5 py-1.5 rounded-lg his-btn-secondary cursor-pointer whitespace-nowrap"
            >
              Bỏ chọn
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto custom-scrollbar p-4 sm:p-5 space-y-3">
          {errorMsg && (
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200 text-xs font-medium">
              {errorMsg}
            </div>
          )}

          {visibleItems.length === 0 ? (
            <div className="py-10 text-center space-y-2">
              <CalendarOff className="w-9 h-9 text-slate-400 mx-auto" />
              <div className="text-sm font-semibold text-[#263445] dark:text-white">
                {items.length === 0
                  ? 'Không có lịch đăng ký nghỉ nào của nhân viên khoa CLS trong giai đoạn này'
                  : 'Tất cả ngày đăng ký nghỉ đã khớp với bảng lịch làm việc'}
              </div>
              <p className="text-xs text-[#718096] dark:text-slate-400">
                Hệ thống tự động đối chiếu họ tên nhân sự thuộc khoa CLS với dữ liệu từ menu Lịch đăng ký nghỉ.
              </p>
            </div>
          ) : (
            <div className="border border-[#DFE7F0] dark:border-slate-700 rounded-xl overflow-hidden">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="his-table-head">
                    <th className="w-10 px-2 py-2.5 text-center">Chọn</th>
                    <th className="px-2.5 py-2.5 text-left">Nhân viên (CLS)</th>
                    <th className="px-2.5 py-2.5 text-left">Ngày nghỉ</th>
                    <th className="px-2.5 py-2.5 text-left">Đơn đăng ký nghỉ</th>
                    <th className="px-2 py-2.5 text-center">Trên bảng</th>
                    <th className="px-2.5 py-2.5 text-center">Đánh dấu mã</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleItems.map((item) => {
                    const isChecked = selectedKeys.has(item.key);
                    const primary = item.entries[0];
                    const curBadge = getRosterBadgeDisplay(item.currentSheetCode);
                    const targetCode = customCodes[item.key] || item.suggestedCode;

                    return (
                      <tr
                        key={item.key}
                        className={`his-table-row ${
                          isChecked ? 'bg-amber-50/50 dark:bg-amber-950/15' : ''
                        }`}
                      >
                        <td className="px-2 py-2 text-center">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleKey(item.key)}
                            className="w-4 h-4 accent-[#1976D2] cursor-pointer"
                            aria-label={`Chọn ${item.employee.fullName} ngày ${item.dateDisplay}`}
                          />
                        </td>
                        <td className="px-2.5 py-2">
                          <div className="font-bold text-[#263445] dark:text-white">
                            {item.employee.fullName}
                          </div>
                          <div className="text-[11px] text-[#718096] dark:text-slate-400">
                            {item.employee.department}
                            {item.employee.specialty ? ` · ${item.employee.specialty}` : ''}
                          </div>
                        </td>
                        <td className="px-2.5 py-2 whitespace-nowrap tabular-nums">
                          <div className="font-semibold text-[#263445] dark:text-slate-100">
                            {item.weekdayLabel}
                          </div>
                          <div className="text-[11px] text-[#718096] dark:text-slate-400">
                            {item.dateDisplay}
                          </div>
                        </td>
                        <td className="px-2.5 py-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-[#263445] dark:text-slate-100">
                              {primary.leaveTypeLabel} ({item.originLeaveCode})
                            </span>
                            <span
                              className={`text-[10px] font-bold ${
                                primary.approvalStatus === 'approved'
                                  ? 'text-emerald-700 dark:text-emerald-300'
                                  : 'text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              · {primary.approvalStatusLabel}
                            </span>
                          </div>
                          <div className="text-[11px] text-[#718096] dark:text-slate-400 line-clamp-1">
                            {primary.sourceLabel}
                            {primary.reason ? ` · "${primary.reason}"` : ''}
                          </div>
                        </td>
                        <td className="px-2.5 py-2 text-center">
                          <div className="flex flex-col items-center gap-0.5">
                            <span
                              className={`inline-flex items-center justify-center min-w-[38px] h-6 px-1.5 rounded border text-[11px] font-bold tabular-nums ${curBadge.className}`}
                            >
                              {curBadge.code || '—'}
                            </span>
                            {item.alreadyMarkedSame && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                                <Check className="w-3 h-3" /> Đã khớp
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-2.5 py-2 text-center">
                          <select
                            aria-label={`Mã đánh dấu cho ${item.employee.fullName} ngày ${item.dateDisplay}`}
                            value={targetCode}
                            onChange={(e) => {
                              const val = e.target.value;
                              setCustomCodes((prev) => ({ ...prev, [item.key]: val }));
                              setSelectedKeys((prev) => {
                                const next = new Set(prev);
                                next.add(item.key);
                                return next;
                              });
                            }}
                            className="min-h-[34px] px-2 py-1 text-xs font-bold his-input cursor-pointer"
                          >
                            {WEEKLY_ROSTER_SYMBOLS.map((sym) => (
                              <option key={sym.code} value={sym.code}>
                                {sym.code} - {sym.shortLabel}
                              </option>
                            ))}
                            <option value="KL">KL - Nghỉ không lương</option>
                          </select>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-4 sm:px-5 py-3.5 border-t border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-[#0D1628] shrink-0 pb-safe">
          <label className="inline-flex items-center gap-2 text-xs text-[#475569] dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={includeReasonInNote}
              onChange={(e) => setIncludeReasonInNote(e.target.checked)}
              className="w-4 h-4 accent-[#1976D2] cursor-pointer"
            />
            <span>Ghi thêm lý do vào cột Ghi chú (không bắt buộc — mặc định chỉ điền ký hiệu vào bảng)</span>
          </label>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isApplying}
              className="min-h-[42px] px-4 py-2 text-xs his-btn-secondary cursor-pointer whitespace-nowrap"
            >
              Đóng
            </button>
            <button
              type="button"
              onClick={handleApply}
              disabled={isApplying || selectedKeys.size === 0}
              className="inline-flex items-center justify-center gap-1.5 min-h-[42px] px-4 py-2 text-xs his-btn-primary cursor-pointer whitespace-nowrap disabled:opacity-50"
            >
              {isApplying ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Đang đánh dấu...</span>
                </>
              ) : (
                <>
                  <CalendarCheck className="w-4 h-4" />
                  <span>Đánh dấu vào bảng ({selectedKeys.size})</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
