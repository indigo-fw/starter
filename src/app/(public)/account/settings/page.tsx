'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { ChangeEmail } from './ChangeEmail';

import { apiRoutes } from '@/config/routes';
import { AccountSettingsPanels } from '@/core/components/AccountSettingsSections';
import { useConfirm } from '@/core/hooks';
import { useHydrated } from '@/core/hooks/useHydrated';
import { displayEmail } from '@/core/lib/auth/display-email';
import { useSession } from '@/lib/auth-client';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export default function AccountSettingsPage() {
  const hydrated = useHydrated();
  const { data: session, isPending, error } = useSession();
  const browserId =
    hydrated && !isPending && !error ? session?.session?.id : undefined;
  const user = browserId ? session?.user : undefined;
  return (
    <SettingsForm
      key={JSON.stringify([user?.id, browserId])}
      user={user}
      browserId={browserId}
    />
  );
}
function SettingsForm({
  user,
  browserId,
}: {
  user?: { id: string; name?: string | null; email: string };
  browserId?: string;
}) {
  const __ = useBlankTranslations();
  const [nameDraft, setNameDraft] = useState<string>();
  const email = displayEmail(user);
  const name = nameDraft ?? user?.name ?? '';
  const canEdit = Boolean(browserId && user?.id);
  const mounted = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const confirm = useConfirm();
  const active = useRef<'profile' | 'delete' | null>(null);
  const [confirming, setConfirming] = useState(false);

  const updateProfile = trpc.auth.updateProfile.useMutation({
    retry: false,
    networkMode: 'always',
    onSuccess: () => {
      if (!mounted.current) return;
      setSaved(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setSaved(false), 3000);
    },
    onError: () => {
      if (mounted.current)
        setError(
          __(
            'We could not confirm the profile update. Reload to check your saved name.'
          )
        );
    },
    onSettled: () => {
      active.current = null;
    },
  });

  const deleteAccount = trpc.auth.deleteAccount.useMutation({
    retry: false,
    networkMode: 'always',
    onSuccess: () => {
      // The server already revoked the erased user's sessions. Signing out here could end a newer login.
      if (mounted.current) window.location.replace('/');
    },
    onError: () => {
      if (mounted.current)
        setDeleteError(
          __(
            'We could not confirm account deletion. Check your account or contact support before trying again.'
          )
        );
    },
    onSettled: () => {
      active.current = null;
    },
  });

  const busy = confirming || updateProfile.isPending || deleteAccount.isPending;
  const handleDelete = useCallback(async () => {
    if (!canEdit || !browserId || busy || active.current) return;
    active.current = 'delete';
    setConfirming(true);
    let confirmed = false;
    try {
      confirmed = await confirm({
        title: __('Delete your account?'),
        message: __(
          'Account deletion is permanent. Confirm subscription cancellation with your payment provider first. Deleting your account may not stop recurring charges. It does not issue a refund.'
        ),
        confirmLabel: __('Yes, permanently delete my account'),
        cancelLabel: __('Cancel'),
        variant: 'danger',
      });
    } finally {
      if (!confirmed) active.current = null;
      if (mounted.current) setConfirming(false);
    }
    if (!confirmed || !mounted.current) return;
    setDeleteError('');
    deleteAccount.mutate({ browserId });
  }, [confirm, __, deleteAccount, browserId, canEdit, busy]);

  return (
    <div>
      <h1 className="mb-6 text-2xl font-bold">{__('Profile Settings')}</h1>

      <div className="account-card mb-6 rounded-lg border border-(--border-primary) p-6">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (
              canEdit &&
              browserId &&
              !busy &&
              !active.current &&
              name.trim()
            ) {
              active.current = 'profile';
              setError('');
              setSaved(false);
              updateProfile.mutate({ browserId, name: name.trim() });
            }
          }}
          className="max-w-md space-y-4"
        >
          {saved && (
            <div role="status" className="text-sm text-success-500">
              {__('Profile updated!')}
            </div>
          )}
          {error && (
            <div role="alert" className="text-sm text-danger-500">
              {error}
            </div>
          )}

          <div>
            <label
              htmlFor="profile-name"
              className="mb-1 block text-sm font-medium"
            >
              {__('Name')}
            </label>
            <input
              type="text"
              id="profile-name"
              value={name}
              maxLength={100}
              onChange={(e) => {
                setNameDraft(e.currentTarget.value);
                setSaved(false);
                setError('');
              }}
              className="w-full rounded-lg border border-(--border-primary) bg-(--surface-primary) px-3 py-2 text-sm"
              required
              disabled={!canEdit || busy}
            />
          </div>

          {email && (
            <div>
              <label
                htmlFor="profile-email"
                className="mb-1 block text-sm font-medium"
              >
                {__('Email')}
              </label>
              <input
                type="email"
                id="profile-email"
                value={email}
                disabled
                className="w-full rounded-lg border border-(--border-primary) bg-(--surface-secondary) px-3 py-2 text-sm opacity-60"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={!canEdit || busy}
            className="rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-600 disabled:opacity-50"
          >
            {updateProfile.isPending ? __('Saving...') : __('Save Changes')}
          </button>
        </form>
        {email && browserId && (
          <ChangeEmail browserId={browserId} disabled={busy} />
        )}
      </div>

      {canEdit && <AccountSettingsPanels disabled={busy} />}

      <div className="rounded-lg border border-danger-500/30 p-6">
        <h2 className="mb-2 font-semibold text-danger-500">
          {__('Danger Zone')}
        </h2>
        <p className="mb-4 text-sm text-(--text-secondary)">
          {__('Download your data or permanently delete your account.')}
        </p>
        {deleteError && (
          <p role="alert" className="mb-3 text-sm text-danger-500">
            {deleteError}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <form
            method="post"
            action={apiRoutes.gdprExport()}
            className="flex flex-wrap gap-3"
          >
            <input
              type="hidden"
              name="browserId"
              value={browserId ?? ''}
              readOnly
            />
            <button
              type="submit"
              disabled={!canEdit || busy}

              className="rounded-lg border border-(--border-primary) px-4 py-2 text-sm transition-colors hover:bg-(--surface-secondary)"
            >
              {__('Download My Data')}
            </button>
            <button
              type="submit"
              disabled={!canEdit || busy}
              formAction={apiRoutes.gdprExport() + '?format=zip'}
              className="inline-flex min-h-11 items-center rounded-lg border border-(--border-primary) px-4 py-2 text-sm transition-colors hover:bg-(--surface-secondary)"
            >
              {__('Download My Data With Media')}
            </button>
          </form>
          <button
            onClick={handleDelete}
            disabled={!canEdit || busy}
            className="rounded-lg border border-danger-500 px-4 py-2 text-sm text-danger-500 transition-colors hover:bg-danger-500/10 disabled:opacity-50"
          >
            {deleteAccount.isPending ? __('Deleting...') : __('Delete Account')}
          </button>
        </div>
      </div>
    </div>
  );
}
