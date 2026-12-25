import { getCachedCompiledContent } from '../content/renderer';
import {
  getContentVarDefs,
  invalidateContentVarsCache,
  preloadContentVars,
  resolveContentVars,
  resolveContentVarsAsync,
  resolveRecordVarsAsync,
} from '../content/vars';
import { createPostgresClient } from '../infra/postgres';
import { compileMdx } from '../markdown/mdx-compiler';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import type { DrizzleDB } from '@/server/db';
import * as schema from '@/server/db/schema';
import { cmsOptions } from '@/server/db/schema/cms';

vi.mock('../content/loader', () => ({
  findFileContent: () => ({
    locale: 'de',
    slug: 'test-page',
    updatedAt: new Date(1),
    frontmatter: {
      title: '%LABEL%',
      seoTitle: '%LABEL% details',
      description: '%LABEL% summary',
      imageAlt: '%LABEL% photo',
      image: '/keep/%LABEL%',
    },
    content: '## %LABEL%\n\n%CURRENT_DATE%',
  }),
}));
const runtime = vi.hoisted(() => ({ db: undefined as DrizzleDB | undefined }));
vi.mock('@/core/lib/infra/redis', () => ({
  getPublisher: () => null,
  getSubscriber: () => null,
}));
vi.mock('@/server/db', () => ({
  get db() {
    if (!runtime.db) throw new Error('Synthetic database unavailable');
    return runtime.db;
  },
}));
vi.mock('@/config/site', () => ({
  clientEnv: {
    siteName: 'Fallback site',
    appUrl: 'https://fallback.example.invalid',
  },
  siteDefaults: {
    companyName: 'Fallback company',
    contactEmail: 'fallback@example.invalid',
  },
}));
const scope = 'content_vars_' + crypto.randomUUID().replaceAll('-', '');
let created = false;
let client: ReturnType<typeof createPostgresClient>;
function db() {
  if (!runtime.db) throw new Error('Synthetic database unavailable');
  return runtime.db;
}
beforeAll(async () => {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('Disposable database required');
  const url = new URL(raw);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/indigo_test_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error('Disposable local database required');
  client = createPostgresClient(raw, {
    max: 1,
    onnotice: () => {},
    connection: { search_path: scope },
  });
  await client.unsafe('CREATE SCHEMA ' + scope);
  created = true;
  runtime.db = drizzle(client, { schema });
  await client.unsafe(
    'CREATE TABLE cms_options(key varchar(255) PRIMARY KEY,value jsonb,updated_at timestamp NOT NULL DEFAULT now())'
  );
});
beforeEach(async () => {
  invalidateContentVarsCache();
  await db().delete(cmsOptions);
});
afterAll(async () => {
  invalidateContentVarsCache();
  if (client) {
    try {
      if (created) await client.unsafe('DROP SCHEMA ' + scope + ' CASCADE');
    } finally {
      await client.end();
    }
  }
});

it('resolves saved built-in and custom values through native PostgreSQL', async () => {
  await db()
    .insert(cmsOptions)
    .values([
      { key: 'site.name', value: 'Saved site' },
      { key: 'company.name', value: 'Saved company' },
      { key: 'company.contact_email', value: 'saved@example.invalid' },
      { key: 'site.social.discord', value: 'https://discord.example.invalid' },
      { key: 'var.product_name', value: 'Saved custom product' },
      { key: 'var.NON_STRING', value: { private: true } },
      { key: 'unrelated.secret', value: 'Must not become a variable' },
    ]);
  expect(
    await resolveContentVarsAsync(
      '%SITE_NAME% | %COMPANY_NAME% | %CONTACT_EMAIL% | %SOCIAL_DISCORD% | %PRODUCT_NAME% | %NON_STRING%'
    )
  ).toBe(
    'Saved site | Saved company | saved@example.invalid | https://discord.example.invalid | Saved custom product | %NON_STRING%'
  );
  expect(
    getContentVarDefs().find((value) => value.key === 'PRODUCT_NAME')?.value
  ).toBe('Saved custom product');
  expect(
    getContentVarDefs().some(
      (value) => value.value === 'Must not become a variable'
    )
  ).toBe(false);
});

it('warms synchronous renders and refreshes saved values after invalidation', async () => {
  await db()
    .insert(cmsOptions)
    .values({ key: 'company.name', value: 'Original company' });
  await preloadContentVars();
  expect(resolveContentVars('%COMPANY_NAME%')).toBe('Original company');
  await db()
    .update(cmsOptions)
    .set({ value: 'Updated company' })
    .where(eq(cmsOptions.key, 'company.name'));
  expect(await resolveContentVarsAsync('%COMPANY_NAME%')).toBe(
    'Original company'
  );
  invalidateContentVarsCache();
  expect(await resolveContentVarsAsync('%COMPANY_NAME%')).toBe(
    'Updated company'
  );
  expect(resolveContentVars('%COMPANY_NAME%')).toBe('Updated company');
  await db()
    .update(cmsOptions)
    .set({ value: 'Published company' })
    .where(eq(cmsOptions.key, 'company.name'));
  invalidateContentVarsCache();
  expect(
    await resolveRecordVarsAsync(
      { seoTitle: '%COMPANY_NAME%', description: 'By %COMPANY_NAME%' },
      'en'
    )
  ).toEqual({
    seoTitle: 'Published company',
    description: 'By Published company',
  });
});

it('retains configured defaults and unknown placeholders when options are absent', async () => {
  expect(
    await resolveContentVarsAsync('%SITE_NAME% | %COMPANY_NAME% | %UNKNOWN%')
  ).toBe('Fallback site | Fallback company | %UNKNOWN%');
});

it('renders a cold file and a settings edit with the same MDX timestamp and no warmup', async () => {
  await db().insert(cmsOptions).values({ key: 'var.label', value: 'First' });
  for (const label of ['First', 'Second']) {
    const page = await getCachedCompiledContent('test-page', 'de');
    expect(page?.content.frontmatter).toEqual({
      title: label,
      seoTitle: label + ' details',
      description: label + ' summary',
      imageAlt: label + ' photo',
      image: '/keep/%LABEL%',
    });
    expect(page?.html).toContain(label);
    expect(page?.html).toContain(
      new Date().toLocaleDateString('de', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      })
    );
    expect(await compileMdx('**%LABEL%**', 'doc-key', 'de')).toContain(
      '<strong>' + label + '</strong>'
    );
    if (label === 'First') {
      await db()
        .update(cmsOptions)
        .set({ value: 'Second' })
        .where(eq(cmsOptions.key, 'var.label'));
      invalidateContentVarsCache();
    }
  }
  expect(await compileMdx('Different source', 'doc-key', 'de')).toContain(
    'Different source'
  );
});

it('inserts settings as literal text, including MDX attributes and links', async () => {
  await db()
    .insert(cmsOptions)
    .values([
      { key: 'var.label', value: '**Example** {value} <b>name</b>' },
      { key: 'var.url', value: 'https://example.invalid' },
      { key: 'var.bad', value: 'javascript:void(0)' },
    ]);
  const html = await compileMdx(
    '## %LABEL%\n\n[View](%URL%/doc)\n\n[Other](%BAD%)\n\n<Tab label="%LABEL%">Hello</Tab>'
  );
  expect(html).toContain('**Example** {value}');
  expect(html).toContain('**Example** {value} &#x3C;b>name&#x3C;/b></a>');
  expect(html).toContain('**Example** {value} &#x3C;b>name&#x3C;/b></button>');
  expect(html).not.toContain('javascript:');
  expect(html).toContain('href="https://example.invalid/doc"');
  expect(html).toContain('data-tab-label="**Example**');
  expect(html).not.toContain('docs-compile-error');
});
