import { memo, useEffect, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { getAppViewport } from '../utils/viewport';

interface ScrollControlProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  inputAreaRef?: React.RefObject<HTMLDivElement | null>;
}

/**
 * ScrollControl - Scroll control button component
 * Features:
 * - Shows up arrow when scrolling up; click to go to top
 * - Shows down arrow when scrolling down; click to go to bottom
 * - Hidden when already at the bottom
 * - Hidden when content fits within one screen
 * - Always positioned 20px above the input area
 */
export const ScrollControl = memo(({ containerRef, inputAreaRef }: ScrollControlProps) => {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const [direction, setDirection] = useState<'up' | 'down'>('down');
  const [bottomOffset, setBottomOffset] = useState(120);

  const THRESHOLD = 100; // Distance from bottom threshold (pixels)
  const HIDE_DELAY = 1500; // Delay before hiding after scrolling stops (milliseconds)

  /**
   * Update button position to always stay 20px above the input area
   */
  const updatePosition = useCallback(() => {
    if (inputAreaRef?.current) {
      const inputRect = inputAreaRef.current.getBoundingClientRect();
      // Use #app's rect as reference - both rects are in the same coordinate space
      const { height: viewportHeight, top: viewportTop, fixedPosDivisor } = getAppViewport();
      const newBottom = (viewportHeight - (inputRect.top - viewportTop) + 20) / fixedPosDivisor;
      setBottomOffset(newBottom);
    }
  }, [inputAreaRef]);

  /**
   * Scroll to top
   */
  const scrollToTop = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    container.scrollTo({
      top: 0,
      behavior: 'smooth',
    });
  }, [containerRef]);

  /**
   * Scroll to bottom
   */
  const scrollToBottom = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    container.scrollTo({
      top: container.scrollHeight,
      behavior: 'smooth',
    });
  }, [containerRef]);

  /**
   * Handle click event
   */
  const handleClick = useCallback(() => {
    if (direction === 'up') {
      scrollToTop();
    } else {
      scrollToBottom();
    }
    // Hide button after click
    setVisible(false);
  }, [direction, scrollToTop, scrollToBottom]);

  /**
   * Listen for scroll and wheel events
   */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    updatePosition();

    // Wheel and scroll often arrive in the same frame. Read the final position
    // once, after native scrolling, and keep only the last vertical direction.
    let frame: number | null = null;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingDirection: 'up' | 'down' | null = null;
    const hide = () => {
      if (hideTimer !== null) clearTimeout(hideTimer);
      hideTimer = null;
      setVisible(false);
    };
    const handleScroll = () => {
      if (frame !== null || (!pendingDirection && hideTimer === null)) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const next = pendingDirection;
        pendingDirection = null;
        if (container.scrollHeight - container.scrollTop - container.clientHeight < THRESHOLD) {
          hide();
        } else if (next) {
          setDirection(next);
          setVisible(true);
          if (hideTimer !== null) clearTimeout(hideTimer);
          hideTimer = setTimeout(hide, HIDE_DELAY);
        }
      });
    };
    const handleWheel = (event: WheelEvent) => {
      if (!event.deltaY || event.ctrlKey) return;
      pendingDirection = event.deltaY > 0 ? 'down' : 'up';
      handleScroll();
    };
    container.addEventListener('scroll', handleScroll, { passive: true });
    container.addEventListener('wheel', handleWheel, { passive: true });

    const handleResize = () => {
      handleScroll();
      updatePosition();
    };
    window.addEventListener('resize', handleResize);

    // Use ResizeObserver to watch for input area size changes
    let resizeObserver: ResizeObserver | null = null;
    if (inputAreaRef?.current) {
      resizeObserver = new ResizeObserver(updatePosition);
      resizeObserver.observe(inputAreaRef.current);
    }

    return () => {
      container.removeEventListener('scroll', handleScroll);
      container.removeEventListener('wheel', handleWheel);
      window.removeEventListener('resize', handleResize);
      if (frame !== null) cancelAnimationFrame(frame);
      if (resizeObserver) {
        resizeObserver.disconnect();
      }
      if (hideTimer !== null) clearTimeout(hideTimer);
    };
  }, [containerRef, inputAreaRef, updatePosition]);

  if (!visible) return null;

  const buttonStyle: React.CSSProperties = { bottom: `${bottomOffset}px` };
  const svgStyle: React.CSSProperties = { transform: direction === 'up' ? 'rotate(180deg)' : 'none' };

  return (
    <button
      className="scroll-control-button"
      style={buttonStyle}
      onClick={handleClick}
      aria-label={direction === 'up' ? t('chat.backToTop') : t('chat.backToBottom')}
      title={direction === 'up' ? t('chat.backToTop') : t('chat.backToBottom')}
    >
      <svg
        width="24"
        height="24"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={svgStyle}
      >
        <path d="M12 5v14M19 12l-7 7-7-7" />
      </svg>
    </button>
  );
});
