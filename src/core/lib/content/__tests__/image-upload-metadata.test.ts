// @vitest-environment node
import { syncContentImages } from '../image-sync';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';

import type { DbClient } from '@/server/db';

const mock = vi.hoisted(() => ({
  read: vi.fn(),
  list: vi.fn(),
  stat: vi.fn(),
  exists: vi.fn(),
  upload: vi.fn(),
  putImmutable: vi.fn(),
  stored: vi.fn(),
  values: vi.fn(),
}));
vi.mock('fs', () => ({
  readFileSync: mock.read,
  readdirSync: mock.list,
  statSync: mock.stat,
  existsSync: mock.exists,
}));
vi.mock('@/core/storage', () => ({
  getStorage: () => ({
    upload: mock.upload,
    putImmutable: mock.putImmutable,
    exists: mock.stored,
  }),
}));
const bytes = Buffer.from([255, 216, 255, 217]);
beforeEach(() => {
  vi.resetAllMocks();
  mock.exists.mockReturnValue(true);
  mock.upload.mockResolvedValue('stored');
  mock.values.mockResolvedValue([]);
  mock.list.mockImplementation((input: unknown) =>
    basename(String(input)) === 'content'
      ? ['en']
      : ['example.md', 'example.jpg']
  );
  mock.stat.mockImplementation((input: unknown) => ({
    isDirectory: () =>
      !String(input).includes('.md') && !String(input).includes('.jpg'),
  }));
  mock.read.mockImplementation((input: unknown) =>
    String(input).endsWith('.md')
      ? '---\ntitle: Example\nimage: cms://asset/en/example.jpg\n---\nBody'
      : bytes
  );
});
const database = () =>
  ({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }),
    insert: () => ({ values: mock.values }),
  }) as unknown as DbClient;
it('persists image MIME in object storage as well as the native attachment row', async () => {
  expect(await syncContentImages(database())).toMatchObject({
    uploaded: 1,
    missing: 0,
    pointers: 0,
  });
  expect(mock.upload).toHaveBeenCalledWith(
    expect.stringMatching(/^content-media\/en\/example\.[a-f0-9]{8}\.jpg$/),
    bytes,
    { contentType: 'image/jpeg' }
  );
  expect(mock.values).toHaveBeenCalledWith(
    expect.objectContaining({
      mimeType: 'image/jpeg',
      sourcePath: 'en/example.jpg',
      fileSize: bytes.length,
    })
  );
});
it('does not upload or write attachment rows during a dry-run', async () => {
  expect(await syncContentImages(database(), { dryRun: true })).toMatchObject({
    uploaded: 1,
  });
  expect(mock.upload).not.toHaveBeenCalled();
  expect(mock.values).not.toHaveBeenCalled();
});
it('preserves WebP upload metadata instead of assuming every authored image is JPEG', async () => {
  mock.list.mockImplementation((input: unknown) =>
    basename(String(input)) === 'content'
      ? ['en']
      : ['example.md', 'example.webp']
  );
  mock.stat.mockImplementation((input: unknown) => ({
    isDirectory: () =>
      !String(input).endsWith('.md') && !String(input).endsWith('.webp'),
  }));
  mock.read.mockImplementation((input: unknown) =>
    String(input).endsWith('.md')
      ? '---\ntitle: Example\nimage: cms://asset/en/example.webp\n---\nBody'
      : bytes
  );
  await syncContentImages(database());
  expect(mock.upload).toHaveBeenCalledWith(
    expect.stringMatching(/\.webp$/),
    bytes,
    { contentType: 'image/webp' }
  );
  expect(mock.values).toHaveBeenCalledWith(
    expect.objectContaining({ mimeType: 'image/webp' })
  );
});
it('does not record an attachment after storage rejects the upload', async () => {
  mock.upload.mockRejectedValueOnce(new Error('Synthetic storage failure'));
  await expect(syncContentImages(database())).rejects.toThrow(
    'storage failure'
  );
  expect(mock.values).not.toHaveBeenCalled();
});

it('uses a retained namespace without falling back to ordinary uploads', async () => {
  const opts = { retainedPrefix: 'existing/content-media' };
  await syncContentImages(database(), opts);
  const key = mock.putImmutable.mock.calls[0]?.[0];
  expect(key).toMatch(
    /^existing\/content-media\/en\/example\.[a-f0-9]{8}\.jpg$/
  );
  expect(mock.values).toHaveBeenCalledWith(
    expect.objectContaining({ filepath: key })
  );
  expect(mock.upload).not.toHaveBeenCalled();
  mock.putImmutable.mockRejectedValueOnce(new Error('collision'));
  await expect(syncContentImages(database(), opts)).rejects.toThrow(
    'collision'
  );
  expect(mock.values).toHaveBeenCalledOnce();
  expect(mock.upload).not.toHaveBeenCalled();
});
it('rejects unsafe retained prefixes before reading or writing', async () => {
  for (const retainedPrefix of [
    '',
    '.',
    'cms/../images',
    '/absolute',
    'remote://host',
    'images//public',
    'x%2F',
    'folder\\images',
    'x'.repeat(129),
  ]) {
    await expect(
      syncContentImages(database(), { retainedPrefix })
    ).rejects.toThrow('prefix');
  }
  expect(mock.read).not.toHaveBeenCalled();
  expect(mock.putImmutable).not.toHaveBeenCalled();
  expect(mock.upload).not.toHaveBeenCalled();
});

it('refuses silent remapping of an active record with unchanged bytes', async () => {
  const active = {
    sourceHash: createHash('md5').update(bytes).digest('hex'),
    filepath: 'content-media/en/old.jpg',
  };
  const db = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [active] }) }),
    }),
  } as unknown as DbClient;
  await expect(
    syncContentImages(db, { retainedPrefix: 'existing/content-media' })
  ).rejects.toThrow('path needs review');
  expect(mock.putImmutable).not.toHaveBeenCalled();
  expect(mock.upload).not.toHaveBeenCalled();
});

it('uploads an unchanged image again only when its object is gone', async () => {
  const filepath = 'content-media/en/example.12345678.jpg';
  const active = {
    id: 'row',
    filepath,
    sourceHash: createHash('md5').update(bytes).digest('hex'),
  };
  const known = {
    ...database(),
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [active] }) }),
    }),
  } as unknown as DbClient;
  mock.stored.mockResolvedValue(true);
  expect(await syncContentImages(known)).toMatchObject({ skipped: 1 });
  mock.stored.mockRejectedValue(new Error('Storage does not answer'));
  expect(await syncContentImages(known)).toMatchObject({ skipped: 1 });
  expect(mock.upload).not.toHaveBeenCalled();
  mock.stored.mockResolvedValue(false);
  expect(await syncContentImages(known)).toMatchObject({
    updated: 1,
    skipped: 0,
  });
  expect(mock.upload).toHaveBeenCalledExactlyOnceWith(filepath, bytes, {
    contentType: 'image/jpeg',
  });
  expect(mock.values).not.toHaveBeenCalled();
});
