import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateBucketRbacPolicy,
  evaluateFileBlobAccessPolicy,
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
  title: 'Kỹ thuật viên',
  managementLevel: 'staff',
  avatar: '',
  status: 'Active',
};

const otherStaffUser: User = {
  id: 'USR-NV2',
  name: 'KTV. Trần Thị Bình',
  email: 'binh@hospital.vn',
  role: 'Staff',
  department: 'Bộ phận Xét nghiệm',
  title: 'Kỹ thuật viên',
  managementLevel: 'staff',
  avatar: '',
  status: 'Active',
};

const staffProfiles: StaffProfile[] = [
  {
    userId: deptHeadUser.id,
    fullName: deptHeadUser.name,
    role: 'Manager',
    departmentSection: 'Khoa Cận Lâm Sàng',
    title: 'Trưởng khoa',
    specialty: 'Quản lý',
    experienceYears: 10,
    degrees: [],
    totalShiftsThisMonth: 0,
    leaveBalanceDays: 12,
    managementLevel: 'department_head',
    currentStatus: 'Đang làm việc',
    certificates: [],
  },
  {
    userId: staffUser.id,
    fullName: staffUser.name,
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
    userId: otherStaffUser.id,
    fullName: otherStaffUser.name,
    role: 'Staff',
    departmentSection: 'Bộ phận Xét nghiệm',
    room: 'Phòng Sinh hóa',
    title: 'Kỹ thuật viên',
    specialty: 'Sinh hóa',
    experienceYears: 2,
    degrees: [],
    totalShiftsThisMonth: 0,
    leaveBalanceDays: 12,
    managementLevel: 'staff',
    currentStatus: 'Đang làm việc',
    certificates: [],
  },
];

const allUsers = [adminUser, deptHeadUser, staffUser, otherStaffUser];
const staffAccess = resolveEffectiveUserAccess(staffUser, staffProfiles, departments, rooms);
const deptHeadAccess = resolveEffectiveUserAccess(deptHeadUser, staffProfiles, departments, rooms);

describe('Phase 1 RBAC hardening — extended bucket policies (H3)', () => {
  it('chặn Staff sửa/xóa announcements, documents, training_courses, equipment_duration_defaults; cho phép Trưởng khoa', () => {
    for (const bucketKey of [
      'announcements',
      'documents',
      'training_courses',
      'equipment_duration_defaults',
    ]) {
      const prevItems = [{ id: `${bucketKey}-1`, title: 'Bản gốc' }];
      const staffBlocked = evaluateBucketRbacPolicy({
        sessionUserId: staffUser.id,
        actorAccess: staffAccess,
        matchedDbUser: staffUser,
        bucketKey,
        prevItems,
        safeItems: [{ id: `${bucketKey}-1`, title: 'Đã bị sửa trái phép' }],
        usersExistInDb: true,
        users: allUsers,
        staffProfiles,
        departments,
        rooms,
      });
      assert.equal(staffBlocked.allowed, false, `Staff must be blocked from mutating ${bucketKey}`);

      const staffDeleteBlocked = evaluateBucketRbacPolicy({
        sessionUserId: staffUser.id,
        actorAccess: staffAccess,
        matchedDbUser: staffUser,
        bucketKey,
        prevItems,
        safeItems: [],
        usersExistInDb: true,
        users: allUsers,
        staffProfiles,
        departments,
        rooms,
      });
      assert.equal(staffDeleteBlocked.allowed, false, `Staff must be blocked from deleting ${bucketKey}`);

      const deptHeadAllowed = evaluateBucketRbacPolicy({
        sessionUserId: deptHeadUser.id,
        actorAccess: deptHeadAccess,
        matchedDbUser: deptHeadUser,
        bucketKey,
        prevItems,
        safeItems: [{ id: `${bucketKey}-1`, title: 'Cập nhật hợp lệ bởi Trưởng khoa' }],
        usersExistInDb: true,
        users: allUsers,
        staffProfiles,
        departments,
        rooms,
      });
      assert.equal(deptHeadAllowed.allowed, true, `Department head must be allowed on ${bucketKey}`);
    }
  });

  it('bảo vệ messages: chặn mạo danh gửi/sửa/xóa tin nhắn người khác, cho phép gửi tin của mình & thả cảm xúc', () => {
    const prevMsgs = [
      { id: 'MSG-1', senderId: otherStaffUser.id, senderName: otherStaffUser.name, content: 'Nội dung gốc', reactions: [] },
    ];

    const impersonate = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'messages',
      prevItems: prevMsgs,
      safeItems: [...prevMsgs, { id: 'MSG-2', senderId: otherStaffUser.id, content: 'Giả mạo' }],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(impersonate.allowed, false);

    const tamper = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'messages',
      prevItems: prevMsgs,
      safeItems: [{ ...prevMsgs[0], content: 'Sửa lén' }],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(tamper.allowed, false);

    const reactAllowed = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'messages',
      prevItems: prevMsgs,
      safeItems: [{ ...prevMsgs[0], reactions: ['👍'] }],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(reactAllowed.allowed, true);

    const sendOwnAllowed = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'messages',
      prevItems: prevMsgs,
      safeItems: [...prevMsgs, { id: 'MSG-3', senderId: staffUser.id, content: 'Tin nhắn hợp lệ' }],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(sendOwnAllowed.allowed, true);
  });

  it('bảo vệ tasks & notifications & shifts: chặn xóa/sửa bản ghi người khác, cho phép thao tác cá nhân hợp lệ', () => {
    const prevTasks = [
      { id: 'T-1', creatorId: deptHeadUser.id, assigneeId: otherStaffUser.id, title: 'Việc của Bình', status: 'Todo' },
      { id: 'T-2', creatorId: deptHeadUser.id, assigneeId: staffUser.id, title: 'Việc của An', status: 'Todo' },
    ];

    const editOtherTask = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'tasks',
      prevItems: prevTasks,
      safeItems: [{ ...prevTasks[0], status: 'Done' }, prevTasks[1]],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(editOtherTask.allowed, false);

    const editOwnTask = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'tasks',
      prevItems: prevTasks,
      safeItems: [prevTasks[0], { ...prevTasks[1], status: 'Done' }],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(editOwnTask.allowed, true);

    const prevNotes = [
      { id: 'N-1', userId: otherStaffUser.id, title: 'TB của Bình', isRead: false },
    ];
    const deleteOtherNote = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'notifications',
      prevItems: prevNotes,
      safeItems: [],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(deleteOtherNote.allowed, false);

    const markReadAllowed = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'notifications',
      prevItems: prevNotes,
      safeItems: [{ ...prevNotes[0], isRead: true }],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(markReadAllowed.allowed, true);

    const prevShifts = [
      { id: 'SH-1', userId: otherStaffUser.id, date: '2027-01-05', shift: 'Trực đêm' },
    ];
    const deleteOtherShift = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'shifts',
      prevItems: prevShifts,
      safeItems: [],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(deleteOtherShift.allowed, false);

    const swapReqAllowed = evaluateBucketRbacPolicy({
      sessionUserId: staffUser.id,
      actorAccess: staffAccess,
      matchedDbUser: staffUser,
      bucketKey: 'shifts',
      prevItems: prevShifts,
      safeItems: [{ ...prevShifts[0], swapRequest: true, swapWithUserId: staffUser.id }],
      usersExistInDb: true,
      users: allUsers,
      staffProfiles,
      departments,
      rooms,
    });
    assert.equal(swapReqAllowed.allowed, true);
  });
});

describe('Phase 1 file blob access control (H4)', () => {
  it('chặn Staff tải tệp certificates/private của người khác, cho phép chủ sở hữu và Admin/Trưởng khoa', () => {
    const blocked = evaluateFileBlobAccessPolicy({
      scope: 'certificates',
      uploaderId: 'USR-NV2',
      actorUserId: 'USR-NV1',
      actorStatus: 'Active',
      actorIsSystemAdmin: false,
      actorIsDepartmentWide: false,
    });
    assert.equal(blocked.allowed, false);
    if (!blocked.allowed) assert.equal(blocked.status, 403);

    const ownerAllowed = evaluateFileBlobAccessPolicy({
      scope: 'certificates',
      uploaderId: 'USR-NV1',
      actorUserId: 'USR-NV1',
      actorStatus: 'Active',
      actorIsSystemAdmin: false,
      actorIsDepartmentWide: false,
    });
    assert.equal(ownerAllowed.allowed, true);

    const deptHeadAllowed = evaluateFileBlobAccessPolicy({
      scope: 'certificates',
      uploaderId: 'USR-NV2',
      actorUserId: 'USR-TK',
      actorStatus: 'Active',
      actorIsSystemAdmin: false,
      actorIsDepartmentWide: true,
    });
    assert.equal(deptHeadAllowed.allowed, true);

    const inactiveBlocked = evaluateFileBlobAccessPolicy({
      scope: 'chat',
      uploaderId: 'USR-NV1',
      actorUserId: 'USR-NV1',
      actorStatus: 'Inactive',
      actorIsSystemAdmin: false,
      actorIsDepartmentWide: false,
    });
    assert.equal(inactiveBlocked.allowed, false);

    const chatAllowed = evaluateFileBlobAccessPolicy({
      scope: 'chat',
      uploaderId: 'USR-NV2',
      actorUserId: 'USR-NV1',
      actorStatus: 'Active',
      actorIsSystemAdmin: false,
      actorIsDepartmentWide: false,
    });
    assert.equal(chatAllowed.allowed, true);
  });
});
