import React, { useMemo, useRef, useState } from 'react';
import {
  CalendarOff,
  CloudRain,
  Edit3,
  Info,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Wrench,
  X,
  ZapOff,
} from 'lucide-react';
import type {
  AttendanceHolidayReasonType,
  AttendancePublicHoliday,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
} from '../../types/attendance';
import type { ResolvedPermissions } from '../../utils/rbac';
import {
  formatHolidayDateRangeLabel,
  getHolidayDayCount,
  isHolidayMatchingYear,
} from '../../utils/attendanceEngine';

interface HospitalHolidaysTabProps {
  year: number;
  onChangeYear: (year: number) => void;
  settings: AttendanceSettingsConfig;
  symbols: AttendanceSymbolRule[];
  permissions: ResolvedPermissions;
  isSystemAdmin: boolean;
  onSaveHolidays: (holidays: AttendancePublicHoliday[]) => Promise<void>;
  onShowToast: (
    title: string,
    message: string,
    type?: 'success' | 'error' | 'warning' | 'info'
  ) => void;
}

const REASON_OPTIONS: Array<{
  value: AttendanceHolidayReasonType;
  label: string;
  shortLabel: string;
  placeholder: string;
  defaultSymbol: string;
  badgeClass: string;
  icon: React.FC<{ className?: string }>;
}> = [
  {
    value: 'public_holiday',
    label: 'Nghỉ lễ, Tết',
    shortLabel: 'Lễ / Tết',
    placeholder: 'Ví dụ: Nghỉ Tết Dương lịch, Giỗ Tổ Hùng Vương...',
    defaultSymbol: 'LT',
    badgeClass:
      'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800',
    icon: Sparkles,
  },
  {
    value: 'power_outage',
    label: 'Mất điện / sự cố điện nước',
    shortLabel: 'Mất điện',
    placeholder: 'Ví dụ: Mất điện toàn viện khu A từ 07:00 – 17:00...',
    defaultSymbol: '0',
    badgeClass:
      'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
    icon: ZapOff,
  },
  {
    value: 'maintenance',
    label: 'Bảo trì / kiểm định / khử khuẩn',
    shortLabel: 'Bảo trì',
    placeholder: 'Ví dụ: Tạm nghỉ khử khuẩn, bảo trì hệ thống điện...',
    defaultSymbol: '0',
    badgeClass:
      'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800',
    icon: Wrench,
  },
  {
    value: 'weather',
    label: 'Thời tiết / thiên tai',
    shortLabel: 'Thời tiết',
    placeholder: 'Ví dụ: Tạm nghỉ do bão số 3 / ngập lụt...',
    defaultSymbol: '0',
    badgeClass:
      'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-800',
    icon: CloudRain,
  },
  {
    value: 'other',
    label: 'Nguyên nhân khác',
    shortLabel: 'Khác',
    placeholder: 'Ví dụ: Nghỉ bù lịch, tạm dừng hoạt động theo thông báo...',
    defaultSymbol: '',
    badgeClass:
      'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
    icon: Info,
  },
];

function getReasonMeta(reason?: AttendanceHolidayReasonType) {
  return REASON_OPTIONS.find((o) => o.value === reason) || REASON_OPTIONS[0];
}

function getSortKey(h: AttendancePublicHoliday, fallbackYear: number): string {
  if (h.isRecurring) {
    const mmdd = h.date.length === 10 ? h.date.slice(5) : h.date;
    return `${fallbackYear}-${mmdd}`;
  }
  return h.date;
}

export const HospitalHolidaysTab: React.FC<HospitalHolidaysTabProps> = ({
  year,
  onChangeYear,
  settings,
  symbols,
  permissions,
  isSystemAdmin,
  onSaveHolidays,
  onShowToast,
}) => {
  const canEdit = Boolean(
    permissions.canEditAttendance || permissions.canConfigureAttendanceRules || isSystemAdmin
  );

  const [reasonFilter, setReasonFilter] = useState<'all' | AttendanceHolidayReasonType>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [yearScope, setYearScope] = useState<'selected' | 'all'>('selected');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [reasonType, setReasonType] = useState<AttendanceHolidayReasonType>('public_holiday');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [isRecurring, setIsRecurring] = useState(false);
  const [name, setName] = useState('');
  const [symbolCode, setSymbolCode] = useState('LT');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const activeSymbols = useMemo(
    () => symbols.filter((s) => s.isActive).sort((a, b) => a.sortOrder - b.sortOrder),
    [symbols]
  );

  const allHolidays = settings.publicHolidays || [];

  const yearScopedHolidays = useMemo(() => {
    const list =
      yearScope === 'all'
        ? allHolidays
        : allHolidays.filter((h) => isHolidayMatchingYear(h, year));
    return [...list].sort((a, b) => getSortKey(a, year).localeCompare(getSortKey(b, year)));
  }, [allHolidays, year, yearScope]);

  const counts = useMemo(() => {
    let publicHoliday = 0;
    let powerOutage = 0;
    let otherReasons = 0;
    let totalDays = 0;
    for (const h of yearScopedHolidays) {
      const rt = h.reasonType || 'public_holiday';
      if (rt === 'public_holiday') publicHoliday += 1;
      else if (rt === 'power_outage') powerOutage += 1;
      else otherReasons += 1;
      totalDays += getHolidayDayCount(h);
    }
    return {
      total: yearScopedHolidays.length,
      totalDays,
      publicHoliday,
      powerOutage,
      otherReasons,
    };
  }, [yearScopedHolidays]);

  const filteredHolidays = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return yearScopedHolidays.filter((h) => {
      const rt = h.reasonType || 'public_holiday';
      if (reasonFilter !== 'all' && rt !== reasonFilter) return false;
      if (!q) return true;
      return (
        h.name.toLowerCase().includes(q) ||
        (h.note || '').toLowerCase().includes(q) ||
        h.date.includes(q) ||
        (h.endDate || '').includes(q) ||
        (h.symbolCode || '').toLowerCase().includes(q)
      );
    });
  }, [yearScopedHolidays, reasonFilter, searchTerm]);

  const resetForm = () => {
    setEditingId(null);
    setReasonType('public_holiday');
    setStartDate('');
    setEndDate('');
    setIsRecurring(false);
    setName('');
    setSymbolCode('LT');
    setNote('');
  };

  const handleSelectReasonType = (next: AttendanceHolidayReasonType) => {
    setReasonType(next);
    if (!editingId) {
      const meta = getReasonMeta(next);
      setSymbolCode(meta.defaultSymbol);
      if (next !== 'public_holiday') {
        setIsRecurring(false);
      }
    }
  };

  const handleStartEdit = (h: AttendancePublicHoliday) => {
    setEditingId(h.id);
    setReasonType(h.reasonType || 'public_holiday');
    setIsRecurring(Boolean(h.isRecurring));
    if (h.isRecurring && h.date.length === 5) {
      setStartDate(`${year}-${h.date}`);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(h.date)) {
      setStartDate(h.date);
    } else {
      setStartDate('');
    }
    setEndDate(h.endDate && /^\d{4}-\d{2}-\d{2}$/.test(h.endDate) ? h.endDate : '');
    setName(h.name);
    setSymbolCode(h.symbolCode || '');
    setNote(h.note || '');
    setConfirmDeleteId(null);

    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      window.setTimeout(() => {
        nameInputRef.current?.focus({ preventScroll: true });
        nameInputRef.current?.select();
      }, 280);
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || saving) return;

    const cleanName = name.trim();
    if (!startDate) {
      onShowToast('Thiếu thông tin', 'Vui lòng chọn ngày bắt đầu nghỉ.', 'warning');
      return;
    }
    if (!cleanName) {
      onShowToast('Thiếu thông tin', 'Vui lòng nhập tên / lý do ngày nghỉ toàn viện.', 'warning');
      return;
    }
    const effectiveEndDate = !isRecurring && endDate ? endDate : '';
    if (effectiveEndDate && effectiveEndDate < startDate) {
      onShowToast('Ngày không hợp lệ', 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu.', 'warning');
      return;
    }

    const storedDate = isRecurring && startDate.length === 10 ? startDate.slice(5) : startDate;
    const entry: AttendancePublicHoliday = {
      id: editingId || `HOL-${Date.now()}`,
      date: storedDate,
      ...(effectiveEndDate && effectiveEndDate > storedDate ? { endDate: effectiveEndDate } : {}),
      name: cleanName,
      reasonType,
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(symbolCode.trim() ? { symbolCode: symbolCode.trim() } : {}),
      isRecurring,
    };

    const nextList = editingId
      ? allHolidays.map((item) => (item.id === editingId ? entry : item))
      : [...allHolidays, entry];

    setSaving(true);
    try {
      await onSaveHolidays(nextList);
      onShowToast(
        editingId ? 'Đã cập nhật ngày nghỉ toàn viện' : 'Đã thêm ngày nghỉ toàn viện',
        `"${cleanName}" (${formatHolidayDateRangeLabel(entry)}) đã được lưu và áp dụng lên bảng chấm công.`,
        'success'
      );
      resetForm();
    } catch (err: any) {
      onShowToast(
        'Không thể lưu ngày nghỉ toàn viện',
        err?.message || 'Lỗi máy chủ khi lưu dữ liệu.',
        'error'
      );
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (target: AttendancePublicHoliday) => {
    if (!canEdit || saving) return;
    setSaving(true);
    try {
      const nextList = allHolidays.filter((item) => item.id !== target.id);
      await onSaveHolidays(nextList);
      setConfirmDeleteId(null);
      if (editingId === target.id) resetForm();
      onShowToast(
        'Đã xóa ngày nghỉ toàn viện',
        `Đã gỡ "${target.name}" khỏi danh sách ngày nghỉ toàn viện.`,
        'success'
      );
    } catch (err: any) {
      onShowToast(
        'Không thể xóa ngày nghỉ',
        err?.message || 'Lỗi máy chủ khi xóa dữ liệu.',
        'error'
      );
    } finally {
      setSaving(false);
    }
  };

  const activeReasonMeta = getReasonMeta(reasonType);

  return (
    <div className="space-y-4">
      {/* Header & Summary */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-[#263445] dark:text-white">
              <CalendarOff className="w-4 h-4 text-[#1976D2]" />
              <h3 className="text-sm font-bold">Ngày nghỉ toàn viện</h3>
            </div>
            <p className="text-xs text-[#718096] dark:text-slate-400 mt-1">
              Khai báo các ngày nghỉ áp dụng chung toàn viện (nghỉ lễ/Tết, mất điện, bảo trì, thời
              tiết hoặc nguyên nhân khác). Hệ thống tự đánh dấu trên bảng chấm công tháng và loại trừ
              khi tính phép năm nếu đang bật quy tắc.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={yearScope === 'all' ? 'all' : String(year)}
              onChange={(e) => {
                if (e.target.value === 'all') {
                  setYearScope('all');
                } else {
                  setYearScope('selected');
                  onChangeYear(Number(e.target.value));
                }
              }}
              className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-[#263445] dark:text-slate-100 cursor-pointer"
            >
              {[year - 1, year, year + 1].map((y) => (
                <option key={y} value={String(y)}>
                  Năm {y}
                </option>
              ))}
              <option value="all">Tất cả các năm</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
          <div className="rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB]/70 dark:bg-slate-800/60 px-3 py-2">
            <div className="text-[#718096] dark:text-slate-400 font-medium">Tổng đợt nghỉ</div>
            <div className="text-base font-bold text-[#263445] dark:text-white mt-0.5 tabular-nums">
              {counts.total} <span className="text-[11px] font-medium text-[#718096]">({counts.totalDays} ngày)</span>
            </div>
          </div>
          <div className="rounded-lg border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/60 dark:bg-rose-950/25 px-3 py-2">
            <div className="text-rose-700 dark:text-rose-300 font-medium">Nghỉ lễ / Tết</div>
            <div className="text-base font-bold text-rose-700 dark:text-rose-200 mt-0.5 tabular-nums">
              {counts.publicHoliday}
            </div>
          </div>
          <div className="rounded-lg border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/60 dark:bg-amber-950/25 px-3 py-2">
            <div className="text-amber-800 dark:text-amber-300 font-medium">Mất điện / sự cố</div>
            <div className="text-base font-bold text-amber-800 dark:text-amber-200 mt-0.5 tabular-nums">
              {counts.powerOutage}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/50 px-3 py-2">
            <div className="text-slate-600 dark:text-slate-300 font-medium">Bảo trì / Khác</div>
            <div className="text-base font-bold text-slate-800 dark:text-slate-100 mt-0.5 tabular-nums">
              {counts.otherReasons}
            </div>
          </div>
        </div>
      </div>

      {/* Add / Edit Form */}
      {canEdit ? (
        <form
          ref={formRef}
          onSubmit={(e) => void handleSubmit(e)}
          className={`scroll-mt-20 bg-white dark:bg-[#162033] border rounded-xl p-4 shadow-2xs space-y-3 text-xs transition-all ${
            editingId
              ? 'border-[#1976D2] ring-2 ring-[#1976D2]/20 shadow-sm'
              : 'border-[#DFE7F0] dark:border-slate-700/80'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="font-bold text-sm text-[#263445] dark:text-white flex items-center gap-1.5">
              {editingId ? <Edit3 className="w-4 h-4 text-[#1976D2]" /> : <Plus className="w-4 h-4 text-[#1976D2]" />}
              <span>{editingId ? 'Chỉnh sửa ngày nghỉ toàn viện' : 'Thêm ngày nghỉ toàn viện mới'}</span>
              {editingId && name && (
                <span className="ml-1 px-2 py-0.5 rounded-full bg-[#EAF4FF] dark:bg-sky-900/60 text-[#155A9C] dark:text-sky-200 text-[11px] font-semibold truncate max-w-[240px]">
                  {name}
                </span>
              )}
            </h4>
            {editingId && (
              <button
                type="button"
                onClick={resetForm}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-[#718096] hover:text-[#263445] dark:hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
                <span>Hủy sửa</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="block font-semibold text-[#263445] dark:text-slate-200 mb-1">
                Nguyên nhân nghỉ <span className="text-rose-500">*</span>
              </label>
              <select
                value={reasonType}
                onChange={(e) => handleSelectReasonType(e.target.value as AttendanceHolidayReasonType)}
                className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-[#263445] dark:text-slate-100"
              >
                {REASON_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-[#263445] dark:text-slate-200 mb-1">
                {isRecurring ? 'Ngày áp dụng hàng năm' : 'Từ ngày'} <span className="text-rose-500">*</span>
              </label>
              <input
                type="date"
                required
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-[#263445] dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block font-semibold text-[#263445] dark:text-slate-200 mb-1">
                Đến ngày (nếu nghỉ nhiều ngày)
              </label>
              <input
                type="date"
                disabled={isRecurring}
                min={startDate || undefined}
                value={isRecurring ? '' : endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-[#263445] dark:text-slate-100 disabled:opacity-50 disabled:cursor-not-allowed"
              />
            </div>

            <div>
              <label className="block font-semibold text-[#263445] dark:text-slate-200 mb-1">
                Ký hiệu chấm công gợi ý
              </label>
              <select
                value={symbolCode}
                onChange={(e) => setSymbolCode(e.target.value)}
                className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-[#263445] dark:text-slate-100"
              >
                <option value="">-- Không gán ký hiệu --</option>
                {activeSymbols.map((sym) => (
                  <option key={sym.id} value={sym.code}>
                    {sym.code} — {sym.description}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div>
              <label className="block font-semibold text-[#263445] dark:text-slate-200 mb-1">
                Tên / lý do ngày nghỉ <span className="text-rose-500">*</span>
              </label>
              <input
                ref={nameInputRef}
                type="text"
                required
                maxLength={140}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={activeReasonMeta.placeholder}
                className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-[#263445] dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block font-semibold text-[#263445] dark:text-slate-200 mb-1">
                Ghi chú chi tiết (thời gian, công văn thông báo...)
              </label>
              <input
                type="text"
                maxLength={400}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Ví dụ: Theo thông báo số 12/TB-BV hoặc lịch cắt điện EVN..."
                className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-[#263445] dark:text-slate-100"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 cursor-pointer text-[#263445] dark:text-slate-200 select-none">
              <input
                type="checkbox"
                checked={isRecurring}
                onChange={(e) => {
                  setIsRecurring(e.target.checked);
                  if (e.target.checked) setEndDate('');
                }}
              />
              <span>Lặp lại cố định hàng năm (chỉ áp dụng cho ngày lễ dương lịch cố định)</span>
            </label>

            <button
              type="submit"
              disabled={saving}
              className="h-9 px-4 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] disabled:opacity-60 text-white font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : editingId ? <Edit3 className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              <span>{editingId ? 'Lưu cập nhật' : 'Thêm ngày nghỉ'}</span>
            </button>
          </div>
        </form>
      ) : (
        <div className="rounded-xl border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800/50 px-4 py-2.5 text-xs text-[#718096] dark:text-slate-300">
          Bạn đang xem danh sách ngày nghỉ toàn viện ở chế độ chỉ đọc. Chỉ cán bộ chấm công hoặc quản lý được phân quyền mới có thể thêm/sửa/xóa.
        </div>
      )}

      {/* List & Filter */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl shadow-2xs overflow-hidden">
        <div className="p-3.5 border-b border-[#DFE7F0] dark:border-slate-700 flex flex-col md:flex-row md:items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <button
              type="button"
              onClick={() => setReasonFilter('all')}
              className={`px-2.5 py-1.5 rounded-lg font-semibold border transition-colors cursor-pointer ${
                reasonFilter === 'all'
                  ? 'bg-[#1976D2] text-white border-[#1976D2]'
                  : 'bg-[#F4F7FB] dark:bg-slate-800 text-[#263445] dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700 hover:bg-[#EAF4FF]'
              }`}
            >
              Tất cả ({counts.total})
            </button>
            {REASON_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setReasonFilter(opt.value)}
                className={`px-2.5 py-1.5 rounded-lg font-semibold border transition-colors cursor-pointer ${
                  reasonFilter === opt.value
                    ? 'bg-[#1976D2] text-white border-[#1976D2]'
                    : 'bg-[#F4F7FB] dark:bg-slate-800 text-[#263445] dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700 hover:bg-[#EAF4FF]'
                }`}
              >
                {opt.shortLabel}
              </button>
            ))}
          </div>

          <div className="relative w-full md:w-64">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[#718096]" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Tìm tên ngày nghỉ, ghi chú..."
              className="w-full h-9 pl-8 pr-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-slate-800 text-xs text-[#263445] dark:text-slate-100 outline-none focus:border-[#1976D2] focus:bg-white dark:focus:bg-slate-900"
            />
          </div>
        </div>

        {filteredHolidays.length === 0 ? (
          <div className="p-10 text-center text-xs text-[#718096] dark:text-slate-400">
            Chưa có ngày nghỉ toàn viện nào khớp bộ lọc hiện tại.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#F4F7FB] dark:bg-slate-800/80 text-[#718096] dark:text-slate-300 border-b border-[#DFE7F0] dark:border-slate-700">
                <tr>
                  <th className="py-2.5 px-2.5 sm:px-3 font-semibold whitespace-nowrap">Thời gian</th>
                  <th className="py-2.5 px-2 sm:px-3 font-semibold whitespace-nowrap">Nguyên nhân</th>
                  <th className="py-2.5 px-2.5 sm:px-3 font-semibold">Tên / Lý do &amp; Ghi chú</th>
                  <th className="py-2.5 px-2 font-semibold text-center whitespace-nowrap">Số ngày</th>
                  <th className="py-2.5 px-2 font-semibold text-center whitespace-nowrap">Ký hiệu</th>
                  <th className="py-2.5 px-2.5 font-semibold whitespace-nowrap hidden lg:table-cell">Cập nhật</th>
                  {canEdit && (
                    <th className="py-2.5 px-2.5 sm:px-3 font-semibold text-right whitespace-nowrap sticky right-0 bg-[#F4F7FB] dark:bg-slate-800/95">
                      Thao tác
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-700/70">
                {filteredHolidays.map((h) => {
                  const meta = getReasonMeta(h.reasonType);
                  const Icon = meta.icon;
                  const days = getHolidayDayCount(h);
                  const isConfirmingDelete = confirmDeleteId === h.id;
                  const isEditingRow = editingId === h.id;
                  return (
                    <tr
                      key={h.id}
                      className={`group transition-colors ${
                        isEditingRow
                          ? 'bg-[#EAF4FF]/80 dark:bg-sky-950/40 ring-1 ring-inset ring-[#1976D2]/40'
                          : 'hover:bg-[#F4F7FB]/60 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      <td className="py-2.5 px-2.5 sm:px-3 font-mono font-bold text-[#1976D2] dark:text-blue-300 whitespace-nowrap">
                        {formatHolidayDateRangeLabel(h)}
                      </td>
                      <td className="py-2.5 px-2 sm:px-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-semibold ${meta.badgeClass}`}
                        >
                          <Icon className="w-3 h-3 shrink-0" />
                          <span>{meta.shortLabel}</span>
                        </span>
                      </td>
                      <td className="py-2.5 px-2.5 sm:px-3 min-w-[140px]">
                        <div className="font-semibold text-[#263445] dark:text-slate-100">
                          {h.name}
                        </div>
                        {h.note && (
                          <div className="text-[11px] text-[#718096] dark:text-slate-400 mt-0.5">
                            {h.note}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-center font-semibold tabular-nums text-[#263445] dark:text-slate-200">
                        {h.isRecurring ? '1' : days}
                      </td>
                      <td className="py-2.5 px-2 text-center">
                        {h.symbolCode ? (
                          <span className="inline-block px-2 py-0.5 rounded bg-[#EAF4FF] dark:bg-blue-950/60 border border-[#1976D2]/25 text-[#155A9C] dark:text-blue-300 font-mono font-bold">
                            {h.symbolCode}
                          </span>
                        ) : (
                          <span className="text-[#718096]">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-2.5 text-[11px] text-[#718096] dark:text-slate-400 whitespace-nowrap hidden lg:table-cell">
                        {h.updatedByName || 'Mặc định'}
                      </td>
                      {canEdit && (
                        <td
                          className={`py-2.5 px-2.5 sm:px-3 text-right whitespace-nowrap sticky right-0 transition-colors ${
                            isEditingRow
                              ? 'bg-[#EAF4FF] dark:bg-sky-950/60'
                              : 'bg-white dark:bg-[#162033] group-hover:bg-[#F4F7FB] dark:group-hover:bg-slate-800/80'
                          }`}
                        >
                          {isConfirmingDelete ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => void handleDelete(h)}
                                className="px-2 py-1 rounded-md bg-rose-600 hover:bg-rose-700 text-white font-semibold cursor-pointer"
                              >
                                Xóa
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="px-2 py-1 rounded-md border border-[#DFE7F0] dark:border-slate-700 text-[#263445] dark:text-slate-300 cursor-pointer"
                              >
                                Hủy
                              </button>
                            </div>
                          ) : (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => handleStartEdit(h)}
                                title="Chỉnh sửa ngày nghỉ"
                                aria-label={`Chỉnh sửa ngày nghỉ ${h.name}`}
                                className={`p-1.5 rounded-lg cursor-pointer transition-colors ${
                                  isEditingRow
                                    ? 'bg-[#1976D2] text-white'
                                    : 'text-[#1976D2] hover:bg-[#EAF4FF] dark:hover:bg-blue-950/40'
                                }`}
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(h.id)}
                                title="Xóa ngày nghỉ"
                                aria-label={`Xóa ngày nghỉ ${h.name}`}
                                className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
