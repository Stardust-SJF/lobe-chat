// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import { QQMessageService } from './service';

afterEach(() => vi.unstubAllEnvs());

describe('QQ message tool attachments', () => {
  it('delivers a direct message with a native media receipt, and sends no empty text', async () => {
    const api = {
      sendC2CMedia: vi.fn().mockResolvedValue({ id: 'native-id' }),
      sendC2CMessage: vi.fn(),
      uploadMediaBytes: vi.fn().mockResolvedValue({ file_info: 'receipt' }),
    };
    const state = await new QQMessageService(api as any).sendDirectMessage({
      attachments: [{ data: 'YWI=', name: 'test.zip', type: 'file' }],
      content: '',
      platform: 'qq',
      userId: 'owner',
    });
    expect(state).toMatchObject({ attachmentsDelivered: 1, messageId: 'native-id' });
    expect(api.sendC2CMedia).toHaveBeenCalledWith('owner', 'receipt');
    expect(api.sendC2CMessage).not.toHaveBeenCalled();
  });
  it('refuses to read an unowned local file and reports zero file messages', async () => {
    vi.stubEnv('APP_URL', 'https://chat.example.com');
    const api = { sendC2CMedia: vi.fn(), uploadC2CRichMedia: vi.fn(), uploadMediaBytes: vi.fn() };
    const access = vi.fn().mockResolvedValue(false);
    const state = await new QQMessageService(api as any, access).sendMessage({
      attachments: [
        {
          data: '',
          fetchUrl: 'https://chat.example.com/f/file_other?download=1',
          type: 'file',
          trustedUrl: true,
        } as any,
      ],
      channelId: 'c2c:owner',
      content: '',
      platform: 'qq',
    });
    expect(access).toHaveBeenCalledWith('file_other');
    expect(state.attachmentsDelivered).toBe(0);
    expect(state.attachmentFailures?.[0].detail).toMatch(/not available/);
    expect(api.sendC2CMedia).not.toHaveBeenCalled();
    expect(api.uploadC2CRichMedia).not.toHaveBeenCalled();
  });
  it('uses the triggering group message for both legs and preserves the file receipt on text failure', async () => {
    const api = {
      appId: 'app',
      sendGroupMedia: vi.fn().mockResolvedValue({ id: 'file-card' }),
      sendGroupMessage: vi.fn().mockRejectedValue(new Error('QQ {"code":40034105}')),
      uploadMediaBytes: vi.fn().mockResolvedValue({ file_info: 'receipt' }),
    };
    const run = {
      bot: {
        applicationId: 'app',
        inboundMessageId: 'incoming',
        platform: 'qq',
        platformThreadId: 'qq:group:one',
      },
      toolCallId: 'call',
    };
    const params = {
      attachments: [{ data: 'YWJj', type: 'file' as const }],
      channelId: 'group:one',
      content: 'caption',
      platform: 'qq' as const,
      replyTo: '',
    };
    const service = new QQMessageService(api as any);
    const state = await service.sendMessage(params, run);
    expect(state.attachmentReceipts?.[0].messageId).toBe('file-card');
    expect(state.textDelivery).toEqual({ detail: 'QQ error 40034105', status: 'failed' });
    const media = api.sendGroupMedia.mock.calls[0][2];
    const text = api.sendGroupMessage.mock.calls[0][2];
    expect(media.msgId).toBe('incoming');
    expect(text.msgId).toBe(media.msgId);
    expect(text.msgSeq).not.toBe(media.msgSeq);
    await service.sendMessage(params, run);
    expect(api.sendGroupMedia.mock.calls[1][2]).toEqual(media);
    await service.sendMessage({ ...params, channelId: 'group:two' }, run);
    expect(api.sendGroupMedia.mock.calls[2][2]).toBeUndefined();
    await service.sendMessage(params, {
      ...run,
      bot: { ...run.bot, applicationId: 'different-app' },
    });
    expect(api.sendGroupMedia.mock.calls[3][2]).toBeUndefined();
  });

  it('keeps a successful text receipt even when file upload fails', async () => {
    const api = {
      sendGroupMessage: vi.fn().mockResolvedValue({ id: 'text-only' }),
      uploadMediaBytes: vi.fn().mockRejectedValue(new Error('QQ {"code":850019}')),
    };
    const state = await new QQMessageService(api as any).sendMessage({
      attachments: [{ data: 'YWI=', type: 'file' }],
      channelId: 'group:test',
      content: 'caption',
      platform: 'qq',
      replyTo: 'explicit',
    });
    expect(state.attachmentsDelivered).toBe(0);
    expect(state.attachmentFailures?.[0].detail).toBe('QQ error 850019');
    expect(state.textDelivery).toEqual({ messageId: 'text-only', status: 'sent' });
    expect(api.sendGroupMessage.mock.calls[0][2].msgId).toBe('explicit');
  });
});
