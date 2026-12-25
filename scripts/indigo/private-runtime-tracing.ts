import {
  type VerifiedNativeTraceDependencies,
  verifyNativeTraceDependencyLink,
} from './native-trace-dependencies';
import type { NextConfig } from 'next';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

function unavailable(): never {
  throw new Error(
    'Private runtime storage cannot overlap the application source root'
  );
}
function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith('..' + path.sep) &&
      !path.isAbsolute(relative))
  );
}
function canonicalDirectory(value: string): string {
  let cursor = path.resolve(value);
  for (let depth = 0; depth < 128; depth++) {
    try {
      const actual = realpathSync(cursor);
      if (!statSync(actual).isDirectory())
        throw new Error('Runtime storage path is not a directory');
      return path.resolve(actual, path.relative(cursor, value));
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      cursor = parent;
    }
  }
  throw new Error('Runtime storage path ancestry exceeds limit');
}
function globPath(value: string): string {
  return value
    .split(path.sep)
    .join('/')
    .replace(/([*?{}()[\]!+@])/g, '[$1]');
}
/** Runtime data is never a build input. Preserve all operator includes/excludes and inspect both logical and resolved volume paths. */
export interface PrivateRuntimeTracingOptions {
  projectRoot: string;
  privateStorageDirectory?: string;
}
function runtimeDirectories(options: PrivateRuntimeTracingOptions) {
  if (
    typeof options.projectRoot !== 'string' ||
    !path.isAbsolute(options.projectRoot) ||
    options.projectRoot.length > 4096
  )
    throw new Error('An absolute application root is required');
  if (
    options.privateStorageDirectory !== undefined &&
    (typeof options.privateStorageDirectory !== 'string' ||
      !options.privateStorageDirectory.trim() ||
      options.privateStorageDirectory.length > 4096)
  )
    throw new Error('A valid runtime storage directory is required');
  const root = path.resolve(options.projectRoot),
    canonicalRoot = realpathSync(root);
  if (!statSync(canonicalRoot).isDirectory())
    throw new Error('Application root is not a directory');
  const directories = [
    path.resolve(root, '.private-storage'),
    path.resolve(root, '.agent-tmp'),
    path.resolve(root, 'uploads'),
    path.resolve(root, 'public/uploads'),
    ...(options.privateStorageDirectory === undefined
      ? []
      : [path.resolve(root, options.privateStorageDirectory)]),
  ];

  const resolved = new Set<string>();
  for (const directory of directories) {
    const canonical = canonicalDirectory(directory);
    if (within(directory, root) || within(canonical, canonicalRoot))
      unavailable();
    resolved.add(directory);
    resolved.add(canonical);
  }
  return { root, directories: [...resolved] };
}
export function withPrivateRuntimeTracing(
  config: NextConfig,
  options: PrivateRuntimeTracingOptions
): NextConfig {
  const { root, directories } = runtimeDirectories(options);
  const routePatterns = new Set<string>(),
    serverPatterns = new Set<string>();
  const tracingRoot = path.resolve(
    root,
    config.outputFileTracingRoot ?? config.turbopack?.root ?? root
  );
  if (!within(tracingRoot, root))
    throw new Error('Tracing root must contain the application root');
  const literalRoot = /[*?{}()[\]!+@]/.test(root);
  if (literalRoot && tracingRoot === root)
    throw new Error(
      'Literal glob application paths require an explicit parent tracing root'
    );
  for (const directory of directories) {
    if (within(tracingRoot, directory)) {
      const relative = literalRoot
        ? path.join(
            path.relative(root, tracingRoot),
            path.relative(tracingRoot, directory)
          )
        : path.relative(root, directory);
      if (!relative) unavailable();
      const normalized = globPath(relative);
      const route = (normalized.startsWith('../') ? '' : './') + normalized;
      // Webpack may retain stat/readdir references to the volume root itself.
      routePatterns.add(route + '/**');
    }
    serverPatterns.add(globPath(directory) + '/**');
  }
  const excludes = Object.fromEntries(
    Object.entries(config.outputFileTracingExcludes ?? {}).map(
      ([key, values]) => [key, [...values]]
    )
  );
  // Next traces its own process bootstrap separately from route traces.
  for (const [key, patterns] of [
    ['/*', routePatterns],
    ['next-server', serverPatterns],
  ] as const)
    excludes[key] = [...new Set([...(excludes[key] ?? []), ...patterns])];
  return { ...config, outputFileTracingExcludes: excludes };
}

export interface RuntimeStorageTraceAudit {
  readonly traceFiles: number;
  readonly privateInputReferences: 0;
  readonly verifiedDependencyLinks: readonly {
    readonly name: string;
    readonly alias: string;
    readonly manifestSha256: string;
  }[];
}

/** Apply only volume exclusions already declared in this build, without reading file bodies. */
export function createDeclaredPrivateRuntimeTraceClassifier(
  options: PrivateRuntimeTracingOptions,
  config: Pick<
    NextConfig,
    'outputFileTracingRoot' | 'outputFileTracingExcludes' | 'turbopack'
  >
): (candidate: string) => 'volume-root' | 'volume-descendant' | null {
  const { root, directories } = runtimeDirectories(options);
  const expected = withPrivateRuntimeTracing(
    {
      outputFileTracingRoot: config.outputFileTracingRoot,
      turbopack: config.turbopack,
    },
    options
  ).outputFileTracingExcludes;
  for (const key of ['/*', 'next-server'])
    if (
      !expected?.[key]?.every((pattern) =>
        config.outputFileTracingExcludes?.[key]?.includes(pattern)
      )
    )
      throw new Error(
        'Private volume exclusions were not declared by this build'
      );
  for (const name of [
    'src',
    'scripts',
    'migration',
    'i18n',
    'node_modules',
    '.next',
    'drizzle',
  ]) {
    const logical = path.join(root, name),
      canonical = canonicalDirectory(logical);
    if (
      directories.some((directory) =>
        [logical, canonical].some(
          (protectedRoot) =>
            within(directory, protectedRoot) || within(protectedRoot, directory)
        )
      )
    )
      throw new Error(
        'Private volume policy overlaps source, dependency or build directories'
      );
  }
  return (candidate) => {
    if (!path.isAbsolute(candidate) || candidate.length > 8192)
      throw new Error('Absolute bounded trace reference required');
    const resolved = path.resolve(candidate);
    // Undeclared aliases must remain visible to the independent refusal audit.
    if (!directories.some((directory) => within(directory, resolved)))
      return null;
    let actual: string;
    try {
      actual = realpathSync(resolved);
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
      actual = resolved;
    }
    if (!directories.some((directory) => within(directory, actual)))
      throw new Error(
        'Private runtime trace reference escaped its declared volume'
      );
    if (directories.includes(resolved) || directories.includes(actual))
      return 'volume-root';
    return 'volume-descendant';
  };
}
const nativeTraceSchema = z
  .object({
    version: z.literal(1),
    files: z.array(z.string().min(1).max(4096)).max(100000),
  })
  .passthrough();
/** Inspect emitted metadata only. Never read customer file bodies or accept a clean warning count as exclusion proof. */
export function assertNoRuntimeStorageTraces(
  options: PrivateRuntimeTracingOptions,
  dependencyProof?: VerifiedNativeTraceDependencies
): RuntimeStorageTraceAudit {
  const { root, directories } = runtimeDirectories(options),
    dist = path.join(root, '.next');
  if (
    lstatSync(dist).isSymbolicLink() ||
    realpathSync(dist) !== path.resolve(dist)
  )
    throw new Error('Redirected production trace directory');
  let visited = 0,
    traceFiles = 0;
  // Routes repeat the same dependencies. Never share results between audits.
  const verifiedPaths = new Set<string>();
  const verifiedDependencyLinks: {
    name: string;
    alias: string;
    manifestSha256: string;
  }[] = [];
  const inspect = (folder: string, depth: number) => {
    if (depth > 128) throw new Error('Production trace ancestry exceeds limit');
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (++visited > 50000)
        throw new Error('Production trace inventory exceeds limit');
      const file = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) {
        const actual = realpathSync(file);
        if (directories.some((directory) => within(directory, actual)))
          throw new Error(
            'Runtime storage file appears in native production trace'
          );
        const relativePath = path.relative(dist, file);
        const verified = dependencyProof
          ? verifyNativeTraceDependencyLink(dependencyProof, {
              projectRoot: root,
              relativePath,
              target: actual,
            })
          : null;
        if (!verified)
          throw new Error(
            'Redirected production trace entry: ' + relativePath.slice(0, 256)
          );
        verifiedDependencyLinks.push(
          Object.freeze({
            ...verified,
            alias: relativePath.split(path.sep).join('/'),
          })
        );
        continue;
      }
      if (entry.isDirectory()) {
        if (!['cache', 'types', 'static', 'standalone'].includes(entry.name))
          inspect(file, depth + 1);
      } else if (entry.name.endsWith('.nft.json')) {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > 32 * 1024 * 1024)
          throw new Error('Invalid native production trace');
        const trace = nativeTraceSchema.parse(
          JSON.parse(readFileSync(file, 'utf8'))
        );
        traceFiles++;
        for (const reference of trace.files) {
          if (reference.includes('\0'))
            throw new Error('Invalid native production trace path');
          const resolved = path.resolve(path.dirname(file), reference);
          if (verifiedPaths.has(resolved)) continue;
          let actual: string;
          try {
            actual = realpathSync(resolved);
          } catch (error) {
            if (
              typeof error !== 'object' ||
              error === null ||
              !('code' in error) ||
              error.code !== 'ENOENT'
            )
              throw error;
            // A missing path may appear later. Do not cache it.
            actual = '';
          }
          if (
            directories.some(
              (directory) =>
                within(directory, resolved) ||
                (actual !== '' && within(directory, actual))
            )
          )
            throw new Error(
              'Runtime storage file appears in native production trace (' +
                path.relative(dist, file).split(path.sep).join('/') +
                ': ' +
                (directories.includes(resolved) || directories.includes(actual)
                  ? 'volume root'
                  : 'volume descendant') +
                ')'
            );
          if (actual && verifiedPaths.size < 50000) verifiedPaths.add(resolved);
        }
      }
    }
  };
  inspect(dist, 0);
  if (traceFiles === 0) throw new Error('Native production traces are missing');
  return Object.freeze({
    traceFiles,
    privateInputReferences: 0,
    verifiedDependencyLinks: Object.freeze(
      verifiedDependencyLinks.sort((a, b) => a.alias.localeCompare(b.alias))
    ),
  });
}
