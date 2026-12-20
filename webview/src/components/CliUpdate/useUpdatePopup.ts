import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useDropdownPosition } from '../../hooks/useDropdownPosition';

export function useUpdatePopup(preferredAlignment: 'left' | 'right') {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const { positionedStyle, maxHeight, recalculate } = useDropdownPosition({
    buttonRef, dropdownRef, preferredAlignment, minWidth: 204,
  });

  useLayoutEffect(() => {
    if (!open) return;
    recalculate();
    dropdownRef.current?.querySelector('button')?.focus({ preventScroll: true });
    window.addEventListener('resize', recalculate);
    return () => window.removeEventListener('resize', recalculate);
  }, [open, recalculate]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !dropdownRef.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  function close() {
    setOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  }

  function onKeyDown(event: KeyboardEvent) {
    if (open && event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
  }

  return { buttonRef, dropdownRef, open, setOpen, close, onKeyDown, style: { ...positionedStyle, maxHeight } };
}
