import type { ReactNode } from 'react';

import { getMessages } from 'next-intl/server';
import 'server-only';

import { MessageChunkProvider } from '@/core/lib/i18n/IntlClientProvider';
import {
  type Catalog,
  loadChunkManifest,
  pickChunk,
} from '@/core/lib/i18n/message-chunks';

/**
 * Server component for the layout of an area that owns a message chunk
 * (see src/core/lib/i18n/message-chunks.ts): sends that chunk's keys to the
 * browser for this subtree only. Renders its children unchanged when the
 * chunk is not configured, so wrapping a layout is safe before enabling it.
 *
 *   export default function ChatLayout({ children }) {
 *     return <MessageChunk name="chat">{children}</MessageChunk>;
 *   }
 *
 * Put it in a layout (or a page) of the area, not in the root layout: nested
 * layouts render again on client navigation, the root layout does not.
 */
export async function MessageChunk({
  name,
  children,
}: {
  name: string;
  children: ReactNode;
}) {
  const chunk = pickChunk(
    (await getMessages()) as Catalog,
    await loadChunkManifest(),
    name
  );
  if (Object.keys(chunk).length === 0) return <>{children}</>;
  return (
    <MessageChunkProvider messages={chunk}>{children}</MessageChunkProvider>
  );
}
