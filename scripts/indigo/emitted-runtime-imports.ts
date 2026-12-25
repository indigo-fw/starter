import ts from 'typescript';

export type RuntimeImportKind =
  'import' | 'dynamic-import' | 'require' | 'require-resolve';
/** Inspect actual compiler output; nonliteral runtime loads remain a hard refusal. */
export function emittedRuntimeImports(
  local: string,
  text: string
): {
  specifier: string;
  encodedBytes: number;
  kind: RuntimeImportKind;
  occurrences: number;
}[] {
  const ast = ts.createSourceFile(
    local,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  // Bun preserves Node's createRequire calls but omits their loads from
  // its import table. Only resolve relative to the emitting chunk.
  const factories = new Set<string>(['createRequire']);
  const loaders = new Set<string>();
  for (const statement of ast.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !['node:module', 'module'].includes(statement.moduleSpecifier.text)
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const binding of bindings.elements)
        if ((binding.propertyName ?? binding.name).text === 'createRequire')
          factories.add(binding.name.text);
  }
  function isFactoryCall(expr: ts.Expression) {
    return (
      ts.isCallExpression(expr) &&
      ((ts.isIdentifier(expr.expression) &&
        factories.has(expr.expression.text)) ||
        (ts.isPropertyAccessExpression(expr.expression) &&
          expr.expression.name.text === 'createRequire'))
    );
  }
  // A function that uses the loader can precede its declaration in the chunk.
  const declarations = new Set<ts.Identifier>();
  for (const statement of ast.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    )
      continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.initializer &&
        isFactoryCall(declaration.initializer)
      ) {
        declarations.add(declaration.name);
        loaders.add(declaration.name.text);
      }
    }
  }
  function verifyUse(node: ts.Expression) {
    const parent = node.parent;
    if (
      ts.isCallExpression(parent) &&
      parent.expression === node &&
      parent.arguments.length === 1
    )
      return;
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === node &&
      parent.name.text === 'resolve' &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent &&
      parent.parent.arguments.length === 1
    )
      return;
    throw Error('Opaque emitted native loader use');
  }
  function nativeLoader(expr: ts.Expression) {
    return (
      isFactoryCall(expr) || (ts.isIdentifier(expr) && loaders.has(expr.text))
    );
  }
  const specs = new Map<
    string,
    {
      specifier: string;
      encodedBytes: number;
      kind: RuntimeImportKind;
      occurrences: number;
    }
  >();
  const add = (literal: ts.StringLiteralLike, kind: RuntimeImportKind) => {
    const raw = literal.getText(ast),
      key = kind + '\0' + literal.text;
    const previous = specs.get(key);
    specs.set(key, {
      specifier: literal.text,
      kind,
      encodedBytes:
        (previous?.encodedBytes ?? 0) + Buffer.byteLength(raw.slice(1, -1)),
      occurrences: (previous?.occurrences ?? 0) + 1,
    });
  };
  function visit(node: ts.Node): void {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier
    ) {
      if (!ts.isStringLiteralLike(node.moduleSpecifier))
        throw new Error('Opaque emitted module specifier');
      add(node.moduleSpecifier, 'import');
    }
    if (
      ts.isIdentifier(node) &&
      loaders.has(node.text) &&
      !declarations.has(node) &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    )
      verifyUse(node);
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      if (isFactoryCall(node)) {
        const base = node.arguments[0],
          parent = node.parent;
        if (
          node.arguments.length !== 1 ||
          !base ||
          !ts.isPropertyAccessExpression(base) ||
          base.name.text !== 'url' ||
          !ts.isMetaProperty(base.expression) ||
          base.expression.keywordToken !== ts.SyntaxKind.ImportKeyword
        )
          throw Error('Opaque emitted native loader base');
        if (!(
          ts.isVariableDeclaration(parent) &&
          ts.isIdentifier(parent.name) &&
          declarations.has(parent.name)
        ))
          verifyUse(node);
      }
      const loader =
        nativeLoader(target) ||
        (ts.isPropertyAccessExpression(target) &&
          target.name.text === 'resolve' &&
          nativeLoader(target.expression)) ||
        target.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(target) &&
          /^(?:require|__require[0-9]*)$/.test(target.text)) ||
        (ts.isPropertyAccessExpression(target) &&
          ((target.name.text === 'require' &&
            ((ts.isIdentifier(target.expression) &&
              target.expression.text === 'module') ||
              ts.isMetaProperty(target.expression))) ||
            (target.name.text === 'resolve' &&
              ts.isIdentifier(target.expression) &&
              target.expression.text === 'require')));
      if (loader) {
        const argument = node.arguments[0];
        if (!argument || !ts.isStringLiteralLike(argument))
          throw new Error('Opaque emitted runtime import');
        const kind =
          target.kind === ts.SyntaxKind.ImportKeyword
            ? 'dynamic-import'
            : ts.isPropertyAccessExpression(target) &&
                target.name.text === 'resolve'
              ? 'require-resolve'
              : 'require';
        add(argument, kind);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return [...specs.values()];
}
