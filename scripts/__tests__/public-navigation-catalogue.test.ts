// @vitest-environment node
import extractor from '../i18n/generate-po-files.js';
import { chunkManifest, parsePoContent } from '../i18n/po-parse.mjs';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

import { publicNavigation } from '@/config/public-navigation';

const { isAdminFile } = extractor as {
  isAdminFile: (file: string, source: string) => boolean;
};
const root = process.cwd();
const labels = [
  ...new Set([
    'Main navigation',
    ...(publicNavigation.primary ?? []).map((item) => item.label),
    ...(publicNavigation.footerGroups ?? []).flatMap((group) => [
      group.label,
      ...group.items.map((item) => item.label),
    ]),
  ]),
];

it('classifies the navigation config as public content', () => {
  const filename = path.join(root, 'src/config/public-navigation.ts');
  expect(isAdminFile(filename, readFileSync(filename, 'utf8'))).toBe(false);
});

it.each(['en', 'de', 'es', 'fr'])(
  'retains configured navigation labels in the %s public catalogue',
  (locale) => {
    const catalogue = parsePoContent(
      readFileSync(path.join(root, 'locales/public', locale + '.po'), 'utf8')
    );
    for (const label of labels)
      expect(catalogue.General?.[label], label).toBeTruthy();
  }
);

it('keeps navigation labels outside optional client message chunks', () => {
  const chunkConfig = path.join(root, 'locales/chunks.json');
  const chunks: Record<string, string[]> = existsSync(chunkConfig)
    ? JSON.parse(readFileSync(chunkConfig, 'utf8'))
    : {};
  const manifest = chunkManifest(
    readFileSync(path.join(root, 'locales/public/en.po'), 'utf8'),
    chunks
  ) as Record<string, Record<string, string[]>>;
  for (const namespaces of Object.values(manifest)) {
    for (const label of labels)
      expect(namespaces.General ?? []).not.toContain(label);
  }
});
