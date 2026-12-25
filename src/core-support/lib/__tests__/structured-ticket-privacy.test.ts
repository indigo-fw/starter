// @vitest-environment node
import { saasTickets } from '../../schema/support-tickets';
import {
  type StructuredTicketPrivacyRegistration,
  registerStructuredTicketPersistence,
  registerStructuredTicketPrivacy,
} from '../structured-ticket-privacy';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { getMemorySnapshot } from '@/core/lib/infra/memory-stats';
import {
  clearHooks,
  registerHook,
  runGuard,
} from '@/core/lib/module/module-hooks';
import type { DrizzleDB, DrizzleDBOrTx } from '@/server/db';

const calls = vi.hoisted(() => ({
  execute: vi.fn(),
  select: vi.fn(),
  from: vi.fn(),
  where: vi.fn(),
  order: vi.fn(),
  limit: vi.fn(),
  erase: vi.fn(),
  delete: vi.fn(),
  deleteWhere: vi.fn(),
}));
vi.mock('@/core/lib/analytics/user-write-fence', () => ({
  withUserErasureWrite: (
    db: unknown,
    owner: string,
    work: (tx: DrizzleDBOrTx) => Promise<void>
  ) => calls.erase(db, owner, work),
}));
const tx = { delete: calls.delete } as unknown as DrizzleDBOrTx;
const db = {
    select: calls.select,
    execute: calls.execute,
  } as unknown as DrizzleDB,
  owner = crypto.randomUUID(),
  releases: Array<() => void> = [];
const source = 'community_report';
function persistent(value = source) {
  const registration = registerStructuredTicketPersistence(db, value);
  releases.push(registration);
  return registration;
}
function lease(value = source) {
  const registration = registerStructuredTicketPrivacy(db, value);
  releases.push(registration);
  return registration;
}
beforeEach(() => {
  clearHooks();
  vi.clearAllMocks();
  const chain = {
    from: calls.from,
    where: calls.where,
    orderBy: calls.order,
    limit: calls.limit,
  };
  calls.execute.mockResolvedValue([{ ready: false }]);
  calls.select.mockReturnValue(chain);
  calls.from.mockReturnValue(chain);
  calls.where.mockReturnValue(chain);
  calls.order.mockReturnValue(chain);
  calls.limit.mockResolvedValue([]);
  calls.delete.mockReturnValue({ where: calls.deleteWhere });
  calls.deleteWhere.mockResolvedValue(undefined);
  calls.erase.mockImplementation(
    async (
      _db: unknown,
      _owner: string,
      work: (tx: DrizzleDBOrTx) => Promise<void>
    ) => work(tx)
  );
});
afterEach(() => {
  for (const dispose of releases.splice(0).reverse()) dispose();
  clearHooks();
});
it('declares persistent privacy without database reads or writes at startup', () => {
  const registration = persistent();
  expect(registration.isCurrent()).toBe(true);
  expect(calls.select).not.toHaveBeenCalled();
  expect(calls.execute).not.toHaveBeenCalled();
  expect(calls.erase).not.toHaveBeenCalled();
});
it('an optional bridge borrows a persistent pair, and disposing that bridge keeps portability and erasure', async () => {
  const declared = persistent(),
    borrowed = lease();
  borrowed();
  expect(declared.isCurrent()).toBe(true);
  expect(borrowed.isCurrent()).toBe(true);
  const bundle: Record<string, unknown> = {};
  await runGuard('user.export', owner, bundle);
  expect(bundle).toEqual({ 'supportIntakes:community_report': [] });
  expect(calls.select).toHaveBeenCalledTimes(1);
  await runGuard('user.anonymize.prepare', owner);
  expect(calls.erase).toHaveBeenCalledWith(db, owner, expect.any(Function));
  expect(calls.delete).toHaveBeenCalledExactlyOnceWith(saasTickets);
  const filter = calls.deleteWhere.mock.calls[0]?.[0] as SQL;
  const sql = new PgDialect().sqlToQuery(filter);
  expect(sql.params).toEqual([owner, source]);
});
it('a later durable declaration supersedes a temporary bridge and its old disposer', async () => {
  const temporary = lease(),
    declared = persistent();
  expect(temporary.isCurrent()).toBe(false);
  temporary();
  expect(declared.isCurrent()).toBe(true);
  await runGuard('user.export', owner, {});
  expect(calls.select).toHaveBeenCalledTimes(1);
});
it('repeated module-graph startup shares a declaration without invalidating borrowed bridge handles', async () => {
  const first = persistent(),
    borrowed = lease(),
    second = persistent();
  expect(second).toBe(first);
  expect(first.isCurrent()).toBe(true);
  expect(borrowed.isCurrent()).toBe(true);
  await runGuard('user.export', owner, {});
  expect(calls.select).toHaveBeenCalledTimes(1);
});
it('explicit shutdown and a fresh declaration invalidate old handles without old disposer authority', async () => {
  const first = persistent(),
    borrowed = lease();
  first();
  const restarted = persistent();
  expect(borrowed.isCurrent()).toBe(false);
  first();
  borrowed();
  expect(restarted.isCurrent()).toBe(true);
  await runGuard('user.export', owner, {});
  expect(calls.select).toHaveBeenCalledTimes(1);
});
it('temporary sources still release their own hooks without affecting another source', async () => {
  const temporary = lease(),
    other = persistent('external_feedback');
  temporary();
  const bundle: Record<string, unknown> = {};
  await runGuard('user.export', owner, bundle);
  expect(bundle).toEqual({ 'supportIntakes:external_feedback': [] });
  expect(other.isCurrent()).toBe(true);
});
it.each(['', 'form', 'chat', 'Community', '../private', 'a'.repeat(21)])(
  'rejects invalid/reserved source %s before touching hooks or data',
  (value) => {
    expect(() => persistent(value)).toThrow();
    expect(() => lease(value)).toThrow();
    expect(calls.select).not.toHaveBeenCalled();
  }
);
it('a full hook registry rolls partial setup back without an orphan export or retained source entry', async () => {
  for (let index = 0; index < 255; index++)
    releases.push(
      registerHook('user.export', () => {}, {
        id: 'synthetic.support.capacity.' + index,
      })
    );
  expect(() => persistent()).toThrow(
    'Named module hook registration limit reached'
  );
  await runGuard('user.export', owner, {});
  expect(calls.select).not.toHaveBeenCalled();
  expect(getMemorySnapshot().counters['support.structuredTicketPrivacy']).toBe(
    0
  );
});
it('the source registry is bounded, observable and released by process shutdown', () => {
  const owned: StructuredTicketPrivacyRegistration[] = [];
  for (let index = 0; index < 64; index++)
    owned.push(persistent('source_' + index));
  expect(getMemorySnapshot().counters['support.structuredTicketPrivacy']).toBe(
    64
  );
  expect(() => persistent('source_overflow')).toThrow(
    'Structured support privacy source limit reached'
  );
  for (const dispose of owned) dispose();
  expect(getMemorySnapshot().counters['support.structuredTicketPrivacy']).toBe(
    0
  );
  expect(persistent('source_reused').isCurrent()).toBe(true);
});
it('failed export or fenced erasure remains a failure instead of acknowledging cleanup', async () => {
  persistent();
  calls.limit.mockRejectedValueOnce(new Error('Synthetic export failure'));
  await expect(runGuard('user.export', owner, {})).rejects.toThrow(
    'Synthetic export failure'
  );
  calls.erase.mockRejectedValueOnce(
    new Error('Synthetic fence/erasure failure')
  );
  await expect(runGuard('user.anonymize.prepare', owner)).rejects.toThrow(
    'Synthetic fence/erasure failure'
  );
  expect(calls.delete).not.toHaveBeenCalled();
});
it('shutting down persistent privacy invalidates borrowed handles and removes both hooks', async () => {
  const declared = persistent(),
    borrowed = lease();
  declared();
  declared();
  expect(declared.isCurrent()).toBe(false);
  expect(borrowed.isCurrent()).toBe(false);
  await runGuard('user.export', owner, {});
  await runGuard('user.anonymize.prepare', owner);
  expect(calls.select).not.toHaveBeenCalled();
  expect(calls.erase).not.toHaveBeenCalled();
});

it('omits private structured and reply receipts from account exports', async () => {
  persistent();
  const id = crypto.randomUUID();
  const file = crypto.randomUUID();
  calls.limit.mockResolvedValueOnce([{ id, source }]).mockResolvedValueOnce([
    {
      id,
      body:
        '[indigo-intake:v1:' +
        'a'.repeat(64) +
        ':' +
        'b'.repeat(64) +
        ']\nReport',
      attachments: null,
    },
    {
      id: 'later',
      body: 'Hello',
      attachments: {
        supportReply: 'private',
        supportBrowser: 'private-browser',
        supportFile: file,
      },
    },
    {
      id: 'incomplete',
      body: 'Body',
      attachments: { supportBrowser: 'private-browser' },
    },
  ]);
  const bundle: Record<string, unknown> = {};
  await runGuard('user.export', owner, bundle);
  expect(bundle['supportIntakes:' + source]).toEqual([
    {
      id,
      source,
      messages: [
        { id, body: 'Report', attachments: null },
        { id: 'later', body: 'Hello', attachments: { supportFile: file } },
        { id: 'incomplete', body: 'Body', attachments: null },
      ],
    },
  ]);
});
