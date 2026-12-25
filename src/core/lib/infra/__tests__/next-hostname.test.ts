// @vitest-environment node
import { nextHostname } from '../next-hostname';
import { NextRequest } from 'next/server';
import { expect, it } from 'vitest';

it.each(['localhost', '127.0.0.1', '127.0.0.2', '[::1]', '::1'])(
  'keeps %s locale rewrites on the internal Next origin',
  (host) => {
    const base = 'http://' + nextHostname(host) + ':3000';
    const url = new NextRequest(
      'http://' + (host === '::1' ? '[::1]' : host) + ':3000/de/video-generator'
    ).nextUrl.clone();
    url.pathname = '/video-generator';
    expect(url.origin).toBe(base);
  }
);
it.each([
  '127.0.0.1.invalid',
  '0.0.0.0',
  '10.1.2.3',
  '[::]',
  'frontend',
  'flirt.example',
])('preserves %s without applying loopback rules', (host) => {
  expect(nextHostname(host)).toBe(host);
});
