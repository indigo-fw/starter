import { isDependencyNoticeFilename } from './dependency-notices';
import { assertSnapshotPath, isModuleMailPath } from './source-snapshot';
import { createHash } from 'node:crypto';
import {
  type Stats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const sha = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
const moduleId = z
  .string()
  .max(80)
  .regex(/^core-[a-z0-9]+(?:-[a-z0-9]+)*$/);
const relativePath = z.string().min(1).max(2048);
const policySchema = z
  .object({
    formatVersion: z.literal(1),
    profile: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    sourceRevision: z.string().regex(/^[a-f0-9]{40,64}$/),
    sourceManifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    modules: z.array(moduleId).min(1).max(128),
    omittedModules: z.array(moduleId).max(128),
    omittedProjectFiles: z.array(relativePath).max(16384),
    forbiddenPackages: z
      .array(
        z
          .string()
          .max(214)
          .regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/)
      )
      .max(256),
    appDirectory: relativePath,
    distDirectory: relativePath,
    entrypoints: z.array(relativePath).min(1).max(32),
  })
  .strict();
export type RuntimeArtifactPolicy = z.infer<typeof policySchema>;
const fileSchema = z
  .object({
    path: relativePath,
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(128 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const manifestSchema = z
  .object({
    formatVersion: z.literal(1),
    kind: z.literal('next-runtime-artifact'),
    policySha256: z.string().regex(/^[a-f0-9]{64}$/),
    nextBuildId: z.string().min(1).max(256),
    files: z.array(fileSchema).min(1).max(100000),
    traceDirectories: z.array(relativePath).max(100000).optional(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type RuntimeArtifactManifest = z.infer<typeof manifestSchema>;
const traceSchema = z
  .object({
    version: z.literal(1),
    files: z.array(z.string().min(1).max(4096)).max(100000),
  })
  .strict();
const requiredSchema = z
  .object({
    version: z.literal(1),
    config: z.object({ distDir: relativePath }).passthrough(),
    files: z.array(relativePath).min(1).max(100000),
  })
  .passthrough();
const appPathsSchema = z
  .record(z.string().min(1).max(2048), relativePath)
  .refine((x) => Object.keys(x).length <= 20000);
const assetList = z.array(relativePath).max(100000);
const assetGroups = z
  .record(z.string().max(2048), assetList)
  .refine((x) => Object.keys(x).length <= 20000);
const buildManifestSchema = z
  .object({
    devFiles: assetList,
    polyfillFiles: assetList,
    lowPriorityFiles: assetList,
    rootMainFiles: assetList,
    rootMainFilesTree: assetGroups,
    pages: assetGroups,
  })
  .passthrough();
const clientReferencesSchema = z
  .object({
    clientModules: z
      .record(
        z.string().max(8192),
        z.object({ chunks: assetList }).passthrough()
      )
      .refine((x) => Object.keys(x).length <= 50000),
    entryCSSFiles: z
      .record(
        z.string().max(8192),
        z
          .array(
            z.object({ path: relativePath, inlined: z.boolean() }).passthrough()
          )
          .max(20000)
      )
      .refine((x) => Object.keys(x).length <= 20000),
    entryJSFiles: assetGroups.optional(),
  })
  .passthrough();

const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_TEXT_BYTES = 32 * 1024 * 1024;
function fail(message: string, path?: string): never {
  throw new Error(message + (path ? ': ' + path : ''));
}
function unique(values: readonly string[]) {
  if (new Set(values.map((x) => x.toLowerCase())).size !== values.length)
    fail('Duplicate artifact policy entry');
}
export function parseRuntimeArtifactPolicy(
  raw: unknown
): RuntimeArtifactPolicy {
  const p = policySchema.parse(raw);
  for (const list of [
    p.modules,
    p.omittedModules,
    p.omittedProjectFiles,
    p.forbiddenPackages,
    p.entrypoints,
  ])
    unique(list);
  if (p.modules.some((x) => p.omittedModules.includes(x)))
    fail('Artifact module selection overlaps omissions');
  for (const file of [
    ...p.omittedProjectFiles,
    ...p.entrypoints,
    p.distDirectory,
  ])
    assertSnapshotPath(file);
  if (p.appDirectory !== '.') assertSnapshotPath(p.appDirectory);
  if (
    p.omittedProjectFiles.some(
      (x) => !x.startsWith('src/') && !isModuleMailPath(x)
    )
  )
    fail(
      'Omitted project paths must start with src/ or name a module email template'
    );
  return p;
}
function contained(root: string, target: string) {
  const r = relative(root, target);
  if (r === '..' || r.startsWith('..' + sep) || isAbsolute(r))
    fail('Artifact path escapes its root');
}
function fingerprint(s: Stats) {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode].join(':');
}
interface Entry {
  path: string;
  bytes: number;
  stamp: string;
}
function tree(root: string): Entry[] {
  const result: Entry[] = [],
    seen = new Set<string>();
  let bytes = 0,
    entries = 0;
  const visit = (folder: string, prefix: string, depth: number) => {
    if (depth > 128) fail('Artifact directory depth limit exceeded');
    for (const name of readdirSync(folder).sort()) {
      if (++entries > 100000) fail('Artifact entry limit exceeded');
      const p = prefix ? prefix + '/' + name : name;
      assertSnapshotPath(p);
      if (seen.has(p.toLowerCase()))
        fail('Artifact contains case-colliding paths', p);
      seen.add(p.toLowerCase());
      const abs = join(root, p),
        s = lstatSync(abs);
      if (s.isSymbolicLink()) fail('Artifact symlink refused', p);
      contained(root, realpathSync(abs));
      if (s.isDirectory()) {
        visit(abs, p, depth + 1);
        continue;
      }
      if (!s.isFile()) fail('Artifact entry is not a regular file', p);
      if (s.size > 128 * 1024 * 1024 || (bytes += s.size) > MAX_BYTES)
        fail('Artifact byte limit exceeded', p);
      result.push({ path: p, bytes: s.size, stamp: fingerprint(s) });
    }
  };
  visit(root, '', 0);
  return result.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
}
function bytes(root: string, file: Entry): Buffer {
  const p = join(root, file.path);
  contained(root, realpathSync(p));
  const fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (fingerprint(fstatSync(fd)) !== file.stamp)
      fail('Artifact changed during inspection', file.path);
    const data = readFileSync(fd);
    if (
      fingerprint(fstatSync(fd)) !== file.stamp ||
      fingerprint(lstatSync(p)) !== file.stamp
    )
      fail('Artifact changed during inspection', file.path);
    return data;
  } finally {
    closeSync(fd);
  }
}
function jsonBuffer(data: Buffer, path: string): unknown {
  if (data.length > MAX_TEXT_BYTES) fail('Artifact JSON limit exceeded', path);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    fail('Invalid artifact JSON', path);
  }
}
function artifactRelativePath(raw: string): string {
  const p = raw.replaceAll('\\', '/');
  assertSnapshotPath(p);
  return p;
}
function tracePath(from: string, raw: string): string {
  const file = raw.replaceAll('\\', '/');
  if (isAbsolute(file) || /^[a-zA-Z]:|[\x00-\x1f]/.test(file))
    fail('Unsafe artifact trace path', from);
  return artifactRelativePath(
    posix.normalize(posix.join(posix.dirname(from), file))
  );
}
function normalized(value: string) {
  return value.replaceAll('\\/', '/').replaceAll('\\', '/');
}
function regexEscape(value: string) {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
}
/** Static, bounded audit. Never execute configuration or application code. */
export function inspectRuntimeArtifact(
  artifactDirectory: string,
  rawPolicy: unknown
): RuntimeArtifactManifest {
  const policy = parseRuntimeArtifactPolicy(rawPolicy),
    absolute = resolve(artifactDirectory),
    rootStat = lstatSync(absolute);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    fail('Artifact root must be a regular directory');
  const root = realpathSync(absolute),
    files = tree(root),
    byPath = new Map(files.map((x) => [x.path, x]));
  const app = policy.appDirectory === '.' ? '' : policy.appDirectory;
  const appPath = (p: string) => (app ? app + '/' + p : p);
  const dist = appPath(policy.distDirectory),
    server = dist + '/server',
    publicRoot = appPath('public') + '/';
  const omittedPaths = new Set(
    policy.omittedProjectFiles.map((x) => x.toLowerCase())
  );
  const omittedRoutePaths = new Set(
    policy.omittedProjectFiles
      .filter((x) => x.startsWith('src/app/'))
      .map((x) => x.replace(/\.(?:tsx?|jsx?)$/, '').toLowerCase())
  );
  const omitted = policy.omittedModules.length
    ? new RegExp(
        '(?:^|[^a-zA-Z0-9_-])(?:src/)?(' +
          policy.omittedModules.map(regexEscape).join('|') +
          ')/',
        'i'
      )
    : null;
  const packages = policy.forbiddenPackages.length
    ? new RegExp(
        '(?:^|/)node_modules/(?:' +
          policy.forbiddenPackages.map(regexEscape).join('|') +
          ')(?:/|$)',
        'i'
      )
    : null;
  const boundary = (p: string) => {
    const n = normalized(p),
      lower = n.toLowerCase().split(/[?#]/)[0] ?? '';
    if (omitted?.test(n)) fail('Omitted module path detected', p);
    if (omittedPaths.has(lower)) fail('Omitted project file detected', p);
    const mail = lower.lastIndexOf('/emails/');
    if (mail >= 0 && omittedPaths.has(lower.slice(mail + 1)))
      fail('Omitted project file detected', p);
    for (
      let at = lower.indexOf('/src/');
      at >= 0;
      at = lower.indexOf('/src/', at + 1)
    )
      if (omittedPaths.has(lower.slice(at + 1)))
        fail('Omitted project file detected', p);
    if (packages?.test(n)) fail('Forbidden runtime package detected', p);
  };
  const requireFile = (p: string) => {
    assertSnapshotPath(p);
    const found = byPath.get(p);
    if (!found) fail('Required artifact file missing', p);
    boundary(p);
    return found;
  };
  const json = (p: string) => jsonBuffer(bytes(root, requireFile(p)), p);
  requireFile(appPath('package.json'));
  for (const p of policy.entrypoints) requireFile(appPath(p));
  const idFile = requireFile(dist + '/BUILD_ID');
  if (idFile.bytes > 1024) fail('Invalid Next build identity');
  const nextBuildId = bytes(root, idFile).toString('utf8').trim();
  if (!/^[a-zA-Z0-9_-]{1,256}$/.test(nextBuildId))
    fail('Invalid Next build identity');
  const required = requiredSchema.parse(
    json(dist + '/required-server-files.json')
  );
  if (artifactRelativePath(required.config.distDir) !== policy.distDirectory)
    fail('Production dist directory does not match policy');
  for (const p of required.files) requireFile(appPath(artifactRelativePath(p)));
  const clientAsset = (raw: string) => {
    const normalizedPath = artifactRelativePath(raw);
    let p: string;
    try {
      // Next serializes dynamic route segments as URL-encoded browser asset names.
      p = normalizedPath
        .split('/')
        .map((segment) => {
          const decoded = decodeURIComponent(segment);
          if (/[\\/]/.test(decoded))
            fail('Encoded browser asset separator refused');
          return decoded;
        })
        .join('/');
    } catch {
      fail('Invalid encoded browser asset path', raw);
    }
    assertSnapshotPath(p);
    if (!p.startsWith('static/')) fail('Invalid browser asset path');
    requireFile(dist + '/' + p);
  };
  const build = buildManifestSchema.parse(json(dist + '/build-manifest.json'));
  if (build.devFiles.length)
    fail('Development bootstrap files in production artifact');
  for (const p of [
    ...build.devFiles,
    ...build.polyfillFiles,
    ...build.lowPriorityFiles,
    ...build.rootMainFiles,
    ...Object.values(build.rootMainFilesTree).flat(),
    ...Object.values(build.pages).flat(),
  ])
    clientAsset(p);
  const appPaths = appPathsSchema.parse(
    json(server + '/app-paths-manifest.json')
  );
  for (const [route, p] of Object.entries(appPaths)) {
    if (!route.startsWith('/') || /[\\\x00-\x1f]/.test(route))
      fail('Invalid app route identity');
    assertSnapshotPath(route.slice(1));
    if (omittedRoutePaths.has(('src/app/' + route.slice(1)).toLowerCase()))
      fail('Omitted app route detected', route);
    requireFile(server + '/' + artifactRelativePath(p));
  }
  let traceCount = 0,
    traceReferences = 0;
  const traceDirectories = new Map<string, string>();
  const traced = new Set<string>(),
    inventory: RuntimeArtifactManifest['files'] = [];
  for (const file of files) {
    boundary(file.path);
    const lower = file.path.toLowerCase(),
      segments = lower.split('/');
    if (
      segments.some(
        (x) =>
          x.startsWith('.env') ||
          [
            '.aws',
            '.ssh',
            '.agents',
            '.codex',
            '.claude',
            '.mcp.json',
            '.private-storage',
            'private-storage',
            '.runtime-artifact-incomplete',
          ].includes(x)
      ) ||
      lower.startsWith(dist.toLowerCase() + '/cache/') ||
      lower.startsWith(dist.toLowerCase() + '/dev/') ||
      lower.startsWith(dist.toLowerCase() + '/static/development/') ||
      lower.startsWith(appPath('public/uploads').toLowerCase() + '/') ||
      lower.startsWith(appPath('uploads').toLowerCase() + '/')
    )
      fail('Private/build-only artifact path refused', file.path);
    if (/\.(?:zip|tgz|tar|gz|bz2|7z)$/.test(lower))
      fail('Nested artifact archive refused', file.path);
    const data = bytes(root, file),
      isPublic =
        file.path.startsWith(dist + '/static/') ||
        file.path.startsWith(publicRoot);
    if (isPublic && /\.(?:map|ts|tsx|md|mdx|sql|po)$/.test(lower))
      fail('Public source/debug artifact refused', file.path);
    if (
      file.path.startsWith(server + '/') &&
      file.path.endsWith('_client-reference-manifest.js')
    ) {
      if (data.length > MAX_TEXT_BYTES)
        fail('Client reference manifest limit exceeded', file.path);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
      const assignment =
        /^globalThis\.__RSC_MANIFEST=\(globalThis\.__RSC_MANIFEST\|\|\{\}\);globalThis\.__RSC_MANIFEST\[("(?:[^"\\]|\\.)*")\]=(\{[\s\S]*\});\s*$/.exec(
          text
        );
      const payload = assignment?.[2];
      if (!payload) fail('Unknown client reference manifest format', file.path);
      const refs = clientReferencesSchema.parse(
        jsonBuffer(Buffer.from(payload), file.path)
      );
      for (const [source, item] of Object.entries(refs.clientModules)) {
        boundary(source);
        if (item.chunks.length % 2 !== 0)
          fail('Invalid browser chunk pairs', file.path);
        for (let i = 1; i < item.chunks.length; i += 2) {
          const chunk = item.chunks[i];
          if (!chunk) fail('Invalid browser chunk pair', file.path);
          clientAsset(chunk);
        }
      }
      for (const group of Object.values(refs.entryCSSFiles))
        for (const item of group) clientAsset(item.path);
      for (const group of Object.values(refs.entryJSFiles ?? {}))
        for (const item of group) clientAsset(item);
    }
    if (file.path.endsWith('.nft.json')) {
      const trace = traceSchema.parse(jsonBuffer(data, file.path));
      traceCount++;
      for (const ref of trace.files) {
        if (++traceReferences > 5000000)
          fail('Artifact trace reference limit exceeded');
        const p = tracePath(file.path, ref);
        if (byPath.has(p)) {
          requireFile(p);
          traced.add(p);
        } else {
          boundary(p);
          boundary(p + '/');
          const lower = p.toLowerCase(),
            parts = lower.split('/');
          if (
            parts.some(
              (part) =>
                part.startsWith('.env') ||
                [
                  '.aws',
                  '.ssh',
                  '.agents',
                  '.codex',
                  '.claude',
                  '.mcp.json',
                  '.private-storage',
                  'private-storage',
                  '.runtime-artifact-incomplete',
                ].includes(part)
            ) ||
            [
              appPath('uploads'),
              appPath('public/uploads'),
              dist + '/cache',
              dist + '/dev',
              dist + '/static/development',
            ].some(
              (prefix) =>
                lower === prefix.toLowerCase() ||
                lower.startsWith(prefix.toLowerCase() + '/')
            )
          )
            fail('Private/build-only trace directory refused', p);
          const absolute = join(root, p);
          let stat: Stats;
          try {
            stat = lstatSync(absolute);
          } catch (error) {
            if (
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              ['ENOENT', 'ENOTDIR'].includes(String(error.code))
            )
              fail('Required artifact file missing', p);
            throw error;
          }

          if (
            !stat.isDirectory() ||
            stat.isSymbolicLink() ||
            realpathSync(absolute) !== absolute
          )
            fail('Invalid runtime trace directory', p);
          traceDirectories.set(p, fingerprint(stat));
        }
      }
    }
    if (/\.(?:[cm]?js|json|map|html|txt|css|ts|tsx|md|mdx|sql)$/.test(lower)) {
      if (data.length > MAX_TEXT_BYTES)
        fail('Artifact text limit exceeded', file.path);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(data);
      } catch {
        fail('Invalid UTF-8 artifact text', file.path);
      }
      if (omitted?.test(normalized(text)))
        fail('Omitted module marker detected', file.path);
      if (
        isPublic &&
        /(?:^|[\n;])\s*(?:\/\/[#@]|\/\*[#@])\s*sourceMappingURL\s*=\s*\S+/m.test(
          text
        )
      )
        fail('Public source-map reference refused', file.path);
      if (lower.endsWith('.map')) {
        const map = z
          .object({
            sourceRoot: z.string().max(4096).optional(),
            sources: z.array(z.string().max(4096)).max(100000),
          })
          .passthrough()
          .parse(jsonBuffer(data, file.path));
        for (const s of map.sources) boundary((map.sourceRoot ?? '') + '/' + s);
      }
    }
    inventory.push({ path: file.path, bytes: file.bytes, sha256: sha(data) });
  }
  if (traceCount === 0) fail('Artifact has no runtime file traces');
  for (const file of files)
    if (
      file.path.includes('node_modules/') &&
      !traced.has(file.path) &&
      !(
        isDependencyNoticeFilename(posix.basename(file.path)) &&
        byPath.has(posix.join(posix.dirname(file.path), 'package.json'))
      )
    )
      fail('Untraced runtime dependency file', file.path);
  for (const [directory, stamp] of traceDirectories) {
    const absolute = join(root, directory),
      stat = lstatSync(absolute);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      realpathSync(absolute) !== absolute ||
      fingerprint(stat) !== stamp
    )
      fail('Runtime trace directory changed', directory);
  }
  const after = tree(root);
  if (JSON.stringify(after) !== JSON.stringify(files))
    fail('Artifact changed during inspection');
  const result = {
    formatVersion: 1 as const,
    kind: 'next-runtime-artifact' as const,
    policySha256: sha(JSON.stringify(policy)),
    nextBuildId,
    files: inventory,
    ...(traceDirectories.size
      ? { traceDirectories: [...traceDirectories.keys()].sort() }
      : {}),
  };
  return { ...result, digest: sha(JSON.stringify(result)) };
}
export function verifyRuntimeArtifactManifest(
  artifactDirectory: string,
  policy: unknown,
  expected: unknown
): RuntimeArtifactManifest {
  const prior = manifestSchema.parse(expected),
    current = inspectRuntimeArtifact(artifactDirectory, policy);
  if (JSON.stringify(prior) !== JSON.stringify(current))
    fail('Artifact manifest does not match current files or policy');
  return current;
}
