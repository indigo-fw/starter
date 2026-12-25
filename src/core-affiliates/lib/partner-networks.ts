/** Server-to-server reports to outside partner networks. */

export interface PartnerEvent {
  kind: 'signup' | 'verified' | 'sale' | 'refund';
  /** Account number the network already knows. */
  account: string;
  /** Click token of the visit, or the partner code when the link had none. */
  click: string;
  reference: string;
  amountCents: number;
  rebill: boolean;
  plan: string;
  offerId: string | null;
  country: string | null;
}
/** `final` means that a repetition would be refused as well. Errors never quote a response. */
export type PartnerResult =
  | { status: 'sent' }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string; final: boolean };
export interface PartnerNetwork {
  name: string;
  /** Takes codes of unknown origin. At most one network does. */
  claims?: boolean;
  send(event: PartnerEvent): Promise<PartnerResult>;
}

const sent: PartnerResult = { status: 'sent' };
const skipped = (reason: string): PartnerResult => ({
  status: 'skipped',
  reason,
});
const failed = (reason: string, final = false): PartnerResult => ({
  status: 'failed',
  reason,
  final,
});
const money = (cents: number) => (cents / 100).toFixed(2);

async function request(
  url: string | URL,
  init: RequestInit = {}
): Promise<{ status: number; body: string } | null> {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    return {
      status: response.status,
      body: (await response.text()).slice(0, 2000).toLowerCase(),
    };
  } catch {
    // The address holds a secret, so the original error stays out of logs and rows.
    return null;
  }
}
function httpResult(answer: { status: number } | null): PartnerResult {
  if (!answer) return failed('No answer');
  if (answer.status >= 200 && answer.status < 300) return sent;
  const { status } = answer;
  return failed(
    `HTTP ${status}`,
    status >= 400 && status < 500 && ![408, 425, 429].includes(status)
  );
}
function withParameters(base: string, parameters: Record<string, string>) {
  const url = new URL(base);
  for (const [name, value] of Object.entries(parameters))
    url.searchParams.set(name, value);
  return url;
}

export function firstPromoterNetwork(options: {
  apiKey: string;
  accountId: string;
  baseUrl?: string;
}): PartnerNetwork {
  const base = (
    options.baseUrl ?? 'https://v2.firstpromoter.com/api/v2'
  ).replace(/\/+$/, '');
  async function post(path: string, body: Record<string, unknown>) {
    const answer = await request(base + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${options.apiKey}`,
        'Account-ID': options.accountId,
      },
      body: JSON.stringify(body),
    });
    // 409: this event is already recorded there.
    return answer?.status === 409 ? sent : httpResult(answer);
  }
  return {
    name: 'firstpromoter',
    claims: true,
    async send(event) {
      if (event.kind === 'verified') return skipped('Not used by this network');
      const uid = event.account;
      if (event.kind === 'signup')
        return post('/track/signup', {
          uid,
          ref_id: event.click,
          skip_email_notification: true,
        });
      const payment = {
        event_id: event.reference,
        amount: String(event.amountCents),
        uid,
      };
      return event.kind === 'sale'
        ? post('/track/sale', {
            ...payment,
            ref_id: event.click,
            plan: event.plan,
          })
        : post('/track/refund', { ...payment, skip_email_notification: true });
    },
  };
}

export type TuneOffer =
  | { type: 'share'; percent: number }
  | {
      type: 'sale';
      cents: number;
      /** Another amount for buyers from these countries. */
      countries?: { codes: readonly string[]; cents: number };
    };
/** Tune answers 200 for refusals too, so the text decides. An unknown text counts as accepted. */
const TUNE_KNOWN = ['duplicate', 'already been received', 'already received'];
const TUNE_REFUSED = [
  'invalid security token',
  'security token is invalid',
  'could not find a transaction',
  'transaction not found',
  'invalid transaction',
  'error:',
];
/** Networks on Tune (HasOffers), such as CrakRevenue. They expect the commission, not the price. */
export function tuneNetwork(options: {
  name: string;
  baseUrl: string;
  token: string;
  offers: Readonly<Record<string, TuneOffer>>;
}): PartnerNetwork {
  const base = options.baseUrl.replace(/\/+$/, '');
  async function get(path: string, parameters: Record<string, string>) {
    const answer = await request(
      withParameters(base + path, {
        ...parameters,
        security_token: options.token,
      })
    );
    const result = httpResult(answer);
    if (result.status !== 'sent' || !answer) return result;
    if (TUNE_KNOWN.some((part) => answer.body.includes(part))) return sent;
    return TUNE_REFUSED.some((part) => answer.body.includes(part))
      ? failed('Refused by the network')
      : sent;
  }
  return {
    name: options.name,
    async send(event) {
      if (event.kind === 'signup')
        return get('/aff_goal', {
          a: 'lsr',
          goal_name: 'soi',
          transaction_id: event.click,
        });
      if (event.kind !== 'sale') return skipped('Not used by this network');
      const offer = event.offerId ? options.offers[event.offerId] : undefined;
      // A guessed commission would be paid out, so an unknown offer waits for staff.
      if (!offer)
        return failed(event.offerId ? 'Unknown offer' : 'No offer', true);
      if (offer.type === 'sale' && event.rebill)
        return skipped('This offer pays the first sale only');
      const country = event.country?.trim().toUpperCase() ?? '';
      const cents =
        offer.type === 'share'
          ? Math.round((event.amountCents * offer.percent) / 100)
          : offer.countries?.codes.includes(country)
            ? offer.countries.cents
            : offer.cents;
      return get('/aff_lsr', {
        amount: money(cents),
        transaction_id: event.click,
      });
    },
  };
}

export function binomNetwork(options: {
  postbackUrl: string;
  token?: string;
}): PartnerNetwork {
  return {
    name: 'binom',
    async send(event) {
      if (event.kind === 'refund') return skipped('Not used by this network');
      const parameters: Record<string, string> = {
        cnv_id: event.click,
        ...(event.kind === 'signup'
          ? { cnv_status: 'lead' }
          : event.kind === 'verified'
            ? { cnv_status: 'doi', event_4: '1' }
            : {
                cnv_status: event.rebill ? 'rebill' : 'sale',
                payout: money(event.amountCents),
              }),
        ...(options.token ? { token: options.token } : {}),
      };
      return httpResult(
        await request(withParameters(options.postbackUrl, parameters))
      );
    },
  };
}
