import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  arePinnedMenuIdListsEqual,
  getQuickAccessStorageKey,
  loadPinnedMenuIds,
  movePinnedMenuId,
  registerCloudQuickAccessPinsHandler,
  reorderPinnedMenuIds,
  sanitizePinnedMenuIds,
  savePinnedMenuIdsAsync,
  setServerQuickAccessMode,
  togglePinnedMenuId,
} from '../src/utils/quickAccessMenu';

describe('Sidebar Quick Access Pinning (quickAccessMenu.ts)', () => {
  it('sanitizes pinned IDs against RBAC allowed set and deduplicates them', () => {
    const allowed = new Set(['dashboard', 'reports', 'tasks', 'hr']);
    assert.deepEqual(
      sanitizePinnedMenuIds(['dashboard', 'settings', 'tasks', 'dashboard', 'hr', 123], allowed),
      ['dashboard', 'tasks', 'hr']
    );
  });

  it('toggles pinned menu IDs cleanly without duplicates', () => {
    let pins = ['dashboard', 'reports'];
    pins = togglePinnedMenuId(pins, 'hr');
    assert.deepEqual(pins, ['dashboard', 'reports', 'hr']);
    pins = togglePinnedMenuId(pins, 'reports');
    assert.deepEqual(pins, ['dashboard', 'hr']);
  });

  it('reorders pinned menu items up and down safely at boundaries', () => {
    const start = ['dashboard', 'reports', 'tasks'];
    assert.deepEqual(movePinnedMenuId(start, 'dashboard', 'up'), start);
    assert.deepEqual(movePinnedMenuId(start, 'tasks', 'down'), start);
    assert.deepEqual(movePinnedMenuId(start, 'reports', 'up'), ['reports', 'dashboard', 'tasks']);
    assert.deepEqual(movePinnedMenuId(start, 'reports', 'down'), ['dashboard', 'tasks', 'reports']);
  });

  it('reorders pinned menu items via drag-and-drop target positions', () => {
    const start = ['dashboard', 'reports', 'tasks', 'hr'];
    assert.deepEqual(reorderPinnedMenuIds(start, 'hr', 'dashboard'), ['hr', 'dashboard', 'reports', 'tasks']);
    assert.deepEqual(reorderPinnedMenuIds(start, 'dashboard', 'tasks'), ['reports', 'tasks', 'dashboard', 'hr']);
    assert.deepEqual(reorderPinnedMenuIds(start, 'reports', 'reports'), start);
    assert.deepEqual(reorderPinnedMenuIds(start, 'missing', 'tasks'), start);
  });

  it('compares pinned order lists and persists custom order via savePinnedMenuIdsAsync', async () => {
    assert.equal(arePinnedMenuIdListsEqual(['a', 'b'], ['a', 'b']), true);
    assert.equal(arePinnedMenuIdListsEqual(['a', 'b'], ['b', 'a']), false);

    const allowed = new Set(['dashboard', 'reports', 'tasks', 'hr']);
    let persistedOnServer: string[] = [];
    setServerQuickAccessMode(true);
    registerCloudQuickAccessPinsHandler(async (ids) => {
      persistedOnServer = [...ids];
      return true;
    });

    try {
      const ok = await savePinnedMenuIdsAsync('USR-TEST-ORDER', ['hr', 'tasks', 'dashboard']);
      assert.equal(ok, true);
      assert.deepEqual(persistedOnServer, ['hr', 'tasks', 'dashboard']);
      assert.deepEqual(
        loadPinnedMenuIds('USR-TEST-ORDER', allowed),
        ['hr', 'tasks', 'dashboard']
      );
    } finally {
      registerCloudQuickAccessPinsHandler(null);
      setServerQuickAccessMode(false);
    }
  });

  it('scopes storage keys per user ID', () => {
    assert.notEqual(getQuickAccessStorageKey('USR-01'), getQuickAccessStorageKey('USR-ADMIN'));
    assert.ok(getQuickAccessStorageKey('').endsWith('default'));
  });
});
