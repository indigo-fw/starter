// @vitest-environment node
import extractor from '../i18n/generate-po-files.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';

const { extractTranslationsFromFile, TRANSLATION_FUNCTIONS } = extractor as {
  extractTranslationsFromFile: (
    file: string
  ) => Promise<Record<string, { value: string }>>;
  TRANSLATION_FUNCTIONS: Set<string>;
};
const dir = mkdtempSync(path.join(tmpdir(), 'po-extract-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('collects public client strings, plurals and data markers', async () => {
  expect(TRANSLATION_FUNCTIONS.has('useBlankTranslations')).toBe(true);
  const file = path.join(dir, 'Component.tsx');
  writeFileSync(
    file,
    `'use client';
import { dataTranslations, useBlankTranslations } from '@/lib/translations';
const _d = dataTranslations('General');
const OPTIONS = [{ label: _d('Satisfied') }];
export function Component({ count }: { count: number }) {
  const __ = useBlankTranslations();
  return (
    <p title={__('Close cookie banner')}>
      {__('Page {page} of {totalPages}', { page: 1, totalPages: 2 })}
      {__._n('1 item', '%d items', count)}
      {OPTIONS.map((o) => __(o.label))}
    </p>
  );
}
`
  );
  const keys = Object.keys(await extractTranslationsFromFile(file));
  expect(keys).toEqual(
    expect.arrayContaining([
      'Close cookie banner',
      'Page {page} of {totalPages}',
      '1 item',
    ])
  );
  // The data marker registers its key under the General context.
  expect(keys.some((k) => k.endsWith('Satisfied'))).toBe(true);
});

it('sends config files to the admin catalogue unless they opt into the public one', () => {
  const { isAdminFile } = extractor as {
    isAdminFile: (file: string, content?: string) => boolean;
  };
  const config = path.join(process.cwd(), 'src', 'config', 'plans.ts');
  expect(isAdminFile(config, "const name = _d('Free');")).toBe(true);
  expect(
    isAdminFile(config, "// i18n-catalogue: public\r\nconst name = _d('Free');")
  ).toBe(false);
  // Only a whole comment line counts, not a mention inside other text.
  expect(isAdminFile(config, "const doc = '// i18n-catalogue: public';")).toBe(
    true
  );
  const page = path.join(process.cwd(), 'src', 'app', '(public)', 'page.tsx');
  expect(isAdminFile(page, '')).toBe(false);
});

it('sends module dashboard and admin templates to the admin catalogue', () => {
  const { isAdminFile } = extractor as {
    isAdminFile: (file: string, content?: string) => boolean;
  };
  const at = (...parts: string[]) => path.join(process.cwd(), 'src', ...parts);
  expect(
    isAdminFile(
      at(
        'core-store',
        '_templates',
        'app',
        'dashboard',
        '(panel)',
        'store',
        'page.tsx'
      )
    )
  ).toBe(true);
  expect(
    isAdminFile(
      at('core-blog', '_templates', 'components', 'admin', 'PostForm.tsx')
    )
  ).toBe(true);
  // Public templates and module components stay public.
  expect(
    isAdminFile(
      at('core-store', '_templates', 'app', '(public)', 'store', 'client.tsx')
    )
  ).toBe(false);
  expect(isAdminFile(at('core-store', 'components', 'cart', 'Cart.tsx'))).toBe(
    false
  );
  // A template that renders on public pages can still opt out.
  expect(
    isAdminFile(
      at('core-store', '_templates', 'app', 'dashboard', 'Widget.tsx'),
      '// i18n-catalogue: public\n'
    )
  ).toBe(false);
});

it('extracts exact translator slots from awaited Promise.all tuples without guessing through spreads or other calls', async () => {
  const file = path.join(dir, 'Concurrent.tsx');
  writeFileSync(
    file,
    `
    async function billing(){
      const [locale, , label, contextual, unrelated]=await Promise.all([getLocale(),getServerTranslations(),getServerTranslations(),getServerTranslations('Billing'),loadData()]);
      label('Review in billing');
      label._n('One offer','Several offers',3);
      const alias = contextual;
      alias('Payment status');
      unrelated('Not a label');
      locale('Never a label');
      const [maybe]=await Promise.all([...values,getServerTranslations()]);
      maybe('Unknown position');
      const [other]=await requests.all([getServerTranslations()]);
      other('Another API');
      const [dynamic]=await Promise.all([getServerTranslations(context)]);
      dynamic('Unknown namespace');
      const [...rest]=await Promise.all([getServerTranslations()]);
      rest('Rest binding');
    }
    function another(label) { label('Other function'); }
    label('Outside scope');
  `
  );
  const keys = Object.keys(await extractTranslationsFromFile(file));
  expect(keys.sort()).toEqual([
    'Billing###__$$$Payment status',
    'One offer',
    'Review in billing',
  ]);
});
