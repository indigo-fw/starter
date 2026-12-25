import { INOVIO_API_VERSION, type InovioConfig } from './config';
import { z } from 'zod';

import { createLogger } from '@/core/lib/infra/logger';

const logger = createLogger('inovio-gateway');

export type GatewayAnswer = Record<string, string>;

export interface ApprovedCharge {
  kind: 'approved';
  transId: string | null;
  customerId: string | null;
  cardId: string | null;
  brand: string | null;
  last4: string | null;
}
export type ChargeOutcome =
  | ApprovedCharge
  | {
      kind: 'challenge';
      url: string;
      jwt: string | null;
      customerId: string | null;
      cardId: string | null;
      /** 3DS identifiers which the final capture has to repeat. */
      transId: string | null;
      procTransId: string | null;
      requestId: string | null;
    }
  /** The gateway answered and no money moved. `soft` declines are worth a later retry. */
  | { kind: 'declined'; message: string; soft: boolean }
  /** No usable answer. The card may have been charged, so never charge again on this. */
  | { kind: 'unknown' };

/** Inovio returns `[]` for an empty value and numbers for some identifiers. */
export function gatewayText(value: unknown): string {
  return typeof value === 'string'
    ? value.trim()
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : '';
}
const answerSchema = z.record(z.string(), z.unknown());

export function readAnswer(value: unknown): GatewayAnswer | null {
  const parsed = answerSchema.safeParse(value);
  if (!parsed.success) return null;
  return Object.fromEntries(
    Object.entries(parsed.data).map(([key, item]) => [key, gatewayText(item)])
  );
}

const isZero = (value: string | undefined) => !value || value === '0';

/** All-zero FAILED without a transaction: no bank was asked, so do not blame the bank. */
function noDecision(answer: GatewayAnswer) {
  return (
    answer.TRANS_STATUS_NAME?.toUpperCase() === 'FAILED' &&
    !answer.TRANS_ID &&
    isZero(answer.API_RESPONSE) &&
    isZero(answer.SERVICE_RESPONSE) &&
    isZero(answer.PROCESSOR_RESPONSE) &&
    !answer.SERVICE_ADVICE &&
    !answer.API_ADVICE &&
    !answer.PROCESSOR_ADVICE
  );
}

function declineMessage(answer: GatewayAnswer) {
  if (noDecision(answer))
    return 'Card could not be processed by the payment gateway';
  return (
    [answer.SERVICE_ADVICE, answer.API_ADVICE || answer.PROCESSOR_ADVICE]
      .filter(Boolean)
      .join(' - ')
      .slice(0, 200) || 'Payment declined'
  );
}

function softDecline(answer: GatewayAnswer) {
  return (
    answer.PROCESSOR_RESPONSE === '51' ||
    /insufficient funds|do not honou?r|not sufficient/i.test(
      [answer.SERVICE_ADVICE, answer.API_ADVICE, answer.PROCESSOR_ADVICE].join(
        ' '
      )
    )
  );
}

function secureUrl(value: string | undefined, localGateway: boolean) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return (url.protocol === 'https:' ||
    (localGateway &&
      url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(url.hostname))) &&
    !url.username &&
    !url.password
    ? url.href
    : null;
}

function approved(answer: GatewayAnswer): ApprovedCharge {
  return {
    kind: 'approved',
    transId: answer.TRANS_ID || null,
    customerId: answer.CUST_ID || null,
    cardId: answer.PMT_ID || null,
    brand: answer.CARD_BRAND_NAME || null,
    last4: /^\d{4}$/.test(answer.PMT_L4 ?? '') ? (answer.PMT_L4 ?? null) : null,
  };
}

export interface OrderTerms {
  /** 32 hexadecimal characters, unique per charge attempt. */
  reference: string;
  amountCents: number;
  currency: string;
  customerReference: string;
  description: string;
  email: string;
}

/** What the bank wants to know about the browser of a customer who is present. */
interface BuyerPresence {
  deviceReferenceId?: string;
  browser: Record<string, string>;
  returnUrl: string;
}

const money = (cents: number) => (cents / 100).toFixed(2);

export class InovioGateway {
  constructor(private readonly config: InovioConfig) {}

  private get local() {
    return this.config.apiBase.startsWith('http://');
  }

  private base(action: string): GatewayAnswer {
    const { username, password, site, merchantAccount } = this.config;
    return {
      REQ_USERNAME: username,
      REQ_PASSWORD: password,
      SITE_ID: site,
      MERCH_ACCT_ID: merchantAccount,
      REQUEST_ACTION: action,
      REQUEST_API_VERSION: INOVIO_API_VERSION,
      REQUEST_RESPONSE_FORMAT: 'JSON',
    };
  }

  private order(terms: OrderTerms): GatewayAnswer {
    return {
      LI_VALUE_1: money(terms.amountCents),
      LI_PROD_ID_1: this.config.product,
      LI_XTL_PROD_ID_1: terms.description.slice(0, 50),
      LI_COUNT_1: '1',
      REQUEST_CURRENCY: terms.currency.toUpperCase(),
      CUST_EMAIL: terms.email,
      XTL_CUST_ID: terms.customerReference,
      XTL_ORDER_ID: terms.reference,
    };
  }

  /** Null means no usable answer. The request and its credentials are never logged. */
  private async call(
    body: GatewayAnswer,
    timeoutMs = 120_000
  ): Promise<GatewayAnswer | null> {
    try {
      const response = await fetch(this.config.apiBase + '/pmt_service.cfm', {
        method: 'POST',
        body: new URLSearchParams(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        logger.error('Gateway HTTP error', {
          action: body.REQUEST_ACTION,
          status: response.status,
        });
        return null;
      }
      return readAnswer(await response.json());
    } catch (error) {
      logger.error('Gateway gave no answer', {
        action: body.REQUEST_ACTION,
        error: error instanceof Error ? error.name : 'unknown',
      });
      return null;
    }
  }

  private outcome(answer: GatewayAnswer | null): ChargeOutcome {
    if (!answer) return { kind: 'unknown' };
    const status = (answer.TRANS_STATUS_NAME ?? '').toUpperCase();
    if (status === 'APPROVED') return approved(answer);
    if (status === 'PENDING') {
      const url = secureUrl(answer.PROC_REDIRECT_URL, this.local);
      return url
        ? {
            kind: 'challenge',
            url,
            jwt: answer.P3DS_JWT || null,
            customerId: answer.CUST_ID || null,
            cardId: answer.PMT_ID || null,
            transId: answer.P3DS_TRANSID || null,
            procTransId: answer.P3DS_PROCTRANSID || null,
            requestId: answer.REQ_ID || null,
          }
        : { kind: 'unknown' };
    }
    return {
      kind: 'declined',
      message: declineMessage(answer),
      soft: softDecline(answer),
    };
  }

  /**
   * Device check for 3-D Secure. It runs before the customer types a new card, so that one
   * uses the generic prefix. The gateway finds a saved card by its references.
   */
  async deviceCheck(saved?: { customerId: string; cardId: string }) {
    const { username, password, site, merchantAccount, apiBase } = this.config;
    const query = new URLSearchParams({
      req_username: username,
      req_password: password,
      site_id: site,
      merch_acct_id: merchantAccount,
      ...(saved
        ? { cust_id: saved.customerId, pmt_id: saved.cardId }
        : { pmt_numb: '400000' }),
    });
    try {
      const response = await fetch(apiBase + '/3dsrequest.cfm?' + query, {
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      const answer = response.ok ? readAnswer(await response.json()) : null;
      const url = secureUrl(answer?.DDC_URL, this.local);
      if (!answer || !url || !answer.JWT || !answer.DDC_REFERENCEID)
        return null;
      return {
        url,
        jwt: answer.JWT,
        bin: answer.PMT_BIN || '400000',
        referenceId: answer.DDC_REFERENCEID,
      };
    } catch {
      return null;
    }
  }

  /**
   * First charge of a card. The number stays with Inovio behind the token. The security
   * code has to come with the token and is not kept.
   */
  async chargeToken(
    terms: OrderTerms,
    card: BuyerPresence & {
      token: string;
      code: string;
      /** MMYYYY */
      expiry: string;
      holder: { first: string; last: string };
      country: string;
      postalCode: string;
      state?: string;
      startsMembership: boolean;
    }
  ): Promise<ChargeOutcome> {
    return this.outcome(
      await this.call({
        ...this.base('CCAUTHCAP'),
        ...this.order(terms),
        PMT_KEY: card.code,
        PMT_EXPIRY: card.expiry,
        TOKEN_GUID: card.token,
        REQUEST_INITIATOR: 'C',
        ...(card.startsMembership && { REQUEST_REBILL: '2' }),
        CUST_FNAME: card.holder.first,
        CUST_LNAME: card.holder.last,
        BILL_ADDR_ZIP: card.postalCode,
        BILL_ADDR_COUNTRY: card.country,
        ...(card.state && { BILL_ADDR_STATE: card.state }),
        ...this.enrollment(card),
      })
    );
  }

  /** The customer pays with a card from an earlier payment, so the bank may ask again. */
  async chargeSavedCard(
    terms: OrderTerms,
    card: BuyerPresence & {
      customerId: string;
      cardId: string;
      startsMembership: boolean;
    }
  ): Promise<ChargeOutcome> {
    return this.outcome(
      await this.call({
        ...this.base('CCAUTHCAP'),
        ...this.order(terms),
        CUST_ID: card.customerId,
        PMT_ID: card.cardId,
        PMT_NUMB_COF: '1',
        REQUEST_INITIATOR: 'C',
        ...(card.startsMembership && { REQUEST_REBILL: '2' }),
        CUST_FNAME: 'User',
        CUST_LNAME: terms.customerReference,
        ...this.enrollment(card),
      })
    );
  }

  private enrollment(card: BuyerPresence): GatewayAnswer {
    const b = card.browser;
    return {
      ...(card.deviceReferenceId && {
        DDC_REFERENCEID: card.deviceReferenceId,
      }),
      REQUEST_ENROLLMENT: '1',
      P3DS_DEVICE_CHANNEL: 'browser',
      P3DS_CHALLENGE_WINDOW: '05',
      P3DS_RETURN_URL: card.returnUrl,
      ...(b.language && { P3DS_BROWSER_LANGUAGE: b.language }),
      ...(b.userAgent && { USER_AGENT_XTL: b.userAgent }),
      ...(b.accept && { P3DS_BROWSER_HEADER: b.accept }),
      ...(b.colorDepth && { P3DS_BROWSER_COLOR_DEPTH: b.colorDepth }),
      ...(b.screenHeight && { P3DS_SCREEN_HEIGHT: b.screenHeight }),
      ...(b.screenWidth && { P3DS_SCREEN_WIDTH: b.screenWidth }),
      ...(b.timeZone && { P3DS_BROWSER_TIME_ZONE: b.timeZone }),
    };
  }

  /** Capture after the bank finished 3-D Secure. */
  async finishChallenge(
    terms: OrderTerms,
    proof: {
      paRes: string;
      customerId: string | null;
      cardId: string | null;
      transId: string | null;
      procTransId: string | null;
      requestId: string | null;
      spareToken: string | null;
      holder: { first: string; last: string };
      country: string;
      postalCode: string;
      expiry: string | null;
    }
  ): Promise<ChargeOutcome> {
    const transId = proof.transId || proof.procTransId || proof.requestId || '';
    const card: GatewayAnswer | null =
      proof.cardId && proof.customerId
        ? {
            PMT_ID: proof.cardId,
            CUST_ID: proof.customerId,
            PMT_NUMB_COF: '1',
            P3DS_TRANSID: transId,
          }
        : proof.spareToken
          ? {
              // The first token is spent, and Inovio expects the other ID name with a fresh one.
              TOKEN_GUID: proof.spareToken,
              P3DS_PROCTRANSID: proof.procTransId || transId,
            }
          : proof.requestId
            ? { REQUEST_REF_PO_ID: proof.requestId, P3DS_TRANSID: transId }
            : null;
    if (!card)
      return {
        kind: 'declined',
        message: 'The bank confirmation could not be completed',
        soft: false,
      };
    return this.outcome(
      await this.call({
        ...this.base('CCAUTHCAP'),
        ...this.order(terms),
        ...card,
        REQUEST_INITIATOR: 'C',
        REQUEST_PARES: proof.paRes,
        P3DS_VERSION: '2',
        ...(proof.expiry && { PMT_EXPIRY: proof.expiry }),
        CUST_FNAME: proof.holder.first,
        CUST_LNAME: proof.holder.last,
        BILL_ADDR_ZIP: proof.postalCode,
        BILL_ADDR_COUNTRY: proof.country,
      })
    );
  }

  /** Renewal of a membership: started by us, so the bank cannot ask the customer anything. */
  async chargeStoredCard(
    terms: OrderTerms,
    card: {
      customerId: string;
      cardId: string;
      returnUrl: string;
    }
  ): Promise<ChargeOutcome> {
    const outcome = this.outcome(
      await this.call({
        ...this.base('CCAUTHCAP'),
        ...this.order(terms),
        CUST_ID: card.customerId,
        PMT_ID: card.cardId,
        REQUEST_INITIATOR: 'M',
        REQUEST_REBILL: '1',
        TRANS_REBILL_TYPE: 'REBILL',
        P3DS_RETURN_URL: card.returnUrl,
        CUST_FNAME: 'User',
        CUST_LNAME: terms.customerReference,
      })
    );
    return outcome.kind === 'challenge' ? { kind: 'unknown' } : outcome;
  }

  /** `absent` is a definite answer: the gateway has no order under this reference. */
  async lookup(reference: string): Promise<ChargeOutcome | { kind: 'absent' }> {
    const answer = await this.call(
      { ...this.base('CCSTATUS'), REQUEST_REF_PO_ID_XTL: reference },
      30_000
    );
    if (!answer) return { kind: 'unknown' };
    const status = (answer.TRANS_STATUS_NAME ?? '').toUpperCase();
    if (status === 'APPROVED') return approved(answer);
    if (status === 'DECLINED' || (status === 'FAILED' && answer.TRANS_ID))
      return {
        kind: 'declined',
        message: declineMessage(answer),
        soft: softDecline(answer),
      };
    if (
      !answer.TRANS_ID &&
      /order not found/i.test(
        [
          answer.message,
          answer.MESSAGE,
          answer.API_ADVICE,
          answer.SERVICE_ADVICE,
        ].join(' ')
      )
    )
      return { kind: 'absent' };
    return { kind: 'unknown' };
  }

  /** A read-only lookup of an order that does not exist. It tells whether a charge could pass. */
  async probe(): Promise<
    'ok' | 'auth_failed' | 'blocked' | 'http_error' | 'unreachable'
  > {
    try {
      const response = await fetch(this.config.apiBase + '/pmt_service.cfm', {
        method: 'POST',
        body: new URLSearchParams({
          ...this.base('CCSTATUS'),
          REQUEST_REF_PO_ID_XTL: 'GATEWAY_HEALTH_PROBE',
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      const body = await response.text();
      // Their firewall answers with a page when it refuses the address of this server.
      if (response.status === 403 || /^\s*<|access denied/i.test(body))
        return 'blocked';
      if (!response.ok) return 'http_error';
      const answer = readAnswer(JSON.parse(body));
      if (!answer) return 'http_error';
      return answer.API_RESPONSE === '101' ? 'auth_failed' : 'ok';
    } catch (error) {
      return error instanceof SyntaxError ? 'http_error' : 'unreachable';
    }
  }

  async refund(
    transId: string,
    amountCents: number
  ): Promise<'refunded' | 'refused' | 'unknown'> {
    const answer = await this.call({
      ...this.base('CCCREDIT'),
      REQUEST_REF_PO_ID: transId,
      LI_VALUE_1: money(amountCents),
    });
    if (!answer) return 'unknown';
    return answer.TRANS_STATUS_NAME?.toUpperCase() === 'APPROVED'
      ? 'refunded'
      : 'refused';
  }
}
