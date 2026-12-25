import { cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import { SupportChatWidgetWrapper } from '@/components/public/SupportChatWidgetWrapper';

const state = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('@/lib/auth-client', () => ({ useSession: state.read }));
vi.mock('@/lib/env-client', () => ({
  clientEnv: { NEXT_PUBLIC_SUPPORT_CHAT_ENABLED: true },
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
vi.mock('@/core-support/components/SupportChatWidget', () => ({
  SupportChatWidget: () => <input aria-label="support draft" />,
}));
vi.mock('@/core-support/config', () => ({ supportChatConfig: {} }));
vi.mock('@/config/routes', () => ({
  accountRoutes: { supportDetail: '/support' },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('does not hydrate a browser session into missing server markup and clears the draft across identities', () => {
  state.read.mockReturnValue({
    data: {
      user: { id: 'customer' },
      session: { id: 'first', userId: 'customer' },
    },
  });
  expect(renderToString(<SupportChatWidgetWrapper />)).toBe('');
  expect(state.read).not.toHaveBeenCalled();
  const view = render(<SupportChatWidgetWrapper />);
  const input = screen.getByRole<HTMLInputElement>('textbox');
  input.value = 'Private';
  state.read.mockReturnValue({ data: null });
  view.rerender(<SupportChatWidgetWrapper />);
  expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('');
  state.read.mockReturnValue({ error: true });
  view.rerender(<SupportChatWidgetWrapper />);
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('clears private text on re-login and hides an invalid viewer', () => {
  const current = {
    user: { id: 'customer' },
    session: { id: 'first', userId: 'customer' },
  };
  state.read.mockReturnValue({ data: current });
  const view = render(<SupportChatWidgetWrapper />);
  screen.getByRole<HTMLInputElement>('textbox').value = 'Private';
  state.read.mockReturnValue({
    data: { ...current, session: { ...current.session, id: 'second' } },
  });
  view.rerender(<SupportChatWidgetWrapper />);
  expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('');
  for (const data of [
    { ...current, user: { ...current.user, banned: true } },
    { ...current, session: { ...current.session, userId: 'other' } },
    { ...current, session: { ...current.session, impersonatedBy: 'staff' } },
    { user: current.user },
  ]) {
    state.read.mockReturnValue({ data });
    view.rerender(<SupportChatWidgetWrapper />);
    expect(screen.queryByRole('textbox')).toBeNull();
  }
});
