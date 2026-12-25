import { notificationPath } from '../notification-path';
import { expect, it } from 'vitest';

it.each([
  '/',
  '/account/orders/42',
  '/de/blog/neu#comment',
  '/dashboard/settings/support/abc?from=bell',
])('keeps internal path %s', (value) => {
  expect(notificationPath(value)).toBe(value);
});
it.each([
  null,
  undefined,
  '',
  'https://outside.invalid',
  '//outside.invalid',
  '/a/..//outside.invalid',
  '/\\outside.invalid',
  '/\n/other',
  'relative',
  '/' + 'x'.repeat(2048),
])('omits unsupported inbox link %s', (value) => {
  expect(notificationPath(value)).toBeNull();
});
