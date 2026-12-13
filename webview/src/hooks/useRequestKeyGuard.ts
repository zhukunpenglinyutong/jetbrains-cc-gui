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
  const ignoresKey = useCallback((event: KeyboardEvent) => !armed.current || isEditableEventTarget(event.target), []);
  return { armKeys, ignoresKey };
}
