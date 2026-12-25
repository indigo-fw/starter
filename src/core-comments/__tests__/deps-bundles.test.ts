import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const key = Symbol.for('indigo.comments.deps');
beforeEach(() => Reflect.deleteProperty(globalThis, key));
afterEach(() => Reflect.deleteProperty(globalThis, key));

it('keeps comment dependency configuration across independent server and route modules', async () => {
  const server = await import('../deps');
  const deps = {
    sendNotification: vi.fn(async () => {}),
    onCommentCreated: vi.fn(),
  };
  server.setCommentsDeps(deps);
  vi.resetModules();
  const route = await import('../deps');
  expect(route.getCommentsDeps()).toBe(deps);
  route.getCommentsDeps().onCommentCreated?.({
    commentId: 'synthetic',
    userId: 'synthetic',
    targetType: 'post',
    targetId: 'synthetic',
  });
  expect(deps.onCommentCreated).toHaveBeenCalledOnce();
  const replacement = { sendNotification: vi.fn(async () => {}) };
  route.setCommentsDeps(replacement);
  expect(server.getCommentsDeps()).toBe(replacement);
});
it('fails explicitly when no process configuration exists', async () => {
  const deps = await import('../deps');
  expect(() => deps.getCommentsDeps()).toThrow(
    'Comments dependencies not configured'
  );
});
