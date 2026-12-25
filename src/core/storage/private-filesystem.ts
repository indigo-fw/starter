import { verifiedFileStream } from './verified-file-stream';
import { TRPCError } from '@trpc/server';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

// Worker entry: Node filesystem APIs are intentionally separate from the Next.js marker.

export const MAX_PRIVATE_BLOB_BYTES = 200 * 1024 * 1024;
const KEY = /^[a-f0-9]{64}$/;
export interface PrivateBlob {
  key: string;
  size: number;
}
export interface PrivateBlobRange {
  start: number;
  end: number;
}
/** Authorization belongs to the calling module. This interface never exposes a public URL. */
export interface PrivateBlobStore {
  put(bytes: Buffer): Promise<PrivateBlob>;
  stat(key: string): Promise<PrivateBlob>;
  read(
    key: string,
    range?: PrivateBlobRange
  ): Promise<PrivateBlob & { body: ReadableStream<Uint8Array> }>;
  /** Only remove a blob after the calling module proves there are no retained references. */
  delete(key: string): Promise<void>;
}

function failure(
  code: 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT',
  message: string
) {
  return new TRPCError({ code, message });
}
function hasCode(error: unknown, code: string) {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === code
  );
}
function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith('..' + path.sep) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}
function validateRange(size: number, range?: PrivateBlobRange) {
  if (
    range &&
    (!Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      range.end < range.start ||
      range.end >= size)
  )
    throw failure('BAD_REQUEST', 'Invalid private blob byte range');
}
function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A deployment's API and generation workers must share this private volume. */
export class FilesystemPrivateBlobStore implements PrivateBlobStore {
  private readonly root: string;
  private readonly publicRoots: string[];
  constructor(
    root = process.env.PRIVATE_STORAGE_DIR ??
      path.join(process.cwd(), '.private-storage')
  ) {
    if (typeof window !== 'undefined')
      throw failure('BAD_REQUEST', 'Private storage requires a server runtime');
    this.root = path.resolve(root);
    this.publicRoots = [path.resolve('public'), path.resolve('uploads')];
    if (this.publicRoots.some((directory) => inside(directory, this.root)))
      throw failure(
        'BAD_REQUEST',
        'Private storage cannot use a public asset directory'
      );
  }
  private filename(key: string) {
    if (!KEY.test(key))
      throw failure('BAD_REQUEST', 'Invalid private blob key');
    return path.join(this.root, key.slice(0, 2), key);
  }
  private async checkedRoot() {
    const actualRoot = await fs.realpath(this.root);
    for (const publicRoot of this.publicRoots) {
      const resolved = await fs.realpath(publicRoot).catch((error: unknown) => {
        if (hasCode(error, 'ENOENT')) return publicRoot;
        throw error;
      });
      if (inside(resolved, actualRoot))
        throw failure(
          'BAD_REQUEST',
          'Private storage resolves to a public asset directory'
        );
    }
    return actualRoot;
  }
  private async checkDirectory(actualRoot: string, directory: string) {
    if (!inside(actualRoot, await fs.realpath(directory)))
      throw failure(
        'BAD_REQUEST',
        'Private storage directory escapes its root'
      );
  }
  private async safeDirectory(key: string) {
    const filename = this.filename(key);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const actualRoot = await this.checkedRoot();
    const directory = path.dirname(filename);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await this.checkDirectory(actualRoot, directory);
    return filename;
  }
  async put(bytes: Buffer): Promise<PrivateBlob> {
    if (!bytes.length || bytes.length > MAX_PRIVATE_BLOB_BYTES)
      throw failure('BAD_REQUEST', 'Private blob size is invalid');
    // Callers can reuse their buffer while filesystem work is awaiting completion.
    const content = Buffer.from(bytes);
    const key = digest(content);
    const filename = await this.safeDirectory(key);
    const temporary = filename + '.tmp-' + randomUUID();
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        // Atomic publication cannot replace another writer's already completed blob.
        await fs.link(temporary, filename);
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
        const existing = await this.openVerifiedPath(key);
        try {
          if (
            existing.size !== content.length ||
            digest(await existing.handle.readFile()) !== key
          )
            throw failure(
              'CONFLICT',
              'Existing private blob does not match its content key'
            );
        } finally {
          await existing.handle.close();
        }
      }
      return { key, size: content.length };
    } finally {
      await fs.unlink(temporary);
    }
  }
  private async openVerifiedPath(key: string) {
    const filename = this.filename(key);
    try {
      const actualRoot = await this.checkedRoot();
      await this.checkDirectory(actualRoot, path.dirname(filename));
      const entry = await fs.lstat(filename);
      if (!entry.isFile() || entry.isSymbolicLink())
        throw failure('BAD_REQUEST', 'Private blob is not a regular file');
      const handle = await fs.open(
        filename,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
      );
      try {
        const stat = await handle.stat();
        if (
          !stat.isFile() ||
          stat.size <= 0 ||
          stat.size > MAX_PRIVATE_BLOB_BYTES
        )
          throw failure('BAD_REQUEST', 'Private blob size is invalid');
        return { handle, size: stat.size };
      } catch (error) {
        await handle.close();
        throw error;
      }
    } catch (error) {
      if (hasCode(error, 'ENOENT'))
        throw failure('NOT_FOUND', 'Private blob not found');
      throw error;
    }
  }
  async stat(key: string): Promise<PrivateBlob> {
    const { handle, size } = await this.openVerifiedPath(key);
    await handle.close();
    return { key, size };
  }
  async readVerified(
    { key, size }: PrivateBlob,
    requested?: PrivateBlobRange,
    signal?: AbortSignal
  ) {
    const range = requested && { ...requested };
    signal?.throwIfAborted();
    const opened = await this.openVerifiedPath(key);
    try {
      if (opened.size !== size)
        throw failure('NOT_FOUND', 'Private file unavailable');
      validateRange(size, range);
      const body = await verifiedFileStream(
        opened.handle,
        { key, size },
        range,
        signal
      );
      return { key, size, body };
    } catch (error) {
      await opened.handle.close();
      throw error;
    }
  }
  async read(key: string, range?: PrivateBlobRange) {
    const { handle, size } = await this.openVerifiedPath(key);
    try {
      validateRange(size, range);
      const stream = handle.createReadStream({
        start: range?.start ?? 0,
        end: range?.end ?? size - 1,
        autoClose: true,
      });
      const iterator = stream[Symbol.asyncIterator]();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await iterator.next();
            if (next.done) {
              controller.close();
              return;
            }
            const chunk: unknown = next.value;
            if (!Buffer.isBuffer(chunk))
              throw failure(
                'BAD_REQUEST',
                'Private blob stream returned invalid bytes'
              );
            controller.enqueue(chunk);
          } catch (error) {
            stream.destroy();
            controller.error(error);
          }
        },
        async cancel() {
          stream.destroy();
          await iterator.return?.();
        },
      });
      return { key, size, body };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  /** Missing bytes acknowledge a retry only after the configured private root is available. */
  async deleteIfExists(key: string): Promise<void> {
    try {
      await this.checkedRoot();
    } catch (cause) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Private storage is unavailable for confirmed deletion',
        cause,
      });
    }
    try {
      await this.delete(key);
    } catch (error) {
      if (
        (error instanceof TRPCError && error.code === 'NOT_FOUND') ||
        hasCode(error, 'ENOENT')
      )
        return;
      throw error;
    }
  }

  async delete(key: string) {
    const filename = this.filename(key);
    const { handle } = await this.openVerifiedPath(key);
    await handle.close();
    await fs.unlink(filename);
  }
}
