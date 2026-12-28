import type { StaffProfile } from '../types/hospital';
import type {
  AnnualLeaveBalanceRecord,
  AttendanceEmployeeSummary,
  AttendanceLeaveRequest,
  AttendancePublicHoliday,
  AttendanceRecordCell,
  AttendanceSettingsConfig,
  AttendanceSymbolRule,
  AttendanceSymbolWeights,
  ClipboardPasteCellChange,
  ClipboardPasteValidationResult,
  ClipboardUnknownGroup,
  ClipboardUnknownOccurrence,
  EmployeeAnnualLeaveSummary,
} from '../types/attendance';

/**
 * Chuẩn hóa khóa ký hiệu chấm công nhưng GIỮ NGUYÊN DẤU TIẾNG VIỆT
 * để phân biệt chính xác "O" (Nghỉ việc riêng) với "Ô" (Ốm, điều dưỡng),
 * "CÔ" (Con ốm), "ĐH" (Đám hiếu).
 */
export function normalizeAttendanceSymbolKey(raw?: string | null): string {
  if (!raw) return '';
  return String(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*\+\s*/g, ' + ')
    .replace(/\s*\/\s*/g, '/')
    .trim()
    .toUpperCase();
}

/**
 * Định dạng ký hiệu tổ hợp (như "X/2 + 1/2P", "X/2\n+ 1/2P", "X/2 1/2P")
 * thành dạng hai dòng xếp chồng không dấu "+" đúng theo biểu mẫu bảng chấm công.
 */
export function formatAttendanceSymbolTwoLine(raw?: string | null): string {
  const str = String(raw ?? '').trim();
  if (!str) return '';

  const splitParts = str
    .split(/(?:\r?\n|\s*\+\s*)+/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  if (splitParts.length >= 2) {
    return splitParts.join('\n');
  }

  const single = splitParts[0] || str.replace(/\s+/g, ' ').trim();
  const spacePair = single.match(/^(\S+\/\S+)\s+(\S+\/\S+)$/);
  if (spacePair) {
    return `${spacePair[1]}\n${spacePair[2]}`;
  }
  return single;
}

/**
 * Rút gọn tên phòng/bộ phận để hiển thị gọn trên cột "Phòng" của Bảng chấm công tháng
 * (vd: Nội Soi -> NS, Điện Tim -> ĐT, Siêu Âm -> SA, Xét Nghiệm -> XN, X Quang -> XQ).
 */
export function formatAttendanceRoomAbbreviation(room?: string | null): string {
  const raw = String(room ?? '').trim();
  if (!raw) return '';

  const asciiLower = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (asciiLower.includes('noi soi')) return 'NS';
  if (asciiLower.includes('dien tim') || asciiLower.includes('dien tam do') || /\becg\b/.test(asciiLower)) return 'ĐT';
  if (asciiLower.includes('sieu am')) return 'SA';
  if (asciiLower.includes('xet nghiem') || /\blab\b/.test(asciiLower)) return 'XN';
  if (
    asciiLower === 'xq' ||
    asciiLower.includes('x quang') ||
    asciiLower.includes('xquang')
  ) {
    return 'XQ';
  }
  if (asciiLower.includes('msct') || asciiLower.includes('cat lop')) return 'CT';
  if (/\bmri\b/.test(asciiLower) || asciiLower.includes('cong huong tu')) return 'MRI';
  if (asciiLower.includes('gay me')) return 'GM';
  if (asciiLower.includes('tham do chuc nang')) return 'TDCN';
  if (asciiLower.includes('chan doan hinh anh')) return 'CĐHA';
  if (asciiLower.includes('hanh chinh')) return 'HC';
  if (asciiLower.includes('ban chu nhiem')) return 'BCN';

  const cleaned = raw
    .replace(/\s*-\s*tầng.*$/i, '')
    .replace(/^(phòng|bộ phận|khoa)\s+/i, '')
    .trim();

  if (!cleaned) return raw.toUpperCase();
  if (cleaned.length <= 4 && !/\s/.test(cleaned)) {
    return cleaned.toUpperCase();
  }

  const words = cleaned.split(/[\s\-_/]+/).filter(Boolean);
  if (words.length >= 2) {
    return words
      .map((w) => w.charAt(0).toLocaleUpperCase('vi-VN'))
      .join('')
      .slice(0, 4);
  }
  return cleaned.toLocaleUpperCase('vi-VN');
}

function registerSymbolLookupVariants(
  map: Map<string, AttendanceSymbolRule>,
  rawKey: string | undefined,
  rule: AttendanceSymbolRule
): void {
  const normalized = normalizeAttendanceSymbolKey(rawKey);
  if (!normalized) return;

  if (!map.has(normalized)) {
    map.set(normalized, rule);
  }

  if (normalized.includes(' + ')) {
    const spaceJoined = normalized.replace(/\s*\+\s*/g, ' ').replace(/\s+/g, ' ').trim();
    if (spaceJoined && !map.has(spaceJoined)) {
      map.set(spaceJoined, rule);
    }
  } else if (/^\S+\/\S+\s+\S+\/\S+$/.test(normalized) || (rawKey && /[\r\n]/.test(rawKey) && normalized.includes(' '))) {
    const plusJoined = normalized.replace(/\s+/g, ' + ');
    if (plusJoined && !map.has(plusJoined)) {
      map.set(plusJoined, rule);
    }
  }
}

export function buildSymbolLookupMap(
  rules: AttendanceSymbolRule[],
  options?: { includeInactive?: boolean }
): Map<string, AttendanceSymbolRule> {
  const map = new Map<string, AttendanceSymbolRule>();
  for (const rule of rules) {
    if (!options?.includeInactive && !rule.isActive) continue;
    registerSymbolLookupVariants(map, rule.code, rule);
    if (Array.isArray(rule.aliases)) {
      for (const alias of rule.aliases) {
        registerSymbolLookupVariants(map, alias, rule);
      }
    }
  }
  return map;
}

export function resolveAttendanceSymbol(
  rawSymbol: string | undefined | null,
  lookupMap: Map<string, AttendanceSymbolRule>
): AttendanceSymbolRule | null {
  const key = normalizeAttendanceSymbolKey(rawSymbol);
  if (!key) return null;
  return lookupMap.get(key) || null;
}

const SYMBOL_WEIGHT_KEYS: Array<keyof AttendanceSymbolWeights> = [
  'workDaysWeight',
  'fieldScreeningWeight',
  'prenatalWeight',
  'childSickWeight',
  'annualLeaveWeight',
  'compensatoryLeaveWeight',
  'holidayWeight',
  'sickLeaveWeight',
  'funeralWeddingWeight',
  'businessTripWeight',
  'studyWeight',
  'unpaidLeaveWeight',
  'maternityWeight',
  'practiceWeight',
  'otherWeight',
];

function hasPositiveSymbolWeight(weights?: Partial<AttendanceSymbolWeights> | null): boolean {
  if (!weights || typeof weights !== 'object') return false;
  return SYMBOL_WEIGHT_KEYS.some((k) => {
    const val = Number((weights as Record<string, unknown>)[k]);
    return Number.isFinite(val) && val > 0;
  });
}

export function hasValidRuleSnapshotWeights(
  snap?: Partial<AttendanceSymbolWeights> | null,
  fallbackRule?: Partial<AttendanceSymbolWeights> | null
): boolean {
  if (!snap || typeof snap !== 'object') return false;
  const hasAnyNumericField = SYMBOL_WEIGHT_KEYS.some(
    (k) => typeof (snap as Record<string, unknown>)[k] === 'number' && Number.isFinite((snap as Record<string, unknown>)[k])
  );
  if (!hasAnyNumericField) return false;
  if (hasPositiveSymbolWeight(snap)) return true;
  if (fallbackRule && hasPositiveSymbolWeight(fallbackRule)) return false;
  return true;
}

export function getDaysInMonth(year: number, month: number): number {
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
    return 30;
  }
  return new Date(year, month, 0).getDate();
}

export function isWeekendDay(year: number, month: number, day: number): {
  isSaturday: boolean;
  isSunday: boolean;
  isWeekend: boolean;
  weekdayIndex: number;
} {
  const d = new Date(year, month - 1, day);
  const weekdayIndex = d.getDay(); // 0 Sun .. 6 Sat
  return {
    isSaturday: weekdayIndex === 6,
    isSunday: weekdayIndex === 0,
    isWeekend: weekdayIndex === 0 || weekdayIndex === 6,
    weekdayIndex,
  };
}

export function toIsoDateStr(year: number, month: number, day: number): string {
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${year}-${m}-${d}`;
}

export function formatMonthDayLabel(year: number, month: number, day: number): string {
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${d}/${m}/${year}`;
}

export function matchPublicHoliday(
  year: number,
  month: number,
  day: number,
  holidays: AttendancePublicHoliday[]
): AttendancePublicHoliday | null {
  const iso = toIsoDateStr(year, month, day);
  const mmdd = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  for (const h of holidays) {
    if (!h || !h.date) continue;
    if (h.isRecurring) {
      const targetMmDd = h.date.length === 10 ? h.date.slice(5) : h.date;
      if (targetMmDd === mmdd) return h;
    } else if (h.endDate && /^\d{4}-\d{2}-\d{2}$/.test(h.date) && /^\d{4}-\d{2}-\d{2}$/.test(h.endDate)) {
      const start = h.date <= h.endDate ? h.date : h.endDate;
      const end = h.date <= h.endDate ? h.endDate : h.date;
      if (iso >= start && iso <= end) return h;
    } else if (h.date === iso) {
      return h;
    }
  }
  return null;
}

export function getHolidayDayCount(h: AttendancePublicHoliday): number {
  if (h.isRecurring || !h.endDate) return 1;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(h.date) || !/^\d{4}-\d{2}-\d{2}$/.test(h.endDate)) return 1;
  const start = new Date(`${h.date}T00:00:00Z`).getTime();
  const end = new Date(`${h.endDate}T00:00:00Z`).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 1;
  return Math.round((end - start) / 86400000) + 1;
}

export function formatHolidayDateRangeLabel(h: AttendancePublicHoliday): string {
  const fmtIso = (iso: string): string => {
    const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
    const mmdd = iso.match(/^(\d{2})-(\d{2})$/);
    if (mmdd) return `${mmdd[2]}/${mmdd[1]}`;
    return iso;
  };
  if (h.isRecurring) {
    const mmdd = h.date.length === 10 ? h.date.slice(5) : h.date;
    return `${fmtIso(mmdd)} (hàng năm)`;
  }
  if (h.endDate && h.endDate > h.date) {
    return `${fmtIso(h.date)} → ${fmtIso(h.endDate)}`;
  }
  return fmtIso(h.date);
}

export function isHolidayMatchingYear(h: AttendancePublicHoliday, year: number): boolean {
  if (!h || !h.date) return false;
  if (h.isRecurring) return true;
  const startYear = Number.parseInt(h.date.slice(0, 4), 10);
  const endYear = h.endDate ? Number.parseInt(h.endDate.slice(0, 4), 10) : startYear;
  if (!Number.isFinite(startYear)) return true;
  const effectiveEnd = Number.isFinite(endYear) ? endYear : startYear;
  return year >= startYear && year <= effectiveEnd;
}

export function extractWeightsFromRule(rule: AttendanceSymbolWeights & { description?: string; category?: AttendanceSymbolRule['category'] }) {
  return {
    workDaysWeight: Number(rule.workDaysWeight) || 0,
    fieldScreeningWeight: Number(rule.fieldScreeningWeight) || 0,
    prenatalWeight: Number(rule.prenatalWeight) || 0,
    childSickWeight: Number(rule.childSickWeight) || 0,
    annualLeaveWeight: Number(rule.annualLeaveWeight) || 0,
    compensatoryLeaveWeight: Number(rule.compensatoryLeaveWeight) || 0,
    holidayWeight: Number(rule.holidayWeight) || 0,
    sickLeaveWeight: Number(rule.sickLeaveWeight) || 0,
    funeralWeddingWeight: Number(rule.funeralWeddingWeight) || 0,
    businessTripWeight: Number(rule.businessTripWeight) || 0,
    studyWeight: Number(rule.studyWeight) || 0,
    unpaidLeaveWeight: Number(rule.unpaidLeaveWeight) || 0,
    maternityWeight: Number(rule.maternityWeight) || 0,
    practiceWeight: Number(rule.practiceWeight) || 0,
    otherWeight: Number(rule.otherWeight) || 0,
    description: rule.description,
    category: rule.category,
  };
}

function roundHalfUp(val: number): number {
  return Math.round(val * 100) / 100;
}

export function calculateEmployeeMonthSummary(params: {
  userId: string;
  year: number;
  month: number;
  cells: AttendanceRecordCell[];
  allRulesMap: Map<string, AttendanceSymbolRule>;
  useRuleSnapshot?: boolean;
}): AttendanceEmployeeSummary {
  const { userId, year, month, cells, allRulesMap, useRuleSnapshot = true } = params;
  const daysInMonth = getDaysInMonth(year, month);

  let workDays = 0;
  let fieldScreeningDays = 0;
  let prenatalDays = 0;
  let childSickDays = 0;
  let annualLeaveDays = 0;
  let compensatoryLeaveDays = 0;
  let holidayDays = 0;
  let sickLeaveDays = 0;
  let funeralWeddingDays = 0;
  let businessTripDays = 0;
  let studyDays = 0;
  let unpaidLeaveDays = 0;
  let maternityDays = 0;
  let practiceDays = 0;
  let otherDays = 0;

  let fullWorkDays = 0;
  let halfWorkDays = 0;
  let fullAnnualLeaveDays = 0;
  let halfAnnualLeaveDays = 0;
  let filledDaysCount = 0;

  const breakdownMap = new Map<
    string,
    {
      code: string;
      description: string;
      count: number;
      workDays: number;
      annualLeaveDays: number;
      unpaidLeaveDays: number;
      compensatoryLeaveDays: number;
      holidayDays: number;
      otherCategoryLabel?: string;
    }
  >();

  for (const cell of cells) {
    if (
      cell.userId !== userId ||
      cell.year !== year ||
      cell.month !== month ||
      cell.dayOfMonth < 1 ||
      cell.dayOfMonth > daysInMonth
    ) {
      continue;
    }

    const codeNorm = normalizeAttendanceSymbolKey(cell.symbolCode || cell.rawSymbol);
    if (!codeNorm) continue;

    const liveRule = allRulesMap.get(codeNorm);
    const weights: AttendanceSymbolWeights | undefined =
      useRuleSnapshot && hasValidRuleSnapshotWeights(cell.ruleSnapshot, liveRule)
        ? cell.ruleSnapshot
        : liveRule;

    if (!weights) continue;

    filledDaysCount += 1;

    const wWork = Number(weights.workDaysWeight) || 0;
    const wField = Number(weights.fieldScreeningWeight) || 0;
    const wPrenatal = Number(weights.prenatalWeight) || 0;
    const wChild = Number(weights.childSickWeight) || 0;
    const wAnnual = Number(weights.annualLeaveWeight) || 0;
    const wComp = Number(weights.compensatoryLeaveWeight) || 0;
    const wHol = Number(weights.holidayWeight) || 0;
    const wSick = Number(weights.sickLeaveWeight) || 0;
    const wFun = Number(weights.funeralWeddingWeight) || 0;
    const wBiz = Number(weights.businessTripWeight) || 0;
    const wStudy = Number(weights.studyWeight) || 0;
    const wUnpaid = Number(weights.unpaidLeaveWeight) || 0;
    const wMat = Number(weights.maternityWeight) || 0;
    const wPrac = Number(weights.practiceWeight) || 0;
    const wOther = Number(weights.otherWeight) || 0;

    workDays += wWork;
    fieldScreeningDays += wField;
    prenatalDays += wPrenatal;
    childSickDays += wChild;
    annualLeaveDays += wAnnual;
    compensatoryLeaveDays += wComp;
    holidayDays += wHol;
    sickLeaveDays += wSick;
    funeralWeddingDays += wFun;
    businessTripDays += wBiz;
    studyDays += wStudy;
    unpaidLeaveDays += wUnpaid;
    maternityDays += wMat;
    practiceDays += wPrac;
    otherDays += wOther;

    if (wWork >= 1) fullWorkDays += 1;
    else if (wWork > 0) halfWorkDays += 1;

    if (wAnnual >= 1) fullAnnualLeaveDays += 1;
    else if (wAnnual > 0) halfAnnualLeaveDays += 1;

    const canonicalCode = liveRule?.code || cell.symbolCode || codeNorm;
    const existing = breakdownMap.get(canonicalCode);
    const otherTags: string[] = [];
    if (wField > 0) otherTags.push(`Khám tuyến +${wField}`);
    if (wBiz > 0) otherTags.push(`Công tác +${wBiz}`);
    if (wStudy > 0) otherTags.push(`Học +${wStudy}`);
    if (wSick > 0) otherTags.push(`Ốm +${wSick}`);
    if (wChild > 0) otherTags.push(`Con ốm +${wChild}`);
    if (wPrenatal > 0) otherTags.push(`Khám thai +${wPrenatal}`);
    if (wFun > 0) otherTags.push(`Hiếu/hỉ +${wFun}`);
    if (wMat > 0) otherTags.push(`Thai sản/VS +${wMat}`);
    if (wPrac > 0) otherTags.push(`Thực hành +${wPrac}`);
    if (wOther > 0) otherTags.push(`Khác +${wOther}`);

    if (existing) {
      existing.count += 1;
      existing.workDays = roundHalfUp(existing.workDays + wWork);
      existing.annualLeaveDays = roundHalfUp(existing.annualLeaveDays + wAnnual);
      existing.unpaidLeaveDays = roundHalfUp(existing.unpaidLeaveDays + wUnpaid);
      existing.compensatoryLeaveDays = roundHalfUp(existing.compensatoryLeaveDays + wComp);
      existing.holidayDays = roundHalfUp(existing.holidayDays + wHol);
    } else {
      breakdownMap.set(canonicalCode, {
        code: canonicalCode,
        description: cell.ruleSnapshot?.description || liveRule?.description || canonicalCode,
        count: 1,
        workDays: roundHalfUp(wWork),
        annualLeaveDays: roundHalfUp(wAnnual),
        unpaidLeaveDays: roundHalfUp(wUnpaid),
        compensatoryLeaveDays: roundHalfUp(wComp),
        holidayDays: roundHalfUp(wHol),
        otherCategoryLabel: otherTags.join(', ') || undefined,
      });
    }
  }

  return {
    userId,
    workDays: roundHalfUp(workDays),
    fieldScreeningDays: roundHalfUp(fieldScreeningDays),
    prenatalDays: roundHalfUp(prenatalDays),
    childSickDays: roundHalfUp(childSickDays),
    annualLeaveDays: roundHalfUp(annualLeaveDays),
    compensatoryLeaveDays: roundHalfUp(compensatoryLeaveDays),
    holidayDays: roundHalfUp(holidayDays),
    sickLeaveDays: roundHalfUp(sickLeaveDays),
    funeralWeddingDays: roundHalfUp(funeralWeddingDays),
    businessTripDays: roundHalfUp(businessTripDays),
    studyDays: roundHalfUp(studyDays),
    unpaidLeaveDays: roundHalfUp(unpaidLeaveDays),
    maternityDays: roundHalfUp(maternityDays),
    practiceDays: roundHalfUp(practiceDays),
    otherDays: roundHalfUp(otherDays),
    fullWorkDays,
    halfWorkDays,
    fullAnnualLeaveDays,
    halfAnnualLeaveDays,
    filledDaysCount,
    daysInMonth,
    completionRate: daysInMonth > 0 ? Math.round((filledDaysCount / daysInMonth) * 100) : 0,
    breakdown: Array.from(breakdownMap.values()).sort((a, b) => b.count - a.count),
  };
}

/**
 * Trình phân tích dữ liệu clipboard TSV từ Microsoft Excel (RFC-4180 quote-aware),
 * hỗ trợ ô có xuống dòng bên trong ("X/2\n+ 1/2P"), ô trống ở đầu/giữa/cuối hàng,
 * và giữ nguyên cấu trúc bảng chữ nhật hàng x cột.
 */
export function parseExcelClipboardMatrix(text: string): string[][] {
  if (!text) return [];
  // Normalize CRLF -> LF while keeping trailing empty cell if tab ended line
  const cleaned = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // Strip one trailing newline added automatically by Excel clipboard copy
  const trimmedTrailingNewline = cleaned.endsWith('\n') ? cleaned.slice(0, -1) : cleaned;
  if (trimmedTrailingNewline === '') return [];

  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < trimmedTrailingNewline.length; i++) {
    const ch = trimmedTrailingNewline[i];
    const next = trimmedTrailingNewline[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          currentCell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"' && currentCell === '') {
      inQuotes = true;
      continue;
    }

    if (ch === '\t') {
      currentRow.push(currentCell);
      currentCell = '';
      continue;
    }

    if (ch === '\n') {
      currentRow.push(currentCell);
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
      continue;
    }

    currentCell += ch;
  }

  currentRow.push(currentCell);
  rows.push(currentRow);

  return rows;
}

export function serializeMatrixToExcelTsv(matrix: string[][]): string {
  return matrix
    .map((row) =>
      row
        .map((cell) => {
          const val = String(cell ?? '');
          if (val.includes('\t') || val.includes('\n') || val.includes('"')) {
            return `"${val.replace(/"/g, '""')}"`;
          }
          return val;
        })
        .join('\t')
    )
    .join('\n');
}

export interface GridPasteTargetRow {
  userId: string;
  fullName: string;
  department: string;
}

export function validateClipboardPaste(params: {
  matrix: string[][];
  rows: GridPasteTargetRow[];
  startRowIndex: number;
  startDay: number; // 1..daysInMonth
  daysInMonth: number;
  year: number;
  month: number;
  existingCellMap: Map<string, AttendanceRecordCell>;
  activeRulesMap: Map<string, AttendanceSymbolRule>;
  selectedRangeBounds?: {
    minRow: number;
    maxRow: number;
    minDay: number;
    maxDay: number;
  };
}): ClipboardPasteValidationResult {
  const {
    matrix,
    rows,
    startRowIndex,
    startDay,
    daysInMonth,
    year,
    month,
    existingCellMap,
    activeRulesMap,
  } = params;

  const changes: ClipboardPasteCellChange[] = [];
  const unknownMap = new Map<string, ClipboardUnknownGroup>();
  let outOfBoundsCount = 0;
  let totalParsedCols = 0;

  // Support Excel single-cell copy repeated into a larger selected box if matrix is 1x1 and selection > 1 cell
  let effectiveMatrix = matrix;
  if (
    matrix.length === 1 &&
    matrix[0]?.length === 1 &&
    params.selectedRangeBounds &&
    (params.selectedRangeBounds.maxRow > params.selectedRangeBounds.minRow ||
      params.selectedRangeBounds.maxDay > params.selectedRangeBounds.minDay)
  ) {
    const val = matrix[0][0];
    const rowCount = params.selectedRangeBounds.maxRow - params.selectedRangeBounds.minRow + 1;
    const colCount = params.selectedRangeBounds.maxDay - params.selectedRangeBounds.minDay + 1;
    effectiveMatrix = Array.from({ length: rowCount }, () =>
      Array.from({ length: colCount }, () => val)
    );
  }

  for (let rOff = 0; rOff < effectiveMatrix.length; rOff++) {
    const rowValues = effectiveMatrix[rOff] || [];
    if (rowValues.length > totalParsedCols) totalParsedCols = rowValues.length;

    const targetRowIdx = startRowIndex + rOff;
    const targetEmployee = rows[targetRowIdx];

    for (let cOff = 0; cOff < rowValues.length; cOff++) {
      const targetDay = startDay + cOff;
      if (!targetEmployee || targetDay < 1 || targetDay > daysInMonth) {
        outOfBoundsCount += 1;
        continue;
      }

      const rawVal = String(rowValues[cOff] ?? '');
      const normalized = normalizeAttendanceSymbolKey(rawVal);
      const cellKey = `${targetEmployee.userId}:${targetDay}`;
      const existing = existingCellMap.get(cellKey);
      const previousSymbol = existing?.symbolCode || '';
      const dateLabel = formatMonthDayLabel(year, month, targetDay);

      if (!normalized) {
        // Preserve empty cells cleanly (clear if cell had data, or skip no-op)
        changes.push({
          userId: targetEmployee.userId,
          employeeName: targetEmployee.fullName,
          department: targetEmployee.department,
          dayOfMonth: targetDay,
          dateLabel,
          previousSymbol,
          newSymbol: '',
          rawSymbol: rawVal,
          rule: null,
          action: previousSymbol ? 'clear' : 'skip',
        });
        continue;
      }

      const matchedRule = resolveAttendanceSymbol(normalized, activeRulesMap);
      if (matchedRule) {
        changes.push({
          userId: targetEmployee.userId,
          employeeName: targetEmployee.fullName,
          department: targetEmployee.department,
          dayOfMonth: targetDay,
          dateLabel,
          previousSymbol,
          newSymbol: matchedRule.code,
          rawSymbol: rawVal.trim(),
          rule: matchedRule,
          action: 'update',
        });
      } else {
        const occ: ClipboardUnknownOccurrence = {
          occurrenceId: `${targetEmployee.userId}:${targetDay}:${rOff}:${cOff}`,
          rowOffset: rOff,
          colOffset: cOff,
          userId: targetEmployee.userId,
          employeeName: targetEmployee.fullName,
          department: targetEmployee.department,
          dayOfMonth: targetDay,
          dateLabel,
          rawSymbol: rawVal.trim(),
          normalizedSymbol: normalized,
        };

        const group = unknownMap.get(normalized);
        if (group) {
          group.occurrences.push(occ);
          if (!group.rawExamples.includes(rawVal.trim())) {
            group.rawExamples.push(rawVal.trim());
          }
        } else {
          unknownMap.set(normalized, {
            normalizedSymbol: normalized,
            rawExamples: [rawVal.trim()],
            occurrences: [occ],
          });
        }

        // Put placeholder change (cannot be committed until resolved/skipped)
        changes.push({
          userId: targetEmployee.userId,
          employeeName: targetEmployee.fullName,
          department: targetEmployee.department,
          dayOfMonth: targetDay,
          dateLabel,
          previousSymbol,
          newSymbol: normalized,
          rawSymbol: rawVal.trim(),
          rule: null,
          action: 'skip',
        });
      }
    }
  }

  const unknownGroups = Array.from(unknownMap.values());
  return {
    totalParsedRows: effectiveMatrix.length,
    totalParsedCols,
    changes,
    unknownGroups,
    outOfBoundsCount,
    hasUnknowns: unknownGroups.length > 0,
  };
}

export interface UnknownResolutionChoice {
  mode: 'replace' | 'skip';
  replacementCode?: string;
}

export function applyPasteResolutionsAndBuildChanges(params: {
  validation: ClipboardPasteValidationResult;
  occurrenceResolutions: Record<string, UnknownResolutionChoice>; // keyed by `${userId}:${dayOfMonth}`
  activeRulesMap: Map<string, AttendanceSymbolRule>;
}): {
  resolvedChanges: ClipboardPasteCellChange[];
  unresolvedCount: number;
} {
  const { validation, occurrenceResolutions, activeRulesMap } = params;
  let unresolvedCount = 0;

  const unknownCoords = new Set<string>();
  for (const g of validation.unknownGroups) {
    for (const occ of g.occurrences) {
      unknownCoords.add(`${occ.userId}:${occ.dayOfMonth}`);
    }
  }

  const resolvedChanges = validation.changes.map((ch) => {
    const coord = `${ch.userId}:${ch.dayOfMonth}`;
    if (!unknownCoords.has(coord)) {
      return ch;
    }

    const choice = occurrenceResolutions[coord];
    if (!choice) {
      unresolvedCount += 1;
      return { ...ch, action: 'skip' as const };
    }

    if (choice.mode === 'skip') {
      return {
        ...ch,
        newSymbol: ch.previousSymbol,
        rule: null,
        action: 'skip' as const,
      };
    }

    const rule = choice.replacementCode
      ? resolveAttendanceSymbol(choice.replacementCode, activeRulesMap)
      : null;

    if (!rule) {
      unresolvedCount += 1;
      return { ...ch, action: 'skip' as const };
    }

    return {
      ...ch,
      newSymbol: rule.code,
      rawSymbol: formatAttendanceSymbolTwoLine(rule.code),
      rule,
      action: 'update' as const,
    };
  });

  return {
    resolvedChanges,
    unresolvedCount,
  };
}

function parseJoinDateServiceYears(
  joinDate: string | undefined,
  referenceYear: number
): number {
  if (!joinDate) return 0;
  const trimmed = String(joinDate).trim();
  if (!trimmed) return 0;

  // 1. YYYY
  if (/^\d{4}$/.test(trimmed)) {
    const y = parseInt(trimmed, 10);
    if (y >= 1900 && y <= 2100) {
      return Math.max(0, referenceYear - y);
    }
    return 0;
  }

  // 2. MM/YYYY or MM-YYYY
  const myMatch = trimmed.match(/^(\d{1,2})[-/](\d{4})$/);
  if (myMatch) {
    const m = parseInt(myMatch[1], 10);
    const y = parseInt(myMatch[2], 10);
    if (m >= 1 && m <= 12 && y >= 1900 && y <= 2100) {
      // At end of referenceYear (Dec), month <= 12 is already reached
      return Math.max(0, referenceYear - y);
    }
  }

  // 3. DD/MM/YYYY, DD-MM-YYYY, or YYYY-MM-DD
  let parsed: Date | null = null;
  const dmyMatch = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  const ymdMatch = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (dmyMatch) {
    const d = parseInt(dmyMatch[1], 10);
    const m = parseInt(dmyMatch[2], 10);
    const y = parseInt(dmyMatch[3], 10);
    if (y >= 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      parsed = new Date(y, m - 1, d);
    }
  } else if (ymdMatch) {
    const y = parseInt(ymdMatch[1], 10);
    const m = parseInt(ymdMatch[2], 10);
    const d = parseInt(ymdMatch[3], 10);
    if (y >= 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      parsed = new Date(y, m - 1, d);
    }
  } else {
    const fallback = new Date(trimmed);
    if (!Number.isNaN(fallback.getTime())) parsed = fallback;
  }

  if (!parsed || Number.isNaN(parsed.getTime())) return 0;
  const refDate = new Date(referenceYear, 11, 31);
  if (refDate.getTime() <= parsed.getTime()) return 0;
  let years = referenceYear - parsed.getFullYear();
  if (
    refDate.getMonth() < parsed.getMonth() ||
    (refDate.getMonth() === parsed.getMonth() && refDate.getDate() < parsed.getDate())
  ) {
    years -= 1;
  }
  return Math.max(0, years);
}

/**
 * Xác định số năm công tác (thâm niên) hiển thị & tính phép thâm niên:
 * Ưu tiên trực tiếp `staff.experienceYears` ("Số Năm Công Tác" của nhân viên),
 * và tự động tính dự phòng từ `joinDate` nếu `experienceYears` chưa được nhập.
 */
export function resolveStaffServiceYears(
  staff: { joinDate?: string; experienceYears?: number } | string | undefined,
  year: number
): number {
  if (!staff) return 0;
  if (typeof staff === 'string') {
    return parseJoinDateServiceYears(staff, year);
  }
  const exp = Number(staff.experienceYears);
  if (Number.isFinite(exp) && exp > 0) {
    return Math.max(0, Math.floor(exp));
  }
  return parseJoinDateServiceYears(staff.joinDate, year);
}

export function computeSeniorityBonusDays(
  joinDateOrStaff: string | { joinDate?: string; experienceYears?: number } | undefined,
  year: number,
  settings: AttendanceSettingsConfig
): number {
  if (!settings.leavePolicy.seniorityEnabled || !joinDateOrStaff) return 0;
  const years = resolveStaffServiceYears(joinDateOrStaff, year);
  if (years <= 0) return 0;
  const step = Math.max(1, settings.leavePolicy.seniorityYearsPerExtraDay || 5);
  return Math.floor(years / step);
}

export function resolveStaffAnnualLeaveQuota(params: {
  staff: Pick<StaffProfile, 'joinDate' | 'experienceYears' | 'occupationalLeaveDays'>;
  year: number;
  balanceRecord?: AnnualLeaveBalanceRecord | null;
  settings: AttendanceSettingsConfig;
}): {
  openingBalance: number;
  annualEntitlement: number;
  occupationalBonus: number;
  serviceYears: number;
  seniorityBonus: number;
  isSeniorityManual: boolean;
  approvedAdjustments: number;
  eligibleCarryOver: number;
  totalAvailable: number;
} {
  const { staff, year, balanceRecord, settings } = params;
  const openingBalance = roundHalfUp(Number(balanceRecord?.openingBalance) || 0);
  const annualEntitlement = roundHalfUp(
    balanceRecord?.annualEntitlement ??
      settings.leavePolicy.defaultAnnualEntitlement ??
      12
  );
  const occupationalBonus = roundHalfUp(
    Math.max(
      0,
      balanceRecord?.occupationalBonus !== undefined &&
        balanceRecord?.occupationalBonus !== null
        ? Number(balanceRecord.occupationalBonus) || 0
        : Number(staff.occupationalLeaveDays) || 0
    )
  );
  const serviceYears = resolveStaffServiceYears(staff, year);
  const autoSeniority = computeSeniorityBonusDays(staff, year, settings);

  let seniorityBonus = autoSeniority;
  let isSeniorityManual = false;
  if (balanceRecord?.seniorityMode === 'manual') {
    seniorityBonus = roundHalfUp(Math.max(0, Number(balanceRecord.seniorityBonus) || 0));
    isSeniorityManual = true;
  } else if (balanceRecord?.seniorityMode === 'auto') {
    seniorityBonus = autoSeniority;
  } else if (
    balanceRecord &&
    typeof balanceRecord.seniorityBonus === 'number' &&
    balanceRecord.seniorityBonus > 0
  ) {
    seniorityBonus = roundHalfUp(balanceRecord.seniorityBonus);
    isSeniorityManual = seniorityBonus !== autoSeniority;
  }

  const approvedAdjustments = roundHalfUp(Number(balanceRecord?.approvedAdjustments) || 0);
  const rawCarryOver = Number(balanceRecord?.eligibleCarryOver) || 0;
  const eligibleCarryOver = settings.leavePolicy.allowCarryOver
    ? roundHalfUp(
        Math.min(
          Math.max(0, rawCarryOver),
          Math.max(0, settings.leavePolicy.maxCarryOverDays || 0)
        )
      )
    : 0;

  const totalAvailable = roundHalfUp(
    openingBalance +
      annualEntitlement +
      occupationalBonus +
      seniorityBonus +
      approvedAdjustments +
      eligibleCarryOver
  );

  return {
    openingBalance,
    annualEntitlement,
    occupationalBonus,
    serviceYears,
    seniorityBonus,
    isSeniorityManual,
    approvedAdjustments,
    eligibleCarryOver,
    totalAvailable,
  };
}

/**
 * Tính toán chi tiết phép năm cho từng nhân viên:
 * - Tổng phép năm = Đầu kỳ + Phép gốc (12) + Cộng đặc điểm nghề nghiệp + Thâm niên (5 năm +1) + Điều chỉnh + Kết chuyển.
 * - Không trừ trùng giữa đơn nghỉ phép đã duyệt và ô chấm công cùng ngày.
 * - Phép chờ duyệt (Submitted) hiển thị riêng, không trừ vào số phép còn lại.
 * - Tách riêng ngày nghỉ cả ngày (full) và nửa ngày (half) theo từng tháng 1..12.
 */
export function calculateEmployeeAnnualLeaveSummary(params: {
  staff: StaffProfile;
  year: number;
  balanceRecord?: AnnualLeaveBalanceRecord | null;
  yearAttendanceCells: AttendanceRecordCell[];
  leaveRequests: AttendanceLeaveRequest[];
  allRulesMap: Map<string, AttendanceSymbolRule>;
  settings: AttendanceSettingsConfig;
}): EmployeeAnnualLeaveSummary {
  const {
    staff,
    year,
    balanceRecord,
    yearAttendanceCells,
    leaveRequests,
    allRulesMap,
    settings,
  } = params;

  const quota = resolveStaffAnnualLeaveQuota({
    staff,
    year,
    balanceRecord,
    settings,
  });
  const {
    openingBalance,
    annualEntitlement,
    occupationalBonus,
    serviceYears,
    seniorityBonus,
    isSeniorityManual,
    approvedAdjustments,
    eligibleCarryOver,
    totalAvailable,
  } = quota;

  // Map attendance leave days by ISO date YYYY-MM-DD
  const attendanceLeaveByDate = new Map<string, number>();
  for (const cell of yearAttendanceCells) {
    if (cell.userId !== staff.userId || cell.year !== year) continue;
    const key = normalizeAttendanceSymbolKey(cell.symbolCode || cell.rawSymbol);
    if (!key) continue;
    const liveRule = allRulesMap.get(key);
    const weights =
      settings.calculationRules.autoUseRuleSnapshotForPastRecords &&
      hasValidRuleSnapshotWeights(cell.ruleSnapshot, liveRule)
        ? cell.ruleSnapshot
        : liveRule;
    const annualW = Number(weights?.annualLeaveWeight) || 0;
    if (annualW > 0) {
      const iso = toIsoDateStr(year, cell.month, cell.dayOfMonth);
      attendanceLeaveByDate.set(iso, roundHalfUp(annualW));
    }
  }

  // Approved leave requests for this user & year (annual_leave category)
  const approvedLeaveByDate = new Map<string, number>();
  let pendingLeaveDays = 0;

  for (const req of leaveRequests) {
    if (req.userId !== staff.userId || req.year !== year) continue;
    if (req.leaveCategory !== 'annual_leave') continue;

    if (req.status === 'Submitted') {
      pendingLeaveDays += Number(req.totalDays) || 0;
      continue;
    }

    if (req.status === 'Approved') {
      for (const entry of req.dates) {
        if (!entry?.date) continue;
        const w = Number(entry.weight) || (entry.duration === 'full' ? 1 : 0.5);
        const prev = approvedLeaveByDate.get(entry.date) || 0;
        // Take max per date to prevent double counting duplicate requests on same day
        approvedLeaveByDate.set(entry.date, Math.min(1, Math.max(prev, w)));
      }
    }
  }

  // Merge dates with anti-double-deduction rule:
  // If same date exists in BOTH attendance and approved leave request, take max(attendance, approved), NEVER sum!
  let deduplicatedOverlapCount = 0;
  const allDates = new Set<string>([
    ...attendanceLeaveByDate.keys(),
    ...approvedLeaveByDate.keys(),
  ]);

  const monthlyBuckets: Record<
    number,
    {
      fullDays: number;
      halfDays: number;
      totalDays: number;
      hasAtt: boolean;
      hasReq: boolean;
    }
  > = {};

  for (let m = 1; m <= 12; m++) {
    monthlyBuckets[m] = {
      fullDays: 0,
      halfDays: 0,
      totalDays: 0,
      hasAtt: false,
      hasReq: false,
    };
  }

  for (const dateStr of allDates) {
    const parts = dateStr.split('-');
    const y = Number(parts[0]);
    const m = Number(parts[1]);
    if (y !== year || m < 1 || m > 12) continue;

    const attW = attendanceLeaveByDate.get(dateStr) || 0;
    const reqW = approvedLeaveByDate.get(dateStr) || 0;

    if (attW > 0 && reqW > 0) {
      deduplicatedOverlapCount += 1;
    }

    const effectiveW = Math.min(1, Math.max(attW, reqW));
    if (effectiveW <= 0) continue;

    const bucket = monthlyBuckets[m];
    if (attW > 0) bucket.hasAtt = true;
    if (reqW > 0) bucket.hasReq = true;
    bucket.totalDays = roundHalfUp(bucket.totalDays + effectiveW);
    if (effectiveW >= 1) {
      bucket.fullDays += 1;
    } else {
      bucket.halfDays += 1;
    }
  }

  const monthlyUsage: EmployeeAnnualLeaveSummary['monthlyUsage'] = {};
  let actualTaken = 0;
  let fullDaysTaken = 0;
  let halfDaysTaken = 0;

  for (let m = 1; m <= 12; m++) {
    const manual = balanceRecord?.manualMonthlyOverride?.[String(m)];
    if (manual && (manual.fullDays > 0 || manual.halfDays > 0)) {
      const t = roundHalfUp(manual.fullDays + manual.halfDays * 0.5);
      monthlyUsage[m] = {
        fullDays: manual.fullDays,
        halfDays: manual.halfDays,
        totalDays: t,
        source: 'manual_override',
      };
      actualTaken = roundHalfUp(actualTaken + t);
      fullDaysTaken += manual.fullDays;
      halfDaysTaken += manual.halfDays;
      continue;
    }

    const b = monthlyBuckets[m];
    const source: EmployeeAnnualLeaveSummary['monthlyUsage'][number]['source'] =
      b.hasAtt && b.hasReq
        ? 'mixed'
        : b.hasAtt
          ? 'attendance'
          : b.hasReq
            ? 'leave_request'
            : 'none';
    monthlyUsage[m] = {
      fullDays: b.fullDays,
      halfDays: b.halfDays,
      totalDays: b.totalDays,
      source,
    };
    actualTaken = roundHalfUp(actualTaken + b.totalDays);
    fullDaysTaken += b.fullDays;
    halfDaysTaken += b.halfDays;
  }

  return {
    userId: staff.userId,
    year,
    openingBalance,
    annualEntitlement,
    occupationalBonus,
    serviceYears,
    seniorityBonus,
    isSeniorityManual,
    approvedAdjustments,
    eligibleCarryOver,
    totalAvailable,
    monthlyUsage,
    actualTaken,
    fullDaysTaken,
    halfDaysTaken,
    pendingLeaveDays: roundHalfUp(pendingLeaveDays),
    remainingLeave: roundHalfUp(totalAvailable - actualTaken),
    deduplicatedOverlapCount,
  };
}

export function detectLeaveDateOverlaps(params: {
  userId: string;
  candidateDates: Array<{ date: string; duration: 'full' | 'half_morning' | 'half_afternoon' }>;
  existingRequests: AttendanceLeaveRequest[];
  excludeRequestId?: string;
}): {
  duplicateInCandidate: string[];
  overlappingDates: Array<{ date: string; requestId: string; status: string }>;
} {
  const seen = new Set<string>();
  const duplicateInCandidate: string[] = [];
  for (const d of params.candidateDates) {
    if (seen.has(d.date)) {
      duplicateInCandidate.push(d.date);
    } else {
      seen.add(d.date);
    }
  }

  const overlappingDates: Array<{ date: string; requestId: string; status: string }> = [];
  for (const req of params.existingRequests) {
    if (req.userId !== params.userId) continue;
    if (params.excludeRequestId && req.id === params.excludeRequestId) continue;
    if (req.status === 'Cancelled' || req.status === 'Rejected') continue;

    for (const cand of params.candidateDates) {
      const matched = req.dates.find((ed) => ed.date === cand.date);
      if (!matched) continue;
      const isConflict =
        matched.duration === 'full' ||
        cand.duration === 'full' ||
        matched.duration === cand.duration;
      if (isConflict) {
        overlappingDates.push({
          date: cand.date,
          requestId: req.id,
          status: req.status,
        });
      }
    }
  }

  return {
    duplicateInCandidate,
    overlappingDates,
  };
}

export function getSymbolBadgeStyle(colorToken: AttendanceSymbolRule['colorToken']): string {
  switch (colorToken) {
    case 'emerald':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-200 dark:border-emerald-800/70';
    case 'sky':
      return 'bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/40 dark:text-sky-200 dark:border-sky-800/70';
    case 'amber':
      return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-200 dark:border-amber-800/70';
    case 'rose':
      return 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/40 dark:text-rose-200 dark:border-rose-800/70';
    case 'indigo':
      return 'bg-indigo-50 text-indigo-800 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-200 dark:border-indigo-800/70';
    case 'teal':
      return 'bg-teal-50 text-teal-800 border-teal-200 dark:bg-teal-950/40 dark:text-teal-200 dark:border-teal-800/70';
    case 'purple':
      return 'bg-purple-50 text-purple-800 border-purple-200 dark:bg-purple-950/40 dark:text-purple-200 dark:border-purple-800/70';
    case 'slate':
    default:
      return 'bg-slate-100 text-slate-800 border-slate-300 dark:bg-slate-800/70 dark:text-slate-200 dark:border-slate-700';
  }
}
