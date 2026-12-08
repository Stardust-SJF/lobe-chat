import { appendAttachedFilesToPrompt } from '@lobechat/heterogeneous-agents';

import { getFileProxyUrl } from '@/server/services/file';
import { resolveAttachmentMetadata } from '@/server/services/file/resolveAttachments';

import type { HeteroDispatchDeps, HeteroRun } from './types';

type Image = { id: string; url: string };
type BotFiles = { ids: string[]; prompt: string };

/** Resolve structured references only after the designated device is authorized. */
export async function resolveDeviceMessageAttachments(
  deps: Pick<
    HeteroDispatchDeps,
    'db' | 'includeShareVisitor' | 'messageModel' | 'userId' | 'workspaceId'
  >,
  run: HeteroRun,
  deviceId: string | undefined,
  images: Image[] | undefined,
  botFiles?: BotFiles,
): Promise<{ imageList: Image[] | undefined; prompt?: string }> {
  if (!deviceId || deviceId !== process.env.DEVICE_MESSAGE_IMAGE_TARGET || deps.includeShareVisitor)
    return { imageList: images };

  const proxyIds = new Set(
    (images ?? [])
      .filter((image) => image.id && image.url === getFileProxyUrl(image.id))
      .map((image) => image.id),
  );
  const fileIds = [...new Set(botFiles?.ids)];
  if (!proxyIds.size && !fileIds.length) return { imageList: images };

  const [message] = await deps.messageModel.queryByIds([run.userMessageId], {
    omitReasoningContent: true,
    viewModelPluginState: true,
  });
  const imageIds = new Set(message?.imageList?.map(({ id }) => id));
  const attachmentIds = new Set(
    [
      ...(message?.fileList ?? []).filter((file) => !file.inaccessible),
      ...(message?.audioList ?? []),
      ...(message?.videoList ?? []),
    ].map(({ id }) => id),
  );
  if (
    message?.id !== run.userMessageId ||
    message.role !== 'user' ||
    message.topicId !== run.topicId ||
    [...proxyIds].some((id) => !imageIds.has(id)) ||
    fileIds.some((id) => !attachmentIds.has(id))
  )
    throw new Error('Device attachment is not attached to this user message');

  const files = await resolveAttachmentMetadata({
    db: deps.db,
    fileIds: [...new Set([...proxyIds, ...fileIds])],
    userId: deps.userId,
    workspaceId: deps.workspaceId,
  });
  const byId = new Map(files.map((file) => [file.id, file]));
  const accessibleFile = (id: string) => {
    const file = byId.get(id);
    if (!file?.url || file.inaccessible)
      throw new Error('Device attachment is no longer accessible');
    return file;
  };
  const imageList = images?.map((image) =>
    proxyIds.has(image.id) && image.url === getFileProxyUrl(image.id)
      ? { ...image, url: accessibleFile(image.id).url }
      : image,
  );
  return {
    imageList,
    ...(botFiles && {
      prompt: appendAttachedFilesToPrompt(botFiles.prompt, fileIds.map(accessibleFile)),
    }),
  };
}
