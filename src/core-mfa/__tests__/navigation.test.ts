import {
  destination,
  securityPath,
  verificationRedirect,
} from '../components/navigation';
import { expect, it } from 'vitest';

it('preserves local query, fragment and locale while rejecting external or looping redirects', () => {
  const path = '/de/chat/abc?topic=hello%20world#here';
  expect(destination(path)).toBe(path);
  expect(
    new URL(securityPath(path), 'https://local.invalid').searchParams.get(
      'returnTo'
    )
  ).toBe(path);
  for (const value of [
    '//evil.example',
    '/a/..//evil.example',
    '/%2Fevil.example',
    '/\\evil.example',
    'javascript:alert(1)',
    'https://evil.example',
    '/de/user/security',
    '/api/auth/sign-out',
    '/login',
    '/%zz',
  ])
    expect(destination(value)).toBe('/account');
});

it('only redirects explicit recent-session refusals and never accepts an external return target', () => {
  const data = { code: 'FORBIDDEN', recentSessionRequired: true };
  expect(verificationRedirect({ data }, '/fr/profile?view=1#focus')).toBe(
    '/user/security?verify=1&returnTo=%2Ffr%2Fprofile%3Fview%3D1%23focus'
  );
  expect(verificationRedirect({ data }, '//evil.example')).toBe(
    '/user/security?verify=1&returnTo=%2Faccount'
  );
  expect(
    verificationRedirect({ data }, '/account', { handlesAuthError: true })
  ).toBeNull();
  for (const wrong of [
    null,
    {},
    'FORBIDDEN',
    { code: 'FORBIDDEN' },
    { ...data, code: 'NOT_FOUND' },
    { ...data, recentSessionRequired: 1 },
  ]) {
    expect(verificationRedirect({ data: wrong }, '/account')).toBeNull();
  }
});
