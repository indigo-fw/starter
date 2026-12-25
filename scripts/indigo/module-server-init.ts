import type {
  ModuleConfig,
  ModuleServerInitializer,
} from '../../src/core/lib/module/module-config';
import ts from 'typescript';

type InitializerModule = Pick<ModuleConfig, 'id' | 'serverInit'>;
interface Initializer {
  from: string;
  name?: string;
}

function normalize(value: unknown): Initializer {
  const entry = typeof value === 'string' ? { from: value } : value;
  if (!entry || typeof entry !== 'object' || !('from' in entry))
    throw new Error('Invalid module server initializer');
  const from = entry.from;
  if (
    typeof from !== 'string' ||
    from.length > 512 ||
    !/^@\/[A-Za-z0-9_$/.-]+$/.test(from) ||
    from
      .slice(2)
      .split('/')
      .some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('Invalid module server initializer path');
  if (typeof value === 'string') return { from };
  if (
    Object.keys(entry).sort().join(',') !== 'from,name' ||
    !('name' in entry) ||
    typeof entry.name !== 'string' ||
    entry.name.length > 128 ||
    !/^[$A-Z_a-z][$\w]*$/.test(entry.name) ||
    ['__proto__', 'prototype', 'constructor'].includes(entry.name)
  )
    throw new Error('Invalid module server initializer export');
  return { from, name: entry.name };
}

/** Render before any generated file is written so malformed metadata cannot partially sync. */
export function renderModuleServerInitializers(
  modules: readonly InitializerModule[]
): string {
  return modules
    .flatMap((module) => {
      if (
        !/^core(?:-[a-z0-9]+)*$/.test(module.id) ||
        !Array.isArray(module.serverInit)
      )
        throw new Error('Invalid module server initialization metadata');
      return module.serverInit.map(normalize);
    })
    .map((entry, index) => {
      const label =
        entry.from.match(/(?:@\/config\/|@\/core-)([^/]+)/)?.[1] ?? entry.from;
      const operation =
        entry.name === undefined
          ? "await import('" + entry.from + "');"
          : 'const { ' +
            entry.name +
            ': initialize' +
            index +
            " } = await import('" +
            entry.from +
            "'); await initialize" +
            index +
            '();';
      return (
        '  try { ' +
        operation +
        " } catch (e) { console.error('[module:" +
        label +
        "] init failed:', e); throw e; }"
      );
    })
    .join('\n');
}

export function moduleServerInitializerLabel(
  entry: ModuleServerInitializer
): string {
  const init = normalize(entry);
  const file = init.from.split('/').pop() ?? init.from;
  return init.name === undefined ? file : file + ':' + init.name;
}

/** Doctor inspects literal paths without executing registration files or mistaking export names for paths. */
export function readModuleServerInitializerPaths(source: string): string[] {
  const file = ts.createSourceFile(
    'module.config.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const paths: string[] = [];
  function visit(node: ts.Node): void {
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(file) === 'serverInit' &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const element of node.initializer.elements) {
        if (ts.isStringLiteralLike(element)) paths.push(element.text);
        else if (ts.isObjectLiteralExpression(element)) {
          for (const property of element.properties)
            if (
              ts.isPropertyAssignment(property) &&
              property.name.getText(file) === 'from' &&
              ts.isStringLiteralLike(property.initializer)
            )
              paths.push(property.initializer.text);
        }
      }
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return paths;
}
