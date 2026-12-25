import { digest, enrollment, generateRecovery, matchStep } from '../lib/proofs';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { describe, expect, it } from 'vitest';

const key = 'local synthetic enrollment test only';
describe('authenticator proof', () => {
  it('accepts one step drift, rejects reuse, wrong owners and corrupt secrets', async () => {
    const { uri, manualKey, ciphertext } = await enrollment(
      key,
      'one',
      'Vendor',
      'one@example.org'
    );
    expect(new URL(uri).searchParams.get('secret')).toBe(manualKey);
    const otp = createOTP(new TextDecoder().decode(base32.decode(manualKey)));
    const step = 56000000;
    for (const offset of [-1, 0, 1]) {
      const code = await otp.hotp(step + offset);
      expect(await matchStep(key, 'one', ciphertext, code, step * 30, -1)).toBe(
        step + offset
      );
      expect(
        await matchStep(key, 'one', ciphertext, code, step * 30, step + offset)
      ).toBeNull();
    }
    await expect(
      matchStep(key, 'two', ciphertext, '000000', step * 30, -1)
    ).rejects.toThrow();
    await expect(
      matchStep(key, 'one', ciphertext.slice(2), '000000', step * 30, -1)
    ).rejects.toThrow();
  });
  it('separates devices, recovery and owners', () => {
    const codes = generateRecovery();
    expect(new Set(codes).size).toBe(10);
    const code = codes.join('');
    expect(code).toMatch(/^[a-f0-9]{240}$/);
    expect(
      new Set([
        digest(key, 'a', 'device', code),
        digest(key, 'a', 'recovery', code),
        digest(key, 'b', 'device', code),
      ]).size
    ).toBe(3);
    expect(() => digest('', 'a', 'device', code)).toThrow();
  });
});
