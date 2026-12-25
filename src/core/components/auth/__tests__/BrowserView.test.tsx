import { BrowserView } from '../BrowserView';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { webcrypto } from 'node:crypto';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  browserViewDigest,
  browserViewIdentity,
} from '@/core/lib/auth/browser-view';

const session = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth-client', () => ({ useSession: session }));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
const member = {
  session: { id: 'private-login', userId: 'member' },
  user: { id: 'member', emailVerified: true },
};
beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  session.mockReturnValue({ data: member });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const original = () => browserViewDigest(browserViewIdentity(member));
const form = (expected: string | null) => (
  <BrowserView expected={expected}>
    <input aria-label="Private draft" />
  </BrowserView>
);
it('keeps content out of the server HTML and preserves an unchanged local draft', async () => {
  const expected = await original();
  expect(expected).toMatch(/^[a-f0-9]{64}$/);
  expect(renderToString(form(expected))).toContain('Loading...');
  const page = render(form(expected));
  const field = await screen.findByLabelText('Private draft');
  fireEvent.change(field, { target: { value: 'not for another viewer' } });
  page.rerender(form(expected));
  expect(screen.getByLabelText('Private draft')).toBe(field);
});
it.each([
  { data: null },
  { data: member, error: Error('unavailable') },
  { data: { ...member, session: { ...member.session, id: 'new' } } },
  { data: { ...member, session: { ...member.session, userId: 'different' } } },
  {
    data: {
      ...member,
      session: { ...member.session, activeOrganizationId: 'other' },
    },
  },
  {
    data: {
      ...member,
      session: { ...member.session, impersonatedBy: 'staff' },
    },
  },
  { data: { ...member, user: { ...member.user, isAnonymous: true } } },
  { data: { ...member, user: { ...member.user, banned: true } } },
  { data: { ...member, user: { ...member.user, role: 'staff' } } },
  { data: { ...member, user: { ...member.user, emailVerified: false } } },
])(
  'removes private state immediately on a session change %#',
  async (state) => {
    const expected = await original();
    const page = render(form(expected));
    await screen.findByLabelText('Private draft');
    session.mockReturnValue(state);
    page.rerender(form(expected));
    expect(screen.queryByLabelText('Private draft')).toBeNull();
    await screen.findByRole('button', { name: 'Reload' });
  }
);
it('distinguishes anonymous access from unconfirmed or changed sessions', async () => {
  session.mockReturnValue({ data: null, isPending: true });
  const page = render(form(null));
  expect(screen.queryByLabelText('Private draft')).toBeNull();
  session.mockReturnValue({ data: null });
  page.rerender(form(null));
  expect(screen.getByLabelText('Private draft')).toBeTruthy();
  session.mockReturnValue({ data: member });
  page.rerender(form(null));
  expect(screen.queryByLabelText('Private draft')).toBeNull();
});
it('keeps the previous draft hidden on digest failure', async () => {
  const expected = await original();
  vi.stubGlobal('crypto', {});
  render(form(expected));
  await screen.findByRole('button', { name: 'Reload' });
  expect(screen.queryByLabelText('Private draft')).toBeNull();
});
