import test from 'node:test';
import assert from 'node:assert/strict';
import writeXlsxFile from 'write-excel-file/node';
import { readSheet } from 'read-excel-file/node';
import {
  buildAnnualLeaveSummaryHospitalSheet,
  buildAttendanceReportHospitalSheet,
  buildMonthlyAttendanceHospitalSheet,
  parseMonthlyAttendanceExcelFile,
  splitHospitalNameLines,
} from '../src/utils/attendanceExcel';
import {
  buildSymbolLookupMap,
  calculateEmployeeAnnualLeaveSummary,
  calculateEmployeeMonthSummary,
  extractWeightsFromRule,
  resolveAttendanceSymbol,
} from '../src/utils/attendanceEngine';
import { DEFAULT_ATTENDANCE_SYMBOLS } from '../src/utils/attendanceSymbolsSeed';
import type { StaffProfile } from '../src/types/hospital';
import type {
  AttendanceEmployeeSummary,
  AttendancePeriodMeta,
  AttendanceRecordCell,
  AttendanceSettingsConfig,
  EmployeeAnnualLeaveSummary,
} from '../src/types/attendance';
import type { CellObject } from '../src/utils/excelWorkbook';

const SAMPLE_STAFF: StaffProfile[] = [
  {
    userId: 'U24',
    fullName: 'Nguyễn Đức Vạn',
    role: 'Doctor',
    title: 'Trưởng khoa',
    departmentSection: 'Khoa Cận Lâm Sàng',
    room: 'XQ',
    specialty: 'Chẩn đoán hình ảnh',
    experienceYears: 12,
    degrees: ['BS CKI'],
    certificates: [],
    phone: '0900000024',
    email: 'van.nd@cls.local',
    joinDate: '2014-01-01',
    totalShiftsThisMonth: 0,
    leaveBalanceDays: 12,
    currentStatus: 'Đang làm việc',
  },
  {
    userId: 'U28',
    fullName: 'Nguyễn Mạnh Hà',
    role: 'Staff',
    title: 'CNĐD',
    departmentSection: 'Khoa Cận Lâm Sàng',
    room: 'XQ',
    specialty: 'X-Quang',
    experienceYears: 6,
    degrees: ['CNĐD'],
    certificates: [],
    phone: '0900000028',
    email: 'ha.nm@cls.local',
    joinDate: '2020-01-01',
    totalShiftsThisMonth: 0,
    leaveBalanceDays: 12,
    currentStatus: 'Đang làm việc',
  },
];

const SAMPLE_PERIOD_META: AttendancePeriodMeta = {
  periodKey: '2026-11',
  year: 2026,
  month: 11,
  status: 'open',
  hospitalName: 'CÔNG TY TNHH BỆNH VIỆN ĐA KHOA SÔNG THƯƠNG BẮC GIANG',
  departmentTitle: 'KHOA: CẬN LÂM SÀNG',
  signers: {
    timekeeperName: 'Nguyễn Mạnh Hà',
    deptHeadName: 'Nguyễn Đức Vạn',
    hrName: '',
    directorName: 'Nguyễn Duy Kiên',
  },
  version: 1,
  updatedAtMs: Date.now(),
};

function buildNov2026Data() {
  const rulesMap = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS, { includeInactive: true });
  const row24Codes = [
    'X/2', 'X', 'X/2', 'X/2', 'X', 'O', 'X/2', 'X/2', 'X/2', 'X/2',
    'X/2', 'X/2', 'X', 'X', 'X', 'X', 'X', 'X', 'X', 'X',
    'X', 'X', 'X', 'LT', 'X', 'X', 'X', 'X', 'X', 'X',
  ];
  const row28Codes = [
    'O', 'X', 'X', 'X', 'X/2', 'CT', 'X', 'X/2', 'X', 'X',
    'X', 'X', 'X', 'X', 'X', 'X/2', 'X', 'X', 'X/2', 'X',
    'X', 'X', 'X', 'LT', 'X', 'X', 'X/2', 'X', 'X', 'X',
  ];

  const cellMap = new Map<string, AttendanceRecordCell>();
  const allCells: AttendanceRecordCell[] = [];

  const fill = (userId: string, codes: string[]) => {
    codes.forEach((code, idx) => {
      const rule = resolveAttendanceSymbol(code, rulesMap);
      assert.ok(rule, `Rule missing for ${code}`);
      const cell: AttendanceRecordCell = {
        id: `2026-11:${userId}:${idx + 1}`,
        year: 2026,
        month: 11,
        userId,
        dayOfMonth: idx + 1,
        symbolCode: rule.code,
        rawSymbol: code,
        source: 'manual',
        ruleSnapshot: extractWeightsFromRule(rule),
        version: 1,
        updatedAtMs: Date.now(),
      };
      cellMap.set(`${userId}:${idx + 1}`, cell);
      allCells.push(cell);
    });
  };

  fill('U24', row24Codes);
  fill('U28', row28Codes);

  const summaries = new Map<string, AttendanceEmployeeSummary>();
  for (const s of SAMPLE_STAFF) {
    summaries.set(
      s.userId,
      calculateEmployeeMonthSummary({
        userId: s.userId,
        year: 2026,
        month: 11,
        cells: allCells,
        allRulesMap: rulesMap,
      })
    );
  }

  return { rulesMap, cellMap, allCells, summaries };
}

test('splitHospitalNameLines splits standard hospital title cleanly across two rows', () => {
  const [l1, l2] = splitHospitalNameLines('CÔNG TY TNHH BỆNH VIỆN ĐA KHOA SÔNG THƯƠNG BẮC GIANG');
  assert.equal(l1, 'CÔNG TY TNHH BỆNH VIỆN');
  assert.equal(l2, 'ĐA KHOA SÔNG THƯƠNG BẮC GIANG');
});

test('buildMonthlyAttendanceHospitalSheet exports exact days in month (30 cols for Nov 2026) with zero color formatting', async () => {
  const { cellMap, summaries } = buildNov2026Data();
  const built = buildMonthlyAttendanceHospitalSheet({
    year: 2026,
    month: 11,
    periodMeta: SAMPLE_PERIOD_META,
    staffList: SAMPLE_STAFF,
    cellMap,
    summaries,
  });

  // Total width for Nov 2026 (30 days): 3 + 30 + 11 = 44 cols (no extra day 31)
  assert.equal(built.columns.length, 44);
  built.sheetData.forEach((row, rIdx) => {
    assert.equal(row.length, 44, `Row ${rIdx + 1} should have 44 columns`);
    row.forEach((cell, cIdx) => {
      if (cell && typeof cell === 'object') {
        assert.equal(
          (cell as CellObject).backgroundColor,
          undefined,
          `Row ${rIdx + 1} col ${cIdx + 1} should not have backgroundColor`
        );
        assert.equal(
          (cell as CellObject).textColor,
          undefined,
          `Row ${rIdx + 1} col ${cIdx + 1} should not have textColor`
        );
      }
    });
  });

  // Top header block
  assert.equal((built.sheetData[0][0] as CellObject).value, 'CÔNG TY TNHH BỆNH VIỆN');
  assert.equal((built.sheetData[1][0] as CellObject).value, 'ĐA KHOA SÔNG THƯƠNG BẮC GIANG');
  assert.equal((built.sheetData[2][5] as CellObject).value, 'BẢNG CHẤM CÔNG');
  assert.equal((built.sheetData[3][5] as CellObject).value, 'THÁNG 11 NĂM 2026');
  assert.equal((built.sheetData[4][0] as CellObject).value, 'KHOA: CẬN LÂM SÀNG');

  // Merged 2-row table headers
  const headerTop = built.sheetData[5];
  const headerBottom = built.sheetData[6];
  assert.equal((headerTop[0] as CellObject).value, 'STT');
  assert.equal((headerTop[0] as CellObject).rowSpan, 2);
  assert.equal((headerTop[1] as CellObject).value, 'Họ và tên');
  assert.equal((headerTop[2] as CellObject).value, 'Phòng');
  assert.equal((headerTop[3] as CellObject).value, 'Ngày trong tháng');
  assert.equal((headerTop[3] as CellObject).columnSpan, 30);
  assert.equal((headerTop[33] as CellObject).value, 'Cộng ngày công');
  assert.equal((headerTop[33] as CellObject).columnSpan, 11);

  assert.equal(headerBottom[0], null);
  assert.equal(headerBottom[1], null);
  assert.equal(headerBottom[2], null);
  assert.equal((headerBottom[3] as CellObject).value, 1);
  assert.equal((headerBottom[32] as CellObject).value, 30);

  // Summary headers start immediately at index 33 (no day 31 column)
  assert.equal((headerBottom[33] as CellObject).value, 'SC đi làm');
  assert.equal((headerBottom[34] as CellObject).value, 'Khám tuyến');
  assert.equal((headerBottom[38] as CellObject).value, 'nghỉ bù');
  assert.equal((headerBottom[39] as CellObject).value, 'Lễ tết');
  assert.equal((headerBottom[40] as CellObject).value, 'Nghỉ ốm');
  assert.equal((headerBottom[43] as CellObject).value, 'Học luôn');

  // Employee row checks
  const rowU24 = built.sheetData[7];
  assert.equal((rowU24[1] as CellObject).value, 'Nguyễn Đức Vạn');
  assert.equal((rowU24[2] as CellObject).value, 'XQ');
  assert.equal((rowU24[33] as CellObject).value, 23.5);
  assert.equal((rowU24[33] as CellObject).format, '0.0;-0.0;"-"');
  assert.equal((rowU24[33] as CellObject).fontWeight, 'bold');
  assert.equal((rowU24[39] as CellObject).value, 1);

  const rowU28 = built.sheetData[8];
  assert.equal((rowU28[33] as CellObject).value, 25.5);
  assert.equal((rowU28[39] as CellObject).value, 1);
  assert.equal((rowU28[42] as CellObject).value, 1);

  // Signature footer
  assert.equal((built.sheetData[9][29] as CellObject).value, 'Bắc Giang, ngày 30 tháng 11 năm 2026');
  assert.equal((built.sheetData[10][0] as CellObject).value, 'Người chấm công');
  assert.equal((built.sheetData[10][8] as CellObject).value, 'Trưởng khoa/phòng');
  assert.equal((built.sheetData[10][20] as CellObject).value, 'Bộ phận nhân sự');
  assert.equal((built.sheetData[10][31] as CellObject).value, 'Giám đốc');
  assert.equal((built.sheetData[14][0] as CellObject).value, 'Nguyễn Mạnh Hà');
  assert.equal((built.sheetData[14][8] as CellObject).value, 'Nguyễn Đức Vạn');
  assert.equal((built.sheetData[14][31] as CellObject).value, 'Nguyễn Duy Kiên');

  // Generate actual .xlsx buffer via write-excel-file/node and read it back via read-excel-file/node
  const xlsxBuffer = await writeXlsxFile(
    built.sheetData,
    {
      sheet: built.sheetName,
      columns: built.columns,
      orientation: 'landscape',
      stickyRowsCount: 7,
      stickyColumnsCount: 3,
    },
    {
      fontFamily: 'Times New Roman',
      fontSize: 10,
    }
  ).toBuffer();

  assert.ok(xlsxBuffer.length > 1000, 'Expected valid non-empty XLSX buffer');

  const readBackRows = await readSheet(xlsxBuffer);
  assert.equal(readBackRows[2][5], 'BẢNG CHẤM CÔNG');
  assert.equal(readBackRows[5][1], 'Họ và tên');
  assert.equal(readBackRows[6][3], 1);
  assert.equal(readBackRows[6][32], 30);
  assert.equal(readBackRows[6][33], 'SC đi làm');
  assert.equal(readBackRows[7][1], 'Nguyễn Đức Vạn');
  assert.equal(readBackRows[7][33], 23.5);

  // Confirm round-trip import compatibility via parseMonthlyAttendanceExcelFile
  const mockFile = new File([new Uint8Array(xlsxBuffer)], built.fileName, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const importPreview = await parseMonthlyAttendanceExcelFile({
    file: mockFile,
    year: 2026,
    month: 11,
    staffList: SAMPLE_STAFF,
    activeRulesMap: buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS),
    existingCellMap: new Map(),
  });
  assert.equal(importPreview.totalRowsScanned, 2);
  assert.equal(importPreview.unmatchedEmployees.length, 0);
  assert.equal(importPreview.unknownGroups.length, 0);
  assert.equal(importPreview.validChanges.length, 60); // 2 staff * 30 days
});

test('February 2026 exports 28 days (42 cols) and December 2026 exports 31 days (45 cols)', async () => {
  const feb = buildMonthlyAttendanceHospitalSheet({
    year: 2026,
    month: 2,
    periodMeta: { ...SAMPLE_PERIOD_META, periodKey: '2026-02', month: 2 },
    staffList: SAMPLE_STAFF,
    cellMap: new Map(),
    summaries: new Map(),
  });
  assert.equal(feb.columns.length, 42); // 3 + 28 + 11
  assert.equal((feb.sheetData[5][3] as CellObject).columnSpan, 28);
  assert.equal((feb.sheetData[6][30] as CellObject).value, 28);
  assert.equal((feb.sheetData[6][31] as CellObject).value, 'SC đi làm');
  assert.equal((feb.sheetData[9][27] as CellObject).value, 'Bắc Giang, ngày 28 tháng 2 năm 2026');

  const dec = buildMonthlyAttendanceHospitalSheet({
    year: 2026,
    month: 12,
    periodMeta: { ...SAMPLE_PERIOD_META, periodKey: '2026-12', month: 12 },
    staffList: SAMPLE_STAFF,
    cellMap: new Map(),
    summaries: new Map(),
  });
  assert.equal(dec.columns.length, 45); // 3 + 31 + 11
  assert.equal((dec.sheetData[5][3] as CellObject).columnSpan, 31);
  assert.equal((dec.sheetData[6][33] as CellObject).value, 31);
  assert.equal((dec.sheetData[6][34] as CellObject).value, 'SC đi làm');
  assert.equal((dec.sheetData[9][30] as CellObject).value, 'Bắc Giang, ngày 31 tháng 12 năm 2026');
});

test('Annual leave summary and general report sheets build clean XLSX workbooks with zero merge overlaps', async () => {
  const rulesMap = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS, { includeInactive: true });
  const settings: AttendanceSettingsConfig = {
    hospitalName: 'CÔNG TY TNHH BỆNH VIỆN ĐA KHOA SÔNG THƯƠNG BẮC GIANG',
    departmentTitle: 'KHOA: CẬN LÂM SÀNG',
    defaultSigners: {
      timekeeperName: 'Nguyễn Mạnh Hà',
      deptHeadName: 'Nguyễn Đức Vạn',
      hrName: '',
      directorName: 'Nguyễn Duy Kiên',
    },
    publicHolidays: [],
    leavePolicy: {
      defaultAnnualEntitlement: 12,
      seniorityEnabled: false,
      seniorityYearsPerExtraDay: 5,
      allowCarryOver: true,
      maxCarryOverDays: 5,
      carryOverExpirationMonthDay: '03-31',
      policyEffectiveDate: '2026-01-01',
      allowHalfDayLeave: true,
      excludeWeekendsFromLeave: true,
      excludeHolidaysFromLeave: true,
      syncApprovedLeaveToAttendance: true,
      requireApprovalBeforeDeduct: true,
    },
    calculationRules: {
      autoUseRuleSnapshotForPastRecords: true,
      treatWeekendAsHighlightOnly: true,
      autoSaveEnabled: true,
      autoSaveDebounceMs: 800,
    },
    userPermissionOverrides: {},
    version: 1,
    updatedAtMs: Date.now(),
  };

  const leaveMap = new Map<string, EmployeeAnnualLeaveSummary>();
  for (const s of SAMPLE_STAFF) {
    leaveMap.set(
      s.userId,
      calculateEmployeeAnnualLeaveSummary({
        staff: s,
        year: 2026,
        yearAttendanceCells: [],
        leaveRequests: [],
        allRulesMap: rulesMap,
        settings,
      })
    );
  }

  const leaveSheet = buildAnnualLeaveSummaryHospitalSheet({
    year: 2026,
    staffList: SAMPLE_STAFF,
    summaries: leaveMap,
    hospitalName: settings.hospitalName,
    departmentTitle: settings.departmentTitle,
    signers: settings.defaultSigners,
  });

  const leaveBuffer = await writeXlsxFile(leaveSheet.sheetData, {
    sheet: leaveSheet.sheetName,
    columns: leaveSheet.columns,
    orientation: 'landscape',
    stickyRowsCount: 4,
    stickyColumnsCount: 3,
  }).toBuffer();
  const leaveRead = await readSheet(leaveBuffer);
  assert.equal(leaveRead[0][4], 'BẢNG TỔNG HỢP THEO DÕI PHÉP NĂM');
  assert.equal(leaveRead[3][1], 'Họ và tên');
  assert.equal(leaveRead[4][1], 'Nguyễn Đức Vạn');

  const reportSheet = buildAttendanceReportHospitalSheet({
    title: 'Báo cáo Tổng hợp Công Tháng 11/2026',
    subtitle: 'Đơn vị: KHOA: CẬN LÂM SÀNG · 2 nhân sự',
    fileName: 'BaoCao_monthly_summary_2026_T11.xlsx',
    headers: ['STT', 'Họ và tên', 'Phòng', 'SC đi làm', 'Lễ tết'],
    rows: [
      [1, 'Nguyễn Đức Vạn', 'XQ', 23.5, 1],
      [2, 'Nguyễn Mạnh Hà', 'XQ', 25.5, 1],
    ],
    hospitalName: settings.hospitalName,
    departmentTitle: settings.departmentTitle,
    signers: settings.defaultSigners,
  });

  const reportBuffer = await writeXlsxFile(reportSheet.sheetData, {
    sheet: reportSheet.sheetName,
    columns: reportSheet.columns,
    orientation: 'landscape',
    stickyRowsCount: 4,
  }).toBuffer();
  const reportRead = await readSheet(reportBuffer);
  assert.equal(reportRead[0][2], 'BÁO CÁO TỔNG HỢP CÔNG THÁNG 11/2026');
  assert.equal(reportRead[4][1], 'Nguyễn Đức Vạn');
  assert.equal(reportRead[4][3], 23.5);
});

test('Combined symbols like X/2 + 1/2P export as stacked two-line Excel cells and re-import cleanly', async () => {
  const rulesMap = buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS, { includeInactive: true });
  const rule = resolveAttendanceSymbol('X/2 + 1/2P', rulesMap);
  assert.ok(rule);

  const cell: AttendanceRecordCell = {
    id: '2026-11:U24:5',
    year: 2026,
    month: 11,
    userId: 'U24',
    dayOfMonth: 5,
    symbolCode: rule.code,
    source: 'manual',
    ruleSnapshot: extractWeightsFromRule(rule),
    version: 1,
    updatedAtMs: Date.now(),
  };

  const cellMap = new Map<string, AttendanceRecordCell>([['U24:5', cell]]);
  const summaries = new Map<string, AttendanceEmployeeSummary>([
    [
      'U24',
      calculateEmployeeMonthSummary({
        userId: 'U24',
        year: 2026,
        month: 11,
        cells: [cell],
        allRulesMap: rulesMap,
      }),
    ],
  ]);

  const built = buildMonthlyAttendanceHospitalSheet({
    year: 2026,
    month: 11,
    periodMeta: SAMPLE_PERIOD_META,
    staffList: [SAMPLE_STAFF[0]],
    cellMap,
    summaries,
  });

  // Day 5 is col index 3 + 4 = 7
  const exportedCell = built.sheetData[7][7] as CellObject;
  assert.equal(exportedCell.value, 'X/2\n1/2P');
  assert.equal(exportedCell.wrap, true);
  assert.equal((built.sheetData[7][0] as CellObject).height, 26);

  const xlsxBuffer = await writeXlsxFile(built.sheetData, {
    sheet: built.sheetName,
    columns: built.columns,
    orientation: 'landscape',
  }).toBuffer();

  const mockFile = new File([new Uint8Array(xlsxBuffer)], built.fileName, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const importPreview = await parseMonthlyAttendanceExcelFile({
    file: mockFile,
    year: 2026,
    month: 11,
    staffList: [SAMPLE_STAFF[0]],
    activeRulesMap: buildSymbolLookupMap(DEFAULT_ATTENDANCE_SYMBOLS),
    existingCellMap: new Map(),
  });
  assert.equal(importPreview.unknownGroups.length, 0);
  assert.equal(importPreview.validChanges.length, 1);
  assert.equal(importPreview.validChanges[0].newSymbol, 'X/2 + 1/2P');
});

