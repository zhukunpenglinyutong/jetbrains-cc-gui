import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage } from '../../../types';
import { collectToolResultIds, findUnresolvedToolUseIds } from '../unresolvedToolUses';
import type { StreamEndSnapshot } from './streamEndSnapshot';

export function collectUnresolvedToolUseIds(
  messages: ClaudeMessage[],
  scope: 'lastTurn' | 'all' = 'lastTurn',
): string[] {
  return findUnresolvedToolUseIds(messages, scope, window.__deniedToolIds);
}

// A failed or non-streaming turn can leave a tool_use without a tool_result.
// There is no streaming assistant to merge here. Mark unresolved tools against
// the current list so their cards stop spinning, and preserve the array identity
// when they were already resolved or denied.
export function finalizeUnresolvedToolUses(setMessages: UseWindowCallbacksOptions['setMessages']) {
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
}

// A pending snapshot can contain completed tool results even when
// the streaming assistant was removed before the final delta arrived.
export function recoverToolResults(
  prev: ClaudeMessage[],
  newMessages: ClaudeMessage[],
  { pendingToolResultMsgs, toolResultTimestamp }: StreamEndSnapshot,
) {
  if (pendingToolResultMsgs.length === 0) return newMessages;
  let next = newMessages;
  const existingToolResultIds = new Set<string>();
  for (const message of next) {
    collectToolResultIds(message, existingToolResultIds);
  }
  // A single SDK envelope can settle several tools. Keep it once if any ID is new.
  for (const trMsg of pendingToolResultMsgs) {
    const count = existingToolResultIds.size;
    collectToolResultIds(trMsg, existingToolResultIds);
    if (existingToolResultIds.size === count) continue;
    if (next === prev) next = [...prev];
    next.push({ ...trMsg, type: 'user', timestamp: toolResultTimestamp });
  }
  return next;
}

// Issue #1315: Only scan the merged list after the final assistant and any
// recovered tool results are in place. Scanning earlier could mark a completed
// tool as denied. This replaces the old scan without adding a second pass.
// A fully resolved turn returns no IDs and leaves the set untouched.
export function markInterruptedTools(newMessages: ClaudeMessage[]) {
  try {
    const interruptedIds = collectUnresolvedToolUseIds(newMessages);
    // captureFinal initializes this set before queuing the message update.
    // Cache the reference rather than reading the window property for each ID.
    //
    // The window write is intentionally impure. Set.add is idempotent if
    // development StrictMode replays the same update. The caller cannot read
    // these IDs from a closure immediately after scheduling setMessages,
    // because the update may still be pending at that point.
    const deniedToolIds = window.__deniedToolIds!;
    for (const id of interruptedIds) {
      deniedToolIds.add(id);
    }
  } catch (error) {
    console.error('[Frontend] Failed to collect interrupted tool ids:', error);
  }
}
