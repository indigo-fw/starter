'use client';
import { useState } from 'react';

import Link from 'next/link';

import { adminPanel } from '@/config/routes';
import { supportRequest } from '@/core-support/components/support-request';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

export function TicketSearch() {
  const __ = useAdminTranslations();
  const [open, setOpen] = useState(false);
  return (
    <section className="my-4">
      <button
        className="btn btn-secondary btn-sm"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? __('Close ticket search') : __('Search tickets')}
      </button>
      {open && <SearchForm />}
    </section>
  );
}
function SearchForm() {
  const __ = useAdminTranslations();
  const [query, setQuery] = useState('');
  const [cursors, setCursors] = useState<string[]>([]);
  const lookup = trpc.support.searchTickets.useMutation(supportRequest);
  const value = query.trim();
  const valid = value.length >= 3 || /^[1-9]\d?$/.test(value);
  function submit(path: string[]) {
    if (lookup.isPending || !valid) return;
    setCursors(path);
    lookup.mutate({ query: value, cursor: path.at(-1) });
  }
  const results = lookup.isPending || lookup.isError ? undefined : lookup.data;
  return (
    <div className="card mt-2 p-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit([]);
        }}
        className="flex flex-wrap items-end gap-3"
      >
        <label className="flex min-w-0 flex-1 flex-col gap-1">
          {__('Subject, email, name or ticket ID')}
          <input
            value={query}
            autoComplete="off"
            type="search"
            className="input"
            maxLength={200}
            required
            disabled={lookup.isPending}
            onChange={(e) => {
              lookup.reset();
              setQuery(e.target.value);
            }}
          />
        </label>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={lookup.isPending || !valid}
        >
          {__('Search')}
        </button>
      </form>
      {!valid && value && (
        <p>{__('Enter at least three characters or a ticket number.')}</p>
      )}
      {lookup.isPending && <p role="status">{__('Searching tickets...')}</p>}
      {lookup.isError && (
        <p role="alert">{__('Ticket search failed. Try again.')}</p>
      )}
      {results && (
        <>
          <ul className="my-3 divide-y">
            {results.items.map((item) => (
              <li key={item.id}>
                <Link
                  prefetch={false}
                  href={adminPanel.settingsSupportDetail(item.id)}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <span className="break-all underline">{item.subject}</span>
                  <time className="text-sm">
                    {new Date(item.createdAt).toLocaleDateString()}
                  </time>
                </Link>
              </li>
            ))}
          </ul>
          {!results.items.length && (
            <p role="status">{__('No tickets found.')}</p>
          )}
          <div className="flex gap-2">
            {cursors.length > 0 && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => submit(cursors.slice(0, -1))}
              >
                {__('Previous')}
              </button>
            )}
            {results.nextCursor && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  if (results.nextCursor)
                    submit([...cursors, results.nextCursor]);
                }}
              >
                {__('Next')}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
