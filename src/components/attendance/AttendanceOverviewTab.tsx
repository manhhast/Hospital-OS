import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CalendarCheck2,
  CalendarClock,
  CheckCircle2,
  ClipboardList,
  Clock,
  FileSpreadsheet,
  Filter,
  PlaneTakeoff,
  TrendingUp,
  UserCheck,
  Users,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { StaffProfile } from '../../types/hospital';
import type {
  AnnualLeaveBalanceRecord,
  AttendanceLeaveRequest,
  AttendanceModuleId,
  AttendanceRecordCell,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
} from '../../types/attendance';
import {
  buildSymbolLookupMap,
  calculateEmployeeAnnualLeaveSummary,
  calculateEmployeeMonthSummary,
  getDaysInMonth,
} from '../../utils/attendanceEngine';

interface AttendanceOverviewTabProps {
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
  onNavigateSubmenu: (moduleId: AttendanceModuleId) => void;
}

const getStaffGroupLabel = (staff: StaffProfile): string => {
  if (staff.role === 'Doctor') return 'Bác sĩ';
  if (staff.role === 'Manager') return 'Quản lý';
  if (staff.role === 'Technician') return 'Kỹ thuật viên';
  return 'Điều dưỡng / Khác';
};

export const AttendanceOverviewTab: React.FC<AttendanceOverviewTabProps> = ({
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
  onNavigateSubmenu,
}) => {
  const [deptFilter, setDeptFilter] = useState<string>('ALL');
  const [groupFilter, setGroupFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'completed' | 'in_progress' | 'unstarted'>('ALL');

  const allRulesMap = useMemo(
    () => buildSymbolLookupMap(symbols, { includeInactive: true }),
    [symbols]
  );

  const departments = useMemo(() => {
    const set = new Set<string>();
    staffList.forEach((s) => {
      const label = (s.room || s.departmentSection || '').trim();
      if (label) set.add(label);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [staffList]);

  const balancesMap = useMemo(() => {
    const map = new Map<string, AnnualLeaveBalanceRecord>();
    balances.forEach((b) => map.set(`${b.year}:${b.userId}`, b));
    return map;
  }, [balances]);

  const daysInMonth = useMemo(() => getDaysInMonth(year, month), [year, month]);

  const staffAnalytics = useMemo(() => {
    return staffList.map((staff) => {
      const dept = (staff.room || staff.departmentSection || 'Khoa CLS').trim();
      const group = getStaffGroupLabel(staff);
      const monthSum = calculateEmployeeMonthSummary({
        userId: staff.userId,
        year,
        month,
        cells: monthCells,
        allRulesMap,
        useRuleSnapshot: settings.calculationRules.autoUseRuleSnapshotForPastRecords,
      });
      const leaveSum = calculateEmployeeAnnualLeaveSummary({
        staff,
        year,
        balanceRecord: balancesMap.get(`${year}:${staff.userId}`),
        yearAttendanceCells: yearRecords,
        leaveRequests,
        allRulesMap,
        settings,
      });

      const completionStatus: 'completed' | 'in_progress' | 'unstarted' =
        monthSum.filledDaysCount === 0
          ? 'unstarted'
          : monthSum.filledDaysCount >= Math.min(20, daysInMonth) || monthSum.completionRate >= 85
            ? 'completed'
            : 'in_progress';

      return {
        staff,
        dept,
        group,
        monthSum,
        leaveSum,
        completionStatus,
      };
    });
  }, [
    staffList,
    year,
    month,
    monthCells,
    yearRecords,
    allRulesMap,
    balancesMap,
    leaveRequests,
    settings,
    daysInMonth,
  ]);

  const filteredAnalytics = useMemo(() => {
    return staffAnalytics.filter((row) => {
      if (deptFilter !== 'ALL' && row.dept !== deptFilter) return false;
      if (groupFilter !== 'ALL' && row.group !== groupFilter) return false;
      if (statusFilter !== 'ALL' && row.completionStatus !== statusFilter) return false;
      return true;
    });
  }, [staffAnalytics, deptFilter, groupFilter, statusFilter]);

  const filteredUserIdSet = useMemo(
    () => new Set(filteredAnalytics.map((r) => r.staff.userId)),
    [filteredAnalytics]
  );

  const kpis = useMemo(() => {
    const totalEmployees = filteredAnalytics.length;
    const markedEmployees = filteredAnalytics.filter((r) => r.monthSum.filledDaysCount > 0).length;
    const incompleteEmployees = filteredAnalytics.filter(
      (r) => r.completionStatus !== 'completed'
    ).length;

    let totalWorkDays = 0;
    let totalAnnualLeaveDays = 0;
    let totalUnpaidLeaveDays = 0;
    let totalRemainingLeave = 0;

    filteredAnalytics.forEach((r) => {
      totalWorkDays += r.monthSum.workDays;
      totalAnnualLeaveDays += r.monthSum.annualLeaveDays;
      totalUnpaidLeaveDays += r.monthSum.unpaidLeaveDays;
      totalRemainingLeave += Math.max(0, r.leaveSum.remainingLeave);
    });

    const pendingLeaveRequestsCount = leaveRequests.filter(
      (req) =>
        req.year === year &&
        req.status === 'Submitted' &&
        (filteredUserIdSet.size === 0 || filteredUserIdSet.has(req.userId))
    ).length;

    return {
      totalEmployees,
      markedEmployees,
      incompleteEmployees,
      totalWorkDays: Math.round(totalWorkDays * 10) / 10,
      totalAnnualLeaveDays: Math.round(totalAnnualLeaveDays * 10) / 10,
      totalUnpaidLeaveDays: Math.round(totalUnpaidLeaveDays * 10) / 10,
      totalRemainingLeave: Math.round(totalRemainingLeave * 10) / 10,
      pendingLeaveRequestsCount,
    };
  }, [filteredAnalytics, leaveRequests, year, filteredUserIdSet]);

  const monthlyTrendData = useMemo(() => {
    const targetStaffIds = filteredUserIdSet;
    return Array.from({ length: 12 }, (_, idx) => {
      const m = idx + 1;
      let work = 0;
      let annualLeave = 0;
      let unpaid = 0;
      yearRecords.forEach((cell) => {
        if (cell.month !== m || !targetStaffIds.has(cell.userId)) return;
        const rule =
          settings.calculationRules.autoUseRuleSnapshotForPastRecords && cell.ruleSnapshot
            ? cell.ruleSnapshot
            : allRulesMap.get(cell.symbolCode);
        if (!rule) return;
        work += Number(rule.workDaysWeight) || 0;
        annualLeave += Number(rule.annualLeaveWeight) || 0;
        unpaid += Number(rule.unpaidLeaveWeight) || 0;
      });
      return {
        name: `T${m}`,
        'Ngày công': Math.round(work * 10) / 10,
        'Nghỉ phép': Math.round(annualLeave * 10) / 10,
        'Không lương': Math.round(unpaid * 10) / 10,
      };
    });
  }, [yearRecords, filteredUserIdSet, allRulesMap, settings.calculationRules.autoUseRuleSnapshotForPastRecords]);

  const departmentComparisonData = useMemo(() => {
    const map = new Map<string, { dept: string; workDays: number; leaveDays: number; staffCount: number }>();
    filteredAnalytics.forEach((r) => {
      const cur = map.get(r.dept) || { dept: r.dept, workDays: 0, leaveDays: 0, staffCount: 0 };
      cur.workDays += r.monthSum.workDays;
      cur.leaveDays += r.monthSum.annualLeaveDays;
      cur.staffCount += 1;
      map.set(r.dept, cur);
    });
    return Array.from(map.values())
      .map((item) => ({
        name: item.dept,
        'Ngày công': Math.round(item.workDays * 10) / 10,
        'Nghỉ phép': Math.round(item.leaveDays * 10) / 10,
        staffCount: item.staffCount,
      }))
      .sort((a, b) => b['Ngày công'] - a['Ngày công']);
  }, [filteredAnalytics]);

  const leaveBalanceChartData = useMemo(() => {
    let taken = 0;
    let remaining = 0;
    let pending = 0;
    filteredAnalytics.forEach((r) => {
      taken += r.leaveSum.actualTaken;
      remaining += Math.max(0, r.leaveSum.remainingLeave);
      pending += r.leaveSum.pendingLeaveDays;
    });
    return [
      { name: 'Đã nghỉ thực tế', value: Math.round(taken * 10) / 10, color: '#1976D2' },
      { name: 'Phép còn lại', value: Math.round(remaining * 10) / 10, color: '#10B981' },
      { name: 'Đang chờ duyệt', value: Math.round(pending * 10) / 10, color: '#F59E0B' },
    ].filter((x) => x.value > 0);
  }, [filteredAnalytics]);

  const kpiCards = [
    {
      label: 'Tổng số nhân viên',
      value: kpis.totalEmployees,
      unit: 'nhân sự',
      icon: Users,
      accent: 'text-[#1976D2] bg-sky-50 dark:bg-sky-950/50 border-sky-200 dark:border-sky-800',
    },
    {
      label: 'Đã có dữ liệu công',
      value: kpis.markedEmployees,
      unit: `/${kpis.totalEmployees} NV`,
      icon: UserCheck,
      accent: 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800',
    },
    {
      label: 'Chưa hoàn thành công',
      value: kpis.incompleteEmployees,
      unit: 'cần rà soát',
      icon: AlertTriangle,
      accent: 'text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800',
    },
    {
      label: `Tổng ngày công T${month}`,
      value: kpis.totalWorkDays.toFixed(1),
      unit: 'công',
      icon: CalendarCheck2,
      accent: 'text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/50 border-indigo-200 dark:border-indigo-800',
    },
    {
      label: `Nghỉ phép T${month}`,
      value: kpis.totalAnnualLeaveDays.toFixed(1),
      unit: 'ngày',
      icon: PlaneTakeoff,
      accent: 'text-teal-700 dark:text-teal-300 bg-teal-50 dark:bg-teal-950/50 border-teal-200 dark:border-teal-800',
    },
    {
      label: `Nghỉ không lương T${month}`,
      value: kpis.totalUnpaidLeaveDays.toFixed(1),
      unit: 'ngày',
      icon: Clock,
      accent: 'text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-800',
    },
    {
      label: `Quỹ phép còn lại (${year})`,
      value: kpis.totalRemainingLeave.toFixed(1),
      unit: 'ngày',
      icon: CheckCircle2,
      accent: 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800',
    },
    {
      label: 'Đơn nghỉ phép chờ duyệt',
      value: kpis.pendingLeaveRequestsCount,
      unit: 'đơn',
      icon: CalendarClock,
      accent: 'text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800',
    },
  ];

  return (
    <div className="space-y-4">
      {/* Filter Toolbar */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-3.5 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4 text-[#1976D2]" />
            <h3 className="text-sm font-bold text-[#263445] dark:text-white">
              Bộ lọc Tổng quan Chấm công &amp; Phép năm
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigateSubmenu('attendance-monthly')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold transition-colors cursor-pointer"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>Mở bảng công T{month}/{year}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onNavigateSubmenu('attendance-leave-requests')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-xs font-semibold text-[#263445] dark:text-slate-200 transition-colors cursor-pointer"
            >
              <ClipboardList className="w-3.5 h-3.5 text-[#1976D2]" />
              <span>Lịch đăng ký nghỉ ({kpis.pendingLeaveRequestsCount})</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
          <div>
            <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400 mb-1">
              Năm
            </label>
            <select
              value={year}
              onChange={(e) => onChangePeriod(Number(e.target.value), month)}
              className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-[#263445] dark:text-slate-100"
            >
              {[year - 1, year, year + 1].map((y) => (
                <option key={y} value={y}>
                  Năm {y}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400 mb-1">
              Tháng
            </label>
            <select
              value={month}
              onChange={(e) => onChangePeriod(year, Number(e.target.value))}
              className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-[#263445] dark:text-slate-100"
            >
              {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                <option key={m} value={m}>
                  Tháng {m}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400 mb-1">
              Khoa / Phòng
            </label>
            <select
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
              className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-[#263445] dark:text-slate-100"
            >
              <option value="ALL">Tất cả phòng/bộ phận</option>
              {departments.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400 mb-1">
              Nhóm nhân viên
            </label>
            <select
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value)}
              className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-[#263445] dark:text-slate-100"
            >
              <option value="ALL">Tất cả nhóm</option>
              <option value="Bác sĩ">Bác sĩ</option>
              <option value="Kỹ thuật viên">Kỹ thuật viên</option>
              <option value="Quản lý">Quản lý</option>
              <option value="Điều dưỡng / Khác">Điều dưỡng / Khác</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-[#718096] dark:text-slate-400 mb-1">
              Trạng thái chấm công
            </label>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
              className="w-full h-9 px-2.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-[#263445] dark:text-slate-100"
            >
              <option value="ALL">Tất cả trạng thái</option>
              <option value="completed">Đã hoàn thành (&ge; 85%)</option>
              <option value="in_progress">Đang chấm dở</option>
              <option value="unstarted">Chưa chấm công</option>
            </select>
          </div>
        </div>
      </div>

      {/* 8 KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {kpiCards.map((card) => {
          const Icon = card.icon;
          return (
            <div
              key={card.label}
              className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-3.5 shadow-2xs flex items-start justify-between gap-2"
            >
              <div className="min-w-0">
                <p className="text-[11px] font-semibold text-[#718096] dark:text-slate-400 truncate">
                  {card.label}
                </p>
                <div className="flex items-baseline gap-1.5 mt-1">
                  <span className="text-xl sm:text-2xl font-bold text-[#263445] dark:text-white tabular-nums">
                    {card.value}
                  </span>
                  <span className="text-[11px] text-[#718096] dark:text-slate-400 truncate">
                    {card.unit}
                  </span>
                </div>
              </div>
              <div className={`w-9 h-9 rounded-lg border flex items-center justify-center shrink-0 ${card.accent}`}>
                <Icon className="w-4 h-4" />
              </div>
            </div>
          );
        })}
      </div>

      {/* Charts Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Monthly Attendance Overview Across Year */}
        <div className="lg:col-span-2 bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between gap-2 mb-3">
            <div>
              <h4 className="text-sm font-bold text-[#263445] dark:text-white flex items-center gap-1.5">
                <TrendingUp className="w-4 h-4 text-[#1976D2]" />
                <span>Diễn biến Ngày công &amp; Nghỉ phép theo tháng ({year})</span>
              </h4>
              <p className="text-[11px] text-[#718096] dark:text-slate-400">
                Tổng hợp từ dữ liệu chấm công lưu trên hệ thống
              </p>
            </div>
          </div>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={monthlyTrendData} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="Ngày công" fill="#1976D2" radius={[3, 3, 0, 0]} />
                <Bar dataKey="Nghỉ phép" fill="#10B981" radius={[3, 3, 0, 0]} />
                <Bar dataKey="Không lương" fill="#F43F5E" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Annual Leave Usage vs Remaining */}
        <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs">
          <h4 className="text-sm font-bold text-[#263445] dark:text-white mb-1">
            Cơ cấu Phép năm {year}
          </h4>
          <p className="text-[11px] text-[#718096] dark:text-slate-400 mb-3">
            Đã trừ trùng lặp giữa đơn duyệt &amp; bảng công
          </p>
          {leaveBalanceChartData.length === 0 ? (
            <div className="h-56 flex items-center justify-center text-xs text-[#718096]">
              Chưa có dữ liệu phép năm
            </div>
          ) : (
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={leaveBalanceChartData}
                    dataKey="value"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius={48}
                    outerRadius={76}
                    paddingAngle={2}
                  >
                    {leaveBalanceChartData.map((entry) => (
                      <Cell key={entry.name} fill={entry.color} />
                    ))}
                  </Pie>
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      {/* Department Comparison + Completion Table */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs">
          <h4 className="text-sm font-bold text-[#263445] dark:text-white mb-1">
            So sánh Công theo Phòng / Bộ phận (T{month}/{year})
          </h4>
          <p className="text-[11px] text-[#718096] dark:text-slate-400 mb-3">
            Tổng số ngày công và nghỉ phép theo phòng trực thuộc
          </p>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={departmentComparisonData}
                layout="vertical"
                margin={{ top: 4, right: 16, left: 20, bottom: 0 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" horizontal={false} />
                <XAxis type="number" tick={{ fontSize: 11 }} />
                <YAxis type="category" dataKey="name" width={110} tick={{ fontSize: 11 }} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="Ngày công" fill="#1976D2" radius={[0, 3, 3, 0]} />
                <Bar dataKey="Nghỉ phép" fill="#10B981" radius={[0, 3, 3, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-4 shadow-2xs flex flex-col">
          <div className="flex items-center justify-between gap-2 mb-3">
            <div>
              <h4 className="text-sm font-bold text-[#263445] dark:text-white">
                Tiến độ hoàn thành chấm công T{month}/{year}
              </h4>
              <p className="text-[11px] text-[#718096] dark:text-slate-400">
                Theo từng nhân sự trong bộ lọc ({filteredAnalytics.length} người)
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigateSubmenu('attendance-leave-balances')}
              className="text-xs font-semibold text-[#1976D2] hover:underline cursor-pointer"
            >
              Xem TH phép &rarr;
            </button>
          </div>

          <div className="flex-1 max-h-64 overflow-y-auto divide-y divide-[#DFE7F0] dark:divide-slate-700/70">
            {filteredAnalytics.map((row) => (
              <div
                key={row.staff.userId}
                className="py-2 flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <p className="font-semibold text-[#263445] dark:text-slate-100 truncate">
                    {row.staff.fullName}
                  </p>
                  <p className="text-[11px] text-[#718096] dark:text-slate-400 truncate">
                    {row.dept} · Công: <strong className="tabular-nums">{row.monthSum.workDays}</strong> · Phép còn: <strong className="tabular-nums">{row.leaveSum.remainingLeave}</strong>
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <div className="w-20 h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full rounded-full ${
                        row.completionStatus === 'completed'
                          ? 'bg-emerald-500'
                          : row.completionStatus === 'in_progress'
                            ? 'bg-amber-500'
                            : 'bg-slate-300 dark:bg-slate-700'
                      }`}
                      style={{ width: `${Math.min(100, row.monthSum.completionRate)}%` }}
                    />
                  </div>
                  <span className="text-[11px] font-mono tabular-nums w-11 text-right text-[#263445] dark:text-slate-300">
                    {row.monthSum.filledDaysCount}/{daysInMonth}
                  </span>
                </div>
              </div>
            ))}
            {filteredAnalytics.length === 0 && (
              <div className="py-8 text-center text-xs text-[#718096]">
                Không có nhân sự phù hợp bộ lọc.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
