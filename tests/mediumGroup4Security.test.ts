import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAuthRateKeys,
  checkAuthRateLimited,
  clearAuthFailures,
  consumeFixedWindowRateLimit,
  recordAuthFailure,
  resolveTrustedClientIp,
  sanitizePublicServerError,
} from '../server/postgresSync';
import { resolveSpreadsheetId } from '../src/utils/caseReportParser';
import {
  isValidSpreadsheetId,
  sanitizeExternalUrl,
  sanitizePhoneHref,
} from '../src/utils/safeUrl';

describe('MEDIUM Group 4: Multi-Tier Auth Rate Limiting & Fixed Window Limiter', () => {
  it('chuẩn hóa IP tin cậy từ Express req.ip/socket và không đọc raw x-forwarded-for', () => {
    assert.equal(resolveTrustedClientIp({ ip: '::ffff:192.168.1.25', socket: {} as never }), '192.168.1.25');
    assert.equal(resolveTrustedClientIp({ ip: '', socket: { remoteAddress: '::ffff:10.0.0.5' } as never }), '10.0.0.5');
    assert.equal(resolveTrustedClientIp({ ip: '', socket: {} as never }), 'unknown');
  });

  it('giới hạn theo bộ ba pairKey (10), idKey (20), ipKey (30) để chống xoay IP hoặc tấn công nhiều tài khoản', () => {
    const now = Date.now() + 10_000_000;
    const baseUser = `med4_target_${Math.random().toString(36).slice(2, 8)}`;

    // 1) Pair limit: 10 thất bại cùng IP + tài khoản bị khóa
    const pairKey = buildAuthRateKeys('198.51.100.1', baseUser);
    for (let i = 0; i < 10; i++) {
      assert.equal(checkAuthRateLimited(pairKey, now), false);
      recordAuthFailure(pairKey, now);
    }
    assert.equal(checkAuthRateLimited(pairKey, now), true);

    // 2) Distributed brute-force across IPs against same account hits idKey limit (20)
    const rotatedIpKey = buildAuthRateKeys('198.51.100.2', baseUser);
    for (let i = 0; i < 10; i++) {
      assert.equal(checkAuthRateLimited(rotatedIpKey, now), false);
      recordAuthFailure(rotatedIpKey, now);
    }
    // 10 + 10 = 20 total failures for baseUser -> third IP is immediately blocked via idKey
    const thirdIpKey = buildAuthRateKeys('198.51.100.3', baseUser);
    assert.equal(checkAuthRateLimited(thirdIpKey, now), true);

    // 3) Clear pair resets pairKey without clearing global IP/ID pressure; different clean IP+ID remains allowed
    clearAuthFailures(pairKey);
    const cleanOther = buildAuthRateKeys('203.0.113.9', `clean_${baseUser}`);
    assert.equal(checkAuthRateLimited(cleanOther, now), false);

    // 4) Single IP spraying 30 different usernames hits ipKey limit (30)
    const sprayIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
    for (let i = 0; i < 30; i++) {
      const k = buildAuthRateKeys(sprayIp, `spray_${i}_${baseUser}`);
      assert.equal(checkAuthRateLimited(k, now), false);
      recordAuthFailure(k, now);
    }
    assert.equal(checkAuthRateLimited(buildAuthRateKeys(sprayIp, `fresh_${baseUser}`), now), true);
  });

  it('consumeFixedWindowRateLimit khóa khi vượt ngưỡng và mở lại khi hết cửa sổ thời gian', () => {
    const tracker = new Map<string, { count: number; resetAt: number }>();
    const t0 = 1_700_000_000_000;
    assert.equal(consumeFixedWindowRateLimit(tracker, 'ai:u1', 3, 60_000, t0), true);
    assert.equal(consumeFixedWindowRateLimit(tracker, 'ai:u1', 3, 60_000, t0 + 100), true);
    assert.equal(consumeFixedWindowRateLimit(tracker, 'ai:u1', 3, 60_000, t0 + 200), true);
    assert.equal(consumeFixedWindowRateLimit(tracker, 'ai:u1', 3, 60_000, t0 + 300), false);
    // Hết cửa sổ 60s -> được cấp lại lượt
    assert.equal(consumeFixedWindowRateLimit(tracker, 'ai:u1', 3, 60_000, t0 + 60_001), true);
  });
});

describe('MEDIUM Group 4: Sanitized Public Errors', () => {
  it('ẩn hoàn toàn chi tiết SQL, PostgreSQL driver và stack trace trên lỗi hệ thống', () => {
    const sqlErr = new Error('SELECT id FROM app_users WHERE relation "app_users" violates constraint');
    assert.equal(
      sanitizePublicServerError(sqlErr, 'Không thể xử lý yêu cầu.'),
      'Không thể xử lý yêu cầu.'
    );

    const connErr = new Error('connect ECONNREFUSED 10.0.0.8:5432 at Pool.connect (pg/lib/index.js:42)');
    assert.equal(
      sanitizePublicServerError(connErr, 'Lỗi kết nối dữ liệu.'),
      'Lỗi kết nối dữ liệu.'
    );
  });

  it('giữ lại thông báo nghiệp vụ rõ ràng đối với lỗi 4xx tường minh không chứa thông tin nội bộ', () => {
    const clientErr = Object.assign(new Error('Không tìm thấy tệp đính kèm hợp lệ.'), { statusCode: 400 });
    assert.equal(
      sanitizePublicServerError(clientErr, 'Lỗi hệ thống.'),
      'Không tìm thấy tệp đính kèm hợp lệ.'
    );

    const unannotatedErr = new Error('Unexpected internal error');
    assert.equal(
      sanitizePublicServerError(unannotatedErr, 'Lỗi máy chủ.'),
      'Lỗi máy chủ.'
    );
  });
});

describe('MEDIUM Group 4: Safe URLs & Google Spreadsheet ID Validation', () => {
  it('chặn các URL độc hại (javascript:, data:, vbscript:, file:, user:pass@host) và chỉ cho phép http/https hoặc /api/files/*', () => {
    assert.equal(sanitizeExternalUrl('javascript:alert(1)'), '');
    assert.equal(sanitizeExternalUrl('  JaVaScRiPt:fetch("https://evil.test")'), '');
    assert.equal(sanitizeExternalUrl('data:text/html,<script>alert(1)</script>'), '');
    assert.equal(sanitizeExternalUrl('vbscript:msgbox(1)'), '');
    assert.equal(sanitizeExternalUrl('file:///etc/passwd'), '');
    assert.equal(sanitizeExternalUrl('https://drive.google.com@evil.example/phish'), '');
    assert.equal(sanitizeExternalUrl('/api/files/../../../etc/passwd'), '');

    assert.equal(
      sanitizeExternalUrl('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view'),
      'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view'
    );
    assert.equal(
      sanitizeExternalUrl('/api/files/att_abc123?download=1'),
      '/api/files/att_abc123?download=1'
    );
    assert.equal(
      sanitizeExternalUrl('/api/files/att_abc123', { allowInternalFiles: false }),
      ''
    );
  });

  it('làm sạch liên kết tel: và chặn injection qua số điện thoại', () => {
    assert.equal(sanitizePhoneHref('0912 345 678'), 'tel:0912345678');
    assert.equal(sanitizePhoneHref('+84 912-345-678'), 'tel:+84912345678');
    assert.equal(sanitizePhoneHref('javascript:alert(1)'), '#');
    assert.equal(sanitizePhoneHref('12'), '#');
  });

  it('xác thực chặt mã Google Spreadsheet ID để chống chèn đường dẫn hoặc tham số lạ', () => {
    assert.equal(isValidSpreadsheetId('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'), true);
    assert.equal(isValidSpreadsheetId('../../other/endpoint?foo=bar'), false);
    assert.equal(isValidSpreadsheetId('short'), false);
    assert.equal(isValidSpreadsheetId('1AbCdEfGhIjKlMnOp#fragment'), false);

    assert.equal(
      resolveSpreadsheetId('https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0'),
      '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'
    );
    assert.equal(resolveSpreadsheetId('https://docs.google.com/spreadsheets/d/../../evil'), null);
    assert.equal(resolveSpreadsheetId('https://evil.example/not-a-sheet'), null);
  });
});
