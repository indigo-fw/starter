import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

export function localPreviewArtifacts(input: string): string {
  if (!isAbsolute(input) || !resolve(input).split(sep).includes('.agent-tmp'))
    throw new Error('Preview artifacts require an absolute .agent-tmp path');
  const result = resolve(input);
  let cursor = result;
  while (!existsSync(cursor)) cursor = dirname(cursor);
  for (;;) {
    if (lstatSync(cursor).isSymbolicLink() || realpathSync(cursor) !== cursor)
      throw new Error('Preview artifacts refuse redirected paths');
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  // Git decides ignore semantics, including exceptions; a folder name alone is not evidence.
  execFileSync(
    'git',
    ['check-ignore', '--quiet', '--', join(result, 'preview-ignore-probe')],
    {
      cwd: existingParent(result),
      windowsHide: true,
    }
  );
  if (existsSync(result) && readdirSync(result).length)
    throw new Error('Preview artifacts directory must be fresh or empty');
  mkdirSync(result, { recursive: true });
  return result;
}

function existingParent(path: string): string {
  let cursor = path;
  while (!existsSync(cursor)) cursor = dirname(cursor);
  return cursor;
}
