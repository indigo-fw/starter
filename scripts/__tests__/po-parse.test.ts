import { chunkManifest, parsePoContent } from '../i18n/po-parse.mjs';
import { describe, expect, it } from 'vitest';

const HEADER = `msgid ""
msgstr ""
"Content-Type: text/plain; charset=UTF-8\\n"
`;

describe('parsePoContent', () => {
  it('maps msgid to namespace + key, dots encoded for next-intl', () => {
    const po = `${HEADER}
msgid "Hello"
msgstr "Hallo"

msgctxt "Nav"
msgid "Sign in."
msgstr "Anmelden."
`;
    expect(parsePoContent(po)).toEqual({
      General: { Hello: 'Hallo' },
      Nav: { 'Sign in@@@': 'Anmelden.' },
    });
  });

  it('falls back to the English msgid for an untranslated (empty) msgstr', () => {
    const po = `${HEADER}
msgid "Save changes"
msgstr ""

msgctxt "Nav::verb"
msgid "Post"
msgstr ""
`;
    expect(parsePoContent(po)).toEqual({
      General: { 'Save changes': 'Save changes' },
      Nav: { 'Post::verb': 'Post' },
    });
  });

  it('never lets an untranslated duplicate overwrite a translated entry', () => {
    const po = `${HEADER}
msgctxt "General"
msgid "Save"
msgstr "Speichern"

msgid "Save"
msgstr ""
`;
    expect(parsePoContent(po)).toEqual({ General: { Save: 'Speichern' } });

    const reversed = `${HEADER}
msgid "Save"
msgstr ""

msgctxt "General"
msgid "Save"
msgstr "Speichern"
`;
    expect(parsePoContent(reversed)).toEqual({
      General: { Save: 'Speichern' },
    });
  });

  it('converts plural entries to ICU with # for the locale-formatted count', () => {
    const po = `${HEADER}
msgid "%d item"
msgid_plural "%d items"
msgstr[0] "%d Element"
msgstr[1] "%d Elemente"
`;
    expect(parsePoContent(po)).toEqual({
      General: {
        '%d item': '{count, plural, one {# Element} other {# Elemente}}',
      },
    });
  });

  it('quotes a literal # inside a plural branch and maps %s to {value}', () => {
    const po = `${HEADER}
msgid "#%d of %s"
msgid_plural "#%d of %s"
msgstr[0] "Nr. #%d von %s"
msgstr[1] "Nr. #%d von %s"
`;
    expect(parsePoContent(po).General['#%d of %s']).toBe(
      "{count, plural, one {Nr. '#'# von {value}} other {Nr. '#'# von {value}}}"
    );
  });

  it('falls back to msgid / msgid_plural for an untranslated plural', () => {
    const po = `${HEADER}
msgid "%d comment"
msgid_plural "%d comments"
msgstr[0] ""
msgstr[1] ""
`;
    expect(parsePoContent(po).General['%d comment']).toBe(
      '{count, plural, one {# comment} other {# comments}}'
    );
  });

  it('unescapes quotes in values and keys', () => {
    const po = `${HEADER}
msgid "Say \\"hi\\""
msgstr "Sag \\"hallo\\""
`;
    expect(parsePoContent(po)).toEqual({
      General: { 'Say "hi"': 'Sag "hallo"' },
    });
  });

  it('ignores the header entry and comments', () => {
    const po = `${HEADER}
#: src/components/Foo.tsx:12
#, fuzzy
msgid "Foo"
msgstr "Bar"
`;
    expect(parsePoContent(po)).toEqual({ General: { Foo: 'Bar' } });
  });
});

describe('chunkManifest', () => {
  const po = [
    '#: src/core-chat/components/Chat.tsx:10',
    'msgid "Send"',
    'msgstr "Senden"',
    '',
    '#: src/core-chat/components/Chat.tsx:11',
    '#: src/app/(public)/chat/page.tsx:4',
    'msgid "Type a message. Enter sends."',
    'msgstr ""',
    '',
    '#: src/core-chat/components/Chat.tsx:12',
    '#: src/components/public/Header.tsx:3',
    'msgid "Sign in"',
    'msgstr "Anmelden"',
    '',
    '#: src/core-chat/components/Chat.tsx:13',
    'msgctxt "General"',
    'msgid "Free"',
    'msgstr ""',
    '',
    '#: src/app/(public)/pricing/page.tsx:9',
    'msgid "Free"',
    'msgstr "Kostenlos"',
    '',
    '#: src/core-chat/components/Chat.tsx:14',
    'msgctxt "General::verb"',
    'msgid "Post"',
    'msgstr ""',
    '',
    'msgid "No references"',
    'msgstr ""',
    '',
  ].join('\n');
  const chunks = { chat: ['src/core-chat/', 'src/app/(public)/chat/'] };

  it('moves only keys that nothing outside the chunk references', () => {
    expect(chunkManifest(po, chunks)).toEqual({
      chat: {
        General: ['Post::verb', 'Send', 'Type a message@@@ Enter sends@@@'],
      },
    });
  });

  it('keeps a key in the base when another entry for the same key is used elsewhere', () => {
    const keys = chunkManifest(po, chunks).chat?.General ?? [];
    expect(keys).not.toContain('Free');
    expect(keys).not.toContain('Sign in');
    expect(keys).not.toContain('No references');
  });

  it('derives smaller views without removing shared, contextual or base messages', () => {
    const full = chunkManifest(po, chunks);
    const manifest = chunkManifest(po, {
      directory: { from: 'chat', include: ['src/app/(public)/chat/'] },
      aliases: { from: 'chat', include: ['src/core-chat/components/Chat.tsx'] },
      ...chunks,
    });
    expect(manifest.chat).toEqual(full.chat);
    expect(manifest.directory).toEqual({
      General: ['Type a message@@@ Enter sends@@@'],
    });
    expect(manifest.aliases).toEqual(full.chat);
    expect(manifest.aliases.General).not.toContain('Free');
  });
  it('rejects unknown, nested and empty source groups before compiling', () => {
    for (const rule of [
      { from: 'other', include: ['src/'] },
      { from: 'chat', include: [] },
      { from: 'chat', include: [''] },
      { from: 'directory', include: ['src/'] },
    ]) {
      expect(() => chunkManifest(po, { ...chunks, directory: rule })).toThrow(
        'Invalid derived message chunk'
      );
    }
  });

  it('returns empty chunks when no prefix matches', () => {
    expect(chunkManifest(po, { cam: ['src/core-cam/'] })).toEqual({ cam: {} });
  });
});
