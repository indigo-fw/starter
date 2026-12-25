import {
  MAX_PRIVATE_BLOB_BYTES,
  type PrivateBlob,
  type PrivateBlobStore,
} from './private-filesystem';
import { TRPCError } from '@trpc/server';
import { createHash } from 'node:crypto';

const MAX_VERIFICATION_CHUNKS = 65536;
/** Full content-address verification for audits/imports. Does not grant access, repair bytes or change stat/range-delivery semantics. */
export async function verifyPrivateBlob(
  store: Pick<PrivateBlobStore, 'read'>,
  expected: PrivateBlob,
  options: { timeoutMs?: number } = {}
): Promise<PrivateBlob> {
  const { key, size: expectedSize } = expected,
    timeoutMs = options.timeoutMs ?? 30000;
  if (
    typeof key !== 'string' ||
    !/^[a-f0-9]{64}$/.test(key) ||
    !Number.isSafeInteger(expectedSize) ||
    expectedSize < 1 ||
    expectedSize > MAX_PRIVATE_BLOB_BYTES ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120000
  )
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Invalid private integrity verification limits',
    });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    complete = false,
    expired = false;
  try {
    const found = await store.read(key);
    reader = found.body.getReader();
    if (found.key !== key || found.size !== expectedSize)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Private blob metadata changed during integrity verification',
      });
    const stream = reader;
    timer = setTimeout(() => {
      expired = true;
      void stream.cancel().catch(() => undefined);
    }, timeoutMs);
    const digest = createHash('sha256');
    let size = 0,
      chunks = 0;
    for (;;) {
      const next = await stream.read();
      if (expired)
        throw new TRPCError({
          code: 'TIMEOUT',
          message: 'Private blob integrity verification timed out',
        });
      if (next.done) {
        complete = true;
        break;
      }
      if (
        !(next.value instanceof Uint8Array) ||
        ++chunks > MAX_VERIFICATION_CHUNKS ||
        next.value.byteLength > expectedSize - size
      )
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Private blob integrity stream exceeds reviewed limits',
        });
      size += next.value.byteLength;
      digest.update(next.value);
    }
    if (size !== expectedSize || digest.digest('hex') !== key)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Private blob bytes do not match their content key',
      });
    return { key, size };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Private blob integrity verification failed',
      cause: error,
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (reader) {
      // Cancelling closes pending reads immediately; a failing backend cancellation must not mask the integrity failure.
      if (!complete) void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}
