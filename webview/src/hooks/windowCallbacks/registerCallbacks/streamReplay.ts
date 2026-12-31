import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage } from '../../../types';

/**
 * Allow a temporary assistant row if the full replay snapshot is delayed.
 * The first full snapshot still establishes the transcript and replaces that row.
 */
const REPLAY_SNAPSHOT_PENDING_TIMEOUT_MS = 5_000;

interface StreamState {
  activeStreamId?: string;
  segmentIndex: number;
  activeReplaySequence: number | null;
  // A final snapshot and its end callback share a sequence. Only sequences
  // known to precede this turn (or already closed) are safe to reject.
  closedThroughSequence: number;
  replay?: { turnId: number; prefixLength?: number };
}

// New hosts identify the exact point where suffix deltas begin. Older hosts
// can replay the entire answer, so keep overlapping prefixes only once.
export const withReplayPrefix = (prefix: string, delta: string, length?: number): string => {
  if (length !== undefined) return prefix.slice(0, length) + delta;
  if (!delta) return prefix;
  return delta.startsWith(prefix) || prefix.startsWith(delta) ? delta : prefix + delta;
};

// Steers share the turn's assistant row and delta buffers across replay.
// Sequence barriers, prefix ownership and the fallback timer belong to one
// registration. A stale disposer can only release its own replay timeout.
export function createStreamReplay(options: UseWindowCallbacksOptions) {
  const { streamingContentRef, streamingThinkingRef, isStreamingRef } = options;
  const state: StreamState = {
    segmentIndex: 0,
    activeReplaySequence: null,
    closedThroughSequence: 0,
  };
  let replaySnapshotTimeout: ReturnType<typeof setTimeout> | null = null;

  const clearReplaySnapshotTimeout = (): void => {
    if (replaySnapshotTimeout != null) {
      clearTimeout(replaySnapshotTimeout);
      replaySnapshotTimeout = null;
    }
  };

  const armReplaySnapshotTimeout = (scheduleContentRender: () => void): void => {
    clearReplaySnapshotTimeout();
    replaySnapshotTimeout = setTimeout(() => {
      replaySnapshotTimeout = null;
      if (options.replaySnapshotStateRef?.current !== 'waiting' || !isStreamingRef.current) return;
      options.replaySnapshotStateRef.current = 'timedOut';
      if (streamingContentRef.current || streamingThinkingRef.current) scheduleContentRender();
    }, REPLAY_SNAPSHOT_PENDING_TIMEOUT_MS);
  };

  const prepareReplaySnapshot = (
    firstReplaySequence: number | null,
    replayBaseline: string | number | undefined,
    scheduleContentRender: () => void,
  ) => {
    const replaySnapshotPending = firstReplaySequence != null;
    state.activeReplaySequence = firstReplaySequence;
    clearReplaySnapshotTimeout();
    if (options.replaySnapshotStateRef) {
      options.replaySnapshotStateRef.current = replaySnapshotPending ? 'waiting' : null;
    }
    if (replaySnapshotPending) armReplaySnapshotTimeout(scheduleContentRender);
    if (firstReplaySequence != null) {
      if (typeof replayBaseline === 'string' && replayBaseline) {
        options.seedReplayStreamingBaseline?.(replayBaseline);
      }
      window.__minAcceptedUpdateSequence = Math.max(window.__minAcceptedUpdateSequence ?? 0, firstReplaySequence);
    }
    return replaySnapshotPending;
  };

  const readReplayPrefix = (row: ClaudeMessage) => {
    const blocks = options.extractRawBlocks?.(row.raw) ?? [];
    const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join('');
    const thinking = blocks.filter(block => block?.type === 'thinking').map(block => block.thinking ?? block.text).join('');
    return { content: text || row.content || '', thinking };
  };

  const resumeReplay = (row: ClaudeMessage, turnId: number) => {
    if (state.replay?.turnId !== turnId) return;
    const { content: prefix, thinking } = readReplayPrefix(row);
    if (prefix.length < (state.replay.prefixLength ?? 0) || (!prefix && !thinking)) return;
    streamingContentRef.current = withReplayPrefix(prefix, streamingContentRef.current, state.replay.prefixLength);
    streamingThinkingRef.current = withReplayPrefix(thinking, streamingThinkingRef.current);
    state.replay = undefined;
    window.__seedStreamingReplay = undefined;
  };

  return { state, clearReplaySnapshotTimeout, prepareReplaySnapshot, readReplayPrefix, resumeReplay };
}

export type StreamReplay = ReturnType<typeof createStreamReplay>;
