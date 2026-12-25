// @vitest-environment node
import {
  canGenerateLocalPassword,
  installerCredentials,
  requireReviewSchema,
} from '../provision-user';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const base = {
  email: '  OPERATOR@example.invalid ',
  name: undefined,
  password: 'synthetic-only-testing',
  localAuto: false,
  publicEmail: undefined,
  publicPassword: undefined,
};
describe('installer credentials before reset', () => {
  it('normalizes the sign-in address without changing the configured secret', () => {
    expect(installerCredentials(base)).toEqual({
      email: 'operator@example.invalid',
      name: 'operator',
      password: base.password,
      generated: false,
    });
  });
  it.each([
    '',
    '      ',
    ' asdfasdf ',
    'DEMO1234',
    'Password',
    'a'.repeat(129),
  ])('rejects invalid input without echoing it (case %#)', (password) => {
    expect(() => installerCredentials({ ...base, password })).toThrow(
      /^Invalid installer password\. Set INIT_ADMIN_PASSWORD to 12 to 128 characters\.$/
    );
  });
  it('rejects a missing password outside local auto mode', () => {
    expect(() =>
      installerCredentials({ ...base, password: undefined })
    ).toThrow(/password/);
  });
  it('keeps fresh local auto credentials random and never overwrites provided ones', () => {
    const local = { ...base, localAuto: true };
    const first = installerCredentials({ ...local, password: undefined });
    expect(first.generated).toBe(true);
    expect(first.password.length).toBeGreaterThanOrEqual(22);
    expect(
      installerCredentials({ ...local, password: undefined }).password
    ).not.toEqual(first.password);
    expect(installerCredentials(local).generated).toBe(false);
  });
  it('rejects invalid or public account details', () => {
    expect(() => installerCredentials({ ...base, email: 'bad' })).toThrow(
      /email/
    );
    expect(() =>
      installerCredentials({ ...base, publicEmail: 'Operator@EXAMPLE.invalid' })
    ).toThrow(/demo/);
    expect(() =>
      installerCredentials({ ...base, publicPassword: base.password })
    ).toThrow(/demo/);
  });
  it('checks a replacement credential before getting the tables to truncate', () => {
    const source = readFileSync('src/scripts/init.ts', 'utf8');
    const beforeReset = source.indexOf('await prepareReplacement()');
    expect(beforeReset).toBeGreaterThan(0);
    expect(source.indexOf('TRUNCATE TABLE')).toBeGreaterThan(beforeReset);
    expect(source).not.toContain('asdfasdf');
  });
});

it('never prints generated credentials in automated, remote, demo or production setup', () => {
  const local = 'postgresql://localhost/private';
  const dev = { NODE_ENV: 'development' } as const;
  expect(canGenerateLocalPassword(local, dev, true)).toBe(true);
  for (const origin of ['https://brand.invalid', 'not a URL']) {
    expect(
      canGenerateLocalPassword(
        local,
        { ...dev, NEXT_PUBLIC_APP_URL: origin },
        true
      )
    ).toBe(false);
    expect(
      canGenerateLocalPassword(local, { ...dev, BETTER_AUTH_URL: origin }, true)
    ).toBe(false);
  }
  expect(canGenerateLocalPassword(local, dev, false)).toBe(false);
  expect(
    canGenerateLocalPassword(local, { NODE_ENV: 'production' }, true)
  ).toBe(false);
  expect(canGenerateLocalPassword(local, { ...dev, CI: 'true' }, true)).toBe(
    false
  );
  expect(
    canGenerateLocalPassword(
      local,
      { ...dev, INDIGO_ROBOTS_PROFILE: 'demo' },
      true
    )
  ).toBe(false);
  expect(
    canGenerateLocalPassword('postgresql://db.invalid/private', dev, true)
  ).toBe(false);
  expect(
    canGenerateLocalPassword(local + '?host=remote.invalid', dev, true)
  ).toBe(false);
});

it('refuses missing review tables or inactive revocation triggers while permitting a clean base install', () => {
  expect(() => requireReviewSchema(undefined, false)).toThrow();
  expect(() =>
    requireReviewSchema({ installed: false, protected: false }, true)
  ).toThrow();
  expect(() =>
    requireReviewSchema({ installed: true, protected: false }, false)
  ).toThrow();
  expect(() =>
    requireReviewSchema({ installed: true, protected: true }, true)
  ).not.toThrow();
  expect(() =>
    requireReviewSchema({ installed: false, protected: false }, false)
  ).not.toThrow();
});
