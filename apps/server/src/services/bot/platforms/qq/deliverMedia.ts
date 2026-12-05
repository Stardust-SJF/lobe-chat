import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import type { QQApiClient } from '@lobechat/chat-adapter-qq';
import { readOwnedAttachment, readSignedMedia } from '@lobechat/ssrf-safe-fetch/ownedMedia';

import type { BotMessageAttachment } from '../types';

export type QQFileAccess = (fileId: string) => Promise<boolean>;
const limit = 200 * 1024 * 1024;
const types = { audio: 3, file: 4, image: 1, video: 2 } as const;
type MediaThread = 'c2c' | 'group';

async function upload(
  api: QQApiClient,
  thread: MediaThread,
  target: string,
  att: BotMessageAttachment,
  access?: QQFileAccess,
) {
  const type = types[att.type] ?? 4,
    name = att.name || 'attachment';
  if (att.data !== undefined) {
    if (att.data.length > 4 * Math.ceil(limit / 3)) throw new Error('QQ attachment exceeds 200 MB');
    return api.uploadMediaBytes(
      thread,
      target,
      type,
      name,
      Readable.from([Buffer.from(att.data, 'base64')]),
    );
  }
  if (!att.fetchUrl) throw new Error('No attachment URL or data');
  const url = new URL(att.fetchUrl);
  const signed = readSignedMedia(att.fetchUrl, { maxBytes: limit }, limit);
  let owned: Awaited<ReturnType<typeof readOwnedAttachment>>;
  if (!signed && process.env.APP_URL && url.origin === new URL(process.env.APP_URL).origin) {
    const match = /^\/f\/([\w-]+)$/.exec(url.pathname);
    if (
      match &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (!url.search || url.search === '?download=1')
    ) {
      if (att.trustedUrl !== true && !(await access?.(match[1])))
        throw new Error('File is not available to this bot');
      owned = await readOwnedAttachment(url.origin + url.pathname, 120_000, 'GET');
    }
  }
  if (signed || owned) {
    const response = signed ? await signed : owned!.response;
    try {
      if (!response.ok || !response.body)
        throw new Error(`Private file read failed (HTTP ${response.status})`);
      if (Number(response.headers.get('content-length')) > limit)
        throw new Error('QQ attachment exceeds 200 MB');
      return await api.uploadMediaBytes(
        thread,
        target,
        type,
        name,
        Readable.fromWeb(response.body as NodeReadableStream),
      );
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
      await owned?.dispose();
    }
  }
  return thread === 'group'
    ? api.uploadGroupRichMedia(target, type, att.fetchUrl)
    : api.uploadC2CRichMedia(target, type, att.fetchUrl);
}

export async function deliverQQMedia(
  api: QQApiClient,
  thread: MediaThread,
  target: string,
  att: BotMessageAttachment,
  access?: QQFileAccess,
  reply?: { msgId?: string; msgSeq?: number },
) {
  const receipt = await upload(api, thread, target, att, access);
  if (!receipt.file_info) throw new Error('QQ returned no file_info');
  const send = thread === 'group' ? api.sendGroupMedia.bind(api) : api.sendC2CMedia.bind(api);
  return reply ? send(target, receipt.file_info, reply) : send(target, receipt.file_info);
}

// The Message tool must report an attachment failure instead of claiming text or a fallback link as delivery.
export async function sendQQToolAttachments(
  api: QQApiClient,
  thread: MediaThread,
  target: string,
  attachments: BotMessageAttachment[],
  access?: QQFileAccess,
  replyTo?: string,
) {
  let attachmentsDelivered = 0,
    messageId: string | undefined;
  const attachmentFailures = [];
  for (const [index, att] of attachments.entries()) {
    try {
      const result = await deliverQQMedia(
        api,
        thread,
        target,
        { ...att, trustedUrl: false },
        access,
        replyTo ? { msgId: replyTo, msgSeq: index + 1 } : undefined,
      );
      if (!result?.id) throw new Error('QQ did not confirm the media message with an ID');
      messageId = result.id;
      attachmentsDelivered++;
    } catch (error) {
      const raw = error instanceof Error ? error.message : 'QQ file delivery failed';
      // QQ error bodies may contain signed URLs. Surface only the numeric platform error.
      const code = /"code"\s*:\s*(\d+)/.exec(raw)?.[1];
      const detail = code
        ? 'QQ error ' + code
        : raw.replaceAll(/https?:\/\/[^\s"']+/g, '[URL]').slice(0, 240);
      attachmentFailures.push({
        detail,
        name: att.name,
        reason: 'upload-failed' as const,
        type: att.type,
      });
    }
  }
  return {
    attachmentsDelivered,
    ...(attachmentFailures.length ? { attachmentFailures } : {}),
    messageId,
  };
}
