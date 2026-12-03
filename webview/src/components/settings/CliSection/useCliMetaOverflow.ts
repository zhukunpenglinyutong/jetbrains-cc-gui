import { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';

const COMPACT_MEDIA_QUERY = '(max-width: 560px)';
const OVERFLOW_TOLERANCE_PX = 1;

// Shared ResizeObserver so all CLI cards observe width changes through one observer.
const resizeCallbacks = new Map<Element, () => void>();
let sharedResizeObserver: ResizeObserver | null = null;

function getSharedResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === 'undefined') {
    return null;
  }
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        resizeCallbacks.get(entry.target)?.();
      }
    });
  }
  return sharedResizeObserver;
}

function observeElementResize(element: Element, onResize: () => void): () => void {
  const observer = getSharedResizeObserver();
  if (!observer) {
    return () => {};
  }
  resizeCallbacks.set(element, onResize);
  observer.observe(element);
  return () => {
    resizeCallbacks.delete(element);
    observer.unobserve(element);
    if (resizeCallbacks.size === 0 && sharedResizeObserver) {
      sharedResizeObserver.disconnect();
      sharedResizeObserver = null;
    }
  };
}

// Shared matchMedia subscription so cards only re-render when crossing the 560px breakpoint.
let compactMediaQueryList: MediaQueryList | null = null;
let compactMediaHandle: (() => void) | null = null;
const compactListeners = new Set<() => void>();

function getCompactMediaQueryList(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return null;
  }
  return compactMediaQueryList ?? window.matchMedia(COMPACT_MEDIA_QUERY);
}

function subscribeCompactViewport(listener: () => void): () => void {
  const mql = getCompactMediaQueryList();
  if (!mql) {
    return () => {};
  }

  if (compactListeners.size === 0) {
    compactMediaQueryList = mql;
    const handleChange = () => {
      compactListeners.forEach((cb) => cb());
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleChange);
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(handleChange);
    }
    compactMediaHandle = handleChange;
  }

  compactListeners.add(listener);
  return () => {
    compactListeners.delete(listener);
    if (compactListeners.size === 0 && compactMediaHandle && compactMediaQueryList) {
      if (typeof compactMediaQueryList.removeEventListener === 'function') {
        compactMediaQueryList.removeEventListener('change', compactMediaHandle);
      } else if (typeof compactMediaQueryList.removeListener === 'function') {
        compactMediaQueryList.removeListener(compactMediaHandle);
      }
      compactMediaHandle = null;
      compactMediaQueryList = null;
    }
  };
}

function getCompactViewportSnapshot(): boolean {
  return getCompactMediaQueryList()?.matches ?? false;
}

function getServerCompactSnapshot(): boolean {
  return false;
}

export interface CliMetaExpandState {
  expanded: boolean;
  canExpand: boolean;
  detailsId: string;
  metaRef: RefObject<HTMLSpanElement | null>;
  toggleExpanded: () => void;
  setTriggerFocused: (focused: boolean) => void;
}

/**
 * Tracks whether a single-line CLI meta description overflows or is hidden on
 * narrow viewports, and manages accessible inline expand/collapse state.
 */
export function useCliMetaOverflow(
  text: string,
  hasExtraDetails: boolean,
): CliMetaExpandState {
  const [expanded, setExpanded] = useState(false);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [triggerFocused, setTriggerFocused] = useState(false);
  const metaRef = useRef<HTMLSpanElement | null>(null);
  const detailsId = useId();
  const isCompact = useSyncExternalStore(
    subscribeCompactViewport,
    getCompactViewportSnapshot,
    getServerCompactSnapshot,
  );

  // Preserve keyboard focus if the preview starts to fit while the trigger is focused.
  const canExpand = expanded || isCompact || isOverflowing || hasExtraDetails || triggerFocused;

  // An overflow swaps the plain label for a button. The button never has more
  // room than the label it replaces, so the swap cannot flip back on its own.
  const measureOverflow = useCallback(() => {
    const element = metaRef.current;
    if (!element || !element.isConnected) {
      return;
    }
    const { scrollWidth, clientWidth } = element;
    // A zero-width preview can overflow, but 0/0 means it has no layout yet.
    if (scrollWidth === 0 && clientWidth === 0) return;
    setIsOverflowing(scrollWidth > clientWidth + OVERFLOW_TOLERANCE_PX);
  }, []);

  useLayoutEffect(() => {
    if (expanded || isCompact || hasExtraDetails) {
      return;
    }
    const element = metaRef.current;
    if (!element) {
      return;
    }
    measureOverflow();
    return observeElementResize(element, measureOverflow);
    // `canExpand` changes which node is rendered, so the observer must attach
    // to the element the current branch actually renders.
  }, [text, expanded, isCompact, hasExtraDetails, canExpand, measureOverflow]);

  const toggleExpanded = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  return {
    expanded,
    canExpand,
    detailsId,
    metaRef,
    toggleExpanded,
    setTriggerFocused,
  };
}
