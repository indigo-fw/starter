// @vitest-environment node
import { checkMfaHost } from '../lib/installation';
import { mfaPlugin } from '../lib/plugin';
import type { BetterAuthOptions } from 'better-auth';
import { expect, it, vi } from 'vitest';

import { db } from '@/server/db';

vi.mock('../register', () => ({ registerMfa: vi.fn() }));
const plugin = mfaPlugin({ db, site: () => null, notify: async () => {} });
const options: BetterAuthOptions = {
  plugins: [plugin],
  session: { cookieCache: { enabled: false } },
};
const key = 'development-only-test-key-for-setup-policy';
it('requires the MFA handler and exclusive ownership of session and proof routes', () => {
  expect(() => checkMfaHost(options, key)).not.toThrow();
  for (const plugins of [
    [],
    [plugin, plugin],
    [
      plugin,
      {
        id: 'other',
        endpoints: { other: plugin.endpoints.requestPasswordReset },
      },
    ],
    [{ id: plugin.id }],
    [
      plugin,
      { id: 'other', endpoints: { other: plugin.endpoints.getSession } },
    ],
    [plugin, { id: 'other', endpoints: { mfa: plugin.endpoints.mfa } }],
    [
      plugin,
      { id: 'other', endpoints: { other: plugin.endpoints.resetPassword } },
    ],
  ]) {
    expect(() => checkMfaHost({ ...options, plugins }, key)).toThrow(
      'one mfaPlugin'
    );
  }
});
it('refuses cookie caching and absent, default or short key material', () => {
  expect(() => checkMfaHost({ plugins: [plugin] }, key)).toThrow('caching');
  expect(() =>
    checkMfaHost(
      { ...options, session: { cookieCache: { enabled: true } } },
      key
    )
  ).toThrow('caching');
  for (const value of [
    '',
    'a'.repeat(31),
    'better-auth-secret-12345678901234567890',
  ])
    expect(() => checkMfaHost(options, value)).toThrow(
      'dedicated Better Auth secret'
    );
});

it('requires session revocation and database-backed password reset proof', () => {
  const config = {
    ...options,
    emailAndPassword: { enabled: true, revokeSessionsOnPasswordReset: true },
  };
  expect(() => checkMfaHost(config, key)).not.toThrow();
  expect(() =>
    checkMfaHost({ ...config, emailAndPassword: { enabled: true } }, key)
  ).toThrow('session revocation');
  expect(() =>
    checkMfaHost(
      { ...config, verification: { storeIdentifier: 'hashed' } },
      key
    )
  ).toThrow('database verification');
});
