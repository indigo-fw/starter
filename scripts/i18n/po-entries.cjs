/** Shared PO reader for extraction, compilation and message-chunk ownership. */

function decodeString(quoted, line, legacyEscapes) {
  return quoted
    .slice(1, -1)
    .replace(
      /\\(u[0-9a-fA-F]{4}|\d{1,3}|x[0-9a-fA-F]{1,2}|.)/g,
      (_, escape) => {
        const simple = {
          '\\': '\\',
          '"': '"',
          n: '\n',
          r: '\r',
          t: '\t',
          b: '\b',
          f: '\f',
          v: '\v',
          a: '\x07',
          '?': '?',
        };
        if (Object.hasOwn(simple, escape)) return simple[escape];
        if (/^[0-7]{1,3}$/.test(escape))
          return String.fromCharCode(Number.parseInt(escape, 8));
        if (/^x[0-9a-fA-F]{1,2}$/.test(escape))
          return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
        if (legacyEscapes && /^u[0-9a-fA-F]{4}$/.test(escape))
          return '\\' + escape;
        throw new Error(`Unsupported PO escape at line ${line}: \\${escape}`);
      }
    );
}

function quotePoString(value) {
  return (
    '"' +
    value.replace(/[\\"\x00-\x1f\x7f]/g, (character) => {
      const simple = {
        '\\': '\\\\',
        '"': '\\"',
        '\n': '\\n',
        '\r': '\\r',
        '\t': '\\t',
        '\b': '\\b',
        '\f': '\\f',
        '\v': '\\v',
      };
      return (
        simple[character] ??
        '\\' + character.charCodeAt(0).toString(8).padStart(3, '0')
      );
    }) +
    '"'
  );
}

/**
 * @typedef {{context: string|null, msgid: string|null, plural: string|null,
 * value: string|null, forms: Record<string,string>, obsolete: boolean,
 * references: string[], comments: string[], raw: string}} PoEntry
 */

/**
 * Read standard quoted/continued PO fields without evaluating catalogue input.
 * Invalid or unsupported syntax throws before an extractor can overwrite it.
 * @param {string} content
 * @param {{legacyRawNewlines?: boolean, legacyEscapes?: boolean}} [options]
 * @returns {PoEntry[]}
 */
function parsePoEntries(content, options = {}) {
  const entries = [];
  const fresh = () => ({
    context: null,
    msgid: null,
    plural: null,
    value: null,
    forms: Object.create(null),
    obsolete: false,
    references: [],
    comments: [],
    raw: '',
  });
  let entry = fresh();
  let field = null;
  let pendingComments = [];
  const hasTranslation = () =>
    entry.value !== null || Object.keys(entry.forms).length > 0;
  const flush = (line) => {
    if (entry.msgid !== null) {
      if (
        entry.plural !== null
          ? entry.value !== null || !Object.keys(entry.forms).length
          : entry.value === null || Object.keys(entry.forms).length
      ) {
        throw new Error(
          `Incomplete or conflicting PO translation before line ${line}`
        );
      }
      entries.push(entry);
    } else if (entry.context !== null || hasTranslation()) {
      throw new Error(`PO field without msgid before line ${line}`);
    }
    entry = fresh();
    field = null;
    const pending = pendingComments;
    pendingComments = [];
    for (const comment of pending) addComment(comment);
  };
  const addComment = (text) => {
    entry.raw += text + '\n';
    if (text.startsWith('#:'))
      entry.references.push(
        ...text.slice(2).trim().split(/\s+/).filter(Boolean)
      );
    else entry.comments.push(text);
  };
  const lines = content
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    const original = lines[index].trim();
    if (!original) {
      flush(lineNumber);
      continue;
    }
    const obsolete = original.startsWith('#~');
    let text = obsolete ? original.replace(/^#~\s?/, '') : original;
    if (text.startsWith('#')) {
      if (hasTranslation()) pendingComments.push(original);
      else addComment(original);
      continue;
    }
    const directive =
      /^(msgctxt|msgid_plural|msgid|msgstr(?:\[(\d+)\])?)\s+("(?:[^"\\]|\\.)*")$/;
    if (
      options.legacyRawNewlines &&
      /^msg(?:ctxt|id(?:_plural)?|str(?:\[\d+\])?)\s+"/.test(text) &&
      !text.endsWith('"')
    ) {
      // Older Indigo writers emitted raw newlines from source string literals.
      while (!directive.test(text) && index + 1 < lines.length) {
        const next = lines[++index];
        const part = obsolete ? next.replace(/^\s*#~\s?/, '') : next;
        if (/^\s*(?:#|msg(?:ctxt|id|str))/.test(part))
          throw new Error(
            `Unterminated legacy PO string at line ${lineNumber}`
          );
        text += '\n' + part;
      }
    }
    const match = text.match(directive);
    const continuation = /^"(?:[^"\\]|\\.)*"$/.test(text);
    if (!match && !continuation)
      throw new Error(`Unsupported PO syntax at line ${lineNumber}`);
    const name = match?.[1];
    if ((name === 'msgctxt' || name === 'msgid') && entry.msgid !== null)
      flush(lineNumber);
    if (
      (entry.context !== null || entry.msgid !== null || hasTranslation()) &&
      entry.obsolete !== obsolete
    )
      throw new Error(
        `Mixed active and obsolete PO fields at line ${lineNumber}`
      );
    entry.obsolete = obsolete;
    if (pendingComments.length)
      throw new Error(
        `PO continuation after entry comments at line ${lineNumber}`
      );
    entry.raw += (obsolete ? '#~ ' + text : text) + '\n';
    if (match) {
      if (
        (name === 'msgid' && hasTranslation()) ||
        (name !== 'msgid' && name !== 'msgctxt' && entry.msgid === null)
      ) {
        throw new Error(`PO fields out of order at line ${lineNumber}`);
      }
      const value = decodeString(match[3], lineNumber, options.legacyEscapes);
      if (name === 'msgctxt') field = 'context';
      else if (name === 'msgid') field = 'msgid';
      else if (name === 'msgid_plural') field = 'plural';
      else if (match[2] !== undefined) {
        const form = Number(match[2]);
        if (form > 99)
          throw new Error(`Unsupported PO plural index at line ${lineNumber}`);
        field = form;
      } else field = 'value';
      if (typeof field === 'number') {
        if (Object.hasOwn(entry.forms, field))
          throw new Error(`Duplicate PO plural field at line ${lineNumber}`);
        entry.forms[field] = value;
      } else {
        if (entry[field] !== null)
          throw new Error(`Duplicate PO field at line ${lineNumber}`);
        entry[field] = value;
      }
    } else {
      if (field === null)
        throw new Error(`PO continuation without field at line ${lineNumber}`);
      const value = decodeString(text, lineNumber, options.legacyEscapes);
      if (typeof field === 'number') entry.forms[field] += value;
      else entry[field] += value;
    }
  }
  flush(lines.length + 1);
  return entries;
}

module.exports = { parsePoEntries, quotePoString };
