import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage } from '../../../types';
import { assistantRaw } from '../../../utils/rawMessage';
import { clearPendingStreamStart, pendingSendPreflightId } from '../../../utils/streamLifecycle';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import { ensureStreamingAssistantInList, stripDuplicateTrailingToolMessages } from '../messageSync';

/** Each registration owns its settled native prefixes and the refs used to reconcile updates. */
export function createSnapshotContext(
  options: UseWindowCallbacksOptions,
  refreshRestoredHistoryIfPending: (messageCount: number) => void,
) {
  // A native turn can include commentary followed by an answer. Keep the
  // first matching index selected by finalizeMessageList, not the last item.
  // Only arrays produced by a same-item replacement have a settled prefix.
  const nativeStreamingIndexes = new WeakMap<ClaudeMessage[], number>();
  return {
    options,
    refreshRestoredHistoryIfPending,
    nativeStreamingIndexes,
    fullSnapshotVersion: 0,
    pendingReplayTranscript: null as string | null,
    /**
     * Backend index range [start, end) the page currently reflects, tracked
     * separately from the displayed rows: Codex drops duplicate tool-only rows
     * and optimistic sends append rows Java has not counted yet.
     */
    appliedBaseline: null as { start: number; end: number } | null,
    setMessages: options.setMessages,
    isStreamingRef: options.isStreamingRef,
    streamingTurnIdRef: options.streamingTurnIdRef,
    streamingMessageIndexRef: options.streamingMessageIndexRef,
    streamingContentRef: options.streamingContentRef,
    patchAssistantForStreaming: options.patchAssistantForStreaming,
    findLastAssistantIndex: options.findLastAssistantIndex,
    extractRawBlocks: options.extractRawBlocks,
  };
}

export type SnapshotContext = ReturnType<typeof createSnapshotContext>;

export function parseMessageSnapshot(json: string): ClaudeMessage[] | null {
  const rows = JSON.parse(json) as ClaudeMessage[];
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (row?.type === 'assistant' && typeof row.raw === 'string' && row.raw !== row.content) {
      row.raw = assistantRaw(row.raw);
    }
  }
  return rows;
}

export const getPrependedHistoryMessageCount = (messageCount: number): number => {
  const count = window.__prependedHistoryMessageCount;
  return typeof count === 'number'
    && Number.isSafeInteger(count)
    && count >= 0
    && count <= messageCount
    ? count
    : 0;
};

const releaseFailedStreamStart = (backendMessages: ClaudeMessage[]) => {
  const lastMessage = backendMessages.at(-1);
  if (window.__pendingStreamStartAt == null
      || (lastMessage?.type !== 'ERROR' && lastMessage?.type !== 'error')) return;
  const pendingId = pendingSendPreflightId() ?? window.__pendingStreamClientMessageId;
  const errorId = lastMessage.clientMessageId
    ?? (typeof lastMessage.raw === 'object' ? lastMessage.raw?.clientMessageId : undefined);
  // The producer tags terminal errors, so tails do not need a copied user prefix.
  // Legacy snapshots still correlate through their user; a tagged older error never does.
  const ownsSubmission = !pendingId || (errorId
    ? errorId === pendingId
    : backendMessages.some(message => message?.clientMessageId === pendingId
      || typeof message?.raw === 'object' && message.raw?.clientMessageId === pendingId));
  if (!ownsSubmission) return;
  clearPendingStreamStart();
  // The only loading reset may have arrived before this delayed error snapshot.
  window.showLoading?.('false');
};

// A structural update can replace the replayed row in the same React batch
// as stream end. The finalizer needs the dispatching turn after refs clear.
export const stampPendingAssistant = (messages: ClaudeMessage[], turnId: number) => {
  if (turnId <= 0) return messages;
  const index = findStreamingAssistantIndex(messages);
  if (index < 0 || messages[index].__turnId != null) return messages;
  const stamped = [...messages];
  stamped[index] = { ...messages[index], __turnId: turnId };
  return stamped;
};

/** Capture the dispatch turn after replay seeding and before React queues the updater. */
export function captureSnapshotDispatch(ctx: SnapshotContext, messages: ClaudeMessage[]) {
  const { isStreamingRef, streamingTurnIdRef, streamingContentRef, patchAssistantForStreaming, options } = ctx;
  releaseFailedStreamStart(messages);
  window.__seedStreamingReplay?.(messages);

  const streamingAtDispatch = isStreamingRef.current;
  const turnAtDispatch = streamingTurnIdRef.current;
  // React can batch a snapshot, compaction and the next delta. Both the
  // prefix check and raw block patch must use the snapshot's own segment.
  const patch = isStreamingRef.current && options.currentProviderRef.current === 'claude'
    ? options.captureStreamingAssistantPatch?.() : undefined;
  const segment = {
    content: patch ? { current: streamingContentRef.current } : streamingContentRef,
    patch: patch ?? patchAssistantForStreaming,
  };
  return { streamingAtDispatch, turnAtDispatch, segment };
}

export type SnapshotDispatch = ReturnType<typeof captureSnapshotDispatch>;

// React can batch the final snapshot, stream end and the next start.
export function isActiveDispatch(ctx: SnapshotContext, dispatch: SnapshotDispatch) {
  return dispatch.streamingAtDispatch && ctx.isStreamingRef.current
    && dispatch.turnAtDispatch === ctx.streamingTurnIdRef.current;
}

export function finalizeMessageList(ctx: SnapshotContext, prevList: ClaudeMessage[], resultList: ClaudeMessage[]) {
  const { options, isStreamingRef, streamingTurnIdRef, streamingMessageIndexRef } = ctx;
  const withoutDuplicateToolTail = stripDuplicateTrailingToolMessages(
    resultList,
    options.currentProviderRef.current,
  );
  const { list, streamingIndex } = ensureStreamingAssistantInList(
    prevList,
    withoutDuplicateToolTail,
    isStreamingRef.current,
    streamingTurnIdRef.current,
  );
  if (streamingIndex >= 0) {
    streamingMessageIndexRef.current = streamingIndex;
  }
  return list;
}
