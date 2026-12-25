import type { PrivateBlob, PrivateBlobRange } from './private-filesystem';
import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';

const BLOCK = 256 * 1024;
const MAX_INDEXES = 64;
const IDLE_MS = 30000;
// Hashes only. Even on a cache hit, authenticate every requested block before enqueue.
const indexes = new Map<string, readonly string[]>();

function unavailable() {
  return new TRPCError({
    code: 'NOT_FOUND',
    message: 'Private file unavailable',
  });
}

async function stamp(handle: FileHandle, blob: PrivateBlob) {
  const stat = await handle.stat({ bigint: true });
  if (stat.size !== BigInt(blob.size)) throw unavailable();
  return [
    blob.key,
    stat.dev,
    stat.ino,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
  ].join(':');
}

async function blockAt(
  handle: FileHandle,
  start: number,
  size: number,
  signal?: AbortSignal
) {
  const bytes = Buffer.alloc(Math.min(BLOCK, size - start));
  let offset = 0;
  while (offset < bytes.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      bytes,
      offset,
      bytes.length - offset,
      start + offset
    );
    if (!bytesRead) throw unavailable();
    offset += bytesRead;
  }
  signal?.throwIfAborted();
  return bytes;
}

function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function indexFile(
  handle: FileHandle,
  blob: PrivateBlob,
  signal: AbortSignal
) {
  const tag = await stamp(handle, blob);
  const known = indexes.get(tag);
  if (known) {
    indexes.delete(tag);
    indexes.set(tag, known);
    return { tag, blocks: known };
  }
  const whole = createHash('sha256');
  const blocks: string[] = [];
  for (let offset = 0; offset < blob.size; offset += BLOCK) {
    const bytes = await blockAt(handle, offset, blob.size, signal);
    whole.update(bytes);
    blocks.push(digest(bytes));
  }
  if (whole.digest('hex') !== blob.key || (await stamp(handle, blob)) !== tag)
    throw unavailable();
  signal.throwIfAborted();
  if (blob.size >= 4 * 1024 * 1024) {
    indexes.set(tag, blocks);
    const oldest = indexes.keys().next();
    if (indexes.size > MAX_INDEXES && !oldest.done)
      indexes.delete(oldest.value);
  }
  return { tag, blocks };
}

/** Caller closes on setup failure. Once returned, the stream owns the original descriptor. */
export async function verifiedFileStream(
  handle: FileHandle,
  blob: PrivateBlob,
  range?: PrivateBlobRange,
  signal?: AbortSignal
) {
  const deadline = AbortSignal.timeout(IDLE_MS);
  const check = signal ? AbortSignal.any([signal, deadline]) : deadline;
  check.throwIfAborted();
  const { tag, blocks } = await indexFile(handle, blob, check);
  check.throwIfAborted();
  const start = range?.start ?? 0,
    end = range?.end ?? blob.size - 1;
  let position = start - (start % BLOCK);
  let closed: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  function close() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    closed ??= handle.close();
    return closed;
  }
  function stop() {
    controller.error(unavailable());
    void close().catch(() => undefined);
  }
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(stop, IDLE_MS);
    timer.unref();
  }
  return new ReadableStream<Uint8Array>(
    {
      start(target) {
        controller = target;
        signal?.addEventListener('abort', stop, { once: true });
        arm();
      },
      async pull(target) {
        try {
          arm();
          const bytes = await blockAt(handle, position, blob.size, signal);
          if (closed) return;
          if (digest(bytes) !== blocks[position / BLOCK]) {
            indexes.delete(tag);
            throw unavailable();
          }
          // Never expose the backing ArrayBuffer outside the authorized range.
          target.enqueue(
            Uint8Array.from(
              bytes.subarray(Math.max(0, start - position), end - position + 1)
            )
          );
          position += bytes.length;
          if (position > end) {
            target.close();
            await close();
          }
        } catch (error) {
          target.error(error);
          await close();
        }
      },
      cancel: close,
    },
    { highWaterMark: 0 }
  );
}
