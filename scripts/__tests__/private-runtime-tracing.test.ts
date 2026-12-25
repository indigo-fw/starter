import {
  type VerifiedNativeTraceDependencies,
  captureNativeTraceDependencies,
} from '../indigo/native-trace-dependencies';
// @vitest-environment node
import {
  assertNoRuntimeStorageTraces,
  withPrivateRuntimeTracing,
} from '../indigo/private-runtime-tracing';
import type { NextConfig } from 'next';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const owned: string[] = [],
  links: string[] = [];
function fixture(name = 'app') {
  const parent = realpathSync(
    mkdtempSync(path.join(realpathSync(tmpdir()), 'indigo-private-tracing-'))
  );
  owned.push(parent);
  const root = path.join(parent, name);
  mkdirSync(root);
  return { parent, root };
}
function put(root: string, name: string, body: string) {
  const target = path.join(root, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
  return target;
}
function trace(root: string, references: string[]) {
  return put(
    root,
    '.next/server/app/route.js.nft.json',
    JSON.stringify({
      version: 1,
      files: references.map((file) =>
        path.relative(path.join(root, '.next/server/app'), file)
      ),
    })
  );
}
function callable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === 'function';
}
const nativeMatcher: unknown = createRequire(import.meta.url)(
  'next/dist/compiled/picomatch'
);
function matches(patterns: readonly string[], value: string) {
  if (!callable(nativeMatcher))
    throw new Error('Installed compiler matcher missing');
  const matcher = nativeMatcher(
    patterns.map((pattern) => pattern.split(path.sep).join('/')),
    { dot: true, contains: true }
  );
  if (!callable(matcher)) throw new Error('Invalid native matcher');
  return matcher(value.split(path.sep).join('/')) === true;
}
afterEach(() => {
  for (const link of links.splice(0)) unlinkSync(link);
  for (const root of owned.splice(0)) {
    if (
      path.dirname(root) !== realpathSync(tmpdir()) ||
      !path.basename(root).startsWith('indigo-private-tracing-') ||
      lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unexpected owned tracing-fixture cleanup target');
    rmSync(root, { recursive: true });
  }
});
it('preserves model includes, route rules and frozen caller configuration without broad source exclusion', () => {
  const f = fixture(),
    input: NextConfig = {
      images: { unoptimized: true },
      outputFileTracingIncludes: { '/*': ['src/config/models/**/*'] },
      outputFileTracingExcludes: {
        '/api/other': ['old-cache/**/*'],
        '/*': ['old-global/**/*'],
      },
    };
  Object.freeze(input);
  const before = JSON.stringify(input),
    value = withPrivateRuntimeTracing(input, { projectRoot: f.root });
  expect(JSON.stringify(input)).toBe(before);
  expect(value.outputFileTracingIncludes).toBe(input.outputFileTracingIncludes);
  expect(value.images).toBe(input.images);
  expect(value.outputFileTracingExcludes?.['/api/other']).toEqual([
    'old-cache/**/*',
  ]);
  expect(value.outputFileTracingExcludes?.['/*']).toContain('old-global/**/*');
  const patterns = (value.outputFileTracingExcludes?.['/*'] ?? []).map(
    (pattern) => path.join(f.root, pattern)
  );
  for (const name of [
    '.private-storage/secret',
    '.private-storage/.volume.json',
    '.agent-tmp/import-all/run/source.env',
    'uploads/original',
    'public/uploads/customer',
  ])
    expect(matches(patterns, path.join(f.root, name))).toBe(true);
  for (const name of [
    'src/config/models/detector.onnx',
    'public/brand/logo.svg',
    'server.ts',
    'src/core/index.ts',
  ])
    expect(matches(patterns, './' + name)).toBe(false);
});
it('does not create an absent default or configured volume while preparing build rules', () => {
  const f = fixture();
  withPrivateRuntimeTracing(
    {},
    { projectRoot: f.root, privateStorageDirectory: 'runtime/deep/private' }
  );
  expect(existsSync(path.join(f.root, '.private-storage'))).toBe(false);
  expect(existsSync(path.join(f.root, 'runtime'))).toBe(false);
});
it('excludes exact volume roots as well as their contents from route and process bootstrap traces', () => {
  const f = fixture();
  const value = withPrivateRuntimeTracing(
    { outputFileTracingRoot: f.parent },
    { projectRoot: f.root, privateStorageDirectory: 'runtime/private' }
  );
  const routes = (value.outputFileTracingExcludes?.['/*'] ?? []).map(
    (pattern) => path.join(f.root, pattern)
  );
  const bootstrap = value.outputFileTracingExcludes?.['next-server'] ?? [];
  for (const directory of [
    '.private-storage',
    '.agent-tmp',
    'uploads',
    'public/uploads',
    'runtime/private',
  ]) {
    for (const patterns of [routes, bootstrap]) {
      expect(matches(patterns, path.join(f.root, directory))).toBe(true);
      expect(
        matches(patterns, path.join(f.root, directory, 'private-object'))
      ).toBe(true);
      expect(
        matches(
          patterns,
          path.join(f.root, directory + '-source', 'safe-code.js')
        )
      ).toBe(false);
    }
  }
});
it.each(['.', '..'])(
  'refuses a runtime volume overlapping source: %s',
  (privateStorageDirectory) => {
    const f = fixture();
    expect(() =>
      withPrivateRuntimeTracing(
        {},
        { projectRoot: f.root, privateStorageDirectory }
      )
    ).toThrow('overlap');
  }
);
it.each(['', '  '])(
  'refuses an empty configured volume: %j',
  (privateStorageDirectory) => {
    const f = fixture();
    expect(() =>
      withPrivateRuntimeTracing(
        {},
        { projectRoot: f.root, privateStorageDirectory }
      )
    ).toThrow('valid runtime storage');
  }
);
it('refuses a relative project root', () =>
  expect(() =>
    withPrivateRuntimeTracing({}, { projectRoot: 'relative' })
  ).toThrow('absolute application root'));
it('keeps literal glob characters in a private path narrow using the actual compiler matcher', () => {
  const f = fixture('app [literal]'),
    directory = 'storage [private] (v1)';
  const value = withPrivateRuntimeTracing(
    { turbopack: { root: f.parent } },
    { projectRoot: f.root, privateStorageDirectory: directory }
  );
  const routes = (value.outputFileTracingExcludes?.['/*'] ?? []).map(
    (pattern) => path.join(f.root, pattern)
  );
  expect(matches(routes, path.join(f.root, directory, 'secret'))).toBe(true);
  expect(matches(routes, path.join(f.root, 'storage p v1', 'secret'))).toBe(
    false
  );
  expect(
    matches(
      value.outputFileTracingExcludes?.['next-server'] ?? [],
      path.join(f.root, directory, 'secret')
    )
  ).toBe(true);
});
it('protects a custom outside-project volume without dropping neighboring source', () => {
  const f = fixture(),
    external = path.join(f.parent, 'separate-volume');
  mkdirSync(external);
  const value = withPrivateRuntimeTracing(
    { turbopack: { root: f.parent } },
    { projectRoot: f.root, privateStorageDirectory: external }
  );
  expect(
    matches(
      (value.outputFileTracingExcludes?.['/*'] ?? []).map((pattern) =>
        path.join(f.root, pattern)
      ),
      path.join(external, 'secret')
    )
  ).toBe(true);
  expect(
    matches(
      value.outputFileTracingExcludes?.['next-server'] ?? [],
      path.join(f.parent, 'other', 'code.ts')
    )
  ).toBe(false);
});
it('protects both a custom volume alias and its real target', () => {
  const f = fixture(),
    external = path.join(f.parent, 'separate-volume'),
    link = path.join(f.root, 'alias');
  mkdirSync(external);
  symlinkSync(external, link, 'junction');
  links.push(link);
  const value = withPrivateRuntimeTracing(
    { turbopack: { root: f.parent } },
    { projectRoot: f.root, privateStorageDirectory: 'alias' }
  );
  const patterns = (value.outputFileTracingExcludes?.['/*'] ?? []).map(
    (pattern) => path.join(f.root, pattern)
  );
  expect(matches(patterns, path.join(link, 'secret'))).toBe(true);
  expect(
    matches(
      value.outputFileTracingExcludes?.['next-server'] ?? [],
      path.join(external, 'secret')
    )
  ).toBe(true);
});
it('refuses an alias whose resolved volume would hide the source tree', () => {
  const f = fixture(),
    link = path.join(f.root, 'alias');
  symlinkSync(f.root, link, 'junction');
  links.push(link);
  expect(() =>
    withPrivateRuntimeTracing(
      {},
      { projectRoot: f.root, privateStorageDirectory: 'alias' }
    )
  ).toThrow('overlap');
});
it('accepts ordinary dependency/model trace metadata and exposes only bounded counts', () => {
  const f = fixture();
  trace(f.root, [
    put(f.root, 'src/config/models/model.onnx', 'synthetic'),
    path.join(f.parent, 'node_modules/pkg/index.js'),
  ]);
  expect(assertNoRuntimeStorageTraces({ projectRoot: f.root })).toEqual({
    traceFiles: 1,
    privateInputReferences: 0,
    verifiedDependencyLinks: [],
  });
});
it.each([
  '.private-storage/secret',
  '.agent-tmp/import-all/run/source.env',
  'uploads/customer',
  'public/uploads/customer',
])('rejects runtime file input in native trace: %s', (name) => {
  const f = fixture();
  trace(f.root, [put(f.root, name, 'synthetic')]);
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: f.root })).toThrow(
    'Runtime storage file appears'
  );
});
it('rejects a default private trace reference even after its file disappears', () => {
  const f = fixture();
  trace(f.root, [path.join(f.root, '.private-storage/missing')]);
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: f.root })).toThrow(
    'Runtime storage file appears'
  );
});
it('rejects a custom outside-volume trace reference', () => {
  const f = fixture(),
    volume = path.join(f.parent, 'outside');
  mkdirSync(volume);
  trace(f.root, [put(volume, 'secret', 'synthetic')]);
  expect(() =>
    assertNoRuntimeStorageTraces({
      projectRoot: f.root,
      privateStorageDirectory: volume,
    })
  ).toThrow('Runtime storage file appears');
});
it('rejects a harmless-looking trace alias that resolves into a private volume', () => {
  const f = fixture(),
    volume = path.join(f.root, '.private-storage');
  mkdirSync(volume);
  put(volume, 'secret', 'synthetic');
  const alias = path.join(f.root, 'public-alias');
  symlinkSync(volume, alias, 'junction');
  links.push(alias);
  trace(f.root, [path.join(alias, 'secret')]);
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: f.root })).toThrow(
    'Runtime storage file appears'
  );
});
it('rechecks repeated dependencies on each audit, including a redirected parent', () => {
  const f = fixture();
  const safe = path.join(f.root, 'safe');
  const volume = path.join(f.root, '.private-storage');
  const alias = path.join(f.root, 'shared');
  put(f.root, 'safe/asset', 'fixture');
  put(f.root, '.private-storage/asset', 'fixture');
  symlinkSync(safe, alias, 'junction');
  links.push(alias);
  const target = path.join(alias, 'asset');
  trace(f.root, [target, target]);
  put(
    f.root,
    '.next/second.nft.json',
    JSON.stringify({ version: 1, files: ['../shared/asset'] })
  );
  expect(assertNoRuntimeStorageTraces({ projectRoot: f.root }).traceFiles).toBe(
    2
  );
  unlinkSync(alias);
  symlinkSync(volume, alias, 'junction');
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: f.root })).toThrow(
    'Runtime storage file appears'
  );
});
it('does not conflate identical relative references in different trace directories', () => {
  const f = fixture();
  put(f.root, '.next/asset', 'fixture');
  put(
    f.root,
    '.next/a/b/trace.nft.json',
    JSON.stringify({
      version: 1,
      files: ['../../asset'],
    })
  );
  put(
    f.root,
    '.next/b/trace.nft.json',
    JSON.stringify({
      version: 1,
      files: ['../../asset'],
    })
  );
  const alias = path.join(f.root, 'asset');
  const volume = path.join(f.root, '.private-storage');
  mkdirSync(volume);
  symlinkSync(volume, alias, 'junction');
  links.push(alias);
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: f.root })).toThrow(
    'Runtime storage file appears'
  );
});
it('refuses missing or malformed native trace evidence', () => {
  const f = fixture();
  mkdirSync(path.join(f.root, '.next'));
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: f.root })).toThrow(
    'traces are missing'
  );
  put(f.root, '.next/bad.nft.json', '{"version":1,"files":"not-an-array"}');
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: f.root })).toThrow();
});
it('refuses a redirected output tree', () => {
  const f = fixture(),
    outside = path.join(f.parent, 'output');
  mkdirSync(outside);
  const alias = path.join(f.root, '.next');
  symlinkSync(outside, alias, 'junction');
  links.push(alias);
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: f.root })).toThrow(
    'Redirected production trace directory'
  );
});

it('refuses unsafe implicit tracing when a literal-glob app path has no parent trace root', () => {
  const f = fixture('app [literal]');
  expect(() => withPrivateRuntimeTracing({}, { projectRoot: f.root })).toThrow(
    'explicit parent tracing root'
  );
});

function installedDependency() {
  const f = fixture(),
    modules = path.join(f.parent, 'installed'),
    pkg = path.join(modules, 'synthetic-dependency');
  mkdirSync(pkg, { recursive: true });
  put(
    f.root,
    'package.json',
    JSON.stringify({ dependencies: { 'synthetic-dependency': '1.0.0' } })
  );
  put(
    pkg,
    'package.json',
    JSON.stringify({ name: 'synthetic-dependency', version: '1.0.0' })
  );
  put(pkg, 'index.js', 'module.exports={};');
  const proof = captureNativeTraceDependencies(f.root, modules),
    alias = path.join(
      f.root,
      '.next/node_modules/synthetic-dependency-0123456789abcdef'
    );
  mkdirSync(path.dirname(alias), { recursive: true });
  symlinkSync(pkg, alias, 'junction');
  links.push(alias);
  trace(f.root, [path.join(alias, 'index.js')]);
  return { ...f, modules, pkg, proof, alias };
}
it('permits only a native generated alias to a pre-captured declared package with the same metadata', () => {
  const f = installedDependency(),
    result = assertNoRuntimeStorageTraces({ projectRoot: f.root }, f.proof);
  expect(result.privateInputReferences).toBe(0);
  expect(result.verifiedDependencyLinks).toHaveLength(1);
  expect(result.verifiedDependencyLinks[0]).toMatchObject({
    name: 'synthetic-dependency',
    alias: 'node_modules/synthetic-dependency-0123456789abcdef',
  });
  expect(result.verifiedDependencyLinks[0]?.manifestSha256).toMatch(
    /^[a-f0-9]{64}$/
  );
});
it('keeps a generated dependency alias refused without an actual capture capability', () => {
  const f = installedDependency();
  expect(() => assertNoRuntimeStorageTraces({ projectRoot: f.root })).toThrow(
    'Redirected production trace entry'
  );
  expect(() =>
    assertNoRuntimeStorageTraces(
      { projectRoot: f.root },
      {} as VerifiedNativeTraceDependencies
    )
  ).toThrow('Unverified native dependency capture');
});
it('refuses a capture belonging to another application', () => {
  const a = installedDependency(),
    b = installedDependency();
  expect(() =>
    assertNoRuntimeStorageTraces({ projectRoot: a.root }, b.proof)
  ).toThrow('Unverified native dependency capture');
});
it('refuses changed package or project metadata after capture', () => {
  const f = installedDependency();
  put(
    f.pkg,
    'package.json',
    JSON.stringify({ name: 'synthetic-dependency', version: '2.0.0' })
  );
  expect(() =>
    assertNoRuntimeStorageTraces({ projectRoot: f.root }, f.proof)
  ).toThrow('dependency metadata changed');
  put(f.root, 'package.json', JSON.stringify({ dependencies: {} }));
  expect(() =>
    assertNoRuntimeStorageTraces({ projectRoot: f.root }, f.proof)
  ).toThrow('declarations changed');
});
it('refuses a target which was not captured as a declared runtime dependency', () => {
  const f = installedDependency(),
    other = path.join(f.modules, 'foreign');
  mkdirSync(other);
  put(other, 'package.json', JSON.stringify({ name: 'foreign' }));
  unlinkSync(f.alias);
  symlinkSync(other, f.alias, 'junction');
  expect(() =>
    assertNoRuntimeStorageTraces({ projectRoot: f.root }, f.proof)
  ).toThrow('Redirected production trace entry');
});
it('never permits an alias into private storage, including with a valid dependency capability', () => {
  const f = installedDependency(),
    privateRoot = path.join(f.root, '.private-storage');
  mkdirSync(privateRoot);
  put(
    privateRoot,
    'package.json',
    JSON.stringify({ name: 'synthetic-dependency' })
  );
  unlinkSync(f.alias);
  symlinkSync(privateRoot, f.alias, 'junction');
  expect(() =>
    assertNoRuntimeStorageTraces({ projectRoot: f.root }, f.proof)
  ).toThrow('Runtime storage file appears');
});
it.each([
  'cache',
  'server/synthetic-dependency-0123456789abcdef',
  'node_modules/not-hashed',
])('keeps other redirect locations refused: %s', (relative) => {
  const f = installedDependency(),
    alias = path.join(f.root, '.next', relative);
  mkdirSync(path.dirname(alias), { recursive: true });
  symlinkSync(f.pkg, alias, 'junction');
  links.push(alias);
  expect(() =>
    assertNoRuntimeStorageTraces({ projectRoot: f.root }, f.proof)
  ).toThrow('Redirected production trace entry');
});
it('refuses a package whose installed identity differs from the declared dependency name', () => {
  const f = installedDependency();
  put(f.pkg, 'package.json', JSON.stringify({ name: 'different-package' }));
  expect(() => captureNativeTraceDependencies(f.root, f.modules)).toThrow(
    'identity does not match'
  );
});
