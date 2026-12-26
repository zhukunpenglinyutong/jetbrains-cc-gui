/**
 * messageCallbacks.ts
 *
 * Registers window bridge callbacks for message management:
 * updateMessages, updateStatus, showLoading, showThinkingStatus,
 * setHistoryData, clearMessages, addErrorMessage,
 * historyLoadComplete, addUserMessage.
 */

import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage } from '../../../types';
import { registerHistoryPageCallbacks } from './historyPageCallbacks';
import type { ContextUsageData } from '../../../components/ContextUsageDialog';
import { isStartupHistoryLoadState } from '../../../types/startupHistory';
import { sendBridgeEvent } from '../../../utils/bridge';
import { historyForProvider } from '../../../utils/historyProvider';
import { debugError } from '../../../utils/debug';
import { deepEqual } from '../../../utils/deepEqual';
import { assistantRaw } from '../../../utils/rawMessage';
import { advanceTranscriptIdentity, commitPendingSessionTransition, deferSessionTransitionCompletion, flushSessionTransitionCompletion,
  getSessionTransitionPending, isCurrentSessionTransitionCallback, isSessionTransitionPreparing } from '../../../utils/sessionTransitionState';
import {
  clearPendingStreamStart,
  isPendingStreamStartActive,
  scheduleLoadingResyncAfterImmunity,
} from '../../../utils/streamLifecycle';
import {
  appendOptimisticMessageIfMissing,
  hasCompactionInTurn,
  ensureStreamingAssistantInList,
  getRawUuid,
  getSteerIdOfMessage,
  isCodexMessageSnapshot,
  reconcileCompactionRows,
  preserveLastAssistantIdentity,
  preserveLatestMessagesOnShrink,
  preserveStreamingAssistantContent,
  sliceBackendPrefix,
  sliceBackendWindow,
  stripDuplicateTrailingToolMessages,
} from '../messageSync';
import { clearDeferredTransitionUpdateMessages, releaseSessionTransition } from '../sessionTransition';
import { alignSteerRows } from '../steerHistory';
import { isOlderSequence, parseSequence } from '../parseSequence';
import { reconstructTurnMetadata } from '../../../utils/turnMetadataReconstruction';
import { hasStreamingStructureChanged } from '../streamingStructure';
import { findUnresolvedToolUseIds } from '../unresolvedToolUses';
import { registerClaudeFollowUpCallbacks } from './claudeFollowUpCallbacks';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import { createStreamingAssistantMessage } from '../../useStreamingMessages';
import { handleSideQuestionResult } from '../../../utils/sideQuestion';
import { closeSideQuestion } from '../../../utils/sideQuestionStore';

const isTruthy = (v: unknown) => v === true || v === 'true';

function parseMessageSnapshot(json: string): ClaudeMessage[] | null {
  const rows = JSON.parse(json) as ClaudeMessage[];
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (row?.type === 'assistant' && typeof row.raw === 'string' && row.raw !== row.content) {
      row.raw = assistantRaw(row.raw);
    }
  }
  return rows;
}

export function registerMessageCallbacks(
  options: UseWindowCallbacksOptions,
  resetTransientUiState: () => void,
  requestHistoryRenderCommit: (refreshEpoch: number) => void,
): () => void {
  const {
    addToast,
    setMessages,
    setStatus,
    setLoading,
    setLoadingStartTime,
    setIsThinking,
    setHistoryData,
    userPausedRef,
    isUserAtBottomRef,
    messagesContainerRef,
    suppressNextStatusToastRef,
    streamingContentRef,
    isStreamingRef,
    streamingMessageIndexRef,
    streamingTurnIdRef,
    findLastAssistantIndex,
    extractRawBlocks,
    patchAssistantForStreaming,
    updateContextUsageData,
    closeContextUsageDialog,
    currentSessionIdRef,
    setStartupHistoryLoadState,
  } = options;

  window.updateStartupHistoryLoadState = (json: string) => {
    try {
      const next = JSON.parse(json) as unknown;
      if (!isStartupHistoryLoadState(next)) return;
      if (currentSessionIdRef.current && next.sessionId !== currentSessionIdRef.current) return;
      setStartupHistoryLoadState((previous) => {
        if (previous?.sessionId === next.sessionId && previous.generation > next.generation) {
          return previous;
        }
        if (previous?.sessionId === next.sessionId && previous.generation === next.generation
          && (previous.status === 'loaded' || previous.status === 'missing'
            || (previous.status === 'loading' && next.status === 'unloaded'))) {
          return previous;
        }
        return next;
      });
    } catch {
      // Ignore malformed native state; a later refresh or retry will replace it.
    }
  };

  if (window.__pendingStartupHistoryLoadState) {
    const pending = window.__pendingStartupHistoryLoadState;
    window.__pendingStartupHistoryLoadState = undefined;
    window.updateStartupHistoryLoadState(pending);
  }

  const ensureStreamingAssistantPreserved = (prevList: ClaudeMessage[], resultList: ClaudeMessage[]): ClaudeMessage[] => {
    const { list, streamingIndex } = ensureStreamingAssistantInList(
      prevList,
      resultList,
      isStreamingRef.current,
      streamingTurnIdRef.current,
    );
    if (streamingIndex >= 0) {
      streamingMessageIndexRef.current = streamingIndex;
    }
    return list;
  };

  const finalizeMessageList = (prevList: ClaudeMessage[], resultList: ClaudeMessage[]): ClaudeMessage[] => {
    const withoutDuplicateToolTail = stripDuplicateTrailingToolMessages(
      resultList,
      options.currentProviderRef.current,
    );
    return ensureStreamingAssistantPreserved(prevList, withoutDuplicateToolTail);
  };

  const acceptNativeSnapshots = (
    prev: ClaudeMessage[], parsed: ClaudeMessage[], streaming: boolean, turnId: number,
  ): ClaudeMessage[] => {
    const lastAssistant = findStreamingAssistantIndex(parsed);
    // Only durations survive a native replacement. The last row for a UUID
    // wins, even when it has no duration and shadows an earlier timed row.
    const timedById = new Map<string, ClaudeMessage>();
    for (const message of prev) {
      if (message.durationMs == null && timedById.size === 0) continue;
      const id = getRawUuid(message);
      if (!id) continue;
      if (message.durationMs != null) timedById.set(id, message);
      else timedById.delete(id);
    }
    const next = parsed.map((message, index) => {
      if (message.type !== 'assistant') return message;
      const id = timedById.size ? getRawUuid(message) : undefined;
      const duration = id ? timedById.get(id)?.durationMs : undefined;
      const active = streaming && index === lastAssistant;
      // A tail shares the settled prefix with prev. Retain its object
      // identities so downstream caches survive each revision of the last item.
      if (message === prev[index] && message.isStreaming === active
          && (!active || message.__turnId === turnId)
          && (duration == null || message.durationMs === duration)) return message;
      return {
        ...message,
        ...(duration != null ? { durationMs: duration } : {}),
        ...(active ? { __turnId: turnId } : {}),
        isStreaming: active,
      };
    });
    // These refs describe this item only; commentary and final items can share a turn.
    if (streaming && isStreamingRef.current && lastAssistant >= 0) {
      streamingMessageIndexRef.current = lastAssistant;
      streamingContentRef.current = next[lastAssistant].content ?? '';
    }
    return finalizeMessageList(prev, appendOptimisticMessageIfMissing(prev, next));
  };

  // A native turn can include commentary followed by an answer. Keep the
  // first matching index selected by finalizeMessageList, not the last item.
  // Only arrays produced by a same-item replacement have a settled prefix.
  const nativeStreamingIndexes = new WeakMap<ClaudeMessage[], number>();

  const reviseNativeItem = (prev: ClaudeMessage[], item: ClaudeMessage, turnId: number): ClaudeMessage[] => {
    const last = prev.length - 1;
    const previous = prev[last];
    let next = prev.slice();
    const index = nativeStreamingIndexes.get(prev);
    if (index === undefined) {
      next[last] = item;
      next = acceptNativeSnapshots(prev, next, true, turnId);
    } else {
      next[last] = {
        ...item,
        ...(previous.durationMs != null ? { durationMs: previous.durationMs } : {}),
        __turnId: turnId,
        isStreaming: true,
      };
      streamingMessageIndexRef.current = index;
      streamingContentRef.current = item.content ?? '';
    }

    // Earlier duplicates inherit the old duration. A newly supplied duration
    // must propagate on the following update, so leave that array uncached.
    if (next[last].durationMs === previous.durationMs) {
      nativeStreamingIndexes.set(next, streamingMessageIndexRef.current);
    }
    return next;
  };

  // During streaming, buffer updateMessages calls and process only the latest
  // one per short (~16ms) timer. Structural snapshots are sparse, but a single
  // snapshot can still be large enough to block the browser while parsing.
  //
  // Stored on `window` so that if registerMessageCallbacks is called again
  // (e.g., HMR, parent re-render), the previous pending timer is cancelled
  // first — preventing stale closures from executing.
  if (window.__pendingUpdateTimer != null) {
    clearTimeout(window.__pendingUpdateTimer);
    window.__pendingUpdateTimer = null;
    window.__pendingUpdateJson = null;
    window.__pendingUpdateSequence = null;
  }
  let pendingUpdateJson: string | null = null;
  let pendingUpdateTimer: number | null = null;
  let pendingUpdateSequence: number | null = null;
  const followUps = registerClaudeFollowUpCallbacks(options);
  const resetHistoryPages = registerHistoryPageCallbacks(options);
  const getPrependedHistoryMessageCount = (messageCount: number): number => {
    const count = window.__prependedHistoryMessageCount;
    return typeof count === 'number'
      && Number.isSafeInteger(count)
      && count >= 0
      && count <= messageCount
      ? count
      : 0;
  };
  const clearPendingSnapshot = () => {
    if (pendingUpdateTimer !== null) {
      clearTimeout(pendingUpdateTimer);
    }
    pendingUpdateTimer = null;
    pendingUpdateJson = null;
    pendingUpdateSequence = null;
    window.__pendingUpdateTimer = null;
    window.__pendingUpdateJson = null;
    window.__pendingUpdateSequence = null;
  };
  window.__cancelPendingUpdateMessages = () => {
    clearPendingSnapshot();
    window.__streamingDeltaRenderDeferred = false;
  };

  const requestNativeHistoryRefresh = () => {
    const refreshEpoch = (window.__historySurfaceRefreshEpoch ?? 0) + 1;
    window.__historySurfaceRefreshEpoch = refreshEpoch;
    requestHistoryRenderCommit(refreshEpoch);
  };

  const refreshRestoredHistoryIfPending = (acceptedMessageCount: number) => {
    if (window.__pendingHistoryRefreshMessageCount !== acceptedMessageCount) {
      return;
    }
    window.__pendingHistoryRefreshMessageCount = undefined;
    requestNativeHistoryRefresh();
  };

  // Equal sequence corrections are valid within a turn. Once another turn
  // starts, even the last snapshot of the old turn can no longer own its UI.
  const isStaleUpdate = (sequence: number | null) => sequence != null
    && (sequence < (window.__minAcceptedUpdateSequence ?? 0)
      || (sequence > 0 && sequence <= (window.__previousTurnSequence ?? 0)));

  const stashDeferredTransitionUpdate = (json: string, sequence: number | null = null) => {
    if (!json || isStaleUpdate(sequence)) return;
    // A newer snapshot may already be waiting for clear and history completion.
    if (isOlderSequence(sequence, window.__deferredTransitionUpdateMessages?.sequence)) return;
    window.__deferredTransitionUpdateMessages = { json, sequence };
  };

  const flushDeferredTransitionUpdateMessages = () => {
    const deferred = window.__deferredTransitionUpdateMessages;
    window.__deferredTransitionUpdateMessages = null;
    if (!deferred?.json) return;
    // Guard must already be false (caller released transition first).
    processUpdateMessages(deferred.json, deferred.sequence);
  };

  window.__stashDeferredTransitionUpdateMessages = stashDeferredTransitionUpdate;
  window.__flushDeferredTransitionUpdateMessages = flushDeferredTransitionUpdateMessages;

  const releaseFailedStreamStart = (backendMessages: ClaudeMessage[]) => {
    const lastMessage = backendMessages.at(-1);
    if (window.__pendingStreamStartAt == null
        || (lastMessage?.type !== 'ERROR' && lastMessage?.type !== 'error')) return;
    const pendingId = window.__pendingStreamClientMessageId;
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
  const stampPendingAssistant = (messages: ClaudeMessage[], turnId: number) => {
    if (turnId <= 0) return messages;
    const index = findStreamingAssistantIndex(messages);
    if (index < 0 || messages[index].__turnId != null) return messages;
    const stamped = [...messages];
    stamped[index] = { ...messages[index], __turnId: turnId };
    return stamped;
  };

  // React can batch a snapshot, compaction and the next delta. Both the
  // prefix check and raw block patch must use the snapshot's own segment.
  const captureAssistantSegment = () => {
    const patch = isStreamingRef.current && options.currentProviderRef.current === 'claude'
      ? options.captureStreamingAssistantPatch?.() : undefined;
    return {
      content: patch ? { current: streamingContentRef.current } : streamingContentRef,
      patch: patch ?? patchAssistantForStreaming,
    };
  };

  const processUpdateMessages = (json: string, sequence: number | null = null, forceSnapshot = false) => {
    // Re-check the session-transition guard inside processUpdateMessages so the
    // timer-deferred path (window.updateMessages → setTimeout → processUpdateMessages)
    // cannot resurrect cleared messages when a transition starts between the
    // entry-point check and the deferred fire. This also catches synchronous
    // callers that bypass the entry point — addUserMessage already guards,
    // but processUpdateMessages is the canonical setter and should be
    // self-defending.
    //
    // FIX: Do not silently drop history snapshots. While transitioning, stash
    // the latest payload and apply it when historyLoadComplete / setSessionId
    // releases the guard (Grok full teardown races were losing the transcript).
    if (window.__sessionTransitioning) {
      stashDeferredTransitionUpdate(json, sequence);
      return;
    }
    if (isStaleUpdate(sequence)) return;

    try {
      const backendMessages = parseMessageSnapshot(json);
      if (!backendMessages) return;
      if (sequence != null) {
        window.__minAcceptedUpdateSequence = sequence;
      }
      window.__messageBaseIndex = 0;

      releaseFailedStreamStart(backendMessages);
      window.__seedStreamingReplay?.(backendMessages);

      const streamingAtDispatch = isStreamingRef.current;
      const turnAtDispatch = streamingTurnIdRef.current;
      const segment = captureAssistantSegment();
      const replayState = options.replaySnapshotStateRef?.current;
      // A cut or stop freezes the buffer for its own replay sequence.
      // A newer snapshot must not inherit those deltas.
      const capturedReplay = replayState && typeof replayState === 'object' && replayState.sequence === sequence
        ? replayState : null;
      const isReplaySnapshot = typeof replayState === 'string' || capturedReplay != null;
      if (options.replaySnapshotStateRef) {
        options.replaySnapshotStateRef.current = null;
      }
      // A stream end in the same JavaScript batch clears the delta refs before
      // React runs this snapshot's updater. Capture the replayed row now so the
      // terminal updater can finish it by turn ID even when the index moved.
      let replayMessages = backendMessages;
      const patchReplayAssistant = capturedReplay?.patchAssistant
        ?? (isReplaySnapshot && streamingAtDispatch ? patchAssistantForStreaming : undefined);
      if (patchReplayAssistant && options.currentProviderRef.current !== 'codex') {
        const index = findStreamingAssistantIndex(backendMessages);
        const needsPlaceholder = !capturedReplay?.closed
          && (capturedReplay || streamingContentRef.current || options.streamingThinkingRef.current);
        if (index >= 0 || needsPlaceholder) {
          replayMessages = [...backendMessages];
          const assistant = index >= 0 ? replayMessages[index] : createStreamingAssistantMessage();
          replayMessages[index >= 0 ? index : replayMessages.length] = {
            ...patchReplayAssistant(assistant),
            __turnId: capturedReplay?.turnId ?? turnAtDispatch,
            isStreaming: streamingAtDispatch && !capturedReplay?.closed,
            ...(capturedReplay?.closed ? { __compactClosed: true } : {}),
            ...(capturedReplay?.durationMs != null ? { durationMs: capturedReplay.durationMs } : {}),
          };
        }
      }

      setMessages((prev) => {
        // React can batch the final snapshot, stream end and the next start.
        const active = streamingAtDispatch && isStreamingRef.current && turnAtDispatch === streamingTurnIdRef.current;
        const prependedCount = getPrependedHistoryMessageCount(prev.length);
        const incoming = prependedCount > 0
          ? [...prev.slice(0, prependedCount), ...replayMessages] : replayMessages;
        const provider = options.currentProviderRef.current;
        // A delayed prefix can end at a summary. Its last answer is not the
        // turn's footer owner until any missing continuation has been restored.
        const deferTotals = !active && !isReplaySnapshot && provider === 'claude';
        const rows = deferTotals || capturedReplay?.closed ? incoming : reconstructTurnMetadata(incoming, {
          skipTrailingTurn: isReplaySnapshot ? streamingAtDispatch : active, provider,
        });
        const compaction = streamingAtDispatch && !capturedReplay?.closed && provider === 'claude'
          ? reconcileCompactionRows(prev, rows, turnAtDispatch) : undefined;
        const parsed = compaction?.rows ?? rows;
        if (options.currentProviderRef.current === 'codex'
            && isCodexMessageSnapshot(parsed[findLastAssistantIndex(parsed)])) {
          return acceptNativeSnapshots(prev, parsed, streamingAtDispatch, turnAtDispatch);
        }
        if (isReplaySnapshot) {
          // The numbered snapshot only replaces the prefix up to the first
          // cut. Later segments can already be visible before the next tail.
          let restored = parsed;
          if (capturedReplay?.closed) {
            const start = prev.findIndex(row => row.type === 'assistant' && row.__turnId === capturedReplay.turnId);
            if (start >= 0) {
              // Compaction can precede all output. Only consume a local row
              // if the replay actually replaces that closed assistant.
              const index = findLastAssistantIndex(parsed);
              const replaces = prev[start].__compactClosed && parsed[index]?.__turnId === capturedReplay.turnId;
              restored = parsed.concat(prev.slice(replaces ? start + 1 : start));
              if (replaces && prev[start].durationMs != null) {
                restored[index] = { ...parsed[index], durationMs: prev[start].durationMs };
              }
            }
            restored = reconstructTurnMetadata(restored, { provider, skipTrailingTurn: streamingAtDispatch });
          }
          const replayed = stripDuplicateTrailingToolMessages(
            appendOptimisticMessageIfMissing(prev, restored), provider,
          );
          if (active) {
            streamingMessageIndexRef.current = findStreamingAssistantIndex(replayed);
          }
          return replayed;
        }
        if (!active) {
          const { previousRows, localRows } = alignSteerRows(prev, parsed);
          // Synthetic rows created by alignSteerRows lack persisted raw metadata
          // (uuid, usage), so never let smartMerged return them instead of newMsg.
          const originalRows = previousRows === prev ? null : new Set(prev);
          // Smart merge: reuse old message objects for performance
          const restored = deferTotals
            ? reconstructTurnMetadata(preserveLatestMessagesOnShrink(previousRows, parsed, provider), { provider })
            : parsed;
          let smartMerged = restored.map((newMsg, i) => {
            if (i < previousRows.length) {
              const oldMsg = previousRows[i];
              // Preserve live durations, but never copy a history subtotal from
              // a shorter prefix onto a row that no longer ends the turn.
              const derivedDuration = deferTotals && oldMsg.__turnId == null
                && typeof oldMsg.raw === 'object' && oldMsg.raw?.timestamp != null;
              if (!derivedDuration && oldMsg.type === 'assistant' && typeof oldMsg.durationMs === 'number' && newMsg.type === 'assistant') {
                // Regrouping a compacted prefix can shift a different assistant row into this slot.
                const oldUuid = getRawUuid(oldMsg);
                const newUuid = getRawUuid(newMsg);
                if (!oldUuid || !newUuid || oldUuid === newUuid) {
                  newMsg = { ...newMsg, durationMs: oldMsg.durationMs };
                }
              }
              if (!originalRows || originalRows.has(oldMsg)) {
                if (
                  oldMsg.timestamp === newMsg.timestamp &&
                  oldMsg.type === newMsg.type &&
                  oldMsg.content === newMsg.content &&
                  // Text can stay unchanged while history supplies steer flags,
                  // tool results or usage. Reuse only a complete snapshot match.
                  deepEqual(oldMsg, newMsg)
                ) {
                  return oldMsg;
                }
              }
            }
            return newMsg;
          });

          if (streamingAtDispatch) smartMerged = stampPendingAssistant(smartMerged, turnAtDispatch);
          const previousAssistantIdx = findLastAssistantIndex(previousRows);
          const previousAssistant = previousAssistantIdx >= 0 ? previousRows[previousAssistantIdx] : undefined;
          if (!originalRows || !previousAssistant || originalRows.has(previousAssistant)) {
            smartMerged = preserveLastAssistantIdentity(previousRows, smartMerged, findLastAssistantIndex);
          }
          if (!deferTotals) smartMerged = preserveLatestMessagesOnShrink(previousRows, smartMerged, provider);
          return finalizeMessageList(prev, appendOptimisticMessageIfMissing(localRows, smartMerged));
        }

        if (findStreamingAssistantIndex(parsed) < 0) {
          return finalizeMessageList(
            prev,
            preserveLatestMessagesOnShrink(
              prev,
              appendOptimisticMessageIfMissing(prev, parsed),
              options.currentProviderRef.current,
            ),
          );
        }

        // A coalesced snapshot supplies the structure. Live deltas can already
        // contain a longer reply, even on a turn without tool calls.
        let patched = [...parsed];
        patched = appendOptimisticMessageIfMissing(prev, patched);
        patched = preserveLastAssistantIdentity(prev, patched, findLastAssistantIndex);
        patched = preserveStreamingAssistantContent(
          prev,
          patched,
          isStreamingRef,
          segment.content,
          findStreamingAssistantIndex,
          segment.patch,
        );
        patched = preserveLatestMessagesOnShrink(prev, patched, options.currentProviderRef.current);

        const patchedAssistantIdx = findStreamingAssistantIndex(patched);
        if (patchedAssistantIdx >= 0 && patched[patchedAssistantIdx]?.type === 'assistant') {
          const patchedAssistant = patched[patchedAssistantIdx];
          const isStaleSnapshot = turnAtDispatch > 0 && patchedAssistant.__turnId !== undefined
            && patchedAssistant.__turnId !== turnAtDispatch;
          if (!isStaleSnapshot) {
            streamingMessageIndexRef.current = patchedAssistantIdx;
            patched[patchedAssistantIdx] = segment.patch({
              ...patchedAssistant,
              __turnId: turnAtDispatch,
            });
          }
        }

        if (!forceSnapshot) {
          // A final snapshot can beat stream-end by a timer tick and supply text never sent as a delta.
          const answer = patched[patchedAssistantIdx]?.content;
          const snapshotAhead = compaction?.afterCompaction && answer && answer !== prev[patchedAssistantIdx]?.content
            && answer.length > segment.content.current.length && answer.startsWith(segment.content.current);
          if (!snapshotAhead && !hasStreamingStructureChanged(prev, patched, extractRawBlocks)) return prev;
        }

        return finalizeMessageList(prev, patched);
      });
      window.__lastAcceptedMessageCount = backendMessages.length;
      refreshRestoredHistoryIfPending(backendMessages.length);
    } catch (error) {
      console.error('[Frontend] Failed to parse messages:', error);
    }
  };

  const flushPendingUpdateMessages = (forceSnapshot = true) => {
    const json = pendingUpdateJson;
    const sequence = pendingUpdateSequence;
    clearPendingSnapshot();
    if (json) processUpdateMessages(json, sequence, forceSnapshot);
    // A tail can flush a boundary-only snapshot before its timer resumes the continuation.
    window.__flushDeferredStreamingRenders?.();
  };

  const processMessageTail = (
    json: string,
    baseIndexArg: string | number,
    sequenceArg?: string | number,
    range?: { replacementCount: number; suffixLength: number },
  ) => {
    if (window.__sessionTransitioning) return;
    const sequence = parseSequence(sequenceArg);
    // A tail extends the backend's last delivered baseline, which may still be waiting on our timer.
    flushPendingUpdateMessages();
    if (options.replaySnapshotStateRef?.current != null) return;
    if (isStaleUpdate(sequence)) return;

    if (isStreamingRef.current && window.__lastStreamActivityAt !== undefined) {
      window.__lastStreamActivityAt = Date.now();
    }

    const baseIndex = typeof baseIndexArg === 'number'
      ? baseIndexArg
      : Number(baseIndexArg);
    if (!Number.isSafeInteger(baseIndex) || baseIndex < 0) return;

    try {
      const tail = parseMessageSnapshot(json);
      if (!tail) return;
      if (sequence != null) {
        window.__minAcceptedUpdateSequence = sequence;
      }
      releaseFailedStreamStart(tail);
      window.__seedStreamingReplay?.(tail);

      const streamingAtDispatch = isStreamingRef.current;
      const turnAtDispatch = streamingTurnIdRef.current;
      const segment = captureAssistantSegment();

      setMessages((prev) => {
        const prependedCount = getPrependedHistoryMessageCount(prev.length);
        const storedBaseIndex = window.__messageBaseIndex;
        const currentBaseIndex = typeof storedBaseIndex === 'number' && Number.isSafeInteger(storedBaseIndex)
          ? Math.max(0, storedBaseIndex)
          : 0;
        // Count backend slots while locating the splice. Only an empty page
        // or an existing tail window may start without the full prefix.
        const fullPrefix = currentBaseIndex === 0
          ? sliceBackendPrefix(prev, prependedCount, baseIndex, tail)
          : undefined;
        if (!fullPrefix && currentBaseIndex === 0 && prev.length > 0) return prev;
        const prefix = fullPrefix ?? prev.slice(0, prependedCount);
        const prefixLength = prefix.length;
        window.__messageBaseIndex = fullPrefix ? 0 : baseIndex;

        // A nonempty reply cannot be a duplicate tool-only tail. Leave
        // optimistic sends, structural changes and deferred end updates to
        // the full reconciliation path.
        const active = streamingAtDispatch && isStreamingRef.current && turnAtDispatch === streamingTurnIdRef.current;
        if (options.currentProviderRef.current === 'codex' && fullPrefix
          && tail.length === 1 && prefixLength === prev.length - 1
          && active && turnAtDispatch > 0) {
          const previous = prev[prefixLength];
          const item = tail[0];
          const id = getRawUuid(item);
          if (id && id === getRawUuid(previous) && !previous.isOptimistic
            && previous.__turnId === turnAtDispatch && isCodexMessageSnapshot(previous)
            && isCodexMessageSnapshot(item) && typeof item.content === 'string' && item.content.trim()) {
            return reviseNativeItem(prev, item, turnAtDispatch);
          }
        }

        let merged: ClaudeMessage[];
        if (range) {
          // Range updates carry the changed middle plus any appended rows; the
          // unchanged suffix after the changed window stays as the page holds it.
          const suffixRows = sliceBackendWindow(
            prev,
            prependedCount,
            baseIndex + range.replacementCount,
            range.suffixLength,
          );
          if (!suffixRows) return prev;
          merged = prefix.concat(
            tail.slice(0, range.replacementCount),
            suffixRows,
            tail.slice(range.replacementCount),
          );
        } else {
          merged = prefix.concat(tail);
        }
        if (options.currentProviderRef.current === 'codex'
            && isCodexMessageSnapshot(merged[findLastAssistantIndex(merged)])) {
          return acceptNativeSnapshots(prev, merged, streamingAtDispatch, turnAtDispatch);
        }

        // A tail can persist just the first of several cuts on the same row.
        const localRows = tail.some(row => getSteerIdOfMessage(row))
          ? alignSteerRows(prev, merged).localRows : prev;
        merged = appendOptimisticMessageIfMissing(localRows, merged);
        if (options.currentProviderRef.current === 'claude') {
          if (streamingAtDispatch) {
            merged = reconcileCompactionRows(prev, merged, turnAtDispatch).rows;
          } else if (tail.length && (hasCompactionInTurn(prev) || hasCompactionInTurn(merged))) {
            // The backend may still be persisting the pre-cut assistant when
            // the webview has already rendered and stopped its continuation.
            merged = preserveLatestMessagesOnShrink(prev, merged, 'claude');
          }
        }
        if (streamingAtDispatch && !active) {
          merged = stampPendingAssistant(merged, turnAtDispatch);
        }
        merged = preserveLastAssistantIdentity(prev, merged, findLastAssistantIndex);
        if (active) {
          merged = preserveStreamingAssistantContent(
            prev, merged, isStreamingRef, segment.content, findStreamingAssistantIndex, segment.patch,
          );
          const assistantIndex = findStreamingAssistantIndex(merged);
          if (assistantIndex >= 0 && merged[assistantIndex]?.type === 'assistant') {
            streamingMessageIndexRef.current = assistantIndex;
            if (turnAtDispatch > 0 && merged[assistantIndex].__turnId !== turnAtDispatch) {
              merged[assistantIndex] = segment.patch({
                ...merged[assistantIndex],
                __turnId: turnAtDispatch,
              });
            }
          }
        }

        merged = reconstructTurnMetadata(
          merged,
          { skipTrailingTurn: active, provider: options.currentProviderRef.current },
        );
        return finalizeMessageList(prev, merged);
      });
    } catch (error) {
      console.error('[Frontend] Failed to parse message tail:', error);
    }
  };

  window.__flushPendingUpdateMessages = flushPendingUpdateMessages;

  window.updateMessages = (json, sequenceArg) => {
    const sequence = parseSequence(sequenceArg);
    // During session transition, stash (do not apply) the latest snapshot so
    // history load that finishes before the guard is released is not lost.
    // Stale pre-transition snapshots are still rejected via sequence barrier
    // after clearMessages advances __minAcceptedUpdateSequence.
    if (window.__sessionTransitioning) {
      stashDeferredTransitionUpdate(json, sequence);
      return;
    }
    if (isStaleUpdate(sequence) || isOlderSequence(sequence, pendingUpdateSequence)) return;

    // FIX: Bump stream stall watchdog — receiving updateMessages proves the
    // backend→frontend bridge is alive even between content deltas (e.g.,
    // during tool execution phases where no text is produced).
    if (isStreamingRef.current && window.__lastStreamActivityAt !== undefined) {
      window.__lastStreamActivityAt = Date.now();
    }

    // During streaming, coalesce rapid updateMessages calls into one per ~16ms
    // timer. The backend coalescer may push every 50ms; JSON.parse of large
    // payloads (100KB+ for long conversations) blocks the main thread and
    // causes dropped frames ("fake freeze"). Deferring to a short timer ensures
    // we only parse the latest payload and yield to the browser between renders.
    if (isStreamingRef.current) {
      pendingUpdateJson = json;
      pendingUpdateSequence = sequence;
      window.__pendingUpdateJson = json;
      window.__pendingUpdateSequence = sequence;
      if (pendingUpdateTimer === null) {
        const timerId = setTimeout(() => flushPendingUpdateMessages(false), 16);
        pendingUpdateTimer = timerId as unknown as number;
        window.__pendingUpdateTimer = timerId as unknown as number;
      }
      return;
    }

    processUpdateMessages(json, sequence);
  };

  window.updateMessageTail = processMessageTail;

  window.updateMessageRange = (
    json: string,
    baseIndexArg: string | number,
    replacementCountArg: string | number,
    suffixLengthArg: string | number,
    sequenceArg?: string | number,
  ) => {
    const replacementCount = Number(replacementCountArg);
    const suffixLength = Number(suffixLengthArg);
    if (!Number.isSafeInteger(replacementCount) || replacementCount < 0
        || !Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return;
    }
    processMessageTail(json, baseIndexArg, sequenceArg, { replacementCount, suffixLength });
  };

  const pendingMessages = (window as unknown as Record<string, unknown>).__pendingUpdateMessages;
  if (typeof pendingMessages === 'string' && pendingMessages.length > 0) {
    delete (window as unknown as Record<string, unknown>).__pendingUpdateMessages;
    window.updateMessages(pendingMessages);
  } else if (
    pendingMessages &&
    typeof pendingMessages === 'object' &&
    typeof (pendingMessages as { json?: unknown }).json === 'string'
  ) {
    delete (window as unknown as Record<string, unknown>).__pendingUpdateMessages;
    const payload = pendingMessages as { json: string; sequence?: number | null };
    window.updateMessages(payload.json, payload.sequence ?? undefined);
  }

  window.updateStatus = (text) => {
    // Do not release the transition guard from generic status updates.
    setStatus(text);
    if (suppressNextStatusToastRef.current) {
      suppressNextStatusToastRef.current = false;
      return;
    }
    addToast(text);
  };

  window.showLoading = (value) => {
    const isLoading = isTruthy(value);

    // FIX: Ignore loading=false during streaming — onStreamEnd handles it uniformly.
    if (!isLoading && isStreamingRef.current) {
      return;
    }

    // FIX: Ignore loading=false while a freshly dispatched turn is still
    // waiting for its stream to start. After an interrupt, the backend emits
    // late cleanup echoes (showLoading(false) via notifyStateChange and the
    // interrupt handler) once the killed process tree is reaped; those echoes
    // must not reset the loading state the newly dispatched turn just
    // claimed, or the queue drain dispatches the next item while the
    // previous send is still booting (overlapping turns on one Codex thread).
    // The swallowed reset may also be the new turn's own, so re-check with
    // the backend once the window closes.
    if (!isLoading && isPendingStreamStartActive() && !isSessionTransitionPreparing()) {
      scheduleLoadingResyncAfterImmunity();
      return;
    }
    if (!isLoading) clearPendingStreamStart();

    // Notify backend about loading state change for tab indicator
    sendBridgeEvent('tab_loading_changed', JSON.stringify({ loading: isLoading }));

    setLoading((prevLoading) => {
      if (isLoading) {
        if (!prevLoading) {
          setLoadingStartTime(Date.now());
        }
      } else {
        // Stamp durationMs on the last assistant message when loading ends.
        // Skip if onStreamEnd already stamped it (avoids double-write race).
        setLoadingStartTime((prevStartTime) => {
          if (prevStartTime != null) {
            const durationMs = Date.now() - prevStartTime;
            setMessages((prev) => {
              for (let i = prev.length - 1; i >= 0; i--) {
                if (prev[i].type === 'assistant') {
                  if (typeof prev[i].durationMs === 'number') return prev;
                  const next = [...prev];
                  next[i] = { ...next[i], durationMs };
                  return next;
                }
              }
              return prev;
            });
          }
          return null;
        });
      }
      return isLoading;
    });
  };

  window.showThinkingStatus = (value) => setIsThinking(isTruthy(value));
  window.showSummary = (summary) => {
    if (!summary || !summary.trim()) return;
    setStatus(summary);
  };
  window.setHistoryData = (data) => {
    // A delayed reload for a different provider must not replace the visible history.
    const provider = options.currentProviderRef?.current;
    if (typeof data === 'function' || !data || !provider) {
      setHistoryData(data);
      return;
    }
    const scoped = historyForProvider(data, provider);
    if (scoped) setHistoryData(scoped.provider ? scoped : { ...scoped, provider });
  };

  const pendingStatus = (window as unknown as Record<string, unknown>).__pendingStatusText;
  if (typeof pendingStatus === 'string' && pendingStatus.length > 0) {
    delete (window as unknown as Record<string, unknown>).__pendingStatusText;
    window.updateStatus?.(pendingStatus);
  }

  const pendingLoading = window.__pendingLoadingState;
  if (typeof pendingLoading === 'boolean') {
    delete window.__pendingLoadingState;
    window.showLoading?.(pendingLoading);
  }

  const pendingUserMessage = window.__pendingUserMessage;
  if (typeof pendingUserMessage === 'string' && pendingUserMessage.length > 0) {
    delete window.__pendingUserMessage;
    window.addUserMessage?.(pendingUserMessage);
  }

  const pendingSummary = (window as unknown as Record<string, unknown>).__pendingSummaryText;
  if (typeof pendingSummary === 'string' && pendingSummary.length > 0) {
    delete (window as unknown as Record<string, unknown>).__pendingSummaryText;
    window.showSummary?.(pendingSummary);
  }

  window.patchMessageUuid = (content, uuid) => {
    if (window.__sessionTransitioning) return;
    if (!content || !uuid) return;

    setMessages((prev) => {
      for (let i = prev.length - 1; i >= 0; i -= 1) {
        const message = prev[i];
        if (message.type !== 'user') continue;
        if (getRawUuid(message)) continue;

        const rawTextParts: string[] = [];
        for (const block of extractRawBlocks(message.raw)) {
          if (block?.type === 'text' && typeof block.text === 'string') {
            rawTextParts.push(String(block.text));
          }
        }
        const rawText = rawTextParts.join('\n');
        if ((message.content || '') !== content && rawText !== content) continue;

        const raw: ClaudeMessage['raw'] =
          typeof message.raw === 'object' && message.raw
            ? { ...message.raw, uuid }
            : {
                uuid,
                message: {
                  content: [{ type: 'text' as const, text: message.content || content }],
                },
              };

        const next = [...prev];
        next[i] = {
          ...message,
          raw,
        };
        return next;
      }

      console.debug('[patchMessageUuid] no matching unresolved user message found for content:', content);
      return prev;
    });
  };

  window.clearMessages = (barrierSequenceArg, transitionToken) => {
    if (!isCurrentSessionTransitionCallback(transitionToken)) return;
    if (getSessionTransitionPending() && !isSessionTransitionPreparing()) return;
    const barrierSequence = parseSequence(barrierSequenceArg);
    // An explicit transition owns its clear. A delayed, unscoped clear must
    // not retire a more recent transcript or cancel its buffered render.
    if (!getSessionTransitionPending() && (isOlderSequence(barrierSequence, window.__minAcceptedUpdateSequence)
        || isOlderSequence(barrierSequence, pendingUpdateSequence))) return;
    advanceTranscriptIdentity(transitionToken);
    const committedTransition = commitPendingSessionTransition(transitionToken);
    // Advance the sequence barrier so any updateMessages still in flight from
    // the previous session are rejected. Such a snapshot may already have been
    // dispatched to JS and be sitting in the JCEF IPC channel, so neither the
    // backend's post-reset sequence check nor the __sessionTransitioning
    // time-window guard can stop it once that guard is released. The barrier is
    // the backend coalescer's post-reset updateSequence; stale snapshots carry a
    // strictly smaller sequence. Closes the "new session does not clear" race.
    if (barrierSequence != null) {
      window.__minAcceptedUpdateSequence = Math.max(
        window.__minAcceptedUpdateSequence ?? 0,
        barrierSequence,
      );
    }
    // Drop only STALE transition-stashed snapshots. A reordered clearMessages that
    // arrives AFTER the history load already stashed a post-barrier snapshot must
    // not wipe it — that was the "open history blank until switch away and back" bug.
    const deferred = window.__deferredTransitionUpdateMessages;
    if (deferred) {
      const deferredSeq = deferred.sequence;
      const isPostBarrier =
        barrierSequence != null
        && deferredSeq != null
        && deferredSeq >= barrierSequence;
      if (!isPostBarrier) {
        clearDeferredTransitionUpdateMessages();
      }
    }
    // Cancel any pending deferred updateMessages to prevent stale data from
    // being applied after messages are cleared.
    clearPendingSnapshot();
    window.__deniedToolIds?.clear();
    resetHistoryPages();
    window.__messageBaseIndex = 0;
    window.__lastAcceptedMessageCount = undefined;
    window.__pendingHistoryRefreshMessageCount = undefined;
    window.__historySurfaceRefreshEpoch = (window.__historySurfaceRefreshEpoch ?? 0) + 1;
    followUps.clear();
    if (!committedTransition) resetTransientUiState();
    closeContextUsageDialog();
    closeSideQuestion();
    setMessages([]);
    flushSessionTransitionCompletion();
  };

  window.addErrorMessage = (message) => {
    addToast(message, 'error');
  };

  window.showContextUsageDialog = (json: string) => {
    try {
      const result = JSON.parse(json);
      const requestId = typeof result.requestId === 'string' ? result.requestId : null;
      const data: ContextUsageData = result.data || result;
      if (result.success === false) {
        if (closeContextUsageDialog(requestId)) {
          addToast(result.error || 'Failed to get context usage', 'error');
        }
        return;
      }
      updateContextUsageData(requestId, data);
    } catch (e) {
      debugError('[ContextUsage] Failed to parse context usage result:', e);
      closeContextUsageDialog();
      addToast('Failed to parse context usage data', 'error');
    }
  };

  window.onContextUsageError = (message: string, requestId?: string) => {
    if (closeContextUsageDialog(requestId)) {
      addToast(message, 'error');
    }
  };

  window.onSideQuestionResult = (json: string) => {
    handleSideQuestionResult(json);
  };

  // History load complete callback — triggers Markdown re-rendering
  // Use full shallow copy to ensure all messages trigger re-render regardless of batching timing
  // Also clear stream-ended markers since history messages don't have __turnId
  const refreshLoadedHistoryMessages = () => {
    window.__lastStreamEndedTurnId = undefined;
    window.__lastStreamEndedAt = undefined;
    // FIX: A replayed session may include aborted turns where some function_call
    // entries never received a function_call_output (user pressed STOP, write_stdin
    // was filtered out, etc.). Without this scan, BashToolGroupBlock / EditToolGroupBlock
    // render those tool_use blocks as perpetual loading spinners because parseBashItem
    // treats `result == null` as "still running". onStreamEnd is NEVER fired during
    // history replay, so the equivalent cleanup there does not help here.
    if (!window.__deniedToolIds) {
      window.__deniedToolIds = new Set<string>();
    }
    // Compute orphans inside the updater (needs the latest message list) but keep
    // the __deniedToolIds mutation OUTSIDE it — a setMessages updater must stay
    // pure, and React StrictMode double-invokes it. Mirrors onStreamEnd's pattern.
    let orphanIds: string[] = [];
    setMessages((prev) => {
      if (prev.length === 0) return prev;
      orphanIds = findUnresolvedToolUseIds(prev, 'all', window.__deniedToolIds);
      // Shallow copy forces ChatMessages to re-render so the now-denied IDs are
      // picked up by BashToolGroupBlock's deniedToolIds prop.
      return prev.map(m => ({ ...m }));
    });
    for (const id of orphanIds) {
      window.__deniedToolIds.add(id);
    }
  };

  window.codexHistoryPageRenderComplete = refreshLoadedHistoryMessages;

  window.historyLoadComplete = (expectedMessageCountArg, transitionToken) => {
    if (deferSessionTransitionCompletion(transitionToken,
      () => window.historyLoadComplete?.(expectedMessageCountArg, transitionToken))) return;
    if (!releaseSessionTransition(true, transitionToken)) return;
    const pendingToast = window.__pendingSessionTransitionToast;
    if (pendingToast) {
      window.__pendingSessionTransitionToast = undefined;
      addToast(pendingToast.message, pendingToast.type);
    }
    refreshLoadedHistoryMessages();

    const expectedMessageCount = typeof expectedMessageCountArg === 'number'
      ? expectedMessageCountArg
      : typeof expectedMessageCountArg === 'string' && expectedMessageCountArg.trim().length > 0
        ? Number.parseInt(expectedMessageCountArg, 10)
        : Number.NaN;
    if (Number.isSafeInteger(expectedMessageCount) && expectedMessageCount >= 0) {
      const emptyHistoryNeedsNoSnapshot = expectedMessageCount === 0
        && window.__lastAcceptedMessageCount === undefined;
      if (window.__lastAcceptedMessageCount === expectedMessageCount || emptyHistoryNeedsNoSnapshot) {
        if (emptyHistoryNeedsNoSnapshot) {
          window.__lastAcceptedMessageCount = 0;
        }
        window.__pendingHistoryRefreshMessageCount = undefined;
        requestNativeHistoryRefresh();
      } else {
        window.__pendingHistoryRefreshMessageCount = expectedMessageCount;
      }
    }
  };

  const pendingHistoryLoadComplete = window.__pendingHistoryLoadComplete;
  if (pendingHistoryLoadComplete) {
    window.__pendingHistoryLoadComplete = undefined;
    window.historyLoadComplete(pendingHistoryLoadComplete.expectedMessageCount, pendingHistoryLoadComplete.transitionToken);
  }

  window.addUserMessage = (content: string) => {
    if (window.__sessionTransitioning) return;
    window.__resetActiveInterTurnId?.();
    const userMessage: ClaudeMessage = {
      type: 'user',
      content: content || '',
      timestamp: new Date().toISOString(),
    };
    setMessages((prev) => {
      // If the last message is an optimistic message with matching content,
      // skip adding — the frontend already rendered the optimistic copy.
      // Otherwise addUserMessage + optimistic create a brief duplicate until
      // the next updateMessages deduplicates them.
      const lastMsg = prev[prev.length - 1];
      if (lastMsg?.isOptimistic && lastMsg.type === 'user' && lastMsg.content === content) {
        return prev;
      }
      return [...prev, userMessage];
    });
    userPausedRef.current = false;
    isUserAtBottomRef.current = true;
    requestAnimationFrame(() => {
      if (messagesContainerRef.current) {
        messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
      }
    });
  };

  return followUps.flush;
}
