import type { ReactNode } from 'react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';

interface VirtualListProps<T> {
  items: T[];
  itemHeight: (item: T) => number;
  renderItem: (item: T, index: number) => ReactNode;
  getItemKey: (item: T) => React.Key;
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
export default function VirtualList<T>({ items, itemHeight, renderItem, getItemKey }: VirtualListProps<T>) {
  const container = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(() => window.innerHeight || 600);
  const [scrollTop, setScrollTop] = useState(0);
  const offsets = useMemo(() => {
    const result = [0];
    for (const item of items) result.push(result[result.length - 1] + itemHeight(item));
    return result;
  }, [items, itemHeight]);
  useLayoutEffect(() => {
    const node = container.current!;
    const resize = () => { if (node.clientHeight) setHeight(node.clientHeight); };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const total = offsets[items.length];
  const top = Math.min(scrollTop, Math.max(0, total - height));
  const start = Math.max(0, rowAt(offsets, top) - 4);
  const end = rowAt(offsets, top + height) + 5;
  return (
    <div className="history-list" ref={container} onScroll={e => setScrollTop(e.currentTarget.scrollTop)}>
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
