import { readFreshSession, requireFreshSession } from '../fresh-session';
import { beforeEach, expect, it, vi } from 'vitest';

import { invalidateUserSessions } from '@/core/lib/auth/session-invalidation';

const getSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession } } }));
vi.mock('@/core/lib/infra/redis', () => ({
  getPublisher: () => null,
  getSubscriber: () => null,
}));

const strict = { allowImpersonation: false };
const staff = { allowImpersonation: true };
const headers = new Headers({ cookie: 'synthetic' });
const member = (session: object = {}, user: object = {}) => {
  const id = crypto.randomUUID();
  return {
    user: { id, banned: false, ...user },
    session: {
      id: crypto.randomUUID(),
      userId: id,
      createdAt: new Date(Date.now() - 60_000),
      impersonatedBy: null as string | null,
      ...session,
    },
  };
};

beforeEach(() => getSession.mockReset());

it('asks the database, never the cookie cache, and does not extend the session', async () => {
  const current = member();
  getSession.mockResolvedValue(current);
  expect(await readFreshSession(headers, strict)).toEqual({
    session: current,
    refused: null,
  });
  expect(await requireFreshSession(headers, strict)).toBe(current);
  expect(getSession).toHaveBeenCalledWith({
    headers,
    query: { disableCookieCache: true, disableRefresh: true },
  });
});

it.each([null, { user: null, session: null }])(
  'tells a visitor without a session apart',
  async (current) => {
    getSession.mockResolvedValue(current);
    expect(await readFreshSession(headers, staff)).toEqual({
      session: null,
      refused: 'signed-out',
    });
    await expect(requireFreshSession(headers, staff)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  }
);

it('refuses a session from before the invalidation and accepts a later one', async () => {
  const current = member();
  getSession.mockResolvedValue(current);
  await invalidateUserSessions(current.user.id);
  for (const options of [strict, staff]) {
    expect(await readFreshSession(headers, options)).toEqual({
      session: null,
      refused: 'ended',
    });
    await expect(requireFreshSession(headers, options)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  }
  current.session.createdAt = new Date(Date.now() + 1000);
  expect((await readFreshSession(headers, strict)).session).toBe(current);
});

it.each([
  ['a banned member', member({}, { banned: true }), headers],
  ['the session of somebody else', member({ userId: 'other' }), headers],
  ['a credential without a session row', member({ id: undefined }), headers],
  ['an API key', member(), new Headers({ 'x-api-key': 'synthetic' })],
  ['a bearer token', member(), new Headers({ authorization: 'synthetic' })],
])('refuses %s, also where staff may look', async (_name, current, request) => {
  getSession.mockResolvedValue(current);
  for (const options of [strict, staff]) {
    expect(await readFreshSession(request, options)).toEqual({
      session: null,
      refused: 'refused',
    });
    await expect(requireFreshSession(request, options)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  }
});

it('lets staff act as a member only where the caller says so', async () => {
  const current = member({ impersonatedBy: 'staff' });
  getSession.mockResolvedValue(current);
  expect(await readFreshSession(headers, strict)).toEqual({
    session: null,
    refused: 'refused',
  });
  await expect(requireFreshSession(headers, strict)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect((await readFreshSession(headers, staff)).session).toBe(current);
});
