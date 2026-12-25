// @vitest-environment node
import {
  requireIgnoredOperatorPath,
  requireIgnoredOperatorPaths,
} from '../operator-files';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';

const roots: string[] = [];
function fixture(repository = true) {
  const root = mkdtempSync(join(tmpdir(), 'indigo-operator-files-'));
  roots.push(root);
  if (repository)
    execFileSync('git', ['-c', 'init.templateDir=', 'init', '--quiet', root], {
      windowsHide: true,
      stdio: 'ignore',
    });
  writeFileSync(join(root, '.gitignore'), '.agent-tmp/\n');
  mkdirSync(join(root, '.agent-tmp'));
  return root;
}
afterAll(() => {
  for (const root of roots) {
    if (
      dirname(root) !== resolve(tmpdir()) ||
      !root.includes('indigo-operator-files-')
    )
      throw new Error('Owned operator fixture cleanup refused');
    rmSync(root, { recursive: true, force: false });
  }
});
it('accepts existing and absent ignored paths without reading or writing evidence', () => {
  const root = fixture(),
    file = join(root, '.agent-tmp', 'evidence.json'),
    absent = join(root, '.agent-tmp', 'new.json');
  writeFileSync(file, 'private synthetic bytes');
  expect(requireIgnoredOperatorPath(file, 'existing')).toBe(file);
  expect(readFileSync(file, 'utf8')).toBe('private synthetic bytes');
  expect(requireIgnoredOperatorPath(absent, 'absent')).toBe(absent);
  expect(existsSync(absent)).toBe(false);
});
it('checks Git from the nearest repository even when the evidence folder exceeds Windows MAX_PATH', () => {
  const root = fixture();
  let directory = join(root, '.agent-tmp');
  while (directory.length < 285)
    directory = join(directory, 'bounded-backup-folder');
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'manifest.json');
  writeFileSync(file, '{}');
  expect(requireIgnoredOperatorPath(file, 'existing')).toBe(file);
  expect(
    requireIgnoredOperatorPath(join(directory, 'new.json'), 'absent')
  ).toBe(join(directory, 'new.json'));
});
it('requires an ignore result for every path in a mixed batch', () => {
  const root = fixture(),
    ignored = join(root, '.agent-tmp', 'private file.json'),
    tracked = join(root, '.agent-tmp', 'tracked.json'),
    second = join(fixture(), '.agent-tmp', 'independent.json');
  for (const file of [ignored, tracked, second]) writeFileSync(file, '{}');
  execFileSync('git', ['add', '--force', '--', tracked], {
    cwd: root,
    windowsHide: true,
    stdio: 'ignore',
  });
  expect(requireIgnoredOperatorPaths([ignored, second], 'existing')).toEqual([
    ignored,
    second,
  ]);
  expect(() =>
    requireIgnoredOperatorPaths([ignored, tracked, second], 'existing')
  ).toThrow('canonical Git-ignored workspace');
});
it('can require the root private workspace rather than an ignored folder beneath public assets', () => {
  const root = fixture(),
    privateFile = join(root, '.agent-tmp', 'private.json'),
    publicFolder = join(root, 'public', '.agent-tmp');
  mkdirSync(publicFolder, { recursive: true });
  const publicFile = join(publicFolder, 'public.json');
  writeFileSync(privateFile, '{}');
  writeFileSync(publicFile, '{}');
  expect(
    requireIgnoredOperatorPath(privateFile, 'existing', {
      rootWorkspaceOnly: true,
    })
  ).toBe(privateFile);
  expect(requireIgnoredOperatorPath(publicFile, 'existing')).toBe(publicFile);
  expect(() =>
    requireIgnoredOperatorPath(publicFile, 'existing', {
      rootWorkspaceOnly: true,
    })
  ).toThrow();
});
it.each([
  'not-ignored',
  'missing',
  'existing-output',
  'relative',
  'not-scratch',
  'no-repository',
])('refuses invalid %s evidence', (kind) => {
  const root = fixture(kind !== 'no-repository'),
    file = join(root, '.agent-tmp', 'evidence.json');
  writeFileSync(file, '{}');
  if (kind === 'not-ignored') writeFileSync(join(root, '.gitignore'), '');
  const path =
    kind === 'missing'
      ? join(root, '.agent-tmp', 'missing.json')
      : kind === 'relative'
        ? '.agent-tmp/evidence.json'
        : kind === 'not-scratch'
          ? join(root, 'evidence.json')
          : file;
  if (kind === 'not-scratch') writeFileSync(path, '{}');
  expect(() =>
    requireIgnoredOperatorPath(
      path,
      kind === 'existing-output' ? 'absent' : 'existing'
    )
  ).toThrow('canonical Git-ignored workspace');
});
it('does not use an outer ignored repository to bypass an inner repository decision', () => {
  const root = fixture(),
    inner = join(root, '.agent-tmp', 'inner');
  mkdirSync(inner);
  execFileSync('git', ['-c', 'init.templateDir=', 'init', '--quiet', inner], {
    windowsHide: true,
    stdio: 'ignore',
  });
  const file = join(inner, 'evidence.json');
  writeFileSync(file, '{}');
  expect(() => requireIgnoredOperatorPath(file, 'existing')).toThrow();
});
it('refuses redirected ancestry and redirected Git markers', () => {
  const root = fixture(),
    target = join(root, 'target');
  mkdirSync(target);
  writeFileSync(join(target, 'evidence.json'), '{}');
  symlinkSync(target, join(root, '.agent-tmp', 'redirect'), 'junction');
  expect(() =>
    requireIgnoredOperatorPath(
      join(root, '.agent-tmp', 'redirect', 'evidence.json'),
      'existing'
    )
  ).toThrow();
  const nested = join(root, '.agent-tmp', 'nested');
  mkdirSync(nested);
  symlinkSync(join(root, '.git'), join(nested, '.git'), 'junction');
  writeFileSync(join(nested, 'evidence.json'), '{}');
  expect(() =>
    requireIgnoredOperatorPath(join(nested, 'evidence.json'), 'existing')
  ).toThrow();
});
