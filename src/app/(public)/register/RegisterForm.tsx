'use client';
import { useId, useState } from 'react';

import { useSearchParams } from 'next/navigation';

import { Link } from '@/components/Link';
import { SocialLoginButtons } from '@/components/public/SocialLoginButtons';
import { accountRoutes, publicAuthRoutes } from '@/config/routes';
import { useAuthSubmission } from '@/core/hooks/useAuthSubmission';
import type { SocialProvider } from '@/core/lib/auth/social-availability';
import { slots, withElements } from '@/core/lib/i18n/elements';
import { useRouter } from '@/i18n/navigation';
import { signUp } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';

export interface RegisterFormProps {
  /** Called after successful registration (dialog mode). If not provided, redirects. */
  onSuccess?: () => void;
  /** Called when user clicks "Sign in" (dialog mode). If not provided, renders a Link. */
  onSwitchToLogin?: () => void;
  /** Override callbackUrl for social login (dialog mode: pass current pathname so OAuth returns here) */
  socialCallbackUrl?: string;
  /** Configured on the running server; the page passes them. */
  socialProviders?: SocialProvider[];
}

export function RegisterForm({
  onSuccess,
  onSwitchToLogin,
  socialCallbackUrl,
  socialProviders,
}: RegisterFormProps = {}) {
  const formId = useId();
  const __ = useBlankTranslations();
  const router = useRouter();
  const searchParams = useSearchParams();
  const plan = searchParams.get('plan');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const submission = useAuthSubmission();
  const { loading, begin, finish } = submission;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!begin()) return;
    setError('');

    try {
      const result = await signUp.email({ name, email, password });
      if (result.error) {
        setError(
          result.error.status === 429
            ? __('Too many requests. Wait a minute before trying again.')
            : result.error.status === 400 &&
                result.error.message ===
                  'Disposable email addresses are not allowed.'
              ? __('Disposable email addresses are not allowed.')
              : result.error.status >= 500
                ? __('Something went wrong. Please try again.')
                : __(
                    'Unable to register using these details. If you already have an account, sign in.'
                  )
        );
      } else if (onSuccess) {
        onSuccess();
      } else {
        router.push(
          plan
            ? { pathname: accountRoutes.home, query: { plan } }
            : accountRoutes.home
        );
      }
    } catch {
      setError(__('Something went wrong. Please try again.'));
    } finally {
      finish();
    }
  };

  return (
    <div>
      <form aria-busy={loading} onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div
            role="alert"
            className="rounded-lg bg-danger-500/10 px-4 py-2 text-sm text-danger-500"
          >
            {error}
          </div>
        )}

        <div>
          <label
            htmlFor={formId + '-name'}
            className="mb-1 block text-sm font-medium"
          >
            {__('Name')}
          </label>
          <input
            disabled={loading}
            id={formId + '-name'}
            type="text"
            autoComplete="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm focus:ring-2 focus:ring-brand-500/25 focus:outline-none"
            placeholder={__('Your name')}
            required
          />
        </div>

        <div>
          <label
            htmlFor={formId + '-email'}
            className="mb-1 block text-sm font-medium"
          >
            {__('Email')}
          </label>
          <input
            disabled={loading}
            id={formId + '-email'}
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm focus:ring-2 focus:ring-brand-500/25 focus:outline-none"
            placeholder={__('you@example.com')}
            required
          />
        </div>

        <div>
          <label
            htmlFor={formId + '-password'}
            className="mb-1 block text-sm font-medium"
          >
            {__('Password')}
          </label>
          <input
            disabled={loading}
            id={formId + '-password'}
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm focus:ring-2 focus:ring-brand-500/25 focus:outline-none"
            placeholder={__('At least 6 characters')}
            minLength={6}
            required
          />
        </div>

        <div className="flex items-start gap-2">
          <input
            disabled={loading}
            id={formId + '-terms'}
            type="checkbox"
            required
            className="mt-1"
          />
          <label
            htmlFor={formId + '-terms'}
            className="text-xs text-(--text-secondary)"
          >
            {withElements(
              __(
                'I agree to the {terms} and {privacy}',
                slots('terms', 'privacy')
              ),
              {
                terms: (
                  <Link
                    href="/terms-of-service"
                    className="text-brand-500 hover:underline"
                  >
                    {__('Terms of Service')}
                  </Link>
                ),
                privacy: (
                  <Link
                    href="/privacy-policy"
                    className="text-brand-500 hover:underline"
                  >
                    {__('Privacy Policy')}
                  </Link>
                ),
              }
            )}
          </label>
        </div>

        <button
          type="submit"
          disabled={loading}
          className="w-full rounded-lg bg-brand-500 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-brand-600 disabled:opacity-50"
        >
          {loading ? __('Creating account...') : __('Create Account')}
        </button>
      </form>

      <SocialLoginButtons
        submission={submission}
        callbackUrl={socialCallbackUrl ?? accountRoutes.home}
        providers={socialProviders}
      />

      <p className="mt-6 text-center text-sm text-(--text-secondary)">
        {__('Already have an account?')}{' '}
        {onSwitchToLogin ? (
          <button
            type="button"
            onClick={onSwitchToLogin}
            className="text-brand-500 hover:underline"
          >
            {__('Sign in')}
          </button>
        ) : (
          <Link
            href={publicAuthRoutes.login}
            className="text-brand-500 hover:underline"
          >
            {__('Sign in')}
          </Link>
        )}
      </p>
    </div>
  );
}
