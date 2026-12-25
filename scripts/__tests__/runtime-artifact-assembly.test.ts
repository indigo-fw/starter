// @vitest-environment node
import {
  type RuntimeArtifactPolicy,
  inspectRuntimeArtifact,
  verifyRuntimeArtifactManifest,
} from '../indigo/runtime-artifact';
import {
  type RuntimeArtifactAssembly,
  captureRuntimeArtifactAssembly,
  materializeRuntimeArtifactAssembly,
  runtimeArtifactAssemblyManifest,
} from '../indigo/runtime-artifact-assembly';
import { runRuntimeArtifactAssemblyCli } from '../indigo/runtime-artifact-assembly-cli';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [],
  links: string[] = [];
afterEach(() => {
  for (const link of links.splice(0))
    if (
      existsSync(link) ||
      (() => {
        try {
          return lstatSync(link).isSymbolicLink();
        } catch {
          return false;
        }
      })()
    )
      unlinkSync(link);
  for (const root of roots.splice(0)) {
    if (
      dirname(realpathSync(root)) !== realpathSync(tmpdir()) ||
      !basename(root).startsWith('indigo-artifact-assembly-') ||
      lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unexpected assembly fixture cleanup path');
    rmSync(root, { recursive: true });
  }
});
function fixture() {
  const root = realpathSync(
    mkdtempSync(join(realpathSync(tmpdir()), 'indigo-artifact-assembly-'))
  );
  roots.push(root);
  const source = join(root, 'build'),
    target = join(root, 'artifact');
  mkdirSync(source);
  const put = (path: string, bytes: string | Buffer) => {
    const file = join(source, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  };
  const files: Record<string, string> = {
    'package.json': '{"name":"synthetic-app"}',
    'server.js': 'throw new Error("Never execute the input");',
    '.next/BUILD_ID': 'synthetic-build',
    '.next/required-server-files.json': JSON.stringify({
      version: 1,
      config: { distDir: '.next' },
      files: ['.next/server/app-paths-manifest.json'],
    }),
    '.next/build-manifest.json': JSON.stringify({
      devFiles: [],
      polyfillFiles: [],
      lowPriorityFiles: [],
      rootMainFiles: ['static/chunks/client.js'],
      rootMainFilesTree: {},
      pages: {},
    }),
    '.next/server/app-paths-manifest.json': '{"/page":"app/page.js"}',
    '.next/server/app/page.js': 'module.exports="synthetic";',
    '.next/static/chunks/client.js': 'globalThis.synthetic=true;',
    'server.js.nft.json': JSON.stringify({
      version: 1,
      files: [
        'node_modules/runtime/index.js',
        'node_modules/runtime/package.json',
        'node_modules/runtime/second.nft.json',
      ],
    }),
    'node_modules/runtime/index.js': 'module.exports={};',
    'node_modules/runtime/package.json': '{"name":"runtime"}',
    'node_modules/runtime/second.nft.json': JSON.stringify({
      version: 1,
      files: ['payload.bin', 'second.nft.json'],
    }),
    'node_modules/runtime/payload.bin': 'binary fixture',
  };
  for (const [path, text] of Object.entries(files)) put(path, text);
  const seeds = Object.keys(files).filter(
    (path) => !path.startsWith('node_modules/')
  );
  const policy: RuntimeArtifactPolicy = {
    formatVersion: 1,
    profile: 'free',
    sourceRevision: 'a'.repeat(40),
    sourceManifestSha256: 'b'.repeat(64),
    modules: ['core-payments'],
    omittedModules: ['core-chat'],
    omittedProjectFiles: ['src/app/chat/page.tsx'],
    forbiddenPackages: ['private-provider'],
    appDirectory: '.',
    distDirectory: '.next',
    entrypoints: ['server.js'],
  };
  const capture = (selection = seeds) =>
    captureRuntimeArtifactAssembly({
      sourceDirectory: source,
      policy,
      files: selection,
    });
  return { root, source, target, put, seeds, policy, capture };
}
it('materializes only explicit build inputs and recursively traced dependencies with exact hashes', () => {
  const f = fixture();
  f.put('node_modules/runtime/unused.js', 'private unused implementation');
  f.put('.env', 'unselected secret must never be copied');
  const plan = f.capture(),
    before = runtimeArtifactAssemblyManifest(plan);
  expect(Object.isFrozen(before)).toBe(true);
  expect(Object.isFrozen(before.files[0])).toBe(true);
  expect(
    runtimeArtifactAssemblyManifest(f.capture([...f.seeds].reverse()))
  ).toEqual(before);
  const result = materializeRuntimeArtifactAssembly(plan, f.target);
  expect(result.files).toHaveLength(13);
  expect(result.files.map((file) => file.path)).toEqual(
    before.files.map((file) => file.path)
  );
  expect(existsSync(join(f.target, '.env'))).toBe(false);
  expect(existsSync(join(f.target, 'node_modules/runtime/unused.js'))).toBe(
    false
  );
  expect(verifyRuntimeArtifactManifest(f.target, f.policy, result)).toEqual(
    result
  );
  expect(readFileSync(join(f.source, 'server.js'), 'utf8')).toContain(
    'Never execute'
  );
  expect(existsSync(join(f.target, '.runtime-artifact-incomplete'))).toBe(
    false
  );
});
it('refuses stale source before creating output', () => {
  const f = fixture(),
    plan = f.capture();
  f.put('server.js', 'changed');
  expect(() => materializeRuntimeArtifactAssembly(plan, f.target)).toThrow(
    /changed/
  );
  expect(existsSync(f.target)).toBe(false);
});
it('cannot forge the process-local captured plan', () => {
  const f = fixture();
  expect(() =>
    materializeRuntimeArtifactAssembly({} as RuntimeArtifactAssembly, f.target)
  ).toThrow(/Unverified/);
  expect(existsSync(f.target)).toBe(false);
});
it('never overwrites an existing destination or writes inside the input', () => {
  const f = fixture(),
    plan = f.capture();
  mkdirSync(f.target);
  writeFileSync(join(f.target, 'owner.txt'), 'owner');
  expect(() => materializeRuntimeArtifactAssembly(plan, f.target)).toThrow(
    /already exists/
  );
  expect(readFileSync(join(f.target, 'owner.txt'), 'utf8')).toBe('owner');
  expect(() =>
    materializeRuntimeArtifactAssembly(plan, join(f.source, 'copy'))
  ).toThrow(/overlap/);
  expect(existsSync(join(f.source, 'copy'))).toBe(false);
});
it.each([
  '../outside',
  'C:/outside',
  '/outside',
  'node_modules/runtime/../../../../outside',
  'node_modules/runtime/index.js:stream',
  'node_modules/runtime/CON',
])('refuses unsafe trace reference %s before output', (reference) => {
  const f = fixture();
  f.put(
    'server.js.nft.json',
    JSON.stringify({ version: 1, files: [reference] })
  );
  expect(() => f.capture()).toThrow();
  expect(existsSync(f.target)).toBe(false);
});
it.each([
  '.env.local',
  '.private-storage/customer.bin',
  'public/uploads/customer.png',
  'uploads/customer.png',
  '.next/cache/secret.json',
  'public/source.map',
  'src/core-chat/private.ts',
  'node_modules/private-provider/index.js',
  'payload.tgz',
])('refuses forbidden selected or traced input %s', (path) => {
  const f = fixture();
  f.put(path, 'must not read');
  expect(() => f.capture([...f.seeds, path])).toThrow(/refused|Local secret/);
  f.put('server.js.nft.json', JSON.stringify({ version: 1, files: [path] }));
  expect(() => f.capture()).toThrow(/refused|Local secret/);
  expect(existsSync(f.target)).toBe(false);
});
it('rejects case collisions and absent traced inputs', () => {
  const f = fixture();
  expect(() => f.capture([...f.seeds, 'Server.js'])).toThrow(/Case-colliding/);
  f.put(
    'server.js.nft.json',
    JSON.stringify({ version: 1, files: ['missing.js'] })
  );
  expect(() => f.capture()).toThrow();
  expect(existsSync(f.target)).toBe(false);
});
it('rejects unknown trace schema and invalid UTF-8', () => {
  const f = fixture();
  f.put(
    'server.js.nft.json',
    JSON.stringify({ version: 1, files: [], extra: true })
  );
  expect(() => f.capture()).toThrow();
  f.put('server.js.nft.json', Buffer.from([0xff]));
  expect(() => f.capture()).toThrow();
});
it('rejects source file and ancestor redirects even to another allowed-looking regular file', () => {
  const f = fixture(),
    external = join(f.root, 'external');
  mkdirSync(external);
  writeFileSync(join(external, 'index.js'), 'foreign');
  const link = join(f.source, 'redirect');
  symlinkSync(external, link, 'junction');
  links.push(link);
  expect(() => f.capture([...f.seeds, 'redirect/index.js'])).toThrow(
    /canonical|unredirected/
  );
  const file = join(f.source, 'file.js');
  symlinkSync(join(external, 'index.js'), file, 'file');
  links.push(file);
  expect(() => f.capture([...f.seeds, 'file.js'])).toThrow(/unredirected/);
});
it('rechecks source links when a previously captured directory is replaced', () => {
  const f = fixture(),
    plan = f.capture();
  const original = join(f.source, 'node_modules/runtime'),
    replacement = join(f.root, 'replacement');
  mkdirSync(replacement);
  writeFileSync(join(replacement, 'index.js'), 'foreign');
  // Only this verified synthetic package is removed; unlink the replacement before recursive fixture cleanup.
  if (
    realpathSync(original) !== original ||
    lstatSync(original).isSymbolicLink()
  )
    throw new Error('Unsafe synthetic package');
  rmSync(original, { recursive: true });
  symlinkSync(replacement, original, 'junction');
  links.push(original);
  expect(() => materializeRuntimeArtifactAssembly(plan, f.target)).toThrow(
    /canonical|unredirected/
  );
  expect(existsSync(f.target)).toBe(false);
});
it('leaves rejected output visibly incomplete and applies every existing inspector gate', () => {
  const f = fixture();
  f.put('.next/static/chunks/client.js', '// src/core-chat/private.ts');
  expect(() =>
    materializeRuntimeArtifactAssembly(f.capture(), f.target)
  ).toThrow(/Omitted module/);
  expect(
    readFileSync(join(f.target, '.runtime-artifact-incomplete'), 'utf8')
  ).toContain('Do not run');
  expect(() =>
    materializeRuntimeArtifactAssembly(f.capture(), f.target)
  ).toThrow(/already exists/);
});
it('rejects an explicitly selected untraced dependency instead of silently pruning it', () => {
  const f = fixture();
  f.put('node_modules/runtime/unused.js', 'unused');
  expect(() =>
    materializeRuntimeArtifactAssembly(
      f.capture([...f.seeds, 'node_modules/runtime/unused.js']),
      f.target
    )
  ).toThrow(/Untraced runtime dependency/);
  expect(existsSync(join(f.target, '.runtime-artifact-incomplete'))).toBe(true);
});
it('produces an independent artifact that remains verifiable after original inputs disappear', () => {
  const f = fixture(),
    manifest = materializeRuntimeArtifactAssembly(f.capture(), f.target);
  if (
    realpathSync(f.source) !== f.source ||
    lstatSync(f.source).isSymbolicLink()
  )
    throw new Error('Unsafe synthetic build');
  rmSync(f.source, { recursive: true });
  expect(inspectRuntimeArtifact(f.target, f.policy)).toEqual(manifest);
  writeFileSync(join(f.target, 'server.js'), 'tampered');
  expect(() =>
    verifyRuntimeArtifactManifest(f.target, f.policy, manifest)
  ).toThrow(/does not match/);
});

it('never accepts an artifact still marked incomplete, even with otherwise valid files', () => {
  const f = fixture();
  materializeRuntimeArtifactAssembly(f.capture(), f.target);
  writeFileSync(join(f.target, '.runtime-artifact-incomplete'), 'interrupted');
  expect(() => inspectRuntimeArtifact(f.target, f.policy)).toThrow(
    /Private\/build-only/
  );
});

it('keeps CLI help and missing opt-in free of filesystem side effects', () => {
  const lines: string[] = [];
  runRuntimeArtifactAssemblyCli(['--help'], (text) => lines.push(text));
  expect(lines.join('')).toContain('--run');
  expect(() => runRuntimeArtifactAssemblyCli([], () => {})).toThrow(/Usage/);
});
function cli(
  f: ReturnType<typeof fixture>,
  options: Record<string, string> = {}
) {
  const policy = join(f.root, 'policy.json'),
    files = join(f.root, 'files.json'),
    receipt = join(f.root, 'receipt.json');
  writeFileSync(policy, JSON.stringify(f.policy));
  writeFileSync(files, JSON.stringify(f.seeds));
  const values = {
    '--source': f.source,
    '--target': f.target,
    '--policy': policy,
    '--files': files,
    '--receipt': receipt,
    ...options,
  };
  return { args: ['--run', ...Object.entries(values).flat()], receipt };
}
it('assembles through the strict explicit CLI with an external exact receipt', () => {
  const f = fixture(),
    input = cli(f),
    lines: string[] = [];
  runRuntimeArtifactAssemblyCli(input.args, (text) => lines.push(text));
  const receipt = JSON.parse(readFileSync(input.receipt, 'utf8')) as {
    artifact: unknown;
    runtimeStarted: boolean;
  };
  expect(
    verifyRuntimeArtifactManifest(f.target, f.policy, receipt.artifact)
  ).toBeDefined();
  expect(receipt.runtimeStarted).toBe(false);
  expect(lines.join('')).toContain('"staticArtifactVerified":true');
});
it('preflights existing and overlapping receipt outputs without creating an artifact', () => {
  const f = fixture(),
    existing = join(f.root, 'existing.json');
  writeFileSync(existing, 'owner');
  expect(() =>
    runRuntimeArtifactAssemblyCli(
      cli(f, { '--receipt': existing }).args,
      () => {}
    )
  ).toThrow(/already exists/);
  expect(existsSync(f.target)).toBe(false);
  expect(readFileSync(existing, 'utf8')).toBe('owner');
  expect(() =>
    runRuntimeArtifactAssemblyCli(
      cli(f, { '--receipt': f.target }).args,
      () => {}
    )
  ).toThrow(/outside/);
  expect(() =>
    runRuntimeArtifactAssemblyCli(
      cli(f, { '--receipt': join(f.source, 'receipt.json') }).args,
      () => {}
    )
  ).toThrow(/outside/);
  expect(existsSync(f.target)).toBe(false);
});
it('rejects duplicate CLI arguments, malformed selectors and redirected JSON sidecars before writes', () => {
  const f = fixture(),
    input = cli(f);
  const args = [...input.args];
  args[3] = '--source';
  expect(() => runRuntimeArtifactAssemblyCli(args, () => {})).toThrow(/Usage/);
  writeFileSync(join(f.root, 'files.json'), '{}');
  expect(() => runRuntimeArtifactAssemblyCli(input.args, () => {})).toThrow();
  expect(existsSync(f.target)).toBe(false);
  const sidecar = join(f.root, 'sidecar.json');
  writeFileSync(sidecar, '[]');
  const alias = join(f.root, 'alias.json');
  symlinkSync(sidecar, alias, 'file');
  links.push(alias);
  expect(() =>
    runRuntimeArtifactAssemblyCli(cli(f, { '--files': alias }).args, () => {})
  ).toThrow(/external regular/);
  expect(existsSync(f.target)).toBe(false);
});

it('refuses a CLI source-directory redirect instead of silently canonicalizing it', () => {
  const f = fixture(),
    alias = join(f.root, 'source-alias');
  symlinkSync(f.source, alias, 'junction');
  links.push(alias);
  expect(() =>
    runRuntimeArtifactAssemblyCli(cli(f, { '--source': alias }).args, () => {})
  ).toThrow(/canonical and unredirected/);
  expect(existsSync(f.target)).toBe(false);
});

it('copies exact directory-presence traces without selecting untraced directory contents', () => {
  const f = fixture();
  mkdirSync(join(f.source, 'data/empty'), { recursive: true });
  f.put('node_modules/runtime/unselected.js', 'Never include');
  f.put(
    'server.js.nft.json',
    JSON.stringify({
      version: 1,
      files: [
        'node_modules',
        'node_modules/runtime/index.js',
        'node_modules/runtime/package.json',
        'data/empty',
      ],
    })
  );
  const proof = f.capture();
  expect(
    runtimeArtifactAssemblyManifest(proof).directories.map((ref) => ref.path)
  ).toEqual(['data/empty', 'node_modules']);
  const manifest = materializeRuntimeArtifactAssembly(proof, f.target);
  expect(manifest.traceDirectories).toEqual(['data/empty', 'node_modules']);
  expect(existsSync(join(f.target, 'node_modules/runtime/unselected.js'))).toBe(
    false
  );
  expect(existsSync(join(f.target, 'data/empty'))).toBe(true);
});
it('rechecks captured directory identity before any output is created', () => {
  const f = fixture();
  mkdirSync(join(f.source, 'data/empty'), { recursive: true });
  f.put(
    'server.js.nft.json',
    JSON.stringify({ version: 1, files: ['data/empty'] })
  );
  const proof = f.capture();
  rmdirSync(join(f.source, 'data/empty'));
  expect(() => materializeRuntimeArtifactAssembly(proof, f.target)).toThrow();
  expect(existsSync(f.target)).toBe(false);
});
it('does not turn an explicitly selected directory seed into a recursive source copy', () => {
  const f = fixture();
  expect(() => f.capture([...f.seeds, 'node_modules'])).toThrow(/regular file/);
});
it.each(['uploads', 'public/uploads', '.private-storage', 'src/core-chat'])(
  'refuses forbidden traced source directory %s',
  (directory) => {
    const f = fixture();
    mkdirSync(join(f.source, directory), { recursive: true });
    f.put(
      'server.js.nft.json',
      JSON.stringify({ version: 1, files: [directory] })
    );
    expect(() => f.capture()).toThrow();
  }
);
