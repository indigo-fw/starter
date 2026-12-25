import { createHash } from 'node:crypto';

const ENDPOINT = 'https://s3.example.test';

/** A bucket in memory behind `fetch`. It knows only what the stores use and opens no connection. */
export function fakeS3(bucket = 'files') {
  const objects = new Map<
    string,
    { bytes: Buffer; headers: Record<string, string> }
  >();
  const requests: string[] = [];
  const state = { status: 0 };
  const answer = (
    status: number,
    body: Uint8Array | null = null,
    headers: Record<string, string> = {}
  ) => new Response(body && new Uint8Array(body), { status, headers });
  return {
    objects,
    requests,
    state,
    env: {
      S3_ENDPOINT: ENDPOINT,
      S3_REGION: 'test-1',
      S3_BUCKET: bucket,
      S3_ACCESS_KEY_ID: 'key',
      S3_SECRET_ACCESS_KEY: 'secret',
    },
    put(name: string, bytes: Buffer) {
      objects.set(name, { bytes, headers: {} });
    },
    async fetch(input: string | URL | Request, init: RequestInit = {}) {
      const url = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(init.headers);
      const method = init.method ?? 'GET';
      const path = decodeURIComponent(url.pathname);
      if (url.origin !== ENDPOINT) throw new TypeError('Unexpected host');
      const name = path.slice(bucket.length + 2);
      requests.push(`${method} ${name}`);
      if (
        !path.startsWith(`/${bucket}/`) ||
        !headers
          .get('authorization')
          ?.startsWith('AWS4-HMAC-SHA256 Credential=key/')
      )
        return answer(403);
      if (state.status) return answer(state.status);
      const source = headers.get('x-amz-copy-source');
      if (method === 'PUT' && source) {
        const found = objects.get(
          decodeURIComponent(source).slice(bucket.length + 2)
        );
        if (!found) return answer(404);
        objects.set(name, found);
        return answer(200);
      }
      if (method === 'PUT') {
        const bytes = Buffer.from(
          await new Response(init.body as BodyInit).arrayBuffer()
        );
        const hash = createHash('sha256').update(bytes).digest('hex');
        if (hash !== headers.get('x-amz-content-sha256')) return answer(400);
        objects.set(name, {
          bytes,
          headers: Object.fromEntries(
            [...headers].filter(([key]) =>
              ['content-type', 'x-amz-acl'].includes(key)
            )
          ),
        });
        return answer(200);
      }
      if (method === 'DELETE') {
        objects.delete(name);
        return answer(204);
      }
      const bytes = objects.get(name)?.bytes;
      if (!bytes) return answer(404);
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '');
      const part = range
        ? bytes.subarray(Number(range[1]), Number(range[2]) + 1)
        : bytes;
      return answer(range ? 206 : 200, method === 'HEAD' ? null : part, {
        etag: `"${createHash('md5').update(bytes).digest('hex')}"`,
        'content-length': String(part.length),
        ...(range && {
          'content-range': `bytes ${range[1]}-${range[2]}/${bytes.length}`,
        }),
      });
    },
  };
}
