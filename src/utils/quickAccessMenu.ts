export const DEFAULT_PINNED_MENU_IDS = ['dashboard', 'reports', 'tasks'];

const STORAGE_KEY_PREFIX = 'cls_workhub_quick_access_pins_v1_';

export const getQuickAccessStorageKey = (userId?: string | null): string =>
  `${STORAGE_KEY_PREFIX}${String(userId || 'default').trim() || 'default'}`;

export const sanitizePinnedMenuIds = (
  ids: unknown,
  allowedIds: ReadonlySet<string>
): string[] => {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || seen.has(id) || !allowedIds.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
};

let serverModeEnabled = false;
const serverPinsCache = new Map<string, string[]>();
let cloudSaveQuickAccessPinsHandler: ((ids: string[]) => Promise<boolean> | boolean | void) | null = null;
const QUICK_ACCESS_UPDATED_EVENT = 'cls-workhub-quick-access-updated';

export const registerCloudQuickAccessPinsHandler = (
  handler: ((ids: string[]) => Promise<boolean> | boolean | void) | null
): void => {
  cloudSaveQuickAccessPinsHandler = handler;
};

export const setServerQuickAccessMode = (enabled: boolean): void => {
  serverModeEnabled = enabled;
};

export const hydrateServerQuickAccessPins = (
  userId: string | undefined | null,
  ids: unknown
): void => {
  if (!Array.isArray(ids)) return;
  const key = getQuickAccessStorageKey(userId);
  const clean = ids.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  serverPinsCache.set(key, clean);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(QUICK_ACCESS_UPDATED_EVENT));
  }
};

export const QUICK_ACCESS_PINS_CHANGED_EVENT = QUICK_ACCESS_UPDATED_EVENT;

export const loadPinnedMenuIds = (
  userId: string | undefined | null,
  allowedIds: ReadonlySet<string>
): string[] => {
  const key = getQuickAccessStorageKey(userId);
  if (serverModeEnabled) {
    const cached = serverPinsCache.get(key);
    if (!cached) {
      return DEFAULT_PINNED_MENU_IDS.filter((id) => allowedIds.has(id));
    }
    return sanitizePinnedMenuIds(cached, allowedIds);
  }
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) {
      return DEFAULT_PINNED_MENU_IDS.filter((id) => allowedIds.has(id));
    }
    return sanitizePinnedMenuIds(JSON.parse(raw), allowedIds);
  } catch {
    return DEFAULT_PINNED_MENU_IDS.filter((id) => allowedIds.has(id));
  }
};

export const savePinnedMenuIds = (
  userId: string | undefined | null,
  ids: string[]
): void => {
  const key = getQuickAccessStorageKey(userId);
  if (serverModeEnabled) {
    serverPinsCache.set(key, [...ids]);
    if (cloudSaveQuickAccessPinsHandler) {
      void cloudSaveQuickAccessPinsHandler(ids);
    }
    return;
  }
  try {
    localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // ignore storage quota errors
  }
};

export const savePinnedMenuIdsAsync = async (
  userId: string | undefined | null,
  ids: string[]
): Promise<boolean> => {
  const key = getQuickAccessStorageKey(userId);
  if (serverModeEnabled) {
    serverPinsCache.set(key, [...ids]);
    if (cloudSaveQuickAccessPinsHandler) {
      try {
        const result = await cloudSaveQuickAccessPinsHandler(ids);
        return result !== false;
      } catch {
        return false;
      }
    }
    return true;
  }
  try {
    localStorage.setItem(key, JSON.stringify(ids));
    return true;
  } catch {
    return false;
  }
};

export const arePinnedMenuIdListsEqual = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((id, idx) => id === b[idx]);

export const togglePinnedMenuId = (currentIds: string[], targetId: string): string[] => {
  if (currentIds.includes(targetId)) {
    return currentIds.filter((id) => id !== targetId);
  }
  return [...currentIds, targetId];
};

export const movePinnedMenuId = (
  currentIds: string[],
  targetId: string,
  direction: 'up' | 'down'
): string[] => {
  const idx = currentIds.indexOf(targetId);
  if (idx < 0) return currentIds;
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= currentIds.length) return currentIds;
  const next = [...currentIds];
  [next[idx], next[swapIdx]] = [next[swapIdx], next[idx]];
  return next;
};

export const reorderPinnedMenuIds = (
  currentIds: string[],
  fromId: string,
  toId: string
): string[] => {
  if (!fromId || !toId || fromId === toId) return currentIds;
  const fromIdx = currentIds.indexOf(fromId);
  const toIdx = currentIds.indexOf(toId);
  if (fromIdx < 0 || toIdx < 0) return currentIds;
  const next = [...currentIds];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
};
