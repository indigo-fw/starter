import { TRPCError } from '@trpc/server';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

interface SeoOverrideRoute {
  slug: string;
  label: string;
}
const ROUTE_GROUPS = ['(public)', '(auth)'];
function titleCase(slug: string): string {
  return slug
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
function productionRoutes(root: string, distDirectory: string): string[] {
  const dist = path.resolve(root, distDirectory),
    relative = path.relative(root, dist);
  if (
    path.isAbsolute(distDirectory) ||
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    relative === ''
  )
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Invalid production route manifest directory',
    });
  try {
    const file = path.join(dist, 'server', 'app-paths-manifest.json'),
      stat = fs.lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > 2 * 1024 * 1024 ||
      fs.realpathSync(file) !== file
    )
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Invalid production route manifest file',
      });
    const manifest = z
      .record(z.string().min(1).max(2048), z.string().min(1).max(4096))
      .refine((value) => Object.keys(value).length <= 20000)
      .parse(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
    const routes: string[] = [];
    for (const group of ROUTE_GROUPS) {
      const slugs = Object.keys(manifest)
        .flatMap((route) => {
          const parts = route.split('/');
          const slug = parts[2];
          return parts.length === 4 &&
            parts[0] === '' &&
            parts[1] === group &&
            parts[3] === 'page' &&
            slug &&
            !slug.startsWith('[')
            ? [slug]
            : [];
        })
        .sort();
      routes.push(...slugs);
    }
    return routes;
  } catch (cause) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Production SEO routes require a valid app-paths manifest',
      cause,
    });
  }
}
/** Production uses the emitted route catalogue so runtime packages do not need page source files. Development keeps source discovery. */
export function discoverSeoOverrideRoutes(
  options: { root?: string; production?: boolean; distDirectory?: string } = {}
): SeoOverrideRoute[] {
  const root = path.resolve(options.root ?? process.cwd());
  const production =
    options.production ?? process.env.NODE_ENV === 'production';
  let slugs: string[] = [];
  if (production)
    slugs = productionRoutes(
      root,
      options.distDirectory ?? process.env.NEXT_DIST_DIR ?? '.next'
    );
  else {
    for (const group of ROUTE_GROUPS) {
      const dir = path.join(root, 'src/app', group);
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.name.startsWith('[')) continue;
        if (fs.existsSync(path.join(dir, entry.name, 'page.tsx')))
          slugs.push(entry.name);
      }
    }
  }
  return [
    { slug: '', label: 'Homepage' },
    ...[...new Set(slugs)].map((slug) => ({ slug, label: titleCase(slug) })),
  ];
}
export const SEO_OVERRIDE_ROUTES = discoverSeoOverrideRoutes();
export const SEO_OVERRIDE_SLUGS = new Set(
  SEO_OVERRIDE_ROUTES.map((route) => route.slug)
);
