import { emittedRuntimeImports } from '../indigo/emitted-runtime-imports';
import { expect, it } from 'vitest';

it('preserves actual literal loads and their encoded byte/occurrence evidence', () => {
  const imports = emittedRuntimeImports(
    'entry.mjs',
    `import fs from 'node:fs';export{join}from'node:path';await import('node:fs');require('node:fs');require.resolve('node:fs');require('node:fs');`
  );
  expect(
    imports.map(({ specifier, kind, occurrences }) => ({
      specifier,
      kind,
      occurrences,
    }))
  ).toEqual([
    { specifier: 'node:fs', kind: 'import', occurrences: 1 },
    { specifier: 'node:path', kind: 'import', occurrences: 1 },
    { specifier: 'node:fs', kind: 'dynamic-import', occurrences: 1 },
    { specifier: 'node:fs', kind: 'require', occurrences: 2 },
    { specifier: 'node:fs', kind: 'require-resolve', occurrences: 1 },
  ]);
  expect(imports.find((value) => value.kind === 'require')?.encodedBytes).toBe(
    14
  );
});
it.each([
  'import(name)',
  'require(name)',
  '__require2(name)',
  'module.require(name)',
  'import.meta.require(name)',
  'require.resolve(name)',
])('continues refusing opaque loads: %s', (code) => {
  expect(() => emittedRuntimeImports('entry.mjs', code)).toThrow(
    'Opaque emitted runtime import'
  );
});

it('counts Node factory loads, including bundled aliases and literal resolution', () => {
  const values = emittedRuntimeImports(
    'chunk.js',
    `
    import {createRequire as createRequire2} from "module";
    import * as mod from "node:module";
    const native = createRequire2(import.meta.url);
    const x = native("fixture");
    const y = createRequire2(import.meta.url)("fixture");
    const z = mod.createRequire(import.meta.url).resolve("fixture");
  `
  );
  expect(values.filter((v) => v.specifier === 'fixture')).toEqual([
    { specifier: 'fixture', kind: 'require', occurrences: 2, encodedBytes: 14 },
    {
      specifier: 'fixture',
      kind: 'require-resolve',
      occurrences: 1,
      encodedBytes: 7,
    },
  ]);
});

it.each([
  'createRequire(import.meta.url)(name)',
  'createRequire(import.meta.url).resolve(name)',
  'createRequire(base)("fixture")',
  'const load = createRequire(import.meta.url); load(x)',
  'const load = createRequire(import.meta.url); pass(load)',
  'pass(createRequire(import.meta.url))',
  'function use(name){return load(name)} const load = createRequire(import.meta.url);',
  'createRequire(import.meta.url).resolve("pkg", {paths: [base]})',
  'import {createRequire as make} from "node:module"; make(import.meta.url)(x)',
])('refuses unverifiable native loads: %s', (code) => {
  expect(() => emittedRuntimeImports('entry.mjs', code)).toThrow(
    /Opaque emitted/
  );
});
