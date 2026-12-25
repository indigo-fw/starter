import type { ProfileModule } from './module-profile';
import { assertSnapshotPath } from './source-snapshot';
import { createHash } from 'node:crypto';
import {
  type Stats,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { join, posix, sep } from 'node:path';
import ts from 'typescript';
import { z } from 'zod';

const moduleId = z
  .string()
  .max(80)
  .regex(/^core-[a-z0-9]+(?:-[a-z0-9]+)*$/);
const integrationSchema = z
  .object({
    id: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z0-9-]*$/),
    requires: z.array(moduleId).min(1).max(32),
    projectFiles: z.array(z.string().min(1).max(512)).min(1).max(256),
    projectAssets: z
      .array(
        z
          .object({
            path: z.string().min(1).max(512),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            bytes: z
              .number()
              .int()
              .min(1)
              .max(32 * 1024 * 1024),
          })
          .strict()
      )
      .max(64)
      .optional(),
  })
  .strict();
const manifestSchema = z
  .object({
    formatVersion: z.literal(1),
    integrations: z.array(integrationSchema).max(64),
  })
  .strict();
export type ProjectIntegration = z.infer<typeof integrationSchema>;
const projectRoots = new Set([
  'app',
  'components',
  'config',
  'lib',
  'server',
  'frontends',
  'extensions',
]);

/** Explicit private ownership, not extra framework templates or a removal exemption. */
export function parseProjectIntegrations(value: unknown): ProjectIntegration[] {
  const integrations = manifestSchema.parse(value).integrations;
  const ids = new Set<string>(),
    files = new Set<string>();
  for (const integration of integrations) {
    if (
      ids.has(integration.id) ||
      new Set(integration.requires).size !== integration.requires.length
    )
      throw new Error('Duplicate project integration identity or dependency');
    ids.add(integration.id);
    for (const asset of integration.projectAssets ?? []) {
      assertSnapshotPath(asset.path);
      if (
        !['config', 'lib', 'extensions'].includes(
          asset.path.split('/')[0] ?? ''
        ) ||
        !/\.(?:json|onnx|txt|md)$/.test(asset.path)
      )
        throw new Error('Integration assets must be private src-relative data');
    }
    for (const file of [
      ...integration.projectFiles,
      ...(integration.projectAssets ?? []).map((asset) => asset.path),
    ]) {
      assertSnapshotPath(file);
      if (
        !projectRoots.has(file.split('/')[0] ?? '') ||
        (!/\.(?:[cm]?ts|tsx)$/.test(file) &&
          !(integration.projectAssets ?? []).some(
            (asset) => asset.path === file
          ))
      )
        throw new Error('Integration files must be src-relative project code');
      const canonical = file.toLowerCase();
      if (files.has(canonical))
        throw new Error('Conflicting project integration file ownership');
      files.add(canonical);
      if (files.size > 1024)
        throw new Error('Project integration file limit exceeded');
    }
  }
  return integrations;
}

export function readProjectIntegrations(root: string): ProjectIntegration[] {
  const path = join(root, 'indigo.project.json');
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return [];
    throw new Error('Invalid indigo.project.json file');
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024)
    throw new Error('Invalid indigo.project.json file');
  try {
    return parseProjectIntegrations(
      JSON.parse(readFileSync(path, 'utf8')) as unknown
    );
  } catch {
    throw new Error('Invalid indigo.project.json manifest');
  }
}

/** Required modules must already be selected; declarations never install or unlock paid code. */
export function requireProjectIntegrationModules(
  integrations: readonly ProjectIntegration[],
  selected: Iterable<string>
): void {
  const installed = new Set(selected);
  for (const integration of integrations)
    for (const required of integration.requires)
      if (!installed.has(required))
        throw new Error(
          'Project integration ' +
            integration.id +
            ' requires selected module ' +
            required
        );
}

export function validateProjectIntegrations(
  integrations: readonly ProjectIntegration[],
  manifests: readonly ProfileModule[],
  root?: string
): void {
  const known = new Set(manifests.map((module) => module.id));
  let bytes = 0;
  let assetBytes = 0;
  const shared = new Set(
    manifests.flatMap((module) =>
      module.projectFiles.map((file) => file.toLowerCase())
    )
  );
  for (const integration of integrations) {
    for (const id of integration.requires)
      if (!known.has(id))
        throw new Error('Unknown project integration module ' + id);
    for (const asset of integration.projectAssets ?? []) {
      if (shared.has(asset.path.toLowerCase()))
        throw new Error(
          'Project integration cannot claim a shared module scaffold: ' +
            asset.path
        );
      if (root) {
        const target = join(root, 'src', asset.path),
          base = realpathSync(join(root, 'src'));
        if (
          !existsSync(target) ||
          !lstatSync(target).isFile() ||
          lstatSync(target).isSymbolicLink() ||
          !realpathSync(target).startsWith(base + sep)
        )
          throw new Error(
            'Project integration asset is missing or outside project source: ' +
              asset.path
          );
        const size = lstatSync(target).size;
        assetBytes += size;
        if (
          size !== asset.bytes ||
          size > 32 * 1024 * 1024 ||
          assetBytes > 64 * 1024 * 1024
        )
          throw new Error(
            'Project integration asset size mismatch or limit exceeded'
          );
        if (
          createHash('sha256').update(readFileSync(target)).digest('hex') !==
          asset.sha256
        )
          throw new Error(
            'Project integration asset hash mismatch: ' + asset.path
          );
      }
    }
    for (const file of integration.projectFiles) {
      if (shared.has(file.toLowerCase()))
        throw new Error(
          'Project integration cannot claim a shared module scaffold: ' + file
        );
      if (root) {
        const path = join(root, 'src', file),
          base = realpathSync(join(root, 'src'));
        if (
          !existsSync(path) ||
          !lstatSync(path).isFile() ||
          lstatSync(path).isSymbolicLink() ||
          !realpathSync(path).startsWith(base + sep)
        )
          throw new Error(
            'Project integration file is missing or outside project source: ' +
              file
          );
        const size = lstatSync(path).size;
        bytes += size;
        if (size > 2 * 1024 * 1024 || bytes > 16 * 1024 * 1024)
          throw new Error('Project integration source size limit exceeded');
        const source = ts.createSourceFile(
          file,
          readFileSync(path, 'utf8'),
          ts.ScriptTarget.Latest,
          true,
          file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
        );
        function check(specifier: string): void {
          const target = specifier.startsWith('@/')
            ? specifier.slice(2)
            : specifier.startsWith('.')
              ? posix.normalize(posix.join(posix.dirname(file), specifier))
              : undefined;
          const dependencyId = target?.match(/^(core-[a-z0-9-]+)(?:\/|$)/)?.[1];
          if (
            dependencyId &&
            (!known.has(dependencyId) ||
              !integration.requires.includes(dependencyId))
          )
            throw new Error(
              'Project integration ' +
                integration.id +
                ' has undeclared module import ' +
                dependencyId +
                ' in ' +
                file
            );
        }
        function visit(node: ts.Node): void {
          if (
            (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
          )
            check(node.moduleSpecifier.text);
          if (
            ts.isImportTypeNode(node) &&
            ts.isLiteralTypeNode(node.argument) &&
            ts.isStringLiteral(node.argument.literal)
          )
            check(node.argument.literal.text);
          if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(node.expression) &&
                node.expression.text === 'require'))
          ) {
            const first = node.arguments[0];
            if (first && ts.isStringLiteralLike(first)) check(first.text);
          }
          ts.forEachChild(node, visit);
        }
        visit(source);
      }
    }
  }
}

export function projectIntegrationOwnsImport(
  integrations: readonly ProjectIntegration[],
  file: string,
  module: string
): boolean {
  return integrations.some(
    (integration) =>
      integration.projectFiles.some(
        (path) => path.toLowerCase() === file.toLowerCase()
      ) && integration.requires.includes(module)
  );
}

/** Called before prompts, file changes, generated integration, Git or database actions. */
export function requireRemovableProjectModule(
  id: string,
  integrations: readonly ProjectIntegration[]
): void {
  const dependent = integrations.filter((integration) =>
    integration.requires.includes(id)
  );
  if (dependent.length)
    throw new Error(
      'Cannot remove ' +
        id +
        '; project integrations require it: ' +
        dependent.map((integration) => integration.id).join(', ') +
        '. Remove or reconfigure those integrations first.'
    );
}
