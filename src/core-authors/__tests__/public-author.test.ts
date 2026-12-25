import {
  isPublicAuthorSlug,
  publicAuthorAvatar,
  publicAuthorLinks,
  publicAuthorPath,
} from '../lib/public-author';
import { expect, it } from 'vitest';

it('accepts bounded slug segments and encodes Unicode only once', () => {
  expect(isPublicAuthorSlug('michal-hrebik')).toBe(true);
  expect(isPublicAuthorSlug('šárka-2')).toBe(true);
  expect(isPublicAuthorSlug('author.name')).toBe(true);
  expect(publicAuthorPath('šárka-2')).toBe('/author/%C5%A1%C3%A1rka-2');
  for (const slug of [
    '..',
    'name/sub',
    'name%2fsub',
    'name#sub',
    'name?',
    'a b',
    'a'.repeat(256),
  ]) {
    expect(isPublicAuthorSlug(slug)).toBe(false);
  }
});

it('drops corrupt, executable and credential-bearing social URLs', () => {
  expect(publicAuthorLinks('{')).toEqual([]);
  expect(publicAuthorLinks('["https://example.test"]')).toEqual([]);
  expect(
    publicAuthorLinks(
      JSON.stringify({
        website: 'javascript:alert(1)',
        twitter: '@example',
        github: 'https://user:secret@example.test',
        linkedin: 'https://example.test/profile',
      })
    )
  ).toEqual([
    { label: 'X', url: 'https://x.com/example' },
    { label: 'LinkedIn', url: 'https://example.test/profile' },
  ]);
});

it('only renders safe absolute web and same-origin relative avatars', () => {
  expect(publicAuthorAvatar('/media/avatar.png')).toBe('/media/avatar.png');
  expect(publicAuthorAvatar('https://example.test/avatar.png')).toBe(
    'https://example.test/avatar.png'
  );
  expect(publicAuthorAvatar('//example.test/avatar.png')).toBeUndefined();
  expect(publicAuthorAvatar('/\\example.test/avatar.png')).toBeUndefined();
  expect(publicAuthorAvatar('data:text/html,test')).toBeUndefined();
});
