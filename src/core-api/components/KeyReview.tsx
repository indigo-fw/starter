'use client';
import { useState } from 'react';

import { IssueKey } from './IssueKey';

import { useBlankTranslations } from '@/core/lib/i18n/translations';
import { trpc } from '@/lib/trpc/client';

const states = ['active', 'expiring', 'expired', 'revoked'] as const;
type Status = (typeof states)[number];
type Item = {
  id: string;
  organizationId: string;
  prefix: string;
  name: string;
  createdBy: string;
  ownerEmail?: string | null;
  ownerRole?: string | null;
  approved?: boolean;
  readOnly?: boolean;
  status: string;
  expiresAt: Date | string | null;
  lastUsedAt: Date | string | null;
  scopes: string[] | null;
};
type Action = Pick<Item, 'id' | 'organizationId' | 'prefix'>;
export function KeyReview() {
  const __ = useBlankTranslations();
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<Status>();
  const [pending, setPending] = useState<Action>();
  const utils = trpc.useUtils();
  const query = trpc.apiKeys.adminListKeys.useQuery(
    { page, pageSize: 20, status },
    { refetchOnWindowFocus: true }
  );
  const revoke = trpc.apiKeys.adminRevoke.useMutation({
    retry: false,
    onSuccess: async () => {
      setPending(undefined);
      await Promise.all([
        utils.apiKeys.adminListKeys.invalidate(),
        utils.apiKeys.list.invalidate(),
      ]);
    },
  });
  const labels = {
    active: __('Active'),
    expiring: __('Expiring'),
    expired: __('Expired'),
    revoked: __('Revoked'),
  };
  const data = query.data;
  function reset() {
    setPending(undefined);
    revoke.reset();
  }
  return (
    <section aria-label={__('API keys')} className="min-w-0 space-y-4">
      {data?.canRevoke && <IssueKey />}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <label className="grid gap-1 text-sm">
          {__('Key status')}
          <select
            className="filter-select"
            value={status ?? ''}
            disabled={revoke.isPending}
            onChange={(e) => {
              reset();
              setStatus(states.find((s) => s === e.target.value));
              setPage(1);
            }}
          >
            <option value="">{__('All statuses')}</option>
            {states.map((s) => (
              <option key={s} value={s}>
                {labels[s]}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={query.isFetching || revoke.isPending}
          onClick={() => {
            reset();
            void query.refetch();
          }}
        >
          {__('Refresh')}
        </button>
      </div>
      <p className="text-muted text-sm">
        {__(
          'Key status alone does not grant access. Membership and account security are checked on each use.'
        )}
      </p>
      {revoke.isError && (
        <p role="alert">
          {__(
            'Revocation failed. Refresh the list and check the key before trying again.'
          )}
        </p>
      )}
      {revoke.isSuccess && <p role="status">{__('API key revoked.')}</p>}
      {query.isError ? (
        <p role="alert">{__('Could not load API keys.')}</p>
      ) : !data ? (
        <p role="status">{__('Loading...')}</p>
      ) : (
        <>
          {!data.results.length && <p>{__('No matching API keys.')}</p>}
          <ul className="grid gap-3">
            {data.results.map((key: Item) => {
              const known = states.find((s) => s === key.status);
              const valid = known === 'active' || known === 'expiring';
              const selected =
                pending?.id === key.id &&
                pending.organizationId === key.organizationId &&
                pending.prefix === key.prefix;
              const action = {
                id: key.id,
                organizationId: key.organizationId,
                prefix: key.prefix,
              };
              return (
                <li
                  key={key.id}
                  className="card min-w-0 space-y-3 p-4 wrap-anywhere"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="font-semibold">{key.name}</h2>
                    <span className="text-sm">
                      {known ? labels[known] : __('Unknown')}
                    </span>
                  </div>
                  <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
                    <code>{key.prefix}...</code>
                    {key.approved && (
                      <span>{__('Issued by an administrator')}</span>
                    )}
                    {key.readOnly && <span>{__('Read only')}</span>}
                  </p>
                  <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                    <div>
                      <dt className="text-muted">{__('Organization')}</dt>
                      <dd>{key.organizationId}</dd>
                    </div>
                    <div>
                      <dt className="text-muted">{__('Acts as')}</dt>
                      <dd>
                        {key.ownerEmail
                          ? [key.ownerEmail, key.ownerRole]
                              .filter(Boolean)
                              .join(', ')
                          : key.createdBy}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted">{__('Scopes')}</dt>
                      <dd>
                        {key.scopes === null
                          ? __('Full access')
                          : Array.isArray(key.scopes) &&
                              key.scopes.every((s) => typeof s === 'string')
                            ? key.scopes.join(', ') || __('No access')
                            : __('No access')}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted">{__('Last used')}</dt>
                      <dd>
                        {key.lastUsedAt
                          ? new Date(key.lastUsedAt).toLocaleString()
                          : __('Never')}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted">{__('Expires')}</dt>
                      <dd>
                        {key.expiresAt
                          ? new Date(key.expiresAt).toLocaleString()
                          : __('Never')}
                      </dd>
                    </div>
                  </dl>
                  {data.canRevoke &&
                    valid &&
                    (selected ? (
                      <div className="flex flex-wrap items-center gap-2 border-t pt-3">
                        <p className="w-full">
                          {__(
                            'Revocation immediately stops integrations using this key. This cannot be undone.'
                          )}
                        </p>
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={
                            query.isFetching ||
                            revoke.isPending ||
                            revoke.isError
                          }
                          onClick={() => revoke.mutate(action)}
                        >
                          {__('Confirm revocation')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={revoke.isPending}
                          onClick={reset}
                        >
                          {__('Cancel')}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={
                          query.isFetching || revoke.isPending || revoke.isError
                        }
                        onClick={() => {
                          reset();
                          setPending(action);
                        }}
                      >
                        {__('Revoke key')}
                      </button>
                    ))}
                </li>
              );
            })}
          </ul>
          {(page > 1 || data.totalPages > 1) && (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={page <= 1 || revoke.isPending}
                onClick={() => {
                  reset();
                  setPage(page - 1);
                }}
              >
                {__('Previous')}
              </button>
              <span>
                {page} / {Math.max(page, data.totalPages)}
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={page >= data.totalPages || revoke.isPending}
                onClick={() => {
                  reset();
                  setPage(page + 1);
                }}
              >
                {__('Next')}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
