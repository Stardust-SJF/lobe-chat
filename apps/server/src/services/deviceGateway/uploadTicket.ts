import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const DEVICE_UPLOAD_LIMIT = 200 * 1024 * 1024;

interface Target {
  deviceId: string;
  userId: string;
  workingDirectory: string;
  workspaceId?: string | null;
}

const safePath = (value: string) =>
  path.posix.isAbsolute(value) &&
  !/[\\\p{Cc}]/u.test(value) &&
  value.split('/').every((part) => part !== '.' && part !== '..');

const inside = (root: string, directory: string) => {
  const relative = path.posix.relative(root, directory);
  return relative !== '..' && !relative.startsWith('../') && !path.posix.isAbsolute(relative);
};

export function getDeviceUploadRoot(target: Target) {
  const root = process.env.DEVICE_FILE_UPLOAD_ROOT;
  if (
    !root ||
    !safePath(root) ||
    !process.env.DEVICE_FILE_UPLOAD_KEY_FILE ||
    !process.env.DEVICE_FILE_UPLOAD_OWNER ||
    target.workspaceId ||
    target.userId !== process.env.DEVICE_FILE_UPLOAD_OWNER ||
    target.deviceId !== process.env.DEVICE_FILE_UPLOAD_DEVICE ||
    !safePath(target.workingDirectory) ||
    !inside(root, target.workingDirectory)
  )
    return;
  return root;
}

/** Authorizes one create-only upload to a specific name and directory for two minutes. */
export function issueDeviceUploadTicket(
  target: Target & { directory: string; name: string; size: number },
) {
  const root = getDeviceUploadRoot(target);
  const { directory, name, size } = target;
  if (
    !root ||
    !safePath(directory) ||
    !inside(target.workingDirectory, directory) ||
    !name ||
    name === '.' ||
    name === '..' ||
    /[/\\\p{Cc}]/u.test(name) ||
    Buffer.byteLength(name) > 255 ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > DEVICE_UPLOAD_LIMIT
  ) {
    throw new Error('File or destination is not available for upload');
  }
  const relativeFile = path.posix.relative(root, path.posix.join(directory, name));
  return signTicket({ path: relativeFile, size });
}

export function supportsPermanentFileDeletion(target: Target) {
  return process.env.DEVICE_FILE_DELETE_ENABLED === '1' && Boolean(getDeviceUploadRoot(target));
}

export function issueDeviceDeleteTicket(
  target: Target & { path: string; kind?: 'file' | 'directory' },
  registeredRoots: string[] = [],
) {
  const root = getDeviceUploadRoot(target);
  if (
    !root ||
    !supportsPermanentFileDeletion(target) ||
    !safePath(target.path) ||
    target.path.endsWith('/') ||
    !inside(target.workingDirectory, target.path) ||
    !path.posix.relative(target.workingDirectory, target.path) ||
    (target.kind === 'directory' &&
      registeredRoots.some((registered) => inside(target.path, registered)))
  ) {
    throw new Error('File is not available for permanent deletion');
  }
  return signTicket(
    {
      ...(target.kind === 'directory' ? { kind: 'directory' as const } : {}),
      path: path.posix.relative(root, target.path),
    },
    'DELETE:',
  );
}

function signTicket(claims: { path: string; size?: number; kind?: 'directory' }, domain = '') {
  const key = readFileSync(process.env.DEVICE_FILE_UPLOAD_KEY_FILE!, 'ascii').trim();
  if (!/^[a-f0-9]{64}$/u.test(key)) throw new Error('Device file signing key is unavailable');
  const payload = Buffer.from(
    JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) + 120, id: randomUUID() }),
  ).toString('base64url');
  const tag = createHmac('sha256', Buffer.from(key, 'hex'))
    .update(domain)
    .update(payload)
    .digest('base64url');
  return payload + '.' + tag;
}
