// @vitest-environment node
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';

const root = mkdtempSync(path.join(tmpdir(), 'po-compile-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixture(name: string) {
  const directory = path.join(root, name);
  const scripts = path.join(directory, 'scripts/i18n');
  mkdirSync(scripts, { recursive: true });
  for (const file of ['po-to-json.mjs', 'po-parse.mjs', 'po-entries.cjs'])
    copyFileSync(
      path.join(process.cwd(), 'scripts/i18n', file),
      path.join(scripts, file)
    );
  for (const scope of ['public', 'admin', 'build'])
    mkdirSync(path.join(directory, 'locales', scope), { recursive: true });
  const put = (relative: string, text: string) =>
    writeFileSync(path.join(directory, 'locales', relative), text);
  put('public/en.po', 'msgid "Hello"\nmsgstr "Hello"');
  for (const file of [
    'en.json',
    'en.admin.json',
    'fr.json',
    'fr.admin.json',
    'chunks.json',
  ])
    put('build/' + file, 'SAVED ' + file);
  return {
    directory,
    put,
    read: (relative: string) =>
      readFileSync(path.join(directory, 'locales', relative), 'utf8'),
    run: () =>
      spawnSync(process.execPath, [path.join(scripts, 'po-to-json.mjs')], {
        cwd: directory,
        encoding: 'utf8',
        timeout: 60_000,
      }),
  };
}

it.each(['malformed-locale', 'unmapped-plural', 'invalid-chunk-config'])(
  'refuses %s before replacing any existing compiled catalogue',
  (name) => {
    const f = fixture(name);
    if (name === 'malformed-locale')
      f.put('public/fr.po', 'msgid "Hello"\nmsgstr "unfinished');
    else if (name === 'unmapped-plural')
      f.put(
        'public/fr.po',
        'msgid "%d item"\nmsgid_plural "%d items"\nmsgstr[0] "one"\nmsgstr[1] "few"\nmsgstr[2] "many"'
      );
    else f.put('chunks.json', '{ invalid');
    const result = f.run();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    for (const file of [
      'en.json',
      'en.admin.json',
      'fr.json',
      'fr.admin.json',
      'chunks.json',
    ])
      expect(f.read('build/' + file)).toBe('SAVED ' + file);
  }
);

it('compiles real continued PO fields and message-chunk refs through the CLI', () => {
  const f = fixture('continued');
  f.put(
    'public/en.po',
    '#: src/core-chat/example.tsx:1\nmsgid ""\n"Long "\n"label."\nmsgstr ""\n"Long "\n"label."'
  );
  f.put(
    'public/de.po',
    'msgid ""\n"Long "\n"label."\nmsgstr ""\n"Langes "\n"Etikett."'
  );
  f.put('chunks.json', JSON.stringify({ chat: ['src/core-chat/'] }));
  const result = f.run();
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(JSON.parse(f.read('build/de.json'))).toEqual({
    General: { 'Long label@@@': 'Langes Etikett.' },
  });
  expect(JSON.parse(f.read('build/chunks.json'))).toEqual({
    chat: { General: ['Long label@@@'] },
  });
});
