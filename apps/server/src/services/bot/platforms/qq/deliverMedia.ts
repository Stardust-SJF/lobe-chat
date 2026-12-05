import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import type {
  MessageSendContext,
  SendMessageParams,
  SendMessageState,
} from '@lobechat/builtin-tool-message/executionRuntime';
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
  if (att.data?.trim()) {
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

const errorDetail = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : 'QQ delivery failed';
  const code = /"code"\s*:\s*(\d+)/.exec(raw)?.[1];
  return code ? 'QQ error ' + code : raw.replaceAll(/https?:\/\/[^\s"']+/g, '[URL]').slice(0, 240);
};

// QQ deduplicates by (msg_id, msg_seq). Derive a stable sequence per tool call
// and leg so a replay does not double-send. Low sequences are used by the chat adapter.
export function qqReplyOptions(msgId: string | undefined, callId: string, leg: string) {
  if (!msgId) return undefined;
  const hash = createHash('sha256').update(callId).update('\0').update(leg).digest();
  return { msgId, msgSeq: 64 + (hash.readUInt32BE(0) % (0x7fffffff - 64)) };
}

// The Message tool must report an attachment failure instead of claiming text or a fallback link as delivery.
export async function sendQQToolAttachments(
  api: QQApiClient,
  thread: MediaThread,
  target: string,
  attachments: BotMessageAttachment[],
  access?: QQFileAccess,
  replyTo?: string,
  callId: string = randomUUID(),
) {
  let attachmentsDelivered = 0,
    messageId: string | undefined;
  const attachmentFailures = [];
  const attachmentReceipts = [];
  for (const [index, att] of attachments.entries()) {
    try {
      const result = await deliverQQMedia(
        api,
        thread,
        target,
        { ...att, trustedUrl: false },
        access,
        qqReplyOptions(replyTo, callId, 'attachment:' + index),
      );
      if (!result?.id) throw new Error('QQ did not confirm the media message with an ID');
      messageId = result.id;
      attachmentReceipts.push({ messageId: result.id, name: att.name, type: att.type });
      attachmentsDelivered++;
    } catch (error) {
      attachmentFailures.push({
        detail: errorDetail(error),
        name: att.name,
        reason: 'upload-failed' as const,
        type: att.type,
      });
    }
  }
  return {
    attachmentReceipts,
    attachmentsDelivered,
    ...(attachmentFailures.length ? { attachmentFailures } : {}),
    messageId,
  };
}

export async function sendQQToolMessage(
  api: QQApiClient,
  thread: MediaThread,
  target: string,
  params: SendMessageParams,
  access?: QQFileAccess,
  context?: MessageSendContext,
): Promise<SendMessageState> {
  const bot = context?.bot;
  const sameGroup =
    thread === 'group' &&
    bot?.platform === 'qq' &&
    bot.applicationId === api.appId &&
    bot.platformThreadId === 'qq:group:' + target;
  const replyTo = params.replyTo?.trim() || (sameGroup ? bot?.inboundMessageId : undefined);
  const callId = context?.toolCallId || randomUUID();
  const state: SendMessageState = {
    ...(await sendQQToolAttachments(
      api,
      thread,
      target,
      params.attachments ?? [],
      access,
      replyTo,
      callId,
    )),
    channelId: params.channelId,
    platform: 'qq',
  };
  if (!params.content?.trim()) return state;
  try {
    const send = thread === 'group' ? api.sendGroupMessage.bind(api) : api.sendC2CMessage.bind(api);
    const options = qqReplyOptions(replyTo, callId, 'text');
    const receipt = options
      ? await send(target, params.content, options)
      : await send(target, params.content);
    if (!receipt?.id) throw new Error('QQ did not confirm the text message with an ID');
    state.textDelivery = { messageId: receipt.id, status: 'sent' };
    state.messageId ??= receipt.id;
  } catch (error) {
    state.textDelivery = { detail: errorDetail(error), status: 'failed' };
  }
  return state;
}
