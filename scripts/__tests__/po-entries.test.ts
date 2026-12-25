// @vitest-environment node
import poEntries from '../i18n/po-entries.cjs';
import { chunkManifest, parsePoContent } from '../i18n/po-parse.mjs';
import { createTranslator } from 'next-intl';
import { expect, it } from 'vitest';

const { parsePoEntries, quotePoString } = poEntries;

it('decodes continued context, key, translation and plural fields exactly once', () => {
  const po = String.raw`msgctxt ""
"General::"
"verb"
msgid ""
"Line one\n"
"Line two."
msgstr ""
"Zeile eins\n"
"Zeile zwei: \"Zitat\" C:\\folder\t!"

msgid "%d item"
msgid_plural ""
"%d "
"items"
msgstr[0] "%d "
"Element"
msgstr[1] ""
"%d Elemente"
`;
  const messages = parsePoContent(po);
  expect(messages.General?.['Line one\nLine two@@@::verb']).toBe(
    'Zeile eins\nZeile zwei: "Zitat" C:\\folder\t!'
  );
  const plural = messages.General?.['%d item'];
  if (typeof plural !== 'string') throw new Error('Missing synthetic plural');
  const t = createTranslator({ locale: 'de', messages: { plural } });
  expect(t('plural', { count: 1 })).toBe('1 Element');
  expect(t('plural', { count: 2 })).toBe('2 Elemente');
});

it('round trips quotes, slashes, controls and literal escape text', () => {
  const value = '"quoted" \\n \\u00e1\n\r\t\b\f\v\0\x07';
  const [entry] = parsePoEntries(
    'msgid "Example"\nmsgstr ' + quotePoString(value)
  );
  expect(entry?.value).toBe(value);
});

it('keeps continued referenced keys in the same message chunk and excludes obsolete refs', () => {
  const po = `#: src/core-chat/components/Foo.tsx:1
msgctxt "General"
msgid ""
"Long "
"label."
msgstr ""

#: src/components/Header.tsx:1
#~ msgid "Long label."
#~ msgstr "Old label"
`;
  expect(chunkManifest(po, { chat: ['src/core-chat/'] })).toEqual({
    chat: { General: ['Long label@@@'] },
  });
  expect(parsePoContent(po)).toEqual({
    General: { 'Long label@@@': 'Long label.' },
  });
});

it('reads adjacent records and contexts without losing either namespace', () => {
  const po =
    'msgid "One"\nmsgstr "Eins"\nmsgctxt "Other"\nmsgid "Two"\nmsgstr "Zwei"';
  expect(parsePoContent(po)).toEqual({
    General: { One: 'Eins' },
    Other: { Two: 'Zwei' },
  });
});

it('keeps catalogue keys and namespaces out of object prototypes', () => {
  const messages = parsePoContent(
    'msgctxt "__proto__"\nmsgid "constructor"\nmsgstr "Wert"'
  );
  expect(Object.hasOwn(messages, '__proto__')).toBe(true);
  expect(messages.__proto__?.constructor).toBe('Wert');
  expect(Object.prototype).not.toHaveProperty('Wert');
});

it('retains every indexed plural branch and refuses unsupported runtime mapping', () => {
  const po =
    'msgid "%d item"\nmsgid_plural "%d items"\nmsgstr[0] "one"\nmsgstr[1] "few"\nmsgstr[2] "many"';
  expect(parsePoEntries(po)[0]?.forms).toEqual({
    0: 'one',
    1: 'few',
    2: 'many',
  });
  expect(() => parsePoContent(po)).toThrow(
    'explicit runtime plural-rule mapping'
  );
});

it.each([
  'msgid "Broken"\nmsgstr "unterminated',
  'msgid "Broken"\nmsgstr "value"\nmsgstr "another"',
  'msgid "Broken"\nmsgstr "value"\nmsgstr[0] "plural"',
  'msgid "Broken"\nmsgid_plural "plural"',
  'msgid "Broken"\nmsgstr[100] "oversized"',
  '"orphan continuation"',
  'msgctxt "Missing key"',
  'msgstr "Value before key"\nmsgid "Key"',
  'msgctxt "Active"\n#~ msgid "Obsolete"\n#~ msgstr "Value"',
  'msgid "Broken"\nmsgstr "\\q"',
  'msgid "Broken"\nmsgstr "\\u00e1"',
  'msgid "Raw\nnewline"\nmsgstr "value"',
])('rejects malformed or unsupported input: %s', (po) => {
  expect(() => parsePoEntries(po)).toThrow();
});

it('allows only the explicit legacy-reader path to recover old writer output', () => {
  const po = 'msgid "Option A\nOption B"\nmsgstr "A\\u00e1\nB"';
  const [entry] = parsePoEntries(po, {
    legacyRawNewlines: true,
    legacyEscapes: true,
  });
  expect(entry?.msgid).toBe('Option A\nOption B');
  expect(entry?.value).toBe('A\\u00e1\nB');
  expect(() =>
    parsePoEntries('msgid "Broken\nmsgstr "value"', { legacyRawNewlines: true })
  ).toThrow();
});
