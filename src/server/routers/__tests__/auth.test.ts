import { authRouter } from '../auth';
import { createMockDb } from './test-helpers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { anonymizeUser } from '@/core/lib/analytics/gdpr';
import { registerHook } from '@/core/lib/module/module-hooks';
import { auth } from '@/lib/auth';
import { asMock } from '@/test-utils';

// The disposable database suite exercises the real write fence.
vi.mock('@/core/lib/analytics/user-write-fence', () => ({
  withUserWrite: (
    db: ReturnType<typeof createMockDb>,
    _owner: string,
    run: (tx: ReturnType<typeof createMockDb>) => Promise<unknown>
  ) => db.transaction(run),
}));
// Mock dependencies
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: vi.fn().mockResolvedValue(null),
      changePassword: vi.fn().mockResolvedValue(undefined),
    },
  },
}));

vi.mock('@/core/lib/infra/redis', () => ({
  getRedis: vi.fn().mockReturnValue(null),
}));

vi.mock('@/core/lib/api/trpc-rate-limit', () => ({
  applyRateLimit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/core/lib/infra/audit', () => ({
  logAudit: vi.fn(),
}));

vi.mock('@/core/lib/analytics/gdpr', () => ({
  anonymizeUser: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/core/policy', () => ({
  Policy: {
    for: vi.fn().mockReturnValue({
      canAccessAdmin: vi.fn().mockReturnValue(false),
    }),
  },
  Role: {
    USER: 'user',
    EDITOR: 'editor',
    ADMIN: 'admin',
    SUPERADMIN: 'superadmin',
  },
}));

vi.mock('@/lib/env', () => ({
  env: {
    DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
    BETTER_AUTH_SECRET: 'test-secret',
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    DEEPL_API_KEY: '',
  },
}));

// Auth tests use role:'user' and email:'test@test.com' — differs from the
// shared createMockCtx default (editor/editor@test.com). Keep a local version
// that preserves the auth-specific session shape.
function createMockCtx(overrides: Record<string, unknown> = {}) {
  return {
    session: {
      session: { id: 'current-sess', token: 'token123', userId: 'user-1' },
      user: { id: 'user-1', email: 'test@test.com', role: 'user' },
    },
    db: createMockDb(),
    headers: new Headers(),
    activeOrganizationId: null,
    ...overrides,
  };
}

describe('authRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getSession', () => {
    it('returns the session from context', async () => {
      const ctx = createMockCtx();
      const caller = authRouter.createCaller(ctx as never);
      const result = await caller.getSession();

      expect(result?.user).toEqual(ctx.session.user);
      expect(result?.session).not.toHaveProperty('token');
    });

    it('returns null when no session', async () => {
      const ctx = createMockCtx({ session: null });
      const caller = authRouter.createCaller(ctx as never);
      const result = await caller.getSession();

      expect(result).toBeNull();
    });
  });

  describe('me', () => {
    it('returns the current user', async () => {
      const ctx = createMockCtx();
      const caller = authRouter.createCaller(ctx as never);
      const result = await caller.me();

      expect(result).toEqual({
        id: 'user-1',
        email: 'test@test.com',
        role: 'user',
      });
    });
  });

  describe('updateProfile', () => {
    it('updates the user name', async () => {
      const ctx = createMockCtx();
      const caller = authRouter.createCaller(ctx as never);
      ctx.db._chains.select.limit.mockReturnValue({
        for: vi.fn().mockResolvedValue([{ id: 'current-sess' }]),
      });
      const result = await caller.updateProfile({
        browserId: 'current-sess',
        name: 'New Name',
      });

      expect(result).toEqual({ success: true });
      expect(ctx.db.update).toHaveBeenCalled();
      expect(ctx.db._chains.update.set).toHaveBeenCalledWith({
        name: 'New Name',
        updatedAt: expect.any(Date),
      });
    });

    it('rejects empty name', async () => {
      const ctx = createMockCtx();
      const caller = authRouter.createCaller(ctx as never);

      await expect(
        caller.updateProfile({ browserId: 'current-sess', name: '' })
      ).rejects.toThrow();
    });
  });

  describe('changePassword', () => {
    it('calls auth.api.changePassword on success', async () => {
      const ctx = createMockCtx();
      const caller = authRouter.createCaller(ctx as never);
      const result = await caller.changePassword({
        browserId: 'current-sess',
        currentPassword: 'old-pass',
        newPassword: 'new-password-123',
      });

      expect(result).toEqual({ success: true });
      expect(auth.api.changePassword).toHaveBeenCalledWith({
        headers: ctx.headers,
        body: {
          currentPassword: 'old-pass',
          newPassword: 'new-password-123',
        },
      });
    });

    it('throws BAD_REQUEST when auth.api.changePassword fails', async () => {
      asMock(auth.api.changePassword).mockRejectedValue(
        new Error('Wrong password')
      );
      const ctx = createMockCtx();
      const caller = authRouter.createCaller(ctx as never);

      await expect(
        caller.changePassword({
          browserId: 'current-sess',
          currentPassword: 'wrong-pass',
          newPassword: 'new-password-123',
        })
      ).rejects.toThrow('Current password is incorrect');
    });

    it('rejects password shorter than 6 characters', async () => {
      const ctx = createMockCtx();
      const caller = authRouter.createCaller(ctx as never);

      await expect(
        caller.changePassword({
          browserId: 'current-sess',
          currentPassword: 'old-pass',
          newPassword: '12345',
        })
      ).rejects.toThrow();
    });
  });

  describe('deleteAccount', () => {
    it('rejects a stale profile or account deletion before starting erasure', async () => {
      const ctx = createMockCtx(),
        caller = authRouter.createCaller(ctx as never);
      await expect(
        caller.deleteAccount({ browserId: 'prior' })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(
        caller.updateProfile({ name: 'Other', browserId: 'prior' })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(anonymizeUser).not.toHaveBeenCalled();
      expect(ctx.db.update).not.toHaveBeenCalled();
    });
    it('anonymizes regular user account', async () => {
      const ctx = createMockCtx();
      asMock(anonymizeUser).mockResolvedValue(undefined);

      const caller = authRouter.createCaller(ctx as never);
      const result = await caller.deleteAccount({ browserId: 'current-sess' });

      expect(result).toEqual({ success: true });
      expect(anonymizeUser).toHaveBeenCalledWith(
        ctx.db,
        'user-1',
        undefined,
        'full',
        expect.any(Function)
      );
    });

    it('prevents staff accounts from self-deleting (refusal passes through with its code)', async () => {
      const { TRPCError } = await import('@trpc/server');
      const ctx = createMockCtx();
      asMock(anonymizeUser).mockRejectedValue(
        new TRPCError({
          code: 'FORBIDDEN',
          message: 'Cannot anonymize a staff account',
        })
      );

      const caller = authRouter.createCaller(ctx as never);

      await expect(
        caller.deleteAccount({ browserId: 'current-sess' })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Cannot anonymize a staff account',
      });
    });

    it('throws NOT_FOUND when user does not exist', async () => {
      const { TRPCError } = await import('@trpc/server');
      const ctx = createMockCtx();
      asMock(anonymizeUser).mockRejectedValue(
        new TRPCError({ code: 'NOT_FOUND', message: 'User not found' })
      );

      const caller = authRouter.createCaller(ctx as never);

      await expect(
        caller.deleteAccount({ browserId: 'current-sess' })
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('does not leak infrastructure error messages to the client', async () => {
      const ctx = createMockCtx();
      asMock(anonymizeUser).mockRejectedValue(
        new Error('connect ECONNREFUSED 10.0.0.5:5432 (user=indigo)')
      );

      const caller = authRouter.createCaller(ctx as never);

      await expect(
        caller.deleteAccount({ browserId: 'current-sess' })
      ).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Account deletion failed',
      });
    });

    it('stays available to banned users (GDPR erasure survives a ban)', async () => {
      const ctx = createMockCtx({
        session: {
          session: { id: 'current-sess', userId: 'user-1', token: 'token123' },
          user: {
            id: 'user-1',
            email: 'test@test.com',
            role: 'user',
            banned: true,
            emailVerified: true,
            createdAt: new Date().toISOString(),
          },
        },
      });
      asMock(anonymizeUser).mockResolvedValue(undefined);

      const caller = authRouter.createCaller(ctx as never);

      await expect(
        caller.deleteAccount({ browserId: 'current-sess' })
      ).resolves.toEqual({ success: true });
      expect(anonymizeUser).toHaveBeenCalledWith(
        ctx.db,
        'user-1',
        undefined,
        'full',
        expect.any(Function)
      );
      // Sanity: the regular protected gate still refuses the same session.
      await expect(
        caller.updateProfile({ browserId: 'current-sess', name: 'x' })
      ).rejects.toThrow('Your account has been suspended');
    });
  });

  describe('activeSessions', () => {
    it('returns list of user sessions', async () => {
      const ctx = createMockCtx();
      const sessions = [
        {
          id: 'sess-1',
          ipAddress: '1.2.3.4',
          userAgent: 'Chrome',
          createdAt: new Date(),
        },
        {
          id: 'sess-2',
          ipAddress: '5.6.7.8',
          userAgent: 'Firefox',
          createdAt: new Date(),
        },
      ];
      ctx.db._chains.select.limit.mockResolvedValue(sessions);

      const caller = authRouter.createCaller(ctx as never);
      const result = await caller.activeSessions({ browserId: 'current-sess' });

      expect(result).toHaveLength(2);
      expect(result[0]).toHaveProperty('id', 'sess-1');
      expect(result[0]).toHaveProperty('ipAddress', '1.2.3.4');
    });
  });

  describe('browser revocation', () => {
    function fixture(removed: string[], live = true) {
      const ctx = createMockCtx();
      const lock = vi
        .fn()
        .mockResolvedValue(live ? [{ id: 'current-sess' }] : []);
      ctx.db._chains.select.limit.mockReturnValue({ for: lock });
      const returning = vi
        .fn()
        .mockResolvedValue(removed.map((id) => ({ id })));
      ctx.db._chains.delete.where.mockReturnValue({ returning });
      return { ctx, caller: authRouter.createCaller(ctx as never), returning };
    }
    it('refuses stale settings requests before reading data, changing a password or ending sessions', async () => {
      const { ctx, caller } = fixture([]);
      const stale = { browserId: 'old-session' };
      const changed = auth.api.changePassword;
      vi.mocked(changed).mockClear();
      await expect(caller.activeSessions(stale)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      await expect(caller.revokeAllSessions(stale)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      await expect(
        caller.revokeSession({ ...stale, sessionId: 'other' })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(
        caller.changePassword({
          ...stale,
          currentPassword: 'before1',
          newPassword: 'after12',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(changed).not.toHaveBeenCalled();
      expect(ctx.db.delete).not.toHaveBeenCalled();
      expect(ctx.db.select).not.toHaveBeenCalled();
    });
    it('requires the displayed browser before reading sessions or accepting security changes', async () => {
      const { ctx, caller } = fixture([]);
      const input = {
        browserId: 'current-sess',
        sessionId: 'other',
        currentPassword: 'old-pass',
        newPassword: 'new-password-123',
      };
      Reflect.deleteProperty(input, 'browserId');
      vi.mocked(auth.api.changePassword).mockClear();
      for (const call of [
        () => caller.activeSessions(input),
        () => caller.revokeAllSessions(input),
        () => caller.revokeSession(input),
        () => caller.changePassword(input),
      ]) {
        await expect(call()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      expect(auth.api.changePassword).not.toHaveBeenCalled();
      expect(ctx.db.delete).not.toHaveBeenCalled();
      expect(ctx.db.select).not.toHaveBeenCalled();
    });
    it('requires a live current session even when ending all other sessions', async () => {
      const { ctx, caller } = fixture([], false);
      await expect(
        caller.revokeAllSessions({ browserId: 'current-sess' })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(ctx.db.delete).not.toHaveBeenCalled();
    });
    it('never falls back to deleting every session for a missing token', async () => {
      const { ctx, caller } = fixture([]);
      ctx.session.session.token = '';
      await expect(
        caller.revokeAllSessions({ browserId: 'current-sess' })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(ctx.db.delete).not.toHaveBeenCalled();
    });
    it('refuses to revoke this browser through the other-device operation', async () => {
      const { ctx, caller } = fixture([]);
      await expect(
        caller.revokeSession({
          browserId: 'current-sess',
          sessionId: 'current-sess',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(ctx.db.delete).not.toHaveBeenCalled();
    });
    it('treats a missing, expired or foreign target as absent', async () => {
      await expect(
        fixture([]).caller.revokeSession({
          browserId: 'current-sess',
          sessionId: 'other',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    it('accepts a single confirmed removal and an empty bulk removal', async () => {
      expect(
        await fixture(['other']).caller.revokeSession({
          browserId: 'current-sess',
          sessionId: 'other',
        })
      ).toEqual({ success: true });
      expect(
        await fixture([]).caller.revokeAllSessions({
          browserId: 'current-sess',
        })
      ).toEqual({
        success: true,
      });
    });
  });
});

it('acknowledges attribution only after the current account has a successful capture handler', async () => {
  const headers = new Headers({
    cookie:
      'indigo-consent=' +
      encodeURIComponent(
        JSON.stringify({
          v: 1,
          policyVersion: '1',
          categories: ['necessary', 'analytics', 'marketing'],
          state: { necessary: true, analytics: false, marketing: true },
          consentedAt: new Date().toISOString(),
        })
      ),
  });
  const caller = authRouter.createCaller(createMockCtx({ headers }) as never);
  const input = { owner: 'user-1', utmSource: 'first' };
  expect(await caller.captureAttribution(input)).toEqual({ success: false });
  const capture = vi
    .fn()
    .mockRejectedValueOnce(Error('private storage detail'))
    .mockResolvedValue(undefined);
  const remove = registerHook('attribution.capture', capture, {
    id: 'test.attribution',
  });
  try {
    await expect(
      caller.captureAttribution({ ...input, owner: 'foreign' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const noOwner = { utmSource: 'first' };
    await expect(
      caller.captureAttribution({ ...noOwner, owner: '' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    for (const change of [
      {},
      {
        headers: new Headers({
          ...Object.fromEntries(headers),
          authorization: 'Bearer synthetic',
        }),
      },
      {
        headers: new Headers({
          ...Object.fromEntries(headers),
          'x-api-key': 'synthetic',
        }),
      },
      {
        headers,
        session: {
          user: { id: input.owner },
          session: {
            id: 's',
            token: 't',
            userId: input.owner,
            impersonatedBy: 'staff',
          },
        },
      },
    ]) {
      const other = authRouter.createCaller(createMockCtx(change) as never);
      await expect(other.captureAttribution(input)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
    expect(capture).not.toHaveBeenCalled();
    await expect(caller.captureAttribution(input)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Attribution unavailable',
    });
    expect(await caller.captureAttribution(input)).toEqual({ success: true });
    expect(capture).toHaveBeenLastCalledWith(
      'user-1',
      { utmSource: 'first' },
      { sessionId: 'current-sess', activeOrganizationId: null }
    );
  } finally {
    remove();
  }
});
