// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';

import { isGuestAddress } from '@/core/lib/auth/guest-address';
import { inboxInput } from '@/core/lib/auth/inbox-change';

const site = vi.hoisted(() => ({}) as { guestEmailDomain?: string });
vi.mock('@/config/site', () => ({ siteConfig: site }));
vi.mock('@/server/db', () => ({ db: {} }));
afterEach(() => delete site.guestEmailDomain);

it('recognizes the reserved domain and one more domain of the project', () => {
  for (const [address, reserved, own] of [
    ['a@anonymous.local', true, true],
    ['A@Anonymous.LOCAL', true, true],
    ['a@guests.test', false, true],
    ['a@sub.anonymous.local', false, false],
    ['anonymous.local@example.com', false, false],
    ['', false, false],
    [null, false, false],
    [undefined, false, false],
  ] as const) {
    delete site.guestEmailDomain;
    expect(isGuestAddress(address), String(address)).toBe(reserved);
    site.guestEmailDomain = 'Guests.test';
    expect(isGuestAddress(address), String(address)).toBe(own);
  }
});
it('refuses a guest address as the new address of an account', () => {
  site.guestEmailDomain = 'guests.test';
  const accepts = (newEmail: string) =>
    inboxInput.safeParse({
      action: 'request',
      browserId: 'browser',
      currentPassword: 'sample password',
      newEmail,
    }).success;
  expect(accepts('member@example.com')).toBe(true);
  expect(accepts('Hidden@Anonymous.local')).toBe(false);
  expect(accepts('hidden@guests.test')).toBe(false);
});
