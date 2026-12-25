// @vitest-environment node
import {
  applyCompiledRuntimeTracePolicy,
  isCompiledRuntimeExcludedPath,
  withCompiledRuntimeTracing,
} from '../indigo/compiled-runtime-tracing';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [],
  links: string[] = [];
function put(root: string, local: string, value: string) {
  const file = path.join(root, local);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}
function fixture() {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(tmpdir(), 'indigo-compiled-traces-'))
  );
  roots.push(root);
  put(
    root,
    '.next/required-server-files.json',
    JSON.stringify({
      config: withCompiledRuntimeTracing({}, { projectRoot: root }),
    })
  );
  return root;
}
afterEach(() => {
  for (const link of links.splice(0)) fs.unlinkSync(link);
  for (const root of roots.splice(0)) {
    if (
      path.dirname(root) !== fs.realpathSync(tmpdir()) ||
      !path.basename(root).startsWith('indigo-compiled-traces-') ||
      fs.lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unsafe compiled trace fixture cleanup');
    fs.rmSync(root, { recursive: true });
  }
});
it.each([
  'src/app/(public)/docs/page.tsx',
  'src/core-chat/lib/subscription-guard.ts',
  'scripts/build.ts',
  'migration/identity.ts',
  'next.config.ts',
  'content/AGENTS.md',
  'docs/architecture.md',
  'docs/runtime-checkpoint.json',
  'docs/archive/operator.json',
  'scripts/test-fixtures/scene-cache-probe.json',
  'src/config/media/__tests__/vectors.json',
  'drizzle/meta/0000_snapshot.json',
  'bun.lock',
])('identifies only declared project/build exclusion: %s', (file) =>
  expect(isCompiledRuntimeExcludedPath(file)).toBe(true)
);
it.each([
  'node_modules/dep/index.js',
  'node_modules/dep/AGENTS.md',
  'node_modules/dep/docs/receipt.json',
  '.next/server/docs/checkpoint.json',
  'docs/en/schema.json',
  'docs/archive/en/schema.json',
  'docs/archive/guide.mdx',
  'src/config/media/model.json',
  'node_modules/vendor/docs/archive/receipt.json',
  'scripts/data/production.json',
  'src/core-chat/docs/en/examples.json',
  '.next/server/chunks/main.js',
  'public/sw.js',
  'src/core-chat/database/0000_initial.sql',
  'src/core-chat/docs/en/index.mdx',
  'src/config/moderation/models/model.onnx',
  'src/config/moderation/models/LICENSE',
  'content/en/about.mdx',
  'emails/en/welcome.mjml',
  'locales/build/en.json',
  '../src/not-our-project.ts',
])('preserves runtime and external input: %s', (file) =>
  expect(isCompiledRuntimeExcludedPath(file)).toBe(false)
);
it('applies only declared project exclusions and records exact hashes while preserving every other edge and order', () => {
  const root = fixture(),
    local = '.next/server/app/page.js.nft.json',
    files = [
      '../../../src/core-chat/lib/subscription-guard.ts',
      '../../../node_modules/dep/index.js',
      '../../../src/core-chat/database/0000_initial.sql',
      '../../../public/sw.js',
      '../../../src/core-chat/docs/en/index.mdx',
      '../../../.private-storage/never-read.bin',
      '../../../../external-dependencies/index.js',
    ];
  put(root, local, JSON.stringify({ version: 1, files }));
  const receipt = applyCompiledRuntimeTracePolicy({ projectRoot: root });
  expect(receipt.removedReferences).toBe(1);
  expect(receipt.dependencyClosureVerified).toBe(false);
  expect(receipt.traces[0]?.removed).toEqual([files[0]]);
  expect(receipt.traces[0]?.sha256).not.toBe(receipt.traces[0]?.originalSha256);
  expect(
    JSON.parse(fs.readFileSync(path.join(root, local), 'utf8')).files
  ).toEqual(files.slice(1));
  expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
  const second = applyCompiledRuntimeTracePolicy({ projectRoot: root });
  expect(second.removedReferences).toBe(0);
  expect(second.traces[0]?.sha256).toBe(receipt.traces[0]?.sha256);
});
it('normalizes Windows references without changing preserved reference spelling', () => {
  const root = fixture(),
    local = '.next/server/app/page.js.nft.json';
  put(
    root,
    local,
    JSON.stringify({
      version: 1,
      files: [
        '..\\..\\..\\src\\core\\code.ts',
        '..\\..\\..\\node_modules\\dep\\index.js',
      ],
    })
  );
  const receipt = applyCompiledRuntimeTracePolicy({ projectRoot: root });
  expect(receipt.removedReferences).toBe(1);
  expect(receipt.traces[0]?.preservedReferences).toBe(1);
});
it('refuses to edit a build without the complete declared policy', () => {
  const root = fixture();
  put(
    root,
    '.next/required-server-files.json',
    JSON.stringify({ config: { outputFileTracingExcludes: {} } })
  );
  put(root, '.next/server/app/page.js.nft.json', '{"version":1,"files":[]}');
  expect(() => applyCompiledRuntimeTracePolicy({ projectRoot: root })).toThrow(
    /not declared/
  );
});
it.each([
  '{"version":2,"files":[]}',
  '{"version":1,"files":[],"unknown":true}',
  'invalid',
])('refuses invalid native trace metadata: %s', (text) => {
  const root = fixture();
  put(root, '.next/server/app/page.js.nft.json', text);
  expect(() =>
    applyCompiledRuntimeTracePolicy({ projectRoot: root })
  ).toThrow();
});
it('refuses a redirected trace file', () => {
  const root = fixture();
  put(root, 'held.json', '{"version":1,"files":[]}');
  const link = path.join(root, '.next/redirected.nft.json');
  fs.symlinkSync(path.join(root, 'held.json'), link, 'file');
  links.push(link);
  expect(() => applyCompiledRuntimeTracePolicy({ projectRoot: root })).toThrow(
    /Redirected/
  );
});
it('refuses an escaped dist and builds without traces', () => {
  const root = fixture();
  expect(() =>
    applyCompiledRuntimeTracePolicy({
      projectRoot: root,
      distDirectory: '../outside',
    })
  ).toThrow(/Invalid/);
  expect(() => applyCompiledRuntimeTracePolicy({ projectRoot: root })).toThrow(
    /no runtime traces/
  );
});

it('removes only declared root engineering JSON from Windows traces while retaining locale/module/vendor/runtime JSON and MDX', () => {
  const root = fixture(),
    local = '.next/server/app/page.js.nft.json',
    files = [
      '..\\..\\..\\docs\\runtime-checkpoint.json',
      '..\\..\\..\\docs\\en\\schema.json',
      '..\\..\\..\\src\\core-chat\\docs\\en\\index.mdx',
      '..\\..\\..\\src\\core-chat\\docs\\en\\examples.json',
      '..\\..\\..\\node_modules\\dep\\docs\\receipt.json',
      '..\\..\\..\\.next\\server\\docs\\checkpoint.json',
    ];
  put(root, local, JSON.stringify({ version: 1, files }));
  const receipt = applyCompiledRuntimeTracePolicy({ projectRoot: root });
  expect(receipt.removedReferences).toBe(1);
  expect(receipt.traces[0]?.removed).toEqual([files[0]]);
  expect(
    JSON.parse(fs.readFileSync(path.join(root, local), 'utf8')).files
  ).toEqual(files.slice(1));
});
it('refuses root JSON correction unless the actual build declared the same bootstrap policy', () => {
  const root = fixture(),
    local = '.next/server/app/page.js.nft.json',
    original = JSON.stringify({
      version: 1,
      files: ['../../../docs/runtime-checkpoint.json'],
    }),
    config = withCompiledRuntimeTracing({}, { projectRoot: root });
  const patterns = config.outputFileTracingExcludes?.['next-server'];
  if (!patterns) throw new Error('Fixture policy missing');
  config.outputFileTracingExcludes = {
    ...config.outputFileTracingExcludes,
    'next-server': patterns.filter((p) => !p.endsWith('/docs/*.json')),
  };
  put(root, '.next/required-server-files.json', JSON.stringify({ config }));
  put(root, local, original);
  expect(() => applyCompiledRuntimeTracePolicy({ projectRoot: root })).toThrow(
    /not declared/
  );
  expect(fs.readFileSync(path.join(root, local), 'utf8')).toBe(original);
});

it('omits engineering receipts and tests on Windows and keeps the model, license and localized resources', () => {
  const root = fixture(),
    local = '.next/server/app/page.js.nft.json';
  const removed = [
    'docs/archive/check.json',
    'scripts/test-fixtures/example.json',
    'src/config/media/__tests__/data.json',
  ].map((p) => '../../../' + p);
  const kept = [
    'docs/en/use.json',
    'src/config/moderation/models/NUDENET-LICENSE.txt',
    'src/config/moderation/models/nudenet-320n.onnx',
    'src/config/moderation/source-text-rules.json',
    'node_modules/dep/docs/archive/check.json',
  ].map((p) => '../../../' + p);
  const files = [...removed, ...kept].map((p) => p.replaceAll('/', '\\'));
  put(root, local, JSON.stringify({ version: 1, files }));
  const receipt = applyCompiledRuntimeTracePolicy({ projectRoot: root });
  expect(receipt.traces[0]?.removed).toEqual(files.slice(0, removed.length));
  expect(
    JSON.parse(fs.readFileSync(path.join(root, local), 'utf8')).files
  ).toEqual(files.slice(removed.length));
});

it('omits only the installer layout and retains the actual email layout and branded layouts', () => {
  const root = fixture(),
    local = '.next/server/mail.js.nft.json';
  const files = [
    '../../src/core/_templates/emails/layout.html',
    '../../emails/layout.html',
    '../../emails/sk/verify-email.html',
    '../../src/config/brand/emails/layout.html',
    '../../node_modules/vendor/emails/layout.html',
    '../../src/core/_templates/emails/other.html',
  ];
  put(root, local, JSON.stringify({ version: 1, files }));
  const config = withCompiledRuntimeTracing({}, { projectRoot: root });
  expect(config.outputFileTracingIncludes?.['/*']).toContain(
    './emails/**/*.{mjml,html,hbs,json}'
  );
  const receipt = applyCompiledRuntimeTracePolicy({ projectRoot: root });
  expect(receipt.traces[0]?.removed).toEqual([files[0]]);
  expect(
    JSON.parse(fs.readFileSync(path.join(root, local), 'utf8')).files
  ).toEqual(files.slice(1));
});
