'use client';

import { useId, useState } from 'react';

import { BLOCK_REASONS } from '@/config/user-detail-panels';
import { Dialog } from '@/core/components/overlays/Dialog';
import { useAdminTranslations } from '@/lib/translations';

const OTHER = '';

/** Blocking always needs a reason. It is stored on the account and in the audit log. */
export function BlockUserDialog({
  name,
  busy,
  onConfirm,
  onCancel,
}: {
  name: string;
  busy?: boolean;
  onConfirm: (reason: string) => void;
  onCancel: () => void;
}) {
  const __ = useAdminTranslations();
  const id = useId();
  const [choice, setChoice] = useState(BLOCK_REASONS[0]?.value ?? OTHER);
  const [text, setText] = useState('');
  const reason = (choice === OTHER ? text : choice).trim();
  return (
    <Dialog open onClose={onCancel} size="sm">
      <Dialog.Body>
        <h3 className="text-lg font-semibold text-(--text-primary)">
          {__('Block {name}?', { name })}
        </h3>
        <p className="mt-2 text-sm text-(--text-secondary)">
          {__('They are signed out everywhere and cannot sign in again.')}
        </p>
        {BLOCK_REASONS.length > 0 && (
          <label className="mt-4 block text-sm" htmlFor={`${id}-choice`}>
            {__('Reason')}
            <select
              id={`${id}-choice`}
              className="select mt-1 w-full"
              value={choice}
              onChange={(event) => setChoice(event.target.value)}
            >
              {BLOCK_REASONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {__(item.label)}
                </option>
              ))}
              <option value={OTHER}>{__('Other')}</option>
            </select>
          </label>
        )}
        {choice === OTHER && (
          <label className="mt-4 block text-sm" htmlFor={`${id}-text`}>
            {__('Reason in your own words')}
            <textarea
              id={`${id}-text`}
              className="input mt-1 w-full"
              rows={3}
              maxLength={500}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
        )}
      </Dialog.Body>
      <Dialog.Footer>
        <button type="button" onClick={onCancel} className="btn btn-secondary">
          {__('Cancel')}
        </button>
        <button
          type="button"
          disabled={busy || reason.length < 3}
          onClick={() => onConfirm(reason)}
          className="btn btn-danger disabled:opacity-50"
        >
          {__('Block')}
        </button>
      </Dialog.Footer>
    </Dialog>
  );
}
