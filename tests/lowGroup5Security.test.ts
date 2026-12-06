import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_SSE_STREAMS_PER_USER,
  MAX_TOTAL_SSE_STREAMS,
  registerActiveSseStream,
} from '../server/postgresSync';
import {
  isValidTelegramBotToken,
  sanitizeTelegramErrorMessage,
  sanitizeTelegramLinkUrl,
  telegramManager,
} from '../server/telegramBot';

describe('LOW Group 5: Telegram Token Validation, Redaction & Safe Markdown Links', () => {
  it('xác thực chặt định dạng Telegram Bot Token để chặn ký tự điều hướng đường dẫn', () => {
    assert.equal(isValidTelegramBotToken('123456789:AAH_valid_Token_Payload_1234567890'), true);
    assert.equal(isValidTelegramBotToken('bot123456789:AAH_valid_Token_Payload_1234567890'), true);
    assert.equal(isValidTelegramBotToken('123456789:AAH/../../sendMessage?x=1'), false);
    assert.equal(isValidTelegramBotToken('not-a-token'), false);
    assert.equal(isValidTelegramBotToken(''), false);
  });

  it('ẩn Telegram Bot Token và thông tin SQL/nội bộ trong thông báo lỗi trả về client', () => {
    const rawNetErr = new Error(
      'request to https://api.telegram.org/bot123456789:AAH_SuperSecret_Token_Value_1234/getMe failed'
    );
    const cleaned = sanitizeTelegramErrorMessage(rawNetErr);
    assert.equal(cleaned.includes('AAH_SuperSecret_Token_Value_1234'), false);
    assert.equal(cleaned.includes('bot[REDACTED]'), true);

    const sqlErr = new Error('SELECT token FROM app_meta relation "app_meta" error');
    assert.equal(
      sanitizeTelegramErrorMessage(sqlErr, 'Lỗi kết nối Telegram Bot.'),
      'Lỗi kết nối Telegram Bot.'
    );
  });

  it('làm sạch liên kết markdown Telegram và từ chối URL chứa thông tin xác thực lừa đảo', () => {
    assert.equal(
      sanitizeTelegramLinkUrl('https://docs.google.com/spreadsheets/d/abc123/edit'),
      'https://docs.google.com/spreadsheets/d/abc123/edit'
    );
    assert.equal(sanitizeTelegramLinkUrl('https://telegram.org@evil.example/login'), null);
    assert.equal(sanitizeTelegramLinkUrl('javascript:alert(1)'), null);

    const formatted = (
      telegramManager as unknown as {
        formatMarkdownToTelegramHtml: (text: string) => string;
      }
    ).formatMarkdownToTelegramHtml(
      'Xem [Tài liệu](https://drive.google.com/file/d/123) và [Giả mạo](https://drive.google.com@evil.test/x)'
    );
    assert.equal(
      formatted.includes('<a href="https://drive.google.com/file/d/123">Tài liệu</a>'),
      true
    );
    assert.equal(formatted.includes('evil.test'), false);
    assert.equal(formatted.includes('Giả mạo'), true);
  });
});

describe('LOW Group 5: SSE Stream Capacity Guard', () => {
  it('tự động đóng luồng SSE cũ nhất của cùng tài khoản khi vượt ngưỡng MAX_SSE_STREAMS_PER_USER', () => {
    const registry = new Map<string, Set<() => void>>();
    const closed: string[] = [];

    assert.equal(MAX_SSE_STREAMS_PER_USER, 8);
    assert.equal(MAX_TOTAL_SSE_STREAMS, 200);

    for (let i = 1; i <= 10; i++) {
      registerActiveSseStream(
        'USR-SSE-TEST',
        () => {
          closed.push(`stream-${i}`);
        },
        registry,
        8
      );
    }

    assert.equal(registry.get('USR-SSE-TEST')?.size, 8);
    assert.deepEqual(closed, ['stream-1', 'stream-2']);
  });
});
