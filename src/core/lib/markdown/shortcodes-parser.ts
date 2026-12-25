export interface HtmlSegment {
  type: 'html';
  content: string;
}

export interface ShortcodeSegment {
  type: 'shortcode';
  name: string;
  attrs: Record<string, string>;
  content?: string;
}

export type Segment = HtmlSegment | ShortcodeSegment;

/** Parse shortcode attributes string like `type="info" color="blue"` into a record */
function parseAttrs(attrsStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([\w-]+)=(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrsStr)) !== null) {
    const key = m[1];
    const value = m[2] ?? m[3];
    if (key !== undefined && value !== undefined) attrs[key] = value;
  }
  return attrs;
}

/** Fresh expressions keep concurrent renders independent of RegExp.lastIndex. */
export function shortcodePattern(anchored = false): RegExp {
  const attributes = `((?:\\s+[\\w-]+=(?:"[^"]*"|'[^']*'))*)`;
  const square = `\\[([a-zA-Z][\\w-]*)${attributes}\\s*(?:/(\\])|\\]([\\s\\S]*?)\\[/\\1\\])`;
  const braces = `\\{\\{([a-zA-Z][\\w-]*)${attributes}\\s*\\}\\}`;
  return new RegExp(
    anchored ? `^(?:${square}|${braces})` : `${square}|${braces}`,
    anchored ? '' : 'g'
  );
}

/** Split rendered HTML without interpreting shortcode examples inside code. */
export function parseShortcodes(html: string): Segment[] {
  const segments: Segment[] = [];
  const protectedRanges = Array.from(
    html.matchAll(/<(pre|code)\b[^>]*>[\s\S]*?<\/\1\s*>/gi),
    (match) => ({ start: match.index, end: match.index + match[0].length })
  );
  const regex = shortcodePattern();

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(html)) !== null) {
    const start = match.index;
    if (
      protectedRanges.some((range) => start >= range.start && start < range.end)
    )
      continue;
    // Add HTML before this shortcode
    if (match.index > lastIndex) {
      segments.push({
        type: 'html',
        content: html.slice(lastIndex, match.index),
      });
    }

    const name = match[1] ?? match[5];
    if (name === undefined) continue;
    const attrsStr = match[2] ?? match[6] ?? '';
    const innerContent =
      match[1] !== undefined && match[3] === undefined ? match[4] : undefined;

    segments.push({
      type: 'shortcode',
      name: name.toLowerCase(),
      attrs: parseAttrs(attrsStr),
      content: innerContent,
    });

    lastIndex = match.index + match[0].length;
  }

  // Add remaining HTML
  if (lastIndex < html.length) {
    segments.push({ type: 'html', content: html.slice(lastIndex) });
  }

  return segments;
}

/** Serialize a shortcode back to string form */
export function serializeShortcode(
  name: string,
  attrs: Record<string, string>,
  content?: string
): string {
  const attrsStr = Object.entries(attrs)
    .map(([k, v]) => `${k}="${v.replace(/"/g, '&quot;')}"`)
    .join(' ');
  const attrsPart = attrsStr ? ` ${attrsStr}` : '';

  if (content != null) {
    return `[${name}${attrsPart}]${content}[/${name}]`;
  }
  return `[${name}${attrsPart} /]`;
}
