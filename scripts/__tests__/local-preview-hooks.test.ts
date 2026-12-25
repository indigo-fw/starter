// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('loads actual preview TypeScript under the installed Node ESM and tsx resolver without losing type stripping', () => {
  const output = execFileSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      "import './scripts/indigo/local-preview-register.mjs'; const preview = await import('./scripts/indigo/local-application-preview.ts'); process.stdout.write(preview.localPreviewServerRole(undefined));",
    ],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 60_000 }
  );
  expect(output).toBe('api');
});

it('does not reinterpret JavaScript, dependencies or external source in the actual Node hook', () => {
  const script =
    "import { pathToFileURL } from 'node:url'; import { resolve } from './scripts/indigo/local-preview-hooks.mjs'; const base = pathToFileURL(process.cwd() + '/'); for (const url of [new URL('scripts/indigo/local-preview-register.mjs', base).href, new URL('node_modules/example/index.ts', base).href, 'file:///outside/example.ts']) { const original = {url,format:'commonjs'}; if (await resolve(url, {}, async () => original) !== original) process.exit(1); } process.stdout.write('unchanged');";
  const output = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', script],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 60_000 }
  );
  expect(output).toBe('unchanged');
});
