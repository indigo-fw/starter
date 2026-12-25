import type { InovioConfig } from './config';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface CardTokenCredentials {
  uniqueId: string;
  timestamp: string;
  signature: string;
}

/** Valid for five minutes and for one token request (gateway manual 4.8.1.1). */
export function cardTokenCredentials(
  config: Pick<InovioConfig, 'gatewaySecret' | 'site'>,
  now = new Date()
): CardTokenCredentials {
  const timestamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const uniqueId = randomBytes(16).toString('hex');
  return {
    uniqueId,
    timestamp,
    signature: createHmac('sha256', config.gatewaySecret)
      .update(timestamp + uniqueId + config.site)
      .digest('hex'),
  };
}

function sameText(a: string, b: string) {
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Inovio does not document the header name, the encoding or whether the secret
 * is base64. Accept every documented shape of the same HMAC over the raw body.
 */
export function verifyInovioPostback(
  rawBody: string,
  headers: Headers,
  secret: string
): boolean {
  if (!secret || !rawBody) return false;
  const keys = [Buffer.from(secret, 'utf8')];
  const decoded = Buffer.from(secret, 'base64');
  if (
    decoded.length >= 16 &&
    decoded.toString('base64').replace(/=+$/, '') === secret.replace(/=+$/, '')
  )
    keys.push(decoded);
  const expected = keys.map((key) =>
    createHmac('sha256', key).update(rawBody, 'utf8').digest()
  );
  let valid = false;
  headers.forEach((value) => {
    const given = value.trim().replace(/^sha256=/i, '');
    if (given.length < 43 || given.length > 64) return;
    for (const digest of expected)
      if (
        sameText(given.toLowerCase(), digest.toString('hex')) ||
        sameText(given, digest.toString('base64'))
      )
        valid = true;
  });
  return valid;
}
