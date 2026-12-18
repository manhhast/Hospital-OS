import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TaskItem } from '../src/types/hospital';
import {
  buildNextRecurrenceTask,
  compareTasksIncompleteFirst,
  computeAdvanceNoticeStartDate,
  computeNextRecurrenceDueDate,
  formatTaskRecurrenceBadge,
  getRecurrenceUnitLabel,
  isTaskInAdvanceNoticeWindow,
  normalizeAdvanceNoticeDays,
  normalizeRecurrenceInterval
} from '../src/utils/taskRecurrence';
import { buildEveningPrepBriefing, buildMorningBriefing } from '../server/scheduledAlerts';

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'TSK-9001',
    title: 'Kiểm chuẩn nội kiểm Hóa sinh',
    description: 'Kiểm tra QC định kỳ',
    dueDate: '2026-12-21',
    createdDate: '2026-12-10 08:00',
    updatedDate: '2026-12-10 08:00',
    creator: 'Admin',
    assignee: 'BS. Nguyễn Văn A',
    assigneeEmail: 'a@hospital.vn',
    telegramChatId: '',
    taskType: 'Kiểm chuẩn ISO',
    priority: 'Trung bình',
    status: 'Chờ xử lý',
    level: 'Xét nghiệm',
    recurrence: 'Không',
    recurrenceCount: 0,
    recurrenceInterval: 1,
    advanceNoticeDays: 0,
    notes: '',
    attachments: [],
    ...overrides
  };
}

function makeDataset(tasks: TaskItem[]): Parameters<typeof buildMorningBriefing>[0] {
  return {
    settings: {},
    tasks,
    equipment: [],
    documents: [],
    rooms: [],
    departments: [],
    shifts: [],
    leaveRequests: [],
    attendanceLeaveRequests: [],
    meetings: [],
    meetingItems: [],
    users: [],
    staffProfiles: [],
    liveContext: {},
    dataSourceNotes: [],
    dbConfigured: false,
    dbReachable: false
  };
}

describe('Task custom recurrence interval utilities', () => {
  it('normalizes intervals safely based on recurrence mode', () => {
    assert.equal(normalizeRecurrenceInterval('Không', 5), 0);
    assert.equal(normalizeRecurrenceInterval('Hàng ngày', undefined), 1);
    assert.equal(normalizeRecurrenceInterval('Hàng ngày', 0), 1);
    assert.equal(normalizeRecurrenceInterval('Hàng ngày', -3), 1);
    assert.equal(normalizeRecurrenceInterval('Hàng ngày', '3'), 3);
    assert.equal(normalizeRecurrenceInterval('Hàng tháng', 4.9), 4);
    assert.equal(normalizeRecurrenceInterval('Hàng ngày', 999), 365);
  });

  it('formats Vietnamese unit labels and badges cleanly', () => {
    assert.equal(getRecurrenceUnitLabel('Hàng ngày'), 'ngày');
    assert.equal(getRecurrenceUnitLabel('Hàng tuần'), 'tuần');
    assert.equal(getRecurrenceUnitLabel('Hàng tháng'), 'tháng');
    assert.equal(getRecurrenceUnitLabel('Không'), '');

    assert.equal(formatTaskRecurrenceBadge('Không', 3), '');
    assert.equal(formatTaskRecurrenceBadge('Hàng ngày', 1), 'Hàng ngày');
    assert.equal(formatTaskRecurrenceBadge('Hàng ngày', 3), 'Mỗi 3 ngày');
    assert.equal(formatTaskRecurrenceBadge('Hàng tuần', 2), 'Mỗi 2 tuần');
    assert.equal(formatTaskRecurrenceBadge('Hàng tháng', 4), 'Mỗi 4 tháng');
  });

  it('computes next recurrence due dates accurately across day, week, and month boundaries', () => {
    assert.equal(computeNextRecurrenceDueDate('2026-12-18', 'Không', 3), null);
    assert.equal(computeNextRecurrenceDueDate('2026-12-18', 'Hàng ngày', 3), '2026-12-21');
    assert.equal(computeNextRecurrenceDueDate('2026-12-18', 'Hàng tuần', 2), '2027-01-01');
    assert.equal(computeNextRecurrenceDueDate('2026-12-18', 'Hàng tháng', 4), '2027-04-18');
    // Month-end clamping (Jan 31 + 1 month => Feb 28 in 2026, Feb 29 in leap year 2024)
    assert.equal(computeNextRecurrenceDueDate('2026-01-31', 'Hàng tháng', 1), '2026-02-28');
    assert.equal(computeNextRecurrenceDueDate('2024-01-31', 'Hàng tháng', 1), '2024-02-29');
  });
});

describe('Task advance notice window and auto-next recurrence cycle', () => {
  it('normalizes advanceNoticeDays and computes warning start dates', () => {
    assert.equal(normalizeAdvanceNoticeDays(undefined), 0);
    assert.equal(normalizeAdvanceNoticeDays(-5), 0);
    assert.equal(normalizeAdvanceNoticeDays('3'), 3);
    assert.equal(normalizeAdvanceNoticeDays(999), 365);

    assert.equal(computeAdvanceNoticeStartDate('2026-12-21', 3), '2026-12-18');
    assert.equal(computeAdvanceNoticeStartDate('2026-12-21', 0), '2026-12-21');
    assert.equal(computeAdvanceNoticeStartDate('invalid-date', 3), null);
  });

  it('detects whether an open task falls inside its advance notice window', () => {
    const task = makeTask({ dueDate: '2026-12-21', advanceNoticeDays: 3 });

    assert.equal(isTaskInAdvanceNoticeWindow(task, '2026-12-17'), false);
    assert.equal(isTaskInAdvanceNoticeWindow(task, '2026-12-18'), true);
    assert.equal(isTaskInAdvanceNoticeWindow(task, '2026-12-20'), true);
    assert.equal(isTaskInAdvanceNoticeWindow(task, '2026-12-21'), false); // handled as due today
    assert.equal(isTaskInAdvanceNoticeWindow(task, '2026-12-22'), false); // handled as overdue

    const completed = makeTask({ dueDate: '2026-12-21', advanceNoticeDays: 3, status: 'Đã hoàn thành' });
    assert.equal(isTaskInAdvanceNoticeWindow(completed, '2026-12-18'), false);
  });

  it('automatically schedules the next recurrence cycle and avoids duplicates', () => {
    const completed = makeTask({
      id: 'TSK-1010',
      dueDate: '2026-12-18',
      status: 'Đã hoàn thành',
      recurrence: 'Hàng tháng',
      recurrenceInterval: 4,
      recurrenceCount: 2,
      advanceNoticeDays: 5
    });

    const nextTask = buildNextRecurrenceTask(completed, [completed], '2026-12-18 09:00');
    assert.ok(nextTask);
    assert.notEqual(nextTask.id, completed.id);
    assert.equal(nextTask.dueDate, '2027-04-18');
    assert.equal(nextTask.status, 'Chờ xử lý');
    assert.equal(nextTask.recurrenceCount, 3);
    assert.equal(nextTask.recurrenceInterval, 4);
    assert.equal(nextTask.advanceNoticeDays, 5);

    // Calling again when the next cycle already exists returns null
    const duplicateCheck = buildNextRecurrenceTask(completed, [completed, nextTask], '2026-12-18 09:01');
    assert.equal(duplicateCheck, null);

    // Non-recurring task never generates a next cycle
    const oneOff = makeTask({ recurrence: 'Không', status: 'Đã hoàn thành' });
    assert.equal(buildNextRecurrenceTask(oneOff, [oneOff], '2026-12-18 09:00'), null);
  });

  it('triggers Telegram morning & evening warnings across advance-notice -> due -> overdue until completed', () => {
    const openTask = makeTask({
      id: 'TSK-2026',
      title: 'Hiệu chuẩn máy CT 128 lát',
      dueDate: '2026-12-21',
      advanceNoticeDays: 3,
      recurrence: 'Hàng tháng',
      recurrenceInterval: 3
    });
    const ds = makeDataset([openTask]);

    // 1. Before advance notice window (2026-12-17): should not appear in advance notice
    const morningBefore = buildMorningBriefing(ds, '2026-12-17');
    assert.equal(morningBefore.telegramMarkdown.includes('Hiệu chuẩn máy CT 128 lát'), false);

    // 2. Inside advance notice window (2026-12-18): appears in BOTH morning & evening briefings
    const morningNotice = buildMorningBriefing(ds, '2026-12-18');
    assert.equal(morningNotice.telegramMarkdown.includes('Công việc trong thời hạn báo trước (1)'), true);
    assert.equal(morningNotice.telegramMarkdown.includes('Hiệu chuẩn máy CT 128 lát'), true);

    const eveningNotice = buildEveningPrepBriefing(ds, '2026-12-18', '2026-12-19');
    assert.equal(eveningNotice.telegramMarkdown.includes('Công việc đang trong thời hạn báo trước (1)'), true);
    assert.equal(eveningNotice.telegramMarkdown.includes('Hiệu chuẩn máy CT 128 lát'), true);

    // 3. On due date (2026-12-21) & overdue (2026-12-22): still warns in morning & evening
    const morningDue = buildMorningBriefing(ds, '2026-12-21');
    assert.equal(morningDue.telegramMarkdown.includes('Đến hạn hôm nay (1)'), true);
    assert.equal(morningDue.telegramMarkdown.includes('Hiệu chuẩn máy CT 128 lát'), true);

    const eveningDue = buildEveningPrepBriefing(ds, '2026-12-21', '2026-12-22');
    assert.equal(eveningDue.telegramMarkdown.includes('Việc đến hạn hôm nay chưa hoàn thành (1)'), true);
    assert.equal(eveningDue.telegramMarkdown.includes('Hiệu chuẩn máy CT 128 lát'), true);

    const eveningOverdue = buildEveningPrepBriefing(ds, '2026-12-22', '2026-12-23');
    assert.equal(eveningOverdue.telegramMarkdown.includes('Việc quá hạn chưa hoàn thành (1)'), true);
    assert.equal(eveningOverdue.telegramMarkdown.includes('Hiệu chuẩn máy CT 128 lát'), true);

    // 4. Once marked completed and moved to next cycle (due 2027-03-21), warning stops immediately
    const completedTask = { ...openTask, status: 'Đã hoàn thành' as const, updatedDate: '2026-12-22 10:00' };
    const nextCycle = buildNextRecurrenceTask(completedTask, [completedTask], '2026-12-22 10:00');
    assert.ok(nextCycle);
    assert.equal(nextCycle.dueDate, '2027-03-21');

    const dsAfterComplete = makeDataset([completedTask, nextCycle]);
    const morningAfter = buildMorningBriefing(dsAfterComplete, '2026-12-22');
    const eveningAfter = buildEveningPrepBriefing(dsAfterComplete, '2026-12-22', '2026-12-23');
    assert.equal(morningAfter.telegramMarkdown.includes('Hiệu chuẩn máy CT 128 lát'), false);
    assert.equal(eveningAfter.telegramMarkdown.includes('Hiệu chuẩn máy CT 128 lát'), false);
  });

  it('sorts completed and cancelled tasks below incomplete tasks regardless of due date', () => {
    const completedEarlier = makeTask({
      id: 'TSK-1',
      title: 'Việc đã xong hạn sớm',
      dueDate: '2026-12-20',
      status: 'Đã hoàn thành'
    });
    const inProgressLater = makeTask({
      id: 'TSK-2',
      title: 'Việc đang làm hạn muộn hơn',
      dueDate: '2026-12-28',
      status: 'Đang thực hiện'
    });
    const pendingEarlier = makeTask({
      id: 'TSK-3',
      title: 'Việc chờ xử lý hạn giữa',
      dueDate: '2026-12-24',
      status: 'Chờ xử lý'
    });
    const cancelledEarlier = makeTask({
      id: 'TSK-4',
      title: 'Việc đã hủy',
      dueDate: '2026-12-19',
      status: 'Hủy'
    });

    const sortedAsc = [completedEarlier, cancelledEarlier, inProgressLater, pendingEarlier].sort((a, b) =>
      compareTasksIncompleteFirst(a, b, 'dueDate', 'asc')
    );
    assert.deepEqual(
      sortedAsc.map((t) => t.id),
      ['TSK-3', 'TSK-2', 'TSK-1', 'TSK-4']
    );

    const sortedDesc = [completedEarlier, cancelledEarlier, inProgressLater, pendingEarlier].sort((a, b) =>
      compareTasksIncompleteFirst(a, b, 'dueDate', 'desc')
    );
    assert.deepEqual(
      sortedDesc.map((t) => t.id),
      ['TSK-2', 'TSK-3', 'TSK-1', 'TSK-4']
    );
  });
});


