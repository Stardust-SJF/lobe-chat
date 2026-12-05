import { FileModel } from '@/database/models/file';
import { getServerDB } from '@/database/server';

export const qqFileAccess =
  (userId?: string, workspaceId?: string | null) => async (fileId: string) =>
    Boolean(
      userId &&
      (await new FileModel(await getServerDB(), userId, workspaceId ?? undefined).findById(fileId)),
    );
