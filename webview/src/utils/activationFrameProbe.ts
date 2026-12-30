/**
 * Detects a frozen windowed JCEF surface shortly after a tab becomes active (or after a
 * recovery reload finishes).
 *
 * The page JS thread keeps running even when the native child window stopped producing
 * frames, so timers still fire while requestAnimationFrame is suspended. Two checks keep
 * healthy-but-busy pages from being reported:
 *   1. wait for the activation grace period and require that the continuous rAF loop has
 *      not ticked since activation;
 *   2. queue one probe rAF on the same (responsive) main thread and only report the stall
 *      when that frame also never arrives.
 */

export const ACTIVATION_FRAME_PROBE_MS = 1200;
export const ACTIVATION_FRAME_CONFIRM_MS = 500;

export interface ActivationFrameProbeDeps {
  getLastRafAt(): number;
  getVisibility(): string;
  hasFocus(): boolean;
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
  sendMessage(payload: string): void;
}

/**
 * Returns a trigger that arms one probe. Re-triggering replaces the pending probe, so
 * rapid tab activations and repaint retries only evaluate the latest activation.
 */
export function createActivationFrameProbe(deps: ActivationFrameProbeDeps): () => void {
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let frameId: number | null = null;

  const clearPending = () => {
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
    if (frameId !== null) {
      deps.cancelFrame(frameId);
      frameId = null;
    }
  };

  return () => {
    clearPending();
    if (deps.getVisibility() !== 'visible') {
      return;
    }
    const rafAtActivation = deps.getLastRafAt();

    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (deps.getVisibility() !== 'visible' || deps.getLastRafAt() !== rafAtActivation) {
        return;
      }
      let frameSeen = false;
      frameId = deps.requestFrame(() => {
        frameSeen = true;
        frameId = null;
      });
      confirmTimer = setTimeout(() => {
        confirmTimer = null;
        if (frameId !== null) {
          deps.cancelFrame(frameId);
          frameId = null;
        }
        if (frameSeen || deps.getLastRafAt() !== rafAtActivation || deps.getVisibility() !== 'visible') {
          return;
        }
        deps.sendMessage(JSON.stringify({
          rafAgeMs: Math.max(0, Date.now() - deps.getLastRafAt()),
          visibility: deps.getVisibility(),
          focus: deps.hasFocus(),
        }));
      }, ACTIVATION_FRAME_CONFIRM_MS);
    }, ACTIVATION_FRAME_PROBE_MS);
  };
}
