import { sentFromSameHost } from '../same-host';
import { expect, it } from 'vitest';

const check = (origin?: string, host?: string) =>
  sentFromSameHost(
    new Headers({ ...(origin && { origin }), ...(host && { host }) })
  );

it('accepts a page on the public host whatever the internal address is', () => {
  expect(check('https://site.example', 'site.example')).toBe(true);
  expect(check('https://site.example', 'Site.Example')).toBe(true);
  expect(check('http://localhost:3030', 'localhost:3030')).toBe(true);
});
it.each([
  [undefined, 'site.example'],
  ['https://site.example', undefined],
  ['null', 'site.example'],
  ['https://other.example', 'site.example'],
  ['https://sub.site.example', 'site.example'],
  ['https://site.example.other.example', 'site.example'],
  ['http://localhost:3031', 'localhost:3030'],
])('refuses origin %s on host %s', (origin, host) => {
  expect(check(origin, host)).toBe(false);
});
