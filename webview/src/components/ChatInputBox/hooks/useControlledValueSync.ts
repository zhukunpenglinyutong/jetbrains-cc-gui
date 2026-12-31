import { useContext, useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { RecoveredAttachments } from './useAttachmentPersistence.js';

export interface UseControlledValueSyncOptions {
  value: string | undefined;
  editableRef: React.RefObject<HTMLDivElement | null>;
  isComposingRef: MutableRefObject<boolean>;
  getTextContent: () => string;
  setHasContent: (hasContent: boolean) => void;
  adjustHeight: () => void;
  invalidateCache: () => void;
  cancelPendingInput: () => void;
  /** External draft replacement retires the old clipboard work. */
  invalidateImagePastes?: () => void;
  /**
   * Renders the rich references (@file chips, quote chips) inside the input.
   * The external value is written as plain text, so this has to run afterwards
   * or the draft would show raw `@path` text instead of the rendered chips.
   */
  renderTags?: () => void;
}

/**
 * useControlledValueSync - Sync external `value` into the contenteditable input
 *
 * Only updates when:
 * - `value` is provided (controlled mode)
 * - Not currently in IME composition
 * - The editor is unfocused, or a recovery still matches the exact text captured before merging
 * - External value differs from current DOM content
 *
 * When the element has focus, the DOM is the source of truth and the `value` prop
 * may lag behind due to debounced onInput callbacks. Overwriting innerText while
 * the user types causes characters to disappear.
 */
export function useControlledValueSync({
  value,
  editableRef,
  isComposingRef,
  getTextContent,
  setHasContent,
  adjustHeight,
  invalidateCache,
  cancelPendingInput,
  invalidateImagePastes,
  renderTags,
}: UseControlledValueSyncOptions): void {
  const recovered = useContext(RecoveredAttachments);
  const mounted = useRef(false);
  useEffect(() => {
    const initial = !mounted.current;
    mounted.current = true;
    // Consume once, including when a newer keystroke or IME composition wins.
    const merge = recovered?.text;
    if (merge && recovered) recovered.text = undefined;
    if (value === undefined) return;
    if (!editableRef.current) return;
    if (isComposingRef.current) return;

    // Ordinary controlled values may lag behind local typing. Only a handoff
    // that synchronously flushed this editor can replace text while focused.
    const focused = document.activeElement === editableRef.current;
    const restoring = merge?.after === value;
    if (focused && !restoring) return;

    invalidateCache();
    const currentText = getTextContent();
    // Typing followed by blur can race the effect. Only a newly mounted,
    // still empty editor has no earlier draft to compare with the capture.
    if (restoring && currentText !== merge.before && !(initial && !focused && !currentText)) return;

    if (currentText !== value) {
      // A queued draft must not overwrite the external replacement.
      // A recovery continues the same draft, including pastes requested after capture.
      if (!restoring) invalidateImagePastes?.();
      cancelPendingInput();
      editableRef.current.innerText = value;
      setHasContent(!!value.trim());
      adjustHeight();
      // The value was written as plain text: re-render the rich references it
      // carries so the draft keeps the look the user saw before.
      renderTags?.();

      if (value) {
        const range = document.createRange();
        const selection = window.getSelection();
        if (!selection) return;

        range.selectNodeContents(editableRef.current);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }

      invalidateCache();
    }
  }, [
    recovered,
    value,
    editableRef,
    isComposingRef,
    getTextContent,
    setHasContent,
    adjustHeight,
    invalidateCache,
    cancelPendingInput,
    invalidateImagePastes,
    renderTags,
  ]);
}
