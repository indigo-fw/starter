// @vitest-environment node
import {
  assertPreviewDependencySource,
  captureLocalPreviewDependencies,
} from '../indigo/local-preview-dependencies';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const parents: string[] = [],
  links: string[] = [];
function put(file: string, bytes: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}
function fixture() {
  const parent = realpathSync(
    mkdtempSync(path.join(realpathSync(tmpdir()), 'indigo-preview-deps-'))
  );
  parents.push(parent);
  const project = path.join(parent, 'project'),
    installed = path.join(parent, 'installed'),
    modules = path.join(installed, 'node_modules');
  mkdirSync(modules, { recursive: true });
  const json = JSON.stringify({
    dependencies: { alpha: '^1.0.0' },
    devDependencies: { builder: '^2.0.0' },
  });
  for (const dir of [project, installed]) {
    put(path.join(dir, 'package.json'), json);
    put(path.join(dir, 'bun.lock'), 'synthetic frozen lock\n');
  }
  for (const [name, version] of [
    ['alpha', '1.0.0'],
    ['builder', '2.0.0'],
  ]) {
    put(
      path.join(modules, name, 'package.json'),
      JSON.stringify({
        name,
        version,
        main: 'index.cjs',
        scripts: { install: 'never-run' },
      })
    );
    put(
      path.join(modules, name, 'index.cjs'),
      'throw new Error("Capture must not execute packages");'
    );
  }
  const capture = () => captureLocalPreviewDependencies(project, modules);
  return { parent, project, installed, modules, capture };
}
afterEach(() => {
  for (const link of links.splice(0)) unlinkSync(link);
  for (const parent of parents.splice(0)) {
    expect(realpathSync(parent)).toBe(parent);
    expect(lstatSync(parent).isSymbolicLink()).toBe(false);
    expect(path.dirname(parent)).toBe(realpathSync(tmpdir()));
    expect(path.basename(parent)).toMatch(/^indigo-preview-deps-/);
    rmSync(parent, { recursive: true });
  }
});
it('selects the exact external build graph without loading packages or changing the owner install', () => {
  const f = fixture();
  put(
    path.join(f.project, 'node_modules/alpha/package.json'),
    JSON.stringify({ name: 'alpha', version: '9.0.0' })
  );
  const result = f.capture();
  expect(result.root).toBe(f.modules);
  expect(result.manifest.mode).toBe('build');
  expect(result.manifest.packages.map((p) => p.name)).toEqual([
    'alpha',
    'builder',
  ]);
  expect(
    JSON.parse(
      readFileSync(
        path.join(f.project, 'node_modules/alpha/package.json'),
        'utf8'
      )
    ).version
  ).toBe('9.0.0');
  expect(existsSync(path.join(f.installed, 'unwanted-file'))).toBe(false);
});
it('requires installed dev dependencies, not only runtime packages', () => {
  const f = fixture();
  unlinkSync(path.join(f.modules, 'builder/package.json'));
  expect(f.capture).toThrow();
});
it('refuses an installed incompatible optional peer', () => {
  const f = fixture();
  put(
    path.join(f.modules, 'alpha/package.json'),
    JSON.stringify({
      name: 'alpha',
      version: '1.0.0',
      peerDependencies: { builder: '^3.0.0' },
      peerDependenciesMeta: { builder: { optional: true } },
    })
  );
  expect(f.capture).toThrow('version mismatch');
});
it.each(['package.json', 'bun.lock'])(
  'refuses different %s before selecting dependencies',
  (file) => {
    const f = fixture();
    put(path.join(f.installed, file), 'different');
    expect(f.capture).toThrow('inputs must match');
  }
);
it('refuses a missing or extra lockfile, including matching manifests', () => {
  const f = fixture();
  unlinkSync(path.join(f.installed, 'bun.lock'));
  expect(f.capture).toThrow('inputs must match');
  put(path.join(f.installed, 'bun.lock'), 'synthetic frozen lock\n');
  put(path.join(f.installed, 'yarn.lock'), 'extra');
  expect(f.capture).toThrow('inputs must match');
});
it('requires at least one matching lockfile', () => {
  const f = fixture();
  for (const dir of [f.project, f.installed])
    unlinkSync(path.join(dir, 'bun.lock'));
  expect(f.capture).toThrow('inputs must match');
});
it('rejects relative, oversized and wrongly named roots', () => {
  const f = fixture();
  for (const root of ['node_modules', 'x'.repeat(4097), f.installed])
    expect(() => captureLocalPreviewDependencies(f.project, root)).toThrow();
});
it('refuses a redirected installed directory', () => {
  const f = fixture(),
    alias = path.join(f.parent, 'alias');
  symlinkSync(
    f.installed,
    alias,
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  links.push(alias);
  expect(() =>
    captureLocalPreviewDependencies(f.project, path.join(alias, 'node_modules'))
  ).toThrow('canonical absolute');
});
it('refuses redirected matching metadata', () => {
  const f = fixture();
  const file = path.join(f.installed, 'bun.lock');
  unlinkSync(file);
  symlinkSync(path.join(f.project, 'bun.lock'), file, 'file');
  links.push(file);
  expect(f.capture).toThrow('metadata');
});
it('binds source package and lock bytes to the captured set', () => {
  const f = fixture(),
    { manifest } = f.capture();
  const files = ['package.json', 'bun.lock'].map((p) => ({
    path: p,
    content: readFileSync(path.join(f.project, p)),
  }));
  expect(() => assertPreviewDependencySource(files, manifest)).not.toThrow();
  expect(() =>
    assertPreviewDependencySource(
      files.filter((p) => p.path !== 'bun.lock'),
      manifest
    )
  ).toThrow('source does not match');
  expect(() =>
    assertPreviewDependencySource(
      files.map((p) =>
        p.path === 'package.json'
          ? { ...p, content: Buffer.from('changed') }
          : p
      ),
      manifest
    )
  ).toThrow('source does not match');
});

it('refuses oversized metadata before reading its payload', () => {
  const f = fixture();
  truncateSync(path.join(f.installed, 'bun.lock'), 32 * 1024 * 1024 + 1);
  expect(f.capture).toThrow('metadata');
});
