'use client';

import { useCallback, useRef, useState } from 'react';

import { useAdminTranslations } from '@/core/lib/i18n/translations';

/** Imperative handle for programmatic editor control. */
export interface EditorHandle {
  /** Serialize any pending visual edits before explicit submission. */
  flush?: () => Promise<string>;
  replaceSelection: (text: string) => void;
  insertImage?: (src: string, alt?: string) => void;
}

/** Shared link picker state for CMS editor forms (PostForm, CategoryForm). */
export function useLinkPicker() {
  const [linkPickerOpen, setLinkPickerOpen] = useState(false);
  const editorRef = useRef<EditorHandle | null>(null);

  const handleLinkSelect = useCallback((title: string, url: string) => {
    editorRef.current?.replaceSelection(`[${title}](${url})`);
    setLinkPickerOpen(false);
  }, []);

  const openLinkPicker = useCallback(() => setLinkPickerOpen(true), []);
  const closeLinkPicker = useCallback(() => setLinkPickerOpen(false), []);

  return {
    linkPickerOpen,
    openLinkPicker,
    closeLinkPicker,
    handleLinkSelect,
    editorRef,
  };
}

/** All explicit saves, including keyboard shortcuts, must read pending editor changes. */
export function useEditorSubmit(
  editorRef: React.RefObject<EditorHandle | null>,
  current: string,
  enabled: boolean,
  submit: (value: string) => void,
  onError: (error: unknown, fallback: string) => void
) {
  const __ = useAdminTranslations();
  const reading = useRef(false);
  return async (event: React.FormEvent) => {
    event.preventDefault();
    if (!enabled || reading.current) return;
    reading.current = true;
    const editor = editorRef.current;
    try {
      const content = (await editor?.flush?.()) ?? current;
      if (editorRef.current === editor) submit(content);
    } catch {
      // Internal conversion errors may contain private document text.
      const message = __('Something went wrong. Please try again.');
      if (editorRef.current === editor) onError(new Error(message), message);
    } finally {
      reading.current = false;
    }
  };
}
