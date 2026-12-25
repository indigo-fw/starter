'use client';
import { useState } from 'react';

import { requestPasswordReset } from './actions';

import { Link } from '@/components/Link';
import { publicAuthRoutes } from '@/config/routes';
import { useAuthSubmission } from '@/core/hooks/useAuthSubmission';
import { useBlankTranslations } from '@/lib/translations';

import '@/components/public/auth.css';

export function ForgotPasswordForm() {
  const __ = useBlankTranslations();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const { loading, begin, finish } = useAuthSubmission();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!begin()) return;
    setError('');

    try {
      const result = await requestPasswordReset(email);
      if (result.success) {
        setSent(true);
      } else {
        setError(__('Too many requests. Wait a minute before trying again.'));
      }
    } catch {
      setError(__('Something went wrong. Please try again.'));
    } finally {
      finish();
    }
  };

  if (sent) {
    return (
      <div className="text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-brand-500/10">
          <svg
            className="h-6 w-6 text-brand-500"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
            />
          </svg>
        </div>
        <p className="text-sm text-(--text-secondary)">
          {__(
            "If an account exists with that email, you'll receive a reset link shortly."
          )}
        </p>
        <Link
          href={publicAuthRoutes.login}
          className="auth-link mt-4 inline-block"
        >
          {__('Back to sign in')}
        </Link>
      </div>
    );
  }

  return (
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
        <label htmlFor="email" className="mb-1 block text-sm font-medium">
          {__('Email')}
        </label>
        <input
          disabled={loading}
          id="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="auth-input"
          placeholder={__('you@example.com')}
          required
        />
      </div>

      <button type="submit" disabled={loading} className="auth-submit">
        {loading ? __('Sending...') : __('Send Reset Link')}
      </button>

      <p className="text-center text-sm text-(--text-secondary)">
        <Link href={publicAuthRoutes.login} className="auth-link">
          {__('Back to sign in')}
        </Link>
      </p>
    </form>
  );
}
