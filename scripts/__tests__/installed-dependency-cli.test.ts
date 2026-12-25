// @vitest-environment node
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import { parseInstalledDependencyArgs } from '../verify-installed-dependencies';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('defaults to read-only runtime auditing and permits explicit build scope', () => {
  expect(parseInstalledDependencyArgs([])).toEqual({
    mode: 'runtime',
    projectRoot: undefined,
    dependencyRoot: undefined,
  });
  expect(parseInstalledDependencyArgs(['--mode=build'])).toEqual({
    mode: 'build',
    projectRoot: undefined,
    dependencyRoot: undefined,
  });
  expect(parseInstalledDependencyArgs(['--help'])).toBeNull();
});
it.each([
  ['--run'],
  ['--deploy'],
  ['--output=/tmp/copy'],
  ['--mode=anything'],
  ['--project=relative'],
  ['--dependencies=relative'],
  ['--mode=runtime', '--mode=build'],
  ['--help', '--mode=runtime'],
  ['--project='],
  ['--project=' + 'x'.repeat(4097)],
])(
  'rejects mutating, ambiguous or unsupported input before capture: %j',
  (...args) => {
    expect(() => parseInstalledDependencyArgs(args)).toThrow();
  }
);
it('prints native help without inspecting a project or running application code', () => {
  const result = spawnSync(
    'bun',
    [
      '--no-install',
      'run',
      'scripts/verify-installed-dependencies.ts',
      '--help',
    ],
    {
      cwd: process.cwd(),
      env: sourceVerificationEnvironment(process.env),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
    }
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout).toContain('Read-only installed dependency audit');
  expect(result.stdout).toContain('No installs, application execution');
});
