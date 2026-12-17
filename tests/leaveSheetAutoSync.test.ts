import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeLeaveSheetAutoSyncSchedule } from "../server/leaveSheetStore";
import { computeClientAutoSyncSchedule } from "../src/services/googleLeaveSheetService";
import { buildLeaveScheduleWorkbookData } from "../src/utils/leaveGoogleSheetFormatter";

describe("Leave Sheet Background Auto-Sync Scheduling", () => {
  it("runs server auto-sync immediately when overdue (e.g. app was closed since 20:20)", () => {
    const t2020 = Date.parse("2026-12-15T13:20:00.000Z"); // 20:20 VN
    const t2050 = Date.parse("2026-12-15T13:50:00.000Z"); // 20:50 VN

    const schedule = computeLeaveSheetAutoSyncSchedule({
      store: {
        appsScriptUrl: "https://script.google.com/macros/s/AKfycbxTest123/exec",
        lastSyncedAt: new Date(t2020).toISOString(),
        autoSyncEnabled: true,
        autoSyncIntervalMinutes: 5,
        autoSyncUpdatedAtMs: t2020,
        lastAutoSyncAttemptMs: t2020,
      },
      settings: {
        autoSyncLeaveToGoogleSheet: true,
        autoSyncLeaveIntervalMinutes: 5,
        leaveScheduleLastSyncedAt: new Date(t2020).toISOString(),
      },
      settingsUpdatedAtMs: t2020,
      nowMs: t2050,
    });

    assert.equal(schedule.enabled, true);
    assert.equal(schedule.serverAutoSyncActive, true);
    assert.equal(schedule.dueNow, true);
    assert.equal(schedule.nextSyncAtMs, t2050);
  });

  it("schedules next run at lastSynced + intervalMinutes when not yet due", () => {
    const t2020 = Date.parse("2026-12-15T13:20:00.000Z");
    const t2022 = Date.parse("2026-12-15T13:22:00.000Z");
    const t2025 = Date.parse("2026-12-15T13:25:00.000Z");

    const schedule = computeLeaveSheetAutoSyncSchedule({
      store: {
        appsScriptUrl: "https://script.google.com/macros/s/AKfycbxTest123/exec",
        lastSyncedAt: new Date(t2020).toISOString(),
        autoSyncEnabled: true,
        autoSyncIntervalMinutes: 5,
        autoSyncUpdatedAtMs: t2020,
        lastAutoSyncAttemptMs: t2020,
      },
      nowMs: t2022,
    });

    assert.equal(schedule.serverAutoSyncActive, true);
    assert.equal(schedule.dueNow, false);
    assert.equal(schedule.nextSyncAtMs, t2025);
  });

  it("applies 60s retry backoff after a failed sync attempt", () => {
    const t2020 = Date.parse("2026-12-15T13:20:00.000Z");
    const tAttempt = Date.parse("2026-12-15T13:25:10.000Z");
    const tCheck20sLater = Date.parse("2026-12-15T13:25:30.000Z");

    const schedule = computeLeaveSheetAutoSyncSchedule({
      store: {
        appsScriptUrl: "https://script.google.com/macros/s/AKfycbxTest123/exec",
        lastSyncedAt: new Date(t2020).toISOString(),
        autoSyncEnabled: true,
        autoSyncIntervalMinutes: 5,
        autoSyncUpdatedAtMs: t2020,
        lastAutoSyncAttemptMs: tAttempt,
      },
      nowMs: tCheck20sLater,
    });

    assert.equal(schedule.dueNow, false);
    assert.equal(schedule.nextSyncAtMs, tAttempt + 60 * 1000);
  });

  it("stays inactive when disabled or missing Apps Script URL", () => {
    const schedule = computeLeaveSheetAutoSyncSchedule({
      store: {
        appsScriptUrl: "",
        autoSyncEnabled: true,
        autoSyncIntervalMinutes: 5,
        autoSyncUpdatedAtMs: 1000,
        lastAutoSyncAttemptMs: 0,
      },
      nowMs: 5000,
    });

    assert.equal(schedule.enabled, true);
    assert.equal(schedule.hasAppsScriptUrl, false);
    assert.equal(schedule.serverAutoSyncActive, false);
    assert.equal(schedule.dueNow, false);
    assert.equal(schedule.nextSyncAtMs, null);
  });

  it("anchors client fallback countdown to lastSyncedAt rather than resetting +5m on app open", () => {
    const t2020 = Date.parse("2026-12-15T13:20:00.000Z");
    const t2050 = Date.parse("2026-12-15T13:50:00.000Z");

    const overdue = computeClientAutoSyncSchedule({
      lastSyncedAtIso: new Date(t2020).toISOString(),
      intervalMinutes: 5,
      nowMs: t2050,
    });
    assert.equal(overdue.dueNow, true);
    assert.equal(overdue.delayMs, 0);

    const t2022 = Date.parse("2026-12-15T13:22:00.000Z");
    const pending = computeClientAutoSyncSchedule({
      lastSyncedAtIso: new Date(t2020).toISOString(),
      intervalMinutes: 5,
      nowMs: t2022,
    });
    assert.equal(pending.dueNow, false);
    assert.equal(pending.delayMs, 3 * 60 * 1000);
    assert.equal(pending.nextSyncAtMs, t2020 + 5 * 60 * 1000);
  });

  it("formats leave workbook banner and start date in Asia/Ho_Chi_Minh timezone", () => {
    // 2026-12-15T18:05:00Z is 2026-12-16 01:05 in Asia/Ho_Chi_Minh (even if OS is UTC or PST)
    const utcNight = new Date("2026-12-15T18:05:00.000Z");
    const wb = buildLeaveScheduleWorkbookData({
      year: 2026,
      month: 12,
      leaveRequests: [],
      profiles: [],
      nowDate: utcNight,
      timeZone: "Asia/Ho_Chi_Minh",
    });

    const firstRowText = String(wb.tabs[0]?.values?.[0]?.[0] || "");
    const secondRowText = String(wb.tabs[0]?.values?.[1]?.[0] || "");
    assert.ok(firstRowText.includes("16/12/2026"), `Expected 16/12/2026 in "${firstRowText}"`);
    assert.ok(secondRowText.includes("01:05"), `Expected 01:05 in "${secondRowText}"`);
  });

  it("applies server settingsEntity snapshot without emitting duplicate cloud mutations (prevents 409 conflict)", async () => {
    const { storageService } = await import("../src/services/storageService");
    const { postgresSyncService } = await import("../src/services/postgresSyncService");
    const { googleLeaveSheetService } = await import("../src/services/googleLeaveSheetService");

    const memoryStorage = new Map<string, string>();
    const prevLocalStorage = (globalThis as any).localStorage;
    (globalThis as any).localStorage = {
      getItem: (k: string) => (memoryStorage.has(k) ? memoryStorage.get(k)! : null),
      setItem: (k: string, v: string) => {
        memoryStorage.set(k, String(v));
      },
      removeItem: (k: string) => {
        memoryStorage.delete(k);
      },
      clear: () => {
        memoryStorage.clear();
      },
    };

    const emittedOps: unknown[] = [];
    const origIsActive = postgresSyncService.isActiveBackend.bind(postgresSyncService);
    const origIsAuthed = storageService.isAuthenticated.bind(storageService);
    const origFetch = globalThis.fetch;

    try {
      storageService.registerCloudMutationsHandler((ops) => {
        emittedOps.push(...ops);
      });
      storageService.registerCloudConnectedChecker(() => true);
      storageService.applyServerEntityChanges([
        {
          entityType: "settings",
          id: "default",
          version: 7,
          updatedAtMs: 1700000000000,
          deletedAtMs: null,
          record: {
            ...storageService.getSettings(),
            autoSyncLeaveToGoogleSheet: false,
            autoSyncLeaveIntervalMinutes: 5,
          },
        },
      ]);
      assert.equal(storageService.getEntityVersion("settings", "default"), 7);
      assert.equal(emittedOps.length, 0);

      (postgresSyncService as any).isActiveBackend = () => true;
      (storageService as any).isAuthenticated = () => true;
      (globalThis as any).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/leave-sheet/auto-sync") && init?.method === "PUT") {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                hasAppsScriptUrl: true,
                appsScriptUrl: "",
                canEditConfig: true,
                autoSyncEnabled: true,
                autoSyncIntervalMinutes: 10,
                serverAutoSyncActive: true,
                settingsEntity: {
                  entityType: "settings",
                  id: "default",
                  version: 8,
                  updatedAtMs: 1700000005000,
                  deletedAtMs: null,
                  record: {
                    ...storageService.getSettings(),
                    autoSyncLeaveToGoogleSheet: true,
                    autoSyncLeaveIntervalMinutes: 10,
                  },
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/api/leave-sheet/sync") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                spreadsheetId: "sheet-123",
                workbookTitle: "Báo Cáo Giao Ban",
                spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-123/edit#gid=99",
                leaveSheetGid: 99,
                createdSheetTab: false,
                syncedAtIso: "2026-12-15T14:00:00.000Z",
                settingsEntity: {
                  entityType: "settings",
                  id: "default",
                  version: 9,
                  updatedAtMs: 1700000010000,
                  deletedAtMs: null,
                  record: {
                    ...storageService.getSettings(),
                    autoSyncLeaveToGoogleSheet: true,
                    autoSyncLeaveIntervalMinutes: 10,
                    leaveScheduleGoogleSheetId: "sheet-123",
                    leaveScheduleGoogleSheetUrl:
                      "https://docs.google.com/spreadsheets/d/sheet-123/edit#gid=99",
                    leaveScheduleLastSyncedAt: "2026-12-15T14:00:00.000Z",
                  },
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      };

      const updatedPrefs = await googleLeaveSheetService.updateAutoSyncPreference({
        enabled: true,
        intervalMinutes: 10,
      });
      assert.equal(updatedPrefs.autoSyncLeaveToGoogleSheet, true);
      assert.equal(updatedPrefs.autoSyncLeaveIntervalMinutes, 10);
      assert.equal(storageService.getEntityVersion("settings", "default"), 8);
      assert.equal(
        emittedOps.length,
        0,
        "updateAutoSyncPreference must not emit competing settings mutation"
      );

      const syncRes = await googleLeaveSheetService.syncLeaveScheduleToGoogleSheet({
        year: 2026,
        month: 12,
        leaveRequests: [],
        profiles: [],
      });
      assert.equal(syncRes.syncMethod, "apps_script");
      assert.equal(storageService.getEntityVersion("settings", "default"), 9);
      assert.equal(
        storageService.getSettings().leaveScheduleLastSyncedAt,
        "2026-12-15T14:00:00.000Z"
      );
      assert.equal(
        emittedOps.length,
        0,
        "apps_script sync must not re-save settings via client mutations endpoint"
      );
    } finally {
      storageService.registerCloudMutationsHandler(null);
      storageService.registerCloudConnectedChecker(null);
      (postgresSyncService as any).isActiveBackend = origIsActive;
      (storageService as any).isAuthenticated = origIsAuthed;
      globalThis.fetch = origFetch;
      (globalThis as any).localStorage = prevLocalStorage;
    }
  });
});
