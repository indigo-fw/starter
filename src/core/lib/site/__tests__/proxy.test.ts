import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';

import { setRegisteredSites } from '@/core/lib/site/registry';
import { config, proxy } from '@/proxy';

vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn().mockResolvedValue(null) } },
}));
vi.mock('@/core/lib/api/edge-rate-limit', () => ({
  edgeRateLimit: vi.fn().mockResolvedValue(true),
}));

const SITES = [
  { id: 'alpha', name: 'Alpha', origins: ['http://alpha.test'] },
  { id: 'roleplay', name: 'Roleplay', origins: ['http://roleplay.test'] },
];
function request(url: string, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    headers: { host: new URL(url).host, ...headers },
  });
}
afterEach(() => setRegisteredSites(null));

it('refuses pages, auth, tRPC and other API paths on an unregistered host', async () => {
  setRegisteredSites(SITES);
  for (const path of [
    '/',
    '/account',
    '/api/auth/get-session',
    '/api/trpc/x',
    '/api/upload',
  ]) {
    const response = await proxy(request('http://evil.test' + path));
    expect(response.status).toBe(421);
  }
});

it('forwards only the server-resolved site, never client site headers', async () => {
  setRegisteredSites(SITES);
  const response = await proxy(
    request('http://roleplay.test/api/trpc/x', {
      'x-site-id': 'spoofed',
      'x-site-schema': 'site_evil',
      'x-indigo-site': 'alpha',
      'x-forwarded-host': 'evil.test',
      'x-forwarded-proto': 'https',
    })
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('x-middleware-request-x-indigo-site')).toBe(
    'roleplay'
  );
  // Better Auth builds email links from the forwarded host and protocol.
  expect(response.headers.get('x-middleware-request-x-forwarded-host')).toBe(
    'roleplay.test'
  );
  expect(response.headers.get('x-middleware-request-x-forwarded-proto')).toBe(
    'http'
  );
  expect(response.headers.get('x-middleware-request-x-site-id')).toBeNull();
  expect(response.headers.get('x-middleware-request-x-site-schema')).toBeNull();
  const overridden =
    response.headers.get('x-middleware-override-headers') ?? '';
  expect(overridden.split(',')).not.toContain('x-site-id');
});

it('changes nothing for a single-site deployment except dropping spoofed headers', async () => {
  const response = await proxy(
    request('http://anything.test/api/trpc/x', { 'x-site-id': 'spoofed' })
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('x-middleware-request-x-indigo-site')).toBeNull();
  expect(response.headers.get('x-middleware-request-x-site-id')).toBeNull();
});

it('runs on every API path so the site check cannot be skipped', () => {
  expect(config.matcher).toContain('/api/:path*');
});

it('keeps health probes reachable on internal hostnames', async () => {
  setRegisteredSites(SITES);
  const response = await proxy(request('http://localhost:3000/api/health'));
  expect(response.status).toBe(200);
  expect(
    (await proxy(request('http://localhost:3000/api/healthz'))).status
  ).toBe(421);
});
