// @vitest-environment node
import { discoverSeoOverrideRoutes } from '../seo-routes';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const roots: string[] = [];
function fixture() {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(tmpdir(), 'indigo-seo-routes-'))
  );
  roots.push(root);
  return root;
}
function put(
  root: string,
  file: string,
  text = 'export default function Page(){}'
) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    if (
      path.dirname(root) !== fs.realpathSync(tmpdir()) ||
      !path.basename(root).startsWith('indigo-seo-routes-') ||
      fs.lstatSync(root).isSymbolicLink()
    )
      throw new Error('Unsafe SEO fixture cleanup');
    fs.rmSync(root, { recursive: true });
  }
});
it('keeps direct public/auth source route discovery and ignores nested, dynamic and unrelated routes', () => {
  const root = fixture();
  for (const file of [
    'src/app/(public)/pricing/page.tsx',
    'src/app/(auth)/sign-in/page.tsx',
    'src/app/(public)/[slug]/page.tsx',
    'src/app/(public)/nested/child/page.tsx',
    'src/app/(admin)/dashboard/page.tsx',
  ])
    put(root, file);
  expect(discoverSeoOverrideRoutes({ root, production: false })).toEqual([
    { slug: '', label: 'Homepage' },
    { slug: 'pricing', label: 'Pricing' },
    { slug: 'sign-in', label: 'Sign In' },
  ]);
});
it('uses only compiled production route metadata with no source directory or directory scanning', () => {
  const root = fixture();
  put(
    root,
    '.next/server/app-paths-manifest.json',
    JSON.stringify({
      '/(public)/pricing/page': 'app/pricing/page.js',
      '/(auth)/sign-in/page': 'app/sign-in/page.js',
      '/(public)/[slug]/page': 'app/[slug]/page.js',
      '/(public)/nested/child/page': 'app/nested/child/page.js',
      '/(public)/pricing/route': 'app/pricing/route.js',
      '/(admin)/settings/page': 'app/settings/page.js',
    })
  );
  vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
    throw new Error('Must not scan source in production');
  });
  expect(discoverSeoOverrideRoutes({ root, production: true })).toEqual([
    { slug: '', label: 'Homepage' },
    { slug: 'pricing', label: 'Pricing' },
    { slug: 'sign-in', label: 'Sign In' },
  ]);
  expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
});
it('deduplicates slugs shared by direct route groups', () => {
  const root = fixture();
  put(
    root,
    '.next/server/app-paths-manifest.json',
    JSON.stringify({
      '/(public)/login/page': 'app/public/login/page.js',
      '/(auth)/login/page': 'app/auth/login/page.js',
    })
  );
  expect(
    discoverSeoOverrideRoutes({ root, production: true }).filter(
      (route) => route.slug === 'login'
    )
  ).toHaveLength(1);
});
it('supports the configured production dist directory', () => {
  const root = fixture();
  put(
    root,
    '.next-custom/server/app-paths-manifest.json',
    JSON.stringify({ '/(public)/pricing/page': 'app/pricing/page.js' })
  );
  expect(
    discoverSeoOverrideRoutes({
      root,
      production: true,
      distDirectory: '.next-custom',
    }).map((route) => route.slug)
  ).toEqual(['', 'pricing']);
});
it.each(['../outside', '/absolute', '.'])(
  'refuses invalid manifest directory %s',
  (distDirectory) => {
    const root = fixture();
    expect(() =>
      discoverSeoOverrideRoutes({ root, production: true, distDirectory })
    ).toThrow(/Invalid production route manifest directory/);
  }
);
it.each(['{', '[]', 'null', '{"/page":12}'])(
  'refuses malformed production metadata without falling back to source: %s',
  (text) => {
    const root = fixture();
    put(root, 'src/app/(public)/pricing/page.tsx');
    put(root, '.next/server/app-paths-manifest.json', text);
    expect(() => discoverSeoOverrideRoutes({ root, production: true })).toThrow(
      /valid app-paths manifest/
    );
  }
);
it('refuses an absent production manifest even when page source exists', () => {
  const root = fixture();
  put(root, 'src/app/(public)/pricing/page.tsx');
  expect(() => discoverSeoOverrideRoutes({ root, production: true })).toThrow(
    /valid app-paths manifest/
  );
});
