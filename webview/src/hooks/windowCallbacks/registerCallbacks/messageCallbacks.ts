/**
 * messageCallbacks.ts
 *
 * Registers window bridge callbacks for message management:
 * updateMessages, updateStatus, showLoading, showThinkingStatus,
 * setHistoryData, clearMessages, addErrorMessage,
 * historyLoadComplete, addUserMessage.
 */

import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage, ClaudeRawMessage, CodexHistoryPageInfo } from '../../../types';
import { mergeCodexHistory } from '../../codexHistoryMerge';
import type { ContextUsageData } from '../../../components/ContextUsageDialog';
import { isStartupHistoryLoadState } from '../../../types/startupHistory';
import { sendBridgeEvent } from '../../../utils/bridge';
import { historyForProvider } from '../../../utils/historyProvider';
import { debugError } from '../../../utils/debug';
import { advanceTranscriptIdentity, commitPendingSessionTransition, deferSessionTransitionCompletion, flushSessionTransitionCompletion,
  getSessionTransitionPending, isCurrentSessionTransitionCallback, isSessionTransitionPreparing } from '../../../utils/sessionTransitionState';
import {
  clearPendingStreamStart,
  isPendingStreamStartActive,
  scheduleLoadingResyncAfterImmunity,
} from '../../../utils/streamLifecycle';
import {
  appendOptimisticMessageIfMissing,
  ensureStreamingAssistantInList,
  getRawUuid,
  isCodexMessageSnapshot,
  preserveLastAssistantIdentity,
  preserveLatestMessagesOnShrink,
  preserveStreamingAssistantContent,
  stripDuplicateTrailingToolMessages,
} from '../messageSync';
import { clearDeferredTransitionUpdateMessages, releaseSessionTransition } from '../sessionTransition';
import { isOlderSequence, parseSequence } from '../parseSequence';
import { reconstructTurnMetadata } from '../../../utils/turnMetadataReconstruction';
import { findStreamingAssistantIndex, isToolResultOnlyUserMessage } from '../../../utils/turnScope';
import { collectUnresolvedToolUseIds } from './streamingCallbacks';
import { setClaudeFollowUpSession } from '../../useClaudeFollowUpActivity';
import { createStreamingAssistantMessage } from '../../useStreamingMessages';

const isTruthy = (v: unknown) => v === true || v === 'true';

/** Stable key for a content block, used to fold inter-turn increments. */
function interTurnBlockKey(block: unknown): string {
  if (!block || typeof block !== 'object') return '';
  const b = block as Record<string, unknown>;
  if (b.type === 'tool_use' && typeof b.id === 'string' && b.id) return `tool_use:${b.id}`;
  if (b.type === 'tool_result' && typeof b.tool_use_id === 'string' && b.tool_use_id) return `tool_result:${b.tool_use_id}`;
  if (b.type === 'text' && typeof b.text === 'string') return `text:${b.text}`;
  if (b.type === 'thinking' && typeof b.thinking === 'string') return `thinking:${b.thinking}`;
  return '';
}

/**
 * Fold an inter-turn increment into the raw message that already carries the
 * same SDK message id. The CLI emits one assistant record per content block
 * (thinking / tool_use / text) while a follow-up turn streams, so the live
 * forward arrives as several increments sharing one `message.id`. Appending a
 * fresh bubble per increment would fragment a single answer across many
 * bubbles; appending only unseen blocks keeps one bubble per message while
 * retaining terminal metadata from later increments.
 */
function mergeInterTurnRaw(prevRaw: ClaudeRawMessage, nextRaw: ClaudeRawMessage): ClaudeRawMessage {
  const prevBlocks = Array.isArray(prevRaw?.message?.content) ? prevRaw.message.content : [];
  const nextBlocks = Array.isArray(nextRaw?.message?.content) ? nextRaw.message.content : [];
  const seen = new Set(prevBlocks.map(interTurnBlockKey));
  const merged = [...prevBlocks];
  for (const block of nextBlocks) {
    const key = interTurnBlockKey(block);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    merged.push(block);
  }
  const message = { ...prevRaw?.message, ...nextRaw?.message, content: merged };
  // An incremental or replayed block may carry a null stop reason after the
  // turn already closed. It can add content without reopening the turn.
  if (prevRaw.message?.stop_reason === 'end_turn') message.stop_reason = 'end_turn';
  return { ...prevRaw, message };
}

/** Extract the plain-text body from an inter-turn assistant raw message. */
function extractInterTurnText(raw: ClaudeRawMessage): string {
  const blocks = raw?.message?.content;
  if (!Array.isArray(blocks)) {
    return typeof blocks === 'string' ? blocks : '';
  }
  return blocks
    .filter((block): block is { type: 'text'; text: string } =>
      !!block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** Content blocks of an SDK message, tolerating both raw shapes. */
function interTurnContentBlocks(raw: ClaudeRawMessage): unknown[] {
  const shaped = raw as { message?: { content?: unknown }; content?: unknown };
  const blocks = shaped?.message?.content ?? shaped?.content;
  return Array.isArray(blocks) ? blocks : [];
}

/** True when a user row carries at least one tool_result block. */
function hasInterTurnToolResult(raw: ClaudeRawMessage): boolean {
  return interTurnContentBlocks(raw).some((block) =>
    !!block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result');
}

/** True when a raw message carries any block the transcript can render. */
function hasRenderableInterTurnBlock(raw: ClaudeRawMessage): boolean {
  return interTurnContentBlocks(raw).some((block) => {
    if (!block || typeof block !== 'object') return false;
    const type = (block as { type?: unknown }).type;
    return type === 'text' || type === 'thinking' || type === 'tool_use';
  });
}

/**
 * Find the shared __turnId of an active background follow-up turn at the end of
 * the message list, skipping trailing tool_result-only user carrier rows.
 */
function findTrailingInterTurnId(messages: ClaudeMessage[]): number | null {
  let turnId: number | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (candidate?.type === 'user' && isToolResultOnlyUserMessage(candidate)) {
      continue;
    }
    if (
      candidate?.type === 'assistant'
      && candidate.__interTurn === true
      && typeof candidate.__turnId === 'number'
    ) {
      if (turnId !== null && candidate.__turnId !== turnId) break;
      turnId = candidate.__turnId;
      const raw = candidate.raw;
      if (raw && typeof raw === 'object' && raw.message?.stop_reason === 'end_turn') return null;
      continue;
    }
    break;
  }
  return turnId;
}

/** Build a bounded signature for a structural JSON value. */
function getStructuralValueSignature(value: unknown): string {
  let serialized: string;
  try {
    serialized = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
  // Two independent hashes (Java-style + FNV-1a) make a collision-driven
  // missed structural change practically impossible.
  let hash = 0;
  let fnv = 0x811c9dc5;
  for (let i = 0; i < serialized.length; i += 1) {
    const code = serialized.charCodeAt(i);
    hash = ((hash << 5) - hash + code) | 0;
    fnv = Math.imul(fnv ^ code, 0x01000193);
  }
  return `${serialized.length}:${hash}:${fnv}`;
}

/**
 * Build a lightweight signature from non-text raw blocks so structural changes
 * can be detected without retaining another full JSON snapshot.
 */
function getStructuralRawBlockSignature(
  message: ClaudeMessage,
  extractRawBlocks: (raw: ClaudeMessage['raw']) => Record<string, unknown>[],
): string {
  const blocks = extractRawBlocks(message.raw);
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return '';
  }

  const parts: string[] = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    const type = typeof block.type === 'string' ? block.type : '';
    if (type === 'text' || type === 'thinking') continue;

    if (type === 'tool_use') {
      parts.push(`tu:${block.id ?? ''}:${block.name ?? ''}:${getStructuralValueSignature(block.input)}`);
    } else if (type === 'tool_result') {
      parts.push(`tr:${block.tool_use_id ?? ''}:${block.is_error === true ? '1' : '0'}:${getStructuralValueSignature(block.content)}`);
    } else if (type === 'attachment') {
      parts.push(`at:${block.fileName ?? ''}:${block.mediaType ?? ''}`);
    } else if (type === 'image') {
      parts.push(`im:${getStructuralValueSignature(block.src)}:${block.mediaType ?? ''}`);
    } else {
      parts.push(`${type}:${getStructuralValueSignature(block)}`);
    }
  }

  return parts.join('|');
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
    turnIdCounterRef,
    findLastAssistantIndex,
    extractRawBlocks,
    patchAssistantForStreaming,
    updateContextUsageData,
    closeContextUsageDialog,
    currentSessionIdRef,
    setRestoredSessionTitle,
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
  // Capture explicit boundaries outside React updaters. The committed message
  // tail owns grouping so replayed records cannot reset a newer follow-up.
  let minimumInterTurnId = 0;
  let interTurnSessionId: string | null = null;
  // Folded increments can lose their original UUID when history replaces or
  // merges a row. Retain delivery identities for the current transcript.
  const seenInterTurnRecords = new Set<string>();
  window.__resetActiveInterTurnId = () => {
    minimumInterTurnId = turnIdCounterRef.current + 1;
  };
  const deferredInterTurnOutput: Array<() => void> = [];
  const flushDeferredInterTurnOutput = () => {
    for (const apply of deferredInterTurnOutput.splice(0)) apply();
  };
  const afterForegroundStream = (apply: () => void) => {
    // Java can deliver a follow-up while still serializing the foreground's
    // final snapshot. Append after that bubble is finalized.
    if (isStreamingRef.current) {
      deferredInterTurnOutput.push(apply);
    } else {
      flushDeferredInterTurnOutput();
      apply();
    }
  };
  window.onClaudeFollowUpActivity = (sessionId, active) => {
    // Until a switch commits, the outgoing session owns the composer and its
    // native terminal may arrive while the new session is still being prepared.
    if (options.currentProviderRef.current !== 'claude' || sessionId !== currentSessionIdRef.current) return;
    if (setClaudeFollowUpSession(active === 'true' ? sessionId : null) && active === 'false') {
      // A result can close a reply with no visible assistant end_turn frame.
      afterForegroundStream(() => { minimumInterTurnId = turnIdCounterRef.current + 1; });
    }
  };
  const pendingCodexHistoryPages = new Map<string, {
    sessionId: string;
    mode: 'replace' | 'prepend';
    transitionToken?: string;
    turnAtStart: number;
    sequenceAtStart: number;
    batches: ClaudeMessage[][];
    chunks: Map<string, string[]>;
    timeoutId: ReturnType<typeof setTimeout>;
  }>();
  const getPrependedHistoryMessageCount = (messageCount: number): number => {
    const count = window.__prependedHistoryMessageCount;
    return typeof count === 'number'
      && Number.isSafeInteger(count)
      && count >= 0
      && count <= messageCount
      ? count
      : 0;
  };
  // An accepted IDE restore can precede the provider update. Normal pages
  // and cursor resets have no transition token and belong to Codex only.
  const isCurrentCodexPage = (page: { mode?: string; transitionToken?: string }) =>
    isCurrentSessionTransitionCallback(page.transitionToken) && !isSessionTransitionPreparing()
    && (options.currentProviderRef.current === 'codex' || (page.mode === 'replace' && !!page.transitionToken));

  const failCodexHistoryPage = (pageId: string | undefined, message: string) => {
    const pending = pageId ? pendingCodexHistoryPages.get(pageId) : undefined;
    if (pending) clearTimeout(pending.timeoutId);
    if (pageId) pendingCodexHistoryPages.delete(pageId);
    if (pending ? !isCurrentCodexPage(pending) || pending.sessionId !== currentSessionIdRef.current
      : options.currentProviderRef.current !== 'codex') return;
    const detail = { sessionId: pending?.sessionId, message };
    window.dispatchEvent(new CustomEvent('codex-history-page-error', { detail }));
    addToast(message, 'error');
  };

  // Expose a cancellation function so onStreamEnd can cancel stale timer-deferred
  // updateMessages calls, preventing them from overwriting the final state after
  // streaming refs are cleared.
  const cancelPendingUpdateMessages = () => {
    if (pendingUpdateTimer !== null) {
      clearTimeout(pendingUpdateTimer);
    }
    pendingUpdateTimer = null;
    pendingUpdateJson = null;
    pendingUpdateSequence = null;
    window.__pendingUpdateTimer = null;
    window.__pendingUpdateJson = null;
    window.__pendingUpdateSequence = null;
    window.__streamingDeltaRenderDeferred = false;
  };
  window.__cancelPendingUpdateMessages = cancelPendingUpdateMessages;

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

  const processUpdateMessages = (json: string, sequence: number | null = null) => {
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
      // Reconstruct per-turn footer metadata (durationMs / turnUsage) for
      // settled turns in the snapshot — the persisted transcript carries
      // neither field, so reloaded sessions lost the duration/token footer.
      // The trailing turn is skipped while streaming: live stamping owns it.
      const raw = JSON.parse(json) as unknown;
      if (!Array.isArray(raw)) return;
      const backendMessages = raw as ClaudeMessage[];
      if (sequence != null) {
        window.__minAcceptedUpdateSequence = sequence;
      }
      window.__messageBaseIndex = 0;

      releaseFailedStreamStart(backendMessages);
      window.__seedStreamingReplay?.(backendMessages);

      const streamingAtDispatch = isStreamingRef.current;
      const turnAtDispatch = streamingTurnIdRef.current;
      const replayState = options.replaySnapshotStateRef?.current;
      // A new prompt can arrive before its stream start. Only the outstanding
      // replay or final sequence can still need the previous turn's deltas.
      const endedReplay = replayState && typeof replayState === 'object' && replayState.sequence === sequence
        ? replayState : null;
      const isReplaySnapshot = typeof replayState === 'string' || endedReplay != null;
      if (options.replaySnapshotStateRef) {
        options.replaySnapshotStateRef.current = null;
      }
      // A stream end in the same JavaScript batch clears the delta refs before
      // React runs this snapshot's updater. Capture the replayed row now so the
      // terminal updater can finish it by turn ID even when the index moved.
      let replayMessages = backendMessages;
      const patchReplayAssistant = endedReplay?.patchAssistant
        ?? (isReplaySnapshot && streamingAtDispatch ? patchAssistantForStreaming : undefined);
      if (patchReplayAssistant && options.currentProviderRef.current !== 'codex') {
        const index = findStreamingAssistantIndex(backendMessages);
        if (index >= 0 || endedReplay || streamingContentRef.current || options.streamingThinkingRef.current) {
          replayMessages = [...backendMessages];
          const assistant = index >= 0 ? replayMessages[index] : createStreamingAssistantMessage();
          replayMessages[index >= 0 ? index : replayMessages.length] = {
            ...patchReplayAssistant(assistant),
            __turnId: endedReplay?.turnId ?? turnAtDispatch,
            isStreaming: streamingAtDispatch,
            ...(endedReplay?.durationMs != null ? { durationMs: endedReplay.durationMs } : {}),
          };
        }
      }

      setMessages((prev) => {
        const prependedCount = getPrependedHistoryMessageCount(prev.length);
        const parsed = reconstructTurnMetadata(
          prependedCount > 0
            ? [...prev.slice(0, prependedCount), ...replayMessages]
            : replayMessages,
          { skipTrailingTurn: isReplaySnapshot ? streamingAtDispatch : isStreamingRef.current },
        );
        if (options.currentProviderRef.current === 'codex'
            && isCodexMessageSnapshot(parsed[findLastAssistantIndex(parsed)])) {
          return acceptNativeSnapshots(prev, parsed, streamingAtDispatch, turnAtDispatch);
        }
        if (isReplaySnapshot) {
          const replayed = stripDuplicateTrailingToolMessages(
            appendOptimisticMessageIfMissing(prev, parsed), options.currentProviderRef.current,
          );
          if (isStreamingRef.current && turnAtDispatch === streamingTurnIdRef.current) {
            streamingMessageIndexRef.current = findStreamingAssistantIndex(replayed);
          }
          return replayed;
        }
        // Non-streaming case (or streaming hasn't started yet)
        if (!isStreamingRef.current) {
          // Smart merge: reuse old message objects for performance
          let smartMerged = parsed.map((newMsg, i) => {
            if (i < prev.length) {
              const oldMsg = prev[i];
              // Preserve frontend-only durationMs across backend updates
              if (typeof oldMsg.durationMs === 'number' && newMsg.type === 'assistant') {
                newMsg = { ...newMsg, durationMs: oldMsg.durationMs };
              }
              if (i < parsed.length - 1) {
                if (
                  oldMsg.timestamp === newMsg.timestamp &&
                  oldMsg.type === newMsg.type &&
                  oldMsg.content === newMsg.content
                ) {
                  return oldMsg;
                }
              }
            }
            return newMsg;
          });

          if (streamingAtDispatch) smartMerged = stampPendingAssistant(smartMerged, turnAtDispatch);
          smartMerged = preserveLastAssistantIdentity(prev, smartMerged, findLastAssistantIndex);
          smartMerged = preserveLatestMessagesOnShrink(prev, smartMerged, options.currentProviderRef.current);
          return finalizeMessageList(prev, appendOptimisticMessageIfMissing(prev, smartMerged));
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
          streamingContentRef,
          findStreamingAssistantIndex,
          patchAssistantForStreaming,
        );
        patched = preserveLatestMessagesOnShrink(prev, patched, options.currentProviderRef.current);

        const patchedAssistantIdx = findStreamingAssistantIndex(patched);
        if (patchedAssistantIdx >= 0 && patched[patchedAssistantIdx]?.type === 'assistant') {
          const patchedAssistant = patched[patchedAssistantIdx];
          const currentTurnId = streamingTurnIdRef.current;
          // Stale: backend snapshot hasn't caught up — findLastAssistantIndex returns prior turn's assistant
          const isStaleSnapshot = currentTurnId > 0 && patchedAssistant.__turnId !== undefined
            && patchedAssistant.__turnId !== currentTurnId;
          if (!isStaleSnapshot) {
            streamingMessageIndexRef.current = patchedAssistantIdx;
            patched[patchedAssistantIdx] = patchAssistantForStreaming({
              ...patchedAssistant,
              __turnId: currentTurnId,
            });
          }
        }

        // Only skip updates when neither message structure nor non-text raw blocks
        // changed. This keeps pure content_delta traffic cheap, while still
        // re-rendering when the backend injects tool_use/tool_result blocks into
        // an existing assistant message during streaming.
        // FIX: Also check thinking block content changes, as thinking blocks are
        // rendered in collapsible UI and need updates even when tool_use count is stable.
        const hasStructuralChange = patched.length !== prev.length ||
          patched.some((msg, i) => {
            if (i >= prev.length) return true;
            const prevMsg = prev[i];
            if (msg.type !== prevMsg.type || msg.timestamp !== prevMsg.timestamp) {
              return true;
            }
            // For assistant messages during streaming, also check thinking block changes
            if (msg.type === 'assistant' && prevMsg.type === 'assistant') {
              const prevBlocks = extractRawBlocks(prevMsg.raw);
              const newBlocks = extractRawBlocks(msg.raw);
              // Check if thinking block content changed
              const prevThinkingBlocks = prevBlocks.filter(
                (b): b is { type: 'thinking'; thinking?: string } => b?.type === 'thinking'
              );
              const newThinkingBlocks = newBlocks.filter(
                (b): b is { type: 'thinking'; thinking?: string } => b?.type === 'thinking'
              );
              if (prevThinkingBlocks.length !== newThinkingBlocks.length) return true;
              for (let j = 0; j < prevThinkingBlocks.length; j++) {
                const prevThinking = prevThinkingBlocks[j]?.thinking ?? '';
                const newThinking = newThinkingBlocks[j]?.thinking ?? '';
                if (prevThinking !== newThinking) return true;
              }
              // Check total block count change (new tool_use added)
              if (prevBlocks.length !== newBlocks.length) return true;
            }
            return getStructuralRawBlockSignature(msg, extractRawBlocks) !==
              getStructuralRawBlockSignature(prevMsg, extractRawBlocks);
          });
        if (!hasStructuralChange) {
          return prev;
        }

        return finalizeMessageList(prev, patched);
      });
      window.__lastAcceptedMessageCount = backendMessages.length;
      refreshRestoredHistoryIfPending(backendMessages.length);
    } catch (error) {
      console.error('[Frontend] Failed to parse messages:', error);
    }
  };

  const flushPendingUpdateMessages = () => {
    const json = pendingUpdateJson;
    const sequence = pendingUpdateSequence;
    cancelPendingUpdateMessages();
    if (json) processUpdateMessages(json, sequence);
  };

  const processMessageTail = (
    json: string,
    baseIndexArg: string | number,
    sequenceArg?: string | number,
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
      const tail = JSON.parse(json) as ClaudeMessage[];
      if (!Array.isArray(tail)) return;
      if (sequence != null) {
        window.__minAcceptedUpdateSequence = sequence;
      }
      releaseFailedStreamStart(tail);
      window.__seedStreamingReplay?.(tail);

      const streamingAtDispatch = isStreamingRef.current;
      const turnAtDispatch = streamingTurnIdRef.current;

      setMessages((prev) => {
        const prependedCount = getPrependedHistoryMessageCount(prev.length);
        const storedBaseIndex = window.__messageBaseIndex;
        const currentBaseIndex = typeof storedBaseIndex === 'number' && Number.isSafeInteger(storedBaseIndex)
          ? Math.max(0, storedBaseIndex)
          : 0;
        const backendMessageCount = prev.length - prependedCount;
        // A tail cannot bridge a missing prefix in an existing full transcript.
        // Retain it until a complete snapshot arrives; empty pages can start a window.
        const hasFullPrefix = currentBaseIndex === 0 && baseIndex <= backendMessageCount;
        const startsTailWindow = baseIndex > 0
          && (currentBaseIndex > 0 || prev.length === 0);
        if (!hasFullPrefix && !startsTailWindow && baseIndex > 0) {
          return prev;
        }
        const prefixLength = prependedCount + (hasFullPrefix ? baseIndex : 0);
        window.__messageBaseIndex = hasFullPrefix ? 0 : baseIndex;

        // A nonempty reply cannot be a duplicate tool-only tail. Leave
        // optimistic sends, structural changes and deferred end updates to
        // the full reconciliation path.
        if (options.currentProviderRef.current === 'codex' && hasFullPrefix
          && tail.length === 1 && prefixLength === prev.length - 1
          && streamingAtDispatch && isStreamingRef.current && turnAtDispatch > 0
          && streamingTurnIdRef.current === turnAtDispatch) {
          const previous = prev[prefixLength];
          const item = tail[0];
          const id = getRawUuid(item);
          if (id && id === getRawUuid(previous) && !previous.isOptimistic
            && previous.__turnId === turnAtDispatch && isCodexMessageSnapshot(previous)
            && isCodexMessageSnapshot(item) && typeof item.content === 'string' && item.content.trim()) {
            return reviseNativeItem(prev, item, turnAtDispatch);
          }
        }

        let merged = prev.slice(0, prefixLength).concat(tail);
        if (options.currentProviderRef.current === 'codex'
            && isCodexMessageSnapshot(merged[findLastAssistantIndex(merged)])) {
          return acceptNativeSnapshots(prev, merged, streamingAtDispatch, turnAtDispatch);
        }

        merged = appendOptimisticMessageIfMissing(prev, merged);
        if (streamingAtDispatch && !isStreamingRef.current) {
          merged = stampPendingAssistant(merged, turnAtDispatch);
        }
        merged = preserveLastAssistantIdentity(prev, merged, findLastAssistantIndex);
        merged = preserveStreamingAssistantContent(
          prev,
          merged,
          isStreamingRef,
          streamingContentRef,
          findStreamingAssistantIndex,
          patchAssistantForStreaming,
        );

        if (isStreamingRef.current) {
          const assistantIndex = findStreamingAssistantIndex(merged);
          if (assistantIndex >= 0 && merged[assistantIndex]?.type === 'assistant') {
            streamingMessageIndexRef.current = assistantIndex;
            const currentTurnId = streamingTurnIdRef.current;
            if (currentTurnId > 0 && merged[assistantIndex].__turnId !== currentTurnId) {
              merged[assistantIndex] = patchAssistantForStreaming({
                ...merged[assistantIndex],
                __turnId: currentTurnId,
              });
            }
          }
        }

        merged = reconstructTurnMetadata(
          merged,
          { skipTrailingTurn: isStreamingRef.current },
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
        const timerId = setTimeout(() => {
          pendingUpdateTimer = null;
          window.__pendingUpdateTimer = null;
          const latestJson = pendingUpdateJson;
          const latestSequence = pendingUpdateSequence;
          pendingUpdateJson = null;
          pendingUpdateSequence = null;
          window.__pendingUpdateJson = null;
          window.__pendingUpdateSequence = null;
          // A session transition may have begun while this update was buffered.
          // processUpdateMessages re-checks the transition guard and stashes
          // when needed; do not drop the payload entirely.
          if (latestJson) {
            processUpdateMessages(latestJson, latestSequence);
          }
          window.__flushDeferredStreamingRenders?.();
        }, 16);
        pendingUpdateTimer = timerId as unknown as number;
        window.__pendingUpdateTimer = timerId as unknown as number;
      }
      return;
    }

    processUpdateMessages(json, sequence);
  };

  window.updateMessageTail = processMessageTail;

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
    advanceTranscriptIdentity();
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
    if (pendingUpdateTimer !== null) {
      clearTimeout(pendingUpdateTimer);
      pendingUpdateTimer = null;
      pendingUpdateJson = null;
      pendingUpdateSequence = null;
      window.__pendingUpdateTimer = null;
      window.__pendingUpdateJson = null;
      window.__pendingUpdateSequence = null;
    }
    window.__deniedToolIds?.clear();
    window.__codexHistoryPageInfo = undefined;
    window.__claudeHistoryPageInfo = undefined;
    for (const pending of pendingCodexHistoryPages.values()) {
      clearTimeout(pending.timeoutId);
    }
    pendingCodexHistoryPages.clear();
    window.__prependedHistoryMessageCount = 0;
    window.__messageBaseIndex = 0;
    window.__lastAcceptedMessageCount = undefined;
    window.__pendingHistoryRefreshMessageCount = undefined;
    window.__historySurfaceRefreshEpoch = (window.__historySurfaceRefreshEpoch ?? 0) + 1;
    window.__resetActiveInterTurnId?.();
    seenInterTurnRecords.clear();
    deferredInterTurnOutput.length = 0;
    if (!committedTransition) resetTransientUiState();
    closeContextUsageDialog();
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

  window.beginCodexHistoryPage = (json: string) => {
    try {
      const info = JSON.parse(json) as {
        pageId?: string;
        sessionId?: string;
        mode?: 'replace' | 'prepend';
        transitionToken?: string;
      };
      if (!isCurrentCodexPage(info)) return;
      if (!info.pageId || !info.sessionId || (info.mode !== 'replace' && info.mode !== 'prepend')) {
        failCodexHistoryPage(info.pageId, 'Invalid Codex history page metadata');
        return;
      }
      // A duplicate start must not discard received chunks or leave two timers.
      if (pendingCodexHistoryPages.has(info.pageId)) return;
      pendingCodexHistoryPages.set(info.pageId, {
        sessionId: info.sessionId,
        mode: info.mode,
        transitionToken: info.transitionToken,
        turnAtStart: turnIdCounterRef.current,
        sequenceAtStart: window.__minAcceptedUpdateSequence ?? 0,
        batches: [],
        chunks: new Map(),
        timeoutId: setTimeout(() => {
          failCodexHistoryPage(info.pageId, 'Timed out while loading the Codex history page');
        }, 30_000),
      });
    } catch (error) {
      console.error('[Frontend] Failed to begin Codex history page:', error);
      failCodexHistoryPage(undefined, 'Failed to initialize the Codex history page');
    }
  };

  window.appendCodexHistoryPageBatch = (pageId: string, json: string) => {
    const pending = pendingCodexHistoryPages.get(pageId);
    if (!pending) return;
    try {
      const batch = JSON.parse(json) as ClaudeMessage[];
      if (Array.isArray(batch) && batch.length > 0) {
        pending.batches.push(batch);
      }
    } catch (error) {
      console.error('[Frontend] Failed to parse Codex history page batch:', error);
      failCodexHistoryPage(pageId, 'Failed to parse the Codex history page');
    }
  };

  window.appendCodexHistoryPageChunk = (pageId, chunk, transferId, isFinal) => {
    const pending = pendingCodexHistoryPages.get(pageId);
    if (!pending || !transferId) return;
    const chunks = pending.chunks.get(transferId) ?? [];
    chunks.push(chunk);
    if (!isTruthy(isFinal)) {
      pending.chunks.set(transferId, chunks);
      return;
    }
    pending.chunks.delete(transferId);
    window.appendCodexHistoryPageBatch?.(pageId, chunks.join(''));
  };

  window.completeCodexHistoryPage = (json: string) => {
    try {
      const info = JSON.parse(json) as CodexHistoryPageInfo;
      const pending = pendingCodexHistoryPages.get(info.pageId);
      if (!pending || pending.sessionId !== info.sessionId) return;
      if (!isCurrentCodexPage(pending) || pending.transitionToken !== info.transitionToken
        || currentSessionIdRef.current !== info.sessionId) {
        clearTimeout(pending.timeoutId);
        pendingCodexHistoryPages.delete(info.pageId);
        return;
      }
      const currentPageInfo = window.__codexHistoryPageInfo;
      // Prepends merge into the current transcript. A replacement would
      // discard a turn or live update received while this page was in flight.
      if (pending.mode === 'replace' && (turnIdCounterRef.current !== pending.turnAtStart
        || (window.__minAcceptedUpdateSequence ?? 0) > pending.sequenceAtStart
        || (info.cursorReset && (isStreamingRef.current || window.__pendingStreamClientMessageId)))) {
        failCodexHistoryPage(info.pageId, 'Codex history changed while loading; please retry');
        return;
      }
      if (pending.mode === 'prepend'
        && (!currentPageInfo
          || currentPageInfo.sessionId !== info.sessionId
          || (info.source === 'native'
            ? currentPageInfo.source !== 'native' || JSON.stringify(info.requestCursor) !== JSON.stringify(currentPageInfo.cursor)
            : info.toTurn !== currentPageInfo.fromTurn))) {
        failCodexHistoryPage(info.pageId, 'Codex history changed while loading; please retry');
        return;
      }

      const pageMessages = pending.batches.flat();
      if (pending.chunks.size > 0 || (info.loadedMessageCount != null && pageMessages.length !== info.loadedMessageCount)) {
        failCodexHistoryPage(info.pageId, 'Incomplete Codex history page. Please retry.');
        return;
      }
      clearTimeout(pending.timeoutId);
      pendingCodexHistoryPages.delete(info.pageId);
      const container = messagesContainerRef.current;
      const oldScrollHeight = container?.scrollHeight ?? 0;
      const oldScrollTop = container?.scrollTop ?? 0;
      const storedPrependedCount = window.__prependedHistoryMessageCount;
      const prependedCount = typeof storedPrependedCount === 'number'
        && Number.isSafeInteger(storedPrependedCount)
        && storedPrependedCount >= 0
        ? storedPrependedCount
        : 0;
      const streamingIndexBeforePage = streamingMessageIndexRef.current;
      if (pending.mode === 'replace') window.__messageBaseIndex = 0;
      setMessages((prev) => {
        const next = pending.mode === 'replace'
          ? appendOptimisticMessageIfMissing(prev, pageMessages)
          : mergeCodexHistory(pageMessages, prev);
        const added = pending.mode === 'prepend' ? next.length - prev.length : 0;
        window.__prependedHistoryMessageCount = pending.mode === 'replace' ? 0 : prependedCount + added;
        if (pending.mode === 'prepend' && isStreamingRef.current && streamingMessageIndexRef.current >= 0) {
          streamingMessageIndexRef.current = streamingIndexBeforePage + added;
        }
        return next;
      });

      window.__codexHistoryPageInfo = info;
      if (info.sessionTitle) setRestoredSessionTitle({ sessionId: info.sessionId, title: info.sessionTitle });
      window.dispatchEvent(new CustomEvent<CodexHistoryPageInfo>('codex-history-page-info', {
        detail: info,
      }));

      if (pending.mode === 'prepend' && container) {
        requestAnimationFrame(() => {
          if (messagesContainerRef.current !== container || currentSessionIdRef.current !== info.sessionId
            || options.currentProviderRef.current !== 'codex') return;
          container.scrollTop = oldScrollTop + container.scrollHeight - oldScrollHeight;
        });
      }
    } catch (error) {
      console.error('[Frontend] Failed to complete Codex history page:', error);
      failCodexHistoryPage(undefined, 'Failed to complete the Codex history page');
    }
  };

  const onHistoryPageError = (provider: 'codex' | 'claude') => (json: string) => {
    if (options.currentProviderRef.current !== provider) return;
    const name = provider === 'codex' ? 'Codex' : 'Claude';
    try {
      const error = JSON.parse(json) as { sessionId?: string; message?: string };
      if (error.sessionId && currentSessionIdRef.current !== error.sessionId) return;
      window.dispatchEvent(new CustomEvent(`${provider}-history-page-error`, { detail: error }));
      addToast(error.message || `Failed to load earlier ${name} history`, 'error');
    } catch (parseError) {
      console.error(`[Frontend] Failed to parse ${name} history page error:`, parseError);
    }
  };
  window.codexHistoryPageError = onHistoryPageError('codex');
  window.claudeHistoryPageError = onHistoryPageError('claude');

  window.codexHistoryFullyLoaded = (sessionId: string) => {
    const info = window.__codexHistoryPageInfo;
    if (!info || info.sessionId !== sessionId) return;
    const complete = { ...info, hasMore: false, cursor: null };
    window.__codexHistoryPageInfo = complete;
    window.dispatchEvent(new CustomEvent<CodexHistoryPageInfo>('codex-history-page-info', { detail: complete }));
  };

  // Claude history pagination callbacks
  window.claudeHistoryPageInfo = (json: string) => {
    try {
      const info = JSON.parse(json) as CodexHistoryPageInfo;
      // The page's CLI-derived title keeps the session header stable even when
      // the loaded span does not include the session's first prompt. It is
      // stored ahead of the session guard because the guard only protects the
      // on-screen pagination state: during a Java-driven auto-restore the page
      // info can beat the setSessionId that the ready replay pushes, and a
      // title dropped here would never be re-sent. The entry is keyed by
      // session and re-validated at read time, so storing it early is safe.
      // Same-content no-op keeps the context value stable across earlier-page
      // loads, sparing every SessionContext consumer a re-render.
      const { sessionId, sessionTitle } = info;
      if (sessionTitle) {
        setRestoredSessionTitle(prev => (
          prev && prev.sessionId === sessionId && prev.title === sessionTitle
            ? prev
            : { sessionId, title: sessionTitle }
        ));
      }
      if (currentSessionIdRef.current !== info.sessionId) return;
      // Cache so a MessageList that mounts after this callback (e.g. provider
      // switch remount) can still restore the pagination state.
      // The Java bridge sends a slimmer payload than the codex one; fill the
      // CodexHistoryPageInfo fields it lacks so both caches share one shape.
      window.__claudeHistoryPageInfo = {
        pageId: '',
        sessionId: info.sessionId,
        mode: info.cursorReset ? 'replace' : 'prepend',
        fromTurn: info.fromTurn,
        toTurn: info.fromTurn,
        totalTurns: info.totalTurns,
        hasMore: info.hasMore,
        loadedMessageCount: 0,
        cursorReset: info.cursorReset,
      };
      window.dispatchEvent(new CustomEvent<CodexHistoryPageInfo>('claude-history-page-info', {
        detail: info,
      }));
    } catch (error) {
      console.error('[Frontend] Failed to parse Claude history page info:', error);
    }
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
      orphanIds = collectUnresolvedToolUseIds(prev, 'all');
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

  // Inter-turn rows forwarded by the ai-bridge perpetual reader for a
  // background follow-up turn (a completed run_in_background task triggered a
  // CLI turn while no user turn was active). Two shapes arrive:
  //  - assistant bodies: the AI's analysis of the finished task;
  //  - user rows carrying tool_result blocks: they settle tool cards whose
  //    tool_use the assistant emitted moments earlier. Without them the card
  //    spins until a reload (findToolResult never finds a match).
  // The [MESSAGE] stream cannot carry either (no active turn), so append them
  // live instead of waiting for the best-effort session_updated reload.
  //
  // Guard chain (mirrors addUserMessage / task_event):
  //  - drop during session transitions;
  //  - drop when the event's sessionId is not the displayed session (Java
  //    already guards this; the frontend re-check is a cheap second line
  //    because a body append is visible pollution, unlike a keyed task card);
  //  - drop payloads already present (uuid match) so a replayed event or a
  //    duplicate delivery converges to one row.
  //
  // The __turnId tag is load-bearing: preserveLatestMessagesOnShrink keeps a
  // tail assistant only when it carries isStreaming or __turnId, so without
  // the tag a stale reload snapshot (generated before the JSONL append)
  // would silently drop this message — the very loss this callback fixes.
  // It also stops mergeConsecutiveAssistantMessages from folding the
  // follow-up report into the previous turn's bubble.
  const applyInterTurnMessage = (json: string) => {
    try {
      if (window.__sessionTransitioning || options.currentProviderRef.current !== 'claude') return;
      const payload = JSON.parse(json) as { sessionId?: unknown; message?: unknown };
      if (typeof payload.sessionId !== 'string' || payload.sessionId !== currentSessionIdRef.current) return;
      const raw = payload.message as ClaudeRawMessage | undefined;
      if (!raw || typeof raw !== 'object') return;
      const rawType = (raw as { type?: unknown }).type;
      const endsFollowUp = rawType === 'assistant' && raw.message?.stop_reason === 'end_turn';
      let hasRenderableBlocks = hasRenderableInterTurnBlock(raw);

      // User rows must never render as a bubble. MessageParser labels a
      // tool_result-only user row "[tool_result]" and the list filters that
      // exact text out, so reusing the label keeps the live path and the
      // history path identical.
      let content: string;
      if (rawType === 'user') {
        if (!hasInterTurnToolResult(raw)) return;
        content = '[tool_result]';
      } else if (rawType === 'assistant') {
        content = extractInterTurnText(raw);
        // The CLI's "no response needed" placeholder is filtered out of history
        // (MessageParser), so it must not enter the live list either.
        if (content.trim() === 'No response requested.') {
          hasRenderableBlocks = false;
          if (!endsFollowUp) return;
        }
        // A metadata-only terminal record still closes the existing follow-up.
        if (!hasRenderableBlocks && !endsFollowUp) return;
      } else {
        return;
      }

      const appended: ClaudeMessage = {
        type: rawType as ClaudeMessage['type'],
        content,
        raw,
        timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : new Date().toISOString(),
      };
      if (interTurnSessionId !== payload.sessionId) {
        interTurnSessionId = payload.sessionId;
        seenInterTurnRecords.clear();
      }
      const appendedUuid = getRawUuid(appended);
      if (appendedUuid) {
        if (seenInterTurnRecords.has(appendedUuid)) return;
        seenInterTurnRecords.add(appendedUuid);
      }
      // Read the viewport anchor before mutating: a background report must not
      // yank a user who is reading earlier history back to the bottom.
      const shouldScroll = isUserAtBottomRef.current;
      // Reserve IDs outside the updater; unused IDs are harmless. Tail recovery
      // happens inside the pure updater, including when React batches deliveries.
      const fallbackTurnId = rawType === 'assistant' ? ++turnIdCounterRef.current : 0;
      const minimumTurnId = minimumInterTurnId;
      setMessages((prev) => {
        // The exact same SDK record forwarded twice: nothing new to fold.
        if (appendedUuid && prev.some((message) => getRawUuid(message) === appendedUuid)) {
          return prev;
        }
        if (rawType === 'user') {
          return [...prev, appended];
        }
        // Increments sharing one message.id are blocks of a single answer, so
        // fold them into the bubble already on screen (see mergeInterTurnRaw).
        const msgId = (raw.message as { id?: unknown } | undefined)?.id;
        if (typeof msgId === 'string' && msgId) {
          const index = prev.findIndex((message) => {
            const messageRaw = message.raw;
            if (!messageRaw || typeof messageRaw !== 'object') return false;
            const id = (messageRaw as { message?: { id?: unknown } }).message?.id;
            return typeof id === 'string' && id === msgId;
          });
          if (index >= 0) {
            const existing = prev[index];
            const existingRaw = typeof existing.raw === 'object' && existing.raw
              ? existing.raw as ClaudeRawMessage
              : {};
            const mergedRaw = mergeInterTurnRaw(existingRaw, hasRenderableBlocks
              ? raw : { ...raw, message: { ...raw.message, content: [] } });
            const next = [...prev];
            next[index] = { ...existing, raw: mergedRaw, content: extractInterTurnText(mergedRaw) };
            return next;
          }
        }
        const trailingTurnId = findTrailingInterTurnId(prev);
        const activeTurnId = trailingTurnId !== null && trailingTurnId >= minimumTurnId ? trailingTurnId : null;
        if (!hasRenderableBlocks) {
          if (!endsFollowUp || activeTurnId === null) return prev;
          // Close the current follow-up without adding an empty assistant row.
          let index = prev.length - 1;
          while (prev[index].type !== 'assistant' || prev[index].__turnId !== activeTurnId) index -= 1;
          const existing = prev[index];
          const existingRaw = typeof existing.raw === 'object' && existing.raw ? existing.raw : {};
          const next = [...prev];
          next[index] = { ...existing,
            raw: { ...existingRaw, message: { ...existingRaw.message, stop_reason: 'end_turn' } } };
          return next;
        }
        const turnId = activeTurnId ?? fallbackTurnId;
        return [...prev, { ...appended, __turnId: turnId, __interTurn: true }];
      });
      if (shouldScroll) {
        requestAnimationFrame(() => {
          if (messagesContainerRef.current) {
            messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
          }
        });
      }
    } catch {
      // Ignore malformed payloads; the session_updated reload still recovers the content.
    }
  };
  window.onInterTurnMessage = (json) => afterForegroundStream(() => applyInterTurnMessage(json));

  return flushDeferredInterTurnOutput;
}
