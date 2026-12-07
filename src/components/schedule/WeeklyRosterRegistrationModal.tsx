import React, { useEffect, useMemo, useState } from 'react';
import {
  CalendarCheck,
  CheckCircle2,
  Loader2,
  RotateCcw,
  Send,
  Sparkles,
  UserCheck,
  X,
} from 'lucide-react';
import type {
  WeeklyRosterEmployeeRow,
  WeeklyRosterSubmitPayload,
  WeeklyRosterWeekSlice,
} from '../../types/weeklyRoster';
import {
  getRosterBadgeDisplay,
  normalizeRosterNameKey,
  normalizeRosterShiftCode,
  WEEKLY_ROSTER_SYMBOLS,
} from '../../utils/weeklyRosterEngine';

interface WeeklyRosterRegistrationModalProps {
  isOpen: boolean;
  sheetName: string;
  employees: WeeklyRosterEmployeeRow[];
  departments: string[];
  weeks: WeeklyRosterWeekSlice[];
  initialWeekNumber: number;
  initialDepartment?: string;
  initialEmployeeName?: string;
  hasAppsScriptUrl: boolean;
  onClose: () => void;
  onSubmit: (payload: WeeklyRosterSubmitPayload) => Promise<void>;
}

export const WeeklyRosterRegistrationModal: React.FC<WeeklyRosterRegistrationModalProps> = ({
  isOpen,
  sheetName,
  employees,
  departments,
  weeks,
  initialWeekNumber,
  initialDepartment,
  initialEmployeeName,
  hasAppsScriptUrl,
  onClose,
  onSubmit,
}) => {
  const [selectedDepartment, setSelectedDepartment] = useState<string>('ALL');
  const [selectedEmployeeName, setSelectedEmployeeName] = useState<string>('');
  const [selectedWeekNum, setSelectedWeekNum] = useState<number>(initialWeekNumber);
  const [dayCodes, setDayCodes] = useState<Record<string, string>>({});
  const [note, setNote] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);

  const employeesInDept = useMemo(() => {
    if (!selectedDepartment || selectedDepartment === 'ALL') {
      return employees;
    }
    return employees.filter((e) => e.department === selectedDepartment);
  }, [employees, selectedDepartment]);

  const activeEmployee = useMemo(() => {
    if (!selectedEmployeeName) return null;
    const norm = normalizeRosterNameKey(selectedEmployeeName);
    return employees.find((e) => normalizeRosterNameKey(e.fullName) === norm) || null;
  }, [employees, selectedEmployeeName]);

  const activeWeek = useMemo(() => {
    return weeks.find((w) => w.weekNumber === selectedWeekNum) || weeks[0] || null;
  }, [weeks, selectedWeekNum]);

  // Initialize selection when modal opens
  useEffect(() => {
    if (!isOpen) return;
    setFormError(null);
    setSelectedWeekNum(initialWeekNumber || 1);

    let initEmp: WeeklyRosterEmployeeRow | undefined;
    if (initialEmployeeName) {
      const targetNorm = normalizeRosterNameKey(initialEmployeeName);
      initEmp = employees.find((e) => normalizeRosterNameKey(e.fullName) === targetNorm);
    }
    if (initEmp) {
      setSelectedDepartment(initEmp.department);
      setSelectedEmployeeName(initEmp.fullName);
    } else {
      const deptInit =
        initialDepartment && initialDepartment !== 'ALL'
          ? initialDepartment
          : departments[0] || 'ALL';
      setSelectedDepartment(deptInit);
      const firstInDept =
        deptInit === 'ALL'
          ? employees[0]
          : employees.find((e) => e.department === deptInit) || employees[0];
      setSelectedEmployeeName(firstInDept?.fullName || '');
    }
  }, [isOpen, initialWeekNumber, initialDepartment, initialEmployeeName, employees, departments]);

  // Keep employee list synchronized when user switches Department manually
  const handleDepartmentChange = (nextDept: string) => {
    setSelectedDepartment(nextDept);
    const list =
      nextDept === 'ALL' ? employees : employees.filter((e) => e.department === nextDept);
    if (!list.some((e) => e.fullName === selectedEmployeeName)) {
      setSelectedEmployeeName(list[0]?.fullName || '');
    }
  };

  // Hydrate 7-day codes + note when employee or week changes
  useEffect(() => {
    if (!isOpen || !activeWeek) return;
    const nextMap: Record<string, string> = {};
    for (const slot of activeWeek.slots) {
      if (!slot.dayInfo) continue;
      const existingCode = activeEmployee?.days[slot.dayInfo.day] || '';
      nextMap[slot.dayInfo.day] = normalizeRosterShiftCode(existingCode);
    }
    setDayCodes(nextMap);
    setNote(activeEmployee?.note || '');
  }, [isOpen, activeEmployee, activeWeek]);

  if (!isOpen) return null;

  const handleQuickFillAllX = () => {
    if (!activeWeek) return;
    const filled: Record<string, string> = { ...dayCodes };
    for (const slot of activeWeek.slots) {
      if (slot.dayInfo) {
        filled[slot.dayInfo.day] = 'X';
      }
    }
    setDayCodes(filled);
  };

  const handleQuickFillRemainingX = () => {
    if (!activeWeek) return;
    const filled: Record<string, string> = { ...dayCodes };
    for (const slot of activeWeek.slots) {
      if (slot.dayInfo && !normalizeRosterShiftCode(filled[slot.dayInfo.day] || '')) {
        filled[slot.dayInfo.day] = 'X';
      }
    }
    setDayCodes(filled);
  };

  const handleClearWeekCodes = () => {
    if (!activeWeek) return;
    const cleared: Record<string, string> = { ...dayCodes };
    for (const slot of activeWeek.slots) {
      if (slot.dayInfo) {
        cleared[slot.dayInfo.day] = '';
      }
    }
    setDayCodes(cleared);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!selectedEmployeeName.trim()) {
      setFormError('Vui lòng chọn Họ và tên nhân viên.');
      return;
    }
    if (!activeWeek) {
      setFormError('Vui lòng chọn Tuần đăng ký hợp lệ.');
      return;
    }

    const updates = activeWeek.inMonthDays.map((dayCol) => ({
      day: dayCol.day,
      code: normalizeRosterShiftCode(dayCodes[dayCol.day] || ''),
    }));

    setIsSubmitting(true);
    try {
      await onSubmit({
        sheetName,
        employeeName: selectedEmployeeName,
        updates,
        note: note.trim(),
      });
      onClose();
    } catch (err) {
      setFormError((err as Error)?.message || 'Không thể gửi đăng ký lịch tuần.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[85] flex items-end sm:items-center justify-center bg-slate-950/60 backdrop-blur-xs p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="weekly-roster-reg-title"
    >
      <div className="w-full sm:max-w-2xl max-h-[94dvh] flex flex-col bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-t-2xl sm:rounded-xl shadow-2xl overflow-hidden animate-in fade-in slide-in-from-bottom-4 sm:zoom-in-95 duration-150">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 bg-[#0F355B] dark:bg-[#0D1628] text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-[#1976D2] flex items-center justify-center shrink-0">
              <CalendarCheck className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 id="weekly-roster-reg-title" className="text-sm sm:text-base font-bold truncate">
                Đăng Ký Lịch Làm Việc Tuần
              </h2>
              <p className="text-[11px] text-sky-200 truncate">
                Bảng dữ liệu: {sheetName} · {hasAppsScriptUrl ? 'Đồng bộ trực tiếp Google Sheet' : 'Lưu tạm trên hệ thống & chờ đồng bộ'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-10 h-10 flex items-center justify-center rounded-lg text-sky-100 hover:text-white hover:bg-white/15 cursor-pointer shrink-0"
            aria-label="Đóng cửa sổ đăng ký"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto custom-scrollbar p-4 sm:p-5 space-y-4">
          {formError && (
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-200 text-xs font-medium">
              {formError}
            </div>
          )}

          {/* Step 1 & 2: Department + Employee + Week */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-[#263445] dark:text-slate-200 mb-1.5">
                1. Khoa / Phòng
              </label>
              <select
                value={selectedDepartment}
                onChange={(e) => handleDepartmentChange(e.target.value)}
                className="w-full min-h-[44px] px-3 py-2 text-sm his-input cursor-pointer"
              >
                <option value="ALL">Tất cả Khoa / Phòng ({employees.length})</option>
                {departments.map((dept) => (
                  <option key={dept} value={dept}>
                    {dept}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-[#263445] dark:text-slate-200 mb-1.5">
                2. Họ và Tên nhân viên
              </label>
              <select
                value={selectedEmployeeName}
                onChange={(e) => setSelectedEmployeeName(e.target.value)}
                className="w-full min-h-[44px] px-3 py-2 text-sm his-input cursor-pointer font-semibold"
              >
                {employeesInDept.length === 0 ? (
                  <option value="">-- Không có nhân sự --</option>
                ) : (
                  employeesInDept.map((emp) => (
                    <option key={`${emp.rowNumber}-${emp.fullName}`} value={emp.fullName}>
                      {emp.fullName} {emp.specialty ? `(${emp.specialty})` : ''}
                    </option>
                  ))
                )}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            <div>
              <label className="block text-xs font-semibold text-[#263445] dark:text-slate-200 mb-1.5">
                3. Chọn Tuần đăng ký
              </label>
              <select
                value={selectedWeekNum}
                onChange={(e) => setSelectedWeekNum(Number(e.target.value))}
                className="w-full min-h-[44px] px-3 py-2 text-sm his-input cursor-pointer tabular-nums"
              >
                {weeks.map((w) => (
                  <option key={w.weekNumber} value={w.weekNumber}>
                    {w.label}: {w.rangeLabel}
                  </option>
                ))}
              </select>
            </div>

            {activeEmployee && (
              <div className="flex items-center gap-2 px-3 py-2.5 min-h-[44px] rounded-lg bg-[#F4F7FB] dark:bg-slate-800/70 border border-[#DFE7F0] dark:border-slate-700 text-xs text-[#475569] dark:text-slate-300">
                <UserCheck className="w-4 h-4 text-[#1976D2] dark:text-sky-400 shrink-0" />
                <span className="truncate">
                  <strong className="text-[#263445] dark:text-white">{activeEmployee.department}</strong>
                  {activeEmployee.specialty ? ` · ${activeEmployee.specialty}` : ''} · Công tháng:{' '}
                  <strong className="tabular-nums">{activeEmployee.totalWorkDays}</strong>
                </span>
              </div>
            )}
          </div>

          {/* Quick Fill Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-xs font-semibold text-[#263445] dark:text-slate-200">
              4. Lịch chi tiết 7 ngày trong tuần (Thứ 2 – Chủ Nhật)
            </span>
            <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
              <button
                type="button"
                onClick={handleQuickFillRemainingX}
                className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-lg bg-[#EAF4FF] hover:bg-sky-100 text-[#155A9C] border border-[#BFDBFE] dark:bg-sky-950/50 dark:hover:bg-sky-900/60 dark:text-sky-200 dark:border-sky-800 text-xs font-semibold cursor-pointer whitespace-nowrap transition-colors"
                title="Chỉ điền X vào những ngày chưa đăng ký, giữ nguyên các ngày đã có ký hiệu"
              >
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                <span>Điền X ngày còn trống</span>
              </button>
              <button
                type="button"
                onClick={handleQuickFillAllX}
                className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer whitespace-nowrap shadow-2xs transition-colors"
              >
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                <span>Điền cả tuần (X)</span>
              </button>
              <button
                type="button"
                onClick={handleClearWeekCodes}
                className="inline-flex items-center justify-center gap-1 min-h-[44px] sm:min-h-[36px] px-2.5 py-1.5 rounded-lg his-btn-secondary text-xs cursor-pointer whitespace-nowrap"
                title="Đặt trống toàn bộ tuần này"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Xóa tuần</span>
              </button>
            </div>
          </div>

          {/* 7-day Mobile-First Cards / Grid */}
          <div className="space-y-2">
            {activeWeek?.slots.map((slot) => {
              const dayInfo = slot.dayInfo;
              if (!dayInfo) {
                return (
                  <div
                    key={slot.weekdayIndex}
                    className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg bg-slate-50 dark:bg-slate-900/40 border border-dashed border-slate-200 dark:border-slate-800 text-xs text-slate-400"
                  >
                    <span className="font-medium">{slot.weekdayLabel}</span>
                    <span>Ngày ngoài phạm vi {sheetName}</span>
                  </div>
                );
              }

              const currentCode = dayCodes[dayInfo.day] || '';
              const badge = getRosterBadgeDisplay(currentCode);

              return (
                <div
                  key={dayInfo.day}
                  className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-3 p-3 rounded-xl border transition-colors ${
                    dayInfo.isWeekend
                      ? 'bg-amber-50/55 dark:bg-amber-950/15 border-amber-200/80 dark:border-amber-900/40'
                      : 'bg-white dark:bg-[#1E293B]/60 border-[#DFE7F0] dark:border-slate-700/80'
                  }`}
                >
                  <div className="flex items-center justify-between sm:justify-start gap-2.5 sm:w-44 shrink-0">
                    <div>
                      <div className="text-xs font-bold text-[#263445] dark:text-slate-100">
                        {slot.weekdayLabel}
                      </div>
                      <div className="text-[11px] text-[#718096] dark:text-slate-400 tabular-nums">
                        Ngày {dayInfo.dateDisplay}
                      </div>
                    </div>
                    <span
                      className={`inline-flex items-center justify-center min-w-[44px] h-7 px-2 rounded-md border text-xs font-bold tabular-nums ${badge.className}`}
                    >
                      {badge.code || '—'}
                    </span>
                  </div>

                  <div className="flex-1">
                    <select
                      aria-label={`Ký hiệu làm việc ${slot.weekdayLabel} ngày ${dayInfo.dateDisplay}`}
                      value={currentCode}
                      onChange={(e) =>
                        setDayCodes((prev) => ({
                          ...prev,
                          [dayInfo.day]: e.target.value,
                        }))
                      }
                      className="w-full min-h-[44px] px-3 py-2 text-sm his-input cursor-pointer"
                    >
                      <option value="">-- Chưa đăng ký (Để trống) --</option>
                      {WEEKLY_ROSTER_SYMBOLS.map((sym) => (
                        <option key={sym.code} value={sym.code}>
                          {sym.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Note Input */}
          <div>
            <label
              htmlFor="weekly-roster-note-input"
              className="block text-xs font-semibold text-[#263445] dark:text-slate-200 mb-1.5"
            >
              5. Ghi chú (Lý do nghỉ, đổi ca, đi học, khám tuyến...)
            </label>
            <textarea
              id="weekly-roster-note-input"
              rows={2}
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Ví dụ: Nghỉ bù trực đêm T6, đi học tập huấn..."
              className="w-full px-3 py-2 text-sm his-input resize-none"
            />
          </div>
        </form>

        {/* Footer */}
        <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2.5 px-4 sm:px-5 py-3.5 border-t border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-[#0D1628] shrink-0 pb-safe">
          <div className="flex items-center gap-1.5 text-[11px] text-[#718096] dark:text-slate-400">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            <span>
              {hasAppsScriptUrl
                ? 'Sẽ ghi trực tiếp lên Google Sheet & lưu bản sao máy chủ'
                : 'Chưa gắn Apps Script URL: lưu tạm & cập nhật ngay trên bảng'}
            </span>
          </div>
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="flex-1 sm:flex-initial min-h-[44px] px-4 py-2 text-xs his-btn-secondary cursor-pointer whitespace-nowrap"
            >
              Hủy
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={isSubmitting || !selectedEmployeeName}
              className="flex-[2] sm:flex-initial inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2 text-xs his-btn-primary cursor-pointer whitespace-nowrap disabled:opacity-60"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Đang gửi...</span>
                </>
              ) : (
                <>
                  <Send className="w-4 h-4" />
                  <span>Gửi Đăng Ký &amp; Đồng Bộ</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
