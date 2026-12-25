import { TRPCError } from '@trpc/server';

function invalid(message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}

/** Split trusted migration SQL without treating function bodies, quoted identifiers or comments as commands. */
export function splitModuleMigrationSql(source: string): readonly string[] {
  if (
    !source.trim() ||
    source.length > 2 * 1024 * 1024 ||
    source.includes('\0')
  )
    invalid('Module migration SQL is empty or contains NUL');
  const statements: string[] = [];
  let start = 0,
    position = 0,
    first = '',
    second = '';
  let hasContent = false;
  const blocked = new Set([
    'BEGIN',
    'COMMIT',
    'END',
    'ROLLBACK',
    'ABORT',
    'SAVEPOINT',
    'RELEASE',
    'PREPARE',
  ]);
  function append(end: number): void {
    if (!first) {
      if (hasContent) invalid('Module migration SQL has no command');
      start = end;
      hasContent = false;
      return;
    }
    if (blocked.has(first) || (first === 'START' && second === 'TRANSACTION'))
      invalid('Module migration SQL cannot control the enclosing transaction');
    const statement = source.slice(start, end).trim();
    if (statement) statements.push(statement);
    if (statements.length > 4096)
      invalid('Module migration SQL statement limit exceeded');
    start = end;
    first = '';
    second = '';
    hasContent = false;
  }
  while (position < source.length) {
    const char = source[position],
      next = source[position + 1];
    if (char === '-' && next === '-') {
      const end = source.slice(position + 2).search(/[\r\n]/);
      position = end < 0 ? source.length : position + 3 + end;
      continue;
    }
    if (char === '/' && next === '*') {
      let depth = 1;
      position += 2;
      while (position < source.length && depth) {
        if (source[position] === '/' && source[position + 1] === '*') {
          depth++;
          position += 2;
        } else if (source[position] === '*' && source[position + 1] === '/') {
          depth--;
          position += 2;
        } else position++;
        if (depth > 128)
          invalid('Module migration comment nesting limit exceeded');
      }
      if (depth) invalid('Unclosed module migration comment');
      continue;
    }
    if (char === "'" || char === '"') {
      hasContent = true;
      const quote = char;
      const escaped =
        quote === "'" &&
        /[eE]/.test(source[position - 1] ?? '') &&
        !/[A-Za-z0-9_$]/.test(source[position - 2] ?? '');
      let closed = false;
      position++;
      while (position < source.length) {
        if (escaped && source.charCodeAt(position) === 92) {
          position += 2;
          continue;
        }
        if (source[position] === quote) {
          if (source[position + 1] === quote) {
            position += 2;
            continue;
          }
          position++;
          closed = true;
          break;
        }
        position++;
      }
      if (!closed) invalid('Unclosed module migration quote');
      continue;
    }
    if (char === '$') {
      const tag = /^(?:\$\$|\$[A-Za-z_][A-Za-z0-9_]*\$)/.exec(
        source.slice(position)
      )?.[0];
      if (tag) {
        hasContent = true;
        const end = source.indexOf(tag, position + tag.length);
        if (end < 0) invalid('Unclosed module migration function body');
        position = end + tag.length;
        continue;
      }
    }
    if (char === ';') {
      position++;
      append(position);
      continue;
    }
    if (!second && /[A-Za-z_]/.test(char ?? '')) {
      const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(source.slice(position))?.[0];
      if (!word) invalid('Invalid module migration command');
      hasContent = true;
      if (!first) first = word.toUpperCase();
      else if (!second) second = word.toUpperCase();
      position += word.length;
      continue;
    }
    if (char && !/\s/.test(char)) hasContent = true;
    position++;
  }
  append(source.length);
  if (!statements.length)
    invalid('Module migration SQL has no executable statements');
  return Object.freeze(statements);
}
