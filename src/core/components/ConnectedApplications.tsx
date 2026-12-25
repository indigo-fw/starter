'use client';

import { useRef } from 'react';

import { useConfirm } from '@/core/hooks';
import { usePublicLocale } from '@/core/lib/i18n/IntlClientProvider';
import { formatRelativeTime } from '@/core/lib/infra/datetime';
import { useBlankTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

/** Applications that act for the account, for the security page. Shows nothing without any. */
export function ConnectedApplications({
  browserId,
  className = 'mt-6 rounded-lg border border-(--border-primary) p-6',
}: {
  browserId: string;
  className?: string;
}) {
  const __ = useBlankTranslations();
  const locale = usePublicLocale();
  const ask = useConfirm();
  const asking = useRef(false);
  const list = trpc.auth.connectedApplications.useQuery(
    { browserId },
    { refetchOnMount: 'always', retry: false, staleTime: 0 }
  );
  const disconnect = trpc.auth.disconnectApplication.useMutation({
    networkMode: 'always',
    retry: false,
    onSettled: () => list.refetch(),
  });

  async function end(clientId: string, application: string) {
    if (asking.current || disconnect.isPending) return;
    asking.current = true;
    try {
      if (
        await ask({
          title: __('Disconnect this application?'),
          message: __('{application} loses access to your account at once.', {
            application,
          }),
          confirmLabel: __('Disconnect'),
          cancelLabel: __('Cancel'),
          variant: 'danger',
        })
      )
        disconnect.mutate({ clientId, browserId });
    } finally {
      asking.current = false;
    }
  }

  if (list.isError)
    return (
      <div role="alert" className={className}>
        <p>{__('Could not load connected applications.')}</p>
        <button
          type="button"
          className="min-h-11 underline"
          onClick={() => void list.refetch()}
        >
          {__('Retry')}
        </button>
      </div>
    );
  if (!list.data?.length && !disconnect.isError) return null;
  return (
    <section className={className} aria-labelledby="connected-applications">
      <h2 id="connected-applications" className="mb-2 font-semibold">
        {__('Connected applications')}
      </h2>
      <p className="mb-4 text-sm text-(--text-secondary)">
        {__(
          'You allowed these applications to use your account. The names were chosen by the applications.'
        )}
      </p>
      {disconnect.isError && (
        <p role="alert">
          {__('Could not disconnect the application. Please try again.')}
        </p>
      )}
      {list.data?.map((row) => (
        <div
          key={row.clientId}
          className="flex flex-wrap items-center justify-between gap-2 border-b border-(--border-primary) py-2 last:border-0"
        >
          <div className="min-w-0 flex-1 wrap-anywhere">
            <p className="text-sm">{row.name}</p>
            {row.allowedAt && (
              <p className="text-xs text-(--text-tertiary)">
                {__('Allowed {time}', {
                  time: formatRelativeTime(row.allowedAt, locale),
                })}
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={disconnect.isPending}
            onClick={() => void end(row.clientId, row.name)}
            className="min-h-11 text-sm text-danger-500 hover:underline disabled:opacity-50"
          >
            {__('Disconnect')}
          </button>
        </div>
      ))}
    </section>
  );
}
