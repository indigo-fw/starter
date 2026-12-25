/** Browser side of a card payment. The card number goes from here to Inovio and nowhere else. */

export interface CardFields {
  number: string;
  expiry: string;
  code: string;
}
export type CardFieldError = 'number' | 'brand' | 'expiry' | 'expired' | 'code';

const digits = (value: string) => value.replace(/\D/g, '');

function luhn(value: string) {
  let sum = 0;
  for (let i = 0; i < value.length; i++) {
    let digit = Number(value.charAt(value.length - 1 - i));
    if (i % 2 === 1) digit = digit > 4 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

export function checkCard(
  card: CardFields,
  now = new Date()
): CardFieldError | null {
  const number = digits(card.number);
  if (number.length < 13 || number.length > 19 || !luhn(number))
    return 'number';
  // The merchant account takes Visa and Mastercard only.
  if (!/^(4|5[1-5]|2(2[2-9]|[3-6]|7[01]|720))/.test(number)) return 'brand';
  const expiry = /^\s*(\d{2})\s*\/\s*(\d{2})\s*$/.exec(card.expiry);
  const month = Number(expiry?.[1]),
    year = 2000 + Number(expiry?.[2]);
  if (!expiry || month < 1 || month > 12) return 'expiry';
  if (new Date(Date.UTC(year, month, 1)) <= now) return 'expired';
  return /^\d{3}$/.test(card.code.trim()) ? null : 'code';
}

/** MMYYYY, the form Inovio reads. */
export function gatewayExpiry(value: string) {
  const plain = digits(value);
  return plain.slice(0, 2) + '20' + plain.slice(2);
}
export const formatNumber = (value: string) =>
  digits(value)
    .slice(0, 19)
    .replace(/(\d{4})(?=\d)/g, '$1 ');
export function formatExpiry(value: string) {
  const plain = digits(value).slice(0, 4);
  return plain.length > 2 ? plain.slice(0, 2) + '/' + plain.slice(2) : plain;
}

interface TokenSetup {
  tokenUrl: string;
  apiVersion: string;
  site: string;
  credentials: { uniqueId: string; timestamp: string; signature: string }[];
}

/** Throws without the gateway's text, which can repeat what was typed. */
export async function exchangeCard(
  setup: TokenSetup,
  card: CardFields
): Promise<{ token: string; spareToken: string }> {
  const tokens: string[] = [];
  for (const { uniqueId, timestamp, signature } of setup.credentials) {
    const response = await fetch(setup.tokenUrl, {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      body: new URLSearchParams({
        CARD_PAN: digits(card.number),
        PMT_KEY: card.code.trim(),
        PMT_EXPIRY: gatewayExpiry(card.expiry),
        REQUEST_API_VERSION: setup.apiVersion,
        SITE_ID: setup.site,
        UNIQUE_ID: uniqueId,
        'X-TIMESTAMP': timestamp,
        'X-SIGNATURE': signature,
      }),
    });
    const answer = (await response.json().catch(() => null)) as {
      TOKEN_GUID?: unknown;
    } | null;
    if (!response.ok || typeof answer?.TOKEN_GUID !== 'string')
      throw new Error('card-token');
    tokens.push(answer.TOKEN_GUID);
  }
  const [token, spareToken] = tokens;
  if (!token || !spareToken) throw new Error('card-token');
  return { token, spareToken };
}

function trusted(origin: string, frameOrigin: string) {
  return (
    origin === frameOrigin ||
    /^https:\/\/([a-z0-9-]+\.)*(cardinalcommerce|cardinaltrusted)\.com$/.test(
      origin
    )
  );
}

function hiddenForm(
  action: string,
  fields: Record<string, string>,
  target?: string
) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = action;
  form.style.display = 'none';
  if (target) form.target = target;
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.append(input);
  }
  document.body.append(form);
  form.submit();
  return form;
}

/** Device check of 3-D Secure. Rejects when it does not finish, before anything is charged. */
export function runDeviceCheck(
  device: { url: string; jwt: string; bin: string; referenceId: string },
  timeoutMs = 30_000
): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.name = 'card-device-check';
    frame.title = 'Card security check';
    frame.style.display = 'none';
    document.body.append(frame);
    const form = hiddenForm(
      device.url,
      {
        JWT: device.jwt,
        Bin: device.bin,
        DDC_REFERENCEID: device.referenceId,
      },
      frame.name
    );
    const frameOrigin = new URL(device.url).origin;
    const close = () => {
      window.removeEventListener('message', receive);
      clearTimeout(timer);
      form.remove();
      frame.remove();
    };
    const receive = (event: MessageEvent) => {
      if (!trusted(event.origin, frameOrigin)) return;
      let data: unknown = event.data;
      if (typeof data === 'string')
        try {
          data = JSON.parse(data);
        } catch {
          return;
        }
      const message = data as Record<string, unknown> | null;
      if (
        message?.Status === 'success' ||
        message?.Status === true ||
        message?.MessageType === 'profile.completed' ||
        message?.DDC_REFERENCEID === device.referenceId
      ) {
        close();
        resolve();
      }
    };
    const timer = setTimeout(() => {
      close();
      reject(new Error('device-check'));
    }, timeoutMs);
    window.addEventListener('message', receive);
  });
}

/** Leaves this page for the customer's bank. */
export function openBankPage(url: string, fields: Record<string, string>) {
  hiddenForm(url, fields);
}

export function browserFacts() {
  return {
    language: navigator.language.slice(0, 16),
    userAgent: navigator.userAgent.slice(0, 512),
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    colorDepth: String(screen.colorDepth),
    screenHeight: String(screen.height),
    screenWidth: String(screen.width),
    timeZone: String(new Date().getTimezoneOffset()),
  };
}
