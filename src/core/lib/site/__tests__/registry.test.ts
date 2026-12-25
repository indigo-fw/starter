import {
  buildSites,
  currentSite,
  normalizeHost,
  registeredSites,
  safeReturnPath,
  setRegisteredSites,
  siteForHost,
  siteHosts,
  sitesEnabled,
  trustedSiteOrigins,
} from '../registry';
import {
  SITE_HEADER,
  forwardedSiteHeaders,
  requireRequestSite,
  resolveRequestSite,
  resolveSocketSite,
} from '../request';
import { withSiteScope } from '../route-scope';
import { afterEach, expect, it, vi } from 'vitest';

import { getScope, withScope } from '@/core/lib/infra/scope';
import { getServerAppUrl } from '@/lib/app-url-runtime';

const SITES = [
  {
    id: 'alpha',
    name: 'Alpha',
    origins: ['https://alpha.example', 'https://www.alpha.example'],
  },
  {
    id: 'roleplay',
    name: 'Roleplay',
    origins: ['http://roleplay.localhost:3034'],
  },
];
afterEach(() => {
  setRegisteredSites(null);
  vi.unstubAllEnvs();
});

it('stays in single-site mode without INDIGO_SITES and changes nothing', () => {
  vi.stubEnv('INDIGO_SITES', '');
  setRegisteredSites(null);
  expect(sitesEnabled()).toBe(false);
  expect(resolveRequestSite('anything.example')).toEqual({ status: 'single' });
  expect(requireRequestSite(new Headers({ host: 'x' }))).toBeNull();
  expect(trustedSiteOrigins()).toEqual([]);
});

it('reads INDIGO_SITES once and resolves exact hosts with default ports removed', () => {
  vi.stubEnv('INDIGO_SITES', JSON.stringify(SITES));
  setRegisteredSites(null);
  expect(registeredSites().map((s) => s.id)).toEqual(['alpha', 'roleplay']);
  expect(siteForHost('ALPHA.example')?.id).toBe('alpha');
  expect(siteForHost('www.alpha.example:443')?.id).toBe('alpha');
  expect(siteForHost('alpha.example.')?.id).toBe('alpha');
  expect(siteForHost('roleplay.localhost:3034')?.id).toBe('roleplay');
  expect(siteForHost('roleplay.localhost')).toBeUndefined();
  expect(siteForHost('evil.alpha.example')).toBeUndefined();
  expect(siteForHost('alpha.example.evil.test')).toBeUndefined();
  expect(registeredSites()[0]?.origin).toBe('https://alpha.example');
  expect(trustedSiteOrigins()).toEqual([
    'https://alpha.example',
    'https://www.alpha.example',
    'http://roleplay.localhost:3034',
  ]);
});

it('fails startup on an invalid configuration instead of falling back', () => {
  vi.stubEnv('INDIGO_SITES', '{not json');
  setRegisteredSites(null);
  expect(() => sitesEnabled()).toThrow('INDIGO_SITES is not valid JSON');
  expect(() =>
    buildSites([
      { id: 'a1', name: 'A', origins: ['https://same.example'] },
      { id: 'b1', name: 'B', origins: ['https://same.example'] },
    ])
  ).toThrow('registered twice');
  expect(() =>
    buildSites([
      { id: 'dup', name: 'A', origins: ['https://a.example'] },
      { id: 'dup', name: 'B', origins: ['https://b.example'] },
    ])
  ).toThrow('Duplicate site id');
  for (const origin of [
    'https://a.example/path',
    'https://user:pw@a.example',
    'ftp://a.example',
    'https://a.example?x=1',
    'not a url',
  ])
    expect(() =>
      buildSites([{ id: 'aa', name: 'A', origins: [origin] }])
    ).toThrow();
  expect(() =>
    buildSites([{ id: 'Bad Id', name: 'A', origins: ['https://a.example'] }])
  ).toThrow();
});

it('requires https origins in production', () => {
  vi.stubEnv('NODE_ENV', 'production');
  expect(() =>
    buildSites([{ id: 'aa', name: 'A', origins: ['http://a.example'] }])
  ).toThrow('https');
  expect(
    buildSites([{ id: 'aa', name: 'A', origins: ['https://a.example'] }])[0]
      ?.origin
  ).toBe('https://a.example');
});

it('fails closed on an unregistered host', () => {
  setRegisteredSites(SITES);
  expect(resolveRequestSite('evil.test')).toEqual({ status: 'unknown' });
  expect(resolveRequestSite(null)).toEqual({ status: 'unknown' });
  expect(resolveRequestSite('bad host/x')).toEqual({ status: 'unknown' });
  expect(() => requireRequestSite(new Headers({ host: 'evil.test' }))).toThrow(
    'Unknown site'
  );
  expect(requireRequestSite(new Headers({ host: 'alpha.example' }))?.id).toBe(
    'alpha'
  );
});

it('drops every client-supplied site header and sets only the resolved site', () => {
  setRegisteredSites(SITES);
  const incoming = new Headers({
    host: 'alpha.example',
    'x-site-id': 'spoofed',
    'x-site-schema': 'public; drop table user',
    [SITE_HEADER]: 'roleplay',
    cookie: 'keep=1',
  });
  const out = forwardedSiteHeaders(
    incoming,
    resolveRequestSite('alpha.example')
  );
  expect(out.get('x-site-id')).toBeNull();
  expect(out.get('x-site-schema')).toBeNull();
  expect(out.get(SITE_HEADER)).toBe('alpha');
  expect(out.get('cookie')).toBe('keep=1');
  const single = forwardedSiteHeaders(incoming, { status: 'single' });
  expect(single.get(SITE_HEADER)).toBeNull();
  expect(single.get('x-site-id')).toBeNull();
});

it('accepts only relative in-app return paths', () => {
  expect(safeReturnPath(undefined)).toBe('/');
  expect(safeReturnPath('/account?tab=1#x')).toBe('/account?tab=1#x');
  for (const bad of [
    '//evil.test/x',
    '/a/..//other.test',
    '/de/login?callbackUrl=/account',
    '/user/security',
    '/api/auth/callback',
    '/%2fother.test',
    '/%5cother.test',
    '/%00',
    '/bad%path',
    '/' + 'é'.repeat(100),
    'https://evil.test',
    '/\\evil.test',
    'account',
    '/a\nb',
    '/' + 'a'.repeat(600),
  ])
    expect(safeReturnPath(bad)).toBeNull();
  expect(normalizeHost('  Host.Example:80 ')).toBe('host.example');
  expect(normalizeHost('a@b')).toBeNull();
});

it('accepts sockets by registered page origin, even on a dedicated port', () => {
  setRegisteredSites(SITES);
  expect(
    resolveSocketSite('localhost:3035', 'http://roleplay.localhost:3034')
  ).toMatchObject({ status: 'resolved', site: { id: 'roleplay' } });
  expect(resolveSocketSite('alpha.example', 'https://evil.test')).toEqual({
    status: 'foreign_origin',
  });
  // Same host but another scheme or port is a different origin.
  expect(resolveSocketSite('alpha.example', 'http://alpha.example')).toEqual({
    status: 'foreign_origin',
  });
  expect(resolveSocketSite('alpha.example', null)).toMatchObject({
    status: 'resolved',
  });
  expect(resolveSocketSite('localhost:3035', null)).toEqual({
    status: 'unknown',
  });
  setRegisteredSites([]);
  expect(resolveSocketSite('x', 'http://evil.test')).toEqual({
    status: 'single',
  });
});

it('pins the forwarded host and protocol to the registered origin', () => {
  setRegisteredSites(SITES);
  const headers = forwardedSiteHeaders(
    new Headers({
      host: 'www.alpha.example',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'http',
    }),
    resolveRequestSite('www.alpha.example')
  );
  expect(headers.get(SITE_HEADER)).toBe('alpha');
  expect(headers.get('x-forwarded-host')).toBe('alpha.example');
  expect(headers.get('x-forwarded-proto')).toBe('https');
  const single = forwardedSiteHeaders(
    new Headers({ 'x-forwarded-host': 'kept.example' }),
    { status: 'single' }
  );
  expect(single.get('x-forwarded-host')).toBe('kept.example');
});

it('exposes every registered host and the brand of the current scope', () => {
  setRegisteredSites(SITES);
  expect(siteHosts()).toEqual([
    'alpha.example',
    'www.alpha.example',
    'roleplay.localhost:3034',
  ]);
  expect(currentSite()).toBeUndefined();
  expect(withScope('roleplay', () => currentSite()?.name)).toBe('Roleplay');
  expect(withScope('unknown', () => currentSite())).toBeUndefined();
});

it('builds server URLs for the brand of the current scope', () => {
  vi.stubEnv('BETTER_AUTH_URL', 'https://deployment.example');
  setRegisteredSites(SITES);
  expect(getServerAppUrl()).toBe('https://deployment.example');
  expect(withScope('roleplay', () => getServerAppUrl())).toBe(
    'http://roleplay.localhost:3034'
  );
  setRegisteredSites(null);
  vi.stubEnv('INDIGO_SITES', '');
  expect(withScope('roleplay', () => getServerAppUrl())).toBe(
    'https://deployment.example'
  );
});

it('runs route handlers inside the brand scope and refuses unknown hosts', async () => {
  setRegisteredSites(SITES);
  const seen: (string | null)[] = [];
  const handle = async () => {
    seen.push(getScope());
    return new Response('ok');
  };
  const roleplay = new Request('http://roleplay.localhost:3034/api/auth/x', {
    headers: { host: 'roleplay.localhost:3034' },
  });
  expect((await withSiteScope(roleplay, handle)).status).toBe(200);
  const evil = new Request('http://evil.example/api/auth/x', {
    headers: { host: 'evil.example' },
  });
  expect((await withSiteScope(evil, handle)).status).toBe(421);
  setRegisteredSites(null);
  vi.stubEnv('INDIGO_SITES', '');
  expect((await withSiteScope(evil, handle)).status).toBe(200);
  expect(seen).toEqual(['roleplay', null]);
});
