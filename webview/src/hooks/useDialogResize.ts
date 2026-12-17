import { useCallback, useRef, useState } from 'react';
import { useVerticalResizeDrag } from './useVerticalResizeDrag';

interface UseDialogResizeOptions {
  minHeight?: number;
}

interface UseDialogResizeReturn {
  dialogRef: React.RefObject<HTMLDivElement | null>;
  dialogHeight: number | null;
  setDialogHeight: React.Dispatch<React.SetStateAction<number | null>>;
  handleResizeStart: (e: React.PointerEvent) => void;
}

/**
 * Hook for dialog drag-to-resize behavior.
 * Manages pointer events for resizing a dialog by dragging its top edge.
 */
export function useDialogResize({ minHeight = 150 }: UseDialogResizeOptions = {}): UseDialogResizeReturn {
  const [dialogHeight, setDialogHeight] = useState<number | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const { startResize } = useVerticalResizeDrag();

  const handleResizeStart = useCallback((e: React.PointerEvent) => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const startY = e.clientY;
    const startHeight = dialog.offsetHeight;
    // The CSS zoom is constant for this drag. Avoid forcing layout after each height change.
    const scale = (startHeight && dialog.getBoundingClientRect().height / startHeight) || 1;
    const maxHeight = window.innerHeight * 0.76 / scale;
    startResize(e, y => {
      const height = startHeight + (startY - y) / scale;
      setDialogHeight(Math.max(minHeight, Math.min(maxHeight, height)));
    });
  }, [minHeight, startResize]);

  return { dialogRef, dialogHeight, setDialogHeight, handleResizeStart };
}
