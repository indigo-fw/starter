'use client';
import { useState } from 'react';

import { useSupportConfirm } from '@/core-support/components/useSupportConfirm';
import { useAdminTranslations } from '@/lib/translations';
import { trpc } from '@/lib/trpc/client';

type Recipient = {
  userId: string;
  name: string;
  recipientCheck: string;
  draft: { revision: string; subject: string; body: string } | null;
};
export function OutboundDrafts({ recipient }: { recipient?: string }) {
  const [open, setOpen] = useState(Boolean(recipient));
  return (
    <section className="my-4">
      {open ? (
        <Composer recipient={recipient} close={() => setOpen(false)} />
      ) : (
        <Toggle expanded={false} onClick={() => setOpen(true)} />
      )}
    </section>
  );
}

function Toggle({
  expanded,
  onClick,
  disabled,
}: {
  expanded: boolean;
  onClick: () => void;
  disabled?: boolean;
}) {
  const __ = useAdminTranslations();
  return (
    <button
      type="button"
      className="btn btn-secondary"
      aria-expanded={expanded}
      disabled={disabled}
      onClick={onClick}
    >
      {__('New support ticket')}
    </button>
  );
}
function Composer({
  close,
  recipient,
}: {
  close: () => void;
  recipient?: string;
}) {
  const __ = useAdminTranslations(),
    confirm = useSupportConfirm(),
    utils = trpc.useUtils();
  const [id, setId] = useState(recipient ?? ''),
    [subject, setSubject] = useState(''),
    [body, setBody] = useState('');
  const [target, setTarget] = useState<Recipient>(),
    [phase, setPhase] = useState<'idle' | 'busy' | 'confirm'>('idle'),
    [notice, setNotice] = useState(''),
    [failed, setFailed] = useState(false);
  const lookup = trpc.support.inspectOutbound.useMutation({
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
  });
  const change = trpc.support.changeOutbound.useMutation({
    retry: false,
    gcTime: typeof window === 'undefined' ? Infinity : 0,
  });
  const [after, setAfter] = useState<string>();
  const [refresh] = useState(() => crypto.randomUUID());
  const queue = trpc.support.outboundQueue.useQuery(
    { after, refresh },
    {
      retry: false,
      gcTime: typeof window === 'undefined' ? Infinity : 0,
    }
  );
  const pending = phase !== 'idle';
  const saved = target?.draft;
  const dirty =
    (saved?.subject ?? '') !== subject || (saved?.body ?? '') !== body;
  function reset() {
    setTarget(undefined);
    setSubject('');
    setBody('');
    setNotice('');
    setFailed(false);
  }
  function leaveUnsaved() {
    return confirm({
      title: __('Leave unsaved changes?'),
      message: __('The last saved version will stay private.'),
      confirmLabel: __('Continue'),
    });
  }
  async function requestClose() {
    if (phase === 'busy') return;
    if (!dirty) return close();
    setPhase('busy');
    try {
      if (await leaveUnsaved()) close();
    } catch {
      setFailed(true);
    } finally {
      setPhase('idle');
    }
  }
  async function inspect(userId: string) {
    if (pending) return;
    setPhase('busy');
    try {
      if (dirty && !(await leaveUnsaved())) return;
      reset();
      setId(userId);
      const item = await lookup.mutateAsync({ userId });
      setTarget(item);
      setSubject(item.draft?.subject ?? '');
      setBody(item.draft?.body ?? '');
    } catch {
      setFailed(true);
    } finally {
      setPhase('idle');
    }
  }
  async function submit(action: 'save' | 'discard' | 'send') {
    if (!target || pending) return;
    const { userId, recipientCheck } = target;
    const text = { subject: subject.trim(), body: body.trim() };
    const scope = { userId, recipientCheck };
    setPhase('busy');
    setFailed(false);
    setNotice('');
    try {
      if (action === 'save') {
        const result = await change.mutateAsync({
          ...scope,
          action,
          ...text,
          expected: saved?.revision ?? null,
        });
        if (result.action !== 'save') throw Error('Missing revision');
        setTarget({ ...target, draft: { ...text, revision: result.revision } });
        setSubject(text.subject);
        setBody(text.body);
        setNotice(__('Draft saved privately.'));
      } else {
        if (!saved || dirty) return;
        const sending = action === 'send';
        // Closing during confirmation cancels it through useSupportConfirm.
        setPhase('confirm');
        if (
          !(await confirm({
            title: sending
              ? __('Send this ticket to the member inbox?')
              : __('Discard this private draft?'),
            // Keep private recipient and draft details in the session-bound form.
            confirmLabel: sending ? __('Send to inbox') : __('Discard draft'),
          }))
        )
          return;
        setPhase('busy');
        if (sending) {
          await change.mutateAsync({
            ...scope,
            action: 'send',
            ...text,
            expected: saved.revision,
            confirm: true,
          });
          void utils.support.adminList.invalidate();
          void utils.support.getStats.invalidate();
        } else
          await change.mutateAsync({
            ...scope,
            action: 'discard',
            expected: saved.revision,
          });
        reset();
        setNotice(
          sending
            ? __('Ticket sent. The member also gets the usual email.')
            : __('Draft discarded.')
        );
      }
      void queue.refetch();
    } catch {
      setFailed(true);
    } finally {
      setPhase('idle');
    }
  }
  return (
    <>
      <Toggle
        expanded
        disabled={phase === 'busy'}
        onClick={() => void requestClose()}
      />
      <div className="card mt-3 space-y-3 p-4">
        <p>
          {__(
            'Start with the exact ID of a verified member with a personal account. Nothing appears in their inbox until you confirm sending.'
          )}
        </p>
        {!queue.error &&
        queue.data &&
        (queue.data.items.length > 0 || after) ? (
          <div>
            <h3>{__('Private drafts')}</h3>
            {queue.data.items.map((row) => (
              <button
                type="button"
                disabled={pending}
                className="btn btn-ghost max-w-full truncate"
                key={row.userId}
                onClick={() => void inspect(row.userId)}
              >
                {row.subject} · {row.userId}
              </button>
            ))}
            {after && (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={pending}
                onClick={() => setAfter(undefined)}
              >
                {__('First page')}
              </button>
            )}
            {queue.data.next && (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={pending}
                onClick={() => setAfter(queue.data?.next ?? undefined)}
              >
                {__('Next page')}
              </button>
            )}
          </div>
        ) : null}
        {queue.error && (
          <p role="alert">{__('Private drafts could not be loaded.')}</p>
        )}
        <fieldset disabled={pending} className="space-y-3">
          <label className="block">
            {__('Member ID')}
            <input
              className="input w-full"
              value={id}
              onChange={(event) => {
                setId(event.target.value);
                setNotice('');
              }}
              maxLength={36}
              autoComplete="off"
            />
          </label>
          <button
            className="btn btn-secondary"
            type="button"
            disabled={id.length !== 36}
            onClick={() => void inspect(id)}
          >
            {__('Check member and draft')}
          </button>
          {target && target.userId === id.toLowerCase() && (
            <>
              <p className="break-all">
                {target.name} · {target.userId}
              </p>
              <label className="block">
                {__('Subject')}
                <input
                  className="input w-full"
                  maxLength={255}
                  value={subject}
                  onChange={(event) => {
                    setSubject(event.target.value);
                    setNotice('');
                  }}
                />
              </label>
              <label className="block">
                {__('Message')}
                <textarea
                  className="input w-full"
                  rows={6}
                  value={body}
                  maxLength={5000}
                  onChange={(event) => {
                    setBody(event.target.value);
                    setNotice('');
                  }}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  className="btn btn-secondary"
                  type="button"
                  disabled={!dirty || !subject.trim() || !body.trim()}
                  onClick={() => void submit('save')}
                >
                  {__('Save private draft')}
                </button>
                {saved && (
                  <>
                    <button
                      className="btn btn-primary"
                      type="button"
                      disabled={dirty}
                      onClick={() => void submit('send')}
                    >
                      {__('Send to inbox')}
                    </button>
                    <button
                      className="btn btn-ghost"
                      type="button"
                      disabled={dirty}
                      onClick={() => void submit('discard')}
                    >
                      {__('Discard draft')}
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </fieldset>
        {failed && (
          <p role="alert">
            {__(
              'Cannot confirm this action. Check the recipient, current draft and ticket list before continuing.'
            )}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
      </div>
    </>
  );
}
