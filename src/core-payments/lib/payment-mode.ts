/**
 * Whether money may move, decided in one place. Two settings, both off by default:
 *
 * PAYMENTS_MODE=live      real gateways with the live credentials. Anything else is test mode.
 * IS_PRIMARY_BILLER=true  this installation, and only this one, renews, retries and reconciles.
 *
 * NODE_ENV decides neither: a copy of the production environment is a production build too.
 */
import { TRPCError } from '@trpc/server';

import { isTestAddress } from '@/core/lib/infra/test-address';

export { isTestAddress };

type Env = Record<string, string | undefined>;
export type PaymentMode = 'test' | 'live';

const text = (env: Env, name: string) => env[name]?.trim() ?? '';

function configuredMode(env: Env): PaymentMode | null {
  const value = text(env, 'PAYMENTS_MODE').toLowerCase();
  return !value || value === 'test' ? 'test' : value === 'live' ? 'live' : null;
}

/** An unreadable value counts as test mode here. Charges are refused for it below. */
export function paymentMode(env: Env = process.env): PaymentMode {
  return configuredMode(env) ?? 'test';
}

export function isPrimaryBiller(env: Env = process.env): boolean {
  return text(env, 'IS_PRIMARY_BILLER') === 'true';
}

/** Why this can never be the real shop, or null. */
function notForSale(env: Env) {
  return text(env, 'MOCK_AI') === 'true'
    ? 'while MOCK_AI=true'
    : isTestAddress(
          text(env, 'BETTER_AUTH_URL') || text(env, 'NEXT_PUBLIC_APP_URL')
        )
      ? 'on a local or staging address'
      : null;
}

const LIVE_CREDENTIALS = [
  'INOVIO_USERNAME',
  'INOVIO_PASSWORD',
  'INOVIO_GATEWAY_API_SECRET',
  'NOWPAYMENTS_API_KEY',
  'NOWPAYMENTS_IPN_SECRET',
];

/**
 * Why no charge may start here, or null. The text names settings and never their values.
 * It is meant for staff; customers of a live site get a neutral sentence instead.
 */
export function paymentRefusal(env: Env = process.env): string | null {
  const mode = configuredMode(env);
  if (!mode) return 'PAYMENTS_MODE must be test or live';
  const reason = notForSale(env);
  if (reason) {
    if (mode === 'live') return `PAYMENTS_MODE=live is refused ${reason}`;
    const live = LIVE_CREDENTIALS.find((name) => text(env, name));
    if (live || text(env, 'STRIPE_SECRET_KEY').startsWith('sk_live_'))
      return `Live payment credentials are refused ${reason}: remove ${live ?? 'the live STRIPE_SECRET_KEY'} and use the test credentials`;
  }
  if (mode === 'live' && !isPrimaryBiller(env))
    return 'Live payments need IS_PRIMARY_BILLER=true, on exactly one installation';
  const stripe = text(env, 'STRIPE_SECRET_KEY');
  if (mode === 'test' && stripe.startsWith('sk_live_'))
    return 'A live STRIPE_SECRET_KEY needs PAYMENTS_MODE=live';
  return null;
}

/** Every request to a gateway passes here first. */
export function assertPaymentsAllowed(env: Env = process.env): void {
  const reason = paymentRefusal(env);
  if (reason)
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: reason });
}

/** Kept in `raw_request`. A payment without it is a real one. */
export function paymentMark(env: Env = process.env): { test?: true } {
  return paymentMode(env) === 'test' ? { test: true } : {};
}
export function isTestPayment(rawRequest: unknown): boolean {
  return (
    typeof rawRequest === 'object' &&
    rawRequest !== null &&
    'test' in rawRequest &&
    rawRequest.test === true
  );
}

export interface PaymentNotice {
  kind: 'test' | 'refused';
  /** The setting to correct. Left out on a public site, where only customers read it. */
  reason: string | null;
}
/** What a page that sells something has to say about this installation. */
export function paymentNotice(env: Env = process.env): PaymentNotice | null {
  const reason = paymentRefusal(env);
  if (reason)
    return { kind: 'refused', reason: notForSale(env) ? reason : null };
  return paymentMode(env) === 'test' ? { kind: 'test', reason: null } : null;
}

/** NOWPayments has its own host and its own accounts for tests. */
export function nowPaymentsConfig(env: Env = process.env) {
  const test = paymentMode(env) === 'test';
  const prefix = test ? 'NOWPAYMENTS_TEST_' : 'NOWPAYMENTS_';
  return {
    apiBase: test
      ? 'https://api-sandbox.nowpayments.io'
      : 'https://api.nowpayments.io',
    apiKey: text(env, prefix + 'API_KEY'),
    ipnSecret: text(env, prefix + 'IPN_SECRET'),
  };
}
export function nowPaymentsConfigured(env: Env = process.env): boolean {
  const { apiKey, ipnSecret } = nowPaymentsConfig(env);
  return !!apiKey && !!ipnSecret && !paymentRefusal(env);
}
