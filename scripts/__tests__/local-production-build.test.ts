// @vitest-environment node
import { readLocalProductionBuild } from '../indigo/local-application-preview';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const paths = [
  '.next/BUILD_ID',
  '.next/build-manifest.json',
  '.next/routes-manifest.json',
  '.next/required-server-files.json',
  '.next/server/app-paths-manifest.json',
];
const fixtures: string[] = [];
function fixture() {
  const parent = realpathSync(tmpdir());
  const root = realpathSync(
    mkdtempSync(join(parent, 'indigo-production-manifest-'))
  );
  fixtures.push(root);
  for (const path of paths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      path.endsWith('BUILD_ID') ? 'synthetic-build_123' : '{}'
    );
  }
  return root;
}
afterEach(() => {
  for (const root of fixtures.splice(0)) {
    if (
      dirname(root) !== realpathSync(tmpdir()) ||
      !basename(root).startsWith('indigo-production-manifest-')
    )
      throw new Error('Unexpected owned manifest-fixture cleanup path');
    const next = join(root, '.next');
    if (lstatSync(next).isSymbolicLink()) unlinkSync(next);
    rmSync(root, { recursive: true });
  }
});
it('records immutable exact hashes for every required native production build manifest', () => {
  const root = fixture(),
    result = readLocalProductionBuild(root);
  expect(result.buildId).toBe('synthetic-build_123');
  expect(result.manifests.map((item) => item.path)).toEqual(paths);
  expect(result.manifests[1]?.sha256).toBe(
    createHash('sha256').update('{}').digest('hex')
  );
  expect(result.manifests[1]?.bytes).toBe(2);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.manifests)).toBe(true);
  expect(Object.isFrozen(result.manifests[0])).toBe(true);
  expect(readLocalProductionBuild(root)).toEqual(result);
});
it('detects a changed manifest rather than reusing an earlier build receipt', () => {
  const root = fixture(),
    before = readLocalProductionBuild(root);
  writeFileSync(join(root, '.next/routes-manifest.json'), '{"changed":true}');
  expect(readLocalProductionBuild(root)).not.toEqual(before);
});
it('refuses a missing required manifest', () => {
  const root = fixture();
  unlinkSync(join(root, '.next/server/app-paths-manifest.json'));
  expect(() => readLocalProductionBuild(root)).toThrow();
});
it.each(['empty', 'oversized'] as const)(
  'refuses an %s manifest before treating it as a build',
  (kind) => {
    const root = fixture();
    truncateSync(
      join(root, '.next/build-manifest.json'),
      kind === 'empty' ? 0 : 32 * 1024 * 1024 + 1
    );
    expect(() => readLocalProductionBuild(root)).toThrow(
      'Invalid local production build manifest'
    );
  }
);
it.each(['../outside', '', 'a'.repeat(129), 'with space'])(
  'refuses invalid build identity %j',
  (id) => {
    const root = fixture();
    writeFileSync(join(root, '.next/BUILD_ID'), id + '\n');
    expect(() => readLocalProductionBuild(root)).toThrow(
      'Invalid local production build ID'
    );
  }
);
it('refuses a redirected build directory even when its leaf files look valid', () => {
  const root = fixture(),
    target = fixture();
  rmSync(join(root, '.next'), { recursive: true });
  symlinkSync(
    join(target, '.next'),
    join(root, '.next'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  expect(() => readLocalProductionBuild(root)).toThrow(
    'Invalid local production build manifest'
  );
});
