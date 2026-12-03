import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateBucketRbacPolicy,
  evaluateSessionValidity,
  getTokenRevocationKey,
  pruneRevocationState,
  type PgSessionPayload,
  type SessionRevocationState,
} from '../server/postgresSync';
import { resolveEffectiveUserAccess } from '../src/utils/rbac';
import type { DepartmentUnit, ParaclinicalRoom, StaffProfile, User } from '../src/types/hospital';

const departments: DepartmentUnit[] = [
  { id: 'DEPT-XN', name: 'Bộ phận Xét nghiệm', code: 'XN', description: 'Xét nghiệm' },
];

const rooms: ParaclinicalRoom[] = [
  {
    id: 'ROOM-SH',
    code: 'P.201',
    name: 'Phòng Sinh hóa',
    departmentSection: 'Bộ phận Xét nghiệm',
    floor: 'Tầng 2',
    status: 'Đang hoạt động',
    primaryEquipment: 'Cobas',
    managerInCharge: 'USR-TK',
    maxCapacityCasesPerDay: 200,
    currentDayCases: 0,
    utilizationRate: 50,
  },
];

const adminUser: User = {
  id: 'USR-ADMIN',
  name: 'Quản trị Hệ thống',
  email: 'admin@hospital.vn',
  role: 'Admin',
  department: 'Khoa Cận Lâm Sàng',
  title: 'Quản trị hệ thống',
  avatar: '',
  status: 'Active',
};

const deptHeadUser: User = {
  id: 'USR-TK',
  name: 'BS. Nguyễn Minh Khoa',
  email: 'tk@hospital.vn',
  role: 'Manager',
  department: 'Khoa Cận Lâm Sàng',
  title: 'Trưởng khoa',
  managementLevel: 'department_head',
  avatar: '',
  status: 'Active',
};

const staffUser: User = {
  id: 'USR-NV1',
  name: 'KTV. Nguyễn Văn An',
  email: 'an@hospital.vn',
  role: 'Staff',
  department: 'Bộ phận Xét nghiệm',
  room: 'Phòng Sinh hóa',
  title: 'Kỹ thuật viên',
  managementLevel: 'staff',
  avatar: '',
  status: 'Active',
};

const inactiveUser: User = {
  ...staffUser,
  id: 'USR-NV2',
  name: 'KTV. Trần Nghỉ',
  email: 'nghi@hospital.vn',
  status: 'Inactive',
};

const resignedUser: User = {
  ...staffUser,
  id: 'USR-NV3',
  name: 'KTV. Lê Đã Nghỉ',
  email: 'danghi@hospital.vn',
  status: 'Active',
};

const staffProfiles: StaffProfile[] = [
  {
    userId: 'USR-NV1',
    fullName: 'KTV. Nguyễn Văn An',
    role: 'Staff',
    departmentSection: 'Bộ phận Xét nghiệm',
    room: 'Phòng Sinh hóa',
    title: 'Kỹ thuật viên',
    specialty: 'Sinh hóa',
    experienceYears: 3,
    degrees: [],
    totalShiftsThisMonth: 0,
    leaveBalanceDays: 12,
    managementLevel: 'staff',
    currentStatus: 'Đang làm việc',
    certificates: [],
  },
  {
    userId: 'USR-NV3',
    fullName: 'KTV. Lê Đã Nghỉ',
    role: 'Staff',
    departmentSection: 'Bộ phận Xét nghiệm',
    room: 'Phòng Sinh hóa',
    title: 'Kỹ thuật viên',
    specialty: 'Sinh hóa',
    experienceYears: 2,
    degrees: [],
    totalShiftsThisMonth: 0,
    leaveBalanceDays: 0,
    managementLevel: 'staff',
    currentStatus: 'Đã nghỉ việc',
    certificates: [],
  },
];

const allUsers: User[] = [adminUser, deptHeadUser, staffUser, inactiveUser, resignedUser];
const allLoginRecords = allUsers.map((u) => ({ ...u })) as Parameters<typeof evaluateSessionValidity>[0]['users'];

describe('CRITICAL Group 1: Session Revocation & Active Account Validation', () => {
  const nowMs = 1_700_000_000_000;
  const emptyState: SessionRevocationState = { revokedJtis: {}, userMinIatMs: {} };

  it('cho phép phiên làm việc hợp lệ của nhân viên đang hoạt động', () => {
    const session: PgSessionPayload = {
      userId: 'USR-NV1',
      role: 'Staff',
      name: 'KTV. Nguyễn Văn An',
      iat: nowMs - 1000,
      exp: nowMs + 60_000,
      jti: 'jti-active-1',
    };
    const result = evaluateSessionValidity({
      token: 'tok-active-1',
      session,
      state: emptyState,
      users: allLoginRecords,
      usersExistInDb: true,
      staffProfiles,
      nowMs,
    });
    assert.equal(result.valid, true);
  });

  it('từ chối phiên của tài khoản đã bị đánh dấu Inactive', () => {
    const session: PgSessionPayload = {
      userId: 'USR-NV2',
      role: 'Staff',
      name: 'KTV. Trần Nghỉ',
      iat: nowMs - 1000,
      exp: nowMs + 60_000,
      jti: 'jti-inactive',
    };
    const result = evaluateSessionValidity({
      token: 'tok-inactive',
      session,
      state: emptyState,
      users: allLoginRecords,
      usersExistInDb: true,
      staffProfiles,
      nowMs,
    });
    assert.equal(result.valid, false);
  });

  it('từ chối phiên của nhân viên có hồ sơ Đã nghỉ việc ngay cả khi token chưa hết hạn', () => {
    const session: PgSessionPayload = {
      userId: 'USR-NV3',
      role: 'Staff',
      name: 'KTV. Lê Đã Nghỉ',
      iat: nowMs - 1000,
      exp: nowMs + 60_000,
      jti: 'jti-resigned',
    };
    const result = evaluateSessionValidity({
      token: 'tok-resigned',
      session,
      state: emptyState,
      users: allLoginRecords,
      usersExistInDb: true,
      staffProfiles,
      nowMs,
    });
    assert.equal(result.valid, false);
  });

  it('từ chối phiên của tài khoản đã bị xóa khỏi danh sách users', () => {
    const session: PgSessionPayload = {
      userId: 'USR-DELETED',
      role: 'Staff',
      name: 'Deleted User',
      iat: nowMs - 1000,
      exp: nowMs + 60_000,
      jti: 'jti-deleted',
    };
    const result = evaluateSessionValidity({
      token: 'tok-deleted',
      session,
      state: emptyState,
      users: allLoginRecords,
      usersExistInDb: true,
      staffProfiles,
      nowMs,
    });
    assert.equal(result.valid, false);
  });

  it('từ chối token đã đăng xuất (/api/auth/logout) dù chưa hết hạn 30 ngày', () => {
    const session: PgSessionPayload = {
      userId: 'USR-NV1',
      role: 'Staff',
      name: 'KTV. Nguyễn Văn An',
      iat: nowMs - 1000,
      exp: nowMs + 60_000,
      jti: 'jti-logged-out',
    };
    const state: SessionRevocationState = {
      revokedJtis: { [getTokenRevocationKey(session, 'tok-out')]: nowMs + 60_000 },
      userMinIatMs: {},
    };
    const result = evaluateSessionValidity({
      token: 'tok-out',
      session,
      state,
      users: allLoginRecords,
      usersExistInDb: true,
      staffProfiles,
      nowMs,
    });
    assert.equal(result.valid, false);
  });

  it('từ chối token cũ sau khi đổi hoặc đặt lại mật khẩu, nhưng chấp nhận token mới sau mốc thu hồi', () => {
    const cutoff = nowMs;
    const state: SessionRevocationState = {
      revokedJtis: {},
      userMinIatMs: { 'USR-NV1': cutoff },
    };
    const oldSession: PgSessionPayload = {
      userId: 'USR-NV1',
      role: 'Staff',
      name: 'KTV. Nguyễn Văn An',
      iat: cutoff - 1,
      exp: nowMs + 60_000,
      jti: 'jti-old',
    };
    const rotatedSession: PgSessionPayload = {
      ...oldSession,
      iat: cutoff,
      jti: 'jti-new',
    };

    const oldCheck = evaluateSessionValidity({
      token: 'tok-old',
      session: oldSession,
      state,
      users: allLoginRecords,
      usersExistInDb: true,
      staffProfiles,
      nowMs,
    });
    assert.equal(oldCheck.valid, false);

    const newCheck = evaluateSessionValidity({
      token: 'tok-new',
      session: rotatedSession,
      state,
      users: allLoginRecords,
      usersExistInDb: true,
      staffProfiles,
      nowMs,
    });
    assert.equal(newCheck.valid, true);
  });

  it('dọn sạch các jti hết hạn trong pruneRevocationState mà vẫn giữ userMinIatMs', () => {
    const cleaned = pruneRevocationState(
      {
        revokedJtis: { expired: nowMs - 100, active: nowMs + 5000 },
        userMinIatMs: { 'USR-NV1': nowMs - 50 },
      },
      nowMs
    );
    assert.equal(cleaned.revokedJtis.expired, undefined);
    assert.equal(cleaned.revokedJtis.active, nowMs + 5000);
    assert.equal(cleaned.userMinIatMs['USR-NV1'], nowMs - 50);
  });
});

describe('CRITICAL Group 1: Server-Side Bucket RBAC Policy', () => {
  const staffAccess = resolveEffectiveUserAccess(staffUser, staffProfiles, departments, rooms);
  const deptHeadAccess = resolveEffectiveUserAccess(deptHeadUser, staffProfiles, departments, rooms);
  const adminAccess = resolveEffectiveUserAccess(adminUser, staffProfiles, departments, rooms);

  it('chặn Staff sửa cấu hình hệ thống trong settings nhưng vẫn cho phép đổi theme hoặc trí nhớ AI', () => {
    const prevSettings = [
      {
        googleSheetUrl: 'https://docs.google.com/spreadsheets/d/abc',
        hospitalName: 'BV Sông Thương',
        theme: 'light',
        aiWebSearchEnabled: true,
        assistantMemories: [],
        telegramBotToken: 'secret-tg-token',
      },
    ];

    const blockedSheetChange = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'settings',
      prevItems: prevSettings,
      safeItems: [
        {
          googleSheetUrl: 'https://evil.example/sheet',
          hospitalName: 'BV Sông Thương',
          theme: 'light',
          hasTelegramBotToken: true,
          telegramBotTokenHint: '••••oken',
        },
      ],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(blockedSheetChange.allowed, false);

    const allowedThemeToggle = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'settings',
      prevItems: prevSettings,
      safeItems: [
        {
          googleSheetUrl: 'https://docs.google.com/spreadsheets/d/abc',
          hospitalName: 'BV Sông Thương',
          theme: 'dark',
          aiWebSearchEnabled: false,
          assistantMemories: [{ id: 'M1', content: 'Nhớ lịch trực', category: 'fact' }],
          hasTelegramBotToken: true,
          telegramBotTokenHint: '••••oken',
        },
      ],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(allowedThemeToggle.allowed, true);

    const allowedDeptHeadSheet = evaluateBucketRbacPolicy({
      sessionUserId: deptHeadUser.id,
      actorAccess: deptHeadAccess,
      matchedDbUser: deptHeadUser,
      bucketKey: 'settings',
      prevItems: prevSettings,
      safeItems: [{ ...prevSettings[0], googleSheetUrl: 'https://docs.google.com/spreadsheets/d/new' }],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(allowedDeptHeadSheet.allowed, true);
  });

  it('chặn Staff tự duyệt hoặc sửa/xóa đơn nghỉ phép của người khác; cho phép tạo đơn Chờ duyệt của chính mình', () => {
    const existingLeaves = [
      { id: 'LR-1', userId: 'USR-NV1', status: 'Chờ duyệt', reason: 'Việc gia đình' },
      { id: 'LR-OTHER', userId: 'USR-TK', status: 'Chờ duyệt', reason: 'Công tác' },
    ];

    const selfApproveBlocked = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'leave_requests',
      prevItems: existingLeaves,
      safeItems: [
        { id: 'LR-1', userId: 'USR-NV1', status: 'Đã phê duyệt', approvedBy: 'Tự duyệt', reason: 'Việc gia đình' },
        existingLeaves[1],
      ],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(selfApproveBlocked.allowed, false);

    const otherLeaveDeleteBlocked = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'leave_requests',
      prevItems: existingLeaves,
      safeItems: [existingLeaves[0]],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(otherLeaveDeleteBlocked.allowed, false);

    const ownCreateAllowed = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'leave_requests',
      prevItems: existingLeaves,
      safeItems: [
        { id: 'LR-NEW', userId: 'USR-NV1', status: 'Chờ duyệt', reason: 'Nghỉ phép' },
        ...existingLeaves,
      ],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(ownCreateAllowed.allowed, true);

    const deptHeadApproveAllowed = evaluateBucketRbacPolicy({
      sessionUserId: deptHeadUser.id,
      actorAccess: deptHeadAccess,
      matchedDbUser: deptHeadUser,
      bucketKey: 'leave_requests',
      prevItems: existingLeaves,
      safeItems: [
        { id: 'LR-1', userId: 'USR-NV1', status: 'Đã phê duyệt', approvedBy: deptHeadUser.name },
        existingLeaves[1],
      ],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(deptHeadApproveAllowed.allowed, true);
  });

  it('chặn Staff xóa hoặc sửa nhật ký audit_logs nhưng vẫn cho phép ghi bổ sung nhật ký mới', () => {
    const prevLogs = [
      { id: 'AUD-2', action: 'B' },
      { id: 'AUD-1', action: 'A' },
    ];

    const clearBlocked = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'audit_logs',
      prevItems: prevLogs,
      safeItems: [],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(clearBlocked.allowed, false);

    const tamperBlocked = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'audit_logs',
      prevItems: prevLogs,
      safeItems: [{ id: 'AUD-2', action: 'TAMPERED' }, prevLogs[1]],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(tamperBlocked.allowed, false);

    const appendAllowed = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'audit_logs',
      prevItems: prevLogs,
      safeItems: [{ id: 'AUD-3', action: 'C' }, ...prevLogs],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(appendAllowed.allowed, true);

    const adminClearAllowed = evaluateBucketRbacPolicy({
      sessionUserId: adminUser.id,
      actorAccess: adminAccess,
      matchedDbUser: adminUser,
      bucketKey: 'audit_logs',
      prevItems: prevLogs,
      safeItems: [],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(adminClearAllowed.allowed, true);
  });

  it('chặn Staff xóa sync_history hoặc sửa integration_endpoints / integration_payloads', () => {
    const prevSync = [{ id: 'SYNC-1', status: 'success' }];
    const syncDeleteBlocked = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'sync_history',
      prevItems: prevSync,
      safeItems: [],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(syncDeleteBlocked.allowed, false);

    const integrationBlocked = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'integration_endpoints',
      prevItems: [{ id: 'EP-1', url: 'https://his.local' }],
      safeItems: [{ id: 'EP-1', url: 'https://attacker.example' }],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(integrationBlocked.allowed, false);
  });
});
