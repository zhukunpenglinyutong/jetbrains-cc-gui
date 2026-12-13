import { useEffect, useEffectEvent, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';

interface ImagePreviewOverlayProps {
  src: string;
  alt?: string;
  dialogTitle: string;
  closeTitle: string;
  onClose: () => void;
  triggerRef?: RefObject<HTMLElement | null>;
}

export function ImagePreviewOverlay({
  src, alt, dialogTitle, closeTitle, onClose, triggerRef,
}: ImagePreviewOverlayProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const handleKey = useEffectEvent((event: KeyboardEvent) => {
    // Modal: digits and Enter must not answer a request sheet underneath.
    event.stopPropagation();
    if (event.key !== 'Escape' && event.key !== 'Tab') return;
    event.preventDefault();
    if (event.key === 'Escape') onClose();
    else closeButton.current?.focus({ preventScroll: true });
  });

  useEffect(() => {
    const trigger = triggerRef?.current ?? document.activeElement;
    closeButton.current?.focus({ preventScroll: true });
    document.addEventListener('keydown', handleKey, true);
    return () => {
      document.removeEventListener('keydown', handleKey, true);
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [triggerRef]);

  // A message's layout containment makes fixed descendants relative to the
  // entire reply. Mount outside the scroller and its conversation zoom.
  return createPortal(
    <div
      className="image-preview-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={dialogTitle}
      onClick={event => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <img className="image-preview-content" src={src} alt={alt ?? ''} />
      <button
        ref={closeButton}
        type="button"
        className="image-preview-close"
        aria-label={closeTitle}
        title={closeTitle}
        onClick={onClose}
      >
        ×
      </button>
    </div>,
    document.getElementById('image-preview-root') ?? document.body,
  );
}
