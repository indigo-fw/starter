// @vitest-environment node
import {
  argumentNames,
  catalogueProblems,
  checkCatalogues,
} from '../i18n/catalogue-check.mjs';
import { describe, expect, it } from 'vitest';

describe('catalogue guard', () => {
  it('reads argument names, ignoring quoted text and plural branches', () => {
    expect(argumentNames('Page {page} of {totalPages}')).toEqual([
      'page',
      'totalPages',
    ]);
    expect(
      argumentNames('{count, plural, one {# item} other {# items in {value}}}')
    ).toEqual(['count', 'value']);
    expect(argumentNames("Use '{literal}' braces")).toEqual([]);
  });

  it('reports dropped, extra and unparseable placeholders', () => {
    const english = {
      General: {
        'Page {page} of {totalPages}': 'Page {page} of {totalPages}',
        'Continue with your {site} account':
          'Continue with your {site} account',
        Hello: 'Hello',
        '1 item': '{count, plural, one {# item} other {# items}}',
      },
    };
    const german = {
      General: {
        'Page {page} of {totalPages}': 'Seite {page}',
        'Continue with your {site} account':
          'Mit Ihrem {seite}-Konto fortfahren',
        Hello: 'Hallo {name',
        '1 item': '{count, plural, one {# Artikel} other {# Artikel}}',
      },
    };
    const problems = catalogueProblems('de', german, english);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'Page {page} of {totalPages}: placeholders {page}'
        ),
        expect.stringContaining('{seite} instead of {site}'),
        expect.stringMatching(/de General:Hello: .*INVALID_MESSAGE/),
      ])
    );
    expect(problems.some((p) => p.includes('1 item'))).toBe(false);
  });

  it('flags visible Unicode escapes but preserves literal syntax from the source', () => {
    const source = {
      General: { Greeting: 'Hello', Example: String.raw`\u1234` },
    };
    expect(
      catalogueProblems(
        'es',
        {
          General: {
            Greeting: String.raw`\u00a1Hola!`,
            Example: source.General.Example,
          },
        },
        source
      )
    ).toEqual(['es General:Greeting: literal Unicode escape in translation']);
    expect(
      catalogueProblems('es', { General: { Greeting: '¡Hola!' } }, source)
    ).toEqual([]);
  });

  it('finds no problem in any shipped public or admin catalogue', () => {
    expect(checkCatalogues()).toEqual([]);
  }, 60_000);
});
