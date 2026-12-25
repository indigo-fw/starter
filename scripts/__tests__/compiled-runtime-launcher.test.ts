// @vitest-environment node
import { compiledRuntimeLauncher } from '../indigo/compiled-runtime-launcher';
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (
      dirname(realpathSync(root)) !== realpathSync(tmpdir()) ||
      !basename(root).startsWith('indigo-compiled-launcher-')
    )
      throw new Error('Unexpected launcher fixture cleanup path');
    rmSync(root, { recursive: true });
  }
});
function fixture(
  value: unknown = {
    version: 1,
    config: { distDir: '.next', synthetic: true },
  },
  target?: { platform: string; arch: string }
) {
  const root = realpathSync(
    mkdtempSync(join(realpathSync(tmpdir()), 'indigo-compiled-launcher-'))
  );
  roots.push(root);
  mkdirSync(join(root, '.next'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'start.mjs'), compiledRuntimeLauncher(target));
  writeFileSync(
    join(root, '.next/required-server-files.json'),
    JSON.stringify(value)
  );
  writeFileSync(
    join(root, 'server.js'),
    'import {writeFileSync} from "node:fs";writeFileSync("started.json",JSON.stringify({cwd:process.cwd(),config:JSON.parse(process.env.__NEXT_PRIVATE_STANDALONE_CONFIG)}));'
  );
  writeFileSync(
    join(root, 'next.config.mjs'),
    'throw new Error("Source config must never execute");'
  );
  return {
    root,
    run: (mode: 'development' | 'production' | 'test' = 'production') =>
      spawnSync(process.execPath, [join(root, 'start.mjs')], {
        cwd: tmpdir(),
        env: { ...sourceVerificationEnvironment(process.env), NODE_ENV: mode },
        windowsHide: true,
        encoding: 'utf8',
        timeout: 60_000,
      }),
  };
}
it('starts from its own artifact using only serialized production configuration', () => {
  const f = fixture(),
    result = f.run();
  expect(result.status, result.stderr).toBe(0);
  expect(
    JSON.parse(readFileSync(join(f.root, 'started.json'), 'utf8'))
  ).toEqual({ cwd: f.root, config: { distDir: '.next', synthetic: true } });
});
it.each(['development', 'test'] as const)(
  'refuses %s without importing the server',
  (mode) => {
    const f = fixture();
    expect(f.run(mode).status).not.toBe(0);
    expect(existsSync(join(f.root, 'started.json'))).toBe(false);
  }
);
it.each([
  null,
  {},
  { version: 2, config: { distDir: '.next' } },
  { version: 1, config: null },
  { version: 1, config: [] },
  { version: 1, config: { distDir: '../other' } },
])('refuses invalid serialized configuration %j', (value) => {
  const f = fixture(value);
  expect(f.run().status).not.toBe(0);
  expect(existsSync(join(f.root, 'started.json'))).toBe(false);
});

it('refuses a native dependency platform mismatch before importing the server', () => {
  const f = fixture(undefined, {
    platform: process.platform,
    arch: process.arch === 'arm64' ? 'x64' : 'arm64',
  });
  const result = f.run();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Compiled runtime platform mismatch');
  expect(existsSync(join(f.root, 'started.json'))).toBe(false);
});
