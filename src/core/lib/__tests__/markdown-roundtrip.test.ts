import { htmlToMarkdown, markdownToHtml } from '../markdown/markdown';
import { expect, it } from 'vitest';

it('preserves empty content-variable atoms without escaping their names', async () => {
  expect(
    await htmlToMarkdown(
      '<p>Hello <span data-content-variable="COMPANY_NAME"></span>, <span data-content-variable="CONTACT_EMAIL"></span>.</p>'
    )
  ).toBe('Hello %COMPANY_NAME%, %CONTACT_EMAIL%.');
});
it('keeps variables inside a link through storage and HTML reconstruction', async () => {
  const stored = await htmlToMarkdown(
    '<p><a href="https://example.test"><span data-content-variable="SITE_NAME"></span></a></p>'
  );
  const html = new DOMParser().parseFromString(
    markdownToHtml(stored),
    'text/html'
  );
  expect(html.querySelector('a')?.getAttribute('href')).toBe(
    'https://example.test'
  );
  expect(html.querySelector('a')?.textContent).toBe('%SITE_NAME%');
});
it('does not invent a variable for an unsupported attribute name', async () => {
  expect(
    await htmlToMarkdown(
      '<p>Before<span data-content-variable="INVALID-KEY"></span>After</p>'
    )
  ).toBe('BeforeAfter');
});
it('retains the default treatment of blank blocks and ordinary empty spans', async () => {
  expect(
    await htmlToMarkdown(
      '<p>Before</p><p></p><div></div><p>After<span></span></p>'
    )
  ).toBe('Before\n\nAfter');
});
it('keeps literal variable HTML inside code as code', async () => {
  const literal = '<span data-content-variable="SITE_NAME"></span>';
  const stored = await htmlToMarkdown(
    '<pre><code>&lt;span data-content-variable="SITE_NAME"&gt;&lt;/span&gt;</code></pre>'
  );
  const restored = new DOMParser().parseFromString(
    markdownToHtml(stored),
    'text/html'
  );
  expect(restored.querySelector('pre code')?.textContent?.trim()).toBe(literal);
  expect(stored).not.toContain('%SITE_NAME%');
});
it('preserves styled containers and nonempty spans alongside variable atoms', async () => {
  const stored = await htmlToMarkdown(
    '<div class="card"><p class="text-center">Hello <span data-content-variable="COMPANY_NAME"></span></p></div><p><span class="label">Visible</span> <span data-content-variable="SITE_NAME"></span></p>'
  );
  const restored = new DOMParser().parseFromString(
    markdownToHtml(stored),
    'text/html'
  );
  expect(restored.querySelector('.card .text-center')?.textContent).toBe(
    'Hello %COMPANY_NAME%'
  );
  expect(restored.querySelector('.label')?.textContent).toBe('Visible');
  expect(stored).toContain('%SITE_NAME%');
});
it('does not replace visible content in a nonempty variable-tagged span', async () => {
  const stored = await htmlToMarkdown(
    '<p><span data-content-variable="SITE_NAME">Visible content</span></p>'
  );
  expect(stored).toContain('Visible content');
});
