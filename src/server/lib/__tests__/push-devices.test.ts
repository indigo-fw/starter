import { browserDevice } from '../push-devices';
import { createECDH, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';

const p256dh = createECDH('prime256v1').generateKeys().toString('base64url');
const auth = randomBytes(16).toString('base64url');
const valid = {
  endpoint: 'https://fcm.googleapis.com/push/token',
  p256dh,
  auth,
};

it.each([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.apple.com',
  'wns.notify.windows.com',
])('accepts a browser registration for %s', (host) => {
  expect(
    browserDevice.safeParse({
      ...valid,
      endpoint: 'https://' + host + '/v1/token',
    }).success
  ).toBe(true);
});
it.each([
  'http://fcm.googleapis.com/x',
  'https://push.apple.com:99/x',
  'https://push.apple.com.other.test/x',
  'https://push.apple.com@localhost/x',
  'https://fakepush.apple.com/x',
  'https://x@push.apple.com/x',
  'https://push.apple.com/x#fake',
  'https://push.apple.com/',
  'https://127.0.0.1/x',
])('rejects invalid push destination %s', (endpoint) => {
  expect(browserDevice.safeParse({ ...valid, endpoint }).success).toBe(false);
});
it('rejects malformed or substituted keys and caller-selected owners', () => {
  for (const patch of [
    { auth: auth + '=' },
    { p256dh: Buffer.alloc(65, 4).toString('base64url') },
    { auth: 'x' },
    { userId: crypto.randomUUID() },
  ]) {
    expect(browserDevice.safeParse({ ...valid, ...patch }).success).toBe(false);
  }
});
