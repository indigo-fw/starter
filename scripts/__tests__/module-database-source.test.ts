// @vitest-environment node
import type { ModuleDatabaseDefinition } from '../../src/core/lib/module/database-plan';
import {
  parseGeneratedModuleDatabaseDefinitions,
  renderModuleDatabaseDefinitions,
} from '../indigo/module-database';
import { describe, expect, it } from 'vitest';

const definitions: ModuleDatabaseDefinition[] = [
  { id: 'core', requires: [], migrations: [] },
  {
    id: 'core-chat',
    requires: ['core'],
    migrations: [{ id: '0001_example', sha256: 'a'.repeat(64), bytes: 42 }],
  },
];

// Exercise the parser independently of the generator's own strict validation.
function uncheckedSource(value: unknown) {
  return renderModuleDatabaseDefinitions([]).replace(
    ' = [] as const',
    ' = ' + JSON.stringify(value, null, 2) + ' as const'
  );
}
describe('generated module database metadata', () => {
  it.each(['lf', 'crlf'])(
    'reads the exact %s generator output without changing input bytes',
    (ending) => {
      const canonical = renderModuleDatabaseDefinitions(definitions);
      const source =
        ending === 'lf' ? canonical : canonical.replaceAll('\n', '\r\n');
      const before = Buffer.from(source);
      expect(parseGeneratedModuleDatabaseDefinitions(source)).toEqual(
        definitions
      );
      expect(Buffer.from(source)).toEqual(before);
    }
  );
  it('renders reversed manifest keys in the reader order and refuses noncanonical input', () => {
    const source = [
      {
        requires: [],
        id: 'core',
        migrations: [{ id: '0001_example', bytes: 42, sha256: 'a'.repeat(64) }],
      },
    ];
    const output = renderModuleDatabaseDefinitions(source);
    expect(parseGeneratedModuleDatabaseDefinitions(output)).toEqual(source);
    const reordered = uncheckedSource(source);
    expect(() => parseGeneratedModuleDatabaseDefinitions(reordered)).toThrow(
      'generated data format'
    );
  });
  it('refuses executable expressions, imports and appended statements', () => {
    const source = renderModuleDatabaseDefinitions(definitions);
    for (const candidate of [
      source.replace(
        JSON.stringify(definitions, null, 2),
        '(() => { throw new Error("must never execute"); })()'
      ),
      'import "./start-server";\n' + source,
      source + 'process.exit(1);\n',
      source.replace(
        'export const MODULE_DATABASE_DEFINITIONS',
        'export const OTHER_DEFINITIONS'
      ),
    ])
      expect(() =>
        parseGeneratedModuleDatabaseDefinitions(candidate)
      ).toThrow();
  });
  it('refuses unknown fields, invalid identities and unbounded migration values', () => {
    for (const migration of [
      { id: '../escape', sha256: 'a'.repeat(64), bytes: 1 },
      { id: '0001_example', sha256: 'not-a-hash', bytes: 1 },
      { id: '0001_example', sha256: 'a'.repeat(64), bytes: 0 },
      { id: '0001_example', sha256: 'a'.repeat(64), bytes: 2097153 },
      { id: '0001_example', sha256: 'a'.repeat(64), bytes: 1, execute: true },
    ]) {
      const candidate = [{ id: 'core', requires: [], migrations: [migration] }];
      expect(() => renderModuleDatabaseDefinitions(candidate)).toThrow();
      expect(() =>
        parseGeneratedModuleDatabaseDefinitions(uncheckedSource(candidate))
      ).toThrow();
    }
  });
  it('refuses source/count limits and noncanonical metadata without evaluating it', () => {
    expect(() =>
      parseGeneratedModuleDatabaseDefinitions(' '.repeat(2097153))
    ).toThrow('size limit');
    expect(() =>
      parseGeneratedModuleDatabaseDefinitions(
        uncheckedSource(
          Array.from({ length: 129 }, () => definitions[0]).filter(
            (entry): entry is ModuleDatabaseDefinition => entry !== undefined
          )
        )
      )
    ).toThrow();
    const source = renderModuleDatabaseDefinitions(definitions);
    expect(() =>
      parseGeneratedModuleDatabaseDefinitions(
        source.replace('  "id"', '   "id"')
      )
    ).toThrow('generated data format');
  });
});
