export const SCREEN_LOCK_STORAGE_KEY = 'cls_workhub_screen_lock_v1';
export const AUTH_EVENT_STORAGE_KEY = 'cls_workhub_auth_event_v1';
export const LOCAL_UNLOCK_GUARD_KEY = 'cls_workhub_local_unlock_guard_v1';
export const ACTIVE_MODULE_SESSION_KEY = 'cls_workhub_active_module_v1';
export const TAB_UNLOCK_SESSION_KEY = 'cls_workhub_tab_unlocked_v1';
export const AUTO_LOCK_IDLE_STORAGE_KEY = 'cls_workhub_auto_lock_idle_v1';
export const LAST_ACTIVITY_STORAGE_KEY = 'cls_workhub_last_activity_ms_v1';
export const AUTH_BROADCAST_CHANNEL = 'cls_workhub_auth_sync_v1';

export type ScreenLockMode = 'server' | 'local';
export type AutoLockIdleMinutes = 5 | 10;

export interface AutoLockIdleSetting {
  enabled: boolean;
  minutes: AutoLockIdleMinutes;
}

export const DEFAULT_AUTO_LOCK_IDLE_SETTING: AutoLockIdleSetting = {
  enabled: false,
  minutes: 5
};

export interface PersistedScreenLockRecord {
  version: 1;
  locked: boolean;
  userId: string;
  userName?: string;
  userRole?: string;
  userTitle?: string;
  userDepartment?: string;
  userAvatar?: string;
  mode: ScreenLockMode;
  lockedAtMs: number;
  lockedAtLabel: string;
  failedAttempts: number;
  lockoutUntilMs: number;
  integrityTag: string;
}

export interface LocalUnlockGuardRecord {
  version: 1;
  userId: string;
  failedAttempts: number;
  lockoutUntilMs: number;
  updatedAtMs: number;
  integrityTag: string;
}

export type CrossTabAuthEvent =
  | {
      type: 'LOCK';
      eventId: string;
      userId: string;
      userName?: string;
      userRole?: string;
      userTitle?: string;
      userDepartment?: string;
      userAvatar?: string;
      mode: ScreenLockMode;
      lockedAtMs: number;
      lockedAtLabel: string;
      sourceTabId: string;
    }
  | {
      type: 'UNLOCK';
      eventId: string;
      userId: string;
      sourceTabId: string;
    }
  | {
      type: 'LOGOUT';
      eventId: string;
      userId?: string;
      reason?: string;
      sourceTabId: string;
    };

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const TAB_INSTANCE_ID = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function getDefaultLocalStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore storage access errors
  }
  return null;
}

function getDefaultSessionStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // ignore storage access errors
  }
  return null;
}

export function formatLockTimeLabel(timestampMs = Date.now()): string {
  try {
    return new Date(timestampMs).toLocaleTimeString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

function fnv1aMix(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function computeLockIntegrityTag(
  record: Pick<
    PersistedScreenLockRecord,
    'version' | 'locked' | 'userId' | 'mode' | 'lockedAtMs' | 'failedAttempts' | 'lockoutUntilMs'
  >
): string {
  const canonical = [
    record.version,
    record.locked ? '1' : '0',
    record.userId,
    record.mode,
    Math.floor(record.lockedAtMs),
    Math.floor(record.failedAttempts),
    Math.floor(record.lockoutUntilMs)
  ].join('|');
  return fnv1aMix(`cls-lock-v1::${canonical}`);
}

export function computeGuardIntegrityTag(
  record: Pick<LocalUnlockGuardRecord, 'version' | 'userId' | 'failedAttempts' | 'lockoutUntilMs' | 'updatedAtMs'>
): string {
  const canonical = [
    record.version,
    record.userId,
    Math.floor(record.failedAttempts),
    Math.floor(record.lockoutUntilMs),
    Math.floor(record.updatedAtMs)
  ].join('|');
  return fnv1aMix(`cls-guard-v1::${canonical}`);
}

export function readPersistedScreenLock(
  storage: StorageLike | null = getDefaultLocalStorage()
): PersistedScreenLockRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SCREEN_LOCK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedScreenLockRecord>;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.locked !== 'boolean' ||
      typeof parsed.userId !== 'string' ||
      !parsed.userId.trim() ||
      (parsed.mode !== 'server' && parsed.mode !== 'local') ||
      typeof parsed.lockedAtMs !== 'number' ||
      !Number.isFinite(parsed.lockedAtMs) ||
      typeof parsed.integrityTag !== 'string'
    ) {
      return null;
    }

    const failedAttempts =
      typeof parsed.failedAttempts === 'number' && Number.isFinite(parsed.failedAttempts)
        ? Math.max(0, Math.floor(parsed.failedAttempts))
        : 0;
    const lockoutUntilMs =
      typeof parsed.lockoutUntilMs === 'number' && Number.isFinite(parsed.lockoutUntilMs)
        ? Math.max(0, Math.floor(parsed.lockoutUntilMs))
        : 0;

    const expectedTag = computeLockIntegrityTag({
      version: 1,
      locked: parsed.locked,
      userId: parsed.userId,
      mode: parsed.mode,
      lockedAtMs: parsed.lockedAtMs,
      failedAttempts,
      lockoutUntilMs
    });

    if (parsed.integrityTag !== expectedTag) {
      return null;
    }

    return {
      version: 1,
      locked: parsed.locked,
      userId: parsed.userId,
      userName: typeof parsed.userName === 'string' ? parsed.userName : undefined,
      userRole: typeof parsed.userRole === 'string' ? parsed.userRole : undefined,
      userTitle: typeof parsed.userTitle === 'string' ? parsed.userTitle : undefined,
      userDepartment: typeof parsed.userDepartment === 'string' ? parsed.userDepartment : undefined,
      userAvatar: typeof parsed.userAvatar === 'string' ? parsed.userAvatar : undefined,
      mode: parsed.mode,
      lockedAtMs: parsed.lockedAtMs,
      lockedAtLabel:
        typeof parsed.lockedAtLabel === 'string' && parsed.lockedAtLabel
          ? parsed.lockedAtLabel
          : formatLockTimeLabel(parsed.lockedAtMs),
      failedAttempts,
      lockoutUntilMs,
      integrityTag: expectedTag
    };
  } catch {
    return null;
  }
}

export function writePersistedScreenLock(
  input: Omit<PersistedScreenLockRecord, 'version' | 'integrityTag' | 'lockedAtLabel'> & {
    lockedAtLabel?: string;
  },
  storage: StorageLike | null = getDefaultLocalStorage()
): PersistedScreenLockRecord {
  const lockedAtMs = Math.floor(input.lockedAtMs || Date.now());
  const failedAttempts = Math.max(0, Math.floor(input.failedAttempts || 0));
  const lockoutUntilMs = Math.max(0, Math.floor(input.lockoutUntilMs || 0));
  const base = {
    version: 1 as const,
    locked: Boolean(input.locked),
    userId: input.userId.trim(),
    userName: input.userName,
    userRole: input.userRole,
    userTitle: input.userTitle,
    userDepartment: input.userDepartment,
    userAvatar: input.userAvatar,
    mode: input.mode,
    lockedAtMs,
    lockedAtLabel: input.lockedAtLabel || formatLockTimeLabel(lockedAtMs),
    failedAttempts,
    lockoutUntilMs
  };
  const record: PersistedScreenLockRecord = {
    ...base,
    integrityTag: computeLockIntegrityTag(base)
  };
  if (storage) {
    try {
      storage.setItem(SCREEN_LOCK_STORAGE_KEY, JSON.stringify(record));
    } catch {
      // ignore storage errors
    }
  }
  return record;
}

export function clearPersistedScreenLock(
  storage: StorageLike | null = getDefaultLocalStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(SCREEN_LOCK_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function readLocalUnlockGuard(
  userId: string,
  storage: StorageLike | null = getDefaultLocalStorage()
): LocalUnlockGuardRecord {
  const empty: LocalUnlockGuardRecord = {
    version: 1,
    userId,
    failedAttempts: 0,
    lockoutUntilMs: 0,
    updatedAtMs: 0,
    integrityTag: ''
  };
  if (!storage || !userId) return empty;
  try {
    const raw = storage.getItem(LOCAL_UNLOCK_GUARD_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<LocalUnlockGuardRecord>;
    if (
      !parsed ||
      parsed.version !== 1 ||
      parsed.userId !== userId ||
      typeof parsed.failedAttempts !== 'number' ||
      typeof parsed.lockoutUntilMs !== 'number' ||
      typeof parsed.updatedAtMs !== 'number' ||
      typeof parsed.integrityTag !== 'string'
    ) {
      return empty;
    }
    const expected = computeGuardIntegrityTag({
      version: 1,
      userId: parsed.userId,
      failedAttempts: parsed.failedAttempts,
      lockoutUntilMs: parsed.lockoutUntilMs,
      updatedAtMs: parsed.updatedAtMs
    });
    if (expected !== parsed.integrityTag) {
      return empty;
    }
    return {
      version: 1,
      userId: parsed.userId,
      failedAttempts: Math.max(0, Math.floor(parsed.failedAttempts)),
      lockoutUntilMs: Math.max(0, Math.floor(parsed.lockoutUntilMs)),
      updatedAtMs: Math.max(0, Math.floor(parsed.updatedAtMs)),
      integrityTag: expected
    };
  } catch {
    return empty;
  }
}

export function writeLocalUnlockGuard(
  userId: string,
  failedAttempts: number,
  lockoutUntilMs: number,
  nowMs = Date.now(),
  storage: StorageLike | null = getDefaultLocalStorage()
): LocalUnlockGuardRecord {
  const base = {
    version: 1 as const,
    userId,
    failedAttempts: Math.max(0, Math.floor(failedAttempts)),
    lockoutUntilMs: Math.max(0, Math.floor(lockoutUntilMs)),
    updatedAtMs: Math.floor(nowMs)
  };
  const record: LocalUnlockGuardRecord = {
    ...base,
    integrityTag: computeGuardIntegrityTag(base)
  };
  if (storage) {
    try {
      storage.setItem(LOCAL_UNLOCK_GUARD_KEY, JSON.stringify(record));
    } catch {
      // ignore
    }
  }
  return record;
}

export function clearLocalUnlockGuard(
  storage: StorageLike | null = getDefaultLocalStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(LOCAL_UNLOCK_GUARD_KEY);
  } catch {
    // ignore
  }
}

export function computeProgressiveUnlockCooldown(
  prevFailedAttempts: number,
  nowMs = Date.now()
): {
  action: 'warn' | 'cooldown' | 'revoke';
  failedAttempts: number;
  lockoutUntilMs: number;
  retryAfterSeconds: number;
  remainingBeforeCooldown: number;
} {
  const nextAttempts = Math.max(0, Math.floor(prevFailedAttempts)) + 1;
  if (nextAttempts >= 10) {
    return {
      action: 'revoke',
      failedAttempts: nextAttempts,
      lockoutUntilMs: 0,
      retryAfterSeconds: 0,
      remainingBeforeCooldown: 0
    };
  }
  if (nextAttempts >= 8) {
    return {
      action: 'cooldown',
      failedAttempts: nextAttempts,
      lockoutUntilMs: nowMs + 120_000,
      retryAfterSeconds: 120,
      remainingBeforeCooldown: 0
    };
  }
  if (nextAttempts >= 5) {
    return {
      action: 'cooldown',
      failedAttempts: nextAttempts,
      lockoutUntilMs: nowMs + 30_000,
      retryAfterSeconds: 30,
      remainingBeforeCooldown: 0
    };
  }
  return {
    action: 'warn',
    failedAttempts: nextAttempts,
    lockoutUntilMs: 0,
    retryAfterSeconds: 0,
    remainingBeforeCooldown: 5 - nextAttempts
  };
}

export function savePendingActiveModule(
  userId: string,
  activeModule: string,
  storage: StorageLike | null = getDefaultSessionStorage()
): void {
  if (!storage || !userId || !activeModule) return;
  try {
    storage.setItem(
      ACTIVE_MODULE_SESSION_KEY,
      JSON.stringify({ userId, activeModule, savedAtMs: Date.now() })
    );
  } catch {
    // ignore
  }
}

export function readPendingActiveModule(
  userId: string,
  storage: StorageLike | null = getDefaultSessionStorage()
): string | null {
  if (!storage || !userId) return null;
  try {
    const raw = storage.getItem(ACTIVE_MODULE_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { userId?: string; activeModule?: string };
    if (parsed?.userId === userId && typeof parsed.activeModule === 'string' && parsed.activeModule) {
      return parsed.activeModule;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearPendingActiveModule(
  storage: StorageLike | null = getDefaultSessionStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(ACTIVE_MODULE_SESSION_KEY);
  } catch {
    // ignore
  }
}

export function markTabSessionUnlocked(
  sessionId: string | null | undefined,
  userId: string,
  storage: StorageLike | null = getDefaultSessionStorage()
): void {
  if (!storage || !userId) return;
  try {
    storage.setItem(
      TAB_UNLOCK_SESSION_KEY,
      JSON.stringify({
        userId: userId.trim(),
        sessionId: typeof sessionId === 'string' ? sessionId.trim() : '',
        unlockedAtMs: Date.now()
      })
    );
  } catch {
    // ignore storage access errors
  }
}

export function hasTabSessionUnlocked(
  sessionId: string | null | undefined,
  userId: string | null | undefined,
  storage: StorageLike | null = getDefaultSessionStorage()
): boolean {
  if (!storage || !userId) return false;
  try {
    const raw = storage.getItem(TAB_UNLOCK_SESSION_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { userId?: string; sessionId?: string };
    if (!parsed || parsed.userId !== userId.trim()) return false;
    const expectedSid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (expectedSid) {
      return typeof parsed.sessionId === 'string' && parsed.sessionId.trim() === expectedSid;
    }
    return true;
  } catch {
    return false;
  }
}

export function clearTabSessionUnlocked(
  storage: StorageLike | null = getDefaultSessionStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(TAB_UNLOCK_SESSION_KEY);
  } catch {
    // ignore storage access errors
  }
}

export function normalizeAutoLockIdleSetting(raw: unknown): AutoLockIdleSetting {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_AUTO_LOCK_IDLE_SETTING };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === true;
  const minutes: AutoLockIdleMinutes = Number(obj.minutes) === 10 ? 10 : 5;
  return { enabled, minutes };
}

export function readLocalAutoLockIdleSetting(
  userId?: string | null,
  storage: StorageLike | null = getDefaultLocalStorage()
): AutoLockIdleSetting {
  if (!storage) return { ...DEFAULT_AUTO_LOCK_IDLE_SETTING };
  try {
    const raw = storage.getItem(AUTO_LOCK_IDLE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_AUTO_LOCK_IDLE_SETTING };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_AUTO_LOCK_IDLE_SETTING };
    }
    const bucketKey = (userId || '').trim() || '__default__';
    if (parsed[bucketKey] && typeof parsed[bucketKey] === 'object') {
      return normalizeAutoLockIdleSetting(parsed[bucketKey]);
    }
    if ('enabled' in parsed || 'minutes' in parsed) {
      return normalizeAutoLockIdleSetting(parsed);
    }
    if (parsed.__default__ && typeof parsed.__default__ === 'object') {
      return normalizeAutoLockIdleSetting(parsed.__default__);
    }
    return { ...DEFAULT_AUTO_LOCK_IDLE_SETTING };
  } catch {
    return { ...DEFAULT_AUTO_LOCK_IDLE_SETTING };
  }
}

export function writeLocalAutoLockIdleSetting(
  setting: AutoLockIdleSetting,
  userId?: string | null,
  storage: StorageLike | null = getDefaultLocalStorage()
): AutoLockIdleSetting {
  const normalized = normalizeAutoLockIdleSetting(setting);
  if (!storage) return normalized;
  try {
    const raw = storage.getItem(AUTO_LOCK_IDLE_STORAGE_KEY);
    let map: Record<string, AutoLockIdleSetting> = {};
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object') {
            map[k] = normalizeAutoLockIdleSetting(v);
          }
        }
      }
    }
    const bucketKey = (userId || '').trim() || '__default__';
    map[bucketKey] = normalized;
    storage.setItem(AUTO_LOCK_IDLE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage access errors
  }
  return normalized;
}

export function resolveEffectiveAutoLockIdleSetting(
  serverPref: unknown,
  userId?: string | null,
  storage: StorageLike | null = getDefaultLocalStorage()
): AutoLockIdleSetting {
  if (serverPref && typeof serverPref === 'object' && !Array.isArray(serverPref)) {
    const obj = serverPref as Record<string, unknown>;
    if (typeof obj.enabled === 'boolean') {
      return normalizeAutoLockIdleSetting(obj);
    }
  }
  return readLocalAutoLockIdleSetting(userId, storage);
}

export function computeRemainingIdleMs(
  lastActivityAtMs: number,
  setting: AutoLockIdleSetting,
  nowMs = Date.now()
): number {
  if (!setting.enabled) return Number.POSITIVE_INFINITY;
  const timeoutMs = (setting.minutes === 10 ? 10 : 5) * 60_000;
  const safeLast =
    typeof lastActivityAtMs === 'number' && Number.isFinite(lastActivityAtMs) && lastActivityAtMs > 0
      ? lastActivityAtMs
      : nowMs;
  return Math.max(0, safeLast + timeoutMs - nowMs);
}

export function readSharedLastActivityAtMs(
  storage: StorageLike | null = getDefaultLocalStorage()
): number {
  if (!storage) return 0;
  try {
    const raw = storage.getItem(LAST_ACTIVITY_STORAGE_KEY);
    const num = Number(raw || 0);
    return Number.isFinite(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
}

export function writeSharedLastActivityAtMs(
  timestampMs = Date.now(),
  storage: StorageLike | null = getDefaultLocalStorage()
): void {
  if (!storage || !Number.isFinite(timestampMs) || timestampMs <= 0) return;
  try {
    storage.setItem(LAST_ACTIVITY_STORAGE_KEY, String(Math.floor(timestampMs)));
  } catch {
    // ignore storage access errors
  }
}

export function getTabInstanceId(): string {
  return TAB_INSTANCE_ID;
}

export function probeOtherUnlockedTabs(timeoutMs = 70): Promise<boolean> {
  if (typeof BroadcastChannel === 'undefined') {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    let channel: BroadcastChannel | null = null;
    const requestId = `probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

    const cleanup = (result: boolean) => {
      if (settled) return;
      settled = true;
      if (channel) {
        try {
          channel.close();
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    try {
      channel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
      const timer = window.setTimeout(() => {
        cleanup(false);
      }, timeoutMs);
      channel.onmessage = (e) => {
        const msg = e.data as { type?: string; requestId?: string; sourceTabId?: string } | null;
        if (
          msg &&
          msg.type === 'PONG_UNLOCKED' &&
          msg.requestId === requestId &&
          msg.sourceTabId !== TAB_INSTANCE_ID
        ) {
          window.clearTimeout(timer);
          cleanup(true);
        }
      };
      channel.postMessage({
        type: 'PING_UNLOCKED',
        requestId,
        sourceTabId: TAB_INSTANCE_ID
      });
    } catch {
      cleanup(false);
    }
  });
}

export function registerUnlockedTabResponder(isUnlockedActive: () => boolean): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  let channel: BroadcastChannel | null = null;
  try {
    channel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
    channel.onmessage = (e) => {
      const msg = e.data as { type?: string; requestId?: string; sourceTabId?: string } | null;
      if (
        msg &&
        msg.type === 'PING_UNLOCKED' &&
        msg.requestId &&
        msg.sourceTabId !== TAB_INSTANCE_ID &&
        isUnlockedActive()
      ) {
        try {
          channel?.postMessage({
            type: 'PONG_UNLOCKED',
            requestId: msg.requestId,
            sourceTabId: TAB_INSTANCE_ID
          });
        } catch {
          // ignore
        }
      }
    };
  } catch {
    channel = null;
  }
  return () => {
    if (channel) {
      try {
        channel.close();
      } catch {
        // ignore
      }
    }
  };
}

export function broadcastAuthSyncEvent(
  event:
    | Omit<Extract<CrossTabAuthEvent, { type: 'LOCK' }>, 'eventId' | 'sourceTabId'>
    | Omit<Extract<CrossTabAuthEvent, { type: 'UNLOCK' }>, 'eventId' | 'sourceTabId'>
    | Omit<Extract<CrossTabAuthEvent, { type: 'LOGOUT' }>, 'eventId' | 'sourceTabId'>,
  storage: StorageLike | null = getDefaultLocalStorage()
): void {
  const fullEvent: CrossTabAuthEvent = {
    ...event,
    eventId: `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    sourceTabId: TAB_INSTANCE_ID
  } as CrossTabAuthEvent;

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
      ch.postMessage(fullEvent);
      ch.close();
    } catch {
      // ignore BroadcastChannel errors
    }
  }

  if (storage) {
    try {
      storage.setItem(AUTH_EVENT_STORAGE_KEY, JSON.stringify(fullEvent));
    } catch {
      // ignore storage errors
    }
  }
}

export function subscribeAuthSyncEvents(
  handler: (event: CrossTabAuthEvent) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const seenEventIds = new Set<string>();

  const dispatchOnce = (rawEvent: unknown) => {
    if (!rawEvent || typeof rawEvent !== 'object') return;
    const evt = rawEvent as Partial<CrossTabAuthEvent>;
    if (!evt.eventId || !evt.type || evt.sourceTabId === TAB_INSTANCE_ID) return;
    if (seenEventIds.has(evt.eventId)) return;
    seenEventIds.add(evt.eventId);
    if (seenEventIds.size > 200) {
      const first = seenEventIds.values().next().value;
      if (first) seenEventIds.delete(first);
    }
    handler(evt as CrossTabAuthEvent);
  };

  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
      channel.onmessage = (e) => {
        dispatchOnce(e.data);
      };
    } catch {
      channel = null;
    }
  }

  const handleStorage = (e: StorageEvent) => {
    if (e.key === AUTH_EVENT_STORAGE_KEY && e.newValue) {
      try {
        dispatchOnce(JSON.parse(e.newValue));
      } catch {
        // ignore invalid json
      }
      return;
    }
    if (e.key === SCREEN_LOCK_STORAGE_KEY) {
      if (!e.newValue) {
        return;
      }
      try {
        const parsed = readPersistedScreenLock();
        if (parsed && parsed.locked) {
          dispatchOnce({
            type: 'LOCK',
            eventId: `storage-lock-${parsed.userId}-${parsed.lockedAtMs}`,
            userId: parsed.userId,
            userName: parsed.userName,
            userRole: parsed.userRole,
            userTitle: parsed.userTitle,
            userDepartment: parsed.userDepartment,
            userAvatar: parsed.userAvatar,
            mode: parsed.mode,
            lockedAtMs: parsed.lockedAtMs,
            lockedAtLabel: parsed.lockedAtLabel,
            sourceTabId: 'external-storage'
          });
        }
      } catch {
        // ignore
      }
    }
  };

  window.addEventListener('storage', handleStorage);
  return () => {
    window.removeEventListener('storage', handleStorage);
    if (channel) {
      try {
        channel.close();
      } catch {
        // ignore
      }
    }
  };
}
