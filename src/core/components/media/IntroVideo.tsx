'use client';

import { useEffect, useRef, useState } from 'react';

import { Play, RotateCcw, TvMinimalPlay } from 'lucide-react';

import { cn } from '@/lib/utils';

interface Cut {
  poster: string;
  movie: string;
  width: number;
  height: number;
}
export interface IntroVideoProps {
  landscape: Cut;
  portrait: Cut;
  playLabel: string;
  retryLabel: string;
  errorLabel: string;
  priority?: boolean;
  /** Covers the poster with the brand colours and a large play sign. */
  tinted?: boolean;
  className?: string;
}

/** Never attach the movie until a user asks. Keep the chosen cut on rotation
 * so native controls, playback position and explicit pauses survive. */
export function IntroVideo({
  landscape,
  portrait,
  playLabel,
  retryLabel,
  errorLabel,
  priority = false,
  tinted = false,
  className,
}: IntroVideoProps) {
  const player = useRef<HTMLVideoElement>(null);
  const [cut, setCut] = useState<Cut | null>(null);
  const [failed, setFailed] = useState(false);
  const retry = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (failed) retry.current?.focus({ preventScroll: true });
  }, [failed]);
  useEffect(() => {
    const video = player.current;
    if (!cut || !video) return;
    let visible = true;
    let resume = false;
    let disposed = false;
    const play = () => {
      void video.play().catch(() => {
        // Playback policy may require the native Play control.
        if (!disposed && video.error) {
          setCut(null);
          setFailed(true);
        }
      });
    };
    const sync = () => {
      if (disposed) return;
      if (!visible || document.hidden) {
        if (!video.paused && !video.ended) {
          resume = true;
          video.pause();
        }
      } else if (resume && !video.ended) {
        resume = false;
        play();
      }
    };
    const observer =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(([entry]) => {
            if (!entry) return;
            visible = entry.isIntersecting;
            sync();
          })
        : null;
    observer?.observe(video);
    document.addEventListener('visibilitychange', sync);
    video.addEventListener('playing', sync);
    video.focus({ preventScroll: true });
    play();
    return () => {
      disposed = true;
      observer?.disconnect();
      document.removeEventListener('visibilitychange', sync);
      video.removeEventListener('playing', sync);
      video.pause();
    };
  }, [cut]);
  const start = () => {
    setFailed(false);
    setCut(
      window.matchMedia('(orientation: landscape)').matches
        ? landscape
        : portrait
    );
  };
  return (
    <div
      className={
        'relative isolate overflow-hidden bg-black ' + (className ?? '')
      }
    >
      {cut ? (
        <video
          ref={player}
          className="block h-full w-full object-contain"
          poster={cut.poster}
          src={cut.movie}
          width={cut.width}
          height={cut.height}
          controls
          playsInline
          tabIndex={0}
          aria-label={playLabel}
          onError={() => {
            setCut(null);
            setFailed(true);
          }}
        />
      ) : (
        <>
          <picture className="block h-full w-full">
            <source
              media="(orientation: landscape)"
              srcSet={landscape.poster}
              width={landscape.width}
              height={landscape.height}
            />
            <img
              src={portrait.poster}
              width={portrait.width}
              height={portrait.height}
              alt=""
              className="block h-full w-full object-cover"
              decoding="async"
              fetchPriority={priority ? 'high' : 'low'}
              loading={priority ? 'eager' : 'lazy'}
            />
          </picture>
          <button
            ref={retry}
            type="button"
            className={cn(
              'group absolute inset-0 flex cursor-pointer flex-col items-center justify-center gap-2 px-4 text-white focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-white',
              tinted
                ? 'bg-linear-to-br from-brand-500/80 via-accent-600/80 to-brand-500/80 transition-opacity hover:opacity-95'
                : 'pt-[12%]'
            )}
            onClick={start}
          >
            {failed && (
              <span
                role="status"
                className="rounded-xl bg-black/80 px-3 py-1 text-sm"
              >
                {errorLabel}
              </span>
            )}
            {tinted && !failed && (
              <span className="mb-2 rounded-full bg-white/20 p-4 motion-safe:transition-transform motion-safe:group-hover:scale-110">
                <TvMinimalPlay aria-hidden size={60} />
              </span>
            )}
            <span
              className={cn(
                'inline-flex max-w-full items-center gap-2 rounded-full text-center font-bold text-balance',
                tinted
                  ? 'bg-white/20 px-6 py-2 text-xl'
                  : 'bg-brand-600 px-5 py-3 text-sm shadow-lg ring-1 ring-white/30 group-hover:bg-brand-700 motion-safe:transition-colors'
              )}
            >
              {failed ? (
                <RotateCcw aria-hidden size={18} />
              ) : tinted ? null : (
                <Play className="shrink-0 fill-current" aria-hidden size={18} />
              )}
              {failed ? retryLabel : playLabel}
            </span>
          </button>
        </>
      )}
    </div>
  );
}
