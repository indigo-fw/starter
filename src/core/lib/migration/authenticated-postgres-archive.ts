import { TRPCError } from '@trpc/server';
import { spawn } from 'node:child_process';
import { createDecipheriv, createHash } from 'node:crypto';
import {
  createReadStream,
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/),
  file = z.string().min(1).max(4096),
  bytes = z
    .number()
    .int()
    .positive()
    .max(16 * 1024 * 1024 * 1024);
const schema = z
  .object({
    archive: file,
    keyFile: file,
    decoder: file,
    ciphertextSha256: sha,
    ciphertextBytes: bytes,
    plaintextSha256: sha,
    plaintextBytes: bytes,
    decoderSha256: sha,
    iv: z.string().regex(/^[a-f0-9]{24}$/),
    tag: z.string().regex(/^[a-f0-9]{32}$/),
    aad: z.string().min(1).max(128),
    tables: z
      .array(
        z
          .string()
          .max(127)
          .regex(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/)
      )
      .min(1)
      .max(32),
    maximumDecodeMs: z.number().int().positive().max(3600000).default(600000),
  })
  .strict();
export type AuthenticatedPostgresArchive = z.input<typeof schema>;
export interface PostgresArchiveParser<T> {
  push(chunk: Uint8Array): void;
  finish(): T;
}
function fail(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Authenticated PostgreSQL archive decoding refused; no plaintext or source rows were logged',
  });
}
const digest = (value: Uint8Array) =>
  createHash('sha256').update(value).digest('hex');
function regular(path: string) {
  if (
    !isAbsolute(path) ||
    realpathSync(path) !== resolve(path) ||
    !lstatSync(path).isFile() ||
    lstatSync(path).isSymbolicLink()
  )
    fail();
  return path;
}
function closedPipe(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    [
      'EPIPE',
      'EOF',
      'ERR_STREAM_DESTROYED',
      'ERR_STREAM_WRITE_AFTER_END',
    ].includes(String(error.code))
  );
}
/** Decode only: fixed pg_restore arguments, no database connection, SQL execution or plaintext file. Caller owns path/manifest policy. */
export async function readAuthenticatedPostgresArchive<T>(
  value: AuthenticatedPostgresArchive,
  parser: PostgresArchiveParser<T>
): Promise<{
  data: T;
  authenticatedDecoded: true;
  plaintextBytes: number;
  ciphertextSha256: string;
  /** Rehash the exact authenticated files, without decoding again. This is evidence continuity, never current database or write authority. */
  verifyUnchanged(): Promise<void>;
}> {
  let key: Buffer | undefined;
  try {
    const input = schema.parse(value);
    if (new Set(input.tables).size !== input.tables.length) fail();
    regular(input.archive);
    regular(input.keyFile);
    regular(input.decoder);
    if (
      input.archive === input.keyFile ||
      input.archive === input.decoder ||
      input.keyFile === input.decoder ||
      lstatSync(input.archive).size !== input.ciphertextBytes ||
      lstatSync(input.keyFile).size !== 32 ||
      digest(readFileSync(input.decoder)) !== input.decoderSha256
    )
      fail();
    const cipherHash = createHash('sha256');
    for await (const chunk of createReadStream(input.archive))
      cipherHash.update(chunk);
    if (cipherHash.digest('hex') !== input.ciphertextSha256) fail();
    key = readFileSync(input.keyFile);
    const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(input.iv, 'hex')
      ),
      plainHash = createHash('sha256');
    decipher.setAAD(Buffer.from(input.aad));
    decipher.setAuthTag(Buffer.from(input.tag, 'hex'));
    const child = spawn(
      input.decoder,
      [
        '--no-owner',
        '--no-acl',
        '--data-only',
        '--file=-',
        ...input.tables.map((table) => '--table=' + table.split('.')[1]),
      ],
      {
        windowsHide: true,
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: process.env.PATH,
          PGCLIENTENCODING: 'UTF8',
          NODE_ENV: 'production',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    let errors = 0,
      plainBytes = 0,
      decoderClosed = false;
    child.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.length;
      if (errors > 65536) child.kill();
    });
    const completed = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        plainBytes += chunk.length;
        if (plainBytes > input.plaintextBytes) {
          callback(
            new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: 'Archive plaintext exceeds its declared size',
            })
          );
          return;
        }
        plainHash.update(chunk);
        if (decoderClosed || child.stdin.destroyed) {
          callback();
          return;
        }
        child.stdin.write(chunk, (error) => {
          if (error && closedPipe(error)) {
            decoderClosed = true;
            callback();
          } else callback(error);
        });
      },
      final(callback) {
        if (!decoderClosed && !child.stdin.destroyed) child.stdin.end();
        callback();
      },
    });
    child.stdin.on('error', (error) => {
      if (closedPipe(error)) decoderClosed = true;
      else sink.destroy(error);
    });
    const inputTask = pipeline(createReadStream(input.archive), decipher, sink),
      outputTask = (async () => {
        for await (const chunk of child.stdout)
          parser.push(Buffer.from(chunk as Uint8Array));
      })();
    const timer = setTimeout(() => {
      const error = new TRPCError({
        code: 'TIMEOUT',
        message: 'Archive decoder exceeded its reviewed deadline',
      });
      sink.destroy(error);
      child.stdout.destroy(error);
      child.kill();
    }, input.maximumDecodeMs);
    try {
      const results = await Promise.all([inputTask, outputTask, completed]);
      if (
        results[2] !== 0 ||
        errors ||
        plainBytes !== input.plaintextBytes ||
        plainHash.digest('hex') !== input.plaintextSha256 ||
        digest(readFileSync(input.decoder)) !== input.decoderSha256
      )
        fail();
      const data = parser.finish();
      const keySha256 = digest(key);
      const verifyUnchanged = async () => {
        let checkedKey: Buffer | undefined;
        try {
          regular(input.archive);
          regular(input.keyFile);
          regular(input.decoder);
          if (
            lstatSync(input.archive).size !== input.ciphertextBytes ||
            lstatSync(input.keyFile).size !== 32 ||
            digest(readFileSync(input.decoder)) !== input.decoderSha256
          )
            fail();
          checkedKey = readFileSync(input.keyFile);
          if (digest(checkedKey) !== keySha256) fail();
          const observed = createHash('sha256');
          let count = 0;
          for await (const chunk of createReadStream(input.archive, {
            signal: AbortSignal.timeout(input.maximumDecodeMs),
          })) {
            count += chunk.length;
            if (count > input.ciphertextBytes) fail();
            observed.update(chunk);
          }
          if (
            count !== input.ciphertextBytes ||
            observed.digest('hex') !== input.ciphertextSha256
          )
            fail();
        } catch {
          fail();
        } finally {
          checkedKey?.fill(0);
        }
      };
      await verifyUnchanged();
      return Object.freeze({
        data,
        authenticatedDecoded: true,
        plaintextBytes: plainBytes,
        ciphertextSha256: input.ciphertextSha256,
        verifyUnchanged,
      });
    } catch {
      child.kill();
      sink.destroy();
      child.stdout.destroy();
      await Promise.allSettled([inputTask, outputTask, completed]);
      return fail();
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return fail();
  } finally {
    key?.fill(0);
  }
}
