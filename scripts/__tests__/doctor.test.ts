import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { describe, expect, it } from 'vitest';

// The doctor reports a project that is not set up yet, such as a fresh checkout in CI.
describe.skipIf(!existsSync('.env'))('indigo doctor', () => {
  it('runs without errors on a valid project', () => {
    const output = execFileSync(
      'bun',
      ['--no-install', 'run', 'scripts/indigo.ts', 'doctor'],
      {
        encoding: 'utf-8',
        cwd: process.cwd(),
        timeout: 60_000,
        windowsHide: true,
      }
    );
    // A consumer may legitimately run without optional services (API-only
    // role without Redis), which doctor reports as warnings. Warnings are
    // acceptable; issues are not.
    expect(output).toMatch(/All checks passed|⚠ \d+ warning\(s\)/);
    expect(output).not.toMatch(/✗ \d+ issue\(s\) found/);
    expect(output).not.toMatch(/^\s+✗ /m);
    expect(output).toContain('.env file exists');
    expect(output).toContain('DATABASE_URL is set');
    expect(output).toContain('module(s) installed');
    expect(output).toContain('All generated files present');
    expect(output).toContain('node_modules/ present');
  }, 90_000);

  it('reports module count', () => {
    const output = execFileSync(
      'bun',
      ['--no-install', 'run', 'scripts/indigo.ts', 'doctor'],
      {
        encoding: 'utf-8',
        cwd: process.cwd(),
        timeout: 60_000,
        windowsHide: true,
      }
    );
    // Should report the number of currently installed modules
    expect(output).toMatch(/\d+ module\(s\) installed/);
  }, 90_000);
});
