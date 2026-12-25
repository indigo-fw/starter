# Shared overlay ownership

useOverlay owns focus, Escape, body scroll and temporary stacking for each open
panel. Only the top registered overlay handles keyboard/focus events. Tab wraps
through visible, enabled, non-inert controls, and an empty panel receives fallback
focus. Explicit initial focus must belong to that panel. Already-consumed Escape
events and a top overlay's closeOnEscape=false do not close a parent.

The first overlay captures the original body overflow/padding values and their
inline priorities. Nested overlays retain the lock; the final close restores
those exact styles and the outer opener. Removing a parent first cannot unlock
the page while its child remains open. Callback/policy changes use React 19.2
Effect Events without releasing ownership or replacing the saved opener.

Retained closing panels restore focus after React's selection-restoration commit.
An ownership version prevents that callback from stealing a newly opened panel's
focus. Unmounted panels preserve synchronous return, including CharacterPicker.
Pending animation/autofocus frames and event listeners are cancelled on cleanup;
Strict Mode replay follows the same ownership rules.

Temporary layers start above the pending consent region and increase for nested
overlays. An explicit data-overlay-root identifies the portaled stacking root
when role=dialog belongs to an inner panel. Otherwise the nearest dialog is used.
Original root z-index and a temporarily added panel tabindex are restored.
Callers still own their role/name, closed-state inert/aria-hidden attributes,
portal/stacking-context structure, backdrop behavior and transitions.

MobileMenu uses this hook, a named modal root, trigger expanded/controls state,
closed inertness and reduced-motion transitions. Its controls use public General
messages, and activating a same-document link also closes the drawer. The shared
hook tests exercise Dialog, SlideOver, Lightbox, empty/hidden controls, nesting,
callback changes, rapid replacement and unmount. This is not exhaustive browser,
screen-reader, fullscreen-video or arbitrary custom stacking-context acceptance.

The paid first-visit PreferenceDialog also portals through this ownership. Its
name field receives initial focus; label bindings, pressed choices and a bounded
scrolling panel keep keyboard controls reachable in short viewports. Escape uses
the existing skip action. Successful submit/skip storage and callbacks retain
their prior contract, while unavailable optional browser storage cannot trap the
customer in the modal. These changes do not grant account or adult access.

Schedule autofocus from the committed visible state. React can batch the
transition across several animation frames, leaving a still-hidden panel
unable to accept focus. Recheck the top owner and preserve focus if the
user already moved into the panel. Keep scroll and Escape ownership active
from mount through the transition. A visibility transition may outlast the
class change under reduced motion. Check the actual panel for up to twelve
frames, cancelling immediately on close or loss of top ownership.
