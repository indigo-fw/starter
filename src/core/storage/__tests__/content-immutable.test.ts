// @vitest-environment node
import { getStorage } from '../index';
import { S3Storage } from '../s3';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const bytes = Buffer.from('abc');
const key = 'archive/content-media/en/example.12345678.jpg';
const options = { contentType: 'image/jpeg' };
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function setup(base = 'https://images.invalid') {
  for (const name of [
    'S3_REGION',
    'S3_BUCKET',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
  ])
    vi.stubEnv(name, 'synthetic');
  vi.stubEnv('S3_ENDPOINT', 'https://storage.invalid');
  vi.stubEnv('NEXT_PUBLIC_CDN_URL', base);
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', request);
  return { request, store: new S3Storage() };
}
function object(text: string, type = 'image/jpeg') {
  return new Response(text, {
    headers: { 'content-type': type, 'content-length': '3' },
  });
}
it('conditionally writes one object with the supplied MIME type and signed precondition', async () => {
  const { request, store } = setup();
  request.mockResolvedValueOnce(new Response(null, { status: 200 }));
  await store.putImmutable(key, bytes, options);
  const init = request.mock.calls[0]?.[1];
  expect(init?.method).toBe('PUT');
  const headers = new Headers(init?.headers);
  expect(headers.get('if-none-match')).toBe('*');
  expect(headers.get('authorization')).toContain('if-none-match');
  expect(headers.get('content-type')).toBe(options.contentType);
  expect(store.url(key)).toBe('https://images.invalid/' + key);
  expect(request).toHaveBeenCalledOnce();
});
it('allows exactly matching stored bytes without a second upload', async () => {
  const { request, store } = setup();
  request
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
    .mockResolvedValueOnce(object('abc'));
  await store.putImmutable(key, bytes, options);
  expect(request.mock.calls.map((call) => call[1]?.method)).toEqual([
    'PUT',
    'GET',
  ]);
});
it('refuses inaccessible, short, oversized, conflicting or wrong MIME objects', async () => {
  for (const response of [
    new Response(null, { status: 403 }),
    object('ab'),
    object('abcd'),
    object('xyz'),
    object('abc', 'image/png'),
  ]) {
    const { request, store } = setup();
    request
      .mockResolvedValueOnce(new Response(null, { status: 412 }))
      .mockResolvedValueOnce(response);
    await expect(store.putImmutable(key, bytes, options)).rejects.toThrow();
    expect(request.mock.calls.map((call) => call[1]?.method)).toEqual([
      'PUT',
      'GET',
    ]);
  }
  const { request, store } = setup();
  request.mockResolvedValueOnce(new Response(null, { status: 409 }));
  await expect(store.putImmutable(key, bytes, options)).rejects.toThrow(
    'Conditional'
  );
  expect(request).toHaveBeenCalledOnce();
});
it('keeps the first local file unchanged and rejects conflicting bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'content-' + randomUUID()));
  try {
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('STORAGE_BACKEND', 'filesystem');
    const store = getStorage();
    if (!store.putImmutable) throw Error('Missing local support');
    await store.putImmutable(key, bytes, options);
    await store.putImmutable(key, bytes, options);
    await expect(
      store.putImmutable(key, Buffer.from('xyz'), options)
    ).rejects.toThrow();
    expect(await readFile(join(root, 'uploads', key))).toEqual(bytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['https://images.invalid', 'https://images.invalid/prefix'])(
  'uses a single separator for a public CDN base with a trailing slash at %s',
  (base) => {
    const { request, store } = setup(base + '/');
    const exact = 'content-media/en/Case-Sensitive.abcdef12.jpg';
    expect(store.url(exact)).toBe(base + '/' + exact);
    expect(store.absoluteUrl(exact)).toBe(base + '/' + exact);
    expect(store.url('/' + exact)).toBe(base + '//' + exact);
    expect(request).not.toHaveBeenCalled();
  }
);
