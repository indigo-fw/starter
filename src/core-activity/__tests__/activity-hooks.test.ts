import { registerActivityHooks } from '../lib/activity-hooks';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

import { clearHooks, runHook } from '@/core/lib/module/module-hooks';

const state = vi.hoisted(() => ({ values: vi.fn(), error: vi.fn() }));
vi.mock('@/server/db', () => ({
  db: { insert: () => ({ values: state.values }) },
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ error: state.error }),
}));

afterEach(() => {
  clearHooks('activity.record');
  state.values.mockReset();
  state.error.mockReset();
});

it('persists real activity service values once after repeated registration', async () => {
  const previous = registerActivityHooks();
  const current = registerActivityHooks();
  previous();
  const actorId = randomUUID(),
    targetId = randomUUID();
  await runHook('activity.record', {
    actorId,
    targetId,
    targetType: 'post',
    action: 'comment.created',
    isPublic: true,
  });
  expect(state.values).toHaveBeenCalledExactlyOnceWith({
    actorId,
    actorType: 'user',
    targetId,
    targetType: 'post',
    action: 'comment.created',
    targetLabel: null,
    metadata: null,
    organizationId: null,
    isPublic: true,
  });
  current();
  await runHook('activity.record', { action: 'comment.deleted' });
  expect(state.values).toHaveBeenCalledOnce();
});

it('retains private defaults and reports persistence failures without failing the emitter', async () => {
  registerActivityHooks();
  await runHook('activity.record', { action: 'comment.deleted' });
  expect(state.values).toHaveBeenCalledWith(
    expect.objectContaining({ isPublic: false, actorId: null })
  );
  state.values.mockRejectedValueOnce(new Error('Synthetic storage failure'));
  await expect(
    runHook('activity.record', { action: 'comment.created' })
  ).resolves.toBeUndefined();
  expect(state.error).toHaveBeenCalledOnce();
});
