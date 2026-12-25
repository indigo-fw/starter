'use client';
import { useEffect, useRef, useState } from 'react';

import { X } from 'lucide-react';
import Image from 'next/image';

import {
  detectInAppBrowser,
  detectMobilePlatform,
} from '@/core/lib/browser-detection';
import {
  getLocalStorageItem,
  setLocalStorageItem,
} from '@/core/lib/storage/local-storage';
import { useBlankTranslations } from '@/lib/translations';

const STORAGE_KEY = 'install-banner-dismissed';
const DELAY_MS = 30_000;

interface InstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  userChoice: Promise<unknown>;
}

function standalone() {
  return (
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia?.('(display-mode: standalone)').matches === true
  );
}
/** An iPad presents itself as a Mac, only its touch points give it away. */
function appleMobile() {
  const ua = navigator.userAgent;
  return (
    !detectInAppBrowser(ua) &&
    (detectMobilePlatform(ua) === 'ios' ||
      (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1))
  );
}

interface InstallBannerProps {
  appName: string;
  iconSrc: string;
  /** The host decides who is asked, for example registered members only. */
  enabled: boolean;
  /** Waits without using up the offer, for example during a checkout. */
  covered?: boolean;
}

/** Offers the home screen icon once. Android gets the native prompt, Apple devices the steps. */
export function InstallBanner({
  appName,
  iconSrc,
  enabled,
  covered = false,
}: InstallBannerProps) {
  const __ = useBlankTranslations();
  const [due, setDue] = useState(false);
  const [steps, setSteps] = useState(false);
  const prompt = useRef<InstallPromptEvent | null>(null);

  useEffect(() => {
    if (!enabled || standalone() || getLocalStorageItem(STORAGE_KEY) === 'true')
      return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer ??= setTimeout(() => setDue(true), DELAY_MS);
    };
    const offer = (event: Event) => {
      event.preventDefault();
      prompt.current = event as InstallPromptEvent;
      schedule();
    };
    const installed = () => {
      setLocalStorageItem(STORAGE_KEY, 'true');
      setDue(false);
    };
    window.addEventListener('beforeinstallprompt', offer);
    window.addEventListener('appinstalled', installed);
    if (appleMobile()) schedule();
    return () => {
      clearTimeout(timer);
      window.removeEventListener('beforeinstallprompt', offer);
      window.removeEventListener('appinstalled', installed);
      prompt.current = null;
      setDue(false);
    };
  }, [enabled]);

  if (!enabled || !due || covered) return null;

  function close() {
    setLocalStorageItem(STORAGE_KEY, 'true');
    setDue(false);
  }
  async function install() {
    const event = prompt.current;
    if (!event) {
      setLocalStorageItem(STORAGE_KEY, 'true');
      setSteps(true);
      return;
    }
    // The browser accepts one call per event.
    prompt.current = null;
    try {
      await event.prompt();
      await event.userChoice;
    } catch {
      // The browser withdrew the offer.
    }
    close();
  }

  return (
    <section
      aria-label={__('Install app')}
      // Opaque on purpose. iOS does not paint a blurred layer over a blurred header.
      className="fixed inset-x-0 top-0 z-[60] border-b border-white/15 bg-zinc-900 pt-[env(safe-area-inset-top)] text-white shadow-lg"
    >
      <div className="mx-auto flex max-w-7xl items-center gap-2 px-3 py-2.5 sm:gap-4 sm:px-4 sm:py-3">
        <button
          type="button"
          aria-label={__('Close banner')}
          className="grid size-9 shrink-0 place-items-center rounded-lg text-white/70 hover:bg-white/10 hover:text-white focus-visible:outline-2"
          onClick={close}
        >
          <X size={20} aria-hidden="true" />
        </button>
        <Image
          src={iconSrc}
          alt=""
          width={40}
          height={40}
          className="size-9 shrink-0 rounded-xl sm:size-10"
        />
        {steps ? (
          <p role="status" className="min-w-0 flex-1 text-sm">
            {__(
              'Tap the "Share" button in your browser and choose "Add to Home Screen".'
            )}
          </p>
        ) : (
          <>
            <div className="min-w-0 flex-1">
              <p className="line-clamp-2 font-semibold">
                {__('Get the {name} app', { name: appName })}
              </p>
              <p className="line-clamp-2 text-xs text-white/75 sm:text-sm">
                {__('Open it right from your home screen')}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary shrink-0 rounded-xl whitespace-nowrap"
              onClick={() => void install()}
            >
              {__('Get App')}
            </button>
          </>
        )}
      </div>
    </section>
  );
}
