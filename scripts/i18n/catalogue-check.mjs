/**
 * Catalogue guard: every message of every locale must compile as ICU and use
 * exactly the placeholders of its English message. A broken or mismatched
 * translation otherwise falls back to English at runtime without any signal.
 * Used by scripts/__tests__/catalogue-check.test.ts; reads the PO files, not
 * the gitignored build output.
 */
import { parsePoContent } from './po-parse.mjs';
import { createTranslator } from 'next-intl';
import fs from 'node:fs';
import path from 'node:path';

/** ICU argument names in a message: `{name}` and `{count, plural, ...}` heads. */
export function argumentNames(message) {
  const names = new Set();
  // Text inside ICU quotes ('{literal}') is not an argument.
  const unquoted = message.replace(/'[^']*'/g, '');
  for (const match of unquoted.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g))
    names.add(match[1]);
  return [...names].sort();
}

/**
 * Problems in one locale catalogue compared with the English one, as
 * readable strings. `messages` and `english` are parsePoContent results.
 */
export function catalogueProblems(locale, messages, english) {
  const problems = [];
  for (const [namespace, entries] of Object.entries(messages)) {
    for (const [key, message] of Object.entries(entries)) {
      const reference = english[namespace]?.[key];
      // A double-escaped PO translation can compile as ICU yet display escape codes.
      if (
        /\\u[0-9a-f]{4}/i.test(message) &&
        reference !== undefined &&
        !/\\u[0-9a-f]{4}/i.test(reference)
      )
        problems.push(
          `${locale} ${namespace}:${key}: literal Unicode escape in translation`
        );
      const names = argumentNames(message);
      const wanted = reference === undefined ? names : argumentNames(reference);
      if (names.join(',') !== wanted.join(','))
        problems.push(
          `${locale} ${namespace}:${key}: placeholders {${names.join('}, {')}} instead of {${wanted.join('}, {')}}`
        );
      const values = Object.fromEntries(
        wanted.map((name) => [name, name === 'count' ? 2 : 'x'])
      );
      let failure = null;
      const t = createTranslator({
        locale,
        messages: { [namespace]: { [key]: message } },
        namespace,
        onError: (error) => {
          failure = error;
        },
      });
      try {
        t(key, values);
      } catch (error) {
        failure = error;
      }
      if (failure)
        problems.push(
          `${locale} ${namespace}:${key}: ${failure.code ?? 'ERROR'} ${String(failure.message).slice(0, 120)}`
        );
    }
  }
  return problems;
}

/** Check every PO catalogue under locales/{public,admin}. */
export function checkCatalogues(root = process.cwd()) {
  const problems = [];
  for (const scope of ['public', 'admin']) {
    const dir = path.join(root, 'locales', scope);
    if (!fs.existsSync(dir)) continue;
    const read = (locale) =>
      parsePoContent(fs.readFileSync(path.join(dir, `${locale}.po`), 'utf8'));
    const english = read('en');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.po'))) {
      const locale = path.basename(file, '.po');
      problems.push(
        ...catalogueProblems(locale, read(locale), english).map(
          (p) => `${scope} ${p}`
        )
      );
    }
  }
  return problems;
}
