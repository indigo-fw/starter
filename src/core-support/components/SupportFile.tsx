'use client';
import { type ClipboardEvent, type DragEvent, useRef, useState } from 'react';

import { Paperclip } from 'lucide-react';

import type { TicketViewer } from '@/core-support/lib/ticket-viewer';
import { trpc } from '@/lib/trpc/client';

type Translate = (s: string) => string;
export function SupportDownload({
  value,
  label,
}: {
  value: unknown;
  label: string;
}) {
  const id =
    typeof value === 'object' && value && 'supportFile' in value
      ? value.supportFile
      : null;
  if (
    typeof id !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
  )
    return null;
  return (
    <a
      className="text-sm underline"
      download
      href={'/api/support/file?id=' + id}
    >
      {label}
    </a>
  );
}

export function useSupportFile(
  __: Translate,
  ticketId?: string,
  staff = false,
  viewer?: TicketViewer
) {
  const available = trpc.support.fileAvailability.useQuery(undefined, {
    retry: false,
  });
  const [file, setFile] = useState<{
    target: string | undefined;
    id: string;
    name: string;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const current = file?.target === ticketId ? file : null;
  async function upload(value: File) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailed(false);
    setFile(null);
    try {
      const params = new URLSearchParams();
      if (ticketId) params.set('ticket', ticketId);
      if (staff) params.set('staff', '1');
      const type =
        value.type || (/\.(log|txt)$/i.test(value.name) ? 'text/plain' : '');
      const response = await fetch('/api/support/file?' + params, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'X-Support-File': '1',
          'Content-Type': type,
          ...(viewer
            ? { 'X-Support-Viewer': encodeURIComponent(JSON.stringify(viewer)) }
            : {}),
        },
        body: value,
      });
      if (!response.ok) throw Error();
      const result: unknown = await response.json();
      if (
        !result ||
        typeof result !== 'object' ||
        !('id' in result) ||
        typeof result.id !== 'string'
      )
        throw Error();
      setFile({ id: result.id, target: ticketId, name: value.name });
    } catch {
      setFailed(true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  function reset() {
    setFailed(false);
    setFile(null);
  }
  /** Take a pasted screenshot or a dropped file. Pasted text stays with the field. */
  function receive(
    event: ClipboardEvent | DragEvent,
    files: FileList | undefined,
    disabled: boolean
  ) {
    const value = files?.[0];
    if (!value || available.data !== true) return;
    event.preventDefault();
    if (!disabled) void upload(value);
  }
  return {
    /** Spread on the form that holds the field. */
    drop: (disabled: boolean) => ({
      onPaste: (event: ClipboardEvent) =>
        receive(event, event.clipboardData.files, disabled),
      onDragOver: (event: DragEvent) => {
        if (available.data === true) event.preventDefault();
      },
      onDrop: (event: DragEvent) =>
        receive(event, event.dataTransfer.files, disabled),
    }),
    id: current?.id,
    busy: busy || failed,
    reset,
    field: (disabled: boolean) =>
      available.data === true ? (
        <div className="my-3 text-sm">
          <label
            className={`mb-2 inline-flex min-h-11 items-center gap-2 rounded-lg border border-(--border-primary) px-3 focus-within:outline-2 ${disabled || busy ? 'opacity-50' : 'cursor-pointer hover:bg-(--surface-secondary)'}`}
          >
            <Paperclip size={16} aria-hidden="true" />
            {__('Attach a file (or drag and drop, or paste)')}
            <input
              type="file"
              className="sr-only"
              disabled={disabled || busy}
              accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm,.txt,.log"
              onChange={(e) => {
                const value = e.target.files?.[0];
                e.target.value = '';
                if (value) void upload(value);
              }}
            />
          </label>
          <p className="text-xs text-(--text-secondary)">
            {__(
              'Images up to 10 MB, video up to 50 MB or plain text up to 1 MB. Send within one hour.'
            )}
          </p>
          {busy && <p role="status">{__('Uploading file...')}</p>}
          {failed && (
            <p role="alert">
              {__(
                'Upload failed. Choose another file or remove the attachment.'
              )}
            </p>
          )}
          {current && <p className="break-all">{current.name}</p>}
          {(current || failed) && (
            <button
              type="button"
              disabled={disabled || busy}
              className="underline"
              onClick={reset}
            >
              {__('Remove attachment')}
            </button>
          )}
        </div>
      ) : null,
  };
}
