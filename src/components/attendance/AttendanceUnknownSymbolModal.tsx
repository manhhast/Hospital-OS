import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Eye,
  RefreshCw,
  SkipForward,
  X,
} from 'lucide-react';
import type {
  AttendanceSymbolRule,
  ClipboardPasteCellChange,
  ClipboardPasteValidationResult,
} from '../../types/attendance';
import {
  applyPasteResolutionsAndBuildChanges,
  type UnknownResolutionChoice,
} from '../../utils/attendanceEngine';

interface AttendanceUnknownSymbolModalProps {
  isOpen: boolean;
  title?: string;
  validation: ClipboardPasteValidationResult | null;
  activeSymbols: AttendanceSymbolRule[];
  activeRulesMap: Map<string, AttendanceSymbolRule>;
  onCancel: () => void;
  onConfirmApply: (resolvedChanges: ClipboardPasteCellChange[]) => void;
}

export const AttendanceUnknownSymbolModal: React.FC<AttendanceUnknownSymbolModalProps> = ({
  isOpen,
  title = 'PHÁT HIỆN KÝ HIỆU CHẤM CÔNG CHƯA ĐƯỢC KHAI BÁO',
  validation,
  activeSymbols,
  activeRulesMap,
  onCancel,
  onConfirmApply,
}) => {
  const [groupChoices, setGroupChoices] = useState<
    Record<string, { mode: 'apply_all' | 'individual' | 'skip'; replacementCode: string }>
  >({});
  const [individualChoices, setIndividualChoices] = useState<
    Record<string, UnknownResolutionChoice>
  >({});
  const [showPreviewStep, setShowPreviewStep] = useState(false);

  useEffect(() => {
    if (!isOpen || !validation) return;
    const initGroups: Record<
      string,
      { mode: 'apply_all' | 'individual' | 'skip'; replacementCode: string }
    > = {};
    for (const grp of validation.unknownGroups) {
      initGroups[grp.normalizedSymbol] = {
        mode: 'apply_all',
        replacementCode: '',
      };
    }
    setGroupChoices(initGroups);
    setIndividualChoices({});
    setShowPreviewStep(false);
  }, [isOpen, validation]);

  const sortedValidSymbols = useMemo(
    () =>
      [...activeSymbols]
        .filter((s) => s.isActive)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [activeSymbols]
  );

  const occurrenceResolutions = useMemo(() => {
    if (!validation) return {};
    const out: Record<string, UnknownResolutionChoice> = {};
    for (const grp of validation.unknownGroups) {
      const gState = groupChoices[grp.normalizedSymbol];
      for (const occ of grp.occurrences) {
        const coord = `${occ.userId}:${occ.dayOfMonth}`;
        if (!gState) continue;
        if (gState.mode === 'skip') {
          out[coord] = { mode: 'skip' };
        } else if (gState.mode === 'apply_all') {
          if (gState.replacementCode) {
            out[coord] = { mode: 'replace', replacementCode: gState.replacementCode };
          }
        } else {
          const ind = individualChoices[coord];
          if (ind) {
            out[coord] = ind;
          }
        }
      }
    }
    return out;
  }, [validation, groupChoices, individualChoices]);

  const previewResult = useMemo(() => {
    if (!validation) return { resolvedChanges: [], unresolvedCount: 0 };
    return applyPasteResolutionsAndBuildChanges({
      validation,
      occurrenceResolutions,
      activeRulesMap,
    });
  }, [validation, occurrenceResolutions, activeRulesMap]);

  if (!isOpen || !validation) return null;

  const totalUnknownOccurrences = validation.unknownGroups.reduce(
    (s, g) => s + g.occurrences.length,
    0
  );
  const actionChanges = previewResult.resolvedChanges.filter((c) => c.action !== 'skip');
  const canProceed = previewResult.unresolvedCount === 0;

  return (
    <div className="fixed inset-0 z-[95] flex items-center justify-center p-3 sm:p-5 bg-slate-950/65 backdrop-blur-xs">
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-2xl max-w-4xl w-full max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-800/70 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-amber-100 dark:bg-amber-900/60 border border-amber-300 dark:border-amber-700 flex items-center justify-center text-amber-700 dark:text-amber-300 shrink-0">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-amber-950 dark:text-amber-200 truncate">
                {title}
              </h3>
              <p className="text-xs text-amber-800 dark:text-amber-300/90">
                Phát hiện <strong className="tabular-nums">{validation.unknownGroups.length}</strong> ký hiệu lạ
                ({totalUnknownOccurrences} ô) chưa có trong Danh mục ký hiệu. Hệ thống chưa ghi bất kỳ dữ liệu nào.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-2 rounded-lg text-amber-900 dark:text-amber-300 hover:bg-amber-200/50 dark:hover:bg-amber-900/50 cursor-pointer shrink-0"
            aria-label="Hủy thao tác"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step Toggle Tabs */}
        <div className="px-5 py-2.5 bg-slate-50 dark:bg-slate-900/50 border-b border-[#DFE7F0] dark:border-slate-700/80 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowPreviewStep(false)}
              className={`px-3 py-1.5 rounded-lg font-semibold transition-colors cursor-pointer ${
                !showPreviewStep
                  ? 'bg-[#1976D2] text-white'
                  : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-[#DFE7F0] dark:border-slate-700'
              }`}
            >
              1. Xử lý ký hiệu chưa hợp lệ ({validation.unknownGroups.length})
            </button>
            <button
              type="button"
              onClick={() => setShowPreviewStep(true)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-semibold transition-colors cursor-pointer ${
                showPreviewStep
                  ? 'bg-[#1976D2] text-white'
                  : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-[#DFE7F0] dark:border-slate-700'
              }`}
            >
              <Eye className="w-3.5 h-3.5" />
              <span>2. Xem trước thay đổi ({actionChanges.length} ô)</span>
            </button>
          </div>

          <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400 tabular-nums">
            {previewResult.unresolvedCount === 0
              ? 'Tất cả ký hiệu lạ đã được xử lý'
              : `Còn ${previewResult.unresolvedCount} ô chưa chọn phương án`}
          </span>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 custom-scrollbar">
          {!showPreviewStep ? (
            validation.unknownGroups.map((group) => {
              const gState = groupChoices[group.normalizedSymbol] || {
                mode: 'apply_all' as const,
                replacementCode: '',
              };
              const firstOcc = group.occurrences[0];

              return (
                <div
                  key={group.normalizedSymbol}
                  className="rounded-xl border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900/40 overflow-hidden"
                >
                  {/* Group Summary Table Matching Master Spec */}
                  <div className="p-3.5 bg-slate-50/80 dark:bg-slate-800/60 border-b border-[#DFE7F0] dark:border-slate-700 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs flex-1">
                      <div>
                        <div className="text-[11px] text-[#718096] dark:text-slate-400">Ký hiệu chưa hợp lệ</div>
                        <div className="mt-0.5 font-mono font-bold text-rose-700 dark:text-rose-300 text-sm">
                          {group.rawExamples.join(' / ')}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-[#718096] dark:text-slate-400">Trạng thái</div>
                        <div className="mt-0.5 font-semibold text-amber-700 dark:text-amber-300">
                          Chưa có trong danh mục
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-[#718096] dark:text-slate-400">Ví dụ vị trí</div>
                        <div className="mt-0.5 font-medium text-slate-800 dark:text-slate-200 truncate">
                          {firstOcc?.employeeName} · {firstOcc?.dateLabel}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-[#718096] dark:text-slate-400">Số lần xuất hiện</div>
                        <div className="mt-0.5 font-bold text-[#155A9C] dark:text-sky-300 tabular-nums">
                          {group.occurrences.length} ô
                        </div>
                      </div>
                    </div>

                    {/* Resolution Mode Controls */}
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() =>
                          setGroupChoices((prev) => ({
                            ...prev,
                            [group.normalizedSymbol]: { ...gState, mode: 'apply_all' },
                          }))
                        }
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer transition-colors ${
                          gState.mode === 'apply_all'
                            ? 'bg-[#1976D2] text-white border-[#1976D2]'
                            : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700'
                        }`}
                      >
                        Thay thế tất cả ({group.occurrences.length})
                      </button>

                      {group.occurrences.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            setGroupChoices((prev) => ({
                              ...prev,
                              [group.normalizedSymbol]: { ...gState, mode: 'individual' },
                            }))
                          }
                          className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer transition-colors ${
                            gState.mode === 'individual'
                              ? 'bg-[#1976D2] text-white border-[#1976D2]'
                              : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700'
                          }`}
                        >
                          Chọn từng ô
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() =>
                          setGroupChoices((prev) => ({
                            ...prev,
                            [group.normalizedSymbol]: { ...gState, mode: 'skip' },
                          }))
                        }
                        className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer transition-colors ${
                          gState.mode === 'skip'
                            ? 'bg-slate-700 text-white border-slate-700'
                            : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700'
                        }`}
                      >
                        <SkipForward className="w-3.5 h-3.5" />
                        <span>Bỏ qua</span>
                      </button>
                    </div>
                  </div>

                  {/* Replacement Selector */}
                  <div className="p-3.5 space-y-3">
                    {gState.mode === 'apply_all' && (
                      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
                        <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 shrink-0">
                          Chọn ký hiệu hợp lệ thay thế cho cả {group.occurrences.length} ô:
                        </label>
                        <select
                          value={gState.replacementCode}
                          onChange={(e) =>
                            setGroupChoices((prev) => ({
                              ...prev,
                              [group.normalizedSymbol]: {
                                ...gState,
                                replacementCode: e.target.value,
                              },
                            }))
                          }
                          className="flex-1 min-w-[240px] px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#1976D2]"
                        >
                          <option value="">-- Chọn ký hiệu chuẩn trong danh mục --</option>
                          {sortedValidSymbols.map((sym) => (
                            <option key={sym.id} value={sym.code}>
                              {sym.code} — {sym.description}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {gState.mode === 'skip' && (
                      <div className="text-xs text-slate-600 dark:text-slate-400">
                        Toàn bộ {group.occurrences.length} ô mang ký hiệu{' '}
                        <span className="font-mono font-bold">{group.normalizedSymbol}</span> sẽ được giữ nguyên giá trị cũ (bỏ qua không ghi đè).
                      </div>
                    )}

                    {gState.mode === 'individual' && (
                      <div className="overflow-x-auto border border-[#DFE7F0] dark:border-slate-700 rounded-lg">
                        <table className="w-full text-xs">
                          <thead className="bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                            <tr>
                              <th className="px-3 py-2 text-left font-semibold">Nhân viên</th>
                              <th className="px-3 py-2 text-left font-semibold">Phòng</th>
                              <th className="px-3 py-2 text-left font-semibold">Ngày</th>
                              <th className="px-3 py-2 text-left font-semibold">Phương án xử lý</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-700">
                            {group.occurrences.map((occ) => {
                              const coord = `${occ.userId}:${occ.dayOfMonth}`;
                              const choice = individualChoices[coord];
                              const selectVal =
                                choice?.mode === 'skip'
                                  ? '__SKIP__'
                                  : choice?.replacementCode || '';
                              return (
                                <tr key={occ.occurrenceId}>
                                  <td className="px-3 py-2 font-medium text-slate-900 dark:text-slate-100">
                                    {occ.employeeName}
                                  </td>
                                  <td className="px-3 py-2 text-slate-600 dark:text-slate-400">
                                    {occ.department}
                                  </td>
                                  <td className="px-3 py-2 tabular-nums font-medium">
                                    {occ.dateLabel}
                                  </td>
                                  <td className="px-3 py-2">
                                    <select
                                      value={selectVal}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setIndividualChoices((prev) => {
                                          const copy = { ...prev };
                                          if (!val) delete copy[coord];
                                          else if (val === '__SKIP__') copy[coord] = { mode: 'skip' };
                                          else copy[coord] = { mode: 'replace', replacementCode: val };
                                          return copy;
                                        });
                                      }}
                                      className="w-full px-2.5 py-1.5 rounded-md border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
                                    >
                                      <option value="">-- Chọn xử lý --</option>
                                      <option value="__SKIP__">Bỏ qua ô này (giữ nguyên)</option>
                                      {sortedValidSymbols.map((sym) => (
                                        <option key={sym.id} value={sym.code}>
                                          Thay bằng {sym.code} — {sym.description}
                                        </option>
                                      ))}
                                    </select>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {gState.mode !== 'individual' && group.occurrences.length > 0 && (
                      <div className="text-[11px] text-[#718096] dark:text-slate-400">
                        Vị trí bị ảnh hưởng:{' '}
                        {group.occurrences
                          .slice(0, 6)
                          .map((o) => `${o.employeeName} (${o.dateLabel})`)
                          .join(', ')}
                        {group.occurrences.length > 6
                          ? ` và ${group.occurrences.length - 6} vị trí khác`
                          : ''}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          ) : (
            <div className="space-y-3">
              <div className="text-xs text-slate-600 dark:text-slate-300 flex items-center justify-between gap-2">
                <span>
                  Danh sách các ô chấm công sẽ được cập nhật khi nhấn <strong>Xác nhận &amp; Áp dụng</strong>:
                </span>
                <span className="font-semibold text-[#155A9C] dark:text-sky-300 tabular-nums">
                  {actionChanges.length} thay đổi / {previewResult.resolvedChanges.length} ô đã quét
                </span>
              </div>

              <div className="border border-[#DFE7F0] dark:border-slate-700 rounded-xl overflow-hidden">
                <div className="max-h-[48vh] overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 sticky top-0">
                      <tr>
                        <th className="px-3 py-2 text-left font-semibold">Nhân viên</th>
                        <th className="px-3 py-2 text-left font-semibold">Ngày</th>
                        <th className="px-3 py-2 text-left font-semibold">Giá trị gốc (Excel)</th>
                        <th className="px-3 py-2 text-left font-semibold">Giá trị cũ</th>
                        <th className="px-3 py-2 text-left font-semibold">Giá trị mới áp dụng</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-700">
                      {actionChanges.slice(0, 300).map((ch, idx) => (
                        <tr key={`${ch.userId}-${ch.dayOfMonth}-${idx}`}>
                          <td className="px-3 py-1.5 font-medium text-slate-900 dark:text-slate-100">
                            {ch.employeeName}
                          </td>
                          <td className="px-3 py-1.5 tabular-nums">{ch.dateLabel}</td>
                          <td className="px-3 py-1.5 font-mono text-slate-500">{ch.rawSymbol || '—'}</td>
                          <td className="px-3 py-1.5 font-mono text-slate-500">
                            {ch.previousSymbol || '(Trống)'}
                          </td>
                          <td className="px-3 py-1.5 font-mono font-bold text-emerald-700 dark:text-emerald-300">
                            {ch.action === 'clear' ? '(Xóa ô)' : `${ch.newSymbol} — ${ch.rule?.description || ''}`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-900/70 border-t border-[#DFE7F0] dark:border-slate-700 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 rounded-lg border border-rose-200 dark:border-rose-800/70 bg-white dark:bg-slate-800 text-rose-700 dark:text-rose-300 text-xs font-semibold hover:bg-rose-50 dark:hover:bg-rose-950/30 cursor-pointer"
          >
            Hủy toàn bộ thao tác
          </button>

          <div className="flex items-center gap-2">
            {!showPreviewStep ? (
              <button
                type="button"
                disabled={!canProceed}
                onClick={() => setShowPreviewStep(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-semibold cursor-pointer"
              >
                <span>Xem trước thay đổi</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setShowPreviewStep(false)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Quay lại chỉnh sửa</span>
                </button>
                <button
                  type="button"
                  disabled={!canProceed}
                  onClick={() => onConfirmApply(previewResult.resolvedChanges)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white text-xs font-semibold cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Xác nhận &amp; Áp dụng ({actionChanges.length} ô)</span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
