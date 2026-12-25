// @vitest-environment node
import { withCompiledRuntimeTracing } from '../indigo/compiled-runtime-tracing';
import {
  localPreviewBuildCommand,
  localPreviewCompiledRuntime,
  localPreviewCompilerWrapper,
} from '../indigo/local-application-preview';
import path from 'node:path';
import { expect, it } from 'vitest';

it('preserves existing config and explicit private models while adding project code exclusions and runtime SQL/docs/email/locale assets', () => {
  const original = {
    serverExternalPackages: ['sharp'],
    outputFileTracingIncludes: {
      '/*': ['./src/config/moderation/models/**/*'],
    },
    outputFileTracingExcludes: {
      '/*': ['./uploads/**/*'],
      '/specific': ['./private/**/*'],
    },
  };
  const before = structuredClone(original);
  const value = withCompiledRuntimeTracing(original, {
    projectRoot: path.resolve('compiled-fixture'),
  });
  expect(original).toEqual(before);
  expect(value.outputFileTracingIncludes?.['/*']).toContain(
    './src/brand/**/*.svg'
  );
  expect(value.outputFileTracingIncludes?.['/*']).toContain(
    './src/core/database/*.sql'
  );
  expect(value.serverExternalPackages).toEqual(['sharp']);
  expect(value.outputFileTracingIncludes?.['/*']).toContain(
    './src/config/moderation/models/**/*'
  );
  expect(value.outputFileTracingIncludes?.['/*']).toContain(
    './src/core-*/database/*.sql'
  );
  expect(value.outputFileTracingIncludes?.['/*']).toContain(
    './src/core-*/docs/**/*.mdx'
  );
  expect(value.outputFileTracingExcludes?.['/*']).toContain('./uploads/**/*');
  expect(value.outputFileTracingExcludes?.['/*']).toContain(
    './src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'
  );
  expect(value.outputFileTracingExcludes?.['/specific']).toEqual([
    './private/**/*',
  ]);
});
it('leaves compiled outputs, dependency implementations, SQL and module docs outside implementation exclusions', () => {
  const value = withCompiledRuntimeTracing(
    {},
    { projectRoot: path.resolve('compiled-fixture') }
  );
  const patterns = value.outputFileTracingExcludes?.['/*'] ?? [];
  expect(patterns.some((pattern) => pattern.includes('node_modules'))).toBe(
    false
  );
  expect(patterns.some((pattern) => pattern.startsWith('./.next'))).toBe(false);
  expect(patterns).not.toContain('./src/**/*');
});
it('escapes literal application path metacharacters in Next bootstrap exclusions', () => {
  const value = withCompiledRuntimeTracing(
    {},
    { projectRoot: path.resolve('fixture[one]') }
  );
  expect(
    value.outputFileTracingExcludes?.['next-server']?.some((pattern) =>
      pattern.includes('fixture[[]one[]]')
    )
  ).toBe(true);
});
it.each(['relative', path.parse(process.cwd()).root])(
  'refuses unsafe application root %s',
  (projectRoot) =>
    expect(() => withCompiledRuntimeTracing({}, { projectRoot })).toThrow(
      /absolute application directory/
    )
);
it('requires explicit production opt-in and keeps default wrapper behavior', () => {
  expect(localPreviewCompiledRuntime(undefined, 'production')).toBe(false);
  expect(localPreviewCompiledRuntime(false, 'development')).toBe(false);
  expect(localPreviewCompiledRuntime(true, 'production')).toBe(true);
  expect(() => localPreviewCompiledRuntime(true, 'development')).toThrow(
    /production/
  );
  expect(localPreviewCompilerWrapper(path.resolve('fixture'))).not.toContain(
    'withCompiledRuntimeTracing'
  );
  expect(localPreviewCompilerWrapper(path.resolve('fixture'), true)).toContain(
    'withCompiledRuntimeTracing'
  );
});
it.each(['true', 1, null, {}])('refuses unsupported compiled mode %j', (mode) =>
  expect(() => localPreviewCompiledRuntime(mode, 'production')).toThrow(
    /boolean/
  )
);

it('uses Node webpack only in explicit compiled mode and preserves ordinary Bun builds', () => {
  const modules = path.resolve('dependencies/node_modules');
  expect(localPreviewBuildCommand(modules, false)).toEqual({
    executable: 'bun',
    args: ['--no-install', 'x', 'next', 'build'],
  });
  expect(localPreviewBuildCommand(modules, true)).toEqual({
    executable: 'node',
    args: [
      path.join(modules, 'next', 'dist', 'bin', 'next'),
      'build',
      '--webpack',
    ],
  });
  expect(localPreviewCompilerWrapper(path.resolve('fixture'), true)).toContain(
    'outputFileTracingRoot:'
  );
});
