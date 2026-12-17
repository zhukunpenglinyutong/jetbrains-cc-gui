import { resetChatZoom, stepChatZoom } from './chatZoomPreference';

// One mouse-wheel notch reports ~100 delta; trackpad and hi-res wheel deltas accumulate to a notch.
const WHEEL_STEP_THRESHOLD = 100;
// Chromium sends a trackpad pinch as Ctrl+wheel (Ctrl not pressed) with deltaY = -100*ln(scale),
// so a 2x pinch sums to only ~69. Pinches step once per 10% of scale instead.
const PINCH_WHEEL_STEP = 100 * Math.log(1.1);
// macOS reports pinch as a multiplicative scale; step once per 5% of change.
const PINCH_STEP_RATIO = 1.05;

/** WebKit-style pinch events, as forwarded by Chromium on macOS. */
interface PinchGestureEvent extends UIEvent {
  scale: number;
}

function wheelDelta(event: WheelEvent): number {
  if (event.deltaMode === 1) return event.deltaY * WHEEL_STEP_THRESHOLD; // lines
  if (event.deltaMode === 2) return event.deltaY * window.innerHeight; // pages
  return event.deltaY;
}

export function createChatZoomWheelHandler(
  onStep: (steps: number) => void = stepChatZoom,
  controlPressed = true,
) {
  let accumulatedDelta = 0;
  let previousThreshold = 0;

  return (event: WheelEvent): void => {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.deltaY === 0) {
      accumulatedDelta = 0;
      return;
    }
    // Without a physical Control key this is a passive listener. The page guard
    // handles native pinch zoom. Neither path should pause chat scroll-follow.
    if (controlPressed && event.cancelable) event.preventDefault();
    event.stopPropagation();

    const delta = wheelDelta(event);
    const pinch = !controlPressed && event.deltaMode === 0 && !Number.isInteger(event.deltaY);
    const threshold = pinch ? PINCH_WHEEL_STEP : WHEEL_STEP_THRESHOLD;
    // Never carry a partial wheel notch into a pinch or a direction reversal.
    if (threshold !== previousThreshold || Math.sign(delta) !== Math.sign(accumulatedDelta)) {
      accumulatedDelta = 0;
    }
    previousThreshold = threshold;
    accumulatedDelta += delta;
    const steps = Math.trunc(accumulatedDelta / threshold);
    if (steps === 0) return;
    accumulatedDelta -= steps * threshold;

    // Apply coalesced notches with one layout change and one preference write.
    onStep(-steps);
  };
}

/** Ctrl+0 mirrors the browser's "reset zoom" shortcut for the conversation area. */
export function createChatZoomKeyHandler(onReset: () => void = resetChatZoom) {
  return (event: KeyboardEvent): void => {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.code !== 'Digit0' && event.code !== 'Numpad0') return;
    event.preventDefault();
    onReset();
  };
}

export function createChatZoomPinchHandlers(onStep: (direction: 1 | -1) => void = stepChatZoom) {
  let anchorScale = 1;

  return {
    start: (event: Event): void => {
      // Cancelling gesturestart opts the page out of the browser's own pinch zoom.
      event.preventDefault();
      anchorScale = (event as PinchGestureEvent).scale || 1;
    },
    change: (event: Event): void => {
      event.preventDefault();
      const scale = (event as PinchGestureEvent).scale;
      if (!scale) return;
      if (scale >= anchorScale * PINCH_STEP_RATIO) {
        onStep(1);
        anchorScale = scale;
      } else if (scale <= anchorScale / PINCH_STEP_RATIO) {
        onStep(-1);
        anchorScale = scale;
      }
    },
  };
}

let installed: (() => void) | null = null;
let lastImplicitZoom = -Infinity;

export function isChatZoomActive(): boolean {
  return installed !== null;
}

// A native page zoom can arrive via DPR change just after its passive wheel.
export function shouldReplayPageZoom(): boolean {
  return isChatZoomActive() && performance.now() - lastImplicitZoom > 250;
}

export function installChatZoomGestures(target: Window = window): () => void {
  if (installed) return installed;
  // Chromium must wait for any non-passive wheel listener, even if it returns
  // immediately. Only opt into that cost while Control is physically held.
  let controlPressed = false;
  const implicitZoom = (steps: number) => {
    lastImplicitZoom = performance.now();
    stepChatZoom(steps);
  };
  let handleWheel = createChatZoomWheelHandler(implicitZoom, false);
  const onWheel = (event: WheelEvent) => {
    if (controlPressed && !event.ctrlKey) setControl(false); // Missed keyup in the IDE.
    handleWheel(event);
  };
  const setControl = (pressed: boolean) => {
    if (pressed === controlPressed) return;
    controlPressed = pressed;
    handleWheel = pressed ? createChatZoomWheelHandler() : createChatZoomWheelHandler(implicitZoom, false);
    target.removeEventListener('wheel', onWheel, true);
    target.addEventListener('wheel', onWheel, { passive: !pressed, capture: true });
  };
  const syncControl = (event: KeyboardEvent) => {
    setControl(event.ctrlKey || (event.type === 'keydown' && event.key === 'Control'));
  };
  const releaseControl = () => setControl(false);
  const onKeydown = createChatZoomKeyHandler();
  const pinch = createChatZoomPinchHandlers();

  // Capture phase: the gesture is claimed before any scroll container or React handler.
  target.addEventListener('keydown', syncControl, { capture: true });
  target.addEventListener('keyup', syncControl, { capture: true });
  target.addEventListener('blur', releaseControl);
  target.document.addEventListener('visibilitychange', releaseControl);
  target.addEventListener('wheel', onWheel, { passive: true, capture: true });
  target.addEventListener('keydown', onKeydown, { capture: true });
  target.addEventListener('gesturestart', pinch.start, { passive: false, capture: true });
  target.addEventListener('gesturechange', pinch.change, { passive: false, capture: true });

  const uninstall = () => {
    target.removeEventListener('keydown', syncControl, true);
    target.removeEventListener('keyup', syncControl, true);
    target.removeEventListener('blur', releaseControl);
    target.document.removeEventListener('visibilitychange', releaseControl);
    target.removeEventListener('wheel', onWheel, true);
    target.removeEventListener('keydown', onKeydown, true);
    target.removeEventListener('gesturestart', pinch.start, true);
    target.removeEventListener('gesturechange', pinch.change, true);
    lastImplicitZoom = -Infinity;
    installed = null;
  };
  installed = uninstall;
  return uninstall;
}
