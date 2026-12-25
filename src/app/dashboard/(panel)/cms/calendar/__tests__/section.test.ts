import { calendarSection } from '../section';
import { expect, it } from 'vitest';

import { PostType } from '@/core/types/cms';

it('finds the section of posts by their post type and of other content by its id', () => {
  expect(calendarSection('post', PostType.PAGE)).toBe('pages');
  expect(calendarSection('post', PostType.BLOG)).toBe('blog');
  expect(calendarSection('category', null)).toBe('categories');
});

it('gives no section for a type that is no longer declared', () => {
  expect(calendarSection('post', 9999)).toBeNull();
  expect(calendarSection('gone')).toBeNull();
});
