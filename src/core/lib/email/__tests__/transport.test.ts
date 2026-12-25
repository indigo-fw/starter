import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { sendMail, log } = vi.hoisted(() => ({
  sendMail: vi.fn(),
  log: vi.fn(),
}));
vi.mock('../../infra/logger', () => ({ createLogger: () => ({ info: log }) }));

vi.mock('nodemailer', () => ({
  default: {
    createTransport: () => ({ sendMail }),
    getTestMessageUrl: () => 'https://example.invalid/private-preview',
  },
}));

beforeAll(() => {
  vi.stubEnv('SMTP_HOST', '127.0.0.1');
  vi.stubEnv('EMAIL_DRY_RUN', undefined);
  vi.stubEnv('INDIGO_ROBOTS_PROFILE', undefined);
});

afterAll(() => vi.unstubAllEnvs());

describe('SMTP failure classification', () => {
  it.each([
    ['EENVELOPE', 450],
    ['EAUTH', 454],
  ])('retains retryable SMTP %s %s responses', async (code, responseCode) => {
    const { sendEmail } = await import('../transport');
    const failure = Object.assign(new Error('Temporary SMTP failure'), {
      code,
      responseCode,
    });
    sendMail.mockRejectedValueOnce(failure);

    await expect(
      sendEmail('member@example.invalid', 'Test', '<p>Test</p>')
    ).rejects.toBe(failure);
  });

  it.each([
    ['EENVELOPE', 550],
    ['EAUTH', 535],
    ['EENVELOPE', undefined],
  ])('wraps permanent SMTP %s %s failures', async (code, responseCode) => {
    const { PermanentEmailError, sendEmail } = await import('../transport');
    sendMail.mockRejectedValueOnce(
      Object.assign(new Error('SMTP rejected'), {
        code,
        responseCode,
      })
    );

    await expect(
      sendEmail('member@example.invalid', 'Test', '<p>Test</p>')
    ).rejects.toBeInstanceOf(PermanentEmailError);
  });
});

it('does not log the test mailbox preview after accepting a message', async () => {
  log.mockClear();
  sendMail.mockResolvedValueOnce({ messageId: 'synthetic' });
  const { sendEmail } = await import('../transport');
  await sendEmail(
    'member@example.invalid',
    'Private subject',
    '<p>Private</p>'
  );
  expect(log).not.toHaveBeenCalled();
});
it('keeps recipient and subject details out of dry run logs', async () => {
  vi.resetModules();
  vi.stubEnv('EMAIL_DRY_RUN', '1');
  try {
    log.mockClear();
    sendMail.mockClear();
    const { sendEmail } = await import('../transport');
    await sendEmail(
      ['a@example.invalid', 'b@example.invalid'],
      'Private subject',
      '<p>Private</p>'
    );
    expect(sendMail).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([
      ['[EMAIL DRY RUN]', { recipientCount: 2 }],
    ]);
  } finally {
    vi.stubEnv('EMAIL_DRY_RUN', undefined);
    vi.resetModules();
  }
});
