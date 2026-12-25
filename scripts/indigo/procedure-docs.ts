/**
 * JSDoc → MCP tool description extraction (runs during `indigo:sync`).
 *
 * Scans router source files for `/** ... *​/` comments directly above
 * procedure definitions and emits `src/generated/procedure-docs.ts` — a
 * `{ 'router.procedure': 'description' }` map the MCP discovery layer uses
 * as a description fallback. This is what makes `search_tools` useful:
 * existing code comments become the search corpus for free.
 *
 * Deliberately NOT promotion: a JSDoc description improves search/describe
 * output, but only an explicit `.meta({ mcp: { description } })` promotes a
 * procedure into the flat tools/list.
 *
 * Parse only the mounted router declarations. Router modules never execute.
 */
import type { ModuleConfig } from '../../src/core/lib/module/module-config';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import ts from 'typescript';

interface RouterSource {
  /** tRPC mount key, dotted for nested (e.g. 'cms.posts'). */
  prefix: string;
  name: string;
  /** Absolute file path. */
  file: string;
}

export function generateProcedureDocs(
  root: string,
  outDir: string,
  modules: ModuleConfig[],
  emit: (file: string, content: string) => void = writeFileSync
): number {
  const docs: Record<string, string> = Object.create(null);
  const read = (source: RouterSource, ancestors: ReadonlySet<string>) => {
    const id = source.file + '#' + source.name;
    if (ancestors.has(id) || !existsSync(source.file)) return;
    const next = new Set(ancestors).add(id);
    const file = ts.createSourceFile(
      source.file,
      readFileSync(source.file, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    const imports = new Map<string, { name: string; file: string }>();
    let call: ts.CallExpression | undefined;
    // A plain map of routers that another router spreads.
    let map: ts.ObjectLiteralExpression | undefined;
    for (const stmt of file.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const path = stmt.moduleSpecifier.text;
        if (!path.startsWith('.') && !path.startsWith('@/')) continue;
        const names = stmt.importClause?.namedBindings;
        if (!names || !ts.isNamedImports(names)) continue;
        for (const ref of names.elements) {
          imports.set(ref.name.text, {
            name: ref.propertyName?.text ?? ref.name.text,
            file: path.startsWith('@/')
              ? resolveImport(root, path)
              : resolveRelative(dirname(source.file), path),
          });
        }
      }
      if (!ts.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.name.text !== source.name)
          continue;
        if (!decl.initializer) continue;
        if (ts.isCallExpression(decl.initializer)) call = decl.initializer;
        if (ts.isObjectLiteralExpression(decl.initializer))
          map = decl.initializer;
      }
    }
    const follow = (node: ts.Expression, prefix: string) => {
      if (!ts.isIdentifier(node)) return;
      const ref = imports.get(node.text);
      if (ref) read({ ...ref, prefix }, next);
    };
    let router: ts.Expression | undefined = map;
    if (call && ts.isIdentifier(call.expression)) {
      if (call.expression.text === 'mergeRouters') {
        for (const arg of call.arguments) follow(arg, source.prefix);
        return;
      }
      if (call.expression.text === 'createTRPCRouter')
        router = call.arguments[0];
    }
    if (!router || !ts.isObjectLiteralExpression(router)) return;
    for (const prop of router.properties) {
      if (ts.isSpreadAssignment(prop)) {
        follow(prop.expression, source.prefix);
        continue;
      }
      if (
        !ts.isPropertyAssignment(prop) ||
        !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
      )
        continue;
      const prefix = source.prefix
        ? source.prefix + '.' + prop.name.text
        : prop.name.text;
      if (
        ts.isIdentifier(prop.initializer) &&
        imports.has(prop.initializer.text)
      ) {
        follow(prop.initializer, prefix);
        continue;
      }
      const block = ts.getJSDocCommentsAndTags(prop).filter(ts.isJSDoc).at(-1);
      if (!block?.comment) continue;
      const doc = cleanJsDoc(ts.getTextOfJSDocComment(block.comment) ?? '');
      if (doc) docs[prefix] = doc;
    }
  };
  read(
    {
      prefix: '',
      name: 'appRouter',
      file: resolve(root, 'src/server/routers/_app.ts'),
    },
    new Set()
  );
  for (const definition of modules)
    for (const router of definition.routers ?? [])
      read(
        {
          prefix: router.key,
          name: router.name,
          file: resolveImport(root, router.from),
        },
        new Set()
      );

  const entries = Object.entries(docs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`)
    .join('\n');

  const header =
    '// AUTO-GENERATED by `bun run indigo:sync` — DO NOT EDIT\n// JSDoc descriptions extracted from router files (see scripts/indigo/procedure-docs.ts)\n';
  emit(
    resolve(outDir, 'procedure-docs.ts'),
    `${header}\nexport const PROCEDURE_DOCS: Record<string, string> = {\n${entries}\n};\n`
  );

  return Object.keys(docs).length;
}

/** Plain description without JSDoc tags, capped for discovery. */
function cleanJsDoc(raw: string): string {
  const text = raw
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, '').trim())
    .filter((line) => !line.startsWith('@')) // drop tags
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function resolveImport(root: string, importPath: string): string {
  const base = importPath.startsWith('@/')
    ? resolve(root, 'src', importPath.slice(2))
    : resolve(root, importPath);
  return withTsExtension(base);
}

function resolveRelative(fromDir: string, relPath: string): string {
  return withTsExtension(resolve(fromDir, relPath));
}

function withTsExtension(base: string): string {
  if (existsSync(`${base}.ts`)) return `${base}.ts`;
  if (existsSync(resolve(base, 'index.ts'))) return resolve(base, 'index.ts');
  return `${base}.ts`;
}
