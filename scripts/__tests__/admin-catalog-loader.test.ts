// @vitest-environment node
import { sourceVerificationEnvironment } from '../indigo/module-profile';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it.each(['en', 'unavailable'])(
  'loads only the compiled root admin catalog for %s',
  (locale) => {
    const root = mkdtempSync(join(tmpdir(), 'indigo-admin-catalog-'));
    function file(name: string, value: string): void {
      const target = join(root, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, value);
    }
    try {
      file(
        'src/core/lib/i18n/admin-messages.ts',
        readFileSync(resolve('src/core/lib/i18n/admin-messages.ts'), 'utf8')
      );
      file(
        'locales/build/en.admin.json',
        JSON.stringify({
          SyntheticAdmin: { translated: 'Synthetic translation' },
        })
      );
      file(
        'locales/build/en.json',
        JSON.stringify({
          SyntheticPublic: { excluded: 'Synthetic public string' },
        })
      );
      file(
        'node_modules/server-only/package.json',
        JSON.stringify({ name: 'server-only', main: 'index.js' })
      );
      file('node_modules/server-only/index.js', 'module.exports = {};');
      file(
        'node_modules/next-intl/package.json',
        JSON.stringify({
          name: 'next-intl',
          type: 'module',
          exports: { './server': './server.js' },
        })
      );
      file(
        'node_modules/next-intl/server.js',
        'export async function getLocale(){ return process.env.INDIGO_TEST_LOCALE; }'
      );
      const result = spawnSync(
        'bun',
        [
          '--no-install',
          '-e',
          "const {getAdminMessages}=await import('./src/core/lib/i18n/admin-messages.ts');console.log(JSON.stringify(await getAdminMessages()));",
        ],
        {
          cwd: root,
          env: {
            ...sourceVerificationEnvironment(process.env),
            INDIGO_TEST_LOCALE: locale,
          },
          encoding: 'utf8',
          timeout: 60_000,
        }
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(
        locale === 'en'
          ? { SyntheticAdmin: { translated: 'Synthetic translation' } }
          : {}
      );
    } finally {
      const target = resolve(root);
      if (
        dirname(target) !== resolve(tmpdir()) ||
        !basename(target).startsWith('indigo-admin-catalog-')
      )
        throw new Error('Unexpected catalog fixture cleanup path');
      rmSync(target, { recursive: true, force: true });
    }
  },
  10000
);
