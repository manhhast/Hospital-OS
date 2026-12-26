import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Calendar,
  CalendarCheck,
  CalendarDays,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  Eraser,
  ExternalLink,
  EyeOff,
  FileSpreadsheet,
  FileText,
  Filter,
  Loader2,
  Pencil,
  Printer,
  Redo2,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  SearchCheck,
  Settings2,
  Undo2,
  UploadCloud,
  UserCheck,
  UserMinus,
  Users,
  X,
} from 'lucide-react';
import type { AttendanceLeaveRequest } from '../../types/attendance';
import type { LeaveRequest } from '../../types/hospital';
import type {
  WeeklyRosterConfigState,
  WeeklyRosterDayColumn,
  WeeklyRosterEmployeeRow,
  WeeklyRosterParsedSheet,
  WeeklyRosterSubmitPayload,
} from '../../types/weeklyRoster';
import {
  buildFillRemainingWeekXPayloads,
  buildGoogleSyncPayloads,
  computeDailyRosterHeadcounts,
  computeEmployeeRosterTotals,
  filterEmployeesForSyncDepartment,
  filterWeeklyRosterEmployees,
  formatWeeklyRosterSheetName,
  getDefaultWeekNumberForMonth,
  getRosterBadgeDisplay,
  normalizeRosterShiftCode,
  resolveDefaultClsDepartmentValue,
  resolveWeeklyRosterInputCode,
  splitMonthIntoWeeks,
  WEEKLY_ROSTER_SPREADSHEET_URL,
  WEEKLY_ROSTER_SYMBOLS,
} from '../../utils/weeklyRosterEngine';
import {
  parseExcelClipboardMatrix,
  serializeMatrixToExcelTsv,
} from '../../utils/attendanceEngine';
import { weeklyRosterService } from '../../services/weeklyRosterService';
import { storageService } from '../../services/storageService';
import { attendanceService } from '../../services/attendanceService';
import {
  buildClsBatchSubmitPayloads,
  buildClsLeaveReviewIndex,
  collectMonthLeaveEntries,
  isClsDepartment,
  normalizeClsMatchName,
  type ClsLeaveReviewItem,
} from '../../utils/weeklyRosterLeaveSync';
import {
  exportWeeklyRosterToCsv,
  exportWeeklyRosterToPdf,
  exportWeeklyRosterToXlsx,
} from '../../utils/weeklyRosterExport';
import { WeeklyRosterRegistrationModal } from './WeeklyRosterRegistrationModal';
import { WeeklyRosterSettingsModal } from './WeeklyRosterSettingsModal';
import { WeeklyRosterLeaveReviewModal } from './WeeklyRosterLeaveReviewModal';

interface WeeklyRosterViewProps {
  onShowToast?: (
    title: string,
    message: string,
    type: 'success' | 'error' | 'warning' | 'info'
  ) => void;
}

interface RosterCellCoord {
  rowIdx: number;
  colIdx: number;
}

interface PendingRosterCellChange {
  employeeName: string;
  department?: string;
  day: string;
  prevCode: string;
  nextCode: string;
}

interface PendingRosterNoteChange {
  employeeName: string;
  department?: string;
  prevNote: string;
  nextNote: string;
}

function makeRosterEmpKey(employeeName: string, department?: string): string {
  const normDept = normalizeClsMatchName(department || '');
  const normName = normalizeClsMatchName(employeeName);
  return normDept ? `${normDept}::${normName}` : normName;
}

const MONTH_OPTIONS = Array.from({ length: 12 }, (_, idx) => ({
  value: idx + 1,
  label: `Tháng ${String(idx + 1).padStart(2, '0')}`,
}));

const QUICK_MARK_CODES = [
  'X',
  '0',
  'S',
  'C',
  'P',
  'H',
  'T',
  'NB',
  'TS',
  'S/NB',
  'C/NB',
  'S/P',
  'C/P',
  'Ô',
  'KL',
] as const;

export const WeeklyRosterView: React.FC<WeeklyRosterViewProps> = ({ onShowToast }) => {
  const now = useMemo(() => new Date(), []);
  const [selectedYear, setSelectedYear] = useState<number>(now.getFullYear());
  const [selectedMonth, setSelectedMonth] = useState<number>(now.getMonth() + 1);
  const [selectedWeekNumber, setSelectedWeekNumber] = useState<number>(() =>
    getDefaultWeekNumberForMonth(now.getFullYear(), now.getMonth() + 1, now)
  );
  const [viewMode, setViewMode] = useState<'weekly' | 'monthly'>('weekly');
  const [showLegend, setShowLegend] = useState<boolean>(false);

  // Filters
  const [departmentFilter, setDepartmentFilter] = useState<string>('ALL');
  const [specialtyFilter, setSpecialtyFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Data state
  const [sheetData, setSheetData] = useState<WeeklyRosterParsedSheet | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sourceMode, setSourceMode] = useState<'backend' | 'direct_gviz'>('backend');
  const [config, setConfig] = useState<WeeklyRosterConfigState>({
    hasAppsScriptUrl: false,
    appsScriptUrl: '',
    canEditConfig: false,
  });

  // Leave registration cross-check data
  const [hrLeaveRequests, setHrLeaveRequests] = useState<LeaveRequest[]>(() =>
    storageService.getLeaveRequests()
  );
  const [attendanceLeaveRequests, setAttendanceLeaveRequests] = useState<
    AttendanceLeaveRequest[]
  >([]);

  // Spreadsheet-style inline editing & draft queue
  const [draftEdits, setDraftEdits] = useState<Record<string, PendingRosterCellChange>>({});
  const [draftNotes, setDraftNotes] = useState<Record<string, PendingRosterNoteChange>>({});
  const [undoStack, setUndoStack] = useState<PendingRosterCellChange[][]>([]);
  const [redoStack, setRedoStack] = useState<PendingRosterCellChange[][]>([]);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [isFillingRemainingX, setIsFillingRemainingX] = useState<boolean>(false);
  const [isResetConfirmOpen, setIsResetConfirmOpen] = useState<boolean>(false);
  const [isResetting, setIsResetting] = useState<boolean>(false);
  const [syncDepartment, setSyncDepartment] = useState<string>('CLS');
  const [syncingGoogleScope, setSyncingGoogleScope] = useState<'week' | 'month' | null>(null);

  // Cell Selection & Inline Input State
  const [anchorCell, setAnchorCell] = useState<RosterCellCoord | null>(null);
  const [focusCell, setFocusCell] = useState<RosterCellCoord | null>(null);
  const [isDraggingSelection, setIsDraggingSelection] = useState<boolean>(false);
  const [editingCell, setEditingCell] = useState<RosterCellCoord | null>(null);
  const [editingText, setEditingText] = useState<string>('');
  const [editingNoteEmpKey, setEditingNoteEmpKey] = useState<string | null>(null);
  const [editingNoteText, setEditingNoteText] = useState<string>('');

  // Modals & Menus
  const [isRegisterModalOpen, setIsRegisterModalOpen] = useState<boolean>(false);
  const [registerTargetEmployee, setRegisterTargetEmployee] = useState<string>('');
  const [registerTargetDepartment, setRegisterTargetDepartment] = useState<string>('ALL');
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const [isLeaveReviewOpen, setIsLeaveReviewOpen] = useState<boolean>(false);
  const [isPasteModalOpen, setIsPasteModalOpen] = useState<boolean>(false);
  const [pasteModalText, setPasteModalText] = useState<string>('');
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);

  const exportMenuRef = useRef<HTMLDivElement>(null);
  const gridContainerRef = useRef<HTMLDivElement>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const isSavingRef = useRef<boolean>(false);
  const skipNoteBlurRef = useRef<boolean>(false);
  const dragStartPointRef = useRef<{ x: number; y: number } | null>(null);

  const activeSheetName = useMemo(
    () => formatWeeklyRosterSheetName(selectedYear, selectedMonth),
    [selectedYear, selectedMonth]
  );

  const yearOptions = useMemo(() => {
    const base = now.getFullYear();
    return [base - 1, base, base + 1];
  }, [now]);

  const monthWeeks = useMemo(
    () => splitMonthIntoWeeks(selectedYear, selectedMonth),
    [selectedYear, selectedMonth]
  );

  const activeWeek = useMemo(() => {
    return (
      monthWeeks.find((w) => w.weekNumber === selectedWeekNumber) ||
      monthWeeks[0] ||
      null
    );
  }, [monthWeeks, selectedWeekNumber]);

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) {
        setIsLoading(true);
      }
      setLoadError(null);
      try {
        const [sheetRes, cfgRes, attBootstrap] = await Promise.all([
          weeklyRosterService.fetchSheet({
            year: selectedYear,
            month: selectedMonth,
            sheetName: activeSheetName,
          }),
          weeklyRosterService.fetchConfig(),
          attendanceService.fetchBootstrap(selectedYear, selectedMonth).catch(() => null),
        ]);
        setSheetData(sheetRes.sheet);
        setSourceMode(sheetRes.sourceMode);
        setConfig({
          ...cfgRes,
          hasAppsScriptUrl: cfgRes.hasAppsScriptUrl || sheetRes.hasAppsScriptUrl,
        });
        setHrLeaveRequests(storageService.getLeaveRequests());
        setAttendanceLeaveRequests(attBootstrap?.leaveRequests || []);
      } catch (err) {
        const msg =
          (err as Error)?.message ||
          `Không thể tải dữ liệu từ Google Sheet (${activeSheetName}).`;
        setLoadError(msg);
      } finally {
        setIsLoading(false);
      }
    },
    [selectedYear, selectedMonth, activeSheetName]
  );

  useEffect(() => {
    setDraftEdits({});
    setDraftNotes({});
    setUndoStack([]);
    setRedoStack([]);
    setAnchorCell(null);
    setFocusCell(null);
    setEditingCell(null);
    setEditingNoteEmpKey(null);
    setSaveState('idle');
    void loadData(false);
  }, [loadData]);

  useEffect(() => {
    const unsubscribe = storageService.subscribe(() => {
      setHrLeaveRequests(storageService.getLeaveRequests());
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    const stopDrag = () => {
      setIsDraggingSelection(false);
      dragStartPointRef.current = null;
    };
    window.addEventListener('mouseup', stopDrag);
    window.addEventListener('blur', stopDrag);
    return () => {
      window.removeEventListener('mouseup', stopDrag);
      window.removeEventListener('blur', stopDrag);
    };
  }, []);

  // Reset selection when switching view mode or week
  useEffect(() => {
    setAnchorCell(null);
    setFocusCell(null);
    setEditingCell(null);
    setEditingNoteEmpKey(null);
  }, [viewMode, selectedWeekNumber]);

  // Keep Google sync department aligned with sheet's CLS name by default
  useEffect(() => {
    if (!sheetData?.departments || sheetData.departments.length === 0) return;
    setSyncDepartment((prev) => {
      if (prev === 'ALL') return prev;
      if (sheetData.departments.includes(prev)) return prev;
      return resolveDefaultClsDepartmentValue(sheetData.departments);
    });
  }, [sheetData?.departments]);

  const handleMonthYearChange = (nextYear: number, nextMonth: number) => {
    setSelectedYear(nextYear);
    setSelectedMonth(nextMonth);
    setSelectedWeekNumber(getDefaultWeekNumberForMonth(nextYear, nextMonth, new Date()));
  };

  // Close export dropdown on outside click
  useEffect(() => {
    if (!isExportMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setIsExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [isExportMenuOpen]);

  // Merge server sheet data with pending inline drafts (keyed by department::name to prevent duplicates colliding)
  const serverEmployeeMap = useMemo(() => {
    const map = new Map<string, WeeklyRosterEmployeeRow>();
    if (!sheetData) return map;
    for (const emp of sheetData.employees) {
      map.set(makeRosterEmpKey(emp.fullName, emp.department), emp);
      const nameOnly = normalizeClsMatchName(emp.fullName);
      if (!map.has(nameOnly)) map.set(nameOnly, emp);
    }
    return map;
  }, [sheetData]);

  const mergedEmployees = useMemo(() => {
    if (!sheetData) return [];
    const draftEntries = Object.values(draftEdits) as PendingRosterCellChange[];
    const hasDraftNotes = Object.keys(draftNotes).length > 0;
    if (draftEntries.length === 0 && !hasDraftNotes) {
      return sheetData.employees;
    }

    const editsByEmpKey = new Map<string, PendingRosterCellChange[]>();
    for (const item of draftEntries) {
      const empKey = makeRosterEmpKey(item.employeeName, item.department);
      const bucket = editsByEmpKey.get(empKey);
      if (bucket) bucket.push(item);
      else editsByEmpKey.set(empKey, [item]);
    }

    return sheetData.employees.map((emp) => {
      const empKey = makeRosterEmpKey(emp.fullName, emp.department);
      const cellEdits = editsByEmpKey.get(empKey);
      const noteDraft = draftNotes[empKey];
      if (!cellEdits && !noteDraft) return emp;

      const baseDays = emp.originalDays ?? emp.days;
      const baseNote = emp.originalNote !== undefined ? emp.originalNote : emp.note;
      const nextDays = { ...emp.days };
      if (cellEdits) {
        for (const ch of cellEdits) {
          if (ch.nextCode) nextDays[ch.day] = ch.nextCode;
          else delete nextDays[ch.day];
        }
      }

      const dayKeySet = new Set([...Object.keys(baseDays), ...Object.keys(nextDays)]);
      const modifiedDays: string[] = [];
      dayKeySet.forEach((dayKey) => {
        if (
          normalizeRosterShiftCode(baseDays[dayKey] || '') !==
          normalizeRosterShiftCode(nextDays[dayKey] || '')
        ) {
          modifiedDays.push(dayKey);
        }
      });
      modifiedDays.sort();

      const nextNote = noteDraft ? noteDraft.nextNote : emp.note;
      const modifiedNote = nextNote.trim() !== (baseNote || '').trim();
      const totals = computeEmployeeRosterTotals(nextDays);
      return {
        ...emp,
        days: nextDays,
        originalDays: baseDays,
        originalNote: baseNote,
        modifiedDays,
        modifiedNote,
        totalWorkDays: totals.totalWorkDays,
        totalLeaveDays: totals.totalLeaveDays,
        note: nextNote,
        hasLocalPending: true,
      };
    });
  }, [sheetData, draftEdits, draftNotes]);

  const filteredEmployees = useMemo(() => {
    return filterWeeklyRosterEmployees(mergedEmployees, {
      department: departmentFilter,
      specialty: specialtyFilter,
      searchQuery,
    });
  }, [mergedEmployees, departmentFilter, specialtyFilter, searchQuery]);

  // Ordered editable days for the active view (Weekly = up to 7 in-month days, Monthly = 28..31 days)
  const activeGridDays: WeeklyRosterDayColumn[] = useMemo(() => {
    if (viewMode === 'weekly') {
      return activeWeek?.inMonthDays || [];
    }
    return sheetData?.dayColumns || [];
  }, [viewMode, activeWeek, sheetData]);

  const colIdxByDay = useMemo(() => {
    const map = new Map<string, number>();
    activeGridDays.forEach((d, idx) => map.set(d.day, idx));
    return map;
  }, [activeGridDays]);

  const weeklyHeadcounts = useMemo(() => {
    if (!activeWeek) return [];
    return computeDailyRosterHeadcounts(filteredEmployees, activeWeek.inMonthDays);
  }, [filteredEmployees, activeWeek]);

  const headcountByDayMap = useMemo(() => {
    const map = new Map<string, (typeof weeklyHeadcounts)[number]>();
    for (const hc of weeklyHeadcounts) {
      map.set(hc.day, hc);
    }
    return map;
  }, [weeklyHeadcounts]);

  const weekSummaryTotals = useMemo(() => {
    const totalDays = weeklyHeadcounts.length || 1;
    const sumWorking = weeklyHeadcounts.reduce((acc, d) => acc + d.workingCount, 0);
    const sumAbsent = weeklyHeadcounts.reduce((acc, d) => acc + d.absentCount, 0);
    const pendingSyncCount = filteredEmployees.filter(
      (e) =>
        e.hasLocalPending ||
        (e.modifiedDays && e.modifiedDays.length > 0) ||
        Boolean(e.modifiedNote)
    ).length;
    return {
      totalStaff: filteredEmployees.length,
      avgWorkingPerDay: Math.round((sumWorking / totalDays) * 10) / 10,
      avgAbsentPerDay: Math.round((sumAbsent / totalDays) * 10) / 10,
      pendingSyncCount,
    };
  }, [weeklyHeadcounts, filteredEmployees]);

  // Total modified cells + notes across the sheet (for Reset button & legend counter)
  const totalModifiedCellsCount = useMemo(() => {
    let count = 0;
    for (const emp of mergedEmployees) {
      count += emp.modifiedDays?.length || 0;
      if (emp.modifiedNote) count += 1;
    }
    return count;
  }, [mergedEmployees]);

  const hasAnySheetModifications =
    totalModifiedCellsCount > 0 ||
    mergedEmployees.some((e) => e.hasLocalPending) ||
    Object.keys(draftEdits).length > 0 ||
    Object.keys(draftNotes).length > 0;

  // Empty slots count in current active week ONLY for CLS department staff
  const emptyWeekCellsCount = useMemo(() => {
    if (!activeWeek) return 0;
    let count = 0;
    for (const emp of filteredEmployees) {
      if (!isClsDepartment(emp.department)) continue;
      for (const dayCol of activeWeek.inMonthDays) {
        if (!normalizeRosterShiftCode(emp.days[dayCol.day] || '')) {
          count += 1;
        }
      }
    }
    return count;
  }, [filteredEmployees, activeWeek]);

  // Target department & employees for Google Sheet sync (defaults to CLS)
  const syncDepartmentOptions = useMemo(() => {
    const rawDepts = sheetData?.departments || [];
    const clsDept = resolveDefaultClsDepartmentValue(rawDepts);
    const seen = new Set<string>();
    const list: Array<{ value: string; label: string }> = [];

    const addOption = (value: string) => {
      if (!value || seen.has(value)) return;
      seen.add(value);
      const label = isClsDepartment(value)
        ? value.toUpperCase() === 'CLS'
          ? 'CLS (Cận Lâm Sàng)'
          : `${value} (Cận Lâm Sàng)`
        : value;
      list.push({ value, label });
    };

    addOption(clsDept);
    for (const dept of rawDepts) {
      addOption(dept);
    }
    return list;
  }, [sheetData?.departments]);

  const syncTargetEmployees = useMemo(
    () => filterEmployeesForSyncDepartment(mergedEmployees, syncDepartment),
    [mergedEmployees, syncDepartment]
  );

  const syncDepartmentLabel = useMemo(() => {
    if (syncDepartment === 'ALL') return 'Tất cả khoa/phòng';
    const matched = syncDepartmentOptions.find((o) => o.value === syncDepartment);
    return matched?.label || syncDepartment;
  }, [syncDepartment, syncDepartmentOptions]);

  // CLS Leave Cross-Check Index
  const clsLeaveIndex = useMemo(() => {
    if (!sheetData) {
      return {
        cellMap: new Map<string, ClsLeaveReviewItem>(),
        reviewItems: [] as ClsLeaveReviewItem[],
        unmarkedApprovedCount: 0,
        totalMatchedDays: 0,
      };
    }
    const entries = collectMonthLeaveEntries({
      year: selectedYear,
      month: selectedMonth,
      hrLeaveRequests,
      attendanceLeaveRequests,
    });
    return buildClsLeaveReviewIndex({
      year: selectedYear,
      month: selectedMonth,
      employees: mergedEmployees,
      leaveEntries: entries,
    });
  }, [sheetData, mergedEmployees, selectedYear, selectedMonth, hrLeaveRequests, attendanceLeaveRequests]);

  const scopedClsReviewItems = useMemo(() => {
    if (viewMode === 'weekly' && activeWeek) {
      const weekDaySet = new Set(activeWeek.inMonthDays.map((d) => d.day));
      return clsLeaveIndex.reviewItems.filter((item) => weekDaySet.has(item.day));
    }
    return clsLeaveIndex.reviewItems;
  }, [clsLeaveIndex.reviewItems, viewMode, activeWeek]);

  const scopedClsNeedsReviewCount = useMemo(
    () => scopedClsReviewItems.filter((i) => i.needsReview).length,
    [scopedClsReviewItems]
  );

  const clsLeaveCountByEmployeeKey = useMemo(() => {
    const map = new Map<string, { total: number; unmarked: number }>();
    for (const item of scopedClsReviewItems) {
      const empKey = normalizeClsMatchName(item.employee.fullName);
      const cur = map.get(empKey) || { total: 0, unmarked: 0 };
      cur.total += 1;
      if (item.needsReview) cur.unmarked += 1;
      map.set(empKey, cur);
    }
    return map;
  }, [scopedClsReviewItems]);

  // Selection Bounds
  const selectedBounds = useMemo(() => {
    if (!anchorCell) return null;
    const end = focusCell || anchorCell;
    return {
      minRow: Math.min(anchorCell.rowIdx, end.rowIdx),
      maxRow: Math.max(anchorCell.rowIdx, end.rowIdx),
      minCol: Math.min(anchorCell.colIdx, end.colIdx),
      maxCol: Math.max(anchorCell.colIdx, end.colIdx),
    };
  }, [anchorCell, focusCell]);

  const isCellSelected = (rowIdx: number, colIdx: number) => {
    if (!selectedBounds) return false;
    return (
      rowIdx >= selectedBounds.minRow &&
      rowIdx <= selectedBounds.maxRow &&
      colIdx >= selectedBounds.minCol &&
      colIdx <= selectedBounds.maxCol
    );
  };

  const selectedCoordLabel = useMemo(() => {
    if (!anchorCell) return '';
    const emp = filteredEmployees[anchorCell.rowIdx];
    const dayCol = activeGridDays[anchorCell.colIdx];
    if (!emp || !dayCol) return '';
    return `${emp.fullName} · ${dayCol.weekdayLabel} (${dayCol.dateShort})`;
  }, [anchorCell, filteredEmployees, activeGridDays]);

  const draftCount = Object.keys(draftEdits).length + Object.keys(draftNotes).length;

  // Flush staged drafts (cell edits + note edits) via batch endpoint
  const flushSaveDrafts = useCallback(async () => {
    if (isSavingRef.current) return;
    const cellEntries = Object.values(draftEdits) as PendingRosterCellChange[];
    const noteEntries = Object.values(draftNotes) as PendingRosterNoteChange[];
    if (cellEntries.length === 0 && noteEntries.length === 0) return;

    const grouped = new Map<
      string,
      { employeeName: string; department?: string; updates: Array<{ day: string; code: string }>; note?: string }
    >();

    for (const c of cellEntries) {
      const empKey = makeRosterEmpKey(c.employeeName, c.department);
      let entry = grouped.get(empKey);
      if (!entry) {
        entry = { employeeName: c.employeeName, department: c.department, updates: [] };
        grouped.set(empKey, entry);
      }
      entry.updates.push({ day: c.day, code: c.nextCode });
    }

    for (const n of noteEntries) {
      const empKey = makeRosterEmpKey(n.employeeName, n.department);
      let entry = grouped.get(empKey);
      if (!entry) {
        // Backend validateSubmitPayload requires at least 1 day update; keep day '01' existing code
        const existingEmp = serverEmployeeMap.get(empKey);
        const fallbackDay = activeGridDays[0]?.day || '01';
        const fallbackCode = normalizeRosterShiftCode(existingEmp?.days[fallbackDay] || '');
        entry = {
          employeeName: n.employeeName,
          department: n.department,
          updates: [{ day: fallbackDay, code: fallbackCode }],
        };
        grouped.set(empKey, entry);
      }
      entry.note = n.nextNote;
    }

    const payloads: WeeklyRosterSubmitPayload[] = Array.from(grouped.values()).map((g) => ({
      sheetName: activeSheetName,
      employeeName: g.employeeName,
      ...(g.department ? { department: g.department } : {}),
      updates: g.updates,
      ...(g.note !== undefined ? { note: g.note } : {}),
    }));

    isSavingRef.current = true;
    setSaveState('saving');
    try {
      await weeklyRosterService.submitBatchRegistrations(payloads);
      setDraftEdits({});
      setDraftNotes({});
      setSaveState('saved');
      await loadData(true);
    } catch (err) {
      setSaveState('error');
      onShowToast?.(
        'Lỗi lưu lịch làm việc',
        (err as Error)?.message || 'Không thể lưu các ô vừa chỉnh sửa.',
        'error'
      );
    } finally {
      isSavingRef.current = false;
    }
  }, [
    draftEdits,
    draftNotes,
    serverEmployeeMap,
    activeGridDays,
    activeSheetName,
    loadData,
    onShowToast,
  ]);

  // Auto-save inline edits after short debounce (like Bảng chấm công)
  useEffect(() => {
    if (draftCount === 0 || saveState === 'error' || saveState === 'saving') return;
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
    }
    autoSaveTimerRef.current = window.setTimeout(() => {
      void flushSaveDrafts();
    }, 950);
    return () => {
      if (autoSaveTimerRef.current) window.clearTimeout(autoSaveTimerRef.current);
    };
  }, [draftCount, saveState, flushSaveDrafts]);

  // Stage cell changes into draft state + undo stack
  const stageCellChanges = useCallback(
    (batch: Array<{ employeeName: string; department?: string; day: string; nextCode: string }>) => {
      if (batch.length === 0) return;
      const undoEntries: PendingRosterCellChange[] = [];

      setDraftEdits((prev) => {
        const next = { ...prev };
        for (const item of batch) {
          const empKey = makeRosterEmpKey(item.employeeName, item.department);
          const cellKey = `${empKey}::${item.day}`;
          const serverCode = normalizeRosterShiftCode(
            serverEmployeeMap.get(empKey)?.days[item.day] || ''
          );
          const currentVal = next[cellKey] ? next[cellKey].nextCode : serverCode;
          const normNext = normalizeRosterShiftCode(item.nextCode);
          if (currentVal === normNext) continue;

          undoEntries.push({
            employeeName: item.employeeName,
            department: item.department,
            day: item.day,
            prevCode: currentVal,
            nextCode: normNext,
          });

          if (normNext === serverCode) {
            delete next[cellKey];
          } else {
            next[cellKey] = {
              employeeName: item.employeeName,
              department: item.department,
              day: item.day,
              prevCode: serverCode,
              nextCode: normNext,
            };
          }
        }
        return next;
      });

      if (undoEntries.length > 0) {
        setUndoStack((prev) => [...prev.slice(-29), undoEntries]);
        setRedoStack([]);
        setSaveState('idle');
      }
    },
    [serverEmployeeMap]
  );

  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) return;
    const lastBatch = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, lastBatch]);

    setDraftEdits((prev) => {
      const next = { ...prev };
      for (const item of lastBatch) {
        const empKey = makeRosterEmpKey(item.employeeName, item.department);
        const cellKey = `${empKey}::${item.day}`;
        const serverCode = normalizeRosterShiftCode(
          serverEmployeeMap.get(empKey)?.days[item.day] || ''
        );
        if (item.prevCode === serverCode) {
          delete next[cellKey];
        } else {
          next[cellKey] = {
            employeeName: item.employeeName,
            department: item.department,
            day: item.day,
            prevCode: serverCode,
            nextCode: item.prevCode,
          };
        }
      }
      return next;
    });
    setSaveState('idle');
  }, [undoStack, serverEmployeeMap]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) return;
    const nextBatch = redoStack[redoStack.length - 1];
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, nextBatch]);

    setDraftEdits((prev) => {
      const next = { ...prev };
      for (const item of nextBatch) {
        const empKey = makeRosterEmpKey(item.employeeName, item.department);
        const cellKey = `${empKey}::${item.day}`;
        const serverCode = normalizeRosterShiftCode(
          serverEmployeeMap.get(empKey)?.days[item.day] || ''
        );
        if (item.nextCode === serverCode) {
          delete next[cellKey];
        } else {
          next[cellKey] = {
            employeeName: item.employeeName,
            department: item.department,
            day: item.day,
            prevCode: serverCode,
            nextCode: item.nextCode,
          };
        }
      }
      return next;
    });
    setSaveState('idle');
  }, [redoStack, serverEmployeeMap]);

  const commitInlineEdit = useCallback(
    (coord: RosterCellCoord, rawValue: string) => {
      setEditingCell(null);
      const emp = filteredEmployees[coord.rowIdx];
      const dayCol = activeGridDays[coord.colIdx];
      if (!emp || !dayCol) return;

      const resolved = resolveWeeklyRosterInputCode(rawValue);
      if (!resolved.valid) {
        onShowToast?.(
          'Ký hiệu chưa hợp lệ',
          `Mã "${resolved.code}" không nằm trong 14 ký hiệu lịch làm việc chuẩn (X, 0, S, C, P, H, T, NB, TS, S/NB, C/NB, S/P, C/P, Ô, KL).`,
          'warning'
        );
        return;
      }

      stageCellChanges([
        {
          employeeName: emp.fullName,
          department: emp.department,
          day: dayCol.day,
          nextCode: resolved.code,
        },
      ]);
    },
    [filteredEmployees, activeGridDays, stageCellChanges, onShowToast]
  );

  const commitInlineNote = useCallback(
    (emp: WeeklyRosterEmployeeRow, rawText: string) => {
      setEditingNoteEmpKey(null);
      const cleaned = rawText.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 500);
      const empKey = makeRosterEmpKey(emp.fullName, emp.department);
      const serverNote = (serverEmployeeMap.get(empKey)?.note || '').trim();
      if (cleaned === (emp.note || '').trim()) return;

      setDraftNotes((prev) => {
        const next = { ...prev };
        if (cleaned === serverNote) {
          delete next[empKey];
        } else {
          next[empKey] = {
            employeeName: emp.fullName,
            department: emp.department,
            prevNote: serverNote,
            nextNote: cleaned,
          };
        }
        return next;
      });
      setSaveState('idle');
    },
    [serverEmployeeMap]
  );

  const handleStampCodeOnSelection = useCallback(
    (code: string) => {
      if (!selectedBounds) {
        onShowToast?.('Chưa chọn ô', 'Hãy nhấp chọn ít nhất một ô ngày trên bảng.', 'info');
        return;
      }
      const batch: Array<{ employeeName: string; department?: string; day: string; nextCode: string }> = [];
      for (let r = selectedBounds.minRow; r <= selectedBounds.maxRow; r++) {
        const emp = filteredEmployees[r];
        if (!emp) continue;
        for (let c = selectedBounds.minCol; c <= selectedBounds.maxCol; c++) {
          const dayCol = activeGridDays[c];
          if (!dayCol) continue;
          batch.push({
            employeeName: emp.fullName,
            department: emp.department,
            day: dayCol.day,
            nextCode: code,
          });
        }
      }
      stageCellChanges(batch);
    },
    [selectedBounds, filteredEmployees, activeGridDays, stageCellChanges, onShowToast]
  );

  const handleCopySelection = useCallback(async () => {
    if (!selectedBounds) {
      onShowToast?.('Chưa chọn vùng ô', 'Hãy chọn một hoặc nhiều ô trước khi sao chép.', 'info');
      return;
    }
    const matrix: string[][] = [];
    for (let r = selectedBounds.minRow; r <= selectedBounds.maxRow; r++) {
      const emp = filteredEmployees[r];
      if (!emp) continue;
      const rowArr: string[] = [];
      for (let c = selectedBounds.minCol; c <= selectedBounds.maxCol; c++) {
        const dayCol = activeGridDays[c];
        rowArr.push(dayCol ? normalizeRosterShiftCode(emp.days[dayCol.day] || '') : '');
      }
      matrix.push(rowArr);
    }
    const tsv = serializeMatrixToExcelTsv(matrix);
    try {
      await navigator.clipboard.writeText(tsv);
      onShowToast?.(
        'Đã sao chép vùng lịch làm việc',
        `Đã chép ${matrix.length} hàng × ${matrix[0]?.length || 0} cột (tương thích Excel).`,
        'success'
      );
    } catch {
      onShowToast?.('Không thể truy cập clipboard', 'Trình duyệt chặn ghi clipboard.', 'warning');
    }
  }, [selectedBounds, filteredEmployees, activeGridDays, onShowToast]);

  const processRosterTsvPaste = useCallback(
    (rawText: string) => {
      const matrix = parseExcelClipboardMatrix(rawText);
      if (matrix.length === 0) {
        onShowToast?.('Clipboard trống', 'Không phát hiện dữ liệu hợp lệ để dán.', 'info');
        return;
      }

      const startRow = selectedBounds ? selectedBounds.minRow : 0;
      const startCol = selectedBounds ? selectedBounds.minCol : 0;
      const batch: Array<{ employeeName: string; department?: string; day: string; nextCode: string }> = [];
      const invalidCodes = new Set<string>();

      for (let rOff = 0; rOff < matrix.length; rOff++) {
        const targetRow = startRow + rOff;
        const emp = filteredEmployees[targetRow];
        if (!emp) continue;
        const rowVals = matrix[rOff];
        for (let cOff = 0; cOff < rowVals.length; cOff++) {
          const targetCol = startCol + cOff;
          const dayCol = activeGridDays[targetCol];
          if (!dayCol) continue;
          const resolved = resolveWeeklyRosterInputCode(rowVals[cOff]);
          if (!resolved.valid) {
            invalidCodes.add(resolved.code);
            continue;
          }
          batch.push({
            employeeName: emp.fullName,
            department: emp.department,
            day: dayCol.day,
            nextCode: resolved.code,
          });
        }
      }

      if (batch.length > 0) {
        stageCellChanges(batch);
      }

      if (invalidCodes.size > 0) {
        onShowToast?.(
          'Có mã không hợp lệ khi dán',
          `Đã bỏ qua mã không nằm trong danh mục chuẩn: ${Array.from(invalidCodes).join(', ')}`,
          'warning'
        );
      } else if (batch.length > 0) {
        onShowToast?.(
          'Đã dán dữ liệu vào bảng',
          `Đã cập nhật ${batch.length} ô (tự động lưu sau giây lát).`,
          'success'
        );
      } else {
        onShowToast?.('Không có thay đổi', 'Vùng dữ liệu dán trùng khớp hoặc nằm ngoài bảng.', 'info');
      }
    },
    [selectedBounds, filteredEmployees, activeGridDays, stageCellChanges, onShowToast]
  );

  const handleGridNativePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (editingCell || editingNoteEmpKey) return;
    const targetTag = (e.target as HTMLElement)?.tagName;
    if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') return;

    const text = e.clipboardData?.getData('text/plain');
    if (text !== undefined && text !== '') {
      e.preventDefault();
      processRosterTsvPaste(text);
    }
  };

  const handlePasteButtonClick = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const text = await navigator.clipboard.readText();
        if (text && text.trim()) {
          processRosterTsvPaste(text);
          return;
        }
      }
    } catch {
      // Fallback modal below
    }
    setPasteModalText('');
    setIsPasteModalOpen(true);
  };

  const handleGridKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!anchorCell || editingCell || editingNoteEmpKey) return;
    const targetTag = (e.target as HTMLElement)?.tagName;
    if (targetTag === 'INPUT' || targetTag === 'SELECT' || targetTag === 'TEXTAREA') return;

    const current = focusCell || anchorCell;
    const maxRow = Math.max(0, filteredEmployees.length - 1);
    const maxCol = Math.max(0, activeGridDays.length - 1);

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      void handleCopySelection();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) handleRedo();
      else handleUndo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      handleRedo();
      return;
    }

    const moveFocus = (nextRow: number, nextCol: number, keepAnchor = false) => {
      const clampedRow = Math.max(0, Math.min(maxRow, nextRow));
      const clampedCol = Math.max(0, Math.min(maxCol, nextCol));
      const nextCoord = { rowIdx: clampedRow, colIdx: clampedCol };
      if (!keepAnchor) setAnchorCell(nextCoord);
      setFocusCell(nextCoord);
    };

    switch (e.key) {
      case 'ArrowUp':
        e.preventDefault();
        moveFocus(current.rowIdx - 1, current.colIdx, e.shiftKey);
        return;
      case 'ArrowDown':
        e.preventDefault();
        moveFocus(current.rowIdx + 1, current.colIdx, e.shiftKey);
        return;
      case 'ArrowLeft':
        e.preventDefault();
        moveFocus(current.rowIdx, current.colIdx - 1, e.shiftKey);
        return;
      case 'ArrowRight':
        e.preventDefault();
        moveFocus(current.rowIdx, current.colIdx + 1, e.shiftKey);
        return;
      case 'Tab':
        e.preventDefault();
        if (e.shiftKey) {
          if (current.colIdx > 0) moveFocus(current.rowIdx, current.colIdx - 1);
          else if (current.rowIdx > 0) moveFocus(current.rowIdx - 1, maxCol);
        } else {
          if (current.colIdx < maxCol) moveFocus(current.rowIdx, current.colIdx + 1);
          else if (current.rowIdx < maxRow) moveFocus(current.rowIdx + 1, 0);
        }
        return;
      case 'Enter':
        e.preventDefault();
        {
          const emp = filteredEmployees[anchorCell.rowIdx];
          const dayCol = activeGridDays[anchorCell.colIdx];
          const val = emp && dayCol ? normalizeRosterShiftCode(emp.days[dayCol.day] || '') : '';
          setEditingCell(anchorCell);
          setEditingText(val);
        }
        return;
      case 'Delete':
      case 'Backspace':
        e.preventDefault();
        handleStampCodeOnSelection('');
        return;
      default:
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          setEditingCell(anchorCell);
          setEditingText(e.key);
        }
    }
  };

  // Auto-fill X for all remaining empty days in the current week (ONLY for CLS staff)
  const handleFillRemainingWeekX = async () => {
    if (!activeWeek || filteredEmployees.length === 0) return;

    const clsStaffCount = filteredEmployees.filter((e) => isClsDepartment(e.department)).length;
    if (clsStaffCount === 0) {
      onShowToast?.(
        'Không có nhân viên khoa CLS',
        'Tính năng điền X tự động chỉ áp dụng cho nhân viên trực thuộc khoa Cận Lâm Sàng (CLS).',
        'info'
      );
      return;
    }

    const { payloads, filledCellCount, affectedEmployeeCount } = buildFillRemainingWeekXPayloads({
      sheetName: activeSheetName,
      employees: filteredEmployees,
      week: activeWeek,
      onlyCls: true,
    });

    if (filledCellCount === 0) {
      onShowToast?.(
        'Không còn ô trống khoa CLS trong tuần',
        `Tất cả các ngày trong ${activeWeek.label} của nhân viên khoa CLS đang hiển thị đã có ký hiệu.`,
        'info'
      );
      return;
    }

    setIsFillingRemainingX(true);
    try {
      // Stage existing pending drafts alongside the remaining X fill if any
      const res = await weeklyRosterService.submitBatchRegistrations(payloads);
      setDraftEdits((prev) => {
        if (Object.keys(prev).length === 0) return prev;
        const filledKeys = new Set<string>();
        for (const p of payloads) {
          const empKey = makeRosterEmpKey(p.employeeName, p.department);
          for (const u of p.updates) filledKeys.add(`${empKey}::${u.day}`);
        }
        const next = { ...prev };
        filledKeys.forEach((k) => delete next[k]);
        return next;
      });
      await loadData(true);

      onShowToast?.(
        `Đã tự động đánh dấu X khoa CLS (${activeWeek.label})`,
        res.syncedToGoogleSheet
          ? `Đã điền X vào ${filledCellCount} ô còn trống cho ${affectedEmployeeCount} nhân sự khoa CLS và đồng bộ Google Sheet.`
          : `Đã điền X vào ${filledCellCount} ô còn trống cho ${affectedEmployeeCount} nhân sự khoa CLS (giữ nguyên các ngày đã đăng ký/nghỉ).`,
        'success'
      );
    } catch (err) {
      onShowToast?.(
        'Lỗi đánh dấu X tự động',
        (err as Error)?.message || 'Không thể tự động điền X cho các ngày còn lại.',
        'error'
      );
    } finally {
      setIsFillingRemainingX(false);
    }
  };

  // Reset all edited/overridden cells & notes for current sheet back to original Google Sheet state
  const handleResetToOriginal = async () => {
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    setIsResetting(true);
    try {
      const res = await weeklyRosterService.resetSheetOverrides(activeSheetName);
      setDraftEdits({});
      setDraftNotes({});
      setUndoStack([]);
      setRedoStack([]);
      setEditingCell(null);
      setEditingNoteEmpKey(null);
      setSaveState('idle');
      setIsResetConfirmOpen(false);
      await loadData(false);

      onShowToast?.(
        'Đã khôi phục dữ liệu gốc',
        res.removedCount > 0
          ? `Đã loại bỏ toàn bộ chỉnh sửa của ${res.removedCount} nhân sự trên "${activeSheetName}" và tải lại nguyên trạng dữ liệu gốc.`
          : `Bảng "${activeSheetName}" đã được khôi phục nguyên trạng như dữ liệu gốc ban đầu.`,
        'success'
      );
    } catch (err) {
      onShowToast?.(
        'Lỗi khôi phục dữ liệu gốc',
        (err as Error)?.message || 'Không thể khôi phục dữ liệu gốc của bảng lịch.',
        'error'
      );
    } finally {
      setIsResetting(false);
    }
  };

  // Sync active week or entire month for chosen department (default CLS) directly to Google Sheet
  const handleSyncToGoogle = async (scope: 'week' | 'month') => {
    if (!sheetData) return;
    const targetDays = scope === 'week' ? activeWeek?.inMonthDays || [] : sheetData.dayColumns;
    if (targetDays.length === 0) return;

    const { payloads, targetEmployeeCount } = buildGoogleSyncPayloads({
      sheetName: activeSheetName,
      employees: mergedEmployees,
      days: targetDays,
      targetDepartment: syncDepartment,
    });

    if (targetEmployeeCount === 0) {
      onShowToast?.(
        'Không có nhân sự phù hợp',
        `Không tìm thấy nhân sự thuộc "${syncDepartmentLabel}" trong bảng ${activeSheetName}.`,
        'info'
      );
      return;
    }

    if (!config.hasAppsScriptUrl) {
      setIsSettingsOpen(true);
      onShowToast?.(
        'Chưa gắn URL Apps Script',
        'Vui lòng gắn Google Apps Script Web App URL trong cửa sổ Cài đặt kết nối vừa mở để đẩy lịch lên Google Sheet.',
        'warning'
      );
      return;
    }

    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }

    setSyncingGoogleScope(scope);
    try {
      const res = await weeklyRosterService.syncDepartmentToGoogle({
        sheetName: activeSheetName,
        scope,
        department: syncDepartment,
        items: payloads,
      });

      const syncedEmpKeys = new Set(payloads.map((p) => makeRosterEmpKey(p.employeeName, p.department)));
      setDraftEdits((prev) => {
        if (Object.keys(prev).length === 0) return prev;
        const next: Record<string, PendingRosterCellChange> = {};
        for (const [k, item] of Object.entries(prev) as Array<[string, PendingRosterCellChange]>) {
          if (!syncedEmpKeys.has(makeRosterEmpKey(item.employeeName, item.department))) {
            next[k] = item;
          }
        }
        return next;
      });
      setDraftNotes((prev) => {
        if (Object.keys(prev).length === 0) return prev;
        const next: Record<string, PendingRosterNoteChange> = {};
        for (const [k, item] of Object.entries(prev) as Array<[string, PendingRosterNoteChange]>) {
          if (!syncedEmpKeys.has(makeRosterEmpKey(item.employeeName, item.department))) {
            next[k] = item;
          }
        }
        return next;
      });

      await loadData(true);

      onShowToast?.(
        scope === 'week'
          ? `Đã đồng bộ ${activeWeek?.label || 'tuần'} lên Google Sheet`
          : `Đã đồng bộ cả ${activeSheetName} lên Google Sheet`,
        `Đã điền ký tự lịch làm việc cho ${res.totalEmployees} nhân sự (${syncDepartmentLabel}) với ${res.totalCellsUpdated} ô ngày lên Google Sheet (không ghi đè cột Ghi chú).`,
        'success'
      );
    } catch (err) {
      const errWithCode = err as Error & { code?: string };
      if (errWithCode?.code === 'APPS_SCRIPT_NOT_CONFIGURED') {
        setIsSettingsOpen(true);
      }
      onShowToast?.(
        'Lỗi đồng bộ lên Google Sheet',
        errWithCode?.message || 'Không thể đồng bộ lịch làm việc lên Google Sheet.',
        'error'
      );
    } finally {
      setSyncingGoogleScope(null);
    }
  };

  const openRegisterModal = (emp?: WeeklyRosterEmployeeRow) => {
    if (emp) {
      setRegisterTargetEmployee(emp.fullName);
      setRegisterTargetDepartment(emp.department);
    } else {
      setRegisterTargetEmployee('');
      setRegisterTargetDepartment(departmentFilter);
    }
    setIsRegisterModalOpen(true);
  };

  const handleSubmitRegistration = async (payload: WeeklyRosterSubmitPayload) => {
    const res = await weeklyRosterService.submitRegistration(payload);
    setSheetData((prev) => {
      if (!prev || prev.sheetName !== payload.sheetName) return prev;
      const updatesMap = new Map(
        payload.updates.map((u) => [String(Number.parseInt(u.day, 10)).padStart(2, '0'), u.code])
      );
      return {
        ...prev,
        employees: prev.employees.map((emp) => {
          if (emp.fullName !== payload.employeeName) return emp;
          const nextDays = { ...emp.days };
          updatesMap.forEach((code, dayKey) => {
            if (code) nextDays[dayKey] = code;
            else delete nextDays[dayKey];
          });
          return {
            ...emp,
            days: nextDays,
            note: payload.note !== undefined ? payload.note : emp.note,
            hasLocalPending: !res.syncedToGoogleSheet,
          };
        }),
      };
    });

    await loadData(true);

    onShowToast?.(
      'Đăng ký lịch làm việc thành công',
      res.syncedToGoogleSheet
        ? 'Đã gửi đăng ký lịch làm việc lên Phòng Điều dưỡng thành công và cập nhật trực tiếp lên Google Sheet.'
        : 'Đã gửi đăng ký lịch làm việc lên Phòng Điều dưỡng thành công (lưu trên hệ thống nội bộ; gắn Apps Script URL để ghi thẳng lên Google Sheet).',
      'success'
    );
  };

  const handleSaveConfigUrl = async (nextUrl: string) => {
    const updated = await weeklyRosterService.saveAppsScriptUrl(nextUrl);
    setConfig(updated);
    onShowToast?.(
      'Đã lưu kết nối Google Apps Script',
      updated.hasAppsScriptUrl
        ? 'Hệ thống đã sẵn sàng đồng bộ 2 chiều trực tiếp lên Google Sheet.'
        : 'Đã xóa URL Apps Script; hệ thống chuyển sang lưu cục bộ.',
      'success'
    );
  };

  const handleApplyClsLeaveSelections = async (
    selections: Array<{
      item: ClsLeaveReviewItem;
      code: string;
      includeReasonInNote: boolean;
    }>
  ) => {
    const payloads = buildClsBatchSubmitPayloads({
      sheetName: activeSheetName,
      selectedItems: selections.map((sel) => {
        const primary = sel.item.entries[0];
        const reasonNote =
          sel.includeReasonInNote && primary
            ? `${primary.leaveTypeLabel} ${sel.item.dateDisplay.slice(0, 5)}${
                primary.reason ? ` (${primary.reason})` : ''
              }`
            : undefined;
        return {
          employee: sel.item.employee,
          day: sel.item.day,
          code: sel.code,
          reasonNote,
        };
      }),
    });

    const res = await weeklyRosterService.submitBatchRegistrations(payloads);
    await loadData(true);

    onShowToast?.(
      'Đã đánh dấu lịch nghỉ nhân viên CLS',
      res.syncedToGoogleSheet
        ? `Đã đánh dấu ${selections.length} ngày nghỉ cho ${payloads.length} nhân viên khoa CLS và đồng bộ lên Google Sheet.`
        : `Đã đánh dấu ${selections.length} ngày nghỉ cho ${payloads.length} nhân viên khoa CLS vào bảng lịch làm việc.`,
      'success'
    );
  };

  const handleExport = async (format: 'xlsx' | 'csv' | 'pdf' | 'print') => {
    setIsExportMenuOpen(false);
    if (!activeWeek || filteredEmployees.length === 0) {
      onShowToast?.('Chưa có dữ liệu', 'Không có danh sách nhân sự để xuất lịch tuần.', 'warning');
      return;
    }

    if (format === 'print') {
      window.print();
      return;
    }

    setIsExporting(true);
    try {
      if (format === 'xlsx') {
        await exportWeeklyRosterToXlsx({
          sheetName: activeSheetName,
          week: activeWeek,
          employees: filteredEmployees,
          departmentFilterLabel: departmentFilter,
        });
      } else if (format === 'csv') {
        exportWeeklyRosterToCsv({
          week: activeWeek,
          employees: filteredEmployees,
        });
      } else if (format === 'pdf') {
        exportWeeklyRosterToPdf({
          sheetName: activeSheetName,
          week: activeWeek,
          employees: filteredEmployees,
          departmentFilterLabel: departmentFilter,
        });
      }
      onShowToast?.(
        'Xuất lịch tuần thành công',
        `Đã xuất ${activeWeek.label} (${activeWeek.rangeLabel}) định dạng ${format.toUpperCase()}.`,
        'success'
      );
    } catch (err) {
      onShowToast?.(
        'Lỗi xuất lịch tuần',
        (err as Error)?.message || 'Không thể tạo tệp xuất lịch tuần.',
        'error'
      );
    } finally {
      setIsExporting(false);
    }
  };

  const printToday = new Date();

  return (
    <div className="space-y-2">
      {/* Global datalist for Excel-like inline typing autocomplete */}
      <datalist id="weekly-roster-symbols-datalist">
        {WEEKLY_ROSTER_SYMBOLS.map((sym) => (
          <option key={sym.code} value={sym.code}>
            {sym.label}
          </option>
        ))}
        <option value="KL">KL - Nghỉ không lương</option>
      </datalist>

      {/* Screen Workspace (hidden during native A4 print) */}
      <div className="space-y-2 print:hidden">
        {/* Top Module Header & Primary Actions */}
        <div className="his-panel px-3 py-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
              <div className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <CalendarCheck className="w-4 h-4 text-[#1976D2] dark:text-sky-400 shrink-0 self-center" />
                <h1 className="text-sm sm:text-base font-bold text-[#263445] dark:text-white tracking-tight whitespace-nowrap">
                  Đăng Ký &amp; Theo Dõi Lịch Làm Việc
                </h1>
              </div>
              <span className="text-xs font-semibold text-[#1976D2] dark:text-sky-400 tabular-nums whitespace-nowrap">
                · {activeSheetName}
              </span>
              <span className="hidden xl:inline text-[11px] text-[#718096] dark:text-slate-400 truncate">
                · Đồng bộ Google Sheet Phòng Điều Dưỡng · Chỉnh sửa trực tiếp như Bảng chấm công
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => openRegisterModal()}
                disabled={!sheetData || sheetData.employees.length === 0}
                className="inline-flex items-center justify-center gap-1.5 min-h-[34px] md:min-h-[32px] px-2.5 py-1 text-xs font-bold his-btn-primary cursor-pointer whitespace-nowrap shadow-xs disabled:opacity-50"
              >
                <CalendarCheck className="w-3.5 h-3.5 shrink-0" />
                <span>Đăng Ký Lịch Tuần</span>
              </button>

              <button
                type="button"
                onClick={() => void handleFillRemainingWeekX()}
                disabled={
                  isFillingRemainingX ||
                  !sheetData ||
                  !activeWeek ||
                  filteredEmployees.length === 0
                }
                className="inline-flex items-center justify-center gap-1.5 min-h-[34px] md:min-h-[32px] px-2.5 py-1 text-xs font-semibold rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 dark:bg-emerald-950/45 dark:hover:bg-emerald-900/60 dark:text-emerald-200 cursor-pointer whitespace-nowrap transition-colors disabled:opacity-50"
                title={
                  activeWeek
                    ? `Chỉ tự động đánh dấu X (đi làm cả ngày) cho các ô còn trống trong ${activeWeek.label} đối với nhân viên khoa CLS`
                    : 'Tự động đánh dấu X cho những ngày còn trống trong tuần của nhân viên khoa CLS'
                }
              >
                {isFillingRemainingX ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <CheckCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                )}
                <span>Điền X còn lại (CLS)</span>
                {emptyWeekCellsCount > 0 && (
                  <span className="px-1.5 py-0.2 rounded bg-emerald-600 text-white text-[10px] font-bold tabular-nums">
                    {emptyWeekCellsCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setIsLeaveReviewOpen(true)}
                disabled={!sheetData || sheetData.employees.length === 0}
                className={`inline-flex items-center justify-center gap-1.5 min-h-[34px] md:min-h-[32px] px-2.5 py-1 text-xs font-semibold rounded-lg border cursor-pointer whitespace-nowrap transition-colors disabled:opacity-50 ${
                  scopedClsNeedsReviewCount > 0
                    ? 'bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/45 dark:hover:bg-amber-950/70 dark:text-amber-200 dark:border-amber-700'
                    : 'his-btn-secondary'
                }`}
                title="Tìm rà soát & đánh dấu mặc định mã 0 cho các ngày đã đăng ký nghỉ của nhân viên khoa CLS"
              >
                <SearchCheck className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>Rà soát lịch nghỉ CLS</span>
                {scopedClsReviewItems.length > 0 && (
                  <span
                    className={`px-1.5 py-0.2 rounded text-[10px] font-bold tabular-nums ${
                      scopedClsNeedsReviewCount > 0
                        ? 'bg-amber-600 text-white'
                        : 'bg-emerald-600 text-white'
                    }`}
                  >
                    {scopedClsNeedsReviewCount > 0
                      ? `${scopedClsNeedsReviewCount} chưa đánh dấu`
                      : `${scopedClsReviewItems.length} khớp`}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setShowLegend((v) => !v)}
                className={`inline-flex items-center justify-center gap-1.5 min-h-[34px] md:min-h-[32px] px-2.5 py-1 text-xs font-semibold rounded-lg border cursor-pointer whitespace-nowrap transition-colors ${
                  showLegend
                    ? 'bg-[#EAF4FF] text-[#155A9C] border-[#BFDBFE] dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800'
                    : 'his-btn-secondary'
                }`}
                title={showLegend ? 'Ẩn bảng chú thích 14 ký hiệu' : 'Hiện bảng chú thích 14 ký hiệu'}
              >
                {showLegend ? (
                  <EyeOff className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400 shrink-0" />
                ) : (
                  <BookOpen className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400 shrink-0" />
                )}
                <span>{showLegend ? 'Ẩn chú thích' : 'Bảng chú thích'}</span>
              </button>

              {/* Export Dropdown */}
              <div className="relative" ref={exportMenuRef}>
                <button
                  type="button"
                  onClick={() => setIsExportMenuOpen((v) => !v)}
                  disabled={isExporting || !activeWeek || filteredEmployees.length === 0}
                  className="inline-flex items-center justify-center gap-1 min-h-[34px] md:min-h-[32px] px-2.5 py-1 text-xs his-btn-secondary cursor-pointer whitespace-nowrap disabled:opacity-50"
                >
                  {isExporting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400" />
                  )}
                  <span>Tải Lịch Tuần</span>
                  <ChevronDown className="w-3 h-3" />
                </button>

                {isExportMenuOpen && (
                  <div className="absolute right-0 mt-1.5 w-64 z-40 bg-white dark:bg-[#1E293B] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-xl py-1.5 text-xs">
                    <button
                      type="button"
                      onClick={() => void handleExport('xlsx')}
                      className="w-full flex items-center gap-2.5 px-3.5 py-2 text-left hover:bg-[#EAF4FF] dark:hover:bg-slate-800 text-[#263445] dark:text-slate-100 cursor-pointer"
                    >
                      <FileSpreadsheet className="w-4 h-4 text-emerald-600 shrink-0" />
                      <div>
                        <div className="font-semibold">Xuất Excel (.xlsx)</div>
                        <div className="text-[11px] text-[#718096] dark:text-slate-400">
                          Chuẩn mẫu hành chính bệnh viện
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExport('csv')}
                      className="w-full flex items-center gap-2.5 px-3.5 py-2 text-left hover:bg-[#EAF4FF] dark:hover:bg-slate-800 text-[#263445] dark:text-slate-100 cursor-pointer"
                    >
                      <FileText className="w-4 h-4 text-sky-600 shrink-0" />
                      <div>
                        <div className="font-semibold">Xuất CSV (.csv)</div>
                        <div className="text-[11px] text-[#718096] dark:text-slate-400">
                          Tệp bảng tính UTF-8 tiêu chuẩn
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExport('pdf')}
                      className="w-full flex items-center gap-2.5 px-3.5 py-2 text-left hover:bg-[#EAF4FF] dark:hover:bg-slate-800 text-[#263445] dark:text-slate-100 cursor-pointer"
                    >
                      <Download className="w-4 h-4 text-rose-600 shrink-0" />
                      <div>
                        <div className="font-semibold">Tải file PDF (.pdf)</div>
                        <div className="text-[11px] text-[#718096] dark:text-slate-400">
                          Khổ ngang A4 kèm khung chữ ký
                        </div>
                      </div>
                    </button>
                    <div className="my-1 border-t border-[#DFE7F0] dark:border-slate-700" />
                    <button
                      type="button"
                      onClick={() => void handleExport('print')}
                      className="w-full flex items-center gap-2.5 px-3.5 py-2 text-left hover:bg-[#EAF4FF] dark:hover:bg-slate-800 text-[#263445] dark:text-slate-100 cursor-pointer"
                    >
                      <Printer className="w-4 h-4 text-[#1976D2] dark:text-sky-400 shrink-0" />
                      <div>
                        <div className="font-semibold">In / Xuất PDF (A4 Ngang)</div>
                        <div className="text-[11px] text-[#718096] dark:text-slate-400">
                          Đầy đủ dấu Tiếng Việt &amp; màu sắc
                        </div>
                      </div>
                    </button>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => setIsResetConfirmOpen(true)}
                disabled={isLoading || isResetting || !sheetData || !hasAnySheetModifications}
                className={`inline-flex items-center justify-center gap-1 min-h-[34px] md:min-h-[32px] px-2.5 py-1 text-xs font-semibold rounded-lg border cursor-pointer whitespace-nowrap transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                  hasAnySheetModifications
                    ? 'border-rose-300 dark:border-rose-800 bg-rose-50 hover:bg-rose-100 text-rose-700 dark:bg-rose-950/40 dark:hover:bg-rose-950/70 dark:text-rose-200'
                    : 'his-btn-secondary'
                }`}
                title="Khôi phục toàn bộ dữ liệu bảng về nguyên trạng ban đầu (loại bỏ mọi phần đã chỉnh sửa)"
              >
                {isResetting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>Reset gốc</span>
                {totalModifiedCellsCount > 0 && (
                  <span className="px-1.5 py-0.2 rounded bg-rose-600 text-white text-[10px] font-bold tabular-nums">
                    {totalModifiedCellsCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => void loadData(false)}
                disabled={isLoading}
                className="inline-flex items-center justify-center min-h-[34px] md:min-h-[32px] px-2.5 py-1 text-xs his-btn-secondary cursor-pointer whitespace-nowrap"
                title="Làm mới dữ liệu từ Google Sheet"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                <span className="hidden 2xl:inline ml-1">Tải lại</span>
              </button>

              <button
                type="button"
                onClick={() => setIsSettingsOpen(true)}
                className="inline-flex items-center justify-center min-h-[34px] md:min-h-[32px] px-2.5 py-1 text-xs his-btn-secondary cursor-pointer whitespace-nowrap"
                title="Cấu hình kết nối Google Sheet / Apps Script"
              >
                <Settings2 className="w-3.5 h-3.5" />
              </button>

              <a
                href={WEEKLY_ROSTER_SPREADSHEET_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="hidden sm:inline-flex items-center justify-center min-h-[32px] px-2.5 py-1 text-xs his-btn-secondary whitespace-nowrap"
                title="Mở bảng tính Google Sheet gốc trong tab mới"
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>

          {/* Toolbar: Month/Year + Filters + View Switcher */}
          <div className="pt-2 border-t border-[#DFE7F0] dark:border-slate-700/80 grid grid-cols-1 md:grid-cols-12 gap-2 items-center">
            {/* Month / Year selector */}
            <div className="md:col-span-3 flex items-center gap-1.5">
              <select
                aria-label="Chọn tháng"
                value={selectedMonth}
                onChange={(e) => handleMonthYearChange(selectedYear, Number(e.target.value))}
                className="flex-1 min-h-[34px] md:min-h-[32px] px-2 py-1 text-xs font-semibold his-input cursor-pointer"
              >
                {MONTH_OPTIONS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="Chọn năm"
                value={selectedYear}
                onChange={(e) => handleMonthYearChange(Number(e.target.value), selectedMonth)}
                className="w-20 min-h-[34px] md:min-h-[32px] px-2 py-1 text-xs font-semibold his-input cursor-pointer tabular-nums"
              >
                {yearOptions.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
            </div>

            {/* Search by Name */}
            <div className="md:col-span-3 relative">
              <Search className="w-3.5 h-3.5 text-[#718096] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm Họ và Tên, khoa, ghi chú..."
                className="w-full min-h-[34px] md:min-h-[32px] pl-8 pr-2.5 py-1 text-xs his-input"
              />
            </div>

            {/* Department Filter */}
            <div className="md:col-span-2 flex items-center gap-1.5">
              <Filter className="w-3.5 h-3.5 text-[#718096] shrink-0 hidden lg:block" />
              <select
                aria-label="Lọc theo Khoa/ phòng"
                value={departmentFilter}
                onChange={(e) => setDepartmentFilter(e.target.value)}
                className="w-full min-h-[34px] md:min-h-[32px] px-2 py-1 text-xs his-input cursor-pointer"
              >
                <option value="ALL">Tất cả Khoa/ phòng</option>
                {(sheetData?.departments || []).map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>

            {/* Specialty Filter */}
            <div className="md:col-span-2">
              <select
                aria-label="Lọc theo Chuyên ngành"
                value={specialtyFilter}
                onChange={(e) => setSpecialtyFilter(e.target.value)}
                className="w-full min-h-[34px] md:min-h-[32px] px-2 py-1 text-xs his-input cursor-pointer"
              >
                <option value="ALL">Tất cả chuyên ngành</option>
                {(sheetData?.specialties || []).map((sp) => (
                  <option key={sp} value={sp}>
                    {sp}
                  </option>
                ))}
              </select>
            </div>

            {/* View Switcher */}
            <div className="md:col-span-2 flex p-0.5 rounded-lg bg-[#F4F7FB] dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700">
              <button
                type="button"
                onClick={() => setViewMode('weekly')}
                className={`flex-1 inline-flex items-center justify-center gap-1 min-h-[30px] md:min-h-[28px] px-2 py-0.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  viewMode === 'weekly'
                    ? 'bg-[#1976D2] text-white shadow-2xs'
                    : 'text-[#475569] dark:text-slate-300 hover:text-[#1976D2]'
                }`}
              >
                <Calendar className="w-3.5 h-3.5 shrink-0" />
                <span>Lịch Tuần</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('monthly')}
                className={`flex-1 inline-flex items-center justify-center gap-1 min-h-[30px] md:min-h-[28px] px-2 py-0.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  viewMode === 'monthly'
                    ? 'bg-[#1976D2] text-white shadow-2xs'
                    : 'text-[#475569] dark:text-slate-300 hover:text-[#1976D2]'
                }`}
              >
                <CalendarDays className="w-3.5 h-3.5 shrink-0" />
                <span>Cả Tháng</span>
              </button>
            </div>
          </div>

          {/* Google Sheet Sync Bar by Selectable Department (Defaults to CLS) */}
          <div className="pt-2 border-t border-[#DFE7F0] dark:border-slate-700/80 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#263445] dark:text-slate-200 whitespace-nowrap shrink-0">
                <UploadCloud className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400 shrink-0" />
                <span>Đồng bộ Google theo khoa:</span>
              </div>

              <select
                aria-label="Chọn khoa đồng bộ lên Google Sheet"
                value={syncDepartment}
                onChange={(e) => setSyncDepartment(e.target.value)}
                disabled={syncingGoogleScope !== null}
                className="min-h-[32px] px-2.5 py-1 text-xs font-semibold his-input cursor-pointer max-w-[230px]"
              >
                {syncDepartmentOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
                <option value="ALL">Tất cả khoa/phòng</option>
              </select>

              <span className="text-[11px] text-[#718096] dark:text-slate-400 tabular-nums whitespace-nowrap">
                {syncTargetEmployees.length} nhân sự
                <span aria-hidden="true" className="mx-1.5">·</span>
                {config.hasAppsScriptUrl
                  ? 'Sẵn sàng đẩy lên Google Sheet'
                  : 'Chưa gắn URL Apps Script'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleSyncToGoogle('week')}
                disabled={
                  syncingGoogleScope !== null ||
                  isLoading ||
                  !sheetData ||
                  !activeWeek ||
                  syncTargetEmployees.length === 0
                }
                title={
                  activeWeek
                    ? `Đẩy lịch ${activeWeek.label} (${activeWeek.rangeLabel}) của ${syncDepartmentLabel} lên Google Sheet`
                    : 'Đồng bộ lịch tuần hiện tại lên Google Sheet'
                }
                className="inline-flex items-center justify-center gap-1.5 min-h-[32px] px-3 py-1 text-xs font-semibold rounded-lg border border-sky-300 dark:border-sky-700 bg-sky-50 hover:bg-sky-100 text-[#155A9C] dark:bg-sky-950/50 dark:hover:bg-sky-900/70 dark:text-sky-200 cursor-pointer whitespace-nowrap transition-colors disabled:opacity-50"
              >
                {syncingGoogleScope === 'week' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <UploadCloud className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>Đồng bộ Tuần lên Google</span>
              </button>

              <button
                type="button"
                onClick={() => void handleSyncToGoogle('month')}
                disabled={
                  syncingGoogleScope !== null ||
                  isLoading ||
                  !sheetData ||
                  syncTargetEmployees.length === 0
                }
                title={`Đẩy toàn bộ lịch ${activeSheetName} của ${syncDepartmentLabel} lên Google Sheet`}
                className="inline-flex items-center justify-center gap-1.5 min-h-[32px] px-3 py-1 text-xs font-semibold rounded-lg border border-[#155A9C] bg-[#1976D2] hover:bg-[#155A9C] text-white cursor-pointer whitespace-nowrap transition-colors shadow-2xs disabled:opacity-50"
              >
                {syncingGoogleScope === 'month' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <CalendarDays className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>Đồng bộ Tháng lên Google</span>
              </button>
            </div>
          </div>
        </div>

        {/* Compact Toggleable 14-Symbol Legend Strip (Available in both Weekly & Monthly views) */}
        {showLegend && (
          <div className="his-panel px-3 py-2">
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <div className="text-[11px] font-bold text-[#263445] dark:text-white">
                Chú thích 14 ký hiệu lịch làm việc chuẩn (AN9:BA10)
              </div>
              <button
                type="button"
                onClick={() => setShowLegend(false)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold his-btn-secondary cursor-pointer whitespace-nowrap"
              >
                <EyeOff className="w-3 h-3" />
                <span>Ẩn chú thích</span>
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-1">
              {WEEKLY_ROSTER_SYMBOLS.map((sym) => (
                <div
                  key={sym.code}
                  className="flex items-center gap-1.5 px-1.5 py-1 rounded bg-[#F4F7FB] dark:bg-slate-800/60 border border-[#DFE7F0] dark:border-slate-700/80 text-[11px]"
                >
                  <span
                    className={`inline-flex items-center justify-center min-w-[30px] h-5 px-1 rounded border text-[10px] font-bold tabular-nums shrink-0 ${sym.badgeClassName}`}
                  >
                    {sym.code}
                  </span>
                  <span
                    className="text-[#475569] dark:text-slate-300 leading-none truncate"
                    title={sym.description}
                  >
                    {sym.description}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Loading / Error State */}
        {isLoading && !sheetData && (
          <div className="his-panel p-10 flex flex-col items-center justify-center gap-3 text-center">
            <Loader2 className="w-8 h-8 text-[#1976D2] animate-spin" />
            <div className="text-sm font-semibold text-[#263445] dark:text-white">
              Đang tải dữ liệu "{activeSheetName}" từ Google Sheet...
            </div>
            <div className="text-xs text-[#718096] dark:text-slate-400">
              Đang ánh xạ danh sách nhân sự, mã lịch làm việc và thống kê nhân lực theo tuần.
            </div>
          </div>
        )}

        {loadError && !isLoading && (
          <div className="his-panel p-5 border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/25">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <div className="text-sm font-bold text-rose-800 dark:text-rose-200">
                    Không tải được tab "{activeSheetName}"
                  </div>
                  <p className="text-xs text-rose-700 dark:text-rose-300 mt-0.5">{loadError}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void loadData(false)}
                className="inline-flex items-center justify-center gap-1.5 min-h-[38px] px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold cursor-pointer whitespace-nowrap shrink-0"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Thử tải lại</span>
              </button>
            </div>
          </div>
        )}

        {/* Loaded Workspace */}
        {sheetData && (
          <>
            {/* Quick Roster Summary (Compact KPI strip + Per-Day Staffing Balance) */}
            <div className="his-panel px-3 py-2 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
                  <div className="flex items-center gap-1.5">
                    <Users className="w-3.5 h-3.5 text-[#1976D2] dark:text-sky-400" />
                    <span className="text-[#718096] dark:text-slate-400">Hiển thị:</span>
                    <strong className="font-bold text-[#263445] dark:text-white tabular-nums">
                      {weekSummaryTotals.totalStaff}/{sheetData.employees.length} người
                    </strong>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <UserCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span className="text-[#718096] dark:text-slate-400">Đi làm TB/ngày:</span>
                    <strong className="font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">
                      {weekSummaryTotals.avgWorkingPerDay}
                    </strong>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <UserMinus className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    <span className="text-[#718096] dark:text-slate-400">Nghỉ/Vắng TB/ngày:</span>
                    <strong className="font-bold text-amber-700 dark:text-amber-300 tabular-nums">
                      {weekSummaryTotals.avgAbsentPerDay}
                    </strong>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#718096] dark:text-slate-400">
                  {weekSummaryTotals.pendingSyncCount > 0 && (
                    <span className="font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                      {weekSummaryTotals.pendingSyncCount} nhân sự có cập nhật lưu tạm
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                    <span>
                      {config.hasAppsScriptUrl
                        ? 'Đã kết nối Apps Script 2 chiều'
                        : sourceMode === 'backend'
                        ? 'Đọc GViz trực tiếp (Chế độ lưu tạm)'
                        : 'Đọc GViz trực tiếp'}
                    </span>
                  </span>
                </div>
              </div>

              {/* Weekly Selector Tabs + Daily Headcounts Strip */}
              {viewMode === 'weekly' && activeWeek && (
                <div className="pt-2 border-t border-[#DFE7F0] dark:border-slate-700/80 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1 overflow-x-auto custom-scrollbar max-w-full">
                      {monthWeeks.map((w) => {
                        const isActive = w.weekNumber === activeWeek.weekNumber;
                        return (
                          <button
                            key={w.weekNumber}
                            type="button"
                            onClick={() => setSelectedWeekNumber(w.weekNumber)}
                            className={`px-2.5 py-1 min-h-[30px] rounded-md border text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                              isActive
                                ? 'bg-[#1976D2] text-white border-[#155A9C] shadow-2xs'
                                : 'bg-white dark:bg-slate-800/80 text-[#263445] dark:text-slate-200 border-[#DFE7F0] dark:border-slate-700 hover:border-[#1976D2]'
                            }`}
                          >
                            <span>{w.label}</span>
                            <span
                              className={`ml-1 text-[10px] font-normal ${
                                isActive ? 'text-sky-100' : 'text-[#718096] dark:text-slate-400'
                              }`}
                            >
                              ({w.rangeLabel.replace(`/${selectedYear}`, '')})
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={activeWeek.weekNumber <= 1}
                        onClick={() => setSelectedWeekNumber((n) => Math.max(1, n - 1))}
                        className="p-1 rounded-md his-btn-secondary cursor-pointer disabled:opacity-40"
                        aria-label="Tuần trước"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                      </button>
                      <span className="px-1.5 text-[11px] font-bold text-[#263445] dark:text-white tabular-nums whitespace-nowrap">
                        {activeWeek.label}: {activeWeek.rangeLabel}
                      </span>
                      <button
                        type="button"
                        disabled={activeWeek.weekNumber >= monthWeeks.length}
                        onClick={() =>
                          setSelectedWeekNumber((n) => Math.min(monthWeeks.length, n + 1))
                        }
                        className="p-1 rounded-md his-btn-secondary cursor-pointer disabled:opacity-40"
                        aria-label="Tuần sau"
                      >
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Compact Per-day Quick Roster Summary strip */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-1.5">
                    {activeWeek.slots.map((slot) => {
                      const dayInfo = slot.dayInfo;
                      const hc = dayInfo ? headcountByDayMap.get(dayInfo.day) : undefined;
                      if (!dayInfo || !hc) {
                        return (
                          <div
                            key={slot.weekdayIndex}
                            className="px-2 py-1 rounded border border-dashed border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/30 text-[10px] text-slate-400 flex items-center justify-between"
                          >
                            <span className="font-semibold">{slot.weekdayShort}</span>
                            <span>Ngoài tháng</span>
                          </div>
                        );
                      }
                      return (
                        <div
                          key={dayInfo.day}
                          className={`px-2 py-1 rounded border ${
                            dayInfo.isWeekend
                              ? 'bg-amber-50/60 dark:bg-amber-950/15 border-amber-200/80 dark:border-amber-900/40'
                              : 'bg-[#F4F7FB] dark:bg-slate-800/60 border-[#DFE7F0] dark:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center justify-between text-[10px] font-bold text-[#263445] dark:text-slate-100 leading-tight">
                            <span>{slot.weekdayShort}</span>
                            <span className="tabular-nums text-[#718096] dark:text-slate-400">
                              {dayInfo.dateShort}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center justify-between text-[11px] tabular-nums leading-tight">
                            <span className="text-emerald-700 dark:text-emerald-300 font-bold">
                              Làm: {hc.workingCount}
                            </span>
                            <span className="text-amber-700 dark:text-amber-300 font-semibold">
                              Nghỉ: {hc.absentCount}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* DESKTOP EXCEL-LIKE SPREADSHEET WORKSPACE (Weekly & Monthly) */}
            <div
              ref={gridContainerRef}
              tabIndex={0}
              onKeyDown={handleGridKeyDown}
              onPaste={handleGridNativePaste}
              className="focus:outline-none space-y-2"
            >
              {/* Compact Spreadsheet Action Toolbar + Formula Bar */}
              <div className="hidden md:block his-panel px-3 py-1.5 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={handleUndo}
                      disabled={undoStack.length === 0}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-[11px] font-medium hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                      title="Hoàn tác (Ctrl+Z)"
                    >
                      <Undo2 className="w-3 h-3" />
                      <span>Hoàn tác</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleRedo}
                      disabled={redoStack.length === 0}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-[11px] font-medium hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                      title="Làm lại (Ctrl+Y)"
                    >
                      <Redo2 className="w-3 h-3" />
                      <span>Làm lại</span>
                    </button>

                    <span className="h-3.5 w-px bg-[#DFE7F0] dark:bg-slate-700 mx-0.5" />

                    <button
                      type="button"
                      onClick={() => void handleCopySelection()}
                      disabled={!selectedBounds}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-[11px] font-medium hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                      title="Sao chép vùng đang chọn (Ctrl+C)"
                    >
                      <Copy className="w-3 h-3" />
                      <span>Sao chép</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handlePasteButtonClick()}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-[11px] font-medium hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                      title="Dán từ Excel vào ô đang chọn (Ctrl+V)"
                    >
                      <ClipboardPaste className="w-3 h-3" />
                      <span>Dán Excel</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleStampCodeOnSelection('')}
                      disabled={!selectedBounds}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-40 cursor-pointer"
                      title="Xóa nội dung các ô đang chọn (Delete)"
                    >
                      <Eraser className="w-3 h-3" />
                      <span>Xóa ô</span>
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 text-[11px]">
                    {totalModifiedCellsCount > 0 && (
                      <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-700 dark:text-indigo-300 tabular-nums">
                        <span className="inline-block w-3 h-3 rounded-xs bg-indigo-100 dark:bg-indigo-900/70 border border-indigo-500" />
                        <span>Ô đã sửa: {totalModifiedCellsCount}</span>
                      </span>
                    )}

                    {scopedClsReviewItems.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setIsLeaveReviewOpen(true)}
                        className="inline-flex items-center gap-1 font-semibold text-amber-700 dark:text-amber-300 hover:underline cursor-pointer"
                      >
                        <SearchCheck className="w-3 h-3 shrink-0" />
                        <span>
                          CLS nghỉ: {scopedClsReviewItems.length}
                          {scopedClsNeedsReviewCount > 0
                            ? ` (${scopedClsNeedsReviewCount} chưa đánh dấu 0)`
                            : ' (Khớp 0)'}
                        </span>
                      </button>
                    )}

                    <span className="text-[#718096] dark:text-slate-400 hidden lg:inline">
                      Nhấp Tên mở form · Nhấp đúp ô/Ghi chú để sửa · Mũi tên/Tab · Ctrl+C/V
                    </span>

                    {draftCount > 0 ? (
                      <button
                        type="button"
                        onClick={() => void flushSaveDrafts()}
                        disabled={saveState === 'saving'}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#1976D2] hover:bg-[#155A9C] text-white font-semibold cursor-pointer disabled:opacity-60"
                      >
                        {saveState === 'saving' ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Save className="w-3 h-3" />
                        )}
                        <span>Lưu ({draftCount})</span>
                      </button>
                    ) : saveState === 'saving' ? (
                      <span className="inline-flex items-center gap-1 text-[#1976D2] font-semibold">
                        <Loader2 className="w-3 h-3 animate-spin" />
                        Đang lưu...
                      </span>
                    ) : saveState === 'saved' ? (
                      <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-semibold">
                        <Check className="w-3 h-3" />
                        Đã lưu
                      </span>
                    ) : null}
                  </div>
                </div>

                {/* Active Cell Helper & Quick-Stamp Bar (always reserved to avoid layout shift on click) */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-[#DFE7F0] dark:border-slate-700/70 text-[11px]">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-semibold text-[#155A9C] dark:text-sky-300 shrink-0">
                      Ô:
                    </span>
                    {anchorCell ? (
                      <>
                        <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                          {selectedCoordLabel}
                        </span>
                        {selectedBounds &&
                          (selectedBounds.maxRow > selectedBounds.minRow ||
                            selectedBounds.maxCol > selectedBounds.minCol) && (
                            <span className="font-mono text-slate-500 tabular-nums">
                              ({selectedBounds.maxRow - selectedBounds.minRow + 1}×
                              {selectedBounds.maxCol - selectedBounds.minCol + 1})
                            </span>
                          )}
                      </>
                    ) : (
                      <span className="text-[#718096] dark:text-slate-400 truncate">
                        Nhấp chọn một ô ngày trên bảng để sửa hoặc ghi nhanh ký hiệu...
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1 flex-wrap">
                    <span className="text-[#718096] dark:text-slate-400 mr-0.5">Ghi nhanh:</span>
                    {QUICK_MARK_CODES.map((code) => (
                      <button
                        key={code}
                        type="button"
                        disabled={!anchorCell}
                        onClick={() => handleStampCodeOnSelection(code)}
                        className="px-1.5 py-0.5 rounded border border-[#DFE7F0] dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-[#1976D2] hover:text-white hover:border-[#1976D2] font-mono font-semibold text-[10px] cursor-pointer disabled:opacity-45 disabled:pointer-events-none transition-colors"
                      >
                        {code}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* WEEKLY ROSTER VIEW */}
              {viewMode === 'weekly' && activeWeek && (
                <>
                  {/* Desktop Sticky Editable Matrix Table */}
                  <div className="hidden md:block his-panel overflow-hidden">
                    <div className="overflow-x-auto max-h-[72vh] custom-scrollbar select-none">
                      <table className="w-full min-w-[840px] table-fixed border-collapse text-xs">
                        <colgroup>
                          <col className="w-[40px]" />
                          <col className="w-[70px]" />
                          <col className="w-[152px]" />
                          <col className="w-[72px]" />
                          {activeWeek.slots.map((slot) => (
                            <col key={`col-${slot.weekdayIndex}`} className="w-[56px]" />
                          ))}
                          <col className="w-[114px]" />
                        </colgroup>
                        <thead className="sticky top-0 z-20">
                          <tr className="his-table-head">
                            <th className="sticky left-0 z-30 bg-[#F4F7FB] dark:bg-[#1E293B] px-1 py-1.5 text-center border-r border-[#DFE7F0] dark:border-slate-700">
                              STT
                            </th>
                            <th className="sticky left-[40px] z-30 bg-[#F4F7FB] dark:bg-[#1E293B] px-1.5 py-1.5 text-left border-r border-[#DFE7F0] dark:border-slate-700">
                              Khoa
                            </th>
                            <th className="sticky left-[110px] z-30 bg-[#F4F7FB] dark:bg-[#1E293B] px-2 py-1.5 text-left border-r border-[#DFE7F0] dark:border-slate-700">
                              Họ và Tên
                            </th>
                            <th className="sticky left-[262px] z-30 bg-[#F4F7FB] dark:bg-[#1E293B] px-1 py-1.5 text-center border-r border-[#CBD5E1] dark:border-slate-600 shadow-[2px_0_4px_-2px_rgba(15,53,91,0.12)] leading-tight">
                              Chuyên môn
                            </th>
                            {activeWeek.slots.map((slot) => (
                              <th
                                key={slot.weekdayIndex}
                                className={`px-1 py-1 text-center border-r border-[#DFE7F0] dark:border-slate-700 ${
                                  slot.weekdayIndex >= 6
                                    ? 'bg-amber-50/90 dark:bg-amber-950/35 text-amber-900 dark:text-amber-200'
                                    : 'bg-[#F4F7FB] dark:bg-[#1E293B]'
                                }`}
                              >
                                <div className="text-[11px] leading-tight">
                                  {slot.weekdayIndex === 7 ? 'CN' : slot.weekdayLabel}
                                </div>
                                <div className="text-[10px] font-normal tabular-nums opacity-80 leading-tight">
                                  {slot.dayInfo ? slot.dayInfo.dateShort : '—'}
                                </div>
                              </th>
                            ))}
                            <th className="px-2 py-1.5 text-left bg-[#F4F7FB] dark:bg-[#1E293B]">
                              Ghi chú
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredEmployees.length === 0 ? (
                            <tr>
                              <td
                                colSpan={12}
                                className="py-10 text-center text-xs text-[#718096] dark:text-slate-400"
                              >
                                Không tìm thấy nhân sự phù hợp với bộ lọc hiện tại.
                              </td>
                            </tr>
                          ) : (
                            filteredEmployees.map((emp, rowIdx) => {
                              const empKey = makeRosterEmpKey(emp.fullName, emp.department);
                              const empLeaveMeta = isClsDepartment(emp.department)
                                ? clsLeaveCountByEmployeeKey.get(normalizeClsMatchName(emp.fullName))
                                : undefined;
                              const isEditingNote = editingNoteEmpKey === empKey;

                              return (
                                <tr
                                  key={`${emp.rowNumber}-${emp.fullName}`}
                                  className="his-table-row group"
                                >
                                  <td className="sticky left-0 z-10 bg-white dark:bg-[#162033] group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 px-1 py-1 text-center tabular-nums text-[#718096] dark:text-slate-400 border-r border-[#DFE7F0] dark:border-slate-800">
                                    {rowIdx + 1}
                                  </td>
                                  <td
                                    title={emp.department}
                                    className="sticky left-[40px] z-10 bg-white dark:bg-[#162033] group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 px-1.5 py-1 text-left text-[11px] text-[#475569] dark:text-slate-300 border-r border-[#DFE7F0] dark:border-slate-800 truncate"
                                  >
                                    {emp.department}
                                  </td>
                                  <td
                                    onClick={() => openRegisterModal(emp)}
                                    title={`Nhấp để mở biểu mẫu đăng ký lịch tuần cho ${emp.fullName}`}
                                    className="sticky left-[110px] z-10 bg-white dark:bg-[#162033] group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 px-2 py-1 text-left font-semibold text-[#263445] dark:text-white border-r border-[#DFE7F0] dark:border-slate-800 cursor-pointer hover:text-[#1976D2] dark:hover:text-sky-300"
                                  >
                                    <div className="flex items-center justify-between gap-1">
                                      <span className="truncate">{emp.fullName}</span>
                                      <Pencil className="w-3 h-3 text-[#1976D2] opacity-0 group-hover:opacity-80 shrink-0 transition-opacity" />
                                    </div>
                                    {(emp.hasLocalPending || (empLeaveMeta && empLeaveMeta.total > 0)) && (
                                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] leading-tight mt-0.5">
                                        {empLeaveMeta && empLeaveMeta.total > 0 && (
                                          <span
                                            className={`font-semibold tabular-nums ${
                                              empLeaveMeta.unmarked > 0
                                                ? 'text-amber-700 dark:text-amber-300'
                                                : 'text-emerald-700 dark:text-emerald-300'
                                            }`}
                                          >
                                            {empLeaveMeta.unmarked > 0
                                              ? `ĐK nghỉ: ${empLeaveMeta.unmarked} chưa đánh dấu`
                                              : `ĐK nghỉ: ${empLeaveMeta.total} (Khớp 0)`}
                                          </span>
                                        )}
                                        {emp.hasLocalPending && (
                                          <span className="font-semibold text-sky-600 dark:text-sky-400">
                                            Mới sửa
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                  <td
                                    title={emp.specialty || ''}
                                    className="sticky left-[262px] z-10 bg-white dark:bg-[#162033] group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 px-1 py-1 text-center text-[11px] text-[#475569] dark:text-slate-300 border-r border-[#CBD5E1] dark:border-slate-700 shadow-[2px_0_4px_-2px_rgba(15,53,91,0.12)] truncate"
                                  >
                                    {emp.specialty || '—'}
                                  </td>

                                  {activeWeek.slots.map((slot) => {
                                    if (!slot.dayInfo) {
                                      return (
                                        <td
                                          key={slot.weekdayIndex}
                                          className="px-0.5 py-1.5 text-center bg-slate-50/70 dark:bg-slate-900/40 border-r border-[#DFE7F0] dark:border-slate-800 text-slate-300"
                                        >
                                          ·
                                        </td>
                                      );
                                    }

                                    const dayStr = slot.dayInfo.day;
                                    const colIdx = colIdxByDay.get(dayStr) ?? -1;
                                    const selected = colIdx >= 0 && isCellSelected(rowIdx, colIdx);
                                    const isAnchor =
                                      anchorCell?.rowIdx === rowIdx && anchorCell?.colIdx === colIdx;
                                    const isEditing =
                                      editingCell?.rowIdx === rowIdx && editingCell?.colIdx === colIdx;
                                    const isDraftCell = Boolean(draftEdits[`${empKey}::${dayStr}`]);
                                    const isModifiedCell =
                                      isDraftCell || Boolean(emp.modifiedDays?.includes(dayStr));
                                    const originalCode = emp.originalDays
                                      ? normalizeRosterShiftCode(emp.originalDays[dayStr] || '')
                                      : isDraftCell
                                      ? draftEdits[`${empKey}::${dayStr}`].prevCode
                                      : '';

                                    const code = emp.days[dayStr] || '';
                                    const badge = getRosterBadgeDisplay(code);
                                    const leaveItem = isClsDepartment(emp.department)
                                      ? clsLeaveIndex.cellMap.get(`${empKey}::${dayStr}`)
                                      : undefined;
                                    const primaryLeave = leaveItem?.entries[0];
                                    const isUnmarkedLeave = Boolean(leaveItem && leaveItem.needsReview);
                                    const isMatchedLeave = Boolean(leaveItem && leaveItem.alreadyMarkedSame);

                                    const modifiedSuffix = isModifiedCell
                                      ? ` · Đã sửa (Gốc: ${originalCode || 'Trống'})`
                                      : '';
                                    const tooltipText =
                                      leaveItem && primaryLeave
                                        ? `${emp.fullName} · ${slot.weekdayLabel} (${slot.dayInfo.dateDisplay})\nTrên bảng: ${badge.description}${modifiedSuffix}\nĐK nghỉ (${primaryLeave.approvalStatusLabel}): ${primaryLeave.leaveTypeLabel} (${leaveItem.originLeaveCode}) -> Mặc định đánh dấu: 0${primaryLeave.reason ? ` · Lý do: ${primaryLeave.reason}` : ''}`
                                        : `${emp.fullName} · ${slot.weekdayLabel} (${slot.dayInfo.dateDisplay}): ${badge.description}${modifiedSuffix} (Nhấp đúp hoặc gõ để sửa)`;

                                    return (
                                      <td
                                        key={dayStr}
                                        onMouseDown={(e) => {
                                          if (e.button !== 0 || isEditing || colIdx < 0) return;
                                          if (e.shiftKey && anchorCell) {
                                            setFocusCell({ rowIdx, colIdx });
                                            dragStartPointRef.current = null;
                                            setIsDraggingSelection(false);
                                          } else {
                                            dragStartPointRef.current = {
                                              x: e.clientX,
                                              y: e.clientY,
                                            };
                                            setAnchorCell({ rowIdx, colIdx });
                                            setFocusCell({ rowIdx, colIdx });
                                            setIsDraggingSelection(true);
                                          }
                                          gridContainerRef.current?.focus({ preventScroll: true });
                                        }}
                                        onMouseEnter={(e) => {
                                          if (!isDraggingSelection || colIdx < 0) return;
                                          if ((e.buttons & 1) !== 1) {
                                            setIsDraggingSelection(false);
                                            dragStartPointRef.current = null;
                                            return;
                                          }
                                          const startPt = dragStartPointRef.current;
                                          if (
                                            startPt &&
                                            Math.hypot(
                                              e.clientX - startPt.x,
                                              e.clientY - startPt.y
                                            ) < 4
                                          ) {
                                            return;
                                          }
                                          setFocusCell({ rowIdx, colIdx });
                                        }}
                                        onDoubleClick={() => {
                                          if (colIdx < 0) return;
                                          setAnchorCell({ rowIdx, colIdx });
                                          setFocusCell({ rowIdx, colIdx });
                                          setEditingCell({ rowIdx, colIdx });
                                          setEditingText(normalizeRosterShiftCode(code));
                                        }}
                                        title={tooltipText}
                                        className={`relative p-0 text-center align-middle h-8 border-r border-[#DFE7F0] dark:border-slate-800 cursor-cell ${
                                          selected
                                            ? 'bg-sky-200/80 dark:bg-sky-800/55 ring-1 ring-inset ring-[#1976D2]'
                                            : isModifiedCell
                                            ? 'bg-indigo-100/85 dark:bg-indigo-950/55'
                                            : isUnmarkedLeave
                                            ? 'bg-amber-50/80 dark:bg-amber-950/25'
                                            : slot.dayInfo.isWeekend
                                            ? 'bg-amber-50/35 dark:bg-amber-950/10'
                                            : ''
                                        } ${isAnchor ? 'ring-2 ring-inset ring-[#155A9C] dark:ring-sky-400' : ''}`}
                                      >
                                        {isModifiedCell && !isEditing && (
                                          <span
                                            aria-hidden="true"
                                            className="pointer-events-none absolute top-0 left-0 w-0 h-0 border-t-[7px] border-r-[7px] border-t-indigo-600 dark:border-t-indigo-400 border-r-transparent"
                                          />
                                        )}
                                        {isEditing ? (
                                          <input
                                            autoFocus
                                            list="weekly-roster-symbols-datalist"
                                            value={editingText}
                                            onChange={(e) => setEditingText(e.target.value)}
                                            onBlur={() =>
                                              commitInlineEdit({ rowIdx, colIdx }, editingText)
                                            }
                                            onKeyDown={(e) => {
                                              if (e.key === 'Enter') {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                commitInlineEdit({ rowIdx, colIdx }, editingText);
                                                const nextR = Math.min(
                                                  filteredEmployees.length - 1,
                                                  rowIdx + 1
                                                );
                                                setAnchorCell({ rowIdx: nextR, colIdx });
                                                setFocusCell({ rowIdx: nextR, colIdx });
                                                gridContainerRef.current?.focus({ preventScroll: true });
                                              } else if (e.key === 'Tab') {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                commitInlineEdit({ rowIdx, colIdx }, editingText);
                                                const nextC = Math.min(
                                                  activeGridDays.length - 1,
                                                  colIdx + 1
                                                );
                                                setAnchorCell({ rowIdx, colIdx: nextC });
                                                setFocusCell({ rowIdx, colIdx: nextC });
                                                gridContainerRef.current?.focus({ preventScroll: true });
                                              } else if (e.key === 'Escape') {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                setEditingCell(null);
                                                gridContainerRef.current?.focus({ preventScroll: true });
                                              }
                                            }}
                                            className="w-full h-8 px-0.5 text-center font-mono text-[11px] font-bold bg-white dark:bg-slate-900 text-[#0F355B] dark:text-white focus:outline-none"
                                          />
                                        ) : (
                                          <span
                                            className={`relative inline-flex items-center justify-center min-w-[36px] h-6 px-1 rounded border text-[11px] font-bold tabular-nums ${
                                              isUnmarkedLeave && !badge.code
                                                ? 'bg-amber-100/90 text-amber-900 border-amber-400 border-dashed dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-600 ring-2 ring-amber-400/75'
                                                : isUnmarkedLeave
                                                ? `${badge.className} ring-2 ring-amber-400 dark:ring-amber-500`
                                                : isModifiedCell
                                                ? `${badge.className} ring-2 ring-indigo-500/85 dark:ring-indigo-400 shadow-2xs`
                                                : isMatchedLeave
                                                ? `${badge.className} ring-1 ring-emerald-500/80`
                                                : badge.className
                                            } ${
                                              isDraftCell
                                                ? 'underline decoration-amber-500 decoration-2'
                                                : ''
                                            }`}
                                          >
                                            {isUnmarkedLeave && !badge.code
                                              ? `${leaveItem!.suggestedCode}?`
                                              : badge.code || '—'}
                                            {leaveItem && (
                                              <span
                                                className={`absolute -top-1 -right-1 w-2 h-2 rounded-full border border-white dark:border-slate-900 ${
                                                  isUnmarkedLeave ? 'bg-amber-500' : 'bg-emerald-500'
                                                }`}
                                              />
                                            )}
                                          </span>
                                        )}
                                      </td>
                                    );
                                  })}

                                  <td
                                    onDoubleClick={() => {
                                      setEditingNoteEmpKey(empKey);
                                      setEditingNoteText(emp.note || '');
                                    }}
                                    title={
                                      emp.note
                                        ? `${emp.note} (Nhấp đúp để sửa ghi chú)`
                                        : 'Nhấp đúp để thêm ghi chú'
                                    }
                                    className={`px-1.5 py-1 text-left text-[11px] cursor-text ${
                                      draftNotes[empKey] || emp.modifiedNote
                                        ? 'bg-indigo-100/75 dark:bg-indigo-950/45 text-indigo-900 dark:text-indigo-200 font-medium'
                                        : 'text-[#475569] dark:text-slate-300'
                                    }`}
                                  >
                                    {isEditingNote ? (
                                      <input
                                        autoFocus
                                        type="text"
                                        maxLength={500}
                                        value={editingNoteText}
                                        onChange={(e) => setEditingNoteText(e.target.value)}
                                        onBlur={() => {
                                          if (skipNoteBlurRef.current) {
                                            skipNoteBlurRef.current = false;
                                            return;
                                          }
                                          commitInlineNote(emp, editingNoteText);
                                        }}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            skipNoteBlurRef.current = true;
                                            commitInlineNote(emp, editingNoteText);
                                          } else if (e.key === 'Escape') {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            skipNoteBlurRef.current = true;
                                            setEditingNoteEmpKey(null);
                                          }
                                        }}
                                        placeholder="Nhập ghi chú..."
                                        className="w-full h-7 px-1.5 text-[11px] bg-white dark:bg-slate-900 border border-[#1976D2] rounded focus:outline-none text-[#263445] dark:text-white"
                                      />
                                    ) : (
                                      <span
                                        className={`line-clamp-2 break-words ${
                                          draftNotes[empKey]
                                            ? 'underline decoration-amber-500 decoration-2 font-medium'
                                            : ''
                                        }`}
                                      >
                                        {emp.note || ''}
                                      </span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Mobile-First Touch Cards */}
                  <div className="md:hidden space-y-2.5">
                    {filteredEmployees.length === 0 ? (
                      <div className="his-panel p-6 text-center text-xs text-[#718096] dark:text-slate-400">
                        Không tìm thấy nhân sự phù hợp.
                      </div>
                    ) : (
                      filteredEmployees.map((emp, idx) => {
                        const empKey = normalizeClsMatchName(emp.fullName);
                        const empLeaveMeta = isClsDepartment(emp.department)
                          ? clsLeaveCountByEmployeeKey.get(empKey)
                          : undefined;
                        return (
                          <div
                            key={`${emp.rowNumber}-${emp.fullName}`}
                            className="his-panel p-3.5 space-y-2.5"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[11px] font-bold text-[#718096] dark:text-slate-400 tabular-nums">
                                    #{idx + 1}
                                  </span>
                                  <h3 className="text-sm font-bold text-[#263445] dark:text-white truncate">
                                    {emp.fullName}
                                  </h3>
                                </div>
                                <div className="text-xs text-[#718096] dark:text-slate-400 mt-0.5">
                                  {emp.department}
                                  {emp.specialty ? ` · ${emp.specialty}` : ''} · Công:{' '}
                                  <strong className="tabular-nums text-[#263445] dark:text-slate-200">
                                    {emp.totalWorkDays}
                                  </strong>
                                  {empLeaveMeta && empLeaveMeta.total > 0 && (
                                    <span className="ml-1.5 font-semibold text-amber-700 dark:text-amber-300">
                                      · {empLeaveMeta.total} ngày ĐK nghỉ
                                    </span>
                                  )}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => openRegisterModal(emp)}
                                className="inline-flex items-center justify-center min-h-[40px] px-3 py-1.5 rounded-lg bg-[#EAF4FF] dark:bg-sky-950/50 text-[#155A9C] dark:text-sky-300 border border-[#BFDBFE] dark:border-sky-800 text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
                              >
                                Đăng ký
                              </button>
                            </div>

                            <div className="grid grid-cols-7 gap-1">
                              {activeWeek.slots.map((slot) => {
                                if (!slot.dayInfo) {
                                  return (
                                    <div
                                      key={slot.weekdayIndex}
                                      className="min-h-[48px] rounded-lg border border-dashed border-slate-200 dark:border-slate-800 flex flex-col items-center justify-center text-[10px] text-slate-400"
                                    >
                                      <span>{slot.weekdayShort}</span>
                                      <span>·</span>
                                    </div>
                                  );
                                }
                                const dayStr = slot.dayInfo.day;
                                const code = emp.days[dayStr] || '';
                                const badge = getRosterBadgeDisplay(code);
                                const isModifiedCell =
                                  Boolean(draftEdits[`${empKey}::${dayStr}`]) ||
                                  Boolean(emp.modifiedDays?.includes(dayStr));
                                const leaveItem = isClsDepartment(emp.department)
                                  ? clsLeaveIndex.cellMap.get(`${empKey}::${dayStr}`)
                                  : undefined;
                                const isUnmarkedLeave = Boolean(leaveItem && leaveItem.needsReview);
                                return (
                                  <button
                                    key={dayStr}
                                    type="button"
                                    onClick={() => openRegisterModal(emp)}
                                    className={`relative min-h-[48px] rounded-lg border flex flex-col items-center justify-center gap-0.5 p-1 cursor-pointer ${
                                      isUnmarkedLeave && !badge.code
                                        ? 'bg-amber-100/90 text-amber-900 border-amber-400 border-dashed dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-600 ring-2 ring-amber-400/75'
                                        : isUnmarkedLeave
                                        ? `${badge.className} ring-2 ring-amber-400`
                                        : isModifiedCell
                                        ? `${badge.className} ring-2 ring-indigo-500 dark:ring-indigo-400`
                                        : badge.className
                                    }`}
                                    title={`${slot.weekdayLabel} (${slot.dayInfo.dateShort}): ${badge.description}${isModifiedCell ? ' · Đã chỉnh sửa' : ''}`}
                                  >
                                    {isModifiedCell && (
                                      <span
                                        aria-hidden="true"
                                        className="pointer-events-none absolute top-0 left-0 w-0 h-0 border-t-[6px] border-r-[6px] border-t-indigo-600 dark:border-t-indigo-400 border-r-transparent rounded-tl-sm"
                                      />
                                    )}
                                    <span className="text-[10px] font-medium opacity-80 leading-none">
                                      {slot.weekdayShort}
                                    </span>
                                    <span className="text-xs font-bold tabular-nums leading-none">
                                      {isUnmarkedLeave && !badge.code
                                        ? `${leaveItem!.suggestedCode}?`
                                        : badge.code || '—'}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>

                            {emp.note && (
                              <div className="text-[11px] text-[#475569] dark:text-slate-300 pt-1 border-t border-[#DFE7F0] dark:border-slate-800">
                                <span className="font-semibold">Ghi chú:</span> {emp.note}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </>
              )}

              {/* MONTHLY OVERVIEW VIEW (Full Spreadsheet Editing Enabled) */}
              {viewMode === 'monthly' && (
                <div className="his-panel overflow-hidden">
                  <div className="overflow-x-auto max-h-[72vh] custom-scrollbar select-none">
                    <table className="w-full border-collapse text-xs">
                      <thead className="sticky top-0 z-20">
                        <tr className="his-table-head">
                          <th className="sticky left-0 z-30 bg-[#F4F7FB] dark:bg-[#1E293B] w-11 min-w-[44px] px-1.5 py-1.5 text-center border-r border-[#DFE7F0] dark:border-slate-700">
                            STT
                          </th>
                          <th className="sticky left-[44px] z-30 bg-[#F4F7FB] dark:bg-[#1E293B] w-24 min-w-[96px] px-2 py-1.5 text-left border-r border-[#DFE7F0] dark:border-slate-700">
                            Khoa/ phòng
                          </th>
                          <th className="sticky left-[140px] z-30 bg-[#F4F7FB] dark:bg-[#1E293B] w-44 min-w-[176px] px-2 py-1.5 text-left border-r border-[#CBD5E1] dark:border-slate-600 shadow-[2px_0_4px_-2px_rgba(15,53,91,0.12)]">
                            Họ và Tên
                          </th>

                          {sheetData.dayColumns.map((dayCol) => (
                            <th
                              key={dayCol.day}
                              className={`min-w-[42px] px-1 py-1 text-center border-r border-[#DFE7F0] dark:border-slate-700 ${
                                dayCol.isWeekend
                                  ? 'bg-amber-50/90 dark:bg-amber-950/35 text-amber-900 dark:text-amber-200'
                                  : 'bg-[#F4F7FB] dark:bg-[#1E293B]'
                              }`}
                            >
                              <div className="tabular-nums">{dayCol.day}</div>
                              <div className="text-[9px] font-normal opacity-80">
                                {dayCol.weekdayShort}
                              </div>
                            </th>
                          ))}

                          <th className="md:sticky md:right-[212px] md:z-30 bg-[#EEF6FF] dark:bg-sky-950/60 w-[72px] min-w-[72px] px-1.5 py-1.5 text-center border-l border-[#CBD5E1] dark:border-slate-600 border-r border-[#DFE7F0] dark:border-slate-700 shadow-[-2px_0_4px_-2px_rgba(15,53,91,0.1)]">
                            Tổng công
                          </th>
                          <th className="md:sticky md:right-[140px] md:z-30 bg-[#FFFBEB] dark:bg-amber-950/50 w-[72px] min-w-[72px] px-1.5 py-1.5 text-center border-r border-[#DFE7F0] dark:border-slate-700">
                            Cộng phép
                          </th>
                          <th className="md:sticky md:right-0 md:z-30 bg-[#F4F7FB] dark:bg-[#1E293B] w-[140px] min-w-[140px] px-2 py-1.5 text-left">
                            Ghi chú
                          </th>
                        </tr>
                      </thead>

                      <tbody>
                        {filteredEmployees.length === 0 ? (
                          <tr>
                            <td
                              colSpan={sheetData.dayColumns.length + 6}
                              className="py-10 text-center text-xs text-[#718096] dark:text-slate-400"
                            >
                              Không tìm thấy nhân sự phù hợp với bộ lọc hiện tại.
                            </td>
                          </tr>
                        ) : (
                          filteredEmployees.map((emp, rowIdx) => {
                            const empKey = makeRosterEmpKey(emp.fullName, emp.department);
                            const isCls = isClsDepartment(emp.department);
                            const isEditingNote = editingNoteEmpKey === empKey;

                            return (
                              <tr
                                key={`${emp.rowNumber}-${emp.fullName}`}
                                className="his-table-row group"
                              >
                                <td className="sticky left-0 z-10 bg-white dark:bg-[#162033] group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 px-1.5 py-1.5 text-center tabular-nums text-[#718096] dark:text-slate-400 border-r border-[#DFE7F0] dark:border-slate-800">
                                  {rowIdx + 1}
                                </td>
                                <td
                                  title={emp.department}
                                  className="sticky left-[44px] z-10 bg-white dark:bg-[#162033] group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 px-2 py-1.5 text-left text-[#475569] dark:text-slate-300 border-r border-[#DFE7F0] dark:border-slate-800 truncate max-w-[96px]"
                                >
                                  {emp.department}
                                </td>
                                <td
                                  onClick={() => openRegisterModal(emp)}
                                  title={`Nhấp để mở biểu mẫu đăng ký tuần cho ${emp.fullName}`}
                                  className="sticky left-[140px] z-10 bg-white dark:bg-[#162033] group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 px-2 py-1.5 text-left font-semibold text-[#263445] dark:text-white border-r border-[#CBD5E1] dark:border-slate-700 shadow-[2px_0_4px_-2px_rgba(15,53,91,0.12)] whitespace-nowrap cursor-pointer hover:text-[#1976D2] dark:hover:text-sky-300"
                                >
                                  {emp.fullName}
                                </td>

                                {sheetData.dayColumns.map((dayCol, colIdx) => {
                                  const selected = isCellSelected(rowIdx, colIdx);
                                  const isAnchor =
                                    anchorCell?.rowIdx === rowIdx && anchorCell?.colIdx === colIdx;
                                  const isEditing =
                                    editingCell?.rowIdx === rowIdx && editingCell?.colIdx === colIdx;
                                  const isDraftCell = Boolean(
                                    draftEdits[`${empKey}::${dayCol.day}`]
                                  );
                                  const isModifiedCell =
                                    isDraftCell || Boolean(emp.modifiedDays?.includes(dayCol.day));
                                  const originalCode = emp.originalDays
                                    ? normalizeRosterShiftCode(emp.originalDays[dayCol.day] || '')
                                    : isDraftCell
                                    ? draftEdits[`${empKey}::${dayCol.day}`].prevCode
                                    : '';

                                  const code = emp.days[dayCol.day] || '';
                                  const badge = getRosterBadgeDisplay(code);
                                  const leaveItem = isCls
                                    ? clsLeaveIndex.cellMap.get(`${empKey}::${dayCol.day}`)
                                    : undefined;
                                  const isUnmarkedLeave = Boolean(leaveItem && leaveItem.needsReview);
                                  const modifiedSuffix = isModifiedCell
                                    ? ` · Đã sửa (Gốc: ${originalCode || 'Trống'})`
                                    : '';

                                  return (
                                    <td
                                      key={dayCol.day}
                                      onMouseDown={(e) => {
                                        if (e.button !== 0 || isEditing) return;
                                        if (e.shiftKey && anchorCell) {
                                          setFocusCell({ rowIdx, colIdx });
                                          dragStartPointRef.current = null;
                                          setIsDraggingSelection(false);
                                        } else {
                                          dragStartPointRef.current = {
                                            x: e.clientX,
                                            y: e.clientY,
                                          };
                                          setAnchorCell({ rowIdx, colIdx });
                                          setFocusCell({ rowIdx, colIdx });
                                          setIsDraggingSelection(true);
                                        }
                                        gridContainerRef.current?.focus({ preventScroll: true });
                                      }}
                                      onMouseEnter={(e) => {
                                        if (!isDraggingSelection) return;
                                        if ((e.buttons & 1) !== 1) {
                                          setIsDraggingSelection(false);
                                          dragStartPointRef.current = null;
                                          return;
                                        }
                                        const startPt = dragStartPointRef.current;
                                        if (
                                          startPt &&
                                          Math.hypot(
                                            e.clientX - startPt.x,
                                            e.clientY - startPt.y
                                          ) < 4
                                        ) {
                                          return;
                                        }
                                        setFocusCell({ rowIdx, colIdx });
                                      }}
                                      onDoubleClick={() => {
                                        setAnchorCell({ rowIdx, colIdx });
                                        setFocusCell({ rowIdx, colIdx });
                                        setEditingCell({ rowIdx, colIdx });
                                        setEditingText(normalizeRosterShiftCode(code));
                                      }}
                                      title={
                                        leaveItem
                                          ? `${emp.fullName} · ${dayCol.dateDisplay}: ${badge.description}${modifiedSuffix} · ĐK nghỉ: ${leaveItem.entries[0].leaveTypeLabel} (${leaveItem.originLeaveCode}) -> Mặc định đánh dấu: 0`
                                          : `${emp.fullName} · ${dayCol.dateDisplay}: ${badge.description}${modifiedSuffix} (Nhấp đúp hoặc gõ để sửa)`
                                      }
                                      className={`relative p-0 text-center align-middle h-8 border-r border-[#DFE7F0] dark:border-slate-800 cursor-cell ${
                                        selected
                                          ? 'bg-sky-200/80 dark:bg-sky-800/55 ring-1 ring-inset ring-[#1976D2]'
                                          : isModifiedCell
                                          ? 'bg-indigo-100/85 dark:bg-indigo-950/55'
                                          : isUnmarkedLeave
                                          ? 'bg-amber-50/75 dark:bg-amber-950/20'
                                          : dayCol.isWeekend
                                          ? 'bg-amber-50/35 dark:bg-amber-950/10'
                                          : ''
                                      } ${isAnchor ? 'ring-2 ring-inset ring-[#155A9C] dark:ring-sky-400' : ''}`}
                                    >
                                      {isModifiedCell && !isEditing && (
                                        <span
                                          aria-hidden="true"
                                          className="pointer-events-none absolute top-0 left-0 w-0 h-0 border-t-[6px] border-r-[6px] border-t-indigo-600 dark:border-t-indigo-400 border-r-transparent"
                                        />
                                      )}
                                      {isEditing ? (
                                        <input
                                          autoFocus
                                          list="weekly-roster-symbols-datalist"
                                          value={editingText}
                                          onChange={(e) => setEditingText(e.target.value)}
                                          onBlur={() =>
                                            commitInlineEdit({ rowIdx, colIdx }, editingText)
                                          }
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter') {
                                              e.preventDefault();
                                              e.stopPropagation();
                                              commitInlineEdit({ rowIdx, colIdx }, editingText);
                                              const nextR = Math.min(
                                                filteredEmployees.length - 1,
                                                rowIdx + 1
                                              );
                                              setAnchorCell({ rowIdx: nextR, colIdx });
                                              setFocusCell({ rowIdx: nextR, colIdx });
                                              gridContainerRef.current?.focus({ preventScroll: true });
                                            } else if (e.key === 'Tab') {
                                              e.preventDefault();
                                              e.stopPropagation();
                                              commitInlineEdit({ rowIdx, colIdx }, editingText);
                                              const nextC = Math.min(
                                                activeGridDays.length - 1,
                                                colIdx + 1
                                              );
                                              setAnchorCell({ rowIdx, colIdx: nextC });
                                              setFocusCell({ rowIdx, colIdx: nextC });
                                              gridContainerRef.current?.focus({ preventScroll: true });
                                            } else if (e.key === 'Escape') {
                                              e.preventDefault();
                                              e.stopPropagation();
                                              setEditingCell(null);
                                              gridContainerRef.current?.focus({ preventScroll: true });
                                            }
                                          }}
                                          className="w-full h-8 px-0.5 text-center font-mono text-[10px] font-bold bg-white dark:bg-slate-900 text-[#0F355B] dark:text-white focus:outline-none"
                                        />
                                      ) : (
                                        <span
                                          className={`inline-flex items-center justify-center min-w-[32px] h-6 px-1 rounded border text-[10px] font-bold tabular-nums ${
                                            isUnmarkedLeave && !badge.code
                                              ? 'bg-amber-100/90 text-amber-900 border-amber-400 border-dashed ring-1 ring-amber-400'
                                              : isUnmarkedLeave
                                              ? `${badge.className} ring-2 ring-amber-400`
                                              : isModifiedCell
                                              ? `${badge.className} ring-2 ring-indigo-500/85 dark:ring-indigo-400 shadow-2xs`
                                              : leaveItem
                                              ? `${badge.className} ring-1 ring-emerald-500/75`
                                              : badge.className
                                          } ${
                                            isDraftCell
                                              ? 'underline decoration-amber-500 decoration-2'
                                              : ''
                                          }`}
                                        >
                                          {isUnmarkedLeave && !badge.code
                                            ? `${leaveItem!.suggestedCode}?`
                                            : badge.code || (isModifiedCell ? '—' : '')}
                                        </span>
                                      )}
                                    </td>
                                  );
                                })}

                                <td className="md:sticky md:right-[212px] md:z-10 bg-[#F8FBFF] dark:bg-slate-900 group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 px-1.5 py-1.5 text-center font-bold text-[#155A9C] dark:text-sky-300 tabular-nums border-l border-[#CBD5E1] dark:border-slate-700 border-r border-[#DFE7F0] dark:border-slate-800 shadow-[-2px_0_4px_-2px_rgba(15,53,91,0.1)]">
                                  {emp.totalWorkDays}
                                </td>
                                <td className="md:sticky md:right-[140px] md:z-10 bg-[#FFFDF4] dark:bg-slate-900 group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 px-1.5 py-1.5 text-center font-bold text-amber-700 dark:text-amber-300 tabular-nums border-r border-[#DFE7F0] dark:border-slate-800">
                                  {emp.totalLeaveDays}
                                </td>
                                <td
                                  onDoubleClick={() => {
                                    setEditingNoteEmpKey(empKey);
                                    setEditingNoteText(emp.note || '');
                                  }}
                                  title={
                                    emp.note
                                      ? `${emp.note} (Nhấp đúp để sửa ghi chú)`
                                      : 'Nhấp đúp để thêm ghi chú'
                                  }
                                  className={`md:sticky md:right-0 md:z-10 px-2 py-1.5 text-left text-[11px] max-w-[140px] truncate cursor-text ${
                                    draftNotes[empKey] || emp.modifiedNote
                                      ? 'bg-indigo-100/85 dark:bg-indigo-950/55 text-indigo-900 dark:text-indigo-200 font-medium'
                                      : 'bg-white dark:bg-[#162033] group-hover:bg-[#EAF4FF]/60 dark:group-hover:bg-slate-800/70 text-[#475569] dark:text-slate-300'
                                  }`}
                                >
                                  {isEditingNote ? (
                                    <input
                                      autoFocus
                                      type="text"
                                      maxLength={500}
                                      value={editingNoteText}
                                      onChange={(e) => setEditingNoteText(e.target.value)}
                                      onBlur={() => {
                                        if (skipNoteBlurRef.current) {
                                          skipNoteBlurRef.current = false;
                                          return;
                                        }
                                        commitInlineNote(emp, editingNoteText);
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          skipNoteBlurRef.current = true;
                                          commitInlineNote(emp, editingNoteText);
                                        } else if (e.key === 'Escape') {
                                          e.preventDefault();
                                          e.stopPropagation();
                                          skipNoteBlurRef.current = true;
                                          setEditingNoteEmpKey(null);
                                        }
                                      }}
                                      placeholder="Nhập ghi chú..."
                                      className="w-full h-6 px-1 text-[11px] bg-white dark:bg-slate-900 border border-[#1976D2] rounded focus:outline-none text-[#263445] dark:text-white"
                                    />
                                  ) : (
                                    <span
                                      className={
                                        draftNotes[empKey]
                                          ? 'underline decoration-amber-500 decoration-2 font-medium'
                                          : ''
                                      }
                                    >
                                      {emp.note || ''}
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Dedicated A4 Landscape Hospital Print Layout */}
      {sheetData && activeWeek && (
        <div className="hidden print:block text-black bg-white p-2 font-serif">
          <div className="flex items-start justify-between text-[11px] font-bold mb-3">
            <div className="text-center leading-snug">
              <div>BỆNH VIỆN SÔNG THƯƠNG BẮC GIANG</div>
              <div>PHÒNG ĐIỀU DƯỠNG - KIỂM SOÁT NHIỄM KHUẨN</div>
              <div className="w-36 border-b border-black mx-auto mt-0.5" />
            </div>
            <div className="text-center leading-snug">
              <div>CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM</div>
              <div className="font-semibold">Độc lập - Tự do - Hạnh phúc</div>
              <div className="w-32 border-b border-black mx-auto mt-0.5" />
            </div>
          </div>

          <div className="text-center mb-3">
            <h1 className="text-[15px] font-bold uppercase">
              LỊCH ĐĂNG KÝ LÀM VIỆC {activeWeek.label.toUpperCase()} ({activeWeek.rangeLabel})
            </h1>
            <p className="text-[11px] italic mt-0.5">
              {departmentFilter !== 'ALL' ? `Khoa/Phòng: ${departmentFilter} · ` : 'Tổng hợp toàn viện · '}
              Bảng dữ liệu: {activeSheetName} · Tổng nhân sự: {filteredEmployees.length} người
            </p>
          </div>

          <table className="w-full border-collapse text-[10px]">
            <thead>
              <tr className="bg-slate-100">
                <th className="border border-black px-1 py-1.5 text-center w-8">STT</th>
                <th className="border border-black px-1.5 py-1.5 text-left w-28">Khoa/ phòng</th>
                <th className="border border-black px-1.5 py-1.5 text-left w-40">Họ và Tên</th>
                <th className="border border-black px-1 py-1.5 text-center w-16">Chuyên ngành</th>
                {activeWeek.slots.map((slot) => (
                  <th key={slot.weekdayIndex} className="border border-black px-1 py-1 text-center w-14">
                    <div>{slot.weekdayLabel}</div>
                    <div className="font-normal text-[9px]">
                      {slot.dayInfo ? slot.dayInfo.dateShort : ''}
                    </div>
                  </th>
                ))}
                <th className="border border-black px-1.5 py-1.5 text-left">Ghi chú</th>
              </tr>
            </thead>
            <tbody>
              {filteredEmployees.map((emp, idx) => (
                <tr key={`print-${emp.rowNumber}-${emp.fullName}`}>
                  <td className="border border-black px-1 py-1 text-center tabular-nums">{idx + 1}</td>
                  <td className="border border-black px-1.5 py-1 text-left">{emp.department}</td>
                  <td className="border border-black px-1.5 py-1 text-left font-semibold">{emp.fullName}</td>
                  <td className="border border-black px-1 py-1 text-center">{emp.specialty || ''}</td>
                  {activeWeek.slots.map((slot) => {
                    const code = slot.dayInfo ? emp.days[slot.dayInfo.day] || '' : '';
                    const badge = getRosterBadgeDisplay(code);
                    return (
                      <td
                        key={slot.weekdayIndex}
                        className="border border-black px-1 py-1 text-center font-bold tabular-nums"
                        style={{ backgroundColor: badge.printFillHex }}
                      >
                        {badge.code}
                      </td>
                    );
                  })}
                  <td className="border border-black px-1.5 py-1 text-left">{emp.note || ''}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="grid grid-cols-2 gap-8 mt-5 text-center text-[11px]">
            <div className="pt-4">
              <div className="font-bold uppercase">TRƯỞNG KHOA / PHỤ TRÁCH BỘ PHẬN</div>
              <div className="italic text-[10px]">(Ký, ghi rõ họ tên)</div>
              <div className="h-16" />
            </div>
            <div>
              <div className="italic text-[10px] mb-1">
                Bắc Giang, ngày {String(printToday.getDate()).padStart(2, '0')} tháng{' '}
                {String(printToday.getMonth() + 1).padStart(2, '0')} năm {printToday.getFullYear()}
              </div>
              <div className="font-bold uppercase">PHÒNG ĐIỀU DƯỠNG - KIỂM SOÁT NHIỄM KHUẨN</div>
              <div className="italic text-[10px]">(Ký, xác nhận)</div>
              <div className="h-16" />
            </div>
          </div>
        </div>
      )}

      {/* Reset Confirmation Modal */}
      {isResetConfirmOpen && (
        <div
          className="fixed inset-0 z-[86] flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="weekly-roster-reset-title"
        >
          <div className="w-full max-w-md bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 bg-rose-700 text-white">
              <div className="flex items-center gap-2 text-sm font-bold" id="weekly-roster-reset-title">
                <RotateCcw className="w-4 h-4" />
                <span>Khôi phục dữ liệu gốc</span>
              </div>
              <button
                type="button"
                disabled={isResetting}
                onClick={() => setIsResetConfirmOpen(false)}
                className="p-1 rounded-lg hover:bg-white/15 cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-2.5 text-xs text-[#475569] dark:text-slate-300">
              <p>
                Bạn có chắc chắn muốn loại bỏ toàn bộ phần đã chỉnh sửa trên bảng{' '}
                <strong className="text-[#263445] dark:text-white">{activeSheetName}</strong> (
                <strong className="text-rose-600 dark:text-rose-400 tabular-nums">
                  {totalModifiedCellsCount} ô/ghi chú đã sửa
                </strong>
                ) và khôi phục lại nguyên trạng dữ liệu gốc ban đầu từ Google Sheet không?
              </p>
              <p className="text-[11px] text-[#718096] dark:text-slate-400">
                Thao tác này sẽ xóa toàn bộ các thay đổi lưu tạm trên hệ thống cho tháng này và tải lại dữ liệu gốc.
              </p>
            </div>
            <div className="flex justify-end gap-2 px-4 py-3 border-t border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-[#0D1628]">
              <button
                type="button"
                disabled={isResetting}
                onClick={() => setIsResetConfirmOpen(false)}
                className="px-3.5 py-1.5 text-xs his-btn-secondary cursor-pointer disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={isResetting}
                onClick={() => void handleResetToOriginal()}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-lg bg-rose-600 hover:bg-rose-700 text-white cursor-pointer disabled:opacity-60"
              >
                {isResetting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                <span>Khôi phục dữ liệu gốc</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Paste from Excel Fallback Modal */}
      {isPasteModalOpen && (
        <div
          className="fixed inset-0 z-[86] flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="weekly-roster-paste-title"
        >
          <div className="w-full max-w-lg bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 bg-[#0F355B] text-white">
              <div className="flex items-center gap-2 text-sm font-bold" id="weekly-roster-paste-title">
                <ClipboardPaste className="w-4 h-4" />
                <span>Dán dữ liệu từ Excel vào bảng lịch</span>
              </div>
              <button
                type="button"
                onClick={() => setIsPasteModalOpen(false)}
                className="p-1 rounded-lg hover:bg-white/15 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <p className="text-xs text-[#475569] dark:text-slate-300">
                Nhấn <kbd className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border font-mono text-[10px]">Ctrl+V</kbd> vùng ô đã sao chép từ Excel vào khung bên dưới để dán bắt đầu từ{' '}
                <strong>{selectedCoordLabel || 'ô đầu tiên của bảng'}</strong>:
              </p>
              <textarea
                autoFocus
                rows={6}
                value={pasteModalText}
                onChange={(e) => setPasteModalText(e.target.value)}
                placeholder={'X\tX\t0\tX\tX\t0\t0'}
                className="w-full p-2.5 text-xs font-mono his-input"
              />
            </div>
            <div className="flex justify-end gap-2 px-4 py-3 border-t border-[#DFE7F0] dark:border-slate-700 bg-[#F4F7FB] dark:bg-[#0D1628]">
              <button
                type="button"
                onClick={() => setIsPasteModalOpen(false)}
                className="px-3.5 py-1.5 text-xs his-btn-secondary cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={() => {
                  processRosterTsvPaste(pasteModalText);
                  setIsPasteModalOpen(false);
                }}
                disabled={!pasteModalText.trim()}
                className="px-4 py-1.5 text-xs his-btn-primary cursor-pointer disabled:opacity-50"
              >
                Áp dụng vào bảng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Weekly Registration Modal */}
      {sheetData && (
        <WeeklyRosterRegistrationModal
          isOpen={isRegisterModalOpen}
          sheetName={activeSheetName}
          employees={mergedEmployees}
          departments={sheetData.departments}
          weeks={monthWeeks}
          initialWeekNumber={activeWeek?.weekNumber || 1}
          initialDepartment={registerTargetDepartment}
          initialEmployeeName={registerTargetEmployee}
          hasAppsScriptUrl={config.hasAppsScriptUrl}
          onClose={() => setIsRegisterModalOpen(false)}
          onSubmit={handleSubmitRegistration}
        />
      )}

      {/* Connection Settings Modal */}
      <WeeklyRosterSettingsModal
        isOpen={isSettingsOpen}
        config={config}
        onClose={() => setIsSettingsOpen(false)}
        onSaveUrl={handleSaveConfigUrl}
      />

      {/* CLS Leave Cross-Check & Review Modal */}
      <WeeklyRosterLeaveReviewModal
        isOpen={isLeaveReviewOpen}
        sheetName={activeSheetName}
        scopeLabel={
          viewMode === 'weekly' && activeWeek
            ? `${activeWeek.label} (${activeWeek.rangeLabel})`
            : `Cả tháng ${String(selectedMonth).padStart(2, '0')}/${selectedYear}`
        }
        items={scopedClsReviewItems}
        onClose={() => setIsLeaveReviewOpen(false)}
        onApplySelections={handleApplyClsLeaveSelections}
      />
    </div>
  );
};
