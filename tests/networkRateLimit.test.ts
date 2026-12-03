import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearHttpRateLimit,
  getRateLimitRemainingMs,
  isRateLimitCooldownActive,
  markHttpRateLimited,
  parseRetryAfterMs
} from '../src/utils/networkRateLimit.ts';

test('parseRetryAfterMs handles numeric seconds, empty values, and HTTP dates', () => {
  assert.equal(parseRetryAfterMs(null), null);
  assert.equal(parseRetryAfterMs(''), null);
  assert.equal(parseRetryAfterMs('0'), null);
  assert.equal(parseRetryAfterMs('45'), 45000);

  const futureDate = new Date(Date.now() + 20_000).toUTCString();
  const parsedFuture = parseRetryAfterMs(futureDate);
  assert.ok(parsedFuture !== null && parsedFuture > 0 && parsedFuture <= 21_000);
});

test('markHttpRateLimited applies exponential backoff capped at 120s and respects Retry-After', () => {
  clearHttpRateLimit();
  const baseNow = 1_000_000;

  assert.equal(isRateLimitCooldownActive(baseNow), false);
  assert.equal(getRateLimitRemainingMs(baseNow), 0);

  // 1st hit -> 30s
  const delay1 = markHttpRateLimited(null, baseNow);
  assert.equal(delay1, 30_000);
  assert.equal(isRateLimitCooldownActive(baseNow + 10_000), true);
  assert.equal(isRateLimitCooldownActive(baseNow + 30_000), false);

  // 2nd hit -> 60s
  const delay2 = markHttpRateLimited(null, baseNow + 31_000);
  assert.equal(delay2, 60_000);

  // 3rd hit -> capped at 120s
  const delay3 = markHttpRateLimited('300', baseNow + 92_000);
  assert.equal(delay3, 120_000);

  clearHttpRateLimit();
  assert.equal(isRateLimitCooldownActive(baseNow + 92_000), false);
});
