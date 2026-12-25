import { DEFAULT_LOCALE, LOCALES, type Locale } from '@/lib/constants';

/** Accept exactly one signed token. One-click providers normally send it
 * in the URL with a separate List-Unsubscribe control in the request body.
 * The legacy confirmation form requires the token in the body alone.
 */
export async function readUnsubscribeToken(request: Request, formOnly = false) {
  const tokens = new URL(request.url).searchParams.getAll('token');
  if (tokens.length > 1 || (formOnly && tokens.length)) return null;
  const form =
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ===
    'application/x-www-form-urlencoded';
  if (request.method === 'POST' && form && request.body) {
    const limit = formOnly ? 512 : 4096;
    const reader = request.body.getReader();
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let body = '';
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) {
          await reader.cancel();
          return null;
        }
        body += decoder.decode(value, { stream: true });
      }
      tokens.push(
        ...new URLSearchParams(body + decoder.decode()).getAll('token')
      );
    } catch {
      return null;
    } finally {
      reader.releaseLock();
    }
  }
  const token = tokens[0];
  return tokens.length === 1 && token && token.length <= 2048 ? token : null;
}

// API routes do not go through the page locale proxy. Use only a configured
// browser language. Never look up an account from a public preference link.
function browserLocale(header: string | null) {
  let best = 0;
  let selected: Locale = DEFAULT_LOCALE;
  for (const entry of (header ?? '').slice(0, 1024).split(',')) {
    const match =
      /^([a-z]{2,3})(?:-[a-z0-9]{1,8})*(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(
        entry.trim()
      );
    if (!match) continue;
    const weight = Number(match[2] ?? 1);
    const locale = LOCALES.find((value) => value === match[1]?.toLowerCase());
    if (locale && weight > best) {
      best = weight;
      selected = locale;
    }
  }
  return selected;
}

export async function unsubscribeCopy(
  request: Request,
  status: 200 | 400 | 503
) {
  function copy(__: (key: string) => string) {
    if (status === 503)
      return {
        title: __('Could not save your preference'),
        body: __('Please try this link again later.'),
      };
    if (status === 400)
      return {
        title: __('This link is no longer valid'),
        body: __(
          'This link may have expired. Check your email preferences in account settings.'
        ),
      };
    return {
      title: __('You have been unsubscribed'),
      body: __('This type of email is now turned off in your account.'),
    };
  }
  const locale = browserLocale(request.headers.get('accept-language'));
  if (locale !== 'en') {
    try {
      const catalogue: { default: { General: Record<string, string> } } =
        await import(`../../../../locales/build/${locale}.json`);
      const messages = catalogue.default.General;
      const translated = copy((key) => {
        const text = messages[key.replaceAll('.', '@@@')];
        if (typeof text !== 'string' || !text.trim())
          throw Error('Missing translation');
        return text;
      });
      return { locale, ...translated };
    } catch {
      // A missing catalogue must never obscure a completed preference change.
    }
  }
  return { locale: 'en', ...copy((key) => key) };
}
