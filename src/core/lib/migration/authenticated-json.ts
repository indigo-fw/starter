import {
  stagedSnapshotDigest,
  stagedSnapshotJson,
} from './staged-row-reconciliation';
import { TRPCError } from '@trpc/server';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const size = z
  .number()
  .int()
  .min(1)
  .max(256 * 1024 * 1024);
const shape = z
  .object({
    format: z.literal('indigo-json-aes256gcm-v1'),
    iv: z.string().regex(/^[a-f0-9]{24}$/),
    tag: z.string().regex(/^[a-f0-9]{32}$/),
    contextSha256: digest,
    plaintextSha256: digest,
    ciphertextSha256: digest,
    plaintextBytes: size,
    ciphertextBytes: size,
  })
  .strict();
export type AuthenticatedJsonManifest = z.infer<typeof shape>;
const hash = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
function fail(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: 'Complete authenticated bounded JSON evidence required',
  });
}
function contextBytes(input: string) {
  z.string().min(1).max(4096).parse(input);
  const bytes = Buffer.from(input, 'utf8');
  if (bytes.length > 4096) fail();
  return bytes;
}
/** No files/configuration or database authority. Caller protects key/storage and independently pins the manifest. */
export function sealAuthenticatedJson(
  value: unknown,
  key: Uint8Array,
  context: string,
  maximumBytes = 64 * 1024 * 1024
) {
  let secret: Buffer | undefined, plaintext: Buffer | undefined;
  try {
    size.parse(maximumBytes);
    if (!(key instanceof Uint8Array) || key.byteLength !== 32) fail();
    plaintext = Buffer.from(stagedSnapshotJson(value, maximumBytes), 'utf8');
    if (plaintext.length > maximumBytes) fail();
    const aad = contextBytes(context),
      iv = randomBytes(12);
    secret = Buffer.from(key);
    const cipher = createCipheriv('aes-256-gcm', secret, iv, {
      authTagLength: 16,
    });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
    ]);
    const manifest: AuthenticatedJsonManifest = {
      format: 'indigo-json-aes256gcm-v1',
      iv: iv.toString('hex'),
      tag: cipher.getAuthTag().toString('hex'),
      contextSha256: hash(aad),
      plaintextSha256: hash(plaintext),
      ciphertextSha256: hash(ciphertext),
      plaintextBytes: plaintext.length,
      ciphertextBytes: ciphertext.length,
    };
    return { manifest: Object.freeze(manifest), ciphertext };
  } catch {
    return fail();
  } finally {
    secret?.fill(0);
    plaintext?.fill(0);
  }
}
/** Plaintext is parsed/returned only after the full tag, lengths, hashes and purpose/scope context authenticate. */
export function openAuthenticatedJson(
  ciphertext: Uint8Array,
  rawManifest: unknown,
  key: Uint8Array,
  context: string,
  maximumBytes = 64 * 1024 * 1024
): unknown {
  let secret: Buffer | undefined,
    plaintext: Buffer | undefined,
    provisional: Buffer | undefined,
    tail: Buffer | undefined;
  try {
    size.parse(maximumBytes);
    const manifest = shape.parse(rawManifest),
      aad = contextBytes(context);
    if (
      !(key instanceof Uint8Array) ||
      key.byteLength !== 32 ||
      !(ciphertext instanceof Uint8Array) ||
      ciphertext.byteLength > maximumBytes ||
      manifest.plaintextBytes > maximumBytes ||
      manifest.ciphertextBytes !== ciphertext.byteLength ||
      manifest.plaintextBytes !== manifest.ciphertextBytes ||
      manifest.contextSha256 !== hash(aad) ||
      manifest.ciphertextSha256 !== hash(ciphertext)
    )
      fail();
    secret = Buffer.from(key);
    const decipher = createDecipheriv(
      'aes-256-gcm',
      secret,
      Buffer.from(manifest.iv, 'hex'),
      { authTagLength: 16 }
    );
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(manifest.tag, 'hex'));
    provisional = decipher.update(ciphertext);
    tail = decipher.final();
    plaintext = Buffer.concat([provisional, tail]);
    if (
      plaintext.length !== manifest.plaintextBytes ||
      hash(plaintext) !== manifest.plaintextSha256
    )
      fail();
    const value: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(plaintext)
    );
    stagedSnapshotDigest(value, maximumBytes);
    return value;
  } catch {
    return fail();
  } finally {
    secret?.fill(0);
    plaintext?.fill(0);
    provisional?.fill(0);
    tail?.fill(0);
  }
}
