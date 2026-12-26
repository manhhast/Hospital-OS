import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyOverridesToParsedSheet,
  buildFillRemainingWeekXPayloads,
  buildGoogleSyncPayloads,
  buildWeeklyRosterGvizUrl,
  buildWeeklyRosterSheetNameCandidates,
  computeDailyRosterHeadcounts,
  computeEmployeeRosterTotals,
  filterEmployeesForSyncDepartment,
  filterWeeklyRosterEmployees,
  formatWeeklyRosterSheetName,
  getDefaultWeekNumberForMonth,
  getRosterBadgeDisplay,
  matchActualSheetTabName,
  parseGvizResponseText,
  RECOMMENDED_GOOGLE_APPS_SCRIPT_CODE,
  resolveDefaultClsDepartmentValue,
  resolveWeeklyRosterInputCode,
  splitMonthIntoWeeks,
} from '../src/utils/weeklyRosterEngine';
import { validateAppsScriptUrl } from '../server/weeklyRosterStore';

describe('weeklyRosterEngine', () => {
  it('formats sheet names and gviz URLs correctly', () => {
    assert.equal(formatWeeklyRosterSheetName(2026, 12), 'Tháng 12.2026');
    assert.equal(formatWeeklyRosterSheetName(2026, 3), 'Tháng 03.2026');
    const url = buildWeeklyRosterGvizUrl('Tháng 12.2026');
    assert.ok(url.includes('/gviz/tq?tqx=out:json&sheet='));
    assert.ok(url.includes(encodeURIComponent('Tháng 12.2026')));
  });

  it('splits December 2026 into Monday-Sunday weeks matching hospital calendar', () => {
    const weeks = splitMonthIntoWeeks(2026, 12);
    assert.equal(weeks.length, 5);
    assert.equal(weeks[0].label, 'Tuần 1');
    assert.equal(weeks[0].rangeLabel, '01/12 - 06/12/2026');
    assert.equal(weeks[1].label, 'Tuần 2');
    assert.equal(weeks[1].rangeLabel, '07/12 - 13/12/2026');
    assert.equal(weeks[4].label, 'Tuần 5');
    assert.equal(weeks[4].rangeLabel, '28/12 - 31/12/2026');

    assert.equal(getDefaultWeekNumberForMonth(2026, 12, new Date(2026, 11, 10)), 2);
    assert.equal(getDefaultWeekNumberForMonth(2026, 12, new Date(2026, 10, 1)), 1);
  });

  it('parses gviz JSONP with merged department cells, comma decimals, and footer rows', () => {
    const headerRow = [
      { v: 'STT' },
      { v: 'Khoa/ phòng' },
      { v: 'Họ và Tên' },
      { v: 'Giới tính' },
      { v: 'Chuyên ngành' },
      ...Array.from({ length: 31 }, () => null),
      { v: 'Tổng ngày công' },
      { v: 'Cộng phép' },
      { v: 'Ghi chú' },
    ];
    const dayRow = [
      null,
      null,
      null,
      null,
      null,
      ...Array.from({ length: 31 }, (_, i) => ({ v: String(i + 1).padStart(2, '0') })),
    ];
    const weekdayRow = [
      null,
      null,
      null,
      null,
      null,
      { v: 'Thứ 3' },
      { v: 'Thứ 4' },
      { v: 'Thứ 5' },
    ];
    const empRow1 = [
      { v: 1 },
      { v: 'Nội -\nNhi' },
      { v: 'Nguyễn Thị An' },
      { v: 'Nữ' },
      { v: 'CĐĐD' },
      { v: 'X' },
      { v: 'S' },
      { v: 'P' },
      { v: '0' },
      { v: 'S/P' },
      ...Array.from({ length: 26 }, () => null),
      { v: '2,0', f: '2,0' },
      { v: '1,5', f: '1,5' },
      { v: 'Đi học sáng T3' },
    ];
    const empRow2 = [
      { v: 2 },
      null, // vertically merged cell
      { v: 'Trần Văn Bình' },
      { v: 'Nam' },
      { v: 'ĐD' },
      { v: 'X' },
      { v: 'X' },
      { v: 'KL' },
      ...Array.from({ length: 28 }, () => null),
      { v: '2' },
      { v: '0' },
      { v: '' },
    ];
    const footerRow = [
      null,
      null,
      { v: 'Tổng số: 2 người' },
      null,
      null,
    ];

    const gvizJson = JSON.stringify({
      status: 'ok',
      table: {
        rows: [
          { c: [{ v: 'BỆNH VIỆN SÔNG THƯƠNG BẮC GIANG' }] },
          { c: headerRow },
          { c: dayRow },
          { c: weekdayRow },
          { c: empRow1 },
          { c: empRow2 },
          { c: footerRow },
        ],
      },
    });
    const rawText = `/*O_o*/\ngoogle.visualization.Query.setResponse(${gvizJson});`;

    const parsed = parseGvizResponseText({
      rawText,
      sheetName: 'Tháng 12.2026',
      year: 2026,
      month: 12,
    });

    assert.equal(parsed.employees.length, 2);
    assert.equal(parsed.employees[0].department, 'Nội - Nhi');
    assert.equal(parsed.employees[1].department, 'Nội - Nhi');
    assert.equal(parsed.employees[0].totalWorkDays, 2);
    assert.equal(parsed.employees[0].totalLeaveDays, 1.5);
    assert.equal(parsed.employees[0].sheetWorkDays, 2);
    assert.equal(parsed.employees[0].sheetLeaveDays, 1.5);
    assert.equal(getRosterBadgeDisplay(parsed.employees[1].days['03']).code, 'KL');
  });

  it('merges overrides, filters employees, and computes headcounts', () => {
    const totals = computeEmployeeRosterTotals({
      '01': 'X',
      '02': 'S',
      '03': 'C/P',
      '04': 'P',
      '05': 'Ô',
    });
    assert.equal(totals.totalWorkDays, 2);
    assert.equal(totals.totalLeaveDays, 1.5);

    const baseSheet = {
      sheetName: 'Tháng 12.2026',
      hospitalHeader: 'BV',
      departmentHeader: 'PDD',
      summaryText: '',
      dayColumns: splitMonthIntoWeeks(2026, 12)[1].inMonthDays,
      employees: [
        {
          rowNumber: 11,
          stt: 1,
          department: 'Nội - Nhi',
          fullName: 'Nguyễn Thị An',
          gender: 'Nữ',
          specialty: 'CĐĐD',
          days: { '07': 'X', '08': '0' },
          totalWorkDays: 1,
          totalLeaveDays: 0,
          note: '',
        },
        {
          rowNumber: 12,
          stt: 2,
          department: 'Ngoại',
          fullName: 'Lê Văn Cường',
          gender: 'Nam',
          specialty: 'KTV',
          days: { '07': 'P', '08': 'S' },
          totalWorkDays: 0.5,
          totalLeaveDays: 1,
          note: '',
        },
      ],
      departments: ['Nội - Nhi', 'Ngoại'],
      specialties: ['CĐĐD', 'KTV'],
      fetchedAtMs: 0,
    };

    const updated = applyOverridesToParsedSheet(baseSheet, [
      {
        sheetName: 'Tháng 12.2026',
        employeeName: 'Nguyễn Thị An',
        days: { '07': 'X', '08': 'X', '09': 'H' },
        note: 'Đi học T4',
        updatedAtMs: 123,
        syncedToGoogleSheet: false,
      },
    ]);
    assert.equal(updated.employees[0].days['08'], 'X');
    assert.equal(updated.employees[0].days['09'], 'H');
    assert.equal(updated.employees[0].note, 'Đi học T4');
    assert.equal(updated.employees[0].hasLocalPending, true);
    assert.deepEqual(updated.employees[0].modifiedDays, ['08', '09']);
    assert.equal(updated.employees[0].modifiedNote, true);
    assert.equal(updated.employees[1].modifiedDays, undefined);
    assert.equal(updated.employees[1].modifiedNote, undefined);

    const filtered = filterWeeklyRosterEmployees(updated.employees, {
      department: 'Nội - Nhi',
      searchQuery: 'thi an',
    });
    assert.equal(filtered.length, 1);

    const hc = computeDailyRosterHeadcounts(updated.employees, baseSheet.dayColumns);
    const day07 = hc.find((d) => d.day === '07');
    const day08 = hc.find((d) => d.day === '08');
    assert.equal(day07?.workingCount, 1);
    assert.equal(day07?.absentCount, 1);
    assert.equal(day08?.workingCount, 2);
  });

  it('strictly validates Google Apps Script URLs against SSRF', () => {
    assert.equal(validateAppsScriptUrl('').valid, true);
    assert.equal(
      validateAppsScriptUrl('https://script.google.com/macros/s/AKfycbz1234567890abcd/exec').valid,
      true
    );
    assert.equal(validateAppsScriptUrl('http://script.google.com/macros/s/abc/exec').valid, false);
    assert.equal(validateAppsScriptUrl('https://evil.example.com/macros/s/abc/exec').valid, false);
    assert.equal(validateAppsScriptUrl('https://127.0.0.1/macros/s/abc/exec').valid, false);
  });

  it('validates inline shift code inputs and fills remaining empty week days with X', () => {
    assert.deepEqual(resolveWeeklyRosterInputCode('x'), { valid: true, code: 'X' });
    assert.deepEqual(resolveWeeklyRosterInputCode('o'), { valid: true, code: '0' });
    assert.deepEqual(resolveWeeklyRosterInputCode('s/p'), { valid: true, code: 'S/P' });
    assert.deepEqual(resolveWeeklyRosterInputCode('kl'), { valid: true, code: 'KL' });
    assert.deepEqual(resolveWeeklyRosterInputCode('  '), { valid: true, code: '' });
    assert.deepEqual(resolveWeeklyRosterInputCode('INVALID'), { valid: false, code: 'INVALID' });

    const weeks = splitMonthIntoWeeks(2026, 12);
    const week3 = weeks[2]; // 14/12 - 20/12
    const result = buildFillRemainingWeekXPayloads({
      sheetName: 'Tháng 12.2026',
      week: week3,
      employees: [
        {
          rowNumber: 11,
          stt: 1,
          department: 'CLS',
          fullName: 'Nguyễn Lan Anh',
          gender: 'Nữ',
          specialty: 'Phụ máy',
          days: { '19': '0', '20': '0' },
          totalWorkDays: 0,
          totalLeaveDays: 0,
          note: '',
        },
        {
          rowNumber: 12,
          stt: 2,
          department: 'CLS',
          fullName: 'Nguyễn Hiền Trang',
          gender: 'Nữ',
          specialty: 'CĐĐD',
          days: {
            '14': 'KL',
            '15': 'KL',
            '16': 'KL',
            '17': 'KL',
            '18': 'KL',
            '19': 'KL',
            '20': 'KL',
          },
          totalWorkDays: 0,
          totalLeaveDays: 0,
          note: 'Nghỉ KL',
        },
        {
          rowNumber: 13,
          stt: 3,
          department: 'Nội - Nhi',
          fullName: 'Bế Thị Kim',
          gender: 'Nữ',
          specialty: 'CĐĐD',
          days: { '14': 'X' },
          totalWorkDays: 1,
          totalLeaveDays: 0,
          note: '',
        },
      ],
    });

    assert.equal(result.affectedEmployeeCount, 1);
    assert.equal(result.filledCellCount, 5);
    assert.equal(result.payloads[0].employeeName, 'Nguyễn Lan Anh');
    assert.deepEqual(result.payloads[0].updates, [
      { day: '14', code: 'X' },
      { day: '15', code: 'X' },
      { day: '16', code: 'X' },
      { day: '17', code: 'X' },
      { day: '18', code: 'X' },
    ]);

    const allDeptResult = buildFillRemainingWeekXPayloads({
      sheetName: 'Tháng 12.2026',
      week: week3,
      onlyCls: false,
      employees: [
        {
          rowNumber: 13,
          stt: 3,
          department: 'Nội - Nhi',
          fullName: 'Bế Thị Kim',
          gender: 'Nữ',
          specialty: 'CĐĐD',
          days: { '14': 'X' },
          totalWorkDays: 1,
          totalLeaveDays: 0,
          note: '',
        },
      ],
    });
    assert.equal(allDeptResult.affectedEmployeeCount, 1);
    assert.equal(allDeptResult.filledCellCount, 6);
  });

  it('builds department-scoped Google sync payloads defaulting to CLS', () => {
    assert.equal(resolveDefaultClsDepartmentValue(['Nội - Nhi', 'Ngoại', 'CLS']), 'CLS');
    assert.equal(resolveDefaultClsDepartmentValue(['Nội - Nhi', 'Cận Lâm Sàng']), 'Cận Lâm Sàng');
    assert.equal(resolveDefaultClsDepartmentValue(['Nội - Nhi']), 'CLS');

    const weeks = splitMonthIntoWeeks(2026, 12);
    const week2 = weeks[1];
    const employees = [
      {
        rowNumber: 11,
        stt: 1,
        department: 'CLS',
        fullName: 'Nguyễn Mạnh Hà',
        gender: 'Nam',
        specialty: 'CNĐD',
        days: { '07': 'X', '08': 'P' },
        totalWorkDays: 1,
        totalLeaveDays: 1,
        note: 'Nghỉ phép',
      },
      {
        rowNumber: 12,
        stt: 2,
        department: 'Nội - Nhi',
        fullName: 'Bế Thị Kim',
        gender: 'Nữ',
        specialty: 'CĐĐD',
        days: { '07': 'X' },
        totalWorkDays: 1,
        totalLeaveDays: 0,
        note: '',
      },
    ];

    assert.equal(filterEmployeesForSyncDepartment(employees, 'CLS').length, 1);
    assert.equal(filterEmployeesForSyncDepartment(employees, 'Nội - Nhi').length, 1);
    assert.equal(filterEmployeesForSyncDepartment(employees, 'ALL').length, 2);

    const clsWeekSync = buildGoogleSyncPayloads({
      sheetName: 'Tháng 12.2026',
      employees,
      days: week2.inMonthDays,
      targetDepartment: 'CLS',
    });
    assert.equal(clsWeekSync.targetEmployeeCount, 1);
    assert.equal(clsWeekSync.totalCellCount, 7);
    assert.equal(clsWeekSync.payloads[0].employeeName, 'Nguyễn Mạnh Hà');
    assert.equal(clsWeekSync.payloads[0].note, undefined);
    assert.equal(clsWeekSync.payloads[0].updates[0].code, 'X');
    assert.equal(clsWeekSync.payloads[0].updates[1].code, 'P');
    assert.ok(RECOMMENDED_GOOGLE_APPS_SCRIPT_CODE.includes('getDisplayValues()'));
    assert.ok(RECOMMENDED_GOOGLE_APPS_SCRIPT_CODE.includes('5 + d'));
    assert.ok(RECOMMENDED_GOOGLE_APPS_SCRIPT_CODE.includes('findMatchingSheet'));
  });

  it('matches padded and unpadded monthly Google Sheet tab names accurately', () => {
    assert.deepEqual(buildWeeklyRosterSheetNameCandidates('Tháng 01.2027'), [
      'Tháng 01.2027',
      'Tháng 1.2027',
    ]);
    assert.deepEqual(buildWeeklyRosterSheetNameCandidates('Tháng 1.2027'), [
      'Tháng 1.2027',
      'Tháng 01.2027',
    ]);
    assert.deepEqual(buildWeeklyRosterSheetNameCandidates('Tháng 12.2026'), ['Tháng 12.2026']);

    const realTabs = ['Tháng 1.2027', 'Tháng 12.2026', 'Tháng 11.2026', 'Tuần 53'];
    assert.equal(matchActualSheetTabName('Tháng 01.2027', realTabs), 'Tháng 1.2027');
    assert.equal(matchActualSheetTabName('Tháng 1.2027', realTabs), 'Tháng 1.2027');
    assert.equal(matchActualSheetTabName('thang 01.2027', realTabs), 'Tháng 1.2027');
    assert.equal(matchActualSheetTabName('Tháng 12.2026', realTabs), 'Tháng 12.2026');
    assert.equal(matchActualSheetTabName('Tháng 02.2027', realTabs), null);
  });
});
