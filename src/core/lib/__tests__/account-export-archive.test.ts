// @vitest-environment node
import {
  acquireAccountArchive,
  assertAccountArchivePath,
  bufferAsset,
  buildAccountExportArchive,
} from '../analytics/account-export-archive';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.restoreAllMocks());
it('bounds active exports and keeps an old disposer from releasing a replacement download', () => {
  const owner = '566c83c2-1abe-4d4c-89fe-e7e605f0f766',
    release = acquireAccountArchive(owner);
  expect(() => acquireAccountArchive(owner)).toThrow(/already in progress/);
  release();
  const replacement = acquireAccountArchive(owner);
  release();
  expect(() => acquireAccountArchive(owner)).toThrow(/already in progress/);
  replacement();
});
it('creates an owned private complete archive, preserves original bytes and removes the spool after consumption', async () => {
  const created = vi.spyOn(fs, 'mkdtemp');
  const image = Buffer.from('synthetic private image'),
    metadata = { name: 'Synthetic private owner' };
  const archive = await buildAccountExportArchive(
    metadata,
    async (assets) => {
      await assets.add(bufferAsset('chat/media/example.png', image));
    },
    new AbortController().signal
  );
  const directory = await created.mock.results[0]?.value;
  expect(typeof directory).toBe('string');
  const mode = await fs.stat(path.join(directory, 'export.zip'));
  expect(mode.size).toBe(archive.size);
  const body = Buffer.from(await new Response(archive.body()).arrayBuffer());
  expect(body.subarray(0, 4).toString('hex')).toBe('504b0304');
  expect(body.includes(image)).toBe(true);
  expect(body.includes(Buffer.from(metadata.name))).toBe(true);
  expect(body.includes(Buffer.from('manifest.json'))).toBe(true);
  await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(() => archive.body()).toThrow();
  await archive.dispose();
});
it.each([
  '../escape.png',
  '/absolute.png',
  'chat/../image.png',
  'chat//image.png',
  'chat/CON.png',
  'chat/trailing.',
  'chat\\image.png',
  'chat/image.png:stream',
])('refuses unsafe portable names %s', (name) => {
  expect(() => assertAccountArchivePath(name)).toThrow();
});
it.each(['changed', 'short', 'too-long-original'])(
  'never returns an archive and cleans its spool when source bytes change to %s',
  async (body) => {
    const created = vi.spyOn(fs, 'mkdtemp'),
      asset = bufferAsset('chat/media/private.png', Buffer.from('original'));
    asset.open = async () =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(body));
          controller.close();
        },
      });
    await expect(
      buildAccountExportArchive(
        {},
        async (assets) => {
          await assets.add(asset);
        },
        new AbortController().signal
      )
    ).rejects.toThrow(/source/);
    const directory = await created.mock.results[0]?.value;
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  }
);
it('propagates a failed module exporter and removes private data instead of returning a partial archive', async () => {
  const created = vi.spyOn(fs, 'mkdtemp');
  await expect(
    buildAccountExportArchive(
      {},
      async (assets) => {
        await assets.add(
          bufferAsset('chat/private.txt', Buffer.from('private'))
        );
        throw new Error('synthetic module failure');
      },
      new AbortController().signal
    )
  ).rejects.toThrow('synthetic module failure');
  await expect(
    fs.stat(await created.mock.results[0]?.value)
  ).rejects.toMatchObject({ code: 'ENOENT' });
});
it('rejects duplicate/reserved entries and closes a cancelled download', async () => {
  await expect(
    buildAccountExportArchive(
      {},
      async (assets) => {
        await assets.add(bufferAsset('account.json', Buffer.from('{}')));
      },
      new AbortController().signal
    )
  ).rejects.toThrow(/duplicate/);
  const created = vi.spyOn(fs, 'mkdtemp'),
    archive = await buildAccountExportArchive(
      {},
      async () => {},
      new AbortController().signal
    );
  await archive.body().cancel();
  await expect(
    fs.stat(await created.mock.results[0]?.value)
  ).rejects.toMatchObject({ code: 'ENOENT' });
});
it('cancels a pending source on request abort and removes its private spool', async () => {
  const created = vi.spyOn(fs, 'mkdtemp'),
    controller = new AbortController(),
    cancel = vi.fn();
  let entered: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const result = buildAccountExportArchive(
    {},
    async (assets) => {
      await assets.add({
        ...bufferAsset('chat/private.bin', Buffer.from('private')),
        open: async () => {
          entered();
          return new ReadableStream({ cancel });
        },
      });
    },
    controller.signal
  );
  await started;
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
  await expect(
    fs.stat(await created.mock.results[0]?.value)
  ).rejects.toMatchObject({ code: 'ENOENT' });
});
