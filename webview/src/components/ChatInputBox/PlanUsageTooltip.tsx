import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentRef, type KeyboardEvent, type ReactNode } from 'react';
import Tooltip from 'antd/es/tooltip';

const TOOLTIP_WIDTH = 'min(340px, calc(100vw - 16px))';

interface PlanUsageTooltipProps {
  tooltip: string;
  details?: ReactNode;
  summary?: ReactNode;
  className: string;
  children: ReactNode;
}

/** Keep full usage details outside the input's clipping and zoom containers. */
export function PlanUsageTooltip({ tooltip, details, summary, className, children }: PlanUsageTooltipProps) {
  const [mode, setMode] = useState<'closed' | 'preview' | 'pinned'>('closed');
  const open = mode !== 'closed';
  const pinned = mode === 'pinned';
  const summaryRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<ComponentRef<typeof Tooltip>>(null);
  const [layout, setLayout] = useState<{ placement: 'top' | 'bottom'; maxHeight?: number }>({ placement: 'top' });

  const updateLayout = useCallback(() => {
    const rect = summaryRef.current?.getBoundingClientRect();
    if (!rect) return;
    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    const placement = spaceAbove >= spaceBelow ? 'top' : 'bottom';
    // Reserve room for the tooltip padding, arrow and viewport margin.
    const maxHeight = Math.max(32, Math.max(spaceAbove, spaceBelow) - 40);
    setLayout((current) => {
      if (current.placement === placement && current.maxHeight === maxHeight) return current;
      return { placement, maxHeight };
    });
    tooltipRef.current?.forceAlign();
  }, []);

  // Apply alignment again after a new placement or height limit reaches the DOM.
  useLayoutEffect(() => {
    if (open) tooltipRef.current?.forceAlign();
  }, [open, layout, tooltip]);

  useEffect(() => {
    if (!open) return;
    window.addEventListener('resize', updateLayout);
    const observer = new ResizeObserver(updateLayout);
    const anchor = summaryRef.current;
    if (anchor) {
      observer.observe(anchor);
      // Resizing the composer moves the anchor without resizing the summary itself.
      const composer = anchor.closest('.chat-input-box');
      if (composer) observer.observe(composer);
    }
    return () => {
      window.removeEventListener('resize', updateLayout);
      observer.disconnect();
    };
  }, [open, updateLayout]);

  useEffect(() => {
    if (!pinned) return;
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || summaryRef.current?.contains(target)
        || detailsRef.current?.closest('.plan-usage-tooltip')?.contains(target)) return;
      setMode('closed');
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
    };
  }, [pinned]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (event.key === 'Escape') {
      setMode('closed');
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const details = detailsRef.current;
    if (!details || event.altKey || event.ctrlKey || event.metaKey) return;
    // Keep focus on the summary so scrolling does not dismiss the focus-triggered tooltip.
    switch (event.key) {
      case 'ArrowUp':
        details.scrollTop -= 32;
        break;
      case 'ArrowDown':
        details.scrollTop += 32;
        break;
      case 'PageUp':
        details.scrollTop -= details.clientHeight;
        break;
      case 'PageDown':
        details.scrollTop += details.clientHeight;
        break;
      case 'Home':
        details.scrollTop = 0;
        break;
      case 'End':
        details.scrollTop = details.scrollHeight;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <Tooltip
      ref={tooltipRef}
      title={
        <div
          ref={detailsRef}
          className="plan-usage-details"
          tabIndex={pinned ? -1 : undefined}
          style={{ maxHeight: layout.maxHeight }}
          onClick={event => event.stopPropagation()}
          onKeyDown={handleKeyDown}
        >
          {details ?? tooltip}
        </div>
      }
      trigger={pinned ? [] : ['hover', 'focus']}
      placement={layout.placement}
      color="var(--dropdown-bg)"
      // Skip the default zoom and its startup frames. The card fades in on mount.
      motion={details ? { motionName: '' } : undefined}
      classNames={{ root: details ? 'plan-usage-tooltip plan-usage-card' : 'plan-usage-tooltip' }}
      styles={{ root: { width: details ? TOOLTIP_WIDTH : undefined, maxWidth: TOOLTIP_WIDTH } }}
      mouseEnterDelay={0.15}
      mouseLeaveDelay={0.2}
      destroyOnHidden
      open={open}
      onOpenChange={(visible) => {
        if (pinned) return;
        if (visible) updateLayout();
        setMode(visible ? 'preview' : 'closed');
      }}
    >
      <div
        ref={summaryRef}
        className={className}
        role="group"
        tabIndex={summary ? undefined : 0}
        aria-label={tooltip}
        aria-keyshortcuts="ArrowUp ArrowDown PageUp PageDown Home End Escape"
        data-tooltip={tooltip}
        onKeyDown={handleKeyDown}
      >
        {summary && (
          <button
            type="button"
            className="plan-usage-toggle"
            aria-pressed={pinned}
            onClick={(event) => {
              // The composer otherwise takes focus back and dismisses the preview.
              event.stopPropagation();
              if (!open) updateLayout();
              setMode(pinned ? 'closed' : 'pinned');
            }}
          >
            {summary}
          </button>
        )}
        {children}
      </div>
    </Tooltip>
  );
}
