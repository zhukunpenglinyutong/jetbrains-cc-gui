import { useCallback, useEffect, useRef, useState } from 'react';

/** Share pointer ownership and cleanup across the input and dialog resize handles. */
export function useVerticalResizeDrag() {
  const [isResizing, setIsResizing] = useState(false);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const startResize = useCallback((event: React.PointerEvent, onMove: (clientY: number) => void) => {
    event.preventDefault();
    if (stop.current) return;
    const { pointerId, currentTarget } = event;
    currentTarget.setPointerCapture(pointerId);
    const { userSelect, cursor } = document.body.style;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'ns-resize';
    setIsResizing(true);

    const move = (e: PointerEvent) => {
      if (e.pointerId === pointerId) onMove(e.clientY);
    };
    const end = (e: PointerEvent) => {
      if (e.pointerId === pointerId) finish();
    };
    const finish = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('lostpointercapture', end);
      window.removeEventListener('blur', finish);
      document.body.style.userSelect = userSelect;
      document.body.style.cursor = cursor;
      stop.current = null;
      setIsResizing(false);
    };
    stop.current = finish;
    // Resize handles use touch-action: none. Only an active drag needs events.
    window.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('lostpointercapture', end);
    window.addEventListener('blur', finish);
  }, []);

  return { startResize, isResizing };
}
