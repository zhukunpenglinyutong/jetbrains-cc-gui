import type { ReactNode } from 'react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

const PREFETCH_DISTANCE = 260; // Four session rows.

interface VirtualListProps<T> {
  items: T[];
  itemHeight: (item: T) => number;
  renderItem: (item: T, index: number) => ReactNode;
  getItemKey: (item: T) => React.Key;
  onNearEnd?: () => void;
  autoFill: boolean;
}

function rowAt(offsets: number[], position: number) {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (offsets[mid] <= position) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Group headers and session rows have different, fixed heights.
export default function VirtualList<T>({
  items, itemHeight, renderItem, getItemKey, onNearEnd, autoFill,
}: VirtualListProps<T>) {
  const container = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const offsets = useMemo(() => {
    const result = [0];
    for (const item of items) result.push(result[result.length - 1] + itemHeight(item));
    return result;
  }, [items, itemHeight]);
  useLayoutEffect(() => {
    const node = container.current!;
    const resize = () => setHeight(node.clientHeight);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const total = offsets[items.length];
  const top = Math.min(scrollTop, Math.max(0, total - height));
  const nearEnd = height > 0 && total - top - height <= PREFETCH_DISTANCE;
  // A new page can still leave the viewport underfilled, even without a scroll event.
  useEffect(() => {
    if (autoFill && nearEnd) onNearEnd?.();
  }, [autoFill, nearEnd, onNearEnd]);

  const start = Math.max(0, rowAt(offsets, top) - 4);
  const end = rowAt(offsets, top + height) + 5;
  return (
    <div className="history-list" ref={container} onScroll={e => {
      const next = e.currentTarget.scrollTop;
      setScrollTop(next);
      if (!autoFill && next > scrollTop && total - next - height <= PREFETCH_DISTANCE) onNearEnd?.();
    }}>
      <div style={{ height: total, position: 'relative' }}>
        <div style={{ position: 'absolute', insetInline: 0, top: offsets[start] }}>
          {items.slice(start, end).map((item, i) => (
            <div key={getItemKey(item)} style={{ height: itemHeight(item) }}>
              {renderItem(item, start + i)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
