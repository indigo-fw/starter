import { createDeclaredPrivateRuntimeTraceClassifier } from './private-runtime-tracing';
import type { NextConfig } from 'next';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

// The installer seeds emails/layout.html from this file. Next can trace
// both copies through a custom template directory. Ship the installed one.
const installerLayout = 'src/core/_templates/emails/layout.html';
const implementationPatterns = [
  './' + installerLayout,
  ...['src', 'scripts', 'migration', 'i18n'].map(
    (root) => './' + root + '/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'
  ),
  './*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  './**/AGENTS.md',
  './**/CLAUDE.md',
  './docs/**/*.md',
  './docs/*.json',
  './docs/archive/*.json',
  './scripts/test-fixtures/*.json',
  './src/**/__tests__/*.json',
  './drizzle/**/*',
  './indigo-source-manifest.json',
  './profile-verification.json',
  './bun.lock',
  './bun.lockb',
  './package-lock.json',
  './pnpm-lock.yaml',
  './yarn.lock',
];
const assetPatterns = [
  './src/brand/**/*.svg',
  './src/core/database/*.sql',
  './src/core-*/database/*.sql',
  './src/core-*/docs/**/*.mdx',
  './docs/**/*.mdx',
  './content/**/*.{md,mdx}',
  './emails/**/*.{mjml,html,hbs,json}',
  './locales/build/**/*.json',
];
function literalPath(value: string) {
  return value
    .split(path.sep)
    .join('/')
    .replace(/([*?{}()[\]!+@])/g, '[$1]');
}
/** Explicit compiled-package mode: keep runtime data and guards, exclude project implementations already compiled into server output. Full artifact runtime proof remains mandatory. */
export function withCompiledRuntimeTracing(
  config: NextConfig,
  options: { projectRoot: string }
): NextConfig {
  if (
    !path.isAbsolute(options.projectRoot) ||
    options.projectRoot.length > 4096 ||
    path.dirname(path.resolve(options.projectRoot)) ===
      path.resolve(options.projectRoot)
  )
    throw new Error(
      'Compiled runtime tracing requires an absolute application directory'
    );
  const root = literalPath(path.resolve(options.projectRoot));
  const excludes = Object.fromEntries(
    Object.entries(config.outputFileTracingExcludes ?? {}).map(
      ([key, values]) => [key, [...values]]
    )
  );
  const includes = Object.fromEntries(
    Object.entries(config.outputFileTracingIncludes ?? {}).map(
      ([key, values]) => [key, [...values]]
    )
  );
  for (const key of ['/*', 'next-server']) {
    const patterns =
      key === 'next-server'
        ? implementationPatterns.map((pattern) => root + '/' + pattern.slice(2))
        : implementationPatterns;
    excludes[key] = [...new Set([...(excludes[key] ?? []), ...patterns])];
    includes[key] = [
      ...new Set([
        ...(includes[key] ?? []),
        ...(key === 'next-server'
          ? assetPatterns.map((pattern) => root + '/' + pattern.slice(2))
          : assetPatterns),
      ]),
    ];
  }
  return {
    ...config,
    outputFileTracingExcludes: excludes,
    outputFileTracingIncludes: includes,
  };
}

/** The project docs root and its archive contain engineering receipts. */
export function isRootDocumentationReceipt(local: string): boolean {
  const parts = local.split('/');
  return (
    parts[0] === 'docs' &&
    local.endsWith('.json') &&
    (parts.length === 2 || (parts.length === 3 && parts[1] === 'archive'))
  );
}

/** Match only the declared project/build exclusions. Third-party files and emitted runtime code never qualify. */
export function isCompiledRuntimeExcludedPath(local: string): boolean {
  const parts = local.split('/');
  if (
    parts.some((part) => part === 'node_modules') ||
    local.startsWith('.next/') ||
    local.startsWith('../')
  )
    return false;
  if (['AGENTS.md', 'CLAUDE.md'].includes(parts.at(-1) ?? '')) return true;
  if (local.startsWith('docs/') && local.endsWith('.md')) return true;
  if (isRootDocumentationReceipt(local)) return true;
  if (
    local.endsWith('.json') &&
    ((parts.length === 3 &&
      parts[0] === 'scripts' &&
      parts[1] === 'test-fixtures') ||
      (parts[0] === 'src' && parts.at(-2) === '__tests__'))
  )
    return true;
  if (local.startsWith('drizzle/') || local === installerLayout) return true;
  if (
    [
      'indigo-source-manifest.json',
      'profile-verification.json',
      'bun.lock',
      'bun.lockb',
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
    ].includes(local)
  )
    return true;
  return (
    /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(local) &&
    (parts.length === 1 ||
      ['src', 'scripts', 'migration', 'i18n'].includes(parts[0] ?? ''))
  );
}
export interface CompiledRuntimeTracePolicyReceipt {
  readonly kind: 'compiled-runtime-trace-policy';
  readonly traces: readonly {
    path: string;
    originalSha256: string;
    sha256: string;
    removed: readonly string[];
    preservedReferences: number;
    privateRemoved?: readonly {
      readonly referenceSha256: string;
      readonly kind: 'volume-root' | 'volume-descendant';
    }[];
  }[];
  readonly removedReferences: number;
  readonly privateRemovedReferences?: number;
  readonly dependencyClosureVerified: false;
}
function canonicalDirectory(directory: string): string {
  if (!path.isAbsolute(directory) || directory.length > 4096)
    throw new Error('Compiled trace roots must be absolute');
  const root = path.resolve(directory),
    stat = lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    realpathSync(root) !== root
  )
    throw new Error('Compiled trace roots must be canonical directories');
  return root;
}
/** Next 16.2.1 joins Windows exclusion globs with backslashes. Apply only our already-declared project exclusions using portable relative paths; preserve every other edge. */
export function applyCompiledRuntimeTracePolicy(options: {
  projectRoot: string;
  distDirectory?: string;
  privateRuntimeStorage?: { privateStorageDirectory?: string };
}): CompiledRuntimeTracePolicyReceipt {
  const root = canonicalDirectory(options.projectRoot),
    distName = options.distDirectory ?? '.next',
    dist = path.resolve(root, distName),
    relative = path.relative(root, dist);
  if (
    path.isAbsolute(distName) ||
    relative === '' ||
    relative === '..' ||
    relative.startsWith('..' + path.sep)
  )
    throw new Error('Invalid compiled trace dist directory');
  canonicalDirectory(dist);
  const required = path.join(dist, 'required-server-files.json');
  const requiredStat = lstatSync(required);
  if (
    !requiredStat.isFile() ||
    requiredStat.isSymbolicLink() ||
    requiredStat.size > 32 * 1024 * 1024 ||
    realpathSync(required) !== required
  )
    throw new Error('Invalid compiled tracing configuration');
  const config = z
    .object({
      config: z.object({
        output: z.string().max(40).optional(),
        outputFileTracingRoot: z.string().max(4096).optional(),
        turbopack: z
          .object({ root: z.string().max(4096).optional() })
          .passthrough()
          .optional(),
        outputFileTracingExcludes: z.record(
          z.string().max(2048),
          z.array(z.string().max(4096)).max(4096)
        ),
      }),
    })
    .parse(JSON.parse(readFileSync(required, 'utf8')) as unknown).config;
  if (
    !implementationPatterns.every(
      (pattern) =>
        config.outputFileTracingExcludes['/*']?.includes(pattern) &&
        config.outputFileTracingExcludes['next-server']?.includes(
          literalPath(root) + '/' + pattern.slice(2)
        )
    )
  )
    throw new Error(
      'Compiled trace exclusions were not declared by this build'
    );
  const storage =
    options.privateRuntimeStorage === undefined
      ? undefined
      : z
          .object({ privateStorageDirectory: z.string().max(4096).optional() })
          .strict()
          .parse(options.privateRuntimeStorage);
  if (
    storage &&
    (config.output === 'standalone' ||
      existsSync(path.join(dist, 'standalone')))
  )
    throw new Error(
      'Private volume trace policy cannot follow standalone copies'
    );
  const classifyPrivate = storage
    ? createDeclaredPrivateRuntimeTraceClassifier(
        { projectRoot: root, ...storage },
        config
      )
    : undefined;
  const hash = (bytes: Buffer) =>
    createHash('sha256').update(bytes).digest('hex');
  const schema = z
    .object({
      version: z.literal(1),
      files: z.array(z.string().min(1).max(4096)).max(100000),
    })
    .strict();
  const traces: {
    path: string;
    originalSha256: string;
    sha256: string;
    removed: string[];
    preservedReferences: number;
    privateRemoved?: {
      referenceSha256: string;
      kind: 'volume-root' | 'volume-descendant';
    }[];
  }[] = [];
  let visited = 0,
    removedReferences = 0,
    totalReferences = 0,
    privateRemovedReferences = 0;
  function visit(directory: string, depth: number): void {
    if (depth > 128) throw new Error('Compiled trace ancestry limit exceeded');
    canonicalDirectory(directory);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (++visited > 50000)
        throw new Error('Compiled trace inventory limit exceeded');
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink())
        throw new Error('Redirected compiled trace entry');
      if (entry.isDirectory()) {
        if (!['cache', 'types', 'static', 'standalone'].includes(entry.name))
          visit(file, depth + 1);
        continue;
      }
      if (!entry.name.endsWith('.nft.json')) continue;
      const stat = lstatSync(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 32 * 1024 * 1024 ||
        realpathSync(file) !== file
      )
        throw new Error('Invalid compiled trace input');
      const original = readFileSync(file),
        trace = schema.parse(JSON.parse(original.toString('utf8')) as unknown),
        removed: string[] = [],
        privateRemoved: {
          referenceSha256: string;
          kind: 'volume-root' | 'volume-descendant';
        }[] = [];
      totalReferences += trace.files.length;
      if (totalReferences > 5000000)
        throw new Error('Compiled trace reference limit exceeded');
      const files = trace.files.filter((ref) => {
        const absolute = path.resolve(
            path.dirname(file),
            ref.split('\\').join('/')
          ),
          local = path.relative(root, absolute).split(path.sep).join('/');
        const privateKind = classifyPrivate?.(absolute);
        if (privateKind) {
          privateRemoved.push({
            referenceSha256: hash(Buffer.from(ref)),
            kind: privateKind,
          });
          return false;
        }
        if (
          !path.isAbsolute(local) &&
          local !== '' &&
          !local.startsWith('../') &&
          isCompiledRuntimeExcludedPath(local)
        ) {
          removed.push(ref);
          return false;
        }
        return true;
      });
      const changed = removed.length + privateRemoved.length;
      const next = changed
        ? Buffer.from(JSON.stringify({ version: trace.version, files }))
        : original;
      if (changed) {
        canonicalDirectory(root);
        canonicalDirectory(path.dirname(file));
        const before = lstatSync(file);
        if (
          before.isSymbolicLink() ||
          !before.isFile() ||
          before.ino !== stat.ino ||
          before.dev !== stat.dev ||
          hash(readFileSync(file)) !== hash(original)
        )
          throw new Error('Compiled trace changed during policy application');
        writeFileSync(file, next);
        if (hash(readFileSync(file)) !== hash(next))
          throw new Error('Compiled trace policy output mismatch');
      }
      removedReferences += changed;
      privateRemovedReferences += privateRemoved.length;
      traces.push({
        path: path.relative(root, file).split(path.sep).join('/'),
        originalSha256: hash(original),
        sha256: hash(next),
        removed,
        preservedReferences: files.length,
        ...(classifyPrivate ? { privateRemoved } : {}),
      });
    }
  }
  visit(dist, 0);
  if (!traces.length) throw new Error('Compiled build has no runtime traces');
  return Object.freeze({
    kind: 'compiled-runtime-trace-policy' as const,
    traces: Object.freeze(
      traces.map((trace) =>
        Object.freeze({
          ...trace,
          removed: Object.freeze(trace.removed),
          ...(trace.privateRemoved
            ? {
                privateRemoved: Object.freeze(
                  trace.privateRemoved.map((row) => Object.freeze(row))
                ),
              }
            : {}),
        })
      )
    ),
    removedReferences,
    ...(classifyPrivate ? { privateRemovedReferences } : {}),
    dependencyClosureVerified: false as const,
  });
}
