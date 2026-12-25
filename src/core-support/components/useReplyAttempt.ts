'use client';
import { useCallback, useRef } from 'react';

import type { staffReply } from '../lib/staff-drafts';
import type { z } from 'zod';

type Reply = Omit<z.infer<typeof staffReply>, 'requestId'>;
export function useReplyAttempt() {
  const attempt = useRef<{
    key: string;
    requestId: string;
    seen: Reply['seen'];
  } | null>(null);
  return {
    prepare(input: Reply) {
      // A socket update can arrive before a lost success response. Keep the original snapshot on retry.
      const key = JSON.stringify([
        input.ticketId,
        input.body,
        input.draftRevision,
        input.fileId,
        input.statusAfter,
      ]);
      if (attempt.current?.key !== key)
        attempt.current = {
          key,
          requestId: crypto.randomUUID(),
          seen: input.seen,
        };
      const { requestId, seen } = attempt.current;
      return { ...input, requestId, ...(seen ? { seen } : {}) };
    },
    clear() {
      attempt.current = null;
    },
  };
}

/** One live-chat attempt per sender, session and unchanged draft. */
export function useChatAttempt() {
  const attempt = useRef<{
    sessionId: string;
    body: string;
    requestId: string;
  } | null>(null);
  const prepare = useCallback((sessionId: string, body: string) => {
    const prior = attempt.current;
    if (prior?.sessionId === sessionId && prior.body === body) return prior;
    const fresh = { sessionId, body, requestId: crypto.randomUUID() };
    attempt.current = fresh;
    return fresh;
  }, []);
  const clear = useCallback(() => {
    attempt.current = null;
  }, []);
  return { prepare, clear };
}
