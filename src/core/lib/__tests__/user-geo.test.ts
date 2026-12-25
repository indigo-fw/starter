// @vitest-environment node
import { syncUserGeo } from '../analytics/user-geo';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  row: {} as Record<string, string | null>,
  saved: [] as Record<string, unknown>[],
  detect: vi.fn(),
}));
vi.mock('@/core/lib/infra/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn() }),
}));
vi.mock('@/core/lib/analytics/geo', () => ({ detectGeo: state.detect }));
vi.mock('@/server/db', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [state.row] }) }),
    }),
    update: () => ({
      set: (value: Record<string, unknown>) => ({
        where: async () => void state.saved.push(value),
      }),
    }),
  },
}));

const headers = new Headers({ 'x-forwarded-for': '8.8.8.8' });
beforeEach(() => {
  state.saved.length = 0;
  state.detect.mockReset();
  state.row = {
    lastIp: '8.8.8.8',
    country: 'DE',
    state: null,
    preferredCurrency: 'EUR',
  };
});

it('reads a known region without asking or writing, also without a time zone', async () => {
  expect(await syncUserGeo('member', headers)).toEqual({
    synced: false,
    country: 'DE',
    state: null,
  });
  expect(state.detect).not.toHaveBeenCalled();
  expect(state.saved).toEqual([]);
});

it('asks for a missing US state until it is known and writes only an answer', async () => {
  state.row.country = 'US';
  state.detect.mockResolvedValueOnce({ country: 'US' });
  expect(await syncUserGeo('member', headers)).toMatchObject({ synced: false });
  expect(state.saved).toEqual([]);
  state.detect.mockResolvedValueOnce({ country: 'US', state: 'TX' });
  expect(await syncUserGeo('member', headers)).toEqual({
    synced: true,
    country: 'US',
    state: 'TX',
  });
  expect(state.saved).toHaveLength(1);
});

it('drops the state of the former country after a move', async () => {
  Object.assign(state.row, { lastIp: '1.1.1.1', country: 'US', state: 'TX' });
  state.detect.mockResolvedValue({ country: 'SK' });
  expect(await syncUserGeo('member', headers)).toEqual({
    synced: true,
    country: 'SK',
    state: null,
  });
});

it('keeps the known region when the lookup fails at a new address', async () => {
  Object.assign(state.row, { lastIp: '1.1.1.1', country: 'US', state: 'TX' });
  state.detect.mockResolvedValue({});
  expect(await syncUserGeo('member', headers)).toMatchObject({
    country: 'US',
    state: 'TX',
  });
});
