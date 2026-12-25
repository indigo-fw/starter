import { TRPCError } from '@trpc/server';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isUint8Array } from 'node:util/types';
import { z } from 'zod';

const maximum = 16 * 1024 ** 3;
const chunkMaximum = 2 * 1024 ** 2;
function refused(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Complete bounded authenticated byte stream required',
  });
}

/** Encrypts bytes with backpressure. Caller owns sink durability, storage paths, producer completion and independent manifest trust. */
export async function sealAuthenticatedStream(input: {
  source: AsyncIterable<Uint8Array>;
  output: Writable;
  key: Uint8Array;
  context: string;
  maximumBytes: number;
  signal?: AbortSignal;
}) {
  let secret: Buffer | undefined;
  try {
    const limit = z
      .number()
      .int()
      .min(1)
      .max(maximum)
      .parse(input.maximumBytes);
    const context = z.string().min(1).max(128).parse(input.context);
    const aad = Buffer.from(context, 'utf8');
    const { source, output, signal } = input;
    if (
      aad.length > 128 ||
      !isUint8Array(input.key) ||
      input.key.byteLength !== 32 ||
      !(output instanceof Writable) ||
      output.writableObjectMode ||
      output.destroyed ||
      !output.writable ||
      typeof source?.[Symbol.asyncIterator] !== 'function'
    )
      refused();
    secret = Buffer.from(input.key);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv, {
      authTagLength: 16,
    });
    cipher.setAAD(aad);
    const plainHash = createHash('sha256');
    const cipherHash = createHash('sha256');
    let plaintextBytes = 0;
    let ciphertextBytes = 0;
    async function* bounded() {
      for await (const chunk of source) {
        if (
          !isUint8Array(chunk) ||
          chunk.byteLength > chunkMaximum ||
          chunk.byteLength > limit - plaintextBytes
        )
          refused();
        // Async producers may reuse or mutate their buffer as soon as iteration advances.
        const bytes = Buffer.from(chunk);
        plaintextBytes += bytes.length;
        plainHash.update(bytes);
        yield bytes;
      }
    }
    const meter = new Transform({
      transform(chunk: unknown, _encoding, done) {
        if (
          !isUint8Array(chunk) ||
          chunk.byteLength > limit - ciphertextBytes
        ) {
          done(
            new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: 'Bounded ciphertext stream required',
            })
          );
          return;
        }
        ciphertextBytes += chunk.byteLength;
        cipherHash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(bounded(), cipher, meter, output, { signal });
    if (plaintextBytes === 0 || ciphertextBytes !== plaintextBytes) refused();
    return Object.freeze({
      algorithm: 'AES-256-GCM' as const,
      iv: iv.toString('hex'),
      tag: cipher.getAuthTag().toString('hex'),
      contextSha256: createHash('sha256').update(aad).digest('hex'),
      plaintextSha256: plainHash.digest('hex'),
      plaintextBytes,
      ciphertextSha256: cipherHash.digest('hex'),
      ciphertextBytes,
    });
  } catch {
    return refused();
  } finally {
    secret?.fill(0);
  }
}
