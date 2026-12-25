// @vitest-environment node
import {
  type InstalledDependencySelection,
  type InstalledDependencySnapshot,
  captureInstalledDependencySelection,
  captureInstalledDependencySnapshot,
  materializeInstalledDependencySelection,
  materializeInstalledDependencySnapshot,
  materializeInstalledDependencySnapshotAsync,
  verifyMaterializedDependencySelection,
  verifyMaterializedDependencySnapshot,
} from '../indigo/installed-dependency-snapshot';
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as filePromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { asMock } from '@/test-utils';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, copyFile: vi.fn(actual.copyFile) };
});

const parents: string[] = [],
  links: string[] = [];
function put(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}
function fixture(rootOptions: Record<string, unknown> = {}) {
  const parent = realpathSync(
    mkdtempSync(
      path.join(realpathSync(tmpdir()), 'indigo-dependency-snapshot-')
    )
  );
  parents.push(parent);
  const project = path.join(parent, 'project'),
    modules = path.join(project, 'node_modules'),
    isolated = path.join(parent, 'isolated'),
    destination = path.join(isolated, 'node_modules');
  mkdirSync(modules, { recursive: true });
  mkdirSync(isolated);
  put(
    path.join(project, 'package.json'),
    JSON.stringify({ dependencies: { alpha: '^1.0.0' }, ...rootOptions })
  );
  function pkg(
    name = 'alpha',
    version = '1.0.0',
    options: Record<string, unknown> = {},
    base = modules,
    body = 'module.exports=' + JSON.stringify(name + '@' + version)
  ) {
    const directory = path.join(base, ...name.split('/'));
    put(
      path.join(directory, 'package.json'),
      JSON.stringify({ name, version, main: 'index.cjs', ...options })
    );
    put(path.join(directory, 'index.cjs'), body);
    return directory;
  }
  const capture = (mode: 'runtime' | 'build' = 'runtime') =>
    captureInstalledDependencySnapshot({ projectRoot: project, mode });
  return { parent, project, modules, isolated, destination, pkg, capture };
}
afterEach(() => {
  for (const file of links.splice(0).reverse())
    if (existsSync(file) || lstatMaybe(file)) unlinkSync(file);
  for (const parent of parents.splice(0).reverse()) {
    if (!existsSync(parent)) continue;
    const actual = realpathSync(parent);
    if (
      actual !== parent ||
      lstatSync(parent).isSymbolicLink() ||
      path.dirname(actual) !== realpathSync(tmpdir()) ||
      !path.basename(actual).startsWith('indigo-dependency-snapshot-')
    )
      throw new Error('Unsafe dependency fixture cleanup');
    rmSync(actual, { recursive: true });
  }
});
function lstatMaybe(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

it('copies the complete async snapshot without executing package code and retains ordinary output verification', async () => {
  const f = fixture();
  f.pkg(
    'alpha',
    '1.0.0',
    { dependencies: { beta: '^1.0.0' } },
    f.modules,
    'throw Error("Do not execute")'
  );
  f.pkg('beta');
  const captured = f.capture();
  expect(
    await materializeInstalledDependencySnapshotAsync(
      captured.proof,
      f.destination
    )
  ).toEqual(captured.manifest);
  expect(
    verifyMaterializedDependencySnapshot(captured.proof, f.destination)
  ).toEqual(captured.manifest);
  put(path.join(f.destination, 'alpha/untracked.cjs'), 'extra');
  expect(() =>
    verifyMaterializedDependencySnapshot(captured.proof, f.destination)
  ).toThrow();
});
it.each(['bytes', 'metadata', 'extra file', 'lock'] as const)(
  'async materialization retains source preflight: %s',
  async (kind) => {
    const f = fixture(),
      alpha = f.pkg(),
      captured = f.capture();
    if (kind === 'bytes') put(path.join(alpha, 'index.cjs'), 'changed');
    if (kind === 'metadata') put(path.join(alpha, 'package.json'), '{}');
    if (kind === 'extra file') put(path.join(alpha, 'extra.cjs'), 'extra');
    if (kind === 'lock') put(path.join(f.project, 'bun.lock'), 'changed lock');
    await expect(
      materializeInstalledDependencySnapshotAsync(captured.proof, f.destination)
    ).rejects.toThrow();
    expect(existsSync(f.destination)).toBe(false);
  }
);
it('async materialization rejects forged and cloned proofs, overlapping output and redirected destination parents', async () => {
  const f = fixture();
  f.pkg();
  const captured = f.capture();
  for (const proof of [
    {} as InstalledDependencySnapshot,
    { ...captured.proof },
  ]) {
    await expect(
      materializeInstalledDependencySnapshotAsync(proof, f.destination)
    ).rejects.toThrow(/Unverified/);
    expect(existsSync(f.destination)).toBe(false);
  }
  await expect(
    materializeInstalledDependencySnapshotAsync(
      captured.proof,
      path.join(f.project, 'copy')
    )
  ).rejects.toThrow(/overlaps/);
  const alias = path.join(f.parent, 'alias');
  symlinkSync(f.isolated, alias, 'junction');
  links.push(alias);
  await expect(
    materializeInstalledDependencySnapshotAsync(
      captured.proof,
      path.join(alias, 'copy')
    )
  ).rejects.toThrow(/Redirected/);
});
it('refuses source changes after async copying starts and leaves incomplete output unqualified', async () => {
  const f = fixture(),
    alpha = f.pkg();
  for (let i = 0; i < 12; i++)
    put(path.join(alpha, 'payload-' + i + '.cjs'), 'original');
  const captured = f.capture(),
    copying = materializeInstalledDependencySnapshotAsync(
      captured.proof,
      f.destination
    );
  put(path.join(alpha, 'payload-9.cjs'), 'changed after preflight');
  await expect(copying).rejects.toThrow(/Copied dependency bytes changed/);
  expect(() =>
    verifyMaterializedDependencySnapshot(captured.proof, f.destination)
  ).toThrow();
});
it('settles all four active async copies before returning a failure and starts no further work', async () => {
  const f = fixture(),
    alpha = f.pkg();
  for (let i = 0; i < 12; i++)
    put(path.join(alpha, 'payload-' + i + '.cjs'), 'original');
  const captured = f.capture(),
    actualCopy = (
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises'
      )
    ).copyFile,
    gates: { release: () => void; fail: (e: Error) => void }[] = [],
    fault = Error('synthetic dependency copy failure');
  let startedResolve: () => void = () => {},
    completed = false;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const spy = asMock(filePromises.copyFile).mockImplementation(
    async (...args: Parameters<typeof filePromises.copyFile>) => {
      await new Promise<void>((release, fail) => {
        gates.push({ release, fail });
        if (gates.length === 4) startedResolve();
      });
      await actualCopy(...args);
    }
  );
  const outcome = materializeInstalledDependencySnapshotAsync(
    captured.proof,
    f.destination
  )
    .then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error })
    )
    .finally(() => {
      completed = true;
    });
  try {
    await Promise.race([
      started,
      outcome.then(() => {
        throw Error('Expected controlled active copies');
      }),
    ]);
    gates[0]?.fail(fault);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(completed).toBe(false);
  } finally {
    for (const gate of gates) gate.release();
    await outcome;
    spy.mockImplementation(actualCopy);
  }
  expect(gates).toHaveLength(4);
  expect(await outcome).toEqual({ ok: false, error: fault });
  expect(() =>
    verifyMaterializedDependencySnapshot(captured.proof, f.destination)
  ).toThrow();
});

it('captures exact bytes deterministically without importing packages or executing install scripts', () => {
  const f = fixture();
  f.pkg(
    'alpha',
    '1.0.0',
    { scripts: { install: 'create-an-unwanted-file' } },
    f.modules,
    'throw new Error("package import is forbidden during capture")'
  );
  const a = f.capture(),
    b = f.capture();
  expect(a.manifest).toEqual(b.manifest);
  expect(a.manifest.files).toHaveLength(2);
  expect(a.manifest.packages).toEqual([
    expect.objectContaining({ path: 'alpha', version: '1.0.0' }),
  ]);
  expect(Object.isFrozen(a.manifest)).toBe(true);
  expect(Object.isFrozen(a.manifest.files[0])).toBe(true);
  expect(
    materializeInstalledDependencySnapshot(a.proof, f.destination)
  ).toEqual(a.manifest);
  expect(
    readFileSync(path.join(f.destination, 'alpha/index.cjs'), 'utf8')
  ).toContain('package import is forbidden');
});

it('keeps runtime and build root selections separate', () => {
  const f = fixture({ devDependencies: { 'build-only': '^1.0.0' } });
  f.pkg();
  f.pkg('build-only');
  expect(f.capture().manifest.packages.map((row) => row.name)).toEqual([
    'alpha',
  ]);
  expect(f.capture('build').manifest.packages.map((row) => row.name)).toEqual([
    'alpha',
    'build-only',
  ]);
});

it('copies conflicting versions and resolves them independently after the original tree is hidden', () => {
  const f = fixture({ dependencies: { alpha: '^1.0.0', beta: '^2.0.0' } });
  const alpha = f.pkg(
    'alpha',
    '1.0.0',
    { dependencies: { beta: '^1.0.0' } },
    f.modules,
    'module.exports=require("beta")'
  );
  f.pkg('beta', '1.0.0', {}, path.join(alpha, 'node_modules'));
  f.pkg('beta', '2.0.0');
  const captured = f.capture();
  materializeInstalledDependencySnapshot(captured.proof, f.destination);
  expect(captured.manifest.packages.map((row) => row.path)).toEqual([
    'alpha',
    'alpha/node_modules/beta',
    'beta',
  ]);
  const held = f.project + '-held';
  expect(path.dirname(realpathSync(f.project))).toBe(f.parent);
  expect(path.dirname(held)).toBe(f.parent);
  renameSync(f.project, held);
  try {
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        'process.stdout.write(JSON.stringify([require("alpha"),require("beta")]))',
      ],
      {
        cwd: f.isolated,
        env: sourceVerificationEnvironment(process.env),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60_000,
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('["beta@1.0.0","beta@2.0.0"]');
    expect(
      verifyMaterializedDependencySnapshot(captured.proof, f.destination)
    ).toEqual(captured.manifest);
  } finally {
    renameSync(held, f.project);
  }
});

it('captures cycles without creating unbounded nested copies', () => {
  const f = fixture();
  f.pkg('alpha', '1.0.0', { dependencies: { beta: '^1' } });
  f.pkg('beta', '1.0.0', { dependencies: { alpha: '^1' } });
  const captured = f.capture();
  expect(captured.manifest.packages).toHaveLength(2);
  expect(captured.manifest.edges).toHaveLength(3);
  materializeInstalledDependencySnapshot(captured.proof, f.destination);
});

it('includes declared installed peers and records missing optional dependencies and peers', () => {
  const f = fixture();
  f.pkg('alpha', '1.0.0', {
    optionalDependencies: { absent: '^1' },
    peerDependencies: { peer: '^1', 'optional-peer': '^1' },
    peerDependenciesMeta: { 'optional-peer': { optional: true } },
  });
  f.pkg('peer');
  const captured = f.capture();
  expect(captured.manifest.packages.map((row) => row.name)).toEqual([
    'alpha',
    'peer',
  ]);
  expect(
    captured.manifest.edges
      .filter((row) => row.to === null)
      .map((row) => row.name)
  ).toEqual(['absent', 'optional-peer']);
});

it('materializes an explicit npm alias as a real package directory', () => {
  const f = fixture({ dependencies: { alias: 'npm:original@^1.0.0' } });
  f.pkg('alias', '1.0.0', { name: 'original' });
  const captured = f.capture();
  expect(captured.manifest.packages[0]).toMatchObject({
    path: 'alias',
    name: 'original',
  });
  materializeInstalledDependencySnapshot(captured.proof, f.destination);
  expect(lstatSync(path.join(f.destination, 'alias')).isSymbolicLink()).toBe(
    false
  );
});

it.each([
  ['missing required package', () => {}],
  [
    'wrong identity',
    (f: ReturnType<typeof fixture>) => {
      f.pkg('alpha', '1.0.0', { name: 'other' });
    },
  ],
  [
    'wrong version',
    (f: ReturnType<typeof fixture>) => {
      f.pkg('alpha', '2.0.0');
    },
  ],
  [
    'missing required peer',
    (f: ReturnType<typeof fixture>) => {
      f.pkg('alpha', '1.0.0', { peerDependencies: { absent: '^1' } });
    },
  ],
  [
    'local dependency declaration',
    (f: ReturnType<typeof fixture>) => {
      put(
        path.join(f.project, 'package.json'),
        JSON.stringify({ dependencies: { alpha: 'file:../external' } })
      );
      f.pkg();
    },
  ],
  [
    'unsupported override',
    (f: ReturnType<typeof fixture>) => {
      put(
        path.join(f.project, 'package.json'),
        JSON.stringify({
          dependencies: { alpha: '^1' },
          overrides: { alpha: '^2' },
        })
      );
      f.pkg();
    },
  ],
] as const)('refuses %s without creating output', (_name, prepare) => {
  const f = fixture();
  prepare(f);
  expect(() => f.capture()).toThrow();
  expect(existsSync(f.destination)).toBe(false);
});

it('refuses an undeclared bundled package rather than dropping its implementation', () => {
  const f = fixture();
  f.pkg('alpha', '1.0.0', { bundledDependencies: ['unknown'] });
  expect(() => f.capture()).toThrow(/Bundled dependency/);
});

it('accepts only package directory aliases that stay inside the explicit installed root', () => {
  const f = fixture();
  const actual = f.pkg('alpha', '1.0.0', {}, path.join(f.modules, '.store'));
  const alias = path.join(f.modules, 'alpha');
  symlinkSync(actual, alias, 'junction');
  links.push(alias);
  const captured = f.capture();
  materializeInstalledDependencySnapshot(captured.proof, f.destination);
  expect(lstatSync(path.join(f.destination, 'alpha')).isSymbolicLink()).toBe(
    false
  );
});

it('refuses package aliases outside the installed root and ordinary package-file redirects', () => {
  const f = fixture();
  const actual = f.pkg('alpha', '1.0.0', {}, path.join(f.parent, 'outside'));
  const alias = path.join(f.modules, 'alpha');
  symlinkSync(actual, alias, 'junction');
  links.push(alias);
  expect(() => f.capture()).toThrow(/escapes/);
  unlinkSync(alias);
  links.pop();
  const own = f.pkg();
  const redirected = path.join(own, 'redirect.cjs');
  symlinkSync(path.join(own, 'index.cjs'), redirected, 'file');
  links.push(redirected);
  expect(() => f.capture()).toThrow(/Redirected/);
});

it('refuses local/private files without including their content in a snapshot', () => {
  const f = fixture();
  const own = f.pkg();
  put(path.join(own, '.env'), 'SYNTHETIC_PRIVATE=value');
  expect(() => f.capture()).toThrow(/Local or private/);
});

it.each([
  'project',
  'lock bytes',
  'new lock',
  'metadata',
  'file bytes',
  'extra file',
  'missing file',
  'resolution',
  'new optional',
] as const)(
  'rejects installed %s drift before creating a destination',
  (kind) => {
    const f = fixture();
    const alpha = f.pkg('alpha', '1.0.0', {
      optionalDependencies: { absent: '^1' },
    });
    put(path.join(f.project, 'bun.lock'), 'synthetic lock');
    const captured = f.capture();
    if (kind === 'project')
      put(
        path.join(f.project, 'package.json'),
        JSON.stringify({ dependencies: { alpha: '^1.1' } })
      );
    if (kind === 'lock bytes') put(path.join(f.project, 'bun.lock'), 'changed');
    if (kind === 'new lock') put(path.join(f.project, 'yarn.lock'), 'added');
    if (kind === 'metadata')
      put(
        path.join(alpha, 'package.json'),
        JSON.stringify({ name: 'alpha', version: '1.0.1' })
      );
    if (kind === 'file bytes') put(path.join(alpha, 'index.cjs'), 'changed');
    if (kind === 'extra file') put(path.join(alpha, 'added.cjs'), 'changed');
    if (kind === 'missing file') unlinkSync(path.join(alpha, 'index.cjs'));
    if (kind === 'resolution') {
      renameSync(alpha, alpha + '-held');
      f.pkg('alpha', '1.1.0');
    }
    if (kind === 'new optional') f.pkg('absent');
    expect(() =>
      materializeInstalledDependencySnapshot(captured.proof, f.destination)
    ).toThrow();
    expect(existsSync(f.destination)).toBe(false);
  }
);

it('refuses forged proofs, existing outputs, source overlap and redirected parents', () => {
  const f = fixture();
  f.pkg();
  const captured = f.capture();
  expect(() =>
    materializeInstalledDependencySnapshot(
      {} as unknown as InstalledDependencySnapshot,
      f.destination
    )
  ).toThrow(/Unverified/);
  mkdirSync(f.destination);
  expect(() =>
    materializeInstalledDependencySnapshot(captured.proof, f.destination)
  ).toThrow(/absent/);
  expect(() =>
    materializeInstalledDependencySnapshot(
      captured.proof,
      path.join(f.project, 'copied')
    )
  ).toThrow(/overlaps/);
  const redirected = path.join(f.parent, 'redirected');
  symlinkSync(f.isolated, redirected, 'junction');
  links.push(redirected);
  expect(() =>
    materializeInstalledDependencySnapshot(
      captured.proof,
      path.join(redirected, 'more')
    )
  ).toThrow(/Redirected/);
});

it.each([
  'changed',
  'extra',
  'removed',
  'empty directory',
  'redirected',
] as const)('refuses %s copied evidence', (kind) => {
  const f = fixture();
  f.pkg();
  const captured = f.capture();
  materializeInstalledDependencySnapshot(captured.proof, f.destination);
  const file = path.join(f.destination, 'alpha/index.cjs');
  if (kind === 'changed') put(file, 'changed');
  if (kind === 'extra')
    put(path.join(f.destination, 'alpha/added.cjs'), 'added');
  if (kind === 'removed') unlinkSync(file);
  if (kind === 'empty directory')
    mkdirSync(path.join(f.destination, 'untracked'));
  if (kind === 'redirected') {
    unlinkSync(file);
    symlinkSync(path.join(f.modules, 'alpha/index.cjs'), file, 'file');
    links.push(file);
  }
  expect(() =>
    verifyMaterializedDependencySnapshot(captured.proof, f.destination)
  ).toThrow();
});

it('copies an explicitly declared npm package even when its bare name is also a runtime built-in', () => {
  const f = fixture({ dependencies: { buffer: '^1.0.0' } });
  f.pkg('buffer');
  const captured = f.capture();
  materializeInstalledDependencySnapshot(captured.proof, f.destination);
  const result = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(require("buffer/index.cjs"))'],
    {
      cwd: f.isolated,
      env: sourceVerificationEnvironment(process.env),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
    }
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('buffer@1.0.0');
  expect(captured.manifest.packages[0]).toMatchObject({
    name: 'buffer',
    version: '1.0.0',
  });
});

it('proves a complete semver alternative when a published peer declaration also names a distribution tag', () => {
  const f = fixture();
  f.pkg('alpha', '1.0.0', {
    peerDependencies: { beta: '>=1.0.0 || insiders || >=2.0.0-beta.1' },
  });
  f.pkg('beta', '1.1.0');
  expect(f.capture().manifest.packages.map((row) => row.name)).toEqual([
    'alpha',
    'beta',
  ]);
});
it('never assumes an unresolved distribution tag matches when no semver alternative proves the installed version', () => {
  const f = fixture();
  const alpha = f.pkg('alpha', '1.0.0', {
    peerDependencies: { beta: '>=2.0.0 || insiders' },
  });
  f.pkg('beta', '1.0.0');
  expect(() => f.capture()).toThrow(/Unsupported dependency range/);
  put(
    path.join(alpha, 'package.json'),
    JSON.stringify({
      name: 'alpha',
      version: '1.0.0',
      peerDependencies: { beta: 'insiders' },
    })
  );
  expect(() => f.capture()).toThrow(/Unsupported dependency range/);
});

it('honors the explicit installed dependency root instead of another project lookup path', () => {
  const f = fixture();
  const shared = path.join(f.parent, 'shared-packages');
  f.pkg('alpha', '1.0.0', {}, shared);
  const captured = captureInstalledDependencySnapshot({
    projectRoot: f.project,
    dependencyRoot: shared,
    mode: 'runtime',
  });
  materializeInstalledDependencySnapshot(captured.proof, f.destination);
  expect(captured.manifest.packages.map((row) => row.name)).toEqual(['alpha']);
  expect(
    readFileSync(path.join(f.destination, 'alpha/index.cjs'), 'utf8')
  ).toContain('alpha@1.0.0');
});

it('excludes an unrelated ancestor optional peer from the explicit installed root', () => {
  const f = fixture();
  f.pkg('alpha', '1.0.0', {
    peerDependencies: { beta: '^1.0.0' },
    peerDependenciesMeta: { beta: { optional: true } },
  });
  const outside = path.join(f.parent, 'node_modules');
  f.pkg('beta', '1.0.0', {}, outside);
  const captured = f.capture();
  expect(captured.manifest.packages.map((row) => row.name)).toEqual(['alpha']);
  expect(captured.manifest.edges).toContainEqual({
    from: 'alpha',
    name: 'beta',
    range: '^1.0.0',
    to: null,
    optional: true,
  });
  f.pkg('beta', '2.0.0', {}, outside);
  materializeInstalledDependencySnapshot(captured.proof, f.destination);
  expect(existsSync(path.join(f.destination, 'beta'))).toBe(false);
});

it('never satisfies a required dependency from an unrelated ancestor install', () => {
  const f = fixture();
  f.pkg('alpha', '1.0.0', { dependencies: { beta: '^1.0.0' } });
  f.pkg('beta', '1.0.0', {}, path.join(f.parent, 'node_modules'));
  expect(() => f.capture()).toThrow(
    'Required installed dependency missing: beta'
  );
  expect(existsSync(f.destination)).toBe(false);
});

it('materializes only selected runtime files and package metadata/licences without copying unused packages or developer files', () => {
  const f = fixture({ dependencies: { alpha: '^1.0.0', unused: '^1.0.0' } }),
    alpha = f.pkg();
  f.pkg('unused');
  put(path.join(alpha, 'unused-dev.cjs'), 'throw new Error("unused")');
  put(path.join(alpha, 'LICENSE-MIT'), 'Synthetic fixture licence');
  put(path.join(alpha, 'NOTICE.txt'), 'Synthetic notice');
  put(path.join(alpha, 'LICENSE-loader.js'), 'module.exports = true;');
  const captured = f.capture(),
    requested = ['alpha/index.cjs'];
  const selected = captureInstalledDependencySelection(
    captured.proof,
    requested
  );
  requested.push('unused/index.cjs');
  expect(selected.manifest.requestedPaths).toEqual(['alpha/index.cjs']);
  expect(selected.manifest.dependencyClosureVerified).toBe(false);
  expect(selected.manifest.snapshotDigest).toBe(captured.manifest.digest);
  expect(selected.manifest.files.map((f) => f.path)).toEqual([
    'alpha/LICENSE-MIT',
    'alpha/NOTICE.txt',
    'alpha/index.cjs',
    'alpha/package.json',
  ]);
  expect(Object.isFrozen(selected.manifest.files[0])).toBe(true);
  expect(
    materializeInstalledDependencySelection(selected.proof, f.destination)
  ).toEqual(selected.manifest);
  expect(existsSync(path.join(f.destination, 'unused'))).toBe(false);
  expect(existsSync(path.join(f.destination, 'alpha/unused-dev.cjs'))).toBe(
    false
  );
  renameSync(f.project, f.project + '-held');
  expect(
    verifyMaterializedDependencySelection(selected.proof, f.destination)
  ).toEqual(selected.manifest);
});
it('keeps nested dependency versions distinct and includes the nearest package metadata', () => {
  const f = fixture({ dependencies: { alpha: '^1.0.0', nested: '^2.0.0' } });
  f.pkg('alpha', '1.0.0', { dependencies: { nested: '^1.0.0' } });
  f.pkg('nested', '1.0.0', {}, path.join(f.modules, 'alpha/node_modules'));
  f.pkg('nested', '2.0.0');
  const selected = captureInstalledDependencySelection(f.capture().proof, [
    'alpha/node_modules/nested/index.cjs',
  ]);
  expect(selected.manifest.files.map((f) => f.path)).toEqual([
    'alpha/node_modules/nested/index.cjs',
    'alpha/node_modules/nested/package.json',
  ]);
  materializeInstalledDependencySelection(selected.proof, f.destination);
  expect(existsSync(path.join(f.destination, 'alpha/package.json'))).toBe(
    false
  );
});
it.each(
  [
    [],
    ['alpha/missing.cjs'],
    ['alpha/index.cjs', 'alpha/index.cjs'],
    ['alpha/index.cjs', 'alpha/INDEX.cjs'],
    ['alpha/../index.cjs'],
    ['/alpha/index.cjs'],
    ['alpha\\index.cjs'],
    ['alpha/%2e%2e/index.cjs'],
  ].map((paths) => [paths] as const)
)(
  'refuses invalid dependency selection before output creation: %j',
  (paths) => {
    const f = fixture();
    f.pkg();
    expect(() =>
      captureInstalledDependencySelection(f.capture().proof, paths)
    ).toThrow();
    expect(existsSync(f.destination)).toBe(false);
  }
);
it.each([
  'selected bytes',
  'unselected bytes',
  'metadata',
  'extra file',
  'resolution',
] as const)(
  'rechecks the original captured snapshot before copying selected files: %s',
  (kind) => {
    const f = fixture(),
      alpha = f.pkg();
    put(path.join(alpha, 'unselected.cjs'), 'original');
    const selected = captureInstalledDependencySelection(f.capture().proof, [
      'alpha/index.cjs',
    ]);
    if (kind === 'selected bytes')
      put(path.join(alpha, 'index.cjs'), 'changed');
    if (kind === 'unselected bytes')
      put(path.join(alpha, 'unselected.cjs'), 'changed');
    if (kind === 'metadata') put(path.join(alpha, 'package.json'), '{}');
    if (kind === 'extra file') put(path.join(alpha, 'extra.cjs'), 'extra');
    if (kind === 'resolution') {
      renameSync(alpha, alpha + '-held');
      f.pkg('alpha', '1.1.0');
    }
    expect(() =>
      materializeInstalledDependencySelection(selected.proof, f.destination)
    ).toThrow();
    expect(existsSync(f.destination)).toBe(false);
  }
);
it.each([
  'changed',
  'extra',
  'removed',
  'empty directory',
  'redirected',
] as const)('refuses tampered selected output: %s', (kind) => {
  const f = fixture();
  f.pkg();
  const selected = captureInstalledDependencySelection(f.capture().proof, [
    'alpha/index.cjs',
  ]);
  materializeInstalledDependencySelection(selected.proof, f.destination);
  const file = path.join(f.destination, 'alpha/index.cjs');
  if (kind === 'changed') put(file, 'changed');
  if (kind === 'extra')
    put(path.join(f.destination, 'alpha/extra.cjs'), 'extra');
  if (kind === 'removed') unlinkSync(file);
  if (kind === 'empty directory')
    mkdirSync(path.join(f.destination, 'untracked'));
  if (kind === 'redirected') {
    unlinkSync(file);
    symlinkSync(path.join(f.modules, 'alpha/index.cjs'), file, 'file');
    links.push(file);
  }
  expect(() =>
    verifyMaterializedDependencySelection(selected.proof, f.destination)
  ).toThrow();
});
it('refuses forged selection proofs and uses original destination/redirect/overlap guards', () => {
  const f = fixture();
  f.pkg();
  const selected = captureInstalledDependencySelection(f.capture().proof, [
    'alpha/index.cjs',
  ]);
  expect(() =>
    materializeInstalledDependencySelection(
      {} as unknown as InstalledDependencySelection,
      f.destination
    )
  ).toThrow(/Unverified/);
  expect(() =>
    verifyMaterializedDependencySelection(
      {} as unknown as InstalledDependencySelection,
      f.destination
    )
  ).toThrow(/Unverified/);
  expect(() =>
    materializeInstalledDependencySelection(
      selected.proof,
      path.join(f.project, 'copy')
    )
  ).toThrow(/overlaps/);
  mkdirSync(f.destination);
  expect(() =>
    materializeInstalledDependencySelection(selected.proof, f.destination)
  ).toThrow(/absent/);
  const alias = path.join(f.parent, 'alias');
  symlinkSync(f.isolated, alias, 'junction');
  links.push(alias);
  expect(() =>
    materializeInstalledDependencySelection(
      selected.proof,
      path.join(alias, 'copy')
    )
  ).toThrow(/Redirected/);
});

it.each([
  ['alpha', 'zulu'],
  ['zulu', 'alpha'],
])(
  'keeps the physical versions when %s resolves a private transitive dependency before or after %s',
  (privateName, sharedName) => {
    const f = fixture({ dependencies: { alpha: '^1', zulu: '^1' } });
    const parent = f.pkg(privateName, '1.0.0', {
      dependencies: { common: '^2' },
    });
    f.pkg(sharedName, '1.0.0', { dependencies: { common: '^1' } });
    f.pkg('common', '2.0.0', {}, path.join(parent, 'node_modules'));
    f.pkg('common', '1.0.0');
    const { proof, manifest } = f.capture('build');
    const nested = privateName + '/node_modules/common';
    expect(manifest.packages).toContainEqual(
      expect.objectContaining({ path: nested, version: '2.0.0' })
    );
    expect(manifest.packages).toContainEqual(
      expect.objectContaining({ path: 'common', version: '1.0.0' })
    );
    expect(manifest.edges).toContainEqual(
      expect.objectContaining({ from: privateName, to: nested })
    );
    expect(manifest.edges).toContainEqual(
      expect.objectContaining({ from: sharedName, to: 'common' })
    );
    const selected = captureInstalledDependencySelection(proof, [
      'common/index.cjs',
      nested + '/index.cjs',
    ]);
    materializeInstalledDependencySelection(selected.proof, f.destination);
    for (const p of ['common', nested])
      expect(readFileSync(path.join(f.destination, p, 'index.cjs'))).toEqual(
        readFileSync(path.join(f.modules, p, 'index.cjs'))
      );
  }
);
it('does not make a private package visible to an unrelated optional import', () => {
  const f = fixture({ dependencies: { alpha: '^1', zulu: '^1' } });
  const parent = f.pkg('alpha', '1.0.0', { dependencies: { common: '^2' } });
  f.pkg('common', '2.0.0', {}, path.join(parent, 'node_modules'));
  f.pkg('zulu', '1.0.0', { optionalDependencies: { common: '^2' } });
  const { manifest } = f.capture();
  expect(manifest.edges).toContainEqual(
    expect.objectContaining({ from: 'zulu', to: null, name: 'common' })
  );
  expect(manifest.packages.map((row) => row.path)).not.toContain('common');
});
