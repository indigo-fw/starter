'use client';

import {
  type ComponentProps,
  type ReactNode,
  createContext,
  useContext,
  useMemo,
} from 'react';

import {
  type TranslationFn,
  createTranslationFunction,
  getMessageFallback,
  wrapWithFallback,
} from './translation-shared';
import {
  type IntlError,
  IntlErrorCode,
  NextIntlClientProvider,
  useLocale,
  useMessages,
  useTimeZone,
  useTranslations,
} from 'next-intl';

/**
 * NextIntlClientProvider with the same error handling as i18n/request.ts,
 * plus the public `General` translator for useBlankTranslations().
 *
 * Server layouts cannot pass functions to the client provider, so without
 * this the browser used next-intl's defaults: a console error for every
 * missing message (expected: English keys are the source strings) and a
 * different fallback form than the server renders.
 */
export function IntlClientProvider({
  children,
  ...props
}: Omit<
  ComponentProps<typeof NextIntlClientProvider>,
  'onError' | 'getMessageFallback'
>) {
  return (
    <NextIntlClientProvider
      {...props}
      timeZone={props.timeZone ?? 'UTC'}
      onError={onIntlError}
      getMessageFallback={getMessageFallback}
    >
      <PublicTranslator>{children}</PublicTranslator>
    </NextIntlClientProvider>
  );
}

function onIntlError(error: IntlError) {
  if (error.code === IntlErrorCode.MISSING_MESSAGE) return;
  console.error('[next-intl]', error.message);
}

type ChunkMessages = Record<string, Record<string, string>>;

/**
 * Adds a message chunk's keys to the messages of the surrounding provider for
 * this subtree (render it through <MessageChunk>, which picks the chunk on the
 * server). Only the chunk travels to the browser; the base catalogue comes
 * from the root provider and is merged here, so it is not sent twice.
 */
export function MessageChunkProvider({
  messages,
  children,
}: {
  messages: ChunkMessages;
  children: ReactNode;
}) {
  const parent = useMessages() as ChunkMessages;
  const locale = useLocale();
  const timeZone = useTimeZone();
  const merged = useMemo(() => {
    const out: ChunkMessages = { ...parent };
    for (const [ns, keys] of Object.entries(messages)) {
      out[ns] = { ...(parent[ns] ?? {}), ...keys };
    }
    return out;
  }, [parent, messages]);
  return (
    <NextIntlClientProvider
      locale={locale}
      timeZone={timeZone}
      messages={merged}
      onError={onIntlError}
      getMessageFallback={getMessageFallback}
    >
      <PublicTranslator>{children}</PublicTranslator>
    </NextIntlClientProvider>
  );
}

// Lives in this client module: React has no createContext on the server, and
// server components import the translations module for dataTranslations().
const PublicTranslatorContext = createContext<{
  translator: TranslationFn;
  locale: string;
} | null>(null);

/** One catalogue-backed translator per provider, shared by every public component. */
function PublicTranslator({ children }: { children: ReactNode }) {
  const t = useTranslations('General');
  const locale = useLocale();
  const value = useMemo(
    () => ({
      translator: wrapWithFallback(createTranslationFunction(t), 'General'),
      locale,
    }),
    [t, locale]
  );
  return (
    <PublicTranslatorContext.Provider value={value}>
      {children}
    </PublicTranslatorContext.Provider>
  );
}

/** The provider's public translator, or null outside IntlClientProvider. */
export function usePublicTranslator(): TranslationFn | null {
  return useContext(PublicTranslatorContext)?.translator ?? null;
}

/**
 * The page locale for dates, numbers and relative times in client components
 * under IntlClientProvider (public pages and the dashboard), or undefined
 * outside it (the runtime default).
 * Server and browser format with the same locale, so the markup hydrates.
 */
export function usePublicLocale(): string | undefined {
  return useContext(PublicTranslatorContext)?.locale;
}
