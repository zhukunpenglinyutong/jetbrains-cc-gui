import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { ScrollControl } from './ScrollControl';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('ScrollControl', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function setup() {
    const container = document.createElement('div');
    const readHeight = vi.fn(() => 1500);
    Object.defineProperty(container, 'scrollHeight', { get: readHeight });
    Object.defineProperty(container, 'clientHeight', { value: 500 });
    container.scrollTo = vi.fn();
    const view = render(<ScrollControl containerRef={{ current: container }} />);
    readHeight.mockClear();
    return { ...view, container, readHeight };
  }

  it('reads layout once per frame and shows the latest vertical direction', () => {
    const { container, readHeight, getByRole, queryByRole } = setup();
    fireEvent.wheel(container, { deltaY: 20 });
    fireEvent.scroll(container);
    fireEvent.wheel(container, { deltaY: -10 });
    fireEvent.wheel(container, { deltaX: 10 });
    expect(readHeight).not.toHaveBeenCalled();
    act(() => vi.advanceTimersToNextFrame());
    expect(readHeight).toHaveBeenCalledTimes(1);
    fireEvent.click(getByRole('button', { name: 'chat.backToTop' }));
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    expect(queryByRole('button')).toBeNull();

    fireEvent.wheel(container, { deltaY: 20 });
    act(() => vi.advanceTimersToNextFrame());
    expect(getByRole('button', { name: 'chat.backToBottom' })).toBeTruthy();
    act(() => vi.advanceTimersByTime(1500));
    expect(queryByRole('button')).toBeNull();
  });

  it('uses the post-scroll position and cancels pending work on unmount', () => {
    const { container, readHeight, unmount, queryByRole } = setup();
    fireEvent.wheel(container, { deltaY: 100 });
    Object.defineProperty(container, 'scrollTop', { value: 1000 });
    act(() => vi.advanceTimersToNextFrame());
    expect(queryByRole('button')).toBeNull();
    readHeight.mockClear();
    fireEvent.wheel(container, { deltaY: -10 });
    unmount();
    act(() => vi.advanceTimersToNextFrame());
    expect(readHeight).not.toHaveBeenCalled();
  });

  it('ignores idle scroll events and lets the down button return to the bottom', () => {
    const { container, readHeight, getByRole } = setup();
    fireEvent.scroll(container);
    fireEvent.wheel(container, { deltaX: 4 });
    act(() => vi.advanceTimersToNextFrame());
    expect(readHeight).not.toHaveBeenCalled();
    fireEvent.wheel(container, { deltaY: 20 });
    act(() => vi.advanceTimersToNextFrame());
    fireEvent.click(getByRole('button', { name: 'chat.backToBottom' }));
    expect(container.scrollTo).toHaveBeenCalledWith({ top: 1500, behavior: 'smooth' });
  });
});
