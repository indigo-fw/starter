import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import ts from 'typescript';

const CODE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const ENDINGS = [
  '',
  '.ts',
  '.tsx',
  '.d.ts',
  '.mts',
  '.js',
  '.mjs',
  '.jsx',
  '.json',
  '/index.ts',
  '/index.tsx',
  '/index.js',
];

/** Written by the build or by sync-modules, so a fresh checkout does not hold them. */
const GENERATED = /^(?:\.next|src\/generated)(?:\/|$)/;

/** Files of `folders` below `root`, relative, with forward slashes. */
export function sourceFiles(
  root: string,
  folders: readonly string[]
): string[] {
  const found: string[] = [];
  function walk(folder: string) {
    for (const entry of readdirSync(resolve(root, folder), {
      withFileTypes: true,
    })) {
      const path = folder + '/' + entry.name;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(path);
      } else if (entry.isFile() && CODE.test(entry.name)) found.push(path);
    }
  }
  for (const folder of folders)
    if (existsSync(resolve(root, folder))) walk(folder);
  return found;
}

/**
 * Project imports (relative and @/) of `paths` that lead to no file below `root`.
 * Reads the names with exact case, because the servers have a case sensitive disk.
 * Only literal names are checked, package names are not.
 */
export function unresolvedImports(
  root: string,
  paths: readonly string[]
): string[] {
  const folders = new Map<string, Set<string>>();
  function isFile(path: string) {
    const folder = posix.dirname(path);
    let names = folders.get(folder);
    if (!names) {
      try {
        names = new Set(
          readdirSync(resolve(root, folder), { withFileTypes: true })
            .filter((entry) => !entry.isDirectory())
            .map((entry) => entry.name)
        );
      } catch {
        names = new Set();
      }
      folders.set(folder, names);
    }
    // A wrong case in a folder name would still open on Windows, so check each part.
    return names.has(posix.basename(path)) && isFolder(folder);
  }
  const known = new Map<string, boolean>([['.', true]]);
  function isFolder(path: string): boolean {
    let found = known.get(path);
    if (found === undefined) {
      const parent = posix.dirname(path);
      found =
        path.startsWith('..') ||
        (isFolder(parent) &&
          readdirSync(resolve(root, parent)).includes(posix.basename(path)));
      known.set(path, found);
    }
    return found;
  }
  function resolves(target: string) {
    const base = target.replace(/\/$/, '');
    return (
      GENERATED.test(target) ||
      ENDINGS.some((ending) => isFile(base + ending)) ||
      (base.endsWith('.js') && isFile(base.replace(/\.js$/, '.ts')))
    );
  }
  const missing: string[] = [];
  for (const path of paths) {
    if (!CODE.test(path)) continue;
    // A template is installed below src, next to files the project already has.
    const homes = new Set([
      path,
      path.replace(/^src\/core-[a-z0-9-]+\/_templates\//, 'src/'),
    ]);
    const text = readFileSync(resolve(root, path), 'utf8');
    for (const { fileName } of ts.preProcessFile(text, true, true)
      .importedFiles) {
      const name = fileName.split('?')[0];
      const targets = name.startsWith('@/')
        ? ['src/' + name.slice(2)]
        : /^\.\.?(?:\/|$)/.test(name)
          ? [...homes].map((home) => posix.join(posix.dirname(home), name))
          : [];
      if (targets.length && !targets.some(resolves))
        missing.push(path + ' -> ' + fileName);
    }
  }
  return missing;
}
