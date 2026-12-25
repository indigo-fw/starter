import { getActiveSession } from '../active-session';
import { beforeEach, expect, it, vi } from 'vitest';

import { invalidateUserSessions } from '@/core/lib/auth/session-invalidation';

const state = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: () => Promise.resolve(state.session) } },
}));
vi.mock('@/core/lib/infra/redis', () => ({
  getPublisher: () => null,
  getSubscriber: () => null,
}));

beforeEach(() => {
  state.session = null;
});
it('passes through a valid session and drops one issued before invalidation', async () => {
  const userId = crypto.randomUUID();
  state.session = {
    user: { id: userId },
    session: { createdAt: new Date(Date.now() - 60_000) },
  };
  expect(await getActiveSession(new Headers())).toBe(state.session);
  await invalidateUserSessions(userId);
  expect(await getActiveSession(new Headers())).toBeNull();
});
it('keeps a session created after the invalidation', async () => {
  const userId = crypto.randomUUID();
  await invalidateUserSessions(userId);
  state.session = {
    user: { id: userId },
    session: { createdAt: new Date(Date.now() + 1000) },
  };
  expect(await getActiveSession(new Headers())).toBe(state.session);
});
it('returns no session unchanged', async () => {
  expect(await getActiveSession(new Headers())).toBeNull();
});
