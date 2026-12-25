export type HeadingLink = { id: string; text: string };

const entities: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

/**
 * Gives every second-level heading of rendered markdown an address and lists them in order.
 * The addresses equal those of rehype-slug with the prefix of rehype-sanitize.
 */
export function linkHeadings(html: string): {
  html: string;
  headings: HeadingLink[];
} {
  const headings: HeadingLink[] = [];
  const used = new Map<string, number>();
  const linked = html.replace(
    /<h2>([\s\S]*?)<\/h2>/g,
    (heading: string, inner: string) => {
      const text = inner
        .replace(/<[^>]*>/g, '')
        .replace(
          /&(?:amp|lt|gt|quot|#39|nbsp);/g,
          (entity) => entities[entity] ?? entity
        )
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) return heading;
      const slug = text
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
        .replaceAll(' ', '-');
      const seen = used.get(slug) ?? 0;
      used.set(slug, seen + 1);
      const id = 'user-content-' + slug + (seen ? '-' + seen : '');
      headings.push({ id, text });
      return `<h2 id="${id}">${inner}</h2>`;
    }
  );
  return { html: linked, headings };
}
