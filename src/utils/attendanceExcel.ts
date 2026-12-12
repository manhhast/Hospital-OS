import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import type { StaffProfile } from '../types/hospital';
import type {
  AnnualLeaveBalanceRecord,
  AttendanceEmployeeSummary,
  AttendancePeriodMeta,
  AttendanceRecordCell,
  AttendanceSymbolRule,
  ClipboardUnknownGroup,
  ClipboardUnknownOccurrence,
  EmployeeAnnualLeaveSummary,
} from '../types/attendance';
import {
  formatAttendanceSymbolTwoLine,
  formatMonthDayLabel,
  getDaysInMonth,
  normalizeAttendanceSymbolKey,
  resolveAttendanceSymbol,
} from './attendanceEngine';
import {
  exportMatrixToXlsxFile,
  exportStyledSheetToXlsx,
  exportObjectsToXlsxFile,
  readSpreadsheetFileToMatrix,
  readSpreadsheetFileToObjects,
  type Cell,
  type Row,
  type SheetData,
} from './excelWorkbook';

function normalizeMatchText(v?: string | null): string {
  return String(v || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchEmployeeFromExcel(
  params: { employeeId?: string; fullName?: string; department?: string },
  staffList: StaffProfile[]
): {
  status: 'matched' | 'ambiguous' | 'not_found';
  staff?: StaffProfile;
  candidates?: StaffProfile[];
} {
  const idClean = String(params.employeeId || '').trim();
  if (idClean) {
    const byId = staffList.find(
      (s) => s.userId.trim().toLowerCase() === idClean.toLowerCase()
    );
    if (byId) return { status: 'matched', staff: byId };
  }

  const nameNorm = normalizeMatchText(params.fullName);
  if (!nameNorm) return { status: 'not_found' };

  const byName = staffList.filter((s) => normalizeMatchText(s.fullName) === nameNorm);
  if (byName.length === 1) {
    return { status: 'matched', staff: byName[0] };
  }
  if (byName.length > 1) {
    const deptNorm = normalizeMatchText(params.department);
    if (deptNorm) {
      const byDept = byName.filter(
        (s) =>
          normalizeMatchText(s.room).includes(deptNorm) ||
          normalizeMatchText(s.departmentSection).includes(deptNorm) ||
          deptNorm.includes(normalizeMatchText(s.room))
      );
      if (byDept.length === 1) {
        return { status: 'matched', staff: byDept[0] };
      }
    }
    return { status: 'ambiguous', candidates: byName };
  }

  return { status: 'not_found' };
}

export interface MonthlyAttendanceImportPreview {
  fileName: string;
  year: number;
  month: number;
  detectedHeaderRowIndex: number;
  totalRowsScanned: number;
  validChanges: Array<{
    userId: string;
    employeeName: string;
    department: string;
    dayOfMonth: number;
    dateLabel: string;
    previousSymbol: string;
    newSymbol: string;
    rawSymbol: string;
    rule: AttendanceSymbolRule;
  }>;
  unknownGroups: ClipboardUnknownGroup[];
  unmatchedEmployees: Array<{ rowNumber: number; employeeId?: string; fullName: string; department?: string; reason: string }>;
  duplicateEmployees: Array<{ rowNumber: number; userId: string; fullName: string }>;
}

export async function parseMonthlyAttendanceExcelFile(params: {
  file: File;
  year: number;
  month: number;
  staffList: StaffProfile[];
  activeRulesMap: Map<string, AttendanceSymbolRule>;
  existingCellMap: Map<string, AttendanceRecordCell>;
}): Promise<MonthlyAttendanceImportPreview> {
  const { file, year, month, staffList, activeRulesMap, existingCellMap } = params;
  const matrix = await readSpreadsheetFileToMatrix(file);
  const daysInMonth = getDaysInMonth(year, month);

  // Locate header row containing "Họ và tên" or numeric day columns 1..28
  let headerRowIdx = -1;
  let colMap: {
    userIdCol: number;
    nameCol: number;
    deptCol: number;
    dayCols: Map<number, number>; // dayOfMonth -> colIdx
  } = {
    userIdCol: -1,
    nameCol: -1,
    deptCol: -1,
    dayCols: new Map(),
  };

  for (let r = 0; r < Math.min(matrix.length, 25); r++) {
    const row = matrix[r] || [];
    let foundNameCol = -1;
    let foundIdCol = -1;
    let foundDeptCol = -1;
    const candidateDayCols = new Map<number, number>();

    for (let c = 0; c < row.length; c++) {
      const cellStr = normalizeMatchText(String(row[c] ?? ''));
      if (!cellStr) continue;
      if (cellStr === 'ma nv' || cellStr === 'ma nhan vien' || cellStr === 'userid' || cellStr === 'employee id') {
        foundIdCol = c;
      } else if (cellStr.includes('ho va ten') || cellStr === 'ho ten' || cellStr === 'employee name') {
        foundNameCol = c;
      } else if (cellStr === 'phong' || cellStr.includes('khoa/phong') || cellStr === 'bo phan' || cellStr === 'department') {
        foundDeptCol = c;
      } else {
        const num = Number(cellStr.replace(/^ngay\s*/i, ''));
        if (Number.isInteger(num) && num >= 1 && num <= 31 && !candidateDayCols.has(num)) {
          candidateDayCols.set(num, c);
        }
      }
    }

    if ((foundNameCol >= 0 || foundIdCol >= 0) && candidateDayCols.size >= 5) {
      headerRowIdx = r;
      colMap = {
        userIdCol: foundIdCol,
        nameCol: foundNameCol,
        deptCol: foundDeptCol,
        dayCols: candidateDayCols,
      };
      break;
    }
  }

  // Fallback check if day numbers are on the next row (like BangchamcongkhoaCLSnam2026 screenshot where "Ngày trong tháng" is row 4 and 1..31 is row 5!)
  if (headerRowIdx === -1) {
    for (let r = 0; r < Math.min(matrix.length - 1, 25); r++) {
      const row = matrix[r] || [];
      const nextRow = matrix[r + 1] || [];
      let foundNameCol = -1;
      let foundIdCol = -1;
      let foundDeptCol = -1;

      for (let c = 0; c < row.length; c++) {
        const cellStr = normalizeMatchText(String(row[c] ?? ''));
        if (cellStr.includes('ho va ten') || cellStr === 'ho ten') foundNameCol = c;
        else if (cellStr === 'ma nv' || cellStr === 'ma nhan vien') foundIdCol = c;
        else if (cellStr === 'phong' || cellStr.includes('khoa/phong')) foundDeptCol = c;
      }

      const candidateDayCols = new Map<number, number>();
      for (let c = 0; c < nextRow.length; c++) {
        const cellStr = String(nextRow[c] ?? '').trim();
        const num = Number(cellStr);
        if (Number.isInteger(num) && num >= 1 && num <= 31 && !candidateDayCols.has(num)) {
          candidateDayCols.set(num, c);
        }
      }

      if ((foundNameCol >= 0 || foundIdCol >= 0) && candidateDayCols.size >= 5) {
        headerRowIdx = r + 1;
        colMap = {
          userIdCol: foundIdCol,
          nameCol: foundNameCol,
          deptCol: foundDeptCol,
          dayCols: candidateDayCols,
        };
        break;
      }
    }
  }

  if (headerRowIdx === -1) {
    throw new Error(
      'Không nhận diện được cấu trúc bảng chấm công (cần cột "Họ và tên" hoặc "Mã NV" và các cột ngày 1..31). Hãy tải tệp mẫu chuẩn từ hệ thống để đối chiếu.'
    );
  }

  const validChanges: MonthlyAttendanceImportPreview['validChanges'] = [];
  const unknownMap = new Map<string, ClipboardUnknownGroup>();
  const unmatchedEmployees: MonthlyAttendanceImportPreview['unmatchedEmployees'] = [];
  const duplicateEmployees: MonthlyAttendanceImportPreview['duplicateEmployees'] = [];
  const seenStaffIds = new Set<string>();
  let totalRowsScanned = 0;

  for (let r = headerRowIdx + 1; r < matrix.length; r++) {
    const row = matrix[r] || [];
    const empIdRaw = colMap.userIdCol >= 0 ? String(row[colMap.userIdCol] ?? '').trim() : '';
    const empNameRaw = colMap.nameCol >= 0 ? String(row[colMap.nameCol] ?? '').trim() : '';
    const empDeptRaw = colMap.deptCol >= 0 ? String(row[colMap.deptCol] ?? '').trim() : '';

    if (!empIdRaw && !empNameRaw) continue;
    const normName = normalizeMatchText(empNameRaw);
    if (
      normName.startsWith('nguoi cham cong') ||
      normName.startsWith('truong khoa') ||
      normName.startsWith('bo phan nhan su') ||
      normName.startsWith('giam doc') ||
      normName.startsWith('bac giang,')
    ) {
      break;
    }

    totalRowsScanned += 1;
    const match = matchEmployeeFromExcel(
      { employeeId: empIdRaw, fullName: empNameRaw, department: empDeptRaw },
      staffList
    );

    if (match.status === 'not_found') {
      unmatchedEmployees.push({
        rowNumber: r + 1,
        employeeId: empIdRaw || undefined,
        fullName: empNameRaw || '(Trống)',
        department: empDeptRaw || undefined,
        reason: 'Không khớp nhân sự nào trong danh mục nhân viên',
      });
      continue;
    }

    if (match.status === 'ambiguous' || !match.staff) {
      unmatchedEmployees.push({
        rowNumber: r + 1,
        employeeId: empIdRaw || undefined,
        fullName: empNameRaw,
        department: empDeptRaw || undefined,
        reason: `Trùng tên (${match.candidates?.length || 2} nhân viên), cần bổ sung Mã NV hoặc Phòng để phân biệt`,
      });
      continue;
    }

    const staff = match.staff;
    if (seenStaffIds.has(staff.userId)) {
      duplicateEmployees.push({
        rowNumber: r + 1,
        userId: staff.userId,
        fullName: staff.fullName,
      });
      continue;
    }
    seenStaffIds.add(staff.userId);

    for (let day = 1; day <= daysInMonth; day++) {
      const colIdx = colMap.dayCols.get(day);
      if (colIdx === undefined) continue;
      const rawVal = String(row[colIdx] ?? '');
      const normalized = normalizeAttendanceSymbolKey(rawVal);
      if (!normalized) continue;

      const rule = resolveAttendanceSymbol(normalized, activeRulesMap);
      const prevCell = existingCellMap.get(`${staff.userId}:${day}`);
      const dateLabel = formatMonthDayLabel(year, month, day);

      if (rule) {
        validChanges.push({
          userId: staff.userId,
          employeeName: staff.fullName,
          department: staff.room || staff.departmentSection,
          dayOfMonth: day,
          dateLabel,
          previousSymbol: prevCell?.symbolCode || '',
          newSymbol: rule.code,
          rawSymbol: rawVal.trim(),
          rule,
        });
      } else {
        const occ: ClipboardUnknownOccurrence = {
          occurrenceId: `${staff.userId}:${day}:${r}:${colIdx}`,
          rowOffset: r,
          colOffset: colIdx,
          userId: staff.userId,
          employeeName: staff.fullName,
          department: staff.room || staff.departmentSection,
          dayOfMonth: day,
          dateLabel,
          rawSymbol: rawVal.trim(),
          normalizedSymbol: normalized,
        };
        const grp = unknownMap.get(normalized);
        if (grp) {
          grp.occurrences.push(occ);
          if (!grp.rawExamples.includes(rawVal.trim())) grp.rawExamples.push(rawVal.trim());
        } else {
          unknownMap.set(normalized, {
            normalizedSymbol: normalized,
            rawExamples: [rawVal.trim()],
            occurrences: [occ],
          });
        }
      }
    }
  }

  return {
    fileName: file.name,
    year,
    month,
    detectedHeaderRowIndex: headerRowIdx + 1,
    totalRowsScanned,
    validChanges,
    unknownGroups: Array.from(unknownMap.values()),
    unmatchedEmployees,
    duplicateEmployees,
  };
}

export interface LeaveBalanceExcelRow {
  rowNumber: number;
  userId: string;
  employeeName: string;
  department: string;
  year: number;
  openingBalance: number;
  annualEntitlement: number;
  occupationalBonus: number;
  seniorityBonus: number;
  seniorityMode: 'auto' | 'manual';
  approvedAdjustments: number;
  eligibleCarryOver: number;
  note?: string;
  hasConflict?: boolean;
}

export interface LeaveBalanceImportPreview {
  fileName: string;
  validRows: LeaveBalanceExcelRow[];
  invalidRows: Array<{ rowNumber: number; rawName: string; reason: string }>;
  duplicateRows: Array<{ rowNumber: number; userId: string; employeeName: string }>;
  notFoundRows: Array<{ rowNumber: number; employeeId?: string; employeeName: string; department?: string }>;
}

export async function parseAnnualLeaveBalancesExcelFile(params: {
  file: File;
  defaultYear: number;
  staffList: StaffProfile[];
  existingBalancesMap: Map<string, AnnualLeaveBalanceRecord>;
}): Promise<LeaveBalanceImportPreview> {
  const rows = await readSpreadsheetFileToObjects(params.file);
  const validRows: LeaveBalanceExcelRow[] = [];
  const invalidRows: LeaveBalanceImportPreview['invalidRows'] = [];
  const duplicateRows: LeaveBalanceImportPreview['duplicateRows'] = [];
  const notFoundRows: LeaveBalanceImportPreview['notFoundRows'] = [];
  const seenUserYear = new Set<string>();

  const pick = (obj: Record<string, unknown>, candidates: string[]): unknown => {
    for (const key of Object.keys(obj)) {
      const kNorm = normalizeMatchText(key);
      if (candidates.some((c) => kNorm === c || kNorm.includes(c))) {
        return obj[key];
      }
    }
    return undefined;
  };

  rows.forEach((rawRow, idx) => {
    const rowNumber = idx + 2;
    const empId = String(pick(rawRow, ['ma nv', 'ma nhan vien', 'employee id', 'userid']) || '').trim();
    const empName = String(pick(rawRow, ['ho va ten', 'ho ten', 'employee name']) || '').trim();
    const dept = String(pick(rawRow, ['khoa/phong', 'phong', 'bo phan', 'department']) || '').trim();

    if (!empId && !empName) return;

    const match = matchEmployeeFromExcel(
      { employeeId: empId, fullName: empName, department: dept },
      params.staffList
    );

    if (match.status === 'not_found') {
      notFoundRows.push({
        rowNumber,
        employeeId: empId || undefined,
        employeeName: empName || '(Trống)',
        department: dept || undefined,
      });
      return;
    }
    if (match.status === 'ambiguous' || !match.staff) {
      invalidRows.push({
        rowNumber,
        rawName: empName,
        reason: 'Trùng họ tên nhân viên, cần bổ sung Mã NV hoặc Phòng để khớp chính xác',
      });
      return;
    }

    const yearVal = Number(pick(rawRow, ['nam', 'year']) || params.defaultYear);
    if (!Number.isInteger(yearVal) || yearVal < 2000 || yearVal > 2100) {
      invalidRows.push({ rowNumber, rawName: match.staff.fullName, reason: 'Năm không hợp lệ' });
      return;
    }

    const dedupKey = `${yearVal}:${match.staff.userId}`;
    if (seenUserYear.has(dedupKey)) {
      duplicateRows.push({
        rowNumber,
        userId: match.staff.userId,
        employeeName: match.staff.fullName,
      });
      return;
    }
    seenUserYear.add(dedupKey);

    const openingBalance = Number(
      pick(rawRow, ['con phep dau ky', 'dau ky', 'opening', 'so du dau ky']) ?? 0
    );
    const annualEntitlement = Number(
      pick(rawRow, ['phep goc', 'phep nam tieu chuan', 'tieu chuan', 'duoc huong', 'entitlement']) ?? 12
    );
    const rawOcc = pick(rawRow, [
      'dac diem nghe nghiep',
      'dac thu nghe nghiep',
      'nghe nghiep',
      'occupational',
    ]);
    const occupationalBonus =
      rawOcc !== undefined && rawOcc !== ''
        ? Math.max(0, Number(rawOcc))
        : Math.max(0, Number(match.staff.occupationalLeaveDays) || 0);
    const rawSeniority = pick(rawRow, ['phep tham nien', 'tham nien', 'seniority']);
    const rawSeniorityStr = String(rawSeniority ?? '').trim().toLowerCase();
    const isAutoSeniorityCell =
      rawSeniority === undefined ||
      rawSeniorityStr === '' ||
      rawSeniorityStr.includes('tu dong') ||
      rawSeniorityStr.includes('tự động') ||
      rawSeniorityStr === 'auto';
    const seniorityBonus = isAutoSeniorityCell
      ? Math.floor(Math.max(0, Number(match.staff.experienceYears) || 0) / 5)
      : Number(rawSeniority);
    const seniorityMode: 'auto' | 'manual' = isAutoSeniorityCell ? 'auto' : 'manual';
    const approvedAdjustments = Number(pick(rawRow, ['dieu chinh', 'adjustments']) ?? 0);
    const eligibleCarryOver = Number(
      pick(rawRow, ['chuyen sang', 'ket chuyen', 'carry']) ?? 0
    );
    const note = String(pick(rawRow, ['ghi chu', 'note']) || '').trim();

    if (
      [openingBalance, annualEntitlement, occupationalBonus, seniorityBonus, approvedAdjustments, eligibleCarryOver].some(
        (n) => !Number.isFinite(n)
      )
    ) {
      invalidRows.push({
        rowNumber,
        rawName: match.staff.fullName,
        reason: 'Giá trị số dư/ngày phép chứa ký tự không phải số',
      });
      return;
    }

    validRows.push({
      rowNumber,
      userId: match.staff.userId,
      employeeName: match.staff.fullName,
      department: match.staff.room || match.staff.departmentSection,
      year: yearVal,
      openingBalance,
      annualEntitlement,
      occupationalBonus,
      seniorityBonus,
      seniorityMode,
      approvedAdjustments,
      eligibleCarryOver,
      note: note || undefined,
      hasConflict: params.existingBalancesMap.has(`${yearVal}:${match.staff.userId}`),
    });
  });

  return {
    fileName: params.file.name,
    validRows,
    invalidRows,
    duplicateRows,
    notFoundRows,
  };
}

export async function downloadMonthlyAttendanceTemplate(params: {
  year: number;
  month: number;
  staffList: StaffProfile[];
  periodMeta: AttendancePeriodMeta;
}): Promise<void> {
  const days = getDaysInMonth(params.year, params.month);
  const header = ['STT', 'Mã NV', 'Họ và tên', 'Phòng'];
  for (let d = 1; d <= days; d++) header.push(String(d));
  const widths = [6, 14, 24, 18, ...Array.from({ length: days }, () => 8)];
  const rows = params.staffList.map((s, idx) => [
    idx + 1,
    s.userId,
    s.fullName,
    s.room || s.departmentSection,
    ...Array.from({ length: days }, () => ''),
  ]);
  await exportMatrixToXlsxFile([header, ...rows], {
    fileName: `Mau_Cham_Cong_T${String(params.month).padStart(2, '0')}_${params.year}.xlsx`,
    sheetName: `Tháng ${params.month}`,
    columnWidths: widths,
    textColumns: Array.from({ length: days + 2 }, (_, i) => i + 1),
  });
}

export async function downloadLeaveBalanceTemplate(params: {
  year: number;
  staffList: StaffProfile[];
}): Promise<void> {
  const rows = params.staffList.map((s) => ({
    'Mã NV': s.userId,
    'Họ và tên': s.fullName,
    'Khoa/phòng': s.room || s.departmentSection,
    'Năm': params.year,
    'Còn phép đầu kỳ': 0,
    'Phép gốc': 12,
    'Đặc điểm nghề nghiệp': Number(s.occupationalLeaveDays) || 0,
    'Số năm công tác': Number(s.experienceYears) || 0,
    'Phép thâm niên': 'Tự động',
    'Điều chỉnh': 0,
    'Chuyển từ năm trước': 0,
    'Ghi chú': '',
  }));
  await exportObjectsToXlsxFile(rows, {
    fileName: `Mau_Nhap_Phep_Nam_${params.year}.xlsx`,
    sheetName: `PhepNam_${params.year}`,
  });
}

const HOSPITAL_FONT = 'Times New Roman';
const BORDER_ALL = {
  borderColor: '#000000',
  borderStyle: 'thin' as const,
};
const FILL_WHITE = '#FFFFFF';
const FILL_SUMMARY_PEACH = '#F8CBAD';
const FILL_SUMMARY_LIGHT_PEACH = '#FCE4D6';
const FILL_REPORT_HEADER = '#D9E1F2';
const NUMBER_FORMAT_DASH = '0.0;-0.0;"-"';

export function splitHospitalNameLines(hospitalName?: string | null): [string, string] {
  const cleaned = String(hospitalName || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return ['CÔNG TY TNHH BỆNH VIỆN', 'ĐA KHOA SÔNG THƯƠNG BẮC GIANG'];
  }

  const rawLines = String(hospitalName || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (rawLines.length >= 2) {
    return [rawLines[0], rawLines.slice(1).join(' ')];
  }

  const bvMatch = cleaned.match(/^(.*?\bBỆNH\s+VIỆN)\s+(.+)$/iu);
  if (bvMatch) {
    return [bvMatch[1].trim(), bvMatch[2].trim()];
  }

  if (cleaned.length > 28) {
    const words = cleaned.split(' ');
    if (words.length >= 4) {
      let bestIdx = Math.ceil(words.length / 2);
      let bestDiff = Number.POSITIVE_INFINITY;
      for (let i = 1; i < words.length; i++) {
        const left = words.slice(0, i).join(' ');
        const right = words.slice(i).join(' ');
        const diff = Math.abs(left.length - right.length);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }
      return [words.slice(0, bestIdx).join(' '), words.slice(bestIdx).join(' ')];
    }
  }

  return [cleaned, ''];
}

function buildSparseRow(
  totalCols: number,
  placements: Array<{ col: number; cell: Cell }>
): Row {
  const row: Row = Array.from({ length: totalCols }, () => null);
  for (const item of placements) {
    if (item.col >= 0 && item.col < totalCols) {
      row[item.col] = item.cell;
    }
  }
  return row;
}

function roundToOneDecimal(value?: number | null): number {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10) / 10;
}

interface SummaryColumnSpec {
  key: keyof Pick<
    AttendanceEmployeeSummary,
    | 'workDays'
    | 'fieldScreeningDays'
    | 'prenatalDays'
    | 'childSickDays'
    | 'annualLeaveDays'
    | 'compensatoryLeaveDays'
    | 'holidayDays'
    | 'sickLeaveDays'
    | 'funeralWeddingDays'
    | 'businessTripDays'
    | 'studyDays'
  >;
  label: string;
  width: number;
  backgroundColor: string;
  boldValue?: boolean;
}

const MONTHLY_SUMMARY_COLUMNS: SummaryColumnSpec[] = [
  { key: 'workDays', label: 'SC đi làm', width: 7.2, backgroundColor: FILL_WHITE, boldValue: true },
  { key: 'fieldScreeningDays', label: 'Khám tuyến', width: 6.8, backgroundColor: FILL_SUMMARY_PEACH },
  { key: 'prenatalDays', label: 'Khám thai', width: 6.2, backgroundColor: FILL_SUMMARY_PEACH },
  { key: 'childSickDays', label: 'Con ốm', width: 5.8, backgroundColor: FILL_SUMMARY_PEACH },
  { key: 'annualLeaveDays', label: 'Phép', width: 5.8, backgroundColor: FILL_SUMMARY_PEACH },
  { key: 'compensatoryLeaveDays', label: 'nghỉ bù', width: 5.8, backgroundColor: FILL_SUMMARY_PEACH },
  { key: 'holidayDays', label: 'Lễ tết', width: 5.8, backgroundColor: FILL_WHITE },
  { key: 'sickLeaveDays', label: 'Nghỉ ốm', width: 6.0, backgroundColor: FILL_SUMMARY_LIGHT_PEACH },
  { key: 'funeralWeddingDays', label: 'Hiếu, hỉ', width: 6.2, backgroundColor: FILL_SUMMARY_LIGHT_PEACH },
  { key: 'businessTripDays', label: 'Công tác', width: 6.2, backgroundColor: FILL_SUMMARY_LIGHT_PEACH },
  { key: 'studyDays', label: 'Học luôn', width: 6.2, backgroundColor: FILL_SUMMARY_LIGHT_PEACH },
];

export interface HospitalSheetBuildResult {
  sheetData: SheetData;
  columns: Array<{ width: number }>;
  sheetName: string;
  fileName: string;
}

export function buildMonthlyAttendanceHospitalSheet(params: {
  year: number;
  month: number;
  periodMeta: AttendancePeriodMeta;
  staffList: StaffProfile[];
  cellMap: Map<string, AttendanceRecordCell>;
  summaries: Map<string, AttendanceEmployeeSummary>;
}): HospitalSheetBuildResult {
  const { year, month, periodMeta, staffList, cellMap, summaries } = params;
  const daysInMonth = getDaysInMonth(year, month);
  const SUMMARY_COL_COUNT = MONTHLY_SUMMARY_COLUMNS.length;
  const TOTAL_COLS = 3 + daysInMonth + SUMMARY_COL_COUNT; // A..C (3) + days 1..daysInMonth + summary cols (11)
  const titleColumnSpan = Math.max(1, daysInMonth - 2);
  const [hospitalLine1, hospitalLine2] = splitHospitalNameLines(periodMeta.hospitalName);
  const deptTitle = (periodMeta.departmentTitle || 'KHOA: CẬN LÂM SÀNG').trim();
  const signedDateText =
    periodMeta.signers.signedDateText?.trim() ||
    `Bắc Giang, ngày ${daysInMonth} tháng ${month} năm ${year}`;

  const columns: Array<{ width: number }> = [
    { width: 4.8 }, // STT
    { width: 22 }, // Họ và tên
    { width: 10.5 }, // Phòng
    ...Array.from({ length: daysInMonth }, () => ({ width: 4.2 })), // Ngày 1..daysInMonth
    ...MONTHLY_SUMMARY_COLUMNS.map((spec) => ({ width: spec.width })),
  ];

  const sheetData: SheetData = [];

  // Row 1: Hospital line 1 (Cols A..E)
  sheetData.push(
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: hospitalLine1,
          type: String,
          columnSpan: 5,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
    ])
  );

  // Row 2: Hospital line 2 (Cols A..E)
  sheetData.push(
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: hospitalLine2,
          type: String,
          columnSpan: 5,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
    ])
  );

  // Row 3: BẢNG CHẤM CÔNG (Cols F..last day column)
  sheetData.push(
    buildSparseRow(TOTAL_COLS, [
      {
        col: 5,
        cell: {
          value: 'BẢNG CHẤM CÔNG',
          type: String,
          columnSpan: titleColumnSpan,
          fontFamily: HOSPITAL_FONT,
          fontSize: 12,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 20,
        },
      },
    ])
  );

  // Row 4: THÁNG M NĂM YYYY (Cols F..last day column)
  sheetData.push(
    buildSparseRow(TOTAL_COLS, [
      {
        col: 5,
        cell: {
          value: `THÁNG ${month} NĂM ${year}`,
          type: String,
          columnSpan: titleColumnSpan,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
    ])
  );

  // Row 5: KHOA: ... (Cols A..E)
  sheetData.push(
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: deptTitle,
          type: String,
          columnSpan: 5,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'left',
          alignVertical: 'center',
          height: 19,
        },
      },
    ])
  );

  // Row 6: Table Header Line 1 (rowSpan=2 on STT, Họ và tên, Phòng; columnSpan=daysInMonth on Ngày trong tháng; columnSpan=11 on Cộng ngày công)
  sheetData.push(
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: 'STT',
          type: String,
          rowSpan: 2,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 22,
          ...BORDER_ALL,
        },
      },
      {
        col: 1,
        cell: {
          value: 'Họ và tên',
          type: String,
          rowSpan: 2,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          ...BORDER_ALL,
        },
      },
      {
        col: 2,
        cell: {
          value: 'Phòng',
          type: String,
          rowSpan: 2,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          ...BORDER_ALL,
        },
      },
      {
        col: 3,
        cell: {
          value: 'Ngày trong tháng',
          type: String,
          columnSpan: daysInMonth,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          ...BORDER_ALL,
        },
      },
      {
        col: 3 + daysInMonth,
        cell: {
          value: 'Cộng ngày công',
          type: String,
          columnSpan: SUMMARY_COL_COUNT,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          ...BORDER_ALL,
        },
      },
    ])
  );

  // Row 7: Table Header Line 2 (days 1..daysInMonth + 11 summary headers, uncolored)
  const headerRow2: Row = [null, null, null];
  for (let day = 1; day <= daysInMonth; day++) {
    headerRow2.push({
      value: day,
      type: Number,
      fontFamily: HOSPITAL_FONT,
      fontSize: 9.5,
      fontWeight: 'bold',
      align: 'center',
      alignVertical: 'center',
      height: day === 1 ? 28 : undefined,
      ...BORDER_ALL,
    });
  }
  for (const spec of MONTHLY_SUMMARY_COLUMNS) {
    headerRow2.push({
      value: spec.label,
      type: String,
      fontFamily: HOSPITAL_FONT,
      fontSize: 9,
      fontWeight: 'bold',
      align: 'center',
      alignVertical: 'center',
      wrap: true,
      ...BORDER_ALL,
    });
  }
  sheetData.push(headerRow2);

  // Data Rows (staffList, uncolored)
  staffList.forEach((staff, idx) => {
    const sum = summaries.get(staff.userId);
    let rowHasMultiLineSymbol = false;
    const dayCells: Cell[] = [];

    for (let day = 1; day <= daysInMonth; day++) {
      const cell = cellMap.get(`${staff.userId}:${day}`);
      const symbolText = formatAttendanceSymbolTwoLine(cell?.rawSymbol || cell?.symbolCode);
      if (symbolText.includes('\n')) {
        rowHasMultiLineSymbol = true;
      }
      dayCells.push({
        value: symbolText,
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 9.5,
        align: 'center',
        alignVertical: 'center',
        wrap: true,
        ...BORDER_ALL,
      });
    }

    const row: Row = [
      {
        value: idx + 1,
        type: Number,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        align: 'center',
        alignVertical: 'center',
        height: rowHasMultiLineSymbol ? 26 : 22,
        ...BORDER_ALL,
      },
      {
        value: staff.fullName,
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        align: 'left',
        alignVertical: 'center',
        ...BORDER_ALL,
      },
      {
        value: staff.room || staff.departmentSection || '',
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 9.5,
        align: 'center',
        alignVertical: 'center',
        wrap: true,
        ...BORDER_ALL,
      },
      ...dayCells,
    ];

    for (const spec of MONTHLY_SUMMARY_COLUMNS) {
      row.push({
        value: roundToOneDecimal(sum?.[spec.key]),
        type: Number,
        format: NUMBER_FORMAT_DASH,
        fontFamily: HOSPITAL_FONT,
        fontSize: 9.5,
        fontWeight: spec.boldValue ? 'bold' : undefined,
        align: 'center',
        alignVertical: 'center',
        ...BORDER_ALL,
      });
    }

    sheetData.push(row);
  });

  // Footer: Date line right-aligned over the rightmost 15 columns
  const dateColStart = Math.max(3, TOTAL_COLS - 15);
  const dateColSpan = TOTAL_COLS - dateColStart;
  sheetData.push(
    buildSparseRow(TOTAL_COLS, [
      {
        col: dateColStart,
        cell: {
          value: signedDateText,
          type: String,
          columnSpan: dateColSpan,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10.5,
          fontStyle: 'italic',
          align: 'center',
          alignVertical: 'center',
          height: 20,
        },
      },
    ])
  );

  const q1 = 8;
  const q2 = 12;
  const q3 = 11;
  const q4 = Math.max(1, TOTAL_COLS - (q1 + q2 + q3));

  // Footer: Signer role titles (4 spans covering all TOTAL_COLS columns)
  sheetData.push(
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: 'Người chấm công',
          type: String,
          columnSpan: q1,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 20,
        },
      },
      {
        col: q1,
        cell: {
          value: 'Trưởng khoa/phòng',
          type: String,
          columnSpan: q2,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
      {
        col: q1 + q2,
        cell: {
          value: 'Bộ phận nhân sự',
          type: String,
          columnSpan: q3,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
      {
        col: q1 + q2 + q3,
        cell: {
          value: 'Giám đốc',
          type: String,
          columnSpan: q4,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
    ])
  );

  // 3 spacer rows for physical signature ink
  for (let i = 0; i < 3; i++) {
    sheetData.push(
      buildSparseRow(TOTAL_COLS, [
        {
          col: 0,
          cell: {
            value: '',
            type: String,
            height: 18,
          },
        },
      ])
    );
  }

  // Footer: Signer full names
  sheetData.push(
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: periodMeta.signers.timekeeperName || '',
          type: String,
          columnSpan: q1,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 20,
        },
      },
      {
        col: q1,
        cell: {
          value: periodMeta.signers.deptHeadName || '',
          type: String,
          columnSpan: q2,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
      {
        col: q1 + q2,
        cell: {
          value: periodMeta.signers.hrName || '',
          type: String,
          columnSpan: q3,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
      {
        col: q1 + q2 + q3,
        cell: {
          value: periodMeta.signers.directorName || '',
          type: String,
          columnSpan: q4,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
    ])
  );

  return {
    sheetData,
    columns,
    sheetName: `Tháng ${month}`,
    fileName: `Bang_Cham_Cong_T${String(month).padStart(2, '0')}_${year}.xlsx`,
  };
}

export async function exportMonthlyAttendanceToXlsx(params: {
  year: number;
  month: number;
  periodMeta: AttendancePeriodMeta;
  staffList: StaffProfile[];
  cellMap: Map<string, AttendanceRecordCell>;
  summaries: Map<string, AttendanceEmployeeSummary>;
}): Promise<void> {
  const built = buildMonthlyAttendanceHospitalSheet(params);
  await exportStyledSheetToXlsx({
    sheetData: built.sheetData,
    fileName: built.fileName,
    sheetName: built.sheetName,
    columns: built.columns,
    orientation: 'landscape',
    stickyRowsCount: 7,
    stickyColumnsCount: 3,
    fontFamily: HOSPITAL_FONT,
    fontSize: 10,
  });
}

function appendHospitalSignatureFooter(params: {
  sheetData: SheetData;
  totalCols: number;
  signedDateText: string;
  signers?: {
    timekeeperName?: string;
    deptHeadName?: string;
    hrName?: string;
    directorName?: string;
  };
}): void {
  const { sheetData, totalCols, signedDateText, signers } = params;
  const cols = Math.max(totalCols, 4);
  const dateColStart = Math.max(0, Math.floor(cols * 0.6));
  const dateColSpan = cols - dateColStart;

  sheetData.push(
    buildSparseRow(cols, [
      {
        col: dateColStart,
        cell: {
          value: signedDateText,
          type: String,
          columnSpan: dateColSpan,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10.5,
          fontStyle: 'italic',
          align: 'center',
          alignVertical: 'center',
          height: 20,
        },
      },
    ])
  );

  const q1 = Math.max(1, Math.floor(cols / 4));
  const q2 = Math.max(1, Math.floor(cols / 4));
  const q3 = Math.max(1, Math.floor(cols / 4));
  const q4 = Math.max(1, cols - (q1 + q2 + q3));
  const blocks = [
    { start: 0, span: q1, title: 'Người lập biểu', name: signers?.timekeeperName || '' },
    { start: q1, span: q2, title: 'Trưởng khoa/phòng', name: signers?.deptHeadName || '' },
    { start: q1 + q2, span: q3, title: 'Bộ phận nhân sự', name: signers?.hrName || '' },
    { start: q1 + q2 + q3, span: q4, title: 'Giám đốc', name: signers?.directorName || '' },
  ];

  sheetData.push(
    buildSparseRow(
      cols,
      blocks.map((b) => ({
        col: b.start,
        cell: {
          value: b.title,
          type: String,
          columnSpan: b.span,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 20,
        },
      }))
    )
  );

  for (let i = 0; i < 3; i++) {
    sheetData.push(
      buildSparseRow(cols, [
        {
          col: 0,
          cell: { value: '', type: String, height: 18 },
        },
      ])
    );
  }

  sheetData.push(
    buildSparseRow(
      cols,
      blocks.map((b) => ({
        col: b.start,
        cell: {
          value: b.name,
          type: String,
          columnSpan: b.span,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 20,
        },
      }))
    )
  );
}

export function buildAnnualLeaveSummaryHospitalSheet(params: {
  year: number;
  staffList: StaffProfile[];
  summaries: Map<string, EmployeeAnnualLeaveSummary>;
  hospitalName?: string;
  departmentTitle?: string;
  signers?: {
    timekeeperName?: string;
    deptHeadName?: string;
    hrName?: string;
    directorName?: string;
  };
}): HospitalSheetBuildResult {
  const { year, staffList, summaries } = params;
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
    'Chuyển năm trước',
    'Tổng được hưởng',
    ...Array.from({ length: 12 }, (_, i) => `T${i + 1}`),
    'Cả ngày',
    'Nửa ngày',
    'Tổng đã nghỉ',
    'Chờ duyệt',
    'Còn lại',
  ];
  const TOTAL_COLS = headers.length; // 28 columns
  const [hospitalLine1, hospitalLine2] = splitHospitalNameLines(params.hospitalName);
  const deptTitle = (params.departmentTitle || 'KHOA: CẬN LÂM SÀNG').trim();
  const leftCols = 4;
  const titleStart = 4;
  const titleSpan = TOTAL_COLS - titleStart;

  const columns: Array<{ width: number }> = [
    { width: 5 }, // STT
    { width: 22 }, // Họ và tên
    { width: 12 }, // Phòng
    { width: 8 }, // Đầu kỳ
    { width: 8.5 }, // Phép gốc
    { width: 9.5 }, // Nghề nghiệp
    { width: 7.5 }, // Năm CT
    { width: 8.5 }, // Thâm niên
    { width: 8.5 }, // Điều chỉnh
    { width: 10 }, // Chuyển năm trước
    { width: 10 }, // Tổng được hưởng
    ...Array.from({ length: 12 }, () => ({ width: 5.5 })), // T1..T12
    { width: 7.5 }, // Cả ngày
    { width: 7.5 }, // Nửa ngày
    { width: 9 }, // Tổng đã nghỉ
    { width: 8.5 }, // Chờ duyệt
    { width: 8.5 }, // Còn lại
  ];

  const sheetData: SheetData = [
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: hospitalLine1,
          type: String,
          columnSpan: leftCols,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
      {
        col: titleStart,
        cell: {
          value: 'BẢNG TỔNG HỢP THEO DÕI PHÉP NĂM',
          type: String,
          columnSpan: titleSpan,
          fontFamily: HOSPITAL_FONT,
          fontSize: 12,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
    ]),
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: hospitalLine2,
          type: String,
          columnSpan: leftCols,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
      {
        col: titleStart,
        cell: {
          value: `NĂM ${year}`,
          type: String,
          columnSpan: titleSpan,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
    ]),
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: deptTitle,
          type: String,
          columnSpan: leftCols + 2,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'left',
          alignVertical: 'center',
          height: 19,
        },
      },
    ]),
    headers.map((h, colIdx) => ({
      value: h,
      type: String,
      fontFamily: HOSPITAL_FONT,
      fontSize: 9.5,
      fontWeight: 'bold' as const,
      align: 'center' as const,
      alignVertical: 'center' as const,
      wrap: true,
      backgroundColor:
        colIdx === 10 || colIdx === 27
          ? FILL_REPORT_HEADER
          : colIdx === 25
            ? FILL_SUMMARY_LIGHT_PEACH
            : FILL_SUMMARY_PEACH,
      height: colIdx === 0 ? 28 : undefined,
      ...BORDER_ALL,
    })),
  ];

  staffList.forEach((staff, idx) => {
    const sum = summaries.get(staff.userId);
    const numCells = [
      roundToOneDecimal(sum?.openingBalance),
      roundToOneDecimal(sum?.annualEntitlement),
      roundToOneDecimal(sum?.occupationalBonus),
      Math.round(Number(sum?.serviceYears) || 0),
      roundToOneDecimal(sum?.seniorityBonus),
      roundToOneDecimal(sum?.approvedAdjustments),
      roundToOneDecimal(sum?.eligibleCarryOver),
      roundToOneDecimal(sum?.totalAvailable),
      ...Array.from({ length: 12 }, (_, i) => roundToOneDecimal(sum?.monthlyUsage[i + 1]?.totalDays)),
      roundToOneDecimal(sum?.fullDaysTaken),
      roundToOneDecimal(sum?.halfDaysTaken),
      roundToOneDecimal(sum?.actualTaken),
      roundToOneDecimal(sum?.pendingLeaveDays),
      roundToOneDecimal(sum?.remainingLeave),
    ];

    const row: Row = [
      {
        value: idx + 1,
        type: Number,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        align: 'center',
        alignVertical: 'center',
        backgroundColor: FILL_WHITE,
        height: 21,
        ...BORDER_ALL,
      },
      {
        value: staff.fullName,
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        align: 'left',
        alignVertical: 'center',
        backgroundColor: FILL_WHITE,
        ...BORDER_ALL,
      },
      {
        value: staff.room || staff.departmentSection || '',
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 9.5,
        align: 'center',
        alignVertical: 'center',
        wrap: true,
        backgroundColor: FILL_WHITE,
        ...BORDER_ALL,
      },
      ...numCells.map((val, offset) => {
        const colIdx = offset + 3;
        const isHighlight = colIdx === 10 || colIdx === 25 || colIdx === 27;
        return {
          value: val,
          type: Number,
          format: NUMBER_FORMAT_DASH,
          fontFamily: HOSPITAL_FONT,
          fontSize: 9.5,
          fontWeight: isHighlight ? ('bold' as const) : undefined,
          align: 'center' as const,
          alignVertical: 'center' as const,
          backgroundColor:
            colIdx === 10 || colIdx === 27
              ? '#EEF4FB'
              : colIdx === 25
                ? FILL_SUMMARY_LIGHT_PEACH
                : FILL_WHITE,
          ...BORDER_ALL,
        };
      }),
    ];
    sheetData.push(row);
  });

  const now = new Date();
  appendHospitalSignatureFooter({
    sheetData,
    totalCols: TOTAL_COLS,
    signedDateText: `Bắc Giang, ngày ${now.getDate()} tháng ${now.getMonth() + 1} năm ${year}`,
    signers: params.signers,
  });

  return {
    sheetData,
    columns,
    sheetName: `TH Phep ${year}`,
    fileName: `Tong_Hop_Phep_Nam_${year}.xlsx`,
  };
}

export async function exportAnnualLeaveSummaryToXlsx(params: {
  year: number;
  staffList: StaffProfile[];
  summaries: Map<string, EmployeeAnnualLeaveSummary>;
  hospitalName?: string;
  departmentTitle?: string;
  signers?: {
    timekeeperName?: string;
    deptHeadName?: string;
    hrName?: string;
    directorName?: string;
  };
}): Promise<void> {
  const built = buildAnnualLeaveSummaryHospitalSheet(params);
  await exportStyledSheetToXlsx({
    sheetData: built.sheetData,
    fileName: built.fileName,
    sheetName: built.sheetName,
    columns: built.columns,
    orientation: 'landscape',
    stickyRowsCount: 4,
    stickyColumnsCount: 3,
    fontFamily: HOSPITAL_FONT,
    fontSize: 10,
  });
}

export function buildAttendanceReportHospitalSheet(params: {
  title: string;
  subtitle?: string;
  fileName: string;
  headers: string[];
  rows: Array<Array<string | number>>;
  hospitalName?: string;
  departmentTitle?: string;
  signers?: {
    timekeeperName?: string;
    deptHeadName?: string;
    hrName?: string;
    directorName?: string;
  };
}): HospitalSheetBuildResult {
  const { title, subtitle, fileName, headers, rows } = params;
  const TOTAL_COLS = Math.max(headers.length, 4);
  const [hospitalLine1, hospitalLine2] = splitHospitalNameLines(params.hospitalName);
  const deptTitle = (params.departmentTitle || 'KHOA: CẬN LÂM SÀNG').trim();
  const leftCols = Math.min(3, Math.max(2, Math.floor(TOTAL_COLS / 3)));
  const titleStart = leftCols;
  const titleSpan = Math.max(1, TOTAL_COLS - titleStart);

  const columns: Array<{ width: number }> = Array.from({ length: TOTAL_COLS }, (_, colIdx) => {
    const headerLabel = headers[colIdx] || '';
    let maxLen = headerLabel.length + 3;
    for (const r of rows) {
      const len = String(r[colIdx] ?? '').length;
      if (len + 2 > maxLen) maxLen = len + 2;
    }
    if (colIdx === 0 && headerLabel.toUpperCase() === 'STT') {
      return { width: 5.5 };
    }
    return { width: Math.min(Math.max(maxLen, 9.5), 32) };
  });

  const sheetData: SheetData = [
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: hospitalLine1,
          type: String,
          columnSpan: leftCols,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
      {
        col: titleStart,
        cell: {
          value: title.toUpperCase(),
          type: String,
          columnSpan: titleSpan,
          fontFamily: HOSPITAL_FONT,
          fontSize: 12,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
        },
      },
    ]),
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: hospitalLine2,
          type: String,
          columnSpan: leftCols,
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'center',
          alignVertical: 'center',
          height: 18,
        },
      },
      ...(subtitle
        ? [
            {
              col: titleStart,
              cell: {
                value: subtitle,
                type: String,
                columnSpan: titleSpan,
                fontFamily: HOSPITAL_FONT,
                fontSize: 10.5,
                fontStyle: 'italic' as const,
                align: 'center' as const,
                alignVertical: 'center' as const,
              },
            },
          ]
        : []),
    ]),
    buildSparseRow(TOTAL_COLS, [
      {
        col: 0,
        cell: {
          value: deptTitle,
          type: String,
          columnSpan: Math.min(TOTAL_COLS, leftCols + 2),
          fontFamily: HOSPITAL_FONT,
          fontSize: 11,
          fontWeight: 'bold',
          align: 'left',
          alignVertical: 'center',
          height: 19,
        },
      },
    ]),
    Array.from({ length: TOTAL_COLS }, (_, colIdx) => ({
      value: headers[colIdx] ?? '',
      type: String,
      fontFamily: HOSPITAL_FONT,
      fontSize: 10,
      fontWeight: 'bold' as const,
      align: 'center' as const,
      alignVertical: 'center' as const,
      wrap: true,
      backgroundColor: FILL_REPORT_HEADER,
      height: colIdx === 0 ? 26 : undefined,
      ...BORDER_ALL,
    })),
  ];

  rows.forEach((rawRow) => {
    const row: Row = Array.from({ length: TOTAL_COLS }, (_, colIdx) => {
      const val = rawRow[colIdx];
      const headerLower = (headers[colIdx] || '').toLowerCase();
      if (typeof val === 'number' && Number.isFinite(val)) {
        const isIntegerCol =
          headerLower === 'stt' ||
          headerLower.includes('số nhân sự') ||
          headerLower.includes('tổng ngày chấm');
        return {
          value: val,
          type: Number,
          format: isIntegerCol ? '0' : NUMBER_FORMAT_DASH,
          fontFamily: HOSPITAL_FONT,
          fontSize: 10,
          align: 'center',
          alignVertical: 'center',
          backgroundColor: FILL_WHITE,
          height: colIdx === 0 ? 21 : undefined,
          ...BORDER_ALL,
        };
      }
      return {
        value: val === null || val === undefined ? '' : String(val),
        type: String,
        fontFamily: HOSPITAL_FONT,
        fontSize: 10,
        align: colIdx === 0 && headerLower === 'stt' ? 'center' : 'left',
        alignVertical: 'center',
        wrap: true,
        backgroundColor: FILL_WHITE,
        height: colIdx === 0 ? 21 : undefined,
        ...BORDER_ALL,
      };
    });
    sheetData.push(row);
  });

  const now = new Date();
  appendHospitalSignatureFooter({
    sheetData,
    totalCols: TOTAL_COLS,
    signedDateText: `Bắc Giang, ngày ${now.getDate()} tháng ${now.getMonth() + 1} năm ${now.getFullYear()}`,
    signers: params.signers,
  });

  return {
    sheetData,
    columns,
    sheetName: 'BaoCao',
    fileName,
  };
}

export async function exportAttendanceReportToXlsx(params: {
  title: string;
  subtitle?: string;
  fileName: string;
  headers: string[];
  rows: Array<Array<string | number>>;
  hospitalName?: string;
  departmentTitle?: string;
  signers?: {
    timekeeperName?: string;
    deptHeadName?: string;
    hrName?: string;
    directorName?: string;
  };
}): Promise<void> {
  const built = buildAttendanceReportHospitalSheet(params);
  await exportStyledSheetToXlsx({
    sheetData: built.sheetData,
    fileName: built.fileName,
    sheetName: built.sheetName,
    columns: built.columns,
    orientation: 'landscape',
    stickyRowsCount: 4,
    fontFamily: HOSPITAL_FONT,
    fontSize: 10,
  });
}

function toPdfAsciiSafe(text: string): string {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

export function exportAttendanceReportToPdf(params: {
  title: string;
  subtitle?: string;
  fileName: string;
  headers: string[];
  rows: Array<Array<string | number>>;
}): void {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  doc.setFontSize(13);
  doc.text(toPdfAsciiSafe(params.title), 14, 14);
  if (params.subtitle) {
    doc.setFontSize(9.5);
    doc.text(toPdfAsciiSafe(params.subtitle), 14, 20);
  }

  autoTable(doc, {
    head: [params.headers.map(toPdfAsciiSafe)],
    body: params.rows.map((row) => row.map((cell) => toPdfAsciiSafe(String(cell ?? '')))),
    startY: params.subtitle ? 25 : 20,
    styles: { fontSize: 7.5, cellPadding: 1.8 },
    headStyles: { fillColor: [25, 118, 210] },
  });

  doc.save(params.fileName);
}
