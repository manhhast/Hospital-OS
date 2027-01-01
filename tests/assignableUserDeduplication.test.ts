import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  deduplicateAssignableUsers,
  normalizeExactVietnameseName,
} from '../src/utils/entityLinking';
import type { StaffProfile, User } from '../src/types/hospital';

const makeUser = (overrides: Partial<User> & { id: string; name: string }): User => ({
  email: `${overrides.id.toLowerCase()}@hospital.vn`,
  role: 'Staff',
  title: 'Nhân viên',
  department: 'Bộ phận Siêu Âm',
  avatar: '',
  status: 'Active',
  ...overrides,
});

const makeProfile = (
  overrides: Partial<StaffProfile> & { userId: string; fullName: string }
): StaffProfile =>
  ({
    title: 'Nhân viên',
    role: 'Staff',
    departmentSection: 'Bộ phận Siêu Âm',
    room: 'Phòng Siêu âm',
    degrees: [],
    certificates: [],
    totalShiftsThisMonth: 0,
    leaveBalanceDays: 12,
    currentStatus: 'Đang làm việc',
    statusHistory: [],
    ...overrides,
  }) as StaffProfile;

describe('normalizeExactVietnameseName', () => {
  it('normalizes NFC/NFD, casing, and extra whitespace while preserving tone marks', () => {
    const nfd = 'Nguyễn Lan Anh'.normalize('NFD');
    assert.equal(normalizeExactVietnameseName(nfd), normalizeExactVietnameseName('  nguyễn   Lan Anh '));
    assert.notEqual(
      normalizeExactVietnameseName('Nguyễn Minh Anh'),
      normalizeExactVietnameseName('Nguyễn Minh Ánh')
    );
  });
});

describe('deduplicateAssignableUsers', () => {
  it('removes duplicate records with same name/title and differing synthetic IDs/emails', () => {
    const users: User[] = [
      makeUser({
        id: 'USR-OLD-1',
        name: 'Nguyễn Lan Anh',
        title: 'Nhân viên',
        room: '',
      }),
      makeUser({
        id: 'NV-101',
        name: 'Nguyễn Thị Tuyên (SA)',
        title: 'Y sĩ',
        room: 'Phòng Siêu âm',
      }),
      makeUser({
        id: 'NV-102',
        name: 'Nguyễn Thị Anh',
        title: 'Hỗ trợ máy bác sĩ',
        room: 'Phòng Siêu âm',
      }),
      makeUser({
        id: 'NV-101-DUP',
        name: 'Nguyễn Thị Tuyên (SA)'.normalize('NFD'),
        title: 'Y sĩ',
        room: '',
      }),
      makeUser({
        id: 'NV-100',
        name: 'Nguyễn Lan Anh',
        title: 'Nhân viên',
        room: 'Phòng Siêu âm',
        phone: '0988123456',
      }),
    ];

    const profiles: StaffProfile[] = [
      makeProfile({ userId: 'NV-100', fullName: 'Nguyễn Lan Anh', title: 'Nhân viên' }),
      makeProfile({ userId: 'NV-101', fullName: 'Nguyễn Thị Tuyên (SA)', title: 'Y sĩ' }),
      makeProfile({ userId: 'NV-102', fullName: 'Nguyễn Thị Anh', title: 'Hỗ trợ máy bác sĩ' }),
    ];

    const result = deduplicateAssignableUsers(users, profiles);
    assert.equal(result.length, 3);
    assert.deepEqual(
      result.map((u) => u.id),
      ['NV-101', 'NV-102', 'NV-100']
    );
  });

  it('prefers clinical StaffProfile over Admin wrapper linked via linkedStaffUserId', () => {
    const users: User[] = [
      makeUser({
        id: 'USR-ADMIN',
        name: 'Quản trị viên Hệ thống',
        role: 'Admin',
        title: 'Quản trị ứng dụng',
        email: 'admin@hospital.vn',
        linkedStaffUserId: 'NV-028',
      }),
      makeUser({
        id: 'NV-028',
        name: 'Nguyễn Đức Vạn',
        role: 'Manager',
        title: 'Trưởng khoa',
        department: 'Chụp X-Quang/CT/MRI',
        room: 'Phòng X-quang KTS',
      }),
    ];
    const profiles = [makeProfile({ userId: 'NV-028', fullName: 'Nguyễn Đức Vạn', title: 'Trưởng khoa' })];

    const result = deduplicateAssignableUsers(users, profiles);
    assert.equal(result.length, 1);
    assert.equal(result[0].id, 'NV-028');
  });

  it('keeps distinct Vietnamese names differing only by tone marks', () => {
    const users: User[] = [
      makeUser({ id: 'NV-1', name: 'Nguyễn Minh Anh', room: 'Phòng Siêu âm' }),
      makeUser({ id: 'NV-2', name: 'Nguyễn Minh Ánh', room: 'Phòng Siêu âm' }),
    ];
    const result = deduplicateAssignableUsers(users);
    assert.equal(result.length, 2);
  });

  it('keeps two employees with identical name/title when they have conflicting real phone or email', () => {
    const users: User[] = [
      makeUser({
        id: 'NV-1',
        name: 'Nguyễn Thị Hoa',
        email: 'hoa.a@gmail.com',
        phone: '0911111111',
      }),
      makeUser({
        id: 'NV-2',
        name: 'Nguyễn Thị Hoa',
        email: 'hoa.b@gmail.com',
        phone: '0922222222',
      }),
    ];
    const result = deduplicateAssignableUsers(users);
    assert.equal(result.length, 2);
  });
});
