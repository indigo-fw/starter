// @vitest-environment node
import {
  MAX_REVOCABLE_PUBLICATION_BYTES,
  RevocableFilesystemPublicationStore,
  describePublication,
} from '../revocable-publication-filesystem';
import { TRPCError } from '@trpc/server';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';

function barrier() {
  let resolve: () => void = () => {
    throw new Error('Uninitialized test barrier');
  };
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
const parents: string[] = [],
  links: string[] = [];
async function fixture() {
  const parent = await fs.mkdtemp(
    path.join(tmpdir(), 'indigo-revocable-publication-')
  );
  parents.push(parent);
  const root = path.join(parent, 'volume'),
    store = new RevocableFilesystemPublicationStore(root),
    { volumeId } = await store.initialize(),
    data = Buffer.from('synthetic private publication bytes'),
    ref = describePublication({ id: randomUUID(), volumeId }, data);
  return { parent, root, store, data, ref };
}
async function refusal(run: Promise<unknown>, code: string) {
  try {
    await run;
    throw new Error('Expected refusal');
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    if (error instanceof TRPCError) expect(error.code).toBe(code);
  }
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const link of links.splice(0))
    await fs.unlink(link).catch((error: unknown) => {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return;
      throw error;
    });
  for (const parent of parents.splice(0)) {
    const actual = await fs.realpath(parent),
      temporary = await fs.realpath(tmpdir());
    if (
      !actual.startsWith(temporary + path.sep + 'indigo-revocable-publication-')
    )
      throw new Error('Unexpected publication test cleanup path');
    await fs.rm(actual, { recursive: true, force: true });
  }
});
it('recovery reads only mounted volumes and never initializes a missing disk', async () => {
  const f = await fixture();
  expect(await f.store.mountedVolume()).toEqual({ volumeId: f.ref.volumeId });
  const missing = path.join(f.parent, 'missing');
  const next = new RevocableFilesystemPublicationStore(missing);
  await refusal(next.mountedVolume(), 'PRECONDITION_FAILED');
  await expect(fs.stat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  await fs.mkdir(missing);
  await refusal(next.mountedVolume(), 'PRECONDITION_FAILED');
  expect(await fs.readdir(missing)).toEqual([]);
});

it('publishes immutable volume-bound bytes and survives a new store instance', async () => {
  const f = await fixture();
  expect(await f.store.put(f.ref, f.data)).toEqual(f.ref);
  const next = new RevocableFilesystemPublicationStore(f.root);
  expect(await next.initialize()).toEqual({ volumeId: f.ref.volumeId });
  expect((await next.read(f.ref)).body).toEqual(f.data);
  expect(await next.stat(f.ref)).toEqual(f.ref);
});
it('replays identical publication identity without replacing bytes', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  const before = await fs.stat(path.join(f.root, f.ref.id, 'ready', 'blob'));
  await f.store.put(f.ref, f.data);
  expect(
    (await fs.stat(path.join(f.root, f.ref.id, 'ready', 'blob'))).ino
  ).toBe(before.ino);
  const other = Buffer.from('different bytes');
  await refusal(
    f.store.put(
      describePublication({ id: f.ref.id, volumeId: f.ref.volumeId }, other),
      other
    ),
    'CONFLICT'
  );
});
it('snapshots the caller buffer before its first asynchronous storage operation', async () => {
  const f = await fixture(),
    expected = Buffer.from(f.data),
    pending = f.store.put(f.ref, f.data);
  f.data.fill(0);
  await pending;
  expect((await f.store.read(f.ref)).body).toEqual(expected);
});
it('closes a UUID permanently and retains only an owner-free revocation marker', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  expect(await f.store.revoke(f.ref)).toEqual({
    revoked: true,
    disposed: true,
  });
  expect(await f.store.state(f.ref)).toBe('closed');
  expect(await fs.readdir(path.join(f.root, f.ref.id))).toEqual(['closed']);
  expect(await fs.readdir(path.join(f.root, f.ref.id, 'closed'))).toEqual([
    'revoked.json',
  ]);
  const marker = await fs.readFile(
    path.join(f.root, f.ref.id, 'closed', 'revoked.json'),
    'utf8'
  );
  expect(marker).not.toContain(f.ref.sha256);
  expect(marker).not.toContain('synthetic private');
  await refusal(f.store.read(f.ref), 'NOT_FOUND');
  await refusal(f.store.put(f.ref, f.data), 'FORBIDDEN');
  expect(await f.store.revoke(f.ref)).toEqual({
    revoked: true,
    disposed: true,
  });
});
it('revokes an intent before any writer creates bytes', async () => {
  const f = await fixture();
  await f.store.revoke(f.ref);
  await refusal(f.store.put(f.ref, f.data), 'FORBIDDEN');
  expect(await fs.readdir(path.join(f.root, f.ref.id, 'closed'))).toEqual([
    'revoked.json',
  ]);
});
it('keeps identical bytes in separate publication lifetimes independent', async () => {
  const f = await fixture(),
    other = describePublication(
      { id: randomUUID(), volumeId: f.ref.volumeId },
      f.data
    );
  await f.store.put(f.ref, f.data);
  await f.store.put(other, f.data);
  await f.store.revoke(f.ref);
  expect((await f.store.read(other)).body).toEqual(f.data);
});
it('refuses an unavailable volume rather than creating an empty root and acknowledging disposal', async () => {
  const parent = await fs.mkdtemp(
    path.join(tmpdir(), 'indigo-revocable-publication-')
  );
  parents.push(parent);
  const root = path.join(parent, 'missing'),
    store = new RevocableFilesystemPublicationStore(root);
  await refusal(
    store.revoke({ id: randomUUID(), volumeId: randomUUID() }),
    'PRECONDITION_FAILED'
  );
  await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('refuses a different or unmarked volume and preserves its files', async () => {
  const first = await fixture(),
    second = await fixture();
  await refusal(second.store.put(first.ref, first.data), 'PRECONDITION_FAILED');
  await first.store.put(first.ref, first.data);
  await fs.unlink(path.join(first.root, '.volume.json'));
  await refusal(first.store.revoke(first.ref), 'PRECONDITION_FAILED');
  await refusal(first.store.initialize(), 'PRECONDITION_FAILED');
  expect(
    await fs.readFile(path.join(first.root, first.ref.id, 'ready', 'blob'))
  ).toEqual(first.data);
});
it('does not adopt an existing unmarked directory', async () => {
  const parent = await fs.mkdtemp(
    path.join(tmpdir(), 'indigo-revocable-publication-')
  );
  parents.push(parent);
  await fs.writeFile(path.join(parent, 'unrelated'), 'preserve');
  await refusal(
    new RevocableFilesystemPublicationStore(parent).initialize(),
    'PRECONDITION_FAILED'
  );
  expect(await fs.readFile(path.join(parent, 'unrelated'), 'utf8')).toBe(
    'preserve'
  );
});
it('supports concurrent volume initialization with one durable identity', async () => {
  const parent = await fs.mkdtemp(
    path.join(tmpdir(), 'indigo-revocable-publication-')
  );
  parents.push(parent);
  const root = path.join(parent, 'volume');
  const initialized = await Promise.allSettled(
    Array.from({ length: 4 }, () =>
      new RevocableFilesystemPublicationStore(root).initialize()
    )
  );
  expect(initialized.filter((x) => x.status === 'rejected')).toEqual([]);
  const ids = initialized.flatMap((x) =>
    x.status === 'fulfilled' ? [x.value] : []
  );
  expect(new Set(ids.map((x) => x.volumeId)).size).toBe(1);
  expect((await fs.readdir(root)).sort()).toEqual(['.volume.json']);
});
it('supports concurrent acknowledged revocation', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  const settled = await Promise.allSettled(
    Array.from({ length: 4 }, () => f.store.revoke(f.ref))
  );
  expect(settled.filter((x) => x.status === 'rejected')).toEqual([]);
  expect(
    settled.every(
      (x) => x.status === 'fulfilled' && x.value.revoked && x.value.disposed
    )
  ).toBe(true);
});
it('refuses corrupted ready bytes rather than silently repairing them', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  await fs.writeFile(
    path.join(f.root, f.ref.id, 'ready', 'blob'),
    Buffer.alloc(f.data.length)
  );
  await refusal(f.store.read(f.ref), 'CONFLICT');
  await refusal(f.store.put(f.ref, f.data), 'CONFLICT');
  await f.store.revoke(f.ref);
});
it('keeps an incomplete open file for reconciliation instead of overwriting another possible writer', async () => {
  const f = await fixture();
  await fs.mkdir(path.join(f.root, f.ref.id, 'open'), { recursive: true });
  await fs.writeFile(
    path.join(f.root, f.ref.id, 'open', 'manifest.json'),
    JSON.stringify({
      version: 1,
      kind: 'revocable-publication',
      descriptor: f.ref,
    })
  );
  await fs.writeFile(path.join(f.root, f.ref.id, 'open', 'blob'), 'partial');
  await refusal(f.store.put(f.ref, f.data), 'CONFLICT');
  expect(
    await fs.readFile(path.join(f.root, f.ref.id, 'open', 'blob'), 'utf8')
  ).toBe('partial');
  await f.store.revoke(f.ref);
});
it('recovers a fully written open file after a lost ready acknowledgement', async () => {
  const f = await fixture();
  await fs.mkdir(path.join(f.root, f.ref.id, 'open'), { recursive: true });
  await fs.writeFile(
    path.join(f.root, f.ref.id, 'open', 'manifest.json'),
    JSON.stringify({
      version: 1,
      kind: 'revocable-publication',
      descriptor: f.ref,
    })
  );
  await fs.writeFile(path.join(f.root, f.ref.id, 'open', 'blob'), f.data);
  await f.store.put(f.ref, f.data);
  expect(await f.store.state(f.ref)).toBe('ready');
  expect((await f.store.read(f.ref)).body).toEqual(f.data);
});
it('keeps closure durable after disk deletion fails and completes only after a successful retry', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  const unlink = fs.unlink.bind(fs);
  vi.spyOn(fs, 'unlink').mockImplementation(async (file) => {
    if (String(file) === path.join(f.root, f.ref.id, 'closed', 'blob'))
      throw Object.assign(new Error('synthetic disk refusal'), {
        code: 'EACCES',
      });
    return unlink(file);
  });
  await refusal(f.store.revoke(f.ref), 'PRECONDITION_FAILED');
  expect(await f.store.state(f.ref)).toBe('closed');
  await refusal(f.store.read(f.ref), 'NOT_FOUND');
  await refusal(f.store.put(f.ref, f.data), 'FORBIDDEN');
  vi.restoreAllMocks();
  await f.store.revoke(f.ref);
  expect(await fs.readdir(path.join(f.root, f.ref.id, 'closed'))).toEqual([
    'revoked.json',
  ]);
});
it('does not acknowledge unknown files or directory-shaped blobs as disposed', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  await fs.writeFile(
    path.join(f.root, f.ref.id, 'ready', 'unrelated'),
    'preserve'
  );
  await refusal(f.store.revoke(f.ref), 'PRECONDITION_FAILED');
  expect(
    await fs.readFile(
      path.join(f.root, f.ref.id, 'closed', 'unrelated'),
      'utf8'
    )
  ).toBe('preserve');
  await refusal(f.store.read(f.ref), 'NOT_FOUND');
});
it('refuses public roots and resolves a public-directory alias before creating descendants', async () => {
  expect(
    () =>
      new RevocableFilesystemPublicationStore(
        path.join(process.cwd(), 'public', 'publication-fixture')
      )
  ).toThrow(TRPCError);
  const parent = await fs.mkdtemp(
    path.join(tmpdir(), 'indigo-revocable-publication-')
  );
  parents.push(parent);
  const link = path.join(parent, 'public-alias');
  await fs.symlink(path.resolve('public'), link, 'junction');
  links.push(link);
  await refusal(
    new RevocableFilesystemPublicationStore(
      path.join(link, 'must-not-create')
    ).initialize(),
    'BAD_REQUEST'
  );
  await expect(
    fs.stat(path.resolve('public', 'must-not-create'))
  ).rejects.toMatchObject({ code: 'ENOENT' });
});
it('refuses an intent junction without reading or deleting its target', async () => {
  const f = await fixture(),
    outside = await fixture();
  await outside.store.put(outside.ref, outside.data);
  const link = path.join(f.root, f.ref.id);
  await fs.symlink(path.join(outside.root, outside.ref.id), link, 'junction');
  links.push(link);
  await refusal(f.store.put(f.ref, f.data), 'PRECONDITION_FAILED');
  await refusal(f.store.revoke(f.ref), 'PRECONDITION_FAILED');
  expect((await outside.store.read(outside.ref)).body).toEqual(outside.data);
});
it('refuses invalid descriptors and mismatched body before creating an intent', async () => {
  const f = await fixture();
  await refusal(
    f.store.put({ ...f.ref, id: '../escape' }, f.data),
    'BAD_REQUEST'
  );
  await refusal(f.store.put({ ...f.ref, size: 0 }, f.data), 'BAD_REQUEST');
  await refusal(f.store.put(f.ref, Buffer.from('different')), 'BAD_REQUEST');
  expect(await f.store.state(f.ref)).toBe('missing');
  expect(() =>
    describePublication(
      { id: f.ref.id, volumeId: f.ref.volumeId },
      Buffer.alloc(MAX_REVOCABLE_PUBLICATION_BYTES + 1)
    )
  ).toThrow(TRPCError);
});
it('does not let a writer paused before data creation resurrect a successfully revoked UUID', async () => {
  const f = await fixture(),
    entered = barrier(),
    release = barrier(),
    open = fs.open.bind(fs);
  let paused = false;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    if (
      !paused &&
      String(file) === path.join(f.root, f.ref.id, 'open', 'blob') &&
      flags === 'wx'
    ) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return open(file, flags, mode);
  });
  const pending = f.store.put(f.ref, f.data).then(
    () => null,
    (error: unknown) => error
  );
  try {
    await entered.promise;
    await f.store.revoke(f.ref);
  } finally {
    release.resolve();
  }
  const error = await pending;
  expect(error).toBeInstanceOf(TRPCError);
  if (error instanceof TRPCError) expect(error.code).toBe('FORBIDDEN');
  expect(await fs.readdir(path.join(f.root, f.ref.id, 'closed'))).toEqual([
    'revoked.json',
  ]);
  await refusal(f.store.put(f.ref, f.data), 'FORBIDDEN');
});
it('does not let a completed writer paused before ready rename reopen a closed UUID', async () => {
  const f = await fixture(),
    entered = barrier(),
    release = barrier(),
    rename = fs.rename.bind(fs);
  let paused = false;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (
      !paused &&
      String(from) === path.join(f.root, f.ref.id, 'open') &&
      String(to) === path.join(f.root, f.ref.id, 'ready')
    ) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return rename(from, to);
  });
  const pending = f.store.put(f.ref, f.data).then(
    () => null,
    (error: unknown) => error
  );
  try {
    await entered.promise;
    await f.store.revoke(f.ref);
  } finally {
    release.resolve();
  }
  const error = await pending;
  expect(error).toBeInstanceOf(TRPCError);
  if (error instanceof TRPCError) expect(error.code).toBe('FORBIDDEN');
  await refusal(f.store.read(f.ref), 'NOT_FOUND');
  expect(await fs.readdir(path.join(f.root, f.ref.id, 'closed'))).toEqual([
    'revoked.json',
  ]);
});
it('can reopen the same volume from a real Bun worker without executing an app or inheriting application credentials', async () => {
  const f = await fixture(),
    runner = path.join(f.parent, 'worker.mts'),
    moduleUrl = pathToFileURL(
      path.resolve('src/core/storage/revocable-publication-filesystem.ts')
    ).href;
  await fs.writeFile(
    runner,
    'import {RevocableFilesystemPublicationStore} from ' +
      JSON.stringify(moduleUrl) +
      ';const store=new RevocableFilesystemPublicationStore(' +
      JSON.stringify(f.root) +
      ');await store.put(' +
      JSON.stringify(f.ref) +
      ',Buffer.from(' +
      JSON.stringify(f.data.toString('base64')) +
      ',"base64"));console.log(JSON.stringify({ready:await store.state(' +
      JSON.stringify(f.ref) +
      ')}));'
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      [
        'PATH',
        'SYSTEMROOT',
        'WINDIR',
        'TEMP',
        'TMP',
        'PATHEXT',
        'COMSPEC',
      ].includes(key.toUpperCase())
    )
  );
  const result = spawnSync('bun', ['--no-install', 'run', runner], {
    cwd: f.parent,
    env: { ...env, NODE_ENV: 'test' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
    maxBuffer: 65536,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ ready: 'ready' });
  expect((await f.store.read(f.ref)).body).toEqual(f.data);
}, 25000);

it('canonicalizes UUID case into the same closed lifetime', async () => {
  const f = await fixture(),
    upper = {
      ...f.ref,
      id: f.ref.id.toUpperCase(),
      volumeId: f.ref.volumeId.toUpperCase(),
    };
  await f.store.put(upper, f.data);
  await f.store.revoke(f.ref);
  await refusal(f.store.put(upper, f.data), 'FORBIDDEN');
  expect(await fs.readdir(f.root)).toEqual(
    expect.arrayContaining(['.volume.json', f.ref.id])
  );
});
it('keeps an open-handle writer closed or reports a retriable storage refusal without claiming disposal', async () => {
  const f = await fixture(),
    entered = barrier(),
    release = barrier(),
    open = fs.open.bind(fs);
  let hooked = false;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (
      !hooked &&
      String(file) === path.join(f.root, f.ref.id, 'open', 'blob') &&
      flags === 'wx'
    ) {
      hooked = true;
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(
        async (data, options) => {
          entered.resolve();
          await release.promise;
          return write(data, options);
        }
      );
    }
    return handle;
  });
  const pending = f.store.put(f.ref, f.data).then(
    () => null,
    (error: unknown) => error
  );
  let closed = false,
    closeError: unknown;
  try {
    await entered.promise;
    try {
      await f.store.revoke(f.ref);
      closed = true;
    } catch (error) {
      closeError = error;
    }
  } finally {
    release.resolve();
  }
  const writer = await pending;
  if (closed) {
    expect(writer).toBeInstanceOf(TRPCError);
    if (writer instanceof TRPCError) expect(writer.code).toBe('FORBIDDEN');
  } else {
    expect(closeError).toBeInstanceOf(TRPCError);
    if (closeError instanceof TRPCError)
      expect(closeError.code).toBe('PRECONDITION_FAILED');
    await f.store.revoke(f.ref);
  }
  expect(await f.store.state(f.ref)).toBe('closed');
  expect(await fs.readdir(path.join(f.root, f.ref.id, 'closed'))).toEqual([
    'revoked.json',
  ]);
  await refusal(f.store.put(f.ref, f.data), 'FORBIDDEN');
});
it('cleans its own failed data write and allows an explicit same-intent retry', async () => {
  const f = await fixture(),
    open = fs.open.bind(fs);
  let injected = false;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (
      !injected &&
      String(file) === path.join(f.root, f.ref.id, 'open', 'blob') &&
      flags === 'wx'
    ) {
      injected = true;
      vi.spyOn(handle, 'sync').mockRejectedValueOnce(
        Object.assign(new Error('synthetic sync failure'), { code: 'EIO' })
      );
    }
    return handle;
  });
  await refusal(f.store.put(f.ref, f.data), 'PRECONDITION_FAILED');
  expect(await f.store.state(f.ref)).toBe('open');
  await expect(
    fs.stat(path.join(f.root, f.ref.id, 'open', 'blob'))
  ).rejects.toMatchObject({ code: 'ENOENT' });
  vi.restoreAllMocks();
  await f.store.put(f.ref, f.data);
  expect((await f.store.read(f.ref)).body).toEqual(f.data);
});
it('recovers from a lost ready-rename acknowledgement by inspecting the resulting state', async () => {
  const f = await fixture(),
    rename = fs.rename.bind(fs);
  let injected = false;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (
      !injected &&
      String(from) === path.join(f.root, f.ref.id, 'open') &&
      String(to) === path.join(f.root, f.ref.id, 'ready')
    ) {
      injected = true;
      throw Object.assign(new Error('synthetic acknowledgement loss'), {
        code: 'EIO',
      });
    }
  });
  await f.store.put(f.ref, f.data);
  expect(await f.store.state(f.ref)).toBe('ready');
  expect((await f.store.read(f.ref)).body).toEqual(f.data);
});
it('recovers a lost initial intent-install acknowledgement without creating a second lifetime', async () => {
  const f = await fixture(),
    rename = fs.rename.bind(fs);
  let injected = false;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (!injected && String(to) === path.join(f.root, f.ref.id)) {
      injected = true;
      throw Object.assign(new Error('synthetic install acknowledgement loss'), {
        code: 'EIO',
      });
    }
  });
  await f.store.put(f.ref, f.data);
  expect((await fs.readdir(f.root)).sort()).toEqual(
    ['.volume.json', f.ref.id].sort()
  );
  expect((await f.store.read(f.ref)).body).toEqual(f.data);
});
it('refuses missing volume availability during disposal even after bytes were unlinked', async () => {
  const f = await fixture(),
    moved = path.join(f.parent, 'temporarily-unavailable'),
    unlink = fs.unlink.bind(fs);
  await f.store.put(f.ref, f.data);
  let movedOnce = false;
  vi.spyOn(fs, 'unlink').mockImplementation(async (file) => {
    await unlink(file);
    if (
      !movedOnce &&
      String(file) === path.join(f.root, f.ref.id, 'closed', 'blob')
    ) {
      movedOnce = true;
      await fs.rename(f.root, moved);
    }
  });
  await refusal(f.store.revoke(f.ref), 'PRECONDITION_FAILED');
  vi.restoreAllMocks();
  await fs.rename(moved, f.root);
  await f.store.revoke(f.ref);
  expect(await f.store.state(f.ref)).toBe('closed');
});
it('converts metadata-sync failures into an unavailable result and preserves an empty retryable volume', async () => {
  const parent = await fs.mkdtemp(
    path.join(tmpdir(), 'indigo-revocable-publication-')
  );
  parents.push(parent);
  const root = path.join(parent, 'volume'),
    store = new RevocableFilesystemPublicationStore(root),
    open = fs.open.bind(fs);
  let injected = false;
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (!injected && path.basename(String(file)).startsWith('.volume-stage-')) {
      injected = true;
      vi.spyOn(handle, 'sync').mockRejectedValueOnce(
        Object.assign(new Error('synthetic metadata failure'), { code: 'EIO' })
      );
    }
    return handle;
  });
  await refusal(store.initialize(), 'PRECONDITION_FAILED');
  expect(await fs.readdir(root)).toEqual([]);
  vi.restoreAllMocks();
  expect((await store.initialize()).volumeId).toMatch(/^[a-f0-9-]{36}$/);
});
it('refuses corrupted volume markers instead of silently assigning a new identity', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  await fs.writeFile(path.join(f.root, '.volume.json'), '{}');
  await refusal(f.store.initialize(), 'PRECONDITION_FAILED');
  await refusal(f.store.revoke(f.ref), 'PRECONDITION_FAILED');
  expect(
    await fs.readFile(path.join(f.root, f.ref.id, 'ready', 'blob'))
  ).toEqual(f.data);
});
it('withholds ambiguous two-phase directories instead of choosing one', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  await fs.mkdir(path.join(f.root, f.ref.id, 'open'));
  await refusal(f.store.read(f.ref), 'PRECONDITION_FAILED');
  await refusal(f.store.revoke(f.ref), 'PRECONDITION_FAILED');
  expect(
    await fs.readFile(path.join(f.root, f.ref.id, 'ready', 'blob'))
  ).toEqual(f.data);
});
it('refuses directory links in the data slot and never deletes the linked target', async () => {
  const f = await fixture(),
    outside = await fixture();
  await outside.store.put(outside.ref, outside.data);
  await f.store.put(f.ref, f.data);
  const link = path.join(f.root, f.ref.id, 'ready', 'blob');
  await fs.unlink(link);
  await fs.symlink(outside.parent, link, 'junction');
  links.push(link, path.join(f.root, f.ref.id, 'closed', 'blob'));
  await refusal(f.store.read(f.ref), 'PRECONDITION_FAILED');
  await refusal(f.store.revoke(f.ref), 'PRECONDITION_FAILED');
  expect((await outside.store.read(outside.ref)).body).toEqual(outside.data);
});

it('never mistakes persistent sharing or permission refusal for confirmed disposal', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  const unlink = fs.unlink.bind(fs);
  vi.spyOn(fs, 'unlink').mockImplementation(async (file) => {
    if (String(file) === path.join(f.root, f.ref.id, 'closed', 'blob'))
      throw Object.assign(new Error('synthetic persistent sharing refusal'), {
        code: 'EPERM',
      });
    return unlink(file);
  });
  await refusal(f.store.revoke(f.ref), 'PRECONDITION_FAILED');
  expect(
    await fs.readFile(path.join(f.root, f.ref.id, 'closed', 'blob'))
  ).toEqual(f.data);
  expect(await f.store.state(f.ref)).toBe('closed');
  await refusal(f.store.read(f.ref), 'NOT_FOUND');
  vi.restoreAllMocks();
  await f.store.revoke(f.ref);
});

it.each(Array.from({ length: 6 }, (_, i) => i))(
  'repeated concurrent cleanup confirms terminal absence, iteration %d',
  async () => {
    const f = await fixture();
    await f.store.put(f.ref, f.data);
    const settled = await Promise.allSettled(
      Array.from({ length: 6 }, () => f.store.revoke(f.ref))
    );
    expect(settled.filter((x) => x.status === 'rejected')).toEqual([]);
    expect(await fs.readdir(path.join(f.root, f.ref.id, 'closed'))).toEqual([
      'revoked.json',
    ]);
    await refusal(f.store.put(f.ref, f.data), 'FORBIDDEN');
  }
);

it.each([0, 2])(
  'rescans a non-atomic directory enumeration with %d known phase names during closure',
  async (count) => {
    const f = await fixture();
    await f.store.put(f.ref, f.data);
    const parent = path.join(f.root, f.ref.id);
    const ready = await fs.readdir(parent, { withFileTypes: true });
    const sample = path.join(f.parent, 'scan-example');
    await fs.mkdir(path.join(sample, 'closed'), { recursive: true });
    const closed = await fs.readdir(sample, { withFileTypes: true });
    const transient = count === 0 ? [] : [...ready, ...closed];
    const open = fs.opendir.bind(fs);
    let injected = false;
    vi.spyOn(fs, 'opendir').mockImplementation(async (file, options) => {
      const handle = await open(file, options);
      if (String(file) === parent && !injected) {
        injected = true;
        vi.spyOn(handle, Symbol.asyncIterator).mockImplementation(
          async function* () {
            try {
              for (const entry of transient) yield entry;
            } finally {
              await handle.close();
            }
          }
        );
      }
      return handle;
    });
    await expect(f.store.revoke(f.ref)).resolves.toEqual({
      revoked: true,
      disposed: true,
    });
    expect(injected).toBe(true);
    expect(await fs.readdir(path.join(parent, 'closed'))).toEqual([
      'revoked.json',
    ]);
    await refusal(f.store.read(f.ref), 'NOT_FOUND');
  }
);

it('rescans a Windows realpath handle lost only after the phase pathname is proven renamed away', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  const ready = path.join(f.root, f.ref.id, 'ready'),
    closed = path.join(f.root, f.ref.id, 'closed');
  const realpath = fs.realpath.bind(fs);
  let moved = false;
  vi.spyOn(fs, 'realpath').mockImplementation(async (file, options) => {
    if (String(file) === ready && !moved) {
      moved = true;
      await fs.rename(ready, closed);
      throw Object.assign(new Error('synthetic renamed realpath handle'), {
        code: 'EBADF',
      });
    }
    return realpath(file, options);
  });
  await expect(f.store.revoke(f.ref)).resolves.toEqual({
    revoked: true,
    disposed: true,
  });
  expect(moved).toBe(true);
  expect(await fs.readdir(closed)).toEqual(['revoked.json']);
});
it('does not treat a surviving phase pathname with a bad realpath handle as completed revocation', async () => {
  const f = await fixture();
  await f.store.put(f.ref, f.data);
  const ready = path.join(f.root, f.ref.id, 'ready');
  const realpath = fs.realpath.bind(fs);
  vi.spyOn(fs, 'realpath').mockImplementation(async (file, options) => {
    if (String(file) === ready)
      throw Object.assign(new Error('synthetic persistent invalid handle'), {
        code: 'EBADF',
      });
    return realpath(file, options);
  });
  await refusal(f.store.revoke(f.ref), 'PRECONDITION_FAILED');
  expect(await fs.readFile(path.join(ready, 'blob'))).toEqual(f.data);
});
