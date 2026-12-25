import {
  prepareVarsForMarkdown,
  serializeVarsForStorage,
} from '../content/content-variable-markup';
import { shortcodePattern } from './shortcodes-parser';
import { Marked, type TokenizerAndRendererExtension } from 'marked';

// Shortcode regex: [name attrs]content[/name] and [name attrs /]
function shortcodeExtension(
  level: 'block' | 'inline'
): TokenizerAndRendererExtension {
  const name = `cms-shortcode-${level}`;
  return {
    name,
    level,
    ...(level === 'inline'
      ? { start: (source: string) => shortcodePattern().exec(source)?.index }
      : {}),
    tokenizer(source) {
      const match = shortcodePattern(true).exec(source);
      if (match) return { type: name, raw: match[0] };
    },
    renderer: (token) => token.raw,
  };
}

// Lexer extensions leave fenced/indented/inline code under marked's code rules.
const markdownParser = new Marked({
  extensions: [shortcodeExtension('block'), shortcodeExtension('inline')],
});

// ─── HTML → Markdown (turndown) ─────────────────────────────────────────────
//
// Lazy-initialized: turndown + GFM plugin only loaded when htmlToMarkdown()
// is first called (admin editor only). This avoids bundling turndown in
// public-facing pages that only use markdownToHtml().

let turndownInstance: import('turndown') | null = null;

async function getTurndown() {
  if (turndownInstance) return turndownInstance;
  const [{ default: TurndownService }, { gfm }] = await Promise.all([
    import('turndown'),
    import('turndown-plugin-gfm'),
  ]);

  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    keepReplacement: (_content, node) => {
      const html = serializeVarsForStorage((node as HTMLElement).outerHTML);
      return 'isBlock' in node && node.isBlock === true
        ? '\n\n' + html + '\n\n'
        : html;
    },
  });

  td.use(gfm);
  // Keep <u> + raw HTML containers used in promo/CMS pages (Tailwind-styled
  // divs/spans/sections). Without these, Turndown unwraps them and drops the
  // class attributes during the WYSIWYG round-trip.
  td.keep(['u', 'div', 'span', 'section']);

  // Preserve `class` attribute on inline-styled elements that Turndown would
  // otherwise convert to plain markdown (e.g. `<p class="text-center">…</p>`
  // → "…", `<a class="btn" href>` → "[…](…)`). For these tags we emit raw
  // HTML so Tailwind classes survive the round-trip through the editor.
  const PRESERVE_CLASS_TAGS = ['P', 'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'];
  td.addRule('preserveClassAttribute', {
    filter: (node) => {
      if (!PRESERVE_CLASS_TAGS.includes(node.nodeName)) return false;
      const cls = node.getAttribute?.('class');
      return !!cls && cls.trim().length > 0;
    },
    replacement: (_content, node) => {
      return `\n\n${serializeVarsForStorage((node as HTMLElement).outerHTML)}\n\n`;
    },
  });

  td.addRule('styledImage', {
    filter: (node) => {
      if (node.nodeName !== 'IMG') return false;
      return !!(node.getAttribute('width') || node.getAttribute('style'));
    },
    replacement: (_content, node) => {
      return `\n\n${serializeVarsForStorage((node as HTMLElement).outerHTML)}\n\n`;
    },
  });

  td.addRule('textAlign', {
    filter: (node) => {
      const style = node.getAttribute('style') ?? '';
      return /text-align:\s*(center|right|justify)/i.test(style);
    },
    replacement: (_content, node) => {
      return `\n\n${serializeVarsForStorage((node as HTMLElement).outerHTML)}\n\n`;
    },
  });

  td.addRule('contentVariable', {
    filter: (node) => {
      const name = node.getAttribute('data-content-variable');
      return (
        node.nodeName === 'SPAN' &&
        !!name &&
        /^\w+$/.test(name) &&
        node.textContent === '%' + name + '%'
      );
    },
    replacement: (_content, node) =>
      '%' + (node as HTMLElement).getAttribute('data-content-variable') + '%',
  });

  td.addRule('shortcodePlaceholder', {
    filter: (node) =>
      node.nodeName === 'DIV' && node.hasAttribute('data-sc-idx'),
    replacement: (_content, node) => {
      const idx = (node as HTMLElement).getAttribute('data-sc-idx');
      return `\n\n%%SC:${idx}%%\n\n`;
    },
  });

  turndownInstance = td;
  return td;
}

export async function htmlToMarkdown(html: string): Promise<string> {
  if (!html) return '';
  const shortcodes: string[] = [];
  const withPlaceholders = prepareVarsForMarkdown(html).replace(
    shortcodePattern(),
    (match) => {
      shortcodes.push(match);
      return `<div data-sc-idx="${shortcodes.length - 1}">sc</div>`;
    }
  );
  const td = await getTurndown();
  const md = td.turndown(withPlaceholders);
  return md.replace(/%%SC:(\d+)%%/g, (_, i) => shortcodes[+i] ?? '');
}

// ─── Markdown → HTML (marked) ───────────────────────────────────────────────
//
// HTML comments survive marked parsing and render as block-level elements when
// on their own line (no <p> wrapping), which is exactly what we want for
// block-level shortcodes.

export function markdownToHtml(markdown: string): string {
  if (!markdown) return '';
  return markdownParser.parse(markdown, { async: false }) as string;
}
