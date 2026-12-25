import { accountSecurityNotice } from '../lib/account-notices';
import { expect, it } from 'vitest';

import { LOCALES } from '@/lib/constants';

const changes = [
  'remember',
  'enroll',
  'disable',
  'forget',
  'rotate',
  'recover',
  'addKey',
  'removeKey',
] as const;
it.each(LOCALES)('uses safe, distinct security notices in %s', (lang) => {
  const bodies = new Set<string>();
  for (const change of changes) {
    const notice = accountSecurityNotice(lang, change);
    expect(notice?.subject).toBeTruthy();
    expect(notice?.subject).not.toMatch(/[<>\r\n]/);
    expect(notice?.html).toMatch(
      new RegExp('^<div lang="' + lang + '"><p>[^<>]+</p><p>[^<>]+</p></div>$')
    );
    if (lang !== 'en') {
      const english = accountSecurityNotice('en', change);
      expect(notice?.subject).not.toBe(english?.subject);
      expect(notice?.html.split('</p>')[0]?.split('<p>')[1]).not.toBe(
        english?.html.split('</p>')[0]?.split('<p>')[1]
      );
    }
    if (change === 'remember') expect(notice?.html).toContain('30');
    if (notice) bodies.add(notice.html);
  }
  expect(bodies.size).toBe(changes.length);
});
it('ignores requests without a completed change and falls back to English on invalid locale', () => {
  for (const lang of [null, '', 'zz', '../sk', 'constructor', {}, 'SK'])
    expect(accountSecurityNotice(lang, 'forget')).toEqual(
      accountSecurityNotice('en', 'forget')
    );
  for (const action of [
    'status',
    'verify',
    'register',
    'setup',
    'cancelSetup',
    'authenticate',
  ] as const)
    expect(accountSecurityNotice('sk', action)).toBeUndefined();
});
