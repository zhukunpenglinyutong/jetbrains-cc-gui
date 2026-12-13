import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage, ClaudeRawMessage } from '../../../types';
import { isToolResultOnlyUserMessage } from '../../../utils/turnScope';
import { getRawUuid } from '../messageSync';
import { setClaudeFollowUpSession } from '../../useClaudeFollowUpActivity';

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

type FollowUpOptions = Pick<UseWindowCallbacksOptions,
  'currentProviderRef' | 'currentSessionIdRef' | 'isStreamingRef' | 'turnIdCounterRef'
  | 'isUserAtBottomRef' | 'messagesContainerRef' | 'setMessages'
>;

export function registerClaudeFollowUpCallbacks(options: FollowUpOptions) {
  const {
    currentSessionIdRef, isStreamingRef, turnIdCounterRef,
    isUserAtBottomRef, messagesContainerRef, setMessages,
  } = options;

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

  return {
    flush: flushDeferredInterTurnOutput,
    clear() {
      window.__resetActiveInterTurnId?.();
      seenInterTurnRecords.clear();
      deferredInterTurnOutput.length = 0;
    },
  };
}
