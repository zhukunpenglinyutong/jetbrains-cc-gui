import { act, fireEvent, renderHook } from '@testing-library/react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useDialogResize } from './useDialogResize';

it('keeps idle dialogs off the pointer path and measures zoom once per drag', () => {
  const add = vi.spyOn(window, 'addEventListener');
  const { result, unmount } = renderHook(() => useDialogResize());
  const dialog = document.createElement('div');
  Object.defineProperty(dialog, 'offsetHeight', { value: 200 });
  const bounds = vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 250));
  result.current.dialogRef.current = dialog;
  const handle = document.createElement('div');
  handle.setPointerCapture = vi.fn();
  const initialCursor = document.body.style.cursor;
  try {
    expect(add.mock.calls.some(([type]) => type === 'pointermove')).toBe(false);
    act(() => result.current.handleResizeStart({
      currentTarget: handle, clientY: 300, pointerId: 7, preventDefault: vi.fn(),
    } as unknown as ReactPointerEvent));
    fireEvent.pointerMove(window, { pointerId: 7, clientY: 275 });
    fireEvent.pointerMove(window, { pointerId: 7, clientY: 250 });
    expect(result.current.dialogHeight).toBe(240);
    expect(bounds).toHaveBeenCalledTimes(1);
    fireEvent.pointerCancel(window, { pointerId: 7 });
    fireEvent.pointerMove(window, { pointerId: 7, clientY: 200 });
    expect(result.current.dialogHeight).toBe(240);
    expect(document.body.style.cursor).toBe(initialCursor);
  } finally {
    unmount();
    add.mockRestore();
  }
});
