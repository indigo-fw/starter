import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { z } from 'zod';

import { createLogger } from '@/core/lib/infra/logger';
import { registerMemoryStat } from '@/core/lib/infra/memory-stats';

const logger = createLogger('account-archive');
const leaseKey = Symbol.for('indigo.account-archive.leases'),
  holder = globalThis as typeof globalThis & {
    [leaseKey]?: Map<string, object>;
  };
const leases = (holder[leaseKey] ??= new Map<string, object>());
registerMemoryStat('account-archive.leases', () => leases.size);
/** One archive per subject and four per process, including the lifetime of each download. */
export function acquireAccountArchive(value: string) {
  const owner = z.string().uuid().parse(value).toLowerCase();
  if (leases.has(owner) || leases.size >= 4)
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message:
        'An account media export is already in progress. Please try again later.',
    });
  const lifetime = {};
  leases.set(owner, lifetime);
  return () => {
    if (leases.get(owner) === lifetime) leases.delete(owner);
  };
}

/** Sources are selected and authorized by their owning module, never from browser filenames or keys. */
export interface AccountExportAsset {
  path: string;
  size: number;
  sha256: string;
  open(): Promise<ReadableStream<Uint8Array>>;
}
export interface AccountExportAssets {
  add(asset: AccountExportAsset): Promise<void>;
}
const descriptor = z
  .object({
    path: z.string().min(1).max(240),
    size: z
      .number()
      .int()
      .positive()
      .max(200 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
function fail(message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}
export function assertAccountArchivePath(value: string) {
  if (
    !/^[a-z0-9][a-z0-9._/-]{0,239}$/.test(value) ||
    value
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          part.endsWith('.') ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
      )
  )
    fail('Account archive entry path is invalid');
}
function within(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return (
    !relative ||
    (!relative.startsWith('..' + path.sep) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}
type Entry = {
  name: Buffer;
  offset: number;
  size: number;
  checksum: number;
  sha256: string;
};

/** STORE ZIP with data descriptors and ZIP64 directory offsets/counts; no reader or extraction capability. */
class ArchiveWriter implements AccountExportAssets {
  private offset = 0;
  private readonly entries: Entry[] = [];
  private readonly paths = new Set<string>();
  private pending: Promise<void> | undefined;
  private finished = false;
  constructor(
    private readonly file: FileHandle,
    private readonly signal: AbortSignal
  ) {}
  private async write(bytes: Uint8Array) {
    this.signal.throwIfAborted();
    if (this.offset + bytes.length > 16 * 1024 * 1024 * 1024)
      fail('Account archive exceeds the temporary storage budget');
    let written = 0;
    while (written < bytes.length) {
      const result = await this.file.write(
        bytes,
        written,
        bytes.length - written,
        this.offset
      );
      if (!result.bytesWritten) fail('Account archive write did not complete');
      written += result.bytesWritten;
      this.offset += result.bytesWritten;
    }
  }
  add(asset: AccountExportAsset): Promise<void> {
    if (this.pending || this.finished)
      return Promise.reject(
        new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Account archive entries must be awaited sequentially',
        })
      );
    const pending = this.append(asset);
    this.pending = pending;
    void pending
      .finally(() => {
        if (this.pending === pending) this.pending = undefined;
      })
      .catch(() => undefined);
    return pending;
  }
  private async append(asset: AccountExportAsset) {
    const checked = descriptor.parse({
      path: asset.path,
      size: asset.size,
      sha256: asset.sha256,
    });
    assertAccountArchivePath(checked.path);
    if (this.paths.has(checked.path) || this.entries.length >= 100000)
      fail('Account archive contains duplicate or excessive entries');
    this.paths.add(checked.path);
    const name = Buffer.from(checked.path),
      offset = this.offset;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0808, 6);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt16LE(name.length, 26);
    await this.write(header);
    await this.write(name);
    const body = await asset.open(),
      reader = body.getReader();
    let size = 0,
      checksum = 0,
      complete = false;
    const hash = createHash('sha256');
    const cancel = () => {
      void reader.cancel().catch(() => undefined);
    };
    this.signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        this.signal.throwIfAborted();
        const next = await reader.read();
        this.signal.throwIfAborted();
        if (next.done) {
          complete = true;
          break;
        }
        if (
          !(next.value instanceof Uint8Array) ||
          next.value.length > checked.size - size
        )
          fail('Account archive source size changed');
        const bytes = Buffer.from(next.value);
        size += bytes.length;
        checksum = crc32(bytes, checksum);
        hash.update(bytes);
        await this.write(bytes);
      }
      if (size !== checked.size || hash.digest('hex') !== checked.sha256)
        fail('Account archive source checksum changed');
    } finally {
      this.signal.removeEventListener('abort', cancel);
      if (!complete) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    const end = Buffer.alloc(16);
    end.writeUInt32LE(0x08074b50);
    end.writeUInt32LE(checksum, 4);
    end.writeUInt32LE(size, 8);
    end.writeUInt32LE(size, 12);
    await this.write(end);
    this.entries.push({ name, offset, size, checksum, sha256: checked.sha256 });
  }
  async settle() {
    await this.pending?.catch(() => undefined);
  }
  async finish() {
    if (this.pending || this.finished)
      fail('Account archive entry is unfinished');
    const manifest = Buffer.from(
      JSON.stringify(
        {
          version: 1,
          files: this.entries.map((entry) => ({
            path: entry.name.toString('utf8'),
            size: entry.size,
            sha256: entry.sha256,
          })),
        },
        null,
        2
      )
    );
    await this.add(bufferAsset('manifest.json', manifest));
    this.finished = true;
    const start = this.offset;
    for (const entry of this.entries) {
      const zip64 = entry.offset >= 0xffffffff;
      const central = Buffer.alloc(46),
        extra = zip64 ? Buffer.alloc(12) : Buffer.alloc(0);
      central.writeUInt32LE(0x02014b50);
      central.writeUInt16LE(0x031e, 4);
      central.writeUInt16LE(zip64 ? 45 : 20, 6);
      central.writeUInt16LE(0x0808, 8);
      central.writeUInt16LE(0x21, 14);
      central.writeUInt32LE(entry.checksum, 16);
      central.writeUInt32LE(entry.size, 20);
      central.writeUInt32LE(entry.size, 24);
      central.writeUInt16LE(entry.name.length, 28);
      central.writeUInt16LE(extra.length, 30);
      central.writeUInt32LE(0x81800000, 38);
      central.writeUInt32LE(zip64 ? 0xffffffff : entry.offset, 42);
      if (zip64) {
        extra.writeUInt16LE(1);
        extra.writeUInt16LE(8, 2);
        extra.writeBigUInt64LE(BigInt(entry.offset), 4);
      }
      await this.write(central);
      await this.write(entry.name);
      await this.write(extra);
    }
    const length = this.offset - start,
      zip64 =
        this.entries.length >= 65535 ||
        start >= 0xffffffff ||
        length >= 0xffffffff;
    if (zip64) {
      const offset = this.offset,
        record = Buffer.alloc(56),
        locator = Buffer.alloc(20);
      record.writeUInt32LE(0x06064b50);
      record.writeBigUInt64LE(BigInt(44), 4);
      record.writeUInt16LE(45, 12);
      record.writeUInt16LE(45, 14);
      record.writeBigUInt64LE(BigInt(this.entries.length), 24);
      record.writeBigUInt64LE(BigInt(this.entries.length), 32);
      record.writeBigUInt64LE(BigInt(length), 40);
      record.writeBigUInt64LE(BigInt(start), 48);
      locator.writeUInt32LE(0x07064b50);
      locator.writeBigUInt64LE(BigInt(offset), 8);
      locator.writeUInt32LE(1, 16);
      await this.write(record);
      await this.write(locator);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(Math.min(this.entries.length, 65535), 8);
    end.writeUInt16LE(Math.min(this.entries.length, 65535), 10);
    end.writeUInt32LE(Math.min(length, 0xffffffff), 12);
    end.writeUInt32LE(Math.min(start, 0xffffffff), 16);
    await this.write(end);
    await this.file.sync();
    return this.offset;
  }
}
export function bufferAsset(
  filename: string,
  bytes: Buffer
): AccountExportAsset {
  const content = Buffer.from(bytes);
  return {
    path: filename,
    size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
    open: async () =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(content);
          controller.close();
        },
      }),
  };
}

/** Complete and verify every entry on private disk before the response can expose any bytes. */
export async function buildAccountExportArchive(
  data: Record<string, unknown>,
  collect: (assets: AccountExportAssets) => Promise<void>,
  signal: AbortSignal,
  onDisposed: () => void = () => {}
) {
  signal.throwIfAborted();
  const temporary = await fs.realpath(os.tmpdir());
  for (const directory of ['public', 'uploads']) {
    const root = await fs
      .realpath(path.resolve(directory))
      .catch(() => path.resolve(directory));
    if (within(root, temporary))
      fail('Account archive temporary storage is public');
  }
  const directory = await fs.mkdtemp(
    path.join(temporary, 'indigo-account-export-')
  );
  const filename = path.join(directory, 'export.zip');
  let file: FileHandle | undefined,
    writer: ArchiveWriter | undefined,
    disposed: Promise<void> | undefined,
    expiration: ReturnType<typeof setTimeout> | undefined,
    aborted: (() => void) | undefined;
  const dispose = () =>
    (disposed ??= (async () => {
      if (expiration) clearTimeout(expiration);
      if (aborted) signal.removeEventListener('abort', aborted);
      await writer?.settle();
      try {
        await file?.close();
      } finally {
        if ((await fs.realpath(directory)) !== directory)
          fail('Account archive cleanup path changed');
        await fs.unlink(filename).catch((error: unknown) => {
          if (
            !error ||
            typeof error !== 'object' ||
            !('code' in error) ||
            error.code !== 'ENOENT'
          )
            throw error;
        });
        await fs.rmdir(directory);
      }
    })().finally(onDisposed));
  try {
    await fs.chmod(directory, 0o700);
    file = await fs.open(filename, 'wx+', 0o600);
    writer = new ArchiveWriter(file, signal);
    await writer.add(
      bufferAsset('account.json', Buffer.from(JSON.stringify(data, null, 2)))
    );
    await collect(writer);
    const size = await writer.finish();
    signal.throwIfAborted();
    const release = () => {
      void dispose().catch((error) =>
        logger.error('Account archive cleanup failed', {
          errorType: error instanceof Error ? error.name : 'unknown',
        })
      );
    };
    aborted = release;
    signal.addEventListener('abort', aborted, { once: true });
    expiration = setTimeout(release, 15 * 60 * 1000);
    expiration.unref();
    let consumed = false;
    const body = () => {
      if (consumed || disposed)
        fail('Account archive response was already consumed');
      consumed = true;
      const handle = file;
      if (!handle) fail('Account archive file is unavailable');
      let position = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            signal.throwIfAborted();
            const bytes = Buffer.alloc(Math.min(64 * 1024, size - position));
            const read = await handle.read(bytes, 0, bytes.length, position);
            if (read.bytesRead === 0) {
              if (position !== size)
                fail('Account archive read was incomplete');
              await dispose();
              controller.close();
              return;
            }
            position += read.bytesRead;
            controller.enqueue(
              new Uint8Array(bytes.buffer, bytes.byteOffset, read.bytesRead)
            );
          } catch (error) {
            await dispose();
            controller.error(error);
          }
        },
        async cancel() {
          await dispose();
        },
      });
    };
    return { size, body, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
