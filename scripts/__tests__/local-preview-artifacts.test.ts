// @vitest-environment node
import { localPreviewArtifacts } from '../indigo/local-preview-artifacts';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'indigo-artifact-directory-'));
  roots.push(root);
  execFileSync(
    'git',
    [
      '-c',
      'core.hideDotFiles=false',
      '-c',
      'init.templateDir=',
      'init',
      '--quiet',
      root,
    ],
    { windowsHide: true, stdio: 'ignore' }
  );
  writeFileSync(join(root, '.gitignore'), '.agent-tmp/\n');
  return root;
}
afterAll(() => {
  for (const root of roots) {
    if (
      dirname(root) !== resolve(tmpdir()) ||
      !basename(root).startsWith('indigo-artifact-directory-') ||
      realpathSync(root) !== root
    )
      throw new Error('Owned artifact fixture cleanup refused');
    rmSync(root, { recursive: true, force: false });
  }
});
it('creates an ignored nested directory, accepts an empty directory and refuses existing payload', () => {
  const root = fixture(),
    directory = join(root, '.agent-tmp', 'nested', 'artifacts');
  expect(localPreviewArtifacts(directory)).toBe(directory);
  expect(localPreviewArtifacts(directory)).toBe(directory);
  writeFileSync(join(directory, 'payload.json'), '{}');
  expect(() => localPreviewArtifacts(directory)).toThrow('fresh or empty');
});
it('refuses relative, nonscratch and unignored destinations before creating them', () => {
  const root = fixture();
  for (const directory of ['relative', join(root, 'not-scratch')])
    expect(() => localPreviewArtifacts(directory)).toThrow();
  writeFileSync(join(root, '.gitignore'), '');
  const missing = join(root, '.agent-tmp', 'unignored');
  expect(() => localPreviewArtifacts(missing)).toThrow();
  expect(existsSync(missing)).toBe(false);
});
it('respects Git ignore exceptions instead of trusting a directory name', () => {
  const root = fixture(),
    directory = join(root, '.agent-tmp', 'excepted');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(root, '.gitignore'),
    '.agent-tmp/*\n!.agent-tmp/excepted/\n'
  );
  expect(() => localPreviewArtifacts(directory)).toThrow();
});
it('refuses a redirected ancestor without writing to its target', () => {
  const root = fixture(),
    target = fixture(),
    link = join(root, '.agent-tmp');
  symlinkSync(target, link, 'junction');
  const missing = join(link, 'payload');
  expect(() => localPreviewArtifacts(missing)).toThrow('redirected');
  expect(existsSync(join(target, 'payload'))).toBe(false);
});
