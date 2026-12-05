import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, expect, it, vi } from 'vitest';

import { readOwnedAttachment, readSignedMedia, resolveModelFile } from './ownedMedia';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function fixture() {
  vi.stubEnv('S3_BUCKET', 'fixture');
  vi.stubEnv('S3_ENDPOINT', 'https://objects.example.test');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  vi.stubEnv('INTERNAL_APP_URL', 'http://localhost');
  const signed = new URL('https://objects.example.test/fixture/image.png');
  signed.search = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': 'test/20000101/test/s3/aws4_request',
    'X-Amz-Date': '20000101T000000Z',
    'X-Amz-Expires': '30',
    'X-Amz-Signature': '0'.repeat(64),
    'X-Amz-SignedHeaders': 'host',
  }).toString();
  return signed;
}

it('keeps unsigned, foreign and unconfigured media on the ordinary fetch path', () => {
  const signed = fixture();
  vi.stubEnv('S3_INTERNAL_ENDPOINT', '');
  expect(readSignedMedia(signed.href)).toBeUndefined();
  vi.stubEnv('S3_INTERNAL_ENDPOINT', 'http://localhost');
  expect(readSignedMedia(signed.origin + signed.pathname)).toBeUndefined();
  const foreign = new URL(signed);
  foreign.hostname = 'other.example.test';
  expect(readSignedMedia(foreign.href)).toBeUndefined();
  signed.searchParams.append('X-Amz-Expires', '50');
  expect(readSignedMedia(signed.href)).toBeUndefined();
});

it('forwards the original signed GET and Host for media and discards HEAD bodies', async () => {
  const signed = fixture();
  const requests: Array<[string | undefined, string | undefined, string | undefined]> = [];
  const storage = createServer((req, res) => {
    requests.push([req.method, req.headers.host, req.url]);
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': 3 });
    res.end('abc');
  });
  storage.listen(0, '127.0.0.1');
  await once(storage, 'listening');
  try {
    vi.stubEnv(
      'S3_INTERNAL_ENDPOINT',
      'http://127.0.0.1:' + (storage.address() as AddressInfo).port,
    );
    expect(await (await readSignedMedia(signed.href))?.text()).toBe('abc');
    const head = await readOwnedAttachment(signed.href, 1000, 'HEAD');
    expect(head?.response.body).toBeNull();
    expect(head?.response.headers.get('content-type')).toBe('image/png');
    await head?.dispose();
    const expectedGet = ['GET', signed.host, signed.pathname + signed.search];
    expect(requests).toEqual([expectedGet, expectedGet]);
    await expect(readSignedMedia(signed.href, { maxBytes: 2 })).rejects.toThrow('size limit');
  } finally {
    storage.closeAllConnections();
    await new Promise<void>((resolve) => storage.close(() => resolve()));
  }
});

it('resolves only an owned media record and its validated storage redirect', async () => {
  const signed = fixture();
  vi.stubEnv('S3_INTERNAL_ENDPOINT', 'http://localhost');
  const proxy = 'https://app.example.test/f/fixture';
  const fetcher = vi
    .fn()
    .mockResolvedValue(new Response(null, { status: 302, headers: { location: signed.href } }));
  vi.stubGlobal('fetch', fetcher);
  expect(await resolveModelFile(proxy, { id: 'other' })).toBe(proxy);
  expect(await resolveModelFile(proxy, { id: 'fixture', fileType: 'application/pdf' })).toBe(proxy);
  expect(fetcher).not.toHaveBeenCalled();
  expect(await resolveModelFile(proxy, { id: 'fixture', fileType: 'image/png' })).toBe(signed.href);
  expect(fetcher.mock.calls[0][1].redirect).toBe('manual');
  fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await resolveModelFile(proxy, { id: 'fixture' })).toBe('');
  fetcher.mockResolvedValueOnce(
    new Response(null, { status: 302, headers: { location: 'https://other.example.test/image' } }),
  );
  await expect(resolveModelFile(proxy, { id: 'fixture' })).rejects.toThrow('redirect');
});
