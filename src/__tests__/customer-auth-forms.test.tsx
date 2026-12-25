import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ForgotPasswordForm } from '@/app/(public)/forgot-password/ForgotPasswordForm';
import { LoginForm } from '@/app/(public)/login/LoginForm';
import { RegisterForm } from '@/app/(public)/register/RegisterForm';
import { ResetPasswordForm } from '@/app/(public)/reset-password/ResetPasswordForm';
import DashboardForgot from '@/app/dashboard/(auth)/forgot-password/page';
import { LoginPageClient } from '@/app/dashboard/(auth)/login/LoginPageClient';
import DashboardReset from '@/app/dashboard/(auth)/reset-password/page';

const api = vi.hoisted(() => ({
  login: vi.fn(),
  register: vi.fn(),
  reset: vi.fn(),
  request: vi.fn(),
  token: 'first',
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () =>
    new URLSearchParams('callbackUrl=%2Fde%2Fchat&token=' + api.token),
}));
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('@/components/Link', () => ({ Link: 'a' }));
vi.mock('@/components/public/SocialLoginButtons', () => ({
  SocialLoginButtons: () => null,
}));
vi.mock('@/lib/auth-client', () => ({
  signIn: { email: api.login },
  signUp: { email: api.register },
  authClient: { resetPassword: api.reset, requestPasswordReset: api.request },
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
vi.mock('@/core/lib/i18n/IntlClientProvider', () => ({
  usePublicLocale: () => 'de',
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  api.token = 'first';
});
it('keeps page and dialog labels attached to the right fields even while both forms are mounted', () => {
  const { container } = render(
    <>
      <LoginForm />
      <LoginForm onSuccess={() => {}} />
      <RegisterForm />
      <RegisterForm onSuccess={() => {}} />
    </>
  );
  // A new account always agrees to the terms. A product may show them at sign-in too.
  const links = (href: string) =>
    container.querySelectorAll(`a[href="${href}"]`).length;
  expect(links('/terms-of-service')).toBeGreaterThanOrEqual(2);
  expect(links('/privacy-policy')).toBe(links('/terms-of-service'));
  const inputs = Array.from(container.querySelectorAll('input'));
  expect(inputs).toHaveLength(12);
  expect(new Set(inputs.map((input) => input.id)).size).toBe(inputs.length);
  for (const input of inputs) {
    expect(input.labels?.length).toBe(1);
    expect(input.labels?.[0]?.closest('form')).toBe(input.form);
  }
  expect(
    container.querySelectorAll('input[autocomplete="current-password"]')
  ).toHaveLength(2);
  // Some products ask for the new password twice.
  expect([2, 4]).toContain(
    container.querySelectorAll('input[autocomplete="new-password"]').length
  );
});

const limited = 'Too many requests. Wait a minute before trying again.';
function getForm(container: HTMLElement) {
  const form = container.querySelector('form');
  if (!form) throw Error('Missing form');
  return form;
}
it.each([
  ['sign in', LoginForm, api.login],
  ['dashboard sign in', LoginPageClient, api.login],
  ['register', RegisterForm, api.register],
  ['reset', ResetPasswordForm, api.reset],
  ['dashboard reset', DashboardReset, api.reset],
  ['forgot', ForgotPasswordForm, api.request],
  ['dashboard forgot', DashboardForgot, api.request],
] as const)(
  'handles a single %s submission and lets the user retry a rate limit',
  async (_, Form, send) => {
    const deferred = Promise.withResolvers<{
      error: { message: string; status: number };
    }>();
    send.mockReturnValueOnce(deferred.promise);
    const { container } = render(<Form />);
    const form = getForm(container);
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(form).toHaveAttribute('aria-busy', 'true');
    for (const field of form.querySelectorAll('input'))
      expect(field).toBeDisabled();
    await act(async () =>
      deferred.resolve({
        error: { message: 'private auth details', status: 429 },
      })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(limited);
    expect(container.textContent).not.toContain('private auth details');
    expect(form).toHaveAttribute('aria-busy', 'false');
    send.mockRejectedValueOnce(new Error('private network details'));
    fireEvent.submit(form);
    await act(async () => {});
    expect(send).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).not.toHaveTextContent(limited);
    expect(container.textContent).not.toContain('private network details');
    expect(form).toHaveAttribute('aria-busy', 'false');
  }
);
it.each([LoginForm, LoginPageClient])(
  'shares the sign in lock with quick login and hides provider details',
  async (Form) => {
    api.login.mockResolvedValueOnce({
      error: { status: 401, message: 'private account details' },
    });
    const { container } = render(
      <Form devEmail="dev@example.invalid" devPassword="synthetic" />
    );
    const quick = container.querySelector('button[type="button"]');
    if (!quick) throw Error('Missing demo control');
    act(() => {
      fireEvent.click(quick);
      fireEvent.submit(getForm(container));
    });
    expect(api.login).toHaveBeenCalledTimes(1);
    expect(api.login).toHaveBeenCalledWith({
      email: 'dev@example.invalid',
      password: 'synthetic',
    });
    expect(await screen.findByRole('alert')).not.toHaveTextContent(
      'private account details'
    );
  }
);
it.each([ResetPasswordForm, DashboardReset])(
  'isolates reset links while an earlier response is pending',
  async (Form) => {
    const deferred = Promise.withResolvers<{ error: null }>();
    api.reset.mockReturnValueOnce(deferred.promise);
    const view = render(<Form />);
    const first = getForm(view.container);
    for (const input of first.querySelectorAll('input'))
      fireEvent.change(input, { target: { value: 'not-real' } });
    fireEvent.submit(first);
    expect(api.reset).toHaveBeenCalledWith({
      newPassword: 'not-real',
      token: 'first',
    });
    api.token = 'second';
    view.rerender(<Form />);
    await act(async () => deferred.resolve({ error: null }));
    const next = getForm(view.container);
    expect(next).not.toBe(first);
    for (const input of next.querySelectorAll('input')) {
      expect(input).toHaveValue('');
      expect(input).toBeEnabled();
      expect(input).toHaveAttribute('autocomplete', 'new-password');
    }
    api.reset.mockResolvedValueOnce({
      error: { status: 400, message: 'private reset details' },
    });
    fireEvent.submit(next);
    expect(await screen.findByRole('alert')).not.toHaveTextContent(
      'private reset details'
    );
    expect(api.reset).toHaveBeenLastCalledWith({
      newPassword: '',
      token: 'second',
    });
  }
);
it('keeps actionable registration guidance without echoing account details', async () => {
  const { container } = render(<RegisterForm />);
  const form = getForm(container);
  api.register.mockResolvedValueOnce({
    error: {
      status: 400,
      message: 'Disposable email addresses are not allowed.',
    },
  });
  fireEvent.submit(form);
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Disposable email addresses are not allowed.'
  );
  api.register.mockResolvedValueOnce({
    error: { status: 422, message: 'private email conflict' },
  });
  await act(async () => {
    fireEvent.submit(form);
  });
  expect(screen.getByRole('alert')).toHaveTextContent(
    'If you already have an account, sign in.'
  );
  expect(container.textContent).not.toContain('private email conflict');
});
