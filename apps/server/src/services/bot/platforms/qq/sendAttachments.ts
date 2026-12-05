import { randomUUID } from 'node:crypto';

import type { QQApiClient } from '@lobechat/chat-adapter-qq';
import debug from 'debug';

import type { BotMessageAttachment } from '../types';
import { deliverQQMedia, type QQFileAccess, qqReplyOptions } from './deliverMedia';

const log = debug('bot-platform:qq:send-attachments');

const renderTextLink = (att: BotMessageAttachment): string => {
  const name = att.name ?? att.type;
  if (att.fetchUrl) return `📎 ${name}: ${att.fetchUrl}`;
  return `📎 ${name} (attachment dropped: no public URL)`;
};

type ThreadType = 'group' | 'guild' | 'c2c' | 'dms' | string;

const supportsRichMedia = (threadType: ThreadType): threadType is 'group' | 'c2c' =>
  threadType === 'group' || threadType === 'c2c';

/**
 * Dispatch a text-only message to the right QQ endpoint. Mirrors the
 * `sendQQMessage` helper in `qq/client.ts` but kept private here so the
 * attachments path doesn't pull a circular dep.
 */
const sendText = async (
  api: QQApiClient,
  threadType: ThreadType,
  targetId: string,
  text: string,
  reply?: { msgId: string; msgSeq: number },
): Promise<void> => {
  if (!text.trim()) return;
  switch (threadType) {
    case 'group': {
      if (reply) await api.sendGroupMessage(targetId, text, reply);
      else await api.sendGroupMessage(targetId, text);
      return;
    }
    case 'guild': {
      await api.sendGuildMessage(targetId, text);
      return;
    }
    case 'c2c': {
      await api.sendC2CMessage(targetId, text);
      return;
    }
    case 'dms': {
      await api.sendDmsMessage(targetId, text);
      return;
    }
    default: {
      await api.sendGroupMessage(targetId, text);
    }
  }
};

/**
 * Deliver attachments alongside an outbound QQ reply.
 *
 * Two flavours, chosen by `threadType`:
 *
 * - Group and C2C send owned file bytes or inline data through QQ's upload API.
 *   Public third-party URLs continue through QQ's URL upload.
 * - Guild/DMS attachments use the existing text fallback.
 *
 * Returns the number of attachments successfully delivered as media (not
 * text-link fallbacks).
 */
export const sendQQAttachments = async (
  api: QQApiClient,
  threadType: ThreadType,
  targetId: string,
  attachments: BotMessageAttachment[],
  leadingText?: string,
  access?: QQFileAccess,
  inboundMessageId?: string,
): Promise<number> => {
  const fallbackLines: string[] = [];
  let mediaDelivered = 0;
  const callId = randomUUID();
  const replyTo = threadType === 'group' ? inboundMessageId : undefined;

  if (supportsRichMedia(threadType)) {
    for (const [index, att] of attachments.entries()) {
      if (!att.fetchUrl && att.data === undefined) {
        fallbackLines.push(renderTextLink(att));
        continue;
      }
      try {
        await deliverQQMedia(
          api,
          threadType,
          targetId,
          att,
          access,
          qqReplyOptions(replyTo, callId, 'attachment:' + index),
        );
        mediaDelivered += 1;
      } catch (error) {
        log(
          'sendQQAttachments: failed on %s "%s" — degrading to text link: %O',
          att.type,
          att.name ?? '(unnamed)',
          error,
        );
        fallbackLines.push(renderTextLink(att));
      }
    }
  } else {
    // guild / dms / unknown — all attachments degrade.
    for (const att of attachments) {
      fallbackLines.push(renderTextLink(att));
    }
  }

  const combinedText = [leadingText, fallbackLines.join('\n')]
    .filter((s) => s && s.trim())
    .join('\n\n');
  if (combinedText) {
    try {
      await sendText(
        api,
        threadType,
        targetId,
        combinedText,
        qqReplyOptions(replyTo, callId, 'text'),
      );
    } catch (error) {
      log('sendQQAttachments: text leg failed: %O', error);
      if (replyTo && !mediaDelivered) throw error;
    }
  }
  return mediaDelivered;
};
