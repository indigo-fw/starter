import type { RenderedDoc } from '@/core-docs/lib/docs-service';
import { blankTranslator } from '@/core/lib/i18n/data-translations';
import type { TranslationFn } from '@/core/lib/i18n/translation-shared';

/**
 * GitHub-style admonition parser.
 * Converts `> [!NOTE]`, `> [!WARNING]`, `> [!TIP]` etc. to styled blocks.
 */
function parseAdmonitions(html: string): string {
  return html.replace(
    /<blockquote>\s*<p>\[!(NOTE|WARNING|TIP|IMPORTANT|CAUTION)\]([\s\S]*?)<\/p>\s*<\/blockquote>/gi,
    (_, type: string, content: string) => {
      const t = type.toUpperCase();
      const icon =
        t === 'WARNING' || t === 'CAUTION'
          ? '\u26A0\uFE0F'
          : t === 'TIP'
            ? '\uD83D\uDCA1'
            : t === 'IMPORTANT'
              ? '\u2757'
              : '\u2139\uFE0F';
      return `<div class="docs-admonition docs-admonition-${t.toLowerCase()}" role="note"><p><strong>${icon} ${t}</strong></p>${content}</div>`;
    }
  );
}

interface DocRendererProps {
  doc: RenderedDoc;
  /** Page locale for the "last updated" date; the runtime default when omitted. */
  locale?: string;
  /** Server translator for the footer labels; English when omitted. */
  __?: TranslationFn;
}

/**
 * Renders a documentation page.
 * All sources (CMS and .mdx files) provide pre-rendered HTML via `renderedBody`.
 */
export function DocRenderer({
  doc,
  locale,
  __ = blankTranslator,
}: DocRendererProps) {
  const html = parseAdmonitions(doc.renderedBody);

  return (
    <article className="docs-content">
      <h1 className="mb-6 text-3xl font-bold">{doc.title}</h1>

      {doc.metaDescription && (
        <p
          className="mb-8 text-lg leading-relaxed"
          style={{ color: 'var(--text-muted)' }}
        >
          {doc.metaDescription}
        </p>
      )}

      <div
        className="prose max-w-none dark:prose-invert"
        dangerouslySetInnerHTML={{ __html: html }}
      />

      <footer
        className="mt-12 border-t pt-6 text-sm"
        style={{ color: 'var(--text-muted)' }}
      >
        {__('Last updated: {date}', {
          date: new Date(doc.updatedAt).toLocaleDateString(locale),
        })}
        {doc.source !== 'cms' && (
          <span className="ml-4">
            {__('Source: {source} file', { source: doc.source })}
          </span>
        )}
      </footer>
    </article>
  );
}
