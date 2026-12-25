import { getCommentsDeps } from '../deps';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import { clearHooks, registerHook } from '@/core/lib/module/module-hooks';

const notify = vi.hoisted(() => vi.fn());
vi.mock('@/server/lib/notifications', () => ({ sendNotification: notify }));

beforeAll(async () => {
  await import('@/config/deps/comments-deps');
});
afterEach(() => {
  clearHooks('activity.record');
  notify.mockClear();
});

const event = () => ({
  commentId: randomUUID(),
  userId: randomUUID(),
  targetType: 'post',
  targetId: randomUUID(),
  content: 'Private comment body must not enter activity',
});

it('records created and deleted targets without copying comment bodies', async () => {
  const collected = vi.fn();
  registerHook('activity.record', collected);
  const value = event();
  getCommentsDeps().onCommentCreated?.(value);
  getCommentsDeps().onCommentDeleted?.(value);
  await vi.waitFor(() => expect(collected).toHaveBeenCalledTimes(2));
  expect(collected.mock.calls).toEqual([
    [
      {
        actorId: value.userId,
        action: 'comment.created',
        targetType: 'post',
        targetId: value.targetId,
        isPublic: true,
      },
    ],
    [
      {
        actorId: value.userId,
        action: 'comment.deleted',
        targetType: 'post',
        targetId: value.targetId,
      },
    ],
  ]);
});

it('works without the optional activity module', async () => {
  expect(() => getCommentsDeps().onCommentCreated?.(event())).not.toThrow();
  expect(() => getCommentsDeps().onCommentDeleted?.(event())).not.toThrow();
  await getCommentsDeps().sendNotification({
    userId: 'synthetic',
    title: 'Reply',
    body: 'A reply',
    url: '/post',
  });
  expect(notify).toHaveBeenCalledOnce();
});

it('isolates failed optional subscribers while delivering to other subscribers', async () => {
  registerHook('activity.record', () => {
    throw new Error('Synthetic unavailable activity');
  });
  const delivered = vi.fn();
  registerHook('activity.record', delivered);
  expect(() => getCommentsDeps().onCommentCreated?.(event())).not.toThrow();
  await vi.waitFor(() => expect(delivered).toHaveBeenCalledOnce());
});
