/**
 * Brevo as a mail provider: `POST /smtp/email` and the remaining credits.
 * The sender domain must be verified in Brevo, hence its own BREVO_FROM_EMAIL.
 */
import type { EmailSendOptions } from './deps';

const API = 'https://api.brevo.com/v3';

export class BrevoMailError extends Error {
  constructor(readonly status: number) {
    // The answer of Brevo can repeat the address, so only the status is kept.
    super(`Brevo refused the mail: HTTP ${status}`);
    this.name = 'BrevoMailError';
  }
}

const list = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value : (value?.split(',') ?? []))
    .map((email) => ({ email: email.trim() }))
    .filter(({ email }) => email);

export function brevoMailReady(): boolean {
  return !!process.env.BREVO_API_KEY && !!process.env.BREVO_FROM_EMAIL;
}

export async function sendBrevoMail(mail: EmailSendOptions): Promise<void> {
  const cc = list(mail.cc),
    bcc = list(mail.bcc),
    name = process.env.BREVO_FROM_NAME;
  const response = await fetch(`${API}/smtp/email`, {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY ?? '',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sender: {
        email: process.env.BREVO_FROM_EMAIL,
        ...(name ? { name } : {}),
      },
      to: list(mail.to),
      subject: mail.subject,
      htmlContent: mail.html,
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(mail.replyTo ? { replyTo: { email: mail.replyTo } } : {}),
      ...(mail.headers ? { headers: mail.headers } : {}),
    }),
    signal: AbortSignal.timeout(30_000),
  });
  await response.arrayBuffer().catch(() => undefined);
  if (response.status !== 200 && response.status !== 201)
    throw new BrevoMailError(response.status);
}

/** Remaining mail credits. Null for a plan without a number or an answer of another shape. */
export async function brevoMailCredits(): Promise<number | null> {
  const response = await fetch(`${API}/account`, {
    headers: {
      'api-key': process.env.BREVO_API_KEY ?? '',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new BrevoMailError(response.status);
  const body: unknown = await response.json().catch(() => null);
  const plan =
    body && typeof body === 'object' && 'plan' in body ? body.plan : null;
  const credits = (Array.isArray(plan) ? plan : []).flatMap((entry: unknown) =>
    entry &&
    typeof entry === 'object' &&
    'credits' in entry &&
    typeof entry.credits === 'number' &&
    !('type' in entry && entry.type === 'sms')
      ? [entry.credits]
      : []
  );
  return credits.length ? Math.min(...credits) : null;
}
