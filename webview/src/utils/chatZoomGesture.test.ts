import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createChatZoomKeyHandler,
  createChatZoomPinchHandlers,
  createChatZoomWheelHandler,
  installChatZoomGestures,
} from './chatZoomGesture';
import { resetChatZoom, stepChatZoom } from './chatZoomPreference';

vi.mock('./chatZoomPreference', () => ({
  stepChatZoom: vi.fn(),
  resetChatZoom: vi.fn(),
}));

const makeWheelEvent = (overrides: Partial<WheelEvent> = {}): WheelEvent => ({
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  deltaX: 0,
  deltaY: 0,
  deltaMode: 0,
  cancelable: true,
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
  ...overrides,
} as unknown as WheelEvent);

const makeKeyEvent = (overrides: Partial<KeyboardEvent> = {}): KeyboardEvent => ({
  ctrlKey: true,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  code: 'Digit0',
  preventDefault: vi.fn(),
  ...overrides,
} as unknown as KeyboardEvent);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('createChatZoomWheelHandler', () => {
  it('steps in on Ctrl+wheel up and cancels the page zoom', () => {
    const onStep = vi.fn();
    const event = makeWheelEvent({ ctrlKey: true, deltaY: -100 });

    createChatZoomWheelHandler(onStep)(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(onStep).toHaveBeenCalledWith(1);
  });

  it('steps out on Ctrl+wheel down', () => {
    const onStep = vi.fn();

    createChatZoomWheelHandler(onStep)(makeWheelEvent({ ctrlKey: true, deltaY: 100 }));

    expect(onStep).toHaveBeenCalledWith(-1);
  });

  it('applies all notches in a single update and keeps the remainder', () => {
    const onStep = vi.fn();
    const handler = createChatZoomWheelHandler(onStep);
    handler(makeWheelEvent({ ctrlKey: true, deltaY: 250 }));
    expect(onStep).toHaveBeenCalledExactlyOnceWith(-2);
    handler(makeWheelEvent({ ctrlKey: true, deltaY: 50 }));
    expect(onStep).toHaveBeenLastCalledWith(-1);
  });

  it('leaves plain wheel events alone', () => {
    const onStep = vi.fn();
    const event = makeWheelEvent({ deltaY: 100 });

    createChatZoomWheelHandler(onStep)(event);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(onStep).not.toHaveBeenCalled();
  });

  it('leaves Ctrl+Alt and Ctrl+Meta gestures to other shortcuts', () => {
    const onStep = vi.fn();
    const altEvent = makeWheelEvent({ ctrlKey: true, altKey: true, deltaY: -100 });
    const metaEvent = makeWheelEvent({ ctrlKey: true, metaKey: true, deltaY: -100 });

    const handler = createChatZoomWheelHandler(onStep);
    handler(altEvent);
    handler(metaEvent);

    expect(altEvent.preventDefault).not.toHaveBeenCalled();
    expect(metaEvent.preventDefault).not.toHaveBeenCalled();
    expect(onStep).not.toHaveBeenCalled();
  });

  it('ignores horizontal-only deltas', () => {
    const onStep = vi.fn();
    const event = makeWheelEvent({ ctrlKey: true, deltaX: 120 });

    createChatZoomWheelHandler(onStep)(event);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(onStep).not.toHaveBeenCalled();
  });

  it('accumulates small trackpad deltas until a notch is reached', () => {
    const onStep = vi.fn();
    const handler = createChatZoomWheelHandler(onStep);

    handler(makeWheelEvent({ ctrlKey: true, deltaY: -40 }));
    expect(onStep).not.toHaveBeenCalled();
    handler(makeWheelEvent({ ctrlKey: true, deltaY: -70 }));
    expect(onStep).toHaveBeenCalledTimes(1);
    expect(onStep).toHaveBeenCalledWith(1);
    // The 10 leftover units are kept for the next step.
    handler(makeWheelEvent({ ctrlKey: true, deltaY: -90 }));
    expect(onStep).toHaveBeenCalledTimes(2);
  });

  it('turns a Chromium trackpad pinch into one step per 10% of scale', () => {
    const onStep = vi.fn();
    const handler = createChatZoomWheelHandler(onStep, false);
    // A 2x pinch: Chromium spreads deltaY = -100*ln(2) over many fractional events.
    const perEvent = (-100 * Math.log(2)) / 20;
    for (let i = 0; i < 20; i += 1) handler(makeWheelEvent({ ctrlKey: true, deltaY: perEvent }));
    expect(onStep).toHaveBeenCalledTimes(7);
    expect(onStep).toHaveBeenNthCalledWith(7, 1);

    onStep.mockClear();
    for (let i = 0; i < 20; i += 1) handler(makeWheelEvent({ ctrlKey: true, deltaY: -perEvent }));
    expect(onStep).toHaveBeenCalledTimes(7);
    expect(onStep).toHaveBeenNthCalledWith(1, -1);
  });

  it('keeps a hi-res wheel at one step per notch while Ctrl is pressed', () => {
    const onStep = vi.fn();
    const handler = createChatZoomWheelHandler(onStep, true);
    for (let i = 0; i < 15; i += 1) handler(makeWheelEvent({ ctrlKey: true, deltaY: 100 / 15 }));
    expect(onStep).toHaveBeenCalledTimes(1);
  });

  it('follows a direction reversal inside one gesture', () => {
    const onStep = vi.fn();
    const handler = createChatZoomWheelHandler(onStep);

    handler(makeWheelEvent({ ctrlKey: true, deltaY: -150 }));
    handler(makeWheelEvent({ ctrlKey: true, deltaY: 100 }));

    expect(onStep).toHaveBeenNthCalledWith(1, 1);
    expect(onStep).toHaveBeenNthCalledWith(2, -1);
  });

  it('drops the accumulated delta when the gesture ends', () => {
    const onStep = vi.fn();
    const handler = createChatZoomWheelHandler(onStep);

    handler(makeWheelEvent({ ctrlKey: true, deltaY: -80 }));
    handler(makeWheelEvent({ deltaY: -80 }));
    handler(makeWheelEvent({ ctrlKey: true, deltaY: -80 }));

    expect(onStep).not.toHaveBeenCalled();
  });

  it('treats line and page delta modes as notches too', () => {
    const onStep = vi.fn();
    const lines = makeWheelEvent({ ctrlKey: true, deltaY: 3, deltaMode: 1 });

    createChatZoomWheelHandler(onStep)(lines);
    expect(onStep).toHaveBeenCalledExactlyOnceWith(-3);

    const pages = makeWheelEvent({ ctrlKey: true, deltaY: -1, deltaMode: 2 });
    createChatZoomWheelHandler(onStep)(pages);
    expect(onStep).toHaveBeenLastCalledWith(Math.trunc(window.innerHeight / 100));
  });
});

describe('createChatZoomKeyHandler', () => {
  it('resets the conversation zoom on Ctrl+0', () => {
    const onReset = vi.fn();
    const event = makeKeyEvent({ code: 'Numpad0' });

    createChatZoomKeyHandler(onReset)(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('ignores unmodified 0 and shortcuts with extra modifiers', () => {
    const onReset = vi.fn();
    const handler = createChatZoomKeyHandler(onReset);
    const plain = makeKeyEvent({ ctrlKey: false });
    const shifted = makeKeyEvent({ shiftKey: true });
    const otherDigit = makeKeyEvent({ code: 'Digit1' });

    handler(plain);
    handler(shifted);
    handler(otherDigit);

    expect(plain.preventDefault).not.toHaveBeenCalled();
    expect(shifted.preventDefault).not.toHaveBeenCalled();
    expect(otherDigit.preventDefault).not.toHaveBeenCalled();
    expect(onReset).not.toHaveBeenCalled();
  });
});

describe('createChatZoomPinchHandlers', () => {
  const pinch = (scale: number) => ({ scale, preventDefault: vi.fn() }) as unknown as Event;

  it('steps once per 5% of cumulative scale', () => {
    const onStep = vi.fn();
    const handlers = createChatZoomPinchHandlers(onStep);

    handlers.start(pinch(1));
    handlers.change(pinch(1.03));
    expect(onStep).not.toHaveBeenCalled();
    handlers.change(pinch(1.06));
    expect(onStep).toHaveBeenCalledWith(1);
    // Relative to the last step, not to the start of the gesture.
    handlers.change(pinch(1.1));
    expect(onStep).toHaveBeenCalledTimes(1);
    handlers.change(pinch(1.12));
    expect(onStep).toHaveBeenCalledTimes(2);
  });

  it('steps out when the pinch closes', () => {
    const onStep = vi.fn();
    const handlers = createChatZoomPinchHandlers(onStep);

    handlers.start(pinch(1));
    handlers.change(pinch(0.9));

    expect(onStep).toHaveBeenCalledWith(-1);
  });

  it('cancels the browser pinch zoom', () => {
    const handlers = createChatZoomPinchHandlers(vi.fn());
    const start = pinch(1);
    const change = pinch(1.2);

    handlers.start(start);
    handlers.change(change);

    expect((start as unknown as { preventDefault: ReturnType<typeof vi.fn> }).preventDefault).toHaveBeenCalledTimes(1);
    expect((change as unknown as { preventDefault: ReturnType<typeof vi.fn> }).preventDefault).toHaveBeenCalledTimes(1);
  });
});

describe('installChatZoomGestures', () => {
  // happy-dom's WheelEvent drops modifier init values, so Ctrl is supplied by hand.
  const ctrlWheel = (deltaY: number) => {
    const event = new WheelEvent('wheel', { deltaY, cancelable: true });
    Object.defineProperty(event, 'ctrlKey', { value: true });
    return event;
  };

  // Real input targets an element, so the capture listener on window runs before anything else.
  const typeOnPage = <T extends Event>(event: T): T => {
    document.body.dispatchEvent(event);
    return event;
  };

  it('claims Ctrl+wheel in the capture phase and leaves plain scrolling alone', () => {
    const uninstall = installChatZoomGestures();
    try {
      typeOnPage(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
      const zoomEvent = typeOnPage(ctrlWheel(-100));
      const scrollEvent = typeOnPage(new WheelEvent('wheel', { deltaY: 100, cancelable: true }));

      expect(zoomEvent.defaultPrevented).toBe(true);
      expect(scrollEvent.defaultPrevented).toBe(false);
      expect(stepChatZoom).toHaveBeenCalledWith(1);
    } finally {
      uninstall();
    }
  });

  it('does not carry a partial notch past a Control release, blur or missed keyup', () => {
    const uninstall = installChatZoomGestures();
    try {
      for (const end of [new KeyboardEvent('keyup', { key: 'Control' }), new Event('blur'), new WheelEvent('wheel', { deltaY: 1 })]) {
        typeOnPage(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
        typeOnPage(ctrlWheel(-80));
        window.dispatchEvent(end);
        typeOnPage(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
        typeOnPage(ctrlWheel(-30));
        typeOnPage(new KeyboardEvent('keyup', { key: 'Control' }));
      }
      expect(stepChatZoom).not.toHaveBeenCalled();
    } finally {
      uninstall();
    }
  });

  it('stops handling gestures once uninstalled', () => {
    installChatZoomGestures()();

    const zoomEvent = typeOnPage(ctrlWheel(-100));

    expect(zoomEvent.defaultPrevented).toBe(false);
    expect(stepChatZoom).not.toHaveBeenCalled();
  });

  it('returns the same uninstaller when installed twice', () => {
    const first = installChatZoomGestures();
    expect(installChatZoomGestures()).toBe(first);
    first();
  });

  it('keeps zoom wheels out of scroll-follow handlers and passes ordinary wheels through', () => {
    const uninstall = installChatZoomGestures();
    const scroller = document.createElement('div');
    const onScrollIntent = vi.fn();
    scroller.addEventListener('wheel', onScrollIntent);
    document.body.appendChild(scroller);
    try {
      const zoomEvent = ctrlWheel(-100);

      scroller.dispatchEvent(zoomEvent);

      // A trackpad pinch or an unfocused chat can deliver Ctrl+wheel without a keydown.
      expect(zoomEvent.defaultPrevented).toBe(false);
      expect(stepChatZoom).toHaveBeenCalledWith(1);
      expect(onScrollIntent).not.toHaveBeenCalled();
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
      expect(onScrollIntent).toHaveBeenCalledTimes(1);
    } finally {
      scroller.remove();
      uninstall();
    }
  });

  it('tells a pinch from Ctrl+wheel by whether Control is actually pressed', () => {
    const uninstall = installChatZoomGestures();
    try {
      typeOnPage(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
      for (let i = 0; i < 4; i += 1) typeOnPage(ctrlWheel(-25.25));
      expect(stepChatZoom).toHaveBeenCalledTimes(1);
      typeOnPage(new KeyboardEvent('keyup', { key: 'Control' }));

      vi.mocked(stepChatZoom).mockClear();
      for (let i = 0; i < 4; i += 1) typeOnPage(ctrlWheel(-25.25));
      expect(vi.mocked(stepChatZoom).mock.calls.reduce((sum, [steps]) => sum + steps, 0)).toBe(10);

      // An unfocused chat sees no key events; a plain notch still takes one step.
      vi.mocked(stepChatZoom).mockClear();
      typeOnPage(ctrlWheel(-100));
      expect(stepChatZoom).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
    }
  });

  it('wires the default handlers to the conversation zoom', () => {
    const uninstall = installChatZoomGestures();
    try {
      typeOnPage(ctrlWheel(100));
      typeOnPage(new KeyboardEvent('keydown', { ctrlKey: true, code: 'Digit0', cancelable: true }));

      expect(stepChatZoom).toHaveBeenCalledWith(-1);
      expect(resetChatZoom).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
    }
  });
});
