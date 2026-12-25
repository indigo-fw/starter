// @vitest-environment node
import extractor from '../i18n/generate-po-files.js';
import poEntries from '../i18n/po-entries.cjs';
import { parsePoContent } from '../i18n/po-parse.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';

const { writePoFile, readExistingTranslations } = extractor as {
  readExistingTranslations: (file: string) => Promise<unknown>;
  writePoFile: (
    file: string,
    locale: string,
    entries: Record<
      string,
      { value: string; references: string[]; plural?: string }
    >
  ) => Promise<void>;
};
const root = mkdtempSync(path.join(tmpdir(), 'po-write-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
it('writes source keys that overlap object prototypes without inherited translations', async () => {
  const file = path.join(root, 'prototype-keys.po');
  const entries = Object.fromEntries(
    ['constructor', '__proto__'].map((key) => [
      key,
      { value: key, references: ['src/example.tsx:1'] },
    ])
  );
  await writePoFile(file, 'de', entries);
  const values = parsePoContent(readFileSync(file, 'utf8')).General;
  expect(Object.hasOwn(values, 'constructor')).toBe(true);
  expect(Object.hasOwn(values, '__proto__')).toBe(true);
  expect(values?.['__proto__']).toBe('__proto__');
});

const named = 'General###__$$$Pricing';
const entry = (reference: string) => ({
  value: 'Pricing',
  references: [reference],
});

it.each(['', 'msgctxt "General"\n'])(
  'preserves the existing General translation when context spelling changes: %j',
  async (context) => {
    const file = path.join(root, context ? 'named.po' : 'implicit.po');
    writeFileSync(file, context + 'msgid "Pricing"\nmsgstr "Preise"\n');
    await writePoFile(file, 'de', {
      [context ? 'Pricing' : named]: entry('src/config/public-navigation.ts:1'),
    });
    expect(parsePoContent(readFileSync(file, 'utf8')).General?.Pricing).toBe(
      'Preise'
    );
  }
);

it('merges equivalent General keys and references without an English shadow entry', async () => {
  const file = path.join(root, 'merged.po');
  writeFileSync(
    file,
    'msgid "Pricing"\nmsgstr "Preise"\n\nmsgctxt "General"\nmsgid "Pricing"\nmsgstr "Pricing"\n'
  );
  await writePoFile(file, 'de', {
    Pricing: entry('src/app/pricing/page.tsx:1'),
    [named]: entry('src/config/public-navigation.ts:1'),
  });
  const result = readFileSync(file, 'utf8');
  expect(result.match(/^msgid "Pricing"$/gm)).toHaveLength(1);
  expect(result).toContain('#: src/app/pricing/page.tsx:1');
  expect(result).toContain('#: src/config/public-navigation.ts:1');
  expect(parsePoContent(result).General?.Pricing).toBe('Preise');
});

it('never borrows a General translation for a different namespace', async () => {
  const file = path.join(root, 'distinct.po');
  writeFileSync(file, 'msgid "Pricing"\nmsgstr "Preise"\n');
  await writePoFile(file, 'de', {
    'Special###__$$$Pricing': entry('src/special.ts:1'),
  });
  expect(parsePoContent(readFileSync(file, 'utf8')).Special?.Pricing).toBe(
    'Pricing'
  );
});

it.each([false, true])(
  'preserves the last real General translation when duplicates disagree: %j',
  async (reverse) => {
    const file = path.join(root, 'conflict-' + reverse + '.po');
    const first = 'msgid "Pricing"\nmsgstr "Tarife"\n';
    const second = 'msgctxt "General"\nmsgid "Pricing"\nmsgstr "Preise"\n';
    const before = reverse ? second + '\n' + first : first + '\n' + second;
    writeFileSync(file, before);
    await writePoFile(file, 'de', {
      Pricing: entry('src/app/pricing/page.tsx:1'),
    });
    expect(parsePoContent(readFileSync(file, 'utf8')).General?.Pricing).toBe(
      parsePoContent(before).General?.Pricing
    );
  }
);

it('refuses an unreadable existing catalogue instead of generating English replacements', async () => {
  await expect(readExistingTranslations(root)).rejects.toThrow();
  await expect(
    writePoFile(root, 'de', { Pricing: entry('src/app/pricing/page.tsx:1') })
  ).rejects.toThrow();
});

it('writes reference-only changes and is byte stable on the next run', async () => {
  const file = path.join(root, 'references.po');
  await writePoFile(file, 'de', { Pricing: entry('src/core-chat/old.ts:1') });
  await writePoFile(file, 'de', {
    Pricing: entry('src/app/(public)/layout.tsx:1'),
  });
  const result = readFileSync(file, 'utf8');
  expect(result).toContain('#: src/app/(public)/layout.tsx:1');
  expect(result).not.toContain('#: src/core-chat/old.ts:1');
  await writePoFile(file, 'de', {
    Pricing: entry('src/app/(public)/layout.tsx:1'),
  });
  expect(readFileSync(file, 'utf8')).toBe(result);
});

it('restores a retained General translation when a key returns to active source', async () => {
  const file = path.join(root, 'restored.po');
  writeFileSync(
    file,
    '#~ msgctxt "General"\n#~ msgid "Pricing"\n#~ msgstr "Preise"\n'
  );
  await writePoFile(file, 'de', {
    Pricing: entry('src/app/pricing/page.tsx:1'),
  });
  const result = readFileSync(file, 'utf8');
  expect(parsePoContent(result).General?.Pricing).toBe('Preise');
  expect(result).not.toContain('#~ msgid "Pricing"');
});

it('does not replace an active English choice with an older removed translation', async () => {
  const file = path.join(root, 'active-choice.po');
  writeFileSync(
    file,
    'msgid "Pricing"\nmsgstr "Pricing"\n\n#~ msgid "Pricing"\n#~ msgstr "Preise"\n'
  );
  await writePoFile(file, 'de', {
    Pricing: entry('src/app/pricing/page.tsx:1'),
  });
  expect(parsePoContent(readFileSync(file, 'utf8')).General?.Pricing).toBe(
    'Pricing'
  );
});

it('retains the catalogue creation date when adding a label', async () => {
  const file = path.join(root, 'creation-date.po');
  writeFileSync(
    file,
    'msgid ""\nmsgstr ""\n"POT-Creation-Date: 2000-01-01T00:00:00Z\\n"\n'
  );
  await writePoFile(file, 'de', {
    Pricing: entry('src/app/pricing/page.tsx:1'),
  });
  expect(readFileSync(file, 'utf8')).toContain(
    'POT-Creation-Date: 2000-01-01T00:00:00Z'
  );
});

it('does not churn catalogue timestamps when generated plural keys are present', async () => {
  const file = path.join(root, 'plural-replay.po');
  const entries = {
    '1 item': {
      value: '1 item',
      plural: '%d items',
      references: ['src/app/example.tsx:1'],
    },
  };
  await writePoFile(file, 'de', entries);
  const before = readFileSync(file, 'utf8');
  await writePoFile(file, 'de', entries);
  expect(readFileSync(file, 'utf8')).toBe(before);
});

it('retains all translated plural branches, header rules and translator metadata across removal and restoration', async () => {
  const file = path.join(root, 'plural-retention.po');
  const original = `msgid ""
msgstr ""
"Language: cs\\n"
"Plural-Forms: nplurals=3; plural=(n==1 ? 0 : n>=2 && n<=4 ? 1 : 2);\\n"
"X-Translator-Note: keep this\\n"

# Translator: reviewed wording
#, fuzzy
msgctxt "General"
msgid "%d item"
msgid_plural "%d items"
msgstr[0] "%d položka"
msgstr[1] "%d položky"
msgstr[2] "%d položek"
`;
  writeFileSync(file, original);
  const entries = {
    '%d item': {
      value: '%d item',
      plural: '%d items',
      references: ['src/example.tsx:1'],
    },
  };
  const expected = { 0: '%d položka', 1: '%d položky', 2: '%d položek' };
  await writePoFile(file, 'cs', entries);
  const first = readFileSync(file, 'utf8');
  expect(first).toContain('nplurals=3;');
  expect(first).toContain('X-Translator-Note: keep this');
  expect(first).toContain('# Translator: reviewed wording');
  expect(first).toContain('#, fuzzy');
  expect(
    poEntries.parsePoEntries(first).find((entry) => entry.msgid === '%d item')
      ?.forms
  ).toEqual(expected);
  await writePoFile(file, 'cs', {});
  const removed = poEntries
    .parsePoEntries(readFileSync(file, 'utf8'))
    .find((entry) => entry.msgid === '%d item');
  expect(removed?.obsolete).toBe(true);
  expect(removed?.forms).toEqual(expected);
  await writePoFile(file, 'cs', entries);
  expect(
    poEntries
      .parsePoEntries(readFileSync(file, 'utf8'))
      .find((entry) => entry.msgid === '%d item')?.forms
  ).toEqual(expected);
  const restored = readFileSync(file, 'utf8');
  await writePoFile(file, 'cs', entries);
  expect(readFileSync(file, 'utf8')).toBe(restored);
});

it('normalizes old raw multiline output without translating literal escape text or losing values', async () => {
  const file = path.join(root, 'legacy-multiline.po');
  writeFileSync(
    file,
    'msgid "Option A\nOption B"\nmsgstr "Volba A\\u00e1\nVolba B"\n'
  );
  const entries = {
    'Option A\nOption B': {
      value: 'Option A\nOption B',
      references: ['src/example.tsx:1'],
    },
  };
  await writePoFile(file, 'cs', entries);
  const output = readFileSync(file, 'utf8');
  expect(output).toContain('msgid "Option A\\nOption B"');
  expect(parsePoContent(output).General?.['Option A\nOption B']).toBe(
    'Volba A\\u00e1\nVolba B'
  );
  await writePoFile(file, 'cs', entries);
  expect(readFileSync(file, 'utf8')).toBe(output);
});

it('merges General aliases without resetting a translated plural branch', async () => {
  const file = path.join(root, 'plural-alias.po');
  writeFileSync(
    file,
    'msgid "%d item"\nmsgid_plural "%d items"\nmsgstr[0] "%d Artikel"\nmsgstr[1] ""\n\nmsgctxt "General"\nmsgid "%d item"\nmsgid_plural "%d items"\nmsgstr[0] "%d item"\nmsgstr[1] "%d Artikel (mehrere)"\n'
  );
  await writePoFile(file, 'de', {
    '%d item': {
      value: '%d item',
      plural: '%d items',
      references: ['src/example.tsx:1'],
    },
  });
  expect(
    poEntries
      .parsePoEntries(readFileSync(file, 'utf8'))
      .find((entry) => entry.msgid === '%d item')?.forms
  ).toEqual({ 0: '%d Artikel', 1: '%d Artikel (mehrere)' });
});

it.each([
  'msgid "Broken"\nmsgstr "unterminated',
  'msgid "%d item"\nmsgid_plural "%d old items"\nmsgstr[0] "One"\nmsgstr[1] "Many"',
])(
  'refuses malformed or changed plural source without rewriting the file: %s',
  async (original) => {
    const file = path.join(root, 'refuse-' + original.length + '.po');
    writeFileSync(file, original);
    await expect(
      writePoFile(file, 'de', {
        '%d item': {
          value: '%d item',
          plural: '%d items',
          references: ['src/example.tsx:1'],
        },
      })
    ).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(original);
  }
);
