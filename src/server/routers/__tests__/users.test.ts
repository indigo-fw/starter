import { usersRouter } from '../users';
import { createMockCtx } from './test-helpers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchOrNotFound } from '@/core/crud/admin-crud';
import { anonymizeUser } from '@/core/lib/analytics/gdpr';
import { invalidateUserSessions } from '@/core/lib/auth/session-invalidation';
import { requireRecentSession } from '@/core/lib/auth/session-policy';
import { logAudit } from '@/core/lib/infra/audit';
import { clearHooks, registerHook } from '@/core/lib/module/module-hooks';
import { isSuperAdmin } from '@/core/policy';
// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { asMock } from '@/test-utils';

// ---------------------------------------------------------------------------
// Mock ALL external dependencies BEFORE imports
// ---------------------------------------------------------------------------

vi.mock('@/core/lib/auth/session-policy', () => ({
  requireRecentSession: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: vi.fn().mockResolvedValue(null),
    },
  },
}));

vi.mock('@/core/lib/infra/redis', () => ({
  getRedis: vi.fn().mockReturnValue(null),
}));

vi.mock('@/core/lib/api/trpc-rate-limit', () => ({
  applyRateLimit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/core/policy', () => ({
  Policy: {
    for: vi.fn().mockReturnValue({
      canAccessAdmin: vi.fn().mockReturnValue(true),
      can: vi.fn().mockReturnValue(true),
    }),
  },
  Role: {
    USER: 'user',
    EDITOR: 'editor',
    ADMIN: 'admin',
    SUPERADMIN: 'superadmin',
  },
  ROLES: ['user', 'editor', 'admin', 'superadmin'],
  isSuperAdmin: vi.fn(
    (role: string | null | undefined) => role === 'superadmin'
  ),
}));

vi.mock('@/core/crud/admin-crud', () => ({
  buildAdminList: vi.fn().mockResolvedValue({
    results: [],
    total: 0,
    page: 1,
    pageSize: 20,
    totalPages: 0,
  }),
  buildStatusCounts: vi.fn().mockResolvedValue({
    all: 0,
    published: 0,
    draft: 0,
    scheduled: 0,
    trashed: 0,
  }),
  ensureSlugUnique: vi.fn().mockResolvedValue(undefined),
  softDelete: vi.fn().mockResolvedValue(undefined),
  softRestore: vi.fn().mockResolvedValue(undefined),
  permanentDelete: vi.fn().mockResolvedValue(undefined),
  fetchOrNotFound: vi.fn(),
  updateContentStatus: vi.fn().mockResolvedValue(undefined),
  generateCopySlug: vi.fn().mockResolvedValue('slug-copy'),
  getTranslationSiblings: vi.fn().mockResolvedValue([]),
  serializeExport: vi
    .fn()
    .mockReturnValue({ data: '[]', contentType: 'application/json' }),
  prepareTranslationCopy: vi.fn().mockResolvedValue({
    slug: 'slug-en',
    translationGroup: 'group-1',
    previewToken: 'tok',
  }),
  parsePagination: vi
    .fn()
    .mockImplementation((input: { page?: number; pageSize?: number }) => {
      const page = input.page ?? 1;
      const pageSize = input.pageSize ?? 100;
      return { page, pageSize, offset: (page - 1) * pageSize };
    }),
  paginatedResult: vi
    .fn()
    .mockImplementation(
      (items: unknown[], total: number, page: number, pageSize: number) => ({
        results: items,
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
      })
    ),
}));

vi.mock('@/core/lib/analytics/gdpr', () => ({
  anonymizeUser: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/core/lib/infra/audit', () => ({
  logAudit: vi.fn(),
}));

vi.mock('@/core/lib/auth/session-invalidation', () => ({
  invalidateUserSessions: vi.fn(),
  isSessionInvalidated: vi.fn().mockReturnValue(false),
}));

vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: vi.fn().mockReturnValue({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('@/server/db/schema', () => ({
  user: {
    id: 'user.id',
    name: 'user.name',
    email: 'user.email',
    role: 'user.role',
    banned: 'user.banned',
    banReason: 'user.ban_reason',
    banExpires: 'user.ban_expires',
    image: 'user.image',
    createdAt: 'user.created_at',
    updatedAt: 'user.updated_at',
  },
  session: {
    id: 'session.id',
    userId: 'session.user_id',
    ipAddress: 'session.ip_address',
    userAgent: 'session.user_agent',
    createdAt: 'session.created_at',
    expiresAt: 'session.expires_at',
  },
  cmsUserPreferences: {
    userId: 'cms_user_preferences.user_id',
    data: 'cms_user_preferences.data',
    updatedAt: 'cms_user_preferences.updated_at',
  },
}));

vi.mock('@/lib/env', () => ({
  env: {
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  },
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const MOCK_USER = {
  id: 'a1a1a1a1-b2b2-4c3c-8d4d-e5e5e5e5e5e5',
  name: 'Alice Smith',
  email: 'alice@example.com',
  role: 'editor',
  banned: false,
  banReason: null,
  createdAt: new Date('2025-01-01'),
  image: null,
};

const ADMIN_USER_ID = 'f1f1f1f1-a2a2-4b3b-9c4c-d5d5d5d5d5d5';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('usersRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: isSuperAdmin returns false for non-superadmin
    asMock(isSuperAdmin).mockImplementation(
      (role: unknown) => role === 'superadmin'
    );
  });

  // =========================================================================
  // list
  // =========================================================================
  describe('list', () => {
    it('returns paginated user list with defaults', async () => {
      createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });

      // list uses two concurrent selects (items + count); use a custom dual-select db
      const itemsLimitMock = vi.fn().mockResolvedValue([MOCK_USER]);
      const itemsOffsetMock = vi
        .fn()
        .mockReturnValue({ limit: itemsLimitMock });
      const itemsOrderByMock = vi
        .fn()
        .mockReturnValue({ offset: itemsOffsetMock });
      const itemsWhereMock = vi
        .fn()
        .mockReturnValue({ orderBy: itemsOrderByMock });
      const itemsFromMock = vi.fn().mockReturnValue({ where: itemsWhereMock });

      const countWhereMock = vi.fn().mockResolvedValue([{ count: 1 }]);
      const countFromMock = vi.fn().mockReturnValue({ where: countWhereMock });

      let selectCall = 0;
      const selectMock = vi.fn().mockImplementation(() => {
        selectCall++;
        return selectCall % 2 === 1
          ? { from: itemsFromMock }
          : { from: countFromMock };
      });

      const db = {
        select: selectMock,
        insert: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      };
      const adminCtx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
        db,
      });

      const caller = usersRouter.createCaller(adminCtx as never);
      const result = await caller.list({});

      expect(result.results).toHaveLength(1);
      expect(result.results[0]).toMatchObject({ email: 'alice@example.com' });
      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(20);
      expect(result.activity).toBeUndefined();
      const at = new Date('2026-02-02T13:00:00Z');
      const contribute = vi.fn();
      try {
        registerHook('user.list.activity', async (viewer, ids, activity) => {
          contribute(viewer, ids);
          activity.lastMessageAt = new Map([
            [MOCK_USER.id, at],
            ['outside-page', at],
          ]);
        });
        const run = (impersonatedBy?: string) =>
          usersRouter
            .createCaller({
              ...adminCtx,
              headers: new Headers(),
              session: {
                ...adminCtx.session,
                session: { id: 'local-session', impersonatedBy },
              },
            } as never)
            .list({});
        expect((await run('staff')).activity).toBeUndefined();
        expect((await run()).activity).toEqual([
          { id: MOCK_USER.id, lastMessageAt: at },
        ]);
        expect(contribute).toHaveBeenCalledTimes(1);
        expect(contribute).toHaveBeenCalledWith(
          expect.objectContaining({
            session: {
              user: { id: ADMIN_USER_ID, role: 'admin' },
              session: { id: 'local-session' },
            },
          }),
          [MOCK_USER.id]
        );
        clearHooks('user.list.activity');
        registerHook('user.list.activity', async () => {
          throw new Error('Review unavailable');
        });
        expect((await run()).activity).toBeUndefined();
      } finally {
        clearHooks('user.list.activity');
      }
    });

    it('passes search and role filters to the query', async () => {
      // Verify that both select chains are called (we check the selects are called at all)
      const itemsLimitMock = vi.fn().mockResolvedValue([]);
      const itemsOffsetMock = vi
        .fn()
        .mockReturnValue({ limit: itemsLimitMock });
      const itemsOrderByMock = vi
        .fn()
        .mockReturnValue({ offset: itemsOffsetMock });
      const itemsWhereMock = vi
        .fn()
        .mockReturnValue({ orderBy: itemsOrderByMock });
      const itemsFromMock = vi.fn().mockReturnValue({ where: itemsWhereMock });

      const countWhereMock = vi.fn().mockResolvedValue([{ count: 0 }]);
      const countFromMock = vi.fn().mockReturnValue({ where: countWhereMock });

      let selectCall = 0;
      const selectMock = vi.fn().mockImplementation(() => {
        selectCall++;
        return selectCall % 2 === 1
          ? { from: itemsFromMock }
          : { from: countFromMock };
      });

      const db = {
        select: selectMock,
        insert: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      };
      const ctx = createMockCtx({ db });

      const caller = usersRouter.createCaller(ctx as never);
      const result = await caller.list({
        search: 'alice',
        role: 'editor',
        page: 1,
        pageSize: 10,
      });

      // Both select chains were called
      expect(selectMock).toHaveBeenCalledTimes(2);
      expect(result.results).toHaveLength(0);
    });

    it('rejects pageSize > 100', async () => {
      const ctx = createMockCtx();
      const caller = usersRouter.createCaller(ctx as never);

      await expect(caller.list({ pageSize: 101 })).rejects.toThrow();
    });
  });

  // =========================================================================
  // get
  // =========================================================================
  describe('get', () => {
    it('returns the user when found', async () => {
      asMock(fetchOrNotFound).mockResolvedValue(MOCK_USER);

      const ctx = createMockCtx();
      const caller = usersRouter.createCaller(ctx as never);
      const result = await caller.get({ id: MOCK_USER.id });

      expect(result).toMatchObject({
        email: 'alice@example.com',
        role: 'editor',
      });
      expect(fetchOrNotFound).toHaveBeenCalledWith(
        ctx.db,
        expect.anything(),
        MOCK_USER.id,
        'User'
      );
    });

    it('propagates NOT_FOUND from fetchOrNotFound', async () => {
      const { TRPCError } = await import('@trpc/server');
      asMock(fetchOrNotFound).mockRejectedValue(
        new TRPCError({ code: 'NOT_FOUND', message: 'User not found' })
      );

      const ctx = createMockCtx();
      const caller = usersRouter.createCaller(ctx as never);

      await expect(
        caller.get({ id: 'f0f0f0f0-a1a1-4b2b-9c3c-d4d4d4d4d4d4' })
      ).rejects.toThrow('User not found');
    });
  });

  // =========================================================================
  // updateRole
  // =========================================================================
  describe('updateRole', () => {
    it('allows admin to promote editor to admin', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      // Target user is editor
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'editor' }]);

      const caller = usersRouter.createCaller(ctx as never);
      const result = await caller.updateRole({
        id: MOCK_USER.id,
        role: 'admin',
      });

      expect(result).toEqual({ success: true });
      expect(ctx.db.update).toHaveBeenCalled();
    });

    it('voids the cookie-cached sessions so the new role bites immediately', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'admin' }]);

      const caller = usersRouter.createCaller(ctx as never);
      await caller.updateRole({ id: MOCK_USER.id, role: 'user' });

      expect(invalidateUserSessions).toHaveBeenCalledWith(MOCK_USER.id);
    });

    it('throws NOT_FOUND when target user does not exist', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      ctx.db._chains.select.limit.mockResolvedValue([]);

      const caller = usersRouter.createCaller(ctx as never);

      await expect(
        caller.updateRole({ id: 'missing-id', role: 'editor' })
      ).rejects.toThrow('User not found');
      expect(invalidateUserSessions).not.toHaveBeenCalled();
    });

    it('throws FORBIDDEN when non-superadmin tries to promote to superadmin', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      // Target is an editor; actor is admin (not superadmin)
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'editor' }]);
      asMock(isSuperAdmin).mockReturnValue(false);

      const caller = usersRouter.createCaller(ctx as never);

      await expect(
        caller.updateRole({ id: MOCK_USER.id, role: 'superadmin' })
      ).rejects.toThrow(
        'Only superadmin can promote to or demote from superadmin'
      );
    });

    it('throws FORBIDDEN when non-superadmin tries to demote a superadmin', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      // Target is currently superadmin
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'superadmin' }]);
      asMock(isSuperAdmin).mockReturnValue(false);

      const caller = usersRouter.createCaller(ctx as never);

      await expect(
        caller.updateRole({ id: MOCK_USER.id, role: 'admin' })
      ).rejects.toThrow(
        'Only superadmin can promote to or demote from superadmin'
      );
    });

    it('allows superadmin to promote user to superadmin', async () => {
      const superadminId = 's1s1s1s1-a2a2-4b3b-9c4c-d5d5d5d5d5d5';
      const ctx = createMockCtx({
        session: {
          user: {
            id: superadminId,
            email: 'super@test.com',
            role: 'superadmin',
          },
        },
      });
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'admin' }]);
      asMock(isSuperAdmin).mockReturnValue(true);

      const caller = usersRouter.createCaller(ctx as never);
      const result = await caller.updateRole({
        id: MOCK_USER.id,
        role: 'superadmin',
      });

      expect(result).toEqual({ success: true });
      expect(ctx.db.update).toHaveBeenCalled();
    });

    it('logs an audit entry after successful role change', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'editor' }]);

      const caller = usersRouter.createCaller(ctx as never);
      await caller.updateRole({ id: MOCK_USER.id, role: 'admin' });

      expect(logAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: ADMIN_USER_ID,
          action: 'user.updateRole',
          entityType: 'user',
          entityId: MOCK_USER.id,
          metadata: { from: 'editor', to: 'admin' },
        })
      );
    });

    it('rejects invalid role values', async () => {
      const ctx = createMockCtx();
      const caller = usersRouter.createCaller(ctx as never);

      await expect(
        caller.updateRole({ id: MOCK_USER.id, role: 'god' as never })
      ).rejects.toThrow();
    });
  });

  // =========================================================================
  // ban / unban
  // =========================================================================
  describe('ban', () => {
    it('bans a non-superadmin user and returns success', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'editor' }]);
      asMock(isSuperAdmin).mockReturnValue(false);

      const caller = usersRouter.createCaller(ctx as never);
      const result = await caller.ban({ id: MOCK_USER.id, reason: 'Spam' });

      expect(result).toEqual({ success: true });
      expect(ctx.db.update).toHaveBeenCalled();
    });

    it('refuses a ban without a reason', async () => {
      const ctx = createMockCtx();
      const caller = usersRouter.createCaller(ctx as never);
      await expect(
        caller.ban({ id: MOCK_USER.id, reason: '  ' })
      ).rejects.toThrow();
      expect(ctx.db.update).not.toHaveBeenCalled();
    });

    it('throws FORBIDDEN when trying to ban a superadmin', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'superadmin' }]);
      asMock(isSuperAdmin).mockReturnValue(true);

      const caller = usersRouter.createCaller(ctx as never);

      await expect(
        caller.ban({ id: MOCK_USER.id, reason: 'Spam' })
      ).rejects.toThrow('Cannot ban a superadmin');
    });

    it('throws NOT_FOUND when target user does not exist', async () => {
      const ctx = createMockCtx();
      ctx.db._chains.select.limit.mockResolvedValue([]);

      const caller = usersRouter.createCaller(ctx as never);

      await expect(
        caller.ban({ id: 'missing-id', reason: 'Spam' })
      ).rejects.toThrow('User not found');
    });
  });

  describe('unban', () => {
    it('unbans a user and returns success', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });

      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'user' }]);

      const caller = usersRouter.createCaller(ctx as never);
      const result = await caller.unban({ id: MOCK_USER.id });

      expect(result).toEqual({ success: true });
      expect(ctx.db.update).toHaveBeenCalled();
      expect(logAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'user.unban',
          entityId: MOCK_USER.id,
        })
      );
    });
  });

  // =========================================================================
  // gdprAnonymize
  // =========================================================================
  describe('gdprAnonymize', () => {
    it.each([
      'switched',
      'impersonated',
      'key',
      'authorization',
      'missing-token',
    ])('stops %s staff deletion before preparing any data', async (reason) => {
      const ctx = createMockCtx({
        headers: new Headers(
          reason === 'key'
            ? { 'x-api-key': 'fixture' }
            : reason === 'authorization'
              ? { authorization: 'fixture' }
              : {}
        ),
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
          session: {
            id: 'review-session',
            userId: ADMIN_USER_ID,
            token: reason === 'missing-token' ? '' : 'operator-token',
            impersonatedBy: reason === 'impersonated' ? MOCK_USER.id : null,
          },
        },
      });
      const caller = usersRouter.createCaller(
        ctx as unknown as Parameters<typeof usersRouter.createCaller>[0]
      );
      await expect(
        caller.gdprAnonymize({
          id: MOCK_USER.id,
          browserId: reason === 'switched' ? 'previous' : 'review-session',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(
        caller.pendingErasures({
          browserId: reason === 'switched' ? 'previous' : 'review-session',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(anonymizeUser).not.toHaveBeenCalled();
    });

    it('calls anonymizeUser with full mode by default', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
          session: {
            id: 'review-session',
            userId: ADMIN_USER_ID,
            token: 'operator-token',
          },
        },
      });

      const caller = usersRouter.createCaller(ctx as never);
      const result = await caller.gdprAnonymize({
        browserId: 'review-session',
        id: MOCK_USER.id,
        mode: 'full',
      });

      expect(result).toEqual({ success: true });
      expect(anonymizeUser).toHaveBeenCalledWith(
        ctx.db,
        MOCK_USER.id,
        ADMIN_USER_ID,
        'full',
        {
          id: 'review-session',
          userId: ADMIN_USER_ID,
          token: 'operator-token',
          resume: false,
        }
      );
    });

    it('calls anonymizeUser with pseudonymize mode', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
          session: {
            id: 'review-session',
            userId: ADMIN_USER_ID,
            token: 'operator-token',
          },
        },
      });

      const caller = usersRouter.createCaller(ctx as never);
      await caller.gdprAnonymize({
        browserId: 'review-session',
        id: MOCK_USER.id,
        mode: 'pseudonymize',
      });

      expect(anonymizeUser).toHaveBeenCalledWith(
        ctx.db,
        MOCK_USER.id,
        ADMIN_USER_ID,
        'pseudonymize',
        {
          id: 'review-session',
          userId: ADMIN_USER_ID,
          token: 'operator-token',
          resume: false,
        }
      );
    });

    it('passes anonymizeUser refusals (TRPCError) through with their code', async () => {
      const { TRPCError } = await import('@trpc/server');
      asMock(anonymizeUser).mockRejectedValue(
        new TRPCError({
          code: 'FORBIDDEN',
          message: 'Cannot anonymize a staff account',
        })
      );

      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
          session: {
            id: 'review-session',
            userId: ADMIN_USER_ID,
            token: 'operator-token',
          },
        },
      });

      const caller = usersRouter.createCaller(ctx as never);

      await expect(
        caller.gdprAnonymize({
          browserId: 'review-session',
          id: MOCK_USER.id,
          mode: 'full',
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Cannot anonymize a staff account',
      });
    });

    it('hides unexpected failures behind a generic INTERNAL_SERVER_ERROR', async () => {
      asMock(anonymizeUser).mockRejectedValue(
        new Error('connect ECONNREFUSED 10.0.0.5:5432 (user=indigo)')
      );

      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
          session: {
            id: 'review-session',
            userId: ADMIN_USER_ID,
            token: 'operator-token',
          },
        },
      });

      const caller = usersRouter.createCaller(ctx as never);

      await expect(
        caller.gdprAnonymize({
          browserId: 'review-session',
          id: MOCK_USER.id,
          mode: 'full',
        })
      ).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Anonymization failed',
      });
    });
  });

  // =========================================================================
  // update
  // =========================================================================
  describe('update', () => {
    it('requires recent operator verification before either role mutation or an email edit', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
          session: { id: 'operator-session' },
        },
      });
      ctx.db._chains.select.limit.mockResolvedValue([
        { role: 'editor', email: 'same@example.test' },
      ]);
      const caller = usersRouter.createCaller(
        ctx as unknown as Parameters<typeof usersRouter.createCaller>[0]
      );
      for (const mutate of [
        () => caller.update({ id: MOCK_USER.id, role: 'user' }),
        () => caller.updateRole({ id: MOCK_USER.id, role: 'user' }),
        () =>
          caller.update({ id: MOCK_USER.id, email: 'changed@example.test' }),
      ]) {
        vi.mocked(requireRecentSession).mockRejectedValueOnce(
          new Error('Verification required')
        );
        await expect(mutate()).rejects.toThrow('Verification required');
        expect(requireRecentSession).toHaveBeenLastCalledWith(
          ADMIN_USER_ID,
          'operator-session'
        );
        expect(ctx.db.update).not.toHaveBeenCalled();
      }
    });
    it('rejects a stale role or email without auditing a successful change', async () => {
      const ctx = createMockCtx();
      ctx.db._chains.select.limit.mockResolvedValue([
        { role: 'editor', email: 'same@example.test' },
      ]);
      ctx.db._chains.update.where.mockReturnValue({
        returning: vi.fn().mockResolvedValue([]),
      });
      const caller = usersRouter.createCaller(
        ctx as unknown as Parameters<typeof usersRouter.createCaller>[0]
      );
      await expect(
        caller.update({ id: MOCK_USER.id, name: 'Test' })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(logAudit).not.toHaveBeenCalled();
    });
    it('voids cached sessions when the role changes', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'editor' }]);

      ctx.db._chains.update.where.mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: MOCK_USER.id }]),
      });
      const caller = usersRouter.createCaller(ctx as never);
      await caller.update({ id: MOCK_USER.id, role: 'user' });

      expect(invalidateUserSessions).toHaveBeenCalledWith(MOCK_USER.id);
    });

    it('does not touch sessions for a profile-only edit', async () => {
      const ctx = createMockCtx({
        session: {
          user: { id: ADMIN_USER_ID, email: 'admin@test.com', role: 'admin' },
        },
      });
      ctx.db._chains.select.limit.mockResolvedValue([{ role: 'editor' }]);

      ctx.db._chains.select.limit.mockResolvedValue([
        { role: 'editor', email: 'same@example.test' },
      ]);
      ctx.db._chains.update.where.mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: MOCK_USER.id }]),
      });
      const caller = usersRouter.createCaller(ctx as never);
      await caller.update({
        id: MOCK_USER.id,
        email: 'same@example.test',
        name: 'Alice S.',
        role: 'editor',
      });

      expect(ctx.db.update).toHaveBeenCalled();
      expect(requireRecentSession).not.toHaveBeenCalled();
      expect(ctx.db._chains.update.set.mock.calls[0][0]).toEqual({
        name: 'Alice S.',
        updatedAt: expect.any(Date),
      });
      expect(invalidateUserSessions).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // counts
  // =========================================================================
  describe('counts', () => {
    /**
     * counts() calls select().from().groupBy() directly — no `.where()` step.
     * createMockDb's `.from()` does not expose groupBy at that level, so we
     * build a minimal inline db for these two tests.
     */
    function createCountsDb(rows: Array<{ role: string; count: number }>) {
      const groupByMock = vi.fn().mockResolvedValue(rows);
      const fromMock = vi.fn().mockReturnValue({ groupBy: groupByMock });
      const selectMock = vi.fn().mockReturnValue({ from: fromMock });
      return {
        select: selectMock,
        insert: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      };
    }

    it('aggregates role counts and returns total', async () => {
      const db = createCountsDb([
        { role: 'user', count: 5 },
        { role: 'editor', count: 3 },
        { role: 'admin', count: 2 },
      ]);
      const ctx = createMockCtx({ db });

      const caller = usersRouter.createCaller(ctx as never);
      const result = await caller.counts();

      expect(result.user).toBe(5);
      expect(result.editor).toBe(3);
      expect(result.admin).toBe(2);
      expect(result.all).toBe(10);
    });

    it('returns zeroed counts when no users exist', async () => {
      const db = createCountsDb([]);
      const ctx = createMockCtx({ db });

      const caller = usersRouter.createCaller(ctx as never);
      const result = await caller.counts();

      expect(result.all).toBe(0);
    });
  });
});

describe('consent isolation', () => {
  it('keeps chat scheduling state out of the dashboard response', async () => {
    const ctx = createMockCtx();
    const data = {
      theme: 'dark',
      emailChannelRevisions: { digest: crypto.randomUUID() },
      pushChannelRevisions: { replies: crypto.randomUUID() },
      chatLevelVisibility: { privateOrganization: true },
      chatClock: { zone: 'UTC' },
      chatReachOut: {
        enabled: true,
        attempts: [{ anchor: crypto.randomUUID() }],
      },
    };
    ctx.db._chains.select.limit.mockResolvedValue([{ data }]);
    const caller = usersRouter.createCaller(
      ctx as unknown as Parameters<typeof usersRouter.createCaller>[0]
    );
    expect(await caller.getPreferences()).toEqual({ theme: 'dark' });
    expect(data.chatReachOut.enabled).toBe(true);
  });
  it.each([
    'emailChannels',
    'emailChannelRevisions',
    'pushChannelRevisions',
    'newsletterConsent',
    'pushChannels',
    'chatReachOut',
    'chatLevelVisibility',
    'chatClock',
  ])('rejects generic writes to %s', async (key) => {
    const ctx = createMockCtx();
    const caller = usersRouter.createCaller(
      ctx as unknown as Parameters<typeof usersRouter.createCaller>[0]
    );
    await expect(
      caller.setPreference({ key, value: { newsletter: true } })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.updatePreferences({ preferences: { layout: 1, [key]: null } })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(ctx.db.insert).not.toHaveBeenCalled();
  });
});
