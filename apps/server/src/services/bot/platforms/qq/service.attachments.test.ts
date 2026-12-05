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
});
