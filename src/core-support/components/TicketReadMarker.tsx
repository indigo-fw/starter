'use client';
import { useEffect, useRef } from 'react';

import {
  supportRequest,
  useSupportLifetime,
} from '@/core-support/components/support-request';
import { trpc } from '@/lib/trpc/client';

// Mounted only beside the exact message returned as unread, never by list prefetch.
export function TicketReadMarker({
  ticketId,
  messageId,
  staff,
}: {
  ticketId: string;
  messageId: string;
  staff: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const active = useSupportLifetime();
  const utils = trpc.useUtils();
  const customer = trpc.support.markRead.useMutation({
    ...supportRequest,
    onSuccess: () => {
      if (!active.current) return;
      void utils.support.list.invalidate();
      void utils.support.unreadCount.invalidate();
      void utils.support.get.invalidate({ id: ticketId });
    },
  });
  const team = trpc.support.adminMarkRead.useMutation({
    ...supportRequest,
    onSuccess: () => {
      if (!active.current) return;
      void utils.support.adminList.invalidate();
      void utils.support.adminGet.invalidate({ id: ticketId });
    },
  });
  const mark = staff ? team.mutate : customer.mutate;
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    let sent = false,
      visible = false,
      disposed = false;
    const check = () => {
      if (
        !active.current ||
        disposed ||
        sent ||
        !visible ||
        document.visibilityState !== 'visible'
      )
        return;
      sent = true;
      mark({ ticketId, messageId });
    };
    const observer = new IntersectionObserver((entries) => {
      visible = entries.at(-1)?.isIntersecting === true;
      check();
    });
    observer.observe(el);
    document.addEventListener('visibilitychange', check);
    return () => {
      disposed = true;
      observer.disconnect();
      document.removeEventListener('visibilitychange', check);
    };
  }, [ticketId, messageId, mark, active]);
  return <span aria-hidden="true" className="block h-px" ref={ref} />;
}
