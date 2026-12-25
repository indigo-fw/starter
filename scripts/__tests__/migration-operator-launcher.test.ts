// @vitest-environment node
import { migrationOperatorLauncher } from '../indigo/migration-operator-launcher';
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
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
  for (const p of links.splice(0)) unlinkSync(p);
  for (const root of roots.splice(0)) {
    if (
      dirname(realpathSync(root)) !== realpathSync(tmpdir()) ||
      !basename(root).startsWith('indigo-migration-launcher-') ||
      lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unexpected migration launcher cleanup path');
    rmSync(root, { recursive: true });
  }
});
const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
function fixture(override?: { platform: string; arch: string }) {
  const root = realpathSync(
    mkdtempSync(join(realpathSync(tmpdir()), 'indigo-migration-launcher-'))
  );
  roots.push(root);
  const data: Record<string, string> = {
    'package.json': '{"type":"module"}',
    'src/scripts/migrate.js':
      'import {writeFileSync} from "node:fs";writeFileSync("started.json",JSON.stringify({cwd:process.cwd()}));',
    'drizzle/0000_initial.sql':
      '-- Synthetic fixture, never executed as SQL.\n',
  };
  const files = Object.entries(data).map(([path, value]) => {
    const p = join(root, path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, value);
    const bytes = Buffer.from(value);
    return { path, bytes: bytes.length, sha256: sha(bytes) };
  });
  const input = {
    entrypoint: 'src/scripts/migrate.js',
    files,
    target: override ?? { platform: process.platform, arch: process.arch },
  };
  writeFileSync(join(root, 'migrate.mjs'), migrationOperatorLauncher(input));
  return {
    root,
    input,
    run: (
      args: readonly string[],
      mode: 'production' | 'test' = 'production'
    ) =>
      spawnSync(process.execPath, [join(root, 'migrate.mjs'), ...args], {
        cwd: tmpdir(),
        env: { ...sourceVerificationEnvironment(process.env), NODE_ENV: mode },
        windowsHide: true,
        encoding: 'utf8',
        timeout: 60_000,
      }),
  };
}
it('preflights exact payload bytes before explicit import and starts from its own directory', () => {
  const f = fixture(),
    result = f.run(['--apply']);
  expect(result.status, result.stderr).toBe(0);
  expect(
    JSON.parse(readFileSync(join(f.root, 'started.json'), 'utf8'))
  ).toEqual({ cwd: f.root });
});
it('help executes no operator code and needs no SQL payload or database environment', () => {
  const f = fixture();
  rmSync(join(f.root, 'drizzle/0000_initial.sql'));
  const result = f.run(['--help']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('No SQL runs for help');
  expect(existsSync(join(f.root, 'started.json'))).toBe(false);
});
it.each([
  { args: [] },
  { args: ['--apply', '--apply'] },
  { args: ['--unknown'] },
])('requires explicit exact apply arguments %j', ({ args }) => {
  const f = fixture();
  expect(f.run(args).status).not.toBe(0);
  expect(existsSync(join(f.root, 'started.json'))).toBe(false);
});
it('refuses test mode and the wrong native dependency target before code import', () => {
  const f = fixture();
  expect(f.run(['--apply'], 'test').status).not.toBe(0);
  expect(existsSync(join(f.root, 'started.json'))).toBe(false);
  const g = fixture({
    platform: process.platform,
    arch: process.arch === 'arm64' ? 'x64' : 'arm64',
  });
  expect(g.run(['--apply']).stderr).toContain('platform mismatch');
  expect(existsSync(join(g.root, 'started.json'))).toBe(false);
});
it('refuses same-length changed SQL or changed compiled code before code import', () => {
  const f = fixture();
  const p = join(f.root, 'drizzle/0000_initial.sql'),
    bytes = readFileSync(p);
  bytes[0] = 32;
  writeFileSync(p, bytes);
  expect(f.run(['--apply']).stderr).toContain(
    'payload hash or identity changed'
  );
  expect(existsSync(join(f.root, 'started.json'))).toBe(false);
  const g = fixture();
  writeFileSync(
    join(g.root, 'src/scripts/migrate.js'),
    'throw new Error("Changed code");'
  );
  expect(g.run(['--apply']).status).not.toBe(0);
  expect(existsSync(join(g.root, 'started.json'))).toBe(false);
});
it('refuses missing and redirected SQL files before code import', () => {
  const f = fixture();
  rmSync(join(f.root, 'drizzle/0000_initial.sql'));
  expect(f.run(['--apply']).status).not.toBe(0);
  expect(existsSync(join(f.root, 'started.json'))).toBe(false);
  const g = fixture(),
    p = join(g.root, 'drizzle/0000_initial.sql'),
    other = join(g.root, 'original.sql');
  writeFileSync(other, readFileSync(p));
  rmSync(p);
  symlinkSync(other, p, 'file');
  links.push(p);
  expect(g.run(['--apply']).stderr).toContain(
    'Invalid migration operator payload'
  );
  expect(existsSync(join(g.root, 'started.json'))).toBe(false);
});
it('refuses duplicate, secret or arbitrary entry selections while generating no code', () => {
  const f = fixture(),
    first = f.input.files[0];
  if (!first) throw new Error('Missing fixture file');
  expect(() =>
    migrationOperatorLauncher({ ...f.input, entrypoint: 'server.js' })
  ).toThrow();
  expect(() =>
    migrationOperatorLauncher({ ...f.input, files: [...f.input.files, first] })
  ).toThrow('Unsafe');
  expect(() =>
    migrationOperatorLauncher({
      ...f.input,
      files: [...f.input.files, { ...first, path: '.env.production' }],
    })
  ).toThrow();
  expect(() => migrationOperatorLauncher({ ...f.input, files: [] })).toThrow();
});

it.each([
  '.runtime-operator-incomplete',
  'node_modules/unlisted/index.js',
  'drizzle/0001_extra.sql',
  'leftover',
])('refuses an unreviewed path before import (%s)', (path) => {
  const f = fixture(),
    p = join(f.root, path);
  if (path === 'leftover') mkdirSync(p);
  else {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, 'unexpected');
  }
  const result = f.run(['--apply']);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Unexpected migration operator payload');
  expect(existsSync(join(f.root, 'started.json'))).toBe(false);
});
