import { availableNavigationItems } from '../navigation';
import { describe, expect, it } from 'vitest';

describe('public navigation build availability', () => {
  const items = [
    { label: 'Public', url: '/public' },
    { label: 'Chat', url: '/characters', requires: ['core-chat'] },
    {
      label: 'Scenes',
      url: '/roleplay',
      requires: ['core-chat', 'core-chat-scenes'],
    },
  ];

  it('retains ordinary links without optional modules', () => {
    expect(availableNavigationItems(items, [])).toEqual([items[0]]);
  });

  it('requires every module and preserves authored order', () => {
    expect(availableNavigationItems(items, ['core-chat'])).toEqual(
      items.slice(0, 2)
    );
    expect(
      availableNavigationItems(items, ['core-chat-scenes', 'core-chat'])
    ).toEqual(items);
  });

  it('does not mutate config while filtering another build', () => {
    const before = structuredClone(items);
    availableNavigationItems(items, []);
    expect(items).toEqual(before);
    expect(availableNavigationItems([], ['core-chat'])).toEqual([]);
  });
});
