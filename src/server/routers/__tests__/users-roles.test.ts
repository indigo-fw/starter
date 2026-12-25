import { usersRouter } from '../users';
import { createMockCtx } from './test-helpers';
import { expect, it, vi } from 'vitest';

import { Role, type UserRole } from '@/core/policy';

vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/core/lib/api/trpc-rate-limit', () => ({ applyRateLimit: vi.fn() }));
vi.mock('@/core/lib/infra/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/core/lib/infra/redis', () => ({ getRedis: () => null }));
vi.mock('@/core/lib/auth/session-policy', () => ({
  requireRecentSession: vi.fn(),
}));

function staff(role: UserRole, target: UserRole) {
  const ctx = createMockCtx({
    session: {
      user: { id: 'staff', role },
      session: { id: 'browser', userId: 'staff' },
    },
  });
  ctx.db._chains.select.limit.mockResolvedValue([{ role: target }]);
  return { ctx, users: usersRouter.createCaller(ctx as never) };
}

it('lets a moderator block members but never staff', async () => {
  const member = staff(Role.MODERATOR, Role.USER);
  await expect(
    member.users.ban({ id: 'member', reason: 'Spam' })
  ).resolves.toEqual({ success: true });
  for (const target of [Role.SUPPORT, Role.EDITOR, Role.ADMIN]) {
    const { ctx, users } = staff(Role.MODERATOR, target);
    await expect(
      users.ban({ id: 'colleague', reason: 'Spam' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(ctx.db.update).not.toHaveBeenCalled();
  }
});

it('never lets a moderator hand out a role', async () => {
  const { ctx, users } = staff(Role.MODERATOR, Role.USER);
  await expect(
    users.update({ id: 'member', role: Role.MODERATOR })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(ctx.db.update).not.toHaveBeenCalled();
});

it('leaves the erasure of an account to those who manage roles', async () => {
  const { ctx, users } = staff(Role.MODERATOR, Role.USER);
  await expect(
    users.gdprAnonymize({ id: crypto.randomUUID(), browserId: 'browser' })
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'Ask an administrator to erase this account.',
  });
  expect(ctx.db.select).not.toHaveBeenCalled();
});

it('keeps accounts closed to support and billing staff', async () => {
  for (const role of [Role.SUPPORT, Role.BILLING_MANAGER]) {
    const { ctx, users } = staff(role, Role.USER);
    await expect(
      users.ban({ id: 'member', reason: 'Spam' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(ctx.db.update).not.toHaveBeenCalled();
  }
});
