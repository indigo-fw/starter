import { announceInSlack, escapeSlackText, processSlackJob } from '../index';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const enqueue = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../infra/db-queue', () => ({
  enqueueTaskOnce: enqueue,
  startDbQueueWorker: vi.fn(),
}));
vi.mock('@/server/db', () => ({
  db: { update: () => ({ set: () => ({ where: async () => undefined }) }) },
}));
const request = vi.fn<typeof fetch>();
const hook = 'https://hooks.slack.com/services/synthetic';
const message = { channel: 'sales', key: 'one', text: 'Sale' };
const job = { ...message, id: 'sales:one' };

beforeEach(() => {
  vi.stubGlobal('fetch', request);
  vi.stubEnv('EMAIL_DRY_RUN', '');
  vi.stubEnv('MOCK_AI', 'false');
  vi.stubEnv('INDIGO_ROBOTS_PROFILE', '');
  vi.stubEnv('SLACK_SALES_WEBHOOK_URL', hook);
  request.mockImplementation(async () => new Response('ok'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('needs a real Slack webhook and no hold, both when queued and when sent', async () => {
  for (const [name, value] of [
    ['SLACK_SALES_WEBHOOK_URL', ''],
    ['SLACK_SALES_WEBHOOK_URL', 'https://hooks.slack.com.example.test/x'],
    ['SLACK_SALES_WEBHOOK_URL', 'http://hooks.slack.com/services/x'],
    ['EMAIL_DRY_RUN', '1'],
    ['MOCK_AI', 'true'],
  ] as const) {
    vi.stubEnv(name, value);
    expect(await announceInSlack(message)).toBe(false);
    await processSlackJob(job, 'task');
    vi.stubEnv(name, name === 'SLACK_SALES_WEBHOOK_URL' ? hook : '');
  }
  expect(enqueue).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  await processSlackJob(job, 'task');
  expect(request).toHaveBeenCalledTimes(1);
});

it('retries a refusal but never a message Slack may already have', async () => {
  request.mockImplementationOnce(async () => new Response('', { status: 503 }));
  await expect(processSlackJob(job, 'task')).rejects.toThrow('HTTP 503');
  request.mockRejectedValueOnce(
    Object.assign(new Error('timeout'), { name: 'TimeoutError' })
  );
  await expect(processSlackJob(job, 'task')).resolves.toBeUndefined();
  request.mockClear();
  await processSlackJob({ ...job, posting: true }, 'task');
  expect(request).not.toHaveBeenCalled();
});

it('escapes what people write', () => {
  expect(escapeSlackText('<!channel> & <https://x|y>')).toBe(
    '&lt;!channel&gt; &amp; &lt;https://x|y&gt;'
  );
});
