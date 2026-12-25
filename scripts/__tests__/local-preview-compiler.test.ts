// @vitest-environment node
import { localPreviewCompilerWrapper } from '../indigo/local-application-preview';
import { normalize, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

it.each([
  'export default { images: { unoptimized: true } };',
  "export default function config(phase: string) { return { images: { unoptimized: phase === 'phase-production-build' } }; }",
  'export default async function config(phase: string) { return { images: { unoptimized: !!phase } }; }',
  "import type { NextConfig } from 'next'; export default function config(phase: string, context: { defaultConfig: NextConfig }) { return { ...context.defaultConfig, images: { unoptimized: !!phase } }; }",
])(
  'typechecks the real generated compiler wrapper with supported original config %s',
  (original) => {
    const root = resolve(process.cwd(), 'native-preview-virtual-types'),
      wrapper = resolve(root, 'next.config.ts'),
      source = resolve(root, 'next.config.preview-source.ts'),
      next = resolve(root, 'next.d.ts');
    const files = new Map([
      [normalize(wrapper), localPreviewCompilerWrapper(root)],
      [normalize(source), original],
      [
        normalize(next),
        'export interface NextConfig { images?: {unoptimized: boolean}; turbopack?: {root?:string}; }',
      ],
    ]);
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noEmit: true,
      types: [],
    };
    const host = ts.createCompilerHost(options),
      read = host.getSourceFile.bind(host);
    host.getSourceFile = (file, version, onError, createNew) => {
      const content = files.get(normalize(file));
      return content === undefined
        ? read(file, version, onError, createNew)
        : ts.createSourceFile(file, content, version, true);
    };
    host.resolveModuleNames = (names) =>
      names.map((name) =>
        name === 'next'
          ? { resolvedFileName: next, extension: ts.Extension.Dts }
          : name === './next.config.preview-source'
            ? { resolvedFileName: source, extension: ts.Extension.Ts }
            : undefined
      );
    const program = ts.createProgram([wrapper], options, host);
    expect(
      ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    ).toEqual([]);
  }
);
