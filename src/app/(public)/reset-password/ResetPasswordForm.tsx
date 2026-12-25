'use client';
import { useState } from 'react';

import { useSearchParams } from 'next/navigation';

import { Link } from '@/components/Link';
import { PasswordInput } from '@/components/public/PasswordInput';
import { publicAuthRoutes } from '@/config/routes';
import { useAuthSubmission } from '@/core/hooks/useAuthSubmission';
import { authClient } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';

export function ResetPasswordForm() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token');
  return <ResetFields key={token} token={token} />;
}

function ResetFields({ token }: { token: string | null }) {
  const __ = useBlankTranslations();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const { loading, begin, finish } = useAuthSubmission();

  if (!token) {
    return (
      <div className="text-center">
        <p className="text-sm text-danger-500">
          {__('Invalid or missing reset token.')}
        </p>
        <Link
          href={publicAuthRoutes.forgotPassword}
          className="auth-link mt-4 inline-block"
        >
          {__('Request a new link')}
        </Link>
      </div>
    );
  }

  if (success) {
    return (
      <div className="text-center">
        <p role="status" className="text-sm text-(--text-secondary)">
          {__('Your password has been reset successfully!')}
        </p>
        <Link
          href={publicAuthRoutes.login}
          className="auth-link mt-4 inline-block"
        >
          {__('Sign in with your new password')}
        </Link>
      </div>
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (password !== confirm) {
      setError(__('Passwords do not match'));
      return;
    }

    if (!begin()) return;
    try {
      const result = await authClient.resetPassword({
        newPassword: password,
        token,
      });
      if (result.error) {
        setError(
          result.error.status === 429
            ? __('Too many requests. Wait a minute before trying again.')
            : __('Failed to reset password')
        );
      } else {
        setSuccess(true);
      }
    } catch {
      setError(__('Something went wrong. Please try again.'));
    } finally {
      finish();
    }
  };

  return (
    <form aria-busy={loading} onSubmit={handleSubmit} className="space-y-4">
      {error && (
        <div
          role="alert"
          className="rounded-lg bg-danger-500/10 px-4 py-2 text-sm text-danger-500"
        >
          {error}{' '}
          <Link className="underline" href={publicAuthRoutes.forgotPassword}>
            {__('Request a new link')}
          </Link>
        </div>
      )}

      <div>
        <label htmlFor="password" className="mb-1 block text-sm font-medium">
          {__('New Password')}
        </label>
        <PasswordInput
          disabled={loading}
          id="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={__('At least 6 characters')}
          minLength={6}
          required
        />
      </div>

      <div>
        <label htmlFor="confirm" className="mb-1 block text-sm font-medium">
          {__('Confirm Password')}
        </label>
        <PasswordInput
          disabled={loading}
          id="confirm"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          placeholder={__('Repeat your password')}
          minLength={6}
          required
        />
      </div>

      <button type="submit" disabled={loading} className="auth-submit">
        {loading ? __('Resetting...') : __('Reset Password')}
      </button>
    </form>
  );
}
