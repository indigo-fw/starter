import { createHash, pbkdf2, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(pbkdf2);

/** Only for explicitly imported Django credentials. New passwords use the active auth hasher. */
export async function verifyDjangoPbkdf2(
  password: string,
  encoded: string
): Promise<boolean> {
  const match =
    /^pbkdf2_sha256\$([1-9][0-9]{0,7})\$([^$]{1,128})\$([A-Za-z0-9+/]{43}=)$/.exec(
      encoded
    );
  if (!match || password.length > 4096) return false;
  const [, roundsText, salt, digest] = match;
  if (!roundsText || !salt || !digest) return false;
  const rounds = Number(roundsText);
  if (rounds > 10_000_000) return false;
  const expected = Buffer.from(digest, 'base64');
  if (expected.length !== 32 || expected.toString('base64') !== digest)
    return false;
  const actual = await derive(password, salt, rounds, 32, 'sha256');
  return timingSafeEqual(actual, expected);
}

/** Legacy salted SHA-512 supports the two historical concatenation orders. */
export function verifySaltedSha512(password: string, encoded: string): boolean {
  const match = /^([^:]{1,128}):([a-f0-9]{128})$/i.exec(encoded);
  if (!match || password.length > 4096) return false;
  const [, salt, digest] = match;
  if (!salt || !digest) return false;
  const expected = Buffer.from(digest, 'hex');
  const before = createHash('sha512')
    .update(salt + password)
    .digest();
  const after = createHash('sha512')
    .update(password + salt)
    .digest();
  const first = timingSafeEqual(before, expected);
  const second = timingSafeEqual(after, expected);
  return first || second;
}
