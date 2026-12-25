import { InstallBanner } from '../InstallBanner';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/translations', () => ({
  useBlankTranslations:
    () =>
    (text: string, values: Record<string, string> = {}) =>
      text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? ''),
}));
vi.mock('next/image', () => ({ default: () => null }));

const iPhone =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1';
const props = { appName: 'Synthetic', iconSrc: '/icon.png', enabled: true };
const banner = () => screen.queryByRole('region', { name: 'Install app' });
const wait = (ms = 30_000) => act(() => vi.advanceTimersByTime(ms));
function androidOffer() {
  const event = Object.assign(
    new Event('beforeinstallprompt', { cancelable: true }),
    {
      prompt: vi.fn(async () => undefined),
      userChoice: Promise.resolve({ outcome: 'accepted' }),
    }
  );
  act(() => void window.dispatchEvent(event));
  return event;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('waits thirty seconds and opens the native prompt once', async () => {
  const view = render(<InstallBanner {...props} />);
  const event = androidOffer();
  expect(event.defaultPrevented).toBe(true);
  wait(29_999);
  expect(banner()).toBeNull();
  wait(1);
  expect(screen.getByText('Get the Synthetic app')).toBeTruthy();
  const button = screen.getByRole('button', { name: 'Get App' });
  await act(async () => {
    fireEvent.click(button);
  });
  expect(event.prompt).toHaveBeenCalledOnce();
  expect(banner()).toBeNull();
  view.unmount();
  render(<InstallBanner {...props} />);
  androidOffer();
  wait();
  expect(banner()).toBeNull();
});

it('shows the steps on an iPhone and never returns after closing', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(iPhone);
  const view = render(<InstallBanner {...props} />);
  wait();
  fireEvent.click(screen.getByRole('button', { name: 'Get App' }));
  expect(screen.getByRole('status').textContent).toContain(
    'Add to Home Screen'
  );
  fireEvent.click(screen.getByRole('button', { name: 'Close banner' }));
  expect(banner()).toBeNull();
  view.unmount();
  render(<InstallBanner {...props} />);
  wait();
  expect(banner()).toBeNull();
});

it('stays away from guests, the installed app and browsers that cannot install', () => {
  render(<InstallBanner {...props} />);
  wait();
  expect(banner()).toBeNull();
  cleanup();
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(iPhone);
  render(<InstallBanner {...props} enabled={false} />);
  wait();
  expect(banner()).toBeNull();
  cleanup();
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  render(<InstallBanner {...props} />);
  wait();
  expect(banner()).toBeNull();
});

it('waits behind a payment or a call and appears afterwards', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(iPhone);
  const view = render(<InstallBanner {...props} covered />);
  wait();
  expect(banner()).toBeNull();
  view.rerender(<InstallBanner {...props} />);
  expect(banner()).not.toBeNull();
});
