// @vitest-environment node
import {
  type PrivateBlobLinks,
  getPrivateBlobStore,
  setPrivateBlobLinks,
} from '../private-backend';
import { FilesystemPrivateBlobStore } from '../private-filesystem';
import { privateS3Config, s3Request } from '../private-s3';
import { S3Storage, sha256Hex } from '../s3';
import { fakeS3 } from './fake-s3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let s3: ReturnType<typeof fakeS3>;
let directory: string;
beforeEach(async () => {
  s3 = fakeS3();
  vi.stubGlobal('fetch', s3.fetch);
  directory = await mkdtemp(join(tmpdir(), 'private-s3-'));
  for (const [name, value] of Object.entries(s3.env)) vi.stubEnv(name, value);
  vi.stubEnv('PRIVATE_STORAGE_BACKEND', 's3');
  vi.stubEnv('PRIVATE_STORAGE_DIR', join(directory, 'private'));
  vi.stubEnv('S3_PREFIX', '');
});
afterEach(async () => {
  setPrivateBlobLinks(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});
const bytesOf = async (file: { body: ReadableStream<Uint8Array> }) =>
  Buffer.from(await new Response(file.body).arrayBuffer());
const small = Buffer.from('private picture');
const large = Buffer.alloc(5 * 1024 * 1024, 7);
const nameOf = (key: string) => `private/${key.slice(0, 2)}/${key}`;

it('stores private files without a public permission and reads ranges back', async () => {
  const store = getPrivateBlobStore();
  for (const content of [small, large]) {
    const saved = await store.put(content);
    expect(saved).toEqual({ key: sha256Hex(content), size: content.length });
    expect(s3.objects.get(nameOf(saved.key))?.headers).toEqual({
      'content-type': 'application/octet-stream',
    });
    expect(await store.stat(saved.key)).toEqual(saved);
    expect((await bytesOf(await store.read(saved.key))).equals(content)).toBe(
      true
    );
    const range = { start: 3, end: 9 };
    for (const file of [
      await store.read(saved.key, range),
      await store.readVerified(saved, range),
    ])
      expect((await bytesOf(file)).equals(content.subarray(3, 10))).toBe(true);
    await expect(
      store.read(saved.key, { start: 0, end: content.length })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await store.deleteIfExists(saved.key);
    await store.deleteIfExists(saved.key);
    expect(s3.objects.size).toBe(0);
    await expect(store.stat(saved.key)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  }
});

it('keeps everything it writes in the folder of S3_PREFIX', async () => {
  vi.stubEnv('S3_PREFIX', '/new-app/');
  vi.stubEnv('S3_OBJECT_ACL', 'public-read');
  vi.stubEnv('NEXT_PUBLIC_CDN_URL', 'https://cdn.example.test');
  const { key } = await getPrivateBlobStore().put(small);
  const shared = new S3Storage();
  expect(await shared.upload('2026/12/a b.png', small)).toBe('2026/12/a b.png');
  await shared.copy('2026/12/a b.png', '2026/12/c.png');
  expect(shared.url('2026/12/c.png')).toBe(
    'https://cdn.example.test/new-app/2026/12/c.png'
  );
  expect([...s3.objects.keys()].every((n) => n.startsWith('new-app/'))).toBe(
    true
  );
  expect(s3.objects.get('new-app/2026/12/a b.png')?.headers['x-amz-acl']).toBe(
    'public-read'
  );
  // The private one never gets the public permission.
  expect(
    s3.objects.get('new-app/' + nameOf(key))?.headers['x-amz-acl']
  ).toBeUndefined();
  vi.stubEnv('S3_PREFIX', '');
  await expect(getPrivateBlobStore().stat(key)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  vi.stubEnv('S3_PREFIX', '../other');
  expect(() => getPrivateBlobStore()).toThrow(/S3_PREFIX/);
});

it('refuses changed small files and reports an unavailable storage', async () => {
  const store = getPrivateBlobStore();
  const saved = await store.put(small);
  s3.put(nameOf(saved.key), Buffer.from('private picturf'));
  await expect(store.readVerified(saved)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  s3.state.status = 503;
  await expect(store.stat(saved.key)).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });
  await expect(store.deleteIfExists(saved.key)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  await expect(store.put(small)).rejects.toThrow();
});

it('still reads and deletes files saved on the disk before the change', async () => {
  const saved = await new FilesystemPrivateBlobStore().put(small);
  const store = getPrivateBlobStore();
  expect((await bytesOf(await store.readVerified(saved))).equals(small)).toBe(
    true
  );
  expect(s3.objects.size).toBe(0);
  await store.deleteIfExists(saved.key);
  await expect(store.stat(saved.key)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

it('reads a linked file where it is and notices a replacement', async () => {
  const key = sha256Hex(large);
  s3.put('uploads/clip one.mp4', large);
  const etag = (
    await s3Request(privateS3Config(), 'HEAD', 'uploads/clip one.mp4')
  ).headers
    .get('etag')
    ?.replaceAll('"', '');
  const links = {
    find: vi.fn<PrivateBlobLinks['find']>(async (wanted) =>
      wanted === key
        ? {
            key,
            size: large.length,
            etag,
            open: (headers, signal) =>
              s3Request(privateS3Config(), 'GET', 'uploads/clip one.mp4', {
                headers,
                signal,
              }),
          }
        : null
    ),
    stale: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
  };
  setPrivateBlobLinks(links);
  const store = getPrivateBlobStore();
  const blob = { key, size: large.length };
  expect(await store.stat(key)).toEqual(blob);
  expect(
    await bytesOf(await store.readVerified(blob, { start: 10, end: 19 }))
  ).toHaveLength(10);
  expect((await bytesOf(await store.read(key))).equals(large)).toBe(true);
  expect([...s3.objects.keys()]).toEqual(['uploads/clip one.mp4']);

  // Deleting releases the link. The file itself belongs to the project's own rules.
  await store.deleteIfExists(key);
  expect(links.release).toHaveBeenCalledExactlyOnceWith(key);
  expect(s3.objects.has('uploads/clip one.mp4')).toBe(true);

  s3.put('uploads/clip one.mp4', Buffer.alloc(large.length, 8));
  await expect(store.read(key)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(links.stale).toHaveBeenCalledExactlyOnceWith(key);
});

it('rejects an unknown setting and a missing S3 value', () => {
  vi.stubEnv('S3_BUCKET', '');
  expect(() => getPrivateBlobStore()).toThrow(/S3_BUCKET/);
  vi.stubEnv('PRIVATE_STORAGE_BACKEND', 'tape');
  expect(() => getPrivateBlobStore()).toThrow(/filesystem or s3/);
  vi.stubEnv('PRIVATE_STORAGE_BACKEND', '');
  expect(getPrivateBlobStore()).toBeInstanceOf(FilesystemPrivateBlobStore);
});
