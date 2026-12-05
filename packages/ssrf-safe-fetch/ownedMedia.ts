import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

const imageLimit = 32 * 1024 * 1024;
const signedFields = new Set([
  'X-Amz-Algorithm',
  'X-Amz-Credential',
  'X-Amz-Date',
  'X-Amz-Expires',
  'X-Amz-SignedHeaders',
  'X-Amz-Signature',
  'X-Amz-Content-Sha256',
  'x-id',
  'X-Amz-Security-Token',
  'x-amz-checksum-mode',
  'response-content-disposition',
  'response-content-type',
]);

function parse(raw?: string): URL | undefined {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (!url.username && !url.password && !url.hash) return url;
  } catch {
    /* ordinary non-URL file keys use the existing resolver */
  }
}

function storageOrigin() {
  const url = parse(process.env.S3_INTERNAL_ENDPOINT);
  if (url && ['http:', 'https:'].includes(url.protocol) && url.pathname === '/' && !url.search)
    return url;
}

function signedObject(raw: string) {
  const url = parse(raw);
  const bucket = process.env.S3_BUCKET;
  if (
    !url ||
    !bucket ||
    url.protocol !== 'https:' ||
    url.origin !== parse(process.env.S3_ENDPOINT)?.origin
  )
    return;
  const prefix = '/' + bucket + '/';
  if (
    !url.pathname.startsWith(prefix) ||
    url.pathname.length <= prefix.length ||
    url.pathname.includes('//') ||
    /%2f|%5c|%00/i.test(url.pathname)
  )
    return;
  const q = url.searchParams;
  for (const key of q.keys()) if (!signedFields.has(key) || q.getAll(key).length !== 1) return;
  if (
    q.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256' ||
    q.get('X-Amz-SignedHeaders') !== 'host' ||
    !/^\d{8}T\d{6}Z$/.test(q.get('X-Amz-Date') || '') ||
    !/^\d{1,6}$/.test(q.get('X-Amz-Expires') || '') ||
    !/^[^/]+\/\d{8}\/[^/]+\/s3\/aws4_request$/.test(q.get('X-Amz-Credential') || '') ||
    !/^[0-9a-f]{64}$/.test(q.get('X-Amz-Signature') || '') ||
    (q.has('x-id') && q.get('x-id') !== 'GetObject') ||
    (q.has('X-Amz-Content-Sha256') && q.get('X-Amz-Content-Sha256') !== 'UNSIGNED-PAYLOAD')
  )
    return;
  return url;
}

function filePath(value: string) {
  const url = parse(value);
  if (
    url &&
    url.origin === parse(process.env.APP_URL)?.origin &&
    /^\/f\/[a-zA-Z0-9_-]+$/.test(url.pathname) &&
    !url.search
  )
    return url.pathname;
}

async function resolveFile(path: string, signal: AbortSignal) {
  const app = parse(process.env.INTERNAL_APP_URL);
  if (
    !app ||
    app.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(app.hostname)
  )
    throw new Error('Expected a loopback application listener');
  const response = await fetch(new URL(path, app.origin), { redirect: 'manual', signal });
  await response.body?.cancel();
  if (response.status >= 400) return { status: response.status };
  const object = signedObject(response.headers.get('location') || '');
  if (![302, 307].includes(response.status) || !object) throw new Error('Unexpected file redirect');
  return { object };
}

// Connect only to the administrator-configured storage origin. Preserve the signed
// Host, path and query so storage verifies the original GET. Never replay a redirect.
function getObject(
  endpoint: URL,
  object: URL,
  signal: AbortSignal,
  limit: number,
  headersOnly = false,
) {
  const request = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      endpoint,
      {
        method: 'GET',
        path: object.pathname + object.search,
        headers: { Host: object.host },
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const headers = new Headers();
        for (const key of ['content-type', 'content-length', 'etag', 'last-modified']) {
          const value = res.headers[key];
          if (typeof value === 'string') headers.set(key, value);
        }
        if (status !== 200 || headersOnly) {
          res.destroy();
          resolve(new Response(null, { status, headers }));
          return;
        }
        if (Number(headers.get('content-length')) > limit) {
          res.destroy();
          reject(new Error('Attachment exceeds size limit'));
          return;
        }
        async function* bounded() {
          let bytes = 0;
          try {
            for await (const chunk of res) {
              bytes += chunk.length;
              if (bytes > limit) throw new Error('Attachment exceeds size limit');
              yield chunk;
            }
          } finally {
            res.destroy();
          }
        }
        const body = Readable.toWeb(Readable.from(bounded(), { objectMode: false }));
        resolve(new Response(body as ReadableStream<Uint8Array>, { status, headers }));
      },
    );
    req.once('error', reject);
    req.end();
  });
}

export function readSignedMedia(
  value: string,
  options: { maxBytes?: number; signal?: AbortSignal } = {},
  ceiling = imageLimit,
) {
  const endpoint = storageOrigin();
  const object = signedObject(value);
  if (!endpoint || !object) return;
  const timeout = AbortSignal.timeout(30_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const limit =
    options.maxBytes && options.maxBytes > 0 ? Math.min(options.maxBytes, ceiling) : ceiling;
  return getObject(endpoint, object, signal, limit).then((response) => {
    if (!response.ok) throw new Error('Storage returned HTTP ' + response.status);
    return response;
  });
}

// Only call with a URL obtained from the file service for an authorized record.
export async function resolveModelFile(
  value: string,
  file: { id?: string | null; fileType?: string | null },
) {
  if (
    !storageOrigin() ||
    !process.env.INTERNAL_APP_URL ||
    !file.id ||
    (file.fileType && !/^(image|audio|video)\//.test(file.fileType))
  )
    return value;
  const path = filePath(value);
  if (!path || path !== '/f/' + file.id) return value;
  const result = await resolveFile(path, AbortSignal.timeout(15_000));
  if (result.object) return result.object.href;
  if (result.status === 403 || result.status === 404) return '';
  throw new Error('File service returned HTTP ' + result.status);
}

export function readOwnedAttachment(value: string, timeout: number, method: string) {
  const endpoint = storageOrigin();
  if (!endpoint || !['GET', 'HEAD'].includes(method)) return;
  const path = process.env.INTERNAL_APP_URL ? filePath(value) : undefined;
  const object = signedObject(value);
  if (!path && !object) return;
  const signal = AbortSignal.timeout(timeout);
  return (async () => {
    const ref = object ? { object } : await resolveFile(path!, signal);
    const response = ref.object
      ? await getObject(endpoint, ref.object, signal, Infinity, method === 'HEAD')
      : new Response(null, { status: ref.status });
    return {
      response,
      dispose: async () => {
        if (!response.bodyUsed) await response.body?.cancel();
      },
    };
  })();
}
