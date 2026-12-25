import { createRef } from 'react';

import { RichTextEditor } from '../RichTextEditor';
import { CmsFormLoading } from '../cms/CmsFormShell';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { type EditorHandle, useEditorSubmit } from '@/core/hooks/useLinkPicker';
import { markdownToHtml } from '@/core/lib/markdown/markdown';

vi.mock('@/core/hooks', () => ({ usePrompt: () => vi.fn() }));
vi.mock('@/core/lib/i18n/translations', () => ({
  useAdminTranslations: () => (message: string) => message,
}));
vi.mock('@/lib/trpc/client', () => ({
  trpc: { cms: { contentVars: { useQuery: () => ({ data: [] }) } } },
}));

const rangeLayout = ['getBoundingClientRect', 'getClientRects'] as const;
const originalRangeLayout = rangeLayout.map((name) =>
  Object.getOwnPropertyDescriptor(Range.prototype, name)
);
beforeEach(() => {
  localStorage.clear();
  vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 600, 300)
  );
  // jsdom has no range layout; keep native editor commands and serialization real.
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(0, 0, 1, 20),
  });
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: () => [][Symbol.iterator](),
    }),
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  rangeLayout.forEach((name, index) => {
    const descriptor = originalRangeLayout[index];
    if (descriptor) Object.defineProperty(Range.prototype, name, descriptor);
    else Reflect.deleteProperty(Range.prototype, name);
  });
  localStorage.clear();
});

it('mounts the actual editor with headings, formatted text, links and stored content variables', async () => {
  const onChange = vi.fn();
  const { container } = render(
    <RichTextEditor
      content={
        '## Intro\n\n**Welcome** %COMPANY_NAME% [Details](https://example.test/details)'
      }
      onChange={onChange}
    />
  );
  await waitFor(() =>
    expect(container.querySelector('.ProseMirror')).not.toBeNull()
  );
  expect(screen.getByRole('heading', { level: 2, name: 'Intro' })).toBeTruthy();
  expect(container.querySelector('strong')?.textContent).toBe('Welcome');
  expect(
    container.querySelector('a[href="https://example.test/details"]')
      ?.textContent
  ).toBe('Details');
  expect(container.querySelector('.content-var-chip')?.textContent).toContain(
    'COMPANY_NAME'
  );
  expect(onChange).not.toHaveBeenCalled();
});

it('inserts a real table and retains undo and redo through the mounted toolbar', async () => {
  const onChange = vi.fn();
  const { container } = render(
    <RichTextEditor content="Existing paragraph" onChange={onChange} />
  );
  await waitFor(() => expect(screen.getByTitle('Insert Table')).toBeTruthy());
  fireEvent.click(screen.getByTitle('Insert Table'));
  await waitFor(() =>
    expect(container.querySelectorAll('.ProseMirror table')).toHaveLength(1)
  );
  expect(container.querySelectorAll('.ProseMirror th')).toHaveLength(3);
  fireEvent.click(screen.getByTitle('Undo'));
  await waitFor(() =>
    expect(container.querySelectorAll('.ProseMirror table')).toHaveLength(0)
  );
  fireEvent.click(screen.getByTitle('Redo'));
  await waitFor(() =>
    expect(container.querySelectorAll('.ProseMirror table')).toHaveLength(1)
  );
  await waitFor(() => expect(onChange).toHaveBeenCalled());
  const stored: unknown = onChange.mock.lastCall?.[0];
  if (typeof stored !== 'string')
    throw new Error('Expected serialized editor content');
  const restored = new DOMParser().parseFromString(
    markdownToHtml(stored),
    'text/html'
  );
  expect(restored.querySelectorAll('table')).toHaveLength(1);
  expect(restored.querySelectorAll('th')).toHaveLength(3);
  expect(restored.querySelectorAll('td')).toHaveLength(6);
  expect(restored.body.textContent).toContain('Existing paragraph');
});

it('serializes an inserted link without losing a stored content variable', async () => {
  const onChange = vi.fn(),
    editorRef = createRef<EditorHandle | null>();
  render(
    <RichTextEditor
      content="Hello %COMPANY_NAME%"
      onChange={onChange}
      editorRef={editorRef}
    />
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  act(() =>
    editorRef.current?.replaceSelection('[Guide](https://example.test/guide)')
  );
  await waitFor(() => expect(onChange).toHaveBeenCalled());
  const stored: unknown = onChange.mock.lastCall?.[0];
  expect(stored).toContain('[Guide](https://example.test/guide)');
  expect(stored).toContain('%COMPANY_NAME%');
});

it('accepts restored parent content without emitting a second save or losing styled HTML', async () => {
  const onChange = vi.fn();
  const { container, rerender } = render(
    <RichTextEditor content="Original" onChange={onChange} />
  );
  await waitFor(() =>
    expect(container.querySelector('.ProseMirror')?.textContent).toContain(
      'Original'
    )
  );
  rerender(
    <RichTextEditor
      content={'<div class="card"><p class="text-center">Restored</p></div>'}
      onChange={onChange}
    />
  );
  await waitFor(() =>
    expect(
      container.querySelector('.ProseMirror .card .text-center')?.textContent
    ).toBe('Restored')
  );
  expect(container.querySelector('.ProseMirror')?.textContent).not.toContain(
    'Original'
  );
  expect(onChange).not.toHaveBeenCalled();
});

it('updates active formatting from actual selection transactions', async () => {
  const onChange = vi.fn(),
    editorRef = createRef<EditorHandle | null>();
  render(
    <RichTextEditor
      content="Original"
      onChange={onChange}
      editorRef={editorRef}
    />
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  const [bold] = screen.getAllByTitle('Bold');
  if (!bold) throw new Error('Expected the formatting toolbar');
  fireEvent.click(bold);
  await waitFor(() =>
    expect(bold.classList.contains('bg-brand-50')).toBe(true)
  );
  act(() => editorRef.current?.replaceSelection('Typed'));
  await waitFor(() =>
    expect(onChange.mock.lastCall?.[0]).toContain('**Typed**')
  );
});

it('keeps literal variable HTML in code when saving an actual editor change', async () => {
  const onChange = vi.fn(),
    editorRef = createRef<EditorHandle | null>();
  const { container } = render(
    <RichTextEditor
      content={[
        '```html',
        '<span data-content-variable="SITE_NAME"></span>',
        '```',
      ].join('\n')}
      onChange={onChange}
      editorRef={editorRef}
    />
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  expect(container.querySelector('.ProseMirror pre code')?.textContent).toBe(
    '<span data-content-variable="SITE_NAME"></span>\n'
  );
  act(() => editorRef.current?.replaceSelection('Example: '));
  await waitFor(() => expect(onChange).toHaveBeenCalled());
  const stored: unknown = onChange.mock.lastCall?.[0];
  expect(stored).toContain('<span data-content-variable="SITE_NAME"></span>');
  expect(stored).not.toContain('%SITE_NAME%');
});

it('preserves variables inside styled containers without retaining editor-only spans', async () => {
  const onChange = vi.fn(),
    editorRef = createRef<EditorHandle | null>();
  render(
    <RichTextEditor
      content={
        '<div class="card"><p class="text-center">Hello %COMPANY_NAME%</p></div>'
      }
      onChange={onChange}
      editorRef={editorRef}
    />
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  act(() => editorRef.current?.replaceSelection('Updated '));
  await waitFor(() => expect(onChange).toHaveBeenCalled());
  const stored: unknown = onChange.mock.lastCall?.[0];
  expect(stored).toContain('class="card"');
  expect(stored).toContain('class="text-center"');
  expect(stored).toContain('%COMPANY_NAME%');
  expect(stored).not.toContain('data-content-variable');
});

it('submits the current visual document immediately and preserves untouched markdown', async () => {
  const editorRef = createRef<EditorHandle | null>();
  const onChange = vi.fn();
  const original = 'Original  **spacing**';
  render(
    <RichTextEditor
      content={original}
      onChange={onChange}
      editorRef={editorRef}
    />
  );
  await waitFor(() =>
    expect(document.querySelector('.ProseMirror')).toBeTruthy()
  );
  expect(await editorRef.current?.flush?.()).toBe(original);
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => {
    editorRef.current?.replaceSelection('Žltý čaj. ');
    expect(await editorRef.current?.flush?.()).toContain('Žltý čaj.');
  });
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(await editorRef.current?.flush?.()).toBe(onChange.mock.lastCall?.[0]);
  expect(onChange).toHaveBeenCalledTimes(1);
});

it('offers a retry only after a failed editor read', () => {
  const retry = vi.fn();
  const loading = render(<CmsFormLoading />);
  expect(screen.queryByRole('button')).toBeNull();
  loading.rerender(<CmsFormLoading retry={retry} limited />);
  expect(screen.getByRole('alert').textContent).toContain('Wait a minute');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(retry).toHaveBeenCalledOnce();
});

it('does not save stale data on a failed flush, repeated submit, or replaced editor', async () => {
  const editorRef = createRef<EditorHandle | null>();
  const save = vi.fn(),
    onError = vi.fn(),
    flush = vi.fn<() => Promise<string>>();
  editorRef.current = { flush, replaceSelection: vi.fn() };
  const { result } = renderHook(() =>
    useEditorSubmit(editorRef, 'previous', true, save, onError)
  );
  const event = { preventDefault: vi.fn() } as unknown as React.FormEvent;
  flush.mockRejectedValueOnce(new Error('private text'));
  await result.current(event);
  expect(onError).toHaveBeenCalledOnce();
  expect(onError.mock.calls[0]?.[0].message).not.toContain('private text');
  expect(save).not.toHaveBeenCalled();
  flush.mockResolvedValueOnce('new text');
  const first = result.current(event);
  const duplicate = result.current(event);
  await Promise.all([first, duplicate]);
  expect(save).toHaveBeenCalledExactlyOnceWith('new text');
  flush.mockResolvedValueOnce('discarded');
  const last = result.current(event);
  editorRef.current = null;
  await last;
  expect(save).toHaveBeenCalledOnce();
});
