import { EmailVerificationBanner } from '../EmailVerificationBanner';
import { VerificationResend } from '../VerificationResend';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { VerifyEmailContent } from '@/app/(public)/verify-email/VerifyEmailContent';

const state = vi.hoisted(() => ({
  send: vi.fn(),
  id: 'first',
  verified: false,
  failed: false,
  grace: 86400000,
}));
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: {
      user: {
        id: state.id,
        email: state.id + '@example.test',
        emailVerified: state.verified,
      },
    },
    isPending: false,
    error: state.failed ? { status: 401 } : null,
  }),
  authClient: { sendVerificationEmail: state.send },
  signOut: vi.fn(),
}));
vi.mock('@/lib/translations', async () => {
  const { blankTranslator } = await import('@/core/lib/i18n/data-translations');
  return { useBlankTranslations: () => blankTranslator };
});
vi.mock('@/lib/email-verification', () => ({
  get EMAIL_GRACE_PERIOD_MS() {
    return state.grace;
  },
}));
const now = '2026-01-03T00:00:00.000Z';
const resend = () =>
  screen.getByRole('button', { name: /Resend (verification )?email/ });
beforeEach(() => {
  state.send.mockReset();
  Object.assign(state, {
    id: 'first',
    verified: false,
    failed: false,
    grace: 86400000,
  });
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

it.each(['banner', 'page'])(
  'resend on the %s verifies acceptance and allows retry after a failed request',
  async (mode) => {
    render(
      mode === 'banner' ? (
        <EmailVerificationBanner />
      ) : (
        <VerifyEmailContent email="first@example.test" createdAt={now} />
      )
    );
    for (const result of [
      { error: { status: 400, message: 'private' }, data: null },
      { error: null, data: { status: false } },
      { error: null, data: null },
      new Error('private'),
    ]) {
      if (result instanceof Error) state.send.mockRejectedValueOnce(result);
      else state.send.mockResolvedValueOnce(result);
      await act(async () => {
        fireEvent.click(resend());
      });
      expect(screen.getByRole('alert').textContent).toContain('try again');
      expect(document.body.textContent).not.toContain('private');
      expect(screen.queryByRole('status')).toBeNull();
      expect(resend().hasAttribute('disabled')).toBe(false);
    }
    state.send.mockResolvedValueOnce({ data: { status: true }, error: null });
    await act(async () => {
      fireEvent.click(resend());
    });
    expect(state.send).toHaveBeenLastCalledWith({
      email: 'first@example.test',
    });
    expect(screen.getByRole('status').textContent).toContain(
      'Verification email sent!'
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(resend().hasAttribute('disabled')).toBe(true);
    act(() => vi.advanceTimersByTime(60000));
    expect(resend().hasAttribute('disabled')).toBe(false);
    state.send.mockResolvedValueOnce({ error: { status: 429 } });
    await act(async () => {
      fireEvent.click(resend());
    });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(
      'Too many requests'
    );
    expect(resend().hasAttribute('disabled')).toBe(true);
    act(() => vi.advanceTimersByTime(60000));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(resend().hasAttribute('disabled')).toBe(false);
  }
);
it('prevents double requests and ignores completion for another account', async () => {
  let finish: (value: unknown) => void = () => {};
  const pending = {
    promise: new Promise<unknown>((resolve) => {
      finish = resolve;
    }),
    resolve: (v: unknown) => finish(v),
  };
  state.send.mockReturnValue(pending.promise);
  const view = render(<EmailVerificationBanner />);
  const button = resend();
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(state.send).toHaveBeenCalledTimes(1);
  expect(
    screen.getByRole('button', { name: 'Sending...' }).hasAttribute('disabled')
  ).toBe(true);
  state.id = 'other';
  view.rerender(<EmailVerificationBanner />);
  await act(async () => {
    pending.resolve({ data: { status: true } });
    await pending.promise;
  });
  expect(screen.queryByRole('status')).toBeNull();
  expect(resend().hasAttribute('disabled')).toBe(false);
});
it('scopes banner dismissal and does not display stale or verified accounts', () => {
  const view = render(<EmailVerificationBanner />);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByRole('button')).toBeNull();
  state.id = 'other';
  view.rerender(<EmailVerificationBanner />);
  expect(resend()).toBeTruthy();
  state.failed = true;
  view.rerender(<EmailVerificationBanner />);
  expect(screen.queryByRole('button')).toBeNull();
  state.failed = false;
  state.verified = true;
  view.rerender(<EmailVerificationBanner />);
  expect(screen.queryByRole('button')).toBeNull();
  state.verified = false;
  state.id = 'first';
  view.rerender(<EmailVerificationBanner />);
  expect(screen.queryByRole('button')).toBeNull();
  act(() => vi.advanceTimersByTime(86400001));
  view.unmount();
  render(<EmailVerificationBanner />);
  expect(resend()).toBeTruthy();
});
it('does not claim expiry during hydration and reports the final minute accurately', () => {
  const page = (
    <VerifyEmailContent
      email="first@example.test"
      createdAt="2026-01-02T00:00:05.000Z"
    />
  );
  expect(renderToStaticMarkup(page)).not.toContain('has expired');
  render(page);
  expect(document.body.textContent).toContain('0 h 1 min');
  act(() => vi.advanceTimersByTime(5000));
  expect(document.body.textContent).toContain('has expired');
});
it.each([
  ['first+private@GMAIL.COM', 'Gmail', 'https://mail.google.com/mail/'],
  ['first@hotmail.co.uk', 'Outlook', 'https://outlook.live.com/mail/'],
  ['first@pm.me', 'Proton Mail', 'https://mail.proton.me/'],
  ['first@azet.sk', 'Azet', 'https://email.azet.sk/'],
  ['first@email.cz', 'Seznam', 'https://email.seznam.cz/'],
])('uses a fixed private webmail destination for %s', (email, name, url) => {
  render(<VerifyEmailContent email={email} createdAt={now} />);
  const link = screen.getByRole('link', { name: 'Open ' + name });
  expect(link.getAttribute('href')).toBe(url);
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  expect(link.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(state.send).not.toHaveBeenCalled();
});

it('drops a previous inbox on address change and never guesses a destination', () => {
  const view = render(<VerificationResend email="first@icloud.com" compact />);
  expect(screen.getByRole('link', { name: 'Open iCloud' })).toBeTruthy();
  for (const email of [
    'second@example.test',
    'me@gmail.com.example',
    'a@b@gmail.com',
    'a@gmail.com/path',
    'person@mailinator.com',
    '@gmail.com',
    '',
  ]) {
    view.rerender(<VerificationResend email={email} compact />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(resend()).toBeTruthy();
  }
  expect(state.send).not.toHaveBeenCalled();
});

it('omits the clock when enforcement is disabled', () => {
  state.grace = Infinity;
  render(<VerifyEmailContent email="first@example.test" createdAt={now} />);
  expect(document.body.textContent).not.toContain('grace period');
  expect(document.body.textContent).not.toContain('NaN');
});
