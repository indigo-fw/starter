import { StrictMode, useRef } from 'react';

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { Dialog } from '@/core/components/overlays/Dialog';
import { Lightbox } from '@/core/components/overlays/Lightbox';
import { SlideOver } from '@/core/components/overlays/SlideOver';

vi.mock('@/core/lib/i18n/translations', () => ({
  useBlankTranslations: () => (value: string) => value,
  useAdminTranslations: () => (value: string) => value,
}));

afterEach(() => {
  cleanup();
  document.body.style.cssText = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('skips hidden/disabled/negative-tabindex controls and contains Tab in both directions', async () => {
  render(
    <Dialog open onClose={() => undefined}>
      <button hidden>Hidden</button>
      <button disabled>Disabled</button>
      <button style={{ visibility: 'hidden' }}>Invisible</button>
      <a href="#negative" tabIndex={-1}>
        Negative
      </a>
      <button>First</button>
      <a href="#last">Last</a>
    </Dialog>
  );
  const first = screen.getByRole('button', { name: 'First' });
  const last = screen.getByRole('link', { name: 'Last' });
  await waitFor(() => expect(document.activeElement).toBe(first));
  fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(last);
  fireEvent.keyDown(document, { key: 'Tab' });
  expect(document.activeElement).toBe(first);
});

it('returns programmatic background focus to the active panel', async () => {
  render(
    <>
      <button>Outside</button>
      <Dialog open onClose={() => undefined}>
        <button>Inside</button>
      </Dialog>
    </>
  );
  const inside = screen.getByRole('button', { name: 'Inside' });
  await waitFor(() => expect(document.activeElement).toBe(inside));
  screen.getByRole('button', { name: 'Outside' }).focus();
  expect(document.activeElement).toBe(inside);
});

it('focuses an empty panel and consumes Tab instead of escaping', async () => {
  render(
    <Dialog open onClose={() => undefined}>
      <p>No controls</p>
    </Dialog>
  );
  const panel = document.querySelector('.overlay-dialog-panel');
  await waitFor(() => expect(document.activeElement).toBe(panel));
  expect(fireEvent.keyDown(document, { key: 'Tab', cancelable: true })).toBe(
    false
  );
  expect(document.activeElement).toBe(panel);
});

it('uses a requested initial focus only inside the panel', async () => {
  function Fixture() {
    const preferred = useRef<HTMLButtonElement>(null);
    return (
      <Dialog open onClose={() => undefined} initialFocusRef={preferred}>
        <button>First</button>
        <button ref={preferred}>Preferred</button>
      </Dialog>
    );
  }
  render(<Fixture />);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Preferred' })
    )
  );
});

it('rejects an initial-focus reference outside the panel', async () => {
  function Fixture() {
    const outside = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={outside}>Outside</button>
        <Dialog open onClose={() => undefined} initialFocusRef={outside}>
          <button>Inside</button>
        </Dialog>
      </>
    );
  }
  render(<Fixture />);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Inside' })
    )
  );
});

function Layers({
  outer,
  inner,
  closeOuter,
  closeInner,
  innerEscape = true,
}: {
  outer: boolean;
  inner: boolean;
  closeOuter: () => void;
  closeInner: () => void;
  innerEscape?: boolean;
}) {
  return (
    <>
      <button>Root trigger</button>
      <Dialog open={outer} onClose={closeOuter}>
        <button>Child trigger</button>
        <Dialog open={inner} onClose={closeInner} closeOnEscape={innerEscape}>
          <button>Child close</button>
        </Dialog>
      </Dialog>
    </>
  );
}

it('only closes the top overlay and preserves exact prior body styles until the last close', async () => {
  document.body.style.setProperty('overflow', 'scroll', 'important');
  document.body.style.setProperty('padding-right', '9px', 'important');
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(
    window.innerWidth - 20
  );
  const closeOuter = vi.fn(),
    closeInner = vi.fn();
  const { rerender } = render(
    <Layers
      outer={false}
      inner={false}
      closeOuter={closeOuter}
      closeInner={closeInner}
    />
  );
  const root = screen.getByRole('button', { name: 'Root trigger' });
  root.focus();
  rerender(
    <Layers
      outer
      inner={false}
      closeOuter={closeOuter}
      closeInner={closeInner}
    />
  );
  const childTrigger = screen.getByRole('button', { name: 'Child trigger' });
  await waitFor(() => expect(document.activeElement).toBe(childTrigger));
  expect(document.body.style.paddingRight).toBe('29px');
  rerender(
    <Layers outer inner closeOuter={closeOuter} closeInner={closeInner} />
  );
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Child close' })
    )
  );
  const outerLayer = Number(
    childTrigger
      .closest('[role="dialog"]')
      ?.getAttribute('style')
      ?.match(/z-index:\s*(\d+)/)?.[1]
  );
  const innerLayer = Number(
    screen
      .getByRole('button', { name: 'Child close' })
      .closest('[role="dialog"]')
      ?.getAttribute('style')
      ?.match(/z-index:\s*(\d+)/)?.[1]
  );
  expect(innerLayer).toBeGreaterThan(outerLayer);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(closeInner).toHaveBeenCalledTimes(1);
  expect(closeOuter).not.toHaveBeenCalled();
  rerender(
    <Layers
      outer
      inner={false}
      closeOuter={closeOuter}
      closeInner={closeInner}
    />
  );
  await waitFor(() => expect(document.activeElement).toBe(childTrigger));
  expect(document.body.style.overflow).toBe('hidden');
  rerender(
    <Layers
      outer={false}
      inner={false}
      closeOuter={closeOuter}
      closeInner={closeInner}
    />
  );
  await waitFor(() => expect(document.activeElement).toBe(root));
  expect(document.body.style.overflow).toBe('scroll');
  expect(document.body.style.paddingRight).toBe('9px');
  expect(document.body.style.getPropertyPriority('overflow')).toBe('important');
  expect(document.body.style.getPropertyPriority('padding-right')).toBe(
    'important'
  );
});

it('does not release scroll or restore background focus when a parent closes first', async () => {
  const props = { closeOuter: vi.fn(), closeInner: vi.fn() };
  const { rerender } = render(
    <Layers outer={false} inner={false} {...props} />
  );
  const root = screen.getByRole('button', { name: 'Root trigger' });
  root.focus();
  rerender(<Layers outer inner={false} {...props} />);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Child trigger' })
    )
  );
  rerender(<Layers outer inner {...props} />);
  const child = screen.getByRole('button', { name: 'Child close' });
  await waitFor(() => expect(document.activeElement).toBe(child));
  rerender(<Layers outer={false} inner {...props} />);
  expect(document.activeElement).toBe(child);
  expect(document.body.style.overflow).toBe('hidden');
  rerender(<Layers outer={false} inner={false} {...props} />);
  await waitFor(() => expect(document.activeElement).toBe(root));
  expect(document.body.style.overflow).toBe('');
});

it('honors the active overlay Escape policy without closing its parent', async () => {
  const props = { closeOuter: vi.fn(), closeInner: vi.fn() };
  const { rerender } = render(<Layers outer inner={false} {...props} />);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Child trigger' })
    )
  );
  rerender(<Layers outer inner innerEscape={false} {...props} />);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Child close' })
    )
  );
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(props.closeOuter).not.toHaveBeenCalled();
  expect(props.closeInner).not.toHaveBeenCalled();
});

it('keeps the opener and uses updated callbacks/options across rerenders', async () => {
  const first = vi.fn(),
    latest = vi.fn();
  const { rerender } = render(
    <>
      <button>Open</button>
      <Dialog open={false} onClose={first}>
        <button>Inside</button>
      </Dialog>
    </>
  );
  const opener = screen.getByRole('button', { name: 'Open' });
  opener.focus();
  rerender(
    <>
      <button>Open</button>
      <Dialog open onClose={first} closeOnEscape={false}>
        <button>Inside</button>
      </Dialog>
    </>
  );
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Inside' })
    )
  );
  rerender(
    <>
      <button>Open</button>
      <Dialog open onClose={latest}>
        <button>Inside</button>
      </Dialog>
    </>
  );
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(latest).toHaveBeenCalledTimes(1);
  expect(first).not.toHaveBeenCalled();
  rerender(
    <>
      <button>Open</button>
      <Dialog open={false} onClose={latest}>
        <button>Inside</button>
      </Dialog>
    </>
  );
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

it('respects Escape already consumed by an inner control', async () => {
  const close = vi.fn();
  render(
    <Dialog open onClose={close}>
      <button onKeyDown={(event) => event.preventDefault()}>Editor</button>
    </Dialog>
  );
  const editor = screen.getByRole('button', { name: 'Editor' });
  await waitFor(() => expect(document.activeElement).toBe(editor));
  fireEvent.keyDown(editor, { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
});

it('cleans listeners, deferred focus and body ownership through StrictMode replay', async () => {
  document.body.style.paddingRight = '7px';
  const close = vi.fn();
  const { unmount } = render(
    <StrictMode>
      <Dialog open onClose={close}>
        <button>Inside</button>
      </Dialog>
    </StrictMode>
  );
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Inside' })
    )
  );
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
  unmount();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
  expect(document.body.style.paddingRight).toBe('7px');
  expect(document.body.style.overflow).toBe('');
});

it('does not let a closing overlay steal focus from a newly opened one', async () => {
  function Replacement({ first, second }: { first: boolean; second: boolean }) {
    return (
      <>
        <Dialog open={first} onClose={() => undefined}>
          <button>Old control</button>
        </Dialog>
        <Dialog open={second} autoFocus={false} onClose={() => undefined}>
          <button>New first</button>
          <button>New second</button>
        </Dialog>
      </>
    );
  }
  const { rerender } = render(<Replacement first second={false} />);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Old control' })
    )
  );
  rerender(<Replacement first={false} second />);
  const next = screen.getByRole('button', { name: 'New second' });
  next.focus();
  await Promise.resolve();
  expect(document.activeElement).toBe(next);
});

it('returns to the outer opener when an entire nested stack unmounts', async () => {
  const opener = document.createElement('button');
  document.body.appendChild(opener);
  try {
    opener.focus();
    const props = { closeOuter: vi.fn(), closeInner: vi.fn() };
    const { rerender, unmount } = render(
      <Layers outer inner={false} {...props} />
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Child trigger' })
      )
    );
    rerender(<Layers outer inner {...props} />);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Child close' })
      )
    );
    unmount();
    expect(document.activeElement).toBe(opener);
    expect(document.body.style.overflow).toBe('');
  } finally {
    opener.remove();
  }
});

it.each(['slide-over', 'lightbox'])(
  'preserves focus and Escape through the real %s consumer',
  async (kind) => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    const close = vi.fn();
    const view = (open: boolean) =>
      kind === 'slide-over' ? (
        <SlideOver open={open} onClose={close} title="Synthetic panel">
          <button>Action</button>
        </SlideOver>
      ) : (
        <Lightbox open={open} onClose={close}>
          <button>Action</button>
        </Lightbox>
      );
    try {
      const { rerender } = render(view(false));
      opener.focus();
      rerender(view(true));
      const root = screen.getByRole('dialog');
      await waitFor(() =>
        expect(root.contains(document.activeElement)).toBe(true)
      );
      expect(Number(root.style.zIndex)).toBeGreaterThanOrEqual(10000);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(close).toHaveBeenCalledTimes(1);
      rerender(view(false));
      await waitFor(() => expect(document.activeElement).toBe(opener));
    } finally {
      opener.remove();
    }
  }
);

it('waits for the visible class to commit even when React batches several animation frames', async () => {
  const frames = new Map<number, FrameRequestCallback>();
  let seq = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++seq, callback);
    return seq;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
  const tick = () => {
    for (const [id, run] of Array.from(frames)) {
      frames.delete(id);
      run(0);
    }
  };
  const observations: boolean[] = [];
  render(
    <Lightbox
      open
      onClose={() => undefined}
      headerButtons={
        <button
          onFocus={(e) =>
            observations.push(
              Boolean(e.target.closest('.overlay-lightbox-open'))
            )
          }
        >
          Next picture
        </button>
      }
    >
      <span>Picture</span>
    </Lightbox>
  );
  await act(async () => {
    tick();
    tick();
    tick();
  });
  await act(async () => tick());
  expect(observations).toEqual([true]);
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: 'Next picture' })
  );
});

it('waits out a hidden transition after the open class is present and cancels pending focus on close', async () => {
  const view = render(
    <Lightbox open onClose={() => undefined}>
      <button>Visible control</button>
    </Lightbox>
  );
  const panel = view.container.querySelector<HTMLElement>(
    '.overlay-lightbox-content'
  );
  if (!panel) throw Error('Missing panel');
  panel.style.visibility = 'hidden';
  await waitFor(() =>
    expect(view.container.querySelector('.overlay-lightbox-open')).toBeTruthy()
  );
  await act(
    async () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  );
  expect(panel.contains(document.activeElement)).toBe(false);
  panel.style.visibility = 'visible';
  await waitFor(() =>
    expect(document.activeElement?.textContent).toBe('Visible control')
  );
  view.unmount();
  const closed = render(
    <Lightbox open onClose={() => undefined}>
      <button>Gone</button>
    </Lightbox>
  );
  const hidden = closed.container.querySelector<HTMLElement>(
    '.overlay-lightbox-content'
  );
  if (!hidden) throw Error('Missing panel');
  hidden.style.visibility = 'hidden';
  await waitFor(() =>
    expect(
      closed.container.querySelector('.overlay-lightbox-open')
    ).toBeTruthy()
  );
  const focus = vi.spyOn(hidden, 'focus');
  closed.unmount();
  await act(
    async () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  );
  expect(focus).not.toHaveBeenCalled();
});

it('fits portaled dialogs above the keyboard and releases only their local height', () => {
  const viewport = Object.assign(new EventTarget(), { height: 660, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  const view = render(
    <Dialog open onClose={() => undefined}>
      <input />
    </Dialog>
  );
  const root = screen.getByRole('dialog');
  const read = () => root.style.getPropertyValue('--overlay-visible-height');
  expect(read()).toBe('660px');
  for (const [height, scale] of [
    [315, 1],
    [0, 1],
    [Number.NaN, 1],
    [145, 2],
  ]) {
    Object.assign(viewport, { height, scale });
    viewport.dispatchEvent(new Event('resize'));
    expect(read()).toBe('315px');
  }
  expect(document.body.style.getPropertyValue('--overlay-visible-height')).toBe(
    ''
  );
  view.unmount();
  Object.assign(viewport, { height: 640, scale: 1 });
  viewport.dispatchEvent(new Event('resize'));
  expect(read()).toBe('');
});

it('returns the focused dialog field to view after the keyboard opens', async () => {
  const viewport = Object.assign(new EventTarget(), { height: 660, scale: 1 });
  vi.stubGlobal('visualViewport', viewport);
  const view = render(
    <>
      <input data-testid="page" />
      <Dialog open onClose={() => undefined}>
        <input data-testid="field" />
        <button>Save</button>
      </Dialog>
    </>
  );
  const seen: string[] = [];
  for (const element of document.querySelectorAll('input, button'))
    element.scrollIntoView = () =>
      void seen.push(element.getAttribute('data-testid') ?? 'button');
  const resize = async (scale: number) => {
    Object.assign(viewport, { height: 315, scale });
    viewport.dispatchEvent(new Event('resize'));
    await act(
      async () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    );
  };
  screen.getByTestId('field').focus();
  await resize(1);
  expect(seen).toEqual(['field']);
  // A pinch zoom and a focused button keep their place.
  await resize(2);
  screen.getByRole('button', { name: 'Save' }).focus();
  await resize(1);
  expect(seen).toEqual(['field']);
  view.unmount();
  await resize(1);
  expect(seen).toEqual(['field']);
});
