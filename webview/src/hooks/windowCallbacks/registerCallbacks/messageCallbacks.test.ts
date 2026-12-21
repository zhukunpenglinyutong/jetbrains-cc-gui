/**
 * messageCallbacks.test.ts
 *
 * Claude history page info routing:
 * - a CLI-derived title is stored when the page info arrives before the webview
 *   learns its session id (Java-driven auto-restore);
 * - once a session is bound, a page for another session is ignored so it cannot
 *   evict the active title or drive the earlier-page loader.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { registerMessageCallbacks } from './messageCallbacks';
import { useClaudeFollowUpActivity } from '../../useClaudeFollowUpActivity';
import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { StartupHistoryLoadState } from '../../../types/startupHistory';
import type { ClaudeMessage } from '../../../types';
import { mergeConsecutiveAssistantMessages } from '../../../utils/messageUtils';

const ref = <T,>(value: T) => ({ current: value });

interface StoredTitle {
  sessionId: string;
  title: string;
}

function createHarness(currentSessionId: string | null, deferUpdates = false) {
  const storedTitles: Array<StoredTitle | null> = [];
  const startupHistoryUpdates: unknown[] = [];
  let messages: ClaudeMessage[] = [];
  const pendingUpdates: Array<ClaudeMessage[] | ((previous: ClaudeMessage[]) => ClaudeMessage[])> = [];
  const isStreaming = ref(false);
  const userPaused = ref(false);
  const isUserAtBottom = ref(true);

  const options = {
    addToast: () => {},
    setMessages: (updater: ClaudeMessage[] | ((previous: ClaudeMessage[]) => ClaudeMessage[])) => {
      if (deferUpdates) pendingUpdates.push(updater);
      else messages = typeof updater === 'function' ? updater(messages) : updater;
    },
    setStatus: () => {},
    setLoading: () => {},
    setLoadingStartTime: () => {},
    setIsThinking: () => {},
    setHistoryData: () => {},
    userPausedRef: userPaused,
    isUserAtBottomRef: isUserAtBottom,
    messagesContainerRef: ref(null),
    suppressNextStatusToastRef: ref(false),
    streamingContentRef: ref(''),
    isStreamingRef: isStreaming,
    streamingMessageIndexRef: ref(-1),
    streamingTurnIdRef: ref(-1),
    turnIdCounterRef: ref(0),
    currentProviderRef: ref('claude'),
    findLastAssistantIndex: () => -1,
    extractRawBlocks: () => [],
    patchAssistantForStreaming: (message: unknown) => message,
    updateContextUsageData: () => {},
    closeContextUsageDialog: () => {},
    currentSessionIdRef: ref(currentSessionId),
    setStartupHistoryLoadState: (updater: unknown) => startupHistoryUpdates.push(updater),
    // Mirrors React's functional-update contract so the no-op identity branch
    // can be asserted through reference equality.
    setRestoredSessionTitle: (updater: unknown) => {
      const prev = storedTitles.length > 0 ? storedTitles[storedTitles.length - 1] : null;
      const next = typeof updater === 'function'
        ? (updater as (previous: StoredTitle | null) => StoredTitle | null)(prev)
        : updater;
      storedTitles.push(next as StoredTitle | null);
    },
  } as unknown as UseWindowCallbacksOptions;

  const flushInterTurnOutput = registerMessageCallbacks(options, () => {}, () => {});
  const dispatch = window.claudeHistoryPageInfo;
  if (!dispatch) throw new Error('claudeHistoryPageInfo was not registered');
  return {
    storedTitles,
    startupHistoryUpdates,
    dispatch,
    flushInterTurnOutput,
    provider: options.currentProviderRef,
    session: options.currentSessionIdRef,
    getMessages: () => messages,
    flushUpdates: () => {
      for (const updater of pendingUpdates.splice(0)) {
        // StrictMode can evaluate an updater twice against the same state.
        if (typeof updater === 'function') {
          expect(updater(messages)).toEqual(updater(messages));
          messages = updater(messages);
        } else messages = updater;
      }
    },
    isStreaming,
    userPaused,
    isUserAtBottom,
  };
}

const pageInfo = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  sessionId: 's1',
  fromTurn: 0,
  totalTurns: 4,
  hasMore: true,
  cursorReset: false,
  sessionTitle: 'CLI title',
  ...overrides,
});

describe('claudeHistoryPageInfo', () => {
  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>).__claudeHistoryPageInfo;
    delete (window as unknown as Record<string, unknown>).__pendingStartupHistoryLoadState;
    delete (window as unknown as Record<string, unknown>).updateStartupHistoryLoadState;
  });

  it('drains a startup history state received before callbacks are registered', () => {
    const pending: StartupHistoryLoadState = {
      status: 'unloaded',
      sessionId: 's1',
      requestId: '',
      generation: 1,
      messageCount: 0,
      retryable: true,
    };
    window.__pendingStartupHistoryLoadState = JSON.stringify(pending);

    const harness = createHarness('s1');

    expect(window.__pendingStartupHistoryLoadState).toBeUndefined();
    expect(harness.startupHistoryUpdates).toHaveLength(1);
    const update = harness.startupHistoryUpdates[0] as (
      previous: StartupHistoryLoadState | null
    ) => StartupHistoryLoadState | null;
    expect(update(null)).toEqual(pending);
  });

  it.each(['unloaded', 'loading', 'failed'] as const)('keeps committed history when a same-generation %s arrives', status => {
    const harness = createHarness('s1');
    const committed: StartupHistoryLoadState = {
      status: 'loaded', sessionId: 's1', requestId: 'completed', generation: 2, messageCount: 5, retryable: false,
    };
    window.updateStartupHistoryLoadState?.(JSON.stringify({ ...committed, status, retryable: true }));
    const update = harness.startupHistoryUpdates[0] as (previous: StartupHistoryLoadState | null) => StartupHistoryLoadState | null;
    expect(update(committed)).toBe(committed);
  });

  it('stores the CLI title even when the session id is not synced yet', () => {
    const harness = createHarness(null);
    harness.dispatch(pageInfo());

    expect(harness.storedTitles.at(-1)).toEqual({ sessionId: 's1', title: 'CLI title' });
    // Pagination state still waits for the session to be on screen.
    expect(window.__claudeHistoryPageInfo).toBeUndefined();
  });

  it('keeps manual loading and its cancel action when activation republishes unloaded in the same generation', () => {
    const harness = createHarness('s1');
    const loading: StartupHistoryLoadState = {
      status: 'loading', sessionId: 's1', requestId: 'manual', generation: 2, messageCount: 0, retryable: false,
    };
    window.updateStartupHistoryLoadState?.(JSON.stringify({ ...loading, status: 'unloaded', requestId: '', retryable: true }));
    const update = harness.startupHistoryUpdates[0] as (previous: StartupHistoryLoadState | null) => StartupHistoryLoadState | null;
    expect(update(loading)).toBe(loading);
  });

  it('caches pagination state and notifies listeners for the on-screen session', () => {
    const harness = createHarness('s1');
    const seen: unknown[] = [];
    const listener = (event: Event) => seen.push((event as CustomEvent).detail);
    window.addEventListener('claude-history-page-info', listener);
    harness.dispatch(pageInfo({ fromTurn: 2, totalTurns: 8 }));
    window.removeEventListener('claude-history-page-info', listener);

    expect(harness.storedTitles.at(-1)).toEqual({ sessionId: 's1', title: 'CLI title' });
    expect(window.__claudeHistoryPageInfo?.sessionId).toBe('s1');
    expect(seen).toHaveLength(1);
  });

  it('keeps the stored title stable when an earlier page repeats the same title', () => {
    const harness = createHarness('s1');
    harness.dispatch(pageInfo());
    const first = harness.storedTitles.at(-1);
    harness.dispatch(pageInfo({ fromTurn: 0, toTurn: 2, totalTurns: 8 }));
    const second = harness.storedTitles.at(-1);

    // Same session and title must keep the previous object so SessionContext
    // consumers do not re-render on every earlier-page load.
    expect(second).toBe(first);
  });

  it('drops a page for a session that is not on screen without touching the active title', () => {
    const harness = createHarness('s1');
    harness.dispatch(pageInfo());
    harness.dispatch(pageInfo({ sessionId: 'other', sessionTitle: 'Stale title', hasMore: false }));
    expect(harness.storedTitles.at(-1)).toEqual({ sessionId: 's1', title: 'CLI title' });
    expect(window.__claudeHistoryPageInfo?.sessionId).toBe('s1');
  });

  it('drops pagination state and title for a page that does not match the bound session', () => {
    const harness = createHarness('other');
    harness.dispatch(pageInfo({ hasMore: false }));
    expect(harness.storedTitles).toHaveLength(0);
    expect(window.__claudeHistoryPageInfo).toBeUndefined();
  });
});

it('does not reuse a different steer with the same timestamp and text', () => {
  const harness = createHarness('s1');
  const prompt = { type: 'user', content: 'question' };
  const steer = (steerId: string) => ({
    type: 'user', content: 'continue', timestamp: 1000, raw: { steered: true, steerId },
  });
  const reply = { type: 'assistant', content: 'OK' };
  window.updateMessages!(JSON.stringify([prompt, steer('second'), reply]));
  window.updateMessages!(JSON.stringify([prompt, steer('first'), steer('second'), reply]));
  expect(harness.getMessages().slice(1, 3)).toEqual([steer('first'), steer('second')]);
});

it.each([
  { steered: true, steerId: 'attempt' },
  { uuid: 'saved-row' },
  { message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: 'finished' }] } },
])('accepts raw corrections in an unchanged transcript row: %j', raw => {
  const harness = createHarness('s1');
  const row: ClaudeMessage = { type: 'user', content: 'continue', timestamp: '2026-12-16T00:00:00Z', raw: { steerId: 'attempt' } };
  const reply: ClaudeMessage = { type: 'assistant', content: 'OK' };
  window.updateMessages!(JSON.stringify([row, reply]));
  const corrected = { ...row, raw: { ...(row.raw as object), ...raw } };
  window.updateMessages!(JSON.stringify([corrected, reply]));
  expect(harness.getMessages()[0]).toEqual(corrected);
  const accepted = harness.getMessages()[0];
  window.updateMessages!(JSON.stringify([corrected, reply]));
  expect(harness.getMessages()[0]).toBe(accepted);
});

it('reuses the unchanged trailing row on an identical snapshot', () => {
  const harness = createHarness('s1');
  const row: ClaudeMessage = { type: 'user', content: 'continue', timestamp: '2026-12-16T00:00:00Z' };
  const reply: ClaudeMessage = { type: 'assistant', content: 'OK', timestamp: '2026-12-16T00:00:01Z' };
  window.updateMessages!(JSON.stringify([row, reply]));
  const accepted = harness.getMessages()[1];
  window.updateMessages!(JSON.stringify([row, reply]));
  expect(harness.getMessages()[1]).toBe(accepted);
});

describe('native Codex opaque history pages', () => {
  it('orders numbered batches, deduplicates identical retries and rejects gaps', () => {
    const harness = createHarness('s1');
    harness.provider.current = 'codex';
    const page = { pageId: 'indexed', sessionId: 's1', mode: 'replace', source: 'native', batchCount: 2,
      cursor: null, hasMore: false, loadedMessageCount: 2 };
    const batch = (id: string) => JSON.stringify([{ type: 'user', content: id, raw: { uuid: id } }]);
    window.beginCodexHistoryPage?.(JSON.stringify(page));
    window.appendCodexHistoryPageBatch?.('indexed', batch('second'), '1');
    window.appendCodexHistoryPageBatch?.('indexed', batch('second'), '1');
    window.appendCodexHistoryPageBatch?.('indexed', batch('first'), '0');
    window.completeCodexHistoryPage?.(JSON.stringify(page));
    expect(harness.getMessages().map(message => message.content)).toEqual(['first', 'second']);
    const missing = { ...page, pageId: 'missing' };
    window.beginCodexHistoryPage?.(JSON.stringify(missing));
    window.appendCodexHistoryPageBatch?.('missing', batch('bad'), '1');
    window.appendCodexHistoryPageBatch?.('missing', batch('bad'), '1');
    window.completeCodexHistoryPage?.(JSON.stringify(missing));
    expect(harness.getMessages().map(message => message.content)).toEqual(['first', 'second']);
  });
  it('restores the native thread name when the history page commits', () => {
    const harness = createHarness('s1');
    harness.provider.current = 'codex';
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'named', sessionId: 's1', mode: 'replace' }));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'named', sessionId: 's1', mode: 'replace', source: 'native',
      sessionTitle: 'Saved native title', cursor: null, hasMore: false, loadedMessageCount: 0 }));
    expect(harness.storedTitles.at(-1)).toEqual({ sessionId: 's1', title: 'Saved native title' });
  });
  it('merges overlap by identity and refuses a response for an obsolete cursor', () => {
    const harness = createHarness('s1');
    harness.provider.current = 'codex';
    const row = (uuid: string): ClaudeMessage => ({ type: 'user', content: 'same text', raw: { uuid } });
    const deliver = (pageId: string, mode: 'replace' | 'prepend', ids: string[], requestCursor: string | null, cursor: string | null) => {
      window.beginCodexHistoryPage?.(JSON.stringify({ pageId, sessionId: 's1', mode }));
      window.appendCodexHistoryPageBatch?.(pageId, JSON.stringify(ids.map(row)));
      window.completeCodexHistoryPage?.(JSON.stringify({ pageId, sessionId: 's1', mode, source: 'native',
        requestCursor, cursor, hasMore: cursor !== null, fromTurn: 0, toTurn: 0, totalTurns: 0, loadedMessageCount: ids.length }));
    };
    deliver('first', 'replace', ['two', 'three'], null, 'opaque:next');
    deliver('old', 'prepend', ['one', 'two'], 'opaque:next', 'opaque:older');
    expect(harness.getMessages().map((message) => typeof message.raw === 'object' ? message.raw?.uuid : null)).toEqual(['one', 'two', 'three']);
    deliver('stale', 'prepend', ['stale'], 'opaque:next', null);
    expect(harness.getMessages()).toHaveLength(3);
    expect(window.__codexHistoryPageInfo?.cursor).toBe('opaque:older');
  });
  it('closes the earlier-page loader once a full-thread reload holds the whole transcript', () => {
    createHarness('s1').provider.current = 'codex';
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'first', sessionId: 's1', mode: 'replace' }));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'first', sessionId: 's1', mode: 'replace', source: 'native',
      cursor: 'opaque:older', hasMore: true, fromTurn: 0, toTurn: 0, totalTurns: 0, loadedMessageCount: 0 }));
    const announced: unknown[] = [];
    const listener = (event: Event) => announced.push((event as CustomEvent).detail);
    window.addEventListener('codex-history-page-info', listener);
    try {
      window.codexHistoryFullyLoaded?.('another-thread');
      expect(window.__codexHistoryPageInfo?.hasMore).toBe(true);
      window.codexHistoryFullyLoaded?.('s1');
    } finally {
      window.removeEventListener('codex-history-page-info', listener);
    }
    // The event also clears a spinner left by an earlier-page request.
    expect(window.__codexHistoryPageInfo).toMatchObject({ sessionId: 's1', hasMore: false, cursor: null });
    expect(announced).toEqual([window.__codexHistoryPageInfo]);
  });
});

describe('onInterTurnMessage', () => {
  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>).__sessionTransitioning;
    delete (window as unknown as Record<string, unknown>).onInterTurnMessage;
  });

  // Mirrors the envelope ClaudeChatWindow.buildInterTurnMessagePayload emits:
  // { sessionId, message }. Forwarding only `message` (the pre-fix behavior)
  // fails the session guard, which is why the Java side also has a contract
  // test pinning the envelope shape.
  const followUpPayload = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    sessionId: 's1',
    message: {
      type: 'assistant',
      uuid: 'follow-up-uuid',
      timestamp: '2026-11-10T00:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Task report' }] },
    },
    ...overrides,
  });

  it('appends the follow-up assistant body with a fresh turn id tag', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(followUpPayload());
    const messages = harness.getMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe('assistant');
    expect(messages[0].content).toBe('Task report');
    // The tag is load-bearing: preserveLatestMessagesOnShrink only keeps a tail
    // assistant that carries isStreaming or __turnId, and it also stops the
    // follow-up report from merging into the previous turn's bubble.
    expect(messages[0].__turnId).toBe(1);
    expect(typeof messages[0].raw === 'object' && (messages[0].raw as { uuid?: string }).uuid).toBe('follow-up-uuid');
  });

  it('drops the event when its session is not the displayed session', () => {
    const harness = createHarness('other-session');
    window.onInterTurnMessage?.(followUpPayload());
    expect(harness.getMessages()).toHaveLength(0);
  });

  it('drops delayed Claude follow-ups after switching provider with the same session id', () => {
    const harness = createHarness('s1');
    harness.isStreaming.current = true;
    window.onInterTurnMessage?.(followUpPayload());
    harness.provider.current = 'codex';
    harness.isStreaming.current = false;
    harness.flushInterTurnOutput();
    window.onInterTurnMessage?.(followUpPayload());
    expect(harness.getMessages()).toEqual([]);
  });

  it('rechecks the session before deduplicating deferred reports with the same uuid', () => {
    const harness = createHarness('s1');
    harness.isStreaming.current = true;
    window.onInterTurnMessage?.(followUpPayload());
    harness.session.current = 's2';
    harness.isStreaming.current = false;
    harness.flushInterTurnOutput();
    expect(harness.getMessages()).toEqual([]);

    window.onInterTurnMessage?.(followUpPayload({ sessionId: 's2' }));
    expect(harness.getMessages().map(message => message.content)).toEqual(['Task report']);
  });

  it('appends a deferred follow-up after the foreground stream concludes', () => {
    const harness = createHarness('s1');
    harness.isStreaming.current = true;
    window.onInterTurnMessage?.(followUpPayload());
    expect(harness.getMessages()).toHaveLength(0);

    harness.isStreaming.current = false;
    harness.flushInterTurnOutput();
    expect(harness.getMessages().map((message) => message.content)).toEqual(['Task report']);
  });

  it('drops the event during a session transition', () => {
    const harness = createHarness('s1');
    (window as unknown as Record<string, unknown>).__sessionTransitioning = true;
    window.onInterTurnMessage?.(followUpPayload());
    expect(harness.getMessages()).toHaveLength(0);
  });

  it('converges duplicate deliveries to one bubble via the raw uuid', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(followUpPayload());
    window.onInterTurnMessage?.(followUpPayload());
    expect(harness.getMessages()).toHaveLength(1);
  });

  it('ignores malformed payloads', () => {
    const harness = createHarness('s1');
    expect(() => window.onInterTurnMessage?.('not json')).not.toThrow();
    expect(harness.getMessages()).toHaveLength(0);
  });

  it('appends a tool_result user row for card settlement without rendering it', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(JSON.stringify({
      sessionId: 's1',
      message: {
        type: 'user',
        uuid: 'tool-result-uuid',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] },
      },
    }));

    const messages = harness.getMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe('user');
    // The list filters this exact marker text, so the row settles the matching
    // tool card (findToolResult) without adding a visible user bubble.
    expect(messages[0].content).toBe('[tool_result]');
  });

  it('drops user rows that carry no tool_result', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(JSON.stringify({
      sessionId: 's1',
      message: {
        type: 'user',
        uuid: 'plain-user-uuid',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      },
    }));
    expect(harness.getMessages()).toHaveLength(0);
  });

  it('drops the "No response requested." placeholder the history parser filters', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(JSON.stringify({
      sessionId: 's1',
      message: {
        type: 'assistant',
        uuid: 'placeholder-uuid',
        message: { role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }] },
      },
    }));
    expect(harness.getMessages()).toHaveLength(0);
  });

  it('drops an assistant row that carries no renderable block', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(JSON.stringify({
      sessionId: 's1',
      message: {
        type: 'assistant',
        uuid: 'empty-uuid',
        message: { role: 'assistant', content: [] },
      },
    }));
    expect(harness.getMessages()).toHaveLength(0);
  });

  it('keeps the scroll pause and position when the user is reading history', () => {
    const harness = createHarness('s1');
    harness.userPaused.current = true;
    harness.isUserAtBottom.current = false;

    window.onInterTurnMessage?.(followUpPayload());

    expect(harness.getMessages()).toHaveLength(1);
    expect(harness.userPaused.current).toBe(true);
    expect(harness.isUserAtBottom.current).toBe(false);
  });

  it('keeps the follow-up busy through assistant completion until the runtime releases it', () => {
    const harness = createHarness('s1');
    const { result } = renderHook(() => useClaudeFollowUpActivity('claude', 's1'));
    act(() => window.onClaudeFollowUpActivity?.('s1', 'true'));
    expect(result.current).toBe(true);

    act(() => {
      window.onInterTurnMessage?.(followUpPayload());
      window.onInterTurnMessage?.(JSON.stringify({
        sessionId: 's1',
        message: {
          type: 'assistant',
          uuid: 'terminal-uuid',
          timestamp: '2026-11-10T00:01:00.000Z',
          message: { role: 'assistant', stop_reason: 'end_turn', content: [] },
        },
      }));
    });
    expect(result.current).toBe(true);
    expect(harness.getMessages()).toHaveLength(1);

    act(() => window.onClaudeFollowUpActivity?.('s1', 'false'));
    expect(result.current).toBe(false);
  });

  it('keeps native activity independent of message grouping and accepts its terminal during a transition', () => {
    createHarness('s1');
    const { result } = renderHook(() => useClaudeFollowUpActivity('claude', 's1'));
    act(() => window.onClaudeFollowUpActivity?.('s1', 'true'));
    act(() => window.onClaudeFollowUpActivity?.('another-session', 'false'));
    expect(result.current).toBe(true);

    act(() => window.__resetActiveInterTurnId?.());
    expect(result.current).toBe(true);

    window.__sessionTransitioning = true;
    act(() => window.onClaudeFollowUpActivity?.('s1', 'false'));
    expect(result.current).toBe(false);
  });
});

describe('onInterTurnMessage increment folding', () => {
  beforeEach(() => {
    delete (window as unknown as Record<string, unknown>).__sessionTransitioning;
  });

  const increment = (uuid: string, msgId: string, blocks: unknown[]) => JSON.stringify({
    sessionId: 's1',
    message: {
      type: 'assistant',
      uuid,
      message: { id: msgId, role: 'assistant', content: blocks },
    },
  });

  it('folds increments sharing one message id into a single bubble', () => {
    // The CLI emits one assistant record per content block while a follow-up
    // turn streams, so the live forward arrives as several increments with a
    // shared message.id. They must converge to one bubble, not one per block.
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(increment('u1', 'msg-1', [{ type: 'thinking', thinking: 'planning' }]));
    window.onInterTurnMessage?.(increment('u2', 'msg-1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]));
    window.onInterTurnMessage?.(increment('u3', 'msg-1', [{ type: 'text', text: 'report' }]));

    const messages = harness.getMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('report');
    const blocks = (messages[0].raw as { message: { content: Array<{ type: string }> } }).message.content;
    expect(blocks.map((block) => block.type)).toEqual(['thinking', 'tool_use', 'text']);
  });

  it('keeps distinct message ids as separate bubbles', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(increment('u1', 'msg-a', [{ type: 'text', text: 'first' }]));
    window.onInterTurnMessage?.(increment('u2', 'msg-b', [{ type: 'text', text: 'second' }]));

    const messages = harness.getMessages();
    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.content)).toEqual(['first', 'second']);
  });

  it('does not duplicate a replayed block on the same message', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(increment('u1', 'msg-c', [{ type: 'text', text: 'same' }]));
    window.onInterTurnMessage?.(increment('u2', 'msg-c', [{ type: 'text', text: 'same' }]));

    const messages = harness.getMessages();
    expect(messages).toHaveLength(1);
    const blocks = (messages[0].raw as { message: { content: unknown[] } }).message.content;
    expect(blocks).toHaveLength(1);
  });

  it('merges multi-step tool loops within one follow-up turn into a single rendered bubble', () => {
    const harness = createHarness('s1');
    const normalizeRawBlocks = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return [];
      const r = raw as { content?: unknown[]; message?: { content?: unknown[] } };
      const blocks = r.content ?? r.message?.content;
      return Array.isArray(blocks) ? (blocks as any[]) : [];
    };
    const toolResult = (uuid: string, toolUseId: string) => JSON.stringify({
      sessionId: 's1',
      message: {
        type: 'user',
        uuid,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
      },
    });

    window.onInterTurnMessage?.(increment('u1', 'msg-1', [
      { type: 'text', text: 'Checking build.' },
      { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm run build' } },
    ]));
    window.onInterTurnMessage?.(toolResult('ur1', 'b1'));
    window.onInterTurnMessage?.(increment('u2', 'msg-2', [
      { type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'rg import' } },
    ]));
    window.onInterTurnMessage?.(toolResult('ur2', 'b2'));
    window.onInterTurnMessage?.(increment('u3', 'msg-3', [
      { type: 'text', text: 'All clean.' },
    ]));

    const rawMessages = harness.getMessages();
    const assistants = rawMessages.filter((message) => message.type === 'assistant');
    expect(assistants).toHaveLength(3);
    expect(assistants.every((message) => message.__turnId === 1 && message.__interTurn === true)).toBe(true);

    const rendered = mergeConsecutiveAssistantMessages(rawMessages, normalizeRawBlocks);
    const renderedAssistants = rendered.filter((message) => message.type === 'assistant');
    expect(renderedAssistants).toHaveLength(1);
    const mergedBlocks = normalizeRawBlocks(renderedAssistants[0].raw);
    expect(mergedBlocks.map((block: { type?: string }) => block.type)).toEqual([
      'text', 'tool_use', 'tool_use', 'text',
    ]);
  });

  it('starts a new follow-up turn id after a backend reload or user prompt', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(increment('u1', 'msg-1', [{ type: 'text', text: 'Follow-up A' }]));
    expect(harness.getMessages()[0].__turnId).toBe(1);

    // A non-streaming session_updated reload replaces the live __interTurn tail.
    window.updateMessages?.(JSON.stringify([
      {
        type: 'assistant',
        content: 'Follow-up A',
        raw: { type: 'assistant', uuid: 'u1', message: { id: 'msg-1', content: [{ type: 'text', text: 'Follow-up A' }] } },
      },
    ]));
    window.onInterTurnMessage?.(increment('u2', 'msg-2', [{ type: 'text', text: 'Follow-up B' }]));

    const messages = harness.getMessages();
    expect(messages).toHaveLength(2);
    expect(messages[0].__turnId).toBeUndefined();
    expect(messages[1].__turnId).toBe(2);
    expect(messages[1].__interTurn).toBe(true);
  });

  it('keeps the active follow-up turn id when a stale reload shrink preserves the live tail', () => {
    const harness = createHarness('s1');
    const prompt = {
      type: 'user',
      content: 'Run subagent',
      raw: { type: 'user', uuid: 'u0', message: { role: 'user', content: [{ type: 'text', text: 'Run subagent' }] } },
    };
    window.updateMessages?.(JSON.stringify([prompt]));
    window.onInterTurnMessage?.(increment('u1', 'msg-1', [{ type: 'text', text: 'Step 1' }]));
    // Stale reload containing only the prompt preserves the live __interTurn tail via shrink recovery.
    window.updateMessages?.(JSON.stringify([prompt]));
    window.onInterTurnMessage?.(increment('u2', 'msg-2', [{ type: 'text', text: 'Step 2' }]));

    const messages = harness.getMessages();
    expect(messages).toHaveLength(3);
    expect(messages[1].__turnId).toBe(1);
    expect(messages[2].__turnId).toBe(1);
  });

  it('starts a fresh follow-up turn id after addUserMessage', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(increment('u1', 'msg-1', [{ type: 'text', text: 'Follow-up A' }]));
    window.addUserMessage?.('Next request');
    window.onInterTurnMessage?.(increment('u2', 'msg-2', [{ type: 'text', text: 'Follow-up B' }]));

    const messages = harness.getMessages();
    expect(messages).toHaveLength(3);
    expect(messages[0].__turnId).toBe(1);
    expect(messages[2].__turnId).toBe(2);
  });

  it.each([false, true])('ignores replayed terminal boundaries while another follow-up runs (hidden: %s)', (hidden) => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(increment('a1', 'msg-a', [{ type: 'text', text: 'First report' }]));
    const terminal = JSON.parse(increment('a2', hidden ? 'msg-hidden' : 'msg-a', []));
    terminal.message.message.stop_reason = 'end_turn';
    const terminalJson = JSON.stringify(terminal);
    window.onInterTurnMessage?.(terminalJson);
    window.onInterTurnMessage?.(increment('b1', 'msg-b1', [{ type: 'text', text: 'Checking another report' }]));
    window.onInterTurnMessage?.(terminalJson);
    window.onInterTurnMessage?.(increment('b2', 'msg-b2', [{ type: 'text', text: 'Second report done' }]));
    const messages = harness.getMessages();
    expect(messages).toHaveLength(3);
    expect(messages[1].__turnId).toBe(messages[2].__turnId);
    expect(messages[0].__turnId).not.toBe(messages[1].__turnId);
  });

  it('preserves follow-up boundaries when React batches and replays state updaters', () => {
    const harness = createHarness('s1', true);
    window.onInterTurnMessage?.(increment('a1', 'msg-a', [{ type: 'text', text: 'First report' }]));
    const terminal = JSON.parse(increment('a2', 'msg-hidden', []));
    terminal.message.message.stop_reason = 'end_turn';
    window.onInterTurnMessage?.(JSON.stringify(terminal));
    window.onInterTurnMessage?.(increment('b1', 'msg-b1', [{ type: 'text', text: 'Checking' }]));
    window.onInterTurnMessage?.(JSON.stringify(terminal));
    window.onInterTurnMessage?.(increment('b2', 'msg-b2', [{ type: 'text', text: 'Done' }]));
    harness.flushUpdates();
    const messages = harness.getMessages();
    expect(messages).toHaveLength(3);
    expect(messages[0].__turnId).not.toBe(messages[1].__turnId);
    expect(messages[1].__turnId).toBe(messages[2].__turnId);
  });

  it('keeps a follow-up closed when a terminal record or later increment updates an earlier row', () => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(increment('a1', 'msg-a1', [{ type: 'text', text: 'First step' }]));
    window.onInterTurnMessage?.(increment('a2', 'msg-a2', [{ type: 'text', text: 'Final step' }]));
    const terminal = JSON.parse(increment('a3', 'msg-a1', []));
    terminal.message.message.stop_reason = 'end_turn';
    window.onInterTurnMessage?.(JSON.stringify(terminal));
    const late = JSON.parse(increment('a4', 'msg-a1', [{ type: 'text', text: 'Late details' }]));
    late.message.message.stop_reason = null;
    window.onInterTurnMessage?.(JSON.stringify(late));
    window.onInterTurnMessage?.(increment('b1', 'msg-b', [{ type: 'text', text: 'Another follow-up' }]));
    const [first, second, next] = harness.getMessages();
    expect(first.content).toContain('Late details');
    expect(second.__turnId).toBe(first.__turnId);
    expect(next.__turnId).not.toBe(first.__turnId);
  });

  it('keeps distinct text increments with the same length and prefix', () => {
    const harness = createHarness('s1');
    const prefix = 'c'.repeat(64);
    window.onInterTurnMessage?.(increment('a1', 'msg-a', [{ type: 'text', text: prefix + '1' }]));
    window.onInterTurnMessage?.(increment('a2', 'msg-a', [{ type: 'text', text: prefix + '2' }]));
    expect(harness.getMessages()[0].content).toEqual(`${prefix}1\n${prefix}2`);
  });

  it('remembers both folded terminal receipts when the first one returns during a later follow-up', () => {
    const harness = createHarness('s1');
    const terminal = (uuid: string, id: string) => {
      const record = JSON.parse(increment(uuid, id, []));
      record.message.message.stop_reason = 'end_turn';
      return JSON.stringify(record);
    };
    window.onInterTurnMessage?.(increment('a1', 'msg-a', [{ type: 'text', text: 'First report' }]));
    const hidden = terminal('a2', 'msg-hidden');
    window.onInterTurnMessage?.(hidden);
    window.onInterTurnMessage?.(terminal('a3', 'msg-a'));
    window.onInterTurnMessage?.(increment('b1', 'msg-b1', [{ type: 'text', text: 'Checking another report' }]));
    window.onInterTurnMessage?.(hidden);
    window.onInterTurnMessage?.(increment('b2', 'msg-b2', [{ type: 'text', text: 'Second report done' }]));
    const [first, second, third] = harness.getMessages();
    expect(first.__turnId).not.toBe(second.__turnId);
    expect(second.__turnId).toBe(third.__turnId);
  });

  it('ignores a replayed hidden terminal after a backend snapshot replaces the row that received it', () => {
    const harness = createHarness('s1');
    const first = increment('a1', 'msg-a', [{ type: 'text', text: 'First report' }]);
    window.onInterTurnMessage?.(first);
    const terminal = JSON.parse(increment('a2', 'msg-hidden', []));
    terminal.message.message.stop_reason = 'end_turn';
    window.onInterTurnMessage?.(JSON.stringify(terminal));
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', content: 'First report', raw: JSON.parse(first).message }]));

    window.onInterTurnMessage?.(increment('b1', 'msg-b1', [{ type: 'text', text: 'Checking' }]));
    window.onInterTurnMessage?.(JSON.stringify(terminal));
    window.onInterTurnMessage?.(increment('b2', 'msg-b2', [{ type: 'text', text: 'Done' }]));
    const [, second, third] = harness.getMessages();
    expect(second.__turnId).toBe(third.__turnId);
  });

  it.each([false, true])('separates independent follow-ups after end_turn (metadata-only: %s)', (metadataOnly) => {
    const harness = createHarness('s1');
    window.onInterTurnMessage?.(increment('u1', 'msg-a', [{ type: 'text', text: 'Report A' }]));
    const terminal = JSON.parse(increment('u2', 'msg-a', metadataOnly ? [] : [{ type: 'text', text: 'Report A' }]));
    terminal.message.message.stop_reason = 'end_turn';
    window.onInterTurnMessage?.(JSON.stringify(terminal));
    window.onInterTurnMessage?.(increment('u3', 'msg-b', [{ type: 'text', text: 'Report B' }]));

    const messages = harness.getMessages();
    expect(messages).toHaveLength(2);
    expect(messages[0].__turnId).not.toBe(messages[1].__turnId);
    expect(mergeConsecutiveAssistantMessages(messages, () => [])).toHaveLength(2);
  });

  it.each([{ blocks: [] }, { blocks: [{ type: 'text', text: 'No response requested.' }] }])(
    'closes grouping when a separate terminal record has no visible answer: %j', ({ blocks: terminalBlocks }) => {
      const harness = createHarness('s1');
      window.onInterTurnMessage?.(increment('u1', 'msg-a', [{ type: 'text', text: 'Report A' }]));
      const terminal = JSON.parse(increment('u2', 'msg-end', terminalBlocks));
      terminal.message.message.stop_reason = 'end_turn';
      window.onInterTurnMessage?.(JSON.stringify(terminal));
      window.onInterTurnMessage?.(increment('u3', 'msg-b', [{ type: 'text', text: 'Report B' }]));
      const messages = harness.getMessages();
      expect(messages).toHaveLength(2);
      expect(messages[0].__turnId).not.toBe(messages[1].__turnId);
    },
  );
});

it.each([0, 1])('accepts numbered fragment %i replayed after assembly', replay => {
  const harness = createHarness('s1');
  harness.provider.current = 'codex';
  const page = { pageId: 'replay', sessionId: 's1', mode: 'replace', source: 'native', batchCount: 1,
    cursor: null, hasMore: false, loadedMessageCount: 1 };
  const chunks = ['[{"type":"user",', '"content":"one"}]'];
  window.beginCodexHistoryPage?.(JSON.stringify(page));
  for (const index of [0, 0, 1, replay, 0, 1]) {
    window.appendCodexHistoryPageChunk?.('replay', chunks[index], 'tx', index === 1, '0', String(index), '2');
  }
  window.completeCodexHistoryPage?.(JSON.stringify(page));
  expect(harness.getMessages().map(row => row.content)).toEqual(['one']);
});

it.each([['0', undefined], ['0', '2']])('rejects inconsistent batch numbering %s %s', (first, second) => {
  const harness = createHarness('s1');
  harness.provider.current = 'codex';
  const page = { pageId: 'gap', sessionId: 's1', mode: 'replace', source: 'native', batchCount: 2,
    cursor: null, hasMore: false, loadedMessageCount: 2 };
  const before = harness.getMessages();
  window.beginCodexHistoryPage?.(JSON.stringify(page));
  for (const index of [first, second]) {
    window.appendCodexHistoryPageBatch?.('gap', '[{"type":"user","content":"dup"}]', index);
  }
  window.completeCodexHistoryPage?.(JSON.stringify(page));
  expect(harness.getMessages()).toEqual(before);
});

it('accepts a host-sized single turn over 64 Mi UTF-16 units and counts retries once', () => {
  const harness = createHarness('s1');
  harness.provider.current = 'codex';
  const text = 'x'.repeat(64 * 1024 * 1024);
  const first = '[{"type":"user","content":"' + text;
  const last = '"}]';
  const page = { pageId: 'large', sessionId: 's1', mode: 'replace', source: 'native', batchCount: 1,
    cursor: null, hasMore: false, loadedMessageCount: 1, serializedChars: first.length + last.length };
  window.beginCodexHistoryPage?.(JSON.stringify(page));
  for (let i = 0; i < 2; i++) {
    window.appendCodexHistoryPageChunk?.('large', first, 'transfer', false, '0', '0', '2');
    window.appendCodexHistoryPageChunk?.('large', last, 'transfer', true, '0', '1', '2');
  }
  window.completeCodexHistoryPage?.(JSON.stringify(page));
  expect(harness.getMessages()).toHaveLength(1);
  expect(harness.getMessages()[0]?.content?.length).toBe(text.length);
});

it.each(['batch', 'chunk'])('rejects entirely unnumbered %s callbacks on a numbered page', kind => {
  const harness = createHarness('s1');
  harness.provider.current = 'codex';
  const initial = { pageId: 'visible', sessionId: 's1', mode: 'replace', fromTurn: 30, hasMore: true, loadedMessageCount: 1 };
  window.beginCodexHistoryPage!(JSON.stringify(initial));
  window.appendCodexHistoryPageBatch!('visible', '[{"type":"user","content":"visible"}]');
  window.completeCodexHistoryPage!(JSON.stringify(initial));
  const cursor = window.__codexHistoryPageInfo;
  const batch = '[{"type":"user","content":"A"}]';
  for (const metadata of [{ serializedChars: 2 * batch.length }, { batchCount: 2 }, {}]) {
    const page = { pageId: 'duplicate', sessionId: 's1', mode: 'replace', cursorReset: true };
    window.beginCodexHistoryPage!(JSON.stringify({ ...page, ...metadata }));
    for (const transfer of ['a', 'b']) {
      if (kind === 'batch') window.appendCodexHistoryPageBatch!(page.pageId, batch);
      else window.appendCodexHistoryPageChunk!(page.pageId, batch, transfer, true);
    }
    window.completeCodexHistoryPage!(JSON.stringify({ ...page, batchCount: 2, loadedMessageCount: 2 }));
    expect(harness.getMessages().map(row => row.content)).toEqual(['visible']);
    expect(window.__codexHistoryPageInfo).toBe(cursor);
  }
});

it.each(['replace', 'prepend'])('accepts legacy %s pages crossing 64 Mi UTF-16 units', mode => {
  const harness = createHarness('s1');
  harness.provider.current = 'codex';
  const initial = { pageId: 'current', sessionId: 's1', mode: 'replace', fromTurn: 1, hasMore: true, loadedMessageCount: 1 };
  window.beginCodexHistoryPage!(JSON.stringify(initial));
  window.appendCodexHistoryPageBatch!('current', '[{"type":"user","content":"current"}]');
  window.completeCodexHistoryPage!(JSON.stringify(initial));
  const page = { pageId: 'large-old', sessionId: 's1', mode, toTurn: 1, fromTurn: 0, loadedMessageCount: 2 };
  window.beginCodexHistoryPage!(JSON.stringify(page));
  // Old senders bound individual calls, but never declared or limited the total page length.
  const part = 'x'.repeat(128 * 1024);
  // Cross the former limit inside a chunk on restore and with an ordinary batch on prepend.
  const parts = mode === 'replace' ? 512 : 511;
  window.appendCodexHistoryPageChunk!(page.pageId, '[{"type":"user","content":"', 'large', false);
  for (let i = 0; i < parts; i++) window.appendCodexHistoryPageChunk!(page.pageId, part, 'large', false);
  window.appendCodexHistoryPageChunk!(page.pageId, '"}]', 'large', true);
  window.appendCodexHistoryPageBatch!(page.pageId, JSON.stringify([{ type: 'user', content: 'end', padding: part }]));
  window.completeCodexHistoryPage!(JSON.stringify(page));
  const rows = harness.getMessages();
  expect(rows[0]?.content?.length).toBe(parts * part.length);
  expect(rows.slice(1).map(row => row.content)).toEqual(mode === 'prepend' ? ['end', 'current'] : ['end']);
  expect(window.__codexHistoryPageInfo?.pageId).toBe(page.pageId);
});
