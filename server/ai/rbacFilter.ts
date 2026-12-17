import type {
  DepartmentUnit,
  EquipmentItem,
  ManagementTier,
  ParaclinicalRoom,
  StaffProfile,
  User,
  UserRole,
} from '../../src/types/hospital';
import {
  DEFAULT_TIER_PERMISSIONS,
  MANAGEMENT_TIER_META,
  isDepartmentInAccessScope,
  isEquipmentInAccessScope,
  isRoomInAccessScope,
  isStaffInAccessScope,
  normalizeRbacText,
  resolveEffectiveUserAccess,
  type EffectiveUserAccess,
} from '../../src/utils/rbac';

export interface AiActorScope {
  authenticated: boolean;
  channel: 'web' | 'telegram';
  isGroupChat: boolean;
  isUnverifiedTelegram: boolean;
  userId?: string;
  userName?: string;
  linkedStaffUserId?: string;
  tier: ManagementTier;
  tierLabel: string;
  scopeLabel: string;
  isSystemAdmin: boolean;
  isDepartmentWide: boolean;
  allowedDepartments: string[];
  allowedRooms: string[];
  effectiveAccess: EffectiveUserAccess | null;
}

export interface ActorScopeInput {
  channel: 'web' | 'telegram';
  userId?: string;
  userName?: string;
  linkedStaffUserId?: string;
  isVerifiedTelegram?: boolean;
  chatType?: string;
  users?: Partial<User>[];
  staffProfiles?: StaffProfile[];
  departments?: DepartmentUnit[];
  rooms?: ParaclinicalRoom[];
}

function isGroupChatType(chatType?: string): boolean {
  const lower = String(chatType || '').trim().toLowerCase();
  return lower === 'group' || lower === 'supergroup' || lower === 'channel';
}

export function extractArraysFromLiveContext(liveContext: any) {
  const rooms: ParaclinicalRoom[] = Array.isArray(liveContext?.rooms?.items)
    ? liveContext.rooms.items
    : Array.isArray(liveContext?.rooms)
      ? liveContext.rooms
      : [];
  const departments: DepartmentUnit[] = Array.isArray(liveContext?.rooms?.departments)
    ? liveContext.rooms.departments
    : Array.isArray(liveContext?.departments)
      ? liveContext.departments
      : [];
  const staffProfiles: StaffProfile[] = Array.isArray(liveContext?.staff?.items)
    ? liveContext.staff.items
    : Array.isArray(liveContext?.staffProfiles)
      ? liveContext.staffProfiles
      : [];
  const users: Partial<User>[] = Array.isArray(liveContext?.users) ? liveContext.users : [];
  const equipment: any[] = Array.isArray(liveContext?.equipment?.items)
    ? liveContext.equipment.items
    : Array.isArray(liveContext?.equipment)
      ? liveContext.equipment
      : [];
  const tasks: any[] = Array.isArray(liveContext?.tasks?.activeItems)
    ? liveContext.tasks.activeItems
    : Array.isArray(liveContext?.tasks)
      ? liveContext.tasks
      : [];
  const shifts: any[] = Array.isArray(liveContext?.shifts?.todayAndUpcoming)
    ? liveContext.shifts.todayAndUpcoming
    : Array.isArray(liveContext?.shifts)
      ? liveContext.shifts
      : [];
  const documents: any[] = Array.isArray(liveContext?.documents?.items)
    ? liveContext.documents.items
    : Array.isArray(liveContext?.documents)
      ? liveContext.documents
      : [];
  return { rooms, departments, staffProfiles, users, equipment, tasks, shifts, documents };
}

export function buildAiActorScopeFromInputs(input: ActorScopeInput): AiActorScope {
  const users = Array.isArray(input.users) ? input.users : [];
  const staffProfiles = Array.isArray(input.staffProfiles) ? input.staffProfiles : [];
  const departments = Array.isArray(input.departments) ? input.departments : [];
  const rooms = Array.isArray(input.rooms) ? input.rooms : [];
  const isGroup = isGroupChatType(input.chatType);

  if (input.channel === 'telegram' && !input.isVerifiedTelegram) {
    return {
      authenticated: false,
      channel: 'telegram',
      isGroupChat: isGroup,
      isUnverifiedTelegram: true,
      userId: undefined,
      userName: input.userName || 'Khách Telegram chưa xác thực',
      linkedStaffUserId: undefined,
      tier: 'staff',
      tierLabel: 'Chưa xác thực',
      scopeLabel:
        'Chưa xác thực — chỉ xem số liệu dịch vụ công khai (/tomtat) & SOP; khóa lịch nghỉ, chấm công & nhân sự (cần /xacthuc)',
      isSystemAdmin: false,
      isDepartmentWide: false,
      allowedDepartments: [],
      allowedRooms: [],
      effectiveAccess: null,
    };
  }

  let matchedUser: Partial<User> | undefined;
  if (input.userId) {
    matchedUser = users.find(
      (u) => u.id === input.userId || (u.linkedStaffUserId && u.linkedStaffUserId === input.userId)
    );
  }
  if (!matchedUser && input.linkedStaffUserId) {
    matchedUser = users.find(
      (u) => u.id === input.linkedStaffUserId || u.linkedStaffUserId === input.linkedStaffUserId
    );
  }
  if (!matchedUser && input.userName) {
    const targetNorm = normalizeRbacText(input.userName);
    matchedUser = users.find((u) => normalizeRbacText(u.name) === targetNorm);
  }

  if (!matchedUser && (input.userId || input.linkedStaffUserId)) {
    const matchedProfile = staffProfiles.find(
      (s) => s.userId === input.userId || s.userId === input.linkedStaffUserId
    );
    if (matchedProfile) {
      matchedUser = {
        id: matchedProfile.userId,
        name: matchedProfile.fullName,
        role: (matchedProfile.role as UserRole) || 'Staff',
        title: matchedProfile.title,
        department: matchedProfile.departmentSection,
        room: matchedProfile.room,
        managementLevel: matchedProfile.managementLevel,
        managedDepartments: matchedProfile.managedDepartments,
        managedRooms: matchedProfile.managedRooms,
        permissionOverrides: matchedProfile.permissionOverrides,
        linkedStaffUserId: matchedProfile.userId,
        status: 'Active',
      };
    }
  }

  if (!matchedUser && !input.userId) {
    return {
      authenticated: false,
      channel: input.channel,
      isGroupChat: isGroup,
      isUnverifiedTelegram: input.channel === 'telegram',
      tier: 'staff',
      tierLabel: MANAGEMENT_TIER_META.staff.label,
      scopeLabel: 'Chưa xác thực',
      isSystemAdmin: false,
      isDepartmentWide: false,
      allowedDepartments: [],
      allowedRooms: [],
      effectiveAccess: {
        userId: '',
        userName: '',
        tier: 'staff',
        tierLabel: MANAGEMENT_TIER_META.staff.label,
        shortTierLabel: MANAGEMENT_TIER_META.staff.shortLabel,
        scopeLabel: 'Chưa xác thực',
        isSystemAdmin: false,
        isDepartmentWide: false,
        allowedDepartments: [],
        allowedRooms: [],
        permissions: { ...DEFAULT_TIER_PERMISSIONS.staff },
      },
    };
  }

  const effectiveUser: Partial<User> = matchedUser || {
    id: input.userId,
    name: input.userName || input.userId,
    linkedStaffUserId: input.linkedStaffUserId,
    role: input.userId === 'USR-ADMIN' ? 'Admin' : 'Staff',
  };

  const access = resolveEffectiveUserAccess(effectiveUser, staffProfiles, departments, rooms);
  const linkedStaffId = effectiveUser.linkedStaffUserId || input.linkedStaffUserId || access.userId;

  return {
    authenticated: true,
    channel: input.channel,
    isGroupChat: isGroup,
    isUnverifiedTelegram: false,
    userId: access.userId,
    userName: access.userName,
    linkedStaffUserId: linkedStaffId,
    tier: access.tier,
    tierLabel: access.tierLabel,
    scopeLabel: isGroup ? `${access.scopeLabel} (Nhóm chat: ẩn chi tiết cá nhân)` : access.scopeLabel,
    isSystemAdmin: access.isSystemAdmin,
    isDepartmentWide: access.isDepartmentWide,
    allowedDepartments: access.allowedDepartments,
    allowedRooms: access.allowedRooms,
    effectiveAccess: access,
  };
}

function isSamePersonIdentity(
  scope: AiActorScope,
  candidate?: { userId?: string | null; id?: string | null; fullName?: string | null; name?: string | null } | null
): boolean {
  if (!candidate || !scope.authenticated) return false;
  const ids = [scope.userId, scope.linkedStaffUserId].filter(Boolean) as string[];
  const candId = String(candidate.userId || candidate.id || '').trim();
  if (candId && ids.includes(candId)) return true;

  const actorNameNorm = normalizeRbacText(scope.userName);
  const candNameNorm = normalizeRbacText(candidate.fullName || candidate.name);
  return Boolean(actorNameNorm && candNameNorm && actorNameNorm === candNameNorm);
}

/**
 * Checks whether the actor can inspect sensitive personal records (annual leave balances,
 * attendance cells, personal leave requests, HR details) of `targetStaff`.
 */
export function canActorViewStaffSensitiveRecord(
  scope: AiActorScope,
  targetStaff: {
    userId?: string | null;
    id?: string | null;
    fullName?: string | null;
    name?: string | null;
    userName?: string | null;
    departmentSection?: string | null;
    department?: string | null;
    room?: string | null;
    role?: string | null;
    managementLevel?: ManagementTier | null;
  },
  rooms: ParaclinicalRoom[] = []
): boolean {
  if (!scope.authenticated || scope.isUnverifiedTelegram) return false;
  if (scope.isGroupChat) return false;

  if (scope.isDepartmentWide) return true;

  const normalizedTarget = {
    userId: targetStaff.userId,
    id: targetStaff.id,
    fullName: targetStaff.fullName || targetStaff.userName,
    name: targetStaff.name || targetStaff.userName,
  };

  if (isSamePersonIdentity(scope, normalizedTarget)) return true;

  if (scope.tier === 'staff' || !scope.effectiveAccess) {
    return false;
  }

  return isStaffInAccessScope(
    scope.effectiveAccess,
    {
      userId: String(targetStaff.userId || targetStaff.id || ''),
      departmentSection: String(targetStaff.departmentSection || targetStaff.department || ''),
      room: targetStaff.room || '',
      role: (targetStaff.role as User['role']) || 'Staff',
      managementLevel: targetStaff.managementLevel || undefined,
    },
    rooms
  );
}

export function canActorViewEquipmentOrRoom(
  scope: AiActorScope,
  item: { room?: string | null; category?: string | null; departmentSection?: string | null },
  rooms: ParaclinicalRoom[] = [],
  departments: DepartmentUnit[] = []
): boolean {
  if (scope.isUnverifiedTelegram || !scope.authenticated) return false;
  if (scope.isDepartmentWide || scope.tier === 'staff') return true;
  if (!scope.effectiveAccess) return false;
  if (item.room || item.category) {
    return isEquipmentInAccessScope(
      scope.effectiveAccess,
      { room: item.room || '', category: (item.category as EquipmentItem['category']) || 'Khác' },
      rooms,
      departments
    );
  }
  if (item.departmentSection) {
    return isDepartmentInAccessScope(scope.effectiveAccess, item.departmentSection);
  }
  return false;
}

export function canActorViewTask(
  scope: AiActorScope,
  task: Record<string, any>,
  rooms: ParaclinicalRoom[] = []
): boolean {
  if (!scope.authenticated || scope.isUnverifiedTelegram) return false;
  if (scope.isGroupChat) return true;
  if (scope.isDepartmentWide) return true;

  const isOwnTask =
    (scope.userId && (task.assigneeId === scope.userId || task.creatorId === scope.userId)) ||
    (scope.linkedStaffUserId &&
      (task.assigneeId === scope.linkedStaffUserId || task.creatorId === scope.linkedStaffUserId)) ||
    (scope.userName &&
      (normalizeRbacText(task.assignee) === normalizeRbacText(scope.userName) ||
        normalizeRbacText(task.creatorName || task.creator) === normalizeRbacText(scope.userName)));
  if (isOwnTask) return true;

  if (scope.tier === 'staff') return false;
  if (!scope.effectiveAccess) return false;

  if (task.roomId || task.room) {
    const matchedRoom = rooms.find((r) => r.id === task.roomId);
    if (isRoomInAccessScope(scope.effectiveAccess, matchedRoom?.name || task.room, rooms)) return true;
  }
  if (task.level || task.department) {
    if (isDepartmentInAccessScope(scope.effectiveAccess, task.level || task.department)) return true;
  }
  return false;
}

/**
 * Produces an RBAC-sanitized copy of liveContext (supporting both nested structured `assistantEngine`
 * liveContext objects AND flat bucket objects) BEFORE building LLM prompts or deterministic answers.
 */
export function filterLiveContextByScope<T extends Record<string, any>>(
  liveContext: T,
  scope: AiActorScope
): T {
  if (!liveContext || typeof liveContext !== 'object') return liveContext;

  const { rooms, departments, staffProfiles } = extractArraysFromLiveContext(liveContext);

  // 1. Unverified Telegram sender: only aggregate dept reports + SOP/documents metadata + public announcements
  if (scope.isUnverifiedTelegram) {
    const docMeta = liveContext.documents && !Array.isArray(liveContext.documents)
      ? liveContext.documents
      : { totalCount: Array.isArray(liveContext.documents) ? liveContext.documents.length : 0, items: liveContext.documents || [] };
    return {
      ...liveContext,
      users: [],
      staff: { totalCount: staffProfiles.length, activeCount: 0, items: [], leaveRequests: [], pendingLeaveRequests: [], expiringCertificates: [] },
      staffProfiles: [],
      leaveRequests: [],
      staffLeaveSummaries: [],
      shifts: Array.isArray(liveContext.shifts) ? [] : { pendingSwapCount: 0, todayAndUpcoming: [] },
      workTaskRows: [],
      tasks: Array.isArray(liveContext.tasks) ? [] : { totalCount: 0, byStatus: {}, overdueCount: 0, activeItems: [] },
      training: { totalCount: 0, items: [] },
      trainingCourses: [],
      integrations: undefined,
      integrationEndpoints: [],
      integrationPayloads: [],
      auditAndNotifications: liveContext.auditAndNotifications
        ? { scheduledAlertRules: liveContext.auditAndNotifications.scheduledAlertRules || [] }
        : undefined,
      auditLogs: [],
      syncHistory: undefined,
      discussions: undefined,
      weeklyRoster: undefined,
      documents: docMeta,
      attendanceIntelligence: liveContext.attendanceIntelligence
        ? {
            year: liveContext.attendanceIntelligence.year,
            currentMonth: liveContext.attendanceIntelligence.currentMonth,
            periodStatuses: liveContext.attendanceIntelligence.periodStatuses || [],
            employees: [],
            askingStaffResolution: { asksForSelf: false, status: 'unmatched', matchMethod: 'unverified_telegram' },
            note: 'Tài khoản Telegram chưa xác thực (/xacthuc): ẩn toàn bộ dữ liệu nhân sự, chấm công & phép năm cá nhân.',
          }
        : undefined,
      callerIdentity: { asksForSelf: false, status: 'unmatched', matchMethod: 'unverified_telegram' },
      accessRestrictions: {
        isUnverifiedTelegram: true,
        isGroupChat: scope.isGroupChat,
        scopeTier: scope.tier,
        scopeLabel: scope.scopeLabel,
        isDepartmentWide: false,
        leavesRestricted: true,
        leavesScopedToPersonalOrUnit: false,
        shiftsRestricted: true,
        tasksRestricted: true,
        attendanceRestricted: true,
        staffProfilesRestricted: true,
        restrictionMessage:
          'Tài khoản Telegram chưa xác thực OTP (/xacthuc) nên không được phép xem lịch nghỉ phép, chấm công, lịch trực hoặc danh sách công việc.',
      },
    } as T;
  }

  const out: Record<string, any> = { ...liveContext };
  out.accessRestrictions = {
    isUnverifiedTelegram: false,
    isGroupChat: scope.isGroupChat,
    scopeTier: scope.tier,
    scopeLabel: scope.scopeLabel,
    isDepartmentWide: scope.isDepartmentWide,
    leavesRestricted: scope.isGroupChat,
    leavesScopedToPersonalOrUnit: !scope.isGroupChat && !scope.isDepartmentWide,
    shiftsRestricted: false,
    tasksRestricted: false,
    attendanceRestricted: scope.isGroupChat,
    staffProfilesRestricted: scope.isGroupChat,
    restrictionMessage: scope.isGroupChat
      ? 'Đang ở trong nhóm chat Telegram: ẩn lịch nghỉ phép, số dư phép năm và thông tin cá nhân từng người.'
      : !scope.isDepartmentWide
      ? `Bạn đang ở vai trò ${scope.tierLabel} (${scope.scopeLabel}): dữ liệu lịch nghỉ và nhân sự chỉ gồm phạm vi được phân công, không bao gồm toàn khoa.`
      : undefined,
  };

  // 2. System Admin only data (audit logs, integrations, sync history payloads)
  if (!scope.isSystemAdmin) {
    out.auditLogs = [];
    out.integrationEndpoints = [];
    out.integrationPayloads = [];
    out.integrations = undefined;
    out.syncHistory = undefined;
    if (liveContext.auditAndNotifications) {
      out.auditAndNotifications = {
        scheduledAlertRules: liveContext.auditAndNotifications.scheduledAlertRules || [],
        auditLogsRestricted: true,
      };
    }
  }

  // Strip secrets from users always & scope user list
  if (Array.isArray(liveContext.users)) {
    out.users = liveContext.users
      .filter((u: any) => {
        if (scope.isDepartmentWide && !scope.isGroupChat) return true;
        if (scope.isGroupChat) return isSamePersonIdentity(scope, u);
        return isSamePersonIdentity(scope, u) || canActorViewStaffSensitiveRecord(scope, u, rooms);
      })
      .map((u: any) => {
        const copy = { ...u };
        delete copy.password;
        return copy;
      });
  }

  // 3. Filter staff profiles + nested `liveContext.staff`
  const sanitizeStaffItem = (sp: any) => {
    const canSensitive = canActorViewStaffSensitiveRecord(scope, sp, rooms);
    if (canSensitive) return sp;
    return {
      userId: sp.userId,
      fullName: sp.fullName,
      role: sp.role,
      title: sp.title,
      departmentSection: sp.departmentSection,
      room: sp.room,
      workStatus: sp.workStatus || sp.currentStatus,
      currentStatus: sp.currentStatus,
      certificates: [],
    };
  };

  const filterLeaveObj = (lr: any) => {
    const target = staffProfiles.find((s) => s.userId === lr.userId) || {
      userId: lr.userId,
      fullName: lr.userName,
      departmentSection: lr.departmentSection || lr.department,
      room: lr.room,
    };
    return canActorViewStaffSensitiveRecord(scope, target, rooms);
  };

  if (Array.isArray(liveContext.staffProfiles)) {
    out.staffProfiles = liveContext.staffProfiles.map(sanitizeStaffItem);
  }
  if (Array.isArray(liveContext.leaveRequests)) {
    out.leaveRequests = liveContext.leaveRequests.filter(filterLeaveObj);
  }

  if (liveContext.staff && typeof liveContext.staff === 'object' && !Array.isArray(liveContext.staff)) {
    const rawLeaves = Array.isArray(liveContext.staff.leaveRequests)
      ? liveContext.staff.leaveRequests
      : [];
    const filteredLeaves = rawLeaves.filter(filterLeaveObj);
    const filteredPending = (Array.isArray(liveContext.staff.pendingLeaveRequests)
      ? liveContext.staff.pendingLeaveRequests
      : []
    ).filter(filterLeaveObj);
    const filteredExpCerts = (Array.isArray(liveContext.staff.expiringCertificates)
      ? liveContext.staff.expiringCertificates
      : []
    ).filter((c: any) =>
      canActorViewStaffSensitiveRecord(
        scope,
        { userId: c.userId, fullName: c.fullName || c.staffName, departmentSection: c.department, room: c.room },
        rooms
      )
    );

    out.staff = {
      ...liveContext.staff,
      items: Array.isArray(liveContext.staff.items)
        ? liveContext.staff.items.map(sanitizeStaffItem)
        : liveContext.staff.items,
      leaveRequests: filteredLeaves,
      pendingLeaveRequests: filteredPending,
      expiringCertificates: filteredExpCerts,
    };
  }

  // 4. Filter attendanceIntelligence
  if (liveContext.attendanceIntelligence && typeof liveContext.attendanceIntelligence === 'object') {
    const ai = liveContext.attendanceIntelligence;
    const filterEmp = (emp: any) =>
      canActorViewStaffSensitiveRecord(
        scope,
        {
          userId: emp.userId,
          fullName: emp.fullName || emp.userName,
          departmentSection: emp.department || emp.unitLabel,
          room: emp.room,
        },
        rooms
      );

    const visibleEmployees = Array.isArray(ai.employees) ? ai.employees.filter(filterEmp) : [];
    out.attendanceIntelligence = {
      ...ai,
      employees: visibleEmployees,
      pendingLeaveRequests: Array.isArray(ai.pendingLeaveRequests)
        ? ai.pendingLeaveRequests.filter(filterEmp)
        : ai.pendingLeaveRequests,
      rawLeaves: Array.isArray(ai.rawLeaves) ? ai.rawLeaves.filter(filterEmp) : ai.rawLeaves,
      todayOnLeave: scope.isGroupChat
        ? []
        : Array.isArray(ai.todayOnLeave)
          ? ai.todayOnLeave.filter(filterEmp)
          : ai.todayOnLeave,
      onLeaveTodayCount: Array.isArray(ai.todayOnLeave) ? ai.todayOnLeave.length : 0,
      rbacScopeApplied: scope.scopeLabel,
    };
  }

  // 5. Filter Tasks & Training
  if (Array.isArray(liveContext.tasks)) {
    out.tasks = liveContext.tasks.filter((t: any) => canActorViewTask(scope, t, rooms));
  } else if (liveContext.tasks && typeof liveContext.tasks === 'object') {
    const visibleActive = Array.isArray(liveContext.tasks.activeItems)
      ? liveContext.tasks.activeItems.filter((t: any) => canActorViewTask(scope, t, rooms))
      : [];
    out.tasks = {
      ...liveContext.tasks,
      activeItems: visibleActive,
      totalCount: visibleActive.length,
    };
  }

  const filterTrainingItem = (tc: any) => {
    if (scope.isDepartmentWide) return true;
    if (scope.isGroupChat) return false;
    if (scope.tier === 'staff') {
      const attendees: any[] = Array.isArray(tc.enrolledUsers)
        ? tc.enrolledUsers
        : Array.isArray(tc.attendees)
          ? tc.attendees
          : [];
      return attendees.some((u: any) => {
        if (typeof u === 'string') {
          return normalizeRbacText(u) === normalizeRbacText(scope.userName);
        }
        return (
          (scope.userId && (u.userId === scope.userId || u.id === scope.userId)) ||
          (scope.linkedStaffUserId && (u.userId === scope.linkedStaffUserId || u.id === scope.linkedStaffUserId)) ||
          (scope.userName && normalizeRbacText(u.name || u.fullName) === normalizeRbacText(scope.userName))
        );
      });
    }
    return true;
  };

  if (Array.isArray(liveContext.trainingCourses)) {
    out.trainingCourses = liveContext.trainingCourses.filter(filterTrainingItem);
  }
  if (liveContext.training && typeof liveContext.training === 'object' && Array.isArray(liveContext.training.items)) {
    const visibleTr = liveContext.training.items.filter(filterTrainingItem);
    out.training = { ...liveContext.training, items: visibleTr, totalCount: visibleTr.length };
  }

  // 6. Filter Equipment for section_head & room_head
  if (!scope.isDepartmentWide && (scope.tier === 'section_head' || scope.tier === 'room_head')) {
    if (Array.isArray(liveContext.equipment)) {
      out.equipment = liveContext.equipment.filter((eq: any) =>
        canActorViewEquipmentOrRoom(scope, eq, rooms, departments)
      );
    } else if (liveContext.equipment && typeof liveContext.equipment === 'object') {
      const visibleEq = Array.isArray(liveContext.equipment.items)
        ? liveContext.equipment.items.filter((eq: any) =>
            canActorViewEquipmentOrRoom(scope, eq, rooms, departments)
          )
        : [];
      const visibleAlerts = Array.isArray(liveContext.equipment.alertItems)
        ? liveContext.equipment.alertItems.filter((a: any) =>
            canActorViewEquipmentOrRoom(scope, a, rooms, departments)
          )
        : [];
      out.equipment = {
        ...liveContext.equipment,
        totalCount: visibleEq.length,
        items: visibleEq,
        alertItems: visibleAlerts,
      };
    }
  }

  return out as T;
}
