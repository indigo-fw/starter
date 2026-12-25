// @vitest-environment node
import {
  assertDetachedPreviewParent,
  isDetachedRuntimeData,
  verifyFrontendTraceBytes,
} from '../indigo/detached-preview';
import { withLocalApplicationPreview } from '../indigo/local-application-preview';
import {
  assertProductionBootstrap,
  checkProductionTraceResult,
} from '../indigo/production-server-trace';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const hash = (v: Buffer) => createHash('sha256').update(v).digest('hex');
const app = 'node_modules/package/index.js';
it('rejects missing roots, outside paths, repeated files, diagnostics and non-package inputs from bootstrap', () => {
  const trace = { files: [app, 'package.json'], warnings: 0 };
  expect(checkProductionTraceResult(trace, [app], true)).toEqual(trace.files);
  expect(() => checkProductionTraceResult(trace, [app], false)).toThrow();
  expect(() =>
    checkProductionTraceResult({ ...trace, warnings: 1 }, [app], true)
  ).toThrow();
  expect(() =>
    checkProductionTraceResult(trace, ['node_modules/b/index.js'], true)
  ).toThrow(/lost an entrypoint/);
  for (const file of [
    app,
    'node_modules/../file',
    '../package.json',
    'node_modules/.env',
    'app/private.json',
    'node_modules/CON',
    'node_modules\\x',
  ]) {
    expect(() =>
      checkProductionTraceResult(
        { files: [app, file], warnings: 0 },
        [app],
        true
      )
    ).toThrow();
  }
});
it('binds frontend traces to exact bytes and retained reference counts', () => {
  const bytes = Buffer.from(
    JSON.stringify({ version: 1, files: ['../index.js'] })
  );
  const pin = { sha256: hash(bytes), preservedReferences: 1 };
  expect(verifyFrontendTraceBytes(bytes, pin)).toEqual(['../index.js']);
  expect(() =>
    verifyFrontendTraceBytes(Buffer.concat([bytes, Buffer.from('\n')]), pin)
  ).toThrow(/changed/);
  expect(() =>
    verifyFrontendTraceBytes(bytes, { ...pin, preservedReferences: 2 })
  ).toThrow(/length/);
  const extra = Buffer.from(
    '{"version":1,"files":["../index.js"],"warnings":["lost"]}'
  );
  expect(() =>
    verifyFrontendTraceBytes(extra, { ...pin, sha256: hash(extra) })
  ).toThrow();
});
it('checks actual production launcher and server bytes and refuses changed or newly loaded framework entries', () => {
  const server = readFileSync(join(process.cwd(), 'server.ts'));
  const input = {
    path: 'server.ts',
    bytes: server.length,
    compilerBytes: server.length,
    sha256: hash(server),
    compilerSha256: hash(server),
  };
  const site = {
    from: 'server.js',
    specifier: 'next',
    kind: 'import' as const,
    occurrences: 1,
  };
  const report = {
    entrypoint: 'server.ts' as const,
    inputs: [input],
    externalImportSites: [site],
  };
  expect(() => assertProductionBootstrap(report)).not.toThrow();
  for (const changed of [
    { entrypoint: 'src/scripts/migrate.ts' as const },
    { inputs: [input, input] },
    { inputs: [{ ...input, compilerSha256: '0'.repeat(64) }] },
    { externalImportSites: [site, site] },
    { externalImportSites: [{ ...site, kind: 'require' as const }] },
    { externalImportSites: [{ ...site, from: 'chunk.js' }] },
  ]) {
    expect(() => assertProductionBootstrap({ ...report, ...changed })).toThrow(
      /Review changed/
    );
  }
});
it('refuses any ancestor installation before starting a detached check', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'detached-parent-')));
  try {
    const child = join(root, 'nested', 'preview');
    mkdirSync(child, { recursive: true });
    mkdirSync(join(root, 'node_modules'));
    expect(() => assertDetachedPreviewParent(child)).toThrow(
      /ancestor installation/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it('rejects incompatible preview modes before opening a database or creating files', async () => {
  const config = {
    root: 'missing',
    artifacts: 'missing',
    mode: 'production' as const,
    sourceProfile: 'installed' as const,
    compiledRuntime: true,
    installedCompilerSha256: 'a'.repeat(64),
    detachedRuntime: true,
  };
  for (const options of [
    { installedCompilerSha256: undefined },
    { dependencyRoot: 'elsewhere' },
    { afterProductionBuild: async () => undefined },
    { serverRole: 'all' as const },
  ]) {
    await expect(
      withLocalApplicationPreview({ ...config, ...options }, async () => true)
    ).rejects.toThrow(/Detached runtime requires/);
  }
});

it('selects content without workstation guides or archived evidence', () => {
  for (const item of [
    'content/AGENTS.md',
    'content/custom/CLAUDE.md',
    'docs/archive/receipt.mdx',
    'src/core-chat/docs/__tests__/fixture.mdx',
    'content/local.ts',
  ])
    expect(isDetachedRuntimeData(item)).toBe(false);
  for (const item of [
    'content/posts/welcome.md',
    'content/terms.mdx',
    'src/core-chat/docs/overview.mdx',
    'locales/build/es.json',
  ])
    expect(isDetachedRuntimeData(item)).toBe(true);
});
