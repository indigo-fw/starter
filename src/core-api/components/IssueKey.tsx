'use client';
import { useState } from 'react';

import { AgentConnectPanel } from './AgentConnectPanel';

import { useBlankTranslations } from '@/core/lib/i18n/translations';
import { trpc } from '@/lib/trpc/client';

const DAYS = [7, 30, 90, 365];
/** A superadmin gives an account, such as a staff member, a key for an agent. */
export function IssueKey() {
  const __ = useBlankTranslations();
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [days, setDays] = useState(30);
  const [readOnly, setReadOnly] = useState(true);
  const utils = trpc.useUtils();
  const issue = trpc.apiKeys.adminIssue.useMutation({
    retry: false,
    gcTime: 0,
    onSuccess: async () => {
      setEmail('');
      setName('');
      setReadOnly(true);
      await utils.apiKeys.adminListKeys.invalidate();
    },
  });
  return (
    <section aria-label={__('Issue a key')} className="space-y-4">
      <form
        className="card space-y-4 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          issue.mutate({
            email: email.trim(),
            name: name.trim(),
            expiresInDays: days,
            readOnly,
          });
        }}
      >
        <div>
          <h2 className="font-semibold">{__('Issue a key')}</h2>
          <p className="text-muted text-sm">
            {__(
              'An agent with this key acts as the chosen account and has the rights of its role. Staff cannot create keys for themselves.'
            )}
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1 text-sm">
            {__('E-mail of the account')}
            <input
              className="input"
              type="email"
              required
              maxLength={254}
              autoComplete="off"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label className="grid gap-1 text-sm">
            {__('Key name')}
            <input
              className="input"
              required
              maxLength={255}
              autoComplete="off"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="grid gap-1 text-sm">
            {__('Valid for')}
            <select
              className="input"
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
            >
              {DAYS.map((count) => (
                <option key={count} value={count}>
                  {__('{count} days', { count })}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={readOnly}
            onChange={(e) => setReadOnly(e.target.checked)}
          />
          {__('Read only: the agent sees data but cannot change anything')}
        </label>
        {issue.isError && <p role="alert">{issue.error.message}</p>}
        <button
          type="submit"
          className="btn btn-primary"
          disabled={issue.isPending || !email.trim() || !name.trim()}
        >
          {__('Issue a key')}
        </button>
      </form>
      {issue.data && (
        <div role="status" className="space-y-3">
          <p>
            {__('Copy the key now. It is shown only once.')}{' '}
            <code className="break-all">{issue.data.key}</code>
          </p>
          <AgentConnectPanel __={__} apiKey={issue.data.key} />
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => issue.reset()}
          >
            {__('Hide the key')}
          </button>
        </div>
      )}
    </section>
  );
}
