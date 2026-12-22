import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearPostgresQuotaCircuit,
  createPostgresQuotaError,
  getPostgresQuotaCircuitState,
  isPostgresQuotaCircuitOpen,
  isPostgresQuotaExceededError,
  POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI,
  recordPostgresQuotaExceeded,
} from '../server/dbQuotaGuard';
import { parseDbStatusPayload } from '../src/utils/postgresStatus';

test('isPostgresQuotaExceededError detects Neon quota exhaustion messages and ignores generic errors', () => {
  assert.equal(
    isPostgresQuotaExceededError(
      new Error('Your account or project has exceeded the quota. Upgrade your plan to increase limits.')
    ),
    true
  );
  assert.equal(
    isPostgresQuotaExceededError(new Error('Project exceeded data transfer quota for this billing cycle')),
    true
  );
  assert.equal(
    isPostgresQuotaExceededError(new Error('compute time quota exceeded')),
    true
  );
  assert.equal(
    isPostgresQuotaExceededError({ cause: new Error('public network transfer limit quota exceeded') }),
    true
  );
  assert.equal(isPostgresQuotaExceededError(createPostgresQuotaError()), true);

  assert.equal(isPostgresQuotaExceededError(new Error('Connection terminated due to connection timeout')), false);
  assert.equal(isPostgresQuotaExceededError(new Error('sorry, too many clients already')), false);
  assert.equal(isPostgresQuotaExceededError(new Error('syntax error at or near "SELECT"')), false);
  assert.equal(isPostgresQuotaExceededError(null), false);
});

test('quota circuit breaker opens, throttles duplicate logs, expires, and clears cleanly', () => {
  clearPostgresQuotaCircuit();
  const baseMs = 1_700_000_000_000;
  const cooldownMs = 60_000;
  const neonErr = new Error(
    'Your account or project has exceeded the quota. Upgrade your plan to increase limits.'
  );

  assert.equal(isPostgresQuotaCircuitOpen(baseMs), false);

  const first = recordPostgresQuotaExceeded(neonErr, baseMs, cooldownMs);
  assert.equal(first.tripped, true);
  assert.equal(first.shouldLog, true);
  assert.equal(first.retryAfterMs, cooldownMs);
  assert.equal(first.message, POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI);
  assert.equal(isPostgresQuotaCircuitOpen(baseMs + 10_000), true);

  const duplicate = recordPostgresQuotaExceeded(neonErr, baseMs + 15_000, cooldownMs);
  assert.equal(duplicate.tripped, true);
  assert.equal(duplicate.shouldLog, false);
  assert.equal(duplicate.retryAfterMs, 45_000);

  const nonQuota = recordPostgresQuotaExceeded(new Error('ETIMEDOUT'), baseMs + 20_000, cooldownMs);
  assert.equal(nonQuota.tripped, false);
  assert.equal(nonQuota.shouldLog, false);

  assert.equal(getPostgresQuotaCircuitState(baseMs + cooldownMs + 1).open, false);

  const afterExpiry = recordPostgresQuotaExceeded(neonErr, baseMs + cooldownMs + 10, cooldownMs);
  assert.equal(afterExpiry.tripped, true);
  assert.equal(afterExpiry.shouldLog, true);

  clearPostgresQuotaCircuit();
  assert.equal(isPostgresQuotaCircuitOpen(baseMs + cooldownMs + 20), false);
});

test('parseDbStatusPayload preserves quotaExceeded, retryAfterMs, and exact server error message', () => {
  const parsed = parseDbStatusPayload(true, 200, {
    configured: true,
    connected: false,
    quotaExceeded: true,
    retryAfterMs: 300_000,
    bucketCount: 0,
    reportArchiveCount: 0,
    authenticated: false,
    error: POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI,
  });

  assert.equal(parsed.kind, 'configured');
  if (parsed.kind === 'configured') {
    assert.equal(parsed.connected, false);
    assert.equal(parsed.quotaExceeded, true);
    assert.equal(parsed.retryAfterMs, 300_000);
    assert.equal(parsed.errorMessage, POSTGRES_QUOTA_EXCEEDED_MESSAGE_VI);
  }
});
