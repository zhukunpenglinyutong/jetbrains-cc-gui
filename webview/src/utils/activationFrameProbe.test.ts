import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVATION_FRAME_CONFIRM_MS,
  ACTIVATION_FRAME_PROBE_MS,
  createActivationFrameProbe,
  type ActivationFrameProbeDeps,
} from './activationFrameProbe';

describe('createActivationFrameProbe', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createHarness(initialRafAt = 90_000) {
    let lastRafAt = initialRafAt;
    let visibility = 'visible';
    const pendingFrames = new Map<number, () => void>();
    let nextFrameId = 1;
    const sent: string[] = [];
    const deps: ActivationFrameProbeDeps = {
      getLastRafAt: () => lastRafAt,
      getVisibility: () => visibility,
      hasFocus: () => true,
      requestFrame: (callback) => {
        const id = nextFrameId++;
        pendingFrames.set(id, callback);
        return id;
      },
      cancelFrame: (id) => {
        pendingFrames.delete(id);
      },
      sendMessage: (payload) => sent.push(payload),
    };
    const trigger = createActivationFrameProbe(deps);
    return {
      trigger,
      sent,
      setRafAt: (value: number) => {
        lastRafAt = value;
      },
      setVisibility: (value: string) => {
        visibility = value;
      },
      flushFrame: () => {
        const callbacks = [...pendingFrames.values()];
        pendingFrames.clear();
        callbacks.forEach((callback) => callback());
      },
      pendingFrames,
    };
  }

  it('reports a visible page that produced no animation frame after activation', () => {
    const harness = createHarness();
    harness.trigger();
    vi.advanceTimersByTime(ACTIVATION_FRAME_PROBE_MS);
    vi.advanceTimersByTime(ACTIVATION_FRAME_CONFIRM_MS);
    expect(harness.sent).toHaveLength(1);
    expect(JSON.parse(harness.sent[0])).toEqual({
      rafAgeMs: 11_700,
      visibility: 'visible',
      focus: true,
    });
  });

  it('stays silent while the render loop advances requested frames', () => {
    const harness = createHarness();
    harness.trigger();
    vi.advanceTimersByTime(500);
    harness.setRafAt(100_500);
    vi.advanceTimersByTime(ACTIVATION_FRAME_PROBE_MS + ACTIVATION_FRAME_CONFIRM_MS);
    expect(harness.sent).toHaveLength(0);
  });

  it('accepts a probe frame when the main thread is busy but the compositor is healthy', () => {
    const harness = createHarness();
    harness.trigger();
    vi.advanceTimersByTime(ACTIVATION_FRAME_PROBE_MS);
    expect(harness.pendingFrames.size).toBe(1);
    harness.flushFrame();
    vi.advanceTimersByTime(ACTIVATION_FRAME_CONFIRM_MS);
    expect(harness.sent).toHaveLength(0);
  });

  it('ignores hidden pages and activations cancelled by a newer one', () => {
    const hidden = createHarness();
    hidden.setVisibility('hidden');
    hidden.trigger();
    vi.advanceTimersByTime(ACTIVATION_FRAME_PROBE_MS + ACTIVATION_FRAME_CONFIRM_MS);
    expect(hidden.sent).toHaveLength(0);

    const retriggered = createHarness();
    retriggered.trigger();
    vi.advanceTimersByTime(ACTIVATION_FRAME_PROBE_MS);
    retriggered.setRafAt(105_000);
    retriggered.trigger();
    retriggered.setRafAt(106_000);
    vi.advanceTimersByTime(ACTIVATION_FRAME_PROBE_MS);
    retriggered.setRafAt(107_000);
    vi.advanceTimersByTime(ACTIVATION_FRAME_CONFIRM_MS);
    expect(retriggered.sent).toHaveLength(0);
  });

  it('does not report when the tab is hidden while the probe is pending', () => {
    const harness = createHarness();
    harness.trigger();
    vi.advanceTimersByTime(ACTIVATION_FRAME_PROBE_MS);
    harness.setVisibility('hidden');
    vi.advanceTimersByTime(ACTIVATION_FRAME_CONFIRM_MS);
    expect(harness.sent).toHaveLength(0);
    expect(harness.pendingFrames.size).toBe(0);
  });
});
