import { createHash } from 'node:crypto';
import { type FileHandle, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const DIRECT_LIMIT = 5 * 1024 * 1024;
export const QQ_FILE_LIMIT = 200 * 1024 * 1024;
const PREFIX_BYTES = 10_002_432;

export type QQFileType = 1 | 2 | 3 | 4;
export type QQMediaSource = AsyncIterable<Uint8Array>;
type Post = <T>(path: string, body: Record<string, unknown>) => Promise<T>;
interface UploadPlan {
  block_size: number | string;
  parts: { block_size?: number | string; index: number; presigned_url: string }[];
  upload_config?: { retry_delay?: number; retry_timeout?: number };
  upload_id: string;
}
interface Receipt {
  file_info: string;
}

async function readPart(file: FileHandle, offset: number, length: number) {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(bytes, filled, length - filled, offset + filled);
    if (!bytesRead) throw new Error('QQ upload source ended before the last part');
    filled += bytesRead;
  }
  return bytes;
}

async function putPart(rawUrl: string, bytes: Buffer, plan: UploadPlan) {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('Invalid QQ part destination');
  const deadline =
    Date.now() + Math.min(300, Math.max(1, plan.upload_config?.retry_timeout || 300)) * 1000;
  for (let attempt = 1; ; attempt++) {
    let status = 0;
    try {
      const res = await fetch(url, {
        body: new Uint8Array(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        ) as Uint8Array<ArrayBuffer>,
        method: 'PUT',
        redirect: 'error',
        signal: AbortSignal.timeout(Math.max(1, Math.min(60_000, deadline - Date.now()))),
      });
      status = res.status;
      await res.body?.cancel();
      if (res.ok) return;
    } catch {
      /* Only retry this idempotent PUT, never the chat message. */
    }
    const delay = Math.max(1, plan.upload_config?.retry_delay || 1) * 1000;
    if (
      (status && status < 500 && status !== 408 && status !== 429) ||
      attempt >= 3 ||
      Date.now() + delay >= deadline
    )
      throw new Error(`QQ part upload failed (HTTP ${status || 'unavailable'})`);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

export async function uploadQQMedia(
  post: Post,
  threadType: 'group' | 'c2c',
  target: string,
  type: QQFileType,
  name: string,
  source: QQMediaSource,
): Promise<Receipt> {
  const route =
    '/v2/' + (threadType === 'group' ? 'groups' : 'users') + '/' + encodeURIComponent(target);
  const fileName =
    name
      .split(/[/\\]/)
      .pop()
      ?.replaceAll(/[\r\n\0]/g, '_') || 'attachment';
  const common = { file_name: fileName, file_type: type, srv_send_msg: false };
  const md5 = createHash('md5'),
    sha1 = createHash('sha1'),
    prefix = createHash('md5');
  let size = 0,
    dir: string | undefined,
    file: FileHandle | undefined;
  let small: Buffer[] = [];
  try {
    for await (const chunk of source) {
      const buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (size + buffer.length > QQ_FILE_LIMIT) throw new Error('QQ attachment exceeds 200 MB');
      md5.update(buffer);
      sha1.update(buffer);
      if (size < PREFIX_BYTES) prefix.update(buffer.subarray(0, PREFIX_BYTES - size));
      size += buffer.length;
      if (!file && size <= DIRECT_LIMIT) {
        small.push(Buffer.from(buffer));
        continue;
      }
      if (!file) {
        dir = await mkdtemp(path.join(tmpdir(), 'qq-upload-'));
        file = await open(path.join(dir, 'body'), 'wx+', 0o600);
        for (const part of small) await file.writeFile(part);
        small = [];
      }
      await file.writeFile(buffer);
    }
    let result: Receipt;
    if (!file) {
      result = await post(route + '/files', {
        ...common,
        file_data: Buffer.concat(small, size).toString('base64'),
      });
    } else {
      const plan = await post<UploadPlan>(route + '/upload_prepare', {
        file_name: fileName,
        file_size: String(size),
        file_type: type,
        md5: md5.digest('hex'),
        md5_10m: prefix.digest('hex'),
        sha1: sha1.digest('hex'),
      });
      const block = Number(plan.block_size);
      if (
        !plan.upload_id ||
        !Number.isSafeInteger(block) ||
        block < 1 ||
        !Array.isArray(plan.parts) ||
        plan.parts.length !== Math.ceil(size / block)
      )
        throw new Error('QQ returned an incomplete multipart upload plan');
      const parts = [...plan.parts].sort((a, b) => a.index - b.index);
      // QQ deployments use either zero- or one-based indices. Echo their indices for acknowledgement.
      const first = parts[0]?.index;
      if (first !== 0 && first !== 1) throw new Error('Invalid first QQ upload part');
      for (const [position, part] of parts.entries()) {
        const length = Math.min(block, size - position * block);
        if (
          part.index !== position + first ||
          (part.block_size !== undefined && ![block, length].includes(Number(part.block_size)))
        )
          throw new Error('Invalid QQ upload part layout');
        const bytes = await readPart(file, position * block, length);
        await putPart(part.presigned_url, bytes, plan);
        const ack = await post<{ code?: number }>(route + '/upload_part_finish', {
          block_size: String(length),
          md5: createHash('md5').update(bytes).digest('hex'),
          part_index: part.index,
          upload_id: plan.upload_id,
        });
        if (ack?.code) throw new Error(`QQ refused upload part (code ${ack.code})`);
      }
      result = await post(route + '/files', { ...common, upload_id: plan.upload_id });
    }
    if (!result?.file_info) throw new Error('QQ returned no media receipt');
    return result;
  } finally {
    try {
      await file?.close();
    } finally {
      if (dir) await rm(dir, { force: true, recursive: true });
    }
  }
}
