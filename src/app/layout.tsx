import './globals.css';
import type { Metadata, Viewport } from 'next';
import { getLocale, getMessages } from 'next-intl/server';
import { Geist, Geist_Mono } from 'next/font/google';
import { headers } from 'next/headers';

import { WebVitals } from '@/components/WebVitals';
import { siteDefaults } from '@/config/site';
import { siteConfig } from '@/config/site';
import { ImperativeDialogProvider } from '@/core/components/overlays/ImperativeDialogProvider';
import { StructuredData } from '@/core/components/seo/StructuredData';
import { IntlClientProvider } from '@/core/lib/i18n/IntlClientProvider';
import {
  type Catalog,
  loadChunkManifest,
  omitChunks,
} from '@/core/lib/i18n/message-chunks';
import {
  buildOrganizationJsonLd,
  buildWebSiteJsonLd,
} from '@/core/lib/seo/json-ld';
import { scopedBrand, withMetadataSite } from '@/core/lib/seo/metadata-site';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { TRPCProvider } from '@/lib/trpc/provider';

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
});

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
});

function siteBrand() {
  const { name, primary } = scopedBrand(siteConfig);
  return {
    name,
    primary,
    description: primary ? siteConfig.seo.description : undefined,
  };
}

function defaults(): Metadata {
  const { name, primary, description } = siteBrand();
  if (!primary)
    return {
      title: name,
      openGraph: {
        type: 'website',
        siteName: name,
        title: name,
        locale: DEFAULT_LOCALE,
      },
      twitter: { card: 'summary', title: name },
    };
  return {
    title: siteConfig.seo.title,
    description,
    openGraph: {
      type: 'website',
      siteName: siteConfig.name,
      title: siteConfig.seo.title,
      description,
      locale: DEFAULT_LOCALE,
      ...(siteConfig.seo.defaultOgImage && {
        images: [{ url: siteConfig.seo.defaultOgImage, alt: siteConfig.name }],
      }),
    },
    twitter: {
      card: 'summary_large_image',
      ...(siteConfig.social.twitter ? { site: siteConfig.social.twitter } : {}),
    },
  };
}

export async function generateMetadata(): Promise<Metadata> {
  return withMetadataSite(async (origin) => ({
    ...defaults(),
    metadataBase: new URL(origin ?? siteConfig.url),
  }));
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // Draw under the iOS notch/home bar; the `--safe-area-*` tokens in
  // core/styles/tokens.css then carry the real insets (0 elsewhere).
  viewportFit: 'cover',
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const locale = await getLocale();
  // Message chunks (chat and the like) reach the browser only through the
  // <MessageChunk> of their own layouts; see core/lib/i18n/message-chunks.ts.
  const messages = omitChunks(
    (await getMessages()) as Catalog,
    await loadChunkManifest()
  );
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  const { siteUrl, name, description, primary } = await withMetadataSite(
    async (origin) => ({ siteUrl: origin ?? siteConfig.url, ...siteBrand() })
  );

  return (
    <html
      lang={locale}
      className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      suppressHydrationWarning
    >
      <head>
        <StructuredData
          data={buildOrganizationJsonLd({
            name,
            url: siteUrl,
            description,
            contactEmail: primary
              ? siteDefaults.contactEmail || undefined
              : undefined,
          })}
        />
        <StructuredData
          data={buildWebSiteJsonLd({
            name,
            url: siteUrl,
            description,
          })}
        />
        <script
          nonce={nonce}
          // Browsers hide the nonce attribute after parsing; the nonce property still matches CSP.
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            // No-flash pre-hydration theme — mirrors core/store/theme-store.ts.
            __html: `(function(){var p=location.pathname,dash=p.startsWith('/dashboard');var m=dash?['light','dark']:${JSON.stringify(siteConfig.theme.modes)};var sys=m.indexOf('light')>-1&&m.indexOf('dark')>-1;var s;if(m.length<=1){s=m[0]||'light'}else{var st=sys?m.concat(['system']):m;var k=dash?'indigo-theme-admin':'indigo-theme-public';var v=localStorage.getItem(k)||localStorage.getItem('indigo-theme');s=v&&st.indexOf(v)>-1?v:(sys?'system':m[0])}var d=s==='dark'||(s==='system'&&matchMedia('(prefers-color-scheme:dark)').matches);if(d)document.documentElement.classList.add('dark')})()`,
          }}
        />
      </head>
      <body>
        <IntlClientProvider locale={locale} messages={messages}>
          <TRPCProvider>
            <ImperativeDialogProvider>{children}</ImperativeDialogProvider>
          </TRPCProvider>
          <WebVitals />
        </IntlClientProvider>
      </body>
    </html>
  );
}
