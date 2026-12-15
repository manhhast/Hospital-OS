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
});
