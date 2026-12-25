import { IntroVideo } from '../media/IntroVideo';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const props = {
  portrait: {
    poster: '/portrait.webp',
    movie: '/portrait.mp4',
    width: 810,
    height: 1440,
  },
  landscape: {
    poster: '/wide.webp',
    movie: '/wide.mp4',
    width: 1280,
    height: 720,
  },
  playLabel: 'Start tour',
  retryLabel: 'Try again',
  errorLabel: 'Video unavailable',
};
let visible: (intersecting: boolean) => void;
let wide = false,
  paused = true;
const play = vi.fn(async () => {
  paused = false;
});
const pause = vi.fn(() => {
  paused = true;
});
const disconnect = vi.fn();
beforeEach(() => {
  wide = false;
  paused = true;
  vi.stubGlobal('matchMedia', () => ({ matches: wide }));
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(fn: (entries: { isIntersecting: boolean }[]) => void) {
        visible = (isIntersecting) => fn([{ isIntersecting }]);
      }
      observe() {}
      disconnect = disconnect;
    }
  );
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(
    () => paused
  );
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pause);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('offers only art-directed still images before activation', () => {
  const html = renderToString(<IntroVideo {...props} priority />);
  expect(html).toContain('/wide.webp');
  expect(html).toContain('/portrait.webp');
  expect(html).toContain('orientation: landscape');
  expect(html).not.toContain('.mp4');
  expect(html).not.toContain('<video');
  expect(play).not.toHaveBeenCalled();
});
it('starts the requested cut, pauses when scrolled away and honors manual pauses on return', () => {
  const page = render(<IntroVideo {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Start tour' }));
  const video = page.container.querySelector('video');
  expect(video?.getAttribute('src')).toBe('/portrait.mp4');
  expect(document.activeElement).toBe(video);
  expect(play).toHaveBeenCalledOnce();
  visible(false);
  expect(pause).toHaveBeenCalledOnce();
  wide = true;
  visible(true);
  expect(play).toHaveBeenCalledTimes(2);
  expect(video?.getAttribute('src')).toBe('/portrait.mp4');
  video?.pause();
  visible(false);
  visible(true);
  expect(play).toHaveBeenCalledTimes(2);
  page.unmount();
  expect(disconnect).toHaveBeenCalledOnce();
  visible(true);
  expect(play).toHaveBeenCalledTimes(2);
});
it('recovers a failed media request only on explicit retry and reevaluates orientation', () => {
  wide = true;
  const page = render(<IntroVideo {...props} />);
  fireEvent.click(screen.getByRole('button'));
  const video = page.container.querySelector('video');
  if (!video) throw Error('Missing video');
  expect(video.getAttribute('src')).toBe('/wide.mp4');
  fireEvent.error(video);
  expect(screen.getByRole('status').textContent).toBe('Video unavailable');
  expect(document.activeElement).toBe(screen.getByRole('button'));
  expect(page.container.querySelector('video')).toBeNull();
  wide = false;
  fireEvent.click(screen.getByRole('button'));
  expect(page.container.querySelector('video')?.getAttribute('src')).toBe(
    '/portrait.mp4'
  );
});
it('retains native controls on an autoplay refusal and pauses for hidden tabs', async () => {
  play.mockRejectedValueOnce(new Error('play requires interaction'));
  const page = render(<IntroVideo {...props} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button'));
  });
  const video = page.container.querySelector('video');
  expect(video?.controls).toBe(true);
  expect(screen.queryByRole('status')).toBeNull();
  await video?.play();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(paused).toBe(true);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  expect(paused).toBe(false);
});
