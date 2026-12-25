import { isDependencyNoticeFilename } from '../indigo/dependency-notices';
import { expect, it } from 'vitest';

it.each([
  'LICENSE',
  'licence',
  'LICENSE.txt',
  'license.md',
  'LICENSE-MIT',
  'LICENSE.APACHE2',
  'COPYING',
  'COPYING.LESSER',
  'NOTICE.txt',
  'NOTICE_apache-2.0.txt',
])('recognizes package notice %s', (name) =>
  expect(isDependencyNoticeFilename(name)).toBe(true)
);
it.each([
  'index.js',
  'assets/LICENSE',
  '../LICENSE',
  'LICENSE\\MIT',
  'LICENSE.js',
  'NOTICE.mjs',
  'COPYING.cjs',
  'LICENSE-loader.ts',
  'COPYING.node',
  'NOTICE.wasm',
  'LICENSE.dll',
  'NOTICE.exe',
  'LICENSE.sh',
  'COPYING.ps1',
  'NOTICE.py',
  'LICENSE?query',
  'NOTICE#fragment',
  'LICENSE with space',
  'LICENSE%2etxt',
  'LICENSE\n.txt',
  'LICENSE-' + 'a'.repeat(256),
])('does not treat arbitrary payload as a supplemental notice: %s', (name) =>
  expect(isDependencyNoticeFilename(name)).toBe(false)
);
