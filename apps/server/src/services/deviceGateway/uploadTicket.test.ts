import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import {
  getDeviceUploadRoot,
  issueDeviceDeleteTicket,
  issueDeviceUploadTicket,
  supportsPermanentFileDeletion,
} from './uploadTicket';

const target = {
  deviceId: 'example',
  directory: '/project/data',
  name: '例.zip',
  size: 12,
  userId: 'owner',
  workingDirectory: '/project',
};
afterEach(() => vi.unstubAllEnvs());
it('binds one filename, destination and size to the configured personal device and owner', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'upload-ticket-'));
  const file = path.join(dir, 'key');
  const key = '42'.repeat(32);
  try {
    writeFileSync(file, key);
    vi.stubEnv('DEVICE_FILE_UPLOAD_KEY_FILE', file);
    vi.stubEnv('DEVICE_FILE_UPLOAD_OWNER', target.userId);
    vi.stubEnv('DEVICE_FILE_UPLOAD_DEVICE', target.deviceId);
    vi.stubEnv('DEVICE_FILE_UPLOAD_ROOT', target.workingDirectory);
    const deletion = { ...target, path: target.directory + '/' + target.name };
    vi.stubEnv('DEVICE_FILE_DELETE_ENABLED', '0');
    expect(supportsPermanentFileDeletion(target)).toBe(false);
    expect(() => issueDeviceDeleteTicket(deletion)).toThrow();
    vi.stubEnv('DEVICE_FILE_DELETE_ENABLED', '1');
    const [deletionBody, deleteTag] = issueDeviceDeleteTicket(deletion).split('.');
    expect(deleteTag).toBe(
      createHmac('sha256', Buffer.from(key, 'hex'))
        .update('DELETE:')
        .update(deletionBody)
        .digest('base64url'),
    );
    expect(JSON.parse(Buffer.from(deletionBody, 'base64url').toString()).path).toBe('data/例.zip');
    for (const change of [
      { path: target.workingDirectory },
      { path: '/project/../etc/config' },
      { path: '/project/dir/' },
      { path: '/other/file' },
      { userId: 'other' },
      { deviceId: 'other' },
      { workspaceId: 'other' },
    ]) {
      expect(() => issueDeviceDeleteTicket({ ...deletion, ...change })).toThrow();
    }
    const folder = { ...deletion, kind: 'directory' as const, path: '/project/sub' };
    const [encodedDir] = issueDeviceDeleteTicket(folder, ['/project']).split('.');
    expect(JSON.parse(Buffer.from(encodedDir, 'base64url').toString())).toMatchObject({
      kind: 'directory',
      path: 'sub',
    });
    for (const protectedPath of ['/project/sub', '/project/sub/nested']) {
      expect(() => issueDeviceDeleteTicket(folder, [protectedPath])).toThrow();
    }
    expect(() => issueDeviceDeleteTicket({ ...folder, path: '/project' })).toThrow();
    const [payload, signature] = issueDeviceUploadTicket(target).split('.');
    expect(signature).toBe(
      createHmac('sha256', Buffer.from(key, 'hex')).update(payload).digest('base64url'),
    );
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toMatchObject({
      path: 'data/例.zip',
      size: 12,
    });
    for (const change of [
      { userId: 'other' },
      { deviceId: 'other' },
      { workspaceId: 'shared' },
      { workingDirectory: '/project-other' },
    ])
      expect(getDeviceUploadRoot({ ...target, ...change })).toBeUndefined();
    for (const change of [
      { directory: '/project/../etc' },
      { directory: '/other' },
      { name: '../file' },
      { size: -1 },
      { size: 201 * 1024 * 1024 },
    ])
      expect(() => issueDeviceUploadTicket({ ...target, ...change })).toThrow();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
