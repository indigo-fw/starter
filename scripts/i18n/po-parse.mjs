/**
 * PO → next-intl JSON message parser. Pure (no fs, no side effects) so it can
 * be unit-tested: scripts/__tests__/po-parse.test.ts. po-to-json.mjs does the
 * I/O.
 */
import poEntries from './po-entries.cjs';

const { parsePoEntries } = poEntries;

/**
 * Convert one PO plural branch to ICU: %d / %1$d → `#`, %s → {value}.
 * `#` (not a plain {count} argument) so ICU formats the number with the
 * locale's grouping ("1,000 items", "1.000 Elemente"); a {count} argument
 * would print String(count). A literal `#` already in the text is quoted
 * first so it is not mistaken for the number.
 */
function pluralBranchToICU(text) {
  return text
    .replace(/#/g, "'#'")
    .replace(/%\d*\$?d/g, '#')
    .replace(/%\d*\$?s/g, '{value}');
}

/**
 * Convert PO plural msgstr[0]/msgstr[1] to ICU plural format.
 * Input:  singular = "%d Element", plural = "%d Elemente"
 * Output: "{count, plural, one {# Element} other {# Elemente}}"
 */
function toICUPlural(singularStr, pluralStr) {
  const one = pluralBranchToICU(singularStr);
  const other = pluralBranchToICU(pluralStr);
  return `{count, plural, one {${one}} other {${other}}}`;
}

/** JSON key for a msgid: dots → @@@ (next-intl reads dots as nesting). */
function toKey(msgid) {
  return msgid.replace(/\./g, '@@@');
}

/**
 * Namespace and JSON key of one PO entry. msgctxt "General::verb" maps to
 * namespace "General" and key "Post::verb"; no msgctxt means "General".
 */
function entryKey(ctx, msgid) {
  const rawCtx = ctx || 'General';
  const sepIdx = rawCtx.indexOf('::');
  if (sepIdx === -1) return [rawCtx, toKey(msgid)];
  return [rawCtx.substring(0, sepIdx), toKey(msgid) + rawCtx.substring(sepIdx)];
}

/**
 * Which catalogue keys belong only to a message chunk, from the `#:` source
 * references of a PO file. `chunks` maps a chunk name to source path
 * prefixes ({ chat: ['src/core-chat/', 'src/app/(public)/chat/'] }). A key
 * belongs to a chunk when every reference of every entry that produces the
 * key lies under that chunk's prefixes; a key referenced anywhere else stays
 * in the base catalogue, so splitting can only move strings that nothing
 * outside the chunk renders. Entries without references stay in the base.
 *
 * @param {string} content PO file content (any locale; references are shared)
 * A derived chunk selects from a full chunk by any matching reference.
 * It cannot remove a key from the base or from its original chunk.
 * @param {Record<string, string[] | {from:string, include:string[]}>} chunks
 * @returns {Record<string, Record<string, string[]>>} chunk → namespace → keys
 */
export function chunkManifest(content, chunks) {
  const names = Object.keys(chunks).filter((name) =>
    Array.isArray(chunks[name])
  );
  const subsets = Object.entries(chunks)
    .filter(([, rule]) => !Array.isArray(rule))
    .map(([name, rule]) => {
      if (
        !rule ||
        typeof rule.from !== 'string' ||
        !names.includes(rule.from) ||
        !Array.isArray(rule.include) ||
        !rule.include.length ||
        !rule.include.every(
          (prefix) => typeof prefix === 'string' && prefix.trim()
        ) ||
        Object.keys(rule).some((key) => key !== 'from' && key !== 'include')
      )
        throw new Error('Invalid derived message chunk: ' + name);
      return {
        name,
        from: rule.from,
        include: rule.include,
        selected: new Set(),
      };
    });
  // slot → chunk name, or null once the key is seen outside a single chunk.
  const owner = new Map();
  const slots = new Map();
  for (const entry of parsePoEntries(content)) {
    if (entry.obsolete || !entry.msgid) continue;
    const refs = entry.references
      .map((r) => r.replace(/:\d+$/, ''))
      .filter(Boolean);
    const [ns, key] = entryKey(entry.context, entry.msgid);
    const slot = `${ns}\u0000${key}`;
    slots.set(slot, [ns, key]);
    for (const subset of subsets) {
      if (
        refs.some((ref) =>
          subset.include.some((prefix) => ref.startsWith(prefix))
        )
      )
        subset.selected.add(slot);
    }
    const chunk =
      refs.length === 0
        ? null
        : (names.find((n) =>
            refs.every((r) => chunks[n].some((prefix) => r.startsWith(prefix)))
          ) ?? null);
    const previous = owner.has(slot) ? owner.get(slot) : chunk;
    owner.set(slot, previous === chunk ? chunk : null);
  }
  const manifest = Object.fromEntries(Object.keys(chunks).map((n) => [n, {}]));
  for (const [slot, chunk] of owner) {
    if (!chunk) continue;
    const [ns, key] = slots.get(slot);
    (manifest[chunk][ns] ??= []).push(key);
    for (const subset of subsets) {
      if (subset.from === chunk && subset.selected.has(slot))
        (manifest[subset.name][ns] ??= []).push(key);
    }
  }
  for (const n of Object.keys(chunks)) {
    for (const ns of Object.keys(manifest[n])) manifest[n][ns].sort();
  }
  return manifest;
}

/**
 * Parse PO file content into `{ [namespace]: { [key]: message } }`.
 * Supports singular entries (msgid/msgstr) and plural entries
 * (msgid/msgid_plural/msgstr[0]/msgstr[1]) — converting plurals to ICU format.
 *
 * Empty msgstr = untranslated (gettext convention, see generate-po-files.js).
 * It resolves to the English msgid, so the UI never renders an empty string
 * between extraction (`bun run i18n`) and translation (`i18n:translate`).
 * next-intl treats "" as a present message, not a missing one, so this is the
 * only place the fallback can happen.
 *
 * Duplicate keys (msgctxt "General" and no msgctxt map to the same key): an
 * empty (untranslated) entry never overwrites a translated one, whichever
 * comes first in the file.
 *
 * @param {string} content
 * @returns {Record<string, Record<string, string>>}
 */
export function parsePoContent(content) {
  const result = Object.create(null);
  // `${prefix}\u0000${key}` of every key holding a real (non-empty) translation.
  const translated = new Set();
  for (const entry of parsePoEntries(content)) {
    if (entry.obsolete || !entry.msgid) continue;
    const { msgid, plural, value, forms } = entry;
    const [prefix, key] = entryKey(entry.context, msgid);

    if (!result[prefix]) result[prefix] = Object.create(null);
    const slot = `${prefix}\u0000${key}`;

    if (plural !== null) {
      if (Object.keys(forms).some((index) => Number(index) > 1)) {
        throw new Error(
          `PO plural ${msgid} needs an explicit runtime plural-rule mapping`
        );
      }
      // Plural entry → convert to ICU format. Untranslated branches fall back
      // to the English msgid / msgid_plural.
      const s = forms[0] || '';
      const p = forms[1] || '';
      const isTranslated = s !== '' || p !== '';
      if (isTranslated || !translated.has(slot)) {
        result[prefix][key] = toICUPlural(s || msgid, p || plural);
        if (isTranslated) translated.add(slot);
      }
    } else if (value !== null) {
      if (value !== '') {
        result[prefix][key] = value;
        translated.add(slot);
      } else if (!translated.has(slot)) {
        result[prefix][key] = msgid;
      }
    }
  }

  return result;
}
