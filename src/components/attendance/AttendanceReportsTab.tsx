import React, { useMemo, useState } from 'react';
import {
  BarChart3,
  Download,
  FileSpreadsheet,
  FileText,
  Filter,
} from 'lucide-react';
import type { StaffProfile } from '../../types/hospital';
import type {
  AnnualLeaveBalanceRecord,
  AttendanceLeaveRequest,
  AttendanceRecordCell,
  AttendanceReportCategory,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
} from '../../types/attendance';
import type { ResolvedPermissions } from '../../utils/rbac';
import {
  buildSymbolLookupMap,
  calculateEmployeeAnnualLeaveSummary,
  calculateEmployeeMonthSummary,
  formatMonthDayLabel,
} from '../../utils/attendanceEngine';
import {
  exportAttendanceReportToPdf,
  exportAttendanceReportToXlsx,
} from '../../utils/attendanceExcel';

interface AttendanceReportsTabProps {
  year: number;
  month: number;
  onChangePeriod: (year: number, month: number) => void;
  staffList: StaffProfile[];
  monthCells: AttendanceRecordCell[];
  yearRecords: AttendanceRecordCell[];
  symbols: AttendanceSymbolRule[];
  balances: AnnualLeaveBalanceRecord[];
  leaveRequests: AttendanceLeaveRequest[];
  settings: AttendanceSettingsConfig;
  permissions: ResolvedPermissions;
  onShowToast: (title: string, message: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

type ReportTypeId =
  | 'monthly_summary'
  | 'annual_summary'
  | 'annual_leave_usage'
  | 'remaining_leave'
  | 'unpaid_leave'
  | 'compensatory_leave'
  | 'employee_history'
  | 'department_comparison';

const REPORT_TYPES: Array<{ id: ReportTypeId; label: string; desc: string }> = [
  { id: 'monthly_summary', label: '1. Tổng hợp công tháng', desc: 'Đầy đủ 11+ cột tổng công theo tháng' },
  { id: 'annual_summary', label: '2. Tổng hợp công năm', desc: 'Cộng dồn ngày công & nghỉ cả năm' },
  { id: 'annual_leave_usage', label: '3. Sử dụng phép năm', desc: 'Chi tiết đã nghỉ cả ngày / nửa ngày theo tháng' },
  { id: 'remaining_leave', label: '4. Phép năm còn lại', desc: 'Tổng quỹ phép, đã dùng, chờ duyệt, còn lại' },
  { id: 'unpaid_leave', label: '5. Nghỉ không lương', desc: 'Thống kê các ký hiệu O, KL, NV' },
  { id: 'compensatory_leave', label: '6. Nghỉ bù', desc: 'Thống kê ký hiệu NB, 1/2NB theo tháng & năm' },
  { id: 'employee_history', label: '7. Lịch sử theo nhân viên', desc: 'Nhật ký từng ngày chấm công của nhân viên' },
  { id: 'department_comparison', label: '8. So sánh khoa/phòng', desc: 'Tổng hợp & bình quân công – phép giữa các phòng' },
];

export const AttendanceReportsTab: React.FC<AttendanceReportsTabProps> = ({
  year,
  month,
  onChangePeriod,
  staffList,
  monthCells,
  yearRecords,
  symbols,
  balances,
  leaveRequests,
  settings,
  permissions,
  onShowToast,
}) => {
  const [reportType, setReportType] = useState<ReportTypeId>('monthly_summary');
  const [deptFilter, setDeptFilter] = useState<string>('ALL');
  const [employeeFilter, setEmployeeFilter] = useState<string>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<'ALL' | AttendanceReportCategory>('ALL');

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
    return staffList.filter((s) => {
      const dept = (s.room || s.departmentSection || '').trim();
      if (deptFilter !== 'ALL' && dept !== deptFilter) return false;
      if (employeeFilter !== 'ALL' && s.userId !== employeeFilter) return false;
      return true;
    });
  }, [staffList, deptFilter, employeeFilter]);

  const useSnapshot = settings.calculationRules.autoUseRuleSnapshotForPastRecords;

  const matchesCategoryFilter = (codeNorm: string): boolean => {
    if (categoryFilter === 'ALL') return true;
    const rule = allRulesMap.get(codeNorm);
    return rule?.category === categoryFilter;
  };

  const reportData = useMemo((): {
    title: string;
    subtitle: string;
    headers: string[];
    rows: Array<Array<string | number>>;
  } => {
    const monthTitle = `Tháng ${month}/${year}`;

    if (reportType === 'monthly_summary') {
      const filteredMonthCells =
        categoryFilter === 'ALL'
          ? monthCells
          : monthCells.filter((c) => matchesCategoryFilter(c.symbolCode));

      const headers = [
        'STT',
        'Họ và tên',
        'Phòng',
        'SC đi làm',
        'Khám tuyến',
        'Khám thai',
        'Con ốm',
        'Phép',
        'Nghỉ bù',
        'Lễ tết',
        'Nghỉ ốm',
        'Hiếu, hỉ',
        'Công tác',
        'Học luôn',
        'Không lương',
      ];
      const rows = filteredStaff.map((s, idx) => {
        const sum = calculateEmployeeMonthSummary({
          userId: s.userId,
          year,
          month,
          cells: filteredMonthCells,
          allRulesMap,
          useRuleSnapshot: useSnapshot,
        });
        return [
          idx + 1,
          s.fullName,
          s.room || s.departmentSection,
          sum.workDays,
          sum.fieldScreeningDays,
          sum.prenatalDays,
          sum.childSickDays,
          sum.annualLeaveDays,
          sum.compensatoryLeaveDays,
          sum.holidayDays,
          sum.sickLeaveDays,
          sum.funeralWeddingDays,
          sum.businessTripDays,
          sum.studyDays,
          sum.unpaidLeaveDays,
        ];
      });
      return {
        title: `Báo cáo Tổng hợp Công ${monthTitle}`,
        subtitle: `Đơn vị: ${settings.departmentTitle} · ${filteredStaff.length} nhân sự`,
        headers,
        rows,
      };
    }

    if (reportType === 'annual_summary') {
      const headers = [
        'STT',
        'Họ và tên',
        'Phòng',
        'Tổng ngày công',
        'Nghỉ phép (công)',
        'Nghỉ bù',
        'Lễ tết',
        'Công tác',
        'Nghỉ ốm',
        'Không lương',
        'Tổng ngày chấm',
      ];
      const rows = filteredStaff.map((s, idx) => {
        let work = 0;
        let annual = 0;
        let comp = 0;
        let hol = 0;
        let biz = 0;
        let sick = 0;
        let unpaid = 0;
        let filled = 0;

        for (let m = 1; m <= 12; m++) {
          const sum = calculateEmployeeMonthSummary({
            userId: s.userId,
            year,
            month: m,
            cells: yearRecords,
            allRulesMap,
            useRuleSnapshot: useSnapshot,
          });
          work += sum.workDays;
          annual += sum.annualLeaveDays;
          comp += sum.compensatoryLeaveDays;
          hol += sum.holidayDays;
          biz += sum.businessTripDays;
          sick += sum.sickLeaveDays;
          unpaid += sum.unpaidLeaveDays;
          filled += sum.filledDaysCount;
        }

        return [
          idx + 1,
          s.fullName,
          s.room || s.departmentSection,
          Math.round(work * 10) / 10,
          Math.round(annual * 10) / 10,
          Math.round(comp * 10) / 10,
          Math.round(hol * 10) / 10,
          Math.round(biz * 10) / 10,
          Math.round(sick * 10) / 10,
          Math.round(unpaid * 10) / 10,
          filled,
        ];
      });
      return {
        title: `Báo cáo Tổng hợp Công Năm ${year}`,
        subtitle: `Cộng dồn 12 tháng · ${filteredStaff.length} nhân sự`,
        headers,
        rows,
      };
    }

    if (reportType === 'annual_leave_usage') {
      const headers = [
        'STT',
        'Họ và tên',
        'Phòng',
        'T1',
        'T2',
        'T3',
        'T4',
        'T5',
        'T6',
        'T7',
        'T8',
        'T9',
        'T10',
        'T11',
        'T12',
        'Cả ngày',
        'Nửa ngày',
        'Tổng đã nghỉ',
      ];
      const rows = filteredStaff.map((s, idx) => {
        const sum = calculateEmployeeAnnualLeaveSummary({
          staff: s,
          year,
          balanceRecord: balancesMap.get(`${year}:${s.userId}`),
          yearAttendanceCells: yearRecords,
          leaveRequests,
          allRulesMap,
          settings,
        });
        return [
          idx + 1,
          s.fullName,
          s.room || s.departmentSection,
          ...Array.from({ length: 12 }, (_, i) => sum.monthlyUsage[i + 1]?.totalDays || 0),
          sum.fullDaysTaken,
          sum.halfDaysTaken,
          sum.actualTaken,
        ];
      });
      return {
        title: `Báo cáo Sử dụng Phép năm ${year}`,
        subtitle: `Tách theo tháng và ngày nghỉ cả ngày / nửa ngày`,
        headers,
        rows,
      };
    }

    if (reportType === 'remaining_leave') {
      const headers = [
        'STT',
        'Họ và tên',
        'Phòng',
        'Đầu kỳ',
        'Phép gốc',
        'Nghề nghiệp',
        'Năm CT',
        'Thâm niên',
        'Điều chỉnh',
        'Kết chuyển',
        'Tổng quỹ',
        'Đã nghỉ',
        'Chờ duyệt',
        'Còn lại',
      ];
      const rows = filteredStaff.map((s, idx) => {
        const sum = calculateEmployeeAnnualLeaveSummary({
          staff: s,
          year,
          balanceRecord: balancesMap.get(`${year}:${s.userId}`),
          yearAttendanceCells: yearRecords,
          leaveRequests,
          allRulesMap,
          settings,
        });
        return [
          idx + 1,
          s.fullName,
          s.room || s.departmentSection,
          sum.openingBalance,
          sum.annualEntitlement,
          sum.occupationalBonus,
          sum.serviceYears,
          sum.seniorityBonus,
          sum.approvedAdjustments,
          sum.eligibleCarryOver,
          sum.totalAvailable,
          sum.actualTaken,
          sum.pendingLeaveDays,
          sum.remainingLeave,
        ];
      });
      return {
        title: `Báo cáo Phép năm còn lại (${year})`,
        subtitle: `Chính sách phép năm hiện hành · ${filteredStaff.length} nhân sự`,
        headers,
        rows,
      };
    }

    if (reportType === 'unpaid_leave' || reportType === 'compensatory_leave') {
      const isUnpaid = reportType === 'unpaid_leave';
      const headers = [
        'STT',
        'Họ và tên',
        'Phòng',
        `Tháng ${month}`,
        'Quý I',
        'Quý II',
        'Quý III',
        'Quý IV',
        `Tổng năm ${year}`,
      ];
      const rows = filteredStaff.map((s, idx) => {
        const mVals = Array.from({ length: 12 }, (_, i) => {
          const sum = calculateEmployeeMonthSummary({
            userId: s.userId,
            year,
            month: i + 1,
            cells: yearRecords,
            allRulesMap,
            useRuleSnapshot: useSnapshot,
          });
          return isUnpaid ? sum.unpaidLeaveDays : sum.compensatoryLeaveDays;
        });
        const q1 = mVals[0] + mVals[1] + mVals[2];
        const q2 = mVals[3] + mVals[4] + mVals[5];
        const q3 = mVals[6] + mVals[7] + mVals[8];
        const q4 = mVals[9] + mVals[10] + mVals[11];
        const total = q1 + q2 + q3 + q4;
        return [
          idx + 1,
          s.fullName,
          s.room || s.departmentSection,
          Math.round(mVals[month - 1] * 10) / 10,
          Math.round(q1 * 10) / 10,
          Math.round(q2 * 10) / 10,
          Math.round(q3 * 10) / 10,
          Math.round(q4 * 10) / 10,
          Math.round(total * 10) / 10,
        ];
      });
      return {
        title: isUnpaid
          ? `Báo cáo Nghỉ không lương năm ${year}`
          : `Báo cáo Nghỉ bù năm ${year}`,
        subtitle: `Theo tháng ${month} và 4 quý trong năm`,
        headers,
        rows,
      };
    }

    if (reportType === 'employee_history') {
      const targetStaffIds = new Set(filteredStaff.map((s) => s.userId));
      const staffMap = new Map<string, StaffProfile>(filteredStaff.map((s) => [s.userId, s]));
      const filteredCells = yearRecords
        .filter((c) => {
          if (!targetStaffIds.has(c.userId)) return false;
          if (employeeFilter === 'ALL' && c.month !== month) return false;
          if (!matchesCategoryFilter(c.symbolCode)) return false;
          return true;
        })
        .sort((a, b) =>
          a.month !== b.month
            ? a.month - b.month
            : a.dayOfMonth !== b.dayOfMonth
              ? a.dayOfMonth - b.dayOfMonth
              : a.userId.localeCompare(b.userId)
        );

      const headers = [
        'Ngày',
        'Họ và tên',
        'Phòng',
        'Ký hiệu',
        'Diễn giải',
        'Nguồn ghi nhận',
        'Người cập nhật',
      ];
      const rows = filteredCells.slice(0, 500).map((cell) => {
        const st = staffMap.get(cell.userId);
        const rule = allRulesMap.get(cell.symbolCode);
        return [
          formatMonthDayLabel(cell.year, cell.month, cell.dayOfMonth),
          st?.fullName || cell.userId,
          st?.room || st?.departmentSection || '',
          cell.rawSymbol || cell.symbolCode,
          cell.ruleSnapshot?.description || rule?.description || cell.symbolCode,
          cell.source,
          cell.updatedByName || 'Hệ thống',
        ];
      });
      return {
        title: `Lịch sử Chấm công theo Nhân viên (${employeeFilter === 'ALL' ? monthTitle : `Năm ${year}`})`,
        subtitle: `Hiển thị tối đa 500 bản ghi gần nhất (${filteredCells.length} bản ghi khớp)`,
        headers,
        rows,
      };
    }

    // department_comparison
    const deptBuckets = new Map<
      string,
      {
        dept: string;
        staffCount: number;
        workDays: number;
        annualLeaveDays: number;
        unpaidLeaveDays: number;
        compensatoryLeaveDays: number;
        businessTripDays: number;
        remainingLeave: number;
      }
    >();

    filteredStaff.forEach((s) => {
      const dept = (s.room || s.departmentSection || 'Khoa CLS').trim();
      const mSum = calculateEmployeeMonthSummary({
        userId: s.userId,
        year,
        month,
        cells: monthCells,
        allRulesMap,
        useRuleSnapshot: useSnapshot,
      });
      const lSum = calculateEmployeeAnnualLeaveSummary({
        staff: s,
        year,
        balanceRecord: balancesMap.get(`${year}:${s.userId}`),
        yearAttendanceCells: yearRecords,
        leaveRequests,
        allRulesMap,
        settings,
      });
      const cur = deptBuckets.get(dept) || {
        dept,
        staffCount: 0,
        workDays: 0,
        annualLeaveDays: 0,
        unpaidLeaveDays: 0,
        compensatoryLeaveDays: 0,
        businessTripDays: 0,
        remainingLeave: 0,
      };
      cur.staffCount += 1;
      cur.workDays += mSum.workDays;
      cur.annualLeaveDays += mSum.annualLeaveDays;
      cur.unpaidLeaveDays += mSum.unpaidLeaveDays;
      cur.compensatoryLeaveDays += mSum.compensatoryLeaveDays;
      cur.businessTripDays += mSum.businessTripDays;
      cur.remainingLeave += lSum.remainingLeave;
      deptBuckets.set(dept, cur);
    });

    const headers = [
      'STT',
      'Khoa / Phòng',
      'Số nhân sự',
      'Tổng ngày công',
      'TB công / người',
      'Nghỉ phép tháng',
      'Nghỉ bù tháng',
      'Công tác tháng',
      'Không lương tháng',
      'Tổng phép năm còn lại',
    ];
    const rows = Array.from(deptBuckets.values()).map((d, idx) => [
      idx + 1,
      d.dept,
      d.staffCount,
      Math.round(d.workDays * 10) / 10,
      d.staffCount > 0 ? Math.round((d.workDays / d.staffCount) * 10) / 10 : 0,
      Math.round(d.annualLeaveDays * 10) / 10,
      Math.round(d.compensatoryLeaveDays * 10) / 10,
      Math.round(d.businessTripDays * 10) / 10,
      Math.round(d.unpaidLeaveDays * 10) / 10,
      Math.round(d.remainingLeave * 10) / 10,
    ]);

    return {
      title: `So sánh Chấm công giữa các Phòng/Bộ phận (${monthTitle})`,
      subtitle: `${deptBuckets.size} phòng/bộ phận · ${filteredStaff.length} nhân sự`,
      headers,
      rows,
    };
  }, [
    reportType,
    filteredStaff,
    monthCells,
    yearRecords,
    year,
    month,
    allRulesMap,
    useSnapshot,
    balancesMap,
    leaveRequests,
    settings,
    employeeFilter,
    categoryFilter,
  ]);

  return (
    <div className="space-y-4">
      {/* Report Type Selector + Filters */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-[#1976D2]" />
            <h3 className="text-sm font-bold text-[#263445] dark:text-white">
              Tổng hợp &amp; Xuất Báo cáo Công – Phép (8 mẫu chuẩn)
            </h3>
          </div>
          {permissions.canExportAttendanceExcel && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  void exportAttendanceReportToXlsx({
                    title: reportData.title,
                    subtitle: reportData.subtitle,
                    fileName: `BaoCao_${reportType}_${year}_T${String(month).padStart(2, '0')}.xlsx`,
                    headers: reportData.headers,
                    rows: reportData.rows,
                    hospitalName: settings.hospitalName,
                    departmentTitle: settings.departmentTitle,
                    signers: settings.defaultSigners,
                  });
                  onShowToast('Đã xuất Excel', reportData.title, 'success');
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>Xuất Excel (.xlsx)</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  exportAttendanceReportToPdf({
                    title: reportData.title,
                    subtitle: reportData.subtitle,
                    fileName: `BaoCao_${reportType}_${year}_T${String(month).padStart(2, '0')}.pdf`,
                    headers: reportData.headers,
                    rows: reportData.rows,
                  });
                  onShowToast('Đã xuất PDF', reportData.title, 'success');
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 text-xs font-semibold cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5 text-rose-600" />
                <span>Xuất PDF</span>
              </button>
            </div>
          )}
        </div>

        {/* 8 Report Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {REPORT_TYPES.map((rt) => {
            const active = reportType === rt.id;
            return (
              <button
                key={rt.id}
                type="button"
                onClick={() => setReportType(rt.id)}
                className={`text-left rounded-xl p-2.5 border transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#EEF4FB] dark:bg-sky-950/50 border-[#1976D2] text-[#155A9C] dark:text-sky-300'
                    : 'bg-white dark:bg-slate-900/40 border-[#DFE7F0] dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                }`}
              >
                <div className="text-xs font-bold truncate">{rt.label}</div>
                <div className="text-[10px] text-[#718096] dark:text-slate-400 truncate mt-0.5">
                  {rt.desc}
                </div>
              </button>
            );
          })}
        </div>

        {/* Filters */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 pt-1">
          <select
            value={year}
            onChange={(e) => onChangePeriod(Number(e.target.value), month)}
            className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium"
          >
            {[year - 1, year, year + 1].map((y) => (
              <option key={y} value={y}>
                Năm {y}
              </option>
            ))}
          </select>

          <select
            value={month}
            onChange={(e) => onChangePeriod(year, Number(e.target.value))}
            className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium"
          >
            {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
              <option key={m} value={m}>
                Tháng {m}
              </option>
            ))}
          </select>

          <select
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium"
          >
            <option value="ALL">Tất cả khoa/phòng</option>
            {departments.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>

          <select
            value={employeeFilter}
            onChange={(e) => setEmployeeFilter(e.target.value)}
            className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium"
          >
            <option value="ALL">Tất cả nhân viên</option>
            {staffList.map((s) => (
              <option key={s.userId} value={s.userId}>
                {s.fullName}
              </option>
            ))}
          </select>

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as typeof categoryFilter)}
            className="h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium"
          >
            <option value="ALL">Tất cả nhóm ký hiệu</option>
            <option value="working">Đi làm</option>
            <option value="annual_leave">Nghỉ phép năm</option>
            <option value="unpaid_leave">Nghỉ không lương</option>
            <option value="compensatory_leave">Nghỉ bù</option>
            <option value="business_trip">Công tác</option>
            <option value="holiday">Lễ tết</option>
            <option value="sick_leave">Nghỉ ốm</option>
          </select>
        </div>
      </div>

      {/* Report Data Table */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl overflow-hidden shadow-2xs">
        <div className="px-4 py-3 border-b border-[#DFE7F0] dark:border-slate-700/80 flex items-center justify-between">
          <div>
            <h4 className="text-sm font-bold text-[#263445] dark:text-white">{reportData.title}</h4>
            <p className="text-[11px] text-[#718096] dark:text-slate-400">{reportData.subtitle}</p>
          </div>
          <span className="text-[11px] text-[#718096] tabular-nums">
            {reportData.rows.length} dòng
          </span>
        </div>

        <div className="overflow-x-auto custom-scrollbar">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#EEF4FB] dark:bg-slate-900 text-[#155A9C] dark:text-sky-300 border-b border-[#CBD5E1] dark:border-slate-700">
                {reportData.headers.map((h) => (
                  <th
                    key={h}
                    className="py-2.5 px-3 font-bold whitespace-nowrap border-r border-[#CBD5E1] dark:border-slate-700 last:border-r-0"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#CBD5E1] dark:divide-slate-700/70">
              {reportData.rows.map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-slate-50/90 dark:hover:bg-slate-800/40">
                  {row.map((cell, cIdx) => (
                    <td
                      key={cIdx}
                      className={`py-2 px-3 whitespace-nowrap border-r border-[#DFE7F0] dark:border-slate-700/80 last:border-r-0 ${
                        typeof cell === 'number' ? 'tabular-nums font-medium' : ''
                      }`}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
              {reportData.rows.length === 0 && (
                <tr>
                  <td
                    colSpan={reportData.headers.length}
                    className="py-10 text-center text-xs text-[#718096]"
                  >
                    Không có dữ liệu phù hợp bộ lọc.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
