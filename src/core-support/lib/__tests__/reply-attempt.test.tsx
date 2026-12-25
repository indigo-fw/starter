import { useReplyAttempt } from '../../components/useReplyAttempt';
import { renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';

it('keeps an attempt and its original snapshot across a socket refresh and rotates on changed intent or confirmation', () => {
  const { result, rerender } = renderHook(useReplyAttempt);
  const typed = { ticketId: crypto.randomUUID(), body: 'Synthetic' };
  const seen = { status: 'open' as const, latest: null };
  const original = result.current.prepare({ ...typed, seen });
  rerender();
  expect(
    result.current.prepare({ ...typed, seen: { ...seen, latest: 'new' } })
  ).toEqual(original);
  for (const change of [
    { ticketId: crypto.randomUUID() },
    { body: 'Edited' },
    { fileId: crypto.randomUUID() },
    { draftRevision: crypto.randomUUID() },
    { statusAfter: 'closed' as const },
  ]) {
    const previous = result.current.prepare(typed);
    expect(
      result.current.prepare({ ...typed, ...change }).requestId
    ).not.toEqual(previous.requestId);
  }
  const next = result.current.prepare(typed);
  result.current.clear();
  expect(result.current.prepare(typed).requestId).not.toEqual(next.requestId);
});
