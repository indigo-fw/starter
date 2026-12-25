import { DocRenderer } from '../DocRenderer';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { PostCard } from '@/core/components/PostCard';
import { createTranslationFunction } from '@/core/lib/i18n/translation-shared';

afterEach(cleanup);

const updatedAt = new Date('2026-10-20T12:00:00Z');
const doc = {
  title: 'Setup',
  metaDescription: null,
  renderedBody: '<p>Body</p>',
  updatedAt,
  source: 'mdx',
} as unknown as Parameters<typeof DocRenderer>[0]['doc'];

const GERMAN: Record<string, string> = {
  'Last updated: {date}': 'Zuletzt aktualisiert: {date}',
  'Source: {source} file': 'Quelle: {source}-Datei',
};
const german = createTranslationFunction((key, values) =>
  (GERMAN[key] ?? key).replace(/\{(\w+)\}/g, (m, n: string) =>
    values?.[n] === undefined ? m : String(values[n])
  )
);

it('renders the docs footer in the page language', () => {
  const { container } = render(
    <DocRenderer doc={doc} locale="de" __={german} />
  );
  const footer = container.querySelector('footer')!.textContent!;
  expect(footer).toContain(
    `Zuletzt aktualisiert: ${updatedAt.toLocaleDateString('de')}`
  );
  expect(footer).toContain('Quelle: mdx-Datei');
});

it('keeps the English footer without a translator', () => {
  const { container } = render(<DocRenderer doc={doc} />);
  expect(container.querySelector('footer')!.textContent).toContain(
    'Last updated:'
  );
});

it('formats the post card date for its locale', () => {
  const { container } = render(
    <PostCard
      title="Hallo"
      href="/de/blog/hallo"
      publishedAt={updatedAt}
      locale="de"
    />
  );
  expect(container.textContent).toContain(
    updatedAt.toLocaleDateString('de', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })
  );
});
