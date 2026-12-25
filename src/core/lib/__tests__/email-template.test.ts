import {
  escapeHtml,
  loadTemplateFile,
  renderTemplate,
  replacePlaceholders,
} from '../email/template';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('renderTemplate', () => {
  it.each([
    ['../layout', 'en'],
    ['support-ticket-answer', '..'],
    ['welcome', 'en/de'],
    ['welcome', 'en\\de'],
    ['welcome', 'C:'],
    ['welcome\n', 'en'],
  ])(
    'rejects invalid names before any lookup (%s, %s)',
    async (name, locale) => {
      let calls = 0;
      await expect(
        renderTemplate(
          name,
          {},
          locale,
          {
            siteName: 'Indigo',
            siteUrl: 'https://example.invalid',
            contactEmail: 'info@example.invalid',
            logoUrl: '',
            brandColor: '#111111',
          },
          {
            getTemplateOverride: async () => {
              calls++;
              return null;
            },
          }
        )
      ).rejects.toThrow('Invalid email template or locale');
      expect(calls).toBe(0);
      expect(() => loadTemplateFile(name, locale)).toThrow(
        'Invalid email template or locale'
      );
    }
  );

  it('inserts the preview as text and preserves literal replacement sequences', async () => {
    const planName = 'A <b>label</b> for $$5 & $& {{CONTENT}}';
    const escaped =
      'A &lt;b&gt;label&lt;/b&gt; for $$5 &amp; $&amp; {{CONTENT}}';
    const { html } = await renderTemplate(
      'subscription-activated',
      { planName, dashboardUrl: 'https://example.invalid/dashboard' },
      'en',
      {
        siteName: 'Indigo',
        siteUrl: 'https://example.invalid',
        contactEmail: 'support@example.invalid',
        logoUrl: '',
        brandColor: '#e91e63',
      }
    );

    expect(html).toContain(`Your ${escaped} plan is ready to use`);
    expect(html).toContain(`<strong>${escaped}</strong>`);
    expect(html).not.toContain(planName);
  });
});

describe('escapeHtml', () => {
  it('escapes HTML special characters', () => {
    expect(escapeHtml('<script>alert("xss")</script>')).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
    );
  });

  it('escapes ampersand', () => {
    expect(escapeHtml('a & b')).toBe('a &amp; b');
  });

  it('escapes single quotes', () => {
    expect(escapeHtml("it's")).toBe('it&#39;s');
  });

  it('returns safe string unchanged', () => {
    expect(escapeHtml('hello world 123')).toBe('hello world 123');
  });
});

describe('replacePlaceholders', () => {
  it('replaces {{key}} with escaped value', () => {
    const result = replacePlaceholders('Hello {{name}}!', {
      name: '<b>Bob</b>',
    });
    expect(result).toBe('Hello &lt;b&gt;Bob&lt;/b&gt;!');
  });

  it('replaces {{{key}}} with raw (unescaped) value', () => {
    const result = replacePlaceholders('Click {{{url}}}', {
      url: 'https://example.com?a=1&b=2',
    });
    expect(result).toBe('Click https://example.com?a=1&b=2');
  });

  it('leaves unmatched placeholders intact', () => {
    const result = replacePlaceholders('Hello {{name}}', {});
    expect(result).toBe('Hello {{name}}');
  });

  it('uses fallback value when key is missing', () => {
    const result = replacePlaceholders('Hello {{name|Guest}}', {});
    expect(result).toBe('Hello Guest');
  });

  it('uses fallback that references another var', () => {
    const result = replacePlaceholders('{{greeting|siteName}}', {
      siteName: 'Indigo',
    });
    expect(result).toBe('Indigo');
  });

  it('prefers actual value over fallback', () => {
    const result = replacePlaceholders('{{name|Guest}}', { name: 'Alice' });
    expect(result).toBe('Alice');
  });

  it('skips escaping when escape=false', () => {
    const result = replacePlaceholders('{{title}}', { title: 'A & B' }, false);
    expect(result).toBe('A & B');
  });

  it('handles multiple placeholders in one string', () => {
    const result = replacePlaceholders('Hi {{name}}, welcome to {{site}}!', {
      name: 'Alice',
      site: 'Indigo',
    });
    expect(result).toBe('Hi Alice, welcome to Indigo!');
  });

  it('handles mixed double and triple braces', () => {
    const result = replacePlaceholders('{{name}} - {{{url}}}', {
      name: '<b>A</b>',
      url: 'https://x.com?a=1&b=2',
    });
    expect(result).toBe('&lt;b&gt;A&lt;/b&gt; - https://x.com?a=1&b=2');
  });

  it('treats empty string value as missing (uses fallback)', () => {
    const result = replacePlaceholders('{{name|Guest}}', { name: '' });
    expect(result).toBe('Guest');
  });
});

it('keeps template and layout caches separate across brand directories', async () => {
  const base = join(process.cwd(), '.agent-tmp');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'mail-layout-'));
  try {
    for (const brand of ['first', 'second']) {
      const dir = join(root, brand);
      mkdirSync(join(dir, 'en'), { recursive: true });
      writeFileSync(
        join(dir, 'layout.html'),
        brand + ' {{HEADER_BLOCK}} {{CONTENT}} {{YEAR}}'
      );
      writeFileSync(
        join(dir, 'en', 'test.html'),
        '<!-- subject: ' + brand + ' -->\n' + brand + ' {{name}}'
      );
    }
    for (const brand of ['first', 'second', 'first']) {
      const { html, subject } = await renderTemplate(
        'test',
        { name: '{{YEAR}}' },
        'en',
        {
          siteName: 'A & B "$&" {{CONTENT}}',
          siteUrl: 'https://example.invalid',
          contactEmail: 'test@example.invalid',
          logoUrl: '',
          brandColor: '#222',
        },
        {
          templatesDir: join(root, brand),
          extraLayoutVars: { YEAR: '<year>', CONTENT: 'bad' },
        }
      );
      expect(subject).toBe(brand);
      expect(html.startsWith(brand + ' <a')).toBe(true);
      expect(html).toContain(
        'A &amp; B &quot;$&amp;&quot; {{CONTENT}}</a> ' +
          brand +
          ' {{YEAR}} &lt;year&gt;'
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it('does not re-expand a substituted value or read inherited keys', () => {
  expect(
    replacePlaceholders('{{{url}}} {{constructor}} {{empty|toString}}', {
      url: 'literal {{name}}',
      name: 'other',
    })
  ).toBe('literal {{name}} {{constructor}} toString');
});
