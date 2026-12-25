'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import {
  Check,
  Image as ImageIcon,
  Loader2,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import Image from 'next/image';

import { ConfirmDialog } from '@/core/components/overlays/ConfirmDialog';
import { Dialog } from '@/core/components/overlays/Dialog';
import { useAdminTranslations } from '@/core/lib/i18n/translations';
import { toast } from '@/core/store/toast-store';
import { FileType } from '@/core/types/cms';
import { trpc } from '@/lib/trpc/client';
import { cn } from '@/lib/utils';

export interface MediaPickerDialogProps {
  open: boolean;
  onClose: () => void;
  onSelect: (url: string, alt?: string) => void;
  /** Pre-filter by file type (e.g., FileType.IMAGE for featured image picker). Undefined = all types. */
  defaultFileType?: number;
  /** Lock the file type filter — hides the dropdown when set */
  lockFileType?: boolean;
  /** Pre-filter by uploader user ID */
  defaultUserId?: string;
  /** Show user filter dropdown (for admin to browse other users' media) */
  showUserFilter?: boolean;
}

export function MediaPickerDialog({
  open,
  onClose,
  onSelect,
  defaultFileType = FileType.IMAGE,
  lockFileType = false,
  defaultUserId,
  showUserFilter = false,
}: MediaPickerDialogProps) {
  const __ = useAdminTranslations();
  const utils = trpc.useUtils();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [searchDebounced, setSearchDebounced] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [fileTypeFilter, setFileTypeFilter] = useState<number | undefined>(
    defaultFileType
  );
  const [userIdFilter, setUserIdFilter] = useState<string | undefined>(
    defaultUserId
  );
  const dropZoneRef = useRef<HTMLDivElement>(null);

  // Debounce search
  useEffect(() => {
    const t = setTimeout(() => {
      setSearchDebounced(search);
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const mediaList = trpc.media.list.useQuery(
    {
      page,
      pageSize: 20,
      fileType: fileTypeFilter,
      uploadedById: userIdFilter || undefined,
      search: searchDebounced || undefined,
    },
    { enabled: open }
  );

  // User list for filter (only fetched when showUserFilter is true)
  const userList = trpc.users.list.useQuery(
    { page: 1, pageSize: 100 },
    { enabled: open && showUserFilter }
  );

  const registerMedia = trpc.media.register.useMutation({
    onSuccess: () => utils.media.list.invalidate(),
    onError: (err) => toast.error(err.message),
  });

  const updateMedia = trpc.media.update.useMutation({
    onSuccess: () => utils.media.list.invalidate(),
  });

  const deleteMedia = trpc.media.delete.useMutation({
    onSuccess: () => {
      utils.media.list.invalidate();
      setSelectedId(null);
    },
    onError: (err) => toast.error(err.message),
  });

  const data = mediaList.data;
  const selectedItem = data?.results.find((m) => m.id === selectedId);

  // ── Upload handler (shared by button + drag-drop) ──────────
  const uploadFiles = useCallback(
    async (files: FileList | File[]) => {
      setUploading(true);
      for (const file of Array.from(files)) {
        if (!file.type.startsWith('image/')) {
          toast.error(__('Only image files are supported'));
          continue;
        }
        try {
          const formData = new FormData();
          formData.append('file', file);
          const res = await fetch('/api/upload', {
            method: 'POST',
            body: formData,
          });
          if (!res.ok) {
            const err = (await res.json()) as { error?: string };
            toast.error(err.error ?? 'Upload failed');
            continue;
          }
          const result = (await res.json()) as {
            filename: string;
            filepath: string;
            mimeType: string;
            fileSize: number;
            width?: number;
            height?: number;
            thumbnailPath?: string;
            mediumPath?: string;
            blurDataUrl?: string;
          };
          await registerMedia.mutateAsync({
            filename: result.filename,
            filepath: result.filepath,
            mimeType: result.mimeType,
            fileSize: result.fileSize,
            width: result.width,
            height: result.height,
            thumbnailPath: result.thumbnailPath,
            mediumPath: result.mediumPath,
            blurDataUrl: result.blurDataUrl,
          });
        } catch {
          toast.error(__('Failed to upload {name}', { name: file.name }));
        }
      }
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    },
    [__, registerMedia]
  );

  // ── Drag-drop handlers ─────────────────────────────────────
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Only leave if actually leaving the drop zone
    if (
      dropZoneRef.current &&
      !dropZoneRef.current.contains(e.relatedTarget as Node)
    ) {
      setDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDragOver(false);
      const files = e.dataTransfer.files;
      if (files.length > 0) uploadFiles(files);
    },
    [uploadFiles]
  );

  function handleConfirm() {
    if (!selectedItem) return;
    onSelect(selectedItem.url, selectedItem.altText ?? undefined);
    onClose();
    setSelectedId(null);
    setSearch('');
  }

  function handleClose() {
    onClose();
    setSelectedId(null);
    setSearch('');
  }

  return (
    <>
      <Dialog
        open={open}
        onClose={handleClose}
        size="5xl"
        zoomFromClick
        className="h-[calc(100vh-80px)] max-w-7xl!"
      >
        {/* Header */}
        <div className="media-picker-header flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-t-lg border-b border-(--border-primary) bg-(--surface-inset) px-4 py-3 sm:px-6">
          <h2 className="text-lg font-semibold text-(--text-primary)">
            {__('Media Library')}
          </h2>
          <div className="media-picker-header-actions flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
            {/* Search */}
            <div className="relative">
              <Search className="absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-(--text-muted)" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={__('Search media...')}
                className="input w-40 pl-9 text-sm sm:w-56"
              />
            </div>
            {/* Type filter */}
            {!lockFileType && (
              <select
                value={fileTypeFilter ?? ''}
                onChange={(e) => {
                  setFileTypeFilter(
                    e.target.value ? Number(e.target.value) : undefined
                  );
                  setPage(1);
                }}
                className="select h-9 text-sm"
              >
                <option value="">{__('All types')}</option>
                <option value={FileType.IMAGE}>{__('Images')}</option>
                <option value={FileType.VIDEO}>{__('Videos')}</option>
                <option value={FileType.DOCUMENT}>{__('Documents')}</option>
                <option value={FileType.OTHER}>{__('Other')}</option>
              </select>
            )}
            {/* User filter */}
            {showUserFilter && (
              <select
                value={userIdFilter ?? ''}
                onChange={(e) => {
                  setUserIdFilter(e.target.value || undefined);
                  setPage(1);
                }}
                className="select h-9 text-sm"
              >
                <option value="">{__('All users')}</option>
                {(userList.data?.results ?? []).map(
                  (u: { id: string; name: string; email: string }) => (
                    <option key={u.id} value={u.id}>
                      {u.name || u.email}
                    </option>
                  )
                )}
              </select>
            )}
            {/* Upload button */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={
                fileTypeFilter === FileType.IMAGE
                  ? 'image/*'
                  : fileTypeFilter === FileType.VIDEO
                    ? 'video/*'
                    : '*/*'
              }
              onChange={(e) => {
                if (e.target.files) uploadFiles(e.target.files);
              }}
              className="hidden"
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              className="btn btn-primary"
            >
              {uploading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Upload className="h-4 w-4" />
              )}
              {__('Upload')}
            </button>
            <button
              onClick={handleClose}
              aria-label={__('Close')}
              className="rounded p-1 text-(--text-muted) hover:bg-(--surface-secondary) hover:text-(--text-secondary)"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Body: Grid + Detail panel */}
        <div
          ref={dropZoneRef}
          className={cn(
            'flex min-h-0 flex-1 flex-col transition-colors md:flex-row',
            dragOver &&
              'bg-brand-50 dark:bg-[oklch(0.65_0.17_var(--brand-hue)_/_0.05)]'
          )}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {/* Grid */}
          <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
            {/* Drag-drop overlay */}
            {dragOver && (
              <div className="mb-4 flex items-center justify-center rounded-lg border-2 border-dashed border-brand-400 py-12">
                <div className="text-center">
                  <Upload className="mx-auto h-8 w-8 text-brand-500" />
                  <p className="mt-2 text-sm font-medium text-brand-600 dark:text-brand-400">
                    {__('Drop files to upload')}
                  </p>
                </div>
              </div>
            )}

            {mediaList.isLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="h-6 w-6 animate-spin text-(--text-muted)" />
              </div>
            ) : (data?.results ?? []).length === 0 ? (
              <div className="media-picker-empty flex flex-col items-center justify-center py-12">
                <ImageIcon className="h-12 w-12 text-(--text-muted)" />
                <p className="mt-4 text-sm text-(--text-muted)">
                  {search
                    ? __('No images match your search.')
                    : __('No images yet. Upload or drag files here.')}
                </p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-3 sm:grid-cols-5 lg:grid-cols-6">
                  {(data?.results ?? []).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() =>
                        setSelectedId(item.id === selectedId ? null : item.id)
                      }
                      className={cn(
                        'group relative aspect-square overflow-hidden rounded-lg border-2 transition-colors',
                        selectedId === item.id
                          ? 'border-brand-500 ring-2 ring-brand-200 dark:ring-[oklch(0.65_0.17_var(--brand-hue)_/_0.25)]'
                          : 'border-transparent hover:border-(--border-primary)'
                      )}
                    >
                      <Image
                        src={item.url}
                        alt={item.altText ?? item.filename}
                        fill
                        className="object-cover"
                      />
                      {selectedId === item.id && (
                        <div className="absolute inset-0 flex items-center justify-center bg-brand-500/20">
                          <div className="rounded-full bg-brand-500 p-1">
                            <Check className="h-4 w-4 text-white" />
                          </div>
                        </div>
                      )}
                    </button>
                  ))}
                </div>

                {data && data.totalPages > 1 && (
                  <div className="mt-4 flex justify-center gap-2">
                    <button
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      disabled={page <= 1}
                      className="btn btn-secondary text-xs disabled:opacity-40"
                    >
                      {__('Previous')}
                    </button>
                    <span className="px-3 py-1 text-xs text-(--text-muted)">
                      {page} / {data.totalPages}
                    </span>
                    <button
                      onClick={() =>
                        setPage((p) => Math.min(data.totalPages, p + 1))
                      }
                      disabled={page >= data.totalPages}
                      className="btn btn-secondary text-xs disabled:opacity-40"
                    >
                      {__('Next')}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Detail panel — always visible */}
          <div
            className={cn(
              'max-h-[45%] shrink-0 overflow-y-auto border-t border-(--border-primary) bg-(--surface-inset) md:max-h-none md:w-72 md:border-t-0 md:border-l',
              !selectedItem && 'hidden md:block'
            )}
          >
            {selectedItem ? (
              <div key={selectedItem.id} className="space-y-4 p-4">
                {/* Preview */}
                <div className="relative h-48 max-h-48 w-full">
                  <Image
                    src={selectedItem.url}
                    alt={selectedItem.altText ?? selectedItem.filename}
                    fill
                    className="rounded-lg border border-(--border-primary) object-contain"
                  />
                </div>

                {/* Filename */}
                <div
                  className="truncate text-xs text-(--text-muted)"
                  title={selectedItem.filename}
                >
                  {selectedItem.filename}
                </div>

                {/* File info */}
                <div className="space-y-0.5 text-xs text-(--text-muted)">
                  {selectedItem.width && selectedItem.height && (
                    <div>
                      {selectedItem.width} x {selectedItem.height}px
                    </div>
                  )}
                  <div>{(selectedItem.fileSize / 1024).toFixed(1)} KB</div>
                </div>

                {/* Editable fields */}
                <div className="space-y-3">
                  <div>
                    <label className="mb-1 block text-xs font-medium text-(--text-secondary)">
                      {__('Title')}
                    </label>
                    <input
                      type="text"
                      defaultValue={selectedItem.title ?? ''}
                      onBlur={(e) => {
                        updateMedia.mutate({
                          id: selectedItem.id,
                          title: e.target.value,
                        });
                      }}
                      className="input w-full text-sm"
                      placeholder={__('Image title')}
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-medium text-(--text-secondary)">
                      {__('Alt Text')}
                    </label>
                    <input
                      type="text"
                      defaultValue={selectedItem.altText ?? ''}
                      onBlur={(e) => {
                        updateMedia.mutate({
                          id: selectedItem.id,
                          altText: e.target.value,
                        });
                      }}
                      className="input w-full text-sm"
                      placeholder={__('Describe the image')}
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-medium text-(--text-secondary)">
                      {__('Description')}
                    </label>
                    <textarea
                      defaultValue={selectedItem.description ?? ''}
                      onBlur={(e) => {
                        updateMedia.mutate({
                          id: selectedItem.id,
                          description: e.target.value,
                        });
                      }}
                      rows={3}
                      className="textarea w-full text-sm"
                      placeholder={__('Optional description')}
                    />
                  </div>
                </div>

                {/* Delete */}
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(selectedItem.id)}
                  className="flex items-center gap-1.5 text-xs text-red-500 transition-colors hover:text-red-600"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {__('Delete')}
                </button>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center p-4">
                <p className="text-center text-sm text-(--text-muted)">
                  {__('Select an image to view details')}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="media-picker-footer flex shrink-0 items-center justify-between rounded-b-lg border-t border-(--border-primary) bg-(--surface-inset) px-6 py-3">
          <div className="text-sm text-(--text-muted)">
            {selectedItem ? selectedItem.filename : __('No image selected')}
          </div>
          <div className="flex gap-2">
            <button onClick={handleClose} className="btn btn-secondary">
              {__('Cancel')}
            </button>
            <button
              onClick={handleConfirm}
              disabled={!selectedItem}
              className="btn btn-primary disabled:opacity-50"
            >
              {__('Select')}
            </button>
          </div>
        </div>
      </Dialog>

      <ConfirmDialog
        open={!!confirmDeleteId}
        title={__('Delete media file?')}
        message={__('This file will be permanently deleted.')}
        confirmLabel={__('Delete')}
        variant="danger"
        onConfirm={() => {
          if (confirmDeleteId) deleteMedia.mutate({ id: confirmDeleteId });
          setConfirmDeleteId(null);
        }}
        onCancel={() => setConfirmDeleteId(null)}
      />
    </>
  );
}
