import { assertSnapshotPath } from './source-snapshot';
import { createHash } from 'node:crypto';
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
const fileSchema = z
  .object({
    path: z.string().min(1).max(2048),
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(128 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type RuntimeProjectionFile = z.infer<typeof fileSchema>;
export interface RuntimeProjectionRoot {
  readonly sourceDirectory: string;
  readonly artifactDirectory: string;
  readonly files: readonly RuntimeProjectionFile[];
  readonly directories?: readonly string[];
}
export interface RuntimeProjectionAlias {
  readonly sourcePath: string;
  readonly file: RuntimeProjectionFile;
}
export interface RuntimeTraceProjection {
  readonly sourceTracePath: string;
  readonly artifactTracePath: string;
  readonly originalSha256: string;
  readonly sha256: string;
  readonly traceBytes: Uint8Array;
  readonly mappings: readonly {
    readonly reference: string;
    readonly path: string;
    readonly directory: boolean;
  }[];
  readonly files: readonly RuntimeProjectionFile[];
  readonly directories: readonly string[];
}
const traceSchema = z
  .object({
    version: z.literal(1),
    files: z.array(z.string().min(1).max(4096)).max(100000),
  })
  .strict();
function absolute(value: string) {
  if (
    !isAbsolute(value) ||
    value !== resolve(value) ||
    /[\x00-\x1f]/.test(value)
  )
    throw new Error(
      'Projection source paths must be normalized absolute paths'
    );
  return value;
}
function local(prefix: string, value: string) {
  assertSnapshotPath(value);
  const target = prefix ? prefix + '/' + value : value;
  assertSnapshotPath(target);
  return target;
}
function inside(root: string, value: string) {
  const p = relative(root, value);
  return (
    p === '' || (!isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep))
  );
}
/** Only relocates exact, independently captured trace edges. Never discovers or recursively copies files. */
export function createRuntimeTraceProjector(input: {
  readonly roots: readonly RuntimeProjectionRoot[];
  readonly aliases?: readonly RuntimeProjectionAlias[];
}) {
  if (
    input.roots.length < 1 ||
    input.roots.length > 16 ||
    (input.aliases?.length ?? 0) > 128
  )
    throw new Error('Projection root limit exceeded');
  const sourcePaths = new Map<
      string,
      { file?: RuntimeProjectionFile; path: string; directory: boolean }
    >(),
    targets = new Map<string, { path: string; file?: RuntimeProjectionFile }>(),
    foldedSources = new Set<string>(),
    roots: string[] = [];
  let total = 0;
  function add(
    source: string,
    target: string,
    file?: RuntimeProjectionFile,
    alias = false
  ) {
    absolute(source);
    assertSnapshotPath(target);
    if (sourcePaths.size >= 100000 || foldedSources.has(source.toLowerCase()))
      throw new Error('Ambiguous or excessive projection inventory');
    const previous = targets.get(target.toLowerCase());
    if (
      previous &&
      !(
        alias &&
        previous.path === target &&
        previous.file &&
        file &&
        previous.file.bytes === file.bytes &&
        previous.file.sha256 === file.sha256
      )
    )
      throw new Error('Ambiguous projection destination');
    foldedSources.add(source.toLowerCase());
    sourcePaths.set(source, { file, path: target, directory: !file });
    targets.set(target.toLowerCase(), { path: target, file });
  }
  for (const root of input.roots) {
    const directory = absolute(root.sourceDirectory);
    if (root.artifactDirectory) assertSnapshotPath(root.artifactDirectory);
    if (
      roots.some(
        (other) => inside(other, directory) || inside(directory, other)
      )
    )
      throw new Error('Overlapping projection source roots');
    roots.push(directory);
    if (root.files.length > 100000 || (root.directories?.length ?? 0) > 10000)
      throw new Error('Projection inventory limit exceeded');
    for (const raw of root.files) {
      const f = fileSchema.parse(raw);
      if ((total += f.bytes) > 2 * 1024 * 1024 * 1024)
        throw new Error('Projection byte limit exceeded');
      const target = local(root.artifactDirectory, f.path);
      add(
        resolve(directory, f.path),
        target,
        Object.freeze({ ...f, path: target })
      );
    }
    for (const dir of root.directories ?? [])
      add(resolve(directory, dir), local(root.artifactDirectory, dir));
  }
  for (const alias of input.aliases ?? []) {
    const f = fileSchema.parse(alias.file);
    assertSnapshotPath(f.path);
    add(alias.sourcePath, f.path, Object.freeze({ ...f }), true);
  }
  return Object.freeze({
    project(input: {
      readonly sourceTracePath: string;
      readonly artifactTracePath: string;
      readonly traceBytes: Uint8Array;
      readonly traceSha256: string;
      readonly warnings?: readonly string[];
    }): RuntimeTraceProjection {
      const source = absolute(input.sourceTracePath);
      assertSnapshotPath(input.artifactTracePath);
      if (!input.artifactTracePath.endsWith('.nft.json'))
        throw new Error('Projection output must be an NFT trace');
      if (
        input.traceBytes.byteLength > 32 * 1024 * 1024 ||
        sha(input.traceBytes) !== input.traceSha256
      )
        throw new Error('Projection trace hash or size mismatch');
      if (input.warnings?.length)
        throw new Error('Warned runtime trace cannot be projected as closure');
      const trace = traceSchema.parse(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(input.traceBytes)
        )
      );
      const files = new Map<string, RuntimeProjectionFile>(),
        directories = new Set<string>();
      const mappings = trace.files.map((reference) => {
        const ref = reference.replaceAll('\\', '/');
        if (isAbsolute(ref) || /^[a-zA-Z]:|[\x00-\x1f]/.test(ref))
          throw new Error('Unsafe projection trace reference');
        const target = sourcePaths.get(resolve(source, '..', ref));
        if (!target)
          throw new Error('Uncaptured runtime trace reference: ' + reference);
        if (target.file) files.set(target.path, target.file);
        else directories.add(target.path);
        return Object.freeze({
          reference,
          path: target.path,
          directory: target.directory,
        });
      });
      const bytes = Buffer.from(
        JSON.stringify({
          version: 1,
          files: mappings.map((item) =>
            posix.relative(posix.dirname(input.artifactTracePath), item.path)
          ),
        })
      );
      return Object.freeze({
        sourceTracePath: source,
        artifactTracePath: input.artifactTracePath,
        originalSha256: input.traceSha256,
        sha256: sha(bytes),
        traceBytes: Uint8Array.from(bytes),
        mappings: Object.freeze(mappings),
        files: Object.freeze([...files.values()]),
        directories: Object.freeze([...directories]),
      });
    },
  });
}
