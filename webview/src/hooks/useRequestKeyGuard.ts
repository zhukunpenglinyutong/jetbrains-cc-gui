import { useCallback, useLayoutEffect, useRef } from 'react';
import { isEditableEventTarget } from '../utils/isEditableEventTarget';

/**
 * A blocking request sheet hides the chat input, so keys typed for it land on
 * the page body. Shortcuts stay off until the user reaches into the sheet.
 */
export function useRequestKeyGuard(isOpen: boolean) {
  const armed = useRef(true);
  // Runs before the browser drops focus from the hidden input.
  useLayoutEffect(() => {
    if (isOpen) armed.current = !isEditableEventTarget(document.activeElement);
  }, [isOpen]);
  const armKeys = useCallback(() => {
    armed.current = true;
  }, []);
  const ignoresKey = useCallback(({ target }: KeyboardEvent) => {
    if (!armed.current || isEditableEventTarget(target)) return true;
    // Keep page-level shortcuts when focus is neutral. Once the user tabs out
    // of the sheet, the focused control (e.g. a receipt summary) owns its keys.
    return target instanceof Element && target !== document.body && target !== document.documentElement
      && !target.closest('.permission-dialog-overlay');
  }, []);
  return { armKeys, ignoresKey };
}
