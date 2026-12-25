// @vitest-environment node
import { verifyDjangoPbkdf2, verifySaltedSha512 } from '../legacy-password';
import { createHash, pbkdf2Sync } from 'node:crypto';
import { describe, expect, it } from 'vitest';

describe('imported legacy passwords', () => {
  const password = 'test-only-pässword';
  const salt = 'synthetic-salt';
  const django = `pbkdf2_sha256$1000$${salt}$${pbkdf2Sync(password, salt, 1000, 32, 'sha256').toString('base64')}`;
  it('verifies Django UTF-8 passwords and rejects wrong ones', async () => {
    expect(await verifyDjangoPbkdf2(password, django)).toBe(true);
    expect(await verifyDjangoPbkdf2('wrong', django)).toBe(false);
  });
  it.each([
    '',
    '-',
    'pbkdf2_sha256$0$x$x',
    'pbkdf2_sha256$10000001$x$' + 'A'.repeat(43) + '=',
    'pbkdf2_sha256$1oops$x$x',
    django + '$extra',
  ])('rejects malformed or unbounded Django hash %j', async (encoded) => {
    expect(await verifyDjangoPbkdf2(password, encoded)).toBe(false);
  });
  it.each([true, false])(
    'supports historical salted SHA-512 order %j',
    (first) => {
      const digest = createHash('sha512')
        .update(first ? salt + password : password + salt)
        .digest('hex');
      expect(verifySaltedSha512(password, `${salt}:${digest}`)).toBe(true);
      expect(verifySaltedSha512('wrong', `${salt}:${digest}`)).toBe(false);
    }
  );
  it.each(['', '-', 'salt:nothex', 'salt:' + 'a'.repeat(127), ':', 'a:b:c'])(
    'fails closed on malformed SHA-512 %j',
    (encoded) => {
      expect(verifySaltedSha512(password, encoded)).toBe(false);
    }
  );
  it('bounds password input', async () => {
    expect(await verifyDjangoPbkdf2('a'.repeat(4097), django)).toBe(false);
    expect(
      verifySaltedSha512('a'.repeat(4097), 'salt:' + 'a'.repeat(128))
    ).toBe(false);
  });
});
