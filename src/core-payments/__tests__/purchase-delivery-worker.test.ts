import { startPurchaseDeliveryWorker } from '../jobs/purchase-delivery';
import type { PurchaseDeliveryConfig } from '../lib/purchase-delivery';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: undefined as PurchaseDeliveryConfig | undefined,
  register:
    vi.fn<
      (job: {
        name: string;
        pattern: string;
        handler: () => Promise<void>;
      }) => void
    >(),
  discover: vi.fn(),
  deliver: vi.fn(),
}));
vi.mock('../deps', () => ({
  getPaymentsDeps: () => ({ purchaseAnalytics: { delivery: mocks.config } }),
}));
vi.mock('../lib/purchase-delivery', () => ({
  discoverGa4Purchases: mocks.discover,
  deliverNextGa4Purchase: mocks.deliver,
}));
vi.mock('@/core/lib/infra/cron', () => ({ registerCronJob: mocks.register }));
vi.mock('@/server/db', () => ({ db: { synthetic: true } }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.config = undefined;
});

it('keeps the scheduler inactive without delivery configuration', () => {
  startPurchaseDeliveryWorker();
  expect(mocks.register).not.toHaveBeenCalled();
});

it('registers the configured worker, advances discovery and stops when delivery is disabled', async () => {
  const config: PurchaseDeliveryConfig = {
    deploymentId: crypto.randomUUID(),
    resolvePolicy: async () => null,
    readEvidence: async () => null,
    readAmounts: async () => null,
    transport: vi.fn(),
  };
  const cursor = crypto.randomUUID();
  mocks.config = config;
  mocks.discover
    .mockResolvedValueOnce({ after: cursor, queued: 1, failed: 0 })
    .mockResolvedValueOnce({ after: null, queued: 0, failed: 0 });
  mocks.deliver.mockResolvedValueOnce('submitted').mockResolvedValue('empty');
  startPurchaseDeliveryWorker();
  const [job] = mocks.register.mock.calls[0] ?? [];
  if (!job) throw new Error('Delivery worker was not registered');
  await job.handler();
  await job.handler();
  mocks.config = undefined;
  await job.handler();
  expect(mocks.discover.mock.calls).toEqual([
    [{ synthetic: true }, config, null],
    [{ synthetic: true }, config, cursor],
  ]);
  expect(mocks.deliver).toHaveBeenCalledTimes(3);
  expect(mocks.deliver).toHaveBeenCalledWith(
    { synthetic: true },
    config,
    config.transport
  );
});
