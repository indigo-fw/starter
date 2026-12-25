import { checkCard, formatExpiry, formatNumber } from '../lib/inovio/browser';
import { orderReference, parseOrderReference } from '../lib/inovio/card-state';
import { inovioConfig, inovioConfigured } from '../lib/inovio/config';
import { parseInovioPostback } from '../lib/inovio/postback';
import {
  cardTokenCredentials,
  verifyInovioPostback,
} from '../lib/inovio/signature';
import { createHmac } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/server/db', () => ({ db: {} }));
afterEach(() => vi.unstubAllEnvs());

const names = [
  'INOVIO_TEST_USERNAME',
  'INOVIO_TEST_PASSWORD',
  'INOVIO_TEST_MERCH_ACCT_ID',
  'INOVIO_TEST_SITE_ID',
  'INOVIO_TEST_PRODUCT_ID',
  'INOVIO_TEST_GATEWAY_API_SECRET',
];

it.each(names)('stays closed without %s', (missing) => {
  for (const name of names) vi.stubEnv(name, name === missing ? ' ' : 'x');
  expect(inovioConfigured()).toBe(false);
  expect(() => inovioConfig()).toThrow('INOVIO_TEST_');
});

it('sends cards to no gateway but Inovio or a local stub', () => {
  for (const name of names) vi.stubEnv(name, 'x');
  expect(inovioConfig().apiBase).toBe('https://api.inoviopay.com/payment');
  vi.stubEnv('INOVIO_API_BASE', 'https://other.invalid/payment');
  expect(() => inovioConfig()).toThrow('local test gateway');
  vi.stubEnv('INOVIO_API_BASE', 'http://127.0.0.1:4999/payment/');
  expect(inovioConfig().apiBase).toBe('http://127.0.0.1:4999/payment');
});

it('accepts a postback only with the right signature over the exact body', () => {
  const secret = Buffer.from('0123456789abcdef0123').toString('base64');
  const body = '{"TYPE":"PURCHASE"}';
  const sign = (key: Buffer | string, format: 'hex' | 'base64') =>
    createHmac('sha256', key).update(body).digest(format);
  const check = (value: string, raw = body) =>
    verifyInovioPostback(raw, new Headers({ 'x-any-name': value }), secret);
  expect(check(sign(secret, 'hex'))).toBe(true);
  expect(check('sha256=' + sign(secret, 'base64'))).toBe(true);
  expect(check(sign(Buffer.from(secret, 'base64'), 'hex'))).toBe(true);
  expect(check(sign('wrong', 'hex'))).toBe(false);
  expect(check(sign(secret, 'hex'), body + ' ')).toBe(false);
  expect(verifyInovioPostback(body, new Headers(), secret)).toBe(false);
  expect(
    verifyInovioPostback(body, new Headers({ a: sign('', 'hex') }), '')
  ).toBe(false);
});

it('signs card token requests the way the gateway manual asks', () => {
  const made = cardTokenCredentials(
    { gatewaySecret: 'key', site: '77' },
    new Date('2026-12-23T01:02:03Z')
  );
  expect(made.timestamp).toBe('20261223010203');
  expect(made.signature).toBe(
    createHmac('sha256', 'key')
      .update('20261223010203' + made.uniqueId + '77')
      .digest('hex')
  );
});

it('keeps the attempt inside the order reference', () => {
  const id = crypto.randomUUID();
  const seen = new Set<string>();
  for (let attempt = 0; attempt < 16; attempt++) {
    const reference = orderReference(id, attempt);
    seen.add(reference);
    expect(parseOrderReference(reference)).toEqual({ paymentId: id, attempt });
  }
  expect(seen.size).toBe(16);
  expect(parseOrderReference('12')).toBeNull();
  expect(() => orderReference(id, 16)).toThrow();
});

it('reads every postback shape Inovio uses', () => {
  const expected = {
    type: 'PURCHASE',
    transId: '55',
    amountCents: 1999,
    currency: 'usd',
  };
  expect(
    parseInovioPostback(
      JSON.stringify({
        EVENT: {
          TYPE: 'PURCHASE',
          TRANS_AMOUNT: [],
          TRANSACTION: { TRANS_ID: 55 },
          PURCHASE_ORDER: { PO_VALUE: '19.99', CURR_CODE_ALPHA: 'USD' },
        },
      })
    )
  ).toMatchObject(expected);
  expect(
    parseInovioPostback(
      '_TYPE=purchase&TRANS_ID=55&TRANS_AMOUNT=19.99&REQUEST_CURRENCY=USD'
    )
  ).toMatchObject(expected);
  expect(parseInovioPostback('nonsense')).toBeNull();
  expect(
    parseInovioPostback('{"TYPE":"CREDIT","TRANS_AMOUNT":"-3"}')?.amountCents
  ).toBeNull();
});

it('reads a credit from the lines of the order, as the gateway sends it', () => {
  const credit = (left: string, ...lines: string[]) =>
    parseInovioPostback(
      JSON.stringify({
        EVENT: {
          TYPE: 'CREDIT',
          TRANS_ID: 56,
          CUSTOMER: { CUST_ID: 7 },
          PAYMENT: { PAYMENT_ID: 8, PAYMENT_LAST4: '1111' },
          PURCHASE_ORDER: {
            PO_ID_XTL: 'order',
            CURRENCY: 'EUR',
            PO_VALUE: left,
            PO_VALUE_SETTLED: '19.99',
            LINE_ITEM: lines.map((LI_AMOUNT) => ({ LI_AMOUNT })),
          },
        },
      })
    );
  expect(credit('0', '19.99', '-19.99')).toMatchObject({
    amountCents: 1999,
    allReturned: true,
    currency: 'eur',
    transId: '56',
    cardId: '8',
    last4: '1111',
  });
  expect(credit('14.99', '19.99', '-5')).toMatchObject({
    amountCents: 500,
    allReturned: false,
  });
  // Neither the price of the sale nor a sum of several credits is taken for this one.
  expect(credit('19.99', '19.99')).toMatchObject({
    amountCents: null,
    allReturned: false,
  });
  expect(credit('9.99', '19.99', '-5', '-5')?.amountCents).toBeNull();
  expect(credit('0.00')).toMatchObject({
    amountCents: null,
    allReturned: true,
  });
  expect(
    parseInovioPostback('{"TYPE":"PURCHASE","PURCHASE_ORDER":{"PO_VALUE":"0"}}')
      ?.allReturned
  ).toBe(false);
});

it('checks a card before it leaves the browser', () => {
  const now = new Date('2026-12-23T00:00:00Z');
  const card = { number: '4111 1111 1111 1111', expiry: '12/26', code: '123' };
  expect(checkCard(card, now)).toBeNull();
  expect(checkCard({ ...card, number: '5555555555554444' }, now)).toBeNull();
  expect(checkCard({ ...card, number: '4111111111111112' }, now)).toBe(
    'number'
  );
  expect(checkCard({ ...card, number: '378282246310005' }, now)).toBe('brand');
  expect(checkCard({ ...card, expiry: '11/26' }, now)).toBe('expired');
  expect(checkCard({ ...card, expiry: '13/27' }, now)).toBe('expiry');
  expect(checkCard({ ...card, code: '12' }, now)).toBe('code');
  expect(formatNumber('4111111111111111')).toBe('4111 1111 1111 1111');
  expect(formatExpiry('1226')).toBe('12/26');
});
