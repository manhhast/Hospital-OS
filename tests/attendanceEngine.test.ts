import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPasteResolutionsAndBuildChanges,
  buildSymbolLookupMap,
  calculateEmployeeMonthSummary,
  extractWeightsFromRule,
  formatAttendanceRoomAbbreviation,
  formatAttendanceSymbolTwoLine,
  formatHolidayDateRangeLabel,
  getDaysInMonth,
  getHolidayDayCount,
  isHolidayMatchingYear,
  matchPublicHoliday,
  normalizeAttendanceSymbolKey,
  parseExcelClipboardMatrix,
  resolveAttendanceSymbol,
  validateClipboardPaste,
} from '../src/utils/attendanceEngine';
import { DEFAULT_ATTENDANCE_SYMBOLS } from '../src/utils/attendanceSymbolsSeed';
import type { AttendancePublicHoliday, AttendanceRecordCell } from '../src/types/attendance';

function buildCellsForRow(userId: string, year: number, month: number, dayCodes: string[]): AttendanceRecordCell[] {
  const rulesMap = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS);
  return dayCodes.map((code, idx) => {
    const rule = resolveAttendanceSymbol(code, rulesMap);
    assert.ok(rule, `Expected seed rule for "${code}"`);
    return {
      id: `${year}-${month}:${userId}:${idx + 1}`,
      year,
      month,
      userId,
      dayOfMonth: idx + 1,
      symbolCode: rule.code,
      rawSymbol: code,
      source: 'manual',
      ruleSnapshot: extractWeightsFromRule(rule),
      version: 1,
      updatedAtMs: Date.now(),
    };
  });
}

test('Seed contains 40 symbols and distinguishes Vietnamese diacritics (O vs Ô vs CÔ vs ĐH)', () => {
  assert.equal(DEFAULT_ATTENDANCE_SYMBOLS.length, 40);
  const map = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS);

  const ruleO = resolveAttendanceSymbol('o', map);
  const ruleOhat = resolveAttendanceSymbol('ô', map);
  const ruleCo = resolveAttendanceSymbol('cô', map);
  const ruleDh = resolveAttendanceSymbol('đh', map);

  assert.equal(ruleO?.code, 'O');
  assert.equal(ruleO?.unpaidLeaveWeight, 1);
  assert.equal(ruleOhat?.code, 'Ô');
  assert.equal(ruleOhat?.sickLeaveWeight, 1);
  assert.equal(ruleCo?.code, 'CÔ');
  assert.equal(ruleCo?.childSickWeight, 1);
  assert.equal(ruleDh?.code, 'ĐH');
  assert.equal(ruleDh?.funeralWeddingWeight, 1);

  assert.equal(normalizeAttendanceSymbolKey(' X/2\n+ 1/2P '), 'X/2 + 1/2P');
  assert.equal(resolveAttendanceSymbol('X/2\n+ 1/2P', map)?.code, 'X/2 + 1/2P');
  assert.equal(formatAttendanceSymbolTwoLine('X/2 + 1/2P'), 'X/2\n1/2P');
  assert.equal(formatAttendanceSymbolTwoLine('X/2\n+ 1/2P'), 'X/2\n1/2P');
  assert.equal(formatAttendanceSymbolTwoLine('X/2 1/2P'), 'X/2\n1/2P');
  assert.equal(formatAttendanceSymbolTwoLine('1/2T + 1/2TH'), '1/2T\n1/2TH');
  assert.equal(formatAttendanceSymbolTwoLine('1/2P'), '1/2P');

  const resolvedTwoLine = resolveAttendanceSymbol('X/2\n1/2P', map);
  assert.equal(resolvedTwoLine?.code, 'X/2 + 1/2P');
  assert.equal(resolvedTwoLine?.workDaysWeight, 0.5);
  assert.equal(resolvedTwoLine?.annualLeaveWeight, 0.5);
});

test('Room abbreviation formats standard department rooms cleanly', () => {
  assert.equal(formatAttendanceRoomAbbreviation('Nội soi'), 'NS');
  assert.equal(formatAttendanceRoomAbbreviation('Phòng Nội Soi Tiêu Hóa - Tầng 2'), 'NS');
  assert.equal(formatAttendanceRoomAbbreviation('Điện tim'), 'ĐT');
  assert.equal(formatAttendanceRoomAbbreviation('Siêu âm'), 'SA');
  assert.equal(formatAttendanceRoomAbbreviation('Xét nghiệm'), 'XN');
  assert.equal(formatAttendanceRoomAbbreviation('X Quang'), 'XQ');
  assert.equal(formatAttendanceRoomAbbreviation('X-Quang'), 'XQ');
  assert.equal(formatAttendanceRoomAbbreviation('XQ'), 'XQ');
  assert.equal(formatAttendanceRoomAbbreviation('Phòng MSCT 128 Dải - Tầng 1'), 'CT');
  assert.equal(formatAttendanceRoomAbbreviation('Phòng Máy MRI 3.0T'), 'MRI');
  assert.equal(formatAttendanceRoomAbbreviation(''), '');
});

test('Month summary matches spreadsheet rows 24-30 exact totals (11/2026)', () => {
  const rulesMap = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS, { includeInactive: true });

  // Row 24: Nguyễn Đức Vạn -> 23.5 SC đi làm, 1.0 Lễ tết
  const row24Codes = [
    'X/2', 'X', 'X/2', 'X/2', 'X', 'O', 'X/2', 'X/2', 'X/2', 'X/2',
    'X/2', 'X/2', 'X', 'X', 'X', 'X', 'X', 'X', 'X', 'X',
    'X', 'X', 'X', 'LT', 'X', 'X', 'X', 'X', 'X', 'X',
  ];
  const s24 = calculateEmployeeMonthSummary({
    userId: 'U24',
    year: 2026,
    month: 11,
    cells: buildCellsForRow('U24', 2026, 11, row24Codes),
    allRulesMap: rulesMap,
  });
  assert.equal(s24.workDays, 23.5);
  assert.equal(s24.holidayDays, 1.0);

  // Row 25: Nguyễn Văn Cường -> 5.0 SC đi làm, 0 Lễ tết
  const row25Codes = [
    'O', 'O', 'O', 'O', 'O', 'O', 'O', 'O', 'O', 'O',
    'O', 'O', 'O', 'X', 'X', 'O', 'O', 'O', 'O', 'O',
    'X', 'O', 'O', 'O', 'O', 'O', 'O', 'X', 'X', 'O',
  ];
  const s25 = calculateEmployeeMonthSummary({
    userId: 'U25',
    year: 2026,
    month: 11,
    cells: buildCellsForRow('U25', 2026, 11, row25Codes),
    allRulesMap: rulesMap,
  });
  assert.equal(s25.workDays, 5.0);
  assert.equal(s25.holidayDays, 0);

  // Row 28: Nguyễn Mạnh Hà (contains CT) -> 25.5 SC đi làm, 1.0 Lễ tết, 1.0 Công tác
  const row28Codes = [
    'O', 'X', 'X', 'X', 'X/2', 'CT', 'X', 'X/2', 'X', 'X',
    'X', 'X', 'X', 'X', 'X', 'X/2', 'X', 'X', 'X/2', 'X',
    'X', 'X', 'X', 'LT', 'X', 'X', 'X/2', 'X', 'X', 'X',
  ];
  const s28 = calculateEmployeeMonthSummary({
    userId: 'U28',
    year: 2026,
    month: 11,
    cells: buildCellsForRow('U28', 2026, 11, row28Codes),
    allRulesMap: rulesMap,
  });
  assert.equal(s28.workDays, 25.5);
  assert.equal(s28.holidayDays, 1.0);
  assert.equal(s28.businessTripDays, 1.0);

  // Row 30: Dương Ngọc Nền -> 4.5 SC đi làm, 1.0 Lễ tết
  const row30Codes = [
    'O', 'O', 'O', 'O', 'O', 'O', 'O', 'O', 'O', 'O',
    'O', 'O', 'O', 'O', 'O', 'O', 'O', 'O', 'O', 'O',
    'O', 'O', 'X', 'LT', 'X', 'X', 'X/2', 'O', 'O', 'X',
  ];
  const s30 = calculateEmployeeMonthSummary({
    userId: 'U30',
    year: 2026,
    month: 11,
    cells: buildCellsForRow('U30', 2026, 11, row30Codes),
    allRulesMap: rulesMap,
  });
  assert.equal(s30.workDays, 4.5);
  assert.equal(s30.holidayDays, 1.0);
});

test('getDaysInMonth handles 28, 29 (leap), 30, and 31 days accurately', () => {
  assert.equal(getDaysInMonth(2026, 2), 28);
  assert.equal(getDaysInMonth(2024, 2), 29);
  assert.equal(getDaysInMonth(2026, 11), 30);
  assert.equal(getDaysInMonth(2026, 12), 31);
});

test('parseExcelClipboardMatrix handles multiline quoted cells and preserves empty columns', () => {
  const tsv = 'X\t"X/2\n+ 1/2P"\t\tP\nO\t\tX\tCT\n';
  const matrix = parseExcelClipboardMatrix(tsv);
  assert.equal(matrix.length, 2);
  assert.deepEqual(matrix[0], ['X', 'X/2\n+ 1/2P', '', 'P']);
  assert.deepEqual(matrix[1], ['O', '', 'X', 'CT']);
});

test('validateClipboardPaste detects unknown symbols and resolves apply-all / individual / skip', () => {
  const activeRulesMap = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS);
  const rows = [
    { userId: 'U1', fullName: 'Nguyễn Văn A', department: 'XN' },
    { userId: 'U2', fullName: 'Trần Thị B', department: 'SA' },
  ];
  const existingMap = new Map<string, AttendanceRecordCell>();
  existingMap.set('U1:2', {
    id: '2026-11:U1:2',
    year: 2026,
    month: 11,
    userId: 'U1',
    dayOfMonth: 2,
    symbolCode: 'X',
    source: 'manual',
    version: 1,
    updatedAtMs: 1,
  });

  const validation = validateClipboardPaste({
    matrix: [
      ['X', 'INVALID1', 'P'],
      ['INVALID2', 'INVALID1', ''],
    ],
    rows,
    startRowIndex: 0,
    startDay: 1,
    daysInMonth: 30,
    year: 2026,
    month: 11,
    existingCellMap: existingMap,
    activeRulesMap,
  });

  assert.equal(validation.hasUnknowns, true);
  assert.equal(validation.unknownGroups.length, 2);

  const gInvalid1 = validation.unknownGroups.find((g) => g.normalizedSymbol === 'INVALID1');
  assert.equal(gInvalid1?.occurrences.length, 2);

  const resolved = applyPasteResolutionsAndBuildChanges({
    validation,
    occurrenceResolutions: {
      'U1:2': { mode: 'replace', replacementCode: 'CT' },
      'U2:2': { mode: 'skip' },
      'U2:1': { mode: 'replace', replacementCode: 'X/2' },
    },
    activeRulesMap,
  });

  assert.equal(resolved.unresolvedCount, 0);
  const u1d2 = resolved.resolvedChanges.find((c) => c.userId === 'U1' && c.dayOfMonth === 2);
  const u2d2 = resolved.resolvedChanges.find((c) => c.userId === 'U2' && c.dayOfMonth === 2);
  const u2d1 = resolved.resolvedChanges.find((c) => c.userId === 'U2' && c.dayOfMonth === 1);
  assert.equal(u1d2?.action, 'update');
  assert.equal(u1d2?.newSymbol, 'CT');
  assert.equal(u2d2?.action, 'skip');
  assert.equal(u2d1?.newSymbol, 'X/2');
});

test('Non-retroactive ruleSnapshot keeps past months intact when live weights change', () => {
  const modifiedRules = DEFAULT_ATTENDANCE_SYMBOLS.map((r) =>
    r.code === 'X' ? { ...r, workDaysWeight: 2 } : r
  );
  const modifiedMap = buildSymbolLookupMap(modifiedRules);

  const cells = buildCellsForRow('U1', 2026, 10, ['X', 'X']); // saved snapshot with workDaysWeight = 1
  const protectedSum = calculateEmployeeMonthSummary({
    userId: 'U1',
    year: 2026,
    month: 10,
    cells,
    allRulesMap: modifiedMap,
    useRuleSnapshot: true,
  });
  assert.equal(protectedSum.workDays, 2);

  const recalcSum = calculateEmployeeMonthSummary({
    userId: 'U1',
    year: 2026,
    month: 10,
    cells,
    allRulesMap: modifiedMap,
    useRuleSnapshot: false,
  });
  assert.equal(recalcSum.workDays, 4);
});

test('matchPublicHoliday supports recurring dates, single-day closures, and multi-day ranges', () => {
  const holidays: AttendancePublicHoliday[] = [
    { id: 'H1', date: '01-01', name: 'Tết Dương lịch', reasonType: 'public_holiday', isRecurring: true },
    {
      id: 'H2',
      date: '2026-12-28',
      endDate: '2026-12-29',
      name: 'Mất điện khu A',
      reasonType: 'power_outage',
      symbolCode: '0',
      isRecurring: false,
    },
  ];
  assert.equal(matchPublicHoliday(2027, 1, 1, holidays)?.name, 'Tết Dương lịch');
  assert.equal(matchPublicHoliday(2026, 12, 27, holidays), null);
  assert.equal(matchPublicHoliday(2026, 12, 28, holidays)?.name, 'Mất điện khu A');
  assert.equal(matchPublicHoliday(2026, 12, 29, holidays)?.name, 'Mất điện khu A');
  assert.equal(matchPublicHoliday(2026, 12, 30, holidays), null);
  assert.equal(getHolidayDayCount(holidays[1]), 2);
  assert.equal(formatHolidayDateRangeLabel(holidays[1]), '28/12/2026 → 29/12/2026');
  assert.equal(formatHolidayDateRangeLabel(holidays[0]), '01/01 (hàng năm)');
  assert.equal(isHolidayMatchingYear(holidays[1], 2026), true);
  assert.equal(isHolidayMatchingYear(holidays[1], 2027), false);
  assert.equal(isHolidayMatchingYear(holidays[0], 2027), true);
});
