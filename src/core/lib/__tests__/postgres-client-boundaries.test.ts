// @vitest-environment node
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('requires production application and CLI clients to use the UTC constructor', () => {
  const root = resolve(__dirname, '../../../..'),
    violations: string[] = [];
  function walk(relative: string): void {
    const absolute = join(root, relative),
      stat = lstatSync(absolute);
    if (stat.isSymbolicLink())
      throw new Error('Database boundary scan refuses source symlinks');
    if (stat.isDirectory()) {
      for (const entry of readdirSync(absolute))
        if (entry !== '__tests__') walk(relative + '/' + entry);
      return;
    }
    if (
      !/\.tsx?$/.test(relative) ||
      /\.test\.tsx?$/.test(relative) ||
      relative === 'src/core/lib/infra/postgres.ts'
    )
      return;
    const source = ts.createSourceFile(
      relative,
      readFileSync(absolute, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    function visit(node: ts.Node): void {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === 'postgres'
      ) {
        const clause = node.importClause;
        const typed =
          clause?.isTypeOnly ||
          (!clause?.name &&
            clause?.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.every((entry) => entry.isTypeOnly));
        if (!typed) violations.push(relative);
      }
      if (
        ts.isExportDeclaration(node) &&
        !node.isTypeOnly &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === 'postgres'
      )
        violations.push(relative);
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === 'require'))
      ) {
        const first = node.arguments[0];
        if (first && ts.isStringLiteralLike(first) && first.text === 'postgres')
          violations.push(relative);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  walk('src');
  walk('scripts');
  expect([...new Set(violations)]).toEqual([]);
}, 30000);
