import { anonymizeUser } from '../analytics/gdpr';
import {
  blockUserWrites,
  withUserErasureWrite,
} from '../analytics/user-write-fence';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { invalidateUserSessions } from '@/core/lib/auth/session-invalidation';
import { enqueueTemplateEmail } from '@/core/lib/email/queue';
import { type HookMap, runGuard } from '@/core/lib/module/module-hooks';
import { asMock } from '@/test-utils';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('../analytics/user-write-fence', () => ({
  blockUserWrites: vi.fn().mockResolvedValue(undefined),
  withUserErasureWrite: vi.fn(
    async (
      db: unknown,
      _id: string,
      write: (tx: unknown) => Promise<unknown>
    ) => write(db)
  ),
}));
vi.mock('@/core/lib/auth/session-invalidation', () => ({
  invalidateUserSessions: vi.fn(),
}));
vi.mock('@/core/lib/infra/audit', () => ({ logAudit: vi.fn() }));
vi.mock('@/core/lib/email/queue', () => ({
  enqueueTemplateEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));
vi.mock('@/core/lib/module/module-hooks', () => ({
  runHook: vi.fn().mockResolvedValue(undefined),
  runGuard: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/core/policy', () => ({
  Policy: {
    for: (role: string | null | undefined) => ({
      canAccessAdmin: () =>
        role === 'admin' || role === 'superadmin' || role === 'editor',
    }),
  },
}));
vi.mock('@/server/db/schema/audit', () => ({
  cmsAuditLog: { userId: 'audit.user_id' },
}));
vi.mock('@/server/db/schema/auth', () => ({
  user: {
    id: 'user.id',
    role: 'user.role',
    email: 'user.email',
    name: 'user.name',
    lang: 'user.lang',
  },
  session: { userId: 'session.user_id' },
  account: { userId: 'account.user_id' },
  oauthAccessToken: { userId: 'oauth.user_id' },
  oauthConsent: { userId: 'consent.user_id' },
  oauthApplication: { userId: 'client.user_id' },
  verification: {
    identifier: 'verification.identifier',
    value: 'verification.value',
  },
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createDb(rows: unknown[]) {
  const limit = vi.fn(() =>
    Object.assign(Promise.resolve(rows), { for: async () => rows })
  );
  const where = vi.fn().mockReturnValue({ limit });
  const from = vi.fn().mockReturnValue({ where });
  const select = vi.fn().mockReturnValue({ from });

  const updateWhere = vi.fn().mockResolvedValue(undefined);
  const set = vi.fn().mockReturnValue({ where: updateWhere });
  const update = vi.fn().mockReturnValue({ set });

  const deleteWhere = vi.fn().mockResolvedValue(undefined);
  const del = vi.fn().mockReturnValue({ where: deleteWhere });

  // Tables without a schema object are cleared with plain SQL.
  const execute = vi.fn().mockResolvedValue([]);

  return {
    select,
    update,
    delete: del,
    execute,
    _set: set,
    _deleteWhere: deleteWhere,
  };
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    return err instanceof TRPCError ? err.code : `not-trpc:${String(err)}`;
  }
}

const USER_ID = 'a1a1a1a1-b2b2-4c3c-8d4d-e5e5e5e5e5e5';

describe('anonymizeUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    asMock(runGuard).mockReset().mockResolvedValue(undefined);
  });

  it('throws NOT_FOUND (TRPCError) for an unknown user', async () => {
    const db = createDb([]);
    expect(await codeOf(anonymizeUser(db as never, USER_ID))).toBe('NOT_FOUND');
  });

  it('throws BAD_REQUEST when the user is already anonymized', async () => {
    const db = createDb([
      { id: USER_ID, role: 'user', email: `deleted-${USER_ID}@gdpr.invalid` },
    ]);
    expect(await codeOf(anonymizeUser(db as never, USER_ID))).toBe(
      'BAD_REQUEST'
    );
  });

  it('throws FORBIDDEN for staff accounts', async () => {
    const db = createDb([
      { id: USER_ID, role: 'admin', email: 'admin@test.com' },
    ]);
    expect(await codeOf(anonymizeUser(db as never, USER_ID))).toBe('FORBIDDEN');
    expect(db.update).not.toHaveBeenCalled();
  });

  it('scrubs PII, drops sessions + accounts and voids cached sessions', async () => {
    const db = createDb([
      { id: USER_ID, role: 'user', email: 'alice@test.com' },
    ]);
    await anonymizeUser(db as never, USER_ID);

    expect(runGuard).toHaveBeenCalledWith('user.anonymize', USER_ID);
    expect(
      asMock(runGuard).mock.calls.map((call: readonly unknown[]) => call[0])
    ).toEqual(['user.anonymize.prepare', 'user.anonymize']);
    expect(
      asMock(invalidateUserSessions).mock.invocationCallOrder[0]
    ).toBeLessThan(asMock(runGuard).mock.invocationCallOrder[0] ?? 0);
    // Six revocation deletes, credentials, age attempts and levels, memberships and preferences.
    expect(db.delete).toHaveBeenCalledTimes(11);
    expect(invalidateUserSessions).toHaveBeenCalledWith(USER_ID);
    expect(db._set).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'deleted_user',
        email: `deleted-${USER_ID}@gdpr.invalid`,
        banned: true,
      })
    );
  });

  it('confirms the erasure to the real address, in the user locale, after the scrub', async () => {
    const db = createDb([
      {
        id: USER_ID,
        role: 'user',
        email: 'alice@test.com',
        name: 'Alice',
        lang: 'de',
      },
    ]);
    await anonymizeUser(db as never, USER_ID);

    expect(enqueueTemplateEmail).toHaveBeenCalledWith(
      'alice@test.com',
      'gdpr-deletion',
      { userName: 'Alice' },
      'de'
    );
    // Mail goes out only once the scrub has succeeded (no false confirmation).
    const enqueueOrder =
      asMock(enqueueTemplateEmail).mock.invocationCallOrder[0]!;
    expect(db._set.mock.invocationCallOrder[0]!).toBeLessThan(enqueueOrder);
  });

  it('completes the erasure even when the confirmation mail cannot be queued', async () => {
    asMock(enqueueTemplateEmail).mockRejectedValueOnce(new Error('queue down'));
    const db = createDb([
      {
        id: USER_ID,
        role: 'user',
        email: 'alice@test.com',
        name: 'Alice',
        lang: null,
      },
    ]);
    await expect(anonymizeUser(db as never, USER_ID)).resolves.toBeUndefined();
    expect(db._set).toHaveBeenCalledWith(
      expect.objectContaining({ email: `deleted-${USER_ID}@gdpr.invalid` })
    );
  });

  it('sends no confirmation when a module scrubber aborts the erasure', async () => {
    asMock(runGuard).mockImplementation(async (event: keyof HookMap) => {
      if (event === 'user.anonymize') throw new Error('scrub failed');
    });
    const db = createDb([
      {
        id: USER_ID,
        role: 'user',
        email: 'alice@test.com',
        name: 'Alice',
        lang: 'en',
      },
    ]);
    await expect(anonymizeUser(db as never, USER_ID)).rejects.toThrow(
      'scrub failed'
    );
    expect(enqueueTemplateEmail).not.toHaveBeenCalled();
  });

  it('keeps credentials and personal data when a scrubber fails, but fences writes and revokes sessions', async () => {
    asMock(runGuard).mockImplementation(async (event: keyof HookMap) => {
      if (event === 'user.anonymize') throw new Error('support scrub failed');
    });
    const db = createDb([
      { id: USER_ID, role: 'user', email: 'alice@test.com' },
    ]);

    await expect(anonymizeUser(db as never, USER_ID)).rejects.toThrow(
      'support scrub failed'
    );
    expect(blockUserWrites).toHaveBeenCalledWith(db, USER_ID, {
      mode: 'full',
      mayResume: true,
      authorize: expect.any(Function),
    });
    expect(db.delete).toHaveBeenCalledTimes(6);
    expect(invalidateUserSessions).toHaveBeenCalledWith(USER_ID);
    expect(db._set).toHaveBeenCalledWith(
      expect.objectContaining({
        banned: true,
        banReason: 'Account erasure pending',
      })
    );
    expect(db._set).not.toHaveBeenCalledWith(
      expect.objectContaining({ email: expect.any(String) })
    );
  });
});

it('does not run scrubbers or send confirmation if the durable write fence cannot commit', async () => {
  vi.clearAllMocks();
  asMock(blockUserWrites).mockRejectedValueOnce(new Error('Fence unavailable'));
  const db = createDb([
    { id: USER_ID, role: 'user', email: 'synthetic@example.test' },
  ]);
  await expect(anonymizeUser(db as never, USER_ID)).rejects.toThrow(
    'Fence unavailable'
  );
  expect(runGuard).not.toHaveBeenCalled();
  expect(withUserErasureWrite).not.toHaveBeenCalled();
  expect(enqueueTemplateEmail).not.toHaveBeenCalled();
});

it('keeps ownership parents intact and sends no confirmation when preparation refuses erasure', async () => {
  vi.clearAllMocks();
  asMock(runGuard).mockReset();
  asMock(runGuard).mockImplementation(async (event: keyof HookMap) => {
    if (event === 'user.anonymize.prepare')
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Synthetic archive pending',
      });
  });
  const db = createDb([
    { id: USER_ID, role: 'user', email: 'synthetic@example.test' },
  ]);
  await expect(anonymizeUser(db as never, USER_ID)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  expect(
    asMock(runGuard).mock.calls.map((call: readonly unknown[]) => call[0])
  ).toEqual(['user.anonymize.prepare']);
  expect(blockUserWrites).toHaveBeenCalledWith(db, USER_ID, {
    mode: 'full',
    mayResume: true,
    authorize: expect.any(Function),
  });
  expect(invalidateUserSessions).toHaveBeenCalledWith(USER_ID);
  expect(db.delete).toHaveBeenCalledTimes(6);
  expect(db._set).not.toHaveBeenCalledWith(
    expect.objectContaining({ email: expect.any(String) })
  );
  expect(enqueueTemplateEmail).not.toHaveBeenCalled();
});
it('retries preparation before destructive module guards after a failed attempt', async () => {
  vi.clearAllMocks();
  asMock(runGuard).mockReset().mockResolvedValue(undefined);
  asMock(runGuard).mockRejectedValueOnce(
    new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Synthetic pending' })
  );
  const db = createDb([
    { id: USER_ID, role: 'user', email: 'synthetic@example.test' },
  ]);
  await expect(anonymizeUser(db as never, USER_ID)).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
  await expect(anonymizeUser(db as never, USER_ID)).resolves.toBeUndefined();
  expect(
    asMock(runGuard).mock.calls.map((call: readonly unknown[]) => call[0])
  ).toEqual([
    'user.anonymize.prepare',
    'user.anonymize.prepare',
    'user.anonymize',
  ]);
  expect(enqueueTemplateEmail).toHaveBeenCalledOnce();
});
