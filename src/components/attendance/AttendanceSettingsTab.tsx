import React, { useEffect, useState } from 'react';
import {
  Building2,
  CalendarDays,
  FileSpreadsheet,
  History,
  Loader2,
  Plus,
  Save,
  Shield,
  Sliders,
  Trash2,
} from 'lucide-react';
import type { StaffProfile, UserPermissionOverrides } from '../../types/hospital';
import type {
  AttendanceAuditLogItem,
  AttendanceImportHistoryItem,
  AttendancePeriodMeta,
  AttendanceSettingsConfig,
} from '../../types/attendance';
import { ATTENDANCE_PERMISSION_FIELD_LABELS, type ResolvedPermissions } from '../../utils/rbac';
import { attendanceService } from '../../services/attendanceService';

interface AttendanceSettingsTabProps {
  year: number;
  month: number;
  settings: AttendanceSettingsConfig;
  periodMeta: AttendancePeriodMeta;
  staffList: StaffProfile[];
  permissions: ResolvedPermissions;
  isSystemAdmin: boolean;
  onUpdateSettings: (patch: Partial<AttendanceSettingsConfig>) => Promise<void>;
  onUpdatePeriodMeta: (patch: {
    hospitalName?: string;
    departmentTitle?: string;
    signers?: Partial<AttendancePeriodMeta['signers']>;
  }) => Promise<void>;
  onShowToast: (title: string, message: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

type SettingsSubTab = 'unit' | 'holidays' | 'leave_policy' | 'rbac' | 'logs';

export const AttendanceSettingsTab: React.FC<AttendanceSettingsTabProps> = ({
  year,
  month,
  settings,
  periodMeta,
  staffList,
  permissions,
  isSystemAdmin,
  onUpdateSettings,
  onUpdatePeriodMeta,
  onShowToast,
}) => {
  const [subTab, setSubTab] = useState<SettingsSubTab>('unit');
  const [form, setForm] = useState<AttendanceSettingsConfig>(settings);
  const [saving, setSaving] = useState(false);

  // Holiday adder
  const [newHolidayDate, setNewHolidayDate] = useState('');
  const [newHolidayName, setNewHolidayName] = useState('');
  const [newHolidayRecurring, setNewHolidayRecurring] = useState(false);

  // RBAC user selector
  const [selectedRbacUserId, setSelectedRbacUserId] = useState<string>(staffList[0]?.userId || '');

  // Logs
  const [auditLogs, setAuditLogs] = useState<AttendanceAuditLogItem[]>([]);
  const [importHistory, setImportHistory] = useState<AttendanceImportHistoryItem[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  useEffect(() => {
    if (subTab !== 'logs') return;
    setLoadingLogs(true);
    Promise.all([attendanceService.fetchAuditLogs(150), attendanceService.fetchImportHistory()])
      .then(([audits, imports]) => {
        setAuditLogs(audits);
        setImportHistory(imports);
      })
      .catch(() => {})
      .finally(() => setLoadingLogs(false));
  }, [subTab]);

  const canConfigure = isSystemAdmin || permissions.canConfigureAttendanceRules;

  const handleSaveSettings = async (applyToCurrentPeriod = false) => {
    if (!canConfigure) return;
    setSaving(true);
    try {
      await onUpdateSettings(form);
      if (applyToCurrentPeriod) {
        await onUpdatePeriodMeta({
          hospitalName: form.hospitalName,
          departmentTitle: form.departmentTitle,
          signers: form.defaultSigners,
        });
      }
      onShowToast(
        'Đã lưu cấu hình chấm công',
        applyToCurrentPeriod
          ? `Đã cập nhật cả bảng công T${month}/${year}.`
          : 'Các quy tắc mới đã được lưu bền vững.',
        'success'
      );
    } catch (err: any) {
      onShowToast('Không thể lưu cấu hình', err?.message || 'Lỗi máy chủ', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleAddHoliday = () => {
    if (!newHolidayDate || !newHolidayName.trim()) return;
    const formatted =
      newHolidayRecurring && newHolidayDate.length === 10
        ? newHolidayDate.slice(5)
        : newHolidayDate;
    setForm((prev) => ({
      ...prev,
      publicHolidays: [
        ...prev.publicHolidays,
        {
          id: `HOL-${Date.now()}`,
          date: formatted,
          name: newHolidayName.trim(),
          isRecurring: newHolidayRecurring,
        },
      ],
    }));
    setNewHolidayDate('');
    setNewHolidayName('');
  };

  const toggleUserOverride = (
    userId: string,
    key: keyof UserPermissionOverrides,
    currentVal: boolean | undefined
  ) => {
    const nextVal = currentVal === true ? false : currentVal === false ? undefined : true;
    setForm((prev) => {
      const nextOverrides = { ...(prev.userPermissionOverrides || {}) };
      const userMap = { ...(nextOverrides[userId] || {}) };
      if (nextVal === undefined) {
        delete userMap[key];
      } else {
        userMap[key] = nextVal;
      }
      if (Object.keys(userMap).length === 0) {
        delete nextOverrides[userId];
      } else {
        nextOverrides[userId] = userMap;
      }
      return {
        ...prev,
        userPermissionOverrides: nextOverrides,
      };
    });
  };

  const selectedRbacStaff = staffList.find((s) => s.userId === selectedRbacUserId) || staffList[0];
  const selectedUserOverrides = selectedRbacStaff
    ? form.userPermissionOverrides?.[selectedRbacStaff.userId] || {}
    : {};

  return (
    <div className="space-y-4">
      {/* Sub-navigation */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-2 shadow-2xs flex flex-wrap items-center gap-1.5">
        {[
          { id: 'unit', label: 'Đơn vị & Người ký', icon: Building2 },
          { id: 'holidays', label: 'Ngày nghỉ lễ', icon: CalendarDays },
          { id: 'leave_policy', label: 'Chính sách phép & Tính công', icon: Sliders },
          { id: 'rbac', label: 'Phân quyền Chấm công', icon: Shield },
          { id: 'logs', label: 'Nhật ký & Lịch sử nhập', icon: History },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id as SettingsSubTab)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                active
                  ? 'bg-[#1976D2] text-white'
                  : 'text-[#263445] dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}

        {canConfigure && subTab !== 'logs' && (
          <div className="ml-auto flex items-center gap-2">
            {subTab === 'unit' && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveSettings(true)}
                className="px-3 py-1.5 rounded-lg border border-[#1976D2] text-[#1976D2] dark:text-sky-300 text-xs font-semibold hover:bg-sky-50 dark:hover:bg-sky-950/30 cursor-pointer"
              >
                Lưu &amp; Áp dụng T{month}/{year}
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveSettings(false)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold disabled:opacity-60 cursor-pointer"
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              <span>Lưu cấu hình</span>
            </button>
          </div>
        )}
      </div>

      {/* SubTab 1: Unit & Signers */}
      {subTab === 'unit' && (
        <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-5 shadow-2xs space-y-4 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block font-semibold mb-1">Tên đơn vị / Bệnh viện (Tiêu đề in)</label>
              <input
                type="text"
                disabled={!canConfigure}
                value={form.hospitalName}
                onChange={(e) => setForm((p) => ({ ...p, hospitalName: e.target.value }))}
                className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            </div>
            <div>
              <label className="block font-semibold mb-1">Khoa / Bộ phận (Mặc định)</label>
              <input
                type="text"
                disabled={!canConfigure}
                value={form.departmentTitle}
                onChange={(e) => setForm((p) => ({ ...p, departmentTitle: e.target.value }))}
                className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            </div>
          </div>

          <div className="pt-3 border-t border-[#DFE7F0] dark:border-slate-700">
            <h4 className="font-bold text-sm mb-3 text-[#263445] dark:text-white">
              Chữ ký mặc định trên Bảng chấm công
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label className="block font-semibold mb-1">Người chấm công</label>
                <input
                  type="text"
                  disabled={!canConfigure}
                  value={form.defaultSigners.timekeeperName}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      defaultSigners: { ...p.defaultSigners, timekeeperName: e.target.value },
                    }))
                  }
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Trưởng khoa/phòng</label>
                <input
                  type="text"
                  disabled={!canConfigure}
                  value={form.defaultSigners.deptHeadName}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      defaultSigners: { ...p.defaultSigners, deptHeadName: e.target.value },
                    }))
                  }
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Bộ phận nhân sự</label>
                <input
                  type="text"
                  disabled={!canConfigure}
                  value={form.defaultSigners.hrName}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      defaultSigners: { ...p.defaultSigners, hrName: e.target.value },
                    }))
                  }
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Giám đốc</label>
                <input
                  type="text"
                  disabled={!canConfigure}
                  value={form.defaultSigners.directorName}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      defaultSigners: { ...p.defaultSigners, directorName: e.target.value },
                    }))
                  }
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
            </div>
            <p className="text-[11px] text-[#718096] mt-2">
              Kỳ hiện tại T{month}/{year} đang dùng người chấm công: <strong>{periodMeta.signers.timekeeperName}</strong> · Trưởng khoa: <strong>{periodMeta.signers.deptHeadName}</strong>.
            </p>
          </div>
        </div>
      )}

      {/* SubTab 2: Public Holidays */}
      {subTab === 'holidays' && (
        <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-5 shadow-2xs space-y-4 text-xs">
          {canConfigure && (
            <div className="flex flex-wrap items-end gap-2.5 pb-3 border-b border-[#DFE7F0] dark:border-slate-700">
              <div>
                <label className="block font-semibold mb-1">Ngày lễ</label>
                <input
                  type="date"
                  value={newHolidayDate}
                  onChange={(e) => setNewHolidayDate(e.target.value)}
                  className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div className="flex-1 min-w-[180px]">
                <label className="block font-semibold mb-1">Tên ngày lễ</label>
                <input
                  type="text"
                  value={newHolidayName}
                  onChange={(e) => setNewHolidayName(e.target.value)}
                  placeholder="Ví dụ: Giỗ Tổ Hùng Vương..."
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <label className="inline-flex items-center gap-1.5 h-9 px-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newHolidayRecurring}
                  onChange={(e) => setNewHolidayRecurring(e.target.checked)}
                />
                <span>Lặp lại hàng năm</span>
              </label>
              <button
                type="button"
                onClick={handleAddHoliday}
                className="h-9 px-3 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Thêm ngày lễ</span>
              </button>
            </div>
          )}

          <div className="divide-y divide-[#DFE7F0] dark:divide-slate-700/70">
            {form.publicHolidays.map((h) => (
              <div key={h.id} className="py-2 flex items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-bold text-[#1976D2]">{h.date}</span>
                  <span className="mx-2 font-semibold">{h.name}</span>
                  {h.isRecurring && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800">
                      Hàng năm
                    </span>
                  )}
                </div>
                {canConfigure && (
                  <button
                    type="button"
                    onClick={() =>
                      setForm((p) => ({
                        ...p,
                        publicHolidays: p.publicHolidays.filter((item) => item.id !== h.id),
                      }))
                    }
                    className="p-1.5 text-rose-500 hover:bg-rose-50 rounded cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SubTab 3: Leave Policy & Calculation Rules */}
      {subTab === 'leave_policy' && (
        <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-5 shadow-2xs space-y-5 text-xs">
          <div>
            <h4 className="font-bold text-sm mb-3 text-[#263445] dark:text-white">
              Chính sách Phép năm
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label className="block font-semibold mb-1">Số phép gốc tiêu chuẩn (ngày/năm)</label>
                <input
                  type="number"
                  disabled={!canConfigure}
                  value={form.leavePolicy.defaultAnnualEntitlement}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      leavePolicy: {
                        ...p.leavePolicy,
                        defaultAnnualEntitlement: Number(e.target.value) || 12,
                      },
                    }))
                  }
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Số năm công tác / +1 ngày thâm niên</label>
                <input
                  type="number"
                  min="1"
                  disabled={!canConfigure}
                  value={form.leavePolicy.seniorityYearsPerExtraDay}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      leavePolicy: {
                        ...p.leavePolicy,
                        seniorityYearsPerExtraDay: Number(e.target.value) || 5,
                      },
                    }))
                  }
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Kết chuyển tối đa (ngày)</label>
                <input
                  type="number"
                  min="0"
                  disabled={!canConfigure}
                  value={form.leavePolicy.maxCarryOverDays}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      leavePolicy: {
                        ...p.leavePolicy,
                        maxCarryOverDays: Number(e.target.value) || 0,
                      },
                    }))
                  }
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold mb-1">Ngày hết hạn kết chuyển (MM-DD)</label>
                <input
                  type="text"
                  disabled={!canConfigure}
                  value={form.leavePolicy.carryOverExpirationMonthDay}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      leavePolicy: {
                        ...p.leavePolicy,
                        carryOverExpirationMonthDay: e.target.value,
                      },
                    }))
                  }
                  placeholder="03-31"
                  className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 font-mono"
                />
              </div>
            </div>

            <div className="mt-3 p-3 rounded-lg bg-[#F4F7FB] dark:bg-slate-900/60 border border-[#DFE7F0] dark:border-slate-700 text-[11px] text-[#263445] dark:text-slate-300">
              <strong>Công thức tính quỹ phép năm:</strong>{' '}
              Số phép gốc ({form.leavePolicy.defaultAnnualEntitlement || 12} ngày) + Cộng đặc điểm nghề nghiệp (thiết lập trên hồ sơ nhân sự / quỹ phép) + Thâm niên (cứ {form.leavePolicy.seniorityYearsPerExtraDay || 5} năm công tác tăng 1 phép).
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 mt-3">
              {[
                ['seniorityEnabled', 'Tính cộng phép thâm niên theo số năm công tác'],
                ['allowCarryOver', 'Cho phép kết chuyển phép dư từ năm trước'],
                ['allowHalfDayLeave', 'Cho phép đăng ký & chấm nghỉ nửa ngày (0.5)'],
                ['excludeWeekendsFromLeave', 'Loại trừ Thứ 7 / Chủ nhật khi đăng ký phép'],
                ['excludeHolidaysFromLeave', 'Loại trừ ngày lễ khi đăng ký phép'],
                ['syncApprovedLeaveToAttendance', 'Tự đồng bộ ký hiệu P/1/2P khi duyệt đơn'],
              ].map(([key, label]) => (
                <label
                  key={key}
                  className="flex items-center gap-2 p-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    disabled={!canConfigure}
                    checked={Boolean((form.leavePolicy as any)[key])}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        leavePolicy: { ...p.leavePolicy, [key]: e.target.checked },
                      }))
                    }
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="pt-4 border-t border-[#DFE7F0] dark:border-slate-700">
            <h4 className="font-bold text-sm mb-3 text-[#263445] dark:text-white">
              Quy tắc Tính công &amp; Lưu tự động
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label className="flex items-center gap-2 p-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!canConfigure}
                  checked={form.calculationRules.autoUseRuleSnapshotForPastRecords}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      calculationRules: {
                        ...p.calculationRules,
                        autoUseRuleSnapshotForPastRecords: e.target.checked,
                      },
                    }))
                  }
                />
                <span>Dùng rule snapshot cho dữ liệu đã lưu (bảo vệ không hồi tố)</span>
              </label>

              <label className="flex items-center gap-2 p-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!canConfigure}
                  checked={form.calculationRules.autoSaveEnabled}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      calculationRules: {
                        ...p.calculationRules,
                        autoSaveEnabled: e.target.checked,
                      },
                    }))
                  }
                />
                <span>Bật lưu tự động theo lô khi sửa bảng công tháng</span>
              </label>
            </div>
          </div>
        </div>
      )}

      {/* SubTab 4: Attendance RBAC Overrides */}
      {subTab === 'rbac' && (
        <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-5 shadow-2xs space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h4 className="font-bold text-sm text-[#263445] dark:text-white">
                Phân quyền chi tiết Chấm công &amp; Phép năm theo nhân sự
              </h4>
              <p className="text-[11px] text-[#718096] dark:text-slate-400">
                Ghi đè quyền riêng cho từng cán bộ (ví dụ: giao KTV làm người chấm công khoa được quyền sửa bảng công và paste Excel).
              </p>
            </div>
            <select
              value={selectedRbacStaff?.userId || ''}
              onChange={(e) => setSelectedRbacUserId(e.target.value)}
              className="h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 font-semibold min-w-[240px]"
            >
              {staffList.map((s) => (
                <option key={s.userId} value={s.userId}>
                  {s.fullName} — {s.room || s.departmentSection}
                </option>
              ))}
            </select>
          </div>

          {selectedRbacStaff && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {ATTENDANCE_PERMISSION_FIELD_LABELS.map((field) => {
                const overrideVal = selectedUserOverrides[field.key];
                return (
                  <div
                    key={String(field.key)}
                    className="flex items-center justify-between gap-3 p-3 rounded-xl border border-[#DFE7F0] dark:border-slate-700"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-[#263445] dark:text-slate-100">
                        {field.label}
                      </div>
                      <div className="text-[11px] text-[#718096] dark:text-slate-400">
                        {field.description}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!canConfigure}
                      onClick={() =>
                        toggleUserOverride(selectedRbacStaff.userId, field.key, overrideVal)
                      }
                      className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold shrink-0 cursor-pointer disabled:opacity-60 ${
                        overrideVal === true
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-700'
                          : overrideVal === false
                            ? 'bg-rose-50 text-rose-700 border-rose-300 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-700'
                            : 'bg-slate-100 text-slate-600 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                      }`}
                    >
                      {overrideVal === true
                        ? 'Cho phép'
                        : overrideVal === false
                          ? 'Chặn'
                          : 'Theo cấp bậc'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* SubTab 5: Audit Logs & Import History */}
      {subTab === 'logs' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs space-y-3">
            <h4 className="font-bold text-sm text-[#263445] dark:text-white flex items-center gap-1.5">
              <History className="w-4 h-4 text-[#1976D2]" />
              <span>Nhật ký kiểm toán chấm công ({auditLogs.length})</span>
            </h4>
            {loadingLogs ? (
              <div className="py-8 text-center text-xs text-[#718096]">Đang tải nhật ký...</div>
            ) : (
              <div className="max-h-96 overflow-y-auto divide-y divide-[#DFE7F0] dark:divide-slate-700/70 text-xs">
                {auditLogs.map((log) => (
                  <div key={log.id} className="py-2 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-[#155A9C] dark:text-sky-300">
                        {log.actionType}
                      </span>
                      <span className="text-[10px] text-[#718096]">
                        {new Date(log.createdAt).toLocaleString('vi-VN')}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#263445] dark:text-slate-200">
                      <strong>{log.actorName}</strong>
                      {log.targetUserName ? ` → ${log.targetUserName}` : ''}
                      {log.targetDate ? ` (${log.targetDate})` : ''}
                      {log.previousValue || log.newValue
                        ? `: ${log.previousValue || '(trống)'} → ${log.newValue || '(trống)'}`
                        : ''}
                    </p>
                    {log.detail && (
                      <p className="text-[11px] text-[#718096] dark:text-slate-400">{log.detail}</p>
                    )}
                  </div>
                ))}
                {auditLogs.length === 0 && (
                  <div className="py-8 text-center text-xs text-[#718096]">Chưa có nhật ký nào.</div>
                )}
              </div>
            )}
          </div>

          <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs space-y-3">
            <h4 className="font-bold text-sm text-[#263445] dark:text-white flex items-center gap-1.5">
              <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
              <span>Lịch sử nhập dữ liệu Excel ({importHistory.length})</span>
            </h4>
            {loadingLogs ? (
              <div className="py-8 text-center text-xs text-[#718096]">Đang tải lịch sử...</div>
            ) : (
              <div className="max-h-96 overflow-y-auto divide-y divide-[#DFE7F0] dark:divide-slate-700/70 text-xs">
                {importHistory.map((item) => (
                  <div key={item.id} className="py-2 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold truncate">{item.fileName}</span>
                      <span className="text-[10px] text-[#718096] shrink-0">
                        {new Date(item.createdAt).toLocaleString('vi-VN')}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#718096] dark:text-slate-400">
                      {item.actorName} · Năm {item.year}
                      {item.month ? `/T${item.month}` : ''} · Đã ghi:{' '}
                      <strong className="text-emerald-600">{item.importedCellsOrRows}</strong> · Bỏ qua:{' '}
                      <strong>{item.skippedCount}</strong>
                    </p>
                  </div>
                ))}
                {importHistory.length === 0 && (
                  <div className="py-8 text-center text-xs text-[#718096]">
                    Chưa có lịch sử nhập Excel nào.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
