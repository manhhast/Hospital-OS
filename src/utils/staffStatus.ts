import { EmploymentStatus, StaffProfile, User, WorkStatusHistoryItem } from '../types/hospital';
import { formatDateVN, normalizeFlexibleDateVN, toInputDateFormat } from './dateUtils';

const normalizeText = (value?: string | null): string =>
  (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Only system Admins have permission to register leave on behalf of any employee in the department.
 */
export const isStrictAdminUser = (
  user?: Pick<User, 'id' | 'role'> | null
): boolean => Boolean(user && (user.role === 'Admin' || user.id === 'USR-ADMIN'));

/**
 * Only Admin and Department Head / Deputy Head ("Trưởng khoa" / "Phó khoa") can approve or reject leave requests.
 */
export const canApproveLeaveRequest = (
  user?: Pick<User, 'id' | 'role' | 'title' | 'managementLevel' | 'permissionOverrides'> | null,
  matchedProfile?: Pick<StaffProfile, 'role' | 'title' | 'managementLevel' | 'permissionOverrides'> | null
): boolean => {
  if (!user && !matchedProfile) return false;
  if (isStrictAdminUser(user)) return true;

  const overrideVal =
    user?.permissionOverrides?.canApproveLeave ??
    matchedProfile?.permissionOverrides?.canApproveLeave;
  if (typeof overrideVal === 'boolean') return overrideVal;

  const tier = user?.managementLevel || matchedProfile?.managementLevel;
  if (tier === 'admin' || tier === 'department_head') return true;
  if (tier === 'section_head' || tier === 'room_head' || tier === 'staff') return false;

  if (user?.role === 'Manager' || matchedProfile?.role === 'Manager') return true;

  const normalizedTitles = [
    normalizeText(user?.title),
    normalizeText(matchedProfile?.title)
  ];
  return normalizedTitles.some(
    t => t.includes('truong khoa') || t.includes('pho khoa')
  );
};

/**
 * Returns true strictly when status represents resignation or contract termination
 * ("Đã nghỉ việc", "Đã kết thúc hợp đồng / Nghỉ việc", "Thôi việc", "Nghỉ hưu"),
 * excluding temporary unpaid leave ("Nghỉ không lương" / "Nghỉ việc không hưởng lương").
 */
export const isTerminationEmploymentStatus = (rawStatus?: string | null): boolean => {
  if (!rawStatus) return false;
  if (rawStatus === 'Đã nghỉ việc') return true;
  const normalized = normalizeText(String(rawStatus));
  if (normalized.includes('khong luong') || normalized.includes('khong huong luong')) {
    return false;
  }
  return (
    normalized.includes('nghi viec') ||
    normalized.includes('ket thuc hop dong') ||
    normalized.includes('cham dut hop dong') ||
    normalized.includes('thoi viec') ||
    normalized.includes('nghi huu')
  );
};

interface ParsedDateParts {
  year: number;
  month: number;
  day: number;
  isoDate: string;
}

const parseDatePartsFromInput = (raw?: string | null): ParsedDateParts | null => {
  const iso = toInputDateFormat(raw);
  const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  return { year, month, day, isoDate: iso };
};

const getDaysInMonthSimple = (year: number, month: number): number =>
  new Date(year, month, 0).getDate();

const fmtShortDM = (day: number, month: number): string =>
  `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}`;

const fmtFullDMY = (year: number, month: number, day: number): string =>
  `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;

/**
 * Extracts the effective termination/resignation year & month from a staff profile's
 * statusHistory when their current status is resigned/contract-ended.
 */
export const getStaffTerminationYearMonth = (
  staff?: (Pick<StaffProfile, 'currentStatus' | 'statusHistory'> & { status?: string }) | null
): { year: number; month: number } | null => {
  if (!staff) return null;
  const rawCurrent = staff.currentStatus || staff.status;
  if (!isTerminationEmploymentStatus(rawCurrent)) return null;

  const history = Array.isArray(staff.statusHistory) ? staff.statusHistory : [];
  const terminationEntries = history.filter((item) => isTerminationEmploymentStatus(item?.status));
  if (terminationEntries.length === 0) return null;

  let best: ParsedDateParts | null = null;
  for (const entry of terminationEntries) {
    const parsedStart = parseDatePartsFromInput(entry.startDate);
    const parsedEnd = parseDatePartsFromInput(entry.endDate);
    const effective =
      parsedStart && parsedEnd
        ? parsedEnd.isoDate >= parsedStart.isoDate
          ? parsedEnd
          : parsedStart
        : parsedStart || parsedEnd;
    if (!effective) continue;
    if (!best || effective.isoDate > best.isoDate) {
      best = effective;
    }
  }
  return best ? { year: best.year, month: best.month } : null;
};

/**
 * Returns true if the staff profile is marked as resigned / contract ended / unpaid leave
 * ("Đã nghỉ việc" / "Đã kết thúc hợp đồng / Nghỉ việc" / "Nghỉ không lương" / "Tạm nghỉ không hưởng lương").
 */
export const isResignedOrEndedStaff = (
  staff?: (Pick<StaffProfile, 'currentStatus'> & { status?: string }) | null
): boolean => {
  const rawStatus = staff?.currentStatus || staff?.status;
  if (!rawStatus) return false;
  if (rawStatus === 'Đã nghỉ việc' || rawStatus === 'Nghỉ không lương') {
    return true;
  }
  const normalized = normalizeText(String(rawStatus));
  return (
    normalized.includes('nghi viec') ||
    normalized.includes('ket thuc hop dong') ||
    normalized.includes('cham dut hop dong') ||
    normalized.includes('thoi viec') ||
    normalized.includes('nghi huu') ||
    normalized.includes('nghi khong luong') ||
    normalized.includes('khong huong luong')
  );
};

/**
 * Returns true strictly when status represents temporary unpaid leave
 * ("Nghỉ không lương" / "Tạm nghỉ không hưởng lương"), NOT contract termination.
 */
export const isTemporaryUnpaidLeaveStatus = (rawStatus?: string | null): boolean => {
  if (!rawStatus) return false;
  if (rawStatus === 'Nghỉ không lương') return true;
  const normalized = normalizeText(String(rawStatus));
  return normalized.includes('khong luong') || normalized.includes('khong huong luong');
};

export const isMaternityStatus = (rawStatus?: string | null): boolean => {
  if (!rawStatus) return false;
  if (rawStatus === 'Nghỉ thai sản') return true;
  return normalizeText(String(rawStatus)).includes('thai san');
};

export const isProbationStatus = (rawStatus?: string | null): boolean => {
  if (!rawStatus) return false;
  if (rawStatus === 'Đang thử việc') return true;
  return normalizeText(String(rawStatus)).includes('thu viec');
};

export const isPartTimeStatus = (rawStatus?: string | null): boolean => {
  if (!rawStatus) return false;
  if (rawStatus === 'Part-time') return true;
  const normalized = normalizeText(String(rawStatus));
  return (
    normalized.includes('part-time') ||
    normalized.includes('part time') ||
    normalized.includes('parttime') ||
    normalized.includes('ban thoi gian')
  );
};

export const isActiveEmployedStaff = (staff?: StaffProfile | null): boolean =>
  Boolean(staff) && !isResignedOrEndedStaff(staff);

export const filterActiveStaffProfiles = (profiles: StaffProfile[]): StaffProfile[] =>
  profiles.filter(isActiveEmployedStaff);

export type StaffPeriodStatusKind =
  | 'active'
  | 'joined'
  | 'rehired'
  | 'resigned'
  | 'resigned_legacy'
  | 'maternity'
  | 'unpaid_leave'
  | 'probation'
  | 'part_time';

export type StaffPeriodBadgeTone = 'emerald' | 'rose' | 'purple' | 'amber' | 'sky' | 'slate';

export interface StaffPeriodStatusInfo {
  kind: StaffPeriodStatusKind;
  visible: boolean;
  shortBadge?: string;
  tooltip?: string;
  badgeTone?: StaffPeriodBadgeTone;
  /** Days strictly before this day (1 .. inactiveBeforeDay - 1) are pre-join / pre-rehire. */
  inactiveBeforeDay?: number;
  /** Days strictly after this day (inactiveAfterDay + 1 .. daysInMonth) are post-resignation / leave. */
  inactiveAfterDay?: number;
  mutedBeforeTooltip?: string;
  mutedAfterTooltip?: string;
  hasRecordedCells?: boolean;
  effectiveDateIso?: string;
}

export interface StaffPeriodLookupOptions {
  hasRecordedCells?: boolean;
  recordedUserIds?: Set<string>;
}

type AttendanceStaffCandidate = Pick<
  StaffProfile,
  'currentStatus' | 'statusHistory' | 'joinDate'
> & {
  userId?: string;
  status?: string;
};

interface ParsedHistoryEntry {
  item: WorkStatusHistoryItem;
  start: ParsedDateParts;
  end: ParsedDateParts | null;
  statusNorm: string;
  isTermination: boolean;
  isUnpaid: boolean;
  isMaternity: boolean;
  isProbation: boolean;
  isPartTime: boolean;
}

const buildSpecialStatusMeta = (
  rawStatus: string | undefined,
  joinDate: ParsedDateParts | null,
  year: number,
  month: number,
  hasRecordedCells: boolean
): StaffPeriodStatusInfo => {
  const joinedThisMonth = Boolean(joinDate && joinDate.year === year && joinDate.month === month);
  const joinDay = joinedThisMonth && joinDate ? joinDate.day : undefined;
  const mutedBefore =
    joinDay && joinDay > 1
      ? {
          inactiveBeforeDay: joinDay,
          mutedBeforeTooltip: `Chưa vào làm (bắt đầu từ ${fmtFullDMY(year, month, joinDay)})`,
        }
      : {};

  if (joinedThisMonth && joinDate) {
    const extraLabel = isProbationStatus(rawStatus)
      ? ' · Đang thử việc'
      : isPartTimeStatus(rawStatus)
        ? ' · Part-time'
        : isMaternityStatus(rawStatus)
          ? ' · Nghỉ thai sản'
          : '';
    return {
      kind: 'joined',
      visible: true,
      shortBadge: `Mới ${fmtShortDM(joinDate.day, month)}`,
      tooltip: `Nhân sự mới vào làm từ ${fmtFullDMY(year, month, joinDate.day)}${extraLabel}`,
      badgeTone: 'emerald',
      hasRecordedCells,
      effectiveDateIso: joinDate.isoDate,
      ...mutedBefore,
    };
  }

  if (isMaternityStatus(rawStatus)) {
    return {
      kind: 'maternity',
      visible: true,
      shortBadge: 'TS',
      tooltip: 'Đang nghỉ chế độ thai sản',
      badgeTone: 'purple',
      hasRecordedCells,
    };
  }

  if (isProbationStatus(rawStatus)) {
    return {
      kind: 'probation',
      visible: true,
      shortBadge: 'Thử việc',
      tooltip: 'Đang trong thời gian thử việc',
      badgeTone: 'sky',
      hasRecordedCells,
    };
  }

  if (isPartTimeStatus(rawStatus)) {
    return {
      kind: 'part_time',
      visible: true,
      shortBadge: 'PT',
      tooltip: 'Làm việc bán thời gian (Part-time)',
      badgeTone: 'sky',
      hasRecordedCells,
    };
  }

  return {
    kind: 'active',
    visible: true,
    hasRecordedCells,
  };
};

/**
 * Resolves exact attendance visibility, fluctuation badge, and muted day ranges
 * for an employee during a specific (year, month) using joinDate, chronological
 * statusHistory transitions, and whether the employee has recorded cells in that month.
 */
export const getStaffPeriodStatusInfo = (
  staff: AttendanceStaffCandidate | null | undefined,
  year: number,
  month: number,
  options?: StaffPeriodLookupOptions
): StaffPeriodStatusInfo => {
  if (!staff) return { kind: 'active', visible: false };

  const hasRecordedCells = Boolean(
    options?.hasRecordedCells ||
      (staff.userId && options?.recordedUserIds && options.recordedUserIds.has(staff.userId))
  );
  const rawCurrent = staff.currentStatus || staff.status;
  const periodYm = year * 12 + month;
  const daysInMonth = getDaysInMonthSimple(year, month);
  const periodStartIso = `${year}-${String(month).padStart(2, '0')}-01`;
  const periodEndIso = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

  const joinDate = parseDatePartsFromInput(staff.joinDate);
  const rawHistory = Array.isArray(staff.statusHistory) ? staff.statusHistory : [];

  const parsedEntries: ParsedHistoryEntry[] = [];
  for (const item of rawHistory) {
    const start = parseDatePartsFromInput(item?.startDate);
    if (!start) continue;
    const rawEnd = parseDatePartsFromInput(item?.endDate);
    const end = rawEnd && rawEnd.isoDate >= start.isoDate ? rawEnd : null;
    const statusText = String(item?.status || '');
    parsedEntries.push({
      item,
      start,
      end,
      statusNorm: normalizeText(statusText),
      isTermination: isTerminationEmploymentStatus(statusText),
      isUnpaid: isTemporaryUnpaidLeaveStatus(statusText),
      isMaternity: isMaternityStatus(statusText),
      isProbation: isProbationStatus(statusText),
      isPartTime: isPartTimeStatus(statusText),
    });
  }

  // Sort chronologically ascending; if same start date, put termination last so transitions resolve cleanly
  parsedEntries.sort((a, b) => {
    if (a.start.isoDate !== b.start.isoDate) {
      return a.start.isoDate.localeCompare(b.start.isoDate);
    }
    return Number(a.isTermination) - Number(b.isTermination);
  });

  const legacyRecordedFallback = (reason: string): StaffPeriodStatusInfo => ({
    kind: 'resigned_legacy',
    visible: hasRecordedCells,
    shortBadge: hasRecordedCells ? 'Có công' : undefined,
    tooltip: hasRecordedCells ? `${reason} (vẫn hiển thị do đã có dữ liệu chấm công tháng này)` : reason,
    badgeTone: 'slate',
    hasRecordedCells,
  });

  // --- Branch 1: Employee has chronological dated statusHistory entries ---
  if (parsedEntries.length > 0) {
    const entriesBeforePeriod = parsedEntries.filter((e) => e.start.isoDate < periodStartIso);
    const entriesInPeriod = parsedEntries.filter(
      (e) => e.start.isoDate >= periodStartIso && e.start.isoDate <= periodEndIso
    );
    const lastBeforePeriod =
      entriesBeforePeriod.length > 0
        ? entriesBeforePeriod[entriesBeforePeriod.length - 1]
        : null;

    // Was the employee already terminated before this month and did NOT re-enter during this month?
    if (lastBeforePeriod?.isTermination && entriesInPeriod.length === 0) {
      // Check if an explicit rehire happens AFTER this month (if so, definitely hidden in this gap month)
      return legacyRecordedFallback(
        `Đã nghỉ việc từ ${fmtFullDMY(
          lastBeforePeriod.start.year,
          lastBeforePeriod.start.month,
          lastBeforePeriod.start.day
        )}`
      );
    }

    // Handle transitions occurring inside (year, month)
    if (entriesInPeriod.length > 0) {
      const rehireEntry =
        lastBeforePeriod?.isTermination
          ? entriesInPeriod.find((e) => !e.isTermination)
          : undefined;
      const terminationInPeriod = [...entriesInPeriod].reverse().find((e) => e.isTermination);
      const lastInPeriod = entriesInPeriod[entriesInPeriod.length - 1];

      // Determine pre-join / pre-rehire muted day boundary
      let inactiveBeforeDay: number | undefined;
      let mutedBeforeTooltip: string | undefined;
      if (rehireEntry && rehireEntry.start.day > 1) {
        inactiveBeforeDay = rehireEntry.start.day;
        mutedBeforeTooltip = `Quay lại làm việc từ ${fmtFullDMY(
          rehireEntry.start.year,
          rehireEntry.start.month,
          rehireEntry.start.day
        )}`;
      } else if (
        !lastBeforePeriod &&
        joinDate &&
        joinDate.year === year &&
        joinDate.month === month &&
        joinDate.day > 1
      ) {
        inactiveBeforeDay = joinDate.day;
        mutedBeforeTooltip = `Chưa vào làm (bắt đầu từ ${fmtFullDMY(year, month, joinDate.day)})`;
      }

      // Case: Terminated inside this month (and didn't subsequently rehire later in the same month)
      if (terminationInPeriod && lastInPeriod.isTermination) {
        const termDay = terminationInPeriod.start.day;
        const noteSuffix = terminationInPeriod.item.note
          ? ` — ${terminationInPeriod.item.note}`
          : '';
        return {
          kind: 'resigned',
          visible: true,
          shortBadge: `Nghỉ ${fmtShortDM(termDay, month)}`,
          tooltip: `Nghỉ việc / kết thúc HĐ từ ${fmtFullDMY(year, month, termDay)}${noteSuffix}`,
          badgeTone: 'rose',
          inactiveBeforeDay,
          mutedBeforeTooltip,
          inactiveAfterDay: termDay < daysInMonth ? termDay : undefined,
          mutedAfterTooltip:
            termDay < daysInMonth
              ? `Đã nghỉ việc từ ${fmtFullDMY(year, month, termDay)}`
              : undefined,
          hasRecordedCells,
          effectiveDateIso: terminationInPeriod.start.isoDate,
        };
      }

      // Case: Rehired inside this month after a previous termination
      if (rehireEntry) {
        const rhDay = rehireEntry.start.day;
        return {
          kind: 'rehired',
          visible: true,
          shortBadge: `Vào lại ${fmtShortDM(rhDay, month)}`,
          tooltip: `Quay lại làm việc từ ${fmtFullDMY(year, month, rhDay)}`,
          badgeTone: 'emerald',
          inactiveBeforeDay,
          mutedBeforeTooltip,
          hasRecordedCells,
          effectiveDateIso: rehireEntry.start.isoDate,
        };
      }

      // Case: Started unpaid leave inside this month
      if (lastInPeriod.isUnpaid) {
        const startDay = lastInPeriod.start.day;
        const endText = lastInPeriod.end
          ? ` đến ${fmtFullDMY(lastInPeriod.end.year, lastInPeriod.end.month, lastInPeriod.end.day)}`
          : '';
        return {
          kind: 'unpaid_leave',
          visible: true,
          shortBadge: `KL từ ${fmtShortDM(startDay, month)}`,
          tooltip: `Nghỉ không lương từ ${fmtFullDMY(year, month, startDay)}${endText}`,
          badgeTone: 'amber',
          inactiveBeforeDay,
          mutedBeforeTooltip,
          inactiveAfterDay: startDay > 1 ? startDay - 1 : undefined,
          mutedAfterTooltip: `Bắt đầu nghỉ không lương từ ${fmtFullDMY(year, month, startDay)}`,
          hasRecordedCells,
          effectiveDateIso: lastInPeriod.start.isoDate,
        };
      }

      // Case: Started maternity leave inside this month
      if (lastInPeriod.isMaternity) {
        const startDay = lastInPeriod.start.day;
        const endText = lastInPeriod.end
          ? ` đến ${fmtFullDMY(lastInPeriod.end.year, lastInPeriod.end.month, lastInPeriod.end.day)}`
          : '';
        return {
          kind: 'maternity',
          visible: true,
          shortBadge: `TS từ ${fmtShortDM(startDay, month)}`,
          tooltip: `Nghỉ thai sản từ ${fmtFullDMY(year, month, startDay)}${endText}`,
          badgeTone: 'purple',
          inactiveBeforeDay,
          mutedBeforeTooltip,
          inactiveAfterDay: startDay > 1 ? startDay - 1 : undefined,
          mutedAfterTooltip: `Bắt đầu nghỉ thai sản từ ${fmtFullDMY(year, month, startDay)}`,
          hasRecordedCells,
          effectiveDateIso: lastInPeriod.start.isoDate,
        };
      }

      // Case: New hire (joinDate in this month)
      if (!lastBeforePeriod && joinDate && joinDate.year === year && joinDate.month === month) {
        return {
          kind: 'joined',
          visible: true,
          shortBadge: `Mới ${fmtShortDM(joinDate.day, month)}`,
          tooltip: `Nhân sự mới vào làm từ ${fmtFullDMY(year, month, joinDate.day)}`,
          badgeTone: 'emerald',
          inactiveBeforeDay,
          mutedBeforeTooltip,
          hasRecordedCells,
          effectiveDateIso: joinDate.isoDate,
        };
      }

      if (lastInPeriod.isProbation) {
        return {
          kind: 'probation',
          visible: true,
          shortBadge: 'Thử việc',
          tooltip: `Thử việc từ ${fmtFullDMY(year, month, lastInPeriod.start.day)}`,
          badgeTone: 'sky',
          inactiveBeforeDay,
          mutedBeforeTooltip,
          hasRecordedCells,
        };
      }

      if (lastInPeriod.isPartTime) {
        return {
          kind: 'part_time',
          visible: true,
          shortBadge: 'PT',
          tooltip: `Làm việc Part-time từ ${fmtFullDMY(year, month, lastInPeriod.start.day)}`,
          badgeTone: 'sky',
          inactiveBeforeDay,
          mutedBeforeTooltip,
          hasRecordedCells,
        };
      }

      return {
        kind: 'active',
        visible: true,
        inactiveBeforeDay,
        mutedBeforeTooltip,
        hasRecordedCells,
      };
    }

    // No transitions inside (year, month): evaluate active state carried from before this month
    if (lastBeforePeriod) {
      const stillWithinEnd =
        !lastBeforePeriod.end || lastBeforePeriod.end.isoDate >= periodStartIso;
      if (stillWithinEnd && lastBeforePeriod.isUnpaid) {
        const endsMidMonth =
          lastBeforePeriod.end &&
          lastBeforePeriod.end.year === year &&
          lastBeforePeriod.end.month === month;
        const endText = lastBeforePeriod.end
          ? ` (đến ${fmtFullDMY(
              lastBeforePeriod.end.year,
              lastBeforePeriod.end.month,
              lastBeforePeriod.end.day
            )})`
          : '';
        return {
          kind: 'unpaid_leave',
          visible: true,
          shortBadge: endsMidMonth && lastBeforePeriod.end
            ? `KL đến ${fmtShortDM(lastBeforePeriod.end.day, month)}`
            : 'KL',
          tooltip: `Nghỉ không lương từ ${fmtFullDMY(
            lastBeforePeriod.start.year,
            lastBeforePeriod.start.month,
            lastBeforePeriod.start.day
          )}${endText}`,
          badgeTone: 'amber',
          hasRecordedCells,
        };
      }
      if (stillWithinEnd && lastBeforePeriod.isMaternity) {
        const endsMidMonth =
          lastBeforePeriod.end &&
          lastBeforePeriod.end.year === year &&
          lastBeforePeriod.end.month === month;
        const endText = lastBeforePeriod.end
          ? ` (đến ${fmtFullDMY(
              lastBeforePeriod.end.year,
              lastBeforePeriod.end.month,
              lastBeforePeriod.end.day
            )})`
          : '';
        return {
          kind: 'maternity',
          visible: true,
          shortBadge: endsMidMonth && lastBeforePeriod.end
            ? `TS đến ${fmtShortDM(lastBeforePeriod.end.day, month)}`
            : 'TS',
          tooltip: `Nghỉ thai sản từ ${fmtFullDMY(
            lastBeforePeriod.start.year,
            lastBeforePeriod.start.month,
            lastBeforePeriod.start.day
          )}${endText}`,
          badgeTone: 'purple',
          hasRecordedCells,
        };
      }
      if (stillWithinEnd && lastBeforePeriod.isProbation) {
        return {
          kind: 'probation',
          visible: true,
          shortBadge: 'Thử việc',
          tooltip: 'Đang trong thời gian thử việc',
          badgeTone: 'sky',
          hasRecordedCells,
        };
      }
      if (stillWithinEnd && lastBeforePeriod.isPartTime) {
        return {
          kind: 'part_time',
          visible: true,
          shortBadge: 'PT',
          tooltip: 'Làm việc bán thời gian (Part-time)',
          badgeTone: 'sky',
          hasRecordedCells,
        };
      }
      return { kind: 'active', visible: true, hasRecordedCells };
    }

    // No entries before or during this month: check if employee joined in the future
    if (joinDate && joinDate.year * 12 + joinDate.month > periodYm) {
      return legacyRecordedFallback(
        `Ngày vào làm ${fmtFullDMY(joinDate.year, joinDate.month, joinDate.day)}`
      );
    }

    // Earliest known history entry starts AFTER this month (e.g. maternity/unpaid/resignation starting next month):
    // Do not leak the future status back into earlier working months.
    const firstEntry = parsedEntries[0];
    if (firstEntry.start.isoDate > periodEndIso) {
      if (joinDate && joinDate.year === year && joinDate.month === month) {
        return buildSpecialStatusMeta('Đang làm việc', joinDate, year, month, hasRecordedCells);
      }
      return { kind: 'active', visible: true, hasRecordedCells };
    }

    if (isTerminationEmploymentStatus(rawCurrent)) {
      return legacyRecordedFallback('Đã nghỉ việc (chưa có ngày hiệu lực trước tháng này)');
    }
    return buildSpecialStatusMeta(rawCurrent, joinDate, year, month, hasRecordedCells);
  }

  // --- Branch 2: No dated statusHistory entries ---
  if (joinDate && joinDate.year * 12 + joinDate.month > periodYm) {
    return legacyRecordedFallback(
      `Ngày vào làm ${fmtFullDMY(joinDate.year, joinDate.month, joinDate.day)}`
    );
  }

  if (isTerminationEmploymentStatus(rawCurrent)) {
    return legacyRecordedFallback('Đã nghỉ việc (chưa rõ ngày nghỉ)');
  }

  if (isResignedOrEndedStaff(staff)) {
    return legacyRecordedFallback('Đang tạm nghỉ không lương (chưa rõ ngày bắt đầu)');
  }

  return buildSpecialStatusMeta(rawCurrent, joinDate, year, month, hasRecordedCells);
};

/**
 * Determines whether an employee should appear in the attendance list for (year, month).
 * Respects joinDate, chronological statusHistory transitions (resign, rehire, maternity, unpaid),
 * and preserves employees who already have recorded cells in historical months.
 */
export const isStaffVisibleInAttendancePeriod = (
  staff: AttendanceStaffCandidate | null | undefined,
  year: number,
  month: number,
  options?: StaffPeriodLookupOptions
): boolean => getStaffPeriodStatusInfo(staff, year, month, options).visible;

export const filterStaffForAttendancePeriod = (
  profiles: StaffProfile[],
  year: number,
  month: number,
  options?: StaffPeriodLookupOptions
): StaffProfile[] =>
  profiles.filter((s) => isStaffVisibleInAttendancePeriod(s, year, month, options));

export interface LoginAccountCandidate {
  id: string;
  name: string;
  role?: string;
  status?: string;
}

/**
 * Returns true if a login account should be hidden from the login picker and blocked from signing in
 * because the user is marked Inactive or their matched StaffProfile indicates they resigned/stopped working.
 */
export const isUserAccountBlockedOrResigned = (
  user?: LoginAccountCandidate | null,
  staffProfiles: Array<Pick<StaffProfile, 'userId' | 'fullName' | 'currentStatus'> & { status?: string }> = []
): boolean => {
  if (!user) return true;
  if (user.id === 'USR-ADMIN' || user.role === 'Admin') return false;
  if (String(user.status || '').trim().toLowerCase() === 'inactive') return true;

  const userIdTrimmed = (user.id || '').trim();
  const matchedById = userIdTrimmed
    ? staffProfiles.find((s) => (s.userId || '').trim() === userIdTrimmed)
    : undefined;
  if (matchedById) {
    return isResignedOrEndedStaff(matchedById);
  }

  const userNameNorm = normalizeText(user.name);
  const matchedByName = userNameNorm
    ? staffProfiles.find((s) => normalizeText(s.fullName) === userNameNorm)
    : undefined;
  return matchedByName ? isResignedOrEndedStaff(matchedByName) : false;
};

export const filterActiveLoginUsers = <T extends LoginAccountCandidate>(
  users: T[],
  staffProfiles: Array<Pick<StaffProfile, 'userId' | 'fullName' | 'currentStatus'> & { status?: string }> = []
): T[] => users.filter((u) => !isUserAccountBlockedOrResigned(u, staffProfiles));

export interface InactiveStaffMatchers {
  ids: Set<string>;
  names: Set<string>;
}

export const getInactiveStaffMatchers = (
  profiles: StaffProfile[]
): InactiveStaffMatchers => {
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const s of profiles) {
    if (isResignedOrEndedStaff(s)) {
      if (s.userId) ids.add(s.userId.trim());
      if (s.fullName) names.add(s.fullName.trim().toLowerCase());
    }
  }
  return { ids, names };
};

export const isStaffNameInactive = (
  name: string | undefined | null,
  inactiveNames: Set<string>
): boolean => {
  const trimmed = (name || '').trim().toLowerCase();
  return Boolean(trimmed) && inactiveNames.has(trimmed);
};

export const filterActiveStaffDisplayName = (
  name: string | undefined | null,
  inactiveNames: Set<string>
): string => {
  const trimmed = (name || '').trim();
  if (!trimmed) return '';
  return isStaffNameInactive(trimmed, inactiveNames) ? '' : trimmed;
};

export const SUGGESTED_CLS_DEGREES: readonly string[] = [
  'Cử nhân Kỹ thuật Y học',
  'Cử nhân Xét nghiệm Y học',
  'Cử nhân Kỹ thuật Hình ảnh Y học',
  'Cử nhân Điều dưỡng',
  'Cao đẳng Kỹ thuật Y học',
  'Bác sĩ Đa khoa',
  'Bác sĩ CKI Chẩn đoán Hình ảnh',
  'Thạc sĩ Y Khoa',
  'Tiến sĩ Y Khoa',
];

/**
 * Trims, deduplicates (case-insensitive), and optionally appends a pending draft degree entry.
 */
export const normalizeDegreeList = (
  degrees: Array<string | null | undefined> = [],
  pendingDraft?: string | null
): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  const candidates = pendingDraft ? [...degrees, pendingDraft] : degrees;
  for (const raw of candidates) {
    const clean = (raw || '').trim().replace(/\s+/g, ' ');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
  }
  return result;
};

export const EMPLOYMENT_STATUS_OPTIONS: ReadonlyArray<{
  value: EmploymentStatus;
  label: string;
  editLabel: string;
}> = [
  { value: 'Đang làm việc', label: 'Đang làm việc', editLabel: '🟢 Đang làm việc bình thường' },
  { value: 'Đang thử việc', label: 'Đang thử việc', editLabel: '🔵 Đang trong thời gian thử việc' },
  { value: 'Part-time', label: 'Part-time (Bán thời gian)', editLabel: '🟡 Làm việc Part-time (Bán thời gian)' },
  { value: 'Nghỉ không lương', label: 'Nghỉ không lương', editLabel: '🟠 Tạm nghỉ không hưởng lương' },
  { value: 'Nghỉ thai sản', label: 'Nghỉ thai sản', editLabel: '🟣 Chế độ nghỉ thai sản' },
  { value: 'Đã nghỉ việc', label: 'Đã nghỉ việc', editLabel: '⚪ Đã kết thúc hợp đồng / Nghỉ việc' },
];

export const normalizeEmploymentStatus = (rawStatus?: string | null): EmploymentStatus => {
  const norm = normalizeText(rawStatus);
  if (!norm) return 'Đang làm việc';
  if (norm.includes('thu viec')) return 'Đang thử việc';
  if (
    norm.includes('part-time') ||
    norm.includes('part time') ||
    norm.includes('parttime') ||
    norm.includes('ban thoi gian')
  ) {
    return 'Part-time';
  }
  if (norm.includes('thai san')) return 'Nghỉ thai sản';
  if (norm.includes('khong luong') || norm.includes('khong huong luong')) return 'Nghỉ không lương';
  if (
    norm.includes('nghi viec') ||
    norm.includes('ket thuc hop dong') ||
    norm.includes('thoi viec') ||
    norm.includes('nghi huu')
  ) {
    return 'Đã nghỉ việc';
  }
  return 'Đang làm việc';
};

export interface StatusTransitionMeta {
  title: string;
  startLabel: string;
  endLabel: string;
  defaultEndText: string;
  notePlaceholder: string;
}

export const getStatusTransitionMeta = (status: EmploymentStatus): StatusTransitionMeta => {
  switch (status) {
    case 'Đã nghỉ việc':
      return {
        title: 'Thời gian nghỉ việc / kết thúc hợp đồng',
        startLabel: 'Ngày nghỉ việc / kết thúc HĐ',
        endLabel: 'Ngày hiệu lực kết thúc (tùy chọn)',
        defaultEndText: 'Đã kết thúc',
        notePlaceholder: 'VD: Kết thúc hợp đồng lao động / Đơn xin nghỉ việc...',
      };
    case 'Nghỉ thai sản':
      return {
        title: 'Thời gian nghỉ thai sản',
        startLabel: 'Từ ngày (bắt đầu nghỉ thai sản)',
        endLabel: 'Đến ngày (dự kiến đi làm lại)',
        defaultEndText: 'Hiện tại',
        notePlaceholder: 'VD: Nghỉ chế độ thai sản 6 tháng...',
      };
    case 'Nghỉ không lương':
      return {
        title: 'Thời gian nghỉ việc không hưởng lương',
        startLabel: 'Từ ngày (bắt đầu nghỉ không lương)',
        endLabel: 'Đến ngày (dự kiến kết thúc)',
        defaultEndText: 'Hiện tại',
        notePlaceholder: 'VD: Tạm nghỉ việc riêng không hưởng lương...',
      };
    case 'Đang thử việc':
      return {
        title: 'Thời gian thử việc',
        startLabel: 'Từ ngày (bắt đầu thử việc)',
        endLabel: 'Đến ngày (dự kiến kết thúc)',
        defaultEndText: 'Hiện tại',
        notePlaceholder: 'VD: Hợp đồng thử việc 02 tháng...',
      };
    case 'Part-time':
      return {
        title: 'Thời gian làm việc Part-time',
        startLabel: 'Từ ngày áp dụng Part-time',
        endLabel: 'Đến ngày (tùy chọn)',
        defaultEndText: 'Hiện tại',
        notePlaceholder: 'VD: Chuyển chế độ làm việc bán thời gian...',
      };
    default:
      return {
        title: 'Thời gian chuyển sang Đang làm việc',
        startLabel: 'Từ ngày hiệu lực',
        endLabel: 'Đến ngày (tùy chọn)',
        defaultEndText: 'Hiện tại',
        notePlaceholder: 'VD: Quay lại làm việc chính thức / Gia hạn hợp đồng...',
      };
  }
};

export const validateStatusTransitionDates = (
  startDateInput?: string | null,
  endDateInput?: string | null
): string | null => {
  const startRaw = (startDateInput || '').trim();
  if (!startRaw) {
    return 'Vui lòng nhập ngày bắt đầu áp dụng chế độ làm việc mới!';
  }
  const endRaw = (endDateInput || '').trim();
  if (!endRaw) return null;

  const startIso = toInputDateFormat(startRaw);
  const endIso = toInputDateFormat(endRaw);
  if (startIso && endIso && endIso < startIso) {
    return 'Ngày kết thúc không được nhỏ hơn ngày bắt đầu!';
  }
  return null;
};

const subtractOneDayISO = (isoDate: string): string => {
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return isoDate;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(dt.getTime())) return isoDate;
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
};

export const buildStatusTransitionHistory = (params: {
  existingHistory?: WorkStatusHistoryItem[];
  nextStatus: EmploymentStatus;
  departmentSection: string;
  room?: string;
  positionOrTitle?: string;
  startDateInput: string;
  endDateInput?: string;
  note?: string;
  updatedBy?: string;
  now?: Date;
}): WorkStatusHistoryItem[] => {
  const nowDate = params.now || new Date();
  const meta = getStatusTransitionMeta(params.nextStatus);
  const startVN = normalizeFlexibleDateVN(params.startDateInput) || formatDateVN(nowDate);
  const startISO = toInputDateFormat(params.startDateInput);
  const trimmedEnd = (params.endDateInput || '').trim();
  const resolvedEnd = trimmedEnd
    ? normalizeFlexibleDateVN(trimmedEnd) || trimmedEnd
    : meta.defaultEndText;

  const previousDayVN = startISO ? formatDateVN(subtractOneDayISO(startISO)) : startVN;

  const closedExisting = (params.existingHistory || []).map((item) => {
    const endTrimmed = (item.endDate || '').trim();
    if (endTrimmed && endTrimmed !== 'Hiện tại') {
      return item;
    }
    const itemStartISO = toInputDateFormat(item.startDate);
    let closedEndDate = startVN;
    if (startISO && itemStartISO && itemStartISO < startISO) {
      closedEndDate = previousDayVN;
    }
    return {
      ...item,
      endDate: closedEndDate,
    };
  });

  const statusOption = EMPLOYMENT_STATUS_OPTIONS.find((opt) => opt.value === params.nextStatus);
  const trimmedNote = (params.note || '').trim();

  const newEntry: WorkStatusHistoryItem = {
    id: `SH-${nowDate.getTime()}`,
    startDate: startVN,
    endDate: resolvedEnd,
    status: params.nextStatus,
    departmentSection: params.departmentSection,
    room: params.room,
    positionOrTitle: params.positionOrTitle,
    note: trimmedNote || `Chuyển chế độ: ${statusOption?.label || params.nextStatus}`,
    updatedBy: params.updatedBy,
    createdAt: nowDate.toLocaleDateString('vi-VN'),
  };

  return [newEntry, ...closedExisting];
};

