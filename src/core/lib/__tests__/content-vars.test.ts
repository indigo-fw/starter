import {
  getContentVarDefs,
  initContentVarsSync,
  invalidateContentVarsCache,
  resolveContentVars,
  resolveRecordVars,
  resolveRecordVarsAsync,
} from '../content/vars';
import { describe, expect, it, vi } from 'vitest';

// Mock external dependencies so the module can be imported without DB/Redis
const mock = vi.hoisted(() => ({
  limit: vi.fn(),
  publish: vi.fn().mockResolvedValue(1),
  subscribe: vi.fn().mockResolvedValue(1),
  on: vi.fn(),
}));
vi.mock('@/server/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: mock.limit }) }) }),
  },
}));
vi.mock('@/core/lib/infra/redis', () => ({
  getPublisher: () => mock,
  getSubscriber: () => mock,
}));
vi.mock('@/server/db/schema/cms', () => ({ cmsOptions: {} }));
vi.mock('@/core/lib/infra/scope', () => ({
  getScope: () => null,
  getScopedKey: (...parts: string[]) => parts.join(':'),
}));
vi.mock('@/config/site', () => ({
  clientEnv: { siteName: 'TestSite', appUrl: 'https://test.example.com' },
  siteDefaults: {
    companyName: 'Test Corp',
    companyAddress: '123 Test Street',
    companyId: 'TC-001',
    companyJurisdiction: 'Testland',
    contactEmail: 'hello@test.example.com',
    companyVat: 'VAT123',
    companyPhone: '+1-555-0100',
    companyCountry: 'Testlandia',
    supportEmail: 'support@test.example.com',
  },
}));

describe('resolveContentVars', () => {
  it('replaces %SITE_NAME% with the configured site name', () => {
    const result = resolveContentVars('Welcome to %SITE_NAME%!');
    expect(result).toBe('Welcome to TestSite!');
  });

  it('replaces %SITE_URL% with the configured site URL', () => {
    const result = resolveContentVars('Visit %SITE_URL%');
    expect(result).toBe('Visit https://test.example.com');
  });

  it('replaces %COMPANY_NAME% with the configured company name', () => {
    const result = resolveContentVars('Copyright %COMPANY_NAME%');
    expect(result).toBe('Copyright Test Corp');
  });

  it('replaces multiple different placeholders in one string', () => {
    const result = resolveContentVars(
      '%SITE_NAME% is operated by %COMPANY_NAME% (%CONTACT_EMAIL%)'
    );
    expect(result).toBe(
      'TestSite is operated by Test Corp (hello@test.example.com)'
    );
  });

  it('replaces the same placeholder appearing multiple times', () => {
    const result = resolveContentVars('%SITE_NAME% - %SITE_NAME%');
    expect(result).toBe('TestSite - TestSite');
  });

  it('replaces %CURRENT_YEAR% with the current year', () => {
    const result = resolveContentVars('Copyright %CURRENT_YEAR%');
    const year = new Date().getFullYear().toString();
    expect(result).toBe(`Copyright ${year}`);
  });

  // Fast path — no percent sign
  it('returns input unchanged when no % is present (fast path)', () => {
    const input = 'No placeholders here at all';
    const result = resolveContentVars(input);
    expect(result).toBe(input);
    // Verify reference identity (fast path returns the same string object)
    expect(result).toBe(input);
  });

  // Unknown placeholders
  it('leaves unknown placeholders as-is', () => {
    const result = resolveContentVars('Hello %NONEXISTENT_VAR%');
    expect(result).toBe('Hello %NONEXISTENT_VAR%');
  });

  it('replaces known placeholders but leaves unknown ones intact', () => {
    const result = resolveContentVars('%SITE_NAME% and %UNKNOWN%');
    expect(result).toBe('TestSite and %UNKNOWN%');
  });

  // Edge cases
  it('returns empty string for empty string input', () => {
    expect(resolveContentVars('')).toBe('');
  });

  it('handles a string that is only a placeholder', () => {
    expect(resolveContentVars('%COMPANY_ADDRESS%')).toBe('123 Test Street');
  });

  it('handles percent signs that are not placeholders', () => {
    // Single percent or non-word characters between percents
    const result = resolveContentVars('100% of users at %SITE_NAME%');
    expect(result).toContain('100% of users at TestSite');
  });

  it('handles adjacent placeholders with no separator', () => {
    const result = resolveContentVars('%SITE_NAME%%SITE_URL%');
    expect(result).toBe('TestSitehttps://test.example.com');
  });
});

describe('resolveRecordVars', () => {
  it('resolves placeholders in all string fields', () => {
    const record = {
      title: 'Welcome to %SITE_NAME%',
      body: 'Contact us at %CONTACT_EMAIL%',
    };
    const result = resolveRecordVars(record);
    expect(result.title).toBe('Welcome to TestSite');
    expect(result.body).toBe('Contact us at hello@test.example.com');
  });

  it('passes through non-string fields unchanged', () => {
    const record = {
      title: '%SITE_NAME%',
      count: 42,
      active: true,
      tags: ['a', 'b'],
    };
    const result = resolveRecordVars(record);
    expect(result.title).toBe('TestSite');
    expect(result.count).toBe(42);
    expect(result.active).toBe(true);
    expect(result.tags).toEqual(['a', 'b']);
  });

  it('returns record as-is when no string fields contain %', () => {
    const record = { title: 'No vars', count: 1 };
    const result = resolveRecordVars(record);
    expect(result).toBe(record); // same reference — fast path
  });
});

describe('getContentVarDefs', () => {
  it('returns an array of variable definitions', () => {
    const defs = getContentVarDefs();
    expect(Array.isArray(defs)).toBe(true);
    expect(defs.length).toBeGreaterThan(0);
  });

  it('includes SITE_NAME with the correct label and value', () => {
    const defs = getContentVarDefs();
    const siteName = defs.find((d) => d.key === 'SITE_NAME');
    expect(siteName).toBeDefined();
    expect(siteName!.label).toBe('Site Name');
    expect(siteName!.value).toBe('TestSite');
  });

  it('includes CURRENT_YEAR', () => {
    const defs = getContentVarDefs();
    const year = defs.find((d) => d.key === 'CURRENT_YEAR');
    expect(year).toBeDefined();
    expect(year!.label).toBe('Current Year');
    expect(year!.value).toBe(new Date().getFullYear().toString());
  });

  it('each definition has key, label, and value', () => {
    const defs = getContentVarDefs();
    for (const def of defs) {
      expect(typeof def.key).toBe('string');
      expect(typeof def.label).toBe('string');
      expect(typeof def.value).toBe('string');
    }
  });
});

describe('resolveContentVars with a locale', () => {
  const at = new Date('2026-10-25T12:00:00Z');
  const long = { year: 'numeric', month: 'long', day: 'numeric' } as const;

  it('formats %CURRENT_DATE% for the given locale and keeps English without one', () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    try {
      expect(resolveContentVars('Stand: %CURRENT_DATE%', 'de')).toBe(
        `Stand: ${at.toLocaleDateString('de', long)}`
      );
      expect(resolveContentVars('%CURRENT_DATE%', 'sk')).toBe(
        at.toLocaleDateString('sk', long)
      );
      expect(resolveContentVars('%CURRENT_DATE%')).toBe(
        at.toLocaleDateString('en-US', long)
      );
      // Other variables do not depend on the locale.
      expect(resolveContentVars('%SITE_NAME%', 'de')).toBe('TestSite');
    } finally {
      vi.useRealTimers();
    }
  });
});

it('retries failed option reads and resolves all SEO fields from one consistent snapshot', async () => {
  await initContentVarsSync();
  invalidateContentVarsCache();
  mock.limit
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce([{ key: 'company.name', value: 'New company' }]);
  const plain = { title: 'text' };
  expect(await resolveRecordVarsAsync(plain)).toBe(plain);
  const input = {
    title: '%COMPANY_NAME%',
    content: 'By %COMPANY_NAME% %NOT_SET%',
    noindex: true,
  };
  expect((await resolveRecordVarsAsync(input)).title).toBe('Test Corp');
  expect(await resolveRecordVarsAsync(input)).toEqual({
    title: 'New company',
    content: 'By New company %NOT_SET%',
    noindex: true,
  });
  expect(resolveContentVars('%COMPANY_NAME%')).toBe('New company');
  expect(input.title).toBe('%COMPANY_NAME%');
  expect(mock.limit).toHaveBeenCalledTimes(2);
  const receive = mock.on.mock.calls.find(
    ([event]) => event === 'message'
  )?.[1];
  expect(receive).toBeTypeOf('function');
  receive('content-vars:invalidate');
  expect(resolveContentVars('%COMPANY_NAME%')).toBe('Test Corp');
  expect(mock.publish).toHaveBeenCalledWith('content-vars:invalidate', '1');
});

it('keeps inherited properties literal and advances calendar values within the cache lifetime', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59));
    mock.limit.mockResolvedValueOnce([]);
    invalidateContentVarsCache();
    expect(
      (
        await resolveRecordVarsAsync({
          text: '%CURRENT_YEAR% %constructor% %__proto__%',
        })
      ).text
    ).toBe('2026 %constructor% %__proto__%');
    vi.setSystemTime(new Date(2027, 0, 1, 0, 1));
    expect(resolveContentVars('%CURRENT_DATE% %CURRENT_YEAR%')).toBe(
      'January 1, 2027 2027'
    );
    expect(resolveContentVars('%toString%')).toBe('%toString%');
  } finally {
    vi.useRealTimers();
    invalidateContentVarsCache();
  }
});

it('renders settings as text and keeps quotes inside the tab label', async () => {
  const { compileMdx } = await import('../markdown/mdx-compiler');
  const label = '**Example** "hello" {value} <b>name</b>';
  invalidateContentVarsCache();
  mock.limit.mockResolvedValueOnce([{ key: 'var.label', value: label }]);
  try {
    const html = await compileMdx(
      '## %LABEL%\n\n<Tab label="%LABEL%">Hello</Tab>'
    );
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.querySelector('h2')?.textContent).toBe(label);
    expect(
      doc.querySelector('[data-tab-label]')?.getAttribute('data-tab-label')
    ).toBe(label);
    expect(doc.querySelector('button')?.textContent).toBe(label);
    expect(doc.querySelector('b,strong')).toBeNull();
  } finally {
    invalidateContentVarsCache();
  }
}, 30_000);

it('discards an option read invalidated before it resolves and bounds retries', async () => {
  const obsolete = async () => {
    invalidateContentVarsCache();
    return [{ key: 'var.label', value: 'withdrawn' }];
  };
  const read = () => resolveRecordVarsAsync({ text: '%LABEL%' });
  invalidateContentVarsCache();
  try {
    mock.limit
      .mockClear()
      .mockImplementationOnce(obsolete)
      .mockResolvedValueOnce([{ key: 'var.label', value: 'updated' }]);
    expect((await read()).text).toBe('updated');
    expect((await read()).text).toBe('updated');
    expect(mock.limit).toHaveBeenCalledTimes(2);
    invalidateContentVarsCache();
    mock.limit
      .mockClear()
      .mockImplementationOnce(obsolete)
      .mockImplementationOnce(obsolete);
    expect((await read()).text).toBe('%LABEL%');
    expect(mock.limit).toHaveBeenCalledTimes(2);
  } finally {
    invalidateContentVarsCache();
  }
});
