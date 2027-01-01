import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  Eraser,
  FileSpreadsheet,
  GripVertical,
  Loader2,
  Lock,
  Printer,
  Redo2,
  RotateCcw,
  Save,
  Search,
  Undo2,
  Unlock,
  Upload,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react';
import type { StaffProfile } from '../../types/hospital';
import { storageService } from '../../services/storageService';
import { weeklyRosterService } from '../../services/weeklyRosterService';
import { normalizeLinkText } from '../../utils/entityLinking';
import type {
  AttendanceEmployeeSummary,
  AttendancePeriodMeta,
  AttendanceRecordCell,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
  ClipboardPasteCellChange,
  ClipboardPasteValidationResult,
} from '../../types/attendance';
import type { BatchRecordChangeInput } from '../../services/attendanceService';
import type { ResolvedPermissions } from '../../utils/rbac';
import {
  buildSymbolLookupMap,
  calculateEmployeeMonthSummary,
  extractWeightsFromRule,
  formatAttendanceRoomAbbreviation,
  formatAttendanceSymbolTwoLine,
  formatMonthDayLabel,
  getDaysInMonth,
  getSymbolBadgeStyle,
  isWeekendDay,
  matchPublicHoliday,
  normalizeAttendanceSymbolKey,
  parseExcelClipboardMatrix,
  resolveAttendanceSymbol,
  serializeMatrixToExcelTsv,
  validateClipboardPaste,
} from '../../utils/attendanceEngine';
import {
  downloadMonthlyAttendanceTemplate,
  exportMonthlyAttendanceToXlsx,
  parseMonthlyAttendanceExcelFile,
  type MonthlyAttendanceImportPreview,
} from '../../utils/attendanceExcel';
import {
  applyAttendanceStaffOrder,
  moveStaffOrderItem,
  moveStaffOrderToPosition,
  reorderStaffOrderIds,
  sortStaffIdsByPreset,
} from '../../utils/attendanceStaffOrder';
import {
  getStaffPeriodStatusInfo,
  type StaffPeriodBadgeTone,
  type StaffPeriodStatusInfo,
} from '../../utils/staffStatus';
import {
  buildBoundsFromCoords,
  buildBulkFillBatch,
  collectSelectedRowAndDaySets,
  computeEffectiveSelectedKeys,
  getSelectionBoundingBox,
  isSelectionContiguousRect,
  makeAttendanceCellKey,
  sortSelectedCoords,
  type ActiveRangeMode,
} from '../../utils/attendanceSelection';
import { AttendanceUnknownSymbolModal } from './AttendanceUnknownSymbolModal';
import { AttendancePasteModal } from './AttendancePasteModal';
import { AttendanceCopyRangeModal } from './AttendanceCopyRangeModal';

interface AttendanceMonthlyGridProps {
  year: number;
  month: number;
  onChangePeriod: (year: number, month: number) => void;
  staffList: StaffProfile[];
  allScopedStaffList?: StaffProfile[];
  excludedStaffIds?: string[];
  recordedUserIds?: Set<string>;
  defaultStaffOrderIds?: string[];
  cells: AttendanceRecordCell[];
  symbols: AttendanceSymbolRule[];
  settings: AttendanceSettingsConfig;
  periodMeta: AttendancePeriodMeta;
  permissions: ResolvedPermissions;
  onSaveBatch: (payload: {
    mode: 'manual' | 'bulk_paste' | 'excel_import';
    changes: BatchRecordChangeInput[];
    forceOverwrite?: boolean;
    importSource?: string;
    importSummary?: {
      fileName: string;
      totalRows: number;
      importedCount: number;
      skippedCount: number;
    };
  }) => Promise<void>;
  onSaveStaffOrder?: (
    reorderedVisibleIds: string[],
    resetToDefault?: boolean,
    nextExcludedIds?: string[],
    options?: { scope?: 'period' | 'all' }
  ) => Promise<void>;
  onUpdatePeriodMeta: (patch: {
    status?: 'open' | 'locked';
    signers?: Partial<AttendancePeriodMeta['signers']>;
  }) => Promise<void>;
  onReloadMonth: () => Promise<void>;
  onShowToast: (title: string, message: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

interface CellCoord {
  rowIdx: number;
  day: number;
}

interface PendingDraftChange {
  userId: string;
  employeeName: string;
  dayOfMonth: number;
  prevSymbol: string;
  nextSymbol: string;
  rawSymbol?: string;
}

const WEEKDAY_SHORT_VI = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];

type FluctuationFilterKey = 'ALL' | 'JOINED' | 'RESIGNED' | 'LEAVE' | 'LEGACY' | 'SPECIAL';

function getPeriodBadgeClasses(tone?: StaffPeriodBadgeTone): string {
  switch (tone) {
    case 'emerald':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800';
    case 'rose':
      return 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800';
    case 'purple':
      return 'bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-950/50 dark:text-purple-300 dark:border-purple-800';
    case 'amber':
      return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800';
    case 'sky':
      return 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800';
    default:
      return 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
  }
}

function matchesFluctuationFilter(
  info: StaffPeriodStatusInfo | undefined,
  filter: FluctuationFilterKey
): boolean {
  if (filter === 'ALL') return true;
  if (!info) return false;
  switch (filter) {
    case 'JOINED':
      return info.kind === 'joined' || info.kind === 'rehired';
    case 'RESIGNED':
      return info.kind === 'resigned';
    case 'LEAVE':
      return info.kind === 'maternity' || info.kind === 'unpaid_leave';
    case 'LEGACY':
      return info.kind === 'resigned_legacy';
    case 'SPECIAL':
      return info.kind === 'probation' || info.kind === 'part_time';
    default:
      return true;
  }
}

export const AttendanceMonthlyGrid: React.FC<AttendanceMonthlyGridProps> = ({
  year,
  month,
  onChangePeriod,
  staffList,
  allScopedStaffList,
  excludedStaffIds = [],
  recordedUserIds,
  defaultStaffOrderIds,
  cells,
  symbols,
  settings,
  periodMeta,
  permissions,
  onSaveBatch,
  onSaveStaffOrder,
  onUpdatePeriodMeta,
  onReloadMonth,
  onShowToast,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState('ALL');
  const [fluctuationFilter, setFluctuationFilter] = useState<FluctuationFilterKey>('ALL');
  const [excludeScope, setExcludeScope] = useState<'period' | 'all'>('period');
  const [mobileDay, setMobileDay] = useState<number>(() =>
    Math.min(getDaysInMonth(year, month), new Date().getDate())
  );

  // Local uncommitted edits map: `${userId}:${day}` -> PendingDraftChange
  const [draftEdits, setDraftEdits] = useState<Record<string, PendingDraftChange>>({});
  const [undoStack, setUndoStack] = useState<PendingDraftChange[][]>([]);
  const [redoStack, setRedoStack] = useState<PendingDraftChange[][]>([]);

  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'conflict' | 'error'>('idle');
  const [conflictMessage, setConflictMessage] = useState<string>('');
  const [isExporting, setIsExporting] = useState(false);

  // Selection & Inline Editing State (supports drag, Shift+Click, Ctrl+Click non-contiguous, row/col headers)
  const [anchorCell, setAnchorCell] = useState<CellCoord | null>(null);
  const [focusCell, setFocusCell] = useState<CellCoord | null>(null);
  const [pinnedSelectedKeys, setPinnedSelectedKeys] = useState<Set<string>>(() => new Set());
  const [activeRangeMode, setActiveRangeMode] = useState<ActiveRangeMode>('add');
  const [isDraggingSelection, setIsDraggingSelection] = useState(false);
  const [editingCell, setEditingCell] = useState<CellCoord | null>(null);
  const [editingText, setEditingText] = useState('');
  const [editingAppliesToSelection, setEditingAppliesToSelection] = useState(false);
  const [bulkFillEmptyOnly, setBulkFillEmptyOnly] = useState(false);
  const [bulkCustomSymbol, setBulkCustomSymbol] = useState('');
  const [hoveredSummaryUserId, setHoveredSummaryUserId] = useState<string | null>(null);

  // Employee Row Reorder & List Edit Mode (strictly locked unless Edit Mode is active)
  const [isReorderingStaff, setIsReorderingStaff] = useState(false);
  const [draftStaffOrderIds, setDraftStaffOrderIds] = useState<string[] | null>(null);
  const [draftExcludedStaffIds, setDraftExcludedStaffIds] = useState<string[]>([]);
  const [draggingStaffId, setDraggingStaffId] = useState<string | null>(null);
  const [dragOverStaffId, setDragOverStaffId] = useState<string | null>(null);
  const [isSavingStaffOrder, setIsSavingStaffOrder] = useState(false);
  const [pendingResetDefaultOrder, setPendingResetDefaultOrder] = useState(false);
  const [editingRankInput, setEditingRankInput] = useState<{ userId: string; value: string } | null>(null);

  // Modals
  const [isPasteModalOpen, setIsPasteModalOpen] = useState(false);
  const [isCopyModalOpen, setIsCopyModalOpen] = useState(false);
  const [unknownModalData, setUnknownModalData] = useState<{
    mode: 'bulk_paste' | 'excel_import';
    validation: ClipboardPasteValidationResult;
    importMeta?: { fileName: string; totalRows: number };
  } | null>(null);
  const [excelImportSummaryPreview, setExcelImportSummaryPreview] =
    useState<MonthlyAttendanceImportPreview | null>(null);
  const [isLoadingShiftBridge, setIsLoadingShiftBridge] = useState(false);
  const [isApplyingShiftBridge, setIsApplyingShiftBridge] = useState(false);
  const [shiftBridgePreview, setShiftBridgePreview] = useState<{
    fromShiftCount: number;
    fromRosterCount: number;
    matchedEmployeeCount: number;
    items: Array<{
      userId: string;
      employeeName: string;
      dayOfMonth: number;
      symbolCode: string;
      source: 'shift' | 'roster';
      sourceDetail: string;
    }>;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const gridContainerRef = useRef<HTMLDivElement | null>(null);
  const skipRankBlurRef = useRef<boolean>(false);
  const skipInlineBlurRef = useRef<boolean>(false);
  const dragStartPointRef = useRef<{ x: number; y: number } | null>(null);
  const latestSelectionRef = useRef<{
    selectedKeys: Set<string>;
    activeRangeMode: ActiveRangeMode;
  }>({ selectedKeys: new Set(), activeRangeMode: 'add' });

  const daysInMonth = useMemo(() => getDaysInMonth(year, month), [year, month]);

  useEffect(() => {
    setMobileDay((prev) => Math.min(Math.max(1, prev), daysInMonth));
    setDraftEdits({});
    setUndoStack([]);
    setRedoStack([]);
    setAnchorCell(null);
    setFocusCell(null);
    setPinnedSelectedKeys(new Set());
    setActiveRangeMode('add');
    setEditingCell(null);
    setEditingAppliesToSelection(false);
    setBulkCustomSymbol('');
    setSaveState('idle');
    setConflictMessage('');
    setIsReorderingStaff(false);
    setDraftStaffOrderIds(null);
    setDraftExcludedStaffIds([]);
    setDraggingStaffId(null);
    setDragOverStaffId(null);
    setPendingResetDefaultOrder(false);
    setEditingRankInput(null);
    setFluctuationFilter('ALL');
    setExcludeScope('period');
  }, [year, month, daysInMonth]);

  // Clear selection whenever visible row indices change via search/filter to avoid editing the wrong staff
  useEffect(() => {
    setAnchorCell(null);
    setFocusCell(null);
    setPinnedSelectedKeys(new Set());
    setActiveRangeMode('add');
    setEditingCell(null);
    setEditingAppliesToSelection(false);
  }, [searchQuery, departmentFilter]);

  useEffect(() => {
    const stopDrag = () => {
      setIsDraggingSelection(false);
      dragStartPointRef.current = null;
      if (latestSelectionRef.current.activeRangeMode === 'remove') {
        const snapshot = new Set(latestSelectionRef.current.selectedKeys);
        setPinnedSelectedKeys(snapshot);
        setActiveRangeMode('add');
        setAnchorCell(null);
        setFocusCell(null);
      }
    };
    window.addEventListener('mouseup', stopDrag);
    window.addEventListener('blur', stopDrag);
    return () => {
      window.removeEventListener('mouseup', stopDrag);
      window.removeEventListener('blur', stopDrag);
    };
  }, []);

  const activeRulesMap = useMemo(
    () => buildSymbolLookupMap(symbols, { includeInactive: false }),
    [symbols]
  );
  const allRulesMap = useMemo(
    () => buildSymbolLookupMap(symbols, { includeInactive: true }),
    [symbols]
  );
  const activeSymbolsSorted = useMemo(
    () => [...symbols].filter((s) => s.isActive).sort((a, b) => a.sortOrder - b.sortOrder),
    [symbols]
  );

  const fullScopedPool = useMemo(
    () => (allScopedStaffList && allScopedStaffList.length > 0 ? allScopedStaffList : staffList),
    [allScopedStaffList, staffList]
  );

  // Room / Dept options
  const departmentOptions = useMemo(() => {
    const set = new Set<string>();
    fullScopedPool.forEach((s) => {
      if (s.room) set.add(s.room);
      else if (s.departmentSection) set.add(s.departmentSection);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [fullScopedPool]);

  const scopedExcludedCount = useMemo(() => {
    if (!excludedStaffIds || excludedStaffIds.length === 0) return 0;
    const set = new Set(excludedStaffIds);
    return fullScopedPool.filter((s) => set.has(s.userId)).length;
  }, [fullScopedPool, excludedStaffIds]);

  const periodStatusMap = useMemo(() => {
    const map = new Map<string, StaffPeriodStatusInfo>();
    for (const s of fullScopedPool) {
      map.set(
        s.userId,
        getStaffPeriodStatusInfo(s, year, month, {
          hasRecordedCells: Boolean(recordedUserIds?.has(s.userId)),
        })
      );
    }
    return map;
  }, [fullScopedPool, year, month, recordedUserIds]);

  const fluctuationCounts = useMemo(() => {
    let joined = 0;
    let resigned = 0;
    let leave = 0;
    let legacy = 0;
    let special = 0;
    for (const s of staffList) {
      const info = periodStatusMap.get(s.userId);
      if (!info) continue;
      if (info.kind === 'joined' || info.kind === 'rehired') joined += 1;
      else if (info.kind === 'resigned') resigned += 1;
      else if (info.kind === 'maternity' || info.kind === 'unpaid_leave') leave += 1;
      else if (info.kind === 'resigned_legacy') legacy += 1;
      else if (info.kind === 'probation' || info.kind === 'part_time') special += 1;
    }
    return {
      joined,
      resigned,
      leave,
      legacy,
      special,
      total: joined + resigned + leave + legacy + special,
    };
  }, [staffList, periodStatusMap]);

  const matchesGridFilters = useCallback(
    (s: StaffProfile) => {
      const q = searchQuery.trim().toLowerCase();
      const dept = s.room || s.departmentSection;
      if (departmentFilter !== 'ALL' && dept !== departmentFilter) return false;
      if (!isReorderingStaff && fluctuationFilter !== 'ALL') {
        if (!matchesFluctuationFilter(periodStatusMap.get(s.userId), fluctuationFilter)) {
          return false;
        }
      }
      if (!q) return true;
      return (
        s.fullName.toLowerCase().includes(q) ||
        s.userId.toLowerCase().includes(q) ||
        dept.toLowerCase().includes(q)
      );
    },
    [departmentFilter, searchQuery, isReorderingStaff, fluctuationFilter, periodStatusMap]
  );

  const filteredStaff = useMemo(
    () => staffList.filter(matchesGridFilters),
    [staffList, matchesGridFilters]
  );

  const draftExcludedSet = useMemo(
    () => new Set(isReorderingStaff ? draftExcludedStaffIds : excludedStaffIds),
    [isReorderingStaff, draftExcludedStaffIds, excludedStaffIds]
  );

  const editPoolStaff = useMemo(() => {
    if (!isReorderingStaff) return filteredStaff;
    return fullScopedPool.filter((s) => !draftExcludedSet.has(s.userId) && matchesGridFilters(s));
  }, [isReorderingStaff, filteredStaff, fullScopedPool, draftExcludedSet, matchesGridFilters]);

  const draftExcludedStaff = useMemo(() => {
    if (!isReorderingStaff) return [];
    return fullScopedPool.filter((s) => draftExcludedSet.has(s.userId) && matchesGridFilters(s));
  }, [isReorderingStaff, fullScopedPool, draftExcludedSet, matchesGridFilters]);

  const displayedStaff = useMemo(() => {
    if (!isReorderingStaff) return filteredStaff;
    if (!draftStaffOrderIds || draftStaffOrderIds.length === 0) {
      return editPoolStaff;
    }
    return applyAttendanceStaffOrder(editPoolStaff, draftStaffOrderIds);
  }, [filteredStaff, editPoolStaff, isReorderingStaff, draftStaffOrderIds]);

  // Saved + Draft merged cell map
  const serverCellMap = useMemo(() => {
    const map = new Map<string, AttendanceRecordCell>();
    for (const c of cells) {
      if (c.year === year && c.month === month) {
        map.set(`${c.userId}:${c.dayOfMonth}`, c);
      }
    }
    return map;
  }, [cells, year, month]);

  const mergedCellMap = useMemo(() => {
    const map = new Map<string, AttendanceRecordCell>(serverCellMap);
    for (const [key, draft] of Object.entries(draftEdits) as Array<[string, PendingDraftChange]>) {
      if (!draft.nextSymbol) {
        map.delete(key);
      } else {
        const rule = resolveAttendanceSymbol(draft.nextSymbol, activeRulesMap);
        const prev = map.get(key);
        map.set(key, {
          id: `${year}-${String(month).padStart(2, '0')}:${draft.userId}:${draft.dayOfMonth}`,
          year,
          month,
          userId: draft.userId,
          dayOfMonth: draft.dayOfMonth,
          symbolCode: rule?.code || draft.nextSymbol,
          rawSymbol: draft.rawSymbol || rule?.code || draft.nextSymbol,
          source: 'manual',
          ruleSnapshot: rule ? extractWeightsFromRule(rule) : prev?.ruleSnapshot,
          version: prev?.version || 1,
          updatedAtMs: Date.now(),
        });
      }
    }
    return map;
  }, [serverCellMap, draftEdits, activeRulesMap, year, month]);

  const mergedCellsArray = useMemo(() => Array.from(mergedCellMap.values()), [mergedCellMap]);

  const employeeSummaries = useMemo(() => {
    const map = new Map<string, AttendanceEmployeeSummary>();
    for (const emp of fullScopedPool) {
      map.set(
        emp.userId,
        calculateEmployeeMonthSummary({
          userId: emp.userId,
          year,
          month,
          cells: mergedCellsArray,
          allRulesMap,
          useRuleSnapshot: settings.calculationRules.autoUseRuleSnapshotForPastRecords,
        })
      );
    }
    return map;
  }, [fullScopedPool, year, month, mergedCellsArray, allRulesMap, settings]);

  const columnTotals = useMemo(() => {
    const totals = {
      workDays: 0,
      fieldScreeningDays: 0,
      prenatalDays: 0,
      childSickDays: 0,
      annualLeaveDays: 0,
      compensatoryLeaveDays: 0,
      holidayDays: 0,
      sickLeaveDays: 0,
      funeralWeddingDays: 0,
      businessTripDays: 0,
      studyDays: 0,
    };
    for (const emp of displayedStaff) {
      const s = employeeSummaries.get(emp.userId);
      if (!s) continue;
      totals.workDays += s.workDays;
      totals.fieldScreeningDays += s.fieldScreeningDays;
      totals.prenatalDays += s.prenatalDays;
      totals.childSickDays += s.childSickDays;
      totals.annualLeaveDays += s.annualLeaveDays;
      totals.compensatoryLeaveDays += s.compensatoryLeaveDays;
      totals.holidayDays += s.holidayDays;
      totals.sickLeaveDays += s.sickLeaveDays;
      totals.funeralWeddingDays += s.funeralWeddingDays;
      totals.businessTripDays += s.businessTripDays;
      totals.studyDays += s.studyDays;
    }
    return totals;
  }, [displayedStaff, employeeSummaries]);

  const isLocked = periodMeta.status === 'locked';
  const canReorderStaff = Boolean(
    onSaveStaffOrder &&
      (permissions.canEditAttendance || permissions.canConfigureAttendanceRules) &&
      fullScopedPool.length > 0
  );
  const canEdit = permissions.canEditAttendance && !isLocked && !isReorderingStaff;
  const draftCount = Object.keys(draftEdits).length;

  const handleStartReorderStaff = () => {
    if (!canReorderStaff) return;
    setAnchorCell(null);
    setFocusCell(null);
    setPinnedSelectedKeys(new Set());
    setActiveRangeMode('add');
    setEditingCell(null);
    setEditingAppliesToSelection(false);
    setIsDraggingSelection(false);
    setDraftStaffOrderIds(filteredStaff.map((s) => s.userId));
    setDraftExcludedStaffIds([...(excludedStaffIds || [])]);
    setPendingResetDefaultOrder(false);
    setDraggingStaffId(null);
    setDragOverStaffId(null);
    setEditingRankInput(null);
    setIsReorderingStaff(true);
  };

  const handleCancelReorderStaff = () => {
    setIsReorderingStaff(false);
    setDraftStaffOrderIds(null);
    setDraftExcludedStaffIds([]);
    setDraggingStaffId(null);
    setDragOverStaffId(null);
    setPendingResetDefaultOrder(false);
    setEditingRankInput(null);
  };

  const handleMoveStaffRow = (userId: string, direction: 'up' | 'down') => {
    if (!isReorderingStaff) return;
    setPendingResetDefaultOrder(false);
    setEditingRankInput(null);
    setDraftStaffOrderIds((prev) => {
      const base = prev && prev.length > 0 ? prev : displayedStaff.map((s) => s.userId);
      return moveStaffOrderItem(base, userId, direction);
    });
  };

  const handleCommitStaffPosition = (userId: string, rawValue: string) => {
    setEditingRankInput(null);
    if (!isReorderingStaff) return;
    const trimmed = rawValue.trim();
    if (!trimmed) return;
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) return;
    setPendingResetDefaultOrder(false);
    setDraftStaffOrderIds((prev) => {
      const base = prev && prev.length > 0 ? prev : displayedStaff.map((s) => s.userId);
      return moveStaffOrderToPosition(base, userId, parsed);
    });
  };

  const handleDropStaffRow = (targetUserId: string) => {
    if (!isReorderingStaff || !draggingStaffId || draggingStaffId === targetUserId) {
      setDraggingStaffId(null);
      setDragOverStaffId(null);
      return;
    }
    const sourceId = draggingStaffId;
    setPendingResetDefaultOrder(false);
    setEditingRankInput(null);
    setDraftStaffOrderIds((prev) => {
      const base = prev && prev.length > 0 ? prev : displayedStaff.map((s) => s.userId);
      return reorderStaffOrderIds(base, sourceId, targetUserId);
    });
    setDraggingStaffId(null);
    setDragOverStaffId(null);
  };

  const handleRemoveStaffFromAttendance = (userId: string) => {
    if (!isReorderingStaff) return;
    setPendingResetDefaultOrder(false);
    setEditingRankInput((prev) => (prev?.userId === userId ? null : prev));
    setDraftExcludedStaffIds((prev) => (prev.includes(userId) ? prev : [...prev, userId]));
  };

  const handleRestoreStaffToAttendance = (userId: string) => {
    if (!isReorderingStaff) return;
    setPendingResetDefaultOrder(false);
    setEditingRankInput(null);
    setDraftExcludedStaffIds((prev) => prev.filter((id) => id !== userId));
    setDraftStaffOrderIds((prev) => {
      const current = prev ? [...prev] : displayedStaff.map((s) => s.userId);
      return current.includes(userId) ? current : [...current, userId];
    });
  };

  const handleRestoreAllStaffToAttendance = () => {
    if (!isReorderingStaff || draftExcludedStaff.length === 0) return;
    const idsToRestore = new Set(draftExcludedStaff.map((s) => s.userId));
    setPendingResetDefaultOrder(false);
    setEditingRankInput(null);
    setDraftExcludedStaffIds((prev) => prev.filter((id) => !idsToRestore.has(id)));
    setDraftStaffOrderIds((prev) => {
      const current = prev ? [...prev] : displayedStaff.map((s) => s.userId);
      const next = [...current];
      for (const s of draftExcludedStaff) {
        if (!next.includes(s.userId)) next.push(s.userId);
      }
      return next;
    });
  };

  const handleApplyPresetStaffOrder = (preset: 'room_name' | 'name' | 'default') => {
    if (!isReorderingStaff) return;
    setEditingRankInput(null);
    if (preset === 'default') {
      const isShowingFullList = !searchQuery.trim() && departmentFilter === 'ALL';
      const defaultOrdered =
        defaultStaffOrderIds && defaultStaffOrderIds.length > 0
          ? applyAttendanceStaffOrder(editPoolStaff, defaultStaffOrderIds).map((s) => s.userId)
          : editPoolStaff.map((s) => s.userId);
      setDraftStaffOrderIds(defaultOrdered);
      setPendingResetDefaultOrder(isShowingFullList);
      return;
    }
    setPendingResetDefaultOrder(false);
    setDraftStaffOrderIds(sortStaffIdsByPreset(displayedStaff, preset, defaultStaffOrderIds));
  };

  const handleSaveReorderStaff = async () => {
    if (!onSaveStaffOrder || isSavingStaffOrder) return;
    let orderedVisibleIds = displayedStaff.map((s) => s.userId);
    if (editingRankInput && editingRankInput.value.trim()) {
      const pendingPos = Number.parseInt(editingRankInput.value.trim(), 10);
      if (Number.isFinite(pendingPos)) {
        orderedVisibleIds = moveStaffOrderToPosition(
          orderedVisibleIds,
          editingRankInput.userId,
          pendingPos
        );
      }
    }
    setEditingRankInput(null);
    setIsSavingStaffOrder(true);
    try {
      await onSaveStaffOrder(orderedVisibleIds, pendingResetDefaultOrder, draftExcludedStaffIds, {
        scope: excludeScope,
      });
      setIsReorderingStaff(false);
      setDraftStaffOrderIds(null);
      setDraftExcludedStaffIds([]);
      setDraggingStaffId(null);
      setDragOverStaffId(null);
      setPendingResetDefaultOrder(false);
      onShowToast(
        'Đã lưu danh sách & thứ tự chấm công',
        excludeScope === 'period'
          ? `Thay đổi ẩn/hiện đã áp dụng riêng cho T${month}/${year} (không ảnh hưởng các tháng khác).`
          : 'Bảng chấm công, sao chép/dán Excel và xuất tệp đã cập nhật cho mọi tháng.',
        'success'
      );
    } catch (err: any) {
      onShowToast(
        'Không thể lưu danh sách',
        err?.message || 'Đã xảy ra lỗi khi lưu danh sách nhân viên chấm công.',
        'error'
      );
    } finally {
      setIsSavingStaffOrder(false);
    }
  };

  const activeRangeBounds = useMemo(() => {
    if (!anchorCell) return null;
    return buildBoundsFromCoords(anchorCell, focusCell || anchorCell);
  }, [anchorCell, focusCell]);

  const selectedKeys = useMemo(
    () =>
      computeEffectiveSelectedKeys({
        pinnedKeys: pinnedSelectedKeys,
        activeRange: activeRangeBounds,
        activeRangeMode,
        rowCount: filteredStaff.length,
        daysInMonth,
      }),
    [pinnedSelectedKeys, activeRangeBounds, activeRangeMode, filteredStaff.length, daysInMonth]
  );

  const selectedCellCount = selectedKeys.size;
  useEffect(() => {
    latestSelectionRef.current = { selectedKeys, activeRangeMode };
  }, [selectedKeys, activeRangeMode]);
  const selectedBounds = useMemo(() => getSelectionBoundingBox(selectedKeys), [selectedKeys]);
  const isContiguousSelection = useMemo(
    () => isSelectionContiguousRect(selectedKeys),
    [selectedKeys]
  );
  const { rows: selectedRowsSet, days: selectedDaysSet } = useMemo(
    () => collectSelectedRowAndDaySets(selectedKeys),
    [selectedKeys]
  );

  const isCellSelected = useCallback(
    (rowIdx: number, day: number) => selectedKeys.has(makeAttendanceCellKey(rowIdx, day)),
    [selectedKeys]
  );

  const clearAllSelection = useCallback(() => {
    setPinnedSelectedKeys(new Set());
    setAnchorCell(null);
    setFocusCell(null);
    setActiveRangeMode('add');
    setEditingCell(null);
    setEditingAppliesToSelection(false);
  }, []);

  const selectAllVisibleCells = useCallback(() => {
    if (isReorderingStaff || filteredStaff.length === 0 || daysInMonth <= 0) return;
    const total = filteredStaff.length * daysInMonth;
    if (selectedKeys.size === total) {
      clearAllSelection();
      return;
    }
    setPinnedSelectedKeys(new Set());
    setActiveRangeMode('add');
    setAnchorCell({ rowIdx: 0, day: 1 });
    setFocusCell({ rowIdx: filteredStaff.length - 1, day: daysInMonth });
    gridContainerRef.current?.focus({ preventScroll: true });
  }, [isReorderingStaff, filteredStaff.length, daysInMonth, selectedKeys.size, clearAllSelection]);

  const handleSelectDayColumn = useCallback(
    (day: number, e: React.MouseEvent) => {
      if (isReorderingStaff || filteredStaff.length === 0) return;
      const lastRow = filteredStaff.length - 1;
      if (e.ctrlKey || e.metaKey) {
        const nextPinned = new Set(selectedKeys);
        let allSelected = true;
        for (let r = 0; r <= lastRow; r++) {
          if (!nextPinned.has(makeAttendanceCellKey(r, day))) {
            allSelected = false;
            break;
          }
        }
        for (let r = 0; r <= lastRow; r++) {
          const k = makeAttendanceCellKey(r, day);
          if (allSelected) nextPinned.delete(k);
          else nextPinned.add(k);
        }
        setPinnedSelectedKeys(nextPinned);
        setActiveRangeMode('add');
        setAnchorCell(null);
        setFocusCell(null);
      } else if (e.shiftKey && anchorCell) {
        setActiveRangeMode('add');
        setAnchorCell({ rowIdx: 0, day: anchorCell.day });
        setFocusCell({ rowIdx: lastRow, day });
      } else {
        setPinnedSelectedKeys(new Set());
        setActiveRangeMode('add');
        setAnchorCell({ rowIdx: 0, day });
        setFocusCell({ rowIdx: lastRow, day });
      }
      gridContainerRef.current?.focus({ preventScroll: true });
    },
    [isReorderingStaff, filteredStaff.length, selectedKeys, anchorCell]
  );

  const handleSelectStaffRow = useCallback(
    (rowIdx: number, e: React.MouseEvent) => {
      if (isReorderingStaff || daysInMonth <= 0) return;
      if (e.ctrlKey || e.metaKey) {
        const nextPinned = new Set(selectedKeys);
        let allSelected = true;
        for (let d = 1; d <= daysInMonth; d++) {
          if (!nextPinned.has(makeAttendanceCellKey(rowIdx, d))) {
            allSelected = false;
            break;
          }
        }
        for (let d = 1; d <= daysInMonth; d++) {
          const k = makeAttendanceCellKey(rowIdx, d);
          if (allSelected) nextPinned.delete(k);
          else nextPinned.add(k);
        }
        setPinnedSelectedKeys(nextPinned);
        setActiveRangeMode('add');
        setAnchorCell(null);
        setFocusCell(null);
      } else if (e.shiftKey && anchorCell) {
        setActiveRangeMode('add');
        setAnchorCell({ rowIdx: anchorCell.rowIdx, day: 1 });
        setFocusCell({ rowIdx, day: daysInMonth });
      } else {
        setPinnedSelectedKeys(new Set());
        setActiveRangeMode('add');
        setAnchorCell({ rowIdx, day: 1 });
        setFocusCell({ rowIdx, day: daysInMonth });
      }
      gridContainerRef.current?.focus({ preventScroll: true });
    },
    [isReorderingStaff, daysInMonth, selectedKeys, anchorCell]
  );

  // Persist pending draft changes
  const flushSaveDrafts = useCallback(
    async (forceOverwrite = false) => {
      const entries = Object.values(draftEdits) as PendingDraftChange[];
      if (entries.length === 0) return;

      setSaveState('saving');
      setConflictMessage('');
      try {
        await onSaveBatch({
          mode: 'manual',
          forceOverwrite,
          changes: entries.map((e) => ({
            userId: e.userId,
            employeeName: e.employeeName,
            dayOfMonth: e.dayOfMonth,
            symbolCode: e.nextSymbol,
            rawSymbol: e.rawSymbol,
          })),
        });
        setDraftEdits({});
        setSaveState('saved');
      } catch (err: any) {
        if (err?.status === 409 || err?.conflict) {
          setSaveState('conflict');
          setConflictMessage(
            err?.message || 'Dữ liệu kỳ công đã được người dùng khác cập nhật trước đó.'
          );
        } else {
          setSaveState('error');
          onShowToast('Lỗi lưu bảng công', err?.message || 'Không thể lưu thay đổi.', 'error');
        }
      }
    },
    [draftEdits, onSaveBatch, onShowToast]
  );

  // Controlled Auto-Save with debounce
  useEffect(() => {
    if (!settings.calculationRules.autoSaveEnabled || draftCount === 0 || isLocked) return;
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
    }
    const delay = Math.max(600, settings.calculationRules.autoSaveDebounceMs || 1200);
    autoSaveTimerRef.current = window.setTimeout(() => {
      void flushSaveDrafts(false);
    }, delay);
    return () => {
      if (autoSaveTimerRef.current) window.clearTimeout(autoSaveTimerRef.current);
    };
  }, [draftCount, settings.calculationRules, isLocked, flushSaveDrafts]);

  // Apply validated batch of changes into draft state + undo stack
  const stageCellChanges = useCallback(
    (batch: Array<{ userId: string; employeeName: string; dayOfMonth: number; nextSymbol: string; rawSymbol?: string }>) => {
      if (batch.length === 0 || !canEdit) return;
      const undoEntries: PendingDraftChange[] = [];

      setDraftEdits((prev) => {
        const next = { ...prev };
        for (const item of batch) {
          const key = `${item.userId}:${item.dayOfMonth}`;
          const existingDraft = next[key];
          const currentVal = existingDraft
            ? existingDraft.nextSymbol
            : serverCellMap.get(key)?.symbolCode || '';
          const normNext = item.nextSymbol ? item.nextSymbol.trim() : '';
          if (currentVal === normNext) continue;

          undoEntries.push({
            userId: item.userId,
            employeeName: item.employeeName,
            dayOfMonth: item.dayOfMonth,
            prevSymbol: currentVal,
            nextSymbol: normNext,
            rawSymbol: item.rawSymbol,
          });

          const serverVal = serverCellMap.get(key)?.symbolCode || '';
          if (normNext === serverVal) {
            delete next[key];
          } else {
            next[key] = {
              userId: item.userId,
              employeeName: item.employeeName,
              dayOfMonth: item.dayOfMonth,
              prevSymbol: serverVal,
              nextSymbol: normNext,
              rawSymbol: item.rawSymbol,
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
    [canEdit, serverCellMap]
  );

  const handleUndo = useCallback(() => {
    if (!canEdit || undoStack.length === 0) return;
    const lastBatch = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    setRedoStack((prev) => [...prev, lastBatch]);

    setDraftEdits((prev) => {
      const next = { ...prev };
      for (const item of lastBatch) {
        const key = `${item.userId}:${item.dayOfMonth}`;
        const serverVal = serverCellMap.get(key)?.symbolCode || '';
        if (item.prevSymbol === serverVal) {
          delete next[key];
        } else {
          next[key] = {
            userId: item.userId,
            employeeName: item.employeeName,
            dayOfMonth: item.dayOfMonth,
            prevSymbol: serverVal,
            nextSymbol: item.prevSymbol,
          };
        }
      }
      return next;
    });
  }, [canEdit, undoStack, serverCellMap]);

  const handleRedo = useCallback(() => {
    if (!canEdit || redoStack.length === 0) return;
    const nextBatch = redoStack[redoStack.length - 1];
    setRedoStack((prev) => prev.slice(0, -1));
    setUndoStack((prev) => [...prev, nextBatch]);

    setDraftEdits((prev) => {
      const next = { ...prev };
      for (const item of nextBatch) {
        const key = `${item.userId}:${item.dayOfMonth}`;
        const serverVal = serverCellMap.get(key)?.symbolCode || '';
        if (item.nextSymbol === serverVal) {
          delete next[key];
        } else {
          next[key] = {
            userId: item.userId,
            employeeName: item.employeeName,
            dayOfMonth: item.dayOfMonth,
            prevSymbol: serverVal,
            nextSymbol: item.nextSymbol,
            rawSymbol: item.rawSymbol,
          };
        }
      }
      return next;
    });
  }, [canEdit, redoStack, serverCellMap]);

  const openUnknownSymbolModalForCoords = useCallback(
    (targetCoords: CellCoord[], rawValue: string, norm: string) => {
      const changes: ClipboardPasteCellChange[] = [];
      const occurrences: ClipboardPasteValidationResult['unknownGroups'][number]['occurrences'] = [];

      targetCoords.forEach((coord, idx) => {
        const emp = filteredStaff[coord.rowIdx];
        if (!emp) return;
        const prevCell = mergedCellMap.get(`${emp.userId}:${coord.day}`);
        const dateLabel = formatMonthDayLabel(year, month, coord.day);
        changes.push({
          userId: emp.userId,
          employeeName: emp.fullName,
          department: emp.room || emp.departmentSection,
          dayOfMonth: coord.day,
          dateLabel,
          previousSymbol: prevCell?.symbolCode || '',
          newSymbol: norm,
          rawSymbol: rawValue.trim(),
          rule: null,
          action: 'skip',
        });
        occurrences.push({
          occurrenceId: `${emp.userId}:${coord.day}:manual:${idx}`,
          rowOffset: coord.rowIdx,
          colOffset: coord.day - 1,
          userId: emp.userId,
          employeeName: emp.fullName,
          department: emp.room || emp.departmentSection,
          dayOfMonth: coord.day,
          dateLabel,
          rawSymbol: rawValue.trim(),
          normalizedSymbol: norm,
        });
      });

      if (changes.length === 0) return;

      setUnknownModalData({
        mode: 'bulk_paste',
        validation: {
          totalParsedRows: changes.length,
          totalParsedCols: 1,
          changes,
          unknownGroups: [
            {
              normalizedSymbol: norm,
              rawExamples: [rawValue.trim()],
              occurrences,
            },
          ],
          outOfBoundsCount: 0,
          hasUnknowns: true,
        },
      });
    },
    [filteredStaff, mergedCellMap, year, month]
  );

  const applySymbolToSelectedCells = useCallback(
    (rawValue: string, options?: { fillEmptyOnly?: boolean; showFeedbackToast?: boolean }) => {
      if (!canEdit || selectedKeys.size === 0) return;
      const fillEmptyOnly = options?.fillEmptyOnly ?? false;
      const norm = normalizeAttendanceSymbolKey(rawValue);

      if (!norm) {
        const { batch } = buildBulkFillBatch({
          selectedKeys,
          staffList: filteredStaff,
          nextSymbol: '',
        });
        stageCellChanges(batch);
        if (options?.showFeedbackToast && batch.length > 1) {
          onShowToast('Đã xóa vùng chọn', `Đã xóa ký hiệu tại ${batch.length} ô chấm công.`, 'info');
        }
        return;
      }

      const matched = resolveAttendanceSymbol(norm, activeRulesMap);
      if (!matched) {
        openUnknownSymbolModalForCoords(sortSelectedCoords(selectedKeys), rawValue, norm);
        return;
      }

      const { batch, skippedOccupiedCount } = buildBulkFillBatch({
        selectedKeys,
        staffList: filteredStaff,
        nextSymbol: matched.code,
        rawSymbol: formatAttendanceSymbolTwoLine(matched.code),
        fillEmptyOnly,
        getCurrentSymbol: (uid, d) => mergedCellMap.get(`${uid}:${d}`)?.symbolCode || '',
      });

      if (batch.length === 0 && skippedOccupiedCount > 0) {
        onShowToast(
          'Không có ô trống',
          `Tất cả ${skippedOccupiedCount} ô đang chọn đã có ký hiệu (bỏ chọn "Chỉ ô trống" nếu muốn ghi đè).`,
          'info'
        );
        return;
      }

      stageCellChanges(batch);
      if ((options?.showFeedbackToast ?? true) && (batch.length > 1 || skippedOccupiedCount > 0)) {
        onShowToast(
          `Đã điền "${matched.code}" hàng loạt`,
          `Áp dụng cho ${batch.length} ô chấm công${
            skippedOccupiedCount > 0 ? ` (giữ nguyên ${skippedOccupiedCount} ô đã có dữ liệu)` : ''
          }. Nhấn Ctrl+Z để hoàn tác nếu cần.`,
          'success'
        );
      }
    },
    [
      canEdit,
      selectedKeys,
      filteredStaff,
      activeRulesMap,
      mergedCellMap,
      stageCellChanges,
      openUnknownSymbolModalForCoords,
      onShowToast,
    ]
  );

  const commitInlineEdit = useCallback(
    (coord: CellCoord, rawValue: string, forceApplyToSelection = false) => {
      const applyToAllSelected =
        (forceApplyToSelection || editingAppliesToSelection) && selectedKeys.size > 1;
      setEditingCell(null);
      setEditingAppliesToSelection(false);

      if (applyToAllSelected) {
        applySymbolToSelectedCells(rawValue, {
          fillEmptyOnly: bulkFillEmptyOnly,
          showFeedbackToast: true,
        });
        return;
      }

      const emp = filteredStaff[coord.rowIdx];
      if (!emp) return;

      const norm = normalizeAttendanceSymbolKey(rawValue);
      if (!norm) {
        stageCellChanges([
          {
            userId: emp.userId,
            employeeName: emp.fullName,
            dayOfMonth: coord.day,
            nextSymbol: '',
          },
        ]);
        return;
      }

      const matched = resolveAttendanceSymbol(norm, activeRulesMap);
      if (matched) {
        stageCellChanges([
          {
            userId: emp.userId,
            employeeName: emp.fullName,
            dayOfMonth: coord.day,
            nextSymbol: matched.code,
            rawSymbol: formatAttendanceSymbolTwoLine(matched.code),
          },
        ]);
        return;
      }

      openUnknownSymbolModalForCoords([coord], rawValue, norm);
    },
    [
      editingAppliesToSelection,
      selectedKeys.size,
      applySymbolToSelectedCells,
      bulkFillEmptyOnly,
      filteredStaff,
      activeRulesMap,
      stageCellChanges,
      openUnknownSymbolModalForCoords,
    ]
  );

  // Copy selected cells to system clipboard in Excel TSV format
  const handleCopySelection = useCallback(async () => {
    if (!selectedBounds || selectedKeys.size === 0) {
      onShowToast('Chưa chọn vùng ô', 'Hãy chọn một hoặc nhiều ô công trước khi sao chép.', 'info');
      return;
    }
    const matrix: string[][] = [];
    for (let r = selectedBounds.minRow; r <= selectedBounds.maxRow; r++) {
      const emp = filteredStaff[r];
      if (!emp) continue;
      const rowArr: string[] = [];
      for (let d = selectedBounds.minDay; d <= selectedBounds.maxDay; d++) {
        if (!selectedKeys.has(makeAttendanceCellKey(r, d))) {
          rowArr.push('');
          continue;
        }
        const cell = mergedCellMap.get(`${emp.userId}:${d}`);
        rowArr.push(formatAttendanceSymbolTwoLine(cell?.rawSymbol || cell?.symbolCode || ''));
      }
      matrix.push(rowArr);
    }
    const tsv = serializeMatrixToExcelTsv(matrix);
    try {
      await navigator.clipboard.writeText(tsv);
      onShowToast(
        'Đã sao chép vùng chấm công',
        isContiguousSelection
          ? `Đã chép ${matrix.length} hàng × ${matrix[0]?.length || 0} cột (tương thích Excel).`
          : `Đã chép ${selectedKeys.size} ô rời rạc (tương thích Excel).`,
        'success'
      );
    } catch {
      onShowToast('Không thể truy cập clipboard', 'Trình duyệt chặn ghi clipboard.', 'warning');
    }
  }, [selectedBounds, selectedKeys, isContiguousSelection, filteredStaff, mergedCellMap, onShowToast]);

  // Process raw TSV text from Excel Ctrl+V or Fallback Modal
  const processExcelTsvPaste = useCallback(
    async (rawText: string) => {
      if (!canEdit) return;
      if (!permissions.canBulkPasteAttendance) {
        onShowToast('Không đủ quyền', 'Bạn chưa được cấp quyền dán dữ liệu hàng loạt từ Excel.', 'warning');
        return;
      }

      const matrix = parseExcelClipboardMatrix(rawText);
      if (matrix.length === 0) {
        onShowToast('Clipboard trống', 'Không phát hiện dữ liệu hợp lệ để dán.', 'info');
        return;
      }

      const startRow = selectedBounds ? selectedBounds.minRow : 0;
      const startDay = selectedBounds ? selectedBounds.minDay : 1;

      const validation = validateClipboardPaste({
        matrix,
        rows: filteredStaff.map((s) => ({
          userId: s.userId,
          fullName: s.fullName,
          department: s.room || s.departmentSection,
        })),
        startRowIndex: startRow,
        startDay,
        daysInMonth,
        year,
        month,
        existingCellMap: mergedCellMap,
        activeRulesMap,
        selectedRangeBounds: selectedBounds || undefined,
      });

      if (validation.hasUnknowns) {
        // Strict requirement: DO NOT commit any portion until user resolves unknown symbols & previews
        setUnknownModalData({
          mode: 'bulk_paste',
          validation,
        });
        return;
      }

      const actionable = validation.changes.filter((c) => c.action !== 'skip');
      if (actionable.length === 0) {
        onShowToast('Không có thay đổi', 'Vùng dữ liệu dán trùng khớp với dữ liệu hiện có.', 'info');
        return;
      }

      try {
        setSaveState('saving');
        await onSaveBatch({
          mode: 'bulk_paste',
          changes: actionable.map((ch) => ({
            userId: ch.userId,
            employeeName: ch.employeeName,
            dayOfMonth: ch.dayOfMonth,
            symbolCode: ch.action === 'clear' ? '' : ch.newSymbol,
            rawSymbol: ch.rawSymbol,
          })),
        });
        setSaveState('saved');
        onShowToast(
          'Dán từ Excel thành công',
          `Đã cập nhật ${actionable.length} ô chấm công${validation.outOfBoundsCount > 0 ? ` (bỏ qua ${validation.outOfBoundsCount} ô ngoài phạm vi bảng)` : ''}.`,
          'success'
        );
      } catch (err: any) {
        setSaveState('error');
        onShowToast('Lỗi dán dữ liệu', err?.message || 'Không thể lưu vùng dữ liệu dán.', 'error');
      }
    },
    [
      canEdit,
      permissions.canBulkPasteAttendance,
      selectedBounds,
      filteredStaff,
      daysInMonth,
      year,
      month,
      mergedCellMap,
      activeRulesMap,
      onSaveBatch,
      onShowToast,
    ]
  );

  // Triggered on native Ctrl+V when grid has focus
  const handleGridNativePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (editingCell) return; // Allow normal text pasting inside single cell input
    const targetTag = (e.target as HTMLElement)?.tagName;
    if (targetTag === 'INPUT' || targetTag === 'TEXTAREA') return;

    const text = e.clipboardData?.getData('text/plain');
    if (text !== undefined && text !== '') {
      e.preventDefault();
      void processExcelTsvPaste(text);
    }
  };

  const handlePasteButtonClick = async () => {
    if (!canEdit) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const text = await navigator.clipboard.readText();
        if (text && text.trim()) {
          await processExcelTsvPaste(text);
          return;
        }
      }
    } catch {
      // Clipboard read blocked by browser -> open fallback dialog below
    }
    setIsPasteModalOpen(true);
  };

  const handleClearSelectedCells = useCallback(() => {
    if (!canEdit || selectedKeys.size === 0) return;
    const { batch } = buildBulkFillBatch({
      selectedKeys,
      staffList: filteredStaff,
      nextSymbol: '',
    });
    stageCellChanges(batch);
    if (batch.length > 1) {
      onShowToast('Đã xóa vùng chọn', `Đã xóa ký hiệu tại ${batch.length} ô chấm công.`, 'info');
    }
  }, [canEdit, selectedKeys, filteredStaff, stageCellChanges, onShowToast]);

  // Keyboard navigation across the spreadsheet grid
  const handleGridKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (editingCell) return;
    const targetTag = (e.target as HTMLElement)?.tagName;
    if (targetTag === 'INPUT' || targetTag === 'SELECT' || targetTag === 'TEXTAREA') return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      if (!isReorderingStaff && filteredStaff.length > 0) {
        e.preventDefault();
        setPinnedSelectedKeys(new Set());
        setActiveRangeMode('add');
        setAnchorCell({ rowIdx: 0, day: 1 });
        setFocusCell({ rowIdx: filteredStaff.length - 1, day: daysInMonth });
      }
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

    if (selectedKeys.size === 0 && !anchorCell) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      void handleCopySelection();
      return;
    }

    if (e.key === 'Escape') {
      if (selectedKeys.size > 1 || pinnedSelectedKeys.size > 0) {
        e.preventDefault();
        clearAllSelection();
      }
      return;
    }

    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      handleClearSelectedCells();
      return;
    }

    const activeCoord = anchorCell || sortSelectedCoords(selectedKeys)[0];
    if (!activeCoord) return;

    const current = focusCell || activeCoord;
    const maxRow = Math.max(0, filteredStaff.length - 1);

    const moveFocus = (nextRow: number, nextDay: number, keepAnchor = false) => {
      const clampedRow = Math.max(0, Math.min(maxRow, nextRow));
      const clampedDay = Math.max(1, Math.min(daysInMonth, nextDay));
      const nextCoord = { rowIdx: clampedRow, day: clampedDay };
      if (!keepAnchor) {
        setPinnedSelectedKeys(new Set());
        setActiveRangeMode('add');
        setAnchorCell(nextCoord);
      } else {
        setActiveRangeMode('add');
        if (!anchorCell) setAnchorCell(activeCoord);
      }
      setFocusCell(nextCoord);
    };

    switch (e.key) {
      case 'ArrowUp':
        e.preventDefault();
        moveFocus(current.rowIdx - 1, current.day, e.shiftKey);
        return;
      case 'ArrowDown':
        e.preventDefault();
        moveFocus(current.rowIdx + 1, current.day, e.shiftKey);
        return;
      case 'ArrowLeft':
        e.preventDefault();
        moveFocus(current.rowIdx, current.day - 1, e.shiftKey);
        return;
      case 'ArrowRight':
        e.preventDefault();
        moveFocus(current.rowIdx, current.day + 1, e.shiftKey);
        return;
      case 'Tab':
        e.preventDefault();
        if (e.shiftKey) {
          if (current.day > 1) moveFocus(current.rowIdx, current.day - 1);
          else if (current.rowIdx > 0) moveFocus(current.rowIdx - 1, daysInMonth);
        } else {
          if (current.day < daysInMonth) moveFocus(current.rowIdx, current.day + 1);
          else if (current.rowIdx < maxRow) moveFocus(current.rowIdx + 1, 1);
        }
        return;
      case 'Enter':
        e.preventDefault();
        if (canEdit) {
          const emp = filteredStaff[activeCoord.rowIdx];
          const val = emp ? mergedCellMap.get(`${emp.userId}:${activeCoord.day}`)?.symbolCode || '' : '';
          setAnchorCell(activeCoord);
          setEditingAppliesToSelection(selectedKeys.size > 1);
          setEditingCell(activeCoord);
          setEditingText(selectedKeys.size > 1 ? '' : val);
        }
        return;
      default:
        if (
          canEdit &&
          e.key.length === 1 &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey
        ) {
          e.preventDefault();
          setAnchorCell(activeCoord);
          setEditingAppliesToSelection(selectedKeys.size > 1);
          setEditingCell(activeCoord);
          setEditingText(e.key);
        }
    }
  };

  // Excel File Import Handler
  const handleSelectExcelFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    try {
      const preview = await parseMonthlyAttendanceExcelFile({
        file,
        year,
        month,
        staffList,
        activeRulesMap,
        existingCellMap: mergedCellMap,
      });
      setExcelImportSummaryPreview(preview);
    } catch (err: any) {
      onShowToast('Lỗi đọc tệp Excel', err?.message || 'Không thể phân tích tệp Excel.', 'error');
    }
  };

  const handleConfirmExcelPreview = async () => {
    if (!excelImportSummaryPreview) return;
    const preview = excelImportSummaryPreview;

    if (preview.unknownGroups.length > 0) {
      const valResult: ClipboardPasteValidationResult = {
        totalParsedRows: preview.totalRowsScanned,
        totalParsedCols: daysInMonth,
        changes: [
          ...preview.validChanges.map((v) => ({
            ...v,
            action: 'update' as const,
          })),
          ...preview.unknownGroups.flatMap((g) =>
            g.occurrences.map((occ) => ({
              userId: occ.userId,
              employeeName: occ.employeeName,
              department: occ.department,
              dayOfMonth: occ.dayOfMonth,
              dateLabel: occ.dateLabel,
              previousSymbol: mergedCellMap.get(`${occ.userId}:${occ.dayOfMonth}`)?.symbolCode || '',
              newSymbol: occ.normalizedSymbol,
              rawSymbol: occ.rawSymbol,
              rule: null,
              action: 'skip' as const,
            }))
          ),
        ],
        unknownGroups: preview.unknownGroups,
        outOfBoundsCount: 0,
        hasUnknowns: true,
      };
      setExcelImportSummaryPreview(null);
      setUnknownModalData({
        mode: 'excel_import',
        validation: valResult,
        importMeta: { fileName: preview.fileName, totalRows: preview.totalRowsScanned },
      });
      return;
    }

    if (preview.validChanges.length === 0) {
      onShowToast('Không có dữ liệu hợp lệ', 'Tệp Excel không có ô chấm công nào khớp.', 'warning');
      setExcelImportSummaryPreview(null);
      return;
    }

    try {
      setSaveState('saving');
      await onSaveBatch({
        mode: 'excel_import',
        importSource: preview.fileName,
        importSummary: {
          fileName: preview.fileName,
          totalRows: preview.totalRowsScanned,
          importedCount: preview.validChanges.length,
          skippedCount: preview.unmatchedEmployees.length + preview.duplicateEmployees.length,
        },
        changes: preview.validChanges.map((v) => ({
          userId: v.userId,
          employeeName: v.employeeName,
          dayOfMonth: v.dayOfMonth,
          symbolCode: v.newSymbol,
          rawSymbol: v.rawSymbol,
        })),
      });
      setExcelImportSummaryPreview(null);
      setSaveState('saved');
      onShowToast(
        'Nhập Excel chấm công thành công',
        `Đã nhập ${preview.validChanges.length} ô chấm công từ tệp "${preview.fileName}".`,
        'success'
      );
    } catch (err: any) {
      setSaveState('error');
      onShowToast('Lỗi nhập Excel', err?.message || 'Không thể lưu dữ liệu từ Excel.', 'error');
    }
  };

  // Build diff preview for ShiftDuty + WeeklyRoster -> Attendance empty cells
  const resolveRosterCodeToActiveAttendanceRule = useCallback(
    (rawRosterCode: string): AttendanceSymbolRule | null => {
      const code = rawRosterCode.trim().toUpperCase();
      if (!code || code === '-') return null;

      const direct = resolveAttendanceSymbol(code, activeRulesMap);
      if (direct) return direct;

      const fallbackCandidates: Record<string, string[]> = {
        S: ['X/2', 'X'],
        C: ['X/2', 'X'],
        '0': ['0', 'O'],
        KL: ['KL', '0', 'O'],
        'S/P': ['X/2 + 1/2P', 'X/2 1/2P', 'P'],
        'C/P': ['X/2 + 1/2P', 'X/2 1/2P', 'P'],
        'S/NB': ['X/2 + 1/2NB', 'X/2 1/2NB', 'NB'],
        'C/NB': ['X/2 + 1/2NB', 'X/2 1/2NB', 'NB'],
      };
      const candidates = fallbackCandidates[code] || [];
      for (const cand of candidates) {
        const matched = resolveAttendanceSymbol(cand, activeRulesMap);
        if (matched) return matched;
      }
      return null;
    },
    [activeRulesMap]
  );

  const resolveShiftDutyToActiveAttendanceRule = useCallback(
    (workType?: string): AttendanceSymbolRule | null => {
      const candidates =
        workType === 'Nghỉ'
          ? ['P', 'O', '0']
          : workType === 'Đào tạo'
          ? ['H', 'X']
          : workType === 'Ca trực' || workType === 'Trực thường trực'
          ? ['Đ', 'TR', 'CT', 'X']
          : ['X'];

      for (const cand of candidates) {
        const matched = resolveAttendanceSymbol(cand, activeRulesMap);
        if (matched) return matched;
      }
      return activeSymbolsSorted.find((s) => s.workWeight > 0) || null;
    },
    [activeRulesMap, activeSymbolsSorted]
  );

  const handleOpenShiftRosterBridge = async () => {
    if (!canEdit) return;
    setIsLoadingShiftBridge(true);
    try {
      const monthPrefix = `${year}-${String(month).padStart(2, '0')}-`;
      const allShifts = storageService
        .getShifts()
        .filter((s) => typeof s.date === 'string' && s.date.startsWith(monthPrefix));
      const rosterRes = await weeklyRosterService.fetchSheet({ year, month }).catch(() => null);

      const staffById = new Map<string, StaffProfile>(
        staffList.map((s) => [s.userId, s] as [string, StaffProfile])
      );
      const staffByNormName = new Map<string, StaffProfile>();
      staffList.forEach((s) => {
        const norm = normalizeLinkText(s.fullName);
        if (norm && !staffByNormName.has(norm)) {
          staffByNormName.set(norm, s);
        }
      });

      const candidateMap = new Map<
        string,
        {
          userId: string;
          employeeName: string;
          dayOfMonth: number;
          symbolCode: string;
          source: 'shift' | 'roster';
          sourceDetail: string;
        }
      >();

      // 1. WeeklyRoster CLS cells (only empty monthly attendance cells)
      if (rosterRes?.sheet?.employees) {
        for (const row of rosterRes.sheet.employees) {
          const emp = staffByNormName.get(normalizeLinkText(row.fullName));
          if (!emp) continue;
          for (const [dayKey, rawCode] of Object.entries(row.days || {})) {
            const dayNum = Number.parseInt(dayKey, 10);
            if (!Number.isFinite(dayNum) || dayNum < 1 || dayNum > daysInMonth) continue;
            const cellKey = `${emp.userId}:${dayNum}`;
            if (mergedCellMap.get(cellKey)?.symbolCode) continue; // never overwrite populated cells
            const rule = resolveRosterCodeToActiveAttendanceRule(rawCode);
            if (!rule) continue;
            candidateMap.set(cellKey, {
              userId: emp.userId,
              employeeName: emp.fullName,
              dayOfMonth: dayNum,
              symbolCode: rule.code,
              source: 'roster',
              sourceDetail: `Lịch tuần (${rawCode} → ${rule.code})`,
            });
          }
        }
      }

      // 2. ShiftDuty assignments (takes priority over generic roster if same empty cell)
      for (const sh of allShifts) {
        const emp =
          (sh.assignedUserId && staffById.get(sh.assignedUserId)) ||
          (sh.userId && staffById.get(sh.userId)) ||
          staffByNormName.get(normalizeLinkText(sh.assignedUserName || sh.userName));
        if (!emp) continue;
        const dayNum = Number.parseInt(sh.date.slice(8, 10), 10);
        if (!Number.isFinite(dayNum) || dayNum < 1 || dayNum > daysInMonth) continue;
        const cellKey = `${emp.userId}:${dayNum}`;
        if (mergedCellMap.get(cellKey)?.symbolCode) continue;
        const rule = resolveShiftDutyToActiveAttendanceRule(sh.workType);
        if (!rule) continue;
        candidateMap.set(cellKey, {
          userId: emp.userId,
          employeeName: emp.fullName,
          dayOfMonth: dayNum,
          symbolCode: rule.code,
          source: 'shift',
          sourceDetail: `Lịch trực (${sh.workType || 'Ca trực'} → ${rule.code})`,
        });
      }

      const items = Array.from(candidateMap.values()).sort(
        (a, b) => a.employeeName.localeCompare(b.employeeName, 'vi') || a.dayOfMonth - b.dayOfMonth
      );
      if (items.length === 0) {
        onShowToast(
          'Không có ô trống cần đồng bộ',
          `Các ô đã có dữ liệu hoặc chưa có phân ca / lịch tuần mới khớp nhân sự tháng ${month}/${year}.`,
          'info'
        );
        return;
      }

      const matchedEmpSet = new Set(items.map((i) => i.userId));
      setShiftBridgePreview({
        fromShiftCount: items.filter((i) => i.source === 'shift').length,
        fromRosterCount: items.filter((i) => i.source === 'roster').length,
        matchedEmployeeCount: matchedEmpSet.size,
        items,
      });
    } catch (err: any) {
      onShowToast(
        'Lỗi đọc Lịch trực & Lịch tuần',
        err?.message || 'Không thể tải dữ liệu đối chiếu.',
        'error'
      );
    } finally {
      setIsLoadingShiftBridge(false);
    }
  };

  const handleConfirmShiftBridgeSync = async () => {
    if (!shiftBridgePreview || shiftBridgePreview.items.length === 0) return;
    setIsApplyingShiftBridge(true);
    try {
      await onSaveBatch({
        mode: 'manual',
        forceOverwrite: false,
        importSource: 'shift_roster_sync',
        changes: shiftBridgePreview.items.map((it) => ({
          userId: it.userId,
          employeeName: it.employeeName,
          dayOfMonth: it.dayOfMonth,
          symbolCode: it.symbolCode,
        })),
      });
      onShowToast(
        'Đã đồng bộ Lịch trực & Tuần CLS',
        `Đã điền ${shiftBridgePreview.items.length} ô trống cho ${shiftBridgePreview.matchedEmployeeCount} nhân sự tháng ${month}/${year}.`,
        'success'
      );
      setShiftBridgePreview(null);
      await onReloadMonth();
    } catch (err: any) {
      onShowToast('Lỗi lưu đồng bộ', err?.message || 'Không thể ghi dữ liệu chấm công.', 'error');
    } finally {
      setIsApplyingShiftBridge(false);
    }
  };

  const handleConfirmUnknownResolution = async (resolvedChanges: ClipboardPasteCellChange[]) => {
    if (!unknownModalData) return;
    const actionable = resolvedChanges.filter((c) => c.action !== 'skip');
    const mode = unknownModalData.mode;
    const importMeta = unknownModalData.importMeta;
    setUnknownModalData(null);

    if (actionable.length === 0) {
      onShowToast('Đã bỏ qua tất cả ô', 'Không có thay đổi nào được ghi nhận.', 'info');
      return;
    }

    try {
      setSaveState('saving');
      await onSaveBatch({
        mode,
        importSource: importMeta?.fileName,
        importSummary: importMeta
          ? {
              fileName: importMeta.fileName,
              totalRows: importMeta.totalRows,
              importedCount: actionable.length,
              skippedCount: resolvedChanges.length - actionable.length,
            }
          : undefined,
        changes: actionable.map((ch) => ({
          userId: ch.userId,
          employeeName: ch.employeeName,
          dayOfMonth: ch.dayOfMonth,
          symbolCode: ch.action === 'clear' ? '' : ch.newSymbol,
          rawSymbol: ch.rawSymbol,
        })),
      });
      setSaveState('saved');
      onShowToast(
        'Đã áp dụng dữ liệu đã kiểm duyệt',
        `Đã ghi nhận ${actionable.length} ô chấm công hợp lệ vào cơ sở dữ liệu.`,
        'success'
      );
    } catch (err: any) {
      setSaveState('error');
      onShowToast('Lỗi lưu dữ liệu', err?.message || 'Không thể lưu các thay đổi đã chọn.', 'error');
    }
  };

  const handleExportExcel = async () => {
    setIsExporting(true);
    try {
      await exportMonthlyAttendanceToXlsx({
        year,
        month,
        periodMeta,
        staffList: filteredStaff,
        cellMap: mergedCellMap,
        summaries: employeeSummaries,
      });
      onShowToast('Xuất Excel thành công', `Đã tải bảng chấm công tháng ${month}/${year}.`, 'success');
    } catch (err: any) {
      onShowToast('Lỗi xuất Excel', err?.message || 'Không thể tạo tệp Excel.', 'error');
    } finally {
      setIsExporting(false);
    }
  };

  const handleCopyRangeConfirm = (params: {
    sourceUserId: string;
    targetUserIds: string[];
    fromDay: number;
    toDay: number;
    targetStartDay: number;
    overwriteExisting: boolean;
  }) => {
    const span = params.toDay - params.fromDay;
    const batch: Array<{
      userId: string;
      employeeName: string;
      dayOfMonth: number;
      nextSymbol: string;
      rawSymbol?: string;
    }> = [];

    for (const targetUid of params.targetUserIds) {
      const targetEmp = staffList.find((s) => s.userId === targetUid);
      if (!targetEmp) continue;
      for (let off = 0; off <= span; off++) {
        const srcDay = params.fromDay + off;
        const dstDay = params.targetStartDay + off;
        if (dstDay < 1 || dstDay > daysInMonth) continue;

        const srcCell = mergedCellMap.get(`${params.sourceUserId}:${srcDay}`);
        const dstCell = mergedCellMap.get(`${targetUid}:${dstDay}`);
        if (!params.overwriteExisting && dstCell?.symbolCode) continue;

        batch.push({
          userId: targetUid,
          employeeName: targetEmp.fullName,
          dayOfMonth: dstDay,
          nextSymbol: srcCell?.symbolCode || '',
          rawSymbol: srcCell?.rawSymbol || srcCell?.symbolCode || '',
        });
      }
    }
    stageCellChanges(batch);
    onShowToast('Đã sao chép lịch chấm công', `Đã áp dụng ${batch.length} ô (nhấn Lưu hoặc đợi tự động lưu).`, 'success');
  };

  const prevMonth = () => {
    if (month === 1) onChangePeriod(year - 1, 12);
    else onChangePeriod(year, month - 1);
  };
  const nextMonth = () => {
    if (month === 12) onChangePeriod(year + 1, 1);
    else onChangePeriod(year, month + 1);
  };

  const selectedCoordLabel = useMemo(() => {
    if (!anchorCell) return '';
    const emp = filteredStaff[anchorCell.rowIdx];
    if (!emp) return '';
    return `${emp.fullName} · Ngày ${formatMonthDayLabel(year, month, anchorCell.day)}`;
  }, [anchorCell, filteredStaff, year, month]);

  return (
    <div
      ref={gridContainerRef}
      tabIndex={0}
      onPaste={handleGridNativePaste}
      onKeyDown={handleGridKeyDown}
      className="space-y-3 focus:outline-none"
    >
      {/* Conflict Banner */}
      {saveState === 'conflict' && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-rose-900 dark:text-rose-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{conflictMessage}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void onReloadMonth().then(() => setSaveState('idle'))}
              className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-rose-300 dark:border-rose-700 font-semibold cursor-pointer"
            >
              Tải lại bản mới nhất
            </button>
            <button
              type="button"
              onClick={() => void flushSaveDrafts(true)}
              className="px-3 py-1.5 rounded-lg bg-rose-600 text-white font-semibold cursor-pointer"
            >
              Ghi đè bằng thay đổi của tôi
            </button>
          </div>
        </div>
      )}

      {/* Primary Toolbar */}
      <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl p-3 space-y-2.5 shadow-2xs print:hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Month / Year Picker */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 p-0.5">
              <button
                type="button"
                onClick={prevMonth}
                className="p-1.5 rounded-md hover:bg-white dark:hover:bg-slate-800 cursor-pointer"
                title="Tháng trước"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <select
                value={month}
                onChange={(e) => onChangePeriod(year, Number(e.target.value))}
                className="bg-transparent px-2 py-1 text-xs font-bold text-[#0F355B] dark:text-slate-100 focus:outline-none cursor-pointer"
              >
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                  <option key={m} value={m} className="dark:bg-slate-900">
                    Tháng {String(m).padStart(2, '0')}
                  </option>
                ))}
              </select>
              <select
                value={year}
                onChange={(e) => onChangePeriod(Number(e.target.value), month)}
                className="bg-transparent px-2 py-1 text-xs font-bold text-[#0F355B] dark:text-slate-100 focus:outline-none cursor-pointer tabular-nums"
              >
                {[2024, 2025, 2026, 2027, 2028].map((y) => (
                  <option key={y} value={y} className="dark:bg-slate-900">
                    {y}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={nextMonth}
                className="p-1.5 rounded-md hover:bg-white dark:hover:bg-slate-800 cursor-pointer"
                title="Tháng sau"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            <span className="text-xs font-semibold text-[#718096] dark:text-slate-400 tabular-nums">
              {daysInMonth} ngày · {displayedStaff.length} nhân sự
              {scopedExcludedCount > 0 && !isReorderingStaff ? ` · ${scopedExcludedCount} đã ẩn` : ''}
            </span>

            {isLocked && (
              <span className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-[11px] font-semibold">
                <Lock className="w-3 h-3" />
                Kỳ công đã khóa
              </span>
            )}
          </div>

          {/* Save Status & Period Lock */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="text-xs flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-900/50 border border-[#DFE7F0] dark:border-slate-700">
              {saveState === 'saving' ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#1976D2]" />
                  <span className="text-[#1976D2] font-semibold">Đang lưu...</span>
                </>
              ) : draftCount > 0 ? (
                <span className="text-amber-700 dark:text-amber-300 font-semibold tabular-nums">
                  {draftCount} ô chưa lưu
                </span>
              ) : saveState === 'saved' ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="text-emerald-700 dark:text-emerald-300 font-medium">Đã đồng bộ</span>
                </>
              ) : (
                <span className="text-[#718096] dark:text-slate-400">
                  Sẵn sàng {periodMeta.updatedByName ? `· ${periodMeta.updatedByName}` : ''}
                </span>
              )}
            </div>

            {canEdit && draftCount > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => void flushSaveDrafts(false)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Lưu thay đổi ({draftCount})</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDraftEdits({});
                    setUndoStack([]);
                    setRedoStack([]);
                    setSaveState('idle');
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Hủy nháp</span>
                </button>
              </>
            )}

            {permissions.canConfigureAttendanceRules && (
              <button
                type="button"
                onClick={() =>
                  void onUpdatePeriodMeta({ status: isLocked ? 'open' : 'locked' })
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
              >
                {isLocked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                <span>{isLocked ? 'Mở khóa kỳ công' : 'Khóa kỳ công'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Filters + Spreadsheet Action Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#DFE7F0] dark:border-slate-700/70">
          <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
            <div className="relative min-w-[180px] flex-1 max-w-xs">
              <Search className="w-3.5 h-3.5 text-[#718096] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                disabled={isReorderingStaff}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm họ tên, mã NV, phòng..."
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs focus:outline-none focus:ring-2 focus:ring-[#1976D2] disabled:opacity-50"
              />
            </div>

            <select
              value={departmentFilter}
              disabled={isReorderingStaff}
              onChange={(e) => setDepartmentFilter(e.target.value)}
              className="px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-[#1976D2] disabled:opacity-50"
            >
              <option value="ALL">Tất cả phòng / bộ phận</option>
              {departmentOptions.map((dept) => (
                <option key={dept} value={dept}>
                  {dept}
                </option>
              ))}
            </select>

            {canReorderStaff && !isReorderingStaff && (
              <button
                type="button"
                onClick={handleStartReorderStaff}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#1976D2]/35 dark:border-sky-700 bg-[#EAF4FF] dark:bg-sky-950/50 text-[#155A9C] dark:text-sky-200 text-xs font-semibold hover:bg-sky-100 dark:hover:bg-sky-900/60 cursor-pointer transition-colors"
                title="Chỉnh sửa danh sách nhân viên chấm công (sắp xếp thứ tự, xóa hoặc thêm lại)"
              >
                <ArrowUpDown className="w-3.5 h-3.5" />
                <span>
                  Chỉnh sửa DS{scopedExcludedCount > 0 ? ` (${scopedExcludedCount} đã ẩn)` : ''}
                </span>
              </button>
            )}
          </div>

          {/* Excel Actions */}
          <div className="hidden md:flex flex-wrap items-center gap-1.5">
            {canEdit && (
              <>
                <button
                  type="button"
                  disabled={undoStack.length === 0}
                  onClick={handleUndo}
                  className="p-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 disabled:opacity-35 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                  title="Hoàn tác (Ctrl+Z)"
                >
                  <Undo2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={redoStack.length === 0}
                  onClick={handleRedo}
                  className="p-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 disabled:opacity-35 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                  title="Làm lại (Ctrl+Y)"
                >
                  <Redo2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopySelection()}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                  title="Sao chép vùng đang chọn (Ctrl+C)"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Sao chép</span>
                </button>
                {permissions.canBulkPasteAttendance && (
                  <button
                    type="button"
                    onClick={() => void handlePasteButtonClick()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40 text-[#155A9C] dark:text-sky-300 text-xs font-semibold hover:bg-sky-100 cursor-pointer"
                    title="Dán vùng Excel vào ô đang chọn (Ctrl+V)"
                  >
                    <ClipboardPaste className="w-3.5 h-3.5" />
                    <span>Dán Excel</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setIsCopyModalOpen(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                >
                  <span>Chép công NV</span>
                </button>
                <button
                  type="button"
                  disabled={isLoadingShiftBridge}
                  onClick={() => void handleOpenShiftRosterBridge()}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 text-xs font-semibold hover:bg-indigo-100 cursor-pointer disabled:opacity-50"
                  title="Lấy dữ liệu từ Lịch trực & Lịch tuần CLS điền vào các ô chấm công còn trống"
                >
                  {isLoadingShiftBridge ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CalendarDays className="w-3.5 h-3.5" />
                  )}
                  <span>Đồng bộ Lịch trực &amp; Tuần CLS</span>
                </button>
                <button
                  type="button"
                  disabled={selectedCellCount === 0}
                  onClick={handleClearSelectedCells}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium text-rose-700 dark:text-rose-300 disabled:opacity-35 hover:bg-rose-50 dark:hover:bg-rose-950/30 cursor-pointer"
                  title="Xóa ký hiệu các ô đang chọn (Delete)"
                >
                  <Eraser className="w-3.5 h-3.5" />
                  <span>{selectedCellCount > 1 ? `Xóa ${selectedCellCount} ô` : 'Xóa ô'}</span>
                </button>
              </>
            )}

            {permissions.canImportAttendanceExcel && canEdit && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.csv"
                  onChange={(e) => void handleSelectExcelFile(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Nhập Excel</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void downloadMonthlyAttendanceTemplate({
                      year,
                      month,
                      staffList,
                      periodMeta,
                    })
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                  title="Tải biểu mẫu Excel chuẩn"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>Tệp mẫu</span>
                </button>
              </>
            )}

            {permissions.canExportAttendanceExcel && (
              <button
                type="button"
                disabled={isExporting}
                onClick={() => void handleExportExcel()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 text-xs font-semibold hover:bg-emerald-100 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Xuất Excel</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>In bảng công</span>
            </button>
          </div>
        </div>

        {/* Monthly Fluctuation Quick Filter Strip (only shown when fluctuations exist) */}
        {!isReorderingStaff && fluctuationCounts.total > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[#DFE7F0]/80 dark:border-slate-700/60">
            <span className="text-[11px] font-semibold text-[#718096] dark:text-slate-400 mr-0.5">
              Biến động T{month}/{year}:
            </span>
            <button
              type="button"
              onClick={() => setFluctuationFilter('ALL')}
              className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold cursor-pointer transition-colors ${
                fluctuationFilter === 'ALL'
                  ? 'bg-[#0F355B] text-white border-[#0F355B] dark:bg-sky-500 dark:text-slate-950 dark:border-sky-500'
                  : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-[#DFE7F0] dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700'
              }`}
            >
              Tất cả ({staffList.length})
            </button>
            {fluctuationCounts.joined > 0 && (
              <button
                type="button"
                onClick={() =>
                  setFluctuationFilter((prev) => (prev === 'JOINED' ? 'ALL' : 'JOINED'))
                }
                className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold cursor-pointer transition-colors ${
                  fluctuationFilter === 'JOINED'
                    ? 'bg-emerald-600 text-white border-emerald-600'
                    : getPeriodBadgeClasses('emerald')
                }`}
              >
                Mới / Vào lại ({fluctuationCounts.joined})
              </button>
            )}
            {fluctuationCounts.resigned > 0 && (
              <button
                type="button"
                onClick={() =>
                  setFluctuationFilter((prev) => (prev === 'RESIGNED' ? 'ALL' : 'RESIGNED'))
                }
                className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold cursor-pointer transition-colors ${
                  fluctuationFilter === 'RESIGNED'
                    ? 'bg-rose-600 text-white border-rose-600'
                    : getPeriodBadgeClasses('rose')
                }`}
              >
                Nghỉ việc ({fluctuationCounts.resigned})
              </button>
            )}
            {fluctuationCounts.leave > 0 && (
              <button
                type="button"
                onClick={() =>
                  setFluctuationFilter((prev) => (prev === 'LEAVE' ? 'ALL' : 'LEAVE'))
                }
                className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold cursor-pointer transition-colors ${
                  fluctuationFilter === 'LEAVE'
                    ? 'bg-purple-600 text-white border-purple-600'
                    : getPeriodBadgeClasses('purple')
                }`}
              >
                Thai sản / KL ({fluctuationCounts.leave})
              </button>
            )}
            {fluctuationCounts.special > 0 && (
              <button
                type="button"
                onClick={() =>
                  setFluctuationFilter((prev) => (prev === 'SPECIAL' ? 'ALL' : 'SPECIAL'))
                }
                className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold cursor-pointer transition-colors ${
                  fluctuationFilter === 'SPECIAL'
                    ? 'bg-sky-600 text-white border-sky-600'
                    : getPeriodBadgeClasses('sky')
                }`}
              >
                Thử việc / PT ({fluctuationCounts.special})
              </button>
            )}
            {fluctuationCounts.legacy > 0 && (
              <button
                type="button"
                onClick={() =>
                  setFluctuationFilter((prev) => (prev === 'LEGACY' ? 'ALL' : 'LEGACY'))
                }
                className={`px-2 py-0.5 rounded-md border text-[11px] font-semibold cursor-pointer transition-colors ${
                  fluctuationFilter === 'LEGACY'
                    ? 'bg-slate-700 text-white border-slate-700'
                    : getPeriodBadgeClasses('slate')
                }`}
                title="Nhân sự đã nghỉ hoặc ẩn toàn cục nhưng vẫn còn dữ liệu chấm công trong tháng này"
              >
                Còn công cũ ({fluctuationCounts.legacy})
              </button>
            )}
          </div>
        )}

        {/* Staff Reordering & List Edit Mode Bar */}
        {isReorderingStaff && (
          <div className="space-y-2 pt-2 border-t border-sky-200 dark:border-sky-800/70 bg-sky-50/70 dark:bg-sky-950/30 -mx-3 px-3 pb-2 rounded-b-lg">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-bold text-[#0F355B] dark:text-sky-200">
                  <ArrowUpDown className="w-3.5 h-3.5 text-[#1976D2]" />
                  Chế độ chỉnh sửa danh sách nhân viên
                </span>
                <div
                  className="inline-flex items-center rounded-md border border-sky-200 dark:border-sky-800 bg-white dark:bg-slate-900 p-0.5"
                  role="group"
                  aria-label="Phạm vi ẩn hoặc thêm lại nhân viên"
                >
                  <button
                    type="button"
                    onClick={() => setExcludeScope('period')}
                    className={`px-2 py-0.5 rounded text-[11px] font-semibold cursor-pointer transition-colors ${
                      excludeScope === 'period'
                        ? 'bg-[#1976D2] text-white'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                    title={`Chỉ áp dụng ẩn nhân viên trong tháng ${month}/${year}, giữ nguyên lịch sử các tháng trước`}
                  >
                    Chỉ T{month}/{year}
                  </button>
                  <button
                    type="button"
                    onClick={() => setExcludeScope('all')}
                    className={`px-2 py-0.5 rounded text-[11px] font-semibold cursor-pointer transition-colors ${
                      excludeScope === 'all'
                        ? 'bg-[#1976D2] text-white'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                    title="Áp dụng ẩn nhân viên cho mọi tháng chưa có dữ liệu chấm công"
                  >
                    Mọi tháng
                  </button>
                </div>
                <span className="text-[11px] text-[#718096] dark:text-slate-300">
                  Kéo thả, nhập STT, ↑ ↓ hoặc ẩn khỏi danh sách (dữ liệu chấm công cũ luôn được giữ nguyên).
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <div className="inline-flex items-center gap-1 mr-1">
                  <button
                    type="button"
                    onClick={() => handleApplyPresetStaffOrder('room_name')}
                    className="px-2 py-1 rounded-md border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-[11px] font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
                    title="Gom nhân viên theo phòng/bộ phận"
                  >
                    Theo phòng
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApplyPresetStaffOrder('name')}
                    className="px-2 py-1 rounded-md border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-[11px] font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
                    title="Sắp xếp theo tên tiếng Việt A-Z"
                  >
                    Tên A-Z
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApplyPresetStaffOrder('default')}
                    className="px-2 py-1 rounded-md border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-[11px] font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
                    title="Khôi phục theo thứ tự danh bạ mặc định"
                  >
                    Mặc định
                  </button>
                </div>

                <button
                  type="button"
                  disabled={isSavingStaffOrder}
                  onClick={handleCancelReorderStaff}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer disabled:opacity-50"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Hủy</span>
                </button>
                <button
                  type="button"
                  disabled={isSavingStaffOrder}
                  onClick={() => void handleSaveReorderStaff()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-bold cursor-pointer disabled:opacity-60 shadow-2xs"
                >
                  {isSavingStaffOrder ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Save className="w-3.5 h-3.5" />
                  )}
                  <span>{isSavingStaffOrder ? 'Đang lưu...' : 'Lưu danh sách'}</span>
                </button>
              </div>
            </div>

            {draftExcludedStaff.length > 0 && (
              <div className="pt-2 border-t border-sky-200/80 dark:border-sky-800/60 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F355B] dark:text-sky-200">
                    <UserPlus className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    Nhân sự đã xóa khỏi danh sách chấm công ({draftExcludedStaff.length}) — bấm để thêm lại:
                  </span>
                  <button
                    type="button"
                    onClick={handleRestoreAllStaffToAttendance}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 text-[11px] font-semibold hover:bg-emerald-100 dark:hover:bg-emerald-900/50 cursor-pointer"
                  >
                    <UserPlus className="w-3 h-3" />
                    <span>Thêm lại tất cả</span>
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto custom-scrollbar pr-1">
                  {draftExcludedStaff.map((emp) => {
                    const roomAbbr = formatAttendanceRoomAbbreviation(
                      emp.room || emp.departmentSection
                    );
                    const statusInfo = periodStatusMap.get(emp.userId);
                    return (
                      <button
                        key={`restore-${emp.userId}`}
                        type="button"
                        onClick={() => handleRestoreStaffToAttendance(emp.userId)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-white dark:bg-slate-800 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-xs text-slate-800 dark:text-slate-100 cursor-pointer transition-colors"
                        title={
                          statusInfo?.tooltip
                            ? `Thêm lại ${emp.fullName} — ${statusInfo.tooltip}`
                            : `Thêm lại ${emp.fullName} vào danh sách chấm công`
                        }
                      >
                        <UserPlus className="w-3 h-3 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        <span className="font-medium">{emp.fullName}</span>
                        {roomAbbr && (
                          <span className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                            ({roomAbbr})
                          </span>
                        )}
                        {statusInfo?.shortBadge && (
                          <span
                            className={`px-1 py-0 rounded border text-[9px] font-bold leading-tight whitespace-nowrap ${getPeriodBadgeClasses(
                              statusInfo.badgeTone
                            )}`}
                          >
                            {statusInfo.shortBadge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Formula Bar / Active Cell & Bulk Fill Helper */}
        {!isReorderingStaff && (
          <div className="hidden md:flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#DFE7F0] dark:border-slate-700/60 text-[11px]">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="font-semibold text-[#155A9C] dark:text-sky-300 shrink-0">
                {selectedCellCount > 1 ? 'Vùng chọn:' : 'Ô đang chọn:'}
              </span>
              {selectedCellCount > 1 ? (
                <>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#EAF4FF] dark:bg-sky-950/70 border border-[#1976D2]/30 text-[#155A9C] dark:text-sky-200 font-bold tabular-nums shrink-0">
                    {selectedCellCount} ô
                  </span>
                  {selectedBounds && isContiguousSelection ? (
                    <span className="font-mono text-slate-600 dark:text-slate-300 tabular-nums shrink-0">
                      ({selectedBounds.maxRow - selectedBounds.minRow + 1} hàng ×{' '}
                      {selectedBounds.maxDay - selectedBounds.minDay + 1} cột)
                    </span>
                  ) : (
                    <span className="text-slate-600 dark:text-slate-300 shrink-0">
                      ({selectedRowsSet.size} NV · {selectedDaysSet.size} ngày rời rạc)
                    </span>
                  )}
                  {editingCell && editingAppliesToSelection ? (
                    <span className="text-emerald-700 dark:text-emerald-300 font-medium truncate">
                      Nhấn <strong>Enter</strong> để điền &ldquo;{editingText || 'trống'}&rdquo; vào {selectedCellCount} ô (Esc hủy)
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={clearAllSelection}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
                      title="Bỏ chọn vùng (Esc)"
                    >
                      <X className="w-3 h-3" />
                      <span>Bỏ chọn</span>
                    </button>
                  )}
                </>
              ) : anchorCell ? (
                <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                  {selectedCoordLabel}
                </span>
              ) : (
                <span className="text-[#718096] dark:text-slate-400 truncate">
                  Kéo chuột, Shift+Click, Ctrl+Click hoặc bấm tiêu đề ngày/STT để chọn nhiều ô...
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              {selectedCellCount > 1 && canEdit && (
                <label
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-50 dark:bg-slate-800 border border-[#DFE7F0] dark:border-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer select-none mr-0.5"
                  title="Khi bật, ký hiệu mới chỉ điền vào các ô trống và giữ nguyên các ô đã có ký hiệu (P, CT, ...)"
                >
                  <input
                    type="checkbox"
                    checked={bulkFillEmptyOnly}
                    onChange={(e) => setBulkFillEmptyOnly(e.target.checked)}
                    className="w-3 h-3 rounded border-slate-300 text-[#1976D2] cursor-pointer"
                  />
                  <span>Chỉ ô trống</span>
                </label>
              )}
              <span className="text-[#718096] dark:text-slate-400">
                {selectedCellCount > 1 ? 'Điền nhanh:' : 'Ghi nhanh:'}
              </span>
              {['X', 'X/2', 'P', '1/2P', 'O', 'NB', 'LT', 'CT', 'Ô'].map((code) => (
                <button
                  key={code}
                  type="button"
                  disabled={!canEdit || selectedCellCount === 0}
                  onMouseDown={(e) => {
                    // Prevent inline input blur from firing before button click handles bulk fill
                    if (editingCell) {
                      e.preventDefault();
                    }
                  }}
                  onClick={() => {
                    if (editingCell) {
                      skipInlineBlurRef.current = true;
                      setEditingCell(null);
                      setEditingAppliesToSelection(false);
                    }
                    applySymbolToSelectedCells(code, {
                      fillEmptyOnly: selectedCellCount > 1 ? bulkFillEmptyOnly : false,
                      showFeedbackToast: true,
                    });
                    gridContainerRef.current?.focus({ preventScroll: true });
                  }}
                  className="px-1.5 py-0.5 rounded border border-[#DFE7F0] dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-[#1976D2] hover:text-white hover:border-[#1976D2] font-mono font-semibold text-[11px] disabled:opacity-40 disabled:pointer-events-none cursor-pointer transition-colors"
                  title={
                    selectedCellCount > 1
                      ? `Điền "${code}" vào ${selectedCellCount} ô đang chọn`
                      : `Ghi "${code}" vào ô đang chọn`
                  }
                >
                  {code}
                </button>
              ))}
              {canEdit && selectedCellCount > 0 && (
                <select
                  aria-label="Chọn ký hiệu chấm công khác để điền hàng loạt"
                  value={bulkCustomSymbol}
                  onMouseDown={() => {
                    if (editingCell) {
                      skipInlineBlurRef.current = true;
                      setEditingCell(null);
                      setEditingAppliesToSelection(false);
                    }
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    setBulkCustomSymbol('');
                    if (!val) return;
                    applySymbolToSelectedCells(val, {
                      fillEmptyOnly: selectedCellCount > 1 ? bulkFillEmptyOnly : false,
                      showFeedbackToast: true,
                    });
                    gridContainerRef.current?.focus({ preventScroll: true });
                  }}
                  className="h-[22px] max-w-[138px] px-1.5 rounded border border-[#1976D2]/40 dark:border-sky-700 bg-white dark:bg-slate-800 text-[11px] font-medium text-[#0F355B] dark:text-sky-200 focus:outline-none focus:ring-1 focus:ring-[#1976D2] cursor-pointer"
                >
                  <option value="">Ký hiệu khác…</option>
                  {activeSymbolsSorted.map((s) => (
                    <option key={s.id} value={s.code}>
                      {s.code} — {s.description}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
        )}
      </div>

      {/* DESKTOP EXCEL-LIKE ATTENDANCE SHEET */}
      <div className="hidden md:block bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700/80 rounded-xl shadow-2xs overflow-hidden">
        {/* Official Hospital Sheet Banner */}
        <div className="px-4 py-3 border-b border-[#DFE7F0] dark:border-slate-700/80 flex items-center justify-between gap-4 bg-white dark:bg-[#162033]">
          <div className="text-[11px] font-bold text-[#0F355B] dark:text-slate-100 leading-tight uppercase">
            <div>{periodMeta.hospitalName}</div>
            <div className="text-[#1976D2] dark:text-sky-400 mt-0.5">{periodMeta.departmentTitle}</div>
          </div>
          <div className="text-center">
            <h2 className="text-sm font-bold uppercase tracking-wide text-[#0F355B] dark:text-white">
              BẢNG CHẤM CÔNG THÁNG {String(month).padStart(2, '0')} NĂM {year}
            </h2>
          </div>
          <div className="text-[11px] text-[#718096] dark:text-slate-400 text-right print:hidden">
            Kéo / Shift+Click / Ctrl+Click chọn nhiều ô · Gõ ký hiệu + Enter điền hàng loạt
          </div>
        </div>

        {/* Scrollable Freeze-Pane Matrix */}
        <div className="overflow-auto max-h-[calc(100vh-300px)] custom-scrollbar select-none">
          <table className="border-separate border-spacing-0 text-[11px] w-max min-w-full">
            <thead className="sticky top-0 z-30 bg-[#F8FAFC] dark:bg-slate-900">
              {/* Top Group Header Row */}
              <tr>
                <th
                  rowSpan={2}
                  onClick={selectAllVisibleCells}
                  title={
                    isReorderingStaff
                      ? 'STT'
                      : 'Nhấn để chọn toàn bộ bảng (Ctrl+A)'
                  }
                  className={`sticky left-0 z-40 ${
                    isReorderingStaff ? 'w-[68px] min-w-[68px]' : 'w-[40px] min-w-[40px] cursor-pointer hover:bg-sky-100/80 dark:hover:bg-slate-800'
                  } border-t border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 bg-[#F1F5F9] dark:bg-slate-900 px-1 py-1.5 font-bold text-center transition-colors`}
                >
                  STT
                </th>
                <th
                  rowSpan={2}
                  className={`sticky ${
                    isReorderingStaff
                      ? 'left-[68px] w-[252px] min-w-[252px]'
                      : 'left-[40px] w-[165px] min-w-[165px]'
                  } z-40 border-t border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 bg-[#F1F5F9] dark:bg-slate-900 px-2 py-1.5 font-bold text-left`}
                >
                  Họ và tên
                </th>
                <th
                  rowSpan={2}
                  className={`sticky ${
                    isReorderingStaff ? 'left-[320px]' : 'left-[205px]'
                  } z-40 w-[64px] min-w-[64px] border-t border-r-2 border-b border-[#94A3B8] border-r-[#64748B] border-b-[#64748B] dark:border-slate-600 dark:border-r-slate-500 dark:border-b-slate-500 bg-[#F1F5F9] dark:bg-slate-900 px-1.5 py-1.5 font-bold text-center shadow-[2px_0_4px_-2px_rgba(15,23,42,0.12)]`}
                >
                  Phòng
                </th>
                <th
                  colSpan={daysInMonth}
                  className="border-t border-r-2 border-b border-[#94A3B8] border-r-[#64748B] dark:border-slate-600 dark:border-r-slate-500 bg-[#EFF6FF] dark:bg-slate-800 py-1 font-bold text-center text-[#0F355B] dark:text-sky-200"
                >
                  Ngày trong tháng ({month}/{year})
                </th>
                <th
                  colSpan={11}
                  className="border-t border-r border-b border-[#94A3B8] dark:border-slate-600 bg-orange-50 dark:bg-amber-950/40 py-1 font-bold text-center text-orange-950 dark:text-amber-200"
                >
                  Cộng ngày công
                </th>
              </tr>

              {/* Day Numbers + 11 Summary Headers */}
              <tr>
                {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((day) => {
                  const wk = isWeekendDay(year, month, day);
                  const hol = matchPublicHoliday(year, month, day, settings.publicHolidays);
                  const isLastDay = day === daysInMonth;
                  const isDaySelected = selectedDaysSet.has(day);
                  return (
                    <th
                      key={`hdr-d-${day}`}
                      onClick={(e) => handleSelectDayColumn(day, e)}
                      title={
                        `${
                          hol
                            ? `Ngày lễ: ${hol.name}`
                            : wk.isWeekend
                              ? `${WEEKDAY_SHORT_VI[wk.weekdayIndex]} (Cuối tuần)`
                              : `${WEEKDAY_SHORT_VI[wk.weekdayIndex]} ${formatMonthDayLabel(year, month, day)}`
                        }${isReorderingStaff ? '' : ' — Nhấn chọn cả cột (Ctrl/Shift để chọn thêm)'}`
                      }
                      className={`w-[38px] min-w-[38px] ${
                        isLastDay
                          ? 'border-r-2 border-r-[#64748B] dark:border-r-slate-500'
                          : 'border-r border-r-[#94A3B8] dark:border-r-slate-600'
                      } border-b border-b-[#64748B] dark:border-b-slate-500 py-1 text-center tabular-nums transition-colors ${
                        isReorderingStaff ? '' : 'cursor-pointer hover:brightness-95'
                      } ${
                        isDaySelected && selectedCellCount > 1
                          ? 'bg-[#DBEAFE] dark:bg-sky-900/65 text-[#0F355B] dark:text-sky-100 shadow-[inset_0_-2px_0_#1976D2]'
                          : hol
                            ? 'bg-rose-100/90 dark:bg-rose-950/50 text-rose-800 dark:text-rose-200'
                            : wk.isWeekend
                              ? 'bg-amber-100/80 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200'
                              : 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200'
                      }`}
                    >
                      <div className="font-bold leading-none">{day}</div>
                      <div className="text-[9px] font-normal opacity-75 mt-0.5">
                        {WEEKDAY_SHORT_VI[wk.weekdayIndex]}
                      </div>
                    </th>
                  );
                })}

                {[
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
                ].map((label, idx) => (
                  <th
                    key={label}
                    className={`min-w-[54px] max-w-[66px] border-r border-b border-[#94A3B8] border-b-[#64748B] dark:border-slate-600 dark:border-b-slate-500 px-1 py-1 text-center font-bold leading-tight ${
                      idx === 0
                        ? 'bg-sky-50 dark:bg-sky-950/50 text-[#0F355B] dark:text-sky-200'
                        : 'bg-orange-50/90 dark:bg-amber-950/35 text-slate-800 dark:text-amber-100'
                    }`}
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>

            <tbody>
              {displayedStaff.map((emp, rowIdx) => {
                const sum = employeeSummaries.get(emp.userId);
                const isBeingDragged = isReorderingStaff && draggingStaffId === emp.userId;
                const isDropTarget =
                  isReorderingStaff && dragOverStaffId === emp.userId && draggingStaffId !== emp.userId;
                return (
                  <tr
                    key={emp.userId}
                    draggable={isReorderingStaff && editingRankInput?.userId !== emp.userId}
                    onDragStart={(e) => {
                      if (!isReorderingStaff || (e.target as HTMLElement)?.tagName === 'INPUT') {
                        e.preventDefault();
                        return;
                      }
                      setDraggingStaffId(emp.userId);
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', emp.userId);
                    }}
                    onDragOver={(e) => {
                      if (!isReorderingStaff) return;
                      e.preventDefault();
                      if (dragOverStaffId !== emp.userId) {
                        setDragOverStaffId(emp.userId);
                      }
                    }}
                    onDrop={(e) => {
                      if (!isReorderingStaff) return;
                      e.preventDefault();
                      handleDropStaffRow(emp.userId);
                    }}
                    onDragEnd={() => {
                      setDraggingStaffId(null);
                      setDragOverStaffId(null);
                    }}
                    className={`group transition-colors ${
                      isReorderingStaff
                        ? isBeingDragged
                          ? 'opacity-50 bg-sky-100/70 dark:bg-sky-900/40'
                          : isDropTarget
                            ? 'bg-sky-100 dark:bg-sky-900/50 ring-2 ring-inset ring-[#1976D2]'
                            : 'hover:bg-sky-50/60 dark:hover:bg-slate-800/50 cursor-grab active:cursor-grabbing'
                        : 'hover:bg-sky-50/30 dark:hover:bg-slate-800/30'
                    }`}
                  >
                    <td
                      onClick={(e) => {
                        if (!isReorderingStaff) handleSelectStaffRow(rowIdx, e);
                      }}
                      title={
                        isReorderingStaff
                          ? undefined
                          : `Nhấn để chọn cả tháng của ${emp.fullName} (Ctrl/Shift để chọn nhiều hàng)`
                      }
                      className={`sticky left-0 z-20 ${
                        isReorderingStaff ? 'w-[68px] min-w-[68px]' : 'w-[40px] min-w-[40px] cursor-pointer hover:bg-sky-100/70 dark:hover:bg-slate-800'
                      } border-r border-b border-[#94A3B8] dark:border-slate-600 ${
                        isDropTarget
                          ? 'bg-sky-100 dark:bg-sky-900/70'
                          : selectedRowsSet.has(rowIdx) && selectedCellCount > 1
                            ? 'bg-[#DBEAFE] dark:bg-sky-900/60 text-[#0F355B] dark:text-sky-100 font-bold shadow-[inset_-2px_0_0_#1976D2]'
                            : 'bg-white dark:bg-[#162033] text-slate-500'
                      } px-1 py-1 text-center tabular-nums transition-colors`}
                    >
                      {isReorderingStaff ? (
                        <div className="inline-flex items-center justify-center gap-0.5">
                          <GripVertical className="w-3.5 h-3.5 text-[#155A9C] dark:text-sky-300 opacity-80 shrink-0" />
                          <input
                            type="text"
                            inputMode="numeric"
                            aria-label={`Số thứ tự của ${emp.fullName}`}
                            title="Nhập số thứ tự mới rồi nhấn Enter hoặc rời ô"
                            value={
                              editingRankInput?.userId === emp.userId
                                ? editingRankInput.value
                                : String(rowIdx + 1)
                            }
                            onMouseDown={(e) => e.stopPropagation()}
                            onFocus={(e) => {
                              skipRankBlurRef.current = false;
                              setEditingRankInput({ userId: emp.userId, value: String(rowIdx + 1) });
                              e.currentTarget.select();
                            }}
                            onChange={(e) => {
                              const digits = e.target.value.replace(/[^\d]/g, '');
                              setEditingRankInput({ userId: emp.userId, value: digits });
                            }}
                            onBlur={(e) => {
                              if (skipRankBlurRef.current) {
                                skipRankBlurRef.current = false;
                                return;
                              }
                              handleCommitStaffPosition(emp.userId, e.currentTarget.value);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                e.stopPropagation();
                                skipRankBlurRef.current = true;
                                handleCommitStaffPosition(emp.userId, e.currentTarget.value);
                                e.currentTarget.blur();
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                skipRankBlurRef.current = true;
                                setEditingRankInput(null);
                                e.currentTarget.blur();
                              }
                            }}
                            className="w-9 h-6 rounded border border-[#1976D2]/40 dark:border-sky-700 bg-sky-50/70 dark:bg-slate-800 text-center text-[11px] font-bold text-[#0F355B] dark:text-sky-200 tabular-nums focus:outline-none focus:ring-2 focus:ring-[#1976D2] focus:bg-white dark:focus:bg-slate-900"
                          />
                        </div>
                      ) : (
                        rowIdx + 1
                      )}
                    </td>
                    <td
                      className={`sticky ${
                        isReorderingStaff
                          ? 'left-[68px] w-[252px] min-w-[252px]'
                          : 'left-[40px] w-[165px] min-w-[165px]'
                      } z-20 border-r border-b border-[#94A3B8] dark:border-slate-600 ${
                        isDropTarget ? 'bg-sky-100 dark:bg-sky-900/70' : 'bg-white dark:bg-[#162033]'
                      } px-2 py-1 font-medium text-slate-900 dark:text-slate-100`}
                    >
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        {(() => {
                          const statusInfo = periodStatusMap.get(emp.userId);
                          return (
                            <div className="flex items-center gap-1 min-w-0 flex-1" title={statusInfo?.tooltip || emp.fullName}>
                              <span className="truncate">{emp.fullName}</span>
                              {statusInfo?.shortBadge && (
                                <span
                                  className={`shrink-0 px-1 py-0 rounded border text-[9px] font-bold leading-tight whitespace-nowrap ${getPeriodBadgeClasses(
                                    statusInfo.badgeTone
                                  )}`}
                                >
                                  {statusInfo.shortBadge}
                                </span>
                              )}
                            </div>
                          );
                        })()}
                        {isReorderingStaff && (
                          <div className="inline-flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              disabled={rowIdx === 0}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleMoveStaffRow(emp.userId, 'up');
                              }}
                              className="p-0.5 rounded border border-[#DFE7F0] dark:border-slate-600 bg-slate-50 dark:bg-slate-800 hover:bg-[#EAF4FF] hover:text-[#1976D2] disabled:opacity-30 cursor-pointer"
                              title="Chuyển lên trên 1 hàng"
                            >
                              <ArrowUp className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={rowIdx === displayedStaff.length - 1}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleMoveStaffRow(emp.userId, 'down');
                              }}
                              className="p-0.5 rounded border border-[#DFE7F0] dark:border-slate-600 bg-slate-50 dark:bg-slate-800 hover:bg-[#EAF4FF] hover:text-[#1976D2] disabled:opacity-30 cursor-pointer"
                              title="Chuyển xuống dưới 1 hàng"
                            >
                              <ArrowDown className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onMouseDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleRemoveStaffFromAttendance(emp.userId);
                              }}
                              className="p-0.5 rounded border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 cursor-pointer"
                              title={
                                excludeScope === 'period'
                                  ? `Ẩn ${emp.fullName} khỏi riêng bảng công T${month}/${year}`
                                  : `Ẩn ${emp.fullName} khỏi mọi tháng chưa có dữ liệu công`
                              }
                              aria-label={`Ẩn ${emp.fullName} khỏi danh sách chấm công`}
                            >
                              <UserMinus className="w-3 h-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    </td>
                    <td
                      title={emp.room || emp.departmentSection || ''}
                      className={`sticky ${
                        isReorderingStaff ? 'left-[320px]' : 'left-[205px]'
                      } z-20 w-[64px] min-w-[64px] border-r-2 border-b border-[#94A3B8] border-r-[#64748B] dark:border-slate-600 dark:border-r-slate-500 ${
                        isDropTarget ? 'bg-sky-100 dark:bg-sky-900/70' : 'bg-white dark:bg-[#162033]'
                      } px-1.5 py-1 text-center font-medium text-slate-600 dark:text-slate-300 truncate shadow-[2px_0_4px_-2px_rgba(15,23,42,0.12)]`}
                    >
                      {formatAttendanceRoomAbbreviation(emp.room || emp.departmentSection)}
                    </td>

                    {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((day) => {
                      const coordKey = `${emp.userId}:${day}`;
                      const cell = mergedCellMap.get(coordKey);
                      const isDraft = Boolean(draftEdits[coordKey]);
                      const wk = isWeekendDay(year, month, day);
                      const hol = matchPublicHoliday(year, month, day, settings.publicHolidays);
                      const selected = isCellSelected(rowIdx, day);
                      const isAnchor =
                        anchorCell?.rowIdx === rowIdx && anchorCell?.day === day;
                      const isEditing =
                        editingCell?.rowIdx === rowIdx && editingCell?.day === day;
                      const isLastDay = day === daysInMonth;

                      const rule = cell?.symbolCode
                        ? resolveAttendanceSymbol(cell.symbolCode, allRulesMap)
                        : null;
                      const empStatusInfo = periodStatusMap.get(emp.userId);
                      const isBeforeActive = Boolean(
                        empStatusInfo?.inactiveBeforeDay && day < empStatusInfo.inactiveBeforeDay
                      );
                      const isAfterActive = Boolean(
                        empStatusInfo?.inactiveAfterDay && day > empStatusInfo.inactiveAfterDay
                      );
                      const isOutOfEmploymentDay = isBeforeActive || isAfterActive;
                      const outOfEmploymentTip = isBeforeActive
                        ? empStatusInfo?.mutedBeforeTooltip
                        : isAfterActive
                          ? empStatusInfo?.mutedAfterTooltip
                          : undefined;

                      let bgClass = 'bg-white dark:bg-[#162033]';
                      if (isOutOfEmploymentDay) {
                        bgClass = 'bg-slate-100/90 dark:bg-slate-800/60';
                      } else if (hol) {
                        bgClass = 'bg-rose-50/80 dark:bg-rose-950/25';
                      } else if (wk.isWeekend) {
                        bgClass = 'bg-amber-50/85 dark:bg-amber-950/20';
                      }

                      if (rule && !selected) {
                        if (rule.category === 'annual_leave') bgClass = 'bg-indigo-50/80 dark:bg-indigo-950/30';
                        else if (rule.category === 'holiday') bgClass = 'bg-rose-50/90 dark:bg-rose-950/35';
                        else if (rule.category === 'business_trip' || rule.category === 'field_screening')
                          bgClass = 'bg-sky-50/80 dark:bg-sky-950/30';
                        else if (rule.category === 'compensatory_leave')
                          bgClass = 'bg-teal-50/80 dark:bg-teal-950/30';
                      }

                      return (
                        <td
                          key={coordKey}
                          onMouseDown={(e) => {
                            if (e.button !== 0 || isReorderingStaff || isEditing) return;
                            const clickedKey = makeAttendanceCellKey(rowIdx, day);
                            if (e.ctrlKey || e.metaKey) {
                              const alreadySelected = selectedKeys.has(clickedKey);
                              setPinnedSelectedKeys(new Set(selectedKeys));
                              setActiveRangeMode(alreadySelected ? 'remove' : 'add');
                              setAnchorCell({ rowIdx, day });
                              setFocusCell({ rowIdx, day });
                              dragStartPointRef.current = { x: e.clientX, y: e.clientY };
                              setIsDraggingSelection(true);
                            } else if (e.shiftKey && anchorCell) {
                              setActiveRangeMode('add');
                              setFocusCell({ rowIdx, day });
                              dragStartPointRef.current = null;
                              setIsDraggingSelection(false);
                            } else {
                              setPinnedSelectedKeys(new Set());
                              setActiveRangeMode('add');
                              dragStartPointRef.current = { x: e.clientX, y: e.clientY };
                              setAnchorCell({ rowIdx, day });
                              setFocusCell({ rowIdx, day });
                              setIsDraggingSelection(true);
                            }
                            gridContainerRef.current?.focus({ preventScroll: true });
                          }}
                          onMouseEnter={(e) => {
                            if (isReorderingStaff || !isDraggingSelection) return;
                            if ((e.buttons & 1) !== 1) {
                              setIsDraggingSelection(false);
                              dragStartPointRef.current = null;
                              return;
                            }
                            const startPt = dragStartPointRef.current;
                            if (
                              startPt &&
                              Math.hypot(e.clientX - startPt.x, e.clientY - startPt.y) < 4
                            ) {
                              return;
                            }
                            setFocusCell({ rowIdx, day });
                          }}
                          onDoubleClick={() => {
                            if (isReorderingStaff || !canEdit) return;
                            setEditingAppliesToSelection(false);
                            setEditingCell({ rowIdx, day });
                            setEditingText(cell?.symbolCode || '');
                          }}
                          title={(() => {
                            const base = rule
                              ? `${emp.fullName} · ${formatMonthDayLabel(year, month, day)}: ${rule.code} (${rule.description})`
                              : hol
                                ? `${formatMonthDayLabel(year, month, day)} (${hol.name})`
                                : `${emp.fullName} · ${formatMonthDayLabel(year, month, day)}`;
                            return outOfEmploymentTip ? `${base} — ${outOfEmploymentTip}` : base;
                          })()}
                          className={`relative ${
                            isLastDay
                              ? 'border-r-2 border-r-[#64748B] dark:border-r-slate-500'
                              : 'border-r border-r-[#94A3B8] dark:border-r-slate-600'
                          } border-b border-b-[#94A3B8] dark:border-b-slate-600 p-0 text-center align-middle h-8 ${bgClass} ${
                            selected
                              ? wk.isWeekend || hol
                                ? 'bg-sky-100/80 dark:bg-sky-900/50 ring-1 ring-inset ring-[#1976D2]/75'
                                : 'bg-sky-100/90 dark:bg-sky-900/45 ring-1 ring-inset ring-[#1976D2]/75'
                              : ''
                          } ${isAnchor ? 'ring-2 ring-inset ring-[#155A9C] dark:ring-sky-400' : ''} ${
                            isDraft ? 'underline decoration-amber-500 decoration-2' : ''
                          } ${isReorderingStaff ? 'opacity-75 cursor-grab' : 'cursor-cell'}`}
                        >
                          {isEditing ? (
                            <div className="relative w-full h-full">
                              {editingAppliesToSelection && selectedCellCount > 1 && (
                                <span
                                  className="pointer-events-none absolute -top-3.5 -right-1 z-30 px-1 py-0 rounded bg-[#155A9C] text-white text-[9px] font-bold leading-tight tabular-nums shadow-xs whitespace-nowrap"
                                >
                                  ×{selectedCellCount}
                                </span>
                              )}
                              <input
                                autoFocus
                                list="cls-attendance-symbols-datalist"
                                aria-label={
                                  editingAppliesToSelection && selectedCellCount > 1
                                    ? `Nhập ký hiệu cho ${selectedCellCount} ô đang chọn`
                                    : `Nhập ký hiệu ngày ${day} cho ${emp.fullName}`
                                }
                                value={editingText}
                                onFocus={() => {
                                  skipInlineBlurRef.current = false;
                                }}
                                onChange={(e) => setEditingText(e.target.value)}
                                onBlur={() => {
                                  if (skipInlineBlurRef.current) {
                                    skipInlineBlurRef.current = false;
                                    return;
                                  }
                                  commitInlineEdit({ rowIdx, day }, editingText);
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    skipInlineBlurRef.current = true;
                                    const fillAll =
                                      e.ctrlKey ||
                                      e.metaKey ||
                                      (editingAppliesToSelection && selectedCellCount > 1);
                                    commitInlineEdit({ rowIdx, day }, editingText, fillAll);
                                    if (!fillAll) {
                                      const nextR = Math.min(filteredStaff.length - 1, rowIdx + 1);
                                      setPinnedSelectedKeys(new Set());
                                      setActiveRangeMode('add');
                                      setAnchorCell({ rowIdx: nextR, day });
                                      setFocusCell({ rowIdx: nextR, day });
                                    }
                                    gridContainerRef.current?.focus({ preventScroll: true });
                                  } else if (e.key === 'Tab') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    skipInlineBlurRef.current = true;
                                    const fillAll =
                                      editingAppliesToSelection && selectedCellCount > 1;
                                    commitInlineEdit({ rowIdx, day }, editingText, fillAll);
                                    if (!fillAll) {
                                      const nextD = Math.min(daysInMonth, day + 1);
                                      setPinnedSelectedKeys(new Set());
                                      setActiveRangeMode('add');
                                      setAnchorCell({ rowIdx, day: nextD });
                                      setFocusCell({ rowIdx, day: nextD });
                                    }
                                    gridContainerRef.current?.focus({ preventScroll: true });
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    skipInlineBlurRef.current = true;
                                    setEditingCell(null);
                                    setEditingAppliesToSelection(false);
                                    gridContainerRef.current?.focus({ preventScroll: true });
                                  }
                                }}
                                className="w-full h-full px-0.5 text-center font-mono text-[11px] font-bold bg-white dark:bg-slate-900 text-[#0F355B] dark:text-white focus:outline-none"
                              />
                            </div>
                          ) : (
                            (() => {
                              const formattedSymbol = formatAttendanceSymbolTwoLine(
                                cell?.symbolCode || cell?.rawSymbol || ''
                              );
                              const isTwoLine = formattedSymbol.includes('\n');
                              return (
                                <span
                                  className={`block px-0.5 font-mono text-center whitespace-pre-line ${
                                    isTwoLine ? 'text-[9.5px] leading-[1.08]' : 'text-[10.5px] leading-tight'
                                  } ${
                                    rule?.category === 'unpaid_leave'
                                      ? 'text-slate-500 dark:text-slate-400'
                                      : rule?.category === 'annual_leave'
                                        ? 'font-bold text-indigo-700 dark:text-indigo-300'
                                        : rule?.category === 'holiday'
                                          ? 'font-bold text-rose-700 dark:text-rose-300'
                                          : rule?.category === 'business_trip'
                                            ? 'font-bold text-amber-800 dark:text-amber-300'
                                            : 'font-semibold text-slate-900 dark:text-slate-100'
                                  }`}
                                >
                                  {formattedSymbol}
                                </span>
                              );
                            })()
                          )}
                        </td>
                      );
                    })}

                    {/* 11 Summary Columns Matching Screenshot */}
                    <td
                      onMouseEnter={() => setHoveredSummaryUserId(emp.userId)}
                      onMouseLeave={() => setHoveredSummaryUserId(null)}
                      className="relative border-r border-b border-[#94A3B8] dark:border-slate-600 bg-sky-50/60 dark:bg-sky-950/25 px-1.5 py-1 text-center font-bold tabular-nums text-[#0F355B] dark:text-sky-200 cursor-help"
                    >
                      {sum && sum.workDays > 0 ? sum.workDays.toFixed(1) : '-'}
                      {hoveredSummaryUserId === emp.userId && sum && sum.breakdown.length > 0 && (
                        <div className="absolute right-full top-0 mr-1.5 z-50 w-72 rounded-xl border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-900 p-3 shadow-xl text-left pointer-events-none">
                          <div className="text-xs font-bold text-[#0F355B] dark:text-white mb-1.5">
                            Chi tiết tính công: {emp.fullName}
                          </div>
                          <div className="space-y-1 text-[11px]">
                            {sum.breakdown.map((b) => (
                              <div key={b.code} className="flex items-center justify-between gap-2">
                                <span className="truncate text-slate-600 dark:text-slate-300">
                                  <strong className="font-mono">{b.code}</strong> ({b.description}) × {b.count}
                                </span>
                                <span className="font-mono font-semibold tabular-nums shrink-0">
                                  {b.workDays > 0 ? `+${b.workDays} công` : b.otherCategoryLabel || ''}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </td>
                    {[
                      sum?.fieldScreeningDays || 0,
                      sum?.prenatalDays || 0,
                      sum?.childSickDays || 0,
                      sum?.annualLeaveDays || 0,
                      sum?.compensatoryLeaveDays || 0,
                      sum?.holidayDays || 0,
                      sum?.sickLeaveDays || 0,
                      sum?.funeralWeddingDays || 0,
                      sum?.businessTripDays || 0,
                      sum?.studyDays || 0,
                    ].map((val, cIdx) => (
                      <td
                        key={`${emp.userId}-sum-${cIdx}`}
                        className="border-r border-b border-[#94A3B8] dark:border-slate-600 bg-orange-50/45 dark:bg-amber-950/15 px-1 py-1 text-center tabular-nums font-medium text-slate-800 dark:text-amber-100"
                      >
                        {val > 0 ? val.toFixed(1) : '-'}
                      </td>
                    ))}
                  </tr>
                );
              })}

              {displayedStaff.length === 0 && (
                <tr>
                  <td
                    colSpan={3 + daysInMonth + 11}
                    className="border-b border-[#94A3B8] dark:border-slate-600 px-4 py-8 text-center text-xs text-[#718096] dark:text-slate-400 bg-slate-50/70 dark:bg-slate-900/30"
                  >
                    {isReorderingStaff
                      ? 'Không còn nhân sự nào trong danh sách hiển thị. Bấm tên nhân sự ở mục "Nhân sự đã xóa" phía trên để thêm lại hoặc bấm Hủy.'
                      : scopedExcludedCount > 0 && !searchQuery.trim() && departmentFilter === 'ALL'
                        ? 'Tất cả nhân sự trong phạm vi đang được ẩn khỏi bảng chấm công. Bấm "Chỉnh sửa DS" để thêm lại nhân sự.'
                        : 'Không tìm thấy nhân sự phù hợp với bộ lọc hiện tại.'}
                  </td>
                </tr>
              )}

              {/* Totals Footer Row */}
              <tr className="bg-slate-100 dark:bg-slate-900 font-bold text-xs">
                <td
                  colSpan={3 + daysInMonth}
                  className="border-r-2 border-b border-[#94A3B8] border-r-[#64748B] dark:border-slate-600 dark:border-r-slate-500 px-3 py-1.5 text-right text-[#0F355B] dark:text-slate-200"
                >
                  Tổng cộng toàn bộ danh sách ({displayedStaff.length} nhân sự):
                </td>
                {[
                  columnTotals.workDays,
                  columnTotals.fieldScreeningDays,
                  columnTotals.prenatalDays,
                  columnTotals.childSickDays,
                  columnTotals.annualLeaveDays,
                  columnTotals.compensatoryLeaveDays,
                  columnTotals.holidayDays,
                  columnTotals.sickLeaveDays,
                  columnTotals.funeralWeddingDays,
                  columnTotals.businessTripDays,
                  columnTotals.studyDays,
                ].map((val, i) => (
                  <td
                    key={`tot-${i}`}
                    className={`border-r border-b border-[#94A3B8] dark:border-slate-600 ${
                      i === 0 ? 'border-r-[#64748B] dark:border-r-slate-500' : ''
                    } px-1 py-1.5 text-center tabular-nums text-[#155A9C] dark:text-sky-300`}
                  >
                    {val > 0 ? val.toFixed(1) : '-'}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>

        {/* Signers Footer Block Matching Hospital Template */}
        <div className="px-6 py-4 border-t border-[#DFE7F0] dark:border-slate-700/80 grid grid-cols-4 gap-4 text-center text-xs bg-white dark:bg-[#162033]">
          <div>
            <div className="font-bold text-slate-800 dark:text-slate-200">Người chấm công</div>
            <div className="mt-6 font-bold text-[#0F355B] dark:text-sky-300">
              {periodMeta.signers.timekeeperName || '—'}
            </div>
          </div>
          <div>
            <div className="font-bold text-slate-800 dark:text-slate-200">Trưởng khoa/phòng</div>
            <div className="mt-6 font-bold text-[#0F355B] dark:text-sky-300">
              {periodMeta.signers.deptHeadName || '—'}
            </div>
          </div>
          <div>
            <div className="font-bold text-slate-800 dark:text-slate-200">Bộ phận nhân sự</div>
            <div className="mt-6 font-bold text-[#0F355B] dark:text-sky-300">
              {periodMeta.signers.hrName || '—'}
            </div>
          </div>
          <div>
            <div className="text-[11px] italic text-slate-500 mb-0.5">
              {periodMeta.signers.signedDateText}
            </div>
            <div className="font-bold text-slate-800 dark:text-slate-200">Giám đốc</div>
            <div className="mt-4 font-bold text-[#0F355B] dark:text-sky-300">
              {periodMeta.signers.directorName || '—'}
            </div>
          </div>
        </div>
      </div>

      {/* MOBILE COMPACT DAILY ATTENDANCE VIEW (No wide scrolling needed) */}
      <div className="md:hidden space-y-2.5 print:hidden">
        <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setMobileDay((d) => Math.max(1, d - 1))}
              className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg border border-[#DFE7F0] dark:border-slate-700 cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <div className="text-center">
              <div className="text-xs font-bold text-[#0F355B] dark:text-white tabular-nums">
                Ngày {formatMonthDayLabel(year, month, mobileDay)}
              </div>
              <div className="text-[11px] text-[#718096] dark:text-slate-400">
                {WEEKDAY_SHORT_VI[isWeekendDay(year, month, mobileDay).weekdayIndex]}
                {matchPublicHoliday(year, month, mobileDay, settings.publicHolidays)?.name
                  ? ` · ${matchPublicHoliday(year, month, mobileDay, settings.publicHolidays)?.name}`
                  : ''}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setMobileDay((d) => Math.min(daysInMonth, d + 1))}
              className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg border border-[#DFE7F0] dark:border-slate-700 cursor-pointer"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          <div className="flex items-center gap-1 overflow-x-auto pb-1 custom-scrollbar">
            {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((d) => (
              <button
                key={`mob-d-${d}`}
                type="button"
                onClick={() => setMobileDay(d)}
                className={`min-w-[32px] h-8 rounded-lg text-xs font-bold tabular-nums shrink-0 cursor-pointer ${
                  d === mobileDay
                    ? 'bg-[#1976D2] text-white'
                    : isWeekendDay(year, month, d).isWeekend
                      ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800'
                      : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-[#DFE7F0] dark:border-slate-700'
                }`}
              >
                {d}
              </button>
            ))}
          </div>
        </div>

        {displayedStaff.map((emp, mobIdx) => {
          const cell = mergedCellMap.get(`${emp.userId}:${mobileDay}`);
          const sum = employeeSummaries.get(emp.userId);
          const rule = cell?.symbolCode
            ? resolveAttendanceSymbol(cell.symbolCode, allRulesMap)
            : null;
          const statusInfo = periodStatusMap.get(emp.userId);
          return (
            <div
              key={`mob-card-${emp.userId}`}
              className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl p-3 space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-sm font-bold text-[#0F355B] dark:text-white truncate">
                      {emp.fullName}
                    </span>
                    {statusInfo?.shortBadge && (
                      <span
                        title={statusInfo.tooltip}
                        className={`shrink-0 px-1.5 py-0 rounded border text-[10px] font-bold leading-tight whitespace-nowrap ${getPeriodBadgeClasses(
                          statusInfo.badgeTone
                        )}`}
                      >
                        {statusInfo.shortBadge}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-[#718096] dark:text-slate-400">
                    {emp.room || emp.departmentSection} · Công tháng:{' '}
                    <strong className="text-[#155A9C] dark:text-sky-300 tabular-nums">
                      {sum?.workDays.toFixed(1) || '0.0'}
                    </strong>{' '}
                    · Phép:{' '}
                    <strong className="tabular-nums">{sum?.annualLeaveDays.toFixed(1) || '0.0'}</strong>
                  </div>
                </div>
                {isReorderingStaff ? (
                  <div className="flex items-center gap-1 shrink-0">
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label={`Số thứ tự của ${emp.fullName}`}
                      title="Nhập số thứ tự mới"
                      value={
                        editingRankInput?.userId === emp.userId
                          ? editingRankInput.value
                          : String(mobIdx + 1)
                      }
                      onFocus={(e) => {
                        skipRankBlurRef.current = false;
                        setEditingRankInput({ userId: emp.userId, value: String(mobIdx + 1) });
                        e.currentTarget.select();
                      }}
                      onChange={(e) => {
                        const digits = e.target.value.replace(/[^\d]/g, '');
                        setEditingRankInput({ userId: emp.userId, value: digits });
                      }}
                      onBlur={(e) => {
                        if (skipRankBlurRef.current) {
                          skipRankBlurRef.current = false;
                          return;
                        }
                        handleCommitStaffPosition(emp.userId, e.currentTarget.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          e.stopPropagation();
                          skipRankBlurRef.current = true;
                          handleCommitStaffPosition(emp.userId, e.currentTarget.value);
                          e.currentTarget.blur();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          skipRankBlurRef.current = true;
                          setEditingRankInput(null);
                          e.currentTarget.blur();
                        }
                      }}
                      className="w-11 min-h-[36px] rounded-lg border border-[#1976D2]/40 dark:border-sky-700 bg-sky-50/70 dark:bg-slate-800 text-center text-xs font-bold text-[#0F355B] dark:text-sky-200 tabular-nums focus:outline-none focus:ring-2 focus:ring-[#1976D2]"
                    />
                    <button
                      type="button"
                      disabled={mobIdx === 0}
                      onClick={() => handleMoveStaffRow(emp.userId, 'up')}
                      className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-slate-50 dark:bg-slate-800 disabled:opacity-30 cursor-pointer"
                      title="Lên trên"
                    >
                      <ArrowUp className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      disabled={mobIdx === displayedStaff.length - 1}
                      onClick={() => handleMoveStaffRow(emp.userId, 'down')}
                      className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-slate-50 dark:bg-slate-800 disabled:opacity-30 cursor-pointer"
                      title="Xuống dưới"
                    >
                      <ArrowDown className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemoveStaffFromAttendance(emp.userId)}
                      className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-300 cursor-pointer"
                      title={`Xóa ${emp.fullName} khỏi danh sách chấm công`}
                      aria-label={`Xóa ${emp.fullName} khỏi danh sách chấm công`}
                    >
                      <UserMinus className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <span
                    className={`px-2 py-1 rounded-md border text-xs font-mono font-bold text-center leading-tight whitespace-pre-line shrink-0 ${
                      rule
                        ? getSymbolBadgeStyle(rule.colorToken)
                        : 'bg-slate-50 text-slate-400 border-slate-200 dark:bg-slate-800 dark:border-slate-700'
                    }`}
                  >
                    {cell?.symbolCode ? formatAttendanceSymbolTwoLine(cell.symbolCode) : 'Trống'}
                  </span>
                )}
              </div>

              {canEdit && !isReorderingStaff && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {['X', 'X/2', 'P', '1/2P', 'O', 'NB', 'CT', 'Ô'].map((code) => (
                    <button
                      key={code}
                      type="button"
                      onClick={() =>
                        stageCellChanges([
                          {
                            userId: emp.userId,
                            employeeName: emp.fullName,
                            dayOfMonth: mobileDay,
                            nextSymbol: cell?.symbolCode === code ? '' : code,
                          },
                        ])
                      }
                      className={`min-h-[36px] px-2.5 rounded-lg border text-xs font-mono font-bold cursor-pointer ${
                        cell?.symbolCode === code
                          ? 'bg-[#1976D2] text-white border-[#1976D2]'
                          : 'bg-slate-50 dark:bg-slate-800 border-[#DFE7F0] dark:border-slate-700 text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      {code}
                    </button>
                  ))}
                  <select
                    value={cell?.symbolCode || ''}
                    onChange={(e) =>
                      stageCellChanges([
                        {
                          userId: emp.userId,
                          employeeName: emp.fullName,
                          dayOfMonth: mobileDay,
                          nextSymbol: e.target.value,
                        },
                      ])
                    }
                    className="flex-1 min-w-[110px] min-h-[36px] px-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
                  >
                    <option value="">-- Khác --</option>
                    {activeSymbolsSorted.map((s) => (
                      <option key={s.id} value={s.code}>
                        {s.code} — {s.description}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          );
        })}

        {displayedStaff.length === 0 && (
          <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl p-6 text-center text-xs text-[#718096] dark:text-slate-400">
            {isReorderingStaff
              ? 'Không còn nhân sự nào trong danh sách hiển thị. Bấm tên nhân sự ở mục "Nhân sự đã xóa" phía trên để thêm lại.'
              : 'Không có nhân sự hiển thị trong bảng chấm công.'}
          </div>
        )}
      </div>

      {/* Datalist for inline typing hints */}
      <datalist id="cls-attendance-symbols-datalist">
        {activeSymbolsSorted.map((s) => (
          <option key={s.id} value={s.code}>
            {s.description}
          </option>
        ))}
      </datalist>

      {/* Excel File Import Confirmation Modal */}
      {excelImportSummaryPreview && (
        <div className="fixed inset-0 z-[94] flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
          <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-2xl max-w-2xl w-full overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-700">
              <h3 className="text-sm font-bold text-[#0F355B] dark:text-white">
                Xem trước nhập bảng chấm công từ Excel
              </h3>
              <p className="text-xs text-[#718096] dark:text-slate-400">
                Tệp: <strong>{excelImportSummaryPreview.fileName}</strong> · Tháng {month}/{year}
              </p>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="p-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50">
                  <div className="text-[#718096]">Số dòng đọc</div>
                  <div className="text-base font-bold tabular-nums mt-0.5">
                    {excelImportSummaryPreview.totalRowsScanned}
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30">
                  <div className="text-emerald-700 dark:text-emerald-300">Ô hợp lệ</div>
                  <div className="text-base font-bold tabular-nums text-emerald-800 dark:text-emerald-200 mt-0.5">
                    {excelImportSummaryPreview.validChanges.length}
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30">
                  <div className="text-amber-700 dark:text-amber-300">Ký hiệu lạ</div>
                  <div className="text-base font-bold tabular-nums text-amber-800 dark:text-amber-200 mt-0.5">
                    {excelImportSummaryPreview.unknownGroups.length}
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30">
                  <div className="text-rose-700 dark:text-rose-300">NV chưa khớp</div>
                  <div className="text-base font-bold tabular-nums text-rose-800 dark:text-rose-200 mt-0.5">
                    {excelImportSummaryPreview.unmatchedEmployees.length}
                  </div>
                </div>
              </div>

              {excelImportSummaryPreview.unmatchedEmployees.length > 0 && (
                <div className="p-3 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50/50 dark:bg-rose-950/20 max-h-32 overflow-y-auto">
                  <div className="font-semibold text-rose-800 dark:text-rose-300 mb-1">
                    Nhân viên không khớp hoặc trùng tên (sẽ không tự gộp):
                  </div>
                  {excelImportSummaryPreview.unmatchedEmployees.map((u) => (
                    <div key={u.rowNumber} className="text-[11px] text-rose-700 dark:text-rose-200">
                      • Dòng {u.rowNumber}: <strong>{u.fullName}</strong> ({u.reason})
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900/60 border-t border-[#DFE7F0] dark:border-slate-700 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setExcelImportSummaryPreview(null)}
                className="px-4 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmExcelPreview()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>
                  {excelImportSummaryPreview.unknownGroups.length > 0
                    ? 'Tiếp tục xử lý ký hiệu lạ'
                    : 'Xác nhận nhập dữ liệu'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Fallback Clipboard Paste Dialog */}
      <AttendancePasteModal
        isOpen={isPasteModalOpen}
        targetEmployeeName={
          filteredStaff[selectedBounds?.minRow ?? 0]?.fullName || 'Nhân viên đầu tiên'
        }
        targetDateLabel={formatMonthDayLabel(year, month, selectedBounds?.minDay ?? 1)}
        onClose={() => setIsPasteModalOpen(false)}
        onSubmitPasteText={(raw) => {
          setIsPasteModalOpen(false);
          void processExcelTsvPaste(raw);
        }}
      />

      {/* Copy Between Employees / Dates Modal */}
      <AttendanceCopyRangeModal
        isOpen={isCopyModalOpen}
        daysInMonth={daysInMonth}
        staffList={filteredStaff}
        initialSourceUserId={
          anchorCell ? filteredStaff[anchorCell.rowIdx]?.userId : undefined
        }
        onClose={() => setIsCopyModalOpen(false)}
        onConfirmCopy={handleCopyRangeConfirm}
      />

      {/* Unknown Attendance Symbol Validation Modal */}
      <AttendanceUnknownSymbolModal
        isOpen={Boolean(unknownModalData)}
        validation={unknownModalData?.validation || null}
        activeSymbols={symbols}
        activeRulesMap={activeRulesMap}
        onCancel={() => {
          setUnknownModalData(null);
          onShowToast('Đã hủy thao tác dán/nhập', 'Toàn bộ dữ liệu cũ vẫn được giữ nguyên.', 'info');
        }}
        onConfirmApply={(resolved) => void handleConfirmUnknownResolution(resolved)}
      />

      {/* ShiftDuty & WeeklyRoster Bridge Diff Preview Modal */}
      {shiftBridgePreview && (
        <div className="fixed inset-0 z-[95] flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
          <div className="bg-white dark:bg-[#162033] border border-[#DFE7F0] dark:border-slate-700 rounded-xl shadow-2xl max-w-2xl w-full overflow-hidden flex flex-col max-h-[88vh]">
            <div className="px-5 py-3.5 border-b border-[#DFE7F0] dark:border-slate-700 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-[#0F355B] dark:text-white flex items-center gap-1.5">
                  <CalendarDays className="w-4 h-4 text-indigo-600" />
                  Xem trước đồng bộ Lịch trực &amp; Tuần CLS — Tháng {month}/{year}
                </h3>
                <p className="text-xs text-[#718096] dark:text-slate-400 mt-0.5">
                  Chỉ điền vào các ô chấm công đang còn trống; toàn bộ ô đã chấm trước đó được giữ nguyên.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShiftBridgePreview(null)}
                className="p-1.5 rounded-lg text-[#718096] hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 overflow-y-auto text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="p-3 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50">
                  <div className="text-[#718096]">Nhân sự khớp</div>
                  <div className="text-base font-bold tabular-nums mt-0.5 text-[#0F355B] dark:text-white">
                    {shiftBridgePreview.matchedEmployeeCount}
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/30">
                  <div className="text-indigo-700 dark:text-indigo-300">Từ Lịch trực</div>
                  <div className="text-base font-bold tabular-nums mt-0.5 text-indigo-800 dark:text-indigo-200">
                    {shiftBridgePreview.fromShiftCount} ô
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/30">
                  <div className="text-sky-700 dark:text-sky-300">Từ Lịch tuần CLS</div>
                  <div className="text-base font-bold tabular-nums mt-0.5 text-sky-800 dark:text-sky-200">
                    {shiftBridgePreview.fromRosterCount} ô
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30">
                  <div className="text-emerald-700 dark:text-emerald-300">Tổng ô điền mới</div>
                  <div className="text-base font-bold tabular-nums mt-0.5 text-emerald-800 dark:text-emerald-200">
                    {shiftBridgePreview.items.length} ô
                  </div>
                </div>
              </div>

              <div className="border border-[#DFE7F0] dark:border-slate-700 rounded-lg overflow-hidden max-h-64 overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-800 text-[11px] font-bold text-[#718096] uppercase sticky top-0 border-b border-[#DFE7F0] dark:border-slate-700">
                    <tr>
                      <th className="px-3 py-2">Nhân viên</th>
                      <th className="px-3 py-2">Ngày</th>
                      <th className="px-3 py-2">Mã điền</th>
                      <th className="px-3 py-2">Nguồn đối chiếu</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DFE7F0] dark:divide-slate-800">
                    {shiftBridgePreview.items.slice(0, 80).map((it) => (
                      <tr key={`${it.userId}-${it.dayOfMonth}`}>
                        <td className="px-3 py-1.5 font-semibold text-[#0F355B] dark:text-white">{it.employeeName}</td>
                        <td className="px-3 py-1.5 font-mono">{String(it.dayOfMonth).padStart(2, '0')}/{String(month).padStart(2, '0')}</td>
                        <td className="px-3 py-1.5">
                          <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-mono font-bold">
                            {it.symbolCode}
                          </span>
                        </td>
                        <td className="px-3 py-1.5 text-[#718096] dark:text-slate-300">{it.sourceDetail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {shiftBridgePreview.items.length > 80 && (
                  <div className="px-3 py-2 bg-slate-50 dark:bg-slate-800 text-[11px] text-[#718096] text-center">
                    Và {shiftBridgePreview.items.length - 80} ô khác...
                  </div>
                )}
              </div>
            </div>

            <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900/60 border-t border-[#DFE7F0] dark:border-slate-700 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={isApplyingShiftBridge}
                onClick={() => setShiftBridgePreview(null)}
                className="px-4 py-2 rounded-lg border border-[#DFE7F0] dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={isApplyingShiftBridge}
                onClick={() => void handleConfirmShiftBridgeSync()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1976D2] hover:bg-[#155A9C] text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
              >
                {isApplyingShiftBridge ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Check className="w-3.5 h-3.5" />
                )}
                <span>Xác nhận điền vào ô trống ({shiftBridgePreview.items.length})</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
