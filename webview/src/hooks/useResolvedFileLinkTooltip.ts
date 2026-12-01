import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveFilePathWithCallback } from '../utils/bridge';
import { useFloatingTextTooltip } from './useFloatingTextTooltip';
import { LRUCache } from '../utils/lruCache';

const normalizeTooltipText = (text: string | null | undefined): string | undefined => {
  if (!text || !text.trim()) {
    return undefined;
  }
  return text;
};

export function useResolvedFileLinkTooltip(
  filePath: string | undefined,
  fallbackText: string | undefined,
): {
  onMouseEnter: (e: React.MouseEvent) => void;
  onMouseMove: (e: React.MouseEvent) => void;
  onMouseLeave: () => void;
} {
  const tooltip = useFloatingTextTooltip();
  const [resolvedTextCache] = useState(() => new LRUCache<string, string>(200));
  const currentHoverPathRef = useRef<string | undefined>(undefined);
  const currentTooltipTextRef = useRef<string | undefined>(undefined);
  const mountedRef = useRef(true);
  const latestMousePositionRef = useRef({ clientX: 0, clientY: 0 });

  // A reused row can acquire a new target while a resolve is still in flight.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      currentHoverPathRef.current = undefined;
      currentTooltipTextRef.current = undefined;
      tooltip.hideTooltip();
    };
  }, [tooltip, filePath, fallbackText]);

  const onMouseEnter = useCallback((e: React.MouseEvent) => {
    latestMousePositionRef.current = { clientX: e.clientX, clientY: e.clientY };
    currentHoverPathRef.current = filePath;
    currentTooltipTextRef.current = undefined;
    tooltip.hideTooltip();

    const fallback = normalizeTooltipText(fallbackText);
    if (!filePath) {
      if (fallback) {
        currentTooltipTextRef.current = fallback;
        tooltip.showTooltip(fallback, e.clientX, e.clientY);
      }
      return;
    }

    const cachedText = resolvedTextCache.get(filePath);
    const initialText = cachedText ?? fallback;
    if (initialText) {
      currentTooltipTextRef.current = initialText;
      tooltip.showTooltip(initialText, e.clientX, e.clientY);
    }

    resolveFilePathWithCallback(filePath, (resolvedPath) => {
      if (!mountedRef.current || currentHoverPathRef.current !== filePath) {
        return;
      }

      const resolvedText = normalizeTooltipText(resolvedPath);
      if (resolvedText) {
        resolvedTextCache.set(filePath, resolvedText);
        currentTooltipTextRef.current = resolvedText;
        const { clientX, clientY } = latestMousePositionRef.current;
        tooltip.showTooltip(resolvedText, clientX, clientY);
        return;
      }

      // Backend could not produce a display path (e.g. no project root,
      // canonicalization failure). Fall back to the link text if available;
      // otherwise hide the tooltip.
      resolvedTextCache.delete(filePath);
      if (fallback) {
        currentTooltipTextRef.current = fallback;
        const { clientX, clientY } = latestMousePositionRef.current;
        tooltip.showTooltip(fallback, clientX, clientY);
      } else {
        currentTooltipTextRef.current = undefined;
        tooltip.hideTooltip();
      }
    });
  }, [fallbackText, filePath, resolvedTextCache, tooltip]);

  const onMouseMove = useCallback((e: React.MouseEvent) => {
    latestMousePositionRef.current = { clientX: e.clientX, clientY: e.clientY };
    if (!currentTooltipTextRef.current) {
      return;
    }
    tooltip.moveTooltip(currentTooltipTextRef.current, e.clientX, e.clientY);
  }, [tooltip]);

  const onMouseLeave = useCallback(() => {
    currentHoverPathRef.current = undefined;
    currentTooltipTextRef.current = undefined;
    tooltip.hideTooltip();
  }, [tooltip]);

  // Callers spread this into memoized rows and keep derived state memoized on
  // its identity, so returning a new object per render would defeat both.
  return useMemo(
    () => ({ onMouseEnter, onMouseMove, onMouseLeave }),
    [onMouseEnter, onMouseMove, onMouseLeave],
  );
}
