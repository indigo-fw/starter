import { CmsContent } from '../CmsContent';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The content variables module reads site options; keep it off the database.
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/server/db/schema/cms', () => ({ cmsOptions: {} }));
vi.mock('@/core/lib/infra/scope', () => ({ getScope: () => null }));

const at = new Date('2026-10-25T12:00:00Z');
const long = { year: 'numeric', month: 'long', day: 'numeric' } as const;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at);
});
afterEach(() => vi.useRealTimers());

it('resolves %CURRENT_DATE% in the given locale', () => {
  const html = renderToString(
    <CmsContent content="Stand: %CURRENT_DATE%" components={{}} locale="de" />
  );
  expect(html).toContain(`Stand: ${at.toLocaleDateString('de', long)}`);
});

it('keeps the English date without a locale', () => {
  const html = renderToString(
    <CmsContent content="As of %CURRENT_DATE%" components={{}} />
  );
  expect(html).toContain(`As of ${at.toLocaleDateString('en-US', long)}`);
});

it('does not expand tokens inside a previously resolved setting', () => {
  expect(
    renderToString(
      <CmsContent
        resolved
        content="Literal %CURRENT_DATE%"
        components={{}}
        locale="de"
      />
    )
  ).toContain('Literal %CURRENT_DATE%');
});
