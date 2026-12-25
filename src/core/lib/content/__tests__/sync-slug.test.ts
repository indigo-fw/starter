// @vitest-environment node
import { syncContentFiles } from '../sync';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';

import type { DbClient } from '@/server/db';

vi.mock('fs', () => ({
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  statSync: vi.fn(),
  existsSync: vi.fn(),
}));
vi.mock('@/core/crud/content-revisions', () => ({
  createRevision: vi.fn(),
  pickSnapshot: vi.fn(),
}));
const values = vi.fn();
function database() {
  const chain = {
    from: () => chain,
    where: () => chain,
    groupBy: () => chain,
    having: async () => [],
    limit: async () => [],
  };
  return {
    select: () => chain,
    insert: () => ({ values }),
  } as unknown as DbClient;
}
beforeEach(() => {
  vi.clearAllMocks();
  values.mockResolvedValue([]);
  (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
  (readdirSync as ReturnType<typeof vi.fn>).mockImplementation(
    (input: unknown) =>
      basename(String(input)) === 'content' ? ['en'] : ['homepage.md']
  );
  (statSync as ReturnType<typeof vi.fn>).mockImplementation(
    (input: unknown) => ({
      isDirectory: () => !String(input).endsWith('.md'),
      mtime: new Date('2026-11-01T00:00:00Z'),
    })
  );
});
const options = {
  contentTypes: [{ id: 'page', postType: 1, listSegment: 'pages' }],
  locales: ['en'],
};
it('imports explicit homepage slug, SEO and body at the root while preserving placeholders', async () => {
  (readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
    "---\nslug: ''\ntitle: Home\nseoTitle: 'Companions | %SITE_NAME%'\ndescription: 'Chat and create'\nnoindex: true\n---\nRoot body %SITE_NAME%"
  );
  expect(await syncContentFiles(database(), options)).toMatchObject({
    created: 1,
    updated: 0,
  });
  expect(values).toHaveBeenCalledWith(
    expect.objectContaining({
      slug: '',
      title: 'Home',
      seoTitle: 'Companions | %SITE_NAME%',
      metaDescription: 'Chat and create',
      content: 'Root body %SITE_NAME%',
      noindex: true,
      lang: 'en',
    })
  );
});
it.each([
  ['slug: translated-home\n', 'translated-home'],
  ['', 'homepage'],
])(
  'preserves explicit and filename-derived slug identities: %s',
  async (frontmatter, slug) => {
    (readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
      '---\n' + frontmatter + 'title: Home\n---\nBody'
    );
    await syncContentFiles(database(), options);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ slug }));
  }
);
it('uses the source filename for an untitled root page instead of an empty title', async () => {
  (readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
    "---\nslug: ''\n---\nBody"
  );
  await syncContentFiles(database(), options);
  expect(values).toHaveBeenCalledWith(
    expect.objectContaining({ slug: '', title: 'Homepage' })
  );
});
it.each([
  'slug: true',
  'slug: 123',
  'slug: [' + 'x'.repeat(10) + ']',
  'slug: ' + 'x'.repeat(256),
])(
  'rejects malformed or unbounded explicit slug before database writes',
  async (override) => {
    (readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
      '---\n' + override + '\ntitle: Home\n---\nBody'
    );
    await expect(syncContentFiles(database(), options)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(values).not.toHaveBeenCalled();
  }
);
it('keeps dry-run read-only for explicit homepage content', async () => {
  (readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
    "---\nslug: ''\ntitle: Home\n---\nBody"
  );
  expect(
    await syncContentFiles(database(), { ...options, dryRun: true })
  ).toMatchObject({ created: 1 });
  expect(values).not.toHaveBeenCalled();
});
