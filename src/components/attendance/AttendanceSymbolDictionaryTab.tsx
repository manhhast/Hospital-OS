import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Edit3,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ToggleLeft,
  ToggleRight,
  X,
} from 'lucide-react';
import type {
  AttendanceColorToken,
  AttendanceReportCategory,
  AttendanceSymbolRule,
} from '../../types/attendance';
import type { ResolvedPermissions } from '../../utils/rbac';
import {
  formatAttendanceSymbolTwoLine,
  getSymbolBadgeStyle,
} from '../../utils/attendanceEngine';

interface AttendanceSymbolDictionaryTabProps {
  year: number;
  month: number;
  symbols: AttendanceSymbolRule[];
  permissions: ResolvedPermissions;
  onSaveSymbol: (rule: Partial<AttendanceSymbolRule>) => Promise<void>;
  onRecalculatePeriod: (year: number, month: number) => Promise<void>;
  onShowToast: (title: string, message: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

const CATEGORY_LABELS: Record<AttendanceReportCategory, string> = {
  working: 'Đi làm',
  annual_leave: 'Nghỉ phép năm',
  unpaid_leave: 'Nghỉ không lương / việc riêng',
  compensatory_leave: 'Nghỉ bù',
  holiday: 'Nghỉ lễ tết',
  sick_leave: 'Nghỉ ốm / điều dưỡng',
  maternity: 'Thai sản / dưỡng sức',
  prenatal_checkup: 'Khám thai',
  child_sick: 'Con ốm',
  funeral_wedding: 'Hiếu, hỉ',
  business_trip: 'Công tác',
  study: 'Học tập',
  field_screening: 'Khám tuyến',
  practice: 'Thực hành',
  quarantine: 'Cách ly',
  stop_work: 'Ngừng việc',
  other: 'Khác',
};

const COLOR_OPTIONS: AttendanceColorToken[] = [
  'emerald',
  'sky',
  'amber',
  'rose',
  'indigo',
  'teal',
  'purple',
  'slate',
];

const EMPTY_FORM: Partial<AttendanceSymbolRule> = {
  code: '',
  description: '',
  dayValueType: 'full',
  category: 'working',
  isActive: true,
  sortOrder: 99,
  colorToken: 'sky',
  aliases: [],
  workDaysWeight: 0,
  fieldScreeningWeight: 0,
  prenatalWeight: 0,
  childSickWeight: 0,
  annualLeaveWeight: 0,
  compensatoryLeaveWeight: 0,
  holidayWeight: 0,
  sickLeaveWeight: 0,
  funeralWeddingWeight: 0,
  businessTripWeight: 0,
  studyWeight: 0,
  unpaidLeaveWeight: 0,
  maternityWeight: 0,
  practiceWeight: 0,
  otherWeight: 0,
};

export const AttendanceSymbolDictionaryTab: React.FC<AttendanceSymbolDictionaryTabProps> = ({
  year,
  month,
  symbols,
  permissions,
  onSaveSymbol,
  onRecalculatePeriod,
  onShowToast,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [catFilter, setCatFilter] = useState<'ALL' | AttendanceReportCategory>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'active' | 'inactive'>('ALL');
  const [editingRule, setEditingRule] = useState<Partial<AttendanceSymbolRule> | null>(null);
  const [aliasesText, setAliasesText] = useState('');
  const [saving, setSaving] = useState(false);
  const [recalculating, setRecalculating] = useState(false);

  const filteredSymbols = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return [...symbols]
      .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code, 'vi'))
      .filter((s) => {
        if (catFilter !== 'ALL' && s.category !== catFilter) return false;
        if (statusFilter === 'active' && !s.isActive) return false;
        if (statusFilter === 'inactive' && s.isActive) return false;
        if (q) {
          return (
            s.code.toLowerCase().includes(q) ||
            s.description.toLowerCase().includes(q) ||
            (s.aliases || []).some((al) => al.toLowerCase().includes(q))
          );
        }
        return true;
      });
  }, [symbols, searchQuery, catFilter, statusFilter]);

  const openModal = (rule?: AttendanceSymbolRule) => {
    if (rule) {
      setEditingRule({ ...rule });
      setAliasesText((rule.aliases || []).join(', '));
    } else {
      setEditingRule({ ...EMPTY_FORM, sortOrder: symbols.length + 1 });
      setAliasesText('');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRule?.code?.trim() || !editingRule?.description?.trim()) {
      onShowToast('Thiếu thông tin', 'Vui lòng nhập Ký hiệu và Diễn giải.', 'warning');
      return;
    }
    setSaving(true);
    try {
      const parsedAliases = aliasesText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await onSaveSymbol({
        ...editingRule,
        code: editingRule.code.trim(),
        description: editingRule.description.trim(),
        aliases: parsedAliases,
      });
      onShowToast('Đã lưu ký hiệu', `Ký hiệu "${editingRule.code.trim()}" đã được lưu.`, 'success');
      setEditingRule(null);
    } catch (err: any) {
      onShowToast('Không thể lưu ký hiệu', err?.message || 'Lỗi máy chủ', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (rule: AttendanceSymbolRule) => {
    if (!permissions.canManageAttendanceSymbols) return;
    try {
      await onSaveSymbol({ ...rule, isActive: !rule.isActive });
      onShowToast(
        rule.isActive ? 'Đã vô hiệu hóa ký hiệu' : 'Đã kích hoạt ký hiệu',
        `${rule.code} — ${rule.description}`,
        'info'
      );
    } catch (err: any) {
      onShowToast('Lỗi cập nhật ký hiệu', err?.message || 'Lỗi máy chủ', 'error');
    }
  };

  const handleRecalculate = async () => {
    setRecalculating(true);
    try {
      await onRecalculatePeriod(year, month);
    } finally {
      setRecalculating(false);
    }
  };

  const formatWeightSummary = (s: AttendanceSymbolRule): string[] => {
    const list: string[] = [];
    if (s.workDaysWeight) list.push(`SC đi làm: ${s.workDaysWeight}`);
    if (s.annualLeaveWeight) list.push(`Phép: ${s.annualLeaveWeight}`);
    if (s.unpaidLeaveWeight) list.push(`Không lương: ${s.unpaidLeaveWeight}`);
    if (s.compensatoryLeaveWeight) list.push(`Nghỉ bù: ${s.compensatoryLeaveWeight}`);
    if (s.holidayWeight) list.push(`Lễ tết: ${s.holidayWeight}`);
    if (s.businessTripWeight) list.push(`Công tác: ${s.businessTripWeight}`);
    if (s.fieldScreeningWeight) list.push(`Khám tuyến: ${s.fieldScreeningWeight}`);
    if (s.prenatalWeight) list.push(`Khám thai: ${s.prenatalWeight}`);
    if (s.childSickWeight) list.push(`Con ốm: ${s.childSickWeight}`);
    if (s.sickLeaveWeight) list.push(`Nghỉ ốm: ${s.sickLeaveWeight}`);
    if (s.funeralWeddingWeight) list.push(`Hiếu, hỉ: ${s.funeralWeddingWeight}`);
    if (s.studyWeight) list.push(`Học luôn: ${s.studyWeight}`);
    if (s.maternityWeight) list.push(`Thai sản/VS: ${s.maternityWeight}`);
    if (s.practiceWeight) list.push(`Thực hành: ${s.practiceWeight}`);
    if (s.otherWeight) list.push(`Khác: ${s.otherWeight}`);
    return list;
  };

  return (
    <div className="space-y-4">
      {/* Non-retroactive protection warning */}
      <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200 max-w-3xl">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
          <div>
            <strong>Bảo vệ dữ liệu lịch sử (Không hồi tố tự động):</strong> Thay đổi trọng số ký hiệu chỉ áp dụng cho lần chấm công mới. Các kỳ đã chấm giữ nguyên rule snapshot tại thời điểm ghi nhận, trừ khi người có thẩm quyền bấm nút tính toán lại kỳ công.
          </div>
        </div>
        {permissions.canManageAttendanceSymbols && (
          <button
            type="button"
            disabled={recalculating}
            onClick={() => void handleRecalculate()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold disabled:opacity-60 cursor-pointer shrink-0"
          >
            {recalculating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            <span>Tính toán lại T{month}/{year}</span>
          </button>
        )}
      </div>

      {/* Header & Filters */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-3.5 shadow-2xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-[#1976D2]" />
            <h3 className="text-sm font-bold text-[#263445] dark:text-white">
              Danh mục 40+ Ký hiệu Chấm công (Sheet KH)
            </h3>
          </div>
          {permissions.canManageAttendanceSymbols && (
            <button
              type="button"
              onClick={() => openModal()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Thêm ký hiệu</span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search className="w-3.5 h-3.5 text-[#718096] absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm mã ký hiệu, diễn giải..."
              className="w-full h-9 pl-8 pr-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            />
          </div>
          <select
            value={catFilter}
            onChange={(e) => setCatFilter(e.target.value as typeof catFilter)}
            className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
          >
            <option value="ALL">Tất cả nhóm loại</option>
            {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
            className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
          >
            <option value="ALL">Tất cả trạng thái ({symbols.length})</option>
            <option value="active">Đang bật</option>
            <option value="inactive">Đã tắt</option>
          </select>
        </div>
      </div>

      {/* Table */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl overflow-hidden shadow-2xs">
        <div className="overflow-x-auto custom-scrollbar">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#EEF4FB] dark:bg-slate-900 text-[#155A9C] dark:text-sky-300 border-b border-[#DFE7F0] dark:border-slate-700">
                <th className="py-2.5 px-3 font-bold w-12">STT</th>
                <th className="py-2.5 px-3 font-bold">Ký hiệu</th>
                <th className="py-2.5 px-3 font-bold">Diễn giải</th>
                <th className="py-2.5 px-3 font-bold">Nhóm</th>
                <th className="py-2.5 px-3 font-bold">Trọng số tính công / phép</th>
                <th className="py-2.5 px-3 font-bold text-center">Trạng thái</th>
                {permissions.canManageAttendanceSymbols && (
                  <th className="py-2.5 px-3 font-bold text-center">Sửa</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-700/70">
              {filteredSymbols.map((rule, idx) => {
                const weights = formatWeightSummary(rule);
                return (
                  <tr
                    key={rule.id}
                    className={`hover:bg-slate-50/90 dark:hover:bg-slate-800/40 ${
                      !rule.isActive ? 'opacity-60' : ''
                    }`}
                  >
                    <td className="py-2 px-3 font-mono text-[#718096]">{idx + 1}</td>
                    <td className="py-2 px-3">
                      <span
                        className={`inline-block min-w-[38px] px-2 py-0.5 rounded border text-xs font-bold leading-tight text-center whitespace-pre-line ${getSymbolBadgeStyle(
                          rule.colorToken
                        )}`}
                      >
                        {formatAttendanceSymbolTwoLine(rule.code)}
                      </span>
                    </td>
                    <td className="py-2 px-3 font-medium text-[#263445] dark:text-slate-100">
                      <div>{rule.description}</div>
                      {rule.aliases && rule.aliases.length > 0 && (
                        <div className="text-[10px] text-[#718096] mt-0.5">
                          Aliases: {rule.aliases.join(' | ')}
                        </div>
                      )}
                    </td>
                    <td className="py-2 px-3 text-[11px] text-[#718096] dark:text-slate-400">
                      {CATEGORY_LABELS[rule.category] || rule.category}
                    </td>
                    <td className="py-2 px-3">
                      <div className="flex flex-wrap gap-1">
                        {weights.length > 0 ? (
                          weights.map((w) => (
                            <span
                              key={w}
                              className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-[10px] font-medium tabular-nums"
                            >
                              {w}
                            </span>
                          ))
                        ) : (
                          <span className="text-[11px] text-[#718096]">Không cộng công/phép</span>
                        )}
                      </div>
                    </td>
                    <td className="py-2 px-3 text-center">
                      <button
                        type="button"
                        disabled={!permissions.canManageAttendanceSymbols}
                        onClick={() => void handleToggleActive(rule)}
                        className="inline-flex items-center gap-1 text-xs font-semibold cursor-pointer disabled:cursor-default"
                      >
                        {rule.isActive ? (
                          <ToggleRight className="w-5 h-5 text-emerald-600" />
                        ) : (
                          <ToggleLeft className="w-5 h-5 text-slate-400" />
                        )}
                      </button>
                    </td>
                    {permissions.canManageAttendanceSymbols && (
                      <td className="py-2 px-3 text-center">
                        <button
                          type="button"
                          onClick={() => openModal(rule)}
                          className="p-1.5 rounded-lg text-[#1976D2] hover:bg-sky-50 dark:hover:bg-sky-950/40 cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add / Edit Symbol Modal */}
      {editingRule && (
        <div className="fixed inset-0 z-[90] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <form
            onSubmit={handleSave}
            className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-2xl max-w-2xl w-full max-h-[88vh] flex flex-col shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-700 flex items-center justify-between">
              <h4 className="text-sm font-bold text-[#263445] dark:text-white">
                {editingRule.id ? `Chỉnh sửa ký hiệu "${editingRule.code}"` : 'Thêm ký hiệu chấm công mới'}
              </h4>
              <button
                type="button"
                onClick={() => setEditingRule(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-semibold mb-1">Mã ký hiệu *</label>
                  <input
                    type="text"
                    required
                    value={editingRule.code || ''}
                    onChange={(e) => setEditingRule((p) => ({ ...p, code: e.target.value }))}
                    className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 font-bold"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-semibold mb-1">Diễn giải *</label>
                  <input
                    type="text"
                    required
                    value={editingRule.description || ''}
                    onChange={(e) => setEditingRule((p) => ({ ...p, description: e.target.value }))}
                    className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-semibold mb-1">Nhóm loại</label>
                  <select
                    value={editingRule.category || 'working'}
                    onChange={(e) =>
                      setEditingRule((p) => ({ ...p, category: e.target.value as AttendanceReportCategory }))
                    }
                    className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold mb-1">Loại ngày</label>
                  <select
                    value={editingRule.dayValueType || 'full'}
                    onChange={(e) =>
                      setEditingRule((p) => ({ ...p, dayValueType: e.target.value as 'full' | 'half' | 'custom' }))
                    }
                    className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    <option value="full">Cả ngày (1.0)</option>
                    <option value="half">Nửa ngày (0.5)</option>
                    <option value="custom">Tổ hợp / Tùy biến</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold mb-1">Màu hiển thị</label>
                  <select
                    value={editingRule.colorToken || 'sky'}
                    onChange={(e) =>
                      setEditingRule((p) => ({ ...p, colorToken: e.target.value as AttendanceColorToken }))
                    }
                    className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    {COLOR_OPTIONS.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block font-semibold mb-1">Biến thể / Aliases (phân cách bởi dấu phẩy)</label>
                <input
                  type="text"
                  value={aliasesText}
                  onChange={(e) => setAliasesText(e.target.value)}
                  placeholder="Ví dụ: X/2 + P/2, X/2 +1/2P"
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>

              <div className="pt-1 border-t border-[#DFE7F0] dark:border-slate-700">
                <p className="font-bold mb-2 text-[#155A9C] dark:text-sky-300">
                  Trọng số quy đổi vào các cột tổng hợp (0 / 0.5 / 1):
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  {[
                    ['workDaysWeight', 'SC đi làm'],
                    ['annualLeaveWeight', 'Phép năm'],
                    ['unpaidLeaveWeight', 'Không lương'],
                    ['compensatoryLeaveWeight', 'Nghỉ bù'],
                    ['holidayWeight', 'Lễ tết'],
                    ['businessTripWeight', 'Công tác'],
                    ['fieldScreeningWeight', 'Khám tuyến'],
                    ['prenatalWeight', 'Khám thai'],
                    ['childSickWeight', 'Con ốm'],
                    ['sickLeaveWeight', 'Nghỉ ốm'],
                    ['funeralWeddingWeight', 'Hiếu, hỉ'],
                    ['studyWeight', 'Học luôn'],
                    ['maternityWeight', 'Thai sản / VS'],
                    ['practiceWeight', 'Thực hành'],
                    ['otherWeight', 'Khác'],
                  ].map(([fieldKey, label]) => (
                    <div key={fieldKey}>
                      <label className="block text-[11px] text-[#718096] mb-0.5">{label}</label>
                      <input
                        type="number"
                        step="0.5"
                        min="0"
                        max="2"
                        value={Number((editingRule as any)[fieldKey] ?? 0)}
                        onChange={(e) =>
                          setEditingRule((p) => ({ ...p, [fieldKey]: Number(e.target.value) || 0 }))
                        }
                        className="w-full h-8 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 tabular-nums"
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="px-5 py-3 border-t border-[#DFE7F0] dark:border-slate-700 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingRule(null)}
                className="px-3.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold disabled:opacity-60 cursor-pointer"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Lưu ký hiệu</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
