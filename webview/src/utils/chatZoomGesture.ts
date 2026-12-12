import { resetChatZoom, stepChatZoom } from './chatZoomPreference';

// Ctrl+wheel and trackpad pinch zoom the conversation area only. Chromium's default
// action for both is whole-page zoom, which rescales the input box and every other
// control along with the messages, so the gesture is intercepted here instead.
//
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
  onStep: (direction: 1 | -1) => void = stepChatZoom,
  isControlPressed: () => boolean = () => true,
) {
  let accumulatedDelta = 0;

  return (event: WheelEvent): void => {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.deltaY === 0) {
      accumulatedDelta = 0;
      return;
    }
    // Cancel Chromium's whole-page zoom; the gesture belongs to the conversation area.
    event.preventDefault();
    event.stopPropagation();

    const delta = wheelDelta(event);
    // shortcut: a hi-res wheel over an unfocused chat (no Control key event) also takes the
    // pinch rate; refine if reports of too-fast zoom come in.
    const pinch = !isControlPressed() && event.deltaMode === 0 && !Number.isInteger(event.deltaY);
    const threshold = pinch ? PINCH_WHEEL_STEP : WHEEL_STEP_THRESHOLD;
    // Reversing direction must answer at once, so leftover credit from the old direction is dropped.
    if (accumulatedDelta !== 0 && Math.sign(delta) !== Math.sign(accumulatedDelta)) {
      accumulatedDelta = 0;
    }
    accumulatedDelta += delta;
    const steps = Math.trunc(accumulatedDelta / threshold);
    if (steps === 0) return;
    accumulatedDelta -= steps * threshold;

    // Scroll up = zoom in, scroll down = zoom out (same as IDE editors).
    const direction = steps < 0 ? 1 : -1;
    for (let notch = 0; notch < Math.abs(steps); notch += 1) {
      onStep(direction);
    }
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

export function isChatZoomActive(): boolean {
  return installed !== null;
}

export function installChatZoomGestures(target: Window = window): () => void {
  if (installed) return installed;
  // A pinch carries ctrlKey without any Control key event. The chat can get wheels while unfocused,
  // so the handler also requires the fractional deltas pinches produce.
  let controlPressed = false;
  const syncControl = (event: KeyboardEvent) => {
    controlPressed = event.ctrlKey || (event.type === 'keydown' && event.key === 'Control');
  };
  const releaseControl = () => { controlPressed = false; };
  const onWheel = createChatZoomWheelHandler(stepChatZoom, () => controlPressed);
  const onKeydown = createChatZoomKeyHandler();
  const pinch = createChatZoomPinchHandlers();

  // Capture phase: the gesture is claimed before any scroll container or React handler.
  target.addEventListener('keydown', syncControl, { capture: true });
  target.addEventListener('keyup', syncControl, { capture: true });
  target.addEventListener('blur', releaseControl);
  target.addEventListener('wheel', onWheel, { passive: false, capture: true });
  target.addEventListener('keydown', onKeydown, { capture: true });
  target.addEventListener('gesturestart', pinch.start, { passive: false, capture: true });
  target.addEventListener('gesturechange', pinch.change, { passive: false, capture: true });

  const uninstall = () => {
    target.removeEventListener('keydown', syncControl, true);
    target.removeEventListener('keyup', syncControl, true);
    target.removeEventListener('blur', releaseControl);
    target.removeEventListener('wheel', onWheel, true);
    target.removeEventListener('keydown', onKeydown, true);
    target.removeEventListener('gesturestart', pinch.start, true);
    target.removeEventListener('gesturechange', pinch.change, true);
    installed = null;
  };
  installed = uninstall;
  return uninstall;
}
