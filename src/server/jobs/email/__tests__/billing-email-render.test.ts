import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

import { type EmailBranding, renderTemplate } from '@/core/lib/email';
import { LOCALES } from '@/lib/constants';
import { TEMPLATE_NAMES } from '@/server/jobs/email';

vi.mock('@/core/lib/infra/queue', () => ({
  createQueue: () => null,
  createWorker: () => null,
}));
vi.mock('nodemailer', () => ({ default: { createTransport: vi.fn() } }));
const brand: EmailBranding = {
  siteName: 'Example',
  siteUrl: 'https://brand.example.test',
  contactEmail: 'test@example.invalid',
  logoUrl: '',
  brandColor: '#234567',
};
const billingUrl = brand.siteUrl + '/account/billing';
it.each(['today', 'tomorrow', 'in 3 days'])(
  'renders the owner calendar phrase %s in the reminder',
  async (expiresIn) => {
    const { html } = await renderTemplate(
      'subscription-expiring',
      { planName: 'Test', expiresIn, billingUrl },
      'en',
      brand
    );
    expect(html).toContain('<strong>' + expiresIn + '</strong>');
    expect(html).toContain('href="' + billingUrl + '"');
    expect(html).not.toContain('{{');
  }
);
it.each(['subscription-expired', 'subscription-canceled'] as const)(
  'does not imply an account-wide downgrade for %s',
  async (template) => {
    const { html } = await renderTemplate(
      template,
      { planName: 'Test', billingUrl },
      'en',
      brand
    );
    expect(html).toContain('href="' + billingUrl + '"');
    expect(html).not.toMatch(/downgraded|free plan/i);
  }
);
it.each([
  ['1', ''],
  ['3', 's'],
])(
  'renders a %s day trial notice with the correct brand link',
  async (daysLeft, daysPlural) => {
    const pricingUrl = brand.siteUrl + '/pricing';
    expect(TEMPLATE_NAMES).toContain('trial-ending');
    const { subject, html } = await renderTemplate(
      'trial-ending',
      {
        planName: 'Premium',
        firstName: 'Sam',
        daysLeft,
        daysPlural,
        pricingUrl,
      },
      'en',
      brand
    );
    expect(subject).toBe(
      'Your trial ends in ' + daysLeft + ' day' + daysPlural
    );
    expect(html).toContain('href="' + pricingUrl + '"');
    expect(html).not.toContain('{{');
  }
);

it.each(LOCALES)(
  'renders four owner notices in %s with escaped plan and the correct action',
  async (locale) => {
    const subjects = new Set<string>();
    const pricingUrl = brand.siteUrl + '/pricing';
    for (const name of [
      'subscription-expiring',
      'subscription-expired',
      'subscription-canceled',
      'trial-ending',
    ]) {
      expect(existsSync('emails/' + locale + '/' + name + '.html')).toBe(true);
      const vars = {
        planName: 'Test <Gold>',
        firstName: 'Sam',
        daysLeft: '3',
        daysPlural: 's',
        expiresIn: 'in 3 days',
        endsAt: '24.12.2026 10:00 UTC',
        pricingUrl,
        billingUrl,
      };
      const { subject, html } = await renderTemplate(name, vars, locale, brand);
      expect(subject).toBeTruthy();
      subjects.add(subject);
      expect(html).toContain('Test &lt;Gold&gt;');
      expect(html).toContain(
        'href="' + (name === 'trial-ending' ? pricingUrl : billingUrl) + '"'
      );
      expect(html).not.toContain(
        'href="' + (name === 'trial-ending' ? billingUrl : pricingUrl) + '"'
      );
      expect(subject + html).not.toContain('{{');
      if (locale !== 'en') {
        expect(html).toContain('<div lang="' + locale + '">');
        if (name === 'subscription-expiring' || name === 'trial-ending')
          expect(html).toContain(vars.endsAt);
        expect(html).not.toContain(vars.expiresIn);
      }
    }
    expect(subjects.size).toBe(4);
  }
);
