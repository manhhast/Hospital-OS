import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AUTH_EVENT_STORAGE_KEY,
  ACTIVE_MODULE_SESSION_KEY,
  LOCAL_UNLOCK_GUARD_KEY,
  SCREEN_LOCK_STORAGE_KEY,
  TAB_UNLOCK_SESSION_KEY,
  broadcastAuthSyncEvent,
  clearLocalUnlockGuard,
  clearPendingActiveModule,
  clearPersistedScreenLock,
  clearTabSessionUnlocked,
  computeProgressiveUnlockCooldown,
  computeRemainingIdleMs,
  hasTabSessionUnlocked,
  markTabSessionUnlocked,
  normalizeAutoLockIdleSetting,
  readLocalAutoLockIdleSetting,
  readLocalUnlockGuard,
  readPendingActiveModule,
  readPersistedScreenLock,
  readSharedLastActivityAtMs,
  resolveEffectiveAutoLockIdleSetting,
  savePendingActiveModule,
  writeLocalAutoLockIdleSetting,
  writeLocalUnlockGuard,
  writePersistedScreenLock,
  writeSharedLastActivityAtMs,
  type StorageLike,
} from '../src/utils/screenLockSync';
import {
  computeUnlockFailureTransition,
  evaluateUnlockAttemptPolicy,
  getActiveSessionLock,
  pruneSessionLockState,
  resolveSessionSid,
  validatePreferenceValue,
  type SessionLockState,
} from '../server/postgresSync';

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
  };
}

describe('Screen Lock Persistence & Tamper Resistance (F5 / Tab Reopen)', () => {
  it('duy trì trạng thái khóa qua refresh (F5) và không lưu mật khẩu/PIN trong storage', () => {
    const local = createMemoryStorage();
    const lockedAtMs = 1797000000000;

    const written = writePersistedScreenLock(
      {
        locked: true,
        mode: 'server',
        userId: 'USR-BS01',
        userName: 'Nguyễn Văn A',
        userRole: 'Manager',
        userTitle: 'Phó khoa',
        userDepartment: 'Khoa Cận Lâm Sàng',
        lockedAtMs,
        failedAttempts: 2,
        lockoutUntilMs: 0,
      },
      local
    );

    assert.equal(written.locked, true);
    assert.equal(written.userId, 'USR-BS01');
    const raw = local.getItem(SCREEN_LOCK_STORAGE_KEY);
    assert.ok(raw, 'Phải ghi bản ghi khóa vào storage');
    assert.equal(raw.toLowerCase().includes('password'), false);

    // Giả lập F5 / mở tab mới đọc lại storage
    const restored = readPersistedScreenLock(local);
    assert.ok(restored);
    assert.equal(restored.locked, true);
    assert.equal(restored.userId, 'USR-BS01');
    assert.equal(restored.mode, 'server');
    assert.equal(restored.lockedAtMs, lockedAtMs);
    assert.equal(restored.failedAttempts, 2);
  });

  it('từ chối (fail-closed) nếu người dùng chỉnh sửa thủ công bản ghi khóa trong DevTools', () => {
    const local = createMemoryStorage();
    writePersistedScreenLock(
      {
        locked: true,
        mode: 'local',
        userId: 'USR-01',
        lockedAtMs: 1797000000000,
        failedAttempts: 0,
        lockoutUntilMs: 0,
      },
      local
    );

    const original = JSON.parse(local.getItem(SCREEN_LOCK_STORAGE_KEY)!) as Record<string, unknown>;

    // Trường hợp 1: Sửa locked: true -> false
    local.setItem(SCREEN_LOCK_STORAGE_KEY, JSON.stringify({ ...original, locked: false }));
    assert.equal(readPersistedScreenLock(local), null);

    // Trường hợp 2: Sửa userId sang tài khoản khác
    local.setItem(SCREEN_LOCK_STORAGE_KEY, JSON.stringify({ ...original, userId: 'USR-ADMIN' }));
    assert.equal(readPersistedScreenLock(local), null);

    // Trường hợp 3: Xóa lockoutUntilMs khi đang bị cooldown
    writePersistedScreenLock(
      {
        locked: true,
        mode: 'local',
        userId: 'USR-01',
        lockedAtMs: 1797000000000,
        failedAttempts: 5,
        lockoutUntilMs: 1797000030000,
      },
      local
    );
    const cooldownRec = JSON.parse(local.getItem(SCREEN_LOCK_STORAGE_KEY)!) as Record<string, unknown>;
    local.setItem(SCREEN_LOCK_STORAGE_KEY, JSON.stringify({ ...cooldownRec, lockoutUntilMs: 0 }));
    assert.equal(readPersistedScreenLock(local), null);

    // Xóa sạch sau khi mở khóa hoặc đăng xuất
    clearPersistedScreenLock(local);
    assert.equal(local.getItem(SCREEN_LOCK_STORAGE_KEY), null);
  });
});

describe('Progressive Unlock Cooldown & Brute-Force Protection (Client & Server)', () => {
  it('áp dụng ngưỡng khóa tạm lũy tiến: 1-4 cảnh báo, 5 khóa 30s, 8 khóa 120s, 10 thu hồi phiên', () => {
    const t0 = 1797000000000;

    // Lần 1 -> 4: warn
    for (let i = 0; i < 4; i++) {
      const clientRes = computeProgressiveUnlockCooldown(i, t0);
      const serverRes = computeUnlockFailureTransition(i, t0);
      assert.equal(clientRes.action, 'warn');
      assert.equal(serverRes.action, 'warn');
      assert.equal(clientRes.failedAttempts, i + 1);
      assert.equal(serverRes.failedAttempts, i + 1);
      assert.equal(clientRes.remainingBeforeCooldown, 5 - (i + 1));
    }

    // Lần 5: cooldown 30s
    const c5 = computeProgressiveUnlockCooldown(4, t0);
    const s5 = computeUnlockFailureTransition(4, t0);
    assert.equal(c5.action, 'cooldown');
    assert.equal(s5.action, 'cooldown');
    assert.equal(c5.retryAfterSeconds, 30);
    assert.equal(s5.retryAfterSeconds, 30);
    assert.equal(c5.lockoutUntilMs, t0 + 30_000);
    assert.equal(s5.lockoutUntilMs, t0 + 30_000);

    // Lần 8: cooldown 120s
    const c8 = computeProgressiveUnlockCooldown(7, t0);
    const s8 = computeUnlockFailureTransition(7, t0);
    assert.equal(c8.action, 'cooldown');
    assert.equal(s8.action, 'cooldown');
    assert.equal(c8.retryAfterSeconds, 120);
    assert.equal(s8.retryAfterSeconds, 120);
    assert.equal(c8.lockoutUntilMs, t0 + 120_000);

    // Lần 10: revoke session
    const c10 = computeProgressiveUnlockCooldown(9, t0);
    const s10 = computeUnlockFailureTransition(9, t0);
    assert.equal(c10.action, 'revoke');
    assert.equal(s10.action, 'revoke');
    assert.equal(c10.failedAttempts, 10);
    assert.equal(s10.failedAttempts, 10);
  });

  it('lưu bộ đếm sai cục bộ có kiểm tra toàn vẹn & chặn mở khóa server khi còn cooldown', () => {
    const local = createMemoryStorage();
    const now = 1797000000000;

    writeLocalUnlockGuard('USR-01', 5, now + 30_000, now, local);
    const guard = readLocalUnlockGuard('USR-01', local);
    assert.equal(guard.failedAttempts, 5);
    assert.equal(guard.lockoutUntilMs, now + 30_000);

    // Tamper guard bị reset về empty (hoặc không tin tưởng giá trị giả mạo)
    const rawGuard = JSON.parse(local.getItem(LOCAL_UNLOCK_GUARD_KEY)!) as Record<string, unknown>;
    local.setItem(LOCAL_UNLOCK_GUARD_KEY, JSON.stringify({ ...rawGuard, lockoutUntilMs: 0 }));
    const tampered = readLocalUnlockGuard('USR-01', local);
    assert.equal(tampered.failedAttempts, 0);

    clearLocalUnlockGuard(local);
    assert.equal(local.getItem(LOCAL_UNLOCK_GUARD_KEY), null);

    // Server evaluateUnlockAttemptPolicy chặn 429 khi đang cooldown và cho phép sau khi hết hạn
    const blocked = evaluateUnlockAttemptPolicy(
      { failedUnlockAttempts: 5, lockoutUntilMs: now + 15_000 },
      now
    );
    assert.equal(blocked.allowed, false);
    if (!blocked.allowed) {
      assert.equal(blocked.status, 429);
      assert.equal(blocked.retryAfterSeconds, 15);
    }

    const allowed = evaluateUnlockAttemptPolicy(
      { failedUnlockAttempts: 5, lockoutUntilMs: now - 1 },
      now
    );
    assert.equal(allowed.allowed, true);
  });
});

describe('Server Session Lock Registry, Token Rotation & Pruning', () => {
  it('giữ nguyên sid khi xoay vòng token mở khóa và fallback an toàn cho token cũ', () => {
    assert.equal(
      resolveSessionSid({ sid: 'sid_abc123', jti: 'jti_xyz' }, 'raw-token-1'),
      'sid_abc123'
    );
    assert.equal(
      resolveSessionSid({ sid: '', jti: 'jti_legacy' }, 'raw-token-2'),
      'legacy_jti_jti_legacy'
    );
    const hashedSid = resolveSessionSid({}, 'raw-token-3');
    assert.ok(hashedSid.startsWith('legacy_'));
    assert.equal(hashedSid, resolveSessionSid({}, 'raw-token-3'));
  });

  it('loại bỏ lock đã hết hạn và chỉ kích hoạt lock hợp lệ của đúng sid', () => {
    const now = 1797000000000;
    const rawState: SessionLockState = {
      locks: {
        sid_active: {
          sid: 'sid_active',
          userId: 'USR-1',
          locked: true,
          lockedAtMs: now - 5_000,
          updatedAtMs: now - 5_000,
          expMs: now + 60_000,
          failedUnlockAttempts: 1,
          lockoutUntilMs: 0,
        },
        sid_expired: {
          sid: 'sid_expired',
          userId: 'USR-2',
          locked: true,
          lockedAtMs: now - 120_000,
          updatedAtMs: now - 120_000,
          expMs: now - 10,
          failedUnlockAttempts: 0,
          lockoutUntilMs: 0,
        },
        sid_unlocked: {
          sid: 'sid_unlocked',
          userId: 'USR-3',
          locked: false,
          lockedAtMs: 0,
          updatedAtMs: now - 1_000,
          expMs: now + 60_000,
          failedUnlockAttempts: 0,
          lockoutUntilMs: 0,
        },
      },
    };

    const pruned = pruneSessionLockState(rawState, now);
    assert.ok(pruned.locks.sid_active);
    assert.equal(pruned.locks.sid_expired, undefined);
    assert.ok(pruned.locks.sid_unlocked);

    assert.ok(getActiveSessionLock(pruned, 'sid_active', now));
    assert.equal(getActiveSessionLock(pruned, 'sid_unlocked', now), null);
    assert.equal(getActiveSessionLock(pruned, 'sid_missing', now), null);
  });
});

describe('Active Module Preservation & Cross-Tab Auth Event Payloads', () => {
  it('lưu và khôi phục đúng phân hệ đang làm việc theo từng userId trong sessionStorage', () => {
    const sess = createMemoryStorage();
    savePendingActiveModule('USR-1', 'reports', sess);
    assert.ok(sess.getItem(ACTIVE_MODULE_SESSION_KEY));

    // Đúng userId được khôi phục sau F5 + unlock
    assert.equal(readPendingActiveModule('USR-1', sess), 'reports');
    // User khác không thể kế thừa module của user trước
    assert.equal(readPendingActiveModule('USR-2', sess), null);

    clearPendingActiveModule(sess);
    assert.equal(readPendingActiveModule('USR-1', sess), null);
  });

  it('phát sự kiện đồng bộ LOCK / UNLOCK / LOGOUT giữa các tab kèm sourceTabId và eventId', () => {
    const local = createMemoryStorage();

    broadcastAuthSyncEvent(
      {
        type: 'LOCK',
        userId: 'USR-1',
        userName: 'Nguyễn Văn A',
        mode: 'server',
        lockedAtMs: 1797000000000,
        lockedAtLabel: '10:30',
      },
      local
    );

    const lockEvt = JSON.parse(local.getItem(AUTH_EVENT_STORAGE_KEY)!) as Record<string, unknown>;
    assert.equal(lockEvt.type, 'LOCK');
    assert.equal(lockEvt.userId, 'USR-1');
    assert.ok(typeof lockEvt.eventId === 'string' && lockEvt.eventId.length > 0);
    assert.ok(typeof lockEvt.sourceTabId === 'string' && lockEvt.sourceTabId.length > 0);

    broadcastAuthSyncEvent(
      {
        type: 'UNLOCK',
        userId: 'USR-1',
      },
      local
    );
    const unlockEvt = JSON.parse(local.getItem(AUTH_EVENT_STORAGE_KEY)!) as Record<string, unknown>;
    assert.equal(unlockEvt.type, 'UNLOCK');
    assert.notEqual(unlockEvt.eventId, lockEvt.eventId);

    broadcastAuthSyncEvent(
      {
        type: 'LOGOUT',
        userId: 'USR-1',
      },
      local
    );
    const logoutEvt = JSON.parse(local.getItem(AUTH_EVENT_STORAGE_KEY)!) as Record<string, unknown>;
    assert.equal(logoutEvt.type, 'LOGOUT');
  });

  it('bắt buộc khóa màn hình khi mới mở ứng dụng/tab mới chưa xác thực mở khóa trong sessionStorage', () => {
    const newTabSession = createMemoryStorage();

    // Tab mới mở chưa có dấu xác thực -> bắt buộc khóa
    assert.equal(hasTabSessionUnlocked('sid-1', 'USR-1', newTabSession), false);

    // Sau khi mở khóa thành công trên tab hiện tại -> cho phép truy cập đúng userId + sessionId
    markTabSessionUnlocked('sid-1', 'USR-1', newTabSession);
    assert.ok(newTabSession.getItem(TAB_UNLOCK_SESSION_KEY));
    assert.equal(hasTabSessionUnlocked('sid-1', 'USR-1', newTabSession), true);

    // Sai sessionId hoặc sai userId -> từ chối, giữ trạng thái khóa
    assert.equal(hasTabSessionUnlocked('sid-2', 'USR-1', newTabSession), false);
    assert.equal(hasTabSessionUnlocked('sid-1', 'USR-2', newTabSession), false);

    // Khi bấm khóa nhanh hoặc đăng xuất -> xóa dấu xác thực tab
    clearTabSessionUnlocked(newTabSession);
    assert.equal(hasTabSessionUnlocked('sid-1', 'USR-1', newTabSession), false);
  });
});

describe('Idle Auto-Lock Setting (5 / 10 Minutes) & Server Preference Validation', () => {
  it('lưu, chuẩn hóa và đồng bộ cài đặt bật/tắt tự động khóa 5 phút hoặc 10 phút theo từng tài khoản', () => {
    const local = createMemoryStorage();

    // Mặc định tắt, 5 phút
    assert.deepEqual(readLocalAutoLockIdleSetting('USR-1', local), {
      enabled: false,
      minutes: 5,
    });

    // Lưu bật 10 phút cho USR-1 và tắt 5 phút cho USR-2
    writeLocalAutoLockIdleSetting({ enabled: true, minutes: 10 }, 'USR-1', local);
    writeLocalAutoLockIdleSetting({ enabled: false, minutes: 5 }, 'USR-2', local);

    assert.deepEqual(readLocalAutoLockIdleSetting('USR-1', local), {
      enabled: true,
      minutes: 10,
    });
    assert.deepEqual(readLocalAutoLockIdleSetting('USR-2', local), {
      enabled: false,
      minutes: 5,
    });

    // Chuẩn hóa giá trị ngoài phạm vi về 5 phút
    assert.deepEqual(normalizeAutoLockIdleSetting({ enabled: true, minutes: 99 }), {
      enabled: true,
      minutes: 5,
    });

    // Ưu tiên preference từ server nếu hợp lệ, fallback local nếu chưa có
    assert.deepEqual(
      resolveEffectiveAutoLockIdleSetting({ enabled: true, minutes: 5 }, 'USR-1', local),
      { enabled: true, minutes: 5 }
    );
    assert.deepEqual(
      resolveEffectiveAutoLockIdleSetting(undefined, 'USR-1', local),
      { enabled: true, minutes: 10 }
    );
  });

  it('tính toán chính xác thời gian đếm ngược không thao tác 5 phút / 10 phút và ghi nhận hoạt động dùng chung', () => {
    const local = createMemoryStorage();
    const baseMs = 1797000000000;

    // Khi tắt -> không bao giờ hết hạn
    assert.equal(
      computeRemainingIdleMs(baseMs, { enabled: false, minutes: 5 }, baseMs + 999_999),
      Number.POSITIVE_INFINITY
    );

    // Khi bật 5 phút (300_000 ms)
    assert.equal(
      computeRemainingIdleMs(baseMs, { enabled: true, minutes: 5 }, baseMs + 299_000),
      1_000
    );
    assert.equal(
      computeRemainingIdleMs(baseMs, { enabled: true, minutes: 5 }, baseMs + 300_000),
      0
    );

    // Khi bật 10 phút (600_000 ms)
    assert.equal(
      computeRemainingIdleMs(baseMs, { enabled: true, minutes: 10 }, baseMs + 300_000),
      300_000
    );
    assert.equal(
      computeRemainingIdleMs(baseMs, { enabled: true, minutes: 10 }, baseMs + 600_000),
      0
    );

    writeSharedLastActivityAtMs(baseMs + 45_000, local);
    assert.equal(readSharedLastActivityAtMs(local), baseMs + 45_000);
  });

  it('validatePreferenceValue kiểm tra chặt chẽ cấu hình auto_lock_idle trên server', () => {
    assert.deepEqual(validatePreferenceValue('auto_lock_idle', { enabled: true, minutes: 5 }), {
      valid: true,
      value: { enabled: true, minutes: 5 },
    });
    assert.deepEqual(validatePreferenceValue('auto_lock_idle', { enabled: false, minutes: 10 }), {
      valid: true,
      value: { enabled: false, minutes: 10 },
    });

    assert.equal(validatePreferenceValue('auto_lock_idle', { enabled: true, minutes: 15 }).valid, false);
    assert.equal(validatePreferenceValue('auto_lock_idle', { enabled: 'yes', minutes: 5 }).valid, false);
    assert.equal(validatePreferenceValue('auto_lock_idle', null).valid, false);
  });
});
