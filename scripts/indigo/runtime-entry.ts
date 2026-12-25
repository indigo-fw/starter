import { emittedRuntimeImports } from './emitted-runtime-imports';
import type { ResolvedSourceProfile } from './module-profile';
import { MAX_RUNTIME_ENTRY_OUTPUTS } from './runtime-entry-limits';
import { assertSnapshotPath } from './source-snapshot';
import type { BuildConfig, Loader } from 'bun';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { z } from 'zod';

const sha = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');
const maxBytes = 128 * 1024 * 1024;
export { MAX_RUNTIME_ENTRY_OUTPUTS };
const metadataSchema = z
  .object({
    inputs: z
      .record(
        z.string().min(1).max(4096),
        z
          .object({
            bytes: z.number().int().nonnegative().max(maxBytes),
            imports: z
              .array(
                z
                  .object({
                    path: z.string().min(1).max(4096),
                    external: z.boolean().optional(),
                  })
                  .passthrough()
              )
              .max(20000),
          })
          .passthrough()
      )
      .refine((x) => Object.keys(x).length <= 20000),
    outputs: z
      .record(
        z.string().min(1).max(4096),
        z
          .object({
            bytes: z.number().int().positive().max(maxBytes),
            imports: z
              .array(
                z.object({ path: z.string().min(1).max(4096) }).passthrough()
              )
              .max(20000),
            inputs: z.record(
              z.string().min(1).max(4096),
              z
                .object({
                  bytesInOutput: z.number().int().nonnegative().max(maxBytes),
                })
                .passthrough()
            ),
            entryPoint: z.string().min(1).max(4096).optional(),
          })
          .passthrough()
      )
      .refine(
        (x) =>
          Object.keys(x).length >= 1 &&
          Object.keys(x).length <= MAX_RUNTIME_ENTRY_OUTPUTS
      ),
  })
  .passthrough();

export type RuntimeEntrySource = 'server.ts' | 'src/scripts/migrate.ts';
/** Only reviewed server and migration entries may use the retained compiler. */
export function runtimeEntrySource(value: unknown): RuntimeEntrySource {
  if (value === undefined || value === 'server.ts') return 'server.ts';
  if (value === 'src/scripts/migrate.ts') return value;
  throw new Error('Runtime entry must be the server or the migration runner');
}
export interface RuntimeEntryReport {
  formatVersion: 1;
  kind: 'runtime-entry-compile-verification-only';
  profile: string;
  entrypoint: RuntimeEntrySource;
  target: 'bun';
  splitChunks: boolean;
  sourceSha256: string;
  inputs: {
    path: string;
    bytes: number;
    sha256: string;
    compilerBytes: number;
    compilerSha256: string;
  }[];
  outputs: { path: string; bytes: number; sha256: string }[];
  discardedCompilerFacades: {
    path: string;
    bytes: number;
    sha256: string;
    compiler: 'bun-1.4.4';
    reason: 'unreachable-empty-reexport';
  }[];
  externalImports: string[];
  externalImportSites: {
    from: string;
    specifier: string;
    kind: 'import' | 'dynamic-import' | 'require' | 'require-resolve';
    occurrences: number;
  }[];
  outputImports: { from: string; to: string; specifier: string }[];
  compilerByteAdjustments: {
    path: string;
    compiler: 'bun-1.3.8';
    metadataBytes: number;
    emittedBytes: number;
    chunkSpecifierBytes: number;
  }[];
  runtimeStarted: false;
  dependencyClosureVerified: false;
  deployableArtifact: false;
}

function projectPath(root: string, input: string): string {
  const absolute = resolve(root, input.replaceAll('\\', '/'));
  const local = relative(root, absolute).split(sep).join('/');
  if (!local || local.startsWith('../') || isAbsolute(local))
    throw new Error('Runtime entry compiler input escaped the snapshot');
  assertSnapshotPath(local);
  if (local === 'node_modules' || local.startsWith('node_modules/'))
    throw new Error('Runtime entry unexpectedly bundled a package');
  return local;
}
function ownedPath(profile: ResolvedSourceProfile, local: string): void {
  if (
    profile.omittedModules.some(
      (id) => local === 'src/' + id || local.startsWith('src/' + id + '/')
    ) ||
    profile.omittedProjectFiles.some(
      (file) => local === file || local.startsWith(file + '/')
    )
  )
    throw new Error('Excluded implementation reached runtime entry: ' + local);
}
function inventory(
  root: string,
  profile: ResolvedSourceProfile
): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const folded = new Set<string>();
  let bytes = 0;
  function read(local: string, depth: number): void {
    if (depth > 64 || files.size >= 20000)
      throw new Error('Runtime entry snapshot exceeds entry limit');
    const absolute = join(root, local),
      stat = lstatSync(absolute);
    if (local === 'node_modules') return;
    if (stat.isSymbolicLink())
      throw new Error('Runtime entry source symlink refused');
    if (local !== 'indigo-source-manifest.json') assertSnapshotPath(local);
    if (
      local
        .split('/')
        .some(
          (x) =>
            x.toLowerCase().startsWith('.env') ||
            [
              '.private-storage',
              'private-storage',
              '.aws',
              '.ssh',
              '.mcp.json',
              '.claude',
              '.codex',
              '.agents',
            ].includes(x.toLowerCase())
        )
    )
      throw new Error('Runtime entry local or private file refused');
    if (
      local === 'uploads' ||
      local.startsWith('uploads/') ||
      local === 'public/uploads' ||
      local.startsWith('public/uploads/')
    )
      throw new Error('Runtime entry customer upload files refused');
    ownedPath(profile, local);
    const key = local.toLowerCase();
    if (folded.has(key)) throw new Error('Runtime entry case collision');
    folded.add(key);
    if (stat.isDirectory()) {
      for (const name of readdirSync(absolute).sort())
        read(local + '/' + name, depth + 1);
      return;
    }
    if (
      !stat.isFile() ||
      stat.size > 32 * 1024 * 1024 ||
      (bytes += stat.size) > maxBytes
    )
      throw new Error('Runtime entry snapshot exceeds file limit');
    const contents = readFileSync(absolute);
    if (contents.length !== stat.size)
      throw new Error('Runtime entry source changed during capture');
    files.set(local, contents);
  }
  for (const name of readdirSync(root).sort()) read(name, 0);
  return files;
}
/** Only immutable same-file literals may become static compiler edges. Runtime expressions still refuse. */
function staticRuntimeSource(local: string, bytes: Buffer): Buffer {
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(local)) return bytes;
  const text = bytes.toString('utf8');
  const ast = ts.createSourceFile(
    '/runtime-input.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
    local.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  let checker: ts.TypeChecker | undefined;
  const edits: { start: number; end: number; value: string }[] = [];
  function literal(node: ts.Node): string | undefined {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (!ts.isIdentifier(node)) return;
    checker ??= ts
      .createProgram(
        [ast.fileName],
        { noLib: true, noResolve: true },
        {
          getSourceFile: (name) => (name === ast.fileName ? ast : undefined),
          getDefaultLibFileName: () => '',
          writeFile: () => undefined,
          getCurrentDirectory: () => '/',
          getDirectories: () => [],
          fileExists: (name) => name === ast.fileName,
          readFile: (name) => (name === ast.fileName ? text : undefined),
          getCanonicalFileName: (name) => name,
          useCaseSensitiveFileNames: () => true,
          getNewLine: () => '\n',
        }
      )
      .getTypeChecker();
    const symbol = checker.getSymbolAtLocation(node),
      declaration = symbol?.valueDeclaration;
    if (
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !ts.isVariableDeclarationList(declaration.parent) ||
      !(declaration.parent.flags & ts.NodeFlags.Const) ||
      !declaration.initializer ||
      !ts.isStringLiteralLike(declaration.initializer)
    )
      return;
    return declaration.initializer.text;
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      const runtimeImport =
        target.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(target) && target.text === 'require') ||
        (ts.isPropertyAccessExpression(target) &&
          ((target.name.text === 'require' &&
            ((ts.isIdentifier(target.expression) &&
              target.expression.text === 'module') ||
              ts.isMetaProperty(target.expression))) ||
            (target.name.text === 'resolve' &&
              ts.isIdentifier(target.expression) &&
              target.expression.text === 'require')));
      const arg = node.arguments[0];
      if (runtimeImport) {
        const value = arg ? literal(arg) : undefined;
        if (!arg || value === undefined)
          throw new Error('Unresolved dynamic runtime import: ' + local);
        if (!ts.isStringLiteralLike(arg))
          edits.push({
            start: arg.getStart(ast),
            end: arg.end,
            value: JSON.stringify(value),
          });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  let code = text;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    code = code.slice(0, edit.start) + edit.value + code.slice(edit.end);
  return Buffer.from(code);
}
function inertReexportFacade(
  local: string,
  text: string,
  reachable: ReadonlySet<string>
): boolean {
  if (Buffer.byteLength(text) > 8192) return false;
  const ast = ts.createSourceFile(
    local,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  if (
    'parseDiagnostics' in ast &&
    Array.isArray(ast.parseDiagnostics) &&
    ast.parseDiagnostics.length
  )
    return false;
  let imports = 0,
    exports = 0;
  for (const statement of ast.statements) {
    if (
      !ts.isImportDeclaration(statement) &&
      !ts.isExportDeclaration(statement)
    )
      return false;
    if (ts.isImportDeclaration(statement)) imports++;
    else exports++;
    const spec = statement.moduleSpecifier;
    if (!spec) {
      if (ts.isImportDeclaration(statement)) return false;
      continue;
    }
    if (!ts.isStringLiteralLike(spec) || !spec.text.startsWith('./'))
      return false;
    if (
      !reachable.has(
        posix.normalize(posix.join(posix.dirname(local), spec.text))
      )
    )
      return false;
  }
  return imports > 0 && exports > 0;
}
function inventoryHash(files: Map<string, Buffer>): string {
  return sha(
    JSON.stringify(
      [...files].map(([path, bytes]) => ({
        path,
        bytes: bytes.length,
        sha256: sha(bytes),
      }))
    )
  );
}

function compilerErrorMessage(value: unknown): string {
  if (value instanceof Error) return value.message.slice(0, 1024);
  if (typeof value === 'string') return value.slice(0, 1024);
  if (
    typeof value === 'object' &&
    value !== null &&
    'message' in value &&
    typeof value.message === 'string'
  )
    return value.message.slice(0, 1024);
  return 'Unrecognized compiler diagnostic';
}
/** Compile a disposable source profile in memory. Never import or start its application entry. */
export async function verifyRuntimeEntry(input: {
  root: string;
  profile: ResolvedSourceProfile;
  entrypoint?: RuntimeEntrySource;
  splitChunks?: boolean;
  discardEmptyCompilerFacades?: boolean;
  build: (config: BuildConfig) => Promise<{
    success: boolean;
    logs: readonly unknown[];
    metafile?: unknown;
    outputs: readonly { path: string; arrayBuffer(): Promise<ArrayBuffer> }[];
  }>;
}): Promise<RuntimeEntryReport> {
  const root = realpathSync(input.root),
    profile = input.profile,
    entrypoint = runtimeEntrySource(input.entrypoint);
  if (
    !/^[a-z][a-z0-9-]{0,63}$/.test(profile.name) ||
    profile.modules.length > 128 ||
    profile.omittedModules.length > 128 ||
    profile.omittedProjectFiles.length > 16384
  )
    throw new Error('Invalid runtime entry profile');
  for (const id of [...profile.modules, ...profile.omittedModules])
    if (!/^core-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))
      throw new Error('Invalid runtime entry module');
  if (
    new Set(profile.modules).size !== profile.modules.length ||
    new Set(profile.omittedModules).size !== profile.omittedModules.length ||
    profile.modules.some((id) => profile.omittedModules.includes(id))
  )
    throw new Error('Ambiguous runtime entry module profile');
  for (const p of profile.omittedProjectFiles) assertSnapshotPath(p);
  for (const id of profile.omittedModules)
    if (existsSync(join(root, 'src', id)))
      throw new Error('Omitted module survived runtime snapshot');
  for (const p of profile.omittedProjectFiles)
    if (existsSync(join(root, p)))
      throw new Error('Omitted project source survived runtime snapshot');
  const before = inventory(root, profile),
    sourceSha256 = inventoryHash(before);
  if (!before.has(entrypoint) || !before.has('tsconfig.json'))
    throw new Error('Runtime entry and TypeScript configuration are required');
  const packageBytes = before.get('package.json');
  if (!packageBytes) throw new Error('Runtime package manifest is required');
  const packageName = z
    .string()
    .max(214)
    .regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/);
  const dependencies = z
    .object({
      dependencies: z.record(packageName, z.string().max(2048)).default({}),
    })
    .passthrough()
    .parse(JSON.parse(packageBytes.toString('utf8'))).dependencies;
  if (Object.keys(dependencies).length > 512)
    throw new Error('Runtime package limit exceeded');
  const packages = new Set(Object.keys(dependencies));
  const builtins = new Set(builtinModules.flatMap((x) => [x, 'node:' + x]));
  const compilerInputs = new Map<string, Buffer>();
  let sourceFailure: unknown;
  const result = await input
    .build({
      root,
      entrypoints: [join(root, entrypoint)],
      tsconfig: join(root, 'tsconfig.json'),
      target: 'bun',
      format: 'esm',
      packages: 'bundle',
      external: [...packages].flatMap((name) => [name, name + '/*']),
      env: 'disable',
      define: { 'process.env.NODE_ENV': '"production"' },
      sourcemap: 'none',
      // Preserve lazy external side effects instead of hoisting them into the Bun entry.
      splitting: input.splitChunks === true,
      metafile: true,
      allowUnresolved: [],
      plugins: [
        {
          name: 'captured-project-runtime-inputs',
          setup(builder) {
            builder.onLoad({ filter: /\.(?:[cm]?[jt]s|[jt]sx)$/ }, (args) => {
              const local = projectPath(root, args.path),
                bytes = before.get(local);
              if (!bytes) throw new Error('Uncaptured runtime compiler source');
              let contents: Buffer;
              try {
                contents = staticRuntimeSource(local, bytes);
              } catch (error) {
                sourceFailure = error;
                throw error;
              }
              compilerInputs.set(local, contents);
              const loader: Loader = local.endsWith('tsx')
                ? 'tsx'
                : local.endsWith('jsx')
                  ? 'jsx'
                  : /\.[cm]?js$/.test(local)
                    ? 'js'
                    : 'ts';
              return { contents, loader };
            });
          },
        },
      ],
    })
    .catch((cause: unknown) => {
      const detail =
        sourceFailure instanceof Error
          ? sourceFailure.message
          : cause instanceof AggregateError
            ? (cause.errors as readonly unknown[])
                .slice(0, 32)
                .map(compilerErrorMessage)
                .join('\n')
            : cause instanceof Error
              ? cause.message
              : 'Compiler refused';
      throw new Error(
        'Runtime entry compilation failed: ' + detail.slice(0, 4096)
      );
    });
  if (!result.success)
    throw new Error(
      'Runtime entry compilation failed: ' +
        result.logs
          .slice(0, 32)
          .map(compilerErrorMessage)
          .join('\n')
          .slice(0, 4096)
    );
  if (result.logs.length)
    throw new Error('Runtime entry compiler emitted diagnostics');
  const metadata = metadataSchema.parse(result.metafile);
  const inputs: RuntimeEntryReport['inputs'] = [];
  const externalImports = new Set<string>();
  const externalImportSites: RuntimeEntryReport['externalImportSites'] = [];
  const seenInputs = new Set<string>();
  for (const [name, info] of Object.entries(metadata.inputs)) {
    const local = projectPath(root, name);
    ownedPath(profile, local);
    const bytes = before.get(local);
    const compiled = compilerInputs.get(local) ?? bytes;
    if (
      !bytes ||
      !compiled ||
      info.bytes !== compiled.length ||
      seenInputs.has(local)
    )
      throw new Error('Runtime compiler input was not captured exactly');
    if (!staticRuntimeSource(local, bytes).equals(compiled))
      throw new Error('Runtime input transformation mismatch');
    seenInputs.add(local);
    inputs.push({
      path: local,
      bytes: bytes.length,
      sha256: sha(bytes),
      compilerBytes: compiled.length,
      compilerSha256: sha(compiled),
    });
  }
  if (!seenInputs.has(entrypoint))
    throw new Error('Runtime entry missing from compiler inputs');
  if (
    !Object.values(metadata.outputs).some(
      (x) => x.entryPoint && projectPath(root, x.entryPoint) === entrypoint
    )
  )
    throw new Error('Runtime entry missing from compiler outputs');
  if (result.outputs.length !== Object.keys(metadata.outputs).length)
    throw new Error('Runtime compiler output inventory mismatch');
  const outputs: RuntimeEntryReport['outputs'] = [];
  const outputCode = new Map<string, string>();
  const outputImports: RuntimeEntryReport['outputImports'] = [];
  const compilerByteAdjustments: RuntimeEntryReport['compilerByteAdjustments'] =
    [];
  const declaredOutputs = new Set<string>();
  const foldedOutputs = new Set<string>();
  for (const output of result.outputs) {
    const local = projectPath(root, output.path);
    if (
      !local.endsWith('.js') ||
      before.has(local) ||
      foldedOutputs.has(local.toLowerCase())
    )
      throw new Error('Unexpected runtime entry output');
    declaredOutputs.add(local);
    foldedOutputs.add(local.toLowerCase());
  }
  const seenOutputs = new Set<string>();
  let outputBytes = 0;
  for (const output of result.outputs) {
    const local = projectPath(root, output.path);
    if (!local.endsWith('.js') || before.has(local) || seenOutputs.has(local))
      throw new Error('Unexpected runtime entry output');
    seenOutputs.add(local);
    const match = Object.entries(metadata.outputs).find(
      ([p]) => projectPath(root, p) === local
    );
    if (!match)
      throw new Error('Runtime output missing from compiler metadata');
    for (const p of Object.keys(match[1].inputs))
      if (!seenInputs.has(projectPath(root, p)))
        throw new Error('Uncaptured runtime output contributor');
    const bytes = Buffer.from(await output.arrayBuffer());
    if ((outputBytes += bytes.length) > maxBytes)
      throw new Error('Runtime output size mismatch');
    let chunkSpecifierBytes = 0;
    outputCode.set(local, bytes.toString('utf8'));
    const emittedImports = emittedRuntimeImports(local, bytes.toString('utf8'));
    const chunkSpecs = new Set<string>();
    for (const {
      specifier: spec,
      encodedBytes,
      kind,
      occurrences,
    } of emittedImports) {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const target = posix.normalize(posix.join(posix.dirname(local), spec));
        assertSnapshotPath(target);
        if (
          !declaredOutputs.has(target) ||
          spec.includes('\\') ||
          /[?#]/.test(spec)
        )
          throw new Error(
            'Unresolved project import survived runtime compile: ' + spec
          );
        if (!chunkSpecs.has(spec))
          outputImports.push({ from: local, to: target, specifier: spec });
        chunkSpecifierBytes += encodedBytes;
        chunkSpecs.add(spec);
        continue;
      }
      if (
        spec.startsWith('.') ||
        spec.startsWith('/') ||
        spec.includes('\\') ||
        /^[a-z]:/i.test(spec) ||
        spec.startsWith('@/')
      )
        throw new Error(
          'Unresolved project import survived runtime compile: ' + spec
        );
      if (
        /[\s%?#\u0000-\u001f\u007f]/.test(spec) ||
        spec
          .split('/')
          .some((part) => part === '.' || part === '..' || part === '') ||
        !/^(?:(?:node|bun):[a-zA-Z0-9_./-]+|@?[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*)$/.test(
          spec
        )
      )
        throw new Error('Unsafe runtime dependency specifier: ' + spec);
      const packageId = spec.startsWith('@')
        ? spec.split('/').slice(0, 2).join('/')
        : spec.split('/')[0];
      if (
        !builtins.has(spec) &&
        spec !== 'bun' &&
        !spec.startsWith('bun:') &&
        (!packageId || !packages.has(packageId))
      )
        throw new Error('Undeclared runtime dependency: ' + spec);
      externalImports.add(spec);
      externalImportSites.push({
        from: local,
        specifier: spec,
        kind,
        occurrences,
      });
    }
    if (bytes.length !== match[1].bytes) {
      const metadataChunks = new Set(
        match[1].imports
          .map((record) => record.path)
          .filter((path) => path.startsWith('./') || path.startsWith('../'))
      );
      const sameChunks =
        metadataChunks.size === chunkSpecs.size &&
        [...chunkSpecs].every((spec) => metadataChunks.has(spec));
      // Bun 1.3.8 counts split output before inserting chunk URL bytes. Only this exact, independently parsed gap qualifies.
      if (
        input.splitChunks !== true ||
        typeof Bun === 'undefined' ||
        Bun.version !== '1.3.8' ||
        chunkSpecifierBytes === 0 ||
        !sameChunks ||
        match[1].bytes + chunkSpecifierBytes !== bytes.length
      )
        throw new Error('Runtime output size mismatch');
      compilerByteAdjustments.push({
        path: local,
        compiler: 'bun-1.3.8',
        metadataBytes: match[1].bytes,
        emittedBytes: bytes.length,
        chunkSpecifierBytes,
      });
    }
    const text = bytes
      .toString('utf8')
      .replaceAll('\\\\', '/')
      .replaceAll('\\', '/');
    for (const id of profile.omittedModules)
      if (text.includes('src/' + id + '/'))
        throw new Error('Excluded module path in runtime output');
    for (const p of profile.omittedProjectFiles)
      if (text.includes(p))
        throw new Error('Excluded project path in runtime output');
    outputs.push({ path: local, bytes: bytes.length, sha256: sha(bytes) });
  }
  const entryOutputs = Object.entries(metadata.outputs)
    .filter(
      ([, value]) =>
        value.entryPoint && projectPath(root, value.entryPoint) === entrypoint
    )
    .map(([path]) => projectPath(root, path));
  if (entryOutputs.length !== 1)
    throw new Error('Ambiguous runtime compiler entry output');
  const reachable = new Set<string>(),
    pending = [...entryOutputs];
  while (pending.length) {
    const current = pending.pop();
    if (!current || reachable.has(current)) continue;
    reachable.add(current);
    for (const edge of outputImports)
      if (edge.from === current) pending.push(edge.to);
  }
  const discardedCompilerFacades: RuntimeEntryReport['discardedCompilerFacades'] =
    [];
  if (reachable.size !== declaredOutputs.size) {
    for (const file of outputs.filter((file) => !reachable.has(file.path))) {
      const info = Object.entries(metadata.outputs).find(
          ([name]) => projectPath(root, name) === file.path
        )?.[1],
        text = outputCode.get(file.path);
      if (
        input.discardEmptyCompilerFacades !== true ||
        input.splitChunks !== true ||
        typeof Bun === 'undefined' ||
        Bun.version !== '1.4.4' ||
        !info ||
        Object.keys(info.inputs).length !== 0 ||
        !info.entryPoint ||
        !seenInputs.has(projectPath(root, info.entryPoint)) ||
        !text ||
        !inertReexportFacade(file.path, text, reachable)
      )
        throw new Error('Unreachable runtime compiler output');
      discardedCompilerFacades.push({
        ...file,
        compiler: 'bun-1.4.4',
        reason: 'unreachable-empty-reexport',
      });
    }
  }

  if (inventoryHash(inventory(root, profile)) !== sourceSha256)
    throw new Error('Runtime snapshot changed during compilation');
  return {
    formatVersion: 1,
    kind: 'runtime-entry-compile-verification-only',
    profile: profile.name,
    entrypoint,
    target: 'bun',
    splitChunks: input.splitChunks === true,
    sourceSha256,
    inputs: inputs.sort((a, b) => a.path.localeCompare(b.path)),
    outputs: outputs
      .filter((file) => reachable.has(file.path))
      .sort((a, b) => a.path.localeCompare(b.path)),
    discardedCompilerFacades: discardedCompilerFacades.sort((a, b) =>
      a.path.localeCompare(b.path)
    ),
    externalImports: [...externalImports].sort(),
    externalImportSites: externalImportSites.sort(
      (a, b) =>
        a.from.localeCompare(b.from) ||
        a.specifier.localeCompare(b.specifier) ||
        a.kind.localeCompare(b.kind)
    ),
    outputImports: outputImports
      .filter((edge) => reachable.has(edge.from))
      .sort(
        (a, b) =>
          a.from.localeCompare(b.from) ||
          a.to.localeCompare(b.to) ||
          a.specifier.localeCompare(b.specifier)
      ),
    compilerByteAdjustments: compilerByteAdjustments.sort((a, b) =>
      a.path.localeCompare(b.path)
    ),
    runtimeStarted: false,
    dependencyClosureVerified: false,
    deployableArtifact: false,
  };
}
