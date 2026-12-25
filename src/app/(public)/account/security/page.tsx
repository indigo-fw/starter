'use client';

import { useLayoutEffect, useRef, useState } from 'react';

import { ConnectedApplications } from '@/core/components/ConnectedApplications';
import { useConfirm } from '@/core/hooks';
import { useHydrated } from '@/core/hooks/useHydrated';
import { browserViewIdentity } from '@/core/lib/auth/browser-view';
import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { formatRelativeTime } from '@/core/lib/infra/datetime';
import { useSession } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export default function AccountSecurityPage() {
  const __ = useBlankTranslations();
  const session = useSession();
  const hydrated = useHydrated();
  const browserId = session.data?.session?.id;
  const owner = session.data?.user?.id;
  if (!hydrated || session.isPending)
    return <p role="status">{__('Loading...')}</p>;
  if (
    session.error ||
    !browserId ||
    !owner ||
    !session.data ||
    session.data.session.userId !== owner ||
    session.data.user.banned ||
    session.data.session.impersonatedBy != null
  )
    return (
      <div role="alert">
        <p>{__('Could not load active sessions.')}</p>
        <button
          type="button"
          className="min-h-11 underline"
          onClick={() => void session.refetch()}
        >
          {__('Retry')}
        </button>
      </div>
    );
  return (
    <BrowserSecurity
      key={browserViewIdentity(session.data)}
      browserId={browserId}
    />
  );
}
function BrowserSecurity({ browserId }: { browserId: string }) {
  const __ = useBlankTranslations();
  const active = useRef(false);
  const confirming = useRef(false);
  const locale = usePublicLocale();
  const ask = useConfirm();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  useLayoutEffect(() => {
    active.current = true;
    function leave() {
      active.current = false;
      setCurrentPassword('');
      setNewPassword('');
      setConfirm('');
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', restore);
    return () => {
      active.current = false;
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', restore);
    };
  }, []);
  // Keep the submitted credentials out of the global mutation cache.
  const client = trpc.useUtils().client;
  const submitting = useRef(false);
  const [changing, setChanging] = useState(false);

  const {
    data: sessions,
    refetch,
    isError,
    isPending,
    isFetchedAfterMount,
    isPlaceholderData,
  } = trpc.auth.activeSessions.useQuery(
    { browserId },
    {
      gcTime: typeof window === 'undefined' ? Infinity : 0,
      refetchOnMount: 'always',
      retry: false,
      staleTime: 0,
      refetchOnWindowFocus: true,
    }
  );
  const [sessionError, setSessionError] = useState(false);
  const onSuccess = async () => {
    if (!active.current) return;
    setSessionError(false);
    await refetch();
  };
  const onError = () => {
    if (active.current) setSessionError(true);
  };
  const revokeSession = trpc.auth.revokeSession.useMutation({
    networkMode: 'always',
    retry: false,
    onSuccess,
    onError,
  });
  const revokeAll = trpc.auth.revokeAllSessions.useMutation({
    networkMode: 'always',
    retry: false,
    onSuccess,
    onError,
  });
  const busy = revokeSession.isPending || revokeAll.isPending;
  const checking =
    isPending || (!isError && (!isFetchedAfterMount || isPlaceholderData));
  const live =
    !checking && sessions?.some((s) => s.isCurrent && s.id === browserId);
  // A list that disappears and comes back cannot revive an earlier confirmation.
  const snapshot =
    live && !isError && !busy
      ? JSON.stringify(
          sessions
            ?.filter((s) => !s.isCurrent)
            .map((s) => s.id)
            .sort()
        )
      : null;
  const reviewed = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    reviewed.current = snapshot ? Symbol() : null;
    return () => {
      reviewed.current = null;
    };
  }, [snapshot]);
  async function revoke(id?: string) {
    const ticket = reviewed.current;
    if (
      !active.current ||
      !ticket ||
      confirming.current ||
      busy ||
      isError ||
      !live ||
      (id && !sessions?.some((s) => s.id === id && !s.isCurrent))
    )
      return;
    confirming.current = true;
    try {
      if (
        !(await ask({
          title: id ? __('End this session?') : __('End all other sessions?'),
          message: __('You will stay signed in on this browser.'),
          confirmLabel: __('Revoke'),
          cancelLabel: __('Cancel'),
          variant: 'danger',
        }))
      )
        return;
      if (!active.current || ticket !== reviewed.current) return;
      setSessionError(false);
      if (id) revokeSession.mutate({ sessionId: id, browserId });
      else revokeAll.mutate({ browserId });
    } finally {
      confirming.current = false;
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    if (!active.current || submitting.current) return;
    setSuccess('');
    setError('');
    if (newPassword !== confirm) {
      setError(__('Passwords do not match'));
      return;
    }
    submitting.current = true;
    setChanging(true);
    try {
      await client.auth.changePassword.mutate({
        browserId,
        currentPassword,
        newPassword,
      });
      if (active.current) setSuccess(__('Password changed successfully'));
    } catch (reason) {
      if (!active.current) return;
      const data =
        reason && typeof reason === 'object' && 'data' in reason
          ? reason.data
          : null;
      const code =
        data && typeof data === 'object' && 'code' in data ? data.code : null;
      setError(
        code === 'UNAUTHORIZED' || code === 'FORBIDDEN'
          ? __('Sign in again')
          : code === 'BAD_REQUEST'
            ? __('Invalid email or password')
            : __('Something went wrong. Please try again.')
      );
    } finally {
      submitting.current = false;
      if (active.current) {
        setCurrentPassword('');
        setNewPassword('');
        setConfirm('');
        setChanging(false);
      }
    }
  }

  return (
    <div data-private="" data-hj-suppress="" data-clarity-mask="true">
      <h1 className="mb-6 text-2xl font-bold">{__('Security')}</h1>
      <div className="mb-6 rounded-lg border border-(--border-primary) p-6">
        <h2 className="mb-4 font-semibold">{__('Change Password')}</h2>
        <form
          onInput={() => {
            setSuccess('');
            setError('');
          }}
          onSubmit={handleChangePassword}
          className="max-w-md space-y-4"
        >
          {success && (
            <div role="status" className="text-sm text-success-500">
              {success}
            </div>
          )}
          {error && (
            <div role="alert" className="text-sm text-danger-500">
              {error}
            </div>
          )}

          <div>
            <label
              htmlFor="currentPassword"
              className="mb-1 block text-sm font-medium"
            >
              {__('Current Password')}
            </label>
            <input
              type="password"
              disabled={changing}
              id="currentPassword"
              autoComplete="current-password"
              maxLength={200}
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
              required
            />
          </div>
          <div>
            <label
              htmlFor="newPassword"
              className="mb-1 block text-sm font-medium"
            >
              {__('New Password')}
            </label>
            <input
              type="password"
              disabled={changing}
              id="newPassword"
              autoComplete="new-password"
              maxLength={128}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
              minLength={6}
              required
            />
          </div>
          <div>
            <label htmlFor="confirm" className="mb-1 block text-sm font-medium">
              {__('Confirm New Password')}
            </label>
            <input
              type="password"
              disabled={changing}
              id="confirm"
              autoComplete="new-password"
              maxLength={128}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
              minLength={6}
              required
            />
          </div>

          <button
            type="submit"
            disabled={changing}
            className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600 disabled:opacity-50"
          >
            {changing ? __('Changing...') : __('Change Password')}
          </button>
        </form>
      </div>

      <div className="rounded-lg border border-(--border-primary) p-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">{__('Active Sessions')}</h2>
          <button
            type="button"
            disabled={
              busy || isError || !live || !sessions?.some((s) => !s.isCurrent)
            }
            onClick={() => void revoke()}
            className="min-h-11 text-sm text-danger-500 hover:underline disabled:opacity-50"
          >
            {__('Revoke all other sessions')}
          </button>
        </div>
        <div className="space-y-3">
          {sessionError && (
            <p role="alert">
              {__('Could not end the session. Please try again.')}
            </p>
          )}
          {checking ? (
            <p role="status">{__('Loading...')}</p>
          ) : isError || !live ? (
            <div role="alert">
              <p>{__('Could not load active sessions.')}</p>
              <button
                type="button"
                className="min-h-11 underline"
                onClick={() => void refetch()}
              >
                {__('Retry')}
              </button>
            </div>
          ) : (
            sessions?.map((s) => (
              <div
                key={s.id}
                className="flex flex-wrap items-center justify-between gap-2 border-b border-(--border-primary) py-2 last:border-0"
              >
                <div className="min-w-0 flex-1 wrap-anywhere">
                  <p className="text-sm">
                    {s.userAgent?.slice(0, 50) ?? __('Unknown device')}
                  </p>
                  <p className="text-xs text-(--text-tertiary)">
                    {s.ipAddress ?? __('Unknown IP')} ·{' '}
                    {formatRelativeTime(s.createdAt, locale)}
                  </p>
                </div>
                {s.isCurrent ? (
                  <span className="text-sm font-medium">
                    {__('This browser')}
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void revoke(s.id)}
                    className="min-h-11 text-sm text-danger-500 hover:underline disabled:opacity-50"
                  >
                    {__('Revoke')}
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </div>
      <ConnectedApplications browserId={browserId} />
    </div>
  );
}
