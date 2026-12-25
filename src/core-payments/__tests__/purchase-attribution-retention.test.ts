import {
  PURCHASE_ATTRIBUTION_RETENTION_CRON,
  runPurchaseAttributionRetention,
  startPurchaseAttributionRetentionWorker,
} from '../jobs/purchase-attribution-retention';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  purge: vi.fn<() => Promise<number>>(),
  maintain: vi.fn(),
  register: vi.fn(),
}));
vi.mock('../lib/purchase-attribution', () => ({
  purgeExpiredPurchaseAttributions: mocks.purge,
}));
vi.mock('../lib/purchase-delivery', () => ({
  maintainGa4PurchaseDeliveries: mocks.maintain,
}));
vi.mock('@/core/lib/infra/cron', () => ({
  registerCronJob: mocks.register,
}));
vi.mock('@/server/db', () => ({ db: { synthetic: true } }));

beforeEach(() => vi.resetAllMocks());

it('registers on the shared scheduler without deleting or starting services on import', () => {
  expect(mocks.purge).not.toHaveBeenCalled();
  expect(mocks.register).not.toHaveBeenCalled();
  startPurchaseAttributionRetentionWorker();
  expect(mocks.register).toHaveBeenCalledExactlyOnceWith({
    ...PURCHASE_ATTRIBUTION_RETENTION_CRON,
    handler: runPurchaseAttributionRetention,
  });
  expect(mocks.purge).not.toHaveBeenCalled();
});

it('drains complete batches with one cutoff and stops after a partial batch', async () => {
  mocks.purge.mockResolvedValueOnce(500).mockResolvedValueOnce(12);
  await runPurchaseAttributionRetention();
  expect(mocks.purge).toHaveBeenCalledTimes(2);
  expect(mocks.purge.mock.calls[0]).toEqual(mocks.purge.mock.calls[1]);
  expect(mocks.maintain).toHaveBeenCalledExactlyOnceWith(
    { synthetic: true },
    expect.any(Date)
  );
});

it('leaves a large backlog for the next scheduled tick', async () => {
  mocks.purge.mockResolvedValue(500);
  await runPurchaseAttributionRetention();
  expect(mocks.purge).toHaveBeenCalledTimes(10);
});

it('propagates storage failure so the scheduler cannot report successful cleanup', async () => {
  mocks.purge.mockRejectedValueOnce(new Error('Synthetic storage unavailable'));
  await expect(runPurchaseAttributionRetention()).rejects.toThrow(
    'Synthetic storage unavailable'
  );
  expect(mocks.purge).toHaveBeenCalledTimes(1);
});
