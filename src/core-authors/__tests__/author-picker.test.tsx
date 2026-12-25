import { useState } from 'react';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { PostAuthorField } from '@/core/components/cms/PostAuthorField';
import { ContentSlot } from '@/generated/content-slots';

vi.mock('@/core-comments/components/CommentSection', () => ({
  CommentSection: () => null,
}));
vi.mock('@/lib/translations', () => ({
  useAdminTranslations: () => (value: string) => value,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: {
    authors: {
      candidates: {
        useQuery: () => ({
          isSuccess: true,
          data: [{ id: 'first', name: 'First author' }],
        }),
      },
    },
  },
}));

afterEach(cleanup);

it('keeps an assigned author visible outside the candidate results and sends ordered edits to the post form', () => {
  const changed = vi.fn();
  function Form() {
    const [authors, setAuthors] = useState([
      { id: 'older', name: 'Existing author' },
    ]);
    return (
      <PostAuthorField.Provider
        value={{
          authors,
          disabled: false,
          onChange: (value) => {
            changed(value);
            setAuthors(value);
          },
        }}
      >
        <ContentSlot
          slot="cms-post-authors"
          targetType="blog"
          targetId="fixture"
        />
      </PostAuthorField.Provider>
    );
  }
  render(<Form />);
  expect(
    screen.getByRole<HTMLInputElement>('checkbox', { name: 'Existing author' })
      .checked
  ).toBe(true);
  expect(changed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox', { name: 'First author' }));
  expect(changed).toHaveBeenLastCalledWith([
    { id: 'older', name: 'Existing author' },
    { id: 'first', name: 'First author' },
  ]);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Existing author' }));
  expect(changed).toHaveBeenLastCalledWith([
    { id: 'first', name: 'First author' },
  ]);
});
