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
});

