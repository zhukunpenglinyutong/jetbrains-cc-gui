import { startTransition } from 'react';
import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import { createStreamingAssistantMessage, THROTTLE_INTERVAL } from '../../useStreamingMessages';
import type { StreamReplay } from './streamReplay';

// Batch the first delta after idle. During a burst wait only for the remaining budget.
// Polling every 16 ms can turn a 33 ms interval into a 48 ms wait.
// setTimeout is used instead of requestAnimationFrame because
// rAF is paint-cycle gated: in a deprioritized JCEF paint state Chromium
// defers rAF callbacks indefinitely, so deltas would pile up unrendered
// until a structural snapshot forces a paint (same root cause the
// updateMessages batching fixed).
// Factory that creates a throttled scheduler bound to a specific timeoutRef +
// lastUpdateRef pair.  patchAssistantForStreaming reads streamingContentRef /
// streamingThinkingRef from the hook closure, so the factory only needs to
// know which ref pair to guard against double-scheduling.
function createStreamingRenderScheduler(
  options: UseWindowCallbacksOptions,
  state: StreamReplay['state'],
  render: (turnId: number, segment: number) => void,
) {
  const { streamingTurnIdRef, isStreamingRef } = options;
  return (
    timeoutRef: React.MutableRefObject<number | null>,
    lastUpdateRef: React.MutableRefObject<number>,
  ) => {
    const scheduleRender = (): void => {
      if (timeoutRef.current != null) return;
      const elapsed = Math.max(0, Date.now() - lastUpdateRef.current);
      const delay = elapsed >= THROTTLE_INTERVAL ? 16 : THROTTLE_INTERVAL - elapsed;
      const turnId = streamingTurnIdRef.current;
      timeoutRef.current = setTimeout(() => {
        timeoutRef.current = null;
        if (!isStreamingRef.current || turnId !== streamingTurnIdRef.current
            || options.replaySnapshotStateRef?.current === 'waiting') return;
        const now = Date.now();
        // Recheck early timers, but let a backwards clock jump reset the baseline.
        if (now >= lastUpdateRef.current && now - lastUpdateRef.current < THROTTLE_INTERVAL) {
          scheduleRender();
          return;
        }
        lastUpdateRef.current = now;
        const segment = state.segmentIndex;
        startTransition(() => render(turnId, segment));
      }, delay) as unknown as number;
    };
    return scheduleRender;
  };
}

function createDeltaHandler(
  options: UseWindowCallbacksOptions,
  buffer: React.MutableRefObject<string>,
  schedule: () => void,
) {
  const { isStreamingRef } = options;
  return (delta: string) => {
    if (window.__sessionTransitioning) return;
    if (!isStreamingRef.current) return;
    window.__lastStreamActivityAt = Date.now();
    buffer.current += delta;
    if (options.replaySnapshotStateRef?.current === 'waiting') return;
    if (window.__pendingUpdateTimer != null || window.__pendingUpdateJson != null) {
      // Let the pending structural snapshot establish the message identity first.
      // The snapshot merge already consumes this buffer, so a second React update
      // here would only race the authoritative structural update.
      window.__streamingDeltaRenderDeferred = true;
      return;
    }
    schedule();
  };
}

export function createStreamRendering(options: UseWindowCallbacksOptions, replay: StreamReplay) {
  const {
    setMessages, streamingContentRef, streamingThinkingRef, isStreamingRef,
    autoExpandedThinkingKeysRef, streamingMessageIndexRef, streamingTurnIdRef,
    clearStreamingBlockResets, lastContentUpdateRef, contentUpdateTimeoutRef,
    lastThinkingUpdateRef, thinkingUpdateTimeoutRef, getOrCreateStreamingAssistantIndex,
    patchAssistantForStreaming,
  } = options;
  const { state, resumeReplay } = replay;

  const resetStreamingRenderTimers = () => {
    if (contentUpdateTimeoutRef.current != null) clearTimeout(contentUpdateTimeoutRef.current);
    if (thinkingUpdateTimeoutRef.current != null) clearTimeout(thinkingUpdateTimeoutRef.current);
    contentUpdateTimeoutRef.current = null;
    thinkingUpdateTimeoutRef.current = null;
    lastContentUpdateRef.current = 0;
    lastThinkingUpdateRef.current = 0;
  };

  const resetAssistantSegment = () => {
    resetStreamingRenderTimers();
    window.__streamingDeltaRenderDeferred = false;
    streamingContentRef.current = '';
    streamingThinkingRef.current = '';
    clearStreamingBlockResets?.();
    streamingMessageIndexRef.current = -1;
    autoExpandedThinkingKeysRef.current.clear();
  };

  const render = (turnId: number, segment: number) => {
    setMessages((prev) => {
      // Compaction already flushed these deltas, even if React replays this transition later.
      if (segment !== state.segmentIndex) return prev;
      const replayState = options.replaySnapshotStateRef?.current;
      if (!isStreamingRef.current || turnId !== streamingTurnIdRef.current || replayState === 'waiting') return prev;
      const newMessages = [...prev];
      let idx: number;
      if (replayState === 'timedOut') {
        // The visible transcript may still end in a previous turn.
        idx = findStreamingAssistantIndex(newMessages);
        if (newMessages[idx]?.__turnId !== turnId) {
          idx = newMessages.length;
          streamingMessageIndexRef.current = idx;
          newMessages.push({ ...createStreamingAssistantMessage(), __turnId: turnId });
        }
      } else {
        idx = getOrCreateStreamingAssistantIndex(newMessages);
      }
      if (idx >= 0 && newMessages[idx]?.type === 'assistant') {
        // A deferred snapshot can arrive after onStreamStart.
        if (state.replay && state.replay.prefixLength === undefined) resumeReplay(newMessages[idx], turnId);
        newMessages[idx] = patchAssistantForStreaming({
          ...newMessages[idx],
          __turnId: turnId,
          isStreaming: true,
        });
      }
      return newMessages;
    });
  };

  const scheduler = createStreamingRenderScheduler(options, state, render);
  const scheduleContentRender = scheduler(contentUpdateTimeoutRef, lastContentUpdateRef);
  const scheduleThinkingRender = scheduler(thinkingUpdateTimeoutRef, lastThinkingUpdateRef);

  const flushDeferredStreamingRenders = () => {
    if (!window.__streamingDeltaRenderDeferred || !isStreamingRef.current) return;
    window.__streamingDeltaRenderDeferred = false;
    scheduleContentRender();
    scheduleThinkingRender();
  };

  return {
    resetStreamingRenderTimers,
    resetAssistantSegment,
    scheduleContentRender,
    flushDeferredStreamingRenders,
    onContentDelta: createDeltaHandler(options, streamingContentRef, scheduleContentRender),
    onThinkingDelta: createDeltaHandler(options, streamingThinkingRef, scheduleThinkingRender),
  };
}

export type StreamRendering = ReturnType<typeof createStreamRendering>;
