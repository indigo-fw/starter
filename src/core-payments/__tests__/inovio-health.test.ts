// @vitest-environment node
import { cardGatewayHealth } from '../lib/inovio/health';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { DbClient } from '@/server/db';

vi.mock('@/server/db', () => ({ db: {} }));
const send = vi.fn();
beforeEach(() => {
  vi.stubGlobal('fetch', send);
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });
  for (const name of [
    'USERNAME',
    'PASSWORD',
    'MERCH_ACCT_ID',
    'SITE_ID',
    'PRODUCT_ID',
    'GATEWAY_API_SECRET',
  ])
    vi.stubEnv('INOVIO_TEST_' + name, 'synthetic');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

const payment = (stage: string, minutes: number, change = {}) => ({
  providerId: 'inovio',
  rawRequest: { test: true },
  rawResponse: { stage, changedAt: '', ...change },
  updatedAt: new Date(Date.now() - minutes * 60_000),
});
const database = (rows: unknown[]) => {
  const query = {
    from: () => query,
    where: () => query,
    orderBy: () => query,
    limit: async () => rows,
  };
  return { select: () => query } as unknown as DbClient;
};
const reply = (body: string, status = 200) =>
  send.mockResolvedValueOnce(new Response(body, { status }));

it('checks nothing without a card gateway', async () => {
  vi.stubEnv('INOVIO_TEST_PASSWORD', '');
  expect(await cardGatewayHealth(database([]))).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('asks the gateway only when no fresh payment proves it works', async () => {
  expect(
    await cardGatewayHealth(database([payment('declined', 5)]))
  ).toMatchObject({ ok: true, checked: 1, faults: 0 });
  expect(send).not.toHaveBeenCalled();
  reply('{"API_RESPONSE":"157"}');
  expect(
    await cardGatewayHealth(database([payment('settled', 60)]))
  ).toMatchObject({ ok: true });
  const body = send.mock.calls[0][1].body as URLSearchParams;
  expect(body.get('REQUEST_ACTION')).toBe('CCSTATUS');
});

it.each([
  ['<html>Access Denied</html>', 200, 'probe_blocked'],
  ['no', 403, 'probe_blocked'],
  ['{"API_RESPONSE":"101"}', 200, 'probe_auth_failed'],
])('names the cause of %s', async (body, status, reason) => {
  reply(body, status);
  expect(await cardGatewayHealth(database([]))).toMatchObject({
    ok: false,
    reason,
  });
});

it('forgives one lost request', async () => {
  send.mockRejectedValueOnce(new Error('lost'));
  reply('{"API_RESPONSE":"157"}');
  expect(await cardGatewayHealth(database([]))).toMatchObject({ ok: true });
  send.mockRejectedValue(new Error('lost'));
  expect(await cardGatewayHealth(database([]))).toMatchObject({
    reason: 'probe_unreachable',
  });
});

it('fails when charges get no answer although the lookup works, until that is old', async () => {
  const rows = (minutes: number) => [
    payment('submitted', minutes),
    payment('declined', minutes, { outage: true }),
    payment('finalizing', minutes),
  ];
  reply('{"API_RESPONSE":"157"}');
  expect(await cardGatewayHealth(database(rows(20)))).toMatchObject({
    ok: false,
    reason: 'transactions_failing',
    faults: 3,
  });
  reply('{"API_RESPONSE":"157"}');
  expect(await cardGatewayHealth(database(rows(500)))).toMatchObject({
    ok: true,
  });
});
