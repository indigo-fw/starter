import { renderModuleNavigation } from '../indigo/module-navigation';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { expect, it } from 'vitest';

function metadata(source: string): Record<string, unknown> {
  const exports: Record<string, unknown> = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  runInNewContext(compiled.outputText, { exports }, { timeout: 1000 });
  return exports;
}

it('records installed modules independently of whether they contribute admin navigation', () => {
  const source = renderModuleNavigation([{ id: 'core-without-navigation' }]);
  const value = metadata(source);
  expect(value.INSTALLED_MODULE_IDS).toEqual(['core-without-navigation']);
  expect(value.MODULE_NAV_ITEMS).toEqual([]);
  expect(source).not.toContain('core-store');
});

it('keeps store presence and its existing admin navigation when installed', () => {
  const item = {
    groupId: 'content',
    name: 'Store',
    href: '/dashboard/store',
    icon: 'ShoppingBag',
  };
  const value = metadata(
    renderModuleNavigation([{ id: 'core-store', navItems: [item] }])
  );
  expect(value.INSTALLED_MODULE_IDS).toEqual(['core-store']);
  expect(value.MODULE_NAV_ITEMS).toEqual([item]);
});

it('preserves names and paths with quotes or newlines as inert generated data', () => {
  const item = {
    groupId: 'content',
    name: 'Owner\'s "shop"\nnext line',
    href: '/store?name="sample"',
    icon: 'ShoppingBag',
  };
  const value = metadata(
    renderModuleNavigation([{ id: 'core-store', navItems: [item] }])
  );
  expect(value.MODULE_NAV_ITEMS).toEqual([item]);
});

it('emits a usable empty metadata module without imports or a paid implementation', () => {
  const source = renderModuleNavigation([]);
  const value = metadata(source);
  expect(value.INSTALLED_MODULE_IDS).toEqual([]);
  expect(value.MODULE_NAV_ITEMS).toEqual([]);
  expect(source).not.toMatch(/\bimport\b/);
});
