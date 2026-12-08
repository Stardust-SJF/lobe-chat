import { getFileProxyUrl } from '@/server/services/file';
import { resolveAttachmentMetadata } from '@/server/services/file/resolveAttachments';

import type { HeteroDispatchDeps, HeteroRun } from './types';

type Image = { id: string; url: string };

/** Resolve only structured, message-bound image references on the designated device. */
export async function resolveDeviceMessageImages(
  deps: Pick<
    HeteroDispatchDeps,
    'db' | 'includeShareVisitor' | 'messageModel' | 'userId' | 'workspaceId'
  >,
  run: HeteroRun,
  deviceId: string | undefined,
  images: Image[] | undefined,
): Promise<Image[] | undefined> {
  if (
    !images?.length ||
    !deviceId ||
    deviceId !== process.env.DEVICE_MESSAGE_IMAGE_TARGET ||
    deps.includeShareVisitor
  )
    return images;
  const proxyIds = new Set(
    images
      .filter((image) => image.id && image.url === getFileProxyUrl(image.id))
      .map((image) => image.id),
  );
  if (!proxyIds.size) return images;

  const [message] = await deps.messageModel.queryByIds([run.userMessageId], {
    omitReasoningContent: true,
    viewModelPluginState: true,
  });
  const boundIds = new Set(message?.imageList?.map((image) => image.id));
  if (
    message?.role !== 'user' ||
    message.topicId !== run.topicId ||
    [...proxyIds].some((id) => !boundIds.has(id))
  )
    throw new Error('Device image is not attached to this user message');

  const files = await resolveAttachmentMetadata({
    db: deps.db,
    fileIds: [...proxyIds],
    userId: deps.userId,
    workspaceId: deps.workspaceId,
  });
  const urls = new Map(files.map((file) => [file.id, file.url]));
  return images.map((image) => {
    if (!proxyIds.has(image.id) || image.url !== getFileProxyUrl(image.id)) return image;
    const url = urls.get(image.id);
    if (!url) throw new Error('Device image is no longer accessible');
    return { ...image, url };
  });
}
