import { useCallback } from 'react';
import type { Attachment } from '../types.js';
import { firstClipboardImage, queueClipboardImage, queueDroppedImages } from './pasteAndDropImages.js';
import { insertDroppedText, pasteClipboardText } from './pasteAndDropText.js';
import { useDraftImageQueue } from './useDraftImageQueue.js';

interface UsePasteAndDropOptions {
  editableRef: React.RefObject<HTMLDivElement | null>;
  pathMappingRef: React.MutableRefObject<Map<string, string>>;
  getTextContent: () => string;
  adjustHeight: () => void;
  renderFileTags: () => void;
  setHasContent: (hasContent: boolean) => void;
  setInternalAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
  /** Pending images belong to this session, not just to the mounted input box. */
  currentSessionId?: string | null;
  onInput?: (content: string) => void;
  closeAllCompletions: () => void;
  handleInput: (inputType?: string) => void;
  /** Immediately flush pending debounced onInput to sync parent state */
  flushInput: () => void;
}

interface UsePasteAndDropReturn {
  /** Handle paste event - detect images and plain text */
  handlePaste: (e: React.ClipboardEvent) => void;
  /** Handle drag over event */
  handleDragOver: (e: React.DragEvent) => void;
  /** Handle drop event - detect images and file paths */
  handleDrop: (e: React.DragEvent) => void;
  /** Keep submit controls closed until image reads and comparisons settle. */
  isPreparingImages: boolean;
  /** Synchronous guard also covers a submit before React publishes the pending state. */
  hasPendingImagePastes: () => boolean;
  /** A submitted or replaced draft must forget old work and clipboard replay history. */
  invalidateImagePastes: () => void;
}

/**
 * usePasteAndDrop - Handle paste and drag-drop operations
 *
 * Features:
 * - Paste images as attachments (Base64 encoded)
 * - Paste text including file paths
 * - Drag and drop files/images
 * - Auto-create file references from dropped paths
 */
export function usePasteAndDrop({
  editableRef,
  pathMappingRef,
  getTextContent,
  adjustHeight,
  renderFileTags,
  setHasContent,
  setInternalAttachments,
  currentSessionId = null,
  onInput,
  closeAllCompletions,
  handleInput,
  flushInput,
}: UsePasteAndDropOptions): UsePasteAndDropReturn {
  const { queuePastedImage, requestNativeImage, ...imageState } = useDraftImageQueue(
    currentSessionId,
    setInternalAttachments,
  );

  /** Handle paste event - detect images and plain text */
  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.items;
      const hasItems = items && items.length > 0;
      const image = hasItems ? firstClipboardImage(items) : undefined;
      e.preventDefault();
      if (!hasItems || image) {
        queueClipboardImage(image, queuePastedImage, requestNativeImage);
        return;
      }

      // If no image, try to get text or file path
      pasteClipboardText(e.clipboardData, items, {
        editableRef,
        pathMappingRef,
        renderFileTags,
        handleInput,
        flushInput,
      }, requestNativeImage);
    },
    [
      editableRef,
      pathMappingRef,
      renderFileTags,
      queuePastedImage,
      requestNativeImage,
      handleInput,
      flushInput,
    ]
  );

  /** Handle drag over event */
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Set drop effect to copy
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  /** Handle drop event - detect images and file paths */
  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();

      // First get text content (file path), then check file objects.
      const text = e.dataTransfer?.getData('text/plain');
      const files = e.dataTransfer?.files;
      // If there are image files, don't process text
      if (files && queueDroppedImages(files, queuePastedImage)) return;
      if (!text || !text.trim()) return;

      insertDroppedText(text, pathMappingRef.current, editableRef.current);
      // Close all completion menus
      closeAllCompletions();

      // Directly trigger state update, don't call handleInput (avoid re-detecting completion)
      const newText = getTextContent();
      setHasContent(!!newText.trim());
      adjustHeight();
      onInput?.(newText);

      // Immediately render file tags (don't wait for space)
      setTimeout(() => {
        renderFileTags();
      }, 50);
    },
    [
      editableRef,
      pathMappingRef,
      getTextContent,
      adjustHeight,
      renderFileTags,
      setHasContent,
      queuePastedImage,
      onInput,
      closeAllCompletions,
    ]
  );

  return { handlePaste, handleDragOver, handleDrop, ...imageState };
}
