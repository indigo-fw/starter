// @vitest-environment node
import { FilesystemPrivateBlobStore } from '../private-filesystem';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let directory: string;
let storage: FilesystemPrivateBlobStore;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'indigo-private-blob-'));
  storage = new FilesystemPrivateBlobStore(directory);
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (path.dirname(path.resolve(directory)) !== path.resolve(tmpdir()))
    throw new Error('Unexpected test cleanup path');
  await rm(directory, { recursive: true, force: true });
});
async function bytes(key: string, range?: { start: number; end: number }) {
  const value = await storage.read(key, range);
  return Buffer.from(await new Response(value.body).arrayBuffer());
}
describe('private filesystem blobs', () => {
  it('publishes complete immutable content and reuses concurrent identical writes', async () => {
    const input = Buffer.from('synthetic-private-content');
    const results = await Promise.all(
      Array.from({ length: 8 }, () => storage.put(input))
    );
    const key = createHash('sha256').update(input).digest('hex');
    expect(results).toEqual(
      Array.from({ length: 8 }, () => ({ key, size: input.length }))
    );
    expect(await bytes(key)).toEqual(input);
    expect(await readdir(path.join(directory, key.slice(0, 2)))).toEqual([key]);
    expect('url' in storage).toBe(false);
  });
  it('reads exact bounded video ranges and closes rejected range handles', async () => {
    const result = await storage.put(Buffer.from('0123456789'));
    expect(await bytes(result.key, { start: 2, end: 5 })).toEqual(
      Buffer.from('2345')
    );
    for (const range of [
      { start: -1, end: 3 },
      { start: 3, end: 2 },
      { start: 0, end: 10 },
      { start: 0.5, end: 2 },
    ]) {
      await expect(storage.read(result.key, range)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    await storage.delete(result.key);
    await expect(storage.stat(result.key)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
  it('rejects traversal keys, public directories and empty content', async () => {
    for (const key of [
      '../secret',
      '/absolute',
      'A'.repeat(64),
      'a'.repeat(63),
    ]) {
      await expect(storage.read(key)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      await expect(storage.delete(key)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    for (const root of ['public', 'public/private', 'uploads/private']) {
      expect(() => new FilesystemPrivateBlobStore(root)).toThrow(
        'public asset directory'
      );
    }
    await expect(storage.put(Buffer.alloc(0))).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });
  it('does not overwrite mismatched existing content and removes its staging file', async () => {
    const input = Buffer.from('synthetic');
    const { key } = await storage.put(input);
    const file = path.join(directory, key.slice(0, 2), key);
    await writeFile(file, Buffer.from('corrupted'));
    await expect(storage.put(input)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(await readFile(file, 'utf8')).toBe('corrupted');
    expect(await readdir(path.dirname(file))).toEqual([key]);
  });
});

it('snapshots the caller buffer before asynchronous filesystem writes', async () => {
  const input = Buffer.from('original');
  const pending = storage.put(input);
  input.fill(0);
  const result = await pending;
  expect(await bytes(result.key)).toEqual(Buffer.from('original'));
});

it.each(['writeFile', 'sync'] as const)(
  'cleans staging and closes handles after %s failure',
  async (method) => {
    const { open: originalOpen } =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises'
      );
    let opened: Awaited<ReturnType<typeof fs.open>> | undefined;
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const handle = await originalOpen(...args);
      opened = handle;
      vi.spyOn(handle, method).mockRejectedValueOnce(
        new Error('Synthetic disk failure')
      );
      return handle;
    });
    const input = Buffer.from('failure-fixture');
    const key = createHash('sha256').update(input).digest('hex');
    await expect(storage.put(input)).rejects.toThrow('Synthetic disk failure');
    expect(opened?.fd).toBe(-1);
    expect(await readdir(path.join(directory, key.slice(0, 2)))).toEqual([]);
    await expect(storage.stat(key)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await storage.put(input)).toEqual({ key, size: input.length });
  }
);

it('closes an opened file when metadata lookup fails', async () => {
  const { key } = await storage.put(Buffer.from('metadata-failure'));
  const { open: originalOpen } =
    await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises'
    );
  let opened: Awaited<ReturnType<typeof fs.open>> | undefined;
  vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
    const handle = await originalOpen(...args);
    opened = handle;
    vi.spyOn(handle, 'stat').mockRejectedValueOnce(
      new Error('Synthetic metadata failure')
    );
    return handle;
  });
  await expect(storage.read(key)).rejects.toThrow('Synthetic metadata failure');
  expect(opened?.fd).toBe(-1);
});

it('closes the backing file when a reader cancels delivery', async () => {
  const { key } = await storage.put(Buffer.alloc(1024 * 1024, 1));
  const { open: originalOpen } =
    await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises'
    );
  let opened: Awaited<ReturnType<typeof fs.open>> | undefined;
  vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
    opened = await originalOpen(...args);
    return opened;
  });
  const { body } = await storage.read(key);
  const reader = body.getReader();
  await reader.read();
  await reader.cancel();
  await vi.waitFor(() => expect(opened?.fd).toBe(-1));
});

it('rejects a shard symlink escaping the private volume for every operation', async () => {
  const root = path.join(directory, 'private');
  const outside = path.join(directory, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  const input = Buffer.from('escape-fixture');
  const key = createHash('sha256').update(input).digest('hex');
  await fs.writeFile(path.join(outside, key), input);
  await fs.symlink(outside, path.join(root, key.slice(0, 2)), 'junction');
  const store = new FilesystemPrivateBlobStore(root);
  for (const operation of [
    () => store.put(input),
    () => store.read(key),
    () => store.stat(key),
    () => store.delete(key),
  ]) {
    await expect(operation()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  }
  expect(await fs.readdir(outside)).toEqual([key]);
  expect(await fs.readFile(path.join(outside, key))).toEqual(input);
});

it('rejects roots resolving into public storage on reads as well as writes', async () => {
  vi.spyOn(process, 'cwd').mockReturnValue(directory);
  const publicRoot = path.join(directory, 'public');
  await fs.mkdir(publicRoot);
  const alias = path.join(directory, 'alias');
  await fs.symlink(publicRoot, alias, 'junction');
  const input = Buffer.from('public-fixture');
  const key = createHash('sha256').update(input).digest('hex');
  const store = new FilesystemPrivateBlobStore(alias);
  for (const operation of [
    () => store.put(input),
    () => store.read(key),
    () => store.stat(key),
    () => store.delete(key),
  ]) {
    await expect(operation()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  }
  expect(await fs.readdir(publicRoot)).toEqual([]);
});

it('leaves no published or temporary blob when atomic publication fails', async () => {
  const input = Buffer.from('publish-failure');
  const key = createHash('sha256').update(input).digest('hex');
  vi.spyOn(fs, 'link').mockRejectedValueOnce(
    new Error('Synthetic publication failure')
  );
  await expect(storage.put(input)).rejects.toThrow(
    'Synthetic publication failure'
  );
  expect(await readdir(path.join(directory, key.slice(0, 2)))).toEqual([]);
  const result = await storage.put(input);
  const restarted = new FilesystemPrivateBlobStore(directory);
  expect(await restarted.put(input)).toEqual(result);
  expect(
    Buffer.from(
      await new Response((await restarted.read(key)).body).arrayBuffer()
    )
  ).toEqual(input);
});

it('refuses instantiation in a browser runtime', () => {
  vi.stubGlobal('window', {});
  try {
    expect(() => new FilesystemPrivateBlobStore(directory)).toThrow(
      'requires a server runtime'
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('verified playback', () => {
  const block = 256 * 1024;
  async function fixture() {
    const data = Buffer.alloc(2 * block + 7, 42);
    data[block] = 100;
    const blob = await storage.put(data);
    return {
      data,
      blob,
      file: path.join(directory, blob.key.slice(0, 2), blob.key),
    };
  }
  it('authenticates the complete file even for an end range, including after a successful read', async () => {
    const { blob, data, file } = await fixture();
    const range = { start: block - 1, end: block + 1 };
    const result = await storage.readVerified(blob, range);
    expect(Buffer.from(await new Response(result.body).arrayBuffer())).toEqual(
      data.subarray(block - 1, block + 2)
    );
    data[0] = 11;
    await writeFile(file, data);
    await expect(storage.readVerified(blob, range)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
  it('refuses changed contents outside the initial range before returning a stream', async () => {
    const { blob, data, file } = await fixture();
    data[data.length - 1] = 0;
    await writeFile(file, data);
    await expect(
      storage.readVerified(blob, { start: 0, end: 0 })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('never sends replaced or truncated bytes after verification', async () => {
    for (const truncate of [true, false]) {
      const { blob, data, file } = await fixture();
      const result = await storage.readVerified(blob);
      const reader = result.body.getReader();
      expect((await reader.read()).value?.length).toBe(block);
      data[block] = 0;
      await writeFile(file, truncate ? data.subarray(0, block) : data);
      await expect(reader.read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await storage.delete(blob.key);
    }
  });
  it('checks size and range, releases cancelled streams and respects request aborts', async () => {
    const { blob } = await fixture();
    await expect(
      storage.readVerified({ ...blob, size: blob.size + 1 })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      storage.readVerified(blob, { start: 0, end: blob.size })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const abort = new AbortController();
    const result = await storage.readVerified(blob, undefined, abort.signal);
    abort.abort();
    await expect(result.body.getReader().read()).rejects.toBeDefined();
    await expect(
      storage.readVerified(blob, undefined, abort.signal)
    ).rejects.toBeDefined();
    await (await storage.readVerified(blob)).body.cancel();
    await storage.delete(blob.key);
  });
});

it('reuses a large verified index without releasing any changed range bytes', async () => {
  const data = Buffer.alloc(4 * 1024 * 1024, 27);
  const blob = await storage.put(data);
  const range = { start: blob.size - 2, end: blob.size - 1 };
  const first = await storage.readVerified(blob, range);
  expect(await new Response(first.body).arrayBuffer()).toHaveProperty(
    'byteLength',
    2
  );
  const next = await storage.readVerified(blob, range);
  data[range.start] = 12;
  await writeFile(path.join(directory, blob.key.slice(0, 2), blob.key), data);
  await expect(next.body.getReader().read()).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});
