/**
 * Mail over two providers. A project switches it on with
 * `setEmailDeps({ sendEmail: routeEmail })`; without it mail keeps going to SMTP alone.
 *
 * Transactional mail goes to SMTP first and to Brevo when SMTP cannot take it now.
 * Bulk mail goes to Brevo only and waits for the next attempt when Brevo is down,
 * because bulk volume is what gets an SMTP account blocked. Without Brevo all mail uses SMTP.
 *
 *   EMAIL_BREVO_FALLBACK_ENABLED=true   Brevo may send (needs BREVO_API_KEY, BREVO_FROM_EMAIL)
 *   EMAIL_TRANSACTIONAL_PRIMARY=brevo   transactional mail tries Brevo first
 *   EMAIL_BULK_SPILL_TO_SMTP=true       bulk mail may use SMTP when Brevo fails
 *   SMTP_FALLBACK_COOLDOWN_SECONDS, BREVO_FALLBACK_COOLDOWN_SECONDS   pause after a failure, 900
 */
import { createLogger } from '../infra/logger';
import { getRequestRedis } from '../infra/redis';
import { BrevoMailError, brevoMailReady, sendBrevoMail } from './brevo';
import type { EmailSendOptions } from './deps';
import {
  PermanentEmailError,
  getTransport,
  isPermanentEmailError,
  sendSmtp,
} from './transport';

const logger = createLogger('email-router');

export type MailProvider = 'smtp' | 'brevo';

const on = (name: string) => process.env[name]?.trim().toLowerCase() === 'true';

export function mailOrder(bulk: boolean): MailProvider[] {
  if (bulk) {
    // An installation without Brevo has one provider for everything.
    if (!configured('brevo')) return ['smtp'];
    return on('EMAIL_BULK_SPILL_TO_SMTP') ? ['brevo', 'smtp'] : ['brevo'];
  }
  return process.env.EMAIL_TRANSACTIONAL_PRIMARY === 'brevo'
    ? ['brevo', 'smtp']
    : ['smtp', 'brevo'];
}

function configured(provider: MailProvider): boolean {
  return provider === 'smtp'
    ? getTransport() !== null
    : on('EMAIL_BREVO_FALLBACK_ENABLED') && brevoMailReady();
}

/**
 * Whether a campaign has a provider meant for its volume. SMTP counts only when the owner
 * allowed it with EMAIL_BULK_SPILL_TO_SMTP.
 */
export function bulkMailReady(): boolean {
  return (
    configured('brevo') ||
    (on('EMAIL_BULK_SPILL_TO_SMTP') && configured('smtp'))
  );
}

const breaker = (provider: MailProvider) => `email:${provider}:breaker`;
function cooldown(provider: MailProvider): number {
  const seconds = Number(
    process.env[`${provider.toUpperCase()}_FALLBACK_COOLDOWN_SECONDS`]
  );
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 900;
}
async function paused(provider: MailProvider): Promise<boolean> {
  try {
    return (await getRequestRedis()?.exists(breaker(provider))) === 1;
  } catch {
    return false;
  }
}
async function pause(provider: MailProvider): Promise<void> {
  try {
    await getRequestRedis()?.set(
      breaker(provider),
      '1',
      'EX',
      cooldown(provider)
    );
  } catch {
    // The next message finds out by itself.
  }
}

/** A rejected recipient or sender fails everywhere. The rest is the state of one provider. */
function permanent(error: unknown): boolean {
  return (
    isPermanentEmailError(error) ||
    // 401 and 403 are a wrong key of ours, 402 and 429 a used up quota.
    (error instanceof BrevoMailError &&
      error.status >= 400 &&
      error.status < 500 &&
      ![401, 402, 403, 408, 429].includes(error.status))
  );
}

export async function routeEmail(mail: EmailSendOptions): Promise<void> {
  let failure: unknown = null;
  for (const provider of mailOrder(mail.bulk === true)) {
    if (!configured(provider) || (await paused(provider))) continue;
    try {
      await (provider === 'smtp' ? sendSmtp(mail) : sendBrevoMail(mail));
      return;
    } catch (error) {
      if (permanent(error))
        throw isPermanentEmailError(error)
          ? error
          : new PermanentEmailError(
              error instanceof Error ? error.message : 'Mail refused',
              { cause: error }
            );
      failure = error;
      await pause(provider);
      logger.warn('Mail provider failed and pauses', {
        provider,
        bulk: mail.bulk === true,
        seconds: cooldown(provider),
        code:
          error instanceof BrevoMailError
            ? error.status
            : ((error as { code?: string } | null)?.code ?? 'unknown'),
      });
    }
  }
  if (failure) throw failure;
  throw new Error(
    `No mail provider is available for ${mail.bulk ? 'bulk' : 'transactional'} mail`
  );
}
