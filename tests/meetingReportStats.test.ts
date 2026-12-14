import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ArchivedCaseReportItem } from '../src/services/reportArchiveService';
import {
  aggregateTechniqueStatsForPlan,
  detectMeetingReportPlan,
  makeYearMonthKey,
} from '../src/utils/meetingReportStats';

function makeItem(
  category: string,
  name: string,
  daily: Record<number, { bh: number; nd: number }>
): ArchivedCaseReportItem {
  return {
    id: `${category}-${name}`,
    category,
    name,
    dailyData: daily,
  };
}

describe('Meeting Report Technique Stats Resolution', () => {
  it('picks nearest prior day with recorded data (e.g. 13/12 before 14/12 briefing when 13/12 has cases)', () => {
    const itemsByYearMonth: Record<string, ArchivedCaseReportItem[]> = {
      [makeYearMonthKey(2026, 12)]: [
        makeItem('Siêu âm', 'Siêu âm ổ bụng tổng quát', {
          11: { bh: 40, nd: 15 },
          12: { bh: 30, nd: 10 },
          13: { bh: 18, nd: 7 }, // Nearest day before 14/12 that actually has recorded cases
          14: { bh: 99, nd: 99 }, // Meeting day itself must not be included
        }),
        makeItem('Xét nghiệm', 'Sinh hóa máu (Glucose, Ure)', {
          12: { bh: 50, nd: 20 },
          13: { bh: 22, nd: 8 },
        }),
      ],
    };

    const plan = detectMeetingReportPlan('Họp giao ban hàng ngày', '2026-12-14');
    assert.equal(plan.granularity, 'day');

    const bundle = aggregateTechniqueStatsForPlan(itemsByYearMonth, plan);
    assert.equal(bundle.startDateIso, '2026-12-13');
    assert.equal(bundle.endDateIso, '2026-12-13');
    assert.equal(bundle.bhytCases, 40);
    assert.equal(bundle.nhanDanCases, 15);
    assert.equal(bundle.totalCases, 55);
    assert.equal(bundle.comparisonTotalCases, 110);
    assert.equal(bundle.techniques.length, 2);
  });

  it('skips prior days with 0 recorded cases to find nearest working day with data', () => {
    const itemsByYearMonth: Record<string, ArchivedCaseReportItem[]> = {
      [makeYearMonthKey(2026, 12)]: [
        makeItem('Siêu âm', 'Siêu âm ổ bụng tổng quát', {
          10: { bh: 30, nd: 10 },
          11: { bh: 40, nd: 15 },
          12: { bh: 0, nd: 0 },
          13: { bh: 0, nd: 0 },
        }),
      ],
    };

    const plan = detectMeetingReportPlan('Họp giao ban hàng ngày', '2026-12-14');
    const bundle = aggregateTechniqueStatsForPlan(itemsByYearMonth, plan);
    assert.equal(bundle.startDateIso, '2026-12-11');
    assert.equal(bundle.totalCases, 55);
    assert.equal(bundle.comparisonTotalCases, 40);
  });

  it('aggregates exact 7 days prior to weekly briefing across month boundary', () => {
    const itemsByYearMonth: Record<string, ArchivedCaseReportItem[]> = {
      [makeYearMonthKey(2026, 11)]: [
        makeItem('X-quang', 'Chụp X-quang ngực thẳng', {
          29: { bh: 999, nd: 999 }, // outside 7-day window
          30: { bh: 10, nd: 5 }, // inside [2026-11-30..2026-12-06]
        }),
      ],
      [makeYearMonthKey(2026, 12)]: [
        makeItem('X-quang', 'Chụp X-quang ngực thẳng', {
          1: { bh: 20, nd: 10 },
          6: { bh: 15, nd: 5 },
          7: { bh: 888, nd: 888 }, // meeting day, outside 7-day window
        }),
        makeItem('Nội soi', 'Nội soi dạ dày tá tràng', {
          3: { bh: 12, nd: 8 },
        }),
      ],
    };

    const plan = detectMeetingReportPlan('Họp giao ban tuần 49', '2026-12-07');
    assert.equal(plan.granularity, 'week');
    assert.equal(plan.startDateIso, '2026-11-30');
    assert.equal(plan.endDateIso, '2026-12-06');

    const bundle = aggregateTechniqueStatsForPlan(itemsByYearMonth, plan);
    assert.equal(bundle.bhytCases, 57);
    assert.equal(bundle.nhanDanCases, 28);
    assert.equal(bundle.totalCases, 85);
    assert.equal(bundle.activeDaysCount, 4);
    assert.equal(bundle.techniques[0].name, 'Chụp X-quang ngực thẳng');
    assert.equal(bundle.techniques[0].total, 65);
  });

  it('resolves monthly and yearly meeting ranges and aggregates across months', () => {
    const monthlyPlan = detectMeetingReportPlan('Họp giao ban tháng 11/2026', '2026-12-02');
    assert.equal(monthlyPlan.granularity, 'month');
    assert.equal(monthlyPlan.startDateIso, '2026-11-01');
    assert.equal(monthlyPlan.endDateIso, '2026-11-30');

    const earlyMonthPlan = detectMeetingReportPlan('Giao ban tháng định kỳ', '2026-12-05');
    assert.equal(earlyMonthPlan.granularity, 'month');
    assert.equal(earlyMonthPlan.startDateIso, '2026-11-01');
    assert.equal(earlyMonthPlan.endDateIso, '2026-11-30');

    const yearlyPlan = detectMeetingReportPlan('Họp tổng kết năm 2026', '2026-12-28');
    assert.equal(yearlyPlan.granularity, 'year');
    assert.equal(yearlyPlan.startDateIso, '2026-01-01');
    assert.equal(yearlyPlan.endDateIso, '2026-12-27');

    const bundle = aggregateTechniqueStatsForPlan(
      {
        [makeYearMonthKey(2026, 2)]: [makeItem('MSCT', 'Chụp CT sọ não', { 14: { bh: 8, nd: 2 } })],
        [makeYearMonthKey(2026, 12)]: [makeItem('MSCT', 'Chụp CT sọ não', { 20: { bh: 12, nd: 3 } })],
      },
      yearlyPlan
    );
    assert.equal(bundle.totalCases, 25);
    assert.equal(bundle.byCategory[0].category, 'MSCT');
  });
});
