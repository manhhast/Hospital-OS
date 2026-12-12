import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Edit3,
  FileSpreadsheet,
  Info,
  Loader2,
  Search,
  Upload,
  X,
} from 'lucide-react';
import type { StaffProfile } from '../../types/hospital';
import type {
  AnnualLeaveBalanceRecord,
  AttendanceLeaveRequest,
  AttendanceRecordCell,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
  EmployeeAnnualLeaveSummary,
} from '../../types/attendance';
import type { ResolvedPermissions } from '../../utils/rbac';
import {
  buildSymbolLookupMap,
  calculateEmployeeAnnualLeaveSummary,
} from '../../utils/attendanceEngine';
import {
  downloadLeaveBalanceTemplate,
  exportAnnualLeaveSummaryToXlsx,
  parseAnnualLeaveBalancesExcelFile,
  type LeaveBalanceImportPreview,
} from '../../utils/attendanceExcel';

interface AnnualLeaveBalanceTabProps {
  year: number;
  onChangeYear: (year: number) => void;
  staffList: StaffProfile[];
  yearRecords: AttendanceRecordCell[];
  balances: AnnualLeaveBalanceRecord[];
  leaveRequests: AttendanceLeaveRequest[];
  symbols: AttendanceSymbolRule[];
  settings: AttendanceSettingsConfig;
  permissions: ResolvedPermissions;
  onSaveBalances: (
    items: Array<Partial<AnnualLeaveBalanceRecord> & { year: number; userId: string }>,
    importSummary?: {
      fileName: string;
      totalRows: number;
      importedCount: number;
      skippedCount: number;
    }
  ) => Promise<void>;
  onShowToast: (title: string, message: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

export const AnnualLeaveBalanceTab: React.FC<AnnualLeaveBalanceTabProps> = ({
  year,
  onChangeYear,
  staffList,
  yearRecords,
  balances,
  leaveRequests,
  symbols,
  settings,
  permissions,
  onSaveBalances,
  onShowToast,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [deptFilter, setDeptFilter] = useState('ALL');
  const [editingStaff, setEditingStaff] = useState<{
    staff: StaffProfile;
    summary: EmployeeAnnualLeaveSummary;
    record?: AnnualLeaveBalanceRecord;
  } | null>(null);
  const [editForm, setEditForm] = useState({
    openingBalance: 0,
    annualEntitlement: 12,
    occupationalBonus: 0,
    seniorityBonus: 0,
    seniorityMode: 'auto' as 'auto' | 'manual',
    approvedAdjustments: 0,
    eligibleCarryOver: 0,
    note: '',
  });
  const [savingEdit, setSavingEdit] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importPreview, setImportPreview] = useState<LeaveBalanceImportPreview | null>(null);
  const [importingExcel, setImportingExcel] = useState(false);

  const allRulesMap = useMemo(
    () => buildSymbolLookupMap(symbols, { includeInactive: true }),
    [symbols]
  );

  const balancesMap = useMemo(() => {
    const map = new Map<string, AnnualLeaveBalanceRecord>();
    balances.forEach((b) => map.set(`${b.year}:${b.userId}`, b));
    return map;
  }, [balances]);

  const departments = useMemo(() => {
    const set = new Set<string>();
    staffList.forEach((s) => {
      const label = (s.room || s.departmentSection || '').trim();
      if (label) set.add(label);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [staffList]);

  const filteredStaff = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return staffList.filter((s) => {
      const dept = (s.room || s.departmentSection || '').trim();
      if (deptFilter !== 'ALL' && dept !== deptFilter) return false;
      if (q) {
        return (
          s.fullName.toLowerCase().includes(q) ||
          s.userId.toLowerCase().includes(q) ||
          dept.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [staffList, deptFilter, searchQuery]);

  const summariesMap = useMemo(() => {
    const map = new Map<string, EmployeeAnnualLeaveSummary>();
    staffList.forEach((staff) => {
      const summary = calculateEmployeeAnnualLeaveSummary({
        staff,
        year,
        balanceRecord: balancesMap.get(`${year}:${staff.userId}`),
        yearAttendanceCells: yearRecords,
        leaveRequests,
        allRulesMap,
        settings,
      });
      map.set(staff.userId, summary);
    });
    return map;
  }, [staffList, year, balancesMap, yearRecords, leaveRequests, allRulesMap, settings]);

  const totals = useMemo(() => {
    let available = 0;
    let taken = 0;
    let pending = 0;
    let remaining = 0;
    filteredStaff.forEach((s) => {
      const sum = summariesMap.get(s.userId);
      if (!sum) return;
      available += sum.totalAvailable;
      taken += sum.actualTaken;
      pending += sum.pendingLeaveDays;
      remaining += sum.remainingLeave;
    });
    return {
      available: Math.round(available * 10) / 10,
      taken: Math.round(taken * 10) / 10,
      pending: Math.round(pending * 10) / 10,
      remaining: Math.round(remaining * 10) / 10,
    };
  }, [filteredStaff, summariesMap]);

  const openEditModal = (staff: StaffProfile) => {
    const summary = summariesMap.get(staff.userId);
    const rec = balancesMap.get(`${year}:${staff.userId}`);
    if (!summary) return;
    setEditingStaff({ staff, summary, record: rec });
    setEditForm({
      openingBalance: rec?.openingBalance ?? summary.openingBalance,
      annualEntitlement: rec?.annualEntitlement ?? summary.annualEntitlement,
      occupationalBonus: rec?.occupationalBonus ?? summary.occupationalBonus,
      seniorityBonus: summary.seniorityBonus,
      seniorityMode:
        rec?.seniorityMode === 'manual' || summary.isSeniorityManual ? 'manual' : 'auto',
      approvedAdjustments: rec?.approvedAdjustments ?? summary.approvedAdjustments,
      eligibleCarryOver: rec?.eligibleCarryOver ?? summary.eligibleCarryOver,
      note: rec?.note || '',
    });
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingStaff) return;
    setSavingEdit(true);
    try {
      await onSaveBalances([
        {
          year,
          userId: editingStaff.staff.userId,
          openingBalance: Number(editForm.openingBalance) || 0,
          annualEntitlement: Number(editForm.annualEntitlement) || 0,
          occupationalBonus: Math.max(0, Number(editForm.occupationalBonus) || 0),
          seniorityBonus: Math.max(0, Number(editForm.seniorityBonus) || 0),
          seniorityMode: editForm.seniorityMode,
          approvedAdjustments: Number(editForm.approvedAdjustments) || 0,
          eligibleCarryOver: Number(editForm.eligibleCarryOver) || 0,
          note: editForm.note.trim(),
        },
      ]);
      onShowToast('Đã lưu số dư phép', `Cập nhật quỹ phép năm ${year} cho ${editingStaff.staff.fullName}.`, 'success');
      setEditingStaff(null);
    } catch (err: any) {
      onShowToast('Không thể lưu số dư phép', err?.message || 'Lỗi máy chủ', 'error');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleSelectExcelFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const preview = await parseAnnualLeaveBalancesExcelFile({
        file,
        defaultYear: year,
        staffList,
        existingBalancesMap: balancesMap,
      });
      setImportPreview(preview);
    } catch (err: any) {
      onShowToast('Lỗi đọc tệp Excel', err?.message || 'Không thể phân tích tệp', 'error');
    }
  };

  const handleConfirmImport = async () => {
    if (!importPreview || importPreview.validRows.length === 0) return;
    setImportingExcel(true);
    try {
      await onSaveBalances(
        importPreview.validRows.map((row) => ({
          year: row.year,
          userId: row.userId,
          openingBalance: row.openingBalance,
          annualEntitlement: row.annualEntitlement,
          occupationalBonus: row.occupationalBonus,
          seniorityBonus: row.seniorityBonus,
          seniorityMode: row.seniorityMode,
          approvedAdjustments: row.approvedAdjustments,
          eligibleCarryOver: row.eligibleCarryOver,
          note: row.note,
        })),
        {
          fileName: importPreview.fileName,
          totalRows:
            importPreview.validRows.length +
            importPreview.invalidRows.length +
            importPreview.duplicateRows.length +
            importPreview.notFoundRows.length,
          importedCount: importPreview.validRows.length,
          skippedCount:
            importPreview.invalidRows.length +
            importPreview.duplicateRows.length +
            importPreview.notFoundRows.length,
        }
      );
      onShowToast(
        'Nhập quỹ phép năm thành công',
        `Đã cập nhật ${importPreview.validRows.length} nhân sự từ ${importPreview.fileName}.`,
        'success'
      );
      setImportPreview(null);
    } catch (err: any) {
      onShowToast('Lỗi nhập Excel phép năm', err?.message || 'Không thể lưu dữ liệu', 'error');
    } finally {
      setImportingExcel(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header & Controls */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-3.5 shadow-2xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-[#263445] dark:text-white">
              Tổng hợp &amp; Quản lý Phép năm ({year}) — Bảng TH phép
            </h3>
            <p className="text-[11px] text-[#718096] dark:text-slate-400 mt-0.5">
              Tổng được hưởng = Đầu kỳ + Phép gốc ({settings.leavePolicy.defaultAnnualEntitlement}) + Đặc điểm nghề nghiệp + Thâm niên ({settings.leavePolicy.seniorityYearsPerExtraDay} năm +1 theo Số năm công tác) + Điều chỉnh + Kết chuyển · Tự động chống trừ trùng khi chấm công và đơn duyệt trùng ngày.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {permissions.canManageLeaveBalances && (
              <>
                <button
                  type="button"
                  onClick={() => void downloadLeaveBalanceTemplate({ year, staffList: filteredStaff })}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-xs font-semibold text-[#263445] dark:text-slate-200 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-[#1976D2]" />
                  <span>Tải tệp mẫu</span>
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-xs font-semibold text-[#263445] dark:text-slate-200 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Nhập Excel phép</span>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.csv"
                  onChange={handleSelectExcelFile}
                  className="hidden"
                />
              </>
            )}
            {permissions.canExportAttendanceExcel && (
              <button
                type="button"
                onClick={() =>
                  void exportAnnualLeaveSummaryToXlsx({
                    year,
                    staffList: filteredStaff,
                    summaries: summariesMap,
                    hospitalName: settings.hospitalName,
                    departmentTitle: settings.departmentTitle,
                    signers: settings.defaultSigners,
                  })
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>Xuất Excel TH phép</span>
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <select
            value={year}
            onChange={(e) => onChangeYear(Number(e.target.value))}
            className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-[#263445] dark:text-slate-100"
          >
            {[year - 1, year, year + 1].map((y) => (
              <option key={y} value={y}>
                Năm {y}
              </option>
            ))}
          </select>

          <select
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-[#263445] dark:text-slate-100"
          >
            <option value="ALL">Tất cả phòng/bộ phận</option>
            {departments.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>

          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search className="w-3.5 h-3.5 text-[#718096] absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm tên, mã NV, phòng..."
              className="w-full h-9 pl-8 pr-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-[#263445] dark:text-slate-100"
            />
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-3 text-xs text-[#718096] dark:text-slate-300">
            <span>
              Tổng quỹ: <strong className="text-[#263445] dark:text-white tabular-nums">{totals.available}</strong>
            </span>
            <span>
              Thực nghỉ: <strong className="text-[#1976D2] dark:text-sky-400 tabular-nums">{totals.taken}</strong>
            </span>
            <span>
              Chờ duyệt: <strong className="text-amber-600 dark:text-amber-400 tabular-nums">{totals.pending}</strong>
            </span>
            <span>
              Còn lại: <strong className="text-emerald-600 dark:text-emerald-400 tabular-nums">{totals.remaining}</strong>
            </span>
          </div>
        </div>
      </div>

      {/* Desktop TH phép Matrix */}
      <div className="hidden lg:block bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl overflow-hidden shadow-2xs">
        <div className="overflow-x-auto custom-scrollbar">
          <table className="w-full border-separate border-spacing-0 text-[11px]">
            <thead>
              <tr className="bg-[#EEF4FB] dark:bg-slate-900/90 text-[#155A9C] dark:text-sky-300">
                <th className="py-2.5 px-2 text-center font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 sticky left-0 bg-[#EEF4FB] dark:bg-slate-900 z-10 w-10">
                  STT
                </th>
                <th className="py-2.5 px-2.5 text-left font-bold border-r border-b border-[#94A3B8] border-r-[#64748B] border-b-[#64748B] dark:border-slate-600 dark:border-r-slate-500 dark:border-b-slate-500 sticky left-10 bg-[#EEF4FB] dark:bg-slate-900 z-10 min-w-[165px]">
                  Họ và tên
                </th>
                <th className="py-2.5 px-2 text-left font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 min-w-[95px]">
                  Phòng
                </th>
                <th className="py-2.5 px-1.5 text-right font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500" title="Còn phép đầu kỳ">
                  Đầu kỳ
                </th>
                <th className="py-2.5 px-1.5 text-right font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500" title="Số phép gốc tiêu chuẩn (mặc định 12)">
                  Phép gốc
                </th>
                <th className="py-2.5 px-1.5 text-right font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500" title="Số ngày phép cộng thêm do đặc điểm nghề nghiệp">
                  Nghề nghiệp
                </th>
                <th className="py-2.5 px-1.5 text-center font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500" title="Phép thâm niên (cứ 5 năm +1, hiển thị kèm Số năm công tác)">
                  Thâm niên
                </th>
                <th className="py-2.5 px-1.5 text-right font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500" title="Điều chỉnh & Kết chuyển năm trước">
                  ĐC / KC
                </th>
                <th className="py-2.5 px-1.5 text-right font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 bg-sky-100/70 dark:bg-sky-950/40">
                  Tổng quỹ
                </th>
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                  <th
                    key={m}
                    className="py-2.5 px-1 text-center font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 min-w-[44px]"
                  >
                    T{m}
                  </th>
                ))}
                <th className="py-2.5 px-1.5 text-right font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 bg-amber-50 dark:bg-amber-950/30">
                  Đã nghỉ
                </th>
                <th className="py-2.5 px-1.5 text-right font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 text-amber-700 dark:text-amber-300">
                  Chờ duyệt
                </th>
                <th className="py-2.5 px-2 text-right font-bold border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300">
                  Còn lại
                </th>
                {permissions.canManageLeaveBalances && (
                  <th className="py-2.5 px-2 text-center font-bold border-b border-[#64748B] dark:border-b-slate-500 w-14">Sửa</th>
                )}
              </tr>
            </thead>
            <tbody>
              {filteredStaff.map((staff, idx) => {
                const sum = summariesMap.get(staff.userId);
                if (!sum) return null;
                const adjAndCarry =
                  Math.round((sum.approvedAdjustments + sum.eligibleCarryOver) * 10) / 10;

                return (
                  <tr
                    key={staff.userId}
                    className="hover:bg-slate-50/90 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <td className="py-2 px-2 text-center font-mono tabular-nums text-[#718096] border-r border-b border-[#94A3B8] dark:border-slate-600 sticky left-0 bg-white dark:bg-[#162033]">
                      {idx + 1}
                    </td>
                    <td className="py-2 px-2.5 border-r border-b border-[#94A3B8] border-r-[#64748B] dark:border-slate-600 dark:border-r-slate-500 sticky left-10 bg-white dark:bg-[#162033]">
                      <div className="font-semibold text-[#263445] dark:text-slate-100 truncate max-w-[170px]">
                        {staff.fullName}
                      </div>
                      {sum.deduplicatedOverlapCount > 0 && (
                        <div className="text-[10px] text-sky-600 dark:text-sky-400">
                          Đã chống trùng {sum.deduplicatedOverlapCount} ngày
                        </div>
                      )}
                    </td>
                    <td className="py-2 px-2 text-[#718096] dark:text-slate-400 border-r border-b border-[#94A3B8] dark:border-slate-600 truncate max-w-[110px]">
                      {staff.room || staff.departmentSection}
                    </td>
                    <td className="py-2 px-1.5 text-right tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600">
                      {sum.openingBalance}
                    </td>
                    <td className="py-2 px-1.5 text-right tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600">
                      {sum.annualEntitlement}
                    </td>
                    <td
                      className="py-2 px-1.5 text-right tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600"
                      title={`Cộng đặc điểm nghề nghiệp: +${sum.occupationalBonus} ngày`}
                    >
                      {sum.occupationalBonus > 0 ? `+${sum.occupationalBonus}` : '-'}
                    </td>
                    <td
                      className="py-2 px-1.5 text-center tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600"
                      title={`Số năm công tác: ${sum.serviceYears} năm → +${sum.seniorityBonus} ngày phép${sum.isSeniorityManual ? ' (Nhập tay)' : ' (Tự động 5 năm +1)'}`}
                    >
                      <span className="font-semibold text-[#263445] dark:text-slate-100">
                        {sum.seniorityBonus > 0 ? `+${sum.seniorityBonus}` : '-'}
                      </span>
                      <span className="block text-[9px] font-normal text-[#718096] dark:text-slate-400">
                        {sum.serviceYears} năm
                      </span>
                    </td>
                    <td
                      className="py-2 px-1.5 text-right tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600"
                      title={`Điều chỉnh: ${sum.approvedAdjustments}, Kết chuyển: ${sum.eligibleCarryOver}`}
                    >
                      {adjAndCarry !== 0 ? (adjAndCarry > 0 ? `+${adjAndCarry}` : adjAndCarry) : '-'}
                    </td>
                    <td className="py-2 px-1.5 text-right font-bold tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600 bg-sky-50/70 dark:bg-sky-950/20 text-[#155A9C] dark:text-sky-300">
                      {sum.totalAvailable}
                    </td>
                    {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => {
                      const usage = sum.monthlyUsage[m];
                      const hasVal = usage && usage.totalDays > 0;
                      return (
                        <td
                          key={m}
                          className={`py-2 px-1 text-center tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600 ${
                            hasVal
                              ? 'font-semibold text-[#263445] dark:text-slate-100 bg-amber-50/40 dark:bg-amber-950/15'
                              : 'text-slate-300 dark:text-slate-600'
                          }`}
                          title={
                            hasVal
                              ? `T${m}: ${usage.fullDays} cả ngày, ${usage.halfDays} nửa ngày`
                              : `T${m}: 0`
                          }
                        >
                          {hasVal ? (
                            <div>
                              <span>{usage.totalDays}</span>
                              {usage.halfDays > 0 && (
                                <span className="block text-[9px] font-normal text-[#718096] dark:text-slate-400">
                                  {usage.fullDays > 0 ? `${usage.fullDays}c+${usage.halfDays}n` : `${usage.halfDays}n`}
                                </span>
                              )}
                            </div>
                          ) : (
                            '-'
                          )}
                        </td>
                      );
                    })}
                    <td
                      className="py-2 px-1.5 text-right font-semibold tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600 bg-amber-50/60 dark:bg-amber-950/20"
                      title={`Cả ngày: ${sum.fullDaysTaken}, Nửa ngày: ${sum.halfDaysTaken}`}
                    >
                      {sum.actualTaken}
                    </td>
                    <td className="py-2 px-1.5 text-right tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600 text-amber-600 dark:text-amber-400 font-medium">
                      {sum.pendingLeaveDays > 0 ? sum.pendingLeaveDays : '-'}
                    </td>
                    <td
                      className={`py-2 px-2 text-right font-bold tabular-nums border-r border-b border-[#94A3B8] dark:border-slate-600 ${
                        sum.remainingLeave < 0
                          ? 'bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300'
                          : 'bg-emerald-50/60 dark:bg-emerald-950/20 text-emerald-700 dark:text-emerald-300'
                      }`}
                    >
                      {sum.remainingLeave}
                    </td>
                    {permissions.canManageLeaveBalances && (
                      <td className="py-2 px-2 text-center border-b border-[#94A3B8] dark:border-slate-600">
                        <button
                          type="button"
                          onClick={() => openEditModal(staff)}
                          className="p-1.5 rounded-lg text-[#1976D2] hover:bg-sky-50 dark:hover:bg-sky-950/40 cursor-pointer"
                          title="Chỉnh sửa quỹ phép năm"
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

      {/* Mobile Cards */}
      <div className="lg:hidden space-y-2.5">
        {filteredStaff.map((staff) => {
          const sum = summariesMap.get(staff.userId);
          if (!sum) return null;
          return (
            <div
              key={staff.userId}
              className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-3.5 space-y-2.5 shadow-2xs"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h4 className="text-sm font-bold text-[#263445] dark:text-white truncate">
                    {staff.fullName}
                  </h4>
                  <p className="text-[11px] text-[#718096] dark:text-slate-400">
                    {staff.room || staff.departmentSection} · Quỹ phép: <strong className="tabular-nums">{sum.totalAvailable}</strong> (Gốc {sum.annualEntitlement} + NN {sum.occupationalBonus} + TN {sum.seniorityBonus} [{sum.serviceYears} năm])
                  </p>
                </div>
                {permissions.canManageLeaveBalances && (
                  <button
                    type="button"
                    onClick={() => openEditModal(staff)}
                    className="px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold text-[#1976D2] cursor-pointer shrink-0"
                  >
                    Điều chỉnh
                  </button>
                )}
              </div>

              <div className="grid grid-cols-3 gap-2 text-center text-xs bg-[#F4F7FB] dark:bg-slate-900/60 rounded-lg p-2">
                <div>
                  <div className="text-[10px] text-[#718096]">Đã nghỉ</div>
                  <div className="font-bold tabular-nums text-[#263445] dark:text-white">
                    {sum.actualTaken} ({sum.fullDaysTaken}c/{sum.halfDaysTaken}n)
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-[#718096]">Chờ duyệt</div>
                  <div className="font-bold tabular-nums text-amber-600 dark:text-amber-400">
                    {sum.pendingLeaveDays}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-[#718096]">Còn lại</div>
                  <div
                    className={`font-bold tabular-nums ${
                      sum.remainingLeave < 0 ? 'text-rose-600' : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  >
                    {sum.remainingLeave}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Edit Balance Modal */}
      {editingStaff && (
        <div className="fixed inset-0 z-[90] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveEdit}
            className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-2xl max-w-lg w-full shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-700 flex items-center justify-between">
              <div>
                <h4 className="text-sm font-bold text-[#263445] dark:text-white">
                  Điều chỉnh quỹ phép năm {year}
                </h4>
                <p className="text-xs text-[#718096] dark:text-slate-400">
                  {editingStaff.staff.fullName} · {editingStaff.staff.room || editingStaff.staff.departmentSection}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingStaff(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold mb-1 text-[#263445] dark:text-slate-200">
                    Còn phép đầu kỳ
                  </label>
                  <input
                    type="number"
                    step="0.5"
                    value={editForm.openingBalance}
                    onChange={(e) => setEditForm((p) => ({ ...p, openingBalance: Number(e.target.value) }))}
                    className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1 text-[#263445] dark:text-slate-200">
                    Số phép gốc ({year})
                  </label>
                  <input
                    type="number"
                    step="0.5"
                    value={editForm.annualEntitlement}
                    onChange={(e) => setEditForm((p) => ({ ...p, annualEntitlement: Number(e.target.value) }))}
                    className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1 text-[#263445] dark:text-slate-200">
                    Cộng đặc điểm nghề nghiệp
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    value={editForm.occupationalBonus}
                    onChange={(e) => setEditForm((p) => ({ ...p, occupationalBonus: Math.max(0, Number(e.target.value) || 0) }))}
                    className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <span className="text-[10px] text-[#718096]">
                    Theo hồ sơ NV: +{Number(editingStaff.staff.occupationalLeaveDays) || 0} ngày
                  </span>
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="font-semibold text-[#263445] dark:text-slate-200">
                      Phép thâm niên ({editingStaff.summary.serviceYears} năm CT)
                    </label>
                    <label className="inline-flex items-center gap-1 text-[10px] font-semibold text-[#1976D2] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editForm.seniorityMode === 'auto'}
                        onChange={(e) => {
                          const isAuto = e.target.checked;
                          const autoVal = settings.leavePolicy.seniorityEnabled
                            ? Math.floor(
                                Math.max(0, editingStaff.summary.serviceYears) /
                                  Math.max(1, settings.leavePolicy.seniorityYearsPerExtraDay || 5)
                              )
                            : 0;
                          setEditForm((p) => ({
                            ...p,
                            seniorityMode: isAuto ? 'auto' : 'manual',
                            seniorityBonus: isAuto ? autoVal : p.seniorityBonus,
                          }));
                        }}
                      />
                      <span>Tự tính</span>
                    </label>
                  </div>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    disabled={editForm.seniorityMode === 'auto'}
                    value={editForm.seniorityBonus}
                    onChange={(e) =>
                      setEditForm((p) => ({
                        ...p,
                        seniorityMode: 'manual',
                        seniorityBonus: Math.max(0, Number(e.target.value) || 0),
                      }))
                    }
                    className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 disabled:bg-slate-100 disabled:text-slate-500 dark:disabled:bg-slate-800/60"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1 text-[#263445] dark:text-slate-200">
                    Điều chỉnh tăng/giảm
                  </label>
                  <input
                    type="number"
                    step="0.5"
                    value={editForm.approvedAdjustments}
                    onChange={(e) => setEditForm((p) => ({ ...p, approvedAdjustments: Number(e.target.value) }))}
                    className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1 text-[#263445] dark:text-slate-200">
                    Kết chuyển năm trước
                  </label>
                  <input
                    type="number"
                    step="0.5"
                    value={editForm.eligibleCarryOver}
                    onChange={(e) => setEditForm((p) => ({ ...p, eligibleCarryOver: Number(e.target.value) }))}
                    className="w-full h-9 px-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div className="col-span-2">
                  <div className="h-9 px-3 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 flex items-center justify-between">
                    <span className="text-[#718096] dark:text-slate-300">
                      Tổng dự kiến (Đầu kỳ + Gốc + Nghề nghiệp + Thâm niên + ĐC + KC):
                    </span>
                    <strong className="text-[#1976D2] dark:text-sky-300 tabular-nums">
                      {editForm.openingBalance +
                        editForm.annualEntitlement +
                        editForm.occupationalBonus +
                        editForm.seniorityBonus +
                        editForm.approvedAdjustments +
                        editForm.eligibleCarryOver}
                    </strong>
                  </div>
                </div>
              </div>

              <div>
                <label className="block font-semibold mb-1 text-[#263445] dark:text-slate-200">
                  Ghi chú điều chỉnh
                </label>
                <textarea
                  rows={2}
                  value={editForm.note}
                  onChange={(e) => setEditForm((p) => ({ ...p, note: e.target.value }))}
                  placeholder="Lý do điều chỉnh số dư đầu kỳ / phép bổ sung..."
                  className="w-full px-3 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>

              <div className="rounded-lg bg-slate-50 dark:bg-slate-900/70 p-2.5 flex items-start gap-2 text-[11px] text-[#718096] dark:text-slate-400">
                <Info className="w-4 h-4 text-[#1976D2] shrink-0 mt-0.5" />
                <span>
                  Đã nghỉ thực tế tính từ bảng công + đơn duyệt là{' '}
                  <strong className="text-[#263445] dark:text-slate-200">{editingStaff.summary.actualTaken} ngày</strong>{' '}
                  (Đang chờ duyệt: {editingStaff.summary.pendingLeaveDays} ngày).
                </span>
              </div>
            </div>

            <div className="px-5 py-3 border-t border-[#DFE7F0] dark:border-slate-700 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingStaff(null)}
                className="px-3.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold disabled:opacity-60 cursor-pointer"
              >
                {savingEdit && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Lưu thay đổi</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Excel Import Validation Preview Modal */}
      {importPreview && (
        <div className="fixed inset-0 z-[90] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-2xl max-w-3xl w-full max-h-[85vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-700 flex items-center justify-between">
              <div>
                <h4 className="text-sm font-bold text-[#263445] dark:text-white">
                  Xem trước nhập Excel Quỹ phép năm — {importPreview.fileName}
                </h4>
                <p className="text-xs text-[#718096] dark:text-slate-400">
                  Hợp lệ: <strong>{importPreview.validRows.length}</strong> · Lỗi:{' '}
                  <strong>{importPreview.invalidRows.length}</strong> · Trùng:{' '}
                  <strong>{importPreview.duplicateRows.length}</strong> · Không khớp NV:{' '}
                  <strong>{importPreview.notFoundRows.length}</strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setImportPreview(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              {(importPreview.notFoundRows.length > 0 ||
                importPreview.invalidRows.length > 0 ||
                importPreview.duplicateRows.length > 0) && (
                <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-3 space-y-1.5">
                  <div className="font-bold text-amber-800 dark:text-amber-200 flex items-center gap-1.5">
                    <AlertCircle className="w-4 h-4" />
                    <span>Các dòng bị bỏ qua ({importPreview.notFoundRows.length + importPreview.invalidRows.length + importPreview.duplicateRows.length})</span>
                  </div>
                  {importPreview.notFoundRows.slice(0, 8).map((r) => (
                    <div key={`nf-${r.rowNumber}`} className="text-[11px] text-amber-900 dark:text-amber-300">
                      Dòng {r.rowNumber}: Không tìm thấy nhân viên "{r.employeeName}" ({r.employeeId || 'chưa có Mã NV'})
                    </div>
                  ))}
                  {importPreview.invalidRows.slice(0, 8).map((r) => (
                    <div key={`inv-${r.rowNumber}`} className="text-[11px] text-rose-700 dark:text-rose-300">
                      Dòng {r.rowNumber} ({r.rawName}): {r.reason}
                    </div>
                  ))}
                  {importPreview.duplicateRows.slice(0, 5).map((r) => (
                    <div key={`dup-${r.rowNumber}`} className="text-[11px] text-amber-900 dark:text-amber-300">
                      Dòng {r.rowNumber}: Trùng nhân viên {r.employeeName} trong cùng tệp
                    </div>
                  ))}
                </div>
              )}

              <div>
                <h5 className="font-bold mb-2 flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Dữ liệu hợp lệ sẵn sàng ghi ({importPreview.validRows.length} nhân sự)</span>
                </h5>
                <div className="border border-[#DFE7F0] dark:border-slate-700 rounded-xl overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead className="bg-slate-50 dark:bg-slate-900 border-b border-[#DFE7F0] dark:border-slate-700">
                      <tr>
                        <th className="py-2 px-2.5">Nhân viên</th>
                        <th className="py-2 px-2">Năm</th>
                        <th className="py-2 px-2 text-right">Đầu kỳ</th>
                        <th className="py-2 px-2 text-right">Phép gốc</th>
                        <th className="py-2 px-2 text-right">Nghề nghiệp</th>
                        <th className="py-2 px-2 text-right">Thâm niên</th>
                        <th className="py-2 px-2 text-right">Điều chỉnh</th>
                        <th className="py-2 px-2 text-right">Kết chuyển</th>
                        <th className="py-2 px-2">Trạng thái</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-700/70">
                      {importPreview.validRows.map((row) => (
                        <tr key={`${row.year}-${row.userId}`}>
                          <td className="py-1.5 px-2.5 font-semibold">{row.employeeName}</td>
                          <td className="py-1.5 px-2 tabular-nums">{row.year}</td>
                          <td className="py-1.5 px-2 text-right tabular-nums">{row.openingBalance}</td>
                          <td className="py-1.5 px-2 text-right tabular-nums">{row.annualEntitlement}</td>
                          <td className="py-1.5 px-2 text-right tabular-nums">{row.occupationalBonus}</td>
                          <td className="py-1.5 px-2 text-right tabular-nums">{row.seniorityBonus}</td>
                          <td className="py-1.5 px-2 text-right tabular-nums">{row.approvedAdjustments}</td>
                          <td className="py-1.5 px-2 text-right tabular-nums">{row.eligibleCarryOver}</td>
                          <td className="py-1.5 px-2">
                            {row.hasConflict ? (
                              <span className="text-amber-600 font-semibold">Ghi đè bản ghi cũ</span>
                            ) : (
                              <span className="text-emerald-600 font-semibold">Tạo mới</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div className="px-5 py-3 border-t border-[#DFE7F0] dark:border-slate-700 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setImportPreview(null)}
                className="px-3.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                disabled={importPreview.validRows.length === 0 || importingExcel}
                onClick={() => void handleConfirmImport()}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold disabled:opacity-60 cursor-pointer"
              >
                {importingExcel && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Xác nhận nhập {importPreview.validRows.length} dòng</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
