import test from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import {
  classifyDatabaseError,
  DbFailoverController,
  probeDatabaseReadWrite,
  redactDbErrorText,
  type DbHealthProbeResult,
} from "../server/dbFailoverEngine";

function makeProbe(
  role: "primary" | "fallback",
  overrides: Partial<DbHealthProbeResult>
): DbHealthProbeResult {
  return {
    role,
    category: "healthy",
    reachable: true,
    canRead: true,
    canWrite: true,
    latencyMs: 12,
    checkedAtMs: Date.now(),
    errorCode: null,
    summaryVi: "OK",
    ...overrides,
  };
}

function makeDummyPool(
  behavior: "ok" | "read_fail" | "write_fail" | "quota" | "auth" | "paused"
): Pool {
  const errFor = () => {
    if (behavior === "quota") return Object.assign(new Error("exceeded the quota for data transfer"), { code: "53100" });
    if (behavior === "auth") return Object.assign(new Error("password authentication failed for user"), { code: "28P01" });
    if (behavior === "paused") return Object.assign(new Error("compute is suspended"), { code: "57P03" });
    if (behavior === "write_fail") return Object.assign(new Error("cannot execute INSERT in a read-only transaction"), { code: "25006" });
    return Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
  };
  return {
    query: async (sql: string) => {
      if (sql.includes("his_db_sync_history")) return { rows: [], rowCount: 1 };
      if (behavior === "ok" || behavior === "write_fail") return { rows: [{ ok: 1 }], rowCount: 1 };
      throw errFor();
    },
    connect: async () => ({
      query: async (sql: string) => {
        if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (behavior === "ok") return { rows: [], rowCount: 1 };
        throw errFor();
      },
      release: () => {},
    }),
  } as unknown as Pool;
}

test("classifyDatabaseError accurately distinguishes all 7 categories and blocks query errors from failover", () => {
  assert.equal(classifyDatabaseError(null).category, "healthy");

  const quota = classifyDatabaseError(new Error("Your project has exceeded the quota for data transfer"));
  assert.equal(quota.category, "quota_exceeded");
  assert.equal(quota.failoverEligible, true);

  const auth = classifyDatabaseError(Object.assign(new Error("password authentication failed"), { code: "28P01" }));
  assert.equal(auth.category, "auth_error");
  assert.equal(auth.failoverEligible, true);

  const paused = classifyDatabaseError(Object.assign(new Error("endpoint is disabled"), { code: "57P03" }));
  assert.equal(paused.category, "paused_or_suspended");
  assert.equal(paused.failoverEligible, true);

  const transient = classifyDatabaseError(Object.assign(new Error("Connection terminated unexpectedly"), { code: "08006" }));
  assert.equal(transient.category, "transient_disconnect");
  assert.equal(transient.failoverEligible, true);

  const writeFail = classifyDatabaseError(Object.assign(new Error("cannot execute UPDATE in a read-only transaction"), { code: "25006" }));
  assert.equal(writeFail.category, "write_failure");
  assert.equal(writeFail.failoverEligible, true);

  // CRITICAL: query/constraint/syntax errors NEVER trigger failover
  for (const sqlErr of [
    Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" }),
    Object.assign(new Error("violates foreign key constraint"), { code: "23503" }),
    Object.assign(new Error("invalid input syntax for type integer"), { code: "22P02" }),
    Object.assign(new Error("syntax error at or near SELECT"), { code: "42601" }),
    Object.assign(new Error("relation missing_tbl does not exist"), { code: "42P01" }),
  ]) {
    const cls = classifyDatabaseError(sqlErr);
    assert.equal(cls.category, "query_error");
    assert.equal(cls.failoverEligible, false);
  }
});

test("redactDbErrorText masks PostgreSQL URIs, passwords, and API tokens", () => {
  const safe = redactDbErrorText("Failed connecting to postgresql://admin:SuperSecret123@ep-demo.neon.tech/neondb?sslmode=require token=abc123");
  assert.equal(safe.includes("SuperSecret123"), false);
  assert.equal(safe.includes("abc123"), false);
  assert.equal(safe.includes("postgresql://[redacted]"), true);
});

test("probeDatabaseReadWrite detects read-ok / write-fail (read-only) without mutating real tables", async () => {
  const okProbe = await probeDatabaseReadWrite(makeDummyPool("ok"), "primary");
  assert.equal(okProbe.category, "healthy");
  assert.equal(okProbe.canRead, true);
  assert.equal(okProbe.canWrite, true);

  const roProbe = await probeDatabaseReadWrite(makeDummyPool("write_fail"), "primary");
  assert.equal(roProbe.category, "write_failure");
  assert.equal(roProbe.canRead, true);
  assert.equal(roProbe.canWrite, false);

  const authProbe = await probeDatabaseReadWrite(makeDummyPool("auth"), "primary");
  assert.equal(authProbe.category, "auth_error");
  assert.equal(authProbe.reachable, false);
});

test("single transient Neon blip does NOT failover — retry probe recovers and resets counter", async () => {
  let primaryCalls = 0;
  const controller = new DbFailoverController({
    getPrimaryPool: () => makeDummyPool("ok"),
    getFallbackPool: () => makeDummyPool("ok"),
    isAutoMode: () => true,
    hasPendingFallbackSync: () => false,
    policy: { failureThreshold: 3, probeRetryCount: 2, probeRetryDelayMs: 0 },
    customProbe: async (_pool, role) => {
      if (role === "primary") {
        primaryCalls += 1;
        return makeProbe("primary", { category: "healthy", reachable: true, canRead: true, canWrite: true });
      }
      return makeProbe("fallback", { category: "healthy" });
    },
  });

  const res = await controller.reportPrimaryError(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));
  assert.equal(res.failedOver, false);
  assert.equal(controller.getState(), "PRIMARY_NEON");
  assert.equal(controller.canWriteToPrimary(), true);
  assert.equal(controller.canWriteToFallback(), false);
  assert.equal(primaryCalls, 1);
  assert.equal(controller.getSnapshot().consecutivePrimaryFailures, 0);
});

test("confirmed Neon read outage (3 checks) fails over to Supabase, fences Neon writes, logs event, and sends alert", async () => {
  let enteredBackup = 0;
  let alerted = 0;
  const controller = new DbFailoverController({
    getPrimaryPool: () => makeDummyPool("read_fail"),
    getFallbackPool: () => makeDummyPool("ok"),
    isAutoMode: () => true,
    hasPendingFallbackSync: () => false,
    onEnterBackupSupabase: () => { enteredBackup += 1; },
    onAlert: () => { alerted += 1; },
    policy: { failureThreshold: 3, probeRetryCount: 2, probeRetryDelayMs: 0, transitionCooldownMs: 0 },
    customProbe: async (pool, role) => probeDatabaseReadWrite(pool, role),
  });

  const res = await controller.reportPrimaryError(Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }), "sim_neon_down");
  assert.equal(res.failedOver, true);
  assert.equal(controller.getState(), "BACKUP_SUPABASE");
  // Single-writer fencing check: ONLY Supabase accepts writes now
  assert.equal(controller.canWriteToPrimary(), false);
  assert.equal(controller.canWriteToFallback(), true);
  assert.equal(controller.getSingleWriterDb(), "fallback");
  assert.equal(enteredBackup, 1);
  assert.equal(alerted, 1);
  const snap = controller.getSnapshot();
  assert.equal(snap.lastFailoverReason, "neon_transient_disconnect");
  assert.ok(snap.lastFailoverAtMs && snap.lastFailoverAtMs > 0);
  assert.equal(snap.recentEvents[0].eventType, "failover_triggered");
});

test("confirmed Neon write failure (read-only) and auth error both trigger safe failover to Supabase", async () => {
  // Write failure
  const roCtrl = new DbFailoverController({
    getPrimaryPool: () => makeDummyPool("write_fail"),
    getFallbackPool: () => makeDummyPool("ok"),
    isAutoMode: () => true,
    hasPendingFallbackSync: () => false,
    policy: { hardFailureConfirmChecks: 2, probeRetryCount: 2, probeRetryDelayMs: 0 },
  });
  const roRes = await roCtrl.runHealthCheckCycle("sim_write_fail");
  assert.equal(roRes.transitioned, true);
  assert.equal(roCtrl.getState(), "BACKUP_SUPABASE");
  assert.equal(roCtrl.getSnapshot().lastFailoverCategory, "write_failure");

  // Auth error
  const authCtrl = new DbFailoverController({
    getPrimaryPool: () => makeDummyPool("auth"),
    getFallbackPool: () => makeDummyPool("ok"),
    isAutoMode: () => true,
    hasPendingFallbackSync: () => false,
    policy: { hardFailureConfirmChecks: 2, probeRetryCount: 2, probeRetryDelayMs: 0 },
  });
  const authRes = await authCtrl.reportPrimaryError(Object.assign(new Error("password authentication failed"), { code: "28P01" }));
  assert.equal(authRes.failedOver, true);
  assert.equal(authCtrl.getState(), "BACKUP_SUPABASE");
  assert.equal(authCtrl.getSnapshot().lastFailoverCategory, "auth_error");
});

test("anti-flapping: below threshold stays PRIMARY_NEON; standby dwell enforces minimum stay on Supabase", async () => {
  let primaryHealthy = false;
  const controller = new DbFailoverController({
    getPrimaryPool: () => makeDummyPool("ok"),
    getFallbackPool: () => makeDummyPool("ok"),
    isAutoMode: () => true,
    hasPendingFallbackSync: () => true,
    policy: {
      failureThreshold: 4,
      probeRetryCount: 1,
      probeRetryDelayMs: 0,
      healthyRecoveryThreshold: 3,
      minStandbyDwellMs: 120_000,
    },
    customProbe: async (_pool, role) => {
      if (role === "primary" && !primaryHealthy) {
        return makeProbe("primary", { category: "transient_disconnect", reachable: false, canRead: false, canWrite: false });
      }
      return makeProbe(role, { category: "healthy" });
    },
  });

  // 1st eval: initial(1) + 1 probe(2) < 4 -> does NOT failover!
  const first = await controller.reportPrimaryError(Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }));
  assert.equal(first.failedOver, false);
  assert.equal(controller.getState(), "PRIMARY_NEON");
  assert.equal(controller.getSnapshot().recentEvents[0].eventType, "failover_blocked_single_check");

  // 2nd eval: hits 4 -> fails over to Supabase
  const second = await controller.reportPrimaryError(Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }));
  assert.equal(second.failedOver, true);
  assert.equal(controller.getState(), "BACKUP_SUPABASE");

  // Neon suddenly becomes healthy immediately -> dwell time NOT elapsed -> does NOT mark recovered yet!
  primaryHealthy = true;
  let recoveredNotified = 0;
  const dwellCtrl = new DbFailoverController({
    getPrimaryPool: () => makeDummyPool("ok"),
    getFallbackPool: () => makeDummyPool("ok"),
    isAutoMode: () => true,
    hasPendingFallbackSync: () => true,
    onPrimaryRecoveredDetected: () => { recoveredNotified += 1; },
    policy: { healthyRecoveryThreshold: 2, minStandbyDwellMs: 60_000 },
  });
  const baseMs = 1_700_000_000_000;
  dwellCtrl.setStateManual("BACKUP_SUPABASE", "sim_failover", baseMs);
  await dwellCtrl.runHealthCheckCycle("probe_1", baseMs + 10_000);
  await dwellCtrl.runHealthCheckCycle("probe_2", baseMs + 20_000);
  assert.equal(recoveredNotified, 0); // Blocked by dwell time
  await dwellCtrl.runHealthCheckCycle("probe_3", baseMs + 65_000);
  assert.equal(recoveredNotified, 1); // Confirmed after 3 healthy + dwell elapsed!
  assert.equal(dwellCtrl.getState(), "BACKUP_SUPABASE"); // Still keeps Supabase as single writer until Stage 4 sync!
});

test("when both Neon and Supabase fail, transitions to FAILED and triggers alert", async () => {
  let alerted = 0;
  const controller = new DbFailoverController({
    getPrimaryPool: () => makeDummyPool("read_fail"),
    getFallbackPool: () => makeDummyPool("read_fail"),
    isAutoMode: () => true,
    hasPendingFallbackSync: () => false,
    onAlert: () => { alerted += 1; },
    policy: { failureThreshold: 3, probeRetryCount: 2, probeRetryDelayMs: 0 },
  });

  const res = await controller.reportPrimaryError(Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }));
  assert.equal(res.failedOver, false);
  assert.equal(controller.getState(), "FAILED");
  assert.equal(controller.getSingleWriterDb(), "none");
  assert.equal(alerted, 1);
  assert.equal(controller.getSnapshot().recentEvents[0].eventType, "both_dbs_failed");
});

test("query_error (unique/fk/syntax) NEVER triggers failover or increments failure counter", async () => {
  const controller = new DbFailoverController({
    getPrimaryPool: () => makeDummyPool("ok"),
    getFallbackPool: () => makeDummyPool("ok"),
    isAutoMode: () => true,
    hasPendingFallbackSync: () => false,
    policy: { failureThreshold: 2, probeRetryCount: 2, probeRetryDelayMs: 0 },
  });

  for (let i = 0; i < 5; i++) {
    const res = await controller.reportPrimaryError(Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" }));
    assert.equal(res.failedOver, false);
  }
  assert.equal(controller.getState(), "PRIMARY_NEON");
  assert.equal(controller.getSnapshot().consecutivePrimaryFailures, 0);
});

test("rapid sequential setStateManual transitions persist in order using evt.toState pool", async () => {
  const order: string[] = [];
  const makeAuditPool = (label: string) => ({
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("INSERT INTO his_db_sync_history")) {
        const after = typeof params[10] === "string" ? JSON.parse(params[10]) : params[10];
        if (label === "fallback") await new Promise((r) => setTimeout(r, 20));
        order.push(`${label}:${after?.haState}`);
      }
      return { rows: [], rowCount: 0 };
    },
  }) as unknown as Pool;

  const controller = new DbFailoverController({
    getPrimaryPool: () => makeAuditPool("primary"),
    getFallbackPool: () => makeAuditPool("fallback"),
    isAutoMode: () => true,
    hasPendingFallbackSync: () => false,
  });

  controller.setStateManual("BACKUP_SUPABASE", "test_1", 1000);
  controller.setStateManual("VERIFYING", "test_2", 1001);
  controller.setStateManual("PRIMARY_NEON", "test_3", 1002);

  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(order, [
    "fallback:BACKUP_SUPABASE",
    "fallback:VERIFYING",
    "primary:PRIMARY_NEON",
  ]);
});
