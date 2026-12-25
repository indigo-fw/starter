import { GET, POST } from '../route';
import { afterEach, expect, it, vi } from 'vitest';

import { getScope } from '@/core/lib/infra/scope';
import { setRegisteredSites } from '@/core/lib/site/registry';

const state = vi.hoisted(() => ({ seen: [] as (string | null)[] }));
vi.mock('@/lib/auth', () => ({ auth: {} }));
vi.mock('better-auth/next-js', () => ({
  toNextJsHandler: () => {
    const handle = async () => {
      state.seen.push(getScope());
      return new Response('ok');
    };
    return { GET: handle, POST: handle };
  },
}));

const SITES = [
  { id: 'alpha', name: 'Alpha', origins: ['http://alpha.test'] },
  { id: 'roleplay', name: 'Roleplay', origins: ['http://roleplay.test'] },
];
function request(origin: string) {
  return new Request(origin + '/api/auth/get-session', {
    headers: { host: new URL(origin).host },
  });
}
afterEach(() => {
  setRegisteredSites(null);
  state.seen = [];
});

it('serves auth inside the brand scope of the request host', async () => {
  setRegisteredSites(SITES);
  expect((await GET(request('http://roleplay.test'))).status).toBe(200);
  expect((await POST(request('http://alpha.test'))).status).toBe(200);
  expect(state.seen).toEqual(['roleplay', 'alpha']);
});

it('refuses unknown hosts before Better Auth sees them', async () => {
  setRegisteredSites(SITES);
  expect((await POST(request('http://evil.test'))).status).toBe(421);
  expect(state.seen).toEqual([]);
});
