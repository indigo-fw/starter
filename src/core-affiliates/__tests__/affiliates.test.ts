import { beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { affiliatesRouter } from '@/core-affiliates/routers/affiliates';
import { cmsAuditLog } from '@/server/db/schema/audit';

// ---------------------------------------------------------------------------
// Mock ALL external dependencies BEFORE imports
// ---------------------------------------------------------------------------

const guards = vi.hoisted(() => ({
  browser: vi.fn(),
  authorize: vi.fn(),
  member: vi.fn(),
  fence: vi.fn(),
  enabled: vi.fn(() => true),
}));
vi.mock('../deps', () => ({
  getAffiliatesDeps: () => ({ partnerProgramEnabled: guards.enabled }),
}));
vi.mock('../lib/commission-review', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/commission-review')>()),
  authorizeAffiliateReview: guards.authorize,
}));
vi.mock('../lib/member-invites', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/member-invites')>()),
  lockInviteMember: guards.member,
  verifyInviteBrowser: guards.browser,
}));
vi.mock('@/core/lib/analytics/user-write-fence', () => ({
  userWritableCondition: () => true,
  lockUserWriteFence: guards.fence,
  withUserWrite: async (
    db: unknown,
    id: string,
    fn: (tx: unknown) => Promise<unknown>
  ) => {
    await guards.fence(db, id);
    return fn(db);
  },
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
}));

vi.mock('@/core/crud/admin-crud', () => ({
  parsePagination: vi
    .fn()
    .mockImplementation((input: { page?: number; pageSize?: number }) => {
      const page = input?.page ?? 1;
      const pageSize = input?.pageSize ?? 20;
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

vi.mock('@/core-affiliates/schema/affiliates', () => ({
  saasAffiliates: {
    id: 'saas_affiliates.id',
    userId: 'saas_affiliates.user_id',
    code: 'saas_affiliates.code',
    commissionPercent: 'saas_affiliates.commission_percent',
    status: 'saas_affiliates.status',
    totalReferrals: 'saas_affiliates.total_referrals',
    totalEarningsCents: 'saas_affiliates.total_earnings_cents',
    createdAt: 'saas_affiliates.created_at',
    updatedAt: 'saas_affiliates.updated_at',
  },
  saasReferrals: {
    id: 'saas_referrals.id',
    affiliateId: 'saas_referrals.affiliate_id',
    referredUserId: 'saas_referrals.referred_user_id',
    status: 'saas_referrals.status',
    convertedAt: 'saas_referrals.converted_at',
    createdAt: 'saas_referrals.created_at',
  },
  saasAffiliateEvents: {
    id: 'saas_affiliate_events.id',
    affiliateId: 'saas_affiliate_events.affiliate_id',
    referralId: 'saas_affiliate_events.referral_id',
    type: 'saas_affiliate_events.type',
    amountCents: 'saas_affiliate_events.amount_cents',
    metadata: 'saas_affiliate_events.metadata',
    createdAt: 'saas_affiliate_events.created_at',
  },
}));

vi.mock('@/server/db/schema/auth', () => ({
  user: {
    id: 'user.id',
    name: 'user.name',
    email: 'user.email',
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Makes an object thenable so it can be used in Promise.all / await.
 * Drizzle query builders are thenable — `.where()` can be the terminal.
 */
function thenable(data: unknown, chainMethods: Record<string, unknown> = {}) {
  return {
    then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(data).then(resolve, reject),
    ...chainMethods,
  };
}

function createSelectChain(data: unknown) {
  const limitMock = vi.fn().mockResolvedValue(data);
  const offsetMock = vi
    .fn()
    .mockReturnValue(thenable(data, { limit: limitMock }));
  const orderByMock = vi
    .fn()
    .mockReturnValue(thenable(data, { limit: limitMock, offset: offsetMock }));
  const groupByMock = vi
    .fn()
    .mockReturnValue(thenable(data, { orderBy: orderByMock }));
  const whereMock = vi.fn().mockReturnValue(
    thenable(data, {
      limit: limitMock,
      orderBy: orderByMock,
      offset: offsetMock,
      groupBy: groupByMock,
    })
  );
  const fromMock = vi.fn().mockReturnValue(
    thenable(data, {
      where: whereMock,
      orderBy: orderByMock,
      limit: limitMock,
      groupBy: groupByMock,
    })
  );
  return { from: fromMock };
}

function createMockDb() {
  const returningMock = vi.fn().mockResolvedValue([{ id: 'new-id' }]);
  const insertValuesMock = vi.fn().mockReturnValue({
    onConflictDoNothing: () => ({ returning: returningMock }),
  });
  const insertMock = vi.fn().mockReturnValue({ values: insertValuesMock });

  const selectMock = vi.fn().mockImplementation(() => createSelectChain([]));

  const updated = vi.fn().mockResolvedValue([{ id: 'updated' }]);
  const updateWhereMock = vi.fn().mockReturnValue({ returning: updated });
  const updateSetMock = vi.fn().mockReturnValue({ where: updateWhereMock });
  const updateMock = vi.fn().mockReturnValue({ set: updateSetMock });

  const deleteWhereMock = vi.fn().mockResolvedValue(undefined);
  const deleteMock = vi.fn().mockReturnValue({ where: deleteWhereMock });

  return {
    transaction<T>(work: (tx: unknown) => Promise<T>) {
      return work(this);
    },
    insert: insertMock,
    select: selectMock,
    update: updateMock,
    delete: deleteMock,
    _chains: {
      insert: { values: insertValuesMock, returning: returningMock },
      update: {
        returning: updated,
        set: updateSetMock,
        where: updateWhereMock,
      },
      delete: { where: deleteWhereMock },
    },
  };
}

function setupSelectSequence(
  db: ReturnType<typeof createMockDb>,
  sequence: unknown[]
) {
  let callIdx = 0;
  db.select.mockImplementation(() => {
    const data = sequence[callIdx] ?? [];
    callIdx++;
    return createSelectChain(data);
  });
}

function createMockCtx(overrides: Record<string, unknown> = {}) {
  return {
    session: {
      session: { id: 'browser' },
      user: { id: 'user-1', email: 'test@test.com', role: 'admin' },
    },
    db: createMockDb(),
    headers: new Headers(),
    activeOrganizationId: 'org-1',
    ...overrides,
  };
}

const AFFILIATE_UUID = 'a0a0a0a0-b1b1-4c2c-8d3d-e4e4e4e4e4e4';

const MOCK_AFFILIATE = {
  id: AFFILIATE_UUID,
  userId: 'user-1',
  code: 'abc12345',
  commissionPercent: 20,
  status: 'active',
  totalReferrals: 5,
  totalEarningsCents: 15000,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('affiliatesRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // =========================================================================
  // getMyAffiliate
  // =========================================================================
  it('rechecks the authenticated browser inside member transactions before exposing partner data or registering', async () => {
    const ctx = createMockCtx();
    const caller = affiliatesRouter.createCaller(ctx as never);
    const input = { owner: 'user-1' };
    for (const run of [
      () => caller.getMyAffiliate(input),
      () => caller.getStats(input),
      () => caller.register(input),
    ]) {
      guards.browser.mockRejectedValueOnce(Error('Session expired'));
      await expect(run()).rejects.toThrow('Session expired');
      expect(guards.browser).toHaveBeenLastCalledWith(ctx.db, 'user-1', {
        sessionId: 'browser',
        activeOrganizationId: 'org-1',
      });
    }
    expect(ctx.db.select).not.toHaveBeenCalled();
    expect(ctx.db.insert).not.toHaveBeenCalled();
    expect(ctx.db.insert).not.toHaveBeenCalledWith(cmsAuditLog);
  });

  it('requires current marketing consent before looking up or claiming an invite', async () => {
    const ctx = createMockCtx();
    const caller = affiliatesRouter.createCaller(ctx as never);
    const transaction = vi.spyOn(ctx.db, 'transaction');
    await expect(
      caller.claimInvite({ owner: 'user-1', code: 'a'.repeat(24) })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('refuses partner reads, signup and member invites outside a direct customer session', async () => {
    for (const change of [
      { session: { user: { id: 'user-1' } } },
      {
        session: {
          user: { id: 'user-1' },
          session: { id: 'staff', impersonatedBy: 'staff' },
        },
      },
      { headers: new Headers({ authorization: 'Bearer synthetic' }) },
      { headers: new Headers({ 'x-api-key': 'synthetic' }) },
    ]) {
      const ctx = createMockCtx(change);
      const caller = affiliatesRouter.createCaller(ctx as never);
      const input = { owner: 'user-1' };
      const denied = { code: 'FORBIDDEN' };
      await expect(caller.inviteOverview(input)).rejects.toMatchObject(denied);
      await expect(
        caller.issueInvite({ ...input, previous: null })
      ).rejects.toMatchObject(denied);
      await expect(
        caller.claimInvite({ ...input, code: 'a'.repeat(24) })
      ).rejects.toMatchObject(denied);
      await expect(caller.register(input)).rejects.toMatchObject(denied);
      await expect(caller.getStats(input)).rejects.toMatchObject(denied);
      await expect(caller.getMyAffiliate(input)).rejects.toMatchObject(denied);
      expect(ctx.db.select).not.toHaveBeenCalled();
      expect(ctx.db.insert).not.toHaveBeenCalled();
    }
  });
  it('rejects account switches before reading or creating partner data', async () => {
    const ctx = createMockCtx();
    const caller = affiliatesRouter.createCaller(ctx as never);
    await expect(
      caller.inviteOverview({ owner: 'changed' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.issueInvite({ owner: 'changed', previous: null })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.claimInvite({ owner: 'changed', code: 'a'.repeat(24) })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.register({ owner: 'changed' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller.getStats({ owner: 'changed' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(ctx.db.select).not.toHaveBeenCalled();
    expect(ctx.db.insert).not.toHaveBeenCalled();
  });

  it('refuses enrollment when paused and keeps existing totals read-only', async () => {
    const ctx = createMockCtx();
    const caller = affiliatesRouter.createCaller(ctx as never);
    guards.enabled
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false);
    await expect(caller.register({ owner: 'user-1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    await expect(caller.getStats({ owner: 'user-1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    setupSelectSequence(ctx.db, [[MOCK_AFFILIATE], [], []]);
    expect(await caller.getStats({ owner: 'user-1' })).toMatchObject({
      programEnabled: false,
      affiliate: MOCK_AFFILIATE,
    });
    expect(ctx.db.insert).not.toHaveBeenCalled();
  });

  it('rejects staff changing their own partner rate or status', async () => {
    const ctx = createMockCtx();
    setupSelectSequence(ctx.db, [[{ owner: 'user-1' }], [{ owner: 'user-1' }]]);
    const caller = affiliatesRouter.createCaller(ctx as never);
    await expect(
      caller.updateCommission({
        browserId: 'browser',
        expectedCommissionPercent: 20,
        id: AFFILIATE_UUID,
        commissionPercent: 100,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.updateStatus({
        browserId: 'browser',
        expectedStatus: 'suspended',
        id: AFFILIATE_UUID,
        status: 'active',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(ctx.db.update).not.toHaveBeenCalled();
  });

  describe('getMyAffiliate', () => {
    it('returns null when not registered', async () => {
      const ctx = createMockCtx();

      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.getMyAffiliate({ owner: 'user-1' });

      expect(result).toBeNull();
    });

    it('returns affiliate data when registered', async () => {
      const ctx = createMockCtx();
      setupSelectSequence(ctx.db, [[MOCK_AFFILIATE]]);

      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.getMyAffiliate({ owner: 'user-1' });

      expect(result).toEqual(MOCK_AFFILIATE);
      expect(result?.code).toBe('abc12345');
      expect(result?.commissionPercent).toBe(20);
    });
  });

  // =========================================================================
  // register
  // =========================================================================
  describe('register', () => {
    it('creates new affiliate with code', async () => {
      const ctx = createMockCtx();
      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.register({ owner: 'user-1' });

      expect(result).toHaveProperty('id');
      expect(result).toHaveProperty('code');
      expect(typeof result.code).toBe('string');
      expect(result.code.length).toBe(8);
      expect(ctx.db.insert).toHaveBeenCalled();

      expect(ctx.db.insert).toHaveBeenCalledWith(cmsAuditLog);
      expect(ctx.db._chains.insert.values).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          action: 'affiliate.register',
          entityType: 'affiliate',
          metadata: {},
        })
      );
    });

    it('rejects guests and fenced accounts before insertion', async () => {
      const ctx = createMockCtx();
      const caller = affiliatesRouter.createCaller(ctx as never);
      guards.member.mockRejectedValueOnce(Error('Guest'));
      await expect(caller.register({ owner: 'user-1' })).rejects.toThrow(
        'Guest'
      );
      guards.fence.mockRejectedValueOnce(Error('Blocked'));
      await expect(caller.register({ owner: 'user-1' })).rejects.toThrow(
        'Blocked'
      );
      expect(ctx.db.insert).not.toHaveBeenCalled();
      expect(ctx.db.insert).not.toHaveBeenCalledWith(cmsAuditLog);
    });

    it('throws CONFLICT when already registered', async () => {
      const ctx = createMockCtx();
      ctx.db._chains.insert.returning.mockResolvedValueOnce([]);

      const caller = affiliatesRouter.createCaller(ctx as never);

      await expect(caller.register({ owner: 'user-1' })).rejects.toThrow(
        'Already registered as affiliate'
      );
    });
  });

  // =========================================================================
  // getStats
  // =========================================================================
  describe('getStats', () => {
    it('returns null when not an affiliate', async () => {
      const ctx = createMockCtx();

      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.getStats({ owner: 'user-1' });

      expect(result).toBeNull();
    });

    it('returns affiliate stats with referrals and events', async () => {
      const ctx = createMockCtx();
      const referrals = [
        {
          id: 'ref-1',
          status: 'converted',
          createdAt: new Date(),
          convertedAt: new Date(),
        },
      ];
      const events = [
        {
          id: 'evt-1',
          affiliateId: AFFILIATE_UUID,
          type: 'commission',
          amountCents: 500,
          createdAt: new Date(),
        },
      ];

      // Call sequence: affiliate, referrals, events
      setupSelectSequence(ctx.db, [[MOCK_AFFILIATE], referrals, events]);

      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.getStats({ owner: 'user-1' });

      expect(result).not.toBeNull();
      expect(result?.affiliate).toEqual(MOCK_AFFILIATE);
      expect(result?.referrals).toEqual(referrals);
      expect(result?.recentEvents).toEqual(events);
    });
  });

  // =========================================================================
  // adminList
  // =========================================================================
  describe('adminList', () => {
    it('returns paginated affiliates', async () => {
      const ctx = createMockCtx();
      const affiliates = [
        {
          id: 'aff-1',
          userId: 'u1',
          code: 'abc',
          commissionPercent: 20,
          status: 'active',
          totalReferrals: 3,
          totalEarningsCents: 1000,
          createdAt: new Date(),
        },
      ];

      // Promise.all: items + count
      setupSelectSequence(ctx.db, [affiliates, [{ count: 1 }]]);

      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.adminList({ page: 1, pageSize: 20 });

      expect(result).toEqual({
        programEnabled: expect.any(Boolean),
        browserId: 'browser',
        results: affiliates,
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      });
    });

    it('filters by status', async () => {
      const ctx = createMockCtx();
      setupSelectSequence(ctx.db, [[], [{ count: 0 }]]);

      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.adminList({
        status: 'suspended',
        page: 1,
        pageSize: 20,
      });

      expect(result.results).toEqual([]);
      expect(result.total).toBe(0);
    });
  });

  // =========================================================================
  // adminGet
  // =========================================================================
  describe('adminGet', () => {
    it('returns referrals and events without attaching a user profile', async () => {
      const ctx = createMockCtx();
      const referrals = [
        { id: 'ref-1', status: 'converted', createdAt: new Date() },
      ];
      const events = [{ id: 'evt-1', type: 'signup', createdAt: new Date() }];

      // Call sequence: affiliate, referrals, events
      setupSelectSequence(ctx.db, [[MOCK_AFFILIATE], referrals, events]);

      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.adminGet({ id: AFFILIATE_UUID });

      expect(result.browserId).toBe('browser');
      expect(result.id).toBe(AFFILIATE_UUID);
      expect(result).not.toHaveProperty('user');
      expect(result.referrals).toEqual(referrals);
      expect(result.events).toEqual(events);
    });

    it('throws NOT_FOUND when affiliate does not exist', async () => {
      const ctx = createMockCtx();

      const caller = affiliatesRouter.createCaller(ctx as never);

      await expect(caller.adminGet({ id: AFFILIATE_UUID })).rejects.toThrow(
        'Affiliate not found'
      );
    });
  });

  // =========================================================================
  // updateStatus
  // =========================================================================
  describe('updateStatus', () => {
    it('refuses another staff browser and omitted prior values before any partner access', async () => {
      const ctx = createMockCtx();
      const caller = affiliatesRouter.createCaller(ctx as never);
      const old = { id: AFFILIATE_UUID, browserId: 'replaced' };
      await expect(
        caller.updateStatus({
          ...old,
          expectedStatus: 'active',
          status: 'suspended',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        caller.updateCommission({
          ...old,
          expectedCommissionPercent: 20,
          commissionPercent: 50,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      for (const field of ['expectedStatus', 'browserId']) {
        const input = {
          id: AFFILIATE_UUID,
          browserId: 'browser',
          expectedStatus: 'active',
          status: 'suspended',
        } as const;
        Reflect.deleteProperty(input, field);
        await expect(caller.updateStatus(input)).rejects.toMatchObject({
          code: 'BAD_REQUEST',
        });
      }
      for (const field of ['expectedCommissionPercent', 'browserId']) {
        const input = {
          id: AFFILIATE_UUID,
          browserId: 'browser',
          expectedCommissionPercent: 20,
          commissionPercent: 50,
        };
        Reflect.deleteProperty(input, field);
        await expect(caller.updateCommission(input)).rejects.toMatchObject({
          code: 'BAD_REQUEST',
        });
      }
      expect(ctx.db.select).not.toHaveBeenCalled();
      expect(ctx.db.update).not.toHaveBeenCalled();
      expect(ctx.db.insert).not.toHaveBeenCalledWith(cmsAuditLog);
    });
    it('rejects stale changes and lost access without logging success', async () => {
      const ctx = createMockCtx();
      const caller = affiliatesRouter.createCaller(ctx as never);
      setupSelectSequence(ctx.db, [[{ owner: 'owner' }], [{ owner: 'owner' }]]);
      ctx.db._chains.update.returning.mockResolvedValue([]);
      await expect(
        caller.updateStatus({
          browserId: 'browser',
          id: AFFILIATE_UUID,
          status: 'active',
          expectedStatus: 'suspended',
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(
        caller.updateCommission({
          browserId: 'browser',
          id: AFFILIATE_UUID,
          commissionPercent: 0,
          expectedCommissionPercent: 50,
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(guards.fence).toHaveBeenCalledWith(ctx.db, 'owner');
      guards.authorize.mockRejectedValueOnce(Error('Revoked'));
      await expect(caller.getAffiliateStats()).rejects.toThrow('Revoked');
      expect(ctx.db.insert).not.toHaveBeenCalledWith(cmsAuditLog);
    });
    it('changes status and logs audit', async () => {
      const ctx = createMockCtx();
      setupSelectSequence(ctx.db, [[{ owner: 'owner' }]]);
      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.updateStatus({
        browserId: 'browser',
        id: AFFILIATE_UUID,
        expectedStatus: 'active',
        status: 'suspended',
      });

      expect(result).toEqual({ success: true });
      expect(ctx.db.update).toHaveBeenCalled();
      expect(ctx.db._chains.update.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'suspended' })
      );

      expect(ctx.db.insert).toHaveBeenCalledWith(cmsAuditLog);
      expect(ctx.db._chains.insert.values).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          action: 'affiliate.updateStatus',
          entityType: 'affiliate',
          entityId: AFFILIATE_UUID,
          metadata: { previousStatus: 'active', status: 'suspended' },
        })
      );
    });
  });

  // =========================================================================
  // updateCommission
  // =========================================================================
  describe('updateCommission', () => {
    it('updates commission percentage', async () => {
      const ctx = createMockCtx();
      setupSelectSequence(ctx.db, [[{ owner: 'owner' }]]);
      const caller = affiliatesRouter.createCaller(ctx as never);
      const result = await caller.updateCommission({
        browserId: 'browser',
        id: AFFILIATE_UUID,
        expectedCommissionPercent: 20,
        commissionPercent: 30,
      });

      expect(result).toEqual({ success: true });
      expect(ctx.db.update).toHaveBeenCalled();
      expect(ctx.db._chains.update.set).toHaveBeenCalledWith(
        expect.objectContaining({ commissionPercent: 30 })
      );

      expect(ctx.db.insert).toHaveBeenCalledWith(cmsAuditLog);
      expect(ctx.db._chains.insert.values).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          action: 'affiliate.updateCommission',
          entityType: 'affiliate',
          entityId: AFFILIATE_UUID,
          metadata: { previousCommissionPercent: 20, commissionPercent: 30 },
        })
      );
    });

    it('rejects commission outside 0-100 range', async () => {
      const ctx = createMockCtx();
      const caller = affiliatesRouter.createCaller(ctx as never);

      await expect(
        caller.updateCommission({
          browserId: 'browser',
          expectedCommissionPercent: 20,
          id: AFFILIATE_UUID,
          commissionPercent: 150,
        })
      ).rejects.toThrow();

      await expect(
        caller.updateCommission({
          browserId: 'browser',
          expectedCommissionPercent: 20,
          id: AFFILIATE_UUID,
          commissionPercent: -5,
        })
      ).rejects.toThrow();
    });
  });
});
