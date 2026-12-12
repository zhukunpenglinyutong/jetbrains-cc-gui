/**
 * streamingCallbacks.ts
 *
 * Registers window bridge callbacks for streaming:
 * onStreamStart, onContentDelta, onThinkingDelta, onStreamEnd, onBlockReset,
 * onStreamingHeartbeat, onPermissionDenied, plus __flushDeferredStreamingRenders
 * (called after a pending structural snapshot is applied to resume delta rendering).
 */

import { startTransition } from 'react';
import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage, ClaudeRawMessage } from '../../../types';
import { sendBridgeEvent } from '../../../utils/bridge';
import { isCompactBoundaryMessage } from '../../../utils/messageUtils';
import {
  clearPendingStreamStart,
  isPendingStreamStartActive,
  scheduleLoadingResyncAfterImmunity,
} from '../../../utils/streamLifecycle';
import { isSessionTransitionPreparing } from '../../../utils/sessionTransitionState';
import { THROTTLE_INTERVAL } from '../../useStreamingMessages';
import { parseSequence } from '../parseSequence';
import { chooseEndedStreamingContent, ensureRawTextCovers, getStreamEndHandlingMode, getRawUuid, isCodexMessageSnapshot, mergeRawBlocksForFinalization } from '../messageSync';
import type { SteerFoldedInfo } from './steerCallbacks';
import { getSteerIdOf } from './steerCallbacks';

/**
 * Renderer for a folded steer, bound when `registerStreamingCallbacks` runs.
 * A module-level binding keeps the transcript side of the fold here while
 * `registerSteerCallbacks` (which owns receipts) calls it through this export.
 */
let steerFoldRenderer: ((info: SteerFoldedInfo) => void) | null = null;

/**
 * Render a steer the CLI folded into the live turn.
 *
 * A fold between tool rounds starts a new assistant segment; a fold settled
 * from the turn result (`atResult`) has no segment after it and must not open
 * a placeholder that nothing would ever fill (R1-4). No-op until the streaming
 * callbacks are registered.
 */
export function handleSteerFolded(info: SteerFoldedInfo): void {
  steerFoldRenderer?.(info);
}

/**
 * Pour every tool_use_id carried by tool_result blocks inside one message's raw
 * into the supplied accumulator.
 *
 * Writing into a caller-provided Set (instead of returning a fresh one) lets
 * {@link collectUnresolvedToolUseIds} fold every message into a single pass
 * without per-message intermediate allocations. A no-op when the message has
 * no usable raw or no tool_result blocks.
 */
const harvestToolResultIdsInto = (
  message: ClaudeMessage | undefined,
  target: Set<string>,
): void => {
  if (!message?.raw) return;
  const rawObj = typeof message.raw === 'string' ? JSON.parse(message.raw) : message.raw;
  const content = rawObj?.content ?? rawObj?.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content as Array<{ type?: string; tool_use_id?: string }>) {
    if (block?.type === 'tool_result' && block.tool_use_id) {
      target.add(block.tool_use_id);
    }
  }
};

/**
 * Scans assistant messages containing tool_use blocks and returns IDs that have
 * no matching tool_result anywhere in the conversation.
 *
 * scope: 'lastTurn'  — only inspect the most recent assistant tool_use group and
 *                       every consecutive user message trailing it (default;
 *                       used by onPermissionDenied + onStreamEnd, where only the
 *                       active turn can have stragglers). The trailing sweep
 *                       stops at the first non-user message so results from a
 *                       later turn never leak into this turn's resolution set.
 * scope: 'all'       — collect every tool_use ID across the whole message list
 *                       and check against every tool_result block anywhere.
 *                       Required by historyLoadComplete because a replayed
 *                       Codex session may contain multiple aborted turns whose
 *                       missing results would otherwise be invisible to the
 *                       lastTurn heuristic.
 *
 * Without this, tool blocks like BashToolGroupBlock keep rendering pending
 * spinners forever because parseBashItem treats `result == null` as "still
 * running".
 */
export function collectUnresolvedToolUseIds(
  messages: ClaudeMessage[],
  scope: 'lastTurn' | 'all' = 'lastTurn',
): string[] {
  const idsToAdd: string[] = [];
  try {
    if (scope === 'all') {
      // Pass 1: gather every tool_result id present anywhere in the conversation.
      const resolvedIds = new Set<string>();
      for (const msg of messages) {
        harvestToolResultIdsInto(msg, resolvedIds);
      }
      // Pass 2: flag every assistant tool_use without a matching result.
      for (const msg of messages) {
        if (msg.type !== 'assistant' || !msg.raw) continue;
        const rawObj = typeof msg.raw === 'string' ? JSON.parse(msg.raw) : msg.raw;
        const content = rawObj?.content ?? rawObj?.message?.content;
        if (!Array.isArray(content)) continue;
        for (const block of content as Array<{ type?: string; id?: string; name?: string }>) {
          if (block?.type === 'tool_use' && block.id
              && block.name !== 'codex_user_input'
              && !resolvedIds.has(block.id)
              && !window.__deniedToolIds?.has(block.id)) {
            idsToAdd.push(block.id);
          }
        }
      }
      return idsToAdd;
    }

    // scope === 'lastTurn'
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.type !== 'assistant' || !msg.raw) continue;
      const rawObj = typeof msg.raw === 'string' ? JSON.parse(msg.raw) : msg.raw;
      const content = rawObj.content || rawObj.message?.content;
      if (!Array.isArray(content)) continue;

      const toolUses = content.filter(
        (block: { type?: string; id?: string }) =>
          block.type === 'tool_use' && block.id,
      ) as Array<{ type: string; id: string; name?: string }>;
      if (toolUses.length === 0) continue;

      // Collect tool_result ids from EVERY user message trailing this assistant,
      // not just messages[i + 1]. The backend (ClaudeMessageHandler.handleToolResult)
      // emits one user message per tool_result, so N parallel tool_use fan out into
      // N consecutive user messages. Stopping at the first result message would
      // strand the remaining tool_use ids and mark them as interrupted (red badge)
      // even though their results are present further down the list. The sweep
      // halts at the first non-user message (e.g. the next assistant) so results
      // belonging to a later turn never leak into this turn's resolution set.
      const existingResultIds = new Set<string>();
      for (let j = i + 1; j < messages.length; j++) {
        const follower = messages[j];
        if (follower?.type !== 'user') break;
        harvestToolResultIdsInto(follower, existingResultIds);
      }

      for (const tu of toolUses) {
        if (tu.name !== 'codex_user_input' && !existingResultIds.has(tu.id) && !window.__deniedToolIds?.has(tu.id)) {
          idsToAdd.push(tu.id);
        }
      }
      break;
    }
  } catch (e) {
    console.error('[Frontend] Error in collectUnresolvedToolUseIds:', e);
  }
  return idsToAdd;
}

/**
 * Timeout (ms) for detecting a stalled stream.  If no content/thinking delta
 * arrives for this duration while isStreamingRef is still true, the frontend
 * auto-recovers by forcing the stream-end cleanup.  This guards against the
 * backend onStreamEnd signal being silently dropped by JCEF.
 *
 * Set to 60s to avoid false positives during long tool execution phases
 * (e.g., command execution, file operations) where no content deltas arrive
 * but the backend is still actively processing. The backend heartbeat keeps
 * __lastStreamActivityAt bumped without requiring another message snapshot.
 */
const STREAM_STALL_TIMEOUT_MS = 60_000;
const STREAM_STALL_CHECK_INTERVAL_MS = 5_000;

/**
 * Whether a streaming assistant bubble has any renderable content yet.
 * An empty bubble (no text, no raw blocks) is an unfilled placeholder that can
 * be safely reused for a new turn instead of being left behind as a ghost.
 */
function streamingBubbleHasContent(message: ClaudeMessage): boolean {
  if (typeof message.content === 'string' && message.content.trim().length > 0) {
    return true;
  }
  const raw = message.raw;
  if (raw && typeof raw === 'object') {
    const content = (raw as { message?: { content?: unknown }; content?: unknown }).message?.content
      ?? (raw as { content?: unknown }).content;
    if (Array.isArray(content) && content.length > 0) return true;
  }
  return false;
}

/** UUIDs distinguish existing backend rows from local placeholders. */
type MessageIdentity = 'same' | 'conflict' | 'unknown';

function compareMessageIdentity(
  candidate: ClaudeMessage | undefined,
  incoming: ClaudeMessage,
): MessageIdentity {
  const candidateUuid = candidate ? getRawUuid(candidate) : undefined;
  const incomingUuid = getRawUuid(incoming);
  if (!candidateUuid || !incomingUuid) return 'unknown';
  return candidateUuid === incomingUuid ? 'same' : 'conflict';
}

export function registerStreamingCallbacks(options: UseWindowCallbacksOptions, flushDeferredInterTurnOutput?: () => void): void {
  const {
    setMessages,
    setStreamingActive,
    setLoading,
    setLoadingStartTime,
    setIsThinking,
    setExpandedThinking,
    streamingContentRef,
    streamingThinkingRef,
    isStreamingRef,
    useBackendStreamingRenderRef,
    autoExpandedThinkingKeysRef,
    streamingMessageIndexRef,
    streamingTurnIdRef,
    turnIdCounterRef,
    recordStreamingBlockReset,
    clearStreamingBlockResets,
    lastContentUpdateRef,
    contentUpdateTimeoutRef,
    lastThinkingUpdateRef,
    thinkingUpdateTimeoutRef,
    getOrCreateStreamingAssistantIndex,
    findLastAssistantIndex,
    patchAssistantForStreaming,
  } = options;

  // ── Steer fold rendering ──
  // A steer the CLI folded into the live turn (see steerCallbacks.ts). The
  // optimistic bubble is already in the transcript; this only clears its
  // pending marker and, between tool rounds, opens the segment that follows.
  steerFoldRenderer = (info: SteerFoldedInfo) => {
    if (window.__sessionTransitioning) return;
    const { steerId, atResult } = info;
    // Segment 1 is complete at the fold; later deltas belong to a new bubble.
    if (!atResult) {
      const nextTurnId = turnIdCounterRef.current + 1;
      turnIdCounterRef.current = nextTurnId;
      streamingTurnIdRef.current = nextTurnId;
      streamingContentRef.current = '';
      streamingThinkingRef.current = '';
      clearStreamingBlockResets?.();
      // Same bookkeeping as onBlockReset: a fold is a block boundary, so the
      // throttle timers and collapse keys must start clean for the new segment.
      if (contentUpdateTimeoutRef.current != null) {
        clearTimeout(contentUpdateTimeoutRef.current);
        contentUpdateTimeoutRef.current = null;
      }
      if (thinkingUpdateTimeoutRef.current != null) {
        clearTimeout(thinkingUpdateTimeoutRef.current);
        thinkingUpdateTimeoutRef.current = null;
      }
      lastContentUpdateRef.current = 0;
      lastThinkingUpdateRef.current = 0;
      autoExpandedThinkingKeysRef.current.clear();
    }
    setMessages((prev) => {
      const settled = prev.map((message) => (
        getSteerIdOf(message) === steerId
          && (message.steerPending === true || message.steerUnconfirmed === true)
          // A real fold is the confirmation: clear the neutral backstop flag.
          ? { ...message, steerPending: false, steerUnconfirmed: false, isOptimistic: false }
          : message
      ));
      if (atResult) {
        // A result-time fold lands after the final answer: no segment follows,
        // so opening a placeholder would leave a bubble no delta ever fills.
        return settled;
      }
      const withoutStaleStreaming = settled.map((message) => (
        message.type === 'assistant' && message.isStreaming
          ? { ...message, isStreaming: false }
          : message
      ));
      const placeholder: ClaudeMessage = {
        type: 'assistant',
        content: '',
        isStreaming: true,
        __turnId: streamingTurnIdRef.current,
        timestamp: new Date().toISOString(),
      };
      // The placeholder must sit directly after the steer bubble it answers.
      // Appending it to the end let Java's next update merge the post-fold text
      // into the earlier assistant row, so the steer ended up BELOW its own
      // reply (review round 2, item 5).
      const steerIndex = withoutStaleStreaming.findIndex(
        (message) => getSteerIdOf(message) === steerId,
      );
      const next = steerIndex >= 0
        ? [
          ...withoutStaleStreaming.slice(0, steerIndex + 1),
          placeholder,
          ...withoutStaleStreaming.slice(steerIndex + 1),
        ]
        : [...withoutStaleStreaming, placeholder];
      streamingMessageIndexRef.current = steerIndex >= 0 ? steerIndex + 1 : next.length - 1;
      return next;
    });
  };

  // ── Stream stall watchdog ──
  // Tracks the last time we received any streaming activity (delta or
  // updateMessages during streaming).  A periodic check auto-recovers
  // if the backend's onStreamEnd signal was silently lost.
  // Exposed on window so messageCallbacks can also bump this on updateMessages.
  //
  // The interval handle is stored on `window` so that if registerStreamingCallbacks
  // is called again (e.g., HMR, parent re-render), the previous interval is
  // cleared first — preventing multiple watchdogs from running simultaneously.
  if (window.__stallWatchdogInterval != null) {
    clearInterval(window.__stallWatchdogInterval);
    window.__stallWatchdogInterval = null;
  }
  window.__lastStreamActivityAt = 0;

  const clearStallWatchdog = () => {
    if (window.__stallWatchdogInterval != null) {
      clearInterval(window.__stallWatchdogInterval);
      window.__stallWatchdogInterval = null;
    }
  };

  const startStallWatchdog = () => {
    clearStallWatchdog();
    window.__lastStreamActivityAt = Date.now();
    window.__stallWatchdogInterval = setInterval(() => {
      if (!isStreamingRef.current) {
        clearStallWatchdog();
        return;
      }
      const elapsed = Date.now() - (window.__lastStreamActivityAt ?? 0);
      if (elapsed >= STREAM_STALL_TIMEOUT_MS) {
        console.warn(
          `[StreamWatchdog] Stream stalled for ${elapsed}ms — forcing stream-end recovery`,
        );
        clearStallWatchdog();
        // Trigger the same cleanup as onStreamEnd
        if (typeof window.onStreamEnd === 'function') {
          window.onStreamEnd();
        }
      }
    }, STREAM_STALL_CHECK_INTERVAL_MS);
  };

  window.onStreamStart = (mode?: string | boolean) => {
    if (window.__sessionTransitioning) return;
    // The dispatched turn now owns the loading state — late cleanup echoes
    // from a previously interrupted turn must no longer be suppressed.
    clearPendingStreamStart();
    const isReplayStart = mode === 'replay' || mode === true;
    // Clear any stale pending updateMessages from previous turn.
    // This prevents onStreamEnd from using outdated snapshot data.
    if (typeof window.__cancelPendingUpdateMessages === 'function') {
      window.__cancelPendingUpdateMessages();
    }
    // Explicit null in case the timer already executed (clearing
    // __pendingUpdateTimer) but __pendingUpdateJson was not yet cleared by its
    // callback.
    window.__pendingUpdateJson = null;
    // Clear the previous stream-ended marker when a new turn starts
    window.__lastStreamEndedTurnId = undefined;
    window.__lastStreamEndedAt = undefined;
    // Clear idempotency guard for the new turn
    window.__streamEndProcessedTurnId = undefined;
    // Record turn start time for duration calculation in onStreamEnd. A replay into a page that is
    // still streaming (remote reconnect) continues the same turn, so keep its original start.
    if (!(isReplayStart && isStreamingRef.current && window.__turnStartedAt)) {
      window.__turnStartedAt = Date.now();
    }
    window.__streamingDeltaRenderDeferred = false;
    streamingContentRef.current = '';
    streamingThinkingRef.current = '';
    clearStreamingBlockResets?.();
    isStreamingRef.current = true;
    startStallWatchdog();
    useBackendStreamingRenderRef.current = false;
    autoExpandedThinkingKeysRef.current.clear();
    setStreamingActive(true);

    // FIX: Always reset streamingMessageIndexRef regardless of backend streaming mode
    streamingMessageIndexRef.current = -1;
    window.__resetActiveInterTurnId?.();
    turnIdCounterRef.current += 1;
    streamingTurnIdRef.current = turnIdCounterRef.current;
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (isReplayStart && last?.type === 'assistant') {
        streamingMessageIndexRef.current = prev.length - 1;
        const updated = [...prev];
        updated[prev.length - 1] = {
          ...updated[prev.length - 1],
          isStreaming: true,
          __turnId: streamingTurnIdRef.current,
        };
        return updated;
      }
      // If the last streaming assistant belongs to an OLDER turn, its onStreamEnd
      // was likely dropped (e.g., JCEF async chain breakage). Handle it so new
      // deltas land on a fresh bubble rather than appending to the previous
      // turn's message. This must stay BELOW the replay branch: a replay start
      // reuses the last assistant bubble, and finalizing it here instead would
      // strand the replayed turn's earlier content in a duplicate bubble.
      if (last?.type === 'assistant' && last?.isStreaming) {
        const lastTurnId = (last as { __turnId?: number }).__turnId;
        const currentTurnId = streamingTurnIdRef.current;
        if (typeof lastTurnId === 'number' && lastTurnId > 0 && lastTurnId < currentTurnId) {
          // An EMPTY older streaming bubble is an unfilled placeholder — a
          // duplicate/redundant STREAM_START, or a start that produced no deltas
          // before the next one. Reuse it for this turn instead of finalizing it
          // and appending a second bubble, which would leave a blank ghost behind
          // (and, once the real content lands, read as a duplicated response).
          if (!streamingBubbleHasContent(last)) {
            const reused = [...prev];
            reused[prev.length - 1] = {
              ...last,
              content: '',
              isStreaming: true,
              timestamp: new Date().toISOString(),
              __turnId: currentTurnId,
            };
            streamingMessageIndexRef.current = prev.length - 1;
            return reused;
          }
          // A non-empty older bubble carries real content from a turn whose
          // stream-end was lost — finalize it and open a fresh bubble.
          const finalized = [...prev];
          finalized[prev.length - 1] = { ...last, isStreaming: false };
          streamingMessageIndexRef.current = finalized.length;
          return [
            ...finalized,
            {
              type: 'assistant',
              content: '',
              isStreaming: true,
              timestamp: new Date().toISOString(),
              __turnId: currentTurnId,
            },
          ];
        }
      }
      streamingMessageIndexRef.current = prev.length;
      return [
        ...prev,
        {
          type: 'assistant',
          content: '',
          isStreaming: true,
          timestamp: new Date().toISOString(),
          __turnId: streamingTurnIdRef.current,
        },
      ];
    });
  };

  // Timer-scheduled streaming update: a 16ms tick gated by THROTTLE_INTERVAL
  // throttling, mirroring the timer-based scheduling of the updateMessages
  // batching path. setTimeout is used instead of requestAnimationFrame because
  // rAF is paint-cycle gated: in a deprioritized JCEF paint state Chromium
  // defers rAF callbacks indefinitely, so deltas would pile up unrendered
  // until a structural snapshot forces a paint (same root cause the
  // updateMessages batching fixed).
  // Factory that creates a throttled scheduler bound to a specific timeoutRef +
  // lastUpdateRef pair.  patchAssistantForStreaming reads streamingContentRef /
  // streamingThinkingRef from the hook closure, so the factory only needs to
  // know which ref pair to guard against double-scheduling.
  const createStreamingRenderScheduler = (
    timeoutRef: React.MutableRefObject<number | null>,
    lastUpdateRef: React.MutableRefObject<number>,
  ) => {
    const scheduleRender = (): void => {
      if (timeoutRef.current != null) return;
      timeoutRef.current = setTimeout(() => {
        timeoutRef.current = null;
        const now = Date.now();
        const elapsed = now - lastUpdateRef.current;
        if (elapsed < THROTTLE_INTERVAL) {
          scheduleRender(); // too soon — retry after another tick
          return;
        }
        lastUpdateRef.current = now;
        startTransition(() => {
          setMessages((prev) => {
            const newMessages = [...prev];
            let idx: number;
            if (useBackendStreamingRenderRef.current) {
              idx = streamingMessageIndexRef.current;
              if (idx < 0) return prev;
            } else {
              idx = getOrCreateStreamingAssistantIndex(newMessages);
            }
            if (idx >= 0 && newMessages[idx]?.type === 'assistant') {
              newMessages[idx] = patchAssistantForStreaming({
                ...newMessages[idx],
                isStreaming: true,
              });
            }
            return newMessages;
          });
        });
      }, 16) as unknown as number;
    };
    return scheduleRender;
  };

  const scheduleContentRender = createStreamingRenderScheduler(contentUpdateTimeoutRef, lastContentUpdateRef);
  const scheduleThinkingRender = createStreamingRenderScheduler(thinkingUpdateTimeoutRef, lastThinkingUpdateRef);

  window.__flushDeferredStreamingRenders = () => {
    if (!window.__streamingDeltaRenderDeferred || !isStreamingRef.current) return;
    window.__streamingDeltaRenderDeferred = false;
    scheduleContentRender();
    scheduleThinkingRender();
  };

  window.onContentDelta = (delta: string) => {
    if (window.__sessionTransitioning) return;
    if (!isStreamingRef.current) return;
    window.__lastStreamActivityAt = Date.now();
    streamingContentRef.current += delta;
    if (window.__pendingUpdateTimer != null || window.__pendingUpdateJson != null) {
      // Let the pending structural snapshot establish the message identity first.
      // The snapshot merge already consumes this buffer, so a second React update
      // here would only race the authoritative structural update.
      window.__streamingDeltaRenderDeferred = true;
      return;
    }
    scheduleContentRender();
  };

  window.onThinkingDelta = (delta: string) => {
    if (window.__sessionTransitioning) return;
    if (!isStreamingRef.current) return;
    window.__lastStreamActivityAt = Date.now();
    streamingThinkingRef.current += delta;
    if (window.__pendingUpdateTimer != null || window.__pendingUpdateJson != null) {
      window.__streamingDeltaRenderDeferred = true;
      return;
    }
    scheduleThinkingRender();
  };

  // Mark any tool_use block that never received a tool_result as denied, so its
  // card stops spinning. Runs against the current message list; a no-op on a
  // fully-resolved turn. Used both on normal stream end and on the turn-ended-
  // without-a-stream paths (errors, non-streaming turns) so a failed turn never
  // leaves the agent's last tool hanging forever.
  const finalizeUnresolvedToolUses = () => {
    if (!window.__deniedToolIds) {
      window.__deniedToolIds = new Set<string>();
    }
    setMessages((currentMessages) => {
      try {
        const interruptedIds = collectUnresolvedToolUseIds(currentMessages);
        if (interruptedIds.length === 0) return currentMessages;
        const denied = window.__deniedToolIds!;
        for (const id of interruptedIds) denied.add(id);
        // New array ref so the now-denied tool cards re-render out of "pending".
        return [...currentMessages];
      } catch (error) {
        console.error('[Frontend] Failed to finalize unresolved tool ids:', error);
        return currentMessages;
      }
    });
  };

  window.onStreamEnd = (sequence?: string | number) => {
    // Before cleanup is accepted the old conversation still owns its stream.
    // Its observed terminal must remain valid if the attempted swap fails.
    if (window.__sessionTransitioning && !isSessionTransitionPreparing()) return;

    // Idempotency guard: dual-path delivery (primary via flush callback +
    // fallback via Alarm) may send onStreamEnd twice for the same turn.
    // Only the first arrival takes effect; the second is a no-op.
    //
    // After the first onStreamEnd processes, streamingTurnIdRef is cleared to -1
    // and isStreamingRef is set to false. The second arrival sees these cleared
    // refs and should bail out. We check both conditions:
    // 1. If the current turn ID was already processed (before refs were cleared)
    // 2. If streaming is already inactive (refs were already cleared by first call)
    const currentTurnId = streamingTurnIdRef.current;
    const handlingMode = getStreamEndHandlingMode(
      options.currentProviderRef.current,
      isStreamingRef.current,
      currentTurnId,
    );
    if (currentTurnId > 0 && window.__streamEndProcessedTurnId === currentTurnId) {
      return;
    }
    if (handlingMode === 'skip') {
      // No active stream to finalize (refs already cleared by a prior
      // onStreamEnd, OR the turn never streamed — a non-streaming turn or one
      // that failed before [STREAM_START]). Either way, still mark any dangling
      // tool_use as denied: on an errored/aborted turn the tool_result never
      // arrives, and without this the last tool card spins forever. Idempotent
      // (a no-op when everything is already resolved or already denied).
      finalizeUnresolvedToolUses();
      // A turn that never streamed still ended: steers it never confirmed must
      // stop waiting for a receipt (R1-1). Settlement is delivered, not requeue.
      // While a freshly dispatched turn is still booting this end belongs to an
      // older turn, so its attempts stay pending.
      if (!(isPendingStreamStartActive() && !isSessionTransitionPreparing())) {
        options.steerCallbacksRef?.current?.settleUnsettledAtStreamEnd();
      }
      flushDeferredInterTurnOutput?.();
      return;
    }

    // A dispatched turn that has not streamed yet owns the loading state; an
    // onStreamEnd arriving within that window belongs to an older (e.g.
    // interrupted) turn — its loading reset would tear the new turn's state
    // down and re-arm the message-queue drain mid-boot (repeat sends).
    // Finalize the old turn's bubble below, but keep the marker and the
    // loading state; the dispatched turn's own stream end will reset both.
    const suppressLoadingReset = isPendingStreamStartActive() && !isSessionTransitionPreparing();
    if (suppressLoadingReset) scheduleLoadingResyncAfterImmunity();

    clearStallWatchdog();
    const nativeProvider = options.currentProviderRef.current === 'codex';
    // Commit the whole native transcript before clearing refs, including separate final items.
    if (nativeProvider) window.__flushPendingUpdateMessages?.();
    const parsedSequence = parseSequence(sequence);
    // Only update minAcceptedUpdateSequence for valid positive sequences.
    // The fallback path sends sequence=-1 which means "no sequence info" —
    // it should not participate in sequence tracking.
    if (parsedSequence != null && parsedSequence >= 0) {
      window.__minAcceptedUpdateSequence = Math.max(window.__minAcceptedUpdateSequence ?? 0, parsedSequence);
    }
    // Notify backend about stream completion for tab status indicator
    sendBridgeEvent('tab_status_changed', JSON.stringify({ status: 'completed' }));

    if (handlingMode === 'minimal') {
      if (typeof window.__cancelPendingUpdateMessages === 'function') {
        window.__cancelPendingUpdateMessages();
      }
      flushDeferredInterTurnOutput?.();
      if (suppressLoadingReset) {
        window.__streamEndProcessedTurnId = currentTurnId > 0 ? currentTurnId : undefined;
        return;
      }
      // This branch resets the loading state, so the pending-stream-start
      // marker has served its purpose.
      clearPendingStreamStart();
      setStreamingActive(false);
      setLoading(false);
      setLoadingStartTime(null);
      setIsThinking(false);
      window.__streamEndProcessedTurnId = currentTurnId > 0 ? currentTurnId : undefined;
      return;
    }

    // FIX: Extract backend final snapshot from pending updateMessages BEFORE cancelling
    // the pending batch timer. The backend's final flush contains the authoritative message
    // state (complete raw blocks). If onStreamEnd cancels that timer without processing this
    // snapshot, the final message may show incomplete content (e.g., last delta missing) or
    // duplicated content in raw blocks.
    //
    // FIX: Also preserve tool_result user messages from the pending snapshot.
    // Previously only the assistant message was extracted; tool_result user messages were
    // silently dropped when the pending snapshot timer was cancelled.  This caused tool cards to
    // remain stuck in "pending" state (spinner) even though the tool had completed.
    let backendSnapshotContent: string | undefined;
    let backendSnapshotRaw: ClaudeRawMessage | string | undefined = undefined;
    let backendSnapshotAssistant: ClaudeMessage | undefined;
    let pendingClaudeCompaction = false;
    const pendingToolResultMsgs: Array<{ content: string; raw: Record<string, unknown> }> = [];
    if (typeof window.__pendingUpdateJson === 'string' && window.__pendingUpdateJson.length > 0) {
      try {
        const parsed = JSON.parse(window.__pendingUpdateJson) as ClaudeMessage[];
        for (let i = parsed.length - 1; i >= 0; i--) {
          if (parsed[i]?.type === 'assistant') {
            const candidate = parsed[i];
            const rawContent = parsed[i].content;
            const content = typeof rawContent === 'string' ? rawContent : '';
            backendSnapshotAssistant = candidate;
            backendSnapshotContent = content;
            const rawVal = parsed[i].raw;
            if (rawVal != null && (typeof rawVal === 'object' || typeof rawVal === 'string')) {
              // Keep raw even when content is empty: tool-only assistant messages
              // carry their complete structure exclusively in raw.message.content.
              backendSnapshotRaw = rawVal as ClaudeRawMessage | string;
            }
            break;
          }
        }
        // Collect tool_result user messages from the pending snapshot so that
        // completed tool calls are not lost when the pending timer is cancelled below.
        for (let i = 0; i < parsed.length; i++) {
          const msg = parsed[i];
          if (msg?.type === 'user' && typeof msg.content === 'string' && msg.content.trim() === '[tool_result]') {
            const raw = msg.raw as Record<string, unknown> | undefined;
            if (raw != null && typeof raw === 'object') {
              pendingToolResultMsgs.push({ content: '[tool_result]', raw });
            }
          } else if (msg && options.currentProviderRef.current === 'claude') {
            if (isCompactBoundaryMessage(msg) || (typeof msg.raw === 'object' && msg.raw?.isCompactSummary)) {
              pendingClaudeCompaction = true;
            } else if (msg.type === 'user') {
              pendingClaudeCompaction = false;
            }
          }
        }
      } catch (error) {
        // __pendingUpdateJson is produced internally by the bridge; a parse failure
        // indicates an upstream contract violation worth surfacing for diagnosis.
        console.warn('[Frontend] Failed to parse __pendingUpdateJson on stream end:', error);
      }
    }

    if (pendingClaudeCompaction) {
      // Keep the compact rows in transcript order before cancelling the batch.
      // The assistant and tool-result extraction above cannot recover them.
      window.__flushPendingUpdateMessages?.();
    }
    if (typeof window.__cancelPendingUpdateMessages === 'function') {
      window.__cancelPendingUpdateMessages();
    }

    // Clear pending timer callbacks — their content is already in streamingContentRef
    if (contentUpdateTimeoutRef.current != null) {
      clearTimeout(contentUpdateTimeoutRef.current);
      contentUpdateTimeoutRef.current = null;
    }
    if (thinkingUpdateTimeoutRef.current != null) {
      clearTimeout(thinkingUpdateTimeoutRef.current);
      thinkingUpdateTimeoutRef.current = null;
    }

    // Snapshot keys that need collapsing BEFORE they are cleared inside the updater.
    const keysToCollapse = new Set(autoExpandedThinkingKeysRef.current);

    // Snapshot turn start time BEFORE entering the updater
    const turnStartedAt = window.__turnStartedAt;
    window.__turnStartedAt = undefined;
    // Snapshot stream-end time and derived values BEFORE the updater to keep it pure.
    // Date.now() / new Date() inside an updater are impure: React StrictMode double-invokes
    // updaters and would produce two different timestamps for the same stream end.
    const streamEndedAt = Date.now();
    const durationMs = (typeof turnStartedAt === 'number' && turnStartedAt > 0)
      ? streamEndedAt - turnStartedAt
      : undefined;
    const toolResultTimestamp = new Date(streamEndedAt).toISOString();

    // Snapshot streaming state BEFORE clearing refs - used for post-stream merge guard
    const endedStreamingTurnId = streamingTurnIdRef.current;
    const endedStreamingMessageIndex = streamingMessageIndexRef.current;

    // Initialize denied tool ids set if not exists
    if (!window.__deniedToolIds) {
      window.__deniedToolIds = new Set<string>();
    }
    // The delta buffer wins when it is ahead of, or unrelated to, the snapshot:
    // a stale coalescer push must not chop a newer suffix. When the snapshot
    // is that same buffer plus a tail the webview never applied, keep the tail.
    const endedStreamingContent = chooseEndedStreamingContent(
      streamingContentRef.current,
      backendSnapshotContent,
    );
    const endedBackendRaw = backendSnapshotRaw;

    // FIX: Clear streaming refs BEFORE setMessages updater to prevent race conditions.
    //
    // Trade-off analysis:
    // - Original approach: refs cleared inside updater, leverages React batching to ensure
    //   clearing and state update happen together. But this caused timing issues when
    //   deferred timer callbacks executed after the updater but before refs were
    //   actually cleared, allowing them to modify the streaming message incorrectly.
    // - New approach: refs cleared outside updater, uses snapshot values inside updater.
    //   This prevents race conditions where deferred updateMessages sees isStreamingRef=false
    //   but streamingMessageIndexRef still points to the old message.
    // - Benefit: More robust handling of async callback ordering, especially important
    //   when JCEF async chains can reorder callbacks unpredictably.
    // - Risk: Minimal, since snapshot values are used inside updater and refs are cleared
    //   synchronously before the updater is scheduled.
    //
    // Streaming state refs (isStreaming flag)
    isStreamingRef.current = false;
    useBackendStreamingRenderRef.current = false;

    // Index refs (message position tracking)
    streamingMessageIndexRef.current = -1;
    streamingTurnIdRef.current = -1;

    // Content buffer refs
    streamingContentRef.current = '';
    streamingThinkingRef.current = '';
    clearStreamingBlockResets?.();
    autoExpandedThinkingKeysRef.current.clear();

    // Mark that streaming just ended - used by mergeConsecutiveAssistantMessages to
    // distinguish recently-ended streaming messages from true history messages.
    window.__lastStreamEndedTurnId = endedStreamingTurnId;
    window.__lastStreamEndedAt = Date.now();

    // Flush final content and finalize the streaming message.
    // FIX (Issue #1315): Merge interrupted tool detection AND the denied-tool side
    // effect into this single setMessages call.
    //
    // Context: React 18 batches multiple setState calls within the same event handler.
    // Each updater receives the SAME previous state, and React uses only the LAST
    // return value for the final state. Previously a second setMessages() that
    // scanned for interrupted tool_use IDs received stale state and overwrote the
    // updates made here.
    //
    // CRITICAL: the __deniedToolIds mutation MUST also happen inside the updater,
    // not after setMessages() returns. React 18 does NOT run updaters synchronously
    // during the setState call — they run later during the render phase. Any value
    // captured in a closure variable after setMessages() would be empty.
    setMessages((prev) => {
      let newMessages = prev;
      const nativeAssistantIndex = nativeProvider ? findLastAssistantIndex(prev) : -1;
      const nativeTarget = nativeAssistantIndex >= 0 && isCodexMessageSnapshot(prev[nativeAssistantIndex])
        && prev[nativeAssistantIndex].__turnId === endedStreamingTurnId;
      // FIX (Issue #1315 investigation, residual risk A): Prefer the snapshot
      // index, but fall back to a __turnId scan when an interleaved
      // updateMessages reordered/shrank the list so prev[idx] is no longer the
      // streaming assistant. Without this, the final content flush is silently
      // dropped. The re-scan only runs when the primary index is invalid, so the
      // hot path (index still valid) pays no cost.
      const belongsToEndedTurn = (message: ClaudeMessage | undefined): boolean => {
        if (message?.type !== 'assistant') return false;
        if (message.__turnId != null) {
          if (message.__turnId !== endedStreamingTurnId) return false;
          // A bubble stamped with the ended turn id IS this turn's bubble. The
          // backend row's uuid rotates per tool-loop iteration (Java's
          // MessageMerger copies every top-level field, uuid included, onto the
          // single live row), and the bubble inherits it from its last APPLIED
          // flush. When the final flush is still parked in __pendingUpdateJson,
          // the bubble carries iteration N's uuid against the snapshot's N+1 —
          // a conflict that proves nothing about turn identity. Rejecting here
          // would append a second bubble for the same turn.
          return true;
        }
        // No turn stamp: uuid is the only identity evidence available.
        return !backendSnapshotAssistant
          || compareMessageIdentity(message, backendSnapshotAssistant) !== 'conflict';
      };
      let idx = nativeTarget ? nativeAssistantIndex : endedStreamingMessageIndex;
      if (!belongsToEndedTurn(prev[idx])
          && endedStreamingTurnId > 0) {
        for (let i = prev.length - 1; i >= 0; i--) {
          const msg = prev[i];
          if (belongsToEndedTurn(msg) && msg.__turnId === endedStreamingTurnId) {
            idx = i;
            break;
          }
        }
      }
      if (!belongsToEndedTurn(prev[idx]) && backendSnapshotAssistant) {
        let fallbackAssistantIndex = findLastAssistantIndex(prev);
        for (let i = prev.length - 1; i >= 0; i--) {
          if (prev[i].type === 'assistant'
              && compareMessageIdentity(prev[i], backendSnapshotAssistant) === 'same') {
            fallbackAssistantIndex = i;
            break;
          }
        }
        const fallbackAssistant = fallbackAssistantIndex >= 0 ? prev[fallbackAssistantIndex] : undefined;
        const identity = compareMessageIdentity(fallbackAssistant, backendSnapshotAssistant);
        if (identity === 'same') {
          // The same assistant already sits in the list, finalized by an earlier
          // path. Patch it in place instead of appending, which would leave two
          // bubbles for one turn.
          idx = fallbackAssistantIndex;
        } else if (identity === 'unknown' && fallbackAssistant?.isStreaming
            && belongsToEndedTurn(fallbackAssistant)) {
          // No uuid to compare on either side, but a still-streaming last assistant
          // is this turn's target: its uuid arrives at finalize time, so its missing
          // identity cannot be used to prove it belongs to a different turn.
          idx = fallbackAssistantIndex;
        } else {
          // Either a proven different turn, or nothing streaming to patch. Appending
          // is safe against duplicates: the identity check above already rejected the
          // case where this assistant is present, and Java defers history reloads
          // while a stream (or its final snapshot) is pending, so no history load can
          // have inserted the same message in between. __turnId is stamped by the
          // finalize block below, which every path through here reaches.
          newMessages = [...prev, {
            ...backendSnapshotAssistant,
            isStreaming: false,
          }];
          idx = newMessages.length - 1;
        }
      }
      if (idx >= 0 && idx < newMessages.length && newMessages[idx]?.type === 'assistant'
          && (newMessages !== prev || belongsToEndedTurn(newMessages[idx]))) {
        if (newMessages === prev) {
          newMessages = [...prev];
        }
        // FIX: Keep __turnId on the message for a short period to prevent
        // incorrect merging with history messages. The __turnId will be
        // removed later when history is loaded or a new turn starts.
        const finalContent = nativeTarget ? newMessages[idx].content ?? ''
          : endedStreamingContent || newMessages[idx].content || '';
        // Merge backend structure into the latest frontend raw instead of choosing by
        // text length. A tool-only assistant can contain more structural information
        // while having fewer text characters than the locally accumulated snapshot.
        let finalRaw = newMessages[idx].raw;
        if (!nativeTarget && endedBackendRaw != null) {
          finalRaw = mergeRawBlocksForFinalization(finalRaw, endedBackendRaw) as ClaudeMessage['raw'];
        }
        // The bubble renders from raw text blocks. A recovered tail that lives
        // only on the content string would stay invisible.
        if (!nativeTarget && finalContent) {
          finalRaw = ensureRawTextCovers(finalRaw, finalContent) as ClaudeMessage['raw'];
        }
        newMessages[idx] = {
          ...newMessages[idx],
          content: finalContent,
          raw: finalRaw,
          isStreaming: false,
          __turnId: endedStreamingTurnId, // Keep __turnId for merge guard
          ...(durationMs != null ? { durationMs } : {}),
        };
      }

      // FIX: Merge tool_result user messages that were in the pending snapshot
      // but would otherwise be lost when the pending timer is cancelled.  Without this,
      // tool cards remain stuck in "pending" spinner state.
      //
      // Runs INDEPENDENTLY of the assistant-patch branch above: a completed
      // tool_result can land in the pending snapshot even when there is no active
      // streaming assistant message to finalize (endedStreamingMessageIndex < 0,
      // e.g. backend-streaming-render paths or a message list mutated between the
      // last delta and stream end).  Coupling it to the assistant branch would
      // silently drop those completed results in exactly the stuck-spinner case
      // this fix targets.
      if (pendingToolResultMsgs.length > 0) {
        // Preserve immutability: lazily clone prev once before the first push so
        // the updater never mutates the previous state array in place (the
        // assistant branch above may have left newMessages === prev).
        if (newMessages === prev) {
          newMessages = [...prev];
        }
        // Build a set of existing tool_use_ids from the current message list
        // to avoid adding duplicate tool_result messages.
        const existingToolResultIds = new Set<string>();
        for (const m of newMessages) {
          const raw = m?.raw as Record<string, unknown> | undefined;
          if (!raw || typeof raw !== 'object') continue;
          const msg = raw.message as Record<string, unknown> | undefined;
          const content = (raw.content ?? msg?.content) as Array<Record<string, unknown>> | undefined;
          if (!Array.isArray(content)) continue;
          for (const block of content) {
            if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
              existingToolResultIds.add(block.tool_use_id);
            }
          }
        }
        // Append only tool_result messages that aren't already present
        for (const trMsg of pendingToolResultMsgs) {
          const raw = trMsg.raw;
          const msg = raw.message as Record<string, unknown> | undefined;
          const content = (raw.content ?? msg?.content) as Array<Record<string, unknown>> | undefined;
          if (!Array.isArray(content)) continue;
          const hasNewToolResult = content.some(
            (block) => block?.type === 'tool_result' && typeof block.tool_use_id === 'string' && !existingToolResultIds.has(block.tool_use_id),
          );
          if (hasNewToolResult) {
            newMessages.push({ ...trMsg, type: 'user' as const, timestamp: toolResultTimestamp });
            // Register the freshly-pushed ids so a duplicate tool_result carrying the same
            // tool_use_id later in this snapshot isn't appended a second time.
            for (const block of content) {
              if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
                existingToolResultIds.add(block.tool_use_id);
              }
            }
          }
        }
      }

      // FIX (Issue #1315): Collect interrupted tool_use IDs and mark them as denied
      // INSIDE this updater. This runs against the fully-merged newMessages (finalized
      // assistant + recovered tool_results), which is the authoritative state — a
      // second setMessages call would only see stale state under React 18 batching.
      //
      // The scan cost matches the pre-fix behavior (collectUnresolvedToolUseIds was
      // always called on stream end); we did NOT add a second pass. On the common
      // fully-resolved turn it returns [] and the for-loop below is a no-op.
      try {
        const interruptedIds = collectUnresolvedToolUseIds(newMessages);
        // __deniedToolIds is initialized at the top of onStreamEnd (alongside the
        // streaming-ref snapshots), so the non-null assertion is safe. Cache the
        // reference to avoid re-reading the window property on each iteration.
        //
        // NOTE: mutating a window global inside an updater is intentionally impure.
        // React StrictMode double-invokes updaters in development, but Set.add() is
        // idempotent — adding the same id twice leaves the Set in the correct state.
        // Moving this mutation outside setMessages() is not feasible: React 18 does
        // not run updaters synchronously, so any closure variable captured after
        // setMessages() returns would still be empty when the for-loop executes.
        const deniedToolIds = window.__deniedToolIds!;
        for (const id of interruptedIds) {
          deniedToolIds.add(id);
        }
      } catch (error) {
        console.error('[Frontend] Failed to collect interrupted tool ids:', error);
      }

      return newMessages;
    });

    // Collapse auto-expanded thinking blocks using the pre-clear snapshot
    if (setExpandedThinking && keysToCollapse.size > 0) {
      setExpandedThinking((prev) => {
        const next = { ...prev };
        keysToCollapse.forEach((key) => {
          next[key] = false;
        });
        return next;
      });
    }

    // React state (not ref) — React batches this with setMessages automatically
    setStreamingActive(false);
    flushDeferredInterTurnOutput?.();

    // FIX: onStreamEnd is the authoritative signal that streaming has ended.
    // Reset loading state here to prevent race conditions where showLoading("false")
    // arrives before onStreamEnd and gets ignored by the isStreamingRef guard,
    // while the flush callback's showLoading("false") may be delayed or lost
    // (e.g., due to slow message serialization or multi-hop async chains).
    // Suppressed while a freshly dispatched turn awaits its stream start: the
    // onStreamEnd then belongs to an older turn, whose bubble was finalized
    // above but whose loading reset must not claim the new turn's state.
    if (!suppressLoadingReset) {
      clearPendingStreamStart();
      setLoading(false);
      setLoadingStartTime(null);
      setIsThinking(false);
    }

    // A steer this turn never confirmed will never get a receipt now: settle it
    // as delivered (never requeue — the CLI may already have read it). The
    // attempt map is session-scoped, so this settles only the turn that ended.
    // A suppressed end belongs to an older turn, whose steers stay pending.
    if (!suppressLoadingReset) {
      options.steerCallbacksRef?.current?.settleUnsettledAtStreamEnd();
    }

    // Mark this turn as processed — idempotency guard for dual-path delivery
    window.__streamEndProcessedTurnId = endedStreamingTurnId;
  };

  // Streaming heartbeat — lightweight signal from backend during tool execution
  // phases where no content deltas arrive.  Keeps the stall watchdog alive.
  window.onStreamingHeartbeat = () => {
    if (isStreamingRef.current && window.__lastStreamActivityAt !== undefined) {
      window.__lastStreamActivityAt = Date.now();
    }
  };

  // Permission denied callback — kept as a no-op for backward compatibility.
  //
  // The backend (ClaudeChatWindow.interruptDueToPermissionDenial) always calls
  // onStreamEnd() immediately after this in the same EDT invokeLater block.
  // The merged onStreamEnd updater performs the interrupted-tool scan against
  // the authoritative finalized state, which supersedes anything this handler
  // could do against pre-finalize state. Running a second setMessages here
  // would only produce a wasted re-render (React 18 batches the two calls, and
  // onStreamEnd is the last writer). See Issue #1315 investigation for details.
  window.onPermissionDenied = () => {};

  // Block reset callback — marks the start offset of a new assistant block while
  // keeping cumulative delta buffers intact. The streaming renderer uses these
  // offsets to split consecutive thinking/text blocks before the backend snapshot
  // reaches the webview.
  window.onBlockReset = () => {
    if (!isStreamingRef.current) {
      // Stream not active, ignore (could be stale signal after stream ended)
      return;
    }
    recordStreamingBlockReset?.();
    // NOTE: content/thinking buffers are intentionally NOT cleared here.
    // The Java layer keeps ONE assistant message for the whole turn (including
    // every tool_use loop iteration), appending each turn's text/thinking as
    // additional raw blocks. The boundary offsets let the streaming renderer
    // materialize a missing block before the backend snapshot arrives while the
    // cumulative buffer remains available for prefix reconciliation.
    // Intentionally NOT resetting streamingMessageIndexRef either: the assistant
    // message is shared across turns, so the index already points at it.
    // Reset throttle timeouts to ensure clean state for new deltas
    if (contentUpdateTimeoutRef.current != null) {
      clearTimeout(contentUpdateTimeoutRef.current);
      contentUpdateTimeoutRef.current = null;
    }
    if (thinkingUpdateTimeoutRef.current != null) {
      clearTimeout(thinkingUpdateTimeoutRef.current);
      thinkingUpdateTimeoutRef.current = null;
    }
    // Reset last update timestamps to prevent throttle delays
    lastContentUpdateRef.current = 0;
    lastThinkingUpdateRef.current = 0;
    // Clear auto-expanded thinking keys for the new turn
    autoExpandedThinkingKeysRef.current.clear();
  };
}
