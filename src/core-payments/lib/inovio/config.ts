import {
  assertPaymentsAllowed,
  paymentMode,
  paymentRefusal,
} from '../payment-mode';
import { TRPCError } from '@trpc/server';

export { cardPagePath, cardReturnPath } from './paths';

export const INOVIO = 'inovio';
export const INOVIO_API_VERSION = '4.14';

export interface InovioConfig {
  username: string;
  password: string;
  merchantAccount: string;
  site: string;
  /** Generic product of the merchant account. Every charge is sent as this line item. */
  product: string;
  /** Signs the one-time card tokens requested by the browser. */
  gatewaySecret: string;
  apiBase: string;
}

/** A replacement gateway is accepted on this machine only, for a local stub. */
function apiBase() {
  const custom = process.env.INOVIO_API_BASE?.trim();
  if (!custom) return 'https://api.inoviopay.com/payment';
  const url = URL.canParse(custom) ? new URL(custom) : null;
  if (
    !url ||
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'INOVIO_API_BASE may only name a local test gateway',
    });
  return custom.replace(/\/+$/, '');
}

/**
 * Inovio answers test and live accounts at the same address, so only the credentials tell
 * them apart. They have different names, and test mode never reads the live ones.
 */
const value = (name: string) =>
  process.env[
    (paymentMode() === 'test' ? 'INOVIO_TEST_' : 'INOVIO_') + name
  ]?.trim() ?? '';

function read(): Omit<InovioConfig, 'apiBase'> {
  return {
    username: value('USERNAME'),
    password: value('PASSWORD'),
    merchantAccount: value('MERCH_ACCT_ID'),
    site: value('SITE_ID'),
    product: value('PRODUCT_ID'),
    gatewaySecret: value('GATEWAY_API_SECRET'),
  };
}

/** Verifies postbacks. Optional, see `postback.ts` for what an unsigned one may do. */
export const inovioPostbackSecret = () => value('POSTBACK_SECRET');

/** Partial credentials never open the checkout. */
export function inovioConfigured(): boolean {
  return !paymentRefusal() && Object.values(read()).every(Boolean);
}

/** The only source of the credentials, so no gateway call escapes the payment mode. */
export function inovioConfig(): InovioConfig {
  assertPaymentsAllowed();
  if (!inovioConfigured())
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        paymentMode() === 'test'
          ? 'Card payments in test mode need the INOVIO_TEST_ settings'
          : 'Card payments are not configured',
    });
  return { ...read(), apiBase: apiBase() };
}
