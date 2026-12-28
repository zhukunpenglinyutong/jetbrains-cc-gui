import type { ClaudeMessage } from '../../../types';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import { appendOptimisticMessageIfMissing, getRawUuid, isCodexMessageSnapshot } from '../messageSync';
import { finalizeMessageList, type SnapshotContext } from './messageSnapshotContext';

export function acceptNativeSnapshots(
  ctx: SnapshotContext,
  prev: ClaudeMessage[],
  parsed: ClaudeMessage[],
  streaming: boolean,
  turnId: number,
): ClaudeMessage[] {
  const { isStreamingRef, streamingMessageIndexRef, streamingContentRef } = ctx;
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
  return finalizeMessageList(ctx, prev, appendOptimisticMessageIfMissing(prev, next));
}

function reviseNativeItem(ctx: SnapshotContext, prev: ClaudeMessage[], item: ClaudeMessage, turnId: number) {
  const { nativeStreamingIndexes, streamingMessageIndexRef, streamingContentRef } = ctx;
  const last = prev.length - 1;
  const previous = prev[last];
  let next = prev.slice();
  const index = nativeStreamingIndexes.get(prev);
  if (index === undefined) {
    next[last] = item;
    next = acceptNativeSnapshots(ctx, prev, next, true, turnId);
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
}

// A nonempty reply cannot be a duplicate tool-only tail. Leave
// optimistic sends, structural changes and deferred end updates to
// the full reconciliation path.
export function reviseMatchingNativeTail(
  ctx: SnapshotContext,
  prev: ClaudeMessage[],
  tail: ClaudeMessage[],
  prefixLength: number,
  turnAtDispatch: number,
): ClaudeMessage[] | undefined {
  if (tail.length !== 1 || prefixLength !== prev.length - 1) return;
  const previous = prev[prefixLength];
  const item = tail[0];
  const id = getRawUuid(item);
  if (id && id === getRawUuid(previous) && !previous.isOptimistic
    && previous.__turnId === turnAtDispatch && isCodexMessageSnapshot(previous)
    && isCodexMessageSnapshot(item) && typeof item.content === 'string' && item.content.trim()) {
    return reviseNativeItem(ctx, prev, item, turnAtDispatch);
  }
}
