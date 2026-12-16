import { act, fireEvent, renderHook } from '@testing-library/react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { computeResize, useResizableChatInputBox } from './useResizableChatInputBox.js';

it('listens for pointer movement only during a drag and restores the cursor on blur and unmount', () => {
  const add = vi.spyOn(window, 'addEventListener');
  const remove = vi.spyOn(window, 'removeEventListener');
  const wrapper = document.createElement('div');
  const ref = { current: wrapper };
  const { result, unmount } = renderHook(() => useResizableChatInputBox({ containerRef: ref, editableWrapperRef: ref }));
  wrapper.setPointerCapture = vi.fn();
  const start = () => act(() => result.current.getHandleProps('n').onPointerDown?.(
    { currentTarget: wrapper, pointerId: 7, clientY: 250, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as ReactPointerEvent<HTMLDivElement>,
  ));
  const initialCursor = document.body.style.cursor;
  try {
    expect(add.mock.calls.some(([type]) => type === 'pointermove')).toBe(false);
    start();
    const move = add.mock.calls.find(([type]) => type === 'pointermove');
    expect(move).toBeDefined();
    fireEvent.pointerMove(window, { pointerId: 7, clientY: 60 });
    expect(result.current.editableWrapperStyle.height).toBe('190px');
    expect(localStorage.getItem('chat-input-box:size-v2')).not.toContain('190');
    fireEvent(window, new Event('blur'));
    expect(localStorage.getItem('chat-input-box:size-v2')).toContain('190');
    expect(remove).toHaveBeenCalledWith('pointermove', move?.[1]);
    expect(result.current.isResizing).toBe(false);
    expect(document.body.style.cursor).toBe(initialCursor);
    start();
  } finally {
    unmount();
    add.mockRestore();
    remove.mockRestore();
    localStorage.removeItem('chat-input-box:size-v2');
  }
  expect(document.body.style.cursor).toBe(initialCursor);
});

describe('useResizableChatInputBox/computeResize', () => {
  it('keeps current height when no vertical drag', () => {
    const bounds = { minWrapperHeightPx: 96, maxWrapperHeightPx: 400 };
    const start = { startY: 0, startWrapperHeightPx: 200 };

    expect(computeResize(start, { y: 0 }, bounds)).toEqual({
      wrapperHeightPx: 200,
    });
  });

  it('resizes height on north handle (drag up increases) and clamps to bounds', () => {
    const bounds = { minWrapperHeightPx: 96, maxWrapperHeightPx: 240 };
    const start = { startY: 100, startWrapperHeightPx: 120 };

    // drag to y=50 => dy = 50 - 100 = -50 => height = 120 - (-50) = 170
    expect(computeResize(start, { y: 50 }, bounds).wrapperHeightPx).toBe(170);

    // drag to y=0 => dy = 0 - 100 = -100 => height = 120 + 100 = 220
    expect(computeResize(start, { y: 0 }, bounds).wrapperHeightPx).toBe(220);

    // clamp to max: drag to y=-200 => dy = -300 => height = 420, clamped to 240
    expect(computeResize(start, { y: -200 }, bounds).wrapperHeightPx).toBe(240);

    // clamp to min: drag to y=500 => dy = 400 => height = -280, clamped to 96
    expect(computeResize(start, { y: 500 }, bounds).wrapperHeightPx).toBe(96);
  });

  it('clamps height within bounds for large drag', () => {
    const bounds = { minWrapperHeightPx: 96, maxWrapperHeightPx: 520 };
    const start = { startY: 10, startWrapperHeightPx: 200 };

    // drag up by 50 => dy = -40 - 10 = -50 => height = 200 + 50 = 250
    const next = computeResize(start, { y: -40 }, bounds);
    expect(next).toEqual({ wrapperHeightPx: 250 });
  });
});
