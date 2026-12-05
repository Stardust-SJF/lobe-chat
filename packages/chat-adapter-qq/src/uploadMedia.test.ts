// @vitest-environment node
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { uploadQQMedia } from './uploadMedia';

const MB = 1024 * 1024;
const hash = (algo: string, data: Buffer) => createHash(algo).update(data).digest('hex');
afterEach(() => vi.unstubAllGlobals());

describe('QQ owned attachment upload', () => {
  it('directly submits exactly five MiB with the actual file name and no source URL', async () => {
    const b = Buffer.alloc(5 * MB, 67);
    const post = vi.fn(async () => ({ file_info: 'file' }));
    await uploadQQMedia(post as any, 'c2c', 'owner', 4, 'dir/sample.zip', Readable.from([b]));
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]).toEqual([
      '/v2/users/owner/files',
      {
        file_data: b.toString('base64'),
        file_name: 'sample.zip',
        file_type: 4,
        srv_send_msg: false,
      },
    ]);
  });
  it('streams large input and acknowledges exactly the bytes sent for every part', async () => {
    const b = Buffer.alloc(11 * MB + 37, 61);
    b.fill(81, 5 * MB);
    b.fill(123, 10 * MB);
    const block = 5 * MB,
      chunks: Buffer[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_: URL, opts: RequestInit) => {
        expect(opts.redirect).toBe('error');
        expect(opts.headers).toBeUndefined();
        chunks.push(Buffer.from(opts.body as Uint8Array));
        return new Response(null, { status: 200 });
      }),
    );
    const post = vi.fn(async (route: string, body: any) => {
      if (route.endsWith('/upload_prepare')) {
        expect(body).toEqual({
          file_type: 4,
          file_name: 'test.zip',
          file_size: String(b.length),
          md5: hash('md5', b),
          sha1: hash('sha1', b),
          md5_10m: hash('md5', b.subarray(0, 10_002_432)),
        });
        return {
          upload_id: 'task',
          block_size: String(block),
          parts: [2, 0, 1].map((index) => ({
            index,
            presigned_url: 'https://cos.example/part/' + index,
            block_size: String(Math.min(block, b.length - index * block)),
          })),
        };
      }
      if (route.endsWith('/upload_part_finish')) {
        const bytes = chunks[body.part_index];
        expect(body).toEqual({
          part_index: chunks.length - 1,
          md5: hash('md5', bytes),
          block_size: String(bytes.length),
          upload_id: 'task',
        });
        return {};
      }
      expect(route).toBe('/v2/groups/group/files');
      expect(body).toEqual({
        file_type: 4,
        file_name: 'test.zip',
        srv_send_msg: false,
        upload_id: 'task',
      });
      return { file_info: 'finished' };
    });
    expect(
      await uploadQQMedia(
        post as any,
        'group',
        'group',
        4,
        'test.zip',
        Readable.from([b.subarray(0, 2 * MB), b.subarray(2 * MB)]),
      ),
    ).toEqual({ file_info: 'finished' });
    expect(Buffer.concat(chunks).equals(b)).toBe(true);
  });
  it('never merges a rejected PUT', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 })),
    );
    const post = vi.fn(async () => ({
      upload_id: 'task',
      block_size: 6 * MB,
      parts: [{ index: 1, presigned_url: 'https://cos.example/part' }],
    }));
    await expect(
      uploadQQMedia(
        post as any,
        'c2c',
        'owner',
        4,
        'test.zip',
        Readable.from([Buffer.alloc(5 * MB + 1)]),
      ),
    ).rejects.toThrow('HTTP 403');
    expect(post).toHaveBeenCalledTimes(1);
  });
});
