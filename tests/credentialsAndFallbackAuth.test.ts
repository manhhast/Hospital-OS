import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateNonPgAccessPolicy,
  hashPasswordScrypt,
  verifyBootstrapAdminCredential,
  verifyStoredCredentialStrict,
} from '../server/postgresSync';
import { verifyTelegramWebhookRequest } from '../server/telegramBot';
import { resolveNonPgAttendanceActor } from '../server/attendanceStore';
import { DEFAULT_ATTENDANCE_SETTINGS } from '../src/utils/attendanceSymbolsSeed';

describe('CRITICAL Group 2: No Hardcoded Fallback Passwords', () => {
  it('từ chối đăng nhập/đổi mật khẩu nếu tài khoản chưa có mật khẩu (không chấp nhận 123456 hay admin)', () => {
    assert.deepEqual(verifyStoredCredentialStrict(undefined, '123456'), {
      valid: false,
      reason: 'MISSING_PASSWORD',
    });
    assert.deepEqual(verifyStoredCredentialStrict('', 'admin'), {
      valid: false,
      reason: 'MISSING_PASSWORD',
    });

    const hashed = hashPasswordScrypt('MyStrongPass#2026');
    assert.deepEqual(verifyStoredCredentialStrict(hashed, 'MyStrongPass#2026'), {
      valid: true,
    });
    assert.deepEqual(verifyStoredCredentialStrict(hashed, '123456'), {
      valid: false,
      reason: 'MISMATCH',
    });
  });

  it('không cho phép đăng nhập Admin mặc định bằng "admin" khi chưa cấu hình INITIAL_ADMIN_PASSWORD', () => {
    assert.deepEqual(verifyBootstrapAdminCredential('admin', undefined), {
      valid: false,
      reason: 'BOOTSTRAP_PASSWORD_NOT_SET',
    });
    assert.deepEqual(verifyBootstrapAdminCredential('admin', ''), {
      valid: false,
      reason: 'BOOTSTRAP_PASSWORD_NOT_SET',
    });
    assert.deepEqual(verifyBootstrapAdminCredential('admin', 'short'), {
      valid: false,
      reason: 'BOOTSTRAP_PASSWORD_NOT_SET',
    });

    assert.deepEqual(verifyBootstrapAdminCredential('admin', 'HospitalStrongBoot!99'), {
      valid: false,
      reason: 'MISMATCH',
    });
    assert.deepEqual(
      verifyBootstrapAdminCredential('HospitalStrongBoot!99', 'HospitalStrongBoot!99'),
      { valid: true }
    );
  });
});

describe('CRITICAL Group 2: Telegram Webhook Fail-Closed Secret Verification', () => {
  it('đóng cổng webhook (503) khi chưa cấu hình TELEGRAM_WEBHOOK_SECRET', () => {
    const resEmpty = verifyTelegramWebhookRequest({
      configuredSecret: '',
      providedHeader: 'anything',
    });
    assert.equal(resEmpty.valid, false);
    if (!resEmpty.valid) assert.equal(resEmpty.status, 503);

    const resUnset = verifyTelegramWebhookRequest({
      configuredSecret: undefined,
      providedHeader: undefined,
    });
    assert.equal(resUnset.valid, false);
    if (!resUnset.valid) assert.equal(resUnset.status, 503);
  });

  it('từ chối (401) khi thiếu hoặc sai x-telegram-bot-api-secret-token và chấp nhận khi khớp', () => {
    const missing = verifyTelegramWebhookRequest({
      configuredSecret: 'tg-secret-token-very-strong-01',
      providedHeader: '',
    });
    assert.equal(missing.valid, false);
    if (!missing.valid) assert.equal(missing.status, 401);

    const wrong = verifyTelegramWebhookRequest({
      configuredSecret: 'tg-secret-token-very-strong-01',
      providedHeader: 'tg-secret-token-wrong',
    });
    assert.equal(wrong.valid, false);
    if (!wrong.valid) assert.equal(wrong.status, 401);

    const ok = verifyTelegramWebhookRequest({
      configuredSecret: 'tg-secret-token-very-strong-01',
      providedHeader: 'tg-secret-token-very-strong-01',
    });
    assert.equal(ok.valid, true);
  });
});

describe('CRITICAL Group 2: Non-PG Fallback Auth & Header Spoofing Hardening', () => {
  it('từ chối truy cập (fail_closed / 503) trong môi trường production nếu thiếu PostgreSQL', () => {
    assert.equal(evaluateNonPgAccessPolicy('production', false), 'fail_closed');
    assert.equal(evaluateNonPgAccessPolicy('production', true), 'use_pg_auth');
    assert.equal(evaluateNonPgAccessPolicy('development', false), 'dev_preview');

    assert.throws(
      () => resolveNonPgAttendanceActor('production', DEFAULT_ATTENDANCE_SETTINGS),
      (err: any) => err?.statusCode === 503
    );
  });

  it('chế độ dev không dùng PostgreSQL vẫn dùng ngữ cảnh cố định LOCAL-DEV-PREVIEW, không đọc header giả mạo', () => {
    const actor = resolveNonPgAttendanceActor('development', DEFAULT_ATTENDANCE_SETTINGS);
    assert.equal(actor.actorId, 'LOCAL-DEV-PREVIEW');
  });
});
