import { TaskItem, TaskRecurrence } from '../types/hospital';

export const MIN_RECURRENCE_INTERVAL = 1;
export const MAX_RECURRENCE_INTERVAL = 365;
export const MAX_ADVANCE_NOTICE_DAYS = 365;

export function normalizeRecurrenceInterval(
  recurrence: TaskRecurrence | string | undefined,
  rawInterval?: unknown
): number {
  if (!recurrence || recurrence === 'Không') return 0;
  const parsed = typeof rawInterval === 'number' ? rawInterval : Number(rawInterval);
  if (!Number.isFinite(parsed) || parsed < MIN_RECURRENCE_INTERVAL) {
    return MIN_RECURRENCE_INTERVAL;
  }
  return Math.min(MAX_RECURRENCE_INTERVAL, Math.floor(parsed));
}

export function normalizeAdvanceNoticeDays(rawDays?: unknown): number {
  if (rawDays === undefined || rawDays === null || rawDays === '') return 0;
  const parsed = typeof rawDays === 'number' ? rawDays : Number(rawDays);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(MAX_ADVANCE_NOTICE_DAYS, Math.floor(parsed));
}

export function getRecurrenceUnitLabel(recurrence: TaskRecurrence | string | undefined): string {
  switch (recurrence) {
    case 'Hàng ngày':
      return 'ngày';
    case 'Hàng tuần':
      return 'tuần';
    case 'Hàng tháng':
      return 'tháng';
    default:
      return '';
  }
}

export function formatTaskRecurrenceBadge(
  recurrence: TaskRecurrence | string | undefined,
  rawInterval?: unknown
): string {
  if (!recurrence || recurrence === 'Không') return '';
  const interval = normalizeRecurrenceInterval(recurrence, rawInterval);
  if (interval <= 1) return recurrence;
  const unit = getRecurrenceUnitLabel(recurrence);
  return unit ? `Mỗi ${interval} ${unit}` : recurrence;
}

function parseStrictISODate(rawDate?: string): { year: number; monthIndex: number; day: number } | null {
  if (!rawDate) return null;
  const match = String(rawDate).trim().slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;

  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, monthIndex, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== monthIndex ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, monthIndex, day };
}

function formatUTCDateISO(date: Date): string {
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function diffCalendarDaysISO(fromISO: string | undefined, toISO: string | undefined): number | null {
  const from = parseStrictISODate(fromISO);
  const to = parseStrictISODate(toISO);
  if (!from || !to) return null;
  const fromMs = Date.UTC(from.year, from.monthIndex, from.day);
  const toMs = Date.UTC(to.year, to.monthIndex, to.day);
  return Math.round((toMs - fromMs) / 86_400_000);
}

export function computeAdvanceNoticeStartDate(
  dueDateISO: string | undefined,
  rawAdvanceDays?: unknown
): string | null {
  const parsed = parseStrictISODate(dueDateISO);
  if (!parsed) return null;
  const days = normalizeAdvanceNoticeDays(rawAdvanceDays);
  const target = new Date(Date.UTC(parsed.year, parsed.monthIndex, parsed.day - days));
  return formatUTCDateISO(target);
}

export function isTaskInAdvanceNoticeWindow(
  task: Pick<TaskItem, 'status' | 'dueDate' | 'advanceNoticeDays'> | null | undefined,
  refDateISO: string
): boolean {
  if (!task || task.status === 'Đã hoàn thành' || task.status === 'Hủy') return false;
  const advanceDays = normalizeAdvanceNoticeDays(task.advanceNoticeDays);
  if (advanceDays <= 0) return false;
  const daysRemaining = diffCalendarDaysISO(refDateISO, task.dueDate);
  if (daysRemaining === null) return false;
  return daysRemaining > 0 && daysRemaining <= advanceDays;
}

export function computeNextRecurrenceDueDate(
  dueDateISO: string | undefined,
  recurrence: TaskRecurrence | string | undefined,
  rawInterval?: unknown
): string | null {
  if (!dueDateISO || !recurrence || recurrence === 'Không') return null;
  const parsed = parseStrictISODate(dueDateISO);
  if (!parsed) return null;

  const { year, monthIndex, day } = parsed;
  const interval = normalizeRecurrenceInterval(recurrence, rawInterval);
  if (interval <= 0) return null;

  let next: Date;
  if (recurrence === 'Hàng ngày') {
    next = new Date(Date.UTC(year, monthIndex, day + interval));
  } else if (recurrence === 'Hàng tuần') {
    next = new Date(Date.UTC(year, monthIndex, day + interval * 7));
  } else if (recurrence === 'Hàng tháng') {
    const totalMonths = monthIndex + interval;
    const targetYear = year + Math.floor(totalMonths / 12);
    const targetMonth = ((totalMonths % 12) + 12) % 12;
    const maxDaysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
    const clampedDay = Math.min(day, maxDaysInTargetMonth);
    next = new Date(Date.UTC(targetYear, targetMonth, clampedDay));
  } else {
    return null;
  }

  return formatUTCDateISO(next);
}

export function buildNextRecurrenceTask(
  completedTask: TaskItem,
  existingTasks: TaskItem[],
  nowTimestamp: string
): TaskItem | null {
  if (!completedTask || !completedTask.recurrence || completedTask.recurrence === 'Không') {
    return null;
  }

  const nextDueDate = computeNextRecurrenceDueDate(
    completedTask.dueDate,
    completedTask.recurrence,
    completedTask.recurrenceInterval
  );
  if (!nextDueDate) return null;

  const normalizedTitle = completedTask.title.trim().toLowerCase();
  const originTag = `REC-FROM:${completedTask.id}:${nextDueDate}`;
  const alreadyExists = existingTasks.some((t) => {
    if (!t || t.id === completedTask.id) return false;
    if (Array.isArray(t.tags) && t.tags.includes(originTag)) return true;
    return (
      t.status !== 'Đã hoàn thành' &&
      t.status !== 'Hủy' &&
      String(t.dueDate || '').trim().slice(0, 10) === nextDueDate &&
      String(t.title || '').trim().toLowerCase() === normalizedTitle
    );
  });
  if (alreadyExists) return null;

  const existingIds = new Set(existingTasks.map((t) => t.id));
  let candidateId = '';
  for (let i = 0; i < 20; i++) {
    const probe = `TSK-${Math.floor(1000 + Math.random() * 9000)}`;
    if (!existingIds.has(probe)) {
      candidateId = probe;
      break;
    }
  }
  if (!candidateId) {
    candidateId = `TSK-${Date.now().toString().slice(-6)}`;
  }

  const preservedTags = Array.isArray(completedTask.tags)
    ? completedTask.tags.filter((tag) => !tag.startsWith('REC-FROM:'))
    : [];

  return {
    ...completedTask,
    id: candidateId,
    dueDate: nextDueDate,
    status: 'Chờ xử lý',
    createdDate: nowTimestamp,
    updatedDate: nowTimestamp,
    recurrenceInterval: normalizeRecurrenceInterval(
      completedTask.recurrence,
      completedTask.recurrenceInterval
    ),
    recurrenceCount: (completedTask.recurrenceCount || 0) + 1,
    advanceNoticeDays: normalizeAdvanceNoticeDays(completedTask.advanceNoticeDays),
    attachments: Array.isArray(completedTask.attachments) ? [...completedTask.attachments] : [],
    tags: [...preservedTags, originTag]
  };
}

export type TaskSortField = 'dueDate' | 'createdDate' | 'priority';

export function getTaskCompletionSortRank(status: TaskItem['status'] | string | undefined): number {
  if (status === 'Đã hoàn thành') return 1;
  if (status === 'Hủy') return 2;
  return 0;
}

export function compareTasksIncompleteFirst(
  a: Pick<TaskItem, 'id' | 'status' | 'dueDate' | 'createdDate' | 'priority'>,
  b: Pick<TaskItem, 'id' | 'status' | 'dueDate' | 'createdDate' | 'priority'>,
  sortBy: TaskSortField = 'dueDate',
  sortOrder: 'asc' | 'desc' = 'asc'
): number {
  const rankDiff = getTaskCompletionSortRank(a.status) - getTaskCompletionSortRank(b.status);
  if (rankDiff !== 0) return rankDiff;

  const priorityOrder: Record<string, number> = {
    'Khẩn cấp': 4,
    'Cao': 3,
    'Trung bình': 2,
    'Thấp': 1
  };

  let comparison = 0;
  if (sortBy === 'dueDate') {
    comparison = String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
  } else if (sortBy === 'createdDate') {
    comparison = String(a.createdDate || '').localeCompare(String(b.createdDate || ''));
  } else if (sortBy === 'priority') {
    comparison = (priorityOrder[b.priority] || 0) - (priorityOrder[a.priority] || 0);
  }

  if (comparison === 0) {
    comparison = String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
  }
  if (comparison === 0) {
    comparison = (priorityOrder[b.priority] || 0) - (priorityOrder[a.priority] || 0);
  }
  if (comparison === 0) {
    comparison = String(a.id || '').localeCompare(String(b.id || ''));
  }

  return sortOrder === 'asc' ? comparison : -comparison;
}

