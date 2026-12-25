const VAR_REGEX = /%(\w+)%/g;
const SPAN_REGEX = /<span[^>]*\bdata-content-variable="(\w+)"[^>]*>(?:%\1%)?<\/span>/g;

/**
 * Convert %VAR% in markdown/HTML to <span data-content-variable="VAR"> for TipTap.
 * Called before loading content into the editor.
 */
export function prepareVarsForEditor(html: string): string {
  if (!html.includes('%')) return html;
  return html.replace(VAR_REGEX, (_match, name: string) =>
    `<span data-content-variable="${name}"></span>`
  );
}

/**
 * Convert <span data-content-variable="VAR"> back to %VAR% for storage.
 * Called when saving editor content to markdown.
 */
export function serializeVarsForStorage(html: string): string {
  if (!html.includes('data-content-variable')) return html;
  return html.replace(SPAN_REGEX, (_match, name: string) => `%${name}%`);
}

/** Give empty editor atoms text while Turndown measures surrounding whitespace. */
export function prepareVarsForMarkdown(html: string): string {
  if (!html.includes('data-content-variable')) return html;
  return html.replace(SPAN_REGEX, (_match, name: string) =>
    `<span data-content-variable="${name}">%${name}%</span>`
  );
}
