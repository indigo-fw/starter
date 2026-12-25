import { createOTP } from '@better-auth/utils/otp';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export function digest(
  key: string,
  owner: string,
  kind: 'recovery' | 'device' | 'secret',
  value: string
) {
  if (Buffer.byteLength(key) < 32)
    throw new Error('MFA requires a configured secret of at least 32 bytes');
  return createHmac('sha256', key)
    .update(JSON.stringify(['indigo-mfa-v1', owner, kind, value]))
    .digest('hex');
}
export async function enrollment(
  key: string,
  owner: string,
  issuer: string,
  email: string
) {
  const secret = randomBytes(20).toString('base64url');
  const uri = createOTP(secret).url(issuer, email);
  const manualKey = new URL(uri).searchParams.get('secret');
  if (!manualKey) throw new Error('Could not generate authenticator setup');
  const ciphertext = await symmetricEncrypt({
    key: digest(key, owner, 'secret', ''),
    data: secret,
  });
  return { uri, manualKey, ciphertext };
}
export async function matchStep(
  key: string,
  owner: string,
  ciphertext: string,
  code: string,
  seconds: number,
  previous: number
) {
  if (!/^\d{6}$/.test(code)) return null;
  const secret = await symmetricDecrypt({
    key: digest(key, owner, 'secret', ''),
    data: ciphertext,
  });
  const otp = createOTP(secret);
  const current = Math.floor(seconds / 30);
  let matched: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    const expected = await otp.hotp(step);
    if (
      timingSafeEqual(Buffer.from(expected), Buffer.from(code)) &&
      step > previous
    )
      matched = step;
  }
  return matched;
}
export function generateRecovery() {
  return Array.from({ length: 10 }, () => randomBytes(12).toString('hex'));
}
