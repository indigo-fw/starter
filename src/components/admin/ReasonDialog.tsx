'use client';

import { type ReactNode, useId, useState } from 'react';

import { Dialog } from '@/core/components/overlays/Dialog';
import { useAdminTranslations } from '@/lib/translations';

/** Confirmation of a staff action whose reason goes to the audit log. */
export function ReasonDialog({
  title,
  message,
  confirmLabel,
  danger = true,
  busy,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: (reason: string) => void;
  onCancel: () => void;
}) {
  const __ = useAdminTranslations();
  const id = useId();
  const [reason, setReason] = useState('');
  return (
    <Dialog open onClose={onCancel} size="sm">
      <Dialog.Body>
        <h3 className="text-lg font-semibold text-(--text-primary)">{title}</h3>
        <div className="mt-2 text-sm text-(--text-secondary)">{message}</div>
        <label htmlFor={id} className="mt-4 block text-sm">
          {__('Reason (saved in the audit log)')}
          <input
            id={id}
            className="input mt-1 w-full"
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      </Dialog.Body>
      <Dialog.Footer>
        <button type="button" onClick={onCancel} className="btn btn-secondary">
          {__('Cancel')}
        </button>
        <button
          type="button"
          disabled={busy || reason.trim().length < 3}
          onClick={() => onConfirm(reason.trim())}
          className={`btn ${danger ? 'btn-danger' : 'btn-primary'} disabled:opacity-50`}
        >
          {confirmLabel}
        </button>
      </Dialog.Footer>
    </Dialog>
  );
}
