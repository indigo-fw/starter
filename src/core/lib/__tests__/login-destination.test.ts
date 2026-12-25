import {
  customerLoginDestination,
  destination,
} from '../auth/login-destination';
import { expect, it } from 'vitest';

it.each([
  'https://outside.invalid',
  '//outside.invalid',
  '/a/..//outside.invalid',
  '/de/login',
  '/dashboard/login?callbackUrl=/login',
  '/%5Coutside.invalid',
  '/%2foutside.invalid',
  '/%0A',
  '/api/auth/sign-out',
  '/user/security',
  '/bad%',
  'javascript:alert(1)',
])('refuses unsafe or recursive sign-in return %s', (path) => {
  expect(destination(path)).toBe('/account');
  expect(customerLoginDestination(path, 'de')).toBe('/de/account');
});
it('keeps queries and hashes in the correct locale exactly once', () => {
  expect(customerLoginDestination('/de/chat?x=3#c', 'de')).toBe(
    '/de/chat?x=3#c'
  );
  expect(customerLoginDestination('/es?x=1', 'fr')).toBe('/es?x=1');
  expect(customerLoginDestination('/builder/saved', 'de')).toBe(
    '/de/builder/saved'
  );
  expect(customerLoginDestination('/dashboard/settings', 'de')).toBe(
    '/dashboard/settings'
  );
  expect(customerLoginDestination('/chat', '//outside.invalid')).toBe('/chat');
});
