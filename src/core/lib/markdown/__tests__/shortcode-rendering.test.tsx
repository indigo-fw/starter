import { htmlToMarkdown, markdownToHtml } from '../markdown';
import { parseShortcodes, serializeShortcode } from '../shortcodes-parser';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ShortcodeRenderer } from '@/core/components/content/ShortcodeRenderer';
import { ImageBlock } from '@/core/components/shortcodes/ImageBlock';

describe('authored shortcode rendering', () => {
  it.each([
    '{{image src="/original.webp" alt="Original image" w="1280" h="720"}}',
    "{{image src='/original.webp' alt='Original image' w='1280' h='720'}}",
    '[image src="/original.webp" alt="Original image" w="1280" h="720" /]',
  ])('renders actual image attributes from %s', (content) => {
    const html = renderToStaticMarkup(
      <ShortcodeRenderer content={content} components={{ image: ImageBlock }} />
    );
    const document = new DOMParser().parseFromString(html, 'text/html');
    const image = document.querySelector('img');
    expect(image?.getAttribute('src')).toBe('/original.webp');
    expect(image?.getAttribute('alt')).toBe('Original image');
    expect(image?.getAttribute('width')).toBe('1280');
    expect(image?.getAttribute('height')).toBe('720');
    expect(document.querySelector('p figure')).toBeNull();
    expect(document.body.textContent).not.toMatch(
      /unsupported shortcode|\{\{image/
    );
  });

  it.each([
    '{{roleplay-steps}}',
    '[roleplay-steps /]',
    '{{REWARD-DEMO show="calendar"}}',
  ])('supports hyphenated shortcode names: %s', (content) => {
    const items = parseShortcodes(markdownToHtml(content)).filter(
      (item) => item.type === 'shortcode'
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.name).toMatch(/^(roleplay-steps|reward-demo)$/);
  });

  it('preserves paired bracket bodies and both attribute quote styles', () => {
    expect(
      parseShortcodes(
        markdownToHtml(
          '[callout type="info" data-label=\'Next step\']Read **this**.[/callout]'
        )
      )
    ).toContainEqual({
      type: 'shortcode',
      name: 'callout',
      attrs: { type: 'info', 'data-label': 'Next step' },
      content: 'Read **this**.',
    });
  });

  it.each([
    '`{{roleplay-steps}}`',
    '```text\n{{roleplay-steps}}\n```',
    '~~~text\n{{roleplay-steps}}\n~~~',
    '    {{roleplay-steps}}',
    '`[image src="/example.jpg" /]`',
    '```text\n[image src="/example.jpg" /]\n```',
  ])('keeps code examples literal: %s', (content) => {
    const html = markdownToHtml(content);
    expect(html).toContain('<code');
    expect(
      parseShortcodes(html).some((segment) => segment.type === 'shortcode')
    ).toBe(false);
  });

  it('renders real shortcodes after a code example without corrupting quoted attributes', () => {
    const content =
      '`{{image}}`\n\n{{image src="/next.webp" alt="Read > and } safely"}}';
    const segments = parseShortcodes(markdownToHtml(content));
    expect(segments.filter((segment) => segment.type === 'shortcode')).toEqual([
      {
        type: 'shortcode',
        name: 'image',
        attrs: { src: '/next.webp', alt: 'Read > and } safely' },
        content: undefined,
      },
    ]);
    expect(segments[0]?.type).toBe('html');
  });

  it.each([
    '{{image broken=unquoted}}',
    '{{ image}}',
    '{{/image}}',
    '[not-a-shortcode](https://example.test)',
    '{{image src="unfinished}}',
  ])('keeps malformed or ordinary Markdown intact: %s', (content) => {
    expect(
      parseShortcodes(markdownToHtml(content)).some(
        (segment) => segment.type === 'shortcode'
      )
    ).toBe(false);
  });

  it('does not escape authored brace attributes during an editor round trip', async () => {
    const content = '{{image src="/hero.jpg" alt="Hero"}}';
    const restored = await htmlToMarkdown(markdownToHtml(content));
    expect(restored).toBe(content);
    expect(parseShortcodes(markdownToHtml(restored))[0]).toMatchObject({
      type: 'shortcode',
      name: 'image',
      attrs: { src: '/hero.jpg', alt: 'Hero' },
    });
  });

  it('preserves bracket serialization and multiple sequential components', () => {
    const text =
      serializeShortcode('image', { src: '/one.webp' }) +
      '\n\n{{image src="/two.jpg"}}';
    const segments = parseShortcodes(markdownToHtml(text)).filter(
      (segment) => segment.type === 'shortcode'
    );
    expect(segments.map((segment) => segment.attrs.src)).toEqual([
      '/one.webp',
      '/two.jpg',
    ]);
  });
});
