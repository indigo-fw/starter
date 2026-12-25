import { TRPCError } from '@trpc/server';
import { afterEach, expect, it, vi } from 'vitest';

import {
  checkAdultAccess,
  requireAdultAccess,
  setAdultAccessPolicy,
} from '@/core/lib/access/adult-access';

const scope = {
  userId: crypto.randomUUID(),
  organizationId: crypto.randomUUID(),
  purpose: 'chat.scenes',
};
afterEach(() => {
  setAdultAccessPolicy(undefined);
});

it('denies every request until a deployment registers a policy', async () => {
  expect(await checkAdultAccess(scope)).toEqual({
    allowed: false,
    reason: 'not_configured',
  });
  await expect(requireAdultAccess(scope)).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'Adult content access is not configured',
  });
});

it('passes the validated scope to the policy and honours its answer', async () => {
  const policy = vi.fn().mockResolvedValue({ allowed: true });
  setAdultAccessPolicy(policy);
  await expect(requireAdultAccess(scope)).resolves.toBeUndefined();
  expect(policy).toHaveBeenCalledWith(scope);
});

it.each([
  [
    'age_verification_required',
    'Age verification is required for this content',
  ],
  ['membership_required', 'A membership is required for this content'],
  ['region_blocked', 'This content is not available in your region'],
] as const)(
  'maps %s to a FORBIDDEN denial with its own message',
  async (reason, message) => {
    setAdultAccessPolicy(async () => ({
      allowed: false,
      reason,
      requiredLevel: 3,
    }));
    expect(await checkAdultAccess(scope)).toEqual({
      allowed: false,
      reason,
      requiredLevel: 3,
    });
    const error = await requireAdultAccess(scope).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({ code: 'FORBIDDEN', message });
  }
);

it('hands the policy the question and accepts only the two known ones', async () => {
  const policy = vi.fn(async (asked: { access?: string }) =>
    asked.access === 'function'
      ? { allowed: true as const }
      : { allowed: false as const, reason: 'membership_required' as const }
  );
  setAdultAccessPolicy(policy);
  expect(await checkAdultAccess({ ...scope, access: 'function' })).toEqual({
    allowed: true,
  });
  expect(await checkAdultAccess(scope)).toMatchObject({ allowed: false });
  await expect(
    checkAdultAccess({ ...scope, access: 'preview' as 'files' })
  ).rejects.toThrow();
  expect(policy).toHaveBeenCalledTimes(2);
});

it('treats a malformed policy answer as a denial', async () => {
  setAdultAccessPolicy(
    async () => ({ allowed: 'yes' }) as unknown as { allowed: true }
  );
  expect(await checkAdultAccess(scope)).toEqual({
    allowed: false,
    reason: 'not_configured',
  });
});

it('rejects a malformed scope before calling the policy', async () => {
  const policy = vi.fn().mockResolvedValue({ allowed: true });
  setAdultAccessPolicy(policy);
  await expect(
    checkAdultAccess({ ...scope, userId: 'not-a-uuid' })
  ).rejects.toThrow();
  expect(policy).not.toHaveBeenCalled();
});

it('shares the registered policy with a separately loaded module instance', async () => {
  const release = setAdultAccessPolicy(async () => ({ allowed: true }));
  vi.resetModules();
  const second = await import('@/core/lib/access/adult-access');
  expect(await second.checkAdultAccess(scope)).toEqual({ allowed: true });
  release();
  expect(await second.checkAdultAccess(scope)).toMatchObject({
    allowed: false,
  });
});

it('refuses a transaction when only a legacy root policy is registered', async () => {
  const root = vi.fn(async () => ({ allowed: true as const }));
  setAdultAccessPolicy(root);
  const tx = {} as import('@/server/db').DrizzleDBOrTx;
  expect(await checkAdultAccess(scope, tx)).toEqual({
    allowed: false,
    reason: 'not_configured',
  });
  expect(root).not.toHaveBeenCalled();
});
it('uses exactly the borrowed client and keeps denials authoritative', async () => {
  const tx = {} as import('@/server/db').DrizzleDBOrTx;
  const root = vi.fn(async () => ({ allowed: true as const }));
  const borrowed = vi.fn(async () => ({
    allowed: false as const,
    reason: 'region_blocked' as const,
  }));
  setAdultAccessPolicy(root, borrowed);
  await expect(requireAdultAccess(scope, tx)).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'This content is not available in your region',
  });
  expect(borrowed).toHaveBeenCalledWith(tx, scope);
  expect(root).not.toHaveBeenCalled();
});
it('refuses an async grant if its policy is replaced while awaiting it', async () => {
  let finish: (value: { allowed: true }) => void = () => {};
  const gate = new Promise<{ allowed: true }>((resolve) => {
    finish = resolve;
  });
  setAdultAccessPolicy(async () => gate);
  const pending = checkAdultAccess(scope);
  setAdultAccessPolicy(async () => ({
    allowed: false,
    reason: 'region_blocked',
  }));
  finish({ allowed: true });
  expect(await pending).toEqual({ allowed: false, reason: 'not_configured' });
});
