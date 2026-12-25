'use client';

import {
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { getClickOrigin } from '@/core/lib/click-origin';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])';

interface OverlayEntry {
  panel: HTMLElement;
  layer: number;
}

const overlays: OverlayEntry[] = [];
let overlayVersion = {};
let bodyState:
  | {
      overflow: string;
      overflowPriority: string;
      padding: string;
      paddingPriority: string;
      returnFocus: HTMLElement | null;
    }
  | undefined;

function availableForFocus(element: HTMLElement): boolean {
  if (!element.isConnected || element.matches(':disabled')) return false;
  if (element.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
  const visibility = getComputedStyle(element).visibility;
  if (visibility === 'hidden' || visibility === 'collapse') return false;
  for (
    let parent: HTMLElement | null = element;
    parent;
    parent = parent.parentElement
  ) {
    if (getComputedStyle(parent).display === 'none') return false;
  }
  return true;
}

function focusableElements(panel: HTMLElement): HTMLElement[] {
  return Array.from(
    panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
  ).filter((element) => element.tabIndex >= 0 && availableForFocus(element));
}

function focusPanel(panel: HTMLElement, preferred?: HTMLElement | null): void {
  const target =
    preferred && panel.contains(preferred) && availableForFocus(preferred)
      ? preferred
      : (focusableElements(panel)[0] ?? panel);
  target.focus();
}

export interface UseOverlayOptions {
  /** Whether the overlay is currently open */
  open: boolean;
  /** Called when the overlay requests close (Escape key) */
  onClose: () => void;
  /** Close on Escape key press (default: true) */
  closeOnEscape?: boolean;
  /** Auto-focus when opened (default: true) */
  autoFocus?: boolean;
  /** Specific element to receive initial focus (overrides first-focusable default) */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

export interface UseOverlayReturn<T extends HTMLElement> {
  /** Attach to the panel/content container — defines the focus trap boundary */
  panelRef: RefObject<T | null>;
  /** Deferred open state for CSS transition classes (true 1 frame after `open`) */
  animateOpen: boolean;
  /** CSS transform-origin value based on last click position */
  transformOrigin: string | undefined;
}

/**
 * Shared overlay behavior for Dialog, SlideOver, and similar components.
 *
 * Handles:
 * - Focus trap (Tab/Shift+Tab cycling within panel)
 * - Stack-safe scroll lock with scrollbar width compensation
 * - Escape key to close
 * - Auto-focus (first focusable or specific element via initialFocusRef)
 * - Focus restoration on close
 * - Animation deferral (1-frame delay for mount-to-open CSS transitions)
 */
export function useOverlay<T extends HTMLElement = HTMLDivElement>({
  open,
  onClose,
  closeOnEscape = true,
  autoFocus = true,
  initialFocusRef,
}: UseOverlayOptions): UseOverlayReturn<T> {
  const panelRef = useRef<T | null>(null);
  const [animation, setAnimation] = useState<{
    requestedOpen: boolean;
    visible: boolean;
    origin: string | undefined;
  }>({ requestedOpen: open, visible: false, origin: undefined });
  if (animation.requestedOpen !== open) {
    setAnimation({ ...animation, requestedOpen: open, visible: false });
  }
  const readOptions = useEffectEvent(() => ({
    open,
    onClose,
    closeOnEscape,
    autoFocus,
    initialFocusRef,
  }));

  // Defer CSS open class by 1 frame so mount-to-open transitions animate correctly
  useEffect(() => {
    if (!open) return;
    const origin = getClickOrigin();
    const raf = requestAnimationFrame(() =>
      setAnimation((previous) =>
        previous.requestedOpen
          ? { ...previous, visible: true, origin }
          : previous
      )
    );
    return () => cancelAnimationFrame(raf);
  }, [open]);

  // Core behavior: focus trap, scroll lock, keyboard, auto-focus
  useLayoutEffect(() => {
    if (!open) return;

    const panel = panelRef.current;
    if (!panel) return;
    const root =
      panel.closest<HTMLElement>('[data-overlay-root]') ??
      panel.closest<HTMLElement>('[role="dialog"]') ??
      panel;
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const previousTabIndex = panel.getAttribute('tabindex');
    if (previousTabIndex === null) panel.tabIndex = -1;
    const previousLayer = root.style.getPropertyValue('z-index');
    const previousLayerPriority = root.style.getPropertyPriority('z-index');
    const entry: OverlayEntry = {
      panel,
      layer: Math.max(
        10000,
        Number.parseInt(getComputedStyle(root).zIndex, 10) || 0,
        (overlays.at(-1)?.layer ?? 9990) + 10
      ),
    };
    root.style.setProperty('z-index', String(entry.layer));
    // Portals live outside their page layout. Track the keyboard on each open
    // overlay without resizing the document or interfering with pinch zoom.
    const viewport = window.visualViewport;
    const heightKey = '--overlay-visible-height';
    const oldHeight = root.style.getPropertyValue(heightKey);
    const oldPriority = root.style.getPropertyPriority(heightKey);
    const syncHeight = () => {
      if (
        !viewport ||
        Math.abs(viewport.scale - 1) > 0.01 ||
        !Number.isFinite(viewport.height) ||
        viewport.height <= 0
      )
        return;
      const height = viewport.height + 'px';
      if (root.style.getPropertyValue(heightKey) !== height)
        root.style.setProperty(heightKey, height);
    };
    // The panel shrinks to the area above the keyboard after the field got focus,
    // which can leave the field below the fold.
    let fieldFrame = 0;
    const onViewportResize = () => {
      syncHeight();
      const field = document.activeElement;
      if (
        !viewport ||
        Math.abs(viewport.scale - 1) > 0.01 ||
        !(field instanceof HTMLElement) ||
        !field.matches('input, textarea, select, [contenteditable="true"]') ||
        !panel.contains(field)
      )
        return;
      cancelAnimationFrame(fieldFrame);
      fieldFrame = requestAnimationFrame(() =>
        field.scrollIntoView({ block: 'nearest' })
      );
    };
    syncHeight();
    viewport?.addEventListener('resize', onViewportResize);

    if (overlays.length === 0) {
      bodyState = {
        overflow: document.body.style.getPropertyValue('overflow'),
        overflowPriority: document.body.style.getPropertyPriority('overflow'),
        padding: document.body.style.getPropertyValue('padding-right'),
        paddingPriority:
          document.body.style.getPropertyPriority('padding-right'),
        returnFocus: previousFocus,
      };
      const scrollbarWidth = Math.max(
        0,
        window.innerWidth - document.documentElement.clientWidth
      );
      if (scrollbarWidth > 0) {
        const padding =
          Number.parseFloat(getComputedStyle(document.body).paddingRight) || 0;
        document.body.style.setProperty(
          'padding-right',
          `${padding + scrollbarWidth}px`,
          bodyState.paddingPriority
        );
      }
      document.body.style.setProperty('overflow', 'hidden', 'important');
    }
    overlays.push(entry);
    overlayVersion = {};

    const onKeyDown = (e: KeyboardEvent) => {
      if (overlays.at(-1) !== entry || e.defaultPrevented) return;
      if (e.key === 'Escape' && readOptions().closeOnEscape) {
        e.preventDefault();
        e.stopPropagation();
        readOptions().onClose();
        return;
      }
      if (e.key === 'Tab') {
        const focusable = focusableElements(panel);
        const first = focusable[0];
        const last = focusable.at(-1);
        if (!first || !last) {
          e.preventDefault();
          panel.focus();
        } else if (
          !panel.contains(document.activeElement) ||
          document.activeElement === panel
        ) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (
        overlays.at(-1) === entry &&
        event.target instanceof Node &&
        !panel.contains(event.target)
      ) {
        focusPanel(panel);
      }
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);

      const wasTop = overlays.at(-1) === entry;
      const index = overlays.indexOf(entry);
      if (index >= 0) {
        overlays.splice(index, 1);
        overlayVersion = {};
      }
      const rootReturnFocus = bodyState?.returnFocus;
      if (overlays.length === 0 && bodyState) {
        document.body.style.setProperty(
          'padding-right',
          bodyState.padding,
          bodyState.paddingPriority
        );
        document.body.style.setProperty(
          'overflow',
          bodyState.overflow,
          bodyState.overflowPriority
        );
        bodyState = undefined;
      }
      cancelAnimationFrame(fieldFrame);
      viewport?.removeEventListener('resize', onViewportResize);
      root.style.setProperty(heightKey, oldHeight, oldPriority);
      root.style.setProperty('z-index', previousLayer, previousLayerPriority);
      if (previousTabIndex === null && panel.getAttribute('tabindex') === '-1')
        panel.removeAttribute('tabindex');
      if (wasTop) {
        const restoreVersion = overlayVersion;
        // React restores its selection after layout cleanup. Restore ours after
        // that commit, unless another overlay has since changed ownership.
        const restoreFocus = () => {
          if (overlayVersion !== restoreVersion) return;
          const active = overlays.at(-1);
          if (active) focusPanel(active.panel, previousFocus);
          else {
            const target =
              rootReturnFocus && availableForFocus(rootReturnFocus)
                ? rootReturnFocus
                : previousFocus;
            if (target && availableForFocus(target)) target.focus();
          }
        };
        // An unmounted panel loses its old focused node, so its established
        // synchronous return remains safe. Retained closing panels wait.
        if (readOptions().open) restoreFocus();
        else queueMicrotask(restoreFocus);
      }
    };
  }, [open]);

  // React may commit the visible class several frames after requesting it.
  // Focusing a visibility:hidden panel silently fails in browsers.
  useLayoutEffect(() => {
    if (!open || !animation.visible || !readOptions().autoFocus) return;
    const panel = panelRef.current;
    if (!panel) return;
    // Reduced-motion overrides can still leave visibility transitioning for one frame.
    let remaining = 12;
    const moveFocus = () => {
      if (
        overlays.at(-1)?.panel !== panel ||
        panel.contains(document.activeElement)
      )
        return;
      if (availableForFocus(panel)) {
        focusPanel(panel, readOptions().initialFocusRef?.current);
      } else if (--remaining > 0) {
        frame = requestAnimationFrame(moveFocus);
      }
    };
    let frame = requestAnimationFrame(moveFocus);
    return () => cancelAnimationFrame(frame);
  }, [open, animation.visible]);

  return {
    panelRef,
    animateOpen: open && animation.visible,
    transformOrigin: animation.origin,
  };
}
