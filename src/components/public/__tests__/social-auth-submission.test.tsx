import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { LoginForm } from '@/app/(public)/login/LoginForm';
import { RegisterForm } from '@/app/(public)/register/RegisterForm';
import { SocialLoginButtons } from '@/components/public/SocialLoginButtons';
import type { GuestProvider } from '@/core/lib/auth/guest-social';

const api = vi.hoisted(() => ({
  social: vi.fn(),
  email: vi.fn(),
}));
const providers: GuestProvider[] = ['google', 'discord'];
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({}),
}));
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('@/lib/auth-client', () => ({
  signIn: { email: api.email, social: api.social },
  signUp: { email: api.email },
}));
vi.mock('@/lib/translations', () => ({
  useBlankTranslations: () => (text: string) => text,
}));
vi.mock('@/core/lib/i18n/IntlClientProvider', () => ({
  usePublicLocale: () => 'en',
}));
vi.mock('@/components/Link', () => ({ Link: 'a' }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it.each([LoginForm, RegisterForm])(
  'allows only one submission across providers and email and permits a retry after failure',
  async (Form) => {
    const pending = Promise.withResolvers<{ error: { message: string } }>();
    api.social.mockReturnValueOnce(pending.promise);
    const { container } = render(<Form socialProviders={providers} />);
    const form = container.querySelector('form');
    if (!form) throw Error('Missing email form');
    const google = screen.getByRole('button', { name: 'Continue with Google' });
    const discord = screen.getByRole('button', {
      name: 'Continue with Discord',
    });
    act(() => {
      fireEvent.click(google);
      fireEvent.click(discord);
      fireEvent.submit(form);
    });
    expect(api.social).toHaveBeenCalledTimes(1);
    expect(api.email).not.toHaveBeenCalled();
    expect(google).toBeDisabled();
    expect(discord).toBeDisabled();
    expect(form.querySelector('input')).toBeDisabled();
    await act(async () =>
      pending.resolve({ error: { message: 'private error' } })
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Something went wrong. Please try again.'
    );
    expect(container.textContent).not.toContain('private error');
    const email = Promise.withResolvers<{ error: { status: number } }>();
    api.email.mockReturnValueOnce(email.promise);
    act(() => {
      fireEvent.submit(form);
      fireEvent.click(google);
    });
    expect(api.email).toHaveBeenCalledTimes(1);
    expect(api.social).toHaveBeenCalledTimes(1);
    await act(async () => email.resolve({ error: { status: 429 } }));
    expect(google).toBeEnabled();
  }
);
it('shows no divider without enabled providers', () => {
  render(<LoginForm />);
  expect(screen.queryByText('or continue with email')).toBeNull();
});
it('releases the controls after a rejected request without exposing diagnostics', async () => {
  api.social.mockRejectedValueOnce(new Error('private issuer'));
  render(<SocialLoginButtons callbackUrl="/login" providers={providers} />);
  const button = screen.getByRole('button', { name: 'Continue with Discord' });
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).not.toHaveTextContent(
    'private issuer'
  );
  expect(button).toBeEnabled();
});
