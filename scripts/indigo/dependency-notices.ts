import { posix } from 'node:path';

/** Only inert, package-root notice names qualify for supplemental files outside dependency traces. */
export function isDependencyNoticeFilename(name: string): boolean {
  if (
    name.length > 255 ||
    !/^(?:licen[sc]e|copying|notice)(?:[._-][a-z0-9][a-z0-9._-]*)?$/i.test(name)
  )
    return false;
  return !new Set([
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.node',
    '.wasm',
    '.dll',
    '.exe',
    '.com',
    '.bat',
    '.cmd',
    '.ps1',
    '.sh',
    '.py',
    '.so',
    '.dylib',
  ]).has(posix.extname(name).toLowerCase());
}
