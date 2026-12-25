'use client';
import { useEffect, useRef, useState } from 'react';

import { publicAuthRoutes } from '@/config/routes';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

type Confirmation = { newEmail: string; verified: boolean; requestId: string };

export function ChangeEmail({
  browserId,
  disabled,
}: {
  browserId: string;
  disabled: boolean;
}) {
  const __ = useBlankTranslations();
  const [open, setOpen] = useState(false);
  const [challenge, setChallenge] = useState<Confirmation>();
  const [failed, setFailed] = useState(false);
  const mounted = useRef(false);
  const active = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const mutation = trpc.auth.changeEmail.useMutation({
    retry: false,
    networkMode: 'always',
    onSuccess: (result, input) => {
      if (!mounted.current) return;
      if (result.step === 'done') {
        window.location.replace(publicAuthRoutes.login);
        return;
      }
      setChallenge({
        newEmail: input.newEmail,
        verified: result.verified,
        requestId: result.requestId,
      });
    },
    onError: () => {
      if (mounted.current) setFailed(true);
    },
    onSettled: () => {
      active.current = false;
      mutation.reset();
    },
  });
  const field =
    'mt-1 block w-full rounded-lg border border-(--border-primary) bg-(--surface-secondary) px-3 py-2 text-sm';
  const button =
    'rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50';
  if (!open)
    return (
      <button
        type="button"
        className="mt-4 text-sm font-medium text-brand-500 underline"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {__('Change email')}
      </button>
    );
  return (
    <form
      className="mt-6 border-t border-(--border-primary) pt-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled || active.current || mutation.isPending) return;
        const data = new FormData(event.currentTarget);
        const read = (key: string) => String(data.get(key) ?? '');
        active.current = true;
        setFailed(false);
        if (challenge) {
          mutation.mutate({
            action: 'confirm',
            browserId,
            newEmail: challenge.newEmail,
            requestId: challenge.requestId,
            newCode: read('newCode'),
            ...(challenge.verified ? { currentCode: read('currentCode') } : {}),
          });
        } else
          mutation.mutate({
            action: 'request',
            browserId,
            newEmail: read('newEmail'),
            currentPassword: read('password'),
          });
        event.currentTarget.reset();
      }}
    >
      <fieldset
        className="space-y-3 text-sm"
        disabled={disabled || mutation.isPending}
      >
        <legend className="mb-2 font-semibold">{__('Change email')}</legend>
        {challenge ? (
          <div key="codes" className="space-y-3">
            <p role="status">
              {__(
                'Enter the codes within 10 minutes. After confirmation, sign in again on each device.'
              )}{' '}
              <bdi className="break-all">{challenge.newEmail}</bdi>
            </p>
            {challenge.verified && (
              <label className="block">
                {__('Code from your current email')}
                <input
                  className={field}
                  required
                  autoComplete="off"
                  name="currentCode"
                  inputMode="numeric"
                  pattern="[0-9]{10}"
                  maxLength={10}
                />
              </label>
            )}
            <label className="block">
              {__('Code from your new email')}
              <input
                className={field}
                required
                autoComplete="off"
                name="newCode"
                inputMode="numeric"
                pattern="[0-9]{10}"
                maxLength={10}
              />
            </label>
          </div>
        ) : (
          <div key="request" className="space-y-3">
            <p>
              {__(
                'For password accounts without linked providers. Your email stays the same until you confirm.'
              )}
            </p>
            <label className="block">
              {__('New email')}
              <input
                className={field}
                name="newEmail"
                type="email"
                autoComplete="off"
                maxLength={254}
                required
              />
            </label>
            <label className="block">
              {__('Current password')}
              <input
                className={field}
                name="password"
                type="password"
                autoComplete="current-password"
                maxLength={200}
                required
              />
            </label>
          </div>
        )}
        {failed && (
          <p role="alert" className="text-danger-500">
            {__(
              'Could not confirm the change. Check your details or try again later.'
            )}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <button className={button} type="submit">
            {mutation.isPending
              ? __('Please wait...')
              : challenge
                ? __('Confirm email change')
                : __('Send verification codes')}
          </button>
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              setChallenge(undefined);
              setOpen(false);
            }}
          >
            {__('Close')}
          </button>
        </div>
      </fieldset>
    </form>
  );
}
