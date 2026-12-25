import { notificationsRouter } from '../notifications';
import { createMockDb } from './test-helpers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const inbox = { owner: 'user-1', browserId: 'local' };
vi.mock('@/core/lib/auth/current-browser', () => ({
  verifyCurrentBrowser: vi.fn(),
}));
// Mock dependencies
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

vi.mock('@/lib/env', () => ({
  env: {
    DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
    BETTER_AUTH_SECRET: 'test-secret',
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    DEEPL_API_KEY: '',
  },
}));

// Notifications tests use role:'user' and pass pre-built db objects.
// createMockCtx accepts an optional pre-built db (not overrides record)
// to keep the existing call-site pattern: createMockCtx(db).
function createMockCtx(db?: ReturnType<typeof createMockDb>) {
  return {
    session: {
      session: { id: inbox.browserId },
      user: { id: 'user-1', email: 'test@test.com', role: 'user' },
    },
    db: db ?? createMockDb(),
    headers: new Headers(),
    activeOrganizationId: null,
  };
}

describe('notificationsRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('list', () => {
    it('returns empty list when user has no notifications', async () => {
      const db = createMockDb();
      db._chains.select.limit.mockResolvedValue([]);
      const ctx = createMockCtx(db);

      const caller = notificationsRouter.createCaller(ctx as never);
      const result = await caller.list({ inbox });

      expect(result.items).toEqual([]);
      expect(result.hasMore).toBe(false);
      expect(result.nextCursor).toBeUndefined();
    });

    it('returns notifications with pagination', async () => {
      const db = createMockDb();
      const notifications = Array.from({ length: 21 }, (_, i) => ({
        id: `notif-${i}`,
        userId: 'user-1',
        title: `Notification ${i}`,
        body: `Body ${i}`,
        type: 'info',
        category: 'system',
        read: false,
        createdAt: new Date(),
      }));
      // Return 21 items (limit + 1) to signal hasMore
      db._chains.select.limit.mockResolvedValue(notifications);
      const ctx = createMockCtx(db);

      const caller = notificationsRouter.createCaller(ctx as never);
      const result = await caller.list({ inbox, limit: 20 });

      expect(result.items).toHaveLength(20);
      expect(result.hasMore).toBe(true);
      expect(result.nextCursor).toBeDefined();
    });

    it('returns hasMore=false when fewer items than limit', async () => {
      const db = createMockDb();
      const notifications = [
        {
          id: 'notif-1',
          userId: 'user-1',
          title: 'Test',
          body: 'Body',
          type: 'info',
          category: 'system',
          read: false,
          createdAt: new Date(),
        },
      ];
      db._chains.select.limit.mockResolvedValue(notifications);
      const ctx = createMockCtx(db);

      const caller = notificationsRouter.createCaller(ctx as never);
      const result = await caller.list({ inbox, limit: 20 });

      expect(result.items).toHaveLength(1);
      expect(result.hasMore).toBe(false);
    });

    it('respects default limit of 20', async () => {
      const db = createMockDb();
      db._chains.select.limit.mockResolvedValue([]);
      const ctx = createMockCtx(db);

      const caller = notificationsRouter.createCaller(ctx as never);
      await caller.list({ inbox });

      // The limit passed to DB is input.limit + 1 = 21
      expect(db._chains.select.limit).toHaveBeenCalledWith(21);
    });
  });

  describe('unreadCount', () => {
    it('returns 0 when no unread notifications', async () => {
      const db = createMockDb();
      db._chains.select.limit.mockResolvedValue([{ count: 0 }]);
      // For unreadCount, the chain is select().from().where() — no orderBy or limit
      // Need to mock the where to return the result directly
      db._chains.select.where.mockResolvedValue([{ count: 0 }]);
      const ctx = createMockCtx(db);

      const caller = notificationsRouter.createCaller(ctx as never);
      const result = await caller.unreadCount({ inbox });

      expect(result).toBe(0);
    });

    it('returns count of unread notifications', async () => {
      const db = createMockDb();
      db._chains.select.where.mockResolvedValue([{ count: 5 }]);
      const ctx = createMockCtx(db);

      const caller = notificationsRouter.createCaller(ctx as never);
      const result = await caller.unreadCount({ inbox });

      expect(result).toBe(5);
    });
  });

  describe('markRead', () => {
    it('marks a notification as read', async () => {
      const db = createMockDb();
      const ctx = createMockCtx(db);

      const caller = notificationsRouter.createCaller(ctx as never);
      const result = await caller.markRead({ inbox, id: 'notif-1' });

      expect(result).toEqual({ success: true });
      expect(db.update).toHaveBeenCalled();
      expect(db._chains.update.set).toHaveBeenCalledWith({
        read: true,
        readAt: expect.any(Date),
      });
    });
  });

  describe('markAllRead', () => {
    it('marks all unread notifications as read', async () => {
      const db = createMockDb();
      const ctx = createMockCtx(db);

      const caller = notificationsRouter.createCaller(ctx as never);
      const result = await caller.markAllRead({ inbox });

      expect(result).toEqual({ success: true });
      expect(db.update).toHaveBeenCalled();
      expect(db._chains.update.set).toHaveBeenCalledWith({
        read: true,
        readAt: expect.any(Date),
      });
    });
  });

  describe('delete', () => {
    it('deletes a notification', async () => {
      const db = createMockDb();
      const ctx = createMockCtx(db);

      const caller = notificationsRouter.createCaller(ctx as never);
      const result = await caller.delete({ inbox, id: 'notif-1' });

      expect(result).toEqual({ success: true });
      expect(db.delete).toHaveBeenCalled();
    });
  });
});

it('refuses missing, switched and impersonated browsers before opening an inbox', async () => {
  const ctx = createMockCtx();
  const caller = notificationsRouter.createCaller(ctx as never);
  await expect(caller.markAllRead()).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  await expect(caller.list({})).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  await expect(
    caller.unreadCount({ inbox: { ...inbox, owner: 'other' } })
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  await expect(
    caller.delete({ inbox: { ...inbox, browserId: 'old' }, id: 'one' })
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  Object.assign(ctx.session.session, { impersonatedBy: 'admin' });
  await expect(caller.markRead({ inbox, id: 'one' })).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect(ctx.db.transaction).not.toHaveBeenCalled();
});
it('keeps authenticated MCP inbox calls scoped to their server identity', async () => {
  const ctx = createMockCtx();
  Object.assign(ctx.session, {
    __mcp: true,
    session: { activeOrganizationId: null },
  });
  const caller = notificationsRouter.createCaller(ctx as never);
  await expect(caller.markAllRead()).resolves.toEqual({ success: true });
  await expect(caller.markAllRead({ inbox })).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect(ctx.db.transaction).toHaveBeenCalledOnce();
});
