'use client';

import { useState } from 'react';

/** Move one entry of a list to another position. */
export function moveRow<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/**
 * Drag and drop for an ordered list. Only the grip arms a row, so its text, inputs and buttons
 * keep working. Give keyboard and touch users move buttons too: this is the shortcut.
 */
export function useRowDrag(
  onMove: (from: number, to: number) => void,
  disabled = false
) {
  const [armed, setArmed] = useState<number | null>(null);
  const [from, setFrom] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  function end() {
    setArmed(null);
    setFrom(null);
    setOver(null);
  }
  return {
    grip: (index: number) => ({
      onPointerDown: () => setArmed(disabled ? null : index),
      onPointerUp: () => setArmed(null),
    }),
    row: (index: number) => ({
      draggable: !disabled && armed === index,
      'data-drop':
        from === null || over !== index || from === index
          ? undefined
          : from > index
            ? 'before'
            : 'after',
      onDragStart: (event: React.DragEvent) => {
        event.dataTransfer.effectAllowed = 'move';
        setFrom(index);
      },
      onDragOver: (event: React.DragEvent) => {
        if (from === null) return;
        event.preventDefault();
        if (over !== index) setOver(index);
      },
      onDrop: (event: React.DragEvent) => {
        event.preventDefault();
        if (from !== null && from !== index && !disabled) onMove(from, index);
        end();
      },
      onDragEnd: end,
    }),
  };
}

export const ROW_DROP_STYLE =
  'data-[drop=before]:border-t-2 data-[drop=before]:border-t-brand-600 data-[drop=after]:border-b-2 data-[drop=after]:border-b-brand-600';
