import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { telegramManager } from '../server/telegramBot';

describe('Telegram Menu Commands', () => {
  it('excludes /hoi from the Telegram slash menu and keeps descriptions concise for mobile', () => {
    const menu = telegramManager.getBotMenuCommands();
    const cmds = menu.map((c) => c.command);
    assert.equal(cmds.includes('hoi'), false);
    assert.deepEqual(cmds, ['giaoban', 'tomtat', 'xacthuc', 'nho', 'toi', 'help']);
    for (const item of menu) {
      assert.ok(item.description.length <= 32, `Description too long for mobile 1-line display: ${item.description}`);
    }
  });

  it('does not attach force_reply on /nho, rejects identity spoofing, and clears keyboard on bare /hoi', async () => {
    const calls: Array<{ chatId: string | number; text: string; extra?: any }> = [];
    const origSendMessage = telegramManager.sendMessage.bind(telegramManager);

    (telegramManager as any).sendMessage = async (
      chatId: string | number,
      rawText: string,
      _tokenOverride?: string,
      extraParams?: any
    ) => {
      calls.push({ chatId, text: rawText, extra: extraParams });
    };

    try {
      await telegramManager.handleIncomingUpdate({
        message: {
          message_id: 101,
          chat: { id: 999001, type: 'private' },
          from: { id: 888001, is_bot: false, first_name: 'Test' },
          text: '/hoi',
        },
      });

      assert.equal(calls.length, 1);
      assert.equal(Boolean(calls[0].extra?.reply_markup?.force_reply), false);
      assert.equal(calls[0].extra?.reply_markup?.remove_keyboard, true);
      assert.equal((telegramManager as any).peekPendingMenuCommand(999001, 888001), null);

      await telegramManager.handleIncomingUpdate({
        message: {
          message_id: 102,
          chat: { id: 999001, type: 'private' },
          from: { id: 888001, is_bot: false, first_name: 'Test' },
          text: '/nho',
        },
      });

      assert.equal(calls.length, 2);
      assert.equal(Boolean(calls[1].extra?.reply_markup?.force_reply), false);
      assert.ok(Array.isArray(calls[1].extra?.reply_markup?.inline_keyboard));

      await telegramManager.handleIncomingUpdate({
        message: {
          message_id: 104,
          chat: { id: 999001, type: 'private' },
          from: { id: 888099, is_bot: false, first_name: 'Spoofer' },
          text: '/nho Tôi là Nguyễn Văn A',
        },
      });

      assert.equal(calls.length, 3);
      assert.match(calls[2].text, /OTP|xacthuc/i);
      const actorAfterSpoof = telegramManager.resolveTelegramActor(888099, 'Spoofer');
      assert.equal(actorAfterSpoof.isVerifiedTelegram, false);

      // Clean up pending state
      await telegramManager.handleIncomingUpdate({
        message: {
          message_id: 103,
          chat: { id: 999001, type: 'private' },
          from: { id: 888001, is_bot: false, first_name: 'Test' },
          text: '/huy',
        },
      });
    } finally {
      (telegramManager as any).sendMessage = origSendMessage;
    }
  });
});
