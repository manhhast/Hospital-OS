import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { validateAppsScriptUrl } from '../server/weeklyRosterStore';
import {
  buildLeaveScheduleWorkbookData,
  DEFAULT_LEAVE_WORKBOOK_TITLE,
  DEFAULT_SHARED_REPORT_SPREADSHEET_ID,
  DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
  formatCompactUnitLabel,
  formatDayWithWeekdayHeader,
  formatVnDateShort,
  getReportWorkbookTitleForYear,
  LEAVE_SHEET_TAB_MAIN,
  normalizeUnifiedLeaveRequests,
  RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE,
} from '../src/utils/leaveGoogleSheetFormatter';
import type { AttendanceLeaveRequest } from '../src/types/attendance';
import type { LeaveRequest, StaffProfile } from '../src/types/hospital';
import {
  expandIsoRangeToDateEntries,
  mapAttendanceLeaveToCalendarItem,
} from '../src/utils/entityLinking';

const makeStaff = (
  userId: string,
  fullName: string,
  room: string,
  departmentSection = 'Chẩn đoán hình ảnh',
  currentStatus: StaffProfile['currentStatus'] = 'Đang làm việc'
): StaffProfile => ({
  userId,
  fullName,
  role: 'Technician',
  title: 'KTV CĐHA',
  departmentSection,
  room,
  specialty: 'X-Quang',
  experienceYears: 6,
  degrees: ['CĐ'],
  certificates: [],
  phone: '0900000000',
  email: `${userId.toLowerCase()}@cls.local`,
  joinDate: '2020-01-01',
  totalShiftsThisMonth: 0,
  leaveBalanceDays: 12,
  currentStatus,
});

test('getReportWorkbookTitleForYear, formatCompactUnitLabel, and formatDayWithWeekdayHeader work cleanly', () => {
  assert.equal(getReportWorkbookTitleForYear(2026), 'Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm 2026');
  assert.equal(DEFAULT_LEAVE_WORKBOOK_TITLE, 'Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm 2026');
  assert.equal(DEFAULT_SHARED_REPORT_SPREADSHEET_ID, '1n7yQQmninnDTVNtIZqCzUEiAI1jRHSj4VTr7pVs3KMM');
  assert.equal(
    DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
    'https://docs.google.com/spreadsheets/d/1n7yQQmninnDTVNtIZqCzUEiAI1jRHSj4VTr7pVs3KMM/edit?usp=sharing'
  );

  assert.equal(
    formatCompactUnitLabel({ room: 'Phòng Nội Soi', departmentSection: 'Nội soi tiêu hóa' }),
    'Nội Soi'
  );
  assert.equal(
    formatCompactUnitLabel({
      room: 'Phòng chụp Cắt Lớp Vi Tính',
      departmentSection: 'Chụp X-Quang/CT/MRI',
    }),
    'CLVT'
  );
  assert.equal(
    formatCompactUnitLabel({
      room: 'Phòng Chụp X-Quang Số Hóa DR',
      departmentSection: 'Chụp X-Quang/CT/MRI',
    }),
    'X quang'
  );
  assert.equal(
    formatCompactUnitLabel({
      room: 'Phòng Lấy Mẫu Xét Nghiệm',
      departmentSection: 'Xét nghiệm',
    }),
    'Xét Nghiệm'
  );
  assert.equal(
    formatCompactUnitLabel({
      room: 'Phòng Điện tim',
      departmentSection: 'Thăm dò chức năng',
    }),
    'Điện tim'
  );
  assert.equal(
    formatCompactUnitLabel({
      room: 'Phòng Siêu Âm B2-6',
      departmentSection: 'Bộ phận Siêu Âm',
    }),
    'Siêu Âm'
  );

  const tue = formatDayWithWeekdayHeader(2026, 12, 1);
  assert.equal(tue.iso, '2026-12-01');
  assert.equal(tue.ddMm, '01/12');
  assert.equal(tue.shortWeekday, 'Thứ 3');
  assert.equal(tue.compactHeader, '01/12 (T3)');
  assert.equal(tue.fullHeader, '01/12/2026 (Thứ 3)');
  assert.equal(tue.isWeekend, false);

  const sat = formatDayWithWeekdayHeader(2026, 12, 5);
  assert.equal(sat.ddMm, '05/12');
  assert.equal(sat.shortWeekday, 'Thứ 7');
  assert.equal(sat.fullHeader, '05/12/2026 (Thứ 7)');
  assert.equal(sat.isWeekend, true);

  const sun = formatDayWithWeekdayHeader(2026, 12, 6);
  assert.equal(sun.ddMm, '06/12');
  assert.equal(sun.shortWeekday, 'CN');
  assert.equal(sun.fullHeader, '06/12/2026 (Chủ Nhật)');
  assert.equal(sun.isWeekend, true);

  assert.equal(formatVnDateShort('2026-12-01'), '01/12/2026');
});

test('buildLeaveScheduleWorkbookData filters strictly from today through last registered leave date, uses compact unit names, and merges duplicate staff', () => {
  const profiles: StaffProfile[] = [
    makeStaff('NV-1', 'Nguyễn Ánh Dương', 'Phòng chụp Cắt Lớp Vi Tính', 'Chụp X-Quang/CT/MRI'),
    makeStaff('NV-2', 'Trần Thị Mai', 'Phòng Siêu Âm B2-5', 'Bộ phận Siêu Âm'),
    makeStaff('NV-3', 'Lê Văn Cũ', 'Phòng CT', 'Chụp X-Quang/CT/MRI', 'Đã nghỉ việc'),
    makeStaff('NV-4', 'Hoàng Thị Linh San.', 'Phòng Nội Soi', 'Nội soi tiêu hóa'),
    makeStaff('NV-5', 'Nguyễn Thị Anh', 'Phòng Siêu Âm A2-2', 'Bộ phận Siêu Âm'),
  ];

  const hrLeaves: LeaveRequest[] = [
    {
      // Past-only leave (< Dec 13) -> must be excluded entirely from upcoming sheet
      id: 'HR-PAST-ONLY',
      userId: 'NV-5',
      userName: 'Nguyễn Thị Anh',
      userRole: 'KTV',
      leaveType: 'Phép năm',
      startDate: '2026-12-02',
      endDate: '2026-12-03',
      totalDays: 2,
      reason: 'Nghỉ đầu tháng đã qua',
      status: 'Đã phê duyệt',
      createdAt: '2026-12-01T07:00:00Z',
    },
    {
      // Spans past + future: Dec 12..Dec 16, only Dec 13..Dec 16 (4 days) count from Dec 13
      id: 'HR-1',
      userId: 'NV-1',
      userName: 'Nguyễn Ánh Dương',
      userRole: 'KTV',
      leaveType: 'Phép năm',
      startDate: '2026-12-12',
      endDate: '2026-12-16',
      totalDays: 5,
      reason: 'Nghỉ phép gia đình',
      substituteUserName: 'Trần Thị Mai',
      status: 'Đã phê duyệt',
      approvedBy: 'Trưởng khoa',
      createdAt: '2026-12-01T08:00:00Z',
    },
    {
      // Last registered leave date = Dec 21
      id: 'HR-SAN-1',
      userId: 'NV-4',
      userName: 'Hoàng Thị Linh San',
      userRole: 'KTV',
      leaveType: 'Phép năm',
      startDate: '2026-12-21',
      endDate: '2026-12-21',
      totalDays: 1,
      reason: 'Nghỉ phép năm',
      status: 'Đã phê duyệt',
      createdAt: '2026-12-01T08:30:00Z',
    },
    {
      // Same employee with trailing punctuation & alternate ID -> merges into 1 row cleanly
      id: 'HR-SAN-2',
      userId: 'ALT-SAN-99',
      userName: 'Hoàng Thị Linh San.',
      userRole: 'KTV',
      leaveType: 'Nghỉ không lương',
      startDate: '2026-12-17',
      endDate: '2026-12-17',
      totalDays: 1,
      reason: 'Việc riêng',
      status: 'Đã phê duyệt',
      createdAt: '2026-12-02T08:30:00Z',
    },
    {
      id: 'HR-PENDING',
      userId: 'NV-2',
      userName: 'Trần Thị Mai',
      userRole: 'KTV',
      leaveType: 'Phép năm',
      startDate: '2026-12-19',
      endDate: '2026-12-19',
      totalDays: 1,
      reason: 'Chờ duyệt - không được đưa lên lịch duyệt',
      status: 'Chờ duyệt',
      createdAt: '2026-12-01T09:00:00Z',
    },
    {
      id: 'HR-INACTIVE',
      userId: 'NV-3',
      userName: 'Lê Văn Cũ',
      userRole: 'KTV',
      leaveType: 'Phép năm',
      startDate: '2026-12-18',
      endDate: '2026-12-18',
      totalDays: 1,
      reason: 'Nhân sự đã nghỉ việc',
      status: 'Đã phê duyệt',
      createdAt: '2026-12-01T09:00:00Z',
    },
  ];

  const attLeaves: AttendanceLeaveRequest[] = [
    {
      id: 'ATT-2',
      userId: 'NV-2',
      userName: 'Trần Thị Mai',
      department: 'Phòng Siêu Âm B2-5',
      year: 2026,
      leaveCategory: 'annual_leave',
      symbolCode: '1/2P',
      dates: [{ date: '2026-12-14', duration: 'half_morning', weight: 0.5 }],
      totalDays: 0.5,
      reason: 'Việc riêng buổi sáng',
      status: 'Approved',
      reviewedByName: 'Trưởng khoa',
      auditHistory: [],
      version: 1,
      createdAt: '2026-12-02T08:00:00Z',
      updatedAtMs: 1,
    },
  ];

  const unified = normalizeUnifiedLeaveRequests({
    hrLeaveRequests: hrLeaves,
    attendanceLeaveRequests: attLeaves,
    profiles,
  });

  // nowDate = Dec 13, 2026 -> range must strictly be Dec 13 .. Dec 21 (9 days)
  const workbook = buildLeaveScheduleWorkbookData({
    year: 2026,
    month: 12,
    leaveRequests: unified,
    attendanceLeaveRequests: attLeaves,
    profiles,
    nowDate: new Date(2026, 11, 13, 9, 30),
  });

  assert.equal(workbook.workbookTitle, 'Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm 2026');
  // 3 distinct active staff with upcoming leave (Nguyễn Thị Anh past-only excluded, Lê Văn Cũ inactive excluded)
  assert.equal(workbook.syncedStaffCount, 3);
  // Approved upcoming requests: HR-1, HR-SAN-1, HR-SAN-2, ATT-2 = 4 (HR-PAST-ONLY excluded)
  assert.equal(workbook.syncedApprovedRequestsCount, 4);
  assert.equal(workbook.pendingCount, 1);

  const mainTab = workbook.tabs[0];
  assert.equal(mainTab.tabTitle, LEAVE_SHEET_TAB_MAIN);
  assert.equal(mainTab.orientation, 'horizontal_dates');
  assert.equal(mainTab.headerRowCount, 5);
  assert.equal(mainTab.frozenColumnCount, 4);
  // 4 fixed cols + 9 days (13/12..21/12) = 13
  assert.equal(mainTab.matrixColCount, 13);

  assert.deepEqual(mainTab.values[3].slice(0, 13), [
    'STT',
    'Họ và tên',
    'Phòng / Bộ phận',
    'Tổng',
    '13/12',
    '14/12',
    '15/12',
    '16/12',
    '17/12',
    '18/12',
    '19/12',
    '20/12',
    '21/12',
  ]);
  assert.deepEqual(mainTab.values[4].slice(0, 13), [
    '',
    '',
    '',
    '',
    'CN',
    'Thứ 2',
    'Thứ 3',
    'Thứ 4',
    'Thứ 5',
    'Thứ 6',
    'Thứ 7',
    'CN',
    'Thứ 2',
  ]);

  // Weekend cols: Dec 13 (col 4), Dec 19 (col 10), Dec 20 (col 11)
  assert.deepEqual(mainTab.weekendColIndices, [4, 10, 11]);

  // Row 5: Hoàng Thị Linh San (trailing dot stripped, unit = 'Nội Soi', 17/12 = 'O', 21/12 = 'P', Total = 2)
  assert.equal(mainTab.values[5][0], 1);
  assert.equal(mainTab.values[5][1], 'Hoàng Thị Linh San');
  assert.equal(mainTab.values[5][2], 'Nội Soi');
  assert.equal(mainTab.values[5][3], 2);
  assert.equal(mainTab.values[5][4 + 4], 'O'); // Dec 17 -> col 8 (Nghỉ không lương = O)
  assert.equal(mainTab.values[5][4 + 8], 'P'); // Dec 21 -> col 12

  // Row 6: Nguyễn Ánh Dương (unit = 'CLVT', Dec 13..16 = P -> 4 days from Dec 13 onwards)
  assert.equal(mainTab.values[6][0], 2);
  assert.equal(mainTab.values[6][1], 'Nguyễn Ánh Dương');
  assert.equal(mainTab.values[6][2], 'CLVT');
  assert.equal(mainTab.values[6][3], 4);
  assert.equal(mainTab.values[6][4], 'P'); // Dec 13
  assert.equal(mainTab.values[6][7], 'P'); // Dec 16

  // Row 7: Trần Thị Mai (unit = 'Siêu Âm', Dec 14 = 'S', Dec 19 pending stays empty)
  assert.equal(mainTab.values[7][0], 3);
  assert.equal(mainTab.values[7][1], 'Trần Thị Mai');
  assert.equal(mainTab.values[7][2], 'Siêu Âm');
  assert.equal(mainTab.values[7][3], 0.5);
  assert.equal(mainTab.values[7][5], 'S'); // Dec 14 (Nghỉ sáng = S)
  assert.equal(mainTab.values[7][10], ''); // Dec 19 pending

  // Summary row at index 8 (5 header rows + 3 employees)
  assert.equal(mainTab.summaryRowIndex, 8);
  assert.equal(mainTab.values[8][1], 'TỔNG SỐ NV NGHỈ THEO NGÀY');
  assert.equal(mainTab.values[8][3], 6.5);
  assert.equal(mainTab.values[8][5], 2); // Dec 14: Dương + Mai

  // Sheet ends right at the summary row (no lower detail table)
  assert.equal(mainTab.detailTitleRowIndex, undefined);
  assert.equal(mainTab.detailHeaderRowIndex, undefined);
  assert.equal(mainTab.detailColCount, undefined);
  assert.equal(mainTab.values.length, mainTab.summaryRowIndex! + 1);

  // When HR-SAN-1 is removed, last registered date shrinks automatically from Dec 21 to Dec 17
  const afterDelete = buildLeaveScheduleWorkbookData({
    year: 2026,
    month: 12,
    leaveRequests: unified.filter((r) => r.id !== 'HR-SAN-1'),
    attendanceLeaveRequests: attLeaves,
    profiles,
    nowDate: new Date(2026, 11, 13, 9, 30),
  });
  assert.equal(afterDelete.tabs[0].matrixColCount, 4 + 5); // Dec 13..Dec 17 = 5 days
  assert.equal(afterDelete.tabs[0].values[3][8], '17/12');
});

test('RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE compiles cleanly and executes ping, sync_leave_schedule, batch_write, and doGet in sandbox', () => {
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('function doPost(e)'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('function doGet(e)'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('LockService.getScriptLock()'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('sync_leave_schedule'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('get_sheets_and_values'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('ensure_sheets'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('batch_write'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('setColumnWidthsBatched_'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('setBackgrounds(bgMatrix)'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes('setNumberFormat("@")'));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes(DEFAULT_SHARED_REPORT_SPREADSHEET_ID));
  assert.ok(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE.includes(LEAVE_SHEET_TAB_MAIN));

  // Execute the generated Apps Script source inside a mocked GAS VM sandbox
  let lockReleased = false;
  let flushCount = 0;
  let capturedValues: unknown[][] | null = null;
  let capturedBgMatrix: string[][] | null = null;
  const colWidthCalls: Array<{ start: number; count: number; px: number }> = [];

  const makeMockRange = (r = 1, c = 1, nr = 1, nc = 1) => {
    const chain = {
      getNumRows: () => nr,
      getNumColumns: () => nc,
      breakApart: () => chain,
      merge: () => chain,
      setBackground: () => chain,
      setBackgrounds: (m: string[][]) => {
        if (r >= 6 && nc > 4) capturedBgMatrix = m;
        return chain;
      },
      setFontFamily: () => chain,
      setFontSize: () => chain,
      setFontWeight: () => chain,
      setFontWeights: () => chain,
      setFontStyle: () => chain,
      setFontColor: () => chain,
      setFontColors: () => chain,
      setVerticalAlignment: () => chain,
      setHorizontalAlignment: () => chain,
      setHorizontalAlignments: () => chain,
      setWrap: () => chain,
      setBorder: () => chain,
      setNumberFormat: () => chain,
      setValues: (v: unknown[][]) => {
        capturedValues = v;
        return chain;
      },
      getValues: () => [['ok']],
    };
    return chain;
  };

  const makeMockSheet = (name: string) => ({
    getName: () => name,
    getSheetId: () => 123456,
    getMaxRows: () => 200,
    getMaxColumns: () => 50,
    insertRowsAfter: () => {},
    insertColumnsAfter: () => {},
    setFrozenRows: () => {},
    setFrozenColumns: () => {},
    clear: () => {},
    getDataRange: () => makeMockRange(1, 1, 10, 10),
    getRange: (r: number | string, c?: number, nr?: number, nc?: number) =>
      typeof r === 'string' ? makeMockRange() : makeMockRange(r, c || 1, nr || 1, nc || 1),
    setRowHeight: () => {},
    setRowHeights: () => {},
    setColumnWidth: () => {},
    setColumnWidths: (start: number, count: number, px: number) => {
      colWidthCalls.push({ start, count, px });
    },
  });

  const sheetsMap = new Map<string, ReturnType<typeof makeMockSheet>>();
  const mockSpreadsheet = {
    getId: () => DEFAULT_SHARED_REPORT_SPREADSHEET_ID,
    getName: () => 'Báo Cáo Giao Ban Khoa Cận Lâm Sàng Năm 2026',
    getUrl: () => DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
    getSheets: () => Array.from(sheetsMap.values()),
    getSheetByName: (name: string) => sheetsMap.get(name) || null,
    insertSheet: (name: string) => {
      const sh = makeMockSheet(name);
      sheetsMap.set(name, sh);
      return sh;
    },
    getRange: () => makeMockRange(),
  };

  const sandbox: Record<string, unknown> = {
    SpreadsheetApp: {
      BorderStyle: { SOLID: 'SOLID' },
      getActiveSpreadsheet: () => mockSpreadsheet,
      openById: () => mockSpreadsheet,
      flush: () => {
        flushCount++;
      },
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => true,
        releaseLock: () => {
          lockReleased = true;
        },
      }),
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt: string) => ({
        setMimeType: () => ({ getContent: () => txt }),
      }),
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(RECOMMENDED_LEAVE_SHEET_APPS_SCRIPT_CODE, sandbox);

  const doGetRes = JSON.parse((sandbox as any).doGet({}).getContent());
  assert.equal(doGetRes.ok, true);
  assert.ok(Array.isArray(doGetRes.supportedActions));
  assert.ok(doGetRes.supportedActions.includes('sync_leave_schedule'));

  const pingRes = JSON.parse(
    (sandbox as any)
      .doPost({ postData: { contents: JSON.stringify({ action: 'ping' }) } })
      .getContent()
  );
  assert.equal(pingRes.ok, true);
  assert.equal(pingRes.action, 'ping');
  assert.ok(pingRes.capabilities.includes('batch_write'));

  const workbook = buildLeaveScheduleWorkbookData({
    year: 2026,
    month: 12,
    leaveRequests: [
      {
        id: 'HR-VM-1',
        userId: 'NV-1',
        userName: '=FORMULA_TEST',
        userRole: 'KTV',
        leaveType: 'Phép năm',
        startDate: '2026-12-16',
        endDate: '2026-12-17',
        totalDays: 2,
        reason: 'Nghỉ phép',
        status: 'Đã phê duyệt',
        createdAt: '2026-12-15T00:00:00Z',
      },
    ],
    profiles: [makeStaff('NV-1', '=FORMULA_TEST', 'Phòng chụp Cắt Lớp Vi Tính')],
    nowDate: new Date(2026, 11, 16, 8, 0),
  });

  const syncRes = JSON.parse(
    (sandbox as any)
      .doPost({
        postData: {
          contents: JSON.stringify({
            action: 'sync_leave_schedule',
            spreadsheetId: DEFAULT_SHARED_REPORT_SPREADSHEET_URL,
            ...workbook.tabs[0],
          }),
        },
      })
      .getContent()
  );
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.leaveSheetGid, 123456);
  assert.equal(lockReleased, true);
  assert.ok(flushCount >= 2);
  assert.ok(capturedValues);
  assert.equal(capturedValues![5][1], "'=FORMULA_TEST");
  assert.ok(capturedBgMatrix && capturedBgMatrix[0][4] === '#D1FAE5');
  assert.ok(colWidthCalls.length >= 2 && colWidthCalls.some((c) => c.count > 1));

  const batchRes = JSON.parse(
    (sandbox as any)
      .doPost({
        postData: {
          contents: JSON.stringify({
            action: 'batch_write',
            updates: [
              { sheetName: 'Tháng 12', startRow: 5, startCol: 2, values: [[10, 20]] },
              { sheetName: 'EmptySheet', startRow: 1, startCol: 1, values: [] },
            ],
          }),
        },
      })
      .getContent()
  );
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.updatedCount, 1);

  const emptyOk = validateAppsScriptUrl('');
  assert.equal(emptyOk.valid, true);

  const validExec = validateAppsScriptUrl(
    'https://script.google.com/macros/s/AKfycbxTestLeaveSheetScript123/exec'
  );
  assert.equal(validExec.valid, true);

  const invalidHost = validateAppsScriptUrl('https://evil.example.com/macros/s/abc/exec');
  assert.equal(invalidHost.valid, false);
});

test('expandIsoRangeToDateEntries and mapAttendanceLeaveToCalendarItem preserve half-day durations', () => {
  const singleMorning = expandIsoRangeToDateEntries('2026-12-15', '2026-12-15', 'half_morning');
  assert.deepEqual(singleMorning, [
    { date: '2026-12-15', duration: 'half_morning', weight: 0.5 },
  ]);

  const multiWithAfternoonTail = expandIsoRangeToDateEntries('2026-12-15', '2026-12-16', 'half_afternoon');
  assert.deepEqual(multiWithAfternoonTail, [
    { date: '2026-12-15', duration: 'full', weight: 1 },
    { date: '2026-12-16', duration: 'half_afternoon', weight: 0.5 },
  ]);

  const mapped = mapAttendanceLeaveToCalendarItem(
    {
      id: 'LR-HALF-1',
      userId: 'NV-1',
      userName: 'Nguyễn Ánh Dương',
      department: 'CLVT',
      year: 2026,
      leaveCategory: 'sick_leave',
      symbolCode: 'Ô',
      dates: multiWithAfternoonTail,
      totalDays: 1.5,
      reason: 'Khám bệnh chiều 16/12',
      status: 'Approved',
      auditHistory: [],
      version: 1,
      createdAt: '2026-12-13T08:00:00Z',
      updatedAtMs: 1,
    },
    [makeStaff('NV-1', 'Nguyễn Ánh Dương', 'Phòng chụp CLVT')]
  );

  assert.equal(mapped.totalDays, 1.5);
  assert.equal(mapped.durationType, 'half_afternoon');
  assert.equal(mapped.dates?.length, 2);
  assert.equal(mapped.leaveType, 'Nghỉ ốm');

  // Verify Google Sheet renders Dec 15 = 'Ô', Dec 16 = 'C', total = 1.5
  const sheetHalf = buildLeaveScheduleWorkbookData({
    year: 2026,
    month: 12,
    leaveRequests: [{ ...mapped, status: 'Đã phê duyệt' }],
    profiles: [makeStaff('NV-1', 'Nguyễn Ánh Dương', 'Phòng chụp CLVT')],
    nowDate: new Date(2026, 11, 15, 9, 0),
  });
  assert.equal(sheetHalf.tabs[0].values[5][3], 1.5);
  assert.equal(sheetHalf.tabs[0].values[5][4], 'Ô');
  assert.equal(sheetHalf.tabs[0].values[5][5], 'C');
});


