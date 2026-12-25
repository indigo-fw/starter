import { listUnsubscribeHeaders, signEmailToken } from '../email-token';
import {
  enqueueEmail,
  enqueueInboxCode,
  enqueueTemplateEmail,
  startEmailWorker,
} from '../queue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Job = { name: string; data: Record<string, unknown> };
const controls = vi.hoisted(() => ({
  inbox: vi.fn(),
  jobs: [] as Job[],
  worker: undefined as undefined | ((job: Job) => Promise<void>),
  send: vi.fn(),
  policy: vi.fn(),
  read: vi.fn(),
  available: vi.fn(),
  current: vi.fn(),
  render: vi.fn(),
}));
vi.mock('../../auth/inbox-change', () => ({ inboxLetter: controls.inbox }));
vi.mock('../../infra/queue', () => ({
  createQueue: () => ({
    add: async (name: string, data: Job['data'], options: unknown) => {
      controls.policy(options);
      controls.jobs.push({ name, data });
    },
  }),
  createWorker: (_name: string, worker: typeof controls.worker) => {
    controls.worker = worker;
  },
}));
vi.mock('../deps', () => ({
  getEmailDeps: () => ({ getBranding: async () => ({}) }),
  ownerNoticeCurrent: controls.current,
}));
vi.mock('../transport', () => ({
  isAnonymizedAddress: () => false,
  isValidEmail: () => true,
  isPermanentEmailError: () => false,
  sendEmail: controls.send,
}));
vi.mock('../template', () => ({ renderTemplate: controls.render }));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('../delivery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../delivery')>()),
  deliveryRevision: controls.read,
  accountDeliveryAllowed: controls.available,
}));
const origin = 'https://example.test';
vi.mock('../channels', () => ({
  buildUnsubscribe: async (uid: string, channel: string) => {
    const url =
      origin + '/api/email/unsubscribe?token=' + signEmailToken(uid, channel);
    return { url, headers: listUnsubscribeHeaders(url) };
  },
}));
afterEach(() => {
  vi.unstubAllEnvs();
});
const to = 'fixture@example.test',
  opts = { userId: 'owner', channel: 'newsletter' };
const raw = { to, subject: 'Test', html: '<p>Text</p>' };
beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_URL', origin);
  vi.stubEnv('BETTER_AUTH_SECRET', 'synthetic-local-email-signing-fixture');
  controls.jobs.length = 0;
  vi.resetAllMocks();
  controls.render.mockResolvedValue({ subject: 'Test', html: 'body' });
  controls.read.mockResolvedValue('first');
  controls.available.mockResolvedValue(true);
  controls.current.mockResolvedValue(true);
  startEmailWorker();
});
function deliver(index = 0) {
  const item = controls.jobs[index];
  if (!item || !controls.worker) throw Error('Missing test mail');
  return controls.worker(item);
}
it('suppresses a queued send and a retry after the original consent changes', async () => {
  await enqueueTemplateEmail(to, 'newsletter', {}, 'en', opts);
  await enqueueEmail({ ...raw, ...opts });
  expect(controls.jobs).toHaveLength(2);
  controls.send.mockRejectedValueOnce(Error('Temporary failure'));
  await expect(deliver(1)).rejects.toThrow('Email delivery failed');
  controls.read.mockResolvedValue(null);
  await deliver(1);
  await deliver();
  controls.read.mockResolvedValue('second');
  await deliver();
  expect(controls.send).toHaveBeenCalledTimes(1);
});
it('rechecks after rendering and refuses unbound older bulk jobs', async () => {
  await enqueueTemplateEmail(to, 'newsletter', {}, 'en', opts);
  controls.render.mockImplementation(async () => {
    controls.read.mockResolvedValue(null);
    return { subject: 'Test', html: 'body' };
  });
  await deliver();
  controls.jobs.push({
    name: 'send-raw',
    data: {
      ...raw,
      headers: { 'List-Unsubscribe': '<https://example.test/unsubscribe>' },
    },
  });
  await deliver(1);
  expect(controls.send).not.toHaveBeenCalled();
});
it('does not deliver on a failed consent read and allows a later checked retry', async () => {
  await enqueueTemplateEmail(to, 'newsletter', {}, 'en', opts);
  controls.read.mockRejectedValueOnce(Error('Store unavailable'));
  await expect(deliver()).rejects.toThrow();
  expect(controls.send).not.toHaveBeenCalled();
  await deliver();
  expect(controls.send).toHaveBeenCalledOnce();
});
it('refuses missing account or channel, mixed recipients and personalized header overrides', async () => {
  await enqueueEmail({ ...raw, channel: 'newsletter' });
  await enqueueEmail({ ...raw, ...opts, channel: '' });
  await enqueueTemplateEmail(
    [to, 'another@example.test'],
    'newsletter',
    {},
    'en',
    opts
  );
  await enqueueEmail({
    ...raw,
    ...opts,
    headers: { 'list-unsubscribe': 'different' },
  });
  expect(controls.jobs).toHaveLength(0);
});
it('keeps password resets independent of channel preferences', async () => {
  await enqueueTemplateEmail(to, 'password-reset', {}, 'en', {
    accountId: 'owner',
  });
  await deliver();
  expect(controls.read).not.toHaveBeenCalled();
  expect(controls.send).toHaveBeenCalledOnce();
});

it('withholds a notice after a change of address or erasure and checks every attempt', async () => {
  await enqueueEmail({ ...raw, accountId: 'owner' });
  expect(controls.jobs[0]?.data.accountId).toBe('owner');
  controls.available.mockResolvedValue(false);
  await deliver();
  expect(controls.send).not.toHaveBeenCalled();
  controls.available.mockResolvedValue(true);
  await deliver();
  expect(controls.send).toHaveBeenCalledOnce();
});
it('refuses old unbound login links and rechecks after rendering', async () => {
  await enqueueTemplateEmail(to, 'verify-email', {}, 'en', {
    accountId: 'owner',
  });
  controls.render.mockImplementation(async () => {
    controls.available.mockResolvedValue(false);
    return { subject: 'Test', html: 'body' };
  });
  await deliver();
  controls.jobs.push({
    name: 'send-template',
    data: { to, template: 'password-reset', data: {}, locale: 'en' },
  });
  controls.available.mockResolvedValue(true);
  await deliver(1);
  expect(controls.send).not.toHaveBeenCalled();
});
it('rejects mixed bindings and multiple account recipients', async () => {
  await enqueueTemplateEmail(
    [to, 'other@example.test'],
    'verify-email',
    {},
    'en',
    { accountId: 'owner' }
  );
  await enqueueTemplateEmail(to, 'password-reset', {});
  await enqueueEmail({ ...raw, ...opts, accountId: 'owner' });
  await enqueueEmail({ ...raw, accountId: '' });
  expect(controls.jobs).toHaveLength(0);
});

it.each([
  'subscription-expiring',
  'subscription-expired',
  'subscription-canceled',
  'trial-ending',
])(
  'requires the same account and organization on every %s attempt',
  async (template) => {
    const owner = {
      accountId: 'user',
      ownerOrganizationId: 'org',
      ownerRevision: 'a'.repeat(64),
    };
    await enqueueTemplateEmail(to, template, {});
    await enqueueTemplateEmail(to, template, {}, 'en', { accountId: 'user' });
    expect(controls.jobs).toHaveLength(0);
    await enqueueTemplateEmail(to, template, {}, 'en', owner);
    expect(controls.jobs[0]?.data).toMatchObject(owner);
    expect(controls.current).toHaveBeenCalledWith(
      'org',
      template,
      owner.ownerRevision,
      {}
    );
    controls.available.mockResolvedValue(false);
    await deliver();
    expect(controls.available).toHaveBeenLastCalledWith(
      'user',
      to,
      template,
      {},
      'org'
    );
    expect(controls.send).not.toHaveBeenCalled();
    controls.available.mockResolvedValue(true);
    controls.current.mockResolvedValue(false);
    await deliver();
    expect(controls.send).not.toHaveBeenCalled();
    controls.current.mockResolvedValue(true);
    await deliver();
    expect(controls.send).toHaveBeenCalledOnce();
    controls.jobs.push({
      name: 'send-template',
      data: { to, template, data: {}, locale: 'en', accountId: 'user' },
    });
    await deliver(1);
    expect(controls.send).toHaveBeenCalledOnce();
  }
);

it('drops pre-upgrade owner jobs without a term and propagates lookup outages for retry', async () => {
  const owner = { accountId: 'user', ownerOrganizationId: 'org' };
  const template = 'subscription-expiring';
  await enqueueTemplateEmail(to, template, {}, 'en', owner);
  expect(controls.jobs).toHaveLength(0);
  controls.jobs.push({
    name: 'send-template',
    data: { to, template, data: {}, locale: 'en', ...owner },
  });
  await deliver();
  expect(controls.send).not.toHaveBeenCalled();
  await enqueueTemplateEmail(to, template, {}, 'en', {
    ...owner,
    ownerRevision: 'b'.repeat(64),
  });
  controls.current.mockRejectedValueOnce(Error('temporary database outage'));
  await expect(deliver(1)).rejects.toThrow();
  expect(controls.send).not.toHaveBeenCalled();
});

it.each([
  'recipient',
  'channel',
  'origin',
  'body',
  'missing',
  'control',
  'duplicate',
  'expired',
  'path',
  'extra',
])('withholds bulk mail on an opt-out mismatch (%s)', async (fault) => {
  await enqueueTemplateEmail(to, 'newsletter', {}, 'en', opts);
  await deliver();
  expect(controls.send).toHaveBeenCalledOnce();
  const job = controls.jobs[0];
  if (!job) throw Error('Missing fixture');
  const token = signEmailToken(
    fault === 'recipient' ? 'someone' : opts.userId,
    fault === 'channel' ? 'alerts' : opts.channel,
    fault === 'expired' ? -10 : 60000
  );
  const url =
    (fault === 'origin' ? 'https://other.example.test' : origin) +
    (fault === 'path' ? '/wrong' : '/api/email/unsubscribe') +
    '?token=' +
    token +
    (fault === 'extra' ? '&token=again' : '');
  const headers = listUnsubscribeHeaders(url);
  if (fault === 'control') headers['List-Unsubscribe-Post'] = 'wrong';
  if (fault === 'duplicate') headers['list-unsubscribe'] = '<another>';
  job.data.headers = headers;
  job.data.data =
    fault === 'missing'
      ? {}
      : { unsubscribeUrl: fault === 'body' ? url + 'x' : url };
  await deliver();
  expect(controls.send).toHaveBeenCalledOnce();
});
it('rechecks a raw bulk link after a site change', async () => {
  await enqueueEmail({ ...raw, ...opts });
  await deliver();
  expect(controls.send).toHaveBeenCalledOnce();
  vi.stubEnv('BETTER_AUTH_URL', 'https://new.example.test');
  await deliver();
  expect(controls.send).toHaveBeenCalledOnce();
});

it('keeps retries while removing signed bulk messages on both terminal outcomes', async () => {
  await enqueueTemplateEmail(to, 'newsletter', {}, 'en', opts);
  await enqueueEmail({ ...raw, ...opts });
  await enqueueEmail(raw);
  const privateJob = {
    attempts: 6,
    backoff: { type: 'exponential', delay: 300000 },
    removeOnComplete: true,
    removeOnFail: true,
  };
  expect(controls.policy).toHaveBeenNthCalledWith(1, privateJob);
  expect(controls.policy).toHaveBeenNthCalledWith(2, privateJob);
  expect(controls.policy).toHaveBeenNthCalledWith(3, {
    attempts: 6,
    backoff: privateJob.backoff,
  });
});

it.each(['raw', 'template'])(
  'checks the %s opt-out link after a slow consent lookup',
  async (kind) => {
    if (kind === 'raw') await enqueueEmail({ ...raw, ...opts });
    else await enqueueTemplateEmail(to, 'newsletter', {}, 'en', opts);
    controls.read.mockImplementationOnce(async () => {
      vi.stubEnv('BETTER_AUTH_URL', 'https://other.example.test');
      return 'first';
    });
    await deliver();
    expect(controls.send).not.toHaveBeenCalled();
    vi.stubEnv('BETTER_AUTH_URL', origin);
    await deliver();
    expect(controls.send).toHaveBeenCalledOnce();
  }
);

it('rechecks private inbox changes before worker delivery with no stored code or custom HTML', async () => {
  const job = {
    owner: crypto.randomUUID(),
    browserId: 'browser',
    newEmail: to,
    requestId: crypto.randomUUID(),
    destination: 'new' as const,
  };
  controls.inbox.mockResolvedValue({ to, subject: 'Change', html: 'code' });
  await enqueueInboxCode(job);
  expect(controls.jobs).toEqual([{ name: 'inbox-code', data: job }]);
  expect(controls.policy).toHaveBeenCalledWith(
    expect.objectContaining({ removeOnComplete: true, removeOnFail: true })
  );
  controls.inbox.mockResolvedValue(null);
  await deliver();
  expect(controls.send).not.toHaveBeenCalled();
  await expect(enqueueInboxCode(job)).rejects.toThrow();
  expect(controls.jobs).toHaveLength(1);
});
