import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isBriefingStatsRequest,
  isCompactSummaryRequest,
} from '../server/assistantEngine';

describe('Telegram & Assistant Briefing Command Routing', () => {
  it('routes /tomtat and compact summary queries to isCompactSummaryRequest', () => {
    assert.equal(isCompactSummaryRequest('/tomtat'), true);
    assert.equal(isCompactSummaryRequest('/tomtat@cls_bot 22/11'), true);
    assert.equal(isCompactSummaryRequest('Tóm tắt nhanh tình hình toàn khoa'), true);
    assert.equal(isCompactSummaryRequest('tóm tắt giao ban hôm qua'), true);
    assert.equal(isCompactSummaryRequest('Tóm tắt quy trình ISO 15189'), false);
    assert.equal(isCompactSummaryRequest('/giaoban'), false);
  });

  it('routes /giaoban and detailed briefing requests to isBriefingStatsRequest', () => {
    assert.equal(isBriefingStatsRequest('/giaoban'), true);
    assert.equal(isBriefingStatsRequest('/giaoban@cls_bot hôm qua'), true);
    assert.equal(isBriefingStatsRequest('Báo cáo chi tiết số liệu giao ban ngày 22/11'), true);
    assert.equal(isBriefingStatsRequest('giao ban hôm nay'), true);
    assert.equal(isBriefingStatsRequest('/tomtat'), false);
    assert.equal(isBriefingStatsRequest('Lịch họp giao ban tuần này thế nào?'), false);
  });

  it('upgrades legacy 11:30 & 13:02 rules and formats both identically to /tomtat', async () => {
    const { normalizeScheduledRules, generateRulePreview } = await import('../server/scheduledAlerts');

    const normalized = normalizeScheduledRules([
      {
        id: 'noon_services_1245',
        name: 'Báo cáo Dịch vụ Kỹ thuật Đợt 1 (11:30)',
        contentFilters: { includeServices: true, includeEquipment: true },
      },
      {
        id: 'noon_services_1302',
        name: 'Báo cáo Dịch vụ Kỹ thuật Đợt 2 (13:02)',
        contentFilters: { includeServices: true, includeOperationalAlerts: true },
      },
    ]);

    const r1 = normalized.find((r) => r.id === 'noon_services_1245');
    const r2 = normalized.find((r) => r.id === 'noon_services_1302');
    assert.ok(r1 && r2);
    assert.equal(r1.name, 'Báo cáo Số liệu Dịch vụ Kỹ thuật Đợt 1 (11:30)');
    assert.equal(r2.name, 'Báo cáo Số liệu Dịch vụ Kỹ thuật Đợt 2 (13:02)');
    assert.equal(r1.contentFilters?.includeServices, true);
    assert.equal(r1.contentFilters?.includeTasks, true);
    assert.equal(r1.contentFilters?.includeLeaves, true);
    assert.equal(r2.contentFilters?.includeServices, true);
    assert.equal(r2.contentFilters?.includeTasks, true);
    assert.equal(r2.contentFilters?.includeLeaves, true);

    const sampleLiveContext = {
      tasks: [
        { id: 'T1', title: 'Kiểm định nội kiểm', status: 'Đang thực hiện', priority: 'MEDIUM', assignee: 'Nguyễn Mạnh Hà' },
      ],
      leaveRequests: [],
      staffProfiles: [],
      rooms: [],
      equipment: [],
      documents: [],
      shifts: [],
      meetings: [],
      meetingItems: [],
      users: [],
      departments: [],
    };

    const preview1 = await generateRulePreview({
      ruleId: 'noon_services_1245',
      targetDateVN: '2026-12-13',
      liveContext: sampleLiveContext,
    });
    const preview2 = await generateRulePreview({
      ruleId: 'noon_services_1302',
      targetDateVN: '2026-12-13',
      liveContext: sampleLiveContext,
    });

    for (const [label, preview] of [
      ['11:30', preview1],
      ['13:02', preview2],
    ] as const) {
      assert.match(preview.telegramMarkdown, /BÁO CÁO GIAO BAN SỐ LIỆU SỬ DỤNG AI/);
      assert.match(preview.telegramMarkdown, /Ngày báo cáo: \*\*13\/12\/2026\*\*/);
      assert.match(preview.telegramMarkdown, new RegExp(`Đồng bộ Tự động ${label}`));
      assert.match(preview.telegramMarkdown, /CÔNG VIỆC/);
      assert.match(preview.telegramMarkdown, /NGƯỜI NGHỈ/);
    }
  });

  it('includes attendance leave requests (approved & pending) in 11:30 / 13:02 /tomtat reports', async () => {
    const { generateCompactSummaryReport } = await import('../server/scheduledAlerts');

    const report = await generateCompactSummaryReport({
      explicitDateISO: '2026-12-30',
      scheduleTimeHHmm: '11:30',
      syncModeLabel: 'Đồng bộ Tự động 11:30',
      dataOverride: {
        settings: {},
        tasks: [],
        equipment: [],
        documents: [],
        rooms: [],
        departments: [],
        shifts: [],
        leaveRequests: [
          {
            id: 'legacy-1',
            userId: 'u2',
            userName: 'Nguyễn Mạnh Hà',
            userRole: 'Kỹ thuật viên',
            leaveType: 'Học tập',
            startDate: '2026-12-30',
            endDate: '2026-12-30',
            totalDays: 1,
            reason: 'Đào tạo',
            status: 'Đã phê duyệt',
          } as any,
        ],
        attendanceLeaveRequests: [
          {
            id: 'alr-1',
            userId: 'u1',
            userName: 'Dương Ngọc Nến',
            department: 'X-Quang',
            leaveCategory: 'annual_leave',
            symbolCode: 'P',
            dates: [{ date: '2026-12-30', duration: 'full' }],
            totalDays: 1,
            reason: 'Việc riêng',
            substituteUserName: 'Trần Văn Huấn',
            status: 'Approved',
          } as any,
          {
            id: 'alr-2',
            userId: 'u2',
            userName: 'Nguyễn Mạnh Hà',
            department: 'X-Quang',
            leaveCategory: 'study',
            symbolCode: 'HT',
            dates: [{ date: '2026-12-30', duration: 'half_afternoon' }],
            totalDays: 0.5,
            reason: 'CME',
            status: 'Approved',
          } as any,
          {
            id: 'alr-3',
            userId: 'u3',
            userName: 'Lê Thị Đã Từ Chối',
            department: 'Siêu âm',
            leaveCategory: 'annual_leave',
            symbolCode: 'P',
            dates: [{ date: '2026-12-30', duration: 'full' }],
            totalDays: 1,
            status: 'Rejected',
          } as any,
          {
            id: 'alr-4',
            userId: 'u4',
            userName: 'Phạm Chờ Duyệt',
            department: 'Nội soi',
            leaveCategory: 'sick_leave',
            symbolCode: 'Ô',
            dates: [{ date: '2026-12-31', duration: 'full' }],
            totalDays: 1,
            status: 'Submitted',
          } as any,
          {
            id: 'alr-5',
            userId: 'u5',
            userName: 'Trần Nghỉ Việc',
            department: 'X-Quang',
            leaveCategory: 'annual_leave',
            symbolCode: 'P',
            dates: [{ date: '2026-12-30', duration: 'full' }],
            totalDays: 1,
            status: 'Approved',
          } as any,
        ],
        meetings: [],
        meetingItems: [],
        users: [],
        staffProfiles: [
          {
            id: 'sp-5',
            userId: 'u5',
            fullName: 'Trần Nghỉ Việc',
            currentStatus: 'Nghỉ việc',
          } as any,
        ],
        liveContext: null,
        dataSourceNotes: [],
        dbConfigured: false,
        dbReachable: false,
      } as any,
    });

    assert.match(report.telegramMarkdown, /NGƯỜI NGHỈ \(.*30\/12\/2026: 2 người\)/);
    assert.match(report.telegramMarkdown, /Dương Ngọc Nến/);
    assert.match(report.telegramMarkdown, /Trần Văn Huấn/);
    assert.match(report.telegramMarkdown, /Nguyễn Mạnh Hà/);
    assert.match(report.telegramMarkdown, /nửa ca chiều/);
    assert.doesNotMatch(report.telegramMarkdown, /Lê Thị Đã Từ Chối/);
    assert.doesNotMatch(report.telegramMarkdown, /Trần Nghỉ Việc/);
    assert.match(report.telegramMarkdown, /Có 1 đơn xin nghỉ đang chờ duyệt/);
  });
});
